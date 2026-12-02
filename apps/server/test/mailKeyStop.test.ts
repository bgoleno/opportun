// A refused key stops the mail tasks that would use it, the short check too, until what they are called
// with changes (https://github.com/bgoleno/opportun/issues/1073; tl's design with sec's conditions,
// there). Every message is made up and the provider is mocked.
import { AiUnavailableError, runStructured, type ModelPolicy } from '@opportun/ai';
import { eq, like } from 'drizzle-orm';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { communications, secrets, settings, users } from '../src/db/schema';
import { aiTarget, policyKey, setAiOverride, writeSetting } from '../src/lib/ai';
import { setRaceHook } from '../src/lib/racePoints';
import { deleteSecret, putSecret } from '../src/lib/secretBox';
import * as secretBox from '../src/lib/secretBox';
import { gateMessage } from '../src/lib/triageGate';
import { ingestInbound } from '../src/jobs/mailIngest';
import { drainWaitingMessages, sweepWaitingMessages } from '../src/jobs/classifyWaiting';
import { resumeClassifyAfterKeyChange } from '../src/jobs/classifyWaiting';
import { clearKeyRefused, keyRefused, markKeyRefused, readRefused } from '../src/repos/keyStop';
import { reclassify } from '../src/repos/communications';
import { useApi } from './api';
import {
  ctxOf,
  DAY,
  drain,
  FOLLOW_UP,
  jobsOf,
  MINUTE,
  NOW,
  onlySchedule,
  rowOf,
  stored,
  waitOf,
} from './classifyWaitingFixtures';
import type { TestClient } from './isolation';
import { keyLists } from './keyListing';
import { heldApart, pauseAt, whileParked } from './race';

vi.mock('@opportun/ai', async (importOriginal) => {
  const real = await importOriginal<typeof import('@opportun/ai')>();
  return { ...real, runStructured: vi.fn() };
});

const bootApp = useApi();
/** Both users have a key of the provider both tasks use as they come. */
async function boot() {
  const env = await bootApp();
  await onlySchedule(env.app, null);
  await key(env.app, env.a);
  await key(env.app, env.b);
  return env;
}
const key = (app: FastifyInstance, c: TestClient, provider = 'anthropic') =>
  putSecret(app.db, ctxOf(c), 'ai_api_key', provider, 'made-up-key-for-a-test');

type Task = 'comms.triage' | 'comms.classify';
const refused = () =>
  new AiUnavailableError('provider_error', 'the provider answered HTTP 401', { keyRejected: true });
const JOB_RELATED = { jobRelated: true, reason: 'made up', confidence: 0.9 };
const NOT = { jobRelated: false, reason: 'made up', confidence: 0.9 };
let answers: Record<Task, () => unknown>;
const calls = (task: Task): number =>
  vi.mocked(runStructured).mock.calls.filter((c) => c[1] === task).length;
/** What each task's provider does. */
const answer = (over: Partial<Record<Task, () => unknown>>): void => {
  answers = { ...answers, ...over };
};
const throws = (err: unknown) => () => {
  throw err;
};

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'], shouldAdvanceTime: true });
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('no network in this test')));
  answers = { 'comms.triage': () => JOB_RELATED, 'comms.classify': () => FOLLOW_UP };
  vi.mocked(runStructured).mockReset();
  vi.mocked(runStructured).mockImplementation(
    async (_deps, task) => (await answers[task as Task]()) as never,
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  setRaceHook(undefined);
});

const gate = (app: FastifyInstance, c: TestClient) =>
  gateMessage(app.db, ctxOf(c), {
    from: 'riley@initech.example',
    subject: 'Your application',
    body: 'Thank you for applying to the Staff Engineer role.',
  });
const UNAVAILABLE = { decision: 'pass', why: 'unavailable' };

let seq = 0;
/** A new message that the short check is asked about, its first job queued. */
async function arrives(app: FastifyInstance, c: TestClient): Promise<string> {
  seq += 1;
  const { id } = await ingestInbound(app.db, ctxOf(c), app.storage, 'apple_mail', {
    externalId: `apple-mail:stop-${seq}@mail.example`,
    threadKey: `stop-${seq}`,
    from: 'Riley Recruiter <riley@initech.example>',
    to: ['me@example.com'],
    subject: `Your application ${seq}`,
    snippet: 'Thank you for applying to the Staff Engineer role.',
    bodyText: 'Thank you for applying to the Staff Engineer role. The whole text.',
    sentAt: NOW - seq * MINUTE,
  });
  return id;
}

const POLICY: ModelPolicy = { provider: 'anthropic', model: 'placeholder', maxOutputTokens: 500 };
const OPENAI: ModelPolicy = { ...POLICY, provider: 'openai' };
const own = (baseUrl: string): ModelPolicy => ({
  ...POLICY,
  provider: 'openai_compatible',
  baseUrl,
});
/** As a saved policy is stored, and nothing of what saving it ends. */
const uses = (app: FastifyInstance, c: TestClient, task: Task, policy: ModelPolicy) =>
  writeSetting(app.db, ctxOf(c), policyKey(task, c.userId), { ...policy });
