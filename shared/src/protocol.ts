// Wire protocol for cha7. Shared by the client, the Pages Function and the
// inbox Worker. Pure functions only: no crypto library, no runtime APIs
// beyond TextEncoder/atob/btoa.

import { concat, utf8 } from './bytes.ts';
import { HANDOFF_EPOCH, MAX_RKEYS, MCT_RE, MKEY_RE, XKEY_RE, epochOf, parseRkey, rkeyExpiry, type Rkey, type RkeyState } from './rkey.ts';

/**
 * v5: v4 with the payload padded to a few fixed sizes before it is sealed
 * (see "Size padding" below), so the size of an envelope no longer tells a
 * receipt from a text. v4: hybrid. Sealed with a one-time X25519 key of the
 * sender and an ML-KEM-768 encapsulation, both to the recipient's rotating
 * keys (forward secrecy, see rkey.ts): an envelope recorded today stays shut
 * for a quantum computer too. v4 (not padded), v3 (X25519 only), v2 (one
 * static key per pair) and v1 (plaintext) are rejected.
 */
export const PROTOCOL_VERSION = 5;

/** Signature contexts. Every signature is over context + canonical fields,
 *  so an auth signature can never be replayed as a message signature. */
export const CTX_AUTH = 'cha7-auth-v2';
/** The answer to a socket's challenge (challengeSigningBytes): its own context, so no other signature can stand in for it. */
export const CTX_WS_CHALLENGE = 'cha7-ws-challenge-v1';
export const CTX_MSG = 'cha7-msg-v1';
/** Associated data for message encryption. */
export const CTX_AEAD = 'cha7-aead-v5';
/** HKDF info prefix for the per-message key. */
export const CTX_KDF = 'cha7-msgkey-v5';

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
 *  after padding + encryption + base64url + envelope fields. The largest
 *  envelope is 22.8 KB: 19.2 KB of `ct`, 3 KB of ML-KEM (`kc`, `rm`), 0.6 KB
 *  for the rest. */
export const MAX_BODY_BYTES = 24 * 1024;
/** One POST may carry several envelopes to the same inbox (a backlog, receipts
 *  with a reply): one request instead of many. */
export const MAX_BATCH = 16;
export const MAX_BATCH_BODY_BYTES = MAX_BATCH * MAX_BODY_BYTES;

// ---------- Size padding ----------
//
// The server sees how long `ct` is. Unpadded, that told a receipt from a
// short text from a long one. So the payload is framed before it is sealed:
//
//   [ length of the payload, 4 bytes big-endian ][ payload ][ zeros ]
//
// up to the smallest of a few fixed sizes ("buckets") it fits in. The whole
// frame is inside the cipher (XChaCha20-Poly1305): the length and the zeros
// are encrypted and authenticated with the payload, so nobody can change or
// probe them (no padding oracle), and encrypted zeros look like anything
// else. Zeros, not random bytes: nothing is compressed before or after
// sealing, they cost no randomness, and the recipient can check them.
//
// Buckets: 512 bytes, then doubling, and the last one is the largest payload
// (14 KB) plus the length. 512 holds every receipt, reaction, delete, key
// frame and a text up to about 400 Latin letters (half as many Cyrillic
// ones), so those all look alike; it adds about 0.6 KB to an envelope of
// 1.9 to 2 KB (the ML-KEM ciphertext is most of that): 2,549 characters, and
// 200 of those still fit one delivery frame of the inbox (512 KB), so a
// backlog costs no extra reads. A floor of 1 KB would add 1.3 KB to nearly
// every envelope and break that.

/** Bytes of the length in front of a padded payload. */
export const PAD_LEN_BYTES = 4;
/** The smallest padded size. */
export const PAD_MIN_BYTES = 512;
/** The largest padded size: the largest payload and its length. */
export const MAX_PADDED_BYTES = MAX_PAYLOAD_BYTES + PAD_LEN_BYTES;
/** Every size a padded payload can have, smallest first: 512, 1024, 2048, 4096, 8192, 14340. */
export const PAD_BUCKETS: readonly number[] = (() => {
  const out: number[] = [];
  for (let b = PAD_MIN_BYTES; b < MAX_PADDED_BYTES; b *= 2) out.push(b);
  out.push(MAX_PADDED_BYTES);
  return out;
})();

