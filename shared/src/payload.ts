// What is inside an envelope's ciphertext: UTF-8 JSON.

import { MAX_PAYLOAD_BYTES, MAX_TEXT_BYTES, MSG_ID_RE, PUBKEY_RE } from './protocol.ts';
import { cleanName, MAX_NAME_CHARS } from './membership.ts';
import { fromUtf8, utf8 } from './bytes.ts';
import { BLOB_ID_RE, MAX_CHUNKS, MAX_MEDIA_BYTES } from './blob.ts';
import { HANDOFF_EPOCH, XKEY_RE } from './rkey.ts';
import { FILE_MIME, cleanFileName } from './filename.ts';
import { GROUP_ID_RE, MAX_GROUP_MEMBERS, MAX_MENTIONS, parseGroupState, type GroupState } from './groups.ts';

/** A quoted message (reply). The snippet travels along, so it shows even if the original is gone. */
export interface Quote {
  id: string;
  /** Public key of whoever wrote the quoted message. */
  author: string;
  kind: 'text' | MediaKind;
  /** First characters of the quoted text or caption (a file: its name). */
  snippet: string;
}

/**
 * What a media message carries. A `file` is any other file: it is only ever
 * offered for saving, never shown or played, whatever it really is.
 * (Apps from before `file` existed drop such a message as invalid.)
 */
export type MediaKind = 'image' | 'audio' | 'file';
const isMediaKind = (x: unknown): x is MediaKind => x === 'image' || x === 'audio' || x === 'file';

export interface TextPayload {
  t: 'text';
  text: string;
  /** Sender's display name, so a first message can introduce them. Untrusted. */
  name: string;
  reply?: Quote;
  /** Forwarded from another chat (shown as "Forwarded"; who wrote it is not sent). */
  fwd?: true;
  /** Group chat this message belongs to (its id). The same payload goes to every member, each in their own envelope. */
  g?: string;
  /** Group messages: members named with @ (their keys). The receiving app keeps only members of the group. */
  mentions?: string[];
}

/** Encrypted file stored in an inbox, in chunks (the recipient's; for group media the sender's own, see `at`). The key travels only here (E2EE). */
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
  /**
   * Whose inbox holds the chunks, when it isn't the recipient's: group media
   * is uploaded once to the sender's own inbox and every member reads it there.
   */
  at?: string;
}

export interface MediaPayload {
  t: 'media';
  kind: MediaKind;
  name: string;
  blob: BlobRef;
  /** One of IMAGE_MIMES / AUDIO_MIMES; always FILE_MIME for a file (its real type is never sent). */
  mime: string;
  /** Image size in px. */
  w?: number;
  h?: number;
  /** Audio length in seconds. */
  dur?: number;
  /** Tiny JPEG preview, base64url (images only). */
  thumb?: string;
  /** File name: required and cleaned (cleanFileName) for a file; a label for audio files. */
  fname?: string;
  caption?: string;
  reply?: Quote;
  fwd?: true;
  g?: string;
  mentions?: string[];
}

/** Change the text of one of my earlier messages (or its caption). `g`: in this group chat. */
export interface EditPayload {
  t: 'edit';
  id: string;
  text: string;
  g?: string;
}

/** The six reactions, in the order the menu shows them. */
export const REACTIONS = ['👍', '❤️', '😅', '🙏', '👀', '🥲'] as const;
export type Reaction = (typeof REACTIONS)[number];

/** My reaction to a message in this chat (either side's); '' takes it back. */
export interface ReactPayload {
  t: 'react';
  id: string;
  e: Reaction | '';
  g?: string;
}

const isReaction = (x: unknown): x is Reaction | '' => x === '' || (REACTIONS as readonly unknown[]).includes(x);

/** Ask the other side to remove one of my earlier messages. */
export interface DeletePayload {
  t: 'delete';
  id: string;
  g?: string;
}

/**
 * The state of a group chat (shared/src/groups.ts), from its owner to every
 * member, and to members just removed so their app learns it. `via`: the
 * state that made the sender owner, for a member who missed it. `names`: what
 * the members call themselves, as far as the owner knows (a hint for members
 * who aren't each other's contacts; not signed, never trusted over a contact's name).
 */
