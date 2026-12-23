// Unit test for the app lock's crypto (web/src/lib/lockcrypto.ts) and the
// shape checks of its requests (shared/src/lock.ts). Run: npm run test:lock

import { ed25519 } from '@noble/curves/ed25519.js';
import {
  LOCK_MAX_TRIES,
  LOCK_PROOF_RE,
  LOCK_TOKEN_RE,
  lockAckStep,
  lockOpenStep,
  lockSigningBytes,
  parseInboxPath,
  parseLockRequest,
  prefilterInbox,
  randomBytes,
  sameB64,
  toB64url,
  type LockOpenStep,
  type LockRequest,
  type LockRow,
} from '../shared/src/index.ts';
import {
  PIN_KDF,
  bioWrapKey,
  droppable,
  isSealedRow,
  isSealedValue,
  newDbKey,
  openContact,
  openMedia,
  openMessage,
  openValue,
  packJson,
  panicLocalHash,
  pinProof,
  pinStretch,
  pinWrapKey,
  rowAD,
  sameBytes,
  seal,
  sealContact,
  sealMedia,
  sealMessage,
  sealValue,
  unpackJson,
  unseal,
  unwrapDbKey,
  wrapDbKey,
} from '../web/src/lib/lockcrypto.ts';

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
const eq = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);
const has = (hay: Uint8Array, needle: string) => Buffer.from(hay).includes(Buffer.from(needle, 'utf8'));
/** The same fields with the same values, in any order. */
const sameRow = (a: object, b: object) => JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());
type Signed = Exclude<LockRequest, { op: 'open' | 'ack' }>;

// ---------- PIN: slow hash, proof, wrapping key ----------
check('scrypt params: N=2^15, r=8, p=1, 32 bytes', PIN_KDF.N === 32768 && PIN_KDF.r === 8 && PIN_KDF.p === 1 && PIN_KDF.dkLen === 32);
const salt = randomBytes(16);
const p = await pinStretch('123456', salt);
const pAgain = await pinStretch('123456', salt);
const pOther = await pinStretch('123457', salt);
const pSalt = await pinStretch('123456', randomBytes(16));
check('same PIN and salt: same hash', eq(p, pAgain) && p.length === 32);
check('another PIN: another hash', !eq(p, pOther));
check('another salt: another hash', !eq(p, pSalt));
check('proof is 32 bytes base64url', LOCK_PROOF_RE.test(pinProof(p)));
check('proof differs per PIN', pinProof(p) !== pinProof(pOther));

const s = randomBytes(32);
const wk = pinWrapKey(p, s);
check('wrapping key needs both halves', !eq(wk, pinWrapKey(pOther, s)) && !eq(wk, pinWrapKey(p, randomBytes(32))));
check('proof is not the wrapping key', toB64url(wk) !== pinProof(p));
check('a short server secret is refused', throws(() => pinWrapKey(p, new Uint8Array(16))));
check('panic hash differs from the proof', toB64url(panicLocalHash(p)) !== pinProof(p));
check('sameBytes', sameBytes(p, pAgain) && !sameBytes(p, pOther) && !sameBytes(p, p.subarray(1)));

// ---------- Wrapping the database key ----------
const dk = newDbKey();
const none = new Uint8Array();
const wrapped = wrapDbKey(wk, 'pin', 'lock-a', dk);
check('DK unwraps with the right key', eq(unwrapDbKey(wk, 'pin', 'lock-a', wrapped) ?? none, dk));
check('wrong PIN: no DK', unwrapDbKey(pinWrapKey(pOther, s), 'pin', 'lock-a', wrapped) === null);
check('wrong server secret: no DK', unwrapDbKey(pinWrapKey(p, randomBytes(32)), 'pin', 'lock-a', wrapped) === null);
check('bound to the lock id', unwrapDbKey(wk, 'pin', 'lock-b', wrapped) === null);
check('a PIN wrap is not a biometric wrap', unwrapDbKey(wk, 'bio', 'lock-a', wrapped) === null);
const flipped = wrapped.slice();
flipped[30] ^= 1;
check('a changed wrap is refused', unwrapDbKey(wk, 'pin', 'lock-a', flipped) === null);
const prf = randomBytes(32);
const bw = wrapDbKey(bioWrapKey(prf), 'bio', 'cred', dk);
check('biometric: either key opens the same DK', eq(unwrapDbKey(bioWrapKey(prf), 'bio', 'cred', bw) ?? none, dk));
check('biometric: another PRF output opens nothing', unwrapDbKey(bioWrapKey(randomBytes(32)), 'bio', 'cred', bw) === null);
check('biometric: a short PRF output is refused', throws(() => bioWrapKey(new Uint8Array(8))));

