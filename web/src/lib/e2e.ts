// End-to-end message encryption. Pure functions: no storage, no network.
//
// Forward secrecy, light version. Every account has a chain of rotating
// X25519 keys, one per epoch (a UTC day, see shared/src/rkey.ts):
//
//   chain key of epoch e+1 = HKDF(chain key of epoch e)        one way only
//   rotating secret of e   = HKDF(chain key of epoch e)
//
// A device keeps the chain key of the oldest epoch it still needs and works
// out the later ones; moving the chain on deletes the old epochs for good.
// The chain starts from 32 random bytes, never from the account key, so no
// rotating key can be worked out from the account key. Holding the account
// key still gets the chain as it is now: whoever has it can connect as a new
// device of the account and is handed the chain by another device (keys.ts).
//
// One message: the sender makes a one-time X25519 key and derives
//
//   key, nonce = HKDF-SHA256( X25519(one-time, recipient's rotating key of epoch k)
//                             || X25519(sender's account key, recipient's account key),
//                             info = from, to, k, one-time public key, rotating public key )
//
// Cipher: XChaCha20-Poly1305, associated data = the envelope header. The
// one-time secret is dropped after sealing, so the sender can't open its own
// message later, and the recipient can't once the chain has moved past epoch
// k: a stolen account key (or a whole stolen device) opens nothing sealed
// before the window. The account-key part ties the key to both identities:
// a rotating key alone neither opens nor makes a message. Who sent it is
// proved by the Ed25519 signature on the envelope, as before.
//
// Not provided: a fresh key agreed per message with the other side (Double
// Ratchet) and recovery after a theft: the chain is the same on all devices
// of an account and runs forward from whatever a thief got.

import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import {
  CTX_KDF,
  PAYLOAD_TYPES,
  aeadAD,
  canonical,
  concat,
  decodePayload,
  encodePayload,
  epochOf,
  fromB64url,
  fromUtf8,
  randomBytes,
  rkeySigningBytes,
  toB64url,
  utf8,
  type Envelope,
  type EnvelopeHeader,
  type Payload,
  type Rkey,
  type UnsignedEnvelope,
} from '@cha7/shared';

// ---------- The chain of rotating keys ----------

/** The chain key `ck` of epoch `e`: everything from epoch `e` on follows from it, nothing before. */
export interface Chain {
  e: number;
  ck: Uint8Array;
}

const CHAIN_STEP = utf8('cha7-fs-chain-v1');
const CHAIN_KEY = utf8('cha7-fs-key-v1');
/** A chain is never walked further than this in one go (27 years of days): a bogus epoch can't freeze the app. */
const MAX_STEPS = 10_000;

/** A new chain, starting now, from random bytes. */
export const newChain = (now: number): Chain => ({ e: epochOf(now), ck: randomBytes(32) });

/** The chain moved on to epoch `e` (unchanged if it is there already or past it). null: too far ahead. */
export function chainAt(c: Chain, e: number): Chain | null {
  if (e <= c.e) return c;
  if (e - c.e > MAX_STEPS) return null;
  let ck = c.ck;
  for (let i = c.e; i < e; i++) ck = hkdf(sha256, ck, undefined, CHAIN_STEP, 32);
  return { e, ck };
}

/** The X25519 secret of epoch `e`, or null if the chain is already past it (deleted) or `e` is absurd. */
export function rotatingSecret(c: Chain, e: number): Uint8Array | null {
  if (!Number.isSafeInteger(e) || e < c.e) return null;
  const at = chainAt(c, e);
  return at ? hkdf(sha256, at.ck, undefined, CHAIN_KEY, 32) : null;
}

/** The X25519 public key of epoch `e` (base64url), or null as above. */
export function rotatingPub(c: Chain, e: number): string | null {
  const s = rotatingSecret(c, e);
  return s ? toB64url(x25519.getPublicKey(s)) : null;
}

/** The record to publish for epoch `e`: the public key, signed by the account key. */
export function signRkey(seed: Uint8Array, pub: string, c: Chain, e: number): Rkey | null {
  const x = rotatingPub(c, e);
  return x ? { e, x, sig: toB64url(ed25519.sign(rkeySigningBytes(pub, e, x), seed)) } : null;
}

/** Is this record signed by `pub`? (Whether it is still usable is rkeyUsable's question.) */
export function verifyRkey(pub: string, r: Rkey): boolean {
  const p = fromB64url(pub);
  const s = fromB64url(r.sig);
  if (!p || p.length !== 32 || !s || s.length !== 64) return false;
  try {
    // Strict RFC 8032, like identity.ts `verify` and the server.
    return ed25519.verify(s, rkeySigningBytes(pub, r.e, r.x), p, { zip215: false });
  } catch {
    return false;
  }
}

/** A one-time X25519 key pair (also used for a key handoff between my devices). */
export function oneTimeKey(): { secret: Uint8Array; pub: string } {
  const secret = x25519.utils.randomSecretKey();
  return { secret, pub: toB64url(x25519.getPublicKey(secret)) };
}

