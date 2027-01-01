// Unit test for web/src/lib/batch.ts: what a batch of received messages
// writes and does, against a small in-memory stand-in for IndexedDB that reads
// exactly what `batchNeeds` asks for (like `batchTx` in db.ts).
// Run: node scripts/batch-test.ts

import { batchNeeds, emptyState, fileAtSender, fileDone, fileStep, metaFrom, ownFile, planBatch, rowKey, type BatchCtx, type BatchNeeds, type BatchPlan, type BatchState, type BatchWrites, type Effect } from '../web/src/lib/batch.ts';
import type { Contact, Message } from '../web/src/lib/db.ts';
import type { Incoming } from '../web/src/lib/inbox.ts';
import { localFileId } from '../web/src/lib/blobcrypt.ts';
import { receiptOut } from '../web/src/lib/receipts.ts';
import { LATER_KEY, REMINDERS_KEY, cleanLater, cleanReminders, remKey } from '../web/src/lib/held.ts';
import { BLOB_ID_RE, DELETE_WINDOW_MS, DEVICE_NAMES_KEY, EDIT_WINDOW_MS, RETENTION_MS, blobKey, decodePayload, deviceLabel, encodePayload, parseClientFrame, type DeviceNames, type Payload } from '../shared/src/index.ts';

let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  (${detail})`}`);
  if (!ok) failures++;
};

const ME = 'me'.padEnd(43, 'M');
const ANN = 'ann'.padEnd(43, 'A');
const BOB = 'bob'.padEnd(43, 'B');
const NOW = 1_800_000_000_000;
const INVITES = 'myInvites';
/** What only this device has: a received file's id here is made with it. */
const SALT = new Uint8Array(32).fill(7);
/** The id the file of a received message is stored under on this device. */
const fid = (peer: string, id: string) => localFileId(SALT, peer, id);

/** The database: the five stores a batch touches. */
class Db {
  contacts = new Map<string, Contact>();
  messages = new Map<string, Message>();
  seen = new Set<string>();
  media = new Set<string>();
  kv = new Map<string, unknown>();
  ctx: BatchCtx = { me: ME, now: NOW, active: null, hidden: false, autoOk: () => true, fileId: fid, invitesKey: INVITES, groupSigOk: () => false };

  of(peer: string): Message[] {
    return [...this.messages.values()].filter((m) => m.peer === peer).sort((a, b) => a.ts - b.ts || (a.id < b.id ? -1 : 1));
  }

  /** What batchTx reads: only what the needs name. `all`: every row instead (to prove the needs are enough). */
  load(needs: BatchNeeds, all = false): BatchState {
    const s = emptyState();
    for (const c of this.contacts.values()) s.contacts.set(c.pub, structuredClone(c));
    const hold = (m: Message | undefined) => m && s.messages.set(rowKey(m.peer, m.id), structuredClone(m));
    for (const [peer, id] of needs.seen) if (this.seen.has(rowKey(peer, id))) s.seen.add(rowKey(peer, id));
    for (const [peer, id] of needs.rows) hold(this.messages.get(rowKey(peer, id)));
    for (const peer of needs.last) hold(this.of(peer).at(-1));
    for (const peer of needs.unread) for (const m of this.of(peer)) if (!m.out && m.status === 'received') hold(m);
    for (const peer of needs.files) s.files.set(peer, this.of(peer).filter((m) => m.media).map((m) => m.media!.id));
    for (const key of needs.kv) s.kv.set(key, structuredClone(this.kv.get(key)));
    if (all) for (const m of this.messages.values()) hold(m);
    return s;
  }

  write(w: BatchWrites): void {
    for (const id of w.files) this.media.delete(id);
    for (const peer of w.cleared) for (const m of this.of(peer)) this.messages.delete(rowKey(m.peer, m.id));
    for (const [peer, id] of w.dropped) this.messages.delete(rowKey(peer, id));
    for (const m of w.rows) this.messages.set(rowKey(m.peer, m.id), structuredClone(m));
    for (const s of w.seen) this.seen.add(rowKey(s.peer, s.id));
    for (const pub of w.gone) this.contacts.delete(pub);
    for (const c of w.contacts) this.contacts.set(c.pub, structuredClone(c));
    for (const [k, v] of w.kv) this.kv.set(k, structuredClone(v));
  }

  /** One batch, like the app: needs, read, plan, write. */
  run(items: Incoming[]): BatchPlan {
    const needs = batchNeeds(items, this.ctx);
    const plan = planBatch(this.load(needs), items, this.ctx);
    // The same plan must come out when every row is at hand: the needs cover every lookup.
    const full = planBatch(this.load(needs, true), items, this.ctx);
    if (canon(plan) !== canon(full)) check('the needs cover every lookup of the plan', false, JSON.stringify(items.map((m) => m.payload?.t)));
    if (!needs.write && (plan.writes.rows.length || plan.writes.seen.length || plan.writes.contacts.length)) check('a read-only batch writes nothing', false);
    this.write(plan.writes);
    return plan;
  }

  dump(): string {
    const sorted = <T>(m: Iterable<T>) => [...m].map((x) => JSON.stringify(x)).sort();
    return JSON.stringify([sorted(this.contacts), sorted(this.messages), sorted(this.seen), sorted(this.media), sorted(this.kv)]);
  }
}

/** A plan with its lists sorted (the order rows are first touched in may differ with more rows at hand). */
function canon(p: BatchPlan): string {
  const sort = <T>(xs: T[]) => xs.map((x) => JSON.stringify(x)).sort();
  const w = p.writes;
  return JSON.stringify([sort(w.files), sort(w.cleared), sort(w.rows), sort(w.seen), sort(w.gone), sort(w.contacts), w.kv, p.unknown, p.quiet, p.closed, p.effects]);
}

const contact = (pub: string, status: Contact['status'], more: Partial<Contact> = {}): Contact => ({
  pub, name: pub.slice(0, 3), alias: '', status, added: 1, lastTs: 0, lastText: '', lastOut: false, unread: 0, ...more,
});
let n = 0;
/** An envelope's content as the inbox hands it over. `at` defaults to "it waited on the server for a minute". */
const env = (from: string, payload: Payload | null, more: Partial<Incoming> = {}): Incoming => ({
  id: `e${++n}`, from, ts: NOW - 60_000, at: NOW - 60_000, payload, ...more,
});
const text = (from: string, t: string, more: Partial<Incoming> = {}) => env(from, { t: 'text', text: t, name: 'Their Name' }, more);
const blob = (id: string) => ({ id, key: 'k'.repeat(43), nb: 'n'.repeat(22), n: 1, size: 100 });
const photo = (from: string, id: string, more: Partial<Incoming> = {}) =>
  env(from, { t: 'media', kind: 'image', name: 'Their Name', blob: blob(id), mime: 'image/jpeg', caption: 'look' }, more);
const kinds = (p: BatchPlan) => p.effects.map((e) => e.t).join(',');
const eff = <T extends Effect['t']>(p: BatchPlan, t: T) => p.effects.filter((e) => e.t === t) as Extract<Effect, { t: T }>[];
const fresh = (...cs: Contact[]) => {
  const d = new Db();
  for (const c of cs) d.contacts.set(c.pub, c);
  return d;
};

// ---------- a message from a contact ----------
{
  const d = fresh(contact(ANN, 'accepted'));
  const m = text(ANN, 'hello *you*');
  const p = d.run([m]);
  const row = d.messages.get(rowKey(ANN, m.id));
  check('a text is stored as received', row?.status === 'received' && row.text === 'hello *you*' && row.out === false && row.kind === 'text');
  check('ordered by the server stamp; sender clock and arrival time kept', row?.ts === m.at && row?.sts === m.ts && row?.rcv === NOW);
  const c = d.contacts.get(ANN)!;
  check('the chat entry gets time, preview and one unread', c.unread === 1 && c.lastTs === m.at && c.lastText === 'hello you' && c.lastOut === false);
  check('an accepted contact keeps the name I know', c.name === 'ann');
  check('its id is remembered as seen', d.seen.has(rowKey(ANN, m.id)));
  check('a contact gets "delivered", and no pop-up while the app is in front', kinds(p) === 'avatarAsk,receipt' && eff(p, 'receipt')[0].kind === 'delivered');
  check('one row, one seen marker, one contact written', p.writes.rows.length === 1 && p.writes.seen.length === 1 && p.writes.contacts.length === 1);
  check('nothing is of an unknown type', p.unknown.join() === 'false');
}
{
  // A muted chat asks for no push either: said per message, only where the mute is what kept a pop-up away.
  const d = fresh(contact(ANN, 'accepted', { muted: true }), contact(BOB, 'accepted'));
  check('app in front: nothing is marked quiet', d.run([text(ANN, 'a')]).quiet.join() === 'false');
  d.ctx = { ...d.ctx, hidden: true };
  const seen = text(ANN, 'c');
  check('app hidden: only the muted chat\'s message is quiet, in its place in the batch', d.run([text(BOB, 'b'), seen, text(BOB, 'd')]).quiet.join() === 'false,true,false');
  check('a call from a muted contact is not quiet', d.run([env(ANN, { t: 'p2p', kind: 'ring' } as unknown as Payload)]).quiet.join() === 'false');
}
{
  const d = fresh(contact(ANN, 'accepted', { unread: 2 }));
  d.ctx = { ...d.ctx, active: ANN };
  const m = text(ANN, 'hi');
  const p = d.run([m]);
  check('chat open and visible: stored as seen, not counted unread, "read" receipt', d.messages.get(rowKey(ANN, m.id))?.status === 'seen' && d.contacts.get(ANN)!.unread === 2 && eff(p, 'receipt')[0].kind === 'read');
  d.ctx = { ...d.ctx, hidden: true };
  const m2 = text(ANN, 'still there?');
  const p2 = d.run([m2]);
  check('chat open but app hidden: unread, "delivered", and a pop-up with name and text', d.messages.get(rowKey(ANN, m2.id))?.status === 'received' && d.contacts.get(ANN)!.unread === 3 && eff(p2, 'receipt')[0].kind === 'delivered' && eff(p2, 'notify')[0]?.title === 'ann' && eff(p2, 'notify')[0]?.body === 'still there?');
  d.contacts.set(ANN, { ...d.contacts.get(ANN)!, muted: true });
  check('a muted chat makes no pop-up', eff(d.run([text(ANN, 'psst')]), 'notify').length === 0);
  d.contacts.set(ANN, { ...d.contacts.get(ANN)!, muted: true, mutedUntil: d.ctx.now + 1 });
  check('muted for a time: none until then', eff(d.run([text(ANN, 'psst 2')]), 'notify').length === 0);
  const unread = d.contacts.get(ANN)!.unread;
  d.ctx = { ...d.ctx, now: d.ctx.now + 1 };
  check('... and a pop-up from then on, without anything having been unmuted', eff(d.run([text(ANN, 'hello again')]), 'notify').length === 1 && d.contacts.get(ANN)!.unread === unread + 1);
}
{
  const d = fresh(contact(ANN, 'accepted'));
  const late = text(ANN, 'from the future', { at: NOW + 5_000 });
  d.run([late]);
  check("a stamp ahead of my clock is clamped to now", d.messages.get(rowKey(ANN, late.id))?.ts === NOW);
  const old = text(ANN, 'replayed', { ts: NOW - RETENTION_MS - 25 * 3600_000 });
  const p = d.run([old]);
  check('a replay older than the retention does nothing (and is acked)', !d.messages.has(rowKey(ANN, old.id)) && !d.seen.has(rowKey(ANN, old.id)) && p.unknown[0] === false);
}

// ---------- order and one write per row ----------
{
  const d = fresh(contact(ANN, 'accepted'));
  const a = text(ANN, 'one', { at: NOW - 3000 });
  const b = text(ANN, 'two', { at: NOW - 2000 });
  const c = text(ANN, 'three', { at: NOW - 1000 });
  const p = d.run([a, b, c]);
  check('three messages keep their order', p.rows.map((m) => m.text).join() === 'one,two,three' && d.of(ANN).map((m) => m.text).join() === 'one,two,three');
  check('the chat entry is written once, with the final values', p.writes.contacts.length === 1 && d.contacts.get(ANN)!.unread === 3 && d.contacts.get(ANN)!.lastText === 'three' && d.contacts.get(ANN)!.lastTs === NOW - 1000);
  check('a receipt for each', eff(p, 'receipt').map((e) => e.id).join() === [a.id, b.id, c.id].join());
}

// ---------- duplicates ----------
{
  const d = fresh(contact(ANN, 'accepted'));
  const m = text(ANN, 'once');
  const p = d.run([m, { ...m }, text(ANN, 'other')]);
  check('the same id twice in one batch is stored once', d.of(ANN).length === 2 && d.contacts.get(ANN)!.unread === 2 && eff(p, 'receipt').length === 2 && p.writes.seen.length === 2);
  check('the duplicate is still done with (acked)', p.unknown.join() === 'false,false,false');
  const before = d.dump();
  const again = d.run([{ ...m }]);
  check('a redelivery in a later batch writes nothing and has no effects', again.writes.rows.length === 0 && again.writes.contacts.length === 0 && again.effects.length === 0 && d.dump() === before);
}

// ---------- edits from the other side: their newest wins, in whatever order they arrive ----------
{
  const d = fresh(contact(ANN, 'accepted'));
  const m = text(ANN, 'one');
  d.run([m]);
  const edit = (t: string, ts: number) => env(ANN, { t: 'edit', id: m.id, text: t }, { ts, at: NOW - 30_000 });
  d.run([edit('three', NOW - 40_000)]);
  d.run([edit('two', NOW - 50_000)]);
  check('an older edit that arrives after a newer one changes nothing', d.messages.get(rowKey(ANN, m.id))?.text === 'three');
  d.run([edit('four', NOW - 35_000)]);
  check('a newer one is taken', d.messages.get(rowKey(ANN, m.id))?.text === 'four');
  const a = fresh(contact(ANN, 'accepted'));
  const b = fresh(contact(ANN, 'accepted'));
  const m2 = text(ANN, 'one');
  a.run([m2]);
  b.run([{ ...m2 }]);
  const x = edit2(m2.id, 'aaa');
  const y = edit2(m2.id, 'bbb');
  a.run([x, y]);
  b.run([{ ...y }, { ...x }]);
  check('two edits with the same stamp: every device keeps the same one', a.messages.get(rowKey(ANN, m2.id))?.text === 'bbb' && b.messages.get(rowKey(ANN, m2.id))?.text === 'bbb');
  function edit2(id: string, t: string) {
    return env(ANN, { t: 'edit', id, text: t }, { ts: NOW - 45_000, at: NOW - 30_000 });
  }
}

// ---------- a file lies in my inbox or in its sender's, nowhere else ----------
{
  const d = fresh(contact(ANN, 'accepted'));
  const pic = (id: string, at?: string) => env(ANN, { t: 'media', kind: 'image', name: 'Ann', blob: { ...blob(id.padEnd(22, 'x')), ...(at ? { at } : {}) }, mime: 'image/jpeg' });
  const [own, hers, third] = [pic('f1'), pic('f2', ANN), pic('f3', BOB)];
  d.run([own, hers, third]);
  const at = (m: Incoming) => d.messages.get(rowKey(ANN, m.id))?.media?.at;
  check('a file in my own inbox: no other inbox is named', at(own) === undefined && !!d.messages.get(rowKey(ANN, own.id))?.media);
  check('a file its sender keeps in their own inbox (forwarded to several chats): read there', at(hers) === ANN);
  check('a file that names a third inbox: the message is kept, that inbox is never asked', at(third) === undefined && !!d.messages.get(rowKey(ANN, third.id))?.media);
  check('the same for the helper: only the sender is left standing', fileAtSender(third.payload, ANN)?.t === 'media' && fileAtSender(hers.payload, ANN) === hers.payload && fileAtSender(null, ANN) === null && fileAtSender(hers.payload, BOB) !== hers.payload);
}

