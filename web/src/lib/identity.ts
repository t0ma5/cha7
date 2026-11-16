// PHASE 0 ONLY: a throwaway identity per browser tab, kept in sessionStorage
// so two tabs act as two users. Phase 1 replaces this with IndexedDB storage,
// X25519 keys, passphrase backup (scrypt) and navigator.storage.persist().

import { ed25519 } from '@noble/curves/ed25519.js';
import { fromB64url, toB64url } from '@cha7/shared';

export interface Identity {
  /** Ed25519 public key, base64url. Also the inbox id. */
  pub: string;
  sign(data: Uint8Array): string;
}

const KEY = 'cha7.phase0.sk';

export function loadOrCreateIdentity(): Identity {
  let sk: Uint8Array | null = null;
  const saved = sessionStorage.getItem(KEY);
  if (saved) sk = fromB64url(saved);
  if (!sk || sk.length !== 32) {
    sk = ed25519.utils.randomSecretKey();
    sessionStorage.setItem(KEY, toB64url(sk));
  }
  const secret = sk;
  return {
    pub: toB64url(ed25519.getPublicKey(secret)),
    sign: (data) => toB64url(ed25519.sign(data, secret)),
  };
}

export function verify(pub: string, sig: string, data: Uint8Array): boolean {
  const p = fromB64url(pub);
  const s = fromB64url(sig);
  if (!p || p.length !== 32 || !s || s.length !== 64) return false;
  try {
    return ed25519.verify(s, data, p);
  } catch {
    return false;
  }
}
