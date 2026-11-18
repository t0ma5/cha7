// End-to-end message encryption. Pure functions: no storage, no network.
//
// Pair key: X25519(my secret, their public) — both derived from the Ed25519
// identity keys — then HKDF-SHA256 with both public keys (sorted) and a
// context string. Same key both ways; the associated data (v, id, from, to,
// ts) stops reflection and moving ciphertext between envelopes.
// Cipher: XChaCha20-Poly1305 with the envelope's random 24-byte nonce.
//
// No forward secrecy yet: a stolen identity key decrypts captured traffic.

import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import {
  CTX_KDF,
  aeadAD,
  canonical,
  decodePayload,
  encodePayload,
  fromB64url,
  toB64url,
  type Envelope,
  type Payload,
} from '@cha7/shared';

const keyCache = new Map<string, Uint8Array>();

/** 32-byte message key shared by `mySeed`'s owner and `peerPub`. */
export function pairKey(mySeed: Uint8Array, myPub: string, peerPub: string): Uint8Array {
  const cacheKey = `${myPub}:${peerPub}`;
  const hit = keyCache.get(cacheKey);
  if (hit) return hit;

  const peerEd = fromB64url(peerPub);
  if (!peerEd || peerEd.length !== 32) throw new Error('bad peer key');
  const peerX = ed25519.utils.toMontgomery(peerEd);
  const myX = ed25519.utils.toMontgomerySecret(mySeed);
  const shared = x25519.getSharedSecret(myX, peerX); // throws on low-order points
  if (shared.every((b) => b === 0)) throw new Error('bad shared secret');

  const [a, b] = [myPub, peerPub].sort();
  const key = hkdf(sha256, shared, undefined, canonical(CTX_KDF, [a, b]), 32);
  keyCache.set(cacheKey, key);
  return key;
}

type Header = Pick<Envelope, 'v' | 'id' | 'from' | 'to' | 'ts' | 'nonce'>;

/** Encrypts a payload for `h.to`. Returns base64url ciphertext for `ct`. */
export function seal(mySeed: Uint8Array, h: Header, payload: Payload): string {
  const nonce = fromB64url(h.nonce);
  if (!nonce || nonce.length !== 24) throw new Error('bad nonce');
  const key = pairKey(mySeed, h.from, h.to);
  return toB64url(xchacha20poly1305(key, nonce, aeadAD(h)).encrypt(encodePayload(payload)));
}

/**
 * Like `open`, but tells "could not decrypt" (garbage: drop it) apart from
 * "decrypted fine, but a payload type this app doesn't know" (sent by a newer
 * app: keep it on the server until this app is updated).
 */
export function openDetailed(mySeed: Uint8Array, myPub: string, env: Envelope): { payload: Payload | null; unknown: boolean } {
  if (env.to !== myPub) return { payload: null, unknown: false };
  const nonce = fromB64url(env.nonce);
  const ct = fromB64url(env.ct);
  if (!nonce || nonce.length !== 24 || !ct || ct.length < 17) return { payload: null, unknown: false };
  let plain: Uint8Array;
  try {
    plain = xchacha20poly1305(pairKey(mySeed, myPub, env.from), nonce, aeadAD(env)).decrypt(ct);
  } catch {
    return { payload: null, unknown: false };
  }
  const payload = decodePayload(plain);
  if (payload) return { payload, unknown: false };
  // Only a type this app has never heard of waits for an update; a broken
  // payload of a known type is junk and gets dropped.
  let t: unknown;
  try {
    t = (JSON.parse(new TextDecoder().decode(plain)) as { t?: unknown }).t;
  } catch {
    return { payload: null, unknown: false };
  }
  const known = ['text', 'media', 'edit', 'delete', 'react', 'receipt', 'sync', 'hello', 'p2p'];
  return { payload: null, unknown: typeof t === 'string' && t.length <= 32 && !known.includes(t) };
}

/** Decrypts an envelope addressed to me. Returns null if anything is off. */
export function open(mySeed: Uint8Array, myPub: string, env: Envelope): Payload | null {
  if (env.to !== myPub) return null;
  const nonce = fromB64url(env.nonce);
  const ct = fromB64url(env.ct);
  if (!nonce || nonce.length !== 24 || !ct || ct.length < 17) return null;
  try {
    const key = pairKey(mySeed, myPub, env.from);
    return decodePayload(xchacha20poly1305(key, nonce, aeadAD(env)).decrypt(ct));
  } catch {
    return null;
  }
}
