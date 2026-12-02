import { ATS_DETECT_KIND } from '../src/lib/atsDetect';
import { onSlowTransaction } from '../src/db/gate';
import { AiUnavailableError, runStructured } from '@opportun/ai';
import { newId } from '@opportun/core';
import { and, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  activities,
  communications,
  companies,
  jobs,
  opportunities,
  roleTargets,
} from '../src/db/schema';
import {
  anchorsOf,
  bestTitleMatch,
  candidateDomains,
  careersLink,
  dollarAmounts,
  enrichOpportunity,
  getPage,
  OPPORTUNITY_ENRICH_KIND,
  pageNamesCompany,
  senderDomain,
} from '../src/jobs/opportunityEnrich';
import { reconcilePosting } from '../src/jobs/postingReconcile';
import { HttpError } from '../src/lib/errors';
import { descriptionFingerprint } from '../src/lib/postingFingerprint';
import { createSafeFetch } from '../src/lib/safeFetch';
import type { UserCtx } from '../src/repos/base';
import { createOpportunity, getOpportunity, updateOpportunity } from '../src/repos/opportunities';
import { useApi } from './api';
import { testDialect } from './db';
import type { TestClient } from './isolation';
import { pauseAt, whileParked } from './race';

// The AI router is mocked; the default behaves like "no key": raw text becomes the description.
vi.mock('@opportun/ai', async (importOriginal) => {
  const real = await importOriginal<typeof import('@opportun/ai')>();
  return { ...real, runStructured: vi.fn() };
});

// As it is, but for a test that has it fail.
vi.mock('../src/repos/opportunities', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/repos/opportunities')>();
  return { ...real, updateOpportunity: vi.fn(real.updateOpportunity) };
});

const boot = useApi();

beforeEach(() => {
  vi.mocked(runStructured).mockReset();
  vi.mocked(runStructured).mockRejectedValue(new AiUnavailableError('no_key'));
});

const PUBLIC_IP = ['93.184.216.34'];

/** A safeFetch over a URL -> body map; unmapped URLs 404, unmapped hosts fail DNS. */
function net(routes: Record<string, string>) {
  const hosts = new Set(Object.keys(routes).map((u) => new URL(u).hostname));
  hosts.add('boards-api.greenhouse.io');
  hosts.add('api.lever.co');
  hosts.add('api.ashbyhq.com');
  const requested: string[] = [];
  const fetch = createSafeFetch({
    now: () => 0,
    sleep: async () => undefined,
    resolve: async (host) => {
      if (!hosts.has(host)) throw new Error(`no dns entry for ${host}`);
      return PUBLIC_IP;
    },
    request: async (target) => {
      requested.push(target.url.href);
      const body = new Map(Object.entries(routes)).get(target.url.href);
      return {
        status: body === undefined ? 404 : 200,
        headers: { 'content-type': 'text/html' },
        body: (async function* () {
          if (body !== undefined) yield Buffer.from(body);
        })(),
      };
    },
  });
  return { fetch, requested };
}

function ctxOf(c: TestClient): UserCtx {
  return { userId: c.userId, isAdmin: false };
}

async function outreachOpportunity(
  app: FastifyInstance,
  c: TestClient,
  companyName: string,
  title: string,
): Promise<string> {
  const opp = await createOpportunity(app.db, ctxOf(c), {
    companyName,
    title,
    sourceKind: 'communication',
  });
  return opp.id;
}

async function notesOf(
  app: FastifyInstance,
  oppId: string,
): Promise<{ title: string; bodyMd: string | null }[]> {
  return await app.db
    .select({ title: activities.title, bodyMd: activities.bodyMd })
    .from(activities)
    .where(and(eq(activities.opportunityId, oppId), eq(activities.kind, 'note')))
    .all();
}

async function oppRow(app: FastifyInstance, id: string) {
  return (await app.db.select().from(opportunities).where(eq(opportunities.id, id)).get())!;
}

const HOME = `<html><body>Initech Labs builds billing software.
  <a href="/careers">Careers</a></body></html>`;
const CAREERS = `<html><body><h1>Open positions</h1>
  <a href="/job/staff-platform-engineer/">Staff Platform Engineer</a>
  <a href="/job/office-coordinator/">Office Coordinator</a></body></html>`;
const POSTING = `<html><body><h1>Staff Platform Engineer</h1>
  <p>Remote (US). Build the billing platform. Salary $230,000.</p></body></html>`;

// Regression fixture for issue #238: a careers page shaped like github.careers, whose <head>
// embeds an ATS i18n bundle in a <script>. The bundle's values are themselves complete HTML
// documents (email templates), so the raw page contains several "</head>" substrings before the
// one that actually closes the page's own <head> -- the shape that broke the Gmail adapter's
// htmlToText, which searches the whole document for the first literal "</head>" rather than
// tracking nesting.
const ATS_I18N_BUNDLE = JSON.stringify({
  RESUME_ERROR: 'There was an error uploading your resume.',
  EASYAPPLY_EMAIL:
    '<!DOCTYPE html><html><head><meta charset="utf-8"></head><body><p>Hi, Thanks for starting your application to {{companyName}}</p></body></html>',
  REFERRAL_FAQ_EMAIL: '<html><head></head><body>Referral FAQ text, not the job.</body></html>',
});
const ATS_POSTING = `<!DOCTYPE html><html><head><meta charset="utf-8" />
<script>window.i18n = ${ATS_I18N_BUNDLE};</script>
</head><body><h1>Staff Platform Engineer</h1>
<p>Remote (US). Build the billing platform. Salary $230,000.</p></body></html>`;

