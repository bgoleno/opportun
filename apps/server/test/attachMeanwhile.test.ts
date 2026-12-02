// What the user saves while an attach reads a page, asks Greenhouse or waits for its write stays theirs
// (https://github.com/bgoleno/opportun/issues/1075): what is empty is judged on the row the write holds, a
// pasted text with no link writes no link, and a paste is refused (409) once the link it was made beside,
// or the company a Greenhouse identity was proven for, is another (tl on #1075).
import { runStructured } from '@opportun/ai';
import { dedupeKey, type NormalizedPosting } from '@opportun/core';
import { and, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  registerSource,
  resetSources,
  type DiscoverySource,
} from '../src/adapters/discoverySource';
import { onSlowTransaction } from '../src/db/gate';
import { activities, companies, opportunities } from '../src/db/schema';
import { descriptionFingerprint } from '../src/lib/postingFingerprint';
import type { safeFetch } from '../src/lib/safeFetch';
import { createCompany } from '../src/repos/companies';
import { createOpportunity } from '../src/repos/opportunities';
import { useApi } from './api';
import { testDialect } from './db';
import type { TestClient } from './isolation';
import { pauseAt, someoneBlocked, whileParked } from './race';

vi.mock('@opportun/ai', async (orig) => ({
  ...(await orig<typeof import('@opportun/ai')>()),
  runStructured: vi.fn(),
}));

/** Runs while a pasted link's page is read, while Greenhouse is asked about a job, and whether it has it. */
let reading: (() => Promise<unknown>) | undefined;
let asked: (() => Promise<unknown>) | undefined;
let hasJob = false;
const fetch = (async (url: string) => {
  const page = url === PAGE_URL || url === CAREERS;
  const now = page ? reading : asked;
  if (page) reading = undefined;
  else asked = undefined;
  await now?.();
  if (page)
    return {
      status: 200,
      headers: new Headers({ 'content-type': 'text/plain' }),
      body: Buffer.from(PAGE_TEXT),
    };
  const has = hasJob && new URL(url).pathname.includes('/examplecorp/');
  return {
    status: has ? 200 : 404,
    headers: new Headers(),
    body: Buffer.from(has ? JSON.stringify({ id: Number(JID) }) : '{}'),
  };
}) as unknown as typeof safeFetch;
const JID = '8136554';
const CAREERS = `https://careers.examplecorp.example/jobs?gh_jid=${JID}`;
/** A page a user pastes the link of. */
const PAGE_URL = 'https://careers.examplecorp.example/jobs/staff-platform-engineer';
const PAGE_TEXT = 'The page says what the role is.';
const boot = useApi(() => ({ build: { sourceFetch: fetch } }));
const ctxOf = (c: TestClient) => ({ userId: c.userId, isAdmin: false });

const TITLE = 'Staff Platform Engineer';
const CAPTURED = 'What the captured page said.';
const jobUrl = (org: string, id: string) => `https://boards.greenhouse.io/${org}/jobs/${id}`;
const OLD_LINK = 'https://www.linkedin.com/jobs/view/1000000001';
const NEW_LINK = jobUrl('othercorp', '9000009');

const posting = (over: Partial<NormalizedPosting> = {}): NormalizedPosting => ({
  company: 'Example Corp',
  title: TITLE,
  descriptionMd: 'What the board says of the job, at length.',
  postingUrl: jobUrl('examplecorp', '1000001'),
  location: 'Remote',
  remote: true,
  compNote: '$200k',
  externalId: '1000001',
  ...over,
});

let onBoard: NormalizedPosting[] = [];
const boards: DiscoverySource = {
  kind: 'ats_greenhouse',
  async *fetchPostings() {
    for (const p of onBoard) yield { posting: p, nextCursor: null };
  },
} as unknown as DiscoverySource;

beforeEach(() => {
  onBoard = [posting()];
  reading = undefined;
  asked = undefined;
  hasJob = false;
  registerSource(boards);
  vi.mocked(runStructured).mockReset();
  vi.mocked(runStructured).mockResolvedValue({ passages: [] });
});
afterEach(() => resetSources());

async function seed(
  app: FastifyInstance,
  c: TestClient,
  over: Record<string, unknown> = {},
): Promise<string> {
  for (const [name, org] of [
    ['Example Corp', 'examplecorp'],
    ['Other Corp', 'othercorp'],
  ] as const) {
    const there = await app.db
      .select()
      .from(companies)
      .where(and(eq(companies.userId, c.userId), eq(companies.name, name)))
      .get();
    if (there !== undefined) continue;
    await createCompany(app.db, ctxOf(c), {
      name,
      atsKind: 'ats_greenhouse',
      atsRef: org,
      atsVerifiedAt: 1,
    });
  }
  const { id } = await createOpportunity(app.db, ctxOf(c), {
    companyName: 'Example Corp',
    title: TITLE,
    sourceKind: 'discovery',
    postingUrl: OLD_LINK,
  });
  await app.db
    .update(opportunities)
    .set({
      descriptionMd: CAPTURED,
      descriptionFingerprint: descriptionFingerprint(CAPTURED),
      postingState: 'needs_review',
      postingStateDetail: 'none_found',
      ...over,
    })
    .where(eq(opportunities.id, id))
    .run();
  return id;
}

