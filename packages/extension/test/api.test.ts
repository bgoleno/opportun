import { describe, expect, it, vi } from 'vitest';
import { CONNECTION_TEST_PAYLOAD, postCapture, testConnection, type FetchLike } from '../src/api';
import type { Settings } from '../src/settings';

const TOKEN = `odt_${'B'.repeat(43)}`;
const SETTINGS: Settings = { serverUrl: 'https://opportun.example.com', token: TOKEN };
const PAYLOAD = {
  url: 'https://www.linkedin.com/in/dana-testworth-0a1b2c/',
  title: 'Dana Testworth | LinkedIn',
  text: 'Dana Testworth\nVP of Platform Engineering at Initech',
};

function respond(status: number, body: unknown, headers: Record<string, string> = {}) {
  return vi.fn<FetchLike>(async () => ({
    status,
    headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
    json: async () => {
      if (body === undefined) throw new SyntaxError('no body');
      return body;
    },
  }));
}

describe('postCapture request', () => {
  it('POSTs the payload as JSON with the bearer token, no cookies, no redirects', async () => {
    const fetch = respond(201, { kind: 'profile', contactId: 'c1', created: true, refined: false });
    await postCapture(fetch, SETTINGS, PAYLOAD);
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe('https://opportun.example.com/api/v1/connector/capture');
    expect(init).toMatchObject({
      method: 'POST',
      credentials: 'omit',
      redirect: 'error',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    });
    expect(JSON.parse(init.body)).toEqual(PAYLOAD);
  });
});

// A popup the user closes ends its requests (qa on
// https://github.com/bgoleno/opportun/issues/967): kept alive, one already started is finished.
describe('postCapture outlives the popup', () => {
  const answer = { kind: 'job', resultId: 'r1', duplicate: false, refined: false };
  const sent = async (text: string) => {
    const fetch = respond(201, answer);
    await postCapture(fetch, SETTINGS, { ...PAYLOAD, text });
    return fetch.mock.calls[0]![1];
  };
  const bytes = (s: string) => new TextEncoder().encode(s).length;

  it('kept alive up to 60,000 bytes of body, and not over it', async () => {
    const room = 60_000 - bytes(JSON.stringify({ ...PAYLOAD, text: '' }));
    const most = await sent('a'.repeat(room));
    expect(bytes(most.body)).toBe(60_000);
    expect(most.keepalive).toBe(true);
    const over = await sent('a'.repeat(room + 1));
    expect(bytes(over.body)).toBe(60_001);
    // Not false: as it always went.
    expect(over).not.toHaveProperty('keepalive');
  });

  it('bytes, not characters', async () => {
    const wide = await sent('é'.repeat(30_000));
    expect(wide.body.length).toBeLessThan(60_000);
    expect(wide).not.toHaveProperty('keepalive');
  });

  it('not the connection test, which saves nothing', async () => {
    const fetch = respond(422, { error: { code: 'unrecognized_page' } });
    await testConnection(fetch, SETTINGS);
    expect(fetch.mock.calls[0]![1]).not.toHaveProperty('keepalive');
  });
});

