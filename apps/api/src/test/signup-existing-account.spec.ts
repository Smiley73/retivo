// The notice to a verified account when someone signs up with its address, and the stamp that limits it to one a day. The default harness leaves
// SES disabled, so this suite builds its own app with SES_ENDPOINT set and a capturing SES_CLIENT fake.
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { SendEmailCommand, type SESClient } from '@aws-sdk/client-ses';
import { AppModule } from '../app.module.js';
import { HttpErrorFilter } from '../common/http-error.filter.js';
import { DYNAMO_DOC_CLIENT, SES_CLIENT } from '../aws/aws.module.js';
import { validateEnv } from '../common/env.config.js';
import { ensureLocalAwsResources } from '../aws/local-bootstrap.js';
import { UsersRepository } from '../dynamo/users.repository.js';
import { HibpClient } from '../auth/hibp-client.js';
import { STRONG_PASSWORD, freshEmail, table, userIdByEmail } from './test-helpers.js';

const DAY_SEC = 24 * 60 * 60;

describe('sign-up against an existing account', () => {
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
