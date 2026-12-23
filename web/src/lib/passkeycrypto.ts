// Passkey backup, the crypto (no browser APIs, so scripts/passkey-test.ts can
// run it). What the server keeps is in shared/src/passkey.ts; the passkey
// calls and the save / restore flows are in passkey.ts.
//
//   PRF     32 bytes the passkey gives for the fixed input PK_PRF_INPUT
//           (user verification required). A blank device can ask for it:
//           the input is the same for everyone, the secret is per passkey.
//   id      = HKDF(PRF, "id"), 16 bytes: where the wrap is kept at the server
//   kek     = HKDF(PRF, "wrap")
//   wrap    = 0x01 || seal(kek, AD[id], seed)                    73 bytes, one per passkey
//   dataKey = HKDF(seed, "data")
//   data    = 0x02 || seal(dataKey, AD[pub], json)               one per account
//   meta    = seal(dataKey, AD[pub, id], {label, host, cred, created, box})   a passkey's label
//   box     = a key pair made from the PRF alone: X25519 secret HKDF(PRF, "box-x"),
//             ML-KEM-768 key pair from HKDF(PRF, "box-m", 64 bytes). Its public
//             half (32 + 1184 bytes) is in the label, so any device of the
//             account can seal to the passkey without the passkey being used.
//   copy    = one-time X25519 public key || ML-KEM ciphertext ||
//             seal(HKDF(X25519 secret || ML-KEM secret, info[pub, id, one-time key, ciphertext, box]), AD[pub, id], chain)
//
// The chain of rotating keys is not in the json as it is: the json carries
// one `copy` of it per passkey. Opening one takes the passkey's PRF; the
// account key alone opens the rest of the json (contacts, groups) but not
// the chain. A data blob that starts with 0x01 was made before this (the
// chain is in its json): it still opens, and the next upload replaces it.
//
// seal = XChaCha20-Poly1305 with a random nonce (lockcrypto.ts). The
// associated data ties a wrap to its id and the data to its account: a server
// that hands out another wrap or another account's data gets a refusal, not a
// mix-up. After a wrap is opened, the account key worked out from the seed
// is the one the data is checked against.

import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js';
import { MAX_PK_DATA_BYTES, MAX_PK_META_BYTES, PK_WRAP_BYTES, canonical, concat, fromB64url, fromUtf8, toB64url, utf8 } from '@cha7/shared';
import { seal, unseal } from './lockcrypto.ts';

/** The PRF input every cha7 backup passkey is asked with, and the HKDF salt of everything made from its answer. */
export const PK_PRF_INPUT = utf8('cha7-passkey-backup-v1');
/** Format of a wrap: its first byte. Anything else is refused. */
export const PK_VERSION = 1;
/** Format of a data blob written now: the chain is sealed to each passkey. One that starts with PK_VERSION (the chain sealed with the rest) is still read. */
export const PK_DATA_VERSION = 2;

/** Why a backup didn't open, for the screen (passkey.ts turns these into lines). */
export type PkFail = 'prf' | 'version' | 'wrap' | 'account' | 'data' | 'big' | 'chain';
export class PkError extends Error {
  readonly why: PkFail;
  constructor(why: PkFail) {
    super(`passkey backup: ${why}`);
    this.why = why;
  }
}

const derive = (ikm: Uint8Array, label: string, len = 32) => hkdf(sha256, ikm, PK_PRF_INPUT, utf8(label), len);
const prfOk = (prf: Uint8Array): Uint8Array => {
  if (!(prf instanceof Uint8Array) || prf.length < 32) throw new PkError('prf');
  return prf;
};
const seedOk = (seed: Uint8Array): Uint8Array => {
  if (!(seed instanceof Uint8Array) || seed.length !== 32) throw new PkError('wrap');
  return seed;
};

/** The account key (base64url) that belongs to a seed. */
export const pkPub = (seed: Uint8Array): string => toB64url(ed25519.getPublicKey(seedOk(seed)));
/** Where a passkey's wrap is kept at the server: 16 bytes made from its secret, base64url. */
export const pkId = (prf: Uint8Array): string => toB64url(derive(prfOk(prf), 'id', 16));

const kek = (prf: Uint8Array) => derive(prfOk(prf), 'wrap');
const dataKey = (seed: Uint8Array) => derive(seedOk(seed), 'data');
const wrapAD = (id: string) => canonical('cha7-pk-wrap-v1', [id]);
const dataAD = (pub: string) => canonical('cha7-pk-data-v1', [pub]);
const metaAD = (pub: string, id: string) => canonical('cha7-pk-meta-v1', [pub, id]);
const versioned = (sealed: Uint8Array, v = PK_VERSION) => concat([new Uint8Array([v]), sealed]);

