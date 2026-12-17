// Automatic encrypted backups to a folder: the part that touches the folder
// (File System Access API: Chrome and Edge) and the database. What is kept
// and when a backup is due is in autobackup.ts.

import { DEVICE_NAMES_KEY, cleanDeviceNames } from '@cha7/shared';
import { MEMBER_LABELS_KEY, createBackupWithKey, deriveBackupKey } from './backup.ts';
import { AUTO_BACKUP_DIR_KEY, AUTO_BACKUP_KEY, autoBackupDue, autoBackupMayRetry, autoBackupName, autoBackupPrune, isAutoBackup, type AutoBackup, type AutoEvery } from './autobackup.ts';
import { kvDel, kvGet, kvSet, kvUpdate, listAllMessages, listContacts } from './db.ts';
import { MY_INVITES_KEY, type MyInvites } from './api.ts';
import type { StoredIdentity } from './identity.ts';
import { loadChain } from './keys.ts';
import { heldForBackup } from './heldstore.ts';
import { holdAutoLock } from './lock.svelte.ts';
import { holdReload } from './update.svelte.ts';

type Perm = 'granted' | 'denied' | 'prompt';
/** The parts of a folder handle that are used (TypeScript's DOM types don't have all of them yet). */
interface DirHandle {
  readonly name: string;
  queryPermission(o: { mode: 'readwrite' }): Promise<Perm>;
  requestPermission(o: { mode: 'readwrite' }): Promise<Perm>;
  getFileHandle(name: string, o?: { create?: boolean }): Promise<{ createWritable(): Promise<{ write(data: Blob): Promise<void>; close(): Promise<void>; abort(): Promise<void> }> }>;
  removeEntry(name: string): Promise<void>;
  entries(): AsyncIterable<[string, { kind: 'file' | 'directory' }]>;
}
type Picker = (o: { id: string; mode: 'readwrite'; startIn: string }) => Promise<DirHandle>;

const picker = (): Picker | undefined => (globalThis as { showDirectoryPicker?: Picker }).showDirectoryPicker;

/** Can this browser write to a folder the person picked? (Chrome and Edge; not Safari or Firefox.) */
export const autoBackupSupported = (): boolean => typeof picker() === 'function';

const isDir = (x: unknown): x is DirHandle =>
  typeof x === 'object' && x !== null && typeof (x as DirHandle).getFileHandle === 'function' && typeof (x as DirHandle).queryPermission === 'function';

export async function loadAutoBackup(): Promise<AutoBackup | null> {
  const cfg = await kvGet<unknown>(AUTO_BACKUP_KEY);
  return isAutoBackup(cfg) ? cfg : null;
}

async function loadDir(): Promise<DirHandle | null> {
  const h = await kvGet<unknown>(AUTO_BACKUP_DIR_KEY);
  return isDir(h) ? h : null;
}

/** May the folder be written to right now? `prompt`: the browser wants a tap first (see allowAutoBackup). */
export async function autoBackupPermission(): Promise<Perm | 'gone'> {
  const dir = await loadDir();
  if (!dir) return 'gone';
  try {
    return await dir.queryPermission({ mode: 'readwrite' });
  } catch {
    return 'gone';
  }
}

/** Asks the browser to allow the folder again. Must be called from a tap. */
export async function allowAutoBackup(): Promise<boolean> {
  const dir = await loadDir();
  if (!dir) return false;
  holdAutoLock();
  try {
    return (await dir.requestPermission({ mode: 'readwrite' })) === 'granted';
  } catch {
    return false;
  }
}

/**
 * Step 1 of turning it on, from a tap: the person picks the folder. Kept
 * apart from the slow key step so the browser still counts the tap.
 * null: the picker was closed.
 */
export async function pickAutoBackupFolder(): Promise<unknown | null> {
  const pick = picker();
  if (!pick) throw new Error("This browser can't write to a folder.");
  holdAutoLock();
  try {
    const dir = await pick({ id: 'cha7-backups', mode: 'readwrite', startIn: 'documents' });
    if ((await dir.queryPermission({ mode: 'readwrite' })) !== 'granted' && (await dir.requestPermission({ mode: 'readwrite' })) !== 'granted')
      throw new Error("cha7 wasn't allowed to write to that folder.");
    return dir;
  } catch (e) {
    if (e instanceof DOMException && e.name === 'AbortError') return null;
    if (e instanceof DOMException && e.name === 'SecurityError') throw new Error("The browser doesn't let a site write to that folder. Pick another one (a folder of your own, not a system folder).");
    throw e;
  }
}

/** Step 2: the key is made from the passphrase (a few seconds), and both are stored. The passphrase itself is not. */
export async function turnOnAutoBackup(folder: unknown, passphrase: string, every: AutoEvery, history: boolean): Promise<AutoBackup> {
  if (!isDir(folder)) throw new Error('No folder was picked.');
  const bk = await deriveBackupKey(passphrase);
  const cfg: AutoBackup = { v: 1, key: bk.key, salt: bk.salt, every, history, folder: folder.name };
  await kvSet(AUTO_BACKUP_DIR_KEY, folder);
  await kvSet(AUTO_BACKUP_KEY, cfg);
  return cfg;
}

/** "Stop automatic backups": the folder and the key are forgotten. Files already written stay where they are. */
export async function turnOffAutoBackup(): Promise<void> {
  await kvDel(AUTO_BACKUP_KEY);
  await kvDel(AUTO_BACKUP_DIR_KEY);
}

