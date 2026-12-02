// Searches of one posting that overlap (a check, Find posting, Re-derive) end with one result, and the
// state describes the text that is stored (https://github.com/bgoleno/opportun/issues/871,
// https://github.com/bgoleno/opportun/issues/890).
import { runStructured } from '@opportun/ai';
import type { NormalizedPosting } from '@opportun/core';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  registerSource,
  resetSources,
  type DiscoverySource,
} from '../src/adapters/discoverySource';
import { activities, companies, jobs, opportunities } from '../src/db/schema';
import { POSTING_RECONCILE_KIND, reconcilePosting } from '../src/jobs/postingReconcile';
import { runDueJobs } from '../src/jobs/runner';
import { resolveCapture } from '../src/lib/captureResolve';
import { enqueue } from '../src/lib/jobQueue';
import { settleUnfinishedCheck } from '../src/lib/postingChecks';
import { descriptionFingerprint } from '../src/lib/postingFingerprint';
import { setRaceHook } from '../src/lib/racePoints';
import type { safeFetch } from '../src/lib/safeFetch';
import { createActivity } from '../src/repos/activities';
import { createCompany } from '../src/repos/companies';
import { createOpportunity, getOpportunity } from '../src/repos/opportunities';
import { useApi } from './api';
import type { TestClient } from './isolation';
import { pauseAt, whileParked } from './race';

vi.mock('@opportun/ai', async (orig) => ({
  ...(await orig<typeof import('@opportun/ai')>()),
  runStructured: vi.fn(),
}));

vi.mock('../src/repos/opportunities', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/repos/opportunities')>();
  return { ...real, getOpportunity: vi.fn(real.getOpportunity) };
});

/** Greenhouse's job endpoint, where a test sets one; nothing else answers. */
let greenhouse: typeof safeFetch | undefined;
const fetch = (async (...args: Parameters<typeof safeFetch>) =>
  greenhouse !== undefined && new URL(String(args[0])).hostname === 'boards-api.greenhouse.io'
    ? await greenhouse(...args)
    : {
        status: 404,
        headers: new Headers(),
        body: Buffer.from('{}'),
      }) as unknown as typeof safeFetch;
const boot = useApi(() => ({ build: { sourceFetch: fetch } }));
const ctxOf = (c: TestClient) => ({ userId: c.userId, isAdmin: false });
const sctx = { fetch, log: { warn() {}, info() {}, error() {} } as never };

const TITLE = 'Staff Platform Engineer';
const LINK = 'https://www.linkedin.com/jobs/view/1000000001';
const PAGE = ['About the job', 'What the page says.', 'About the company', 'A company.'].join('\n');
const CAPTURED = 'What the captured page said.';
const BOARD = 'What the board says of the job, at length.';
const MINE = 'My own words.';
const JOB = 'https://boards.greenhouse.io/examplecorp/jobs/1000001';
const posting = (over: Partial<NormalizedPosting> = {}): NormalizedPosting => ({
  company: 'Example Corp',
  title: TITLE,
  descriptionMd: BOARD,
  postingUrl: JOB,
  externalId: '1000001',
  ...over,
});

/** What the board has, as each read begins; the first of `holds` runs while that read is under way. */
let onBoard: NormalizedPosting[] = [];
let holds: (() => Promise<unknown>)[] = [];
let boardReads = 0;
beforeEach(() => {
  onBoard = [posting()];
  holds = [];
  boardReads = 0;
  greenhouse = undefined;
  registerSource({
    kind: 'ats_greenhouse',
    async *fetchPostings() {
      boardReads += 1;
      const found = onBoard;
      await holds.shift()?.();
      for (const p of found) yield { posting: p, nextCursor: null };
    },
  } as unknown as DiscoverySource);
  vi.mocked(runStructured).mockReset();
  vi.mocked(runStructured).mockResolvedValue({ passages: [] });
});
afterEach(() => resetSources());

async function seed(
  app: FastifyInstance,
  c: TestClient,
  over: Record<string, unknown> = {},
): Promise<string> {
  await createCompany(app.db, ctxOf(c), {
    name: 'Example Corp',
    atsKind: 'ats_greenhouse',
    atsRef: 'examplecorp',
    atsVerifiedAt: 1,
  });
  const { id } = await createOpportunity(app.db, ctxOf(c), {
    companyName: 'Example Corp',
    title: TITLE,
    sourceKind: 'discovery',
    postingUrl: LINK,
  });
  await app.db
    .update(opportunities)
    .set({
      descriptionMd: CAPTURED,
      descriptionFingerprint: descriptionFingerprint(CAPTURED),
      postingState: 'searching',
      ...over,
    })
    .where(eq(opportunities.id, id))
    .run();
  await createActivity(app.db, ctxOf(c), id, {
    kind: 'capture',
    title: 'Captured from LinkedIn',
    bodyMd: PAGE,
    occurredAt: 1,
    participants: [],
    externalUrl: LINK,
  });
  return id;
}
const NONE = { postingState: 'needs_review', postingStateDetail: 'none_found' };

const at = (
  c: TestClient,
  method: 'POST' | 'PATCH' | 'DELETE',
  id: string,
  rest: string,
  payload?: Record<string, unknown>,
) =>
  c.request({
    method,
    url: `/api/v1/opportunities/${id}${rest}`,
    ...(payload === undefined ? {} : { payload }),
  });