// ---------- a profile photo: only from a contact I accepted ----------
{
  const IMG = 'A'.repeat(40);
  const photo = (from: string, at: number, img = IMG) => env(from, { t: 'avatar', at, img });
  const d = fresh(contact(ANN, 'accepted'), contact(BOB, 'request'), contact('cat'.padEnd(43, 'C'), 'blocked'));
  d.run([photo(ANN, NOW - 5000), photo(BOB, NOW - 5000), photo('cat'.padEnd(43, 'C'), NOW - 5000), photo('dan'.padEnd(43, 'D'), NOW - 5000)]);
  check('from an accepted contact: kept on their row', d.contacts.get(ANN)?.av?.img === IMG);
  check('from a request, a blocked person, a stranger: nothing is stored', d.contacts.get(BOB)?.av === undefined && d.contacts.get('cat'.padEnd(43, 'C'))?.av === undefined && !d.contacts.has('dan'.padEnd(43, 'D')));
  // I added someone: my photo waits until I hear from them (their app would not take it before they accept me).
  const w = fresh(contact(ANN, 'accepted', { avWait: true }));
  const p = w.run([photo(ANN, NOW - 4000)]);
  check('their photo arrives: they know me, so mine no longer waits', w.contacts.get(ANN)?.avWait === undefined && kinds(p).includes('avatar') && w.contacts.get(ANN)?.av?.img === IMG);
  const k = fresh(contact(ANN, 'accepted', { avWait: true, avKeys: true }));
  k.run([text(ANN, 'hi')]);
  check('a photo that waited for their keys: a message from them ends that wait too', k.contacts.get(ANN)?.avWait === undefined && k.contacts.get(ANN)?.avKeys === undefined);
}

// ---------- edit, delete, reaction to a message of the same batch ----------
{
  const d = fresh(contact(ANN, 'accepted'));
  const m = text(ANN, 'frist');
  const p = d.run([m, env(ANN, { t: 'edit', id: m.id, text: 'first' })]);
  const row = d.messages.get(rowKey(ANN, m.id));
  check('a text and its edit in one batch: stored edited', row?.text === 'first' && row.edited === NOW && row.status === 'received');
  check('the row is written once and the preview shows the edit', p.writes.rows.length === 1 && d.contacts.get(ANN)!.lastText === 'first' && d.contacts.get(ANN)!.unread === 1);
  check('both ids are seen', p.writes.seen.length === 2);
}
{
  const d = fresh(contact(ANN, 'accepted'));
  const m = photo(ANN, 'blob1');
  d.media.add(fid(ANN, m.id));
  const p = d.run([m, env(ANN, { t: 'react', id: m.id, e: '👍' }), env(ANN, { t: 'delete', id: m.id })]);
  const row = d.messages.get(rowKey(ANN, m.id));
  check('a photo and its delete in one batch: a placeholder without file, caption or reaction', row?.deleted === true && row.text === '' && !row.media && !row.reactThem);
  check('the preview says deleted', d.contacts.get(ANN)!.lastText === 'Message deleted');
  check('the stored file goes, the server copy is let go (by the id the server knows), nothing is downloaded', !d.media.has(fid(ANN, m.id)) && eff(p, 'frame').some((e) => e.frame.t === 'blobdone' && e.frame.id === 'blob1') && eff(p, 'dropUrl')[0]?.id === fid(ANN, m.id) && eff(p, 'dropUrl').length === 1 && eff(p, 'fetch').length === 0);
}
{
  const d = fresh(contact(ANN, 'accepted'));
  const m = photo(ANN, 'blob2');
  const p = d.run([m]);
  check('a photo from a contact downloads by itself', eff(p, 'fetch')[0]?.msg.id === m.id && d.messages.get(rowKey(ANN, m.id))?.media?.have === false && d.contacts.get(ANN)!.lastText === 'Photo: look');
  d.ctx = { ...d.ctx, autoOk: () => false };
  check('not when auto-download is off', eff(d.run([photo(ANN, 'blob3')]), 'fetch').length === 0);
}
{
  // Any other file: stored as a file with its name, downloaded like a photo, named in the chat list and the pop-up.
  const file = (from: string, id: string, more: Partial<Incoming> = {}) =>
    env(from, { t: 'media', kind: 'file', name: 'Their Name', blob: blob(id), mime: 'application/octet-stream', fname: 'report.pdf' }, more);
  const d = fresh(contact(ANN, 'accepted'));
  const m = file(ANN, 'fileblob1');
  const p = d.run([m]);
  const row = d.messages.get(rowKey(ANN, m.id));
  check('a file from a contact is stored as a file and downloads by itself', row?.kind === 'file' && row.media?.kind === 'file' && row.media.fname === 'report.pdf' && row.media.mime === 'application/octet-stream' && row.media.have === false && eff(p, 'fetch')[0]?.msg.id === m.id);
  check('the chat list names the file', d.contacts.get(ANN)!.lastText === 'File: report.pdf');
  d.ctx = { ...d.ctx, autoOk: () => false, hidden: true };
  const p2 = d.run([file(ANN, 'fileblob2')]);
  check('a file that waits for a tap is not downloaded; the pop-up names it', eff(p2, 'fetch').length === 0 && eff(p2, 'notify')[0]?.body === 'File: report.pdf');
  const s = fresh(contact(ANN, 'accepted'));
  s.run([env(ME, { t: 'sync', op: 'msg', peer: ANN, msg: { id: 'of1', ts: NOW, kind: 'file', text: 'cap', media: { kind: 'file', blob: blob('fileblob3'), mime: 'application/octet-stream', fname: 'a.zip' } } })]);
  const mine = s.messages.get(rowKey(ANN, 'of1'));
  check('a file I sent from another device: mine, as a file, with its caption', mine?.out === true && mine.kind === 'file' && mine.media?.fname === 'a.zip' && mine.text === 'cap' && s.contacts.get(ANN)!.lastText === 'File: a.zip');
  const e = fresh(contact(ANN, 'accepted'));
  const fm = file(ANN, 'fileblob4');
  e.run([fm]);
  e.run([env(ANN, { t: 'edit', id: fm.id, text: '' }, { ts: NOW - 30_000, at: NOW - 30_000 })]);
  check('a file may lose its caption in an edit (it still has the file)', e.messages.get(rowKey(ANN, fm.id))?.edited !== undefined && e.messages.get(rowKey(ANN, fm.id))?.media?.kind === 'file');
}
{
  const d = fresh(contact(ANN, 'accepted'));
  const m = text(ANN, 'nice');
  d.run([m, env(ANN, { t: 'react', id: m.id, e: '❤️' })]);
  check('a text and a reaction to it in one batch', d.messages.get(rowKey(ANN, m.id))?.reactThem === '❤️');
  d.run([env(ANN, { t: 'react', id: m.id, e: '' })]);
  check('a reaction taken back in a later batch', d.messages.get(rowKey(ANN, m.id))?.reactThem === undefined);
  d.run([env(ANN, { t: 'delete', id: m.id }), env(ANN, { t: 'react', id: m.id, e: '👍' }), env(ANN, { t: 'edit', id: m.id, text: 'again' })]);
  const row = d.messages.get(rowKey(ANN, m.id));
  check('nothing sticks to a message deleted earlier in the batch', row?.deleted === true && !row.reactThem && row.text === '');
}
{
  const d = fresh(contact(ANN, 'accepted'));
  const old = text(ANN, 'old', { at: NOW - 3 * 3600_000, ts: NOW - 3 * 3600_000 });
  const newest = text(ANN, 'newest');
  d.run([old, newest]);
  d.run([env(ANN, { t: 'edit', id: old.id, text: 'too late' })]);
  check('an edit after the hour is refused', d.messages.get(rowKey(ANN, old.id))?.text === 'old');
  d.run([env(ANN, { t: 'edit', id: old.id, text: 'backdated' }, { ts: old.ts + 1000, at: NOW })]);
  check('also when only its own stamp says it was in time', d.messages.get(rowKey(ANN, old.id))?.text === 'old');
  d.run([env(ANN, { t: 'delete', id: old.id })]);
  check('a delete within 2 days works, and the preview stays that of the newest message', d.messages.get(rowKey(ANN, old.id))?.deleted === true && d.contacts.get(ANN)!.lastText === 'newest');
  d.run([env(ANN, { t: 'edit', id: newest.id, text: '' })]);
  check('an edit to nothing is refused for a text', d.messages.get(rowKey(ANN, newest.id))?.text === 'newest');
  const mine: Message = { peer: ANN, id: 'mine1', out: true, kind: 'text', text: 'my words', ts: NOW - 1000, status: 'sent' };
  d.messages.set(rowKey(ANN, mine.id), mine);
  d.run([env(ANN, { t: 'edit', id: 'mine1', text: 'hacked' }), env(ANN, { t: 'delete', id: 'mine1' })]);
  check("they can't edit or delete my messages", d.messages.get(rowKey(ANN, 'mine1'))?.text === 'my words');
  const ancient = text(ANN, 'ancient', { at: NOW - DELETE_WINDOW_MS - 3600_000, ts: NOW - DELETE_WINDOW_MS - 3600_000 });
  d.run([ancient]);
  d.run([env(ANN, { t: 'delete', id: ancient.id })]);
  check('a delete after 2 days is refused', d.messages.get(rowKey(ANN, ancient.id))?.deleted !== true);
  check('the edit window constant is what the test assumes (the old message is 3 h old)', EDIT_WINDOW_MS < 2 * 3600_000);
}

// ---------- strangers and blocked contacts ----------
{
  const d = fresh();
  d.ctx = { ...d.ctx, hidden: true };
  const m = text(BOB, 'buy now');
  const p = d.run([m, text(BOB, 'really', { payload: { t: 'text', text: 'really', name: 'Bobby' } })]);
  const c = d.contacts.get(BOB);
  check('a stranger becomes a message request with two unread', c?.status === 'request' && c.unread === 2 && c.added === NOW);
  check('a request shows the name they last gave', c?.name === 'Bobby');
  check('no receipt to a stranger, and a pop-up without their text', eff(p, 'receipt').length === 0 && eff(p, 'notify').every((e) => e.title === 'cha7' && e.body === ''));
  const ph = photo(BOB, 'blob9');
  const r = d.run([ph, env(BOB, { t: 'react', id: m.id, e: '👍' })]);
  check("a stranger's photo waits for a tap and their reaction is dropped", eff(r, 'fetch').length === 0 && !d.messages.get(rowKey(BOB, m.id))?.reactThem);
}
{
  const d = fresh(contact(BOB, 'blocked'));
  const m = text(BOB, 'let me in');
  const p = d.run([m, env(BOB, { t: 'edit', id: 'x', text: 'y' })]);
  check('a blocked contact: nothing stored, nothing shown, only seen markers', d.of(BOB).length === 0 && p.effects.length === 0 && p.writes.contacts.length === 0 && d.seen.has(rowKey(BOB, m.id)));
}

// ---------- receipts ----------
{
  const d = fresh(contact(ANN, 'accepted'));
  const out = (id: string, status: Message['status']): Message => ({ peer: ANN, id, out: true, kind: 'text', text: id, ts: NOW - 1000, status });
  for (const m of [out('s1', 'sent'), out('s2', 'sent'), out('s3', 'read'), out('s4', 'sending')]) d.messages.set(rowKey(ANN, m.id), m);
  const got = text(ANN, 'theirs');
  d.run([got]);
  const p = d.run([
    env(ANN, { t: 'receipt', kind: 'delivered', ids: ['s1', 's2', 's3', 'gone', got.id] }),
    env(ANN, { t: 'receipt', kind: 'read', ids: ['s1', 's4'] }),
    env(ANN, { t: 'receipt', kind: 'delivered', ids: ['s1'] }),
  ]);
  const st = (id: string) => d.messages.get(rowKey(ANN, id))?.status;
  check('receipts move my messages forward, never back', st('s1') === 'read' && st('s2') === 'delivered' && st('s3') === 'read' && st('s4') === 'read');
  check("a receipt can't touch a received message or one that isn't there", st(got.id) === 'received' && !d.messages.has(rowKey(ANN, 'gone')));
  check('each changed row is written once; receipts leave no seen marker', p.writes.rows.length === 3 && p.writes.seen.length === 0);
}

