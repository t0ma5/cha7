// Unit test for shared/src/cert.ts: the server's key (derived from CERT_KEY),
// membership certificates as its signatures that end after 7 days, when a
// holder renews and stores one, and the /api/instance answer.
// Run: node scripts/cert-test.ts

import { ed25519 } from '@noble/curves/ed25519.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import {
  CERT_MARGIN_MS, CERT_RE, CERT_RENEW_BELOW_MS, CERT_STORE_GAIN_MS, CERT_TTL_MS, INSTANCE_NONCE_RE, PROTOCOL_VERSION, PUBKEY_RE, SIG_RE,
  adminSigningBytes, certBytes, certExp, certGetSigningBytes, joinSigningBytes, certNeedsRenewal, certShape, certUsable, certWorthStoring, fromB64url, instanceBytes, randomBytes,
  serverFingerprint, serverKeyFrom, signCert, signInstance, toB64url, utf8, verifyCert, verifyInstance,
} from '../shared/src/index.ts';

let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  (${detail})`}`);
  if (!ok) failures++;
};

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 15, 12);
const secret = utf8('local-dev-only-cert-key-32-bytes!!');
const member = toB64url(ed25519.getPublicKey(randomBytes(32)));
const other = toB64url(ed25519.getPublicKey(randomBytes(32)));

// ---------- the server's key ----------
const key = await serverKeyFrom(secret);
check('key: a 32-byte public key, base64url', PUBKEY_RE.test(key.pub) && fromB64url(key.pub)?.length === 32);
check('key: the same CERT_KEY gives the same key, every time', (await serverKeyFrom(secret)).pub === key.pub && (await serverKeyFrom(new Uint8Array(secret))).pub === key.pub);
check('key: another CERT_KEY gives another key', (await serverKeyFrom(utf8('another-cert-key-of-32-bytes-or-more'))).pub !== key.pub);
{
  // Written down independently: HKDF-SHA256(CERT_KEY, no salt, "cha7-server-key-v1") is the Ed25519 seed.
  const seed = hkdf(sha256, secret, new Uint8Array(0), utf8('cha7-server-key-v1'), 32);
  check('key: it is Ed25519 from HKDF-SHA256(CERT_KEY, "cha7-server-key-v1")', toB64url(ed25519.getPublicKey(seed)) === key.pub);
  check('key: it is not CERT_KEY itself used as a seed', toB64url(ed25519.getPublicKey(secret.slice(0, 32))) !== key.pub);
}
check('key: the private half cannot be read out', key.priv.extractable === false && key.priv.type === 'private');
{
  let threw = false;
  try {
    await serverKeyFrom(new Uint8Array(31));
  } catch {
    threw = true;
  }
  check('key: a CERT_KEY under 32 bytes is refused', threw);
}
{
  const fp = await serverFingerprint(key.pub);
  check('key: a fingerprint people can compare (5 groups of 4 hex)', /^([0-9a-f]{4} ){4}[0-9a-f]{4}$/.test(fp), fp);
  check('key: the fingerprint is the key\'s alone', (await serverFingerprint(key.pub)) === fp && (await serverFingerprint(member)) !== fp && (await serverFingerprint('junk')) === '');
}

