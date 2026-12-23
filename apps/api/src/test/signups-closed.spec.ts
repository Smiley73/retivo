// Sign-ups closed (SIGNUPS_OPEN=false): the refusal, the owner's first account, and what stays open.
import request from 'supertest';
import { GetCommand } from '@aws-sdk/lib-dynamodb';
import {
  STRONG_PASSWORD,
  bootstrapTestApp,
  freshEmail,
  login,
  scanAll,
  signupVerifyApprove,
  table,
  type TestApp,
} from './test-helpers.js';
import type { UserRow } from '../dynamo/types.js';

// Its own owner address: the default one is signed up by other suites sharing this worker's tables.
const OWNER = freshEmail('owner');

async function bootWith(signupsOpen: 'true' | 'false'): Promise<TestApp> {
  const prior = { ...process.env };
  process.env.SIGNUPS_OPEN = signupsOpen;
  process.env.APPROVER_EMAIL = OWNER;
  try {
    return await bootstrapTestApp();
  } finally {
    for (const key of ['SIGNUPS_OPEN', 'APPROVER_EMAIL']) {
      if (prior[key] === undefined) delete process.env[key];
      else process.env[key] = prior[key];
    }
  }
}

function signupStatus(t: TestApp): request.Test {
  return request(t.app.getHttpServer()).get('/api/v1/auth/signup-status');
}

function post(t: TestApp, route: string, body: object): request.Test {
  return request(t.app.getHttpServer())
    .post(`/api/v1/auth/${route}`)
    .set('Origin', process.env.WEB_ORIGIN!)
    .send(body);
}

describe('sign-ups closed', () => {
  let closed: TestApp;

  beforeAll(async () => {
    closed = await bootWith('false');
  });

  afterAll(async () => {
    await closed.app.close();
  });

  it('tells anyone sign-ups are closed', async () => {
    const res = await signupStatus(closed).expect(200);
    expect(res.body).toEqual({ signups: 'closed' });
  });

  it('tells anyone sign-ups are open under the default setting', async () => {
    const open = await bootstrapTestApp();
    try {
      const res = await signupStatus(open).expect(200);
      expect(res.body).toEqual({ signups: 'open' });
    } finally {
      await open.app.close();
    }
  });

  it('answers without reading a table', async () => {
    const send = jest.spyOn(closed.doc, 'send');
    try {
      await signupStatus(closed).expect(200);
      expect(send).not.toHaveBeenCalled();
    } finally {
      send.mockRestore();
    }
  });

  it('refuses a stranger before checking the password or writing anything', async () => {
    const email = freshEmail();

    for (const password of [STRONG_PASSWORD, 'weakpassword']) {
      const res = await post(closed, 'signup', { email, password });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('SIGNUPS_CLOSED');
    }

    const users = await scanAll<UserRow>(closed.doc, table(closed, 'TABLE_USER'));
    expect(users.filter((u) => u.emailLowercase === email)).toEqual([]);
    const reservation = await closed.doc.send(
      new GetCommand({
        TableName: table(closed, 'TABLE_EMAIL_RESERVATION'),
        Key: { emailLowercase: email },
      }),
    );
    expect(reservation.Item).toBeUndefined();
  });

  it('lets the owner create the first account, then refuses the owner like a stranger', async () => {
    const signup = await post(closed, 'signup', { email: OWNER, password: STRONG_PASSWORD });
    expect(signup.status).toBe(202);
    await post(closed, 'verify-email', { token: signup.body.verificationToken }).expect(200);
    await login(closed, OWNER);

    const owner = await post(closed, 'signup', { email: OWNER, password: STRONG_PASSWORD });
    const stranger = await post(closed, 'signup', { email: freshEmail(), password: STRONG_PASSWORD });
    expect(stranger.status).toBe(403);
    expect(owner.status).toBe(403);
    expect({ ...owner.body.error, traceId: null }).toEqual({ ...stranger.body.error, traceId: null });
  });

  it('still signs in and verifies accounts made while sign-ups were open', async () => {
    const open = await bootWith('true');
    try {
      const account = await signupVerifyApprove(open);
      const pending = await post(open, 'signup', { email: freshEmail(), password: STRONG_PASSWORD });
      expect(pending.status).toBe(202);

      await login(closed, account.email);
      await post(closed, 'verify-email', { token: pending.body.verificationToken }).expect(200);
    } finally {
      await open.app.close();
    }
  });
});
