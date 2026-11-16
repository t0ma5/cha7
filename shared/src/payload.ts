// What is inside an envelope's ciphertext: UTF-8 JSON.

import { MAX_PAYLOAD_BYTES, MAX_TEXT_BYTES, MSG_ID_RE } from './protocol.ts';
import { cleanName, MAX_NAME_CHARS } from './membership.ts';
import { fromUtf8, utf8 } from './bytes.ts';

export interface TextPayload {
  t: 'text';
  text: string;
  /** Sender's display name, so a first message can introduce them. Untrusted. */
  name: string;
}

/** Ticks: the recipient tells the sender which message ids arrived / were read. */
export interface ReceiptPayload {
  t: 'receipt';
  kind: 'delivered' | 'read';
  ids: string[];
}

export type Payload = TextPayload | ReceiptPayload;

export const MAX_RECEIPT_IDS = 100;

export function encodePayload(p: Payload): Uint8Array {
  const b = utf8(JSON.stringify(p));
  if (b.length > MAX_PAYLOAD_BYTES) throw new Error('Message is too long.');
  return b;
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
    return { t: 'text', text: o.text, name: cleanName(o.name) };
  }
  if (o.t === 'receipt') {
    if (o.kind !== 'delivered' && o.kind !== 'read') return null;
    if (!Array.isArray(o.ids) || o.ids.length === 0 || o.ids.length > MAX_RECEIPT_IDS) return null;
    for (const id of o.ids) if (typeof id !== 'string' || !MSG_ID_RE.test(id)) return null;
    return { t: 'receipt', kind: o.kind, ids: o.ids as string[] };
  }
  return null;
}
