// How many requests saving an Anthropic key sends to the provider
// (https://github.com/bgoleno/opportun/issues/828): one 1-token POST /v1/messages per distinct
// model the user's task policies name, and before them the free GET /v1/models, a page at a time,
// which lists every model on the key (https://github.com/bgoleno/opportun/issues/1082). A model's answer is what proves this key
// can use that model (workspace scoping, a refusal for that model, credit), and Settings shows each
// model's (lib/aiKeyValidate.ts validateAnthropic). The real Anthropic client runs here; the
// provider is faked at the fetch every provider request leaves through, which counts them.
import { DEFAULT_POLICIES, TASK_KEYS } from '@opportun/ai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useApi } from './api';
import type { TestClient } from './isolation';

const boot = useApi();
const KEY = 'sk-ant-test-SAVE-REQUESTS-0123456789abcdef';

/** Every request the provider received: its method, its URL and the model its body named. */
type Seen = { method: string; url: string; model: string | undefined };

function fakeAnthropic(answer: (model: string | undefined, url: string) => Response) {
  const seen: Seen[] = [];
  const fake = vi.fn<typeof fetch>(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    const body =
      typeof init?.body === 'string' ? (JSON.parse(init.body) as { model?: string }) : {};
    seen.push({ method, url, model: body.model });
    return answer(body.model, url);
  });
  vi.stubGlobal('fetch', fake);
  return seen;
}

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const LIST = 'https://api.anthropic.com/v1/models?limit=1000';
const MESSAGES = 'https://api.anthropic.com/v1/messages';

/** The model list's one page, then each message. */
const listThenMessage = (model: string | undefined): Response =>
  model === undefined ? json(200, { data: [{ id: 'claude-x' }], has_more: false }) : message(model);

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

async function saveKey(c: TestClient) {
  const res = await c.request({
    method: 'POST',
    url: '/api/v1/secrets',
    payload: { kind: 'ai_api_key', label: 'anthropic', value: KEY },
  });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().validation as { ok: boolean; models: { model: string; ok: boolean }[] };
}

const distinctDefaultModels = [
  ...new Set(TASK_KEYS.map((t) => DEFAULT_POLICIES[t]).map((p) => p.model)),
].sort();

describe('saving an Anthropic key (#828)', () => {
  it('sends one GET /v1/models, then one POST /v1/messages per distinct model its policies name, and nothing else', async () => {
    const { a } = await boot();
    const seen = fakeAnthropic(listThenMessage);
    const v = await saveKey(a);
    expect(v.ok).toBe(true);
    expect(seen[0]).toEqual({ method: 'GET', url: LIST, model: undefined });
    const posts = seen.slice(1);
    // The defaults name three models (Opus, Sonnet, Haiku), each once.
    expect(distinctDefaultModels).toHaveLength(3);
    expect(posts.map((r) => r.model).sort()).toEqual(distinctDefaultModels);
    expect(posts.every((r) => r.method === 'POST' && r.url === MESSAGES)).toBe(true);
  });

  it('sends one GET per page of the list', async () => {
    const { a } = await boot();
    const seen = fakeAnthropic((model, url) =>
      url === LIST
        ? json(200, { data: [{ id: 'a' }], has_more: true, last_id: 'a' })
        : url === `${LIST}&after_id=a`
          ? json(200, { data: [{ id: 'b' }], has_more: false })
          : message(model),
    );
    await saveKey(a);
    expect(seen.filter((r) => r.method === 'GET').map((r) => r.url)).toEqual([
      LIST,
      `${LIST}&after_id=a`,
    ]);
    expect(seen.filter((r) => r.method === 'POST')).toHaveLength(3);
  });

  it('sends one when every policy names the same model', async () => {
    const { a } = await boot();
    const model = DEFAULT_POLICIES['comms.triage'].model;
    for (const task of TASK_KEYS) {
      const res = await a.request({
        method: 'PUT',
        url: `/api/v1/ai/policies/${task}`,
        payload: { provider: 'anthropic', model, maxOutputTokens: 500 },
      });
      expect(res.statusCode, res.body).toBe(200);
    }
    const seen = fakeAnthropic(listThenMessage);
    await saveKey(a);
    expect(seen).toEqual([
      { method: 'GET', url: LIST, model: undefined },
      { method: 'POST', url: MESSAGES, model },
    ]);
  });

  it('sends only the list when the provider rejects the key', async () => {
    const { a } = await boot();
    const seen = fakeAnthropic(() =>
      json(401, {
        type: 'error',
        error: { type: 'authentication_error', message: 'invalid x-api-key' },
      }),
    );
    const v = await saveKey(a);
    expect(v.ok).toBe(false);
    expect(seen).toEqual([{ method: 'GET', url: LIST, model: undefined }]);
  });
});
