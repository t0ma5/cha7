// Demo stand-in for lib/passkey.ts: the card in Settings › Backup shows one
// made-up saved passkey, and everything that would make, use or remove a real
// passkey (or talk to the server) says so instead. The browser's passkey
// calls themselves are gone in the demo (demo/lockdown.ts).

import type { Identity } from '../../src/lib/identity.ts';
import type { Restored } from '../../src/lib/backup.ts';
import type { PasskeyState, PkCreated, PkRow } from '../../src/lib/passkey.ts';

export type { PasskeyState, PkCreated, PkRow, PkTo } from '../../src/lib/passkey.ts';
export const PASSKEY_KEY = 'passkeyBackup';

const NOT_HERE = 'Not in the demo: a passkey backup needs a real cha7 account.';
const DAY = 24 * 3600_000;

const state = (): PasskeyState => ({ v: 1, n: 1, hash: '', at: Date.now() - 5 * 3600_000, seen: Date.now() });
const fake = (): PkRow => ({
  id: 'demo-passkey-000000000',
  at: Date.now() - 12 * DAY,
  meta: { label: 'Saved on iPhone', host: location.hostname, cred: '', created: Date.now() - 12 * DAY, box: 'demo' },
});

export async function loadPasskeyState(): Promise<PasskeyState | null> {
  return state();
}
export const passkeyOk = (s: PasskeyState | null): boolean => !!s && s.n > 0 && !s.error;
export async function passkeyStale(): Promise<void> {}
export async function passkeyRestored(): Promise<void> {}
export const passkeySupported = (): boolean => true;
export const onWindows = (): boolean => /Windows/.test(navigator.userAgent);
export const WINDOWS_PICK = 'pick "iPhone, iPad or Android device" and scan the QR code with your phone';
export async function passkeyProblem(): Promise<string> {
  return '';
}
export function pkLine(e: unknown): string {
  return e instanceof Error && e.message ? e.message : NOT_HERE;
}
export async function pkCreate(_name: string, _exclude: Uint8Array[] = []): Promise<PkCreated> {
  throw new Error(NOT_HERE);
}
export async function pkConfirm(_c: PkCreated): Promise<Uint8Array> {
  throw new Error(NOT_HERE);
}
export function pkAbandon(_c: PkCreated): void {}
export async function pkSave(_me: Identity, _c: PkCreated, _prf: Uint8Array): Promise<PasskeyState> {
  throw new Error(NOT_HERE);
}
export async function pkRows(_me: Identity): Promise<{ rows: PkRow[]; state: PasskeyState | null }> {
  return { rows: [fake()], state: state() };
}
export async function pkCheck(_me: Identity, _row: PkRow): Promise<void> {
  throw new Error(NOT_HERE);
}
export async function pkRemove(_me: Identity, _row: PkRow): Promise<void> {
  throw new Error(NOT_HERE);
}
export async function pkRestore(): Promise<Restored> {
  throw new Error(NOT_HERE);
}
export async function runPasskeyRefresh(_me: Identity, _o: { force?: boolean } = {}): Promise<PasskeyState | null> {
  return state();
}