describe('postCapture outcomes', () => {
  it('a created or updated profile', async () => {
    expect(
      await postCapture(
        respond(201, { kind: 'profile', contactId: 'c1', created: true, refined: true }),
        SETTINGS,
        PAYLOAD,
      ),
    ).toEqual({ kind: 'profile', contactId: 'c1', created: true, refined: true });
    expect(
      await postCapture(
        respond(200, { kind: 'profile', contactId: 'c1', created: false, refined: false }),
        SETTINGS,
        PAYLOAD,
      ),
    ).toEqual({ kind: 'profile', contactId: 'c1', created: false, refined: false });
  });

  it('a new lead and a duplicate', async () => {
    expect(
      await postCapture(
        respond(201, { kind: 'job', resultId: 'r1', duplicate: false, refined: false }),
        SETTINGS,
        PAYLOAD,
      ),
    ).toEqual({ kind: 'job', resultId: 'r1', duplicate: false, refined: false });
    expect(
      await postCapture(
        respond(200, { kind: 'job', resultId: null, duplicate: true, refined: false }),
        SETTINGS,
        PAYLOAD,
      ),
    ).toEqual({ kind: 'job', resultId: null, duplicate: true, refined: false });
  });

  it('carries the opportunity a current server reports, and tolerates an older one', async () => {
    // Final review, Important 2 and Minor 14. The response contract is frozen: the four
    // original fields keep their meaning, and the two added ones are optional in both
    // directions.
    expect(
      await postCapture(
        respond(201, {
          kind: 'job',
          resultId: 'r1',
          duplicate: false,
          refined: false,
          opportunityId: 'o1',
          stage: 'interested',
        }),
        SETTINGS,
        PAYLOAD,
      ),
    ).toEqual({
      kind: 'job',
      resultId: 'r1',
      duplicate: false,
      refined: false,
      opportunityId: 'o1',
      stage: 'interested',
    });
    expect(
      await postCapture(
        respond(201, { kind: 'job', resultId: 'r1', duplicate: false, refined: false, extra: 1 }),
        SETTINGS,
        PAYLOAD,
      ),
    ).toMatchObject({ kind: 'job', resultId: 'r1' });
  });

  it('carries what a current server says of the opportunity, and nothing it does not know (#967)', async () => {
    const job = { kind: 'job', resultId: 'r1', duplicate: false, refined: false };
    const read = (over: object) =>
      postCapture(respond(200, { ...job, ...over }), SETTINGS, PAYLOAD);
    const said = { created: false, currentStage: 'applied', description: 'kept', linked: 2 };
    expect(await read(said)).toEqual({ ...job, ...said });
    expect(await read({ created: true, currentStage: 'interested', description: 'added' })).toEqual(
      {
        ...job,
        created: true,
        currentStage: 'interested',
        description: 'added',
      },
    );
    expect(await read({ created: 'yes', currentStage: 3, description: 'lost', linked: 0 })).toEqual(
      job,
    );
    expect(await read({ linked: 1.5 })).toEqual(job);
    expect(await read({ linked: '2' })).toEqual(job);
  });

  it('carries filled only when the server says false (#914)', async () => {
    const job = {
      kind: 'job',
      resultId: 'r1',
      duplicate: false,
      refined: false,
      opportunityId: 'o1',
      stage: null,
    };
    const read = (body: Record<string, unknown>) =>
      postCapture(respond(200, { ...job, ...body }), SETTINGS, PAYLOAD);
    expect(await read({ filled: false })).toEqual({ ...job, filled: false });
    for (const other of [{}, { filled: true }, { filled: 'no' }]) {
      expect(await read(other)).toEqual(job);
    }
  });

  it('carries anotherPosting only when the server says true (#1037)', async () => {
    const job = {
      kind: 'job',
      resultId: 'r1',
      duplicate: false,
      refined: false,
      opportunityId: 'o1',
      stage: null,
    };
    const read = (body: Record<string, unknown>) =>
      postCapture(respond(200, { ...job, ...body }), SETTINGS, PAYLOAD);
    expect(await read({ anotherPosting: true })).toEqual({ ...job, anotherPosting: true });
    for (const other of [{}, { anotherPosting: false }, { anotherPosting: 'yes' }]) {
      expect(await read(other)).toEqual(job);
    }
  });

  it('a refusal carries the server’s reason', async () => {
    const fetch = respond(422, {
      error: { code: 'unrecognized_page', reason: 'unsupported_path' },
    });
    expect(await postCapture(fetch, SETTINGS, PAYLOAD)).toEqual({
      kind: 'refused',
      reason: 'unsupported_path',
    });
  });

  it('401, 403, 413 and 429', async () => {
    expect(
      await postCapture(respond(401, { error: { code: 'unauthorized' } }), SETTINGS, PAYLOAD),
    ).toEqual({ kind: 'unauthorized' });
    expect(
      await postCapture(respond(403, { error: { code: 'forbidden' } }), SETTINGS, PAYLOAD),
    ).toEqual({ kind: 'forbidden' });
    expect(await postCapture(respond(413, undefined), SETTINGS, PAYLOAD)).toEqual({
      kind: 'too_large',
    });
    expect(
      await postCapture(
        respond(429, { error: { code: 'rate_limited' } }, { 'retry-after': '120' }),
        SETTINGS,
        PAYLOAD,
      ),
    ).toEqual({ kind: 'rate_limited', retryAfterSec: 120 });
    expect(await postCapture(respond(429, undefined), SETTINGS, PAYLOAD)).toEqual({
      kind: 'rate_limited',
      retryAfterSec: null,
    });
  });

  it("a 429 says which limit it hit: the account's or the token's (#272)", async () => {
    const limited = (error: Record<string, unknown>) =>
      postCapture(respond(429, { error }, { 'retry-after': '15' }), SETTINGS, PAYLOAD);
    expect(
      await limited({ code: 'rate_limited', reason: 'per_user', max: 60, windowMinutes: 15 }),
    ).toEqual({
      kind: 'rate_limited',
      retryAfterSec: 15,
      limit: { per: 'user', max: 60, windowMinutes: 15 },
    });
    expect(
      await limited({ code: 'rate_limited', reason: 'per_token', max: 30, windowMinutes: 15 }),
    ).toEqual({
      kind: 'rate_limited',
      retryAfterSec: 15,
      limit: { per: 'token', max: 30, windowMinutes: 15 },
    });
    // A reason it does not know, or sizes that are not plain counts, are left out: the popup
    // then says what it said before the server named its limits.
    for (const error of [
      { code: 'rate_limited', reason: 'per_ip', max: 60, windowMinutes: 15 },
      { code: 'rate_limited', reason: 'per_user', max: '60', windowMinutes: 15 },
      { code: 'rate_limited', reason: 'per_user', max: 60, windowMinutes: 0 },
      { code: 'rate_limited', reason: 'per_user', max: 1.5, windowMinutes: 15 },
    ]) {
      expect(await limited(error)).toEqual({ kind: 'rate_limited', retryAfterSec: 15 });
    }
  });

  it('a 503 capture_busy is the moment, not a server fault (#309); any other 503 is', async () => {
    expect(
      await postCapture(
        respond(503, { error: { code: 'capture_busy' } }, { 'retry-after': '5' }),
        SETTINGS,
        PAYLOAD,
      ),
    ).toEqual({ kind: 'busy', retryAfterSec: 5 });
    expect(
      await postCapture(respond(503, { error: { code: 'capture_busy' } }), SETTINGS, PAYLOAD),
    ).toEqual({ kind: 'busy', retryAfterSec: null });
    expect(
      await postCapture(respond(503, { error: { code: 'ai_unavailable' } }), SETTINGS, PAYLOAD),
    ).toEqual({ kind: 'server_error', status: 503 });
  });

  it('other 4xx keep their error code; 5xx and odd bodies are server errors', async () => {
    expect(
      await postCapture(respond(422, { error: { code: 'invalid_posting' } }), SETTINGS, PAYLOAD),
    ).toEqual({ kind: 'invalid', status: 422, code: 'invalid_posting' });
    expect(
      await postCapture(respond(400, { error: { code: 'validation' } }), SETTINGS, PAYLOAD),
    ).toEqual({ kind: 'invalid', status: 400, code: 'validation' });
    expect(await postCapture(respond(404, '<html>'), SETTINGS, PAYLOAD)).toEqual({
      kind: 'invalid',
      status: 404,
      code: 'unknown',
    });
    expect(await postCapture(respond(500, undefined), SETTINGS, PAYLOAD)).toEqual({
      kind: 'server_error',
      status: 500,
    });
    expect(await postCapture(respond(200, { kind: 'banana' }), SETTINGS, PAYLOAD)).toEqual({
      kind: 'server_error',
      status: 200,
    });
  });

  it('a network failure (offline, TLS, redirect refused) is reported as unreachable', async () => {
    const fetch = vi.fn<FetchLike>(async () => {
      throw new TypeError('Failed to fetch');
    });
    expect(await postCapture(fetch, SETTINGS, PAYLOAD)).toEqual({ kind: 'network' });
  });
});