describe('helpers', () => {
  it('senderDomain keeps a company domain, drops platforms, reads the LAST address', () => {
    expect(senderDomain('"Dana" <recruiter@northwind.example>')).toBe('northwind.example');
    expect(senderDomain('"Dana" <inmail-hit-reply@linkedin.com>')).toBeNull();
    // Indeed comes from PAGE_FETCH_PROHIBITED_HOSTS now, not a literal here (issue #75).
    expect(senderDomain('Indeed <alert@indeed.com>')).toBeNull();
    expect(senderDomain('Indeed <alert@match.indeed.com>')).toBeNull();
    expect(senderDomain('"spoof@real.com" <blast@hire.lever.co>')).toBeNull();
    expect(senderDomain('"a@fake.com" <real@initech.com>')).toBe('initech.com');
    expect(senderDomain('no address at all')).toBeNull();
  });

  it('candidateDomains puts the sender first and derives from the cleaned name', () => {
    expect(candidateDomains('Initech, Inc.', 'mail.initech.dev')).toEqual([
      'mail.initech.dev',
      'initech.com',
      'initech.co',
      'initech.io',
      'initech.ai',
    ]);
    expect(candidateDomains('AB', null)).toEqual([]);
  });

  describe('pageNamesCompany (issue #269: a wrong link is worse than no link)', () => {
    it('never matches a short name embedded inside an unrelated word', () => {
      // The exact collisions #269 found live: a bare substring search over raw HTML matched
      // these, because "enjoy", "wizard" and "advantage" all contain the shorter string.
      expect(pageNamesCompany('<body>Enjoy our product!</body>', 'Joy')).toBe(false);
      expect(pageNamesCompany('<body>Meet our wizard support team.</body>', 'Wiz')).toBe(false);
      expect(pageNamesCompany('<body>We give you the advantage in security.</body>', 'Vanta')).toBe(
        false,
      );
    });

    it('matches a short name that appears as its own word', () => {
      expect(pageNamesCompany('<body>Vanta automates security compliance.</body>', 'Vanta')).toBe(
        true,
      );
      expect(pageNamesCompany('<body><h1>Joy</h1> makes scheduling fun.</body>', 'Joy')).toBe(true);
    });

    it('never reads markup, class names or URLs as the company name appearing', () => {
      // The #238 shape: the only occurrence of "vanta" is inside a script's JSON, not the
      // page's own visible content.
      const html =
        '<html><head><script>window.data = {"internalKey":"vanta-build-id-8213"}</script></head>' +
        '<body class="theme-vanta-ui"><a href="/vanta-careers">Careers</a>' +
        '<p>We help companies pass audits faster.</p></body></html>';
      expect(pageNamesCompany(html, 'Vanta')).toBe(false);
    });

    it('a declared title or site-name matching exactly counts even for a short or numeric name', () => {
      // "F5" and "C1" (both two characters) can never clear the word-boundary floor on body
      // text alone, so without this path they would never verify at all (#269's other failure).
      expect(pageNamesCompany('<html><head><title>F5</title></head></html>', 'F5')).toBe(true);
      expect(
        pageNamesCompany('<html><head><title>F5, Inc. | Official Site</title></head></html>', 'F5'),
      ).toBe(true);
      expect(
        pageNamesCompany(
          '<html><head><meta property="og:site_name" content="C1"></head></html>',
          'C1',
        ),
      ).toBe(true);
      // An unrelated declared field of the same short length is not a match.
      expect(pageNamesCompany('<html><head><title>F6</title></head></html>', 'F5')).toBe(false);
    });

    it('a short/numeric name never verifies from body text alone, declared or not', () => {
      expect(
        pageNamesCompany('<body>Upgrade now: the F5 tier unlocks more storage.</body>', 'F5'),
      ).toBe(false);
    });

    it('an exact declared match is not fooled by a longer word containing the name', () => {
      // "advantage" is not a whole "|"-segment equal to "vanta", so it does not count even
      // though it contains the substring.
      expect(
        pageNamesCompany('<html><head><title>The Advantage Company</title></head></html>', 'Vanta'),
      ).toBe(false);
    });

    it('a multi-word name matches as a phrase, tolerant of punctuation between words', () => {
      expect(
        pageNamesCompany('<body>Acme Robotics builds the future.</body>', 'Acme Robotics'),
      ).toBe(true);
      expect(pageNamesCompany('<body>Acme-Robotics: careers</body>', 'Acme Robotics, Inc.')).toBe(
        true,
      );
      // Same words, wrong order: not a match.
      expect(pageNamesCompany('<body>Robotics by Acme</body>', 'Acme Robotics')).toBe(false);
    });

    it('a non-Latin name with no ASCII letters falls back to a literal substring check', () => {
      expect(pageNamesCompany('<body>甲骨文 provides cloud software.</body>', '甲骨文')).toBe(true);
      expect(pageNamesCompany('<body>A totally unrelated page.</body>', '甲骨文')).toBe(false);
      expect(pageNamesCompany('<html><head><title>甲骨文</title></head></html>', '甲骨文')).toBe(
        true,
      );
    });
  });

  it('dollarAmounts reads commas, k-suffixes and bounds', () => {
    expect(dollarAmounts('Compensation: $150,000 annually')).toEqual([150_000]);
    expect(dollarAmounts('from 150k to 180k')).toEqual([150_000, 180_000]);
    expect(dollarAmounts('5 roles, 401k match, est. 1999')).toEqual([401_000]);
  });

  it('anchors resolve relative urls and bestTitleMatch also reads url slugs', () => {
    const anchors = anchorsOf(CAREERS, 'https://initech.com/careers');
    expect(anchors[0]).toEqual({
      url: 'https://initech.com/job/staff-platform-engineer/',
      text: 'Staff Platform Engineer',
    });
    const best = bestTitleMatch(
      [{ url: 'https://initech.com/job/staff-platform-engineer/', text: 'Apply now' }],
      'Staff Platform Engineer',
    );
    expect(best?.url).toBe('https://initech.com/job/staff-platform-engineer/');
    expect(bestTitleMatch(anchors, 'VP of Sales')).toBeNull();
    expect(careersLink(anchorsOf(HOME, 'https://initech.com/'))).toBe(
      'https://initech.com/careers',
    );
  });
});

