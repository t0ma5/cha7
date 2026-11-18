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
  check('each of the six reactions accepted, and taking one back', ['👍', '❤️', '😅', '🙏', '👀', '🥲', ''].every((e) => decodePayload(enc({ t: 'react', id: reply.id, e }))?.t === 'react'));
  check('any other reaction refused', decodePayload(enc({ t: 'react', id: reply.id, e: '💩' })) === null && decodePayload(enc({ t: 'react', id: reply.id, e: '<b>' })) === null);
  check('reaction to a malformed id refused', decodePayload(enc({ t: 'react', id: 'x', e: '👍' })) === null);
  check('forwarded text keeps its mark', (decodePayload(enc({ t: 'text', text: 'x', name: 'A', fwd: true })) as { fwd?: boolean })?.fwd === true);
  check('only fwd: true counts as forwarded', !('fwd' in (decodePayload(enc({ t: 'text', text: 'x', name: 'A', fwd: 'yes' })) as object)));
  check('forwarded sync copy keeps its mark', (decodePayload(enc({ t: 'sync', op: 'msg', peer: b.pub, msg: { id: reply.id, ts: 1, kind: 'text', text: 'x', fwd: true } })) as { msg?: { fwd?: boolean } })?.msg?.fwd === true);
  check('file asked of my other devices, and its answer', ['want', 'ready'].every((op) => (decodePayload(enc({ t: 'sync', op, peer: b.pub, id: reply.id })) as { op?: string })?.op === op));
  check('file ask with a malformed id refused', decodePayload(enc({ t: 'sync', op: 'want', peer: b.pub, id: 'x' })) === null);
  check('reaction sync accepted', (decodePayload(enc({ t: 'sync', op: 'react', peer: b.pub, id: reply.id, e: '🙏' })) as { op?: string })?.op === 'react');
}

// P2P chat: signaling payloads and data-channel frames.
{
  const { decodePayload, encodePayload, MAX_SDP_CHARS, MAX_CT_CHARS } = await import('../shared/src/index.ts');
  const { encodeFrame, parseFrame, P2P_MAX_FRAME_CHARS } = await import('../web/src/lib/p2pwire.ts');
  const enc = (o: unknown) => new TextEncoder().encode(JSON.stringify(o));
  const sid = 'S'.repeat(22);
  const sdp = 'v=0\r\no=- 46117317 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=fingerprint:sha-256 AB:CD\r\n';
  const offer = decodePayload(enc({ t: 'p2p', kind: 'offer', sid, sdp }));
  check('p2p offer accepted, SDP untouched', offer?.t === 'p2p' && offer.kind === 'offer' && offer.sdp === sdp && offer.sid === sid);
  check('p2p answer accepted', (decodePayload(enc({ t: 'p2p', kind: 'answer', sid, sdp })) as { kind?: string })?.kind === 'answer');
  const end = decodePayload(enc({ t: 'p2p', kind: 'end', sid, sdp }));
  check('p2p decline + end accepted, and carry no SDP', decodePayload(enc({ t: 'p2p', kind: 'decline', sid }))?.t === 'p2p' && end?.t === 'p2p' && !('sdp' in end));
  check('p2p unknown kind refused', decodePayload(enc({ t: 'p2p', kind: 'candidate', sid, sdp })) === null);
  check('p2p malformed session id refused', decodePayload(enc({ t: 'p2p', kind: 'offer', sid: 'x', sdp })) === null && decodePayload(enc({ t: 'p2p', kind: 'end' })) === null);
  check('p2p offer without SDP refused', decodePayload(enc({ t: 'p2p', kind: 'offer', sid })) === null && decodePayload(enc({ t: 'p2p', kind: 'answer', sid, sdp: 5 })) === null);
  check('p2p SDP that is not SDP refused', decodePayload(enc({ t: 'p2p', kind: 'offer', sid, sdp: 'hello' })) === null && decodePayload(enc({ t: 'p2p', kind: 'offer', sid, sdp: '' })) === null);
  check('p2p SDP with non-ASCII or control characters refused', [`${sdp}a=x:é\r\n`, `${sdp}a=x:\u0000\r\n`, `${sdp}a=x:\t\r\n`].every((x) => decodePayload(enc({ t: 'p2p', kind: 'offer', sid, sdp: x })) === null));
  const pad = (n: number) => sdp + 'a'.repeat(n - sdp.length);
  check('p2p SDP at the cap accepted', decodePayload(enc({ t: 'p2p', kind: 'offer', sid, sdp: pad(MAX_SDP_CHARS) }))?.t === 'p2p');
  check('p2p SDP over the cap refused', decodePayload(enc({ t: 'p2p', kind: 'offer', sid, sdp: pad(MAX_SDP_CHARS + 1) })) === null);
  // Worst case: every line break escaped. Must still fit one payload and one envelope.
  const lines = 'v=0\r\n' + 'a=x\r\n'.repeat((MAX_SDP_CHARS - 5) / 5);
  const sealed = (() => {
    const h = { v: PROTOCOL_VERSION, id: toB64url(randomBytes(16)), from: a.pub, to: b.pub, ts: Date.now(), nonce: toB64url(randomBytes(24)) };
    return { ...h, ct: seal(a.seed, h, { t: 'p2p', kind: 'offer', sid, sdp: lines }), sig: '' };
  })();
  const back = open(b.seed, b.pub, sealed);
  check('largest SDP fits one envelope and round-trips', encodePayload({ t: 'p2p', kind: 'offer', sid, sdp: lines }).length > 0 && sealed.ct.length <= MAX_CT_CHARS && back?.t === 'p2p' && back.kind === 'offer' && back.sdp === lines);

  const id = 'M'.repeat(22);
  const f = parseFrame(encodeFrame({ t: 'msg', id, text: 'hi *there*', ts: 5 }));
  check('p2p message frame round-trips', f?.t === 'msg' && f.id === id && f.text === 'hi *there*' && f.ts === 5);
  check('p2p end frame round-trips', parseFrame(encodeFrame({ t: 'end' }))?.t === 'end');
  check('p2p frame: empty or over-long text not sent', encodeFrame({ t: 'msg', id, text: '', ts: 1 }) === null && encodeFrame({ t: 'msg', id, text: 'x'.repeat(10 * 1024 + 1), ts: 1 }) === null);
  check('p2p frame: 10 KB text sent', encodeFrame({ t: 'msg', id, text: 'x'.repeat(10 * 1024), ts: 1 }) !== null);
  check('p2p frame: text that escapes past the frame cap not sent', encodeFrame({ t: 'msg', id, text: String.fromCharCode(1).repeat(8000), ts: 1 }) === null);
  const bad: unknown[] = [
    'not json', '[]', 'null', '{}', '{"t":"file"}', new ArrayBuffer(4), 7,
    JSON.stringify({ t: 'msg', id: 'x', text: 'a', ts: 1 }),
    JSON.stringify({ t: 'msg', id, text: '', ts: 1 }),
    JSON.stringify({ t: 'msg', id, text: 5, ts: 1 }),
    JSON.stringify({ t: 'msg', id, text: 'a' }),
    JSON.stringify({ t: 'msg', id, text: 'a', ts: -1 }),
    JSON.stringify({ t: 'msg', id, text: 'x'.repeat(10 * 1024 + 1), ts: 1 }),
    JSON.stringify({ t: 'end', pad: 'x'.repeat(P2P_MAX_FRAME_CHARS) }),
  ];
  check('p2p frame: malformed and oversize frames ignored', bad.every((x) => parseFrame(x) === null));
}

