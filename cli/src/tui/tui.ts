// `cha7 tui`: the app as a linked device in a terminal. This file is the
// entry of dist/cha7-tui.mjs, which `cha7` loads for this command only (the
// bot's commands never load it).
//
//   cha7 tui link ["<link>"]   make this computer a device of an account
//   cha7 tui status [--wait t] connect, say how things are, leave
//   cha7 tui unlink            delete this device's copy of the account
//   cha7 tui                   the chat screen (screen.ts)
//
// The account's data is the app's own (the same code as in the browser), in
// the profile's folder: see profile.ts and idb.ts.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { parseFragment } from '@cha7/shared';
import { CliError, debug, warn } from '../errors.ts';
import { askLine, passphrase } from '../prompt.ts';
import { vaultDelete, vaultKind, vaultName, vaultSet } from '../vault.ts';
import { InUseError, NewerStoreError, SqliteIdb, WrongKeyError } from './idb.ts';
import { createAccount, lockProfile, makeDir, openAccount, profilePaths, removeDir, type Account, type ProfileLock, type ProfilePaths } from './profile.ts';
import { ChatScreen } from './screen.ts';
import { clearOpened, downloadsDir, realStarter } from './files.ts';
import { dropSockets, dropTimers, installShims, looking } from './shims.ts';
import { tuiDeviceName } from './stubs/devicename.ts';

type Core = typeof import('./core.svelte.ts');
type Chats = InstanceType<Core['Chats']>;
type Status = import('./core.svelte.ts').Status;

export interface TuiArgs {
  /** What follows `tui` on the command line. */
  rest: string[];
  profile?: string;
  json: boolean;
  /** `--wait`: how long `status` stays connected before it answers, in ms. */
  waitMs: number;
}

/** Node's own timer, kept from before the session's timers are tracked (shims.ts). */
const realTimeout = globalThis.setTimeout;

let json = false;
const out = (line: string) => process.stdout.write(line + '\n');
const result = (obj: Record<string, unknown>, text: string) => out(json ? JSON.stringify(obj) : text);

const USAGE = 'Usage: cha7 tui link ["<link>"] | cha7 tui status [--wait <time>] | cha7 tui unlink | cha7 tui (the chat screen)';
const PASS_WORDS = {
  fresh: 'New passphrase for this device (it protects the account on this computer): ',
  none: 'No passphrase: set CHA7_PASSPHRASE (there is no terminal to ask on).',
};
/** How long a command waits for the connection before it says "offline". */
const CONNECT_MS = 20_000;

// ---------- Asking ----------

/**
 * Visible answers, one line each. At a terminal each is asked for; without
 * one, the lines piped in are taken in order (read once, to the end).
 */
class Lines {
  private piped: string[] | null = null;
  async ask(question: string): Promise<string> {
    if (process.stdin.isTTY) return askLine(question);
    if (!this.piped) {
      debug('tui: waiting for a line');
      const parts: Buffer[] = [];
      let size = 0;
      for await (const c of process.stdin) {
        size += (c as Buffer).length;
        if (size > 64 * 1024) throw new CliError('Too much on standard input.', 2);
        parts.push(c as Buffer);
      }
      this.piped = Buffer.concat(parts).toString('utf8').split(/\r?\n/);
    }
    return (this.piped.shift() ?? '').trim();
  }
  /** Is there another answer to be had (a person at the terminal, or a line still piped in)? */
  more(): boolean {
    return !!process.stdin.isTTY || (this.piped?.some((l) => l.trim()) ?? false);
  }
}

/** The app's address: https, or http only on this computer (the rule of `cha7 join`). */
function serverOrigin(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new CliError(`Bad server address: ${raw}`, 2);
  }
  const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) throw new CliError('The link must be https:// (http:// only for localhost).', 2);
  return u.origin;
}

// ---------- A running profile ----------

