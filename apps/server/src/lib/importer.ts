// Import pipeline (FR-I1, I2). A pack is a zip or a directory upload holding
// opportunities.csv (required), network.csv (optional; contacts.csv before issue
// https://github.com/bgoleno/opportun/issues/22, still read) and the .md notes the CSV refers to.
// The upload is validated and reduced to a JobPack at request time; the rows are applied by
// the `import` job. Re-running a pack is idempotent: opportunities upsert by
// dedupeKey(company, title, location), stages only move forward along the chain, and
// notes, applications, resumes and contacts are matched before anything is added.
import { isLinkedInHost } from './linkedinHost';
import {
  CLOSED_REASONS,
  dedupeKey,
  DISMISS_REASONS,
  newId,
  OPPORTUNITY_STAGES,
  type ClosedReason,
  type DismissReason,
  type OpportunityStage,
} from '@opportun/core';
import { and, eq } from 'drizzle-orm';
import { unzipSync } from 'fflate';
import { z } from 'zod';
import type { DocumentStore } from '../adapters/documentStore';
import { readDocumentStorePref } from '../adapters/reactiveResume';
import { withTransaction, type Db } from '../db/client';
import { activities, networkContacts, opportunities, resumes, stageHistory } from '../db/schema';
import { createActivity } from '../repos/activities';
import type { Exec, UserCtx } from '../repos/base';
import { findOrCreateCompanySync } from '../repos/companies';
import { createOpportunity } from '../repos/opportunities';
import { insertResume } from '../repos/resumes';
import { CsvError, parseCsv, unguardFormula, type CsvRecord } from './csv';
import { HttpError } from './errors';
import { mergedInto } from './mergedInto';
import { racePoint } from './racePoints';
import { cleanText } from './safeText';
import { resumeStoreFor } from './resumeStores';

export const OPPORTUNITY_COLUMNS = [
  'company',
  'title',
  'stage',
  'posting_url',
  'location',
  'source',
  'applied_at',
  'dismissed_reason',
  // #736: a closed opportunity's reason, so an export re-imports with it.
  'closed_reason',
  'notes_file',
  'resume_doc_ref',
] as const;
type OpportunityColumn = (typeof OPPORTUNITY_COLUMNS)[number];
/**
 * The header before #736, with no closed_reason: an export or a hand-made pack from an older build
 * still imports, its closed opportunities with no reason.
 */
export const LEGACY_OPPORTUNITY_COLUMNS: readonly OpportunityColumn[] = OPPORTUNITY_COLUMNS.filter(
  (c) => c !== 'closed_reason',
);
export const CONTACT_COLUMNS = ['name', 'email', 'linkedin_url', 'company', 'notes'] as const;

export const MAX_PACK_BYTES = 20 * 1024 * 1024;
const MAX_PACK_ENTRIES = 2000;
const PROGRESS_EVERY = 10;

/** The forward chain; closed and dismissed are off it and never left by an import. */
const CHAIN: readonly OpportunityStage[] = [
  'discovered',
  'interested',
  'preparing',
  'applied',
  'in_process',
  'offer',
];

/**
 * A pack refused, in a sentence for the user who uploaded it: our own words, the names of their
 * own files, and our CsvError's text. It never wraps library or zip-reader text (a zip the reader
 * fails on becomes "not a readable zip file"), so `userText` may be sent as a marked message (#750).
 */
export class PackError extends Error {
  override name = 'PackError';
  readonly userText: string;

  constructor(userText: string) {
    super(userText);
    this.userText = userText;
  }
}

/**
 * The pack's network file. It was contacts.csv until the section was renamed Network (issue
 * https://github.com/bgoleno/opportun/issues/22), and a pack made for that name still imports:
 * the name is mapped here, at the pack boundary, and both go through the same parser and
 * checks. A pack holding both is refused rather than guessed at. The old name can go once a
 * release note has announced that a pack must name the file network.csv.
 */
