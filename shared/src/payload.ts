// What is inside an envelope's `ct`. Phase 2: UTF-8 JSON, base64url.
// Phase 3 encrypts exactly these bytes; the structure stays the same.

import { MAX_TEXT_BYTES } from './protocol.ts';
import { cleanName, MAX_NAME_CHARS } from './membership.ts';
import { fromB64url, fromUtf8, toB64url, utf8 } from './bytes.ts';

export interface TextPayload {
  t: 'text';
  text: string;
  /** Sender's display name, so a first message can introduce them. Untrusted. */
  name: string;
}

export type Payload = TextPayload;

export function encodePayload(p: Payload): Uint8Array {
  return utf8(JSON.stringify(p));
}

export function decodePayload(bytes: Uint8Array): Payload | null {
  let x: unknown;
  try {
    x = JSON.parse(fromUtf8(bytes));
  } catch {
    return null;
  }
  if (typeof x !== 'object' || x === null) return null;
  const o = x as Record<string, unknown>;
  if (o.t !== 'text' || typeof o.text !== 'string' || typeof o.name !== 'string') return null;
  if (o.text.length === 0 || utf8(o.text).length > MAX_TEXT_BYTES) return null;
  if (o.name.length > MAX_NAME_CHARS * 4) return null;
  return { t: 'text', text: o.text, name: cleanName(o.name) };
}

/** Phase 2 transport encoding (no encryption yet). */
export const payloadToCt = (p: Payload): string => toB64url(encodePayload(p));
export function ctToPayload(ct: string): Payload | null {
  const b = fromB64url(ct);
  return b ? decodePayload(b) : null;
}
