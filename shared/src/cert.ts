// Membership certificates and the server's own key.
//
// A server has a signing key (Ed25519). It is derived from the secret
// CERT_KEY, so there is nothing new to set up and nothing to store; its
// public half is published at /api/instance. A server is named by this key:
// never replace CERT_KEY.
//
// A membership certificate says "this account key is a member here, until
// this time", signed by the server's key:
//
//   <exp>.<sig>     exp: when it ends, ms since 1970, 13 digits
//                   sig: Ed25519 over ("cha7-cert-v2", account key, exp), base64url
//
// - Anyone who knows the server's public key can check it: another server
//   too (federation), without asking this one.
// - It lasts CERT_TTL_MS (7 days). A member's own inbox hands out a new one
//   on every connect (in its hello) and on GET /inbox/<key>/cert; a removed
//   member's inbox is gone, so their last certificate runs out by itself.
// - The app keeps the newest one; it stores it only now and then
//   (CERT_STORE_GAIN_MS), not on every connect.
//
// Everything here runs on WebCrypto alone: the Worker, the browser, Node.

import { canonical } from './protocol.ts';
import { fromB64url, toB64url, utf8 } from './bytes.ts';

export const CTX_CERT = 'cha7-cert-v2';
export const CTX_CERT_GET = 'cha7-cert-get-v2';
export const CTX_INSTANCE = 'cha7-instance-v1';
const SERVER_KEY_INFO = 'cha7-server-key-v1';

const DAY_MS = 24 * 60 * 60 * 1000;
/** How long a certificate is good for. */
export const CERT_TTL_MS = 7 * DAY_MS;
/** With less than this left, the holder asks for a new one before using it. */
export const CERT_RENEW_BELOW_MS = 2 * DAY_MS;
/** A newer certificate is written to the device's storage only if it lasts this much longer than the stored one. */
export const CERT_STORE_GAIN_MS = 2 * DAY_MS;
/** A device clock a little ahead of the server's must not make a fresh certificate look good for longer than it is. */
export const CERT_MARGIN_MS = 5 * 60 * 1000;

/** `<exp>.<sig>`: 13 digits, a dot, an Ed25519 signature (64 bytes, base64url). */
export const CERT_RE = /^(\d{13})\.([A-Za-z0-9_-]{86})$/;

/** What the server signs to say "this key is a member until `exp`". */
export function certBytes(pub: string, exp: number): Uint8Array {
  return canonical(CTX_CERT, [pub, String(exp)]);
}

/**
 * A member asks their own inbox for a new certificate (GET /inbox/<key>/cert).
 * `server`: the public key of the server that is asked; another server does not take the request.
 */
export function certGetSigningBytes(server: string, pub: string, ts: number): Uint8Array {
  return canonical(CTX_CERT_GET, [server, pub, String(ts)]);
}

/** What GET /inbox/<key>/cert answers. */
export interface CertResponse {
  cert: string;
}

/** When a certificate ends (ms). 0: not a certificate. */
export function certExp(cert: string | null | undefined): number {
  const m = CERT_RE.exec(cert ?? '');
  return m ? Number(m[1]) : 0;
}

/** Shaped right and not ended (with `margin` to spare). The signature is the server's to check. */
export function certUsable(cert: string | null | undefined, now: number, margin = 0): boolean {
  return certExp(cert) > now + margin;
}

/** Should the holder ask for a new one before the next request? */
export function certNeedsRenewal(cert: string | null | undefined, now: number): boolean {
  return !certUsable(cert, now, CERT_RENEW_BELOW_MS);
}

/** Is `next` worth writing to the device's storage in place of `stored`? */
export function certWorthStoring(stored: string | null | undefined, next: string | null | undefined): boolean {
  const n = certExp(next);
  return n > 0 && n - certExp(stored) >= CERT_STORE_GAIN_MS;
}

/**
 * The header of a request, before any signature is checked:
 * 'ok', 'expired', or 'bad' (missing, junk, or the never-ending format from
 * before 15.12.26, which is refused like any other junk).
 */
export function certShape(header: string | null | undefined, now: number): 'ok' | 'expired' | 'bad' {
  const exp = certExp(header ?? '');
  if (exp) return exp > now ? 'ok' : 'expired';
  return 'bad';
}

// ---------- the server's key ----------

export interface ServerKey {
  /** For signing. Never leaves the server. */
  priv: CryptoKey;
  /** The public key, 32 bytes base64url: how other servers name this one. */
  pub: string;
}

/** An Ed25519 private key as PKCS#8 is this prefix and the 32-byte seed. */
const PKCS8_ED25519 = new Uint8Array([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20]);

/**
 * The server's signing key, from the secret CERT_KEY (its raw bytes, 32 or
 * more): HKDF-SHA256 with its own label gives the Ed25519 seed. The same
 * CERT_KEY always gives the same key.
 */