export const NETWORK_FILE = 'network.csv';
export const LEGACY_NETWORK_FILE = 'contacts.csv';
const NETWORK_FILES = [NETWORK_FILE, LEGACY_NETWORK_FILE] as const;
type NetworkFile = (typeof NETWORK_FILES)[number];

/** What the import job carries: the CSV texts plus the notes the rows refer to. */
export const ImportPackSchema = z.object({
  opportunitiesCsv: z.string(),
  networkCsv: z.string().optional(),
  /** The name networkCsv had in the pack, so a row error names the file the user sent. */
  networkFile: z.enum(NETWORK_FILES).optional(),
  notes: z.record(z.string(), z.string()),
});
export type ImportPack = z.infer<typeof ImportPackSchema>;

/**
 * The pack as an import job's stored payload holds it. `contactsCsv` is networkCsv's name from
 * before issue https://github.com/bgoleno/opportun/issues/22: an import the previous release
 * queued, still pending when this one starts, carries it, and without this alias zod would
 * strip it and the job would finish without its contacts. New jobs write only networkCsv. A
 * payload carrying both is invalid (the runner marks the job dead) rather than resolved by
 * picking one. The alias can go once upgrading straight from a release before #22 is no longer
 * supported, since only such an upgrade can find a job queued under the old name.
 */
export const StoredImportPackSchema = ImportPackSchema.extend({
  contactsCsv: z.string().optional(),
})
  .refine((p) => p.contactsCsv === undefined || p.networkCsv === undefined, {
    message: 'an import pack carries both contactsCsv and networkCsv',
  })
  .transform(({ contactsCsv, ...pack }): ImportPack =>
    contactsCsv === undefined
      ? pack
      : { ...pack, networkCsv: contactsCsv, networkFile: LEGACY_NETWORK_FILE },
  );

export interface ImportError {
  line: number;
  message: string;
}

export interface ImportReport {
  created: number;
  updated: number;
  skipped: number;
  /**
   * Rows the ingestion window left out (lib/lookback), when the importer applies one. Counted
   * apart from `skipped`, which means "already here": an import of a twenty-year archive that
   * stores four messages looks broken unless the report says what the window did (issue #53).
   */
  outsideWindow?: number;
  /**
   * LinkedIn connections with no name, profile link, email, company or role at all: nothing to
   * import, usually because the linked profile no longer exists. Counted apart from `errors`,
   * for the same reason as `outsideWindow`: it is LinkedIn's export doing this, not a problem
   * in the file the user can fix, and a long-lived account can accumulate dozens of them
   * (issue #132).
   */
  strippedConnections?: number;
  errors: ImportError[];
}

export interface ImportProgress {
  processed: number;
  total: number;
}

// ---------------------------------------------------------------------------
// Pack assembly (request time)

/**
 * A safe relative path inside the pack, or undefined. Absolute paths, drive letters, `..`
 * and `.` segments are refused, so a zip entry name can never point outside the pack.
 * Nothing here touches the filesystem; names only index the uploaded contents.
 */
export function normalizePackPath(name: string): string | undefined {
  const p = name.replace(/\\/g, '/').replace(/^(\.\/)+/, '');
  if (p === '' || p.startsWith('/') || /^[A-Za-z]:/.test(p) || p.includes('\0')) return undefined;
  const parts = p.split('/');
  if (parts.some((s) => s === '' || s === '.' || s === '..')) return undefined;
  return p;
}

function parseOrThrow(text: string, file: string): CsvRecord[] {
  try {
    return parseCsv(text);
  } catch (err) {
    if (err instanceof CsvError) throw new PackError(`${file}: ${err.message}`);
    throw err;
  }
}

