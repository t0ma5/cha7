// Unit test for what albums, shared contacts, shared places, the pinned
// message and the chat-list tabs are made of: the payload parser
// (shared/src/payload.ts), lib/location.ts, lib/chatfilter.ts, the album rows
// of lib/group.ts and the export lines. Run: node scripts/share-test.ts

import { MAX_LOC_ACC, decodePayload, encodePayload, parseCard, parseLoc, roundCoord, type Payload } from '../shared/src/index.ts';
import { accText, coordsText, fromReading, mapsLink, mapsTarget } from '../web/src/lib/location.ts';
import { TAB_MIN_CHATS, inTab, isChatTab, isUnreadChat, tabsWanted } from '../web/src/lib/chatfilter.ts';
import { canStar } from '../web/src/lib/star.ts';
import { ALBUM_MAX, logRows, sameAlbum } from '../web/src/lib/group.ts';
import { chatToJson, chatToText } from '../web/src/lib/export.ts';
import { cleanContacts, cleanMessages } from '../web/src/lib/backup.ts';
import type { Contact, Message } from '../web/src/lib/db.ts';

let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  (${detail})`}`);
  if (!ok) failures++;
};

const ANN = 'ann'.padEnd(43, 'A');
const BOB = 'bob'.padEnd(43, 'B');
const GID = 'g'.padEnd(22, 'G');
const ID = 'm'.padEnd(22, 'x');
const AL = 'a'.padEnd(22, 'l');
const raw = (p: unknown) => decodePayload(new TextEncoder().encode(JSON.stringify(p)));
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const blob = { id: 'b'.padEnd(22, 'b'), key: 'k'.repeat(43), nb: 'n'.repeat(22), n: 1, size: 100 };
const photo = { t: 'media', kind: 'image', name: 'Me', blob, mime: 'image/jpeg' };

// ---------- shared contact ----------
{
  const p: Payload = { t: 'contact', pub: BOB, cname: 'Bob B', name: 'Ann' };
  check('a contact card round-trips', same(decodePayload(encodePayload(p)), p));
  check('with a reply, a group, a timer and "forwarded"', same(raw({ ...p, g: GID, ttl: 3600, fwd: true, reply: { id: ID, author: ANN, kind: 'text', snippet: 'hi' } }), { t: 'contact', pub: BOB, cname: 'Bob B', name: 'Ann', reply: { id: ID, author: ANN, kind: 'text', snippet: 'hi' }, fwd: true, g: GID, ttl: 3600 }));
  check('an empty name is allowed (the key is what counts)', same(raw({ ...p, cname: '' }), { ...p, cname: '' }));
  check('a key that is no key is refused', raw({ ...p, pub: 'short' }) === null && raw({ ...p, pub: 5 }) === null && raw({ t: 'contact', cname: 'x', name: 'Ann' }) === null);
  check('a name that is not clean is refused (control characters, spaces at the ends, over-long)', raw({ ...p, cname: 'Bob‮' }) === null && raw({ ...p, cname: ' Bob' }) === null && raw({ ...p, cname: 'x'.repeat(200) }) === null && raw({ ...p, cname: 7 }) === null);
  check('never view once, no mentions, no text', raw({ ...p, once: true }) === null && raw({ ...p, g: GID, mentions: [ANN] }) === null && raw({ ...p, text: 'hi' }) === null);
  check('a malformed group, timer, reply or fwd is refused', raw({ ...p, g: 'x' }) === null && raw({ ...p, ttl: 5 }) === null && raw({ ...p, reply: { id: 'x' } }) === null && raw({ ...p, fwd: 1 }) === null);
  check('parseCard: key and clean name', same(parseCard(BOB, 'Bob'), { pub: BOB, name: 'Bob' }) && parseCard(BOB, 'Bob\n') === null && parseCard('x', 'Bob') === null);
}