const find = async (c: TestClient, id: string) => {
  const res = await at(c, 'POST', id, '/find-posting');
  const body = res.json<{ outcome?: string; unchanged?: true; error?: { code: string } }>();
  return res.statusCode === 200 ? (body.unchanged ? 'unchanged' : body.outcome) : body.error?.code;
};
const rederive = async (c: TestClient, id: string, rest: Record<string, unknown> = {}) => {
  const res = await at(c, 'POST', id, '/posting/rederive', rest);
  const body = res.json<{ outcome?: string; error?: { code: string } }>();
  return res.statusCode === 200 ? body.outcome : body.error?.code;
};
const check = async (app: FastifyInstance, c: TestClient, id: string) =>
  (await reconcilePosting(app.db, ctxOf(c), id, sctx)).status;
const capture = (app: FastifyInstance, c: TestClient) =>
  resolveCapture(app.db, ctxOf(c), {
    posting: {
      company: 'Example Corp',
      title: TITLE,
      descriptionMd: 'What the page says.',
      postingUrl: LINK,
      externalId: 'linkedin:1000000001',
    },
    captureText: PAGE,
    siteId: 'linkedin',
  });
const save = async (c: TestClient, id: string, payload: Record<string, unknown>) => {
  const res = await at(c, 'PATCH', id, '', payload);
  expect(res.statusCode, res.body).toBe(200);
};

const rowOf = async (app: FastifyInstance, id: string) =>
  (await app.db.select().from(opportunities).where(eq(opportunities.id, id)).get())!;
const stateOf = async (app: FastifyInstance, id: string) => {
  const row = await rowOf(app, id);
  return [row.postingState, row.postingStateDetail];
};
/** What is on the timeline of the posting's: an attach, a confirmation, a flag. */
const entriesOf = async (app: FastifyInstance, id: string) =>
  (await app.db.select().from(activities).where(eq(activities.opportunityId, id)).all())
    .filter((e) => e.kind === 'note' || e.kind === 'link')
    .map((e) => e.title);
const CONFIRMED = "Posting confirmed on the company's board";
const STOPPED = 'Posting check stopped: the opportunity changed';
/** A link of no page the opportunity captured. */
const OTHER_LINK = 'https://careers.examplecorp.example/jobs/another';
const ATTACHED = 'Job posting attached';
/** `edited` is only ever said of the user's own words. */
async function expectTrue(app: FastifyInstance, id: string): Promise<void> {
  const row = await rowOf(app, id);
  if (row.postingStateDetail === 'edited') expect(row.descriptionMd).toBe(MINE);
}

describe('a check and Find posting', () => {
  it('a re-capture while Find posting reads the board, its check first: confirmed already', async () => {
    const { app, a } = await boot();
    const id = await seed(app, a, { postingState: null });
    holds = [
      async () => {
        expect((await capture(app, a)).opportunityId).toBe(id);
        expect(await check(app, a, id)).toBe('confirmed');
      },
    ];
    expect(await find(a, id)).toBe('already_confirmed');
    expect(await entriesOf(app, id)).toEqual([CONFIRMED]);
    expect(await stateOf(app, id)).toEqual(['confirmed', null]);
  });

  it('Find posting first: it is being checked, and the check attaches', async () => {
    const { app, a } = await boot();
    const id = await seed(app, a, { postingState: null });
    holds = [() => capture(app, a)];
    expect(await find(a, id)).toBe('posting_searching');
    expect(await entriesOf(app, id)).toEqual([]);
    expect(await check(app, a, id)).toBe('confirmed');
    expect(await entriesOf(app, id)).toEqual([CONFIRMED]);
  });

  it('a check of a flagged posting under way, Find posting first: the check writes nothing', async () => {
    const { app, a } = await boot();
    const id = await seed(app, a, NONE);
    holds = [async () => expect(await find(a, id)).toBe('attached')];
    expect(await check(app, a, id)).toBe('superseded');
    expect(await entriesOf(app, id)).toEqual([ATTACHED]);
    expect(await stateOf(app, id)).toEqual(['confirmed', null]);
  });

  it.each([
    ['one match', [posting()]],
    ['none', [posting({ title: 'Chef' })]],
    [
      'several',
      [
        posting({ title: `${TITLE}, A` }),
        posting({ title: `${TITLE}, B`, externalId: '2', postingUrl: `${JOB}2` }),
      ],
    ],
  ])(
    'Find posting under way (%s), a check ends in another flag: said to run again',
    async (_what, found) => {
      const { app, a } = await boot();
      const id = await seed(app, a, { postingState: 'needs_review', postingStateDetail: 'failed' });
      onBoard = found;
      holds = [
        async () => {
          onBoard = [];
          expect(await check(app, a, id)).toBe('needs_review');
        },
      ];
      expect(await find(a, id)).toBe('posting_settled');
      expect(await stateOf(app, id)).toEqual(['needs_review', 'none_found']);
      expect(await entriesOf(app, id)).toEqual(["Posting not found on the company's board"]);
    },
  );

  it.each([
    ['none', [posting({ title: 'Chef' })]],
    [
      'several',
      [
        posting({ title: `${TITLE}, A` }),
        posting({ title: `${TITLE}, B`, externalId: '2', postingUrl: `${JOB}2` }),
      ],
    ],
  ])(
    'a check under way that finds %s, Find posting attaches: it is not flagged',
    async (_what, found) => {
      const { app, a } = await boot();
      const id = await seed(app, a, { postingState: 'needs_review', postingStateDetail: 'failed' });
      onBoard = found;
      holds = [
        async () => {
          onBoard = [posting()];
          expect(await find(a, id)).toBe('attached');
        },
      ];
      expect(await check(app, a, id)).toBe('superseded');
      expect(await entriesOf(app, id)).toEqual([ATTACHED]);
      expect(await stateOf(app, id)).toEqual(['confirmed', null]);
    },
  );

  it.each(['posting.confirm', 'posting.attach'])('at the write (%s)', async (point) => {
    const { app, a } = await boot();
    const id = await seed(app, a, NONE);
    const pause = pauseAt(point);
    const isCheck = point === 'posting.confirm';
    const first = isCheck ? check(app, a, id) : find(a, id);
    const [outcome] = await Promise.all([
      first,
      whileParked(pause, async () => {
        if (isCheck) expect(await find(a, id)).toBe('attached');
        else expect(await check(app, a, id)).toBe('confirmed');
      }),
    ]);
    expect(outcome).toBe(isCheck ? 'superseded' : 'already_confirmed');
    expect(await entriesOf(app, id)).toEqual([isCheck ? ATTACHED : CONFIRMED]);
  });
});