/** Seals the account seed for a passkey. Returns the wrap (base64url) and its id. */
export function makeWrap(prf: Uint8Array, seed: Uint8Array): { id: string; wrap: string } {
  const id = pkId(prf);
  return { id, wrap: toB64url(versioned(seal(kek(prf), wrapAD(id), seedOk(seed)))) };
}

/** Opens a wrap with the passkey's secret. Throws PkError: 'version' (a format this app doesn't know), 'wrap' (not this passkey's, or changed). */
export function openWrap(prf: Uint8Array, wrap: string): { id: string; seed: Uint8Array; pub: string } {
  const id = pkId(prf);
  const b = fromB64url(wrap);
  if (!b || b.length < 1) throw new PkError('wrap');
  if (b[0] !== PK_VERSION) throw new PkError('version');
  if (b.length !== PK_WRAP_BYTES) throw new PkError('wrap');
  let seed: Uint8Array;
  try {
    seed = unseal(kek(prf), wrapAD(id), b.subarray(1));
  } catch {
    throw new PkError('wrap');
  }
  if (seed.length !== 32) throw new PkError('wrap');
  return { id, seed, pub: pkPub(seed) };
}

/** Seals the account's data (JSON text) under its seed. Throws PkError 'big' when it is over the server's limit. */
export function sealData(seed: Uint8Array, json: string): Uint8Array<ArrayBuffer> {
  const out = versioned(seal(dataKey(seed), dataAD(pkPub(seed)), utf8(json)), PK_DATA_VERSION);
  if (out.length > MAX_PK_DATA_BYTES) throw new PkError('big');
  return out;
}

/**
 * Opens a data blob with the seed a wrap gave. `pub`: the account the wrap
 * was for (openWrap's); a seed that doesn't make that key is refused before
 * anything is opened. Throws PkError: 'version', 'account', 'data'.
 */
export function openData(seed: Uint8Array, pub: string, data: Uint8Array): string {
  if (pkPub(seed) !== pub) throw new PkError('account');
  if (data.length < 1) throw new PkError('data');
  if (data[0] !== PK_VERSION && data[0] !== PK_DATA_VERSION) throw new PkError('version');
  try {
    return fromUtf8(unseal(dataKey(seed), dataAD(pub), data.subarray(1)));
  } catch {
    throw new PkError('data');
  }
}

/** What the list in Settings shows for a saved passkey. Sealed: the server can't read it. */
export interface PkMeta {
  /** Where it was saved from, e.g. "iPhone" or "Security key". */
  label: string;
  /** The address it works on (the passkey's RP ID). */
  host: string;
  /** The passkey's credential id, base64url ('' when it was too long to keep): to ask for exactly this one, and to tell the password manager when it is removed. */
  cred: string;
  created: number;
  /** The passkey's public box keys (pkBox), base64url. Absent on a passkey saved before the chain was sealed per passkey: it gets them the next time it is used. */
  box?: string;
}

/** Seals a passkey's label. The credential id is left out if the label would not fit otherwise. */
export function sealMeta(seed: Uint8Array, id: string, m: PkMeta): string {
  const pub = pkPub(seed);
  const pack = (x: PkMeta) => seal(dataKey(seed), metaAD(pub, id), utf8(JSON.stringify({ label: x.label.slice(0, 40), host: x.host.slice(0, 100), cred: x.cred, created: x.created, ...(x.box ? { box: x.box } : {}) })));
  let out = pack(m);
  if (out.length > MAX_PK_META_BYTES) out = pack({ ...m, cred: '' });
  if (out.length > MAX_PK_META_BYTES) throw new PkError('big');
  return toB64url(out);
}

/** Opens a passkey's label. null: not sealed by this account for this id (or not a label). */
export function openMeta(seed: Uint8Array, id: string, meta: string): PkMeta | null {
  const b = fromB64url(meta);
  if (!b || b.length > MAX_PK_META_BYTES) return null;
  try {
    const o = JSON.parse(fromUtf8(unseal(dataKey(seed), metaAD(pkPub(seed), id), b))) as Record<string, unknown>;
    if (typeof o !== 'object' || o === null) return null;
    const cred = typeof o.cred === 'string' && fromB64url(o.cred) ? o.cred : '';
    const box = typeof o.box === 'string' && boxOk(o.box) ? o.box : undefined;
    return {
      ...(box ? { box } : {}),
      label: typeof o.label === 'string' ? o.label.slice(0, 40) : '',
      host: typeof o.host === 'string' ? o.host.slice(0, 100) : '',
      cred,
      created: typeof o.created === 'number' && Number.isFinite(o.created) && o.created > 0 ? o.created : 0,
    };
  } catch {
    return null;
  }
}