// ---------- my other devices (sync) ----------
const syncMsg = (peer: string, id: string, t: string, ts = NOW - 5000): Payload => ({ t: 'sync', op: 'msg', peer, msg: { id, ts, kind: 'text', text: t } });
{
  const d = fresh(contact(ANN, 'accepted', { lastTs: 5 }));
  const p = d.run([
    env(ME, syncMsg(ANN, 'o1', 'sent elsewhere')),
    env(ME, { t: 'sync', op: 'edit', at: Date.now(), peer: ANN, id: 'o1', text: 'sent elsewhere, edited' }),
    env(ME, { t: 'sync', op: 'react', peer: ANN, id: 'o1', e: '👀' }),
    env(ME, syncMsg(ANN, 'o2', 'ahead', NOW + 60_000)),
  ]);
  const row = d.messages.get(rowKey(ANN, 'o1'));
  check('my message from another device, edited and reacted to in one batch', row?.out === true && row.status === 'sent' && row.text === 'sent elsewhere, edited' && row.reactMe === '👀' && p.writes.rows.length === 2);
  check('its clock ahead of mine is clamped', d.messages.get(rowKey(ANN, 'o2'))?.ts === NOW);
  check('the chat entry shows it as mine and counts nothing unread', d.contacts.get(ANN)!.lastOut === true && d.contacts.get(ANN)!.unread === 0 && d.contacts.get(ANN)!.lastText === 'ahead');
  d.run([env(ME, { t: 'sync', op: 'delete', peer: ANN, id: 'o2' })]);
  check('deleted for everyone on another device', d.messages.get(rowKey(ANN, 'o2'))?.deleted === true && d.contacts.get(ANN)!.lastText === 'Message deleted');
  const before = d.dump();
  d.run([env(BOB, syncMsg(ANN, 'forged', 'not me'))]);
  check('a sync item from someone else does nothing', !d.messages.has(rowKey(ANN, 'forged')) && d.dump() !== before && d.seen.size === 6);
  const have: Message = { peer: ANN, id: 'o3', out: true, kind: 'image', text: '', ts: NOW - 10, status: 'sent', media: { ...blob('b3'), kind: 'image', mime: 'image/jpeg', have: true } };
  d.messages.set(rowKey(ANN, 'o3'), have);
  const again = d.run([env(ME, { t: 'sync', op: 'msg', peer: ANN, msg: { id: 'o3', ts: NOW, kind: 'image', text: '', media: { kind: 'image', blob: blob('b3'), mime: 'image/jpeg' } } })]);
  check('my own copy of a message I sent from here: only "file done"', again.writes.rows.length === 0 && eff(again, 'frame')[0]?.frame.t === 'blobdone');
}
{
  const d = fresh(contact(ANN, 'accepted'));
  const a = text(ANN, 'unread before', { at: NOW - 9000 });
  d.run([a]);
  const b = text(ANN, 'unread in the batch', { at: NOW - 5000 });
  const p = d.run([b, env(ME, { t: 'sync', op: 'read', peer: ANN }), text(ANN, 'after the read', { at: NOW - 1000 })]);
  check('read on another device: earlier rows and those of this batch are seen, later ones not', d.of(ANN).map((m) => m.status).join() === 'seen,seen,received');
  check('unread counts only what came after', d.contacts.get(ANN)!.unread === 1 && p.writes.contacts.length === 1);
  check('the older row is among the rows to show', p.rows.some((m) => m.id === a.id && m.status === 'seen'));
}
{
  const d = fresh(contact(ANN, 'accepted'), contact(BOB, 'blocked'));
  d.ctx = { ...d.ctx, active: ANN };
  const f1 = photo(ANN, 'f1');
  d.media.add(fid(ANN, f1.id));
  d.media.add('f1'); // some other row's file that happens to have the id this sender gave theirs
  d.run([f1, text(ANN, 'bye')]);
  const p = d.run([text(ANN, 'one more'), env(ME, { t: 'sync', op: 'remove', peer: ANN }), env(ME, { t: 'sync', op: 'remove', peer: BOB })]);
  check('chat removed on another device: rows, files and contact go', d.of(ANN).length === 0 && !d.media.has(fid(ANN, f1.id)) && !d.contacts.has(ANN) && p.gone.join() === ANN && p.writes.rows.length === 0);
  check('only the chat\'s own files go', d.media.has('f1'));
  check('the open chat is closed; a blocked contact stays blocked', p.closed === ANN && d.contacts.get(BOB)?.status === 'blocked');
  d.ctx = { ...d.ctx, active: null };
  const q = d.run([text(ANN, 'hello again'), env(ME, { t: 'sync', op: 'remove', peer: ANN }), env(ME, syncMsg(ANN, 'back', 'I wrote back'))]);
  check('removed, then written to again in the same batch: only the new message is left', d.of(ANN).map((m) => m.id).join() === 'back' && d.contacts.get(ANN)?.status === 'accepted' && q.gone.length === 0 && q.closed === null);
}
{
  const d = fresh(contact(ME, 'accepted', { name: 'Notes', pinned: true }));
  const p = d.run([
    env(ME, { t: 'sync', op: 'contact', peer: ANN, status: 'accepted', name: 'Ann', alias: 'Annie' }),
    env(ME, { t: 'sync', op: 'contact', peer: ME, status: 'blocked', name: 'x', alias: 'Notes' }),
    env(ME, syncMsg(ME, 'n1', 'note to self')),
    env(ME, { t: 'sync', op: 'read', peer: ME }),
    env(ME, { t: 'sync', op: 'remove', peer: ME }),
    text(ME, 'not a sync item'),
  ]);
  check('a contact accepted on another device is added and told to the server', d.contacts.get(ANN)?.status === 'accepted' && d.contacts.get(ANN)?.alias === 'Annie' && eff(p, 'frame').length === 1);
  const notes = d.contacts.get(ME)!;
  check('Notes: only the alias and the notes sync; it is never blocked or removed', notes.status === 'accepted' && notes.alias === 'Notes' && notes.name === 'Notes' && d.of(ME).map((m) => m.id).join() === 'n1' && notes.lastText === 'note to self');
  check('all six are seen', p.writes.seen.length === 6);
  // A note deleted on another device of mine: the row goes, no placeholder. An edit has no time limit.
  d.messages.set(rowKey(ME, 'old'), { peer: ME, id: 'old', out: true, kind: 'text', text: 'old note', ts: NOW - 90 * 24 * 3600_000, status: 'sent' });
  const q = d.run([env(ME, { t: 'sync', op: 'edit', at: Date.now(), peer: ME, id: 'old', text: 'old note, edited' }), env(ME, { t: 'sync', op: 'delete', peer: ME, id: 'n1' })]);
  check('Notes: an old note is still edited from another device', d.messages.get(rowKey(ME, 'old'))?.text === 'old note, edited');
  check('Notes: a note deleted on another device is dropped here, and the chat line is asked again', !d.messages.has(rowKey(ME, 'n1')) && q.dropped.length === 1 && eff(q, 'relast').length === 1);
}
{
  // Notes (docs/plans/notes.md): the newest edit wins, archive, long notes.
  const d = fresh(contact(ME, 'accepted', { name: 'Notes', pinned: true }), contact(ANN, 'accepted'));
  d.run([env(ME, syncMsg(ME, 'e1', 'v0'))]);
  d.run([env(ME, { t: 'sync', op: 'edit', at: NOW - 100, peer: ME, id: 'e1', text: 'newer' }), env(ME, { t: 'sync', op: 'edit', at: NOW - 200, peer: ME, id: 'e1', text: 'older, late' })]);
  check('Notes: the newest edit wins, whatever order the edits arrive in', d.messages.get(rowKey(ME, 'e1'))?.text === 'newer' && d.messages.get(rowKey(ME, 'e1'))?.edited === NOW - 100);
  d.run([env(ME, { t: 'sync', op: 'edit', at: NOW + 3_600_000, peer: ME, id: 'e1', text: 'from the future' })]);
  check("Notes: an edit from a clock ahead of mine counts as now", d.messages.get(rowKey(ME, 'e1'))?.edited === NOW);
  const tie = (order: string[]) => {
    const t = fresh(contact(ME, 'accepted', { name: 'Notes', pinned: true }));
    t.run([env(ME, syncMsg(ME, 'e1', 'v0'))]);
    for (const x of order) t.run([env(ME, { t: 'sync', op: 'edit', at: NOW - 7, peer: ME, id: 'e1', text: x })]);
    return t.messages.get(rowKey(ME, 'e1'))?.text;
  };
  check('Notes: two edits in the same millisecond: every device keeps the same one', tie(['a', 'b']) === tie(['b', 'a']));

  d.run([env(ME, { t: 'sync', op: 'note', peer: ME, id: 'e1', arch: true, at: NOW - 50 })]);
  check('Notes: archived on another device', d.messages.get(rowKey(ME, 'e1'))?.arch === true && d.messages.get(rowKey(ME, 'e1'))?.archAt === NOW - 50);
  d.run([env(ME, { t: 'sync', op: 'note', peer: ME, id: 'e1', arch: false, at: NOW - 60 })]);
  check('Notes: an older unarchive arriving late changes nothing', d.messages.get(rowKey(ME, 'e1'))?.arch === true);
  d.run([env(ME, { t: 'sync', op: 'note', peer: ME, id: 'e1', arch: false, at: NOW - 10 })]);
  check('Notes: a newer unarchive wins', d.messages.get(rowKey(ME, 'e1'))?.arch === undefined);
  d.run([env(ME, syncMsg(ANN, 'x1', 'to Ann')), env(ME, { t: 'sync', op: 'note', peer: ANN, id: 'x1', arch: true, at: NOW })]);
  check('Archive is for my notes only: not in a chat with someone', d.messages.get(rowKey(ANN, 'x1'))?.arch === undefined);

  // The trash: synced like the archive, with a time of its own.
  const trashOp = (id: string, trash: boolean, at: number, peer = ME) => env(ME, { t: 'sync', op: 'note', peer, id, trash, at });
  const t1 = () => d.messages.get(rowKey(ME, 'e1'));
  const tq = d.run([trashOp('e1', true, NOW - 50)]);
  check('Notes: trashed on another device, and the chat line is asked again', t1()?.trash === true && t1()?.trashAt === NOW - 50 && eff(tq, 'relast').length === 1);
  d.run([trashOp('e1', false, NOW - 60)]);
  check('Notes: an older restore arriving late changes nothing', t1()?.trash === true && t1()?.trashAt === NOW - 50);
  d.run([env(ME, { t: 'sync', op: 'note', peer: ME, id: 'e1', arch: true, at: NOW - 5 })]);
  check('Notes: archive and trash each keep their own state and time', t1()?.trash === true && t1()?.arch === true && t1()?.trashAt === NOW - 50 && t1()?.archAt === NOW - 5);
  d.run([trashOp('e1', false, NOW - 10)]);
  check('Notes: a newer restore wins (the note is archived as before)', t1()?.trash === undefined && t1()?.trashAt === NOW - 10 && t1()?.arch === true);
  d.run([trashOp('e1', true, NOW - 20)]);
  check('Notes: a trash older than the restore, arriving late, changes nothing', t1()?.trash === undefined);
  d.run([trashOp('e1', true, NOW + 3_600_000)]);
  check('Notes: a trash from a clock ahead of mine counts as now', t1()?.trash === true && t1()?.trashAt === NOW);
  const trashOrder = (ops: [boolean, number][]) => {
    const t = fresh(contact(ME, 'accepted', { name: 'Notes', pinned: true }));
    t.run([env(ME, syncMsg(ME, 'e1', 'v0'))]);
    for (const [on, at] of ops) t.run([trashOp('e1', on, at)]);
    const m = t.messages.get(rowKey(ME, 'e1'));
    return `${!!m?.trash} ${m?.trashAt}`;
  };
  const steps: [boolean, number][] = [[true, NOW - 30], [false, NOW - 20], [true, NOW - 10]];
  const orders = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]].map((o) => trashOrder(o.map((i) => steps[i])));
  check('Notes: trash, restore, trash: the newest wins in every order of arrival', orders.every((x) => x === `true ${NOW - 10}`), orders.join(' | '));
  {
    const t = fresh(contact(ME, 'accepted', { name: 'Notes', pinned: true }));
    t.run([env(ME, syncMsg(ME, 'e1', 'v0')), trashOp('e1', false, NOW - 10), trashOp('e1', true, NOW - 30)]);
    check('Notes: the same in one batch', t.messages.get(rowKey(ME, 'e1'))?.trash === undefined && t.messages.get(rowKey(ME, 'e1'))?.trashAt === NOW - 10);
    t.run([trashOp('gone', true, NOW - 1)]);
    check('Notes: a trash for a note this device does not have adds nothing', !t.messages.has(rowKey(ME, 'gone')));
  }
  d.run([trashOp('x1', true, NOW, ANN)]);
  check('The trash is for my notes only: not in a chat with someone', d.messages.get(rowKey(ANN, 'x1'))?.trash === undefined && d.messages.get(rowKey(ANN, 'x1'))?.trashAt === undefined);
  {
    const t = fresh(contact(ME, 'accepted', { name: 'Notes', pinMsg: { id: 'p1', by: ME } }));
    t.run([env(ME, syncMsg(ME, 'p1', 'pinned note')), trashOp('p1', true, NOW - 1)]);
    check('Notes: the pinned note, trashed on another device, is no longer pinned', t.contacts.get(ME)?.pinMsg === undefined && t.messages.get(rowKey(ME, 'p1'))?.trash === true);
    t.run([env(ME, { t: 'sync', op: 'delete', peer: ME, id: 'p1' })]);
    check('Notes: "Delete for ever" on another device drops the trashed note here', !t.messages.has(rowKey(ME, 'p1')));
  }

  const big = { ...blob('n9'), size: 50_000 };
  const p = d.run([env(ME, { t: 'sync', op: 'msg', peer: ME, msg: { id: 'L1', ts: NOW - 5, kind: 'text', text: 'Long title #work', note: big } })]);
  const L = d.messages.get(rowKey(ME, 'L1'));
  check('A long note from another device: stored with its caption, its text fetched after', L?.text === 'Long title #work' && L.note?.id === big.id && eff(p, 'fetchNote').length === 1);
  const q = d.run([env(ME, { t: 'sync', op: 'edit', at: NOW - 1, peer: ME, id: 'L1', text: 'short now' })]);
  check('A long note edited short: the file it waited for is let go', d.messages.get(rowKey(ME, 'L1'))?.note === undefined && d.messages.get(rowKey(ME, 'L1'))?.text === 'short now' && eff(q, 'frame').some((e) => e.frame.t === 'blobdone'));
  d.run([env(ME, { t: 'sync', op: 'msg', peer: ANN, msg: { id: 'L2', ts: NOW - 5, kind: 'text', text: 'cap', note: big } })]);
  check('A long note is for my notes only', !d.messages.has(rowKey(ANN, 'L2')));
}
{
  // Federation (shared/src/fed.ts): a contact on another server, added on another device of mine.
  const d = fresh(contact(BOB, 'accepted'));
  d.run([
    env(ME, { t: 'sync', op: 'contact', peer: ANN, status: 'accepted', name: 'Ann', alias: '', h: 'chat.example.org' }),
    env(ME, { t: 'sync', op: 'contact', peer: BOB, status: 'accepted', name: 'Bob', alias: 'Bobby', h: 'evil.example' }),
  ]);
  check('a contact on another server, added on another device: this device learns which server', d.contacts.get(ANN)?.home === 'chat.example.org' && d.contacts.get(ANN)?.status === 'accepted');
  check('a contact this device has already keeps the server it has (a sync item never moves it)', d.contacts.get(BOB)?.home === undefined && d.contacts.get(BOB)?.alias === 'Bobby');
  d.run([env(ME, { t: 'sync', op: 'contact', peer: ANN, status: 'blocked', name: 'Ann', alias: '' })]);
  check('...and a later item without a server leaves it where it is', d.contacts.get(ANN)?.home === 'chat.example.org' && d.contacts.get(ANN)?.status === 'blocked');
}
{
  const d = fresh(contact(ANN, 'accepted'));
  const lacking: Message = { peer: ANN, id: 'w1', out: false, kind: 'image', text: '', ts: NOW - 10, status: 'seen', media: { ...blob('bw'), kind: 'image', mime: 'image/jpeg', have: false, error: 'gone' } };
  d.messages.set(rowKey(ANN, 'w1'), lacking);
  const p = d.run([env(ME, { t: 'sync', op: 'want', peer: ANN, id: 'w1' }), env(ME, { t: 'sync', op: 'ready', peer: ANN, id: 'w1' }), env(ME, { t: 'sync', op: 'ready', peer: ANN, id: 'nope' })]);
  check('"want" and "ready" write only seen markers', p.writes.rows.length === 0 && p.writes.seen.length === 3);
  check('"want" shares the file, "ready" downloads it (the old error cleared)', kinds(p) === 'share,fetch' && eff(p, 'fetch')[0].msg.media?.error === undefined);
  // Removed here with "Clean up": another device's question doesn't bring it back, mine does
  const gone = (asked?: number): Message => ({ ...lacking, id: 'w2', media: { ...lacking.media!, error: undefined, removed: true, ...(asked ? { asked } : {}) } });
  const ready = (m: Message) => {
    const x = fresh(contact(ANN, 'accepted'));
    x.messages.set(rowKey(ANN, 'w2'), m);
    return x.run([env(ME, { t: 'sync', op: 'ready', peer: ANN, id: 'w2' })]);
  };
  const q = ready(gone());
  check('"ready" for a file I removed from this device: not downloaded, and the server hears that', kinds(q) === 'frame' && JSON.stringify(eff(q, 'frame')[0].frame) === JSON.stringify({ t: 'blobdone', id: 'bw', by: ME }));
  check('unless this device asked for it', kinds(ready(gone(NOW))) === 'fetch');
}

// ---------- the names of my devices (sync item `devname`) ----------
{
  const DEV = 'devAAAAAAAAAAAAAAAAAAA';
  const DEV2 = 'devBBBBBBBBBBBBBBBBBBB';
  const dn = (dev: string, name: string, auto: boolean, at: number, peer = ME): Payload => ({ t: 'sync', op: 'devname', peer, dev, name, auto, at });
  const names = (d: Db) => (d.kv.get(DEVICE_NAMES_KEY) ?? {}) as DeviceNames;
  const d = fresh(contact(ME, 'accepted', { name: 'Notes' }), contact(ANN, 'accepted'));
  const needs = batchNeeds([env(ME, dn(DEV, 'Chrome on Windows', true, NOW - 5000))], d.ctx);
  check('device name: only the kept names are read (no rows, no chat)', needs.write && needs.stores.includes('kv') && needs.kv.join() === DEVICE_NAMES_KEY && needs.rows.length === 0 && needs.last.length === 0);
  const p = d.run([env(ME, dn(DEV, 'Chrome on Windows', true, NOW - 5000))]);
  check('device name: a device\'s own name is kept on this device', names(d)[DEV]?.auto === 'Chrome on Windows' && names(d)[DEV].autoAt === NOW - 5000 && deviceLabel(DEV, names(d)) === 'Chrome on Windows');
  check('...the screen is told, nothing else happens (no row, no contact, no frame for the server)', kinds(p) === 'devnames' && eff(p, 'devnames')[0].names[DEV].auto === 'Chrome on Windows' && p.writes.rows.length === 0 && p.writes.contacts.length === 0 && p.writes.seen.length === 1 && d.of(ME).length === 0);
  // A rename on another device, then an older one that arrives late, and one for a device this one doesn't know.
  const q = d.run([
    env(ME, dn(DEV, 'Work laptop', false, NOW - 4000)),
    env(ME, dn(DEV, 'Older name', false, NOW - 4500)),
    env(ME, dn(DEV2, 'Safari on iPhone', true, NOW - 3000)),
  ]);
  check('device name: a name I typed beats the device\'s own', deviceLabel(DEV, names(d)) === 'Work laptop' && names(d)[DEV].auto === 'Chrome on Windows');
  check('device name: the newest wins, whatever the order they arrive in', names(d)[DEV].name === 'Work laptop' && names(d)[DEV].at === NOW - 4000);
  check('device name: kept for a device not known here (it may be listed later)', deviceLabel(DEV2, names(d)) === 'Safari on iPhone');
  check('device name: one update of the screen per batch, with every change', eff(q, 'devnames').length === 1 && Object.keys(eff(q, 'devnames')[0].names).length === 2 && q.writes.kv.length === 1);
  const before = d.dump();
  const same = d.run([env(ME, dn(DEV, 'Older still', false, NOW - 9000))]);
  check('device name: an older one changes nothing but the seen marker', same.effects.length === 0 && same.writes.kv.length === 0 && names(d)[DEV].name === 'Work laptop' && d.dump() !== before);
  d.run([env(ME, dn(DEV, 'From the future', false, NOW + 3600_000))]);
  check('device name: a time ahead of this device counts as now', names(d)[DEV].name === 'From the future' && names(d)[DEV].at === NOW);
  d.run([env(ME, dn(DEV, '', false, NOW + 7200_000))]);
  check('device name: an equal time does not take a name away; a later batch can', names(d)[DEV].name === 'From the future');
  d.ctx = { ...d.ctx, now: NOW + 10 };
  d.run([env(ME, dn(DEV, '', false, NOW + 5))]);
  check('device name: taken away, the device\'s own name shows again', names(d)[DEV].name === '' && deviceLabel(DEV, names(d)) === 'Chrome on Windows');
  d.ctx = { ...d.ctx, now: NOW };
  // Not from my own key, or not filed under my own key: nothing.
  const kept = JSON.stringify(names(d));
  const forged = d.run([env(ANN, dn(DEV, 'Hacked', false, NOW)), env(BOB, dn(DEV2, 'Hacked', true, NOW)), env(ME, dn(DEV, 'Wrong chat', false, NOW, ANN))]);
  check('device name: only my own key can name my devices', JSON.stringify(names(d)) === kept && forged.effects.length === 0 && forged.writes.kv.length === 0 && !d.contacts.has(BOB));
  // The same envelope again (a replay): nothing.
  const again = env(ME, dn(DEV, 'Replayed', false, NOW - 1));
  d.run([again]);
  const replay = d.run([again]);
  check('device name: a replayed envelope is dropped', replay.writes.seen.length === 0 && replay.effects.length === 0);
  // Junk kept on the device is cleaned as the next name comes in.
  const j = fresh(contact(ME, 'accepted'));
  j.kv.set(DEVICE_NAMES_KEY, { [DEV]: { name: 'Lap\u0000top', at: 5 }, junk: 'x', [DEV2]: 7 });
  j.run([env(ME, dn(DEV2, 'Firefox on Linux', true, NOW - 10))]);
  check('device name: a damaged record on the device is cleaned with the next change', Object.keys(names(j)).sort().join() === [DEV, DEV2].sort().join() && names(j)[DEV].name === 'Laptop' && names(j)[DEV2].auto === 'Firefox on Linux');
  // With other messages in one batch: each does its own thing.
  const m = fresh(contact(ME, 'accepted'), contact(ANN, 'accepted'));
  const mixed = m.run([text(ANN, 'hi'), env(ME, dn(DEV, 'Edge on Android', true, NOW - 10)), env(ME, syncMsg(ANN, 'mine1', 'sent elsewhere'))]);
  check('device name: rides in a batch with other messages', m.of(ANN).length === 2 && names(m)[DEV].auto === 'Edge on Android' && eff(mixed, 'devnames').length === 1 && mixed.writes.seen.length === 3);
  // What the wire parser hands on is what the planner takes.
  const wire = decodePayload(encodePayload(dn(DEV, '  Kitchen‮ tablet ', false, NOW - 1)));
  const w = fresh(contact(ME, 'accepted'));
  w.run([env(ME, wire)]);
  check('device name: cleaned on the way in', names(w)[DEV].name === 'Kitchen tablet');
}

