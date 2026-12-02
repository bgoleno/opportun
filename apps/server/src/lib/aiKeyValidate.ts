// AI provider key validation: is the key accepted, and can it reach every model the user's
// effective policies (defaults overlaid with their overrides) name for that provider? It also lists
// every model the provider reports to the key, from the provider's free list endpoint
// (https://github.com/bgoleno/opportun/issues/1082).
// These probes are not tasks: they bypass the task budget and write no task_runs. The key is
// only ever sent to its own provider and never appears in a result, an error or a log line.
import {
  assertSafeBaseUrl,
  DEFAULT_POLICIES,
  OFFICIAL_BASE_URLS,
  PROVIDERS,
  pingModel,
  sanitizeDetail,
  TASK_KEYS,
  type ModelPolicy,
  type ProviderFetchOptions,
  type ProviderId,
  type TaskKey,
} from '@opportun/ai';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../db/client';
import { secrets, settings } from '../db/schema';
import type { Exec, UserCtx } from '../repos/base';
import { buildAiDeps, providerKeyRow, readPolicyOverride, readSetting, writeSetting } from './ai';
import { usableAiKey } from './aiKeyValue';
import { notFound } from './errors';
import { getSecretValue } from './secretBox';

export interface ModelCheck {
  model: string;
  ok: boolean;
  error: string | null;
}

/**
 * The models a provider lists to the key, at one endpoint. Ids are untrusted text from that endpoint:
 * only those of MODEL_ID that do not contain the key are kept, at most MAX_CATALOG_IDS, in the
 * provider's order.
 */
export interface CatalogEntry {
  /** Null for anthropic and openai; the normalised baseUrl for openai_compatible. */
  endpoint: string | null;
  status: 'listed' | 'no_list' | 'failed';
  ids: string[];
  /** The distinct ids the provider reported, those dropped or past the cap among them. */
  total: number;
  /** Why it is not listed, when it failed: sanitized. */
  detail: string | null;
}

export interface KeyValidation {
  ok: boolean;
  provider: string;
  models: ModelCheck[];
  /**
   * Every model on the key, one entry per endpoint; [] when there is no endpoint to list. Absent from
   * a validation stored before it, and where the key was not checked at all.
   */
  catalog?: CatalogEntry[];
  /**
   * When the key itself expires. Always null today: no supported provider exposes a key's
   * expiry to the key itself (it is visible only in the provider console), so this is
   * plumbing for when one does.
   */
  expiresAt: number | null;
  checkedAt: number;
  error: string | null;
}

export const ModelCheckSchema = z.object({
  model: z.string(),
  ok: z.boolean(),
  error: z.string().nullable(),
});

export const CatalogEntrySchema = z.object({
  endpoint: z.string().nullable(),
  status: z.enum(['listed', 'no_list', 'failed']),
  ids: z.array(z.string()),
  total: z.number().int().nonnegative(),
  detail: z.string().nullable(),
}) satisfies z.ZodType<CatalogEntry>;

export const KeyValidationSchema = z.object({
  ok: z.boolean(),
  provider: z.string(),
  models: z.array(ModelCheckSchema),
  // Optional: a row stored before #1082 still reads.
  catalog: z.array(CatalogEntrySchema).optional(),
  expiresAt: z.number().int().nullable(),
  checkedAt: z.number().int(),
  error: z.string().nullable(),
}) satisfies z.ZodType<KeyValidation>;

const OPENAI_MODELS_URL = 'https://api.openai.com/v1/models';
const LIST_TIMEOUT_MS = 15_000;
const MAX_LIST_BYTES = 5 * 1024 * 1024;
/** At most this many ids are kept per endpoint: the stored row stays small (about 200 KB at worst). */
export const MAX_CATALOG_IDS = 1000;
/** An id that is kept: printable ASCII without spaces, as long as the policy form's model field allows. */
const MODEL_ID = /^[\x21-\x7e]{1,200}$/;
const ANTHROPIC_VERSION = '2023-06-01';
/** At most this many pages of one list: ids that are not kept never reach the cap. */
const MAX_LIST_PAGES = 10;
const UNVERIFIABLE = 'unverifiable: endpoint has no model list';
const NOT_LISTED = 'model not available to this key';
const UNUSABLE =
  'This key cannot be used. Delete it, then copy the key again from the provider and save it.';

