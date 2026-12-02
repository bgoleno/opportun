// The Model field is a menu of the models on the key AI calls use for the chosen provider
// (https://github.com/bgoleno/opportun/issues/1083), from that key's stored check (#1082): opening
// the form asks no provider anything.
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { mockApi, renderWithProviders } from '@/test/render';
import type { AiKey, CatalogEntry, ModelPolicy, PoliciesResponse } from './api';
import { PolicyEditor } from './PolicyEditor';

const NOW = Date.UTC(2026, 11, 1, 12);
const DEFAULT: ModelPolicy = {
  provider: 'anthropic',
  model: 'claude-haiku-5-5',
  maxOutputTokens: 1000,
};

const listed = (ids: string[], endpoint: string | null = null): CatalogEntry => ({
  endpoint,
  status: 'listed',
  ids,
  total: ids.length,
  detail: null,
});

function key(
  id: string,
  label: string,
  over: Partial<AiKey> = {},
  catalog?: CatalogEntry[],
): AiKey {
  return {
    id,
    label,
    displayName: null,
    expiresAt: null,
    createdAt: NOW - 1000,
    inUse: true,
    validation: {
      ok: true,
      provider: label,
      models: [],
      expiresAt: null,
      checkedAt: NOW,
      error: null,
      ...(catalog === undefined ? {} : { catalog }),
    },
    ...over,
  };
}

function setup(keys: AiKey[], override: ModelPolicy | null = null) {
  const data: PoliciesResponse = {
    items: [
      {
        taskKey: 'comms.classify',
        description: 'Classify a message',
        defaultPolicy: DEFAULT,
        override,
      },
    ],
    budget: { perTaskDailyUsd: 5 },
  };
  const api = mockApi({
    'GET /ai/policies': () => data,
    'GET /ai/keys': () => ({ items: keys }),
    'PUT /ai/policies/comms.classify': (call: { body: unknown }) => ({
      ...data.items[0],
      override: call.body,
    }),
    'POST /ai/keys/new/validate': () => keys[0]!.validation,
  });
  renderWithProviders(<PolicyEditor />);
  return api;
}

async function open(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('button', { name: 'Edit model for comms.classify' }));
}
const modelMenu = () => screen.getByRole('combobox', { name: 'Model' });
const options = () =>
  within(modelMenu())
    .getAllByRole('option')
    .map((o) => o.textContent);