/** The columns opportunities.csv was written with: today's, or the header from before #736. */
function opportunityColumnsOf(records: CsvRecord[]): readonly OpportunityColumn[] {
  const header = records[0]?.fields.map((f) => f.trim().toLowerCase()).join(',');
  if (header === LEGACY_OPPORTUNITY_COLUMNS.join(',')) return LEGACY_OPPORTUNITY_COLUMNS;
  checkHeader(records, 'opportunities.csv', OPPORTUNITY_COLUMNS);
  return OPPORTUNITY_COLUMNS;
}

function checkHeader(records: CsvRecord[], file: string, columns: readonly string[]): void {
  const header = records[0]?.fields.map((f) => f.trim().toLowerCase());
  if (header === undefined || header.join(',') !== columns.join(',')) {
    throw new PackError(`${file} header must be exactly: ${columns.join(',')}`);
  }
}

const decoder = new TextDecoder('utf-8');

/** Builds a pack from uploaded files keyed by their relative path (a directory upload). */
export function packFromFiles(entries: { name: string; data: Uint8Array }[]): ImportPack {
  const files = new Map<string, string>();
  for (const e of entries) {
    const p = normalizePackPath(e.name);
    // No NUL characters: Postgres text cannot hold them (lib/safeText).
    if (p !== undefined) files.set(p, cleanText(decoder.decode(e.data)));
  }
  // A folder upload arrives as <folder>/opportunities.csv: treat that folder as the root.
  if (!files.has('opportunities.csv')) {
    const roots = [...files.keys()].filter((k) => /^[^/]+\/opportunities\.csv$/.test(k));
    if (roots.length !== 1) {
      throw new PackError('opportunities.csv was not found at the top of the pack');
    }
    const prefix = (roots[0] as string).slice(0, -'opportunities.csv'.length);
    const rooted = new Map<string, string>();
    for (const [k, v] of files) if (k.startsWith(prefix)) rooted.set(k.slice(prefix.length), v);
    return packFromMap(rooted);
  }
  return packFromMap(files);
}

function packFromMap(files: Map<string, string>): ImportPack {
  const opportunitiesCsv = files.get('opportunities.csv') as string;
  const oppRecords = parseOrThrow(opportunitiesCsv, 'opportunities.csv');
  const oppColumns = opportunityColumnsOf(oppRecords);
  const network = networkCsvOf(files);
  if (network !== undefined) {
    checkHeader(parseOrThrow(network.csv, network.file), network.file, CONTACT_COLUMNS);
  }
  const notesIdx = oppColumns.indexOf('notes_file');
  const notes: Record<string, string> = {};
  for (const rec of oppRecords.slice(1)) {
    // Read the same way importOpportunity reads the column, guard and all (lib/csv).
    const ref = normalizePackPath(unguardFormula(rec.fields.at(notesIdx) ?? '').trim());
    if (ref === undefined || !ref.toLowerCase().endsWith('.md')) continue;
    const text = files.get(ref);
    // eslint-disable-next-line security/detect-object-injection -- ref is a validated pack path
    if (text !== undefined) notes[ref] = text;
  }
  return {
    opportunitiesCsv,
    ...(network === undefined ? {} : { networkCsv: network.csv, networkFile: network.file }),
    notes,
  };
}

/** The pack's network file under whichever name it has; both names at once is refused. */
function networkCsvOf(files: Map<string, string>): { file: NetworkFile; csv: string } | undefined {
  const found = NETWORK_FILES.flatMap((file) => {
    const csv = files.get(file);
    return csv === undefined ? [] : [{ file, csv }];
  });
  if (found.length > 1) {
    throw new PackError(
      `the pack holds both ${NETWORK_FILE} and ${LEGACY_NETWORK_FILE}, the older name for the same file: keep only one`,
    );
  }
  return found[0];
}

