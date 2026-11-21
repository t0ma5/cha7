// Frames on a P2P chat's data channel.
//   {t:'msg', id, text, ts}                              one text message
//   {t:'file', id, kind, mime, size, name, w?, h?, dur?} a file starts; its bytes
//                                                        follow as binary frames
//   <binary, up to 16 KB>                                the next bytes of that file
//   {t:'end'}                                            the other side closed the chat
// One file at a time per side, so binary frames always belong to the last
// `file` frame. Pure functions, so the checks can be unit-tested without WebRTC.

import { AUDIO_MIMES, IMAGE_MIMES, MAX_TEXT_BYTES, MSG_ID_RE, utf8 } from '@cha7/shared';

export type P2pFileKind = 'image' | 'audio' | 'file';

/** Announces a file. `mime` is from a fixed list per kind; `name` is cleaned on both sides. */
export interface P2pFileHead {
  t: 'file';
  id: string;
  kind: P2pFileKind;
  mime: string;
  /** Bytes that follow. */
  size: number;
  name: string;
  /** Image size in px. */
  w?: number;
  h?: number;
  /** Audio length in seconds. */
  dur?: number;
}

export type P2pFrame = { t: 'msg'; id: string; text: string; ts: number } | P2pFileHead | { t: 'end' };

/** Room for a 10 KB text after JSON escaping; well under what browsers carry in one data-channel message. */
export const P2P_MAX_FRAME_CHARS = 32 * 1024;
export const P2P_MAX_FILE_BYTES = 25 * 1024 * 1024;
/** One binary frame: small enough for every browser's data channel. */
export const P2P_CHUNK_BYTES = 16 * 1024;
export const P2P_MAX_NAME_CHARS = 120;
/** Any "other file": never shown, only saved, so the browser is told nothing about what it is. */
export const P2P_FILE_MIME = 'application/octet-stream';

/**
 * A file name safe to show and to save under: no folders, no control or
 * invisible characters (line breaks, text-direction tricks), nothing Windows
 * refuses, at most 120 characters (the extension is kept).
 */
export function cleanFileName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  const s = base
    .replace(/[\p{Cc}\p{Cf}]/gu, '')
    .replace(/[<>:"|?*]/g, '_')
    .trim()
    .replace(/^\.+/, '');
  const chars = [...s];
  if (chars.length === 0) return 'file';
  if (chars.length <= P2P_MAX_NAME_CHARS) return s;
  const dot = s.lastIndexOf('.');
  const ext = dot > 0 ? [...s.slice(dot)] : [];
  if (ext.length < 2 || ext.length > 12) return chars.slice(0, P2P_MAX_NAME_CHARS).join('');
  return chars.slice(0, P2P_MAX_NAME_CHARS - ext.length).join('') + ext.join('');
}

const isInt = (x: unknown, min: number, max: number): x is number => typeof x === 'number' && Number.isInteger(x) && x >= min && x <= max;

/** Strict check of a file header (sent or received); the name comes back cleaned. null if anything is off. */
export function fileHead(o: Record<string, unknown>): P2pFileHead | null {
  if (typeof o.id !== 'string' || !MSG_ID_RE.test(o.id)) return null;
  if (o.kind !== 'image' && o.kind !== 'audio' && o.kind !== 'file') return null;
  const mimes: readonly string[] = o.kind === 'image' ? IMAGE_MIMES : o.kind === 'audio' ? AUDIO_MIMES : [P2P_FILE_MIME];
  if (typeof o.mime !== 'string' || !mimes.includes(o.mime)) return null;
  if (!isInt(o.size, 1, P2P_MAX_FILE_BYTES)) return null;
  if (typeof o.name !== 'string' || o.name.length > 1000) return null;
  const image = o.kind === 'image';
  if (o.w !== undefined && !(image && isInt(o.w, 1, 20000))) return null;
  if (o.h !== undefined && !(image && isInt(o.h, 1, 20000))) return null;
  if (o.dur !== undefined && !(o.kind === 'audio' && isInt(o.dur, 0, 24 * 3600))) return null;
  return {
    t: 'file', id: o.id, kind: o.kind, mime: o.mime, size: o.size, name: cleanFileName(o.name),
    ...(o.w !== undefined ? { w: o.w } : {}),
    ...(o.h !== undefined ? { h: o.h } : {}),
    ...(o.dur !== undefined ? { dur: o.dur } : {}),
  };
}

/** The frame as sent, or null if it can't go (empty, over a limit, a type not allowed, or too big once escaped). */
export function encodeFrame(f: P2pFrame): string | null {
  let out: P2pFrame | null = f;
  if (f.t === 'msg') {
    const n = utf8(f.text).length;
    if (n === 0 || n > MAX_TEXT_BYTES) return null;
  } else if (f.t === 'file') {
    out = fileHead({ ...f });
    if (!out) return null;
  }
  const s = JSON.stringify(out);
  return s.length <= P2P_MAX_FRAME_CHARS ? s : null;
}

/** Strict check of a received text frame. Anything else (binary, oversize, malformed) is null and ignored. */
export function parseFrame(data: unknown): P2pFrame | null {
  if (typeof data !== 'string' || data.length > P2P_MAX_FRAME_CHARS) return null;
  let x: unknown;
  try {
    x = JSON.parse(data);
  } catch {
    return null;
  }
  if (typeof x !== 'object' || x === null) return null;
  const o = x as Record<string, unknown>;
  if (o.t === 'end') return { t: 'end' };
  if (o.t === 'file') return fileHead(o);
  if (o.t !== 'msg') return null;
  if (typeof o.id !== 'string' || !MSG_ID_RE.test(o.id)) return null;
  if (typeof o.text !== 'string' || o.text.length === 0 || utf8(o.text).length > MAX_TEXT_BYTES) return null;
  if (typeof o.ts !== 'number' || !Number.isSafeInteger(o.ts) || o.ts <= 0) return null;
  return { t: 'msg', id: o.id, text: o.text, ts: o.ts };
}

/**
 * Puts a received file together: the announced size is set aside once, the
 * binary frames fill it in order. A frame that is empty, over 16 KB or past
 * the announced size is 'bad': the file is dropped.
 */
export class FileAssembler {
  readonly head: P2pFileHead;
  readonly bytes: Uint8Array<ArrayBuffer>;
  got = 0;

  constructor(head: P2pFileHead) {
    this.head = head;
    this.bytes = new Uint8Array(head.size);
  }

  add(chunk: ArrayBuffer): 'more' | 'done' | 'bad' {
    const n = chunk.byteLength;
    if (n === 0 || n > P2P_CHUNK_BYTES || this.got + n > this.head.size) return 'bad';
    this.bytes.set(new Uint8Array(chunk), this.got);
    this.got += n;
    return this.got === this.head.size ? 'done' : 'more';
  }
}
