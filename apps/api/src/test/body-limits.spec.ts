// Request-body limits: 5 MiB on POST /sync/push, 100 KiB everywhere else, over a socket and through the deployed Lambda chain.
import 'reflect-metadata';
import request from 'supertest';
import { gzipSync } from 'node:zlib';
import type { INestApplication } from '@nestjs/common';
import type { APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import type { Express } from 'express';
import { configure as serverlessExpress } from '@codegenie/serverless-express';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { S3Client } from '@aws-sdk/client-s3';
import type { SESClient } from '@aws-sdk/client-ses';
import type { LambdaClient } from '@aws-sdk/client-lambda';
import { MAX_KEY_ENVELOPE_BLOB_LEN } from '@retirement/contracts';
import { DYNAMO_DOC_CLIENT, S3_CLIENT, SES_CLIENT, LAMBDA_CLIENT } from '../aws/aws.module.js';
import { ActivateKeyEnvelopesDto } from '../auth/dto/auth.dto.js';
import { ensureLocalAwsResources } from '../aws/local-bootstrap.js';
import { validateEnv } from '../common/env.config.js';
import { createApp } from '../lambda.js';
import type { MutationLogRow } from '../dynamo/types.js';
import { dtoViolations } from './dto-validation.js';
import {
  authSet,
  bootstrapTestApp,
  makeMutation,
  scanAll,
  signupVerifyLogin,
  table,
  type TestApp,
} from './test-helpers.js';

const GENERAL_LIMIT = 100 * 1024;
const PUSH_LIMIT = 5 * 1024 * 1024;

/** A JSON document of exactly `bytes` bytes. */
function jsonOfSize(bytes: number): string {
  return JSON.stringify({ pad: 'x'.repeat(bytes - '{"pad":""}'.length) });
}

describe('request body limits', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await bootstrapTestApp();
  });
  afterAll(async () => {
    await t.app.close();
  });

  function post(path: string, contentType: string, body: string) {
    return request(t.app.getHttpServer())
      .post(path)
      .set('Origin', process.env.WEB_ORIGIN!)
      .set('Content-Type', contentType)
      .send(body);
  }

  it.each(['application/json', 'text/plain'])('answers 413 to a %s body just over 100 KiB', async (contentType) => {
    const res = await post('/api/v1/auth/login', contentType, jsonOfSize(GENERAL_LIMIT + 1));
    expect(res.status).toBe(413);
    expect(res.body.error.code).toBe('PAYLOAD_TOO_LARGE');
    const atLimit = await post('/api/v1/auth/login', contentType, jsonOfSize(GENERAL_LIMIT));
    expect(atLimit.status).toBe(400);
  });

  it.each([
    ['Content-Type', 'application/json; charset=iso-8859-1'],
    ['Content-Encoding', 'compress'],
  ])('answers 413, not 415, to an oversized body with an unsupported %s', async (header, value) => {
    const send = (bytes: number) =>
      request(t.app.getHttpServer())
        .post('/api/v1/auth/login')
        .set('Origin', process.env.WEB_ORIGIN!)
        .set('Content-Type', 'application/json')
        .set(header, value)
        .send(jsonOfSize(bytes));
    const res = await send(GENERAL_LIMIT + 1);
    expect(res.status).toBe(413);
    expect(res.body.error.code).toBe('PAYLOAD_TOO_LARGE');
    expect((await send(GENERAL_LIMIT)).status).toBe(415);
  });

  it('applies the limit to the inflated size of a compressed body', async () => {
    const res = await request(t.app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('Origin', process.env.WEB_ORIGIN!)
      .set('Content-Type', 'application/json')
      .set('Content-Encoding', 'gzip')
      .serialize((body) => body as string)
      .send(gzipSync(jsonOfSize(GENERAL_LIMIT + 1)) as unknown as string);
    expect(res.status).toBe(413);
  });

  it('gives only the exact push path the push limit', async () => {
    const s = await signupVerifyLogin(t);
    const payload = { encryptionVersion: 1, keyId: 'k', alg: 'AES-256-GCM', nonce: 'n', ciphertext: 'x'.repeat(50_000) };
    const body = {
      deviceId: s.deviceId,
      householdId: s.householdId,
      mutations: [1, 2, 3].map(() => makeMutation(s, { payload })),
      freshnessHead: { freshnessCounter: 1, cursorTag: 'a'.repeat(43) },
    };
    expect(JSON.stringify(body).length).toBeGreaterThan(GENERAL_LIMIT);
    const push = (path: string) => authSet(s)(request(t.app.getHttpServer()).post(path)).send(body);

    expect((await push('/api/v1/sync/push/')).status).toBe(413);
    expect((await push('/api/v1/sync/push')).status).toBe(201);
    const rows = await scanAll<MutationLogRow>(t.doc, table(t, 'TABLE_MUTATION_LOG'));
    expect(rows.filter((r) => r.householdId === s.householdId)).toHaveLength(3);

    // 403: parsed, then refused for want of a CSRF token.
    expect((await post('/api/v1/sync/push', 'application/json', jsonOfSize(PUSH_LIMIT))).status).toBe(403);
    const tooLarge = await post('/api/v1/sync/push', 'application/json', jsonOfSize(PUSH_LIMIT + 1));
    expect(tooLarge.status).toBe(413);
    expect(tooLarge.body.error.code).toBe('PAYLOAD_TOO_LARGE');
  });

  it('accepts a key-envelope activation of 16 slots with every string at its cap', async () => {
    const at = (length: number) => 'a'.repeat(length);
    const slot = {
      householdId: at(80),
      slotId: at(80),
      slotType: 'passkey_prf',
      kdf: { algorithm: at(64), iterations: 600_000, m: 65_536, t: 3, p: 4, salt: at(256) },
      prfSalt: at(256),
      credentialBinding: at(2048),
      wrappedKey: at(MAX_KEY_ENVELOPE_BLOB_LEN),
      encryptionVersion: 1,
      createdAt: at(64),
      updatedAt: at(64),
      rotatedAt: at(64),
    };
    const body = {
      slots: Array.from({ length: 16 }, () => slot),
      envelopeSetVersion: 1,
      expectedEnvelopeSetVersion: 0,
      envelopeSetTag: at(MAX_KEY_ENVELOPE_BLOB_LEN),
    };
    expect(dtoViolations(ActivateKeyEnvelopesDto, body)).toEqual([]);
    const over = at(MAX_KEY_ENVELOPE_BLOB_LEN + 1);
    expect(
      dtoViolations(ActivateKeyEnvelopesDto, { ...body, slots: [{ ...slot, wrappedKey: over }], envelopeSetTag: over }),
    ).toEqual(['slots.0.wrappedKey:maxLength', 'envelopeSetTag:maxLength']);

    const res = await post('/api/v1/auth/key-envelopes/activate', 'application/json', JSON.stringify(body));
    expect(res.status).not.toBe(413);
  });
});