describe('enrichOpportunity', () => {
  it('finds the careers page from the company name, matches the posting and fills the record', async () => {
    const { app, a } = await boot();
    const id = await outreachOpportunity(app, a, 'Initech Labs', 'Staff Platform Engineer');
    const { fetch } = net({
      'https://initechlabs.com/': HOME,
      'https://initechlabs.com/careers': CAREERS,
      'https://initechlabs.com/job/staff-platform-engineer/': POSTING,
    });
    const outcome = await enrichOpportunity(app.db, ctxOf(a), fetch, id);
    expect(outcome).toEqual({
      outcome: 'enriched',
      postingUrl: 'https://initechlabs.com/job/staff-platform-engineer/',
    });
    const opp = await oppRow(app, id);
    expect(opp.postingUrl).toBe('https://initechlabs.com/job/staff-platform-engineer/');
    expect(opp.descriptionMd).toContain('Build the billing platform');
    // The discovered careers page lands on the company and queues the regular ATS detection.
    const company = (await app.db
      .select()
      .from(companies)
      .where(eq(companies.id, opp.companyId))
      .get())!;
    expect(company.careersUrl).toBe('https://initechlabs.com/careers');
    const detect = await app.db.select().from(jobs).where(eq(jobs.kind, ATS_DETECT_KIND)).all();
    expect(detect).toHaveLength(1);
    expect((await notesOf(app, id))[0]?.title).toBe('Posting details filled from the careers page');
  });

  it('a careers page whose <head> script embeds JSON with several </head> strings still yields the real description (issue #238)', async () => {
    const { app, a } = await boot();
    const id = await outreachOpportunity(app, a, 'Initech Labs', 'Staff Platform Engineer');
    const { fetch } = net({
      'https://initechlabs.com/': HOME,
      'https://initechlabs.com/careers': CAREERS,
      'https://initechlabs.com/job/staff-platform-engineer/': ATS_POSTING,
    });
    const outcome = await enrichOpportunity(app.db, ctxOf(a), fetch, id);
    expect(outcome).toEqual({
      outcome: 'enriched',
      postingUrl: 'https://initechlabs.com/job/staff-platform-engineer/',
    });
    const opp = await oppRow(app, id);
    expect(opp.descriptionMd).toContain('Build the billing platform');
    expect(opp.descriptionMd).not.toContain('RESUME_ERROR');
    expect(opp.descriptionMd).not.toContain('Thanks for starting your application');
    expect(opp.descriptionMd).not.toContain('Referral FAQ');
    expect(opp.descriptionMd?.length).toBeLessThan(500);
  });

  it('an AI extraction that runs but returns no usable description leaves the note, not raw text (issue #238)', async () => {
    const { app, a } = await boot();
    const id = await outreachOpportunity(app, a, 'Initech Labs', 'Staff Platform Engineer');
    vi.mocked(runStructured).mockResolvedValue({
      companyName: 'Initech Labs',
      title: 'Staff Platform Engineer',
      location: null,
      remote: null,
      compNote: null,
      descriptionMd: '',
      postingUrl: null,
    });
    const { fetch } = net({
      'https://initechlabs.com/': HOME,
      'https://initechlabs.com/careers': CAREERS,
      'https://initechlabs.com/job/staff-platform-engineer/': POSTING,
    });
    const outcome = await enrichOpportunity(app.db, ctxOf(a), fetch, id);
    expect(outcome).toEqual({
      outcome: 'no_match',
      careersUrl: 'https://initechlabs.com/careers',
    });
    const opp = await oppRow(app, id);
    expect(opp.descriptionMd).toBeNull();
    expect((await notesOf(app, id))[0]?.title).toBe('Posting found but not readable');
    expect((await notesOf(app, id))[0]?.bodyMd).toContain('could not be parsed');
  });

  it('a non-HTML response body is never stored verbatim as the description (issue #238)', async () => {
    const { app, a } = await boot();
    const id = await outreachOpportunity(app, a, 'Initech Labs', 'Staff Platform Engineer');
    const { fetch } = net({
      'https://initechlabs.com/': HOME,
      'https://initechlabs.com/careers': CAREERS,
      'https://initechlabs.com/job/staff-platform-engineer/': JSON.stringify({
        error: 'not_found',
        RESUME_ERROR: 'There was an error uploading your resume.',
      }),
    });
    const outcome = await enrichOpportunity(app.db, ctxOf(a), fetch, id);
    expect(outcome).toEqual({
      outcome: 'no_match',
      careersUrl: 'https://initechlabs.com/careers',
    });
    const opp = await oppRow(app, id);
    expect(opp.descriptionMd).toBeNull();
    expect((await notesOf(app, id))[0]?.title).toBe('Posting found but not readable');
  });

  it('rejects a candidate domain whose homepage never names the company', async () => {
    const { app, a } = await boot();
    const id = await outreachOpportunity(app, a, 'Initech Labs', 'Staff Platform Engineer');
    const { fetch } = net({
      'https://initechlabs.com/': '<html><body>Parked domain for sale</body></html>',
    });
    const outcome = await enrichOpportunity(app.db, ctxOf(a), fetch, id);
    expect(outcome).toEqual({ outcome: 'no_careers_page' });
    expect((await oppRow(app, id)).descriptionMd).toBeNull();
    expect((await notesOf(app, id))[0]?.title).toBe('Posting details not found automatically');
    expect((await notesOf(app, id))[0]?.bodyMd).toContain('Capture posting');
  });

  it('walks a homepage careers link when no common path answers', async () => {
    const { app, a } = await boot();
    const id = await outreachOpportunity(app, a, 'Initech Labs', 'Staff Platform Engineer');
    const home = `<html><body>Initech Labs. <a href="/team/openings">Join the team</a></body></html>`;
    const { fetch } = net({
      'https://initechlabs.com/': home,
      'https://initechlabs.com/team/openings': CAREERS,
      'https://initechlabs.com/job/staff-platform-engineer/': POSTING,
    });
    const outcome = await enrichOpportunity(app.db, ctxOf(a), fetch, id);
    expect(outcome).toMatchObject({ outcome: 'enriched' });
  });

  it('reads sender-domain outreach and an ATS board linked from the careers page', async () => {
    const { app, a } = await boot();
    const id = await outreachOpportunity(app, a, 'Initech Labs', 'Staff Platform Engineer');
    await app.db
      .insert(communications)
      .values({
        id: newId(),
        userId: a.userId,
        channel: 'gmail',
        externalId: 'ext-enrich-1',
        from: '"Recruiter" <talent@initechhq.dev>',
        to: ['me@example.com'],
        sentAt: 1,
        opportunityId: id,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    const board = JSON.stringify({
      jobs: [
        {
          title: 'Staff Platform Engineer',
          absolute_url: 'https://boards.greenhouse.io/initech/jobs/123',
        },
      ],
    });
    const { fetch } = net({
      'https://initechhq.dev/': '<html><body>Initech Labs hiring</body></html>',
      'https://initechhq.dev/careers':
        '<html><body>Open positions: <a href="https://boards.greenhouse.io/initech">All jobs</a></body></html>',
      'https://boards-api.greenhouse.io/v1/boards/initech/jobs': board,
      'https://boards.greenhouse.io/initech/jobs/123': POSTING,
    });
    const outcome = await enrichOpportunity(app.db, ctxOf(a), fetch, id);
    expect(outcome).toEqual({
      outcome: 'enriched',
      postingUrl: 'https://boards.greenhouse.io/initech/jobs/123',
    });
  });

  // A careers page reached through the domain of the message's sender serves the opportunity
  // that message created; the company's own record is set only from its name or by the user.
  describe('a careers page found through the sender of a message', () => {
    async function fromSender(app: FastifyInstance, c: TestClient, from: string) {
      const id = await outreachOpportunity(app, c, 'Initech Labs', 'Staff Platform Engineer');
      await app.db
        .insert(communications)
        .values({
          id: newId(),
          userId: c.userId,
          channel: 'gmail',
          externalId: `ext-${newId()}`,
          from,
          to: ['me@example.com'],
          sentAt: 1,
          opportunityId: id,
          createdAt: 1,
          updatedAt: 1,
        })
        .run();
      return id;
    }
    const board = JSON.stringify({
      jobs: [
        {
          title: 'Staff Platform Engineer',
          absolute_url: 'https://boards.greenhouse.io/initech/jobs/123',
        },
      ],
    });
    const companyOf = async (app: FastifyInstance, oppId: string) =>
      (await app.db
        .select()
        .from(companies)
        .where(eq(companies.id, (await oppRow(app, oppId)).companyId))
        .get())!;

    it('is used for that opportunity, and the company keeps its careers page and its board', async () => {
      const { app, a } = await boot();
      const id = await fromSender(app, a, '"Recruiter" <talent@initechhq.dev>');
      const { fetch } = net({
        'https://initechhq.dev/': '<html><body>Initech Labs hiring</body></html>',
        'https://initechhq.dev/careers':
          '<html><body>Open positions: <a href="https://boards.greenhouse.io/initech">All jobs</a></body></html>',
        'https://boards-api.greenhouse.io/v1/boards/initech/jobs': board,
        'https://boards.greenhouse.io/initech/jobs/123': POSTING,
      });
      const outcome = await enrichOpportunity(app.db, ctxOf(a), fetch, id);
      expect(outcome).toEqual({
        outcome: 'enriched',
        postingUrl: 'https://boards.greenhouse.io/initech/jobs/123',
      });
      expect((await oppRow(app, id)).descriptionMd).toContain('Build the billing platform');
      expect((await companyOf(app, id)).careersUrl).toBeNull();
      expect(
        await app.db.select().from(jobs).where(eq(jobs.kind, ATS_DETECT_KIND)).all(),
      ).toHaveLength(0);
    });

    it('is not used when the message was rejected', async () => {
      const { app, a } = await boot();
      const id = await fromSender(app, a, '"Recruiter" <talent@initechhq.dev>');
      await app.db
        .update(communications)
        .set({ rejectedAt: 1, rejectionReason: 'spam' })
        .where(eq(communications.opportunityId, id));
      const { fetch, requested } = net({
        'https://initechhq.dev/': '<html><body>Initech Labs hiring</body></html>',
      });
      await enrichOpportunity(app.db, ctxOf(a), fetch, id);
      expect(requested.filter((u) => u.includes('initechhq.dev'))).toEqual([]);
    });

    it('a sender on a domain the company name gives is no different from that domain itself', async () => {
      const { app, a } = await boot();
      const id = await fromSender(app, a, '"Recruiter" <talent@initechlabs.com>');
      const { fetch } = net({
        'https://initechlabs.com/': HOME,
        'https://initechlabs.com/careers': CAREERS,
        'https://initechlabs.com/job/staff-platform-engineer/': POSTING,
      });
      const outcome = await enrichOpportunity(app.db, ctxOf(a), fetch, id);
      expect(outcome).toMatchObject({ outcome: 'enriched' });
      expect((await companyOf(app, id)).careersUrl).toBe('https://initechlabs.com/careers');
      expect(
        await app.db.select().from(jobs).where(eq(jobs.kind, ATS_DETECT_KIND)).all(),
      ).toHaveLength(1);
    });

    // What is saved is what would be saved with no message: the first page the name-derived
    // domains give, in their own order. A sender on one of them only takes that domain's place.
    it('a sender on a later name-derived domain does not go first: the first one is saved', async () => {
      const { app, a } = await boot();
      const id = await fromSender(app, a, '"Recruiter" <talent@initechlabs.io>');
      const { fetch } = net({
        'https://initechlabs.io/': '<html><body>Initech Labs hiring</body></html>',
        'https://initechlabs.io/careers':
          '<html><body>Open positions: <a href="https://boards.greenhouse.io/initech">All jobs</a></body></html>',
        'https://boards-api.greenhouse.io/v1/boards/initech/jobs': board,
        'https://boards.greenhouse.io/initech/jobs/123': POSTING,
        'https://initechlabs.com/': HOME,
        'https://initechlabs.com/careers': CAREERS,
        'https://initechlabs.com/job/staff-platform-engineer/': POSTING,
      });
      await enrichOpportunity(app.db, ctxOf(a), fetch, id);
      expect((await companyOf(app, id)).careersUrl).toBe('https://initechlabs.com/careers');
      expect(
        await app.db.select().from(jobs).where(eq(jobs.kind, ATS_DETECT_KIND)).all(),
      ).toHaveLength(1);
    });

    it('a sender on a later name-derived domain, with no earlier one answering, is saved as it would be', async () => {
      const { app, a } = await boot();
      const id = await fromSender(app, a, '"Recruiter" <talent@initechlabs.io>');
      const { fetch } = net({
        'https://initechlabs.io/': HOME,
        'https://initechlabs.io/careers': CAREERS,
        'https://initechlabs.io/job/staff-platform-engineer/': POSTING,
      });
      await enrichOpportunity(app.db, ctxOf(a), fetch, id);
      expect((await companyOf(app, id)).careersUrl).toBe('https://initechlabs.io/careers');
    });

    it('a sender on a subdomain of a name-derived domain is a sender page: not saved', async () => {
      const { app, a } = await boot();
      const id = await fromSender(app, a, '"Recruiter" <talent@jobs.initechlabs.com>');
      const { fetch } = net({
        'https://jobs.initechlabs.com/': HOME,
        'https://jobs.initechlabs.com/careers': CAREERS,
        'https://jobs.initechlabs.com/job/staff-platform-engineer/': POSTING,
      });
      const outcome = await enrichOpportunity(app.db, ctxOf(a), fetch, id);
      expect(outcome).toMatchObject({ outcome: 'enriched' });
      expect((await companyOf(app, id)).careersUrl).toBeNull();
      expect(
        await app.db.select().from(jobs).where(eq(jobs.kind, ATS_DETECT_KIND)).all(),
      ).toHaveLength(0);
    });
  });

  it('a Workday job link on the careers page is read from the CXS detail, not its JS shell', async () => {
    const { app, a } = await boot();
    const id = await outreachOpportunity(
      app,
      a,
      'Initech Labs',
      'Principal Product Manager - AURL - Web Protection (CDSS)',
    );
    const link =
      'https://globexnetworks.wd5.myworkdayjobs.com/globexexternalcareers/job/Santa-Clara-CA/Principal-Product-Manager---AURL---Web-Protection--CDSS-_JR-000001';
    const detail =
      'https://globexnetworks.wd5.myworkdayjobs.com/wday/cxs/globexnetworks/globexexternalcareers/job/Santa-Clara-CA/Principal-Product-Manager---AURL---Web-Protection--CDSS-_JR-000001';
    const { fetch, requested } = net({
      'https://initechlabs.com/': HOME,
      'https://initechlabs.com/careers': `<html><body>Open positions: <a href="${link}/apply">Principal Product Manager - AURL - Web Protection (CDSS)</a></body></html>`,
      // The rendered Workday page is a JavaScript shell: only site chrome.
      [`${link}/apply`]: '<html><body><div id="root"></div>Skip to main content</body></html>',
      [detail]: JSON.stringify({
        jobPostingInfo: {
          title: 'Principal Product Manager - AURL - Web Protection (CDSS)',
          jobDescription: '<p>Own the <b>web protection</b> roadmap.</p>',
          jobReqId: 'JR-000001',
        },
      }),
    });
    const outcome = await enrichOpportunity(app.db, ctxOf(a), fetch, id);
    expect(outcome).toEqual({ outcome: 'enriched', postingUrl: `${link}/apply` });
    expect((await oppRow(app, id)).descriptionMd).toContain('Own the web protection roadmap.');
    expect(requested).toContain(detail);
    expect(requested).not.toContain(`${link}/apply`);
  });

  it('a protocol-relative Workday link from a board API degrades to the note, not a job failure', async () => {
    const { app, a } = await boot();
    const id = await outreachOpportunity(app, a, 'Initech Labs', 'Staff Platform Engineer');
    const board = JSON.stringify({
      jobs: [
        {
          title: 'Staff Platform Engineer',
          absolute_url:
            '//globexnetworks.wd5.myworkdayjobs.com/globexexternalcareers/job/Remote/Staff-Platform-Engineer_JR-1',
        },
      ],
    });
    const { fetch } = net({
      'https://initechlabs.com/': HOME,
      'https://initechlabs.com/careers':
        '<html><body>Open positions: <a href="https://boards.greenhouse.io/initech">All jobs</a></body></html>',
      'https://boards-api.greenhouse.io/v1/boards/initech/jobs': board,
    });
    const outcome = await enrichOpportunity(app.db, ctxOf(a), fetch, id);
    expect(outcome).toMatchObject({ outcome: 'no_match' });
    expect((await oppRow(app, id)).descriptionMd).toBeNull();
    expect((await notesOf(app, id))[0]?.title).toBe('Posting found but not readable');
  });

  it('a posting link to indeed.com is never fetched: the job leaves its usual note (issue #75)', async () => {
    const { app, a } = await boot();
    const id = await outreachOpportunity(app, a, 'Initech Labs', 'Staff Platform Engineer');
    const indeedPosting = 'https://www.indeed.com/viewjob?jk=00000000deadbeef';
    // The Indeed URL is routed and answers with a readable posting, so only the rule can stop it.
    const { fetch, requested } = net({
      'https://initechlabs.com/': HOME,
      'https://initechlabs.com/careers': `<html><body><h1>Open positions</h1>
        <a href="${indeedPosting}">Staff Platform Engineer</a></body></html>`,
      [indeedPosting]: POSTING,
    });
    const outcome = await enrichOpportunity(app.db, ctxOf(a), fetch, id);
    expect(outcome).toEqual({ outcome: 'no_match', careersUrl: 'https://initechlabs.com/careers' });
    // Only the company's own host was contacted: nothing went to Indeed.
    expect(new Set(requested.map((u) => new URL(u).hostname))).toEqual(
      new Set(['initechlabs.com']),
    );
    expect(requested).not.toContain(indeedPosting);
    const opp = await oppRow(app, id);
    expect(opp.descriptionMd).toBeNull();
    // The Indeed link is not a candidate at all, so the page lists no match for the title.
    expect((await notesOf(app, id))[0]).toMatchObject({
      title: 'Posting not matched on the careers page',
    });
  });

  it('an Indeed posting link is not a candidate: a board listing the same title wins (issue #75)', async () => {
    const { app, a } = await boot();
    const id = await outreachOpportunity(app, a, 'Initech Labs', 'Staff Platform Engineer');
    const indeedPosting = 'https://www.indeed.com/viewjob?jk=00000000deadbeef';
    const board = JSON.stringify({
      jobs: [
        {
          title: 'Staff Platform Engineer',
          absolute_url: 'https://boards.greenhouse.io/initech/jobs/123',
        },
      ],
    });
    // The page's own link for the title points to Indeed and comes first, so with equal scores it
    // would be the match; the board embedded on the same page lists the same role.
    const { fetch, requested } = net({
      'https://initechlabs.com/': HOME,
      'https://initechlabs.com/careers': `<html><body><h1>Open positions</h1>
        <a href="${indeedPosting}">Staff Platform Engineer</a>
        <a href="https://boards.greenhouse.io/initech">All jobs</a></body></html>`,
      'https://boards-api.greenhouse.io/v1/boards/initech/jobs': board,
      'https://boards.greenhouse.io/initech/jobs/123': POSTING,
      [indeedPosting]: POSTING,
    });
    const outcome = await enrichOpportunity(app.db, ctxOf(a), fetch, id);
    expect(outcome).toEqual({
      outcome: 'enriched',
      postingUrl: 'https://boards.greenhouse.io/initech/jobs/123',
    });
    expect(requested).not.toContain(indeedPosting);
    expect((await oppRow(app, id)).descriptionMd).toContain('Build the billing platform');
  });

  it('an Indeed "Jobs" link on the homepage is not taken for the careers page (issue #75)', async () => {
    const { app, a } = await boot();
    const id = await outreachOpportunity(app, a, 'Initech Labs', 'Staff Platform Engineer');
    const indeedCompany = 'https://www.indeed.com/cmp/Initech-Labs/jobs';
    const home = `<html><body>Initech Labs.
      <a href="${indeedCompany}">Jobs</a>
      <a href="/team/openings">Join the team</a></body></html>`;
    const { fetch, requested } = net({
      'https://initechlabs.com/': home,
      'https://initechlabs.com/team/openings': CAREERS,
      'https://initechlabs.com/job/staff-platform-engineer/': POSTING,
      [indeedCompany]: CAREERS,
    });
    const outcome = await enrichOpportunity(app.db, ctxOf(a), fetch, id);
    expect(outcome).toEqual({
      outcome: 'enriched',
      postingUrl: 'https://initechlabs.com/job/staff-platform-engineer/',
    });
    expect(requested).not.toContain(indeedCompany);
  });

  it('getPage returns null for indeed.com without a request, and still reads look-alikes (issue #75)', async () => {
    const { fetch, requested } = net({
      'https://www.indeed.com/viewjob?jk=00000000deadbeef': POSTING,
      'https://indeed.com/': POSTING,
      'https://notindeed.com/careers': CAREERS,
    });
    expect(await getPage(fetch, 'https://www.indeed.com/viewjob?jk=00000000deadbeef')).toBeNull();
    expect(await getPage(fetch, 'https://indeed.com/')).toBeNull();
    expect(requested).toEqual([]);
    expect((await getPage(fetch, 'https://notindeed.com/careers'))?.html).toBe(CAREERS);
    expect(requested).toEqual(['https://notindeed.com/careers']);
  });

  it('a careers page without the posting still persists (issue #260): no_match concedes the role may be unlisted, not that the page is wrong', async () => {
    const { app, a } = await boot();
    const id = await outreachOpportunity(app, a, 'Initech Labs', 'Principal Product Manager');
    const { fetch } = net({
      'https://initechlabs.com/': HOME,
      'https://initechlabs.com/careers': CAREERS,
    });
    const outcome = await enrichOpportunity(app.db, ctxOf(a), fetch, id);
    expect(outcome).toEqual({
      outcome: 'no_match',
      careersUrl: 'https://initechlabs.com/careers',
    });
    const opp = await oppRow(app, id);
    expect(opp.descriptionMd).toBeNull();
    expect((await notesOf(app, id))[0]?.bodyMd).toContain('Capture posting');
    // Issue #260: persisting the guess no longer waits on a posting match. detectAts() is the
    // real gate -- it makes a live round-trip to the actual ATS vendor and only ever records a
    // hit when real postings come back, so a wrong guess just lands on ats_kind 'none', the
    // same outcome a genuinely board-less company already gets. 86 of 132 enrich runs found a
    // careers page and only 7 were ever kept before this; this is why.
    const company = (await app.db
      .select()
      .from(companies)
      .where(eq(companies.id, opp.companyId))
      .get())!;
    expect(company.careersUrl).toBe('https://initechlabs.com/careers');
    expect(
      await app.db.select().from(jobs).where(eq(jobs.kind, ATS_DETECT_KIND)).all(),
    ).toHaveLength(1);
  });

  it('extracted pay below the compensation floor flags the source message for review', async () => {
    const { app, a } = await boot();
    const id = await outreachOpportunity(app, a, 'Initech Labs', 'Staff Platform Engineer');
    const commId = newId();
    const rejectedId = newId();
    await app.db
      .insert(communications)
      .values({
        id: rejectedId,
        userId: a.userId,
        channel: 'gmail',
        externalId: 'ext-enrich-rejected',
        from: '"R" <r@example.org>',
        to: [],
        sentAt: 2,
        opportunityId: id,
        needsReview: false,
        rejectedAt: 1,
        rejectionReason: 'spam',
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    await app.db
      .insert(communications)
      .values({
        id: commId,
        userId: a.userId,
        channel: 'gmail',
        externalId: 'ext-enrich-2',
        from: '"R" <r@example.org>',
        to: [],
        sentAt: 1,
        opportunityId: id,
        needsReview: false,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    await app.db
      .insert(roleTargets)
      .values({
        id: newId(),
        userId: a.userId,
        name: 'Staff+',
        titleFamily: 'Engineer',
        compMin: 210_000,
        currency: 'USD',
        active: true,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    vi.mocked(runStructured).mockResolvedValue({
      companyName: 'Initech Labs',
      title: 'Staff Platform Engineer',
      location: 'Springfield, VT',
      remote: 'onsite',
      compNote: '$150,000 annually',
      descriptionMd: 'Full posting text.',
      postingUrl: null,
    });
    const { fetch } = net({
      'https://initechlabs.com/': HOME,
      'https://initechlabs.com/careers': CAREERS,
      'https://initechlabs.com/job/staff-platform-engineer/': POSTING,
    });
    const outcome = await enrichOpportunity(app.db, ctxOf(a), fetch, id);
    expect(outcome).toMatchObject({ outcome: 'enriched' });
    const opp = await oppRow(app, id);
    expect(opp.compNote).toBe('$150,000 annually');
    expect(opp.remote).toBe(false);
    expect((await notesOf(app, id)).map((n) => n.title)).toContain(
      'Stated pay is below your compensation floor',
    );
    const comm = (await app.db
      .select()
      .from(communications)
      .where(eq(communications.id, commId))
      .get())!;
    expect(comm.needsReview).toBe(true);
    const rejected = await app.db
      .select()
      .from(communications)
      .where(eq(communications.id, rejectedId))
      .get();
    expect(rejected).toMatchObject({ needsReview: false, updatedAt: 1 });
  });

  it('skips an opportunity that already has a description, touching nothing', async () => {
    const { app, a } = await boot();
    const id = await outreachOpportunity(app, a, 'Initech Labs', 'Staff Platform Engineer');
    await app.db
      .update(opportunities)
      .set({ descriptionMd: 'already here' })
      .where(eq(opportunities.id, id))
      .run();
    const { fetch, requested } = net({});
    const outcome = await enrichOpportunity(app.db, ctxOf(a), fetch, id);
    expect(outcome).toEqual({ outcome: 'skipped', reason: 'already_detailed' });
    expect(requested).toEqual([]);
    expect(await notesOf(app, id)).toEqual([]);
  });
});

// https://github.com/bgoleno/opportun/issues/1011: the job fetches pages and asks a model between its
// first read and its write, and a save that lands meanwhile wins.
describe('what is saved while it runs', () => {
  const URL_ = 'https://initechlabs.com/job/staff-platform-engineer/';
  const ROUTES = {
    'https://initechlabs.com/': HOME,
    'https://initechlabs.com/careers': CAREERS,
    [URL_]: POSTING,
  };
  const TEXT = 'Full posting text.';
  const GIVES = { location: 'Springfield, VT', remote: false, compNote: '$150,000 annually' };
  const MINE = 'My own words.  \n\n- kept to the byte';
  const POINTS = ['enrich.extracted', 'enrich.read'] as const;
  const FILLED = 'Posting details filled from the careers page';

  const answer = (over: Record<string, unknown> = {}) =>
    vi.mocked(runStructured).mockResolvedValue({
      companyName: 'Initech Labs',
      title: 'Staff Platform Engineer',
      location: GIVES.location,
      remote: 'onsite',
      compNote: GIVES.compNote,
      descriptionMd: TEXT,
      postingUrl: null,
      ...over,
    });
  beforeEach(() => {
    answer();
  });

  const opportunity = (app: FastifyInstance, c: TestClient) =>
    outreachOpportunity(app, c, 'Initech Labs', 'Staff Platform Engineer');
  const enrich = (app: FastifyInstance, c: TestClient, id: string) =>
    enrichOpportunity(app.db, ctxOf(c), net(ROUTES).fetch, id);
  const save = async (c: TestClient, id: string, payload: Record<string, unknown>) => {
    const res = await c.request({ method: 'PATCH', url: `/api/v1/opportunities/${id}`, payload });
    expect(res.statusCode, res.body).toBe(200);
  };
  /** The job, with `act` made from start to end while it is at `point`. */
  const during = async (
    app: FastifyInstance,
    c: TestClient,
    id: string,
    point: string,
    act: () => Promise<unknown>,
  ) => {
    const pause = pauseAt(point);
    const job = enrich(app, c, id);
    const [outcome] = await Promise.all([job, whileParked(pause, act)]);
    return outcome;
  };
  const noteOf = async (app: FastifyInstance, id: string) => {
    const notes = await notesOf(app, id);
    expect(notes).toHaveLength(1);
    return notes[0]!;
  };
  const said = (rest: string) => `Matched "Staff Platform Engineer" to ${URL_}${rest}`;
  const viewOf = (app: FastifyInstance, c: TestClient, id: string) =>
    getOpportunity(app.db, ctxOf(c), id);

  it('nothing: all that is empty is filled, and the description is the system’s', async () => {
    const { app, a } = await boot();
    const id = await opportunity(app, a);
    expect(await enrich(app, a, id)).toEqual({ outcome: 'enriched', postingUrl: URL_ });
    expect(await viewOf(app, a, id)).toMatchObject({
      ...GIVES,
      postingUrl: URL_,
      descriptionMd: TEXT,
      descriptionFingerprint: descriptionFingerprint(TEXT),
      descriptionIsUserWritten: false,
    });
    expect(await noteOf(app, id)).toEqual({
      title: FILLED,
      bodyMd: said(' and filled the description, link, location, remote, compensation.'),
    });
  });

  it('a following posting check does not take it for the user’s, and one the user then saves it does', async () => {
    const { app, a } = await boot();
    const id = await opportunity(app, a);
    await enrich(app, a, id);
    const check = () =>
      reconcilePosting(app.db, ctxOf(a), id, { log: app.log } as never, { board: async () => [] });
    expect(await check()).not.toMatchObject({ detail: 'edited' });
    await save(a, id, { descriptionMd: `${TEXT} Mine.` });
    expect(await viewOf(app, a, id)).toMatchObject({ descriptionIsUserWritten: true });
    expect(await check()).toMatchObject({ detail: 'edited' });
  });

  describe.each(POINTS)('at %s', (point) => {
    it('a description: kept, and the rest filled', async () => {
      const { app, a } = await boot();
      const id = await opportunity(app, a);
      const outcome = await during(app, a, id, point, () => save(a, id, { descriptionMd: MINE }));
      expect(outcome).toEqual({ outcome: 'enriched', postingUrl: URL_ });
      expect(await viewOf(app, a, id)).toMatchObject({
        ...GIVES,
        postingUrl: URL_,
        descriptionMd: MINE,
        descriptionIsUserWritten: true,
      });
      expect(await noteOf(app, id)).toEqual({
        title: FILLED,
        bodyMd: said(
          ' and filled the link, location, remote, compensation. Your own description, saved meanwhile, was kept.',
        ),
      });
    });

    it('a description, with no model: the link is all there is to fill', async () => {
      vi.mocked(runStructured).mockRejectedValue(new AiUnavailableError('no_key'));
      const { app, a } = await boot();
      const id = await opportunity(app, a);
      await during(app, a, id, point, () => save(a, id, { descriptionMd: MINE }));
      expect(await viewOf(app, a, id)).toMatchObject({
        postingUrl: URL_,
        location: null,
        descriptionMd: MINE,
      });
      expect((await noteOf(app, id)).bodyMd).toBe(
        said(' and filled the link. Your own description, saved meanwhile, was kept.'),
      );
    });

    it('one a capture gave it: kept as that, and not called the user’s', async () => {
      const { app, a } = await boot();
      const id = await opportunity(app, a);
      await during(app, a, id, point, () =>
        app.db
          .update(opportunities)
          .set({ descriptionMd: MINE, descriptionFingerprint: descriptionFingerprint(MINE) })
          .where(eq(opportunities.id, id))
          .run(),
      );
      expect(await viewOf(app, a, id)).toMatchObject({
        descriptionMd: MINE,
        descriptionIsUserWritten: false,
      });
      expect((await noteOf(app, id)).bodyMd).toContain(
        ' The description added meanwhile was kept.',
      );
    });

    it.each([null, ''])('a description, cleared again to %j: filled', async (cleared) => {
      const { app, a } = await boot();
      const id = await opportunity(app, a);
      await during(app, a, id, point, async () => {
        await save(a, id, { descriptionMd: MINE });
        await app.db
          .update(opportunities)
          .set({ descriptionMd: cleared })
          .where(eq(opportunities.id, id))
          .run();
      });
      expect(await viewOf(app, a, id)).toMatchObject({
        descriptionMd: TEXT,
        descriptionIsUserWritten: false,
      });
    });

    it('a delete: skipped, and nothing is left', async () => {
      const { app, a } = await boot();
      const id = await opportunity(app, a);
      const outcome = await during(app, a, id, point, async () => {
        const res = await a.request({ method: 'DELETE', url: `/api/v1/opportunities/${id}` });
        expect(res.statusCode, res.body).toBe(204);
      });
      expect(outcome).toEqual({ outcome: 'skipped', reason: 'missing' });
      expect(await app.db.select().from(opportunities).all()).toEqual([]);
      expect(await notesOf(app, id)).toEqual([]);
    });

    it('a merge into another: skipped, and that one is as it was', async () => {
      const { app, a } = await boot();
      const id = await opportunity(app, a);
      const into = await outreachOpportunity(app, a, 'Initech Labs', 'Another Title');
      let before: unknown;
      const outcome = await during(app, a, id, point, async () => {
        const res = await a.request({
          method: 'POST',
          url: `/api/v1/opportunities/${into}/merge`,
          payload: { otherId: id },
        });
        expect(res.statusCode, res.body).toBe(200);
        before = await oppRow(app, into);
      });
      expect(outcome).toEqual({ outcome: 'skipped', reason: 'missing' });
      expect(await oppRow(app, into)).toEqual(before);
      expect((await notesOf(app, into)).filter((n) => n.title.startsWith('Posting'))).toEqual([]);
    });

    it('another user’s saves are nothing to it', async () => {
      const { app, a, b } = await boot();
      const id = await opportunity(app, a);
      const theirs = await opportunity(app, b);
      await during(app, a, id, point, () => save(b, theirs, { descriptionMd: MINE }));
      expect((await viewOf(app, a, id)).descriptionMd).toBe(TEXT);
      expect(await viewOf(app, b, theirs)).toMatchObject({ descriptionMd: MINE, postingUrl: null });
    });
  });

  it.each([
    [{ postingUrl: 'https://example.com/mine' }, 'description, location, remote, compensation'],
    [{ location: 'Portland, OR' }, 'description, link, remote, compensation'],
    [{ remote: true }, 'description, link, location, compensation'],
    [{ remote: false }, 'description, link, location, compensation'],
    [{ compNote: '$1' }, 'description, link, location, remote'],
  ])('%j: kept, and the rest filled', async (mine, filled) => {
    const { app, a } = await boot();
    const id = await opportunity(app, a);
    // What the posting gives is not what the user saves.
    answer({ remote: 'remote' });
    await during(app, a, id, 'enrich.extracted', () => save(a, id, mine));
    expect(await viewOf(app, a, id)).toMatchObject({
      ...GIVES,
      remote: true,
      postingUrl: URL_,
      descriptionMd: TEXT,
      ...mine,
    });
    expect((await noteOf(app, id)).bodyMd).toBe(said(` and filled the ${filled}.`));
  });

  // https://github.com/bgoleno/opportun/issues/1103: saved after the fill read the row, before it writes. What
  // is empty is judged on the row the write holds, and the note names only what was filled.
  it.each([
    [{ postingUrl: 'https://example.com/mine' }, 'description, location, remote, compensation'],
    [{ location: 'Portland, OR' }, 'description, link, remote, compensation'],
    [{ remote: true }, 'description, link, location, compensation'],
    [{ remote: false }, 'description, link, location, compensation'],
    [{ compNote: '$1' }, 'description, link, location, remote'],
  ])('%j, once the fill has read the row: kept, and the rest filled', async (mine, filled) => {
    const { app, a } = await boot();
    const id = await opportunity(app, a);
    answer({ remote: 'remote' });
    await during(app, a, id, 'enrich.read', () => save(a, id, mine));
    expect(await viewOf(app, a, id)).toMatchObject({
      ...GIVES,
      remote: true,
      postingUrl: URL_,
      descriptionMd: TEXT,
      ...mine,
    });
    expect((await noteOf(app, id)).bodyMd).toBe(said(` and filled the ${filled}.`));
  });

  it('all of it: nothing is filled, and the note says so', async () => {
    const { app, a } = await boot();
    const id = await opportunity(app, a);
    const mine = {
      descriptionMd: MINE,
      postingUrl: 'https://example.com/mine',
      location: 'Portland, OR',
      remote: true,
      compNote: '$1',
    };
    let row: unknown;
    const outcome = await during(app, a, id, 'enrich.extracted', async () => {
      await save(a, id, mine);
      row = await oppRow(app, id);
    });
    expect(outcome).toEqual({ outcome: 'enriched', postingUrl: URL_ });
    expect(await oppRow(app, id)).toEqual(row);
    expect(await noteOf(app, id)).toEqual({
      title: 'Posting found on the careers page',
      bodyMd: said('. Nothing was filled: the details were there by then.'),
    });
  });

  it('a description, the pay below the floor: the pay is said of the posting all the same', async () => {
    const { app, a } = await boot();
    const id = await opportunity(app, a);
    await app.db
      .insert(roleTargets)
      .values({
        id: newId(),
        userId: a.userId,
        name: 'Staff+',
        titleFamily: 'Engineer',
        compMin: 210_000,
        currency: 'USD',
        active: true,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    await during(app, a, id, 'enrich.read', () =>
      save(a, id, { descriptionMd: MINE, compNote: '$300,000' }),
    );
    expect((await notesOf(app, id)).map((n) => n.title).sort()).toEqual([
      FILLED,
      'Stated pay is below your compensation floor',
    ]);
  });

  // The link, location, remote and pay are there, so the job's write fills none of them and takes no lock a
  // save of the description needs (#1103: a fill holds the row).
  it.runIf(testDialect === 'postgres')(
    'a description, once the write has read the row: the statement sees it',
    async () => {
      const { app, a } = await boot();
      const id = await opportunity(app, a);
      await save(a, id, {
        postingUrl: 'https://example.com/mine',
        location: 'Portland, OR',
        remote: GIVES.remote,
        compNote: GIVES.compNote,
      });
      onSlowTransaction(() => undefined); // parked on purpose
      await during(app, a, id, 'opportunities.update.locked', () =>
        save(a, id, { descriptionMd: MINE }),
      );
      expect(await viewOf(app, a, id)).toMatchObject({
        descriptionMd: MINE,
        descriptionIsUserWritten: true,
        remote: GIVES.remote,
        compNote: GIVES.compNote,
      });
    },
  );

  // https://github.com/bgoleno/opportun/issues/1069: the posting was matched on the company and title the job
  // read at its start. Another by its write: nothing of it is filled, one note says so, and nothing is said of
  // the posting's pay.
  describe('the company or title changed meanwhile', () => {
    const NOT_FILLED = 'Posting details not filled';
    // Named as the job read them, so the user can tell which posting it was (tl on #1069).
    const notFilled = (changed: string) =>
      `Matched "Staff Platform Engineer" at Initech Labs to ${URL_}, but the ${changed} changed while the posting was read, so nothing was filled from it. Use Find posting to look it up for the new ${changed}.`;
    /** A floor above the posting's pay, and a message of the opportunity's that the pay would flag. */
    async function belowTheFloor(app: FastifyInstance, c: TestClient, id: string) {
      await app.db
        .insert(roleTargets)
        .values({
          id: newId(),
          userId: c.userId,
          name: 'Staff+',
          titleFamily: 'Engineer',
          compMin: 210_000,
          currency: 'USD',
          active: true,
          createdAt: 1,
          updatedAt: 1,
        })
        .run();
      await app.db
        .insert(communications)
        .values({
          id: newId(),
          userId: c.userId,
          channel: 'gmail',
          externalId: `ext-${newId()}`,
          from: '"Recruiter" <recruiter@gmail.com>',
          to: ['me@example.com'],
          sentAt: 1,
          opportunityId: id,
          createdAt: 1,
          updatedAt: 1,
        })
        .run();
    }
    const flagsOf = async (app: FastifyInstance, id: string) =>
      (
        await app.db
          .select({ needsReview: communications.needsReview })
          .from(communications)
          .where(eq(communications.opportunityId, id))
          .all()
      ).map((m) => m.needsReview);
    const CHANGES: [what: string, patch: Record<string, unknown>, fields: string[]][] = [
      ['the title', { title: 'Principal Platform Engineer' }, ['title']],
      ['the company', { companyName: 'Initrode Systems' }, ['company']],
      [
        'the company and title',
        { companyName: 'Initrode Systems', title: 'Principal Platform Engineer' },
        ['company', 'title'],
      ],
    ];

    describe.each(POINTS)('at %s', (point) => {
      it.each(CHANGES)('%s: nothing filled, and one note', async (what, patch, fields) => {
        const { app, a } = await boot();
        const id = await opportunity(app, a);
        await belowTheFloor(app, a, id);
        let row: unknown;
        const outcome = await during(app, a, id, point, async () => {
          await save(a, id, patch);
          row = await oppRow(app, id);
        });
        expect(outcome).toEqual({ outcome: 'basis_changed', changed: fields });
        expect(await oppRow(app, id)).toEqual(row);
        expect(await notesOf(app, id)).toEqual([
          { title: NOT_FILLED, bodyMd: notFilled(what.replace('the ', '')) },
        ]);
        expect(await flagsOf(app, id)).toEqual([false]);
      });
    });

    // Compared before anything else (tl on #1069): not "Nothing was filled: the details were there by then".
    it('the title, with all of it saved meanwhile: the note says the title', async () => {
      const { app, a } = await boot();
      const id = await opportunity(app, a);
      await belowTheFloor(app, a, id);
      const outcome = await during(app, a, id, 'enrich.extracted', () =>
        save(a, id, {
          title: 'Principal Platform Engineer',
          descriptionMd: MINE,
          postingUrl: 'https://example.com/mine',
          location: 'Portland, OR',
          remote: true,
          compNote: '$1',
        }),
      );
      expect(outcome).toEqual({ outcome: 'basis_changed', changed: ['title'] });
      expect(await notesOf(app, id)).toEqual([{ title: NOT_FILLED, bodyMd: notFilled('title') }]);
      expect(await flagsOf(app, id)).toEqual([false]);
    });

    it('control: the same save of another field, the pay below the floor: filled, and flagged', async () => {
      const { app, a } = await boot();
      const id = await opportunity(app, a);
      await belowTheFloor(app, a, id);
      await during(app, a, id, 'enrich.extracted', () => save(a, id, { priority: 1 }));
      expect((await notesOf(app, id)).map((n) => n.title).sort()).toEqual([
        FILLED,
        'Stated pay is below your compensation floor',
      ]);
      expect(await flagsOf(app, id)).toEqual([true]);
    });

    // Only the statement's own condition can see it: the title is saved after the write read the row.
    it.runIf(testDialect === 'postgres')(
      'the title, once the write has read the row: the statement sees it',
      async () => {
        const { app, a } = await boot();
        const id = await opportunity(app, a);
        // The link, location, remote and pay are there, so the job's write fills none of them and takes no lock
        // the save needs (#1103: a fill holds the row).
        await save(a, id, {
          postingUrl: 'https://example.com/mine',
          location: 'Portland, OR',
          remote: GIVES.remote,
          compNote: GIVES.compNote,
        });
        onSlowTransaction(() => undefined); // parked on purpose
        let row: unknown;
        const outcome = await during(app, a, id, 'opportunities.update.locked', async () => {
          await save(a, id, { title: 'Principal Platform Engineer' });
          row = await oppRow(app, id);
        });
        expect(outcome).toEqual({ outcome: 'basis_changed', changed: ['title'] });
        expect(await oppRow(app, id)).toEqual(row);
        expect((await notesOf(app, id)).map((n) => n.title)).toEqual([NOT_FILLED]);
      },
    );
  });

  describe('its location would make it another opportunity of the user’s', () => {
    const taken = (app: FastifyInstance, c: TestClient) =>
      createOpportunity(app.db, ctxOf(c), {
        companyName: 'Initech Labs',
        title: 'Staff Platform Engineer',
        location: GIVES.location,
        sourceKind: 'manual',
      });

    it('the rest is written, at the first try and with one call of the model', async () => {
      const { app, a } = await boot();
      const id = await opportunity(app, a);
      await taken(app, a);
      expect(await enrich(app, a, id)).toEqual({ outcome: 'enriched', postingUrl: URL_ });
      expect(await viewOf(app, a, id)).toMatchObject({
        location: null,
        remote: GIVES.remote,
        compNote: GIVES.compNote,
        postingUrl: URL_,
        descriptionMd: TEXT,
      });
      expect((await noteOf(app, id)).bodyMd).toBe(
        said(' and filled the description, link, remote, compensation.'),
      );
      expect(runStructured).toHaveBeenCalledTimes(1);
    });

    it('and a description saved meanwhile is kept with it', async () => {
      const { app, a } = await boot();
      const id = await opportunity(app, a);
      await taken(app, a);
      await during(app, a, id, 'enrich.read', () => save(a, id, { descriptionMd: MINE }));
      expect(await viewOf(app, a, id)).toMatchObject({
        location: null,
        remote: GIVES.remote,
        descriptionMd: MINE,
      });
    });
  });

  it.each([
    ['conflict', 409],
    ['duplicate', 409],
    ['anything', 500],
  ])('%s of a write that has no location: the job fails with it', async (code, status) => {
    const { app, a } = await boot();
    const id = await opportunity(app, a);
    await save(a, id, { location: 'Portland, OR' });
    const err = new HttpError(status, code);
    vi.mocked(updateOpportunity).mockRejectedValueOnce(err);
    await expect(enrich(app, a, id)).rejects.toBe(err);
    expect(await notesOf(app, id)).toEqual([]);
  });

  it('a conflict of a write that has one: the same', async () => {
    const { app, a } = await boot();
    const id = await opportunity(app, a);
    const err = new HttpError(409, 'conflict');
    vi.mocked(updateOpportunity).mockRejectedValueOnce(err);
    await expect(enrich(app, a, id)).rejects.toBe(err);
  });
});

describe('queueing', () => {
  it('is registered and dedupes per opportunity', async () => {
    const { app, a } = await boot();
    const id = await outreachOpportunity(app, a, 'Initech Labs', 'Staff Platform Engineer');
    const { enqueueEnrich } = await import('../src/jobs/opportunityEnrich');
    await enqueueEnrich(app.db, a.userId, id);
    await enqueueEnrich(app.db, a.userId, id);
    const rows = await app.db
      .select()
      .from(jobs)
      .where(eq(jobs.kind, OPPORTUNITY_ENRICH_KIND))
      .all();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.payload).toEqual({ opportunityId: id });
  });
});
