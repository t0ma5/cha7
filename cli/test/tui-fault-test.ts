// The terminal client (cha7 tui) when things go wrong around it: a full
// disk, a transaction that cannot start, two programs on one database, what
// an overwritten record leaves behind, and Ctrl+C / a stop from outside.
// No server: the "servers" here are a local port that accepts and never
// answers, one where nobody listens, and one with just enough of an inbox to
// say hello (all three picked by the system, none in the range 8801-8806).
//
// Uses its own temp folder as CHA7_HOME and CHA7_PASSPHRASE: never ~/.cha7,
// never the system's keyring.
// Run: npm run test:tui   (after npm run build:cli)

import * as fs from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';
import { randomBytes, toB64url } from '../../shared/src/index.ts';
import type { BatchNeeds, BatchWrites } from '../../web/src/lib/batch.ts';
import type { Contact, Message } from '../../web/src/lib/db.ts';
import { InUseError, SqliteIdb } from '../src/tui/idb.ts';
import { openAccount, pathsIn, profilePaths, writeAccount } from '../src/tui/profile.ts';
import { ANN, NEEDLES, PASS, T0, openDb, sealedRecords } from './tui-fixture.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.join(here, '..', 'dist', 'cha7.mjs');
const FIXTURE = path.join(here, 'tui-fixture.ts');
const PRELOAD = pathToFileURL(path.join(here, 'signal-preload.mjs')).href;

let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  (${detail})`}`);
  if (!ok) failures++;
};
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

if (!fs.existsSync(DIST) || !fs.existsSync(path.join(path.dirname(DIST), 'cha7-tui.mjs'))) {
  console.log('cli/dist is not built. Run: npm run build:cli');
  process.exit(1);
}

/** What nobody waited for and failed, in this process: there must be none. */
const unhandled: string[] = [];
process.on('unhandledRejection', (e) => unhandled.push(e instanceof Error ? `${e.name}: ${e.message}` : String(e)));
process.on('uncaughtException', (e) => unhandled.push(`${e.name}: ${e.message}`));

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cha7-tui-fault-'));
const env = { ...process.env, CHA7_HOME: home, CHA7_PASSPHRASE: PASS, CHA7_KEYFILE: undefined, CHA7_DEBUG: '1' } as NodeJS.ProcessEnv;

/** How a call ended: its value, its error, or "it never answered" (the failure this test is about). */
type Ended<T> = { ok: true; value: T } | { ok: false; error: Error } | { ok: false; hung: true; error: Error };
function ended<T>(p: Promise<T>, ms = 8000): Promise<Ended<T>> {
  return Promise.race([
    p.then((value): Ended<T> => ({ ok: true, value }), (e: unknown): Ended<T> => ({ ok: false, error: e instanceof Error ? e : new Error(String(e)) })),
    sleep(ms).then((): Ended<T> => ({ ok: false, hung: true, error: new Error('no answer') })),
  ]);
}
const how = (e: Ended<unknown>): string => (e.ok ? 'worked' : 'hung' in e ? 'never answered' : `${e.error.name}: ${e.error.message}`);
const refusedWith = (e: Ended<unknown>, name: string): boolean => !e.ok && !('hung' in e) && e.error.name === name;

const msg = (peer: string, id: string, ts: number, more: Partial<Message> = {}): Message => ({ peer, id, out: false, text: '', ts, status: 'received', ...more });
const contact = (pub: string, more: Partial<Contact> = {}): Contact => ({ pub, name: '', alias: '', status: 'accepted', added: 1, lastTs: 0, lastText: '', lastOut: false, unread: 0, ...more });
const needs = (): BatchNeeds => ({ stores: ['contacts', 'messages', 'seen', 'media', 'kv'], write: true, seen: [], rows: [], last: [], unread: [], files: [], kv: [] });
const noWrites = (): BatchWrites => ({ files: [], cleared: [], dropped: [], rows: [], seen: [], gone: [], contacts: [], kv: [] });
/** The store's own SQLite connection (the tests set limits on it and start transactions behind its back). */
const sqlite = (store: SqliteIdb): DatabaseSync => (store as unknown as { db: DatabaseSync }).db;
const one = (raw: DatabaseSync, pragma: string): number => Number(Object.values(raw.prepare(`PRAGMA ${pragma}`).get() as Record<string, unknown>)[0]);