describe('request body limits on the Lambda path', () => {
  let app: INestApplication;
  let lambdaHandler: (event: unknown, context: unknown) => Promise<APIGatewayProxyStructuredResultV2>;

  beforeAll(async () => {
    await ensureLocalAwsResources(validateEnv());
    app = await createApp();
    lambdaHandler = serverlessExpress({ app: app.getHttpAdapter().getInstance() as Express }) as unknown as typeof lambdaHandler;
  }, 60000);

  afterAll(async () => {
    if (!app) return;
    const clients = [
      app.get<DynamoDBDocumentClient>(DYNAMO_DOC_CLIENT),
      app.get<S3Client>(S3_CLIENT),
      app.get<SESClient>(SES_CLIENT),
      app.get<LambdaClient>(LAMBDA_CLIENT),
    ];
    await app.close();
    clients.forEach((client) => client.destroy());
  });

  function invoke(path: string, body: string) {
    return lambdaHandler(
      {
        version: '2.0',
        routeKey: '$default',
        rawPath: path,
        rawQueryString: '',
        headers: { 'content-type': 'application/json', origin: process.env.WEB_ORIGIN! },
        requestContext: { http: { method: 'POST', path, protocol: 'HTTP/1.1', sourceIp: '203.0.113.9' } },
        body,
        isBase64Encoded: false,
      },
      {},
    );
  }

  it('takes the shared limits', async () => {
    expect((await invoke('/api/v1/auth/login', jsonOfSize(GENERAL_LIMIT + 1))).statusCode).toBe(413);
    // 403: parsed, then refused for want of a CSRF token.
    expect((await invoke('/api/v1/sync/push', jsonOfSize(200 * 1024))).statusCode).toBe(403);
  });
});
