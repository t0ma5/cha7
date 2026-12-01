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
