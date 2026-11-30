// The demo's "server and other people": what the fake inbox (stubs/inbox.ts)
// hands over, and the scripted answers of the made-up contacts. Everything
// arrives through the app's own receive path (Chats.receiveBatch with plain
// payloads), so ticks, replies and reactions look exactly as in the app.

import { randomBytes, toB64url, type Payload } from '@cha7/shared';
import type { Incoming, Outgoing, Taken } from '../src/lib/inbox.ts';

export interface DemoPerson {
  pub: string;
  name: string;
  /** Answers, in order; then the `more` ones, round and round. */
  replies: string[];
  /** Reads what I send (blue ticks); off: delivered only. */
  reads: boolean;
}

interface Deliverer {
  deliver(items: Incoming[]): Promise<Taken[]>;
}

const people = new Map<string, DemoPerson>();
/** Group id -> member pubs (me not included), the first one answers. */
const groups = new Map<string, string[]>();
let inbox: Deliverer | null = null;
let me = '';
const used = new Map<string, number>();

const MORE = [
  'Ha, nice one 😄',
  'Sounds good to me.',
  'Got it! Talk later 👋',
  'This is a demo, so I only know a few lines. In the real app, I would be a real person.',
];

const newId = () => toB64url(randomBytes(16));
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

export const hub = {
  setMe(pub: string) {
    me = pub;
  },
  addPerson(p: DemoPerson) {
    people.set(p.pub, p);
  },
  addGroup(id: string, members: string[]) {
    groups.set(id, members);
  },
  attach(d: Deliverer) {
    inbox = d;
  },

  /** One payload from someone (or several, in order), as the server would hand it over live. */
  async from(pub: string, payloads: Payload[]): Promise<void> {
    if (!inbox) return;
    const now = Date.now();
    await inbox.deliver(payloads.map((payload) => ({ id: newId(), from: pub, ts: now, at: now, payload })));
  },

  /** What the app sent to `to` (a person; a group message goes to each member separately). */
  sent(to: string, items: Outgoing[]): void {
    const p = people.get(to);
    if (!p || to === me) return;
    for (const it of items) void answer(p, it).catch(() => {});
  },
};

/** Ticks, then (for a message) an answer: in a group from its first member only. */
async function answer(p: DemoPerson, it: Outgoing): Promise<void> {
  const pl = it.payload;
  if (pl.t === 'p2p') {
    // Calls and P2P chats need a real person on the other side.
    if (pl.kind === 'offer' || pl.kind === 'call') {
      await wait(2500);
      await hub.from(p.pub, [{ t: 'p2p', kind: 'decline', sid: pl.sid }]);
    }
    return;
  }
  const real = pl.t === 'text' || pl.t === 'media' || pl.t === 'contact' || pl.t === 'loc';
  if (!real) return;
  const g = 'g' in pl && typeof pl.g === 'string' ? pl.g : undefined;
  const gx = g ? { g } : {};
  await wait(600);
  await hub.from(p.pub, [{ t: 'receipt', kind: 'delivered', ids: [it.id], ...gx }]);
  if (!p.reads) return;
  await wait(900);
  await hub.from(p.pub, [{ t: 'receipt', kind: 'read', ids: [it.id], ...gx }]);
  if (g && groups.get(g)?.[0] !== p.pub) return;
  // A photo gets a heart; anything else an answer.
  if (pl.t === 'media' && pl.kind === 'image') {
    await wait(700);
    await hub.from(p.pub, [{ t: 'react', id: it.id, e: '❤️', ...gx }]);
    return;
  }
  const n = used.get(g ?? p.pub) ?? 0;
  used.set(g ?? p.pub, n + 1);
  const text = n < p.replies.length ? p.replies[n] : MORE[(n - p.replies.length) % MORE.length];
  await wait(1200 + Math.min(2000, text.length * 25));
  await hub.from(p.pub, [{ t: 'text', text, name: p.name, ...gx }]);
}
