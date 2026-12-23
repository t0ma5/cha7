// Unit test for the size padding of sealed payloads (shared/src/protocol.ts:
// padPlain / unpadPlain; web/src/lib/e2e.ts seals the padded frame).
// Run: node scripts/padding-test.ts

import { ed25519 } from '@noble/curves/ed25519.js';
import {
  AEAD_TAG_BYTES, CT_CHARS, MAX_BATCH, MAX_BATCH_BODY_BYTES, MAX_BODY_BYTES, MAX_CT_CHARS, MAX_PADDED_BYTES, MAX_PAYLOAD_BYTES, MAX_RECEIPT_IDS, MAX_SDP_CHARS,
  PAD_BUCKETS, PAD_LEN_BYTES, PAD_MIN_BYTES, PROTOCOL_VERSION,
  decodePayload, encodePayload, epochOf, fromB64url, groupSigningBytes, padBucket, padPlain, parseEnvelope, randomBytes, toB64url, unpadPlain, utf8,
  type Envelope, type Payload,
} from '../shared/src/index.ts';
import { newChain, open, openDetailed, rotatingKeys, seal, sealBytes } from '../web/src/lib/e2e.ts';

let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  (${detail})`}`);
  if (!ok) failures++;
};
const same = (a: Uint8Array | null, b: Uint8Array) => a !== null && a.length === b.length && a.every((x, i) => x === b[i]);
const throws = (f: () => unknown) => {
  try {
    f();
    return false;
  } catch {
    return true;
  }
};
/** A frame with this length written in front, whatever its size. */
const withLen = (frame: Uint8Array, n: number) => {
  const out = frame.slice();
  new DataView(out.buffer).setUint32(0, n, false);
  return out;
};

// ---------- the sizes ----------
check('buckets: 512, doubling, the last one is the largest payload and its length', PAD_BUCKETS.join() === '512,1024,2048,4096,8192,14340', PAD_BUCKETS.join());
check('the smallest and the largest', PAD_BUCKETS[0] === PAD_MIN_BYTES && PAD_BUCKETS[PAD_BUCKETS.length - 1] === MAX_PADDED_BYTES && MAX_PADDED_BYTES === MAX_PAYLOAD_BYTES + PAD_LEN_BYTES);
check('ciphertext lengths: one per bucket', CT_CHARS.join() === '704,1387,2752,5483,10944,19142' && MAX_CT_CHARS === 19142, CT_CHARS.join());
check('ciphertext lengths are what base64url of bucket + tag gives', PAD_BUCKETS.every((b, i) => toB64url(new Uint8Array(b + AEAD_TAG_BYTES)).length === CT_CHARS[i]));

// ---------- every bucket edge ----------
check('an empty payload gets the smallest size', padBucket(0) === 512 && padPlain(new Uint8Array(0)).length === 512);
for (let i = 0; i < PAD_BUCKETS.length; i++) {
  const b = PAD_BUCKETS[i];
  const next = PAD_BUCKETS[i + 1] ?? null;
  const prev = PAD_BUCKETS[i - 1] ?? 0;
  const fits = b - PAD_LEN_BYTES;
  check(`bucket ${b}: the largest payload that fits (${fits}) stays, one byte more moves up`, padBucket(fits) === b && padBucket(fits + 1) === next, `${padBucket(fits)} ${padBucket(fits + 1)}`);
  check(`bucket ${b}: the smallest payload in it (${prev ? prev - PAD_LEN_BYTES + 1 : 0})`, padBucket(prev ? prev - PAD_LEN_BYTES + 1 : 0) === b);
  for (const n of [prev ? prev - PAD_LEN_BYTES + 1 : 0, Math.floor((prev + b) / 2), fits - 1, fits]) {
    const plain = randomBytes(n);
    const frame = padPlain(plain);
    const zeros = frame.subarray(PAD_LEN_BYTES + n).every((x) => x === 0);
    const len = new DataView(frame.buffer).getUint32(0, false);
    if (!(frame.length === b && len === n && zeros && same(unpadPlain(frame), plain))) check(`bucket ${b}: ${n} bytes pad and unpad`, false);
  }
  check(`bucket ${b}: payloads at its edges pad to it and come back`, true);
}