// ---------- The chain, sealed to a passkey ----------

const X_BYTES = 32;
const KEM_PUB_BYTES = 1184;
const KEM_CT_BYTES = 1088;
/** A passkey's public box keys: X25519 (32 bytes) then ML-KEM-768 (1184 bytes). */
export const PK_BOX_BYTES = X_BYTES + KEM_PUB_BYTES;

function boxOk(box: string): boolean {
  const b = fromB64url(box);
  return !!b && b.length === PK_BOX_BYTES;
}

function boxSecret(prf: Uint8Array): { x: Uint8Array; m: Uint8Array; pub: Uint8Array } {
  const x = derive(prfOk(prf), 'box-x');
  const kemSeed = derive(prf, 'box-m', 64);
  const kem = ml_kem768.keygen(kemSeed);
  kemSeed.fill(0);
  return { x, m: kem.secretKey, pub: concat([x25519.getPublicKey(x), kem.publicKey]) };
}

/** The public box keys of a passkey, base64url: what a copy of the chain is sealed to. Made from its secret alone, so they are the same every time. */
export const pkBox = (prf: Uint8Array): string => toB64url(boxSecret(prf).pub);

const copyAD = (pub: string, id: string) => canonical('cha7-pk-chain-v1', [pub, id]);
function copyKey(dh: Uint8Array, kem: Uint8Array, pub: string, id: string, once: Uint8Array, kc: Uint8Array, box: Uint8Array): Uint8Array {
  const ikm = concat([dh, kem]);
  const key = hkdf(sha256, ikm, PK_PRF_INPUT, canonical('cha7-pk-chain-key-v1', [pub, id, toB64url(once), toB64url(sha256(kc)), toB64url(sha256(box))]), 32);
  ikm.fill(0);
  return key;
}

/**
 * Seals `plain` (the chain of rotating keys) to a passkey's public box keys,
 * for the account `pub` and the passkey's wrap id. Needs nothing secret of
 * the passkey: any device of the account can do it. Both X25519 and
 * ML-KEM-768 go into the key. Throws PkError 'chain' for keys of the wrong shape.
 */
export function sealChainFor(box: string, pub: string, id: string, plain: Uint8Array): string {
  const b = fromB64url(box);
  if (!b || b.length !== PK_BOX_BYTES) throw new PkError('chain');
  const once = x25519.utils.randomSecretKey();
  const oncePub = x25519.getPublicKey(once);
  let dh: Uint8Array;
  let kem: { cipherText: Uint8Array; sharedSecret: Uint8Array };
  try {
    dh = x25519.getSharedSecret(once, b.subarray(0, X_BYTES));
    kem = ml_kem768.encapsulate(b.subarray(X_BYTES));
  } catch {
    throw new PkError('chain');
  }
  if (dh.every((v) => v === 0)) throw new PkError('chain');
  const key = copyKey(dh, kem.sharedSecret, pub, id, oncePub, kem.cipherText, b);
  once.fill(0);
  kem.sharedSecret.fill(0);
  return toB64url(concat([oncePub, kem.cipherText, seal(key, copyAD(pub, id), plain)]));
}

/** Opens a copy made by sealChainFor with the passkey's secret. Throws PkError 'chain': not for this passkey, this account or this id, or changed. */
export function openChainFor(prf: Uint8Array, pub: string, id: string, copy: string): Uint8Array {
  const c = fromB64url(copy);
  if (!c || c.length < X_BYTES + KEM_CT_BYTES + 40) throw new PkError('chain');
  const mine = boxSecret(prf);
  const once = c.subarray(0, X_BYTES);
  const kc = c.subarray(X_BYTES, X_BYTES + KEM_CT_BYTES);
  try {
    const dh = x25519.getSharedSecret(mine.x, once);
    if (dh.every((v) => v === 0)) throw new Error('bad shared secret');
    const kem = ml_kem768.decapsulate(kc, mine.m);
    const key = copyKey(dh, kem, pub, id, once, kc, mine.pub);
    kem.fill(0);
    return unseal(key, copyAD(pub, id), c.subarray(X_BYTES + KEM_CT_BYTES));
  } catch {
    throw new PkError('chain');
  } finally {
    mine.x.fill(0);
    mine.m.fill(0);
  }
}

/** SHA-256 of the data's JSON, base64url: has anything changed since the last upload? */
export const dataHash = (json: string): string => toB64url(sha256(utf8(json)));