// It fills a link that was not there, which a search of it then goes by, as another.
describe('a re-capture that fills the link', () => {
  const BARE = { postingUrl: null, descriptionMd: null, descriptionFingerprint: null };

  it('during Find posting: it is being checked, and the check attaches', async () => {
    const { app, a } = await boot();
    const id = await seed(app, a, { ...BARE, ...NONE });
    holds = [() => capture(app, a)];
    expect(await find(a, id)).toBe('posting_searching');
    expect(await stateOf(app, id)).toEqual(['searching', null]);
    expect((await rowOf(app, id)).postingUrl).toBe(LINK);
    expect(await entriesOf(app, id)).toEqual([]);
    expect(await check(app, a, id)).toBe('confirmed');
    expect(await entriesOf(app, id)).toEqual([CONFIRMED]);
  });

  it('during Find posting, its check first: confirmed already', async () => {
    const { app, a } = await boot();
    const id = await seed(app, a, { ...BARE, ...NONE });
    holds = [
      async () => {
        await capture(app, a);
        expect(await check(app, a, id)).toBe('confirmed');
      },
    ];
    expect(await find(a, id)).toBe('already_confirmed');
    expect(await entriesOf(app, id)).toEqual([CONFIRMED]);
  });

  it.each([false, true])(
    'during a Re-derive (its check first: %s): it leaves it',
    async (checked) => {
      const { app, a } = await boot();
      const id = await seed(app, a, { ...BARE, ...NONE });
      holds = [
        async () => {
          await capture(app, a);
          if (checked) expect(await check(app, a, id)).toBe('confirmed');
        },
      ];
      expect(await rederive(a, id)).toBe('left_alone');
      if (!checked) {
        expect(await stateOf(app, id)).toEqual(['searching', null]);
        expect(await check(app, a, id)).toBe('confirmed');
      }
      expect(await stateOf(app, id)).toEqual(['confirmed', null]);
      expect(await entriesOf(app, id)).toEqual([CONFIRMED]);
    },
  );

  // Between what stopped the search and what it would say of it.
  it.each([
    ['Find posting', NONE],
    ['Find posting', { postingState: null }],
    ['a check', NONE],
    ['Re-derive', NONE],
  ])(
    'as %s stops for what the user changed (from %j): it is being checked, and nothing is said',
    async (what, from) => {
      const { app, a } = await boot();
      const id = await seed(app, a, from);
      holds = [() => save(a, id, { title: 'Another Title' })];
      const pause = pauseAt('posting.stopSearch');
      const run =
        what === 'Find posting'
          ? find(a, id)
          : what === 'a check'
            ? check(app, a, id)
            : rederive(a, id);
      const [outcome] = await Promise.all([
        run,
        whileParked(pause, () =>
          app.db
            .update(opportunities)
            .set({ postingState: 'searching', postingStateDetail: null })
            .where(eq(opportunities.id, id))
            .run(),
        ),
      ]);
      expect(outcome).toBe(
        what === 'Find posting'
          ? 'posting_searching'
          : what === 'a check'
            ? 'superseded'
            : 'left_alone',
      );
      expect(await stateOf(app, id)).toEqual(['searching', null]);
      expect(await entriesOf(app, id)).toEqual([]);
    },
  );
});

describe('settled by someone else, and the title changed too: nothing is said of the title', () => {
  const both = (app: FastifyInstance, c: TestClient, id: string) => async () => {
    await save(c, id, { title: 'Another Title' });
    await app.db
      .update(opportunities)
      .set({ postingState: 'needs_review', postingStateDetail: 'no_board' })
      .where(eq(opportunities.id, id))
      .run();
  };
  describe.each([
    ['one match', () => undefined],
    ['none', () => (onBoard = [posting({ title: 'Chef' })])],
  ])('%s', (_what, arrange) => {
    it.each(['a check', 'Find posting', 'Re-derive'])('%s', async (who) => {
      const { app, a } = await boot();
      const id = await seed(app, a, NONE);
      arrange();
      holds = [both(app, a, id)];
      if (who === 'a check') expect(await check(app, a, id)).toBe('superseded');
      else if (who === 'Find posting') expect(await find(a, id)).toBe('posting_settled');
      // From the page alone too (tl on #1087): another settled the posting first.
      else expect(await rederive(a, id)).toBe('left_alone');
      expect(await stateOf(app, id)).toEqual(['needs_review', 'no_board']);
      expect((await entriesOf(app, id)).filter((t) => t.startsWith('Posting'))).toEqual([]);
    });
  });

  it.each(['posting.confirm', 'posting.attach'])('at the write (%s)', async (point) => {
    const { app, a } = await boot();
    const id = await seed(app, a, NONE);
    const pause = pauseAt(point);
    const isCheck = point === 'posting.confirm';
    const [outcome] = await Promise.all([
      isCheck ? check(app, a, id) : find(a, id),
      whileParked(pause, both(app, a, id)),
    ]);
    expect(outcome).toBe(isCheck ? 'superseded' : 'posting_settled');
    expect(await entriesOf(app, id)).toEqual([]);
  });
});