/** The padded size of a payload of `n` bytes, or null if it is over MAX_PAYLOAD_BYTES (or no length at all). */
export function padBucket(n: number): number | null {
  if (!Number.isInteger(n) || n < 0) return null;
  for (const b of PAD_BUCKETS) if (n + PAD_LEN_BYTES <= b) return b;
  return null;
}

/** Payload bytes -> the padded frame that gets sealed. Throws if the payload is too long. */
export function padPlain(plain: Uint8Array): Uint8Array<ArrayBuffer> {
  const size = padBucket(plain.length);
  if (size === null) throw new Error('Message is too long.');
  const out = new Uint8Array(size); // zeros
  new DataView(out.buffer).setUint32(0, plain.length, false);
  out.set(plain, PAD_LEN_BYTES);
  return out;
}

/**
 * A padded frame -> the payload bytes, or null if anything is off: not one of
 * the sizes, a length that doesn't fit, a payload that belongs in another
 * size, or padding that isn't zeros. Strict, so one payload has exactly one
 * frame.
 */
export function unpadPlain(padded: Uint8Array): Uint8Array | null {
  if (!PAD_BUCKETS.includes(padded.length)) return null;
  const n = new DataView(padded.buffer, padded.byteOffset, padded.byteLength).getUint32(0, false);
  if (padBucket(n) !== padded.length) return null;
  const end = PAD_LEN_BYTES + n;
  for (let i = end; i < padded.length; i++) if (padded[i] !== 0) return null;
  return padded.subarray(PAD_LEN_BYTES, end);
}

/** Bytes the cipher adds to what it seals (the Poly1305 tag). */
export const AEAD_TAG_BYTES = 16;
/** Length of the base64url text of `bytes` bytes (no "=" at the end). */
const b64Chars = (bytes: number): number => Math.ceil((bytes * 4) / 3);
/** Every length the base64url ciphertext field can have: one per padded size. Anything else is refused. */
export const CT_CHARS: readonly number[] = PAD_BUCKETS.map((b) => b64Chars(b + AEAD_TAG_BYTES));
/** Max length of the base64url ciphertext field (19,142). */
export const MAX_CT_CHARS = CT_CHARS[CT_CHARS.length - 1];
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
 * The client opens `GET /inbox/<pubkey>/ws?ts=<ms>&s=<sig>&d=<device>`.
 * The signature covers the inbox, the page Origin (taken from the request
 * header on the server, so it cannot be swapped), the timestamp and the
 * device id. Browsers cannot set headers on a WebSocket, hence the URL.
 *
 * The URL alone opens nothing: it is good for AUTH_SKEW_MS and nothing is
 * stored to make it single-use. The inbox takes the socket, sends a random
 * challenge (`challenge` frame) and waits for it signed (`auth` frame,
 * challengeSigningBytes) for CHALLENGE_WAIT_MS. Until then the socket gets no
 * `hello` and no message, its device counts for nothing, and any other frame
 * closes it. So a copied URL gives whoever has no key a socket that says
 * one random number and is closed.
 */
export function authSigningBytes(inbox: string, origin: string, ts: number, device: string): Uint8Array {
  return canonical(CTX_AUTH, [inbox, origin, String(ts), device]);
}

/** A socket's challenge: 32 random bytes, base64url. */
export const CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;
/** How long a socket may take to answer its challenge. A later answer closes it. */
export const CHALLENGE_WAIT_MS = 20_000;
/** A socket closed for its answer: wrong, late, or another frame sent before it. */
export const CLOSE_AUTH = 4005;

/**
 * What the app signs to answer a socket's challenge: the inbox, the page
 * Origin (so an answer made for one server can't be used at another that
 * holds the same account), the device and the challenge itself.
 */
export function challengeSigningBytes(inbox: string, origin: string, device: string, challenge: string): Uint8Array {
  return canonical(CTX_WS_CHALLENGE, [inbox, origin, device, challenge]);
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
  /** XChaCha20-Poly1305 ciphertext of the padded JSON payload (padPlain), base64url: one of CT_CHARS long. */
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
  // Only the padded sizes: an envelope that isn't padded is refused like an old version.
  if (typeof ct!== 'string' || !CT_CHARS.includes(ct.length) || !/^[A-Za-z0-9_-]+$/.test(ct)) return null;
  if (typeof sig !== 'string' || !SIG_RE.test(sig)) return null;
  return { v, id, from, to, ts, k, ek, kc, re, rk, ...(rm === undefined ? {} : { rm }), ct, sig };
}

