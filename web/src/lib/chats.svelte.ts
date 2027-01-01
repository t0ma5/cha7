// App state for contacts and chats (Svelte 5 runes). One instance per session.
// IndexedDB is the source of truth; this mirrors it for the UI and keeps the
// server's accept/block list in sync.

import {
  clockOffText,
  DELETE_WINDOW_MS,
  EDIT_WINDOW_MS,
  MAX_FUTURE_MS,
  unlinkSigningBytes,
  MAX_BATCH,
  MAX_CAPTION_BYTES,
  FILE_MIME,
  MAX_MEDIA_BYTES,
  DEFAULT_CONFIG,
  MB,
  cleanFileName,
  type MediaKind,
  MAX_RECEIPT_IDS,
  MAX_STARS,
  MAX_TEXT_BYTES,
  MAX_NOTE_BYTES,
  utf8,
  MAX_SNIPPET_CHARS,
  RETENTION_MS,
  RKEY_GRACE_MS,
  RKEY_MARGIN_MS,
  canonB64url,
  cleanName,
  randomBytes,
  toB64url,
  fromB64url,
  isTtl,
  groupSigningBytes,
  validMentions,
  MAX_CONTACTS,
  MAX_GROUP_MEMBERS,
  MIN_GROUP_CREATE,
  GROUP_CALL_MAX,
  MAX_ALBUM,
  parseCard,
  parseLoc,
  blobKey,
  isAvatar,
  readAvatar,
  type BlobRef,
  type CardInfo,
  type FedRoute,
  PUBKEY_RE,
  routeHost,
  groupHome,
  groupHomes,
  type LocInfo,
  type ContactState,
  type GroupState,
  type UnsignedGroupState,
  type ClientFrame,
  type DeviceInfo,
  DEVICE_NAMES_KEY,
  DEVICE_NAME_TOLD_KEY,
  applyDeviceName,
  autoDeviceName,
  cleanDeviceName,
  cleanDeviceNames,
  deviceLabel,
  mustTellDeviceName,
  pruneDeviceNames,
  type DeviceNameChange,
  type DeviceNameTold,
  type DeviceNames,
  type PlatformHints,
  type UaData,
  type P2pPayload,
  type Payload,
  type Reaction,
  reactionOf,
  type ReceiptKind,
  type OnceKind,
  type Quote,
  type ServerFrame,
  type SyncPayload,
  LATER_MIN_AHEAD_MS,
  LATER_PEER_MAX_MS,
  LATER_SELF_MAX_MS,
  type LaterMsg,
} from '@cha7/shared';
import {
  markSeen,
  deleteContact,
  deleteMedia,
  deleteMessage,
  deleteMessages,
  getContact,
  getMedia,
  getMessage,
  kvDel,
  kvGet,
  kvSet,
  wipeLocal,
  listContacts,
  listMediaRefs,
  listMessages,
  importedOf,
  listMessagesAfter,
  listMessagesAround,
  listMessagesBefore,
  listOnceClosed,
  listStarred,
  listStarredAll,
  markAllSeen,
  batchTx,
  cleanMedia,
  cleanOldMedia,
  indexRows,
  mediaUsage,
  kvUpdate,
  ownFiles,
  FILES_OWNED_KEY,
  mediaStats,
  pruneSeen,
  takeExpired,
  putContact,
  putMedia,
  putMessage,
  scanMessages,
  updateMessage,
  type CleanKind,
  type Contact,
  type ExpiredRow,
  type GroupInfo,
  type MediaMeta,
  type MemberState,
  type Message,
  type SysLine,
} from './db.ts';
import { MY_INVITES_KEY, relayAllowanceGone, turnServers } from './api.ts';
import { verify, type Identity, type StoredIdentity } from './identity.ts';
import { certInit, certIntoIdentity } from './cert.ts';
import { Inbox, SendError, heldError, type Incoming, type Outgoing, type Ring, type Status, type Taken } from './inbox.ts';
import { KeyRing, kvKeys } from './keys.ts';
import { passkeyStale } from './passkey.ts';
import { RANK, batchNeeds, blankContact, chatLine, displayName, fileDone, fileDoneBy, lastLine, pinnable, planBatch, preview, quoteOfRow, type BatchCtx, type BatchPlan } from './batch.ts';
import { OLD_STAR_AT, STARS_TOLD_KEY, applyStar } from './star.ts';
import { diag } from './diag.ts';
import { serverKeyHint } from './serverkey.ts';
import { isMuted, muteFields } from './mute.ts';
import { clockKnown, clockNow, clockOffset, clockRestore, clockTell, heldDump, heldRestore, heldText, heldTill, onClock, resumeSigned, signedRefusals, sweepDump, sweepNow, sweepRestore, syncClock } from './clock.ts';
import { GoneError, downloadFile, encryptChunks, newBlobRef, uploadChunks } from './media.ts';
import { HUGE_IMAGE, isHugeImage } from './imagesize.ts';
import { localFileId } from './blobcrypt.ts';
import {
  acceptInvite, activeMembers, applyState, countedMem, groupStatus, isGroupId, joinTag, listedMembers, memberColour, memberCopy, memberHome, memberName, otherMembers, ownName, sysPreview, sysRow,
} from './groups.ts';
import { GROUP_RECEIPT_DELAY_MS, readOn, receiptDue, receiptOut, receiptPerson, receiptsDue, restoredDue } from './receipts.ts';
import { planUploads, type ForwardUpload } from './forward.ts';
import { hasOnceContent, onceExpired, onceKindOf, onceQuote, onceScrub, onceTake } from './once.ts';
import { expQuote, expiryOf, isExpired } from './expire.ts';
import { audioMime, fileOrderTimes, imageMime, missingLabel, type PickedChat } from './importer.ts';
import {
  LANES, RETRY_MIN_MS, countQueued, countQueuedBy, ctrlKey, flushLane, groupKey, groupKeyPrefix, laneKeys, mayHaveCopy, mayHaveLeft, mayReplaceQueued, mergeQueued, messageKey, nextRetry, parseOutboxKey, receiptKey, replacesQueued, waitingLast,
  type Lane, type LaneState, type OutboxJob,
} from './outbox.ts';
import { plainText } from './markdown.ts';
import { cleanLinks } from './text.ts';
import { isLongNote, noteCaption, noteCard, noteDraftKey, trashDue, type NoteCard } from './notes.ts';
import { NOTE_FILE_TYPE, longCaption } from './longtext.ts';
import type { NoteDraft } from './notesimport.ts';
import { notifyPermission } from './notify.ts';
import { pushSupported, pushWanted, subscribePush, type PushSub } from './push.ts';
import { P2p, p2pSupported } from './p2p.svelte.ts';
import { nearKey, openNear } from './nearwire.ts';
import { cancelVoiceRec } from './voicerec.svelte.ts';
import { Calls, callSupported } from './call.svelte.ts';
import { inDemo } from './demoflag.ts';
import { GroupCalls } from './groupcall.svelte.ts';
import { groupCallBlock } from './groupcall.ts';
import { holding } from './update.svelte.ts';
import {
  HELD_CHECK_KEY, LATER_KEY, REMINDERS_KEY, activeLater, activeReminders, applyLater, applyRemind, cleanLater, cleanReminders, remKey, reminderPayload,
  type LaterItem, type LaterItems, type Reminder, type Reminders,
} from './held.ts';
import { LATER_TOO_FAR, NEEDS_CONNECTION, REMIND_TOO_FAR, laterOk, remindOk, withSeconds } from './remind.ts';

/** A file on its way to the server: no automatic update reload in the middle of it (lib/update.svelte.ts). */
const upload: typeof uploadChunks = (...a) => holding('upload', () => uploadChunks(...a));

/** Receipts wait a little: a burst of messages gets one receipt, and a quick reply carries it. */
const PENDING_RECEIPTS_KEY = 'pendingReceipts';
/** kv: what is added to this device's clock to get the server's time (ms; lib/clock.ts). */
const CLOCK_KEY = 'clockOffset';
/** The highest time this device deleted by (lib/clock.ts `sweepNow`): deleting never goes by an earlier one. */
const CLOCK_HIGH_KEY = 'clockHigh';
/**
 * How long a seen-id is kept: as long as the server holds a message, plus as long as a rotating
 * key may still be used and is kept after that (shared/src/rkey.ts), plus two days. 41 days.
 */
const SEEN_KEEP_MS = RETENTION_MS + RKEY_GRACE_MS + RKEY_MARGIN_MS + 2 * 24 * 3600_000;
/** Until when the server asked this device to leave an inbox or an action alone (lib/clock.ts): only waits of more than 2 minutes. */
const HOLDS_KEY = 'holds';
/** Shared uploads of forwarded files this device finished (ids on the server), newest last. */
const SHARED_UPLOADS_KEY = 'sharedUploads';
const SHARED_UPLOADS_KEPT = 100;
/** Name of the chat with myself. */
export const NOTES_NAME = 'Notes';
/** Default names it had before: an existing chat still called so is renamed. */
const OLD_NOTES_NAMES = ['Saved Messages', 'Notes to self'];
/** A message from a newer cha7 waits this long for an app update, then is dropped. */
const UNKNOWN_WAIT_MS = 7 * 24 * 3600_000;
/** At most this many such messages wait per sender. */
const MAX_UNKNOWN_PER_SENDER = 20;
/** Messages loaded when a chat opens, and added by each "earlier messages" page. */
const HISTORY_PAGE = 200;
/** The loaded window never holds more than this: paging one way drops rows at the other end. */
const WINDOW_MAX = HISTORY_PAGE * 3;
/** Back at the newest message with more than this loaded: the window shrinks to one page. */
const TRIM_ABOVE = HISTORY_PAGE * 2;
/** Object URLs of photos / audio / files kept ready while nothing shows them (the ones in use don't count). */
const URL_CACHE = 40;
// The rules for received messages (and these two helpers) live in batch.ts.
export { displayName, preview };

/** What the composer hands over for a photo, audio or any other file. */
export interface Attachment {
  kind: MediaKind;
  data: Blob;
  mime: string;
  w?: number;
  h?: number;
  dur?: number;
  /** A recorded voice note's waveform (MediaPayload.wave). */
  wave?: string;
  thumb?: string;
  fname?: string;
}

export type AutoDownload = 'always' | 'small' | 'never';
const AUTO_DOWNLOAD_KEY = 'autoDownload';
const READ_RECEIPTS_KEY = 'readReceipts';
const GROUP_READ_RECEIPTS_KEY = 'groupReadReceipts';
export type PushTestAnswer = Extract<ServerFrame, { t: 'pushtest' }>;
/** Show received photos blurred until opened (Settings › Privacy). Off by default. */
const BLUR_PHOTOS_KEY = 'blurPhotos';
/** Settings › General, all kept on this device: the timer new chats start with (seconds), */
const DEFAULT_TTL_KEY = 'defaultTtl';
/** after how many days stored files are removed by themselves (0: never), */
const AUTO_CLEAN_KEY = 'autoClean';
/** no message previews in the chat list, and the cover in the app switcher (unset: on while the app lock is on). */
const HIDE_PREVIEWS_KEY = 'hidePreviews';
const HIDE_SWITCHER_KEY = 'hideSwitcher';
/**
 * Rows written before the `byMedia` and `byStar` indexes have their keys (db.ts `indexRows` ran through).
 * The number says for which indexes: 2 is both. ('mediaIndexed', the flag of the first one alone, is no longer read.)
 */
const ROWS_INDEXED_KEY = 'rowsIndexed';
const ROWS_INDEXED = 2;
/** kv: 32 random bytes only this device has; a received file's id on this device is made with them (`localFileId`). */
const FILE_SALT_KEY = 'fileSalt';
/** The choices for "Remove local copies … older than" (days; 0: never). */
export const AUTO_CLEAN_DAYS: readonly { days: number; label: string }[] = [
  { days: 0, label: 'Never' },
  { days: 30, label: '30 days' },
  { days: 90, label: '90 days' },
];
/** The old-media clean-up looks at most this often (it rides on the disappearing-messages timer). */
const AUTO_CLEAN_EVERY_MS = 3600_000;
/** What the storage page shows: this device's stored files in all, and the chats that hold the most. */
export interface StorageUse {
  bytes: number;
  files: number;
  top: { pub: string; name: string; bytes: number }[];
}
/** P2P chat through the TURN relay only, so the contact never learns my IP. */
const P2P_RELAY_ONLY_KEY = 'p2pRelayOnly';
/** The admin's "Max group size", as the inbox last said it (kept for a start without a connection). */
const MAX_GROUP_KEY = 'maxGroup';
/** kv: my own server's public key, as the last hello told it (a group with members on other servers names servers by key). */
const SERVER_KEY_KEY = 'serverKey';
/** The instance's file-size limit as the last hello gave it, kept so it is right before the next connection. */
const MAX_FILE_KEY = 'maxFile';
/** Set once the server said this account was removed: no more connects or sends. */
const REMOVED_KEY = 'accountRemoved';
/** Shown while this device has the account but not its rotating keys yet (another device of mine hands them over). */
const KEYS_WAITING = 'This device is waiting for its keys. Open cha7 on your other device once.';
/** sessionStorage: this device was just wiped because another device forgot it (the start page says so). */
export const FORGOTTEN_FLAG = 'cha7-forgotten';
/** Logging out: how long a connection may take to come, the copies for my other devices may take to leave, and the server to answer. */
const LEAVE_CONNECT_MS = 5_000;
const LEAVE_DRAIN_MS = 5_000;
const LEAVE_WAIT_MS = 8_000;
/** "Only small files": up to 1 MB (most voice notes and photos). */
export const SMALL_MEDIA_BYTES = 1024 * 1024;

/** When the last sweep for expired view-once messages ran (at most once a day: it walks every stored message). */
const ONCE_SWEEP_KEY = 'onceSweep';
const ONCE_SWEEP_EVERY_MS = 24 * 3600_000;
/** When the notes' trash was last looked through for notes whose 30 days are over (once a day). */
const TRASH_SWEEP_KEY = 'trashSweep';
const TRASH_SWEEP_EVERY_MS = 24 * 3600_000;
/** The first look after the start waits this long: what my other devices did meanwhile (a note taken back) is in by then. */
const TRASH_SWEEP_WAIT_MS = 60_000;

/** What a view-once message held, handed to the screen for its one showing. Only in memory: the device no longer has it. */
export interface OnceContent {
  k: OnceKind;
  /** The message text, or the caption of its photo, audio or file. */
  text: string;
  /** The photo, audio, video or file (a file: typed application/octet-stream, only good for saving). */
  data: Blob | null;
  mime: string;
  fname?: string;
  dur?: number;
}

/** At most this many chats can be pinned to the top of the list. */
export const MAX_PINNED = 5;
/** The inbox is asked what it holds for later at most this often, and a scheduled message that is overdue is looked at again after this long. */
const HELD_ASK_GAP_MS = 60_000;
const HELD_LOOK_AGAIN_MS = 15 * 60_000;
/** Disappearing messages that are due are looked for this often while the app is open (one index read). */
const EXPIRE_SWEEP_MS = 30_000;

/** Colours a round picture without a photo can have (see Avatar.svelte `.tN`): the logo's four, then orange, purple, lime, teal. */
const AVATAR_TINTS = 8;

/** An import of notes pauses after this many, until my other devices' copies have left (a burst counts against the server's daily limit). */
export const NOTE_IMPORT_BATCH = 200;

/** Forward (single message or a selection): at most this many chats, and this many messages, at once. */
export const MAX_FORWARD_CHATS = 3;
export const MAX_FORWARD_MESSAGES = 30;

/** What this browser says about itself, for the device's own name ("Chrome on Windows"; shared/src/devicename.ts). */
function platformHints(): PlatformHints {
  if (typeof navigator === 'undefined') return {};
  const n = navigator as Navigator & { userAgentData?: UaData | null; brave?: unknown };
  return { ua: n.userAgent, uaData: n.userAgentData ?? null, touch: n.maxTouchPoints, brave: !!n.brave };
}

export class Chats {
  status = $state<Status>('connecting');
  /**
   * Raw state (not deeply reactive): a list is always replaced, never edited
   * in place, so no row needs a tracking proxy. Saves memory and work with
   * hundreds of rows (Safari especially).
   */
  contacts = $state.raw<Contact[]>([]);
  /** Pub of the open chat, or null. */
  active = $state<string | null>(null);
  /** Raw state, like `contacts`: replaced on every change, never edited in place. */
  messages = $state.raw<Message[]>([]);
  /** Last send error that needs the user's attention (not network trouble). */
  error = $state('');
  /** The chat that error belongs to (null: it concerns the whole app). */
  errorPeer = $state<string | null>(null);
  /** How far this device's clock is off, in ms, if that is worth telling (a minute or more; above 0: slow). The app corrects for it. */
  clockOff = $state(0);
  /** The server turned this device away five times in a row: the app stopped trying by itself (lib/clock.ts, `Inbox.refused`). */
  refused = $state(false);
  /** The server asked this device to leave its own inbox alone until then (0: it didn't). The device clock. */
  held = $state(0);
  /** For five minutes nothing got to the server though the device is online: a network that blocks it (`Inbox.notReached`). */
  unreachable = $state(false);
  /** Messages written but not yet taken by the server. */
  queued = $state(0);
  /** The same per chat (a contact's key or a group's id): how many of its messages wait. */
  queuedBy = $state<Record<string, number>>({});
  /** Older messages exist on this device beyond the loaded window. */
  hasOlder = $state(false);
  loadingOlder = $state(false);
  /**
   * Newer messages exist on this device beyond the loaded window (after a jump
   * far back, or after paging far up). New messages are then not shown until
   * the window reaches the newest again (`loadNewer`, `loadLatest`).
   */
  hasNewer = $state(false);
  loadingNewer = $state(false);
  /** First unread message when the chat was opened, for the "Unread" divider. */
  unreadFrom = $state<string | null>(null);
  /** All devices of this account (from the server), and which one this is. */
  devices = $state<DeviceInfo[]>([]);
  /** The server forgets a device not seen for this many days (0: not told yet). */
  forgetDays = $state(0);
  deviceId = '';
  /**
   * The names of my devices: the one each gave itself ("Chrome on Windows") and
   * the ones I typed. Kept on this device (and in backups and a device link);
   * my other devices get them as encrypted sync items, the server never sees one.
   */
  deviceNames = $state<DeviceNames>({});
  /** The name this device gives itself (from its browser and system). */
  private ownName = '';
  /** Server's Web Push key (empty when push isn't configured). */
  vapid = $state('');

  /** Set by the UI: called for a new message while the tab is hidden. */
  onNotify: ((title: string, body: string, pub: string) => void) | null = null;
  /** Set by the UI: called when a call starts ringing while the tab is hidden. */
  onCallNotify: ((name: string, pub: string) => void) | null = null;

  private inbox: Inbox;
  /** This device's rotating keys (forward secrecy) and the ones known of my contacts. */
  private keys: KeyRing;
  /**
   * P2P chats (direct, in memory only). Its signaling is sent at once with
   * `inbox.send`: never through the outbox (an offer is useless a minute
   * later), and with no copy for my other devices.
   */
  readonly p2p: P2p;
  /** Voice calls: set up over the same signaling as P2P chats, same rules (see lib/call.svelte.ts). */
  readonly calls: Calls;
  /** Voice calls in group chats: a connection to every other person in the call (see lib/groupcall.svelte.ts). */
  readonly gcalls: GroupCalls;
  /**
   * Receipts waiting to be sent, batched per peer ("<peer>", or "<peer> <group>"
   * for a group message). `due`: when the batch leaves by itself (3 s; a
   * minute for "delivered" and "read" in a group, see receipts.ts).
   */
  private pending = new Map<string, { delivered: Set<string>; read: Set<string>; opened: Set<string>; due: number }>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  /** When `flushTimer` fires. */
  private flushAt = 0;
  /** Saves of `pending`, one after another (the latest state wins). */
  private pendingSave: Promise<void> = Promise.resolve();
  /**
   * The outbox is flushed in two lanes side by side (see `laneOf` in outbox.ts):
   * what goes to my own inbox, and what goes to anyone else. Each has its own
   * flush (one at a time, asked again while it runs: once more after), and
   * its own retry while something of it is still queued (see `nextRetry`):
   * `timer` and when it fires (`at`), the wait the next failed flush gets
   * (`delay`: 5 s, doubling to 1 min; short again once nothing fails), and
   * what the log last said about a flush (`note`: the same line is not
   * written again and again).
   */
  private lanes: Record<Lane, LaneState & { timer: ReturnType<typeof setTimeout> | null; at: number; delay: number; note: string }> = {
    peers: { flushing: false, again: false, timer: null, at: 0, delay: RETRY_MIN_MS, note: '' },
    own: { flushing: false, again: false, timer: null, at: 0, delay: RETRY_MIN_MS, note: '' },
  };
  /** Chats being marked as read right now (`readAll`): a second call for the same chat joins the first, which then goes round once more. */
  private reading = new Map<string, { again: boolean; run: Promise<void> }>();
  private downloading = new Set<string>();
  /** Files the server knows by another id than their row's (`media.src`), by upload (see `fetchMedia`): the row that loads each one, and its id once the file is on this device (null: it failed). */
  private srcLoads = new Map<string, Promise<string | null>>();
  /** Shared uploads of forwarded files that are done (see `sharedUploaded`); null: not read from the database yet. */
  private sharedUp: string[] | null = null;

  constructor(private me: Identity) {
    // A call's offer is marked as one: the other side's closed apps then show "Incoming call" (a push that says only that).
    // Its end is too: they stop ringing.
    const send = (peer: string, payload: P2pPayload, ring: Ring) => this.inbox.send(peer, toB64url(randomBytes(16)), clockNow(), payload, false, ring);
    const signal = (peer: string, payload: P2pPayload) => send(peer, payload, false);
    const callSignal = (peer: string, payload: P2pPayload) =>
      send(peer, payload, payload.kind === 'call' ? true : payload.kind === 'end' || payload.kind === 'taken' ? 'over' : false);
    const relays = (fresh: boolean) => turnServers(me, fresh);
    this.p2p = new P2p(me.pub, signal, relays, (peer) => this.nearKeyFor(peer));
    this.calls = new Calls(me.pub, callSignal, relays, () => this.p2p.relayOnly, relayAllowanceGone, () => this.gcalls.call !== null);
    this.calls.onRing = (peer) => {
      const c = this.contacts.find((x) => x.pub === peer);
      if (c && typeof document !== 'undefined' && document.hidden) this.onCallNotify?.(displayName(c), peer);
    };
    this.gcalls = new GroupCalls(
      me.pub,
      // To my own key: only my other devices care (a call rings there too), so nothing goes with one device.
      (to, payload, ring) =>
        to === me.pub && !this.multi ? Promise.resolve() : this.inbox.send(to, toB64url(randomBytes(16)), clockNow(), payload, false,
          // The call is over, or I answered or declined it here: devices that still ring stop.
          ring || (payload.kind === 'end' || (to === me.pub && (payload.kind === 'join' || payload.kind === 'leave')) ? 'over' : false)),
      relays,
      () => this.p2p.relayOnly,
      (g) => this.groupCallMembers(g),
      // How a group call ended is a line in the group's chat, kept where the 1:1 ones are (a group's id is never a contact's key).
      (g, n) => {
        if (n) this.calls.notes[g] = n;
        else delete this.calls.notes[g];
      },
      () => this.calls.call !== null,
    );
    this.gcalls.onRing = (g) => {
      const c = this.contacts.find((x) => x.pub === g);
      if (c && typeof document !== 'undefined' && document.hidden) this.onCallNotify?.(displayName(c), g);
    };
    this.keys = new KeyRing(me, kvKeys);
    // Rotating keys that didn't come with a backup or a link: every backup
    // file made before can't bring them back, so ask for a new one.
    this.keys.onNew = (reset) => {
      void kvUpdate<StoredIdentity | undefined>('identity', (s) => (s?.backedUpAt ? { ...s, backedUpAt: null } : s)).catch(() => {});
      // A passkey backup's data holds the old chain: it is uploaded again at the next chance.
      void passkeyStale().catch(() => {});
      // A new chain in place of one no device has: the reminders my inbox holds are sealed to the old one. Put again.
      if (reset) this.later(() => this.reputReminders());
    };
    // The membership certificate: the stored one to start with; a newer one from the inbox is
    // written back only now and then (lib/cert.ts), never on every connect.
    certInit(me, (cert) => void kvUpdate<StoredIdentity | undefined>('identity', certIntoIdentity(cert)).catch(() => {}));
    this.inbox = new Inbox(me, {
      homeOf: (pub) => this.homeOf(pub),
      routeOf: (pub) => this.routeOf(pub),
      homeWas: (pub) => this.contacts.find((x) => x.pub === pub && !x.group)?.hwas ?? [],
      onServer: (o) => void this.serverNews(o).catch(() => {}),
      onLater: (o) => this.laterDone(o),
      keepAliveHidden: () => this.keepAliveHidden,
      onKeys: (s) => {
        if (s === 'waiting') {
          this.errorPeer = null;
          this.error = KEYS_WAITING;
        } else if (this.error === KEYS_WAITING) this.error = '';
      },
      onStatus: (s) => {
        this.status = s;
        // Remembered: after a reload the app doesn't connect or send again (each try costs requests).
        if (s === 'removed') void kvSet(REMOVED_KEY, true);
        // 'unproven': the server turned this device away as forgotten but showed no
        // statement signed by my account key. Nothing is deleted on its word; the app
        // stops connecting (until it is opened again) and says so.
        if (s === 'removed' || s === 'forgotten' || s === 'unproven') {
          this.p2p.end();
          this.calls.end();
          this.gcalls.end();
        }
        if (s === 'forgotten') {
          // My own "Log out this device": lib/logout.ts deletes what is here.
          if (this.leaving) this.leaving();
          else void this.wipeForgotten();
        }
        if (s === 'online') {
          void this.flushOutbox();
          void this.retryDownloads();
          void this.retryNotes();
          void this.checkHeld().catch(() => {});
        }
      },
      onRefused: () => this.clockChanged(),
      onUnreachable: (on) => (this.unreachable = on),
      onBatch: (items) => this.receiveBatch(items),
      contactsFrame: () => this.contactsFrame(),
      deviceId: () => this.deviceId,
      onPushTest: (f) => {
        const done = this.pushTestDone;
        this.pushTestDone = null;
        done?.(f);
      },
      onHello: (h) => {
        this.devices = h.devices;
        this.forgetDays = typeof h.forgetDays === 'number' && h.forgetDays > 0 ? h.forgetDays : 0;
        if (typeof h.maxFile === 'number' && h.maxFile > 0) {
          this.maxFile = Math.min(MAX_MEDIA_BYTES, h.maxFile);
          void kvSet(MAX_FILE_KEY, this.maxFile).catch(() => {});
        }
        if (typeof h.keep === 'number' && h.keep > 0) this.retention = Math.min(RETENTION_MS, h.keep);
        if (typeof h.maxGroup === 'number' && h.maxGroup >= MIN_GROUP_CREATE) {
          this.maxGroup = Math.min(MAX_GROUP_MEMBERS, Math.floor(h.maxGroup));
          void kvSet(MAX_GROUP_KEY, this.maxGroup).catch(() => {});
        }
        // (The key signed for is asked for with proof, lib/serverkey.ts; a hello that names another one makes the app ask again.)
        if (typeof h.sk === 'string') serverKeyHint(h.sk);
        if (typeof h.sk === 'string' && PUBKEY_RE.test(h.sk) && h.sk !== this.sk) {
          this.sk = h.sk;
          void kvSet(SERVER_KEY_KEY, h.sk).catch(() => {});
        }
        this.vapid = h.vapid;
        this.otherDevices = h.devices.some((d) => d.id !== this.deviceId);
        void kvSet('otherDevices', this.otherDevices);
        void this.refreshPush();
        this.later(() => this.devicesListed());
      },
      onDevSeen: (id, seen) => {
        // Another device of mine connected after this one got its list: it is here now, not away.
        if (id === this.deviceId) return;
        const known = this.devices.some((d) => d.id === id);
        this.devices = known
          ? this.devices.map((d) => (d.id === id ? { ...d, seen: Math.max(d.seen, seen), on: true } : d))
          : [...this.devices, { id, added: seen, seen, push: false, on: true }];
        // A device this one never told its name to.
        if (!known) this.later(() => this.tellDeviceName());
      },
    }, this.keys);
  }

