// Production check: does an authenticated socket survive the inbox going idle
// (hibernation) and still receive a message afterwards?
// Usage: INVITE=<token> IDLE_S=150 node scripts/hibernation.ts
// Joins as a new member with the given invite (consumes it).

import WebSocket from 'ws';
import { ed25519 } from '@noble/curves/ed25519.js';
import {
  AEAD_TAG_BYTES,
  MEMBER_HEADER,
  PROTOCOL_VERSION,
  concat,
  envelopeSigningBytes,
  fromB64url,
  fromUtf8,
  joinSigningBytes,
  padPlain,
  randomBytes,
  toB64url,
  unpadPlain,
  utf8,
} from '../shared/src/index.ts';
import { answerChallenge, inboxWsUrl } from './ws-auth.ts';

const BASE = process.env.BASE ?? 'https://cha7.pages.dev';
/** The server's public key (GET /api/instance): every signed registry action, and the request for a certificate, names it. */
const SK: string = ((await (await fetch(`${BASE}/api/instance?n=`)).json()) as { key: string }).key;
const INVITE = process.env.INVITE ?? '';
const IDLE_S = Number(process.env.IDLE_S ?? 150);
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);

const sk = ed25519.utils.randomSecretKey();
const pub = toB64url(ed25519.getPublicKey(sk));
const sign = (d: Uint8Array) => toB64url(ed25519.sign(d, sk));

let ts = Date.now();
const join = await fetch(`${BASE}/api/join`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ kind: 'invite', secret: INVITE, pub, ts, sig: sign(joinSigningBytes(SK, 'invite', INVITE, pub, ts)) }),
});
if (join.status !== 200) {
  log('join failed', join.status, await join.text());
  process.exit(1);
}
const { cert } = (await join.json()) as { cert: string };
log('joined as test member', pub.slice(0, 8));

const device = toB64url(randomBytes(16));
const ws = new WebSocket(inboxWsUrl(BASE, { pub, sign }, device), { headers: { Origin: BASE } });
ws.on('unexpected-response', (_q, r) => {
  log('ws refused', r.statusCode);
  process.exit(1);
});
ws.on('close', (code) => log('ws closed', code));
if (!(await answerChallenge(ws, { pub, sign }, BASE, device))) {
  log('ws closed before the inbox said hello');
  process.exit(1);
}
log('ws open, challenge answered; idling', IDLE_S, 's with no traffic');

const got = new Promise<string>((resolve) =>
  ws.on('message', (d) => {
    const s = d.toString();
    if (s === 'pong') return log('pong');
    const f = JSON.parse(s);
    if (f.t === 'msgs') {
      ws.send(JSON.stringify({ t: 'ack', keys: f.envs.map((e: { from: string; id: string }) => ({ from: e.from, id: e.id })) }));
      const frame = fromB64url(f.envs[0].ct) ?? new Uint8Array();
      resolve(fromUtf8(unpadPlain(frame.subarray(0, Math.max(0, frame.length - AEAD_TAG_BYTES))) ?? new Uint8Array()));
    }
  }),
);

await new Promise((r) => setTimeout(r, IDLE_S * 1000));
log('idle over; socket state', ws.readyState === WebSocket.OPEN ? 'OPEN' : ws.readyState);

const unsigned = {
  v: PROTOCOL_VERSION,
  id: toB64url(randomBytes(16)),
  from: pub,
  to: pub,
  ts: Date.now(),
  // The server never decrypts: random bytes stand for the one-time and the rotating key.
  k: Math.floor(Date.now() / 86_400_000),
  ek: toB64url(randomBytes(32)),
  kc: toB64url(randomBytes(1088)),
  re: Math.floor(Date.now() / 86_400_000),
  rk: toB64url(randomBytes(32)),
  // Padded like a real payload, with 16 bytes where the cipher's tag would be: the server takes no other length.
  ct: toB64url(concat([padPlain(utf8('after hibernation')), new Uint8Array(AEAD_TAG_BYTES)])),
};
const send = await fetch(`${BASE}/inbox/${pub}/send`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', [MEMBER_HEADER]: cert },
  body: JSON.stringify({ ...unsigned, sig: sign(envelopeSigningBytes(unsigned)) }),
});
log('send status', send.status);

const result = await Promise.race([got, new Promise<null>((r) => setTimeout(() => r(null), 10_000))]);
log(result === 'after hibernation' ? 'PASS: delivered on the idle socket' : `FAIL: got ${result}`);
ws.send('ping');
await new Promise((r) => setTimeout(r, 1500));
ws.close(1000);
process.exit(result === 'after hibernation' ? 0 : 1);
