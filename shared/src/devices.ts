// Multi-device (same account key on several devices) and Web Push.
//
// Each device has a random id. The inbox keeps a message until every known
// device has acked it, and each device can register one push endpoint.
// A new device is linked by a one-time, encrypted "link drop": the old
// device uploads its account + contacts + text history, encrypted with a
// key that only travels in the QR code / link fragment.

import { canonical } from './protocol.ts';

/** 16 random bytes, base64url. Sent in the WS URL as `d`. */
export const DEVICE_RE = /^[A-Za-z0-9_-]{22}$/;

/** Request header on /send: "1" when the message should wake closed apps (texts, media). */
export const PUSH_HEADER = 'Cha7-Push';
/** Minimum gap between two pushes to the same device. */
export const PUSH_MIN_GAP_MS = 15_000;
/** Push services a device may register (anything else is refused). */
export const PUSH_HOSTS = [
  /^fcm\.googleapis\.com$/,
  /^updates\.push\.services\.mozilla\.com$/,
  /^[a-z0-9.-]+\.push\.services\.mozilla\.com$/,
  /^web\.push\.apple\.com$/,
  /^[a-z0-9.-]+\.push\.apple\.com$/,
  /^[a-z0-9.-]+\.notify\.windows\.com$/,
];
/** Devices not seen for this long are forgotten (they stop holding messages). */
export const DEVICE_STALE_MS = 30 * 24 * 60 * 60 * 1000;

export interface DeviceInfo {
  id: string;
  added: number;
  seen: number;
  push: boolean;
}

// ---------- Link drop ----------

export const CTX_LINK_PUT = 'cha7-linkput-v1';
export const CTX_LINK_AEAD = 'cha7-link-v1';
export const LINK_PART_BYTES = 1024 * 1024;
export const MAX_LINK_PARTS = 8;
export const LINK_TTL_MS = 10 * 60 * 1000;
/** Link id: 16 random bytes; key: 32 bytes. Both base64url. */
export const LINK_ID_RE = /^[A-Za-z0-9_-]{22}$/;
export const LINK_KEY_RE = /^[A-Za-z0-9_-]{43}$/;

export function linkPutSigningBytes(id: string, part: number, total: number, ts: number, bodyHash: string): Uint8Array {
  return canonical(CTX_LINK_PUT, [id, String(part), String(total), String(ts), bodyHash]);
}

export function linkAD(id: string): Uint8Array {
  return canonical(CTX_LINK_AEAD, [id]);
}
