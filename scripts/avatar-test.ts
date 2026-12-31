// Unit test for profile photos, the read time on the ticks, and what is
// shared into the app: the picture check (shared/src/avatar.ts), the `avatar`
// payload, how one is taken (web/src/lib/batch.ts), backups, the receipt
// times (lib/receipts.ts) and lib/sharein.ts.
// Run: node scripts/avatar-test.ts

import { replacesQueued } from '../web/src/lib/outbox.ts';
import { ed25519 } from '@noble/curves/ed25519.js';
import {
  MAX_AVATAR_BYTES, MAX_AVATAR_CHARS, MAX_AVATAR_SIDE, MAX_BODY_BYTES, MAX_PAYLOAD_BYTES, PAYLOAD_TYPES, PROTOCOL_VERSION,
  avatarInfo, decodePayload, encodePayload, epochOf, isAvatar, parseEnvelope, randomBytes, readAvatar, toB64url, utf8, type Payload,
} from '../shared/src/index.ts';
import { batchNeeds, emptyState, planBatch, rowKey, type BatchCtx, type BatchPlan } from '../web/src/lib/batch.ts';
import { cleanContacts, cleanMessages } from '../web/src/lib/backup.ts';
import { newChain, open, rotatingKeys, seal } from '../web/src/lib/e2e.ts';
import { groupTickText, receiptTimes, tickText } from '../web/src/lib/receipts.ts';
import { SHARE_KEEP_MS, dragsFiles, parseShareMeta, shareText, takesFiles } from '../web/src/lib/sharein.ts';
import type { Contact, Message } from '../web/src/lib/db.ts';
import type { Incoming } from '../web/src/lib/inbox.ts';

let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  (${detail})`}`);
  if (!ok) failures++;
};

// ---------- pictures ----------
const le16 = (n: number) => [n & 255, (n >> 8) & 255];
const le24 = (n: number) => [n & 255, (n >> 8) & 255, (n >> 16) & 255];
const be16 = (n: number) => [(n >> 8) & 255, n & 255];
const chars = (s: string) => [...s].map((c) => c.charCodeAt(0));
const padTo = (b: number[], size: number) => new Uint8Array([...b, ...new Array<number>(Math.max(0, size - b.length)).fill(0)]);
/** A lossy WebP's first bytes (what the check reads), padded to `size`. */
const webp = (w: number, h: number, size = 64) =>
  padTo([...chars('RIFF'), 0, 0, 0, 0, ...chars('WEBP'), ...chars('VP8 '), 0, 0, 0, 0, 0, 0, 0, 0x9d, 0x01, 0x2a, ...le16(w), ...le16(h)], size);
const webpLossless = (w: number, h: number) => {
  const bits = (w - 1) | ((h - 1) << 14);
  return padTo([...chars('RIFF'), 0, 0, 0, 0, ...chars('WEBP'), ...chars('VP8L'), 0, 0, 0, 0, 0x2f, bits & 255, (bits >> 8) & 255, (bits >> 16) & 255, (bits >>> 24) & 255], 64);
};
const webpExt = (w: number, h: number, flags = 0) =>
  padTo([...chars('RIFF'), 0, 0, 0, 0, ...chars('WEBP'), ...chars('VP8X'), 10, 0, 0, 0, flags, 0, 0, 0, ...le24(w - 1), ...le24(h - 1)], 64);
/** A JPEG's first bytes: an APP0 block, then the frame header. */
const jpeg = (w: number, h: number, sof = 0xc0) =>
  padTo([0xff, 0xd8, 0xff, 0xe0, 0, 16, ...new Array<number>(14).fill(0), 0xff, sof, 0, 17, 8, ...be16(h), ...be16(w), 3], 64);

