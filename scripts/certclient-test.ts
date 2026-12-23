// Client test for web/src/lib/cert.ts: which membership certificate the app
// sends, when it fetches a new one from its own inbox, and when it writes one
// to the device's storage. A stand-in fetch plays the inbox; the
// certificates are real ones (shared/src/cert.ts). No servers.
// Run: node scripts/certclient-test.ts

import { ed25519 } from '@noble/curves/ed25519.js';
import { CERT_TTL_MS, H_SIG, H_TS, PROTOCOL_VERSION, certExp, certGetSigningBytes, fromB64url, serverKeyFrom, signCert, signInstance, toB64url, utf8, verifyCert, type ServerKey } from '../shared/src/index.ts';

let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  (${detail})`}`);
  if (!ok) failures++;
};

const DAY = 86_400_000;
const key = await serverKeyFrom(utf8('stand-in server CERT_KEY, 32 bytes or more'));
const person = () => {
  const seed = ed25519.utils.randomSecretKey();
  const pub = toB64url(ed25519.getPublicKey(seed));
  return { v: 1 as const, seed, name: 'Me', cert: '', admin: false, created: 0, backedUpAt: null, pub, sign: (d: Uint8Array) => toB64url(ed25519.sign(d, seed)), xSecret: () => new Uint8Array(32) };
};

// ---------- the stand-in inbox ----------
const asked: { url: string; ok: boolean }[] = [];
/** GET /api/instance answered. */
let instanceAsked = 0;
/** The address the stand-in signs its /api/instance answer for (the real one: the address it was asked at). */
let instanceOrigin = 'http://test';
/** Another key than the server's own, named in /api/instance (null: its own). */
let instanceKey: ServerKey | null = null;
/** What GET /inbox/<key>/cert answers: a status, and for 200 a certificate made `shift` ms from now. */
let answer: { status: number; shift?: number; junk?: boolean } = { status: 200 };
const g = globalThis as Record<string, unknown>;
g.location = { origin: 'http://test', host: 'test', protocol: 'http:' };
g.document = { hidden: false };
Object.defineProperty(globalThis, 'navigator', { value: { onLine: true }, configurable: true });
g.fetch = async (url: string, init?: { headers?: Record<string, string> }) => {
  // Who the server is, with proof (the app asks once, then signs its requests for that key).
  if (url.startsWith('/api/instance?n=')) {
    instanceAsked++;
    const n = url.slice('/api/instance?n='.length);
    const body = JSON.stringify(await signInstance(instanceKey ?? key, instanceOrigin, PROTOCOL_VERSION, n));
    return new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  const m = /^\/inbox\/([A-Za-z0-9_-]{43})\/cert$/.exec(url);
  if (!m) throw new Error(`unexpected request: ${url}`);
  const ts = Number(init?.headers?.[H_TS]);
  const sigOk = ed25519.verify(fromB64url(init?.headers?.[H_SIG] ?? '') ?? new Uint8Array(64), certGetSigningBytes(key.pub, m[1], ts), fromB64url(m[1])!);
  asked.push({ url, ok: sigOk && Math.abs(Date.now() - ts) < 120_000 });
  if (answer.status !== 200) return new Response('', { status: answer.status });
  const body = answer.junk ? '{"cert":"junk"}' : JSON.stringify({ cert: await signCert(key, m[1], Date.now() + (answer.shift ?? 0)) });
  return new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } });
};

const { CertError, certInit, certIntoIdentity, certNow, certRefused, certTake, memberCert } = await import('../web/src/lib/cert.ts');
const good = async (pub: string, cert: string) => verifyCert(key.pub, pub, cert, Date.now());
const reset = () => {
  asked.length = 0;
  answer = { status: 200 };
};

// ---------- a certificate with days left: used as it is ----------
{
  reset();
  const me = person();
  me.cert = await signCert(key, me.pub, Date.now());
  const saved: string[] = [];
  certInit(me, (c) => saved.push(c));
  const c = await memberCert(me);
  check('a stored certificate with days left is sent as it is; nothing is asked, nothing written', c === me.cert && asked.length === 0 && saved.length === 0);
  check('...again and again', (await memberCert(me)) === me.cert && (await memberCert(me)) === me.cert && asked.length === 0);

  // A hello a moment later brings a new one: used from then on, but not written (it adds less than 2 days).
  const fromHello = await signCert(key, me.pub, Date.now() + 60_000);
  certTake(fromHello);
  check('the hello\'s newer certificate is used from then on', (await memberCert(me)) === fromHello && certNow() === fromHello);
  check('...but not written to the device (it adds a minute, not 2 days)', saved.length === 0);
  // An older one (a hello that arrives late, a second tab) never replaces a newer one.
  certTake(me.cert);
  certTake('junk');
  certTake(undefined);
  certTake(42);
  check('an older one, junk or nothing never replaces it', certNow() === fromHello && asked.length === 0);
  // One that adds 2 days is written, once.
  const later = await signCert(key, me.pub, Date.now() + 2 * DAY + 60_000);
  certTake(later);
  certTake(later);
  check('one that lasts 2 days longer is written to the device, once', saved.length === 1 && saved[0] === later && certNow() === later);
}

