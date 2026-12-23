// Unit test for web/src/lib/e2e.ts. Run: node scripts/e2e-test.ts

import { ed25519 } from '@noble/curves/ed25519.js';
import { MAX_BODY_BYTES, MAX_CT_CHARS, PROTOCOL_VERSION, epochOf, parseEnvelope, parseRkey, randomBytes, rkeyWithoutPq, toB64url, type Envelope, type Payload } from '../shared/src/index.ts';
import { newChain, open, rotatingKeys, seal, sealBytes, signRkey, verifyRkey, type PubKeys } from '../web/src/lib/e2e.ts';

let failures = 0;
const check = (name: string, ok: boolean) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
  if (!ok) failures++;
};

const NOW = Date.now();
const E = epochOf(NOW);
/** An account: its key and its chain of rotating keys. */
const user = () => {
  const seed = ed25519.utils.randomSecretKey();
  const chain = newChain(NOW);
  const keys = rotatingKeys(chain, E)!.pub;
  return { seed, pub: toB64url(ed25519.getPublicKey(seed)), chain, x: keys.x, keys, secretFor: (k: number) => rotatingKeys(chain, k) };
};
type User = ReturnType<typeof user>;
const a = user();
const b = user();
const c = user();

/** Header of an envelope from `from` to `to`, sealed to `to`'s key of this epoch. */
const head = (from: User, to: User) => ({ v: PROTOCOL_VERSION, id: toB64url(randomBytes(16)), from: from.pub, to: to.pub, ts: NOW, k: E, re: E, rk: from.x });
const sealTo = (from: User, to: User, payload: Payload): Envelope => ({ ...seal(from.seed, head(from, to), to.keys, payload), sig: 'x'.repeat(86) });
const env = (from: User, to: User, text: string): Envelope => sealTo(from, to, { t: 'text', text, name: 'A' });

const e = env(a, b, 'secret hello');
const got = open(b.seed, b.pub, e, b.secretFor);
check('recipient decrypts', got?.t === 'text' && got.text === 'secret hello');
check('ciphertext does not contain plaintext', !Buffer.from(e.ct, 'base64url').toString('latin1').includes('secret'));
check('third party cannot decrypt', open(c.seed, c.pub, { ...e, to: c.pub }, c.secretFor) === null);
check('changed id fails (AD)', open(b.seed, b.pub, { ...e, id: toB64url(randomBytes(16)) }, b.secretFor) === null);
check('changed ts fails (AD)', open(b.seed, b.pub, { ...e, ts: e.ts + 1 }, b.secretFor) === null);
check('changed sender fails', open(b.seed, b.pub, { ...e, from: c.pub }, b.secretFor) === null);
const flipped = Buffer.from(e.ct, 'base64url');
flipped[0] ^= 1;
check('tampered ciphertext fails', open(b.seed, b.pub, { ...e, ct: flipped.toString('base64url') }, b.secretFor) === null);
// Reflection: B's ciphertext to A replayed as A->B with swapped headers must fail.
const back = env(b, a, 'from b');
check('reflected ciphertext fails', open(b.seed, b.pub, { ...back, from: a.pub, to: b.pub }, b.secretFor) === null);
check('another one-time key fails', open(b.seed, b.pub, { ...e, ek: env(a, b, 'x').ek }, b.secretFor) === null);
check('two envelopes with the same text share nothing', (() => {
  const e2 = env(a, b, 'secret hello');
  return e2.ek !== e.ek && e2.ct !== e.ct;
})());

