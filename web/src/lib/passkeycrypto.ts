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
//   data    = 0x01 || seal(dataKey, AD[pub], json)               one per account
//   meta    = seal(dataKey, AD[pub, id], {label, host, cred, created})   a passkey's label
//
// seal = XChaCha20-Poly1305 with a random nonce (lockcrypto.ts). The
// associated data ties a wrap to its id and the data to its account: a server
// that hands out another wrap or another account's data gets a refusal, not a
// mix-up. After a wrap is opened, the account key worked out from the seed
// is the one the data is checked against.

import { ed25519 } from '@noble/curves/ed25519.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { MAX_PK_DATA_BYTES, MAX_PK_META_BYTES, PK_WRAP_BYTES, canonical, concat, fromB64url, fromUtf8, toB64url, utf8 } from '@cha7/shared';
import { seal, unseal } from './lockcrypto.ts';

/** The PRF input every cha7 backup passkey is asked with, and the HKDF salt of everything made from its answer. */
export const PK_PRF_INPUT = utf8('cha7-passkey-backup-v1');
/** Format of a wrap and of the data blob: their first byte. Anything else is refused. */
export const PK_VERSION = 1;

/** Why a backup didn't open, for the screen (passkey.ts turns these into lines). */
export type PkFail = 'prf' | 'version' | 'wrap' | 'account' | 'data' | 'big';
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
const versioned = (sealed: Uint8Array) => concat([new Uint8Array([PK_VERSION]), sealed]);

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
  const out = versioned(seal(dataKey(seed), dataAD(pkPub(seed)), utf8(json)));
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
  if (data[0] !== PK_VERSION) throw new PkError('version');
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
}

/** Seals a passkey's label. The credential id is left out if the label would not fit otherwise. */
export function sealMeta(seed: Uint8Array, id: string, m: PkMeta): string {
  const pub = pkPub(seed);
  const pack = (x: PkMeta) => seal(dataKey(seed), metaAD(pub, id), utf8(JSON.stringify({ label: x.label.slice(0, 40), host: x.host.slice(0, 100), cred: x.cred, created: x.created })));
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
    return {
      label: typeof o.label === 'string' ? o.label.slice(0, 40) : '',
      host: typeof o.host === 'string' ? o.host.slice(0, 100) : '',
      cred,
      created: typeof o.created === 'number' && Number.isFinite(o.created) && o.created > 0 ? o.created : 0,
    };
  } catch {
    return null;
  }
}

/** SHA-256 of the data's JSON, base64url: has anything changed since the last upload? */
export const dataHash = (json: string): string => toB64url(sha256(utf8(json)));