function fixture(mode: string, dir: string): Promise<{ child: ChildProcess; ready: Record<string, any> }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [FIXTURE, mode, dir], { stdio: ['ignore', 'pipe', 'pipe'], env });
    let out = '';
    let err = '';
    child.stderr.on('data', (d) => (err += d));
    child.stdout.on('data', (d) => {
      out += d;
      const nl = out.indexOf('\n');
      if (nl >= 0) resolve({ child, ready: JSON.parse(out.slice(0, nl)) });
    });
    child.on('close', (code) => reject(new Error(`the fixture ended (${code}): ${err.slice(-800)}`)));
  });
}
function kill(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once('close', () => resolve());
    child.kill('SIGKILL');
  });
}

interface Run {
  code: number;
  out: string;
  err: string;
  /** From the signal (raised inside the process) to the end of the process, in ms; -1: no signal was raised. */
  afterSignal: number;
}
/** Runs `cha7 <args>`. `signal`: raised inside the process shortly after `on` appears on its stderr. `stdin` null: left open, nothing sent. */
function cha7(args: string[], o: { stdin?: string | null; signal?: 'SIGINT' | 'SIGTERM'; on?: string; env?: NodeJS.ProcessEnv } = {}): Promise<Run> {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [...(o.signal ? ['--import', PRELOAD] : []), DIST, ...args], {
      env: { ...env, ...o.env, ...(o.signal ? { CHA7_TEST_SIGNAL: o.signal, CHA7_TEST_SIGNAL_ON: o.on } : {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    c.stdout.on('data', (d) => (out += d));
    c.stderr.on('data', (d) => (err += d));
    // The last resort of the test itself: a client that does not end is ended, and the check fails on its exit code.
    const guard = setTimeout(() => c.kill('SIGKILL'), 60_000);
    c.on('close', (code) => {
      clearTimeout(guard);
      const sent = /signal-sent (\d+)/.exec(err);
      resolve({ code: code ?? -1, out, err, afterSignal: sent ? Date.now() - Number(sent[1]) : -1 });
    });
    if (o.stdin !== null) c.stdin.end(o.stdin ?? '');
  });
}

const filesOf = (dir: string): string[] => fs.readdirSync(dir).sort().map((n) => path.join(dir, n));
const fingerprint = (dir: string): string => filesOf(dir).map((f) => `${path.basename(f)}:${createHash('sha256').update(fs.readFileSync(f)).digest('hex')}`).join(' ');
/** After a clean close there is no write-ahead log beside the database, or an empty one. */
const closedCleanly = (dir: string): boolean => filesOf(dir).filter((f) => f.endsWith('-wal')).every((f) => fs.statSync(f).size === 0);

/** A port where a server accepts every connection and never says a word. */
const silent = net.createServer((c) => c.on('error', () => {}));
await new Promise<void>((r) => silent.listen(0, '127.0.0.1', () => r()));
const SILENT = `http://127.0.0.1:${(silent.address() as net.AddressInfo).port}`;
/** A port where nobody listens (it was free a moment ago). */
const DEAD = await new Promise<string>((resolve) => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => {
    const port = (s.address() as net.AddressInfo).port;
    s.close(() => resolve(`http://127.0.0.1:${port}`));
  });
});

/**
 * A port with just enough of an inbox for the client to count as online: it
 * sends the challenge, takes whatever answer comes, and says hello. Every
 * other request gets a 404.
 */