/** A profile that is open in this process. */
export interface Session {
  paths: ProfilePaths;
  lock: ProfileLock;
  store: SqliteIdb;
  core: Core;
  chats: Chats | null;
  /** The account's own key (once the controller is started). */
  me: string;
  /** The connection's state, as the app's controller last reported it. */
  status: Status;
  /** Resolves when the app wiped this device and left (a signed "forgotten"). */
  left: Promise<void>;
  /** Called with every change of `status`. */
  onStatus: ((s: Status) => void) | null;
  unwatch: (() => void) | null;
  ended: boolean;
}

/** The session that is open, for Ctrl+C. */
let current: Session | null = null;
/** Ctrl+C or a stop from outside came: the command that was running does nothing more, and its result does not count. */
let stopping = false;
/** While the chat screen is on: gives the terminal back (at once, safe to call twice). */
let screenRestore: (() => void) | null = null;
/** While the chat screen is on: shows a line on it. */
let screenReport: ((text: string) => void) | null = null;
/** Resolves when what the screen saved as it closed (a draft) is written. */
let screenSettled: (() => Promise<void>) | null = null;
/** Waits for that, but never long: ending the program matters more than a draft. */
function settledSoon(): Promise<void> {
  const wait = screenSettled;
  screenSettled = null;
  if (!wait) return Promise.resolve();
  return Promise.race([wait().catch(() => {}), new Promise<void>((r) => realTimeout(r, 2000).unref())]);
}
/**
 * The folder of readable copies that "open" makes (files.ts `Opened`), inside
 * the profile's own folder. It is emptied whenever a command takes the
 * profile and whenever one lets it go, whatever ended the run before: a
 * copy never outlives the program by more than one start.
 */
const openDirOf = (paths: ProfilePaths): string => path.join(paths.dir, 'open');
/** The folder to empty when the process ends, if a session is open. */
let openDirNow: string | null = null;
function clearCopies(dir: string): string[] {
  try {
    return clearOpened(dir);
  } catch {
    return [];
  }
}

/** Never settles: where a command that was stopped is left. (A promise alone does not keep the process alive.) */
const halted = <T>(): Promise<T> => new Promise<T>(() => {});

function openStore(file: string, dk: Uint8Array): SqliteIdb {
  try {
    return new SqliteIdb(file, dk);
  } catch (e) {
    if (e instanceof NewerStoreError) throw new CliError(e.message, 1);
    // (The profile's lock is asked first; this is the second guard, held by the database file itself.)
    if (e instanceof InUseError) throw new CliError('This profile is in use by another cha7 tui. Close it first.', 1);
    if (e instanceof WrongKeyError) throw new CliError('The profile is damaged: its database does not belong to its account file. Nothing was changed.', 1);
    throw e;
  }
}

/** Opens the profile's database and loads the app's code on top of it. The lock is the caller's. */
async function openSession(paths: ProfilePaths, lock: ProfileLock, account: Account): Promise<Session> {
  if (stopping) {
    lock.release();
    return halted();
  }
  const store = openStore(paths.db, account.dk);
  // What a killed run left readable.
  clearCopies(openDirOf(paths));
  openDirNow = openDirOf(paths);
  let leave!: () => void;
  const left = new Promise<void>((r) => (leave = r));
  installShims({ server: account.server, store, onLeave: () => leave() });
  const core = await import('./core.svelte.ts');
  const s: Session = { paths, lock, store, core, chats: null, me: '', status: 'connecting', left, onStatus: null, unwatch: null, ended: false };
  current = s;
  return s;
}

