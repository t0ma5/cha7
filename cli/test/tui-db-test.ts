// Does the terminal client's storage (cli/src/tui/idb.ts, on SQLite) answer
// the app's database code exactly as a browser's IndexedDB does?
//
// The same scenario runs twice through the app's own web/src/lib/db.ts: once
// on fake-indexeddb (the reference), once on the SQLite store. Every result
// is noted, and the two lists must be the same, entry by entry. The scenario
// calls every function the app's modules import from db.ts (the test reads
// their import lists and fails when one is not covered).
//
// Run: node cli/test/tui-db-test.ts

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { IDBFactory, IDBKeyRange as RefKeyRange } from 'fake-indexeddb';
import { randomBytes } from '../../shared/src/index.ts';
import { batchNeeds, planBatch, type BatchCtx, type BatchNeeds, type BatchState, type BatchWrites } from '../../web/src/lib/batch.ts';
import type { Incoming } from '../../web/src/lib/inbox.ts';
import type { Contact, Message } from '../../web/src/lib/db.ts';
import { sealMessage } from '../../web/src/lib/lockcrypto.ts';
import { KeyRange, SqliteIdb } from '../src/tui/idb.ts';

type Db = typeof import('../../web/src/lib/db.ts');
const here = path.dirname(fileURLToPath(import.meta.url));
const LIB = path.join(here, '..', '..', 'web', 'src', 'lib');
/** A fresh copy of db.ts (its own connection, its own lock state). */
const loadDb = (tag: string): Promise<Db> => import(new URL(`../../web/src/lib/db.ts?${tag}`, import.meta.url).href) as Promise<Db>;

let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  (${detail})`}`);
  if (!ok) failures++;
};

const g = globalThis as Record<string, unknown>;
g.caches = undefined; // db.ts `wipeLocal` asks for the browser's caches, if there are any
function use(factory: unknown, range: unknown): void {
  g.indexedDB = factory;
  g.IDBKeyRange = range;
}

// ---------- What is noted: results in a form that can be compared ----------

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
async function plain(v: unknown): Promise<unknown> {
  if (v === undefined) return { $: 'undefined' };
  if (v instanceof Blob) return { $: 'blob', type: v.type, bytes: hex(new Uint8Array(await v.arrayBuffer())) };
  if (v instanceof Uint8Array) return { $: 'bytes', hex: hex(v) };
  if (v instanceof Map) return { $: 'map', entries: await plain([...v.entries()]) };
  if (v instanceof Set) return { $: 'set', values: await plain([...v.values()]) };
  // The app's own errors word for word; a storage error by its name (every engine words those its own way).
  if (v instanceof Error) return { $: 'error', name: v.name, ...(v.name === 'Error' ? { message: v.message } : {}) };
  if (Array.isArray(v)) return Promise.all(v.map(plain));
  if (v !== null && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v)) out[k] = await plain((v as Record<string, unknown>)[k]);
    return out;
  }
  return typeof v === 'number' && !Number.isFinite(v) ? { $: 'number', v: String(v) } : v;
}

// ---------- The scenario ----------

const ME = 'me'.padEnd(43, 'M');
const ANN = 'ann'.padEnd(43, 'A');
const BOB = 'bob'.padEnd(43, 'b');
// Keys that sort differently by UTF-16 code unit than by code point or by bytes.
const ODD = ['zed', 'Zed', '_x', '-x', 'é', '\uffff', '\ud83d\ude00', 'a', 'a\u0000', 'aa', ''];
const T0 = 1_800_000_000_000;

const contact = (pub: string, more: Partial<Contact> = {}): Contact => ({ pub, name: `name of ${pub.slice(0, 3)}`, alias: '', status: 'accepted', added: 1, lastTs: 0, lastText: '', lastOut: false, unread: 0, ...more });
const msg = (peer: string, id: string, ts: number, more: Partial<Message> = {}): Message => ({ peer, id, out: false, text: `text of ${id}`, ts, status: 'received', ...more });
const file = (id: string, more: Partial<NonNullable<Message['media']>> = {}): NonNullable<Message['media']> => ({ id, key: 'k'.repeat(43), nb: 'n'.repeat(22), n: 1, size: 100 + id.length, kind: 'image', mime: 'image/jpeg', have: true, ...more });
const noWrites = (): BatchWrites => ({ files: [], cleared: [], dropped: [], rows: [], seen: [], gone: [], contacts: [], kv: [] });
const needs = (more: Partial<BatchNeeds> = {}): BatchNeeds => ({ stores: ['contacts', 'messages', 'seen', 'media', 'kv'], write: true, seen: [], rows: [], last: [], unread: [], files: [], kv: [], ...more });
const stateOf = (s: BatchState) => ({ contacts: [...s.contacts.values()], messages: [...s.messages.values()], seen: [...s.seen], files: [...s.files.entries()], kv: [...s.kv.entries()] });

/** The db.ts functions this scenario calls (filled in by `call`). */
const covered = new Set<string>();