describe('testConnection', () => {
  it('sends a deliberately unrecognizable page', async () => {
    const fetch = respond(422, {
      error: { code: 'unrecognized_page', reason: 'unsupported_path' },
    });
    await testConnection(fetch, SETTINGS);
    expect(JSON.parse(fetch.mock.calls[0]![1].body)).toEqual(CONNECTION_TEST_PAYLOAD);
    expect(new URL(CONNECTION_TEST_PAYLOAD.url).protocol).toBe('https:');
  });

  it('treats the expected 422 refusal as connected with a valid token', async () => {
    const fetch = respond(422, {
      error: { code: 'unrecognized_page', reason: 'unsupported_path' },
    });
    expect(await testConnection(fetch, SETTINGS)).toEqual({ kind: 'connected' });
  });

  it('reports token and reachability problems as such', async () => {
    expect(
      await testConnection(respond(401, { error: { code: 'unauthorized' } }), SETTINGS),
    ).toEqual({ kind: 'unauthorized' });
    expect(await testConnection(respond(403, { error: { code: 'forbidden' } }), SETTINGS)).toEqual({
      kind: 'forbidden',
    });
    expect(await testConnection(respond(429, undefined), SETTINGS)).toEqual({
      kind: 'rate_limited',
      retryAfterSec: null,
    });
  });

  it('anything accepted is unexpected (it should never create data)', async () => {
    expect(
      await testConnection(
        respond(201, { kind: 'profile', contactId: 'c1', created: true, refined: false }),
        SETTINGS,
      ),
    ).toEqual({ kind: 'server_error', status: 201 });
  });
});