export interface GroupStatePayload {
  t: 'gstate';
  state: GroupState;
  via?: GroupState;
  names?: Record<string, string>;
}

/** A member tells every other member (and their own devices) that they left the group. */
export interface GroupLeavePayload {
  t: 'gleave';
  g: string;
}

/**
 * Self-sync between my own devices (sent to my own inbox, from my own key).
 * Keeps sent messages, edits, deletes, read state and contacts in step.
 * `peer` is the chat: a contact's key, or a group id.
 */
export type SyncPayload =
  | {
      t: 'sync'; op: 'msg'; peer: string;
      msg: { id: string; ts: number; kind: 'text' | MediaKind; text: string; reply?: Quote; fwd?: true; mentions?: string[]; media?: SyncMedia };
    }
  | { t: 'sync'; op: 'edit'; peer: string; id: string; text: string }
  | { t: 'sync'; op: 'delete'; peer: string; id: string }
  | { t: 'sync'; op: 'react'; peer: string; id: string; e: Reaction | '' }
  | { t: 'sync'; op: 'read'; peer: string }
  | { t: 'sync'; op: 'contact'; peer: string; status: 'accepted' | 'blocked'; name: string; alias: string }
  | { t: 'sync'; op: 'remove'; peer: string }
  /** A device without this message's file asks my other devices to put it on the server again. */
  | { t: 'sync'; op: 'want'; peer: string; id: string }
  /** The file of this message is on the server again: download it now. */
  | { t: 'sync'; op: 'ready'; peer: string; id: string };

/** The media part of a synced message: the payload without what the message row carries itself. */
export type SyncMedia = Omit<MediaPayload, 't' | 'name' | 'caption' | 'reply' | 'fwd' | 'g' | 'mentions'>;

/** Ticks: the recipient tells the sender which message ids arrived / were read. `g`: messages of this group chat. */
export interface ReceiptPayload {
  t: 'receipt';
  kind: 'delivered' | 'read';
  ids: string[];
  g?: string;
}

/** First words of a new member to whoever invited them: "add me back". */
export interface HelloPayload {
  t: 'hello';
  name: string;
  /** inviteProof(token): the inviter's app matches it against invites it created. */
  inv: string;
}

/**
 * Setting up (or calling off) a P2P chat or a voice call: a WebRTC connection
 * straight between two browsers. Travels like any message (sealed, signed),
 * so the DTLS fingerprint inside the SDP is authenticated end to end. Never
 * stored as a message, never receipted, never synced to my other devices.
 *   offer / answer       P2P chat (a data channel)
 *   call / callanswer    voice call (audio, plus a small data channel for "end")
 *   decline / end        either one; the session id says which
 *   taken                the call was answered: the contact's other devices stop ringing
 * The four with `sdp` carry the whole SDP with its ICE candidates (no trickle).
 * An app that doesn't know a kind drops it (decodePayload returns null).
 */
export type P2pPayload =
  | { t: 'p2p'; kind: 'offer' | 'answer' | 'call' | 'callanswer'; sid: string; sdp: string }
  | { t: 'p2p'; kind: 'decline' | 'end' | 'taken'; sid: string };

/**
 * A device of mine that holds the account key but not the chain of rotating
 * keys (it was in use before they existed) asks my other devices for it.
 *   ask   `hx`: a one-time X25519 key made for this by the asking device
 *   give  the chain: its oldest kept epoch `e` and that epoch's chain key
 *         `ck` (32 bytes, base64url). Sealed to `hx` (envelope `k` = 0), so
 *         only the asking device can open it, and nobody later: `hx` is
 *         deleted once the chain is in.
 * Only ever from my own key to my own inbox. Never stored as a message.
 */
export type KeysPayload = { t: 'keys'; op: 'ask'; hx: string } | { t: 'keys'; op: 'give'; e: number; ck: string };

export type Payload =
  | TextPayload | MediaPayload | EditPayload | DeletePayload | ReactPayload | ReceiptPayload | SyncPayload | HelloPayload | P2pPayload
  | KeysPayload | GroupStatePayload | GroupLeavePayload;

