// Opportunities and their lifecycle (FR-O1, O2, O5). Stage changes go through
// applyTransition from @opportun/core and write opportunities + stage_history in one
// transaction, so a rejected transition writes nothing.
import { enqueueCompanyDomainResolve } from '../lib/companyDomainQueue';
import {
  and,
  count,
  eq,
  getTableColumns,
  inArray,
  isNull,
  max,
  ne,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import {
  ACTIVE_PIPELINE_STAGES,
  applyTransition,
  dedupeKey,
  InvalidTransitionError,
  newId,
  OPPORTUNITY_STAGES,
  type AtsJobRef,
  type ClosedReason,
  type DismissReason,
  type OpportunityStage,
  type PinnedJob,
  type PostingState,
  type PostingStateDetail,
  type SourceKind,
} from '@opportun/core';
import {
  activities,
  applicationSubmissions,
  attachments,
  communications,
  companies,
  discoveryResults,
  dismissalFeedback,
  nextSteps,
  opportunities,
  resumes,
  roleTargets,
  stageHistory,
  resumeSends,
  SCHEMA_DIALECT,
} from '../db/schema';
import { namesAnotherJob, postingAtsJobRefKeeping } from '../lib/atsJobRef';
import { racePoint } from '../lib/racePoints';
import {
  attemptIdsOf,
  lapseMergedReview,
  liveAttemptId,
  lockAttemptsOf,
  lockLiveAttempt,
  markPostingChanged,
  recordMerged,
} from './submissions';
import { duplicate, HttpError, notFound } from '../lib/errors';
import { isSystemWritten } from '../lib/postingFingerprint';
import { lastActivityAt } from './activities';
import type { Db, Exec, UserCtx } from './base';
import { ownedBy, ownedSql } from './base';
import { findOrCreateCompanySync } from './companies';
import { detectDedupeCandidates, rejectDedupeCandidate } from './opportunityDedupe';
import { likeContains, orderBy, sortColumns, type ListOpts, type Page } from './list';
import {
  indexActivity,
  indexOpportunity,
  removeFromIndex,
  removeOpportunityFromIndex,
} from './search';
import {
  isUniqueViolation,
  lockScope,
  rawAll,
  rawGet,
  runCount,
  withTransaction,
} from '../db/client';

export type OpportunityRow = typeof opportunities.$inferSelect;
/**
 * An opportunity as the API returns it: the row plus its company's name and the ids of any
 * opportunity it is flagged as a possible duplicate with, from either direction (#9). The raw
 * `possibleDuplicateOf` column is one-directional and not exposed itself; see
 * reverseDuplicatesOf.
 */
export type OpportunityView = OpportunityRow & {
  companyName: string;
  /** Null until a homepage is confidently resolved (issue #239); never a guess. */
  companyDomain: string | null;
  possibleDuplicates: string[];
  /** Issue #255: true when the description is the user's own writing. */
  descriptionIsUserWritten: boolean;
  /** Issue #264: true when a 'capture' activity exists on this opportunity's timeline, so the
   *  client knows whether re-deriving a description from it is even possible. */
  hasCapturedPage: boolean;
  /** The newest timeline entry's time that is not after now, not counting the opportunity's own
   *  creation; null when there is no such entry (https://github.com/bgoleno/opportun/issues/25,
   *  activities.ts lastActivityAt). */
  lastActivityAt: number | null;
};

export interface CreateOpportunityInput {
  companyName: string;
  title: string;
  descriptionMd?: string | null | undefined;
  postingUrl?: string | null | undefined;
  sourceKind: SourceKind;
  location?: string | null | undefined;
  remote?: boolean | null | undefined;
  compNote?: string | null | undefined;
  roleTargetId?: string | null | undefined;
  priority?: number | undefined;
  /** Where it came from, e.g. the discovery result id for an accepted result. */
  sourceRef?: string | null | undefined;
}

export type UpdateOpportunityInput = Partial<
  Omit<CreateOpportunityInput, 'sourceKind' | 'priority' | 'sourceRef'> & {
    priority: number;
    stageDetail: string | null;
    /** Manual position within a stage (issue #240): a drag reorder sets this directly. */
    sortOrder: number;
    /**
     * SHA-256 of the description being written, so a later board merge can tell its own
     * writing from the user's (design D11). Internal only: the PATCH route builds its body
     * from an explicit field list, so this is not reachable from the API.
     */
    descriptionFingerprint: string | null;
  }
>;

export interface StageChange {
  to: OpportunityStage;
  closedReason?: ClosedReason | undefined;
  dismissedReason?: DismissReason | undefined;
  note?: string | undefined;
  /** Required to leave a terminal stage (closed/dismissed) for a chain stage. */
  reopen?: boolean | undefined;
}

const TERMINAL: ReadonlySet<OpportunityStage> = new Set(['dismissed', 'closed']);

/**
 * Appends to the bottom of a stage's manual order (issue #240): one past the highest
 * `sortOrder` already in that stage for this user, or 0 for the first card in it. Used both
 * for a brand-new opportunity and for one arriving in a stage via a stage change -- a card
 * never inherits a rank from wherever it came from.
 */
async function nextSortOrder(exec: Exec, ctx: UserCtx, stage: OpportunityStage): Promise<number> {
  const row = await exec
    .select({ max: max(opportunities.sortOrder) })
    .from(opportunities)
    .where(and(ownedBy(opportunities.userId, ctx), eq(opportunities.stage, stage)))
    .get();
  return row?.max === null || row?.max === undefined ? 0 : row.max + 10;
}

/**
 * Orders stages by lifecycle position rather than alphabetically. The positions are inline
 * integer literals: bound parameters would be typed text on Postgres and sort as strings
 * ('10' before '2').
 */
const STAGE_ORDER = sql`CASE ${opportunities.stage} ${sql.join(
  OPPORTUNITY_STAGES.map((s, i) => sql`WHEN ${s} THEN ${sql.raw(String(i))}`),
  sql` `,
)} END`;

export const OPPORTUNITY_SORTS = sortColumns({
  title: opportunities.title,
  companyName: companies.name,
  stage: STAGE_ORDER,
  priority: opportunities.priority,
  sortOrder: opportunities.sortOrder,
  createdAt: opportunities.createdAt,
  updatedAt: opportunities.updatedAt,
});

const viewColumns = {
  ...getTableColumns(opportunities),
  companyName: companies.name,
  companyDomain: companies.domain,
};

function selectView(exec: Exec) {
  return exec
    .select(viewColumns)
    .from(opportunities)
    .innerJoin(companies, eq(companies.id, opportunities.companyId));
}

function owned(ctx: UserCtx, id: string): SQL | undefined {
  return and(ownedBy(opportunities.userId, ctx), eq(opportunities.id, id));
}

/**
 * Every other opportunity (this user's) whose possibleDuplicateOf points at one of `ids`,
 * grouped by the id it points at: the reverse half of the relationship (#9). The column itself
 * is one-directional (the override names what it overrode), so the row it names would
 * otherwise show no badge at all.
 */
async function reverseDuplicatesOf(
  exec: Exec,
  ctx: UserCtx,
  ids: string[],
): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (ids.length === 0) return out;
  const rows = await exec
    .select({ id: opportunities.id, possibleDuplicateOf: opportunities.possibleDuplicateOf })
    .from(opportunities)
    .where(and(ownedBy(opportunities.userId, ctx), inArray(opportunities.possibleDuplicateOf, ids)))
    .all();
  for (const row of rows) {
    if (row.possibleDuplicateOf === null) continue;
    out.set(row.possibleDuplicateOf, [...(out.get(row.possibleDuplicateOf) ?? []), row.id]);
  }
  return out;
}

/**
 * A view-only derived field (issue #255): true when the stored description is the user's own
 * writing rather than the system's. Refetch's confirmation warning depends on this, and the
 * raw `descriptionFingerprint` it's computed from stays internal -- exposing the hash itself
 * would invite a client to start reasoning about it instead of just asking the one question
 * that matters.
 */
function withDescriptionAuthorship<
  T extends { descriptionMd: string | null; descriptionFingerprint: string | null },