const save = async (c: TestClient, id: string, payload: Record<string, unknown>) => {
  const res = await c.request({ method: 'PATCH', url: `/api/v1/opportunities/${id}`, payload });
  expect(res.statusCode, res.body).toBe(200);
};
const find = (c: TestClient, id: string) =>
  c.request({ method: 'POST', url: `/api/v1/opportunities/${id}/find-posting` });
const attach = (c: TestClient, id: string, payload: Record<string, unknown>) =>
  c.request({ method: 'POST', url: `/api/v1/opportunities/${id}/posting`, payload });

/** A row as it compares with another user's: no ids or times, and the company by its name. */
async function factsOf(app: FastifyInstance, id: string) {
  const row = (await app.db.select().from(opportunities).where(eq(opportunities.id, id)).get())!;
  const company = (await app.db
    .select()
    .from(companies)
    .where(eq(companies.id, row.companyId))
    .get())!;
  return { ...row, id: '', userId: '', companyId: company.name, createdAt: 0, updatedAt: 0 };
}
const entriesOf = async (app: FastifyInstance, id: string) =>
  (await app.db.select().from(activities).where(eq(activities.opportunityId, id)).all()).filter(
    (e) => e.kind === 'note' || e.kind === 'link',
  );
/** The same save made to another user's, with no attach beside it: what a refused attach must leave. */
async function twinOf(
  app: FastifyInstance,
  b: TestClient,
  patch: Record<string, unknown>,
  over: Record<string, unknown> = {},
) {
  const id = await seed(app, b, over);
  await save(b, id, patch);
  return await factsOf(app, id);
}

/** A row picked from Find posting's list, and Find posting's own match: the same attach. */
const WAYS: [
  way: string,
  run: (app: FastifyInstance, c: TestClient, id: string) => Promise<void>,
][] = [
  [
    'a row picked',
    async (_app, c, id) => {
      onBoard = [
        posting({ title: `${TITLE}, Payments` }),
        posting({
          title: `${TITLE}, Search`,
          externalId: '1000002',
          postingUrl: jobUrl('examplecorp', '1000002'),
        }),
      ];
      const res = await find(c, id);
      expect(res.json()).toMatchObject({ outcome: 'candidates' });
      const { searchedFor } = res.json<{ searchedFor: string }>();
      const picked = await attach(c, id, { posting: onBoard[0], searchedFor });
      expect(picked.statusCode, picked.body).toBe(200);
    },
  ],
  [
    'Find posting',
    async (_app, c, id) => {
      const res = await find(c, id);
      expect(res.json()).toMatchObject({ outcome: 'attached' });
    },
  ],
];
const FIELDS: [field: string, users: unknown, boards: unknown][] = [
  ['location', 'Boston, MA', 'Remote'],
  ['remote', false, true],
  ['compNote', '$150k', '$200k'],
];

describe('what is empty is judged on the row the write holds', () => {
  describe.each(WAYS)('%s', (_way, run) => {
    it.each(FIELDS)('%s saved before its write: it stays', async (field, users) => {
      const { app, a } = await boot();
      const id = await seed(app, a);
      const pause = pauseAt('posting.attach');
      await Promise.all([
        run(app, a, id),
        whileParked(pause, () => save(a, id, { [field]: users })),
      ]);
      const facts = await factsOf(app, id);
      expect(facts[field as keyof typeof facts]).toEqual(users);
      expect(facts.postingState).toBe('confirmed');
    });

    it('control: nothing saved, the board’s are taken, and said', async () => {
      const { app, a } = await boot();
      const id = await seed(app, a);
      await run(app, a, id);
      const facts = await factsOf(app, id);
      for (const [field, , boards] of FIELDS)
        expect([field, facts[field as keyof typeof facts]]).toEqual([field, boards]);
    });
  });

  // A Refetch says what it took (#866): only what the row it wrote still had none of.
  it('a Refetch says only what the board took', async () => {
    const { app, a } = await boot();
    const id = await seed(app, a, { postingState: 'confirmed', postingStateDetail: null });
    const pause = pauseAt('posting.attach');
    const [res] = await Promise.all([
      find(a, id),
      whileParked(pause, () => save(a, id, { location: 'Boston, MA', compNote: '$150k' })),
    ]);
    expect(res.statusCode, res.body).toBe(200);
    const attached = (await entriesOf(app, id)).find((e) => e.title === 'Job posting attached');
    expect(attached?.bodyMd ?? '').toMatch(/Took remote from the board\./);
    expect(attached?.bodyMd ?? '').not.toMatch(/location|compensation/);
  });
});

