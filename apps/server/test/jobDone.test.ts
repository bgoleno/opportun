// What a handler is told once its job's row is done (JobHandler.onDone,
// https://github.com/bgoleno/opportun/issues/871).
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { PostgresConfig } from '../src/config';
import { jobs } from '../src/db/schema';
import { registerJob, unregisterJob } from '../src/jobs/registry';
import { runDueJobs, startRunner } from '../src/jobs/runner';
import { DemoResetGate, HOLD_LIMIT_MS } from '../src/lib/demoResetGate';
import { enqueue } from '../src/lib/jobQueue';
import { useApi } from './api';
import { testDialect } from './db';
import { captureLogs } from './helpers';

const KIND = 'test.done';
const FAILED = 'what follows a job that is done failed';
let logs = captureLogs();
const boot = useApi(() => ({ logStream: logs }));
beforeEach(() => {
  logs = captureLogs();
});
const open: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  unregisterJob(KIND);
  for (const end of open.splice(0).reverse()) await end().catch(() => undefined);
});
const until = async (done: () => Promise<boolean> | boolean): Promise<void> => {
  for (let i = 0; i < 400; i += 1) {
    if (await done()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('never came');
};
const statusOf = async (app: FastifyInstance, id: string) =>
  (await app.db.select().from(jobs).where(eq(jobs.id, id)).get())?.status;

interface Told {
  status: string | undefined;
  payload: unknown;
  userId: string | null;
}
async function setUp(
  over: {
    run?: (app: FastifyInstance, id: string) => Promise<void>;
    onDone?: () => Promise<void>;
    maxAttempts?: number;
  } = {},
) {
  const { app, a } = await boot({ logLevel: 'warn' });
  const told: Told[] = [];
  let id = '';
  registerJob({
    kind: KIND,
    payloadSchema: z.object({ text: z.string() }),
    maxAttempts: over.maxAttempts ?? 3,
    transientPayloadKeys: ['text'],
    run: async () => await over.run?.(app, id),
    async onDone(db, payload, { userId }) {
      const row = await db.select().from(jobs).where(eq(jobs.id, id)).get();
      told.push({ status: row?.status, payload, userId });
      await over.onDone?.();
    },
  });
  const add = async (userId?: string) => {
    id = await enqueue(
      app.db,
      KIND,
      { text: 'a' },
      { dedupeKey: 'key', ...(userId === undefined ? {} : { userId }) },
    );
    return id;
  };
  const run = () => runDueJobs(app.db, { services: { log: app.log } });
  return { app, a, told, add, run };
}

it('is told once, with the payload that ran, after the row is done', async () => {
  const t = await setUp();
  const id = await t.add(t.a.userId);
  await t.run();
  expect(t.told).toEqual([{ status: 'done', payload: { text: 'a' }, userId: t.a.userId }]);
  expect(await statusOf(t.app, id)).toBe('done');
});

it('an error in it is logged, and the job is done all the same', async () => {
  const t = await setUp({ onDone: () => Promise.reject(new Error('fell over')) });
  const id = await t.add();
  await t.run();
  expect(await statusOf(t.app, id)).toBe('done');
  expect(logs.lines.filter((l) => l.includes(FAILED) && l.includes(KIND))).toHaveLength(1);
});

it.each([1, 3])('is not told of a run that threw (%i attempts)', async (maxAttempts) => {
  const t = await setUp({ maxAttempts, run: () => Promise.reject(new Error('fell over')) });
  const id = await t.add();
  await t.run();
  expect(await statusOf(t.app, id)).toBe(maxAttempts === 1 ? 'dead' : 'pending');
  expect(t.told).toEqual([]);
});

it('is not told of a claim that was lost', async () => {
  const t = await setUp({
    run: (app, id) =>
      app.db.update(jobs).set({ attempts: 2 }).where(eq(jobs.id, id)).run() as Promise<never>,
  });
  await t.add();
  await t.run();
  expect(t.told).toEqual([]);
});

describe('under the demo reset’s hold', () => {
  it.each([
    [0, 1],
    [900, 0],
  ])('a run of %i ms: told %i times', async (ms, times) => {
    const t = await setUp({ run: () => new Promise((r) => setTimeout(r, ms)) });
    const id = await t.add();
    const runner = startRunner(t.app.db, {
      intervalMs: 20,
      workers: 1,
      services: {
        log: t.app.log,
        demoResetGate: new DemoResetGate({ stopMarginMs: HOLD_LIMIT_MS - 400 }),
      },
    });
    open.push(() => runner.stop());
    await until(async () => (await statusOf(t.app, id)) === 'done');
    await runner.stop();
    expect(t.told).toHaveLength(times);
  });
});

describe.runIf(testDialect === 'postgres')('the row could not be written at once', () => {
  it.each([
    ['in time', 60_000],
    ['past the limit, by the sweep', 100],
  ])('%s: told once, after it is', async (_when, limitMs) => {
    const t = await setUp();
    const by = new pg.Client({ connectionString: (t.app.config.db as PostgresConfig).url });
    by.on('error', () => undefined);
    await by.connect();
    open.push(() => by.end());
    await by.query(`CREATE FUNCTION refuse_done() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN RAISE EXCEPTION 'refused' USING ERRCODE = '57P03'; END $$`);
    await by.query(`CREATE TRIGGER refuse_done BEFORE UPDATE ON jobs FOR EACH ROW
      WHEN (NEW.status = 'done') EXECUTE FUNCTION refuse_done()`);
    const id = await t.add();
    const errors: unknown[] = [];
    const runner = startRunner(t.app.db, {
      intervalMs: 20,
      workers: 1,
      sweepMs: 60,
      rowRetry: { firstMs: 10, maxMs: 20, limitMs },
      services: { log: t.app.log },
      onError: (err) => errors.push(err),
    });
    open.push(() => runner.stop());
    if (limitMs < 1000) await until(() => errors.length > 0);
    else await until(() => logs.lines.some((l) => l.includes('row could not be written')));
    expect(t.told).toEqual([]);
    await by.query('DROP TRIGGER refuse_done ON jobs');
    await until(async () => (await statusOf(t.app, id)) === 'done' && t.told.length > 0);
    await runner.stop();
    expect(t.told.map((x) => x.status)).toEqual(['done']);
  });
});
