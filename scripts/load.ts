// Load test: plays a realistic chat against local dev servers and sums the
// SQL rows read/written that the dev meter logs (worker log, DEV_MODE=1).
// Usage: node scripts/load.ts [rounds]   (worker log path in WORKER_LOG)

import WebSocket from 'ws';
import { readFileSync } from 'node:fs';
import { ed25519 } from '@noble/curves/ed25519.js';
import {
  MEMBER_HEADER,
  PROTOCOL_VERSION,
  adminSigningBytes,
  authSigningBytes,
  envelopeSigningBytes,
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
const MODE = process.argv[3] === 'online' ? 'online' : 'offline';

const user = () => {
  const sk = ed25519.utils.randomSecretKey();
  return { pub: toB64url(ed25519.getPublicKey(sk)), cert: '', sign: (d: Uint8Array) => toB64url(ed25519.sign(d, sk)) };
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
  const h = { v: PROTOCOL_VERSION, id: toB64url(randomBytes(16)), from: from.pub, to, ts: Date.now(), k: epoch, ek: toB64url(randomBytes(32)), re: epoch, rk: toB64url(randomBytes(32)) };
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
const logSize = () => (LOG ? readFileSync(LOG, 'utf8').length : 0);

async function main() {
  const admin = user();
  admin.cert = (await api('bootstrap', joinBody(admin, 'bootstrap', 'local-dev-bootstrap-secret-0001'))).json?.cert;
  const a = user();
  const b = user();
  a.cert = (await api('join', joinBody(a, 'invite', await invite(admin)))).json?.cert;
  b.cert = (await api('join', joinBody(b, 'invite', await invite(admin)))).json?.cert;

  const A = await connect(a, toB64url(randomBytes(16)));
  const B1 = await connect(b, toB64url(randomBytes(16)));
  if (MODE === 'offline') {
    const B2 = await connect(b, toB64url(randomBytes(16)), false);
    B2.ws.close(); // second device of B: registered, now offline
  }
  A.ws.send(JSON.stringify({ t: 'contacts', accepted: [b.pub], blocked: [] }));
  B1.ws.send(JSON.stringify({ t: 'contacts', accepted: [a.pub], blocked: [] }));
  await sleep(500);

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
  const text = LOG ? readFileSync(LOG, 'utf8').slice(start) : '';
  let read = 0;
  let written = 0;
  const by: Record<string, [number, number, number]> = {};
  for (const m of text.matchAll(/\[meter\] (\S+) read=(\d+) written=(\d+)/g)) {
    read += Number(m[2]);
    written += Number(m[3]);
    by[m[1]] ??= [0, 0, 0];
    by[m[1]][0]++;
    by[m[1]][1] += Number(m[2]);
    by[m[1]][2] += Number(m[3]);
  }
  const sends = envelopes;
  const msgs = ROUNDS * 2;
  console.log(`mode=${MODE} rounds=${ROUNDS} chat messages=${msgs} envelopes=${sends} posts=${posts} in ${((Date.now() - t0) / 1000).toFixed(1)}s statuses=${JSON.stringify(codes)}`);
  console.log(`rows read=${read} (${(read / sends).toFixed(1)}/envelope)  rows written=${written} (${(written / sends).toFixed(1)}/envelope)`);
  // Each POST = 1 Pages Function (Workers) request + 1 Durable Object request.
  const doReq = posts + wsFrames / 20;
  console.log(`requests per chat message: workers=${(posts / msgs).toFixed(2)}  durable objects=${(doReq / msgs).toFixed(2)} (posts=${posts}, ws frames=${wsFrames})`);
  console.log(`rows per chat message: read=${(read / msgs).toFixed(1)} written=${(written / msgs).toFixed(1)}`);
  for (const [k, [n, r, w]] of Object.entries(by).sort((x, y) => y[1][1] - x[1][1]))
    console.log(`  ${k.padEnd(24)} events=${String(n).padStart(4)} read=${String(r).padStart(7)} written=${String(w).padStart(6)}`);
  A.ws.close();
  B1.ws.close();
  process.exit(0);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
