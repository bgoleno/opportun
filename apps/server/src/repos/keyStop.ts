// A refused key stops the mail tasks that would use it, until what they are called with changes
// (https://github.com/bgoleno/opportun/issues/1073). Kept by what is called (lib/ai aiTarget), not by
// task and not by message: with one provider and key for both tasks one 401 stops both, and with two
// each has its own stop. Only hashes are kept, of ids and an address: nothing of a key or a message.
import { z } from 'zod';
import { withTransaction, type Db, type Exec } from '../db/client';
import { aiTarget, deleteSetting, readSetting, writeSetting } from '../lib/ai';
import { racePoint } from '../lib/racePoints';
import type { UserCtx } from './base';
import { readClassifyKeyChangedAt } from './classifyWait';
import { keyChangeScope } from './discoveryBudget';

/** The tasks that read mail: each stops at its own target. */
const MAIL_TASKS = ['comms.classify', 'comms.triage'] as const;
export type MailTask = (typeof MAIL_TASKS)[number];
export const isMailTask = (task: string): task is MailTask =>
  (MAIL_TASKS as readonly string[]).includes(task);

const refusedKey = (userId: string): string => `mail_key_refused:${userId}`;
const Refused = z.array(z.string().regex(/^[0-9a-f]{64}$/)).max(MAIL_TASKS.length);

/** The caller's refused targets. A stored value of another shape is none, never an error. */
export async function readRefused(exec: Exec, ctx: UserCtx): Promise<ReadonlySet<string>> {
  const parsed = Refused.safeParse(await readSetting(exec, ctx, refusedKey(ctx.userId)));
  return new Set(parsed.success ? parsed.data : []);
}

/** Whether calls to this target are stopped. With no key there is no target, and nothing to stop. */
export async function targetRefused(
  exec: Exec,
  ctx: UserCtx,
  target: string | null,
): Promise<boolean> {
  return target !== null && (await readRefused(exec, ctx)).has(target);
}

/**
 * What a task's calls would use now, and whether they are stopped. Resolved once for a call, and the
 * same handed to the mark: the newest key can be another by the time of the answer.
 */
export async function keyRefused(
  db: Db,
  ctx: UserCtx,
  task: MailTask,
): Promise<{ target: string | null; refused: boolean }> {
  const target = await aiTarget(db, ctx, task);
  return { target, refused: await targetRefused(db, ctx, target) };
}

/**
 * Marks a call's target as refused, in the caller's transaction, which holds keyChangeScope. False, and
 * nothing is marked, for a call that began before the latest change, or whose target is not the calling
 * task's own any more: it says nothing about what there is now. A task moved to another provider during
 * its call was refused there, not at the target it began with, even when the other task still uses that
 * one (https://github.com/bgoleno/opportun/issues/1090). Kept are the two tasks' present targets that
 * are refused, and no other, so what a policy left behind goes with the next mark.
 */
export async function markRefusedIn(
  tx: Exec,
  db: Db,
  ctx: UserCtx,
  task: MailTask,
  target: string,
  callBegan: number,
): Promise<boolean> {
  if ((await readClassifyKeyChangedAt(tx, ctx)) > callBegan) return false;
  if ((await aiTarget(db, ctx, task, tx)) !== target) return false;
  const refused = new Set([...(await readRefused(tx, ctx)), target]);
  const kept = new Set<string>();
  for (const task of MAIL_TASKS) {
    const present = await aiTarget(db, ctx, task, tx);
    if (present !== null && refused.has(present)) kept.add(present);
  }
  await racePoint('keyStop.mark');
  await writeSetting(tx, ctx, refusedKey(ctx.userId), [...kept]);
  return true;
}

/** The same, for a call with nothing else to write. */
export async function markKeyRefused(
  db: Db,
  ctx: UserCtx,
  task: MailTask,
  target: string,
  callBegan: number,
): Promise<boolean> {
  return await withTransaction(
    db,
    async (tx) => await markRefusedIn(tx, db, ctx, task, target, callBegan),
    { scope: keyChangeScope(ctx) },
  );
}

/** Ends every mail stop of the caller's. The caller holds keyChangeScope. */
export async function clearKeyRefused(exec: Exec, ctx: UserCtx): Promise<void> {
  await deleteSetting(exec, ctx, refusedKey(ctx.userId));
}
