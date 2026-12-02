// Confirming or flagging an opportunity's posting against its ATS board copy
// (https://github.com/bgoleno/opportun/issues/788): the steps the posting-reconcile job takes, in
// lib/ so a user's re-derive (lib/postingRederive.ts) takes the same path without importing the job
// (jobs/postingReconcile.ts), which runs them.
import { CAPTURE_MAX_TEXT } from './captureText';
import { boardFromUrl } from './atsBoard';
import {
  AiUnavailableError,
  PostingMergeOutputSchema,
  renderPrompt,
  runStructured,
} from '@opportun/ai';
import type { NormalizedPosting, PostingStateDetail } from '@opportun/core';
import type { Db } from '../db/client';
import { buildAiDeps } from './ai';
import { HttpError } from './errors';
import { boardReadAtsJobRef, postingAtsJobRefKeeping } from './atsJobRef';
import { httpLink } from './httpLink';
import { ofSeveralPostings, ownPage } from './ownPosting';
import { descriptionFingerprint, isSystemWritten } from './postingFingerprint';
import { mergePostingText } from './postingMerge';
import { racePoint } from './racePoints';
import { type BodyReader, type ReadFrom } from './postingSearch';
import { sanitizePosting } from './postingSanitize';
import { siteLabel, siteOfLabel, siteOfUrl } from './captureSites';
import { sourceLabel } from './sourceLabels';
import {
  createActivity,
  listActivities,
  listCaptures,
  textOfCapture,
  updateActivity,
} from '../repos/activities';
import type { UserCtx } from '../repos/base';
import {
  basisChanges,
  basisWithLinkFound,
  DescriptionChanged,
  getOpportunity,
  leaveSearchUnfinished,
  PostingSuperseded,
  SearchBasisChanged,
  searchBasisOf,
  searchStateOf,
  setPostingState,
  stateMoved,
  updateOpportunity,
  type BasisField,
  type OpportunityView,
  type SearchBasis,
  type SearchState,
} from '../repos/opportunities';

/** The board search needs a body reader only for links found in linked mail; none here. */
export const noBodies: BodyReader = async () => '';

export interface ReconcileOutcome {
  /**
   * 'left_alone' (#858): the description changed meanwhile, and the state is as it was too. 'superseded'
   * (#871): someone else settled the posting meanwhile, so nothing was written.
   */
  status: 'confirmed' | 'needs_review' | 'left_alone' | 'superseded';
  detail: PostingStateDetail | null;
  /** What was found was for values the user has changed, so it was not used (#892). */
  stopped?: true;
}

export interface CapturedPage {
  text: string;
  siteLabel: string;
  /** The site's own name, where it is one Opportun knows; `siteLabel` is what the entry's title says. */
  siteName: string | null;
  siteId: string | null;
  /** Its posting's address, where that is a link. */
  url: string | null;
  /** Another posting's page is on the timeline too. */
  ofSeveral: boolean;
}

/**
 * The capture this opportunity was built from, as the extension read it (design D12, D26): the newest
 * of its own posting (ownPage). Exported for issue #264: re-deriving a description reuses this exact
 * selection, rather than a second copy of the same "which one" rule.
 */
export async function capturedPage(
  db: Db,
  ctx: UserCtx,
  opportunityId: string,
): Promise<CapturedPage | null> {
  const opp = await getOpportunity(db, ctx, opportunityId);
  const pages = await listCaptures(db, ctx, opportunityId);
  let left = pages;
  let capture = await ownPage(db, ctx, opp, left);
  let text: string | null = null;
  while (capture !== undefined) {
    const { id } = capture;
    await racePoint('posting.capturedPage');
    text = await textOfCapture(db, ctx, id);
    if (text !== null) break;
    // Deleted since it was listed: the next one.
    left = left.filter((p) => p.id !== id);
    capture = await ownPage(db, ctx, opp, left);
  }
  if (capture === undefined || text === null) return null;
  // "Captured from LinkedIn" names the site the merge heading has to read, and the site whose
  // extraction re-derive runs over the text (https://github.com/bgoleno/opportun/issues/93).
  // recordCapture writes that title for every capture; a title without it is read as LinkedIn,
  // as it always was. When the label names no site (a site label renamed since, or a title edited
  // by hand), the site that claims the capture's stored posting URL is used instead
  // (https://github.com/bgoleno/opportun/issues/96); a label that names a site always wins, since
  // it records the extraction the capture was made with. Neither gives no site.
  const from = /^Captured from (.+)$/.exec(capture.title)?.[1];
  const label = from ?? siteLabel('linkedin');
  const site =
    siteOfLabel(label) ?? (capture.externalUrl == null ? null : siteOfUrl(capture.externalUrl));
  return {
    text,
    siteLabel: label,
    siteName: site === null ? null : siteLabel(site.id),
    siteId: site?.id ?? null,
    url: httpLink(capture.externalUrl),
    ofSeveral: ofSeveralPostings(pages),
  };
}

