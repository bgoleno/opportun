// A capture whose opportunity is deleted, or merged into another, after the capture's first
// transaction says so: 404 opportunity_deleted, naming the kept one where a merge says which it was
// (https://github.com/bgoleno/opportun/issues/1029, from #934). Every other 404 is as it was. Each
// order is forced: the capture is parked at a point after its first transaction, and the delete or
// the merge runs there.
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { goneOrAsIs } from '../src/lib/captureResolve';
import { HttpError, notFound } from '../src/lib/errors';
import { setRaceHook } from '../src/lib/racePoints';
import { createActivity } from '../src/repos/activities';
import { useApi } from './api';
import { testDialect } from './db';
import { JOB } from './fixtures/capture/pages';
import type { TestClient } from './isolation';

const PASSWORD = 'correct horse battery';
const boot = useApi();
afterEach(() => setRaceHook(undefined));

async function token(c: TestClient): Promise<string> {
  const res = await c.request({
    method: 'POST',
    url: '/api/v1/device-tokens',
    payload: { name: 'Browser extension', scopes: ['capture:push'], password: PASSWORD },
  });
  expect(res.statusCode, res.body).toBe(201);
  return (res.json() as { token: string }).token;
}

const push = (app: FastifyInstance, bearer: string, page = JOB) =>
  app.inject({
    method: 'POST',
    url: '/api/v1/connector/capture',
    headers: { authorization: `Bearer ${bearer}` },
    payload: page,
  });

/** Runs `act` the first time the capture reaches `point`. */
function at(point: string, act: () => Promise<void>): void {
  let done = false;
  setRaceHook(async (reached) => {
    if (reached !== point || done) return;
    done = true;
    await act();
  });
}

const remove = async (a: TestClient, id: string) => {
  const res = await a.request({ method: 'DELETE', url: `/api/v1/opportunities/${id}` });
  expect(res.statusCode, res.body).toBe(204);
};

async function tracked(a: TestClient, title: string): Promise<string> {
  const res = await a.request({
    method: 'POST',
    url: '/api/v1/opportunities',
    payload: { companyName: 'Globex', title, sourceKind: 'manual' },
  });
  expect(res.statusCode, res.body).toBe(201);
  return (res.json() as { id: string }).id;
}

const merge = async (a: TestClient, keepId: string, otherId: string) => {
  const res = await a.request({
    method: 'POST',
    url: `/api/v1/opportunities/${keepId}/merge`,
    payload: { otherId },
  });
  expect(res.statusCode, res.body).toBe(200);
};

/** The opportunity a first capture of JOB made. */
async function captured(app: FastifyInstance, bearer: string): Promise<string> {
  const res = await push(app, bearer);
  expect(res.statusCode, res.body).toBe(201);
  return (res.json() as { opportunityId: string }).opportunityId;
}

const POINTS = ['captureResolve.settled', 'captureResolve.recorded', 'captureResolve.saved'];

