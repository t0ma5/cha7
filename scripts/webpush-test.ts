// Unit test for the Web Push payload encryption (worker/src/webpush.ts)
// against the example in RFC 8291, section 5 / appendix A, and for the pure
// parts of the per-sender read budget (shared/src/config.ts).
// Run: npm run test:webpush

import { DEFAULT_CONFIG, OVER_PAYLOAD, PUSH_OVER, PUSH_RING, RING_PAYLOAD, budgetCharge, budgetStep, parseClientFrame, parseConfig, pushMark, senderBudget } from '../shared/src/index.ts';
import { MAX_PUSH_PLAIN, decryptPush, encryptPush } from '../worker/src/webpush.ts';

let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  (${detail})`}`);
  if (!ok) failures++;
};
const b64 = (s: string) => new Uint8Array(Buffer.from(s, 'base64url'));
const out64 = (b: Uint8Array) => Buffer.from(b).toString('base64url');
const rejects = async (p: Promise<unknown>) => p.then(() => false, () => true);

// ---------- RFC 8291: the example ----------
const V = {
  plain: 'When I grow up, I want to be a watermelon',
  asPrivate: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
  asPublic: 'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8',
  uaPrivate: 'q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94',
  uaPublic: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  salt: 'DGv6ra1nlYgDCS1FRnbzlw',
  body:
    'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
};

/** A P-256 private key from its scalar and its public point (WebCrypto has no raw import for private keys). */
const privateKey = (d: string, pub: string) => {
  const p = b64(pub);
  return crypto.subtle.importKey(
    'jwk',
    { kty: 'EC', crv: 'P-256', d, x: out64(p.subarray(1, 33)), y: out64(p.subarray(33, 65)), ext: true },
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits'],
  );
};
const publicKey = (pub: string) => crypto.subtle.importKey('raw', b64(pub), { name: 'ECDH', namedCurve: 'P-256' }, true, []);

const ua = { p256dh: b64(V.uaPublic), auth: b64(V.auth) };
const asKeys = { privateKey: await privateKey(V.asPrivate, V.asPublic), publicKey: await publicKey(V.asPublic) } as CryptoKeyPair;
const body = await encryptPush(new TextEncoder().encode(V.plain), ua, { keys: asKeys, salt: b64(V.salt) });
check('RFC 8291 example: the same body, byte for byte', out64(body) === V.body, out64(body));
check('header: salt, record size 4096, key id of 65 bytes', out64(body.subarray(0, 16)) === V.salt && new DataView(body.buffer).getUint32(16) === 4096 && body[20] === 65);
check('header carries the one-time public key', out64(body.subarray(21, 86)) === V.asPublic);
check('one record: plaintext + delimiter + tag', body.length === 86 + V.plain.length + 1 + 16);

const uaPriv = await privateKey(V.uaPrivate, V.uaPublic);
check('the subscription opens the example', new TextDecoder().decode(await decryptPush(b64(V.body), uaPriv, ua)) === V.plain);

// ---------- Fresh keys every time ----------
const pair = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])) as CryptoKeyPair;
const mine = { p256dh: new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)), auth: crypto.getRandomValues(new Uint8Array(16)) };
const ring = new TextEncoder().encode(RING_PAYLOAD);
const one = await encryptPush(ring, mine);
const two = await encryptPush(ring, mine);
check('the ring payload is exactly {"t":"call"}', RING_PAYLOAD === '{"t":"call"}' && JSON.parse(RING_PAYLOAD).t === 'call');
check('the payload of a call that is over is exactly {"t":"over"}', OVER_PAYLOAD === '{"t":"over"}');
check('the push mark: the three known ones pass, anything else is no push', ['1', PUSH_RING, PUSH_OVER].every((x) => pushMark(x) === x) && ['0', '', 'ring', null].every((x) => pushMark(x) === '0'));
check('round trip with random keys', new TextDecoder().decode(await decryptPush(one, pair.privateKey, mine)) === RING_PAYLOAD);
check('a new salt and a new one-time key each time', out64(one.subarray(0, 16)) !== out64(two.subarray(0, 16)) && out64(one.subarray(21, 86)) !== out64(two.subarray(21, 86)));
check('the payload is not readable in the body', !Buffer.from(one).includes(Buffer.from('call')));
check('another auth secret opens nothing', await rejects(decryptPush(one, pair.privateKey, { ...mine, auth: crypto.getRandomValues(new Uint8Array(16)) })));
const other = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])) as CryptoKeyPair;
check('another subscription opens nothing', await rejects(decryptPush(one, other.privateKey, mine)));
const flipped = one.slice();
flipped[flipped.length - 1] ^= 1;
check('a changed body is refused', await rejects(decryptPush(flipped, pair.privateKey, mine)));
check('bad subscription keys are refused', (await rejects(encryptPush(ring, { p256dh: mine.p256dh.subarray(1), auth: mine.auth }))) && (await rejects(encryptPush(ring, { p256dh: mine.p256dh, auth: mine.auth.subarray(1) }))));
check('a payload over one record is refused', (await rejects(encryptPush(new Uint8Array(MAX_PUSH_PLAIN + 1), mine))) && !(await rejects(encryptPush(new Uint8Array(MAX_PUSH_PLAIN), mine))));