export async function setAutoBackupOptions(o: { every?: AutoEvery; history?: boolean }): Promise<AutoBackup | null> {
  const next = await kvUpdate<unknown>(AUTO_BACKUP_KEY, (v) => (isAutoBackup(v) ? { ...v, ...(o.every ? { every: o.every } : {}), ...(o.history !== undefined ? { history: o.history } : {}) } : v));
  return isAutoBackup(next) ? next : null;
}

export type AutoResult =
  | { st: 'off' | 'not-due' | 'busy' }
  /** The browser wants a tap before it lets cha7 write to the folder again. */
  | { st: 'ask'; cfg: AutoBackup }
  | { st: 'done'; cfg: AutoBackup; at: number }
  | { st: 'error'; cfg: AutoBackup; error: string };

function failText(e: unknown): string {
  const n = e instanceof DOMException ? e.name : '';
  if (n === 'NotFoundError') return 'The folder is gone (moved, renamed or deleted). Stop automatic backups and choose it again.';
  if (n === 'NotAllowedError' || n === 'SecurityError') return "cha7 isn't allowed to write to the folder.";
  if (n === 'QuotaExceededError') return 'No space left in the folder.';
  if (n === 'NoModificationAllowedError' || n === 'InvalidModificationError') return 'The folder or a file in it is locked by another program.';
  return e instanceof Error && e.message ? e.message : 'The backup could not be written.';
}

let running = false;

/**
 * Writes a backup into the folder if one is due (`force`: now, whatever the
 * schedule says), then deletes automatic backup files beyond the newest few.
 * Never throws. One at a time: in this tab by a flag, across tabs by a Web Lock.
 */
export async function runAutoBackup(o: { force?: boolean } = {}): Promise<AutoResult> {
  if (running) return { st: 'busy' };
  running = true;
  // No automatic update reload while a backup file is being written.
  const done = holdReload('auto backup');
  try {
    const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
    if (!locks) return await runOnce(!!o.force);
    return await locks.request('cha7-auto-backup', { ifAvailable: true }, (held) => (held ? runOnce(!!o.force) : ({ st: 'busy' } as AutoResult)));
  } catch {
    return { st: 'busy' };
  } finally {
    running = false;
    done();
  }
}

async function runOnce(force: boolean): Promise<AutoResult> {
  const cfg = await loadAutoBackup();
  if (!cfg) return { st: 'off' };
  // The account as it is stored now (its `backedUpAt` is cleared when the account's keys change).
  const me = await kvGet<StoredIdentity>('identity');
  if (!me || !(me.seed instanceof Uint8Array)) return { st: 'off' };
  const now = Date.now();
  if (!force && (!autoBackupDue(cfg, now, me.backedUpAt) || !autoBackupMayRetry(cfg, now))) return { st: 'not-due' };
  const fail = async (error: string): Promise<AutoResult> => {
    const next = await kvUpdate<unknown>(AUTO_BACKUP_KEY, (v) => (isAutoBackup(v) ? { ...v, error, errorAt: now } : v)).catch(() => cfg);
    return { st: 'error', cfg: isAutoBackup(next) ? next : cfg, error };
  };
  const dir = await loadDir();
  if (!dir) return fail('The folder is no longer known to this browser. Stop automatic backups and choose it again.');
  try {
    if ((await dir.queryPermission({ mode: 'readwrite' })) !== 'granted') return { st: 'ask', cfg };
    const chain = await loadChain();
    // A linked device still waiting for the account's keys: the schedule just waits with it.
    if (!chain) return force ? await fail('This device has no keys yet. Open cha7 on your other device once.') : { st: 'not-due' };
    const blob = createBackupWithKey(me, cfg, {
      chain,
      contacts: await listContacts(),
      messages: cfg.history ? await listAllMessages() : undefined,
      invites: (await kvGet<MyInvites>(MY_INVITES_KEY)) ?? undefined,
      labels: (await kvGet<Record<string, string>>(MEMBER_LABELS_KEY)) ?? undefined,
      devices: cleanDeviceNames(await kvGet<unknown>(DEVICE_NAMES_KEY)),
      held: await heldForBackup(),
    });
    const name = autoBackupName(now);
    // Written to a temporary file by the browser and swapped in on close: a crash half-way leaves the old file.
    const w = await (await dir.getFileHandle(name, { create: true })).createWritable();
    try {
      await w.write(blob);
      await w.close();
    } catch (e) {
      await w.abort().catch(() => {});
      throw e;
    }
    // Old automatic backups go; only files this feature named, never anything else in the folder.
    try {
      const names: string[] = [];
      for await (const [n, h] of dir.entries()) if (h.kind === 'file') names.push(n);
      for (const n of autoBackupPrune(names)) if (n !== name) await dir.removeEntry(n).catch(() => {});
    } catch {
      // The new file is written: a folder that can't be listed only means old files stay.
    }
    const next = await kvUpdate<unknown>(AUTO_BACKUP_KEY, (v) => {
      if (!isAutoBackup(v)) return v;
      const { error: _e, errorAt: _a, ...rest } = v;
      return { ...rest, last: now, lastFile: name };
    });
    // The reminder ("No backup yet") counts this one too.
    await kvUpdate<StoredIdentity | undefined>('identity', (s) => (s ? { ...s, backedUpAt: now } : s));
    return { st: 'done', cfg: isAutoBackup(next) ? next : cfg, at: now };
  } catch (e) {
    return await fail(failText(e));
  }
}
