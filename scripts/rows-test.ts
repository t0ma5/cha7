// Rows written per action, counted by the dev meter (worker log, DEV_MODE=1),
// against what each action is meant to cost. Needs the Worker (npm run dev:worker, app built) and the
// worker's log in a file, like scripts/load.ts:
//   WORKER_LOG=worker.log node scripts/rows-test.ts        (BASE as for the smoke test)
// Run it alone: it makes itself the admin of the local server, like the smoke test.
//
// What is checked (docs/plans/server-cost.md, A1 to A5):
//   - a connect writes nothing (no stored nonce), a new device one row, and
//     "last seen" is not rewritten on a later connect;
//   - every connect is told to the account's other open devices (`devseen`);
//   - a push writes nothing (the gap between two pushes is kept in memory);
//   - a stored message another device already has is marked in the frame
//     (`got`), so that device sends no second "delivered".

import WebSocket from 'ws';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { ed25519 } from '@noble/curves/ed25519.js';
import {
  AEAD_TAG_BYTES,
  MAX_PADDED_BYTES,
  MEMBER_HEADER,
  PROTOCOL_VERSION,
  adminSigningBytes,
  envelopeSigningBytes,
  joinSigningBytes,
  padBucket,
  randomBytes,
  toB64url,
  utf8,
} from '../shared/src/index.ts';
import { answerChallenge, inboxWsUrl } from './ws-auth.ts';

const BASE = process.env.BASE ?? 'http://127.0.0.1:8787';
/** The server's public key (GET /api/instance): every signed registry action, and the request for a certificate, names it. */
const SK: string = ((await (await fetch(`${BASE}/api/instance?n=`)).json()) as { key: string }).key;
const LOG = process.env.WORKER_LOG ?? '';
if (!LOG) {
  console.error('WORKER_LOG is not set (the file the worker dev server writes its output to).');
  process.exit(2);
}

let failures = 0;
const check = (name: string, ok: boolean, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !extra ? '' : `  (${extra})`}`);
  if (!ok) failures++;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const user = () => {
  const sk = ed25519.utils.randomSecretKey();
  return { pub: toB64url(ed25519.getPublicKey(sk)), cert: '', sign: (d: Uint8Array) => toB64url(ed25519.sign(d, sk)) };
};
type U = ReturnType<typeof user>;
async function api(path: string, body: unknown) {
  const r = await fetch(`${BASE}/api/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, json: (await r.json().catch(() => null)) as { cert?: string } | null };
}
const joinBody = (u: U, kind: 'invite' | 'bootstrap', secret: string) => {
  const ts = Date.now();
  return { kind, secret, pub: u.pub, ts, sig: u.sign(joinSigningBytes(SK, kind, secret, u.pub, ts)) };
};
async function join(admin: U): Promise<U> {
  const token = toB64url(randomBytes(32));
  const hash = toB64url(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(token))));
  const ts = Date.now();
  const nonce = toB64url(randomBytes(16));
  await api('invite', { by: admin.pub, hash, ts, nonce, sig: admin.sign(adminSigningBytes(SK, 'invite', [hash], ts, nonce)) });
  const u = user();
  u.cert = (await api('join', joinBody(u, 'invite', token))).json?.cert ?? '';
  return u;
}

/** The worker log as text (PowerShell's redirection writes UTF-16 with a byte order mark). */
function readLog(): string {
  const b = readFileSync(LOG);
  return b[0] === 0xff && b[1] === 0xfe ? b.subarray(2).toString('utf16le') : b.toString('utf8');
}
/** Rows written (and read) by the inboxes since `from` (a length of the log), by meter label; "+..." parts go on their event. */
function rowsSince(from: number): { written: number; read: number; by: Record<string, number> } {
  const by: Record<string, number> = {};
  let written = 0;
  let read = 0;
  for (const m of readLog().slice(from).matchAll(/\[meter\] (inbox:\S+) read=(\d+) written=(\d+)/g)) {
    const label = m[1].replace(/\+[a-z]+$/, '');
    by[label] = (by[label] ?? 0) + Number(m[3]);
    read += Number(m[2]);
    written += Number(m[3]);
  }
  return { written, read, by };
}
/** Runs `fn`, waits for the log, and says what the inboxes wrote meanwhile. */
async function measure(fn: () => Promise<void>): Promise<{ written: number; read: number; by: Record<string, number> }> {
  await sleep(600);
  const from = readLog().length;
  await fn();
  await sleep(900);
  return rowsSince(from);
}

