// What validating a key lists (https://github.com/bgoleno/opportun/issues/1082): every model the
// provider reports to that key, from its free list endpoint, stored with the validation, whether or
// not a task uses that provider. The real provider clients run here; every provider is faked at the
// fetch its requests leave through, which records them. No real key, no real provider.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setProviderResolveOverride, writeSetting } from '../src/lib/ai';
import { validateAiKey } from '../src/lib/aiKeyValidate';
import type { TaskKey } from '@opportun/ai';
import { useApi } from './api';
import { queryAll, type HasDb } from './db';
import { setPolicy } from './keyListing';
import type { TestClient } from './isolation';

const boot = useApi();
const KEY = 'sk-test-CATALOG-0123456789abcdef';
const ANTHROPIC = 'https://api.anthropic.com/v1';
const OPENAI = 'https://api.openai.com/v1';
const ENDPOINT = 'https://llm.example.com/v1';
/** Every RFC 2606 host here resolves to this, so the real DNS check needs no network. */
const resolvePublic = async (): Promise<string[]> => ['93.184.216.34'];

/** Every request a provider received. */
type Seen = { method: string; url: string; headers: Record<string, string>; model?: string };

function fakeProviders(answer: (req: Seen) => Response): Seen[] {
  const seen: Seen[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn<typeof fetch>(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
      const headers = Object.fromEntries(
        new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)),
      );
      const body =
        typeof init?.body === 'string' ? (JSON.parse(init.body) as { model?: string }) : {};
      const req: Seen = {
        method,
        url,
        headers,
        ...(body.model === undefined ? {} : { model: body.model }),
      };
      seen.push(req);
      return answer(req);
    }),
  );
  return seen;
}

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const list = (ids: string[], extra: Record<string, unknown> = {}): Response =>
  json(200, { data: ids.map((id) => ({ id, type: 'model' })), ...extra });

const message = (model: string | undefined): Response =>
  json(200, {
    id: 'msg_test',
    type: 'message',
    role: 'assistant',
    model,
    content: [{ type: 'text', text: 'p' }],
    stop_reason: 'max_tokens',
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  });

const TASK_MODELS = ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'];

/** Anthropic: the list (one page unless `pages` says otherwise), and every message answered. */
function anthropic(pages: Record<string, Response> = {}) {
  return fakeProviders((r) =>
    r.method === 'POST'
      ? message(r.model)
      : (pages[r.url] ?? list([...TASK_MODELS, 'claude-other'], { has_more: false })),
  );
}

beforeEach(() => {
  // Nothing reaches the network: a request this file does not fake fails the test loudly.
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw new Error('network disabled in tests');
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
});

/** In place before the key is saved: written without PUT's check of the key (#1083). */
const putPolicy = (
  app: HasDb,
  c: TestClient,
  task: TaskKey,
  policy: Parameters<typeof setPolicy>[3],
) => setPolicy(app, c, task, policy);

async function saveKey(c: TestClient, label: string) {
  const res = await c.request({
    method: 'POST',
    url: '/api/v1/secrets',
    payload: { kind: 'ai_api_key', label, value: KEY },
  });
  expect(res.statusCode, res.body).toBe(201);
  expect(res.body).not.toContain(KEY);
  return res.json() as { id: string; validation: Record<string, unknown> };
}

const keys = async (c: TestClient) =>
  (await c.request({ method: 'GET', url: '/api/v1/ai/keys' })).json().items as {
    id: string;
    validation: Record<string, unknown> | null;
  }[];

const compatible = (app: HasDb, c: TestClient, baseUrl = `${ENDPOINT}/`) =>
  putPolicy(app, c, 'comms.classify', { provider: 'openai_compatible', model: 'llama-4', baseUrl });

