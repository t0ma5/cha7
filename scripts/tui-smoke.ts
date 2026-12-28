// End-to-end test of the terminal client (`cha7 tui`, cli/src/tui) against a
// LOCAL server that this script starts and stops itself (by process id), with
// its own data folder and its own CERT_KEY. The client always runs as a real
// child process (cli/dist/cha7.mjs), each time a new one; the account's first
// device and a contact are test users with the real crypto (cli/test/peer.ts).
//
//   link        the app's own createLink on the first device, `cha7 tui link`
//   restart     a message that waited is taken in; nothing is marked read
//   kill        killed (no handler runs) while messages come in, started
//               again: every message is there once, none is counted twice
//   group, edit, an incoming call that is left alone, a lost connection
//   unproven    turned away as "forgotten" without the account's signed
//               statement: nothing is deleted
//   forgotten   with the statement: the profile is wiped
//   screen      the chat screen (plain `cha7 tui`) on a terminal made for the
//               test: nothing is read before a key is pressed in a chat;
//               send, reply, edit, react, delete, timer, a group, a request;
//               the terminal is given back however the program ends
//   files       receive, save and open (a recorder stands in for the starter:
//               nothing is opened), view once, send a file and a photo
//               without its hidden data, stop an upload, kill during an
//               upload and a download, search far back and answer
//
//   server    http://127.0.0.1:8805   (inspector 8804). Behind that address
//             is a plain relay of this script to the server itself on 8806:
//             it passes every byte on untouched, and can make the line slow
//             for a moment, so that a file is still on its way when the test
//             stops it or kills the client
//   stand-in  http://127.0.0.1:8803   (a server that only turns devices away)
//
// Needs the app built (npm run build), the CLI built (npm run build:cli) and
// worker/.dev.vars. Uses a temp folder as CHA7_HOME and CHA7_PASSPHRASE:
// never ~/.cha7, never the system's keyring. Nothing here touches a
// Cloudflare account. Takes about seven minutes.
// Run: npm run smoke:tui      KEEP=1 keeps the data folders and logs and prints
// the screens; DUMP=1 only prints the screens; PART=screen runs the link and the
// chat screen's part alone, PART=files the link and the files' part.

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createServer as createHttp, type Server } from 'node:http';
import { connect as connectTcp, createServer as createTcp, type Server as TcpServer, type Socket } from 'node:net';
import { closeSync, cpSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { randomBytes as nodeRandom } from 'node:crypto';
import { crc32, deflateSync, inflateSync } from 'node:zlib';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket, { WebSocketServer } from 'ws';
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import {
  FILE_MIME, H_FROM, H_NONCE, H_SIG, H_TS, MEMBER_HEADER, PUSH_HEADER, REACTIONS,
  blobAD, blobGetSigningBytes, blobPutSigningBytes, chunkNonce, fromB64url,
  adminSigningBytes, inviteRedeem, joinSigningBytes, parseEnvelope, parseRkey, randomBytes, rkeyGetSigningBytes, rkeySigningBytes, rkeyUsable, toB64url, unlinkSigningBytes, utf8,
  type BlobRef, type Envelope, type MediaPayload, type Payload,
} from '../shared/src/index.ts';
import { answerChallenge, inboxWsUrl } from './ws-auth.ts';
import { verify, wrap } from '../web/src/lib/identity.ts';
import { createLink } from '../web/src/lib/link.ts';
import { encryptChunks, newBlobRef } from '../web/src/lib/blobcrypt.ts';
import type { Contact, Message } from '../web/src/lib/db.ts';
import { Peer } from '../cli/test/peer.ts';
import { K, Term } from '../cli/test/tui-term.ts';
import { KeyRange, SqliteIdb } from '../cli/src/tui/idb.ts';
import { openAccount, pathsIn, writeAccount } from '../cli/src/tui/profile.ts';
import { tuiDeviceName } from '../cli/src/tui/stubs/devicename.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const WORKER = join(ROOT, 'worker');
const WRANGLER = join(ROOT, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const DIST = join(ROOT, 'cli', 'dist', 'cha7.mjs');
const PORT = 8805;
/** Where the server itself listens (clients use PORT, the relay in front of it). */
const SERVER_PORT = 8806;
const INSPECTOR = 8804;
const FAKE_PORT = 8803;
const BASE = `http://127.0.0.1:${PORT}`;
const FAKE = `http://127.0.0.1:${FAKE_PORT}`;
const BOOTSTRAP = 'tui-smoke-bootstrap-secret-0001';
const CERT_KEY = toB64url(randomBytes(32));
const PASS = 'tui smoke passphrase';
const KEEP = process.env.KEEP === '1';
const TMP = join(tmpdir(), `cha7-tui-smoke-${process.pid}`);
const HOME = join(TMP, 'home');

let failures = 0;
let passes = 0;
function check(name: string, ok: boolean, extra = ''): boolean {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && extra ? `  (${extra})` : ''}`);
  if (ok) passes++;
  else failures++;
  return ok;
}
const note = (s: string) => console.log(`      ${s}`);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function until<T>(fn: () => T | null | undefined | false | Promise<T | null | undefined | false>, ms = 15_000): Promise<T | null> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) return null;
    await sleep(50);
  }
}

// ---------- the server ----------

let server: ChildProcess | null = null;

function portFree(port: number): Promise<boolean> {
  return new Promise((done) => {
    const s = createTcp();
    s.once('error', () => done(false));
    s.listen(port, '127.0.0.1', () => s.close(() => done(true)));
  });
}

// The relay in front of the server: clients connect to PORT, every byte is
// passed on to SERVER_PORT and back.
let relay: TcpServer | null = null;
const relayed = new Set<Socket>();
/** Bytes per second each way while a test wants a slow line (0: as fast as it goes). `up` is towards the server. */
const line = { up: 0, down: 0 };

function passOn(from: Socket, to: Socket, rate: () => number): void {
  from.on('data', (d: Buffer) => {
    const r = rate();
    if (!r) {
      if (!to.write(d)) {
        from.pause();
        to.once('drain', () => from.resume());
      }
      return;
    }
    from.pause();
    setTimeout(() => {
      if (!to.destroyed) to.write(d);
      from.resume();
    }, (d.length / r) * 1000);
  });
  from.on('end', () => to.end());
  from.on('error', () => to.destroy());
  from.on('close', () => {
    relayed.delete(from);
    if (!to.destroyed) to.destroySoon();
  });
}

function startRelay(): Promise<void> {
  const r = createTcp((client) => {
    const upstream = connectTcp(SERVER_PORT, '127.0.0.1');
    relayed.add(client);
    relayed.add(upstream);
    passOn(client, upstream, () => line.up);
    passOn(upstream, client, () => line.down);
  });
  relay = r;
  return new Promise((resolve, reject) => {
    r.once('error', reject);
    r.listen(PORT, '127.0.0.1', () => resolve());
  });
}

function stopRelay(): Promise<void> {
  const r = relay;
  relay = null;
  line.up = line.down = 0;
  for (const s of relayed) s.destroy();
  relayed.clear();
  return new Promise((resolve) => (r ? r.close(() => resolve()) : resolve()));
}

/** VAPID keys from worker/.dev.vars (push is not tested here; the Worker only wants them to be there). */
function devVar(name: string): string {
  const file = join(WORKER, '.dev.vars');
  if (!existsSync(file)) return '';
  const line = readFileSync(file, 'utf8').split('\n').find((l) => l.startsWith(`${name}=`));
  return line ? line.slice(name.length + 1).trim() : '';
}

const realFetch = globalThis.fetch;

/** Starts the server (again: on the same data folder and with the same key, as after an outage). */
async function startServer(): Promise<boolean> {
  const envFile = join(TMP, 'server.env');
  writeFileSync(
    envFile,
    [`ALLOWED_ORIGINS=${BASE}`, 'DEV_MODE=1', `CERT_KEY=${CERT_KEY}`, `ADMIN_BOOTSTRAP=${BOOTSTRAP}`, `VAPID_PRIVATE_JWK=${devVar('VAPID_PRIVATE_JWK')}`, `VAPID_PUBLIC=${devVar('VAPID_PUBLIC')}`, ''].join('\n'),
  );
  const log = openSync(join(TMP, 'server.log'), 'a');
  server = spawn(
    process.execPath,
    [
      WRANGLER, 'dev', '--port', String(SERVER_PORT), '--ip', '127.0.0.1', '--inspector-port', String(INSPECTOR), '--infer-origin-from-routes=false',
      '--env-file', envFile, '--var', `ALLOWED_ORIGINS:${BASE}`, '--persist-to', join(TMP, 'state'), '--show-interactive-dev-session=false',
    ],
    { cwd: WORKER, env: { ...process.env, WRANGLER_REGISTRY_PATH: join(TMP, 'registry'), WRANGLER_SEND_METRICS: 'false' }, stdio: ['ignore', log, log], windowsHide: true },
  );
  // (The server has its own handle on the log now.)
  closeSync(log);
  await startRelay();
  for (let i = 0; i < 180; i++) {
    if (server.exitCode !== null) return false;
    try {
      if ((await realFetch(`${BASE}/api/instance?n=`)).status === 200) return true;
    } catch {
      // not up yet
    }
    await sleep(500);
  }
  return false;
}

/** Stops the server: its own process and the children it started, by process id. */
async function stopServer(): Promise<void> {
  const p = server;
  server = null;
  await stopRelay();
  if (!p || p.pid === undefined) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(p.pid), '/T', '/F'], { stdio: 'ignore' });
  else p.kill('SIGTERM');
  for (let i = 0; i < 60; i++) {
    if ((await portFree(PORT)) && (await portFree(SERVER_PORT)) && (await portFree(INSPECTOR))) return;
    await sleep(250);
  }
}

// ---------- the test users ----------

let SK = '';

async function api(action: string, body: unknown): Promise<{ status: number; json: any; text: string }> {
  const res = await realFetch(`${BASE}/api/${action}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: BASE }, body: JSON.stringify(body) });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    // not JSON
  }
  return { status: res.status, json, text };
}

/** A test user's open inbox (as in scripts/cli-smoke.ts): every envelope is opened with the real crypto and acked. */
class Conn {
  got: { env: Envelope; payload: Payload | null }[] = [];
  frames: any[] = [];
  device = '';
  private p: Peer;
  ws: WebSocket;

  private constructor(p: Peer, ws: WebSocket) {
    this.p = p;
    this.ws = ws;
    ws.on('message', (data) => {
      const s = data.toString();
      if (s === 'pong') return;
      const f = JSON.parse(s);
      if (f.t === 'challenge') return; // answered in `open`
      this.frames.push(f);
      if (f.t !== 'msgs') return;
      const keys: { from: string; id: string; k?: number }[] = [];
      f.envs.forEach((raw: unknown, i: number) => {
        const e = parseEnvelope(raw);
        if (!e) return;
        this.got.push({ env: e, payload: this.p.open(e) });
        keys.push(f.ks?.[i] ? { from: e.from, id: e.id, k: f.ks[i] } : { from: e.from, id: e.id });
      });
      ws.send(JSON.stringify({ t: 'ack', keys }));
    });
    ws.on('error', () => {});
  }

  /** `device`: the same id again after a reconnect (it is the same device). */
  static open(p: Peer, device = toB64url(randomBytes(16))): Promise<Conn> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(inboxWsUrl(BASE, p, device), { headers: { Origin: BASE } });
      const c = new Conn(p, ws);
      c.device = device;
      ws.on('unexpected-response', (_q, res) => reject(new Error(`ws ${res.statusCode}`)));
      ws.on('error', (e) => reject(e));
      void answerChallenge(ws, p, BASE, device).then((hello) => (hello ? resolve(c) : reject(new Error('ws closed before hello'))));
    });
  }

  send(frame: unknown): void {
    this.ws.send(JSON.stringify(frame));
  }
  frame(t: string, ms = 5000): Promise<any> {
    return until(() => this.frames.find((x) => x.t === t), ms);
  }
  /** Waits for a payload that matches, and takes it out of the list. */
  take(match: (p: Payload, e: Envelope) => boolean, ms = 10_000): Promise<{ env: Envelope; payload: Payload | null } | null> {
    return until(() => {
      const i = this.got.findIndex((g) => g.payload !== null && match(g.payload, g.env));
      return i >= 0 ? this.got.splice(i, 1)[0] : null;
    }, ms);
  }
  /** Everything that came so far and matches (left in the list). */
  all(match: (p: Payload, e: Envelope) => boolean): { env: Envelope; payload: Payload | null }[] {
    return this.got.filter((g) => g.payload !== null && match(g.payload, g.env));
  }
}