const tomorrow = () => vi.setSystemTime(Date.now() + 1000);

/** A policy saved through its route: its model is on the key in use, as PUT asks since #1083. */
async function save(app: FastifyInstance, c: TestClient, task: string, policy = POLICY) {
  await keyLists(app, c, policy.provider, [policy.model]);
  const res = await c.request({
    method: 'PUT',
    url: `/api/v1/ai/policies/${task}`,
    payload: { ...policy },
  });
  expect(res.statusCode, res.body).toBe(200);
  return res;
}
const reset = (c: TestClient, task: string) =>
  c.request({ method: 'DELETE', url: `/api/v1/ai/policies/${task}` });
const addKey = (c: TestClient, label = 'anthropic') =>
  c.request({
    method: 'POST',
    url: '/api/v1/secrets',
    payload: { kind: 'ai_api_key', label, value: 'made-up-key-for-a-test' },
  });
const keyIds = async (app: FastifyInstance, c: TestClient) =>
  (await app.db.select().from(secrets).where(eq(secrets.userId, c.userId)).all()).map((s) => s.id);

describe('the short check stops at its refused key (#1073)', () => {
  it('a 401, and then the next message: no call, and it passes as at an outage', async () => {
    const { app, a } = await boot();
    answer({ 'comms.triage': throws(refused()) });
    expect(await gate(app, a)).toEqual(UNAVAILABLE);
    answer({ 'comms.triage': () => NOT });
    expect(await gate(app, a)).toEqual(UNAVAILABLE);
    expect(calls('comms.triage')).toBe(1);
  });

  it('and it is stored, and waits for its classification', async () => {
    const { app, a } = await boot();
    answer({ 'comms.triage': throws(refused()), 'comms.classify': throws(refused()) });
    const ids: string[] = [];
    for (let i = 0; i < 5; i += 1) ids.push(await arrives(app, a));
    await app.jobs.drain();
    expect(calls('comms.triage')).toBe(1);
    expect(calls('comms.classify')).toBe(0);
    for (const id of ids) {
      expect(await rowOf(app, id)).toMatchObject({
        triageDecision: 'passed',
        classifyWait: 'key_rejected',
        snippet: 'Thank you for applying to the Staff Engineer role.',
      });
    }
  });

  it.each([
    ['403', new AiUnavailableError('provider_error', 'HTTP 403')],
    ['429', new AiUnavailableError('provider_error', 'HTTP 429')],
    ['500', new AiUnavailableError('provider_error', 'HTTP 500')],
    ['a timeout', new AiUnavailableError('provider_error', 'timed out')],
    ['a 401 that is only words', new Error('HTTP 401 unauthorized')],
    ['a spent budget', new AiUnavailableError('budget_exceeded')],
    ['an unusable answer', new AiUnavailableError('invalid_output')],
  ])('%s is not a stop', async (_n, err) => {
    const { app, a } = await boot();
    answer({ 'comms.triage': throws(err) });
    expect(await gate(app, a)).toEqual(UNAVAILABLE);
    answer({ 'comms.triage': () => NOT });
    expect(await gate(app, a)).toEqual({ decision: 'drop', why: 'not_job_related' });
    expect(await readRefused(app.db, ctxOf(a))).toEqual(new Set());
  });

  it('a delivery of many makes one refused call, and each is stored', async () => {
    const { app, a } = await boot();
    answer({ 'comms.triage': throws(refused()) });
    for (let i = 0; i < 50; i += 1) await arrives(app, a);
    expect(calls('comms.triage')).toBe(1);
    expect(await app.db.select().from(communications).all()).toHaveLength(50);
  });

  it('with no key there is nothing to stop at, and no mark', async () => {
    const { app, a } = await bootApp();
    answer({ 'comms.triage': throws(refused()) });
    await gate(app, a);
    await gate(app, a);
    expect(calls('comms.triage')).toBe(2);
    expect(await readRefused(app.db, ctxOf(a))).toEqual(new Set());
  });

  it('another user’s check goes on', async () => {
    const { app, a, b } = await boot();
    answer({ 'comms.triage': throws(refused()) });
    await gate(app, a);
    answer({ 'comms.triage': () => NOT });
    expect(await gate(app, b)).toEqual({ decision: 'drop', why: 'not_job_related' });
    expect((await addKey(b)).statusCode).toBe(201);
    expect((await keyRefused(app.db, ctxOf(a), 'comms.triage')).refused).toBe(true);
  });

  it('an error in the read, or in the mark, fails no delivery', async () => {
    const { app, a } = await boot();
    answer({ 'comms.triage': throws(refused()) });
    setRaceHook((point) =>
      point === 'triage.asked'
        ? Promise.reject(new Error('the database is gone'))
        : Promise.resolve(),
    );
    expect((await rowOf(app, await arrives(app, a))).triageDecision).toBe('passed');
    expect(calls('comms.triage')).toBe(0);
    setRaceHook((point) =>
      point === 'keyStop.mark'
        ? Promise.reject(new Error('the database is gone'))
        : Promise.resolve(),
    );
    expect((await rowOf(app, await arrives(app, a))).triageDecision).toBe('passed');
    expect(calls('comms.triage')).toBe(1);
    expect(await readRefused(app.db, ctxOf(a))).toEqual(new Set());
  });
});