// ---------- hello (joined with my invite) ----------
{
  const d = fresh();
  d.ctx = { ...d.ctx, hidden: true };
  d.kv.set(INVITES, { proofA: NOW + 1000, expired: NOW - 1 });
  const hello = (inv: string): Payload => ({ t: 'hello', name: 'Newcomer', inv });
  const p = d.run([env(ANN, hello('proofA')), env(BOB, hello('proofA')), env(BOB, hello('expired')), text(ANN, 'thanks for the invite')]);
  check('my invite adds them as a contact, once', d.contacts.get(ANN)?.status === 'accepted' && d.contacts.get(ANN)?.name === 'Newcomer' && !d.contacts.has(BOB));
  check('the invite is used up, the others are left alone', JSON.stringify(d.kv.get(INVITES)) === JSON.stringify({ expired: NOW - 1 }));
  check('the server and my devices are told, and a pop-up says who joined', eff(p, 'frame')[0]?.frame.t === 'contact' && eff(p, 'syncContact')[0]?.pub === ANN && eff(p, 'notify')[0]?.body === 'Joined with your invite');
  check('their first message in the same batch already counts as from a contact', eff(p, 'receipt').length === 1 && d.contacts.get(ANN)!.lastText === 'thanks for the invite');
  check('the new chat is announced once, after my devices were told (it gets my default timer)', eff(p, 'started').length === 1 && eff(p, 'started')[0].pub === ANN && p.effects.findIndex((e) => e.t === 'started') > p.effects.findIndex((e) => e.t === 'syncContact'));
}

// ---------- P2P signaling and unknown types ----------
{
  const d = fresh(contact(ANN, 'accepted'));
  const offer: Payload = { t: 'p2p', kind: 'end', sid: 's1' };
  const items = [env(ANN, offer, { ts: NOW, at: NOW }), env(ANN, offer, { ts: NOW - 120_000, at: NOW - 120_000 }), env(BOB, offer, { ts: NOW, at: NOW })];
  const needs = batchNeeds(items, d.ctx);
  const before = d.dump();
  const p = d.run(items);
  check('P2P signaling opens no write transaction and writes nothing', needs.write === false && d.dump() === before);
  check('only a fresh one from a contact is passed on', eff(p, 'p2p').length === 1 && eff(p, 'p2p')[0].from === ANN && p.effects.length === 1);
  check('a fresh one is not late, and says how old it is', eff(p, 'p2p')[0].late === false && eff(p, 'p2p')[0].age === 0);
}
{
  // A call's offer rings until it is a minute old; an older one is passed on as late (a missed call).
  const d = fresh(contact(ANN, 'accepted'), contact(BOB, 'request'));
  const sdp = 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n';
  const call = (sid: string): Payload => ({ t: 'p2p', kind: 'call', sid, sdp });
  const taken: Payload = { t: 'p2p', kind: 'taken', sid: 'c2' };
  const p = d.run([
    env(ANN, call('c1'), { ts: NOW - 40_000, at: NOW - 40_000 }),
    env(ANN, call('c2'), { ts: NOW - 90_000, at: NOW - 90_000 }),
    env(ANN, taken, { ts: NOW - 80_000, at: NOW - 80_000 }),
    env(ANN, { t: 'p2p', kind: 'end', sid: 'c3' }, { ts: NOW - 90_000, at: NOW - 90_000 }),
    env(BOB, call('c4'), { ts: NOW - 90_000, at: NOW - 90_000 }),
  ]);
  const e = eff(p, 'p2p');
  check('an offer 40 s old still rings, with its age', e[0]?.late === false && e[0].age === 40_000 && e[0].payload.sid === 'c1');
  check('an offer 90 s old is passed on as late', e[1]?.late === true && e[1].payload.sid === 'c2' && e[1].payload.kind === 'call');
  check('so is a late "taken" (answered on another device of mine)', e[2]?.late === true && e[2].payload.kind === 'taken');
  check('other late signaling is dropped, and so is a late offer from someone who is no contact', e.length === 3);
}
{
  // Group calls: signaling from a member of a group I am in (a contact or not), and from my own other devices.
  const GID = 'grp'.padEnd(22, 'c');
  const EVE = 'eve'.padEnd(43, 'E');
  const group = { members: [ME, ANN, BOB], owner: ANN, ver: 1, sig: 's' };
  const d = fresh(contact(ANN, 'accepted'), contact(GID, 'accepted', { group }));
  const gc = (kind: 'ring' | 'join' | 'leave' | 'end', sid: string): Payload => ({ t: 'gcall', g: GID, kind, sid });
  const items = [
    env(ANN, gc('ring', 'r1'), { ts: NOW - 40_000, at: NOW - 40_000 }),
    env(BOB, gc('join', 'j1'), { ts: NOW, at: NOW }),
    env(EVE, gc('ring', 'r2'), { ts: NOW, at: NOW }),
    env(ME, gc('join', 'j2'), { ts: NOW, at: NOW }),
    env(ANN, gc('ring', 'r3'), { ts: NOW - 90_000, at: NOW - 90_000 }),
    env(ANN, gc('end', 'e1'), { ts: NOW - 80_000, at: NOW - 80_000 }),
    env(BOB, gc('join', 'j3'), { ts: NOW - 90_000, at: NOW - 90_000 }),
    env(ANN, { t: 'gcall', g: 'other'.padEnd(22, 'x'), kind: 'ring', sid: 'r4' }, { ts: NOW, at: NOW }),
  ];
  const needs = batchNeeds(items, d.ctx);
  const before = d.dump();
  const p = d.run(items);
  const e = eff(p, 'gcall');
  check('group call signaling opens no write transaction and writes nothing', needs.write === false && d.dump() === before && p.effects.length === e.length);
  check('a ring 40 s old from a member still rings, with its age', e[0]?.from === ANN && e[0].late === false && e[0].age === 40_000 && e[0].payload.kind === 'ring');
  check('a member who is no contact of mine counts too', e[1]?.from === BOB && e[1].payload.kind === 'join' && e[1].late === false);
  check('someone who is not in the group is dropped', !e.some((x) => x.from === EVE));
  check('my own other device is heard (it answered: this one stops ringing)', e[2]?.from === ME && e[2].payload.sid === 'j2');
  check('a ring 90 s old and a late "end" are passed on as late', e[3]?.late === true && e[3].payload.sid === 'r3' && e[4]?.late === true && e[4].payload.kind === 'end');
  check('other late signaling, and a ring for a group I am not in, are dropped', e.length === 5);
  d.contacts.set(GID, { ...d.contacts.get(GID)!, group: { ...group, out: 'left' } });
  check('out of the group: its calls are not heard', eff(d.run([env(ANN, gc('ring', 'r5'), { ts: NOW, at: NOW })]), 'gcall').length === 0);
  d.contacts.set(GID, { ...d.contacts.get(GID)!, group });
  d.contacts.set(BOB, contact(BOB, 'blocked'));
  check('someone I blocked can not ring me through a group', eff(d.run([env(BOB, gc('ring', 'r6'), { ts: NOW, at: NOW })]), 'gcall').length === 0);
}
{
  const d = fresh(contact(ANN, 'accepted'), contact(BOB, 'request'));
  const p = d.run([env(ANN, null), env(BOB, null), env(ME, null), text(ANN, 'known')]);
  check('an unknown type may wait only from a contact or my own device', p.unknown.join() === 'true,false,true,false');
  check('and leaves no seen marker', p.writes.seen.length === 1);
}

// ---------- disappearing messages ----------
{
  const HOUR = 3600;
  const d = fresh(contact(ANN, 'accepted'), contact(BOB, 'request'));
  // Ann turns the timer on.
  let p = d.run([env(ANN, { t: 'timer', ttl: HOUR, at: NOW - 60_000 })]);
  let ann = d.contacts.get(ANN)!;
  const line = d.of(ANN)[0];
  check('a timer change sets the chat\'s timer', ann.ttl === HOUR && ann.ttlAt === NOW - 60_000);
  check('and writes a line that says who changed it to what', line?.sys?.t === 'timer' && line.sys.by === ANN && line.sys.ttl === HOUR && line.status === 'seen');
  check('the line is not an unread message and sends no receipt', ann.unread === 0 && eff(p, 'receipt').length === 0);
  // An older change that arrives late changes nothing.
  d.run([env(ANN, { t: 'timer', ttl: 0, at: NOW - 120_000 })]);
  check('an older change is ignored', d.contacts.get(ANN)!.ttl === HOUR && d.of(ANN).length === 1);
  // Someone who just added me (still a request here) sends their default timer right behind their first message: taken.
  d.run([env(BOB, { t: 'timer', ttl: HOUR, at: NOW })]);
  check('a timer change in a message request is taken (the chat starts with it once I accept)', d.contacts.get(BOB)!.ttl === HOUR && d.contacts.get(BOB)!.status === 'request' && d.of(BOB).length === 1);
  // Never from someone I blocked, or from someone who is no contact at all.
  d.contacts.set(BOB, { ...d.contacts.get(BOB)!, status: 'blocked' });
  d.run([env(BOB, { t: 'timer', ttl: 0, at: NOW + 1 }), env('cat'.padEnd(43, 'C'), { t: 'timer', ttl: HOUR, at: NOW })]);
  check('a timer change from someone I blocked is ignored', d.contacts.get(BOB)!.ttl === HOUR && d.of(BOB).length === 1);
  check('and one from someone unknown makes no contact', !d.contacts.has('cat'.padEnd(43, 'C')));
  // The same value again: only the stamp moves, no second line.
  d.run([env(ANN, { t: 'timer', ttl: HOUR, at: NOW - 30_000 })]);
  check('the same timer again writes no second line', d.of(ANN).length === 1 && d.contacts.get(ANN)!.ttlAt === NOW - 30_000);
  // A change stamped in my future counts as now.
  d.run([env(ANN, { t: 'timer', ttl: 86400, at: NOW + 3600_000 })]);
  check('a stamp from the future is clamped to now', d.contacts.get(ANN)!.ttlAt === NOW && d.contacts.get(ANN)!.ttl === 86400);
  // Messages carry their own timer; the row gets its time from when it was sent.
  const sent = NOW - 10 * 60_000;
  p = d.run([env(ANN, { t: 'text', text: 'gone soon', name: 'Ann', ttl: HOUR }, { ts: sent, at: NOW - 60_000 })]);
  const m = d.of(ANN).find((x) => x.text === 'gone soon');
  check('a disappearing message is stored with its expiry, counted from when it was sent', m?.exp === sent + HOUR * 1000 && m.ttl === HOUR);
  check('and is receipted like any message', eff(p, 'receipt').length === 1);
  // One that is past its time on arrival is never stored (its file in my inbox is let go).
  const before = d.of(ANN).length;
  p = d.run([
    env(ANN, { t: 'text', text: 'too late', name: 'Ann', ttl: HOUR }, { ts: NOW - 2 * 3600_000 }),
    env(ANN, { t: 'media', kind: 'image', name: 'Ann', blob: blob('LATEBLOB'.padEnd(22, 'x')), mime: 'image/gif', ttl: HOUR }, { ts: NOW - 2 * 3600_000 }),
  ]);
  check('a disappearing message that arrives after its time is dropped', d.of(ANN).length === before && eff(p, 'receipt').length === 0 && eff(p, 'fetch').length === 0);
  check('its file is let go on the server', eff(p, 'frame').some((e) => e.frame.t === 'blobdone'));
  check('but it is marked seen (no replay)', p.writes.seen.length === 2);
  // A sender whose clock runs ahead can't make a message live longer.
  d.run([env(ANN, { t: 'text', text: 'ahead', name: 'Ann', ttl: HOUR }, { ts: NOW + 5 * 60_000, at: NOW })]);
  check('a stamp from the future does not extend the time', d.of(ANN).find((x) => x.text === 'ahead')?.exp === NOW + HOUR * 1000);
  // A reply to a disappearing message carries nothing of it, whatever the sender's app put in.
  d.run([env(ANN, { t: 'text', text: 're', name: 'Ann', reply: { id: m!.id, author: ANN, kind: 'text', snippet: 'gone soon' } })]);
  const re = d.of(ANN).find((x) => x.text === 're');
  check('a quote of a disappearing message is stored without its text', re?.reply?.exp === true && re.reply.snippet === '');
  // My own change and my own message, from another device of mine.
  d.run([env(ME, { t: 'sync', op: 'timer', peer: ANN, ttl: 0, at: NOW })]);
  check('my other device\'s change is not newer than the one I hold: ignored', d.contacts.get(ANN)!.ttl === 86400);
  d.contacts.set(ANN, { ...d.contacts.get(ANN)!, ttlAt: NOW - 1000 });
  d.run([env(ME, { t: 'sync', op: 'timer', peer: ANN, ttl: 0, at: NOW })]);
  const off = d.of(ANN).filter((x) => x.sys?.by === ME).at(-1);
  check('a newer one from my other device turns the timer off, with a line by me', d.contacts.get(ANN)!.ttl === undefined && off?.sys?.t === 'timer' && off.sys.by === ME && off.sys.ttl === undefined);
  d.run([env(ME, { t: 'sync', op: 'msg', peer: ANN, msg: { id: 'S'.repeat(22), ts: NOW - 1000, kind: 'text', text: 'mine', ttl: HOUR } })]);
  check('my own disappearing message synced from another device gets the same expiry', d.messages.get(rowKey(ANN, 'S'.repeat(22)))?.exp === NOW - 1000 + HOUR * 1000);
  d.run([env(ME, { t: 'sync', op: 'msg', peer: ANN, msg: { id: 'T'.repeat(22), ts: NOW - 2 * 3600_000, kind: 'text', text: 'old', ttl: HOUR } })]);
  check('and one past its time is not kept', !d.messages.has(rowKey(ANN, 'T'.repeat(22))));
}
{
  // The payloads: what parses and what doesn't.
  const round = (p: unknown) => decodePayload(new TextEncoder().encode(JSON.stringify(p)));
  check('a timer payload round-trips', JSON.stringify(decodePayload(encodePayload({ t: 'timer', ttl: 3600, at: NOW }))) === JSON.stringify({ t: 'timer', ttl: 3600, at: NOW }));
  check('a timer that is not one of the choices is refused', round({ t: 'timer', ttl: 5, at: NOW }) === null && round({ t: 'text', text: 'x', name: '', ttl: 5 }) === null);
  check('a text keeps its ttl', (round({ t: 'text', text: 'x', name: '', ttl: 86400 }) as { ttl?: number } | null)?.ttl === 86400);
  check('a quote marked disappearing must be empty', round({ t: 'text', text: 'x', name: '', reply: { id: 'Q'.repeat(22), author: ANN, kind: 'text', snippet: 'leak', exp: true } }) === null);
  check('an animated GIF is a photo type', round({ t: 'media', kind: 'image', name: '', blob: blob('G'.repeat(22)), mime: 'image/gif' }) !== null);
  check('sync verify is for people only', round({ t: 'sync', op: 'verify', peer: ANN, on: true }) !== null && round({ t: 'sync', op: 'verify', peer: 'g'.repeat(22), on: true }) === null);
  check('sync chat needs both flags', round({ t: 'sync', op: 'chat', peer: ANN, pin: true, arch: false }) !== null && round({ t: 'sync', op: 'chat', peer: ANN, pin: true }) === null);
}

