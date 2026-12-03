// Load test: plays a realistic chat against local dev servers and sums the
// rows read/written (SQL and KV) that the dev meter logs (worker log, DEV_MODE=1).
// Usage: node scripts/load.ts [rounds] [online|offline]   (worker log path in WORKER_LOG)
//
// Servers (two terminals; DEV_MODE=1 in worker/.dev.vars), the worker's output into a file:
//   bash:        npm run dev:worker > worker.log 2>&1    # from the repository root
//                npm run pages -w web                      # Pages dev on 8788 (the default BASE)
//   PowerShell:  npm run dev:worker *> D:\WEBSITES\cha7\worker.log
//                npm run pages -w web
//   (PowerShell writes the log as UTF-16; the script reads both.)
//
// Options (environment; without them the script does what it always did):
//   PAUSE_MS=11000   Cold sends: [rounds] single messages A -> B with this pause before
//                    each, so B's inbox sleeps in between while B's socket stays open.
//                    Local workerd hibernates an inbox with open (hibernatable) sockets
//                    after 10 s without events; one with no socket at all only after
//                    about 70 s. Every "[meter] inbox:wake" line is one start; the
//                    script says how many sends found the inbox asleep, and warns when
//                    not all did (then raise PAUSE_MS).
//   BACKLOG=75       Before measuring, B's inbox gets this many messages held for a
//                    second device that is offline (B's online device has acked them).
//                    Sent in batches of 16; above 600 a second sender helps (a sender
//                    can hold 1000 at most). Needs sendsPerMinute = 600: the script
//                    sets it (and connectsPerMinute, inboxDailyReads, senderReadShare)
//                    through the admin API and puts the old settings back at the end.
//   RECONNECT=5      After the sends, B's online device reconnects this many times (as
//                    the app does: socket, then its contacts frame); rows per connect.
//                    The pause before each is PAUSE_MS (at least 600 ms). With B's only
//                    socket closed the inbox is not hibernated but evicted (about 70 s
//                    locally): the report says how many connects found it asleep.
//
// The four cases (rounds = 10; "online": B has one device, "offline": B has a second one that is offline):
//   bash
//     WORKER_LOG=worker.log PAUSE_MS=11000 node scripts/load.ts 10 online               # cold, all online
//     WORKER_LOG=worker.log PAUSE_MS=11000 BACKLOG=75 node scripts/load.ts 10 offline   # cold, 75 held
//     WORKER_LOG=worker.log PAUSE_MS=11000 BACKLOG=1200 node scripts/load.ts 10 offline # cold, 1200 held
//     WORKER_LOG=worker.log BACKLOG=75 RECONNECT=5 node scripts/load.ts 0 offline       # reconnect cost (also BACKLOG=0 / 1200)
//   PowerShell (one line each; the variables stay set in that window, so every line sets all four)
//     $env:WORKER_LOG='D:\WEBSITES\cha7\worker.log'; $env:PAUSE_MS='11000'; $env:BACKLOG='0'; $env:RECONNECT='0'; node D:\WEBSITES\cha7\scripts\load.ts 10 online
//     $env:WORKER_LOG='D:\WEBSITES\cha7\worker.log'; $env:PAUSE_MS='11000'; $env:BACKLOG='75'; $env:RECONNECT='0'; node D:\WEBSITES\cha7\scripts\load.ts 10 offline
//     $env:WORKER_LOG='D:\WEBSITES\cha7\worker.log'; $env:PAUSE_MS='11000'; $env:BACKLOG='1200'; $env:RECONNECT='0'; node D:\WEBSITES\cha7\scripts\load.ts 10 offline
//     $env:WORKER_LOG='D:\WEBSITES\cha7\worker.log'; $env:PAUSE_MS='0'; $env:BACKLOG='75'; $env:RECONNECT='5'; node D:\WEBSITES\cha7\scripts\load.ts 0 offline
//   Another port: BASE=http://127.0.0.1:8790 (it must be in ALLOWED_ORIGINS in worker/.dev.vars).

import WebSocket from 'ws';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { ed25519 } from '@noble/curves/ed25519.js';
import {
  MEMBER_HEADER,
  PROTOCOL_VERSION,
  adminSigningBytes,
  authSigningBytes,
  envelopeSigningBytes,
  fromB64url,
  joinSigningBytes,
  randomBytes,
  toB64url,
  utf8,
} from '../shared/src/index.ts';

const BASE = process.env.BASE ?? 'http://127.0.0.1:8788';
const LOG = process.env.WORKER_LOG ?? '';
const ROUNDS = Number(process.argv[2] ?? 50);
/** "offline": B has a second device that is offline (everything must be stored).
 *  "online": everyone has one device, all connected (hold-and-forward path). */
