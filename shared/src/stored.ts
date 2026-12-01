// Pure rules of the inbox's stored messages (worker/src/inbox.ts), kept here so
// they can be unit-tested without a Durable Object.
//
// Counting without counting: every stored message carries an insert ordinal
// (`ord` = the newest row's ord + 1), so the newest and the oldest row (two
// rows read) bound how many are stored. Deleted rows in between only make the
// bound too high, never too low.
//
// The connect cursor: a device's scan for waiting messages starts after its
// cursor. The cursor only ever moves over rows that device has acked, so no
// message can be left behind it.

import { MAX_STORED_PER_SENDER } from './protocol.ts';

/** Below this many stored messages no limit can apply, so an upper bound is all the inbox needs. */
export const COUNT_FREE_BELOW = MAX_STORED_PER_SENDER;

/** A connect that reads more rows than this for nothing (the device has them all) moves the device's cursor. */
export const CURSOR_MIN_WASTE = 50;

/**
 * At most how many messages are stored, from the ords of the newest and the
 * oldest row (null: no rows). null: can't be said (the newest row is from
 * before ords existed, ord 0): the rows have to be counted once.
 * An oldest row from before ords counts as ord 1: the first ord handed out
 * after such rows is their exact count + 1.
 */
export function storedBound(newestOrd: number | null, oldestOrd: number | null): number | null {
  if (newestOrd === null) return 0;
  if (newestOrd <= 0) return null;
  const first = Math.min(newestOrd, Math.max(1, oldestOrd ?? 1));
  return newestOrd - first + 1;
}

/** Is an upper bound enough (no limit can apply), or must the rows be counted? */
export function boundIsEnough(bound: number | null): bound is number {
  return bound !== null && bound < COUNT_FREE_BELOW;
}

/**
 * Where a device's cursor may move after a connect's scan. `rows`: what the
 * scan read, oldest first, from the device's cursor on; `have`: the device
 * has acked that row. Only the unbroken run of acked rows at the start can be
 * skipped next time (a row the device hasn't acked is never passed), and only
 * a run longer than `minWaste` is worth the write. null: the cursor stays.
 */
export function cursorAdvance(rows: readonly { seq: number; have: boolean }[], minWaste = CURSOR_MIN_WASTE): number | null {
  let n = 0;
  while (n < rows.length && rows[n].have) n++;
  return n > minWaste ? rows[n - 1].seq : null;
}