// ---------- Sealing ----------
const ad = rowAD('kv', 'identity');
const one = seal(dk, ad, new Uint8Array([1, 2, 3]));
check('seal / unseal', eq(unseal(dk, ad, one), new Uint8Array([1, 2, 3])));
check('a fresh nonce every time', !eq(one, seal(dk, ad, new Uint8Array([1, 2, 3]))));
check('wrong key refused', throws(() => unseal(newDbKey(), ad, one)));
check('wrong place refused', throws(() => unseal(dk, rowAD('kv', 'fs'), one)) && throws(() => unseal(dk, rowAD('contacts', 'identity'), one)));
check('truncated refused', throws(() => unseal(dk, ad, one.subarray(0, 30))));
check('row AD is unambiguous', toB64url(rowAD('kv', 'ab')) !== toB64url(rowAD('kv', 'a')) && toB64url(rowAD('kv', 'a')) !== toB64url(rowAD('media', 'a')));

// ---------- JSON with bytes ----------
const seed = randomBytes(32);
const packed = unpackJson(packJson({ v: 1, seed, name: 'Ada', deep: [{ k: new Uint8Array([9]) }], n: null })) as {
  seed: Uint8Array;
  name: string;
  deep: { k: Uint8Array }[];
  n: null;
};
check('bytes survive JSON', packed.seed instanceof Uint8Array && eq(packed.seed, seed) && packed.deep[0].k instanceof Uint8Array && packed.deep[0].k[0] === 9);
check('the rest survives JSON', packed.name === 'Ada' && packed.n === null);
check('bare bytes and undefined', eq(unpackJson(packJson(seed)) as Uint8Array, seed) && unpackJson(packJson(undefined)) === null);

// ---------- Rows ----------
const THUMBS_UP = '\u{1F44D}';
const msg = {
  peer: 'PEERKEY',
  id: 'MSGID',
  ts: 1_700_000_000_000,
  out: false,
  status: 'received',
  text: 'meet at the old bridge',
  from: 'SENDERKEY',
  reply: { id: 'Q', text: 'quoted secret' },
  media: { id: 'BLOB', key: 'FILEKEY', fname: 'plan.pdf', thumb: 'THUMB', kind: 'file', have: true },
  mentions: ['MENTIONED'],
  reacts: { SOMEONE: THUMBS_UP },
  sts: 5,
};
const sm = sealMessage(dk, msg);
const plainKeys = Object.keys(sm).sort().join(',');
check('sealed message keeps only peer, id, ts, out, status readable', plainKeys === 'id,out,peer,status,ts,x', plainKeys);
check('sealed message is recognised', isSealedRow(sm) && !isSealedRow(msg));
for (const secret of ['old bridge', 'quoted secret', 'plan.pdf', 'FILEKEY', 'SENDERKEY', 'MENTIONED', 'THUMB', THUMBS_UP])
  check(`not readable in the sealed message: ${secret}`, !has(sm.x, secret));
