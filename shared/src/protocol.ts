// Wire protocol for cha7. Shared by the client, the Pages Function and the
// inbox Worker. Pure functions only: no crypto library, no runtime APIs
// beyond TextEncoder/atob/btoa.

import { concat, utf8 } from './bytes.ts';
import { HANDOFF_EPOCH, MAX_RKEYS, MCT_RE, MKEY_RE, XKEY_RE, epochOf, parseRkey, rkeyExpiry, type Rkey, type RkeyState } from './rkey.ts';

/**
 * v4: hybrid. Sealed with a one-time X25519 key of the sender and an
 * ML-KEM-768 encapsulation, both to the recipient's rotating keys (forward
 * secrecy, see rkey.ts): an envelope recorded today stays shut for a quantum
 * computer too. v3 (X25519 only), v2 (one static key per pair) and v1
 * (plaintext) are rejected.
 */
export const PROTOCOL_VERSION = 4;

/** Signature contexts. Every signature is over context + canonical fields,
 *  so an auth signature can never be replayed as a message signature. */
export const CTX_AUTH = 'cha7-auth-v1';
export const CTX_MSG = 'cha7-msg-v1';
/** Associated data for message encryption. */
export const CTX_AEAD = 'cha7-aead-v4';
/** HKDF info prefix for the per-message key. */
export const CTX_KDF = 'cha7-msgkey-v4';

/** Ed25519 public key, 32 bytes as base64url (43 chars). Also the inbox id. */
export const PUBKEY_RE = /^[A-Za-z0-9_-]{43}$/;
/** Message id, 16 random bytes as base64url (22 chars). */
export const MSG_ID_RE = /^[A-Za-z0-9_-]{22}$/;
/** Auth nonce, 16 random bytes as base64url (22 chars). */
export const NONCE16_RE = MSG_ID_RE;
/** Ed25519 signature, 64 bytes as base64url (86 chars). */
export const SIG_RE = /^[A-Za-z0-9_-]{86}$/;
/** A push subscription's public key (P-256, uncompressed: 65 bytes) and auth secret (16 bytes), base64url. */
export const PUSH_P256DH_RE = /^[A-Za-z0-9_-]{87}$/;
export const PUSH_AUTH_RE = /^[A-Za-z0-9_-]{22}$/;

export const MAX_TEXT_BYTES = 10 * 1024;
/** Max encoded payload (JSON) before encryption. JSON escaping can grow text. */
export const MAX_PAYLOAD_BYTES = 14 * 1024;
/** Hard cap on an HTTP body, checked before parsing. Room for a 10 KB text
 *  after encryption + base64url + envelope fields. The largest envelope is
 *  22.8 KB: 19.2 KB of `ct`, 3 KB of ML-KEM (`kc`, `rm`), 0.6 KB for the rest. */
export const MAX_BODY_BYTES = 24 * 1024;
/** One POST may carry several envelopes to the same inbox (a backlog, receipts
 *  with a reply): one request instead of many. */
export const MAX_BATCH = 16;
export const MAX_BATCH_BODY_BYTES = MAX_BATCH * MAX_BODY_BYTES;
/** Max length of the base64url ciphertext field. */
export const MAX_CT_CHARS = 20 * 1024;
/** Allowed clock skew for auth tokens. */
export const AUTH_SKEW_MS = 2 * 60 * 1000;
/** Undelivered messages are deleted after this, at the latest (the admin can set less: `keep` in the hello frame). */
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
  /** Epoch of the recipient's rotating key this is sealed to (0: a key handoff between my own devices). */
  k: number;
  /** The sender's one-time X25519 public key for this envelope, base64url. */
  ek: string;
  /** ML-KEM-768 ciphertext for the recipient's ML-KEM key of epoch `k`, base64url. */
  kc: string;
  /** The sender's own current rotating key (`rk`, X25519, base64url) and its epoch: how a contact learns it without asking the server. */
  re: number;
  rk: string;
  /**
   * The ML-KEM-768 key that goes with `rk`, base64url. It is big (1.6 KB), so
   * it rides along once per contact and epoch, not in every envelope: without
   * it a contact goes on using the keys it holds.
   */
  rm?: string;
  /** XChaCha20-Poly1305 ciphertext of the JSON payload, base64url. */
  ct: string;
  /** Ed25519 signature over envelopeSigningBytes, base64url. */
  sig: string;
}

export type UnsignedEnvelope = Omit<Envelope, 'sig'>;

/** Everything except the signature is covered, including `to`. */
export function envelopeSigningBytes(e: UnsignedEnvelope): Uint8Array {
  return canonical(CTX_MSG, [String(e.v), e.id, e.from, e.to, String(e.ts), String(e.k), e.ek, e.kc, String(e.re), e.rk, e.rm ?? '', e.ct]);
}