describe('what ends it, each alone (#1073)', () => {
  const ends: [string, (app: FastifyInstance, c: TestClient) => Promise<unknown>][] = [
    ['a key added', (_app, c) => addKey(c)],
    ['a key of another provider added', (_app, c) => addKey(c, 'openai')],
    [
      'a key deleted',
      async (app, c) => {
        await key(app, c, 'openai');
        const [id] = await app.db
          .select({ id: secrets.id })
          .from(secrets)
          .where(eq(secrets.label, 'openai'))
          .all();
        return await c.request({ method: 'DELETE', url: `/api/v1/secrets/${id!.id}` });
      },
    ],
    [
      'Validate with a good answer',
      async (app, c) => {
        // OpenAI's is one list of models, where Anthropic's is a call for each.
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ data: [] })));
        const { id } = await key(app, c, 'openai');
        const res = await c.request({ method: 'POST', url: `/api/v1/ai/keys/${id}/validate` });
        expect(res.json(), res.body).toMatchObject({ ok: true });
        return res;
      },
    ],
    ['the check’s policy saved', (app, c) => save(app, c, 'comms.triage')],
    ['the check’s policy reset', (_app, c) => reset(c, 'comms.triage')],
    ['classification’s policy saved', (app, c) => save(app, c, 'comms.classify')],
    ['classification’s policy reset', (_app, c) => reset(c, 'comms.classify')],
  ];
  it.each(ends)(
    '%s: the next message is asked about, and what waited is classified',
    async (_n, end) => {
      const { app, a } = await boot();
      answer({ 'comms.triage': throws(refused()) });
      const id = await arrives(app, a);
      await app.jobs.drain();
      expect(await waitOf(app, id)).toBe('key_rejected');
      answer({ 'comms.triage': () => NOT });
      tomorrow();
      await end(app, a);
      expect(await readRefused(app.db, ctxOf(a))).toEqual(new Set());
      expect(await gate(app, a)).toEqual({ decision: 'drop', why: 'not_job_related' });
      await app.jobs.drain();
      expect((await rowOf(app, id)).classification).toBe('follow_up');
    },
  );

  it.each([
    [
      'another task’s policy',
      (app: FastifyInstance, c: TestClient) => save(app, c, 'discovery.rank'),
    ],
    ['a key that is checked and is not good', async (_app: FastifyInstance, c: TestClient) => c],
  ])('not %s', async (_n, act) => {
    const { app, a } = await boot();
    answer({ 'comms.triage': throws(refused()) });
    await gate(app, a);
    if (_n === 'another task’s policy') await act(app, a);
    else {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => Response.json({ error: {} }, { status: 401 })),
      );
      const [id] = await keyIds(app, a);
      await a.request({ method: 'POST', url: `/api/v1/ai/keys/${id}/validate` });
    }
    expect((await keyRefused(app.db, ctxOf(a), 'comms.triage')).refused).toBe(true);
  });

  it('a policy saved to the same refused key costs one call a task, and stops again', async () => {
    const { app, a } = await boot();
    answer({ 'comms.triage': throws(refused()), 'comms.classify': throws(refused()) });
    await gate(app, a);
    for (const total of [2, 3]) {
      tomorrow();
      await save(app, a, 'comms.triage');
      tomorrow();
      await gate(app, a);
      await gate(app, a);
      expect(calls('comms.triage')).toBe(total);
    }
    expect(calls('comms.classify')).toBe(0);
  });
});

