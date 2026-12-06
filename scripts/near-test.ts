// Unit test for a Nearby chat's QR codes (web/src/lib/nearwire.ts): the SDP
// essentials packed small and rebuilt on the other side, the tag that ties a
// code to the two accounts, and the size of the QR code that comes out.
// Run: npm run test:near

import { ed25519 } from '@noble/curves/ed25519.js';
import jsQR from 'jsqr';
import { toB64url } from '../shared/src/index.ts';
import { NEAR_MAX_CANDS, NEAR_QR_PREFIX, fromBase45, nearKey, nearKind, nearToSdp, openNear, packNear, sdpToNear, sealNear, toBase45, unpackNear, type NearDesc } from '../web/src/lib/nearwire.ts';
import { qrPath } from '../web/src/lib/qr.ts';

let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  (${detail})`}`);
  if (!ok) failures++;
};
const throws = (fn: () => unknown): boolean => {
  try {
    fn();
    return false;
  } catch {
    return true;
  }
};
const sdp = (lines: string[]) => lines.join('\r\n') + '\r\n';
const same = (a: NearDesc, b: NearDesc) => JSON.stringify({ ...a, fp: [...a.fp] }) === JSON.stringify({ ...b, fp: [...b.fp] });

// ---------- What browsers write ----------

const FP_A = '75:74:5A:A6:A4:E5:52:F4:A7:67:4C:01:C7:EE:91:3F:21:3D:A2:E3:53:7B:6F:30:86:F2:30:AA:65:FB:04:24';
const FP_B = '0F:1E:2D:3C:4B:5A:69:78:87:96:A5:B4:C3:D2:E1:F0:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF';

/** Chrome, a data channel offer, no camera permission: one made-up ".local" name. */
const chromeOffer = sdp([
  'v=0',
  'o=- 4611731400430051336 2 IN IP4 127.0.0.1',
  's=-',
  't=0 0',
  'a=group:BUNDLE 0',
  'a=extmap-allow-mixed',
  'a=msid-semantic: WMS',
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
  'c=IN IP4 0.0.0.0',
  'a=candidate:1467250027 1 udp 2113937151 6f1a2b3c-4d5e-4f60-8a9b-0c1d2e3f4a5b.local 54400 typ host generation 0 network-cost 999',
  'a=ice-ufrag:4ZcD',
  'a=ice-pwd:2/1muCWoOi3uLifh0NuRHlig',
  'a=ice-options:trickle',
  `a=fingerprint:sha-256 ${FP_A}`,
  'a=setup:actpass',
  'a=mid:0',
  'a=sctp-port:5000',
  'a=max-message-size:262144',
]);

/** Firefox, the answer, with the camera on: a real address, a TCP candidate to drop, attributes in another order. */
const firefoxAnswer = sdp([
  'v=0',
  'o=mozilla...THIS_IS_SDPARTA-99.0 4897254153936123456 0 IN IP4 0.0.0.0',
  's=-',
  't=0 0',
  `a=fingerprint:sha-256 ${FP_B}`,
  'a=group:BUNDLE 0',
  'a=ice-options:trickle',
  'a=msid-semantic:WMS *',
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
  'c=IN IP4 0.0.0.0',
  'a=candidate:0 1 UDP 2122252543 192.168.1.23 51313 typ host',
  'a=candidate:1 1 TCP 2105524479 192.168.1.23 9 typ host tcptype active',
  'a=sendrecv',
  'a=end-of-candidates',
  'a=ice-pwd:8f2d3c4b5a69788796a5b4c3d2e1f001',
  'a=ice-ufrag:3b1c9e7a',
  'a=mid:0',
  'a=setup:active',
  'a=sctp-port:5000',
  'a=max-message-size:1073741823',
]);

/** A phone with everything on: wifi, mobile data, IPv6, a server-reflexive candidate (never sent). */
const busyOffer = chromeOffer.replace(
  /a=candidate:.*\r\n/,
  [
    'a=candidate:1 1 udp 2122197247 2a02:1234:5678:9abc:1c2d:3e4f:5a6b:7c8d 50001 typ host generation 0',
    'a=candidate:2 1 udp 2122131711 fd00::1234 50002 typ host generation 0',
    'a=candidate:3 1 udp 2122066175 2a02:1234:5678:9abc::1 50003 typ host generation 0',
    'a=candidate:4 1 udp 2122262783 100.72.13.5 50004 typ host generation 0',
    'a=candidate:5 1 udp 2122260223 192.168.43.1 50005 typ host generation 0',
    'a=candidate:6 1 udp 2122194687 11111111-2222-4333-8444-555555555555.local 50006 typ host generation 0',
    'a=candidate:7 1 udp 1686052607 203.0.113.9 50007 typ srflx raddr 192.168.43.1 rport 50005 generation 0',
    'a=candidate:8 1 tcp 1518280447 192.168.43.1 9 typ host tcptype active generation 0',
    'a=candidate:9 1 udp 2122260223 fe80::1%wlan0 50009 typ host generation 0',
    '',
  ].join('\r\n'),
);

