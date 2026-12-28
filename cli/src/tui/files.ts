// Files on this computer, for the chat screen: the name a received file is
// saved under, the Downloads folder, saving without ever writing over
// something, the readable copies that "open" needs, and the one place a
// viewer is started from.
//
// A received file's name was typed by someone else. It is only ever used
// after `safeName`, and a file is only ever started as one of three things
// this program decided itself by the file's bytes (strip.ts `sniff`): under
// a name of its own choosing, without a shell.

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { graphemes, textWidth } from './text.ts';

// ---------- Names ----------

/** Names Windows keeps for devices, with any ending ("con", "NUL.txt", "com1.tar.gz"). */
const RESERVED = /^(con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3]|conin\$|conout\$|clock\$)$/i;
const MAX_NAME_CHARS = 120;
/** Most file systems take 255 bytes for a name; room is left for " (99)" and a temporary ending. */
const MAX_NAME_BYTES = 200;

const bytesOf = (s: string): number => Buffer.byteLength(s, 'utf8');

/** Where a name's ending starts (".pdf"), or -1: a dot that is not first, and 1 to 11 characters behind it. */
function extAt(s: string): number {
  const dot = s.lastIndexOf('.');
  return dot > 0 && dot < s.length - 1 && s.length - dot <= 12 ? dot : -1;
}

/**
 * A name a received file can be saved under, on every system: one path part
 * only; no control, invisible or direction characters; nothing Windows
 * refuses (its special characters, the colon of a second data stream, device
 * names, a dot or a space at the end); no dot in front (a hidden file); at
 * most 120 characters and 200 bytes, the ending kept. Never empty.
 */
