// App lock: what the device's inbox keeps for the PIN (see DOCS "App lock").
//
// The key that encrypts a device's local data is wrapped under a key made of
// two halves: one from the PIN (slow hash, on the device) and a random secret
// `S` that only the account's inbox holds. The inbox hands `S` out for the
// right PIN proof, counts wrong tries, and deletes `S` for good after
// LOCK_MAX_TRIES of them. A second proof (the panic PIN) makes it forget the
// device instead.
//
// Each record also has a token that changes with every right PIN (the inbox
// keeps its hash). The device must show the current one to have its PIN
// looked at, so a copy of the device's data made earlier (a stale copy)
// stops working at the owner's next PIN unlock: see lockOpenStep.
//
// Setting, changing and removing a lock record happens while the app is
// unlocked and is signed by the account key. Opening is not signed: the
// account key is itself locked then. Pure functions only, like protocol.ts.

import { fromB64url } from './bytes.ts';
import { canonical } from './protocol.ts';

/**
 * Signature context of a signed lock request. v2: `set` answers with an
 * unlock token the app must keep. An app from before would not keep it, and
 * its PIN would be dead from the first try: so its requests don't verify.
 */
export const CTX_LOCK = 'cha7-lock-v2';
/** Lock id: 16 random bytes, base64url. Per device, random, stored plain on the device. */
export const LOCK_ID_RE = /^[A-Za-z0-9_-]{22}$/;
/** A PIN proof (and the secret `S`): 32 bytes, base64url. */
export const LOCK_PROOF_RE = /^[A-Za-z0-9_-]{43}$/;
/** An unlock token: 32 random bytes, base64url, made by the inbox. */
export const LOCK_TOKEN_RE = LOCK_PROOF_RE;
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
 * - open: asks for `S` with a proof and the device's current token. Not signed.
 *   `tok` null: a record from before tokens, which gets its first one with this unlock.
 * - ack: the device has stored the token an `open` handed it; the one before stops working. Not signed.
 */
export type LockOp = 'set' | 'panic' | 'del' | 'open' | 'ack';

interface Signed {
  ts: number;
  nonce: string;
  sig: string;
}
export type LockRequest =
  | ({ op: 'set'; id: string; proof: string; panic: string | null; from: string | null; device: string } & Signed)
  | ({ op: 'panic'; id: string; panic: string | null } & Signed)
  | ({ op: 'del'; id: string } & Signed)
  | { op: 'open'; id: string; proof: string; tok: string | null }
  | { op: 'ack'; id: string; tok: string };

/**
 * Answers to `open` (always 200, so nothing but the body tells them apart):
 * - ok: the right PIN; the secret `s`, and `next`, the token to show next time.
 * - wrong: a wrong PIN; `left` tries before the secret is deleted (0: it just was).
 * - stale: the token is not this record's current one (an old copy of the device's
 *   data). The PIN was not looked at; the try was counted like a wrong one.
 * - gone: no such record, or its secret was deleted earlier.
 * - wiped: the panic PIN; the record is gone and the device forgotten.
 */
export type LockOpenResponse =
  | { r: 'ok'; s: string; next: string }
  | { r: 'wrong'; left: number }
  | { r: 'stale'; left: number }
  | { r: 'gone' }
  | { r: 'wiped' };

/** Answer to `set`: the inbox's half of the key and the record's first token. */
export interface LockSetResponse {
  s: string;
  tok: string;
}

/** The requests signed by the account key. */
export type SignedLockRequest = Exclude<LockRequest, { op: 'open' | 'ack' }>;

/** What a signed lock request signs: the inbox, the operation and every field of it. */
export function lockSigningBytes(inbox: string, r: SignedLockRequest): Uint8Array {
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
    if (typeof o.proof !== 'string' || !LOCK_PROOF_RE.test(o.proof)) return null;
    const tok = o.tok ?? null;
    if (tok !== null && (typeof tok !== 'string' || !LOCK_TOKEN_RE.test(tok))) return null;
    return { op, id, proof: o.proof, tok };
  }
  if (op === 'ack') return typeof o.tok === 'string' && LOCK_TOKEN_RE.test(o.tok) ? { op, id, tok: o.tok } : null;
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

// ---------- What the inbox does with an unlock try (pure, so it can be tested) ----------

/** Are two base64url values of the same length equal? Compared in constant time. */
export function sameB64(a: string, b: string): boolean {
  const x = fromB64url(a);
  const y = fromB64url(b);
  if (!x || !y || x.length !== y.length) return false;
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
  return d === 0;
}

/**
 * A lock record as the inbox stores it. Everything but `s` is a SHA-256 hash.
 * `tok`: the token the device has confirmed it holds (null: a record from
 * before tokens that has none yet). `next`: one handed out with the last
 * right PIN that the device hasn't confirmed yet.
 */
export type LockRow = {
  s: string | null;
  proof: string;
  panic: string | null;
  tries: number;
  tok: string | null;
  next: string | null;
};

/** What to answer and what to write back. `drop`: delete `s` (the last try was used). */
export type LockOpenStep =
  | { r: 'wiped' }
  | { r: 'gone' }
  | { r: 'ok'; tok: string | null; next: string }
  | { r: 'wrong' | 'stale'; tries: number; drop: boolean; tok: string | null; next: string | null };

/**
 * One unlock try. `proofHash`, `tokHash`: SHA-256 of what the request showed
 * (`tokHash` null: it showed no token). `freshHash`: SHA-256 of a new random
 * token, handed out if the PIN is right.
 *
 * The rule: the PIN is only looked at for a request that shows the record's
 * token, the confirmed one (`tok`) or the one handed out last (`next`).
 * - Right PIN: the count goes to 0 and a fresh token becomes `next`. `tok`
 *   still works until the device confirms the new one (an `ack`, or simply
 *   showing it): a device that crashed between the answer and saving it is
 *   not locked out.
 * - Showing `next` confirms it: it becomes `tok`, and the one before is dead.
 * - Any other token (or none, once the record has one): `stale`. The PIN is
 *   not compared, so the answer says nothing about it, and the count goes up,
 *   never down. A copy of the device's data from before the owner's last
 *   confirmed unlock can therefore neither test PINs nor win new tries.
 * The panic PIN is compared for every request: it only ever deletes.
 */
export function lockOpenStep(row: LockRow, proofHash: string, tokHash: string | null, freshHash: string): LockOpenStep {
  // All are always compared; what matched shows only in what is done.
  const panic = row.panic !== null && sameB64(proofHash, row.panic);
  const pin = sameB64(proofHash, row.proof);
  const viaNext = tokHash !== null && row.next !== null && sameB64(tokHash, row.next);
  const viaTok = row.tok === null ? tokHash === null : tokHash !== null && sameB64(tokHash, row.tok);
  if (panic) return { r: 'wiped' };
  if (row.s === null) return { r: 'gone' };
  const tok = viaNext ? row.next : row.tok;
  if (!viaNext && !viaTok) {
    const tries = row.tries + 1;
    return { r: 'stale', tries, drop: tries >= LOCK_MAX_TRIES, tok: row.tok, next: row.next };
  }
  if (pin) return { r: 'ok', tok, next: freshHash };
  const tries = row.tries + 1;
  return { r: 'wrong', tries, drop: tries >= LOCK_MAX_TRIES, tok, next: viaNext ? null : row.next };
}

/** An `ack`: the device stored the token handed out last. Returns the new `tok`, or null when it isn't that token. */
export function lockAckStep(row: Pick<LockRow, 'next'>, tokHash: string): string | null {
  return row.next !== null && sameB64(tokHash, row.next) ? row.next : null;
}