// ---------- the largest payload ----------
check('the largest payload pads to the largest size', padPlain(new Uint8Array(MAX_PAYLOAD_BYTES)).length === MAX_PADDED_BYTES);
check('one byte over is refused', padBucket(MAX_PAYLOAD_BYTES + 1) === null && throws(() => padPlain(new Uint8Array(MAX_PAYLOAD_BYTES + 1))));
check('no length at all is no bucket', padBucket(-1) === null && padBucket(1.5) === null && padBucket(NaN) === null && padBucket(2 ** 32) === null);

// ---------- frames that are refused ----------
{
  const plain = utf8(JSON.stringify({ t: 'text', text: 'hi', name: 'A' }));
  const frame = padPlain(plain);
  check('a good frame comes back', same(unpadPlain(frame), plain));
  check('a frame inside a bigger buffer (a view with an offset) comes back', (() => {
    const buf = new Uint8Array(frame.length + 7);
    buf.fill(0xff);
    buf.set(frame, 5);
    return same(unpadPlain(buf.subarray(5, 5 + frame.length)), plain);
  })());
  check('truncated: no bytes, or fewer than the length takes', [0, 1, 2, 3].every((n) => unpadPlain(frame.subarray(0, n)) === null));
  check('truncated: only the length', unpadPlain(frame.subarray(0, PAD_LEN_BYTES)) === null);
  check('truncated: one byte short, one byte long', unpadPlain(frame.subarray(0, frame.length - 1)) === null && unpadPlain(new Uint8Array([...frame, 0])) === null);
  check('a size between two buckets', [513, 768, 1000, 1023, 1025, 14339, 14341, 16384].every((n) => unpadPlain(withLen(new Uint8Array(n), 10)) === null));
  check('length larger than the buffer', [frame.length - PAD_LEN_BYTES + 1, frame.length, frame.length + 1, 14336, 65536, 0x7fffffff, 0xffffffff].every((n) => unpadPlain(withLen(frame, n)) === null));
  check('corrupt length: a high byte changed', [0, 1].every((i) => {
    const bad = frame.slice();
    bad[i] ^= 0x01;
    return unpadPlain(bad) === null;
  }));
  // Zeros taken for payload can't be told from padding here; what comes out is no payload.
  check('corrupt length: a few bytes more than there are gives no readable payload', same(unpadPlain(withLen(frame, plain.length + 3)), new Uint8Array([...plain, 0, 0, 0])) && decodePayload(unpadPlain(withLen(frame, plain.length + 3))!) === null);
  check('padding that is not zeros', [PAD_LEN_BYTES + plain.length, 300, frame.length - 1].every((i) => {
    const bad = frame.slice();
    bad[i] = 1;
    return unpadPlain(bad) === null;
  }));
  // One payload, one frame: a short payload in a bigger bucket than it needs is refused.
  check('a payload in a bigger bucket than it needs', PAD_BUCKETS.slice(1).every((b) => {
    const big = new Uint8Array(b);
    big.set(frame.subarray(0, PAD_LEN_BYTES + plain.length));
    return unpadPlain(big) === null;
  }));
  check('the largest length in each bucket, and one more', PAD_BUCKETS.every((b) => unpadPlain(withLen(new Uint8Array(b), b - PAD_LEN_BYTES))?.length === b - PAD_LEN_BYTES && unpadPlain(withLen(new Uint8Array(b), b - PAD_LEN_BYTES + 1)) === null));
}

