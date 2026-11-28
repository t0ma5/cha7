// Message Encryption for Web Push (RFC 8291) with the aes128gcm content
// coding (RFC 8188), on WebCrypto only. Used for one push: a call ringing
// (see push.ts). Every other push has no payload and needs none of this.
//
// The browser gave the subscription a P-256 public key (`p256dh`) and a
// 16-byte secret (`auth`). The sender makes a one-time P-256 key pair and a
// 16-byte salt:
//   ecdh  = ECDH(one-time private key, p256dh)
//   IKM   = HKDF(salt = auth, ikm = ecdh, info = "WebPush: info" 0x00 || p256dh || one-time public key, 32)
//   CEK   = HKDF(salt, IKM, "Content-Encoding: aes128gcm" 0x00, 16)
//   NONCE = HKDF(salt, IKM, "Content-Encoding: nonce" 0x00, 12)
//   body  = salt (16) || record size (4, big-endian) || 65 || one-time public key (65)
//           || AES-128-GCM(CEK, NONCE, plaintext || 0x02)
// One record only (0x02 marks the last one), which is all a short text needs.
// No imports, so the unit test (scripts/webpush-test.ts) runs it in Node as it is.

/** The record size written into the header (the RFC's default; the one record is far smaller). */
const RECORD_SIZE = 4096;
/** Header: salt, record size, key id length, key id (the one-time public key). */
const HEADER = 16 + 4 + 1 + 65;
/** Most plaintext one record holds: the record size minus the padding delimiter and the GCM tag. */
export const MAX_PUSH_PLAIN = RECORD_SIZE - 1 - 16;

const te = new TextEncoder();

function cat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

const own = (b: Uint8Array): Uint8Array<ArrayBuffer> => new Uint8Array(b);

async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, len: number): Promise<Uint8Array<ArrayBuffer>> {
  const key = await crypto.subtle.importKey('raw', own(ikm), 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: own(salt), info: own(info) }, key, len * 8));
}

/** A subscription's keys as the browser gives them: `p256dh` 65 bytes (uncompressed point), `auth` 16 bytes. */
export interface PushKeys {
  p256dh: Uint8Array;
  auth: Uint8Array;
}

/** For the test vector only: the sender's key pair and the salt, which are random otherwise. */
export interface PushFixed {
  keys: CryptoKeyPair;
  salt: Uint8Array;
}

const P256 = { name: 'ECDH', namedCurve: 'P-256' } as const;
/** The ECDH parameters with the other side's public key (the Workers types spell the field differently from the standard the runtime follows). */
const ecdhWith = (key: CryptoKey) => ({ name: 'ECDH', public: key }) as unknown as Parameters<typeof crypto.subtle.deriveBits>[0];

async function contentKeys(
  secret: Uint8Array,
  ua: PushKeys,
  asPub: Uint8Array,
  salt: Uint8Array,
): Promise<{ cek: Uint8Array<ArrayBuffer>; nonce: Uint8Array<ArrayBuffer> }> {
  const ikm = await hkdf(ua.auth, secret, cat(te.encode('WebPush: info\0'), ua.p256dh, asPub), 32);
  return {
    cek: await hkdf(salt, ikm, te.encode('Content-Encoding: aes128gcm\0'), 16),
    nonce: await hkdf(salt, ikm, te.encode('Content-Encoding: nonce\0'), 12),
  };
}

/** Encrypts `plain` for one subscription. Returns the request body (Content-Encoding: aes128gcm). */
export async function encryptPush(plain: Uint8Array, ua: PushKeys, fixed?: PushFixed): Promise<Uint8Array<ArrayBuffer>> {
  if (ua.p256dh.length !== 65 || ua.p256dh[0] !== 4 || ua.auth.length !== 16) throw new Error('bad subscription keys');
  if (plain.length > MAX_PUSH_PLAIN) throw new Error('push payload too long');
  const uaKey = await crypto.subtle.importKey('raw', own(ua.p256dh), P256, false, []);
  const as = fixed?.keys ?? ((await crypto.subtle.generateKey(P256, true, ['deriveBits'])) as CryptoKeyPair);
  const asPub = new Uint8Array((await crypto.subtle.exportKey('raw', as.publicKey)) as ArrayBuffer);
  const salt = fixed?.salt ?? crypto.getRandomValues(new Uint8Array(16));
  const secret = new Uint8Array(await crypto.subtle.deriveBits(ecdhWith(uaKey), as.privateKey, 256));
  const { cek, nonce } = await contentKeys(secret, ua, asPub, salt);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  // 0x02: the padding delimiter of the last (here: only) record.
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, tagLength: 128 }, key, cat(plain, Uint8Array.of(2))));
  const head = new Uint8Array(HEADER);
  head.set(salt, 0);
  new DataView(head.buffer).setUint32(16, RECORD_SIZE, false);
  head[20] = 65;
  head.set(asPub, 21);
  return cat(head, sealed);
}

/**
 * What the browser does with such a body: opens it with the subscription's
 * private key. Here for the tests (the unit test and the smoke test's fake
 * push service); the Worker never decrypts a push.
 */
export async function decryptPush(body: Uint8Array, uaPrivate: CryptoKey, ua: PushKeys): Promise<Uint8Array<ArrayBuffer>> {
  if (body.length < HEADER + 17 || body[20] !== 65) throw new Error('bad push body');
  const salt = body.subarray(0, 16);
  const asPub = body.subarray(21, HEADER);
  const asKey = await crypto.subtle.importKey('raw', own(asPub), P256, false, []);
  const secret = new Uint8Array(await crypto.subtle.deriveBits(ecdhWith(asKey), uaPrivate, 256));
  const { cek, nonce } = await contentKeys(secret, ua, asPub, salt);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['decrypt']);
  const padded = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce, tagLength: 128 }, key, own(body.subarray(HEADER))));
  // Zero padding, if any, comes after the delimiter.
  let end = padded.length;
  while (end > 0 && padded[end - 1] === 0) end--;
  if (end === 0 || padded[end - 1] !== 2) throw new Error('bad push padding');
  return padded.slice(0, end - 1);
}