/** `device` given: the same device coming back (its keys are published already). */
async function online(p: Peer, device?: string): Promise<Conn> {
  const c = await Conn.open(p, device);
  if (device) return c;
  c.send({ t: 'rkeys', mode: 'first', keys: p.rkeys() });
  const r = await c.frame('rkeys');
  if (r?.s !== 200) throw new Error(`rkeys ${r?.s}`);
  return c;
}

async function invite(by: Peer): Promise<string> {
  const token = toB64url(randomBytes(16));
  const hash = toB64url(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(await inviteRedeem(token)) as BufferSource)));
  const ts = Date.now();
  const nonce = toB64url(randomBytes(16));
  const r = await api('invite', { by: by.pub, hash, ts, nonce, sig: by.sign(adminSigningBytes(SK, 'invite', [hash], ts, nonce)) });
  if (r.status !== 201) throw new Error(`invite ${r.status}`);
  return token;
}

const rkeys = new Map<string, NonNullable<ReturnType<typeof parseRkey>>>();

/** Sends a payload the way an app does: the recipient's published key, sealed, signed, POSTed. */
async function peerSend(from: Peer, to: string, payload: Payload): Promise<{ status: number; env: Envelope }> {
  // The recipient's key is asked for once and kept, as an app does (asking is limited per minute).
  let r = rkeys.get(`${from.pub} ${to}`);
  if (!r) {
    const ts = Date.now();
    const k = await realFetch(`${BASE}/inbox/${to}/key`, {
      headers: { [H_FROM]: from.pub, [H_TS]: String(ts), [H_SIG]: from.sign(rkeyGetSigningBytes(to, from.pub, ts)), [MEMBER_HEADER]: from.cert, Origin: BASE },
    });
    const got = parseRkey(await k.json().catch(() => null));
    if (!got || !verify(to, got.sig, rkeySigningBytes(to, got.e, got.x, got.m)) || !rkeyUsable(got.e, Date.now())) throw new Error(`no usable key for ${to.slice(0, 8)} (${k.status})`);
    rkeys.set(`${from.pub} ${to}`, (r = got));
  }
  const e = from.envelope(to, r, payload);
  const res = await realFetch(`${BASE}/inbox/${to}/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', [MEMBER_HEADER]: from.cert, [PUSH_HEADER]: '0', Origin: BASE },
    body: JSON.stringify(e),
  });
  await res.arrayBuffer();
  return { status: res.status, env: e };
}

// ---------- the client ----------

const env = { ...process.env, CHA7_HOME: HOME, CHA7_PASSPHRASE: PASS, CHA7_KEYFILE: undefined, CHA7_DEBUG: '1' } as NodeJS.ProcessEnv;

interface Run {
  child: ChildProcess;
  out: string;
  err: string;
  code: number | null;
  done: Promise<number>;
  /** How long the process lived after its answer (its first output), in ms. */
  tail: number;
}
/** Every client process of this run. */
const runs: Run[] = [];
/** Starts `cha7 <args>` as a child process. */
function start(args: string[], stdin = ''): Run {
  const child = spawn(process.execPath, [DIST, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const r: Run = { child, out: '', err: '', code: null, done: Promise.resolve(0), tail: 0 };
  runs.push(r);
  let answered = 0;
  child.stdout!.on('data', (d) => ((answered ||= Date.now()), (r.out += d)));
  child.stderr!.on('data', (d) => (r.err += d));
  r.done = new Promise((resolve) =>
    child.on('close', (code) => {
      r.tail = answered ? Date.now() - answered : 0;
      resolve((r.code = code ?? -1));
    }),
  );
  child.stdin!.end(stdin);
  return r;
}
async function cha7(args: string[], stdin = ''): Promise<Run> {
  const r = start(args, stdin);
  await r.done;
  return r;
}
/** How often the client's connection came up (its debug lines; never message text). */
const onlines = (r: Run): number => r.err.split('tui status online').length - 1;
/** Ends a process the hard way: no handler runs, nothing is flushed. */
async function kill(r: Run): Promise<void> {
  if (r.code === null) r.child.kill('SIGKILL');
  await r.done;
}
/** What is in the error lines without the debug ones. */
const said = (r: Run): string => r.err.split('\n').filter((l) => !/^cha7: (tui status|ws |inbox|clock|unreachable|parked|refused|wait|open|close|hello|auth|connect|probe|drain|key)/.test(l)).join('\n');

type Db = typeof import('../web/src/lib/db.ts');
let copies = 0;
/** Reads a profile from its files, with the app's own database code (the client is not running). */
async function readProfile(name: string): Promise<{ contacts: Contact[]; messages: Message[]; deviceId: string }> {
  const p = pathsIn(join(HOME, `tui-${name}`), name);
  const account = await openAccount(p.account, PASS);
  const store = new SqliteIdb(p.db, account.dk);
  const g = globalThis as Record<string, unknown>;
  g.indexedDB = store.factory;
  g.IDBKeyRange = KeyRange;
  g.caches = undefined;
  try {
    const db = (await import(new URL(`../web/src/lib/db.ts?read${++copies}`, import.meta.url).href)) as Db;
    return { contacts: await db.listContacts(), messages: await db.listAllMessages(), deviceId: (await db.kvGet<string>('deviceId')) ?? '' };
  } finally {
    await store.close();
  }
}

/** Changes one of the app's own settings in a profile (the client is not running), as its Settings page would. */
async function setSetting(name: string, key: string, value: unknown): Promise<void> {
  const p = pathsIn(join(HOME, `tui-${name}`), name);
  const account = await openAccount(p.account, PASS);
  const store = new SqliteIdb(p.db, account.dk);
  const g = globalThis as Record<string, unknown>;
  g.indexedDB = store.factory;
  g.IDBKeyRange = KeyRange;
  g.caches = undefined;
  try {
    const db = (await import(new URL(`../web/src/lib/db.ts?set${++copies}`, import.meta.url).href)) as Db;
    await db.kvSet(key, value);
    await store.idle();
  } finally {
    await store.close();
  }
}

// ---------- a server that only turns devices away ----------

type Turn = 'bare' | 'forged' | 'signed';
let turn: Turn = 'bare';
let turned = 0;
let fake: Server | null = null;

/**
 * Answers plain requests as the real server does (passed on to it), and ends
 * every inbox socket with 4003, "another device forgot this one":
 *   bare     with nothing else
 *   forged   after a statement signed by a key that is not the account's
 *   signed   after the statement signed by the account's key (what the real server shows)
 */
function startFake(account: Peer): Promise<void> {
  const wss = new WebSocketServer({ noServer: true });
  const stranger = new Peer('Stranger');
  fake = createHttp((req, res) => {
    void realFetch(BASE + (req.url ?? '/'), { method: 'GET', headers: { Origin: BASE } }).then(
      async (r) => {
        const head: Record<string, string> = {};
        r.headers.forEach((v, k) => {
          if (!['content-encoding', 'content-length', 'transfer-encoding', 'connection'].includes(k)) head[k] = v;
        });
        res.writeHead(r.status, head);
        res.end(Buffer.from(await r.arrayBuffer()));
      },
      () => {
        res.writeHead(502);
        res.end();
      },
    );
  });
  fake.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      turned++;
      const device = new URL(req.url ?? '/', FAKE).searchParams.get('d') ?? '';
      const ts = Date.now();
      const signer = turn === 'signed' ? account : stranger;
      if (turn !== 'bare') ws.send(JSON.stringify({ t: 'unlinked', id: device, ts, sig: signer.sign(unlinkSigningBytes(account.pub, device, ts)) }));
      ws.close(4003, 'unlinked');
    });
  });
  return new Promise((resolve) => fake!.listen(FAKE_PORT, '127.0.0.1', () => resolve()));
}

/** A copy of a profile (the client is not running) that believes its server is the stand-in. */
async function copyProfile(from: string, to: string): Promise<void> {
  const a = pathsIn(join(HOME, `tui-${from}`), from);
  const b = pathsIn(join(HOME, `tui-${to}`), to);
  cpSync(a.dir, b.dir, { recursive: true });
  const account = await openAccount(a.account, PASS);
  rmSync(b.account);
  await writeAccount(b.account, PASS, { ...account, server: FAKE });
}

// ---------- the chat screen ----------

/** Every chat screen of this run. */
const screens: Term[] = [];
/** Starts `cha7 tui` (the chat screen) on the profile "screen" and waits until it is connected. */
async function screenOn(cols = 100, rows = 30, wait = true): Promise<Term> {
  const t = new Term(['tui', '--profile', 'screen'], env, cols, rows);
  screens.push(t);
  if (wait) await t.see(/cha7 \u00b7 online/, 30_000);
  return t;
}
/** Waits for the process to end by itself. -99: it did not. */
const ended = (t: Term, ms = 20_000): Promise<number> => Promise.race([t.done, sleep(ms).then(() => -99)]);
/** From the chat list: finds a chat by typing its name and opens it. */
async function openChat(t: Term, name: string): Promise<void> {
  await t.key(K.esc, name, K.enter);
}
/** Prints a screen (KEEP=1 or DUMP=1), for a look at it. */
function dump(t: Term, name: string): void {
  if (KEEP || process.env.DUMP === '1') console.log(`\n----- ${name} (${t.vt.cols}x${t.vt.rows}) -----\n${t.screen}\n-----`);
}

async function screenPart(A: Peer, B: Peer, a1In: Conn, bcIn: Conn, idA: ReturnType<typeof wrap>, firstDevice: string): Promise<void> {
  let a1 = a1In;
  let bc = bcIn;
  a1.got.length = 0;
  bc.got.length = 0;
  const readIds = (c: Conn): string[] => c.all((p) => p.t === 'receipt' && p.kind === 'read').flatMap((g) => (g.payload?.t === 'receipt' ? g.payload.ids : []));
  const fromB = async (text: string, extra: Partial<Extract<Payload, { t: 'text' }>> = {}) => {
    const r = await peerSend(B, A.pub, { t: 'text', text, name: B.name, ...extra });
    if (r.status !== 202) throw new Error(`send ${r.status}`);
    return r.env.id;
  };

  // A second terminal device, linked with a long history (more than the app shows at once).
  const now = Date.now();
  const history: Message[] = Array.from({ length: 260 }, (_, i) => ({
    peer: B.pub, id: toB64url(randomBytes(16)), ts: now - (400 - i) * 60_000, out: i % 3 === 0, text: `history ${String(i).padStart(3, '0')}`, status: i % 3 === 0 ? 'read' : 'seen',
  }));
  const rowB: Contact = { pub: B.pub, name: B.name, alias: '', status: 'accepted', added: now, lastTs: history[259].ts, lastText: 'history 259', lastOut: false, unread: 0 };
  const made = await createLink(idA, A.chain, [rowB], history, {});
  const linked = await cha7(['tui', 'link', made.link, '--profile', 'screen', '--json'], `${made.code}\n`);
  if (!check('a second terminal device is linked (profile "screen")', linked.code === 0 && JSON.parse(linked.out || '{}').online === true, `${linked.code} ${said(linked)}`)) return;
  const device = (await readProfile('screen')).deviceId;
  // Read receipts are off on a new device (the app's default, kept per device). Switched on here, so that a "read" that goes out too early would be seen.
  await setSetting('screen', 'readReceipts', true);
  const syncRead = () => a1.all((p) => p.t === 'sync' && p.op === 'read' && p.peer === B.pub).length;

  const piped = await cha7(['tui', '--profile', 'screen']);
  check('cha7 tui without a terminal: one plain sentence, exit 2, nothing drawn', piped.code === 2 && /needs a terminal/.test(said(piped)) && !piped.out.includes('\x1b'), `${piped.code} ${said(piped)}`);

  // -- Nothing is read before a key is pressed in the chat --
  let t = await screenOn();
  check('cha7 tui: the chat screen comes up, connected, with the chat list', (await t.see(/cha7 \u00b7 online/)) && (await t.see('Bob')) && t.vt.altOn && t.rawMode.join() === 'true', t.screen.slice(0, 300) + t.err.slice(-300));
  const m1 = await fromB('first for the screen');
  check('a message arrives: the list shows it as unread', (await t.see('first for the screen')) && (await t.see('(1)')) && (await t.see('1 unread')), t.screen);
  t.resize(96, 28);
  await t.key(K.down, K.up, K.down, K.focusIn);
  await sleep(1200);
  check('starting, resizing, moving through the list, the window getting the focus: no "read" goes out, to the sender or to my other device', readIds(bc).length === 0 && syncRead() === 0 && (await t.see('1 unread')), JSON.stringify(readIds(bc)));
  dump(t, 'the chat list, one unread');
  await openChat(t, 'Bob');
  check('Enter opens the chat (found by typing its name)', (await t.see('Unread messages')) && (await t.see(/Enter send/)), t.screen);
  check('... and that is a key press in it: now the sender gets "read", and my other device learns it', !!(await until(() => readIds(bc).includes(m1) && syncRead() === 1, 8000)), `${JSON.stringify(readIds(bc))} ${syncRead()}`);
  check('the list no longer counts it', await t.gone('1 unread'));

  // Older rows.
  let top = false;
  for (let i = 0; i < 90 && !top; i++) {
    await t.key(K.pageUp);
    top = t.screen.includes('history 000');
  }
  check('PageUp scrolls up; the earlier messages are loaded on the way (260 stored, 200 shown at first)', top, t.screen);
  let bottom = false;
  for (let i = 0; i < 120 && !bottom; i++) {
    await t.key(K.pageDown);
    bottom = /first for the screen *\n\u2500/.test(t.screen);
  }
  check('PageDown goes back to the newest', bottom, t.screen);

  // The window loses the focus: what comes now stays unread, with the line above it.
  await t.key(K.focusOut);
  const m2 = await fromB('second, while nobody looks');
  check('the chat is open but the window lost the focus: a new message is shown ...', await t.see('second, while nobody looks'));
  await sleep(1200);
  check('... as unread, under the "Unread messages" line, and no "read" goes out', !readIds(bc).includes(m2) && syncRead() === 1 && (await t.see('1 unread')) && (await t.see(/Unread messages[^a-z]+Bob[^a-z]+second, while nobody looks/)), `${JSON.stringify(readIds(bc))} ${syncRead()} ${t.screen}`);
  await t.key(K.focusIn);
  t.resize(100, 30);
  await sleep(1000);
  check('the focus coming back and a resize change nothing', !readIds(bc).includes(m2) && syncRead() === 1 && t.screen.includes('1 unread'));
  await t.key(K.right);
  check('the next key in the chat marks it read', !!(await until(() => readIds(bc).includes(m2) && syncRead() === 2, 8000)) && (await t.gone('1 unread')), `${JSON.stringify(readIds(bc))} ${syncRead()}`);

  // -- Send, reply, edit, react, delete for everyone, the timer --
  await t.line('hello from the terminal');
  const sent = await bc.take((p) => p.t === 'text' && p.text === 'hello from the terminal');
  check('typing and Enter sends', !!sent && (await t.see(/hello from the terminal/)), t.screen);
  check("the account's other device gets a copy", !!(await a1.take((p) => p.t === 'sync' && p.op === 'msg' && p.peer === B.pub, 8000)));
  check('the message shows as sent', await t.see(/sent|delivered/), t.screen);
  await t.key(K.up);
  check('Up from the box chooses the newest message (marked with ">")', await t.see(/> +\d\d.\d\d +hello from the terminal/), t.screen);
  await t.key(K.up);
  check('Up again: the one before', await t.see(/> +\d\d.\d\d +second, while nobody looks/), t.screen);
  await t.key('r');
  check('r: the box says what is answered', await t.see('Reply to Bob: second, while nobody looks'), t.screen);
  await t.line('an answer');
  const reply = await bc.take((p) => p.t === 'text' && p.text === 'an answer');
  check('the reply goes out with its quote', reply?.payload?.t === 'text' && reply.payload.reply?.id === m2, JSON.stringify(reply?.payload));
  check('and shows the quoted line above it', await t.see(/\u2502 Bob: second, while nobody looks/), t.screen);
  await t.key(K.up, 'e');
  check('e on my own message: the box holds its text', (await t.see('Editing your message')) && (await t.see('> an answer')), t.screen);
  await t.line(', made longer');
  const edit = await bc.take((p) => p.t === 'edit');
  check('Enter saves the edit; the contact gets it', edit?.payload?.t === 'edit' && edit.payload.id === reply?.env.id && edit.payload.text === 'an answer, made longer', JSON.stringify(edit?.payload));
  check('the message is marked "edited"', (await t.see('an answer, made longer')) && (await t.see('edited')), t.screen);
  await t.key(K.up, K.up, K.up);
  check('three times Up: the contact\'s message', await t.see(/> +\d\d.\d\d +second, while nobody looks/), t.screen);
  await t.key('x');
  check('x asks which reaction', await t.see('React:'), t.screen);
  await t.key('2');
  const react = await bc.take((p) => p.t === 'react');
  check('a number sends it', react?.payload?.t === 'react' && react.payload.id === m2 && react.payload.e === REACTIONS[1], JSON.stringify(react?.payload));
  check('after the reaction the keyboard is back in the box', await t.see('Enter send'), t.screen);

  // -- A star: my other device follows, nobody else learns of it; one set or taken there shows here --
  {
    const starsOf = (c: Conn) => c.all((p) => p.t === 'star').flatMap((g) => (g.payload?.t === 'star' ? g.payload.stars : []));
    await t.key(K.up, K.up, K.up, 's');
    check('s stars the chosen message: the row says "starred"', await t.see(/second, while nobody looks[^\n]*(\n[^\n]*){0,2}starred/), t.screen);
    const told = await a1.take((p) => p.t === 'star', 8000);
    const item = told?.payload?.t === 'star' ? told.payload.stars : [];
    check("the account's other device is told: this chat, this message, on, with the time of the choice", item.length === 1 && item[0].p === B.pub && item[0].id === m2 && item[0].on === true && Math.abs(item[0].at - Date.now()) < 60_000, JSON.stringify(told?.payload));
    await sleep(600);
    check('the contact is told nothing of it', starsOf(bc).length === 0);
    // The other device takes the star away, later by its clock: it goes here too.
    await peerSend(A, A.pub, { t: 'star', stars: [{ p: B.pub, id: m2, at: Date.now() + 5, on: false }] });
    check('unstarred on the other device: the star goes here', await t.gone(/second, while nobody looks[^\n]*(\n[^\n]*){0,2}starred/, 8000), t.screen);
    // An older choice that arrives late changes nothing; a star for a message that is not here is passed over.
    await peerSend(A, A.pub, { t: 'star', stars: [{ p: B.pub, id: m2, at: Date.now() - 60_000, on: true }, { p: B.pub, id: toB64url(randomBytes(16)), at: Date.now(), on: true }] });
    await sleep(1200);
    check('an older star that arrives late does not bring it back', !/second, while nobody looks[^\n]*(\n[^\n]*){0,2}starred/.test(t.screen), t.screen);
    // Starred on the other device (a message this one received): shown here, and "s" takes it off again for both.
    await peerSend(A, A.pub, { t: 'star', stars: [{ p: B.pub, id: m1, at: Date.now() + 10, on: true }] });
    check('starred on the other device: shown here', await t.see(/first for the screen[^\n]*(\n[^\n]*)?starred/, 8000), t.screen);
    check('still nothing of it at the contact', starsOf(bc).length === 0);
  }

  // -- Any emoji as a reaction: /react for the chosen message; one from the contact that is not of the six shows --
  {
    const PARTY = String.fromCodePoint(0x1f389);
    const UNICORN = String.fromCodePoint(0x1f984);
    await t.key(K.up, K.up, K.up);
    await t.see(/> +\d\d.\d\d +second, while nobody looks/);
    await t.line('/react ' + PARTY);
    const other = await bc.take((p) => p.t === 'react' && p.e !== REACTIONS[1]);
    check('/react and an emoji: the contact gets it as my reaction to the chosen message', other?.payload?.t === 'react' && other.payload.id === m2 && other.payload.e === PARTY, JSON.stringify(other?.payload));
    const mine = await a1.take((p) => p.t === 'sync' && p.op === 'react' && p.e === PARTY, 8000);
    check('and my other device', mine?.payload?.t === 'sync' && mine.payload.op === 'react' && mine.payload.id === m2, JSON.stringify(mine?.payload));
    check('it shows under the message, in place of the one before', await t.see(new RegExp('second, while nobody looks[^\\n]*\\n[^\\n]*' + PARTY)), t.screen);
    // The contact reacts with an emoji that is not one of the six, in a spelling of its own; then with what is no emoji.
    await peerSend(B, A.pub, { t: 'react', id: m1, e: UNICORN });
    check('a reaction from the contact with any emoji shows', await t.see(new RegExp('first for the screen[^\\n]*\\n[^\\n]*' + UNICORN), 8000), t.screen);
    await peerSend(B, A.pub, { t: 'react', id: m1, e: 'lol' });
    await sleep(1200);
    check('a "reaction" that is a word is dropped: the emoji stays, the word is nowhere', new RegExp('first for the screen[^\\n]*\\n[^\\n]*' + UNICORN).test(t.screen) && !t.screen.includes('lol'), t.screen);
    await t.line('/react');
    const back = await bc.take((p) => p.t === 'react' && p.e === '');
    check('/react alone takes mine back', back?.payload?.t === 'react' && back.payload.id === m2, JSON.stringify(back?.payload));
  }
  await t.key(K.up, K.up, 'd');
  check('d on my own message asks: for me or for everyone', await t.see(/m: for me +e: for everyone/), t.screen);
  await t.key('e');
  check('for everyone asks once more, and wants Enter', await t.see('Delete for everyone? It can not be undone.  Enter: delete for everyone'), t.screen);
  await t.key('y');
  await sleep(900);
  check('y is no answer: the question is taken back, nothing is deleted', bc.all((p) => p.t === 'delete').length === 0 && (await t.see('Cancelled')), t.screen);
  await t.key('d', 'e');
  await t.see('Delete for everyone? It can not be undone.');
  await sleep(800);
  await t.key(K.enter);
  const del = await bc.take((p) => p.t === 'delete');
  check('d, e, Enter deletes it for everyone', del?.payload?.t === 'delete' && del.payload.id === sent?.env.id && (await t.see('You deleted this message')), JSON.stringify(del?.payload));
  await t.line('/receipts');
  check('/receipts says the state of the app\'s own setting on this device', await t.see('Read receipts: on.'), t.screen);
  await t.line('/timer 1d');
  const timer = await bc.take((p) => p.t === 'timer');
  check('/timer 1d sets disappearing messages; the contact is told, the top line shows it', timer?.payload?.t === 'timer' && timer.payload.ttl === 86_400 && (await t.see('timer 1 day')), JSON.stringify(timer?.payload));
  await t.line('/timer off');
  check('/timer off', !!(await bc.take((p) => p.t === 'timer' && p.ttl === 0)) && (await t.gone('timer 1 day')));

  // -- Forward, a message for later, a reminder, a note's checklist --
  {
    await fromB('please pass this on');
    await t.see('please pass this on');
    await t.key(K.up, 'f');
    check('f: a list of chats to forward to', await t.see('Forward to'), t.screen);
    await t.key('Bob');
    await sleep(700);
    await t.key(K.enter);
    await t.see('Forward this message to Bob?');
    await sleep(700);
    check('nothing is forwarded before the Enter', bc.all((p) => p.t === 'text' && p.text === 'please pass this on').length === 0);
    await t.key(K.enter);
    const fwd = await bc.take((p) => p.t === 'text' && p.text === 'please pass this on');
    check('Enter forwards it', fwd?.payload?.t === 'text' && (await t.see('Forwarded to Bob')), JSON.stringify(fwd?.payload));

    await t.line('/later in 3 days');
    check('/later: a line for the message', await t.see('Your server keeps it, encrypted'), t.screen);
    await sleep(700);
    await t.line('happy new week');
    check('Enter schedules it with the server', (await t.see('Scheduled: it is sent')) && (await t.see('One message is scheduled')), t.screen);
    await t.line('/scheduled');
    check('/scheduled lists it', await t.see(/Bob +happy new week/), t.screen);
    await sleep(700);
    await t.key(K.enter);
    await t.see('s: send it now');
    await t.key('d');
    await t.see('It is not sent then');
    await sleep(700);
    await t.key(K.enter);
    check('d, Enter: the server gives it up', await t.see('Deleted: it will not be sent'), t.screen);
    await t.key(K.esc);
    check('the contact got nothing of it', bc.all((p) => p.t === 'text' && p.text === 'happy new week').length === 0 && (await t.gone('One message is scheduled')), t.screen);

    await t.key(K.up);
    await t.line('/remind in 2 days');
    check('/remind for the chosen message: the row says when', (await t.see('Reminder set for')) && (await t.see(/reminder \w/)), t.screen);
    await t.line('/reminders');
    check('/reminders lists it, with its message', await t.see(/please pass this on/), t.screen);
    await sleep(700);
    await t.key(K.enter);
    await t.see('r: remove the reminder');
    await t.key('r');
    await t.see('Remove the reminder');
    await sleep(700);
    await t.key(K.enter);
    check('r, Enter removes it', await t.see('No reminder is set'), t.screen);
    await t.key(K.esc);

    await openChat(t, 'Notes');
    await t.see(/Enter send/);
    await t.key('Pack', '\n', '- [ ] tent', '\n', '- [ ] stove');
    await sleep(700);
    await t.key(K.enter);
    check('a checklist in my notes', await t.see('[ ] stove'), t.screen);
    await t.key(K.up, 'v');
    await t.see('Space ticks it');
    await sleep(900);
    await t.key(K.down);
    await t.key(' ');
    check('v, Down, Space: the second task is ticked, the first is not', (await t.see('[x] stove')) && t.screen.includes('[ ] tent'), t.screen);
    const ticked = await a1.take((p) => p.t === 'sync' && JSON.stringify(p).includes('- [x] stove'), 8000);
    check('my other device gets it', !!ticked);
    await t.key(K.esc, K.esc);
    await openChat(t, 'Bob');
    await t.see(/Enter send/);
    await t.key(K.right);
  }

  // -- What other people control never reaches the terminal as anything but letters --
  await fromB('evil \x1b]0;TITLE\x07\x1b[2J\x1b[?1049l\x9b31m \u202Etxt.exe e' + '\u0301'.repeat(40) + ' \u05e9\u05dc\u05d5\u05dd end of evil');
  check('a message full of escape sequences is shown as plain letters', (await t.see('\u05e9\u05dc\u05d5\u05dd end of')) && t.foreign() === '' && t.vt.altOn, t.foreign());
  await t.key(K.right);
  dump(t, 'a chat, wide');

  // -- A paste never sends itself --
  await t.key('\x1b[200~pasted one\rpasted two\r\x1b[201~');
  await t.key('typed one\rtyped two\r');
  await sleep(600);
  check('a paste with line breaks lands in the box; so does text that arrives in one piece without paste marks', (await t.see('pasted one')) && (await t.see('typed two')) && bc.all((p) => p.t === 'text' && /pasted|typed/.test(p.text)).length === 0, t.screen);
  dump(t, 'the box with a paste');

  // -- A group --
  const grp = B.group('Screen Group', 1, [B.pub, A.pub]);
  await peerSend(B, A.pub, { t: 'gstate', state: grp, names: {} });
  await fromB('hello group', { g: grp.id });
  await t.key(K.esc);
  check('Esc goes to the chat list; the group is there', await t.see('# Screen Group'), t.screen);
  await openChat(t, 'Screen');
  if (await t.see('/join', 1500)) {
    dump(t, 'an invitation to a group');
    await t.line('/join');
  }
  check('the group opens; its message names the sender', (await t.see('hello group')) && (await t.see('2 members')), t.screen);
  await t.line('hi group');
  const gsent = await bc.take((p) => p.t === 'text' && p.text === 'hi group');
  check('a message to the group goes to its member', gsent?.payload?.t === 'text' && gsent.payload.g === grp.id, JSON.stringify(gsent?.payload));
  await t.line('/members');
  check('/members lists who is in it', (await t.see(/Bob +\(owner\)/)) && (await t.see('(you)')), t.screen);
  dump(t, 'group members');
  await t.key(K.esc);
  dump(t, 'a group');

  // -- A message request --
  const C = new Peer('Carol');
  {
    const secret = await inviteRedeem(await invite(A));
    const ts = Date.now();
    const j = await api('join', { kind: 'invite', secret, pub: C.pub, ts, sig: C.sign(joinSigningBytes(SK, 'invite', secret, C.pub, ts)) });
    C.cert = j.json?.cert ?? '';
  }
  const cc = await online(C);
  await peerSend(C, A.pub, { t: 'text', text: 'hi, this is Carol', name: C.name });
  await t.key(K.esc, K.esc);
  check('someone who is not a contact writes: listed apart, under "Requests", marked with "?"', (await t.see(/Requests \u00b7 not in your contacts/)) && (await t.see('? Carol')), t.screen);
  dump(t, 'the list with a request');
  await openChat(t, 'Carol');
  check('the open request says so in capitals and names the choices', (await t.see('NOT IN YOUR CONTACTS')) && (await t.see('/accept')) && (await t.see('/decline')), t.screen);
  dump(t, 'a request');
  await t.line('too early');
  check('writing to a request is refused until it is answered', (await t.see(/Answer with \/accept/)) && cc.all((p) => p.t === 'text').length === 0, t.screen);
  await t.key(K.ctrlU);
  await t.line('/accept');
  check('/accept: a contact now, on the other device too', (await t.gone('NOT IN YOUR CONTACTS')) && !!(await a1.take((p) => p.t === 'sync' && p.op === 'contact' && p.peer === C.pub && p.status === 'accepted', 8000)), t.screen);
  await t.line('welcome, Carol');
  check('and can be written to', !!(await cc.take((p) => p.t === 'text' && p.text === 'welcome, Carol')), t.screen);

  // -- The help page, a narrow terminal, a tiny one --
  await t.line('/help');
  check('/help: the keys and commands', (await t.see('keys and commands')) && (await t.see('Ctrl+J')), t.screen);
  await t.key(K.esc);
  t.resize(60, 20);
  check('narrow: the chat alone', (await t.see('welcome, Carol')) && (await t.gone('# Screen Group')), t.screen);
  dump(t, 'a chat, narrow');
  await t.key(K.esc);
  check('Esc: the list alone', (await t.see('# Screen Group')) && (await t.gone('Enter send')), t.screen);
  dump(t, 'the list, narrow');
  t.resize(20, 5);
  check('too small: says so', await t.see('Too small'), t.screen);
  t.resize(100, 30);
  check('and back', await t.see('# Screen Group'), t.screen);

  // -- Leaving: Ctrl+C twice; the terminal is the shell's again; the draft is kept --
  await t.key(K.ctrlC);
  check('Ctrl+C once: nothing is lost, the bottom line says how to quit', (await t.see('Press Ctrl+C again to quit')) && t.code === null, t.screen);
  await t.key(K.ctrlC);
  check('Ctrl+C again: the program ends by itself (exit 0)', (await ended(t)) === 0, `${t.code} ${t.err.slice(-300)}`);
  check('the terminal is given back: main screen, cursor, paste and focus reports off, raw mode off, nothing of the chats left', t.restored() === '', t.restored());
  check('only the screen\'s own sequences ever reached the terminal, and no line ran past its edge', t.foreign() === '' && t.vt.overflow === 0, `${t.foreign()} overflow ${t.vt.overflow}`);

  t = await screenOn();
  await openChat(t, 'Bob');
  check('started again: what was typed and never sent is back in the box (the draft)', (await t.see('pasted one')) && (await t.see('typed two')), t.screen);
  await t.key(K.backspace, K.ctrlU, K.backspace, K.ctrlU, K.backspace, K.ctrlU, K.backspace, K.ctrlU);
  await t.line('/quit');
  check('/quit ends it (exit 0), the terminal is given back', (await ended(t)) === 0 && t.restored() === '', `${t.code} ${t.restored()}`);

  // -- An exception, a polite stop --
  t = await screenOn();
  await openChat(t, 'Bob');
  await t.see('an answer, made longer');
  t.throwInside();
  check('an exception nobody caught: exit 1 with a plain line, the terminal is given back', (await ended(t)) === 1 && t.restored() === '' && /thrown by the test|unexpected error/.test(t.err), `${t.code} ${t.restored()} ${t.err.slice(-300)}`);
  t = await screenOn();
  await openChat(t, 'Bob');
  await t.see('an answer, made longer');
  t.signal('SIGTERM');
  check('SIGTERM: exit 143, the terminal is given back', (await ended(t)) === 143 && t.restored() === '', `${t.code} ${t.restored()}`);

  // -- Written while offline: kept, said on quitting, sent the next time --
  t = await screenOn();
  await openChat(t, 'Bob');
  await sleep(300);
  check('the draft is gone once the box was emptied', (await t.see('an answer, made longer')) && !t.screen.includes('pasted one'), t.screen);
  await stopServer();
  check('the server stops: the top line says OFFLINE', await t.see(/cha7 \u00b7 (OFFLINE|connecting)/, 30_000), t.screen);
  await t.line('written while offline');
  check('a message written now waits', await t.see(/waiting for connection|sending/), t.screen);
  dump(t, 'offline, one message waiting');
  await t.line('/quit');
  check('quitting says that one message is not sent yet and is kept (exit 0)', (await ended(t)) === 0 && /1 message is not sent yet/.test(t.err) && t.restored() === '', `${t.code} ${t.err.slice(-300)} ${t.restored()} ${t.screen}`);
  await t.kill();
  if (!check('the server starts again', await startServer(), `see ${join(TMP, 'server.log')}`)) return;
  a1 = await online(A, firstDevice);
  bc = await online(B, bc.device);
  t = await screenOn();
  const late = await bc.take((p) => p.t === 'text' && p.text === 'written while offline', 30_000);
  check('the next run sends it, once', !!late && (await sleep(1500), bc.all((p) => p.t === 'text' && p.text === 'written while offline').length === 0), JSON.stringify(late?.payload));

  // -- Killed: nothing is lost --
  await openChat(t, 'Bob');
  const k1 = await fromB('just before the kill');
  await t.see('just before the kill');
  await t.line('my last words');
  const lastWords = await bc.take((p) => p.t === 'text' && p.text === 'my last words');
  await t.kill();
  const after = await readProfile('screen');
  const rows = after.messages.filter((m) => m.peer === B.pub);
  const has = {
    'the message that came just before': rows.some((m) => m.id === k1 && m.text === 'just before the kill'),
    'the one sent just before': !!lastWords && rows.some((m) => m.id === lastWords.env.id && m.out),
    'the one written offline': rows.some((m) => m.id === late?.env.id),
    'all 260 old ones': history.every((h) => rows.some((m) => m.id === h.id)),
    'the edit': rows.some((m) => m.id === reply?.env.id && m.text === 'an answer, made longer'),
    'the delete': rows.some((m) => m.id === sent?.env.id && m.deleted),
  };
  check('killed (no handler ran): the profile opens, and everything received and sent is in it', Object.values(has).every(Boolean), `${rows.length} rows; missing: ${Object.entries(has).filter(([, ok]) => !ok).map(([k]) => k).join(', ')}`);
  check('the group, the accepted request and the timer change are there too', after.contacts.some((c) => c.pub === grp.id && !!c.group) && after.contacts.some((c) => c.pub === C.pub && c.status === 'accepted') && !after.contacts.find((c) => c.pub === B.pub)?.ttl);

  // -- Forgotten on another device while the screen is on --
  t = await screenOn();
  check('started again after the kill: no stale lock', t.screen.includes('online'), t.screen + t.err.slice(-300));
  await openChat(t, 'Bob');
  await t.see('my last words');
  const uts = Date.now();
  a1.send({ t: 'unlink', id: device, ts: uts, sig: A.sign(unlinkSigningBytes(A.pub, device, uts)) });
  check('another device forgets this one: the screen closes, exit 1, a plain line says the data is deleted', (await ended(t, 30_000)) === 1 && /removed from the account on another device/.test(t.err) && /deleted/.test(t.err), `${t.code} ${t.err.slice(-400)}`);
  check('the terminal is given back, and the profile folder is gone', t.restored() === '' && !existsSync(join(HOME, 'tui-screen')), t.restored());
  for (const s of screens) await s.kill();
  const foreign = screens.map((s) => s.foreign()).filter(Boolean);
  check(`in all ${screens.length} runs of the screen nothing but its own sequences reached the terminal`, foreign.length === 0, foreign.join(' | '));
  cc.ws.close();
}

// ---------- files and search ----------

/** Where the client saves files in this test (never the real Downloads folder). */
const DL = join(TMP, 'downloads');
/** What the client would have started (cli/test/tty-preload.mjs records it; nothing is ever started). */
const STARTS = join(TMP, 'starts.log');
const fenv = { ...env, CHA7_DOWNLOADS: DL, CHA7_TEST_STARTS: STARTS } as NodeJS.ProcessEnv;
const OPEN_DIR = join(HOME, 'tui-files', 'open');

async function filesOn(cols = 118, rows = 34): Promise<Term> {
  const t = new Term(['tui', '--profile', 'files'], fenv, cols, rows);
  screens.push(t);
  await t.see(/cha7 \u00b7 online/, 30_000);
  return t;
}
const starts = (): { cmd: string; args: string[]; shell: unknown }[] => (existsSync(STARTS) ? readFileSync(STARTS, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const copiesLeft = (): string[] => (existsSync(OPEN_DIR) ? readdirSync(OPEN_DIR) : []);
const bytesOf = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, 'latin1'));
const holds = (b: Uint8Array | Buffer, s: string): boolean => Buffer.from(b.buffer, b.byteOffset, b.byteLength).includes(Buffer.from(s, 'latin1'));
const sameBytes = (a: Uint8Array | Buffer, b: Uint8Array | Buffer): boolean => Buffer.from(a.buffer, a.byteOffset, a.byteLength).equals(Buffer.from(b.buffer, b.byteOffset, b.byteLength));
/** A paste, as a path dragged into the window arrives. */
const pasted = (text: string): string => `\x1b[200~${text}\x1b[201~`;

/** Every file under a folder. */
function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesUnder(join(dir, e.name)) : [join(dir, e.name)]));
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), body.length + 4);
  return out;
}
/** A real PNG (8-bit RGB) with these pixels, and whatever else is put before its picture data. */
function makePng(w: number, h: number, raw: Buffer, extra: Buffer[] = []): Uint8Array {
  const head = Buffer.alloc(13);
  head.writeUInt32BE(w, 0);
  head.writeUInt32BE(h, 4);
  head.set([8, 2, 0, 0, 0], 8);
  return new Uint8Array(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pngChunk('IHDR', head), ...extra, pngChunk('IDAT', deflateSync(raw)), pngChunk('IEND', new Uint8Array(0))]));
}
/** The pixels of a PNG as stored (its IDAT parts, inflated), and its size. */
function readPng(b: Uint8Array): { w: number; h: number; raw: Buffer; types: string[] } {
  const buf = Buffer.from(b.buffer, b.byteOffset, b.byteLength);
  const idat: Buffer[] = [];
  const types: string[] = [];
  let w = 0;
  let h = 0;
  for (let o = 8; o + 12 <= buf.length; ) {
    const len = buf.readUInt32BE(o);
    const type = buf.toString('latin1', o + 4, o + 8);
    types.push(type);
    if (type === 'IHDR') {
      w = buf.readUInt32BE(o + 8);
      h = buf.readUInt32BE(o + 12);
    }
    if (type === 'IDAT') idat.push(buf.subarray(o + 8, o + 8 + len));
    o += 12 + len;
  }
  return { w, h, raw: inflateSync(Buffer.concat(idat)), types };
}
function pixels(w: number, h: number, seed: number): Buffer {
  const raw = Buffer.alloc(h * (1 + w * 3));
  let x = seed;
  for (let i = 0; i < raw.length; i++) raw[i] = i % (1 + w * 3) === 0 ? 0 : (x = (x * 1103515245 + 12345) >>> 0) >>> 24;
  return raw;
}

/** A test user uploads a file to someone's inbox and sends the message for it, as an app does. */
async function peerFile(from: Peer, to: string, bytes: Uint8Array, media: Omit<MediaPayload, 't' | 'name' | 'blob'>): Promise<string> {
  const ref = newBlobRef(bytes.length);
  const chunks = encryptChunks(ref, bytes);
  for (let i = 0; i < chunks.length; i++) {
    const body = chunks[i] as Uint8Array<ArrayBuffer>;
    const hash = toB64url(new Uint8Array(await crypto.subtle.digest('SHA-256', body)));
    const ts = Date.now();
    const res = await realFetch(`${BASE}/inbox/${to}/blob/${ref.id}/${i}?n=${chunks.length}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream', [H_FROM]: from.pub, [H_TS]: String(ts), [H_SIG]: from.sign(blobPutSigningBytes(to, ref.id, i, chunks.length, ts, hash)), [MEMBER_HEADER]: from.cert, Origin: BASE },
      body,
    });
    await res.arrayBuffer();
    if (res.status !== 202) throw new Error(`upload ${res.status}`);
  }
  const r = await peerSend(from, to, { t: 'media', name: from.name, blob: ref, ...media });
  if (r.status !== 202) throw new Error(`send ${r.status}`);
  return r.env.id;
}