const isProvider = (id: string): id is ProviderId => (PROVIDERS as readonly string[]).includes(id);

export const keyValidationKey = (secretId: string, userId: string): string =>
  `key_validation:${secretId}:${userId}`;

// ---------------------------------------------------------------------------
// Policies

/** Distinct models (and, for openai_compatible, endpoints) the user's policies name. */
async function referencedPolicies(
  db: Db,
  ctx: UserCtx,
  provider: ProviderId,
): Promise<ModelPolicy[]> {
  // providerFetch is unused here (this only reads policies); validateAiKey builds its own.
  const deps = await buildAiDeps(db, ctx);
  const seen = new Set<string>();
  const out: ModelPolicy[] = [];
  for (const task of TASK_KEYS) {
    const policy = await deps.policyFor(task);
    if (policy.provider !== provider) continue;
    const id = `${policy.baseUrl ?? ''}\n${policy.model}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(policy);
  }
  return out;
}

/** A cheap default model to probe an Anthropic key with when no policy names one. */
function probeModel(provider: ProviderId): string | undefined {
  // eslint-disable-next-line security/detect-object-injection -- t is a TaskKey literal
  const models = TASK_KEYS.map((t) => DEFAULT_POLICIES[t])
    .filter((p) => p.provider === provider)
    .map((p) => p.model);
  return models.find((m) => m.includes('haiku')) ?? models[0];
}

// ---------------------------------------------------------------------------
// Model lists (every provider's free list endpoint)

type ListResult =
  | {
      kind: 'ok';
      /** Every distinct id read: what a task model is looked up in. */
      ids: Set<string>;
      /** Those of MODEL_ID that do not contain the key, at most MAX_CATALOG_IDS, in order. */
      kept: string[];
    }
  | { kind: 'auth'; status: number; error: string }
  | { kind: 'unlisted' }
  | { kind: 'error'; error: string };

const ModelList = z.object({ data: z.array(z.object({ id: z.string() })) });

interface ListRequest {
  url: string;
  headers: Record<string, string>;
  /** What is never echoed in an error. */
  apiKey: string;
  fetch: typeof fetch;
  /** The next page's URL, from this one's body; undefined after the last. */
  next?: (body: unknown) => string | undefined;
}

type Page = { kind: 'page'; body: unknown; ids: string[] } | Exclude<ListResult, { kind: 'ok' }>;

async function readPage(url: string, req: ListRequest): Promise<Page> {
  const { apiKey } = req;
  let res: Response;
  try {
    res = await req.fetch(url, {
      method: 'GET',
      headers: { ...req.headers, accept: 'application/json' },
      // The key must never follow a redirect to another host.
      redirect: 'error',
      signal: AbortSignal.timeout(LIST_TIMEOUT_MS),
    });
  } catch (err) {
    const raw = err instanceof Error ? err.message : 'request failed';
    return { kind: 'error', error: sanitizeDetail(raw, apiKey) || 'request failed' };
  }
  let text: string;
  try {
    text = await res.text();
  } catch {
    text = '';
  }
  if (res.status === 401 || res.status === 403) {
    return {
      kind: 'auth',
      status: res.status,
      error: sanitizeDetail(`HTTP ${res.status}: ${text}`, apiKey) || `HTTP ${res.status}`,
    };
  }
  if (res.status === 404 || res.status === 405) return { kind: 'unlisted' };
  if (!res.ok) {
    return {
      kind: 'error',
      error: sanitizeDetail(`HTTP ${res.status}: ${text}`, apiKey) || `HTTP ${res.status}`,
    };
  }
  if (text.length > MAX_LIST_BYTES) return { kind: 'unlisted' };
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return { kind: 'unlisted' };
  }
  const parsed = ModelList.safeParse(body);
  if (!parsed.success) return { kind: 'unlisted' };
  return { kind: 'page', body, ids: parsed.data.data.map((m) => m.id) };
}

/** The whole list, a page at a time, until the last page or the cap. */
async function listModels(req: ListRequest): Promise<ListResult> {
  const ids = new Set<string>();
  const kept: string[] = [];
  // An endpoint that echoes the key as a model id must not have it stored or shown (sec, #1082).
  const secrets = [...new Set([req.apiKey, req.apiKey.trim()])].filter((k) => k.length > 0);
  const keepable = (id: string) => MODEL_ID.test(id) && !secrets.some((k) => id.includes(k));
  let url: string | undefined = req.url;
  for (let pages = 1; url !== undefined; pages += 1) {
    const page = await readPage(url, req);
    if (page.kind !== 'page') return page;
    let added = 0;
    for (const id of page.ids) {
      if (ids.has(id)) continue;
      ids.add(id);
      added += 1;
      if (kept.length < MAX_CATALOG_IDS && keepable(id)) kept.push(id);
    }
    // A page that adds nothing new is not followed: the next would only ask for it again.
    const done = kept.length >= MAX_CATALOG_IDS || added === 0 || pages >= MAX_LIST_PAGES;
    url = done ? undefined : req.next?.(page.body);
  }
  return { kind: 'ok', ids, kept };
}

const bearer = (apiKey: string) => ({ authorization: `Bearer ${apiKey}` });

function catalogEntry(endpoint: string | null, list: ListResult): CatalogEntry {
  switch (list.kind) {
    case 'ok':
      return { endpoint, status: 'listed', ids: list.kept, total: list.ids.size, detail: null };
    case 'unlisted':
      return { endpoint, status: 'no_list', ids: [], total: 0, detail: null };
    case 'auth':
    case 'error':
      return { endpoint, status: 'failed', ids: [], total: 0, detail: list.error };
  }
}

function membership(models: string[], list: ListResult): ModelCheck[] {
  return models.map((model) => {
    switch (list.kind) {
      case 'ok':
        return list.ids.has(model)
          ? { model, ok: true, error: null }
          : { model, ok: false, error: NOT_LISTED };
      case 'unlisted':
        return { model, ok: false, error: UNVERIFIABLE };
      case 'auth':
        return { model, ok: false, error: 'key rejected' };
      case 'error':
        return { model, ok: false, error: 'not checked: provider unreachable' };
    }
  });
}

/**
 * Where an OpenAI key is checked: the model list under the operator's own OPENAI_BASE_URL when
 * set, the same place the task calls go (https://github.com/bgoleno/opportun/issues/344, decision
 * 40), else the official API.
 */
export function openAiModelsUrl(providerFetch: Pick<ProviderFetchOptions, 'baseUrls'>): string {
  const base = providerFetch.baseUrls?.openai?.replace(/\/+$/, '');
  return base === undefined ? OPENAI_MODELS_URL : `${base}/models`;
}

type Checked = Pick<KeyValidation, 'ok' | 'models' | 'error'> & { catalog: CatalogEntry[] };

async function validateOpenAi(
  apiKey: string,
  policies: ModelPolicy[],
  providerFetch: ProviderFetchOptions,
): Promise<Checked> {
  // The OpenAI client's own fetch: its base URL is the operator's, never a user's.
  const list = await listModels({
    url: openAiModelsUrl(providerFetch),
    headers: bearer(apiKey),
    apiKey,
    fetch: providerFetch.officialFetch ?? providerFetch.fetch,
  });
  const models = membership(
    policies.map((p) => p.model),
    list,
  );
  const catalog = [catalogEntry(null, list)];
  if (list.kind === 'auth' || list.kind === 'error')
    return { ok: false, models, error: list.error, catalog };
  if (list.kind === 'unlisted')
    return { ok: false, models, error: 'model list unavailable', catalog };
  return { ok: true, models, error: null, catalog };
}

async function validateCompatible(
  apiKey: string,
  policies: ModelPolicy[],
  providerFetch: ProviderFetchOptions,
): Promise<Checked> {
  // By the address the request goes to, which the entry is stored under: two policies that write
  // one endpoint two ways (a trailing slash) are one request and one entry.
  const byEndpoint = new Map<string, { endpoint: string | Error; names: Set<string> }>();
  for (const p of policies) {
    const base = p.baseUrl ?? '';
    let endpoint: string | Error;
    try {
      endpoint = assertSafeBaseUrl(base, providerFetch);
    } catch (err) {
      endpoint = err instanceof Error ? err : new Error('invalid baseUrl');
    }
    const at = typeof endpoint === 'string' ? endpoint : base;
    const group = byEndpoint.get(at) ?? { endpoint, names: new Set<string>() };
    group.names.add(p.model);
    byEndpoint.set(at, group);
  }
  if (byEndpoint.size === 0) {
    return {
      ok: false,
      models: [],
      error: 'unverifiable: no model policy uses an OpenAI-compatible endpoint yet',
      // A key is not tied to an endpoint: with none named there is nothing to list.
      catalog: [],
    };
  }
  const models: ModelCheck[] = [];
  const catalog: CatalogEntry[] = [];
  let error: string | null = null;
  for (const [base, { endpoint, names }] of byEndpoint) {
    if (endpoint instanceof Error) {
      const msg = sanitizeDetail(endpoint.message, apiKey);
      for (const model of names) models.push({ model, ok: false, error: msg });
      catalog.push({ endpoint: base, status: 'failed', ids: [], total: 0, detail: msg });
      error ??= msg;
      continue;
    }
    // Only the endpoints the policies name, the ones the task calls go to (sec, #1082).
    const list = await listModels({
      url: `${endpoint}/models`,
      headers: bearer(apiKey),
      apiKey,
      fetch: providerFetch.fetch,
    });
    models.push(...membership([...names], list));
    catalog.push(catalogEntry(endpoint, list));
    // A list that is not there (or not in the standard shape) says nothing against the key.
    if (list.kind === 'auth' || list.kind === 'error') error ??= list.error;
  }
  return { ok: error === null, models, error, catalog };
}

// ---------------------------------------------------------------------------
// Anthropic: its free model list, then one 1-token message per distinct model

// An organization-scoped key authenticates but every model call fails with Anthropic's
// documented "not scoped to a workspace" error. Label that class so the UI names it.
const WORKSPACE_SCOPE_PHRASE = 'not scoped to a workspace';

function workspaceScoped(error: string): string {
  return error.toLowerCase().includes(WORKSPACE_SCOPE_PHRASE)
    ? `workspace scoping: ${error}`
    : error;
}

/**
 * An Anthropic key is checked with one 1-token call per distinct model the user's policies name
 * (https://github.com/bgoleno/opportun/issues/828): with the defaults, three (Opus, Sonnet, Haiku).
 * One call is not enough because only a call to a model proves this key can use that model:
 * workspace scoping and a refusal for that model (403, 404, 429) answer per model, and Settings
 * shows each model's answer. A call also shows a key with no credit left, which Anthropic's model
 * list would pass. A key rejected outright stops at the first call.
 * Before them, the free GET /v1/models lists every model on the key
 * (https://github.com/bgoleno/opportun/issues/1082); a key it rejects (401) is not called at all.
 * test/aiKeySaveRequests.test.ts counts the requests a save sends.
 */
async function validateAnthropic(
  apiKey: string,
  policies: ModelPolicy[],
  providerFetch: ProviderFetchOptions,
): Promise<Checked> {
  const names = policies.map((p) => p.model);
  if (names.length === 0) {
    const probe = probeModel('anthropic');
    if (probe !== undefined) names.push(probe);
  }
  const list = await listAnthropic(apiKey, providerFetch);
  const catalog = [catalogEntry(null, list)];
  if (list.kind === 'auth' && list.status === 401) {
    const models = names.map((model) => ({ model, ok: false, error: 'not checked: key rejected' }));
    return { ok: false, models, error: list.error, catalog };
  }
  const models: ModelCheck[] = [];
  let authenticated = false;
  let firstError: string | null = null;
  for (const [i, model] of names.entries()) {
    const out = await pingModel('anthropic', model, apiKey, providerFetch);
    if (out.ok) {
      authenticated = true;
      models.push({ model, ok: true, error: null });
      continue;
    }
    const error = workspaceScoped(out.error);
    firstError ??= error;
    // A model-level refusal (404, 403, 429...) still means the key authenticated.
    if (out.kind === 'model') authenticated = true;
    models.push({ model, ok: false, error });
    if (out.kind === 'auth' && i === 0) {
      // The key itself was rejected: the remaining models would only repeat it.
      for (const rest of names.slice(1)) {
        models.push({ model: rest, ok: false, error: 'not checked: key rejected' });
      }
      return { ok: false, models, error, catalog };
    }
  }
  return { ok: authenticated, models, error: authenticated ? null : firstError, catalog };
}

const AnthropicPage = z.object({
  has_more: z.boolean().optional(),
  last_id: z.string().nullish(),
});

/**
 * GET {base}/models, the maximum a page at a time, following has_more by after_id (Anthropic's
 * pagination). The operator's base and the fetch the 1-token calls use: no other host.
 */
function listAnthropic(apiKey: string, providerFetch: ProviderFetchOptions): Promise<ListResult> {
  const base = (providerFetch.baseUrls?.anthropic ?? OFFICIAL_BASE_URLS.anthropic).replace(
    /\/+$/,
    '',
  );
  const first = `${base}/models?limit=${MAX_CATALOG_IDS}`;
  return listModels({
    url: first,
    headers: { 'x-api-key': apiKey, 'anthropic-version': ANTHROPIC_VERSION },
    apiKey,
    fetch: providerFetch.officialFetch ?? providerFetch.fetch,
    next: (body) => {
      const page = AnthropicPage.safeParse(body);
      if (!page.success || page.data.has_more !== true || !page.data.last_id) return undefined;
      return `${first}&after_id=${encodeURIComponent(page.data.last_id)}`;
    },
  });
}

// ---------------------------------------------------------------------------
// Entry points

/** Validates the caller's own ai_api_key secret; 404 HttpError when missing or not theirs. */
export async function validateAiKey(
  db: Db,
  ctx: UserCtx,
  secretId: string,
  /** Where the operator's base URLs are read from (buildAiDeps): the process's own by default. */
  opts: { env?: NodeJS.ProcessEnv } = {},
): Promise<KeyValidation> {
  const row = await db
    .select({ id: secrets.id, label: secrets.label })
    .from(secrets)
    .where(
      and(eq(secrets.id, secretId), eq(secrets.userId, ctx.userId), eq(secrets.kind, 'ai_api_key')),
    )
    .get();
  if (row === undefined) throw notFound();

  const provider = row.label;
  const base = { provider, expiresAt: null, checkedAt: Date.now() };
  if (!isProvider(provider)) {
    return { ...base, ok: false, models: [], error: 'key is not linked to a provider' };
  }
  const usable = usableAiKey(await getSecretValue(db, ctx, row.id));
  if (usable === undefined) return { ...base, ok: false, models: [], error: UNUSABLE };
  const apiKey = usable;
  const policies = await referencedPolicies(db, ctx, provider);
  const providerFetch = (
    await buildAiDeps(db, ctx, opts.env === undefined ? {} : { env: opts.env })
  ).providerFetch;
  try {
    const result =
      provider === 'anthropic'
        ? await validateAnthropic(apiKey, policies, providerFetch)
        : provider === 'openai'
          ? await validateOpenAi(apiKey, policies, providerFetch)
          : await validateCompatible(apiKey, policies, providerFetch);
    return { ...base, ...result, checkedAt: Date.now() };
  } catch (err) {
    // Never a 500 for a provider problem: report it as a failed check.
    const raw = err instanceof Error ? err.message : 'validation failed';
    return {
      ...base,
      ok: false,
      models: [],
      error: sanitizeDetail(raw, apiKey) || 'validation failed',
      checkedAt: Date.now(),
    };
  }
}

/** Validates and stores the result under key_validation:<secretId>:<userId>. */
export async function validateAndStoreAiKey(
  db: Db,
  ctx: UserCtx,
  secretId: string,
): Promise<KeyValidation> {
  const result = await validateAiKey(db, ctx, secretId);
  await writeSetting(db, ctx, keyValidationKey(secretId, ctx.userId), result);
  return result;
}

/** The last stored validation for one of the caller's keys, or null. */
export async function readKeyValidation(
  db: Db,
  ctx: UserCtx,
  secretId: string,
): Promise<KeyValidation | null> {
  const parsed = KeyValidationSchema.safeParse(
    await readSetting(db, ctx, keyValidationKey(secretId, ctx.userId)),
  );
  return parsed.success ? parsed.data : null;
}

const PROVIDER_NAMES: Record<ProviderId, string> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  openai_compatible: 'OpenAI-compatible',
};

/** An endpoint as a catalog entry names it (validateCompatible); as given when it is no URL. */
function endpointOf(baseUrl: string | undefined): string | undefined {
  try {
    // Only to normalise: whether it may be used was decided by the caller's own rule.
    return assertSafeBaseUrl(baseUrl, { allowLoopbackHttp: true });
  } catch {
    return baseUrl?.trim();
  }
}

/**
 * Why a task may not be given this policy's model, or null when it may
 * (https://github.com/bgoleno/opportun/issues/1083): the key AI calls use for the provider (the
 * newest) must list it at its last check. The current policy saved unchanged always may, so a stale
 * or missing list never blocks it. An OpenAI-compatible endpoint that gives no list, or that the key
 * was not yet checked at, takes the model as entered: the user set that endpoint themselves. Reads
 * only stored checks: no request goes to a provider.
 */
export async function refusedPolicyModel(
  db: Db,
  ctx: UserCtx,
  taskKey: TaskKey,
  policy: ModelPolicy,
): Promise<string | null> {
  // eslint-disable-next-line security/detect-object-injection -- taskKey is a TaskKey
  const current = (await readPolicyOverride(db, ctx, taskKey)) ?? DEFAULT_POLICIES[taskKey];
  const compatible = policy.provider === 'openai_compatible';
  if (
    policy.provider === current.provider &&
    policy.model === current.model &&
    (!compatible || endpointOf(policy.baseUrl) === endpointOf(current.baseUrl))
  ) {
    return null;
  }
  const refused = `not available on your ${PROVIDER_NAMES[policy.provider]} key: validate the key, or pick a model from the list`;
  const key = await providerKeyRow(db, ctx, policy.provider);
  if (key === undefined) return refused;
  const validation = await readKeyValidation(db, ctx, key.id);
  if (compatible) {
    const endpoint = endpointOf(policy.baseUrl);
    const entry = validation?.catalog?.find((e) => e.endpoint === endpoint);
    if (entry === undefined || entry.status === 'no_list') return null;
    return entry.status === 'listed' && entry.ids.includes(policy.model) ? null : refused;
  }
  if (validation?.ok !== true) return refused;
  const entry = validation.catalog?.find((e) => e.endpoint === null);
  return entry?.status === 'listed' && entry.ids.includes(policy.model) ? null : refused;
}

export async function deleteKeyValidation(db: Exec, ctx: UserCtx, secretId: string): Promise<void> {
  await db
    .delete(settings)
    .where(
      and(
        eq(settings.key, keyValidationKey(secretId, ctx.userId)),
        eq(settings.userId, ctx.userId),
      ),
    )
    .run();
}