// Hybrid sealing: X25519 and ML-KEM-768 together.
{
  const b64 = (s: string) => Buffer.from(s, 'base64url');
  check('envelope carries an ML-KEM ciphertext of 1088 bytes', b64(e.kc).length === 1088 && e.v === 5);
  check('published ML-KEM key is 1184 bytes', b64(b.keys.m).length === 1184);
  const kc = b64(e.kc);
  kc[100] ^= 1;
  check('tampered ML-KEM ciphertext fails', open(b.seed, b.pub, { ...e, kc: kc.toString('base64url') }, b.secretFor) === null);
  check('ML-KEM ciphertext of another envelope fails', open(b.seed, b.pub, { ...e, kc: env(a, b, 'x').kc }, b.secretFor) === null);
  check('ML-KEM ciphertext of the wrong length fails', open(b.seed, b.pub, { ...e, kc: e.kc.slice(4) }, b.secretFor) === null);
  // Each half alone opens nothing: the right X25519 key with another ML-KEM key, and the other way round.
  const other = rotatingKeys(newChain(NOW), E)!;
  const mine = b.secretFor(E)!;
  check('right X25519 key, wrong ML-KEM key: fails', open(b.seed, b.pub, e, () => ({ x: mine.x, m: other.m, pub: { x: mine.pub.x, m: other.pub.m } })) === null);
  check('right ML-KEM key, wrong X25519 key: fails', open(b.seed, b.pub, e, () => ({ x: other.x, m: mine.m, pub: { x: other.pub.x, m: mine.pub.m } })) === null);
  check('both right: opens (the same keys open again)', open(b.seed, b.pub, e, () => mine)?.t === 'text' && open(b.seed, b.pub, e, () => mine)?.t === 'text');
  check('the two secrets of an epoch differ, and so do epochs', (() => {
    const next = rotatingKeys(b.chain, E + 1)!;
    return next.pub.m !== mine.pub.m && next.pub.x !== mine.pub.x && rotatingKeys(b.chain, E)!.pub.m === mine.pub.m;
  })());

  // A recipient whose keys have no ML-KEM key (an app from before hybrid sealing): never sealed the old way.
  let said = '';
  try {
    seal(a.seed, head(a, b), { x: b.keys.x } as PubKeys, { t: 'text', text: 'x', name: 'A' });
  } catch (err) {
    said = err instanceof Error ? err.message : '';
  }
  check('recipient keys without an ML-KEM key: refused with a clear error', said === 'They need to update cha7.');
  let bad = false;
  try {
    seal(a.seed, head(a, b), { x: b.keys.x, m: b.keys.m.slice(8) }, { t: 'text', text: 'x', name: 'A' });
  } catch {
    bad = true;
  }
  check('recipient ML-KEM key of the wrong length: refused', bad);

  // The published record: one signature over both keys.
  const rec = signRkey(b.seed, b.pub, b.chain, E)!;
  check('published record verifies', verifyRkey(b.pub, rec) && parseRkey(rec)?.m === b.keys.m);
  check('swapped ML-KEM key fails verification', !verifyRkey(b.pub, { ...rec, m: c.keys.m }));
  check('swapped X25519 key fails verification', !verifyRkey(b.pub, { ...rec, x: c.keys.x }));
  check('another epoch fails verification', !verifyRkey(b.pub, { ...rec, e: E + 1 }));
  check('record of another account fails verification', !verifyRkey(c.pub, rec));
  const { m: _m, ...oldRec } = rec;
  check('record without an ML-KEM key: not a usable record, and told apart', parseRkey(oldRec) === null && rkeyWithoutPq(oldRec) && !rkeyWithoutPq(rec) && !rkeyWithoutPq(null));

  // The announced ML-KEM key (`rm`) is optional, and under the cipher's associated data.
  const told = { ...seal(a.seed, { ...head(a, b), rm: a.keys.m }, b.keys, { t: 'text', text: 'hi', name: 'A' }), sig: 'x'.repeat(86) };
  check('envelope with my ML-KEM key opens', open(b.seed, b.pub, told, b.secretFor)?.t === 'text' && parseEnvelope(told)?.rm === a.keys.m);
  check('swapped announced ML-KEM key fails (AD)', open(b.seed, b.pub, { ...told, rm: c.keys.m }, b.secretFor) === null);
  const { rm: _rm, ...stripped } = told;
  check('stripped announced ML-KEM key fails (AD)', open(b.seed, b.pub, stripped, b.secretFor) === null && parseEnvelope(stripped) !== null);
  check('envelope without it parses, old format (no ML-KEM ciphertext) does not', parseEnvelope(e) !== null && (() => {
    const { kc: _kc, ...v3 } = e;
    return parseEnvelope(v3) === null && parseEnvelope({ ...v3, v: 3 }) === null && parseEnvelope({ ...e, v: 3 }) === null && parseEnvelope({ ...e, v: 4 }) === null;
  })());

  // Sizes: the largest payload, with the announced key, still fits one request body.
  const big = { ...seal(a.seed, { ...head(a, b), rm: a.keys.m }, b.keys, { t: 'text', text: 'x'.repeat(10 * 1024), name: 'A' }), sig: 'x'.repeat(86) };
  const lines = 'v=0\r\n' + 'a=x\r\n'.repeat((8000 - 5) / 5);
  const sdp = { ...seal(a.seed, { ...head(a, b), rm: a.keys.m }, b.keys, { t: 'p2p', kind: 'offer', sid: 'S'.repeat(22), sdp: lines }), sig: 'x'.repeat(86) };
  console.log(`      sizes: short text ${JSON.stringify(e).length} chars, with rm ${JSON.stringify(told).length}, 10 KB text with rm ${JSON.stringify(big).length}, largest SDP with rm ${JSON.stringify(sdp).length}`);
  check('10 KB text and the largest SDP, with the announced key, fit one body (24 KB)', JSON.stringify(big).length <= MAX_BODY_BYTES && JSON.stringify(sdp).length <= MAX_BODY_BYTES && parseEnvelope(big) !== null && parseEnvelope(sdp) !== null);
  // A 10 KB text is padded to the largest size already (14 KB payload + its length): the worst case the cipher text cap allows.
  const worst = JSON.stringify(big).length - big.ct.length + MAX_CT_CHARS;
  check('largest possible envelope fits one body', big.ct.length === MAX_CT_CHARS && worst <= MAX_BODY_BYTES);
  check('a short text is padded to the smallest size', b64(e.ct).length === 512 + 16);

  // Speed: a group send to 10 members, and a backlog of 200 (keys worked out once, as the key ring does).
  const members = Array.from({ length: 10 }, user);
  let t0 = performance.now();
  for (const m of members) sealTo(a, m, { t: 'text', text: 'hello group', name: 'A' });
  const cold = performance.now() - t0;
  t0 = performance.now();
  for (const m of members) sealTo(a, m, { t: 'text', text: 'hello group', name: 'A' });
  const warm = performance.now() - t0;
  const backlog = Array.from({ length: 200 }, (_, i) => env(a, b, `m${i}`));
  t0 = performance.now();
  const all = backlog.every((x) => open(b.seed, b.pub, x, () => mine)?.t === 'text');
  const opening = performance.now() - t0;
  console.log(`      speed: seal to 10 members ${cold.toFixed(0)} ms first, ${warm.toFixed(0)} ms after; open 200 in ${opening.toFixed(0)} ms`);
  check('group send to 10 and a backlog of 200 stay fast', all && warm < 500 && opening < 5000);
}