/** Every payload type this app knows (anything else decrypts as "from a newer cha7"). */
export const PAYLOAD_TYPES: readonly string[] = ['text', 'media', 'edit', 'delete', 'react', 'receipt', 'sync', 'hello', 'p2p', 'keys', 'gstate', 'gleave'];

/** A data-channel SDP with a dozen candidates is about 2 KB, a call's (Opus only) about 3 KB; this leaves room and still fits one envelope. */
export const MAX_SDP_CHARS = 8000;
/** A P2P offer, answer or end older than this is ignored (it sat on the server for a device that was away). */
export const P2P_SIGNAL_TTL_MS = 60_000;
/** SDP is lines of printable ASCII. Anything else is not from a browser. */
const SDP_RE = /^v=0\r?\n[\x20-\x7e\r\n]+$/;
/** Media lines of a call's SDP. */
const SDP_AUDIO_RE = /\nm=audio /;
const SDP_VIDEO_RE = /\nm=video /;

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
  if (q.kind !== 'text' && !isMediaKind(q.kind)) return null;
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
  if (b.at !== undefined && (typeof b.at !== 'string' || !PUBKEY_RE.test(b.at))) return null;
  return { id: b.id, key: b.key, nb: b.nb, n: b.n as number, size: b.size as number, ...(b.at !== undefined ? { at: b.at as string } : {}) };
}

/** The optional group id of a payload: {} without one, null if malformed. */
function parseG(x: unknown): { g?: string } | null {
  if (x === undefined) return {};
  return typeof x === 'string' && GROUP_ID_RE.test(x) ? { g: x } : null;
}

/** Mentions: only in a group message, a few different keys. {} without any, null if malformed. */
function parseMentions(x: unknown, inGroup: boolean): { mentions?: string[] } | null {
  if (x === undefined) return {};
  if (!inGroup || !Array.isArray(x) || x.length === 0 || x.length > MAX_MENTIONS) return null;
  for (const p of x) if (typeof p !== 'string' || !PUBKEY_RE.test(p)) return null;
  if (new Set(x).size !== x.length) return null;
  return { mentions: [...(x as string[])] };
}

