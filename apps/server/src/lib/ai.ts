// Wires the IO-free router in @opportun/ai to this server: keys from the secrets vault,
// per-user policy overrides and budget from settings, and the task_runs ledger. One AiDeps
// is built per request for the signed-in user, so every AI call is user-scoped.
import { currentHoldStop } from './demoResetGate';
import {
  AiUnavailableError,
  ATTR,
  GEN_AI_METRIC,
  ModelPolicySchema,
  OPERATION_CHAT,
  PROVIDERS,
  resolvePolicy,
  TASK_FEATURE,
  wireProvider,
  type AiDeps,
  type ModelPolicy,
  type ProviderId,
  type TaskKey,
  type TaskRunRecord,
} from '@opportun/ai';
import { createHash } from 'node:crypto';
import { and, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { Db, Exec } from '../db/client';
import { secrets, settings } from '../db/schema';
import { obs, prepareRecord, recordPrepared, type PreparedRecord } from '../obs';
import type { UserCtx } from '../repos/base';
import { recordTaskRun, spentTodayUsd } from '../repos/taskRuns';
import { observeOutbound } from '../obs/outbound';
import {
  createProviderFetch,
  operatorBaseUrls,
  operatorProviderOrigins,
  providerTarget,
  type OperatorBaseUrls,
  type ResolveHost,
} from './aiProviderFetch';
import { usableAiKey } from './aiKeyValue';
import { getSecretValue } from './secretBox';
import { processLogger } from '../obs/log';
import { aiLoopbackHttpAllowed, operatorEnv } from '../config';

export const DEFAULT_PER_TASK_DAILY_USD = 5;

export const policyKey = (task: TaskKey, userId: string): string => `ai_policy:${task}:${userId}`;
export const budgetKey = (userId: string): string => `ai_budget:${userId}`;

const BudgetSchema = z.object({ perTaskDailyUsd: z.number().nonnegative().max(10_000) });

export async function readSetting(db: Exec, ctx: UserCtx, key: string): Promise<unknown> {
  return (
    await db
      .select({ value: settings.value })
      .from(settings)
      .where(and(eq(settings.key, key), eq(settings.userId, ctx.userId)))
      .get()
  )?.value;
}

export async function writeSetting(
  db: Exec,
  ctx: UserCtx,
  key: string,
  value: unknown,
): Promise<void> {
  const now = Date.now();
  await db
    .insert(settings)
    .values({ key, userId: ctx.userId, value, updatedAt: now })
    .onConflictDoUpdate({ target: settings.key, set: { value, updatedAt: now } })
    .run();
}

export async function deleteSetting(exec: Exec, ctx: UserCtx, key: string): Promise<void> {
  await exec
    .delete(settings)
    .where(and(eq(settings.key, key), eq(settings.userId, ctx.userId)))
    .run();
}

/** The caller's stored override for a task; null when unset or no longer valid. */
export async function readPolicyOverride(
  db: Exec,
  ctx: UserCtx,
  task: TaskKey,
): Promise<ModelPolicy | null> {
  const parsed = ModelPolicySchema.safeParse(
    await readSetting(db, ctx, policyKey(task, ctx.userId)),
  );
  return parsed.success ? parsed.data : null;
}

export async function writePolicyOverride(
  db: Db,
  ctx: UserCtx,
  task: TaskKey,
  policy: ModelPolicy,
): Promise<void> {
  await writeSetting(db, ctx, policyKey(task, ctx.userId), policy);
}

export async function deletePolicyOverride(db: Db, ctx: UserCtx, task: TaskKey): Promise<void> {
  await deleteSetting(db, ctx, policyKey(task, ctx.userId));
}

export async function readBudget(db: Db, ctx: UserCtx): Promise<{ perTaskDailyUsd: number }> {
  const parsed = BudgetSchema.safeParse(await readSetting(db, ctx, budgetKey(ctx.userId)));
  return {
    perTaskDailyUsd: parsed.success ? parsed.data.perTaskDailyUsd : DEFAULT_PER_TASK_DAILY_USD,
  };
}

/**
 * The caller's API key for a provider: the newest ai_api_key secret labelled with the
 * provider id. The plaintext goes only to the router, which hands it to that provider's client.
 */
async function getProviderKey(db: Db, ctx: UserCtx, provider: string): Promise<string> {
  const row = await providerKeyRow(db, ctx, provider);
  if (row === undefined) throw new AiUnavailableError('no_key');
  // One that cannot be sent is as none (#896): every caller then says to add a key, and adding one
  // starts the work again.
  const key = usableAiKey(await getSecretValue(db, ctx, row.id));
  if (key === undefined) throw new AiUnavailableError('no_key');
  return key;
}

/** The newest ai_api_key row for a provider (the one AI calls use). */
export async function providerKeyRow(
  db: Exec,
  ctx: UserCtx,
  provider: string,
): Promise<{ id: string; expiresAt: number | null } | undefined> {
  return await db
    .select({ id: secrets.id, expiresAt: secrets.expiresAt })
    .from(secrets)
    .where(
      and(
        eq(secrets.userId, ctx.userId),
        eq(secrets.kind, 'ai_api_key'),
        eq(secrets.label, provider),
      ),
    )
    .orderBy(desc(secrets.createdAt), desc(secrets.id))
    .get();
}

/**
 * What the caller's calls of a task go to and with which key, as one hash, resolved as the call resolves
 * them: the policy's provider, the address the call uses, and the id of the newest key of the provider
 * (#1073). Two tasks with the same target are refused together. From ids alone: no key is opened for it.
 * Null with no key. `exec` is where it reads, in a transaction say; `db` is the app's handle.
 */
export async function aiTarget(
  db: Db,
  ctx: UserCtx,
  task: TaskKey,
  exec: Exec = db,
  env: NodeJS.ProcessEnv = operatorEnv(),
): Promise<string | null> {
  const override = overrides.get(db);
  const policy =
    override === undefined
      ? resolvePolicy(task, await readPolicyOverride(exec, ctx, task))
      : override.policyFor(task);
  const key =
    override === undefined
      ? (await providerKeyRow(exec, ctx, policy.provider))?.id
      : 'the override has one key';
  if (key === undefined) return null;
  // As createLanguageModel: a policy's own address is used for openai_compatible alone.
  const address =
    policy.provider === 'openai_compatible'
      ? policy.baseUrl
      : operatorBaseUrls(env)[policy.provider];
  // Named fields, so that no two targets read alike.
  return createHash('sha256')
    .update(JSON.stringify({ provider: policy.provider, address: address ?? null, key }), 'utf8')
    .digest('hex');
}

/**
 * For a provider_error: "the stored key expired on <date>" when the key the task used has a
 * user-entered expiry in the past, so an expired key does not fail opaquely. Else undefined.
 */
export async function expiredKeyHint(
  db: Db,
  ctx: UserCtx,
  task: TaskKey,
  err: AiUnavailableError,
  now: number = Date.now(),
): Promise<string | undefined> {
  if (err.reason !== 'provider_error') return undefined;
  const policy = await (await buildAiDeps(db, ctx)).policyFor(task);
  const expiresAt = (await providerKeyRow(db, ctx, policy.provider))?.expiresAt ?? null;
  if (expiresAt === null || expiresAt > now) return undefined;
  return `the stored key expired on ${new Date(expiresAt).toISOString().slice(0, 10)}`;
}

/**
 * Replaces where AI calls go for one app's database: the policy (provider, model, endpoint)
 * and the key. Only the end-to-end mock (src/testSupport, OPPORTUN_AI_MOCK=1) sets one; the
 * budget, prompts and the task_runs ledger still run as usual.
 *
 * `allowLoopbackHttp` is the override's own declaration that its policy points at plain-http
 * loopback (issue #13). It is stated by the override rather than inferred from the override
 * existing, so registering one can never silently flip the operator's
 * OPPORTUN_AI_ALLOW_LOOPBACK_HTTP off switch for a caller that did not ask for it.
 */
export interface AiOverride {
  policyFor(task: TaskKey): ModelPolicy;
  getKey(provider: string): string;
  allowLoopbackHttp: boolean;
}

const overrides = new WeakMap<Db, AiOverride>();

/** Binds an override to an app's database handle (see AiOverride). */
export function setAiOverride(db: Db, override: AiOverride): void {
  overrides.set(db, override);
}

/**
 * Replaces providerFetch's DNS resolution for one app's database (issue #334), independent of
 * AiOverride above: a test exercising a real openai_compatible baseUrl through the full route
 * layer still wants its own policy/key lookups to hit the real database, it just cannot depend
 * on a fixture hostname (an RFC 2606 host such as llm.example.com, this project's own
 * convention for a value that must never resolve) actually resolving. Real callers never set
 * this, so production always uses real DNS (lib/aiProviderFetch.ts's own default).
 */
const resolveOverrides = new WeakMap<Db, ResolveHost>();

export function setProviderResolveOverride(db: Db, resolve: ResolveHost): void {
  resolveOverrides.set(db, resolve);
}

/**
 * A time limit on every AI call for one app's database (#656): set on a demo server only
 * (app.ts). There a call that runs on holds the demo reset's gate for as long as it runs
 * (lib/demoResetGate.ts), so it is aborted below the gate's hold bound, and its caller gets the
 * usual AI-unavailable outcome (the AI SDK reports the abort as a provider failure). It is one
 * deadline for the whole call, its retries included (AiDeps.callTimeLimitMs; tl on #670): a limit
 * per request would let a provider answering 503 slowly keep a call going three times as long.
 * Unset elsewhere: no limit, as before.
 */
const callLimits = new WeakMap<Db, number>();

export function setAiCallLimit(db: Db, ms: number): void {
  callLimits.set(db, ms);
}

/**
 * Whether the caller can run AI tasks at all: they stored an ai_api_key (any provider), or
 * the end-to-end mock redirects every call. Says nothing about budget or the key's health.
 */
export async function aiAvailable(db: Db, ctx: UserCtx): Promise<boolean> {
  if (overrides.has(db)) return true;
  return (
    (await db
      .select({ id: secrets.id })
      .from(secrets)
      .where(and(eq(secrets.userId, ctx.userId), eq(secrets.kind, 'ai_api_key')))
      .get()) !== undefined
  );
}

/**
 * `onRecorded` receives the task_runs id of every recorded run (tailoring keeps them).
 *
 * `allowLoopbackHttp` overrides the operator's OPPORTUN_AI_ALLOW_LOOPBACK_HTTP read (issue
 * #334): every real caller leaves it unset, so production always reads the real flag; a test
 * passes a literal boolean instead of mutating process.env, the same reasoning
 * demoReset.ts/seedDemo.ts already use for their own env-sourced flags (vitest's threads pool
 * shares process.env across files scheduled onto the same worker, so mutating it is a
 * cross-file hazard, not only a style preference). Config.aiAllowLoopbackHttp (config.ts) is
 * the same env var read once at boot, for routes/ai.ts's policy-submit validation, which has
 * app.config in scope and this function does not; both ultimately read the one real flag, so
 * they can never disagree in production.
 */
/**
 * The Gen AI metrics of one call (design.md 14.2, 14.4; issue
 * https://github.com/bgoleno/opportun/issues/344), from the very record written to task_runs, so
 * the two cannot disagree: the same tokens, the same duration, and the cost estimated at the
 * price in force when the call ran. Each point is the caller's (14.7). A zero is not recorded, as
 * the conventions require, so a call refused before the provider records its duration only.
 * With collection off each obs.record returns after one check.
 */
/**
 * The four Gen AI records of a successful call, gated once per user, task, model, provider and
 * pricing, then reused (https://github.com/bgoleno/opportun/issues/374, tl's 2b): their
 * attributes repeat call after call, and gating them was most of what recording cost. A failed
 * call, whose error.type varies, is recorded through obs.record as before. Bounded: past it, a
 * call is gated as before.
 */
export const GEN_AI_PREPARED_MAX = 1_000;

interface GenAiPrepared {
  duration: PreparedRecord;
  input: PreparedRecord;
  output: PreparedRecord;
  cost: PreparedRecord;
}

const genAiPrepared = new Map<string, GenAiPrepared>();

/** How many calls' records are prepared; for tests. */
export function genAiPreparedCount(): number {
  return genAiPrepared.size;
}

/** Empties the cache; for tests. */
export function clearGenAiPrepared(): void {
  genAiPrepared.clear();
}

/** The attributes every Gen AI metric of this call carries (14.4). */
function genAiBase(run: TaskRunRecord): Record<string, unknown> {
  const provider = (PROVIDERS as readonly string[]).includes(run.provider)
    ? (run.provider as ProviderId)
    : undefined;
  const base: Record<string, unknown> = {
    [ATTR.operationName]: OPERATION_CHAT,
    [ATTR.requestModel]: run.model,
    [ATTR.aiTask]: run.taskKey,
    [ATTR.aiFeature]: TASK_FEATURE[run.taskKey],
  };
  if (provider !== undefined) {
    base[ATTR.providerName] = wireProvider(provider);
    base[ATTR.aiProvider] = provider;
  }
  return base;
}

function preparedFor(userId: string, run: TaskRunRecord): GenAiPrepared {
  const fallback = run.fallbackPricing === true;
  const key = `${userId}\n${run.taskKey}\n${run.model}\n${run.provider}\n${fallback}`;
  const known = genAiPrepared.get(key);
  if (known !== undefined) return known;
  const base = genAiBase(run);
  const owner = { userId };
  const text = { ...base, [ATTR.tokenModality]: 'text' };
  const p: GenAiPrepared = {
    duration: prepareRecord(GEN_AI_METRIC.inferenceDuration, base, owner),
    input: prepareRecord(GEN_AI_METRIC.inputTokens, text, owner),
    output: prepareRecord(GEN_AI_METRIC.outputTokens, text, owner),
    cost: prepareRecord(GEN_AI_METRIC.cost, { ...base, [ATTR.costEstimated]: fallback }, owner),
  };
  if (genAiPrepared.size < GEN_AI_PREPARED_MAX) genAiPrepared.set(key, p);
  return p;
}

export function recordGenAiMetrics(userId: string, run: TaskRunRecord): void {
  if (!obs.isCollecting()) return;
  // The router's reason is the error's first word (router.ts Run.record): never its detail.
  const reason = run.status === 'error' ? run.error?.split(':')[0] : undefined;
  if (reason === undefined) {
    const p = preparedFor(userId, run);
    recordPrepared(p.duration, run.durationMs / 1000);
    // A zero is not recorded, as the conventions require (14.4).
    if (run.inputTokens > 0) recordPrepared(p.input, run.inputTokens);
    if (run.outputTokens > 0) recordPrepared(p.output, run.outputTokens);
    if (run.estCostUsd > 0) recordPrepared(p.cost, run.estCostUsd);
    return;
  }
  const base = genAiBase(run);
  const owner = { userId };
  obs.record(
    GEN_AI_METRIC.inferenceDuration,
    run.durationMs / 1000,
    { ...base, [ATTR.errorType]: reason },
    owner,
  );
  const text = { ...base, [ATTR.tokenModality]: 'text' };
  if (run.inputTokens > 0) obs.record(GEN_AI_METRIC.inputTokens, run.inputTokens, text, owner);
  if (run.outputTokens > 0) obs.record(GEN_AI_METRIC.outputTokens, run.outputTokens, text, owner);
  if (run.estCostUsd > 0) {
    obs.record(
      GEN_AI_METRIC.cost,
      run.estCostUsd,
      { ...base, [ATTR.costEstimated]: run.fallbackPricing === true },
      owner,
    );
  }
}

/**
 * The fetches every AI provider's requests leave through (issue #334, and for Anthropic and
 * OpenAI since https://github.com/bgoleno/opportun/issues/344): checked (aiProviderFetch.ts),
 * then observed under the provider's target (obs/outbound.ts, design 14.2). Two of them:
 * `official`, for the Anthropic and OpenAI clients, trusts the origin of the operator's own
 * ANTHROPIC_BASE_URL and OPENAI_BASE_URL (decision 40), which buildAiDeps hands the same clients
 * as their base URL; `strict`, for every other request (an openai_compatible endpoint, its key
 * check), trusts no origin.
 */
function providerFetchesFor(
  allowLoopbackHttp: boolean,
  baseUrls: OperatorBaseUrls,
  resolve?: ResolveHost,
): { strict: typeof fetch; official: typeof fetch } {
  const operator = operatorProviderOrigins(baseUrls);
  const observed =
    (checked: typeof fetch): typeof fetch =>
    (input, init) =>
      observeOutbound(
        {
          target: providerTarget(input, operator),
          method: init?.method ?? (input instanceof Request ? input.method : 'GET'),
          url: input instanceof Request ? input.url : input,
        },
        () => checked(input, init),
      );
  return {
    strict: observed(createProviderFetch({ allowLoopbackHttp }, resolve)),
    official: observed(
      createProviderFetch({ allowLoopbackHttp, operatorOrigins: [...operator.keys()] }, resolve),
    ),
  };
}

export async function buildAiDeps(
  db: Db,
  ctx: UserCtx,
  opts: {
    onRecorded?: (runId: string) => Promise<void> | void;
    allowLoopbackHttp?: boolean;
    /** Where ANTHROPIC_BASE_URL and OPENAI_BASE_URL are read from: the process's own by default. */
    env?: NodeJS.ProcessEnv;
  } = {},
): Promise<AiDeps> {
  const override = overrides.get(db);
  // An AiOverride (the end-to-end mock, testSupport/mockAi.ts) points its policy at this same
  // process's own loopback, so it declares its own allowance (AiOverride.allowLoopbackHttp)
  // instead of the allowance following from the override merely existing (issue #13). The
  // override is env-gated (OPPORTUN_AI_MOCK=1) and loudly warned about, but nothing structural
  // keeps it out of a running server, so a correctly configured production is the only thing
  // that keeps it off. While one is registered, policyFor above ignores the user's stored
  // policies, so a user-supplied baseUrl is never fetched under the override's allowance.
  const baseUrls = operatorBaseUrls(opts.env ?? operatorEnv());
  const allowLoopbackHttp =
    override?.allowLoopbackHttp ?? opts.allowLoopbackHttp ?? aiLoopbackHttpAllowed();
  const fetches = providerFetchesFor(allowLoopbackHttp, baseUrls, resolveOverrides.get(db));
  const limit = callLimits.get(db);
  const stop = currentHoldStop();
  return {
    getKey: async (provider) =>
      override === undefined ? getProviderKey(db, ctx, provider) : override.getKey(provider),
    policyFor: async (task) =>
      override === undefined
        ? resolvePolicy(task, await readPolicyOverride(db, ctx, task))
        : override.policyFor(task),
    record: async (run) => {
      const id = await recordTaskRun(db, ctx, run);
      // After the row is written, so a point never counts a call the ledger does not have.
      recordGenAiMetrics(ctx.userId, run);
      await opts.onRecorded?.(id);
    },
    // The user of every call: on its span (user.id), and what keeps one user per trace (14.6).
    userId: ctx.userId,
    // One deadline per call, retries included (the router makes it: tl on #670).
    ...(limit === undefined ? {} : { callTimeLimitMs: limit }),
    // On a demo server, the stop of the reset gate's hold this runs under (#684): built in a
    // handler or a job, so the call ends while that request or job still holds the gate.
    ...(stop === undefined ? {} : { stopSignal: stop }),
    budget: await readBudget(db, ctx),
    spentTodayUsd: async (task) => await spentTodayUsd(db, ctx, task),
    providerFetch: {
      fetch: fetches.strict,
      officialFetch: fetches.official,
      allowLoopbackHttp,
      baseUrls,
    },
    // packages/ai does no IO, so it hands a failed ledger write after a streamed call to the
    // server (issue #344), which logs it through the gate: a fixed message, the error as its type
    // and frames (#345, design 14.9).
    onRecordError: (task, err) => {
      processLogger().error({ err, [ATTR.aiTask]: task }, 'failed to record a streamed AI call');
    },
  };
}