/** Builds a pack from a zip. Only .csv and .md entries are inflated, within size caps. */
export function packFromZip(data: Uint8Array): ImportPack {
  let entries = 0;
  let total = 0;
  let unzipped: Record<string, Uint8Array>;
  try {
    unzipped = unzipSync(data, {
      filter: (file) => {
        entries += 1;
        if (entries > MAX_PACK_ENTRIES) throw new PackError('the zip has too many entries');
        if (!/\.(csv|md)$/i.test(file.name) || normalizePackPath(file.name) === undefined) {
          return false;
        }
        total += file.originalSize;
        if (total > MAX_PACK_BYTES) throw new PackError('the pack is larger than 20 MB unpacked');
        return true;
      },
    });
  } catch (err) {
    if (err instanceof PackError) throw err;
    throw new PackError('the upload is not a readable zip file');
  }
  return packFromFiles(Object.entries(unzipped).map(([name, d]) => ({ name, data: d })));
}

// ---------------------------------------------------------------------------
// Applying a pack (job time)

class RowError extends Error {}

/**
 * A row whose opportunity was deleted, or merged into another, while the import ran (#934, #1029):
 * said of that row, and the rest goes on. What the row had written by then went with the
 * opportunity. importOpportunity says it, naming the kept one when a merge's note says which.
 */
class GoneMeanwhile extends RowError {
  constructor(readonly opportunityId: string) {
    super('the opportunity was deleted or merged into another while the import ran');
  }
}

/** The row's sentence for an opportunity gone meanwhile: merged into a named one, or either. */
async function goneSentence(db: Db, ctx: UserCtx, gone: GoneMeanwhile): Promise<RowError> {
  const kept = await mergedInto(db, ctx, gone.opportunityId);
  return kept === null
    ? gone
    : new RowError(
        `the opportunity was merged into ${kept.companyName}, ${kept.title} while the import ran`,
      );
}

/** Adds to the row's opportunity; not found is that it is gone (holdOpportunity, #925). */
async function addTo<T>(oppId: string, add: Promise<T>): Promise<T> {
  try {
    return await add;
  } catch (err) {
    if (err instanceof HttpError && err.code === 'not_found') throw new GoneMeanwhile(oppId);
    throw err;
  }
}

const HttpUrl = z.httpUrl().max(2048);
/** A date first (2026-09-01), optionally followed by a time Date.parse understands. */
const ISO_DATE_PREFIX = /^\d{4}-\d{2}-\d{2}(?:$|[T ])/;
const EMAIL = /^[^\s@]+@[^\s@]+$/;

/** One cell, with the export's formula guard removed before the outer whitespace. */
function cell(rec: CsvRecord, columns: readonly string[], name: string): string {
  return unguardFormula(rec.fields[columns.indexOf(name)] ?? '').trim();
}

function checkColumns(rec: CsvRecord, columns: readonly string[]): void {
  if (rec.fields.length > columns.length) {
    throw new RowError(`expected ${columns.length} columns, found ${rec.fields.length}`);
  }
}

function required(value: string, name: string, max: number): string {
  if (value === '') throw new RowError(`${name} is required`);
  if (value.length > max) throw new RowError(`${name} is longer than ${max} characters`);
  return value;
}

function optional(value: string, name: string, max: number): string | null {
  if (value.length > max) throw new RowError(`${name} is longer than ${max} characters`);
  return value === '' ? null : value;
}

function httpUrl(value: string, name: string): string | null {
  if (value === '') return null;
  if (!HttpUrl.safeParse(value).success) throw new RowError(`${name} must be an http(s) URL`);
  return value;
}

interface OpportunityRow {
  company: string;
  title: string;
  stage: OpportunityStage;
  postingUrl: string | null;
  location: string | null;
  source: string | null;
  appliedAt: number | null;
  dismissedReason: DismissReason | null;
  closedReason: ClosedReason | null;
  notesFile: string | null;
  resumeDocRef: string | null;
}

