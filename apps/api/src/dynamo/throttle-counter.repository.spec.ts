// ThrottleCounterRepository's increment contract on DynamoDB Local: a fresh key starts a one-hit window, hits accumulate in an open window, an expired window resets to one hit though the emulator never TTL-sweeps the row,
// and concurrent increments lose no updates; and reserveSignupSlot's cap per UTC day. The cross-instance guarantee lives in shared-throttle-counters.spec.ts.
import { randomInt, randomUUID } from 'node:crypto';
import { GetCommand } from '@aws-sdk/lib-dynamodb';
import { bootstrapTestApp, table, type TestApp } from '../test/test-helpers.js';
import { ThrottleCounterRepository } from './throttle-counter.repository.js';

describe('ThrottleCounterRepository', () => {
  let t: TestApp;
  let repo: ThrottleCounterRepository;

  beforeAll(async () => {
    t = await bootstrapTestApp();
    repo = t.module.get(ThrottleCounterRepository);
  });

  afterAll(async () => {
    await t.app.close();
  });

  it('starts a fresh key at one hit, with a window ending ~windowMs out', async () => {
    const key = randomUUID();
    const before = Date.now();
    const result = await repo.increment(key, 60_000, new AbortController().signal);
    const after = Date.now();

    expect(result.hits).toBe(1);
    expect(result.windowEndMs).toBeGreaterThanOrEqual(before + 60_000);
    expect(result.windowEndMs).toBeLessThanOrEqual(after + 60_000);
  });

  it('accumulates hits within a still-open window', async () => {
    const key = randomUUID();
    await repo.increment(key, 60_000, new AbortController().signal);
    await repo.increment(key, 60_000, new AbortController().signal);
    const third = await repo.increment(key, 60_000, new AbortController().signal);

    expect(third.hits).toBe(3);
  });

  it('resets to one hit once the stored window has ended, even though the row is still present', async () => {
    const key = randomUUID();
    const first = await repo.increment(key, 50, new AbortController().signal);
    expect(first.hits).toBe(1);

    // The emulator never TTL-sweeps, so the row is still there: waiting past the window proves the reset is read from `windowEnd`, not the row's absence.
    await new Promise((resolve) => setTimeout(resolve, 100));

    const second = await repo.increment(key, 60_000, new AbortController().signal);
    expect(second.hits).toBe(1);
    expect(second.windowEndMs).toBeGreaterThan(first.windowEndMs);
  });

  it('concurrent increments on one key total exactly the number issued (no lost updates)', async () => {
    const key = randomUUID();
    const CONCURRENCY = 20;
    const results = await Promise.all(
      Array.from({ length: CONCURRENCY }, () =>
        repo.increment(key, 60_000, new AbortController().signal),
      ),
    );

    const hits = results.map((r) => r.hits).sort((a, b) => a - b);
    expect(hits).toEqual(Array.from({ length: CONCURRENCY }, (_, i) => i + 1));
  });

  const DAY_MS = 24 * 60 * 60 * 1000;
  // Midnight UTC of a far-future day, so no other test or run touches its count.
  const unusedMidnight = () => Date.UTC(2100, 0, 1) + randomInt(1_000_000) * DAY_MS;

  it('gives out exactly the limit of sign-up slots when four times as many are asked at once', async () => {
    const day = new Date(unusedMidnight());
    const LIMIT = 5;

    const results = await Promise.all(Array.from({ length: 4 * LIMIT }, () => repo.reserveSignupSlot(day, LIMIT)));

    expect(results.filter(Boolean)).toHaveLength(LIMIT);
    const row = await t.doc.send(
      new GetCommand({
        TableName: table(t, 'TABLE_PASSKEY_CHALLENGE'),
        Key: { key: `throttle:signup:${day.toISOString().slice(0, 10)}` },
      }),
    );
    expect(row.Item?.hits).toBe(LIMIT);
    // In epoch seconds: past the end of the day it counts, and gone within about two days.
    expect(row.Item?.expiresAt).toBeGreaterThan((day.getTime() + DAY_MS) / 1000);
    expect(row.Item?.expiresAt).toBeLessThanOrEqual((day.getTime() + 2 * DAY_MS) / 1000);
  });

  it('counts sign-up slots per UTC day', async () => {
    const midnight = unusedMidnight();
    const reserveAt = (offsetMs: number) => repo.reserveSignupSlot(new Date(midnight + offsetMs), 1);

    expect(await reserveAt(-1000)).toBe(true);
    expect(await reserveAt(1000)).toBe(true);
    expect(await reserveAt(DAY_MS - 1000)).toBe(false);
  });

  it('rejects when the abort signal has already fired', async () => {
    const key = randomUUID();
    const controller = new AbortController();
    controller.abort();

    await expect(repo.increment(key, 60_000, controller.signal)).rejects.toBeTruthy();
  });
});