// ---------- shared place ----------
{
  const p: Payload = { t: 'loc', lat: 60.16952, lon: 24.93545, acc: 12, name: 'Ann' };
  check('a location round-trips', same(decodePayload(encodePayload(p)), p));
  check('in a group, with a timer', same(raw({ ...p, g: GID, ttl: 86400 }), { ...p, g: GID, ttl: 86400 }));
  check('the edges of the globe are fine', raw({ ...p, lat: -90, lon: 180 }) !== null && raw({ ...p, lat: 90, lon: -180 }) !== null && raw({ ...p, lat: 0, lon: 0, acc: 0 }) !== null);
  check('off the globe is refused', raw({ ...p, lat: 90.00001 }) === null && raw({ ...p, lon: -180.5 }) === null);
  check('more than 5 decimals is refused (the app rounds)', raw({ ...p, lat: 60.169524 }) === null && raw({ ...p, lon: 24.9354501 }) === null);
  check('not a number is refused', raw({ ...p, lat: '60.1' }) === null && raw({ ...p, lon: null }) === null && raw({ t: 'loc', lat: 1, name: 'Ann', acc: 1 }) === null);
  check('accuracy: whole metres, not negative, not absurd', raw({ ...p, acc: 1.5 }) === null && raw({ ...p, acc: -1 }) === null && raw({ ...p, acc: MAX_LOC_ACC + 1 }) === null && raw({ ...p, acc: MAX_LOC_ACC }) !== null && raw({ ...p, acc: undefined }) === null);
  check('never a forward, never view once, no text', raw({ ...p, fwd: true }) === null && raw({ ...p, once: true }) === null && raw({ ...p, text: 'x' }) === null);
  check('roundCoord gives what parseLoc takes', parseLoc(roundCoord(60.1695249), roundCoord(-24.9354551), 3) !== null && roundCoord(1.234567) === 1.23457);
}

// ---------- pinned message ----------
{
  check('a pin round-trips', same(decodePayload(encodePayload({ t: 'pin', id: ID, at: 5 })), { t: 'pin', id: ID, at: 5 }));
  check('an unpin has no id', same(raw({ t: 'pin', at: 5, g: GID }), { t: 'pin', at: 5, g: GID }));
  check('a bad id, time or group is refused', raw({ t: 'pin', id: 'x', at: 5 }) === null && raw({ t: 'pin', id: ID, at: 0 }) === null && raw({ t: 'pin', id: ID, at: 1.5 }) === null && raw({ t: 'pin', id: ID }) === null && raw({ t: 'pin', id: ID, at: 5, g: 'no' }) === null && raw({ t: 'pin', id: '', at: 5 }) === null);
  check('the copy for my own devices', same(raw({ t: 'sync', op: 'pinmsg', peer: ANN, id: ID, at: 9 }), { t: 'sync', op: 'pinmsg', peer: ANN, id: ID, at: 9 }) && same(raw({ t: 'sync', op: 'pinmsg', peer: GID, at: 9 }), { t: 'sync', op: 'pinmsg', peer: GID, at: 9 }));
  check('a malformed copy is refused', raw({ t: 'sync', op: 'pinmsg', peer: ANN, id: 'x', at: 9 }) === null && raw({ t: 'sync', op: 'pinmsg', peer: ANN, id: ID }) === null);
}

