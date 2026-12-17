// What this device knows of the envelopes my inbox holds for later
// (shared/src/sched.ts): my reminders and my scheduled messages. Pure, so it
// can be tested in node.
//
// Both lists live in kv, each under one key, and are the only place this is
// kept: the bell on a message, the "Reminders" list and the bar above the
// message box are drawn from them. My other devices get every change as a
// sync item (`remind`, `later`); the newest change of an entry wins. An entry
// that was removed stays for a while as a mark (`at` 0), so a change that
// arrives late can't bring it back.

import {
  GROUP_ID_RE, MSG_ID_RE, PAD_LEN_BYTES, PAD_MIN_BYTES, PUBKEY_RE, encodePayload, parseLaterMsg, parseQuote,
  type LaterMsg, type Quote, type SyncPayload,
} from '@cha7/shared';

/** kv: my reminders, by "<chat> <message id>". */
export const REMINDERS_KEY = 'reminders';
/** kv: my scheduled messages, by message id. */
export const LATER_KEY = 'later';
/** kv: set by a device link or a restore: ask the inbox once what it really holds. */
export const HELD_CHECK_KEY = 'heldCheck';

/** A removed entry is remembered this long. */
const MARK_KEEP_MS = 35 * 24 * 3600_000;
/** At most this many entries are kept (the limits are 50 and 20; the rest is marks of removed ones). */
const MAX_REMINDERS = 300;
const MAX_LATER = 150;

/** A reminder for one message. `rid`: the held envelope. `at`: when it is due (0: removed). `set`: when I changed it. */
export interface Reminder {
  peer: string;
  id: string;
  rid: string;
  at: number;
  set: number;
  /** The quote the held envelope carries (kept on the device that set it: it can put the reminder again). */
  q?: Quote;
}
export type Reminders = Record<string, Reminder>;

/** A scheduled message. `at`: when it leaves (0: taken back, or gone out). `msg`: what it says. */
export interface LaterItem {
  peer: string;
  id: string;
  at: number;
  set: number;
  msg?: LaterMsg;
}
export type LaterItems = Record<string, LaterItem>;

export const remKey = (peer: string, id: string): string => `${peer} ${id}`;

const stamp = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;
const isId = (x: unknown): x is string => typeof x === 'string' && MSG_ID_RE.test(x);
const isChat = (x: unknown): x is string => typeof x === 'string' && (PUBKEY_RE.test(x) || GROUP_ID_RE.test(x));

function cleanReminder(x: unknown): Reminder | null {
  if (typeof x !== 'object' || x === null) return null;
  const r = x as Record<string, unknown>;
  if (!isChat(r.peer) || !isId(r.id) || !isId(r.rid) || !stamp(r.at) || !stamp(r.set) || r.set === 0) return null;
  const q = r.at > 0 ? parseQuote(r.q) : undefined;
  return { peer: r.peer, id: r.id, rid: r.rid, at: r.at, set: r.set, ...(q && q.id === r.id ? { q } : {}) };
}

function cleanItem(x: unknown): LaterItem | null {
  if (typeof x !== 'object' || x === null) return null;
  const r = x as Record<string, unknown>;
  if (typeof r.peer !== 'string' || !PUBKEY_RE.test(r.peer) || !isId(r.id) || !stamp(r.at) || !stamp(r.set) || r.set === 0) return null;
  if (r.at === 0) return { peer: r.peer, id: r.id, at: 0, set: r.set };
  const msg = parseLaterMsg(r.msg);
  return msg && { peer: r.peer, id: r.id, at: r.at, set: r.set, msg };
}

/** The entries of a list or a record, whatever came out of storage, a backup or a link. */
const entries = (x: unknown): unknown[] => (Array.isArray(x) ? x : typeof x === 'object' && x !== null ? Object.values(x) : []);

/** Drops the oldest marks of removed entries once there are too many. */
function capped<T extends { at: number; set: number }>(all: Record<string, T>, max: number, now: number): Record<string, T> {
  const keys = Object.keys(all);
  const old = keys.filter((k) => all[k].at === 0 && all[k].set < now - MARK_KEEP_MS);
  if (!old.length && keys.length <= max) return all;
  const out = { ...all };
  for (const k of old) delete out[k];
  const marks = Object.keys(out).filter((k) => out[k].at === 0).sort((a, b) => out[a].set - out[b].set);
  while (Object.keys(out).length > max && marks.length) delete out[marks.shift()!];
  return out;
}