describe('OpenAI', () => {
  it('a key no task uses lists every model on it, and the page has it again after a reload', async () => {
    const { a } = await boot();
    const seen = fakeProviders(() => list(['gpt-a', 'gpt-b']));
    const { validation } = await saveKey(a, 'openai');
    expect(validation).toMatchObject({ ok: true, models: [], error: null });
    expect(validation.catalog).toEqual([
      { endpoint: null, status: 'listed', ids: ['gpt-a', 'gpt-b'], total: 2, detail: null },
    ]);
    expect(seen.map((r) => `${r.method} ${r.url}`)).toEqual([`GET ${OPENAI}/models`]);
    // Read back, with no request to the provider.
    expect((await keys(a))[0]!.validation).toEqual(validation);
    expect(seen).toHaveLength(1);
  });

  it('keeps the whole list it already reads, the task models checked against it', async () => {
    const { app, a } = await boot();
    await putPolicy(app, a, 'comms.classify', { provider: 'openai', model: 'gpt-b' });
    await putPolicy(app, a, 'resume.match', { provider: 'openai', model: 'gpt-gone' });
    const seen = fakeProviders(() => list(['gpt-a', 'gpt-b', 'gpt-c']));
    const { validation } = await saveKey(a, 'openai');
    expect(validation.models).toEqual([
      { model: 'gpt-gone', ok: false, error: 'model not available to this key' },
      { model: 'gpt-b', ok: true, error: null },
    ]);
    expect(validation.catalog).toEqual([
      {
        endpoint: null,
        status: 'listed',
        ids: ['gpt-a', 'gpt-b', 'gpt-c'],
        total: 3,
        detail: null,
      },
    ]);
    expect(seen).toHaveLength(1);
  });

  it('a list it cannot read is said, with its reason', async () => {
    const { a } = await boot();
    fakeProviders(() => json(500, { error: { message: 'upstream down' } }));
    const { validation } = await saveKey(a, 'openai');
    expect(validation.ok).toBe(false);
    expect(validation.catalog).toEqual([
      {
        endpoint: null,
        status: 'failed',
        ids: [],
        total: 0,
        detail: expect.stringMatching(/^HTTP 500/) as unknown,
      },
    ]);
  });
});

describe('Anthropic', () => {
  it('lists the models on the key through its list endpoint, and still checks each task model with one call', async () => {
    const { a } = await boot();
    const seen = anthropic();
    const { validation } = await saveKey(a, 'anthropic');
    expect(validation.ok).toBe(true);
    expect(validation.catalog).toEqual([
      {
        endpoint: null,
        status: 'listed',
        ids: [...TASK_MODELS, 'claude-other'],
        total: 4,
        detail: null,
      },
    ]);
    expect((validation.models as { model: string; ok: boolean }[]).map((m) => m.ok)).toEqual([
      true,
      true,
      true,
    ]);
    const gets = seen.filter((r) => r.method === 'GET');
    expect(gets.map((r) => r.url)).toEqual([`${ANTHROPIC}/models?limit=1000`]);
    expect(gets[0]!.headers).toMatchObject({ 'x-api-key': KEY, 'anthropic-version': '2023-06-01' });
    expect(gets[0]!.headers.authorization).toBeUndefined();
  });

  it('follows its pages', async () => {
    const { a } = await boot();
    const seen = anthropic({
      [`${ANTHROPIC}/models?limit=1000`]: list(['m-1', 'm-2'], { has_more: true, last_id: 'm-2' }),
      [`${ANTHROPIC}/models?limit=1000&after_id=m-2`]: list(['m-3'], {
        has_more: false,
        last_id: 'm-3',
      }),
    });
    const { validation } = await saveKey(a, 'anthropic');
    expect(seen.filter((r) => r.method === 'GET').map((r) => r.url)).toEqual([
      `${ANTHROPIC}/models?limit=1000`,
      `${ANTHROPIC}/models?limit=1000&after_id=m-2`,
    ]);
    expect(validation.catalog).toMatchObject([{ status: 'listed', ids: ['m-1', 'm-2', 'm-3'] }]);
  });

  it('stops at the cap', async () => {
    const { a } = await boot();
    const full = Array.from({ length: 1000 }, (_, i) => `m-${i}`);
    const seen = anthropic({
      [`${ANTHROPIC}/models?limit=1000`]: list(full, { has_more: true, last_id: 'm-999' }),
    });
    const { validation } = await saveKey(a, 'anthropic');
    expect(seen.filter((r) => r.method === 'GET')).toHaveLength(1);
    expect(validation.catalog).toMatchObject([{ status: 'listed', ids: full, total: 1000 }]);
  });

  it('a key the list rejects is rejected, and no call is made', async () => {
    const { a } = await boot();
    const seen = fakeProviders(() =>
      json(401, { type: 'error', error: { type: 'authentication_error', message: `bad ${KEY}` } }),
    );
    const { validation } = await saveKey(a, 'anthropic');
    expect(seen.map((r) => r.method)).toEqual(['GET']);
    expect(validation.ok).toBe(false);
    expect(validation.error).toMatch(/^HTTP 401/);
    expect(validation.models).toEqual(
      TASK_MODELS.map((model) => ({ model, ok: false, error: 'not checked: key rejected' })),
    );
    expect(validation.catalog).toMatchObject([{ endpoint: null, status: 'failed', ids: [] }]);
  });

  it('a list it cannot read is said, and the task models are checked as before', async () => {
    const { a } = await boot();
    const seen = anthropic({
      [`${ANTHROPIC}/models?limit=1000`]: json(500, { type: 'error', error: { message: 'down' } }),
    });
    const { validation } = await saveKey(a, 'anthropic');
    expect(validation.ok).toBe(true);
    expect(seen.filter((r) => r.method === 'POST')).toHaveLength(3);
    expect(validation.catalog).toEqual([
      {
        endpoint: null,
        status: 'failed',
        ids: [],
        total: 0,
        detail: expect.stringMatching(/^HTTP 500/) as unknown,
      },
    ]);
  });
});

