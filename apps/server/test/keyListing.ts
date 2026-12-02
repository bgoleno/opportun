// What PUT /ai/policies asks of a model since https://github.com/bgoleno/opportun/issues/1083: the
// key AI calls use for its provider (the newest) listed it at its last check. A test whose point is
// not that check says what the check listed, as a check would store it, with no provider request.
import type { ModelPolicy, ProviderId, TaskKey } from '@opportun/ai';
import { providerKeyRow, writePolicyOverride, writeSetting } from '../src/lib/ai';
import { keyValidationKey, readKeyValidation } from '../src/lib/aiKeyValidate';
import type { HasDb } from './db';
import type { TestClient } from './isolation';

/**
 * The client's key in use for `provider` lists `models` (at `endpoint`, for an OpenAI-compatible
 * one): its stored check is valid and holds them, beside what it held. The key must exist.
 */
export async function keyLists(
  app: HasDb,
  c: TestClient,
  provider: ProviderId,
  models: string[],
  endpoint: string | null = null,
): Promise<void> {
  const ctx = { userId: c.userId, isAdmin: false };
  const key = await providerKeyRow(app.db, ctx, provider);
  if (key === undefined) throw new Error(`keyLists: ${c.userId} has no ${provider} key`);
  const before = await readKeyValidation(app.db, ctx, key.id);
  const others = (before?.catalog ?? []).filter((e) => e.endpoint !== endpoint);
  await writeSetting(app.db, ctx, keyValidationKey(key.id, c.userId), {
    ok: true,
    provider,
    models: before?.models ?? [],
    expiresAt: null,
    checkedAt: Date.now(),
    error: null,
    catalog: [
      ...others,
      { endpoint, status: 'listed', ids: models, total: models.length, detail: null },
    ],
  });
}

/**
 * The task's policy, written as PUT /ai/policies would store it but without its check: for a test
 * whose policy must be in place before the key it is about is even saved.
 */
export async function setPolicy(
  app: HasDb,
  c: TestClient,
  task: TaskKey,
  policy: Omit<ModelPolicy, 'maxOutputTokens'> & { maxOutputTokens?: number },
): Promise<void> {
  await writePolicyOverride(app.db, { userId: c.userId, isAdmin: false }, task, {
    maxOutputTokens: 500,
    ...policy,
  });
}