/** The passages the capture carries that the ATS text does not, or [] when AI is unavailable. */
async function selectPassages(
  db: Db,
  ctx: UserCtx,
  atsText: string,
  captureText: string,
): Promise<string[]> {
  const { getActivePrompt } = await import('../repos/prompts');
  const prompt = await getActivePrompt(db, ctx, 'posting.merge');
  if (prompt === undefined) return [];
  const cap = (s: string): string =>
    s.length > CAPTURE_MAX_TEXT ? `${s.slice(0, CAPTURE_MAX_TEXT)}\n[truncated]` : s;
  try {
    const out = await runStructured(await buildAiDeps(db, ctx), 'posting.merge', {
      system: renderPrompt(prompt.body, {
        ats_untrusted: cap(atsText),
        capture_untrusted: cap(captureText),
      }),
      prompt: 'Return the passages the captured page carries that the ATS posting does not.',
      schema: PostingMergeOutputSchema,
      promptId: prompt.id,
    });
    return [...out.passages];
  } catch (err) {
    // No key, no budget, a provider error: the ATS copy alone is a good answer (D6).
    if (err instanceof AiUnavailableError) return [];
    throw err;
  }
}

/**
 * The one timeline marker each reconcile outcome owns (issue #247). A repeat run landing on
 * the same outcome refreshes this note's body and timestamp in place rather than piling up a
 * near-duplicate; a real transition to a different outcome gets a fresh one, because that is
 * history worth keeping. History starts now: there is no stored timestamp for a posting
 * confirmed before this existed, and backfilling one would be a guess, not a record.
 */
// 'user_confirmed' (issue #250) is excluded: reconcile()'s own guard returns before flag() or
// confirm() can ever be called with it, so this map never needs to speak for that outcome --
// postingConfirm.ts writes its own distinct note directly, never through here.
type ReconcileOutcomeKind = 'confirmed' | 'stopped' | Exclude<PostingStateDetail, 'user_confirmed'>;
const RECONCILE_NOTE_TITLES: Record<ReconcileOutcomeKind, string> = {
  confirmed: "Posting confirmed on the company's board",
  stopped: 'Posting check stopped: the opportunity changed',
  ambiguous: 'Posting search found more than one candidate',
  none_found: "Posting not found on the company's board",
  no_board: 'No ATS board detected for this company',
  edited: 'Posting check: description kept',
  failed: 'Posting check failed',
};
/** The outcome a marker's title names. A title an outcome had before still names it. */
const RECONCILE_OUTCOME_OF_TITLE = new Map<string, ReconcileOutcomeKind>([
  // The description is kept whether or not the board was read, so nothing was skipped (#858).
  ['Posting check skipped: description already edited', 'edited'],
  ...Object.entries(RECONCILE_NOTE_TITLES).map(
    ([kind, title]) => [title, kind as ReconcileOutcomeKind] as const,
  ),
]);

/**
 * Writes or refreshes this opportunity's reconcile marker, immediately after the state change
 * it accompanies (setPostingState), same as opportunityEnrich.ts's own addNote follows its
 * updateOpportunity: adjacent in the same function, not one shared database transaction.
 * listActivities/createActivity/updateActivity are typed to a top-level `Db`, not the narrower
 * `Exec` a transaction handle satisfies, so nesting this under setPostingState's own
 * transaction would mean widening those three repo functions for every other caller to buy
 * atomicity for a window a crash has to land in exactly between two already-fast, already
 * sequential writes -- the same risk this file already accepts between updateOpportunity and
 * setPostingState in confirm(). Not worth that blast radius for this.
 */
export async function writeReconcileNote(
  db: Db,
  ctx: UserCtx,
  opportunityId: string,
  outcomeKind: ReconcileOutcomeKind,
  body: string,
): Promise<void> {
  // eslint-disable-next-line security/detect-object-injection -- outcomeKind is a ReconcileOutcomeKind literal
  const title = RECONCILE_NOTE_TITLES[outcomeKind];
  // Newest first (listActivities' own default sort): the first match is the most recent one.
  const { items } = await listActivities(db, ctx, opportunityId, { limit: 50, offset: 0 });
  const marker = items.find((a) => a.kind === 'note' && RECONCILE_OUTCOME_OF_TITLE.has(a.title));
  if (marker !== undefined && RECONCILE_OUTCOME_OF_TITLE.get(marker.title) === outcomeKind) {
    await updateActivity(db, ctx, marker.id, { title, bodyMd: body, occurredAt: Date.now() });
    return;
  }
  await createActivity(db, ctx, opportunityId, {
    kind: 'note',
    title,
    bodyMd: body,
    occurredAt: Date.now(),
    participants: [],
    externalUrl: null,
  });
}