export type EnvelopeHeader = Pick<Envelope, 'v' | 'id' | 'from' | 'to' | 'ts' | 'k' | 'ek' | 'kc' | 're' | 'rk' | 'rm'>;

/**
 * Associated data bound into the ciphertext: a message cannot be moved to
 * another sender, recipient, id, time or key, and the sender's rotating keys
 * it announces cannot be swapped.
 */
export function aeadAD(e: EnvelopeHeader): Uint8Array {
  return canonical(CTX_AEAD, [String(e.v), e.id, e.from, e.to, String(e.ts), String(e.k), e.ek, e.kc, String(e.re), e.rk, e.rm ?? '']);
}

/**
 * Is the key an envelope names one a message may still be sealed to? The
 * server refuses the rest (410), so a sender with a wrong clock or a stale
 * key can't leave a message that the recipient has no key for any more.
 * Epoch 0 is a key handoff between devices of one account.
 */
export function envKeyOk(e: Pick<Envelope, 'from' | 'to' | 'k'>, now: number): boolean {
  if (e.k === HANDOFF_EPOCH) return e.from === e.to;
  return e.k <= epochOf(now) + 1 && now < rkeyExpiry(e.k) + MAX_FUTURE_MS;
}

/** Strict shape check. Returns a clean copy or null. */
export function parseEnvelope(x: unknown): Envelope | null {
  if (typeof x !== 'object' || x === null) return null;
  const o = x as Record<string, unknown>;
  const keys = Object.keys(o);
  const { v, id, from, to, ts, k, ek, kc, re, rk, rm, ct, sig } = o;
  if (keys.length !== (rm === undefined ? 12 : 13)) return null;
  if (v !== PROTOCOL_VERSION) return null;
  if (typeof id !== 'string' || !MSG_ID_RE.test(id)) return null;
  if (typeof from !== 'string' || !PUBKEY_RE.test(from)) return null;
  if (typeof to !== 'string' || !PUBKEY_RE.test(to)) return null;
  if (typeof ts !== 'number' || !Number.isSafeInteger(ts) || ts <= 0) return null;
  if (typeof k !== 'number' || !Number.isSafeInteger(k) || k < HANDOFF_EPOCH) return null;
  if (typeof ek !== 'string' || !XKEY_RE.test(ek)) return null;
  if (typeof kc !== 'string' || !MCT_RE.test(kc)) return null;
  if (typeof re!== 'number' || !Number.isSafeInteger(re) || re <= HANDOFF_EPOCH) return null;
  if (typeof rk !== 'string' || !XKEY_RE.test(rk)) return null;
  if (rm !== undefined && (typeof rm !== 'string' || !MKEY_RE.test(rm))) return null;
  if (typeof ct!== 'string' || ct.length === 0 || ct.length > MAX_CT_CHARS || !/^[A-Za-z0-9_-]+$/.test(ct)) return null;
  if (typeof sig !== 'string' || !SIG_RE.test(sig)) return null;
  return { v, id, from, to, ts, k, ek, kc, re, rk, ...(rm === undefined ? {} : { rm }), ct, sig };
}

// ---------- WebSocket frames ----------

/** Server -> client. `hello` comes first on every connect. */
export type ServerFrame =
  /** `ks`: the stored seq of each envelope (0 = pushed live, not stored); echo it in the ack. */
  | { t: 'msgs'; envs: Envelope[]; ks?: number[] }
  /** `maxFile`: largest photo, audio or file this inbox's server accepts, in bytes (admin setting).
   *  `keep`: how long undelivered messages and files wait on the server, in ms (admin setting).
   *  `rk`: what this inbox holds of my rotating keys (null: nothing published yet). */
  | {
      t: 'hello';
      device: string;
      /** `on`: connected right now (`seen` is only written on connect). */
      devices: { id: string; added: number; seen: number; push: boolean; on: boolean }[];
      /** The server forgets a device not seen for this many days (admin setting). */
      forgetDays?: number;
      vapid: string;
      maxFile?: number;
      keep?: number;
      /** Most members a group chat may have, owner included (admin setting). */
      maxGroup?: number;
      rk?: RkeyState | null;
      /** The server's time (ms): the app corrects a wrong device clock with it (clock.ts). */
      now?: number;
    }
  /** Answer to an `rkeys` frame: 200 stored, 409 refused (keys are there already, or differ); `rk` as in hello, after the change. */
  | { t: 'rkeys'; s: number; rk: RkeyState | null }
  | { t: 'error'; code: string }
  /**
   * To my other connected devices when device `id` connects and its "last
   * seen" was rewritten (a new device, or one last seen over an hour ago):
   * their list from `hello` would call it away while it is here. Nothing is
   * read or written for it.
   */
  | { t: 'devseen'; id: string; seen: number }
  /**
   * To a device another device of the account forgot, right before the socket
   * is closed with 4003: the signed statement (an UnlinkProof, devices.ts).
   * The device wipes itself only if it checks out; 4003 alone proves nothing.
   */
  | { t: 'unlinked'; id: string; ts: number; sig: string }
  /** Answer to a `self` frame: HTTP-like status (202 = safely held for my other devices). */
  | { t: 'sent'; id: string; s: number }
  /**
   * Answer to `pushtest`: per device with push set up, the push service's
   * host and its HTTP status (201 = accepted; 0 = not reached; 404/410 = the
   * subscription is gone). `s` 429 = asked too often; no results then.
   */
  | { t: 'pushtest'; s: number; results: { device: string; host: string; status: number }[] };

