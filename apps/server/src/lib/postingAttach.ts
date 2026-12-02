// Attaching a posting to an opportunity (FR-O1). The description is stored as a snapshot, not
// just linked: a req is taken down the moment it is filled, and the user is often still
// interviewing against its text (and tailoring resumes from it).
//
// Two rules the caller cannot override: a description already recorded is never overwritten
// (the user's own edit outranks any board), and the facts the opportunity already carries
// (location, remote, compensation) stay as the user left them. Everything passes
// sanitizePosting, so stored text is plain and within the NormalizedPosting caps.
import { greenhouseJidOf, type NormalizedPosting } from '@opportun/core';
import type { Db } from '../db/client';
import type { UserCtx } from '../repos/base';
import { createActivity } from '../repos/activities';
import {
  basisChanges,
  basisWithLinkFound,
  DescriptionChanged,
  filledFrom,
  getOpportunity,
  PostingSuperseded,
  SearchBasisChanged,
  stateMoved,
  updateOpportunity,
  type OpportunityView,
  type PostingFill,
  type PostingSettle,
  type SearchBasis,
  type SearchState,
  type UpdateOpportunityInput,
} from '../repos/opportunities';
import type { SourceContext } from '../adapters/discoverySource';
import { boardReadAtsJobRef, postingAtsJobRefKeeping } from './atsJobRef';
import type { AtsJobRef } from '@opportun/core';
import { verifyEmbeddedGreenhouse } from './greenhouseEmbed';
import type { ReadFrom } from './postingSearch';
import { HttpError } from './errors';
import {
  descriptionFingerprint,
  isSystemWritten,
  replaceAllowedByFlag,
} from './postingFingerprint';
import { sanitizePosting } from './postingSanitize';
import { racePoint } from './racePoints';

/** How the posting was found, for the timeline entry. */
export type AttachSource = 'email_link' | 'posting_link' | 'board' | 'paste';

const HOW_SAID: ReadonlyMap<AttachSource, string> = new Map([
  ['email_link', 'Found through a link in a linked message.'],
  ['posting_link', "Found on the company's ATS board, by the job this opportunity names."],
  ['board', "Found on the company's ATS board."],
  ['paste', 'Added by hand.'],
]);
/**
 * The same three sentences, worded for a Refetch on an opportunity that was already confirmed
 * (issue #255) -- distinct wording, not just a distinct title, because the opportunity's own
 * timeline is where the next reader (the owner, months later) tells a stale first attach from
 * a deliberate re-check apart. Without this, a refetch and the original match would read
 * identically on the record.
 */
const HOW_SAID_REFETCH: ReadonlyMap<AttachSource, string> = new Map([
  ['email_link', 'Refetched through a link in a linked message.'],
  ['posting_link', "Refetched from the company's ATS board, by the job this opportunity names."],
  ['board', "Refetched from the company's ATS board."],
  ['paste', 'Replaced by hand.'],
]);

/** Whether two identities name the same job on the same board. */
function sameRef(
  a: { kind: string; org: string | null; externalId: string } | null | undefined,
  b: { kind: string; org: string | null; externalId: string } | null | undefined,
): boolean {
  if (a == null || b == null) return a == null && b == null;
  return a.kind === b.kind && a.org === b.org && a.externalId === b.externalId;
}

/** What an attach on a posting already confirmed can change, in the order it is said. */
export const POSTING_CHANGES = [
  'link',
  'job',
  'description',
  'location',
  'remote',
  'compensation',
] as const;
export type PostingChange = (typeof POSTING_CHANGES)[number];

type PostingFields = Pick<
  OpportunityView,
  'postingUrl' | 'atsJobRef' | 'descriptionMd' | 'location' | 'remote' | 'compNote'
>;

/** What differs between an opportunity's posting before and after an attach (#835, #866). */
function postingChanges(before: PostingFields, after: PostingFields): PostingChange[] {
  const changed: [PostingChange, boolean][] = [
    ['link', (before.postingUrl ?? null) !== (after.postingUrl ?? null)],
    ['job', !sameRef(before.atsJobRef, after.atsJobRef)],
    ['description', before.descriptionMd !== after.descriptionMd],
    ['location', before.location !== after.location],
    ['remote', before.remote !== after.remote],
    ['compensation', before.compNote !== after.compNote],
  ];
  return changed.filter(([, differs]) => differs).map(([what]) => what);
}

/**
 * Stores `raw` as the opportunity's posting and records it on the timeline. Throws 404 when the
 * opportunity is not the caller's, 409 `already_described` when it already has a description of the
 * user's, 409 `description_changed` when the description changed before it could write (#858), and
 * 422 `invalid_posting` when the posting carries no description text.
 *
 * `note` (issue #114) is findPosting's large-board truncation caveat, carried over onto the
 * timeline entry when a single confident match from a board read only in part is attached
 * automatically: the moment's toast is gone in seconds, but the fact it describes (this board
 * was not read in full) stays true, so it belongs on the durable record, not only in the toast.
 */
