// Local end-to-end smoke test for Phase 0.
// Needs both dev servers running:  npm run dev:worker   and   npm run pages -w web
// Then:  npm run smoke   (optionally BASE=http://localhost:8788)

import WebSocket from 'ws';
import { ed25519 } from '@noble/curves/ed25519.js';
import {
  MAX_BODY_BYTES,
  PROTOCOL_VERSION,
  authSigningBytes,
  envelopeSigningBytes,
  randomBytes,
  toB64url,
  utf8,
  type Envelope,
} from '../shared/src/index.ts';

const BASE = process.env.BASE ?? 'http://localhost:8788';
const ORIGIN = BASE;
const WS_BASE = BASE.replace(/^http/, 'ws');

let failures = 0;
function check(name: string, ok: boolean, extra = ''): void {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? `  (${extra})` : ''}`);
  if (!ok) failures++;
}

function user() {
  const sk = ed25519.utils.randomSecretKey();
  const pub = toB64url(ed25519.getPublicKey(sk));
  return { pub, sign: (d: Uint8Array) => toB64url(ed25519.sign(d, sk)) };
}
type User = ReturnType<typeof user>;

function wsUrl(u: User, origin = ORIGIN): string {
  const ts = Date.now();
  const n = toB64url(randomBytes(16));
  const s = u.sign(authSigningBytes(u.pub, origin, ts, n));
  return `${WS_BASE}/inbox/${u.pub}/ws?ts=${ts}&n=${n}&s=${s}`;
}

interface Conn {
  ws: WebSocket;
  received: Envelope[];
  waitFor(count: number, ms: number): Promise<boolean>;
}

/** Resolves with an open connection, or rejects with the HTTP status. */
function open(url: string, origin = ORIGIN, autoAck = true): Promise<Conn> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: { Origin: origin } });
    const received: Envelope[] = [];
    const waiters: (() => void)[] = [];
    ws.on('message', (data) => {
      const s = data.toString();
      if (s === 'pong') return;
      const f = JSON.parse(s);
      if (f.t === 'msgs') {
        received.push(...f.envs);
        if (autoAck) ws.send(JSON.stringify({ t: 'ack', keys: f.envs.map((e: Envelope) => ({ from: e.from, id: e.id })) }));
        waiters.forEach((w) => w());
      }
    });
    ws.on('unexpected-response', (_req, res) => reject(new Error(String(res.statusCode))));
    ws.on('error', (e) => reject(e));
    ws.on('open', () =>
      resolve({
        ws,
        received,
        waitFor: (count, ms) =>
          new Promise((done) => {
            const t = setTimeout(() => done(received.length >= count), ms);
            const w = () => {
              if (received.length >= count) {
                clearTimeout(t);
                done(true);
              }
            };
            waiters.push(w);
            w();
          }),
      }),
    );
  });
}

function envelope(from: User, to: string, text: string): Envelope {
  const unsigned = {
    v: PROTOCOL_VERSION,
    id: toB64url(randomBytes(16)),
    from: from.pub,
    to,
    ts: Date.now(),
    nonce: toB64url(randomBytes(24)),
    ct: toB64url(utf8(text)),
  };
  return { ...unsigned, sig: from.sign(envelopeSigningBytes(unsigned)) };
}

async function post(to: string, body: string): Promise<number> {
  const res = await fetch(`${BASE}/inbox/${to}/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
    body,
  });
  await res.arrayBuffer();
  return res.status;
}

const status = (p: Promise<unknown>) => p.then(() => 'open', (e: Error) => e.message);
const close = (c: Conn) => new Promise<void>((r) => { c.ws.once('close', () => r()); c.ws.close(1000); });

async function main() {
  const a = user();
  const b = user();

  // Routing / validation in the Pages Function
  check('bad path -> 404', (await fetch(`${BASE}/inbox/not-a-key/ws`)).status === 404);
  check('static page bypasses Functions', (await fetch(`${BASE}/`)).status === 200);

  // Auth
  const url = wsUrl(b);
  const bConn = await open(url);
  check('B connects through Pages Function -> DO', bConn.ws.readyState === WebSocket.OPEN);
  check('replayed auth URL rejected', (await status(open(url))) === '401');
  check('wrong Origin rejected', (await status(open(wsUrl(b, 'https://evil.example'), 'https://evil.example'))) === '403');
  check('signature from wrong key rejected', (await status(open(wsUrl({ ...b, sign: a.sign })))) === '401');

  // Keepalive answered without waking the DO
  const pong = new Promise<boolean>((r) => {
    const t = setTimeout(() => r(false), 2000);
    bConn.ws.once('message', (d) => { clearTimeout(t); r(d.toString() === 'pong'); });
  });
  bConn.ws.send('ping');
  check('ping -> pong', await pong);

  // Live delivery
  const e1 = envelope(a, b.pub, 'hello from A');
  check('send -> 202', (await post(b.pub, JSON.stringify(e1))) === 202);
  check('B receives live', await bConn.waitFor(1, 3000), `got ${bConn.received.length}`);
  check('payload intact', Buffer.from(bConn.received[0]?.ct ?? '', 'base64url').toString() === 'hello from A');

  // Duplicate is accepted (202) but not delivered again
  check('duplicate -> 202', (await post(b.pub, JSON.stringify(e1))) === 202);
  check('duplicate not redelivered', !(await bConn.waitFor(2, 1000)));

  // Rejections
  const tampered = { ...envelope(a, b.pub, 'x'), ct: toB64url(utf8('changed')) };
  check('tampered envelope -> 400', (await post(b.pub, JSON.stringify(tampered))) === 400);
  check('envelope for another inbox -> 400', (await post(a.pub, JSON.stringify(envelope(a, b.pub, 'x')))) === 400);
  check('oversize body -> 413', (await post(b.pub, 'x'.repeat(MAX_BODY_BYTES + 1))) === 413);
  check('GET on send -> 405', (await fetch(`${BASE}/inbox/${b.pub}/send`)).status === 405);

  // Offline delivery: stored, delivered on reconnect, deleted after ack
  await close(bConn);
  const e2 = envelope(a, b.pub, 'while you were away');
  check('send while offline -> 202', (await post(b.pub, JSON.stringify(e2))) === 202);
  const b2 = await open(wsUrl(b));
  check('stored message delivered on reconnect', await b2.waitFor(1, 3000));
  check('it is the right one', b2.received[0]?.id === e2.id);
  await new Promise((r) => setTimeout(r, 300)); // let the ack land
  await close(b2);
  const b3 = await open(wsUrl(b));
  check('acked message not delivered again', !(await b3.waitFor(1, 1000)));

  // Unacked message survives a reconnect
  await close(b3);
  const e3 = envelope(a, b.pub, 'ack me later');
  await post(b.pub, JSON.stringify(e3));
  const b4 = await open(wsUrl(b), ORIGIN, false);
  check('unacked message delivered', await b4.waitFor(1, 3000));
  await close(b4);
  const b5 = await open(wsUrl(b));
  check('unacked message delivered again', await b5.waitFor(1, 3000));
  await close(b5);

  console.log(failures === 0 ? '\nAll checks passed.' : `\n${failures} check(s) failed.`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