{
  const a = avatarInfo(webp(256, 256));
  check('a lossy WebP is read: type and size', a?.mime === 'image/webp' && a.w === 256 && a.h === 256);
  const l = avatarInfo(webpLossless(200, 100));
  check('a lossless WebP is read', l?.mime === 'image/webp' && l.w === 200 && l.h === 100);
  const x = avatarInfo(webpExt(300, 256));
  check('an extended WebP is read', x?.mime === 'image/webp' && x.w === 300 && x.h === 256);
  check('an animated WebP is no profile photo', avatarInfo(webpExt(256, 256, 0x02)) === null);
  const j = avatarInfo(jpeg(256, 192));
  check('a JPEG is read: type and size', j?.mime === 'image/jpeg' && j.w === 256 && j.h === 192);
  check('a progressive JPEG too', avatarInfo(jpeg(128, 128, 0xc2))?.w === 128);
  check('a JPEG without a frame header is refused', avatarInfo(jpeg(128, 128, 0xc4)) === null);
  check('a side over the limit is refused (a small file must not unpack huge)', avatarInfo(webp(MAX_AVATAR_SIDE + 1, 256)) === null && avatarInfo(jpeg(256, 4000)) === null && avatarInfo(webpExt(16000, 16000)) === null);
  check('the limit itself passes', avatarInfo(webp(MAX_AVATAR_SIDE, MAX_AVATAR_SIDE)) !== null);
  check('a size of zero is refused', avatarInfo(webp(0, 256)) === null && avatarInfo(jpeg(256, 0)) === null);
  check('over the byte limit is refused', avatarInfo(webp(256, 256, MAX_AVATAR_BYTES + 1)) === null && avatarInfo(webp(256, 256, MAX_AVATAR_BYTES)) !== null);
  const png = padTo([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 64);
  const gif = padTo(chars('GIF89a'), 64);
  const svg = new Uint8Array(utf8('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'));
  const html = new Uint8Array(utf8('<!doctype html><script>alert(1)</script>'));
  check('PNG, GIF, SVG, HTML and nothing at all are refused', [png, gif, svg, html, new Uint8Array(0)].every((b) => avatarInfo(b) === null));
  check('a cut-off header is refused', avatarInfo(webp(256, 256).subarray(0, 20)) === null && avatarInfo(jpeg(256, 256).subarray(0, 24)) === null);
  const ok = toB64url(webp(256, 256));
  check('readAvatar gives the bytes back', readAvatar(ok)?.bytes.length === 64 && readAvatar(ok)?.info.w === 256 && isAvatar(ok));
  check('not base64url, not a string, empty: no photo', !isAvatar(`${ok}+`) && !isAvatar(`${ok}=`) && !isAvatar(7) && !isAvatar('') && !isAvatar(null) && !isAvatar(undefined));
  check('too long a string is refused before it is decoded', !isAvatar('A'.repeat(MAX_AVATAR_CHARS + 1)));
}

// ---------- the payload ----------
const IMG = toB64url(webp(256, 256));
const JPG = toB64url(jpeg(256, 256));
const dec = (o: unknown) => decodePayload(utf8(JSON.stringify(o)));
{
  check('`avatar` is a known payload type', PAYLOAD_TYPES.includes('avatar'));
  const p = dec({ t: 'avatar', at: 5, img: IMG });
  check('a photo round-trips', p?.t === 'avatar' && p.at === 5 && p.img === IMG && JSON.stringify(decodePayload(encodePayload(p))) === JSON.stringify(p));
  check('a JPEG one too', dec({ t: 'avatar', at: 5, img: JPG })?.t === 'avatar');
  const none = dec({ t: 'avatar', at: 5, img: '' });
  check('an empty one removes the photo', none?.t === 'avatar' && none.img === '');
  check('extra fields are dropped', JSON.stringify(dec({ t: 'avatar', at: 5, img: IMG, mime: 'text/html', name: 'x' })) === JSON.stringify({ t: 'avatar', at: 5, img: IMG }));
  check('no time, a bad time: refused', [undefined, 0, -1, 1.5, '5', 2 ** 60].every((at) => dec({ t: 'avatar', at, img: IMG }) === null));
  check('no picture field, or not a string: refused', dec({ t: 'avatar', at: 5 }) === null && dec({ t: 'avatar', at: 5, img: null }) === null && dec({ t: 'avatar', at: 5, img: 7 }) === null);
  check('anything that is not a small still WebP or JPEG: refused', [
    toB64url(padTo([0x89, 0x50, 0x4e, 0x47], 64)), toB64url(webpExt(256, 256, 0x02)), toB64url(webp(4000, 4000)), 'not base64!', `data:image/webp;base64,${IMG}`,
    toB64url(new Uint8Array(utf8('<svg onload=alert(1)>'))),
  ].every((img) => dec({ t: 'avatar', at: 5, img }) === null));

  // Sizes: the largest photo, in its payload, in a sealed envelope.
  const big = toB64url(webp(256, 256, MAX_AVATAR_BYTES));
  const payload: Payload = { t: 'avatar', at: 1_800_000_000_000, img: big };
  let bytes = 0;
  try {
    bytes = encodePayload(payload).length;
  } catch {
    // too long
  }
  check('the largest photo fits a payload', bytes > 0 && bytes <= MAX_PAYLOAD_BYTES, `${bytes}`);
  check('one byte more does not pass the check', !isAvatar(toB64url(webp(256, 256, MAX_AVATAR_BYTES + 1))));
  const NOW = Date.now();
  const E = epochOf(NOW);
  const user = () => {
    const seed = ed25519.utils.randomSecretKey();
    const chain = newChain(NOW);
    const keys = rotatingKeys(chain, E)!.pub;
    return { seed, pub: toB64url(ed25519.getPublicKey(seed)), keys, secretFor: (k: number) => rotatingKeys(chain, k) };
  };
  const a = user();
  const b = user();
  // With the sender's own next key announced (`rm`): the largest an envelope gets.
  const sealed = { ...seal(a.seed, { v: PROTOCOL_VERSION, id: toB64url(randomBytes(16)), from: a.pub, to: b.pub, ts: NOW, k: E, re: E, rk: a.keys.x, rm: a.keys.m }, b.keys, payload), sig: 'x'.repeat(86) };
  const size = JSON.stringify(sealed).length;
  console.log(`      largest photo: ${MAX_AVATAR_BYTES} bytes, payload ${bytes} bytes, envelope ${size} bytes (limit ${MAX_BODY_BYTES})`);
  check('the largest photo fits one envelope', size <= MAX_BODY_BYTES && parseEnvelope(sealed) !== null, `${size}`);
  const back = open(b.seed, b.pub, sealed, b.secretFor);
  check('and opens on the other side as the same photo', back?.t === 'avatar' && back.img === big);
}

// ---------- taking one (batch.ts) ----------
const ME = 'me'.padEnd(43, 'M');
const ANN = 'ann'.padEnd(43, 'A');
const BOB = 'bob'.padEnd(43, 'B');
const CAT = 'cat'.padEnd(43, 'C');
const GID = 'g'.padEnd(22, 'G');
const NOW = 1_800_000_000_000;
const contact = (pub: string, status: Contact['status'], more: Partial<Contact> = {}): Contact => ({
  pub, name: pub.slice(0, 3), alias: '', status, added: 1, lastTs: 0, lastText: '', lastOut: false, unread: 0, ...more,
});
let n = 0;
const env = (from: string, payload: Payload, more: Partial<Incoming> = {}): Incoming => ({ id: `e${++n}`, from, ts: NOW - 60_000, at: NOW - 60_000, payload, ...more });
const ctx: BatchCtx = { me: ME, now: NOW, active: null, hidden: false, autoOk: () => true, fileId: (peer, id) => `file ${peer} ${id}`, invitesKey: 'myInvites', groupSigOk: () => false };
/** A small database: contacts and message rows, changed by each batch. */
class Db {
  contacts = new Map<string, Contact>();
  messages = new Map<string, Message>();
  seen = new Set<string>();
  kv = new Map<string, unknown>();
  constructor(...cs: Contact[]) {
    for (const c of cs) this.contacts.set(c.pub, c);
  }
  run(items: Incoming[]): BatchPlan {
    const needs = batchNeeds(items, ctx);
    const s = emptyState();
    for (const c of this.contacts.values()) s.contacts.set(c.pub, structuredClone(c));
    for (const [peer, id] of needs.rows) {
      const m = this.messages.get(rowKey(peer, id));
      if (m) s.messages.set(rowKey(peer, id), structuredClone(m));
    }
    for (const [peer, id] of needs.seen) if (this.seen.has(rowKey(peer, id))) s.seen.add(rowKey(peer, id));
    for (const key of needs.kv) s.kv.set(key, structuredClone(this.kv.get(key)));
    const plan = planBatch(s, items, ctx);
    if (!needs.write && (plan.writes.rows.length || plan.writes.contacts.length || plan.writes.seen.length)) check('a read-only batch writes nothing', false);
    for (const m of plan.writes.rows) this.messages.set(rowKey(m.peer, m.id), m);
    for (const x of plan.writes.seen) this.seen.add(rowKey(x.peer, x.id));
    for (const pub of plan.writes.gone) this.contacts.delete(pub);
    for (const c of plan.writes.contacts) this.contacts.set(c.pub, c);
    for (const [k, v] of plan.writes.kv) this.kv.set(k, v);
    return plan;
  }
  c(pub: string): Contact {
    return this.contacts.get(pub)!;
  }
}
const avatar = (at: number, img = IMG): Payload => ({ t: 'avatar', at, img });
const fx = (p: BatchPlan) => p.effects.map((e) => e.t).join(',');
{
  const d = new Db(contact(ME, 'accepted'), contact(ANN, 'accepted'), contact(BOB, 'request'), contact(CAT, 'blocked'));
  let p = d.run([env(ANN, avatar(1000))]);
  check("a contact's photo is kept on their row", d.c(ANN).av?.img === IMG && d.c(ANN).av?.at === 1000);
  check('it is no message: no row, no receipt, no pop-up, not unread', p.writes.rows.length === 0 && fx(p) === '' && d.c(ANN).unread === 0 && d.c(ANN).lastText === '');
  check('and it leaves a seen marker (a replay is dropped)', p.writes.seen.length === 1);
  d.run([env(ANN, avatar(900, JPG))]);
  check('an older change that arrives late is ignored', d.c(ANN).av?.img === IMG);
  d.run([env(ANN, avatar(1000, JPG))]);
  check('so is one with the same time', d.c(ANN).av?.img === IMG);
  d.run([env(ANN, avatar(2000, JPG))]);
  check('a newer one replaces it', d.c(ANN).av?.img === JPG && d.c(ANN).av?.at === 2000);
  d.run([env(ANN, avatar(3000, ''))]);
  check('an empty one removes it, and the time stays (an older photo can\'t come back)', d.c(ANN).av !== undefined && d.c(ANN).av?.img === undefined && d.c(ANN).av?.at === 3000);
  d.run([env(ANN, avatar(2500))]);
  check('an older photo after the removal is ignored', d.c(ANN).av?.img === undefined);
  d.run([env(ANN, avatar(NOW + 10 ** 9))]);
  check('a time from the future is taken as now', d.c(ANN).av?.at === NOW && d.c(ANN).av?.img === IMG);

  p = d.run([env(BOB, avatar(1000))]);
  check('a request\'s photo is not stored (theirs comes once I accepted them), with no effect', d.c(BOB).av === undefined && d.c(BOB).status === 'request' && p.writes.contacts.length === 0 && fx(p) === '');
  p = d.run([env(CAT, avatar(1000))]);
  check('a blocked person\'s photo is dropped', d.c(CAT).av === undefined && p.writes.contacts.length === 0);
  const DAN = 'dan'.padEnd(43, 'D');
  p = d.run([env(DAN, avatar(1000))]);
  check('a stranger\'s photo is dropped, and makes no contact or request', !d.contacts.has(DAN) && p.writes.contacts.length === 0 && fx(p) === '');
  const first = env(ANN, avatar(5000, JPG));
  d.run([first]);
  const before = JSON.stringify(d.c(ANN));
  p = d.run([first]);
  check('the same envelope twice changes nothing', JSON.stringify(d.c(ANN)) === before && p.writes.contacts.length === 0);
}
{
  // My own photo, changed on another device of mine.
  const d = new Db(
    contact(ME, 'accepted'), contact(ANN, 'accepted', { avSent: 5 }), contact(BOB, 'request'), contact(CAT, 'blocked'),
    contact('dan'.padEnd(43, 'D'), 'accepted', { avWait: true }), contact(GID, 'accepted', { group: { members: [ME, ANN], owner: ME, ver: 1, sig: 's' } }),
  );
  const p = d.run([env(ME, avatar(1000))]);
  check('my own photo from another device goes on the row of the chat with myself', d.c(ME).av?.img === IMG && d.c(ME).av?.at === 1000);
  check('that device sends it: here my contacts count as sent', d.c(ANN).avSent === 1000);
  check('not a request, a blocked person, a group, or someone it still waits for', d.c(BOB).avSent === undefined && d.c(CAT).avSent === undefined && d.c(GID).avSent === undefined && d.c('dan'.padEnd(43, 'D')).avSent === undefined);
  check('and nothing is sent from here', fx(p) === '');
  d.run([env(ME, avatar(2000, ''))]);
  check('removed on another device: gone here, counted as told', d.c(ME).av?.img === undefined && d.c(ANN).avSent === 2000);
  const e = new Db(contact(ME, 'accepted'), contact(ANN, 'accepted'));
  e.run([env(ME, avatar(2000, ''))]);
  check('a removal when a contact never had a photo of mine marks nothing', e.c(ANN).avSent === undefined);
}
{
  // Someone I added (my photo waits) shows they know me.
  const wait = () => new Db(contact(ME, 'accepted', { av: { at: 7, img: IMG } }), contact(ANN, 'accepted', { avWait: true }));
  let d = wait();
  let p = d.run([env(ANN, { t: 'text', text: 'hi', name: 'Ann' })]);
  check('their first message: my photo no longer waits, and is due', d.c(ANN).avWait === undefined && fx(p).split(',').includes('avatar'));
  p = d.run([env(ANN, { t: 'text', text: 'again', name: 'Ann' })]);
  check('only once', !fx(p).split(',').includes('avatar'));
  d = wait();
  d.messages.set(rowKey(ANN, 's1'), { peer: ANN, id: 's1', out: true, kind: 'text', text: 'x', ts: NOW - 1000, status: 'sent' });
  p = d.run([env(ANN, { t: 'receipt', kind: 'delivered', ids: ['s1'] })]);
  check('their receipt does it too', d.c(ANN).avWait === undefined && fx(p) === 'avatar');
  d = wait();
  p = d.run([env(ANN, avatar(1000))]);
  check('and their own photo', d.c(ANN).avWait === undefined && d.c(ANN).av?.img === IMG && fx(p) === 'avatar');
  d = wait();
  p = d.run([env(ME, { t: 'sync', op: 'msg', peer: ANN, msg: { id: 'm'.padEnd(22, 'x'), ts: NOW - 5000, kind: 'text', text: 'from my other device' } })]);
  check('my first message to them from another device: my photo still waits for them to accept me', d.c(ANN).avWait === true && !fx(p).split(',').includes('avatar'));
  d = new Db(contact(ME, 'accepted', { av: { at: 7, img: IMG } }), contact(ANN, 'accepted', { avWait: true, avKeys: true }));
  p = d.run([env(ME, { t: 'sync', op: 'msg', peer: ANN, msg: { id: 'k'.padEnd(22, 'x'), ts: NOW - 5000, kind: 'text', text: 'from my other device' } })]);
  check('a photo that waited only for their keys follows that message from here', d.c(ANN).avWait === undefined && d.c(ANN).avKeys === undefined && fx(p).split(',').includes('avatar'));
  d = new Db(contact(ME, 'accepted', { av: { at: 7, img: IMG } }), contact(ANN, 'accepted', { avWait: true }), contact(GID, 'accepted', { group: { members: [ME, ANN], owner: ME, ver: 1, sig: 's' } }));
  p = d.run([env(ANN, { t: 'text', text: 'in the group', name: 'Ann', g: GID })]);
  check('a group message says nothing about knowing me', d.c(ANN).avWait === true && !fx(p).split(',').includes('avatar'));
}
{
  // A contact made on another device of mine.
  const d = new Db(contact(ME, 'accepted', { av: { at: 7, img: IMG } }), contact(BOB, 'request'), contact(ANN, 'accepted'));
  d.run([env(ME, { t: 'sync', op: 'contact', peer: BOB, status: 'accepted', name: 'Bob', alias: '' })]);
  check('accepted on another device: that one sends my photo, here it counts as sent', d.c(BOB).status === 'accepted' && d.c(BOB).avSent === 7);
  d.run([env(ME, { t: 'sync', op: 'contact', peer: ANN, status: 'accepted', name: 'Ann', alias: 'Annie' })]);
  check('a rename of someone who was a contact already marks nothing', d.c(ANN).alias === 'Annie' && d.c(ANN).avSent === undefined);
  d.run([env(ME, { t: 'sync', op: 'contact', peer: CAT, status: 'blocked', name: 'Cat', alias: '' })]);
  check('nor does a block', d.c(CAT).avSent === undefined);
  const e = new Db(contact(ME, 'accepted'), contact(BOB, 'request'));
  e.run([env(ME, { t: 'sync', op: 'contact', peer: BOB, status: 'accepted', name: 'Bob', alias: '' })]);
  check('without a photo of mine there is nothing to count', e.c(BOB).avSent === undefined);
}
{
  // Added on another device of mine, and they may not know me: my photo hasn't gone to them.
  const d = new Db(contact(ME, 'accepted', { av: { at: 7, img: IMG } }));
  d.run([env(ME, { t: 'sync', op: 'contact', peer: ANN, status: 'accepted', name: 'Ann', alias: '', aw: true })]);
  check('added on another device: my photo waits here too, and does not count as sent', d.c(ANN).avWait === true && d.c(ANN).avSent === undefined);
  const p = d.run([env(ANN, { t: 'text', text: 'hi', name: 'Ann' })]);
  check('once they write, this device sends it', d.c(ANN).avWait === undefined && fx(p).split(',').includes('avatar'));
  const s = dec({ t: 'sync', op: 'contact', peer: ANN, status: 'accepted', name: 'Ann', alias: '', aw: true });
  check('the note about it round-trips; anything but true is dropped', s?.t === 'sync' && s.op === 'contact' && s.aw === true && !('aw' in (dec({ t: 'sync', op: 'contact', peer: ANN, status: 'accepted', name: 'Ann', alias: '', aw: 1 }) ?? { aw: 1 })));
}
{
  // A contact's photo is missing here: it is asked for.
  const DAY = 86_400_000;
  const ask: Payload = { t: 'avatar', at: 1, img: '', ask: true };
  const asks = (p: BatchPlan) => p.effects.filter((e) => e.t === 'avatarAsk').length;
  const text = () => env(ANN, { t: 'text', text: 'hi', name: 'Ann' });
  let d = new Db(contact(ME, 'accepted'), contact(ANN, 'accepted'));
  check('a message from a contact without a photo: asked for, once for the batch', asks(d.run([text(), text()])) === 1 && d.c(ANN).avAsk === NOW);
  check('not again with the next one', asks(d.run([text()])) === 0);
  d.c(ANN).avAsk = NOW - 8 * DAY;
  check('a week later it is', asks(d.run([text()])) === 1);
  d.c(ANN).avAsk = NOW + DAY;
  check('a clock that was set back does not stop it', asks(d.run([text()])) === 1);
  d = new Db(contact(ME, 'accepted'), contact(ANN, 'accepted'));
  check('a receipt does it too', asks(d.run([env(ANN, { t: 'receipt', kind: 'delivered', ids: ['s1'] })])) === 1 && d.c(ANN).avAsk === NOW);
  check('not when another device of mine has the message already', asks(new Db(contact(ANN, 'accepted')).run([env(ANN, { t: 'text', text: 'hi', name: 'Ann' }, { got: true })])) === 0);
  check('not at the first sign that they know me', asks(new Db(contact(ANN, 'accepted', { avWait: true })).run([text()])) === 0);
  check('not right after they became a contact: it is on its way', asks(new Db(contact(ANN, 'accepted', { added: NOW - 60_000 })).run([text()])) === 0);
  check('not with a photo, nor when they removed theirs', asks(new Db(contact(ANN, 'accepted', { av: { at: 5, img: IMG } })).run([text()])) === 0 && asks(new Db(contact(ANN, 'accepted', { av: { at: 5 } })).run([text()])) === 0);
  check('a question that an older app kept as a removed photo does not count as one', asks(new Db(contact(ANN, 'accepted', { av: { at: 1 } })).run([text()])) === 1);
  check('never a request, a blocked person or a group', asks(new Db(contact(ANN, 'request')).run([text()])) === 0 && asks(new Db(contact(ANN, 'blocked')).run([text()])) === 0
    && asks(new Db(contact(ANN, 'accepted'), contact(GID, 'accepted', { group: { members: [ME, ANN], owner: ME, ver: 1, sig: 's' } })).run([env(ANN, { t: 'text', text: 'x', name: 'Ann', g: GID })])) === 0);

  // And the other side: a contact asks for mine.
  d = new Db(contact(ME, 'accepted', { av: { at: 7, img: IMG } }), contact(ANN, 'accepted', { avSent: 7, av: { at: 5, img: IMG } }), contact(BOB, 'request'), contact(CAT, 'blocked'));
  let p = d.run([env(ANN, ask)]);
  check('a contact asks: mine is due again, theirs stays', fx(p) === 'avatar' && d.c(ANN).avSent === undefined && d.c(ANN).av?.img === IMG && d.c(ANN).av?.at === 5);
  d.c(ANN).avSent = 7;
  p = d.run([env(ANN, ask)]);
  check('asked again within the hour: nothing', fx(p) === '' && d.c(ANN).avSent === 7);
  d.c(ANN).avTold = NOW - 2 * 3_600_000;
  check('later it goes again', fx(d.run([env(ANN, ask)])) === 'avatar' && d.c(ANN).avSent === undefined);
  p = d.run([env(BOB, ask), env(CAT, ask), env('dan'.padEnd(43, 'D'), ask)]);
  check('a request, a blocked person and a stranger get nothing', fx(p) === '' && p.writes.contacts.length === 0);
  check('the ask round-trips', JSON.stringify(dec(ask)) === JSON.stringify(ask));
  check('with a picture, or a mark that is not true, it is none', dec({ ...ask, img: IMG }) === null && !('ask' in (dec({ ...ask, ask: 1 }) ?? { ask: 1 })));
  const mine: Payload = { t: 'avatar', at: 7, img: IMG };
  check('in the outbox an ask and my photo don\'t replace each other', !replacesQueued(ask, mine) && !replacesQueued(mine, ask) && replacesQueued(ask, ask) && replacesQueued(mine, mine));
}
{
  // Someone joins with my invite.
  const proof = 'p'.repeat(43);
  const d = new Db(contact(ME, 'accepted', { av: { at: 7, img: IMG } }));
  d.kv.set('myInvites', { [proof]: NOW + 1000 });
  const p = d.run([env(ANN, { t: 'hello', name: 'Ann', inv: proof })]);
  check('a new member who joined with my invite is due my photo', d.c(ANN).status === 'accepted' && fx(p).split(',').includes('avatar'));
}

// ---------- backups and device links ----------
{
  const c = (over: Partial<Contact>): Contact => ({ pub: ANN, name: 'Ann', alias: '', status: 'accepted', added: 1, lastTs: 0, lastText: '', unread: 0, ...over });
  const back = (over: Partial<Contact>) => cleanContacts([c(over)])[0];
  check('a photo comes back with its contact', back({ av: { at: 9, img: IMG }, avSent: 4, avWait: true }).av?.img === IMG && back({ av: { at: 9, img: IMG } }).av?.at === 9);
  check('and what I sent them', back({ avSent: 4 }).avSent === 4 && back({ avWait: true }).avWait === true);
  check('a removed photo comes back as removed', JSON.stringify(back({ av: { at: 9 } }).av) === JSON.stringify({ at: 9 }));
  check('a picture that does not pass the check is left out, the contact stays', back({ av: { at: 9, img: 'PHN2Zz4' } }).av === undefined && back({ av: { at: 9, img: 'PHN2Zz4' } }).pub === ANN);
  check('malformed parts are left out', back({ av: 'x' as never }).av === undefined && back({ av: { at: 'x' as never, img: IMG } }).av === undefined && back({ avSent: 'x' as never }).avSent === undefined && back({ avWait: 1 as never }).avWait === undefined);
  const row = (over: Partial<Message>): Message => ({ peer: ANN, id: 'i'.padEnd(22, 'x'), out: true, kind: 'text', text: 'x', ts: 5, status: 'read', ...over });
  const one = (over: Partial<Message>) => cleanMessages([row(over)])[0];
  check('the receipt times of a message come back', JSON.stringify(one({ rc: { d: 6, r: 7 } }).rc) === JSON.stringify({ d: 6, r: 7 }));
  check('malformed ones, or on a received message, do not', one({ rc: { d: 'x' as never } }).rc === undefined && one({ rc: 'x' as never }).rc === undefined && one({ out: false, status: 'seen', rc: { d: 6 } }).rc === undefined);
}

// ---------- the read time on the ticks ----------
{
  const d = new Db(contact(ME, 'accepted'), contact(ANN, 'accepted'));
  const out = (id: string, status: Message['status']): Message => ({ peer: ANN, id, out: true, kind: 'text', text: id, ts: NOW - 9000, status });
  for (const m of [out('s1', 'sent'), out('s2', 'sent'), out('s3', 'sent')]) d.messages.set(rowKey(ANN, m.id), m);
  d.run([env(ANN, { t: 'receipt', kind: 'delivered', ids: ['s1', 's2'] }, { at: NOW - 5000 })]);
  const m = (id: string) => d.messages.get(rowKey(ANN, id))!;
  check('"delivered" is kept with the time the server took the receipt', m('s1').status === 'delivered' && m('s1').rc?.d === NOW - 5000 && m('s1').rc?.r === undefined);
  d.run([env(ANN, { t: 'receipt', kind: 'read', ids: ['s1', 's3'] }, { at: NOW - 3000 })]);
  check('"read" adds its own time and keeps the first', m('s1').status === 'read' && m('s1').rc?.d === NOW - 5000 && m('s1').rc?.r === NOW - 3000);
  check('"read" without "delivered" before it: both are that time', m('s3').rc?.d === NOW - 3000 && m('s3').rc?.r === NOW - 3000);
  d.run([env(ANN, { t: 'receipt', kind: 'read', ids: ['s1'] }, { at: NOW - 1000 }), env(ANN, { t: 'receipt', kind: 'delivered', ids: ['s1'] }, { at: NOW - 500 })]);
  check('a repeated receipt changes no time', m('s1').rc?.d === NOW - 5000 && m('s1').rc?.r === NOW - 3000);
  d.run([env(ANN, { t: 'receipt', kind: 'delivered', ids: ['s2'] }, { at: NOW + 10 ** 9 })]);
  check('a receipt never has a time in this device\'s future', m('s2').rc?.d === NOW - 5000);

  check('receiptTimes: delivered, then read', JSON.stringify(receiptTimes(receiptTimes(undefined, 'delivered', 5), 'read', 9)) === JSON.stringify({ d: 5, r: 9 }));
  check('receiptTimes: opened (view once) proves it arrived, says nothing of read', JSON.stringify(receiptTimes(undefined, 'opened', 5)) === JSON.stringify({ d: 5 }));
  const clock = (t: number) => `<${t}>`;
  check('ticks: "Read 21:07"', tickText('read', { d: 5, r: 9 }, clock) === 'Read <9>');
  check('ticks: "Delivered 21:04"', tickText('delivered', { d: 5 }, clock) === 'Delivered <5>');
  check('ticks: read shown as delivered (read receipts off) gives the delivery time', tickText('delivered', { d: 5, r: 9 }, clock) === 'Delivered <5>');
  check('ticks: a row from before the times were kept says just the word', tickText('read', undefined, clock) === 'Read' && tickText('delivered', {}, clock) === 'Delivered');
  check('ticks: sent is "Sent"', tickText('sent', undefined, clock) === 'Sent');
  const mem = { a: { d: 5, r: 9 }, b: { d: 6, r: 12 }, c: { d: 7 }, e: {} };
  check('group ticks: who read, and when the last one did', groupTickText(mem, true, clock) === 'Read by 2 of 4 · last <12>');
  check('group ticks: read receipts off, or nobody read: delivered', groupTickText(mem, false, clock) === 'Delivered to 3 of 4 · last <7>' && groupTickText({ a: { d: 5 }, b: {} }, true, clock) === 'Delivered to 1 of 2 · last <5>');
  check('group ticks: nobody got it yet', groupTickText({ a: {}, b: {} }, true, clock) === 'Sent' && groupTickText({}, true, clock) === 'Sent');
}

// ---------- shared into the app ----------
{
  check('files go to contacts, Notes and groups I am in', takesFiles({ status: 'accepted' }) && takesFiles({ status: 'accepted', group: {} }));
  check('not to a request, a blocked contact, a group I left or have not joined', ![{ status: 'pending' }, { status: 'blocked' }, { status: 'accepted', group: { out: 'left' } }, { status: 'accepted', group: { invite: {} } }].some(takesFiles));
  check('a dragged file is one, a dragged text or link is not', dragsFiles({ dataTransfer: { types: ['Files'] } }) && !dragsFiles({ dataTransfer: { types: ['text/plain', 'text/uri-list'] } }) && !dragsFiles({ dataTransfer: null }));
  check('a page shared from a browser: title, then the link', shareText('A page', '', 'https://a.example/x') === 'A page\nhttps://a.example/x');
  check('Android puts the link into the text: not twice', shareText('A page', 'https://a.example/x', 'https://a.example/x') === 'A page\nhttps://a.example/x');
  check('text that already has the title and the link stays as it is', shareText('A page', 'A page https://a.example/x', 'https://a.example/x') === 'A page https://a.example/x');
  check('only text', shareText('', '  just words  ', '') === 'just words');
  check('only a link', shareText('', '', 'https://a.example/x') === 'https://a.example/x');
  check('a title that is the link is not repeated', shareText('https://a.example/x', '', 'https://a.example/x') === 'https://a.example/x');
  check('nothing shared: nothing', shareText('', ' ', '') === '');
  const now = 1_800_000_000_000;
  const meta = parseShareMeta({ at: now - 1000, title: 't', text: 'x', url: 'u', more: 2, files: [{ name: 'a.jpg', type: 'image/jpeg', last: 5 }, 'junk', { name: 7 }] }, now);
  check('the service worker\'s note is read', meta?.title === 't' && meta.more === 2 && meta.files.length === 3 && meta.files[0].name === 'a.jpg' && meta.files[1].name === '' && meta.files[2].name === '' && meta.files[2].last === 0);
  check('one that waited too long is dropped', parseShareMeta({ at: now - SHARE_KEEP_MS - 1, files: [] }, now) === null && parseShareMeta({ at: now - SHARE_KEEP_MS + 1000, files: [] }, now) !== null);
  check('not a note, or one from the future: dropped', parseShareMeta(null, now) === null && parseShareMeta('x', now) === null && parseShareMeta({ files: [] }, now) === null && parseShareMeta({ at: now + 3600_000 }, now) === null);
  check('missing parts read as empty', parseShareMeta({ at: now }, now)?.files.length === 0 && parseShareMeta({ at: now }, now)?.text === '');
}

console.log(failures === 0 ? '\nAll avatar checks passed.' : `\n${failures} failed.`);
process.exit(failures ? 1 : 0);
