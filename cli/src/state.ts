// The bot's state file: its account key, rotating-key chain, membership
// certificate, owner, groups, seen ids. One JSON file, encrypted at rest:
// scrypt (N=2^17, r=8, p=1, like backups) -> XChaCha20-Poly1305, the header
// as associated data. Written atomically (temp file + rename), mode 0600.
//
// Several cha7 processes may use one profile at once (`cha7 listen` runs an
// agent that calls `cha7 send`): every change is made under a lock file, on a
// fresh read of the file, so nobody writes over somebody else's change.

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { scrypt } from 'node:crypto';
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { fromB64url, fromUtf8, randomBytes, toB64url, utf8, type DeviceNameTold, type Payload } from '@cha7/shared';
import type { Contact } from '../../web/src/lib/db.ts';
import { CliError } from './errors.ts';

export const STATE_FORMAT = 'cha7-cli-state';
export const STATE_VERSION = 1;
export const KDF = { name: 'scrypt', N: 2 ** 17, r: 8, p: 1 } as const;

/** A message from the owner's 1:1 chat with the bot (what `cha7 read` prints and `cha7 listen` judges). */
export interface OwnerMsg {
  id: string;
  /** The sender's clock (signed with the envelope). */
  ts: number;
  /** When the server got it (its stamp for stored messages, else when it arrived here). */
  at: number;
  kind: 'text' | 'file' | 'contact' | 'location';
  /** The text or caption. Empty for a view-once message: its content is never kept. */
  text: string;
  /** A file's name (it is not downloaded). */
  fname?: string;
  once?: true;
  fwd?: true;
  /** Disappearing message: when it goes (ms). */
  exp?: number;
  read: boolean;
  /** `new`: `cha7 listen` has not looked at it yet. */
  order: 'new' | 'done';
}

/** A payload that must reach someone (hello, a group "yes", a job's result): kept until the server took it. */
export interface OutboxItem {
  id: string;
  ts: number;
  to: string;
  payload: Payload;
  push: boolean;
  tries: number;
}

export interface BotState {
  v: 1;
  /** The app's address (its origin), e.g. https://cha7.pages.dev. */
  server: string;
  name: string;
  /** Account seed, 32 bytes base64url. Never printed. */
  seed: string;
  /** Membership certificate; '' until the join went through. */
  cert: string;
  /**
   * The server's public key, as the server proved it at its address (`serverKeyOf`).
   * The join and the request for a certificate are signed for it. Absent in a
   * state file from before 23.12.26: asked for when it is first needed.
   */
  sk?: string;
  device: string;
  created: number;
  /** Whoever invited the bot: the only one whose messages are read, and whose orders count. */
  owner: { pub: string; name: string } | null;
  /** The rotating-key store of web/src/lib/keys.ts: `fs` (the chain), `rk:<pub>` (other people's keys). */
  kv: Record<string, unknown>;
  /** Names of people the bot knows (the owner, members of its groups): key -> name. */
  contacts: Record<string, string>;
  /** Group chats, as the app keeps them (a contact row with `group`), by group id. */
  groups: Record<string, Contact>;
  /** Disappearing-messages timer per chat (the owner's key or a group id). */
  timers: Record<string, { ttl: number; at: number }>;
  /** Envelopes already taken: `<id>.<first 8 of sender>` -> when. */
  seen: Record<string, number>;
  /** Message ids `cha7 listen` already judged (run or refused): never twice. */
  orders: Record<string, number>;
  inbox: OwnerMsg[];
  outbox: OutboxItem[];
  /** From the inbox's last hello: largest file (bytes) and retention (ms). */
  maxFile?: number;
  keep?: number;
  /** The name this device told the account's other devices ("cha7 CLI on Linux"), and which of them: it is told once. */
  toldName?: DeviceNameTold;
}

export function blankState(o: { server: string; name: string; seed: Uint8Array }): BotState {
  return {
    v: 1, server: o.server, name: o.name, seed: toB64url(o.seed), cert: '', device: toB64url(randomBytes(16)), created: Date.now(),
    owner: null, kv: {}, contacts: {}, groups: {}, timers: {}, seen: {}, orders: {}, inbox: [], outbox: [],
  };
}

// ---------- Where the file is ----------

const PROFILE_RE = /^[A-Za-z0-9_.-]{1,64}$/;