describe('OpenAI-compatible', () => {
  it('lists each endpoint the tasks name, under its normalised address', async () => {
    const { app, a } = await boot();
    setProviderResolveOverride(app.db, resolvePublic);
    await compatible(app, a);
    const seen = fakeProviders(() => list(['llama-4', 'qwen-9']));
    const { validation } = await saveKey(a, 'openai_compatible');
    expect(seen.map((r) => r.url)).toEqual([`${ENDPOINT}/models`]);
    expect(validation.catalog).toEqual([
      { endpoint: ENDPOINT, status: 'listed', ids: ['llama-4', 'qwen-9'], total: 2, detail: null },
    ]);
  });

  it('an endpoint without a model list says so', async () => {
    const { app, a } = await boot();
    setProviderResolveOverride(app.db, resolvePublic);
    await compatible(app, a);
    fakeProviders(() => new Response('<html>no</html>', { status: 200 }));
    const { validation } = await saveKey(a, 'openai_compatible');
    expect(validation.catalog).toEqual([
      { endpoint: ENDPOINT, status: 'no_list', ids: [], total: 0, detail: null },
    ]);
  });

  it('with no endpoint named by a task there is nothing to list, and no request', async () => {
    const { a } = await boot();
    const seen = fakeProviders(() => list(['x']));
    const { validation } = await saveKey(a, 'openai_compatible');
    expect(validation.catalog).toEqual([]);
    expect(seen).toEqual([]);
  });

  it('keeps at most 1000 ids, each printable ASCII without spaces and at most 200 long, and counts what it was told', async () => {
    const { app, a } = await boot();
    setProviderResolveOverride(app.db, resolvePublic);
    await compatible(app, a);
    // A task model past the cap is still found in what was read.
    await putPolicy(app, a, 'resume.match', {
      provider: 'openai_compatible',
      model: 'm-1099',
      baseUrl: ENDPOINT,
    });
    const odd = ['has space', 'tab\there', 'ünïcode', 'x'.repeat(201), '', '<b>x</b>\n'];
    const many = Array.from({ length: 1100 }, (_, i) => `m-${i}`);
    const reported = ['llama-4', ...odd, 'llama-4', 'y'.repeat(200), ...many];
    const seen = fakeProviders(() => list(reported));
    const { validation } = await saveKey(a, 'openai_compatible');
    // ENDPOINT and `${ENDPOINT}/` are one endpoint: one request, one entry.
    expect(seen).toHaveLength(1);
    expect(validation.catalog).toHaveLength(1);
    const [entry] = validation.catalog as { ids: string[]; total: number }[];
    expect(entry!.ids).toEqual(['llama-4', 'y'.repeat(200), ...many.slice(0, 998)]);
    // Distinct ids as reported, the dropped and the capped among them.
    expect(entry!.total).toBe(1 + odd.length + 1 + many.length);
    // In policy order (TASK_KEYS).
    expect(validation.models).toEqual([
      { model: 'm-1099', ok: true, error: null },
      { model: 'llama-4', ok: true, error: null },
    ]);
  });
});