/** A test user downloads and decrypts a file (from its own inbox, or a group file from the sender's). */
async function peerDownload(me: Peer, holder: string, ref: BlobRef): Promise<Uint8Array> {
  const key = fromB64url(ref.key)!;
  const prefix = fromB64url(ref.nb)!;
  const parts: Uint8Array[] = [];
  for (let i = 0; i < ref.n; i++) {
    const ts = Date.now();
    const nonce = toB64url(randomBytes(16));
    const res = await realFetch(`${BASE}/inbox/${holder}/blob/${ref.id}/${i}`, {
      headers: {
        [H_TS]: String(ts), [H_NONCE]: nonce, [H_SIG]: me.sign(blobGetSigningBytes(holder, ref.id, i, ts, nonce)), Origin: BASE,
        ...(holder !== me.pub ? { [H_FROM]: me.pub, [MEMBER_HEADER]: me.cert } : {}),
      },
    });
    if (!res.ok) throw new Error(`blob ${res.status}`);
    parts.push(xchacha20poly1305(key, chunkNonce(prefix, i), blobAD(ref.id, i, ref.n)).decrypt(new Uint8Array(await res.arrayBuffer())));
  }
  return new Uint8Array(Buffer.concat(parts));
}

async function filesPart(A: Peer, B: Peer, idA: ReturnType<typeof wrap>, firstDevice: string, bDevice: string): Promise<void> {
  const a1 = await online(A, firstDevice);
  const bc = await online(B, bDevice);
  mkdirSync(DL, { recursive: true });
  // The admin lets this server take files up to the protocol's own limit (10 MB is a new server's setting).
  {
    const set = JSON.stringify({ maxFileMB: 25 });
    const ts = Date.now();
    const nonce = toB64url(randomBytes(16));
    const r = await api('config', { by: A.pub, set, ts, nonce, sig: A.sign(adminSigningBytes(SK, 'config', [set], ts, nonce)) });
    if (!check('the admin sets the file limit of this local server to 25 MB', r.status === 200, `${r.status} ${r.text}`)) return;
  }
  const SRC = join(TMP, 'to send');
  mkdirSync(SRC, { recursive: true });
  const media = (c: Conn, match: (p: MediaPayload) => boolean, ms = 20_000) => c.take((p) => p.t === 'media' && match(p), ms).then((g) => (g?.payload?.t === 'media' ? g.payload : null));

  // A device with a long history: the message to find is far back.
  const now = Date.now();
  const history: Message[] = Array.from({ length: 420 }, (_, i) => ({
    peer: B.pub, id: toB64url(randomBytes(16)), ts: now - (600 - i) * 60_000, out: i % 3 === 0, text: i === 7 ? 'the heron-needle was seen here' : `older ${String(i).padStart(3, '0')}`, status: i % 3 === 0 ? 'read' : 'seen',
  }));
  const rowB: Contact = { pub: B.pub, name: B.name, alias: '', status: 'accepted', added: now, lastTs: history[419].ts, lastText: 'older 419', lastOut: false, unread: 0 };
  const made = await createLink(idA, A.chain, [rowB], history, {});
  const linked = await cha7(['tui', 'link', made.link, '--profile', 'files', '--json'], `${made.code}\n`);
  if (!check('a terminal device for the files is linked (profile "files")', linked.code === 0 && JSON.parse(linked.out || '{}').online === true, `${linked.code} ${said(linked)}`)) return;

  let t = await filesOn();
  await openChat(t, 'Bob');
  await t.see('older 419');

  // -- A file arrives and is saved --
  const doc = bytesOf('%PDF-1.7 PLAINTEXT-MARKER-IN-A-RECEIVED-FILE ' + 'lorem ipsum '.repeat(400));
  await peerFile(B, A.pub, doc, { kind: 'file', mime: FILE_MIME, fname: 'report-for-alice.pdf' });
  check('a file arrives: the chat names it and its size, and it loads by itself (the app\'s setting)', (await t.see(/\[File: report-for-alice\.pdf \u00b7 5 KB\]/)) && (await t.gone('Loading')), t.screen);
  dump(t, 'a file message');
  await t.key(K.up);
  check('on it, the bottom line offers "w save"', await t.see(/w save/), t.screen);
  await t.key('w');
  check('w asks first: name, size, folder, and that the copy is not encrypted', (await t.see('Save report-for-alice.pdf (5 KB) in')) && (await t.see('not encrypted')) && readdirSync(DL).length === 0, t.screen);
  dump(t, 'the question before saving');
  await sleep(700);
  await t.key(K.enter);
  check('Enter saves it; the full path is shown', await t.see('Saved:'), t.screen);
  const savedDoc = join(DL, 'report-for-alice.pdf');
  check('the saved file has the sender\'s bytes, exactly', existsSync(savedDoc) && sameBytes(readFileSync(savedDoc), doc), readdirSync(DL).join(','));
  if (process.platform === 'win32') check('it is marked as coming from the internet (Zone.Identifier, zone 3)', /ZoneId=3/.test(readFileSync(`${savedDoc}:Zone.Identifier`, 'latin1')));
  dump(t, 'after saving');
  await t.key(K.up, 'w');
  await t.see('Save report-for-alice.pdf');
  await sleep(700);
  await t.key(K.enter);
  check('saved once more: a second file, "report-for-alice (2).pdf"; the first is untouched', !!(await until(() => existsSync(join(DL, 'report-for-alice (2).pdf')), 8000)) && sameBytes(readFileSync(savedDoc), doc), readdirSync(DL).join(','));
  check('no temporary file is left in the folder', readdirSync(DL).every((n) => !n.includes('.part')), readdirSync(DL).join(','));

  // -- A photo arrives and is opened (the starter is a recorder: nothing opens) --
  const shot = makePng(40, 30, pixels(40, 30, 7));
  await peerFile(B, A.pub, shot, { kind: 'image', mime: 'image/png', w: 40, h: 30, caption: 'from the lake' });
  check('a photo arrives: its size in pixels and bytes, the caption under it', (await t.see(/\[Photo \u00b7 40 x 30 \u00b7 \d+ KB\]/)) && (await t.see('from the lake')) && (await t.gone('Loading')), t.screen);
  /** Chooses the newest message, asks to open it and says yes. */
  const openNewest = async (term: Term): Promise<boolean> => {
    await term.key(K.up, 'o');
    if (!(await term.see('Open this photo'))) return false;
    await sleep(700);
    await term.key(K.enter);
    return term.see('Opened a copy');
  };
  // (The line that says where the file was saved stays until a key is pressed a moment later.)
  await sleep(1700);
  await t.key(K.up);
  check('on a photo the bottom line offers save and open', await t.see(/w save \u00b7 o open/), t.screen);
  await t.key(K.esc);
  check('o, then Enter: a readable copy is made and the screen says where', await openNewest(t), t.screen);
  dump(t, 'after opening a photo');
  const copy = join(OPEN_DIR, 'photo-1.png');
  const wantCmd = process.platform === 'win32' ? join(process.env.SystemRoot || 'C:\\Windows', 'explorer.exe') : process.platform === 'darwin' ? '/usr/bin/open' : 'xdg-open';
  check('exactly one program would have been started: the system\'s own, with the copy\'s path and nothing else, without a shell', JSON.stringify(starts()) === JSON.stringify([{ cmd: wantCmd, args: [copy], shell: false }]), JSON.stringify(starts()));
  check('the copy is in the profile\'s private folder, under a neutral name, with the photo\'s bytes', existsSync(copy) && sameBytes(readFileSync(copy), shot), copiesLeft().join(','));
  await t.key(K.ctrlC);
  await sleep(150);
  await t.key(K.ctrlC);
  check('Ctrl+C twice: the program ends (0), the terminal is given back, the copy is deleted', (await ended(t)) === 0 && t.restored() === '' && copiesLeft().length === 0, `${t.code} ${t.restored()} ${copiesLeft().join(',')}`);

  t = await filesOn();
  await openChat(t, 'Bob');
  await t.see('from the lake');
  check('opened again in a new run', (await openNewest(t)) && copiesLeft().length === 1, t.screen);
  t.throwInside();
  check('an exception nobody catches: the program ends, the terminal is given back, the copy is deleted', (await ended(t)) !== 0 && t.restored() === '' && copiesLeft().length === 0, `${t.code} ${t.restored()} ${copiesLeft().join(',')}`);

  t = await filesOn();
  await openChat(t, 'Bob');
  await t.see('from the lake');
  await openNewest(t);
  await t.kill();
  check('killed (no handler runs): the copy is still there ...', copiesLeft().length === 1, copiesLeft().join(','));
  const st = await cha7(['tui', 'status', '--profile', 'files']);
  check('... and the next start deletes it: cha7 tui status', st.code === 0 && copiesLeft().length === 0, `${st.code} ${copiesLeft().join(',')} ${said(st)}`);

  t = await filesOn();
  await openChat(t, 'Bob');
  await t.see('from the lake');
  await openNewest(t);
  await t.kill();
  const waiter = start(['tui', 'status', '--wait', '10s', '--profile', 'files']);
  check('cha7 tui status --wait deletes a leftover copy too', copiesLeft().length === 1 ? !!(await until(() => copiesLeft().length === 0, 20_000)) : false, copiesLeft().join(','));
  await kill(waiter);

  t = await filesOn();
  await openChat(t, 'Bob');
  await t.see('from the lake');
  await openNewest(t);
  await t.kill();
  const no = await cha7(['tui', 'unlink', '--profile', 'files'], 'no\n');
  check('cha7 tui unlink, answered "no": nothing is unlinked, but the leftover copy is deleted', no.code === 2 && copiesLeft().length === 0 && existsSync(join(HOME, 'tui-files')), `${no.code} ${copiesLeft().join(',')} ${said(no)}`);

  // -- View once: never saved, never opened --
  t = await filesOn();
  await openChat(t, 'Bob');
  await t.see('from the lake');
  const startsBefore = starts().length;
  const dlBefore = readdirSync(DL).join(',');
  const onceShot = makePng(20, 20, pixels(20, 20, 99), [pngChunk('tEXt', bytesOf('Comment\0ONCE-MARKER-NEVER-ON-DISK'))]);
  await peerFile(B, A.pub, onceShot, { kind: 'image', mime: 'image/png', w: 20, h: 20, once: true });
  check('a view once photo arrives: shown closed', await t.see(/[Vv]iew once/), t.screen);
  dump(t, 'a view once message');
  await t.key(K.up);
  await sleep(300);
  check('on it neither save nor open is offered', !/w save|o open/.test(t.screen), t.screen);
  await t.key('w');
  check('w: refused in plain words', await t.see('A view once message is never saved or opened here'), t.screen);
  await sleep(1800);
  await t.key(K.enter);
  await sleep(1800);
  await t.key(K.up, 'o');
  await sleep(900);
  await t.key(K.enter);
  await sleep(1500);
  await t.key(K.esc);
  await t.key('/save ', pasted(DL));
  await sleep(200);
  await t.key(K.enter);
  await sleep(900);
  await t.key(K.enter);
  await sleep(900);
  await t.key(K.ctrlU);
  check('after w, o and /save on it: nothing was saved, nothing would have been started, no copy was made', readdirSync(DL).join(',') === dlBefore && starts().length === startsBefore && copiesLeft().length === 0, `${readdirSync(DL).join(',')} ${starts().length} ${copiesLeft().join(',')}`);
  const plain = [...filesUnder(HOME), ...filesUnder(DL)].filter((f) => holds(readFileSync(f), 'ONCE-MARKER-NEVER-ON-DISK'));
  check('its bytes are nowhere on the disk in readable form', plain.length === 0, plain.join(','));

  // -- Sending a file --
  const noteFile = join(SRC, 'notes to share.txt');
  const noteBytes = bytesOf('PLAINTEXT-MARKER-IN-A-SENT-FILE ' + 'some notes '.repeat(300));
  writeFileSync(noteFile, noteBytes);
  await t.key('/file ', pasted(`"${noteFile}"`));
  await sleep(200);
  await t.key(K.enter);
  check('/file with a path dragged in (quotes, spaces): it asks, naming the chat, the file and its size; nothing is sent yet', (await t.see('Send to Bob: file notes to share.txt')) && (await t.see('Enter sends')) && bc.all((p) => p.t === 'media').length === 0, t.screen);
  dump(t, 'the question before a file is sent');
  await sleep(700);
  await t.line('read this, please');
  const gotNote = await media(bc, (p) => p.fname === 'notes to share.txt');
  check('Enter sends it: the contact gets a file message with the name and the caption', gotNote?.kind === 'file' && gotNote.mime === FILE_MIME && gotNote.caption === 'read this, please', JSON.stringify({ ...gotNote, blob: 0 }));
  check('the contact decrypts it: the bytes are the file\'s', !!gotNote && sameBytes(await peerDownload(B, B.pub, gotNote.blob), noteBytes));
  check('my other device gets its copy', !!(await a1.take((p) => p.t === 'sync' && p.op === 'msg' && p.peer === B.pub, 10_000)));
  check('the chat shows it as sent', (await t.see('[File: notes to share.txt')) && (await t.see(/sent|delivered/)), t.screen);

  // A photo with hidden data.
  const px = pixels(64, 48, 3);
  const exif = Buffer.from([0x49, 0x49, 42, 0, 8, 0, 0, 0, 1, 0, 0x12, 0x01, 3, 0, 1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, ...Buffer.from('HIDDEN-GPS-48.8584N-2.2945E', 'latin1')]);
  const photo = join(SRC, 'IMG_2041 at home.png');
  const photoBytes = makePng(64, 48, px, [pngChunk('tEXt', bytesOf('Author\0HIDDEN-AUTHOR-NAME')), pngChunk('eXIf', exif), pngChunk('iTXt', bytesOf('XML:com.adobe.xmp\0\0\0\0\0<x:xmpmeta>HIDDEN-XMP</x:xmpmeta>'))]);
  writeFileSync(photo, Buffer.concat([photoBytes, Buffer.from('HIDDEN-TRAILER')]));
  await t.key('/file ', pasted(photo));
  await sleep(200);
  await t.key(K.enter);
  check('a photo: the question says its size, that hidden data was removed, and that its name is not sent', (await t.see('Send to Bob: photo IMG_2041 at home.png \u00b7 64 x 48')) && (await t.see('hidden data removed')) && (await t.see(/its name is\s+not sent/)), t.screen);
  dump(t, 'the question before a photo is sent');
  await sleep(700);
  await t.line('the garden');
  const gotPhoto = await media(bc, (p) => p.kind === 'image');
  check('the contact gets a photo: width and height set, no file name, the caption', gotPhoto?.mime === 'image/png' && gotPhoto.w === 64 && gotPhoto.h === 48 && gotPhoto.fname === undefined && gotPhoto.thumb === undefined && gotPhoto.caption === 'the garden' && gotPhoto.once === undefined, JSON.stringify({ ...gotPhoto, blob: 0 }));
  if (gotPhoto) {
    const at = await peerDownload(B, B.pub, gotPhoto.blob);
    const back = readPng(at);
    check('at the contact nothing of the hidden data is left (place, author, XMP, what followed the picture)', !holds(at, 'HIDDEN') && back.types.join(',') === 'IHDR,IDAT,IEND', back.types.join(','));
    check('and the picture is the same, pixel for pixel, at its full size', back.w === 64 && back.h === 48 && back.raw.equals(px));
  }
  check('the chat shows my photo with its size', await t.see(/\[Photo \u00b7 64 x 48/), t.screen);

  // A picture that can not be cleaned goes only as a plain file, after a clear yes.
  const heic = join(SRC, 'IMG_0001.HEIC');
  writeFileSync(heic, Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypheic', 'latin1'), Buffer.alloc(12), Buffer.from('HIDDEN-GPS-IN-HEIC')]));
  await t.key('/file ', pasted(heic));
  await sleep(200);
  await t.key(K.enter);
  check('a HEIC photo: not sent as a photo; the question says hidden data such as the place may be inside', (await t.see('Hidden data such as the place it was taken may be inside')) && (await t.see('y: yes, as a plain file')), t.screen);
  dump(t, 'a picture that can not be cleaned');
  await sleep(700);
  await t.key(K.enter);
  await sleep(1200);
  check('Enter is no answer to that: nothing is sent', bc.all((p) => p.t === 'media').length === 0 && !t.screen.includes('Send to Bob'), t.screen);

  // -- A file to a group --
  const grp = B.group('File Group', 1, [B.pub, A.pub]);
  await peerSend(B, A.pub, { t: 'gstate', state: grp, names: {} });
  await peerSend(B, A.pub, { t: 'text', text: 'hello file group', name: B.name, g: grp.id });
  await t.key(K.ctrlU, K.esc);
  await t.see('# File Group');
  await openChat(t, 'File Group');
  if (await t.see('/join', 1500)) await t.line('/join');
  await t.see('hello file group');
  await t.key('/file ', pasted(noteFile));
  await sleep(200);
  await t.key(K.enter);
  check('in a group the question names the group', await t.see('Send to # File Group: file notes to share.txt'), t.screen);
  await sleep(700);
  await t.key(K.enter);
  const gotGroup = await media(bc, (p) => p.g === grp.id);
  check('a file to a group: the member gets it, for the group, kept in my own inbox', gotGroup?.kind === 'file' && gotGroup.blob.at === A.pub && gotGroup.caption === undefined, JSON.stringify({ ...gotGroup, blob: gotGroup?.blob.at }));
  check('the member decrypts it from there', !!gotGroup && sameBytes(await peerDownload(B, A.pub, gotGroup.blob), noteBytes));

  // -- An upload is stopped --
  await t.key(K.esc);
  await openChat(t, 'Bob');
  await t.see('the garden');
  const big = join(SRC, 'big-stopped.bin');
  const bigBytes = new Uint8Array(nodeRandom(24 * 1024 * 1024));
  writeFileSync(big, bigBytes);
  await t.key('/file ', pasted(big));
  await sleep(200);
  await t.key(K.enter);
  await t.see('Send to Bob: file big-stopped.bin');
  await sleep(700);
  // (A slow line: 24 MB would take a quarter of a minute.)
  line.up = 1_500_000;
  await t.key(K.enter);
  const inChat = await t.see('[File: big-stopped.bin \u00b7 24.0 MB]', 8000);
  await t.key(K.up);
  const offered = await t.see('d delete (stops the upload)', 3000);
  dump(t, 'an upload that runs');
  check('a 24 MB file is on its way: the chat shows it, and on it the bottom line offers "d delete (stops the upload)"', inChat && offered, t.screen);
  await t.key('d');
  const askedStop = await t.see(/Delete/);
  await t.key('m');
  await sleep(650);
  await t.key(K.enter);
  check('d, m, Enter: the message is gone from the chat', askedStop && (await t.gone('big-stopped.bin')), t.screen);
  line.up = 0;
  await sleep(8000);
  check('and the contact never gets it: the upload was stopped', bc.all((p) => p.t === 'media').length === 0, JSON.stringify(bc.all((p) => p.t === 'media').map((g) => (g.payload?.t === 'media' ? g.payload.fname : ''))));

  // -- Killed during an upload --
  const big2 = join(SRC, 'big-killed.bin');
  const big2Bytes = new Uint8Array(nodeRandom(12 * 1024 * 1024));
  writeFileSync(big2, big2Bytes);
  await t.key('/file ', pasted(big2));
  await sleep(200);
  await t.key(K.enter);
  await t.see('Send to Bob: file big-killed.bin');
  await sleep(700);
  line.up = 1_000_000;
  await t.key(K.enter);
  await t.see('[File: big-killed.bin');
  // (A sixth of it is on the server when the program is killed.)
  await sleep(2000);
  await t.kill();
  line.up = 0;
  const early = bc.all((p) => p.t === 'media' && p.fname === 'big-killed.bin').length;
  note(`killed ${early ? 'after' : 'before'} the message for the file went out`);
  t = await filesOn();
  const gotBig = await media(bc, (p) => p.fname === 'big-killed.bin', 90_000);
  check('killed during an upload, started again: sending goes on by itself and the contact gets the file', !!gotBig, t.screen);
  check('whole, and exactly once', !!gotBig && sameBytes(await peerDownload(B, B.pub, gotBig.blob), big2Bytes) && bc.all((p) => p.t === 'media' && p.fname === 'big-killed.bin').length === 0);

  // -- Killed during a download --
  const large = new Uint8Array(nodeRandom(20 * 1024 * 1024));
  await openChat(t, 'Bob');
  await t.see('big-killed.bin');
  const largeAt = peerFile(B, A.pub, large, { kind: 'file', mime: FILE_MIME, fname: 'large-from-bob.bin' });
  await largeAt;
  line.down = 2_000_000;
  const sawLoading = await t.see(/large-from-bob\.bin \u00b7 20\.0 MB\] Loading/, 20_000);
  await sleep(2000);
  await t.kill();
  line.down = 0;
  check('a large file starts to load ("Loading…"), and the program is killed', sawLoading, t.screen);
  t = await filesOn();
  await openChat(t, 'Bob');
  check('started again: the file loads by itself', (await t.see('[File: large-from-bob.bin \u00b7 20.0 MB]', 30_000)) && (await t.gone(/large-from-bob\.bin \u00b7 20\.0 MB\] \S/, 90_000)), t.screen);
  await t.key(K.up, 'w');
  await t.see('Save large-from-bob.bin');
  await sleep(700);
  await t.key(K.enter);
  await t.see('Saved:', 30_000);
  check('saved: all 20 MB, byte for byte', existsSync(join(DL, 'large-from-bob.bin')) && sameBytes(readFileSync(join(DL, 'large-from-bob.bin')), large));

  // -- Search: a message far back, and an answer to it --
  await t.line('/find heron-needle');
  check('/find in the chat: one result, with the day and the hit in brackets', (await t.see('Search in Bob: heron-needle \u00b7 1 found')) && (await t.see('the [heron-needle] was seen here')), t.screen);
  dump(t, 'search results');
  await t.key(K.enter);
  check('Enter opens the chat at that message, 400 messages back (it was not loaded)', (await t.see(/> +\d\d.\d\d +the heron-needle was seen here/)) && (await t.see('older 008')) && (await t.see('Esc back to the search results')), t.screen);
  dump(t, 'the chat at a found message');
  await t.key('r');
  check('r answers it', await t.see('Reply to Bob: the heron-needle was seen here'), t.screen);
  await t.line('found you, far back');
  const answer = await bc.take((p) => p.t === 'text' && p.text === 'found you, far back');
  check('the answer goes out with the quote of the found message', answer?.payload?.t === 'text' && answer.payload.reply?.id === history[7].id, JSON.stringify(answer?.payload));
  check('after sending, the chat is at its newest messages again: the answer, and the file above it', (await t.see('found you, far back')) && (await t.see('large-from-bob.bin')) && (await t.gone('Newer messages follow')), t.screen);
  await t.key(K.esc);
  check('Esc from the box: the search results again', await t.see('Search in Bob: heron-needle'), t.screen);
  await t.key(K.esc);
  check('Esc again: the chat, where the search was started', (await t.gone('Search in Bob')) && (await t.see('Enter send')), t.screen);
  await t.key(K.esc);
  await t.see('letters find a chat');
  await t.key('/hello file');
  await sleep(200);
  await t.key(K.enter);
  check('from the chat list, /words searches all chats: the result names its chat', (await t.see('Search in all chats: hello file')) && (await t.see(/File Group.*\[hello file\] group/)), t.screen);
  dump(t, 'search results from the chat list');
  await t.key(K.esc);
  await t.key(K.ctrlC);
  await sleep(150);
  await t.key(K.ctrlC);
  check('the screen ends', (await ended(t)) === 0 && t.restored() === '', `${t.code} ${t.restored()}`);

  // -- At rest --
  const profile = filesUnder(join(HOME, 'tui-files'));
  const readable = ['PLAINTEXT-MARKER-IN-A-RECEIVED-FILE', 'PLAINTEXT-MARKER-IN-A-SENT-FILE', 'report-for-alice', 'notes to share', 'large-from-bob', 'IMG_2041', 'heron-needle', 'HIDDEN'].filter((s) => profile.some((f) => holds(readFileSync(f), s)));
  check(`at rest: in the profile's ${profile.length} files no file content, file name or message text is readable`, profile.length > 0 && readable.length === 0, readable.join(', '));
  const stored = await readProfile('files');
  const kept = stored.messages.filter((m) => m.media);
  check('the profile holds the files (sealed): the received ones and my own', kept.some((m) => m.media?.fname === 'report-for-alice.pdf' && m.media.have) && kept.some((m) => m.out && m.media?.fname === 'big-killed.bin') && !kept.some((m) => m.media?.fname === 'big-stopped.bin'), kept.map((m) => m.media?.fname ?? m.media?.kind).join(','));

  const foreign = screens.map((s) => s.foreign()).filter(Boolean);
  check('nothing but the screen\'s own sequences reached the terminal (file names and paths included)', foreign.length === 0, foreign.join(' | '));
  const all = starts();
  check(`in the whole part only the photo was ever handed to a program (${all.length} times, always the system's opener with one path in the profile's folder)`, all.length >= 4 && all.every((s) => s.cmd === wantCmd && s.args.length === 1 && s.args[0].startsWith(OPEN_DIR) && s.shell === false), JSON.stringify(all));

  // -- Unlink deletes everything, a leftover copy too --
  mkdirSync(OPEN_DIR, { recursive: true });
  writeFileSync(join(OPEN_DIR, 'photo-9.png'), shot);
  const un = await cha7(['tui', 'unlink', '--profile', 'files'], 'yes\n');
  check('cha7 tui unlink: the profile folder is gone, the copy with it', un.code === 0 && !existsSync(join(HOME, 'tui-files')), `${un.code} ${said(un)}`);
  a1.ws.close();
}