check('message opens to the same row', sameRow(openMessage<typeof msg>(dk, sm), msg));
check(
  'a sealed message can not be moved to another chat or id',
  throws(() => openMessage(dk, { ...sm, peer: 'OTHER' })) && throws(() => openMessage(dk, { ...sm, id: 'OTHER' })),
);
check('the readable fields win on open', openMessage<typeof msg>(dk, { ...sm, status: 'seen' }).status === 'seen');
// A disappearing message: when it goes stays readable (the sweep finds due rows through an index), nothing else.
const smExp = sealMessage(dk, { ...msg, exp: 99, ttl: 3600 });
check('a disappearing message keeps `exp` readable too', Object.keys(smExp).sort().join(',') === 'exp,id,out,peer,status,ts,x' && smExp.exp === 99);
check('and opens with it', openMessage<typeof msg & { exp?: number; ttl?: number }>(dk, smExp).exp === 99 && openMessage<typeof msg & { ttl?: number }>(dk, smExp).ttl === 3600);
// A row whose file is stored here: the message's time once more (`mts`), for the old-media index. No size, no name.
const smMedia = sealMessage(dk, { ...msg, mts: msg.ts });
check('a row with a stored file keeps `mts` readable too', Object.keys(smMedia).sort().join(',') === 'id,mts,out,peer,status,ts,x' && smMedia.mts === msg.ts);
check('and opens with it', openMessage<typeof msg & { mts?: number }>(dk, smMedia).mts === msg.ts);
// A starred message: its time a third time (`star`), for the starred index. That it is starred can be read, nothing of what it says.
const smStar = sealMessage(dk, { ...msg, starred: true, star: msg.ts });
check('a starred message keeps `star` readable, and nothing else new', Object.keys(smStar).sort().join(',') === 'id,out,peer,star,status,ts,x' && smStar.star === msg.ts);
check('and opens with it, the flag from inside', (() => {
  const o = openMessage<typeof msg & { star?: number; starred?: boolean }>(dk, smStar);
  return o.star === msg.ts && o.starred === true && o.text === msg.text;
})());
check('a message that is not starred has no `star` field', !('star' in sm) && !('star' in openMessage<typeof msg>(dk, sm)));

const contact = { pub: 'CONTACTKEY', name: 'Grace', alias: 'G.', lastText: 'see you', lastTs: 7, unread: 2, group: { members: ['M1', 'M2'], owner: 'M1' } };
const sc = sealContact(dk, contact);
check('sealed contact keeps only its key readable', Object.keys(sc).sort().join(',') === 'pub,x');
for (const secret of ['Grace', 'G.', 'see you', 'M2']) check(`not readable in the sealed contact: ${secret}`, !has(sc.x, secret));
check('contact opens to the same row', sameRow(openContact<typeof contact>(dk, sc), contact));
check('a sealed contact can not be swapped for another', throws(() => openContact(dk, { ...sc, pub: 'OTHERKEY' })));

const sv = sealValue(dk, 'identity', { v: 1, seed, name: 'Ada' });
check('sealed value is recognised', isSealedValue(sv) && !isSealedValue({ v: 1, seed }) && !isSealedValue(seed) && !isSealedValue(null) && !isSealedValue('x'));
check('account seed is not readable in the sealed value', !has(sv.$x, toB64url(seed)) && !Buffer.from(sv.$x).includes(Buffer.from(seed)));
const ov = openValue(dk, 'identity', sv) as { seed: Uint8Array; name: string };
check('value opens, bytes as bytes', ov.seed instanceof Uint8Array && eq(ov.seed, seed) && ov.name === 'Ada');
check('a sealed value can not be moved to another key', throws(() => openValue(dk, 'pendingSeed', sv)));

const file = new Uint8Array(70_000).map((_, i) => (i * 31) & 255);
const smed = sealMedia(dk, 'BLOBID', 'image/webp', file);
const omed = openMedia(dk, 'BLOBID', smed);
check('media opens with its type', omed.type === 'image/webp' && eq(omed.bytes, file));
check('media is bound to its id', throws(() => openMedia(dk, 'OTHERID', smed)));
check('media with no type', openMedia(dk, 'B', sealMedia(dk, 'B', '', file.subarray(0, 10))).type === '');

// ---------- Old records at the inbox ----------
check('an old record is deleted', droppable(['old'], ['now', 'now']).join() === 'old');
check('the record in use is never deleted', droppable(['old', 'now', 'older'], ['now']).join() === 'old,older');
check('nor the one this tab unlocked with, while another tab changed the PIN', droppable(['a', 'b', 'c'], ['c', 'a']).join() === 'b');
check('listed twice: asked once', droppable(['old', 'old'], [null, undefined]).join() === 'old');
check('lock off: every listed record goes', droppable(['x', 'y'], [undefined, null]).join() === 'x,y');