// ---------- WebSocket frames ----------

/** Server -> client. `challenge` comes first on every connect, and `hello` once it is answered. */
export type ServerFrame =
  /** The first frame on a socket: sign it (challengeSigningBytes) and answer with an `auth` frame. Nothing else is taken or sent before. */
  | { t: 'challenge'; c: string }
  /**
   * `ks`: the stored seq of each envelope (0 = pushed live, not stored); echo it in the ack.
   * `got`: indexes into `envs` of stored envelopes that another device of this
   * account already has. That device told the sender "delivered": this one
   * doesn't say it again (a "read" still goes).
   */
  | { t: 'msgs'; envs: Envelope[]; ks?: number[]; got?: number[] }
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
      /** A membership certificate for the next 7 days (cert.ts): the app uses it from now on. */
      cert?: string;
      /** This server's public key (cert.ts). A group with members on several servers names each member's server by its key (groups.ts `homes`). */
      sk?: string;
    }
  /** Answer to an `rkeys` frame: 200 stored, 409 refused (keys are there already, or differ); `rk` as in hello, after the change. */
  | { t: 'rkeys'; s: number; rk: RkeyState | null }
  | { t: 'error'; code: string }
  /**
   * To my other connected devices whenever device `id` connects: their list
   * from `hello` would call it away while it is here ("last seen" is written
   * to storage once a day at most, so this is also the only exact time they
   * get). Nothing is read or written for it.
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
  | { t: 'pushtest'; s: number; results: { device: string; host: string; status: number }[] }
  /**
   * Held envelopes (shared/src/sched.ts). `put`: the answer to a put (202 held,
   * 400 malformed or too far ahead, 410 the key does not fit the time, 507 the
   * limit is reached, 429 too fast, 409 the one it would replace is being
   * delivered right now and stays as it was). `del`: 200 removed, 404 not held (it went
   * already, or never was), or the status a scheduled message failed with. `done`: a scheduled message was handed over (202),
   * or failed for good (any other status; sent on every connect until an `ack`).
   */
  | { t: 'later'; op: 'put' | 'del' | 'done'; id: string; to: string; s: number }
  /** Answer to `list`: what is held. `s`: 0 waiting, else the status it failed with. */
  | { t: 'later'; op: 'list'; list: { id: string; to: string; at: number; s: number }[] };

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
  /** The answer to the socket's `challenge`: `s` is the signature over challengeSigningBytes. The first frame an app sends. */
  | { t: 'auth'; s: string }
  /** `q`: said by a hidden app about a live message in a chat that is muted on this device: no push for it here. */
  | { t: 'ack'; keys: { from: string; id: string; k?: number; q?: 1 }[] }
  /** The app went to the background / came back: hidden devices are pushed, and waited for only a short time. */
  | { t: 'away' }
  | { t: 'here' }
  /**
   * This device has the file `id` in its inbox (or will never fetch it). `by`:
   * the key that uploaded it. The inbox counts it only for a file that key
   * uploaded: an id alone, as a message names it, says nothing about whose file it is.
   */
  | { t: 'blobdone'; id: string; by: string }
  /**
   * This device's Web Push subscription, or (endpoint null) stop pushes.
   * `p256dh`, `auth`: the subscription's public key and auth secret, which
   * the inbox needs to encrypt the one push that has a payload (a call ringing).
   */
  | { t: 'push'; endpoint: string; p256dh: string; auth: string }
  | { t: 'push'; endpoint: null }
  /**
   * Forget a device of this account, another one or the sender itself
   * ("Log out this device"): it stops holding messages, and
   * wipes itself. `ts`, `sig`: the statement signed by the account key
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
  | { t: 'rkeys'; mode: 'first' | 'add' | 'reset'; keys: Rkey[] }
  /**
   * Hold this envelope (from me; to myself: a reminder, to someone else: a
   * scheduled message) until `at`, which is its `ts`. A second put with the
   * same recipient and id replaces the first. `h`, `hk`: the recipient's
   * server (its address, its key), if it is another one than mine.
   */
  | { t: 'later'; op: 'put'; at: number; env: Envelope; h?: string; hk?: string }
  /** `del`: take a held envelope back. `ack`: I saw that this scheduled message failed. */
  | { t: 'later'; op: 'del' | 'ack'; to: string; id: string }
  | { t: 'later'; op: 'list' };

