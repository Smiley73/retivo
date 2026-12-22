// MfaEmailOtpRepository on DynamoDB Local: row round-trips and the capped, `sentAt`-pinned attempt reservation. The read consistency,
// which the emulator cannot show, is asserted on a stubbed document client.
import { randomUUID } from 'node:crypto';
import type { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import type { ConfigService } from '@nestjs/config';
import { bootstrapTestApp, type TestApp } from '../test/test-helpers.js';
import { MfaEmailOtpRepository, stepUpOtpPk } from './mfa-email-otp.repository.js';
import type { EnvConfig } from '../common/env.config.js';
import type { MfaEmailOtpRow } from './types.js';

describe('MfaEmailOtpRepository', () => {
  let t: TestApp;
  let repo: MfaEmailOtpRepository;

  beforeAll(async () => {
    t = await bootstrapTestApp();
    repo = t.module.get(MfaEmailOtpRepository);
  });

  afterAll(async () => {
    await t.app.close();
  });

  it('returns null for a user with no outstanding code', async () => {
    expect(await repo.get(randomUUID())).toBeNull();
  });

  it('round-trips a live code-hash row through put + get (numeric epoch-second TTL)', async () => {
    const userId = randomUUID();
    const row: MfaEmailOtpRow = {
      userId,
      codeHash: 'a'.repeat(64),
      expiresAt: Math.floor(Date.now() / 1000) + 600,
      sentAt: '2026-06-12T00:00:00.000Z',
      attempts: 0,
    };
    await repo.put(row);
    const got = await repo.get(userId);
    expect(got).toEqual(row);
    // The TTL is a Number so DynamoDB TTL can auto-purge it.
    expect(typeof got?.expiresAt).toBe('number');
  });

  it('deletes the row', async () => {
    const userId = randomUUID();
    await repo.put({
      userId,
      codeHash: 'b'.repeat(64),
      expiresAt: Math.floor(Date.now() / 1000) + 600,
      sentAt: '2026-06-12T00:00:00.000Z',
      attempts: 2,
    });
    await repo.delete(userId);
    expect(await repo.get(userId)).toBeNull();
  });

  function freshRow(userId: string, sentAt = '2026-06-12T00:00:00.000Z'): MfaEmailOtpRow {
    return {
      userId,
      codeHash: 'c'.repeat(64),
      expiresAt: Math.floor(Date.now() / 1000) + 600,
      sentAt,
      attempts: 0,
    };
  }

  it.each([
    {
      name: 'login',
      put: (userId: string) => repo.put(freshRow(userId)),
      reserve: (userId: string, sentAt: string) => repo.reserveAttempt(userId, sentAt, 5),
      get: (userId: string) => repo.get(userId),
    },
    {
      name: 'step-up',
      put: (userId: string) => repo.putStepUp(freshRow(stepUpOtpPk(userId))),
      reserve: (userId: string, sentAt: string) => repo.reserveAttemptStepUp(userId, sentAt, 5),
      get: (userId: string) => repo.getStepUp(userId),
    },
  ])('admits exactly 5 of 20 concurrent reservations on the $name row', async (ops) => {
    const userId = randomUUID();
    await ops.put(userId);

    const results = await Promise.all(
      Array.from({ length: 20 }, () => ops.reserve(userId, freshRow(userId).sentAt)),
    );

    expect(results.filter((n) => n !== null).sort()).toEqual([1, 2, 3, 4, 5]);
    expect((await ops.get(userId))?.attempts).toBe(5);
  });

  it('refuses a reservation against a replaced row and leaves the new count at 0', async () => {
    const userId = randomUUID();
    const old = freshRow(userId);
    await repo.put(old);
    await repo.put(freshRow(userId, '2026-06-12T00:01:00.000Z'));

    expect(await repo.reserveAttempt(userId, old.sentAt, 5)).toBeNull();
    expect((await repo.get(userId))?.attempts).toBe(0);
  });
});

describe('MfaEmailOtpRepository read consistency', () => {
  it.each(['get', 'getStepUp'] as const)('%s sends a strongly consistent read', async (method) => {
    const send = jest.fn().mockResolvedValue({});
    const repo = new MfaEmailOtpRepository(
      { send } as unknown as DynamoDBDocumentClient,
      { get: () => 'test-otp-table' } as unknown as ConfigService<EnvConfig, true>,
    );

    await repo[method]('user-1');

    expect((send.mock.calls[0][0] as GetCommand).input.ConsistentRead).toBe(true);
  });
});
