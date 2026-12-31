// What is inside an envelope's ciphertext: UTF-8 JSON.

import { MAX_PAYLOAD_BYTES, MAX_TEXT_BYTES, MSG_ID_RE, PUBKEY_RE } from './protocol.ts';
import { cleanName, MAX_NAME_CHARS } from './membership.ts';
import { HOST_RE } from './fed.ts';
import { fromUtf8, utf8 } from './bytes.ts';
import { BLOB_ID_RE, MAX_CHUNKS, MAX_MEDIA_BYTES } from './blob.ts';
import { HANDOFF_EPOCH, MKEY_RE, XKEY_RE } from './rkey.ts';
import { FILE_MIME, cleanFileName } from './filename.ts';
import { isAvatar } from './avatar.ts';
import { DEVICE_RE, MAX_DEVICE_NAME_CHARS, cleanDeviceName } from './devices.ts';
import { GROUP_ID_RE, MAX_GROUP_MEMBERS, MAX_GROUP_VER, MAX_MENTIONS, parseGroupState, type GroupState } from './groups.ts';
import { reactionOf } from './emoji.ts';

/**
 * A quoted message (reply). What a reply carries only says WHICH message is
 * meant: the device that receives it builds the quote it keeps from its own
 * stored copy of that message (web/src/lib/batch.ts `quote`), so author, kind
 * and snippet are never the sender's word. The kept snippet shows even after
 * the original is gone.
 */
export interface Quote {
  id: string;
  /** Public key of whoever wrote the quoted message. */
  author: string;
  kind: 'text' | MediaKind;
  /** First characters of the quoted text or caption (a file: its name). Empty when `once` is set. */
  snippet: string;
  /**
   * The quoted message is a view-once message: the quote says what kind it
   * was and nothing of its content (`snippet` is ''). Shown as "View once message".
   */
  once?: true;
  /**
   * The quoted message is a disappearing one: the quote carries nothing of it
   * either (`snippet` is ''), so nothing outlives the message. Shown as "Disappearing message".
   */
  exp?: true;
  /**
   * Kept on a device that has no message with this id in the chat: nothing
   * of what the reply claimed about it is kept (`snippet` is '', `kind` is
   * 'text'), and no author is shown. Shown as "Message not on this device".
   */
  miss?: true;
}

/**
 * Disappearing messages: the timers a chat can have, in seconds (off is 0).
 * A message carries the timer it was sent under (`ttl`); every device deletes
 * it that long after it was sent. The server never sees any of it.
 */
export const TTL_OPTIONS = [3600, 86400, 604800] as const;
export const isTtl = (x: unknown): x is number => (TTL_OPTIONS as readonly unknown[]).includes(x);

/**
 * What a media message carries. A `file` is any other file: it is only ever
 * offered for saving, never shown or played, whatever it really is.
 * A `video` is a short clip the sender's app re-encoded itself (MP4 or WebM,
 * see VIDEO_MIMES); a video file that was not goes as a `file`.
 */
export type MediaKind = 'image' | 'audio' | 'video' | 'file';
const isMediaKind = (x: unknown): x is MediaKind => x === 'image' || x === 'audio' || x === 'video' || x === 'file';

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
  /** View once: the receiving app shows it one time, then deletes it. Never together with `fwd`. */
  once?: true;
  /** Disappearing message: seconds after it was sent (the envelope's `ts`) at which every device deletes it. One of TTL_OPTIONS. */
  ttl?: number;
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
   * So is a file forwarded to several chats at once.
   */
  at?: string;
  /**
   * The id the chunks are stored under, when it isn't `id`: a file forwarded
   * to several chats is uploaded once, and each of my own rows (one per chat)
   * keeps an id of its own for the copy on the device. Only between my own
   * devices (the sync copy); everyone else gets the stored id as `id`.
   */
  src?: string;
}

/** Bars in a voice note's waveform (MediaPayload.wave). */
export const WAVE_BARS = 48;
/** Levels per bar: 0 to 31, one character each. */
export const WAVE_LEVELS = 32;
const WAVE_DIGITS = '0123456789abcdefghijklmnopqrstuv';
const WAVE_RE = new RegExp(`^[0-9a-v]{${WAVE_BARS}}$`);
/** A well-formed `wave` string: exactly WAVE_BARS level characters. */
export const isWave = (x: unknown): x is string => typeof x === 'string' && WAVE_RE.test(x);
/** Levels (0-31) as the `wave` string. */
export const encodeWave = (levels: number[]): string => levels.map((l) => WAVE_DIGITS[Math.max(0, Math.min(WAVE_LEVELS - 1, Math.round(l)))]).join('');
/** The `wave` string as heights from 0 to 1. */
export const decodeWave = (wave: string): number[] => [...wave].map((ch) => WAVE_DIGITS.indexOf(ch) / (WAVE_LEVELS - 1));

/** The id a file's chunks are stored under on the server (and bound to by their encryption). */
export const blobKey = (b: Pick<BlobRef, 'id' | 'src'>): string => b.src ?? b.id;

export interface MediaPayload {
  t: 'media';
  kind: MediaKind;
  name: string;
  blob: BlobRef;
  /** One of IMAGE_MIMES / AUDIO_MIMES / VIDEO_MIMES; always FILE_MIME for a file (its real type is never sent). */
  mime: string;
  /** Image or video size in px (a video always has both). */
  w?: number;
  h?: number;
  /** Audio or video length in seconds. */
  dur?: number;
  /**
   * A recorded voice note's waveform: WAVE_BARS loudness levels, one
   * character each (0-9a-v = 0 to 31), measured while recording. Voice notes
   * only (audio without `fname`).
   */
  wave?: string;
  /** Small JPEG preview, base64url: a photo's tiny blurred one, a video's first frame. */
  thumb?: string;
  /** File name: required and cleaned (cleanFileName) for a file; a label for audio files. */
  fname?: string;
  caption?: string;
  reply?: Quote;
  fwd?: true;
  g?: string;
  mentions?: string[];
  /** View once (see TextPayload). Such a message has no `thumb`, and never `fwd`. */
  once?: true;
  /** Disappearing message (see TextPayload). */
  ttl?: number;
  /**
   * Album: photos picked and sent together carry the same id (22 chars, like a
   * message id; made by the sender's app). Each photo is still its own message
   * with its own file and key; the id only tells the app to draw them as one
   * grid. Photos only, never with `once`.
   */
  al?: string;
}

/** At most this many photos are picked (and drawn as one album) at once. */
export const MAX_ALBUM = 10;

/**
 * A contact shared in a chat: someone's account key and the name they gave
 * themselves (as the sender knows it; untrusted). The receiving app shows a
 * card with "Add"; it never adds anyone by itself.
 */