// ---------- The push frame carries the subscription keys ----------
const frame = { t: 'push', endpoint: 'https://fcm.googleapis.com/fcm/send/x', p256dh: out64(mine.p256dh), auth: out64(mine.auth) };
check('push frame with keys parses', JSON.stringify(parseClientFrame(JSON.stringify(frame))) === JSON.stringify(frame));
check('push frame without keys is refused', parseClientFrame(JSON.stringify({ t: 'push', endpoint: frame.endpoint })) === null);
check('push frame with a short key is refused', parseClientFrame(JSON.stringify({ ...frame, p256dh: frame.p256dh.slice(1) })) === null && parseClientFrame(JSON.stringify({ ...frame, auth: 'x' })) === null);
check('push off parses', JSON.stringify(parseClientFrame('{"t":"push","endpoint":null}')) === '{"t":"push","endpoint":null}');

// ---------- Per-sender read budget ----------
check('default budget: 10% of the inbox limit', senderBudget(DEFAULT_CONFIG) === 30_000 && DEFAULT_CONFIG.senderReadShare === 10);
check('budget follows the settings', senderBudget(parseConfig({ inboxDailyReads: 10_000, senderReadShare: 1 })) === 100);
check('share is clamped to 1..100', parseConfig({ senderReadShare: 0 }).senderReadShare === 1 && parseConfig({ senderReadShare: 500 }).senderReadShare === 100);
check('about 50 saves from nothing to the budget', budgetStep(30_000) === 600 && budgetStep(100) === 2 && budgetStep(10) === 1);
check('no rows: nothing added', budgetCharge(0, 600, 0) === 0 && budgetCharge(-5, 600, 0) === 0);
check('whole steps are always added', budgetCharge(1200, 600, 0.999) === 1200 && budgetCharge(1250, 600, 0.999) === 1200);
check('the rest is a full step or nothing, by chance', budgetCharge(300, 600, 0.49) === 600 && budgetCharge(300, 600, 0.5) === 0 && budgetCharge(1, 600, 0) === 600);
check('step 1 counts exactly', budgetCharge(7, 1, 0.9) === 7);
// On average what is added is what was read, however the rows arrive.
// mulberry32: a small generator with a fixed seed, so the test is the same on every run.
let seed = 0x9e3779b9;
const rand = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
for (const rows of [1, 3, 5, 40, 700]) {
  let read = 0;
  let saved = 0;
  while (read < 3_000_000) {
    read += rows;
    saved += budgetCharge(rows, 600, rand());
  }
  check(`requests of ${rows} rows: the saved count stays within 3%`, Math.abs(saved - read) / read < 0.03, `${saved} for ${read}`);
}
// A sender is stopped near the budget, also when every request is small.
const stops: number[] = [];
for (let run = 0; run < 200; run++) {
  let read = 0;
  let saved = 0;
  while (saved < 30_000) {
    read += 4;
    saved += budgetCharge(4, 600, rand());
  }
  stops.push(read);
}
stops.sort((a, b) => a - b);
check('stopped between half and twice the budget in 200 runs', stops[0] > 15_000 && stops[stops.length - 1] < 60_000, `${stops[0]}..${stops[stops.length - 1]}`);

if (failures) {
  console.log(`${failures} web push check(s) failed.`);
  process.exit(1);
}
console.log('All web push checks passed.');