describe('both mail tasks, by what they call (#1073)', () => {
  const stopCheck = async (app: FastifyInstance, c: TestClient) => {
    answer({ 'comms.triage': throws(refused()) });
    await gate(app, c);
    answer({ 'comms.triage': () => NOT });
  };
  const stopClassify = async (app: FastifyInstance, c: TestClient) => {
    answer({ 'comms.classify': throws(refused()) });
    await stored(app, c);
    expect((await drain(app, c)).stopped).toBe('key_rejected');
    answer({ 'comms.classify': () => FOLLOW_UP });
  };
  const stops = async (app: FastifyInstance, c: TestClient) => ({
    check: (await keyRefused(app.db, ctxOf(c), 'comms.triage')).refused,
    classify: (await keyRefused(app.db, ctxOf(c), 'comms.classify')).refused,
  });

  it('the same provider and key: the check’s 401 stops classification, with no call of its own', async () => {
    const { app, a } = await boot();
    await stopCheck(app, a);
    const id = await stored(app, a);
    expect((await drain(app, a)).stopped).toBe('key_rejected');
    expect(await waitOf(app, id)).toBe('key_rejected');
    expect(calls('comms.classify')).toBe(0);
  });

  it('the same provider and key: classification’s 401 stops the check', async () => {
    const { app, a } = await boot();
    await stopClassify(app, a);
    answer({ 'comms.triage': () => NOT });
    expect(await gate(app, a)).toEqual(UNAVAILABLE);
    expect(calls('comms.triage')).toBe(0);
  });

  const differ: [string, (app: FastifyInstance, c: TestClient) => Promise<unknown>][] = [
    [
      'another provider',
      async (app, c) => {
        await key(app, c, 'openai');
        await uses(app, c, 'comms.triage', OPENAI);
      },
    ],
    [
      'another address',
      async (app, c) => {
        await key(app, c, 'openai_compatible');
        await uses(app, c, 'comms.triage', own('https://one.example/v1'));
        await uses(app, c, 'comms.classify', own('https://two.example/v1'));
      },
    ],
  ];
  it.each(differ)('%s for each: the check’s 401 stops the check alone', async (_n, setup) => {
    const { app, a } = await boot();
    await setup(app, a);
    await stopCheck(app, a);
    expect(await stops(app, a)).toEqual({ check: true, classify: false });
    const id = await stored(app, a);
    await drain(app, a);
    expect((await rowOf(app, id)).classification).toBe('follow_up');
  });
  it.each(differ)('%s for each: classification’s 401 stops it alone', async (_n, setup) => {
    const { app, a } = await boot();
    await setup(app, a);
    await stopClassify(app, a);
    expect(await stops(app, a)).toEqual({ check: false, classify: true });
    answer({ 'comms.triage': () => NOT });
    expect(await gate(app, a)).toEqual({ decision: 'drop', why: 'not_job_related' });
  });
  it.each(differ)(
    '%s for each, both refused: both are kept, in either order',
    async (_n, setup) => {
      const { app, a } = await boot();
      await setup(app, a);
      await stopCheck(app, a);
      await stopClassify(app, a);
      expect(await stops(app, a)).toEqual({ check: true, classify: true });
      await clearKeyRefused(app.db, ctxOf(a));
      await stopClassify(app, a);
      await stopCheck(app, a);
      expect(await stops(app, a)).toEqual({ check: true, classify: true });
      expect((await readRefused(app.db, ctxOf(a))).size).toBe(2);
    },
  );

  it('a task moved to the refused target is stopped there, and one moved away is not', async () => {
    const { app, a } = await boot();
    await key(app, a, 'openai');
    await uses(app, a, 'comms.triage', OPENAI);
    await stopCheck(app, a);
    expect(await stops(app, a)).toEqual({ check: true, classify: false });
    await uses(app, a, 'comms.classify', OPENAI);
    expect(await stops(app, a)).toEqual({ check: true, classify: true });
    await uses(app, a, 'comms.triage', POLICY);
    expect(await stops(app, a)).toEqual({ check: false, classify: true });
  });

  it('two keys of one provider, the newest deleted: the older is another target', async () => {
    const { app, a } = await boot();
    tomorrow();
    const newest = await key(app, a);
    await stopCheck(app, a);
    expect((await stops(app, a)).check).toBe(true);
    await deleteSecret(app.db, ctxOf(a), newest.id);
    expect((await stops(app, a)).check).toBe(false);
    answer({ 'comms.triage': () => NOT });
    expect(await gate(app, a)).toEqual({ decision: 'drop', why: 'not_job_related' });
  });

  it('a mark writes the present refused targets and no other: what a policy left goes with the next', async () => {
    const { app, a } = await boot();
    await key(app, a, 'openai');
    await key(app, a, 'openai_compatible');
    await uses(app, a, 'comms.triage', own('https://one.example/v1'));
    await stopCheck(app, a);
    const left = await aiTarget(app.db, ctxOf(a), 'comms.triage');
    await uses(app, a, 'comms.triage', OPENAI);
    await stopCheck(app, a);
    const marked = await readRefused(app.db, ctxOf(a));
    expect(marked).toEqual(new Set([await aiTarget(app.db, ctxOf(a), 'comms.triage')]));
    expect(marked.has(left!)).toBe(false);
  });
});

