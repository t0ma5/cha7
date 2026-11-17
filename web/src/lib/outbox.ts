// Outbox entries are plain strings in kv "outbox", flushed oldest first:
//   "<peer> <id>"              a queued message (text or media)
//   "ctrl <peer> <id>"         an edit/delete, payload in kv "ctrl:<id>"
//   "rcpt <peer> <kind> <ids>" a receipt, ids comma-separated (base64url has no commas)
//
// Kept pure so the encoding can be unit-tested without IndexedDB.

export type OutboxEntry =
  | { type: 'message'; peer: string; id: string }
  | { type: 'ctrl'; peer: string; id: string }
  | { type: 'receipt'; peer: string; kind: 'delivered' | 'read'; ids: string[] };

export const messageKey = (peer: string, id: string): string => `${peer} ${id}`;
export const ctrlKey = (peer: string, id: string): string => `ctrl ${peer} ${id}`;
export const receiptKey = (peer: string, kind: 'delivered' | 'read', ids: string[]): string =>
  `rcpt ${peer} ${kind} ${ids.join(',')}`;

export function parseOutboxKey(key: string): OutboxEntry | null {
  const parts = key.split(' ');
  if (parts[0] === 'ctrl') {
    return parts[1] && parts[2] ? { type: 'ctrl', peer: parts[1], id: parts[2] } : null;
  }
  if (parts[0] === 'rcpt') {
    const kind = parts[2] === 'read' ? 'read' : parts[2] === 'delivered' ? 'delivered' : null;
    const ids = (parts[3] ?? '').split(',').filter(Boolean);
    return parts[1] && kind && ids.length ? { type: 'receipt', peer: parts[1], kind, ids } : null;
  }
  return parts[0] && parts[1] ? { type: 'message', peer: parts[0], id: parts[1] } : null;
}

/** Entries that are messages waiting to send (receipts and controls don't count). */
export const countQueued = (keys: string[]): number =>
  keys.reduce((n, k) => n + (parseOutboxKey(k)?.type === 'message' ? 1 : 0), 0);
