// Encrypted media ("blobs"): stored in chunks in the recipient's InboxDO.
// The server sees only ciphertext, sizes and times. Upload is signed by the
// sender, download by the inbox owner. Chunks are deleted after the owner
// says it has the whole file (WS frame `blobdone`), or after retention.

import { canonical } from './protocol.ts';

export const CTX_BLOB_PUT = 'cha7-blobput-v1';
export const CTX_BLOB_GET = 'cha7-blobget-v1';
export const CTX_BLOB_AEAD = 'cha7-blob-v1';

/**
 * Plaintext bytes per chunk. A Durable Object SQLite value can hold up to
 * 2 MB, and rows (not bytes) are what the Free plan limits, so chunks are as
 * big as comfortably fits. (Was 512 KB; files sent by older apps still work.)
 */
export const CHUNK_BYTES = 1536 * 1024;
/** Max media file (after image shrinking). */
export const MAX_MEDIA_BYTES = 10 * 1024 * 1024;
/** Kept at the old 512 KB value (20) so files from older apps are still accepted. */
export const MAX_CHUNKS = 20;
/** Ciphertext chunk = plaintext + 16-byte tag. */
export const MAX_CHUNK_BODY = CHUNK_BYTES + 16;

/** Per recipient inbox: stored blob bytes per sender and in total. */
export const MAX_BLOB_BYTES_PER_SENDER = 50 * 1024 * 1024;
export const MAX_BLOB_BYTES_TOTAL = 200 * 1024 * 1024;
/** Chunk uploads per sender per minute, per inbox. */
export const BLOB_RATE_PER_MINUTE = 120;

/** 16 random bytes, base64url. */
export const BLOB_ID_RE = /^[A-Za-z0-9_-]{22}$/;

/** Request headers for blob calls. */
export const H_FROM = 'Cha7-From';
export const H_TS = 'Cha7-Ts';
export const H_NONCE = 'Cha7-Nonce';
export const H_SIG = 'Cha7-Sig';

/** Sender signs each chunk upload, including a hash of the body. */
export function blobPutSigningBytes(to: string, id: string, idx: number, total: number, ts: number, bodyHash: string): Uint8Array {
  return canonical(CTX_BLOB_PUT, [to, id, String(idx), String(total), String(ts), bodyHash]);
}

/** Inbox owner signs each chunk download. */
export function blobGetSigningBytes(inbox: string, id: string, idx: number, ts: number, nonce: string): Uint8Array {
  return canonical(CTX_BLOB_GET, [inbox, id, String(idx), String(ts), nonce]);
}

/** AD for chunk encryption: a chunk can't be moved to another file, position or count. */
export function blobAD(id: string, idx: number, total: number): Uint8Array {
  return canonical(CTX_BLOB_AEAD, [id, String(idx), String(total)]);
}

/** 24-byte nonce for chunk `idx`: 16-byte random prefix || u64 big-endian index. */
export function chunkNonce(prefix: Uint8Array, idx: number): Uint8Array {
  const n = new Uint8Array(24);
  n.set(prefix, 0);
  new DataView(n.buffer).setBigUint64(16, BigInt(idx), false);
  return n;
}