function parseOpportunityRow(
  rec: CsvRecord,
  columns: readonly OpportunityColumn[] = OPPORTUNITY_COLUMNS,
): OpportunityRow {
  checkColumns(rec, columns);
  // A column the pack's header does not have reads as empty (closed_reason before #736).
  const get = (name: OpportunityColumn) => (columns.includes(name) ? cell(rec, columns, name) : '');
  const stage = get('stage');
  if (!(OPPORTUNITY_STAGES as readonly string[]).includes(stage)) {
    throw new RowError(
      `stage "${stage}" is not one of: ${OPPORTUNITY_STAGES.join(', ')}`.slice(0, 300),
    );
  }
  const applied = get('applied_at');
  let appliedAt: number | null = null;
  if (applied !== '') {
    appliedAt = Date.parse(applied);
    if (!ISO_DATE_PREFIX.test(applied) || !Number.isFinite(appliedAt)) {
      throw new RowError('applied_at must be an ISO date such as 2026-09-01');
    }
  }
  const reason = get('dismissed_reason');
  // All of them, the system's own too: a pack that has it would lose its row (#1048).
  if (reason !== '' && !(DISMISS_REASONS as readonly string[]).includes(reason)) {
    throw new RowError(`dismissed_reason must be one of: ${DISMISS_REASONS.join(', ')}`);
  }
  const closed = get('closed_reason');
  if (closed !== '' && !(CLOSED_REASONS as readonly string[]).includes(closed)) {
    throw new RowError(`closed_reason must be one of: ${CLOSED_REASONS.join(', ')}`);
  }
  return {
    company: required(get('company'), 'company', 200),
    title: required(get('title'), 'title', 300),
    stage: stage as OpportunityStage,
    postingUrl: httpUrl(get('posting_url'), 'posting_url'),
    location: optional(get('location'), 'location', 200),
    source: optional(get('source'), 'source', 200),
    appliedAt,
    dismissedReason: reason === '' ? null : (reason as DismissReason),
    // Only a closed opportunity has one; on any other stage it is not kept, as the app keeps none.
    closedReason: stage === 'closed' && closed !== '' ? (closed as ClosedReason) : null,
    notesFile: optional(get('notes_file'), 'notes_file', 500),
    resumeDocRef: optional(get('resume_doc_ref'), 'resume_doc_ref', 500),
  };
}

function isForward(from: OpportunityStage, to: OpportunityStage): boolean {
  const a = CHAIN.indexOf(from);
  const b = CHAIN.indexOf(to);
  return a !== -1 && b !== -1 && b > a;
}

async function setStage(
  tx: Exec,
  ctx: UserCtx,
  oppId: string,
  from: OpportunityStage,
  to: OpportunityStage,
  dismissedReason: DismissReason | null,
  closedReason: ClosedReason | null = null,
): Promise<void> {
  const at = Date.now();
  const moved = await tx
    .update(opportunities)
    .set({
      stage: to,
      dismissedReason: to === 'dismissed' ? dismissedReason : null,
      closedReason: to === 'closed' ? closedReason : null,
      updatedAt: at,
    })
    .where(and(eq(opportunities.userId, ctx.userId), eq(opportunities.id, oppId)))
    .returning({ id: opportunities.id });
  // The history names it, as transitionOpportunityIn's does (#925).
  if (moved.length === 0) throw new GoneMeanwhile(oppId);
  await tx
    .insert(stageHistory)
    .values({
      id: newId(),
      userId: ctx.userId,
      opportunityId: oppId,
      fromStage: from,
      toStage: to,
      note: 'imported',
      at,
    })
    .run();
}

async function hasActivity(
  db: Db,
  ctx: UserCtx,
  oppId: string,
  match: (a: typeof activities.$inferSelect) => boolean,
): Promise<boolean> {
  return (
    await db
      .select()
      .from(activities)
      .where(and(eq(activities.userId, ctx.userId), eq(activities.opportunityId, oppId)))
      .all()
  ).some(match);
}

async function trackedResume(db: Db, ctx: UserCtx, docRef: string): Promise<boolean> {
  return (
    (await db
      .select({ id: resumes.id })
      .from(resumes)
      .where(and(eq(resumes.userId, ctx.userId), eq(resumes.docRef, docRef)))
      .get()) !== undefined
  );
}