async function scenario(db: Db, note: (name: string, value: unknown) => Promise<void>, sure: (name: string, ok: boolean, detail?: string) => void): Promise<void> {
  /** Calls db.ts by name, so the coverage list is what was really called. */
  const call = new Proxy(db, {
    get(target, name: string) {
      covered.add(name);
      return (target as Record<string, unknown>)[name];
    },
  });
  const tried = async (name: string, run: () => Promise<unknown>) => note(name, await run().catch((e: unknown) => (e instanceof Error ? e : new Error(String(e)))));
  /** Many rows in one transaction, as a received batch writes them. */
  const bulk = (rows: Message[]) => call.batchTx(needs(), () => ({ writes: { ...noWrites(), rows } }));
  const dump = async (name: string) => {
    await note(`${name}: contacts`, await call.listContacts());
    await note(`${name}: messages`, await call.listAllMessages());
  };

  // ----- kv -----
  const values: [string, unknown][] = [
    ['text', 'hello'], ['number', 42], ['zero', 0], ['false', false], ['null', null], ['list', [1, 'two', [3]]],
    ['bytes', new Uint8Array([0, 1, 2, 255])], ['nested', { seed: new Uint8Array(32).fill(9), n: { deep: [true, null] }, gone: undefined }],
    ['', 'the empty key'], ['é', 'accent'], [`rk:${ANN}`, { e: 5, x: 'x' }],
  ];
  for (const [k, v] of values) await call.kvSet(k, v);
  for (const [k] of values) await note(`kvGet ${k}`, await call.kvGet(k));
  await note('kvGet of a key never set', await call.kvGet('never'));
  await call.kvSet('text', 'again');
  await note('kvSet writes over', await call.kvGet('text'));
  await call.kvDel('number');
  await call.kvDel('never');
  await note('kvDel', [await call.kvGet('number'), await call.kvGet('zero')]);
  await note('kvUpdate of a new key', await call.kvUpdate<number>('count', (v) => (v ?? 0) + 1));
  await note('kvUpdate of an existing key', await call.kvUpdate<number>('count', (v) => (v ?? 0) + 1, true));
  await tried('kvUpdate whose change throws', () => call.kvUpdate<number>('count', () => { throw new Error('no'); }));
  await note('... leaves the value', await call.kvGet('count'));
  // The caller's object is stored as it was at the call.
  const live = { a: 1 };
  const put = call.kvSet('live', live);
  live.a = 2;
  await put;
  await note('a value changed right after the call is stored as it was', await call.kvGet('live'));
  // Many calls at once: each is its own transaction, in the order they were made.
  await Promise.all(Array.from({ length: 20 }, () => call.kvUpdate<number>('race', (v) => (v ?? 0) + 1)));
  await note('twenty updates at once', await call.kvGet('race'));

  // ----- contacts -----
  for (const pub of [BOB, ME, ANN, ...ODD.map((o) => `odd:${o}`)]) await call.putContact(contact(pub, pub === ANN ? { unread: 3, av: { at: 5, img: 'x'.repeat(2000) } } : {}));
  await note('listContacts (in key order)', await call.listContacts());
  await note('getContact', [await call.getContact(ANN), await call.getContact('nobody')]);
  await call.putContact(contact(BOB, { name: 'Robert' }));
  await call.deleteContact(`odd:${ODD[0]}`);
  await call.deleteContact('nobody');
  await note('putContact over, deleteContact', await call.listContacts());

  // ----- messages: a few, with rows of the same millisecond -----
  for (const [i, id] of ODD.entries()) await call.putMessage(msg(ANN, `tie-${id}`, T0, { text: `tie ${i}` }));
  await call.putMessage(msg(ANN, 'first', T0 - 500, { out: true, status: 'sent', text: 'my *first* https://example.com/a' }));
  await call.putMessage(msg(ANN, 'star', T0 + 10, { starred: true, text: 'a #plans note' }));
  await call.putMessage(msg(ANN, 'trash', T0 + 20, { trash: true, text: 'thrown #plans' } as Partial<Message>));
  await call.putMessage(msg(ANN, 'once', T0 + 30, { once: { k: 'text', st: 'closed' } }));
  await call.putMessage(msg(ANN, 'gone', T0 + 40, { deleted: true, text: '' }));
  await call.putMessage(msg(ANN, 'imp', T0 + 50, { imported: 'whatsapp' }));
  await call.putMessage(msg(ANN, 'pic', T0 + 60, { kind: 'image', media: file('f-pic'), text: 'look' }));
  await call.putMessage(msg(ANN, 'doc', T0 + 70, { kind: 'file', media: file('f-doc', { kind: 'file', mime: 'application/octet-stream', fname: 'Report.PDF', have: false, src: 'server-id' } as Partial<NonNullable<Message['media']>>), text: '' }));
  await call.putMessage(msg(ANN, 'mine-pic', T0 + 80, { out: true, status: 'delivered', kind: 'image', media: file('f-mine', { uploaded: true }) }));
  await call.putMessage(msg(ANN, 'exp', T0 + 90, { exp: T0 + 1000, ttl: 60, kind: 'image', media: file('f-exp') }));
  await call.putMessage(msg(BOB, 'exp2', T0 + 91, { exp: T0 + 2000, ttl: 60, status: 'seen' }));
  await call.putMessage(msg(BOB, 'exp3', T0 + 92, { exp: T0 + 9_000_000, ttl: 60 }));
  await call.putMessage(msg(BOB, 'b1', T0, { from: ANN }));
  await call.putMessage(msg(BOB, 'b2', T0, { text: 'Card', card: { pub: ANN, name: 'Annabel' } } as Partial<Message>));
  for (const f of ['f-pic', 'f-mine', 'f-exp']) await call.putMedia(f, new Blob([new Uint8Array([1, 2, 3, f.length])], { type: 'image/jpeg' }));
  await call.putMedia('f-empty', new Blob([]));

  await note('listMessages (all)', await call.listMessages(ANN));
  await note('listMessages (the newest 5)', await call.listMessages(ANN, 5));
  await note('listMessages of a chat with nothing', await call.listMessages('nobody'));
  await note('getMessage', [await call.getMessage(ANN, 'pic'), await call.getMessage(ANN, 'none'), await call.getMessage(BOB, 'pic')]);
  for (const id of ODD) {
    await note(`listMessagesBefore tie-${id}`, (await call.listMessagesBefore(ANN, { ts: T0, id: `tie-${id}` }, 4)).map((m) => m.id));
    await note(`listMessagesAfter tie-${id}`, (await call.listMessagesAfter(ANN, { ts: T0, id: `tie-${id}` }, 4)).map((m) => m.id));
  }
  await note('listMessagesBefore, the default page', await call.listMessagesBefore(ANN, { ts: T0 + 60, id: 'pic' }));
  await note('listMessagesAround', await call.listMessagesAround(ANN, 'tie-a', 3, 3));
  await note('listMessagesAround at an end', await call.listMessagesAround(ANN, 'first', 2, 2));
  await note('listMessagesAround of no row', await call.listMessagesAround(ANN, 'none', 2, 2));
  await note('firstMessageFrom', [await call.firstMessageFrom(ANN, T0), await call.firstMessageFrom(ANN, T0 + 1), await call.firstMessageFrom(ANN, T0 + 99_999)]);
  await note('importedOf', await call.importedOf(ANN));
  await note('listMediaRefs', await call.listMediaRefs(ANN));
  await note('listStarred', await call.listStarred(ANN));
  await note('listStarredAll, anyStarred', [await call.listStarredAll(), await call.anyStarred(), await call.anyStarred((p) => p === BOB)]);
  await note('listMedia', await call.listMedia(ANN));
  await note('listMedia (2)', await call.listMedia(ANN, 2));
  await note('listWithLinks', await call.listWithLinks(ANN));
  await note('listOnceClosed', await call.listOnceClosed());
  await note('searchMessages', [await call.searchMessages(ANN, 'TIE'), await call.searchMessages(ANN, 'first'), await call.searchMessages(ANN, '#plans'), await call.searchMessages(ANN, '#plans', 5000, true), await call.searchMessages(ANN, 'report.pdf'), await call.searchMessages(ANN, ' ')]);
  await note('searchMessages (the newest 3)', await call.searchMessages(ANN, 'tie', 3));
  await note('searchHit', [call.searchHit(msg(ANN, 'x', 1, { text: 'Some **Big** deal' }), 'big deal'), call.searchHit(msg(ANN, 'x', 1, { deleted: true }), 'text')]);
  const scanned: string[] = [];
  await call.scanMessages(ANN, (m) => void scanned.push(m.id));
  await note('scanMessages', scanned);
  await note('mediaStats', await call.mediaStats(ANN));
  await note('mediaUsage', await call.mediaUsage());
  await note('getMedia', [await call.getMedia('f-pic'), await call.getMedia('f-empty'), await call.getMedia('none')]);

  // ----- one row changed in place -----
  await note('updateMessage', await call.updateMessage(ANN, 'pic', (m) => (m ? { ...m, text: 'changed', starred: true } : undefined)));
  await note('updateMessage that leaves the row', await call.updateMessage(ANN, 'pic', () => undefined));
  await note('updateMessage of no row', await call.updateMessage(ANN, 'none', (m) => m));
  await note('updateMessage that makes a row', await call.updateMessage(ANN, 'made', (m) => m ?? msg(ANN, 'made', T0 + 5)));
  await tried('updateMessage whose change throws', () => call.updateMessage(ANN, 'pic', () => { throw new Error('no'); }));
  await note('... leaves the row', await call.getMessage(ANN, 'pic'));
  await call.deleteMessage(ANN, 'made');
  await call.deleteMessage(ANN, 'none');
  await note('deleteMessage', await call.getMessage(ANN, 'made'));

  // ----- marking read -----
  await note('markAllSeen', await call.markAllSeen(BOB));
  await note('markAllSeen again', await call.markAllSeen(BOB));
  await note('... the rows', await call.listMessages(BOB));

  // ----- a batch: what it reads -----
  await call.markSeen(ANN, 'seen-1');
  await call.markSeen(ME, 'seen-2');
  const read = needs({ write: false, seen: [[ANN, 'seen-1'], [ANN, 'seen-2'], [ME, 'seen-2']], rows: [[ANN, 'pic'], [ANN, 'none'], [BOB, 'b1']], last: [ANN, BOB, 'nobody'], unread: [ANN], files: [ANN, BOB], kv: ['text', 'never', 'bytes'] });
  let seenState: unknown;
  await call.batchTx(read, (s) => {
    seenState = stateOf(s);
    return { writes: noWrites() };
  });
  await note('batchTx reads what the needs name', seenState);

  // ----- a batch: what it writes, all of it or none -----
  const w: BatchWrites = {
    files: ['f-exp'], cleared: [BOB], dropped: [[ANN, 'imp'], [ANN, 'none']],
    rows: [msg(BOB, 'after-clear', T0 + 200), msg(ANN, 'pic', T0 + 60, { text: 'by a batch', kind: 'image', media: file('f-pic') })],
    seen: [{ peer: ANN, id: 'by-batch', at: 5 }], gone: [`odd:${ODD[1]}`], contacts: [contact(BOB, { unread: 9 })], kv: [['text', 'by a batch'], ['bytes', new Uint8Array([7])]],
  };
  await call.batchTx(needs(), () => ({ writes: w }));
  await dump('after a batch');
  await note('... its kv and file', [await call.kvGet('text'), await call.kvGet('bytes'), await call.getMedia('f-exp')]);
  await tried('a batch whose plan throws', () => call.batchTx(needs({ rows: [[ANN, 'pic']] }), () => { throw new Error('the plan failed'); }));
  await tried('a batch that writes a row without a key', () => call.batchTx(needs(), () => ({ writes: { ...noWrites(), rows: [msg(ANN, 'ok-row', T0 + 300), { ...msg(ANN, 'x', 1), id: undefined as unknown as string }] } })));
  await note('... nothing of it is kept', [await call.getMessage(ANN, 'ok-row'), (await call.listAllMessages()).length]);

  // ----- a real batch, planned by the app (a text, then its edit) -----
  const ctx: BatchCtx = { me: ME, now: T0 + 400, active: null, hidden: true, autoOk: () => true, fileId: (peer, id) => `own-${peer.slice(0, 3)}-${id}`, invitesKey: 'myInvites', groupSigOk: () => false };
  const items: Incoming[] = [
    { id: 'in-1', from: ANN, ts: T0 + 390, at: T0 + 395, payload: { t: 'text', text: 'planned', name: 'Ann' } },
    { id: 'in-2', from: ANN, ts: T0 + 391, at: T0 + 396, payload: { t: 'text', text: 'second', name: 'Ann' } },
    { id: 'in-1', from: ANN, ts: T0 + 390, at: T0 + 395, payload: { t: 'text', text: 'planned', name: 'Ann' } },
    { id: 'in-3', from: 'stranger'.padEnd(43, 's'), ts: T0 + 392, at: T0 + 397, payload: { t: 'text', text: 'hi', name: 'Stranger' } },
  ];
  const plan = await call.batchTx(batchNeeds(items, ctx), (s) => planBatch(s, items, ctx));
  await note('planBatch through batchTx: the plan', { writes: plan.writes, effects: plan.effects, unknown: plan.unknown });
  const again = await call.batchTx(batchNeeds(items, ctx), (s) => planBatch(s, items, ctx));
  await note('the same batch again writes no second copy', { rows: again.writes.rows.length, seen: again.writes.seen.length });
  await dump('after planBatch');

  // ----- files -----
  await note('cleanMedia', await call.cleanMedia(ANN, ['image']));
  await note('... rows and files', [await call.listMedia(ANN), await call.getMedia('f-pic'), await call.getMedia('f-mine')]);
  for (let i = 0; i < 7; i++) {
    await call.putMessage(msg(BOB, `old-${i}`, T0 - 10_000 + i, { kind: 'image', media: file(`f-old-${i}`), starred: i === 3 }));
    await call.putMedia(`f-old-${i}`, new Blob([`old ${i}`], { type: 'text/plain' }));
  }
  const first = await call.cleanOldMedia(T0, -Infinity, 3);
  await note('cleanOldMedia, a first page', first);
  await note('cleanOldMedia, the rest', await call.cleanOldMedia(T0, first.next, 100));
  await note('cleanOldMedia, nothing to do', [await call.cleanOldMedia(T0, T0), await call.cleanOldMedia(T0 - 10_000)]);
  await note('... rows and files', [await call.listMessages(BOB), await call.getMedia('f-old-3'), await call.getMedia('f-old-0'), await call.mediaUsage()]);
  await call.deleteMedia('f-old-3');
  await note('deleteMedia', await call.getMedia('f-old-3'));

  // ----- disappearing messages -----
  await call.putMessage(msg(ANN, 'exp-a', T0 + 500, { exp: T0 + 1000, kind: 'image', media: file('f-exp-a', { have: false }) }));
  await call.putMessage(msg(ANN, 'exp-b', T0 + 501, { exp: T0 + 1000, out: true, status: 'sent' }));
  await note('takeExpired, one at a time', [await call.takeExpired(T0 + 1000, 1), await call.takeExpired(T0 + 1000, 1)]);
  await note('takeExpired, the rest', await call.takeExpired(T0 + 5000));
  await note('takeExpired, nothing due', await call.takeExpired(T0 + 5000));
  await note('... what is left', (await call.listAllMessages()).filter((m) => m.exp !== undefined));

  // ----- every row walked in key order, in pages (rows of several chats, files to make each row's own) -----
  const many: Message[] = [];
  for (let i = 0; i < 2300; i++) {
    const peer = [ANN, BOB, ME][i % 3];
    const id = `m${(i * 7919) % 2300}${ODD[i % ODD.length]}`;
    // Seven rows share each millisecond, over all three chats.
    many.push(msg(peer, id, T0 + 10_000 + Math.floor(i / 7), {
      text: i % 50 === 0 ? `needle ${i} #plans` : `hay ${i}`,
      ...(i % 400 === 0 ? { kind: 'image' as const, media: file(i % 800 === 0 ? 'shared-file' : `sender-${i}`, { have: i % 800 === 0 }) } : {}),
    }));
  }
  await bulk(many);
  await call.putMedia('shared-file', new Blob(['shared'], { type: 'image/png' }));
  const hits: string[] = [];
  await note('searchAll (over more than one page)', await call.searchAll('needle', (m) => void hits.push(`${m.peer.slice(0, 3)} ${m.id} ${m.ts}`)));
  await note('... its hits, newest first', hits);
  const some: string[] = [];
  await note('searchAll that is stopped', await call.searchAll('hay', (m) => (some.push(m.id), some.length < 5)));
  await note('searchAll within one chat, with a limit', await call.searchAll('needle', () => {}, 4, (peer) => peer === BOB));
  await note('searchTag', (await call.searchTag('plans', 10)).map((m) => m.id));
  await call.ownFiles((peer, id) => `own-${peer.slice(0, 3)}-${id}`);
  await note('ownFiles: every row has its own file id', (await call.listAllMessages()).filter((m) => m.media).map((m) => [m.id, m.media!.id, m.media!.src, m.media!.have]));
  await note('... the shared file has a copy per row', [await call.getMedia('shared-file'), await call.getMedia(`own-ann-${many[0].id}`), await call.getMedia(`own-${many[800].peer.slice(0, 3)}-${many[800].id}`)]);
  await call.indexRows();
  await note('indexRows, mediaUsage', await call.mediaUsage());
  await note('listMessages of a long chat (the newest 500)', (await call.listMessages(ANN)).map((m) => m.id));
  await note('a page back from the middle of a millisecond', (await call.listMessagesBefore(ANN, { ts: many[1200].ts, id: many[1200].id }, 100)).map((m) => m.id));
  await note('markAllSeen of a long chat', (await call.markAllSeen(ME)).length);

  // ----- seen ids -----
  await call.pruneSeen(Date.now() - 1_000_000, 1000);
  let kept: unknown;
  await call.batchTx(needs({ write: false, seen: [[ANN, 'seen-1'], [ANN, 'by-batch'], [ANN, 'in-1']] }), (s) => {
    kept = [...s.seen];
    return { writes: noWrites() };
  });
  await note('pruneSeen keeps the young ones', kept);
  await call.pruneSeen(Date.now() + 1_000_000, 1000);
  await call.batchTx(needs({ write: false, seen: [[ANN, 'seen-1'], [ANN, 'by-batch'], [ANN, 'in-1']] }), (s) => {
    kept = [...s.seen];
    return { writes: noWrites() };
  });
  await note('pruneSeen drops the old ones', kept);

  // ----- the app lock's own sealing, over everything stored (walks every store in pages) -----
  const dk = new Uint8Array(32).fill(3);
  call.setDbKey(dk);
  let progress = 0;
  await call.recryptAll('sealed', (p) => (progress = p));
  await note('recryptAll sealed: progress reached', progress);
  await dump('sealed by the app lock, read back');
  await note('... kv and files', [await call.kvGet('nested'), await call.kvGet('text'), await call.getMedia('shared-file')]);
  await call.putMessage(msg(ANN, 'while-sealed', T0 + 99_000, { exp: T0 + 99_999 }));
  await note('a page of a sealed chat', (await call.listMessagesBefore(ANN, { ts: many[1200].ts, id: many[1200].id }, 20)).map((m) => m.id));
  call.setDbKey(dk, false);
  await call.recryptAll('plain');
  call.setDbKey(null);
  await dump('opened again');

  // ----- starred messages: the `byStar` index (the chat list's "Starred" tab) -----
  {
    const ids = async (limit?: number, inChat?: (p: string) => boolean) => (await call.listStarredAll(limit, inChat)).map((m) => `${m.peer.slice(0, 3)} ${m.id}`);
    const S0 = T0 + 500_000;
    // What stands before this part: starred rows of the scenario so far.
    for (const m of await call.listStarredAll(5000)) await call.updateMessage(m.peer, m.id, (cur) => (cur ? { ...cur, starred: false } : undefined));
    sure('unstarred: the index is empty', (await ids()).length === 0 && !(await call.anyStarred()));
    // Set: rows written starred, in three chats, some of the same millisecond.
    await call.putMessage(msg(ANN, 's-old', S0, { starred: true }));
    await call.putMessage(msg(BOB, 's-tie-b', S0 + 10, { starred: true, out: true, status: 'sent' }));
    await call.putMessage(msg(ANN, 's-tie-a', S0 + 10, { starred: true }));
    await call.putMessage(msg(ME, 's-note', S0 + 20, { starred: true, out: true, status: 'sent', text: 'a note #plans' }));
    await call.putMessage(msg(ANN, 's-pic', S0 + 30, { starred: true, text: '', kind: 'image', media: file('f-s-pic') }));
    await call.putMessage(msg(ANN, 's-plain', S0 + 40));
    await note('starred: newest first, over all chats', await call.listStarredAll());
    // (Two of one millisecond: newest first runs the index backwards, so the larger key, Bob's, comes first.)
    sure('starred: newest first, over all chats', (await ids()).join() === 'ann s-pic,meM s-note,bob s-tie-b,ann s-tie-a,ann s-old', (await ids()).join());
    sure('starred: the limit keeps the newest', (await ids(2)).join() === 'ann s-pic,meM s-note', (await ids(2)).join());
    sure('starred: none asked for, none read', (await ids(0)).length === 0);
    sure('starred: of chosen chats only', (await ids(500, (p) => p !== ANN)).every((x) => !x.startsWith('ann')) && (await ids(500, (p) => p !== ANN)).length === 2);
    sure('starred: of one chat (listStarred)', (await call.listStarred(ANN)).map((m) => m.id).join() === 's-pic,s-tie-a,s-old' && (await call.listStarred(ANN, 1)).map((m) => m.id).join() === 's-pic');
    sure('starred: is there any', (await call.anyStarred()) && (await call.anyStarred((p) => p === BOB)) && !(await call.anyStarred((p) => p === 'nobody')));
    const row = await call.getMessage(ANN, 's-pic');
    sure('starred: the row carries both index keys', row?.star === S0 + 30 && row?.mts === S0 + 30 && (await call.getMessage(ANN, 's-plain'))?.star === undefined);
    // Set and unset on a row that is there.
    await call.updateMessage(ANN, 's-plain', (m) => (m ? { ...m, starred: true } : undefined));
    sure('starred: set on a stored row', (await ids())[0] === 'ann s-plain');
    await call.updateMessage(ANN, 's-plain', (m) => {
      if (!m) return undefined;
      const { starred: _s, ...rest } = m;
      return rest;
    });
    sure('starred: unset', !(await ids()).includes('ann s-plain') && (await call.getMessage(ANN, 's-plain'))?.star === undefined);
    // An edit keeps it; a row that can no longer be starred leaves the list, though its flag is still set.
    await call.updateMessage(ANN, 's-old', (m) => (m ? { ...m, text: 'edited', edited: S0 + 99 } : undefined));
    sure('starred: an edit keeps it, with the new text', (await call.listStarredAll()).find((m) => m.id === 's-old')?.text === 'edited');
    await bulk([msg(ANN, 's-tie-a', S0 + 10, { starred: true, deleted: true, text: '' })]);
    sure('starred: deleted for everyone, it is out', !(await ids()).includes('ann s-tie-a') && (await call.getMessage(ANN, 's-tie-a'))?.starred === true);
    for (const [id, more] of [['s-once', { once: { k: 'text', st: 'closed' } }], ['s-sys', { sys: { t: 'timer' } }], ['s-trash', { trash: true }], ['s-rmd', { rmd: { peer: ANN, id: 's-old' } }]] as [string, Partial<Message>][]) {
      await call.putMessage(msg(ME, id, S0 + 50, { starred: true, ...more }));
    }
    sure('starred: never a view-once message, a line of the chat, a note in the trash, a reminder', (await ids()).every((x) => !/s-once|s-sys|s-trash|s-rmd/.test(x)));
    // A note taken back from the trash is in it again.
    await call.updateMessage(ME, 's-trash', (m) => {
      if (!m) return undefined;
      const { trash: _t, ...rest } = m;
      return rest;
    });
    sure('starred: a note taken back from the trash is listed again', (await ids()).includes('meM s-trash'));
    // Deleted here, disappeared, the chat removed.
    await call.deleteMessage(ANN, 's-pic');
    sure('starred: a deleted row is out', !(await ids()).includes('ann s-pic'));
    await call.putMessage(msg(BOB, 's-exp', S0 + 60, { starred: true, exp: S0 + 70, ttl: 60 }));
    sure('starred: a disappearing message is listed while it is there', (await ids())[0] === 'bob s-exp');
    await call.takeExpired(S0 + 70);
    sure('starred: and gone with it', !(await ids()).includes('bob s-exp'));
    // The old-media clean-up leaves a starred row its file; "Clean up" of the chat removes it, and the row stays starred.
    await call.putMessage(msg(BOB, 's-file', S0 - 100, { starred: true, kind: 'image', media: file('f-s-file') }));
    await call.putMedia('f-s-file', new Blob(['x'], { type: 'image/jpeg' }));
    await call.cleanMedia(BOB, ['image']);
    sure('starred: a row whose file was cleaned up is still starred', (await ids()).includes('bob s-file') && (await call.getMessage(BOB, 's-file'))?.mts === undefined);
    // Told about changes: once for many writes, and no more after the watcher left.
    let heard = 0;
    const off = call.onMessagesChanged(() => heard++);
    await bulk([msg(ANN, 's-w1', S0 + 80), msg(ANN, 's-w2', S0 + 81)]);
    await call.deleteMessage(ANN, 's-w1');
    await new Promise((r) => setTimeout(r, 400));
    const first = heard;
    off();
    await call.deleteMessage(ANN, 's-w2');
    await new Promise((r) => setTimeout(r, 250));
    sure('changes are told, a burst as one, and not after leaving', first >= 1 && first <= 2 && heard === first, `${first} / ${heard}`);
    // Sealed by the app lock: the same list, and `star` is the one new readable field.
    call.setDbKey(dk);
    await call.recryptAll('sealed');
    await call.putMessage(msg(ANN, 's-sealed', S0 + 90, { starred: true, text: 'sealed and starred' }));
    await note('starred: read back sealed', await call.listStarredAll());
    sure('starred: sealed rows are listed', (await ids())[0] === 'ann s-sealed' && (await call.listStarredAll())[0].text === 'sealed and starred');
    call.setDbKey(dk, false);
    await call.recryptAll('plain');
    call.setDbKey(null);
    await note('starred: read back plain', await call.listStarredAll());
    await call.deleteMessages(BOB);
    sure('starred: a removed chat takes its stars along', (await ids()).every((x) => !x.startsWith('bob')) && (await ids()).length > 0);
    await call.batchTx(needs(), () => ({ writes: { ...noWrites(), cleared: [ME], dropped: [[ANN, 's-old']] } }));
    sure('starred: also when a batch clears the chat or drops the row', (await ids()).join() === 'ann s-sealed', (await ids()).join());
  }

  // ----- one chat cleared, then everything -----
  await call.deleteMessages(ANN);
  await call.deleteMessages('nobody');
  await note('deleteMessages', [(await call.listMessages(ANN)).length, (await call.listMessages(BOB)).length, (await call.listAllMessages()).length]);
  await call.wipeLocal();
  await note('wipeLocal: nothing is left', [await call.listContacts(), await call.listAllMessages(), await call.kvGet('text'), await call.getMedia('shared-file')]);
  await call.kvSet('after', 'wipe');
  await call.putContact(contact(ANN));
  await call.putMessage(msg(ANN, 'kept', T0, { kind: 'image', media: file('kept-file') }));
  await call.putMedia('kept-file', new Blob(['kept'], { type: 'text/plain' }));
  await dump('written after the wipe');
}