// ---------- the certificate format from before 15.12.26, or none: fetched first, never sent ----------
for (const [label, stored] of [['the old format (43 characters)', 'c'.repeat(43)], ['no certificate at all', '']] as const) {
  reset();
  const me = person();
  me.cert = stored;
  const saved: string[] = [];
  certInit(me, (c) => saved.push(c));
  const c = await memberCert(me);
  check(`${label}: a new one is fetched from the own inbox before anything is sent`, asked.length === 1 && asked[0].url === `/inbox/${me.pub}/cert` && asked[0].ok && (await good(me.pub, c)), JSON.stringify(asked));
  check(`${label}: what is sent is the new one, never the stored one`, c !== stored && certExp(c) > Date.now() + 6 * DAY);
  check(`${label}: it is written to the device`, saved.length === 1 && saved[0] === c);
  check(`${label}: the next request asks nothing`, (await memberCert(me)) === c && asked.length === 1);
}

// ---------- ended ----------
{
  reset();
  const me = person();
  me.cert = await signCert(key, me.pub, Date.now() - 8 * DAY);
  certInit(me, null);
  const c = await memberCert(me);
  check('an ended certificate (a week away): a new one is fetched first', asked.length === 1 && c !== me.cert && (await good(me.pub, c)));
}
{
  // Several requests at once (the outbox flushing): one fetch for all of them.
  reset();
  const me = person();
  me.cert = 'c'.repeat(43);
  certInit(me, null);
  const all = await Promise.all([memberCert(me), memberCert(me), memberCert(me), memberCert(me)]);
  check('four requests at once: one fetch, the same certificate for all', asked.length === 1 && new Set(all).size === 1);
}
{
  // Almost ended by this device's clock: the margin (5 minutes) keeps it from being sent.
  reset();
  const me = person();
  me.cert = await signCert(key, me.pub, Date.now() - CERT_TTL_MS + 2 * 60_000);
  certInit(me, null);
  const c = await memberCert(me);
  check('2 minutes left: not sent any more, a new one is fetched', asked.length === 1 && c !== me.cert);
}

// ---------- running low: used, and the next one fetched on the side ----------
{
  reset();
  const me = person();
  me.cert = await signCert(key, me.pub, Date.now() - 6 * DAY); // 1 day left
  const saved: string[] = [];
  certInit(me, (c) => saved.push(c));
  const c = await memberCert(me);
  check('1 day left (a socket open for days): the request goes out with it, without waiting', c === me.cert);
  await new Promise((r) => setTimeout(r, 30));
  check('...and the next one was fetched on the side, and written', asked.length === 1 && certExp(certNow()) > Date.now() + 6 * DAY && saved.length === 1);
  check('the request after that uses the new one, with no further fetch', (await memberCert(me)) === saved[0] && asked.length === 1);
}

// ---------- no new one to be had ----------
{
  reset();
  const me = person();
  me.cert = 'c'.repeat(43);
  certInit(me, null);
  for (const [label, a] of [['the inbox is gone (404: removed)', { status: 404 }], ['a server error', { status: 500 }], ['asked to wait (429)', { status: 429 }], ['a junk answer', { status: 200, junk: true }]] as const) {
    answer = a;
    let threw: unknown = null;
    try {
      await memberCert(me);
    } catch (e) {
      threw = e;
    }
    check(`${label}: the request is not sent at all (CertError), the old certificate never goes out`, threw instanceof CertError);
  }
  g.fetch = ((orig) => async (url: string, init: unknown) => (asked.length >= 0 && answer.status === -1 ? Promise.reject(new Error('offline')) : (orig as (u: string, i: unknown) => Promise<Response>)(url, init)))(g.fetch);
  answer = { status: -1 };
  let threw: unknown = null;
  try {
    await memberCert(me);
  } catch (e) {
    threw = e;
  }
  check('no connection: CertError too (the message waits in the outbox)', threw instanceof CertError);
  answer = { status: 200 };
  check('once the inbox answers again, the request goes out', await good(me.pub, await memberCert(me)));
}
{
  // An ended one that can't be renewed while another, still usable one is known: that one is used.
  reset();
  const me = person();
  me.cert = await signCert(key, me.pub, Date.now() - 6 * DAY); // 1 day left
  certInit(me, null);
  answer = { status: 500 };
  check('1 day left and the inbox does not answer: the request still goes out with it', (await memberCert(me)) === me.cert);
}