describe('the target (#1073, sec)', () => {
  const ctx = (c: TestClient) => ctxOf(c);

  it('is of the provider, the address the call uses and the newest key’s id, and of nothing else', async () => {
    const { app, a, b } = await boot();
    const target = (env?: NodeJS.ProcessEnv) =>
      aiTarget(app.db, ctx(a), 'comms.triage', app.db, env ?? {});
    const base = await target();
    expect(base).toMatch(/^[0-9a-f]{64}$/);
    expect(await aiTarget(app.db, ctx(b), 'comms.triage', app.db, {})).not.toBe(base);
    expect(await aiTarget(app.db, ctx(a), 'comms.classify', app.db, {})).toBe(base);
    // The model is not in it: the key is refused whatever the model.
    await uses(app, a, 'comms.triage', { ...POLICY, model: 'another' });
    expect(await target()).toBe(base);
    // The operator's address, where the call uses it: set, changed, taken away; and of its own
    // provider only.
    const one = await target({ ANTHROPIC_BASE_URL: 'https://proxy.example/v1' });
    expect(one).not.toBe(base);
    expect(await target({ ANTHROPIC_BASE_URL: 'https://other.example/v1' })).not.toBe(one);
    expect(await target({ ANTHROPIC_BASE_URL: ' ' })).toBe(base);
    expect(await target({ OPENAI_BASE_URL: 'https://proxy.example/v1' })).toBe(base);
    // A base URL stored beside a provider that does not use it is not in it.
    await uses(app, a, 'comms.triage', { ...POLICY, baseUrl: 'https://mine.example/v1' });
    expect(await target()).toBe(base);
  });

  it('where one key is used for every provider (an override), the provider tells them apart', async () => {
    const { app, a } = await boot();
    setAiOverride(app.db, {
      policyFor: (task) => (task === 'comms.triage' ? OPENAI : POLICY),
      getKey: () => 'made-up-key-for-a-test',
      allowLoopbackHttp: false,
    });
    const target = (task: Task) => aiTarget(app.db, ctx(a), task, app.db, {});
    expect(await target('comms.triage')).not.toBe(await target('comms.classify'));
  });

  it('reads ids alone: no key is opened for it', async () => {
    const { app, a } = await boot();
    const opened = vi.spyOn(secretBox, 'getSecretValue');
    answer({ 'comms.triage': throws(refused()) });
    await gate(app, a);
    await gate(app, a);
    await keyRefused(app.db, ctx(a), 'comms.classify');
    expect(opened).not.toHaveBeenCalled();
  });

  it('a key added between its resolution and the call: the 401 marks nothing', async () => {
    const { app, a } = await boot();
    answer({ 'comms.triage': throws(refused()) });
    setRaceHook(async (point) => {
      if (point !== 'triage.asked') return;
      setRaceHook(undefined);
      tomorrow();
      expect((await addKey(a)).statusCode).toBe(201);
    });
    await gate(app, a);
    expect(calls('comms.triage')).toBe(1);
    expect(await readRefused(app.db, ctx(a))).toEqual(new Set());
  });

  it('is the one the call began with: a key added during the call, with nothing said of it, is not marked', async () => {
    const { app, a } = await boot();
    answer({
      'comms.triage': async () => {
        // As a key would be there before what adding it ends has run.
        vi.setSystemTime(Date.now() + 1000);
        await key(app, a);
        throw refused();
      },
    });
    await gate(app, a);
    expect((await keyRefused(app.db, ctx(a), 'comms.triage')).refused).toBe(false);
    expect(await readRefused(app.db, ctx(a))).toEqual(new Set());
  });

  it.each([
    ['a string', 'x'.repeat(64)],
    ['100 entries', Array.from({ length: 100 }, (_, i) => i.toString(16).padStart(64, '0'))],
    ['not hashes', ['an address', 'a key']],
    ['an object', { refused: true }],
    ['a number', 7],
  ])('a stored value that is %s is none, and fails nothing', async (_n, value) => {
    const { app, a } = await boot();
    await writeSetting(app.db, ctx(a), `mail_key_refused:${a.userId}`, value);
    expect(await readRefused(app.db, ctx(a))).toEqual(new Set());
    answer({ 'comms.triage': () => NOT });
    expect(await gate(app, a)).toEqual({ decision: 'drop', why: 'not_job_related' });
    answer({ 'comms.triage': throws(refused()) });
    await gate(app, a);
    expect((await readRefused(app.db, ctx(a))).size).toBe(1);
  });

  it('what is kept is hashes: no key, address or word of a message; and the user’s delete takes it', async () => {
    const { app, a } = await boot();
    await key(app, a, 'openai_compatible');
    await uses(app, a, 'comms.triage', own('https://secret-host.example/v1'));
    answer({ 'comms.triage': throws(refused()) });
    await gate(app, a);
    const rows = () =>
      app.db.select().from(settings).where(like(settings.key, 'mail_key_refused:%')).all();
    const [row] = await rows();
    expect(row).toMatchObject({ key: `mail_key_refused:${a.userId}`, userId: a.userId });
    expect(JSON.stringify(row!.value)).toMatch(/^\["[0-9a-f]{64}"\]$/);
    await app.db.delete(users).where(eq(users.id, a.userId)).run();
    expect(await rows()).toEqual([]);
  });
});