const r = sealTo(b, a, { t: 'receipt', kind: 'read', ids: [e.id] });
const rp = open(a.seed, a.pub, r, a.secretFor);
check('receipt round-trips', rp?.t === 'receipt' && rp.kind === 'read' && rp.ids[0] === e.id);

let threw = false;
try {
  // 5000 bytes of text (under the 10 KB text cap) that JSON-escapes to ~30 KB.
  env(a, b, String.fromCharCode(1).repeat(5000));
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
  check('oversize blob refused', decodePayload(enc({ ...media, blob: { ...blob, size: 25 * 1024 * 1024 + 1 } })) === null);
  // Any other file in a normal chat: only a clean name, a size and the "save only" type.
  const fileMsg = { t: 'media', kind: 'file', name: 'A', blob, mime: 'application/octet-stream', fname: 'report 2026.pdf' };
  const fp = decodePayload(enc({ ...fileMsg, caption: 'the report' }));
  check('file payload accepted, name and caption kept', fp?.t === 'media' && fp.kind === 'file' && fp.mime === 'application/octet-stream' && fp.fname === 'report 2026.pdf' && fp.caption === 'the report' && fp.blob.size === 100);
  check('file: any other type refused (its real type is never sent)', ['application/pdf', 'text/html', 'image/svg+xml', 'image/png', 'audio/webm', 'application/octet-stream; charset=x', ''].every((mime) => decodePayload(enc({ ...fileMsg, mime })) === null) && decodePayload(enc({ ...fileMsg, mime: undefined })) === null);
  check('file type on a photo or audio refused', decodePayload(enc({ ...media, mime: 'application/octet-stream' })) === null && decodePayload(enc({ ...media, kind: 'audio', mime: 'application/octet-stream' })) === null);
  check('file without a name, or with an empty one, refused', decodePayload(enc({ ...fileMsg, fname: undefined })) === null && decodePayload(enc({ ...fileMsg, fname: '' })) === null && decodePayload(enc({ ...fileMsg, fname: 7 })) === null);
  check('file name that is not clean refused (folders, invisible characters, a leading dot, what Windows refuses)', ['../../etc/passwd', 'C:\\Users\\x\\a.txt', 'a\nb.txt', 'cod\u202Egpj.exe', '.htaccess', 'a<b>.txt', ' a.txt'].every((fname) => decodePayload(enc({ ...fileMsg, fname })) === null));
  check('file name over 120 characters refused, 120 accepted', decodePayload(enc({ ...fileMsg, fname: `${'a'.repeat(117)}.pdf` })) === null && decodePayload(enc({ ...fileMsg, fname: `${'a'.repeat(116)}.pdf` }))?.t === 'media' && decodePayload(enc({ ...fileMsg, fname: 'x'.repeat(5000) })) === null);
  check('file with picture size, length or preview refused', [{ w: 10 }, { h: 10 }, { dur: 3 }, { thumb: 'AAAA' }].every((x) => decodePayload(enc({ ...fileMsg, ...x })) === null));
  check('oversize (over 25 MB) or empty file refused', decodePayload(enc({ ...fileMsg, blob: { ...blob, size: 25 * 1024 * 1024 + 1, n: 17 } })) === null && decodePayload(enc({ ...fileMsg, blob: { ...blob, size: 0 } })) === null && decodePayload(enc({ ...fileMsg, blob: { ...blob, size: 25 * 1024 * 1024, n: 17 } }))?.t === 'media');
  check('a media kind a newer app might add is refused', decodePayload(enc({ ...fileMsg, kind: 'sticker' })) === null);
  // A recorded voice note's waveform: 48 levels, one character each (0-9a-v).
  const { WAVE_BARS, encodeWave, decodeWave } = await import('../shared/src/index.ts');
  const voiceMsg = { t: 'media', kind: 'audio', name: 'A', blob, mime: 'audio/webm', dur: 4 };
  const wave = encodeWave(Array.from({ length: WAVE_BARS }, (_, i) => i % 32));
  const vp = decodePayload(enc({ ...voiceMsg, wave }));
  check('voice note with a waveform accepted, waveform kept', vp?.t === 'media' && vp.wave === wave);
  check('waveform: levels clamp to 0-31 and read back as 0-1', encodeWave([-5, 40, 15.6]) === '0vg' && decodeWave('0v')[0] === 0 && decodeWave('0v')[1] === 1);
  check('waveform of the wrong length or with other characters refused', [wave.slice(1), wave + '0', wave.slice(1) + 'w', wave.slice(1) + 'V', 7, ''].every((w) => decodePayload(enc({ ...voiceMsg, wave: w })) === null));
  check('waveform on a photo, a video, a file or an audio file (with a name) refused', decodePayload(enc({ ...media, wave })) === null && decodePayload(enc({ ...fileMsg, wave })) === null && decodePayload(enc({ ...voiceMsg, fname: 'Audio', wave })) === null);
  check('waveform on a view-once voice note refused', decodePayload(enc({ ...voiceMsg, once: true, wave })) === null);
  const syncVoice = decodePayload(enc({ t: 'sync', op: 'msg', peer: b.pub, msg: { id: 'G'.repeat(22), ts: 5, kind: 'audio', text: '', media: { blob, mime: 'audio/webm', dur: 4, wave } } }));
  check('sync copy of a voice note keeps its waveform', syncVoice?.t === 'sync' && syncVoice.op === 'msg' && syncVoice.msg.media?.wave === wave);
  const syncFile = decodePayload(enc({ t: 'sync', op: 'msg', peer: b.pub, msg: { id: 'G'.repeat(22), ts: 5, kind: 'file', text: 'cap', media: { kind: 'file', blob, mime: 'application/octet-stream', fname: 'a.zip' } } }));
  check('sync msg with a file accepted', syncFile?.t === 'sync' && syncFile.op === 'msg' && syncFile.msg.kind === 'file' && syncFile.msg.media?.kind === 'file' && syncFile.msg.media.fname === 'a.zip' && syncFile.msg.media.blob.id === blob.id);
  check('sync msg with a file of another type, or without a name, refused', decodePayload(enc({ t: 'sync', op: 'msg', peer: b.pub, msg: { id: 'G'.repeat(22), ts: 5, kind: 'file', text: '', media: { blob, mime: 'text/html', fname: 'a.html' } } })) === null && decodePayload(enc({ t: 'sync', op: 'msg', peer: b.pub, msg: { id: 'G'.repeat(22), ts: 5, kind: 'file', text: '', media: { blob, mime: 'application/octet-stream' } } })) === null);
  const reply = { id: 'F'.repeat(22), author: a.pub, kind: 'text', snippet: 'hi' };
  check('reply to a file accepted', (decodePayload(enc({ t: 'text', text: 'x', name: 'A', reply: { ...reply, kind: 'file', snippet: 'a.zip' } })) as { reply?: { kind?: string } })?.reply?.kind === 'file');
  check('reply of an unknown kind refused', decodePayload(enc({ t: 'text', text: 'x', name: 'A', reply: { ...reply, kind: 'sticker' } })) === null);
  check('reply accepted', (decodePayload(enc({ t: 'text', text: 'x', name: 'A', reply })) as { reply?: unknown })?.reply !== undefined);
  check('bad reply refused', decodePayload(enc({ t: 'text', text: 'x', name: 'A', reply: { ...reply, author: 'x' } })) === null);
  check('edit + delete accepted', decodePayload(enc({ t: 'edit', id: reply.id, text: 'y' }))?.t === 'edit' && decodePayload(enc({ t: 'delete', id: reply.id }))?.t === 'delete');
  check('each of the six reactions accepted, and taking one back', ['👍', '❤️', '😅', '🙏', '👀', '🥲', ''].every((e) => decodePayload(enc({ t: 'react', id: reply.id, e }))?.t === 'react'));
  check('any other single emoji is a reaction too', (decodePayload(enc({ t: 'react', id: reply.id, e: '💩' })) as { e?: string })?.e === '💩');
  check('what is not one emoji is refused (scripts/emoji-test.ts has the long list)', ['<b>', 'ok', '💩💩', '💩 ', '1'].every((e) => decodePayload(enc({ t: 'react', id: reply.id, e })) === null));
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
  const sealed = sealTo(a, b, { t: 'p2p', kind: 'offer', sid, sdp: lines });
  const back = open(b.seed, b.pub, sealed, b.secretFor);
  check('largest SDP fits one envelope and round-trips', encodePayload({ t: 'p2p', kind: 'offer', sid, sdp: lines }).length > 0 && sealed.ct.length <= MAX_CT_CHARS && back?.t === 'p2p' && back.kind === 'offer' && back.sdp === lines);

  const id = 'M'.repeat(22);
  const f = parseFrame(encodeFrame({ t: 'msg', id, text: 'hi *there*', ts: 5 }));
  check('p2p message frame round-trips', f?.t === 'msg' && f.id === id && f.text === 'hi *there*' && f.ts === 5);
  check('p2p end frame round-trips', parseFrame(encodeFrame({ t: 'end' }))?.t === 'end');
  check('p2p frame: empty or over-long text not sent', encodeFrame({ t: 'msg', id, text: '', ts: 1 }) === null && encodeFrame({ t: 'msg', id, text: 'x'.repeat(10 * 1024 + 1), ts: 1 }) === null);
  check('p2p frame: 10 KB text sent', encodeFrame({ t: 'msg', id, text: 'x'.repeat(10 * 1024), ts: 1 }) !== null);
  check('p2p frame: text that escapes past the frame cap not sent', encodeFrame({ t: 'msg', id, text: String.fromCharCode(1).repeat(8000), ts: 1 }) === null);
  // Replies, acks, reactions and voice-note waveforms.
  const other = 'N'.repeat(22);
  const rf = parseFrame(encodeFrame({ t: 'msg', id, text: 'yes', ts: 5, re: other }));
  check('p2p reply carries the quoted id', rf?.t === 'msg' && rf.re === other);
  check('p2p reply to itself or to a bad id refused', parseFrame(JSON.stringify({ t: 'msg', id, text: 'x', ts: 1, re: id })) === null && parseFrame(JSON.stringify({ t: 'msg', id, text: 'x', ts: 1, re: 'bad' })) === null);
  const ack = parseFrame(encodeFrame({ t: 'ack', id }));
  check('p2p ack round-trips; bad id refused', ack?.t === 'ack' && ack.id === id && parseFrame(JSON.stringify({ t: 'ack', id: 'x' })) === null);
  const rx = parseFrame(encodeFrame({ t: 'react', id, e: '👍' }));
  check('p2p reaction round-trips, and "" takes it back', rx?.t === 'react' && rx.e === '👍' && (parseFrame(JSON.stringify({ t: 'react', id, e: '' })) as { e?: string })?.e === '');
  check('p2p: any single emoji is a reaction', (parseFrame(JSON.stringify({ t: 'react', id, e: '🍕' })) as { e?: string })?.e === '🍕');
  check('p2p: what is not one emoji is refused', parseFrame(JSON.stringify({ t: 'react', id, e: '🍕🍕' })) === null && parseFrame(JSON.stringify({ t: 'react', id, e: 'x'.repeat(50) })) === null);
  const wave = '0123456789abcdefghijklmnopqrstuv0123456789abcdef';
  const vh = parseFrame(encodeFrame({ t: 'file', id, kind: 'audio', mime: 'audio/webm', size: 9, name: 'Voice message', dur: 3, wave }));
  check('p2p voice note carries its waveform', vh?.t === 'file' && vh.wave === wave);
  check('p2p waveform: wrong length, or on a photo, refused', parseFrame(JSON.stringify({ t: 'file', id, kind: 'audio', mime: 'audio/webm', size: 9, name: 'v', wave: wave.slice(1) })) === null && parseFrame(JSON.stringify({ t: 'file', id, kind: 'image', mime: 'image/webp', size: 9, name: 'p', wave })) === null);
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

  // Voice calls: same payload type, their own kinds.
  const asdp = 'v=0\r\no=- 46117317 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=rtpmap:111 opus/48000/2\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=fingerprint:sha-256 AB:CD\r\n';
  const call = decodePayload(enc({ t: 'p2p', kind: 'call', sid, sdp: asdp }));
  check('call accepted, SDP untouched', call?.t === 'p2p' && call.kind === 'call' && call.sdp === asdp && call.sid === sid);
  check('call answer accepted', (decodePayload(enc({ t: 'p2p', kind: 'callanswer', sid, sdp: asdp })) as { kind?: string })?.kind === 'callanswer');
  const taken = decodePayload(enc({ t: 'p2p', kind: 'taken', sid, sdp: asdp }));
  check('"taken" accepted, and carries no SDP', taken?.t === 'p2p' && taken.kind === 'taken' && !('sdp' in taken));
  check('call without an audio line refused', decodePayload(enc({ t: 'p2p', kind: 'call', sid, sdp })) === null && decodePayload(enc({ t: 'p2p', kind: 'callanswer', sid, sdp })) === null);
  check('call with video refused', decodePayload(enc({ t: 'p2p', kind: 'call', sid, sdp: `${asdp}m=video 9 UDP/TLS/RTP/SAVPF 96\r\n` })) === null);
  check('call without SDP or session id refused', decodePayload(enc({ t: 'p2p', kind: 'call', sid })) === null && decodePayload(enc({ t: 'p2p', kind: 'call', sdp: asdp })) === null && decodePayload(enc({ t: 'p2p', kind: 'taken' })) === null);
  check('call SDP over the cap refused', decodePayload(enc({ t: 'p2p', kind: 'call', sid, sdp: asdp + 'a=x:' + 'y'.repeat(MAX_SDP_CHARS) + '\r\n' })) === null);
  check('call kinds a newer app might add are refused', ['callvideo', 'ring', 'answered'].every((kind) => decodePayload(enc({ t: 'p2p', kind, sid, sdp: asdp })) === null));
  check('a P2P chat offer may carry audio (kinds, not SDP, tell them apart)', decodePayload(enc({ t: 'p2p', kind: 'offer', sid, sdp: asdp }))?.t === 'p2p');

  // P2P chat files: the header frame, the name, putting the bytes together.
  const { cleanFileName, FileAssembler, P2P_MAX_FILE_BYTES, P2P_CHUNK_BYTES, P2P_FILE_MIME } = await import('../web/src/lib/p2pwire.ts');
  const head = { t: 'file' as const, id, kind: 'image' as const, mime: 'image/webp', size: 1234, name: 'photo.webp', w: 800, h: 600 };
  const fh = parseFrame(encodeFrame(head));
  check('p2p file header round-trips', fh?.t === 'file' && fh.id === id && fh.kind === 'image' && fh.mime === 'image/webp' && fh.size === 1234 && fh.name === 'photo.webp' && fh.w === 800 && fh.h === 600);
  const ah = parseFrame(encodeFrame({ t: 'file', id, kind: 'audio', mime: 'audio/webm', size: 9, name: 'Voice message', dur: 12 }));
  check('p2p audio header keeps its length', ah?.t === 'file' && ah.kind === 'audio' && ah.dur === 12 && !('w' in ah));
  check('p2p file at the 25 MB cap accepted, one byte over refused', encodeFrame({ ...head, size: P2P_MAX_FILE_BYTES }) !== null && encodeFrame({ ...head, size: P2P_MAX_FILE_BYTES + 1 }) === null);
  const file = (o: object) => parseFrame(JSON.stringify({ t: 'file', id, kind: 'file', mime: P2P_FILE_MIME, size: 10, name: 'a.zip', ...o }));
  check('p2p plain file accepted', file({})?.t === 'file');
  check('p2p file: empty, fractional, negative or huge size refused', [0, 1.5, -1, P2P_MAX_FILE_BYTES + 1, '10', null].every((size) => file({ size }) === null));
  check('p2p file: unknown kind or missing id refused', file({ kind: 'sticker' }) === null && file({ id: 'x' }) === null && file({ id: undefined }) === null);
  check('p2p file: type must fit the kind', [
    { kind: 'image', mime: 'image/svg+xml' }, { kind: 'image', mime: 'text/html' }, { kind: 'image', mime: 'audio/webm' }, { kind: 'image', mime: P2P_FILE_MIME },
    { kind: 'audio', mime: 'image/png' }, { kind: 'audio', mime: 'video/mp4' }, { kind: 'audio', mime: 'audio/webm;codecs=opus' },
    { kind: 'file', mime: 'text/html' }, { kind: 'file', mime: 'image/png' }, { kind: 'file', mime: 5 }, { kind: 'file', mime: undefined },
  ].every((o) => file(o) === null));
  check('p2p file: every allowed image and audio type accepted', ['image/webp', 'image/jpeg', 'image/png'].every((mime) => file({ kind: 'image', mime }) !== null) && ['audio/webm', 'audio/ogg', 'audio/mp4', 'audio/mpeg', 'audio/x-m4a'].every((mime) => file({ kind: 'audio', mime }) !== null));
  check('p2p file: picture size only on images, length only on audio, both in range', file({ w: 5 }) === null && file({ dur: 5 }) === null && file({ kind: 'image', mime: 'image/png', dur: 5 }) === null && file({ kind: 'image', mime: 'image/png', w: 0 }) === null && file({ kind: 'image', mime: 'image/png', w: 20001 }) === null && file({ kind: 'audio', mime: 'audio/ogg', dur: -1 }) === null && file({ kind: 'audio', mime: 'audio/ogg', w: 5 }) === null);
  check('p2p file: name must be text of a sane length', file({ name: 5 }) === null && file({ name: undefined }) === null && file({ name: 'x'.repeat(1001) }) === null);
  const named = (name: string) => (file({ name }) as { name?: string } | null)?.name;
  check('p2p file name: folders dropped', named('C:\\Users\\me\\secret\\a.txt') === 'a.txt' && named('../../etc/passwd') === 'passwd' && named('/tmp/x.bin') === 'x.bin');
  check('p2p file name: control and invisible characters dropped', named('a\u0000b\nc\u202egnp.exe') === 'abcgnp.exe' && named('a\u200bb.txt') === 'ab.txt');
  check('p2p file name: characters Windows refuses replaced, leading dots dropped', named('a<b>:"|?*.txt') === 'a_b______.txt' && named('..hidden') === 'hidden');
  check('p2p file name: empty becomes "file"', named('') === 'file' && named('   ') === 'file' && named('...') === 'file' && named('dir/') === 'file');
  const long = named('é'.repeat(300) + '.tar');
  check('p2p file name: cut to 120 characters, extension kept', !!long && [...long].length === 120 && long.endsWith('.tar') && cleanFileName('x'.repeat(500)).length === 120);
  check('p2p file name: clean names untouched', named('Отчёт 2026 (final).pdf') === 'Отчёт 2026 (final).pdf');

  const asm = new FileAssembler({ t: 'file', id, kind: 'file', mime: P2P_FILE_MIME, size: P2P_CHUNK_BYTES + 3, name: 'a' });
  const chunk = (n: number, v: number) => new Uint8Array(n).fill(v).buffer;
  check('p2p file bytes: filled in order, done at the announced size', asm.add(chunk(P2P_CHUNK_BYTES, 1)) === 'more' && asm.got === P2P_CHUNK_BYTES && asm.add(chunk(3, 2)) === 'done' && asm.bytes[0] === 1 && asm.bytes[P2P_CHUNK_BYTES] === 2 && asm.bytes.length === P2P_CHUNK_BYTES + 3);
  check('p2p file bytes: more than announced refused', asm.add(chunk(1, 3)) === 'bad' && new FileAssembler({ ...asm.head, size: 5 }).add(chunk(6, 0)) === 'bad');
  check('p2p file bytes: empty or over-size frame refused', new FileAssembler({ ...asm.head, size: 99999 }).add(chunk(0, 0)) === 'bad' && new FileAssembler({ ...asm.head, size: 99999 }).add(chunk(P2P_CHUNK_BYTES + 1, 0)) === 'bad');

  // Relay only: what leaves in the SDP (P2P chat and calls).
  const { outgoingSdp } = await import('../web/src/lib/rtc.ts');
  const cands = [
    'v=0', 'o=- 1 2 IN IP4 127.0.0.1', 's=-', 't=0 0', 'm=audio 50000 UDP/TLS/RTP/SAVPF 111', 'c=IN IP4 203.0.113.7', 'a=rtcp:9 IN IP4 203.0.113.7',
    'a=candidate:1 1 udp 2122260223 192.168.1.5 50000 typ host generation 0',
    'a=candidate:2 1 udp 1686052607 203.0.113.7 50001 typ srflx raddr 192.168.1.5 rport 50000',
    'a=candidate:3 1 udp 41885439 198.51.100.9 60000 typ relay raddr 203.0.113.7 rport 50001',
    'a=fingerprint:sha-256 AB:CD',
  ].join('\r\n') + '\r\n';
  const relayed = outgoingSdp(cands, true) ?? '';
  check('relay only off: SDP untouched', outgoingSdp(cands, false) === cands);
  check('relay only: my addresses never leave', !relayed.includes('203.0.113.7') && !relayed.includes('192.168.1.5') && relayed.includes('198.51.100.9') && relayed.includes('raddr 0.0.0.0 rport 0') && relayed.includes('a=fingerprint:sha-256 AB:CD'));
  check('relay only: no relay candidate, nothing goes out', outgoingSdp(cands.replace(/a=candidate:3[^\n]*\n/, ''), true) === null);
}