/** Starts the app's chat controller: it connects, and keeps the connection up by itself. */
async function connect(s: Session): Promise<Chats> {
  if (stopping) return halted();
  const me = await s.core.loadIdentity();
  if (!me) throw new CliError('This profile holds no account. Run `cha7 tui unlink`, then link again.', 1);
  const chats = new s.core.Chats(me);
  // Nobody is looking (shims.ts starts "hidden"), but the connection stays up, as in a
  // browser tab that shows its own pop-ups: no "away", no parked reconnects.
  chats.keepAliveHidden = true;
  s.chats = chats;
  s.me = me.pub;
  s.unwatch = s.core.watchStatus(chats, (st) => {
    if (st !== s.status) debug(`tui status ${st}`);
    s.status = st;
    s.onStatus?.(st);
  });
  await chats.start();
  debug('tui: started');
  return chats;
}

/**
 * The one switch for "a person is looking at a chat" (for the chat screen:
 * on after a key press in a chat, off again when it has been quiet). Off,
 * the start: what arrives stays unread and nothing is marked read. The
 * connection is the same either way.
 */
export function setLooking(s: Session, on: boolean): void {
  if (looking(on)) s.chats?.setVisible(on);
}

const GONE: readonly Status[] = ['removed', 'forgotten', 'unproven'];

/** Waits until the connection is up, or the server turned the device away, or `ms` passed. */
function settled(s: Session, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      s.onStatus = null;
      resolve();
    };
    const timer = setTimeout(done, ms);
    s.onStatus = (st) => {
      if (st === 'online' || GONE.includes(st)) done();
    };
    s.onStatus(s.status);
  });
}

/** Stays connected for `ms`, less if the server turns the device away. */
function stay(s: Session, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      s.onStatus = null;
      resolve();
    };
    const timer = setTimeout(done, ms);
    s.onStatus = (st) => {
      if (GONE.includes(st)) done();
    };
    s.onStatus(s.status);
  });
}

/**
 * The end of a session: the controller stops, every write that was started
 * is finished and on the disk, the database is closed, the sockets are cut
 * and the timers cleared. Nothing is left that keeps the process alive: it
 * ends by itself right after.
 */
async function endSession(s: Session): Promise<void> {
  if (s.ended) return;
  s.ended = true;
  if (current === s) current = null;
  // First of all, and without waiting for anything: no readable copy of a file is left behind.
  clearCopies(openDirOf(s.paths));
  s.unwatch?.();
  try {
    s.chats?.stop();
  } catch {
    // stopping is best effort; the database below is what matters
  }
  // What the app began to store just now without waiting for it (a setting that came with the
  // server's greeting, for one) reaches the database before it closes.
  for (let i = 0; i < 2; i++) {
    await new Promise<void>((r) => setImmediate(r));
    await s.store.idle().catch(() => {});
  }
  await s.store.close().catch(() => {});
  dropSockets();
  dropTimers();
  s.lock.release();
}

/**
 * What the server's "you are no longer a device" means here (the app's own
 * rules, lib/inbox.ts and lib/chats.svelte.ts):
 *  - forgotten, with the statement signed by the account's key: the app has
 *    wiped its data; what is left of the profile is deleted too.
 *  - turned away without that statement: nothing is deleted on a server's word.
 *  - the account was removed from the server: said, and the data is kept.
 * Returns the error to end with, or null if the device is still one.
 */
async function goneError(s: Session): Promise<CliError | null> {
  if (s.status === 'forgotten') {
    // The wipe is the app's (`wipeForgotten`); it ends with `location.replace`, which is `left` here.
    const wiped = await Promise.race([s.left.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 15_000))]);
    await endSession(s);
    if (!wiped) return new CliError('This device was removed from the account on another device, but its data here could not be deleted. Run: cha7 tui unlink', 1, true);
    vaultDelete(s.paths.account);
    removeDir(s.paths.dir);
    return new CliError('This device was removed from the account on another device. Its data on this computer is deleted.', 1, true);
  }
  if (s.status === 'unproven')
    return new CliError('The server turned this device away as removed, but showed no statement signed by the account. Nothing was deleted here. Look at the device list on another device; try again later.', 1, true);
  if (s.status === 'removed') return new CliError('This account was removed from its server. Its data on this computer is kept (cha7 tui unlink deletes it).', 1, true);
  return null;
}

