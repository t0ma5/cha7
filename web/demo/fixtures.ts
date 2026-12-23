// The demo's chats, written straight into the (in-memory) database before the
// app starts, as the app itself would have stored them. Made-up people and
// words only. Photos, the voice note and the clip come from demo/media/
// (bundled with the demo); without them, drawn pictures stand in and the
// voice note and the clip are left out.

import { groupSigningBytes, randomBytes, toB64url, TTL_OPTIONS, type LocInfo, type MediaKind, type Quote } from '@cha7/shared';
import { kvSet, putContact, putMedia, putMessage, type Contact, type MediaMeta, type Message } from '../src/lib/db.ts';
import { lastLine } from '../src/lib/batch.ts';
import { encodeCanvas, freeCanvas, prepareAudio, prepareImage, type PreparedImage } from '../src/lib/media.ts';
import { newBlobRef } from '../src/lib/blobcrypt.ts';
import { waveOf } from '../src/lib/recorder.ts';
import type { Identity } from '../src/lib/identity.ts';
import { ILKE, MAYA, TAIKA, TOM } from './people.ts';
import { hub } from './hub.ts';
import { demoHold } from './stubs/inbox.ts';
import { LATER_KEY, REMINDERS_KEY, remKey, reminderPayload, type LaterItem, type Reminder } from '../src/lib/held.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const id = () => toB64url(randomBytes(16));

const files = import.meta.glob('./media/*.{jpg,jpeg,png,webp,m4a,mp3,ogg,opus,wav,aac,mp4,webm}', {
  query: '?url',
  import: 'default',
  eager: true,
}) as Record<string, string>;
const byExt = (re: RegExp) => Object.keys(files).filter((k) => re.test(k)).sort().map((k) => files[k]);

async function load(url: string): Promise<Blob | null> {
  try {
    const r = await fetch(url);
    return r.ok ? await r.blob() : null;
  } catch {
    return null;
  }
}

/** A made-up landscape, for when demo/media/ has no photos. */
async function drawn(seed: number): Promise<PreparedImage> {
  const c = document.createElement('canvas');
  c.width = 1200;
  c.height = 900;
  const x = c.getContext('2d')!;
  const skies = [['#f6b26b', '#6a4c93'], ['#9ad0ec', '#2f6690'], ['#ffd6a5', '#d1495b']];
  const [top, bottom] = skies[seed % skies.length];
  const sky = x.createLinearGradient(0, 0, 0, 900);
  sky.addColorStop(0, bottom);
  sky.addColorStop(1, top);
  x.fillStyle = sky;
  x.fillRect(0, 0, 1200, 900);
  x.fillStyle = 'rgba(255,240,200,0.9)';
  x.beginPath();
  x.arc(300 + seed * 280, 260, 70, 0, Math.PI * 2);
  x.fill();
  const hills = ['#3d5a80', '#293241', '#1b263b'];
  hills.forEach((col, i) => {
    x.fillStyle = col;
    x.beginPath();
    x.moveTo(0, 900);
    for (let px = 0; px <= 1200; px += 100) x.lineTo(px, 520 + i * 110 + Math.sin(px / 170 + seed * 2 + i) * 70);
    x.lineTo(1200, 900);
    x.fill();
  });
  try {
    return await encodeCanvas(c);
  } finally {
    freeCanvas(c);
  }
}

/** A clip's size, length and preview picture (as the app's own video sending gives them). */
function videoInfo(data: Blob): Promise<{ w: number; h: number; dur: number; thumb: string } | null> {
  return new Promise((resolve) => {
    const v = document.createElement('video');
    const url = URL.createObjectURL(data);
    const done = (r: { w: number; h: number; dur: number; thumb: string } | null) => {
      URL.revokeObjectURL(url);
      v.removeAttribute('src');
      v.load();
      resolve(r);
    };
    v.muted = true;
    v.preload = 'auto';
    v.onerror = () => done(null);
    v.onloadeddata = () => {
      v.currentTime = Math.min(0.5, v.duration / 2 || 0);
    };
    v.onseeked = async () => {
      const c = document.createElement('canvas');
      c.width = v.videoWidth;
      c.height = v.videoHeight;
      c.getContext('2d')!.drawImage(v, 0, 0);
      try {
        const p = await encodeCanvas(c);
        done({ w: v.videoWidth, h: v.videoHeight, dur: Math.round(v.duration), thumb: p.thumb });
      } catch {
        done(null);
      } finally {
        freeCanvas(c);
      }
    };
    v.src = url;
  });
}

