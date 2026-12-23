// A terminal client's profile on disk: one folder beside the bot's state
// files, `<CHA7_HOME or ~/.cha7>/tui-<profile>/`, mode 0700:
//
//   account.json   the profile's database key and its server, encrypted with
//                  the passphrase (scrypt N=2^17, r=8, p=1 -> XChaCha20-
//                  Poly1305, the header as associated data: the format of
//                  the bot's state file, state.ts). Written once, when the
//                  device is linked: as account.linking.json until the
//                  account is stored whole, so a link that was cut short
//                  never leaves a profile that starts.
//   db.sqlite      everything the app stores (the account key, the key
//                  chain, contacts, messages, files), sealed under the
//                  database key (idb.ts). While the client runs: also
//                  db.sqlite-wal.
//
// The passphrase can be remembered in the system's keyring (vault.ts), under
// this profile's account.json path: never the same entry as a bot's, whose
// file is `<profile>.json` in the folder above.
//
// One program per profile at a time: see `lockProfile`.

import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { fromB64url, fromUtf8, randomBytes, toB64url, utf8 } from '@cha7/shared';
import { CliError } from '../errors.ts';
import { KDF, deriveKey, statePath } from '../state.ts';

export const ACCOUNT_FORMAT = 'cha7-tui-account';
export const ACCOUNT_VERSION = 1;

export interface ProfilePaths {
  /** The profile's name ("default" when none was given). */
  name: string;
  /** `<home>/tui-<name>` */
  dir: string;
  account: string;
  db: string;
}

/** Where a profile lives. The name is checked like the bot's (`--profile`). */
export function profilePaths(profile: string | undefined, env: Record<string, string | undefined> = process.env): ProfilePaths {
  const name = profile ?? 'default';
  // The bot's own rule for names and for the folder (CHA7_KEYFILE names one bot's file, never a folder: not used here).
  const home = path.dirname(statePath(name, { ...env, CHA7_KEYFILE: undefined }));
  return pathsIn(path.join(home, `tui-${name}`), name);
}

export const pathsIn = (dir: string, name: string): ProfilePaths => ({ name, dir, account: path.join(dir, 'account.json'), db: path.join(dir, 'db.sqlite') });

/** What the passphrase protects. */
export interface Account {
  /** The database key, 32 bytes. */
  dk: Uint8Array;
  /** The server's origin. */
  server: string;
  created: number;
}

interface AccountFile {
  format: string;
  v: number;
  kdf: { name: string; N: number; r: number; p: number; salt: string };
  nonce: string;
  ct: string;
}

const headerAD = (k: AccountFile['kdf']): Uint8Array => utf8(`${ACCOUNT_FORMAT}-v${ACCOUNT_VERSION}|${k.name}|${k.N}|${k.r}|${k.p}|${k.salt}`);

/** Writes a file so that it is either the old one or the new one, never half of one. Mode 0600. */
function writeWhole(file: string, text: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // not supported here
  }
}

/** Makes account.json in `dir` (which exists): a fresh database key, wrapped by the passphrase. */
export async function createAccount(file: string, passphrase: string, server: string): Promise<Account> {
  if (fs.existsSync(file)) throw new CliError(`${file} exists already.`, 2);
  const account: Account = { dk: randomBytes(32), server, created: Date.now() };
  await writeAccount(file, passphrase, account);
  return account;
}

/** Writes `account` to `file`, wrapped by the passphrase (a fresh salt and nonce every time). */
export async function writeAccount(file: string, passphrase: string, account: Account): Promise<void> {
  const { server } = account;
  const salt = randomBytes(16);
  const kdf = { ...KDF, salt: toB64url(salt) };
  const nonce = randomBytes(24);
  const plain = utf8(JSON.stringify({ dk: toB64url(account.dk), server, created: account.created }));
  const ct = xchacha20poly1305(await deriveKey(passphrase, salt), nonce, headerAD(kdf)).encrypt(plain);
  writeWhole(file, JSON.stringify({ format: ACCOUNT_FORMAT, v: ACCOUNT_VERSION, kdf, nonce: toB64url(nonce), ct: toB64url(ct) } satisfies AccountFile) + '\n');
}