// Another search's link is no change of the user's: what this one found is the same posting.
describe('the link that was found is there already', () => {
  it.each([
    ['Find posting', find],
    ['Re-derive', rederive],
  ])('%s goes on', async (_what, run) => {
    const { app, a } = await boot();
    const id = await seed(app, a, { postingState: 'confirmed' });
    holds = [() => save(a, id, { postingUrl: JOB })];
    expect(['attached', 'merged']).toContain(await run(a, id));
    expect(await stateOf(app, id)).toEqual(['confirmed', null]);
    expect(await entriesOf(app, id)).not.toContain(
      'Posting check stopped: the opportunity changed',
    );
  });

  it('and another one is', async () => {
    const { app, a } = await boot();
    const id = await seed(app, a, { postingState: 'confirmed' });
    holds = [() => save(a, id, { postingUrl: `${JOB}9` })];
    expect(await find(a, id)).toBe('opportunity_changed');
  });

  it.each(['posting.attach', 'posting.found'])(
    'two Refetches, the first at %s of the second',
    async (point) => {
      const { app, a } = await boot();
      const id = await seed(app, a, { postingState: 'confirmed' });
      const pause = pauseAt(point);
      const [second] = await Promise.all([
        find(a, id),
        whileParked(pause, async () => expect(await find(a, id)).toBe('attached')),
      ]);
      expect(second).toBe('unchanged');
      expect(await entriesOf(app, id)).toEqual([ATTACHED]);
    },
  );
});

describe('two Find postings', () => {
  it('end with one attach', async () => {
    const { app, a } = await boot();
    const id = await seed(app, a, { postingState: null });
    holds = [async () => expect(await find(a, id)).toBe('attached')];
    expect(await find(a, id)).toBe('already_confirmed');
    expect(await entriesOf(app, id)).toEqual([ATTACHED]);
  });

  it('of a confirmed posting: the second changes nothing, and says so', async () => {
    const { app, a } = await boot();
    const id = await seed(app, a, { postingState: 'confirmed' });
    holds = [async () => expect(await find(a, id)).toBe('attached')];
    expect(await find(a, id)).toBe('unchanged');
    expect(await entriesOf(app, id)).toEqual([ATTACHED]);
  });
});

describe('a check and Re-derive', () => {
  it('Re-derive first, from the board: the check writes nothing', async () => {
    const { app, a } = await boot();
    const id = await seed(app, a);
    holds = [async () => expect(await rederive(a, id)).toBe('merged')];
    expect(await check(app, a, id)).toBe('superseded');
    expect(await stateOf(app, id)).toEqual(['confirmed', null]);
    expect((await rowOf(app, id)).descriptionMd).toBe(BOARD);
    expect((await entriesOf(app, id)).sort()).toEqual([
      'Description re-derived from capture',
      CONFIRMED,
    ]);
  });

  it('the check first: Re-derive leaves it', async () => {
    const { app, a } = await boot();
    const id = await seed(app, a);
    holds = [async () => expect(await check(app, a, id)).toBe('confirmed')];
    expect(await rederive(a, id)).toBe('left_alone');
    expect(await stateOf(app, id)).toEqual(['confirmed', null]);
    expect(await entriesOf(app, id)).toEqual([CONFIRMED]);
  });

  it.each(['while the board is read', 'at the write'])(
    'Re-derive first, from the page alone, %s: the check takes its text, and is not told of an edit',
    async (when) => {
      const { app, a } = await boot();
      const id = await seed(app, a);
      const derive = async () => {
        onBoard = [];
        expect(await rederive(a, id)).toBe('capture_only');
        expect((await rowOf(app, id)).descriptionMd).toBe('What the page says.');
      };
      let outcome: string;
      if (when === 'at the write') {
        const pause = pauseAt('posting.confirm');
        [outcome] = await Promise.all([check(app, a, id), whileParked(pause, derive)]);
      } else {
        holds = [derive];
        outcome = await check(app, a, id);
      }
      expect(outcome).toBe('confirmed');
      expect(await stateOf(app, id)).toEqual(['confirmed', null]);
      expect((await rowOf(app, id)).descriptionMd).toBe(BOARD);
    },
  );

  // tl on #1087: the page's text over the user's, under an `edited` the check wrote of theirs, is #890's.
  it('the check flags their words first: Re-derive from the page alone leaves them', async () => {
    const { app, a } = await boot();
    const id = await seed(app, a, { descriptionMd: MINE });
    onBoard = [];
    holds = [async () => expect(await check(app, a, id)).toBe('needs_review')];
    const forced = { force: true, replaceDescription: descriptionFingerprint(MINE) };
    expect(await rederive(a, id, forced)).toBe('left_alone');
    expect(await stateOf(app, id)).toEqual(['needs_review', 'edited']);
    expect((await rowOf(app, id)).descriptionMd).toBe(MINE);
  });

  it('the check flags first: Re-derive from the board or from the page alone leaves it', async () => {
    for (const match of [true, false]) {
      const { app, a } = await boot();
      const id = await seed(app, a);
      onBoard = match ? [posting()] : [];
      holds = [
        async () => {
          onBoard = [];
          expect(await check(app, a, id)).toBe('needs_review');
        },
      ];
      expect(await rederive(a, id)).toBe('left_alone');
      expect(await stateOf(app, id)).toEqual(['needs_review', 'none_found']);
      expect((await rowOf(app, id)).descriptionMd).toBe(CAPTURED);
      await expectTrue(app, id);
    }
  });
});

