// Passkey backup: what the app and the registry agree on (limits, shapes,
// what is signed). The crypto is in web/src/lib/passkeycrypto.ts; the server
// only ever holds ciphertext. See DOCS "Passkey backup".
//
// Per passkey, a "wrap": the account's 32-byte seed sealed under a key made
// from the passkey's PRF secret. Per account, one "data" blob: contacts,
// groups, the chain of rotating keys and the like, sealed under a key made
// from the seed. A new device asks the passkey for its secret, works out the
// wrap's id from it, fetches wrap and data in one unauthenticated GET and
// opens both.

import { canonical } from './protocol.ts';

/** A wrap's id: 16 bytes made from the passkey's PRF secret, base64url. Knowing it is what lets a blank device fetch. */
export const PK_ID_RE = /^[A-Za-z0-9_-]{22}$/;
/** A wrap: version byte, 24-byte nonce, the 32-byte seed, 16-byte tag. */
export const PK_WRAP_BYTES = 73;
export const PK_WRAP_RE = /^[A-Za-z0-9_-]{98}$/;
/** A passkey's sealed label (name, address, credential id, date): at most this many bytes. */
export const MAX_PK_META_BYTES = 400;
/** ...as base64url: nonce and tag alone are 40 bytes (54 characters). */
export const PK_META_RE = /^[A-Za-z0-9_-]{54,534}$/;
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

export const CTX_PK_DATA = 'cha7-pkdata-v1';

/**
 * What the account key signs to upload its data blob (binary body, signed
 * headers like a link drop). `first`: "1" while the account's first passkey
 * is being saved (no wrap is stored yet), else "".
 */
export function pkDataSigningBytes(by: string, first: string, ts: number, bodyHash: string): Uint8Array {
  return canonical(CTX_PK_DATA, [by, first, String(ts), bodyHash]);
}

/** Answer to /api/pkdata: how many passkeys the account has saved. */
export interface PkDataResponse {
  keys: number;
}

/** Answer to /api/pklist: the account's wraps (their sealed labels) and when the data blob was last replaced. */
export interface PkListResponse {
  keys: { id: string; meta: string; at: number }[];
  dataAt: number | null;
}
