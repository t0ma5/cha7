// Unit test for the passkey backup: web/src/lib/passkeycrypto.ts, the data
// blob's payload in web/src/lib/backup.ts, and the limits and signing bytes
// in shared/src/passkey.ts. Run: node scripts/passkey-test.ts
//
// The passkey itself (WebAuthn, the PRF extension) is not here: its secret is
// stood in for by 32 random bytes. The server's part is in scripts/smoke.ts.

import { ed25519 } from '@noble/curves/ed25519.js';
import {
  MAX_PK_DATA_BYTES,
  MAX_PK_META_BYTES,
  MAX_PK_PER_ACCOUNT,
  PK_FOR_RE,
  PK_ID_RE,
  PK_META_RE,
  PK_WRAP_BYTES,
  PK_WRAP_RE,
  adminSigningBytes,
  fromB64url,
  linkPutSigningBytes,
  canonical,
  concat,
  fromUtf8,
  parseApiPath,
  parsePkFor,
  pkDataSigningBytes,
  pkFor,
  utf8,
  randomBytes,
  toB64url,
} from '../shared/src/index.ts';
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { PK_BOX_BYTES, PK_DATA_VERSION, PK_PRF_INPUT, PK_VERSION, PkError, dataHash, makeWrap, openChainFor, openData, openMeta, openWrap, pkBox, pkId, pkPub, sealChainFor, sealData, sealMeta } from '../web/src/lib/passkeycrypto.ts';
import { buildPayload, chainText, parsePasskeyPayload, passkeyPayload } from '../web/src/lib/backup.ts';
import type { Contact, Message } from '../web/src/lib/db.ts';
import { newChain, rotatingPub } from '../web/src/lib/e2e.ts';

let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  (${detail})`}`);
  if (!ok) failures++;
};
/** Why a call was refused (a PkError's `why`), 'other' for any other error, '' if it went through. */
const why = (fn: () => unknown): string => {
  try {
    fn();
    return '';
  } catch (e) {
    return e instanceof PkError ? e.why : 'other';
  }
};
const same = (a: Uint8Array, b: Uint8Array) => Buffer.from(a).equals(Buffer.from(b));
const flip = (b: Uint8Array, i: number) => {
  const c = new Uint8Array(b);
  c[i] ^= 1;
  return c;
};

const friendOf = () => toB64url(ed25519.getPublicKey(ed25519.utils.randomSecretKey()));
const seed = ed25519.utils.randomSecretKey();
const pub = toB64url(ed25519.getPublicKey(seed));
const prf = randomBytes(32);
const otherPrf = randomBytes(32);
const otherSeed = ed25519.utils.randomSecretKey();

// ---------- The wrap ----------
const { id, wrap } = makeWrap(prf, seed);
const wrapBytes = fromB64url(wrap)!;
check('the PRF input is the fixed label', Buffer.from(PK_PRF_INPUT).toString() === 'cha7-passkey-backup-v1');
check('a wrap is 73 bytes and starts with the version', wrapBytes.length === PK_WRAP_BYTES && PK_WRAP_BYTES === 73 && wrapBytes[0] === PK_VERSION && PK_VERSION === 1);
check('a wrap and its id have the shapes the server takes', PK_WRAP_RE.test(wrap) && PK_ID_RE.test(id));
check('the id comes from the passkey secret alone', id === pkId(prf) && id !== pkId(otherPrf) && makeWrap(prf, otherSeed).id === id);
check('the id is not part of the secret (16 bytes of their own)', fromB64url(id)!.length === 16 && !Buffer.from(prf).includes(Buffer.from(fromB64url(id)!)));
{
  const w = openWrap(prf, wrap);
  check('round trip: the wrap gives the seed back', same(w.seed, seed) && w.pub === pub && w.id === id && pkPub(seed) === pub);
}
check('two wraps of the same seed differ (random nonce)', makeWrap(prf, seed).wrap !== wrap);
check('wrong PRF: the wrap stays shut', why(() => openWrap(otherPrf, wrap)) === 'wrap');
check('a changed wrap is refused', why(() => openWrap(prf, toB64url(flip(wrapBytes, 40)))) === 'wrap');
check('a short PRF answer is refused', why(() => makeWrap(randomBytes(16), seed)) === 'prf' && why(() => openWrap(randomBytes(8), wrap)) === 'prf');
check('a seed of the wrong length is not wrapped', why(() => makeWrap(prf, randomBytes(31))) === 'wrap');
{
  // Unknown version byte: refused as such, whatever follows.
  const v2 = new Uint8Array(wrapBytes);
  v2[0] = 2;
  check('unknown wrap version -> refused', why(() => openWrap(prf, toB64url(v2))) === 'version');
  check('a wrap of another length is refused', why(() => openWrap(prf, toB64url(wrapBytes.subarray(0, 72)))) === 'wrap' && why(() => openWrap(prf, '')) === 'wrap');
}
{
  // Swapped id: a wrap made for another passkey (another id), handed out under this one's.
  const theirs = makeWrap(otherPrf, seed);
  check('swapped id: another passkey\'s wrap of the same account does not open', theirs.id !== id && why(() => openWrap(prf, theirs.wrap)) === 'wrap');
}