/** The debug lines of every client process (they name errors, never message text). */
function noTrouble(): void {
  const all = [...runs, ...screens];
  const trouble = all.flatMap((r) => r.err.split('\n').filter((l) => /unhandled|database connection lost|Assertion failed|Warning/i.test(l)).map((l) => `${l}  [cha7 ${r.child.spawnargs.slice(r.child.spawnargs.indexOf(DIST) + 1).join(' ')}]`));
  check(`none of the ${all.length} client processes reported an error nobody handled`, trouble.length === 0, [...new Set(trouble)].join(' | '));
}

// ---------- the run ----------

async function main(): Promise<void> {
  if (!existsSync(DIST) || !existsSync(join(dirname(DIST), 'cha7-tui.mjs'))) return void check('cli/dist is built (npm run build:cli)', false);
  if (!existsSync(join(ROOT, 'web', 'dist', 'index.html'))) return void check('the app is built (npm run build)', false);
  for (const port of [PORT, SERVER_PORT, INSPECTOR, FAKE_PORT]) {
    if (!(await portFree(port))) return void check(`port ${port} is free`, false, 'something else listens there: not touched');
  }
  mkdirSync(HOME, { recursive: true });
  if (!check('the local server starts', await startServer(), `see ${join(TMP, 'server.log')}`)) return;
  SK = ((await (await realFetch(`${BASE}/api/instance?n=`)).json()) as { key: string }).key;

  // ---- 1. An account with one device, and a contact ----
  const A = new Peer('Alice');
  const ts = Date.now();
  const boot = await api('bootstrap', { kind: 'bootstrap', secret: BOOTSTRAP, pub: A.pub, ts, sig: A.sign(joinSigningBytes(SK, 'bootstrap', BOOTSTRAP, A.pub, ts)) });
  if (!check('the account joins; its first device is online', boot.status === 200 && typeof boot.json?.cert === 'string', `${boot.status} ${boot.text}`)) return;
  A.cert = boot.json.cert;
  let a1 = await online(A);
  const firstDevice = a1.device;
  const B = new Peer('Bob');
  {
    const secret = await inviteRedeem(await invite(A));
    const t = Date.now();
    const j = await api('join', { kind: 'invite', secret, pub: B.pub, ts: t, sig: B.sign(joinSigningBytes(SK, 'invite', secret, B.pub, t)) });
    B.cert = j.json?.cert ?? '';
    if (!check('a contact joins with an invite', j.status === 200, `${j.status} ${j.text}`)) return;
  }
  let bc = await online(B);
  a1.send({ t: 'contact', pub: B.pub, state: 'accepted' });
  bc.send({ t: 'contact', pub: A.pub, state: 'accepted' });
  const old = await peerSend(B, A.pub, { t: 'text', text: 'before the link', name: B.name });
  check('the contact writes before the link; the first device has it', old.status === 202 && !!(await a1.take((p) => p.t === 'text' && p.text === 'before the link')));

  // ---- 2. cha7 tui link ----
  // The first device's side is the app's own createLink (its requests: this server, as a page there would make them).
  const g = globalThis as Record<string, unknown>;
  g.location = { origin: BASE, protocol: 'http:', host: `127.0.0.1:${PORT}`, href: `${BASE}/` };
  g.fetch = (input: unknown, init: RequestInit = {}) => {
    const headers = new Headers(init.headers ?? {});
    headers.set('Origin', BASE);
    return realFetch(typeof input === 'string' && input.startsWith('/') ? BASE + input : (input as string), { ...init, headers });
  };
  const now = Date.now();
  const idA = wrap({ v: 1, seed: A.seed, name: A.name, cert: A.cert, admin: true, created: now, backedUpAt: null });
  const rowB: Contact = { pub: B.pub, name: B.name, alias: '', status: 'accepted', added: now, lastTs: old.env.ts, lastText: 'before the link', lastOut: false, unread: 0 };
  const oldRow: Message = { peer: B.pub, id: old.env.id, ts: old.env.ts, out: false, text: 'before the link', status: 'seen' };
  const made = await createLink(idA, A.chain, [rowB], [oldRow], {});
  if (!check("the first device makes a link (the app's createLink)", /#link=/.test(made.link) && made.code.length === 8, made.link)) return;

  // A mistyped code first. The download (the link's one use) is kept, so the same command again needs no new link.
  const noCode = await cha7(['tui', 'link', made.link], 'ZZZZ9999\n');
  check('a wrong code: exit 1, no profile yet', noCode.code === 1 && /Wrong code/.test(said(noCode)) && !existsSync(join(HOME, 'tui-default', 'account.json')), `${noCode.code} ${said(noCode)}`);
  const linked = await cha7(['tui', 'link', made.link, '--json'], `${made.code}\n`);
  const lj = JSON.parse(linked.out || '{}');
  if (!check('cha7 tui link again with the right code: carries on with the kept download, links, comes online (exit 0)', linked.code === 0 && lj.ok === true && lj.online === true && lj.server === BASE && lj.profile === 'default', `${linked.code} ${linked.out} ${said(linked)}`)) return;
  check('it names itself "cha7 TUI on <system>"', lj.device === tuiDeviceName(process.platform) && /^cha7 TUI on /.test(lj.device), lj.device);
  check('the link brought the contact (chats: the contact and my notes)', lj.chats === 2, String(lj.chats));
  const afterLink = await readProfile('default');
  const tuiDevice = afterLink.deviceId;
  check('the profile holds the contact and the history from the link', afterLink.contacts.some((c) => c.pub === B.pub && c.status === 'accepted') && afterLink.messages.some((m) => m.id === old.env.id && m.text === 'before the link'));
  check('the first device is told a new device connected', !!(await until(() => a1.frames.find((f) => f.t === 'devseen' && f.id === tuiDevice), 5000)) && tuiDevice !== firstDevice);
  const named = await a1.take((p) => p.t === 'sync' && p.op === 'devname' && p.dev === tuiDevice, 8000);
  check("the account's other devices learn its name", named?.payload?.t === 'sync' && named.payload.op === 'devname' && named.payload.name === lj.device && named.payload.auto === true, JSON.stringify(named?.payload));
  const names = readdirSync(join(HOME, 'tui-default')).sort().join(' ');
  check('the profile folder: account.json and db.sqlite, nothing of the linking left', /^account\.json db\.sqlite( db\.sqlite-shm db\.sqlite-wal)?$/.test(names), names);
  const twice = await cha7(['tui', 'link', made.link, '--profile', 'second'], `${made.code}\n`);
  check('the link works once: a second device is refused, and no profile is left', twice.code === 1 && /used/.test(said(twice)) && !existsSync(join(HOME, 'tui-second')), `${twice.code} ${said(twice)}`);
  const again = await cha7(['tui', 'link', made.link], `${made.code}\n`);
  check('linking a profile that is linked: refused (exit 2)', again.code === 2 && /Already linked/.test(said(again)));

  // (PART=screen: only the chat screen's part, while working on it.)
  if (process.env.PART === 'screen') return screenPart(A, B, a1, bc, idA, firstDevice);
  // (PART=files: only the part about files and search.)
  if (process.env.PART === 'files') {
    await filesPart(A, B, idA, firstDevice, bc.device);
    return noTrouble();
  }

  // ---- 3. A new process; what waited comes in; nothing is marked read ----
  const w1 = await peerSend(B, A.pub, { t: 'text', text: 'while the client was closed', name: B.name });
  await a1.take((p) => p.t === 'text' && p.text === 'while the client was closed');
  const st = await cha7(['tui', 'status', '--wait', '4s']);
  check('cha7 tui status: a new process finds the account, connects, exit 0', st.code === 0 && /Online:  yes/.test(st.out) && st.out.includes(`Server:  ${BASE}`) && /Chats:   2/.test(st.out) && /Device:  cha7 TUI on /.test(st.out), `${st.code} ${st.out} ${said(st)}`);
  check('it connected once and was not turned away', onlines(st) === 1, st.err.slice(-600));
  check(`after its answer the process ends at once (${st.tail} ms), though it was online`, st.tail < 3000, `${st.tail} ms`);
  const afterStatus = await readProfile('default');
  const waited = afterStatus.messages.find((m) => m.id === w1.env.id);
  const bRow = afterStatus.contacts.find((c) => c.pub === B.pub);
  check('the message that waited on the server is stored', waited?.text === 'while the client was closed');
  check('nothing was marked read: the row is "received", the chat counts 1 unread', waited?.status === 'received' && bRow?.unread === 1, `${waited?.status} ${bRow?.unread}`);
  await sleep(1500);
  const reads = bc.all((p) => p.t === 'receipt' && (p.kind === 'read' || p.kind === 'opened'));
  check('the sender got no "read" receipt', reads.length === 0, JSON.stringify(reads.map((r) => r.payload)));
  check('the same device id after the restart', afterStatus.deviceId === tuiDevice && tuiDevice.length === 22);

  // ---- 4. Killed while messages come in ----
  // (Under the server's limit of sends per minute, so that every one of them is accepted.)
  const TOTAL = 40;
  const texts = Array.from({ length: TOTAL }, (_, i) => `burst ${i}`);
  let run = start(['tui', 'status', '--wait', '300s']);
  if (!check('a client that stays connected', !!(await until(() => onlines(run) === 1, 30_000)), run.err.slice(-600))) return;
  const sent: number[] = [];
  const burstSend = async (t: string) => void sent.push((await peerSend(B, A.pub, { t: 'text', text: t, name: B.name })).status);
  for (let i = 0; i < 12; i++) await burstSend(texts[i]);
  const flood = Promise.all(texts.slice(12, 30).map(burstSend));
  await sleep(120);
  await kill(run);
  await flood;
  for (let i = 30; i < TOTAL; i++) await burstSend(texts[i]);
  check(`the contact sends ${TOTAL} messages, the server accepts every one`, sent.length === TOTAL && sent.every((x) => x === 202), sent.filter((x) => x !== 202).join(','));
  const mid = await readProfile('default');
  const have = mid.messages.filter((m) => m.text.startsWith('burst ')).length;
  const midB = mid.contacts.find((c) => c.pub === B.pub);
  check(`killed in the middle (no handler ran): ${have} of ${TOTAL} were stored by then, and the files open`, have > 0 && have < TOTAL, String(have));
  check('what is stored is whole: the unread count is exactly the stored unread rows', midB?.unread === 1 + have, `${midB?.unread} vs ${1 + have}`);
  const second = await cha7(['tui', 'status', '--wait', '6s']);
  check('started again after the kill: no stale lock, online, exit 0', second.code === 0 && /Online:  yes/.test(second.out), `${second.code} ${second.out} ${said(second)}`);
  const full = await readProfile('default');
  const burst = full.messages.filter((m) => m.text.startsWith('burst '));
  check(`nothing lost: all ${TOTAL} messages are there`, texts.every((t) => burst.some((m) => m.text === t)), `${burst.length}`);
  check('nothing doubled: each once, and the unread count is exact', burst.length === TOTAL && new Set(burst.map((m) => m.id)).size === TOTAL && full.contacts.find((c) => c.pub === B.pub)?.unread === 1 + TOTAL, `${burst.length} rows, unread ${full.contacts.find((c) => c.pub === B.pub)?.unread}`);
  bc.got.length = 0;
  a1.got.length = 0;

  // ---- 5. Turned away as "forgotten" without proof: nothing is deleted ----
  await startFake(A);
  for (const how of ['bare', 'forged'] as const) {
    turn = how;
    const name = `turned-${how}`;
    await copyProfile('default', name);
    const before = turned;
    const r = await cha7(['tui', 'status', '--profile', name]);
    check(`4003 ${how === 'bare' ? 'alone' : 'with a statement signed by another key'}: the client stops (exit 1) and says nothing was deleted`, r.code === 1 && turned > before && /Nothing was deleted/.test(said(r)), `${r.code} ${said(r)} (${turned - before} sockets)`);
    const kept = existsSync(join(HOME, `tui-${name}`, 'account.json')) ? await readProfile(name) : null;
    check('... and nothing was: the account, the chats and every message are still there', kept?.messages.length === full.messages.length && kept.contacts.length === full.contacts.length && kept.deviceId === tuiDevice, `${kept?.messages.length} of ${full.messages.length}`);
  }
  {
    // The same stand-in, the same close code, but the statement is the account's: now it counts.
    // (So the two cases above differ from a real "forget" in the signature alone.)
    turn = 'signed';
    await copyProfile('default', 'turned-signed');
    const r = await cha7(['tui', 'status', '--profile', 'turned-signed']);
    check("4003 with the account's signed statement: the client wipes that profile (exit 1)", r.code === 1 && /removed from the account/.test(said(r)) && /deleted/.test(said(r)) && !existsSync(join(HOME, 'tui-turned-signed')), `${r.code} ${said(r)}`);
  }
  await new Promise<void>((r) => fake!.close(() => r()));
  fake!.closeAllConnections();
  fake = null;

  // ---- 6. Staying connected: a group, an edit, a call, a lost connection ----
  run = start(['tui', 'status', '--wait', '300s']);
  if (!check('a client that stays connected (again)', !!(await until(() => onlines(run) === 1, 30_000)), run.err.slice(-600))) return;
  const busy = await cha7(['tui', 'status']);
  check('a second client on the same profile is refused while the first runs', busy.code === 1 && /in use by another cha7 tui/.test(said(busy)), `${busy.code} ${said(busy)}`);

  const grp = B.group('Smoke Group', 1, [B.pub, A.pub]);
  const gs = await peerSend(B, A.pub, { t: 'gstate', state: grp, names: {} });
  const gm = await peerSend(B, A.pub, { t: 'text', text: 'hello group', name: B.name, g: grp.id });
  const toEdit = await peerSend(B, A.pub, { t: 'text', text: 'before the edit', name: B.name });
  const ed = await peerSend(B, A.pub, { t: 'edit', id: toEdit.env.id, text: 'after the edit' });
  check('the contact sends a group state, a group message, a text and its edit', [gs, gm, toEdit, ed].every((x) => x.status === 202));

  // A call: the first device must get it (it rings there); the terminal must not answer for the account.
  const sid = toB64url(randomBytes(16));
  const sdp = 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\nc=IN IP4 0.0.0.0\r\n';
  const call = await peerSend(B, A.pub, { t: 'p2p', kind: 'call', sid, sdp });
  const rung = await a1.take((p) => p.t === 'p2p' && p.kind === 'call' && p.sid === sid);
  const ring = await peerSend(B, A.pub, { t: 'gcall', g: grp.id, kind: 'ring', sid: toB64url(randomBytes(16)) });
  const marker = await peerSend(B, A.pub, { t: 'text', text: 'after the call', name: B.name });
  check('the contact calls (1:1 and in the group); the first device gets the call', call.status === 202 && ring.status === 202 && !!rung && marker.status === 202);
  await sleep(4000);
  const answers = [...bc.all((p) => p.t === 'p2p' || p.t === 'gcall'), ...a1.all((p, e) => (p.t === 'p2p' || p.t === 'gcall') && e.from === A.pub)];
  check('the terminal leaves the call alone: no answer, no decline, no "busy", nothing to the other devices', answers.length === 0, JSON.stringify(answers.map((x) => x.payload)));

  // The server goes away and comes back (same data, same key).
  await stopServer();
  const dropped = await until(() => /tui status (offline|connecting)/.test(run.err.slice(run.err.indexOf('tui status online'))), 30_000);
  check('the server stops: the client notices and keeps running', !!dropped && run.code === null, run.err.slice(-400));
  if (!check('the server starts again', await startServer(), `see ${join(TMP, 'server.log')}`)) return;
  const back = await until(() => onlines(run) >= 2, 120_000);
  check('the client reconnects by itself', !!back && run.code === null, run.err.slice(-600));
  a1 = await online(A, firstDevice);
  bc = await online(B, bc.device);
  const late = await peerSend(B, A.pub, { t: 'text', text: 'after the reconnect', name: B.name });
  check('a message after the reconnect is accepted', late.status === 202);
  await sleep(3000);
  check('the client ran through all of it', run.code === null, `${run.code} ${said(run)}`);
  await kill(run);
  const end = await readProfile('default');
  const groupRow = end.contacts.find((c) => c.pub === grp.id);
  check('the group is there, with its message', !!groupRow?.group && end.messages.some((m) => m.peer === grp.id && m.text === 'hello group' && m.from === B.pub), JSON.stringify(groupRow?.group ?? null).slice(0, 200));
  const edited = end.messages.find((m) => m.id === toEdit.env.id);
  check('the edit changed the stored message', edited?.text === 'after the edit' && edited.edited !== undefined, JSON.stringify(edited));
  check('the message sent after the calls is there (the calls did not stop the client)', end.messages.some((m) => m.id === marker.env.id));
  const callRows = end.messages.filter((m) => m.peer === B.pub && !m.text.startsWith('burst ') && !['before the link', 'while the client was closed', 'after the edit', 'after the call', 'after the reconnect'].includes(m.text));
  check('the calls left no row in the chat (no "missed call" written by a device that could not ring)', callRows.length === 0, JSON.stringify(callRows));
  check('the message after the reconnect is there', end.messages.some((m) => m.id === late.env.id && m.text === 'after the reconnect'));
  check('still nothing marked read', end.contacts.find((c) => c.pub === B.pub)?.unread === 1 + TOTAL + 3 && end.messages.filter((m) => m.peer === B.pub && m.status === 'seen').length === 1, `${end.contacts.find((c) => c.pub === B.pub)?.unread}`);

  // ---- 7. Forgotten, with proof: wiped ----
  run = start(['tui', 'status', '--wait', '300s']);
  if (!check('a client that stays connected (once more)', !!(await until(() => onlines(run) === 1, 30_000)), run.err.slice(-600))) return;
  check('the profile is there', existsSync(join(HOME, 'tui-default', 'account.json')));
  const uts = Date.now();
  a1.send({ t: 'unlink', id: tuiDevice, ts: uts, sig: A.sign(unlinkSigningBytes(A.pub, tuiDevice, uts)) });
  const ended = await Promise.race([run.done, sleep(30_000).then(() => -99)]);
  check('another device forgets the terminal: the client ends by itself (exit 1) and says its data is deleted', ended === 1 && /removed from the account on another device/.test(said(run)) && /deleted/.test(said(run)), `${ended} ${said(run)}`);
  check('the profile folder is gone', !existsSync(join(HOME, 'tui-default')), existsSync(join(HOME, 'tui-default')) ? readdirSync(join(HOME, 'tui-default')).join(' ') : '');
  const gone = await cha7(['tui', 'status']);
  check('cha7 tui status afterwards: not linked (exit 2)', gone.code === 2 && /Not linked/.test(said(gone)), `${gone.code} ${said(gone)}`);
  await kill(run);

  // ---- 8. The chat screen ----
  await screenPart(A, B, a1, bc, idA, firstDevice);

  // ---- 9. Files and search ----
  await filesPart(A, B, idA, firstDevice, bc.device);

  noTrouble();
}

try {
  mkdirSync(TMP, { recursive: true });
  await main();
} catch (e) {
  check('the test ran through', false, e instanceof Error ? (e.stack ?? e.message) : String(e));
} finally {
  // (No client of this run is left behind, however the test ended.)
  for (const s of screens) await s.kill();
  for (const r of runs) await kill(r);
  if (fake) (fake as Server).close();
  await stopServer();
  const free = (await portFree(PORT)) && (await portFree(SERVER_PORT)) && (await portFree(INSPECTOR)) && (await portFree(FAKE_PORT));
  check('the server is stopped and its ports are free', free);
  if (KEEP) console.log(`      kept: ${TMP}`);
  else {
    // The server's processes let go of their data files a moment after they are stopped.
    for (let i = 0; i < 40 && existsSync(TMP); i++) {
      try {
        rmSync(TMP, { recursive: true, force: true });
      } catch {
        await sleep(500);
      }
    }
    if (existsSync(TMP)) console.log(`      (could not remove ${TMP}: a file there is still held)`);
  }
}

console.log(failures ? `\n${failures} FAILED, ${passes} passed` : `\nall ${passes} passed`);
process.exit(failures ? 1 : 0);