// ---------- sealed envelopes ----------
const NOW = Date.now();
const E = epochOf(NOW);
const user = () => {
  const seed = ed25519.utils.randomSecretKey();
  const chain = newChain(NOW);
  const keys = rotatingKeys(chain, E)!.pub;
  return { seed, pub: toB64url(ed25519.getPublicKey(seed)), keys, secretFor: (k: number) => rotatingKeys(chain, k) };
};
const a = user();
const b = user();
const head = (rm = false) => ({ v: PROTOCOL_VERSION, id: toB64url(randomBytes(16)), from: a.pub, to: b.pub, ts: NOW, k: E, re: E, rk: a.keys.x, ...(rm ? { rm: a.keys.m } : {}) });
const sealTo = (p: Payload, rm = false): Envelope => ({ ...seal(a.seed, head(rm), b.keys, p), sig: 'x'.repeat(86) });
/** The bucket an envelope's ciphertext is in (0 = none). */
const bucketOf = (e: Envelope) => PAD_BUCKETS[CT_CHARS.indexOf(e.ct.length)] ?? 0;
/** What the envelope would be without padding, in characters. */
const unpadded = (e: Envelope, p: Payload) => JSON.stringify(e).length - e.ct.length + Math.ceil(((encodePayload(p).length + AEAD_TAG_BYTES) * 4) / 3);

const id = (ch: string) => ch.repeat(22);
const G = id('g');
const blob = { id: id('B'), key: 'k'.repeat(43), nb: 'n'.repeat(22), n: 1, size: 100 };
const state = (() => {
  const s = { id: G, name: 'Trip', members: [a.pub, b.pub, user().pub], owner: a.pub, ver: 1 };
  return { ...s, sig: toB64url(ed25519.sign(groupSigningBytes(s), a.seed)) };
})();
const sdp = 'v=0\r\no=- 46117317 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=fingerprint:sha-256 AB:CD\r\n' + 'a=candidate:1 1 udp 2113937151 192.0.2.1 54321 typ host\r\n'.repeat(30);
const webp = (() => {
  const le16 = (n: number) => [n & 255, n >> 8];
  const chars = (s: string) => [...s].map((c) => c.charCodeAt(0));
  const bytes = new Uint8Array(4500);
  bytes.set([...chars('RIFF'), 0, 0, 0, 0, ...chars('WEBP'), ...chars('VP8 '), 0, 0, 0, 0, 0, 0, 0, 0x9d, 0x01, 0x2a, ...le16(256), ...le16(256)]);
  return toB64url(bytes);
})();
const quote = { id: id('q'), author: b.pub, kind: 'text' as const, snippet: 'what they said before' };