/** Where the inbox sends pushes: a server in this script. */
let pushBase = '';
let pushes = 0;
await new Promise<void>((resolve) => {
  const srv = http.createServer((req, res) => {
    req.resume();
    pushes++;
    res.writeHead(201).end();
  });
  srv.listen(0, '127.0.0.1', () => {
    pushBase = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    srv.unref();
    resolve();
  });
});

interface Conn {
  ws: WebSocket;
  hello: Record<string, unknown>;
  frames: any[];
}
/** A device connects as the app does: URL, challenge, hello, then its push subscription. */
async function connect(u: U, device: string, ack = true): Promise<Conn> {
  const ws = new WebSocket(inboxWsUrl(BASE, u, device), { headers: { Origin: BASE } });
  const frames: any[] = [];
  ws.on('message', (d) => {
    const s = d.toString();
    if (s === 'pong') return;
    const f = JSON.parse(s);
    frames.push(f);
    if (f.t === 'msgs' && ack) ws.send(JSON.stringify({ t: 'ack', keys: f.envs.map((e: { from: string; id: string }, i: number) => (f.ks?.[i] ? { from: e.from, id: e.id, k: f.ks[i] } : { from: e.from, id: e.id })) }));
  });
  ws.on('error', () => {});
  const hello = await answerChallenge(ws, u, BASE, device);
  if (!hello) throw new Error('socket closed before hello');
  ws.send(JSON.stringify({ t: 'push', endpoint: `${pushBase}/push/${device}`, p256dh: 'B'.repeat(87), auth: device }));
  return { ws, hello, frames };
}
const close = async (c: Conn) => {
  c.ws.close(1000);
  await sleep(300);
};