// Canonical keys and unknown payload types (audit #4, #1).
{
  const { canonB64url, parseFragment, fromB64url } = await import('../shared/src/index.ts');
  const { openDetailed } = await import('../web/src/lib/e2e.ts');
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

  const encRaw = (obj: object): Envelope => ({ ...sealBytes(a.seed, head(a, b), b.keys, new TextEncoder().encode(JSON.stringify(obj))), sig: 'x'.repeat(86) });
  check('unknown payload type -> wait for update', openDetailed(b.seed, b.pub, encRaw({ t: 'poll', q: 'x' }), b.secretFor).unknown === true);
  check('broken known type -> dropped, not kept', openDetailed(b.seed, b.pub, encRaw({ t: 'text' }), b.secretFor).unknown === false);
  check('a key handoff is a known type (never waits for an update)', openDetailed(b.seed, b.pub, encRaw({ t: 'keys', op: 'nope' }), b.secretFor).unknown === false);
  check('readable payload -> delivered', openDetailed(b.seed, b.pub, encRaw({ t: 'text', text: 'hi', name: 'A' }), b.secretFor).payload?.t === 'text');
}

console.log(failures === 0 ? '\nAll e2e checks passed.' : `\n${failures} failed.`);
process.exit(failures ? 1 : 0);