/** The scenario, run on one storage: every note, in order. */
async function run(tag: string): Promise<{ notes: [string, string][]; db: Db }> {
  const db = await loadDb(tag);
  const notes: [string, string][] = [];
  await scenario(db, async (name, value) => void notes.push([name, JSON.stringify(await plain(value))]), (name, ok, detail) => check(`${tag}: ${name}`, ok, detail));
  return { notes, db };
}

// ---------- A database of the version before (8, no `byStar` index) that is opened by this one ----------

/** What of a storage's factory the upgrade test uses (both have it). */
interface RawFactory {
  open(name: string, version: number): {
    result: {
      createObjectStore(name: string, options?: { keyPath: string | string[] }): { createIndex(name: string, path: string | string[]): unknown };
      transaction(store: string, mode: 'readwrite'): { objectStore(name: string): { put(row: unknown): unknown }; oncomplete: (() => void) | null; onerror: (() => void) | null; error: unknown };
      close(): void;
    };
    onupgradeneeded: (() => void) | null;
    onsuccess: (() => void) | null;
    onerror: (() => void) | null;
    error: unknown;
  };
}

/** Makes the database as version 8 made it, and puts these message rows in as they are (no `star` key: nothing wrote one then). */
function makeV8(factory: RawFactory, rows: unknown[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = factory.open('cha7', 8);
    req.onupgradeneeded = () => {
      const d = req.result;
      d.createObjectStore('kv');
      d.createObjectStore('contacts', { keyPath: 'pub' });
      const m = d.createObjectStore('messages', { keyPath: ['peer', 'id'] });
      m.createIndex('byPeerTs', ['peer', 'ts']);
      m.createIndex('byExp', 'exp');
      m.createIndex('byMedia', 'mts');
      m.createIndex('byTs', 'ts');
      d.createObjectStore('seen', { keyPath: ['peer', 'id'] });
      d.createObjectStore('media', { keyPath: 'id' });
    };
    req.onsuccess = () => {
      const d = req.result;
      const tx = d.transaction('messages', 'readwrite');
      const st = tx.objectStore('messages');
      for (const r of rows) st.put(r);
      tx.oncomplete = () => {
        d.close();
        resolve();
      };
      tx.onerror = () => reject(tx.error);
    };
    req.onerror = () => reject(req.error);
  });
}