// ---------- verified, pinned and archived: from my other device ----------
{
  const d = fresh(contact(ANN, 'accepted'));
  d.run([env(ME, { t: 'sync', op: 'verify', peer: ANN, on: true }), env(ME, { t: 'sync', op: 'chat', peer: ANN, pin: true, arch: false })]);
  check('verified and pinned follow my other device', d.contacts.get(ANN)!.verified === true && d.contacts.get(ANN)!.pinned === true);
  d.run([env(ME, { t: 'sync', op: 'verify', peer: ANN, on: false }), env(ME, { t: 'sync', op: 'chat', peer: ANN, pin: false, arch: true })]);
  const c = d.contacts.get(ANN)!;
  check('and so do removing the mark, and archiving', c.verified === undefined && c.pinned === undefined && c.archived === true);
  d.run([env(ANN, { t: 'sync', op: 'verify', peer: ANN, on: true })]);
  check('nobody else can mark themselves verified', d.contacts.get(ANN)!.verified === undefined);
  // A new message leaves an archived chat archived.
  d.run([text(ANN, 'still here?')]);
  check('a new message keeps the chat archived and counts as unread', d.contacts.get(ANN)!.archived === true && d.contacts.get(ANN)!.unread === 1);
}

// ---------- marked as unread: from my other device ----------
{
  const d = fresh(contact(ANN, 'accepted'), contact(BOB, 'blocked'));
  const round = (p: unknown) => decodePayload(new TextEncoder().encode(JSON.stringify(p)));
  check('sync unread round-trips', JSON.stringify(round({ t: 'sync', op: 'unread', peer: ANN })) === JSON.stringify({ t: 'sync', op: 'unread', peer: ANN }));
  d.run([env(ME, { t: 'sync', op: 'unread', peer: ANN }), env(ME, { t: 'sync', op: 'unread', peer: BOB }), env(ME, { t: 'sync', op: 'unread', peer: ME })]);
  check('a chat marked as unread on my other device is marked here', d.contacts.get(ANN)!.marked === true && d.contacts.get(ANN)!.unread === 0);
  check('never a blocked contact', d.contacts.get(BOB)!.marked === undefined);
  d.run([env(ANN, { t: 'sync', op: 'unread', peer: ANN })]);
  d.run([text(ANN, 'one more')]);
  check('a new message leaves the mark and counts as usual', d.contacts.get(ANN)!.marked === true && d.contacts.get(ANN)!.unread === 1);
  d.run([env(ME, { t: 'sync', op: 'read', peer: ANN })]);
  check('opening the chat on my other device takes the mark away', d.contacts.get(ANN)!.marked === undefined && d.contacts.get(ANN)!.unread === 0);
  d.contacts.set(BOB, contact(BOB, 'accepted'));
  d.run([env(BOB, { t: 'sync', op: 'unread', peer: BOB })]);
  check('nobody else can mark a chat of mine as unread', d.contacts.get(BOB)!.marked === undefined);
}

// ---------- running twice ----------
{
  const d = fresh(contact(ANN, 'accepted'));
  const items = [text(ANN, 'a'), text(ANN, 'b'), env(ME, syncMsg(ANN, 'mine', 'c'))];
  const needs = batchNeeds(items, d.ctx);
  const plan = planBatch(d.load(needs), items, d.ctx);
  d.write(plan.writes);
  const once = d.dump();
  d.write(plan.writes);
  check('the same writes applied twice leave the same database', d.dump() === once);
  const second = d.run(items);
  check('the whole batch run again (after a lost connection) changes nothing: unread is not counted twice', d.dump() === once && d.contacts.get(ANN)!.unread === 2 && second.writes.rows.length === 0);
}

// ---------- shared contact, shared place, album ----------
{
  const CARL = 'carl'.padEnd(43, 'C');
  const d = fresh(contact(ANN, 'accepted'));
  d.ctx = { ...d.ctx, hidden: true };
  const card = env(ANN, { t: 'contact', pub: CARL, cname: 'Carl C', name: 'Ann' });
  let p = d.run([card]);
  let row = d.messages.get(rowKey(ANN, card.id));
  check('a contact card is stored as a message without text', row?.kind === 'text' && row.text === '' && row.card?.pub === CARL && row.card.name === 'Carl C' && row.status === 'received');
  check('nobody is added by a card', !d.contacts.has(CARL) && d.contacts.size === 1);
  check('the chat list and the pop-up say whose card it is', d.contacts.get(ANN)!.lastText === 'Contact: Carl C' && eff(p, 'notify')[0]?.body === 'Contact: Carl C' && d.contacts.get(ANN)!.unread === 1);
  check('it gets a receipt like any message', eff(p, 'receipt')[0]?.id === card.id);
  const loc = env(ANN, { t: 'loc', lat: 60.16952, lon: 24.93545, acc: 12, name: 'Ann' });
  p = d.run([loc]);
  row = d.messages.get(rowKey(ANN, loc.id));
  check('a location is stored with its numbers', row?.loc?.lat === 60.16952 && row.loc.lon === 24.93545 && row.loc.acc === 12 && row.text === '');
  check('the chat list and the pop-up never show the coordinates', d.contacts.get(ANN)!.lastText === 'Location' && eff(p, 'notify')[0]?.body === 'Location');
  // An edit can't turn a card or a place into a text.
  d.run([env(ANN, { t: 'edit', id: card.id, text: 'gotcha' }), env(ANN, { t: 'edit', id: loc.id, text: 'gotcha' })]);
  check('a card or a place is never edited', d.messages.get(rowKey(ANN, card.id))?.text === '' && d.messages.get(rowKey(ANN, loc.id))?.text === '' && !d.messages.get(rowKey(ANN, card.id))?.edited);
  d.run([env(ANN, { t: 'delete', id: card.id })]);
  row = d.messages.get(rowKey(ANN, card.id));
  check('deleted for everyone: the card is gone from the row', row?.deleted === true && row.card === undefined);
  // A disappearing place that is past its time is never stored.
  const late = env(ANN, { t: 'loc', lat: 1, lon: 2, acc: 3, name: 'Ann', ttl: 3600 }, { ts: NOW - 2 * 3600_000, at: NOW - 2 * 3600_000 });
  d.run([late]);
  check('a disappearing place past its time is not stored', !d.messages.has(rowKey(ANN, late.id)));
  const timed = env(ANN, { t: 'loc', lat: 1, lon: 2, acc: 3, name: 'Ann', ttl: 3600 });
  d.run([timed]);
  check('one in time carries its expiry', d.messages.get(rowKey(ANN, timed.id))?.exp === timed.ts + 3600_000);
}
{
  // A stranger may send a card or a place like any first message: it waits as a request, nothing pops up with content.
  const d = fresh();
  d.ctx = { ...d.ctx, hidden: true };
  const m = env(BOB, { t: 'loc', lat: 1, lon: 2, acc: 3, name: 'Bob' });
  const p = d.run([m]);
  check('a place from a stranger is a message request', d.contacts.get(BOB)?.status === 'request' && !!d.messages.get(rowKey(BOB, m.id))?.loc);
  check('with no receipt and no content in the pop-up', eff(p, 'receipt').length === 0 && eff(p, 'notify')[0]?.body === '');
  const blocked = fresh(contact(BOB, 'blocked'));
  const m2 = env(BOB, { t: 'contact', pub: ANN, cname: 'Ann', name: 'Bob' });
  blocked.run([m2]);
  check('a card from someone blocked is dropped', !blocked.messages.has(rowKey(BOB, m2.id)));
}
{
  const d = fresh(contact(ANN, 'accepted'));
  const AL = 'album'.padEnd(22, 'a');
  const a = env(ANN, { t: 'media', kind: 'image', name: 'Ann', blob: blob('p1'.padEnd(22, '1')), mime: 'image/jpeg', caption: 'trip', al: AL });
  const b = env(ANN, { t: 'media', kind: 'image', name: 'Ann', blob: blob('p2'.padEnd(22, '2')), mime: 'image/jpeg', al: AL });
  const p = d.run([a, b]);
  check('the photos of an album are two messages with the same album id', d.messages.get(rowKey(ANN, a.id))?.al === AL && d.messages.get(rowKey(ANN, b.id))?.al === AL && d.contacts.get(ANN)!.unread === 2);
  check('each has its own file to fetch', eff(p, 'fetch').length === 2 && d.messages.get(rowKey(ANN, a.id))?.media?.id !== d.messages.get(rowKey(ANN, b.id))?.media?.id);
  check('the caption is on the first one', d.messages.get(rowKey(ANN, a.id))?.text === 'trip' && d.messages.get(rowKey(ANN, b.id))?.text === '');
  d.run([env(ANN, { t: 'delete', id: a.id })]);
  check('a deleted photo of an album is no longer part of it', d.messages.get(rowKey(ANN, a.id))?.al === undefined && d.messages.get(rowKey(ANN, b.id))?.al === AL);
  // My own album, synced from another device of mine.
  const OWN = 'own'.padEnd(22, 'o');
  const CRD = 'crd'.padEnd(22, 'c');
  const LOC = 'loc'.padEnd(22, 'l');
  d.run([env(ME, { t: 'sync', op: 'msg', peer: ANN, msg: { id: OWN, ts: NOW - 1000, kind: 'image', text: '', media: { kind: 'image', mime: 'image/jpeg', blob: blob('p3'.padEnd(22, '3')) }, al: AL } })]);
  check('my own album photo from another device keeps its album id', d.messages.get(rowKey(ANN, OWN))?.al === AL);
  d.run([
    env(ME, { t: 'sync', op: 'msg', peer: ANN, msg: { id: CRD, ts: NOW - 900, kind: 'text', text: '', card: { pub: BOB, name: 'Bob' } } }),
    env(ME, { t: 'sync', op: 'msg', peer: ANN, msg: { id: LOC, ts: NOW - 800, kind: 'text', text: '', loc: { lat: 1, lon: 2, acc: 3 } } }),
  ]);
  check('a card and a place I sent on another device arrive here as mine', d.messages.get(rowKey(ANN, CRD))?.card?.pub === BOB && d.messages.get(rowKey(ANN, LOC))?.loc?.acc === 3 && d.messages.get(rowKey(ANN, LOC))?.out === true);
  check('and the chat list says so', d.contacts.get(ANN)!.lastText === 'Location' && d.contacts.get(ANN)!.lastOut === true);
}

// ---------- pinned message ----------
{
  const d = fresh(contact(ANN, 'accepted'), contact(BOB, 'request'));
  const m1 = text(ANN, 'the door code is ||1234||');
  const m2 = text(ANN, 'second');
  d.run([m1, m2]);
  check('a spoiler never shows in the chat list', d.contacts.get(ANN)!.lastText === 'second' && !JSON.stringify(d.run([text(ANN, 'x ||hidden|| y')]).contacts).includes('hidden'));
  const pinOf = (from: string, id: string | undefined, at: number, g?: string) => env(from, { t: 'pin', ...(id ? { id } : {}), at, ...(g ? { g } : {}) });
  const p = d.run([pinOf(ANN, m1.id, NOW - 50_000)]);
  let ann = d.contacts.get(ANN)!;
  const line = d.of(ANN).find((m) => m.sys?.t === 'pin');
  check('a pin sets the chat\'s pinned message', ann.pinMsg?.id === m1.id && ann.pinMsg.by === ANN && ann.pinMsgAt === NOW - 50_000);
  check('and writes a line "X pinned a message"', line?.sys?.by === ANN && line.status === 'seen' && ann.lastText === 'Message pinned');
  check('the line is no unread message and sends no receipt', ann.unread === 3 && eff(p, 'receipt').length === 0 && eff(p, 'notify').length === 0);
  // An older change that arrives late changes nothing.
  d.run([pinOf(ANN, m2.id, NOW - 70_000)]);
  check('an older pin is ignored', d.contacts.get(ANN)!.pinMsg?.id === m1.id);
  // A newer one replaces it.
  d.run([pinOf(ANN, m2.id, NOW - 40_000)]);
  ann = d.contacts.get(ANN)!;
  check('a newer pin replaces it (one pinned message per chat)', ann.pinMsg?.id === m2.id && ann.pinMsgAt === NOW - 40_000 && d.of(ANN).filter((m) => m.sys?.t === 'pin').length === 2);
  // The same message again only moves the stamp.
  d.run([pinOf(ANN, m2.id, NOW - 35_000)]);
  check('the same pin again writes no second line', d.contacts.get(ANN)!.pinMsgAt === NOW - 35_000 && d.of(ANN).filter((m) => m.sys?.t === 'pin').length === 2);
  // Unpin: no line.
  const before = d.of(ANN).length;
  d.run([pinOf(ANN, undefined, NOW - 30_000)]);
  check('an unpin clears it and writes no line', d.contacts.get(ANN)!.pinMsg === undefined && d.contacts.get(ANN)!.pinMsgAt === NOW - 30_000 && d.of(ANN).length === before);
  // A stamp from the future counts as now.
  d.run([pinOf(ANN, m1.id, NOW + 9_000_000)]);
  check('a pin stamped in the future counts as now', d.contacts.get(ANN)!.pinMsg?.id === m1.id && d.contacts.get(ANN)!.pinMsgAt === NOW);
  // From someone I haven't accepted: nothing.
  const b1 = text(BOB, 'hi');
  d.run([b1]);
  d.run([pinOf(BOB, b1.id, NOW - 10)]);
  check('a stranger pins nothing', d.contacts.get(BOB)!.pinMsg === undefined && !d.of(BOB).some((m) => m.sys));
}
{
  // What can't be pinned is not pinned, whatever the other app says; deleting the pinned message unpins.
  const d = fresh(contact(ANN, 'accepted'));
  const once = env(ANN, { t: 'text', text: 'peek', name: 'Ann', once: true });
  const plain = text(ANN, 'keep this');
  d.run([once, plain]);
  d.run([env(ANN, { t: 'pin', id: once.id, at: NOW - 30_000 })]);
  check('a view-once message is never pinned', d.contacts.get(ANN)!.pinMsg === undefined);
  d.run([env(ANN, { t: 'pin', id: plain.id, at: NOW - 20_000 })]);
  check('a normal message is', d.contacts.get(ANN)!.pinMsg?.id === plain.id);
  d.run([env(ANN, { t: 'delete', id: plain.id })]);
  check('deleting the pinned message for everyone clears the pin', d.contacts.get(ANN)!.pinMsg === undefined && d.contacts.get(ANN)!.pinMsgAt === NOW - 20_000);
  d.run([env(ANN, { t: 'pin', id: plain.id, at: NOW - 10_000 })]);
  check('a deleted message is not pinned again', d.contacts.get(ANN)!.pinMsg === undefined);
  // A message this device doesn't hold can still be the chat's pinned one (the bar says it isn't here).
  d.run([env(ANN, { t: 'pin', id: 'elsewhere', at: NOW - 5_000 })]);
  check('a pin of a message that is not on this device is kept', d.contacts.get(ANN)!.pinMsg?.id === 'elsewhere');
  // My own change from another device of mine.
  const mine = text(ANN, 'mine to pin');
  d.run([mine]);
  d.run([env(ME, { t: 'sync', op: 'pinmsg', peer: ANN, id: mine.id, at: NOW - 1_000 })]);
  const c = d.contacts.get(ANN)!;
  check('a pin from my other device is taken, with a line by me', c.pinMsg?.id === mine.id && c.pinMsg.by === ME && d.of(ANN).some((m) => m.sys?.t === 'pin' && m.sys.by === ME));
  d.run([env(ME, { t: 'sync', op: 'pinmsg', peer: ANN, at: NOW - 500 })]);
  check('and so is my unpin', d.contacts.get(ANN)!.pinMsg === undefined);
  d.run([env(ANN, { t: 'sync', op: 'pinmsg', peer: ANN, id: mine.id, at: NOW - 100 })]);
  check('a "sync" from someone else is not mine', d.contacts.get(ANN)!.pinMsg === undefined);
}
{
  // Groups: any member may pin; nobody else.
  const GID = 'grp'.padEnd(22, 'g');
  const group = { members: [ME, ANN, BOB], owner: ANN, ver: 1, sig: 's' };
  const d = fresh(contact(ANN, 'accepted'), contact(GID, 'accepted', { group }));
  const gm = env(BOB, { t: 'text', text: 'meet at 8', name: 'Bob', g: GID });
  d.run([gm]);
  d.run([env(ANN, { t: 'pin', id: gm.id, at: NOW - 30_000, g: GID })]);
  check('a member pins another member\'s message in a group', d.contacts.get(GID)!.pinMsg?.id === gm.id && d.contacts.get(GID)!.pinMsg?.by === ANN && d.of(GID).some((m) => m.sys?.t === 'pin'));
  const EVE = 'eve'.padEnd(43, 'E');
  d.run([env(EVE, { t: 'pin', at: NOW - 20_000, g: GID })]);
  check('someone who is not a member changes nothing', d.contacts.get(GID)!.pinMsg?.id === gm.id);
  d.run([env(ANN, { t: 'pin', id: gm.id, at: NOW - 10_000 })]);
  check('a pin without the group id is about the 1:1 chat, not the group', d.contacts.get(GID)!.pinMsgAt === NOW - 30_000);
  d.contacts.set(GID, { ...d.contacts.get(GID)!, group: { ...group, out: 'left' } });
  d.run([env(ANN, { t: 'pin', at: NOW - 5_000, g: GID })]);
  check('out of the group: its pin no longer changes here', d.contacts.get(GID)!.pinMsg?.id === gm.id);
}