export async function attachPosting(
  ...args: Parameters<typeof attachPostingSaying>
): Promise<OpportunityView> {
  return (await attachPostingSaying(...args)).opportunity;
}

/**
 * attachPosting, with what it changed on a posting already confirmed (#866): null on a first
 * attach, empty when nothing changed. Worked out against the row the write replaced, as it was held:
 * any other copy can be old, and an edit made meanwhile is not the attach's change.
 */
export async function attachPostingSaying(
  ...args: Parameters<typeof attachOnce>
): Promise<Awaited<ReturnType<typeof attachOnce>>> {
  try {
    return await attachOnce(...args);
  } catch (err) {
    // Another search found the same posting and wrote it as this one did (#871): its link is what there is
    // now, and once more it is only that, which attachOnce judges as it reads.
    if (!(err instanceof SearchBasisChanged) || args[7]?.ifBasis === undefined) throw err;
    return await attachOnce(...args);
  }
}

async function attachOnce(
  db: Db,
  ctx: UserCtx,
  opportunityId: string,
  raw: NormalizedPosting,
  how: AttachSource,
  note?: string,
  /**
   * Where the identity of an embedded Greenhouse job (`?gh_jid=`, #398) comes from: `readFrom`
   * when the posting came out of a board read just made, which is the proof itself; else `sctx`
   * to check a link on Greenhouse's API. With neither, a verified identity is only kept.
   */
  identity: { readFrom?: ReadFrom; sctx?: Pick<SourceContext, 'fetch' | 'log'> } = {},
  /**
   * #756 (tl): when the user wrote the description, confirm the posting from this board copy
   * without touching the description (design D11), instead of refusing; on a posting confirmed
   * already too (#812, tl: a Refetch re-checks the board). Find posting and a picked board row
   * only; pasted text is still refused.
   *
   * `byFindPosting` (#866): on a posting already confirmed this is a Refetch, not the user's choice
   * of a posting. So one that changes nothing writes no timeline entry (the same line would pile
   * up), and the confirmation stays what it was (below). A row the user picked is always recorded.
   *
   * `replaceAgreed` (#858): the fingerprint of the description the user agreed to lose, which
   * allows replacing it at `edited` (replaceAllowedByFlag).
   *
   * `ifBasis` (#892): what the search that found the posting went by. Changed since, SearchBasisChanged,
   * with nothing written and nothing asked. What the user hands over themselves was found by no search.
   * `ifState` (#871): the posting's state as that search read it; another since, PostingSuperseded. A row
   * the user picked has none.
   *
   * `pastedBeside` (#1075): what the user pasted was made beside this company and link, as the route read
   * them before it read any page. The link must still be that one when it is written, and the company too
   * when the identity was proven on Greenhouse's API for it: otherwise 409 `opportunity_changed`, with
   * nothing written. A paste is not retried.
   */
  opts: {
    keepDescription?: boolean;
    byFindPosting?: boolean;
    replaceAgreed?: string;
    ifBasis?: SearchBasis;
    ifState?: SearchState;
    pastedBeside?: Pick<SearchBasis, 'companyId' | 'postingUrl'>;
  } = {},
): Promise<{
  opportunity: OpportunityView;
  changed: PostingChange[] | null;
  /** The description is the user's, and was kept (#866). */
  keptDescription: boolean;
}> {
  const posting = sanitizePosting(raw);
  if (posting.descriptionMd == null || posting.descriptionMd === '') {
    throw new HttpError(
      422,
      'invalid_posting',
      'That posting has no description text.',
      undefined,
      { userFacing: true },
    );
  }
  const current = await getOpportunity(db, ctx, opportunityId);
  // Only saves the work before the write (a Greenhouse request among it): the write's own condition holds
  // the state, and is the guarantee (tl on #1087).
  if (opts.ifState !== undefined && stateMoved(opts.ifState, current))
    throw new PostingSuperseded();
  // The link the identity is worked out from: the posting's own, else the one stored (tl on #414).
  const link = posting.postingUrl ?? current.postingUrl;
  // Proven by a request now (#398): an embedded Greenhouse job's link with no identity kept for it. Any other
  // identity is worked out in `settle`, from the row the write holds, so it is the identity of the link
  // that is there (#1075).
  const sctx = identity.readFrom === undefined ? identity.sctx : undefined;
  const asks =
    link != null && postingAtsJobRefKeeping(link, current.atsJobRef) === null ? link : null;
  const pasted = opts.pastedBeside;
  const ifBasis: Partial<SearchBasis> | undefined =
    opts.ifBasis !== undefined
      ? basisWithLinkFound(opts.ifBasis, raw, current)
      : pasted === undefined
        ? undefined
        : // What a Greenhouse identity was proven for is the company's boards (#785).
          {
            postingUrl: pasted.postingUrl,
            ...(sctx !== undefined && asks !== null && greenhouseJidOf(asks) !== null
              ? { companyId: pasted.companyId }
              : {}),
          };
  const stale = ifBasis === undefined ? [] : basisChanges(ifBasis, current);
  if (stale.length > 0) throw pasted === undefined ? new SearchBasisChanged(stale) : pasteChanged();
  // The user's own writing outranks any board (design D11). A description the system wrote,
  // such as a browser capture's page text, is replaceable by the posting it was waiting for.
  const usersOwn =
    !replaceAllowedByFlag(current, opts.replaceAgreed) &&
    !isSystemWritten(current.descriptionMd, current.descriptionFingerprint);
  // The user's own description is kept, and the posting only confirmed, when asked to (#756), the
  // posting settled already or not (#812); otherwise their writing still refuses the attach.
  const keep = usersOwn && opts.keepDescription === true;
  if (usersOwn && !keep) {
    throw new HttpError(
      409,
      'already_described',
      'This opportunity already has a description. Edit it instead.',
      undefined,
      { userFacing: true },
    );
  }
  // A posting with no link of its own writes none: the one stored stays, whatever it is by then (#1075).
  const own = posting.postingUrl == null ? {} : { postingUrl: posting.postingUrl };
  const patch: UpdateOpportunityInput = keep
    ? // Only the link: the description, and the facts beside it, stay the user's (#756).
      own
    : {
        descriptionMd: posting.descriptionMd,
        // Written together, or the next board run reads this write as a user edit.
        descriptionFingerprint: descriptionFingerprint(posting.descriptionMd),
        ...own,
      };
  // Only where the row the write holds has none (#1075): a fact saved meanwhile is the user's.
  const fill: PostingFill | undefined = keep
    ? undefined
    : { location: posting.location, remote: posting.remote, compNote: posting.compNote };
  // Before any write: a check on Greenhouse's API is a request (#398).
  const proven =
    sctx !== undefined && asks !== null
      ? await verifyEmbeddedGreenhouse(db, ctx, current, asks, sctx)
      : undefined;
  const identityOf = (was: OpportunityView): AtsJobRef | null => {
    if (proven !== undefined) return proven;
    // The stored link's, where the posting has none of its own (tl on #414).
    const there = posting.postingUrl ?? was.postingUrl;
    return identity.readFrom !== undefined
      ? boardReadAtsJobRef(
          { postingUrl: there, externalId: posting.externalId },
          identity.readFrom,
          Date.now(),
        )
      : postingAtsJobRefKeeping(there, was.atsJobRef);
  };
  await racePoint('posting.attach');
  /** What the write changed of the row it replaced, as that was held: an edit made meanwhile is not its. */
  interface Wrote {
    was: OpportunityView;
    atsJobRef: AtsJobRef | null;
    changes: PostingChange[];
    refetch: boolean;
    byRefetch: boolean;
  }
  let wrote: Wrote | undefined;
  const settle = (was: OpportunityView): PostingSettle => {
    const atsJobRef = identityOf(was);
    const changes = postingChanges(was, { ...was, ...patch, ...filledFrom(was, fill), atsJobRef });
    // Issue #255: a Refetch calls this on an opportunity already `confirmed`; the timeline says
    // so distinctly rather than reading identically to the first match.
    const refetch = was.postingState === 'confirmed';
    const byRefetch = refetch && opts.byFindPosting === true;
    wrote = { was, atsJobRef, changes, refetch, byRefetch };
    // A Refetch is not the user's confirmation (tl and qa on #930): with their description kept, or
    // with nothing changed, the state is left as it is. A matched posting they edited since stays
    // matched, and what they confirmed stays theirs. No later pass reads the kept text as the
    // employer's for that: its fingerprint does not match, so a re-derive refuses it and a check
    // flags it, as between the edit and the Refetch. One that took the board's text is a match.
    const leaveState = byRefetch && (keep || changes.length === 0);
    // A posting the user chose or pasted is settled, not waiting on a board search (design D17).
    // Its ATS identity is the stored URL's, written with the confirm (issue #137): null when that
    // URL is not a recognised board, so a ref from an earlier posting never survives this one. A
    // `gh_jid` link's is the board's, proven above (#398).
    return leaveState
      ? { atsJobRef }
      : {
          postingState: 'confirmed',
          // A kept description is the user's: user_confirmed, so a later reconcile or re-derive
          // never reads it as the employer's copy (tl on #756; as postingConfirm does).
          postingStateDetail: keep ? 'user_confirmed' : null,
          atsJobRef,
        };
  };
  // Only while the description is the one all of the above was decided from (#858): whose it is, and
  // whether the user agreed to lose it. A check on Greenhouse's API can take seconds.
  let updated: OpportunityView;
  try {
    updated = await updateOpportunity(db, ctx, opportunityId, patch, {
      ifDescription: current,
      settle,
      ifBasis,
      ifState: opts.ifState,
      ...(fill === undefined ? {} : { fill }),
      // Its identity is the company's and link's (#785): written one at a time with their saves, whatever it
      // writes besides: before #1075 every attach wrote a link, and so waited.
      userLock: true,
    });
  } catch (err) {
    if (pasted !== undefined && err instanceof SearchBasisChanged) throw pasteChanged();
    if (!(err instanceof DescriptionChanged)) throw err;
    throw new HttpError(
      409,
      'description_changed',
      "This opportunity's description changed while the posting was being attached, so nothing was changed. Check the description, then try again.",
      undefined,
      { userFacing: true },
    );
  }
  const { was, atsJobRef, changes, refetch, byRefetch } = wrote!;
  const said = { opportunity: updated, changed: refetch ? changes : null, keptDescription: keep };
  if (byRefetch && changes.length === 0) return said;
  // A row picked again that kept the user's description and is the same job changed no text: a check
  // (#812, tl). Another job (a row the user picked) is a change, and said as one (qa on #830).
  const sameJob =
    refetch &&
    was.atsJobRef != null &&
    atsJobRef != null &&
    was.atsJobRef.kind === atsJobRef.kind &&
    was.atsJobRef.externalId === atsJobRef.externalId;
  // "Checked" only when nothing at all was rewritten (#835, qa on #830): a link or a board token
  // replaced is a change, and is named as one.
  const linkChanged = patch.postingUrl !== undefined && patch.postingUrl !== was.postingUrl;
  const orgChanged = sameJob && was.atsJobRef?.org !== atsJobRef?.org;
  const checkedOnly = keep && sameJob && !linkChanged && !orgChanged;
  const facts = changes.filter((c) => ['location', 'remote', 'compensation'].includes(c));
  const howSaid = [
    checkedOnly
      ? "Checked on the company's board; your description was kept."
      : ((refetch ? HOW_SAID_REFETCH : HOW_SAID).get(how) ?? ''),
    refetch && linkChanged ? "The posting link was updated to the board's." : '',
    // What the rest of a Refetch changed (#866, qa on #860). Pasted text is not the board's.
    refetch && how !== 'paste' && changes.includes('description')
      ? "The description was updated to the board's."
      : '',
    refetch && how !== 'paste' && facts.length > 0
      ? `Took ${facts.join(', ')} from the board.`
      : '',
    keep && !checkedOnly ? 'Your own description was kept.' : '',
  ]
    .filter((l) => l !== '')
    .join(' ');
  await createActivity(db, ctx, opportunityId, {
    kind: 'link',
    title: 'Job posting attached',
    bodyMd: [`${posting.company}: ${posting.title}`, howSaid, note ?? '']
      .filter((l) => l !== '')
      .join('\n'),
    occurredAt: Date.now(),
    participants: [],
    externalUrl: posting.postingUrl,
  });
  return said;
}

/** A paste made beside a company or link that is another by now (#1075): nothing of it is written. */
const pasteChanged = (): HttpError =>
  new HttpError(
    409,
    'opportunity_changed',
    'The company or the posting link changed while the posting was being attached, so nothing was changed. Check them, then paste it again.',
    undefined,
    { userFacing: true },
  );

/**
 * Records a posting identified through its own `gh_jid` link (#813): Find posting checked the job
 * on Greenhouse's API and set its identity, with no posting text read, so nothing is attached.
 * The same kind of entry as an attach, so the timeline says how every posting was found. `kept`:
 * it also confirmed the posting, and the user's own description stays as it was.
 */
export async function recordIdentified(
  db: Db,
  ctx: UserCtx,
  opportunityId: string,
  boardUrl: string,
  opts: { kept: boolean },
): Promise<void> {
  await createActivity(db, ctx, opportunityId, {
    kind: 'link',
    title: 'Job posting identified',
    bodyMd: [
      'Recognised on Greenhouse, by the job its posting link names.',
      opts.kept ? 'Your own description was kept.' : '',
    ]
      .filter((l) => l !== '')
      .join(' '),
    occurredAt: Date.now(),
    participants: [],
    externalUrl: boardUrl,
  });
}