describe('the user’s own, during a check', () => {
  const OWN: [string, (c: TestClient, id: string) => Promise<unknown>, unknown[]][] = [
    [
      'a row picked',
      async (c, id) =>
        expect((await at(c, 'POST', id, '/posting', { posting: posting() })).statusCode).toBe(200),
      ['confirmed', null],
    ],
    [
      'text pasted',
      async (c, id) =>
        expect((await at(c, 'POST', id, '/posting', { text: 'Pasted.' })).statusCode).toBe(200),
      ['confirmed', null],
    ],
    [
      'a confirm',
      async (c, id) => expect((await at(c, 'POST', id, '/posting/confirm')).statusCode).toBe(200),
      ['confirmed', 'user_confirmed'],
    ],
  ];
  it.each(OWN)('%s stands, whatever the check found', async (_what, act, state) => {
    for (const found of [[posting()], [posting({ title: 'Chef' })]]) {
      const { app, a } = await boot();
      const id = await seed(app, a, NONE);
      onBoard = found;
      let after: unknown;
      holds = [
        async () => {
          await act(a, id);
          after = await rowOf(app, id);
        },
      ];
      expect(await check(app, a, id)).toBe('superseded');
      expect(await rowOf(app, id)).toEqual(after);
      expect(await stateOf(app, id)).toEqual(state);
    }
  });

  // tl on #1087: landed before the loop reads the row, it is no "description kept" of the check's.
  it('a confirm while the model reads the page, their words saved first: nothing said', async () => {
    const { app, a } = await boot();
    const id = await seed(app, a, NONE);
    vi.mocked(runStructured).mockImplementation(async () => {
      await save(a, id, { descriptionMd: MINE });
      expect((await at(a, 'POST', id, '/posting/confirm')).statusCode).toBe(200);
      return { passages: [] };
    });
    expect(await check(app, a, id)).toBe('superseded');
    expect(await stateOf(app, id)).toEqual(['confirmed', 'user_confirmed']);
    expect(await entriesOf(app, id)).toEqual(['Posting confirmed by you']);
  });

  it('a confirm stands when the check fails', async () => {
    const { app, a } = await boot();
    const id = await seed(app, a, NONE);
    vi.mocked(runStructured).mockImplementation(async () => {
      expect((await at(a, 'POST', id, '/posting/confirm')).statusCode).toBe(200);
      throw new Error('the model fell over');
    });
    expect(await check(app, a, id)).toBe('superseded');
    expect(await stateOf(app, id)).toEqual(['confirmed', 'user_confirmed']);
    expect(await entriesOf(app, id)).toEqual(['Posting confirmed by you']);
  });

  it.each([
    ['being checked', {}],
    ['revived', NONE],
  ])('control: a check that fails alone says so (%s)', async (_what, from) => {
    const { app, a } = await boot();
    const id = await seed(app, a, from);
    vi.mocked(runStructured).mockRejectedValue(new Error('the model fell over'));
    expect(await check(app, a, id)).toBe('needs_review');
    expect(await stateOf(app, id)).toEqual(['needs_review', 'failed']);
  });

  it('control: a description saved is theirs, and said', async () => {
    for (const when of ['read', 'write']) {
      const { app, a } = await boot();
      const id = await seed(app, a);
      if (when === 'read') {
        holds = [() => save(a, id, { descriptionMd: MINE })];
        await check(app, a, id);
      } else {
        const pause = pauseAt('posting.confirm');
        await Promise.all([
          check(app, a, id),
          whileParked(pause, () => save(a, id, { descriptionMd: MINE })),
        ]);
      }
      expect(await stateOf(app, id)).toEqual(['needs_review', 'edited']);
      expect((await rowOf(app, id)).descriptionMd).toBe(MINE);
    }
  });

  it('control: a Find posting whose description changes meanwhile answers as before', async () => {
    const { app, a } = await boot();
    const id = await seed(app, a, NONE);
    const pause = pauseAt('posting.attach');
    const [outcome] = await Promise.all([
      find(a, id),
      whileParked(pause, () => save(a, id, { descriptionMd: MINE })),
    ]);
    expect(outcome).toBe('description_changed');
  });
});

describe('“edited” is said of the user’s own words alone', () => {
  it('a text of theirs, replaced by the board’s as they agreed, before it is said', async () => {
    const { app, a } = await boot();
    const id = await seed(app, a);
    holds = [() => save(a, id, { descriptionMd: MINE })];
    const pause = pauseAt('posting.leaveEdited');
    const [outcome] = await Promise.all([
      check(app, a, id),
      whileParked(pause, async () => {
        onBoard = [];
        expect(
          await rederive(a, id, { force: true, replaceDescription: descriptionFingerprint(MINE) }),
        ).toBe('capture_only');
      }),
    ]);
    expect(outcome).toBe('confirmed');
    expect(await stateOf(app, id)).toEqual(['confirmed', null]);
  });

  it('a check of a posting under their words, replaced before it is said', async () => {
    const { app, a } = await boot();
    const id = await seed(app, a, { descriptionMd: MINE });
    const pause = pauseAt('posting.flagEdited');
    const [outcome] = await Promise.all([
      check(app, a, id),
      whileParked(pause, async () => {
        onBoard = [];
        expect(
          await rederive(a, id, { force: true, replaceDescription: descriptionFingerprint(MINE) }),
        ).toBe('capture_only');
        onBoard = [posting()];
      }),
    ]);
    expect(outcome).not.toBe('needs_review');
    await expectTrue(app, id);
  });

  it('a confirm before it is said stands', async () => {
    for (const point of ['posting.flagEdited', 'posting.leaveEdited']) {
      const { app, a } = await boot();
      const own = point === 'posting.flagEdited';
      const id = await seed(app, a, { ...NONE, ...(own ? { descriptionMd: MINE } : {}) });
      if (!own) holds = [() => save(a, id, { descriptionMd: MINE })];
      const pause = pauseAt(point);
      const [outcome] = await Promise.all([
        check(app, a, id),
        whileParked(pause, async () =>
          expect((await at(a, 'POST', id, '/posting/confirm')).statusCode).toBe(200),
        ),
      ]);
      expect(outcome).toBe('superseded');
      expect(await stateOf(app, id)).toEqual(['confirmed', 'user_confirmed']);
    }
  });
});

