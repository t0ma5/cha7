// What is inside an envelope's ciphertext: UTF-8 JSON.

import { MAX_PAYLOAD_BYTES, MAX_TEXT_BYTES, MSG_ID_RE, PUBKEY_RE } from './protocol.ts';
import { cleanName, MAX_NAME_CHARS } from './membership.ts';
import { fromUtf8, utf8 } from './bytes.ts';
import { BLOB_ID_RE, MAX_CHUNKS, MAX_MEDIA_BYTES } from './blob.ts';

/** A quoted message (reply). The snippet travels along, so it shows even if the original is gone. */
export interface Quote {
  id: string;
  /** Public key of whoever wrote the quoted message. */
  author: string;
  kind: 'text' | 'image' | 'audio';
  /** First characters of the quoted text or caption. */
  snippet: string;
}

export interface TextPayload {
  t: 'text';
  text: string;
  /** Sender's display name, so a first message can introduce them. Untrusted. */
  name: string;
  reply?: Quote;
}

/** Encrypted file stored in the recipient's inbox, in chunks. The key travels only here (E2EE). */
export interface BlobRef {
  id: string;
  /** XChaCha20-Poly1305 key, 32 bytes base64url. */
  key: string;
  /** 16-byte nonce prefix, base64url; chunk i uses prefix || u64be(i). */
  nb: string;
  /** Number of chunks. */
  n: number;
  /** Plaintext size in bytes. */
  size: number;
}

export interface MediaPayload {
  t: 'media';
  kind: 'image' | 'audio';
  name: string;
  blob: BlobRef;
  mime: string;
  /** Image size in px. */
  w?: number;
  h?: number;
  /** Audio length in seconds. */
  dur?: number;
  /** Tiny JPEG preview, base64url (images only). */
  thumb?: string;
  /** Original file name (audio files). */
  fname?: string;
  caption?: string;
  reply?: Quote;
}

/** Change the text of one of my earlier messages (or its caption). */
export interface EditPayload {
  t: 'edit';
  id: string;
  text: string;
}

/** Ask the other side to remove one of my earlier messages. */
export interface DeletePayload {
  t: 'delete';
  id: string;
}

/** Ticks: the recipient tells the sender which message ids arrived / were read. */
export interface ReceiptPayload {
  t: 'receipt';
  kind: 'delivered' | 'read';
  ids: string[];
}

export type Payload = TextPayload | MediaPayload | EditPayload | DeletePayload | ReceiptPayload;

export const MAX_RECEIPT_IDS = 100;
export const MAX_SNIPPET_CHARS = 200;
export const MAX_CAPTION_BYTES = 2 * 1024;
export const MAX_THUMB_CHARS = 8 * 1024;
/** Edit and delete-for-everyone windows (WhatsApp-like). Checked by both sides. */
export const EDIT_WINDOW_MS = 15 * 60 * 1000;
export const DELETE_WINDOW_MS = 2 * 24 * 60 * 60 * 1000;

/** Only these types are ever turned into blob: URLs (never HTML, SVG or scripts). */
export const IMAGE_MIMES = ['image/webp', 'image/jpeg', 'image/png'] as const;
export const AUDIO_MIMES = [
  'audio/webm', 'audio/ogg', 'audio/mp4', 'audio/mpeg', 'audio/aac', 'audio/wav', 'audio/x-m4a', 'audio/flac',
] as const;

export function encodePayload(p: Payload): Uint8Array {
  const b = utf8(JSON.stringify(p));
  if (b.length > MAX_PAYLOAD_BYTES) throw new Error('Message is too long.');
  return b;
}

const B64 = /^[A-Za-z0-9_-]*$/;
const isStr = (x: unknown, max: number): x is string => typeof x === 'string' && x.length <= max;
const isNum = (x: unknown, max: number): x is number => typeof x === 'number' && Number.isFinite(x) && x >= 0 && x <= max;

function parseQuote(x: unknown): Quote | undefined | null {
  if (x === undefined) return undefined;
  if (typeof x !== 'object' || x === null) return null;
  const q = x as Record<string, unknown>;
  if (typeof q.id !== 'string' || !MSG_ID_RE.test(q.id)) return null;
  if (typeof q.author !== 'string' || !PUBKEY_RE.test(q.author)) return null;
  if (q.kind !== 'text' && q.kind !== 'image' && q.kind !== 'audio') return null;
  if (!isStr(q.snippet, MAX_SNIPPET_CHARS)) return null;
  return { id: q.id, author: q.author, kind: q.kind, snippet: q.snippet };
}