// ---------- Requests ----------
const seedAcc = ed25519.utils.randomSecretKey();
const pub = toB64url(ed25519.getPublicKey(seedAcc));
const id = toB64url(randomBytes(16));
const proof = pinProof(p);
const base = { ts: Date.now(), nonce: toB64url(randomBytes(16)), sig: 'S'.repeat(86) };
const set: Signed = { op: 'set', id, proof, panic: null, from: null, device: toB64url(randomBytes(16)), ...base };
check('set parses', sameRow(parseLockRequest(JSON.parse(JSON.stringify(set))) ?? {}, set));
check('set without `from` parses as null', (parseLockRequest({ ...set, from: undefined }) as { from: unknown } | null)?.from === null);
check('set: panic PIN equal to the PIN is refused', parseLockRequest({ ...set, panic: proof }) === null);
check('set: replacing itself is refused', parseLockRequest({ ...set, from: id }) === null);
check('set: bad proof refused', parseLockRequest({ ...set, proof: 'short' }) === null);
check('set: needs a device', parseLockRequest({ ...set, device: '' }) === null);
const aToken = toB64url(randomBytes(32));
check('open parses without a signature, with its token', sameRow(parseLockRequest({ op: 'open', id, proof, tok: aToken }) ?? {}, { op: 'open', id, proof, tok: aToken }));
check('open without a token parses as null (a record from before tokens)', (parseLockRequest({ op: 'open', id, proof }) as { tok: unknown } | null)?.tok === null);
check('open: a malformed token is refused', parseLockRequest({ op: 'open', id, proof, tok: 'short' }) === null && parseLockRequest({ op: 'open', id, proof, tok: 5 }) === null);
check('open: extra fields are dropped', Object.keys(parseLockRequest({ op: 'open', id, proof, sig: 'x', tries: 0 }) ?? {}).join(',') === 'op,id,proof,tok');
check('ack parses, and needs a token', sameRow(parseLockRequest({ op: 'ack', id, tok: aToken }) ?? {}, { op: 'ack', id, tok: aToken }) && parseLockRequest({ op: 'ack', id }) === null && parseLockRequest({ op: 'ack', id, tok: 'x' }) === null);
check('a token looks like a proof: 32 bytes base64url', LOCK_TOKEN_RE.test(aToken));
check('panic and del parse', parseLockRequest({ op: 'panic', id, panic: null, ...base }) !== null && parseLockRequest({ op: 'del', id, ...base }) !== null);
check('signed ones need ts, nonce, sig', parseLockRequest({ op: 'del', id }) === null && parseLockRequest({ op: 'del', id, ...base, sig: 'x' }) === null);
check('unknown op refused', parseLockRequest({ op: 'reset', id, ...base }) === null && parseLockRequest(null) === null && parseLockRequest([]) === null);

const sb = (r: Signed, inbox = pub) => toB64url(lockSigningBytes(inbox, r));
check('signature covers the inbox', sb(set) !== sb(set, toB64url(randomBytes(32))));
const variants = [
  sb(set),
  sb({ ...set, proof: pinProof(pOther) }),
  sb({ ...set, panic: pinProof(pOther) }),
  sb({ ...set, from: toB64url(randomBytes(16)) }),
  sb({ ...set, device: toB64url(randomBytes(16)) }),
  sb({ ...set, ts: set.ts + 1 }),
  sb({ ...set, nonce: toB64url(randomBytes(16)) }),
  sb({ op: 'del', id, ...base }),
  sb({ op: 'panic', id, panic: null, ...base }),
  sb({ op: 'panic', id, panic: proof, ...base }),
];
check('signature covers the operation and every field', new Set(variants).size === variants.length);
const sigBytes = ed25519.sign(lockSigningBytes(pub, set), seedAcc);
check('a signed request verifies with the account key', ed25519.verify(sigBytes, lockSigningBytes(pub, set), ed25519.getPublicKey(seedAcc)));
check('and not for another request', !ed25519.verify(sigBytes, lockSigningBytes(pub, { ...set, proof: pinProof(pOther) }), ed25519.getPublicKey(seedAcc)));

