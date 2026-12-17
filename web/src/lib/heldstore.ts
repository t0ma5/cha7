// My reminders and scheduled messages (lib/held.ts), in and out of this
// device's storage for a backup or a device link.

import { kvGet, kvSet } from './db.ts';
import { HELD_CHECK_KEY, LATER_KEY, REMINDERS_KEY, packHeld, unpackHeld, type HeldPack } from './held.ts';

/** What a backup or a link carries of them: the ones that still wait (none: undefined). */
export async function heldForBackup(): Promise<HeldPack | undefined> {
  return packHeld(await kvGet<unknown>(REMINDERS_KEY), await kvGet<unknown>(LATER_KEY));
}

/**
 * Puts them on a new device. The inbox is then asked once what it really
 * holds (`HELD_CHECK_KEY`): what went, or was taken back since the backup
 * was made, is dropped.
 */
export async function restoreHeld(pack: unknown): Promise<void> {
  const { rem, later } = unpackHeld(pack);
  if (Object.keys(rem).length) await kvSet(REMINDERS_KEY, rem);
  if (Object.keys(later).length) await kvSet(LATER_KEY, later);
  if (Object.keys(rem).length || Object.keys(later).length) await kvSet(HELD_CHECK_KEY, true);
}