  get sorted(): Contact[] {
    return [...this.contacts]
      .filter((c) => c.status !== 'request' && !c.group?.invite && !c.archived)
      // Pinned chats first, and my notes first among them (unpinned, they sort like any chat).
      .sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || (a.pinned ? Number(this.isNotes(b.pub)) - Number(this.isNotes(a.pub)) : 0) || b.lastTs - a.lastTs);
  }
  /** Archived chats, newest first: out of the list, behind its "Archived" entry. */
  get archived(): Contact[] {
    return [...this.contacts].filter((c) => !!c.archived && c.status !== 'request' && !c.group?.invite).sort((a, b) => b.lastTs - a.lastTs);
  }
  /** Message requests, and group chats that wait for my Join or Ignore (someone added me, or added me back). */
  get requests(): Contact[] {
    const at = (c: Contact) => c.group?.invite?.at ?? c.lastTs;
    return [...this.contacts].filter((c) => c.status === 'request' || !!c.group?.invite).sort((a, b) => at(b) - at(a));
  }
  /** Goes up when a mute ended, and with a new day ("until tomorrow" is "until today" then): what asks `isMuted` is drawn again. */
  muteEnded = $state(0);
  private muteLooked = 0;
  /** Is this chat muted now? (A mute for a time ends by itself, lib/mute.ts.) */
  isMuted(c: Contact): boolean {
    void this.muteEnded;
    return isMuted(c, clockNow());
  }
  /** Did a mute end since the last look? Then the badge and the icons follow. */
  private lookMutes(): void {
    const now = clockNow();
    const from = this.muteLooked;
    this.muteLooked = now;
    // (Either way: a corrected clock may run back over an end.)
    if (this.contacts.some((c) => c.muted && c.mutedUntil && c.mutedUntil > Math.min(from, now) && c.mutedUntil <= Math.max(from, now)) || new Date(from).toDateString() !== new Date(now).toDateString()) this.muteEnded++;
  }
  get unreadTotal(): number {
    // A muted chat still shows its own badge; it just doesn't nag from outside.
    // (A muted group still counts the messages that mention me.)
    // A group that waits for my Join or Ignore counts as one; so does a chat I marked as unread.
    return this.contacts.reduce(
      (n, c) => n + (c.status === 'blocked' ? 0 : this.isMuted(c) ? (c.group?.mentions ?? 0) : c.unread + (c.group?.invite ? 1 : 0) + (c.marked && !c.unread ? 1 : 0)),
      0,
    );
  }
  /** People I can start a chat or a group with: accepted contacts (no groups, not my notes), by name. */
  get people(): Contact[] {
    return this.contacts
      .filter((c) => !c.group && c.status === 'accepted' && c.pub !== this.me.pub)
      .sort((a, b) => displayName(a).localeCompare(displayName(b)));
  }
  get activeContact(): Contact | undefined {
    return this.contacts.find((c) => c.pub === this.active);
  }
  /** My own display name, for exports. */
  get myName(): string {
    return this.me.name;
  }

  /** True when this account has other devices to keep in step. */
  /** Last known answer, kept across reloads: sends right after opening (before the server lists devices) still sync. */
  private otherDevices = false;
  private unknownShown = false;
  /** Messages from a newer app left waiting on the server, per sender (this session). */
  private unknownIds = new Map<string, Set<string>>();

  /** "Notes": a chat with my own key. Never sent anywhere; only synced to my devices. */
  isNotes(pub: string | null | undefined): boolean {
    return pub === this.me.pub;
  }

  /** The notes chat is always in the list (pinned the first time). */
  private async ensureNotes(): Promise<void> {
    const have = await getContact(this.me.pub);
    if (have) {
      // Renamed to "Notes" (only an old default name: a name I chose stays).
      if (OLD_NOTES_NAMES.includes(have.name)) await this.save({ ...have, name: NOTES_NAME });
      return;
    }
    await this.save({ ...this.blank(this.me.pub, NOTES_NAME, 'accepted'), pinned: true, lastText: 'Messages to yourself, on all your devices' });
  }

  get multi(): boolean {
    return this.otherDevices || this.devices.some((d) => d.id !== this.deviceId);
  }

  async start(): Promise<void> {
    this.deviceId = (await kvGet<string>('deviceId')) ?? '';
    if (!this.deviceId) {
      this.deviceId = toB64url(randomBytes(16));
      await kvSet('deviceId', this.deviceId);
    }
    await this.loadDeviceNames().catch(() => {});
    this.otherDevices = (await kvGet<boolean>('otherDevices')) === true;
    this.readReceipts = (await kvGet<boolean>(READ_RECEIPTS_KEY)) === true;
    this.groupReadReceipts = (await kvGet<boolean>(GROUP_READ_RECEIPTS_KEY)) === true;
    const mf = await kvGet<number>(MAX_FILE_KEY);
    if (typeof mf === 'number' && mf > 0) this.maxFile = Math.min(MAX_MEDIA_BYTES, mf);
    const mg = await kvGet<number>(MAX_GROUP_KEY);
    if (typeof mg === 'number' && mg >= MIN_GROUP_CREATE && mg <= MAX_GROUP_MEMBERS) this.maxGroup = mg;
    const sk = await kvGet<string>(SERVER_KEY_KEY);
    if (typeof sk === 'string' && PUBKEY_RE.test(sk) && !this.sk) this.sk = sk;
    this.blurPhotos = (await kvGet<boolean>(BLUR_PHOTOS_KEY)) === true;
    const dt = await kvGet<number>(DEFAULT_TTL_KEY);
    if (isTtl(dt)) this.defaultTtl = dt;
    const ac = await kvGet<number>(AUTO_CLEAN_KEY);
    if (AUTO_CLEAN_DAYS.some((x) => x.days === ac)) this.autoClean = ac as number;
    this.hidePreviews = (await kvGet<boolean>(HIDE_PREVIEWS_KEY)) === true;
    const hs = await kvGet<boolean>(HIDE_SWITCHER_KEY);
    this.hideSwitcher = typeof hs === 'boolean' ? hs : null;
    await this.ownFilesOnce();
    this.indexed = this.indexOnce();
    this.p2p.relayOnly = (await kvGet<boolean>(P2P_RELAY_ONLY_KEY)) === true;
    const ad = await kvGet<AutoDownload>(AUTO_DOWNLOAD_KEY);
    if (ad === 'small' || ad === 'never') this.autoDownload = ad;
    await this.ensureNotes();
    this.contacts = await listContacts();
    await this.loadHeld().catch(() => {});
    this.noteQueued(await this.outbox());
    await this.restorePending();
    if ((await kvGet<boolean>(REMOVED_KEY)) === true) {
      // Removed earlier: show it, never connect again.
      this.inbox.ended = true;
      this.status = 'removed';
      return;
    }
    // The clock correction from last time, so the first connect is signed right.
    // Then the server's time is asked for (a plain file: no Function request).
    clockRestore(await kvGet<number>(CLOCK_KEY).catch(() => undefined));
    // And the waits the server asked for: a reload must not make the app ask again before they are over.
    heldRestore(await kvGet<unknown>(HOLDS_KEY).catch(() => undefined));
    // And the time nothing is deleted before (lib/clock.ts `sweepNow`).
    sweepRestore(await kvGet<number>(CLOCK_HIGH_KEY).catch(() => undefined));
    // Seen-ids are kept for as long as a key that opens their message can exist: until then
    // the same message, delivered a second time, is known and not taken again.
    void pruneSeen(sweepNow(), SEEN_KEEP_MS).catch(() => {});
    this.clockSaved = clockOffset();
    this.offClock ??= onClock(() => this.clockChanged());
    this.clockChanged();
    void syncClock();
    await this.keys.load();
    // Disappearing messages that ran out while the app was closed go before anything is shown.
    await this.sweepExpired().catch(() => {});
    this.expireTimer = setInterval(() => {
      this.lookMutes();
      void this.sweepExpired().catch(() => {});
      void this.sweepOldMedia().catch(() => {}); // looks once an hour
    }, EXPIRE_SWEEP_MS);
    void this.sweepOldMedia().catch(() => {});
    this.inbox.start();
    // My profile photo, to whoever should have it and doesn't (a send that never got queued).
    this.later(() => this.shareAvatar());
    // View-once messages nobody opened in 14 days go, also in chats that are never opened.
    void this.sweepOnce().catch(() => {});
    this.onceTimer = setInterval(() => {
      void this.sweepOnce().catch(() => {});
      void this.sweepTrash().catch(() => {});
    }, 6 * 3600_000);
    // Notes that were in the trash for 30 days go for good.
    this.trashTimer = setTimeout(() => void this.sweepTrash().catch(() => {}), TRASH_SWEEP_WAIT_MS);
  }

  private onceTimer: ReturnType<typeof setInterval> | null = null;
  private trashTimer: ReturnType<typeof setTimeout> | null = null;
  private expireTimer: ReturnType<typeof setInterval> | null = null;

  /**
   * Another device of mine forgot this one, and the inbox showed the statement
   * signed by my account key (lib/inbox.ts checks it; a bare close code never
   * gets here): wipe everything here (that is what "Forget" means to the
   * person who chose it) and go back to the start page, which says why.
   */
  private async wipeForgotten(): Promise<void> {
    this.stop();
    try {
      sessionStorage.setItem(FORGOTTEN_FLAG, '1');
    } catch {
      // storage off: the start page just won't say why
    }
    await wipeLocal().catch(() => {});
    location.replace('/');
  }

  /** Set while the server is asked to forget this very device (`leave`): called when it showed that it did. */
  private leaving: (() => void) | null = null;

  /**
   * "Log out this device" (lib/logout.ts): the copies for my other devices go
   * out first, then the server is told to forget this device, with the same
   * signed statement as for another one, and the app stops. Nothing is deleted
   * here. True: no list of mine has this device any more. False: the server
   * could not be told, or didn't answer in time.
   */
  async leave(): Promise<boolean> {
    let gone = false;
    // Just opened, or between two connections: it may be there in a moment.
    if ((this.status === 'connecting' || this.status === 'offline') && navigator.onLine !== false) {
      this.inbox.poke();
      for (const until = Date.now() + LEAVE_CONNECT_MS; Date.now() < until && (this.status === 'connecting' || this.status === 'offline'); ) await new Promise((r) => setTimeout(r, 200));
    }
    if (this.status === 'online') {
      await this.ownDrained(LEAVE_DRAIN_MS).catch(() => {});
      gone = await new Promise<boolean>((done) => {
        const late = setTimeout(() => done(false), LEAVE_WAIT_MS);
        this.leaving = () => {
          clearTimeout(late);
          done(true);
        };
        this.sendUnlink(this.deviceId);
      });
    }
    // (Removed from the server, or forgotten before: there is no list with this device in it.)
    gone ||= this.status === 'removed' || this.status === 'unproven' || this.status === 'forgotten';
    this.stop();
    return gone;
  }

  /**
   * Signed requests are only accepted within 2 minutes of the server's time.
   * The app corrects a device clock that is off (lib/clock.ts); here is what
   * the person is told. Called when the correction changes, when the app
   * stops or starts asking a server that keeps refusing it, and when a wait
   * the server asked for begins or ends.
   */
  private clockChanged(): void {
    this.clockOff = clockTell();
    this.refused = this.inbox.refused || signedRefusals.stopped;
    this.held = heldTill(`/inbox/${this.me.pub}/ws`);
    const holds = heldDump();
    if (holds) void kvSet(HOLDS_KEY, holds).catch(() => {});
    // Remembered: the next start signs with it at once, before any answer came.
    if (clockOffset() !== this.clockSaved) {
      this.clockSaved = clockOffset();
      void kvSet(CLOCK_KEY, this.clockSaved).catch(() => {});
    }
  }
  private clockSaved = 0;
  private offClock: (() => void) | null = null;

  /** What the notice says while the server keeps turning this device away ('' if it doesn't). */
  get refusedNote(): string {
    // The server said how long to wait (this inbox is over its daily limit, most often): no connect until then.
    if (this.held && this.status !== 'online' && this.status !== 'connecting') return heldText(this.held);
    if (!this.refused) return '';
    // No answer ever told the time: the clock can't be corrected, and it is the usual reason.
    if (!clockKnown()) return "Can't connect: check this device's date and time.";
    return "Can't connect: the server keeps turning this device away. cha7 tries again every 15 minutes.";
  }

  /** What Settings › General says about a wrong clock ('' if it is right). */
  get clockNote(): string {
    if (!this.clockOff) return '';
    return `This device's clock is ${clockOffText(this.clockOff)} ${this.clockOff > 0 ? 'slow' : 'fast'}. cha7 corrects for it; setting the time automatically is better.`;
  }

  stop(): void {
    this.offClock?.();
    this.offClock = null;
    for (const lane of LANES) {
      const st = this.lanes[lane];
      if (st.timer) clearTimeout(st.timer);
      st.timer = null;
    }
    if (this.onceTimer) clearInterval(this.onceTimer);
    this.onceTimer = null;
    if (this.trashTimer) clearTimeout(this.trashTimer);
    this.trashTimer = null;
    if (this.expireTimer) clearInterval(this.expireTimer);
    this.expireTimer = null;
    if (this.heldTimer) clearTimeout(this.heldTimer);
    this.heldTimer = null;
    // Waiting receipts are saved (savePending): the tab that runs the app next sends them.
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    this.p2p.dispose();
    this.calls.dispose();
    this.gcalls.dispose();
    cancelVoiceRec(); // a voice message being recorded: the microphone goes off
    this.inbox.stop();
    for (const pub of [...this.avUrls.keys()]) this.dropAvatarUrl(pub);
  }
  /**
   * Largest photo, video, audio or file the server accepts (admin setting, from
   * the inbox's hello; remembered). Until the first hello: the default setting.
   */
  maxFile = $state(DEFAULT_CONFIG.maxFileMB * MB);
  /** How long the server keeps undelivered messages and files, in ms (admin setting, from the inbox's hello). */
  retention = $state(RETENTION_MS);
  /** Most members a group chat may have, owner included (admin setting "Max group size", from the inbox's hello). */
  maxGroup = $state(MIN_GROUP_CREATE);
  /** My own server's public key ('' until a hello told it). */
  private sk = '';

  /** Background pop-ups are on: keep the socket while the page is hidden. */
  keepAliveHidden = false;
  /** Received photos and audio: download by themselves always, only small ones, or wait for a tap. */
  autoDownload = $state<AutoDownload>('always');
  /**
   * Send read receipts (green ticks) to my contacts. Off unless turned on:
   * they only see "delivered", and I don't see their "read" either.
   * Kept on this device.
   */
  readReceipts = $state(false);
  /**
   * Read receipts in group chats too. Off unless turned on, and only counts
   * while `readReceipts` is on (see receipts.ts): in a group every member
   * answers every message, so "read" is one more request per member. Off:
   * members get "delivered" only, and I don't see their "read" either. Kept
   * on this device.
   */
  groupReadReceipts = $state(false);
  /** Photos in chats and the gallery shown blurred until tapped (privacy over the shoulder). */
  blurPhotos = $state(false);
  /** The disappearing-messages timer a new chat starts with, in seconds (0: none). Kept on this device. */
  defaultTtl = $state(0);
  /** Stored photos, audio and files older than this many days are removed from this device by themselves (0: never). */
  autoClean = $state(0);
  /** The chat list shows names and "New message" only: no text, no "Photo", no file names. Kept on this device. */
  hidePreviews = $state(false);
  /** Cover the app while it is in the background (lib/cover.ts). null: not chosen, so it follows the app lock. */
  hideSwitcher = $state<boolean | null>(null);
  /** A reply waiting for the chat it belongs in ("Reply privately"): the chat view takes it when it opens. */
  replyDraft: { peer: string; quote: Quote } | null = null;
  /** The chat whose "Shared in this chat" opens with Clean up, as soon as the chat does (from the storage page). */
  cleanUpFor: string | null = null;
  /** "New note" was picked from the app icon's menu (the manifest's shortcut): the notes chat opens an empty note and clears this. */
  newNote = $state(false);
  /** Shared into cha7 from another app (lib/sharein.ts) and a chat was picked for it: the chat view takes it when it opens. */
  shareIn: { peer: string; files: File[]; text: string } | null = null;
  /** A message to show in its chat (a hit of the search across all chats): the chat view goes to it and clears this. */
  jump = $state.raw<{ peer: string; id: string } | null>(null);

  private pushTestDone: ((f: PushTestAnswer) => void) | null = null;

  /**
   * Asks the server to send a test push to every device of mine with push set
   * up, in 5 s. Resolves with each push service's answer, or null if the
   * server didn't answer (not connected).
   */
  testPush(): Promise<PushTestAnswer | null> {
    return new Promise((resolve) => {
      if (this.status !== 'online') return resolve(null);
      const timer = setTimeout(() => {
        if (this.pushTestDone === done) this.pushTestDone = null;
        resolve(null);
      }, 60_000);
      const done = (f: PushTestAnswer) => {
        clearTimeout(timer);
        resolve(f);
      };
      this.pushTestDone = done;
      this.inbox.sendFrame({ t: 'pushtest' });
    });
  }

  async setBlurPhotos(on: boolean): Promise<void> {
    this.blurPhotos = on;
    await kvSet(BLUR_PHOTOS_KEY, on);
  }

  /** The timer new chats start with (one of TTL_OPTIONS; 0: none). Chats that exist are not changed. */
  async setDefaultTtl(ttl: number): Promise<void> {
    if (ttl !== 0 && !isTtl(ttl)) return;
    this.defaultTtl = ttl;
    await kvSet(DEFAULT_TTL_KEY, ttl);
  }

  async setHidePreviews(on: boolean): Promise<void> {
    this.hidePreviews = on;
    await kvSet(HIDE_PREVIEWS_KEY, on);
  }

  async setHideSwitcher(on: boolean): Promise<void> {
    this.hideSwitcher = on;
    await kvSet(HIDE_SWITCHER_KEY, on);
  }

  /** Files older than `days` go from this device by themselves (0: never). Turning it on cleans up right away. */
  async setAutoClean(days: number): Promise<void> {
    if (!AUTO_CLEAN_DAYS.some((x) => x.days === days)) return;
    this.autoClean = days;
    await kvSet(AUTO_CLEAN_KEY, days);
    if (days) await this.sweepOldMedia(true);
  }

  /**
   * Page shown or hidden. Hidden with pop-ups off: tell the inbox this device
   * is away, so new messages are stored and pushed (a frozen phone can't ack).
   * With pop-ups on, the page itself notifies, so it stays "here".
   */
  setVisible(visible: boolean): void {
    this.inbox.setAway(!visible && !this.keepAliveHidden);
    // Back in front: a phone may have slept through the timer.
    if (visible) void this.sweepExpired().catch(() => {});
    // Going to the background (or closing): send every waiting receipt now.
    // A hidden page's timers are slowed down or frozen, so the minute a group
    // receipt may wait could become hours of "sent" on the author's screen.
    if (!visible && this.pending.size) void this.flushReceipts(true).catch(() => {});
  }

  poke(): void {
    // A person is here: what the app gave up on (a server that kept refusing it) gets one more try.
    resumeSigned('resume');
    this.inbox.poke();
    void this.flushOutbox();
  }

  private async contactsFrame(): Promise<ClientFrame | null> {
    const all = await listContacts();
    // My own "Notes" entry is no contact, and neither is a group chat: the server never hears of them.
    const people = all.filter((c) => !c.group && c.pub !== this.me.pub);
    const listed = people.filter((c) => c.status !== 'request');
    // Members of my groups who aren't contacts: no strangers to my inbox (see ContactState `group`).
    const known = new Set(listed.map((c) => c.pub));
    const group = new Set<string>();
    for (const c of all) {
      if (!c.group || c.group.out) continue;
      for (const p of c.group.members) if (p !== this.me.pub && !known.has(p)) group.add(p);
    }
    // A device that never had contacts (e.g. right after a restore without
    // them) must not wipe the server's accept/block list.
    if (listed.length === 0 && group.size === 0 && !(await kvGet<boolean>('contactsEverSet'))) return null;
    const room = Math.max(0, MAX_CONTACTS - listed.length);
    return {
      t: 'contacts',
      accepted: listed.filter((c) => c.status === 'accepted').map((c) => c.pub),
      blocked: listed.filter((c) => c.status === 'blocked').map((c) => c.pub),
      ...(group.size && room ? { group: [...group].slice(0, room) } : {}),
    };
  }

  /**
   * How my inbox should treat `pub`: as my contact list says, else `group` if
   * they are in a group chat I am in, else a stranger (null). From the list
   * on screen, which mirrors the database.
   */
  private serverState(pub: string): ContactState | null {
    const c = this.contacts.find((x) => x.pub === pub && !x.group);
    if (c?.status === 'accepted' || c?.status === 'blocked') return c.status;
    return this.contacts.some((x) => x.group && !x.group.out && x.group.members.includes(pub)) ? 'group' : null;
  }

  /**
   * The members of a group changed (or I left one): tell my inbox about those
   * who are no contacts of mine. `group` while we share a group, back to
   * stranger when the last one is gone. Contacts keep their own state.
   */
  private tellMembers(pubs: string[]): void {
    for (const pub of new Set(pubs)) {
      if (pub === this.me.pub) continue;
      const s = this.serverState(pub);
      if (s === 'group' || s === null) this.inbox.sendFrame({ t: 'contact', pub, state: s });
    }
  }

  isGroup(pub: string | null | undefined): boolean {
    return isGroupId(pub);
  }

  /** A person's name in a group chat: mine for a contact, else the name they gave themselves. */
  memberName(pub: string, gid?: string | null): string {
    if (pub === this.me.pub) return this.me.name;
    const g = gid ? this.contacts.find((x) => x.pub === gid)?.group : undefined;
    return memberName(pub, this.contacts.find((x) => x.pub === pub && !x.group), g);
  }

  /** The name a member gave themselves, if known (an @mention is written with it). */
  memberOwnName(pub: string, gid: string): string {
    if (pub === this.me.pub) return this.me.name;
    return ownName(pub, this.contacts.find((x) => x.pub === pub && !x.group), this.contacts.find((x) => x.pub === gid)?.group);
  }

  /** The chat-list line for a chat's newest message (in a group: "Name: text"). */
  private lineFor(m: Message, c: Contact): string {
    return chatLine(m, c, (pub) => this.contacts.find((x) => x.pub === pub && !x.group));
  }

  private async save(c: Contact): Promise<void> {
    await putContact(c);
    this.remember(c);
  }

  /** Mirrors a stored contact into the UI list. */
  private remember(c: Contact): void {
    if (c.status !== 'request' && c.pub !== this.me.pub) this.contactsSet();
    const i = this.contacts.findIndex((x) => x.pub === c.pub);
    const next = [...this.contacts];
    if (i >= 0) next[i] = c;
    else next.push(c);
    this.contacts = next;
  }

  /** Saved once per session, not with every contact change (each received message changes one). */
  private everSet = false;

  /** This device has (or had) contacts: its list may replace the server's on connect (see contactsFrame). */
  private contactsSet(): void {
    if (this.everSet) return;
    this.everSet = true;
    void kvSet('contactsEverSet', true).catch(() => {
      this.everSet = false; // not saved: the next change tries again
    });
  }

  private blank(pub: string, name: string, status: Contact['status']): Contact {
    return blankContact(pub, name, status, clockNow());
  }

  /** Writes a message and mirrors it in the open chat. */
  private async store(m: Message): Promise<void> {
    await putMessage(m);
    this.mirror(m);
    this.noteUp(m);
  }

  // ---------- Notes as a collection (lib/notes.ts) ----------
  // The list view, the tag row and the search of the list work on one card
  // per note, built in one walk over the notes chat the first time it is
  // opened and kept in step from then on (a send, an edit, a delete, a copy
  // from another device of mine). Only the cards are kept, not the texts.

  /** One card per message of my notes chat; empty until `loadNotes` ran. */
  noteCards = $state.raw<NoteCard[]>([]);
  /** The cards are in (the list view shows "Loading…" until then). */
  notesReady = $state(false);
  private noteMap = new Map<string, NoteCard>();
  private notesRun: Promise<void> | null = null;
  /** While the walk runs: the notes that changed meanwhile (the walk must not put an older state over them). */
  private noteTouched: Set<string> | null = null;
  private notePub = false;

  /** Builds the cards (once; called when the notes chat opens). */
  loadNotes(): Promise<void> {
    this.notesRun ??= (async () => {
      const touched = (this.noteTouched = new Set<string>());
      try {
        await scanMessages(this.me.pub, (m) => {
          if (touched.has(m.id)) return;
          const card = noteCard(m);
          if (card) this.noteMap.set(m.id, card);
        });
      } finally {
        this.noteTouched = null;
      }
      this.notesReady = true;
      this.notesChanged();
    })().catch((e) => {
      // Tried again the next time the notes chat opens.
      this.notesRun = null;
      this.noteMap.clear();
      throw e;
    });
    return this.notesRun;
  }

  /** The cards as a new list, once for a burst of changes (an import adds hundreds in a row). */
  private notesChanged(): void {
    if (this.notePub) return;
    this.notePub = true;
    queueMicrotask(() => {
      this.notePub = false;
      this.noteCards = [...this.noteMap.values()];
    });
  }

  /** A row of the notes chat was written: its card follows. */
  private noteUp(m: Message): void {
    if (!this.notesRun || m.peer !== this.me.pub) return;
    this.noteTouched?.add(m.id);
    const card = noteCard(m);
    if (card) this.noteMap.set(m.id, card);
    else this.noteMap.delete(m.id);
    this.notesChanged();
  }

  /** Rows of the notes chat are gone. */
  private notesGone(ids: Iterable<string>): void {
    if (!this.notesRun) return;
    for (const id of ids) {
      this.noteTouched?.add(id);
      this.noteMap.delete(id);
    }
    this.notesChanged();
  }

  /** The notes chat changed in bulk (cleared, a chat history imported into it): the cards are built again. */
  private async notesReset(): Promise<void> {
    if (!this.notesRun) return;
    await this.notesRun.catch(() => {});
    this.noteMap.clear();
    this.notesRun = null;
    this.notesReady = false;
    this.notesChanged();
    await this.loadNotes().catch(() => {});
  }

  /**
   * Archives a note (or takes it back): out of the list view and the chat
   * view, behind "Archived". On my other devices too. `ids`: the note's
   * message, or every photo of an album.
   */
  async setNoteArchived(ids: string[], on: boolean): Promise<void> {
    const peer = this.me.pub;
    for (const id of ids) {
      const now = clockNow();
      let at = now;
      const row = await updateMessage(peer, id, (cur) => {
        if (!cur || cur.sys || cur.deleted || !!cur.arch === on) return undefined;
        // Newer than the change this device knows of, or the others would ignore it.
        at = Math.max(now, (cur.archAt ?? 0) + 1);
        const { arch: _a, ...rest } = cur;
        return { ...rest, ...(on ? { arch: true as const } : {}), archAt: at };
      });
      if (!row || !!row.arch !== on || row.archAt !== at) continue;
      this.mirror(row);
      this.noteUp(row);
      await this.syncOut({ t: 'sync', op: 'note', peer, id, arch: on, at }, false);
    }
    this.kickOwn();
  }

  /**
   * Moves a note to the trash (or takes it back): out of the list view, the
   * chat view and every search, under "Trash", and deleted for good after 30
   * days there (`sweepTrash`). On my other devices too. `ids`: the note's
   * message, or every photo of an album. Its files stay until it is deleted.
   */
  async setNoteTrashed(ids: string[], on: boolean): Promise<void> {
    const peer = this.me.pub;
    for (const id of ids) {
      const now = clockNow();
      let at = now;
      const row = await updateMessage(peer, id, (cur) => {
        if (!cur || cur.sys || cur.deleted || !!cur.trash === on) return undefined;
        // Newer than the change this device knows of, or the others would ignore it.
        at = Math.max(now, (cur.trashAt ?? 0) + 1);
        const { trash: _t, ...rest } = cur;
        return { ...rest, ...(on ? { trash: true as const } : {}), trashAt: at };
      });
      if (!row || !!row.trash !== on || row.trashAt !== at) continue;
      this.mirror(row);
      this.noteUp(row);
      await this.syncOut({ t: 'sync', op: 'note', peer, id, trash: on, at }, false);
    }
    // In the trash it is no longer the pinned note, and the chat list's line is another note's.
    if (on) await this.unpinGone(peer, ids);
    await this.refreshLast(peer);
    this.kickOwn();
  }

  /** "Delete for ever" in the trash: these notes go for good, with their files, on my other devices too. */
  async purgeNotes(ids: string[]): Promise<void> {
    const peer = this.me.pub;
    const rows: Message[] = [];
    for (const id of ids) {
      const m = await getMessage(peer, id);
      if (m?.trash) rows.push(m);
    }
    await this.deleteManyForMe(rows);
  }

  /** "Empty trash": every note in the trash goes for good. */
  async emptyTrash(): Promise<void> {
    const rows: Message[] = [];
    await scanMessages(this.me.pub, (m) => {
      if (m.trash) rows.push(m);
    });
    await this.deleteManyForMe(rows);
  }

  /**
   * Notes whose 30 days in the trash are over are deleted for good on this
   * device, with their files. Nothing is sent: each device of mine does the
   * same by the time the note went to the trash. Looked at once a day.
   */
  private async sweepTrash(): Promise<void> {
    const peer = this.me.pub;
    const now = this.deleteTime();
    const last = await kvGet<number>(TRASH_SWEEP_KEY);
    if (typeof last === 'number' && last <= now && now - last < TRASH_SWEEP_EVERY_MS) return;
    const due: Message[] = [];
    await scanMessages(peer, (m) => {
      if (trashDue(m, now)) due.push(m);
    });
    for (const m of due) await this.removeLocal(m);
    if (due.length) {
      const ids = new Set(due.map((m) => m.id));
      if (this.active === peer) this.messages = this.messages.filter((x) => !ids.has(x.id));
      await this.unpinGone(peer, ids);
      await this.refreshLast(peer);
    }
    await kvSet(TRASH_SWEEP_KEY, now);
  }

  /**
   * What my other devices get of a note's text: the text itself, or, for a
   * long note (over 10 KB), its caption (title and tags) and the encrypted
   * file the whole text travels in. The file's bytes are kept on this device
   * until they are uploaded (`uploadSelfCopy`).
   */
  private async noteCopy(text: string): Promise<{ text: string; note?: BlobRef }> {
    if (!isLongNote(text)) return { text };
    const bytes = utf8(text);
    const ref = newBlobRef(bytes.length);
    await putMedia(ref.id, new Blob([bytes as Uint8Array<ArrayBuffer>], { type: NOTE_FILE_TYPE }));
    return { text: noteCaption(text), note: ref };
  }

  private noteLoads = new Set<string>();

  /**
   * A long note from another device of mine: downloads its text (an
   * encrypted file in my own inbox), puts it on the row and lets the server
   * copy go. The row then is like any note: every word of it is found.
   */
  async fetchNote(peer: string, id: string): Promise<void> {
    const row = await getMessage(peer, id);
    const ref = row?.note;
    if (!row || !ref || row.deleted || peer !== this.me.pub || this.noteLoads.has(ref.id) || this.inbox.ended) return;
    this.noteLoads.add(ref.id);
    try {
      const bytes = await downloadFile(this.me, ref);
      let text: string | null = null;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } catch {
        text = null; // not a text: nothing this app made
      }
      // Onto the row as it is now: only if it still waits for this very file (a newer edit may have come).
      const now = await updateMessage(peer, id, (cur) => {
        if (!cur?.note || cur.note.id !== ref.id || cur.deleted) return undefined;
        const { note: _n, ...rest } = cur;
        return text === null ? { ...rest, note: { ...ref, error: 'This note could not be read.' } } : { ...rest, text };
      });
      this.inbox.sendFrame({ t: 'blobdone', id: ref.id, by: this.me.pub });
      if (now) {
        this.mirror(now);
        this.noteUp(now);
        await this.refreshLast(peer);
      }
    } catch (err) {
      const now = await updateMessage(peer, id, (cur) =>
        cur?.note && cur.note.id === ref.id ? { ...cur, note: { ...cur.note, error: err instanceof GoneError ? 'No longer on the server.' : err instanceof Error ? err.message : 'Download failed.' } } : undefined,
      );
      if (now?.note?.error) this.mirror(now);
    } finally {
      this.noteLoads.delete(ref.id);
    }
  }

  /** Long notes whose text never got here (the app was closed, no connection): tried again. */
  private async retryNotes(): Promise<void> {
    if (!this.isNotes(this.active)) return;
    for (const m of this.messages) {
      if (m.note && !m.deleted && !(m.note.error && m.note.error.startsWith('No longer'))) void this.fetchNote(m.peer, m.id);
    }
  }

  /** Shows a stored message in the open chat (if it belongs to the loaded window). */
  private mirror(m: Message): void {
    if (this.opening === m.peer) this.openStale = true;
    if (this.active !== m.peer) return;
    const i = this.messages.findIndex((x) => x.id === m.id);
    if (i >= 0) {
      const next = [...this.messages];
      next[i] = m;
      this.messages = next;
      return;
    }
    // Older than the loaded page (e.g. a late receipt for an old message): it
    // lives in the database; splicing it in would leave a hole in the paging.
    if (this.hasOlder && this.messages.length && m.ts < this.messages[0].ts) return;
    // Newer than a window that doesn't reach the newest message: the same.
    if (this.hasNewer && this.messages.length && m.ts > this.messages[this.messages.length - 1].ts) return;
    // Late arrivals (e.g. my own message synced from another device) go to
    // their place in time, not to the bottom.
    let at = this.messages.length;
    while (at > 0 && this.messages[at - 1].ts > m.ts) at--;
    this.messages = [...this.messages.slice(0, at), m, ...this.messages.slice(at)];
  }

  // ---------- Incoming ----------
  // The rules for each message type are in batch.ts (pure, tested by
  // scripts/batch-test.ts). Here: one transaction per batch, then the screen
  // and everything that isn't storage.

  /**
   * One frame of received messages (up to 200 that waited on the server, or 1
   * live one). All of it is stored in one transaction; if that fails, each
   * message is tried by itself, in order, so one that can't be stored doesn't
   * hold back the others (it alone is not acked and comes again).
   */
  private async receiveBatch(items: Incoming[]): Promise<Taken[]> {
    try {
      return await this.takeBatch(items);
    } catch (e) {
      const why = (e as { name?: string } | null)?.name ?? 'error';
      diag(`could not store ${items.length === 1 ? 'a message' : `a batch of ${items.length}, trying one by one`}: ${why}`);
      if (items.length === 1) return ['failed'];
    }
    const out: Taken[] = [];
    for (const m of items) out.push(await this.takeBatch([m]).then((r) => r[0], (): Taken => 'failed'));
    return out;
  }

  /** Reads, decides and writes a batch in one transaction; after the commit, the screen and the side effects. */
  private async takeBatch(items: Incoming[]): Promise<Taken[]> {
    const t0 = performance.now();
    const ctx: BatchCtx = {
      me: this.me.pub,
      now: clockNow(),
      active: this.active,
      hidden: document.hidden,
      autoOk: (media) => this.autoOk(media),
      fileId: (peer, id) => this.fileId(peer, id),
      invitesKey: MY_INVITES_KEY,
      groupSigOk: (signer, s) => verify(signer, s.sig, groupSigningBytes(s)),
      selfHost: location.host,
      selfKey: this.sk,
    };
    const plan = await batchTx(batchNeeds(items, ctx), (state) => planBatch(state, items, ctx));
    try {
      this.applyPlan(plan);
    } catch (e) {
      // Stored is stored: the messages are acked whatever went wrong on the screen.
      diag(`stored a batch but could not show it: ${(e as { name?: string } | null)?.name ?? 'error'}`);
    }
    // Someone new wrote from another server: their contact row remembers which one (answers go there).
    // Only for a row this batch made: for a known contact the inbox has checked the server already.
    for (const [pub, home] of new Map(items.filter((m) => m.home && m.from !== this.me.pub).map((m) => [m.from, m.home!]))) {
      const c = await getContact(pub).catch(() => undefined);
      if (c && !c.group && c.home === undefined) await this.save({ ...c, home });
    }
    // How long received messages take to store (a slow chat opening may be waiting for this).
    if (items.length > 1) diag(`batch: ${items.length} messages stored in ${Math.round(performance.now() - t0)} ms`);
    return plan.unknown.map((trusted, i) => (trusted && this.mayWait(items[i]) ? 'wait' : plan.quiet[i] ? 'quiet' : 'done'));
  }

  /**
   * A message of a type this app doesn't know, from someone I trust: may it
   * wait on the server for an app update? Only a few, for a few days: a
   * modified app can't park junk on my inbox for 30 days (it comes back on
   * every connect and uses space).
   */
  private mayWait(m: Incoming): boolean {
    if (clockNow() - m.at > UNKNOWN_WAIT_MS) return false;
    let ids = this.unknownIds.get(m.from);
    if (!ids) this.unknownIds.set(m.from, (ids = new Set()));
    if (!ids.has(m.id) && ids.size >= MAX_UNKNOWN_PER_SENDER) return false;
    ids.add(m.id);
    if (!this.unknownShown) {
      this.unknownShown = true;
      this.errorPeer = null;
      this.error = 'A message came from a newer cha7. Reload the app to read it (it waits on the server).';
    }
    return true;
  }

  /** A committed batch: one update of the open chat and of the chat list, then what isn't storage. */
  private applyPlan(plan: BatchPlan): void {
    if (plan.closed && this.opening === plan.closed) this.opening = null;
    if (plan.closed && this.active === plan.closed) {
      this.deletedChat = plan.closed; // deleted on another device of mine: its view keeps no draft for it
      this.close();
    }
    this.mirrorAll(plan.rows);
    for (const m of plan.rows) this.noteUp(m);
    if (plan.dropped.length) {
      const gone = new Set(plan.dropped.filter(([peer]) => peer === this.active).map(([, id]) => id));
      if (gone.size) this.messages = this.messages.filter((m) => !gone.has(m.id));
      this.notesGone(plan.dropped.filter(([peer]) => peer === this.me.pub).map(([, id]) => id));
    }
    this.rememberAll(plan.contacts, plan.gone);
    let receipts = false;
    for (const e of plan.effects) {
      try {
        if (e.t === 'receipt') {
          // Another device of mine said "delivered" already: a "read" that would go out as "delivered" (read receipts off) is not sent.
          if (e.got && receiptOut(e.kind, { read: this.readReceipts, groupRead: this.groupReadReceipts }, !!e.g) === 'delivered') continue;
          this.noteReceipt(e.peer, e.kind, e.id, e.g);
          receipts = true;
        } else if (e.t === 'members') this.tellMembers(e.pubs);
        else if (e.t === 'gdrop') this.later(() => this.dropLeft(e.g, e.who));
        else if (e.t === 'notify') this.onNotify?.(e.title, e.body, e.pub);
        else if (e.t === 'fetch') void this.fetchMedia(e.msg);
        else if (e.t === 'fetchNote') void this.fetchNote(e.peer, e.id);
        else if (e.t === 'frame') this.inbox.sendFrame(e.frame);
        else if (e.t === 'dropUrl') this.dropUrl(e.id);
        else if (e.t === 'relast') this.later(() => this.refreshLast(e.peer));
        else if (e.t === 'p2p') {
          // P2P chat and voice calls share the payload: each takes its own kinds, and
          // decline / end go to both (the session id tells whose it is).
          // A late one is only for the calls: a call that rang while this device was away shows as missed.
          if (!e.late) this.p2p.onSignal(e.from, e.payload);
          this.calls.onSignal(e.from, e.payload, e.age, e.late);
        }
        else if (e.t === 'gcall') this.gcalls.onSignal(e.from, e.payload, e.age, e.late);
        else if (e.t === 'share') this.later(() => this.shareFile(e.peer, e.id));
        else if (e.t === 'gtimer') this.later(() => this.tellTimer(e.g, e.who));
        else if (e.t === 'started') this.later(() => this.startTimer(e.pub, true));
        else if (e.t === 'avatar') this.later(() => this.shareAvatar());
        else if (e.t === 'avatarAsk') this.later(() => this.queueControl(e.pub, { t: 'avatar', at: 1, img: '', ask: true }));
        else if (e.t === 'devnames') this.deviceNames = e.names;
        else if (e.t === 'held') this.later(() => this.loadHeld());
        else if (e.t === 'unquote') this.later(() => this.unquoteReminders(e.peer, e.id));
        else this.later(() => this.syncContact(e.pub));
      } catch {
        // one failed pop-up or frame must not stop the rest
      }
    }
    if (receipts) this.receiptsNoted(); // saved once for the whole batch
  }

  /**
   * Follow-ups of received messages that take a while (an upload for another
   * device of mine, the outbox): one after another, without holding up the
   * ack or the next batch.
   */
  private followUps: Promise<void> = Promise.resolve();

  private later(fn: () => Promise<void>): void {
    this.followUps = this.followUps.then(fn).catch(() => {});
  }

  /**
   * Shows a batch of stored rows in the open chat, by the rules of `mirror`,
   * as one update of the list (200 single inserts would redraw 200 times).
   */
  private mirrorAll(rows: Message[]): void {
    if (this.opening && rows.some((m) => m.peer === this.opening)) this.openStale = true;
    const mine = rows.filter((m) => m.peer === this.active);
    if (!mine.length) return;
    const list = [...this.messages];
    // Rows already shown are replaced where they are; an insert never moves one to the left.
    const at = new Map(list.map((m, i) => [m.id, i]));
    const fresh: Message[] = [];
    for (const m of mine) {
      const i = at.get(m.id);
      if (i !== undefined) list[i] = m;
      else fresh.push(m);
    }
    for (const m of fresh) {
      // Older than the loaded page: it lives in the database (see mirror).
      if (this.hasOlder && list.length && m.ts < list[0].ts) continue;
      if (this.hasNewer && list.length && m.ts > list[list.length - 1].ts) continue;
      // Late arrivals go to their place in time, not to the bottom.
      let pos = list.length;
      while (pos > 0 && list[pos - 1].ts > m.ts) pos--;
      list.splice(pos, 0, m);
    }
    this.messages = list;
  }

  /** Mirrors a batch of stored (and removed) contacts into the chat list: one update. */
  private rememberAll(changed: Contact[], gone: string[]): void {
    if (!changed.length && !gone.length) return;
    const drop = new Set(gone);
    for (const pub of drop) this.dropAvatarUrl(pub);
    const list = drop.size ? this.contacts.filter((c) => !drop.has(c.pub)) : [...this.contacts];
    const at = new Map(list.map((c, i) => [c.pub, i]));
    for (const c of changed) {
      const i = at.get(c.pub);
      if (i !== undefined) list[i] = c;
      else at.set(c.pub, list.push(c) - 1);
    }
    this.contacts = list;
    if (changed.some((c) => c.status !== 'request' && c.pub !== this.me.pub)) this.contactsSet();
  }

  // ---------- Self-sync between my devices ----------

  /**
   * Queues a sync item to my own inbox if I have other devices. Resolves once
   * it is queued (kept in the outbox): the send is started but never waited
   * for, since the server answers only when my other devices have the copy.
   * `flush` false: only queued, the caller flushes.
   */
  private async syncOut(p: SyncPayload, flush = true): Promise<void> {
    if (this.multi) await this.queueControl(this.me.pub, p, flush);
  }

  private async syncContact(pub: string): Promise<void> {
    const c = await getContact(pub);
    if (c && c.status !== 'request') {
      await this.syncOut({ t: 'sync', op: 'contact', peer: pub, status: c.status, name: c.name, alias: c.alias, ...(c.home ? { h: c.home, ...(c.hk ? { hk: c.hk } : {}) } : {}), ...(c.avWait && !c.avKeys ? { aw: true as const } : {}) });
    }
  }

  // ---------- Device names ----------

  /** The name shown for a device of mine: the one I typed, else the one it gave itself, else "Device ab12". */
  deviceName(id: string): string {
    return deviceLabel(id, this.deviceNames);
  }

  /** The names as this device keeps them (also what a device link and a backup carry). */
  private async keptDeviceNames(): Promise<DeviceNames> {
    return cleanDeviceNames(await kvGet<unknown>(DEVICE_NAMES_KEY).catch(() => undefined));
  }

  /** At the start: the kept names, and this device's own name, noted when it is new or changed (another browser, say). */
  private async loadDeviceNames(): Promise<void> {
    this.ownName = autoDeviceName(platformHints());
    this.deviceNames = await this.keptDeviceNames();
    if (this.deviceNames[this.deviceId]?.auto !== this.ownName) await this.setDeviceName(this.deviceId, this.ownName, true);
  }

  /** Notes a name on this device, as the newest. Returns the change (for my other devices), or null if nothing changed. */
  private async setDeviceName(dev: string, name: string, auto: boolean): Promise<DeviceNameChange | null> {
    const kept = await this.keptDeviceNames();
    const had = Object.hasOwn(kept, dev) ? kept[dev] : undefined;
    const at = Math.max(clockNow(), ((auto ? had?.autoAt : had?.at) ?? 0) + 1);
    const change: DeviceNameChange = { dev, name: cleanDeviceName(name), auto, at };
    const next = applyDeviceName(kept, change, at);
    if (!next) return null;
    await kvSet(DEVICE_NAMES_KEY, next);
    this.deviceNames = next;
    return change;
  }

  /**
   * Names one of my devices (this one too), like renaming a contact: the name
   * I type beats the one the device gave itself, on all my devices. Empty (or
   * the device's own name): my name for it goes, its own shows again.
   */
  async renameDevice(id: string, name: string): Promise<void> {
    const had = Object.hasOwn(this.deviceNames, id) ? this.deviceNames[id] : undefined;
    const typed = cleanDeviceName(name);
    const n = typed === (had?.auto ?? '') ? '' : typed;
    if ((had?.name ?? '') === n) return;
    const change = await this.setDeviceName(id, n, false);
    if (change) await this.syncOut({ t: 'sync', op: 'devname', peer: this.me.pub, ...change });
  }

  /** The server listed my devices: names of devices long gone are dropped, and this device's name is told where it is due. */
  private async devicesListed(): Promise<void> {
    const ids = this.devices.map((d) => d.id);
    if (!ids.includes(this.deviceId)) return; // no list of mine
    const cut = pruneDeviceNames(await this.keptDeviceNames(), ids, clockNow());
    if (cut) {
      await kvSet(DEVICE_NAMES_KEY, cut);
      this.deviceNames = cut;
    }
    await this.tellDeviceName();
    await this.tellOldStars();
  }

  /**
   * Tells my other devices this device's own name: once, and again only when
   * the name changed or a device is listed that wasn't told (one sync item;
   * a name I typed for this device rides behind it). Nothing with one device.
   */
  private async tellDeviceName(): Promise<void> {
    const others = this.devices.filter((d) => d.id !== this.deviceId).map((d) => d.id);
    if (!mustTellDeviceName(await kvGet<unknown>(DEVICE_NAME_TOLD_KEY).catch(() => undefined), this.ownName, others)) return;
    const e = (await this.keptDeviceNames())[this.deviceId];
    if (!e?.auto || !e.autoAt || e.auto !== this.ownName) return;
    const me = this.me.pub;
    await this.queueControl(me, { t: 'sync', op: 'devname', peer: me, dev: this.deviceId, name: e.auto, auto: true, at: e.autoAt }, false);
    if (e.name && e.at) await this.queueControl(me, { t: 'sync', op: 'devname', peer: me, dev: this.deviceId, name: e.name, auto: false, at: e.at }, false);
    await kvSet(DEVICE_NAME_TOLD_KEY, { name: this.ownName, ids: others } satisfies DeviceNameTold);
    await this.flushOutbox();
  }

  // ---------- Push ----------

  /** Re-registers this device's push endpoint after each connect (it can change). */
  private async refreshPush(): Promise<void> {
    if (!this.vapid || !pushSupported() || !(await pushWanted()) || notifyPermission() !== 'granted') return;
    try {
      this.inbox.sendFrame({ t: 'push', ...(await subscribePush(this.vapid)) });
    } catch {
      // Push service unreachable: try again next connect.
    }
  }

  setPush(sub: PushSub | null): void {
    this.inbox.sendFrame(sub ? { t: 'push', ...sub } : { t: 'push', endpoint: null });
  }

  unlinkDevice(id: string): void {
    if (id !== this.deviceId) this.sendUnlink(id);
  }

  private sendUnlink(id: string): void {
    // Signed with the account key: the forgotten device wipes itself only for this statement, not on the server's word.
    const ts = clockNow();
    this.inbox.sendFrame({ t: 'unlink', id, ts, sig: this.me.sign(unlinkSigningBytes(this.me.pub, id, ts)) });
  }

  /** Turns a message into a "deleted" placeholder and drops its media. */
  private async wipeMessage(m: Message): Promise<Message> {
    // Its file is going up right now: that stops.
    this.stopUpload(m.peer, m.id);
    if (m.media) {
      await deleteMedia(m.media.id);
      if (!m.out && !m.media.have) this.fileDone(m);
      this.dropUrl(m.media.id);
    }
    // Reactions go with the message: a pill on a placeholder couldn't be taken back.
    const wiped = (row: Message): Message => {
      const { media: _m, reply: _r, edited: _e, reactMe: _rm, reactThem: _rt, reacts: _rs, mentions: _mn, once: _o, al: _al, card: _cd, loc: _lc, ...rest } = row;
      return { ...rest, text: '', deleted: true };
    };
    // One transaction: the row as it was at that moment is what the caller decides by
    // (was a request with it started just now? see `tried`), and nothing written meanwhile is lost.
    const seen: { was?: Message } = {};
    const now = await updateMessage(m.peer, m.id, (cur) => {
      seen.was = cur;
      return cur ? wiped(cur) : undefined;
    });
    if (now && seen.was) {
      this.mirror(now);
      this.noteUp(now);
    } else await this.store(wiped(m));
    await this.unpinGone(m.peer, [m.id]);
    this.dropReminders(m.peer, [m.id]);
    return seen.was ?? m;
  }

  /** Uploads that run now, by their message: deleting the message stops its upload. */
  private uploads = new Map<string, AbortController>();
  /** A file is on its way, up or down. */
  get moving(): boolean {
    return this.uploads.size > 0 || this.downloading.size > 0;
  }

  private stopUpload(peer: string, id: string): void {
    this.uploads.get(messageKey(peer, id))?.abort();
  }

  /** Recomputes the chat-list preview from the newest message. */
  private async refreshLast(peer: string): Promise<void> {
    const c = await getContact(peer);
    if (!c) return;
    // (My notes: a note in the trash is not the chat's last line; the newest rows are looked at for one that is not.)
    const all = this.isNotes(peer) ? (await listMessages(peer, 50)).filter((m) => !m.trash) : await listMessages(peer, 1);
    const last = all[all.length - 1];
    await this.save({ ...c, lastText: last ? this.lineFor(last, c) : '', lastOut: last?.out ?? false });
  }

  async setP2pRelayOnly(on: boolean): Promise<void> {
    // An open (or opening) P2P chat was set up the old way: turning it on ends it.
    if (on && !this.p2p.relayOnly && this.p2p.session) this.p2p.end();
    // A call too: it may be running straight between the two devices.
    if (on && !this.p2p.relayOnly) {
      this.calls.end();
      this.gcalls.end();
    }
    this.p2p.relayOnly = on;
    await kvSet(P2P_RELAY_ONLY_KEY, on);
  }

  async setReadReceipts(on: boolean): Promise<void> {
    this.readReceipts = on;
    await kvSet(READ_RECEIPTS_KEY, on);
  }

  async setGroupReadReceipts(on: boolean): Promise<void> {
    this.groupReadReceipts = on;
    await kvSet(GROUP_READ_RECEIPTS_KEY, on);
  }

  /** Are read receipts sent and shown in this kind of chat (a group, or 1:1)? */
  readOn(group: boolean): boolean {
    return readOn({ read: this.readReceipts, groupRead: this.groupReadReceipts }, group);
  }

  private queueReceipt(peer: string, kind: ReceiptKind, id: string, g?: string): void {
    this.noteReceipt(peer, kind, id, g);
    this.receiptsNoted();
  }

  /**
   * Adds a receipt to the waiting ones. `receiptsNoted` must follow (once for
   * a whole batch). `g`: the message is in this group chat; its receipts are
   * batched apart from the 1:1 ones for the same person ("<peer> <group>").
   */
  private noteReceipt(peer: string, kind: ReceiptKind, id: string, g?: string): void {
    // Read receipts off (for groups: unless they are on there too): a message
    // seen as it arrives still says "delivered"; "opened" always goes.
    kind = receiptOut(kind, { read: this.readReceipts, groupRead: this.groupReadReceipts }, !!g);
    const key = g ? `${peer} ${g}` : peer;
    let p = this.pending.get(key);
    if (!p) this.pending.set(key, (p = { delivered: new Set(), read: new Set(), opened: new Set(), due: Infinity }));
    p[kind].add(id);
    if (kind === 'read') p.delivered.delete(id);
    p.due = receiptDue(p.due, kind, !!g, Date.now());
  }

  private receiptsNoted(): void {
    this.savePending();
    this.armReceipts();
  }

  /** Sets the timer for the batch that is due first (a timer already set for that time or sooner stays). */
  private armReceipts(): void {
    const { people, wait } = receiptsDue([...this.pending].map(([key, p]) => [key, p.due] as const), Date.now());
    const delay = people.length ? 0 : wait;
    if (delay === null) return;
    const at = Date.now() + delay;
    if (this.flushTimer) {
      if (this.flushAt <= at) return;
      clearTimeout(this.flushTimer);
    }
    this.flushAt = at;
    this.flushTimer = setTimeout(() => void this.flushReceipts().catch(() => {}), Math.min(delay, GROUP_RECEIPT_DELAY_MS));
  }

  /**
   * Waiting receipts are saved at once, with the time they are due: the
   * messages are already marked seen here, so a receipt lost with the app
   * (killed while it waits) would never be sent. The next start puts them
   * back in the queue; what was due meanwhile leaves at once.
   */
  private savePending(): void {
    const rows = [...this.pending].map(([peer, p]) => [peer, [...p.delivered], [...p.read], [...p.opened], p.due] as const);
    this.pendingSave = this.pendingSave
      .then(() => (rows.length ? kvSet(PENDING_RECEIPTS_KEY, rows) : kvDel(PENDING_RECEIPTS_KEY)))
      .catch(() => {});
  }

  private async restorePending(): Promise<void> {
    const rows = await kvGet<[string, string[], string[], string[], number?][]>(PENDING_RECEIPTS_KEY);
    if (!Array.isArray(rows)) return;
    const now = Date.now();
    for (const r of rows) {
      if (!Array.isArray(r) || typeof r[0] !== 'string' || !Array.isArray(r[1]) || !Array.isArray(r[2]) || !Array.isArray(r[3])) continue;
      const [peer, g] = r[0].split(' ');
      for (const id of r[1]) if (typeof id === 'string') this.noteReceipt(peer, 'delivered', id, g);
      for (const id of r[2]) if (typeof id === 'string') this.noteReceipt(peer, 'read', id, g);
      for (const id of r[3]) if (typeof id === 'string') this.noteReceipt(peer, 'opened', id, g);
      // The wait goes on from where it was, not from the start.
      const p = this.pending.get(r[0]);
      if (p) p.due = Math.min(p.due, restoredDue(r[4], now));
    }
    if (this.pending.size) this.receiptsNoted();
  }

  /** The timer, or the page going to the background (`all`): the batches that are due (or all of them) go to the outbox and out. */
  private async flushReceipts(all = false): Promise<void> {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    if (!this.pending.size) return;
    if (all) await this.queueReceipts();
    else {
      // Everything for a person whose batch is due: it is one request to their inbox either way.
      const { people } = receiptsDue([...this.pending].map(([key, p]) => [key, p.due] as const), Date.now());
      for (const person of people) await this.queueReceipts(person);
    }
    this.armReceipts();
    await this.flushOutbox();
  }

  /**
   * Moves waiting receipts (all, or one peer's) into the outbox. Receipts go
   * through the persistent outbox like messages: offline or a 5xx must not
   * lose them, because the rows are already marked seen locally and will
   * never be queued again. Queued right before a reply, they leave in the
   * same POST as the reply (one request for both).
   */
  private async queueReceipts(only?: string): Promise<void> {
    // Keys are "<peer>" or "<peer> <group>": both go to that person's inbox.
    const batch = [...this.pending].filter(([key]) => !only || receiptPerson(key) === only);
    if (!batch.length) return;
    for (const [key] of batch) this.pending.delete(key);
    for (const [key, p] of batch) {
      const [peer, g] = key.split(' ');
      for (const kind of ['delivered', 'read', 'opened'] as const) {
        const ids = [...p[kind]];
        for (let i = 0; i < ids.length; i += MAX_RECEIPT_IDS) {
          const chunk = ids.slice(i, i + MAX_RECEIPT_IDS);
          await this.mutateOutbox((k) => [...k, receiptKey(peer, kind, chunk, g)]);
        }
      }
    }
    this.savePending(); // in the outbox now (a crash in between only sends one twice)
  }

  /**
   * Marks messages in the open chat as read and tells the sender. One run per
   * chat at a time: called again while it runs (opening a chat marks it in the
   * background, a message may arrive meanwhile), it goes round once more when
   * done, and both callers wait for the same run. So no receipt and no "read"
   * copy is made twice, and nothing that arrived meanwhile is left unread.
   */
  private readAll(pub: string): Promise<void> {
    const cur = this.reading.get(pub);
    if (cur) {
      cur.again = true;
      return cur.run;
    }
    const st = { again: false, run: Promise.resolve() };
    this.reading.set(pub, st);
    st.run = (async () => {
      try {
        do {
          st.again = false;
          await this.readAllNow(pub);
        } while (st.again);
      } finally {
        this.reading.delete(pub);
      }
    })();
    return st.run;
  }

  private async readAllNow(pub: string): Promise<void> {
    const c = await getContact(pub);
    if (!c || document.hidden) return;
    if (c.unread || c.group?.mentions || c.marked) {
      const { marked: _mk, ...rest } = c; // "marked as unread" ends when the chat is opened
      await this.save({ ...rest, unread: 0, ...(c.group ? { group: { ...c.group, mentions: 0 } } : {}) });
      // Queued (kept in the outbox), not waited for: the server holds a copy for my other devices until they confirm it.
      await this.syncOut({ t: 'sync', op: 'read', peer: pub });
    }
    if (c.status !== 'accepted') return;
    // Unread rows can be older than the loaded page: mark them in the database.
    // (The rows on screen count only while they are this chat's: another one may be open by now.)
    const onScreen = this.active === pub && this.messages.some((m) => !m.out && m.status === 'received');
    const rows = c.unread || onScreen ? await markAllSeen(pub) : [];
    if (!rows.length) return;
    const set = new Set(rows.map((r) => r.id));
    // (Another chat may be open by now: its rows are left alone.)
    if (this.active === pub) this.messages = this.messages.map((m) => (set.has(m.id) ? { ...m, status: 'seen' as const } : m));
    // My notes: what is unread there is a reminder my own inbox delivered. Nobody is told: no receipt to my own key.
    if (this.isNotes(pub)) return;
    // Read receipts off (for this kind of chat): they already got "delivered" when it arrived.
    if (!this.readOn(!!c.group)) return;
    if (c.group) {
      // In a group each receipt goes to whoever wrote the message. Out of the group: nobody is told.
      if (!c.group.out) for (const r of rows) if (r.from) this.queueReceipt(r.from, 'read', r.id, pub);
      return;
    }
    for (const r of rows) this.queueReceipt(pub, 'read', r.id);
  }

  // ---------- Media ----------

  /** May this photo, audio or file download without a tap (Settings › General › Photos, audio and files)? */
  autoOk(media: MediaMeta): boolean {
    return this.autoDownload === 'always' || (this.autoDownload === 'small' && media.size <= SMALL_MEDIA_BYTES);
  }

  async setAutoDownload(v: AutoDownload): Promise<void> {
    this.autoDownload = v;
    await kvSet(AUTO_DOWNLOAD_KEY, v);
  }

  /** Tells my inbox that this device has a message's file, or won't ask for it any more (batch.ts `fileDone`). */
  private fileDone(m: Message): void {
    for (const f of fileDone(m, this.me.pub)) this.inbox.sendFrame(f);
  }

  /** Downloads, decrypts and stores a received photo, audio or file, then frees the server copy. */
  async fetchMedia(msg: Message): Promise<void> {
    const ref = msg.media;
    if (!ref || ref.have || this.downloading.has(ref.id)) return;
    this.downloading.add(ref.id);
    // (Before anything is awaited: two rows of one upload never both start a download.)
    // (The same upload: the same file on the server AND the same key, so a row can only ever get a copy of the very file it names.)
    const same = ref.src ? `${ref.at ?? ''} ${ref.src} ${ref.key} ${ref.nb} ${ref.n} ${ref.size}` : '';
    const prior = same ? this.srcLoads.get(same) : undefined;
    let loaded: (id: string | null) => void = () => {};
    let ok = false;
    if (same && !prior) this.srcLoads.set(same, new Promise((r) => (loaded = r)));
    try {
      // Group media lives in its sender's inbox (`at`); everything else in mine.
      let own = !ref.at || ref.at === this.me.pub;
      // A file I forwarded to several chats from another device: one upload, a row per chat here.
      // The first row downloads it; the others copy it on the device.
      let bytes = prior ? await this.localCopy(await prior, ref) : undefined;
      if (!bytes) {
        try {
          bytes = await downloadFile(this.me, ref, own ? this.me.pub : ref.at);
        } catch (e) {
          // Gone from the sender's inbox, and I asked my other devices for it: one of them put its copy in my own inbox.
          if (own || !(e instanceof GoneError) || !ref.asked) throw e;
          bytes = await downloadFile(this.me, ref);
          own = true;
        }
      }
      // Only my own inbox counts my devices (a file in someone else's is let go by its reader list).
      const done = () => {
        if (own) this.fileDone(msg);
      };
      // A file is stored without a type the browser could act on: it is only ever saved.
      await putMedia(ref.id, new Blob([bytes as Uint8Array<ArrayBuffer>], { type: ref.kind === 'file' ? FILE_MIME : ref.mime }));
      const now = await getMessage(msg.peer, msg.id);
      if (!now || now.deleted || !now.media) {
        // The row was deleted (or cleared) while the download ran: keep nothing.
        await deleteMedia(ref.id);
        done();
        return;
      }
      await this.store({ ...now, media: { ...now.media, have: true, error: undefined, asked: undefined, removed: undefined } });
      done();
      ok = true;
      loaded(ref.id);
    } catch (err) {
      const now = await getMessage(msg.peer, msg.id);
      if (now?.media && !now.deleted) {
        await this.store({ ...now, media: { ...now.media, error: err instanceof Error ? err.message : 'Download failed.' } });
      }
    } finally {
      this.downloading.delete(ref.id);
      // Not loaded (failed, or the row went meanwhile): the next row downloads it itself.
      if (same && !prior && !ok) {
        this.srcLoads.delete(same);
        loaded(null);
      }
    }
  }

  /** The bytes of a file this device already holds under another row's id (`from`), if they are the same file. */
  private async localCopy(from: string | null, ref: MediaMeta): Promise<Uint8Array | undefined> {
    const data = from ? await getMedia(from) : undefined;
    return data && data.size === ref.size ? new Uint8Array(await data.arrayBuffer()) : undefined;
  }

  /**
   * The file isn't on this device and no longer on the server (a device linked
   * later, or one that came back after the server let it go): ask my other
   * devices to put it there again. One that has it answers with `ready`, even
   * if it only opens cha7 later; then this device downloads it.
   */
  async askDevices(msg: Message): Promise<void> {
    const now = await getMessage(msg.peer, msg.id);
    if (!now?.media || now.media.have || now.deleted || !this.multi || this.inbox.ended) return;
    await this.store({ ...now, media: { ...now.media, error: undefined, asked: clockNow() } });
    await this.syncOut({ t: 'sync', op: 'want', peer: msg.peer, id: msg.id });
  }

  /** Another device of mine wants this message's file: upload my copy to my inbox again (same key, same chunks). */
  private async shareFile(peer: string, id: string): Promise<void> {
    const m = await getMessage(peer, id);
    // (Never the file of a view-once message: each device has its own copy until one opens it.)
    if (!m?.media?.have || m.deleted || m.once || this.inbox.ended) return;
    const data = await getMedia(m.media.id);
    if (!data) return;
    const bytes = new Uint8Array(await data.arrayBuffer());
    if (bytes.length !== m.media.size) return; // not the file the message names
    try {
      await upload(this.me, this.me.pub, m.media, encryptChunks(m.media, bytes));
    } catch {
      return; // server full or busy: the asking device can ask again
    }
    // This device has it: only the devices without it hold the server copy.
    this.inbox.sendFrame({ t: 'blobdone', id: blobKey(m.media), by: this.me.pub });
    await this.syncOut({ t: 'sync', op: 'ready', peer, id });
  }

  /** After reconnecting: retry downloads in the open chat that never finished. */
  private async retryDownloads(): Promise<void> {
    const c = this.activeContact;
    if (!c || c.status !== 'accepted') return;
    for (const m of this.messages) {
      // (Not a file I removed from this device with "Clean up".)
      if (m.media && !m.media.have && !m.media.removed && !m.deleted && !m.media.error && this.autoOk(m.media)) void this.fetchMedia(m);
    }
  }

  // ---------- Clean up (a chat's stored files) ----------

  /** How many photos, audio and files of this chat are stored on this device, and how big they are. */
  mediaStats(peer: string): Promise<Record<CleanKind, { n: number; bytes: number }>> {
    return mediaStats(peer);
  }

  /**
   * "Clean up": removes this chat's stored photos / audio / files (the kinds
   * given) from this device. The messages stay and say "Removed from this
   * device". Nothing is sent: not to the server, not to my other devices.
   * Returns how many files went.
   */
  async cleanMedia(peer: string, kinds: CleanKind[]): Promise<number> {
    const ids = await cleanMedia(peer, kinds);
    this.mediaGone(ids.map((media) => ({ peer, media })));
    return ids.length;
  }

  /** Files that were removed from this device (the rows stay): their URLs go, and the open chat shows it. */
  private mediaGone(rows: { peer: string; media: string }[]): void {
    const shown = new Set<string>();
    for (const r of rows) {
      // Their object URLs too, shown or not: each one keeps the file's bytes in memory.
      this.dropUrl(r.media);
      if (r.peer === this.active) shown.add(r.media);
    }
    if (!shown.size) return;
    this.messages = this.messages.map((m) =>
      m.media && shown.has(m.media.id) ? { ...m, media: { ...m.media, have: false, removed: true, error: undefined, asked: undefined } } : m,
    );
  }

  // ---------- Old media and storage ----------

  /** See FILE_SALT_KEY. Read (or made) at the start, before any message is taken in. */
  private fileSalt: Uint8Array = randomBytes(32);
  /** The id a received message's file is stored under here: the row's own (see `localFileId`). */
  private fileId(peer: string, id: string): string {
    return localFileId(this.fileSalt, peer, id);
  }

  /**
   * Once per device, before anything else touches a message: every stored
   * file gets one row (db.ts `ownFiles`). Until it has run through, two older
   * rows may still name one file, so it is waited for.
   */
  private async ownFilesOnce(): Promise<void> {
    // (One transaction: two tabs that start together agree on the value.)
    const fresh = toB64url(randomBytes(32));
    const salt = fromB64url(await kvUpdate<string>(FILE_SALT_KEY, (cur) => (typeof cur === 'string' && fromB64url(cur)?.length === 32 ? cur : fresh)));
    if (salt) this.fileSalt = salt;
    try {
      if ((await kvGet<boolean>(FILES_OWNED_KEY)) === true) return;
      const t0 = performance.now();
      await ownFiles((peer, id) => this.fileId(peer, id));
      await kvSet(FILES_OWNED_KEY, true);
      diag(`stored files: each has its own row now (${Math.round(performance.now() - t0)} ms)`);
    } catch (e) {
      // Tried again at the next start. New messages get their own file either way.
      diag(`stored files: could not go through the older rows (${(e as { name?: string } | null)?.name ?? 'error'})`);
    }
  }

  /** Resolves once the rows from before the `byMedia` and `byStar` indexes are in them (db.ts `indexRows`; once per device). */
  private indexed: Promise<void> = Promise.resolve();
  private async indexOnce(): Promise<void> {
    try {
      if ((await kvGet<number>(ROWS_INDEXED_KEY)) === ROWS_INDEXED) return;
      await indexRows();
      await kvSet(ROWS_INDEXED_KEY, ROWS_INDEXED);
      await kvDel('mediaIndexed');
    } catch {
      // Tried again at the next start; until then old files are just not counted, and older stars not listed.
    }
  }

  private cleaning = false;
  private cleanedAt = 0;

  /**
   * Settings › General › "Remove local copies … older than": every stored
   * photo, audio and file of a message older than that goes from this device,
   * in all chats but my notes, exactly like "Clean up" (the messages stay; view
   * once, files of mine still being sent and starred messages are left alone).
   * Through an index: no chat is read. Runs at the start and then at most once
   * an hour (`force`: now, the setting was just changed).
   */
  async sweepOldMedia(force = false): Promise<void> {
    // (One that runs already goes by the setting from before: it stops, and this one starts.)
    while (force && this.cleaning) await new Promise((r) => setTimeout(r, 50));
    const now = this.deleteTime();
    const days = this.autoClean;
    if (!days || this.cleaning || (!force && now - this.cleanedAt < AUTO_CLEAN_EVERY_MS)) return;
    this.cleaning = true;
    this.cleanedAt = now;
    try {
      await this.indexed;
      const before = now - days * 86_400_000;
      let from = -Infinity;
      while (this.autoClean === days) {
        const { rows, next } = await cleanOldMedia(before, this.me.pub, from);
        this.mediaGone(rows);
        if (next === undefined) break;
        from = next;
      }
    } finally {
      this.cleaning = false;
    }
  }

  /** What the storage page shows: the stored files' size in all, and the ten chats that hold the most. Read on demand. */
  async storageUse(): Promise<StorageUse> {
    await this.indexed;
    const u = await mediaUsage();
    const top = [...u.chats]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([pub, bytes]) => {
        const c = this.contacts.find((x) => x.pub === pub);
        return { pub, name: c ? displayName(c) : 'Unknown chat', bytes };
      });
    return { bytes: u.bytes, files: u.files, top };
  }

  // ---------- Pinned message ----------
  // One message per chat can be pinned: a bar at the top of the chat shows it.
  // The chat's row holds which (`pinMsg`) and when that last changed
  // (`pinMsgAt`); a change travels like a timer change, inside encrypted
  // messages, and the newest one wins on every device (batch.ts `pin`).

  /** Pins this message in its chat (it replaces the one pinned before). The other side (a group: every member) and my other devices follow. */
  async pinMessage(m: Message): Promise<void> {
    if (!pinnable(m)) throw new Error("This message can't be pinned.");
    await this.putPin(m.peer, m.id);
  }

  /** Takes the chat's pinned message away, for everyone in the chat. */
  async unpinMessage(pub: string): Promise<void> {
    await this.putPin(pub, undefined);
  }

  private async putPin(pub: string, id: string | undefined): Promise<void> {
    const c = await getContact(pub);
    if (!c || c.pinMsg?.id === id) return;
    const me = this.me.pub;
    const notes = this.isNotes(pub);
    // Where nothing can be sent (a group I am out of, someone blocked or not accepted, account removed):
    // nothing is pinned; a pin that is there can still be taken off this device.
    const tell = !notes && !this.inbox.ended && (c.group ? !c.group.out : c.status === 'accepted');
    if (id && !tell && !notes) throw new Error(c.group ? 'You are not in this group.' : 'Accept this contact first.');
    const now = clockNow();
    // Newer than the change this device knows of, or the others would ignore it.
    const at = Math.max(now, (c.pinMsgAt ?? 0) + 1);
    const { pinMsg: _old, ...rest } = c;
    if (id) {
      const line: SysLine = { t: 'pin', by: me };
      await this.save({ ...rest, pinMsg: { id, by: me }, pinMsgAt: at, lastTs: Math.max(c.lastTs, now), lastText: sysPreview(line), lastOut: false });
      await this.store({ peer: pub, id: toB64url(randomBytes(16)), out: false, kind: 'text', text: '', sys: line, ts: now, status: 'seen' });
    } else await this.save({ ...rest, pinMsgAt: at });
    if (this.inbox.ended) return;
    const payload: Payload = { t: 'pin', ...(id ? { id } : {}), at, ...(c.group ? { g: pub } : {}) };
    if (tell) for (const p of c.group ? otherMembers(c.group, me) : [pub]) await this.queueControl(p, payload, false);
    if (this.multi && (tell || notes)) await this.queueControl(me, { t: 'sync', op: 'pinmsg', peer: pub, ...(id ? { id } : {}), at }, false);
    await this.flushOutbox();
  }

  /** The chat's pinned message as this device holds it (undefined: nothing pinned, or the message isn't here). */
  async pinnedMessage(pub: string): Promise<Message | undefined> {
    const id = (await getContact(pub))?.pinMsg?.id;
    return id ? getMessage(pub, id) : undefined;
  }

  /**
   * Messages are gone from this device (deleted, or their time ran out): if
   * one of them was the chat's pinned message, the chat has none here now.
   * Nobody is told: every device that loses the message does the same.
   */
  private async unpinGone(peer: string, ids: Iterable<string>): Promise<void> {
    const c = await getContact(peer);
    if (!c?.pinMsg) return;
    for (const id of ids) {
      if (id !== c.pinMsg.id) continue;
      const { pinMsg: _p, ...rest } = c;
      await this.save(rest);
      return;
    }
  }

  // ---------- Disappearing messages ----------
  // lib/expire.ts has the rules. Here: changing a chat's timer, and the sweep
  // that deletes what is due on this device (rows, files, queued sends).

  /**
   * Sets the chat's disappearing-messages timer (`ttl` seconds, one of
   * TTL_OPTIONS; 0: off). The other side (in a group: every member) and my
   * other devices are told inside encrypted messages; the chat gets a line.
   * Messages sent from now on carry the timer; older ones stay as they are.
   */
  async setTimer(pub: string, ttl: number): Promise<void> {
    if (ttl !== 0 && !isTtl(ttl)) throw new Error('Pick one of the timers.');
    if (this.isNotes(pub)) throw new Error('Notes has no timer.');
    if (this.inbox.ended) throw new Error('Account removed, sorry.');
    const c = await getContact(pub);
    if (!c) return;
    if (c.group ? !!c.group.out : c.status !== 'accepted') throw new Error(c.group ? 'You are not in this group.' : 'Accept this contact first.');
    if ((c.ttl ?? 0) === ttl) return;
    await this.putTimer(c, ttl, true);
  }

  /**
   * Writes a timer change of mine: the chat's row, the line in the chat, the
   * copy for my other devices and, with `tell`, the message for the other
   * side. `first`: it is the default timer of a new chat (see `startTimer`).
   */
  private async putTimer(c: Contact, ttl: number, tell: boolean, first = false): Promise<void> {
    const pub = c.pub;
    const now = clockNow();
    // Newer than the change this device knows of, or the others would ignore it.
    const at = Math.max(now, (c.ttlAt ?? 0) + 1);
    const line: SysLine = { t: 'timer', by: this.me.pub, ...(ttl ? { ttl } : {}) };
    const { ttl: _old, ttlTell: _tt, ...rest } = c;
    // A 1:1 chat that just began: the other side may not know me yet, so my first message says it again.
    const again = !c.group && (first || !!c.ttlTell);
    await this.save({
      ...rest, ...(ttl ? { ttl } : {}), ttlAt: at, ...(again ? { ttlTell: true } : {}),
      lastTs: Math.max(c.lastTs, now), lastText: sysPreview(line), lastOut: false,
    });
    await this.store({ peer: pub, id: toB64url(randomBytes(16)), out: false, kind: 'text', text: '', sys: line, ts: now, status: 'seen' });
    const payload: Payload = { t: 'timer', ttl, at, ...(c.group ? { g: pub } : {}) };
    if (tell) for (const p of c.group ? otherMembers(c.group, this.me.pub) : [pub]) await this.queueControl(p, payload, false);
    if (this.multi) await this.queueControl(this.me.pub, { t: 'sync', op: 'timer', peer: pub, ttl, at }, false);
    await this.flushOutbox();
  }

  /**
   * A chat began on this device (a contact I added or accepted, someone who
   * joined with my invite, a group I made): it starts with my default timer
   * (Settings › General › Privacy), set like any timer change, so the other
   * side and my other devices get the usual notice. Never a chat whose timer
   * was ever set (by them, or on another device of mine). `tell`: the other
   * side knows me already, so the notice goes out now; otherwise it goes
   * right behind my first message (`ttlTell`, see `enqueue`).
   */
  private async startTimer(pub: string, tell: boolean): Promise<void> {
    const ttl = this.defaultTtl;
    if (!isTtl(ttl) || this.isNotes(pub) || this.inbox.ended) return;
    try {
      const c = await getContact(pub);
      if (!c || c.ttlAt || (c.group ? !!c.group.out : c.status !== 'accepted')) return;
      await this.putTimer(c, ttl, tell, true);
    } catch {
      // Not worth failing the new chat for: the timer can be set by hand.
    }
  }

  /** Someone joined a group I own: they learn its timer (it is not part of the signed group state). */
  private async tellTimer(gid: string, who: string): Promise<void> {
    const c = await getContact(gid);
    if (!c?.group || c.group.out || c.group.owner !== this.me.pub || !c.ttlAt || !activeMembers(c.group).includes(who)) return;
    await this.queueControl(who, { t: 'timer', ttl: c.ttl ?? 0, at: c.ttlAt, g: gid });
  }

  private sweeping = false;

  /** The time for deleting for good (lib/clock.ts `sweepNow`); what it reached is remembered for the next start. */
  private deleteTime(): number {
    const now = sweepNow();
    const mark = sweepDump();
    if (mark !== null) void kvSet(CLOCK_HIGH_KEY, mark).catch(() => {});
    return now;
  }

  /**
   * Deletes every disappearing message that is due, in all chats: the rows
   * and their files in one transaction (db.ts `takeExpired`, through an
   * index: nothing else is read), then what hangs on them here. Runs at the
   * start, every half minute while the app is open, when the app comes back
   * to the front and when a chat is opened.
   */
  async sweepExpired(): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      for (;;) {
        const { rows, more } = await takeExpired(this.deleteTime());
        if (rows.length) await this.afterExpired(rows);
        if (!more) break;
      }
    } finally {
      this.sweeping = false;
    }
  }

  /** Rows the sweep deleted: off the screen, their URLs and queued sends dropped, the chat list put right. */
  private async afterExpired(rows: ExpiredRow[]): Promise<void> {
    const unread = new Map<string, number>();
    const shown = new Set<string>();
    // A pinned message whose time ran out is no longer pinned.
    const byPeer = new Map<string, string[]>();
    for (const r of rows) byPeer.set(r.peer, [...(byPeer.get(r.peer) ?? []), r.id]);
    for (const [peer, ids] of byPeer) await this.unpinGone(peer, ids).catch(() => {});
    // Nor does a reminder for it stay.
    for (const [peer, ids] of byPeer) this.dropReminders(peer, ids);
    for (const r of rows) {
      unread.set(r.peer, (unread.get(r.peer) ?? 0) + (r.unread ? 1 : 0));
      if (r.peer === this.active) shown.add(r.id);
      if (!r.media) continue;
      // Never loaded here: this device won't ask for it any more.
      if (r.media.unloaded) for (const f of fileDoneBy(r.media.blob, r.media, this.me.pub)) this.inbox.sendFrame(f);
      this.dropUrl(r.media.id);
    }
    if (shown.size) this.messages = this.messages.filter((m) => !shown.has(m.id));
    // A message of mine that never left (offline all along) doesn't go out after its time.
    const mine = rows.filter((r) => r.out);
    if (mine.length && (await this.outbox()).length) {
      const keys = new Set(mine.filter((r) => !isGroupId(r.peer)).map((r) => messageKey(r.peer, r.id)));
      const prefixes = mine.filter((r) => isGroupId(r.peer)).map((r) => groupKeyPrefix(r.peer, r.id));
      await this.mutateOutbox((k) => k.filter((x) => !keys.has(x) && !prefixes.some((p) => x.startsWith(p))));
    }
    for (const [peer, n] of unread) {
      const c = await getContact(peer);
      if (!c) continue;
      const last = (await listMessages(peer, 1))[0];
      const left = Math.max(0, c.unread - n);
      await this.save({
        ...c, unread: left, lastText: last ? this.lineFor(last, c) : '', lastOut: last?.out ?? false,
        ...(c.group?.mentions ? { group: { ...c.group, mentions: Math.min(c.group.mentions, left) } } : {}),
      });
    }
  }

  /**
   * Object URLs of stored photos / audio / files, least recently used first.
   * Each URL keeps its file's bytes reachable, so they are counted: `refs` is
   * how many views show it right now. One that nobody shows stays for a quick
   * return, up to URL_CACHE of them; beyond that the oldest is revoked. A URL
   * in use is never revoked (only when its file is deleted).
   */
  private urls = new Map<string, { url: string; refs: number }>();

  /**
   * Object URL for a stored photo/audio, or null if not downloaded yet. The
   * caller holds it until it calls `releaseUrl` with the same id and URL.
   * `plain` (a shared file, for its Save link): typed application/octet-stream
   * whatever was stored, so the browser can only save it, never show or run it.
   */
  async holdUrl(id: string, plain = false): Promise<string | null> {
    let e = this.urls.get(id);
    if (!e) {
      if (this.hugeMedia.has(id)) return null;
      const data = await getMedia(id);
      if (!data) return null;
      // A picture over the pixel limit is never handed to the screen (decoding it could freeze or close the tab).
      if (!plain && data.type !== FILE_MIME && !data.type.startsWith('audio/') && !data.type.startsWith('video/') && (await isHugeImage(data))) {
        if (this.hugeMedia.size >= 500) this.hugeMedia.clear();
        this.hugeMedia.add(id);
        return null;
      }
      // Two views asked at once: the first one's URL serves both.
      e = this.urls.get(id);
      if (!e) e = { url: URL.createObjectURL(plain && data.type !== FILE_MIME ? new Blob([data], { type: FILE_MIME }) : data), refs: 0 };
    }
    e.refs++;
    // Most recently used: to the end.
    this.urls.delete(id);
    this.urls.set(id, e);
    this.trimUrls();
    return e.url;
  }

  /** Stored pictures found to be over the pixel limit (lib/imagesize.ts): `holdUrl` gives no URL for them. */
  private hugeMedia = new Set<string>();

  /** Is this stored file a picture too large to show? Known once `holdUrl` was asked for it. */
  tooLargeToShow(id: string): boolean {
    return this.hugeMedia.has(id);
  }

  /** Gives back a URL from `holdUrl`. It stays cached for a while; see `urls`. */
  releaseUrl(id: string, url: string): void {
    const e = this.urls.get(id);
    // Another URL by now (the file was deleted and loaded again): nothing to give back.
    if (!e || e.url !== url) return;
    if (e.refs > 0) e.refs--;
    this.trimUrls();
  }

  /**
   * Holds a URL some view already got from `holdUrl` (the full-screen photo:
   * it must outlive its bubble). Returns the function that gives it back.
   */
  pinUrl(url: string): () => void {
    for (const [id, e] of this.urls) {
      if (e.url !== url) continue;
      e.refs++;
      return () => this.releaseUrl(id, url);
    }
    return () => {};
  }

  /** Revokes the oldest URLs nobody shows, down to URL_CACHE of them. */
  private trimUrls(): void {
    let idle = 0;
    for (const e of this.urls.values()) if (!e.refs) idle++;
    if (idle <= URL_CACHE) return;
    for (const [id, e] of this.urls) {
      if (e.refs) continue;
      URL.revokeObjectURL(e.url);
      this.urls.delete(id);
      if (--idle <= URL_CACHE) break;
    }
  }

  /** The file is gone from this device: its URL too, shown or not. */
  private dropUrl(id: string): void {
    const e = this.urls.get(id);
    if (e) URL.revokeObjectURL(e.url);
    this.urls.delete(id);
  }

  // ---------- Profile photos ----------
  // A photo is kept on its person's row (`av`, db.ts): a contact's on theirs,
  // mine on the row of the chat with myself, so backups and device links
  // carry them with the contacts. It travels as one sealed `avatar` payload
  // per contact (shared/src/avatar.ts): to accepted contacts only, once per
  // change (`avSent` says which change a contact was sent).

  /** Object URLs of the photos being shown, by account key, with the change (`at`) each was made from. */
  private avUrls = new Map<string, { at: number; url: string }>();
  private byPub = $derived(new Map(this.contacts.map((c) => [c.pub, c] as const)));

  /**
   * A person's profile photo as an object URL, or null: no photo, no contact
   * of mine, a request not accepted yet, or someone I blocked. For my own
   * key: my photo. The URL is made once per photo and revoked when the photo
   * changes or goes.
   */
  avatarUrl(pub: string): string | null {
    const c = this.byPub.get(pub);
    const av = c && !c.group && c.status === 'accepted' && c.av?.img ? c.av : null;
    const have = this.avUrls.get(pub);
    if (av && have?.at === av.at) return have.url;
    if (have) this.dropAvatarUrl(pub);
    const pic = av ? readAvatar(av.img) : null;
    if (!av || !pic) return null;
    const url = URL.createObjectURL(new Blob([pic.bytes], { type: pic.info.mime }));
    this.avUrls.set(pub, { at: av.at, url });
    return url;
  }

  /**
   * Colours of the round pictures without a photo, per chat: by the order
   * chats were added (oldest first), so no two share a colour until there
   * are more than AVATAR_TINTS. Stable while the list doesn't change.
   */
  private tints = $derived.by(() => {
    const order = [...this.contacts].sort((a, b) => a.added - b.added || (a.pub < b.pub ? -1 : 1));
    return new Map(order.map((c, i) => [c.pub, i % AVATAR_TINTS]));
  });

  /** The colour (0 to AVATAR_TINTS - 1) of a chat's or a person's round picture. Someone without a chat here: by their key. */
  tint(pub: string): number {
    return this.tints.get(pub) ?? memberColour(pub) % AVATAR_TINTS;
  }

  private dropAvatarUrl(pub: string): void {
    const e = this.avUrls.get(pub);
    if (e) URL.revokeObjectURL(e.url);
    this.avUrls.delete(pub);
  }

  /** Do I have a profile photo? */
  get hasAvatar(): boolean {
    return !!this.byPub.get(this.me.pub)?.av?.img;
  }

  /**
   * Sets my profile photo (`img`: a small WebP or JPEG as base64url, see
   * lib/media.ts `encodeAvatar`), or removes it (null). My other devices and
   * my accepted contacts are told: one envelope each.
   */
  async setAvatar(img: string | null): Promise<void> {
    if (img !== null && !isAvatar(img)) throw new Error("That picture can't be used as a profile photo.");
    const mine = await getContact(this.me.pub);
    if (!mine || (!img && !mine.av?.img)) return;
    // Later than the one before, also when the clock was set back in between.
    const at = Math.max(clockNow(), (mine.av?.at ?? 0) + 1);
    await this.save({ ...mine, av: { at, ...(img ? { img } : {}) } });
    if (this.multi) await this.queueControl(this.me.pub, { t: 'avatar', at, img: img ?? '' }, false);
    await this.shareAvatar();
    await this.flushOutbox();
  }

  /** Queues my profile photo for one person, as it is now. Returns its `at`; undefined: I never set one. */
  private async queueAvatar(pub: string): Promise<number | undefined> {
    const mine = (await getContact(this.me.pub))?.av;
    if (!mine) return undefined;
    await this.queueControl(pub, { t: 'avatar', at: mine.at, img: mine.img ?? '' }, false);
    return mine.at;
  }

  /** One at a time: two runs at once would send it twice. */
  private avatarRun: Promise<void> = Promise.resolve();

  /**
   * Sends my profile photo to every accepted contact who wasn't sent this
   * one yet: after a change, to everyone; else only to whoever became a
   * contact since. Not to requests, blocked people or groups, and not yet to
   * someone I added who may not know me (`avWait`). Costs nothing when
   * nobody is due.
   */
  shareAvatar(): Promise<void> {
    const run = this.avatarRun.then(() => this.shareAvatarNow());
    this.avatarRun = run.catch(() => {});
    return run;
  }

  private async shareAvatarNow(): Promise<void> {
    const mine = (await getContact(this.me.pub))?.av;
    if (!mine || this.inbox.ended) return;
    let queued = false;
    for (const c of await listContacts()) {
      if (c.group || c.status !== 'accepted' || c.pub === this.me.pub || c.avWait || c.avSent === mine.at) continue;
      // No photo now, and they never had one of mine: nothing to take back.
      if (!mine.img && c.avSent === undefined) continue;
      // They had no keys when last asked: the photo waits on their row, not in the outbox (see `avatarWaits`).
      if (this.inbox.waits(c.pub)) {
        await this.save({ ...c, avWait: true, avKeys: true });
        continue;
      }
      await this.queueControl(c.pub, { t: 'avatar', at: mine.at, img: mine.img ?? '' }, false);
      const now = await getContact(c.pub);
      if (now) await this.save({ ...now, avSent: mine.at });
      queued = true;
    }
    if (queued) await this.flushOutbox();
  }

  /**
   * My profile photo could not go to `pub`: their inbox has no keys to seal
   * to. It is taken out of the outbox and waits on their row instead
   * (`avWait` with `avKeys`): it goes once anything arrives from them, or
   * behind my next message to them.
   */
  private async avatarWaits(pub: string): Promise<void> {
    const c = await getContact(pub);
    if (!c || c.group) return;
    const { avSent: _as, ...row } = c;
    await this.save({ ...row, avWait: true, avKeys: true });
    diag('outbox: a profile photo waits for its contact (no keys there)');
  }

  // ---------- Contacts ----------

  /** Where a contact lives, for the inbox: undefined = nobody I know yet, '' = my own server, else the other server's host. */
  homeOf(pub: string): string | undefined {
    if (pub === this.me.pub) return '';
    const c = this.contacts.find((x) => x.pub === pub && !x.group);
    return c ? (c.home ?? '') : undefined;
  }

  /**
   * How to reach someone on another server: its address and its key, as far
   * as this device knows them. A contact: what their row says. A member of a
   * group who is no contact: what the group's signed state says (the
   * server's key; its address is a hint). Null: on my own server.
   */
  routeOf(pub: string): FedRoute | null {
    if (pub === this.me.pub) return null;
    const c = this.contacts.find((x) => x.pub === pub && !x.group);
    if (c) return c.home ? { home: c.home, key: c.hk ?? '' } : null;
    const m = memberHome(this.contacts, pub);
    // (Not known yet which key is my own server's: my server sees that itself and treats the request as its own.)
    if (!m || m.key === this.sk) return null;
    // Found by its key alone; the address the group's owner named is only shown.
    return { home: '', key: m.key, ...(m.host ? { hint: m.host } : {}) };
  }

  /** Does this person live on another server? (A contact there, or a member of a group whose state says so.) */
  isFar(pub: string): boolean {
    return this.routeOf(pub) !== null;
  }

  /** The address of the server a member of a group lives on, for showing ('' on my own, or not known). */
  memberHost(pub: string): string {
    return routeHost(this.routeOf(pub));
  }

  /**
   * My own server said where another server is now, or which key it has
   * (lib/inbox.ts `onServer`). A server is known by its key; its address
   * only finds it. So:
   * - the contact it was about, and every contact on the same server (the
   *   same key; or, without a key on the row, the address the app had named
   *   or one the server says it had before it moved), get the address it has
   *   now and its key;
   * - groups that name that key keep the address for showing.
   * Each device learns this by itself, from its own server.
   */
  private async serverNews(o: { pub: string; had: FedRoute | null; was: string[]; now: { home: string; key: string } }): Promise<void> {
    const { home, key } = o.now;
    if (!home) return;
    // Addresses my server says that server had before it moved.
    const was = new Set(o.was.filter(Boolean));
    // The request named the server by its address alone: that address is this server's (now, or before it moved).
    const named = o.had?.home && !o.had.key ? o.had.home : '';
    for (const row of this.contacts.filter((x) => !x.group && x.home)) {
      const same = row.pub === o.pub || (!!key && row.hk === key) || was.has(row.home!) || (!row.hk && row.home === named);
      if (!same || (row.home === home && (!key || row.hk === key))) continue;
      const cur = await getContact(row.pub);
      if (!cur?.home || cur.group) continue;
      diag(cur.home !== home ? "a contact's server moved to another address: followed" : "a contact's server: its key is known now");
      const hwas = cur.home !== home ? [cur.home, ...(cur.hwas ?? [])].filter((h, i, a) => h !== home && a.indexOf(h) === i).slice(0, 3) : cur.hwas;
      await this.save({ ...cur, home, ...(key ? { hk: key } : {}), ...(hwas?.length ? { hwas } : {}) });
    }
    if (!key) return;
    for (const row of this.contacts.filter((x) => x.group?.homes?.includes(key) && x.group.hosts?.[key] !== home)) {
      const cur = await getContact(row.pub);
      if (cur?.group?.homes?.includes(key)) await this.save({ ...cur, group: { ...cur.group, hosts: { ...cur.group.hosts, [key]: home } } });
    }
  }

  /**
   * Adds (or re-accepts) a contact from their link or key. Returns the pub.
   * `homeIn`: the server their link names (`keyIn`: that server's key, if a
   * shared contact card told it). Another one than mine: my server must have
   * it on its admin's list (asked now, with a key lookup), and from then on
   * everything for them goes through my server.
   */
  async add(pubIn: string, name: string, homeIn = '', keyIn = ''): Promise<string> {
    const pub = canonB64url(pubIn, 32);
    if (!pub) throw new Error('That is not a valid contact key.');
    if (pub === this.me.pub) throw new Error("That's your own link.");
    let home = homeIn && homeIn !== location.host && !(keyIn && keyIn === this.sk) ? homeIn : '';
    let hk = home && PUBKEY_RE.test(keyIn) ? keyIn : '';
    const existing = await getContact(pub);
    // A contact's server is fixed when they are added (see shared/src/fed.ts `homeMatches`)...
    if (existing && (existing.home ?? '') !== home) {
      // ...unless it is the same server at a new address: my own server says so (it knows servers by their key).
      const at = existing.home && home ? await this.inbox.reachable(pub, home, hk).catch(() => null) : null;
      const same = !!at && ((!!existing.hk && existing.hk === at.key) || at.home === existing.home);
      if (!same)
        throw new Error(existing.home ? `You have this contact on ${existing.home}. Remove them first if they moved.` : 'You have this contact on your own server. Remove them first if they moved.');
      await this.serverNews({ pub, had: { home: existing.home!, key: existing.hk ?? '' }, was: [], now: at });
      return this.add(pub, name, at.home, at.key);
    }
    if (home && !existing) {
      // What my server says about that server: its address now (the link may name an older one) and its key.
      const at = await this.inbox.reachable(pub, home, hk);
      if (at) {
        home = at.home;
        hk = at.key;
      }
    }
    const before = existing?.status;
    const c = existing ?? { ...this.blank(pub, name, 'accepted'), ...(home ? { home, ...(hk ? { hk } : {}) } : {}) };
    c.status = 'accepted';
    if (!c.name && name) c.name = cleanName(name);
    // Someone I just added may not have accepted me: my profile photo waits until I hear from them (`avWait`).
    await this.save({ ...c, ...(!before ? { avWait: true } : {}) });
    this.inbox.sendFrame({ t: 'contact', pub, state: 'accepted' });
    await this.syncContact(pub);
    // A new chat starts with my default timer. Someone whose request I answer knows me; someone I just added may not.
    if (!before || before === 'request') await this.startTimer(pub, before === 'request');
    if (before && before !== 'accepted') this.later(() => this.shareAvatar());
    return pub;
  }

  /** "Add contact" on a group member: their server comes from the group's state (none: mine). */
  addMember(pub: string, name: string): Promise<string> {
    const m = memberHome(this.contacts, pub);
    const far = m && m.key !== this.sk ? m : null;
    return this.add(pub, name, far?.host ?? '', far?.key ?? '');
  }

  async accept(pub: string): Promise<void> {
    const c = await getContact(pub);
    if (!c) return;
    await this.save({ ...c, status: 'accepted' });
    this.inbox.sendFrame({ t: 'contact', pub, state: 'accepted' });
    await this.syncContact(pub);
    if (c.status === 'request') await this.startTimer(pub, true);
    // A contact now: they get my profile photo.
    this.later(() => this.shareAvatar());
    if (this.active === pub) {
      await this.readAll(pub);
      void this.retryDownloads();
    }
  }

  async block(pub: string): Promise<void> {
    const c = (await getContact(pub)) ?? this.blank(pub, '', 'blocked');
    const { marked: _mk, ...rest } = c;
    await this.save({ ...rest, status: 'blocked', unread: 0 });
    this.dropP2p(pub);
    this.dropScheduled(pub);
    this.inbox.sendFrame({ t: 'contact', pub, state: 'blocked' });
    await this.syncContact(pub);
  }

  /** May a P2P chat be started with this contact? Accepted contacts only, never my notes. */
  canP2p(c: Contact | undefined): boolean {
    // (Also with someone on another server: the signaling goes through both servers, the chat or call itself is device to device.)
    return !!c && c.status === 'accepted' && !this.isNotes(c.pub) && this.status !== 'removed' && p2pSupported();
  }

  /**
   * The key a Nearby chat's codes are checked with (lib/nearwire.ts): made
   * from my account key and this contact's. Accepted contacts only, so a
   * code from anyone else is never taken.
   */
  private nearKeyFor(pub: string): Uint8Array | null {
    const c = this.contacts.find((x) => x.pub === pub && !x.group);
    return this.canP2p(c) ? nearKey(this.me.xSecret(), pub) : null;
  }

  /** A scanned Nearby offer that isn't from the chat it was scanned in: the contact who did make it for me, if any (to say whose it is). */
  nearSender(text: string): Contact | undefined {
    return this.contacts.find((c) => {
      const key = c.group ? null : this.nearKeyFor(c.pub);
      return !!key && openNear(text, key, c.pub, this.me.pub).ok;
    });
  }

  /** May this contact be called? As for a P2P chat, and the browser must have a microphone API. */
  canCall(c: Contact | undefined): boolean {
    return (this.canP2p(c) && callSupported()) || this.demoP2p(c);
  }

  /** The demo (/demo): an accepted contact gets the P2P page and the call button as in the app, though nothing connects there (see Calls.pretend). */
  demoP2p(c: Contact | undefined): boolean {
    return inDemo() && !!c && !c.group && c.status === 'accepted' && !this.isNotes(c.pub);
  }

  /** A call (1:1 or group) is ringing, being set up or running on this device. */
  get inCall(): boolean {
    return this.calls.call !== null || this.gcalls.call !== null;
  }

  /** Calls this contact. One call at a time: with a group call on, that one is shown and says so. */
  startCall(pub: string): void {
    if (this.gcalls.call) {
      this.gcalls.small = false;
      this.gcalls.error = "You're already in a call. End it first.";
    } else if (inDemo()) this.calls.pretend(pub);
    else void this.calls.start(pub);
  }

  /** The members a call in this group goes to: in it, said yes, not blocked by me. null: not my group, or too many people. */
  private groupCallMembers(gid: string): string[] | null {
    const g = this.contacts.find((x) => x.pub === gid)?.group;
    if (!g || g.out || this.status === 'removed' || listedMembers(g).length > GROUP_CALL_MAX) return null;
    return otherMembers(g, this.me.pub).filter((p) => this.contacts.find((x) => x.pub === p && !x.group)?.status !== 'blocked');
  }

  /** Can this group be called from this device at all (it has a microphone API, the account is there)? */
  canGroupCall(c: Contact | undefined): boolean {
    return !!c?.group && !c.group.out && !c.group.invite && this.status !== 'removed' && (inDemo() || (p2pSupported() && callSupported()));
  }

  /** Why this group can't be called right now, in words for the user ('' : it can). */
  groupCallBlock(c: Contact | undefined): string {
    if (!c?.group) return '';
    return groupCallBlock(listedMembers(c.group).length, this.groupCallMembers(c.pub)?.length ?? otherMembers(c.group, this.me.pub).length);
  }

  /** The call button of a group chat: joins the call that is on, else starts one. */
  startGroupCall(gid: string): void {
    if (this.calls.call) {
      this.calls.small = false;
      this.calls.error = "You're already in a call. End it first.";
    } else if (inDemo()) this.gcalls.pretend(gid);
    else void this.gcalls.start(gid);
  }

  /** Blocked or removed: an open P2P chat or call with them ends, a waiting request goes. */
  private dropP2p(pub: string): void {
    if (this.p2p.session?.peer === pub) this.p2p.end();
    this.p2p.dropOffer(pub);
    delete this.p2p.notes[pub];
    if (this.calls.call?.peer === pub) this.calls.end();
    delete this.calls.notes[pub];
  }

  async unblock(pub: string): Promise<void> {
    const c = await getContact(pub);
    if (!c) return;
    await this.save({ ...c, status: 'accepted' });
    this.inbox.sendFrame({ t: 'contact', pub, state: 'accepted' });
    await this.syncContact(pub);
    // My profile photo may have changed while they were blocked.
    this.later(() => this.shareAvatar());
  }

  async rename(pub: string, alias: string): Promise<void> {
    const c = await getContact(pub);
    if (!c) return;
    await this.save({ ...c, alias: cleanName(alias) });
    await this.syncContact(pub);
  }

  /** Pins the chat above the rest of the list (at most MAX_PINNED). My other devices follow. */
  async setPinned(pub: string, pinned: boolean): Promise<void> {
    const c = await getContact(pub);
    if (!c || !!c.pinned === pinned) return;
    if (pinned && this.contacts.filter((x) => x.pinned && !x.archived && x.pub !== pub).length >= MAX_PINNED) {
      throw new Error(`You can pin up to ${MAX_PINNED} chats. Unpin one first.`);
    }
    // A pinned chat is in the list: pinning takes it out of the archive.
    await this.saveFlags(c, pinned, pinned ? false : !!c.archived);
  }

  /**
   * Archives a chat: out of the chat list, behind "Archived". It stays there
   * when a new message comes (the "Archived" entry shows the unread count);
   * notifications follow Mute, not this. Archiving unpins. My other devices follow.
   */
  async setArchived(pub: string, archived: boolean): Promise<void> {
    const c = await getContact(pub);
    if (!c || !!c.archived === archived || c.status === 'request') return;
    await this.saveFlags(c, archived ? false : !!c.pinned, archived);
  }

  private async saveFlags(c: Contact, pin: boolean, arch: boolean): Promise<void> {
    const { pinned: _p, archived: _a, ...rest } = c;
    await this.save({ ...rest, ...(pin ? { pinned: true } : {}), ...(arch ? { archived: true } : {}) });
    await this.syncOut({ t: 'sync', op: 'chat', peer: c.pub, pin, arch });
  }

  /**
   * Marks a contact's safety number as verified (I compared it with them), or
   * takes the mark away. Kept on my devices only: the contact and the server
   * never learn of it. A contact's key never changes, so the mark stays until
   * I remove it or the contact.
   */
  async setVerified(pub: string, on: boolean): Promise<void> {
    const c = await getContact(pub);
    if (!c || c.group || this.isNotes(pub) || !!c.verified === on) return;
    const { verified: _v, ...rest } = c;
    await this.save(on ? { ...rest, verified: true } : rest);
    await this.syncOut({ t: 'sync', op: 'verify', peer: pub, on });
  }

  /**
   * Marks a chat as unread: a dot in the chat list (and one more in the badge)
   * until the chat is opened, here or on another device of mine. Nothing of
   * it reaches the other side: no receipt is taken back.
   */
  async setMarked(pub: string, on: boolean): Promise<void> {
    const c = await getContact(pub);
    if (!c || !!c.marked === on || this.isNotes(pub) || c.status !== 'accepted') return;
    const { marked: _mk, ...rest } = c;
    await this.save(on ? { ...rest, marked: true } : rest);
    await this.syncOut(on ? { t: 'sync', op: 'unread', peer: pub } : { t: 'sync', op: 'read', peer: pub });
  }

  /**
   * "Mark as read" in the chat list's menu: what opening the chat does to its
   * unread messages (the count, the dot, the read receipts, my other
   * devices), without opening it.
   */
  async markChatRead(pub: string): Promise<void> {
    await this.readAll(pub);
  }

  /** Mutes a chat: no notifications, and it stops counting in the badge (this device only). `until`: when that ends by itself (0: never). */
  async setMuted(pub: string, muted: boolean, until = 0): Promise<void> {
    const c = await getContact(pub);
    if (!c) return;
    const { muted: _m, mutedUntil: _mu, ...rest } = c;
    await this.save({ ...rest, ...muteFields(muted, until) });
  }

  /**
   * Deletes the messages and their files, keeps the contact. Queued sends for
   * this chat are dropped too, so nothing leaks out after "clearing". Pending
   * receipts and edit/delete notices still go out: those describe messages the
   * other side already has.
   */
  async clearHistory(pub: string): Promise<void> {
    for (const f of await listMediaRefs(pub)) {
      await deleteMedia(f.id);
      if (f.unloaded) for (const x of fileDoneBy(f.blob, f, this.me.pub)) this.inbox.sendFrame(x);
      this.dropUrl(f.id);
    }
    await deleteMessages(pub);
    this.dropReminders(pub);
    this.dropScheduled(pub);
    // Queued sends to them (a group: every member's copy), and queued sync copies of those sends for my other devices.
    const drop = new Set((await this.outbox()).filter((k) => k.startsWith(`${pub} `) || k.startsWith(`g ${pub} `)));
    for (const k of await this.outbox()) {
      const parts = k.split(' ');
      if (parts[0] !== 'ctrl' || parts[1] !== this.me.pub) continue;
      const item = await kvGet<{ payload: Payload }>(`ctrl:${parts[2]}`);
      const pl = item?.payload;
      if (pl?.t === 'sync' && pl.op === 'msg' && pl.peer === pub) {
        drop.add(k);
        await kvDel(`ctrl:${parts[2]}`);
        // (A long note's text, waiting here to be uploaded.)
        if (pl.msg.note) await deleteMedia(pl.msg.note.id);
      }
    }
    if (drop.size) await this.mutateOutbox((k) => k.filter((x) => !drop.has(x)));
    void kvDel(`scroll:${pub}`);
    const c = await getContact(pub);
    if (c) {
      // (The pinned message went with the rest: nothing is pinned here now.)
      const { pinMsg: _pm, ...rest } = c;
      await this.save({ ...rest, lastText: '', lastTs: 0, lastOut: false, unread: 0, ...(c.group ? { group: { ...c.group, mentions: 0 } } : {}) });
    }
    if (this.active === pub) {
      this.messages = [];
      this.hasOlder = false;
      this.hasNewer = false;
      this.unreadFrom = null;
    }
    if (this.isNotes(pub)) await this.notesReset();
  }

  /** Deletes the chat history and the contact. A blocked contact stays blocked. */
  async remove(pub: string): Promise<void> {
    if (this.isNotes(pub)) return this.clearHistory(pub); // the notes chat stays
    if (isGroupId(pub)) return this.removeGroup(pub);
    this.dropP2p(pub);
    for (const f of await listMediaRefs(pub)) {
      await deleteMedia(f.id);
      if (f.unloaded) for (const x of fileDoneBy(f.blob, f, this.me.pub)) this.inbox.sendFrame(x);
      this.dropUrl(f.id);
    }
    await deleteMessages(pub);
    this.dropReminders(pub);
    this.dropScheduled(pub);
    const c = await getContact(pub);
    if (c?.status === 'blocked') {
      // The block stays; what I knew of them as a contact (verified, the timer, pin, archive, the pinned message) goes.
      // (Their profile photo goes too, and what I knew of mine on their side.)
      const { verified: _v, ttl: _t, ttlAt: _ta, ttlTell: _tt, marked: _mk, pinned: _p, archived: _a, pinMsg: _pm, pinMsgAt: _pa, av: _av, avSent: _as, avWait: _aw, avAsk: _aa, avTold: _at, ...rest } = c;
      await this.save({ ...rest, lastText: '', lastTs: 0, lastOut: false, unread: 0 });
    } else {
      await deleteContact(pub);
      this.contacts = this.contacts.filter((x) => x.pub !== pub);
      this.inbox.sendFrame({ t: 'contact', pub, state: null });
      // No contact any more, but still in a group chat with me: no stranger to my inbox.
      if (this.serverState(pub) === 'group') this.inbox.sendFrame({ t: 'contact', pub, state: 'group' });
    }
    this.dropAvatarUrl(pub);
    await this.syncOut({ t: 'sync', op: 'remove', peer: pub });
    this.chatGone(pub);
  }

  /**
   * The chat that was deleted last (until it is opened again). Its view may
   * still be on screen for a moment: what was typed there, and where it was
   * scrolled to, is not kept for it any more.
   */
  deletedChat: string | null = null;

  /** A chat was deleted: its draft and scroll position go, and it closes if it is open (or was about to open). */
  private chatGone(pub: string): void {
    this.deletedChat = pub;
    void kvDel(`draft:${pub}`);
    void kvDel(`scroll:${pub}`);
    if (this.opening === pub) this.opening = null;
    if (this.active === pub) this.close();
  }

  // ---------- Group chats ----------
  // A group has no server side: its state is signed by the owner and sent to
  // every member as a `gstate` payload (shared/src/groups.ts), and a message
  // is one sealed envelope per member. What the owner does here is applied on
  // this device at once and reaches my other devices as the same `gstate`
  // (sent to my own inbox), so they take it by the same rules as everyone.

  private signState(s: UnsignedGroupState): GroupState {
    return { ...s, sig: this.me.sign(groupSigningBytes(s)) };
  }

  /**
   * For a state I am about to sign: the key of each member's server (in the
   * order of `members`) and those servers' addresses. {} when everyone lives
   * on my own server: such a group names no servers, as before.
   * - Me, and a contact on my server: my server's key (from the last hello).
   * - A contact on another server: that server's key, as my server told it
   *   (asked now, with one key lookup, if this device never heard it).
   * - A member who is no contact of mine (I became owner): what the group's
   *   state said so far.
   */
  private async stateHomes(members: string[], g: GroupInfo | undefined): Promise<{ homes?: string[]; hosts?: Record<string, string> }> {
    const keys: string[] = [];
    const hosts: Record<string, string> = {};
    for (const p of members) {
      const c = p === this.me.pub ? undefined : this.contacts.find((x) => x.pub === p && !x.group);
      if (p === this.me.pub || (c && !c.home)) {
        keys.push('');
        continue;
      }
      if (c?.home) {
        let at: FedRoute = { home: c.home, key: c.hk ?? '' };
        if (!at.key) {
          // Throws, with the reason, if my server can't pass anything on to that server.
          const said = await this.inbox.reachable(p, c.home);
          if (!said) throw new Error(`${c.home} doesn't answer right now (${displayName(c)} is on that server). Try again in a moment.`);
          await this.serverNews({ pub: p, had: at, was: [], now: said });
          at = said;
        }
        keys.push(at.key);
        hosts[at.key] = at.home;
        continue;
      }
      const was = groupHome(g, p);
      keys.push(was === this.sk ? '' : was);
      if (was && was !== this.sk && g?.hosts?.[was]) hosts[was] = g.hosts[was];
    }
    if (keys.every((k) => !k)) return {};
    if (!this.sk) throw new Error('This device has not heard from your server since the update. Wait until it is connected, then try again.');
    const homes = groupHomes(keys.map((k) => k || this.sk));
    return homes ? { homes, hosts: { ...hosts, [this.sk]: location.host } } : {};
  }

  /** What the members call themselves, as far as this device knows (sent along with a state as a hint). */
  private groupNames(members: string[], g: GroupInfo | undefined): Record<string, string> {
    const out: Record<string, string> = {};
    for (const p of members) {
      const n = p === this.me.pub ? this.me.name : ownName(p, this.contacts.find((x) => x.pub === p && !x.group), g);
      if (n) out[p] = cleanName(n);
    }
    return out;
  }

  /** Only accepted contacts can be put in a group. */
  private pickable(pubs: string[]): string[] {
    const ok = new Set(this.people.map((c) => c.pub));
    const list = [...new Set(pubs)];
    if (list.some((p) => !ok.has(p))) throw new Error('Only your contacts can be added to a group.');
    // (Someone on another server can be picked too: the state then names every member's server, see `stateHomes`.)
    return list;
  }

  /**
   * A state I signed: applied here, sent to `to` (members, and whoever was just removed) and to my other devices.
   * `hostsIn`: the addresses of the servers the state names (`stateHomes`); they go along as a hint.
   */
  private async publishState(next: GroupState, to: string[], before: Contact | undefined, hostsIn?: Record<string, string>): Promise<void> {
    const me = this.me.pub;
    const now = clockNow();
    const g = before?.group;
    const names = this.groupNames(next.members, g);
    const hostList = Object.entries(hostsIn ?? {}).filter(([k]) => next.homes?.includes(k));
    const hosts = hostList.length ? Object.fromEntries(hostList) : undefined;
    // (What this device holds wins in applyState; here the fresh addresses are the ones my own server told.)
    const base = before?.group?.hosts && hosts ? { ...before, group: { ...before.group!, hosts: { ...before.group!.hosts, ...hosts } } } : before;
    const { contact, lines } = applyState(base, next, { me, now, out: !next.members.includes(me), names, hosts });
    await this.save(contact);
    for (let i = 0; i < lines.length; i++) await this.store(sysRow(next.id, next.ver, String(i), lines[i], now));
    // The state that made me owner goes along, for a member who missed it.
    const via = g?.via && g.via.owner === me && g.owner === me ? g.via : undefined;
    // Who hasn't said yes yet goes along: someone new to the group can't know it otherwise.
    const pending = contact.group?.pending;
    const payload: Payload = { t: 'gstate', state: next, names, ...(via ? { via } : {}), ...(pending?.length ? { pending } : {}), ...(hosts ? { hosts } : {}) };
    for (const p of new Set(to)) if (p !== me) await this.queueControl(p, payload, false);
    if (this.multi) await this.queueControl(me, payload, false);
    this.tellMembers([...(g?.members ?? []), ...next.members]);
    await this.flushOutbox();
  }

  /**
   * Creates a group with these contacts. At least 3 people (me and two
   * contacts), at most the admin's "Max group size". Returns the group's id.
   */
  async createGroup(name: string, picks: string[]): Promise<string> {
    const nm = cleanName(name);
    if (!nm) throw new Error('Give the group a name.');
    const members = [this.me.pub, ...this.pickable(picks)];
    if (members.length < MIN_GROUP_CREATE) throw new Error('A group needs at least 3 people: you and two contacts.');
    if (members.length > this.maxGroup) throw new Error(`A group can have at most ${this.maxGroup} people here.`);
    if (this.inbox.ended) throw new Error('Account removed, sorry.');
    const id = toB64url(randomBytes(16));
    const { homes, hosts } = await this.stateHomes(members, undefined);
    await this.publishState(this.signState({ id, name: nm, members, owner: this.me.pub, ver: 1, ...(homes ? { homes } : {}) }), members, undefined, hosts);
    await this.startTimer(id, true); // a group I made starts with my default timer
    return id;
  }

  /** The group's row, if I am its owner and still in it. */
  private async owned(gid: string): Promise<Contact & { group: GroupInfo }> {
    const c = await getContact(gid);
    if (!c?.group || c.group.out) throw new Error('You are not in this group.');
    if (c.group.owner !== this.me.pub) throw new Error('Only the owner can change the group.');
    return c as Contact & { group: GroupInfo };
  }

  /** The next version of a group I own. Members who said they left are dropped from it on the way (those who haven't said yes yet stay on it). */
  private async change(c: Contact & { group: GroupInfo }, to: { name?: string; members?: string[]; owner?: string }, also: string[] = []): Promise<void> {
    const members = to.members ?? listedMembers(c.group);
    const { homes, hosts } = await this.stateHomes(members, c.group);
    const next = this.signState({ id: c.pub, name: to.name ?? c.name, members, owner: to.owner ?? c.group.owner, ver: c.group.ver + 1, ...(homes ? { homes } : {}) });
    await this.publishState(next, [...members, ...also], c, hosts);
  }

  async renameGroup(gid: string, name: string): Promise<void> {
    const c = await this.owned(gid);
    const nm = cleanName(name);
    if (!nm) throw new Error('Give the group a name.');
    if (nm !== c.name) await this.change(c, { name: nm });
  }

  /**
   * Owner: adds contacts, up to the admin's "Max group size" (the app checks:
   * the server can't see groups). They are on the list at once but in the
   * group only when their app says yes (`gjoin`): each of them is asked.
   */
  async addMembers(gid: string, picks: string[]): Promise<void> {
    const c = await this.owned(gid);
    const now = listedMembers(c.group);
    const add = this.pickable(picks).filter((p) => !now.includes(p));
    if (!add.length) return;
    if (now.length + add.length > this.maxGroup) throw new Error(`A group can have at most ${this.maxGroup} people here.`);
    await this.change(c, { members: [...now, ...add] });
  }

  /** Owner: removes a member. They get the new state too (so their app says "You were removed"), and nothing after it. */
  async removeMember(gid: string, pub: string): Promise<void> {
    const c = await this.owned(gid);
    if (pub === this.me.pub) throw new Error('To go yourself, leave the group.');
    const now = listedMembers(c.group);
    if (!now.includes(pub)) return;
    await this.change(c, { members: now.filter((p) => p !== pub) }, [pub]);
  }

  /** Owner: makes another member the owner. Signed by me; from then on only they can change the group. */
  async transferGroup(gid: string, pub: string): Promise<void> {
    const c = await this.owned(gid);
    // Not someone who hasn't said yes yet: they might never.
    if (pub === this.me.pub || !activeMembers(c.group).includes(pub)) throw new Error('Pick another member of the group.');
    await this.change(c, { owner: pub });
  }

  /** A member left a group I own: the next version of its state drops them for everyone. */
  private async dropLeft(gid: string, who: string): Promise<void> {
    const c = await getContact(gid);
    if (!c?.group || c.group.out || c.group.owner !== this.me.pub || !c.group.members.includes(who)) return;
    const members = listedMembers(c.group).filter((p) => p !== who);
    await this.change(c as Contact & { group: GroupInfo }, { members });
  }

  /**
   * Join: my yes to a group someone added me to (or added me back to). Until
   * now this device dropped everything of that group; from now on I am a
   * member by the invitation's state. Every member is told (`gjoin`), which is
   * when their apps start writing to me and say "X joined"; so are my other
   * devices, which take the same invitation.
   */
  async joinGroup(gid: string): Promise<void> {
    const c = await getContact(gid);
    if (!c?.group?.invite) return;
    if (this.inbox.ended) throw new Error('Account removed, sorry.');
    const me = this.me.pub;
    const now = clockNow();
    const done = acceptInvite(c, { me, now });
    if (!done) return;
    const g = done.contact.group!;
    await this.save(done.contact);
    for (const line of done.lines) await this.store(sysRow(gid, g.ver, joinTag(me), line, now));
    const payload: Payload = { t: 'gjoin', g: gid, ver: g.ver };
    // To everyone on the list, also those who haven't answered themselves (their app drops it).
    for (const p of g.members) if (p !== me) await this.queueControl(p, payload, false);
    if (this.multi) await this.queueControl(me, payload, false);
    this.tellMembers(g.members);
    await this.flushOutbox();
  }

  /**
   * Ignore: the invitation goes, nobody is told (only my other devices), and
   * the group stays dropped. Only a later version of the group that still
   * has me asks again.
   */
  async ignoreInvite(gid: string): Promise<void> {
    const c = await getContact(gid);
    const g = c?.group;
    const inv = g?.invite;
    if (!c || !g || !inv) return;
    if (g.out === 'invited') {
      // Never was in it: the row was only the invitation.
      await deleteContact(gid);
      this.contacts = this.contacts.filter((x) => x.pub !== gid);
      this.chatGone(gid);
    } else {
      const { invite: _i, ...rest } = g;
      await this.save({ ...c, group: { ...rest, declined: Math.max(rest.declined ?? 0, inv.state.ver) } });
    }
    await this.syncOut({ t: 'sync', op: 'gignore', peer: gid, ver: inv.state.ver });
  }

  /**
   * Leaves a group: every member is told, and my copies stop. The chat stays,
   * read-only ("You left"). The owner must make someone else the owner first
   * (unless nobody else is left).
   */
  async leaveGroup(gid: string): Promise<void> {
    const c = await getContact(gid);
    const g = c?.group;
    if (!c || !g || g.out) return;
    const me = this.me.pub;
    const others = otherMembers(g, me);
    if (g.owner === me && others.length) throw new Error('You own this group. Make another member the owner first, then leave.');
    this.gcalls.forget(gid); // a call in it ends here
    const now = clockNow();
    const line: SysLine = { t: 'leave', who: me };
    const { mentions: _mn, ...rest } = g;
    await this.save({ ...c, group: { ...rest, out: 'left' }, lastTs: Math.max(c.lastTs, now), lastText: sysPreview(line), lastOut: false });
    await this.store(sysRow(gid, g.ver, `L${me.slice(0, 11)}`, line, now));
    // Queued behind what I already wrote to the group: those copies still go out first (same inbox, same order).
    const payload: Payload = { t: 'gleave', g: gid };
    for (const p of others) await this.queueControl(p, payload, false);
    if (this.multi) await this.queueControl(me, payload, false);
    this.tellMembers(g.members);
    await this.flushOutbox();
  }

  /** Deletes a group chat from this device (and my others). Still in it: leaves first. */
  private async removeGroup(gid: string): Promise<void> {
    const c = await getContact(gid);
    if (!c?.group) return;
    if (!c.group.out) await this.leaveGroup(gid);
    this.gcalls.forget(gid);
    delete this.calls.notes[gid];
    for (const f of await listMediaRefs(gid)) {
      await deleteMedia(f.id);
      this.dropUrl(f.id);
    }
    await deleteMessages(gid);
    this.dropReminders(gid);
    await deleteContact(gid);
    this.contacts = this.contacts.filter((x) => x.pub !== gid);
    this.tellMembers(c.group.members);
    await this.syncOut({ t: 'sync', op: 'remove', peer: gid });
    this.chatGone(gid);
  }

  // ---------- Chat view ----------

  /** The chat that is being opened: its newest messages are being read. `active` is still the chat before it. */
  private opening: string | null = null;
  /** A message of the chat being opened was stored while its page was read: the page is read again. */
  private openStale = false;

  /**
   * Opens a chat. Its newest messages are read first; then the open chat and
   * its messages change in one step, so the screen never shows one chat's
   * name over another chat's messages, nor an empty chat in between. Until
   * then the chat that was open stays. The last chat asked for wins.
   */
  async open(pub: string): Promise<void> {
    const t0 = performance.now();
    const ms = () => Math.round(performance.now() - t0);
    this.opening = pub;
    // Disappearing messages that are due go first, so the chat opens without them.
    await this.sweepExpired().catch(() => {});
    if (this.opening !== pub) return;
    const swept = ms();
    // One extra row tells us whether anything is older than this window.
    let page: Message[] = [];
    for (let tries = 0; tries < 3; tries++) {
      this.openStale = false;
      const now0 = clockNow();
      page = (await listMessages(pub, HISTORY_PAGE + 1)).filter((m) => !isExpired(m, now0));
      if (this.opening !== pub) return;
      if (!this.openStale) break;
    }
    this.opening = null;
    if (this.deletedChat === pub) this.deletedChat = null;
    this.active = pub;
    this.hasNewer = false;
    this.hasOlder = page.length > HISTORY_PAGE;
    this.messages = this.hasOlder ? page.slice(page.length - HISTORY_PAGE) : page;
    this.unreadFrom = this.messages.find((m) => !m.out && m.status === 'received')?.id ?? null;
    const shown = ms();
    // Marked read in the background: the chat shows first.
    void this.readAll(pub)
      .catch((e) => diag('mark read failed: ' + (e instanceof Error ? e.message : String(e))))
      .then(() => diag(`open chat: sweep ${swept} ms, messages on screen ${shown} ms, marked read ${ms()} ms`));
    void this.retryDownloads();
    if (this.isNotes(pub)) {
      // The cards of the list view and the tag row (one walk, the first time), and long notes still to come.
      void this.loadNotes().catch(() => {});
      void this.retryNotes();
    }
    // View-once messages past their 14 days that the daily sweep hasn't reached yet.
    const now = clockNow();
    for (const m of this.messages.filter((x) => onceExpired(x, now))) void this.expireOnce(m).catch(() => {});
  }

  /**
   * Prepends the previous page of history. Returns how many messages were added.
   * A window grown past WINDOW_MAX drops its newest rows (`hasNewer`).
   * `before` runs right before the list changes (the view notes its place).
   */
  async loadOlder(before?: () => void): Promise<number> {
    const pub = this.active;
    const first = this.messages[0];
    if (!pub || !first || !this.hasOlder || this.loadingOlder) return 0;
    this.loadingOlder = true;
    try {
      const page = await listMessagesBefore(pub, { ts: first.ts, id: first.id }, HISTORY_PAGE + 1);
      const more = page.length > HISTORY_PAGE;
      const add = more ? page.slice(page.length - HISTORY_PAGE) : page;
      // The user switched chats, or the window was replaced, while loading.
      if (this.active !== pub || this.messages[0]?.id !== first.id) return 0;
      if (!add.length) {
        this.hasOlder = false;
        return 0;
      }
      before?.();
      this.hasOlder = more;
      const list = [...add, ...this.messages];
      if (list.length > WINDOW_MAX) {
        list.length = WINDOW_MAX;
        this.hasNewer = true;
      }
      this.messages = list;
      return add.length;
    } finally {
      this.loadingOlder = false;
    }
  }

  /**
   * Appends the next page of history when the window doesn't reach the newest
   * message. Returns how many were added. Past WINDOW_MAX the oldest rows go.
   */
  async loadNewer(before?: () => void): Promise<number> {
    const pub = this.active;
    const last = this.messages[this.messages.length - 1];
    if (!pub || !last || !this.hasNewer || this.loadingNewer) return 0;
    this.loadingNewer = true;
    try {
      const page = await listMessagesAfter(pub, { ts: last.ts, id: last.id }, HISTORY_PAGE + 1);
      const more = page.length > HISTORY_PAGE;
      const add = more ? page.slice(0, HISTORY_PAGE) : page;
      if (this.active !== pub || this.messages[this.messages.length - 1]?.id !== last.id) return 0;
      before?.();
      this.hasNewer = more;
      if (!add.length) return 0;
      // A row that slipped in at the same millisecond while this was read: shown once.
      const have = new Set(this.messages.map((m) => m.id));
      let list = [...this.messages, ...add.filter((m) => !have.has(m.id))];
      if (list.length > WINDOW_MAX) {
        list = list.slice(list.length - WINDOW_MAX);
        this.hasOlder = true;
      }
      this.messages = list;
      return add.length;
    } finally {
      this.loadingNewer = false;
    }
  }

  /**
   * Replaces the window with the messages around one message (a search hit, a
   * quoted message, a day): half a page each side, not everything in between.
   * False: no such message (the window stays).
   */
  async loadAround(id: string): Promise<boolean> {
    const pub = this.active;
    if (!pub) return false;
    const half = HISTORY_PAGE / 2;
    const win = await listMessagesAround(pub, id, half, half);
    if (!win || this.active !== pub) return false;
    this.hasOlder = win.older;
    this.hasNewer = win.newer;
    this.messages = win.rows;
    return true;
  }

  /** Replaces the window with the newest page (back from an older window). */
  async loadLatest(): Promise<void> {
    const pub = this.active;
    if (!pub) return;
    const page = await listMessages(pub, HISTORY_PAGE + 1);
    if (this.active !== pub) return;
    this.hasNewer = false;
    this.hasOlder = page.length > HISTORY_PAGE;
    this.messages = this.hasOlder ? page.slice(page.length - HISTORY_PAGE) : page;
  }

  /** May the window shrink to its newest page now? (It reaches the newest message and has grown.) */
  get canTrim(): boolean {
    return !this.hasNewer && !this.loadingOlder && this.messages.length > TRIM_ABOVE;
  }

  /**
   * Drops all but the newest page from memory (the reader is back at the
   * bottom). The rows stay in the database: "earlier messages" brings them back.
   */
  trimToLatest(before?: () => void): boolean {
    if (!this.canTrim) return false;
    before?.();
    this.messages = this.messages.slice(this.messages.length - HISTORY_PAGE);
    this.hasOlder = true;
    return true;
  }

  close(): void {
    this.opening = null;
    this.active = null;
    this.messages = [];
    this.hasOlder = false;
    this.hasNewer = false;
    this.loadingOlder = false;
    this.loadingNewer = false;
    this.unreadFrom = null;
    for (const e of this.urls.values()) URL.revokeObjectURL(e.url);
    this.urls.clear();
  }

  async markRead(): Promise<void> {
    if (this.active) await this.readAll(this.active);
  }

  // ---------- Reply, edit, delete ----------

  quoteOf(m: Message): Quote {
    return quoteOfRow(m, this.me.pub);
  }

  isMine = (pub: string) => pub === this.me.pub;

  /**
   * Imports a WhatsApp or Telegram export into the chat with `peer`. Only on
   * this device: nothing is sent to the server or the contact. `me` is the
   * export's sender id that is me. Ids come from the content (with the time
   * the export gave), so importing the same file again adds nothing twice.
   * Messages the export gave the same time are kept a millisecond apart, in
   * the order of the file (`fileOrderTimes`); a message that is here already
   * from an earlier import of the same file is moved to that time too.
   * Photos inside a zip are kept like received ones; anything the export left
   * out becomes a short note.
   */
  async importHistory(
    peer: string,
    picked: PickedChat,
    me: string,
    onProgress?: (done: number, total: number) => void,
  ): Promise<{ added: number; skipped: number }> {
    const { chat, files } = picked;
    const ids: string[] = [];
    const seenKey = new Map<string, number>();
    for (const m of chat.msgs) {
      const base = `${chat.source}|${peer}|${m.ts}|${m.sender}|${m.text}|${m.media?.kind ?? ''}|${m.media?.file ?? ''}`;
      const n = seenKey.get(base) ?? 0; // two identical messages in the same second stay two
      seenKey.set(base, n + 1);
      const d = new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(`cha7-import-v1|${base}|${n}`)));
      ids.push(toB64url(d.subarray(0, 16)));
    }
    const times = fileOrderTimes(chat.msgs.map((m) => m.ts));
    let added = 0;
    let skipped = 0;
    for (let i = 0; i < chat.msgs.length; i++) {
      const r = chat.msgs[i];
      onProgress?.(i, chat.msgs.length);
      const had = await getMessage(peer, ids[i]);
      if (had) {
        // Here already. One imported under the export's own time takes its place in the file's order (nothing else of it changes).
        if (had.imported && had.ts === r.ts && times[i] !== r.ts) {
          await updateMessage(peer, ids[i], (now) => (now?.imported && now.ts === r.ts ? { ...now, ts: times[i] } : undefined));
        }
        skipped++;
        continue;
      }
      const out = r.sender === me;
      let text = r.text;
      let kind: Message['kind'] = 'text';
      let media: MediaMeta | undefined;
      if (r.media) {
        const read = r.media.file ? files.get(r.media.file) : undefined;
        // Photos and audio (voice notes too) found in the zip are kept; video and other files stay notes.
        const k = r.media.kind === 'image' || r.media.kind === 'audio' ? r.media.kind : null;
        const mime = r.media.file && k ? (k === 'image' ? imageMime(r.media.file) : audioMime(r.media.file)) : null;
        const bytes = k && read && mime ? await read().catch(() => null) : null;
        if (k && bytes && bytes.length > 0 && bytes.length <= MAX_MEDIA_BYTES) {
          const ref = newBlobRef(bytes.length);
          await putMedia(ref.id, new Blob([bytes as Uint8Array<ArrayBuffer>], { type: mime! }));
          media = {
            ...ref, kind: k, mime: mime!, have: true, uploaded: true,
            ...(k === 'image' && r.media.w ? { w: r.media.w, h: r.media.h } : {}),
            ...(k === 'audio' && r.media.dur ? { dur: r.media.dur } : {}),
            // Voice notes (.opus / .ogg) show as voice messages; other audio files as "Audio".
            ...(k === 'audio' && mime !== 'audio/ogg' ? { fname: 'Audio' } : {}),
          };
          kind = k;
        } else {
          text = text ? `${text}
${missingLabel(r.media.kind)}` : missingLabel(r.media.kind);
        }
      }
      if (!text && !media) continue;
      const q = r.replyTo !== undefined ? chat.msgs[r.replyTo] : undefined;
      const reply: Quote | undefined = q
        ? {
            id: ids[r.replyTo!],
            author: q.sender === me ? this.me.pub : peer,
            kind: q.media?.kind === 'image' && q.media.file && files.has(q.media.file) ? 'image' : 'text',
            snippet: plainText(q.text || missingLabel(q.media?.kind ?? 'file')).slice(0, MAX_SNIPPET_CHARS),
          }
        : undefined;
      let reactMe: string | undefined;
      let reactThem: string | undefined;
      for (const x of r.reactions ?? []) {
        if (x.sender === me) reactMe = x.e;
        else reactThem = x.e;
      }
      await putMessage({
        peer, id: ids[i], out, kind, text, ts: times[i],
        status: out ? 'sent' : 'seen',
        imported: chat.source,
        ...(media ? { media } : {}),
        ...(reply ? { reply } : {}),
        ...(r.edited ? { edited: r.ts } : {}),
        ...(reactMe ? { reactMe } : {}),
        ...(reactThem ? { reactThem } : {}),
      });
      added++;
    }
    onProgress?.(chat.msgs.length, chat.msgs.length);
    await this.refreshLast(peer);
    if (this.isNotes(peer)) await this.notesReset();
    if (this.active === peer) await this.open(peer);
    return { added, skipped };
  }

  canEdit(m: Message): boolean {
    // A view-once message is never edited (the other app would refuse it). A shared contact or place has no text.
    // In my notes: for ever (nobody else has a copy; my devices take the edit whenever it comes).
    // (A long note whose text hasn't arrived from my other device yet: not until it has, or the edit would replace it by its caption.)
    // (A note in the trash is only read, taken back or deleted.)
    return m.out && !m.deleted && !m.imported && !m.once && !m.card && !m.loc && !m.note && !m.trash && (this.isNotes(m.peer) || clockNow() - m.ts <= EDIT_WINDOW_MS);
  }

  canDeleteForAll(m: Message): boolean {
    // My notes have no "everyone": a delete there goes to all my devices anyway (deleteForMe).
    return m.out && !m.deleted && !m.imported && !this.isNotes(m.peer) && clockNow() - m.ts <= DELETE_WINDOW_MS;
  }

  async edit(m: Message, text: string): Promise<void> {
    if (!this.canEdit(m)) throw new Error('Messages can only be edited for an hour.');
    const t = cleanLinks(text.trim());
    const notes = this.isNotes(m.peer);
    // A note without a file can be long (up to 1 MB): its text then travels to my other devices as a file.
    const limit = m.media ? MAX_CAPTION_BYTES : notes ? MAX_NOTE_BYTES : MAX_TEXT_BYTES;
    if (utf8(t).length > limit) throw new Error(m.media ? 'Caption is over 2 KB.' : notes ? 'Note is over 1 MB.' : 'Message is over 10 KB.');
    if (!t && !m.media) throw new Error('Message is empty.');
    // The stored row, not the one on screen: it may know more (a group message's per-member state).
    const cur = (await getMessage(m.peer, m.id)) ?? m;
    // Newer than the edit this device knows of: on my other devices the newest edit wins.
    const at = Math.max(clockNow(), (cur.edited ?? 0) + 1);
    // (A long note this device was still waiting for: what was typed here is the note now.)
    const { note: waited, ...row } = cur;
    if (waited) this.inbox.sendFrame({ t: 'blobdone', id: waited.id, by: this.me.pub });
    // One transaction: the row as it was at that moment says who may have the old text
    // (a request with it may have been started just now: `tried`), and that mark is not written over.
    let was = cur;
    const updated = await updateMessage(m.peer, m.id, (now) => {
      if (!now) return undefined;
      was = now;
      const { note: _n, ...rest } = now;
      return { ...rest, text: t, edited: at };
    });
    if (updated) {
      this.mirror(updated);
      this.noteUp(updated);
    } else await this.store({ ...row, text: t, edited: at });
    await this.refreshLast(m.peer);
    // The other side's copy is queued first, then the one for my other devices, then one flush.
    if (isGroupId(m.peer)) {
      // To every member who has it or may have it; the copies still waiting go out with the new text. (Mentions stay as sent.)
      for (const p of mayHaveCopy(was.mem)) await this.queueControl(p, { t: 'edit', id: m.id, text: t, g: m.peer }, false);
    } else if (!this.isNotes(m.peer) && mayHaveLeft(was)) {
      // (Not sent yet, and no request with it started: the queued message simply goes out with the new text.)
      await this.queueControl(m.peer, { t: 'edit', id: m.id, text: t }, false);
    }
    if (this.multi) {
      const copy = notes && !m.media ? await this.noteCopy(t) : { text: t };
      await this.syncOut({ t: 'sync', op: 'edit', peer: m.peer, id: m.id, text: copy.text, at, ...(copy.note ? { note: copy.note } : {}) }, false);
    }
    await this.flushOutbox();
  }

  /**
   * A new note (the list view's "New note", an import): like a message sent
   * in the notes chat, and its row is handed back, so the note's page can go
   * on editing it. `ts`: when it was written, for an imported note.
   */
  async addNote(text: string, ts?: number): Promise<Message> {
    const t = cleanLinks(text.trim());
    if (!t) throw new Error('Note is empty.');
    if (utf8(t).length > MAX_NOTE_BYTES) throw new Error('Note is over 1 MB.');
    const c = await this.ready(this.me.pub);
    const msg: Message = { peer: this.me.pub, id: toB64url(randomBytes(16)), out: true, kind: 'text', text: t, ts: ts ?? clockNow(), status: 'sending' };
    await this.enqueue(c, msg);
    return (await getMessage(msg.peer, msg.id)) ?? { ...msg, status: 'sent' };
  }

  /**
   * Imports notes read from Markdown files or a Google Keep export
   * (lib/notesimport.ts) into my notes. Each becomes a note with the date it
   * was written; its pictures are attached (as its photo when the text fits a
   * caption, else as photos right after it). They go to my other devices
   * like any note, so after every NOTE_IMPORT_BATCH the import waits until
   * those copies have left. Ids come from the content: importing the same
   * files again adds nothing twice. `photo`: turns a picture's bytes into
   * what is sent (shrunk and re-encoded, like a picked photo); null: left out.
   */
  async importNotes(
    drafts: NoteDraft[],
    photo: (bytes: Uint8Array, name: string) => Promise<Attachment | null>,
    onProgress?: (done: number, total: number) => void,
  ): Promise<{ added: number; skipped: number }> {
    const peer = this.me.pub;
    const c = await this.ready(peer);
    const lastTs = c.lastTs;
    const hash = async (s: string) => toB64url(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(s))).subarray(0, 16));
    let added = 0;
    let skipped = 0;
    for (let i = 0; i < drafts.length; i++) {
      const d = drafts[i];
      onProgress?.(i, drafts.length);
      let text = cleanLinks(d.text.trim());
      while (utf8(text).length > MAX_NOTE_BYTES) text = text.slice(0, Math.floor(text.length * 0.9));
      const id = d.id ?? (await hash(`cha7-noteimport-v1|${d.key}|${d.ts}|${text}`));
      if (await getMessage(peer, id)) {
        skipped++;
        continue;
      }
      const pics: Attachment[] = [];
      for (const img of d.images.slice(0, MAX_ALBUM)) {
        const a = await img.read().then((b) => photo(b, img.name), () => null).catch(() => null);
        if (a && a.kind === 'image') pics.push(a);
      }
      if (!text && !pics.length) {
        skipped++;
        continue;
      }
      // Never in this device's future, and never before any date at all.
      const ts = Math.min(Number.isFinite(d.ts) && d.ts > 0 ? Math.floor(d.ts) : clockNow(), clockNow());
      const now = clockNow();
      const flags = { ...(d.archived ? { arch: true as const, archAt: now } : {}) };
      const edited = d.edited && d.edited > ts ? { edited: Math.min(Math.floor(d.edited), now) } : {};
      const rows: Message[] = [];
      // The text rides on the photo when it fits a caption; a longer one is its own note, the photos follow it.
      const asCaption = pics.length > 0 && utf8(text).length <= MAX_CAPTION_BYTES;
      if (text && !asCaption) rows.push({ peer, id, out: true, kind: 'text', text, ts, status: 'sending', ...edited, ...flags });
      const al = pics.length > 1 ? await hash(`cha7-noteimport-v1|album|${id}`) : undefined;
      for (let k = 0; k < pics.length; k++) {
        const a = pics[k];
        const ref = newBlobRef(a.data.size);
        await putMedia(ref.id, a.data);
        const first = asCaption && k === 0;
        rows.push({
          peer, id: first ? id : await hash(`cha7-noteimport-v1|photo|${id}|${k}`), out: true, kind: 'image', text: first ? text : '',
          media: { ...ref, kind: 'image', mime: a.mime, have: true, uploaded: false, ...(a.w ? { w: a.w } : {}), ...(a.h ? { h: a.h } : {}), ...(a.thumb ? { thumb: a.thumb } : {}) },
          // Messages are ordered by time: the photos stand right behind the note, in their order.
          ts: ts + (asCaption ? k : k + 1), status: 'sending', ...(first ? edited : {}), ...flags, ...(al ? { al } : {}),
        });
      }
      for (const row of rows) {
        await this.enqueue(c, row, false);
        if (row.arch) await this.syncOut({ t: 'sync', op: 'note', peer, id: row.id, arch: true, at: now }, false);
      }
      added++;
      if (added % NOTE_IMPORT_BATCH === 0) {
        await this.flushOutbox();
        await this.ownDrained();
      }
    }
    onProgress?.(drafts.length, drafts.length);
    // The chat list's line and time are the newest note's, not the last one imported.
    const newest = (await listMessages(peer, 1))[0];
    const cur = await getContact(peer);
    if (cur) await this.save({ ...cur, lastTs: Math.max(lastTs, newest?.ts ?? 0) });
    await this.refreshLast(peer);
    await this.flushOutbox();
    return { added, skipped };
  }

  /** Waits until the copies for my other devices have left the outbox (or a minute has passed, or there is no connection). */
  private async ownDrained(maxMs = 60_000): Promise<void> {
    const until = Date.now() + maxMs;
    const mine = `ctrl ${this.me.pub} `;
    while (this.multi && this.status === 'online' && Date.now() < until) {
      if (!(await this.outbox()).some((k) => k.startsWith(mine))) return;
      await new Promise((r) => setTimeout(r, 500));
    }
  }

  /** The members a group message of mine was sent to (not the ones it still waits for, or couldn't reach). */
  private reached(m: Message): string[] {
    return Object.entries(m.mem ?? {}).filter(([, s]) => s.st === 'sent').map(([p]) => p);
  }

  /**
   * Reacts to a message (mine or theirs) with one emoji (the six of the
   * menu's row, or any other: shared/src/emoji.ts); the same one again takes
   * it back. Goes to the other side and my devices, in its one spelling.
   */
  async react(m: Message, emoji: Reaction): Promise<void> {
    if (m.deleted || m.imported) return; // an imported message exists only here
    const e = reactionOf(emoji);
    if (!e) throw new Error('A reaction is one emoji.');
    const cur = (await getMessage(m.peer, m.id)) ?? m;
    const next: Reaction | '' = cur.reactMe === e ? '' : e;
    await this.setReaction(m.peer, m.id, 'reactMe', next);
    if (isGroupId(m.peer)) {
      const c = await getContact(m.peer);
      // Out of the group: only here (and on my other devices). Else the members' copies are queued first.
      // Someone's message: to every member. Mine: to those who have it (the rest get it right behind their copy).
      const to = !c?.group || c.group.out ? [] : cur.out ? this.reached(cur) : otherMembers(c.group, this.me.pub);
      for (const p of to) await this.queueControl(p, { t: 'react', id: m.id, e: next, g: m.peer }, false);
      await this.syncOut({ t: 'sync', op: 'react', peer: m.peer, id: m.id, e: next }, false);
      return this.flushOutbox();
    }
    // My own message that hasn't gone out yet (sending or failed): nobody has
    // it, so a reaction now would point at nothing and be dropped. It is sent
    // right after the message itself (see prepareOutbox), also after a retry.
    if (cur.out && (cur.status === 'sending' || cur.status === 'failed')) return;
    await this.sendReaction(m.peer, m.id, next);
  }

  /** Tells my other devices and (accepted contacts only) the other side about my reaction. */
  private async sendReaction(peer: string, id: string, e: Reaction | ''): Promise<void> {
    const c = await getContact(peer);
    // A message request or my notes: only here (and on my other devices). Else the other side's copy is queued first.
    if (c?.status === 'accepted' && !this.isNotes(peer)) await this.queueControl(peer, { t: 'react', id, e }, false);
    await this.syncOut({ t: 'sync', op: 'react', peer, id, e }, false);
    await this.flushOutbox();
  }

  /** Stores a reaction on a message (re-read, so it never undoes a newer edit). */
  private async setReaction(peer: string, id: string, who: 'reactMe' | 'reactThem', e: Reaction | ''): Promise<void> {
    const cur = await getMessage(peer, id);
    if (!cur || cur.deleted) return;
    const { [who]: _old, ...rest } = cur;
    await this.store(e ? { ...rest, [who]: e } : rest);
  }

  /** Puts a message deleted for me back, newest copy of the row winning. */
  async restore(m: Message): Promise<void> {
    await this.restoreMany([m]);
  }

  /** Undo of delete-for-me: put rows back, then refresh the chat preview once. */
  async restoreMany(ms: Message[]): Promise<void> {
    for (const m of ms) await this.store(m);
    const peers = new Set(ms.map((m) => m.peer));
    for (const p of peers) await this.refreshLast(p);
    // (Not for my notes: a deleted note is in the trash, and comes back from there.)
  }

  /**
   * Stars or unstars a message. My other devices follow (a `star` payload
   * to my own inbox, only when I have other devices); the other side of the
   * chat, a group's members and the server never learn of it.
   */
  async setStarred(m: Message, on: boolean): Promise<void> {
    const at = clockNow();
    // One transaction on the row as it is now: a receipt or an edit that arrives meanwhile is kept,
    // and a row deleted meanwhile is not put back. What can't be starred (lib/star.ts) gets no star.
    // The choice made here is the newest there is: its time is never behind the one the row has
    // (from another device whose clock runs ahead), or it would lose against it everywhere else.
    const now = await updateMessage(m.peer, m.id, (cur) => {
      if (!cur || !!cur.starred === on) return undefined;
      const when = Math.max(at, (cur.starAt ?? 0) + 1);
      return applyStar(cur, on, when, when);
    });
    if (!now?.starAt) return;
    this.mirror(now);
    this.noteUp(now);
    // (A message only this device has, like an imported one, is passed over by the others.)
    if (this.multi) await this.queueControl(this.me.pub, { t: 'star', stars: [{ p: now.peer, id: now.id, at: now.starAt, on }] });
  }

  /** This device told its stars from before stars were synced (or has none to tell); kv STARS_TOLD_KEY. */
  private starsTold = false;

  /**
   * Once per device: the messages starred here before stars were synced go
   * to my other devices, a hundred to an envelope, so every device ends with
   * the stars of all. They go as the oldest choice there is (OLD_STAR_AT):
   * a star set or taken since, here or there, stays as it is. Stopped half
   * way, it runs again from the start (the same list twice changes nothing).
   * With one device there is nobody to tell: a device linked later gets the
   * stars with its copy.
   */
  private async tellOldStars(): Promise<void> {
    if (this.starsTold) return;
    if ((await kvGet<boolean>(STARS_TOLD_KEY).catch(() => undefined)) !== true) {
      if (this.devices.some((d) => d.id !== this.deviceId)) {
        await this.indexed; // the stars from before the index are in it
        const me = this.me.pub;
        const old = (await listStarredAll(Infinity)).filter((m) => m.starAt === undefined);
        for (let i = 0; i < old.length; i += MAX_STARS) {
          const stars = old.slice(i, i + MAX_STARS).map((m) => ({ p: m.peer, id: m.id, at: OLD_STAR_AT, on: true }));
          await this.queueControl(me, { t: 'star', stars }, false);
        }
        if (old.length) this.kickOwn();
      }
      await kvSet(STARS_TOLD_KEY, true);
    }
    this.starsTold = true;
  }

  /** Starred messages with this peer, newest first, over the whole history. */
  starred(peer: string): Promise<Message[]> {
    return listStarred(peer);
  }

  async deleteForMe(m: Message): Promise<void> {
    await this.removeLocal(m);
    this.messages = this.messages.filter((x) => x.id !== m.id);
    await this.unpinGone(m.peer, [m.id]);
    await this.refreshLast(m.peer);
    // My notes: the message goes on my other devices too (they drop the row, see Planner.sync).
    if (this.isNotes(m.peer)) await this.syncOut({ t: 'sync', op: 'delete', peer: m.peer, id: m.id });
  }

  /** Deletes several messages from this device in one go (selection mode). */
  async deleteManyForMe(ms: Message[]): Promise<void> {
    const peer = ms[0]?.peer;
    if (!peer) return;
    const ids = new Set(ms.map((m) => m.id));
    for (const m of ms) await this.removeLocal(m);
    this.messages = this.messages.filter((x) => !ids.has(x.id));
    await this.unpinGone(peer, ids);
    await this.refreshLast(peer);
    if (this.isNotes(peer)) for (const id of ids) await this.syncOut({ t: 'sync', op: 'delete', peer, id });
  }

  /** How many messages of this chat came from an imported history. */
  async importedCount(peer: string): Promise<number> {
    return (await importedOf(peer)).length;
  }

  /**
   * Removes every imported message of this chat (an import that went wrong,
   * say with the two people swapped), with its photos. Imported messages exist
   * only on this device, so nothing is sent anywhere. Returns how many went.
   */
  async removeImported(peer: string): Promise<number> {
    const rows = await importedOf(peer);
    if (!rows.length) return 0;
    const ids = new Set(rows.map((m) => m.id));
    for (const m of rows) await this.removeLocal(m);
    this.messages = this.messages.filter((x) => !(x.peer === peer && ids.has(x.id)));
    await this.unpinGone(peer, ids);
    await this.refreshLast(peer);
    return rows.length;
  }

  /** Removes one message's files, row and queued send, leaving the UI list alone. */
  private async removeLocal(m: Message): Promise<void> {
    // Its file is going up right now: that stops (the queued send below never goes).
    this.stopUpload(m.peer, m.id);
    if (m.media) {
      await deleteMedia(m.media.id);
      if (!m.out && !m.media.have) this.fileDone(m);
      this.dropUrl(m.media.id);
    }
    await deleteMessage(m.peer, m.id);
    if (isGroupId(m.peer)) await this.dropGroupJobs(m.peer, m.id);
    else await this.dropFromOutbox(messageKey(m.peer, m.id));
    // (A long note whose text never got here keeps its file on the server: an undo fetches it after all.)
    if (this.isNotes(m.peer)) {
      this.notesGone([m.id]);
      // Text typed on its page and never saved goes with it.
      void kvDel(noteDraftKey(m.id)).catch(() => {});
    }
    // Gone for good: a reminder for it goes too. (A note in the trash keeps its reminder.)
    this.dropReminders(m.peer, [m.id]);
  }

  /** Drops every member's waiting copy of one group message. */
  private async dropGroupJobs(gid: string, id: string): Promise<void> {
    const prefix = groupKeyPrefix(gid, id);
    await this.mutateOutbox((k) => k.filter((x) => !x.startsWith(prefix)));
  }

  async deleteForEveryone(m: Message): Promise<void> {
    if (!this.canDeleteForAll(m)) throw new Error('Messages can only be deleted for everyone within 2 days.');
    // The row as it was when it was wiped (see `wipeMessage`): a copy that was leaving at that moment is known.
    const was = await this.wipeMessage((await getMessage(m.peer, m.id)) ?? m);
    await this.refreshLast(m.peer);
    if (isGroupId(m.peer)) {
      // Copies that didn't go out yet never will; whoever has it, or may have it (a request
      // with their copy was started), is asked to remove it. The request goes behind the copy.
      await this.dropGroupJobs(m.peer, m.id);
      for (const p of mayHaveCopy(was.mem)) await this.queueControl(p, { t: 'delete', id: m.id, g: m.peer }, false);
      await this.syncOut({ t: 'sync', op: 'delete', peer: m.peer, id: m.id }, false);
      return this.flushOutbox();
    }
    // Not sent yet: it never will be. If a request with it was started all the same, the other side is asked to remove it too.
    if (was.status === 'sending' || was.status === 'failed') await this.dropFromOutbox(messageKey(m.peer, m.id));
    if (!this.isNotes(m.peer) && mayHaveLeft(was)) await this.queueControl(m.peer, { t: 'delete', id: m.id }, false);
    await this.syncOut({ t: 'sync', op: 'delete', peer: m.peer, id: m.id }, false);
    await this.flushOutbox();
  }

  // ---------- Remind me and Send later (lib/held.ts, shared/src/sched.ts) ----------
  // Both are an envelope sealed here, now, that my own inbox holds until its
  // time: to my own key (a reminder: it arrives in my notes as an unread
  // message) or to a contact (a scheduled message: my inbox hands it over).
  // The inbox has to take it, so setting, changing and removing need a
  // connection. What this device knows of them is in two kv lists; my other
  // devices get each change as a sync item.

  /** My reminders that are set, soonest first. */
  reminders = $state.raw<Reminder[]>([]);
  /** The messages I scheduled that still wait, soonest first. */
  scheduled = $state.raw<LaterItem[]>([]);
  private remBy = $derived(new Map(this.reminders.map((r) => [remKey(r.peer, r.id), r] as const)));
  private heldTimer: ReturnType<typeof setTimeout> | null = null;
  private heldRun: Promise<void> | null = null;
  /** When the inbox was last asked what it holds (this device's clock). */
  private heldAskedAt = 0;

  /** The reminder set for this message, if there is one. */
  reminderOf(peer: string, id: string): Reminder | undefined {
    return this.remBy.get(remKey(peer, id));
  }

  /** The messages scheduled in this chat, soonest first. */
  scheduledFor(pub: string): LaterItem[] {
    return this.scheduled.filter((x) => x.peer === pub);
  }

  /** The two lists, from storage to the screen. */
  private async loadHeld(): Promise<void> {
    this.reminders = activeReminders(cleanReminders(await kvGet<unknown>(REMINDERS_KEY)));
    this.scheduled = activeLater(cleanLater(await kvGet<unknown>(LATER_KEY)));
    this.armHeld();
  }

  /**
   * When the next scheduled message is due, a look at what became of it (if
   * nothing said so by then). One that is past its time and still held is
   * being tried again by my inbox, which says so when it went: only a slow
   * look for that.
   */
  private armHeld(): void {
    if (this.heldTimer) clearTimeout(this.heldTimer);
    this.heldTimer = null;
    if (!this.scheduled.length) return;
    const now = clockNow();
    const ahead = this.scheduled.find((x) => x.at + 8_000 > now);
    const overdue = this.scheduled[0].at + 8_000 <= now;
    const wait = Math.min(ahead ? ahead.at + 8_000 - now : Infinity, overdue ? HELD_LOOK_AGAIN_MS : Infinity);
    this.heldTimer = setTimeout(() => void this.checkHeld().catch(() => {}), Math.min(2 ** 31 - 1, wait));
  }

  /** The quote a reminder for this message carries: of the message as it is on this device, else the one kept with the reminder. */
  async quoteFor(peer: string, id: string): Promise<Quote | undefined> {
    const m = await getMessage(peer, id).catch(() => undefined);
    return m ? this.quoteOf(m) : this.reminderOf(peer, id)?.q;
  }

  /** May a reminder be set for this message? Not a deleted one, a view-once one, a line about the chat or a note in the trash. */
  canRemind(m: Message): boolean {
    return !m.deleted && !m.once && !m.sys && !m.trash && !m.imported;
  }

  /** A change of one reminder, on this device: kept, shown, and told to my other devices. */
  private async putRemind(p: Reminder): Promise<void> {
    await kvUpdate<Reminders>(REMINDERS_KEY, (v) => {
      const all = cleanReminders(v);
      return applyRemind(all, p, p.set) ?? all;
    });
    await this.loadHeld();
    await this.syncOut({ t: 'sync', op: 'remind', peer: p.peer, id: p.id, rid: p.rid, at: p.at, set: p.set });
  }

  /**
   * Sets (or changes) the reminder for a message: `minute` is the time I
   * picked; a few random seconds are added, so the push does not leave on the
   * full minute. `q`: the quote of the message, which the held envelope
   * carries, so a device without the original still shows what it is about.
   * A changed time is a new held envelope; the one before is taken back.
   * Returns the time it is set for. Throws with a line for the person.
   */
  async setReminder(target: { peer: string; id: string }, q: Quote, minute: number): Promise<number> {
    const now = clockNow();
    const at = withSeconds(minute, now + LATER_SELF_MAX_MS);
    if (!remindOk(at, now)) throw new Error(at > now + LATER_MIN_AHEAD_MS ? REMIND_TOO_FAR : 'That time has passed.');
    if (this.status !== 'online') throw new Error(NEEDS_CONNECTION);
    const old = cleanReminders(await kvGet<unknown>(REMINDERS_KEY))[remKey(target.peer, target.id)];
    const rid = toB64url(randomBytes(16));
    const payload = reminderPayload(target.peer, target.id, { ...q, id: target.id });
    await this.inbox.holdForMe(rid, at, payload);
    // (404 for the old one: it arrived meanwhile. It stays as the reminder it is, and the new one comes too.)
    if (old?.at) void this.inbox.laterDel(this.me.pub, old.rid);
    await this.putRemind({ peer: target.peer, id: target.id, rid, at, set: Math.max(now, (old?.set ?? 0) + 1), q: payload.q });
    return at;
  }

  /**
   * Removes the reminder for a message. If the inbox no longer holds it, it
   * went a moment ago: the reminder message it left is deleted again, on all
   * my devices. `quiet`: the original is gone (deleted, expired); nothing is
   * said, and a reminder that already went is left alone.
   */
  async removeReminder(peer: string, id: string, quiet = false): Promise<void> {
    const cur = this.reminderOf(peer, id);
    if (!cur) return;
    const s = this.status === 'online' ? await this.inbox.laterDel(this.me.pub, cur.rid) : 0;
    if (s !== 200 && s !== 404) {
      if (quiet) return;
      throw new Error(s === 429 ? 'Too fast. Try again in a moment.' : NEEDS_CONNECTION);
    }
    await this.putRemind({ peer, id, rid: cur.rid, at: 0, set: Math.max(clockNow(), cur.set + 1) });
    if (s === 404 && !quiet) await this.unremind(cur.rid);
  }

  /** A reminder that was delivered while I removed it: its message goes again, here and on my other devices. */
  private async unremind(rid: string): Promise<void> {
    const me = this.me.pub;
    // One still on its way to this device is dropped when it comes (it counts as seen).
    await markSeen(me, rid).catch(() => {});
    const row = await getMessage(me, rid);
    if (row?.rmd) {
      await deleteMessage(me, rid);
      if (this.active === me) this.messages = this.messages.filter((x) => x.id !== rid);
      const c = await getContact(me);
      if (row.status === 'received' && c?.unread) await this.save({ ...c, unread: c.unread - 1 });
      await this.refreshLast(me);
    }
    await this.syncOut({ t: 'sync', op: 'delete', peer: me, id: rid });
  }

  /**
   * A message was deleted by whoever sent it: the reminders of it that
   * arrived already (rows of my notes) stay, quoting the deleted message
   * without its words.
   */
  private async unquoteReminders(peer: string, id: string): Promise<void> {
    const orig = await getMessage(peer, id);
    if (!orig?.deleted) return;
    const me = this.me.pub;
    const q = quoteOfRow(orig, me);
    const rids: string[] = [];
    await scanMessages(me, (m) => {
      if (m.rmd?.peer === peer && m.rmd.id === id) rids.push(m.id);
    });
    for (const rid of rids) {
      const now = await updateMessage(me, rid, (row) => (row?.rmd ? { ...row, reply: q } : undefined));
      if (now?.rmd) {
        this.mirror(now);
        this.noteUp(now);
      }
    }
    if (rids.length) await this.refreshLast(me);
  }

  /** Messages of this chat are gone for good (`ids`; none: all of them): the reminders set for them go too. Not waited for. */
  private dropReminders(peer: string, ids?: Iterable<string>): void {
    const set = ids ? new Set(ids) : null;
    for (const r of this.reminders) {
      if (r.peer === peer && (!set || set.has(r.id))) this.later(() => this.removeReminder(r.peer, r.id, true).catch(() => {}));
    }
  }

  /**
   * After a chain reset (no device had the old chain any more): the reminders
   * my inbox holds are sealed to keys nobody has. Each is put again, sealed
   * to the new chain, and the old one taken back.
   */
  private async reputReminders(): Promise<void> {
    const now = clockNow();
    for (const r of this.reminders) {
      if (r.at <= now + 2 * LATER_MIN_AHEAD_MS) continue;
      const row = r.q ? undefined : await getMessage(r.peer, r.id);
      const q = r.q ?? (row ? this.quoteOf(row) : undefined);
      if (!q) continue;
      try {
        const rid = toB64url(randomBytes(16));
        const payload = reminderPayload(r.peer, r.id, q);
        await this.inbox.holdForMe(rid, r.at, payload);
        void this.inbox.laterDel(this.me.pub, r.rid);
        await this.putRemind({ peer: r.peer, id: r.id, rid, at: r.at, set: Math.max(now, r.set + 1), q: payload.q });
      } catch {
        // Not taken (no connection): the old one stays held, unreadable, and still shows in the list.
      }
    }
    diag('keys: reminders put again after a new chain');
  }

  /** What the "Reminders" list shows of each reminder: its first line and, if it is not a note, the chat's name. */
  async reminderLines(): Promise<{ r: Reminder; line: string; chat: string }[]> {
    const out: { r: Reminder; line: string; chat: string }[] = [];
    for (const r of this.reminders) {
      const row = await getMessage(r.peer, r.id).catch(() => undefined);
      const q = row ? this.quoteOf(row) : r.q;
      const c = this.isNotes(r.peer) ? undefined : this.contacts.find((x) => x.pub === r.peer);
      out.push({ r, line: (q ? (q.exp ? 'Disappearing message' : q.snippet) : '') || 'Message', chat: c ? displayName(c) : '' });
    }
    return out;
  }

  /** May a message be scheduled in this chat? 1:1 chats with an accepted contact; not my notes, not a group. */
  canSchedule(c: Contact | undefined): boolean {
    return !!c && !c.group && c.status === 'accepted' && !this.isNotes(c.pub) && this.status !== 'removed';
  }

  /** A change of one scheduled message, on this device: kept, shown, and told to my other devices. */
  private async putLater(p: LaterItem): Promise<void> {
    await kvUpdate<LaterItems>(LATER_KEY, (v) => {
      const all = cleanLater(v);
      return applyLater(all, p, p.set) ?? all;
    });
    await this.loadHeld();
    await this.syncOut({ t: 'sync', op: 'later', peer: p.peer, id: p.id, at: p.at, set: p.set, ...(p.msg && p.at ? { msg: p.msg } : {}) });
  }

  /** Seals a scheduled message for `at` and hands it to my inbox (a second time with the same id replaces the first). */
  private async holdLater(pub: string, id: string, at: number, msg: LaterMsg): Promise<void> {
    const now = clockNow();
    if (!laterOk(at, now)) throw new Error(at > now + LATER_MIN_AHEAD_MS ? LATER_TOO_FAR : 'That time has passed.');
    if (this.status !== 'online') throw new Error(NEEDS_CONNECTION);
    const old = cleanLater(await kvGet<unknown>(LATER_KEY))[id];
    await this.inbox.sendLater(pub, id, at, { t: 'text', text: msg.text, name: this.me.name, ...(msg.reply ? { reply: msg.reply } : {}), ...(msg.ttl ? { ttl: msg.ttl } : {}) });
    await this.putLater({ peer: pub, id, at, set: Math.max(now, (old?.set ?? 0) + 1), msg });
  }

  /**
   * Send later: the text is sealed and signed now, with the time I picked as
   * its own time (a disappearing timer counts from then), and my inbox hands
   * it over at that time. 1:1 chats, text only. Returns the time it is set for.
   */
  async sendLater(pub: string, text: string, minute: number, reply?: Quote): Promise<number> {
    const t = cleanLinks(text.trim());
    if (!t) throw new Error('Message is empty.');
    if (utf8(t).length > MAX_TEXT_BYTES) throw new Error('Message is over 10 KB.');
    if (this.isNotes(pub) || isGroupId(pub)) throw new Error('A message can be scheduled in a chat with one person.');
    const c = await this.ready(pub);
    const at = withSeconds(minute, clockNow() + LATER_PEER_MAX_MS);
    await this.holdLater(pub, toB64url(randomBytes(16)), at, { text: t, ...(reply ? { reply } : {}), ...(isTtl(c.ttl) ? { ttl: c.ttl } : {}) });
    return at;
  }

  /** New text for a scheduled message (sealed again, the same time), or a new time (`minute`). */
  async changeLater(id: string, to: { text?: string; minute?: number }): Promise<number> {
    const it = this.scheduled.find((x) => x.id === id);
    if (!it?.msg) throw new Error('Already sent.');
    const text = to.text === undefined ? it.msg.text : cleanLinks(to.text.trim());
    if (!text) throw new Error('Message is empty.');
    if (utf8(text).length > MAX_TEXT_BYTES) throw new Error('Message is over 10 KB.');
    const at = to.minute === undefined ? it.at : withSeconds(to.minute, clockNow() + LATER_PEER_MAX_MS);
    // (Sealed again: the chat's disappearing timer as it is now.)
    const c = await getContact(it.peer);
    const { ttl: _t, ...rest } = it.msg;
    await this.holdLater(it.peer, id, at, { ...rest, text, ...(isTtl(c?.ttl) ? { ttl: c!.ttl } : {}) });
    return at;
  }

  /**
   * Takes a scheduled message back from my inbox. 'removed': it is gone.
   * 'sent': too late, it left already (it is in the chat now). Throws when
   * the inbox could not be asked.
   */
  private async takeBack(it: LaterItem): Promise<'removed' | 'sent'> {
    if (this.status !== 'online') throw new Error(NEEDS_CONNECTION);
    const s = await this.inbox.laterDel(it.peer, it.id);
    if (s === 200) {
      await this.putLater({ peer: it.peer, id: it.id, at: 0, set: Math.max(clockNow(), it.set + 1) });
      return 'removed';
    }
    if (s === 0 || s === 429) throw new Error(s ? 'Too fast. Try again in a moment.' : NEEDS_CONNECTION);
    // 404: not held any more, so it was handed over. Anything else: the status it failed with.
    await this.laterDone({ id: it.id, to: it.peer, s: s === 404 ? 202 : s });
    return 'sent';
  }

  /** Deletes a scheduled message. False: it was sent already. */
  async cancelLater(id: string): Promise<boolean> {
    const it = this.scheduled.find((x) => x.id === id);
    return !it || (await this.takeBack(it)) === 'removed';
  }

  /** Sends a scheduled message now, as an ordinary message. */
  async sendLaterNow(id: string): Promise<void> {
    const it = this.scheduled.find((x) => x.id === id);
    if (!it?.msg || (await this.takeBack(it)) !== 'removed') return;
    await this.send(it.peer, it.msg.text, it.msg.reply);
  }

  /** The chat with this contact is gone, or they are blocked: what was scheduled for them is taken back. Not waited for. */
  private dropScheduled(pub: string): void {
    for (const it of this.scheduledFor(pub)) {
      this.later(async () => {
        if (this.status === 'online' && (await this.inbox.laterDel(it.peer, it.id)) === 200) await this.putLater({ peer: it.peer, id: it.id, at: 0, set: Math.max(clockNow(), it.set + 1) });
      });
    }
  }

  /**
   * What became of a scheduled message: my inbox handed it over (`s` 202) or
   * it failed for good. It becomes a row of its chat on this device: sent,
   * with its own time, or "Not sent" with the usual retry. Each device of
   * mine does this for itself (live, or from the inbox's list when it comes
   * back), so nothing is synced.
   */
  private async laterDone(o: { id: string; to: string; s: number }): Promise<void> {
    const it = cleanLater(await kvGet<unknown>(LATER_KEY))[o.id];
    if (!it?.msg || !it.at || it.peer !== o.to) return;
    const ok = o.s === 202;
    // I saw the failure: the inbox lets its record go.
    if (!ok) this.inbox.laterAck(o.to, o.id);
    const now = clockNow();
    const ts = Math.min(it.at, now);
    const exp = expiryOf(it.at, it.msg.ttl, now);
    if (!(await getMessage(it.peer, it.id)) && (exp === undefined || exp > now)) {
      const msg: Message = {
        peer: it.peer, id: it.id, out: true, kind: 'text', text: it.msg.text, ts, status: ok ? 'sent' : 'failed',
        ...(it.msg.reply ? { reply: it.msg.reply } : {}),
        ...(exp !== undefined ? { ttl: it.msg.ttl, exp } : {}),
      };
      await this.store(msg);
      const c = await getContact(it.peer);
      if (c) {
        // (A profile photo that waited only for their keys goes behind this message.)
        const goes = ok && !!c.avWait && !!c.avKeys;
        const { avWait: _aw, avKeys: _ak, ...row } = c;
        await this.save({ ...(goes ? row : c), lastTs: Math.max(c.lastTs, ts), ...lastLine(c, msg), lastOut: true });
        if (goes) this.later(() => this.shareAvatar());
      }
      if (!ok) {
        this.errorPeer = it.peer;
        this.error = 'A scheduled message was not sent. Tap it to try again.';
      }
    }
    // Off the list (a mark stays, so a late copy of an older change can't bring it back).
    await kvUpdate<LaterItems>(LATER_KEY, (v) => {
      const all = cleanLater(v);
      const cur = all[o.id];
      return cur ? { ...all, [o.id]: { peer: cur.peer, id: cur.id, at: 0, set: cur.set } } : all;
    });
    await this.loadHeld();
  }

  /**
   * Brings the two lists in line with what my inbox really holds. Asked only
   * when there is a reason: right after a device link or a restore, when a
   * scheduled message is past its time and nothing said what became of it
   * (this device was away), or a reminder is long past its time. One frame.
   */
  private checkHeld(): Promise<void> {
    this.heldRun ??= this.checkHeldNow().finally(() => {
      this.heldRun = null;
      this.armHeld();
    });
    return this.heldRun;
  }

  private async checkHeldNow(): Promise<void> {
    if (this.status !== 'online') return;
    const now = clockNow();
    // As they are now: what is set after the inbox was asked is not in its answer.
    const rems = this.reminders;
    const items = this.scheduled;
    const asked = (await kvGet<boolean>(HELD_CHECK_KEY)) === true;
    if (!asked && !items.some((x) => x.at <= now - 3_000) && !rems.some((r) => r.at <= now - 2 * 60_000)) return;
    // Not again and again (a connection that comes and goes): the list is read from the inbox's table each time.
    if (Date.now() - this.heldAskedAt < HELD_ASK_GAP_MS) return;
    this.heldAskedAt = Date.now();
    const list = await this.inbox.laterList();
    if (!list) return;
    const held = new Map(list.map((e) => [`${e.to} ${e.id}`, e] as const));
    for (const it of items) {
      const e = held.get(`${it.peer} ${it.id}`);
      if (e?.s) await this.laterDone({ id: it.id, to: it.peer, s: e.s });
      // Not held and due: it was handed over while this device was away.
      else if (!e && it.at <= now) await this.laterDone({ id: it.id, to: it.peer, s: 202 });
      else if (!e) {
        // Not held and not due: taken back where this device did not hear of it (a backup from before). Dropped here.
        await kvUpdate<LaterItems>(LATER_KEY, (v) => {
          const all = cleanLater(v);
          return all[it.id]?.at ? { ...all, [it.id]: { peer: it.peer, id: it.id, at: 0, set: all[it.id].set } } : all;
        });
      }
    }
    const gone = rems.filter((r) => !held.has(`${this.me.pub} ${r.rid}`));
    if (gone.length) {
      // No longer held: it arrived, or was removed. The bell goes.
      await kvUpdate<Reminders>(REMINDERS_KEY, (v) => {
        const all = { ...cleanReminders(v) };
        for (const r of gone) {
          const key = remKey(r.peer, r.id);
          if (all[key]?.rid === r.rid && all[key].at) all[key] = { peer: r.peer, id: r.id, rid: r.rid, at: 0, set: all[key].set };
        }
        return all;
      });
    }
    if (asked) await kvDel(HELD_CHECK_KEY);
    await this.loadHeld();
  }

  // ---------- Sending (outbox) ----------
  // Every outgoing message goes into a persistent outbox first. The outbox is
  // flushed in order whenever we are (or come back) online, so messages
  // written offline or before a crash go out later on their own. Entries:
  //   "<peer> <id>"              a message (text or media)
  //   "ctrl <peer> <id>"         an edit/delete, payload in kv "ctrl:<id>"
  //   "rcpt <peer> <kind> <ids>" a read/delivered receipt (comma-separated ids)

  private async outbox(): Promise<string[]> {
    return (await kvGet<string[]>('outbox')) ?? [];
  }


  /** Serialized read-modify-write of the outbox list. */
  /** Atomic read-modify-write of the outbox: one IndexedDB transaction, safe across tabs. */
  private async mutateOutbox(fn: (keys: string[]) => string[]): Promise<void> {
    // Deduped: after a lost database connection the update may run twice (see kvUpdate).
    const next = await kvUpdate<string[]>('outbox', (k) => [...new Set(fn(k ?? []))]);
    this.noteQueued(next);
  }

  /** The waiting-to-send counts, from the outbox as it is now: all, and per chat. */
  private noteQueued(keys: string[]): void {
    this.queued = countQueued(keys);
    this.queuedBy = countQueuedBy(keys);
  }

  /** `after`: an outbox key to queue it right behind (if that key is still waiting), instead of at the end. */
  private async queueControl(peer: string, payload: Payload, flush = true, after?: string): Promise<void> {
    const id = toB64url(randomBytes(16));
    // A reaction replaces one for the same message that is still waiting here
    // (tapping through the row offline, or on and off again): one message goes
    // out, with the last choice. Same for the sync copy to my own inbox, and
    // for my profile photo: only the newest waits for an inbox.
    // Stars: the list that waits is taken into the new one (outbox.ts `mergeQueued`).
    const stale: { key: string; id: string }[] = [];
    if (mayReplaceQueued(payload)) {
      for (const key of await this.outbox()) {
        const e = parseOutboxKey(key);
        if (e?.type !== 'ctrl' || e.peer !== peer) continue;
        const old = await kvGet<{ payload: Payload }>(`ctrl:${e.id}`);
        const merged = mergeQueued(payload, old?.payload);
        if (merged) payload = merged;
        if (merged || replacesQueued(payload, old?.payload)) stale.push({ key, id: e.id });
      }
    }
    // Plain copy: payload parts may come from Svelte state (proxies cannot be cloned into IndexedDB).
    await kvSet(`ctrl:${id}`, { payload: JSON.parse(JSON.stringify(payload)) as Payload, ts: clockNow() });
    const drop = new Set(stale.map((x) => x.key));
    // Receipts waiting for this person ride along (a reaction, an edit, a group change: one request for both).
    if (peer !== this.me.pub) await this.queueReceipts(peer);
    await this.mutateOutbox((k) => {
      const keys = drop.size ? k.filter((x) => !drop.has(x)) : [...k];
      const at = after ? keys.indexOf(after) : -1;
      keys.splice(at < 0 ? keys.length : at + 1, 0, ctrlKey(peer, id));
      return keys;
    });
    // (One already on its way in a running flush still arrives, before this one.)
    for (const x of stale) await kvDel(`ctrl:${x.id}`);
    if (!flush) return;
    // For my own inbox: queued is enough, its lane is started and nobody waits for the server's answer.
    if (peer === this.me.pub) this.kickOwn();
    else await this.flushOutbox();
  }

  /** My other devices need the file too: upload a copy to my own inbox. */
  private async uploadSelfCopy(p: Payload): Promise<void> {
    // A long note (new, or edited): its text goes up as an encrypted file. The bytes waited
    // in the file store for this; once they are up they go (the row holds the text).
    const note = p.t === 'sync' ? (p.op === 'msg' ? p.msg.note : p.op === 'edit' ? p.note : undefined) : undefined;
    if (note) {
      const data = await getMedia(note.id);
      // (Not there: uploaded by an earlier try of this send.)
      if (!data || this.inbox.ended) return;
      await upload(this.me, this.me.pub, note, encryptChunks(note, new Uint8Array(await data.arrayBuffer())));
      this.inbox.sendFrame({ t: 'blobdone', id: note.id, by: this.me.pub });
      await deleteMedia(note.id);
      return;
    }
    if (p.t !== 'sync' || p.op !== 'msg' || !p.msg.media) return;
    const ref = p.msg.media.blob;
    // Group media is in my own inbox already (uploaded once for everyone, this device counted as done).
    if (ref.at === this.me.pub) return;
    const data = await getMedia(ref.id);
    if (!data || this.inbox.ended) return;
    await upload(this.me, this.me.pub, ref, encryptChunks(ref, new Uint8Array(await data.arrayBuffer())));
    // This device already has the file: count it as done, or the copy would wait
    // 30 days for an ack this device never sends (it doesn't receive its own sync).
    this.inbox.sendFrame({ t: 'blobdone', id: ref.id, by: this.me.pub });
  }

  /** Makes sure the contact is accepted (replying accepts a request). */
  private async ready(pub: string): Promise<Contact> {
    if (isGroupId(pub)) {
      const g = await getContact(pub);
      if (!g?.group) throw new Error('This group is no longer on this device.');
      if (g.group.out) throw new Error(g.group.out === 'left' ? 'You left this group.' : g.group.out === 'removed' ? 'You were removed from this group.' : 'Join this group first.');
      return g;
    }
    let c = await getContact(pub);
    if (c?.status === 'blocked') throw new Error('Unblock this contact to send messages.');
    if (!c || c.status !== 'accepted') {
      // A request from someone on another server keeps that server: without it, add() would take
      // them for someone of mine and refuse ("You have this contact on …").
      await this.add(pub, c?.name ?? '', c?.home ?? '', c?.hk ?? '');
      c = await getContact(pub);
    }
    return c!;
  }

  /** `flush`: send it right away (false: the caller queues more and flushes once, e.g. the photos of an album). */
  private async enqueue(c: Contact, msg: Message, flush = true): Promise<void> {
    // Sent while looking at an older window of this chat: back to the newest page, where it shows.
    if (this.hasNewer && this.active === msg.peer) await this.loadLatest();
    const notes = this.isNotes(msg.peer);
    /** My profile photo went out behind this message: the `at` of that photo. */
    let avSent: number | undefined;
    // A note is done at once: nothing is sent, my other devices get the sync copy.
    if (notes) msg = { ...msg, status: 'sent', ...(msg.media ? { media: { ...msg.media, uploaded: true } } : {}) };
    if (c.group) {
      // A group message: one copy per member, each its own job in the outbox
      // (sealed for that member, retried by itself). Nobody else in the group: done at once.
      const to = otherMembers(c.group, this.me.pub);
      const mem: Record<string, MemberState> = Object.fromEntries(to.map((p) => [p, { st: 'sending' as const }]));
      msg = { ...msg, mem, status: groupStatus(mem), ...(msg.media && !to.length ? { media: { ...msg.media, uploaded: true } } : {}) };
      await this.store(msg);
      for (const p of to) await this.queueReceipts(p); // ride along with this message
      await this.mutateOutbox((k) => [...k, ...to.map((p) => groupKey(msg.peer, msg.id, p))]);
    } else {
      await this.store(msg);
      if (!notes) {
        await this.queueReceipts(msg.peer); // ride along with this message
        await this.mutateOutbox((k) => [...k, messageKey(msg.peer, msg.id)]);
        // The default timer of a new chat, once more: an app that didn't know me when I set it knows me by this message.
        if (c.ttlTell && c.ttlAt) await this.queueControl(msg.peer, { t: 'timer', ttl: c.ttl ?? 0, at: c.ttlAt }, false);
        // My profile photo, if it waited only for their keys (`avKeys`). One that waits for them to
        // accept me (`avWait` alone) stays waiting: their app takes a photo only from an accepted contact.
        if (c.avWait && c.avKeys) avSent = await this.queueAvatar(msg.peer);
      }
    }
    // A group message: the copy for my other devices leaves right behind the
    // first member's copy, not behind the last one. A member's receipt for a
    // message another device of mine doesn't hold yet is dropped there, and
    // with nine copies ahead of it (each can wait 1.5 s for a sleeping phone)
    // the first receipts were on their way before the copy was.
    const behind = c.group ? Object.keys(msg.mem ?? {})[0] : undefined;
    const syncAfter = behind ? groupKey(msg.peer, msg.id, behind) : undefined;
    if (this.multi && msg.once) {
      // View once: my other devices learn that I sent one and what kind, never its content.
      // (Its file, if it lies in my own inbox for a group, they count as done without fetching it.)
      await this.queueControl(
        this.me.pub,
        {
          t: 'sync', op: 'msg', peer: msg.peer,
          msg: {
            id: msg.id, ts: msg.ts, kind: msg.kind ?? 'text', text: '', once: msg.once.k,
            ...(msg.ttl ? { ttl: msg.ttl } : {}),
            ...(msg.reply ? { reply: msg.reply } : {}),
            ...(msg.mentions?.length ? { mentions: msg.mentions } : {}),
            ...(msg.media?.at === this.me.pub ? { blob: msg.media.id } : {}),
          },
        },
        false,
        syncAfter,
      );
    } else if (this.multi) {
      const md = msg.media;
      // A long note travels as a file; the copy itself carries its title and tags.
      const copy = notes && !md && !msg.card && !msg.loc ? await this.noteCopy(msg.text) : { text: msg.text };
      await this.queueControl(
        this.me.pub,
        {
          t: 'sync', op: 'msg', peer: msg.peer,
          msg: {
            id: msg.id, ts: msg.ts, kind: msg.kind ?? 'text', text: copy.text,
            ...(copy.note ? { note: copy.note } : {}),
            ...(msg.ttl ? { ttl: msg.ttl } : {}),
            ...(msg.fwd ? { fwd: true as const } : {}),
            ...(msg.reply ? { reply: msg.reply } : {}),
            ...(msg.mentions?.length ? { mentions: msg.mentions } : {}),
            ...(msg.al && md ? { al: msg.al } : {}),
            ...(msg.card ? { card: msg.card } : {}),
            ...(msg.loc ? { loc: msg.loc } : {}),
            ...(md
              ? {
                  media: {
                    kind: md.kind, mime: md.mime, blob: this.syncBlob(md),
                    ...(md.w ? { w: md.w } : {}), ...(md.h ? { h: md.h } : {}), ...(md.dur ? { dur: md.dur } : {}), ...(md.wave ? { wave: md.wave } : {}),
                    ...(md.thumb ? { thumb: md.thumb } : {}), ...(md.fname ? { fname: md.fname } : {}),
                  },
                }
              : {}),
          },
        },
        false,
        syncAfter,
      );
    }
    // Re-read: the row on hand may be older than a group change that came in meanwhile.
    const { ttlTell: _tt, ...kept } = (c.group ? await getContact(c.pub) : null) ?? c;
    const { avWait: _aw, avKeys: _ak, ...sentRow } = kept;
    const row = avSent !== undefined ? sentRow : kept;
    await this.save({ ...row, ...(avSent !== undefined ? { avSent } : {}), lastTs: msg.ts, ...lastLine(row, msg), lastOut: true });
    // I am writing to them now: if they had no keys when last asked, their inbox is asked again at once.
    for (const p of c.group ? otherMembers(c.group, this.me.pub) : notes ? [] : [msg.peer]) this.inbox.askAgain('sending', p);
    // And if the app had stopped asking a server that kept refusing it: sending is a reason to try once.
    if (this.refused || this.held) {
      resumeSigned('sending');
      this.inbox.poke();
    }
    if (flush) await this.flushOutbox();
    // View once with nobody to send it to (a group of one): nothing will ever leave, so it goes now.
    if (msg.once) await this.onceLeft(msg.peer, msg.id);
  }

  /** New member: tell my inviter who I am (their app adds me back, see `hello` in batch.ts). */
  async sendHello(pub: string, proof: string): Promise<void> {
    await this.queueControl(pub, { t: 'hello', name: this.me.name, inv: proof });
  }

  /** The chat's disappearing-messages timer, as a new message carries it: `ttl`, and when it goes on this device. */
  private timerOf(c: Contact, ts: number): { ttl?: number; exp?: number } {
    const exp = this.isNotes(c.pub) ? undefined : expiryOf(ts, c.ttl, ts);
    return exp !== undefined ? { ttl: c.ttl, exp } : {};
  }

  /** View once: in a chat with someone else (1:1 or a group), never a forward. */
  private onceOk(pub: string, fwd: boolean): void {
    if (this.isNotes(pub)) throw new Error('View once is for messages to someone else.');
    if (fwd) throw new Error("A forward can't be view once.");
  }

  /**
   * `mentions` (group chats): the members the text names with @; only members of the group are kept.
   * `once`: view once (the other app shows it one time and deletes it; so does this one, once it has left).
   */
  async send(pub: string, text: string, reply?: Quote, fwd = false, mentions?: string[], once = false): Promise<void> {
    text = cleanLinks(text); // no trackers or AMP wrappers in links (see text.ts)
    // In my notes a text may be long (up to 1 MB): nothing is sent, and my other devices get it as a file (see `noteCopy`).
    const size = utf8(text).length;
    if (this.isNotes(pub) && !once ? size > MAX_NOTE_BYTES : size > MAX_TEXT_BYTES) throw new Error(this.isNotes(pub) ? 'Note is over 1 MB.' : 'Message is over 10 KB.');
    if (once) this.onceOk(pub, fwd);
    const c = await this.ready(pub);
    const named = c.group ? validMentions(mentions, c.group.members) : [];
    const ts = clockNow();
    await this.enqueue(c, {
      peer: pub, id: toB64url(randomBytes(16)), out: true, kind: 'text', text, ts, status: 'sending',
      ...this.timerOf(c, ts),
      ...(reply ? { reply } : {}),
      ...(fwd ? { fwd: true } : {}),
      ...(named.length ? { mentions: named } : {}),
      ...(once ? { once: { st: 'out' as const, k: 'text' as const } } : {}),
    });
  }

  /**
   * `al`: the photo is part of an album (the id its photos share; photos only, never view once).
   * `flush` false: only queued; the caller flushes once everything is (see `sendAlbum`).
   */
  async sendMedia(
    pub: string, a: Attachment, caption: string, reply?: Quote, fwd = false, mentions?: string[], once = false, al?: string, flush = true,
    share?: { ref: BlobRef; readers: string[] },
  ): Promise<void> {
    caption = cleanLinks(caption);
    if (al && (a.kind !== 'image' || once)) al = undefined;
    if (once) {
      this.onceOk(pub, fwd);
      // No preview picture is made of a view-once photo: not sent, not kept.
      const { thumb: _t, ...rest } = a;
      a = rest;
    }
    // Checked here: an over-long caption would be refused by the other app after "sent".
    const long = longCaption(caption);
    if (long) throw new Error(long);
    // Any other file: only a cleaned name and the bytes, typed so that no browser shows or runs it.
    if (a.kind === 'file') a = { kind: 'file', data: new Blob([a.data], { type: FILE_MIME }), mime: FILE_MIME, fname: cleanFileName(a.fname ?? '') };
    const c = await this.ready(pub);
    // `share` (a forward to several chats): this chat's message points at an upload it shares with the
    // others. The row keeps an id of its own for the copy on this device; `src` is the upload's.
    const ref: BlobRef = share && !once ? { ...share.ref, id: toB64url(randomBytes(16)), src: share.ref.id } : newBlobRef(a.data.size);
    await putMedia(ref.id, a.data);
    // In a group the file is uploaded once, to my own inbox, and every member reads it there.
    const shared = !!ref.src || (!!c.group && otherMembers(c.group, this.me.pub).length > 0);
    const named = c.group ? validMentions(mentions, c.group.members) : [];
    const media: MediaMeta = {
      ...ref, kind: a.kind, mime: a.mime, have: true, uploaded: false,
      ...(shared ? { at: this.me.pub } : {}),
      ...(ref.src && share ? { rd: share.readers } : {}),
      ...(a.w ? { w: a.w } : {}), ...(a.h ? { h: a.h } : {}), ...(a.dur ? { dur: a.dur } : {}),
      ...(a.wave && a.kind === 'audio' && !a.fname ? { wave: a.wave } : {}),
      ...(a.thumb ? { thumb: a.thumb } : {}), ...(a.fname ? { fname: a.fname } : {}),
    };
    const ts = clockNow();
    await this.enqueue(c, {
      peer: pub, id: toB64url(randomBytes(16)), out: true, kind: a.kind, text: caption.trim(), media,
      ts, status: 'sending', ...this.timerOf(c, ts), ...(reply ? { reply } : {}), ...(fwd ? { fwd: true } : {}),
      ...(named.length ? { mentions: named } : {}),
      ...(once ? { once: { st: 'out' as const, k: onceKindOf(a.kind, a.fname) } } : {}),
      ...(al ? { al } : {}),
    }, flush);
  }

  /**
   * Sends photos picked together (2 to MAX_ALBUM) as an album: each is its
   * own message with its own file and key, in the order given, and all carry
   * the same album id, so every app draws them as one grid. The caption (and
   * a reply quote) goes on the first photo. `once`: each photo is its own
   * view-once message instead (no album, no caption on the others): each is
   * opened, and gone, by itself.
   * All of them are queued first and then sent, one upload after another.
   */
  async sendAlbum(pub: string, photos: Attachment[], caption: string, reply?: Quote, mentions?: string[], once = false): Promise<void> {
    const list = photos.filter((a) => a.kind === 'image').slice(0, MAX_ALBUM);
    if (!list.length) return;
    if (once) this.onceOk(pub, false);
    const long = longCaption(caption);
    if (long) throw new Error(long);
    const al = list.length > 1 && !once ? toB64url(randomBytes(16)) : undefined;
    try {
      for (let i = 0; i < list.length; i++) {
        await this.sendMedia(pub, list[i], i === 0 ? caption : '', i === 0 ? reply : undefined, false, i === 0 ? mentions : undefined, once, al, false);
        // Messages are ordered by time: never two photos in the same millisecond.
        await new Promise((r) => setTimeout(r, 2));
      }
    } finally {
      await this.flushOutbox();
    }
  }

  // ---------- Shared contact, shared place ----------
  // Messages without text or file: a card with someone's key and name, or
  // coordinates. Stored, sent, synced, quoted and deleted like a text.

  /**
   * Shares one of my contacts in a chat: their key and the name they gave
   * themselves (not the name I gave them on this device: that one is mine).
   * The receiving app shows a card; adding is up to whoever gets it.
   */
  async shareContact(pub: string, who: string, reply?: Quote): Promise<void> {
    const person = this.people.find((x) => x.pub === who);
    if (!person) throw new Error('Only your contacts can be shared.');
    // Someone on another server: the card says which (its address, and its key if this device knows it).
    const home = person.home ? { h: person.home, ...(person.hk ? { hk: person.hk } : {}) } : {};
    await this.sendCard(pub, { pub: person.pub, name: cleanName(person.name), ...home }, reply, false);
  }

  private async sendCard(pub: string, card: CardInfo, reply: Quote | undefined, fwd: boolean): Promise<void> {
    const ok = parseCard(card.pub, cleanName(card.name), card.h, card.hk);
    if (!ok) throw new Error("That contact can't be shared.");
    const c = await this.ready(pub);
    const ts = clockNow();
    await this.enqueue(c, {
      peer: pub, id: toB64url(randomBytes(16)), out: true, kind: 'text', text: '', card: ok, ts, status: 'sending',
      ...this.timerOf(c, ts), ...(reply ? { reply } : {}), ...(fwd ? { fwd: true } : {}),
    });
  }

  /** Sends a place: coordinates (already rounded, see shared `roundCoord`) and how exact the device said they are. One time, never live. */
  async sendLocation(pub: string, loc: LocInfo, reply?: Quote): Promise<void> {
    const ok = parseLoc(loc.lat, loc.lon, loc.acc);
    if (!ok) throw new Error("That location can't be sent.");
    const c = await this.ready(pub);
    const ts = clockNow();
    await this.enqueue(c, {
      peer: pub, id: toB64url(randomBytes(16)), out: true, kind: 'text', text: '', loc: ok, ts, status: 'sending',
      ...this.timerOf(c, ts), ...(reply ? { reply } : {}),
    });
  }

  // ---------- View once ----------
  // lib/once.ts has the states. Here: the one showing on the receiving side
  // (the content leaves the database BEFORE it is shown, so a reload or a
  // crash can't give a second view), what the sender's app drops once the
  // message has left, and the 14-day expiry.

  /**
   * Opens a received view-once message: loads its file if it isn't here yet,
   * takes the content out of the database (the row becomes "Opened", the file
   * is deleted), tells the sender and my other devices, and hands the content
   * to the screen, which holds it in memory until it is closed.
   *
   * The message is used up in one database step, and only when its content is
   * in hand and the screen still wants it (`wanted`, asked in that same step:
   * the chat was left while the file loaded, say). Anything that fails before
   * that leaves it closed. One open at a time per message; a second one, here
   * or in another tab, gets "already opened".
   */
  async openOnce(m: Message, wanted: () => boolean = () => true): Promise<OnceContent> {
    const key = messageKey(m.peer, m.id);
    if (this.onceOpening.has(key)) throw new Error('This message is opening already.');
    this.onceOpening.add(key);
    try {
      return await this.openOnceNow(m, wanted);
    } finally {
      this.onceOpening.delete(key);
    }
  }

  /** The view-once messages being opened right now (`openOnce`). */
  private onceOpening = new Set<string>();

  private async openOnceNow(m: Message, wanted: () => boolean): Promise<OnceContent> {
    let cur = await getMessage(m.peer, m.id);
    if (!cur?.once || cur.out || cur.deleted || cur.once.st !== 'closed') throw new Error('This message was already opened.');
    if (onceExpired(cur, clockNow())) {
      await this.expireOnce(cur);
      throw new Error('This view once message has expired.');
    }
    let data: Blob | null = null;
    if (cur.media) {
      if (!cur.media.have) {
        await this.fetchMedia({ ...cur, media: { ...cur.media, error: undefined } });
        cur = await getMessage(m.peer, m.id);
        if (!cur?.once || cur.once.st !== 'closed' || !cur.media) throw new Error('This message was already opened.');
        if (!cur.media.have) throw new Error(cur.media.error ?? 'Still loading. Try again in a moment.');
      }
      const stored = await getMedia(cur.media.id);
      if (!stored) throw new Error('The file is no longer on this device.');
      // A picture over the pixel limit can't be shown: it stays closed, nothing is used up.
      if (cur.media.kind === 'image' && (await isHugeImage(stored))) throw new Error(HUGE_IMAGE);
      // Into memory, so nothing of it depends on the stored copy that is deleted next.
      data = new Blob([await stored.arrayBuffer()], { type: cur.media.kind === 'file' ? FILE_MIME : cur.media.mime });
    }
    // Nothing to show (a row without its text or file): it stays closed.
    if (!hasOnceContent(cur) || (cur.media ? !data || data.size === 0 : false)) throw new Error("This message's content is not on this device.");
    const content: OnceContent = {
      k: cur.once.k, text: cur.text, data, mime: cur.media?.mime ?? '',
      ...(cur.media?.fname ? { fname: cur.media.fname } : {}),
      ...(cur.media?.dur ? { dur: cur.media.dur } : {}),
    };
    // One transaction reads the row and writes "Opened": opened elsewhere in the meantime
    // (another tab, another device of mine), deleted, or no longer wanted on the screen? Then not here.
    const at = clockNow();
    const text = cur.text;
    const mediaId = cur.media?.id;
    let took: Message | null = null;
    let unwanted = false;
    const after = await updateMessage(m.peer, m.id, (row) => {
      // (The step is run again after a lost database connection: the row this very open wrote is still its own.)
      if (took && row?.once?.st === 'opened' && row.once.at === at) return undefined;
      took = null;
      const next = row?.text === text ? onceTake(row, mediaId, at) : null;
      if (!next) return undefined;
      unwanted = !wanted();
      if (unwanted) return undefined;
      took = row!;
      return next;
    });
    const now = took as Message | null;
    if (!now || !after) {
      if (unwanted) throw new Error('Not opened: the chat was closed.');
      throw new Error('This message was already opened.');
    }
    this.mirror(after);
    this.noteUp(after);
    const blob = now.media?.id;
    if (blob) {
      await deleteMedia(blob);
      this.dropUrl(blob);
    }
    const c = await getContact(m.peer);
    // The sender learns it was opened, whatever my read-receipts setting is (see DOCS.md).
    // Not someone I haven't accepted, and not a group I am out of.
    if (c?.group) {
      if (!c.group.out && now.from) this.queueReceipt(now.from, 'opened', m.id, m.peer);
    } else if (c?.status === 'accepted') this.queueReceipt(m.peer, 'opened', m.id);
    await this.syncOut({ t: 'sync', op: 'opened', peer: m.peer, id: m.id });
    return content;
  }

  /** A received view-once message nobody opened in 14 days: its content goes, the row says "Expired". */
  private async expireOnce(m: Message): Promise<void> {
    const cur = await getMessage(m.peer, m.id);
    // Deleted when both clocks say so (until then it shows as expired and can't be opened).
    if (!cur || !onceExpired(cur, this.deleteTime())) return;
    const media = cur.media;
    await this.store(onceScrub(cur, 'expired', clockNow()));
    if (!media) return;
    await deleteMedia(media.id);
    // Never loaded here: this device won't ask for it any more.
    if (!media.have) this.fileDone(cur);
    this.dropUrl(media.id);
  }

  /** Expires unopened view-once messages in every chat. Walks the whole message store, so at most once a day. */
  private async sweepOnce(): Promise<void> {
    const now = this.deleteTime();
    const last = await kvGet<number>(ONCE_SWEEP_KEY);
    if (typeof last === 'number' && last <= now && now - last < ONCE_SWEEP_EVERY_MS) return;
    for (const m of await listOnceClosed()) if (onceExpired(m, now)) await this.expireOnce(m);
    await kvSet(ONCE_SWEEP_KEY, now);
  }

  /**
   * A view-once message of mine has left (every copy): this device drops its
   * content too. While a copy still waits, or failed and can be retried, the
   * content stays (it is what would be sent), but it is never shown.
   */
  private async onceLeft(peer: string, id: string): Promise<void> {
    const cur = await getMessage(peer, id);
    if (!cur?.once || !cur.out || cur.deleted || !hasOnceContent(cur)) return;
    if (cur.mem ? Object.values(cur.mem).some((x) => x.st !== 'sent') : cur.status === 'sending' || cur.status === 'failed') return;
    const blob = cur.media?.id;
    await this.store(onceScrub(cur));
    if (blob) {
      await deleteMedia(blob);
      this.dropUrl(blob);
    }
  }

  /**
   * Forwards one message to another chat (or my notes): the same text, or the
   * same photo / audio / file from this device (`data`, already read here),
   * marked "Forwarded". Who wrote it is not sent along.
   */
  private async forwardWith(m: Message, pub: string, data: Blob | null, al?: string, share?: { ref: BlobRef; readers: string[] }): Promise<void> {
    const md = m.media;
    if (m.card) return this.sendCard(pub, m.card, undefined, true);
    if (!md) return this.send(pub, m.text, undefined, true);
    await this.sendMedia(
      pub,
      {
        kind: md.kind, data: data!, mime: md.mime,
        ...(md.w ? { w: md.w } : {}), ...(md.h ? { h: md.h } : {}), ...(md.dur ? { dur: md.dur } : {}), ...(md.wave ? { wave: md.wave } : {}),
        ...(md.thumb ? { thumb: md.thumb } : {}), ...(md.fname ? { fname: md.fname } : {}),
      },
      m.text,
      undefined,
      true,
      undefined,
      false,
      al,
      true,
      share,
    );
  }

  /**
   * Forwards several messages, in the order given, to each of up to
   * MAX_FORWARD_CHATS chats (one message is a list of one). What can't be forwarded
   * is left out and counted in `skipped`: deleted messages, lines about a
   * group, shared places (someone's location is not passed on), and photos /
   * audio / files not loaded on this device. A shared contact is forwarded as
   * the same card. Photos of one album that are forwarded together stay an album.
   *
   * A file that goes to several chats is uploaded once, to my own inbox, for
   * the people of all of them (see forward.ts), not once per chat.
   */
  async forwardMany(ms: Message[], pubs: string[]): Promise<{ sent: number; skipped: number }> {
    if (ms.length > MAX_FORWARD_MESSAGES) throw new Error(`Forward at most ${MAX_FORWARD_MESSAGES} messages at once.`);
    if (pubs.length > MAX_FORWARD_CHATS) throw new Error(`Forward to at most ${MAX_FORWARD_CHATS} chats at once.`);
    const ok: { m: Message; data: Blob | null }[] = [];
    for (const m of ms) {
      // A view-once message is never forwarded (mine or theirs, opened or not).
      if (m.deleted || m.sys || m.once || m.loc || (!m.text && !m.media && !m.card)) continue;
      const data = m.media?.have ? ((await getMedia(m.media.id)) ?? null) : null;
      if (m.media && !data) continue;
      ok.push({ m, data });
    }
    // An album id is only worth sending when at least two of its photos go.
    const albums = new Map<string, number>();
    for (const { m } of ok) if (m.al && m.media?.kind === 'image') albums.set(m.al, (albums.get(m.al) ?? 0) + 1);
    // Which chats share one upload of each file (only worth planning when a file goes to more than one chat).
    const shareOf = new Map<string, ForwardUpload>();
    if (pubs.length > 1 && ok.some((x) => x.data)) {
      for (const up of planUploads(await Promise.all(pubs.map(async (pub) => ({ pub, readers: await this.fileReaders(pub) }))))) {
        if (up.chats.length > 1) for (const pub of up.chats) shareOf.set(pub, up);
      }
    }
    // One file key per message and upload.
    const refs = new Map<ForwardUpload, Map<Message, BlobRef>>();
    for (const pub of pubs) {
      // A new id per chat: the forwarded album is not the original one.
      const ids = new Map<string, string>();
      const up = shareOf.get(pub);
      for (const { m, data } of ok) {
        let al: string | undefined;
        if (m.al && (albums.get(m.al) ?? 0) > 1) {
          al = ids.get(m.al) ?? toB64url(randomBytes(16));
          ids.set(m.al, al);
        }
        let share: { ref: BlobRef; readers: string[] } | undefined;
        if (up && data) {
          let mine = refs.get(up);
          if (!mine) refs.set(up, (mine = new Map()));
          let ref = mine.get(m);
          if (!ref) mine.set(m, (ref = newBlobRef(data.size)));
          share = { ref, readers: up.readers };
        }
        await this.forwardWith(m, pub, data, al, share);
        // Messages are ordered by time: never two forwards in the same millisecond.
        await new Promise((r) => setTimeout(r, 2));
      }
    }
    return { sent: ok.length, skipped: ms.length - ok.length };
  }

  /** Who reads a file sent to this chat: the contact, or the group's other members; nobody in my notes or a group I am out of. */
  private async fileReaders(pub: string): Promise<string[]> {
    if (this.isNotes(pub)) return [];
    // Someone on another server can't read a file from my inbox: their chat gets an upload of its own, into their inbox.
    if (!isGroupId(pub)) return this.homeOf(pub) ? [] : [pub];
    const g = (await getContact(pub))?.group;
    // (The same for a group's members on other servers: each gets a copy of their own, see `payloadForMember`.)
    return g && !g.out ? otherMembers(g, this.me.pub).filter((p) => !this.isFar(p)) : [];
  }

  /** Was this shared upload (of a forwarded file, by its id on the server) finished on this device? */
  private async sharedUploaded(src: string): Promise<boolean> {
    if (!this.sharedUp) {
      const kept = await kvGet<string[]>(SHARED_UPLOADS_KEY);
      this.sharedUp ??= Array.isArray(kept) ? kept.filter((x) => typeof x === 'string') : [];
    }
    return this.sharedUp.includes(src);
  }

  /** Notes a finished shared upload (the last SHARED_UPLOADS_KEPT are remembered), so the messages for the other chats don't upload it again, also after a restart. */
  private async noteSharedUpload(src: string): Promise<void> {
    if (await this.sharedUploaded(src)) return;
    this.sharedUp = [...(this.sharedUp ?? []), src].slice(-SHARED_UPLOADS_KEPT);
    await kvSet(SHARED_UPLOADS_KEY, this.sharedUp);
  }

  async retry(msg: Message): Promise<void> {
    // A view-once message that came with a backup or a device link has no content to send again.
    if (msg.once && !hasOnceContent((await getMessage(msg.peer, msg.id)) ?? msg)) throw new Error("This view once message is no longer on this device. Delete it and send it again.");
    if (isGroupId(msg.peer)) {
      // Only the members it couldn't reach are tried again.
      const cur = (await getMessage(msg.peer, msg.id)) ?? msg;
      const again = Object.entries(cur.mem ?? {}).filter(([, s]) => s.st === 'failed').map(([p]) => p);
      if (!again.length) return;
      const mem = { ...cur.mem };
      for (const p of again) mem[p] = { ...mem[p], st: 'sending' };
      await this.store({ ...cur, mem, status: this.memStatus(msg.peer, mem) });
      await this.mutateOutbox((k) => [...k, ...again.map((p) => groupKey(msg.peer, msg.id, p))]);
      return this.flushOutbox();
    }
    await this.setStatus(msg, 'sending');
    const key = messageKey(msg.peer, msg.id);
    await this.mutateOutbox((k) => (k.includes(key) ? k : [...k, key]));
    await this.flushOutbox();
  }

  /**
   * The wire payload of a queued message, from its row as it is now. Nothing
   * is uploaded here (`uploadFor` does that first), so it is made again right
   * before the request, from the row as it is then.
   */
  private payloadOf(msg: Message): Payload {
    const reply = msg.reply ? { reply: msg.reply } : {};
    const fwd = msg.fwd ? { fwd: true as const } : {};
    // A group message says which group it is in; the same payload goes to every member.
    const grp = isGroupId(msg.peer) ? { g: msg.peer, ...(msg.mentions?.length ? { mentions: msg.mentions } : {}) } : {};
    const once = { ...(msg.once ? { once: true as const } : {}), ...(msg.ttl ? { ttl: msg.ttl } : {}) };
    if (msg.once && !hasOnceContent(msg)) throw new SendError('This view once message is no longer on this device.', false);
    // A shared contact or place: its own payload type, never view once, no mentions.
    const g = isGroupId(msg.peer) ? { g: msg.peer } : {};
    const ttl = msg.ttl ? { ttl: msg.ttl } : {};
    // (The card names a server only when it is another one than mine: whoever gets it reads "no server" as "where the sender lives".)
    if (msg.card) {
      const home = msg.card.h ? { ch: msg.card.h, ...(msg.card.hk ? { chk: msg.card.hk } : {}) } : {};
      return { t: 'contact', pub: msg.card.pub, cname: msg.card.name, ...home, name: this.me.name, ...reply, ...fwd, ...g, ...ttl };
    }
    if (msg.loc) return { t: 'loc', lat: msg.loc.lat, lon: msg.loc.lon, acc: msg.loc.acc, name: this.me.name, ...reply, ...g, ...ttl };
    if (!msg.media) return { t: 'text', text: msg.text, name: this.me.name, ...reply, ...fwd, ...grp, ...once };
    const m = msg.media;
    return {
      t: 'media', kind: m.kind, name: this.me.name, blob: this.blobOf(m), mime: m.mime,
      ...(m.w ? { w: m.w } : {}), ...(m.h ? { h: m.h } : {}), ...(m.dur ? { dur: m.dur } : {}), ...(m.wave ? { wave: m.wave } : {}),
      ...(m.thumb ? { thumb: m.thumb } : {}), ...(m.fname ? { fname: m.fname } : {}),
      ...(msg.text ? { caption: msg.text } : {}), ...reply, ...fwd, ...grp, ...once,
      ...(msg.al && m.kind === 'image' && !msg.once ? { al: msg.al } : {}),
    };
  }

  /**
   * What my other devices get of a file of mine. One uploaded once for several chats (a forward: `src` and `at`)
   * goes with both ids, as it always did. Any other goes under the id the server knows it by.
   */
  private syncBlob(m: MediaMeta): BlobRef {
    const ref = this.blobOf(m);
    return m.src && m.at ? { ...ref, id: m.id, src: m.src } : ref;
  }

  /** What everyone else gets of a file: the id it is stored under (the id of my row is for this device only). */
  private blobOf(m: MediaMeta): BlobRef {
    return { id: blobKey(m), key: m.key, nb: m.nb, n: m.n, size: m.size, ...(m.at ? { at: m.at } : {}) };
  }

  /**
   * Runs one upload of a message's file so that deleting the message stops it
   * (`stopUpload`; a StoppedError then). Not for a file forwarded to several
   * chats (`shared`): the messages for the other chats wait for that upload,
   * so it goes on.
   */
  private async stoppable(msg: Message, shared: boolean, run: (signal?: AbortSignal) => Promise<void>): Promise<void> {
    if (shared) return run();
    const key = messageKey(msg.peer, msg.id);
    const stop = new AbortController();
    this.uploads.set(key, stop);
    try {
      await run(stop.signal);
    } finally {
      if (this.uploads.get(key) === stop) this.uploads.delete(key);
    }
  }

  /** Uploads a queued message's file, if that is still to do (seconds, or minutes for a video). */
  private async uploadFor(msg: Message): Promise<void> {
    if (msg.once && !hasOnceContent(msg)) throw new SendError('This view once message is no longer on this device.', false);
    const m = msg.media;
    if (!m || m.uploaded) return;
    const ref = this.blobOf(m);
    if (this.inbox.ended) throw new SendError('Account removed, sorry.', false, 403);
    // A file forwarded to several chats: the first of its messages uploads it, for all of them.
    if (!m.src || !(await this.sharedUploaded(m.src))) {
      // The server asked to leave that inbox alone: the upload would not be sent, so nothing is encrypted for it.
      const held = this.inbox.held(m.at === this.me.pub ? this.me.pub : msg.peer);
      if (held) throw heldError(held);
      await this.stoppable(msg, !!m.src, async (signal) => {
        const data = await getMedia(m.id);
        if (!data) throw new SendError('The file is no longer on this device.', false);
        const chunks = encryptChunks(ref, new Uint8Array(await data.arrayBuffer()));
        if (m.at === this.me.pub) {
          // Group media, or a forward to several chats: once, to my own inbox, readable by everyone the message(s) go to
          // who lives on my server. (A member on another server gets a copy of their own: `uploadForMember`.)
          await upload(this.me, this.me.pub, ref, chunks, (m.rd ?? (msg.mem ? Object.keys(msg.mem) : [msg.peer])).filter((p) => !this.isFar(p)), null, signal);
          // This device has the file: only my other devices and the readers hold the server copy.
          this.inbox.sendFrame({ t: 'blobdone', id: ref.id, by: this.me.pub });
          if (m.src) await this.noteSharedUpload(m.src);
        } else await upload(this.me, msg.peer, ref, chunks, undefined, this.routeOf(msg.peer), signal);
      });
    }
    // In one transaction: a receipt or reaction that arrives meanwhile is not written over.
    // (A row deleted during the upload stays gone.)
    const now = await updateMessage(msg.peer, msg.id, (cur) => {
      if (!cur?.media) return undefined;
      const { rd: _rd, ...media } = cur.media;
      return { ...cur, media: { ...media, uploaded: true } };
    });
    if (now) this.mirror(now);
  }

  /**
   * One member's copy of a group message (or of a file forwarded to several
   * chats). The same payload for everyone, except a file for a member on
   * ANOTHER SERVER: nobody there can read it from my inbox, so that member
   * gets the file into their own inbox on their own server, like any file of
   * a 1:1 chat (through both servers, stored once, there), and a payload
   * that says so (no `at`). The bytes are the same encrypted chunks under
   * the same id; uploaded once per such member (`mem[peer].up`).
   */
  private payloadOfMember(msg: Message, peer: string): Payload {
    const p = this.payloadOf(msg);
    if (!this.routeOf(peer) || p.t !== 'media' || p.blob.at !== this.me.pub) return p;
    const { at: _at, ...blob } = p.blob;
    return { ...p, blob };
  }

  /** The upload of that member's own copy of the file (see `payloadOfMember`), if it is still to do. After `uploadFor`. */
  private async uploadForMember(msg: Message, peer: string): Promise<void> {
    const far = this.routeOf(peer);
    const m = msg.media;
    if (!far || !m || m.at !== this.me.pub) return;
    const { at: _at, ...blob } = this.blobOf(m);
    const cur = (await getMessage(msg.peer, msg.id)) ?? msg;
    if (cur.mem?.[peer]?.up) return;
    if (this.inbox.ended) throw new SendError('Account removed, sorry.', false, 403);
    const held = this.inbox.held(peer);
    if (held) throw heldError(held);
    await this.stoppable(msg, false, async (signal) => {
      const data = await getMedia(m.id);
      if (!data) throw new SendError('The file is no longer on this device.', false);
      await upload(this.me, peer, blob, encryptChunks(blob, new Uint8Array(await data.arrayBuffer())), undefined, far, signal);
    });
    const now = await updateMessage(msg.peer, msg.id, (row) => (row?.mem?.[peer] ? { ...row, mem: { ...row.mem, [peer]: { ...row.mem[peer], up: true as const } } } : undefined));
    if (now) this.mirror(now);
  }

  /** Is this person blocked by me? (From the list on screen, which mirrors the database.) */
  private blockedByMe(pub: string): boolean {
    return this.contacts.some((x) => x.pub === pub && !x.group && x.status === 'blocked');
  }

  /** The one status of a group message of mine: from the members who count now (see countedMem). */
  private memStatus(gid: string, mem: Record<string, MemberState> | undefined): Message['status'] {
    return groupStatus(countedMem(mem, this.contacts.find((x) => x.pub === gid)?.group, (p) => this.blockedByMe(p)));
  }

  /**
   * Notes how one member's copy of a group message of mine went, and works out
   * the message's status again. `null`: the copy never goes (they left or were
   * removed while it waited), so they are no longer someone it went to.
   *
   * One transaction (updateMessage), not a read and then a write: a receipt
   * from a member who already has their copy arrives while the other copies
   * are still going out, and a stale row written back here took it away again.
   */
  private async setMember(gid: string, id: string, member: string, st: 'sent' | 'failed' | null): Promise<Message | undefined> {
    let changed = false;
    const next = await updateMessage(gid, id, (now) => {
      const row = memberCopy(now, member, st, (mem) => this.memStatus(gid, mem));
      changed = !!row;
      return row;
    });
    if (next && changed) this.mirror(next);
    return next;
  }

  /**
   * Turns one outbox key into something to send, with what to do after.
   * null = nothing to send now (dropped, or waiting for its message).
   */
  private async prepareOutbox(key: string): Promise<OutboxJob<Outgoing, SendError> | null> {
    const entry = parseOutboxKey(key);
    if (!entry) {
      await this.dropFromOutbox(key); // a malformed key would block the queue forever
      return null;
    }
    const peer = entry.peer;
    const drop = () => this.dropFromOutbox(key);
    const report = (err: SendError) => {
      this.errorPeer = peer;
      this.error = err.message || 'Send failed.';
    };
    if (entry.type === 'gmessage') {
      // One member's copy of a group message.
      const { gid, id } = entry;
      /** Does this member's copy still wait to be sent? */
      const waits = (m: Message | undefined): m is Message => !!m && !m.deleted && m.mem?.[peer]?.st === 'sending';
      const msg = await getMessage(gid, id);
      if (!waits(msg)) {
        await drop();
        return null;
      }
      const grp = (await getContact(gid))?.group;
      if (grp && !activeMembers(grp).includes(peer)) {
        // They left or were removed while their copy waited (a full or busy inbox, no key): it never goes.
        // "Removed" means no more copies, and a copy nobody takes would keep the message waiting for ever.
        await this.setMember(gid, id, peer, null);
        await drop();
        await this.onceLeft(gid, id);
        return null;
      }
      // The file first. Deleted meanwhile: its upload was stopped, nothing goes, and nothing failed.
      try {
        await this.uploadFor(msg);
        await this.uploadForMember(msg, peer);
      } catch (e) {
        if (waits(await getMessage(gid, id))) throw e;
        await drop();
        return null;
      }
      // The row as it is now, after the upload and again right before the request (`leaving`, which
      // also notes on the row that a request with this copy is started): deleted meanwhile, it
      // does not go; edited meanwhile, the new text goes.
      /** This pass put the note on the row (an earlier request that may have arrived keeps its own). */
      const noted = { now: false };
      const copy = async (leaving: boolean): Promise<Outgoing | null> => {
        const row = leaving
          ? await updateMessage(gid, id, (cur) => {
              noted.now = waits(cur) && !!cur.mem && !cur.mem[peer].tried;
              return noted.now && cur?.mem ? { ...cur, mem: { ...cur.mem, [peer]: { ...cur.mem[peer], tried: true as const } } } : undefined;
            })
          : await getMessage(gid, id);
        if (!waits(row)) {
          await drop();
          return null;
        }
        if (leaving) this.mirror(row);
        return { id, ts: row.ts, payload: this.payloadOfMember(row, peer), push: true };
      };
      const out = await copy(false);
      if (!out) return null;
      return {
        peer,
        out,
        leaving: () => copy(true),
        // Nothing was sent (no keys, or told to wait): the note that a request was started is taken back.
        unsent: async () => {
          if (!noted.now) return;
          await updateMessage(gid, id, (cur) => {
            const st = cur?.mem?.[peer];
            if (!cur?.mem || !st?.tried) return undefined;
            const { tried: _t, ...rest } = st;
            return { ...cur, mem: { ...cur.mem, [peer]: rest } };
          });
        },
        done: async () => {
          const now = await this.setMember(gid, id, peer, 'sent');
          await drop();
          await this.onceLeft(gid, id); // view once: gone from here when the last copy has left
          // A reaction I put on it while this copy was waiting goes out behind it.
          if (now?.reactMe && !now.deleted) await this.queueControl(peer, { t: 'react', id, e: now.reactMe as Reaction, g: gid });
        },
        failed: async (err) => {
          const now = await this.setMember(gid, id, peer, 'failed');
          await drop();
          if (now?.deleted) return; // deleted meanwhile: nothing to say about it
          this.errorPeer = gid;
          this.error = `Not delivered to ${this.memberName(peer, gid)}. ${err.message || 'Send failed.'}`;
        },
      };
    }
    if (entry.type === 'receipt') {
      return {
        peer,
        out: { id: toB64url(randomBytes(16)), ts: clockNow(), payload: { t: 'receipt', kind: entry.kind, ids: entry.ids, ...(entry.g ? { g: entry.g } : {}) } },
        done: drop,
        failed: drop, // refused for good (bad peer etc.): nothing to retry
      };
    }
    if (entry.type === 'ctrl') {
      const id = entry.id;
      const item = await kvGet<{ payload: Payload; ts: number }>(`ctrl:${id}`);
      if (!item) {
        await drop();
        return null;
      }
      const pl = item.payload;
      if (pl.t === 'sync' && pl.op === 'msg' && (await this.outbox()).includes(messageKey(pl.peer, pl.msg.id))) {
        return null; // the message itself hasn't gone out yet: keep its copy waiting
      }
      if (pl.t === 'sync' && pl.op === 'msg' && (pl.msg.media || pl.msg.blob) && isGroupId(pl.peer)) {
        // A group message's file is uploaded with its first copy: my devices' copy waits for that.
        // (Also the copy of a view-once message: it names the file my other devices count as done,
        // and my inbox only takes that for a file it already holds.)
        const row = await getMessage(pl.peer, pl.msg.id);
        if (row?.media && !row.media.uploaded && !row.deleted && row.status === 'sending') return null;
      }
      await this.uploadSelfCopy(pl);
      const finish = async () => {
        await kvDel(`ctrl:${id}`);
        await drop();
      };
      return {
        peer,
        out: { id, ts: item.ts, payload: pl },
        done: finish,
        failed: async (err) => {
          await finish();
          // A profile photo that was refused is nothing to tell the person about.
          if (pl.t === 'avatar') return;
          // Something for a group (an edit, a reaction, its state): the error belongs to that chat.
          const g = pl.t === 'gstate' ? pl.state.id : 'g' in pl ? pl.g : undefined;
          if (g) {
            this.errorPeer = g;
            this.error = `${this.memberName(peer, g)}: ${err.message || 'Send failed.'}`;
          } else report(err);
        },
        // A profile photo doesn't sit in the outbox for someone without keys (gone, or never opened the app).
        ...(pl.t === 'avatar' && peer !== this.me.pub
          ? {
              waiting: async () => {
                await finish();
                if (!pl.ask) await this.avatarWaits(peer);
              },
            }
          : {}),
      };
    }
    const id = entry.id;
    /** Does the message still wait to be sent? */
    const waits = (m: Message | undefined): m is Message => !!m && !m.deleted && m.status === 'sending';
    const msg = await getMessage(peer, id);
    if (!waits(msg)) {
      await drop();
      return null;
    }
    // The file first. Deleted meanwhile: its upload was stopped, nothing goes, and nothing failed.
    try {
      await this.uploadFor(msg);
    } catch (e) {
      if (waits(await getMessage(peer, id))) throw e;
      await drop();
      return null;
    }
    // The row as it is now, after the upload and again right before the request (`leaving`, which also
    // notes on the row that a request with it is started, in the same transaction): deleted
    // meanwhile, it does not go; a caption edited meanwhile goes as edited.
    /** This pass put the note on the row (an earlier request that may have arrived keeps its own). */
    const noted = { now: false };
    const current = async (leaving: boolean): Promise<Outgoing | null> => {
      const row = leaving
        ? await updateMessage(peer, id, (cur) => {
            noted.now = waits(cur) && !cur.tried;
            return noted.now && cur ? { ...cur, tried: true as const } : undefined;
          })
        : await getMessage(peer, id);
      if (!waits(row)) {
        await drop();
        return null;
      }
      if (leaving) this.mirror(row);
      return { id, ts: row.ts, payload: this.payloadOf(row), push: true };
    };
    const out = await current(false);
    if (!out) return null;
    return {
      peer,
      out,
      leaving: () => current(true),
      // Nothing was sent (no keys, or told to wait): the note that a request was started is taken back.
      unsent: async () => {
        if (!noted.now) return;
        await updateMessage(peer, id, (cur) => {
          if (!cur?.tried) return undefined;
          const { tried: _t, ...rest } = cur;
          return rest;
        });
      },
      done: async () => {
        // A receipt may already have arrived while the POST was in flight.
        // (One transaction: read, then written back, it took that receipt's tick away again.)
        // Deleted for everyone while the request was under way: the placeholder stays as it is (they are asked to remove it).
        const now = await updateMessage(peer, id, (cur) => {
          if (!cur || cur.deleted || RANK[cur.status] >= RANK.sent) return undefined;
          const { tried: _t, ...rest } = cur;
          return { ...rest, status: 'sent' as const };
        });
        if (now) this.mirror(now);
        await drop();
        await this.onceLeft(peer, id); // view once: gone from here once it has left
        // A reaction I put on it while it was waiting goes out now, behind it
        // (queued at the end; this flush picks it up in its next round).
        if (now?.reactMe && !now.deleted) await this.sendReaction(peer, id, now.reactMe as Reaction);
      },
      failed: async (err) => {
        // Refused for good: nothing arrived. (A message deleted meanwhile stays as it is, and nothing is said about it.)
        const now = await updateMessage(peer, id, (cur) => {
          if (!cur || cur.deleted) return undefined;
          const { tried: _t, ...rest } = cur;
          return { ...rest, status: 'failed' as const };
        });
        if (now) this.mirror(now);
        await drop();
        if (now && !now.deleted) report(err);
      },
    };
  }

  /**
   * Sends queued items oldest first; stops at the first network failure.
   * Neighbouring items for the same inbox go in one request (a backlog after
   * being offline, receipts with a reply, a photo's caption). Inboxes that
   * had no keys when last asked come last (in their own order): asking them
   * again never holds up a send to anyone else.
   *
   * Two lanes side by side: what goes to my own inbox, and everything else.
   * Resolves when the lane for everyone else is through; the one for my own
   * inbox is only started.
   */
  async flushOutbox(): Promise<void> {
    if (this.inbox.ended) return;
    const peers = this.flushOne('peers');
    // What goes to my own inbox has its own lane, and nobody waits for it: the
    // server answers a copy for my other devices only once they have it (up to 1.5 s).
    this.kickOwn();
    await peers;
  }

  /** Starts a flush of what waits for my own inbox, without waiting for it. */
  private kickOwn(): void {
    void this.flushOne('own').catch((e) => diag(`outbox (my devices): flush failed: ${e instanceof Error ? e.message : String(e)}`));
  }

  /**
   * One lane's flush (see `flushLane` and `flushPass` in outbox.ts for the
   * rules: one at a time, in the order queued, an inbox that says "later" is
   * skipped, no network stops it).
   */
  private async flushOne(lane: Lane): Promise<void> {
    if (this.inbox.ended) return;
    const began = Date.now();
    await flushLane<Outgoing, SendError>(
      this.lanes[lane],
      {
        keys: async () => waitingLast(laneKeys(await this.outbox(), lane, this.me.pub), (p) => this.inbox.waits(p) || !!this.inbox.held(p)),
        prepare: (key) => this.prepareOutbox(key),
        sendMany: (peer, outs) => this.inbox.sendMany(peer, outs),
        toError: (e) => (e instanceof SendError ? e : new SendError('Send failed.', true)),
        refused: async (key, e) => {
          const m = parseOutboxKey(key);
          if (m?.type === 'message') {
            const msg = await getMessage(m.peer, m.id);
            if (msg) await this.setStatus(msg, 'failed');
          } else if (m?.type === 'gmessage') await this.setMember(m.gid, m.id, m.peer, 'failed');
          await this.dropFromOutbox(key);
          this.errorPeer = m?.type === 'gmessage' ? m.gid : (m?.peer ?? null);
          this.error = e.message;
        },
        maxBatch: MAX_BATCH,
        // The copy of a message for my other devices waits until the message itself has left
        // (see `prepareOutbox`): it is looked at again as soon as something did.
        ...(lane === 'peers' ? { sent: () => this.kickOwn() } : {}),
      },
      (r) => void this.scheduleRetry(lane, r.failed, r.had, began).catch(() => {}),
    );
  }

  /**
   * Something is still queued after a flush: try again by itself, without
   * waiting for a reconnect or the next send. A send that failed for now (no
   * network, a 5xx, an inbox that said "slow down") is retried after 5 s,
   * doubling to a minute. Entries that only wait for someone's keys don't
   * count as failures: they are looked at once a minute and leave the delay
   * short, so the next real failure is retried soon (see `nextRetry`).
   * `failed`: the flush had such a failure. `had`, `began`: what it started
   * with and when, for the log. Per lane (see `lanes`).
   */
  private async scheduleRetry(lane: Lane, failed: boolean, had: number, began: number): Promise<void> {
    const st = this.lanes[lane];
    // Each lane counts and retries its own entries: a busy inbox of mine never slows the retries to others, nor the other way round.
    const left = laneKeys(await this.outbox(), lane, this.me.pub).length;
    const next = nextRetry(left, failed, st.delay);
    st.delay = next.delay;
    // Nothing to say about a flush of an empty outbox (most of them), and the
    // same outcome again (the look once a minute at waiting entries) is said once.
    const note = had > 0 || left > 0 ? `${had < 0 ? '?' : had} queued, ${left} left (${next.why})` : '';
    if (note && note !== st.note) {
      diag(`outbox${lane === 'own' ? ' (my devices)' : ''}: ${note} after ${Date.now() - began} ms${next.wait === null ? '' : `, next try in ${Math.round(next.wait / 1000)} s`}`);
    }
    st.note = note;
    if (next.wait === null) {
      if (st.timer) clearTimeout(st.timer);
      st.timer = null;
      return;
    }
    // A try already set for sooner stays (flushes come often: each message that arrives makes one).
    const at = Date.now() + next.wait;
    if (st.timer && st.at <= at) return;
    if (st.timer) clearTimeout(st.timer);
    st.at = at;
    st.timer = setTimeout(() => {
      st.timer = null;
      void this.flushOne(lane).catch(() => {});
    }, next.wait);
  }

  private async dropFromOutbox(key: string): Promise<void> {
    await this.mutateOutbox((k) => k.filter((x) => x !== key));
  }

  private async setStatus(msg: Message, status: Message['status']): Promise<void> {
    // On the stored row, in one transaction: a status change never overwrites a newer edit, upload flag or receipt.
    // (A row that is gone meanwhile stays gone.)
    const next = await updateMessage(msg.peer, msg.id, (cur) => (cur ? { ...cur, status } : undefined));
    if (next) this.mirror(next);
  }
}
