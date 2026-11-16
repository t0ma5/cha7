// App state for contacts and chats (Svelte 5 runes). One instance per session.
// IndexedDB is the source of truth; this mirrors it for the UI and keeps the
// server's accept/block list in sync.

import { MAX_FUTURE_MS, MAX_RECEIPT_IDS, RETENTION_MS, cleanName, randomBytes, toB64url, type ClientFrame } from '@cha7/shared';
import {
  deleteContact,
  deleteMessages,
  getContact,
  getMessage,
  kvGet,
  kvSet,
  listContacts,
  listMessages,
  markSeen,
  pruneSeen,
  putContact,
  seenBefore,
  putMessage,
  type Contact,
  type Message,
} from './db.ts';
import type { Identity } from './identity.ts';
import { Inbox, SendError, type Incoming, type Status } from './inbox.ts';

const RANK: Record<string, number> = { sending: 0, failed: 0, sent: 1, delivered: 2, read: 3 };
const RECEIPT_DELAY_MS = 400;

export const displayName = (c: Pick<Contact, 'alias' | 'name' | 'pub'>) =>
  c.alias || c.name || `${c.pub.slice(0, 6)}…${c.pub.slice(-4)}`;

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

  /** Set by the UI: called for a new message while the tab is hidden. */
  onNotify: ((title: string, body: string, pub: string) => void) | null = null;

  private inbox: Inbox;
  /** Receipts waiting to be sent, batched per peer. */
  private pending = new Map<string, { delivered: Set<string>; read: Set<string> }>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private flushing = false;
  private flushAgain = false;

  constructor(private me: Identity) {
    this.inbox = new Inbox(me, {
      onStatus: (s) => {
        this.status = s;
        if (s === 'online') void this.flushOutbox();
      },
      onMessage: (m) => this.receive(m),
      contactsFrame: () => this.contactsFrame(),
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

  async start(): Promise<void> {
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

  // ---------- Incoming ----------

  private async receive(m: Incoming): Promise<void> {
    const p = m.payload;
    if (p.t === 'receipt') return this.applyReceipt(m.from, p.kind, p.ids);
    const now = Date.now();
    // Replays: the server refuses old envelopes, but don't trust it.
    if (m.ts < now - RETENTION_MS - 24 * 3600_000 || m.ts > now + MAX_FUTURE_MS) return;
    if (await seenBefore(m.from, m.id)) return; // duplicate or replayed delivery
    await markSeen(m.from, m.id);
    let c = await getContact(m.from);
    if (c?.status === 'blocked') return;
    c ??= this.blank(m.from, p.name, 'request');
    // Accepted contacts keep the name you know them by: they can't rename
    // themselves into someone else.
    if (p.name && c.status === 'request') c.name = p.name;
    const viewing = this.active === m.from && !document.hidden;
    const accepted = c.status === 'accepted';
    // No receipts to people you haven't accepted: they don't learn you're active.
    // Ordered by arrival time: a sender can't backdate a message into the past.
    const msg: Message = {
      peer: m.from, id: m.id, out: false, text: p.text, ts: now, sts: m.ts,
      status: viewing && accepted ? 'seen' : 'received',
    };
    await putMessage(msg);
    c.lastTs = Math.max(c.lastTs, now);
    c.lastText = p.text.slice(0, 120);
    if (!viewing) c.unread++;
    await this.save({ ...c });
    if (this.active === m.from) this.messages.push(msg);
    if (accepted) this.queueReceipt(m.from, viewing ? 'read' : 'delivered', m.id);
    if (document.hidden) {
      // Strangers don't get to choose what pops up on your screen.
      if (accepted) this.onNotify?.(displayName(c), p.text, m.from);
      else this.onNotify?.('cha7', '', m.from);
    }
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
    if (c.unread) await this.save({ ...c, unread: 0 });
    if (c.status !== 'accepted') return;
    for (const m of this.messages) {
      if (!m.out && m.status === 'received') {
        await this.setStatus(m, 'seen');
        this.queueReceipt(pub, 'read', m.id);
      }
    }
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
    return pub;
  }

  async accept(pub: string): Promise<void> {
    const c = await getContact(pub);
    if (!c) return;
    await this.save({ ...c, status: 'accepted' });
    this.inbox.sendFrame({ t: 'contact', pub, state: 'accepted' });
    if (this.active === pub) await this.readAll(pub);
  }

  async block(pub: string): Promise<void> {
    const c = (await getContact(pub)) ?? this.blank(pub, '', 'blocked');
    await this.save({ ...c, status: 'blocked', unread: 0 });
    this.inbox.sendFrame({ t: 'contact', pub, state: 'blocked' });
  }

  async unblock(pub: string): Promise<void> {
    const c = await getContact(pub);
    if (!c) return;
    await this.save({ ...c, status: 'accepted' });
    this.inbox.sendFrame({ t: 'contact', pub, state: 'accepted' });
  }

  async rename(pub: string, alias: string): Promise<void> {
    const c = await getContact(pub);
    if (c) await this.save({ ...c, alias: cleanName(alias) });
  }

  /** Deletes the chat history and the contact. A blocked contact stays blocked. */
  async remove(pub: string): Promise<void> {
    await deleteMessages(pub);
    const c = await getContact(pub);
    if (c?.status === 'blocked') {
      await this.save({ ...c, lastText: '', lastTs: 0, unread: 0 });
    } else {
      await deleteContact(pub);
      this.contacts = this.contacts.filter((x) => x.pub !== pub);
      this.inbox.sendFrame({ t: 'contact', pub, state: null });
    }
    if (this.active === pub) this.close();
  }

  // ---------- Chat view ----------

  async open(pub: string): Promise<void> {
    this.active = pub;
    this.messages = await listMessages(pub);
    await this.readAll(pub);
  }

  close(): void {
    this.active = null;
    this.messages = [];
  }

  async markRead(): Promise<void> {
    if (this.active) await this.readAll(this.active);
  }

  // ---------- Sending (outbox) ----------
  // Every outgoing message goes into a persistent outbox first. The outbox is
  // flushed in order whenever we are (or come back) online, so messages
  // written offline or before a crash go out later on their own.

  private async outbox(): Promise<string[]> {
    return (await kvGet<string[]>('outbox')) ?? [];
  }

  private obLock: Promise<unknown> = Promise.resolve();

  /** Serialized read-modify-write of the outbox list. */
  private mutateOutbox(fn: (keys: string[]) => string[]): Promise<void> {
    const run = this.obLock.then(async () => {
      const next = fn(await this.outbox());
      await kvSet('outbox', next);
      this.queued = next.length;
    });
    this.obLock = run.catch(() => {});
    return run;
  }

  async send(pub: string, text: string): Promise<void> {
    let c = await getContact(pub);
    if (c?.status === 'blocked') throw new Error('Unblock this contact to send messages.');
    // Replying to a request accepts it.
    if (!c || c.status !== 'accepted') {
      await this.add(pub, c?.name ?? '');
      c = await getContact(pub);
    }
    const msg: Message = { peer: pub, id: toB64url(randomBytes(16)), out: true, text, ts: Date.now(), status: 'sending' };
    await putMessage(msg);
    await this.mutateOutbox((k) => [...k, `${pub} ${msg.id}`]);
    if (this.active === pub) this.messages.push(msg);
    await this.save({ ...c!, lastTs: msg.ts, lastText: text.slice(0, 120) });
    await this.flushOutbox();
  }

  async retry(msg: Message): Promise<void> {
    await this.setStatus(msg, 'sending');
    const key = `${msg.peer} ${msg.id}`;
    await this.mutateOutbox((k) => (k.includes(key) ? k : [...k, key]));
    await this.flushOutbox();
  }

  /** Sends queued messages oldest first; stops at the first network failure. */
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
          const [peer, id] = key.split(' ');
          if (busy.has(peer)) continue;
          const msg = await getMessage(peer, id);
          if (!msg || msg.status !== 'sending') {
            await this.dropFromOutbox(key);
            continue;
          }
          try {
            await this.inbox.send(peer, id, msg.ts, { t: 'text', text: msg.text, name: this.me.name });
          } catch (err) {
            if (err instanceof SendError && err.retryable) {
              if (err.status === 429) {
                busy.add(peer);
                continue;
              }
              return; // no network: try again when back online
            }
            await this.setStatus(msg, 'failed');
            await this.dropFromOutbox(key);
            this.error = err instanceof Error ? err.message : 'Send failed.';
            continue;
          }
          // A receipt may already have arrived while the POST was in flight.
          const now = await getMessage(peer, id);
          if (!now || RANK[now.status] < RANK.sent) await this.setStatus(msg, 'sent');
          await this.dropFromOutbox(key);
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
    const updated = { ...msg, status };
    await putMessage(updated);
    const i = this.messages.findIndex((m) => m.peer === msg.peer && m.id === msg.id);
    if (i >= 0) this.messages[i] = updated;
  }
}