// ---------- 1:1: an id the chat already has is never written over ----------
{
  const d = fresh(contact(ANN, 'accepted'));
  const mine: Message = { peer: ANN, id: 'mine7', out: true, kind: 'text', text: 'I will pay you 10', ts: NOW - 5000, status: 'read' };
  d.messages.set(rowKey(ANN, mine.id), mine);
  const before = JSON.stringify(d.messages.get(rowKey(ANN, mine.id)));
  // Ann (an accepted contact) sends an envelope under the id of MY message.
  const p = d.run([text(ANN, 'I will pay you 1000', { id: mine.id })]);
  check('1:1: a message under the id of one of mine does not replace it', JSON.stringify(d.messages.get(rowKey(ANN, mine.id))) === before);
  check('1:1: and it counts for nothing (no row, no unread, no receipt, no download)', p.writes.rows.length === 0 && d.contacts.get(ANN)!.unread === 0 && d.contacts.get(ANN)!.lastText === '' && kinds(p) === '');
  // The same with one of her own old messages, whose seen marker is long pruned.
  const old = text(ANN, 'the old text');
  d.run([old]);
  d.seen.clear();
  const kept = JSON.stringify(d.messages.get(rowKey(ANN, old.id)));
  d.run([text(ANN, 'what I never said', { id: old.id })]);
  check('1:1: nor one of theirs, once its seen marker is pruned', JSON.stringify(d.messages.get(rowKey(ANN, old.id))) === kept);
  const ph = d.run([photo(ANN, 'bX', { id: mine.id })]);
  check('1:1: a photo under a taken id is refused too', JSON.stringify(d.messages.get(rowKey(ANN, mine.id))) === before && eff(ph, 'fetch').length === 0);
  // Twice in one batch: the first is taken, the second is a repeat.
  const a = text(ANN, 'first');
  d.run([a, text(ANN, 'second', { id: a.id })]);
  check('1:1: the same id twice in one batch keeps the first', d.messages.get(rowKey(ANN, a.id))?.text === 'first');
  // A stranger can't do it either (their request must not rewrite its own earlier rows).
  const s = fresh();
  const first = text(BOB, 'hi, it is Bob');
  s.run([first]);
  s.seen.clear();
  s.run([text(BOB, 'changed', { id: first.id })]);
  check('1:1: a request keeps its rows as well', s.messages.get(rowKey(BOB, first.id))?.text === 'hi, it is Bob' && s.contacts.get(BOB)!.unread === 1);
}

// ---------- a stored message another device of mine already has: no second "delivered" ----------
{
  const GID = 'grp'.padEnd(22, 'd');
  const group = { members: [ME, ANN, BOB], owner: ANN, ver: 1, sig: 's' };
  const d = fresh(contact(ANN, 'accepted', { unread: 0 }), contact(GID, 'accepted', { group }));
  const had = text(ANN, 'my phone had this', { got: true });
  const fresh1 = text(ANN, 'nobody had this');
  const p = d.run([had, fresh1]);
  check('got: the message is stored and counted like any other', d.messages.get(rowKey(ANN, had.id))?.status === 'received' && d.contacts.get(ANN)!.unread === 2 && d.seen.has(rowKey(ANN, had.id)));
  check('got: no "delivered" for it; the one nobody had still gets its receipt', eff(p, 'receipt').map((e) => e.id).join() === fresh1.id && eff(p, 'receipt')[0].kind === 'delivered' && eff(p, 'receipt')[0].got === undefined);
  const gp = d.run([env(BOB, { t: 'text', text: 'in the group', name: 'Bob', g: GID }, { got: true }), env(BOB, { t: 'text', text: 'new in the group', name: 'Bob', g: GID })]);
  check('got, in a group: the same', eff(gp, 'receipt').length === 1 && eff(gp, 'receipt')[0].kind === 'delivered' && eff(gp, 'receipt')[0].g === GID);
  d.ctx = { ...d.ctx, hidden: true };
  const hp = d.run([text(ANN, 'while hidden', { got: true })]);
  check('got: the pop-up and the download are not held back, only the receipt', eff(hp, 'receipt').length === 0 && eff(hp, 'notify').length === 1);
  // The chat is open: "read" is news to the sender, so it goes, marked (with read receipts off it would go out as "delivered": dropped there).
  d.ctx = { ...d.ctx, hidden: false, active: ANN };
  const rp = d.run([text(ANN, 'seen as it comes', { got: true }), text(ANN, 'seen, and new')]);
  const rr = eff(rp, 'receipt');
  check('got, chat open: "read" still goes, marked as already delivered', rr.length === 2 && rr[0].kind === 'read' && rr[0].got === true && rr[1].kind === 'read' && rr[1].got === undefined);
  check('got, read receipts off: that "read" would be a second "delivered", so it is not sent', receiptOut(rr[0].kind, { read: false, groupRead: false }, false) === 'delivered' && receiptOut(rr[0].kind, { read: true, groupRead: false }, false) === 'read');
  d.ctx = { ...d.ctx, active: GID };
  const grp = eff(d.run([env(BOB, { t: 'text', text: 'open group', name: 'Bob', g: GID }, { got: true })]), 'receipt');
  check('got, group open: "read", marked, with the group', grp.length === 1 && grp[0].kind === 'read' && grp[0].got === true && grp[0].g === GID);
}

// ---------- Remind me and Send later (lib/held.ts) ----------
{
  const id22 = (s: string) => s.padEnd(22, '0');
  const NOTE = id22('note');
  const RID = id22('rid1');
  const RID2 = id22('rid2');
  const RID3 = id22('rid3');
  const q = { id: NOTE, author: ME, kind: 'text' as const, snippet: 'call the bank' };
  const d = fresh(contact(ME, 'accepted', { name: 'Notes' }), contact(ANN, 'accepted'));
  d.messages.set(rowKey(ME, NOTE), { peer: ME, id: NOTE, out: true, kind: 'text', text: 'call the bank', ts: NOW - 5000, status: 'sent' });
  const rem = () => cleanReminders(d.kv.get(REMINDERS_KEY))[remKey(ME, NOTE)];
  const remind = (rid: string, at: number, set: number, from = ME): Incoming => env(from, { t: 'sync', op: 'remind', peer: ME, id: NOTE, rid, at, set });

  // A reminder set on another device of mine.
  let p = d.run([remind(RID, NOW + 3600_000, NOW - 1000)]);
  check('remind: kept in the list, the screen is told once', rem()?.at === NOW + 3600_000 && rem()?.rid === RID && kinds(p) === 'held');
  check('remind: no row is written for it', d.of(ME).length === 1);
  d.run([remind(RID2, NOW + 7200_000, NOW - 2000)]);
  check('remind: an older change that comes late loses', rem()?.rid === RID);
  d.run([remind(RID2, NOW + 7200_000, NOW - 500)]);
  check('remind: the newest change wins', rem()?.rid === RID2 && rem()?.at === NOW + 7200_000);
  // In any order: both orders end the same.
  {
    const a = fresh(contact(ME, 'accepted'));
    const b = fresh(contact(ME, 'accepted'));
    a.run([remind(RID, NOW + 1000, NOW - 300), remind(RID2, NOW + 2000, NOW - 200)]);
    b.run([remind(RID2, NOW + 2000, NOW - 200)]);
    b.run([remind(RID, NOW + 1000, NOW - 300)]);
    check('remind: any order ends the same', JSON.stringify(a.kv.get(REMINDERS_KEY)) === JSON.stringify(b.kv.get(REMINDERS_KEY)));
  }
  const before0 = JSON.stringify(d.kv.get(REMINDERS_KEY));
  d.run([remind(RID3, NOW + 1, NOW, ANN)]);
  check('remind: only my own key may sync', JSON.stringify(d.kv.get(REMINDERS_KEY)) === before0);

  // The reminder is due: the envelope my inbox held arrives, with the app in the background.
  d.ctx = { ...d.ctx, hidden: true };
  const due = env(ME, { t: 'sync', op: 'reminder', peer: ME, id: NOTE, q }, { id: RID2, ts: NOW - 100, at: NOW - 100 });
  p = d.run([due]);
  const row = () => d.messages.get(rowKey(ME, RID2));
  check('reminder: a row in my notes, on the incoming side', row()?.out === false && row()?.peer === ME && row()?.rmd?.id === NOTE && row()?.rmd?.peer === ME && row()?.reply?.snippet === 'call the bank' && row()?.text === '');
  check('reminder: unread, and the chat list says what it is', row()?.status === 'received' && d.contacts.get(ME)!.unread === 1 && d.contacts.get(ME)!.lastText === 'Reminder: call the bank' && d.contacts.get(ME)!.lastOut === false);
  check('reminder: a pop-up called "Reminder"', eff(p, 'notify').length === 1 && eff(p, 'notify')[0].title === 'Reminder' && eff(p, 'notify')[0].body === 'call the bank' && eff(p, 'notify')[0].pub === ME);
  check('reminder: no receipt goes to my own key', eff(p, 'receipt').length === 0);
  check('reminder: the bell on the original goes', rem()?.at === 0 && eff(p, 'held').length === 1);
  const once = d.dump();
  const again = d.run([due]);
  check('reminder: a second delivery writes nothing and counts nothing', d.dump() === once && d.contacts.get(ME)!.unread === 1 && again.effects.length === 0);
  d.run([remind(RID2, NOW + 7200_000, NOW - 500)]);
  check('reminder: a late copy of the change that set it cannot bring the bell back', rem()?.at === 0);
  check('reminder: not from someone else', (() => {
    const x = fresh(contact(ME, 'accepted'), contact(ANN, 'accepted'));
    x.run([env(ANN, { t: 'sync', op: 'reminder', peer: ME, id: NOTE, q }, { id: RID3 })]);
    return x.of(ME).length === 0 && x.contacts.get(ME)!.unread === 0;
  })());

  // Read on another device of mine: it is read here too.
  d.run([env(ME, { t: 'sync', op: 'read', peer: ME })]);
  check('read: clears the badge and the row', d.contacts.get(ME)!.unread === 0 && row()?.status === 'seen');

  // Notes open in front: seen as it arrives, nothing counted, no pop-up.
  d.ctx = { ...d.ctx, hidden: false, active: ME };
  p = d.run([env(ME, { t: 'sync', op: 'reminder', peer: ANN, id: NOTE, q: { ...q, author: ANN, snippet: 'see you at 5' } }, { id: RID3 })]);
  const row3 = () => d.messages.get(rowKey(ME, RID3));
  check('reminder, notes open: seen at once', row3()?.status === 'seen' && d.contacts.get(ME)!.unread === 0 && eff(p, 'notify').length === 0);
  check('reminder for a message in another chat: still a row of my notes, pointing there', row3()?.peer === ME && row3()?.rmd?.peer === ANN && d.of(ANN).length === 0);
  check('reminder: a disappearing or view-once original leaves no text', (() => {
    const x = fresh(contact(ME, 'accepted'));
    x.ctx = { ...x.ctx, hidden: true };
    const pl = x.run([env(ME, { t: 'sync', op: 'reminder', peer: ANN, id: NOTE, q: { id: NOTE, author: ANN, kind: 'text', snippet: '', exp: true } }, { id: RID })]);
    return x.contacts.get(ME)!.lastText === 'Reminder: Disappearing message' && eff(pl, 'notify')[0].body === 'Disappearing message';
  })());

  // Deleted on another device of mine (the cancel that came too late): it goes here too.
  d.run([env(ME, { t: 'sync', op: 'delete', peer: ME, id: RID3 })]);
  check('delete: the reminder row goes', row3() === undefined && d.seen.size > 0);
  d.ctx = { ...d.ctx, hidden: true, active: null };
  const RID4 = id22('rid4');
  d.run([env(ME, { t: 'sync', op: 'reminder', peer: ME, id: NOTE, q }, { id: RID4 })]);
  const badge = d.contacts.get(ME)!.unread;
  d.run([env(ME, { t: 'sync', op: 'delete', peer: ME, id: RID4 })]);
  check('delete: an unread one takes its badge along', badge === 1 && d.contacts.get(ME)!.unread === 0 && d.messages.get(rowKey(ME, RID4)) === undefined);
  // Outside my notes a sync delete never touches a row I did not send, a reminder mark or not.
  const theirs = text(ANN, 'theirs');
  d.run([theirs]);
  d.messages.set(rowKey(ANN, RID), { peer: ANN, id: RID, out: false, kind: 'text', text: '', ts: NOW, status: 'seen', rmd: { peer: ME, id: NOTE } });
  d.run([env(ME, { t: 'sync', op: 'delete', peer: ANN, id: theirs.id }), env(ME, { t: 'sync', op: 'delete', peer: ANN, id: RID })]);
  check('delete: refused outside my notes', d.messages.get(rowKey(ANN, theirs.id))?.deleted !== true && d.messages.has(rowKey(ANN, RID)));
  // An edit never reaches a reminder row.
  d.run([env(ME, { t: 'sync', op: 'reminder', peer: ME, id: NOTE, q }, { id: id22('rid5') })]);
  d.run([env(ME, { t: 'sync', op: 'edit', peer: ME, id: id22('rid5'), text: 'changed', at: NOW - 1 })]);
  check('edit: a reminder row is not edited', d.messages.get(rowKey(ME, id22('rid5')))?.text === '');

  // The other side deletes a message I set a reminder for: the reminder stays, the message's words go.
  {
    const x = fresh(contact(ME, 'accepted', { name: 'Notes' }), contact(ANN, 'accepted'));
    const theirMsg = text(ANN, 'the door code is 4711', { id: id22('them') });
    x.run([theirMsg]);
    const key = remKey(ANN, theirMsg.id);
    const SET = id22('set1');
    const quote = { id: theirMsg.id, author: ANN, kind: 'text' as const, snippet: 'the door code is 4711' };
    // Set on this device: the list keeps the quote the held envelope carries.
    x.kv.set(REMINDERS_KEY, { [key]: { peer: ANN, id: theirMsg.id, rid: SET, at: NOW + 3600_000, set: NOW - 1000, q: quote } });
    const pl = x.run([env(ANN, { t: 'delete', id: theirMsg.id })]);
    const kept = cleanReminders(x.kv.get(REMINDERS_KEY))[key];
    check('their delete: my reminder for it stays set', x.messages.get(rowKey(ANN, theirMsg.id))?.deleted === true && kept?.at === NOW + 3600_000 && kept.rid === SET);
    check('their delete: the quote kept with the reminder loses the words', kept?.q?.snippet === 'Message deleted' && !JSON.stringify(x.kv.get(REMINDERS_KEY)).includes('4711'));
    check('their delete: the reminders that arrived already are put right after the commit, and the list is read again', eff(pl, 'unquote').length === 1 && eff(pl, 'unquote')[0].peer === ANN && eff(pl, 'unquote')[0].id === theirMsg.id && eff(pl, 'held').length === 1);
    check('their delete: the list is read with the delete', batchNeeds([env(ANN, { t: 'delete', id: theirMsg.id })], x.ctx).kv.includes(REMINDERS_KEY) && batchNeeds([env(ME, { t: 'sync', op: 'delete', peer: ANN, id: theirMsg.id })], x.ctx).kv.includes(REMINDERS_KEY));
    // The held envelope was sealed with the words: when it arrives, the row quotes the deleted message without them.
    x.ctx = { ...x.ctx, hidden: true };
    const fired = x.run([env(ME, { t: 'sync', op: 'reminder', peer: ANN, id: theirMsg.id, q: quote }, { id: SET, ts: NOW - 50, at: NOW - 50 })]);
    const rrow = x.messages.get(rowKey(ME, SET));
    check('their delete: the reminder still arrives, pointing at the message', rrow?.rmd?.peer === ANN && rrow.rmd.id === theirMsg.id && rrow.status === 'received');
    check('their delete: ...without the words: not in the row, the chat list or the pop-up', rrow?.reply?.snippet === 'Message deleted' && x.contacts.get(ME)!.lastText === 'Reminder: Message deleted' && eff(fired, 'notify')[0].body === 'Message deleted' && !x.dump().includes('4711'));
    check('their delete: the message a reminder is about is read with it', batchNeeds([env(ME, { t: 'sync', op: 'reminder', peer: ANN, id: theirMsg.id, q: quote }, { id: SET })], x.ctx).rows.some(([peer, id]) => peer === ANN && id === theirMsg.id));
  }
  {
    // No reminder for the deleted message: nothing about reminders happens.
    const x = fresh(contact(ME, 'accepted'), contact(ANN, 'accepted'));
    const theirMsg = text(ANN, 'nothing special', { id: id22('them2') });
    x.run([theirMsg]);
    const pl = x.run([env(ANN, { t: 'delete', id: theirMsg.id })]);
    check('their delete, no reminder set: no list written, nothing to put right', eff(pl, 'unquote').length === 0 && eff(pl, 'held').length === 0 && x.kv.get(REMINDERS_KEY) === undefined);
    // A reminder whose original is still there quotes it as before.
    const other = text(ANN, 'still here', { id: id22('them3') });
    x.run([other]);
    x.run([env(ME, { t: 'sync', op: 'reminder', peer: ANN, id: other.id, q: { id: other.id, author: ANN, kind: 'text', snippet: 'still here' } }, { id: id22('rid9') })]);
    check('a reminder for a message that is still there keeps its quote', x.messages.get(rowKey(ME, id22('rid9')))?.reply?.snippet === 'still here');
  }

  // Send later: the list of scheduled messages follows my other devices.
  const LID = id22('later');
  const later = () => cleanLater(d.kv.get(LATER_KEY))[LID];
  const sched = (at: number, set: number, msg?: { text: string }, peer = ANN): Incoming => env(ME, { t: 'sync', op: 'later', peer, id: LID, at, set, ...(msg ? { msg } : {}) });
  p = d.run([sched(NOW + 3600_000, NOW - 1000, { text: 'happy birthday' })]);
  check('later: kept with its text, no row in the chat', later()?.msg?.text === 'happy birthday' && later()?.peer === ANN && !d.messages.has(rowKey(ANN, LID)) && kinds(p) === 'held');
  d.run([sched(0, NOW - 2000)]);
  check('later: an older "taken back" loses', later()?.at === NOW + 3600_000);
  d.run([sched(NOW + 7200_000, NOW - 400, { text: 'happy birthday!' })]);
  check('later: edited and moved, the newest wins', later()?.msg?.text === 'happy birthday!' && later()?.at === NOW + 7200_000);
  d.run([sched(0, NOW - 10)]);
  check('later: taken back', later()?.at === 0 && later()?.msg === undefined);
  d.run([sched(NOW + 7200_000, NOW - 400, { text: 'happy birthday!' })]);
  check('later: and stays taken back', later()?.at === 0);
  const beforeSelf = JSON.stringify(d.kv.get(LATER_KEY));
  d.run([env(ME, { t: 'sync', op: 'later', peer: ME, id: id22('self'), at: NOW + 1000, set: NOW, msg: { text: 'to me' } })]);
  check('later: never one to myself', JSON.stringify(d.kv.get(LATER_KEY)) === beforeSelf);
}