>(row: T): T & { descriptionIsUserWritten: boolean } {
  return {
    ...row,
    descriptionIsUserWritten: !isSystemWritten(row.descriptionMd, row.descriptionFingerprint),
  };
}

/**
 * Ids (of `ids`) that own at least one 'capture' activity, batched the same way
 * reverseDuplicatesOf is: one query for a whole page of rows rather than one per row.
 */
async function capturedOpportunityIds(
  exec: Exec,
  ctx: UserCtx,
  ids: string[],
): Promise<Set<string>> {
  const out = new Set<string>();
  if (ids.length === 0) return out;
  const rows = await exec
    .selectDistinct({ opportunityId: activities.opportunityId })
    .from(activities)
    .where(
      and(
        ownedBy(activities.userId, ctx),
        inArray(activities.opportunityId, ids),
        eq(activities.kind, 'capture'),
      ),
    )
    .all();
  for (const row of rows) out.add(row.opportunityId);
  return out;
}

/**
 * A view-only derived field (issue #264): true when the opportunity has a stored capture to
 * re-derive a description from.
 */
function withHasCapturedPage<T extends { id: string }>(
  row: T,
  captured: Set<string>,
): T & { hasCapturedPage: boolean } {
  return { ...row, hasCapturedPage: captured.has(row.id) };
}

/** A view-only derived field (issue #25): what the pipeline card dates a non-new card by. */
function withLastActivityAt<T extends { id: string }>(
  row: T,
  latest: Map<string, number>,
): T & { lastActivityAt: number | null } {
  return { ...row, lastActivityAt: latest.get(row.id) ?? null };
}

function withPossibleDuplicates<T extends { id: string; possibleDuplicateOf: string | null }>(
  row: T,
  reverse: Map<string, string[]>,
): T & { possibleDuplicates: string[] } {
  return {
    ...row,
    possibleDuplicates: [
      ...(row.possibleDuplicateOf === null ? [] : [row.possibleDuplicateOf]),
      ...(reverse.get(row.id) ?? []),
    ],
  };
}

async function getViewSync(exec: Exec, ctx: UserCtx, id: string): Promise<OpportunityView> {
  const row = await selectView(exec).where(owned(ctx, id)).get();
  if (row === undefined) throw notFound();
  return withLastActivityAt(
    withDescriptionAuthorship(
      withHasCapturedPage(
        withPossibleDuplicates(row, await reverseDuplicatesOf(exec, ctx, [id])),
        await capturedOpportunityIds(exec, ctx, [id]),
      ),
    ),
    await lastActivityAt(exec, ctx, [id]),
  );
}

async function assertRoleTargetOwned(
  exec: Exec,
  ctx: UserCtx,
  roleTargetId: string,
): Promise<void> {
  const row = await exec
    .select({ id: roleTargets.id })
    .from(roleTargets)
    .where(and(ownedBy(roleTargets.userId, ctx), eq(roleTargets.id, roleTargetId)))
    .get();
  if (row === undefined) throw notFound();
}

/**
 * Claims `key` for opportunity `selfId` (or a new row). A live holder is a 409 duplicate;
 * a dismissed holder gives the key up so the new live row is the one future dedupe sees.
 */
async function claimDedupeKey(
  exec: Exec,
  ctx: UserCtx,
  key: string,
  selfId: string | null,
): Promise<void> {
  const holder = await exec
    .select({ id: opportunities.id, stage: opportunities.stage })
    .from(opportunities)
    .where(
      and(
        ownedBy(opportunities.userId, ctx),
        eq(opportunities.dedupeKey, key),
        selfId === null ? undefined : ne(opportunities.id, selfId),
      ),
    )
    .get();
  if (holder === undefined) return;
  if (holder.stage !== 'dismissed') throw duplicate(holder.id);
  await exec
    .update(opportunities)
    .set({ dedupeKey: null })
    .where(and(ownedBy(opportunities.userId, ctx), eq(opportunities.id, holder.id)))
    .run();
}

/** The id of the live (non-dismissed) opportunity currently holding `key`, if any. */
async function liveDuplicateId(exec: Exec, ctx: UserCtx, key: string): Promise<string | undefined> {
  const holder = await exec
    .select({ id: opportunities.id, stage: opportunities.stage })
    .from(opportunities)
    .where(and(ownedBy(opportunities.userId, ctx), eq(opportunities.dedupeKey, key)))
    .get();
  return holder !== undefined && holder.stage !== 'dismissed' ? holder.id : undefined;
}

export async function getOpportunity(db: Exec, ctx: UserCtx, id: string): Promise<OpportunityView> {
  return await getViewSync(db, ctx, id);
}

export interface OpportunityFilters {
  stage?: OpportunityStage[] | undefined;
  companyId?: string | undefined;
  q?: string | undefined;
}

export async function listOpportunities(
  db: Db,
  ctx: UserCtx,
  opts: ListOpts & OpportunityFilters,
): Promise<Page<OpportunityView>> {
  const where = and(
    ownedBy(opportunities.userId, ctx),
    opts.stage === undefined ? undefined : inArray(opportunities.stage, opts.stage),
    opts.companyId === undefined ? undefined : eq(opportunities.companyId, opts.companyId),
    opts.q === undefined
      ? undefined
      : or(likeContains(opportunities.title, opts.q), likeContains(companies.name, opts.q)),
  );
  const rows = await selectView(db)
    .where(where)
    .orderBy(...orderBy(opts.sort, '-updatedAt', OPPORTUNITY_SORTS, opportunities.id))
    .limit(opts.limit)
    .offset(opts.offset)
    .all();
  const ids = rows.map((r) => r.id);
  const reverse = await reverseDuplicatesOf(db, ctx, ids);
  const captured = await capturedOpportunityIds(db, ctx, ids);
  const latest = await lastActivityAt(db, ctx, ids);
  const items = rows.map((r) =>
    withLastActivityAt(
      withDescriptionAuthorship(withHasCapturedPage(withPossibleDuplicates(r, reverse), captured)),
      latest,
    ),
  );
  const total =
    (
      await db
        .select({ n: count() })
        .from(opportunities)
        .innerJoin(companies, eq(companies.id, opportunities.companyId))
        .where(where)
        .get()
    )?.n ?? 0;
  return { items, total };
}

/**
 * Creates an opportunity in stage `discovered` with its initial stage_history row.
 * A dedupe key held by a live (non-dismissed) opportunity is a 409 duplicate unless
 * `force`, in which case the new row is stored with a NULL dedupe key and so sits outside
 * future dedupe matching. The overridden opportunity's id is kept as possibleDuplicateOf
 * (#9): it is known for certain at exactly this instant, and the unique dedupe index
 * guarantees dedupeKey equality can never recover it later.
 */