describe('the Model menu', () => {
  it('lists the models on the key in use, the default marked, and sends none to a provider', async () => {
    const user = userEvent.setup();
    const { calls } = setup([
      key('old', 'anthropic', { inUse: false, createdAt: NOW - 5000 }, [listed(['claude-old'])]),
      key('new', 'anthropic', {}, [listed(['claude-haiku-5-5', 'claude-sonnet-5-5'])]),
    ]);
    await open(user);
    await waitFor(() =>
      expect(options()).toEqual(['claude-haiku-5-5 (default)', 'claude-sonnet-5-5']),
    );
    await user.selectOptions(modelMenu(), 'claude-sonnet-5-5');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PUT')).toBe(true));
    expect(calls.find((c) => c.method === 'PUT')?.body).toMatchObject({
      model: 'claude-sonnet-5-5',
    });
    // Only Opportun's own API, and only these: a provider is never asked, nor a key checked.
    expect([...new Set(calls.map((c) => `${c.method} ${c.path}`))].sort()).toEqual([
      'GET /ai/keys',
      'GET /ai/policies',
      'PUT /ai/policies/comms.classify',
    ]);
  });

  it('keeps a saved model the key does not list, marked, and saves it unchanged', async () => {
    const user = userEvent.setup();
    const { calls } = setup([key('new', 'anthropic', {}, [listed(['claude-haiku-5-5'])])], {
      ...DEFAULT,
      model: 'claude-retired',
    });
    await open(user);
    await waitFor(() =>
      expect(options()).toEqual([
        'claude-retired (not available on the key in use)',
        'claude-haiku-5-5 (default)',
      ]),
    );
    expect(modelMenu()).toHaveValue('claude-retired');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PUT')).toBe(true));
    expect(calls.find((c) => c.method === 'PUT')?.body).toMatchObject({ model: 'claude-retired' });
  });

  it('another provider: its own models, and a model of the old one is cleared', async () => {
    const user = userEvent.setup();
    setup([
      key('a', 'anthropic', {}, [listed(['claude-haiku-5-5'])]),
      key('o', 'openai', {}, [listed(['gpt-a', 'gpt-b'])]),
    ]);
    await open(user);
    await user.selectOptions(screen.getByLabelText('Provider'), 'openai');
    expect(modelMenu()).toHaveValue('');
    expect(options()).toEqual(['Choose a model', 'gpt-a', 'gpt-b']);
    // Back again: the task's own model again.
    await user.selectOptions(screen.getByLabelText('Provider'), 'anthropic');
    expect(modelMenu()).toHaveValue('claude-haiku-5-5');
  });

  // The menu shows what the form will save, whichever option is first (tl on #1094).
  it('switching away and back shows the task’s own model, not the first one listed', async () => {
    const user = userEvent.setup();
    setup([
      key('a', 'anthropic', {}, [listed(['claude-sonnet-5-5', 'claude-haiku-5-5'])]),
      key('o', 'openai', {}, [listed(['gpt-a', 'gpt-b'])]),
    ]);
    await open(user);
    await waitFor(() => expect(modelMenu()).toHaveValue('claude-haiku-5-5'));
    await user.selectOptions(screen.getByLabelText('Provider'), 'openai');
    await user.selectOptions(screen.getByLabelText('Provider'), 'anthropic');
    expect(modelMenu()).toHaveValue('claude-haiku-5-5');
    expect(
      (within(modelMenu()).getByRole('option', { selected: true }) as HTMLOptionElement).value,
    ).toBe('claude-haiku-5-5');
  });

  it('the keys arriving under an open form keep the task’s own model shown', async () => {
    const user = userEvent.setup();
    let arrive: (v: unknown) => void = () => undefined;
    const later = new Promise((r) => (arrive = r));
    const data: PoliciesResponse = {
      items: [
        {
          taskKey: 'comms.classify',
          description: 'Classify',
          defaultPolicy: DEFAULT,
          override: null,
        },
      ],
      budget: { perTaskDailyUsd: 5 },
    };
    mockApi({
      'GET /ai/policies': () => data,
      'GET /ai/keys': async () => {
        await later;
        return {
          items: [key('a', 'anthropic', {}, [listed(['claude-sonnet-5-5', 'claude-haiku-5-5'])])],
        };
      },
    });
    renderWithProviders(<PolicyEditor />);
    await open(user);
    expect(modelMenu()).toHaveValue('claude-haiku-5-5');
    arrive(null);
    await waitFor(() =>
      expect(options()).toEqual(['claude-sonnet-5-5', 'claude-haiku-5-5 (default)']),
    );
    expect(
      (within(modelMenu()).getByRole('option', { selected: true }) as HTMLOptionElement).value,
    ).toBe('claude-haiku-5-5');
  });

  it('a provider with no key lists nothing and says why, with the way to Provider keys', async () => {
    const user = userEvent.setup();
    setup([key('a', 'anthropic', {}, [listed(['claude-haiku-5-5'])])]);
    await open(user);
    await user.selectOptions(screen.getByLabelText('Provider'), 'openai');
    expect(options()).toEqual(['Choose a model']);
    expect(screen.getByText(/No OpenAI key/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Provider keys' })).toHaveAttribute(
      'href',
      '#provider-keys',
    );
  });

  it('a key that failed its check lists nothing and says so', async () => {
    const user = userEvent.setup();
    const failed = key('a', 'anthropic', {}, [
      { endpoint: null, status: 'failed', ids: [], total: 0, detail: 'HTTP 401: bad key' },
    ]);
    setup([{ ...failed, validation: { ...failed.validation!, ok: false, error: 'HTTP 401' } }]);
    await open(user);
    await waitFor(() =>
      expect(screen.getByText(/The Anthropic key in use failed its check/)).toBeInTheDocument(),
    );
    expect(options()).toEqual(['claude-haiku-5-5 (default, not available on the key in use)']);
  });

  it('a list older than the key, or none stored, offers Validate', async () => {
    const user = userEvent.setup();
    const { calls } = setup([
      key('new', 'anthropic', { createdAt: NOW + 5000 }, [listed(['claude-haiku-5-5'])]),
    ]);
    await open(user);
    await user.click(await screen.findByRole('button', { name: 'Validate the Anthropic key' }));
    await waitFor(() =>
      expect(calls.some((c) => c.method === 'POST' && c.path === '/ai/keys/new/validate')).toBe(
        true,
      ),
    );
  });

  it('a check from before the list offers Validate too', async () => {
    const user = userEvent.setup();
    setup([key('new', 'anthropic')]);
    await open(user);
    expect(
      await screen.findByRole('button', { name: 'Validate the Anthropic key' }),
    ).toBeInTheDocument();
  });
});

describe('an OpenAI-compatible endpoint', () => {
  const compatible: ModelPolicy = {
    provider: 'openai_compatible',
    model: 'llama-4',
    maxOutputTokens: 1000,
    baseUrl: 'https://llm.example.com/v1/',
  };

  it('with a list: a menu of that endpoint’s models, its address as written or normalised', async () => {
    const user = userEvent.setup();
    setup(
      [
        key('c', 'openai_compatible', {}, [
          listed(['llama-4', 'qwen-9'], 'https://llm.example.com/v1'),
          listed(['other-x'], 'https://other.example.com/v1'),
        ]),
      ],
      compatible,
    );
    await open(user);
    await waitFor(() => expect(options()).toEqual(['llama-4', 'qwen-9']));
  });

  it('with no list: the name entered by hand, said to be unchecked', async () => {
    const user = userEvent.setup();
    const { calls } = setup(
      [
        key('c', 'openai_compatible', {}, [
          {
            endpoint: 'https://llm.example.com/v1',
            status: 'no_list',
            ids: [],
            total: 0,
            detail: null,
          },
        ]),
      ],
      compatible,
    );
    await open(user);
    const field = await screen.findByRole('textbox', { name: 'Model' });
    expect(screen.getByText(/could not be checked/)).toBeInTheDocument();
    await user.clear(field);
    await user.type(field, 'my-own-model');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PUT')).toBe(true));
    expect(calls.find((c) => c.method === 'PUT')?.body).toMatchObject({ model: 'my-own-model' });
  });

  it('an endpoint the key was not checked at: by hand too', async () => {
    const user = userEvent.setup();
    setup([key('c', 'openai_compatible', {}, [])], compatible);
    await open(user);
    expect(await screen.findByRole('textbox', { name: 'Model' })).toHaveValue('llama-4');
    expect(screen.getByText(/could not be checked/)).toBeInTheDocument();
  });
});
