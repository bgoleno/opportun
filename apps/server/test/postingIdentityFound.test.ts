// A posting identity found for an opportunity that had none (https://github.com/bgoleno/opportun/issues/1067,
// #1104). Both writers that only ever fill an empty identity, the Find posting path's recordAtsJobRef and the
// Greenhouse check's setCheckedPostingRef:
// - mark the live draft where the identity found names another job than the one it was started for (a merge
//   can move a draft onto an opportunity whose link named its job only by `gh_jid`, with no board), the
//   attempt's lock first; one that names the same job marks nothing;
// - take the user's lock, as an attach's write does since #1101, so a company save made meanwhile is seen.
// Every host is synthetic; nothing is fetched.
import { newId, type AtsJobRef } from '@opportun/core';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { describe, expect, it } from 'vitest';
import { applicationSubmissions, auditLog, opportunities, resumes } from '../src/db/schema';
import { setCheckedPostingRef } from '../src/lib/greenhouseEmbed';
import type { UserCtx } from '../src/repos/base';
import { createCompany } from '../src/repos/companies';
import { createOpportunity, getOpportunity, recordAtsJobRef } from '../src/repos/opportunities';
import { insertResume } from '../src/repos/resumes';
import { useApi } from './api';
import { sqliteOnly, testDialect } from './db';
import type { TestClient } from './isolation';
import { heldApart } from './race';

const boot = useApi();
const ON = { submissions: true };
const ctxOf = (c: TestClient): UserCtx => ({ userId: c.userId, isAdmin: false });

const JID = '1000001';
const BOARD_URL = `https://boards.greenhouse.io/examplecorp/jobs/${JID}`;
/** The company's own careers page: it names the job by `gh_jid` alone, and no board. */
const CAREERS = `https://www.examplecorp.example/careers/apply?gh_jid=${JID}`;
const PINNED: AtsJobRef = {
  kind: 'ats_greenhouse',
  org: 'examplecorp',
  externalId: JID,
  url: BOARD_URL,
};
/** The identity a check proves for the careers link: the board that holds the job. */
const found = (board: string): AtsJobRef => ({
  kind: 'ats_greenhouse',
  org: board,
  externalId: JID,
  url: `https://boards.greenhouse.io/${board}/jobs/${JID}`,
  verifiedVia: 'gh_jid',
  verifiedAt: 1_700_000_000_000,
});

const api = (
  c: TestClient,
  method: 'POST' | 'PATCH',
  url: string,
  payload: Record<string, unknown>,
) => c.request({ method, url: `/api/v1${url}`, payload });

/** A draft started at PINNED on its own opportunity, its snapshot settled. */
async function draftAt(app: FastifyInstance, c: TestClient) {
  const opp = await createOpportunity(app.db, ctxOf(c), {
    companyName: 'Example Corp',
    title: `Senior Example Engineer ${newId()}`,
    sourceKind: 'manual',
  });
  await app.db
    .update(opportunities)
    .set({
      stage: 'interested',
      atsJobRef: PINNED,
      postingUrl: BOARD_URL,
      postingState: 'confirmed',
    })
    .where(eq(opportunities.id, opp.id))
    .run();
  const r = await insertResume(app.db, ctxOf(c), {
    kind: 'base',
    title: 'Example Resume',
    store: 'local_file',
    docRef: `resumes/${newId()}.txt`,
    opportunityId: null,
    parentResumeId: null,
  });
  await app.db.update(resumes).set({ status: 'final' }).where(eq(resumes.id, r.id)).run();
  const created = await api(c, 'POST', `/opportunities/${opp.id}/submissions`, {
    idempotencyKey: crypto.randomUUID(),
    resumeId: r.id,
  });
  expect(created.statusCode, created.body).toBe(201);
  await app.jobs.drain();
  return { oppId: opp.id, id: (created.json() as { id: string }).id };
}

/** The kept one: the careers link, no identity yet (the merge reads the same job there, by `gh_jid`). */
async function keptAtCareers(app: FastifyInstance, c: TestClient): Promise<string> {
  const { id } = await createOpportunity(app.db, ctxOf(c), {
    companyName: 'Example Corp',
    title: `Senior Example Engineer ${newId()}`,
    sourceKind: 'manual',
  });
  await app.db
    .update(opportunities)
    .set({ postingUrl: CAREERS, atsJobRef: null, postingState: null })
    .where(eq(opportunities.id, id))
    .run();
  return id;
}

const merge = async (c: TestClient, keepId: string, otherId: string) => {
  const res = await api(c, 'POST', `/opportunities/${keepId}/merge`, { otherId });
  expect(res.statusCode, res.body).toBe(200);
};

/** The two writers, each as its caller calls it. Each answers whether it wrote. */
const WRITERS = {
  recordAtsJobRef: async (app: FastifyInstance, c: TestClient, id: string, ref: AtsJobRef) =>
    (await recordAtsJobRef(app.db, ctxOf(c), await getOpportunity(app.db, ctxOf(c), id), ref)) !==
    null,
  setCheckedPostingRef: async (app: FastifyInstance, c: TestClient, id: string, ref: AtsJobRef) => {
    const opp = await getOpportunity(app.db, ctxOf(c), id);
    return await setCheckedPostingRef(app.db, ctxOf(c), id, CAREERS, ref, opp.companyId);
  },
};
const writers = Object.entries(WRITERS);

const marks = async (app: FastifyInstance) =>
  (
    await app.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.event, 'submission.posting_changed'))
      .all()
  ).map((r) => r.detail);