// ---------- album ----------
{
  check('a photo may carry an album id', (raw({ ...photo, al: AL }) as { al?: string } | null)?.al === AL);
  check('a photo without one has none', raw(photo) !== null && !('al' in (raw(photo) as object)));
  check('a malformed album id is refused', raw({ ...photo, al: 'short' }) === null && raw({ ...photo, al: 5 }) === null);
  check('only photos have albums', raw({ t: 'media', kind: 'audio', name: 'Me', blob, mime: 'audio/ogg', al: AL }) === null && raw({ t: 'media', kind: 'file', name: 'Me', blob, mime: 'application/octet-stream', fname: 'a.pdf', al: AL }) === null);
  check('never together with view once', raw({ ...photo, once: true, al: AL }) === null && raw({ ...photo, once: true }) !== null);
  const media = { kind: 'image', mime: 'image/jpeg', blob };
  const sync = (msg: object) => raw({ t: 'sync', op: 'msg', peer: ANN, msg: { id: ID, ts: 1, ...msg } }) as { msg: Record<string, unknown> } | null;
  check('the copy for my devices keeps the album id', sync({ kind: 'image', text: '', media, al: AL })?.msg.al === AL);
  check('the copy of a text has no album', sync({ kind: 'text', text: 'hi', al: AL }) === null);
  check('the copy of a contact card', same(sync({ kind: 'text', text: '', card: { pub: BOB, name: 'Bob' } })?.msg, { id: ID, ts: 1, kind: 'text', text: '', card: { pub: BOB, name: 'Bob' } }));
  check('the copy of a location', same(sync({ kind: 'text', text: '', loc: { lat: 1.5, lon: -2.25, acc: 9 }, ttl: 3600 })?.msg, { id: ID, ts: 1, kind: 'text', text: '', ttl: 3600, loc: { lat: 1.5, lon: -2.25, acc: 9 } }));
  check('a card or a place with text, a file, both, or view once is refused', sync({ kind: 'text', text: 'x', card: { pub: BOB, name: 'Bob' } }) === null && sync({ kind: 'image', text: '', media, card: { pub: BOB, name: 'Bob' } }) === null && sync({ kind: 'text', text: '', card: { pub: BOB, name: 'Bob' }, loc: { lat: 1, lon: 1, acc: 1 } }) === null && sync({ kind: 'text', text: '', loc: { lat: 1, lon: 1, acc: 1 }, once: 'text' }) === null);
  check('a malformed card or place in a copy is refused', sync({ kind: 'text', text: '', card: { pub: 'x', name: 'Bob' } }) === null && sync({ kind: 'text', text: '', loc: { lat: 91, lon: 1, acc: 1 } }) === null && sync({ kind: 'text', text: '', card: null }) === null && sync({ kind: 'text', text: '', loc: { lat: 1, lon: 1, acc: 1 }, fwd: true }) === null);
}