export function safeName(raw: string): string {
  let s = (String(raw).normalize('NFC').split(/[\\/]/).pop() ?? '')
    // Control characters, invisible and direction marks, private and unassigned ones, lone halves of a pair.
    .replace(/[\p{C}\p{Zl}\p{Zp}]/gu, '')
    .replace(/\p{Zs}+/gu, ' ')
    .replace(/[<>:"|?*\\/]/g, '_');
  // (A space before the ending would push it out of sight in a narrow column: "photo.jpg      .exe".)
  s = s.replace(/ +\./g, '.').replace(/\.{2,}/g, '.');
  const trim = (x: string): string => x.replace(/^[. ]+/, '').replace(/[. ]+$/, '');
  s = trim(s);
  const cut = (x: string, fits: (y: string) => boolean): string => {
    if (fits(x)) return x;
    const at = extAt(x);
    const ext = at < 0 ? '' : x.slice(at);
    const stem = graphemes(at < 0 ? x : x.slice(0, at));
    while (stem.length > 1 && !fits(stem.join('') + ext)) stem.pop();
    return trim(stem.join('').replace(/[. ]+$/, '') + ext);
  };
  s = cut(s, (y) => [...y].length <= MAX_NAME_CHARS);
  s = cut(s, (y) => bytesOf(y) <= MAX_NAME_BYTES);
  if (bytesOf(s) > MAX_NAME_BYTES) s = '';
  if (!s) return 'file';
  if (RESERVED.test(s.split('.')[0].trim())) s = '_' + s;
  return s;
}

/** "name (2).ext": the name for a second file of the same name. */
export function numbered(name: string, n: number): string {
  if (n <= 1) return name;
  const at = extAt(name);
  return at < 0 ? `${name} (${n})` : `${name.slice(0, at)} (${n})${name.slice(at)}`;
}

/**
 * A name for a line that has `max` columns: one that is too long loses its
 * middle, never its end, so the real ending is always on the screen.
 */
export function shownName(name: string, max: number): string {
  if (textWidth(name) <= max) return name;
  const g = graphemes(name);
  const tail: string[] = [];
  const tailMax = Math.max(4, Math.min(16, Math.floor(max / 2)));
  while (g.length && textWidth(g[g.length - 1] + tail.join('')) <= tailMax) tail.unshift(g.pop() as string);
  const head: string[] = [];
  for (const x of g) {
    if (textWidth(head.join('') + x) + 1 + textWidth(tail.join('')) > max) break;
    head.push(x);
  }
  return `${head.join('')}\u2026${tail.join('')}`;
}

// ---------- Paths that were typed ----------

/**
 * The path someone typed, pasted or dragged into the window: quotes around
 * it are taken off, `~` is the home folder, a file:// address is its path,
 * and (not on Windows) a backslash before a space is the shell's way to
 * write the space. Returned absolute. `exists` tells which reading of the
 * text is a real file.
 */
export function typedPath(raw: string, platform: NodeJS.Platform = process.platform, home: string = os.homedir(), exists: (p: string) => boolean = fs.existsSync): string {
  let s = raw.trim();
  // (PowerShell writes a dragged path with spaces as & 'C:\my file.txt'.)
  if (platform === 'win32' && /^&\s*['"]/.test(s)) s = s.replace(/^&\s*/, '');
  if (s.length >= 2 && (s[0] === '"' || s[0] === "'") && s[s.length - 1] === s[0]) s = s.slice(1, -1);
  if (/^file:\/\//i.test(s)) {
    try {
      s = fileURLToPath(s, { windows: platform === 'win32' });
    } catch {
      // not an address after all: taken as typed
    }
  }
  const p = platform === 'win32' ? path.win32 : path.posix;
  if (s === '~') s = home;
  else if (s.startsWith('~/') || (platform === 'win32' && s.startsWith('~\\'))) s = p.join(home, s.slice(2));
  if (platform !== 'win32' && s.includes('\\') && !exists(p.resolve(s))) {
    const plain = s.replace(/\\(.)/g, '$1');
    if (exists(p.resolve(plain))) s = plain;
  }
  return s ? p.resolve(s) : '';
}

/**
 * What was typed after /file, as one path or several: files dragged into the
 * window together stand one behind the other, those with spaces in quotes. A
 * line that is a file as it stands is that one file, spaces and all. Several
 * only when each piece is a file, or when quotes show that several are meant
 * (one that is missing is then named). Each piece still goes through
 * `typedPath`.
 */
export function splitPaths(raw: string, platform: NodeJS.Platform = process.platform, exists: (p: string) => boolean = fs.existsSync): string[] {
  const s = raw.trim();
  const isFile = (p: string): boolean => exists(typedPath(p, platform, os.homedir(), exists));
  if (isFile(s)) return [s];
  // (Not on Windows: a backslash before a space belongs to the name.)
  const re = platform === 'win32' ? /"[^"]+"|'[^']+'|[^\s"']+/g : /"[^"]+"|'[^']+'|(?:\\.|[^\s"'\\])+/g;
  const parts = (s.match(re) ?? []).filter((p) => p !== '&');
  if (parts.length < 2) return [s];
  const quoted = /^(?:&\s*)?(["']).+?\1\s+\S/.test(s);
  return quoted || parts.every(isFile) ? parts : [s];
}

// ---------- The Downloads folder ----------

export interface Sys {
  platform: NodeJS.Platform;
  env: Record<string, string | undefined>;
  home: string;
  /** A text file's content, or null. */
  readFile(file: string): string | null;
  /** Windows: a value of the "User Shell Folders" key of this user, as stored (it may hold %NAMES%), or null. */
  shellFolder(value: string): string | null;
  isDir(dir: string): boolean;
}

/** The Downloads folder's id among Windows's known folders. */
const DOWNLOADS_ID = '{374DE290-123F-4565-9164-39C4925E467B}';
const SHELL_FOLDERS = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders';

/**
 * One value out of a registry export (a .reg file's text). A text value is
 * written as "…" and one with %NAMES% in it as hex(2): the bytes of its
 * UTF-16 text. null: not there, or not a text.
 */
export function regValue(text: string, name: string): string | null {
  const lines = text.replace(/\\\r?\n\s*/g, '').split(/\r?\n/);
  const head = `"${name.toLowerCase()}"=`;
  const line = lines.find((l) => l.toLowerCase().startsWith(head));
  if (!line) return null;
  const v = line.slice(head.length).trim();
  if (v.startsWith('"') && v.endsWith('"') && v.length >= 2) return v.slice(1, -1).replace(/\\(["\\])/g, '$1');
  const hex = /^hex\([12]\):([0-9a-f,\s]*)$/i.exec(v);
  if (!hex) return null;
  const b = hex[1].split(',').map((x) => x.trim()).filter(Boolean).map((x) => parseInt(x, 16));
  if (b.some((x) => !(x >= 0 && x <= 255)) || b.length % 2) return null;
  let out = '';
  for (let i = 0; i + 1 < b.length; i += 2) {
    const code = b[i] | (b[i + 1] << 8);
    if (code === 0) break;
    out += String.fromCharCode(code);
  }
  return out || null;
}

function realShellFolder(value: string): string | null {
  const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  const tmp = path.join(os.tmpdir(), `cha7-${randomBytes(8).toString('hex')}.reg`);
  try {
    // The registry's own export: UTF-16, so a folder with any letters in its name comes out right.
    const r = spawnSync(path.join(root, 'System32', 'reg.exe'), ['export', SHELL_FOLDERS, tmp, '/y'], { windowsHide: true, timeout: 5000, stdio: 'ignore' });
    if (r.status !== 0) return null;
    const raw = fs.readFileSync(tmp);
    const text = raw[0] === 0xff && raw[1] === 0xfe ? raw.subarray(2).toString('utf16le') : raw.toString('utf8');
    return regValue(text, value);
  } catch {
    return null;
  } finally {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // nothing was written
    }
  }
}

export const realSys = (): Sys => ({
  platform: process.platform,
  env: process.env,
  home: os.homedir(),
  readFile: (file) => {
    try {
      return fs.readFileSync(file, 'utf8');
    } catch {
      return null;
    }
  },
  shellFolder: realShellFolder,
  isDir: (dir) => {
    try {
      return fs.statSync(dir).isDirectory();
    } catch {
      return false;
    }
  },
});

/**
 * The folder downloads go to: CHA7_DOWNLOADS if that is set; on Windows the
 * user's Downloads folder as Windows knows it (also when it was moved to
 * another drive); on Linux and the BSDs what ~/.config/user-dirs.dirs says
 * (XDG); else "Downloads" in the home folder. The folder is not made here.
 */
export function downloadsDir(sys: Sys = realSys()): string {
  const p = sys.platform === 'win32' ? path.win32 : path.posix;
  const fallback = p.join(sys.home, 'Downloads');
  const own = sys.env.CHA7_DOWNLOADS;
  if (own && p.isAbsolute(own)) return p.normalize(own);
  if (sys.platform === 'win32') {
    const raw = sys.shellFolder(DOWNLOADS_ID);
    if (!raw) return fallback;
    const envOf = (name: string): string | undefined => {
      const key = Object.keys(sys.env).find((k) => k.toLowerCase() === name.toLowerCase());
      return key ? sys.env[key] : undefined;
    };
    let missing = false;
    const dir = raw.replace(/%([^%]+)%/g, (_all, name: string) => {
      const v = envOf(name);
      if (v === undefined) missing = true;
      return v ?? '';
    });
    return !missing && p.isAbsolute(dir) && sys.isDir(dir) ? p.normalize(dir) : fallback;
  }
  if (sys.platform === 'darwin') return fallback;
  const config = sys.env.XDG_CONFIG_HOME && p.isAbsolute(sys.env.XDG_CONFIG_HOME) ? sys.env.XDG_CONFIG_HOME : p.join(sys.home, '.config');
  const text = sys.readFile(p.join(config, 'user-dirs.dirs'));
  const m = text ? /^[ \t]*XDG_DOWNLOAD_DIR[ \t]*=[ \t]*"([^"\n]*)"[ \t]*$/m.exec(text) : null;
  if (!m) return fallback;
  const dir = m[1].replace(/^\$HOME(?=\/|$)/, sys.home);
  // (The file may name the home folder itself when there is no Downloads folder: files are not strewn there.)
  return p.isAbsolute(dir) && !dir.includes('$') && p.resolve(dir) !== p.resolve(sys.home) && sys.isDir(dir) ? p.resolve(dir) : fallback;
}

// ---------- Saving ----------

/** One write to an open file; returns how many bytes went in. Replaced in tests by one that writes short. */
export const io = { write: (fd: number, bytes: Uint8Array, from: number): number => fs.writeSync(fd, bytes, from, bytes.length - from) };

/** Writes all of it: one write may take fewer bytes than asked (a nearly full disk, a network drive) and says so only in what it returns. */
export function writeAll(fd: number, bytes: Uint8Array): void {
  for (let done = 0; done < bytes.length; ) {
    const n = io.write(fd, bytes, done);
    if (!(n > 0)) throw Object.assign(new Error('Nothing more could be written.'), { code: 'ENOSPC' });
    done += n;
  }
}

export class FileError extends Error {}

export interface SaveTarget {
  dir: string;
  /** A file name the person typed themselves (null: the file's own name). */
  name: string | null;
}

/** What `/save <path>` names: a folder (the file keeps its name), or a new file in a folder that is there. */
export function saveTarget(file: string): SaveTarget {
  const isDir = (d: string): boolean => {
    try {
      return fs.statSync(d).isDirectory();
    } catch {
      return false;
    }
  };
  if (isDir(file)) return { dir: file, name: null };
  const dir = path.dirname(file);
  if (/[\\/]$/.test(file) || !isDir(dir)) throw new FileError(`There is no folder ${/[\\/]$/.test(file) ? file : dir}.`);
  return { dir, name: path.basename(file) };
}

export interface Saved {
  path: string;
  /** Marked as coming from the internet, where the system has such a mark (Windows, macOS). null: it has none. */
  marked: boolean | null;
}

/** Marks a file as downloaded, the way browsers do. */
function markDownloaded(file: string, platform: NodeJS.Platform): boolean | null {
  if (platform === 'win32') {
    try {
      // A second stream of the same file; "3" is the internet zone. Windows asks before it starts such a file.
      fs.writeFileSync(`${file}:Zone.Identifier`, '[ZoneTransfer]\r\nZoneId=3\r\n');
      return true;
    } catch {
      // A drive that has no such streams (FAT, some network drives).
      return false;
    }
  }
  if (platform === 'darwin') {
    try {
      const r = spawnSync('/usr/bin/xattr', ['-w', 'com.apple.quarantine', `0083;${Math.floor(Date.now() / 1000).toString(16)};cha7;`, file], { stdio: 'ignore', timeout: 5000 });
      return r.status === 0;
    } catch {
      return false;
    }
  }
  return null;
}

/**
 * Writes a file into `dir` under `name` (made safe here, whoever typed it).
 * Never over a file that is there: "name (2).ext". Written under a
 * temporary name first and renamed, so a half-written file never carries
 * the real name. Throws a FileError with a line for the screen.
 */
export function saveBytes(dir: string, name: string, bytes: Uint8Array, platform: NodeJS.Platform = process.platform): Saved {
  const folder = path.resolve(dir);
  let st: fs.Stats;
  try {
    st = fs.statSync(folder);
  } catch {
    throw new FileError(`There is no folder ${folder}.`);
  }
  if (!st.isDirectory()) throw new FileError(`${folder} is not a folder.`);
  const safe = safeName(name);
  // The name is taken first (an empty file that nobody else can make meanwhile), then filled by the rename.
  let final = '';
  for (let n = 1; n <= 999 && !final; n++) {
    const file = path.join(folder, numbered(safe, n));
    // (What `safeName` makes has no path parts. Checked all the same: nothing is ever written outside the folder.)
    if (path.dirname(file) !== folder) throw new FileError('That name can not be used.');
    try {
      fs.closeSync(fs.openSync(file, 'wx'));
      final = file;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'EEXIST' || (code === 'EISDIR') || (code === 'EPERM' && fs.existsSync(file))) continue;
      throw new FileError(code === 'EACCES' || code === 'EPERM' || code === 'EROFS' ? `Nothing can be written in ${folder}.` : `Could not save it in ${folder} (${code ?? 'error'}).`);
    }
  }
  if (!final) throw new FileError(`There are too many files named ${safe} in ${folder}.`);
  const tmp = path.join(folder, `.cha7-${randomBytes(8).toString('hex')}.part`);
  try {
    const fd = fs.openSync(tmp, 'wx');
    try {
      writeAll(fd, bytes);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    // (Marked before it gets its name: there is no moment at which the named file is there unmarked.)
    const marked = markDownloaded(tmp, platform);
    fs.renameSync(tmp, final);
    return { path: final, marked };
  } catch (e) {
    for (const f of [tmp, final]) {
      try {
        fs.rmSync(f, { force: true });
      } catch {
        // nothing more to do
      }
    }
    if (e instanceof FileError) throw e;
    const code = (e as NodeJS.ErrnoException).code;
    throw new FileError(code === 'ENOSPC' ? 'The disk is full: the file was not saved.' : `Could not save it in ${folder} (${code ?? 'error'}).`);
  }
}

// ---------- Readable copies for "open" ----------

/** Starts a program with these arguments. Never through a shell. */
export type Starter = (cmd: string, args: string[], failed: () => void) => void;

export const realStarter: Starter = (cmd, args, failed) => {
  try {
    const child = spawn(cmd, args, { shell: false, detached: true, stdio: 'ignore', windowsHide: false });
    child.on('error', failed);
    child.unref();
  } catch {
    failed();
  }
};

/** The system's own "open this file with the program that is set for it". The file is one of ours (`Opened.put`). */
export function openCommand(file: string, platform: NodeJS.Platform = process.platform, env: Record<string, string | undefined> = process.env): { cmd: string; args: string[] } {
  if (platform === 'win32') return { cmd: path.win32.join(env.SystemRoot || env.windir || 'C:\\Windows', 'explorer.exe'), args: [file] };
  if (platform === 'darwin') return { cmd: '/usr/bin/open', args: [file] };
  return { cmd: 'xdg-open', args: [file] };
}

const NOUN = { image: 'photo', video: 'video', audio: 'audio' } as const;

/** Deletes every file in a folder of readable copies, and the folder. Returns the files that could not be deleted (open in a viewer, on Windows). */
export function clearOpened(dir: string): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const left: string[] = [];
  for (const n of names) {
    const file = path.join(dir, n);
    try {
      fs.rmSync(file, { force: true, recursive: true });
    } catch {
      left.push(file);
    }
  }
  if (!left.length) {
    try {
      fs.rmdirSync(dir);
    } catch {
      // not empty after all, or gone already
    }
  }
  return left;
}

/**
 * The readable copies of this run: `<profile>/open/photo-1.jpg`. The folder
 * is the profile's (only this user reads it); a name says what kind of
 * thing it is and nothing else. Each copy belongs to one message and goes
 * when that message does, and all of them when the program ends.
 */
export class Opened {
  private readonly dir: string;
  private readonly files = new Map<string, string>();
  private n = 0;

  constructor(dir: string) {
    this.dir = dir;
  }

  /** The copy of this message, written now if there is none yet. `ext` is one this program chose by the bytes. */
  put(key: string, kind: keyof typeof NOUN, ext: string, bytes: Uint8Array): string {
    const have = this.files.get(key);
    if (have && fs.existsSync(have)) return have;
    if (!/^[a-z0-9]{2,5}$/.test(ext)) throw new FileError('That kind of file is not opened here.');
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    for (;;) {
      const file = path.join(this.dir, `${NOUN[kind]}-${++this.n}.${ext}`);
      let fd: number;
      try {
        fd = fs.openSync(file, 'wx', 0o600);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'EEXIST' && this.n < 100000) continue;
        throw new FileError('Could not write the copy to open.');
      }
      try {
        try {
          writeAll(fd, bytes);
        } finally {
          fs.closeSync(fd);
        }
      } catch {
        // No half copy is left behind.
        try {
          fs.rmSync(file, { force: true });
        } catch {
          // (`clearOpened` takes it at the end, or at the next start.)
        }
        throw new FileError('Could not write the copy to open.');
      }
      this.files.set(key, file);
      return file;
    }
  }

  keys(): string[] {
    return [...this.files.keys()];
  }

  /** Deletes one message's copy. False: it could not be deleted yet (kept in the list, tried again later). */
  drop(key: string): boolean {
    const file = this.files.get(key);
    if (!file) return true;
    try {
      fs.rmSync(file, { force: true });
      this.files.delete(key);
      return true;
    } catch {
      return false;
    }
  }

  /** Deletes all of them. Returns what could not be deleted. */
  clear(): string[] {
    this.files.clear();
    return clearOpened(this.dir);
  }
}
