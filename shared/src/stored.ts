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
//
// Who has a stored message (v16): the row itself says so, in `have`: the ids
// of the devices that have it, joined by a space. A row is deleted when every
// current device is in it. Listed is who HAS it, never who needs it: a device
// linked later is in no row, so it gets every message still waiting. An id in
// `have` that is no device any more (forgotten) changes nothing.
//
// The hold: a message is first pushed to the devices that can acknowledge it
// right now, and stored (one row, with who acked) only for the others.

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

// ---------- `have`: the devices that have a stored message ----------
// Device ids are all 22 characters of base64url (DEVICE_RE) and never hold a
// space, so an id found anywhere in the string is one whole entry: SQL's
// instr(have, id) says the same as haveHas.

/** Is `device` listed in `have`? */
export function haveHas(have: string, device: string): boolean {
  return device !== '' && have.split(' ').includes(device);
}

/** `have` with `device` listed (unchanged if it is already, or if the id is empty). */
export function haveAdd(have: string, device: string): string {
  if (device === '' || haveHas(have, device)) return have;
  return have === '' ? device : `${have} ${device}`;
}

/** `have` for a set of devices. */
export function haveOf(devices: Iterable<string>): string {
  let have = '';
  for (const d of devices) have = haveAdd(have, d);
  return have;
}

/**
 * Does every one of `devices` (the inbox's current ones) have it? Ids in
 * `have` that are not in `devices` count for nothing. No devices at all:
 * false (nobody has it; it waits for the first device).
 */
export function haveAll(have: string, devices: Iterable<string>): boolean {
  const listed = new Set(have.split(' '));
  let any = false;
  for (const d of devices) {
    if (!listed.has(d)) return false;
    any = true;
  }
  return any;
}

/** How a device is waited for during a hold: `here` (app in front) the full wait, `away` (hidden) a short one. */
export type HoldKind = 'here' | 'away';

/** A device's open socket, as the hold sees it. */
export interface HoldSocket {
  device: string;
  /** The app said it is in the background. */
  away?: boolean;
  /** It missed a hold (in front or hidden): not waited for again until it sends anything. */
  lag?: boolean;
}

/**
 * The devices a new message is held for: those that can acknowledge it now.
 * A socket that lags counts for nothing. Of the others, a device with a
 * socket in front is `here`; one with only hidden sockets is `away`. Never
 * `except` (the device a sync copy came from), and never a socket of
 * something that is no device of the inbox.
 */
export function holdSet(sockets: Iterable<HoldSocket>, devices: ReadonlySet<string>, except?: string): Map<string, HoldKind> {
  const hold = new Map<string, HoldKind>();
  for (const s of sockets) {
    if (s.lag || !devices.has(s.device) || s.device === except) continue;
    if (!s.away) hold.set(s.device, 'here');
    else if (!hold.has(s.device)) hold.set(s.device, 'away');
  }
  return hold;
}