export interface ContactCardPayload {
  t: 'contact';
  /** The shared contact's account key. */
  pub: string;
  /** The shared contact's name (cleaned; may be empty). */
  cname: string;
  /**
   * The server the shared contact lives on, when it is another one than the
   * SENDER's: its address (`ch`) and, if the sender knows it, its key
   * (`chk`). Without `ch`: they live where the sender lives. (It may be the
   * receiver's own server: the receiving app compares.)
   */
  ch?: string;
  chk?: string;
  /** Sender's display name (see TextPayload). */
  name: string;
  reply?: Quote;
  fwd?: true;
  g?: string;
  ttl?: number;
}

/**
 * A place, sent once (never a live location): where the sender's device said
 * it was. `lat` / `lon`: degrees, at most 5 decimals (about a metre).
 * `acc`: how far off the device said it may be, in whole metres.
 */
export interface LocationPayload {
  t: 'loc';
  lat: number;
  lon: number;
  acc: number;
  /** Sender's display name (see TextPayload). */
  name: string;
  reply?: Quote;
  g?: string;
  ttl?: number;
}

/**
 * A shared contact as a message row and a sync copy carry it. `h`: the
 * server they live on, if it is another one than MINE (its address; `hk`:
 * its key, if known). "Add" on the card adds them there.
 */
export interface CardInfo {
  pub: string;
  name: string;
  h?: string;
  hk?: string;
}
/** A shared place as a message row and a sync copy carry it. */
export interface LocInfo {
  lat: number;
  lon: number;
  acc: number;
}
/** The largest `acc` a location may carry (metres): beyond it the fix says nothing. */
export const MAX_LOC_ACC = 10_000_000;
/** Coordinates are rounded to this many decimals before they are sent. */
export const LOC_DECIMALS = 5;
/** A coordinate as it is sent: rounded to LOC_DECIMALS decimals. */
export const roundCoord = (x: number): number => Math.round(x * 10 ** LOC_DECIMALS) / 10 ** LOC_DECIMALS;

/**
 * The pinned message of a chat was changed: from one side of a 1:1 chat to
 * the other, or (`g`) from a member of a group to every other member.
 * `id`: the message that is pinned now; without it, the chat has no pinned
 * message any more. `at`: when it was changed (the sender's clock); a chat
 * keeps the newest change it has heard of.
 */
export interface PinPayload {
  t: 'pin';
  id?: string;
  at: number;
  g?: string;
}

/** What a view-once message is, for its closed bubble ("Photo · view once"): the only thing kept once its content is gone. */
export type OnceKind = 'text' | 'image' | 'voice' | 'audio' | 'video' | 'file';
const ONCE_KINDS: readonly string[] = ['text', 'image', 'voice', 'audio', 'video', 'file'];
/** Does this label kind go with this message kind? (Audio: a voice note, or an audio file.) */
export const onceFits = (once: unknown, kind: 'text' | MediaKind): once is OnceKind =>
  typeof once === 'string' && ONCE_KINDS.includes(once) && (kind === 'audio' ? once === 'voice' || once === 'audio' : once === kind);

/** Change the text of one of my earlier messages (or its caption). `g`: in this group chat. */
export interface EditPayload {
  t: 'edit';
  id: string;
  text: string;
  g?: string;
}

/** The six reactions of the menu's row, in its order. Any other single emoji is a reaction too (emoji.ts). */
export const REACTIONS: readonly string[] = ['👍', '❤️', '😅', '🙏', '👀', '🥲'];
/** A reaction: exactly one emoji, in its one spelling (emoji.ts `reactionOf`). */
export type Reaction = string;

/** My reaction to a message in this chat (either side's): one per person and message; '' takes it back. */
export interface ReactPayload {
  t: 'react';
  id: string;
  e: Reaction | '';
  g?: string;
}

/**
 * A reaction as it arrived: '' (taken back), or the one emoji in its one
 * spelling, however the sender's app spelled it. null: not exactly one emoji
 * (text, two emoji, junk): the payload is refused.
 */
const parseReaction = (x: unknown): Reaction | '' | null => (x === '' ? '' : reactionOf(x));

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
  /** Members of `state` who were added but haven't said yes yet (the owner's view; a hint for someone new to the group). */
  pending?: string[];
  /**
   * For a state with `homes`: the address of each server it names (server
   * key -> host), as the owner knows it. A hint, not signed: it is shown
   * ("on friend.example.org") and tells an admin which server to add; a
   * message is addressed by the server's key.
   */
  hosts?: Record<string, string>;
}

/** A member tells every other member (and their own devices) that they left the group. */
export interface GroupLeavePayload {
  t: 'gleave';
  g: string;
}

/**
 * "Yes" to being added to a group: from the added member to every other
 * member, and to their own devices. `ver`: the version of the state they
 * took. Until it arrives, the others don't write to them.
 */
export interface GroupJoinPayload {
  t: 'gjoin';
  g: string;
  ver: number;
}

/**
 * The disappearing-messages timer of a chat was changed: from one side of a
 * 1:1 chat to the other, or (`g`) from a member of a group to every other
 * member. `ttl`: one of TTL_OPTIONS, or 0 for off. `at`: when it was changed
 * (the sender's clock); a chat keeps the newest change it has heard of.
 */
export interface TimerPayload {
  t: 'timer';
  ttl: number;
  at: number;
  g?: string;
}

/**
 * Self-sync between my own devices (sent to my own inbox, from my own key).
 * Keeps sent messages, edits, deletes, read state and contacts in step.
 * `peer` is the chat: a contact's key, or a group id.
 */