/** Opens account.json. Wrong passphrase: CliError code 2, and nothing is changed. */
export async function openAccount(file: string, passphrase: string): Promise<Account> {
  let f: AccountFile;
  try {
    f = JSON.parse(fs.readFileSync(file, 'utf8')) as AccountFile;
  } catch {
    throw new CliError('The profile is damaged (its account file cannot be read).', 1);
  }
  const k = f?.kdf;
  if (f?.format !== ACCOUNT_FORMAT || typeof f.v !== 'number') throw new CliError('That is not a cha7 tui profile.', 1);
  if (f.v > ACCOUNT_VERSION) throw new CliError('This profile was made by a newer cha7. Update cha7, then try again.', 1);
  const pow2 = k?.name === 'scrypt' && Number.isInteger(k.N) && k.N >= 2 ** 14 && k.N <= 2 ** 20 && (k.N & (k.N - 1)) === 0;
  const salt = typeof k?.salt === 'string' ? fromB64url(k.salt) : null;
  const nonce = typeof f.nonce === 'string' ? fromB64url(f.nonce) : null;
  const ct = typeof f.ct === 'string' ? fromB64url(f.ct) : null;
  if (!pow2 || k.r !== 8 || k.p !== 1 || !salt || salt.length < 16 || !nonce || nonce.length !== 24 || !ct) throw new CliError('The profile is damaged (its account file).', 1);
  let plain: Uint8Array;
  try {
    plain = xchacha20poly1305(await deriveKey(passphrase, salt, k), nonce, headerAD(k)).decrypt(ct);
  } catch {
    throw new CliError('Wrong passphrase (or the profile is damaged).', 2);
  }
  const d = JSON.parse(fromUtf8(plain)) as { dk?: unknown; server?: unknown; created?: unknown };
  const dk = typeof d.dk === 'string' ? fromB64url(d.dk) : null;
  if (!dk || dk.length !== 32 || typeof d.server !== 'string') throw new CliError('The profile is damaged (its account file).', 1);
  return { dk, server: d.server, created: typeof d.created === 'number' ? d.created : 0 };
}

// ---------- One program per profile ----------

/**
 * The lock is a listening local socket whose name comes from the profile's
 * folder: a Windows named pipe, elsewhere a Unix socket. The system takes
 * it away the moment the process ends, however it ends, so there is no
 * process id to check and none to mistake for another program's.
 *   - Taken, and something answers there: another cha7 tui has the profile.
 *   - (Unix) the socket's file is there but nothing answers: it is left over
 *     from a process that was killed. It is removed and the lock taken.
 */
function lockAddress(dir: string): string {
  const full = path.resolve(dir);
  const id = createHash('sha256').update(process.platform === 'win32' ? full.toLowerCase() : full).digest('hex').slice(0, 32);
  if (process.platform === 'win32') return `\\\\.\\pipe\\cha7-tui-${id}`;
  // Beside the folder; a Unix socket's path is short (about 100 bytes), so a deep folder gets one in the temp folder instead.
  const beside = `${full}.lock`;
  return Buffer.byteLength(beside) <= 96 ? beside : path.join(os.tmpdir(), `cha7-tui-${id}.lock`);
}

function listen(address: string): Promise<net.Server | NodeJS.ErrnoException> {
  return new Promise((resolve) => {
    const server = net.createServer((c) => c.destroy());
    server.once('error', (e: NodeJS.ErrnoException) => resolve(e));
    server.listen(address, () => {
      server.removeAllListeners('error');
      server.on('error', () => {});
      // Holding the lock must not keep the process from ending.
      server.unref();
      resolve(server);
    });
  });
}

/** Does anything answer at the address? */
function answers(address: string): Promise<boolean> {
  return new Promise((resolve) => {
    const c = net.connect(address);
    const done = (yes: boolean) => {
      c.destroy();
      resolve(yes);
    };
    c.once('connect', () => done(true));
    c.once('error', () => done(false));
    c.setTimeout(3000, () => done(true)); // something holds it and is busy: not ours to take
  });
}

export interface ProfileLock {
  release(): void;
}

/** Takes the profile for this process. Throws CliError (code 1) while another cha7 tui has it. */
export async function lockProfile(dir: string): Promise<ProfileLock> {
  const address = lockAddress(dir);
  fs.mkdirSync(path.dirname(path.resolve(dir)), { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 3; attempt++) {
    const got = await listen(address);
    if (got instanceof net.Server) {
      let released = false;
      return {
        release() {
          if (released) return;
          released = true;
          got.close();
          // (Node removes a Unix socket's file when the server closes.)
        },
      };
    }
    if (got.code !== 'EADDRINUSE') throw new CliError(`Could not lock the profile (${got.code ?? 'error'}).`, 1);
    if (await answers(address)) break;
    // Nothing answers: a killed process left the socket's file behind.
    if (process.platform !== 'win32') fs.rmSync(address, { force: true });
  }
  throw new CliError('This profile is in use by another cha7 tui. Close it first.', 1);
}

// ---------- Folders ----------

/** Makes a folder only this user can enter. Throws CliError if it can't be written to. */
export function makeDir(dir: string): void {
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const probe = path.join(dir, `.write-test-${process.pid}`);
    fs.writeFileSync(probe, '', { mode: 0o600 });
    fs.rmSync(probe);
  } catch (e) {
    throw new CliError(`Cannot write to ${dir} (${(e as NodeJS.ErrnoException).code ?? 'error'}).`, 2);
  }
}

/** Removes a profile's folder and everything in it. Windows may still hold a file for a moment: tried a few times. */
export function removeDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