// ---------- The unlock token: what the inbox does with a try (lockOpenStep) ----------
{
  // A tiny inbox: one lock record, driven like handleLock drives the real one. Hashes are plain strings here
  // (any base64url values of one length do; the inbox uses SHA-256).
  const h = () => toB64url(randomBytes(32));
  const PIN = h();
  const PANIC = h();
  const WRONG = h();
  /** token -> its "hash" */
  const hashes = new Map<string, string>();
  const hashOf = (t: string | null) => {
    if (t === null) return null;
    if (!hashes.has(t)) hashes.set(t, h());
    return hashes.get(t)!;
  };
  const newRow = (tok: string | null): LockRow => ({ s: 'SECRET', proof: PIN, panic: PANIC, tries: 0, tok: hashOf(tok), next: null });
  /** One `open`: returns the step and, for a right PIN, the token handed out. Writes back like the inbox. */
  const open = (row: LockRow, proofHash: string, tok: string | null): { step: LockOpenStep; next?: string } => {
    const fresh = h();
    const step = lockOpenStep(row, proofHash, hashOf(tok), hashOf(fresh)!);
    if (step.r === 'ok') {
      row.tries = 0;
      row.tok = step.tok;
      row.next = step.next;
      return { step, next: fresh };
    }
    if (step.r === 'wrong' || step.r === 'stale') {
      row.tries = step.tries;
      row.tok = step.tok;
      row.next = step.next;
      if (step.drop) row.s = null;
    }
    return { step };
  };
  const ack = (row: LockRow, tok: string) => {
    const t = lockAckStep(row, hashOf(tok)!);
    if (t !== null) {
      row.tok = t;
      row.next = null;
    }
    return t !== null;
  };

  check('sameB64', sameB64(PIN, PIN) && !sameB64(PIN, WRONG) && !sameB64(PIN, PIN.slice(4)));

  // The normal round: show the token, get a new one, confirm it.
  const T0 = h();
  let row = newRow(T0);
  const first = open(row, PIN, T0);
  check('right PIN with the token: ok, and a new token', first.step.r === 'ok' && !!first.next && first.next !== T0);
  check('until it is confirmed the old token still stands', row.tok === hashOf(T0) && row.next === hashOf(first.next!));
  check('ack with the new token: it is the token now', ack(row, first.next!) && row.tok === hashOf(first.next!) && row.next === null);
  check('the token before is dead: stale, whatever the PIN', open(row, PIN, T0).step.r === 'stale' && open(row, WRONG, T0).step.r === 'stale');
  check('a stale try is counted', row.tries === 2);
  check('no token at all is stale too', open(row, PIN, null).step.r === 'stale' && row.tries === 3);
  const again = open(row, PIN, first.next!);
  check('the right PIN with the current token still opens, and sets the count back', again.step.r === 'ok' && row.tries === 0);

  // A stale copy: can't learn the PIN, can't reset the count, can use up the tries.
  row = newRow(T0);
  const t1 = open(row, PIN, T0).next!;
  ack(row, t1);
  const answers = new Set<string>();
  for (const guess of [PIN, WRONG, h()]) answers.add(JSON.stringify(open(row, guess, T0).step));
  check('a stale copy gets the same kind of answer for the right PIN as for a wrong one', [...answers].every((a) => JSON.parse(a).r === 'stale'));
  check('and each of its tries counts', row.tries === 3);
  open(row, WRONG, t1);
  check('a wrong PIN from the device counts on top', row.tries === 4);
  open(row, PIN, T0);
  check('the stale copy with the right PIN never sets the count back', row.tries === 5 && row.s !== null);
  for (let i = row.tries; i < LOCK_MAX_TRIES - 1; i++) open(row, PIN, T0);
  const last = open(row, PIN, T0).step;
  check('the 10th try in a row deletes the secret, stale or not', last.r === 'stale' && last.drop && row.s === null && row.tries === LOCK_MAX_TRIES);
  check('after that: gone, also for the device', open(row, PIN, t1).step.r === 'gone');

  // The device loses the answer (crash between the inbox's answer and saving the new token).
  row = newRow(T0);
  const lost = open(row, PIN, T0).next!;
  const retry = open(row, PIN, T0);
  check('answer lost: the old token still opens', retry.step.r === 'ok' && !!retry.next);
  check('and the token of the lost answer is worth nothing', !ack(row, lost) && open(row, PIN, lost).step.r === 'stale');
  check('the retry confirms as usual', ack(row, retry.next!) && open(row, PIN, T0).step.r === 'stale');

  // The ack is lost: showing the new token next time confirms it.
  row = newRow(T0);
  const n1 = open(row, PIN, T0).next!;
  const n2 = open(row, PIN, n1);
  check('ack lost: the new token opens and is confirmed by being shown', n2.step.r === 'ok' && row.tok === hashOf(n1) && row.next === hashOf(n2.next!));
  check('from then on the one before is dead', open(row, PIN, T0).step.r === 'stale');
  // A wrong PIN shown with the new token confirms it too.
  row = newRow(T0);
  const w1 = open(row, PIN, T0).next!;
  const w2 = open(row, WRONG, w1).step;
  check('a wrong PIN with the new token: wrong, counted, and the token confirmed', w2.r === 'wrong' && row.tries === 1 && row.tok === hashOf(w1) && row.next === null);
  check('wrong PIN with the confirmed token changes no token', open(row, WRONG, w1).step.r === 'wrong' && row.tok === hashOf(w1) && row.next === null && row.tries === 2);

  // Between an unlock and its confirmation the old token is still taken (the crash case above);
  // a copy from before that unlock has until then, like the device itself.
  row = newRow(T0);
  const pending = open(row, PIN, T0).next!;
  check('before the confirmation a wrong PIN with the old token is "wrong", not "stale"', open(row, WRONG, T0).step.r === 'wrong' && row.tries === 1);
  ack(row, pending);
  check('with the confirmation that ends', open(row, WRONG, T0).step.r === 'stale');
  check('an ack with any other token does nothing', !ack(row, h()) && !ack(row, T0) && row.tok === hashOf(pending));

  // The panic PIN works from any copy; it only ever deletes.
  row = newRow(T0);
  check('panic PIN with the token: wiped', open(row, PANIC, T0).step.r === 'wiped');
  check('panic PIN from a stale copy: wiped too', open(row, PANIC, h()).step.r === 'wiped' && open(row, PANIC, null).step.r === 'wiped');
  row.panic = null;
  check('no panic PIN set: its proof is just a wrong PIN', open(row, PANIC, T0).step.r === 'wrong');

  // A record from before tokens: the first right PIN brings one.
  row = newRow(null);
  check('a record without a token takes a request without one', open(row, WRONG, null).step.r === 'wrong' && row.tries === 1);
  check('but not a request that shows some token', open(row, PIN, h()).step.r === 'stale');
  const e1 = open(row, PIN, null);
  check('right PIN: the first token is handed out', e1.step.r === 'ok' && row.tok === null && row.next === hashOf(e1.next!));
  check('lost before it was saved: a request without a token still opens', open(row, PIN, null).step.r === 'ok');
  const e2 = open(row, PIN, null).next!;
  check('confirmed: from now on a token is needed', ack(row, e2) && open(row, PIN, null).step.r === 'stale' && open(row, PIN, e2).step.r === 'ok');

  // A secret that is gone stays gone.
  row = newRow(T0);
  row.s = null;
  check('no secret: gone, with any PIN and token', open(row, PIN, T0).step.r === 'gone' && open(row, WRONG, h()).step.r === 'gone');
}

