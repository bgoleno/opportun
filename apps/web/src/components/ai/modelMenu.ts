// What the policy form's Model field offers (https://github.com/bgoleno/opportun/issues/1083): the
// models on the key AI calls use for the chosen provider, from that key's stored check (#1082).
// Pure: no request is made here, and none goes to a provider.
import type { AiKey, ProviderId } from './api';

export type ModelMenu =
  /** The models the key in use listed, in the provider's order. */
  | { kind: 'list'; key: AiKey; ids: string[]; stale: boolean }
  /** An OpenAI-compatible endpoint with no list, or one the key was not checked at: typed by hand. */
  | { kind: 'free'; key: AiKey; stale: boolean; why: 'no_list' | 'not_checked' }
  /** Nothing to offer, and why. */
  | {
      kind: 'none';
      key: AiKey | null;
      stale: boolean;
      why: 'no_key' | 'failed' | 'unlisted';
    };

/** An endpoint as the server stores a list under it: the URL as parsed, with no trailing slash. */
export function endpointOf(raw: string): string {
  try {
    return new URL(raw.trim()).toString().replace(/\/$/, '');
  } catch {
    return raw.trim();
  }
}

/** The key AI calls use for `provider`: the newest, which the server marks. */
export function keyInUse(keys: readonly AiKey[], provider: ProviderId): AiKey | null {
  return keys.find((k) => k.label === provider && k.inUse) ?? null;
}

export function modelMenu(
  keys: readonly AiKey[],
  provider: ProviderId,
  baseUrl: string,
): ModelMenu {
  const key = keyInUse(keys, provider);
  if (key === null) return { kind: 'none', key: null, stale: false, why: 'no_key' };
  const v = key.validation;
  // Checked before the list existed, never, or before the key was last stored: Validate again.
  const stale = v === null || v.catalog === undefined || v.checkedAt < key.createdAt;
  if (provider === 'openai_compatible') {
    const entry = v?.catalog?.find((e) => e.endpoint === endpointOf(baseUrl));
    if (entry === undefined) return { kind: 'free', key, stale, why: 'not_checked' };
    if (entry.status === 'no_list') return { kind: 'free', key, stale, why: 'no_list' };
    if (entry.status === 'failed') return { kind: 'none', key, stale, why: 'failed' };
    return { kind: 'list', key, ids: entry.ids, stale };
  }
  if (v !== null && !v.ok) return { kind: 'none', key, stale, why: 'failed' };
  const entry = v?.catalog?.find((e) => e.endpoint === null);
  if (entry?.status !== 'listed') return { kind: 'none', key, stale, why: 'unlisted' };
  return { kind: 'list', key, ids: entry.ids, stale };
}
