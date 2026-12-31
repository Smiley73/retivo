// Resend-verification against the local emulator: concurrent sends, the untouched sign-up deadline and the row-state
// guard on the User update.
import request from 'supertest';
import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { GetCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { randomUUID } from 'node:crypto';
import {
  STRONG_PASSWORD,
  bootstrapTestApp,
  freshEmail,
  scanAll,
  table,
  type TestApp,
} from './test-helpers.js';
import { sha256 } from '../auth/refresh-token.service.js';
import type { AuthEventRow, EmailVerificationRow, UserRow } from '../dynamo/types.js';
import { UsersRepository } from '../dynamo/users.repository.js';

const BURST = 8;

function today(): number {
  return Math.floor(Date.now() / 1000 / 86400);
}

describe('resend-verification', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await bootstrapTestApp();
  });

  afterAll(async () => {
    await t.app.close();
  });

  async function readUser(userId: string): Promise<UserRow | undefined> {
    const r = await t.doc.send(
      new GetCommand({ TableName: table(t, 'TABLE_USER'), Key: { userId }, ConsistentRead: true }),
    );
    return r.Item as UserRow | undefined;
  }

  async function signUp(): Promise<{ email: string; userId: string; token: string }> {
    const email = freshEmail();
    const signup = await request(t.app.getHttpServer())
      .post('/api/v1/auth/signup')
      .set('Origin', process.env.WEB_ORIGIN!)
      .send({ email, password: STRONG_PASSWORD });
    expect(signup.status).toBe(202);
    const byEmail = await t.doc.send(
      new QueryCommand({
        TableName: table(t, 'TABLE_USER'),
        IndexName: 'EmailIndex',
        KeyConditionExpression: 'emailLowercase = :e',
        ExpressionAttributeValues: { ':e': email.toLowerCase() },
      }),
    );
    const { userId } = byEmail.Items![0] as UserRow;
    return { email, userId, token: signup.body.verificationToken as string };
  }

  // Puts the row past the cooldown with `sentToday` mails already counted today.
  async function pastCooldown(userId: string, sentToday: number): Promise<void> {
    await t.doc.send(
      new UpdateCommand({
        TableName: table(t, 'TABLE_USER'),
        Key: { userId },
        UpdateExpression:
          'SET lastVerificationSentAt = :sent, verificationsSentDayKey = :day, verificationsSentToday = :count',
        ExpressionAttributeValues: {
          ':sent': new Date(Date.now() - 120_000).toISOString(),
          ':day': today(),
          ':count': sentToday,
        },
      }),
    );
  }

  async function resend(email: string): Promise<string | undefined> {
    const res = await request(t.app.getHttpServer())
      .post('/api/v1/auth/resend-verification')
      .set('Origin', process.env.WEB_ORIGIN!)
      .send({ email });
    expect(res.status).toBe(202);
    expect(res.body.accepted).toBe(true);
    return res.body.verificationToken as string | undefined;
  }

  async function burst(email: string): Promise<string[]> {
    const answers = await Promise.all(Array.from({ length: BURST }, () => resend(email)));
    return answers.filter((token) => token !== undefined);
  }

  async function resendEvents(userId: string): Promise<number> {
    const rows = await scanAll<AuthEventRow>(t.doc, table(t, 'TABLE_AUTH_EVENT'));
    return rows.filter((r) => r.userId === userId && r.eventType === 'email_resend').length;
  }

  async function expectOneLink(userId: string, token: string): Promise<void> {
    const rows = await scanAll<EmailVerificationRow>(t.doc, table(t, 'TABLE_EMAIL_VERIFICATION'));
    expect(rows.filter((r) => r.userId === userId).map((r) => r.verificationToken)).toEqual([sha256(token)]);
    expect((await readUser(userId))?.currentVerificationToken).toBe(sha256(token));
  }

  it('issues one link, one audit event and one count for a simultaneous burst, then holds the cooldown', async () => {
    const { email, userId } = await signUp();
    await pastCooldown(userId, 1);

    const tokens = await burst(email);

    expect(tokens).toHaveLength(1);
    expect(await resendEvents(userId)).toBe(1);
    expect((await readUser(userId))?.verificationsSentToday).toBe(2);
    await expectOneLink(userId, tokens[0]);

    expect(await resend(email)).toBeUndefined();
    expect(await resendEvents(userId)).toBe(1);
  });

  it('stops at the daily cap when a simultaneous burst reaches it', async () => {
    const { email, userId } = await signUp();
    await pastCooldown(userId, 4);

    const tokens = await burst(email);

    expect(tokens).toHaveLength(1);
    expect((await readUser(userId))?.verificationsSentToday).toBe(5);

    await pastCooldown(userId, 5);
    expect(await burst(email)).toEqual([]);
    expect((await readUser(userId))?.verificationsSentToday).toBe(5);
    expect(await resendEvents(userId)).toBe(1);
  });

  it('leaves the sign-up deadline where sign-up put it', async () => {
    const { email, userId } = await signUp();
    await pastCooldown(userId, 1);
    const deadline = Math.floor(Date.now() / 1000) + 1234;
    await t.doc.send(
      new UpdateCommand({
        TableName: table(t, 'TABLE_USER'),
        Key: { userId },
        UpdateExpression: 'SET signupExpiresAt = :exp',
        ExpressionAttributeValues: { ':exp': deadline },
      }),
    );

    expect(await resend(email)).toBeDefined();

    expect((await readUser(userId))?.signupExpiresAt).toBe(deadline);
  });

  it('refuses the User update for a missing row and for a verified one, even with nothing observed', async () => {
    const run = (userId: string) => {
      const { tableName, key, update } = t.module.get(UsersRepository).verificationSendUpdate({
        userId,
        newToken: sha256(randomUUID()),
        sentAtIso: new Date().toISOString(),
        dayKey: today(),
        countToday: 1,
        observed: {},
      });
      return t.doc.send(new UpdateCommand({ TableName: tableName, Key: key, ...update }));
    };

    const missing = randomUUID();
    await expect(run(missing)).rejects.toThrow(ConditionalCheckFailedException);
    expect(await readUser(missing)).toBeUndefined();

    const { userId, token } = await signUp();
    await request(t.app.getHttpServer())
      .post('/api/v1/auth/verify-email')
      .set('Origin', process.env.WEB_ORIGIN!)
      .send({ token })
      .expect(200);
    const verified = await readUser(userId);
    await expect(run(userId)).rejects.toThrow(ConditionalCheckFailedException);
    expect(await readUser(userId)).toEqual(verified);
  });
});