const SUPERSEDED: ReconcileOutcome = { status: 'superseded', detail: null };

interface FlagConditions {
  ifState: SearchState;
  ifBasis?: SearchBasis;
  ifDescription?: OpportunityView;
}

/** How often a text that changes under a check is judged again, before it is said not to have finished. */
export const TEXT_TRIES = 3;
/** Ends a check whose opportunity's description did not stay the same for long enough. */
export const flagUnsettled = (
  db: Db,
  ctx: UserCtx,
  opportunityId: string,
  ifState: SearchState,
): Promise<ReconcileOutcome> =>
  flag(
    db,
    ctx,
    opportunityId,
    'failed',
    () =>
      'The description kept changing while the board was being checked, so nothing was changed. Try Find posting again.',
    { ifState },
  );

export async function flag(
  db: Db,
  ctx: UserCtx,
  opportunityId: string,
  // Never 'user_confirmed' (issue #250): flag() always pairs with needs_review below, and
  // that detail is only ever valid beside confirmed.
  detail: Exclude<PostingStateDetail, 'user_confirmed'>,
  /** Of the opportunity as it was written: a company renamed meanwhile is said by its new name. */
  noteBody: (opp: OpportunityView) => string,
  /** What it is said for: the state, and a search's basis or the text. Another since, it is not said. */
  asked: FlagConditions,
): Promise<ReconcileOutcome> {
  let flagged: OpportunityView;
  try {
    flagged = await setPostingState(
      db,
      ctx,
      opportunityId,
      { postingState: 'needs_review', postingStateDetail: detail },
      asked,
    );
  } catch (err) {
    if (err instanceof PostingSuperseded) return SUPERSEDED;
    if (err instanceof SearchBasisChanged)
      return await stopSearch(db, ctx, opportunityId, err.fields, asked.ifState, asked.ifBasis);
    throw err;
  }
  await writeReconcileNote(db, ctx, opportunityId, detail, noteBody(flagged));
  return { status: 'needs_review', detail };
}

/** "company", "company and title", "company, title and posting link". */
function listed(fields: readonly string[]): string {
  const last = fields.at(-1) ?? '';
  return fields.length < 2 ? last : `${fields.slice(0, -1).join(', ')} and ${last}`;
}

/** What Find posting, Re-derive and a picked row answer then. */
export const opportunityChanged = (): HttpError =>
  new HttpError(
    409,
    'opportunity_changed',
    'The company, title or posting link changed while the posting was being looked up, so nothing found for the old ones was used. Run Find posting again.',
    undefined,
    { userFacing: true },
  );

/**
 * Ends a search whose company, title or posting link the user changed meanwhile (#892): nothing found for
 * the old values is used, and the timeline says so.
 */
export async function stopSearch(
  db: Db,
  ctx: UserCtx,
  opportunityId: string,
  fields: readonly BasisField[],
  /** The state the search started on: another by now, nothing of it is said (#871). */
  ifState: SearchState,
  /** What the search went by, where it is known. */
  searchedFor?: Partial<SearchBasis>,
): Promise<ReconcileOutcome> {
  await racePoint('posting.stopSearch');
  // A captured page's link put where there was none, while a check that started on `searching` read the
  // board: a re-capture's fill, whose own check was deduped onto this one (tl on #1087). `searching` is left
  // as it is, for the check queued once this job is done (queueLeftCheck), which reads the new link. Only
  // from none: once there is a link this cannot come again, so at most one more check follows. A link the
  // user typed in ends it as one that did not finish, as any other change of theirs does (#892).
  if (
    ifState.postingState === 'searching' &&
    searchedFor?.postingUrl === null &&
    fields.length === 1 &&
    fields[0] === 'posting link'
  ) {
    const was = await getOpportunity(db, ctx, opportunityId);
    const captured = (await listCaptures(db, ctx, opportunityId)).some(
      (page) => page.externalUrl === was.postingUrl,
    );
    if (captured && !stateMoved(ifState, was)) {
      return { status: 'left_alone', detail: null, stopped: true };
    }
  }
  const now = await leaveSearchUnfinished(db, ctx, opportunityId, ifState);
  if (now === null) return SUPERSEDED;
  const what = fields.length === 0 ? 'opportunity' : listed(fields);
  await writeReconcileNote(
    db,
    ctx,
    opportunityId,
    'stopped',
    `The ${what} changed while the posting was being looked up, so nothing found for the old ${fields.length === 1 ? 'value' : 'values'} was used. Find posting can be run again.`,
  );
  return {
    status: now.postingState === 'needs_review' ? 'needs_review' : 'left_alone',
    detail: now.postingStateDetail,
    stopped: true,
  };
}