// ---------- a certificate ----------
const cert = await signCert(key, member, NOW);
check('cert: <13 digits>.<86 characters>', CERT_RE.test(cert) && cert.length === 100, cert);
check('cert: ends 7 days after it was made', certExp(cert) === NOW + CERT_TTL_MS && CERT_TTL_MS === 7 * DAY);
check('cert: the signature is Ed25519 by the server key over (context, account key, end)', ed25519.verify(fromB64url(cert.split('.')[1])!, certBytes(member, NOW + CERT_TTL_MS), fromB64url(key.pub)!));
check('cert: the old format (43 characters, no date) is no certificate at all', !CERT_RE.test('a'.repeat(43)));
check('cert: checked with the PUBLIC key alone (another server can do it)', await verifyCert(key.pub, member, cert, NOW));
check('cert: good until its last moment', (await verifyCert(key.pub, member, cert, NOW + CERT_TTL_MS - 1)) && !(await verifyCert(key.pub, member, cert, NOW + CERT_TTL_MS)));
check('cert: a removed member\'s last certificate is refused after 7 days at most', !(await verifyCert(key.pub, member, cert, NOW + 7 * DAY + 1)));
check('cert: not good for another account', !(await verifyCert(key.pub, other, cert, NOW)));
check('cert: not good at another server', !(await verifyCert((await serverKeyFrom(utf8('another-cert-key-of-32-bytes-or-more'))).pub, member, cert, NOW)));
{
  const [exp, sig] = cert.split('.');
  const later = `${Number(exp) + DAY}.${sig}`;
  check('cert: the end date cannot be moved (it is signed)', !(await verifyCert(key.pub, member, later, NOW)));
  const flipped = `${exp}.${sig.slice(0, -2)}${sig.endsWith('AA') ? 'BB' : 'AA'}`;
  check('cert: a changed signature is refused', !(await verifyCert(key.pub, member, flipped, NOW)));
  // Signed by the member themselves instead of the server.
  const self = ed25519.getPublicKey(randomBytes(32));
  check('cert: junk, the old format, nothing: refused', !(await verifyCert(key.pub, member, 'a'.repeat(43), NOW)) && !(await verifyCert(key.pub, member, '', NOW)) && !(await verifyCert(key.pub, member, null, NOW)) && !(await verifyCert(key.pub, member, `${exp}.short`, NOW)) && !(await verifyCert(toB64url(self), member, cert, NOW)));
  // A real signature over a far-off end date (a server bug, or a stolen key used once): not one of ours.
  const far = await signCert(key, member, NOW + 30 * DAY);
  check('cert: one that claims to last longer than 7 days is refused', !(await verifyCert(key.pub, member, far, NOW)) && (await verifyCert(key.pub, member, far, NOW + 30 * DAY)));
}
check('cert: a new one each time it is asked for (a later end)', certExp(await signCert(key, member, NOW + 1000)) === certExp(cert) + 1000);

// ---------- shape, by the front door ----------
check('shape: good', certShape(cert, NOW) === 'ok');
check('shape: ended', certShape(cert, NOW + CERT_TTL_MS) === 'expired' && certShape(cert, NOW + 30 * DAY) === 'expired');
check('shape: the format from before is junk now (no more "try later")', certShape('c'.repeat(43), NOW) === 'bad');
check('shape: missing or junk', certShape('', NOW) === 'bad' && certShape(null, NOW) === 'bad' && certShape(undefined, NOW) === 'bad' && certShape('x', NOW) === 'bad' && certShape(`${cert} `, NOW) === 'bad' && certShape(`1.${'a'.repeat(86)}`, NOW) === 'bad');

// ---------- when a holder renews, and when it writes ----------
check('holder: usable until the end, and with a margin for a device clock that is ahead', certUsable(cert, NOW) && certUsable(cert, NOW + CERT_TTL_MS - CERT_MARGIN_MS - 1, CERT_MARGIN_MS) && !certUsable(cert, NOW + CERT_TTL_MS - CERT_MARGIN_MS, CERT_MARGIN_MS));
check('holder: an old-format or empty one is not usable (never sent)', !certUsable('c'.repeat(43), NOW) && !certUsable('', NOW) && !certUsable(undefined, NOW));
check('holder: asks for a new one when less than 2 days are left', !certNeedsRenewal(cert, NOW) && !certNeedsRenewal(cert, NOW + 5 * DAY - 1) && certNeedsRenewal(cert, NOW + 5 * DAY) && CERT_RENEW_BELOW_MS === 2 * DAY);
check('holder: ...and at once for the old format or none', certNeedsRenewal('c'.repeat(43), NOW) && certNeedsRenewal('', NOW));
{
  // Every connect brings a new certificate. It is written to the device only when it adds 2 days.
  const aDayLater = await signCert(key, member, NOW + DAY);
  const twoDaysLater = await signCert(key, member, NOW + 2 * DAY);
  check('holder: a connect a day later is not written', !certWorthStoring(cert, aDayLater) && CERT_STORE_GAIN_MS === 2 * DAY);
  check('holder: one two days later is', certWorthStoring(cert, twoDaysLater));
  check('holder: the first one is always written (nothing, or the old format, stored)', certWorthStoring('', cert) && certWorthStoring('c'.repeat(43), cert) && certWorthStoring(undefined, cert));
  check('holder: an older one never replaces a newer one; junk never replaces anything', !certWorthStoring(twoDaysLater, cert) && !certWorthStoring(cert, 'junk') && !certWorthStoring('', ''));
  // Connecting every hour for 30 days: how often is the stored one replaced?
  let stored = '';
  let writes = 0;
  for (let h = 0; h < 30 * 24; h++) {
    const got = await signCert(key, member, NOW + h * 3_600_000);
    if (certWorthStoring(stored, got)) {
      stored = got;
      writes++;
    }
  }
  check('holder: 720 connects in 30 days write the device\'s storage 15 times, not 720', writes === 15, String(writes));
  check('holder: ...and the stored one never has less than 5 days left right after a connect', certExp(stored) - (NOW + 30 * DAY) >= 5 * DAY - 3_600_000);
}
check('renewal request: the server it is for is under the signature', toB64url(certGetSigningBytes(key.pub, member, NOW)) !== toB64url(certGetSigningBytes(other, member, NOW)));
{
  // Join and every signed registry action: the same, so what is signed for one server is of no use at another.
  const a = key.pub;
  const b = other;
  const same = (x: Uint8Array, y: Uint8Array) => toB64url(x) === toB64url(y);
  check('join: the server it is for is under the signature', !same(joinSigningBytes(a, 'invite', 'secret', member, NOW), joinSigningBytes(b, 'invite', 'secret', member, NOW)) && same(joinSigningBytes(a, 'invite', 'secret', member, NOW), joinSigningBytes(a, 'invite', 'secret', member, NOW)));
  check('signed actions: the server it is for is under the signature', !same(adminSigningBytes(a, 'delete', [member], NOW, 'n'), adminSigningBytes(b, 'delete', [member], NOW, 'n')));
  check('signed actions: a field can not stand in for the server', !same(adminSigningBytes(a, 'remove', [b], NOW, 'n'), adminSigningBytes(b, 'remove', [a], NOW, 'n')));
}
check('renewal request: signed with the account key over (context, key, time)', certGetSigningBytes(key.pub, member, NOW).length > 0 && toB64url(certGetSigningBytes(key.pub, member, NOW)) !== toB64url(certGetSigningBytes(key.pub, other, NOW)) && toB64url(certGetSigningBytes(key.pub, member, NOW)) !== toB64url(certGetSigningBytes(key.pub, member, NOW + 1)) && toB64url(certGetSigningBytes(key.pub, member, NOW)) !== toB64url(certBytes(member, NOW)));