type Outcome = 'created' | 'updated' | 'skipped';

interface RowDeps {
  db: Db;
  ctx: UserCtx;
  /** The pack's notes by path. */
  notes: ReadonlyMap<string, string>;
  /** Both stores: which one registers a resume link is resolved per user (#19), the same way
   * POST /resumes does, rather than always through Google. */
  documentStore: DocumentStore | undefined;
  reactiveResumeStore: DocumentStore | undefined;
  /** Non-fatal problems on a row that was still imported. */
  warn: (message: string) => void;
}

async function importOpportunity(row: OpportunityRow, deps: RowDeps): Promise<Outcome> {
  try {
    return await importOpportunityRow(row, deps);
  } catch (err) {
    throw err instanceof GoneMeanwhile ? await goneSentence(deps.db, deps.ctx, err) : err;
  }
}

async function importOpportunityRow(row: OpportunityRow, deps: RowDeps): Promise<Outcome> {
  const { db, ctx, warn } = deps;
  const key = dedupeKey(row.company, row.title, row.location);
  let existing = await db
    .select({ id: opportunities.id, stage: opportunities.stage })
    .from(opportunities)
    .where(and(eq(opportunities.userId, ctx.userId), eq(opportunities.dedupeKey, key)))
    .get();
  let created = false;
  let changed = false;

  if (existing === undefined) {
    const view = await createOpportunity(db, ctx, {
      companyName: row.company,
      title: row.title,
      postingUrl: row.postingUrl,
      location: row.location,
      sourceKind: 'import',
    });
    await racePoint('import.row.created');
    await withTransaction(db, async (tx) => {
      const kept = await tx
        .update(opportunities)
        .set({ sourceRef: row.source })
        .where(and(eq(opportunities.userId, ctx.userId), eq(opportunities.id, view.id)))
        .returning({ id: opportunities.id });
      if (kept.length === 0) throw new GoneMeanwhile(view.id);
      if (row.stage !== 'discovered') {
        await setStage(
          tx,
          ctx,
          view.id,
          'discovered',
          row.stage,
          row.dismissedReason,
          row.closedReason,
        );
      }
    });
    existing = { id: view.id, stage: row.stage };
    created = true;
  } else if (isForward(existing.stage, row.stage)) {
    const { id, stage } = existing;
    await racePoint('import.row.matched');
    await withTransaction(db, async (tx) => await setStage(tx, ctx, id, stage, row.stage, null));
    changed = true;
  }
  const oppId = existing.id;
  await racePoint('import.row.moved');

  if (row.notesFile !== null) {
    const ref = normalizePackPath(row.notesFile);
    const body = ref === undefined ? undefined : deps.notes.get(ref);
    if (body === undefined) {
      warn(`notes_file "${row.notesFile}" is not a .md file in the pack`.slice(0, 600));
    } else if (
      !(await hasActivity(db, ctx, oppId, (a) => a.kind === 'note' && a.bodyMd === body))
    ) {
      await addTo(
        oppId,
        createActivity(db, ctx, oppId, {
          kind: 'note',
          title: 'Imported notes',
          bodyMd: body,
          occurredAt: Date.now(),
          participants: [],
        }),
      );
      changed = true;
    }
  }

  if (row.appliedAt !== null) {
    const at = row.appliedAt;
    if (
      !(await hasActivity(db, ctx, oppId, (a) => a.kind === 'application' && a.occurredAt === at))
    ) {
      await addTo(
        oppId,
        createActivity(db, ctx, oppId, {
          kind: 'application',
          title: 'Applied',
          occurredAt: at,
          participants: [],
        }),
      );
      changed = true;
    }
  }

  if (row.resumeDocRef !== null && !(await trackedResume(db, ctx, row.resumeDocRef))) {
    try {
      // Which store registers it is the user's own preference (#19), not always Google.
      const storeKind = await readDocumentStorePref(db, ctx);
      // Through the one registry (#771); the importer holds the Google and Reactive Resume stores.
      const store = resumeStoreFor(storeKind, {
        documentStore: () => deps.documentStore,
        reactiveResumeStore: () => deps.reactiveResumeStore,
        // Never a preference (DOCUMENT_STORE_PREFS): an upload has no link to register.
        localFileStore: () => undefined,
      });
      if (store === undefined) throw new Error('the document store is unavailable');
      const meta = await store.registerExisting(ctx, row.resumeDocRef);
      if (!(await trackedResume(db, ctx, meta.docRef))) {
        await addTo(
          oppId,
          insertResume(db, ctx, {
            kind: 'tailored',
            title: meta.title,
            store: storeKind,
            docRef: meta.docRef,
            opportunityId: oppId,
            parentResumeId: null,
          }),
        );
        changed = true;
      }
    } catch (err) {
      if (err instanceof RowError) throw err;
      warn(`resume_doc_ref: ${err instanceof Error ? err.message : String(err)}`.slice(0, 600));
    }
  }

  if (created) return 'created';
  return changed ? 'updated' : 'skipped';
}