const offer = sdpToNear(chromeOffer, false);
const answer = sdpToNear(firefoxAnswer, true);
const busy = sdpToNear(busyOffer, false);

check('SDP: the essentials of a Chrome offer', offer.setup === 'actpass' && offer.ufrag === '4ZcD' && offer.pwd === '2/1muCWoOi3uLifh0NuRHlig' && offer.fp.length === 32 && offer.fp[0] === 0x75 && offer.fp[31] === 0x24 && JSON.stringify(offer.cands) === JSON.stringify([{ addr: '6f1a2b3c-4d5e-4f60-8a9b-0c1d2e3f4a5b.local', port: 54400 }]));
check('SDP: the essentials of a Firefox answer (UDP host candidates only)', answer.setup === 'active' && answer.ufrag === '3b1c9e7a' && answer.pwd === '8f2d3c4b5a69788796a5b4c3d2e1f001' && JSON.stringify(answer.cands) === JSON.stringify([{ addr: '192.168.1.23', port: 51313 }]));
check(
  'SDP: many candidates: LAN IPv4 first, then other IPv4, the .local name, one IPv6; no srflx, no TCP, no zone',
  JSON.stringify(busy.cands.map((c) => c.addr)) === JSON.stringify(['192.168.43.1', '100.72.13.5', '11111111-2222-4333-8444-555555555555.local', '2a02:1234:5678:9abc:1c2d:3e4f:5a6b:7c8d']) && busy.cands.length === NEAR_MAX_CANDS,
  JSON.stringify(busy.cands),
);
check('SDP: an offer must be actpass, an answer must not', throws(() => sdpToNear(chromeOffer, true)) && throws(() => sdpToNear(firefoxAnswer, false)));
check(
  'SDP: anything but one plain data channel is refused',
  throws(() => sdpToNear(chromeOffer.replace('a=mid:0', 'a=mid:data'), false)) &&
    throws(() => sdpToNear(chromeOffer.replace('a=sctp-port:5000', 'a=sctp-port:5001'), false)) &&
    throws(() => sdpToNear(chromeOffer.replace('sha-256', 'sha-1'), false)) &&
    throws(() => sdpToNear(chromeOffer + 'm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n', false)) &&
    throws(() => sdpToNear(chromeOffer.replace('a=ice-ufrag:4ZcD', 'a=ice-ufrag:4Z-D'), false)) &&
    throws(() => sdpToNear('', false)),
);
check('SDP: no candidate at all is still a description (the caller says "no network")', sdpToNear(chromeOffer.replace(/a=candidate:.*\r\n/, ''), false).cands.length === 0);

// ---------- Bytes, and the SDP rebuilt from them ----------

