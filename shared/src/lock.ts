// App lock: what the device's inbox keeps for the PIN (see DOCS "App lock").
//
// The key that encrypts a device's local data is wrapped under a key made of
// two halves: one from the PIN (slow hash, on the device) and a random secret
// `S` that only the account's inbox holds. The inbox hands `S` out for the
// right PIN proof, counts wrong tries, and deletes `S` for good after
// LOCK_MAX_TRIES of them. A second proof (the panic PIN) makes it forget the
// device instead.
//
// Setting, changing and removing a lock record happens while the app is
// unlocked and is signed by the account key. Opening is not signed: the
// account key is itself locked then. Pure functions only, like protocol.ts.

import { canonical } from './protocol.ts';

/** Signature context of a signed lock request. */
export const CTX_LOCK = 'cha7-lock-v1';
/** Lock id: 16 random bytes, base64url. Per device, random, stored plain on the device. */
export const LOCK_ID_RE = /^[A-Za-z0-9_-]{22}$/;
/** A PIN proof (and the secret `S`): 32 bytes, base64url. */
export const LOCK_PROOF_RE = /^[A-Za-z0-9_-]{43}$/;
/** Wrong PINs in a row before the inbox deletes its half of the key. */
export const LOCK_MAX_TRIES = 10;
/** Lock records one inbox keeps (one per device, two for a moment while a PIN is changed). */
export const MAX_LOCKS = 16;
/** Unlock tries per minute for one lock record (each record has its own count). */
export const LOCK_OPENS_PER_MINUTE = 12;
/** Largest body of a lock request. */
export const MAX_LOCK_BODY = 1024;
/** Shortest PIN (digits). */
export const MIN_PIN_DIGITS = 6;
export const MAX_PIN_DIGITS = 32;

/**
 * - set: a new record. The inbox makes `S` and answers with it. `from`: the record it
 *   replaces (a changed PIN), whose panic proof is kept; the old one is removed with `del`.
 * - panic: sets or (null) removes the panic proof of a record.
 * - del: removes a record.
 * - open: asks for `S` with a proof. Not signed.
 */
export type LockOp = 'set' | 'panic' | 'del' | 'open';

interface Signed {
  ts: number;
  nonce: string;
  sig: string;
}
export type LockRequest =
  | ({ op: 'set'; id: string; proof: string; panic: string | null; from: string | null; device: string } & Signed)
  | ({ op: 'panic'; id: string; panic: string | null } & Signed)
  | ({ op: 'del'; id: string } & Signed)
  | { op: 'open'; id: string; proof: string };

/**
 * Answers to `open` (always 200, so nothing but the body tells them apart):
 * - s: the right PIN; the secret.
 * - left: a wrong PIN; tries left before the secret is deleted (0: it just was).
 * - gone: no such record, or its secret was deleted earlier.
 * - wiped: the panic PIN; the record is gone and the device forgotten.
 */
export type LockOpenResponse = { r: 'ok'; s: string } | { r: 'wrong'; left: number } | { r: 'gone' } | { r: 'wiped' };

/** What a signed lock request signs: the inbox, the operation and every field of it. */
export function lockSigningBytes(inbox: string, r: Exclude<LockRequest, { op: 'open' }>): Uint8Array {
  const fields =
    r.op === 'set' ? [r.id, r.proof, r.panic ?? '', r.from ?? '', r.device] : r.op === 'panic' ? [r.id, r.panic ?? ''] : [r.id];
  return canonical(CTX_LOCK, [inbox, r.op, ...fields, String(r.ts), r.nonce]);
}

const proofOrNull = (x: unknown): x is string | null => x === null || (typeof x === 'string' && LOCK_PROOF_RE.test(x));

/** Strict shape check of a lock request body. Returns a clean copy or null. */
export function parseLockRequest(x: unknown): LockRequest | null {
  if (typeof x !== 'object' || x === null) return null;
  const o = x as Record<string, unknown>;
  const { op, id } = o;
  if (typeof id !== 'string' || !LOCK_ID_RE.test(id)) return null;
  if (op === 'open') {
    return typeof o.proof === 'string' && LOCK_PROOF_RE.test(o.proof) ? { op, id, proof: o.proof } : null;
  }
  const { ts, nonce, sig } = o;
  if (typeof ts !== 'number' || !Number.isSafeInteger(ts) || ts <= 0) return null;
  if (typeof nonce !== 'string' || !LOCK_ID_RE.test(nonce)) return null;
  if (typeof sig !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(sig)) return null;
  if (op === 'set') {
    if (typeof o.proof !== 'string' || !LOCK_PROOF_RE.test(o.proof) || !proofOrNull(o.panic)) return null;
    if (typeof o.device !== 'string' || !LOCK_ID_RE.test(o.device)) return null;
    if (o.panic === o.proof) return null; // the panic PIN must differ from the PIN
    const from = o.from ?? null;
    if (from !== null && (typeof from !== 'string' || !LOCK_ID_RE.test(from) || from === id)) return null;
    return { op, id, proof: o.proof, panic: o.panic, from, device: o.device, ts, nonce, sig };
  }
  if (op === 'panic') return proofOrNull(o.panic) ? { op, id, panic: o.panic, ts, nonce, sig } : null;
  if (op === 'del') return { op, id, ts, nonce, sig };
  return null;
}
