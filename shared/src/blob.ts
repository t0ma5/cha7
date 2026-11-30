// Encrypted media ("blobs"): stored in chunks in the recipient's InboxDO.
// The server sees only ciphertext, sizes and times. Upload is signed by the
// sender, download by the inbox owner. Chunks are deleted after the owner
// says it has the whole file (WS frame `blobdone`), or after retention.
//
// Group media is uploaded ONCE, to the sender's own inbox, with a list of
// readers (the other members). Each reader downloads it from there with a GET
// signed by their own key; the inbox notes which chunks each reader was given
// and lets the file go a little after all of them (and the owner's devices)
// have it, or with the retention.

import { canonical, PUBKEY_RE } from './protocol.ts';

export const CTX_BLOB_PUT = 'cha7-blobput-v1';
export const CTX_BLOB_GET = 'cha7-blobget-v1';
export const CTX_BLOB_AEAD = 'cha7-blob-v1';
/** Upload of a shared file (group media) to my own inbox, with its readers. */
export const CTX_BLOB_SHARE = 'cha7-blobshare-v1';

/**
 * Plaintext bytes per chunk. A Durable Object SQLite value can hold up to
 * 2 MB, and rows (not bytes) are what the Free plan limits, so chunks are as
 * big as comfortably fits.
 */
export const CHUNK_BYTES = 1536 * 1024;
/**
 * The largest file the apps and the protocol take (after image shrinking).
 * The admin picks the instance's own limit up to this (`maxFileMB`, 10 by default).
 */
export const MAX_MEDIA_BYTES = 25 * 1024 * 1024;
/** Chunks of the biggest allowed file: ceil(25 MB / 1.5 MB) = 17. */
export const MAX_CHUNKS = Math.ceil(MAX_MEDIA_BYTES / CHUNK_BYTES);
/** Ciphertext chunk = plaintext + 16-byte tag. */
export const MAX_CHUNK_BODY = CHUNK_BYTES + 16;

/**
 * Per recipient inbox: stored blob bytes per sender and in total. Only files
 * that still wait count (a file is deleted once every device has it), so two
 * waiting files of the largest size per contact, eight per inbox. Not raised
 * with the file size: the Free plan gives the whole account 5 GB of storage.
 */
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
/** Shared upload: the readers' keys, comma-separated. */
export const H_READERS = 'Cha7-Readers';

/** Readers of one shared file: a full group minus the sender (MAX_GROUP_MEMBERS - 1). */
export const MAX_BLOB_READERS = 9;
/** Longest value the readers header can have. */
export const MAX_READERS_HEADER = MAX_BLOB_READERS * 44;
/**
 * A shared file stays this long after its last reader was given the last
 * chunk: an answer lost on the way can be asked for again, and a reader's
 * second device that is online gets it too.
 */
export const SHARE_GRACE_MS = 10 * 60 * 1000;

/** Sender signs each chunk upload, including a hash of the body. */
export function blobPutSigningBytes(to: string, id: string, idx: number, total: number, ts: number, bodyHash: string): Uint8Array {
  return canonical(CTX_BLOB_PUT, [to, id, String(idx), String(total), String(ts), bodyHash]);
}

/** A shared upload: like blobPutSigningBytes, and the readers are signed too (nobody can add one on the way). */
export function blobSharePutSigningBytes(to: string, id: string, idx: number, total: number, ts: number, bodyHash: string, readers: string[]): Uint8Array {
  return canonical(CTX_BLOB_SHARE, [to, id, String(idx), String(total), String(ts), bodyHash, String(readers.length), ...readers]);
}

/**
 * The readers header of a shared upload: 1 to MAX_BLOB_READERS different
 * keys, none of them the inbox owner. undefined = no header (a plain upload),
 * null = malformed.
 */
export function parseReaders(raw: string | null | undefined, owner: string): string[] | null | undefined {
  if (raw === null || raw === undefined) return undefined;
  if (raw.length === 0 || raw.length > MAX_READERS_HEADER) return null;
  const list = raw.split(',');
  if (list.length > MAX_BLOB_READERS || new Set(list).size !== list.length) return null;
  for (const p of list) if (!PUBKEY_RE.test(p) || p === owner) return null;
  return list;
}

/** Which chunks a reader was given, as bits (a file has at most MAX_CHUNKS = 17; bit operations are safe up to 31). */
export const chunkMaskAll = (total: number): number => 2 ** total - 1;
export const chunkMaskAdd = (mask: number, idx: number): number => mask | (1 << idx);
/** Every reader was given every chunk (no readers: nothing to wait for). */
export function readersDone(masks: readonly number[], total: number): boolean {
  const all = chunkMaskAll(total);
  return masks.every((m) => (m & all) === all);
}

/** Inbox owner (or, for a shared file, a reader) signs each chunk download. */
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