export type SyncPayload =
  | {
      t: 'sync'; op: 'msg'; peer: string;
      msg: {
        id: string; ts: number; kind: 'text' | MediaKind; text: string; reply?: Quote; fwd?: true; mentions?: string[]; media?: SyncMedia;
        /**
         * A view-once message I sent: the copy carries no content (`text` is
         * empty, no `media`, no `fwd`), only what kind it was. `blob`: the id of
         * its file in my own inbox (group media), which this device counts as done.
         */
        once?: OnceKind; blob?: string;
        /** Disappearing message: its timer in seconds (see TextPayload). */
        ttl?: number;
        /** A photo of an album (see MediaPayload `al`). */
        al?: string;
        /** A shared contact (kind 'text', no text). */
        card?: CardInfo;
        /** A shared place (kind 'text', no text). */
        loc?: LocInfo;
        /**
         * A long note (my notes chat only, kind 'text'): the whole text is over
         * MAX_TEXT_BYTES and travels as an encrypted file in my own inbox, this
         * is where. `text` is then only its caption: the title and the tags.
         */
        note?: BlobRef;
      };
    }
  /**
   * `at`: when it was edited (the editing device's clock): the newest edit of a
   * message wins on every device, whatever order they arrive in.
   * `note`: the new text is a long note's (see `msg.note`), `text` its caption.
   */
  | { t: 'sync'; op: 'edit'; peer: string; id: string; text: string; at: number; note?: BlobRef }
  | { t: 'sync'; op: 'delete'; peer: string; id: string }
  | { t: 'sync'; op: 'react'; peer: string; id: string; e: Reaction | '' }
  | { t: 'sync'; op: 'read'; peer: string }
  /** `h`: the server the contact lives on, if it is another one than mine (shared/src/fed.ts); `hk`: that server's key, if known. */
  | { t: 'sync'; op: 'contact'; peer: string; status: 'accepted' | 'blocked'; name: string; alias: string; h?: string; hk?: string; /** My profile photo has not gone to them yet: it waits until they show they know me. */ aw?: true }
  | { t: 'sync'; op: 'remove'; peer: string }
  /** A device without this message's file asks my other devices to put it on the server again. */
  | { t: 'sync'; op: 'want'; peer: string; id: string }
  /** The file of this message is on the server again: download it now. */
  | { t: 'sync'; op: 'ready'; peer: string; id: string }
  /** I opened this view-once message on another device: delete the copy here. */
  | { t: 'sync'; op: 'opened'; peer: string; id: string }
  /** I ignored being added to this group (`peer`: its id), up to this version of its state. */
  | { t: 'sync'; op: 'gignore'; peer: string; ver: number }
  /** I changed this chat's disappearing-messages timer (see TimerPayload). */
  | { t: 'sync'; op: 'timer'; peer: string; ttl: number; at: number }
  /** I marked this contact's safety number as verified (or took the mark away). */
  | { t: 'sync'; op: 'verify'; peer: string; on: boolean }
  /** I pinned / unpinned or archived / unarchived this chat. */
  | { t: 'sync'; op: 'chat'; peer: string; pin: boolean; arch: boolean }
  /** I marked this chat as unread (opening it on any device takes the mark away again: `read`). */
  | { t: 'sync'; op: 'unread'; peer: string }
  /** I pinned a message in this chat (`id`), or unpinned (no `id`); see PinPayload. */
  | { t: 'sync'; op: 'pinmsg'; peer: string; id?: string; at: number }
  /**
   * I archived / unarchived a note (`arch`), or moved it to the trash / took it
   * back (`trash`): one of the two, never both. `peer`: my own key. `at`: when;
   * the newest change of its kind wins, like `pinmsg`.
   */
  | { t: 'sync'; op: 'note'; peer: string; id: string; arch?: boolean; trash?: boolean; at: number }
  /**
   * The name of one of my devices (`dev`: its id): the one it gave itself
   * (`auto`: true, e.g. "Chrome on Windows") or one I typed (`auto`: false; ''
   * takes it away again). `peer`: my own key. The newest `at` wins (devices.ts).
   */
  | { t: 'sync'; op: 'devname'; peer: string; dev: string; name: string; auto: boolean; at: number }
  /**
   * A reminder that is due: the payload of an envelope my own inbox held until
   * its time (shared/src/sched.ts). `peer`, `id`: the message I wanted to be
   * reminded of (a note: `peer` is my own key). `q`: its quote as of the day I
   * set the reminder. The envelope's id is the reminder's id (`rid`) and
   * becomes the id of the message in my notes.
   */
  | { t: 'sync'; op: 'reminder'; peer: string; id: string; q: Quote }
  /**
   * I set, changed or removed a reminder for this message. `rid`: the held
   * envelope. `at`: when it is due; 0: removed. `set`: when I changed it; the
   * newest change wins, like `pinmsg`.
   */
  | { t: 'sync'; op: 'remind'; peer: string; id: string; rid: string; at: number; set: number }
  /**
   * I scheduled a message to this contact (`id`: its id, `at`: when it leaves),
   * changed it, or (`at` 0, no `msg`) took it back. `msg`: what it says, so
   * every device of mine can show, edit and resend it. The newest `set` wins.
   */
  | { t: 'sync'; op: 'later'; peer: string; id: string; at: number; set: number; msg?: LaterMsg };

/**
 * I starred messages, or took their stars away: from one of my devices to my
 * own inbox, for my other devices. Never sent to anyone else: the other side
 * of a chat and the members of a group don't learn of a star. A type of its
 * own, not a `sync` item, because of the days it came out: a device of mine
 * still running an app from before it keeps a type it doesn't know on the
 * server until it has updated (a `sync` item it can't read is dropped), so
 * the stars it had before reach every device even then.
 */
export interface StarPayload {
  t: 'star';
  stars: StarItem[];
}

/**
 * One star set (`on`) or taken away. `p`: the chat (a contact's key, my own
 * for a note, or a group id), `id`: the message. `at`: when I chose; per
 * message the newest choice wins, so an envelope that arrives late never
 * undoes a newer one.
 */
export interface StarItem {
  p: string;
  id: string;
  at: number;
  on: boolean;
}

/** One `star` envelope carries at most this many (a hundred fit a payload with room to spare). */
export const MAX_STARS = 100;

/** What a scheduled message says: a text, maybe a reply quote and the chat's disappearing timer. */
export interface LaterMsg {
  text: string;
  reply?: Quote;
  ttl?: number;
}

/** The media part of a synced message: the payload without what the message row carries itself. */
export type SyncMedia = Omit<MediaPayload, 't' | 'name' | 'caption' | 'reply' | 'fwd' | 'g' | 'mentions' | 'once' | 'ttl' | 'al'>;

/** `opened`: a view-once message was opened (sent whatever the read-receipts setting is). */
export type ReceiptKind = 'delivered' | 'read' | 'opened';

