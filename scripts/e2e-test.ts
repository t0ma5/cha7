// Unit test for web/src/lib/e2e.ts. Run: node scripts/e2e-test.ts

import { ed25519 } from '@noble/curves/ed25519.js';
import { PROTOCOL_VERSION, randomBytes, toB64url, type Envelope } from '../shared/src/index.ts';
import { open, pairKey, seal } from '../web/src/lib/e2e.ts';

let failures = 0;
const check = (name: string, ok: boolean) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
  if (!ok) failures++;
};

const user = () => {
  const seed = ed25519.utils.randomSecretKey();
  return { seed, pub: toB64url(ed25519.getPublicKey(seed)) };
};
const a = user();
const b = user();
const c = user();

function env(from: typeof a, to: string, text: string): Envelope {
  const h = { v: PROTOCOL_VERSION, id: toB64url(randomBytes(16)), from: from.pub, to, ts: Date.now(), nonce: toB64url(randomBytes(24)) };
  return { ...h, ct: seal(from.seed, h, { t: 'text', text, name: 'A' }), sig: 'x'.repeat(86) };
}

const k1 = pairKey(a.seed, a.pub, b.pub);
const k2 = pairKey(b.seed, b.pub, a.pub);
check('both sides derive the same pair key', toB64url(k1) === toB64url(k2));
check('different pair -> different key', toB64url(pairKey(a.seed, a.pub, c.pub)) !== toB64url(k1));

const e = env(a, b.pub, 'secret hello');
const got = open(b.seed, b.pub, e);
check('recipient decrypts', got?.t === 'text' && got.text === 'secret hello');
check('ciphertext does not contain plaintext', !Buffer.from(e.ct, 'base64url').toString('latin1').includes('secret'));
check('third party cannot decrypt', open(c.seed, c.pub, { ...e, to: c.pub }) === null);
check('changed id fails (AD)', open(b.seed, b.pub, { ...e, id: toB64url(randomBytes(16)) }) === null);
check('changed ts fails (AD)', open(b.seed, b.pub, { ...e, ts: e.ts + 1 }) === null);
check('changed sender fails', open(b.seed, b.pub, { ...e, from: c.pub }) === null);
const flipped = Buffer.from(e.ct, 'base64url');
flipped[0] ^= 1;
check('tampered ciphertext fails', open(b.seed, b.pub, { ...e, ct: flipped.toString('base64url') }) === null);
// Reflection: B's ciphertext to A replayed as A->B with swapped headers must fail.
const back = env(b, a.pub, 'from b');
check('reflected ciphertext fails', open(b.seed, b.pub, { ...back, from: a.pub, to: b.pub }) === null);
check('wrong nonce fails', open(b.seed, b.pub, { ...e, nonce: toB64url(randomBytes(24)) }) === null);

const r = (() => {
  const h = { v: PROTOCOL_VERSION, id: toB64url(randomBytes(16)), from: b.pub, to: a.pub, ts: Date.now(), nonce: toB64url(randomBytes(24)) };
  return { ...h, ct: seal(b.seed, h, { t: 'receipt', kind: 'read', ids: [e.id] }), sig: '' };
})();
const rp = open(a.seed, a.pub, r);
check('receipt round-trips', rp?.t === 'receipt' && rp.kind === 'read' && rp.ids[0] === e.id);

let threw = false;
try {
  // 5000 bytes of text (under the 10 KB text cap) that JSON-escapes to ~30 KB.
  env(a, b.pub, String.fromCharCode(1).repeat(5000));
} catch {
  threw = true;
}
check('payload over 14 KB after escaping refused by seal', threw);

// Payload validation for the new message types.
{
  const { decodePayload } = await import('../shared/src/index.ts');
  const enc = (o: unknown) => new TextEncoder().encode(JSON.stringify(o));
  const blob = { id: 'C'.repeat(22), key: 'D'.repeat(43), nb: 'E'.repeat(22), n: 1, size: 100 };
  const media = { t: 'media', kind: 'image', name: 'A', blob, mime: 'image/webp', w: 10, h: 10 };
  check('media payload accepted', decodePayload(enc(media))?.t === 'media');
  check('HTML disguised as image refused', decodePayload(enc({ ...media, mime: 'text/html' })) === null);
  check('SVG image refused', decodePayload(enc({ ...media, mime: 'image/svg+xml' })) === null);
  check('audio with image mime refused', decodePayload(enc({ ...media, kind: 'audio' })) === null);
  check('oversize blob refused', decodePayload(enc({ ...media, blob: { ...blob, size: 11 * 1024 * 1024 } })) === null);
  const reply = { id: 'F'.repeat(22), author: a.pub, kind: 'text', snippet: 'hi' };
  check('reply accepted', (decodePayload(enc({ t: 'text', text: 'x', name: 'A', reply })) as { reply?: unknown })?.reply !== undefined);
  check('bad reply refused', decodePayload(enc({ t: 'text', text: 'x', name: 'A', reply: { ...reply, author: 'x' } })) === null);
  check('edit + delete accepted', decodePayload(enc({ t: 'edit', id: reply.id, text: 'y' }))?.t === 'edit' && decodePayload(enc({ t: 'delete', id: reply.id }))?.t === 'delete');
}

console.log(failures === 0 ? '\nAll e2e checks passed.' : `\n${failures} failed.`);
process.exit(failures ? 1 : 0);
