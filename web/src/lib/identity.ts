// The user's identity: one 32-byte seed. The Ed25519 key (signing, inbox id)
// comes from it; the X25519 key for encryption (Phase 3) is derived from the
// same key with the standard Edwards-to-Montgomery conversion, so contact
// links and backups only ever carry one key.
//
// Stored in IndexedDB as raw bytes (extractable on purpose, so it can be
// backed up). Protected in the browser by the strict CSP and by never
// rendering untrusted HTML.

import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { fromB64url, toB64url } from '@cha7/shared';
import { kvDel, kvGet, kvSet } from './db.ts';

export interface StoredIdentity {
  v: 1;
  seed: Uint8Array;
  name: string;
  /** Membership certificate from the registry. */
  cert: string;
  admin: boolean;
  created: number;
  /** Last time a backup file was saved, or null. */
  backedUpAt: number | null;
}

export interface Identity extends StoredIdentity {
  /** Ed25519 public key, base64url. Also the inbox id. */
  pub: string;
  sign(data: Uint8Array): string;
  /** X25519 secret for Phase 3 encryption. */
  xSecret(): Uint8Array;
}

const KEY = 'identity';
const PENDING = 'pendingSeed';

export function newSeed(): Uint8Array {
  return ed25519.utils.randomSecretKey();
}

export function pubFromSeed(seed: Uint8Array): string {
  return toB64url(ed25519.getPublicKey(seed));
}

export function signWith(seed: Uint8Array, data: Uint8Array): string {
  return toB64url(ed25519.sign(data, seed));
}

export function wrap(s: StoredIdentity): Identity {
  const seed = s.seed;
  return {
    ...s,
    pub: pubFromSeed(seed),
    sign: (data) => signWith(seed, data),
    xSecret: () => ed25519.utils.toMontgomerySecret(seed),
  };
}

export async function loadIdentity(): Promise<Identity | null> {
  const s = await kvGet<StoredIdentity>(KEY);
  if (!s || s.v !== 1 || !(s.seed instanceof Uint8Array) || s.seed.length !== 32) return null;
  return wrap(s);
}

export async function saveIdentity(s: StoredIdentity): Promise<Identity> {
  await kvSet(KEY, s);
  await kvDel(PENDING);
  return wrap(s);
}

export async function deleteIdentity(): Promise<void> {
  await kvDel(KEY);
  await kvDel(PENDING);
  // The rotating keys go with the account (see keys.ts).
  await kvDel('fs');
  await kvDel('fsAsk');
}

/**
 * A seed generated for a join that has not completed yet. Kept so a retry
 * after a lost response uses the same key (the server already bound the
 * invite to it).
 */
export async function pendingSeed(): Promise<Uint8Array> {
  const saved = await kvGet<Uint8Array>(PENDING);
  if (saved instanceof Uint8Array && saved.length === 32) return saved;
  const seed = newSeed();
  await kvSet(PENDING, seed);
  return seed;
}

export function verify(pub: string, sig: string, data: Uint8Array): boolean {
  const p = fromB64url(pub);
  const s = fromB64url(sig);
  if (!p || p.length !== 32 || !s || s.length !== 64) return false;
  try {
    // Strict RFC 8032 (not noble's default, ZIP-215): the same answer the server's WebCrypto gives.
    return ed25519.verify(s, data, p, { zip215: false });
  } catch {
    return false;
  }
}

/** X25519 public key of a contact, from their Ed25519 key (Phase 3). */
export function contactXPub(edPub: string): Uint8Array | null {
  const p = fromB64url(edPub);
  if (!p || p.length !== 32) return null;
  try {
    return ed25519.utils.toMontgomery(p);
  } catch {
    return null;
  }
}

// Keep x25519 referenced so Phase 3 code has one import site.
export { x25519 };
