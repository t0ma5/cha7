// Unit test for web/src/lib/backup.ts. Run: node scripts/backup-test.ts

import { cleanMessages, createBackup, restoreBackup } from '../web/src/lib/backup.ts';
import type { Contact, Message } from '../web/src/lib/db.ts';
import { newChain, rotatingPub } from '../web/src/lib/e2e.ts';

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

// Reactions in a backup or device link: only the six, else the field is dropped (the message stays).
{
  const row = (over: object) => ({ peer: pub, id: 'E'.repeat(22), out: false, text: 'hi', ts: 5, status: 'seen', ...over }) as unknown as Message;
  const [ok] = cleanMessages([row({ reactMe: '👍', reactThem: '❤️' })]);
  check('known reactions are kept', ok.reactMe === '👍' && ok.reactThem === '❤️');
  const [odd] = cleanMessages([row({ reactMe: '🔥', reactThem: '<b>x</b>' })]);
  check('unknown reactions are dropped, the message stays', !!odd && odd.text === 'hi' && !('reactMe' in odd) && !('reactThem' in odd));
  const [typed] = cleanMessages([row({ reactMe: 7, reactThem: { e: '👍' } })]);
  check('reactions of the wrong type are dropped', !!typed && !('reactMe' in typed) && !('reactThem' in typed));
  const [empty] = cleanMessages([row({ reactMe: '' })]);
  check('an empty reaction is dropped', !!empty && !('reactMe' in empty));
  const [one] = cleanMessages([row({ reactMe: '🙏', reactThem: 'nope' })]);
  check('one good, one bad: only the good one stays', one.reactMe === '🙏' && !('reactThem' in one));
  const [gone] = cleanMessages([row({ deleted: true, text: '', reactThem: '👍' })]);
  check('a deleted message carries no reaction', gone.deleted === true && !('reactThem' in gone));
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
}

console.log(failures === 0 ? '\nAll backup checks passed.' : `\n${failures} failed.`);
process.exit(failures ? 1 : 0);
