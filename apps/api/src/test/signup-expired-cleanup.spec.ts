// The daily clean-up of sign-ups never verified by their deadline, in signup-cascade-lambda.ts. The run scans the whole User
// table of this worker, so every assertion is on the suite's own rows.
import request from 'supertest';
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { Context, DynamoDBStreamEvent, ScheduledEvent } from 'aws-lambda';
import {
  STRONG_PASSWORD,
  bootstrapTestApp,
  freshEmail,
  scanAll,
  signupVerifyApprove,
  table,
  type TestApp,
  userIdByEmail,
} from './test-helpers.js';
import { cleanUpLapsedSignups, deleteLapsedSignup, handler } from '../signup-cascade-lambda.js';
import type { AuthEventRow, UserRow } from '../dynamo/types.js';

interface Signup {
  userId: string;
  email: string;
  verificationToken: string;
}

const nowSec = () => Math.floor(Date.now() / 1000);

describe('lapsed unverified sign-up clean-up', () => {
  let t: TestApp;

  beforeAll(async () => {
    // The deployed handler builds its own client with no endpoint override; the SDK reads this one from the environment.
    process.env.AWS_ENDPOINT_URL_DYNAMODB = process.env.DYNAMODB_ENDPOINT;
    t = await bootstrapTestApp();
  });

  afterAll(async () => {
    await t.app.close();
  });

  const tables = () => ({
    userTable: table(t, 'TABLE_USER'),
    credentialTable: table(t, 'TABLE_CREDENTIAL'),
    emailReservationTable: table(t, 'TABLE_EMAIL_RESERVATION'),
    authEventTable: table(t, 'TABLE_AUTH_EVENT'),
  });

  const post = (route: string, body: object) =>
    request(t.app.getHttpServer())
      .post(`/api/v1/auth/${route}`)
      .set('Origin', process.env.WEB_ORIGIN!)
      .send(body);

  async function signUp(): Promise<Signup> {
    const email = freshEmail();
    const res = await post('signup', { email, password: STRONG_PASSWORD }).expect(202);
    return { email, userId: await userIdByEmail(t, email), verificationToken: res.body.verificationToken };
  }

  async function updateUser(userId: string, expression: string, values?: Record<string, unknown>) {
    await t.doc.send(
      new UpdateCommand({
        TableName: tables().userTable,
        Key: { userId },
        UpdateExpression: expression,
        ExpressionAttributeValues: values,
      }),
    );
  }

  const setDeadline = (userId: string, at: number) =>
    updateUser(userId, 'SET signupExpiresAt = :at', { ':at': at });

  async function lapsedSignUp(): Promise<Signup> {
    const s = await signUp();
    await setDeadline(s.userId, nowSec() - 60);
    return s;
  }

  async function get(tableName: string, key: Record<string, string>) {
    const res = await t.doc.send(new GetCommand({ TableName: tableName, Key: key, ConsistentRead: true }));
    return res.Item;
  }

  const readUser = async (userId: string) =>
    (await get(tables().userTable, { userId })) as UserRow | undefined;

  /** Which of the User, Credential and EmailReservation rows exist. */
  async function rowsOf(s: Pick<Signup, 'userId' | 'email'>): Promise<boolean[]> {
    const rows = await Promise.all([
      readUser(s.userId),
      get(tables().credentialTable, { userId: s.userId }),
      get(tables().emailReservationTable, { emailLowercase: s.email.toLowerCase() }),
    ]);
    return rows.map(Boolean);
  }

  const ALL = [true, true, true];
  const NONE = [false, false, false];

  describe('one run', () => {
    let nullShape: Signup;
    let absentShape: Signup;
    let verified: { userId: string; email: string };
    let inWindow: Signup;
    let noDeadline: Signup;

    beforeAll(async () => {
      nullShape = await lapsedSignUp();
      absentShape = await lapsedSignUp();
      await updateUser(absentShape.userId, 'REMOVE emailVerifiedAt');
      // Verified, with a deadline that one missed update left behind.
      verified = await signupVerifyApprove(t);
      await setDeadline(verified.userId, nowSec() - 60);
      inWindow = await signUp();
      noDeadline = await signUp();
      await updateUser(noDeadline.userId, 'REMOVE signupExpiresAt');
      expect((await readUser(nullShape.userId))?.emailVerifiedAt).toBeNull();

      await cleanUpLapsedSignups(t.doc, tables());
    });

    it('removes a lapsed sign-up, records it and frees the address', async () => {
      expect(await rowsOf(nullShape)).toEqual(NONE);
      expect(await rowsOf(absentShape)).toEqual(NONE);
      const events = await scanAll<AuthEventRow>(t.doc, tables().authEventTable);
      expect(
        events.filter((e) => e.userId === nullShape.userId && e.eventType === 'signup_expired_cleanup'),
      ).toHaveLength(1);
      await post('signup', { email: nullShape.email, password: STRONG_PASSWORD }).expect(202);
      expect(await userIdByEmail(t, nullShape.email)).not.toBe(nullShape.userId);
    });

    it('leaves a verified account, one still inside its window and one with no deadline', async () => {
      expect(await rowsOf(verified)).toEqual(ALL);
      expect(await rowsOf(inWindow)).toEqual(ALL);
      expect(await rowsOf(noDeadline)).toEqual(ALL);
    });
  });

  it('re-checks a stale candidate at the moment of the delete', async () => {
    const candidate = async (s: Signup) => {
      const user = (await readUser(s.userId))!;
      return { userId: s.userId, emailLowercase: user.emailLowercase, householdId: user.householdId };
    };

    const verifiedSince = await lapsedSignUp();
    const first = await candidate(verifiedSince);
    await updateUser(verifiedSince.userId, 'SET emailVerifiedAt = :at', { ':at': new Date().toISOString() });

    const movedForward = await lapsedSignUp();
    const second = await candidate(movedForward);
    await setDeadline(movedForward.userId, nowSec() + 3600);

    expect(await deleteLapsedSignup(t.doc, tables(), first)).toBe(false);
    expect(await deleteLapsedSignup(t.doc, tables(), second)).toBe(false);
    expect(await rowsOf(verifiedSince)).toEqual(ALL);
    expect(await rowsOf(movedForward)).toEqual(ALL);

    // An address now reserved by another account is not the run's to free.
    const reassigned = await lapsedSignUp();
    const third = await candidate(reassigned);
    await t.doc.send(
      new UpdateCommand({
        TableName: tables().emailReservationTable,
        Key: { emailLowercase: third.emailLowercase },
        UpdateExpression: 'SET userId = :u',
        ExpressionAttributeValues: { ':u': movedForward.userId },
      }),
    );
    expect(await deleteLapsedSignup(t.doc, tables(), third)).toBe(false);
    expect(await rowsOf(reassigned)).toEqual(ALL);
  });

  it('never leaves a half account when verification races the run', async () => {
    const s = await lapsedSignUp();

    const [verify] = await Promise.all([
      post('verify-email', { token: s.verificationToken }),
      cleanUpLapsedSignups(t.doc, tables()),
    ]);

    if (verify.status === 200) {
      expect(await rowsOf(s)).toEqual(ALL);
      expect((await readUser(s.userId))?.emailVerifiedAt).toEqual(expect.any(String));
    } else {
      expect(verify.status).toBe(400);
      expect(verify.body.error.code).toBe('VERIFICATION_TOKEN_INVALID');
      expect(await rowsOf(s)).toEqual(NONE);
    }
  });

  it('follows every page, the empty ones included', async () => {
    await signUp();
    const lapsed = [await lapsedSignUp(), await lapsedSignUp(), await lapsedSignUp()];

    await cleanUpLapsedSignups(t.doc, tables(), 1);

    for (const s of lapsed) expect(await rowsOf(s)).toEqual(NONE);
  });

  it('goes on past a failing account, then fails the run without logging the address', async () => {
    const pair = [await lapsedSignUp(), await lapsedSignUp()];
    // Whichever of the two the scan returns first is the one that fails, so the other is always still to come.
    let failing: Signup | undefined;
    const send = t.doc.send.bind(t.doc) as (command: unknown) => Promise<unknown>;
    const doc = {
      send: async (command: { input: { TransactItems?: unknown } }) => {
        const items = JSON.stringify(command.input.TransactItems);
        failing ??= pair.find((s) => items?.includes(s.userId));
        if (failing && items?.includes(failing.userId)) {
          throw new Error(`no capacity for ${failing.email}`);
        }
        return send(command);
      },
    } as unknown as DynamoDBDocumentClient;
    const errorLog = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await expect(cleanUpLapsedSignups(doc, tables())).rejects.toThrow('could not be removed');

      const failed = failing!;
      expect(await rowsOf(pair.find((s) => s !== failed)!)).toEqual(NONE);
      expect(await rowsOf(failed)).toEqual(ALL);
      const logged = errorLog.mock.calls.join('\n');
      expect(logged).toContain(failed.userId);
      expect(logged).not.toContain(failed.email);
    } finally {
      errorLog.mockRestore();
      // Leave nothing lapsed behind for the next run.
      await cleanUpLapsedSignups(t.doc, tables());
    }
  });

  it('runs the clean-up for a scheduled event only, and still cascades a stream batch', async () => {
    const lapsed = await lapsedSignUp();
    const unapproved = await signUp();
    const invoke = (event: unknown) =>
      handler(event as DynamoDBStreamEvent | ScheduledEvent, {} as Context);
    const ttlRemove = {
      eventName: 'REMOVE',
      userIdentity: { type: 'Service', principalId: 'dynamodb.amazonaws.com' },
      dynamodb: { OldImage: { userId: { S: unapproved.userId } }, SequenceNumber: '1' },
    };

    await expect(invoke({ Records: [ttlRemove] })).resolves.toEqual({ batchItemFailures: [] });
    await invoke({ source: 'aws.s3', 'detail-type': 'Object Created' });
    expect(await rowsOf(unapproved)).toEqual(NONE);
    expect(await rowsOf(lapsed)).toEqual(ALL);

    await invoke({ source: 'aws.events', 'detail-type': 'Scheduled Event', detail: {} });
    expect(await rowsOf(lapsed)).toEqual(NONE);
  });
});