export const MAX_ACK_KEYS = 500;
export const MAX_CONTACTS = 1000;
/** Messages a stranger can send before being accepted. Further ones are dropped. */
export const MAX_STRANGER_MESSAGES = 10;
/** Distinct strangers an inbox tracks; beyond that new strangers are dropped. */
export const MAX_STRANGERS = 500;
/** ...of which at most this many may have come through any one friend server, so one server can't use up the whole list. */
export const MAX_STRANGERS_PER_SERVER = 100;
/**
 * A stranger's count is forgotten this long after the last message of theirs
 * that was kept: the list does not fill up for good, and someone who wrote
 * long ago may ask again (their count starts over).
 */
export const STRANGER_KEEP_DAYS = 90;
/**
 * Is there room to start counting one more stranger? `total`: strangers the
 * inbox tracks now. `sameServer`: how many of them came through the friend
 * server this one comes through (null: this one is from this server).
 */
export function strangerRoom(total: number, sameServer: number | null): boolean {
  if (total >= MAX_STRANGERS) return false;
  return sameServer === null || sameServer < MAX_STRANGERS_PER_SERVER;
}
/** Per sender, per recipient inbox: messages per minute (also receipts). */
export const RATE_PER_MINUTE = 60;

// ---------- Signed registry actions: how many one member may make ----------
// A signed action (membership.ts SignedAction: an invite, relay credentials,
// the passkey backup's list, the admin's pages) makes the registry read and
// write rows, and all members share its day's rows. So each member has a
// count of their own, far above what the app asks for in normal use (a
// handful a day). The admin is not limited.

/** Signed registry actions one member may make per minute. */
export const REGISTRY_SIGNED_PER_MINUTE = 60;
/** Signed registry actions one member may make per UTC day. */
export const REGISTRY_SIGNED_PER_DAY = 2000;
/**
 * The day's count is stored ahead, this many at a time: one stored row per
 * block instead of one per action, and a registry that was out of memory in
 * between never counts fewer than were made.
 */
export const REGISTRY_SIGNED_BLOCK = 10;

/** One member's count, as the registry keeps it in memory. `saved`: the day's count as stored (always at least `n`). */
export interface SignedCount {
  min: number;
  inMin: number;
  day: number;
  n: number;
  saved: number;
}

const MINUTE_MS = 60_000;
const UTC_DAY_MS = 86_400_000;

/** A member's count when the registry first sees them after it was out of memory. `stored`: what was saved for them ({ day, n }), if anything. */
export function signedStart(stored: unknown, now: number): SignedCount {
  const day = Math.floor(now / UTC_DAY_MS);
  const s = (typeof stored === 'object' && stored !== null ? stored : {}) as { day?: unknown; n?: unknown };
  const n = s.day === day && typeof s.n === 'number' && Number.isSafeInteger(s.n) && s.n > 0 ? s.n : 0;
  return { min: Math.floor(now / MINUTE_MS), inMin: 0, day, n, saved: n };
}

/** Is this member at a limit now? '': no. Changes nothing. */
export function signedOver(c: SignedCount, now: number): '' | 'minute' | 'day' {
  if (c.day === Math.floor(now / UTC_DAY_MS) && c.n >= REGISTRY_SIGNED_PER_DAY) return 'day';
  if (c.min === Math.floor(now / MINUTE_MS) && c.inMin >= REGISTRY_SIGNED_PER_MINUTE) return 'minute';
  return '';
}

