// App lock, the crypto (no browser APIs, so scripts/lock-test.ts can run it).
//
// A random 32-byte database key (DK) encrypts the sensitive parts of what
// this device stores (see db.ts for where). DK itself is kept wrapped, under
// either of two independent keys:
//
//   PIN        P        = scrypt(PIN, salt)                (slow, on the device)
//              proof    = HKDF(P, "cha7-lock-proof")       (sent to my inbox)
//              pinKey   = HKDF(P, "cha7-lock-key")         (never leaves)
//              wrapKey  = HKDF(pinKey || S, "cha7-lock-wrap")
//              where S is 32 random bytes that only my inbox holds: it hands
//              them out for the right proof and counts wrong ones.
//   biometric  wrapKey  = HKDF(PRF output of a passkey, "cha7-lock-bio")
//
// Rows are sealed one by one with XChaCha20-Poly1305 and a random nonce; the
// associated data names the store and the row's key, so a sealed row can't be
// moved to another place.

import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { scryptAsync } from '@noble/hashes/scrypt.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { concat, fromB64url, fromUtf8, randomBytes, toB64url, utf8 } from '@cha7/shared';

/** scrypt for a PIN: about 32 MiB and a fraction of a second on a phone. The server's counter is what stops guessing. */
export const PIN_KDF = { N: 2 ** 15, r: 8, p: 1, dkLen: 32 } as const;
const NONCE = 24;

const info = (s: string) => utf8(s);
const derive = (ikm: Uint8Array, label: string) => hkdf(sha256, ikm, undefined, info(label), 32);

/** The slow hash of a PIN. Everything the PIN gives comes from this. */
export const pinStretch = (pin: string, salt: Uint8Array): Promise<Uint8Array> => scryptAsync(utf8(pin.normalize('NFKC')), salt, PIN_KDF);

/** What the inbox is shown instead of the PIN (base64url, 32 bytes). */
export const pinProof = (p: Uint8Array): string => toB64url(derive(p, 'cha7-lock-proof'));

/** The key DK is wrapped under for the PIN: the PIN's half and the inbox's half `s` together. */
export function pinWrapKey(p: Uint8Array, s: Uint8Array): Uint8Array {
  if (s.length !== 32) throw new Error('Bad server secret.');
  return derive(concat([derive(p, 'cha7-lock-key'), s]), 'cha7-lock-wrap');
}

/** The key DK is wrapped under for a passkey, from its PRF output. */
export function bioWrapKey(prf: Uint8Array): Uint8Array {
  if (prf.length < 32) throw new Error('Bad passkey answer.');
  return derive(prf, 'cha7-lock-bio');
}

/** What the device keeps to recognise the panic PIN without the network (its own salt). */
export const panicLocalHash = (p: Uint8Array): Uint8Array => derive(p, 'cha7-lock-panic-local');

export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}

/**
 * Of the lock records listed to be deleted at the inbox: the ones that may
 * go. A record this device uses (`inUse`: the stored one, and the one this
 * tab unlocked with) never does, however it got on the list.
 */
export function droppable(queued: readonly string[], inUse: readonly (string | null | undefined)[]): string[] {
  return [...new Set(queued)].filter((id) => !inUse.includes(id));
}

// ---------- Sealing ----------

/** nonce || ciphertext. */
export function seal(key: Uint8Array, ad: Uint8Array, plain: Uint8Array): Uint8Array<ArrayBuffer> {
  const nonce = randomBytes(NONCE);
  return concat([nonce, xchacha20poly1305(key, nonce, ad).encrypt(plain)]);
}

/** Throws when the key is wrong or the bytes (or their place) were changed. */
export function unseal(key: Uint8Array, ad: Uint8Array, sealed: Uint8Array): Uint8Array {
  if (sealed.length < NONCE + 16) throw new Error('Sealed data is too short.');
  return xchacha20poly1305(key, sealed.subarray(0, NONCE), ad).decrypt(sealed.subarray(NONCE));
}

export const newDbKey = (): Uint8Array => randomBytes(32);

const wrapAD = (how: 'pin' | 'bio', lockId: string) => utf8(`cha7-lock-dk|${how}|${lockId}`);
export const wrapDbKey = (wrapKey: Uint8Array, how: 'pin' | 'bio', lockId: string, dk: Uint8Array) => seal(wrapKey, wrapAD(how, lockId), dk);
/** Null: not the right key. */
export function unwrapDbKey(wrapKey: Uint8Array, how: 'pin' | 'bio', lockId: string, wrapped: Uint8Array): Uint8Array | null {
  try {
    const dk = unseal(wrapKey, wrapAD(how, lockId), wrapped);
    return dk.length === 32 ? dk : null;
  } catch {
    return null;
  }
}

// ---------- Rows ----------