/** `CHA7_KEYFILE`, else `<CHA7_HOME or ~/.cha7>/<profile>.json`. */
export function statePath(profile: string | undefined, env: Record<string, string | undefined> = process.env): string {
  if (profile !== undefined && (!PROFILE_RE.test(profile) || profile.startsWith('.'))) throw new CliError('Bad --profile name (letters, digits, - _ . only).', 2);
  if (env.CHA7_KEYFILE && profile === undefined) return path.resolve(env.CHA7_KEYFILE);
  const home = env.CHA7_HOME ? path.resolve(env.CHA7_HOME) : path.join(os.homedir(), '.cha7');
  return path.join(home, `${profile ?? 'default'}.json`);
}

// ---------- Encryption ----------

interface FileShape {
  format: string;
  v: number;
  kdf: { name: string; N: number; r: number; p: number; salt: string };
  nonce: string;
  ct: string;
}

/** Bytes survive JSON as { "$b": base64url } (the chain key of the rotating keys is one). */
const replacer = (_k: string, v: unknown): unknown => (v instanceof Uint8Array ? { $b: toB64url(v) } : v);
const reviver = (_k: string, v: unknown): unknown => {
  if (typeof v === 'object' && v !== null && typeof (v as { $b?: unknown }).$b === 'string' && Object.keys(v).length === 1) {
    return fromB64url((v as { $b: string }).$b) ?? v;
  }
  return v;
};

const headerAD = (k: FileShape['kdf']): Uint8Array => utf8(`${STATE_FORMAT}-v${STATE_VERSION}|${k.name}|${k.N}|${k.r}|${k.p}|${k.salt}`);

export function deriveKey(passphrase: string, salt: Uint8Array, k: { N: number; r: number; p: number } = KDF): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    // scrypt needs about 128 * N * r bytes.
    scrypt(utf8(passphrase.normalize('NFKC')), salt, 32, { N: k.N, r: k.r, p: k.p, maxmem: 256 * 1024 * 1024 }, (err, key) =>
      err ? reject(err) : resolve(new Uint8Array(key)),
    );
  });
}

/** The file's text for `data`, under `key` (derived from the passphrase and `kdf.salt`). A fresh nonce every time. */
export function sealState(data: BotState, key: Uint8Array, kdf: FileShape['kdf']): string {
  const nonce = randomBytes(24);
  const ct = xchacha20poly1305(key, nonce, headerAD(kdf)).encrypt(utf8(JSON.stringify(data, replacer)));
  return JSON.stringify({ format: STATE_FORMAT, v: STATE_VERSION, kdf, nonce: toB64url(nonce), ct: toB64url(ct) } satisfies FileShape) + '\n';
}

function parseFile(text: string): FileShape {
  let f: FileShape;
  try {
    f = JSON.parse(text) as FileShape;
  } catch {
    throw new CliError('The state file is damaged (not JSON).', 1);
  }
  const k = f?.kdf;
  if (f?.format !== STATE_FORMAT || f.v !== STATE_VERSION || k?.name !== 'scrypt') throw new CliError('That is not a cha7 state file.', 1);
  const pow2 = Number.isInteger(k.N) && k.N >= 2 ** 14 && k.N <= 2 ** 20 && (k.N & (k.N - 1)) === 0;
  if (!pow2 || k.r !== 8 || k.p !== 1 || typeof k.salt !== 'string' || typeof f.nonce !== 'string' || typeof f.ct !== 'string') {
    throw new CliError('The state file is damaged.', 1);
  }
  return f;
}

function openWith(f: FileShape, key: Uint8Array): BotState {
  const nonce = fromB64url(f.nonce);
  const ct = fromB64url(f.ct);
  if (!nonce || nonce.length !== 24 || !ct) throw new CliError('The state file is damaged.', 1);
  let plain: Uint8Array;
  try {
    plain = xchacha20poly1305(key, nonce, headerAD(f.kdf)).decrypt(ct);
  } catch {
    throw new CliError('Wrong passphrase (or the state file is damaged).', 2);
  }
  const d = JSON.parse(fromUtf8(plain), reviver) as BotState;
  if (d?.v !== 1 || typeof d.seed !== 'string') throw new CliError('The state file is damaged.', 1);
  // Fields added later than a file was made.
  d.kv ??= {};
  d.contacts ??= {};
  d.groups ??= {};
  d.timers ??= {};
  d.seen ??= {};
  d.orders ??= {};
  d.inbox ??= [];
  d.outbox ??= [];
  return d;
}