/** A paste refused for what was saved beside it: nothing of it written, and nothing said. */
async function expectRefused(
  app: FastifyInstance,
  b: TestClient,
  id: string,
  res: { statusCode: number; body: string; json: () => unknown },
  patch: Record<string, unknown>,
  over: Record<string, unknown> = {},
) {
  expect(res.statusCode, res.body).toBe(409);
  expect(res.json()).toMatchObject({ error: { code: 'opportunity_changed' } });
  hasJob = false;
  expect(await factsOf(app, id)).toEqual(await twinOf(app, b, patch, over));
  expect(await entriesOf(app, id)).toEqual([]);
}

describe('a pasted text with no link', () => {
  it('a link saved before its write: it stays, and the paste is refused', async () => {
    const { app, a, b } = await boot();
    const id = await seed(app, a);
    const pause = pauseAt('posting.attach');
    const [res] = await Promise.all([
      attach(a, id, { text: 'Pasted.' }),
      whileParked(pause, () => save(a, id, { postingUrl: NEW_LINK })),
    ]);
    await expectRefused(app, b, id, res, { postingUrl: NEW_LINK });
  });

  it('the company saved before its write, with no Greenhouse identity asked: attached', async () => {
    const { app, a } = await boot();
    const id = await seed(app, a);
    const pause = pauseAt('posting.attach');
    const [res] = await Promise.all([
      attach(a, id, { text: 'Pasted.' }),
      whileParked(pause, () => save(a, id, { companyName: 'Other Corp' })),
    ]);
    expect(res.statusCode, res.body).toBe(200);
    const facts = await factsOf(app, id);
    expect([facts.companyId, facts.postingUrl, facts.descriptionMd]).toEqual([
      'Other Corp',
      OLD_LINK,
      'Pasted.',
    ]);
  });

  // No link written is no link changed (tl on #1075): a Refetch's line is not said of a paste.
  it('over a confirmed posting: the link is not said to be updated', async () => {
    const { app, a } = await boot();
    const id = await seed(app, a, { postingState: 'confirmed', postingStateDetail: null });
    expect((await attach(a, id, { text: 'Pasted.' })).statusCode).toBe(200);
    const attached = (await entriesOf(app, id)).find((e) => e.title === 'Job posting attached');
    expect(attached?.bodyMd).toBeDefined();
    expect(attached?.bodyMd ?? '').not.toMatch(/link was updated/);
  });

  it('control: attached, and the link left as it is', async () => {
    const { app, a } = await boot();
    const id = await seed(app, a);
    expect((await attach(a, id, { text: 'Pasted.' })).statusCode).toBe(200);
    const facts = await factsOf(app, id);
    expect([facts.postingUrl, facts.descriptionMd]).toEqual([OLD_LINK, 'Pasted.']);
  });
});

describe('a pasted link', () => {
  beforeEach(() => {
    vi.mocked(runStructured).mockResolvedValue({
      companyName: null,
      title: null,
      descriptionMd: PAGE_TEXT,
      postingUrl: null,
      location: null,
      remote: null,
      compNote: null,
    });
  });

  it('a link saved while its page is read: it stays, and the paste is refused', async () => {
    const { app, a, b } = await boot();
    const id = await seed(app, a);
    reading = () => save(a, id, { postingUrl: NEW_LINK });
    const res = await attach(a, id, { url: PAGE_URL });
    await expectRefused(app, b, id, res, { postingUrl: NEW_LINK });
  });

  it('control: attached, with its link', async () => {
    const { app, a } = await boot();
    const id = await seed(app, a);
    const res = await attach(a, id, { url: PAGE_URL });
    expect(res.statusCode, res.body).toBe(200);
    const facts = await factsOf(app, id);
    expect([facts.postingUrl, facts.descriptionMd]).toEqual([PAGE_URL, PAGE_TEXT]);
  });

  // Criterion 3 as the issue words it: the pasted link's own identity, proven for the company as read.
  it('a careers link of its own, the company saved while Greenhouse is asked: 409, and nothing written', async () => {
    const { app, a, b } = await boot();
    const id = await seed(app, a);
    hasJob = true;
    asked = () => save(a, id, { companyName: 'Other Corp' });
    const res = await attach(a, id, { url: CAREERS });
    await expectRefused(app, b, id, res, { companyName: 'Other Corp' });
  });

  it('control: a careers link of its own, nothing saved: attached and identified', async () => {
    const { app, a } = await boot();
    const id = await seed(app, a);
    hasJob = true;
    const res = await attach(a, id, { url: CAREERS });
    expect(res.statusCode, res.body).toBe(200);
    const facts = await factsOf(app, id);
    expect([facts.postingUrl, facts.atsJobRef]).toMatchObject([
      CAREERS,
      { externalId: JID, verifiedVia: 'gh_jid' },
    ]);
  });
});