function env(from: U, to: string) {
  const epoch = Math.floor(Date.now() / 86_400_000);
  const h = { v: PROTOCOL_VERSION, id: toB64url(randomBytes(16)), from: from.pub, to, ts: Date.now(), k: epoch, ek: toB64url(randomBytes(32)), kc: toB64url(randomBytes(1088)), re: epoch, rk: toB64url(randomBytes(32)) };
  const u = { ...h, ct: toB64url(randomBytes((padBucket(300) ?? MAX_PADDED_BYTES) + AEAD_TAG_BYTES)) };
  return { ...u, sig: from.sign(envelopeSigningBytes(u)) };
}
async function send(from: U, to: string, push: boolean): Promise<number> {
  const r = await fetch(`${BASE}/inbox/${to}/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', [MEMBER_HEADER]: from.cert, 'Cha7-Push': push ? '1' : '0' },
    body: JSON.stringify(env(from, to)),
  });
  await r.arrayBuffer();
  return r.status;
}

const admin = user();
admin.cert = (await api('bootstrap', joinBody(admin, 'bootstrap', process.env.BOOTSTRAP ?? 'local-dev-bootstrap-secret-0001'))).json?.cert ?? '';
const a = await join(admin);
const b = await join(admin);
if (!a.cert || !b.cert) {
  console.error('Could not join the test members (is the Worker running, with DEV_MODE=1?).');
  process.exit(2);
}
const a1 = toB64url(randomBytes(16));
const b1 = toB64url(randomBytes(16));
const b2 = toB64url(randomBytes(16));
const show = (r: { written: number; by: Record<string, number> }) => `written=${r.written} ${JSON.stringify(r.by)}`;

// ---------- A2 / A3: the connect ----------
let B1!: Conn;
const first = await measure(async () => {
  B1 = await connect(b, b1);
});
// (The connect request is the inbox's first event since it was activated: the rows of the activation are flushed with it and not looked at here.)
check('a new device connects: 1 row when the challenge is answered (the device), 1 for its push subscription', first.by['inbox:frame:auth'] === 1 && first.by['inbox:frame:push'] === 1, show(first));
await close(B1);
const again = await measure(async () => {
  B1 = await connect(b, b1);
});
check('a known device connects again: 0 rows written (no nonce, "seen" not rewritten, same subscription)', again.written === 0, show(again));
B1.ws.send(JSON.stringify({ t: 'contacts', accepted: [a.pub], blocked: [] }));
await sleep(300);
const five = await measure(async () => {
  for (let i = 0; i < 5; i++) {
    await close(B1);
    B1 = await connect(b, b1);
    B1.ws.send(JSON.stringify({ t: 'contacts', accepted: [a.pub], blocked: [] }));
    await sleep(200);
  }
});
check('five reconnects as the app does them (challenge, push, contacts): 0 rows written', five.written === 0, show(five));

// A second device; then the first comes back: the second is told, nothing written.
const B2 = await connect(b, b2);
await sleep(300);
check('a second device: the first is told at once (devseen)', B1.frames.some((f) => f.t === 'devseen' && f.id === b2));
B2.frames.length = 0;
const back = await measure(async () => {
  await close(B1);
  B1 = await connect(b, b1);
});
const seen = B2.frames.filter((f) => f.t === 'devseen' && f.id === b1);
check('a device that comes back within the day: my other device is told, with the time', seen.length === 1 && Math.abs(seen[0].seen - Date.now()) < 10_000, JSON.stringify(B2.frames));
check('...and nothing is written for it', back.written === 0, show(back));
const devs = (B1.hello.devices as { id: string; on: boolean }[]) ?? [];
check('hello lists both devices as connected', devs.length === 2 && devs.every((d) => d.on));

// ---------- A1: a push writes nothing ----------
await close(B1);
await close(B2);
pushes = 0;
const one = await measure(async () => {
  check('send to an account whose devices are closed -> 202', (await send(a, b.pub, true)) === 202);
});
check('first message for closed devices: 3 rows (the message, its expiry alarm, the sender\'s membership answer for the week), none for the pushes', one.written === 3, show(one));
check('both devices were pushed', pushes === 2, String(pushes));
const two = await measure(async () => {
  await send(a, b.pub, true);
  await send(a, b.pub, true);
});
check('two more within the push gap: 1 row each, no further push', two.written === 2 && pushes === 2, `${show(two)} pushes=${pushes}`);

// ---------- A5: the second device learns what the first already has ----------
const drain1 = await measure(async () => {
  B1 = await connect(b, b1);
  await sleep(500);
});
const got1 = B1.frames.find((f) => f.t === 'msgs');
check('the first device back gets the 3 messages, none marked `got`', got1?.envs?.length === 3 && got1.got === undefined, JSON.stringify(got1?.got));
check('its acks: 1 row each (it is noted on the row)', drain1.by['inbox:frame:ack'] === 3, show(drain1));
// A fourth message while the first device is open: taken live by it, stored for the closed one.
const live = await measure(async () => {
  await send(a, b.pub, false);
});
check('a message one device takes live and one is away for: 1 row', live.written === 1, show(live));
let B2b!: Conn;
const drain2 = await measure(async () => {
  B2b = await connect(b, b2);
  await sleep(500);
});
const got2 = B2b.frames.find((f) => f.t === 'msgs');
check('the second device back gets all 4, every one marked `got` (the first told the senders "delivered")', got2?.envs?.length === 4 && JSON.stringify(got2.got) === '[0,1,2,3]', JSON.stringify(got2?.got));
check('its acks delete the rows: 1 row each, nothing else', drain2.by['inbox:frame:ack'] === 4 && drain2.written === 4, show(drain2));
const empty = await connect(b, toB64url(randomBytes(16)), false);
await sleep(400);
check('nothing is left for a device that links now', !empty.frames.some((f) => f.t === 'msgs'));

// What the receipt that is no longer sent would have cost: one envelope to the author, whose only device is closed.
const A1 = await connect(a, a1);
A1.ws.send(JSON.stringify({ t: 'contacts', accepted: [b.pub], blocked: [] }));
await sleep(300);
await close(A1);
const receipt = await measure(async () => {
  await send(b, a.pub, false);
});
const taken = await measure(async () => {
  const c = await connect(a, a1);
  await sleep(500);
  await close(c);
});
console.log(`\na "delivered" envelope to an author whose device is closed: ${receipt.written} row(s) stored (with the first alarm) + ${taken.by['inbox:frame:ack'] ?? 0} when it is taken; one request each to Workers and to the inbox.`);
console.log('A second device no longer sends that for a message the first already had.');
check('that envelope costs rows (so not sending it saves them)', receipt.written >= 1 && (taken.by['inbox:frame:ack'] ?? 0) === 1, `${show(receipt)} / ${show(taken)}`);

await close(B1);
await close(B2b);
await close(empty);
console.log(failures ? `\n${failures} row check(s) failed.` : '\nAll row checks passed.');
process.exit(failures ? 1 : 0);
