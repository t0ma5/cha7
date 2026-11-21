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
 * Does a newly queued control make an older one, still waiting for the same
 * inbox, pointless? Only reactions: my newest reaction to a message replaces
 * an unsent earlier one (`react` to the other side, or the `sync` copy of it
 * for the same chat; in a group, the one to the same member for the same
 * group: the caller matches the inbox). Everything else is sent as queued.
 */
export function replacesQueued(newer: Payload, older: Payload | undefined | null): boolean {
  if (!older) return false;
  if (newer.t === 'react') return older.t === 'react' && older.id === newer.id && older.g === newer.g;
  if (newer.t === 'sync' && newer.op === 'react')
    return older.t === 'sync' && older.op === 'react' && older.peer === newer.peer && older.id === newer.id;
  return false;
}