const int = (name: string) => Math.max(0, Math.floor(Number(process.env[name] ?? 0)) || 0);
/** Pause before each send (cold sends) and each reconnect; 0: the chat as before. */
const PAUSE_MS = int('PAUSE_MS');
/** Messages held in B's inbox for its offline second device before measuring. */
const BACKLOG = int('BACKLOG');
/** Reconnects of B's online device after the sends. */
const RECONNECT = int('RECONNECT');
/** A backlog is held for an offline device: B has one. */
const MODE = process.argv[3] === 'online' && !BACKLOG ? 'online' : 'offline';

/**
 * KEYS_FILE: keep the test accounts (and B's device ids) in a file and use them
 * again next run, e.g. to fill inboxes on one version of the worker and use
 * them on the next (a schema migration with real stored rows).
 */
const KEYS_FILE = process.env.KEYS_FILE ?? '';
const user = (skIn?: Uint8Array) => {
  const sk = skIn ?? ed25519.utils.randomSecretKey();
  return { pub: toB64url(ed25519.getPublicKey(sk)), cert: '', sk: toB64url(sk), sign: (d: Uint8Array) => toB64url(ed25519.sign(d, sk)) };
};
type Saved = { admin: [string, string]; a: [string, string]; b: [string, string]; c: [string, string] | null; b1: string; b2: string };
function loadKeys(): Saved | null {
  if (!KEYS_FILE || !existsSync(KEYS_FILE)) return null;
  return JSON.parse(readFileSync(KEYS_FILE, 'utf8')) as Saved;
}
const fromSaved = ([sk, cert]: [string, string]) => {
  const u = user(fromB64url(sk)!);
  u.cert = cert;
  return u;
};
type U = ReturnType<typeof user>;

async function api(path: string, body: unknown) {
  const r = await fetch(`${BASE}/api/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, json: await r.json().catch(() => null) };
}
const joinBody = (u: U, kind: 'invite' | 'bootstrap', secret: string) => {
  const ts = Date.now();
  return { kind, secret, pub: u.pub, ts, sig: u.sign(joinSigningBytes(kind, secret, u.pub, ts)) };
};
async function invite(admin: U) {
  const token = toB64url(randomBytes(32)); // stands for inviteRedeem(token)
  const hash = toB64url(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(token))));
  const ts = Date.now();
  const nonce = toB64url(randomBytes(16));
  await api('invite', { by: admin.pub, hash, ts, nonce, sig: admin.sign(adminSigningBytes('invite', [hash], ts, nonce)) });
  return token;
}

function connect(u: U, device: string, autoAck = true): Promise<{ ws: WebSocket; got: number }> {
  const ts = Date.now();
  const n = toB64url(randomBytes(16));
  const url = `${BASE.replace('http', 'ws')}/inbox/${u.pub}/ws?ts=${ts}&n=${n}&s=${u.sign(authSigningBytes(u.pub, BASE, ts, n))}&d=${device}`;
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: { Origin: BASE } });
    const state = { ws, got: 0 };
    ws.on('message', (d) => {
      const f = JSON.parse(d.toString());
      if (f.t !== 'msgs') return;
      state.got += f.envs.length;
      if (autoAck) {
        wsFrames++;
        ws.send(JSON.stringify({ t: 'ack', keys: f.envs.map((e: { from: string; id: string }) => ({ from: e.from, id: e.id })) }));
      }
    });
    ws.on('open', () => resolve(state));
    ws.on('error', reject);
  });
}

function env(from: U, to: string, bytes: number) {
  // The server never decrypts: random bytes stand for the one-time and the rotating key.
  const epoch = Math.floor(Date.now() / 86_400_000);
  const h = { v: PROTOCOL_VERSION, id: toB64url(randomBytes(16)), from: from.pub, to, ts: Date.now(), k: epoch, ek: toB64url(randomBytes(32)), kc: toB64url(randomBytes(1088)), re: epoch, rk: toB64url(randomBytes(32)) };
  const u = { ...h, ct: toB64url(randomBytes(bytes)) };
  return { ...u, sig: from.sign(envelopeSigningBytes(u)) };
}

/** One POST with one or more envelopes (sizes in bytes of ciphertext). */
async function send(from: U, to: string, sizes: number[], push: boolean) {
  const envs = sizes.map((n) => env(from, to, n));
  const r = await fetch(`${BASE}/inbox/${to}/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', [MEMBER_HEADER]: from.cert, 'Cha7-Push': push ? '1' : '0' },
    body: JSON.stringify(envs.length === 1 ? envs[0] : envs),
  });
  await r.arrayBuffer();
  posts++;
  envelopes += envs.length;
  return r.status;
}