/** Ticks: the recipient tells the sender which message ids arrived / were read / (view once) were opened. `g`: messages of this group chat. */
export interface ReceiptPayload {
  t: 'receipt';
  kind: ReceiptKind;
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
 * A voice call in a group chat (at most GROUP_CALL_MAX people in the group).
 * No media server: every two people in the call have their own WebRTC
 * connection, set up with one offer and one answer, each a sealed, signed
 * envelope like a 1:1 call's (audio only, the whole SDP, no trickle ICE).
 *   ring     I started a call: sent to every member, whose devices ring
 *   join     I am in the call now (I answered, or came later): to every member
 *   offer    from someone in the call to someone who just said ring / join.
 *            `sid` names this connection
 *   answer   to an offer, with its `sid`
 *   leave    I am out (to a member the connection's own channel can't reach),
 *            or, to my own devices, "I declined": they stop ringing
 *   end      I was the last one in it: the call is over
 * `sid` of ring / join / leave / end: random, one per time someone enters
 * (it stops a repeated ring from ringing twice). Never stored as a message,
 * never receipted.
 */
export type GroupCallPayload =
  | { t: 'gcall'; g: string; kind: 'ring' | 'join' | 'leave' | 'end'; sid: string }
  | { t: 'gcall'; g: string; kind: 'offer' | 'answer'; sid: string; sdp: string };

/**
 * A device of mine that holds the account key but not the chain of rotating
 * keys (it was in use before they existed) asks my other devices for it.
 *   ask   `hx`, `hm`: a one-time X25519 key and a one-time ML-KEM-768 key,
 *         made for this by the asking device
 *   give  the chain: its oldest kept epoch `e` and that epoch's chain key
 *         `ck` (32 bytes, base64url). Sealed to `hx` and `hm` (envelope `k` =
 *         0), so only the asking device can open it, and nobody later: both
 *         are deleted once the chain is in.
 * Only ever from my own key to my own inbox. Never stored as a message.
 */
export type KeysPayload = { t: 'keys'; op: 'ask'; hx: string; hm: string } | { t: 'keys'; op: 'give'; e: number; ck: string };

/**
 * My profile photo was changed: to every accepted contact (one envelope
 * each), and to my own devices. `img`: a small still WebP or JPEG, base64url
 * (shared/src/avatar.ts says what passes); empty: the photo was removed.
 * `at`: when it was changed (the sender's clock); the newest change wins.
 * Never stored as a message, never receipted.
 * `ask`: no photo at all, but "I have none of yours, send it" (`img` empty,
 * `at` 1: an app that doesn't know `ask` takes it for a photo removed long
 * ago, which changes nothing).
 */
export interface AvatarPayload {
  t: 'avatar';
  at: number;
  img: string;
  ask?: true;
}

export type Payload =
  | TextPayload | MediaPayload | EditPayload | DeletePayload | ReactPayload | ReceiptPayload | SyncPayload | HelloPayload | P2pPayload
  | KeysPayload | GroupStatePayload | GroupLeavePayload | GroupJoinPayload | TimerPayload | ContactCardPayload | LocationPayload | PinPayload
  | AvatarPayload | GroupCallPayload | StarPayload;

/** Every payload type this app knows (anything else decrypts as "from a newer cha7"). */
export const PAYLOAD_TYPES: readonly string[] = ['text', 'media', 'edit', 'delete', 'react', 'receipt', 'sync', 'hello', 'p2p', 'keys', 'gstate', 'gleave', 'gjoin', 'timer', 'contact', 'loc', 'pin', 'avatar', 'gcall', 'star'];

/** A data-channel SDP with a dozen candidates is about 2 KB, a call's (Opus only) about 3 KB; this leaves room and still fits one envelope. */
export const MAX_SDP_CHARS = 8000;
/** A P2P offer, answer or end older than this is ignored (it sat on the server for a device that was away). */
export const P2P_SIGNAL_TTL_MS = 60_000;
/**
 * A voice call's offer (`call`) rings on a device until it is this old,
 * counted from when the server took it, not from when it reached the device:
 * an app that was closed (and opened from the "Incoming call" push) rings for
 * what is left. An older one is a missed call.
 */
export const CALL_RING_MS = 60_000;
/** Below this much ringing time left, an offer is not worth ringing for: a missed call. */
export const CALL_MIN_RING_MS = 3_000;
/** The caller waits this much longer than the ringing: an answer tapped at the last second still has to gather and arrive. */
export const CALL_ANSWER_GRACE_MS = 15_000;
/** SDP is lines of printable ASCII. Anything else is not from a browser. */
const SDP_RE = /^v=0\r?\n[\x20-\x7e\r\n]+$/;
/** Media lines of a call's SDP. */
const SDP_AUDIO_RE = /\nm=audio /;
const SDP_VIDEO_RE = /\nm=video /;

export const MAX_RECEIPT_IDS = 100;
export const MAX_SNIPPET_CHARS = 200;
export const MAX_CAPTION_BYTES = 2 * 1024;
/** A long note (Notes only): the most its text may be, as UTF-8. It travels as a file (SyncPayload `note`). */
export const MAX_NOTE_BYTES = 1024 * 1024;
export const MAX_THUMB_CHARS = 8 * 1024;
/** Edit and delete-for-everyone windows (WhatsApp-like). Checked by both sides. */
export const EDIT_WINDOW_MS = 60 * 60 * 1000;
export const DELETE_WINDOW_MS = 2 * 24 * 60 * 60 * 1000;

/** Only these types are ever turned into blob: URLs (never HTML, SVG or scripts). */
export const IMAGE_MIMES = ['image/webp', 'image/jpeg', 'image/png', 'image/gif'] as const;
export const AUDIO_MIMES = [
  'audio/webm', 'audio/ogg', 'audio/mp4', 'audio/mpeg', 'audio/aac', 'audio/wav', 'audio/x-m4a', 'audio/flac',
] as const;
/** A video is only ever one of these two: what the sender's app encodes (H.264 + AAC in MP4, or VP9 / VP8 + Opus in WebM). */
export const VIDEO_MIMES = ['video/mp4', 'video/webm'] as const;
/** A video's sides, in px: what the app encodes is at most 1280 x 720 (or 720 x 1280). */
export const MAX_VIDEO_SIDE = 1920;

export function encodePayload(p: Payload): Uint8Array {
  const b = utf8(JSON.stringify(p));
  if (b.length > MAX_PAYLOAD_BYTES) throw new Error('Message is too long.');
  return b;
}

const B64 = /^[A-Za-z0-9_-]*$/;
const isStr = (x: unknown, max: number): x is string => typeof x === 'string' && x.length <= max;
const isNum = (x: unknown, max: number): x is number => typeof x === 'number' && Number.isFinite(x) && x >= 0 && x <= max;

/** A scheduled message's content, checked like a text that arrives. null if malformed. */
export function parseLaterMsg(x: unknown): LaterMsg | null {
  if (typeof x !== 'object' || x === null) return null;
  const m = x as Record<string, unknown>;
  if (typeof m.text !== 'string' || m.text.length === 0 || utf8(m.text).length > MAX_TEXT_BYTES) return null;
  const reply = parseQuote(m.reply);
  const ttl = parseTtl(m.ttl);
  if (reply === null || !ttl) return null;
  return { text: m.text, ...(reply ? { reply } : {}), ...ttl };
}

/** A reply quote, checked. undefined: none; null: malformed. */
export function parseQuote(x: unknown): Quote | undefined | null {
  if (x === undefined) return undefined;
  if (typeof x !== 'object' || x === null) return null;
  const q = x as Record<string, unknown>;
  if (typeof q.id !== 'string' || !MSG_ID_RE.test(q.id)) return null;
  if (typeof q.author !== 'string' || !PUBKEY_RE.test(q.author)) return null;
  if (q.kind !== 'text' && !isMediaKind(q.kind)) return null;
  if (!isStr(q.snippet, MAX_SNIPPET_CHARS)) return null;
  // A quote of a view-once message carries none of its content.
  if (q.once !== undefined && (q.once !== true || q.snippet !== '')) return null;
  // Nor does a quote of a disappearing message.
  if (q.exp !== undefined && (q.exp !== true || q.snippet !== '')) return null;
  // Nor does one of a message the device does not have (as a backup carries it).
  if (q.miss !== undefined && (q.miss !== true || q.snippet !== '' || q.kind !== 'text' || q.once !== undefined || q.exp !== undefined)) return null;
  return { id: q.id, author: q.author, kind: q.kind, snippet: q.snippet, ...(q.once ? { once: true as const } : {}), ...(q.exp ? { exp: true as const } : {}), ...(q.miss ? { miss: true as const } : {}) };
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
  // Stored under another id: only a shared upload (which says whose inbox), and really another id.
  if (b.src !== undefined && (typeof b.src !== 'string' || !BLOB_ID_RE.test(b.src) || b.src === b.id || b.at === undefined)) return null;
  return {
    id: b.id, key: b.key, nb: b.nb, n: b.n as number, size: b.size as number,
    ...(b.at !== undefined ? { at: b.at as string } : {}), ...(b.src !== undefined ? { src: b.src as string } : {}),
  };
}

/**
 * The file a long note's text travels in: {} without one; null if malformed,
 * in any chat but one with a person's key (the app takes it only in my own
 * notes), not in my own inbox, or outside what a long note may be.
 */
function parseNote(x: unknown, inGroup: boolean): { note?: BlobRef } | null {
  if (x === undefined) return {};
  const b = inGroup ? null : parseBlob(x);
  if (!b || b.at !== undefined || b.src !== undefined || b.size <= MAX_TEXT_BYTES || b.size > MAX_NOTE_BYTES) return null;
  return { note: b };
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

/** View once: {} without the flag; null if it is anything but `true`, or comes with `fwd` (a view-once message is never a forward). */
function parseOnce(x: unknown, fwd: unknown): { once?: true } | null {
  if (x === undefined) return {};
  return x === true && fwd === undefined ? { once: true } : null;
}

/** Disappearing message: {} without a timer, null if it isn't one of the timers a chat can have. */
function parseTtl(x: unknown): { ttl?: number } | null {
  if (x === undefined) return {};
  return isTtl(x) ? { ttl: x } : null;
}

/** Album id of a photo: {} without one; null if malformed, on anything but a photo, or on a view-once message. */
function parseAl(x: unknown, kind: unknown, once: boolean): { al?: string } | null {
  if (x === undefined) return {};
  return typeof x === 'string' && MSG_ID_RE.test(x) && kind === 'image' && !once ? { al: x } : null;
}

/**
 * A shared contact: a key and a clean name (the sender's app cleans it; one
 * that isn't clean didn't come from it), and maybe the server they live on
 * (`h`: a host; `hk`: that server's key, never without `h`).
 */
export function parseCard(pub: unknown, name: unknown, h?: unknown, hk?: unknown): CardInfo | null {
  if (typeof pub !== 'string' || !PUBKEY_RE.test(pub)) return null;
  if (typeof name !== 'string' || name.length > MAX_NAME_CHARS * 4 || cleanName(name) !== name) return null;
  if (h !== undefined && (typeof h !== 'string' || !HOST_RE.test(h))) return null;
  if (hk !== undefined && (h === undefined || typeof hk !== 'string' || !PUBKEY_RE.test(hk))) return null;
  return { pub, name, ...(h !== undefined ? { h: h as string } : {}), ...(hk !== undefined ? { hk: hk as string } : {}) };
}

/** The addresses that come with a group state: server key -> host. null if malformed. */
function parseHosts(x: unknown): Record<string, string> | undefined | null {
  if (x === undefined) return undefined;
  if (typeof x !== 'object' || x === null || Array.isArray(x)) return null;
  const entries = Object.entries(x as Record<string, unknown>);
  if (entries.length > MAX_GROUP_MEMBERS) return null;
  const out: Record<string, string> = {};
  for (const [k, v] of entries) {
    if (!PUBKEY_RE.test(k) || typeof v !== 'string' || !HOST_RE.test(v)) return null;
    out[k] = v;
  }
  return out;
}

/** A shared place: real coordinates, rounded as the app sends them, and a whole number of metres. */
export function parseLoc(lat: unknown, lon: unknown, acc: unknown): LocInfo | null {
  if (typeof lat !== 'number' || !Number.isFinite(lat) || lat < -90 || lat > 90 || roundCoord(lat) !== lat) return null;
  if (typeof lon !== 'number' || !Number.isFinite(lon) || lon < -180 || lon > 180 || roundCoord(lon) !== lon) return null;
  if (typeof acc !== 'number' || !Number.isInteger(acc) || acc < 0 || acc > MAX_LOC_ACC) return null;
  // (Never -0: JSON would not keep it.)
  return { lat: lat === 0 ? 0 : lat, lon: lon === 0 ? 0 : lon, acc };
}

/** Members who haven't said yes yet, as a group state's owner tells it: a few different keys. null if malformed. */
function parsePending(x: unknown): string[] | undefined | null {
  if (x === undefined) return undefined;
  if (!Array.isArray(x) || x.length > MAX_GROUP_MEMBERS) return null;
  for (const p of x) if (typeof p !== 'string' || !PUBKEY_RE.test(p)) return null;
  if (new Set(x).size !== x.length) return null;
  return [...(x as string[])];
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
    const once = parseOnce(o.once, o.fwd);
    const ttl = parseTtl(o.ttl);
    if (!g || !mentions || !once || !ttl) return null;
    return { t: 'text', text: o.text, name: cleanName(o.name), ...(reply ? { reply } : {}), ...(o.fwd === true ? { fwd: true as const } : {}), ...g, ...mentions, ...once, ...ttl };
  }
  if (o.t === 'media') {
    if (!isMediaKind(o.kind)) return null;
    if (typeof o.name !== 'string' || o.name.length > MAX_NAME_CHARS * 4) return null;
    const blob = parseBlob(o.blob);
    if (!blob) return null;
    const mimes: readonly string[] = o.kind === 'image' ? IMAGE_MIMES : o.kind === 'audio' ? AUDIO_MIMES : o.kind === 'video' ? VIDEO_MIMES : [FILE_MIME];
    if (typeof o.mime !== 'string' || !mimes.includes(o.mime)) return null;
    if (o.kind === 'video') {
      // A video says how large it is on screen (whole pixels, within what the app encodes) and has no name.
      if (!Number.isInteger(o.w) || !Number.isInteger(o.h) || (o.w as number) < 2 || (o.h as number) < 2 || (o.w as number) > MAX_VIDEO_SIDE || (o.h as number) > MAX_VIDEO_SIDE) return null;
      if (o.fname !== undefined) return null;
    }
    if (o.kind === 'file') {
      // Only a name and a size: nothing that would make an app show or play it.
      if (o.w !== undefined || o.h !== undefined || o.dur !== undefined || o.thumb !== undefined) return null;
      // The sender's app cleans the name; one that isn't clean didn't come from it.
      if (typeof o.fname !== 'string' || o.fname.length > 1000 || o.fname === '' || cleanFileName(o.fname) !== o.fname) return null;
    }
    if (o.w !== undefined && !isNum(o.w, 20000)) return null;
    if (o.h !== undefined && !isNum(o.h, 20000)) return null;
    if (o.dur !== undefined && !isNum(o.dur, 24 * 3600)) return null;
    if (o.wave !== undefined && (o.kind !== 'audio' || o.fname !== undefined || typeof o.wave !== 'string' || !WAVE_RE.test(o.wave))) return null;
    if (o.thumb !== undefined && (!isStr(o.thumb, MAX_THUMB_CHARS) || !B64.test(o.thumb))) return null;
    if (o.fname !== undefined && !isStr(o.fname, 200)) return null;
    if (o.caption !== undefined && (typeof o.caption !== 'string' || utf8(o.caption).length > MAX_CAPTION_BYTES)) return null;
    const reply = parseQuote(o.reply);
    if (reply === null) return null;
    const g = parseG(o.g);
    const mentions = g && parseMentions(o.mentions, !!g.g);
    const once = parseOnce(o.once, o.fwd);
    const ttl = parseTtl(o.ttl);
    if (!g || !mentions || !once || !ttl) return null;
    // View once: no preview picture or waveform travels with it.
    if (once.once && (o.thumb !== undefined || o.wave !== undefined)) return null;
    const al = parseAl(o.al, o.kind, !!once.once);
    if (!al) return null;
    return {
      t: 'media', kind: o.kind, name: cleanName(o.name), blob, mime: o.mime,
      ...(o.w !== undefined ? { w: o.w as number } : {}),
      ...(o.h !== undefined ? { h: o.h as number } : {}),
      ...(o.dur !== undefined ? { dur: o.dur as number } : {}),
      ...(o.wave !== undefined ? { wave: o.wave as string } : {}),
      ...(o.thumb !== undefined ? { thumb: o.thumb as string } : {}),
      ...(o.fname !== undefined ? { fname: (o.fname as string).replace(/[\p{Cc}\p{Cf}]/gu, '') } : {}),
      ...(o.caption ? { caption: o.caption as string } : {}),
      ...(reply ? { reply } : {}),
      ...(o.fwd === true ? { fwd: true as const } : {}),
      ...g,
      ...mentions,
      ...once,
      ...ttl,
      ...al,
    };
  }
  if (o.t === 'contact' || o.t === 'loc') {
    // A message like a text: never view once, no mentions, no text of its own.
    if (typeof o.name !== 'string' || o.name.length > MAX_NAME_CHARS * 4) return null;
    if (o.once !== undefined || o.mentions !== undefined || o.text !== undefined) return null;
    const reply = parseQuote(o.reply);
    const g = parseG(o.g);
    const ttl = parseTtl(o.ttl);
    if (reply === null || !g || !ttl) return null;
    const tail = { name: cleanName(o.name), ...(reply ? { reply } : {}) };
    if (o.t === 'contact') {
      const card = parseCard(o.pub, o.cname, o.ch, o.chk);
      if (!card || (o.fwd !== undefined && o.fwd !== true)) return null;
      const home = { ...(card.h ? { ch: card.h } : {}), ...(card.hk ? { chk: card.hk } : {}) };
      return { t: 'contact', pub: card.pub, cname: card.name, ...home, ...tail, ...(o.fwd === true ? { fwd: true as const } : {}), ...g, ...ttl };
    }
    const loc = parseLoc(o.lat, o.lon, o.acc);
    if (!loc || o.fwd !== undefined) return null; // a place is never a forward
    return { t: 'loc', ...loc, ...tail, ...g, ...ttl };
  }
  if (o.t === 'pin') {
    if (o.id !== undefined && (typeof o.id !== 'string' || !MSG_ID_RE.test(o.id))) return null;
    if (typeof o.at !== 'number' || !Number.isSafeInteger(o.at) || o.at <= 0) return null;
    const g = parseG(o.g);
    return g && { t: 'pin', ...(o.id !== undefined ? { id: o.id as string } : {}), at: o.at, ...g };
  }
  if (o.t === 'avatar') {
    if (typeof o.at !== 'number' || !Number.isSafeInteger(o.at) || o.at <= 0) return null;
    // No picture (removed), or one that passes the check: its first bytes, its size in bytes and in pixels.
    if (o.img !== '' && !isAvatar(o.img)) return null;
    if (o.ask === true) return o.img === '' ? { t: 'avatar', at: o.at, img: '', ask: true } : null;
    return { t: 'avatar', at: o.at, img: o.img };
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
    const e = parseReaction(o.e);
    if (typeof o.id !== 'string' || !MSG_ID_RE.test(o.id) || e === null) return null;
    const g = parseG(o.g);
    return g && { t: 'react', id: o.id, e, ...g };
  }
  if (o.t === 'gstate') {
    const state = parseGroupState(o.state);
    const via = o.via === undefined ? undefined : parseGroupState(o.via);
    const names = parseNames(o.names);
    const pending = parsePending(o.pending);
    const hosts = parseHosts(o.hosts);
    if (!state || via === null || names === null || pending === null || hosts === null) return null;
    // Only members of this state can be waiting to join it, never its owner.
    if (pending?.some((p) => !state.members.includes(p) || p === state.owner)) return null;
    // Addresses only for servers this state names.
    if (hosts && Object.keys(hosts).some((k) => !state.homes?.includes(k))) return null;
    return { t: 'gstate', state, ...(via ? { via } : {}), ...(names ? { names } : {}), ...(pending?.length ? { pending } : {}), ...(hosts && Object.keys(hosts).length ? { hosts } : {}) };
  }
  if (o.t === 'gjoin') {
    if (typeof o.g !== 'string' || !GROUP_ID_RE.test(o.g)) return null;
    if (typeof o.ver !== 'number' || !Number.isSafeInteger(o.ver) || o.ver < 1 || o.ver > MAX_GROUP_VER) return null;
    return { t: 'gjoin', g: o.g, ver: o.ver };
  }
  if (o.t === 'timer') {
    if (o.ttl !== 0 && !isTtl(o.ttl)) return null;
    if (typeof o.at !== 'number' || !Number.isSafeInteger(o.at) || o.at <= 0) return null;
    const g = parseG(o.g);
    return g && { t: 'timer', ttl: o.ttl as number, at: o.at, ...g };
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
  if (o.t === 'gcall') {
    if (typeof o.g !== 'string' || !GROUP_ID_RE.test(o.g)) return null;
    if (typeof o.sid !== 'string' || !MSG_ID_RE.test(o.sid)) return null;
    if (o.kind === 'ring' || o.kind === 'join' || o.kind === 'leave' || o.kind === 'end') return { t: 'gcall', g: o.g, kind: o.kind, sid: o.sid };
    if (o.kind !== 'offer' && o.kind !== 'answer') return null;
    if (typeof o.sdp !== 'string' || o.sdp.length > MAX_SDP_CHARS || !SDP_RE.test(o.sdp)) return null;
    // Voice only, like a 1:1 call's first offer.
    if (!SDP_AUDIO_RE.test(o.sdp) || SDP_VIDEO_RE.test(o.sdp)) return null;
    return { t: 'gcall', g: o.g, kind: o.kind, sid: o.sid, sdp: o.sdp };
  }
  if (o.t === 'keys') {
    if (o.op === 'ask') {
      if (typeof o.hx !== 'string' || !XKEY_RE.test(o.hx) || typeof o.hm !== 'string' || !MKEY_RE.test(o.hm)) return null;
      return { t: 'keys', op: 'ask', hx: o.hx, hm: o.hm };
    }
    if (o.op !== 'give') return null;
    if (typeof o.e !== 'number' || !Number.isSafeInteger(o.e) || o.e <= HANDOFF_EPOCH) return null;
    if (typeof o.ck !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(o.ck)) return null;
    return { t: 'keys', op: 'give', e: o.e, ck: o.ck };
  }
  if (o.t === 'star') {
    if (!Array.isArray(o.stars) || o.stars.length === 0 || o.stars.length > MAX_STARS) return null;
    const stars: StarItem[] = [];
    const seen = new Set<string>();
    for (const x of o.stars as unknown[]) {
      if (typeof x !== 'object' || x === null || Array.isArray(x)) return null;
      const i = x as Record<string, unknown>;
      if (typeof i.p !== 'string' || !(PUBKEY_RE.test(i.p) || GROUP_ID_RE.test(i.p))) return null;
      if (typeof i.id !== 'string' || !MSG_ID_RE.test(i.id)) return null;
      if (typeof i.at !== 'number' || !Number.isSafeInteger(i.at) || i.at <= 0 || typeof i.on !== 'boolean') return null;
      // One choice per message in an envelope: two would leave the order to guess.
      const key = `${i.p} ${i.id}`;
      if (seen.has(key)) return null;
      seen.add(key);
      stars.push({ p: i.p, id: i.id, at: i.at, on: i.on });
    }
    return { t: 'star', stars };
  }
  if (o.t === 'hello') {
    if (typeof o.name !== 'string' || o.name.length > MAX_NAME_CHARS * 4) return null;
    if (typeof o.inv !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(o.inv)) return null;
    return { t: 'hello', name: cleanName(o.name), inv: o.inv };
  }
  if (o.t === 'receipt') {
    if (o.kind !== 'delivered' && o.kind !== 'read' && o.kind !== 'opened') return null;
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
      const ttl = parseTtl(m.ttl);
      if (!mentions || !ttl) return null;
      if (m.card !== undefined || m.loc !== undefined) {
        // A contact or a place I shared: a row without text or file, never view once, never both.
        if (m.kind !== 'text' || m.text !== '' || m.media !== undefined || m.once !== undefined || m.blob !== undefined || m.al !== undefined || m.note !== undefined) return null;
        if (m.card !== undefined && m.loc !== undefined) return null;
        const c = m.card as Record<string, unknown> | null;
        const l = m.loc as Record<string, unknown> | null;
        const card = m.card !== undefined ? (typeof c === 'object' && c !== null ? parseCard(c.pub, c.name, c.h, c.hk) : null) : undefined;
        const loc = m.loc !== undefined ? (typeof l === 'object' && l !== null ? parseLoc(l.lat, l.lon, l.acc) : null) : undefined;
        if (card === null || loc === null || mentions.mentions) return null;
        if (m.fwd !== undefined && (m.fwd !== true || loc)) return null;
        return {
          t: 'sync', op: 'msg', peer,
          msg: {
            id: m.id, ts: m.ts, kind: 'text', text: '', ...(reply ? { reply } : {}), ...(m.fwd === true ? { fwd: true as const } : {}), ...ttl,
            ...(card ? { card } : {}), ...(loc ? { loc } : {}),
          },
        };
      }
      if (m.once !== undefined) {
        // A view-once message I sent: what kind it was, and nothing of its content.
        if (m.al !== undefined || m.note !== undefined) return null;
        if (!onceFits(m.once, m.kind) || m.text !== '' || m.media !== undefined || m.fwd !== undefined) return null;
        if (m.blob !== undefined && (typeof m.blob !== 'string' || !BLOB_ID_RE.test(m.blob) || m.kind === 'text')) return null;
        return {
          t: 'sync', op: 'msg', peer,
          msg: { id: m.id, ts: m.ts, kind: m.kind, text: '', ...(reply ? { reply } : {}), ...mentions, once: m.once, ...(m.blob !== undefined ? { blob: m.blob as string } : {}), ...ttl },
        };
      }
      if (m.blob !== undefined) return null;
      let media: SyncMedia | undefined;
      if (m.kind !== 'text') {
        // Reuse the media validator with dummy name fields.
        const mp = decodePayload(utf8(JSON.stringify({ ...(m.media as object), t: 'media', kind: m.kind, name: '' })));
        if (!mp || mp.t !== 'media') return null;
        if (mp.once) return null; // the copy of a view-once message has no media at all (above)
        const { t: _t, name: _n, caption: _c, reply: _r, fwd: _f, g: _g, mentions: _m, once: _o, ttl: _tl, al: _al, ...rest } = mp;
        media = rest;
      }
      const al = parseAl(m.al, m.kind, false);
      if (!al) return null;
      // A long note: a text with its file, and a caption that fits one (nothing else rides along).
      const note = parseNote(m.note, inGroup);
      if (!note || (note.note && (m.kind !== 'text' || utf8(m.text).length > MAX_CAPTION_BYTES || ttl.ttl !== undefined))) return null;
      return {
        t: 'sync', op: 'msg', peer,
        msg: { id: m.id, ts: m.ts, kind: m.kind, text: m.text, ...(reply ? { reply } : {}), ...(m.fwd === true ? { fwd: true as const } : {}), ...mentions, ...(media ? { media } : {}), ...ttl, ...al, ...note },
      };
    }
    case 'edit': {
      if (typeof o.id !== 'string' || !MSG_ID_RE.test(o.id)) return null;
      if (typeof o.text !== 'string' || utf8(o.text).length > MAX_TEXT_BYTES) return null;
      if (typeof o.at !== 'number' || !Number.isSafeInteger(o.at) || o.at <= 0) return null;
      const note = parseNote(o.note, inGroup);
      if (!note || (note.note && utf8(o.text).length > MAX_CAPTION_BYTES)) return null;
      return { t: 'sync', op: 'edit', peer, id: o.id, text: o.text, at: o.at, ...note };
    }
    case 'delete':
      if (typeof o.id !== 'string' || !MSG_ID_RE.test(o.id)) return null;
      return { t: 'sync', op: 'delete', peer, id: o.id };
    case 'react': {
      const e = parseReaction(o.e);
      if (typeof o.id !== 'string' || !MSG_ID_RE.test(o.id) || e === null) return null;
      return { t: 'sync', op: 'react', peer, id: o.id, e };
    }
    case 'read':
      return { t: 'sync', op: 'read', peer };
    case 'unread':
      return { t: 'sync', op: 'unread', peer };
    case 'contact':
      if (inGroup) return null; // a group is no contact
      if (o.status !== 'accepted' && o.status !== 'blocked') return null;
      if (typeof o.name !== 'string' || typeof o.alias !== 'string') return null;
      if (o.h !== undefined && (typeof o.h !== 'string' || !HOST_RE.test(o.h))) return null;
      if (o.hk !== undefined && (!o.h || typeof o.hk !== 'string' || !PUBKEY_RE.test(o.hk))) return null;
      return { t: 'sync', op: 'contact', peer, status: o.status, name: cleanName(o.name), alias: cleanName(o.alias), ...(o.h ? { h: o.h } : {}), ...(o.hk ? { hk: o.hk as string } : {}), ...(o.aw === true ? { aw: true as const } : {}) };
    case 'remove':
      return { t: 'sync', op: 'remove', peer };
    case 'want':
    case 'ready':
    case 'opened':
      if (typeof o.id !== 'string' || !MSG_ID_RE.test(o.id)) return null;
      return { t: 'sync', op: o.op, peer, id: o.id };
    case 'gignore':
      if (!inGroup || typeof o.ver !== 'number' || !Number.isSafeInteger(o.ver) || o.ver < 1 || o.ver > MAX_GROUP_VER) return null;
      return { t: 'sync', op: 'gignore', peer, ver: o.ver };
    case 'timer':
      if (o.ttl !== 0 && !isTtl(o.ttl)) return null;
      if (typeof o.at !== 'number' || !Number.isSafeInteger(o.at) || o.at <= 0) return null;
      return { t: 'sync', op: 'timer', peer, ttl: o.ttl as number, at: o.at };
    case 'pinmsg':
      if (o.id !== undefined && (typeof o.id !== 'string' || !MSG_ID_RE.test(o.id))) return null;
      if (typeof o.at !== 'number' || !Number.isSafeInteger(o.at) || o.at <= 0) return null;
      return { t: 'sync', op: 'pinmsg', peer, ...(o.id !== undefined ? { id: o.id as string } : {}), at: o.at };
    case 'note':
      if (inGroup || typeof o.id !== 'string' || !MSG_ID_RE.test(o.id)) return null;
      if (typeof o.at !== 'number' || !Number.isSafeInteger(o.at) || o.at <= 0) return null;
      // Archive or trash: exactly one of them.
      if (typeof o.arch === 'boolean' && o.trash === undefined) return { t: 'sync', op: 'note', peer, id: o.id, arch: o.arch, at: o.at };
      if (typeof o.trash === 'boolean' && o.arch === undefined) return { t: 'sync', op: 'note', peer, id: o.id, trash: o.trash, at: o.at };
      return null;
    case 'verify':
      if (inGroup || typeof o.on !== 'boolean') return null; // only a person's key can be verified
      return { t: 'sync', op: 'verify', peer, on: o.on };
    case 'chat':
      if (typeof o.pin !== 'boolean' || typeof o.arch !== 'boolean') return null;
      return { t: 'sync', op: 'chat', peer, pin: o.pin, arch: o.arch };
    case 'devname': {
      if (inGroup) return null; // filed under my own key
      if (typeof o.dev !== 'string' || !DEVICE_RE.test(o.dev)) return null;
      if (typeof o.name !== 'string' || o.name.length > MAX_DEVICE_NAME_CHARS * 4 || typeof o.auto !== 'boolean') return null;
      if (typeof o.at !== 'number' || !Number.isSafeInteger(o.at) || o.at <= 0) return null;
      const name = cleanDeviceName(o.name);
      if (o.auto && !name) return null; // a device always has a name for itself
      return { t: 'sync', op: 'devname', peer, dev: o.dev, name, auto: o.auto, at: o.at };
    }
    case 'reminder': {
      if (typeof o.id !== 'string' || !MSG_ID_RE.test(o.id)) return null;
      const q = parseQuote(o.q);
      // The quote is of that very message.
      if (!q || q.id !== o.id) return null;
      return { t: 'sync', op: 'reminder', peer, id: o.id, q };
    }
    case 'remind':
      if (typeof o.id !== 'string' || !MSG_ID_RE.test(o.id) || typeof o.rid !== 'string' || !MSG_ID_RE.test(o.rid)) return null;
      if (typeof o.at !== 'number' || !Number.isSafeInteger(o.at) || o.at < 0) return null;
      if (typeof o.set !== 'number' || !Number.isSafeInteger(o.set) || o.set <= 0) return null;
      return { t: 'sync', op: 'remind', peer, id: o.id, rid: o.rid, at: o.at, set: o.set };
    case 'later': {
      if (inGroup || typeof o.id !== 'string' || !MSG_ID_RE.test(o.id)) return null; // 1:1 chats only
      if (typeof o.at !== 'number' || !Number.isSafeInteger(o.at) || o.at < 0) return null;
      if (typeof o.set !== 'number' || !Number.isSafeInteger(o.set) || o.set <= 0) return null;
      // Taken back: nothing else. Scheduled: what it says.
      if (o.at === 0) return o.msg === undefined ? { t: 'sync', op: 'later', peer, id: o.id, at: 0, set: o.set } : null;
      const msg = parseLaterMsg(o.msg);
      return msg && { t: 'sync', op: 'later', peer, id: o.id, at: o.at, set: o.set, msg };
    }
  }
  return null;
}