/**
 * How the inbox treats a sender. Anyone not listed is a stranger (request).
 * `group`: not a contact of the owner, but a member of a group chat the owner
 * is in: treated like `accepted` (no stranger limits). A `group` entry never
 * replaces `accepted` or `blocked`.
 */
export type ContactState = 'accepted' | 'blocked' | 'group';

/**
 * Client -> server.
 * - ack: delete delivered messages from the inbox.
 * - contacts: replace the whole accept/block list (sent on every connect;
 *   the client is the source of truth).
 * - contact: change one entry; state null removes it (back to stranger).
 */
export type ClientFrame =
  | { t: 'ack'; keys: { from: string; id: string; k?: number }[] }
  /** The app went to the background / came back: hidden devices are pushed, and waited for only a short time. */
  | { t: 'away' }
  | { t: 'here' }
  | { t: 'blobdone'; id: string }
  /**
   * This device's Web Push subscription, or (endpoint null) stop pushes.
   * `p256dh`, `auth`: the subscription's public key and auth secret, which
   * the inbox needs to encrypt the one push that has a payload (a call ringing).
   */
  | { t: 'push'; endpoint: string; p256dh: string; auth: string }
  | { t: 'push'; endpoint: null }
  /**
   * Forget another device of this account (it stops holding messages, and
   * wipes itself). `ts`, `sig`: the statement signed by the account key
   * (unlinkSigningBytes in devices.ts) that the forgotten device asks to see.
   */
  | { t: 'unlink'; id: string; ts: number; sig: string }
  /** Send a test push to every device of this account with push set up (a few seconds later). */
  | { t: 'pushtest' }
  | { t: 'contacts'; accepted: string[]; blocked: string[]; group?: string[] }
  | { t: 'contact'; pub: string; state: ContactState | null }
  /** An envelope from me to me (sync for my other devices), over the socket
   *  that is already open instead of a separate HTTP request. `retry`: tried
   *  before (see RETRY_HEADER). */
  | { t: 'self'; env: Envelope; retry?: true }
  /**
   * Publishes signed rotating keys. `first`: only if this inbox holds none
   * (the first device of an account starts its chain; a second one that tries
   * at the same moment is refused). `add`: more epochs of the same chain (a
   * different key for an epoch already there is refused). `reset`: replace
   * them all (no device has the old chain any more).
   */
  | { t: 'rkeys'; mode: 'first' | 'add' | 'reset'; keys: Rkey[] };

export const MAX_ACK_KEYS = 500;
export const MAX_CONTACTS = 1000;
/** Messages a stranger can send before being accepted. Further ones are dropped. */
export const MAX_STRANGER_MESSAGES = 10;
/** Distinct strangers an inbox tracks; beyond that new strangers are dropped. */
export const MAX_STRANGERS = 500;
/** Per sender, per recipient inbox: messages per minute (also receipts). */
export const RATE_PER_MINUTE = 60;
/** Undelivered messages an inbox holds, per sender and in total. Beyond: 429. */
export const MAX_STORED_PER_SENDER = 1000;
export const MAX_STORED_TOTAL = 10000;

function pubList(x: unknown, max: number): string[] | null {
  if (!Array.isArray(x) || x.length > max) return null;
  for (const p of x) if (typeof p !== 'string' || !PUBKEY_RE.test(p)) return null;
  return x as string[];
}

