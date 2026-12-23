// Sign-up against an address that is already taken: the notice mailed to it, the stamp that limits it to one a day, and what a waiting sign-up
// keeps. The default harness leaves SES disabled, so this suite builds its own app with SES_ENDPOINT set and a capturing SES_CLIENT fake.
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { SendEmailCommand, type SESClient } from '@aws-sdk/client-ses';
import { AppModule } from '../app.module.js';
import { HttpErrorFilter } from '../common/http-error.filter.js';
import { DYNAMO_DOC_CLIENT, SES_CLIENT } from '../aws/aws.module.js';
import { validateEnv } from '../common/env.config.js';
import { ensureLocalAwsResources } from '../aws/local-bootstrap.js';
import { UsersRepository } from '../dynamo/users.repository.js';
import type { EmailVerificationRow, UserRow } from '../dynamo/types.js';
import { SignupService } from '../auth/signup.service.js';
import { HibpClient } from '../auth/hibp-client.js';
import {
  STRONG_PASSWORD,
  approvePendingSignup,
  freshDeviceId,
  freshEmail,
  scanAll,
  table,
  userIdByEmail,
} from './test-helpers.js';

const DAY_SEC = 24 * 60 * 60;

describe('sign-up against an address that is already taken', () => {
  let app: INestApplication;
  let moduleRef: TestingModule;
  let doc: DynamoDBDocumentClient;
  let prevSesEndpoint: string | undefined;
  const sent: SendEmailCommand[] = [];

  beforeAll(async () => {
    // `sesEnabled` is read once at construction.
    prevSesEndpoint = process.env.SES_ENDPOINT;
    process.env.SES_ENDPOINT = 'http://localhost:4566';
    await ensureLocalAwsResources(validateEnv());

    const sesFake = {
      send: (cmd: unknown) => {
        if (cmd instanceof SendEmailCommand) sent.push(cmd);
        return Promise.resolve({});
      },
      destroy: () => undefined,
    } as unknown as SESClient;
    moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(SES_CLIENT)
      .useValue(sesFake)
      // Never reach api.pwnedpasswords.com from a test.
      .overrideProvider(HibpClient)
      .useValue({ isPwned: async () => false })
      .compile();
    app = moduleRef.createNestApplication({ bufferLogs: true });
    app.useLogger(false);
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    app.useGlobalFilters(new HttpErrorFilter());
    app.setGlobalPrefix('api/v1');
    await app.init();
    doc = moduleRef.get<DynamoDBDocumentClient>(DYNAMO_DOC_CLIENT);
  });

  afterAll(async () => {
    await app.close();
    doc.destroy();
    if (prevSesEndpoint === undefined) delete process.env.SES_ENDPOINT;
    else process.env.SES_ENDPOINT = prevSesEndpoint;
  });

  function post(route: string, body: object): request.Test {
    return request(app.getHttpServer())
      .post(`/api/v1/auth/${route}`)
      .set('Origin', process.env.WEB_ORIGIN!)
      .send(body);
  }

  async function verifiedAccount(): Promise<{ email: string; userId: string }> {
    const email = freshEmail();
    const signup = await post('signup', { email, password: STRONG_PASSWORD }).expect(202);
    await post('verify-email', { token: signup.body.verificationToken }).expect(200);
    return { email, userId: await userIdByEmail({ module: moduleRef, doc }, email) };
  }

  async function row(tableKey: string, key: Record<string, string>): Promise<Record<string, unknown> | undefined> {
    const res = await doc.send(
      new GetCommand({ TableName: table({ module: moduleRef }, tableKey), Key: key, ConsistentRead: true }),
    );
    return res.Item;
  }

  async function waitingSignup(): Promise<{ email: string; userId: string; token: string }> {
    const email = freshEmail();
    const signup = await post('signup', { email, password: STRONG_PASSWORD, firstName: 'Ada' }).expect(202);
    const userId = await userIdByEmail({ module: moduleRef, doc }, email);
    return { email, userId, token: signup.body.verificationToken as string };
  }

  it('leaves a waiting sign-up untouched by a second one, so only its own password and link work', async () => {
    const { email, userId, token } = await waitingSignup();
    const otherPassword = 'NewPassw0rd!Better';
    const stored = async () => ({
      reservation: await row('TABLE_EMAIL_RESERVATION', { emailLowercase: email }),
      user: await row('TABLE_USER', { userId }),
      credential: await row('TABLE_CREDENTIAL', { userId }),
      verifications: (
        await scanAll<EmailVerificationRow>(doc, table({ module: moduleRef }, 'TABLE_EMAIL_VERIFICATION'))
      ).filter((v) => v.userId === userId),
    });
    const before = await stored();
    expect(before.verifications).toHaveLength(1);

    await post('signup', { email, password: otherPassword, firstName: 'Mallory' }).expect(202);

    const after = await stored();
    // The notice stamp is the one write this sign-up may make.
    delete after.user?.signupNoticeSentAt;
    expect(after).toEqual(before);

    const verify = await post('verify-email', { token }).expect(200);
    await approvePendingSignup(app, verify.body.approvalToken as string);
    const signIn = (password: string) => post('login', { email, password, deviceId: freshDeviceId() });
    await signIn(STRONG_PASSWORD).expect(200);
    const refused = await signIn(otherPassword).expect(401);
    expect(refused.body.error.code).toBe('INVALID_CREDENTIALS');
  });

  it('tells a waiting address once, with no link and nothing from the request', async () => {
    const { email } = await waitingSignup();
    const attempt = () =>
      post('signup', {
        email: email.toUpperCase(),
        password: STRONG_PASSWORD,
        firstName: 'Mallory',
        lastName: 'Intruder',
      }).expect(202);
    const before = sent.length;

    await attempt();
    const mails = sent.slice(before).map((cmd) => cmd.input);
    expect(mails).toHaveLength(1);
    expect(mails[0]!.Destination?.ToAddresses).toEqual([email]);
    expect(mails[0]!.Message?.Subject?.Data).toBe('A sign-up with your email address is already waiting');
    expect(JSON.stringify(mails[0])).not.toMatch(/https?:|href|token|Mallory|Intruder/i);

    // Hashing alone can outlast the floor, which is measured after it.
    const hash = jest.spyOn(SignupService, 'hashPassword').mockResolvedValue('unused');
    try {
      const start = Date.now();
      await attempt();
      expect(Date.now() - start).toBeGreaterThanOrEqual(200);
    } finally {
      hash.mockRestore();
    }
    expect(sent.slice(before)).toHaveLength(1);
  });

  it('replaces a lapsed sign-up once when several sign-ups arrive together, refusing none', async () => {
    const { email, userId } = await waitingSignup();
    await doc.send(
      new UpdateCommand({
        TableName: table({ module: moduleRef }, 'TABLE_USER'),
        Key: { userId },
        UpdateExpression: 'SET signupExpiresAt = :past',
        ExpressionAttributeValues: { ':past': Math.floor(Date.now() / 1000) - 60 },
      }),
    );

    const answers = await Promise.all(
      Array.from({ length: 8 }, () => post('signup', { email, password: STRONG_PASSWORD })),
    );

    expect(answers.map((res) => res.status)).toEqual(Array(8).fill(202));
    const holders = (await scanAll<UserRow>(doc, table({ module: moduleRef }, 'TABLE_USER'))).filter(
      (u) => u.emailLowercase === email,
    );
    expect(holders).toHaveLength(1);
    expect(holders[0]!.userId).not.toBe(userId);
    const reservation = await row('TABLE_EMAIL_RESERVATION', { emailLowercase: email });
    expect(reservation?.userId).toBe(holders[0]!.userId);
    await expect(row('TABLE_CREDENTIAL', { userId: holders[0]!.userId })).resolves.toBeDefined();
  });

  it('mails the stored address at most once a day, with nothing from the request', async () => {
    const { email, userId } = await verifiedAccount();
    const attempt = () =>
      post('signup', {
        email: email.toUpperCase(),
        password: STRONG_PASSWORD,
        firstName: 'Mallory',
        lastName: 'Intruder',
      }).expect(202);
    const notices = () =>
      sent
        .map((cmd) => cmd.input)
        .filter(
          (mail) =>
            mail.Destination?.ToAddresses?.[0] === email &&
            mail.Message?.Subject?.Data === 'Someone tried to sign up with your email address',
        );

    const ageStamp = (ageSec: number) =>
      doc.send(
        new UpdateCommand({
          TableName: table({ module: moduleRef }, 'TABLE_USER'),
          Key: { userId },
          UpdateExpression: 'SET signupNoticeSentAt = :past',
          ExpressionAttributeValues: { ':past': new Date(Date.now() - ageSec * 1000).toISOString() },
        }),
      );

    await attempt();
    await attempt();
    expect(notices()).toHaveLength(1);
    expect(JSON.stringify(notices()[0])).not.toMatch(/Mallory|Intruder/);

    await ageStamp(DAY_SEC - 60);
    await attempt();
    expect(notices()).toHaveLength(1);

    await ageStamp(DAY_SEC + 60);
    await attempt();
    expect(notices()).toHaveLength(2);
  });

  it('lets one of several concurrent stamps win', async () => {
    const { userId } = await verifiedAccount();
    const users = moduleRef.get(UsersRepository);
    const results = await Promise.all(
      Array.from({ length: 8 }, () => users.stampSignupNotice(userId, DAY_SEC)),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it('does not create a row when the account is gone', async () => {
    const users = moduleRef.get(UsersRepository);
    const userId = randomUUID();
    await expect(users.stampSignupNotice(userId, DAY_SEC)).resolves.toBe(false);
    await expect(users.findByIdConsistent(userId)).resolves.toBeNull();
  });
});
