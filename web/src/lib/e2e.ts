// End-to-end message encryption. Pure functions: no storage, no network.
//
// Forward secrecy, light version. Every account has a chain of rotating
// keys, one X25519 key and one ML-KEM-768 key per epoch (a UTC day, see
// shared/src/rkey.ts):
//
//   chain key of epoch e+1  = HKDF(chain key of epoch e)        one way only
//   X25519 secret of e      = HKDF(chain key of epoch e, "cha7-fs-key-v1")
//   ML-KEM-768 key pair of e = keygen(HKDF(chain key of epoch e, "cha7-fs-mlkem-v1", 64 bytes))
//
// A device keeps the chain key of the oldest epoch it still needs and works
// out the later ones; moving the chain on deletes the old epochs for good,
// both kinds of key at once. The chain starts from 32 random bytes, never
// from the account key, so no rotating key can be worked out from the account
// key. Holding the account key still gets the chain as it is now: whoever has
// it can connect as a new device of the account and is handed the chain by
// another device (keys.ts).
//
// One message is sealed twice over (hybrid): the sender makes a one-time
// X25519 key and an ML-KEM ciphertext `kc` for the recipient's ML-KEM key of
// epoch k, and derives
//
//   key, nonce = HKDF-SHA256( X25519(one-time, recipient's rotating key of epoch k)
//                             || ML-KEM shared secret
//                             || X25519(sender's account key, recipient's account key),
//                             info = from, to, k, one-time public key, rotating X25519 public key,
//                                    kc, rotating ML-KEM public key )
//
// Whoever wants the key has to break both: X25519 holds against today's
// computers, ML-KEM-768 against a quantum computer too, so envelopes recorded
// now can't be opened later with one ("harvest now, decrypt later").
//
// Cipher: XChaCha20-Poly1305, associated data = the envelope header. What is
// sealed is the payload padded to one of a few fixed sizes (padPlain in
// shared/src/protocol.ts), so the server can't tell a receipt from a text by
// its size. The
// one-time secret is dropped after sealing, so the sender can't open its own
// message later, and the recipient can't once the chain has moved past epoch
// k: a stolen account key (or a whole stolen device) opens nothing sealed
// before the window. The account-key part ties the key to both identities:
// a rotating key alone neither opens nor makes a message. Who sent it is
// proved by the Ed25519 signature on the envelope, as before (signatures are
// not post-quantum: forging one needs a quantum computer at that moment, and
// opens nothing that was recorded).
//
// Not provided: a fresh key agreed per message with the other side (Double
// Ratchet) and recovery after a theft: the chain is the same on all devices
// of an account and runs forward from whatever a thief got.