interface Stored {
  kind: MediaKind;
  data: Blob;
  mime: string;
  w?: number;
  h?: number;
  dur?: number;
  wave?: string;
  thumb?: string;
}

async function photos(): Promise<Stored[]> {
  const out: Stored[] = [];
  for (const url of byExt(/\.(jpe?g|png|webp)$/i).slice(0, 4)) {
    const b = await load(url);
    if (b) out.push({ kind: 'image', ...(await prepareImage(b)) });
  }
  for (let i = out.length; i < 4; i++) out.push({ kind: 'image', ...(await drawn(i)) });
  return out;
}

/** The `n`th voice note in demo/media/ by name (0: Taika's, 1: mine). */
async function voice(n: number): Promise<Stored | null> {
  const url = byExt(/\.(m4a|mp3|ogg|opus|wav|aac)$/i)[n];
  const b = url ? await load(url) : null;
  if (!b) return null;
  const typed = b.type ? b : new Blob([b], { type: 'audio/mp4' });
  try {
    const a = await prepareAudio(typed);
    // A voice note, so a waveform, worked out the same way the app does after recording.
    const wave = await waveOf(a.data);
    return { kind: 'audio', ...a, ...(wave ? { wave } : {}) };
  } catch {
    return null;
  }
}

async function clip(): Promise<Stored | null> {
  const url = byExt(/\.(mp4|webm)$/i)[0];
  const b = url ? await load(url) : null;
  if (!b) return null;
  const mime = /\.webm$/i.test(url) ? 'video/webm' : 'video/mp4';
  const data = b.type === mime ? b : new Blob([b], { type: mime });
  const info = await videoInfo(data);
  return info ? { kind: 'video', data, mime, ...info } : null;
}

async function media(s: Stored): Promise<MediaMeta> {
  const ref = newBlobRef(s.data.size);
  await putMedia(ref.id, s.data);
  return {
    ...ref, kind: s.kind, mime: s.mime, have: true, uploaded: true,
    ...(s.w ? { w: s.w } : {}), ...(s.h ? { h: s.h } : {}), ...(s.dur ? { dur: s.dur } : {}), ...(s.wave ? { wave: s.wave } : {}), ...(s.thumb ? { thumb: s.thumb } : {}),
  };
}

const quote = (m: Message, author: string, snippet: string): Quote => ({ id: m.id, author, kind: m.kind ?? 'text', snippet });