// ---------- /api/instance ----------
const ORIGIN = 'https://chat.example.org';
const n = toB64url(randomBytes(16));
const ans = await signInstance(key, ORIGIN, PROTOCOL_VERSION, n);
check('instance: the key, the protocol version, the caller\'s value, a signature, and (unsigned) its federation step, nothing else', Object.keys(ans).sort().join() === 'fed,key,n,sig,v' && (ans as { fed?: number }).fed === 4 && ans.key === key.pub && ans.v === PROTOCOL_VERSION && ans.n === n && SIG_RE.test(ans.sig));
check('instance: proves the answerer holds the key', await verifyInstance(ORIGIN, n, ans));
check('instance: ...as plain Ed25519 over (context, address, key, version, value)', ed25519.verify(fromB64url(ans.sig)!, instanceBytes(ORIGIN, key.pub, PROTOCOL_VERSION, n), fromB64url(key.pub)!));
check('instance: an answer for another value is no proof (no replay)', !(await verifyInstance(ORIGIN, toB64url(randomBytes(16)), ans)));
check('instance: an answer given at another address is no proof', !(await verifyInstance('https://evil.example', n, ans)));
check('instance: a changed version or key is refused', !(await verifyInstance(ORIGIN, n, { ...ans, v: ans.v + 1 })) && !(await verifyInstance(ORIGIN, n, { ...ans, key: member })));
check('instance: junk is refused', !(await verifyInstance(ORIGIN, n, null)) && !(await verifyInstance(ORIGIN, n, {})) && !(await verifyInstance(ORIGIN, n, { ...ans, v: '5' })) && !(await verifyInstance(ORIGIN, n, { ...ans, sig: 'x' })));
check('instance: no value sent is allowed (an empty one is signed)', await verifyInstance(ORIGIN, '', await signInstance(key, ORIGIN, PROTOCOL_VERSION, '')));
check('instance: the value is at most 32 url-safe characters', INSTANCE_NONCE_RE.test('') && INSTANCE_NONCE_RE.test('a'.repeat(32)) && !INSTANCE_NONCE_RE.test('a'.repeat(33)) && !INSTANCE_NONCE_RE.test('a b') && !INSTANCE_NONCE_RE.test('a"b'));
check('instance: the key that signs is the key that signs certificates', await verifyCert(ans.key, member, cert, NOW));

console.log(failures ? `\n${failures} check(s) failed.` : '\nAll checks passed.');
process.exit(failures ? 1 : 0);