/** JSON that keeps byte arrays (the account seed, the key chain) as bytes. */
const BYTES = '$u8';
export function packJson(v: unknown): Uint8Array {
  return utf8(
    JSON.stringify(v, function (this: Record<string, unknown>, k, val: unknown) {
      const raw = this[k];
      return raw instanceof Uint8Array ? { [BYTES]: toB64url(raw) } : val;
    }) ?? 'null',
  );
}
export function unpackJson(b: Uint8Array): unknown {
  return JSON.parse(fromUtf8(b), (_k, val: unknown) => {
    if (val && typeof val === 'object') {
      const keys = Object.keys(val);
      if (keys.length === 1 && keys[0] === BYTES) {
        const raw = fromB64url((val as Record<string, string>)[BYTES]);
        if (raw) return raw;
      }
    }
    return val;
  });
}

/** The associated data of a sealed row: its store and its key there. */
export const rowAD = (store: 'kv' | 'contacts' | 'messages' | 'media', key: string) => utf8(`cha7-db|${store}|${key.length}|${key}`);

/**
 * A message row as stored while the lock is on. Plain: what the database
 * orders and pages by (`peer`, `id`, `ts`), two flags its scans filter on
 * (`out`, `status`) so that marking a long chat read doesn't open every row,
 * and, on a disappearing message, when it goes (`exp`: the sweep finds the
 * rows that are due through an index, without opening any other), and, on a
 * row whose file is stored on this device, the message's time once more
 * (`mts`: the old-media clean-up and the storage page find those rows through
 * an index too), and, on a starred message, its time a third time (`star`:
 * the starred list reads those rows through an index, and no other; it tells
 * which rows are starred, nothing of what they say). Everything else is in `x`.
 */
export interface SealedMessage {
  peer: string;
  id: string;
  ts: number;
  out: boolean;
  status: string;
  exp?: number;
  mts?: number;
  star?: number;
  x: Uint8Array;
}
/** A contact or group row while the lock is on: its key (an account key or a group id), the rest in `x`. */
export interface SealedContact {
  pub: string;
  x: Uint8Array;
}
/** A kv value while the lock is on. */
export interface SealedValue {
  $x: Uint8Array;
}

type MessageLike = { peer: string; id: string; ts: number; out: boolean; status: string; exp?: number; mts?: number; star?: number };
type ContactLike = { pub: string };

export const isSealedRow = (r: unknown): r is { x: Uint8Array } => !!r && typeof r === 'object' && (r as { x?: unknown }).x instanceof Uint8Array;
export const isSealedValue = (v: unknown): v is SealedValue =>
  !!v && typeof v === 'object' && (v as { $x?: unknown }).$x instanceof Uint8Array && Object.keys(v).length === 1;

const msgKey = (peer: string, id: string) => `${peer}|${id}`;

export function sealMessage<M extends MessageLike>(dk: Uint8Array, m: M): SealedMessage {
  const { peer, id, ts, out, status, exp, mts, star, ...rest } = m;
  const plain = { ...(exp !== undefined ? { exp } : {}), ...(mts !== undefined ? { mts } : {}), ...(star !== undefined ? { star } : {}) };
  return { peer, id, ts, out, status, ...plain, x: seal(dk, rowAD('messages', msgKey(peer, id)), packJson(rest)) };
}
export function openMessage<M extends MessageLike>(dk: Uint8Array, r: SealedMessage): M {
  const rest = unpackJson(unseal(dk, rowAD('messages', msgKey(r.peer, r.id)), r.x)) as object;
  // The plain fields are the ones in use (they are what the indexes saw).
  const plain = { ...(r.exp !== undefined ? { exp: r.exp } : {}), ...(r.mts !== undefined ? { mts: r.mts } : {}), ...(r.star !== undefined ? { star: r.star } : {}) };
  return { ...rest, peer: r.peer, id: r.id, ts: r.ts, out: r.out, status: r.status, ...plain } as M;
}

export function sealContact<C extends ContactLike>(dk: Uint8Array, c: C): SealedContact {
  const { pub, ...rest } = c;
  return { pub, x: seal(dk, rowAD('contacts', pub), packJson(rest)) };
}
export function openContact<C extends ContactLike>(dk: Uint8Array, r: SealedContact): C {
  return { ...(unpackJson(unseal(dk, rowAD('contacts', r.pub), r.x)) as object), pub: r.pub } as C;
}

export const sealValue = (dk: Uint8Array, key: string, v: unknown): SealedValue => ({ $x: seal(dk, rowAD('kv', key), packJson(v)) });
export const openValue = (dk: Uint8Array, key: string, v: SealedValue): unknown => unpackJson(unseal(dk, rowAD('kv', key), v.$x));

/** A stored file: its type (one short line) and its bytes, sealed together. */
export function sealMedia(dk: Uint8Array, id: string, type: string, bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  let t = utf8(type);
  if (t.length > 255) t = utf8(''); // never a real type: one length byte is enough
  const plain = new Uint8Array(1 + t.length + bytes.length);
  plain[0] = t.length;
  plain.set(t, 1);
  plain.set(bytes, 1 + t.length);
  return seal(dk, rowAD('media', id), plain);
}
export function openMedia(dk: Uint8Array, id: string, sealed: Uint8Array): { type: string; bytes: Uint8Array } {
  const plain = unseal(dk, rowAD('media', id), sealed);
  const n = plain[0];
  return { type: fromUtf8(plain.subarray(1, 1 + n)), bytes: plain.subarray(1 + n) };
}