/** Names that come with a group state: member key -> cleaned name. null if malformed. */
function parseNames(x: unknown): Record<string, string> | undefined | null {
  if (x === undefined) return undefined;
  if (typeof x !== 'object' || x === null || Array.isArray(x)) return null;
  const entries = Object.entries(x as Record<string, unknown>);
  if (entries.length > MAX_GROUP_MEMBERS) return null;
  const out: Record<string, string> = {};
  for (const [k, v] of entries) {
    if (!PUBKEY_RE.test(k) || typeof v !== 'string' || v.length > MAX_NAME_CHARS * 4) return null;
    const name = cleanName(v);
    if (name) out[k] = name;
  }
  return out;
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
    const g = parseG(o.g);
    const mentions = g && parseMentions(o.mentions, !!g.g);
    if (!g || !mentions) return null;
    return { t: 'text', text: o.text, name: cleanName(o.name), ...(reply ? { reply } : {}), ...(o.fwd === true ? { fwd: true as const } : {}), ...g, ...mentions };
  }
  if (o.t === 'media') {
    if (!isMediaKind(o.kind)) return null;
    if (typeof o.name !== 'string' || o.name.length > MAX_NAME_CHARS * 4) return null;
    const blob = parseBlob(o.blob);
    if (!blob) return null;
    const mimes: readonly string[] = o.kind === 'image' ? IMAGE_MIMES : o.kind === 'audio' ? AUDIO_MIMES : [FILE_MIME];
    if (typeof o.mime !== 'string' || !mimes.includes(o.mime)) return null;
    if (o.kind === 'file') {
      // Only a name and a size: nothing that would make an app show or play it.
      if (o.w !== undefined || o.h !== undefined || o.dur !== undefined || o.thumb !== undefined) return null;
      // The sender's app cleans the name; one that isn't clean didn't come from it.
      if (typeof o.fname !== 'string' || o.fname.length > 1000 || o.fname === '' || cleanFileName(o.fname) !== o.fname) return null;
    }
    if (o.w !== undefined && !isNum(o.w, 20000)) return null;
    if (o.h !== undefined && !isNum(o.h, 20000)) return null;
    if (o.dur !== undefined && !isNum(o.dur, 24 * 3600)) return null;
    if (o.thumb !== undefined && (!isStr(o.thumb, MAX_THUMB_CHARS) || !B64.test(o.thumb))) return null;
    if (o.fname !== undefined && !isStr(o.fname, 200)) return null;
    if (o.caption !== undefined && (typeof o.caption !== 'string' || utf8(o.caption).length > MAX_CAPTION_BYTES)) return null;
    const reply = parseQuote(o.reply);
    if (reply === null) return null;
    const g = parseG(o.g);
    const mentions = g && parseMentions(o.mentions, !!g.g);
    if (!g || !mentions) return null;
    return {
      t: 'media', kind: o.kind, name: cleanName(o.name), blob, mime: o.mime,
      ...(o.w !== undefined ? { w: o.w as number } : {}),
      ...(o.h !== undefined ? { h: o.h as number } : {}),
      ...(o.dur !== undefined ? { dur: o.dur as number } : {}),
      ...(o.thumb !== undefined ? { thumb: o.thumb as string } : {}),
      ...(o.fname !== undefined ? { fname: (o.fname as string).replace(/[\p{Cc}\p{Cf}]/gu, '') } : {}),
      ...(o.caption ? { caption: o.caption as string } : {}),
      ...(reply ? { reply } : {}),
      ...(o.fwd === true ? { fwd: true as const } : {}),
      ...g,
      ...mentions,
    };
  }
  if (o.t === 'edit') {
    if (typeof o.id !== 'string' || !MSG_ID_RE.test(o.id)) return null;
    if (typeof o.text !== 'string' || utf8(o.text).length > MAX_TEXT_BYTES) return null;
    const g = parseG(o.g);
    return g && { t: 'edit', id: o.id, text: o.text, ...g };
  }
  if (o.t === 'delete') {
    if (typeof o.id !== 'string' || !MSG_ID_RE.test(o.id)) return null;
    const g = parseG(o.g);
    return g && { t: 'delete', id: o.id, ...g };
  }
  if (o.t === 'react') {
    if (typeof o.id !== 'string' || !MSG_ID_RE.test(o.id) || !isReaction(o.e)) return null;
    const g = parseG(o.g);
    return g && { t: 'react', id: o.id, e: o.e, ...g };
  }
  if (o.t === 'gstate') {
    const state = parseGroupState(o.state);
    const via = o.via === undefined ? undefined : parseGroupState(o.via);
    const names = parseNames(o.names);
    if (!state || via === null || names === null) return null;
    return { t: 'gstate', state, ...(via ? { via } : {}), ...(names ? { names } : {}) };
  }
  if (o.t === 'gleave') {
    return typeof o.g === 'string' && GROUP_ID_RE.test(o.g) ? { t: 'gleave', g: o.g } : null;
  }
  if (o.t === 'sync') return parseSync(o);
  if (o.t === 'p2p') {
    if (typeof o.sid !== 'string' || !MSG_ID_RE.test(o.sid)) return null;
    if (o.kind === 'decline' || o.kind === 'end' || o.kind === 'taken') return { t: 'p2p', kind: o.kind, sid: o.sid };
    if (o.kind !== 'offer' && o.kind !== 'answer' && o.kind !== 'call' && o.kind !== 'callanswer') return null;
    if (typeof o.sdp !== 'string' || o.sdp.length > MAX_SDP_CHARS || !SDP_RE.test(o.sdp)) return null;
    // A call is audio only: one without an audio line, or with video, is not one this app made.
    if ((o.kind === 'call' || o.kind === 'callanswer') && (!SDP_AUDIO_RE.test(o.sdp) || SDP_VIDEO_RE.test(o.sdp))) return null;
    return { t: 'p2p', kind: o.kind, sid: o.sid, sdp: o.sdp };
  }
  if (o.t === 'keys') {
    if (o.op === 'ask') return typeof o.hx === 'string' && XKEY_RE.test(o.hx) ? { t: 'keys', op: 'ask', hx: o.hx } : null;
    if (o.op !== 'give') return null;
    if (typeof o.e !== 'number' || !Number.isSafeInteger(o.e) || o.e <= HANDOFF_EPOCH) return null;
    if (typeof o.ck !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(o.ck)) return null;
    return { t: 'keys', op: 'give', e: o.e, ck: o.ck };
  }
  if (o.t === 'hello') {
    if (typeof o.name !== 'string' || o.name.length > MAX_NAME_CHARS * 4) return null;
    if (typeof o.inv !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(o.inv)) return null;
    return { t: 'hello', name: cleanName(o.name), inv: o.inv };
  }
  if (o.t === 'receipt') {
    if (o.kind !== 'delivered' && o.kind !== 'read') return null;
    if (!Array.isArray(o.ids) || o.ids.length === 0 || o.ids.length > MAX_RECEIPT_IDS) return null;
    for (const id of o.ids) if (typeof id !== 'string' || !MSG_ID_RE.test(id)) return null;
    const g = parseG(o.g);
    return g && { t: 'receipt', kind: o.kind, ids: o.ids as string[], ...g };
  }
  return null;
}