/** A sync copy for my other devices over my open socket (the app's way). */
function self(ws: WebSocket, from: U, bytes: number) {
  wsFrames++;
  envelopes++;
  ws.send(JSON.stringify({ t: 'self', env: env(from, from.pub, bytes) }));
}

let posts = 0;
let envelopes = 0;

/** Client -> DO WebSocket frames (acks, contact frames): billed 20 frames = 1 request. */
let wsFrames = 0;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** The worker log as text (PowerShell's redirection writes UTF-16 with a byte order mark). */
function readLog(): string {
  if (!LOG) return '';
  const b = readFileSync(LOG);
  return b[0] === 0xff && b[1] === 0xfe ? b.subarray(2).toString('utf16le') : b.toString('utf8');
}
const logSize = () => readLog().length;

type Rows = Record<string, [events: number, read: number, written: number]>;
/** The meter lines of a piece of the log, by label. Lines with a "+..." ending (parts of an event, logged apart) go on their event. */
function meterRows(text: string): Rows {
  const by: Rows = {};
  for (const m of text.matchAll(/\[meter\] (\S+) read=(\d+) written=(\d+)/g)) {
    // "+settle": an event's own bookkeeping; "+held": what a send read before it waits for a live delivery's ack.
    const tail = /\+[a-z]+$/.test(m[1]);
    const label = m[1].replace(/\+[a-z]+$/, '');
    by[label] ??= [0, 0, 0];
    if (!tail) by[label][0]++;
    by[label][1] += Number(m[2]);
    by[label][2] += Number(m[3]);
  }
  return by;
}
/** Short names: send, ack, connect, wake, alarm. */
const NAMES: Record<string, string> = {
  'inbox:send': 'send', 'inbox:frame:ack': 'ack', 'inbox:ws': 'connect', 'inbox:wake': 'wake', 'inbox:alarm': 'alarm',
};
function table(by: Rows): void {
  console.log(`  ${'label'.padEnd(30)} events    read  avg/ev  written  avg/ev`);
  for (const [k, [n, r, w]] of Object.entries(by).sort((x, y) => y[1][1] - x[1][1])) {
    const avg = (v: number) => (n ? (v / n).toFixed(1) : '-').padStart(7);
    console.log(`  ${(NAMES[k] ? `${NAMES[k]} (${k})` : k).padEnd(30)} ${String(n).padStart(6)} ${String(r).padStart(7)} ${avg(r)} ${String(w).padStart(8)} ${avg(w)}`);
  }
}
/** Rows of the inboxes only (the registry is another object with its own limits). */
function inboxRows(by: Rows): { read: number; written: number } {
  let read = 0;
  let written = 0;
  for (const [k, [, r, w]] of Object.entries(by)) {
    if (!k.startsWith('inbox:')) continue;
    read += r;
    written += w;
  }
  return { read, written };
}

/** The server settings; with `set` (JSON) changed first. null: refused. */
async function config(admin: U, set = ''): Promise<Record<string, unknown> | null> {
  const ts = Date.now();
  const nonce = toB64url(randomBytes(16));
  const r = await api('config', { by: admin.pub, ts, nonce, sig: admin.sign(adminSigningBytes('config', [set], ts, nonce)), set });
  return r.status === 200 ? (r.json?.config ?? null) : null;
}

/** Fills `to`'s inbox with `count` messages in batches of 16, shared between the senders. 429s (rate) are sent again in the next minute. */
async function prefill(senders: U[], to: string, count: number): Promise<number> {
  let stored = 0;
  for (let tries = 0; stored < count && tries < 6; tries++) {
    let refused = 0;
    for (let i = 0; stored < count && refused < 64; i++) {
      const n = Math.min(16, count - stored);
      const from = senders[i % senders.length];
      const envs = Array.from({ length: n }, () => env(from, to, 300));
      const r = await fetch(`${BASE}/inbox/${to}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', [MEMBER_HEADER]: from.cert, 'Cha7-Push': '0' },
        body: JSON.stringify(n === 1 ? envs[0] : envs),
      });
      const body = await r.text();
      const s: number[] = n > 1 && r.status === 200 ? ((JSON.parse(body) as { s: number[] }).s ?? []) : Array(n).fill(r.status);
      const ok = s.filter((x) => x === 202).length;
      stored += ok;
      refused += n - ok;
    }
    if (stored < count) {
      const wait = 60_000 - (Date.now() % 60_000) + 500;
      console.log(`backlog: ${stored}/${count} stored, the rest refused (sendsPerMinute); going on in ${Math.ceil(wait / 1000)} s`);
      await sleep(wait);
    }
  }
  return stored;
}

async function main() {
  const saved = loadKeys();
  let admin: U, a: U, b: U, c: U | null;
  if (saved) {
    admin = fromSaved(saved.admin);
    a = fromSaved(saved.a);
    b = fromSaved(saved.b);
    c = saved.c ? fromSaved(saved.c) : null;
    console.log(`accounts from ${KEYS_FILE}`);
  } else {
    admin = user();
    admin.cert = (await api('bootstrap', joinBody(admin, 'bootstrap', 'local-dev-bootstrap-secret-0001'))).json?.cert;
    a = user();
    b = user();
    a.cert = (await api('join', joinBody(a, 'invite', await invite(admin)))).json?.cert;
    b.cert = (await api('join', joinBody(b, 'invite', await invite(admin)))).json?.cert;
    // A big backlog comes from two senders (one can hold MAX_STORED_PER_SENDER = 1000 at most).
    c = BACKLOG > 600 ? user() : null;
    if (c) c.cert = (await api('join', joinBody(c, 'invite', await invite(admin)))).json?.cert;
  }

  // Limits that would stop the test itself, raised for its time (local dev server only).
  let before: Record<string, unknown> | null = null;
  const restore = async () => {
    if (!before) return;
    const { sendsPerMinute, connectsPerMinute, inboxDailyReads, senderReadShare } = before;
    await config(admin, JSON.stringify({ sendsPerMinute, connectsPerMinute, inboxDailyReads, senderReadShare }));
    console.log('admin settings put back');
  };
  if (BACKLOG || RECONNECT) {
    const was = await config(admin);
    const set = { sendsPerMinute: 600, connectsPerMinute: 120, inboxDailyReads: 4_000_000, senderReadShare: 100 };
    if (was && (await config(admin, JSON.stringify(set)))) {
      before = was;
      console.log(`admin settings for this run: ${JSON.stringify(set)}`);
    } else console.log(`could not change the admin settings: set ${JSON.stringify(set)} in Settings > Admin and run again`);
    await sleep(2500); // the registry tells the inboxes
  }

  const A = await connect(a, toB64url(randomBytes(16)));
  const b1 = saved?.b1 ?? toB64url(randomBytes(16));
  const b2 = saved?.b2 ?? toB64url(randomBytes(16));
  if (KEYS_FILE && !saved) {
    const keep = (u: U): [string, string] => [u.sk, u.cert];
    writeFileSync(KEYS_FILE, JSON.stringify({ admin: keep(admin), a: keep(a), b: keep(b), c: c ? keep(c) : null, b1, b2 } satisfies Saved));
  }
  let B1 = await connect(b, b1);
  if (MODE === 'offline' && !saved) {
    const B2 = await connect(b, b2, false);
    B2.ws.close(); // second device of B: registered, now offline
  }
  A.ws.send(JSON.stringify({ t: 'contacts', accepted: [b.pub], blocked: [] }));
  const bContacts = JSON.stringify({ t: 'contacts', accepted: c ? [a.pub, c.pub] : [a.pub], blocked: [] });
  B1.ws.send(bContacts);
  await sleep(500);

  if (BACKLOG) {
    const t = Date.now();
    const stored = await prefill(c ? [a, c] : [a], b.pub, BACKLOG);
    for (let i = 0; i < 300 && B1.got < stored; i++) await sleep(100); // B's online device has them all (and acks)
    await sleep(1500);
    console.log(`backlog: ${stored} of ${BACKLOG} held for B's offline device (online device got ${B1.got}) in ${((Date.now() - t) / 1000).toFixed(1)}s`);
    posts = envelopes = wsFrames = 0;
  }
  const summary: string[] = [];

  if (PAUSE_MS && ROUNDS) {
    // Cold sends: one message A -> B, the inbox left alone before each.
    const from = logSize();
    let ok = 0;
    for (let i = 0; i < ROUNDS; i++) {
      await sleep(PAUSE_MS);
      if ((await send(a, b.pub, [300], true)) === 202) ok++;
    }
    await sleep(1500);
    const by = meterRows(readLog().slice(from));
    const wakes = by['inbox:wake']?.[0] ?? 0;
    const { read, written } = inboxRows(by);
    console.log(`\ncold sends: ${ROUNDS} (202: ${ok}), pause ${PAUSE_MS} ms, backlog ${BACKLOG}, B's devices: ${MODE === 'offline' ? '1 online + 1 offline' : '1 online'}`);
    table(by);
    if (wakes < ROUNDS) console.log(`  WARNING: only ${wakes} of ${ROUNDS} sends found the inbox asleep ("inbox:wake" lines): raise PAUSE_MS`);
    summary.push(
      `cold send, backlog=${BACKLOG}, ${MODE}: wakes=${wakes}/${ROUNDS}  inbox rows per send: read=${(read / ROUNDS).toFixed(1)} written=${(written / ROUNDS).toFixed(1)}` +
        ` (wake + send + ack; the send event alone: read=${((by['inbox:send']?.[1] ?? 0) / ROUNDS).toFixed(1)})`,
    );
  }

  if (RECONNECT) {
    const pause = Math.max(600, PAUSE_MS);
    const from = logSize();
    for (let i = 0; i < RECONNECT; i++) {
      B1.ws.close();
      await sleep(pause);
      B1 = await connect(b, b1);
      B1.ws.send(bContacts); // every app sends its contacts on connect
      await sleep(1000);
    }
    await sleep(1000);
    const by = meterRows(readLog().slice(from));
    const wakes = by['inbox:wake']?.[0] ?? 0;
    const { read, written } = inboxRows(by);
    console.log(`\nreconnects of B's online device: ${RECONNECT}, pause ${pause} ms, backlog ${BACKLOG}`);
    table(by);
    summary.push(
      `reconnect, backlog=${BACKLOG}, ${MODE}: wakes=${wakes}/${RECONNECT}  inbox rows per connect: read=${(read / RECONNECT).toFixed(1)} written=${(written / RECONNECT).toFixed(1)}` +
        ` (connect + contacts frame; the connect event alone: read=${((by['inbox:ws']?.[1] ?? 0) / RECONNECT).toFixed(1)})`,
    );
  }

  if (PAUSE_MS || RECONNECT) {
    if (!LOG) console.log('\nWORKER_LOG is not set: no rows counted');
    console.log('');
    for (const l of summary) console.log(l);
    await restore();
    A.ws.close();
    B1.ws.close();
    process.exit(0);
  }

  const start = logSize();
  const t0 = Date.now();
  const codes: Record<number, number> = {};
  const go = async (p: Promise<number>) => {
    const c = await p;
    codes[c] = (codes[c] ?? 0) + 1;
  };
  // As the app sends now: a receipt rides in the same POST as the reply
  // (A's receipt for B's reply goes with A's next text), and B's sync copies
  // for its offline second device go over B's socket.
  for (let i = 0; i < ROUNDS; i++) {
    await go(send(a, b.pub, i === 0 ? [300] : [120, 300], true)); // (A's receipt +) A's text
    if (MODE === 'offline') self(B1.ws, b, 400); // B's sync of "read"
    await go(send(b, a.pub, [120, 300], true)); // B's receipt + B's reply
    if (MODE === 'offline') self(B1.ws, b, 600); // B's sync copy of the reply
  }
  await go(send(a, b.pub, [120], false)); // A's last receipt
  await sleep(1500);
  const by = meterRows(readLog().slice(start));
  let read = 0;
  let written = 0;
  for (const [, r, w] of Object.values(by)) {
    read += r;
    written += w;
  }
  const sends = envelopes;
  const msgs = ROUNDS * 2;
  console.log(`mode=${MODE} rounds=${ROUNDS} chat messages=${msgs} envelopes=${sends} posts=${posts} in ${((Date.now() - t0) / 1000).toFixed(1)}s statuses=${JSON.stringify(codes)}`);
  console.log(`rows read=${read} (${(read / sends).toFixed(1)}/envelope)  rows written=${written} (${(written / sends).toFixed(1)}/envelope)`);
  // Each POST = 1 Pages Function (Workers) request + 1 Durable Object request.
  const doReq = posts + wsFrames / 20;
  console.log(`requests per chat message: workers=${(posts / msgs).toFixed(2)}  durable objects=${(doReq / msgs).toFixed(2)} (posts=${posts}, ws frames=${wsFrames})`);
  console.log(`rows per chat message: read=${(read / msgs).toFixed(1)} written=${(written / msgs).toFixed(1)}`);
  table(by);
  console.log(`chat, backlog=${BACKLOG}, ${MODE}: rows per chat message: read=${(read / msgs).toFixed(1)} written=${(written / msgs).toFixed(1)}`);
  await restore();
  A.ws.close();
  B1.ws.close();
  process.exit(0);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