// ---------- The data blob ----------
const json = JSON.stringify({ hello: 'world', n: 1 });
const data = sealData(seed, json);
check('data starts with the version and opens again', data[0] === PK_DATA_VERSION && PK_DATA_VERSION === 2 && openData(seed, pub, data) === json);
{
  // A blob stored before the chain was sealed per passkey (first byte 1, same sealing): it still opens.
  const key = hkdf(sha256, seed, PK_PRF_INPUT, utf8('data'), 32);
  const nonce = randomBytes(24);
  const old = concat([new Uint8Array([1]), nonce, xchacha20poly1305(key, nonce, canonical('cha7-pk-data-v1', [pub])).encrypt(utf8(json))]);
  check('a data blob stored in the first format still opens', openData(seed, pub, old) === json);
}
check('two seals of the same data differ (random nonce)', !same(sealData(seed, json), data));
check('a changed data blob is refused', why(() => openData(seed, pub, flip(data, data.length - 1))) === 'data');
{
  const v2 = new Uint8Array(data);
  v2[0] = 9;
  check('unknown data version -> refused', why(() => openData(seed, pub, v2)) === 'version');
  check('an empty data blob is refused', why(() => openData(seed, pub, new Uint8Array())) === 'data');
}
{
  // Swapped account: the server hands out another account's data with my wrap.
  const theirPub = toB64url(ed25519.getPublicKey(otherSeed));
  const theirs = sealData(otherSeed, json);
  check('swapped account: another account\'s data does not open with my seed', why(() => openData(seed, pub, theirs)) === 'data');
  check('swapped account: a seed that is not the account\'s is refused before anything is opened', why(() => openData(otherSeed, pub, data)) === 'account' && why(() => openData(seed, theirPub, data)) === 'account');
}
{
  // The whole restore, as a blank device does it.
  const w = openWrap(prf, wrap);
  check('restore: wrap, then data, with nothing but the passkey secret', openData(w.seed, w.pub, data) === json);
}
check('the hash of the data follows its content', dataHash(json) === dataHash(json) && dataHash(json) !== dataHash(json + ' ') && /^[A-Za-z0-9_-]{43}$/.test(dataHash(json)));

// ---------- Caps ----------
check('limits: 8 passkeys, 256 KB of data, 2200 B of label', MAX_PK_PER_ACCOUNT === 8 && MAX_PK_DATA_BYTES === 256 * 1024 && MAX_PK_META_BYTES === 2200);
{
  const room = MAX_PK_DATA_BYTES - 1 - 24 - 16;
  check('data up to the limit is sealed', sealData(seed, 'x'.repeat(room)).length === MAX_PK_DATA_BYTES);
  check('data over the limit is refused', why(() => sealData(seed, 'x'.repeat(room + 1))) === 'big');
}