/** Stars set before the index: found after the upgrade, once `indexRows` has run; nothing is lost on the way. */
async function upgrade(tag: string, factory: unknown): Promise<void> {
  const dk = new Uint8Array(32).fill(5);
  const U0 = T0 + 700_000;
  const old: Message[] = [
    msg(ANN, 'u-star-1', U0 + 1, { starred: true }),
    msg(BOB, 'u-star-2', U0 + 2, { starred: true, out: true, status: 'sent', text: 'mine, starred long ago' }),
    msg(ANN, 'u-star-pic', U0 + 3, { starred: true, kind: 'image', media: file('f-u'), mts: U0 + 3 }),
    msg(ANN, 'u-star-gone', U0 + 4, { starred: true, deleted: true, text: '' }),
    msg(ANN, 'u-star-once', U0 + 5, { starred: true, once: { k: 'text', st: 'closed' } }),
    msg(ANN, 'u-plain', U0 + 6),
  ];
  // More rows than one page of the walk, a star far in.
  for (let i = 0; i < 450; i++) old.push(msg(i % 2 ? ANN : BOB, `u-fill-${i}`, U0 + 100 + i, i === 333 ? { starred: true } : {}));
  // With the app lock on, a row was sealed: its star was inside the sealed part, with nothing readable about it.
  const sealedOld = sealMessage(dk, msg(ME, 'u-star-sealed', U0 + 7, { starred: true, text: 'sealed before the upgrade' }));
  await makeV8(factory as RawFactory, [...old, sealedOld]);

  const db = await loadDb(`upgrade-${tag}`);
  db.setDbKey(dk, false); // sealed rows open, new ones are written plain (as while the lock is being removed)
  const ids = async () => (await db.listStarredAll()).map((m) => m.id);
  check(`${tag}: version 8 opens as version 9, every row still there`, (await db.listAllMessages()).length === old.length + 1);
  check(`${tag}: before the rows are gone through, no old star is in the index`, (await ids()).length === 0 && !(await db.anyStarred()));
  await db.updateMessage(ANN, 'u-plain', (m) => (m ? { ...m, starred: true } : undefined));
  check(`${tag}: a star set now is listed at once`, (await ids()).join() === 'u-plain');
  await db.indexRows();
  const want = ['u-fill-333', 'u-star-sealed', 'u-plain', 'u-star-pic', 'u-star-2', 'u-star-1'];
  check(`${tag}: after indexRows the old stars are found, newest first`, (await ids()).join() === want.join(), (await ids()).join());
  check(`${tag}: not the deleted one, not the view-once one`, !(await ids()).includes('u-star-gone') && !(await ids()).includes('u-star-once'));
  const sealedNow = (await db.listStarredAll()).find((m) => m.id === 'u-star-sealed');
  check(`${tag}: a row sealed before the upgrade opens with its text`, sealedNow?.text === 'sealed before the upgrade' && sealedNow.star === U0 + 7);
  check(`${tag}: the file index is as it was`, (await db.mediaUsage()).files === 1 && (await db.getMessage(ANN, 'u-star-pic'))?.mts === U0 + 3);
  const before = JSON.stringify(await plain(await db.listAllMessages()));
  await db.indexRows();
  check(`${tag}: a second run changes nothing`, JSON.stringify(await plain(await db.listAllMessages())) === before && (await ids()).join() === want.join());
  db.setDbKey(null);
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cha7-tui-db-'));
/** The store that is open (closed before its folder is removed, also after a failure). */
let store: SqliteIdb | null = null;
try {
  const key = randomBytes(32);
  const fileName = path.join(dir, 'db.sqlite');

  use(new IDBFactory(), RefKeyRange);
  const t0 = Date.now();
  const ref = await run('ref');
  const t1 = Date.now();
  store = new SqliteIdb(fileName, key);
  use(store.factory, KeyRange);
  const got = await run('sqlite');
  const t2 = Date.now();
  console.log(`      ${ref.notes.length} results noted; fake-indexeddb ${t1 - t0} ms, SQLite ${t2 - t1} ms`);

  check('the scenario notes something', ref.notes.length > 100);
  check('both storages note the same number of results', ref.notes.length === got.notes.length, `${ref.notes.length} / ${got.notes.length}`);
  let differ = 0;
  for (let i = 0; i < Math.min(ref.notes.length, got.notes.length); i++) {
    const [name, want] = ref.notes[i];
    const [name2, have] = got.notes[i];
    if (name === name2 && want === have) continue;
    if (++differ > 12) continue;
    let at = 0;
    while (at < want.length && want[at] === have[at]) at++;
    check(`same result: ${name}`, false, `from character ${at}: IndexedDB ...${want.slice(Math.max(0, at - 60), at + 120)} / SQLite ...${have.slice(Math.max(0, at - 60), at + 120)}`);
  }
  check(`every result is the same on SQLite as on IndexedDB (${ref.notes.length} compared)`, differ === 0, `${differ} differ`);

  // ---------- Every db.ts function the app's modules use was called ----------
  const used = new Set<string>();
  for (const f of fs.readdirSync(LIB).filter((n) => n.endsWith('.ts'))) {
    const src = fs.readFileSync(path.join(LIB, f), 'utf8');
    for (const m of src.matchAll(/import\s*\{([^}]*)\}\s*from\s*'\.\/db\.ts'/g)) {
      for (const part of m[1].split(',')) {
        const name = part.trim().split(/\s+as\s+/)[0];
        if (name && !name.startsWith('type ')) used.add(name);
      }
    }
  }
  const dbExports = Object.entries(ref.db as Record<string, unknown>);
  /** Not database calls: names of settings, and an error class. */
  const constants = dbExports.filter(([, v]) => typeof v !== 'function' || /^class\s/.test(Function.prototype.toString.call(v))).map(([k]) => k);
  const missed = [...used].filter((n) => !covered.has(n) && !constants.includes(n));
  check(`every db.ts function the app's modules import is covered (${[...used].filter((n) => !constants.includes(n)).length} of them)`, used.size > 20 && missed.length === 0, missed.join(', '));
  const uncalled = dbExports.filter(([k, v]) => typeof v === 'function' && !constants.includes(k) && !covered.has(k)).map(([k]) => k);
  check('and every other function db.ts exports', uncalled.length === 0, uncalled.join(', '));

  // ---------- What the SQLite store alone must do ----------
  // Closed and opened again (another process would do the same): what was written is there.
  const last = got.notes.slice(-2).map((n) => n[1]);
  await store.close();
  store = new SqliteIdb(fileName, key);
  use(store.factory, KeyRange);
  const db2 = await loadDb('reopened');
  const back = [JSON.stringify(await plain(await db2.listContacts())), JSON.stringify(await plain(await db2.listAllMessages()))];
  check('closed and opened again: the same rows', back[0] === last[0] && back[1] === last[1]);
  const kept = await db2.getMedia('kept-file');
  check('... and the stored file', !!kept && kept.type === 'text/plain' && (await kept.text()) === 'kept' && (await db2.kvGet('after')) === 'wipe');

  // A range between two different texts on an index is refused, loudly (db.ts has none).
  const refused = await new Promise<string>((resolve) => {
    const open = store!.factory.open('cha7', 9);
    open.onsuccess = () => {
      try {
        open.result.transaction('messages').objectStore('messages').index('byPeerTs').openCursor(KeyRange.bound([ANN, 0], [BOB, 0]));
        resolve('accepted');
      } catch (e) {
        resolve((e as Error).name);
      }
    };
  });
  check('a range between two texts on an index is refused, not answered wrongly', refused === 'NotSupportedError', refused);
  await store.close();

  // ---------- An older database (version 8) upgrades: in a browser, and a terminal profile ----------
  const refOld = new IDBFactory();
  use(refOld, RefKeyRange);
  await upgrade('IndexedDB', refOld);
  const oldFile = path.join(dir, 'old.sqlite');
  store = new SqliteIdb(oldFile, key);
  use(store.factory, KeyRange);
  await upgrade('SQLite', store.factory);
  // The profile closed and opened again: the stars are still found (the index is on the disk).
  await store.close();
  store = new SqliteIdb(oldFile, key);
  use(store.factory, KeyRange);
  const db3 = await loadDb('upgraded-reopened');
  check('SQLite: the upgraded profile opens again with its stars', (await db3.listStarredAll()).length === 6 && (await db3.anyStarred()));
  await store.close();
} catch (e) {
  check('the test ran through', false, e instanceof Error ? (e.stack ?? e.message) : String(e));
} finally {
  await store?.close().catch(() => {});
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log(failures ? `\n${failures} FAILED` : '\nall passed');
process.exit(failures ? 1 : 0);