/** Writes the demo's chats. `me`: the demo account. `hero`: for the start page's phone (no pinned message, it would hide the chat). */
export async function seed(me: Identity, hero = false): Promise<void> {
  const now = Date.now();
  const [p1, p2, p3, p4] = await photos();
  const [vn, myVn, vid] = await Promise.all([voice(0), voice(1), clip()]);

  const rows: Message[] = [];
  const mine = (peer: string, ts: number, text: string, more: Partial<Message> = {}): Message => {
    const m: Message = { peer, id: id(), out: true, text, kind: 'text', ts, status: 'read', ...more };
    rows.push(m);
    return m;
  };
  const theirs = (peer: string, ts: number, text: string, more: Partial<Message> = {}): Message => {
    const m: Message = { peer, id: id(), out: false, text, kind: 'text', ts, sts: ts - 800, rcv: ts, status: 'seen', ...more };
    rows.push(m);
    return m;
  };

  // ---- Taika: the chat that shows most of the app ----
  const M = TAIKA.pub;
  let t = now - DAY - 5 * HOUR;
  theirs(M, t, 'Morning! Still on for Saturday? 🏔️');
  mine(M, (t += 3 * MIN), 'Yes! **Hike first**, food after. I bring the `thermos` and _too many_ snacks.');
  theirs(M, (t += 2 * MIN), 'Then the big question: ||the lake trail|| or the ridge?');
  // (Starred, like two more below: the chat list's "Starred" tab has something to show.)
  const list = mine(M, (t += 6 * MIN), 'Packing list\n[x] Water\n[x] Snacks\n[ ] Rain jacket\n[ ] Spare socks\n[ ] Map, just in case', { starred: true });
  const al = id();
  t += 9 * HOUR;
  const first = theirs(M, t, 'From last time 🌲', { kind: 'image', media: await media(p1), al });
  theirs(M, t + 1, '', { kind: 'image', media: await media(p2), al });
  theirs(M, t + 2, '', { kind: 'image', media: await media(p3), al });
  mine(M, (t += 2 * MIN), 'That view! Same spot again?', { reply: quote(first, M, 'From last time 🌲'), reactThem: '❤️' });
  t = now - 3 * HOUR;
  if (vn) theirs(M, t, '', { kind: 'audio', media: await media(vn), starred: true });
  mine(M, (t += 4 * MIN), "Listening later, I'm on the train 🚆", { edited: t + MIN });
  // Not in the start page's phone: a tall clip cut by the top would leave a big empty band there.
  if (vid && !hero) theirs(M, (t += 50 * MIN), 'Look what I found 😄', { kind: 'video', media: await media(vid) });
  // Shibuya Scramble Crossing, Tokyo.
  const loc: LocInfo = { lat: 35.65948, lon: 139.70057, acc: 12 };
  mine(M, (t = now - 70 * MIN), '', { loc, kind: 'text' });
  mine(M, (t += MIN), 'Meet here at 8? 👆', { reactThem: '👍' });
  theirs(M, (t = now - 40 * MIN), '', { card: { pub: TOM.pub, name: TOM.name } });
  // With my voice note after them these were read; without it they are still unread.
  const st = myVn ? 'seen' : 'received';
  theirs(M, (t += MIN), 'Tom is coming too, add him 🙂', { status: st });
  theirs(M, (t += 2 * MIN), '', { kind: 'image', media: await media(p4), once: { st: 'closed', k: 'image' }, status: st });
  if (myVn) mine(M, (t += 3 * MIN), '', { kind: 'audio', media: await media(myVn) });

  // ---- Ilke: disappearing messages (1 day) ----
  const J = ILKE.pub;
  const ttl = TTL_OPTIONS[1];
  t = now - 5 * HOUR;
  theirs(J, t, '', { kind: 'text', sys: { t: 'timer', by: J, ttl } });
  theirs(J, (t += MIN), 'Door code for the cabin is 4512. This one is gone tomorrow.', { ttl, exp: t + ttl * 1000 });
  mine(J, (t += 3 * MIN), 'Got it 👍', { ttl, exp: t + ttl * 1000 });

  // ---- Tom: new, unread ----
  const T = TOM.pub;
  theirs(T, now - 25 * MIN, 'Hi! Taika said you are planning a hike?', { status: 'received' });
  theirs(T, now - 24 * MIN, 'Count me in. I can drive 🚗', { status: 'received' });

  // ---- Maya: archived ----
  const I = MAYA.pub;
  mine(I, now - 9 * DAY, 'Thanks for the soup recipe!');
  theirs(I, now - 9 * DAY + 20 * MIN, 'Anytime 🍲');

  // ---- A group ----
  const gid = id();
  const members = [me.pub, M, J, T];
  const unsigned = { id: gid, name: 'Saturday hike', members, owner: me.pub, ver: 1 };
  const sig = me.sign(groupSigningBytes(unsigned));
  t = now - 2 * HOUR;
  theirs(gid, t, '', { sys: { t: 'create', by: me.pub } });
  theirs(gid, (t += MIN), 'Who drives?', { from: J });
  theirs(gid, (t += 2 * MIN), 'I can take three people', { from: T, starred: true });
  mine(gid, (t += MIN), '@Taika @Ilke we have a ride!', {
    mentions: [M, J],
    mem: { [M]: { st: 'sent', d: t + 500, r: t + 900 }, [J]: { st: 'sent', d: t + 500, r: t + 2000 }, [T]: { st: 'sent', d: t + 700 } },
    status: 'delivered',
    // (Any emoji is a reaction, not only the six of the menu's row.)
    reacts: { [M]: '🙏', [J]: '🎉', [T]: '🙌' },
  });
  theirs(gid, (t += 3 * MIN), 'Perfect. Bringing the map 🗺️', { from: M });

  // ---- Notes: #tags, a checklist, a link, one archived, one in the trash ----
  const note = (ts: number, text: string, more: Partial<Message> = {}) => mine(me.pub, ts, text, { status: 'sent', ...more });
  const gift = note(now - 2 * DAY, 'Gift idea for Taika: a better thermos #ideas');
  note(now - 5 * DAY, 'Groceries\noat milk, coffee, rye bread #shopping');
  note(now - 26 * HOUR, 'Ridge trail, the map #trip\nhttps://example.com/ridge-trail');
  const cabin = note(now - 3 * HOUR, 'Cabin trip #trip\n- [x] Book the cabin\n- [ ] Buy gas for the stove\n- [ ] Charge the headlamp');
  note(now - 40 * DAY, 'Spring trip packing list #trip\n- [x] Tent\n- [x] Stove', { arch: true, archAt: now - 30 * DAY });
  note(now - 4 * DAY, 'Draft: a long message to the landlord (never mind)', { trash: true, trashAt: now - 2 * DAY });

  for (const m of rows) await putMessage(m);

  // ---- Remind me and Send later (held by the demo's inbox, demo/stubs/inbox.ts) ----
  const noteQuote = (m: Message): Quote => ({ id: m.id, author: me.pub, kind: 'text', snippet: (m.text ?? '').split('\n')[0].slice(0, 100) });
  const tomorrow9 = (() => {
    const d = new Date(now);
    d.setDate(d.getDate() + 1);
    d.setHours(9, 0, 0, 0);
    return d.getTime();
  })();
  // A reminder waiting (a bell on the cabin note), and one that comes in about 20 seconds after the demo opens
  // (an unread "Reminder" in Notes, the way the server delivers it).
  const reminders: Record<string, Reminder> = {};
  for (const [m, at] of [[cabin, tomorrow9], [gift, now + 20_000]] as const) {
    const rid = id();
    const payload = reminderPayload(me.pub, m.id, noteQuote(m));
    reminders[remKey(me.pub, m.id)] = { peer: me.pub, id: m.id, rid, at, set: now, q: payload.q };
    demoHold(me.pub, rid, at, payload);
  }
  await kvSet(REMINDERS_KEY, reminders);
  // A message to Taika scheduled for tomorrow 9:00 ("1 scheduled" above her chat's message box).
  {
    const lid = id();
    const text = 'Happy Saturday! Don’t forget the map 🗺️';
    const later: Record<string, LaterItem> = { [lid]: { peer: M, id: lid, at: tomorrow9, set: now, msg: { text } } };
    await kvSet(LATER_KEY, later);
    demoHold(M, lid, tomorrow9, { t: 'text', text, name: me.name });
  }

  const contact = (pub: string, name: string, more: Partial<Contact> = {}): Contact => {
    const list = rows.filter((m) => m.peer === pub).sort((a, b) => a.ts - b.ts);
    const last = list[list.length - 1];
    let c: Contact = {
      pub, name, alias: '', status: 'accepted', added: now - 60 * DAY, lastTs: last?.ts ?? 0, lastText: '', lastOut: last?.out ?? false,
      unread: list.filter((m) => !m.out && m.status === 'received').length, ...more,
    };
    for (const m of list) c = { ...c, ...lastLine(c, m) };
    return c;
  };
  await putContact(contact(M, TAIKA.name, { pinned: true, verified: true, ...(hero ? {} : { pinMsg: { id: list.id, by: me.pub }, pinMsgAt: list.ts }) }));
  await putContact(contact(J, ILKE.name, { ttl, ttlAt: now - 5 * HOUR }));
  await putContact(contact(T, TOM.name, { added: now - 30 * MIN }));
  await putContact(contact(I, MAYA.name, { archived: true }));
  await putContact(
    contact(gid, unsigned.name, {
      group: { members, owner: me.pub, ver: 1, sig, names: { [M]: TAIKA.name, [J]: ILKE.name, [T]: TOM.name } },
    }),
  );
  await putContact({ ...contact(me.pub, 'Notes', { pinned: true }) });

  // Quiet start: no backup card, no install card, no app-switcher cover.
  await kvSet('installDismissed', true);
  // Read receipts are off unless turned on: on here, so the demo shows the green ticks.
  await kvSet('readReceipts', true);
  await kvSet('hideSwitcher', false);

  for (const p of [
    { ...TAIKA, reads: true, replies: ['Ha, I knew you would say that 😄', 'Rain jacket, really. The forecast says showers at noon ☔', 'See you at 8!'] },
    { ...ILKE, reads: true, replies: ['👍', 'Remember: the code is gone tomorrow.'] },
    { ...TOM, reads: true, replies: ['Great, thanks for adding me!', 'I will pick you up at 7:40.'] },
    { ...MAYA, reads: false, replies: ['Busy right now, talk later!'] },
  ])
    hub.addPerson(p);
  hub.addGroup(gid, [M, J, T]);
}