// ---------- A passkey's label ----------
const cred = toB64url(randomBytes(32));
const meta = sealMeta(seed, id, { label: 'Saved on iPhone', host: 'cha7.pages.dev', cred, created: 1_796_000_000_000 });
{
  const m = openMeta(seed, id, meta);
  check('label round trip', m?.label === 'Saved on iPhone' && m.host === 'cha7.pages.dev' && m.cred === cred && m.created === 1_796_000_000_000);
  check('a label has the shape the server takes', PK_META_RE.test(meta) && fromB64url(meta)!.length <= MAX_PK_META_BYTES);
  check('a label does not open for another id', openMeta(seed, pkId(otherPrf), meta) === null);
  check('a label does not open for another account', openMeta(otherSeed, id, meta) === null);
  check('junk is no label', openMeta(seed, id, 'AAAA') === null && openMeta(seed, id, '***') === null);
  // A credential id too long for the label is left out; label and address are cut to size.
  const long = sealMeta(seed, id, { label: 'L'.repeat(200), host: 'h'.repeat(300), cred: toB64url(randomBytes(2000)), created: 5 });
  const lm = openMeta(seed, id, long);
  check('an over-long credential id is left out, the label still fits', fromB64url(long)!.length <= MAX_PK_META_BYTES && lm?.cred === '' && lm.label.length === 40 && lm.host.length === 100 && PK_META_RE.test(long));
  const mid = sealMeta(seed, id, { label: 'Security key', host: 'cha7.pages.dev', cred: toB64url(randomBytes(128)), created: 5 });
  check('a 128-byte credential id fits', (openMeta(seed, id, mid)?.cred.length ?? 0) > 100);
}

// ---------- The chain, sealed to a passkey ----------
{
  const box = pkBox(prf);
  const plain = utf8('{"e":20000,"ck":"x"}');
  const copy = sealChainFor(box, pub, id, plain);
  check('box keys: X25519 and ML-KEM-768 public keys, from the passkey secret alone', fromB64url(box)!.length === PK_BOX_BYTES && PK_BOX_BYTES === 32 + 1184 && pkBox(prf) === box && pkBox(otherPrf) !== box);
  check('a copy sealed with the public keys alone opens with the passkey secret', same(openChainFor(prf, pub, id, copy), plain));
  check('two copies of the same chain differ', sealChainFor(box, pub, id, plain) !== copy);
  check('a copy carries a one-time key and an ML-KEM ciphertext', fromB64url(copy)!.length === 32 + 1088 + 24 + plain.length + 16);
  check('another passkey does not open it', why(() => openChainFor(otherPrf, pub, id, copy)) === 'chain');
  check('the account key is no part of opening it: the seed alone gives nothing', !Buffer.from(fromB64url(copy)!).includes(Buffer.from(plain)));
  check('a copy does not open under another account or another id', why(() => openChainFor(prf, friendOf(), id, copy)) === 'chain' && why(() => openChainFor(prf, pub, pkId(otherPrf), copy)) === 'chain');
  const raw = fromB64url(copy)!;
  check('a changed one-time key, ciphertext or body is refused', [5, 40, 32 + 1088 + 30].every((i) => why(() => openChainFor(prf, pub, id, toB64url(flip(raw, i)))) === 'chain'));
  check('junk is no copy, junk is no box', why(() => openChainFor(prf, pub, id, 'AAAA')) === 'chain' && why(() => sealChainFor('AAAA', pub, id, plain)) === 'chain' && why(() => sealChainFor(toB64url(randomBytes(PK_BOX_BYTES - 1)), pub, id, plain)) === 'chain');
  const withBox = sealMeta(seed, id, { label: 'Saved on iPhone', host: 'cha7.pages.dev', cred: toB64url(randomBytes(128)), created: 5, box });
  check('a label carries the box keys and still fits', openMeta(seed, id, withBox)?.box === box && PK_META_RE.test(withBox) && fromB64url(withBox)!.length <= MAX_PK_META_BYTES);
  check('a label without box keys reads as one (saved earlier)', openMeta(seed, id, meta)?.box === undefined && openMeta(seed, id, sealMeta(seed, id, { label: 'x', host: 'y', cred: '', created: 1, box: 'short' }))?.box === undefined);
}