export const xPub = (secret: Uint8Array): string => toB64url(x25519.getPublicKey(secret));

// ---------- One message ----------

function dh(secret: Uint8Array, pubB64: string): Uint8Array {
  const pub = fromB64url(pubB64);
  if (!pub || pub.length !== 32) throw new Error('bad key');
  const shared = x25519.getSharedSecret(secret, pub); // throws on low-order points
  if (shared.every((b) => b === 0)) throw new Error('bad shared secret');
  return shared;
}

/** Per account key (the seed object itself, so a result is never handed to another key): peer -> shared secret. */
const pairCache = new WeakMap<Uint8Array, Map<string, Uint8Array>>();

/** X25519 of the two account keys (the same both ways). Costs a scalar multiplication, so kept per pair. */
function accountSecret(mySeed: Uint8Array, peerPub: string): Uint8Array {
  let mine = pairCache.get(mySeed);
  if (!mine) pairCache.set(mySeed, (mine = new Map()));
  const hit = mine.get(peerPub);
  if (hit) return hit;
  const peerEd = fromB64url(peerPub);
  if (!peerEd || peerEd.length !== 32) throw new Error('bad peer key');
  const s = dh(ed25519.utils.toMontgomerySecret(mySeed), toB64url(ed25519.utils.toMontgomery(peerEd)));
  if (mine.size > 2000) mine.clear();
  mine.set(peerPub, s);
  return s;
}

/** Key (32 bytes) and nonce (24) of one envelope. `rotating`: the recipient's public key it is sealed to. */
function messageKey(oneTime: Uint8Array, account: Uint8Array, h: EnvelopeHeader, rotating: string): { key: Uint8Array; nonce: Uint8Array } {
  const out = hkdf(sha256, concat([oneTime, account]), undefined, canonical(CTX_KDF, [h.from, h.to, String(h.k), h.ek, rotating]), 56);
  return { key: out.subarray(0, 32), nonce: out.subarray(32) };
}

/**
 * Encrypts a payload for `h.to`. `rotating` is the recipient's X25519 public
 * key of epoch `h.k` (verified by the caller). Returns the envelope without
 * its signature.
 */
export function seal(mySeed: Uint8Array, h: Omit<EnvelopeHeader, 'ek'>, rotating: string, payload: Payload): UnsignedEnvelope {
  return sealBytes(mySeed, h, rotating, encodePayload(payload));
}

/** `seal` for bytes that are already encoded (tests seal payloads this app doesn't know). */
export function sealBytes(mySeed: Uint8Array, h: Omit<EnvelopeHeader, 'ek'>, rotating: string, plain: Uint8Array): UnsignedEnvelope {
  const once = oneTimeKey();
  const head: EnvelopeHeader = { v: h.v, id: h.id, from: h.from, to: h.to, ts: h.ts, k: h.k, ek: once.pub, re: h.re, rk: h.rk };
  const { key, nonce } = messageKey(dh(once.secret, rotating), accountSecret(mySeed, h.to), head, rotating);
  once.secret.fill(0); // nobody, the sender included, can derive this key again
  return { ...head, ct: toB64url(xchacha20poly1305(key, nonce, aeadAD(head)).encrypt(plain)) };
}

/** My X25519 secret for the key an envelope names (`k`), or null if I don't have it (any more). */
export type SecretFor = (k: number) => Uint8Array | null;

/**
 * Decrypts an envelope addressed to me. Tells "could not decrypt" (garbage,
 * or sealed to a key that is gone: drop it) apart from "decrypted fine, but a
 * payload type this app doesn't know" (sent by a newer app: keep it on the
 * server until this app is updated).
 */
export function openDetailed(mySeed: Uint8Array, myPub: string, env: Envelope, secretFor: SecretFor): { payload: Payload | null; unknown: boolean } {
  const none = { payload: null, unknown: false };
  if (env.to !== myPub) return none;
  const ct = fromB64url(env.ct);
  const secret = secretFor(env.k);
  if (!secret || !ct || ct.length < 17) return none;
  let plain: Uint8Array;
  try {
    const { key, nonce } = messageKey(dh(secret, env.ek), accountSecret(mySeed, env.from), env, xPub(secret));
    plain = xchacha20poly1305(key, nonce, aeadAD(env)).decrypt(ct);
  } catch {
    return none;
  }
  const payload = decodePayload(plain);
  if (payload) return { payload, unknown: false };
  // Only a type this app has never heard of waits for an update; a broken
  // payload of a known type is junk and gets dropped.
  let t: unknown;
  try {
    t = (JSON.parse(fromUtf8(plain)) as { t?: unknown }).t;
  } catch {
    return none;
  }
  return { payload: null, unknown: typeof t === 'string' && t.length <= 32 && !PAYLOAD_TYPES.includes(t) };
}

/** Decrypts an envelope addressed to me. Returns null if anything is off. */
export function open(mySeed: Uint8Array, myPub: string, env: Envelope, secretFor: SecretFor): Payload | null {
  return openDetailed(mySeed, myPub, env, secretFor).payload;
}
