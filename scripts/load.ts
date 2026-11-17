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
  const token = toB64url(randomBytes(16));
  const hash = toB64url(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(token))));
  const ts = Date.now();
  const nonce = toB64url(randomBytes(16));
  await api('invite', { admin: admin.pub, hash, ts, nonce, sig: admin.sign(adminSigningBytes('invite', [hash], ts, nonce)) });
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

async function send(from: U, to: string, bytes: number, push: boolean) {
  const h = { v: PROTOCOL_VERSION, id: toB64url(randomBytes(16)), from: from.pub, to, ts: Date.now(), nonce: toB64url(randomBytes(24)) };
  const u = { ...h, ct: toB64url(randomBytes(bytes)) };
  const r = await fetch(`${BASE}/inbox/${to}/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', [MEMBER_HEADER]: from.cert, 'Cha7-Push': push ? '1' : '0' },
    body: JSON.stringify({ ...u, sig: from.sign(envelopeSigningBytes(u)) }),
  });
  await r.arrayBuffer();
  return r.status;
}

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
  let sends = 0;
  const codes: Record<number, number> = {};
  const go = async (p: Promise<number>) => {
    const c = await p;
    codes[c] = (codes[c] ?? 0) + 1;
    sends++;
  };
  for (let i = 0; i < ROUNDS; i++) {
    await go(send(a, b.pub, 300, true)); // A's text
    await go(send(b, a.pub, 120, false)); // B's read receipt
    if (MODE === 'offline') await go(send(b, b.pub, 400, false)); // B's sync of "read" for its other device
    await go(send(b, a.pub, 300, true)); // B's reply
    if (MODE === 'offline') await go(send(b, b.pub, 600, false)); // B's sync copy of the reply
    await go(send(a, b.pub, 120, false)); // A's read receipt
  }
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
  console.log(`mode=${MODE} rounds=${ROUNDS} envelopes=${sends} in ${((Date.now() - t0) / 1000).toFixed(1)}s statuses=${JSON.stringify(codes)}`);
  console.log(`rows read=${read} (${(read / sends).toFixed(1)}/envelope)  rows written=${written} (${(written / sends).toFixed(1)}/envelope)`);
  // Each HTTP send = 1 Pages Function (Workers) request + 1 Durable Object request.
  const doReq = sends + wsFrames / 20;
  console.log(`requests: workers=${sends} (1.0/envelope)  durable objects=${doReq.toFixed(1)} (${(doReq / sends).toFixed(2)}/envelope, ws frames=${wsFrames})`);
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
