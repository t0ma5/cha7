// The reaction picker's "recently used" row: the last dozen emoji picked on
// this device, newest first. Kept in kv (sealed by the app lock like every kv
// row); not synced, not in a backup: it is a shortcut, not data.

import { reactionOf } from '@cha7/shared';
import { kvGet, kvSet } from './db.ts';

export const RECENT_KEY = 'reactRecent';
export const RECENT_MAX = 12;

/** The list with `e` put first (each emoji once, at most a dozen). Pure. */
export function pushRecent(list: readonly string[], e: string): string[] {
  return [e, ...list.filter((x) => x !== e)].slice(0, RECENT_MAX);
}

/** What was stored, checked as if a stranger had written it: only emoji, each once, at most a dozen. Pure. */
export function cleanRecent(x: unknown): string[] {
  const out: string[] = [];
  if (!Array.isArray(x)) return out;
  for (const v of x.slice(0, 100)) {
    const e = reactionOf(v);
    if (e && !out.includes(e) && out.length < RECENT_MAX) out.push(e);
  }
  return out;
}

/** The recently used emoji ([] if none, or if the database can't be read now). */
export async function loadRecent(): Promise<string[]> {
  try {
    return cleanRecent(await kvGet<unknown>(RECENT_KEY));
  } catch {
    return [];
  }
}

/** Notes that `e` was just used. */
export async function noteRecent(e: string): Promise<void> {
  try {
    await kvSet(RECENT_KEY, pushRecent(await loadRecent(), e));
  } catch {
    // (A shortcut only: the reaction itself went out.)
  }
}
