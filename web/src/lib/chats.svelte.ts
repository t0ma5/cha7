// App state for contacts and chats (Svelte 5 runes). One instance per session.
// IndexedDB is the source of truth; this mirrors it for the UI and keeps the
// server's accept/block list in sync.

import {
  DELETE_WINDOW_MS,
  EDIT_WINDOW_MS,
  MAX_FUTURE_MS,
  MAX_RECEIPT_IDS,
  MAX_SNIPPET_CHARS,
  RETENTION_MS,
  cleanName,
  randomBytes,
  toB64url,
  type ClientFrame,
  type DeviceInfo,
  type MediaPayload,
  type Payload,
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
  listContacts,
  listMessages,
  markSeen,
  pruneSeen,
  putContact,
  putMedia,
  putMessage,
  seenBefore,
  type Contact,
  type MediaMeta,
  type Message,
} from './db.ts';
import type { Identity } from './identity.ts';
import { Inbox, SendError, type Incoming, type Status } from './inbox.ts';
import { downloadFile, encryptChunks, newBlobRef, uploadChunks } from './media.ts';
import { pushSupported, pushWanted, subscribePush } from './push.ts';

const RANK: Record<string, number> = { sending: 0, failed: 0, sent: 1, delivered: 2, read: 3 };
const RECEIPT_DELAY_MS = 400;
/** Slack for clock differences when checking edit/delete windows. */
const WINDOW_SLACK_MS = 60_000;

export const displayName = (c: Pick<Contact, 'alias' | 'name' | 'pub'>) =>
  c.alias || c.name || `${c.pub.slice(0, 6)}…${c.pub.slice(-4)}`;