describe(`a capture of an opportunity deleted after its first transaction (${testDialect})`, () => {
  it.each(POINTS)('one it matched, deleted at %s: 404 opportunity_deleted', async (point) => {
    const { app, a } = await boot();
    const bearer = await token(a);
    const id = await captured(app, bearer);
    at(point, () => remove(a, id));
    const res = await push(app, bearer);
    expect(res.statusCode, res.body).toBe(404);
    expect(res.json()).toEqual({ error: { code: 'opportunity_deleted' } });
  });

  it.each(POINTS)('one it made, deleted at %s: 404 opportunity_deleted', async (point) => {
    const { app, a } = await boot();
    const bearer = await token(a);
    let made: string | undefined;
    setRaceHook(async (reached) => {
      if (reached !== point || made !== undefined) return;
      const list = await a.request({ method: 'GET', url: '/api/v1/opportunities' });
      made = (list.json() as { items: { id: string }[] }).items[0]!.id;
      await remove(a, made);
    });
    const res = await push(app, bearer);
    expect(made).toBeDefined();
    expect(res.statusCode, res.body).toBe(404);
    expect(res.json()).toEqual({ error: { code: 'opportunity_deleted' } });
  });

  it.each(POINTS)(
    'merged into another at %s: 404 opportunity_deleted, naming the kept one',
    async (point) => {
      const { app, a } = await boot();
      const bearer = await token(a);
      const id = await captured(app, bearer);
      const keepId = await tracked(a, 'Platform Engineer');
      at(point, () => merge(a, keepId, id));
      const res = await push(app, bearer);
      expect(res.statusCode, res.body).toBe(404);
      expect(res.json()).toEqual({
        error: {
          code: 'opportunity_deleted',
          mergedIntoId: keepId,
          mergedIntoCompany: 'Globex',
          mergedIntoTitle: 'Platform Engineer',
        },
      });
    },
  );

  // https://github.com/bgoleno/opportun/issues/1095 (qa on #1092): a merge note about another
  // opportunity of the user's is not read as this one's.
  it.each(POINTS)(
    'deleted at %s while the user holds a merge note about another: nothing named',
    async (point) => {
      const { app, a } = await boot();
      const bearer = await token(a);
      const id = await captured(app, bearer);
      const keepId = await tracked(a, 'Platform Engineer');
      await merge(a, keepId, await tracked(a, 'Merged Away'));
      at(point, () => remove(a, id));
      const res = await push(app, bearer);
      expect(res.statusCode, res.body).toBe(404);
      expect(res.json()).toEqual({ error: { code: 'opportunity_deleted' } });
    },
  );

  it('control: nobody deletes it, and the capture is saved', async () => {
    const { app, a } = await boot();
    const bearer = await token(a);
    const id = await captured(app, bearer);
    const res = await push(app, bearer);
    expect(res.statusCode, res.body).toBe(200);
    expect((res.json() as { opportunityId: string }).opportunityId).toBe(id);
  });
});

describe('every other error, and any other 404, is as it was (#1029)', () => {
  it('a 404 not_found whose opportunity is still there', async () => {
    const { app, a } = await boot();
    const id = await tracked(a, 'Still Here');
    const err = notFound();
    expect(await goneOrAsIs(app.db, { userId: a.userId, isAdmin: false }, id, err)).toBe(err);
  });

  it("another user's opportunity of that id is not this user's: still not_found's answer", async () => {
    const { app, a, b } = await boot();
    const id = await tracked(b, 'Theirs');
    const res = await goneOrAsIs(app.db, { userId: a.userId, isAdmin: false }, id, notFound());
    // Gone for this user (it was never theirs), and nothing of the other user's is named.
    expect(res).toMatchObject({ statusCode: 404, code: 'opportunity_deleted', details: undefined });
  });

  it("another user's note naming the id is never read for this user's kept one", async () => {
    const { app, a, b } = await boot();
    const bearer = await token(a);
    const id = await captured(app, bearer);
    const keepId = await tracked(a, 'Platform Engineer');
    // Written first, so a lookup that read every user's notes would meet it before A's merge note.
    const theirs = await tracked(b, 'Theirs');
    await createActivity(app.db, { userId: b.userId, isAdmin: false }, theirs, {
      kind: 'note',
      title: 'Copied text',
      bodyMd: `Merged opportunity ${id} into this one.`,
      occurredAt: Date.now(),
      participants: [],
    });
    await merge(a, keepId, id);
    const res = await goneOrAsIs(app.db, { userId: a.userId, isAdmin: false }, id, notFound());
    expect(res).toMatchObject({ code: 'opportunity_deleted', details: { mergedIntoId: keepId } });
  });

  it.each([
    ['a 404 with another code', new HttpError(404, 'lead_not_found')],
    ['a 409', new HttpError(409, 'conflict')],
    ['an error that is not an HttpError', new Error('boom')],
  ])('%s, its opportunity gone', async (_what, err) => {
    const { app, a } = await boot();
    const id = await tracked(a, 'Gone Soon');
    await remove(a, id);
    expect(await goneOrAsIs(app.db, { userId: a.userId, isAdmin: false }, id, err)).toBe(err);
  });
});
