// Unit test for web/src/lib/backup.ts. Run: node scripts/backup-test.ts

import { cleanMessages, createBackup, createBackupWithKey, deriveBackupKey, passkeyPayload, restoreBackup } from '../web/src/lib/backup.ts';
import { packHeld, remKey, unpackHeld, type LaterItem, type Reminder } from '../web/src/lib/held.ts';
import { AUTO_KEEP, agoText, autoBackupDue, autoBackupMayRetry, autoBackupName, autoBackupPrune, isAutoBackup, isAutoBackupName } from '../web/src/lib/autobackup.ts';
import type { Contact, Message } from '../web/src/lib/db.ts';
import { ed25519 } from '@noble/curves/ed25519.js';
import { PROTOCOL_VERSION, deviceLabel, epochOf, randomBytes, toB64url } from '../shared/src/index.ts';
import { newChain, open as openEnvelope, rotatingKeys, rotatingPub, seal, signRkey, verifyRkey, type Chain } from '../web/src/lib/e2e.ts';

/** A message sealed (hybrid) to the keys the account has published for today: does the chain `restored` open it? */
function opensNew(seed: Uint8Array, original: Chain, restored: Chain): boolean {
  const me = toB64url(ed25519.getPublicKey(seed));
  const now = Date.now();
  const rec = signRkey(seed, me, original, epochOf(now))!;
  const from = ed25519.utils.randomSecretKey();
  const head = { v: PROTOCOL_VERSION, id: toB64url(randomBytes(16)), from: toB64url(ed25519.getPublicKey(from)), to: me, ts: now, k: rec.e, re: rec.e, rk: rec.x };
  const env = { ...seal(from, head, rec, { t: 'text', text: 'new', name: 'S' }), sig: 's'.repeat(86) };
  return verifyRkey(me, rec) && env.kc.length === 1451 && openEnvelope(seed, me, env, (k) => rotatingKeys(restored, k))?.t === 'text';
}

let failures = 0;
const check = (name: string, ok: boolean) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
  if (!ok) failures++;
};
const fails = async (p: Promise<unknown>) => p.then(() => false, () => true);

const id = {
  v: 1 as const,
  seed: crypto.getRandomValues(new Uint8Array(32)),
  name: 'Tester',
  cert: 'c'.repeat(43),
  admin: false,
  created: 1,
  backedUpAt: null,
};
const pub = 'A'.repeat(43);
const contacts: Contact[] = [
  { pub, name: 'Bea', alias: '', status: 'blocked', added: 1, lastTs: 0, lastText: '', unread: 0 },
];
const messages: Message[] = [{ peer: pub, id: 'B'.repeat(22), out: false, text: 'hi', ts: 5, status: 'seen' }];
const pass = 'orbit lantern quiet maple 42';
/** The account's chain of rotating keys: every backup carries it. */
const chain = newChain(Date.now());

const file = await (await createBackup(id, pass, { chain, contacts, messages })).text();
const r = await restoreBackup(file, pass);
check('seed restored', Buffer.from(r.identity.seed).equals(Buffer.from(id.seed)));
check('chain of rotating keys restored (same keys, also for later days)', r.chain.e === chain.e && rotatingPub(r.chain, chain.e + 40) === rotatingPub(chain, chain.e + 40));
check('the ML-KEM keys follow from the restored chain (the file carries nothing more for them)', rotatingKeys(r.chain, chain.e + 40)!.pub.m === rotatingKeys(chain, chain.e + 40)!.pub.m);
check('a restored device opens new (hybrid) messages', opensNew(r.identity.seed, chain, r.chain) && !opensNew(r.identity.seed, chain, newChain(Date.now())));
{
  const old = JSON.parse(file);
  const msg = await restoreBackup(JSON.stringify({ ...old, v: 1 }), pass).then(() => '', (e: Error) => e.message);
  check('a backup in the old format (no rotating keys) is refused, and says why', msg.includes('older cha7'));
}
check('blocked contact restored', r.contacts.length === 1 && r.contacts[0].status === 'blocked');
check('history restored', r.messages.length === 1 && r.messages[0].text === 'hi');
check('wrong passphrase refused', await fails(restoreBackup(file, pass + 'x')));