// A capture whose opportunity was deleted, or merged into another, while it was saved
// (https://github.com/bgoleno/opportun/issues/1029). Each pairing of server and extension: this
// build reads the new server's 404 opportunity_deleted as such, and an older server's 404 as
// before. (An older extension reads the new code as any other 4xx: see render.test.ts.)
describe('a 404 for an opportunity gone meanwhile (#1029)', () => {
  it('new server: opportunity_deleted, deleted or merged with nothing more known', async () => {
    expect(
      await postCapture(
        respond(404, { error: { code: 'opportunity_deleted' } }),
        SETTINGS,
        PAYLOAD,
      ),
    ).toEqual({ kind: 'opportunity_gone' });
  });

  it('new server: merged into one it names', async () => {
    const body = {
      error: {
        code: 'opportunity_deleted',
        mergedIntoId: 'k1',
        mergedIntoCompany: 'Globex',
        mergedIntoTitle: 'Platform Engineer',
      },
    };
    expect(await postCapture(respond(404, body), SETTINGS, PAYLOAD)).toEqual({
      kind: 'opportunity_gone',
      mergedInto: { company: 'Globex', title: 'Platform Engineer' },
    });
  });

  it('new server: a kept one named in any other shape is not named', async () => {
    for (const extra of [
      { mergedIntoCompany: 'Globex' },
      { mergedIntoCompany: 7, mergedIntoTitle: 'Platform Engineer' },
      { mergedIntoCompany: '', mergedIntoTitle: '' },
    ]) {
      expect(
        await postCapture(
          respond(404, { error: { code: 'opportunity_deleted', ...extra } }),
          SETTINGS,
          PAYLOAD,
        ),
      ).toEqual({ kind: 'opportunity_gone' });
    }
  });

  it('older server: its 404 not_found is as before', async () => {
    expect(
      await postCapture(respond(404, { error: { code: 'not_found' } }), SETTINGS, PAYLOAD),
    ).toEqual({ kind: 'invalid', status: 404, code: 'not_found' });
  });

  it('the code on any status but 404 is as before', async () => {
    expect(
      await postCapture(
        respond(409, { error: { code: 'opportunity_deleted' } }),
        SETTINGS,
        PAYLOAD,
      ),
    ).toEqual({ kind: 'invalid', status: 409, code: 'opportunity_deleted' });
  });
});
