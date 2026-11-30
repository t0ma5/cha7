// Demo stand-in for lib/lock.svelte.ts: the real module, except that the
// lock screen opens with any PIN (there is no server half of a key here),
// locking shows the lock screen without a reload, and the settings that
// would store a lock at the server say so.

import { MIN_PIN_DIGITS } from '@cha7/shared';
import type { Identity } from '../../src/lib/identity.ts';
import type { LockRecord, PinResult } from '../../src/lib/lock.svelte.ts';
import { lock } from '../../src/lib/lock.svelte.ts';

export * from '../../src/lib/lock.svelte.ts';

const NOT_HERE = 'Not in the demo: the app lock keeps half of its key on your server. Tap the lock icon at the top to see the lock screen.';

/** Set by the demo page: shows its lock screen. */
export const demoLock: { show: (() => void) | null } = { show: null };

// The demo shows the lock as on, so the lock icon is there to tap.
lock.on = true;
lock.after = 60_000;

export function lockNow(): void {
  demoLock.show?.();
}
export function followOtherTabs(): void {}
export async function readLock(): Promise<LockRecord | null> {
  return null;
}
export async function dropOldLocks(_me: Identity): Promise<void> {}
export function watchAutoLock(): void {}

export async function unlockWithPin(_rec: LockRecord, pin: string): Promise<PinResult> {
  await new Promise((r) => setTimeout(r, 500));
  return pin.length >= MIN_PIN_DIGITS ? { r: 'ok' } : { r: 'wrong', left: 9 };
}
export async function unlockWithBio(_rec: LockRecord): Promise<void> {
  throw new Error(NOT_HERE);
}
export async function finishMigration(): Promise<LockRecord | null> {
  return null;
}
export async function wipeDevice(): Promise<void> {
  location.reload();
}
export async function lockTurnOn(): Promise<void> {
  throw new Error(NOT_HERE);
}
export async function lockChangePin(): Promise<void> {
  throw new Error(NOT_HERE);
}
export async function lockSetPanic(): Promise<void> {
  throw new Error(NOT_HERE);
}
export async function lockRemovePanic(): Promise<void> {
  throw new Error(NOT_HERE);
}
export async function lockSetAfter(ms: number): Promise<void> {
  lock.after = ms;
}
export async function lockRemove(): Promise<void> {
  throw new Error(NOT_HERE);
}
export async function bioCreate(): Promise<never> {
  throw new Error(NOT_HERE);
}
export async function bioConfirm(): Promise<void> {
  throw new Error(NOT_HERE);
}
export async function bioRemove(): Promise<void> {
  throw new Error(NOT_HERE);
}
