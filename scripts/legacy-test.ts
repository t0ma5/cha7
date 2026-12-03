// REMOVE AFTER 2026-12-17, together with web/src/lib/legacy.ts.
//
// Unit test for the one transition window of hybrid sealing: an envelope in
// the old format (v3, X25519 only) that was already waiting in an inbox still
// opens for 7 days after the cutoff, then no more. The clock is a parameter,
// so this test does not depend on today's date. Run: npm run test:legacy

import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { canonical, concat, encodePayload, epochOf, parseEnvelope, randomBytes, toB64url, type Payload } from '../shared/src/index.ts';
import { newChain, rotatingKeys, rotatingPub } from '../web/src/lib/e2e.ts';
import { LEGACY_CUTOFF, LEGACY_WINDOW_MS, openOld } from '../web/src/lib/legacy.ts';

let failures = 0;
const check = (name: string, ok: boolean) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
  if (!ok) failures++;
};

const DAY = 24 * 60 * 60 * 1000;
/** Sent a few days before the update went out. */
const SENT = LEGACY_CUTOFF - 3 * DAY;
const E = epochOf(SENT);
const account = () => {
  const seed = ed25519.utils.randomSecretKey();
  return { seed, pub: toB64url(ed25519.getPublicKey(seed)), chain: newChain(SENT) };
};
const a = account();
const b = account();
const c = account();

/** An envelope exactly as the app before hybrid sealing made it (protocol v3). */
function sealV3(from: typeof a, to: typeof a, payload: Payload, bytes?: Uint8Array) {
  const once = x25519.utils.randomSecretKey();
  const rotating = rotatingPub(to.chain, E)!;
  const h = { v: 3, id: toB64url(randomBytes(16)), from: from.pub, to: to.pub, ts: SENT, k: E, ek: toB64url(x25519.getPublicKey(once)), re: E, rk: rotatingPub(from.chain, E)! };
  const account = x25519.getSharedSecret(ed25519.utils.toMontgomerySecret(from.seed), ed25519.utils.toMontgomery(ed25519.getPublicKey(to.seed)));
  const ikm = concat([x25519.getSharedSecret(once, Buffer.from(rotating, 'base64url')), account]);
  const out = hkdf(sha256, ikm, undefined, canonical('cha7-msgkey-v3', [h.from, h.to, String(h.k), h.ek, rotating]), 56);
  const head = [String(h.v), h.id, h.from, h.to, String(h.ts), String(h.k), h.ek, String(h.re), h.rk];
  const ct = toB64url(xchacha20poly1305(out.subarray(0, 32), out.subarray(32), canonical('cha7-aead-v3', head)).encrypt(bytes ?? encodePayload(payload)));
  return { ...h, ct, sig: toB64url(ed25519.sign(canonical('cha7-msg-v1', [...head, ct]), from.seed)) };
}

const hi: Payload = { t: 'text', text: 'sent before the update', name: 'A' };
const env = sealV3(a, b, hi);
const mine = (k: number) => rotatingKeys(b.chain, k);
const END = LEGACY_CUTOFF + LEGACY_WINDOW_MS;

check('the cutoff is 2026-12-10 UTC, the window 7 days', new Date(LEGACY_CUTOFF).toISOString() === '2026-12-10T00:00:00.000Z' && LEGACY_WINDOW_MS === 7 * DAY);
check('an old-format envelope is not an envelope of this version', parseEnvelope(env) === null);
const got = openOld(b, env, mine, LEGACY_CUTOFF - DAY);
check('before the cutoff it opens', got?.payload?.t === 'text' && got.payload.text === 'sent before the update' && got.from === a.pub && got.id === env.id && got.ts === SENT);
check('on the cutoff day and 6 days after it still opens', openOld(b, env, mine, LEGACY_CUTOFF)?.payload?.t === 'text' && openOld(b, env, mine, LEGACY_CUTOFF + 6 * DAY)?.payload?.t === 'text' && openOld(b, env, mine, END - 1)?.payload?.t === 'text');
check('7 days after the cutoff it is refused, and ever after', openOld(b, env, mine, END) === null && openOld(b, env, mine, END + 1) === null && openOld(b, env, mine, END + 365 * DAY) === null);

const now = LEGACY_CUTOFF + DAY;
check('not for me: refused', openOld(c, env, (k) => rotatingKeys(c.chain, k), now) === null && openOld(c, { ...env, to: c.pub }, (k) => rotatingKeys(c.chain, k), now) === null);
check('a bad signature: refused', openOld(b, { ...env, sig: sealV3(a, b, hi).sig }, mine, now) === null);
check('changed header (id, time, sender, announced key): refused', [{ id: toB64url(randomBytes(16)) }, { ts: SENT + 1 }, { from: c.pub }, { rk: rotatingPub(c.chain, E)! }, { k: E + 1 }].every((x) => openOld(b, { ...env, ...x }, mine, now) === null));
const bad = Buffer.from(env.ct, 'base64url');
bad[0] ^= 1;
check('a tampered ciphertext: refused', openOld(b, { ...env, ct: bad.toString('base64url') }, mine, now) === null);
check('a key that is gone: refused', openOld(b, env, () => null, now) === null && openOld(b, env, (k) => rotatingKeys(newChain(SENT), k), now) === null);
check('a key handoff (epoch 0) is not taken in the old format', openOld(b, { ...env, k: 0 }, mine, now) === null);
check('other versions and nonsense: refused', [{ ...env, v: 2 }, { ...env, v: 4 }, { ...env, extra: 1 }, null, 'x', {}].every((x) => openOld(b, x, mine, now) === null));
const poll = openOld(b, sealV3(a, b, hi, new TextEncoder().encode(JSON.stringify({ t: 'poll', q: 'x' }))), mine, now);
check('an unknown payload type is told apart, as in the new format', poll !== null && poll.payload === null && poll.unknown === true);

console.log(failures === 0 ? '\nAll legacy checks passed.' : `\n${failures} failed.`);
process.exit(failures ? 1 : 0);