export function cleanReminders(x: unknown): Reminders {
  const out: Reminders = {};
  for (const e of entries(x).slice(0, MAX_REMINDERS)) {
    const r = cleanReminder(e);
    if (r) out[remKey(r.peer, r.id)] = r;
  }
  return out;
}

export function cleanLater(x: unknown): LaterItems {
  const out: LaterItems = {};
  for (const e of entries(x).slice(0, MAX_LATER)) {
    const r = cleanItem(e);
    if (r) out[r.id] = r;
  }
  return out;
}

/**
 * A reminder was set, changed or removed (`at` 0), here or on another device
 * of mine. The newest change wins (`set`, never one from this device's
 * future). null: it changes nothing.
 */
export function applyRemind(all: Reminders, p: Reminder, now: number): Reminders | null {
  const key = remKey(p.peer, p.id);
  const set = Math.min(p.set, now);
  const cur = all[key];
  if (cur && cur.set >= set) return null;
  const { q, ...rest } = p;
  return capped({ ...all, [key]: { ...rest, set, ...(q && p.at > 0 ? { q } : {}) } }, MAX_REMINDERS, now);
}

/**
 * The reminder with this held envelope has arrived: its entry becomes a
 * mark, so the bell goes and an older change can't bring it back. null: that
 * envelope is not the one this device knows for the message (a changed time
 * that arrived anyway: the newer one stays). `when`: its time, which is
 * later than the moment it was set (so the mark also stands on a device that
 * never heard of the reminder).
 */
export function reminderFired(all: Reminders, peer: string, id: string, rid: string, when: number): Reminders | null {
  const key = remKey(peer, id);
  const cur = all[key];
  if (cur && cur.at > 0 && cur.rid !== rid) return null;
  const set = Math.max(cur?.set ?? 0, when);
  if (cur && cur.at === 0 && cur.set >= set) return null;
  return { ...all, [key]: { peer, id, rid, at: 0, set } };
}

/** A scheduled message was made, changed or taken back (`at` 0). The newest change wins. null: it changes nothing. */
export function applyLater(all: LaterItems, p: LaterItem, now: number): LaterItems | null {
  const set = Math.min(p.set, now);
  const cur = all[p.id];
  if (cur && cur.set >= set) return null;
  const { msg, ...rest } = p;
  return capped({ ...all, [p.id]: { ...rest, set, ...(msg && p.at > 0 ? { msg } : {}) } }, MAX_LATER, now);
}

/** The reminders that are set, soonest first. */
export const activeReminders = (all: Reminders): Reminder[] => Object.values(all).filter((r) => r.at > 0).sort((a, b) => a.at - b.at);

/** The scheduled messages that wait (of one chat, or all), soonest first. */
export const activeLater = (all: LaterItems, peer?: string): LaterItem[] =>
  Object.values(all).filter((r) => r.at > 0 && !!r.msg && (peer === undefined || r.peer === peer)).sort((a, b) => a.at - b.at);

/**
 * The payload of a reminder's held envelope. The quote's text is cut until
 * the payload has the smallest padded size: every reminder looks the same to
 * the server.
 */
export function reminderPayload(peer: string, id: string, q: Quote): Extract<SyncPayload, { op: 'reminder' }> {
  const fits = (p: SyncPayload) => encodePayload(p).length + PAD_LEN_BYTES <= PAD_MIN_BYTES;
  let chars = [...q.snippet];
  for (;;) {
    const p = { t: 'sync' as const, op: 'reminder' as const, peer, id, q: { ...q, snippet: chars.join('') } };
    if (fits(p) || !chars.length) return p;
    chars = chars.slice(0, Math.max(0, chars.length - 8));
  }
}

/** What a backup or a device link carries of the two lists: the entries that still wait. */
export interface HeldPack {
  rem?: Reminder[];
  later?: LaterItem[];
}

export function packHeld(rem: unknown, later: unknown): HeldPack | undefined {
  const r = activeReminders(cleanReminders(rem));
  const l = activeLater(cleanLater(later));
  return r.length || l.length ? { ...(r.length ? { rem: r } : {}), ...(l.length ? { later: l } : {}) } : undefined;
}

/** The pack of a backup or a link, checked like everything else in it (none left: undefined). */
export function cleanHeld(x: unknown): HeldPack | undefined {
  const h = unpackHeld(x);
  return packHeld(h.rem, h.later);
}

/** The two lists out of a backup or a link, checked like everything else in it. */
export function unpackHeld(x: unknown): { rem: Reminders; later: LaterItems } {
  const p = (typeof x === 'object' && x !== null ? x : {}) as { rem?: unknown; later?: unknown };
  return { rem: cleanReminders(p.rem), later: cleanLater(p.later) };
}
