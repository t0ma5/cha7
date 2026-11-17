// Dev helper: a scripted contact sends a few messages to a local account so the
// chat UI can be looked at. Needs DEV_MODE=1 (bootstrap reusable).
// Usage: node scripts/demo-chat.ts <recipient pub> [name]

import { ed25519 } from '@noble/curves/ed25519.js';
import {
  MEMBER_HEADER,
  PROTOCOL_VERSION,
  envelopeSigningBytes,
  joinSigningBytes,
  randomBytes,
  toB64url,
} from '../shared/src/index.ts';
import { seal } from '../web/src/lib/e2e.ts';

const BASE = process.env.BASE ?? 'http://127.0.0.1:8790';
const to = process.argv[2];
const name = process.argv[3] ?? 'Aino';
if (!to) throw new Error('recipient pub needed');

const seed = ed25519.utils.randomSecretKey();
const pub = toB64url(ed25519.getPublicKey(seed));
const ts = Date.now();
const secret = 'local-dev-bootstrap-secret-0001';
const r = await fetch(`${BASE}/api/bootstrap`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ kind: 'bootstrap', secret, pub, ts, sig: toB64url(ed25519.sign(joinSigningBytes('bootstrap', secret, pub, ts), seed)) }),
});
const cert = (await r.json()).cert as string;

const texts = [
  'Hei! Is this the new messenger?',
  'Looks clean.',
  'Testing a longer one so the line wraps: the quick brown fox jumps over the lazy dog, then naps in the sun for a while.',
  'ok',
  'Short one with a link https://example.com',
];
for (const text of texts) {
  const h = { v: PROTOCOL_VERSION, id: toB64url(randomBytes(16)), from: pub, to, ts: Date.now(), nonce: toB64url(randomBytes(24)) };
  const u = { ...h, ct: seal(seed, h, { t: 'text', text, name }) };
  const res = await fetch(`${BASE}/inbox/${to}/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', [MEMBER_HEADER]: cert },
    body: JSON.stringify({ ...u, sig: toB64url(ed25519.sign(envelopeSigningBytes(u), seed)) }),
  });
  console.log(res.status, text.slice(0, 20));
  await new Promise((res) => setTimeout(res, 150));
}
