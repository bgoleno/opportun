// Re-deriving a description from the capture already stored on an opportunity's timeline
// (issue #264). The other half of #246 and #255: #246 stopped a fresh LinkedIn capture from
// swallowing the recommended rail; #255 added Refetch for a company with a readable board.
// Neither helps an opportunity whose description was corrupted by something else (#238) once it
// reaches `confirmed`, or whose company has no ATS board at all -- there was no way to ask the
// product to produce a description again from material it already holds.
//
// `recordCapture` (lib/captureResolve.ts) stores extractPage's raw text verbatim as a 'capture'
// activity's bodyMd, before any narrowing or AI refinement ever touches it. That raw text is
// still sitting on the timeline for every capture made before #246 shipped, carrying the rail
// #246 now cuts at capture time -- so re-deriving must run today's extraction over that stored
// text, never copy it back untouched. Confirmed against the owner's own stored GitHub capture
// (read-only, never committed): `descriptionOf`'s own end markers exist to find where "About
// the job" ends, not to find the rail, and nothing in that real capture stops it between the
// posting and the rail -- so the capture-only path below runs `cutTrailingNoise`
// (lib/linkedinCapture.ts), the same cut extractPage applies at capture time, before extracting
// from it. A straight `descriptionOf` with no pre-cut would have reproduced #246's bug on the
// one path built specifically to repair it.
//
// That is LinkedIn's extraction. Since Indeed became a capture site, the stored text is read with
// the extraction of the site the capture came from (https://github.com/bgoleno/opportun/issues/93):
// each site module's capture (apps/server/src/sites) says how (`storedDescriptionOf`, where LinkedIn's
// pre-cut now lives), and the capture's own "Captured from <site>" title names the site. A capture
// from a site with no recognizer finds no description and changes nothing.
//
// Design question 3 (#264): a board posting may exist and be better than the capture alone
// (confirm()'s own merge of the ATS copy with capture passages). This tries that exact path
// first -- the same findPosting + confirm() the automatic reconcile job uses, reused verbatim --
// so a company with a readable board gets the richer merged result and never a regression to a
// worse capture-only description. Only when the board search comes back with nothing confident
// (candidates, none or no board) does this fall back to deriving a description from the capture
// text alone.
//
// Design question 5 (#264): that fallback is deliberately the same deterministic extraction
// a capture already falls back to when AI is unavailable, not a second AI call. The
// AI step (capture.linkedin) needs the page's own tab title as a prompt variable, and that title
// is never stored once an opportunity exists -- CaptureInput (lib/captureResolve.ts) never
// carries it past the capture route. Synthesizing one would mean feeding the model fabricated
// context to make up for data that was never kept. The deterministic extraction has no such
// gap: it is already the accepted quality bar for a live capture with no AI key, so re-derive
// holds itself to the same bar rather than inventing a second, approximate path.
import {
  capturedPage,
  confirm,
  opportunityChanged,
  writeReconcileNote,
  type CapturedPage,
} from './postingReconcile';
import type { SourceContext } from '../adapters/discoverySource';
import type { Db } from '../db/client';
import { createActivity } from '../repos/activities';
import type { UserCtx } from '../repos/base';
import {
  DescriptionChanged,
  getOpportunity,
  PostingSuperseded,
  searchStateOf,
  updateOpportunity,
  type OpportunityView,
} from '../repos/opportunities';
import { HttpError } from './errors';
import { storedDescriptionOf } from './captureRecognizers';
import { descriptionFingerprint, isSystemWritten } from './postingFingerprint';
import { findPosting, type BoardLookup, type BodyReader } from './postingSearch';

/** The board search needs a body reader only for links found in linked mail; none here. */
const noBodies: BodyReader = async () => '';

export type RederiveOutcome =
  | { kind: 'merged'; opportunity: OpportunityView }
  | { kind: 'capture_only'; opportunity: OpportunityView }
  /** The capture's site found no description in it (or has no recognizer); nothing was changed. */
  | { kind: 'no_description_found' }
  /** The description changed while the board was read, so it was left as it is (#851, #858). */
  | { kind: 'left_alone'; opportunity: OpportunityView };

/**
 * Whether re-deriving would silently overrule a decision only the user gets to make, and so
 * needs an explicit `force` rather than running quietly. Two cases, not one: a description the
 * user actually wrote (design Q2, same `isSystemWritten` check attachPosting and find-posting
 * already gate on), and a posting the user explicitly confirmed themselves (#250) -- reconcile()
 * protects that same decision from an automatic background run, and a manual re-derive deserves
 * no less care, even though it is a person pressing a button rather than a job running on its
 * own schedule.
 *
 * For their own description, `force` is not enough (#1010): `agreed`, its fingerprint, says that
 * this is the text they were asked about. A page can ask with another one on it, or with none.
 */
function blockingReason(
  opp: OpportunityView,
  force: boolean,
  agreed: boolean,
): 'already_described' | 'user_confirmed' | null {
  if (!force && opp.postingState === 'confirmed' && opp.postingStateDetail === 'user_confirmed') {
    return 'user_confirmed';
  }
  if (!(force && agreed) && !isSystemWritten(opp.descriptionMd, opp.descriptionFingerprint)) {
    return 'already_described';
  }
  return null;
}