describe('a check whose first read fails', () => {
  const failing = () =>
    vi.mocked(getOpportunity).mockRejectedValueOnce(new Error('the database fell over'));

  it('says so of a posting that is being checked', async () => {
    const { app, a } = await boot();
    const id = await seed(app, a);
    failing();
    expect(await check(app, a, id)).toBe('needs_review');
    expect(await stateOf(app, id)).toEqual(['needs_review', 'failed']);
  });

  it.each([
    ['confirmed', 'user_confirmed'],
    ['confirmed', null],
    ['needs_review', 'none_found'],
  ])('and nothing of one that is %s / %s', async (postingState, postingStateDetail) => {
    const { app, a } = await boot();
    const id = await seed(app, a, { postingState, postingStateDetail });
    failing();
    expect(await check(app, a, id)).toBe('superseded');
    expect(await stateOf(app, id)).toEqual([postingState, postingStateDetail]);
  });
});

describe('what a search started beside', () => {
  const confirmByUser = (c: TestClient, id: string) => async () =>
    expect((await at(c, 'POST', id, '/posting/confirm')).statusCode).toBe(200);

  it.each(['a check', 'Find posting', 'Re-derive'])(
    '%s: a confirm by the user before it read the posting stands',
    async (who) => {
      const { app, a } = await boot();
      const id = await seed(app, a, NONE);
      const pause = pauseAt('posting.search');
      const run =
        who === 'a check'
          ? check(app, a, id)
          : who === 'Find posting'
            ? find(a, id)
            : rederive(a, id);
      const [outcome] = await Promise.all([run, whileParked(pause, confirmByUser(a, id))]);
      expect(outcome).toBe(
        who === 'a check'
          ? 'superseded'
          : who === 'Find posting'
            ? 'already_confirmed'
            : 'left_alone',
      );
      expect(await stateOf(app, id)).toEqual(['confirmed', 'user_confirmed']);
    },
  );

  it.each(['posting.attach', 'posting.confirm'])(
    'a confirm by the user at the write (%s) stands, and nothing else changed',
    async (point) => {
      const { app, a } = await boot();
      const id = await seed(app, a, NONE);
      const pause = pauseAt(point);
      const isCheck = point === 'posting.confirm';
      const [outcome] = await Promise.all([
        isCheck ? check(app, a, id) : find(a, id),
        whileParked(pause, confirmByUser(a, id)),
      ]);
      expect(outcome).toBe(isCheck ? 'superseded' : 'already_confirmed');
      expect(await stateOf(app, id)).toEqual(['confirmed', 'user_confirmed']);
      expect(await entriesOf(app, id)).toEqual(['Posting confirmed by you']);
    },
  );

  it('Re-derive, a confirm by the user at the write: left as it is', async () => {
    const { app, a } = await boot();
    const id = await seed(app, a, NONE);
    const pause = pauseAt('posting.confirm');
    const [outcome] = await Promise.all([
      rederive(a, id),
      whileParked(pause, confirmByUser(a, id)),
    ]);
    expect(outcome).toBe('left_alone');
    expect(await stateOf(app, id)).toEqual(['confirmed', 'user_confirmed']);
  });

  it('settled while the board is read: the model is not asked', async () => {
    const { app, a } = await boot();
    const id = await seed(app, a, NONE);
    holds = [confirmByUser(a, id)];
    expect(await check(app, a, id)).toBe('superseded');
    expect(runStructured).not.toHaveBeenCalled();
  });

  it('a careers link Greenhouse is asked about: no identity written once it is settled', async () => {
    const careers = 'https://careers.examplecorp.example/jobs?gh_jid=8136554';
    let asked = 0;
    const { app, a } = await boot();
    const id = await seed(app, a, { ...NONE, postingUrl: careers, descriptionMd: MINE });
    onBoard = [posting({ title: 'Chef' })];
    const job = (async () => {
      asked += 1;
      if (asked === 1)
        await app.db
          .update(opportunities)
          .set({ postingState: 'needs_review', postingStateDetail: 'no_board' })
          .where(eq(opportunities.id, id))
          .run();
      return { status: 200, headers: new Headers(), body: Buffer.from('{"id":8136554}') };
    }) as unknown as typeof safeFetch;
    greenhouse = job;
    expect(await find(a, id)).toBe('posting_settled');
    expect((await rowOf(app, id)).atsJobRef).toBeNull();
    expect(await stateOf(app, id)).toEqual(['needs_review', 'no_board']);
  });
});