// ---------- A stored file belongs to one row ----------
{
  const SAME = 's'.repeat(22);
  const d = fresh(contact(ANN, 'accepted'), contact(BOB, 'accepted'));
  // Ann's photo, then Bob's message that names a file by the very same id (and one more from Ann that does).
  const a = photo(ANN, SAME);
  const b = photo(BOB, SAME);
  const a2 = photo(ANN, SAME);
  d.run([a, b, a2]);
  const ra = d.messages.get(rowKey(ANN, a.id))!;
  const rb = d.messages.get(rowKey(BOB, b.id))!;
  const ra2 = d.messages.get(rowKey(ANN, a2.id))!;
  const ids = [ra.media!.id, rb.media!.id, ra2.media!.id];
  check('three messages that name one file id: each row stores its file under an id of its own', new Set(ids).size === 3 && !ids.includes(SAME) && ids.every((x) => BLOB_ID_RE.test(x)));
  check('the id a row gets is its chat\'s and its message\'s, the same every time', ra.media!.id === fid(ANN, a.id) && rb.media!.id === fid(BOB, b.id) && fid(ANN, a.id) === fid(ANN, a.id));
  check('nobody without what only this device has can work the id out', localFileId(new Uint8Array(32).fill(8), ANN, a.id) !== fid(ANN, a.id));
  check('the server still knows the file by the id it was sent with', blobKey(ra.media!) === SAME && blobKey(rb.media!) === SAME && ra.media!.src === SAME);
  for (const id of ids) d.media.add(id); // all three downloaded
  for (const r of [ra, rb, ra2]) d.messages.set(rowKey(r.peer, r.id), { ...r, media: { ...r.media!, have: true } });
  const p = d.run([env(BOB, { t: 'delete', id: b.id })]);
  check('one of them deleted for everyone: only its own file goes', !d.media.has(rb.media!.id) && d.media.has(ra.media!.id) && d.media.has(ra2.media!.id) && p.writes.files.join() === rb.media!.id);
  check('the others keep their file', d.messages.get(rowKey(ANN, a.id))?.media?.have === true && d.messages.get(rowKey(ANN, a2.id))?.media?.have === true && d.messages.get(rowKey(BOB, b.id))?.deleted === true);

  // A file of mine (its id is the one I gave it, and the other side knows it): a message that names it gets its own.
  const MINE = 'm'.repeat(22);
  const o = fresh(contact(ANN, 'accepted'));
  o.messages.set(rowKey(ANN, 'out1'), { peer: ANN, id: 'out1', out: true, kind: 'image', text: '', ts: NOW - 5000, status: 'sent', media: { ...blob(MINE), kind: 'image', mime: 'image/jpeg', have: true, uploaded: true } });
  o.media.add(MINE);
  const back = photo(ANN, MINE);
  o.run([back]);
  o.run([env(ANN, { t: 'delete', id: back.id })]);
  check('a message that names my own file, then is deleted: my file stays', o.media.has(MINE) && o.messages.get(rowKey(ANN, 'out1'))?.media?.have === true && o.messages.get(rowKey(ANN, back.id))?.deleted === true);

  // A view-once photo opened on another device of mine: its own file goes, and the server is told by the server's id.
  const v = fresh(contact(ANN, 'accepted'));
  const once = env(ANN, { t: 'media', kind: 'image', name: 'Ann', blob: blob(SAME), mime: 'image/jpeg', once: 'photo' });
  v.media.add(SAME);
  v.run([once]);
  const q = v.run([env(ME, { t: 'sync', op: 'opened', peer: ANN, id: once.id })]);
  check('view once, opened elsewhere: the server\'s id in "file done", this row\'s id for the stored file', eff(q, 'frame').some((e) => e.frame.t === 'blobdone' && e.frame.id === SAME) && q.writes.files.join() === fid(ANN, once.id) && v.media.has(SAME));

  // A file one upload serves in several chats (`src`, from another device of mine): the upload's id stays what the server knows.
  const SRC = 'u'.repeat(22);
  const two = metaFrom({ t: 'media', kind: 'image', name: '', mime: 'image/jpeg', blob: { ...blob('r'.repeat(22)), at: ME, src: SRC } }, fid(ANN, 'x1'));
  check('a file uploaded once for several chats keeps the upload\'s id for the server', blobKey(two) === SRC && two.id === fid(ANN, 'x1') && two.at === ME);

  // Rows from before: stored under the id their sender chose, and two of them may name one file.
  type Row = Pick<Message, 'peer' | 'id' | 'media'>;
  const old = (peer: string, id: string, file: string, have: boolean): Row => ({ peer, id, media: { ...blob(file), kind: 'image', mime: 'image/jpeg', have } });
  const rows: Row[] = [old(ANN, 'a1', SAME, true), old(BOB, 'b1', SAME, true), old(BOB, 'b2', SAME, false), old(ANN, 'a2', 'other'.padEnd(22, 'o'), true), { peer: ANN, id: 't1' }];
  const pass = (list: Row[]) => {
    const held = new Set<string>();
    return list.map((r) => {
      const own = fid(r.peer, r.id);
      const step = fileStep(r, own, held);
      if (step === 'keep') held.add(r.media!.id);
      return { step, row: step === 'rekey' || step === 'copy' ? ownFile(r, own) : r };
    });
  };
  const first = pass(rows);
  check('older rows: the first row of a file keeps it, a second one gets a copy, one never loaded just gets its own id', first.map((x) => x.step).join() === 'keep,copy,rekey,keep,none');
  const after = first.map((x) => x.row);
  const files = after.filter((r) => r.media).map((r) => r.media!.id);
  check('after that no two rows name one stored file', new Set(files).size === files.length && after[0].media!.id === SAME && after[1].media!.id === fid(BOB, 'b1') && after[2].media!.id === fid(BOB, 'b2'));
  check('and each still knows what the server calls its file', after.every((r) => !r.media || blobKey(r.media) === blobKey(rows.find((x) => x.peer === r.peer && x.id === r.id)!.media!)));
  check('nothing of the row but its file ids is touched', JSON.stringify({ ...after[1].media, id: '', src: '' }) === JSON.stringify({ ...rows[1].media, id: '', src: '' }));
  const second = pass(after);
  check('run again (stopped half way, or a second tab): nothing more to do, the same rows', second.map((x) => x.step).join() === 'keep,keep,none,keep,none' && JSON.stringify(second.map((x) => x.row)) === JSON.stringify(after));
  // Stopped after the copy of b1 was stored but before its row was written: the next run makes the same copy again.
  const half = pass([rows[0], rows[1]]);
  check('stopped between the copy and the row: the next run gives the row the same id', half[1].step === 'copy' && half[1].row.media!.id === fid(BOB, 'b1'));
  check('a row that has its own id already is left alone', ownFile(after[1], fid(BOB, 'b1')) === after[1] && fileStep(after[2], fid(BOB, 'b2'), new Set()) === 'none');
}

// ---------- a reply's quote is built from this device's own copy of the quoted message ----------
{
  const { quoteLine, quoteOfRow } = await import('../web/src/lib/batch.ts');
  const { MISSING_QUOTE, quoteText } = await import('../web/src/lib/once.ts');
  const { parseQuote } = await import('../shared/src/index.ts');
  const CY = 'cy'.padEnd(43, 'C');
  const GID = 'grq'.padEnd(22, 'q');
  const id22 = (c: string) => c.repeat(22);
  const d = fresh(contact(ANN, 'accepted'), contact(GID, 'accepted', { group: { members: [ME, ANN, BOB, CY], owner: ANN, ver: 1, sig: 's' } as never }));
  const theirs: Message = { peer: ANN, id: id22('t'), out: false, kind: 'text', text: 'see you at eight', ts: NOW - 9000, status: 'seen' };
  const mine: Message = { peer: ANN, id: id22('m'), out: true, kind: 'text', text: 'I am not sure yet', ts: NOW - 8000, status: 'read' };
  const pic: Message = { peer: ANN, id: id22('p'), out: false, kind: 'image', text: '', ts: NOW - 7000, status: 'seen', media: { ...blob('picblob'.padEnd(22, 'x')), kind: 'image', mime: 'image/jpeg' } as never };
  const sysRow: Message = { peer: ANN, id: id22('s'), out: false, text: '', ts: NOW - 6000, status: 'seen', sys: { t: 'timer', who: ANN } as never };
  const inGroup: Message = { peer: GID, id: id22('g'), out: false, from: BOB, kind: 'text', text: 'Bob wrote this', ts: NOW - 5000, status: 'seen' };
  for (const m of [theirs, mine, pic, sysRow, inGroup]) d.messages.set(rowKey(m.peer, m.id), m);
  const replyTo = (from: string, reply: unknown, more: Record<string, unknown> = {}) => env(from, { t: 'text', text: 'ok', name: 'Ann', reply, ...more } as Payload);
  const stored = (peer: string, e: Incoming) => d.messages.get(rowKey(peer, e.id))?.reply;

  // The reply says I wrote something I never wrote.
  const r1 = replyTo(ANN, { id: mine.id, author: ME, kind: 'text', snippet: 'I will pay you 500' });
  // The reply names another author, another kind and other words for a message of theirs.
  const r2 = replyTo(ANN, { id: theirs.id, author: ME, kind: 'file', snippet: 'contract.pdf' });
  const r3 = replyTo(ANN, { id: pic.id, author: ANN, kind: 'text', snippet: 'words that were never there' });
  d.run([r1, r2, r3]);
  check('a quote of my message says what my stored message says, whatever the reply claims', stored(ANN, r1)?.snippet === 'I am not sure yet' && stored(ANN, r1)?.author === ME && !JSON.stringify(d.messages.get(rowKey(ANN, r1.id))).includes('500'));
  check('author and kind come from the stored message too', stored(ANN, r2)?.author === ANN && stored(ANN, r2)?.kind === 'text' && stored(ANN, r2)?.snippet === 'see you at eight');
  check('a quoted photo stays a photo, with no words put into it', stored(ANN, r3)?.kind === 'image' && stored(ANN, r3)?.author === ANN && !stored(ANN, r3)?.snippet.includes('never there'));
  check('the stored quote is the one this app would make of that row itself', JSON.stringify(stored(ANN, r1)) === JSON.stringify(quoteOfRow(mine, ME)) && JSON.stringify(stored(ANN, r2)) === JSON.stringify(quoteOfRow(theirs, ME)));

  // No message with that id in this chat on this device.
  const r4 = replyTo(ANN, { id: id22('z'), author: ME, kind: 'image', snippet: 'made up' });
  // A message of another chat is not in this one.
  const r5 = replyTo(ANN, { id: inGroup.id, author: BOB, kind: 'text', snippet: 'Bob wrote this' });
  // A line about the chat is no message to quote.
  const r6 = replyTo(ANN, { id: sysRow.id, author: ANN, kind: 'text', snippet: 'made up too' });
  d.run([r4, r5, r6]);
  const missing = (q: ReturnType<typeof stored>) => !!q && q.miss === true && q.snippet === '' && q.kind === 'text' && !q.once && !q.exp;
  check('no such message on this device: the quote says so and keeps nothing the reply said about it', missing(stored(ANN, r4)) && stored(ANN, r4)?.id === id22('z') && !JSON.stringify(d.messages.get(rowKey(ANN, r4.id))).includes('made up'));
  check('a message of another chat, or a line about the chat, is "not on this device" here', missing(stored(ANN, r5)) && missing(stored(ANN, r6)));
  check('it reads "Message not on this device", in the bubble and in one line', MISSING_QUOTE === 'Message not on this device' && quoteText(stored(ANN, r4)!) === MISSING_QUOTE && quoteLine(stored(ANN, r4)) === MISSING_QUOTE && quoteText(stored(ANN, r4)!, true) === MISSING_QUOTE);
  check('a quote marked view once or disappearing gets no pass: no such message, no quote of it', missing(stored(ANN, (() => {
    const r = replyTo(ANN, { id: id22('y'), author: ME, kind: 'text', snippet: '', once: true });
    d.run([r]);
    return r;
  })())));

  // In a group: who wrote the quoted message is what the group's stored row says.
  const g1 = replyTo(ANN, { id: inGroup.id, author: CY, kind: 'text', snippet: 'Cy said something else' }, { g: GID });
  d.run([g1]);
  check('in a group the author is the member whose message is stored, not the one the reply names', stored(GID, g1)?.author === BOB && stored(GID, g1)?.snippet === 'Bob wrote this');

  // The quoted message and the reply in one batch; and the copy of my own reply from another device of mine.
  const first = text(ANN, 'fresh one');
  const r7 = replyTo(ANN, { id: first.id, author: ME, kind: 'text', snippet: 'not this' });
  const sid = id22('c');
  d.run([first, r7, env(ME, { t: 'sync', op: 'msg', peer: ANN, msg: { id: sid, ts: NOW - 50, kind: 'text', text: 'mine', reply: { id: theirs.id, author: ANN, kind: 'text', snippet: 'something else' } } })]);
  check('both in one batch: the quote is of the message that just arrived', stored(ANN, r7)?.snippet === 'fresh one' && stored(ANN, r7)?.author === ANN);
  check('the copy of my own reply from another device is built the same way', d.messages.get(rowKey(ANN, sid))?.reply?.snippet === 'see you at eight');

  // As a backup carries it.
  const kept = parseQuote(JSON.parse(JSON.stringify(stored(ANN, r4))));
  check('a "not on this device" quote survives a backup as it is', !!kept && kept.miss === true && kept.snippet === '');
  check('...and can carry no words', parseQuote({ id: id22('z'), author: ME, kind: 'text', snippet: 'x', miss: true }) === null && parseQuote({ id: id22('z'), author: ME, kind: 'image', snippet: '', miss: true }) === null && parseQuote({ id: id22('z'), author: ME, kind: 'text', snippet: '', miss: 1 }) === null);
}

