// App state for contacts and chats (Svelte 5 runes). One instance per session.
// IndexedDB is the source of truth; this mirrors it for the UI and keeps the
// server's accept/block list in sync.

import { cleanName, randomBytes, toB64url, type ClientFrame } from '@cha7/shared';
import {
  deleteContact,
  deleteMessages,
  getContact,
  getMessage,
  listContacts,
  listMessages,
  putContact,
  putMessage,
  type Contact,
  type Message,
} from './db.ts';
import type { Identity } from './identity.ts';
import { Inbox, type Incoming, type Status } from './inbox.ts';

export const displayName = (c: Pick<Contact, 'alias' | 'name' | 'pub'>) =>
  c.alias || c.name || `${c.pub.slice(0, 6)}…${c.pub.slice(-4)}`;

export class Chats {
  status = $state<Status>('connecting');
  contacts = $state<Contact[]>([]);
  /** Pub of the open chat, or null. */
  active = $state<string | null>(null);
  messages = $state<Message[]>([]);

  private inbox: Inbox;

  constructor(private me: Identity) {
    this.inbox = new Inbox(me, {
      onStatus: (s) => (this.status = s),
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
    this.inbox.start();
  }
  stop(): void {
    this.inbox.stop();
  }
  poke(): void {
    this.inbox.poke();
  }

  private async contactsFrame(): Promise<ClientFrame> {
    const all = await listContacts();
    return {
      t: 'contacts',
      accepted: all.filter((c) => c.status === 'accepted').map((c) => c.pub),
      blocked: all.filter((c) => c.status === 'blocked').map((c) => c.pub),
    };
  }

  private async save(c: Contact): Promise<void> {
    await putContact(c);
    const i = this.contacts.findIndex((x) => x.pub === c.pub);
    if (i >= 0) this.contacts[i] = c;
    else this.contacts.push(c);
  }

  private blank(pub: string, name: string, status: Contact['status']): Contact {
    return { pub, name: cleanName(name), alias: '', status, added: Date.now(), lastTs: 0, lastText: '', unread: 0 };
  }

  // ---------- Incoming ----------

  private async receive(m: Incoming): Promise<void> {
    if (await getMessage(m.from, m.id)) return; // duplicate delivery
    let c = await getContact(m.from);
    if (c?.status === 'blocked') return;
    c ??= this.blank(m.from, m.payload.name, 'request');
    if (m.payload.name) c.name = m.payload.name;
    const msg: Message = { peer: m.from, id: m.id, out: false, text: m.payload.text, ts: m.ts, status: 'received' };
    await putMessage(msg);
    c.lastTs = Math.max(c.lastTs, m.ts);
    c.lastText = m.payload.text.slice(0, 120);
    if (this.active !== m.from || document.hidden) c.unread++;
    await this.save({ ...c });
    if (this.active === m.from) this.messages.push(msg);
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
    const c = await getContact(pub);
    if (c && c.unread) await this.save({ ...c, unread: 0 });
  }

  close(): void {
    this.active = null;
    this.messages = [];
  }

  async markRead(): Promise<void> {
    const c = this.active ? await getContact(this.active) : undefined;
    if (c && c.unread) await this.save({ ...c, unread: 0 });
  }

  // ---------- Sending ----------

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
    if (this.active === pub) this.messages.push(msg);
    await this.save({ ...c!, lastTs: msg.ts, lastText: text.slice(0, 120) });
    await this.deliver(msg);
  }

  async retry(msg: Message): Promise<void> {
    await this.setStatus(msg, 'sending');
    await this.deliver(msg);
  }

  private async deliver(msg: Message): Promise<void> {
    try {
      await this.inbox.send(msg.peer, msg.id, msg.ts, { t: 'text', text: msg.text, name: this.me.name });
      await this.setStatus(msg, 'sent');
    } catch (err) {
      await this.setStatus(msg, 'failed');
      throw err;
    }
  }

  private async setStatus(msg: Message, status: Message['status']): Promise<void> {
    const updated = { ...msg, status };
    await putMessage(updated);
    const i = this.messages.findIndex((m) => m.peer === msg.peer && m.id === msg.id);
    if (i >= 0) this.messages[i] = updated;
  }
}