/** One of every payload type, and the bucket it should land in. */
const kinds: [string, Payload, number][] = [
  ['receipt: delivered, one id', { t: 'receipt', kind: 'delivered', ids: [id('r')] }, 512],
  ['receipt: read, ten ids', { t: 'receipt', kind: 'read', ids: Array.from({ length: 10 }, (_, i) => id(String(i))) }, 512],
  ['receipt: read, in a group', { t: 'receipt', kind: 'read', ids: [id('r')], g: G }, 512],
  [`receipt: the most ids (${MAX_RECEIPT_IDS})`, { t: 'receipt', kind: 'read', ids: Array.from({ length: MAX_RECEIPT_IDS }, () => toB64url(randomBytes(16))) }, 4096],
  ['text: two letters', { t: 'text', text: 'ok', name: 'Ann' }, 512],
  ['text: a sentence', { t: 'text', text: 'See you at the station at half past seven, I will bring the tickets.', name: 'Ann' }, 512],
  ['text: a reply with a quote', { t: 'text', text: 'yes, that one', name: 'Ann', reply: quote }, 512],
  ['text: in a group, with a mention and a timer', { t: 'text', text: 'hello all', name: 'Ann', g: G, mentions: [b.pub], ttl: 3600 }, 512],
  ['text: 400 letters', { t: 'text', text: 'x'.repeat(400), name: 'Ann' }, 512],
  ['text: 600 letters', { t: 'text', text: 'x'.repeat(600), name: 'Ann' }, 1024],
  ['text: 3,000 letters', { t: 'text', text: 'x'.repeat(3000), name: 'Ann' }, 4096],
  ['text: the longest (10 KB)', { t: 'text', text: 'x'.repeat(10 * 1024), name: 'Ann' }, 14340],
  ['edit', { t: 'edit', id: id('m'), text: 'fixed a typo' }, 512],
  ['delete', { t: 'delete', id: id('m') }, 512],
  ['reaction', { t: 'react', id: id('m'), e: '👍' }, 512],
  ['reaction taken back', { t: 'react', id: id('m'), e: '' }, 512],
  ['hello', { t: 'hello', name: 'Newcomer', inv: 'p'.repeat(43) }, 512],
  ['timer', { t: 'timer', ttl: 3600, at: NOW }, 512],
  ['pinned message', { t: 'pin', id: id('m'), at: NOW }, 512],
  ['shared contact', { t: 'contact', pub: user().pub, cname: 'Cy', name: 'Ann' }, 512],
  ['place', { t: 'loc', lat: 59.437, lon: 24.75357, acc: 12, name: 'Ann' }, 512],
  ['photo without a preview', { t: 'media', kind: 'image', name: 'Ann', blob, mime: 'image/jpeg', w: 1600, h: 1200, caption: 'look' }, 512],
  ['photo with a preview', { t: 'media', kind: 'image', name: 'Ann', blob, mime: 'image/jpeg', w: 1600, h: 1200, thumb: 'T'.repeat(1200) }, 2048],
  ['file', { t: 'media', kind: 'file', name: 'Ann', blob, mime: 'application/octet-stream', fname: 'report.pdf' }, 512],
  ['voice note', { t: 'media', kind: 'audio', name: 'Ann', blob, mime: 'audio/webm', dur: 7, wave: '0123456789abcdefghijklmnopqrstuv0123456789abcdef' }, 512],
  ['sync: sent text', { t: 'sync', op: 'msg', peer: b.pub, msg: { id: id('m'), ts: NOW, kind: 'text', text: 'ok' } }, 512],
  ['sync: read', { t: 'sync', op: 'read', peer: b.pub }, 512],
  ['sync: reaction', { t: 'sync', op: 'react', peer: b.pub, id: id('m'), e: '🙏' }, 512],
  ['sync: edit', { t: 'sync', op: 'edit', at: NOW, peer: b.pub, id: id('m'), text: 'fixed' }, 512],
  ['sync: delete', { t: 'sync', op: 'delete', peer: b.pub, id: id('m') }, 512],
  ['sync: contact', { t: 'sync', op: 'contact', peer: b.pub, status: 'accepted', name: 'Bea', alias: '' }, 512],
  ['sync: chat pinned', { t: 'sync', op: 'chat', peer: b.pub, pin: true, arch: false }, 512],
  ['sync: device name', { t: 'sync', op: 'devname', peer: a.pub, dev: id('d'), name: 'Chrome on Windows', auto: true, at: NOW }, 512],
  ['group state', { t: 'gstate', state, names: { [b.pub]: 'Bea' } }, 512],
  ['group: left', { t: 'gleave', g: G }, 512],
  ['group: joined', { t: 'gjoin', g: G, ver: 1 }, 512],
  ['group call: ring', { t: 'gcall', g: G, kind: 'ring', sid: id('s') }, 512],
  ['group call: offer', { t: 'gcall', g: G, kind: 'offer', sid: id('s'), sdp }, 2048],
  ['call: offer', { t: 'p2p', kind: 'call', sid: id('s'), sdp }, 2048],
  ['call: end', { t: 'p2p', kind: 'end', sid: id('s') }, 512],
  ['P2P: the longest SDP', { t: 'p2p', kind: 'offer', sid: id('s'), sdp: 'v=0\r\n' + 'a=x\r\n'.repeat((MAX_SDP_CHARS - 5) / 5) }, 14340],
  ['keys: ask (carries an ML-KEM key)', { t: 'keys', op: 'ask', hx: a.keys.x, hm: a.keys.m }, 2048],
  ['keys: give', { t: 'keys', op: 'give', e: E, ck: toB64url(randomBytes(32)) }, 512],
  ['profile photo', { t: 'avatar', at: NOW, img: webp }, 8192],
  ['small profile photo', { t: 'avatar', at: NOW, img: webp.slice(0, 2000) }, 2048],
  ['profile photo removed', { t: 'avatar', at: NOW, img: '' }, 512],
  ['a star, for my other devices', { t: 'star', stars: [{ p: b.pub, id: id('m'), at: NOW, on: true }] }, 512],
  ['a star taken away, in a group', { t: 'star', stars: [{ p: G, id: id('m'), at: NOW, on: false }] }, 512],
  ['the stars a device had before, a hundred at once', { t: 'star', stars: Array.from({ length: 100 }, () => ({ p: b.pub, id: toB64url(randomBytes(16)), at: NOW, on: true })) }, 14340],
  ['a reaction with a long emoji', { t: 'react', id: id('m'), e: String.fromCodePoint(0x1f469, 0x1f3fd, 0x200d, 0x2764, 0xfe0f, 0x200d, 0x1f48b, 0x200d, 0x1f468, 0x1f3ff) }, 512],
];
const seen = new Set<string>();
for (const [name, p, want] of kinds) {
  seen.add(p.t);
  const valid = decodePayload(encodePayload(p));
  const env = sealTo(p);
  const back = open(b.seed, b.pub, env, b.secretFor);
  const got = bucketOf(env);
  check(
    `${name}: sealed into ${want} bytes, opens to the same payload`,
    valid !== null && got === want && parseEnvelope(env) !== null && fromB64url(env.ct)?.length === want + AEAD_TAG_BYTES && JSON.stringify(back) === JSON.stringify(valid),
    `valid ${valid !== null}, payload ${encodePayload(p).length} bytes, bucket ${got}, opened ${back?.t}`,
  );
}
{
  const { PAYLOAD_TYPES } = await import('../shared/src/index.ts');
  check('every payload type was sealed', PAYLOAD_TYPES.every((t) => seen.has(t)), PAYLOAD_TYPES.filter((t) => !seen.has(t)).join());
}