export async function serverKeyFrom(certKey: Uint8Array): Promise<ServerKey> {
  if (certKey.length < 32) throw new Error('CERT_KEY secret missing or too short');
  const ikm = await crypto.subtle.importKey('raw', certKey as Uint8Array<ArrayBuffer>, 'HKDF', false, ['deriveBits']);
  const seed = new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: utf8(SERVER_KEY_INFO) as Uint8Array<ArrayBuffer> }, ikm, 256));
  const der = new Uint8Array(PKCS8_ED25519.length + 32);
  der.set(PKCS8_ED25519);
  der.set(seed, PKCS8_ED25519.length);
  // Extractable only to read the public half out of it, here.
  const pair = await crypto.subtle.importKey('pkcs8', der, { name: 'Ed25519' }, true, ['sign']);
  const jwk = (await crypto.subtle.exportKey('jwk', pair)) as { x?: unknown };
  const pub = typeof jwk.x === 'string' ? jwk.x : '';
  if (fromB64url(pub)?.length !== 32) throw new Error('could not derive the server key');
  const priv = await crypto.subtle.importKey('pkcs8', der, { name: 'Ed25519' }, false, ['sign']);
  seed.fill(0);
  der.fill(0);
  return { priv, pub };
}

async function sign(key: ServerKey, data: Uint8Array): Promise<string> {
  return toB64url(new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, key.priv, data as Uint8Array<ArrayBuffer>)));
}

async function verify(serverPub: string, sig: string, data: Uint8Array): Promise<boolean> {
  const pub = fromB64url(serverPub);
  const s = fromB64url(sig);
  if (!pub || pub.length !== 32 || !s || s.length !== 64) return false;
  try {
    const key = await crypto.subtle.importKey('raw', pub as Uint8Array<ArrayBuffer>, { name: 'Ed25519' }, false, ['verify']);
    return await crypto.subtle.verify({ name: 'Ed25519' }, key, s as Uint8Array<ArrayBuffer>, data as Uint8Array<ArrayBuffer>);
  } catch {
    return false;
  }
}

/** The server key's signature over `data` (for a request to another server: shared/src/fed.ts). */
export const signServer = (key: ServerKey, data: Uint8Array): Promise<string> => sign(key, data);
/** Is `sig` the signature of the server with the public key `serverPub` over `data`? */
export const verifyServer = (serverPub: string, sig: string, data: Uint8Array): Promise<boolean> => verify(serverPub, sig, data);

/** A certificate for `pub`, good until `now + CERT_TTL_MS`. */
export async function signCert(key: ServerKey, pub: string, now: number): Promise<string> {
  const exp = Math.floor(now + CERT_TTL_MS);
  return `${exp}.${await sign(key, certBytes(pub, exp))}`;
}

/**
 * Is `cert` a certificate of the server with the public key `serverPub`, for
 * the account `pub`, and not ended? Needs no secret: any server can check
 * another server's members with this.
 */
export async function verifyCert(serverPub: string, pub: string, cert: string | null | undefined, now: number): Promise<boolean> {
  const m = CERT_RE.exec(cert ?? '');
  if (!m) return false;
  const exp = Number(m[1]);
  // Never good for longer than a certificate can be: a far-off date is not one of ours.
  if (exp <= now || exp > now + CERT_TTL_MS + DAY_MS) return false;
  return verify(serverPub, m[2], certBytes(pub, exp));
}

// ---------- /api/instance ----------

/** The caller's random value, echoed and signed: up to 32 of A-Z a-z 0-9 - _ (may be empty). */
export const INSTANCE_NONCE_RE = /^[A-Za-z0-9_-]{0,32}$/;

/** What `GET /api/instance?n=<nonce>` answers. */
export interface InstanceResponse {
  /** The protocol version this server speaks (PROTOCOL_VERSION). */
  v: number;
  /** The server's public key (32 bytes, base64url). */
  key: string;
  /** The caller's `n`, as sent. */
  n: string;
  /** The server key's signature over instanceBytes(origin, key, v, n). */
  sig: string;
  /**
   * Which federation step this server runs (FED_LEVEL). Not signed: a hint
   * only, used to word a refusal (a server from step 2 on signs its answers,
   * so an answer of its that arrives unsigned was changed on the way).
   */
  fed?: number;
}

/** The federation step this build runs: 2 = signed answers, 3 = groups, 4 = moves. */
export const FED_LEVEL = 4;

/** What the server signs in its /api/instance answer. `origin`: the address it was asked at. */
export function instanceBytes(origin: string, key: string, v: number, n: string): Uint8Array {
  return canonical(CTX_INSTANCE, [origin, key, String(v), n]);
}

export async function signInstance(key: ServerKey, origin: string, v: number, n: string): Promise<InstanceResponse> {
  return { v, key: key.pub, n, sig: await sign(key, instanceBytes(origin, key.pub, v, n)), fed: FED_LEVEL };
}

/**
 * Does this answer prove that whoever answered at `origin` holds the key it
 * names, now? `n`: the value the caller sent (a fresh random one each time,
 * or an old answer could be replayed).
 */
export async function verifyInstance(origin: string, n: string, a: unknown): Promise<boolean> {
  if (typeof a !== 'object' || a === null) return false;
  const o = a as Record<string, unknown>;
  if (typeof o.v !== 'number' || !Number.isInteger(o.v) || typeof o.key !== 'string' || typeof o.sig !== 'string' || o.n !== n) return false;
  return verify(o.key, o.sig, instanceBytes(origin, o.key, o.v, n));
}

/**
 * A server key as people compare it: SHA-256 of the key, the first 20
 * hex characters in groups of four ("3f2a 91c0 77de 0b12 a4c8").
 */
export async function serverFingerprint(serverPub: string): Promise<string> {
  const raw = fromB64url(serverPub);
  if (!raw || raw.length !== 32) return '';
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', raw as Uint8Array<ArrayBuffer>));
  const hex = [...h.slice(0, 10)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return hex.match(/.{4}/g)!.join(' ');
}
