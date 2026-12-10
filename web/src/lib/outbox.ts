// Outbox entries are plain strings in kv "outbox", flushed oldest first:
//   "<peer> <id>"              a queued message (text or media)
//   "ctrl <peer> <id>"         an edit/delete, payload in kv "ctrl:<id>"
//   "rcpt <peer> <kind> <ids>" a receipt (delivered, read, or opened for a view-once
//                              message), ids comma-separated (base64url has no commas)
//   "rcpt <peer> <kind> <ids> <group>"  a receipt for messages of a group chat
//   "g <group> <id> <member>"  one member's copy of a group message: a group
//                              message is one job per member, each retried by itself
//
// Kept pure so the encoding can be unit-tested without IndexedDB.

import type { Payload, ReceiptKind } from '@cha7/shared';

export type OutboxEntry =
  | { type: 'message'; peer: string; id: string }
  | { type: 'ctrl'; peer: string; id: string }
  | { type: 'receipt'; peer: string; kind: ReceiptKind; ids: string[]; g?: string }
  /** `peer`: the member this copy goes to (the inbox it is sent to). */
  | { type: 'gmessage'; peer: string; gid: string; id: string };

export const messageKey = (peer: string, id: string): string => `${peer} ${id}`;
export const ctrlKey = (peer: string, id: string): string => `ctrl ${peer} ${id}`;
export const receiptKey = (peer: string, kind: ReceiptKind, ids: string[], g?: string): string =>
  `rcpt ${peer} ${kind} ${ids.join(',')}${g ? ` ${g}` : ''}`;
export const groupKey = (gid: string, id: string, member: string): string => `g ${gid} ${id} ${member}`;
/** Start of every member's key for one group message. */
export const groupKeyPrefix = (gid: string, id: string): string => `g ${gid} ${id} `;

export function parseOutboxKey(key: string): OutboxEntry | null {
  const parts = key.split(' ');
  if (parts[0] === 'ctrl') {
    return parts[1] && parts[2] ? { type: 'ctrl', peer: parts[1], id: parts[2] } : null;
  }
  if (parts[0] === 'rcpt') {
    const kind = parts[2] === 'read' || parts[2] === 'delivered' || parts[2] === 'opened' ? parts[2] : null;
    const ids = (parts[3] ?? '').split(',').filter(Boolean);
    return parts[1] && kind && ids.length ? { type: 'receipt', peer: parts[1], kind, ids, ...(parts[4] ? { g: parts[4] } : {}) } : null;
  }
  if (parts[0] === 'g') {
    return parts[1] && parts[2] && parts[3] ? { type: 'gmessage', peer: parts[3], gid: parts[1], id: parts[2] } : null;
  }
  return parts[0] && parts[1] ? { type: 'message', peer: parts[0], id: parts[1] } : null;
}

/**
 * Entries that are messages waiting to send (receipts and controls don't
 * count). A group message counts once, however many members still wait.
 */
export function countQueued(keys: string[]): number {
  const seen = new Set<string>();
  for (const k of keys) {
    const e = parseOutboxKey(k);
    if (e?.type === 'message') seen.add(`${e.peer} ${e.id}`);
    else if (e?.type === 'gmessage') seen.add(`${e.gid} ${e.id}`);
  }
  return seen.size;
}

/**
 * The same count per chat: a contact's key (a 1:1 chat) or a group's id,
 * with how many of its messages wait. Chats with nothing waiting are left out.
 */
export function countQueuedBy(keys: string[]): Record<string, number> {
  const seen = new Set<string>();
  const out: Record<string, number> = {};
  for (const k of keys) {
    const e = parseOutboxKey(k);
    const chat = e?.type === 'message' ? e.peer : e?.type === 'gmessage' ? e.gid : null;
    if (!e || !chat || !('id' in e) || seen.has(`${chat} ${e.id}`)) continue;
    seen.add(`${chat} ${e.id}`);
    out[chat] = (out[chat] ?? 0) + 1;
  }
  return out;
}