/**
 * A description the user saved while the board was read stays as it is, and the timeline says so. A
 * posting confirmed already stays confirmed, by the user or not (#858): a write refused for the
 * description says nothing against that. Said of `now`'s text alone (#890): DescriptionChanged, with nothing
 * said, when that is another by then.
 */
async function leaveEdited(
  db: Db,
  ctx: UserCtx,
  now: OpportunityView,
  asked: Pick<FlagConditions, 'ifState' | 'ifBasis'>,
): Promise<ReconcileOutcome> {
  const body =
    'The description changed while the board was being checked, so the board search left it as it is.';
  await racePoint('posting.leaveEdited');
  if (now.postingState !== 'confirmed')
    return await flag(db, ctx, now.id, 'edited', () => body, { ...asked, ifDescription: now });
  await writeReconcileNote(db, ctx, now.id, 'edited', body);
  return { status: 'left_alone', detail: now.postingStateDetail };
}

type OpportunityPatch = Parameters<typeof updateOpportunity>[3];

/**
 * Writes confirm()'s patch and settles the posting, under `only`'s conditions: DescriptionChanged or
 * SearchBasisChanged, with nothing written, when one does not hold (#856, #892).
 */
async function writeConfirmed(
  db: Db,
  ctx: UserCtx,
  opp: OpportunityView,
  patch: OpportunityPatch,
  only: NonNullable<Parameters<typeof updateOpportunity>[4]>,
): Promise<void> {
  try {
    await updateOpportunity(db, ctx, opp.id, patch, only);
  } catch (err) {
    // updateOpportunity recomputes the dedupe key whenever `location` changes, and the ATS
    // states one on nearly every success, so a live opportunity already holding that key
    // would otherwise cost the user the description they captured for. The description is
    // the point; the location is not worth losing it over.
    if (!(err instanceof HttpError) || err.code !== 'duplicate') throw err;
    const retry = { ...patch };
    delete retry.location;
    await updateOpportunity(db, ctx, opp.id, retry, only);
  }
}

/**
 * Stores the ATS posting over the capture, keeping what the capture alone carried. Exported for
 * issue #264: re-deriving a description from a stored capture, when a confident board match
 * exists after all, runs this exact merge rather than a second one that could drift from it.
 */
