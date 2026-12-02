// Where an opportunity that is gone went, when a merge took it
// (https://github.com/bgoleno/opportun/issues/1029). A merge deletes the other opportunity and
// leaves a note on the one it keeps; that note is the one record of where it went. A capture's
// 404 and an import's row use it to name the kept one; otherwise they say "deleted or merged into
// another", since the two look alike from there.
import { and, eq } from 'drizzle-orm';
import type { Exec } from '../db/client';
import { likePrefix } from '../db/dialect';
import { activities } from '../db/schema';
import type { UserCtx } from '../repos/base';
import { getOpportunity } from '../repos/opportunities';

/**
 * The start of the note mergeOpportunities (repos/opportunities.ts) leaves on the opportunity it
 * keeps: "Merged opportunity <id> into this one.". test/captureDeletedMeanwhile.test.ts and
 * test/importDeletedMeanwhile.test.ts fail if that wording changes.
 */
const mergedNote = (id: string): string => `Merged opportunity ${id} into this one.`;

export interface KeptOpportunity {
  id: string;
  companyName: string;
  title: string;
}

/**
 * The user's opportunity that `id` was merged into, when a merge's note says so and that one is
 * still there; null otherwise (deleted, never merged, or the kept one gone since).
 */
export async function mergedInto(
  db: Exec,
  ctx: UserCtx,
  id: string,
): Promise<KeptOpportunity | null> {
  const note = await db
    .select({ keptId: activities.opportunityId })
    .from(activities)
    .where(
      and(
        eq(activities.userId, ctx.userId),
        eq(activities.kind, 'note'),
        likePrefix(activities.bodyMd, mergedNote(id)),
      ),
    )
    .get();
  if (note?.keptId == null) return null;
  const kept = await getOpportunity(db, ctx, note.keptId).catch(() => null);
  return kept === null ? null : { id: kept.id, companyName: kept.companyName, title: kept.title };
}