export async function createOpportunity(
  db: Exec,
  ctx: UserCtx,
  input: CreateOpportunityInput,
  opts: { force?: boolean } = {},
): Promise<OpportunityView> {
  return await withTransaction(db, async (tx) => {
    // The user's lock before the claim, which can write a dismissed holder's row: the company lookup
    // takes it anyway, and an update holding it while waiting on that row would close a cycle
    // (#889; lock order: submissionScope).
    await lockScope(tx, userScope(ctx));
    if (input.roleTargetId != null) await assertRoleTargetOwned(tx, ctx, input.roleTargetId);
    const key = dedupeKey(input.companyName, input.title, input.location);
    let storedKey: string | null = key;
    let possibleDuplicateOf: string | null = null;
    const liveDup = opts.force === true ? await liveDuplicateId(tx, ctx, key) : undefined;
    if (liveDup !== undefined) {
      storedKey = null;
      possibleDuplicateOf = liveDup;
    } else {
      await claimDedupeKey(tx, ctx, key, null);
    }
    // The key claimed, the company not yet looked up: where a claim and the user's lock could cross
    // (test/opportunityUpdateRace.test.ts).
    await racePoint('opportunities.create.locked');
    const company = await findOrCreateCompanySync(tx, ctx, input.companyName);
    const sortOrder = await nextSortOrder(tx, ctx, 'discovered');
    const now = Date.now();
    const id = newId();
    await tx
      .insert(opportunities)
      .values({
        id,
        userId: ctx.userId,
        companyId: company.id,
        roleTargetId: input.roleTargetId ?? null,
        title: input.title,
        descriptionMd: input.descriptionMd ?? null,
        postingUrl: input.postingUrl ?? null,
        sourceKind: input.sourceKind,
        sourceRef: input.sourceRef ?? null,
        location: input.location ?? null,
        remote: input.remote ?? null,
        compNote: input.compNote ?? null,
        stage: 'discovered',
        priority: input.priority ?? 2,
        sortOrder,
        dedupeKey: storedKey,
        possibleDuplicateOf,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    await tx
      .insert(stageHistory)
      .values({
        id: newId(),
        userId: ctx.userId,
        opportunityId: id,
        fromStage: null,
        toStage: 'discovered',
        note: null,
        at: now,
      })
      .run();
    await detectDedupeCandidates(
      tx,
      ctx,
      id,
      input.companyName,
      input.title,
      possibleDuplicateOf !== null,
      now,
    );
    const view = await getViewSync(tx, ctx, id);
    await indexOpportunity(tx, ctx, view);
    return view;
  });
}

/** The row's description, text and fingerprint, is this one (null is equal to null). */
function descriptionIs(
  was: Pick<OpportunityRow, 'descriptionMd' | 'descriptionFingerprint'>,
): SQL | undefined {
  return and(
    was.descriptionMd === null
      ? isNull(opportunities.descriptionMd)
      : eq(opportunities.descriptionMd, was.descriptionMd),
    was.descriptionFingerprint === null
      ? isNull(opportunities.descriptionFingerprint)
      : eq(opportunities.descriptionFingerprint, was.descriptionFingerprint),
  );
}

/**
 * What a search for an opportunity's posting goes by, as it was stored when the search read it
 * (https://github.com/bgoleno/opportun/issues/892): what it found holds only while they are the same.
 */
export interface SearchBasis {
  companyId: string | null;
  title: string;
  postingUrl: string | null;
}

const BASIS_FIELDS = [
  ['companyId', 'company', opportunities.companyId],
  ['title', 'title', opportunities.title],
  ['postingUrl', 'posting link', opportunities.postingUrl],
] as const;
export type BasisField = (typeof BASIS_FIELDS)[number][1];

export const searchBasisOf = (opp: SearchBasis): SearchBasis => ({
  companyId: opp.companyId,
  title: opp.title,
  postingUrl: opp.postingUrl,
});

/**
 * `was`, or with the very link that was found, where that is the opportunity's by now: another search found
 * the same posting and wrote it first (#871), and what this one found holds.
 */
export const basisWithLinkFound = (
  was: SearchBasis,
  found: { postingUrl?: string | null },
  now: SearchBasis,
): SearchBasis =>
  found.postingUrl != null && now.postingUrl === found.postingUrl
    ? { ...was, postingUrl: found.postingUrl }
    : was;

/** What of `was` is another in `now`: exactly, null only being null. */
export function basisChanges(was: Partial<SearchBasis>, now: SearchBasis): BasisField[] {
  return BASIS_FIELDS.filter(
    // eslint-disable-next-line security/detect-object-injection -- a BASIS_FIELDS literal
    ([field]) => was[field] !== undefined && was[field] !== now[field],
  ).map(([, name]) => name);
}

/** The same comparison, in a write's own condition. */
function basisIs(was: Partial<SearchBasis>): SQL | undefined {
  return and(
    ...BASIS_FIELDS.map(([field, , column]) => {
      // eslint-disable-next-line security/detect-object-injection -- a BASIS_FIELDS literal
      const value = was[field];
      if (value === undefined) return undefined;
      return value === null ? isNull(column) : eq(column, value);
    }),
  );
}

/** A write's `ifBasis` no longer holds, in `fields`: nothing was written (#892). */
export class SearchBasisChanged extends Error {
  override name = 'SearchBasisChanged';
  constructor(readonly fields: BasisField[]) {
    super(`changed meanwhile: ${fields.join(', ')}`);
  }
}

/**
 * The posting's state as a search read it: another since, someone else settled the posting (another search,
 * or the user), and what this one found or did not is nothing to it
 * (https://github.com/bgoleno/opportun/issues/871).
 */
export type SearchState = Pick<OpportunityRow, 'postingState' | 'postingStateDetail'>;

const STATE_FIELDS = [
  ['postingState', opportunities.postingState],
  ['postingStateDetail', opportunities.postingStateDetail],
] as const;

export const searchStateOf = (opp: SearchState): SearchState => ({
  postingState: opp.postingState,
  postingStateDetail: opp.postingStateDetail,
});

export const stateMoved = (was: SearchState, now: SearchState): boolean =>
  // eslint-disable-next-line security/detect-object-injection -- a STATE_FIELDS literal
  STATE_FIELDS.some(([field]) => was[field] !== now[field]);

/** The same comparison, in a write's own condition; no state is a state. */
function stateIs(was: SearchState): SQL | undefined {
  return and(
    ...STATE_FIELDS.map(([field, column]) => {
      // eslint-disable-next-line security/detect-object-injection -- a STATE_FIELDS literal
      const value = was[field];
      return value === null ? isNull(column) : eq(column, value);
    }),
  );
}

/** A write's `ifState` no longer holds: nothing was written (#871). */
export class PostingSuperseded extends Error {
  override name = 'PostingSuperseded';
}

/** What a write of a search's asks of the row, in its own condition. */
interface SearchConditions {
  ifState?: SearchState | undefined;
  ifBasis?: Partial<SearchBasis> | undefined;
  ifDescription?: Pick<OpportunityRow, 'descriptionMd' | 'descriptionFingerprint'> | undefined;
}

const conditionsHold = (asked: SearchConditions): SQL | undefined =>
  and(
    asked.ifState === undefined ? undefined : stateIs(asked.ifState),
    asked.ifBasis === undefined ? undefined : basisIs(asked.ifBasis),
    asked.ifDescription === undefined ? undefined : descriptionIs(asked.ifDescription),
  );

/** Of the row as it is: the state first, then what the search went by. Nothing is said of the text. */
export function assertSearchHolds(asked: SearchConditions, now: OpportunityView): void {
  if (asked.ifState !== undefined && stateMoved(asked.ifState, now)) throw new PostingSuperseded();
  if (asked.ifBasis === undefined) return;
  const changed = basisChanges(asked.ifBasis, now);
  if (changed.length > 0) throw new SearchBasisChanged(changed);
}

/** After a write that met no row: which of its conditions it was. Not found when the row is gone. */
async function unmet(tx: Exec, ctx: UserCtx, id: string, asked: SearchConditions): Promise<Error> {
  try {
    assertSearchHolds(asked, await getViewSync(tx, ctx, id));
  } catch (err) {
    return err as Error;
  }
  if (asked.ifDescription !== undefined) return new DescriptionChanged();
  // As they were again by now.
  return asked.ifBasis === undefined ? new PostingSuperseded() : new SearchBasisChanged([]);
}

/** What an attach or a check settles with the fields it writes. */
export interface PostingSettle {
  /** Undefined leaves the state as it is (#866: a Refetch is not a confirmation). */
  postingState?: PostingState | null | undefined;
  postingStateDetail?: PostingStateDetail | null | undefined;
  atsJobRef: AtsJobRef | null;
}

/** updateOpportunity's `ifDescription` no longer holds: nothing was written. */
export class DescriptionChanged extends Error {
  override name = 'DescriptionChanged';
}

/**
 * The user's lock (lock order: submissionScope). A create, and an update of the company, title,
 * location or posting link, hold it from before they read what they write from (#889).
 */
const userScope = (ctx: UserCtx): string => `user:${ctx.userId}`;

/** Facts a posting brings, written only where the opportunity has none (#1075). */
export type PostingFill = Partial<Pick<UpdateOpportunityInput, 'location' | 'remote' | 'compNote'>>;

/** Of `fill`, what `was` has none of: one rule for what is written and for what is said to be. */
export function filledFrom(was: OpportunityView, fill: PostingFill | undefined): PostingFill {
  const filled: PostingFill = {};
  if (fill === undefined) return filled;
  if (was.location == null && fill.location != null) filled.location = fill.location;
  if (was.remote == null && fill.remote != null) filled.remote = fill.remote;
  if (was.compNote == null && fill.compNote != null) filled.compNote = fill.compNote;
  return filled;
}

interface UpdateOptions extends SearchConditions {
  atsJobRef?: AtsJobRef | null;
  settle?: (was: OpportunityView) => PostingSettle;
  fill?: PostingFill;
  /** Under the user's lock whatever the patch writes: an attach's identity and fill (tl on #1101). */
  userLock?: true;
}

/**
 * Edits descriptive fields. Changing company, title or location re-claims the dedupe key; a patch
 * with none of the three writes neither the company nor the key, so it cannot put back what another
 * save has changed since this one read the row. Those three, and a posting link, are saved one at a
 * time, under the user's lock and from a read made under it: each save's key and ATS identity come
 * from the company and link the last one left (#889).
 */
export async function updateOpportunity(
  db: Exec,
  ctx: UserCtx,
  id: string,
  patch: UpdateOpportunityInput,
  /**
   * The identity the new posting URL was given by a check made before this write (#398: a
   * `gh_jid` link proven on Greenhouse's API, lib/greenhouseEmbed). Without it a new URL keeps
   * or drops the identity by postingAtsJobRefKeeping, which asks nobody.
   *
   * `ifDescription`: write only while the description is still the one read before (#856), or
   * throw DescriptionChanged with nothing written. The text itself is compared, not only the
   * fingerprint: a user's save leaves the fingerprint as it was, which is how it is known to be
   * theirs (lib/postingFingerprint).
   *
   * `ifBasis`: the same for what a search went by (#892), or SearchBasisChanged. `ifState`: for the
   * posting's state as the search read it (#871), or PostingSuperseded, which comes before both.
   *
   * `settle`: the posting's state and identity, written by the same statement, so a link is never there
   * without its identity. Made from the row this write replaces, which is held from that read on; it only
   * computes. It can be called more than once (the write starts over for an application started meanwhile).
   *
   * `fill` (#1075): each of its facts is written only where the row this write holds has none, so a save made
   * while the caller read a page or asked a board stays the user's. A location is part of the dedupe key, so
   * one that could be filled is decided under the user's lock as a location save is (#889), and the key is
   * made again only when one is written: a key stored before a company rename stays as it is otherwise.
   *
   * `userLock`: the write waits for the user's lock even when its patch has no company, title, location or
   * link. An identity worked out from the company and link is then written one at a time with the saves of
   * those, and sees them (#785; tl on #1101).
   */
  opts: UpdateOptions = {},
): Promise<OpportunityView> {
  return await withEveryAttempt(() => updateOnce(db, ctx, id, patch, opts));
}

async function updateOnce(
  db: Exec,
  ctx: UserCtx,
  id: string,
  patch: UpdateOpportunityInput,
  opts: UpdateOptions,
): Promise<OpportunityView> {
  return await withTransaction(db, async (tx) => {
    let current = await getViewSync(tx, ctx, id);
    // A new posting URL will mark the live attempt (#144): its lock comes first, before the user's
    // below (lock order: submissionScope). Taken for any posting URL, the same one too: whether it
    // is a change is known only from the read made under the user's lock, below.
    // An identity is the same to it: it can be another job's under an unchanged link (#961).
    const mayMark = patch.postingUrl !== undefined || opts.settle !== undefined;
    const lockedAttempt = mayMark ? await lockLiveAttempt(tx, ctx, id) : null;
    if (mayMark) await racePoint('opportunities.update.attemptLocked');
    if (patch.roleTargetId != null) await assertRoleTargetOwned(tx, ctx, patch.roleTargetId);
    const { companyName, ...fields } = patch;
    const changesKey =
      companyName !== undefined || fields.title !== undefined || fields.location !== undefined;
    // A posting's location, where it has one: whether it is written is known only on the held row, below.
    const mayFillLocation = opts.fill?.location != null;
    // Two saves could each change one part of the key and each make it from the other's old part. So
    // could a link's identity be kept from a company another save has just changed (#785), or from a
    // link it has just replaced (tl on #910). So these are made one at a time, and from the row as
    // the last one left it: on Postgres the first read can be of before the locks were had.
    if (changesKey || mayFillLocation || opts.userLock === true || patch.postingUrl !== undefined) {
      await lockScope(tx, userScope(ctx));
      current = await getViewSync(tx, ctx, id);
    }
    const urlChanged = fields.postingUrl !== undefined && fields.postingUrl !== current.postingUrl;
    let settled: PostingSettle | undefined;
    let requisitionChanges = false;
    // The key is made again for a location written, and only then.
    let rekeys = changesKey;
    if (urlChanged || opts.settle !== undefined || opts.fill !== undefined) {
      // An application can have been started while this waited for the user's lock, with a lock this
      // doesn't hold and which comes before it: then the save is started over with it, nothing being
      // written yet (#913). The row is held against a start first, so none can come after the look:
      // one that waits for it reads the link again and is refused (createSubmissionDraft).
      if (!(await lockOpportunityRow(tx, ctx, id, true))) throw notFound();
      // Not all that write the row take the user's lock: from here it is as it stays.
      current = await getViewSync(tx, ctx, id);
      assertSearchHolds(opts, current);
      const filled = filledFrom(current, opts.fill);
      Object.assign(fields, filled);
      if (filled.location !== undefined) rekeys = true;
      settled = opts.settle?.(current);
      requisitionChanges =
        settled !== undefined && !sameRequisition(current.atsJobRef, settled.atsJobRef);
      if (urlChanged || requisitionChanges) await assertLiveAttemptHeld(tx, ctx, id, lockedAttempt);
    }
    let companyId = current.companyId;
    if (companyName !== undefined)
      companyId = (await findOrCreateCompanySync(tx, ctx, companyName)).id;
    let key = current.dedupeKey;
    if (rekeys && key !== null) {
      key = dedupeKey(
        companyName ?? current.companyName,
        fields.title ?? current.title,
        fields.location === undefined ? current.location : fields.location,
      );
      if (key !== current.dedupeKey) await claimDedupeKey(tx, ctx, key, id);
    }
    const now = Date.now();
    // A new posting URL brings its own ATS identity, or none (issue #137): a ref kept from the
    // old URL would name another requisition while the posting still reads confirmed (a URL
    // edit through PATCH leaves postingState as it is). A verified `gh_jid` identity survives
    // only while the new link names its job (#398).
    const newRef =
      opts.atsJobRef !== undefined
        ? opts.atsJobRef
        : postingAtsJobRefKeeping(fields.postingUrl, current.atsJobRef);
    // A `gh_jid` identity was proven on the company's own boards (#398), so it holds only for the
    // company it was checked against (#785): a company change drops it, and the route checks the
    // new company's boards. A board link's identity is the link's own, and stays.
    const kept = urlChanged ? newRef : current.atsJobRef;
    const dropForCompany =
      companyId !== current.companyId &&
      opts.atsJobRef === undefined &&
      kept?.verifiedVia === 'gh_jid';
    await racePoint('opportunities.update.locked');
    // The condition is in the UPDATE, not a check of `current`: on Postgres a save can commit
    // between that read and here, and only the statement itself sees the row as it then is.
    const written = await tx
      .update(opportunities)
      .set({
        ...fields,
        ...(dropForCompany ? { atsJobRef: null } : urlChanged ? { atsJobRef: newRef } : {}),
        ...settled,
        ...(companyName === undefined ? {} : { companyId }),
        ...(rekeys ? { dedupeKey: key } : {}),
        updatedAt: now,
      })
      .where(and(owned(ctx, id), conditionsHold(opts)))
      .returning({ id: opportunities.id });
    if (written.length === 0) {
      if (opts.ifBasis !== undefined || opts.ifState !== undefined)
        throw await unmet(tx, ctx, id, opts);
      // Deleted while this waited for its row (#917), or the condition no longer holds.
      throw opts.ifDescription === undefined ? notFound() : new DescriptionChanged();
    }
    // A new posting URL under a live attempt (#144): the attempt says so and its review lapses.
    // Another ATS identity is the same to it. Once for both.
    if (urlChanged || requisitionChanges) await markPostingChanged(tx, ctx, lockedAttempt, id, now);
    if (companyName !== undefined || fields.title !== undefined) {
      await detectDedupeCandidates(
        tx,
        ctx,
        id,
        companyName ?? current.companyName,
        fields.title ?? current.title,
        current.possibleDuplicateOf !== null,
        now,
      );
    }
    const view = await getViewSync(tx, ctx, id);
    if (fields.title !== undefined || fields.descriptionMd !== undefined) {
      await indexOpportunity(tx, ctx, view);
    }
    return view;
  });
}

/** How many cards one statement of a reorder writes. */
const REORDER_STATEMENT = 500;

export interface ReorderChange {
  id: string;
  sortOrder: number;
}

/**
 * Applies a whole column's manual-order renumbering in one transaction (issue #240 follow-up).
 * A full column renumber -- the shape reorderColumn produces whenever a reorder starts from a
 * tie, which every card's sortOrder default of 0 guarantees the *first* drag in an untouched
 * column will -- can touch most of a large column at once. N independent PATCH requests have
 * no atomicity: a failure partway through would leave the column's stored order inconsistent
 * with what the user was looking at, and the browser's per-origin connection cap turns N
 * requests into a queue the user can keep acting against while it drains. One transaction
 * makes it one request, all-or-nothing, instead.
 *
 * Each row is still scoped to `ctx.userId` through `owned()`; an id that is not this user's
 * (or does not exist) simply matches zero rows rather than erroring, the same permissiveness
 * `updateOpportunity` already has for a single id.
 */
export async function reorderOpportunities(
  db: Db,
  ctx: UserCtx,
  changes: ReorderChange[],
): Promise<void> {
  await withTransaction(db, async (tx) => {
    // The rows are written in the caller's order, and a merge holds two of them (#920).
    await lockScope(tx, userScope(ctx));
    const now = Date.now();
    // The last value for an id that is there twice, as one statement after another gave.
    const places = [...new Map(changes.map((c) => [c.id, c.sortOrder]))];
    // In statements of 500, not one a card: the user's lock is held for the whole of it, a capture
    // waits 5 s for that lock, and 2,000 round trips to a database in another zone take longer (#944).
    for (let i = 0; i < places.length; i += REORDER_STATEMENT) {
      const part = places.slice(i, i + REORDER_STATEMENT);
      const place = sql.join(
        part.map(([id, sortOrder]) => sql`WHEN ${id} THEN CAST(${sortOrder} AS integer)`),
        sql` `,
      );
      await tx
        .update(opportunities)
        .set({ sortOrder: sql`CASE ${opportunities.id} ${place} END`, updatedAt: now })
        .where(
          and(
            ownedBy(opportunities.userId, ctx),
            inArray(
              opportunities.id,
              part.map(([id]) => id),
            ),
          ),
        )
        .run();
    }
  });
}

/** The same requisition: the same ATS, board (without case) and job id, or both none. */
function sameRequisition(
  a: AtsJobRef | null | undefined,
  b: AtsJobRef | null | undefined,
): boolean {
  if (a == null || b == null) return (a ?? null) === (b ?? null);
  return (
    a.kind === b.kind &&
    (a.org ?? '').toLowerCase() === (b.org ?? '').toLowerCase() &&
    a.externalId === b.externalId
  );
}

/**
 * Records the ATS identity proven for the posting link the opportunity has now (#398: an
 * embedded Greenhouse job checked on Greenhouse's API), and nothing else: the description, the
 * posting state and the link stay as they are. Written only while the link, the company, whose boards
 * were asked (#785), the title (#892) and the posting's state (#871) are still `was`'s and no identity is
 * set, so one changed meanwhile, or an identity a writer set meanwhile, wins. Returns the opportunity, or
 * null when it was not written. A draft it names another job for is marked (writeFoundAtsJobRef, #1067).
 */
export async function recordAtsJobRef(
  db: Db,
  ctx: UserCtx,
  was: SearchBasis & SearchState & { id: string },
  ref: AtsJobRef,
): Promise<OpportunityView | null> {
  return await writeFoundAtsJobRef(
    db,
    ctx,
    was.id,
    ref,
    conditionsHold({ ifState: was, ifBasis: searchBasisOf(was) }),
  );
}

/**
 * Writes an identity found for an opportunity that has none (recordAtsJobRef, and the Greenhouse check's
 * setCheckedPostingRef), only while `holds` and no identity is set, judged by the statement that writes it.
 * Returns the opportunity, or null when it was not written (or is gone).
 *
 * In the order every writer of an identity keeps (lock order: submissionScope): the live attempt's lock,
 * the user's, then the row held against an application being started or moved to it.
 * - The user's lock (https://github.com/bgoleno/opportun/issues/1104, as an attach's write since #1101): a
 *   company or link save reads the row under it, and decides from that read whether to keep an identity
 *   (#785). Written meanwhile, an identity proven on one company's boards would stay under the other.
 * - The live attempt (https://github.com/bgoleno/opportun/issues/1067): a merge can move a draft onto an
 *   opportunity whose link named its job only by `gh_jid`, with no board, so the merge read the same job
 *   and marked nothing. An identity found later on another board names another job: the draft is marked
 *   (markPostingChanged), as after a saved link. The same job marks nothing. One moved here after the
 *   attempt's lock was taken starts the write over with it.
 */
export async function writeFoundAtsJobRef(
  db: Db,
  ctx: UserCtx,
  id: string,
  ref: AtsJobRef,
  holds: SQL | undefined,
): Promise<OpportunityView | null> {
  return await withEveryAttempt(() =>
    withTransaction(db, async (tx) => {
      const lockedAttempt = await lockLiveAttempt(tx, ctx, id);
      await racePoint('opportunities.foundRef.attemptLocked');
      await lockScope(tx, userScope(ctx));
      if (!(await lockOpportunityRow(tx, ctx, id, true))) return null;
      await assertLiveAttemptHeld(tx, ctx, id, lockedAttempt);
      await racePoint('opportunities.foundRef.locked');
      const now = Date.now();
      const written = await tx
        .update(opportunities)
        .set({ atsJobRef: ref, updatedAt: now })
        .where(and(owned(ctx, id), holds, isNull(opportunities.atsJobRef)))
        .returning({ postingUrl: opportunities.postingUrl });
      const row = written[0];
      if (row === undefined) return null;
      const live = lockedAttempt === null ? undefined : await liveAttempt(tx, ctx, id);
      if (
        live !== undefined &&
        namesAnotherJob({ atsJobRef: ref, postingUrl: row.postingUrl }, live)
      ) {
        await markPostingChanged(tx, ctx, lockedAttempt, id, now);
      }
      return await getViewSync(tx, ctx, id);
    }),
  );
}

/**
 * Records how far the search for this opportunity's posting on the company's own ATS board
 * got (design D17), and which req it found (D16). Separate from updateOpportunity because
 * none of it is user-editable and none of it touches the dedupe key or the search index.
 *
 * `atsJobRef` and `descriptionFingerprint` are left as they are when omitted, so a caller
 * can flag a state without disturbing a ref an earlier run established.
 */
export async function setPostingState(
  db: Exec,
  ctx: UserCtx,
  id: string,
  patch: {
    /** Undefined leaves the state as it is (#866: a Refetch is not a confirmation). */
    postingState: PostingState | null | undefined;
    postingStateDetail: PostingStateDetail | null | undefined;
    atsJobRef?: AtsJobRef | null;
    descriptionFingerprint?: string | null;
  },
  /** Written only while they hold (updateOpportunity's), or the error that says which does not. */
  opts: SearchConditions = {},
): Promise<OpportunityView> {
  // Starts over as a link's save does (#961), so a caller with an `atsJobRef` is in no transaction of its
  // own, and holds no lock that comes after an attempt's: what that one holds would be kept.
  return await withEveryAttempt(() => setPostingStateOnce(db, ctx, id, patch, opts));
}

async function setPostingStateOnce(
  db: Exec,
  ctx: UserCtx,
  id: string,
  patch: Parameters<typeof setPostingState>[3],
  asked: SearchConditions,
): Promise<OpportunityView> {
  return await withTransaction(db, async (tx) => {
    await getViewSync(tx, ctx, id); // not found
    const now = Date.now();
    let lockedAttempt: string | null = null;
    let requisitionChanges = false;
    if (patch.atsJobRef !== undefined) {
      // The live attempt's lock before the opportunity row (lock order: submissionScope). Taken for any
      // identity, the same one too: whether it is a change is known only from the row once it is held,
      // and nothing else keeps it as it was read.
      lockedAttempt = await lockLiveAttempt(tx, ctx, id);
      await racePoint('opportunities.postingState.attemptLocked');
      const held = await holdAgainstStarts(tx, ctx, id);
      requisitionChanges = !sameRequisition(held.atsJobRef, patch.atsJobRef);
      if (requisitionChanges) await assertLiveAttemptHeld(tx, ctx, id, lockedAttempt);
      await racePoint('opportunities.postingState.locked');
    }
    const written = await tx
      .update(opportunities)
      .set({
        ...(patch.postingState === undefined ? {} : { postingState: patch.postingState }),
        ...(patch.postingStateDetail === undefined
          ? {}
          : { postingStateDetail: patch.postingStateDetail }),
        ...(patch.atsJobRef === undefined ? {} : { atsJobRef: patch.atsJobRef }),
        ...(patch.descriptionFingerprint === undefined
          ? {}
          : { descriptionFingerprint: patch.descriptionFingerprint }),
        updatedAt: now,
      })
      .where(and(owned(ctx, id), conditionsHold(asked)))
      .returning({ id: opportunities.id });
    if (written.length === 0 && Object.values(asked).some((c) => c !== undefined))
      throw await unmet(tx, ctx, id, asked);
    // Another ATS identity under a live attempt (#144): it says so and its review lapses.
    if (requisitionChanges) await markPostingChanged(tx, ctx, lockedAttempt, id, now);
    return await getViewSync(tx, ctx, id);
  });
}

/**
 * A search that was refused for what the user changed meanwhile (#892) leaves the posting "not finished",
 * where a search was what it waited for. Only while its state is the one that search started on, judged by
 * the statement that writes it: null when someone else has settled it since, a re-capture's check with its
 * `searching` too (#871).
 */
export async function leaveSearchUnfinished(
  db: Db,
  ctx: UserCtx,
  id: string,
  ifState: SearchState,
): Promise<OpportunityView | null> {
  const left = await db
    .update(opportunities)
    .set({ postingState: 'needs_review', postingStateDetail: 'failed', updatedAt: Date.now() })
    .where(
      and(
        owned(ctx, id),
        stateIs(ifState),
        or(
          eq(opportunities.postingState, 'searching'),
          and(
            eq(opportunities.postingState, 'needs_review'),
            inArray(opportunities.postingStateDetail, ['ambiguous', 'none_found', 'no_board']),
          ),
        ),
      ),
    )
    .returning({ id: opportunities.id });
  const now = await getOpportunity(db, ctx, id);
  return left.length === 0 && stateMoved(ifState, now) ? null : now;
}

/**
 * The one-time backfill's write of the identity an opportunity's link gives (jobs/atsJobRefBackfill.ts),
 * while the row is as it was read: any write since (a ref, a new posting) wins, and nothing is written. A
 * corrected identity under a live attempt is a posting change like any other (#144, #961).
 */
export async function correctAtsJobRef(
  db: Db,
  ctx: UserCtx,
  was: { id: string; postingUrl: string | null; updatedAt: number },
  ref: AtsJobRef | null,
): Promise<boolean> {
  return await withEveryAttempt(() =>
    withTransaction(db, async (tx) => {
      // The live attempt's lock before the opportunity row (lock order: submissionScope).
      const lockedAttempt = await lockLiveAttempt(tx, ctx, was.id);
      await racePoint('opportunities.backfillAtsJobRef.attemptLocked');
      if (!(await lockOpportunityRow(tx, ctx, was.id, true))) return false;
      const row = await getViewSync(tx, ctx, was.id);
      if (row.postingUrl !== was.postingUrl || row.updatedAt !== was.updatedAt) return false;
      await assertLiveAttemptHeld(tx, ctx, was.id, lockedAttempt);
      await racePoint('opportunities.backfillAtsJobRef.locked');
      const now = Date.now();
      await tx
        .update(opportunities)
        .set({ atsJobRef: ref, updatedAt: now })
        .where(owned(ctx, was.id))
        .run();
      await markPostingChanged(tx, ctx, lockedAttempt, was.id, now);
      return true;
    }),
  );
}

/**
 * Moves an opportunity to a new stage. Leaving closed/dismissed for a chain stage needs
 * an explicit `reopen` (Review Focus 1); everything else follows the core state machine.
 * Throws InvalidTransitionError (rendered 422) before any write.
 */
export async function transitionOpportunity(
  db: Db,
  ctx: UserCtx,
  id: string,
  change: StageChange,
): Promise<OpportunityView> {
  const view = await withTransaction(db, (tx) => transitionOpportunityIn(tx, ctx, id, change));
  await afterStageChange(db, ctx, view);
  return view;
}

/**
 * The stage change itself, inside the caller's transaction (assisted apply's attest, #118, moves
 * the stage in the same transaction as its timeline entry). The caller runs afterStageChange
 * once the transaction has committed.
 */
export async function transitionOpportunityIn(
  tx: Exec,
  ctx: UserCtx,
  id: string,
  change: StageChange,
): Promise<OpportunityView> {
  const current = await getViewSync(tx, ctx, id);
  if (TERMINAL.has(current.stage) && !TERMINAL.has(change.to) && change.reopen !== true) {
    throw new InvalidTransitionError(current.stage, change.to, 'reopen required');
  }
  const result = applyTransition(current, change.to, {
    ...(change.closedReason === undefined ? {} : { closedReason: change.closedReason }),
    ...(change.dismissedReason === undefined ? {} : { dismissedReason: change.dismissedReason }),
    ...(change.note === undefined ? {} : { note: change.note }),
  });
  const { historyEntry } = result;
  // Issue #240: a card never inherits a rank from the stage it left, and self-transitions
  // are invalid (see applyTransition), so this always runs on a real stage change.
  const sortOrder = await nextSortOrder(tx, ctx, result.stage);
  const moved = await tx
    .update(opportunities)
    .set({
      stage: result.stage,
      closedReason: result.closedReason,
      dismissedReason: result.dismissedReason,
      sortOrder,
      updatedAt: historyEntry.at,
    })
    .where(owned(ctx, id))
    .returning({ id: opportunities.id });
  // Deleted while this waited for its row (#925): the history below names it.
  if (moved.length === 0) throw notFound();
  await tx
    .insert(stageHistory)
    .values({ id: newId(), userId: ctx.userId, opportunityId: id, ...historyEntry })
    .run();
  if (result.stage === 'dismissed') {
    // Dismissal feedback feeds discovery prompt refinement (FR-D6).
    await tx
      .insert(dismissalFeedback)
      .values({
        id: newId(),
        userId: ctx.userId,
        kind: 'dismissal',
        opportunityId: id,
        reason: result.dismissedReason,
        note: change.note ?? null,
        at: historyEntry.at,
      })
      .run();
  }
  return await getViewSync(tx, ctx, id);
}

/**
 * After a stage change has committed. Same shape as classify.ts's enqueueEnrich-after-create:
 * the opp has just entered an active pipeline stage (issue #239) and its company has no homepage
 * yet, so resolve one. Deduped per company, so moving several opportunities of the same company
 * through the pipeline costs one job, not one per move.
 */
export async function afterStageChange(db: Db, ctx: UserCtx, view: OpportunityView): Promise<void> {
  if (
    (ACTIVE_PIPELINE_STAGES as readonly string[]).includes(view.stage) &&
    view.companyDomain === null
  ) {
    await enqueueCompanyDomainResolve(db, ctx.userId, view.companyId);
  }
}

/** SQLite has no row locks: the write gate already runs transactions one at a time. */
const FOR_UPDATE = SCHEMA_DIALECT === 'postgres' ? sql` FOR UPDATE` : sql``;
const FOR_NO_KEY_UPDATE = SCHEMA_DIALECT === 'postgres' ? sql` FOR NO KEY UPDATE` : sql``;

/**
 * Locks the opportunity's row against every other writer of it; false when there is none. One that is
 * `going` is locked against whatever names it too; one that stays lets a foreign key to it through.
 */
async function lockOpportunityRow(
  tx: Exec,
  ctx: UserCtx,
  id: string,
  going: boolean,
): Promise<boolean> {
  const lock = going ? FOR_UPDATE : FOR_NO_KEY_UPDATE;
  const row = await rawGet(
    tx,
    sql`SELECT id FROM opportunities WHERE ${ownedSql('user_id', ctx)} AND id = ${id}${lock}`,
  );
  return row !== undefined;
}

/** The ids of the opportunity's activities, their rows locked. */
async function activityIdsForUpdate(tx: Exec, ctx: UserCtx, id: string): Promise<string[]> {
  const rows = await rawAll<{ id: string }>(
    tx,
    sql`SELECT id FROM activities
        WHERE ${ownedSql('user_id', ctx)} AND opportunity_id = ${id}${FOR_UPDATE}`,
  );
  return rows.map((r) => r.id);
}

/**
 * Holds the row against an application being started on it, or moved to it by a merge, and reads it as it
 * then is: one in the making is waited for, and one that comes later waits, and reads what was written
 * (createSubmissionDraft, #913, #961). Not found when it is gone.
 */
async function holdAgainstStarts(tx: Exec, ctx: UserCtx, id: string): Promise<OpportunityView> {
  if (!(await lockOpportunityRow(tx, ctx, id, true))) throw notFound();
  return await getViewSync(tx, ctx, id);
}

/** With the row held: the live attempt is the one whose lock was taken, or it is started over with it. */
async function assertLiveAttemptHeld(
  tx: Exec,
  ctx: UserCtx,
  id: string,
  lockedAttempt: string | null,
): Promise<void> {
  const live = await liveAttemptId(tx, ctx, id);
  if (live !== null && live !== lockedAttempt) throw new AttemptMade();
}

/** An attempt that this transaction is about to reach has a lock it doesn't hold. */
class AttemptMade extends Error {}
/** How often a merge, a delete, a link's save or an identity's write starts over for one. */
const ATTEMPT_TRIES = 3;

/**
 * A merge, a delete or a link's save takes the locks of the attempts there are and then waits for
 * the user's, and an attempt can be made in between (#944, #913). So it can before a write of the ATS
 * identity has the row (#961). It can't be locked then: an attempt's lock comes before the rows. So the
 * transaction is rolled back, and starts over with that attempt among them.
 */
async function withEveryAttempt<T>(run: () => Promise<T>): Promise<T> {
  for (let tries = 1; ; tries += 1) {
    try {
      return await run();
    } catch (err) {
      if (!(err instanceof AttemptMade)) throw err;
      if (tries === ATTEMPT_TRIES) {
        throw new HttpError(
          409,
          'conflict',
          'An application was started on this opportunity meanwhile. Try again.',
          undefined,
          { userFacing: true },
        );
      }
    }
  }
}

/** Once the row of the one that is going is locked, none can be made on it: are all of them held? */
async function assertAttemptsHeld(
  tx: Exec,
  ctx: UserCtx,
  id: string,
  held: ReadonlySet<string>,
): Promise<void> {
  const ids = await attemptIdsOf(tx, ctx, [id]);
  if (ids.some((attempt) => !held.has(attempt))) throw new AttemptMade();
}

export async function deleteOpportunity(db: Db, ctx: UserCtx, id: string): Promise<void> {
  await withEveryAttempt(() => deleteOnce(db, ctx, id));
}

async function deleteOnce(db: Db, ctx: UserCtx, id: string): Promise<void> {
  await withTransaction(db, async (tx) => {
    // Its attempts' locks before any row write: the delete cascades to them (#173).
    const held = await lockAttemptsOf(tx, ctx, [id]);
    await racePoint('opportunities.attempts.locked');
    // The user's lock first of the rest (#920): whatever writes or names two opportunities, or a
    // message and then its opportunity, has it, and the delete reaches those rows the other way.
    await lockScope(tx, userScope(ctx));
    // Then the opportunity's row, its activities', and the search rows last: the order a save of any
    // of them takes, which writes its row and then indexes it. With the search rows first, each could
    // wait for the other (40P01, #917). Locked FOR UPDATE, so an activity being added (its foreign
    // key holds the row) is committed before they are read, and none can be added after.
    if (!(await lockOpportunityRow(tx, ctx, id, true))) throw notFound();
    await assertAttemptsHeld(tx, ctx, id, held);
    await racePoint('opportunities.delete.locked');
    // Read, and left for the cascade to delete: a DELETE of their own would set null the attempts'
    // links to them there and then, and so have the attempts' rows before the cascade has reached
    // their next steps and resumes, which a delete of one of those takes the other way round (tl on
    // #923). Locked as well, so one a merge is moving away is waited for, and not counted.
    const gone = await activityIdsForUpdate(tx, ctx, id);
    await tx.delete(opportunities).where(owned(ctx, id)).run();
    await removeOpportunityFromIndex(tx, ctx, id, gone);
  });
}

// ---------------------------------------------------------------------------
// Merge (FR-O7)

/** Lifecycle position for merging: dismissed is behind everything, closed is past offer. */
function stageRank(stage: OpportunityStage): number {
  if (stage === 'dismissed') return -1;
  if (stage === 'closed') return OPPORTUNITY_STAGES.length;
  return OPPORTUNITY_STAGES.indexOf(stage);
}

/**
 * Folds `otherId` into `keepId` in one transaction: activities, next steps, communications,
 * resumes, stage history and attachments move to the kept opportunity (as do discovery results
 * and dismissal feedback that pointed at the other one); the kept opportunity takes the
 * further-forward stage; one note activity records the merge; the other row is deleted.
 */
export async function mergeOpportunities(
  db: Db,
  ctx: UserCtx,
  keepId: string,
  otherId: string,
): Promise<OpportunityView> {
  if (keepId === otherId) throw new HttpError(422, 'merge_self');
  try {
    return await withEveryAttempt(() => mergeOnce(db, ctx, keepId, otherId));
  } catch (err) {
    // An application being started on the kept one isn't there to be read yet, and its index entry
    // is (#944). It is the same conflict; the start wins, and nothing was merged.
    if (!metLiveIndex(err)) throw err;
    await racePoint('opportunities.merge.indexMet');
    const other = await liveAttempt(db, ctx, otherId);
    if (other !== undefined && (await liveAttempt(db, ctx, keepId)) !== undefined) {
      throw liveConflict(other.id);
    }
    // One of the two was given up since. The race is over: as a start that lost one answers.
    throw new HttpError(
      409,
      'conflict',
      'Another request changed this application. Try again.',
      undefined,
      { userFacing: true },
    );
  }
}

/**
 * Two live attempts of one opportunity met on their index. Postgres names it. SQLite has no such
 * error here: its write gate lets no start in while a merge runs.
 */
const metLiveIndex = (err: unknown): boolean =>
  isUniqueViolation(err) &&
  (err as { constraint?: unknown }).constraint === 'application_submissions_live_uq';

/** The opportunity's live attempt: it can have one (application_submissions_live_uq). */
async function liveAttempt(
  exec: Exec,
  ctx: UserCtx,
  opportunityId: string,
): Promise<({ id: string } & PinnedJob) | undefined> {
  return await exec
    .select({
      id: applicationSubmissions.id,
      atsKind: applicationSubmissions.atsKind,
      atsRef: applicationSubmissions.atsRef,
      atsExternalId: applicationSubmissions.atsExternalId,
    })
    .from(applicationSubmissions)
    .where(
      and(
        ownedBy(applicationSubmissions.userId, ctx),
        eq(applicationSubmissions.opportunityId, opportunityId),
        inArray(applicationSubmissions.status, ['draft', 'reviewed', 'handed_off']),
      ),
    )
    .get();
}

const liveConflict = (submissionId: string): HttpError =>
  new HttpError(
    409,
    'live_submission_conflict',
    'Both opportunities have an open application. Cancel one of them before merging.',
    { submissionId },
    { userFacing: true },
  );

async function mergeOnce(
  db: Db,
  ctx: UserCtx,
  keepId: string,
  otherId: string,
): Promise<OpportunityView> {
  return await withTransaction(db, async (tx) => {
    // Every attempt's lock, live or not, before anything is moved or deleted (lock order:
    // submissionScope), in a fixed order so two merges cannot wait on each other: a posting
    // change marks a live attempt, and mail ingest confirms a submitted one (#173).
    const held = await lockAttemptsOf(tx, ctx, [keepId, otherId]);
    await racePoint('opportunities.attempts.locked');
    // The user's lock (#920), then both rows, in the delete's order and before anything is read: an
    // add or a link to the other one, or a save of either, is done before the merge and goes with it,
    // or waits and finds the other gone. The kept one stays, so what only names it goes on: a resume
    // being moved to it, or an application being started on it, holds a row the merge moves next, and
    // would wait here for the merge while the merge waited for it (40P01). The search rows come last.
    await lockScope(tx, userScope(ctx));
    for (const id of [keepId, otherId].sort()) {
      if (!(await lockOpportunityRow(tx, ctx, id, id === otherId))) throw notFound();
    }
    // The kept one's are not moved, and one can be started on it all along.
    await assertAttemptsHeld(tx, ctx, otherId, held);
    await racePoint('opportunities.merge.locked');
    const keep = await getViewSync(tx, ctx, keepId);
    const other = await getViewSync(tx, ctx, otherId);
    const now = Date.now();
    // Application attempts move with everything else (assisted apply, #114): deleting the other
    // opportunity would otherwise cascade-delete them, answers and history included. Each
    // opportunity may have one live attempt (application_submissions_live_uq), so when both
    // have one the merge is refused, naming the other's, and the user cancels one first. Nothing
    // is decided for them: either attempt may hold answers they want to keep.
    const otherLive = await liveAttempt(tx, ctx, otherId);
    if (otherLive !== undefined && (await liveAttempt(tx, ctx, keepId)) !== undefined) {
      throw liveConflict(otherLive.id);
    }
    const [movedAttempts] = await tx
      .select({ n: count() })
      .from(applicationSubmissions)
      .where(
        and(
          ownedBy(applicationSubmissions.userId, ctx),
          eq(applicationSubmissions.opportunityId, otherId),
        ),
      )
      .all();
    const move = { opportunityId: keepId };
    for (const table of [
      activities,
      nextSteps,
      communications,
      resumes,
      stageHistory,
      attachments,
      discoveryResults,
      dismissalFeedback,
      applicationSubmissions,
      // A send is the record of which resume went where (#158); the duplicate's would otherwise
      // cascade away when it is deleted below (tl on https://github.com/bgoleno/opportun/pull/164).
      resumeSends,
    ] as const) {
      await tx
        .update(table)
        .set(move)
        .where(and(ownedBy(table.userId, ctx), eq(table.opportunityId, otherId)))
        .run();
    }
    if (otherLive !== undefined) await recordMerged(tx, ctx, otherLive.id, now);
    // The moved attempt asks for another review, and one that was opened on the ATS is left alone
    // (#1055). It keeps its pinned destination: where the kept one names another job, the change is
    // recorded and said, as after a saved link.
    if (otherLive !== undefined) {
      if (namesAnotherJob(keep, otherLive)) {
        await markPostingChanged(tx, ctx, otherLive.id, keepId, now);
      } else {
        await lapseMergedReview(tx, ctx, otherLive.id, keepId, now);
      }
    }
    if (stageRank(other.stage) > stageRank(keep.stage)) {
      await tx
        .update(opportunities)
        .set({
          stage: other.stage,
          closedReason: other.closedReason,
          dismissedReason: other.dismissedReason,
          updatedAt: now,
        })
        .where(owned(ctx, keepId))
        .run();
      await tx
        .insert(stageHistory)
        .values({
          id: newId(),
          userId: ctx.userId,
          opportunityId: keepId,
          fromStage: keep.stage,
          toStage: other.stage,
          note: 'Stage taken from a merged duplicate.',
          at: now,
        })
        .run();
    } else {
      await tx.update(opportunities).set({ updatedAt: now }).where(owned(ctx, keepId)).run();
    }
    const note = await tx
      .insert(activities)
      .values({
        id: newId(),
        userId: ctx.userId,
        opportunityId: keepId,
        kind: 'note',
        title: `Merged duplicate: ${other.companyName}, ${other.title}`.slice(0, 500),
        bodyMd: [
          `Merged opportunity ${other.id} into this one.`,
          `Its stage was ${other.stage}; source ${other.sourceKind}.`,
          other.postingUrl === null ? null : `Posting: ${other.postingUrl}`,
          (movedAttempts?.n ?? 0) === 0
            ? null
            : `Its ${movedAttempts?.n === 1 ? 'application attempt' : `${movedAttempts?.n} application attempts`} moved here.`,
        ]
          .filter((l): l is string => l !== null)
          .join('\n'),
        occurredAt: now,
        participants: [],
        createdAt: now,
        updatedAt: now,
      })
      .returning()
      .get();
    // Everything moved, the other opportunity not yet deleted: a test parks the merge here to
    // prove the lock order with an edit of that opportunity (test/submissionPostingChange.test.ts).
    await racePoint('opportunities.merge.moved');
    await tx.delete(opportunities).where(owned(ctx, otherId)).run();
    await indexActivity(tx, ctx, note);
    await removeFromIndex(tx, ctx, 'opportunity', otherId);
    return await getViewSync(tx, ctx, keepId);
  });
}

// ---------------------------------------------------------------------------
// Possible duplicates (#9)

/**
 * Clears the possible-duplicate flag between exactly these two opportunities, in whichever
 * direction it is actually stored: "not a duplicate" is a judgement the user made once about
 * this specific pair and must not come back on the next page load. Both ids must be the
 * caller's own; a pairing that is not actually flagged (already cleared, or never flagged) is
 * a 404, the same as naming an opportunity that does not exist.
 *
 * Also records the rejection in opportunity_dedupe_candidates (issue #94): clearing the column
 * alone, as this did before #94, left no trace that the pair had been looked at and rejected
 * rather than never evaluated, so a later heuristic run (triggered by an edit to either side)
 * would recompute the same match and set the column right back.
 */
export async function dismissPossibleDuplicate(
  db: Db,
  ctx: UserCtx,
  id: string,
  otherId: string,
): Promise<OpportunityView> {
  return await withTransaction(db, async (tx) => {
    // Writes one of them and then names both (#920).
    await lockScope(tx, userScope(ctx));
    await getViewSync(tx, ctx, id);
    await getViewSync(tx, ctx, otherId);
    const now = Date.now();
    const cleared = await runCount(
      tx
        .update(opportunities)
        .set({ possibleDuplicateOf: null, updatedAt: now })
        .where(
          or(
            and(
              ownedBy(opportunities.userId, ctx),
              eq(opportunities.id, id),
              eq(opportunities.possibleDuplicateOf, otherId),
            ),
            and(
              ownedBy(opportunities.userId, ctx),
              eq(opportunities.id, otherId),
              eq(opportunities.possibleDuplicateOf, id),
            ),
          ),
        ),
    );
    if (cleared === 0) throw notFound();
    await rejectDedupeCandidate(tx, ctx, id, otherId, 'user', now);
    return await getViewSync(tx, ctx, id);
  });
}