// ---------- the server refused the certificate (401: ended by its clock; 403) ----------
{
  reset();
  const me = person();
  me.cert = await signCert(key, me.pub, Date.now() - DAY);
  const saved: string[] = [];
  certInit(me, (c) => saved.push(c));
  await memberCert(me);
  check('before any refusal: nothing asked', asked.length === 0);
  check('a refusal: worth one more try', certRefused() === true);
  const c = await memberCert(me);
  check('...and the next request fetches a new certificate first', asked.length === 1 && c !== me.cert && (await good(me.pub, c)));
  check('a second refusal right after: not again (no loop of fetches)', certRefused() === false && (await memberCert(me)) === c && asked.length === 1);
}

// ---------- another account on this device (a restore) starts clean ----------
{
  reset();
  const first = person();
  first.cert = await signCert(key, first.pub, Date.now());
  certInit(first, null);
  await memberCert(first);
  const second = person();
  second.cert = await signCert(key, second.pub, Date.now());
  certInit(second, null);
  const c = await memberCert(second);
  check('another account never gets the first one\'s certificate', c === second.cert && (await good(second.pub, c)) && !(await good(second.pub, first.cert)));
}

// ---------- writing it into the stored identity ----------
{
  const me = person();
  const older = await signCert(key, me.pub, Date.now());
  const newer = await signCert(key, me.pub, Date.now() + 3 * DAY);
  const rec = { v: 1 as const, seed: me.seed, name: 'Me', cert: older, admin: true, created: 5, backedUpAt: 77 };
  const out = certIntoIdentity(newer)(rec);
  check('stored: only the certificate changes in the record', !!out && out.cert === newer && out.name === 'Me' && out.admin === true && out.created === 5 && out.backedUpAt === 77 && out.seed === me.seed);
  check('stored: an older one never replaces a newer one; no record stays no record', certIntoIdentity(older)({ ...rec, cert: newer })?.cert === newer && certIntoIdentity(newer)(undefined) === undefined);
  check('stored: a record with the old format takes the new one', certIntoIdentity(newer)({ ...rec, cert: 'c'.repeat(43) })?.cert === newer);
}

// ---------- the server's key, proved (web/src/lib/serverkey.ts) ----------
{
  check('server key: asked once for all of the above', instanceAsked === 1, String(instanceAsked));
  // (A fresh copy of the module each time: it remembers the key it proved.)
  const fresh = async (tag: string) => (await import(`../web/src/lib/serverkey.ts?${tag}`)) as typeof import('../web/src/lib/serverkey.ts');
  const a = await fresh('a');
  check('server key: the key that signed the answer for this address', (await a.serverKey()) === key.pub && (await a.serverKey()) === key.pub && instanceAsked === 2, String(instanceAsked));
  a.serverKeyHint(key.pub);
  check('server key: a hello that names the same key changes nothing', (await a.serverKey()) === key.pub && instanceAsked === 2);
  a.serverKeyHint(toB64url(ed25519.getPublicKey(ed25519.utils.randomSecretKey())));
  check('server key: a hello that names another key is not believed: the key is asked for again, with proof', (await a.serverKey()) === key.pub && instanceAsked === 3, String(instanceAsked));
  // An answer signed for another address proves nothing here.
  instanceOrigin = 'http://elsewhere';
  const b = await fresh('b');
  const refused = await b.serverKey().then(() => '', (e: unknown) => (e instanceof b.ServerKeyError ? e.message : 'other'));
  check('server key: an answer signed for another address is no proof', /could not prove/.test(refused), refused);
  instanceOrigin = 'http://test';
  check('server key: nothing is kept from a failed try', (await b.serverKey()) === key.pub);
}

console.log(failures ? `\n${failures} check(s) failed.` : '\nAll checks passed.');
process.exit(failures ? 1 : 0);
