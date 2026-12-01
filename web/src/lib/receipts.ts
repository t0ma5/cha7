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