// Canonical keys and unknown payload types (audit #4, #1).
{
  const { canonB64url, parseFragment, fromB64url, aeadAD } = await import('../shared/src/index.ts');
  const { openDetailed } = await import('../web/src/lib/e2e.ts');
  const { xchacha20poly1305 } = await import('@noble/ciphers/chacha.js');
  const canon = a.pub;
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const last = alphabet.indexOf(canon[42]);
  const variants = [0, 1, 2, 3].map((k) => canon.slice(0, 42) + alphabet[(last & ~3) | k]);
  const same = variants.every((v) => Buffer.from(fromB64url(v)!).equals(Buffer.from(fromB64url(canon)!)));
  check('4 spellings decode to the same key', same && new Set(variants).size === 4);
  check('canonB64url maps every spelling to one', variants.every((v) => canonB64url(v, 32) === canon));
  const odd = variants.find((v) => v !== canon)!;
  const f = parseFragment(`#c=${odd}.QQ`);
  check('contact link with a variant key names the real inbox', f?.kind === 'contact' && f.pub === canon);

  const encRaw = (obj: object) => {
    const h = { v: PROTOCOL_VERSION, id: toB64url(randomBytes(16)), from: a.pub, to: b.pub, ts: Date.now(), nonce: toB64url(randomBytes(24)) };
    const ct = xchacha20poly1305(pairKey(a.seed, a.pub, b.pub), Buffer.from(h.nonce, 'base64url'), aeadAD(h)).encrypt(
      new TextEncoder().encode(JSON.stringify(obj)),
    );
    return { ...h, ct: Buffer.from(ct).toString('base64url'), sig: 'x'.repeat(86) };
  };
  check('unknown payload type -> wait for update', openDetailed(b.seed, b.pub, encRaw({ t: 'poll', q: 'x' })).unknown === true);
  check('broken known type -> dropped, not kept', openDetailed(b.seed, b.pub, encRaw({ t: 'text' })).unknown === false);
  check('readable payload -> delivered', openDetailed(b.seed, b.pub, encRaw({ t: 'text', text: 'hi', name: 'A' })).payload?.t === 'text');
}

console.log(failures === 0 ? '\nAll e2e checks passed.' : `\n${failures} failed.`);
process.exit(failures ? 1 : 0);
