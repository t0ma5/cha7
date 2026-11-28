// Automatic encrypted backups to a folder: what is kept, when one is due, how
// the files are named and which old ones go. Pure (no DOM, no database): the
// unit test runs it in Node. The part that touches the folder and the
// database is autobackup-run.ts.
//
// The passphrase is never stored. Its scrypt key is made once, when automatic
// backups are turned on, and kept with its salt (inside the app lock's sealed
// rows when the lock is on). Each file is the normal backup format with that
// salt in its header, so "Restore" opens it with the passphrase.

import type { BackupKey } from './backup.ts';

/** kv row: the settings and the key. Sealed like every other row while the app lock is on. */
export const AUTO_BACKUP_KEY = 'autoBackup';
/** kv row: the folder's handle. A handle can only be stored as it is (never sealed); it holds no secret, only which folder. */
export const AUTO_BACKUP_DIR_KEY = 'autoBackupDir';

export type AutoEvery = 'day' | 'week';
export const AUTO_EVERY_MS: Record<AutoEvery, number> = { day: 24 * 3600_000, week: 7 * 24 * 3600_000 };
/** This many automatic backup files are kept in the folder; older ones are deleted. */
export const AUTO_KEEP = 4;

export interface AutoBackup extends BackupKey {
  v: 1;
  every: AutoEvery;
  /** Chat history goes into the files too. */
  history: boolean;
  /** The folder's name, for the screen (its handle is in its own row). */
  folder: string;
  /** When the last automatic backup was written, and under which name. */
  last?: number;
  lastFile?: string;
  /** Why the last try failed (cleared by the next one that works), and when. */
  error?: string;
  errorAt?: number;
}

/** Is this what the settings row holds? (Anything else is treated as "off".) */
export function isAutoBackup(x: unknown): x is AutoBackup {
  if (typeof x !== 'object' || x === null) return false;
  const o = x as Record<string, unknown>;
  return (
    o.v === 1 && o.key instanceof Uint8Array && o.key.length === 32 && typeof o.salt === 'string' && /^[A-Za-z0-9_-]{22}$/.test(o.salt) &&
    (o.every === 'day' || o.every === 'week') && typeof o.history === 'boolean' && typeof o.folder === 'string'
  );
}

/**
 * Is a backup due? Never made, the time since the last one is up, or the
 * account's keys changed since (`backedUpAt` is then null: the last file no
 * longer brings the account back). A clock that was set back counts as due.
 */
export function autoBackupDue(cfg: Pick<AutoBackup, 'every' | 'last'>, now: number, backedUpAt: number | null): boolean {
  if (!cfg.last || backedUpAt === null) return true;
  return now - cfg.last >= AUTO_EVERY_MS[cfg.every] || cfg.last > now + 3600_000;
}

/** After a failed try, the next one waits this long (a full disk or a missing folder isn't hammered). */
export const AUTO_RETRY_MS = 3600_000;
export function autoBackupMayRetry(cfg: Pick<AutoBackup, 'errorAt'>, now: number): boolean {
  return !cfg.errorAt || now - cfg.errorAt >= AUTO_RETRY_MS || cfg.errorAt > now;
}

const AUTO_NAME_RE = /^cha7-auto-backup-(\d{4})-(\d{2})-(\d{2})\.json$/;

/** File name of the automatic backup of a day (local date): "cha7-auto-backup-2026-11-28.json". One file per day. */
export function autoBackupName(at: number): string {
  const d = new Date(at);
  const two = (n: number) => String(n).padStart(2, '0');
  return `cha7-auto-backup-${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}.json`;
}

/** Is this a file automatic backups made? Only these are ever deleted: nothing else in the folder is touched, a backup saved by hand included. */
export const isAutoBackupName = (name: string): boolean => AUTO_NAME_RE.test(name);

/**
 * Which files of a folder go: automatic backup files beyond the newest
 * `keep` (by the date in their name). Every other name is left alone.
 */
export function autoBackupPrune(names: readonly string[], keep = AUTO_KEEP): string[] {
  const mine = [...new Set(names.filter(isAutoBackupName))].sort().reverse();
  return mine.slice(Math.max(1, keep));
}

/** "today", "yesterday", "5 days ago", for the status line. */
export function agoText(at: number, now: number): string {
  const days = Math.round((new Date(now).setHours(0, 0, 0, 0) - new Date(at).setHours(0, 0, 0, 0)) / 86_400_000);
  return days <= 0 ? 'today' : days === 1 ? 'yesterday' : `${days} days ago`;
}
