// Multi-device (same account key on several devices) and Web Push.
//
// Each device has a random id. The inbox keeps a message until every known
// device has acked it, and each device can register one push endpoint.
// A new device is linked by a one-time, encrypted "link drop": the old
// device uploads its account + contacts + text history, encrypted with a
// key that only travels in the QR code / link fragment.

import { AUTH_SKEW_MS, SIG_RE, canonical } from './protocol.ts';

/** 16 random bytes, base64url. Sent in the WS URL as `d`. */
export const DEVICE_RE = /^[A-Za-z0-9_-]{22}$/;

/**
 * Request header on /send: "1" when the message should wake closed apps
 * (texts, media); PUSH_RING when it is a call that should ring there. The
 * server can't read envelopes, so the sender's app says which it is.
 */
export const PUSH_HEADER = 'Cha7-Push';
/**
 * Request header on /send: "1" when the request carries an envelope the
 * sender's app has tried to send before (its answer got lost, or the app was
 * closed meanwhile). Only then does the inbox look whether it already holds a
 * copy. Without it a second copy can be stored: the receiving app drops it.
 */
export const RETRY_HEADER = 'Cha7-Retry';
/**
 * A voice call's offer: the callee's devices that aren't open get a push with
 * a payload (RING_PAYLOAD, encrypted for the device, RFC 8291) and show
 * "Incoming call". Only for a single envelope from an accepted contact (or,
 * for a group call, a member of a group the owner is in), and at most
 * RINGS_PER_MINUTE from one sender.
 */
export const PUSH_RING = 'call';
/** All a ring push says. No caller, no key: the app learns the rest from the envelope once it is open. */
export const RING_PAYLOAD = '{"t":"call"}';
export const RINGS_PER_MINUTE = 4;
/** Minimum gap between two pushes to the same device. */
export const PUSH_MIN_GAP_MS = 15_000;
/** Push services a device may register (anything else is refused). */
export const PUSH_HOSTS = [
  /^fcm\.googleapis\.com$/,
  /^updates\.push\.services\.mozilla\.com$/,
  /^[a-z0-9.-]+\.push\.services\.mozilla\.com$/,
  /^web\.push\.apple\.com$/,
  /^[a-z0-9.-]+\.push\.apple\.com$/,
  /^[a-z0-9.-]+\.notify\.windows\.com$/,
];
/** Devices not seen for this long are forgotten (they stop holding messages). */
export const DEVICE_STALE_MS = 30 * 24 * 60 * 60 * 1000;

export interface DeviceInfo {
  id: string;
  added: number;
  seen: number;
  push: boolean;
  /** Connected right now. `seen` is only written on connect, so a device with an open socket can have an old one. */
  on: boolean;
}

// ---------- An idle device: ask the owner to forget it ----------

/** A device of mine that hasn't connected for this long (and isn't connected now) is asked about. */
export const IDLE_ASK_MS = 3 * 24 * 60 * 60 * 1000;
/** "Not now" hides the question about that device for this long (kept on the device that was asked). */
export const IDLE_SNOOZE_MS = 3 * 24 * 60 * 60 * 1000;
/** The server forgets the device by itself within this time: no question. */
export const IDLE_FORGET_SOON_MS = 24 * 60 * 60 * 1000;

/** Device id -> until when (ms) the question about it is hidden. */
export type IdleSnooze = Record<string, number>;

/**
 * Which of my devices to ask about ("forget it?"), or null: the one away
 * longest among those that are not this device, not connected now, not seen
 * for IDLE_ASK_MS or more, not put off with "Not now", and not about to be
 * forgotten by the server anyway (`forgetDays`: the admin's "Forget a device
 * not seen for"; 0 or unknown: that rule is left out).
 * `days`: whole days since it last connected.
 */
export function idleDevice(
  devices: readonly DeviceInfo[],
  self: string,
  now: number,
  snooze: IdleSnooze = {},
  forgetDays = 0,
): { id: string; seen: number; days: number } | null {
  let pick: DeviceInfo | null = null;
  for (const d of devices) {
    if (d.id === self || d.on) continue;
    if (!Number.isFinite(d.seen) || d.seen <= 0 || now - d.seen < IDLE_ASK_MS) continue;
    const until = Object.hasOwn(snooze, d.id) ? snooze[d.id] : 0;
    if (typeof until === 'number' && until > now) continue;
    if (forgetDays > 0 && d.seen + forgetDays * 24 * 60 * 60 * 1000 - now <= IDLE_FORGET_SOON_MS) continue;
    if (!pick || d.seen < pick.seen) pick = d;
  }
  return pick && { id: pick.id, seen: pick.seen, days: Math.floor((now - pick.seen) / (24 * 60 * 60 * 1000)) };
}

