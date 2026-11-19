// App state for contacts and chats (Svelte 5 runes). One instance per session.
// IndexedDB is the source of truth; this mirrors it for the UI and keeps the
// server's accept/block list in sync.

import {
  DELETE_WINDOW_MS,
  EDIT_WINDOW_MS,
  MAX_FUTURE_MS,
  MAX_BATCH,
  MAX_CAPTION_BYTES,
  MAX_MEDIA_BYTES,
  MAX_RECEIPT_IDS,
  MAX_TEXT_BYTES,
  AUTH_SKEW_MS,
  P2P_SIGNAL_TTL_MS,
  utf8,
  MAX_SNIPPET_CHARS,
  RETENTION_MS,
  canonB64url,
  cleanName,
  randomBytes,
  toB64url,
  type ClientFrame,
  type DeviceInfo,
  type HelloPayload,
  type MediaPayload,
  type Payload,
  type Reaction,
  type Quote,
  type SyncPayload,
} from '@cha7/shared';
import {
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
  listMessages,
  listMessagesBefore,
  listStarred,
  markSeen,
  markAllSeen,
  putMessageSeen,
  kvUpdate,
  pruneSeen,
  putContact,
  putMedia,
  putMessage,
  seenBefore,
  type Contact,
  type MediaMeta,
  type Message,
} from './db.ts';
import { MY_INVITES_KEY, turnServers, type MyInvites } from './api.ts';
import type { Identity } from './identity.ts';
import { Inbox, SendError, type Incoming, type Outgoing, type Status } from './inbox.ts';
import { downloadFile, encryptChunks, newBlobRef, uploadChunks } from './media.ts';
import { audioMime, imageMime, missingLabel, type PickedChat } from './importer.ts';
import { countQueued, ctrlKey, messageKey, parseOutboxKey, receiptKey, replacesQueued } from './outbox.ts';
import { plainText } from './text.ts';
import { pushSupported, pushWanted, subscribePush } from './push.ts';
import { P2p, p2pSupported } from './p2p.svelte.ts';

const RANK: Record<string, number> = { sending: 0, failed: 0, sent: 1, delivered: 2, read: 3 };
/** Receipts wait a little: a burst of messages gets one receipt, and a quick reply carries it. */
const RECEIPT_DELAY_MS = 3000;
const PENDING_RECEIPTS_KEY = 'pendingReceipts';
/** Name of the chat with myself. */
export const NOTES_NAME = 'Saved Messages';
/** A message from a newer cha7 waits this long for an app update, then is dropped. */
const UNKNOWN_WAIT_MS = 7 * 24 * 3600_000;
/** At most this many such messages wait per sender. */
const MAX_UNKNOWN_PER_SENDER = 20;
/** Outbox retry after a failed flush (network, 5xx, 429), doubling up to the max. */
const RETRY_MIN_MS = 5_000;
const RETRY_MAX_MS = 60_000;
/** Messages loaded when a chat opens, and added by each "earlier messages" page. */
const HISTORY_PAGE = 200;
/** Slack for clock differences when checking edit/delete windows. */
const WINDOW_SLACK_MS = 60_000;

export const displayName = (c: Pick<Contact, 'alias' | 'name' | 'pub'>) =>
  c.alias || c.name || `${c.pub.slice(0, 6)}…${c.pub.slice(-4)}`;

/** One-line summary for the chat list, notifications and quotes (formatting markers taken out). */
export function preview(m: Pick<Message, 'text' | 'kind' | 'media' | 'deleted'>): string {
  if (m.deleted) return 'Message deleted';
  if (m.kind === 'image') return m.text ? `Photo: ${plainText(m.text)}` : 'Photo';
  if (m.kind === 'audio') return m.media?.fname ? `Audio: ${m.media.fname}` : 'Voice message';
  return plainText(m.text);
}

/** What the composer hands over for a photo or audio. */
export interface Attachment {
  kind: 'image' | 'audio';
  data: Blob;
  mime: string;
  w?: number;
  h?: number;
  dur?: number;
  thumb?: string;
  fname?: string;
}

export type AutoDownload = 'always' | 'small' | 'never';
const AUTO_DOWNLOAD_KEY = 'autoDownload';
const READ_RECEIPTS_KEY = 'readReceipts';
/** P2P chat through the TURN relay only, so the contact never learns my IP. */
const P2P_RELAY_ONLY_KEY = 'p2pRelayOnly';
/** Set once the server said this account was removed: no more connects or sends. */
const REMOVED_KEY = 'accountRemoved';
/** sessionStorage: this device was just wiped because another device forgot it (the start page says so). */
export const FORGOTTEN_FLAG = 'cha7-forgotten';
/** "Only small files": up to 1 MB (most voice notes and photos). */
export const SMALL_MEDIA_BYTES = 1024 * 1024;

export class Chats {
  status = $state<Status>('connecting');
  contacts = $state<Contact[]>([]);
  /** Pub of the open chat, or null. */
  active = $state<string | null>(null);
  messages = $state<Message[]>([]);
  /** Last send error that needs the user's attention (not network trouble). */
  error = $state('');
  /** The chat that error belongs to (null: it concerns the whole app). */
  errorPeer = $state<string | null>(null);
  /** Messages written but not yet taken by the server. */
  queued = $state(0);
  /** Older messages exist on this device beyond the loaded window. */
  hasOlder = $state(false);
  loadingOlder = $state(false);
  /** First unread message when the chat was opened, for the "Unread" divider. */
  unreadFrom = $state<string | null>(null);
  /** All devices of this account (from the server), and which one this is. */
  devices = $state<DeviceInfo[]>([]);
  deviceId = '';
  /** Server's Web Push key (empty when push isn't configured). */
  vapid = $state('');

  /** Set by the UI: called for a new message while the tab is hidden. */
  onNotify: ((title: string, body: string, pub: string) => void) | null = null;

  private inbox: Inbox;
  /**
   * P2P chats (direct, in memory only). Its signaling is sent at once with
   * `inbox.send`: never through the outbox (an offer is useless a minute
   * later), and with no copy for my other devices.
   */
  readonly p2p: P2p;
  /** Receipts waiting to be sent, batched per peer. */
  private pending = new Map<string, { delivered: Set<string>; read: Set<string> }>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  /** Saves of `pending`, one after another (the latest state wins). */
  private pendingSave: Promise<void> = Promise.resolve();
  /** Outbox retry while something is still queued (5 s, doubling to 1 min). */
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryDelay = RETRY_MIN_MS;
  private flushing = false;
  private flushAgain = false;
  /** blob id -> object URL, for the open chat. */
  private urls = new Map<string, string>();
  private downloading = new Set<string>();

  constructor(private me: Identity) {
    this.p2p = new P2p(
      me.pub,
      (peer, payload) => this.inbox.send(peer, toB64url(randomBytes(16)), Date.now(), payload),
      (fresh) => turnServers(me, fresh),
    );
    this.inbox = new Inbox(me, {
      keepAliveHidden: () => this.keepAliveHidden,
      onStatus: (s) => {
        this.status = s;
        // Remembered: after a reload the app doesn't connect or send again (each try costs requests).
        if (s === 'removed') void kvSet(REMOVED_KEY, true);
        if (s === 'removed' || s === 'forgotten') this.p2p.end();
        if (s === 'forgotten') void this.wipeForgotten();
        if (s === 'online') {
          void this.flushOutbox();
          void this.retryDownloads();
        }
      },
      onMessage: (m) => this.receive(m),
      onUnknown: (from, id, at) => {
        // Only people I trust can make a message wait for an app update, and
        // only a few, for a few days: a modified app can't park junk on my
        // inbox for 30 days (it comes back on every connect and uses space).
        const trusted = from === this.me.pub || this.contacts.some((c) => c.pub === from && c.status === 'accepted');
        if (!trusted || Date.now() - at > UNKNOWN_WAIT_MS) return false;
        let ids = this.unknownIds.get(from);
        if (!ids) this.unknownIds.set(from, (ids = new Set()));
        if (!ids.has(id) && ids.size >= MAX_UNKNOWN_PER_SENDER) return false;
        ids.add(id);
        if (!this.unknownShown) {
          this.unknownShown = true;
          this.errorPeer = null;
          this.error = 'A message came from a newer cha7. Reload the app to read it (it waits on the server).';
        }
        return true;
      },
      contactsFrame: () => this.contactsFrame(),
      deviceId: () => this.deviceId,
      onHello: (h) => {
        this.devices = h.devices;
        if (typeof h.maxFile === 'number' && h.maxFile > 0) this.maxFile = Math.min(MAX_MEDIA_BYTES, h.maxFile);
        if (typeof h.keep === 'number' && h.keep > 0) this.retention = Math.min(RETENTION_MS, h.keep);
        this.vapid = h.vapid;
        this.otherDevices = h.devices.some((d) => d.id !== this.deviceId);
        void kvSet('otherDevices', this.otherDevices);
        void this.refreshPush();
      },
    });
  }