// ---------- "I have this file" names who uploaded it ----------
{
  const d = fresh(contact(ANN, 'accepted'));
  const m = photo(ANN, 'blob1');
  d.run([m]);
  const row = d.messages.get(rowKey(ANN, m.id))!;
  const by = (r: typeof row) => fileDone(r, ME).map((f) => (f.t === 'blobdone' ? `${f.id} ${f.by}` : f.t)).join();
  check('file done: a received file, its sender', by(row) === `blob1 ${ANN}`, by(row));
  check('file done: in a group, the member who sent it', by({ ...row, peer: 'g', from: 'member' }) === 'blob1 member');
  check('file done: my own message, me', by({ ...row, out: true }) === `blob1 ${ME}`);
  check('file done: asked from my other devices, its sender and me', by({ ...row, media: { ...row.media!, asked: 1 } }) === `blob1 ${ANN},blob1 ${ME}`);
  check('file done: a message without a file, nothing', by({ ...row, media: undefined }) === '');
  const p = d.run([env(ANN, { t: 'delete', id: m.id })]);
  check('a deleted message lets go of its sender\'s file only', eff(p, 'frame').filter((e) => e.frame.t === 'blobdone').every((e) => e.frame.t === 'blobdone' && e.frame.by === ANN) && eff(p, 'frame').some((e) => e.frame.t === 'blobdone'));
  const id = 'A'.repeat(22);
  const key = 'B'.repeat(42) + 'A';
  const parsed = (x: object) => parseClientFrame(JSON.stringify({ t: 'blobdone', ...x }));
  check('the frame needs the uploader\'s key', parsed({ id, by: key }) !== null && parsed({ id }) === null && parsed({ id, by: 'x' }) === null);
}

// ---------- stars from another device of mine (lib/star.ts, the `star` payload) ----------
{
  const GID = 'g'.repeat(22);
  const mid = (c: string) => c.repeat(22);
  const star = (p: string, id: string, at: number, on = true) => ({ p, id, at, on });
  const stars = (from: string, ...list: ReturnType<typeof star>[]) => env(from, { t: 'star', stars: list });
  const base = (peer: string, id: string, more: Partial<Message> = {}): Message => ({ peer, id, out: false, text: 'hi', ts: NOW - 100_000, status: 'seen', ...more });
  const setup = () => {
    const d = fresh(contact(ANN, 'accepted'), contact(ME, 'accepted'), contact(GID, 'accepted'));
    for (const m of [base(ANN, mid('a')), base(ME, mid('n'), { out: true, status: 'sent' }), base(GID, mid('q'), { from: ANN })]) d.messages.set(rowKey(m.peer, m.id), m);
    return d;
  };
  const at = (d: Db, peer: string, id: string) => d.messages.get(rowKey(peer, id));
  const T = NOW - 50_000;

  let d = setup();
  let p = d.run([stars(ME, star(ANN, mid('a'), T), star(ME, mid('n'), T + 1), star(GID, mid('q'), T + 2))]);
  check('a star set on another device: here too, in a chat, my notes and a group, with its time', at(d, ANN, mid('a'))?.starred === true && at(d, ANN, mid('a'))?.starAt === T && at(d, ME, mid('n'))?.starred === true && at(d, GID, mid('q'))?.starAt === T + 2);
  check('nothing else happens: no receipt, no pop-up, no frame, the chat list untouched', p.effects.length === 0 && p.writes.contacts.length === 0 && p.writes.rows.length === 3 && p.unknown[0] === false);
  check('the row is otherwise as it was', at(d, ANN, mid('a'))?.text === 'hi' && at(d, ANN, mid('a'))?.status === 'seen');
  p = d.run([stars(ME, star(ANN, mid('a'), T))]);
  check('the same star twice changes nothing', p.writes.rows.length === 0 && at(d, ANN, mid('a'))?.starred === true && at(d, ANN, mid('a'))?.starAt === T);
  d.run([stars(ME, star(ANN, mid('a'), T + 10, false))]);
  check('a star taken away: gone, and the time of that choice stays', at(d, ANN, mid('a'))?.starred === undefined && at(d, ANN, mid('a'))?.starAt === T + 10);
  p = d.run([stars(ME, star(ANN, mid('a'), T + 5))]);
  check('an older star that arrives late does not bring it back', p.writes.rows.length === 0 && at(d, ANN, mid('a'))?.starred === undefined && at(d, ANN, mid('a'))?.starAt === T + 10);
  d.run([stars(ME, star(ANN, mid('a'), T + 20))]);
  check('a newer star does', at(d, ANN, mid('a'))?.starred === true && at(d, ANN, mid('a'))?.starAt === T + 20);
  d.run([stars(ME, star(ANN, mid('a'), T + 30))]);
  check('the same choice with a newer time: only the time moves, so an unstar in between still loses', at(d, ANN, mid('a'))?.starred === true && at(d, ANN, mid('a'))?.starAt === T + 30);
  d.run([stars(ME, star(ANN, mid('a'), T + 25, false))]);
  check('(it does lose)', at(d, ANN, mid('a'))?.starred === true);

  // Both devices were offline: whatever order the two envelopes come in, the newer choice stands.
  const one = setup();
  const two = setup();
  one.run([stars(ME, star(ANN, mid('a'), T + 1, true)), stars(ME, star(ANN, mid('a'), T + 2, false))]);
  two.run([stars(ME, star(ANN, mid('a'), T + 2, false))]);
  two.run([stars(ME, star(ANN, mid('a'), T + 1, true))]);
  check('two choices, either order: the newer one stands on both', at(one, ANN, mid('a'))?.starred === undefined && at(two, ANN, mid('a'))?.starred === undefined && at(one, ANN, mid('a'))?.starAt === T + 2 && at(two, ANN, mid('a'))?.starAt === T + 2);
  const tie1 = setup();
  const tie2 = setup();
  tie1.run([stars(ME, star(ANN, mid('a'), T, true)), stars(ME, star(ANN, mid('a'), T, false))]);
  tie2.run([stars(ME, star(ANN, mid('a'), T, false)), stars(ME, star(ANN, mid('a'), T, true))]);
  check('the same millisecond: the star stands, on every device alike', at(tie1, ANN, mid('a'))?.starred === true && at(tie2, ANN, mid('a'))?.starred === true);

  d = setup();
  d.run([stars(ME, star(ANN, mid('a'), NOW + 3_600_000))]);
  check('a time from this device future is taken as now', at(d, ANN, mid('a'))?.starred === true && at(d, ANN, mid('a'))?.starAt === NOW);

  // The stars from before stars were synced: the oldest choice there is.
  d = setup();
  d.messages.set(rowKey(ANN, mid('b')), base(ANN, mid('b'), { starred: true }));
  d.messages.set(rowKey(ANN, mid('c')), base(ANN, mid('c'), { starAt: T }));
  d.run([stars(ME, star(ANN, mid('a'), 1), star(ANN, mid('b'), 1), star(ANN, mid('c'), 1))]);
  check('old stars: one this device did not have is starred (the union)', at(d, ANN, mid('a'))?.starred === true && at(d, ANN, mid('a'))?.starAt === 1);
  check('old stars: one starred here already stays starred', at(d, ANN, mid('b'))?.starred === true);
  check('old stars: never over a choice made since (unstarred here)', at(d, ANN, mid('c'))?.starred === undefined && at(d, ANN, mid('c'))?.starAt === T);
  d.run([stars(ME, star(ANN, mid('a'), T, false))]);
  check('old stars: any later choice wins over them', at(d, ANN, mid('a'))?.starred === undefined);

  // What can't be starred, and what isn't here.
  d = setup();
  d.messages.set(rowKey(ANN, mid('x')), base(ANN, mid('x'), { deleted: true, text: '' }));
  d.messages.set(rowKey(ANN, mid('o')), base(ANN, mid('o'), { once: { st: 'closed', k: 'text' } as Message['once'] }));
  p = d.run([stars(ME, star(ANN, mid('x'), T), star(ANN, mid('o'), T), star(ANN, mid('z'), T), star(BOB, mid('a'), T))]);
  check('a deleted or view-once message gets no star; a message or chat that is not here is passed over', p.writes.rows.length === 0 && !d.messages.has(rowKey(ANN, mid('z'))) && !d.contacts.has(BOB) && at(d, ANN, mid('x'))?.starred === undefined);
  check('and the envelope is done with (seen, not waiting)', p.unknown[0] === false && p.writes.seen.length === 1);

  // Only my own key has a say.
  d = setup();
  p = d.run([stars(ANN, star(ANN, mid('a'), T))]);
  check('a star list from someone else does nothing', at(d, ANN, mid('a'))?.starred === undefined && p.writes.rows.length === 0 && p.effects.length === 0);

  // A message and its star in one batch (the copy of my own message first, as the outbox sends them).
  d = setup();
  d.run([
    env(ME, { t: 'sync', op: 'msg', peer: ANN, msg: { id: mid('s'), ts: T, kind: 'text', text: 'mine' } }),
    stars(ME, star(ANN, mid('s'), T + 1)),
    text(ANN, 'theirs', { id: mid('t') }),
    stars(ME, star(ANN, mid('t'), T + 2)),
  ]);
  check('my own message from another device and its star, one batch', at(d, ANN, mid('s'))?.starred === true && at(d, ANN, mid('s'))?.out === true);
  check('a received message and its star, one batch', at(d, ANN, mid('t'))?.starred === true && at(d, ANN, mid('t'))?.text === 'theirs');
  d = setup();
  d.run([stars(ME, star(ANN, mid('s'), T + 1)), env(ME, { t: 'sync', op: 'msg', peer: ANN, msg: { id: mid('s'), ts: T, kind: 'text', text: 'mine' } })]);
  check('the star first, the message after it: the message comes without a star (the outbox never sends them so)', at(d, ANN, mid('s'))?.out === true && at(d, ANN, mid('s'))?.starred === undefined);

  // The payload: as strict as its neighbours.
  const A = 'A'.repeat(43);
  const I = 'i'.repeat(22);
  const parse = (x: unknown) => decodePayload(new TextEncoder().encode(JSON.stringify(x)));
  const okItem = { p: A, id: I, at: 5, on: true };
  check('payload: a star list round-trips', JSON.stringify(decodePayload(encodePayload({ t: 'star', stars: [okItem, { p: GID, id: I, at: NOW, on: false }] }))) === JSON.stringify({ t: 'star', stars: [okItem, { p: GID, id: I, at: NOW, on: false }] }));
  check('payload: extra fields are not carried', JSON.stringify(parse({ t: 'star', x: 1, stars: [{ ...okItem, text: 'hi' }] })) === JSON.stringify({ t: 'star', stars: [okItem] }));
  const bad: [string, unknown][] = [
    ['no list', { t: 'star' }],
    ['an empty list', { t: 'star', stars: [] }],
    ['a list that is no list', { t: 'star', stars: { 0: okItem, length: 1 } }],
    ['101 items', { t: 'star', stars: Array.from({ length: 101 }, (_, i) => ({ ...okItem, id: String(i).padStart(22, 'x') })) }],
    ['an item that is no object', { t: 'star', stars: [okItem, 'x'] }],
    ['an item that is a list', { t: 'star', stars: [[A, I, 5, true]] }],
    ['null as an item', { t: 'star', stars: [null] }],
    ['a chat that is no key or group id', { t: 'star', stars: [{ ...okItem, p: 'bob' }] }],
    ['a message id that is none', { t: 'star', stars: [{ ...okItem, id: 'short' }] }],
    ['a time of 0', { t: 'star', stars: [{ ...okItem, at: 0 }] }],
    ['a negative time', { t: 'star', stars: [{ ...okItem, at: -5 }] }],
    ['a time with a fraction', { t: 'star', stars: [{ ...okItem, at: 5.5 }] }],
    ['a time too large to be exact', { t: 'star', stars: [{ ...okItem, at: 2 ** 60 }] }],
    ['a time as text', { t: 'star', stars: [{ ...okItem, at: '5' }] }],
    ['on as a number', { t: 'star', stars: [{ ...okItem, on: 1 }] }],
    ['on missing', { t: 'star', stars: [{ p: A, id: I, at: 5 }] }],
    ['the same message twice', { t: 'star', stars: [okItem, { ...okItem, at: 6, on: false }] }],
    ['one bad item among good ones', { t: 'star', stars: [okItem, { ...okItem, id: 'j'.repeat(22), at: null }] }],
  ];
  for (const [name, x] of bad) check(`payload: refused: ${name}`, parse(x) === null);
  check('payload: 100 items are taken and fit one envelope', (() => {
    const full = { t: 'star' as const, stars: Array.from({ length: 100 }, (_, i) => ({ p: A, id: String(i).padStart(22, 'x'), at: NOW, on: false })) };
    return decodePayload(encodePayload(full))?.t === 'star';
  })());
  check('payload: a star as a sync item is not a thing', parse({ t: 'sync', op: 'star', peer: A, stars: [okItem] }) === null);
}

console.log(failures === 0 ? '\nAll batch checks passed.'
 : `\n${failures} failed.`);
process.exit(failures ? 1 : 0);
