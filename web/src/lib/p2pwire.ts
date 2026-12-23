// Frames on a P2P chat's data channel.
//   {t:'msg', id, text, ts, re?}                         one text message; `re`: the id of the message it replies to
//   {t:'file', id, kind, mime, size, name, w?, h?, dur?, wave?, re?}
//                                                        a file starts (kind: image, audio, video or file); its bytes
//                                                        follow as binary frames. `wave`: a recorded voice note's waveform
//   <binary, up to 16 KB>                                the next bytes of that file
//   {t:'ack', id}                                        that message arrived (a file: all of it)
//   {t:'react', id, e}                                   my reaction to that message (one emoji, shared/src/emoji.ts); '' takes it back
//   {t:'end'}                                            the other side closed the chat
// One file at a time per side, so binary frames always belong to the last
// `file` frame. Pure functions, so the checks can be unit-tested without WebRTC.

import { AUDIO_MIMES, FILE_MIME, IMAGE_MIMES, MAX_FILE_NAME_CHARS, MAX_TEXT_BYTES, MAX_VIDEO_SIDE, MSG_ID_RE, VIDEO_MIMES, cleanFileName, isReaction, isWave, reactionOf, utf8, type Reaction } from '@cha7/shared';

export type P2pFileKind = 'image' | 'audio' | 'video' | 'file';

/** Announces a file. `mime` is from a fixed list per kind; `name` is cleaned on both sides. */
export interface P2pFileHead {
  t: 'file';
  id: string;
  kind: P2pFileKind;
  mime: string;
  /** Bytes that follow. */
  size: number;
  name: string;
  /** Image or video size in px (a video always has both). */
  w?: number;
  h?: number;
  /** Audio or video length in seconds. */
  dur?: number;
  /** A recorded voice note's waveform (audio only; see WAVE_BARS in shared/src/payload.ts). */
  wave?: string;
  /** Id of the message this one replies to. */
  re?: string;
}

export type P2pFrame =
  | { t: 'msg'; id: string; text: string; ts: number; re?: string }
  | P2pFileHead
  | { t: 'ack'; id: string }
  | { t: 'react'; id: string; e: Reaction | '' }
  | { t: 'end' };

/** Room for a 10 KB text after JSON escaping; well under what browsers carry in one data-channel message. */
export const P2P_MAX_FRAME_CHARS = 32 * 1024;
export const P2P_MAX_FILE_BYTES = 25 * 1024 * 1024;
/** One binary frame: small enough for every browser's data channel. */
export const P2P_CHUNK_BYTES = 16 * 1024;
// The name rules and the "other file" type are shared with normal chats (shared/src/filename.ts).
export const P2P_MAX_NAME_CHARS = MAX_FILE_NAME_CHARS;
export const P2P_FILE_MIME = FILE_MIME;
export { cleanFileName };

const isInt = (x: unknown, min: number, max: number): x is number => typeof x === 'number' && Number.isInteger(x) && x >= min && x <= max;
const isId = (x: unknown): x is string => typeof x === 'string' && MSG_ID_RE.test(x);
/** A reaction as it arrived: '' (taken back), or the one emoji in its one spelling; null if it is not exactly one emoji (as in the normal chat). */
const parseReaction = (x: unknown): Reaction | '' | null => (x === '' ? '' : reactionOf(x));

/** Strict check of a file header (sent or received); the name comes back cleaned. null if anything is off. */
export function fileHead(o: Record<string, unknown>): P2pFileHead | null {
  if (typeof o.id !== 'string' || !MSG_ID_RE.test(o.id)) return null;
  if (o.kind !== 'image' && o.kind !== 'audio' && o.kind !== 'video' && o.kind !== 'file') return null;
  const mimes: readonly string[] = o.kind === 'image' ? IMAGE_MIMES : o.kind === 'audio' ? AUDIO_MIMES : o.kind === 'video' ? VIDEO_MIMES : [P2P_FILE_MIME];
  if (typeof o.mime !== 'string' || !mimes.includes(o.mime)) return null;
  if (!isInt(o.size, 1, P2P_MAX_FILE_BYTES)) return null;
  if (typeof o.name !== 'string' || o.name.length > 1000) return null;
  const image = o.kind === 'image';
  const video = o.kind === 'video';
  // A video (re-encoded by the sender's app) says its size on screen, within what the app encodes.
  if (video && (!isInt(o.w, 2, MAX_VIDEO_SIDE) || !isInt(o.h, 2, MAX_VIDEO_SIDE))) return null;
  if (o.w !== undefined && !((image || video) && isInt(o.w, 1, 20000))) return null;
  if (o.h !== undefined && !((image || video) && isInt(o.h, 1, 20000))) return null;
  if (o.dur !== undefined && !((o.kind === 'audio' || video) && isInt(o.dur, 0, 24 * 3600))) return null;
  if (o.wave !== undefined && !(o.kind === 'audio' && isWave(o.wave))) return null;
  if (o.re !== undefined && (!isId(o.re) || o.re === o.id)) return null;
  return {
    t: 'file', id: o.id, kind: o.kind, mime: o.mime, size: o.size, name: cleanFileName(o.name),
    ...(o.w !== undefined ? { w: o.w } : {}),
    ...(o.h !== undefined ? { h: o.h } : {}),
    ...(o.dur !== undefined ? { dur: o.dur } : {}),
    ...(o.wave !== undefined ? { wave: o.wave } : {}),
    ...(o.re !== undefined ? { re: o.re } : {}),
  };
}

/** The frame as sent, or null if it can't go (empty, over a limit, a type not allowed, or too big once escaped). */
export function encodeFrame(f: P2pFrame): string | null {
  let out: P2pFrame | null = f;
  if (f.t === 'msg') {
    const n = utf8(f.text).length;
    if (n === 0 || n > MAX_TEXT_BYTES) return null;
    if (f.re !== undefined && (!isId(f.re) || f.re === f.id)) return null;
  } else if (f.t === 'file') {
    out = fileHead({ ...f });
    if (!out) return null;
  } else if (f.t === 'ack') {
    if (!isId(f.id)) return null;
  } else if (f.t === 'react') {
    if (!isId(f.id) || !isReaction(f.e)) return null;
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
  if (o.t === 'ack') return isId(o.id) ? { t: 'ack', id: o.id } : null;
  if (o.t === 'react') {
    const e = parseReaction(o.e);
    return isId(o.id) && e !== null ? { t: 'react', id: o.id, e } : null;
  }
  if (o.t !== 'msg') return null;
  if (typeof o.id !== 'string' || !MSG_ID_RE.test(o.id)) return null;
  if (typeof o.text !== 'string' || o.text.length === 0 || utf8(o.text).length > MAX_TEXT_BYTES) return null;
  if (typeof o.ts !== 'number' || !Number.isSafeInteger(o.ts) || o.ts <= 0) return null;
  if (o.re !== undefined && (!isId(o.re) || o.re === o.id)) return null;
  return { t: 'msg', id: o.id, text: o.text, ts: o.ts, ...(o.re !== undefined ? { re: o.re } : {}) };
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
