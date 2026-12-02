// A task's model is one the key AI calls use for that provider can reach
// (https://github.com/bgoleno/opportun/issues/1083): PUT /ai/policies/:taskKey refuses another,
// from the models the key's last check listed (#1082), so the form's menu is not the only guard.
// The key AI calls use is the newest of its provider. No request goes to a provider here except a
// key's own check, which is faked at fetch.
import { DEFAULT_POLICIES } from '@opportun/ai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setProviderResolveOverride, writeSetting } from '../src/lib/ai';
import { useApi } from './api';
import type { TestClient } from './isolation';
import { keyLists } from './keyListing';

const boot = useApi();
const KEY = 'sk-test-POLICY-CHECK-0123456789abcdef';
const ENDPOINT = 'https://llm.example.com/v1';
const resolvePublic = async (): Promise<string[]> => ['93.184.216.34'];
const TASK = 'comms.classify';
const REFUSED = 'not available on your OpenAI key: validate the key, or pick a model from the list';

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const list = (ids: string[]) => json(200, { data: ids.map((id) => ({ id })) });

/** Every provider request answers `answer`; they are counted. */
function provider(answer: () => Response): { count: () => number } {
  const fake = vi.fn<typeof fetch>(async () => answer());
  vi.stubGlobal('fetch', fake);
  return { count: () => fake.mock.calls.length };
}