// ---------- Commands ----------

async function cmdLink(a: TuiArgs): Promise<number> {
  if (a.rest.length > 2) throw new CliError(USAGE, 2);
  const paths = profilePaths(a.profile);
  if (fs.existsSync(paths.account)) throw new CliError(`Already linked (${paths.dir}). Use --profile <name> for another account, or cha7 tui unlink first.`, 2);
  const input = new Lines();
  // No link given: ask for it (paste it at the prompt, or pipe it in), so no shell sees it.
  const link = a.rest[1] ?? (await input.ask('Paste the link from your other device: '));
  if (!link) throw new CliError('No link. Run `cha7 tui link` and paste it when asked, or give it in double quotes.', 2);
  const at = link.indexOf('#');
  const action = at < 0 ? null : parseFragment(link.slice(at));
  if (action?.kind !== 'link') throw new CliError('That is not a cha7 device link. On your other device: Settings, Devices, Link a new device; copy the whole link.', 2);
  if (!/^https?:\/\//i.test(link)) throw new CliError('Give the whole link (it starts with https://).', 2);
  const server = serverOrigin(link.slice(0, at));

  // Everything that can fail on this computer comes before the link is used: it works once.
  const lock = await lockProfile(paths.dir);
  let session: Session | null = null;
  try {
    makeDir(path.dirname(paths.dir));
    const pass = await passphrase(true, process.env, undefined, PASS_WORDS);
    const linking = path.join(paths.dir, 'account.linking.json');
    const applying = path.join(paths.dir, 'applying');
    // A link that was started and not finished: carried on if it is the same try (the
    // same passphrase and server, nothing of an account stored yet), else thrown away.
    let account: Account | null = null;
    if (fs.existsSync(paths.dir)) {
      if (fs.existsSync(linking) && !fs.existsSync(applying)) account = await openAccount(linking, pass).catch(() => null);
      if (account?.server !== server) {
        account = null;
        removeDir(paths.dir);
      }
    }
    makeDir(paths.dir);
    account ??= await createAccount(linking, pass, server);
    session = await openSession({ ...paths, account: linking }, lock, account);

    let linked: Awaited<ReturnType<Core['fetchLink']>> | null = null;
    for (let tries = 0; !linked; tries++) {
      const code = await input.ask('Code shown on your other device (8 characters): ');
      try {
        linked = await session.core.fetchLink(action.id, action.key, code);
      } catch (e) {
        if (!(e instanceof session.core.LinkError)) throw e;
        if (!e.retry) {
          // Used up, expired or damaged: nothing here is worth keeping.
          await endSession(session);
          removeDir(paths.dir);
          throw new CliError(e.message, 1);
        }
        if (tries >= 4 || !input.more()) {
          // What was downloaded is kept: the same command again carries on with it.
          throw new CliError(`${e.message} To try again: the same command, the same link and passphrase.`, 1);
        }
        warn(e.message);
      }
    }
    // From here the account is being written: a stop in the middle leaves a folder that never starts.
    fs.writeFileSync(applying, '', { mode: 0o600 });
    await session.core.applyLinked(linked);
    await session.store.idle();
    fs.renameSync(linking, paths.account);
    fs.rmSync(applying, { force: true });
    session.paths = paths;

    // Remembered like the bot's, unless the passphrase comes from the environment.
    let kept = '';
    if (process.env.CHA7_PASSPHRASE === undefined && vaultSet(paths.account, pass)) kept = ` The passphrase is remembered in ${vaultName(vaultKind())}.`;

    // Once online, the account's other devices see this one.
    let online = false;
    let chats = 0;
    try {
      const c = await connect(session);
      await settled(session, CONNECT_MS);
      online = session.status === 'online';
      // A moment more, online: the name this device gave itself goes to the account's other devices now.
      if (online) await stay(session, 2000);
      chats = c.contacts.filter((x) => x.status === 'accepted').length;
    } catch (e) {
      debug(`tui link: first connect failed (${e instanceof Error ? e.message : 'error'})`);
    }
    const device = tuiDeviceName(process.platform);
    result(
      { ok: true, profile: paths.name, server, device, chats, online },
      `Linked as "${device}" (${server}), ${chats} chat${chats === 1 ? '' : 's'}.${online ? '' : ' Not online yet: cha7 tui status tries again.'}${kept}`,
    );
    return 0;
  } finally {
    if (session) await endSession(session);
    else lock.release();
  }
}

async function cmdStatus(a: TuiArgs): Promise<number> {
  if (a.rest.length > 1) throw new CliError(USAGE, 2);
  const paths = profilePaths(a.profile);
  if (!fs.existsSync(paths.account)) throw new CliError('Not linked. Run: cha7 tui link', 2);
  const lock = await lockProfile(paths.dir);
  let session: Session | null = null;
  try {
    const account = await openAccount(paths.account, await passphrase(false, process.env, paths.account, PASS_WORDS));
    session = await openSession(paths, lock, account);
    const chats = await connect(session);
    await settled(session, CONNECT_MS);
    if (a.waitMs > 0 && !GONE.includes(session.status)) await stay(session, a.waitMs);
    const gone = await goneError(session);
    if (gone) throw gone;
    const online = session.status === 'online';
    const device = tuiDeviceName(process.platform);
    const count = chats.contacts.filter((x) => x.status === 'accepted').length;
    result(
      { ok: true, profile: paths.name, server: account.server, device, chats: count, online },
      `Profile: ${paths.name}\nServer:  ${account.server}\nDevice:  ${device}\nChats:   ${count}\nOnline:  ${online ? 'yes' : 'no'}`,
    );
    return online ? 0 : 1;
  } finally {
    if (session) await endSession(session);
    else lock.release();
  }
}

async function cmdUnlink(a: TuiArgs): Promise<number> {
  if (a.rest.length > 1) throw new CliError(USAGE, 2);
  const paths = profilePaths(a.profile);
  if (!fs.existsSync(paths.dir)) {
    vaultDelete(paths.account);
    result({ ok: true, removed: false }, 'Nothing to unlink: this profile is not linked.');
    return 0;
  }
  const lock = await lockProfile(paths.dir);
  try {
    // (Also when the answer below is no: what a killed run left readable goes.)
    clearCopies(openDirOf(paths));
    const answer = await new Lines().ask(`Delete this device's copy of the account (${paths.dir})? It cannot be undone. Type yes: `);
    if (answer.toLowerCase() !== 'yes') throw new CliError('Not unlinked.', 2);
    vaultDelete(paths.account);
    removeDir(paths.dir);
  } finally {
    lock.release();
  }
  result(
    { ok: true, removed: true },
    `Unlinked: the account's data on this computer is deleted. The account still lists "${tuiDeviceName(process.platform)}": on another device, open Settings, Devices and forget it.`,
  );
  return 0;
}

/**
 * Plain `cha7 tui`: the chat screen. It needs a real terminal on both ends;
 * everything it shows is drawn by screen.ts, and whatever else would write to
 * the terminal meanwhile is kept back until the terminal is given back.
 */
async function cmdScreen(a: TuiArgs): Promise<number> {
  const stdin = process.stdin;
  const stdout = process.stdout;
  if (a.json) throw new CliError('The chat screen has no --json. For scripts: cha7 tui status --json.', 2);
  if (!stdin.isTTY || !stdout.isTTY || process.env.TERM === 'dumb') {
    throw new CliError('cha7 tui draws a chat screen and needs a terminal for it (this is a pipe, a file or a plain text console). For scripts: cha7 tui status, or the bot commands (cha7 --help).', 2);
  }
  const paths = profilePaths(a.profile);
  if (!fs.existsSync(paths.account)) {
    throw new CliError('Not linked yet. On your phone or in the browser: Settings, Devices, "Link a new device". Then run: cha7 tui link', 2);
  }
  const lock = await lockProfile(paths.dir);
  let session: Session | null = null;
  try {
    const account = await openAccount(paths.account, await passphrase(false, process.env, paths.account, PASS_WORDS));
    session = await openSession(paths, lock, account);
    const chats = await connect(session);
    const s = session;
    if (stopping) return halted();

    const write = stdout.write.bind(stdout);
    const errWrite = process.stderr.write.bind(process.stderr);
    /** Lines for the terminal that are not the screen's (debug lines, a warning): shown after it is given back. */
    const held: string[] = [];
    const screen = new ChatScreen(
      s.core,
      chats,
      s.me,
      { cols: () => stdout.columns || 80, rows: () => stdout.rows || 24, write: (x) => void write(x), color: !process.env.NO_COLOR },
      {
        looking: (on) => setLooking(s, on),
        now: () => Date.now(),
        files: { openDir: openDirOf(paths), start: realStarter, downloads: () => downloadsDir() },
      },
    );
    const onData = (d: string | Buffer) => screen.input(typeof d === 'string' ? d : d.toString('utf8'));
    const onResize = () => screen.resize();
    let restored = false;
    const restore = () => {
      if (restored) return;
      restored = true;
      screenRestore = null;
      screenReport = null;
      // The alternate screen is left, the cursor shown, paste and focus reports off; then the keyboard is the shell's again.
      // (Each step by itself: one that fails must not keep the next from running.)
      const steps = [
        () => screen.stop(),
        () => stdin.off('data', onData),
        () => stdout.off('resize', onResize),
        // (Fails when the terminal is gone, its window closed: nothing to give back then.)
        () => stdin.setRawMode(false),
        () => stdin.pause(),
      ];
      for (const step of steps) {
        try {
          step();
        } catch {
          // the next step still runs
        }
      }
      stdout.write = write;
      process.stderr.write = errWrite;
      for (const l of held.splice(0)) errWrite(l);
    };
    screenRestore = restore;
    screenReport = (text) => screen.report(text);
    screenSettled = () => screen.settled();
    // Nothing but the painter writes to the terminal while the screen is on.
    stdout.write = (() => true) as typeof stdout.write;
    if (process.stderr.isTTY) {
      process.stderr.write = ((chunk: unknown) => {
        held.push(String(chunk));
        if (held.length > 200) held.shift();
        return true;
      }) as typeof process.stderr.write;
    }
    let why: 'quit' | 'gone';
    try {
      stdin.setEncoding('utf8');
      stdin.setRawMode(true);
      stdin.resume();
      stdin.on('data', onData);
      stdout.on('resize', onResize);
      screen.start();
      debug('tui: screen on');
      // Forgotten on another device: the app wipes this one; the screen has nothing left to show.
      const gone = new Promise<'gone'>((resolve) => {
        s.onStatus = (st) => {
          if (st === 'forgotten') resolve('gone');
        };
        s.onStatus(s.status);
      });
      why = await Promise.race([screen.done, gone]);
    } finally {
      s.onStatus = null;
      restore();
    }
    // What was typed and not sent is on the disk before the profile is closed.
    await settledSoon();
    if (stopping) return halted();
    if (why === 'gone') {
      const err = await goneError(s);
      if (err) throw err;
    }
    const unsent = screen.unsent;
    // (Windows: a file that another program holds open can not be deleted. Said, and tried again at the next start.)
    const left = screen.leftCopies.filter((f) => fs.existsSync(f));
    if (left.length) warn(`${left.length === 1 ? 'A copy that is' : 'Copies that are'} open in another program could not be deleted: ${left.join(', ')}. Close that program; the next cha7 tui (or cha7 tui status) deletes ${left.length === 1 ? 'it' : 'them'}.`);
    if (s.status === 'removed') warn('This account was removed from its server. Its data on this computer is kept (cha7 tui unlink deletes it).');
    else if (unsent) warn(`${unsent} message${unsent === 1 ? ' is' : 's are'} not sent yet. ${unsent === 1 ? 'It is' : 'They are'} kept on this computer and sent the next time cha7 tui runs.`);
    return 0;
  } finally {
    screenRestore?.();
    if (session) await endSession(session);
    else lock.release();
  }
}

async function command(a: TuiArgs): Promise<number> {
  switch (a.rest[0]) {
    case 'link': return cmdLink(a);
    case 'status': return cmdStatus(a);
    case 'unlink': return cmdUnlink(a);
    case undefined: return cmdScreen(a);
    default:
      throw new CliError(`cha7 tui has no "${a.rest[0]}". ${USAGE}`, 2);
  }
}

/**
 * Runs `cha7 tui ...` and returns the exit code. Errors are reported here
 * (the caller is another bundle). When it returns, nothing is left open:
 * the caller may end the process at once.
 */
export async function tui(a: TuiArgs): Promise<number> {
  json = a.json;
  // As in a browser page, a promise nobody waits for that fails is a line in the log, not the end of the program.
  process.on('unhandledRejection', (e) => {
    const name = e instanceof Error ? e.name : 'error';
    debug(`tui: unhandled (${name})`);
    // The one that matters to whoever sits at the screen: nothing can be stored any more.
    if (name === 'QuotaExceededError') screenReport?.('The disk is full: new messages can not be stored. Free some space.');
  });
  // The terminal is given back whatever ends the program.
  process.on('exit', () => {
    screenRestore?.();
    if (openDirNow) clearCopies(openDirNow);
  });
  process.on('uncaughtException', (e) => {
    if (stopping) return;
    stopping = true;
    screenRestore?.();
    warn(process.env.CHA7_DEBUG === '1' && e instanceof Error ? `failed: ${e.stack ?? e.message}` : 'stopped by an unexpected error (CHA7_DEBUG=1 shows more). Nothing that was stored is lost.');
    process.exitCode = 1;
    const s = current;
    void settledSoon().then(() => (s ? endSession(s) : undefined)).then(() => {
      process.stdin.destroy();
      realTimeout(() => process.exit(), 2000).unref();
    });
  });
  // Ctrl+C, or a polite stop from outside: the same clean end as a command's own.
  const stop = (signal: NodeJS.Signals) => {
    if (stopping) return;
    stopping = true;
    // First of all the terminal: the alternate screen is left and the keyboard is the shell's again.
    screenRestore?.();
    const s = current;
    process.exitCode = signal === 'SIGINT' ? 130 : signal === 'SIGHUP' ? 129 : 143;
    void settledSoon().then(() => (s ? endSession(s) : undefined)).then(() => {
      // Nothing is asked any more: a prompt that waits for a line must not keep the process.
      process.stdin.destroy();
      // The process ends by itself now. Should something of the command still hold it, this does (the timer alone holds nothing).
      realTimeout(() => process.exit(), 2000).unref();
    });
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  // The terminal's window was closed.
  process.on('SIGHUP', stop);
  // Windows: Ctrl+Break.
  process.on('SIGBREAK', stop);
  try {
    const code = await command(a);
    return stopping ? await halted<number>() : code;
  } catch (e) {
    // Stopped from outside: what the command ran into on its way down is not its result.
    if (stopping) return halted();
    if (e instanceof CliError) {
      if (json) out(JSON.stringify({ ok: false, error: e.message, code: e.code }));
      warn(e.message);
      return e.code;
    }
    warn(process.env.CHA7_DEBUG === '1' && e instanceof Error ? `failed: ${e.stack ?? e.message}` : 'failed (unexpected error; CHA7_DEBUG=1 shows more).');
    return 1;
  } finally {
    if (current && !stopping) await endSession(current);
  }
}
