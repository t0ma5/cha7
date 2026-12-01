// Unit test for forwarding a file to several chats with one upload: which
// chats share an upload (web/src/lib/forward.ts), and the id a file is stored
// under when a row keeps one of its own (`blob.src`, shared/src/payload.ts,
// web/src/lib/blobcrypt.ts). Run: node scripts/forward-test.ts

import { MAX_BLOB_READERS, blobKey, decodePayload, encodePayload, parseReaders, randomBytes, toB64url, type BlobRef, type Payload } from '../shared/src/index.ts';
import { planUploads, type ForwardTarget } from '../web/src/lib/forward.ts';
import { encryptChunks, newBlobRef } from '../web/src/lib/blobcrypt.ts';

let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  (${detail})`}`);
  if (!ok) failures++;
};

const key = () => toB64url(randomBytes(32));
const gid = () => toB64url(randomBytes(16));
const ME = key();
const [A, B, C, D] = [key(), key(), key(), key()];
const people = (n: number) => Array.from({ length: n }, key);
const one = (pub: string): ForwardTarget => ({ pub, readers: [pub] });
const show = (x: unknown) => JSON.stringify(x);

// ---------- which chats share an upload ----------
{
  const p = planUploads([one(A), one(B), one(C)]);
  check('three 1:1 chats: one upload, the three contacts read it', p.length === 1 && show(p[0].chats) === show([A, B, C]) && show(p[0].readers) === show([A, B, C]), show(p));
}
{
  const G = gid();
  const mem = people(4);
  const p = planUploads([one(A), { pub: G, readers: mem }, one(B)]);
  check('a contact, a group and a contact: one upload for the contacts and the members', p.length === 1 && p[0].readers.length === 6 && show(p[0].readers) === show([A, ...mem, B]) && show(p[0].chats) === show([A, G, B]), show(p));
  check('its readers fit a readers header', parseReaders(p[0].readers.join(','), ME)?.length === 6);
}
{
  const G = gid();
  const p = planUploads([one(A), { pub: G, readers: [A, B, C] }, one(D)]);
  check('someone in two chosen chats never gets one file twice: that chat has an upload of its own', p.length === 2 && p.every((u) => new Set(u.readers).size === u.readers.length), show(p));
  check('the other two still share one', show(p.map((u) => u.chats)) === show([[A, D], [G]]) || show(p.map((u) => u.chats)) === show([[A], [G, D]]), show(p));
}
{
  const [G1, G2, G3] = [gid(), gid(), gid()];
  const p = planUploads([{ pub: G1, readers: people(6) }, { pub: G2, readers: people(6) }, { pub: G3, readers: people(3) }]);
  check(`more than ${MAX_BLOB_READERS} readers: split, in as few uploads as it takes`, p.length === 2 && p.every((u) => u.readers.length <= MAX_BLOB_READERS), show(p.map((u) => u.readers.length)));
  check('a chat is never split over two uploads', show(p.flatMap((u) => u.chats).sort()) === show([G1, G2, G3].sort()));
}
{
  // Taken in order, first fit makes 3+3+3 and then three uploads of 6: four.
  const t = [3, 3, 3, 6, 6, 6].map((n) => ({ pub: gid(), readers: people(n) }));
  const p = planUploads(t);
  check('the fewest uploads, not just the first that fit (3+6, 3+6, 3+6)', p.length === 3 && p.every((u) => u.readers.length === 9), show(p.map((u) => u.readers.length)));
}
{
  const full = { pub: gid(), readers: people(MAX_BLOB_READERS) };
  const p = planUploads([full, one(A)]);
  check('a full group takes an upload alone', p.length === 2 && show(p[0].chats) === show([full.pub]) && show(p[1].chats) === show([A]));
}
{
  const G = gid();
  const p = planUploads([{ pub: ME, readers: [] }, one(A), { pub: G, readers: [] }, one(B)]);
  check('my notes and a group of one (nobody reads the file there) stand alone', p.length === 3 && show(p.map((u) => u.chats)) === show([[ME], [A, B], [G]]), show(p));
}
check('one chat: one upload', show(planUploads([one(A)])) === show([{ chats: [A], readers: [A] }]));
check('no chats: nothing', planUploads([]).length === 0);
check('a reader listed twice in one chat counts once', show(planUploads([{ pub: gid(), readers: [A, A, B] }])[0].readers) === show([A, B]));
{
  // Many chats (more than the app allows today): the greedy plan still keeps the rules.
  const t = Array.from({ length: 14 }, (_, i) => ({ pub: gid(), readers: people(1 + (i % 4)) }));
  const p = planUploads(t);
  const total = t.reduce((n, x) => n + x.readers.length, 0);
  check('many chats: every chat once, no upload over the limit', p.flatMap((u) => u.chats).length === 14 && p.every((u) => u.readers.length <= MAX_BLOB_READERS) && p.length < 14 && p.length >= Math.ceil(total / MAX_BLOB_READERS), `${p.length} uploads`);
}
check('a lower limit is kept', planUploads([one(A), one(B), one(C)], 2).length === 2);

// ---------- the id a file is stored under ----------
const ref = newBlobRef(10);
const src = toB64url(randomBytes(16));
check('a file is stored under its id', blobKey(ref) === ref.id);
check('or under `src`, when a row keeps an id of its own', blobKey({ ...ref, src }) === src);
{
  const bytes = randomBytes(10);
  const hex = (c: Uint8Array[]) => c.map((x) => toB64url(x)).join('.');
  const shared: BlobRef = { ...ref, id: src, at: ME };
  const mine: BlobRef = { ...ref, id: toB64url(randomBytes(16)), src, at: ME };
  check('my row (own id, `src`) encrypts to the very chunks everyone else decrypts', hex(encryptChunks(mine, bytes)) === hex(encryptChunks(shared, bytes)));
  check('another id is another file (the id is bound into the encryption)', hex(encryptChunks({ ...shared, id: mine.id }, bytes)) !== hex(encryptChunks(shared, bytes)));
}

const round = (p: unknown) => decodePayload(encodePayload(p as Payload));
const media = (b: object, more: object = {}) => round({ t: 'media', kind: 'image', name: 'N', blob: b, mime: 'image/jpeg', ...more });
const blobOf = (p: unknown) => (p as { blob: BlobRef } | null)?.blob;
check('1:1 media may lie in the sender\'s inbox (a forward to several chats)', blobOf(media({ ...ref, at: A }, { fwd: true }))?.at === A);
check('`src` round-trips', blobOf(media({ ...ref, at: ME, src }))?.src === src);
check('`src` needs `at` (only a shared upload has one)', media({ ...ref, src }) === null);
check('`src` equal to the id is refused', media({ ...ref, at: ME, src: ref.id }) === null);
check('a malformed `src` is refused', media({ ...ref, at: ME, src: 'x' }) === null && media({ ...ref, at: ME, src: 5 }) === null);
{
  const MID = toB64url(randomBytes(16));
  const sync = round({ t: 'sync', op: 'msg', peer: A, msg: { id: MID, ts: 5, kind: 'image', text: '', fwd: true, media: { kind: 'image', mime: 'image/jpeg', blob: { ...ref, at: ME, src } } } }) as { msg: { media?: { blob: BlobRef } } } | null;
  check('the copy for my other devices carries both ids', sync?.msg.media?.blob.id === ref.id && sync.msg.media.blob.src === src && sync.msg.media.blob.at === ME);
}

console.log(failures === 0 ? '\nAll forward checks passed.' : `\n${failures} failed.`);
process.exit(failures ? 1 : 0);