/**
 * Does a newly queued control make an older one, still waiting for the same
 * inbox, pointless? Reactions: my newest reaction to a message replaces an
 * unsent earlier one (`react` to the other side, or the `sync` copy of it
 * for the same chat; in a group, the one to the same member for the same
 * group: the caller matches the inbox). And my profile photo: only the
 * newest one goes to an inbox. Everything else is sent as queued.
 */
export function replacesQueued(newer: Payload, older: Payload | undefined | null): boolean {
  if (!older) return false;
  if (newer.t === 'react') return older.t === 'react' && older.id === newer.id && older.g === newer.g;
  if (newer.t === 'sync' && newer.op === 'react')
    return older.t === 'sync' && older.op === 'react' && older.peer === newer.peer && older.id === newer.id;
  if (newer.t === 'avatar') return older.t === 'avatar';
  // A device's name: only the newest of its kind (typed, or the device's own) goes to my other devices.
  if (newer.t === 'sync' && newer.op === 'devname')
    return older.t === 'sync' && older.op === 'devname' && older.dev === newer.dev && older.auto === newer.auto;
  return false;
}

/** Can a newly queued payload replace an older one at all (is `replacesQueued` worth asking)? */
export const mayReplaceQueued = (p: Payload): boolean =>
  p.t === 'react' || p.t === 'avatar' || (p.t === 'sync' && (p.op === 'react' || p.op === 'devname'));

// ---------- Trying again ----------

/** Outbox retry after a send that failed for now (no network, 5xx, 429), doubling up to the max. */
export const RETRY_MIN_MS = 5_000;
export const RETRY_MAX_MS = 60_000;
/** Entries that only wait for someone's keys are looked at this often (the inbox itself asks their server far less, see lib/inbox.ts). */
export const WAIT_LOOK_MS = 60_000;

/**
 * Does this failed send only wait: for the other side's keys (they have none
 * published, or their app is from before hybrid sealing), or because the
 * server asked this device to leave that inbox alone until a time (`until`;
 * the request was not even sent)? Nothing is wrong with the network or the
 * server then: such an entry must not slow down the retries of everything
 * else, and is not a failure to count.
 */
export const waitsForKeys = (err: { retryable: boolean; status: number; until?: number }): boolean =>
  err.retryable && (err.status === 404 || !!err.until);

/**
 * When the outbox is tried again by itself after a flush. `left`: entries
 * still queued. `failed`: a send failed for now in that flush (no network, a
 * busy or full inbox, a server error), as opposed to entries that only wait
 * for someone's keys. `delay`: the wait a failure gets now.
 *
 * Returns `wait` (ms until the next try; null: none), the delay the failure
 * after this one gets, and the reason in words (for the diagnostics log).
 * Only failures back off: with nothing but waiting entries left, the delay
 * is short again, so the next real failure is retried soon.
 */
export function nextRetry(left: number, failed: boolean, delay: number): { wait: number | null; delay: number; why: string } {
  if (left <= 0) return { wait: null, delay: RETRY_MIN_MS, why: 'nothing queued' };
  if (failed) return { wait: delay, delay: Math.min(RETRY_MAX_MS, delay * 2), why: 'a send failed for now' };
  return { wait: WAIT_LOOK_MS, delay: RETRY_MIN_MS, why: 'only waiting entries left' };
}

/**
 * The order a flush goes through the outbox: entries for inboxes that wait
 * for keys come last, so the question to their server (or a slow answer)
 * never holds up a send to anyone else. The order per inbox stays as queued.
 */
export function waitingLast(keys: string[], waits: (peer: string) => boolean): string[] {
  const first: string[] = [];
  const last: string[] = [];
  for (const k of keys) {
    const peer = parseOutboxKey(k)?.peer;
    (peer && waits(peer) ? last : first).push(k);
  }
  return last.length ? [...first, ...last] : keys;
}