async function importContact(rec: CsvRecord, db: Db, ctx: UserCtx): Promise<Outcome> {
  checkColumns(rec, CONTACT_COLUMNS);
  const get = (name: (typeof CONTACT_COLUMNS)[number]) => cell(rec, CONTACT_COLUMNS, name);
  const name = required(get('name'), 'name', 200);
  const email = optional(get('email').toLowerCase(), 'email', 320);
  if (email !== null && !EMAIL.test(email)) throw new RowError('email is not an email address');
  const linkedinUrl = httpUrl(get('linkedin_url'), 'linkedin_url');
  // A LinkedIn link on LinkedIn only (#655), as the contact form takes it.
  if (linkedinUrl !== null && !isLinkedInHost(linkedinUrl)) {
    throw new RowError('linkedin_url must be a LinkedIn profile URL');
  }
  const company = optional(get('company'), 'company', 200);
  // Notes keep their inner line breaks; only the cell's outer whitespace is trimmed.
  const notes = optional(get('notes'), 'notes', 10_000);

  return await withTransaction(db, async (tx) => {
    const companyId =
      company === null ? null : (await findOrCreateCompanySync(tx, ctx, company)).id;
    const mine = await tx
      .select()
      .from(networkContacts)
      .where(eq(networkContacts.userId, ctx.userId))
      .all();
    const match =
      (email === null
        ? undefined
        : mine.find((c) => c.emails.some((e) => e.toLowerCase() === email))) ??
      (linkedinUrl === null ? undefined : mine.find((c) => c.linkedinUrl === linkedinUrl)) ??
      mine.find((c) => c.name.toLowerCase() === name.toLowerCase());
    const now = Date.now();
    if (match === undefined) {
      await tx
        .insert(networkContacts)
        .values({
          id: newId(),
          userId: ctx.userId,
          name,
          emails: email === null ? [] : [email],
          linkedinUrl,
          currentCompanyId: companyId,
          notes,
          source: 'manual',
          createdAt: now,
          updatedAt: now,
        })
        .run();
      return 'created';
    }
    const patch: Partial<typeof networkContacts.$inferInsert> = {};
    if (email !== null && !match.emails.some((e) => e.toLowerCase() === email)) {
      patch.emails = [...match.emails, email];
    }
    if (linkedinUrl !== null && match.linkedinUrl === null) patch.linkedinUrl = linkedinUrl;
    if (companyId !== null && match.currentCompanyId === null) patch.currentCompanyId = companyId;
    if (notes !== null && match.notes === null) patch.notes = notes;
    if (Object.keys(patch).length === 0) return 'skipped';
    await tx
      .update(networkContacts)
      .set({ ...patch, updatedAt: now })
      .where(and(eq(networkContacts.userId, ctx.userId), eq(networkContacts.id, match.id)))
      .run();
    return 'updated';
  });
}

