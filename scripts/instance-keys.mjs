// The secrets of a cha7 instance, made in one place: scripts/setup-instance.mjs
// (a new instance from the command line) and scripts/deploy-worker.mjs (the
// deploy of the one-Worker setup) both use this. Nothing here prints or
// sends anything.
//
//   CERT_KEY           32 random bytes, base64url. Signs membership
//                      certificates (the Worker refuses a shorter one). A new
//                      one locks every member out: never replace it.
//   ADMIN_BOOTSTRAP    the one-time admin secret, 22 to 128 of A-Z a-z 0-9 - _
//   VAPID_PRIVATE_JWK  Web Push private key: P-256, a JSON string with
//                      kty, crv, x, y, d
//   VAPID_PUBLIC       the same pair's public key: the raw 65-byte point,
//                      base64url (87 characters)

import { webcrypto as crypto } from 'node:crypto';

/** The same rule as shared/src/membership.ts BOOTSTRAP_RE (checked by scripts/deploy-test.ts). */
export const BOOTSTRAP_RE = /^[A-Za-z0-9_-]{22,128}$/;

const b64url = (bytes) => Buffer.from(bytes).toString('base64url');

/** 32 random bytes, base64url (43 characters): a CERT_KEY, or an ADMIN_BOOTSTRAP. */
export const randomSecret = () => b64url(crypto.getRandomValues(new Uint8Array(32)));

/** A fresh Web Push key pair. The two halves belong together: always make and store both. */
export async function makeVapidPair() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  return {
    VAPID_PRIVATE_JWK: JSON.stringify({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, d: jwk.d }),
    VAPID_PUBLIC: b64url(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey))),
  };
}