// ---------- Route and prefilter ----------
const route = parseInboxPath([pub, 'lock']);
check('/inbox/<pub>/lock is a route', route?.action === 'lock');
const O = 'https://cha7.pages.dev';
const body = JSON.stringify({ op: 'open', id, proof, tok: aToken });
const lockReq = (method: string, headers: Record<string, string>) => new Request(`${O}/inbox/${pub}/lock`, { method, headers });
const good = { 'Content-Type': 'application/json', Origin: O, 'Content-Length': String(body.length) };
if (route) {
  check('prefilter: well-formed passes', prefilterInbox(route, lockReq('POST', good)) === null);
  check('prefilter: GET -> 405', prefilterInbox(route, lockReq('GET', good)) === 405);
  check('prefilter: foreign origin -> 403', prefilterInbox(route, lockReq('POST', { ...good, Origin: 'https://evil.example' })) === 403);
  check('prefilter: not JSON -> 400', prefilterInbox(route, lockReq('POST', { ...good, 'Content-Type': 'text/plain' })) === 400);
  check('prefilter: oversized -> 413', prefilterInbox(route, lockReq('POST', { ...good, 'Content-Length': '5000' })) === 413);
  check('prefilter: empty -> 413', prefilterInbox(route, lockReq('POST', { ...good, 'Content-Length': '0' })) === 413);
  const { 'Content-Length': _len, ...noLength } = good;
  check('prefilter: no declared length is left to the inbox', prefilterInbox(route, lockReq('POST', noLength)) === null);
}

if (failures) {
  console.log(`${failures} lock check(s) failed.`);
  process.exit(1);
}
console.log('All lock checks passed.');