/** "Not now" for `id`: the new record, without devices that are gone and waits that are over. */
export function idleSnoozed(snooze: IdleSnooze, devices: readonly DeviceInfo[], id: string, now: number): IdleSnooze {
  const out: IdleSnooze = {};
  for (const d of devices) {
    const until = Object.hasOwn(snooze, d.id) ? snooze[d.id] : 0;
    if (typeof until === 'number' && until > now) out[d.id] = until;
  }
  out[id] = now + IDLE_SNOOZE_MS;
  return out;
}

// ---------- Device names ----------
//
// Each device names itself from its platform ("Chrome on Windows", see
// devicename.ts), and I can give any of my devices a name of my own. Names
// never reach the server in clear: they travel as a `sync` item
// (payload.ts, op 'devname') between my devices and are kept on each
// device, in backups and in a device link.

/** Longest device name, in characters. */
export const MAX_DEVICE_NAME_CHARS = 40;
/** Names kept at most (far more than an account has devices): the oldest go first. */
export const MAX_DEVICE_NAMES = 32;
/** A name for a device the server doesn't list (yet, or any more) is kept this long. */
export const DEVICE_NAME_KEEP_MS = 24 * 60 * 60 * 1000;
/** Where the names are kept on a device (kv), and under which key a backup and a device link carry them. */
export const DEVICE_NAMES_KEY = 'deviceNames';

/**
 * What a device knows about the name of one of my devices. `auto`: the name
 * that device gave itself; `name`: the one I typed ('' once I took it away
 * again). Each has the time it was set (`autoAt`, `at`): the newest wins.
 */
export interface DeviceNameEntry {
  auto?: string;
  autoAt?: number;
  name?: string;
  at?: number;
}
/** Device id -> its names. */
export type DeviceNames = Record<string, DeviceNameEntry>;

/** One change of a name: what a `sync` item of op 'devname' says. */
export interface DeviceNameChange {
  dev: string;
  name: string;
  /** true: the name the device gave itself; false: one I typed. */
  auto: boolean;
  at: number;
}

