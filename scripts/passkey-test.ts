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
  PK_ID_RE,
  PK_META_RE,
  PK_WRAP_BYTES,
  PK_WRAP_RE,
  adminSigningBytes,
  fromB64url,
  linkPutSigningBytes,
  parseApiPath,
  pkDataSigningBytes,
  randomBytes,
  toB64url,
} from '../shared/src/index.ts';
import { PK_PRF_INPUT, PK_VERSION, PkError, dataHash, makeWrap, openData, openMeta, openWrap, pkId, pkPub, sealData, sealMeta } from '../web/src/lib/passkeycrypto.ts';
import { buildPayload, parsePasskeyPayload, passkeyPayload } from '../web/src/lib/backup.ts';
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
check('data starts with the version and opens again', data[0] === PK_VERSION && openData(seed, pub, data) === json);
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
check('limits: 8 passkeys, 256 KB of data, 400 B of label', MAX_PK_PER_ACCOUNT === 8 && MAX_PK_DATA_BYTES === 256 * 1024 && MAX_PK_META_BYTES === 400);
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
  const long = sealMeta(seed, id, { label: 'L'.repeat(200), host: 'h'.repeat(300), cred: toB64url(randomBytes(600)), created: 5 });
  const lm = openMeta(seed, id, long);
  check('an over-long credential id is left out, the label still fits', fromB64url(long)!.length <= MAX_PK_META_BYTES && lm?.cred === '' && lm.label.length === 40 && lm.host.length === 100 && PK_META_RE.test(long));
  const mid = sealMeta(seed, id, { label: 'Security key', host: 'cha7.pages.dev', cred: toB64url(randomBytes(128)), created: 5 });
  check('a 128-byte credential id fits', (openMeta(seed, id, mid)?.cred.length ?? 0) > 100);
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
  // End to end without a browser: save (wrap + data), then restore with nothing but the PRF.
  const sealed = sealData(seed, payload);
  const w = openWrap(prf, wrap);
  const r = parsePasskeyPayload(openData(w.seed, w.pub, sealed), w.seed);
  check('save and restore end to end', same(r.identity.seed, seed) && r.contacts.length === 2 && pkPub(r.identity.seed) === pub);
  check('1000 contacts fit the 256 KB limit', (() => {
    const many: Contact[] = Array.from({ length: 1000 }, (_, i) => ({ ...contacts[1], pub: toB64url(ed25519.getPublicKey(ed25519.utils.randomSecretKey())), name: `Contact number ${i}` }));
    return sealData(seed, passkeyPayload(me, { chain, contacts: many })).length <= MAX_PK_DATA_BYTES;
  })());
}

// ---------- What is signed ----------
{
  const hash = 'h'.repeat(43);
  const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
  const base = hex(pkDataSigningBytes(pub, '', 1000, hash));
  check('pkdata: every field is under the signature', [pkDataSigningBytes(friend, '', 1000, hash), pkDataSigningBytes(pub, '1', 1000, hash), pkDataSigningBytes(pub, '', 1001, hash), pkDataSigningBytes(pub, '', 1000, 'i'.repeat(43))].every((b) => hex(b) !== base));
  check('pkdata: its own context (not a link upload)', hex(linkPutSigningBytes(pub, 0, 1, 1000, hash)) !== base && Buffer.from(pkDataSigningBytes(pub, '', 1000, hash)).includes(Buffer.from('cha7-pkdata-v1')));
  const nonce = 'n'.repeat(22);
  const put = hex(adminSigningBytes('pkput', [id, wrap, meta], 1000, nonce));
  check('pkput: id, wrap and label are under the signature', [adminSigningBytes('pkput', [pkId(otherPrf), wrap, meta], 1000, nonce), adminSigningBytes('pkput', [id, makeWrap(prf, seed).wrap, meta], 1000, nonce), adminSigningBytes('pkput', [id, wrap, sealMeta(seed, id, { label: 'x', host: 'y', cred: '', created: 1 })], 1000, nonce)].every((b) => hex(b) !== put));
  check('pkdel can\'t be replayed as pklist or pkput', hex(adminSigningBytes('pkdel', [id], 1000, nonce)) !== hex(adminSigningBytes('pklist', [id], 1000, nonce)) && hex(adminSigningBytes('pkdel', [id], 1000, nonce)) !== hex(adminSigningBytes('pkput', [id], 1000, nonce)));
  check('the five routes are registry actions', ['pkput', 'pkdata', 'pkget', 'pkdel', 'pklist'].every((a) => parseApiPath([a]) === a) && parseApiPath(['pkget', 'x']) === null);
}

if (failures) {
  console.log(`${failures} passkey check(s) failed.`);
  process.exit(1);
}
console.log('All passkey checks passed.');