function parseBlob(x: unknown): BlobRef | null {
  if (typeof x !== 'object' || x === null) return null;
  const b = x as Record<string, unknown>;
  if (typeof b.id !== 'string' || !BLOB_ID_RE.test(b.id)) return null;
  if (typeof b.key !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(b.key)) return null;
  if (typeof b.nb !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(b.nb)) return null;
  if (!Number.isInteger(b.n) || (b.n as number) < 1 || (b.n as number) > MAX_CHUNKS) return null;
  if (!Number.isInteger(b.size) || (b.size as number) < 1 || (b.size as number) > MAX_MEDIA_BYTES) return null;
  return { id: b.id, key: b.key, nb: b.nb, n: b.n as number, size: b.size as number };
}

export function decodePayload(bytes: Uint8Array): Payload | null {
  if (bytes.length > MAX_PAYLOAD_BYTES) return null;
  let x: unknown;
  try {
    x = JSON.parse(fromUtf8(bytes));
  } catch {
    return null;
  }
  if (typeof x !== 'object' || x === null) return null;
  const o = x as Record<string, unknown>;
  if (o.t === 'text') {
    if (typeof o.text !== 'string' || typeof o.name !== 'string') return null;
    if (o.text.length === 0 || utf8(o.text).length > MAX_TEXT_BYTES) return null;
    if (o.name.length > MAX_NAME_CHARS * 4) return null;
    const reply = parseQuote(o.reply);
    if (reply === null) return null;
    return { t: 'text', text: o.text, name: cleanName(o.name), ...(reply ? { reply } : {}) };
  }
  if (o.t === 'media') {
    if (o.kind !== 'image' && o.kind !== 'audio') return null;
    if (typeof o.name !== 'string' || o.name.length > MAX_NAME_CHARS * 4) return null;
    const blob = parseBlob(o.blob);
    if (!blob) return null;
    const mimes: readonly string[] = o.kind === 'image' ? IMAGE_MIMES : AUDIO_MIMES;
    if (typeof o.mime !== 'string' || !mimes.includes(o.mime)) return null;
    if (o.w !== undefined && !isNum(o.w, 20000)) return null;
    if (o.h !== undefined && !isNum(o.h, 20000)) return null;
    if (o.dur !== undefined && !isNum(o.dur, 24 * 3600)) return null;
    if (o.thumb !== undefined && (!isStr(o.thumb, MAX_THUMB_CHARS) || !B64.test(o.thumb))) return null;
    if (o.fname !== undefined && !isStr(o.fname, 200)) return null;
    if (o.caption !== undefined && (typeof o.caption !== 'string' || utf8(o.caption).length > MAX_CAPTION_BYTES)) return null;
    const reply = parseQuote(o.reply);
    if (reply === null) return null;
    return {
      t: 'media', kind: o.kind, name: cleanName(o.name), blob, mime: o.mime,
      ...(o.w !== undefined ? { w: o.w as number } : {}),
      ...(o.h !== undefined ? { h: o.h as number } : {}),
      ...(o.dur !== undefined ? { dur: o.dur as number } : {}),
      ...(o.thumb !== undefined ? { thumb: o.thumb as string } : {}),
      ...(o.fname !== undefined ? { fname: (o.fname as string).replace(/[\p{Cc}\p{Cf}]/gu, '') } : {}),
      ...(o.caption ? { caption: o.caption as string } : {}),
      ...(reply ? { reply } : {}),
    };
  }
  if (o.t === 'edit') {
    if (typeof o.id !== 'string' || !MSG_ID_RE.test(o.id)) return null;
    if (typeof o.text !== 'string' || utf8(o.text).length > MAX_TEXT_BYTES) return null;
    return { t: 'edit', id: o.id, text: o.text };
  }
  if (o.t === 'delete') {
    if (typeof o.id !== 'string' || !MSG_ID_RE.test(o.id)) return null;
    return { t: 'delete', id: o.id };
  }
  if (o.t === 'receipt') {
    if (o.kind !== 'delivered' && o.kind !== 'read') return null;
    if (!Array.isArray(o.ids) || o.ids.length === 0 || o.ids.length > MAX_RECEIPT_IDS) return null;
    for (const id of o.ids) if (typeof id !== 'string' || !MSG_ID_RE.test(id)) return null;
    return { t: 'receipt', kind: o.kind, ids: o.ids as string[] };
  }
  return null;
}