// ---------- what the server sees ----------
{
  const receipt: Payload = { t: 'receipt', kind: 'delivered', ids: [id('r')] };
  const short: Payload = { t: 'text', text: 'ok', name: 'Ann' };
  const sentence: Payload = { t: 'text', text: 'See you at the station at half past seven, I will bring the tickets.', name: 'Ann' };
  const long: Payload = { t: 'text', text: 'x'.repeat(2000), name: 'Ann' };
  const longest: Payload = { t: 'text', text: 'x'.repeat(10 * 1024), name: 'Ann' };
  const react: Payload = { t: 'react', id: id('m'), e: '👍' };
  const small = [receipt, short, sentence, react].map((p) => sealTo(p));
  const size = (e: Envelope) => JSON.stringify(e).length;
  check('a receipt, a reaction, "ok" and a sentence: envelopes of exactly the same size', new Set(small.map(size)).size === 1 && new Set(small.map((e) => e.ct.length)).size === 1, small.map(size).join());
  check('and none of them the same ciphertext', new Set(small.map((e) => e.ct)).size === small.length);
  check('the same text twice: the same size, another ciphertext', (() => {
    const x = sealTo(short);
    const y = sealTo(short);
    return x.ct.length === y.ct.length && x.ct !== y.ct;
  })());
  for (const [name, p] of [['receipt', receipt], ['short text', short], ['a sentence', sentence], ['2,000 letters', long], ['10 KB text', longest]] as [string, Payload][]) {
    const e = sealTo(p);
    const was = unpadded(e, p);
    console.log(`      ${name}: payload ${encodePayload(p).length} bytes -> ${bucketOf(e)}; envelope ${was} -> ${size(e)} chars (+${size(e) - was}, +${Math.round(((size(e) - was) / was) * 100)}%)`);
  }
  // The inbox hands a device up to 200 waiting envelopes in one frame of at most 512 KB
  // (MAX_DELIVERY_BATCH, MAX_DELIVERY_BYTES in worker/src/inbox.ts): the smallest size must not split it.
  check('200 of the smallest envelopes fit one delivery frame (512 KB)', 200 * size(small[0]) <= 512 * 1024, `${200 * size(small[0])}`);
  const worst = sealTo(longest, true);
  check('the largest envelope (largest bucket, with the announced ML-KEM key) fits one body', bucketOf(worst) === MAX_PADDED_BYTES && size(worst) <= MAX_BODY_BYTES && parseEnvelope(worst) !== null, `${size(worst)}`);
  check('a full batch of the largest envelopes fits one batch body', 2 + MAX_BATCH * (size(worst) + 1) <= MAX_BATCH_BODY_BYTES);
  check('a payload over the limit is not sealed', throws(() => sealBytes(a.seed, head(), b.keys, new Uint8Array(MAX_PAYLOAD_BYTES + 1))));
  check('the largest raw payload is sealed and opened', (() => {
    const e: Envelope = { ...sealBytes(a.seed, head(), b.keys, randomBytes(MAX_PAYLOAD_BYTES)), sig: 'x'.repeat(86) };
    return bucketOf(e) === MAX_PADDED_BYTES && parseEnvelope(e) !== null;
  })());

  // ---------- envelopes that are refused ----------
  const env = sealTo(short);
  const ct = fromB64url(env.ct)!;
  check('an envelope that is not padded (any other ciphertext length) is no envelope', [1, 24, 100, 703, 705, 1386, 19141, 19143, 20480].every((n) => parseEnvelope({ ...env, ct: 'A'.repeat(n) }) === null) && parseEnvelope({ ...env, ct: '' }) === null);
  check('every padded length is an envelope', CT_CHARS.every((n) => parseEnvelope({ ...env, ct: 'A'.repeat(n) }) !== null));
  check('the version before padding is refused', parseEnvelope({ ...env, v: 4 }) === null && parseEnvelope({ ...env, v: PROTOCOL_VERSION + 1 }) === null && PROTOCOL_VERSION === 5);
  check('a ciphertext cut short or made longer does not open', [ct.subarray(0, ct.length - 1), ct.subarray(0, 100), new Uint8Array([...ct, 0]), new Uint8Array(0)].every((c) => open(b.seed, b.pub, { ...env, ct: toB64url(c) }, b.secretFor) === null));
  check('a ciphertext cut to a smaller bucket does not open', open(b.seed, b.pub, { ...sealTo(long), ct: toB64url(fromB64url(sealTo(long).ct)!.subarray(0, 512 + AEAD_TAG_BYTES)) }, b.secretFor) === null);
  check('a changed byte in the padding does not open', (() => {
    const bad = ct.slice();
    bad[400] ^= 1;
    return open(b.seed, b.pub, { ...env, ct: toB64url(bad) }, b.secretFor) === null;
  })());
  check('an unknown payload type still waits for an update, padded like the rest', (() => {
    const e: Envelope = { ...sealBytes(a.seed, head(), b.keys, utf8(JSON.stringify({ t: 'poll', q: 'x' }))), sig: 'x'.repeat(86) };
    return bucketOf(e) === 512 && openDetailed(b.seed, b.pub, e, b.secretFor).unknown === true;
  })());
}

console.log(failures === 0 ? '\nAll padding checks passed.' : `\n${failures} failed.`);
process.exit(failures ? 1 : 0);