const draftRow = async (app: FastifyInstance, id: string) =>
  (await app.db
    .select()
    .from(applicationSubmissions)
    .where(eq(applicationSubmissions.id, id))
    .get())!;

describe(`an identity found after a merge moved a draft there (#1067, ${testDialect})`, () => {
  it.each(writers)('%s: another board holds the job: the draft is marked', async (_n, write) => {
    const { app, a } = await boot(ON);
    const d = await draftAt(app, a);
    const keepId = await keptAtCareers(app, a);
    await merge(a, keepId, d.oppId);
    // The merge read the same job by `gh_jid` with no board: no mark.
    expect(await marks(app)).toEqual([]);
    expect(await write(app, a, keepId, found('othercorp'))).toBe(true);
    expect(await marks(app)).toEqual([
      { submissionId: d.id, opportunityId: keepId, from: 'draft' },
    ]);
    const row = await draftRow(app, d.id);
    expect(row.postingChangedAt).not.toBeNull();
    expect(row).toMatchObject({ status: 'draft', destinationUrl: BOARD_URL, atsExternalId: JID });
  });

  it.each(writers)('%s: the board it was started for: nothing is marked', async (_n, write) => {
    const { app, a } = await boot(ON);
    const d = await draftAt(app, a);
    const keepId = await keptAtCareers(app, a);
    await merge(a, keepId, d.oppId);
    expect(await write(app, a, keepId, found('examplecorp'))).toBe(true);
    expect(await marks(app)).toEqual([]);
    expect((await draftRow(app, d.id)).postingChangedAt).toBeNull();
  });

  it.each(writers)('%s: no draft: the identity is written, and nothing else', async (_n, write) => {
    const { app, a } = await boot(ON);
    const keepId = await keptAtCareers(app, a);
    expect(await write(app, a, keepId, found('othercorp'))).toBe(true);
    expect((await getOpportunity(app.db, ctxOf(a), keepId)).atsJobRef).toMatchObject({
      org: 'othercorp',
    });
    expect(await marks(app)).toEqual([]);
  });

  it.each(writers)(
    '%s: an identity there already: nothing is written or marked',
    async (_n, write) => {
      const { app, a } = await boot(ON);
      const d = await draftAt(app, a);
      const keepId = await keptAtCareers(app, a);
      await merge(a, keepId, d.oppId);
      await app.db
        .update(opportunities)
        .set({ atsJobRef: found('examplecorp') })
        .where(eq(opportunities.id, keepId))
        .run();
      expect(await write(app, a, keepId, found('othercorp'))).toBe(false);
      expect(await marks(app)).toEqual([]);
    },
  );
});

// The merge and the write in each order, on Postgres, where they can overlap: either way the draft ends
// marked once, by whichever of the two learns that the job is another.
describe.runIf(!sqliteOnly)('a merge beside the write, each order (#1067)', () => {
  it.each(writers)('%s first, the merge waiting: the merge marks it', async (_n, write) => {
    const { app, a } = await boot(ON);
    const d = await draftAt(app, a);
    const keepId = await keptAtCareers(app, a);
    const [wrote] = await heldApart(
      app,
      'opportunities.foundRef.locked',
      () => write(app, a, keepId, found('othercorp')),
      () => merge(a, keepId, d.oppId),
    );
    expect(wrote).toBe(true);
    expect(await marks(app)).toEqual([
      { submissionId: d.id, opportunityId: keepId, from: 'draft' },
    ]);
  });

  it.each(writers)('the merge first, %s waiting: the write marks it', async (_n, write) => {
    const { app, a } = await boot(ON);
    const d = await draftAt(app, a);
    const keepId = await keptAtCareers(app, a);
    const [, wrote] = await heldApart(
      app,
      'opportunities.merge.moved',
      () => merge(a, keepId, d.oppId),
      () => write(app, a, keepId, found('othercorp')),
    );
    expect(wrote).toBe(true);
    expect(await marks(app)).toEqual([
      { submissionId: d.id, opportunityId: keepId, from: 'draft' },
    ]);
  });
});

// https://github.com/bgoleno/opportun/issues/1104: the check's write waits for a company save that has read
// the row, so the identity it proved for one company never lands on the other's.
describe.runIf(!sqliteOnly)('a company save beside the check’s write (#1104)', () => {
  it('the save first: the identity of the old company is not kept under the new one', async () => {
    const { app, a } = await boot();
    const ctx = ctxOf(a);
    for (const [name, board] of [
      ['Example Corp', 'examplecorp'],
      ['Beta', 'beta'],
    ] as const) {
      await createCompany(app.db, ctx, {
        name,
        atsKind: 'ats_greenhouse',
        atsRef: board,
        atsVerifiedAt: Date.now(),
      });
    }
    const keepId = await keptAtCareers(app, a);
    const acme = await getOpportunity(app.db, ctx, keepId);
    await heldApart(
      app,
      'opportunities.update.locked',
      async () => {
        const res = await api(a, 'PATCH', `/opportunities/${keepId}`, { companyName: 'Beta' });
        expect(res.statusCode, res.body).toBe(200);
      },
      () =>
        setCheckedPostingRef(app.db, ctx, keepId, CAREERS, found('examplecorp'), acme.companyId),
    );
    const now = await getOpportunity(app.db, ctx, keepId);
    expect(now.companyName).toBe('Beta');
    expect(now.atsJobRef?.org ?? null).not.toBe('examplecorp');
  });
});