const f = JSON.parse(file);
check('weakened KDF in header refused (AD)', await fails(restoreBackup(JSON.stringify({ ...f, kdf: { ...f.kdf, N: 2 ** 14 } }), pass)));
check('huge N*r refused before deriving', await fails(restoreBackup(JSON.stringify({ ...f, kdf: { ...f.kdf, N: 2 ** 20, r: 16 } }), pass)));
const noHist = await restoreBackup(await (await createBackup(id, pass, { chain, contacts })).text(), pass);
check('backup without history still has contacts', noHist.contacts.length === 1 && noHist.messages.length === 0);

const open = 'C'.repeat(43);
const withInv = await restoreBackup(
  await (await createBackup(id, pass, { chain, contacts, invites: { [open]: Date.now() + 3_600_000, ['D'.repeat(43)]: Date.now() - 1, bad: Date.now() + 1 } })).text(),
  pass,
);
check('open invites restored, expired and malformed dropped', Object.keys(withInv.invites).join() === open);

// The names of my devices ride in a backup, like the names I gave contacts.
{
  const dev = 'd'.repeat(22);
  const other = 'e'.repeat(22);
  const devices = {
    [dev]: { auto: 'Chrome on Windows', autoAt: 100, name: 'Work\u0000 laptop', at: 200 },
    [other]: { auto: 'Safari on iPhone', autoAt: 300 },
    short: { name: 'bad id', at: 5 },
    ['f'.repeat(22)]: { name: 'no time' },
  } as never;
  const named: Contact[] = [{ ...contacts[0], alias: 'Bea from work' }];
  const back = await restoreBackup(await (await createBackup(id, pass, { chain, contacts: named, devices })).text(), pass);
  check('a contact\'s name on this device is in the backup', back.contacts[0].alias === 'Bea from work');
  check('device names are in the backup: the typed one and the device\'s own', back.devices[dev]?.name === 'Work laptop' && back.devices[dev].at === 200 && back.devices[dev].auto === 'Chrome on Windows' && back.devices[other]?.auto === 'Safari on iPhone');
  check('...the label comes out the same after a restore', deviceLabel(dev, back.devices) === 'Work laptop' && deviceLabel(other, back.devices) === 'Safari on iPhone');
  check('...checked and cleaned like everything else in the file', Object.keys(back.devices).sort().join() === [dev, other].join());
  check('a backup without device names restores with none', Object.keys(r.devices).length === 0 && Object.keys(noHist.devices).length === 0);
  const auto = await restoreBackup(await createBackupWithKey(id, await deriveBackupKey(pass), { chain, contacts, devices }).text(), pass);
  check('an automatic backup carries them too', auto.devices[dev]?.name === 'Work laptop');
}