describe('classification’s stop is read from the mark (#1073)', () => {
  const stopped = async (app: FastifyInstance, c: TestClient) => {
    answer({ 'comms.classify': throws(refused()) });
    const id = await stored(app, c);
    await drain(app, c);
    expect(await waitOf(app, id)).toBe('key_rejected');
    answer({ 'comms.classify': () => FOLLOW_UP });
    return id;
  };

  it('the 401 sets the message’s wait and the mark together', async () => {
    const { app, a } = await boot();
    await stopped(app, a);
    expect((await keyRefused(app.db, ctxOf(a), 'comms.classify')).refused).toBe(true);
  });

  it('with no key when its call began, its 401 says nothing of one that came since', async () => {
    const { app, a } = await bootApp();
    await onlySchedule(app, null);
    answer({
      'comms.classify': async () => {
        if (calls('comms.classify') > 1) return FOLLOW_UP;
        await key(app, a);
        throw refused();
      },
    });
    const id = await stored(app, a);
    await drain(app, a);
    expect(await readRefused(app.db, ctxOf(a))).toEqual(new Set());
    expect((await rowOf(app, id)).classification).toBe('follow_up');
  });

  it('a key added during its call, what it ends not run yet: neither, and it is tried with that key', async () => {
    const { app, a } = await boot();
    answer({
      'comms.classify': async () => {
        if (calls('comms.classify') > 1) return FOLLOW_UP;
        vi.setSystemTime(Date.now() + 1000);
        await key(app, a);
        throw refused();
      },
    });
    const id = await stored(app, a);
    await drain(app, a);
    expect(await readRefused(app.db, ctxOf(a))).toEqual(new Set());
    expect((await rowOf(app, id)).classification).toBe('follow_up');
  });

  it('neither without the other: an error in the mark leaves the wait unset', async () => {
    const { app, a } = await boot();
    answer({ 'comms.classify': throws(refused()) });
    const id = await stored(app, a);
    setRaceHook((point) =>
      point === 'keyStop.mark'
        ? Promise.reject(new Error('the database is gone'))
        : Promise.resolve(),
    );
    await drain(app, a).catch(() => undefined);
    expect(await waitOf(app, id)).not.toBe('key_rejected');
    expect(await readRefused(app.db, ctxOf(a))).toEqual(new Set());
  });

  it.each([
    ['rejected', { rejectedAt: NOW }],
    ['corrected', null],
  ])('the message that said so %s: still stopped', async (_n, set) => {
    const { app, a } = await boot();
    const id = await stopped(app, a);
    if (set === null) await reclassify(app.db, ctxOf(a), id, { classification: 'networking' });
    else await app.db.update(communications).set(set).where(eq(communications.id, id)).run();
    const next = await arrives(app, a);
    await app.jobs.drain();
    expect(calls('comms.classify')).toBe(1);
    expect(await waitOf(app, next)).toBe('key_rejected');
  });

  it('a message that says so is no stop of its own', async () => {
    const { app, a } = await boot();
    await stored(app, a, { wait: 'key_rejected' });
    const id = await stored(app, a);
    await drain(app, a);
    expect((await rowOf(app, id)).classification).toBe('follow_up');
  });

  it('an end beside its decision, both ways: no message says so with no stop', async () => {
    const { app, a } = await boot();
    const was = await stopped(app, a);
    const id = await stored(app, a);
    tomorrow();
    const pause = pauseAt('classify.stopped');
    const tried = drain(app, a);
    await whileParked(pause, () => resumeClassifyAfterKeyChange(app.db, ctxOf(a)));
    await tried;
    for (const m of [was, id]) expect(await waitOf(app, m)).not.toBe('key_rejected');
  });

  it('a 401’s own transaction beside an end: the end waits and takes both, or comes first and neither is set', async () => {
    const { app, a } = await boot();
    answer({ 'comms.classify': throws(refused()) });
    const id = await stored(app, a);
    await heldApart(
      app,
      'keyStop.mark',
      () => drain(app, a),
      async () => {
        tomorrow();
        await resumeClassifyAfterKeyChange(app.db, ctxOf(a));
      },
    );
    expect(await waitOf(app, id)).toBe('provider_error');
    expect(await readRefused(app.db, ctxOf(a))).toEqual(new Set());

    const second = await stored(app, a);
    answer({
      'comms.classify': async () => {
        tomorrow();
        await resumeClassifyAfterKeyChange(app.db, ctxOf(a));
        throw refused();
      },
    });
    await drainWaitingMessages(app.db, ctxOf(a), app.storage);
    expect(await waitOf(app, second)).not.toBe('key_rejected');
    expect(await readRefused(app.db, ctxOf(a))).toEqual(new Set());
  });
});