// ---------- The payload: what goes in, what comes back ----------
const me = { v: 1 as const, seed, name: 'Tester', cert: 'c'.repeat(43), admin: true, created: 7, backedUpAt: 123 };
const chain = newChain(Date.now());
const friend = toB64url(ed25519.getPublicKey(ed25519.utils.randomSecretKey()));
const blocked = toB64url(ed25519.getPublicKey(ed25519.utils.randomSecretKey()));
const photo = 'UklGRg' + 'A'.repeat(200);
const contacts: Contact[] = [
  { pub: friend, name: 'Bea', alias: 'B', status: 'accepted', added: 1, lastTs: 50, lastText: 'a secret line', lastOut: true, lastAl: 'a'.repeat(22), lastAlN: 3, unread: 4, pinned: true, verified: true, ttl: 3600, ttlAt: 9, av: { at: 5, img: photo }, avSent: 3 },
  { pub: blocked, name: 'Spam', alias: '', status: 'blocked', added: 2, lastTs: 0, lastText: 'buy now', unread: 0 },
];
const invites = { ['i'.repeat(43)]: Date.now() + 3600_000 };
const labels = { [friend]: 'Bea from work' };
const messages: Message[] = [{ peer: friend, id: 'B'.repeat(22), out: false, text: 'never in a passkey backup', ts: 5, status: 'seen' }];