/** `before` and the page that was read; it says nothing of whose the page is. */
async function note(
  db: Db,
  ctx: UserCtx,
  opportunityId: string,
  before: string,
  page: CapturedPage,
): Promise<void> {
  const which =
    page.siteName === null ? 'the captured page' : `the page captured from ${page.siteName}`;
  await createActivity(db, ctx, opportunityId, {
    kind: 'note',
    title: 'Description re-derived from capture',
    bodyMd: `${before} ${which}, already on this timeline.`,
    occurredAt: Date.now(),
    participants: [],
    externalUrl: page.url,
  });
}

export async function rederivePosting(
  db: Db,
  ctx: UserCtx,
  opportunityId: string,
  sctx: SourceContext,
  opts: {
    force?: boolean;
    /** The fingerprint of the description the user was asked about ('' for none): see above. */
    replaceAgreed?: string;
    board?: BoardLookup;
  } = {},
): Promise<RederiveOutcome> {
  const opp = await getOpportunity(db, ctx, opportunityId);
  // Whoever wrote what is there now: it is not what was asked about, and the page shows something
  // else. No fingerprint is an older page, or no question: a description of the user's is kept below.
  if (
    opts.replaceAgreed !== undefined &&
    opts.replaceAgreed !== descriptionFingerprint(opp.descriptionMd ?? '')
  ) {
    throw new HttpError(
      409,
      'description_changed',
      "This opportunity's description changed since this page showed it, so nothing was changed. Check the description, then try again.",
      undefined,
      { userFacing: true },
    );
  }
  const reason = blockingReason(opp, opts.force === true, opts.replaceAgreed !== undefined);
  if (reason !== null) {
    const message =
      reason === 'user_confirmed'
        ? 'You confirmed this posting yourself. Re-deriving would replace that decision.'
        : 'This opportunity already has a description. Edit it instead.';
    throw new HttpError(409, reason, message, undefined, { userFacing: true });
  }

  const capture = await capturedPage(db, ctx, opportunityId);
  if (capture === null) {
    throw new HttpError(
      409,
      'no_capture',
      'This opportunity has no stored capture to re-derive from.',
      undefined,
      { userFacing: true },
    );
  }

  const outcome = await findPosting(db, ctx, opportunityId, sctx, {
    readBody: noBodies,
    ...(opts.board === undefined ? {} : { board: opts.board }),
  });

  if (outcome.status === 'exact' || outcome.status === 'single') {
    const confirmed = await confirm(
      db,
      ctx,
      opp,
      outcome.candidate.posting,
      outcome.readFrom,
      outcome.searchedFor,
      searchStateOf(opp),
    );
    // The company, title or link is another by now (#892): the timeline says so, and so does this.
    if (confirmed.stopped === true) throw opportunityChanged();
    // confirm() wrote nothing when the description changed under it (#851, qa on #855), or another
    // search or the user settled the posting (#871): said as such, not as a merge.
    if (confirmed.status !== 'confirmed') {
      return { kind: 'left_alone', opportunity: await getOpportunity(db, ctx, opportunityId) };
    }
    await note(
      db,
      ctx,
      opportunityId,
      "A confident match on the company's board took priority, merged as usual with",
      capture,
    );
    return { kind: 'merged', opportunity: await getOpportunity(db, ctx, opportunityId) };
  }

  // The capture's own site's extraction (https://github.com/bgoleno/opportun/issues/93). For a
  // LinkedIn capture that still cuts the recommended rail before reading, as issue #264 requires:
  // see storedDescriptionOf in sites/linkedin.ts.
  const derived = storedDescriptionOf(capture.siteId, capture.text);
  if (derived === null) return { kind: 'no_description_found' };

  // Only over the description this started from (#858): the search above can take seconds, and what
  // the user saved meanwhile is theirs, forced or not. Nor once another search or the user settled the
  // posting (#871, tl on #1087): a check's `edited` of their words is not left over the page's text.
  let updated: OpportunityView;
  try {
    updated = await updateOpportunity(
      db,
      ctx,
      opportunityId,
      { descriptionMd: derived, descriptionFingerprint: descriptionFingerprint(derived) },
      { ifDescription: opp, ifState: searchStateOf(opp) },
    );
  } catch (err) {
    // The first to settle it stands, and nothing of this one is said.
    if (err instanceof PostingSuperseded) {
      return { kind: 'left_alone', opportunity: await getOpportunity(db, ctx, opportunityId) };
    }
    if (!(err instanceof DescriptionChanged)) throw err;
    const opportunity = await getOpportunity(db, ctx, opportunityId);
    await writeReconcileNote(
      db,
      ctx,
      opportunityId,
      'edited',
      'The description changed while it was being re-derived from the capture, so it was left as it is.',
    );
    return { kind: 'left_alone', opportunity };
  }
  await note(
    db,
    ctx,
    opportunityId,
    'No confident match was found on the company’s board, so the board was left out of ' +
      'this change: the description came from',
    capture,
  );
  return { kind: 'capture_only', opportunity: updated };
}