export async function confirm(
  db: Db,
  ctx: UserCtx,
  opp: OpportunityView,
  found: NormalizedPosting,
  /** The board `found` was just read from (#398), when it came out of a board read. */
  readFrom?: ReadFrom,
  /** What the search that found it went by: changed since, nothing is written (#892). */
  ifBasis: SearchBasis = searchBasisOf(opp),
  /** The posting's state as that search read it: another since, nothing is written (#871). */
  ifState: SearchState = searchStateOf(opp),
): Promise<ReconcileOutcome> {
  const start = await getOpportunity(db, ctx, opp.id);
  if (stateMoved(ifState, start)) return SUPERSEDED;
  const stale = basisChanges(basisWithLinkFound(ifBasis, found, start), start);
  if (stale.length > 0) return await stopSearch(db, ctx, opp.id, stale, ifState, ifBasis);
  const posting = sanitizePosting(found);
  const atsText = posting.descriptionMd ?? '';
  const capture = await capturedPage(db, ctx, opp.id);

  let description = atsText;
  if (atsText !== '' && capture !== null && capture.text.trim() !== '') {
    const passages = await selectPassages(db, ctx, atsText, capture.text);
    description = mergePostingText({
      atsText,
      captureText: capture.text,
      passages,
      siteLabel: capture.siteLabel,
      company: start.companyName,
    });
  }

  const patch: OpportunityPatch = {};
  if (description !== '') {
    patch.descriptionMd = description;
    patch.descriptionFingerprint = descriptionFingerprint(description);
  }
  // The board's URL is the canonical one; the capture's survives on its timeline entry (D26).
  if (posting.postingUrl != null) patch.postingUrl = posting.postingUrl;
  // ATS value where it has one, what is already there where it does not. Never blanked (D7).
  if (posting.location != null) patch.location = posting.location;
  if (posting.remote != null) patch.remote = posting.remote;
  if (posting.compNote != null) patch.compNote = posting.compNote;
  // The row as it is now (#851, qa): the board read can take seconds, and a description the user
  // saved meanwhile is theirs (D11). `opp` is what this run read before the board; anything of theirs
  // since is left alone, and said so, instead of replaced with the board's copy. The write below
  // carries the same condition (#856), for a save that lands after this read. A text the system wrote
  // meanwhile (a re-derive from the page, an enrichment) is not theirs (#890): it is replaced as the one
  // before it would have been.
  let replaces = opp;
  for (let tries = 1; ; tries += 1) {
    if (tries > TEXT_TRIES) return await flagUnsettled(db, ctx, opp.id, ifState);
    const now = await getOpportunity(db, ctx, opp.id);
    // The state and what the search went by first (#871, #892): they make all of it void. The write's own
    // condition holds the state too; this read is for what is said before it: a Confirm that landed while
    // the model read the page is the user's, and no "description kept" of this check's (tl on #1087).
    if (stateMoved(ifState, now)) return SUPERSEDED;
    const asked = { ifBasis: basisWithLinkFound(ifBasis, found, now), ifState };
    const changed = basisChanges(asked.ifBasis, now);
    if (changed.length > 0) return await stopSearch(db, ctx, opp.id, changed, ifState, ifBasis);
    const differs =
      now.descriptionMd !== replaces.descriptionMd ||
      now.descriptionFingerprint !== replaces.descriptionFingerprint;
    try {
      if (differs && !isSystemWritten(now.descriptionMd, now.descriptionFingerprint))
        return await leaveEdited(db, ctx, now, asked);
      if (differs) replaces = now;
      await racePoint('posting.confirm');
      await writeConfirmed(db, ctx, opp, patch, {
        ifDescription: replaces,
        ...asked,
        // The req identity of the URL stored with it (D25: often there is none), by the one rule every
        // posting writer shares (lib/atsJobRef, issue #137): a board host's own. A posting out of the
        // board read just made also proves an embedded Greenhouse job's board (#398), with no further
        // request; otherwise a verified one is only kept.
        settle: (was) => ({
          postingState: 'confirmed',
          postingStateDetail: null,
          atsJobRef:
            readFrom !== undefined && posting.postingUrl != null
              ? boardReadAtsJobRef(posting, readFrom, Date.now())
              : postingAtsJobRefKeeping(posting.postingUrl ?? was.postingUrl, was.atsJobRef),
        }),
      });
      break;
    } catch (err) {
      if (err instanceof PostingSuperseded) return SUPERSEDED;
      // Judged again as it is now: a link can be the one that was found (above).
      if (!(err instanceof DescriptionChanged || err instanceof SearchBasisChanged)) throw err;
    }
  }

  // Issue #247: name what changed on the timeline, not just that something did. `board` comes
  // straight from the URL (atsDetect), independent of refOf's stricter job-id extraction, so
  // the label is still known even when no req id could be parsed out of it (D25).
  const board = posting.postingUrl == null ? null : boardFromUrl(posting.postingUrl);
  const boardLabel = board === null ? "the company's careers page" : sourceLabel(board.kind);
  // mergePostingText returns the ATS text verbatim, trimmed, when nothing from the capture
  // survived its grounding/dedup checks: comparing trimmed strings is the direct way to tell
  // whether anything was actually appended, rather than re-deriving its internal decision.
  const merged = patch.descriptionMd !== undefined && description.trim() !== atsText.trim();
  const which =
    capture?.ofSeveral === true && capture.siteName !== null ? ` (${capture.siteName})` : '';
  const descriptionNote =
    patch.descriptionMd === undefined
      ? ''
      : merged
        ? ` Merged the board's copy with details only the captured page${which} had.`
        : " Replaced the description with the board's copy.";
  const changedExtra = [
    posting.location != null ? 'location' : null,
    posting.remote != null ? 'remote' : null,
    posting.compNote != null ? 'compensation' : null,
  ].filter((f): f is string => f !== null);
  const extraNote =
    changedExtra.length === 0 ? '' : ` Took ${changedExtra.join(', ')} from the board.`;
  const body =
    `Found on ${boardLabel}${posting.postingUrl == null ? '' : `: ${posting.postingUrl}`}.` +
    descriptionNote +
    extraNote;

  await writeReconcileNote(db, ctx, opp.id, 'confirmed', body);
  return { status: 'confirmed', detail: null };
}