/** A device name is untrusted: no control or format characters, one line, at most MAX_DEVICE_NAME_CHARS. */
export function cleanDeviceName(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const s = raw
    .normalize('NFC')
    .replace(/[\t\n\v\f\r\p{Zl}\p{Zp}]+/gu, ' ') // a line break or a tab is a space, not a joint
    .replace(/[\p{Cc}\p{Cf}]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  return [...s].slice(0, MAX_DEVICE_NAME_CHARS).join('').trim();
}

const stamp = (x: unknown): number => (typeof x === 'number' && Number.isSafeInteger(x) && x > 0 ? x : 0);
/** When an entry was last touched. */
const touched = (e: DeviceNameEntry): number => Math.max(e.at ?? 0, e.autoAt ?? 0);

/** Only well-formed names (from the device's storage, a backup or a device link), cleaned and capped. */
export function cleanDeviceNames(x: unknown): DeviceNames {
  const out: DeviceNames = {};
  if (typeof x !== 'object' || x === null || Array.isArray(x)) return out;
  const rows: [string, DeviceNameEntry][] = [];
  for (const [id, v] of Object.entries(x as Record<string, unknown>).slice(0, 1000)) {
    if (!DEVICE_RE.test(id) || typeof v !== 'object' || v === null) continue;
    const r = v as Record<string, unknown>;
    const e: DeviceNameEntry = {};
    const auto = cleanDeviceName(r.auto);
    if (auto && stamp(r.autoAt)) {
      e.auto = auto;
      e.autoAt = stamp(r.autoAt);
    }
    // A name I took away again stays as '' with its time: an older name must not come back.
    if (typeof r.name === 'string' && stamp(r.at)) {
      e.name = cleanDeviceName(r.name);
      e.at = stamp(r.at);
    }
    if (e.autoAt || e.at) rows.push([id, e]);
  }
  rows.sort((a, b) => touched(b[1]) - touched(a[1]));
  for (const [id, e] of rows.slice(0, MAX_DEVICE_NAMES)) out[id] = e;
  return out;
}

/**
 * Takes one change. The newest wins, by its time (never one in this device's
 * future: a clock that runs ahead can't pin a name for good); of two with the
 * same time, the name that sorts later, so every device ends with the same.
 * A name for a device this one doesn't know (yet) is kept: its entry in the
 * device list may come later. Returns the new record, or null if nothing changed.
 */
export function applyDeviceName(names: DeviceNames, c: DeviceNameChange, now: number): DeviceNames | null {
  if (!DEVICE_RE.test(c.dev) || !stamp(c.at)) return null;
  const name = cleanDeviceName(c.name);
  if (c.auto && !name) return null; // a device always has a name for itself
  const at = Math.min(c.at, now);
  const had: DeviceNameEntry = Object.hasOwn(names, c.dev) ? names[c.dev] : {};
  const [oldName, oldAt] = c.auto ? [had.auto, had.autoAt ?? 0] : [had.name, had.at ?? 0];
  if (at < oldAt || (at === oldAt && name <= (oldName ?? ''))) return null;
  const next: DeviceNames = { ...names, [c.dev]: c.auto ? { ...had, auto: name, autoAt: at } : { ...had, name, at } };
  const ids = Object.keys(next);
  if (ids.length <= MAX_DEVICE_NAMES) return next;
  // Too many: the ones untouched longest go (never the one just set).
  ids.sort((a, b) => touched(next[b]) - touched(next[a]));
  const out: DeviceNames = { [c.dev]: next[c.dev] };
  for (const id of ids) if (Object.keys(out).length < MAX_DEVICE_NAMES) out[id] = next[id];
  return out;
}

/**
 * The names without those of devices that are gone: not in the server's
 * list (`ids`) and not touched for DEVICE_NAME_KEEP_MS (a name can arrive
 * before the list names its device). Returns null if nothing goes.
 */
export function pruneDeviceNames(names: DeviceNames, ids: readonly string[], now: number): DeviceNames | null {
  const out: DeviceNames = {};
  let cut = false;
  for (const [id, e] of Object.entries(names)) {
    if (ids.includes(id) || now - touched(e) < DEVICE_NAME_KEEP_MS) out[id] = e;
    else cut = true;
  }
  return cut ? out : null;
}

/**
 * The name the app shows for a device of mine, everywhere (Settings ›
 * Devices, the idle question, "Forget …?"): the name I gave it, else the
 * name it gave itself, else "Device " and the first 4 characters of its id.
 */
export function deviceLabel(id: string, names: DeviceNames = {}): string {
  const e = Object.hasOwn(names, id) ? names[id] : undefined;
  return cleanDeviceName(e?.name) || cleanDeviceName(e?.auto) || `Device ${id.slice(0, 4)}`;
}

/**
 * What a device remembers about telling my other devices its own name: the
 * name it told, and whom. It tells again only when the name changed or a
 * device is listed that wasn't told.
 */
export interface DeviceNameTold {
  name: string;
  ids: string[];
}
// (v2: every device tells its name once more after this changed: the first
// announcements reached devices still on an app that couldn't read them.)
export const DEVICE_NAME_TOLD_KEY = 'deviceNameTold2';

/**
 * My other devices whose own name is new here (or changed) in `next`. One
 * that tells its name for the first time may have missed mine (it was on an
 * older app, say): it gets mine again. That one learns nothing new from it,
 * so the answer goes once, never back and forth.
 */
export function newDeviceNames(prev: DeviceNames, next: DeviceNames, self: string): string[] {
  return Object.keys(next).filter((id) => id !== self && !!next[id].auto && (!Object.hasOwn(prev, id) || prev[id].auto !== next[id].auto));
}

/** The record of whom I told, without `ids`: they are told again. */
export function untold(told: unknown, ids: readonly string[]): DeviceNameTold | null {
  const t = told as DeviceNameTold | null | undefined;
  if (typeof t !== 'object' || t === null || typeof t.name !== 'string' || !Array.isArray(t.ids)) return null;
  return { name: t.name, ids: t.ids.filter((id) => !ids.includes(id)) };
}

/** Must this device tell its own name (`auto`) now? `others`: my other devices, by the server's list. */
export function mustTellDeviceName(told: unknown, auto: string, others: readonly string[]): boolean {
  if (!auto || others.length === 0) return false;
  const t = told as DeviceNameTold | null | undefined;
  if (typeof t !== 'object' || t === null || t.name !== auto || !Array.isArray(t.ids)) return true;
  return others.some((id) => !t.ids.includes(id));
}

// ---------- Forget device: the proof ----------

/**
 * "Forget device" wipes the forgotten device, so that device must not take the
 * server's word for it. The device that forgets another signs this statement
 * with the account key; the inbox keeps it and hands it to the forgotten
 * device, which wipes only if the signature is by its own account key and
 * names its own device id.
 */
export const CTX_UNLINK = 'cha7-unlink-v1';

/** The signed statement: device `id` of this account is forgotten (signed at `ts`). */
export interface UnlinkProof {
  id: string;
  ts: number;
  sig: string;
}

export function unlinkSigningBytes(inbox: string, device: string, ts: number): Uint8Array {
  return canonical(CTX_UNLINK, [inbox, device, String(ts)]);
}

/** Strict shape check. Returns a clean copy or null. */
export function parseUnlinkProof(x: unknown): UnlinkProof | null {
  if (typeof x !== 'object' || x === null) return null;
  const { id, ts, sig } = x as Record<string, unknown>;
  if (typeof id !== 'string' || !DEVICE_RE.test(id)) return null;
  if (typeof ts !== 'number' || !Number.isSafeInteger(ts) || ts <= 0) return null;
  if (typeof sig !== 'string' || !SIG_RE.test(sig)) return null;
  return { id, ts, sig };
}

/**
 * Does `x` prove that the account `inbox` forgot the device `device`? The
 * statement stays true for good (a forgotten device never comes back under
 * its id), so it has no expiry: only one stamped in the future is refused.
 * `verify`: an Ed25519 check (the app's or the server's).
 */
export function unlinkProofOk(
  x: unknown,
  inbox: string,
  device: string,
  now: number,
  verify: (pub: string, sig: string, data: Uint8Array) => boolean,
): boolean {
  const p = parseUnlinkProof(x);
  if (!p || p.id !== device || p.ts > now + AUTH_SKEW_MS) return false;
  return verify(inbox, p.sig, unlinkSigningBytes(inbox, device, p.ts));
}

// ---------- Link drop ----------

export const CTX_LINK_PUT = 'cha7-linkput-v1';
export const CTX_LINK_AEAD = 'cha7-link-v1';
export const LINK_PART_BYTES = 1024 * 1024;
export const MAX_LINK_PARTS = 8;
export const LINK_TTL_MS = 10 * 60 * 1000;
/** Link id: 16 random bytes; key: 32 bytes. Both base64url. */
export const LINK_ID_RE = /^[A-Za-z0-9_-]{22}$/;
export const LINK_KEY_RE = /^[A-Za-z0-9_-]{43}$/;

export function linkPutSigningBytes(id: string, part: number, total: number, ts: number, bodyHash: string): Uint8Array {
  return canonical(CTX_LINK_PUT, [id, String(part), String(total), String(ts), bodyHash]);
}

/**
 * A link drop can be downloaded once. A second start (part 0 again) deletes
 * it: a link someone else copied is useless once the real device has it, and
 * if a thief is first, the real device sees "already used". Only part 0 is
 * one-shot: the app keeps every part it got on the device (IndexedDB), so a
 * mistyped code needs no second download and a broken download goes on from
 * the part it stopped at.
 */
export const LINK_MAX_READS = 1;
/** After the first part is read, the other parts stay this long, plus LINK_PART_GRACE_MS for each part. */
export const LINK_READ_GRACE_MS = 2 * 60 * 1000;
/** Extra time per part (1 MB each): a slow connection still gets an 8-part drop. */
export const LINK_PART_GRACE_MS = 60 * 1000;
/**
 * How long the parts of a drop stay once part 0 was read: 2 min + 1 min per
 * part (3 min for one part, 10 min for eight). The server never lets this
 * extend the drop's original expiry (it takes the earlier of the two).
 */
export function linkReadGraceMs(total: number): number {
  const n = Number.isFinite(total) ? Math.min(MAX_LINK_PARTS, Math.max(1, Math.floor(total))) : 1;
  return LINK_READ_GRACE_MS + n * LINK_PART_GRACE_MS;
}

/**
 * The 8-character code shown next to the QR (never inside it). The bundle
 * key needs both, so a QR that leaks (e.g. a scanner sending it to a search
 * engine) is useless alone. Crockford base32: no I, L, O, U.
 */
export const LINK_CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export function normalizeLinkCode(raw: string): string {
  return raw
    .toUpperCase()
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1')
    .replace(/[^0-9A-Z]/g, '')
    .replace(/U/g, 'V');
}

export function linkAD(id: string): Uint8Array {
  return canonical(CTX_LINK_AEAD, [id]);
}