// Reminders and scheduled messages that still wait (lib/held.ts): a backup carries them, a restore gets them back.
{
  const chain = newChain(Date.now());
  const now = Date.now();
  const noteId = 'n'.repeat(22);
  const rem: Reminder = { peer: pub, id: noteId, rid: 'r'.repeat(22), at: now + 3 * 86_400_000, set: now - 1000, q: { id: noteId, author: pub, kind: 'text', snippet: 'call the bank' } };
  const gone: Reminder = { peer: pub, id: 'g'.repeat(22), rid: 's'.repeat(22), at: 0, set: now - 500 };
  const item: LaterItem = { peer: pub, id: 'l'.repeat(22), at: now + 86_400_000, set: now - 100, msg: { text: 'happy birthday', ttl: 3600 } };
  const held = packHeld({ [remKey(rem.peer, rem.id)]: rem, [remKey(gone.peer, gone.id)]: gone }, { [item.id]: item, junk: { peer: 'x' } });
  const back = await restoreBackup(await (await createBackup(id, pass, { chain, contacts, held })).text(), pass);
  check('held: a reminder that waits comes back, with its quote and its envelope id', back.held?.rem?.length === 1 && back.held.rem[0].rid === rem.rid && back.held.rem[0].at === rem.at && back.held.rem[0].q?.snippet === 'call the bank');
  check('held: a removed one and junk do not travel', !back.held?.rem?.some((r) => r.id === gone.id) && back.held?.later?.length === 1);
  check('held: a scheduled message comes back with its text and timer', back.held?.later?.[0].msg?.text === 'happy birthday' && back.held.later[0].msg.ttl === 3600 && back.held.later[0].at === item.at);
  const lists = unpackHeld(back.held);
  check('held: the restored device has the same two lists', lists.rem[remKey(pub, noteId)]?.set === rem.set && lists.later[item.id]?.peer === pub);
  const none = await restoreBackup(await (await createBackup(id, pass, { chain, contacts })).text(), pass);
  check('held: a backup without any restores with none', none.held === undefined);
  // An automatic backup carries them; a passkey backup (never message text) only that reminders are set.
  const auto = await restoreBackup(await createBackupWithKey(id, await deriveBackupKey(pass), { chain, contacts, held }).text(), pass);
  check('held: an automatic backup carries them too', auto.held?.rem?.length === 1 && auto.held.later?.length === 1);
  const pk = JSON.parse(passkeyPayload(id, { chain, contacts, held })) as { held?: { rem?: Reminder[]; later?: unknown } };
  check('held: a passkey backup carries no quote and no scheduled text', pk.held?.rem?.length === 1 && pk.held.rem[0].q === undefined && pk.held.later === undefined && !JSON.stringify(pk).includes('happy birthday') && !JSON.stringify(pk).includes('call the bank'));
  // A reminder that arrived is a row of my notes: its mark survives, checked.
  const rmdRow = { peer: pub, id: 'm'.repeat(22), out: false, text: '', ts: 5, status: 'seen', rmd: { peer: pub, id: noteId }, reply: { id: noteId, author: pub, kind: 'text', snippet: 'call the bank' } } as unknown as Message;
  const [kept] = cleanMessages([rmdRow]);
  check('held: a delivered reminder row keeps what it is about', kept?.rmd?.id === noteId && kept.rmd.peer === pub && kept.reply?.snippet === 'call the bank');
  const [bad] = cleanMessages([{ ...rmdRow, rmd: { peer: 'x', id: 7 } } as unknown as Message]);
  const [mine] = cleanMessages([{ ...rmdRow, out: true } as unknown as Message]);
  check('held: a malformed mark, or one on a row I sent, is dropped (the row stays)', bad !== undefined && bad.rmd === undefined && mine !== undefined && mine.rmd === undefined);
}