const payload = passkeyPayload(me, { chain, contacts, invites, labels });
const raw = JSON.parse(payload) as Record<string, unknown>;
check('payload: no seed, no messages', !('seed' in raw) && !('messages' in raw) && !payload.includes(toB64url(seed)));
check('payload: no message text, no photo', !payload.includes('a secret line') && !payload.includes('buy now') && !payload.includes(photo) && !payload.includes('"av"'));
check('payload: nothing of the last message (who, album, unread count)', !payload.includes('lastOut') && !payload.includes('lastAl') && !payload.includes('"unread":4'));
check('payload: the account, the chain, invites and member names are in', raw.name === 'Tester' && raw.cert === me.cert && raw.admin === true && typeof (raw.fs as { ck?: unknown }).ck === 'string' && JSON.stringify(raw.invites) === JSON.stringify(invites) && JSON.stringify(raw.labels) === JSON.stringify(labels));
{
  // A backup file's payload still carries what the passkey payload leaves out.
  const full = buildPayload(me, { chain, contacts, messages, invites, labels });
  check('a backup file still carries the seed, messages, last text and photos', full.seed === toB64url(seed) && full.messages?.length === 1 && full.contacts?.[0].lastText === 'a secret line' && full.contacts?.[0].av?.img === photo);
  check('messages handed in by mistake stay out of the passkey payload', !passkeyPayload(me, { chain, contacts, messages } as never).includes('never in a passkey backup'));
}
{
  const r = parsePasskeyPayload(payload, seed);
  const bea = r.contacts.find((c) => c.pub === friend);
  check('parse: the account comes back with the seed the passkey gave', same(r.identity.seed, seed) && r.identity.name === 'Tester' && r.identity.cert === me.cert && r.identity.admin === true && r.identity.created === 7);
  check('parse: no backup file is claimed', r.identity.backedUpAt === null);
  check('parse: the chain of rotating keys comes back', r.chain.e === chain.e && rotatingPub(r.chain, chain.e + 3) === rotatingPub(chain, chain.e + 3));
  check('parse: contacts with their flags, the block list too', r.contacts.length === 2 && bea?.alias === 'B' && bea.pinned === true && bea.verified === true && bea.ttl === 3600 && r.contacts.some((c) => c.pub === blocked && c.status === 'blocked'));
  check('parse: no last text, no photo, nothing unread', bea?.lastText === '' && bea.unread === 0 && bea.av === undefined && bea.lastOut === undefined && bea.lastTs === 50);
  check('parse: no messages, invites and member names back', r.messages.length === 0 && Object.keys(r.invites).length === 1 && r.labels[friend] === 'Bea from work');
  check('parse: a payload without device names gives none', Object.keys(r.devices).length === 0);
}
{
  // The names of my devices ride along, like the names I gave contacts.
  const dev = 'd'.repeat(22);
  const withNames = passkeyPayload(me, { chain, contacts, devices: { [dev]: { auto: 'Chrome on Windows', autoAt: 5, name: 'Work laptop', at: 9 }, bad: { name: 'x', at: 1 } } as never });
  const r = parsePasskeyPayload(withNames, seed);
  check('device names are in the passkey payload and come back cleaned', r.devices[dev]?.name === 'Work laptop' && r.devices[dev].auto === 'Chrome on Windows' && Object.keys(r.devices).length === 1 && r.contacts.find((c) => c.pub === friend)?.alias === 'B');
}
{
  // A blob that carries more than it should (only its owner can make one, but still): cleaned like a backup file.
  const fat = JSON.stringify({ ...raw, seed: toB64url(otherSeed), messages, contacts: [{ ...contacts[0], lastText: 'x', av: { at: 5, img: photo } }, { pub: 'short', name: 'bad', alias: '', status: 'accepted' }, null] });
  const r = parsePasskeyPayload(fat, seed);
  check('parse: a seed, messages or photos inside the blob are ignored; malformed contacts dropped', same(r.identity.seed, seed) && r.messages.length === 0 && r.contacts.length === 1 && r.contacts[0].av === undefined && r.contacts[0].lastText === '');
  const bad = (s: string) => {
    try {
      parsePasskeyPayload(s, seed);
      return '';
    } catch (e) {
      return (e as Error).message;
    }
  };
  check('parse: junk, or a blob without chain or certificate, is refused in plain words', [bad('not json'), bad('null'), bad('[]'), bad(JSON.stringify({ ...raw, fs: null })), bad(JSON.stringify({ ...raw, cert: 5 }))].every((m) => m === 'This passkey backup is damaged.'));
}
{
  // End to end without a browser: save (wrap + data with a copy of the chain per passkey), then restore with nothing but the PRF.
  const ids = [id, pkId(otherPrf)];
  const copies = { [id]: sealChainFor(pkBox(prf), pub, id, utf8(chainText(chain))), [ids[1]]: sealChainFor(pkBox(otherPrf), pub, ids[1], utf8(chainText(chain))) };
  const sealedJson = passkeyPayload(me, { chain, contacts, invites, labels }, copies);
  const sealed = sealData(seed, sealedJson);
  const opener = (p: Uint8Array, wid: string) => (c: Record<string, string>, plain: boolean) => {
    if (typeof c[wid] !== 'string') {
      if (plain) return null;
      throw new PkError('chain');
    }
    return fromUtf8(openChainFor(p, pub, wid, c[wid]));
  };
  const w = openWrap(prf, wrap);
  const opened = openData(w.seed, w.pub, sealed);
  const r = parsePasskeyPayload(opened, w.seed, opener(prf, w.id));
  check('save and restore end to end', same(r.identity.seed, seed) && r.contacts.length === 2 && pkPub(r.identity.seed) === pub && r.chain.e === chain.e && rotatingPub(r.chain, chain.e + 2) === rotatingPub(chain, chain.e + 2));
  check('the second passkey opens its own copy', rotatingPub(parsePasskeyPayload(opened, seed, opener(otherPrf, ids[1])).chain, chain.e) === rotatingPub(chain, chain.e));
  check('the chain key is not in what the account key opens', !('fs' in JSON.parse(opened)) && !opened.includes(toB64url(chain.ck)) && passkeyPayload(me, { chain, contacts }).includes(toB64url(chain.ck)));
  check('without the passkey secret the chain stays shut: the blob does not restore', why(() => parsePasskeyPayload(opened, seed, opener(randomBytes(32), id))) === 'chain');
  check('a passkey the blob has no copy for gets a plain refusal', why(() => parsePasskeyPayload(opened, seed, opener(prf, 'x'.repeat(22)))) === 'chain');
  {
    // While a passkey saved earlier has no box keys, the chain rides as it is too: that passkey still restores.
    const mixed = passkeyPayload(me, { chain, contacts }, { [id]: copies[id] }, true);
    const viaOld = parsePasskeyPayload(mixed, seed, opener(otherPrf, ids[1]));
    const viaNew = parsePasskeyPayload(mixed, seed, opener(prf, id));
    check('a passkey without box keys still restores while the chain rides as it is', rotatingPub(viaOld.chain, chain.e) === rotatingPub(chain, chain.e) && rotatingPub(viaNew.chain, chain.e) === rotatingPub(chain, chain.e) && 'fs' in JSON.parse(mixed));
    // A blob written before this change: the chain in the JSON, no copies.
    check('a payload written before per-passkey copies restores as before', rotatingPub(parsePasskeyPayload(payload, seed, opener(prf, id)).chain, chain.e) === rotatingPub(chain, chain.e));
  }
  check('1000 contacts and 8 passkeys fit the 256 KB limit', (() => {
    const many: Contact[] = Array.from({ length: 1000 }, (_, i) => ({ ...contacts[1], pub: toB64url(ed25519.getPublicKey(ed25519.utils.randomSecretKey())), name: `Contact number ${i}` }));
    const all = Object.fromEntries(Array.from({ length: MAX_PK_PER_ACCOUNT }, () => {
      const p = randomBytes(32);
      return [pkId(p), sealChainFor(pkBox(p), pub, pkId(p), utf8(chainText(chain)))];
    }));
    return sealData(seed, passkeyPayload(me, { chain, contacts: many }, all)).length <= MAX_PK_DATA_BYTES;
  })());
}

