// Wire protocol for cha7. Shared by the client, the Pages Function and the
// inbox Worker. Pure functions only: no crypto library, no runtime APIs
// beyond TextEncoder/atob/btoa.

import { concat, utf8 } from './bytes.ts';

export const PROTOCOL_VERSION = 1;

/** Signature contexts. Every signature is over context + canonical fields,
 *  so an auth signature can never be replayed as a message signature. */
export const CTX_AUTH = 'cha7-auth-v1';
export const CTX_MSG = 'cha7-msg-v1';

/** Ed25519 public key, 32 bytes as base64url (43 chars). Also the inbox id. */
export const PUBKEY_RE = /^[A-Za-z0-9_-]{43}$/;
/** Message id, 16 random bytes as base64url (22 chars). */
export const MSG_ID_RE = /^[A-Za-z0-9_-]{22}$/;
/** Auth nonce, 16 random bytes as base64url (22 chars). */
export const NONCE16_RE = MSG_ID_RE;
/** Ed25519 signature, 64 bytes as base64url (86 chars). */
export const SIG_RE = /^[A-Za-z0-9_-]{86}$/;
/** XChaCha20 nonce, 24 bytes as base64url (32 chars). */
export const NONCE24_RE = /^[A-Za-z0-9_-]{32}$/;

export const MAX_TEXT_BYTES = 10 * 1024;
/** Hard cap on an HTTP body, checked before parsing. Room for a 10 KB text
 *  after encryption + base64url + envelope fields. */
export const MAX_BODY_BYTES = 24 * 1024;
/** Max length of the base64url ciphertext field. */
export const MAX_CT_CHARS = 20 * 1024;
/** Allowed clock skew for auth tokens. */
export const AUTH_SKEW_MS = 2 * 60 * 1000;
/** Undelivered messages are deleted after this. */
export const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
/** Envelopes dated further in the future than this are rejected. */
export const MAX_FUTURE_MS = 10 * 60 * 1000;

/**
 * Canonical, unambiguous encoding: each part is a 4-byte big-endian length
 * followed by its UTF-8 bytes. The context is the first part.
 */
export function canonical(context: string, fields: string[]): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const f of [context, ...fields]) {
    const b = utf8(f);
    const len = new Uint8Array(4);
    new DataView(len.buffer).setUint32(0, b.length, false);
    parts.push(len, b);
  }
  return concat(parts);
}

// ---------- WebSocket auth ----------

/**
 * The client opens `GET /inbox/<pubkey>/ws?ts=<ms>&n=<nonce>&s=<sig>`.
 * The signature covers the inbox, the page Origin (taken from the request
 * header on the server, so it cannot be swapped), the timestamp and a
 * single-use nonce. Browsers cannot set headers on a WebSocket, hence the URL.
 */
export function authSigningBytes(inbox: string, origin: string, ts: number, nonce: string): Uint8Array {
  return canonical(CTX_AUTH, [inbox, origin, String(ts), nonce]);
}

// ---------- Envelope ----------

export interface Envelope {
  v: number;
  /** 16 random bytes, base64url. Unique per sender. */
  id: string;
  /** Sender Ed25519 pubkey. */
  from: string;
  /** Recipient Ed25519 pubkey (= inbox id). */
  to: string;
  /** Sender clock, ms since epoch. */
  ts: number;
  /** AEAD nonce, base64url (24 bytes). */
  nonce: string;
  /** Ciphertext, base64url. Phase 0: UTF-8 plaintext, see README. */
  ct: string;
  /** Ed25519 signature over envelopeSigningBytes, base64url. */
  sig: string;
}

export type UnsignedEnvelope = Omit<Envelope, 'sig'>;

/** Everything except the signature is covered, including `to`. */
export function envelopeSigningBytes(e: UnsignedEnvelope): Uint8Array {
  return canonical(CTX_MSG, [String(e.v), e.id, e.from, e.to, String(e.ts), e.nonce, e.ct]);
}

/** Strict shape check. Returns a clean copy or null. */
export function parseEnvelope(x: unknown): Envelope | null {
  if (typeof x !== 'object' || x === null) return null;
  const o = x as Record<string, unknown>;
  const keys = Object.keys(o);
  if (keys.length !== 8) return null;
  const { v, id, from, to, ts, nonce, ct, sig } = o;
  if (v !== PROTOCOL_VERSION) return null;
  if (typeof id !== 'string' || !MSG_ID_RE.test(id)) return null;
  if (typeof from !== 'string' || !PUBKEY_RE.test(from)) return null;
  if (typeof to !== 'string' || !PUBKEY_RE.test(to)) return null;
  if (typeof ts !== 'number' || !Number.isSafeInteger(ts) || ts <= 0) return null;
  if (typeof nonce !== 'string' || !NONCE24_RE.test(nonce)) return null;
  if (typeof ct !== 'string' || ct.length === 0 || ct.length > MAX_CT_CHARS || !/^[A-Za-z0-9_-]+$/.test(ct)) return null;
  if (typeof sig !== 'string' || !SIG_RE.test(sig)) return null;
  return { v, id, from, to, ts, nonce, ct, sig };
}

// ---------- WebSocket frames ----------

/** Server -> client. */
export type ServerFrame =
  | { t: 'msgs'; envs: Envelope[] }
  | { t: 'error'; code: string };

/** Client -> server. Acks delete delivered messages from the inbox. */
export type ClientFrame = { t: 'ack'; keys: { from: string; id: string }[] };

export const MAX_ACK_KEYS = 500;

export function parseClientFrame(raw: string): ClientFrame | null {
  let x: unknown;
  try {
    x = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof x !== 'object' || x === null) return null;
  const o = x as Record<string, unknown>;
  if (o.t !== 'ack' || !Array.isArray(o.keys) || o.keys.length > MAX_ACK_KEYS) return null;
  const keys: { from: string; id: string }[] = [];
  for (const k of o.keys) {
    if (typeof k !== 'object' || k === null) return null;
    const { from, id } = k as Record<string, unknown>;
    if (typeof from !== 'string' || !PUBKEY_RE.test(from)) return null;
    if (typeof id !== 'string' || !MSG_ID_RE.test(id)) return null;
    keys.push({ from, id });
  }
  return { t: 'ack', keys };
}

export const API_ACTIONS = ['bootstrap', 'join', 'invite'] as const;
export type ApiAction = (typeof API_ACTIONS)[number];

/** /api/<action> path check, used by the Pages Function. */
export function parseApiPath(segments: string[]): ApiAction | null {
  if (segments.length !== 1) return null;
  return (API_ACTIONS as readonly string[]).includes(segments[0]) ? (segments[0] as ApiAction) : null;
}

/** Path check used by the Pages Function before any DO is touched. */
export function parseInboxPath(segments: string[]): { inbox: string; action: 'ws' | 'send' } | null {
  if (segments.length !== 2) return null;
  const [inbox, action] = segments;
  if (!PUBKEY_RE.test(inbox)) return null;
  if (action !== 'ws' && action !== 'send') return null;
  return { inbox, action };
}
