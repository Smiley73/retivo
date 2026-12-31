// The daily sign-up limit (SIGNUP_DAILY_LIMIT): what uses a slot, the refusal at the limit and the owner's exemption.
import request from 'supertest';
import { DeleteCommand, GetCommand } from '@aws-sdk/lib-dynamodb';
import {
  STRONG_PASSWORD,
  bootstrapTestApp,
  freshDeviceId,
  freshEmail,
  scanAll,
  table,
  type TestApp,
} from './test-helpers.js';
import { SignupService } from '../auth/signup.service.js';
import type { UserRow } from '../dynamo/types.js';

// Its own owner address: the default one is signed up by other suites sharing this worker's tables.
const OWNER = freshEmail('owner');
const LIMIT = 2;

// MFA is on so that sign-in at the limit goes as far as an emailed code.
async function bootWith(signupsOpen: 'true' | 'false'): Promise<TestApp> {
  const overrides = {
    SIGNUP_DAILY_LIMIT: String(LIMIT),
    SIGNUPS_OPEN: signupsOpen,
    APPROVER_EMAIL: OWNER,
    AUTH_MFA_ENFORCED: 'true',
  };
  const prior = { ...process.env };
  Object.assign(process.env, overrides);
  try {
    return await bootstrapTestApp();
  } finally {
    for (const key of Object.keys(overrides)) {
      if (prior[key] === undefined) delete process.env[key];
      else process.env[key] = prior[key];
    }
  }
}

function post(t: TestApp, route: string, body: object): request.Test {
  return request(t.app.getHttpServer())
    .post(`/api/v1/auth/${route}`)
    .set('Origin', process.env.WEB_ORIGIN!)
    .send(body);
}

function signup(t: TestApp, email: string = freshEmail(), password: string = STRONG_PASSWORD): request.Test {
  return post(t, 'signup', { email, password });
}

function counterKey(t: TestApp) {
  return {
    TableName: table(t, 'TABLE_PASSKEY_CHALLENGE'),
    Key: { key: `throttle:signup:${new Date().toISOString().slice(0, 10)}` },
  };
}

async function slotsUsed(t: TestApp): Promise<number | undefined> {
  const row = await t.doc.send(new GetCommand(counterKey(t)));
  return row.Item?.hits as number | undefined;
}

describe('daily sign-up limit', () => {
  let open: TestApp;

  beforeAll(async () => {
    // Noon today, so no case straddles 00:00 UTC. Only Date is faked: the app's timers must run.
    jest.useFakeTimers({
      now: new Date().setUTCHours(12, 0, 0, 0),
      doNotFake: [
        'hrtime',
        'nextTick',
        'performance',
        'queueMicrotask',
        'setImmediate',
        'clearImmediate',
        'setInterval',
        'clearInterval',
        'setTimeout',
        'clearTimeout',
      ],
    });
    open = await bootWith('true');
  });

  beforeEach(async () => {
    await open.doc.send(new DeleteCommand(counterKey(open)));
  });

  afterAll(async () => {
    await open.app.close();
    jest.useRealTimers();
  });

  it('counts every submission, a repeated address included, and refuses the next one before hashing or writing', async () => {
    const first = freshEmail();
    await signup(open, first).expect(202);
    await signup(open, first);
    const credentials = () => scanAll(open.doc, table(open, 'TABLE_CREDENTIAL'));
    const credentialsBefore = (await credentials()).length;
    const hash = jest.spyOn(SignupService, 'hashPassword');

    const email = freshEmail();
    const res = await signup(open, email);

    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe('SIGNUP_DAILY_LIMIT_REACHED');
    expect(res.body.error.message).toBe(
      'This server has reached its sign-up limit for today. Try again tomorrow.',
    );
    expect(res.headers['retry-after']).toBeUndefined();
    expect(hash).not.toHaveBeenCalled();
    hash.mockRestore();
    const users = await scanAll<UserRow>(open.doc, table(open, 'TABLE_USER'));
    expect(users.filter((u) => u.emailLowercase === email)).toEqual([]);
    const reservation = await open.doc.send(
      new GetCommand({ TableName: table(open, 'TABLE_EMAIL_RESERVATION'), Key: { emailLowercase: email } }),
    );
    expect(reservation.Item).toBeUndefined();
    expect(await credentials()).toHaveLength(credentialsBefore);
  });

  it('uses no slot for a weak password or a refusal on a closed server', async () => {
    await signup(open, freshEmail(), 'weakpassword').expect(400);
    const closed = await bootWith('false');
    try {
      await signup(closed).expect(403);
    } finally {
      await closed.app.close();
    }

    expect(await slotsUsed(open)).toBeUndefined();
    for (let i = 0; i < LIMIT; i++) await signup(open).expect(202);
  });

  it('lets the unverified owner past a full count, then holds the verified owner to it and nothing else', async () => {
    const pending = freshEmail();
    await signup(open, pending).expect(202);
    await signup(open).expect(202);

    // A padded copy would be a second account, so it is not the owner's address.
    await signup(open, `\u3000${OWNER}`).expect(429);
    const owner = await signup(open, OWNER).expect(202);
    expect(await slotsUsed(open)).toBe(LIMIT);
    await post(open, 'verify-email', { token: owner.body.verificationToken }).expect(200);
    const again = await signup(open, OWNER).expect(429);
    expect(again.body.error.code).toBe('SIGNUP_DAILY_LIMIT_REACHED');

    const login = await post(open, 'login', {
      email: OWNER,
      password: STRONG_PASSWORD,
      deviceId: freshDeviceId(),
    }).expect(200);
    await post(open, 'mfa/email/send', { challengeToken: login.body.challengeToken }).expect(202);
    await post(open, 'resend-verification', { email: pending }).expect(202);
    const reset = await post(open, 'request-password-reset', { email: OWNER }).expect(202);
    await post(open, 'reset-password', { token: reset.body.resetToken, newPassword: `${STRONG_PASSWORD}2` }).expect(204);
  });
});