/** Counts one action. Returns the day's count to store now ({ day, n }: a block ahead), or null when what is stored already covers it. */
export function signedAdd(c: SignedCount, now: number): { day: number; n: number } | null {
  const day = Math.floor(now / UTC_DAY_MS);
  const min = Math.floor(now / MINUTE_MS);
  if (c.day !== day) {
    c.day = day;
    c.n = 0;
    c.saved = 0;
  }
  if (c.min !== min) {
    c.min = min;
    c.inMin = 0;
  }
  c.n++;
  c.inMin++;
  if (c.n <= c.saved) return null;
  c.saved = c.n + REGISTRY_SIGNED_BLOCK - 1;
  return { day, n: c.saved };
}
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

  if (o.t === 'auth') return typeof o.s === 'string' && SIG_RE.test(o.s) ? { t: 'auth', s: o.s } : null;
  if (o.t === 'ack') {
    if (!Array.isArray(o.keys) || o.keys.length > MAX_ACK_KEYS) return null;
    const keys: { from: string; id: string; k?: number; q?: 1 }[] = [];
    for (const key of o.keys) {
      if (typeof key !== 'object' || key === null) return null;
      const { from, id, k, q } = key as Record<string, unknown>;
      if (typeof from !== 'string' || !PUBKEY_RE.test(from)) return null;
      if (typeof id !== 'string' || !MSG_ID_RE.test(id)) return null;
      if (k !== undefined && (typeof k !== 'number' || !Number.isSafeInteger(k) || k < 0)) return null;
      keys.push({ from, id, ...(k ? { k } : {}), ...(q === 1 ? { q } : {}) });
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
    if (typeof o.by !== 'string' || !PUBKEY_RE.test(o.by)) return null;
    return { t: 'blobdone', id: o.id, by: o.by };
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
  if (o.t === 'later') {
    if (o.op === 'list') return { t: 'later', op: 'list' };
    if (o.op === 'del' || o.op === 'ack') {
      if (typeof o.to !== 'string' || !PUBKEY_RE.test(o.to) || typeof o.id !== 'string' || !MSG_ID_RE.test(o.id)) return null;
      return { t: 'later', op: o.op, to: o.to, id: o.id };
    }
    if (o.op !== 'put') return null;
    const env = parseEnvelope(o.env);
    if (!env || typeof o.at !== 'number' || !Number.isSafeInteger(o.at) || o.at <= 0) return null;
    // (Whether `h` is a host is checked where it is used; here only that it is a short text.)
    if (o.h !== undefined && (typeof o.h !== 'string' || o.h.length === 0 || o.h.length > 259 || env.to === env.from)) return null;
    if (o.hk !== undefined && (typeof o.hk !== 'string' || !PUBKEY_RE.test(o.hk) || env.to === env.from)) return null;
    return { t: 'later', op: 'put', at: o.at, env, ...(o.h !== undefined ? { h: o.h } : {}), ...(o.hk !== undefined ? { hk: o.hk } : {}) };
  }
  if (o.t === 'contact') {
    if (typeof o.pub !== 'string' || !PUBKEY_RE.test(o.pub)) return null;
    if (o.state !== 'accepted' && o.state !== 'blocked' && o.state !== 'group' && o.state !== null) return null;
    return { t: 'contact', pub: o.pub, state: o.state };
  }
  return null;
}

export const API_ACTIONS = ['bootstrap', 'join', 'invite', 'members', 'remove', 'delete', 'config', 'linkput', 'linkget', 'linkdone', 'turn', 'invites', 'uninvite', 'usage', 'pkput', 'pkdata', 'pkget', 'pkdel', 'pklist', 'fed'] as const;
export type ApiAction = (typeof API_ACTIONS)[number];

/** /api/<action> path check, used by the Pages Function. */
export function parseApiPath(segments: string[]): ApiAction | null {
  if (segments.length !== 1) return null;
  return (API_ACTIONS as readonly string[]).includes(segments[0]) ? (segments[0] as ApiAction) : null;
}

export type InboxRoute =
  | { inbox: string; action: 'ws' | 'send' | 'key' | 'lock' | 'cert' }
  | { inbox: string; action: 'blob'; blobId: string; idx: number };

/**
 * Path check at the front door, before any DO is touched:
 * /inbox/<pub>/ws, /inbox/<pub>/send, /inbox/<pub>/key, /inbox/<pub>/lock, /inbox/<pub>/cert, /inbox/<pub>/blob/<id>/<idx>.
 */
export function parseInboxPath(segments: string[]): InboxRoute | null {
  const [inbox, action] = segments;
  if (!inbox || !PUBKEY_RE.test(inbox)) return null;
  if (segments.length === 2 && (action === 'ws' || action === 'send' || action === 'key' || action === 'lock' || action === 'cert')) return { inbox, action };
  if (segments.length === 4 && action === 'blob') {
    const [, , blobId, idxRaw] = segments;
    if (!/^[A-Za-z0-9_-]{22}$/.test(blobId) || !/^\d{1,2}$/.test(idxRaw)) return null;
    return { inbox, action, blobId, idx: Number(idxRaw) };
  }
  return null;
}