describe('a list that holds the key', () => {
  it('keeps no id with the key in it, counts it, and the key is stored and shown nowhere', async () => {
    const { app, a } = await boot();
    const seen = fakeProviders(() => list(['gpt-a', KEY, `echo-${KEY}-echo`]));
    const { validation } = await saveKey(a, 'openai');
    expect(seen).toHaveLength(1);
    expect(validation.catalog).toEqual([
      { endpoint: null, status: 'listed', ids: ['gpt-a'], total: 3, detail: null },
    ]);
    const shown = await a.request({ method: 'GET', url: '/api/v1/ai/keys' });
    expect(shown.body).not.toContain(KEY);
    expect(JSON.stringify(await queryAll(app, 'SELECT value FROM settings'))).not.toContain(KEY);
  });
});

describe('Anthropic paging', () => {
  it('stops after a bounded number of pages, though ids it cannot keep never reach the cap', async () => {
    const { a } = await boot();
    let page = 0;
    const seen = fakeProviders((r) => {
      if (r.method === 'POST') return message(r.model);
      page += 1;
      // An end far past the limit, so that without one the test fails rather than never ends.
      return list([`not kept ${page}`], { has_more: page < 50, last_id: `p${page}` });
    });
    await saveKey(a, 'anthropic');
    expect(seen.filter((r) => r.method === 'GET')).toHaveLength(10);
  });
});

describe("the operator's own Anthropic base (ANTHROPIC_BASE_URL)", () => {
  it('the list goes there, and nowhere else', async () => {
    const { app, a } = await boot();
    setProviderResolveOverride(app.db, resolvePublic);
    const base = 'https://proxy.example.com/anthropic/v1';
    const seen = anthropic();
    const { id } = await saveKey(a, 'anthropic');
    seen.length = 0;
    const v = await validateAiKey(app.db, { userId: a.userId, isAdmin: false }, id, {
      env: { ANTHROPIC_BASE_URL: base },
    });
    expect(v.catalog).toMatchObject([{ status: 'listed' }]);
    expect(seen.filter((r) => r.method === 'GET').map((r) => r.url)).toEqual([
      `${base}/models?limit=1000`,
    ]);
    expect(seen.filter((r) => !r.url.startsWith(`${base}/`))).toEqual([]);
  });
});

describe('the key goes only to its own host', () => {
  it.each([
    ['anthropic', 'https://api.anthropic.com'],
    ['openai', 'https://api.openai.com'],
    ['openai_compatible', 'https://llm.example.com'],
  ])('%s: every request, with the key or not, goes to %s', async (provider, origin) => {
    const { app, a } = await boot();
    setProviderResolveOverride(app.db, resolvePublic);
    if (provider === 'openai_compatible') await compatible(app, a);
    if (provider === 'openai')
      await putPolicy(app, a, 'comms.classify', { provider, model: 'gpt-a' });
    // Each list names other hosts, as a hostile one could: none is ever contacted.
    const seen = fakeProviders((r) =>
      r.method === 'POST'
        ? message(r.model)
        : list(['https://evil.example.net/v1', 'gpt-a', 'llama-4', ...TASK_MODELS], {
            has_more: false,
          }),
    );
    await saveKey(a, provider);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.filter((r) => new URL(r.url).origin !== origin)).toEqual([]);
    const withKey = seen.filter((r) => Object.values(r.headers).some((v) => v.includes(KEY)));
    expect(withKey).toHaveLength(seen.length);
  });
});

describe('a validation stored before the list', () => {
  it('still reads, without one', async () => {
    const { app, a } = await boot();
    fakeProviders(() => list(['gpt-a']));
    const { id } = await saveKey(a, 'openai');
    const old = {
      ok: true,
      provider: 'openai',
      models: [],
      expiresAt: null,
      checkedAt: 1,
      error: null,
    };
    await writeSetting(
      app.db,
      { userId: a.userId, isAdmin: false },
      `key_validation:${id}:${a.userId}`,
      old,
    );
    expect((await keys(a))[0]!.validation).toEqual(old);
  });
});