describe('the check’s 401 beside an end (#1073)', () => {
  it('a call that began before any of them marks nothing', async () => {
    const { app, a } = await boot();
    answer({
      'comms.triage': async () => {
        tomorrow();
        await save(app, a, 'comms.triage');
        throw refused();
      },
    });
    await gate(app, a);
    expect(await readRefused(app.db, ctxOf(a))).toEqual(new Set());
  });

  it('its mark held, the end waits for it, and clears it', async () => {
    const { app, a } = await boot();
    answer({ 'comms.triage': throws(refused()) });
    await heldApart(
      app,
      'keyStop.mark',
      () => gate(app, a),
      async () => {
        tomorrow();
        await resumeClassifyAfterKeyChange(app.db, ctxOf(a));
      },
    );
    expect(await readRefused(app.db, ctxOf(a))).toEqual(new Set());
  });

  it('two messages at once mark once', async () => {
    const { app, a } = await boot();
    answer({ 'comms.triage': throws(refused()) });
    await Promise.all([gate(app, a), gate(app, a)]);
    expect((await readRefused(app.db, ctxOf(a))).size).toBe(1);
  });

  it('a message that is past the question is called at most once more', async () => {
    const { app, a } = await boot();
    answer({ 'comms.triage': throws(refused()) });
    const pause = pauseAt('triage.asked');
    const first = gate(app, a);
    await whileParked(pause, async () => {
      await markKeyRefused(
        app.db,
        ctxOf(a),
        'comms.triage',
        (await aiTarget(app.db, ctxOf(a), 'comms.triage'))!,
        Date.now(),
      );
    });
    expect(await first).toEqual(UNAVAILABLE);
    await gate(app, a);
    expect(calls('comms.triage')).toBe(1);
  });
});

describe('the hourly sweep, where what is called has changed with no end (#1073, sec 5)', () => {
  /** Refused at an address the operator has since changed, with a restart. */
  async function before(app: FastifyInstance, c: TestClient) {
    const then = await aiTarget(app.db, ctxOf(c), 'comms.classify', app.db, {
      ANTHROPIC_BASE_URL: 'https://old.example/v1',
    });
    await writeSetting(app.db, ctxOf(c), `mail_key_refused:${c.userId}`, [then]);
    return [
      await stored(app, c, { wait: 'key_rejected' }),
      await stored(app, c, { wait: 'key_rejected', createdAt: NOW - 31 * DAY }),
    ];
  }

  it('the messages are turned, as by an end, and a drain is queued; nothing is said to have changed', async () => {
    const { app, a } = await boot();
    const [id, old] = await before(app, a);
    expect(await sweepWaitingMessages(app.db)).toEqual({ queued: 1 });
    expect(await waitOf(app, id!)).toBe('provider_error');
    expect(await waitOf(app, old!)).toBe('provider_error');
    const changed = await app.db
      .select()
      .from(settings)
      .where(like(settings.key, 'classify_key_changed:%'))
      .all();
    expect(changed).toEqual([]);
    await drain(app, a);
    expect((await rowOf(app, id!)).classification).toBe('follow_up');
  });

  it('with no mark at all, too', async () => {
    const { app, a } = await boot();
    const id = await stored(app, a, { wait: 'key_rejected' });
    await sweepWaitingMessages(app.db);
    expect(await waitOf(app, id)).toBe('provider_error');
  });

  it('of one who has only old ones: turned, and no drain', async () => {
    const { app, a } = await boot();
    const id = await stored(app, a, { wait: 'key_rejected', createdAt: NOW - 31 * DAY });
    expect(await sweepWaitingMessages(app.db)).toEqual({ queued: 0 });
    expect(await waitOf(app, id)).toBe('provider_error');
  });

  it('a mark of what is called now leaves them, and no drain is queued', async () => {
    const { app, a } = await boot();
    answer({ 'comms.classify': throws(refused()) });
    const id = await stored(app, a);
    await drain(app, a);
    await stored(app, a);
    expect(await sweepWaitingMessages(app.db)).toEqual({ queued: 0 });
    expect(await waitOf(app, id)).toBe('key_rejected');
  });

  it('the check’s own mark does not hold classification’s messages', async () => {
    const { app, a } = await boot();
    await key(app, a, 'openai');
    await uses(app, a, 'comms.triage', OPENAI);
    answer({ 'comms.triage': throws(refused()) });
    await gate(app, a);
    const id = await stored(app, a, { wait: 'key_rejected' });
    await sweepWaitingMessages(app.db);
    expect(await waitOf(app, id)).toBe('provider_error');
    expect((await keyRefused(app.db, ctxOf(a), 'comms.triage')).refused).toBe(true);
  });

  it('with no key they stay', async () => {
    const { app, a } = await bootApp();
    await onlySchedule(app, null);
    const id = await stored(app, a, { wait: 'key_rejected' });
    await sweepWaitingMessages(app.db);
    expect(await waitOf(app, id)).toBe('key_rejected');
  });

  it('beside a 401, both ways: no message says so with no stop, nor is a stop’s turned', async () => {
    const { app, a } = await boot();
    const [id] = await before(app, a);
    answer({ 'comms.classify': throws(refused()) });
    const other = await stored(app, a);
    // The sweep has read that there is no mark; the 401 marks; under the lock the sweep asks again.
    const pause = pauseAt('classify.sweep.release');
    const swept = sweepWaitingMessages(app.db);
    await whileParked(pause, async () => {
      await drain(app, a);
    });
    await swept;
    expect(await waitOf(app, other)).toBe('key_rejected');
    expect(await waitOf(app, id!)).toBe('key_rejected');
    expect((await keyRefused(app.db, ctxOf(a), 'comms.classify')).refused).toBe(true);
  });

  it('a 401’s transaction held: the sweep waits for it, and leaves them', async () => {
    const { app, a } = await boot();
    const [id] = await before(app, a);
    answer({ 'comms.classify': throws(refused()) });
    const other = await stored(app, a);
    await heldApart(
      app,
      'keyStop.mark',
      () => drain(app, a),
      () => sweepWaitingMessages(app.db),
    );
    expect(await waitOf(app, other)).toBe('key_rejected');
    expect(await waitOf(app, id!)).toBe('key_rejected');
    expect(await jobsOf(app, 'comms.classify_waiting')).toEqual([]);
  });
});