export function parseClientFrame(raw: string): ClientFrame | null {
  let x: unknown;
  try {
    x = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof x !== 'object' || x === null) return null;
  const o = x as Record<string, unknown>;

  if (o.t === 'ack') {
    if (!Array.isArray(o.keys) || o.keys.length > MAX_ACK_KEYS) return null;
    const keys: { from: string; id: string; k?: number }[] = [];
    for (const key of o.keys) {
      if (typeof key !== 'object' || key === null) return null;
      const { from, id, k } = key as Record<string, unknown>;
      if (typeof from !== 'string' || !PUBKEY_RE.test(from)) return null;
      if (typeof id !== 'string' || !MSG_ID_RE.test(id)) return null;
      if (k !== undefined && (typeof k !== 'number' || !Number.isSafeInteger(k) || k < 0)) return null;
      keys.push(k ? { from, id, k } : { from, id });
    }
    return { t: 'ack', keys };
  }
  if (o.t === 'push') {
    if (o.endpoint === null) return { t: 'push', endpoint: null };
    if (typeof o.endpoint !== 'string' || o.endpoint.length > 1024) return null;
    if (typeof o.p256dh !== 'string' || !PUSH_P256DH_RE.test(o.p256dh)) return null;
    if (typeof o.auth !== 'string' || !PUSH_AUTH_RE.test(o.auth)) return null;
    return { t: 'push', endpoint: o.endpoint, p256dh: o.p256dh, auth: o.auth };
  }
  if (o.t === 'unlink') {
    if (typeof o.id !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(o.id)) return null;
    if (typeof o.ts !== 'number' || !Number.isSafeInteger(o.ts) || o.ts <= 0) return null;
    if (typeof o.sig !== 'string' || !SIG_RE.test(o.sig)) return null;
    return { t: 'unlink', id: o.id, ts: o.ts, sig: o.sig };
  }
  if (o.t === 'blobdone') {
    if (typeof o.id !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(o.id)) return null;
    return { t: 'blobdone', id: o.id };
  }
  if (o.t === 'contacts') {
    const accepted = pubList(o.accepted, MAX_CONTACTS);
    const blocked = pubList(o.blocked, MAX_CONTACTS);
    const group = o.group === undefined ? [] : pubList(o.group, MAX_CONTACTS);
    if (!accepted || !blocked || !group || accepted.length + blocked.length + group.length > MAX_CONTACTS) return null;
    return { t: 'contacts', accepted, blocked, ...(group.length ? { group } : {}) };
  }
  if (o.t === 'away' || o.t === 'here' || o.t === 'pushtest') return { t: o.t };
  if (o.t === 'self') {
    const env = parseEnvelope(o.env);
    return env && env.from === env.to ? { t: 'self', env, ...(o.retry === true ? { retry: true as const } : {}) } : null;
  }
  if (o.t === 'rkeys') {
    if (o.mode !== 'first' && o.mode !== 'add' && o.mode !== 'reset') return null;
    if (!Array.isArray(o.keys) || o.keys.length === 0 || o.keys.length > MAX_RKEYS) return null;
    const keys = o.keys.map(parseRkey);
    return keys.every((r): r is Rkey => r !== null) ? { t: 'rkeys', mode: o.mode, keys } : null;
  }
  if (o.t === 'contact') {
    if (typeof o.pub !== 'string' || !PUBKEY_RE.test(o.pub)) return null;
    if (o.state !== 'accepted' && o.state !== 'blocked' && o.state !== 'group' && o.state !== null) return null;
    return { t: 'contact', pub: o.pub, state: o.state };
  }
  return null;
}

export const API_ACTIONS = ['bootstrap', 'join', 'invite', 'members', 'remove', 'delete', 'config', 'linkput', 'linkget', 'linkdone', 'turn', 'invites', 'uninvite', 'usage', 'pkput', 'pkdata', 'pkget', 'pkdel', 'pklist'] as const;
export type ApiAction = (typeof API_ACTIONS)[number];

/** /api/<action> path check, used by the Pages Function. */
export function parseApiPath(segments: string[]): ApiAction | null {
  if (segments.length !== 1) return null;
  return (API_ACTIONS as readonly string[]).includes(segments[0]) ? (segments[0] as ApiAction) : null;
}

export type InboxRoute =
  | { inbox: string; action: 'ws' | 'send' | 'key' | 'lock' }
  | { inbox: string; action: 'blob'; blobId: string; idx: number };

/**
 * Path check used by the Pages Function before any DO is touched:
 * /inbox/<pub>/ws, /inbox/<pub>/send, /inbox/<pub>/key, /inbox/<pub>/lock, /inbox/<pub>/blob/<id>/<idx>.
 */
export function parseInboxPath(segments: string[]): InboxRoute | null {
  const [inbox, action] = segments;
  if (!inbox || !PUBKEY_RE.test(inbox)) return null;
  if (segments.length === 2 && (action === 'ws' || action === 'send' || action === 'key' || action === 'lock')) return { inbox, action };
  if (segments.length === 4 && action === 'blob') {
    const [, , blobId, idxRaw] = segments;
    if (!/^[A-Za-z0-9_-]{22}$/.test(blobId) || !/^\d{1,2}$/.test(idxRaw)) return null;
    return { inbox, action, blobId, idx: Number(idxRaw) };
  }
  return null;
}