describe('a pasted text over a careers link Greenhouse is asked about', () => {
  const AT = { postingUrl: CAREERS };

  it.each([
    ['the company', { companyName: 'Other Corp' }],
    ['the link', { postingUrl: NEW_LINK }],
  ])('%s saved while it is asked: 409, and nothing written', async (_what, patch) => {
    const { app, a, b } = await boot();
    const id = await seed(app, a, AT);
    hasJob = true;
    asked = () => save(a, id, patch);
    const res = await attach(a, id, { text: 'Pasted.' });
    await expectRefused(app, b, id, res, patch, AT);
  });

  it('control: nothing saved, identified', async () => {
    const { app, a } = await boot();
    const id = await seed(app, a, AT);
    hasJob = true;
    expect((await attach(a, id, { text: 'Pasted.' })).statusCode).toBe(200);
    expect((await factsOf(app, id)).atsJobRef).toMatchObject({
      externalId: JID,
      verifiedVia: 'gh_jid',
    });
  });
});

// tl and qa on https://github.com/bgoleno/opportun/pull/1101: what the key and the user's lock are decided on.
describe('the dedupe key and the user’s lock', () => {
  it('a location the board fills writes the key that names it', async () => {
    const { app, a } = await boot();
    const id = await seed(app, a);
    expect((await find(a, id)).json()).toMatchObject({ outcome: 'attached' });
    const facts = await factsOf(app, id);
    expect([facts.location, facts.dedupeKey]).toEqual([
      'Remote',
      dedupeKey('Example Corp', TITLE, 'Remote'),
    ]);
  });

  // tl's probe: a company rename leaves its opportunities' keys as they were, and an attach that fills no
  // location makes no key of its own.
  it('nothing filled, under a company renamed since: attached, and the key as it was', async () => {
    const { app, a } = await boot();
    const id = await seed(app, a);
    const before = await factsOf(app, id);
    expect(before.dedupeKey).not.toBeNull();
    const row = (await app.db.select().from(opportunities).where(eq(opportunities.id, id)).get())!;
    await app.db
      .update(companies)
      .set({ name: 'Example Robotics' })
      .where(eq(companies.id, row.companyId))
      .run();
    await createOpportunity(app.db, ctxOf(a), {
      companyName: 'Example Robotics',
      title: TITLE,
      sourceKind: 'discovery',
    });
    const res = await attach(a, id, { text: 'Pasted.' });
    expect(res.statusCode, res.body).toBe(200);
    expect((await factsOf(app, id)).dedupeKey).toBe(before.dedupeKey);
  });

  it('a board location over one there already, under a company renamed since: the key as it was', async () => {
    const { app, a } = await boot();
    const id = await seed(app, a, { location: 'Boston, MA' });
    const before = await factsOf(app, id);
    const row = (await app.db.select().from(opportunities).where(eq(opportunities.id, id)).get())!;
    await app.db
      .update(companies)
      .set({ name: 'Example Robotics' })
      .where(eq(companies.id, row.companyId))
      .run();
    expect((await find(a, id)).json()).toMatchObject({ outcome: 'attached' });
    const facts = await factsOf(app, id);
    expect([facts.location, facts.dedupeKey]).toEqual(['Boston, MA', before.dedupeKey]);
  });

  // On Postgres only: SQLite's write transactions run one after another. A paste fills no link and no location,
  // and its write still waits for a company save under way, then sees it (tl on #1101).
  it.runIf(testDialect === 'postgres')(
    'a paste over a careers link, the company being saved: refused, and no identity under the new company',
    async () => {
      const { app, a } = await boot();
      const id = await seed(app, a, { postingUrl: CAREERS });
      hasJob = true;
      onSlowTransaction(() => undefined); // parked on purpose
      const pause = pauseAt('opportunities.update.locked');
      const saving = save(a, id, { companyName: 'Other Corp' });
      await pause.reached;
      const pasting = attach(a, id, { text: 'Pasted.' });
      const blocked = await someoneBlocked(app);
      pause.release();
      const [res] = await Promise.all([pasting, saving]);
      expect(blocked).toBe(true);
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json()).toMatchObject({ error: { code: 'opportunity_changed' } });
      const facts = await factsOf(app, id);
      expect([facts.companyId, facts.atsJobRef, facts.descriptionMd]).toEqual([
        'Other Corp',
        null,
        CAPTURED,
      ]);
    },
  );
});
