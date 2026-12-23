// Encrypting a file for sending: a fresh key per file, chunks of CHUNK_BYTES.
// Pure (no network, no browser APIs), so the command-line sender (cli/) uses
// the very same code as the app. Upload and download are in media.ts.

import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { CHUNK_BYTES, MAX_MEDIA_BYTES, blobAD, blobKey, chunkNonce, fromB64url, randomBytes, toB64url, type BlobRef } from '@cha7/shared';

/**
 * The id a received message's file is stored under on this device. A row has
 * exactly one (its chat and its message id name it), and two rows never share
 * one. Keyed with a value only this device has (`salt`). Shaped like any
 * file id.
 */
export function localFileId(salt: Uint8Array, peer: string, id: string): string {
  return toB64url(hmac(sha256, salt, new TextEncoder().encode(`${peer}\n${id}`)).subarray(0, 16));
}

/** A fresh id, key and nonce prefix for a file of `size` bytes. */
export function newBlobRef(size: number): BlobRef {
  if (size <= 0 || size > MAX_MEDIA_BYTES) throw new Error(`File is empty or over ${MAX_MEDIA_BYTES / 1048576} MB.`);
  return {
    id: toB64url(randomBytes(16)),
    key: toB64url(randomBytes(32)),
    nb: toB64url(randomBytes(16)),
    n: Math.ceil(size / CHUNK_BYTES),
    size,
  };
}

/**
 * Encrypts a file into chunks. Deterministic for a given ref and content, so
 * a retry after a crash re-creates exactly the same chunks (no nonce reuse
 * with different data).
 */
export function encryptChunks(ref: BlobRef, bytes: Uint8Array): Uint8Array[] {
  const key = fromB64url(ref.key);
  const prefix = fromB64url(ref.nb);
  if (!key || !prefix || bytes.length !== ref.size) throw new Error('File changed since it was queued.');
  const chunks: Uint8Array[] = [];
  for (let i = 0; i < ref.n; i++) {
    const part = bytes.subarray(i * CHUNK_BYTES, (i + 1) * CHUNK_BYTES);
    chunks.push(xchacha20poly1305(key, chunkNonce(prefix, i), blobAD(blobKey(ref), i, ref.n)).encrypt(part));
  }
  return chunks;
}