/** One-line summary for the chat list, notifications and quotes. */
export function preview(m: Pick<Message, 'text' | 'kind' | 'media' | 'deleted'>): string {
  if (m.deleted) return 'Message deleted';
  if (m.kind === 'image') return m.text ? `Photo: ${m.text}` : 'Photo';
  if (m.kind === 'audio') return m.media?.fname ? `Audio: ${m.media.fname}` : 'Voice message';
  return m.text;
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

export class Chats {
  status = $state<Status>('connecting');
  contacts = $state<Contact[]>([]);
  /** Pub of the open chat, or null. */
  active = $state<string | null>(null);
  messages = $state<Message[]>([]);
  /** Last send error that needs the user's attention (not network trouble). */
  error = $state('');
  /** Messages written but not yet taken by the server. */
  queued = $state(0);
  /** All devices of this account (from the server), and which one this is. */
  devices = $state<DeviceInfo[]>([]);
  deviceId = '';
  /** Server's Web Push key (empty when push isn't configured). */
  vapid = $state('');

  /** Set by the UI: called for a new message while the tab is hidden. */
  onNotify: ((title: string, body: string, pub: string) => void) | null = null;

  private inbox: Inbox;
  /** Receipts waiting to be sent, batched per peer. */
  private pending = new Map<string, { delivered: Set<string>; read: Set<string> }>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private flushing = false;
  private flushAgain = false;
  /** blob id -> object URL, for the open chat. */
  private urls = new Map<string, string>();
  private downloading = new Set<string>();

  constructor(private me: Identity) {
    this.inbox = new Inbox(me, {
      onStatus: (s) => {
        this.status = s;
        if (s === 'online') {
          void this.flushOutbox();
          void this.retryDownloads();
        }
      },
      onMessage: (m) => this.receive(m),
      contactsFrame: () => this.contactsFrame(),
      deviceId: () => this.deviceId,
      onHello: (h) => {
        this.devices = h.devices;
        this.vapid = h.vapid;
        this.otherDevices = h.devices.some((d) => d.id !== this.deviceId);
        void kvSet('otherDevices', this.otherDevices);
        void this.refreshPush();
      },
    });
  }

  get sorted(): Contact[] {
    return [...this.contacts].filter((c) => c.status !== 'request').sort((a, b) => b.lastTs - a.lastTs);
  }
  get requests(): Contact[] {
    return [...this.contacts].filter((c) => c.status === 'request').sort((a, b) => b.lastTs - a.lastTs);
  }
  get unreadTotal(): number {
    return this.contacts.reduce((n, c) => n + (c.status === 'blocked' ? 0 : c.unread), 0);
  }
  get activeContact(): Contact | undefined {
    return this.contacts.find((c) => c.pub === this.active);
  }

  /** True when this account has other devices to keep in step. */
  /** Last known answer, kept across reloads: sends right after opening (before the server lists devices) still sync. */
  private otherDevices = false;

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
    this.contacts = await listContacts();
    this.queued = (await this.outbox()).length;
    void pruneSeen(RETENTION_MS + 2 * 24 * 3600_000).catch(() => {});
    this.inbox.start();
  }
  stop(): void {
    this.inbox.stop();
  }
  poke(): void {
    this.inbox.poke();
    void this.flushOutbox();
  }

  private async contactsFrame(): Promise<ClientFrame | null> {
    const all = await listContacts();
    const listed = all.filter((c) => c.status !== 'request');
    // A device that never had contacts (e.g. right after a restore without
    // them) must not wipe the server's accept/block list.
    if (listed.length === 0 && !(await kvGet<boolean>('contactsEverSet'))) return null;
    return {
      t: 'contacts',
      accepted: all.filter((c) => c.status === 'accepted').map((c) => c.pub),
      blocked: all.filter((c) => c.status === 'blocked').map((c) => c.pub),
    };
  }

  private async save(c: Contact): Promise<void> {
    await putContact(c);
    if (c.status !== 'request') void kvSet('contactsEverSet', true);
    const i = this.contacts.findIndex((x) => x.pub === c.pub);
    if (i >= 0) this.contacts[i] = c;
    else this.contacts.push(c);
  }

  private blank(pub: string, name: string, status: Contact['status']): Contact {
    return { pub, name: cleanName(name), alias: '', status, added: Date.now(), lastTs: 0, lastText: '', unread: 0 };
  }

  /** Writes a message and mirrors it in the open chat. */
  private async store(m: Message): Promise<void> {
    await putMessage(m);
    if (this.active !== m.peer) return;
    const i = this.messages.findIndex((x) => x.id === m.id);
    if (i >= 0) {
      this.messages[i] = m;
      return;
    }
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
    // Replays: the server refuses old envelopes, but don't trust it.
    if (m.ts < now - RETENTION_MS - 24 * 3600_000 || m.ts > now + MAX_FUTURE_MS) return;
    if (await seenBefore(m.from, m.id)) return; // duplicate or replayed delivery
    await markSeen(m.from, m.id);
    // Self-sync only counts when it comes from my own key (another of my devices).
    if (p.t === 'sync') return m.from === this.me.pub ? this.applySync(p) : undefined;
    if (m.from === this.me.pub) return;
    if (p.t === 'edit' || p.t === 'delete') return this.applyChange(m.from, m.ts, p);

    let c = await getContact(m.from);
    if (c?.status === 'blocked') return;
    c ??= this.blank(m.from, p.name, 'request');
    // Accepted contacts keep the name you know them by: they can't rename
    // themselves into someone else.
    if (p.name && c.status === 'request') c.name = p.name;
    const viewing = this.active === m.from && !document.hidden;
    const accepted = c.status === 'accepted';
    // Ordered by arrival time: a sender can't backdate a message into the past.
    // No receipts to people you haven't accepted: they don't learn you're active.
    const msg: Message = {
      peer: m.from, id: m.id, out: false, ts: now, sts: m.ts,
      status: viewing && accepted ? 'seen' : 'received',
      ...(p.t === 'text'
        ? { kind: 'text' as const, text: p.text }
        : { kind: p.kind, text: p.caption ?? '', media: this.metaFrom(p) }),
      ...(p.reply ? { reply: p.reply } : {}),
    };
    await this.store(msg);
    c.lastTs = Math.max(c.lastTs, now);
    c.lastText = preview(msg).slice(0, 120);
    if (!viewing) c.unread++;
    await this.save({ ...c });
    if (accepted) this.queueReceipt(m.from, viewing ? 'read' : 'delivered', m.id);
    // Photos and audio from contacts download by themselves; requests wait for a tap.
    if (msg.media && accepted) void this.fetchMedia(msg);
    if (document.hidden) {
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
  private async applyChange(peer: string, ts: number, p: Extract<Payload, { t: 'edit' | 'delete' }>): Promise<void> {
    const c = await getContact(peer);
    if (!c || c.status === 'blocked') return;
    const orig = await getMessage(peer, p.id);
    // Only their own messages, only inside the window (by their clock: both stamps are theirs).
    if (!orig || orig.out || orig.deleted) return;
    const age = ts - (orig.sts ?? orig.ts);
    if (p.t === 'edit') {
      if (age > EDIT_WINDOW_MS + WINDOW_SLACK_MS || (!p.text && orig.kind !== 'image' && orig.kind !== 'audio')) return;
      await this.store({ ...orig, text: p.text, edited: Date.now() });
    } else {
      if (age > DELETE_WINDOW_MS + WINDOW_SLACK_MS) return;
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
    if (peer === this.me.pub) return;
    if (p.op === 'contact') {
      const c = (await getContact(peer)) ?? this.blank(peer, p.name, p.status);
      await this.save({ ...c, status: p.status, name: c.name || p.name, alias: p.alias });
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
        ...(p.msg.reply ? { reply: p.msg.reply } : {}),
        ...(p.msg.media
          ? { media: { ...this.metaFrom({ ...p.msg.media, t: 'media', name: '' } as MediaPayload), uploaded: true } }
          : {}),
      };
      await this.store(msg);
      await this.save({ ...c, lastTs: Math.max(c.lastTs, msg.ts), lastText: preview(msg).slice(0, 120) });
      if (msg.media) void this.fetchMedia(msg);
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
    const { media: _m, reply: _r, edited: _e, ...rest } = m;
    await this.store({ ...rest, text: '', deleted: true });
  }

  /** Recomputes the chat-list preview from the newest message. */
  private async refreshLast(peer: string): Promise<void> {
    const c = await getContact(peer);
    if (!c) return;
    const all = await listMessages(peer, 1);
    const last = all[all.length - 1];
    await this.save({ ...c, lastText: last ? preview(last).slice(0, 120) : '' });
  }

  private async applyReceipt(peer: string, kind: 'delivered' | 'read', ids: string[]): Promise<void> {
    for (const id of ids) {
      const msg = await getMessage(peer, id);
      if (!msg || !msg.out || RANK[msg.status] >= RANK[kind]) continue;
      await this.setStatus(msg, kind);
    }
  }

  private queueReceipt(peer: string, kind: 'delivered' | 'read', id: string): void {
    let p = this.pending.get(peer);
    if (!p) this.pending.set(peer, (p = { delivered: new Set(), read: new Set() }));
    p[kind].add(id);
    if (kind === 'read') p.delivered.delete(id);
    this.flushTimer ??= setTimeout(() => this.flushReceipts(), RECEIPT_DELAY_MS);
  }

  private async flushReceipts(): Promise<void> {
    this.flushTimer = null;
    const batch = [...this.pending];
    this.pending.clear();
    for (const [peer, p] of batch) {
      for (const kind of ['delivered', 'read'] as const) {
        const ids = [...p[kind]];
        for (let i = 0; i < ids.length; i += MAX_RECEIPT_IDS) {
          const chunk = ids.slice(i, i + MAX_RECEIPT_IDS);
          // Best effort: a lost receipt only leaves a tick grey.
          await this.inbox
            .send(peer, toB64url(randomBytes(16)), Date.now(), { t: 'receipt', kind, ids: chunk })
            .catch(() => {});
        }
      }
    }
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
    for (const m of this.messages) {
      if (!m.out && m.status === 'received') {
        await this.setStatus(m, 'seen');
        this.queueReceipt(pub, 'read', m.id);
      }
    }
  }

  // ---------- Media ----------

  /** Downloads, decrypts and stores a received photo/audio, then frees the server copy. */
  async fetchMedia(msg: Message): Promise<void> {
    const ref = msg.media;
    if (!ref || ref.have || this.downloading.has(ref.id)) return;
    this.downloading.add(ref.id);
    try {
      const bytes = await downloadFile(this.me, ref);
      await putMedia(ref.id, new Blob([bytes as Uint8Array<ArrayBuffer>], { type: ref.mime }));
      const now = (await getMessage(msg.peer, msg.id)) ?? msg;
      if (now.media && !now.deleted) await this.store({ ...now, media: { ...now.media, have: true, error: undefined } });
      this.inbox.sendFrame({ t: 'blobdone', id: ref.id });
    } catch (err) {
      const now = (await getMessage(msg.peer, msg.id)) ?? msg;
      if (now.media) {
        await this.store({ ...now, media: { ...now.media, error: err instanceof Error ? err.message : 'Download failed.' } });
      }
    } finally {
      this.downloading.delete(ref.id);
    }
  }

  /** After reconnecting: retry downloads in the open chat that never finished. */
  private async retryDownloads(): Promise<void> {
    const c = this.activeContact;
    if (!c || c.status !== 'accepted') return;
    for (const m of this.messages) {
      if (m.media && !m.media.have && !m.deleted && !m.media.error) void this.fetchMedia(m);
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
  async add(pub: string, name: string): Promise<string> {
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
    this.inbox.sendFrame({ t: 'contact', pub, state: 'blocked' });
    await this.syncContact(pub);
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

  /** Deletes the chat history and the contact. A blocked contact stays blocked. */
  async remove(pub: string): Promise<void> {
    for (const m of await listMessages(pub, 100_000)) {
      if (m.media) {
        await deleteMedia(m.media.id);
        if (!m.out && !m.media.have) this.inbox.sendFrame({ t: 'blobdone', id: m.media.id });
      }
    }
    await deleteMessages(pub);
    const c = await getContact(pub);
    if (c?.status === 'blocked') {
      await this.save({ ...c, lastText: '', lastTs: 0, unread: 0 });
    } else {
      await deleteContact(pub);
      this.contacts = this.contacts.filter((x) => x.pub !== pub);
      this.inbox.sendFrame({ t: 'contact', pub, state: null });
    }
    await this.syncOut({ t: 'sync', op: 'remove', peer: pub });
    if (this.active === pub) this.close();
  }

  // ---------- Chat view ----------

  async open(pub: string): Promise<void> {
    this.active = pub;
    this.messages = await listMessages(pub);
    await this.readAll(pub);
    void this.retryDownloads();
  }

  close(): void {
    this.active = null;
    this.messages = [];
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

  canEdit(m: Message): boolean {
    return m.out && !m.deleted && Date.now() - m.ts <= EDIT_WINDOW_MS;
  }

  canDeleteForAll(m: Message): boolean {
    return m.out && !m.deleted && Date.now() - m.ts <= DELETE_WINDOW_MS;
  }

  async edit(m: Message, text: string): Promise<void> {
    if (!this.canEdit(m)) throw new Error('Messages can only be edited for 15 minutes.');
    const t = text.trim();
    if (!t && m.kind !== 'image' && m.kind !== 'audio') throw new Error('Message is empty.');
    const updated = { ...m, text: t, edited: Date.now() };
    await this.store(updated);
    await this.refreshLast(m.peer);
    // Not sent yet: the queued message simply goes out with the new text.
    await this.syncOut({ t: 'sync', op: 'edit', peer: m.peer, id: m.id, text: t });
    if (m.status === 'sending' || m.status === 'failed') return;
    await this.queueControl(m.peer, { t: 'edit', id: m.id, text: t });
  }

  async deleteForMe(m: Message): Promise<void> {
    if (m.media) {
      await deleteMedia(m.media.id);
      if (!m.out && !m.media.have) this.inbox.sendFrame({ t: 'blobdone', id: m.media.id });
      this.dropUrl(m.media.id);
    }
    await deleteMessage(m.peer, m.id);
    await this.dropFromOutbox(`${m.peer} ${m.id}`);
    this.messages = this.messages.filter((x) => x.id !== m.id);
    await this.refreshLast(m.peer);
  }

  async deleteForEveryone(m: Message): Promise<void> {
    if (!this.canDeleteForAll(m)) throw new Error('Messages can only be deleted for everyone within 2 days.');
    const unsent = m.status === 'sending' || m.status === 'failed';
    await this.wipeMessage(m);
    await this.refreshLast(m.peer);
    if (unsent) await this.dropFromOutbox(`${m.peer} ${m.id}`);
    else await this.queueControl(m.peer, { t: 'delete', id: m.id });
    await this.syncOut({ t: 'sync', op: 'delete', peer: m.peer, id: m.id });
  }

  // ---------- Sending (outbox) ----------
  // Every outgoing message goes into a persistent outbox first. The outbox is
  // flushed in order whenever we are (or come back) online, so messages
  // written offline or before a crash go out later on their own. Entries:
  //   "<peer> <id>"        a message (text or media)
  //   "ctrl <peer> <id>"   an edit/delete, payload in kv "ctrl:<id>"

  private async outbox(): Promise<string[]> {
    return (await kvGet<string[]>('outbox')) ?? [];
  }

  private obLock: Promise<unknown> = Promise.resolve();

  /** Serialized read-modify-write of the outbox list. */
  private mutateOutbox(fn: (keys: string[]) => string[]): Promise<void> {
    const run = this.obLock.then(async () => {
      const next = fn(await this.outbox());
      await kvSet('outbox', next);
      this.queued = next.filter((k) => !k.startsWith('ctrl ')).length;
    });
    this.obLock = run.catch(() => {});
    return run;
  }

  private async queueControl(peer: string, payload: Payload, flush = true): Promise<void> {
    const id = toB64url(randomBytes(16));
    // Plain copy: payload parts may come from Svelte state (proxies cannot be cloned into IndexedDB).
    await kvSet(`ctrl:${id}`, { payload: JSON.parse(JSON.stringify(payload)) as Payload, ts: Date.now() });
    await this.mutateOutbox((k) => [...k, `ctrl ${peer} ${id}`]);
    if (flush) await this.flushOutbox();
  }

  /** My other devices need the file too: upload a copy to my own inbox. */
  private async uploadSelfCopy(p: Payload): Promise<void> {
    if (p.t !== 'sync' || p.op !== 'msg' || !p.msg.media) return;
    const ref = p.msg.media.blob;
    const data = await getMedia(ref.id);
    if (!data) return;
    await uploadChunks(this.me, this.me.pub, ref, encryptChunks(ref, new Uint8Array(await data.arrayBuffer())));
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
    await this.store(msg);
    await this.mutateOutbox((k) => [...k, `${msg.peer} ${msg.id}`]);
    if (this.multi) {
      const md = msg.media;
      await this.queueControl(
        this.me.pub,
        {
          t: 'sync', op: 'msg', peer: msg.peer,
          msg: {
            id: msg.id, ts: msg.ts, kind: msg.kind ?? 'text', text: msg.text,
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
    await this.save({ ...c, lastTs: msg.ts, lastText: preview(msg).slice(0, 120) });
    await this.flushOutbox();
  }

  async send(pub: string, text: string, reply?: Quote): Promise<void> {
    const c = await this.ready(pub);
    await this.enqueue(c, {
      peer: pub, id: toB64url(randomBytes(16)), out: true, kind: 'text', text, ts: Date.now(), status: 'sending',
      ...(reply ? { reply } : {}),
    });
  }

  async sendMedia(pub: string, a: Attachment, caption: string, reply?: Quote): Promise<void> {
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
      ts: Date.now(), status: 'sending', ...(reply ? { reply } : {}),
    });
  }

  async retry(msg: Message): Promise<void> {
    await this.setStatus(msg, 'sending');
    const key = `${msg.peer} ${msg.id}`;
    await this.mutateOutbox((k) => (k.includes(key) ? k : [...k, key]));
    await this.flushOutbox();
  }

  /** Builds the wire payload for a queued message (uploading media first). */
  private async payloadFor(msg: Message): Promise<Payload> {
    const reply = msg.reply ? { reply: msg.reply } : {};
    if (!msg.media) return { t: 'text', text: msg.text, name: this.me.name, ...reply };
    const m = msg.media;
    const ref = { id: m.id, key: m.key, nb: m.nb, n: m.n, size: m.size };
    if (!m.uploaded) {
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
      ...(msg.text ? { caption: msg.text } : {}), ...reply,
    };
  }

  /** Sends queued items oldest first; stops at the first network failure. */
  async flushOutbox(): Promise<void> {
    if (this.flushing) {
      this.flushAgain = true;
      return;
    }
    this.flushing = true;
    try {
      do {
        this.flushAgain = false;
        // Peers whose inbox said "slow down": skip them, keep sending to others.
        const busy = new Set<string>();
        for (const key of await this.outbox()) {
          const parts = key.split(' ');
          const ctrl = parts[0] === 'ctrl';
          const [peer, id] = ctrl ? parts.slice(1) : parts;
          if (busy.has(peer)) continue;
          try {
            if (ctrl) {
              const item = await kvGet<{ payload: Payload; ts: number }>(`ctrl:${id}`);
              const pl = item?.payload;
              if (pl?.t === 'sync' && pl.op === 'msg' && (await this.outbox()).includes(`${pl.peer} ${pl.msg.id}`)) {
                continue; // the message itself hasn't gone out yet: keep its copy waiting
              }
              if (item) {
                await this.uploadSelfCopy(item.payload);
                await this.inbox.send(peer, id, item.ts, item.payload);
              }
              await kvDel(`ctrl:${id}`);
              await this.dropFromOutbox(key);
              continue;
            }
            const msg = await getMessage(peer, id);
            if (!msg || msg.status !== 'sending' || msg.deleted) {
              await this.dropFromOutbox(key);
              continue;
            }
            await this.inbox.send(peer, id, msg.ts, await this.payloadFor(msg), true);
            // A receipt may already have arrived while the POST was in flight.
            const now = await getMessage(peer, id);
            if (now && RANK[now.status] < RANK.sent) await this.setStatus(now, 'sent');
            await this.dropFromOutbox(key);
          } catch (err) {
            if (err instanceof SendError && err.retryable) {
              if (err.status === 429) {
                busy.add(peer);
                continue;
              }
              return; // no network: try again when back online
            }
            if (!ctrl) {
              const msg = await getMessage(peer, id);
              if (msg) await this.setStatus(msg, 'failed');
            } else {
              await kvDel(`ctrl:${id}`);
            }
            await this.dropFromOutbox(key);
            this.error = err instanceof Error ? err.message : 'Send failed.';
          }
        }
      } while (this.flushAgain);
    } finally {
      this.flushing = false;
    }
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
