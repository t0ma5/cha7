// Frames on a P2P chat's data channel: small JSON, text only.
//   {t:'msg', id, text, ts}   one message
//   {t:'end'}                 the other side closed the chat
// Pure functions, so the checks can be unit-tested without WebRTC.

import { MAX_TEXT_BYTES, MSG_ID_RE, utf8 } from '@cha7/shared';

export type P2pFrame = { t: 'msg'; id: string; text: string; ts: number } | { t: 'end' };

/** Room for a 10 KB text after JSON escaping; well under what browsers carry in one data-channel message. */
export const P2P_MAX_FRAME_CHARS = 32 * 1024;

/** The frame as sent, or null if it can't go (empty, over the text limit, or too big once escaped). */
export function encodeFrame(f: P2pFrame): string | null {
  if (f.t === 'msg') {
    const n = utf8(f.text).length;
    if (n === 0 || n > MAX_TEXT_BYTES) return null;
  }
  const s = JSON.stringify(f);
  return s.length <= P2P_MAX_FRAME_CHARS ? s : null;
}

/** Strict check of a received frame. Anything else (binary, oversize, malformed) is null and ignored. */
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
  if (o.t !== 'msg') return null;
  if (typeof o.id !== 'string' || !MSG_ID_RE.test(o.id)) return null;
  if (typeof o.text !== 'string' || o.text.length === 0 || utf8(o.text).length > MAX_TEXT_BYTES) return null;
  if (typeof o.ts !== 'number' || !Number.isSafeInteger(o.ts) || o.ts <= 0) return null;
  return { t: 'msg', id: o.id, text: o.text, ts: o.ts };
}