const wss = new WebSocketServer({ noServer: true });
const inbox = http.createServer((_req, res) => {
  res.writeHead(404);
  res.end();
});
let hellos = 0;
inbox.on('upgrade', (req, socket, head) => {
  wss.handleUpgrade(req, socket, head, (ws) => {
    const device = new URL(req.url ?? '/', 'http://x').searchParams.get('d') ?? '';
    ws.on('error', () => {});
    ws.on('message', (data) => {
      if (!data.toString().startsWith('{"t":"auth"')) return;
      hellos++;
      ws.send(JSON.stringify({ t: 'hello', device, devices: [{ id: device, added: 1, seen: 1, push: false, on: true }], vapid: '', now: Date.now() }));
    });
    ws.send(JSON.stringify({ t: 'challenge', c: toB64url(randomBytes(32)) }));
  });
});
await new Promise<void>((r) => inbox.listen(0, '127.0.0.1', () => r()));
const ONLINE = `http://127.0.0.1:${(inbox.address() as net.AddressInfo).port}`;

try {
  // ---------- 1. No space left ----------
  {
    const dir = path.join(home, 'full');
    fs.mkdirSync(dir);
    const file = path.join(dir, 'db.sqlite');
    const { store, db } = await openDb(file, randomBytes(32), 'full');
    const raw = sqlite(store);
    await db.putContact(contact(ANN, { unread: 2 }));
    await db.putMessage(msg(ANN, 'kept', T0, { text: 'kept' }));
    await db.kvSet('counter', 1);
    await store.idle();
    const big = () => new Blob([new Uint8Array(1024 * 1024).fill(7)]);

    raw.exec(`PRAGMA max_page_count = ${one(raw, 'page_count') + 2}`);
    const put = await ended(db.putMedia('big', big()));
    check('no space left: storing a file fails with an error (it does not hang)', refusedWith(put, 'QuotaExceededError'), how(put));
    const read = await ended(Promise.all([db.getMessage(ANN, 'kept'), db.kvGet<number>('counter'), db.getMedia('big'), db.listContacts()]));
    check('... reading still works, and nothing of the file was stored', read.ok && read.value[0]?.text === 'kept' && read.value[1] === 1 && read.value[2] === undefined && read.value[3].length === 1, how(read));
    // A received batch that does not fit: all of it or none (the app then does not ack those messages, see below).
    const rows = Array.from({ length: 400 }, (_, i) => msg(ANN, `in-${i}`, T0 + 10 + i, { text: 'x'.repeat(600) }));
    const batch = await ended(
      db.batchTx(needs(), (s) => ({ writes: { ...noWrites(), rows, contacts: [{ ...s.contacts.get(ANN)!, unread: 2 + rows.length }], seen: rows.map((r) => ({ peer: ANN, id: r.id, at: 1 })), kv: [['counter', 2]] as [string, unknown][] } })),
    );
    check('a received batch that does not fit is refused as a whole', refusedWith(batch, 'QuotaExceededError'), how(batch));
    const after = await ended(Promise.all([db.listAllMessages(), db.getContact(ANN), db.kvGet<number>('counter')]));
    check('... none of its rows, its unread count or its settings is kept', after.ok && after.value[0].length === 1 && after.value[1]?.unread === 2 && after.value[2] === 1, how(after));
    let seenAgain = false;
    await db.batchTx({ ...needs(), write: false, seen: [[ANN, 'in-0']] }, (s) => {
      seenAgain = s.seen.size > 0;
      return { writes: noWrites() };
    });
    check('... and its messages are not remembered as seen: sent again by the server, they are taken', !seenAgain);
    const twice = await ended(db.putMedia('big', big()));
    check('still no space: the same error again, the store is not stuck', refusedWith(twice, 'QuotaExceededError'), how(twice));

    raw.exec('PRAGMA max_page_count = 1000000');
    const now = await ended(db.putMedia('big', big()));
    const back = await db.getMedia('big');
    check('space again: the same write works', now.ok && back?.size === 1024 * 1024, how(now));
    const batch2 = await ended(db.batchTx(needs(), (s) => ({ writes: { ...noWrites(), rows, contacts: [{ ...s.contacts.get(ANN)!, unread: 2 + rows.length }], kv: [['counter', 2]] as [string, unknown][] } })));
    check('... and the batch', batch2.ok && (await db.listAllMessages()).length === 1 + rows.length && (await db.getContact(ANN))?.unread === 2 + rows.length, how(batch2));

    // ---------- 2. A transaction that cannot start ----------
    // (Started behind the store's back on its own connection: its own BEGIN then fails.)
    raw.exec('BEGIN IMMEDIATE');
    const noStart = await ended(db.kvSet('counter', 3));
    check('a write whose transaction cannot start fails with an error (it does not hang)', !noStart.ok && !('hung' in noStart), how(noStart));
    const next = await ended(db.kvSet('counter', 4));
    check('... and the next one works', next.ok && (await db.kvGet('counter')) === 4, how(next));

    const request = (make: () => { onsuccess: unknown; onerror: unknown; error?: unknown }): Promise<string> =>
      ended(
        new Promise<string>((resolve, reject) => {
          const r = make();
          r.onsuccess = () => resolve('done');
          r.onerror = () => reject(r.error instanceof Error ? r.error : new Error(String(r.error)));
        }),
      ).then(how);
    raw.exec('BEGIN IMMEDIATE');
    const noDelete = await request(() => store.factory.deleteDatabase('cha7'));
    check('deleting the database when its transaction cannot start: an error, not silence', noDelete !== 'worked' && noDelete !== 'never answered', noDelete);
    const still = await ended(db.listAllMessages());
    check('... and all of it is still there', still.ok && still.value.length === 1 + rows.length, how(still));

    // The queue itself: a job that fails does not stop the ones behind it.
    store.enqueue(async () => {
      throw new Error('a job that fails');
    });
    const behind = await ended(db.kvGet('counter'));
    check('a failing job in the queue: the next one is run', behind.ok && behind.value === 4, how(behind));

    const wiped = await ended(db.wipeLocal());
    check('deleting the database works when nothing is in its way', wiped.ok && (await db.listAllMessages()).length === 0, how(wiped));
    await store.close();

    // Opening (the first open makes the tables) when its transaction cannot start.
    const file2 = path.join(dir, 'fresh.sqlite');
    const fresh = new SqliteIdb(file2, randomBytes(32));
    sqlite(fresh).exec('BEGIN IMMEDIATE');
    const noOpen = await request(() => {
      const r = fresh.factory.open('cha7', 8) as unknown as { onsuccess: unknown; onerror: unknown; error?: unknown; onupgradeneeded: unknown };
      r.onupgradeneeded = () => {};
      return r;
    });
    check('opening a new database when its transaction cannot start: an error, not silence', noOpen !== 'worked' && noOpen !== 'never answered', noOpen);
    const opened = await request(() => fresh.factory.open('cha7', 8));
    check('... and the next open works', opened === 'worked', opened);
    await fresh.close();
  }

  // ---------- 3. What an overwritten record leaves behind ----------
  {
    const dir = path.join(home, 'over');
    fs.mkdirSync(dir);
    const file = path.join(dir, 'db.sqlite');
    const { store, db } = await openDb(file, randomBytes(32), 'over');
    for (let i = 0; i < 20; i++) await db.putMessage(msg(ANN, `m-${i}`, T0 + i, { text: `original text ${i}` }));
    await store.idle();
    const before = sealedRecords(store);
    // No delete at all: an edit, a delete for everyone and a status change, each a row written over.
    await db.updateMessage(ANN, 'm-3', (m) => (m ? { ...m, text: 'edited' } : undefined));
    await db.putMessage(msg(ANN, 'm-4', T0 + 4, { text: '', deleted: true }));
    await db.markAllSeen(ANN);
    await store.idle();
    const now = sealedRecords(store);
    const old = [...before].filter((v) => !now.has(v)).map((v) => Buffer.from(v.slice(60, 140), 'hex'));
    const inFiles = () => old.filter((o) => filesOf(dir).some((f) => fs.readFileSync(f).includes(o))).length;
    const atOnce = inFiles();
    check(`${old.length} rows were written over; right after, their old sealed bytes are still in the log (${atOnce})`, old.length === 20 && atOnce > 0, `${old.length} ${atOnce}`);
    // Nothing else is written: the store itself empties the log a few seconds after an overwrite.
    let left = atOnce;
    for (let i = 0; i < 24 && left > 0; i++) {
      await sleep(500);
      left = inFiles();
    }
    check('a few seconds later, with the store still open and nothing deleted: they are in no file any more', left === 0, `${left} still there`);
    check('... the rows read as written', (await db.getMessage(ANN, 'm-3'))?.text === 'edited' && (await db.getMessage(ANN, 'm-4'))?.deleted === true && (await db.listMessages(ANN)).length === 20);
    await store.close();
  }

  // ---------- 4. Two programs on one database ----------
  const prof = profilePaths('held', env);
  {
    const filled = await fixture('fill', prof.dir);
    await kill(filled.child);
    const account = await openAccount(prof.account, PASS);
    const first = new SqliteIdb(prof.db, account.dk);
    let second: unknown;
    try {
      new SqliteIdb(prof.db, account.dk);
    } catch (e) {
      second = e;
    }
    check('the database is open: a second opener in the same process is refused', second instanceof InUseError, String(second));
    await first.close();
    let third: unknown = null;
    try {
      await new SqliteIdb(prof.db, account.dk).close();
    } catch (e) {
      third = e;
    }
    check('closed: it can be opened again', third === null, String(third));

    // Another process has the database, but not the profile's lock (the first guard is out of the way on purpose).
    const holder = await fixture('hold', prof.dir);
    const before = fingerprint(prof.dir);
    let other: unknown;
    try {
      new SqliteIdb(prof.db, account.dk);
    } catch (e) {
      other = e;
    }
    check('held by another process: refused', other instanceof InUseError, String(other));
    const r = await cha7(['tui', 'status', '--profile', 'held']);
    check('cha7 tui status then: exit 1, "in use" (the database itself guards, the lock was free)', r.code === 1 && /in use by another cha7 tui/.test(r.err) && r.out === '', `${r.code} ${r.err.slice(-300)}`);
    check('... and nothing in the profile was changed', fingerprint(prof.dir) === before);
    // The holder dies without closing anything.
    await kill(holder.child);
    let freed: unknown = null;
    try {
      const { store, db } = await openDb(prof.db, account.dk, 'freed');
      if ((await db.getMessage(ANN, NEEDLES.id))?.text !== NEEDLES.kept) throw new Error('the kept message is missing');
      await store.close();
    } catch (e) {
      freed = e;
    }
    check('its holder was killed: the database opens at once, with everything in it', freed === null, String(freed));
  }

  // ---------- 5. Ctrl+C, and a stop from outside ----------
  {
    const account = await openAccount(prof.account, PASS);
    const usable = async (tag: string): Promise<boolean> => {
      if (!closedCleanly(prof.dir)) return false;
      const { store, db } = await openDb(prof.db, account.dk, tag);
      try {
        return (await db.getMessage(ANN, NEEDLES.id))?.text === NEEDLES.kept && (await db.getContact(ANN))?.unread === 2;
      } finally {
        await store.close();
      }
    };
    const serve = async (server: string) => {
      fs.rmSync(prof.account);
      await writeAccount(prof.account, PASS, { ...account, server });
    };
    const cases: [string, string, 'SIGINT' | 'SIGTERM', number, string][] = [
      ['Ctrl+C while online', ONLINE, 'SIGINT', 130, 'tui status online'],
      ['a stop from outside (SIGTERM) while online', ONLINE, 'SIGTERM', 143, 'tui status online'],
      ['Ctrl+C while connecting to a server that does not answer', SILENT, 'SIGINT', 130, 'tui: started'],
      ['a stop from outside (SIGTERM) there', SILENT, 'SIGTERM', 143, 'tui: started'],
      ['Ctrl+C while waiting to try again (nobody listens)', DEAD, 'SIGINT', 130, 'tui: started'],
      ['a stop from outside (SIGTERM) there', DEAD, 'SIGTERM', 143, 'tui: started'],
    ];
    for (const [what, server, signal, code, on] of cases) {
      await serve(server);
      const r = await cha7(['tui', 'status', '--profile', 'held', '--wait', '60s'], { signal, on });
      check(`${what}: exit ${code}, and no answer of its own`, r.code === code && r.out === '' && r.afterSignal >= 0, `${r.code} ${r.out} ${r.err.slice(-300)}`);
      check(`... the process ends at once (${r.afterSignal} ms after the signal)`, r.afterSignal >= 0 && r.afterSignal < 1500, `${r.afterSignal} ms`);
      check('... the database was closed properly and the profile is as it was', await usable(`sig${cases.findIndex((c) => c[0] === what && c[2] === signal)}${signal}`));
    }
    check('(the two "online" cases were online: the stand-in inbox said hello twice)', hellos === 2, String(hellos));
    await serve(DEAD);
    const again = await cha7(['tui', 'status', '--profile', 'held', '--json'], { env: { CHA7_DEBUG: undefined } });
    check('the profile is usable afterwards: cha7 tui status runs (offline here: exit 1, "online": false)', again.code === 1 && JSON.parse(again.out || '{}').online === false, `${again.code} ${again.out} ${again.err.slice(-200)}`);

    // While `link` waits for the code (nothing is piped in, and the pipe stays open).
    const link = `${DEAD}/#link=${toB64url(randomBytes(16))}.${toB64url(randomBytes(32))}`;
    const half = pathsIn(path.join(home, 'tui-half'), 'half');
    for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]] as const) {
      const r = await cha7(['tui', 'link', link, '--profile', 'half'], { stdin: null, signal, on: 'tui: waiting for a line' });
      check(`${signal === 'SIGINT' ? 'Ctrl+C' : 'SIGTERM'} while link waits for the code: exit ${code} (not the exit code of a failed link)`, r.code === code && r.out === '' && !/No connection|Type the 8-character/.test(r.err), `${r.code} ${r.err.slice(-300)}`);
      check(`... at once (${r.afterSignal} ms after the signal)`, r.afterSignal >= 0 && r.afterSignal < 1500, `${r.afterSignal} ms`);
      check('... no profile was made, and what is left was closed properly', !fs.existsSync(half.account) && fs.existsSync(path.join(half.dir, 'account.linking.json')) && closedCleanly(half.dir), fs.readdirSync(half.dir).join(' '));
    }
    const s = await cha7(['tui', 'status', '--profile', 'half']);
    check('... it does not start: "Not linked"', s.code === 2 && /Not linked/.test(s.err), `${s.code} ${s.err.slice(-200)}`);
    const l = await cha7(['tui', 'link', link, '--profile', 'half'], { stdin: 'ABCD2345\n' });
    check('... and the same link command afterwards runs as usual (here: no connection, exit 1)', l.code === 1 && /No connection/.test(l.err), `${l.code} ${l.err.slice(-300)}`);
  }

  check('nothing failed unseen in this process (no unhandled rejection)', unhandled.length === 0, unhandled.join(' | '));
} catch (e) {
  check('the test ran through', false, e instanceof Error ? (e.stack ?? e.message) : String(e));
} finally {
  silent.close();
  inbox.closeAllConnections();
  inbox.close();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

console.log(failures ? `\n${failures} FAILED` : '\nall passed');
process.exit(failures ? 1 : 0);