for (const [name, d] of [['offer', offer], ['answer', answer], ['busy offer', busy]] as const) {
  const back = unpackNear(packNear(d));
  check(`bytes: ${name} packs and unpacks to the same`, !!back && same(back, d));
  const rebuilt = nearToSdp(back!);
  const again = sdpToNear(rebuilt, d.answer);
  check(`rebuilt SDP: ${name} reads back to the same essentials`, same(again, back!));
  check(`rebuilt SDP: ${name} has what a browser needs`, ['v=0\r\n', 'a=group:BUNDLE 0\r\n', 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n', 'a=mid:0\r\n', 'a=sctp-port:5000\r\n', `a=setup:${d.setup}\r\n`, `a=ice-ufrag:${d.ufrag}\r\n`, `a=ice-pwd:${d.pwd}\r\n`].every((l) => rebuilt.includes(l)) && rebuilt.endsWith('\r\n') && !/[^\r]\n/.test(rebuilt));
}
check('rebuilt SDP: the fingerprint is written as browsers write it', nearToSdp(offer).includes(`a=fingerprint:sha-256 ${FP_A}\r\n`));
check('rebuilt SDP: candidates are plain UDP host lines', nearToSdp(answer).includes('a=candidate:1 1 udp 2130706431 192.168.1.23 51313 typ host\r\n') && !nearToSdp(answer, false).includes('a=candidate'));
check('rebuilt SDP: an IPv6 address survives the trip', sdpToNear(nearToSdp(unpackNear(packNear(busy))!), false).cands[3]!.addr === '2a02:1234:5678:9abc:1c2d:3e4f:5a6b:7c8d');
{
  const v6 = sdpToNear(busyOffer.replace('2a02:1234:5678:9abc:1c2d:3e4f:5a6b:7c8d', 'fd00::1'), false);
  check('bytes: "::" in an IPv6 address is written out in full', unpackNear(packNear(v6))!.cands[3]!.addr === 'fd00:0:0:0:0:0:0:1');
}

{
  const b = packNear(offer);
  check('bytes: cut short, with more behind, or of another version are refused', unpackNear(b.subarray(0, b.length - 1)) === null && unpackNear(Uint8Array.from([...b, 0])) === null && unpackNear(Uint8Array.from([b[0]! + 16, ...b.subarray(1)])) === null && unpackNear(new Uint8Array(0)) === null);
  const all = [0, 1, 7, 127, 128, 255, 256, 65535].map((n) => Uint8Array.from({ length: n % 97 }, (_, i) => (i * 31 + n) & 255));
  check('base45: there and back', all.every((x) => { const y = fromBase45(toBase45(x)); return !!y && y.length === x.length && y.every((v, i) => v === x[i]); }));
  check('base45: only the QR alphanumeric set, never a space at the end', all.every((x) => /^[0-9A-Z $%*+./:-]*$/.test(toBase45(x)) && !toBase45(x).endsWith(' ')));
  check('base45: text that is not base45 is refused', fromBase45('a') === null && fromBase45('AAAA') === null && fromBase45(':::') === null && fromBase45('abc') === null);
}

// ---------- The tag: who made a code, and for whom ----------

const account = () => {
  const seed = ed25519.utils.randomSecretKey();
  return { pub: toB64url(ed25519.getPublicKey(seed)), x: ed25519.utils.toMontgomerySecret(seed) };
};
const alice = account();
const bob = account();
const carol = account();
const mallory = account();

const kAB = nearKey(alice.x, bob.pub)!;
const kBA = nearKey(bob.x, alice.pub)!;
const kAC = nearKey(alice.x, carol.pub)!;
const kMB = nearKey(mallory.x, bob.pub)!;
check('key: both accounts make the same one, and no other pair does', toB64url(kAB) === toB64url(kBA) && toB64url(kAB) !== toB64url(kAC) && toB64url(kAB) !== toB64url(kMB));
check('key: nothing for something that is no account key', nearKey(alice.x, 'nope') === null && nearKey(alice.x, toB64url(new Uint8Array(31))) === null);

// Alice shows her offer; Bob scans it.
const aCode = sealNear(offer, kAB, alice.pub, bob.pub);
const atBob = openNear(aCode.text, kBA, alice.pub, bob.pub);
check("offer: Bob reads Alice's offer", atBob.ok && same(atBob.desc, offer));
check('offer: the kind is read without a key', nearKind(aCode.text) === 'offer' && nearKind('hello') === null && nearKind(NEAR_QR_PREFIX) === null);

// Bob shows his answer; Alice scans it.
const bCode = sealNear(answer, kBA, bob.pub, alice.pub, aCode.bytes);
const atAlice = openNear(bCode.text, kAB, bob.pub, alice.pub, aCode.bytes);
check("answer: Alice reads Bob's answer to her offer", atAlice.ok && same(atAlice.desc, answer) && nearKind(bCode.text) === 'answer');

const refused = (r: ReturnType<typeof openNear>, why: 'other' | 'forged') => !r.ok && r.why === why;
check('refused: a code from a stranger (not a contact: another key)', refused(openNear(sealNear(offer, kMB, mallory.pub, bob.pub).text, kBA, alice.pub, bob.pub), 'forged'));
check("refused: a stranger's code that claims to be Alice's", refused(openNear(sealNear(offer, kMB, alice.pub, bob.pub).text, kBA, alice.pub, bob.pub), 'forged'));
check("refused: Alice's code for Carol, scanned by Bob", refused(openNear(sealNear(offer, kAC, alice.pub, carol.pub).text, kBA, alice.pub, bob.pub), 'forged'));
check("refused: Alice's code for Bob, scanned in the chat with Carol", refused(openNear(aCode.text, nearKey(bob.x, carol.pub)!, carol.pub, bob.pub), 'forged'));
check('refused: my own offer shown back to me', refused(openNear(aCode.text, kAB, bob.pub, alice.pub), 'forged'));
check('refused: an offer where an answer is due, and an answer where an offer is due', refused(openNear(aCode.text, kAB, bob.pub, alice.pub, aCode.bytes), 'forged') && refused(openNear(bCode.text, kAB, bob.pub, alice.pub), 'forged'));
{
  const other = sealNear({ ...offer, ufrag: 'Zz9+' }, kAB, alice.pub, bob.pub);
  check('refused: an answer to another offer of mine', refused(openNear(bCode.text, kAB, bob.pub, alice.pub, other.bytes), 'forged'));
}
{
  // Someone in between swaps the fingerprint (to sit in the middle) or an address: every byte is under the tag.
  const raw = fromBase45(aCode.text.slice(NEAR_QR_PREFIX.length))!;
  let all = true;
  for (let i = 0; i < raw.length; i++) {
    const t = raw.slice();
    t[i] = t[i]! ^ 1;
    if (openNear(NEAR_QR_PREFIX + toBase45(t), kBA, alice.pub, bob.pub).ok) all = false;
  }
  check('refused: any single changed byte (fingerprint, address, password, tag)', all);
  const fp = { ...offer, fp: Uint8Array.from(offer.fp, (b) => b ^ 255) };
  const forged = NEAR_QR_PREFIX + toBase45(Uint8Array.from([...packNear(fp), ...raw.subarray(raw.length - 16)]));
  check("refused: another fingerprint under Alice's tag", refused(openNear(forged, kBA, alice.pub, bob.pub), 'forged'));
}
check('refused: anything that is no Nearby code is "other"', ['', 'hello', 'https://cha7.pages.dev/#i=abc', 'cha7-safety-v1:' + '1'.repeat(60), NEAR_QR_PREFIX, NEAR_QR_PREFIX + 'ZZZ', aCode.text.toLowerCase(), ' ' + aCode.text, aCode.text + '0'].every((t) => refused(openNear(t, kBA, alice.pub, bob.pub), 'other')));
check('seal: an answer needs its offer, an offer takes none', throws(() => sealNear(answer, kBA, bob.pub, alice.pub)) && throws(() => sealNear(offer, kAB, alice.pub, bob.pub, aCode.bytes)));

// ---------- The QR code ----------

/** Drawn as the app draws it (lib/qr.ts, 2 modules of white around it as in Qr.svelte), 3 px a module, and read by the bundled decoder. */
function readBack(text: string): string {
  const { d, size } = qrPath(text, 'Alphanumeric');
  const scale = 3;
  const pad = 2;
  const side = (size + 2 * pad) * scale;
  const px = new Uint8ClampedArray(side * side * 4).fill(255);
  for (const m of d.matchAll(/M(\d+) (\d+)h1v1h-1z/g)) {
    for (let y = 0; y < scale; y++)
      for (let x = 0; x < scale; x++) {
        const i = (((Number(m[2]) + pad) * scale + y) * side + (Number(m[1]) + pad) * scale + x) * 4;
        px[i] = px[i + 1] = px[i + 2] = 0;
      }
  }
  return jsQR(px, side, side, { inversionAttempts: 'dontInvert' })?.data ?? '';
}

const worst = sealNear(busy, kAB, alice.pub, bob.pub);
for (const [name, c] of [['Chrome offer, one .local name', aCode], ['Firefox answer, one IPv4 address', bCode], ['offer with 4 candidates (the most)', worst]] as const) {
  const modules = qrPath(c.text, 'Alphanumeric').size;
  console.log(`      ${name}: ${c.bytes.length} bytes, ${c.text.length} characters, QR version ${(modules - 17) / 4} (${modules} x ${modules} modules, level M)`);
  check(`QR: ${name} is read back by the bundled decoder`, readBack(c.text) === c.text);
}
check('QR: a usual code is at most 120 bytes and version 7 (45 x 45)', aCode.bytes.length <= 120 && bCode.bytes.length <= 120 && qrPath(aCode.text, 'Alphanumeric').size <= 45 && qrPath(bCode.text, 'Alphanumeric').size <= 45);
check('QR: the largest code is at most 170 bytes and version 10 (57 x 57)', worst.bytes.length <= 170 && qrPath(worst.text, 'Alphanumeric').size <= 57);
check('QR: the alphanumeric code is smaller than the same text in byte mode', qrPath(aCode.text, 'Alphanumeric').size < qrPath(aCode.text, 'Byte').size);
{
  const read = readBack(aCode.text);
  const r = openNear(read, kBA, alice.pub, bob.pub);
  check('QR: what was read is the offer, and its SDP is the one Alice made', r.ok && same(sdpToNear(nearToSdp(r.desc), false), offer));
}

console.log(failures === 0 ? '\nAll nearby tests passed.' : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