// ---------- What is signed ----------
{
  const hash = 'h'.repeat(43);
  const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
  const two = pkFor([pkId(otherPrf), id]);
  // Every signed registry action names the server it is for (its public key).
  const SRV = 's'.repeat(43);
  const OTHER_SRV = 't'.repeat(43);
  const base = hex(pkDataSigningBytes(SRV, pub, '', 1000, hash, two));
  check('pkdata: the server it is for is under the signature', hex(pkDataSigningBytes(OTHER_SRV, pub, '', 1000, hash, two)) !== base);
  check('pkdata: every field is under the signature, the named passkeys too', [pkDataSigningBytes(SRV, friend, '', 1000, hash, two), pkDataSigningBytes(SRV, pub, '1', 1000, hash, two), pkDataSigningBytes(SRV, pub, '', 1001, hash, two), pkDataSigningBytes(SRV, pub, '', 1000, 'i'.repeat(43), two), pkDataSigningBytes(SRV, pub, '', 1000, hash, pkFor([id]))].every((b) => hex(b) !== base));
  check('pkdata: its own context (not a link upload)', hex(linkPutSigningBytes(pub, 0, 1, 1000, hash)) !== base && Buffer.from(pkDataSigningBytes(SRV, pub, '', 1000, hash, two)).includes(Buffer.from('cha7-pkdata-v2')));
  check('named passkeys: sorted, no repeats, one to nine ids', pkFor([id, pkId(otherPrf), id]) === two && two === [id, pkId(otherPrf)].sort().join('.') && JSON.stringify(parsePkFor(two)) === JSON.stringify([id, pkId(otherPrf)].sort()) && parsePkFor('') === null && parsePkFor(`${id},${id}`) === null && PK_FOR_RE.test(Array(9).fill(id).join('.')) && !PK_FOR_RE.test(Array(10).fill(id).join('.')));
  const nonce = 'n'.repeat(22);
  const put = hex(adminSigningBytes(SRV, 'pkput', [id, wrap, meta], 1000, nonce));
  check('pkput: id, wrap and label are under the signature', [adminSigningBytes(SRV, 'pkput', [pkId(otherPrf), wrap, meta], 1000, nonce), adminSigningBytes(SRV, 'pkput', [id, makeWrap(prf, seed).wrap, meta], 1000, nonce), adminSigningBytes(SRV, 'pkput', [id, wrap, sealMeta(seed, id, { label: 'x', host: 'y', cred: '', created: 1 })], 1000, nonce)].every((b) => hex(b) !== put));
  check('pkput: the server it is for is under the signature', hex(adminSigningBytes(OTHER_SRV, 'pkput', [id, wrap, meta], 1000, nonce)) !== put && Buffer.from(adminSigningBytes(SRV, 'pkput', [id, wrap, meta], 1000, nonce)).includes(Buffer.from('cha7-admin-v2')));
  check('pkdel can\'t be replayed as pklist or pkput', hex(adminSigningBytes(SRV, 'pkdel', [id], 1000, nonce)) !== hex(adminSigningBytes(SRV, 'pklist', [id], 1000, nonce)) && hex(adminSigningBytes(SRV, 'pkdel', [id], 1000, nonce)) !== hex(adminSigningBytes(SRV, 'pkput', [id], 1000, nonce)));
  check('the five routes are registry actions', ['pkput', 'pkdata', 'pkget', 'pkdel', 'pklist'].every((a) => parseApiPath([a]) === a) && parseApiPath(['pkget', 'x']) === null);
}

if (failures) {
  console.log(`${failures} passkey check(s) failed.`);
  process.exit(1);
}
console.log('All passkey checks passed.');