// ---------- lib/location.ts ----------
{
  check('a reading is rounded to 5 decimals, the accuracy up to whole metres', same(fromReading(60.169524912, 24.935451234, 11.2), { lat: 60.16952, lon: 24.93545, acc: 12 }));
  check('what it gives passes the parser', (() => {
    const l = fromReading(-33.856784123, 151.215296987, 4.9)!;
    return parseLoc(l.lat, l.lon, l.acc) !== null;
  })());
  check('no accuracy from the device: sent as unknown', fromReading(1, 2, NaN)?.acc === MAX_LOC_ACC && fromReading(1, 2, -5)?.acc === MAX_LOC_ACC && fromReading(1, 2, 1e12)?.acc === MAX_LOC_ACC);
  check('a reading off the globe is no reading', fromReading(91, 0, 5) === null && fromReading(0, 181, 5) === null && fromReading(NaN, 0, 5) === null);
  check('never -0', Object.is(fromReading(-0.000001, -0.000001, 1)?.lat, 0) && Object.is(fromReading(-0.000001, -0.000001, 1)?.lon, 0));
  check('coordinates as text: 5 decimals, a dot', coordsText({ lat: 60.1, lon: -24.93545 }) === '60.10000, -24.93545');
  check('accuracy as text', accText(12) === 'accurate to about 12 m' && accText(0) === 'accurate to about 1 m' && accText(1500) === 'accurate to about 1.5 km' && accText(2000) === 'accurate to about 2 km' && accText(25_400) === 'accurate to about 25 km' && accText(MAX_LOC_ACC) === 'accuracy unknown');
  check('which maps link: Android, Apple, anything else', mapsTarget('Mozilla/5.0 (Linux; Android 14; Pixel 8)') === 'android' && mapsTarget('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)') === 'apple' && mapsTarget('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)') === 'apple' && mapsTarget('Mozilla/5.0 (Windows NT 10.0; Win64; x64)') === 'other' && mapsTarget('') === 'other');
  const l = { lat: 60.16952, lon: -24.9 };
  check('Android gets a geo: link', mapsLink(l, 'android').href === 'geo:60.16952,-24.90000?q=60.16952,-24.90000');
  check('Apple gets maps.apple.com', mapsLink(l, 'apple').href === 'https://maps.apple.com/?ll=60.16952,-24.90000&q=60.16952,-24.90000');
  check('the rest gets openstreetmap.org', mapsLink(l, 'other').href === 'https://www.openstreetmap.org/?mlat=60.16952&mlon=-24.90000#map=16/60.16952/-24.90000');
  check('the button names who gets to see the place', mapsLink(l, 'apple').label.includes('Apple Maps') && mapsLink(l, 'other').label.includes('OpenStreetMap') && mapsLink(l, 'android').label.includes('maps app'));
  check('a link is made of digits only', ['android', 'apple', 'other'].every((t) => /^[a-z]+:[a-z0-9./?=&#,:-]+$/i.test(mapsLink(l, t as 'android').href)));
}

// ---------- chat-list tabs ----------
{
  const chat = (over: object = {}) => ({ pub: ANN, status: 'accepted', unread: 0, ...over });
  check('the tab names', isChatTab('all') && isChatTab('unread') && isChatTab('groups') && !isChatTab('x') && !isChatTab(undefined));
  check('tabs show from six chats on', TAB_MIN_CHATS === 6);
  check('"All" holds every chat', inTab(chat(), 'all') && inTab(chat({ group: {} }), 'all'));
  check('unread: messages not read yet', isUnreadChat(chat({ unread: 2 })) && !isUnreadChat(chat()));
  check('unread: marked as unread, or a mention', isUnreadChat(chat({ marked: true })) && isUnreadChat(chat({ group: { mentions: 1 } })) && !isUnreadChat(chat({ group: { mentions: 0 } })));
  check('a blocked contact is never unread', !isUnreadChat(chat({ unread: 3, status: 'blocked' })));
  check('"Unread" keeps the open chat while it is open', !inTab(chat(), 'unread') && inTab(chat(), 'unread', ANN) && !inTab(chat(), 'unread', BOB) && inTab(chat({ unread: 1 }), 'unread'));
  check('"Groups" holds group chats only', inTab(chat({ pub: GID, group: {} }), 'groups') && !inTab(chat({ unread: 5 }), 'groups'));
  // "Starred" lists messages, not chats.
  check('"Starred" is a tab', isChatTab('starred') && !isChatTab('star'));
  check('no chat is in "Starred"', !inTab(chat(), 'starred') && !inTab(chat({ unread: 3 }), 'starred', ANN) && !inTab(chat({ pub: GID, group: {} }), 'starred'));
  check('the tabs are there from six chats on', !tabsWanted(0, false) && !tabsWanted(5, false) && tabsWanted(6, false) && tabsWanted(60, false));
  check('or as soon as a message is starred', tabsWanted(0, true) && tabsWanted(1, true) && tabsWanted(5, true) && tabsWanted(6, true));
}

// ---------- which message can be starred (the menu's star, the terminal's `s`, the index) ----------
{
  const m = (over: object = {}) => ({ peer: ANN, id: ID, out: false, text: 'hi', ts: 5, status: 'seen', ...over });
  check('a text, a photo, a file, a place, a contact can be starred', canStar(m()) && canStar(m({ kind: 'image', text: '', media: {} })) && canStar(m({ loc: {} })) && canStar(m({ card: {} })));
  check('mine, a forwarded, an imported, an edited, a disappearing one too', canStar(m({ out: true })) && canStar(m({ fwd: true })) && canStar(m({ imported: 'whatsapp' })) && canStar(m({ edited: 9 })) && canStar(m({ exp: 99, ttl: 60 })));
  check('an archived note can, a note in the trash can not', canStar(m({ arch: true })) && !canStar(m({ trash: true })));
  check('not a deleted message', !canStar(m({ deleted: true, text: '' })));
  check('not a line about the chat', !canStar(m({ sys: { t: 'timer' } })));
  check('not a view-once message, in any state', ['closed', 'opened', 'expired', 'none', 'out'].every((st) => !canStar(m({ once: { st, k: 'image' } }))));
  check('not a reminder that arrived', !canStar(m({ rmd: { peer: ANN, id: ID } })));
  // A backup with history and a device link carry whole rows: the star comes along (the index key is made anew by the database).
  const kept = cleanMessages([m({ starred: true, star: 5 }), m({ id: AL })]);
  check('a backup keeps a star', kept.length === 2 && kept[0].starred === true && kept[1].starred === undefined);
  check('an exported chat does not say what is starred', !chatToText([m({ starred: true }) as Message], 'Ann', 'Me').toLowerCase().includes('star') && !JSON.stringify(chatToJson([m({ starred: true }) as Message], 'Ann', 'Me')).toLowerCase().includes('star'));
}

// ---------- album rows in the log ----------
{
  const t0 = new Date(2026, 0, 5, 12, 0, 0).getTime();
  let k = 0;
  const m = (over: object = {}) => ({ id: `m${++k}`, out: false, ts: t0 + k * 10, ...over });
  const pic = (al: string | undefined, over: object = {}) => m({ al, media: { kind: 'image' }, ...over });
  const rows = (list: ReturnType<typeof m>[], breakAt: string | null = null) => logRows(list, breakAt).map((r) => r.n).join();
  check('messages without an album are rows of one', rows([m(), m(), m()]) === '1,1,1' && logRows([]).length === 0);
  check('photos of one album are one row', rows([m(), pic('A'), pic('A'), pic('A'), m()]) === '1,3,1');
  check('rows say where they start', same(logRows([m(), pic('A'), pic('A'), m()]), [{ i: 0, n: 1 }, { i: 1, n: 2 }, { i: 3, n: 1 }]));
  check('one photo of an album alone is a row of one', rows([pic('A'), m()]) === '1,1');
  check('two albums next to each other stay two', rows([pic('A'), pic('A'), pic('B'), pic('B')]) === '2,2');
  check('a message in between splits an album', rows([pic('A'), m(), pic('A'), pic('A')]) === '1,1,2');
  check('the same id from the other side is not the same album', rows([pic('A'), pic('A', { out: true })]) === '1,1' && !sameAlbum(pic('A'), pic('A', { out: true })));
  check('nor from another member of a group', rows([pic('A', { from: ANN }), pic('A', { from: BOB })]) === '1,1' && rows([pic('A', { from: ANN }), pic('A', { from: ANN })]) === '2');
  check('a deleted photo, a view-once one, or a file is not part of it', rows([pic('A'), pic('A', { deleted: true, media: undefined }), pic('A')]) === '1,1,1' && rows([pic('A'), pic('A', { once: { st: 'closed' } })]) === '1,1' && rows([pic('A'), m({ al: 'A', media: { kind: 'file' } })]) === '1,1');
  check('never across midnight', rows([pic('A', { ts: new Date(2026, 0, 5, 23, 59, 59).getTime() }), pic('A', { ts: new Date(2026, 0, 6, 0, 0, 1).getTime() })]) === '1,1');
  const many = Array.from({ length: ALBUM_MAX + 3 }, () => pic('A'));
  check('at most ten photos in one grid', rows(many) === `${ALBUM_MAX},3`);
  const list = [pic('A'), pic('A'), pic('A'), pic('A')];
  check('the first unread message starts a new row', rows(list, list[2].id) === '2,2' && rows(list, list[0].id) === '4');
}

// ---------- export ----------
{
  const t0 = new Date(2026, 10, 17, 14, 8).getTime();
  const row = (over: Partial<Message>): Message => ({ peer: ANN, id: ID, out: false, text: '', ts: t0, status: 'seen', kind: 'text', ...over });
  const txt = (m: Message) => chatToText([m], 'Ann', 'Me', t0).split('\n')[3];
  check('a contact card exports as a readable line', txt(row({ card: { pub: BOB, name: 'Bob B' } })) === '[2026-11-17 14:08] Ann: [contact: Bob B]');
  check('a card without a name', txt(row({ card: { pub: BOB, name: '' } })).endsWith('[contact: no name]'));
  check('a location exports as its coordinates', txt(row({ out: true, loc: { lat: 60.1, lon: 24.9, acc: 10 } })) === '[2026-11-17 14:08] Me: [location 60.1, 24.9]');
  check('a disappearing card or place exports nothing of itself', txt(row({ card: { pub: BOB, name: 'Bob' }, exp: t0 + 1e9 })).endsWith('[disappearing message]') && txt(row({ loc: { lat: 1, lon: 2, acc: 3 }, exp: t0 + 1e9 })).endsWith('[disappearing message]'));
  const json = (m: Message) => JSON.parse(chatToJson([m], 'Ann', 'Me', t0)).messages[0];
  check('the JSON export carries the card and the place', same(json(row({ card: { pub: BOB, name: 'Bob' } })).contact, { name: 'Bob', key: BOB }) && same(json(row({ loc: { lat: 60.1, lon: 24.9, acc: 10 } })).location, { lat: 60.1, lon: 24.9, accuracyMeters: 10 }));
  check('and which photos were one album', json(row({ kind: 'image', al: AL, media: { ...blob, kind: 'image', mime: 'image/jpeg', have: true } })).album === AL);
  check('a pin line in a 1:1 chat is exported as a line', chatToText([row({ sys: { t: 'pin', by: ANN } })], 'Ann', 'Me', t0, { member: () => 'Ann', sys: () => 'Ann pinned a message', solo: true }).includes('* Ann pinned a message'));
}

// ---------- backup and device link ----------
{
  const row = (over: Partial<Message>): Message => ({ peer: ANN, id: ID, out: false, text: '', ts: 1, status: 'seen', kind: 'text', ...over });
  const one = (m: Message) => cleanMessages([m])[0];
  check('a card and a place come back from a backup', same(one(row({ card: { pub: BOB, name: 'Bob' } })).card, { pub: BOB, name: 'Bob' }) && same(one(row({ loc: { lat: 1.5, lon: 2.5, acc: 3 } })).loc, { lat: 1.5, lon: 2.5, acc: 3 }));
  check('a malformed card or place drops the row', cleanMessages([row({ card: { pub: 'x', name: 'Bob' } })]).length === 0 && cleanMessages([row({ loc: { lat: 100, lon: 0, acc: 1 } })]).length === 0 && cleanMessages([row({ card: 'x' as never })]).length === 0);
  check('nothing extra rides along in a card', Object.keys(one(row({ card: { pub: BOB, name: 'Bob', evil: 1 } as never })).card!).join() === 'pub,name');
  const media = { ...blob, kind: 'image' as const, mime: 'image/jpeg', have: false };
  check('an album id is kept on a photo, dropped anywhere else or when malformed', one(row({ kind: 'image', media, al: AL })).al === AL && one(row({ al: AL })).al === undefined && one(row({ kind: 'image', media, al: 'nope' })).al === undefined);
  check('a "pinned a message" line of a 1:1 chat is kept', one(row({ sys: { t: 'pin', by: ANN } })).sys?.t === 'pin');
  const c = (over: Partial<Contact>): Contact => ({ pub: ANN, name: 'Ann', alias: '', status: 'accepted', added: 1, lastTs: 0, lastText: '', unread: 0, ...over });
  const back = (over: Partial<Contact>) => cleanContacts([c(over)])[0];
  check('the pinned message of a chat comes back', same(back({ pinMsg: { id: ID, by: ANN }, pinMsgAt: 7 }).pinMsg, { id: ID, by: ANN }) && back({ pinMsg: { id: ID, by: ANN }, pinMsgAt: 7 }).pinMsgAt === 7);
  check('a malformed one does not', back({ pinMsg: { id: 'x', by: ANN }, pinMsgAt: 7 }).pinMsg === undefined && back({ pinMsg: { id: ID, by: ANN } }).pinMsg === undefined && back({ pinMsg: 'x' as never, pinMsgAt: 7 }).pinMsg === undefined);
}

console.log(failures === 0 ? '\nAll share checks passed.' : `\n${failures} failed.`);
process.exit(failures ? 1 : 0);