import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js';
import {
  AEAD_TAG_BYTES,
  CTX_KDF,
  PAD_BUCKETS,
  PAYLOAD_TYPES,
  aeadAD,
  canonical,
  concat,
  decodePayload,
  encodePayload,
  epochOf,
  fromB64url,
  fromUtf8,
  padPlain,
  randomBytes,
  rkeySigningBytes,
  toB64url,
  unpadPlain,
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

/** The public half of a pair of rotating keys: X25519 `x` and ML-KEM-768 `m`, base64url. What a message is sealed to. */
export interface PubKeys {
  x: string;
  m: string;
}

/** A pair of rotating keys with its secrets: X25519 (`x`, 32 bytes) and ML-KEM-768 (`m`, 2400 bytes). */
export interface KeyPair {
  x: Uint8Array;
  m: Uint8Array;
  pub: PubKeys;
}

const CHAIN_STEP = utf8('cha7-fs-chain-v1');
const CHAIN_KEY = utf8('cha7-fs-key-v1');
const CHAIN_KEM = utf8('cha7-fs-mlkem-v1');
/** A chain is never walked further than this in one go (27 years of days): a bogus epoch can't freeze the app. */
const MAX_STEPS = 10_000;
const KEM_PUB_BYTES = 1184;
const KEM_CT_BYTES = 1088;
/** Bytes of randomness an ML-KEM key pair is made from. */
export const KEM_SEED_BYTES = 64;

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

/** The X25519 public key of epoch `e` (base64url), or null as above. Enough to tell one chain from another. */
export function rotatingPub(c: Chain, e: number): string | null {
  const s = rotatingSecret(c, e);
  return s ? toB64url(x25519.getPublicKey(s)) : null;
}

/** A pair of keys from an X25519 secret and the seed of an ML-KEM key pair (the seed is left as it is). */
export function keyPair(x: Uint8Array, kemSeed: Uint8Array): KeyPair {
  const kem = ml_kem768.keygen(kemSeed);
  return { x, m: kem.secretKey, pub: { x: toB64url(x25519.getPublicKey(x)), m: toB64url(kem.publicKey) } };
}

/**
 * Both rotating keys of epoch `e`, or null as above. The two secrets come
 * from the chain key under different labels: knowing one (a broken X25519
 * key, say) gives neither the other nor the chain key.
 */
export function rotatingKeys(c: Chain, e: number): KeyPair | null {
  if (!Number.isSafeInteger(e) || e < c.e) return null;
  const at = chainAt(c, e);
  if (!at) return null;
  const seed = hkdf(sha256, at.ck, undefined, CHAIN_KEM, KEM_SEED_BYTES);
  const pair = keyPair(hkdf(sha256, at.ck, undefined, CHAIN_KEY, 32), seed);
  seed.fill(0);
  return pair;
}

/** The record to publish for epoch `e`: both public keys, signed together by the account key. */
export function signRkey(seed: Uint8Array, pub: string, c: Chain, e: number): Rkey | null {
  const k = rotatingKeys(c, e)?.pub;
  return k ? { e, x: k.x, m: k.m, sig: toB64url(ed25519.sign(rkeySigningBytes(pub, e, k.x, k.m), seed)) } : null;
}

/** Is this record signed by `pub`? (Whether it is still usable is rkeyUsable's question.) */
export function verifyRkey(pub: string, r: Rkey): boolean {
  const p = fromB64url(pub);
  const s = fromB64url(r.sig);
  if (!p || p.length !== 32 || !s || s.length !== 64) return false;
  try {
    // Strict RFC 8032, like identity.ts `verify` and the server.
    return ed25519.verify(s, rkeySigningBytes(pub, r.e, r.x, r.m), p, { zip215: false });
  } catch {
    return false;
  }
}

/** A one-time X25519 key pair. */
export function oneTimeKey(): { secret: Uint8Array; pub: string } {
  const secret = x25519.utils.randomSecretKey();
  return { secret, pub: toB64url(x25519.getPublicKey(secret)) };
}

export const xPub = (secret: Uint8Array): string => toB64url(x25519.getPublicKey(secret));

// ---------- One message ----------

/** X25519. */
function dh(secret: Uint8Array, pubB64: string): Uint8Array {
  const pub = fromB64url(pubB64);
  if (!pub || pub.length !== 32) throw new Error('bad key');
  const shared = x25519.getSharedSecret(secret, pub); // throws on low-order points
  if (shared.every((b) => b === 0)) throw new Error('bad shared secret');
  return shared;
}

/** Decoded ML-KEM public keys, by their base64url text: a group send or a backlog decodes each key once. */
const kemPubs = new Map<string, Uint8Array>();

function kemPub(m: string): Uint8Array {
  const hit = kemPubs.get(m);
  if (hit) return hit;
  const pub = fromB64url(m);
  if (!pub || pub.length !== KEM_PUB_BYTES) throw new Error('bad key');
  if (kemPubs.size > 500) kemPubs.clear();
  kemPubs.set(m, pub);
  return pub;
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

/**
 * Key (32 bytes) and nonce (24) of one envelope. `to`: the recipient's public
 * keys it is sealed to. Both public keys and the ML-KEM ciphertext are bound
 * in, so the key belongs to this exchange and no other.
 */
function messageKey(oneTime: Uint8Array, kem: Uint8Array, account: Uint8Array, h: EnvelopeHeader, to: PubKeys): { key: Uint8Array; nonce: Uint8Array } {
  const ikm = concat([oneTime, kem, account]);
  const out = hkdf(sha256, ikm, undefined, canonical(CTX_KDF, [h.from, h.to, String(h.k), h.ek, to.x, h.kc, to.m]), 56);
  ikm.fill(0);
  return { key: out.subarray(0, 32), nonce: out.subarray(32) };
}

/** What a caller gives `seal`: the header without the parts made while sealing. */
export type SealHeader = Omit<EnvelopeHeader, 'ek' | 'kc'>;

/**
 * Encrypts a payload for `h.to`. `to` are the recipient's public keys of
 * epoch `h.k` (verified by the caller). Returns the envelope without its
 * signature.
 */
export function seal(mySeed: Uint8Array, h: SealHeader, to: PubKeys, payload: Payload): UnsignedEnvelope {
  return sealBytes(mySeed, h, to, encodePayload(payload));
}

/** `seal` for bytes that are already encoded (tests seal payloads this app doesn't know). */
export function sealBytes(mySeed: Uint8Array, h: SealHeader, to: PubKeys, plain: Uint8Array): UnsignedEnvelope {
  // Never X25519 alone: a recipient without an ML-KEM key gets nothing.
  if (typeof to.m !== 'string') throw new Error('They need to update cha7.');
  const once = oneTimeKey();
  const kem = ml_kem768.encapsulate(kemPub(to.m)); // checks the key; fresh randomness inside
  const head: EnvelopeHeader = {
    v: h.v, id: h.id, from: h.from, to: h.to, ts: h.ts, k: h.k, ek: once.pub, kc: toB64url(kem.cipherText), re: h.re, rk: h.rk,
    ...(h.rm ? { rm: h.rm } : {}),
  };
  const { key, nonce } = messageKey(dh(once.secret, to.x), kem.sharedSecret, accountSecret(mySeed, h.to), head, to);
  // Nobody, the sender included, can derive this key again.
  once.secret.fill(0);
  kem.sharedSecret.fill(0);
  // Padded to one of a few sizes first, so the envelope's size says little about what is in it.
  return { ...head, ct: toB64url(xchacha20poly1305(key, nonce, aeadAD(head)).encrypt(padPlain(plain))) };
}

/** My keys for the epoch an envelope names (`k`), or null if I don't have them (any more). */
export type SecretFor = (k: number) => KeyPair | null;

/** What opening an envelope gave: the payload, or `unknown` (see openDetailed). */
export interface Opened {
  payload: Payload | null;
  unknown: boolean;
}

/** Decrypted bytes -> payload. */
function readPlain(plain: Uint8Array): Opened {
  const payload = decodePayload(plain);
  if (payload) return { payload, unknown: false };
  // Only a type this app has never heard of waits for an update; a broken
  // payload of a known type is junk and gets dropped.
  let t: unknown;
  try {
    t = (JSON.parse(fromUtf8(plain)) as { t?: unknown }).t;
  } catch {
    return { payload: null, unknown: false };
  }
  return { payload: null, unknown: typeof t === 'string' && t.length <= 32 && !PAYLOAD_TYPES.includes(t) };
}

/**
 * Decrypts an envelope addressed to me. Tells "could not decrypt" (garbage,
 * or sealed to a key that is gone: drop it) apart from "decrypted fine, but a
 * payload type this app doesn't know" (sent by a newer app: keep it on the
 * server until this app is updated).
 */
export function openDetailed(mySeed: Uint8Array, myPub: string, env: Envelope, secretFor: SecretFor): Opened {
  const none = { payload: null, unknown: false };
  if (env.to !== myPub) return none;
  const ct = fromB64url(env.ct);
  const kc = fromB64url(env.kc);
  const mine = secretFor(env.k);
  if (!mine || !ct || !PAD_BUCKETS.includes(ct.length - AEAD_TAG_BYTES) || !kc || kc.length !== KEM_CT_BYTES) return none;
  let padded: Uint8Array;
  try {
    // A changed `kc` still decapsulates, to a secret nobody else has: the cipher below then refuses.
    const kem = ml_kem768.decapsulate(kc, mine.m);
    const { key, nonce } = messageKey(dh(mine.x, env.ek), kem, accountSecret(mySeed, env.from), env, mine.pub);
    kem.fill(0);
    padded = xchacha20poly1305(key, nonce, aeadAD(env)).decrypt(ct);
  } catch {
    return none;
  }
  // The padding is checked only after the cipher accepted the whole frame: nothing to probe.
  const plain = unpadPlain(padded);
  return plain ? readPlain(plain) : none;
}

/** Decrypts an envelope addressed to me. Returns null if anything is off. */
export function open(mySeed: Uint8Array, myPub: string, env: Envelope, secretFor: SecretFor): Payload | null {
  return openDetailed(mySeed, myPub, env, secretFor).payload;
}