/** Decrypts a state file's text. Throws CliError (wrong passphrase: code 2). */
export async function openState(text: string, passphrase: string): Promise<{ data: BotState; key: Uint8Array; kdf: FileShape['kdf'] }> {
  const f = parseFile(text);
  const salt = fromB64url(f.kdf.salt);
  if (!salt || salt.length < 16) throw new CliError('The state file is damaged.', 1);
  const key = await deriveKey(passphrase, salt, f.kdf);
  return { data: openWith(f, key), key, kdf: f.kdf };
}

// ---------- The file, shared between processes ----------

const LOCK_WAIT_MS = 15_000;
const LOCK_STALE_MS = 30_000;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export class Store {
  data: BotState;
  private file: string;
  private key: Uint8Array;
  private kdf: FileShape['kdf'];
  /** The nonce of the file as last read or written here: a different one means another process wrote. */
  private nonce = '';

  private constructor(file: string, data: BotState, key: Uint8Array, kdf: FileShape['kdf']) {
    this.file = file;
    this.data = data;
    this.key = key;
    this.kdf = kdf;
  }

  get path(): string {
    return this.file;
  }

  static exists(file: string): boolean {
    return fs.existsSync(file);
  }

  /** A new state file. Refuses to write over one that is there. */
  static async create(file: string, passphrase: string, data: BotState): Promise<Store> {
    if (fs.existsSync(file)) throw new CliError(`${file} exists already.`, 2);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const salt = randomBytes(16);
    const kdf = { ...KDF, salt: toB64url(salt) };
    const s = new Store(file, data, await deriveKey(passphrase, salt), kdf);
    s.locked(() => s.write());
    return s;
  }

  static async open(file: string, passphrase: string): Promise<Store> {
    let text: string;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      throw new CliError('Not set up. Run: cha7 join <invite link>', 2);
    }
    const o = await openState(text, passphrase);
    const s = new Store(file, o.data, o.key, o.kdf);
    s.nonce = parseFile(text).nonce;
    return s;
  }

  /** Reads the file again if another process wrote it. true: `data` is a new object. */
  reload(): boolean {
    let text: string;
    try {
      text = fs.readFileSync(this.file, 'utf8');
    } catch {
      return false; // mid-rename on Windows, or gone: keep what is in memory
    }
    const f = parseFile(text);
    if (f.nonce === this.nonce) return false;
    if (f.kdf.salt !== this.kdf.salt) throw new CliError('The state file was replaced by another one. Start again.', 1);
    this.data = openWith(f, this.key);
    this.nonce = f.nonce;
    return true;
  }

  /** One change, made on the newest state and written before anyone else can change it. */
  update<T>(change: (d: BotState) => T): T {
    return this.locked(() => {
      this.reload();
      const out = change(this.data);
      this.write();
      return out;
    });
  }

  /** When the file last changed (0: not there). */
  mtime(): number {
    try {
      return fs.statSync(this.file).mtimeMs;
    } catch {
      return 0;
    }
  }

  private write(): void {
    const text = sealState(this.data, this.key, this.kdf);
    const tmp = `${this.file}.${process.pid}.tmp`;
    const fd = fs.openSync(tmp, 'w', 0o600);
    try {
      fs.writeSync(fd, text);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    // Windows refuses the rename while another process reads the file: try again shortly.
    for (let i = 0; ; i++) {
      try {
        fs.renameSync(tmp, this.file);
        break;
      } catch (e) {
        if (i >= 40) {
          fs.rmSync(tmp, { force: true });
          throw new CliError(`Could not write the state file (${(e as NodeJS.ErrnoException).code ?? 'error'}).`, 1);
        }
        sleepSync(25);
      }
    }
    try {
      fs.chmodSync(this.file, 0o600);
    } catch {
      // not supported here
    }
    this.nonce = (JSON.parse(text) as FileShape).nonce;
  }

  private locked<T>(run: () => T): T {
    const lock = `${this.file}.lock`;
    const began = Date.now();
    for (;;) {
      try {
        fs.closeSync(fs.openSync(lock, 'wx', 0o600));
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST' && (e as NodeJS.ErrnoException).code !== 'EPERM') {
          throw new CliError(`Could not lock the state file (${(e as NodeJS.ErrnoException).code ?? 'error'}).`, 1);
        }
        try {
          // A process that died while holding it.
          if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) fs.rmSync(lock, { force: true });
        } catch {
          // gone meanwhile
        }
        if (Date.now() - began > LOCK_WAIT_MS) throw new CliError('The state file is locked by another cha7 process.', 1);
        sleepSync(20);
      }
    }
    try {
      return run();
    } finally {
      fs.rmSync(lock, { force: true });
    }
  }
}