describe('a text that does not stay', () => {
  it('changed by the system at each write: after three, said not to have finished', async () => {
    const { app, a } = await boot();
    const id = await seed(app, a);
    let n = 0;
    setRaceHook(async (point) => {
      if (point !== 'posting.confirm') return;
      n += 1;
      const text = `A system text ${n}.`;
      await app.db
        .update(opportunities)
        .set({ descriptionMd: text, descriptionFingerprint: descriptionFingerprint(text) })
        .where(eq(opportunities.id, id))
        .run();
    });
    expect(await check(app, a, id)).toBe('needs_review');
    setRaceHook(undefined);
    expect(n).toBe(3);
    expect(await stateOf(app, id)).toEqual(['needs_review', 'failed']);
    expect((await rowOf(app, id)).descriptionMd).toBe('A system text 3.');
  });

  it('the user’s, another each time it is to be said: after three, the same', async () => {
    const { app, a } = await boot();
    const id = await seed(app, a, { descriptionMd: MINE });
    let n = 0;
    setRaceHook(async (point) => {
      if (point !== 'posting.flagEdited') return;
      n += 1;
      await app.db
        .update(opportunities)
        .set({ descriptionMd: `${MINE} ${n}` })
        .where(eq(opportunities.id, id))
        .run();
    });
    expect(await check(app, a, id)).toBe('needs_review');
    setRaceHook(undefined);
    expect(n).toBe(3);
    expect(await stateOf(app, id)).toEqual(['needs_review', 'failed']);
    expect(boardReads).toBe(0);
  });
});

describe('which checks run', () => {
  it.each([null, 'user_confirmed'])(
    'one that starts on confirmed (%s) ends at once',
    async (detail) => {
      const { app, a } = await boot();
      const id = await seed(app, a, { postingState: 'confirmed', postingStateDetail: detail });
      const before = await rowOf(app, id);
      expect(await check(app, a, id)).toBe('confirmed');
      expect(boardReads).toBe(0);
      expect(await rowOf(app, id)).toEqual(before);
      expect(await entriesOf(app, id)).toEqual([]);
    },
  );

  it.each(['failed', 'none_found', 'ambiguous', 'no_board'])(
    'one revived on %s runs',
    async (detail) => {
      const { app, a } = await boot();
      const id = await seed(app, a, { postingState: 'needs_review', postingStateDetail: detail });
      expect(await check(app, a, id)).toBe('confirmed');
    },
  );
});