// Reactions in a backup or device link: only one emoji each (shared/src/emoji.ts), else the field is dropped (the message stays).
{
  const row = (over: object) => ({ peer: pub, id: 'E'.repeat(22), out: false, text: 'hi', ts: 5, status: 'seen', ...over }) as unknown as Message;
  const [ok] = cleanMessages([row({ reactMe: '👍', reactThem: '❤️' })]);
  check('known reactions are kept', ok.reactMe === '👍' && ok.reactThem === '❤️');
  const [any] = cleanMessages([row({ reactMe: '🔥', reactThem: '👨‍👩‍👧' })]);
  check('any one emoji is kept, not only the six', any.reactMe === '🔥' && any.reactThem === '👨‍👩‍👧');
  const [spelled] = cleanMessages([row({ reactMe: String.fromCodePoint(0x2764), reactThem: String.fromCodePoint(0x1f44d, 0xfe0f) })]);
  check('another spelling of an emoji comes back as its one spelling', spelled.reactMe === '❤️' && spelled.reactThem === '👍');
  const [odd] = cleanMessages([row({ reactMe: '🔥🔥', reactThem: '<b>x</b>' })]);
  check('what is not one emoji is dropped, the message stays', !!odd && odd.text === 'hi' && !('reactMe' in odd) && !('reactThem' in odd));
  const [sly] = cleanMessages([row({ reactMe: '👍' + String.fromCodePoint(0x202e), reactThem: 'ok' })]);
  check('an emoji with a hidden character, and a word, are dropped', !!sly && !('reactMe' in sly) && !('reactThem' in sly));
  const [typed] = cleanMessages([row({ reactMe: 7, reactThem: { e: '👍' } })]);
  check('reactions of the wrong type are dropped', !!typed && !('reactMe' in typed) && !('reactThem' in typed));
  const [empty] = cleanMessages([row({ reactMe: '' })]);
  check('an empty reaction is dropped', !!empty && !('reactMe' in empty));
  const [one] = cleanMessages([row({ reactMe: '🙏', reactThem: 'nope' })]);
  check('one good, one bad: only the good one stays', one.reactMe === '🙏' && !('reactThem' in one));
  const [gone] = cleanMessages([row({ deleted: true, text: '', reactThem: '👍' })]);
  check('a deleted message carries no reaction', gone.deleted === true && !('reactThem' in gone));
  // A star and the time of the choice come back, checked; the time alone too (unstarred: an older star must not return).
  const [st] = cleanMessages([row({ starred: true, starAt: 1234 })]);
  const [un] = cleanMessages([row({ starAt: 99 })]);
  const [old] = cleanMessages([row({ starred: true })]);
  check('a star comes back with its time, an unstarred row with the time alone, an old star without', st.starred === true && st.starAt === 1234 && un.starred === undefined && un.starAt === 99 && old.starred === true && !('starAt' in old));
  const [junk] = cleanMessages([row({ starred: 'yes', starAt: 'now' })]);
  const [ahead] = cleanMessages([row({ starred: true, starAt: Date.now() + 86_400_000 })]);
  const [frac] = cleanMessages([row({ starred: 1, starAt: -4.5 })]);
  check('a star that is none and a time that is none are dropped; a time ahead of now is now', !('starred' in junk) && !('starAt' in junk) && !('starred' in frac) && !('starAt' in frac) && ahead.starAt! <= Date.now() && ahead.starAt! > Date.now() - 60_000);
  // A shared file in a backup or device link stays a file to save: no other type, a clean name, nothing to show.
  const fileMeta = { id: 'F'.repeat(22), key: 'k'.repeat(43), nb: 'n'.repeat(22), n: 1, size: 9, have: false };
  const [file] = cleanMessages([row({ kind: 'file', media: { ...fileMeta, kind: 'file', mime: 'text/html', fname: '../x\u202Egpj.html', w: 5, thumb: 'AAAA' } })]);
  check('a file keeps only the save-only type and a clean name', file.media?.kind === 'file' && file.media.mime === 'application/octet-stream' && file.media.fname === 'xgpj.html' && !('w' in file.media) && !('thumb' in file.media) && file.media.id === fileMeta.id);
  const [noName] = cleanMessages([row({ kind: 'file', media: { ...fileMeta, kind: 'file', mime: 'application/octet-stream' } })]);
  check('a file without a name gets "file"', noName.media?.fname === 'file');
  const [pic] = cleanMessages([row({ kind: 'image', media: { ...fileMeta, kind: 'image', mime: 'image/jpeg', w: 5, h: 6 } })]);
  check('a photo is left as it is', pic.media?.mime === 'image/jpeg' && pic.media.w === 5);
  const [none] = cleanMessages([row({})]);
  check('a message without reactions gets no reaction fields', !('reactMe' in none) && !('reactThem' in none));
  const through = await restoreBackup(await (await createBackup(id, pass, { chain, contacts, messages: [row({ reactMe: '👀', reactThem: 'x' })] })).text(), pass);
  check('restore applies the same cleaning', through.messages[0]?.reactMe === '👀' && !('reactThem' in through.messages[0]));

  // Disappearing messages: one with time left comes along with its time, one past it does not.
  const soon = Date.now() + 3_600_000;
  const kept = cleanMessages([row({ id: 'F'.repeat(22), ttl: 3600, exp: soon }), row({ id: 'G'.repeat(22), ttl: 3600, exp: Date.now() - 1 }), row({ id: 'H'.repeat(22), exp: 'soon' })]);
  check('a disappearing message with time left keeps its expiry; one past it (or malformed) is dropped', kept.length === 1 && kept[0].exp === soon && kept[0].ttl === 3600);
  const inFile = await restoreBackup(await (await createBackup(id, pass, { chain, contacts, messages: [row({ exp: Date.now() - 1 }), row({ id: 'F'.repeat(22), exp: soon })] })).text(), pass);
  check('a backup leaves out what is already past its time', inFile.messages.length === 1 && inFile.messages[0].exp === soon);
  // The line "X set disappearing messages to …" is the one line a 1:1 chat has.
  const lines = cleanMessages([
    row({ id: 'I'.repeat(22), text: '', sys: { t: 'timer', by: pub, ttl: 86400, extra: 1 } }),
    row({ id: 'J'.repeat(22), text: '', sys: { t: 'rename', name: 'x' } }),
  ]);
  check('a timer line of a 1:1 chat is kept (cleaned), any other line there is dropped', lines.length === 1 && lines[0].sys?.t === 'timer' && lines[0].sys.ttl === 86400 && !('extra' in lines[0].sys));
  // Files never come along: a row that had its file, or had it removed with "Clean up", says it isn't here.
  const [had] = cleanMessages([row({ kind: 'image', media: { ...fileMeta, kind: 'image', mime: 'image/gif', have: true } })]);
  const [rem] = cleanMessages([row({ kind: 'image', media: { ...fileMeta, kind: 'image', mime: 'image/jpeg', have: false, removed: true } })]);
  check('a stored file is not on the restored device', had.media?.have === false && had.media.error === 'Not on this device' && had.media.mime === 'image/gif');
  check('"removed from this device" is not carried over', rem.media?.have === false && !('removed' in rem.media) && rem.media.error === 'Not on this device');
}