beforeEach(() => {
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

async function saveKey(c: TestClient, label: string): Promise<string> {
  const res = await c.request({
    method: 'POST',
    url: '/api/v1/secrets',
    payload: { kind: 'ai_api_key', label, value: KEY },
  });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().id as string;
}

async function validate(c: TestClient, id: string) {
  const res = await c.request({ method: 'POST', url: `/api/v1/ai/keys/${id}/validate` });
  expect(res.statusCode, res.body).toBe(200);
}

const put = (c: TestClient, policy: Record<string, unknown>, task = TASK) =>
  c.request({
    method: 'PUT',
    url: `/api/v1/ai/policies/${task}`,
    payload: { maxOutputTokens: 500, ...policy },
  });

/** What the task's policy is now: the override, else null. */
async function override(c: TestClient, task = TASK) {
  const items = (await c.request({ method: 'GET', url: '/api/v1/ai/policies' })).json().items as {
    taskKey: string;
    override: Record<string, unknown> | null;
  }[];
  return items.find((i) => i.taskKey === task)!.override;
}

function expectRefused(res: { statusCode: number; json: () => unknown }, message = REFUSED) {
  expect(res.statusCode).toBe(400);
  expect(res.json()).toEqual({
    error: { code: 'validation', issues: [{ path: ['model'], code: 'custom', message }] },
  });
}

describe('refused', () => {
  it('a model missing from the key’s list, and another provider’s model', async () => {
    const { a } = await boot();
    provider(() => list(['gpt-a', 'gpt-b']));
    await saveKey(a, 'openai');
    for (const model of ['gpt-gone', DEFAULT_POLICIES[TASK].model]) {
      expectRefused(await put(a, { provider: 'openai', model }));
    }
    expect(await override(a)).toBeNull();
  });

  it('with no key of that provider', async () => {
    const { a } = await boot();
    expectRefused(await put(a, { provider: 'openai', model: 'gpt-a' }));
  });

  it('with a key that failed its check', async () => {
    const { a } = await boot();
    provider(() => json(401, { error: { message: 'bad key' } }));
    await saveKey(a, 'openai');
    expectRefused(await put(a, { provider: 'openai', model: 'gpt-a' }));
  });

  it('a model only an older key of the provider lists: the newest is the one in use', async () => {
    const { a } = await boot();
    provider(() => list(['gpt-old']));
    await saveKey(a, 'openai');
    await new Promise((r) => setTimeout(r, 5)); // a later createdAt
    provider(() => list(['gpt-new']));
    await saveKey(a, 'openai');
    expectRefused(await put(a, { provider: 'openai', model: 'gpt-old' }));
    expect((await put(a, { provider: 'openai', model: 'gpt-new' })).statusCode).toBe(200);
  });

  it('the same model under another provider: the provider is checked with it', async () => {
    const { a } = await boot();
    provider(() => list(['gpt-a']));
    await saveKey(a, 'openai');
    expect((await put(a, { provider: 'openai', model: 'gpt-a' })).statusCode).toBe(200);
    // Not "unchanged": the provider is not the current one.
    expectRefused(
      await put(a, { provider: 'anthropic', model: 'gpt-a' }),
      'not available on your Anthropic key: validate the key, or pick a model from the list',
    );
  });

  it('a key that failed its check, though its list was read', async () => {
    const { app, a } = await boot();
    provider(() => list(['gpt-a']));
    const id = await saveKey(a, 'openai');
    // As an Anthropic key whose list answers while every call fails: not valid, its list there.
    await writeSetting(
      app.db,
      { userId: a.userId, isAdmin: false },
      `key_validation:${id}:${a.userId}`,
      {
        ok: false,
        provider: 'openai',
        models: [],
        expiresAt: null,
        checkedAt: Date.now(),
        error: 'no credit',
        catalog: [{ endpoint: null, status: 'listed', ids: ['gpt-a'], total: 1, detail: null }],
      },
    );
    expectRefused(await put(a, { provider: 'openai', model: 'gpt-a' }));
  });

  it('a key whose check is from before the list (#1082)', async () => {
    const { app, a } = await boot();
    provider(() => list(['gpt-a']));
    const id = await saveKey(a, 'openai');
    await writeSetting(
      app.db,
      { userId: a.userId, isAdmin: false },
      `key_validation:${id}:${a.userId}`,
      {
        ok: true,
        provider: 'openai',
        models: [],
        expiresAt: null,
        checkedAt: 1,
        error: null,
      },
    );
    expectRefused(await put(a, { provider: 'openai', model: 'gpt-a' }));
  });
});

describe('accepted', () => {
  it('the current policy saved unchanged, with no key at all, its other fields changed', async () => {
    const { a } = await boot();
    const current = DEFAULT_POLICIES[TASK];
    const res = await put(a, {
      provider: current.provider,
      model: current.model,
      maxOutputTokens: 77,
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(await override(a)).toMatchObject({ model: current.model, maxOutputTokens: 77 });
  });

  // The current policy is the saved override, not only the default (tl on #1094).
  it('the saved override saved again, though its key no longer lists it', async () => {
    const { app, a } = await boot();
    provider(() => list(['gpt-a']));
    await saveKey(a, 'openai');
    expect((await put(a, { provider: 'openai', model: 'gpt-a' })).statusCode).toBe(200);
    await keyLists(app, a, 'openai', ['gpt-b']); // gpt-a is gone from the key
    const again = await put(a, { provider: 'openai', model: 'gpt-a', maxOutputTokens: 900 });
    expect(again.statusCode, again.body).toBe(200);
    expect(await override(a)).toMatchObject({ model: 'gpt-a', maxOutputTokens: 900 });
  });

  it('a model the key in use lists, and no provider request is sent', async () => {
    const { a } = await boot();
    const p = provider(() => list(['gpt-a', 'gpt-b']));
    await saveKey(a, 'openai');
    const sent = p.count();
    const res = await put(a, { provider: 'openai', model: 'gpt-b' });
    expect(res.statusCode, res.body).toBe(200);
    expect(p.count()).toBe(sent);
  });

  it('back to the default is not checked', async () => {
    const { a } = await boot();
    provider(() => list(['gpt-a']));
    await saveKey(a, 'openai');
    expect((await put(a, { provider: 'openai', model: 'gpt-a' })).statusCode).toBe(200);
    const res = await a.request({ method: 'DELETE', url: `/api/v1/ai/policies/${TASK}` });
    expect(res.statusCode).toBe(204);
  });

  describe('OpenAI-compatible', () => {
    async function compatibleKey(c: TestClient, answer: () => Response) {
      const id = await saveKey(c, 'openai_compatible'); // no endpoint yet: nothing listed
      // A new endpoint: nothing is known of it, so the user's own entry stands.
      const first = await put(c, {
        provider: 'openai_compatible',
        model: 'llama-4',
        baseUrl: ENDPOINT,
      });
      expect(first.statusCode, first.body).toBe(200);
      provider(answer);
      await validate(c, id);
    }

    it('an endpoint with no list: the model as entered', async () => {
      const { app, a } = await boot();
      setProviderResolveOverride(app.db, resolvePublic);
      await compatibleKey(a, () => new Response('<html>no</html>', { status: 200 }));
      const res = await put(a, {
        provider: 'openai_compatible',
        model: 'my-own',
        baseUrl: ENDPOINT,
      });
      expect(res.statusCode, res.body).toBe(200);
    });

    it('an endpoint with a list: only a model on it, the address as normalised', async () => {
      const { app, a } = await boot();
      setProviderResolveOverride(app.db, resolvePublic);
      await compatibleKey(a, () => list(['llama-4', 'qwen-9']));
      const at = `${ENDPOINT}/`;
      expect(
        (await put(a, { provider: 'openai_compatible', model: 'qwen-9', baseUrl: at })).statusCode,
      ).toBe(200);
      expectRefused(
        await put(a, { provider: 'openai_compatible', model: 'mistral-x', baseUrl: at }),
        'not available on your OpenAI-compatible key: validate the key, or pick a model from the list',
      );
      // Another endpoint, not yet checked: as entered.
      const other = await put(a, {
        provider: 'openai_compatible',
        model: 'mistral-x',
        baseUrl: 'https://other.example.com/v1',
      });
      expect(other.statusCode, other.body).toBe(200);
    });

    it('the same model at another endpoint is not the current policy: that endpoint is checked', async () => {
      const { app, a } = await boot();
      setProviderResolveOverride(app.db, resolvePublic);
      await compatibleKey(a, () => list(['llama-4']));
      // Another endpoint the key was checked at, whose list has no llama-4.
      const other = 'https://other.example.com/v1';
      expect(
        (await put(a, { provider: 'openai_compatible', model: 'llama-4', baseUrl: `${ENDPOINT}/` }))
          .statusCode,
      ).toBe(200);
      await keyLists(app, a, 'openai_compatible', ['qwen-9'], other);
      expectRefused(
        await put(a, { provider: 'openai_compatible', model: 'llama-4', baseUrl: other }),
        'not available on your OpenAI-compatible key: validate the key, or pick a model from the list',
      );
    });

    it('the saved one again, its address written with a trailing slash, though no longer listed', async () => {
      const { app, a } = await boot();
      setProviderResolveOverride(app.db, resolvePublic);
      await compatibleKey(a, () => list(['llama-4', 'qwen-9']));
      const saved = await put(a, {
        provider: 'openai_compatible',
        model: 'qwen-9',
        baseUrl: ENDPOINT,
      });
      expect(saved.statusCode, saved.body).toBe(200);
      await keyLists(app, a, 'openai_compatible', ['llama-4'], ENDPOINT);
      const again = await put(a, {
        provider: 'openai_compatible',
        model: 'qwen-9',
        baseUrl: `${ENDPOINT}/`,
        maxOutputTokens: 900,
      });
      expect(again.statusCode, again.body).toBe(200);
    });

    it('an endpoint whose list failed: refused', async () => {
      const { app, a } = await boot();
      setProviderResolveOverride(app.db, resolvePublic);
      await compatibleKey(a, () => json(500, { error: 'down' }));
      expectRefused(
        await put(a, { provider: 'openai_compatible', model: 'mistral-x', baseUrl: ENDPOINT }),
        'not available on your OpenAI-compatible key: validate the key, or pick a model from the list',
      );
    });

    it('with no key of that provider: refused', async () => {
      const { a } = await boot();
      expectRefused(
        await put(a, { provider: 'openai_compatible', model: 'llama-4', baseUrl: ENDPOINT }),
        'not available on your OpenAI-compatible key: validate the key, or pick a model from the list',
      );
    });
  });
});

describe('GET /ai/keys says which key AI calls use', () => {
  it('the newest of each provider', async () => {
    const { a } = await boot();
    provider(() => list(['gpt-a']));
    const older = await saveKey(a, 'openai');
    await new Promise((r) => setTimeout(r, 5));
    const newer = await saveKey(a, 'openai');
    provider(() => json(401, {}));
    const other = await saveKey(a, 'anthropic');
    const items = (await a.request({ method: 'GET', url: '/api/v1/ai/keys' })).json().items as {
      id: string;
      inUse: boolean;
    }[];
    const inUse = Object.fromEntries(items.map((k) => [k.id, k.inUse]));
    expect(inUse).toEqual({ [older]: false, [newer]: true, [other]: true });
  });
});
