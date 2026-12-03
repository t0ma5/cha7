// Rotating keys (forward secrecy, light version). Pure: no crypto library.
//
// Time is cut into epochs of ROTATE_MS (UTC days). Every account has one
// X25519 key and one ML-KEM-768 key per epoch (the second is the one a quantum
// computer can't break), taken from a one-way chain that all its devices hold
// (web/src/lib/e2e.ts): no device has to hand a new key to the others, and the
// keys of the coming weeks can be signed and published ahead, so an account
// that is offline still rotates. A message is sealed to the recipient's key of
// some epoch `k`; once the chain has moved past an epoch its private key is
// gone for good.
//
// What bounds the forward-secrecy window is not the rotation alone:
//   ROTATE_MS      a key is the current one for this long
// + RKEY_GRACE_MS  senders may go on using a key they hold this long after
// + retention      a message sealed to it can wait on the server (<= 30 days)
// + RKEY_MARGIN_MS clocks, a late cleanup alarm
// With 30 days of retention that is 40 days; with 7 days, 17.

import { canonical } from './protocol.ts';

/** A key is the current one for a day. */
export const ROTATE_MS = 24 * 60 * 60 * 1000;
/**
 * How long after its day a key may still be used by a sender who holds it.
 * Longer = fewer key lookups for contacts who write once a week, and a few
 * more days before the private key can be deleted.
 */
export const RKEY_GRACE_MS = 7 * ROTATE_MS;
/** Extra time a private key is kept past the last moment a message for it can exist. */
export const RKEY_MARGIN_MS = 2 * ROTATE_MS;
/** Epochs published ahead, so an account that stays offline can still be written to (and still rotates). */
export const RKEY_AHEAD = 35;
/** Published again once fewer than RKEY_AHEAD - RKEY_TOPUP epochs are left: one small write a week, not one a day. */
export const RKEY_TOPUP = 7;
/** Records one `rkeys` frame may carry, and an inbox stores. */
export const MAX_RKEYS = 64;
/** Envelope field `k` for a key handoff between my own devices: sealed to a one-time key, not to an epoch. */
export const HANDOFF_EPOCH = 0;

/** v2: the signature covers the ML-KEM key too. */
export const CTX_RKEY = 'cha7-rkey-v2';
export const CTX_RKEY_GET = 'cha7-rkey-get-v1';
/** X25519 public key, 32 bytes as base64url (43 chars). */
export const XKEY_RE = /^[A-Za-z0-9_-]{43}$/;
/** ML-KEM-768 public key, 1184 bytes as base64url (1579 chars). */
export const MKEY_RE = /^[A-Za-z0-9_-]{1579}$/;
/** ML-KEM-768 ciphertext, 1088 bytes as base64url (1451 chars). */
export const MCT_RE = /^[A-Za-z0-9_-]{1451}$/;

/** A published rotating key: the account's X25519 key `x` and ML-KEM-768 key `m` of epoch `e`, both signed by its identity key. */
export interface Rkey {
  e: number;
  x: string;
  m: string;
  sig: string;
}

/** What an inbox tells its owner about the published keys: one record, and the last epoch it holds. */
export type RkeyState = Rkey & { to: number };

export const epochOf = (ms: number): number => Math.floor(ms / ROTATE_MS);

/**
 * The expiry of a rotating key. It is fixed by the epoch, and the epoch is
 * inside the signature, so nobody (the server included) can stretch it.
 */
export const rkeyExpiry = (e: number): number => (e + 1) * ROTATE_MS + RKEY_GRACE_MS;

/** May a message be sealed to the key of epoch `e` now? Not expired, and not from the future (one epoch of clock slack). */
export const rkeyUsable = (e: number, now: number): boolean =>
  Number.isSafeInteger(e) && e > HANDOFF_EPOCH && e <= epochOf(now) + 1 && now < rkeyExpiry(e);

/**
 * The oldest epoch whose private key must still be kept: every older one is
 * past its expiry + the server's retention + the margin, so no message
 * sealed to it can still arrive.
 */
export function oldestNeeded(now: number, keepMs: number): number {
  return Math.max(1, Math.floor((now - RKEY_GRACE_MS - keepMs - RKEY_MARGIN_MS) / ROTATE_MS));
}

/** Both keys are under one signature: neither can be swapped for another. */
export function rkeySigningBytes(pub: string, e: number, x: string, m: string): Uint8Array {
  return canonical(CTX_RKEY, [pub, String(e), x, m]);
}

/** A member asks `inbox` for its current rotating key. */
export function rkeyGetSigningBytes(inbox: string, from: string, ts: number): Uint8Array {
  return canonical(CTX_RKEY_GET, [inbox, from, String(ts)]);
}

/** Strict shape check (the signature is checked by whoever uses the key). */
export function parseRkey(v: unknown): Rkey | null {
  if (typeof v !== 'object' || v === null) return null;
  const { e, x, m, sig } = v as Record<string, unknown>;
  if (typeof e !== 'number' || !Number.isSafeInteger(e) || e <= HANDOFF_EPOCH) return null;
  if (typeof x !== 'string' || !XKEY_RE.test(x)) return null;
  if (typeof m !== 'string' || !MKEY_RE.test(m)) return null;
  if (typeof sig !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(sig)) return null;
  return { e, x, m, sig };
}

/**
 * A record without an ML-KEM key: published by an app from before hybrid
 * sealing. Nothing is ever sealed to it; the sender is told that the other
 * side has to update.
 */
export function rkeyWithoutPq(v: unknown): boolean {
  if (typeof v !== 'object' || v === null) return false;
  const { x, m } = v as Record<string, unknown>;
  return typeof x === 'string' && XKEY_RE.test(x) && m === undefined;
}

export function parseRkeyState(v: unknown): RkeyState | null {
  const r = parseRkey(v);
  const to = (v as { to?: unknown } | null)?.to;
  return r && typeof to === 'number' && Number.isSafeInteger(to) && to >= r.e ? { ...r, to } : null;
}

/**
 * The record a sender should get now: the key of the current epoch, or the
 * newest older one that is still usable. null: nothing usable is published.
 */
export function currentRkey(list: Rkey[], now: number): Rkey | null {
  const cur = epochOf(now);
  let best: Rkey | null = null;
  for (const r of list) if (r.e <= cur && rkeyUsable(r.e, now) && (!best || r.e > best.e)) best = r;
  return best;
}
