/**
 * Read receipts: what the two settings mean (Settings › Privacy). Pure, so
 * the rule is tested apart from the app (scripts/groups-test.ts).
 *
 * The rule is two-way, like WhatsApp: where I don't send "read", I don't see
 * theirs either. Groups have their own switch, off unless turned on, and it
 * only counts while the main one is on: in a group every member answers
 * every message, so "read" after "delivered" is one more request per member.
 */
import type { ReceiptKind } from '@cha7/shared';

export interface ReceiptSettings {
  /** "Send read receipts". */
  read: boolean;
  /** "Read receipts in groups". */
  groupRead: boolean;
}

/**
 * Are read receipts sent, and theirs shown, in this kind of chat? Not shown:
 * my message's ticks and its "Delivered N/M" stop at delivered there.
 */
export const readOn = (s: ReceiptSettings, group: boolean): boolean => s.read && (!group || s.groupRead);

/**
 * The receipt that goes out for a message. Where read receipts are off, a
 * message seen as it arrives still says "delivered". "Opened" (a view-once
 * message) always goes: it is what tells the sender the one view was used.
 */
export const receiptOut = (kind: ReceiptKind, s: ReceiptSettings, group: boolean): ReceiptKind =>
  kind === 'read' && !readOn(s, group) ? 'delivered' : kind;

/** Receipts wait this long for more of them (or for a message to the same person) before they are sent. */
export const RECEIPT_DELAY_MS = 3000;
/**
 * "Delivered" and "read" for a group message wait this long: every member
 * answers the author for every message, so a run of messages from one author
 * gets one answer, and in a lively chat the answer rides along with my next
 * message to them for free.
 */
export const GROUP_RECEIPT_DELAY_MS = 60_000;

/** How long this receipt may wait. "Opened" (view once) never waits long, in any chat. */
export const receiptDelay = (kind: ReceiptKind, group: boolean): number =>
  group && kind !== 'opened' ? GROUP_RECEIPT_DELAY_MS : RECEIPT_DELAY_MS;

/** When a batch must leave, once this receipt is added to it at `now`: as soon as the most urgent one in it. */
export const receiptDue = (due: number | undefined, kind: ReceiptKind, group: boolean, now: number): number =>
  Math.min(due ?? Infinity, now + receiptDelay(kind, group));

/** The person a batch of receipts goes to: batches are kept per "<person>" (1:1) or "<person> <group>". */
export const receiptPerson = (key: string): string => key.split(' ')[0];

/**
 * Which waiting batches leave at `now`: `people` are those with a batch that
 * is due (all their batches go together, in one request); `wait` is how long
 * until the next one is due (null: nothing else waits). A time further away
 * than any receipt may wait (the clock was set back) counts as due.
 */
export function receiptsDue(batches: Iterable<readonly [key: string, due: number]>, now: number): { people: string[]; wait: number | null } {
  const all = [...batches];
  const late = (due: number) => !(due > now) || due > now + GROUP_RECEIPT_DELAY_MS;
  const people = [...new Set(all.filter(([, due]) => late(due)).map(([key]) => receiptPerson(key)))];
  let wait: number | null = null;
  for (const [key, due] of all) if (!people.includes(receiptPerson(key))) wait = Math.min(wait ?? Infinity, due - now);
  return { people, wait };
}

/** A saved batch's time after a restart: never later than a receipt noted now would be, and due at once if it wasn't saved with one. */
export const restoredDue = (saved: unknown, now: number): number =>
  typeof saved === 'number' && Number.isFinite(saved) ? Math.min(saved, now + GROUP_RECEIPT_DELAY_MS) : now;

// ---------- When a receipt came ----------

/** When the receipts for a 1:1 message of mine came: `d` delivered, `r` read (Message.rc). */
export interface ReceiptTimes {
  d?: number;
  r?: number;
}

/**
 * The times with one more receipt noted at `at`. A time once noted stays: a
 * repeat changes nothing. "Read" (and "opened", for a view-once message)
 * proves it arrived too.
 */
export const receiptTimes = (rc: ReceiptTimes | undefined, kind: ReceiptKind, at: number): ReceiptTimes => ({
  ...rc,
  d: rc?.d ?? at,
  ...(kind === 'read' ? { r: rc?.r ?? at } : {}),
});

/**
 * What the ticks of a 1:1 message of mine say when pointed at: "Read 21:07",
 * "Delivered 21:04", or just the word for a row from before the times were
 * kept. `st`: the status as shown (read shows as delivered where read
 * receipts are off). `clock`: a time as the chat writes it.
 */
export function tickText(st: 'sent' | 'delivered' | 'read', rc: ReceiptTimes | undefined, clock: (t: number) => string): string {
  if (st === 'sent') return 'Sent';
  const at = st === 'read' ? rc?.r : rc?.d;
  return `${st === 'read' ? 'Read' : 'Delivered'}${at ? ` ${clock(at)}` : ''}`;
}

/**
 * The same for a group message of mine: "Read by 3 of 4 · last 21:07", or
 * "Delivered to 2 of 4 · last 21:04" while nobody read it (or where read
 * receipts are off). `mem`: the members who count now (groups.ts `countedMem`).
 */
export function groupTickText(mem: Record<string, ReceiptTimes>, showRead: boolean, clock: (t: number) => string): string {
  const all = Object.values(mem);
  const read = showRead ? all.flatMap((m) => (m.r ? [m.r] : [])) : [];
  const got = all.flatMap((m) => (m.d || m.r ? [(m.d ?? m.r)!] : []));
  const times = read.length ? read : got;
  if (!times.length) return 'Sent';
  return `${read.length ? 'Read by' : 'Delivered to'} ${times.length} of ${all.length} · last ${clock(Math.max(...times))}`;
}