// A refusal marks a target only when the calling task's own present target is that target
// (https://github.com/bgoleno/opportun/issues/1090, tl on #1089). Here the task is moved to another
// provider while its call runs, with nothing of what saving it ends run yet (as when the end that
// follows the save throws): the 401 is of the new provider, not of what both tasks used before.
describe('a task moved to another provider during its call (#1090)', () => {
  it('classification’s 401: nothing is marked, and the check goes on', async () => {
    const { app, a } = await boot();
    await key(app, a, 'openai');
    answer({
      'comms.classify': async () => {
        if (calls('comms.classify') > 1) return FOLLOW_UP;
        await uses(app, a, 'comms.classify', OPENAI);
        throw refused();
      },
    });
    await stored(app, a);
    await drain(app, a);
    expect(await readRefused(app.db, ctxOf(a))).toEqual(new Set());
    expect((await keyRefused(app.db, ctxOf(a), 'comms.triage')).refused).toBe(false);
    answer({ 'comms.triage': () => NOT });
    await gate(app, a);
    expect(calls('comms.triage')).toBe(1);
  });

  it('the check’s 401: nothing is marked, and classification goes on', async () => {
    const { app, a } = await boot();
    await key(app, a, 'openai');
    answer({
      'comms.triage': async () => {
        await uses(app, a, 'comms.triage', OPENAI);
        throw refused();
      },
    });
    await gate(app, a);
    expect(await readRefused(app.db, ctxOf(a))).toEqual(new Set());
    expect((await keyRefused(app.db, ctxOf(a), 'comms.classify')).refused).toBe(false);
    const id = await stored(app, a);
    await drain(app, a);
    expect((await rowOf(app, id)).classification).toBe('follow_up');
  });

  it('control: a task still on the target it called is marked, as before', async () => {
    const { app, a } = await boot();
    answer({ 'comms.triage': throws(refused()) });
    await gate(app, a);
    expect((await readRefused(app.db, ctxOf(a))).size).toBe(1);
  });
});

// One user's error in the hourly sweep is logged, and the sweep goes on to the users after them
// (https://github.com/bgoleno/opportun/issues/1090, tl on #1089).
describe('the hourly sweep, one user failing (#1090)', () => {
  it('the error is logged, the others are still turned, and theirs are left as they were', async () => {
    const { app, a, b } = await boot();
    const ofA = await stored(app, a, { wait: 'key_rejected' });
    const ofB = await stored(app, b, { wait: 'key_rejected' });
    // The first user the sweep turns fails there, whichever of the two it is.
    let failed = false;
    setRaceHook(async (point) => {
      if (point !== 'classify.sweep.release' || failed) return;
      failed = true;
      throw new Error('made up: this user’s turn fails');
    });
    const log = { error: vi.fn(), warn: vi.fn() };
    await sweepWaitingMessages(app.db, log as unknown as FastifyBaseLogger);
    expect(failed).toBe(true);
    const waits = [await waitOf(app, ofA), await waitOf(app, ofB)].sort();
    expect(waits).toEqual(['key_rejected', 'provider_error']);
    expect(log.error).toHaveBeenCalledTimes(1);
    const [fields, message] = log.error.mock.calls[0]!;
    expect(message).toMatch(/sweep/);
    expect(fields).toMatchObject({ err: expect.any(Error) });
    expect([a.userId, b.userId]).toContain((fields as Record<string, unknown>)['user.id']);
  });

  it('control: with no error, both are turned and nothing is logged', async () => {
    const { app, a, b } = await boot();
    const ofA = await stored(app, a, { wait: 'key_rejected' });
    const ofB = await stored(app, b, { wait: 'key_rejected' });
    const log = { error: vi.fn(), warn: vi.fn() };
    await sweepWaitingMessages(app.db, log as unknown as FastifyBaseLogger);
    expect([await waitOf(app, ofA), await waitOf(app, ofB)]).toEqual([
      'provider_error',
      'provider_error',
    ]);
    expect(log.error).not.toHaveBeenCalled();
  });
});