/** Failures that belong to one row; anything else aborts the run (and the job retries). */
function rowMessage(err: unknown): string | undefined {
  if (err instanceof RowError) return err.message;
  if (err instanceof HttpError)
    return err.code === 'duplicate' ? 'duplicate opportunity' : err.code;
  return undefined;
}

export interface ImportDeps {
  documentStore?: DocumentStore | undefined;
  reactiveResumeStore?: DocumentStore | undefined;
  onProgress?: (progress: ImportProgress, report: ImportReport) => Promise<void> | void;
}

/**
 * Applies a pack to the caller's data and returns the final progress and report. `onProgress`
 * covers only the live ticks along the way (issue #2): the true final state is this return
 * value, which the caller commits itself, together with whatever else must land in the same
 * write as "this import is finished" (importJob.run writes it alongside the payload purge, in
 * one statement, so nothing can observe one without the other).
 */
export async function runImport(
  db: Db,
  ctx: UserCtx,
  pack: ImportPack,
  deps: ImportDeps = {},
): Promise<ImportResult> {
  const oppAll = parseCsv(pack.opportunitiesCsv);
  const oppColumns = opportunityColumnsOf(oppAll);
  const oppRecords = oppAll.slice(1);
  const contactRecords = pack.networkCsv === undefined ? [] : parseCsv(pack.networkCsv).slice(1);
  const report: ImportReport = { created: 0, updated: 0, skipped: 0, errors: [] };
  const progress: ImportProgress = {
    processed: 0,
    total: oppRecords.length + contactRecords.length,
  };
  const tally = (o: Outcome) => {
    if (o === 'created') report.created += 1;
    else if (o === 'updated') report.updated += 1;
    else report.skipped += 1;
  };
  const notes = new Map(Object.entries(pack.notes));
  const step = async () => {
    progress.processed += 1;
    if (progress.processed % PROGRESS_EVERY === 0) await deps.onProgress?.(progress, report);
  };

  for (const rec of oppRecords) {
    try {
      const row = parseOpportunityRow(rec, oppColumns);
      tally(
        await importOpportunity(row, {
          db,
          ctx,
          notes,
          documentStore: deps.documentStore,
          reactiveResumeStore: deps.reactiveResumeStore,
          warn: (message) => report.errors.push({ line: rec.line, message }),
        }),
      );
    } catch (err) {
      const message = rowMessage(err);
      if (message === undefined) throw err;
      report.errors.push({ line: rec.line, message });
    }
    await step();
  }
  for (const rec of contactRecords) {
    try {
      tally(await importContact(rec, db, ctx));
    } catch (err) {
      const message = rowMessage(err);
      if (message === undefined) throw err;
      const file = pack.networkFile ?? NETWORK_FILE;
      report.errors.push({ line: rec.line, message: `${file}: ${message}` });
    }
    await step();
  }
  return { progress, report };
}

// ---------------------------------------------------------------------------
// The job

export const IMPORT_JOB_KIND = 'import';

/** jobs.result for an import: progress plus the (partial, then final) report. */
export interface ImportResult {
  progress: ImportProgress;
  report: ImportReport;
}

/**
 * What stays in jobs.payload after a successful import: a pack can be 20 MB, and a finished
 * job's payload would otherwise sit in the database (and every nightly backup) indefinitely.
 */
export interface PurgedImportPayload {
  purged: true;
  files: { opportunitiesCsvBytes: number; networkCsvBytes: number; notes: number };
}

export function purgedPayload(pack: ImportPack): PurgedImportPayload {
  return {
    purged: true,
    files: {
      opportunitiesCsvBytes: Buffer.byteLength(pack.opportunitiesCsv),
      networkCsvBytes: pack.networkCsv === undefined ? 0 : Buffer.byteLength(pack.networkCsv),
      notes: Object.keys(pack.notes).length,
    },
  };
}