  get sorted(): Contact[] {
    return [...this.contacts]
      .filter((c) => c.status !== 'request')
      .sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || b.lastTs - a.lastTs);
  }
  get requests(): Contact[] {
    return [...this.contacts].filter((c) => c.status === 'request').sort((a, b) => b.lastTs - a.lastTs);
  }
  get unreadTotal(): number {
    // A muted chat still shows its own badge; it just doesn't nag from outside.
    return this.contacts.reduce((n, c) => n + (c.status === 'blocked' || c.muted ? 0 : c.unread), 0);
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

  /** "Saved Messages": a chat with my own key. Never sent anywhere; only synced to my devices. */
  isNotes(pub: string | null | undefined): boolean {
    return pub === this.me.pub;
  }

  /** The notes chat is always in the list (pinned the first time). */
  private async ensureNotes(): Promise<void> {
    const have = await getContact(this.me.pub);
    if (have) {
      // Renamed from "Saved Messages" (only the default name: a name I chose stays).
      if (have.name === 'Notes to self') await this.save({ ...have, name: NOTES_NAME });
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
    this.otherDevices = (await kvGet<boolean>('otherDevices')) === true;
    this.readReceipts = (await kvGet<boolean>(READ_RECEIPTS_KEY)) !== false;
    this.p2p.relayOnly = (await kvGet<boolean>(P2P_RELAY_ONLY_KEY)) === true;
    const ad = await kvGet<AutoDownload>(AUTO_DOWNLOAD_KEY);
    if (ad === 'small' || ad === 'never') this.autoDownload = ad;
    await this.ensureNotes();
    this.contacts = await listContacts();
    this.queued = countQueued(await this.outbox());
    await this.restorePending();
    void pruneSeen(RETENTION_MS + 2 * 24 * 3600_000).catch(() => {});
    if ((await kvGet<boolean>(REMOVED_KEY)) === true) {
      // Removed earlier: show it, never connect again.
      this.inbox.ended = true;
      this.status = 'removed';
      return;
    }
    void this.checkClock();
    this.inbox.start();
  }

  /**
   * Another device of mine forgot this one: wipe everything here (that is what
   * "Forget" means to the person who chose it) and go back to the start page,
   * which says why.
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
  /**
   * Signed requests are only accepted within 2 minutes of the server's time.
   * A device clock that is off makes every connect fail with no other hint.
   */
  private async checkClock(): Promise<void> {
    try {
      const t0 = Date.now();
      const res = await fetch('/version.json', { cache: 'no-store' });
      const server = Date.parse(res.headers.get('Date') ?? '');
      if (!Number.isFinite(server)) return;
      const skew = (t0 + Date.now()) / 2 - server; // Date has 1 s resolution
      if (Math.abs(skew) > 90_000) {
        const min = Math.round(Math.abs(skew) / 60_000);
        this.errorPeer = null;
        this.error = `This device's clock is about ${min} min ${skew > 0 ? 'fast' : 'slow'}. Set the right time, or cha7 can't connect.`;
      }
    } catch {
      // offline: nothing to compare with
    }
  }

  stop(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.p2p.dispose();
    this.inbox.stop();
  }
  /** Largest photo/audio the server accepts (admin setting, from the inbox's hello). */
  maxFile = $state(MAX_MEDIA_BYTES);
  /** How long the server keeps undelivered messages and files, in ms (admin setting, from the inbox's hello). */
  retention = $state(RETENTION_MS);

  /** Background pop-ups are on: keep the socket while the page is hidden. */
  keepAliveHidden = false;
  /** Received photos and audio: download by themselves always, only small ones, or wait for a tap. */
  autoDownload = $state<AutoDownload>('always');
  /**
   * Send read receipts (blue... green ticks) to my contacts. Off, like
   * WhatsApp: they only see "delivered", and I don't see their "read" either.
   * Kept on this device.
   */
  readReceipts = $state(true);

  /**
   * Page shown or hidden. Hidden with pop-ups off: tell the inbox this device
   * is away, so new messages are stored and pushed (a frozen phone can't ack).
   * With pop-ups on, the page itself notifies, so it stays "here".
   */
  setVisible(visible: boolean): void {
    this.inbox.setAway(!visible && !this.keepAliveHidden);
    // Going to the background (or closing): send waiting receipts now, not in 3 s.
    if (!visible && this.pending.size) {
      if (this.flushTimer) clearTimeout(this.flushTimer);
      void this.flushReceipts().catch(() => {});
    }
  }

  poke(): void {
    this.inbox.poke();
    void this.flushOutbox();
  }

  private async contactsFrame(): Promise<ClientFrame | null> {
    const all = await listContacts();
    // My own "Saved Messages" entry is no contact: the server never hears of it.
    const listed = all.filter((c) => c.status !== 'request' && c.pub !== this.me.pub);
    // A device that never had contacts (e.g. right after a restore without
    // them) must not wipe the server's accept/block list.
    if (listed.length === 0 && !(await kvGet<boolean>('contactsEverSet'))) return null;
    return {
      t: 'contacts',
      accepted: all.filter((c) => c.status === 'accepted' && c.pub !== this.me.pub).map((c) => c.pub),
      blocked: all.filter((c) => c.status === 'blocked' && c.pub !== this.me.pub).map((c) => c.pub),
    };
  }

  private async save(c: Contact): Promise<void> {
    await putContact(c);
    this.remember(c);
  }

  /** Mirrors a stored contact into the UI list. */
  private remember(c: Contact): void {
    if (c.status !== 'request' && c.pub !== this.me.pub) void kvSet('contactsEverSet', true);
    const i = this.contacts.findIndex((x) => x.pub === c.pub);
    if (i >= 0) this.contacts[i] = c;
    else this.contacts.push(c);
  }

  private blank(pub: string, name: string, status: Contact['status']): Contact {
    return { pub, name: cleanName(name), alias: '', status, added: Date.now(), lastTs: 0, lastText: '', lastOut: false, unread: 0 };
  }

  /** Writes a message and mirrors it in the open chat. */
  private async store(m: Message): Promise<void> {
    await putMessage(m);
    this.mirror(m);
  }

  /** Shows a stored message in the open chat (if it belongs to the loaded window). */
  private mirror(m: Message): void {
    if (this.active !== m.peer) return;
    const i = this.messages.findIndex((x) => x.id === m.id);
    if (i >= 0) {
      this.messages[i] = m;
      return;
    }
    // Older than the loaded page (e.g. a late receipt for an old message): it
    // lives in the database; splicing it in would leave a hole in the paging.
    if (this.hasOlder && this.messages.length && m.ts < this.messages[0].ts) return;
    // Late arrivals (e.g. my own message synced from another device) go to
    // their place in time, not to the bottom.
    let at = this.messages.length;
    while (at > 0 && this.messages[at - 1].ts > m.ts) at--;
    this.messages.splice(at, 0, m);
  }

  // ---------- Incoming ----------

  private async receive(m: Incoming): Promise<void> {
    const p = m.payload;
    if (p.t === 'receipt') return this.applyReceipt(m.from, p.kind, p.ids);
    const now = Date.now();
    // Replays: the server refuses old envelopes, but don't trust it. (The
    // future side is the server's job: the message is stored with my clock.)
    if (m.ts < now - RETENTION_MS - 24 * 3600_000) return;
    if (await seenBefore(m.from, m.id)) return; // duplicate or replayed delivery
    // Side handlers first, seen marker after: if a handler fails, the
    // envelope isn't acked and comes again (handlers are idempotent).
    if (p.t === 'sync') {
      if (m.from === this.me.pub) await this.applySync(p); // only my own key may sync
      return markSeen(m.from, m.id);
    }
    if (m.from === this.me.pub) return markSeen(m.from, m.id);
    if (p.t === 'p2p') {
      // Setting up a P2P chat. Not a message: no row, no receipt, no pop-up,
      // nothing written (not even a seen marker; the session id stops repeats).
      // Only from accepted contacts, and only fresh: one that waited on the
      // server for a device that was away is dropped (`at` is the server's
      // stamp; the sender's own clock gets the usual allowance).
      const fresh = now - m.at <= P2P_SIGNAL_TTL_MS && now - m.ts <= P2P_SIGNAL_TTL_MS + AUTH_SKEW_MS;
      if (fresh && (await getContact(m.from))?.status === 'accepted') this.p2p.onSignal(m.from, p);
      return;
    }
    if (p.t === 'hello') {
      await this.applyHello(m.from, p);
      return markSeen(m.from, m.id);
    }
    if (p.t === 'edit' || p.t === 'delete') {
      await this.applyChange(m.from, m.ts, p, m.at);
      return markSeen(m.from, m.id);
    }
    if (p.t === 'react') {
      const c = await getContact(m.from);
      // Only accepted contacts can react (a stranger's reaction is dropped).
      if (c?.status === 'accepted') await this.setReaction(m.from, p.id, 'reactThem', p.e);
      return markSeen(m.from, m.id);
    }

    let c = await getContact(m.from);
    if (c?.status === 'blocked') return markSeen(m.from, m.id);
    c ??= this.blank(m.from, p.name, 'request');
    // Accepted contacts keep the name you know them by: they can't rename
    // themselves into someone else.
    if (p.name && c.status === 'request') c.name = p.name;
    const viewing = this.active === m.from && !document.hidden;
    const accepted = c.status === 'accepted';
    // Ordered by arrival time at the SERVER (its queue key; "now" for a live
    // delivery): a sender can't backdate a message into the past, and a device
    // catching up after a while places the waiting messages where they belong
    // among my own (synced) ones, not all at the bottom.
    // No receipts to people you haven't accepted: they don't learn you're active.
    const arrived = Math.min(m.at, now);
    const msg: Message = {
      peer: m.from, id: m.id, out: false, ts: arrived, sts: m.ts, rcv: now,
      ...(p.fwd ? { fwd: true } : {}),
      status: viewing && accepted ? 'seen' : 'received',
      ...(p.t === 'text'
        ? { kind: 'text' as const, text: p.text }
        : { kind: p.kind, text: p.caption ?? '', media: this.metaFrom(p) }),
      ...(p.reply ? { reply: p.reply } : {}),
    };
    // Message and its seen marker in one transaction: both or neither.
    c.lastTs = Math.max(c.lastTs, arrived);
    c.lastText = preview(msg).slice(0, 120);
    c.lastOut = false;
    if (!viewing) c.unread++;
    // Message, seen marker and chat entry: one transaction, all or nothing.
    await putMessageSeen(msg, { ...c });
    this.mirror(msg);
    this.remember({ ...c });
    if (accepted) this.queueReceipt(m.from, viewing ? 'read' : 'delivered', m.id);
    // Photos and audio from contacts download by themselves; requests wait for a tap.
    if (msg.media && accepted && this.autoOk(msg.media)) void this.fetchMedia(msg);
    if (document.hidden && !c.muted) {
      // Strangers don't get to choose what pops up on your screen.
      if (accepted) this.onNotify?.(displayName(c), preview(msg), m.from);
      else this.onNotify?.('cha7', '', m.from);
    }
  }

  private metaFrom(p: MediaPayload): MediaMeta {
    return {
      ...p.blob, kind: p.kind, mime: p.mime, have: false,
      ...(p.w !== undefined ? { w: p.w } : {}),
      ...(p.h !== undefined ? { h: p.h } : {}),
      ...(p.dur !== undefined ? { dur: p.dur } : {}),
      ...(p.thumb ? { thumb: p.thumb } : {}),
      ...(p.fname ? { fname: p.fname } : {}),
    };
  }

  /** The other side edited or deleted one of their own messages. */
  private async applyChange(peer: string, ts: number, p: Extract<Payload, { t: 'edit' | 'delete' }>, at: number): Promise<void> {
    const c = await getContact(peer);
    if (!c || c.status === 'blocked') return;
    const orig = await getMessage(peer, p.id);
    // Only their own messages, only inside the window (by their clock: both stamps are theirs).
    if (!orig || orig.out || orig.deleted) return;
    const age = ts - (orig.sts ?? orig.ts);
    // Also by times the sender can't set: when the server got the change, after
    // the original arrived here. (A late delivery of both is never refused: the
    // original then arrived late too.) Stops a modified app backdating its stamps.
    const realAge = at - orig.ts;
    if (p.t === 'edit') {
      const max = EDIT_WINDOW_MS + WINDOW_SLACK_MS;
      if (age > max || realAge > max || (!p.text && orig.kind !== 'image' && orig.kind !== 'audio')) return;
      await this.store({ ...orig, text: p.text, edited: Date.now() });
    } else {
      const max = DELETE_WINDOW_MS + WINDOW_SLACK_MS;
      if (age > max || realAge > max) return;
      await this.wipeMessage(orig);
    }
    await this.refreshLast(peer);
  }

  // ---------- Self-sync between my devices ----------

  /** Queues a sync item to my own inbox if I have other devices. */
  private async syncOut(p: SyncPayload): Promise<void> {
    if (this.multi) await this.queueControl(this.me.pub, p);
  }

  private async applySync(p: SyncPayload): Promise<void> {
    const peer = p.peer;
    if (peer === this.me.pub) {
      // My notes chat: its messages and their changes sync, and the name I gave
      // it. From a `contact` op only the alias is taken: no status, no name,
      // nothing for the server. Read and remove ops don't apply to it.
      if (p.op === 'contact') {
        const c = await getContact(peer);
        if (c && c.alias !== p.alias) await this.save({ ...c, alias: p.alias });
        return;
      }
      if (p.op !== 'msg' && p.op !== 'edit' && p.op !== 'delete' && p.op !== 'react' && p.op !== 'want' && p.op !== 'ready') return;
    }
    if (p.op === 'want') {
      await this.shareFile(peer, p.id);
      return;
    }
    if (p.op === 'ready') {
      const m = await getMessage(peer, p.id);
      if (m?.media && !m.media.have && !m.deleted) void this.fetchMedia({ ...m, media: { ...m.media, error: undefined } });
      return;
    }
    if (p.op === 'react') {
      await this.setReaction(peer, p.id, 'reactMe', p.e);
      return;
    }
    if (p.op === 'contact') {
      const c = (await getContact(peer)) ?? this.blank(peer, p.name, p.status);
      await this.save({ ...c, status: p.status, name: c.name || p.name, alias: p.alias });
      // Tell the server too (idempotent): the device that made the change may have been offline.
      if (p.status === 'accepted' || p.status === 'blocked') this.inbox.sendFrame({ t: 'contact', pub: peer, state: p.status });
      return;
    }
    if (p.op === 'remove') {
      for (const m of await listMessages(peer, 100_000)) if (m.media) await deleteMedia(m.media.id);
      await deleteMessages(peer);
      const c = await getContact(peer);
      if (c && c.status !== 'blocked') {
        await deleteContact(peer);
        this.contacts = this.contacts.filter((x) => x.pub !== peer);
      }
      if (this.active === peer) this.close();
      return;
    }
    if (p.op === 'read') {
      const c = await getContact(peer);
      if (c?.unread) await this.save({ ...c, unread: 0 });
      for (const m of await listMessages(peer, 100_000)) if (!m.out && m.status === 'received') await this.store({ ...m, status: 'seen' });
      return;
    }
    if (p.op === 'msg') {
      const existing = await getMessage(peer, p.msg.id);
      if (existing) {
        // My own copy: tell my inbox this device has the file.
        if (existing.media?.have) this.inbox.sendFrame({ t: 'blobdone', id: existing.media.id });
        return;
      }
      const c = (await getContact(peer)) ?? this.blank(peer, '', 'accepted');
      const msg: Message = {
        // Its clock may run ahead of mine: never place it in my future.
        peer, id: p.msg.id, out: true, kind: p.msg.kind, text: p.msg.text, ts: Math.min(p.msg.ts, Date.now()), status: 'sent',
        ...(p.msg.fwd ? { fwd: true } : {}),
        ...(p.msg.reply ? { reply: p.msg.reply } : {}),
        ...(p.msg.media
          ? { media: { ...this.metaFrom({ ...p.msg.media, t: 'media', name: '' } as MediaPayload), uploaded: true } }
          : {}),
      };
      await this.store(msg);
      await this.save({ ...c, lastTs: Math.max(c.lastTs, msg.ts), lastText: preview(msg).slice(0, 120), lastOut: true });
      if (msg.media && this.autoOk(msg.media)) void this.fetchMedia(msg);
      return;
    }
    const orig = await getMessage(peer, p.id);
    if (!orig || !orig.out) return;
    if (p.op === 'edit') await this.store({ ...orig, text: p.text, edited: Date.now() });
    else await this.wipeMessage(orig);
    await this.refreshLast(peer);
  }

  private async syncContact(pub: string): Promise<void> {
    const c = await getContact(pub);
    if (c && c.status !== 'request') {
      await this.syncOut({ t: 'sync', op: 'contact', peer: pub, status: c.status, name: c.name, alias: c.alias });
    }
  }

  // ---------- Push ----------

  /** Re-registers this device's push endpoint after each connect (it can change). */
  private async refreshPush(): Promise<void> {
    if (!this.vapid || !pushSupported() || !(await pushWanted()) || Notification.permission !== 'granted') return;
    try {
      this.inbox.sendFrame({ t: 'push', endpoint: await subscribePush(this.vapid) });
    } catch {
      // Push service unreachable: try again next connect.
    }
  }

  setPush(endpoint: string | null): void {
    this.inbox.sendFrame({ t: 'push', endpoint });
  }

  unlinkDevice(id: string): void {
    if (id !== this.deviceId) this.inbox.sendFrame({ t: 'unlink', id });
  }

  /** Turns a message into a "deleted" placeholder and drops its media. */
  private async wipeMessage(m: Message): Promise<void> {
    if (m.media) {
      await deleteMedia(m.media.id);
      if (!m.out && !m.media.have) this.inbox.sendFrame({ t: 'blobdone', id: m.media.id });
      this.dropUrl(m.media.id);
    }
    // Reactions go with the message: a pill on a placeholder couldn't be taken back.
    const { media: _m, reply: _r, edited: _e, reactMe: _rm, reactThem: _rt, ...rest } = m;
    await this.store({ ...rest, text: '', deleted: true });
  }

  /** Recomputes the chat-list preview from the newest message. */
  private async refreshLast(peer: string): Promise<void> {
    const c = await getContact(peer);
    if (!c) return;
    const all = await listMessages(peer, 1);
    const last = all[all.length - 1];
    await this.save({ ...c, lastText: last ? preview(last).slice(0, 120) : '', lastOut: last?.out ?? false });
  }

  private async applyReceipt(peer: string, kind: 'delivered' | 'read', ids: string[]): Promise<void> {
    for (const id of ids) {
      const msg = await getMessage(peer, id);
      if (!msg || !msg.out || RANK[msg.status] >= RANK[kind]) continue;
      await this.setStatus(msg, kind);
    }
  }

  async setP2pRelayOnly(on: boolean): Promise<void> {
    // An open (or opening) P2P chat was set up the old way: turning it on ends it.
    if (on && !this.p2p.relayOnly && this.p2p.session) this.p2p.end();
    this.p2p.relayOnly = on;
    await kvSet(P2P_RELAY_ONLY_KEY, on);
  }

  async setReadReceipts(on: boolean): Promise<void> {
    this.readReceipts = on;
    await kvSet(READ_RECEIPTS_KEY, on);
  }

  private queueReceipt(peer: string, kind: 'delivered' | 'read', id: string): void {
    // Read receipts off: a message seen as it arrives still says "delivered".
    if (kind === 'read' && !this.readReceipts) kind = 'delivered';
    let p = this.pending.get(peer);
    if (!p) this.pending.set(peer, (p = { delivered: new Set(), read: new Set() }));
    p[kind].add(id);
    if (kind === 'read') p.delivered.delete(id);
    this.savePending();
    this.flushTimer ??= setTimeout(() => void this.flushReceipts().catch(() => {}), RECEIPT_DELAY_MS);
  }

  /**
   * Waiting receipts are saved at once: the messages are already marked seen
   * here, so a receipt lost with the app (killed within the 3 s wait) would
   * never be sent. The next start puts them back in the queue.
   */
  private savePending(): void {
    const rows = [...this.pending].map(([peer, p]) => [peer, [...p.delivered], [...p.read]] as const);
    this.pendingSave = this.pendingSave
      .then(() => (rows.length ? kvSet(PENDING_RECEIPTS_KEY, rows) : kvDel(PENDING_RECEIPTS_KEY)))
      .catch(() => {});
  }

  private async restorePending(): Promise<void> {
    const rows = await kvGet<[string, string[], string[]][]>(PENDING_RECEIPTS_KEY);
    if (!Array.isArray(rows)) return;
    for (const r of rows) {
      if (!Array.isArray(r) || typeof r[0] !== 'string' || !Array.isArray(r[1]) || !Array.isArray(r[2])) continue;
      for (const id of r[1]) if (typeof id === 'string') this.queueReceipt(r[0], 'delivered', id);
      for (const id of r[2]) if (typeof id === 'string') this.queueReceipt(r[0], 'read', id);
    }
  }

  private async flushReceipts(): Promise<void> {
    this.flushTimer = null;
    if (!this.pending.size) return;
    await this.queueReceipts();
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
    const batch = [...this.pending].filter(([peer]) => !only || peer === only);
    if (!batch.length) return;
    for (const [peer] of batch) this.pending.delete(peer);
    for (const [peer, p] of batch) {
      for (const kind of ['delivered', 'read'] as const) {
        const ids = [...p[kind]];
        for (let i = 0; i < ids.length; i += MAX_RECEIPT_IDS) {
          const chunk = ids.slice(i, i + MAX_RECEIPT_IDS);
          await this.mutateOutbox((k) => [...k, receiptKey(peer, kind, chunk)]);
        }
      }
    }
    this.savePending(); // in the outbox now (a crash in between only sends one twice)
  }

  /** Marks messages in the open chat as read and tells the sender. */
  private async readAll(pub: string): Promise<void> {
    const c = await getContact(pub);
    if (!c || document.hidden) return;
    if (c.unread) {
      await this.save({ ...c, unread: 0 });
      await this.syncOut({ t: 'sync', op: 'read', peer: pub });
    }
    if (c.status !== 'accepted') return;
    // Unread rows can be older than the loaded page: mark them in the database.
    const ids = c.unread || this.messages.some((m) => !m.out && m.status === 'received') ? await markAllSeen(pub) : [];
    if (!ids.length) return;
    const set = new Set(ids);
    for (let i = 0; i < this.messages.length; i++) {
      if (set.has(this.messages[i].id)) this.messages[i] = { ...this.messages[i], status: 'seen' };
    }
    // Read receipts off: they already got "delivered" when it arrived.
    if (!this.readReceipts) return;
    for (const id of ids) this.queueReceipt(pub, 'read', id);
  }

  // ---------- Media ----------

  /** May this photo/audio download without a tap (Settings › General › Photos and audio)? */
  autoOk(media: MediaMeta): boolean {
    return this.autoDownload === 'always' || (this.autoDownload === 'small' && media.size <= SMALL_MEDIA_BYTES);
  }

  async setAutoDownload(v: AutoDownload): Promise<void> {
    this.autoDownload = v;
    await kvSet(AUTO_DOWNLOAD_KEY, v);
  }

  /** Downloads, decrypts and stores a received photo/audio, then frees the server copy. */
  async fetchMedia(msg: Message): Promise<void> {
    const ref = msg.media;
    if (!ref || ref.have || this.downloading.has(ref.id)) return;
    this.downloading.add(ref.id);
    try {
      const bytes = await downloadFile(this.me, ref);
      await putMedia(ref.id, new Blob([bytes as Uint8Array<ArrayBuffer>], { type: ref.mime }));
      const now = await getMessage(msg.peer, msg.id);
      if (!now || now.deleted || !now.media) {
        // The row was deleted (or cleared) while the download ran: keep nothing.
        await deleteMedia(ref.id);
        this.inbox.sendFrame({ t: 'blobdone', id: ref.id });
        return;
      }
      await this.store({ ...now, media: { ...now.media, have: true, error: undefined, asked: undefined } });
      this.inbox.sendFrame({ t: 'blobdone', id: ref.id });
    } catch (err) {
      const now = await getMessage(msg.peer, msg.id);
      if (now?.media && !now.deleted) {
        await this.store({ ...now, media: { ...now.media, error: err instanceof Error ? err.message : 'Download failed.' } });
      }
    } finally {
      this.downloading.delete(ref.id);
    }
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
    await this.store({ ...now, media: { ...now.media, error: undefined, asked: Date.now() } });
    await this.syncOut({ t: 'sync', op: 'want', peer: msg.peer, id: msg.id });
  }

  /** Another device of mine wants this message's file: upload my copy to my inbox again (same key, same chunks). */
  private async shareFile(peer: string, id: string): Promise<void> {
    const m = await getMessage(peer, id);
    if (!m?.media?.have || m.deleted || this.inbox.ended) return;
    const data = await getMedia(m.media.id);
    if (!data) return;
    const bytes = new Uint8Array(await data.arrayBuffer());
    if (bytes.length !== m.media.size) return; // not the file the message names
    try {
      await uploadChunks(this.me, this.me.pub, m.media, encryptChunks(m.media, bytes));
    } catch {
      return; // server full or busy: the asking device can ask again
    }
    // This device has it: only the devices without it hold the server copy.
    this.inbox.sendFrame({ t: 'blobdone', id: m.media.id });
    await this.syncOut({ t: 'sync', op: 'ready', peer, id });
  }

  /** After reconnecting: retry downloads in the open chat that never finished. */
  private async retryDownloads(): Promise<void> {
    const c = this.activeContact;
    if (!c || c.status !== 'accepted') return;
    for (const m of this.messages) {
      if (m.media && !m.media.have && !m.deleted && !m.media.error && this.autoOk(m.media)) void this.fetchMedia(m);
    }
  }

  /** Object URL for a stored photo/audio, or null if not downloaded yet. */
  async mediaUrl(id: string): Promise<string | null> {
    const hit = this.urls.get(id);
    if (hit) return hit;
    const data = await getMedia(id);
    if (!data) return null;
    const url = URL.createObjectURL(data);
    this.urls.set(id, url);
    return url;
  }

  private dropUrl(id: string): void {
    const u = this.urls.get(id);
    if (u) URL.revokeObjectURL(u);
    this.urls.delete(id);
  }

  // ---------- Contacts ----------

  /** Adds (or re-accepts) a contact from their link or key. Returns the pub. */
  async add(pubIn: string, name: string): Promise<string> {
    const pub = canonB64url(pubIn, 32);
    if (!pub) throw new Error('That is not a valid contact key.');
    if (pub === this.me.pub) throw new Error("That's your own link.");
    const existing = await getContact(pub);
    const c = existing ?? this.blank(pub, name, 'accepted');
    c.status = 'accepted';
    if (!c.name && name) c.name = cleanName(name);
    await this.save({ ...c });
    this.inbox.sendFrame({ t: 'contact', pub, state: 'accepted' });
    await this.syncContact(pub);
    return pub;
  }

  async accept(pub: string): Promise<void> {
    const c = await getContact(pub);
    if (!c) return;
    await this.save({ ...c, status: 'accepted' });
    this.inbox.sendFrame({ t: 'contact', pub, state: 'accepted' });
    await this.syncContact(pub);
    if (this.active === pub) {
      await this.readAll(pub);
      void this.retryDownloads();
    }
  }

  async block(pub: string): Promise<void> {
    const c = (await getContact(pub)) ?? this.blank(pub, '', 'blocked');
    await this.save({ ...c, status: 'blocked', unread: 0 });
    this.dropP2p(pub);
    this.inbox.sendFrame({ t: 'contact', pub, state: 'blocked' });
    await this.syncContact(pub);
  }

  /** May a P2P chat be started with this contact? Accepted contacts only, never my notes. */
  canP2p(c: Contact | undefined): boolean {
    return !!c && c.status === 'accepted' && !this.isNotes(c.pub) && this.status !== 'removed' && p2pSupported();
  }

  /** Blocked or removed: an open P2P chat with them ends, a waiting request goes. */
  private dropP2p(pub: string): void {
    if (this.p2p.session?.peer === pub) this.p2p.end();
    this.p2p.dropOffer(pub);
    delete this.p2p.notes[pub];
  }

  async unblock(pub: string): Promise<void> {
    const c = await getContact(pub);
    if (!c) return;
    await this.save({ ...c, status: 'accepted' });
    this.inbox.sendFrame({ t: 'contact', pub, state: 'accepted' });
    await this.syncContact(pub);
  }

  async rename(pub: string, alias: string): Promise<void> {
    const c = await getContact(pub);
    if (!c) return;
    await this.save({ ...c, alias: cleanName(alias) });
    await this.syncContact(pub);
  }

  /** Pins the chat above the rest of the list (this device only). */
  async setPinned(pub: string, pinned: boolean): Promise<void> {
    const c = await getContact(pub);
    if (c) await this.save({ ...c, pinned });
  }

  /** Mutes a chat: no notifications, and it stops counting in the badge (this device only). */
  async setMuted(pub: string, muted: boolean): Promise<void> {
    const c = await getContact(pub);
    if (c) await this.save({ ...c, muted });
  }

  /**
   * Deletes the messages and their files, keeps the contact. Queued sends for
   * this chat are dropped too, so nothing leaks out after "clearing". Pending
   * receipts and edit/delete notices still go out: those describe messages the
   * other side already has.
   */
  async clearHistory(pub: string): Promise<void> {
    for (const m of await listMessages(pub, 100_000)) {
      if (m.media) {
        await deleteMedia(m.media.id);
        if (!m.out && !m.media.have) this.inbox.sendFrame({ t: 'blobdone', id: m.media.id });
        this.dropUrl(m.media.id);
      }
    }
    await deleteMessages(pub);
    // Queued sends to them, and queued sync copies of those sends for my other devices.
    const drop = new Set((await this.outbox()).filter((k) => k.startsWith(`${pub} `)));
    for (const k of await this.outbox()) {
      const parts = k.split(' ');
      if (parts[0] !== 'ctrl' || parts[1] !== this.me.pub) continue;
      const item = await kvGet<{ payload: Payload }>(`ctrl:${parts[2]}`);
      const pl = item?.payload;
      if (pl?.t === 'sync' && pl.op === 'msg' && pl.peer === pub) {
        drop.add(k);
        await kvDel(`ctrl:${parts[2]}`);
      }
    }
    if (drop.size) await this.mutateOutbox((k) => k.filter((x) => !drop.has(x)));
    void kvDel(`scroll:${pub}`);
    const c = await getContact(pub);
    if (c) await this.save({ ...c, lastText: '', lastTs: 0, lastOut: false, unread: 0 });
    if (this.active === pub) {
      this.messages = [];
      this.hasOlder = false;
      this.unreadFrom = null;
    }
  }

  /** Deletes the chat history and the contact. A blocked contact stays blocked. */
  async remove(pub: string): Promise<void> {
    if (this.isNotes(pub)) return this.clearHistory(pub); // the notes chat stays
    this.dropP2p(pub);
    for (const m of await listMessages(pub, 100_000)) {
      if (m.media) {
        await deleteMedia(m.media.id);
        if (!m.out && !m.media.have) this.inbox.sendFrame({ t: 'blobdone', id: m.media.id });
      }
    }
    await deleteMessages(pub);
    const c = await getContact(pub);
    if (c?.status === 'blocked') {
      await this.save({ ...c, lastText: '', lastTs: 0, lastOut: false, unread: 0 });
    } else {
      await deleteContact(pub);
      this.contacts = this.contacts.filter((x) => x.pub !== pub);
      this.inbox.sendFrame({ t: 'contact', pub, state: null });
    }
    await this.syncOut({ t: 'sync', op: 'remove', peer: pub });
    void kvDel(`draft:${pub}`);
    void kvDel(`scroll:${pub}`);
    if (this.active === pub) this.close();
  }

  // ---------- Chat view ----------

  async open(pub: string): Promise<void> {
    this.active = pub;
    this.unreadFrom = null;
    this.hasOlder = false;
    // One extra row tells us whether anything is older than this window.
    const page = await listMessages(pub, HISTORY_PAGE + 1);
    this.hasOlder = page.length > HISTORY_PAGE;
    this.messages = this.hasOlder ? page.slice(page.length - HISTORY_PAGE) : page;
    this.unreadFrom = this.messages.find((m) => !m.out && m.status === 'received')?.id ?? null;
    await this.readAll(pub);
    void this.retryDownloads();
  }

  /** Prepends the previous page of history. Returns how many messages were added. */
  async loadOlder(): Promise<number> {
    const pub = this.active;
    const first = this.messages[0];
    if (!pub || !first || !this.hasOlder || this.loadingOlder) return 0;
    this.loadingOlder = true;
    try {
      const page = await listMessagesBefore(pub, { ts: first.ts, id: first.id }, HISTORY_PAGE + 1);
      const more = page.length > HISTORY_PAGE;
      const add = more ? page.slice(page.length - HISTORY_PAGE) : page;
      if (!add.length) {
        if (this.active === pub) this.hasOlder = false;
        return 0;
      }
      if (this.active !== pub) return 0; // the user switched chats while loading
      this.hasOlder = more;
      this.messages = [...add, ...this.messages];
      return add.length;
    } finally {
      this.loadingOlder = false;
    }
  }

  close(): void {
    this.active = null;
    this.messages = [];
    this.hasOlder = false;
    this.loadingOlder = false;
    this.unreadFrom = null;
    for (const u of this.urls.values()) URL.revokeObjectURL(u);
    this.urls.clear();
  }

  async markRead(): Promise<void> {
    if (this.active) await this.readAll(this.active);
  }

  // ---------- Reply, edit, delete ----------

  quoteOf(m: Message): Quote {
    return {
      id: m.id,
      author: m.out ? this.me.pub : m.peer,
      kind: m.kind === 'image' || m.kind === 'audio' ? m.kind : 'text',
      snippet: preview(m).slice(0, MAX_SNIPPET_CHARS),
    };
  }

  isMine = (pub: string) => pub === this.me.pub;

  /**
   * Imports a WhatsApp or Telegram export into the chat with `peer`. Only on
   * this device: nothing is sent to the server or the contact. `me` is the
   * export's sender id that is me. Ids come from the content, so importing
   * the same file again adds nothing twice. Photos inside a zip are kept like
   * received ones; anything the export left out becomes a short note.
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
    let added = 0;
    let skipped = 0;
    for (let i = 0; i < chat.msgs.length; i++) {
      const r = chat.msgs[i];
      onProgress?.(i, chat.msgs.length);
      if (await getMessage(peer, ids[i])) {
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
        peer, id: ids[i], out, kind, text, ts: r.ts,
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
    if (this.active === peer) await this.open(peer);
    return { added, skipped };
  }

  canEdit(m: Message): boolean {
    return m.out && !m.deleted && !m.imported && Date.now() - m.ts <= EDIT_WINDOW_MS;
  }

  canDeleteForAll(m: Message): boolean {
    return m.out && !m.deleted && !m.imported && Date.now() - m.ts <= DELETE_WINDOW_MS;
  }

  async edit(m: Message, text: string): Promise<void> {
    if (!this.canEdit(m)) throw new Error('Messages can only be edited for 15 minutes.');
    const t = text.trim();
    const limit = m.media ? MAX_CAPTION_BYTES : MAX_TEXT_BYTES;
    if (utf8(t).length > limit) throw new Error(m.media ? 'Caption is over 2 KB.' : 'Message is over 10 KB.');
    if (!t && m.kind !== 'image' && m.kind !== 'audio') throw new Error('Message is empty.');
    const updated = { ...m, text: t, edited: Date.now() };
    await this.store(updated);
    await this.refreshLast(m.peer);
    // Not sent yet: the queued message simply goes out with the new text.
    await this.syncOut({ t: 'sync', op: 'edit', peer: m.peer, id: m.id, text: t });
    if (m.status === 'sending' || m.status === 'failed' || this.isNotes(m.peer)) return;
    await this.queueControl(m.peer, { t: 'edit', id: m.id, text: t });
  }

  /**
   * Reacts to a message (mine or theirs) with one of the six reactions;
   * the same one again takes it back. Goes to the other side and my devices.
   */
  async react(m: Message, e: Reaction): Promise<void> {
    if (m.deleted || m.imported) return; // an imported message exists only here
    const cur = (await getMessage(m.peer, m.id)) ?? m;
    const next: Reaction | '' = cur.reactMe === e ? '' : e;
    await this.setReaction(m.peer, m.id, 'reactMe', next);
    // My own message that hasn't gone out yet (sending or failed): nobody has
    // it, so a reaction now would point at nothing and be dropped. It is sent
    // right after the message itself (see prepareOutbox), also after a retry.
    if (cur.out && (cur.status === 'sending' || cur.status === 'failed')) return;
    await this.sendReaction(m.peer, m.id, next);
  }

  /** Tells my other devices and (accepted contacts only) the other side about my reaction. */
  private async sendReaction(peer: string, id: string, e: Reaction | ''): Promise<void> {
    await this.syncOut({ t: 'sync', op: 'react', peer, id, e });
    const c = await getContact(peer);
    if (c?.status !== 'accepted' || this.isNotes(peer)) return; // a message request or my notes: only here
    await this.queueControl(peer, { t: 'react', id, e });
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
  }

  /**
   * Stars or unstars a message. Local only: nothing is sent, so the other side
   * and my other devices never learn about it.
   */
  async setStarred(m: Message, on: boolean): Promise<void> {
    const cur = (await getMessage(m.peer, m.id)) ?? m;
    if (on) {
      await this.store({ ...cur, starred: true });
    } else {
      const { starred: _s, ...rest } = cur;
      await this.store(rest);
    }
  }

  /** Starred messages with this peer, newest first, over the whole history. */
  starred(peer: string): Promise<Message[]> {
    return listStarred(peer);
  }

  async deleteForMe(m: Message): Promise<void> {
    await this.removeLocal(m);
    this.messages = this.messages.filter((x) => x.id !== m.id);
    await this.refreshLast(m.peer);
  }

  /** Deletes several messages from this device in one go (selection mode). */
  async deleteManyForMe(ms: Message[]): Promise<void> {
    const peer = ms[0]?.peer;
    if (!peer) return;
    const ids = new Set(ms.map((m) => m.id));
    for (const m of ms) await this.removeLocal(m);
    this.messages = this.messages.filter((x) => !ids.has(x.id));
    await this.refreshLast(peer);
  }

  /** Removes one message's files, row and queued send, leaving the UI list alone. */
  private async removeLocal(m: Message): Promise<void> {
    if (m.media) {
      await deleteMedia(m.media.id);
      if (!m.out && !m.media.have) this.inbox.sendFrame({ t: 'blobdone', id: m.media.id });
      this.dropUrl(m.media.id);
    }
    await deleteMessage(m.peer, m.id);
    await this.dropFromOutbox(messageKey(m.peer, m.id));
  }

  async deleteForEveryone(m: Message): Promise<void> {
    if (!this.canDeleteForAll(m)) throw new Error('Messages can only be deleted for everyone within 2 days.');
    const unsent = m.status === 'sending' || m.status === 'failed';
    await this.wipeMessage(m);
    await this.refreshLast(m.peer);
    if (unsent) await this.dropFromOutbox(messageKey(m.peer, m.id));
    else if (!this.isNotes(m.peer)) await this.queueControl(m.peer, { t: 'delete', id: m.id });
    await this.syncOut({ t: 'sync', op: 'delete', peer: m.peer, id: m.id });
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
    this.queued = countQueued(next);
  }

  private async queueControl(peer: string, payload: Payload, flush = true): Promise<void> {
    const id = toB64url(randomBytes(16));
    // A reaction replaces one for the same message that is still waiting here
    // (tapping through the row offline, or on and off again): one message goes
    // out, with the last choice. Same for the sync copy to my own inbox.
    const stale: { key: string; id: string }[] = [];
    if (payload.t === 'react' || (payload.t === 'sync' && payload.op === 'react')) {
      for (const key of await this.outbox()) {
        const e = parseOutboxKey(key);
        if (e?.type !== 'ctrl' || e.peer !== peer) continue;
        const old = await kvGet<{ payload: Payload }>(`ctrl:${e.id}`);
        if (replacesQueued(payload, old?.payload)) stale.push({ key, id: e.id });
      }
    }
    // Plain copy: payload parts may come from Svelte state (proxies cannot be cloned into IndexedDB).
    await kvSet(`ctrl:${id}`, { payload: JSON.parse(JSON.stringify(payload)) as Payload, ts: Date.now() });
    const drop = new Set(stale.map((x) => x.key));
    await this.mutateOutbox((k) => [...(drop.size ? k.filter((x) => !drop.has(x)) : k), ctrlKey(peer, id)]);
    // (One already on its way in a running flush still arrives, before this one.)
    for (const x of stale) await kvDel(`ctrl:${x.id}`);
    if (flush) await this.flushOutbox();
  }

  /** My other devices need the file too: upload a copy to my own inbox. */
  private async uploadSelfCopy(p: Payload): Promise<void> {
    if (p.t !== 'sync' || p.op !== 'msg' || !p.msg.media) return;
    const ref = p.msg.media.blob;
    const data = await getMedia(ref.id);
    if (!data || this.inbox.ended) return;
    await uploadChunks(this.me, this.me.pub, ref, encryptChunks(ref, new Uint8Array(await data.arrayBuffer())));
    // This device already has the file: count it as done, or the copy would wait
    // 30 days for an ack this device never sends (it doesn't receive its own sync).
    this.inbox.sendFrame({ t: 'blobdone', id: ref.id });
  }

  /** Makes sure the contact is accepted (replying accepts a request). */
  private async ready(pub: string): Promise<Contact> {
    let c = await getContact(pub);
    if (c?.status === 'blocked') throw new Error('Unblock this contact to send messages.');
    if (!c || c.status !== 'accepted') {
      await this.add(pub, c?.name ?? '');
      c = await getContact(pub);
    }
    return c!;
  }

  private async enqueue(c: Contact, msg: Message): Promise<void> {
    const notes = this.isNotes(msg.peer);
    // A note is done at once: nothing is sent, my other devices get the sync copy.
    if (notes) msg = { ...msg, status: 'sent', ...(msg.media ? { media: { ...msg.media, uploaded: true } } : {}) };
    await this.store(msg);
    if (!notes) {
      await this.queueReceipts(msg.peer); // ride along with this message
      await this.mutateOutbox((k) => [...k, messageKey(msg.peer, msg.id)]);
    }
    if (this.multi) {
      const md = msg.media;
      await this.queueControl(
        this.me.pub,
        {
          t: 'sync', op: 'msg', peer: msg.peer,
          msg: {
            id: msg.id, ts: msg.ts, kind: msg.kind ?? 'text', text: msg.text,
            ...(msg.fwd ? { fwd: true as const } : {}),
            ...(msg.reply ? { reply: msg.reply } : {}),
            ...(md
              ? {
                  media: {
                    kind: md.kind, mime: md.mime, blob: { id: md.id, key: md.key, nb: md.nb, n: md.n, size: md.size },
                    ...(md.w ? { w: md.w } : {}), ...(md.h ? { h: md.h } : {}), ...(md.dur ? { dur: md.dur } : {}),
                    ...(md.thumb ? { thumb: md.thumb } : {}), ...(md.fname ? { fname: md.fname } : {}),
                  },
                }
              : {}),
          },
        },
        false,
      );
    }
    await this.save({ ...c, lastTs: msg.ts, lastText: preview(msg).slice(0, 120), lastOut: true });
    await this.flushOutbox();
  }

  /** New member: tell my inviter who I am (their app adds me back, see applyHello). */
  async sendHello(pub: string, proof: string): Promise<void> {
    await this.queueControl(pub, { t: 'hello', name: this.me.name, inv: proof });
  }

  /**
   * Someone joined with one of my invites: add them as a contact. Only a
   * proof from an invite this device created counts; anything else is
   * dropped silently (a stranger can't use "hello" to skip the request list).
   */
  private async applyHello(from: string, p: HelloPayload): Promise<void> {
    const mine = (await kvGet<MyInvites>(MY_INVITES_KEY)) ?? {};
    if (!(mine[p.inv] > Date.now())) return;
    await kvUpdate<MyInvites>(MY_INVITES_KEY, (m) => {
      const next = { ...(m ?? {}) };
      delete next[p.inv]; // single use
      return next;
    });
    const existing = await getContact(from);
    if (existing?.status === 'blocked') return;
    const c = existing ?? this.blank(from, p.name, 'accepted');
    if (c.status === 'request' || !c.name) c.name = p.name;
    c.status = 'accepted';
    c.lastTs = Math.max(c.lastTs, Date.now());
    c.lastText = 'Joined with your invite';
    c.lastOut = false;
    await this.save({ ...c });
    this.inbox.sendFrame({ t: 'contact', pub: from, state: 'accepted' });
    await this.syncContact(from);
    if (document.hidden && !c.muted) this.onNotify?.(displayName(c), 'Joined with your invite', from);
  }

  async send(pub: string, text: string, reply?: Quote, fwd = false): Promise<void> {
    if (utf8(text).length > MAX_TEXT_BYTES) throw new Error('Message is over 10 KB.');
    const c = await this.ready(pub);
    await this.enqueue(c, {
      peer: pub, id: toB64url(randomBytes(16)), out: true, kind: 'text', text, ts: Date.now(), status: 'sending',
      ...(reply ? { reply } : {}),
      ...(fwd ? { fwd: true } : {}),
    });
  }

  async sendMedia(pub: string, a: Attachment, caption: string, reply?: Quote, fwd = false): Promise<void> {
    // Checked here: an over-long caption would be refused by the other app after "sent".
    if (utf8(caption).length > MAX_CAPTION_BYTES) throw new Error('Caption is over 2 KB.');
    const c = await this.ready(pub);
    const ref = newBlobRef(a.data.size);
    await putMedia(ref.id, a.data);
    const media: MediaMeta = {
      ...ref, kind: a.kind, mime: a.mime, have: true, uploaded: false,
      ...(a.w ? { w: a.w } : {}), ...(a.h ? { h: a.h } : {}), ...(a.dur ? { dur: a.dur } : {}),
      ...(a.thumb ? { thumb: a.thumb } : {}), ...(a.fname ? { fname: a.fname } : {}),
    };
    await this.enqueue(c, {
      peer: pub, id: toB64url(randomBytes(16)), out: true, kind: a.kind, text: caption.trim(), media,
      ts: Date.now(), status: 'sending', ...(reply ? { reply } : {}), ...(fwd ? { fwd: true } : {}),
    });
  }

  /**
   * Forwards a message to another chat (or my notes): the same text, or the
   * same photo / audio from this device, marked "Forwarded". Who wrote it is
   * not sent along. Media must be on this device (loaded) to be forwarded.
   */
  async forward(m: Message, pub: string): Promise<void> {
    if (m.deleted) throw new Error('That message was deleted.');
    if (m.media) {
      const data = m.media.have ? await getMedia(m.media.id) : null;
      if (!data) throw new Error('Load the photo or audio first, then forward it.');
      const md = m.media;
      await this.sendMedia(
        pub,
        {
          kind: md.kind, data, mime: md.mime,
          ...(md.w ? { w: md.w } : {}), ...(md.h ? { h: md.h } : {}), ...(md.dur ? { dur: md.dur } : {}),
          ...(md.thumb ? { thumb: md.thumb } : {}), ...(md.fname ? { fname: md.fname } : {}),
        },
        m.text,
        undefined,
        true,
      );
      return;
    }
    await this.send(pub, m.text, undefined, true);
  }

  async retry(msg: Message): Promise<void> {
    await this.setStatus(msg, 'sending');
    const key = messageKey(msg.peer, msg.id);
    await this.mutateOutbox((k) => (k.includes(key) ? k : [...k, key]));
    await this.flushOutbox();
  }

  /** Builds the wire payload for a queued message (uploading media first). */
  private async payloadFor(msg: Message): Promise<Payload> {
    const reply = msg.reply ? { reply: msg.reply } : {};
    const fwd = msg.fwd ? { fwd: true as const } : {};
    if (!msg.media) return { t: 'text', text: msg.text, name: this.me.name, ...reply, ...fwd };
    const m = msg.media;
    const ref = { id: m.id, key: m.key, nb: m.nb, n: m.n, size: m.size };
    if (!m.uploaded) {
      if (this.inbox.ended) throw new SendError('Account removed, sorry.', false, 403);
      const data = await getMedia(m.id);
      if (!data) throw new SendError('The file is no longer on this device.', false);
      await uploadChunks(this.me, msg.peer, ref, encryptChunks(ref, new Uint8Array(await data.arrayBuffer())));
      const now = (await getMessage(msg.peer, msg.id)) ?? msg;
      if (now.media) await this.store({ ...now, media: { ...now.media, uploaded: true } });
    }
    return {
      t: 'media', kind: m.kind, name: this.me.name, blob: ref, mime: m.mime,
      ...(m.w ? { w: m.w } : {}), ...(m.h ? { h: m.h } : {}), ...(m.dur ? { dur: m.dur } : {}),
      ...(m.thumb ? { thumb: m.thumb } : {}), ...(m.fname ? { fname: m.fname } : {}),
      ...(msg.text ? { caption: msg.text } : {}), ...reply, ...fwd,
    };
  }

  /**
   * Turns one outbox key into something to send, with what to do after.
   * null = nothing to send now (dropped, or waiting for its message).
   */
  private async prepareOutbox(key: string): Promise<{
    peer: string;
    out: Outgoing;
    done: () => Promise<void>;
    failed: (err: SendError) => Promise<void>;
  } | null> {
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
    if (entry.type === 'receipt') {
      return {
        peer,
        out: { id: toB64url(randomBytes(16)), ts: Date.now(), payload: { t: 'receipt', kind: entry.kind, ids: entry.ids } },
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
          report(err);
        },
      };
    }
    const id = entry.id;
    const msg = await getMessage(peer, id);
    if (!msg || msg.status !== 'sending' || msg.deleted) {
      await drop();
      return null;
    }
    return {
      peer,
      out: { id, ts: msg.ts, payload: await this.payloadFor(msg), push: true },
      done: async () => {
        // A receipt may already have arrived while the POST was in flight.
        const now = await getMessage(peer, id);
        if (now && RANK[now.status] < RANK.sent) await this.setStatus(now, 'sent');
        await drop();
        // A reaction I put on it while it was waiting goes out now, behind it
        // (queued at the end; this flush picks it up in its next round).
        if (now?.reactMe && !now.deleted) await this.sendReaction(peer, id, now.reactMe as Reaction);
      },
      failed: async (err) => {
        const m = await getMessage(peer, id);
        if (m) await this.setStatus(m, 'failed');
        await drop();
        report(err);
      },
    };
  }

  /**
   * Sends queued items oldest first; stops at the first network failure.
   * Neighbouring items for the same inbox go in one request (a backlog after
   * being offline, receipts with a reply, a photo's caption).
   */
  async flushOutbox(): Promise<void> {
    if (this.inbox.ended) return;
    if (this.flushing) {
      this.flushAgain = true;
      return;
    }
    this.flushing = true;
    try {
      do {
        this.flushAgain = false;
        // Peers whose inbox answered with a retryable server error (429 slow
        // down, 503 daily limit, any 5xx): skip them, keep sending to others.
        // Only "no network" (status 0) stops the whole flush.
        const busy = new Set<string>();
        type Prepared = NonNullable<Awaited<ReturnType<Chats['prepareOutbox']>>>;
        let run: Prepared[] = [];
        /** false = no network: stop, try again when back online. */
        const send = async (): Promise<boolean> => {
          const items = run;
          run = [];
          if (!items.length) return true;
          const peer = items[0].peer;
          let res: (SendError | null)[];
          try {
            res = await this.inbox.sendMany(peer, items.map((x) => x.out));
          } catch (e) {
            res = items.map(() => (e instanceof SendError ? e : new SendError('Send failed.', true)));
          }
          for (let k = 0; k < items.length; k++) {
            const err = res[k];
            if (!err) {
              await items[k].done();
              continue;
            }
            if (err.retryable) {
              if (err.status > 0) {
                busy.add(peer);
                continue;
              }
              return false;
            }
            await items[k].failed(err);
          }
          return true;
        };
        for (const key of await this.outbox()) {
          const peer = parseOutboxKey(key)?.peer;
          if (peer && busy.has(peer)) continue;
          // A different inbox, or a full batch: send what we have first (keeps order per inbox).
          if (run.length && (peer !== run[0].peer || run.length >= MAX_BATCH)) {
            if (!(await send())) return;
          }
          if (peer && busy.has(peer)) continue;
          let p: Prepared | null;
          try {
            p = await this.prepareOutbox(key);
          } catch (e) {
            // e.g. a media upload that failed: same rules as a failed send
            if (e instanceof SendError && !e.retryable) {
              const m = parseOutboxKey(key);
              if (m?.type === 'message') {
                const msg = await getMessage(m.peer, m.id);
                if (msg) await this.setStatus(msg, 'failed');
              }
              await this.dropFromOutbox(key);
              this.errorPeer = m?.peer ?? null;
              this.error = e.message;
              continue;
            }
            if (e instanceof SendError && e.retryable && e.status > 0 && peer) {
              busy.add(peer);
              continue;
            }
            return;
          }
          if (p) run.push(p);
        }
        if (!(await send())) return;
      } while (this.flushAgain);
    } finally {
      this.flushing = false;
      void this.scheduleRetry().catch(() => {});
    }
  }

  /**
   * Something is still queued after a flush (no network, a 5xx, an inbox that
   * said "slow down"): try again by itself, without waiting for a reconnect or
   * the next send. Nothing queued: back to the short delay.
   */
  private async scheduleRetry(): Promise<void> {
    if (this.retryTimer) return;
    if (!(await this.outbox()).length) {
      this.retryDelay = RETRY_MIN_MS;
      return;
    }
    const d = this.retryDelay;
    this.retryDelay = Math.min(RETRY_MAX_MS, d * 2);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.flushOutbox();
    }, d);
  }

  private async dropFromOutbox(key: string): Promise<void> {
    await this.mutateOutbox((k) => k.filter((x) => x !== key));
  }

  private async setStatus(msg: Message, status: Message['status']): Promise<void> {
    // Re-read so a status change never overwrites a newer edit or upload flag.
    const cur = (await getMessage(msg.peer, msg.id)) ?? msg;
    await this.store({ ...cur, status });
  }
}
