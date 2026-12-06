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