// Chat flags on contacts: pin, archive, the timer and the verified mark come back; junk doesn't.
{
  const flagged = [
    { ...contacts[0], pinned: true, archived: true, ttl: 3600, ttlAt: 5, verified: true },
    { ...contacts[0], pub: 'K'.repeat(43), ttl: 7, ttlAt: 'x', verified: 'yes', archived: 1 },
  ] as unknown as typeof contacts;
  const back = (await restoreBackup(await (await createBackup(id, pass, { chain, contacts: flagged })).text(), pass)).contacts;
  const a = back[0];
  const b = back[1];
  check('pin, archive, timer and verified are restored', a.pinned === true && a.archived === true && a.ttl === 3600 && a.ttlAt === 5 && a.verified === true);
  check('malformed ones are dropped', !!b && !('ttl' in b) && !('ttlAt' in b) && !('verified' in b) && !('archived' in b));
}

// ---------- Automatic backups to a folder ----------
{
  // The key is made once; every later file is sealed with it and opens with the passphrase.
  const bk = await deriveBackupKey(pass);
  const one = await createBackupWithKey(id, bk, { chain, contacts, messages }).text();
  const two = await createBackupWithKey(id, bk, { chain, contacts }).text();
  const r1 = await restoreBackup(one, pass);
  const r2 = await restoreBackup(two, pass);
  check('auto: a file sealed with the kept key restores with the passphrase', Buffer.from(r1.identity.seed).equals(Buffer.from(id.seed)) && r1.messages.length === 1 && r1.contacts.length === 1);
  check('auto: a second file with the same key restores too, with its own nonce', r2.messages.length === 0 && JSON.parse(one).nonce !== JSON.parse(two).nonce && JSON.parse(one).kdf.salt === JSON.parse(two).kdf.salt);
  check('auto: the same format as a backup by hand', Object.keys(JSON.parse(one)).join() === Object.keys(JSON.parse(file)).join() && JSON.parse(one).v === JSON.parse(file).v && JSON.parse(one).kdf.N === JSON.parse(file).kdf.N);
  check('auto: another passphrase does not open it', await fails(restoreBackup(one, pass + 'x')));
  check('auto: the key is 32 bytes, the passphrase is nowhere in what is kept', bk.key.length === 32 && !JSON.stringify({ k: [...bk.key], s: bk.salt }).includes(pass));
  check('auto: a bad key or salt is refused', (() => { try { createBackupWithKey(id, { key: bk.key.slice(1), salt: bk.salt }, { chain, contacts }); return false; } catch { return true; } })() && (() => { try { createBackupWithKey(id, { key: bk.key, salt: 'x' }, { chain, contacts }); return false; } catch { return true; } })());

  const cfg = { v: 1 as const, key: bk.key, salt: bk.salt, every: 'week' as const, history: false, folder: 'Dropbox' };
  check('auto: the settings row is recognised, a damaged one is not', isAutoBackup(cfg) && isAutoBackup({ ...cfg, last: 5, error: 'x', errorAt: 6 }) && !isAutoBackup({ ...cfg, key: 'abc' }) && !isAutoBackup({ ...cfg, every: 'hour' }) && !isAutoBackup({ ...cfg, salt: '' }) && !isAutoBackup(null) && !isAutoBackup({ ...cfg, v: 2 }));

  const DAY = 86_400_000;
  const now = Date.UTC(2026, 10, 28, 12);
  check('due: never made', autoBackupDue({ every: 'week' }, now, null) && autoBackupDue({ every: 'week' }, now, now));
  check('due: weekly after 7 days, not before', !autoBackupDue({ every: 'week', last: now - 6 * DAY }, now, now) && autoBackupDue({ every: 'week', last: now - 7 * DAY }, now, now));
  check('due: daily after a day, not before', !autoBackupDue({ every: 'day', last: now - DAY + 1000 }, now, now) && autoBackupDue({ every: 'day', last: now - DAY }, now, now));
  check("due: at once when the account's keys changed since (backedUpAt cleared)", autoBackupDue({ every: 'week', last: now - 1000 }, now, null));
  check('due: a last backup "in the future" (clock set back) counts as due', autoBackupDue({ every: 'week', last: now + 2 * DAY }, now, now) && !autoBackupDue({ every: 'week', last: now + 60_000 }, now, now));
  check('retry: an hour after a failure, not before', !autoBackupMayRetry({ errorAt: now - 10 * 60_000 }, now) && autoBackupMayRetry({ errorAt: now - 61 * 60_000 }, now) && autoBackupMayRetry({}, now));

  const local = new Date(2026, 10, 8, 9, 5).getTime();
  check('name: cha7-auto-backup-YYYY-MM-DD.json, local date', autoBackupName(local) === 'cha7-auto-backup-2026-11-08.json' && isAutoBackupName(autoBackupName(local)));
  check('name: nothing else is an automatic backup file', ['cha7-backup-Ann-2026-11-08.json', 'cha7-auto-backup-2026-11-08.json.bak', 'cha7-auto-backup-2026-11-8.json', 'x-cha7-auto-backup-2026-11-08.json', 'cha7-auto-backup-2026-11-08 (1).json', 'photo.jpg', ''].every((n) => !isAutoBackupName(n)));
  const names = ['notes.txt', 'cha7-backup-Ann-2026-01-01.json', ...[1, 2, 3, 4, 5, 6].map((d) => `cha7-auto-backup-2026-11-0${d}.json`), 'cha7-auto-backup-2025-12-31.json'];
  check(`prune: the newest ${AUTO_KEEP} stay, older automatic files go, nothing else is named`, autoBackupPrune(names).sort().join() === ['cha7-auto-backup-2025-12-31.json', 'cha7-auto-backup-2026-11-01.json', 'cha7-auto-backup-2026-11-02.json'].join());
  check('prune: nothing to do with few files; never everything', autoBackupPrune(names.slice(0, 5)).length === 0 && autoBackupPrune(names, 0).length === 6);
  check('ago: today, yesterday, n days', agoText(now, now) === 'today' && agoText(now - DAY, now) === 'yesterday' && agoText(now - 5 * DAY, now) === '5 days ago');
}

console.log(failures === 0 ? '\nAll backup checks passed.' : `\n${failures} failed.`);
process.exit(failures ? 1 : 0);
