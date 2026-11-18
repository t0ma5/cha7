// Unit test for web/src/lib/backup.ts. Run: node scripts/backup-test.ts

import { createBackup, restoreBackup } from '../web/src/lib/backup.ts';
import type { Contact, Message } from '../web/src/lib/db.ts';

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

const file = await (await createBackup(id, pass, { contacts, messages })).text();
const r = await restoreBackup(file, pass);
check('seed restored', Buffer.from(r.identity.seed).equals(Buffer.from(id.seed)));
check('blocked contact restored', r.contacts.length === 1 && r.contacts[0].status === 'blocked');
check('history restored', r.messages.length === 1 && r.messages[0].text === 'hi');
check('wrong passphrase refused', await fails(restoreBackup(file, pass + 'x')));

const f = JSON.parse(file);
check('weakened KDF in header refused (AD)', await fails(restoreBackup(JSON.stringify({ ...f, kdf: { ...f.kdf, N: 2 ** 14 } }), pass)));
check('huge N*r refused before deriving', await fails(restoreBackup(JSON.stringify({ ...f, kdf: { ...f.kdf, N: 2 ** 20, r: 16 } }), pass)));
const noHist = await restoreBackup(await (await createBackup(id, pass, { contacts })).text(), pass);
check('backup without history still has contacts', noHist.contacts.length === 1 && noHist.messages.length === 0);

const open = 'C'.repeat(43);
const withInv = await restoreBackup(
  await (await createBackup(id, pass, { contacts, invites: { [open]: Date.now() + 3_600_000, ['D'.repeat(43)]: Date.now() - 1, bad: Date.now() + 1 } })).text(),
  pass,
);
check('open invites restored, expired and malformed dropped', Object.keys(withInv.invites).join() === open);

console.log(failures === 0 ? '\nAll backup checks passed.' : `\n${failures} failed.`);
process.exit(failures ? 1 : 0);