function parseSync(o: Record<string, unknown>): SyncPayload | null {
  // The chat: a contact's key, or a group id.
  if (typeof o.peer !== 'string' || !(PUBKEY_RE.test(o.peer) || GROUP_ID_RE.test(o.peer))) return null;
  const peer = o.peer;
  const inGroup = GROUP_ID_RE.test(peer);
  switch (o.op) {
    case 'msg': {
      const m = o.msg as Record<string, unknown> | undefined;
      if (typeof m !== 'object' || m === null) return null;
      if (typeof m.id !== 'string' || !MSG_ID_RE.test(m.id)) return null;
      if (typeof m.ts !== 'number' || !Number.isSafeInteger(m.ts)) return null;
      if (m.kind !== 'text' && !isMediaKind(m.kind)) return null;
      if (typeof m.text !== 'string' || utf8(m.text).length > MAX_TEXT_BYTES) return null;
      const reply = parseQuote(m.reply);
      if (reply === null) return null;
      const mentions = parseMentions(m.mentions, inGroup);
      if (!mentions) return null;
      let media: SyncMedia | undefined;
      if (m.kind !== 'text') {
        // Reuse the media validator with dummy name fields.
        const mp = decodePayload(utf8(JSON.stringify({ ...(m.media as object), t: 'media', kind: m.kind, name: '' })));
        if (!mp || mp.t !== 'media') return null;
        const { t: _t, name: _n, caption: _c, reply: _r, fwd: _f, g: _g, mentions: _m, ...rest } = mp;
        media = rest;
      }
      return {
        t: 'sync', op: 'msg', peer,
        msg: { id: m.id, ts: m.ts, kind: m.kind, text: m.text, ...(reply ? { reply } : {}), ...(m.fwd === true ? { fwd: true as const } : {}), ...mentions, ...(media ? { media } : {}) },
      };
    }
    case 'edit':
      if (typeof o.id !== 'string' || !MSG_ID_RE.test(o.id)) return null;
      if (typeof o.text !== 'string' || utf8(o.text).length > MAX_TEXT_BYTES) return null;
      return { t: 'sync', op: 'edit', peer, id: o.id, text: o.text };
    case 'delete':
      if (typeof o.id !== 'string' || !MSG_ID_RE.test(o.id)) return null;
      return { t: 'sync', op: 'delete', peer, id: o.id };
    case 'react':
      if (typeof o.id !== 'string' || !MSG_ID_RE.test(o.id) || !isReaction(o.e)) return null;
      return { t: 'sync', op: 'react', peer, id: o.id, e: o.e };
    case 'read':
      return { t: 'sync', op: 'read', peer };
    case 'contact':
      if (inGroup) return null; // a group is no contact
      if (o.status !== 'accepted' && o.status !== 'blocked') return null;
      if (typeof o.name !== 'string' || typeof o.alias !== 'string') return null;
      return { t: 'sync', op: 'contact', peer, status: o.status, name: cleanName(o.name), alias: cleanName(o.alias) };
    case 'remove':
      return { t: 'sync', op: 'remove', peer };
    case 'want':
    case 'ready':
      if (typeof o.id !== 'string' || !MSG_ID_RE.test(o.id)) return null;
      return { t: 'sync', op: o.op, peer, id: o.id };
  }
  return null;
}
