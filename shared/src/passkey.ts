// Passkey backup: what the app and the registry agree on (limits, shapes,
// what is signed). The crypto is in web/src/lib/passkeycrypto.ts; the server
// only ever holds ciphertext. See DOCS "Passkey backup".
//
// Per passkey, a "wrap": the account's 32-byte seed sealed under a key made
// from the passkey's PRF secret. Per account, one "data" blob: contacts,
// groups and the like, sealed under a key made from the seed, and inside it
// one copy of the chain of rotating keys per passkey, each sealed to a key
// pair made from that passkey's PRF secret (so the account key alone does
// not open the chain). A new device asks the passkey for its secret, works
// out the wrap's id from it, fetches wrap and data in one unauthenticated
// GET and opens both.

import { canonical } from './protocol.ts';

/** A wrap's id: 16 bytes made from the passkey's PRF secret, base64url. Knowing it is what lets a blank device fetch. */
export const PK_ID_RE = /^[A-Za-z0-9_-]{22}$/;
/** A wrap: version byte, 24-byte nonce, the 32-byte seed, 16-byte tag. */
export const PK_WRAP_BYTES = 73;
export const PK_WRAP_RE = /^[A-Za-z0-9_-]{98}$/;
/** A passkey's sealed label (name, address, credential id, date, and its public box keys: 1,216 bytes, 1,622 characters in the label's JSON): at most this many bytes. */
export const MAX_PK_META_BYTES = 2200;
/** ...as base64url: nonce and tag alone are 40 bytes (54 characters). */
export const PK_META_RE = /^[A-Za-z0-9_-]{54,2934}$/;
/** Passkeys one account may have saved at once. */
export const MAX_PK_PER_ACCOUNT = 8;
/** The sealed data blob of an account: at most this many bytes. */
export const MAX_PK_DATA_BYTES = 256 * 1024;
/** Smallest data blob: version byte, nonce, tag. */
export const MIN_PK_DATA_BYTES = 1 + 24 + 16;
/** Data uploads one account may make per day (the app refreshes at most daily; saving a passkey uploads too). */
export const PK_DATA_PUTS_PER_DAY = 20;
/** Unauthenticated fetches (restores, checks) the registry answers per minute, all callers together. */
export const PK_GETS_PER_MINUTE = 60;
/** Response header of /api/pkget: the wrap, base64url (the body is the data blob). */
export const PK_WRAP_HEADER = 'Cha7-Wrap';

export const CTX_PK_DATA = 'cha7-pkdata-v2';

/**
 * The passkeys a data blob was sealed for, as the upload names them (`for=`
 * in the query, under the signature): wrap ids, sorted, joined by dots. The
 * registry takes the blob only if every wrap it holds for the account is
 * named, so a device that has not heard of a new passkey can't replace the
 * blob with one that passkey can't open.
 */
export const pkFor = (ids: string[]): string => [...new Set(ids)].sort().join('.');
/** One id more than an account may hold: the one being saved is named before its wrap is stored. */
export const PK_FOR_RE = /^[A-Za-z0-9_-]{22}(\.[A-Za-z0-9_-]{22}){0,8}$/;
/** The ids of a `for=` value, or null if it is not one. */
export function parsePkFor(v: string): string[] | null {
  return PK_FOR_RE.test(v) ? v.split('.') : null;
}

/**
 * What the account key signs to upload its data blob (binary body, signed
 * headers like a link drop). `first`: "1" while the account's first passkey
 * is being saved (no wrap is stored yet), else "". `ids`: pkFor of the
 * passkeys the blob was sealed for. `server`: the public key of the server
 * the upload is for (as in every signed registry action).
 */
export function pkDataSigningBytes(server: string, by: string, first: string, ts: number, bodyHash: string, ids: string): Uint8Array {
  return canonical(CTX_PK_DATA, [server, by, first, String(ts), bodyHash, ids]);
}

/** Answer to /api/pkdata: how many passkeys the account has saved. */
export interface PkDataResponse {
  keys: number;
}
/** Status of /api/pkdata when the account has a saved passkey the upload did not name: list them (pklist), seal again, upload again. */
export const PK_DATA_UNNAMED = 412;

/** Answer to /api/pklist: the account's wraps (their sealed labels) and when the data blob was last replaced. */
export interface PkListResponse {
  keys: { id: string; meta: string; at: number }[];
  dataAt: number | null;
}