describe('a re-capture as a check ends', () => {
  const run = (app: FastifyInstance) =>
    runDueJobs(app.db, { services: { log: app.log, sourceFetch: fetch } as never });
  const unfinished = async (app: FastifyInstance) =>
    (await app.db.select().from(jobs).where(eq(jobs.kind, POSTING_RECONCILE_KIND)).all()).filter(
      (j) => j.status === 'pending' || j.status === 'running',
    );

  it.each([
    ['another flag', () => (onBoard = [])],
    ['a confirmation', () => undefined],
  ])('%s written, its job not done yet: it is checked again', async (what, arrange) => {
    const { app, a } = await boot();
    const id = await seed(app, a, { postingState: null });
    await capture(app, a);
    arrange();
    let landed = 0;
    setRaceHook(async (point) => {
      if (point !== 'posting.checked') return;
      landed += 1;
      if (landed === 1) {
        if (what === 'a confirmation')
          await app.db
            .update(opportunities)
            .set(NONE as never)
            .where(eq(opportunities.id, id))
            .run();
        await capture(app, a);
        onBoard = [posting()];
      }
    });
    await run(app);
    await run(app);
    setRaceHook(undefined);
    expect(landed).toBe(2);
    expect(await stateOf(app, id)).toEqual(['confirmed', null]);
    expect(await unfinished(app)).toEqual([]);
  });

  // tl on #1087: the capture's `searching` is written only over the state it read.
  it.each([
    ['Find posting attaches', 'attached', ['confirmed', null], ATTACHED],
    [
      'the user confirms',
      'user_confirmed',
      ['confirmed', 'user_confirmed'],
      'Posting confirmed by you',
    ],
  ])(
    '%s between a re-capture’s read and its write: it stands, and no check is queued',
    async (_what, act, state, entry) => {
      const { app, a } = await boot();
      const id = await seed(app, a, NONE);
      const pause = pauseAt('captureResolve.searching');
      await Promise.all([
        capture(app, a),
        whileParked(pause, async () => {
          if (act === 'attached') expect(await find(a, id)).toBe('attached');
          else expect((await at(a, 'POST', id, '/posting/confirm')).statusCode).toBe(200);
        }),
      ]);
      expect(await stateOf(app, id)).toEqual(state);
      expect(await unfinished(app)).toEqual([]);
      expect(await entriesOf(app, id)).toEqual([entry]);
    },
  );

  // tl on #1087: the capture's check was deduped onto this one, so this one leaves it to be run.
  it('a check started on searching, the link filled by a re-capture while it reads: the new link is checked next', async () => {
    const { app, a } = await boot();
    const id = await seed(app, a, { postingUrl: null });
    await enqueue(
      app.db,
      POSTING_RECONCILE_KIND,
      { opportunityId: id },
      { dedupeKey: `${POSTING_RECONCILE_KIND}:${id}`, userId: a.userId },
    );
    holds = [() => capture(app, a)];
    await run(app);
    await run(app);
    expect(boardReads).toBe(2);
    expect(await stateOf(app, id)).toEqual(['confirmed', null]);
    expect(await entriesOf(app, id)).toEqual([CONFIRMED]);
    expect(await unfinished(app)).toEqual([]);
    await run(app);
    expect(boardReads).toBe(2);
  });

  // Anything else is a change of the user's, and stops it as #892 says.
  it.each([
    [
      'a check revived, the link of a page it captured typed in where there was none',
      { postingState: 'needs_review', postingStateDetail: 'failed', postingUrl: null },
    ],
    ['a check started on searching, that link typed in over another', { postingUrl: OTHER_LINK }],
  ])('%s: stopped', async (_what, over) => {
    const { app, a } = await boot();
    const id = await seed(app, a, over);
    holds = [() => save(a, id, { postingUrl: LINK })];
    expect(await check(app, a, id)).toBe('needs_review');
    expect(await stateOf(app, id)).toEqual(['needs_review', 'failed']);
    expect(await entriesOf(app, id)).toEqual([STOPPED]);
  });

  it('the captured page’s link put in, and the posting settled before the stop: superseded', async () => {
    const { app, a } = await boot();
    const id = await seed(app, a, { postingUrl: null });
    holds = [() => capture(app, a)];
    const pause = pauseAt('posting.stopSearch');
    const [outcome] = await Promise.all([
      check(app, a, id),
      whileParked(pause, async () =>
        expect((await at(a, 'POST', id, '/posting', { text: 'Pasted.' })).statusCode).toBe(200),
      ),
    ]);
    expect(outcome).toBe('superseded');
    expect(await stateOf(app, id)).toEqual(['confirmed', null]);
  });

  it('a revived check that a re-capture overtook while it ran: it is checked again', async () => {
    const { app, a } = await boot();
    const id = await seed(app, a, { postingState: 'needs_review', postingStateDetail: 'failed' });
    await capture(app, a);
    await app.db
      .update(opportunities)
      .set({ postingState: 'needs_review', postingStateDetail: 'failed' })
      .where(eq(opportunities.id, id))
      .run();
    holds = [() => capture(app, a)];
    await run(app);
    await run(app);
    expect(await stateOf(app, id)).toEqual(['confirmed', null]);
    expect((await entriesOf(app, id)).filter((t) => t === CONFIRMED)).toHaveLength(1);
    expect(await unfinished(app)).toEqual([]);
  });

  // However a check ends, the posting is not left `searching`: so what is queued once it is done cannot go
  // round.
  const OUTCOMES: [
    string,
    (app: FastifyInstance, c: TestClient, id: string) => Promise<unknown>,
  ][] = [
    ['confirmed', async () => undefined],
    [
      'several',
      async () =>
        (onBoard = [
          posting({ title: `${TITLE}, A` }),
          posting({ title: `${TITLE}, B`, externalId: '2', postingUrl: `${JOB}2` }),
        ]),
    ],
    ['none', async () => (onBoard = [])],
    [
      'no board',
      async (app) => await app.db.update(companies).set({ atsKind: null, atsRef: null }).run(),
    ],
    ['unreachable', async () => (holds = [() => Promise.reject(new Error('no answer'))])],
    ['edited before', async (_app, c, id) => await save(c, id, { descriptionMd: MINE })],
    [
      'edited meanwhile',
      async (_app, c, id) => (holds = [() => save(c, id, { descriptionMd: MINE })]),
    ],
    ['stopped', async (_app, c, id) => (holds = [() => save(c, id, { title: 'Another Title' })])],
    [
      'failed',
      async () => vi.mocked(runStructured).mockRejectedValue(new Error('the model fell over')),
    ],
    [
      'superseded',
      async (_app, c, id) =>
        (holds = [
          async () =>
            expect((await at(c, 'POST', id, '/posting', { text: 'Pasted.' })).statusCode).toBe(200),
        ]),
    ],
    [
      'settled before it',
      async (app, _c, id) =>
        await app.db
          .update(opportunities)
          .set({ postingState: 'confirmed' })
          .where(eq(opportunities.id, id))
          .run(),
    ],
    [
      'gone',
      async (_app, c, id) =>
        (holds = [async () => expect((await at(c, 'DELETE', id, '')).statusCode).toBe(204)]),
    ],
  ];
  it.each(OUTCOMES)(
    '%s: one check, and the posting is not left searching',
    async (what, arrange) => {
      const { app, a } = await boot();
      const id = await seed(app, a, { postingState: null });
      await capture(app, a);
      await arrange(app, a, id);
      await run(app);
      await run(app);
      const checks = await app.db
        .select()
        .from(jobs)
        .where(eq(jobs.kind, POSTING_RECONCILE_KIND))
        .all();
      expect(checks.map((j) => j.status)).toEqual(['done']);
      const row = await app.db.select().from(opportunities).where(eq(opportunities.id, id)).get();
      if (what === 'gone') expect(row).toBeUndefined();
      else expect(row?.postingState).not.toBe('searching');
    },
  );

  it('control: with none, nothing more is queued', async () => {
    const { app, a } = await boot();
    const id = await seed(app, a, { postingState: null });
    await capture(app, a);
    await run(app);
    expect(await stateOf(app, id)).toEqual(['confirmed', null]);
    const checks = await app.db
      .select()
      .from(jobs)
      .where(eq(jobs.kind, POSTING_RECONCILE_KIND))
      .all();
    expect(checks).toHaveLength(1);
    expect(boardReads).toBe(1);
  });
});

it.each(['delete', 'merge'])('a %s as a dead check is settled is no error', async (how) => {
  const { app, a } = await boot();
  const id = await seed(app, a);
  const into = (
    await createOpportunity(app.db, ctxOf(a), {
      companyName: 'Example Corp',
      title: 'Another Role',
      sourceKind: 'manual',
    })
  ).id;
  const pause = pauseAt('postingChecks.settled');
  await Promise.all([
    settleUnfinishedCheck(app.db, ctxOf(a), id),
    whileParked(pause, async () => {
      const res =
        how === 'delete'
          ? await at(a, 'DELETE', id, '')
          : await at(a, 'POST', into, '/merge', { otherId: id });
      expect(res.statusCode, res.body).toBeLessThan(300);
    }),
  ]);
  expect(await entriesOf(app, into)).not.toContain('Posting check failed');
});
