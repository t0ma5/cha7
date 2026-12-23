// Puts a restored account onto this (blank) device: what a backup file and a
// passkey backup both end in. Opening and checking the backup happens before
// (backup.ts `restoreBackup`, passkey.ts `pkRestore`); this only writes.
// `applyLinked` does the same for a device link (link.ts `fetchLink`).

import { DEVICE_NAMES_KEY } from '@cha7/shared';
import { MEMBER_LABELS_KEY, cleanContacts, cleanGroups, cleanMessages, unsentFailed, type Restored } from './backup.ts';
import { MY_INVITES_KEY } from './api.ts';
import { FILES_OWNED_KEY, kvDel, kvSet, markSeen, putContact, putMessage } from './db.ts';
import { saveIdentity, type Identity } from './identity.ts';
import { saveChain } from './keys.ts';
import { forgetLink, type LinkResult } from './link.ts';
import { restoreHeld } from './heldstore.ts';
import { STARS_TOLD_KEY } from './star.ts';

export async function applyRestored(r: Restored): Promise<Identity> {
  // The rows' file ids are another device's: at its first start this one gives each row its own (db.ts `ownFiles`).
  await kvDel(FILES_OWNED_KEY);
  for (const c of r.contacts) await putContact(c);
  for (const g of r.groups) await putContact(g);
  for (const m of r.messages) {
    // A message that was still on its way when the backup was made never left: it shows as failed (retry).
    await putMessage(unsentFailed(m));
    if (!m.out) await markSeen(m.from ?? m.peer, m.id);
  }
  // Invites still open when the backup was made: their "hello" is recognised again.
  if (Object.keys(r.invites).length) await kvSet(MY_INVITES_KEY, r.invites);
  if (Object.keys(r.labels).length) await kvSet(MEMBER_LABELS_KEY, r.labels);
  // The names of my devices (this one is new: it names itself at its first start).
  if (Object.keys(r.devices).length) await kvSet(DEVICE_NAMES_KEY, r.devices);
  // Reminders and scheduled messages that waited when the backup was made (the inbox is asked once what it still holds).
  await restoreHeld(r.held);
  await kvSet('askForgetDevices', true);
  await saveChain(r.chain); // before the account: it is never here without its rotating keys
  const id = await saveIdentity(r.identity);
  // My own "Notes" entry is not a contact the server knows.
  if (r.contacts.some((c) => c.status !== 'request' && c.pub !== id.pub)) await kvSet('contactsEverSet', true);
  void forgetLink().catch(() => {}); // a device-link download left unfinished
  return id;
}

/**
 * Puts a linked account onto this (blank) device: what the start page does
 * with a device link once it is downloaded and opened (link.ts `fetchLink`),
 * and the command line's `cha7 tui link` too. What came in the link is
 * checked and cleaned here, on its way in.
 */
export async function applyLinked(r: LinkResult): Promise<Identity> {
  // The rows' file ids are the other device's: at its first start this one gives each row its own (db.ts `ownFiles`).
  await kvDel(FILES_OWNED_KEY);
  for (const c of cleanContacts(r.contacts)) await putContact(c);
  // Group chats, checked like the contacts; their messages come only with them.
  const groups = cleanGroups(r.groups);
  for (const g of groups) await putContact(g);
  for (const m of cleanMessages(r.messages, groups)) {
    await putMessage(unsentFailed(m));
    // A group message is remembered under its sender, like when it was received.
    await markSeen(m.from ?? m.peer, m.id);
  }
  // The names of my other devices (this one names itself at its first start).
  if (Object.keys(r.devices).length) await kvSet(DEVICE_NAMES_KEY, r.devices);
  // The stars came with the copy, from a device that tells the others its own: this one has none of its own to tell.
  await kvSet(STARS_TOLD_KEY, true);
  // My reminders and scheduled messages (the inbox is asked once what it still holds).
  await restoreHeld(r.held);
  await kvSet('askForgetDevices', true);
  await saveChain(r.chain); // before the account: it is never here without its rotating keys
  const id = await saveIdentity(r.identity);
  // My own "Notes" entry is not a contact the server knows.
  if (r.contacts.some((c) => c.status !== 'request' && c.pub !== id.pub)) await kvSet('contactsEverSet', true);
  return id;
}
