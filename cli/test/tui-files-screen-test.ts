// Files and search on the chat screen (cli/src/tui/screen.ts), with a
// stand-in for the app's controller, a clock that only moves when the test
// says so, a temporary folder for everything that is written, and a recorder
// in place of the starter: nothing is ever opened on this computer.
// Run: npm run test:tui

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ChatScreen } from '../src/tui/screen.ts';
import { canStar } from '../../web/src/lib/star.ts';
import { imageSize, tooManyPixels, HUGE_SHOWN, MAX_IMAGE_PIXELS } from '../../web/src/lib/imagesize.ts';
import { FILE_MIME, cleanFileName } from '../../shared/src/filename.ts';
import { VTerm, notAllowed } from './vterm.ts';

let failures = 0;
let passed = 0;
const check = (name: string, ok: boolean, detail = '') => {
  if (ok) passed++;
  else {
    failures++;
    console.log(`FAIL  ${name}${detail ? `  (${detail})` : ''}`);
  }
};
const settle = async () => {
  for (let i = 0; i < 12; i++) await new Promise<void>((r) => setImmediate(r));
};

type Row = Record<string, any>;
const A = (s: string): number[] => [...s].map((x) => x.charCodeAt(0));
const seg = (marker: number, body: number[]): number[] => [0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 255, ...body];
/** A JPEG with a camera's EXIF block (turned on its side), XMP and a comment. */
const PICTURE = [...seg(0xdb, [0, ...Array(64).fill(1)]), ...seg(0xc0, [8, 0, 48, 0, 64, 1, 1, 0x11, 0]), ...seg(0xc4, [0, 1, ...Array(15).fill(0), 7]), ...seg(0xda, [1, 1, 0, 0, 63, 0]), 0x12, 0x34];
const EXIF = [...A('Exif\0\0II'), 42, 0, 8, 0, 0, 0, 1, 0, 0x12, 0x01, 3, 0, 1, 0, 0, 0, 6, 0, 0, 0, 0, 0, 0, 0, ...A('SECRET-GPS-48.8584N')];
const JPEG = Uint8Array.from([0xff, 0xd8, ...seg(0xe1, EXIF), ...seg(0xe1, [...A('http://ns.adobe.com/xap/1.0/\0'), ...A('SECRET-XMP')]), ...seg(0xfe, A('SECRET-COMMENT')), ...PICTURE, 0xff, 0xd9, ...A('SECRET-TRAIL')]);
const PROGRAM = Uint8Array.from([...A('MZ'), 0x90, 0, 3, 0, 0, 0, 4, 0, 0, 0, 0xff, 0xff, ...A('This program cannot be run in DOS mode')]);
const OGG = Uint8Array.from([...A('OggS'), 0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 1, 2, 3, 4]);
const has = (b: Uint8Array | Buffer, s: string): boolean => Buffer.from(b).includes(Buffer.from(s, 'latin1'));

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cha7-files-screen-'));
process.on('exit', () => fs.rmSync(TMP, { recursive: true, force: true }));
/** Every file under the test's folder (relative paths). */
function tree(dir = TMP, base = TMP): string[] {
  const out: string[] = [];
  for (const n of fs.readdirSync(dir)) {
    const f = path.join(dir, n);
    if (fs.statSync(f).isDirectory()) out.push(...tree(f, base));
    else out.push(path.relative(base, f));
  }
  return out.sort();
}

let log: string[] = [];
const took = (): string => log.splice(0).join(' ');
let now = Date.UTC(2026, 11, 20, 12);
let worlds = 0;

function world() {
  const home = path.join(TMP, `w${++worlds}`);
  const downloads = path.join(home, 'Downloads');
  const openDir = path.join(home, 'profile', 'open');
  const src = path.join(home, 'src');
  fs.mkdirSync(downloads, { recursive: true });
  fs.mkdirSync(src, { recursive: true });
  const kv = new Map<string, unknown>();
  const media = new Map<string, Uint8Array>([['f-photo', JPEG], ['f-prog', PROGRAM], ['f-once', JPEG], ['f-gone', JPEG], ['f-evil', PROGRAM], ['f-voice', OGG]]);
  const file = (id: string, kind: string, extra: Row = {}): Row => ({ id, kind, mime: kind === 'file' ? FILE_MIME : kind === 'audio' ? 'audio/ogg' : 'image/jpeg', size: media.get(id)?.length ?? 5000, have: true, key: 'k', nb: 'n', n: 1, ...extra });
  const rows: Record<string, Row[]> = {
    ann: [
      { peer: 'ann', id: 'text', ts: now - 9000, out: false, text: 'plain text about the harbour', status: 'seen' },
      { peer: 'ann', id: 'photo', ts: now - 8000, out: false, text: 'a caption', status: 'seen', media: file('f-photo', 'image', { w: 48, h: 64 }) },
      { peer: 'ann', id: 'prog', ts: now - 7000, out: false, text: '', status: 'seen', media: file('f-prog', 'file', { fname: 'photo.jpg' }) },
      { peer: 'ann', id: 'once', ts: now - 6000, out: false, text: '', status: 'seen', once: { at: 0 }, media: file('f-once', 'image') },
      { peer: 'ann', id: 'gone', ts: now - 5000, out: false, text: '', status: 'seen', exp: now + 60_000, media: file('f-gone', 'image') },
      { peer: 'ann', id: 'failed', ts: now - 4000, out: false, text: '', status: 'seen', media: file('f-failed', 'file', { fname: 'report.pdf', have: false, error: 'Download failed' }) },
      { peer: 'ann', id: 'voice', ts: now - 3500, out: false, text: '', status: 'seen', media: file('f-voice', 'audio', { dur: 3 }) },
      { peer: 'ann', id: 'evil', ts: now - 3000, out: false, text: '', status: 'seen', media: file('f-evil', 'file', { fname: '..\\..\\Start Menu\\inv\u202egpj.exe' }) },
    ],
    bo: [{ peer: 'bo', id: 'b1', ts: now - 2000, out: false, text: 'see you at the Harbour tomorrow', status: 'received' }, { peer: 'bo', id: 'b2', ts: now - 1000, out: false, text: 'unrelated', status: 'received' }],
  };
  const find = (peer: string, id: string): Row | undefined => rows[peer]?.find((m) => m.id === id);
  const chats = {
    status: 'online', error: '', errorPeer: '', queued: 0, unreachable: false, refusedNote: '', clockNote: '', hidePreviews: false,
    hasOlder: false, loadingOlder: false, hasNewer: false, canTrim: false, unreadFrom: null as string | null,
    active: null as string | null, messages: [] as Row[],
    readReceipts: false, groupReadReceipts: false, retention: 30 * 86400_000, multi: true, maxFile: 4000, autoDownload: 'always',
    contacts: [
      { pub: 'ann', name: 'Ann', alias: '', status: 'accepted', lastTs: now - 3000, lastText: 'File', lastOut: false, unread: 0 },
      { pub: 'bo', name: 'Bo', alias: '', status: 'accepted', lastTs: now - 1000, lastText: 'unrelated', lastOut: false, unread: 2 },
    ] as Row[],
    get sorted() {
      return this.contacts;
    },
    archived: [] as Row[], requests: [] as Row[],
    get unreadTotal() {
      return this.contacts.reduce((n, x) => n + x.unread, 0);
    },
    reminders: [] as Row[], scheduled: [] as Row[], isMuted: (x: Row) => !!x.muted && !(x.mutedUntil <= now), reminderOf: () => undefined, scheduledFor: () => [] as Row[],
    isNotes: () => false, readOn: () => false, memberName: (p: string) => p, memberOwnName: (p: string) => p, canEdit: () => false, canDeleteForAll: () => false,
    autoOk: () => true,
    quoteOf: (m: Row) => ({ id: m.id, author: m.peer, text: m.text, kind: 'text' }),
    async open(pub: string) {
      log.push(`open:${pub}`);
      await null;
      this.active = pub;
      this.messages = rows[pub];
      this.hasNewer = false;
      changed();
    },
    close() {
      log.push('close');
      this.active = null;
      this.messages = [];
    },
    async markRead() {
      log.push(`markRead:${this.active}`);
    },
    async loadAround(id: string) {
      log.push(`loadAround:${id}`);
      const all = rows[this.active ?? ''] ?? [];
      const i = all.findIndex((m) => m.id === id);
      if (i < 0) return false;
      this.messages = all.slice(Math.max(0, i - 1), i + 1);
      this.hasNewer = i < all.length - 1;
      changed();
      return true;
    },
    async loadLatest() {
      log.push('loadLatest');
      this.messages = rows[this.active ?? ''] ?? [];
      this.hasNewer = false;
      changed();
    },
    async loadNewer() {
      log.push('loadNewer');
      return 0;
    },
    async fetchMedia(m: Row) {
      log.push(`fetch:${m.id}:${m.media.error ?? 'no error'}`);
    },
    async askDevices(m: Row) {
      log.push(`askDevices:${m.id}`);
    },
    sent: [] as Row[],
    async sendMedia(pub: string, a: Row, caption: string, reply?: Row, fwd?: boolean, _mentions?: unknown, once?: boolean) {
      const bytes = new Uint8Array(await a.data.arrayBuffer());
      this.sent.push({ pub, ...a, bytes, caption, reply });
      log.push(`sendMedia:${pub}:${a.kind}:${a.mime}:${bytes.length}:${JSON.stringify(caption)}${a.fname ? `:name=${a.fname}` : ''}${a.w ? `:${a.w}x${a.h}` : ''}${reply ? ':re' : ''}${fwd || once ? ':FWD-OR-ONCE' : ''}`);
    },
    async sendAlbum(pub: string, photos: Row[], caption: string, reply?: Row) {
      log.push(`sendAlbum:${pub}:${photos.length}:${JSON.stringify(caption)}${reply ? ':re' : ''}`);
      for (const a of photos) this.sent.push({ pub, ...a, bytes: new Uint8Array(await a.data.arrayBuffer()), caption, reply });
    },
    async send(pub: string, text: string) {
      log.push(`send:${pub}:${JSON.stringify(text)}`);
    },
    async setReadReceipts(on: boolean) {
      log.push(`receipts:${on}`);
      this.readReceipts = on;
    },
    async setGroupReadReceipts(on: boolean) {
      log.push(`groupReceipts:${on}`);
      this.groupReadReceipts = on;
    },
    async deleteForMe(m: Row) {
      log.push(`deleteForMe:${m.id}`);
    },
    trimToLatest() {},
  };
  let changed = () => {};
  /** How many searches are running, and the most at once. */
  const searching = { now: 0, most: 0, started: 0 };
  const core = {
    watchScreen: (_c: unknown, fn: () => void) => ((changed = fn), () => (changed = () => {})),
    displayName: (x: Row) => x.alias || x.name,
    kvGet: async (k: string) => kv.get(k), kvSet: async (k: string, v: unknown) => void kv.set(k, v), kvDel: async (k: string) => void kv.delete(k),
    shownBlocks: (text: string) => [{ kind: 'p', spans: [{ text }] }],
    runStart: () => true, runEnd: () => true, countedMem: () => ({}), groupStatus: () => 'sent', unreached: () => [], waitingFor: () => [],
    preview: (m: Row) => m.text, quoteText: (q: Row) => q.text, pinnable: () => true, canStar, mentionsIn: () => [], activeMembers: () => [],
    ttlLabel: (t: number) => `${t} s`, TTL_CHOICES: [], REACTIONS: ['A', 'B'], NOTE_CUT: 4000, safetyNumber: async () => '',
    fmtDur: (s: number) => `0:0${s}`, clockNow: () => now, onceLabel: () => 'View once photo', canOpenOnce: () => true,
    getMessage: async (peer: string, id: string) => find(peer, id),
    getMedia: async (id: string) => {
      log.push(`getMedia:${id}`);
      const b = media.get(id);
      return b ? new Blob([b as Uint8Array<ArrayBuffer>]) : undefined;
    },
    imageSize, tooManyPixels, HUGE_SHOWN, MAX_IMAGE_PIXELS, FILE_MIME, cleanFileName,
    plainText: (t: string) => t, tagQuery: () => null, SEARCH_ALL_MAX: 500, MAX_ALBUM: 10,
    /** The app's search in small: newest first, one row per turn of the event loop, never view once or deleted rows. */
    async searchAll(q: string, onHit: (m: Row) => boolean | void, limit: number, inChat?: (peer: string) => boolean) {
      searching.now++;
      searching.started++;
      searching.most = Math.max(searching.most, searching.now);
      const all = Object.values(rows).flat().sort((a, b) => b.ts - a.ts);
      let n = 0;
      try {
        for (const m of all) {
          await new Promise<void>((r) => setImmediate(r));
          if (inChat && !inChat(m.peer)) continue;
          if (m.once || m.deleted || !String(m.text).toLowerCase().includes(q.toLowerCase())) continue;
          n++;
          if (onHit(m) === false || n >= limit) break;
        }
      } finally {
        searching.now--;
      }
      return n;
    },
  };
  const started: { cmd: string; args: string[] }[] = [];
  const term = new VTerm(200, 40);
  const screen = new ChatScreen(core as never, chats as never, 'me', { cols: () => term.cols, rows: () => term.rows, write: (s) => term.write(s), color: true }, {
    looking: (on) => void log.push(on ? 'LOOK' : 'AWAY'),
    now: () => now,
    // The starter is a recorder: what would be started is noted, nothing runs.
    files: { openDir, start: (cmd, args) => void started.push({ cmd, args }), downloads: () => downloads },
  });
  const tick = () => (screen as unknown as { tick(): void }).tick();
  const key = async (...keys: string[]) => {
    for (const k of keys) {
      now += 1000;
      screen.input(k);
      now += 100;
      tick();
      await settle();
      // (Enter and "y" may start a real read or write of a file: that takes a moment of real time.)
      if (k === '\r' || k === 'y' || k === 'w' || k === 'o') {
        await new Promise<void>((r) => setTimeout(r, 25));
        await settle();
      }
    }
  };
  const type = async (word: string, gap = 90) => {
    now += 1000;
    for (const ch of word) {
      now += gap;
      screen.input(ch);
      await settle();
    }
  };
  const paste = (text: string) => key(`\x1b[200~${text}\x1b[201~`);
  const pass = async (ms: number) => {
    now += ms;
    tick();
    await settle();
  };
  /** Puts the keyboard on one message (the keys that walk there are tested with the chat itself). */
  const on = async (id: string) => {
    Object.assign(screen as unknown as Row, { sel: id, focus: 'log', revealSel: true });
    await key('\x1b[I');
  };
  const set = (peer: string, id: string, change: Row | null) => {
    rows[peer] = rows[peer].flatMap((m) => (m.id !== id ? [m] : change ? [{ ...m, ...change }] : []));
    if (chats.active === peer) chats.messages = rows[peer];
    changed();
  };
  return { home, downloads, openDir, src, chats, kv, term, screen, key, type, paste, pass, on, set, started, searching, rows, media };
}

/** The screen as one line of text: rows joined, runs of spaces as one (a long line is broken where the screen is). */
const D = (w: { term: VTerm }): string => w.term.dump().replace(/\s+/g, ' ');
const ENTER = '\r';
const ESC = '\x1b';
const UP = '\x1b[A';
const DOWN = '\x1b[B';
const CLEAR = '\x15';

// ---------- What the chat says about a file ----------
{
  const w = world();
  w.screen.start();
  await settle();
  await w.key(ENTER);
  const d = D(w);
  check('a photo that is here: what it is, its size in pixels and bytes', /\[Photo \u00b7 48 x 64 \u00b7 1 KB\]/.test(d), d);
  check('a file: its name', d.includes('[File: photo.jpg \u00b7 1 KB]'), d);
  check('a file that failed to load: the app\'s reason, and how to try again or ask the other devices', d.includes('Download failed \u00b7 g tries again \u00b7 g: get it from my other devices'), d);
  check('a name with path parts and a direction mark is shown as it would be saved, its real ending last', d.includes('[File: invgpj.exe \u00b7') && !d.includes('Start Menu') && !d.includes('\u202e'), d);
  check('view once: closed, nothing of it', d.includes('View once photo \u00b7 open it on your phone'));
  took();
  await w.on('photo');
  check('on a photo the bottom line offers save and open', /w save \u00b7 o open/.test(D(w)), D(w));
  await w.on('prog');
  check('on a file it offers save only', /w save/.test(D(w)) && !/o open/.test(D(w)), D(w));
  await w.on('failed');
  check('on a failed one: try again', /g try again/.test(D(w)), D(w));
  await w.key('g');
  check('g loads it again, without the old error', took().includes('fetch:failed:no error'), log.join(' '));
  w.set('ann', 'failed', { media: { ...w.rows.ann.find((m) => m.id === 'failed')!.media, error: undefined, asked: now } });
  await settle();
  check('asked from my other devices: said in the app\'s words', D(w).includes('Asked your other devices') && D(w).includes('loads by itself once one of them'), D(w));
  w.set('ann', 'failed', { ts: now - 40 * 86400_000, media: { ...w.rows.ann.find((m) => m.id === 'failed')!.media, asked: undefined } });
  await w.on('failed');
  check('older than the server keeps files: "No longer on the server", and the other devices are offered', D(w).includes('No longer on the server \u00b7 g: get it from my other devices'), D(w));
  took();
  await w.key('g');
  check('g then asks my other devices (the app\'s own call)', took().includes('askDevices:failed'), log.join(' '));
  w.chats.multi = false;
  w.set('ann', 'failed', {});
  await w.on('failed');
  await w.key('g');
  check('with no other device: nothing is asked, nothing is fetched', !/askDevices|fetch/.test(took()));
  w.screen.stop();
}

// ---------- Saving ----------
{
  const w = world();
  w.screen.start();
  await settle();
  await w.key(ENTER);
  await w.on('photo');
  took();
  await w.key('w');
  let d = D(w);
  check('w asks first: the name, the size, the folder, and that the copy is not encrypted', /Save cha7-photo-\d{8}-\d{6}\.jpg \(1 KB\) in /.test(d) && d.includes('The saved copy is not encrypted') && d.includes('Enter: save'), d);
  check('...nothing is written yet', fs.readdirSync(w.downloads).length === 0);
  await w.key('x');
  check('any other key: nothing is saved', fs.readdirSync(w.downloads).length === 0 && D(w).includes('Cancelled'));
  await w.pass(2000);
  await w.on('photo');
  await w.type('wonderful', 90);
  await settle();
  check('a word typed on the message ("wonderful"): nothing is saved, nothing is opened', fs.readdirSync(w.downloads).length === 0 && w.started.length === 0, D(w));
  await w.pass(3000);
  await w.key(CLEAR);
  await w.on('photo');
  now += 1000;
  w.screen.input('w');
  await settle();
  now += 100;
  w.screen.input(ENTER);
  await settle();
  check('w and Enter in one breath: not saved', fs.readdirSync(w.downloads).length === 0);
  await w.pass(3000);
  await w.on('photo');
  await w.key('w', ENTER);
  const saved = fs.readdirSync(w.downloads);
  d = D(w);
  check('w, then Enter: saved in the Downloads folder under a name that says what it is', saved.length === 1 && /^cha7-photo-\d{8}-\d{6}\.jpg$/.test(saved[0]), saved.join(','));
  check('...the bytes are the file\'s', Buffer.from(JPEG).equals(fs.readFileSync(path.join(w.downloads, saved[0]))));
  check('...the full path is shown, and that it is a plain copy', d.replace(/\s+/g, '').includes(('Saved:' + path.join(w.downloads, saved[0])).replace(/\s+/g, '')) && d.includes('not encrypted'), d);
  if (process.platform === 'win32') check('...marked as coming from the internet (Windows)', fs.readFileSync(path.join(w.downloads, saved[0]) + ':Zone.Identifier', 'latin1').includes('ZoneId=3'));
  await w.on('photo');
  await w.key('w', ENTER);
  check('saved again: a second file, the first is not written over', fs.readdirSync(w.downloads).length === 2 && fs.readdirSync(w.downloads).some((n) => n.includes(' (2).jpg')), fs.readdirSync(w.downloads).join(','));

  // A name that someone else chose.
  await w.on('evil');
  await w.key('w');
  check('a hostile name: the question shows the name it will really get', D(w).includes('Save invgpj.exe ('), D(w));
  await w.key(ENTER);
  check('...saved inside the folder under that name, nowhere else', fs.existsSync(path.join(w.downloads, 'invgpj.exe')) && tree(w.home, w.home).every((f) => f.startsWith('Downloads' + path.sep)), tree(w.home, w.home).join(','));

  // A voice message: the ending by its bytes, not by the type it claims.
  await w.on('voice');
  await w.key('w', ENTER);
  check('a voice message is saved with the ending that fits its bytes', fs.readdirSync(w.downloads).some((n) => /^cha7-voice-.*\.ogg$/.test(n)), fs.readdirSync(w.downloads).join(','));

  // /save <path>
  const other = path.join(w.home, 'my folder');
  fs.mkdirSync(other);
  await w.on('prog');
  await w.type('/save ');
  await w.paste(`"${other}"`);
  await w.key(ENTER);
  check('/save with a folder (pasted, in quotes, with a space): asks with that folder', D(w).replace(/\s+/g, '').includes(`Savephoto.jpg(1KB)in${other}`.replace(/\s+/g, '')), D(w));
  await w.key(ENTER);
  check('...and saves there, under the file\'s own name', Buffer.from(PROGRAM).equals(fs.readFileSync(path.join(other, 'photo.jpg'))));
  await w.on('prog');
  await w.type('/save ');
  await w.paste(path.join(other, 'CON'));
  await w.key(ENTER, ENTER);
  check('/save with a name of one\'s own: made safe like any name', fs.existsSync(path.join(other, '_CON')), fs.readdirSync(other).join(','));
  await w.on('prog');
  await w.type('/save ');
  await w.paste(path.join(w.home, 'nowhere', 'x.bin'));
  await w.key(ENTER);
  check('/save into a folder that is not there: refused with a plain sentence', D(w).includes('There is no folder') && !fs.existsSync(path.join(w.home, 'nowhere')), D(w));
  await w.key(CLEAR);
  await w.on('text');
  await w.key(ESC);
  await w.type('/save');
  await w.key(ENTER);
  check('/save on a message without a file: says to choose one', D(w).includes('Choose the message with the file first'), D(w));
  await w.key(CLEAR);

  // A file that is not here.
  const before = tree(w.home).length;
  await w.on('failed');
  await w.key('w');
  check('a file that is not on this device is not saved, and says why', D(w).includes('The file is not on this device') && tree(w.home).length === before, D(w));

  // The Downloads folder is gone.
  fs.renameSync(w.downloads, w.downloads + '-moved');
  await w.pass(3000);
  await w.on('photo');
  await w.key('w', ENTER);
  check('no Downloads folder: said, and no folder is made', /There is no folder/.test(D(w)) && !fs.existsSync(w.downloads), D(w));
  w.screen.stop();
  check('only the screen\'s own sequences were written (paths and names included)', notAllowed(w.term).length === 0 && w.term.controls.length === 0, JSON.stringify(notAllowed(w.term).slice(0, 3)));
}

// ---------- Opening ----------
{
  const w = world();
  w.screen.start();
  await settle();
  await w.key(ENTER);
  await w.on('photo');
  await w.key('o');
  let d = D(w);
  check('o asks first, and says where the readable copy goes and when it is deleted', d.includes('Open this photo with your computer\'s own program') && d.replace(/\s+/g, '').includes(w.openDir.replace(/\s+/g, '')) && d.includes('deleted when cha7 ends') && d.includes('Enter: open'), d);
  check('...nothing is written or started yet', !fs.existsSync(w.openDir) && w.started.length === 0);
  await w.key('k');
  check('"ok" typed on a photo: nothing is opened', w.started.length === 0 && !fs.existsSync(w.openDir));
  await w.pass(3000);
  await w.on('photo');
  await w.key('o', ENTER);
  const copy = path.join(w.openDir, 'photo-1.jpg');
  const want = process.platform === 'win32' ? { cmd: path.join(process.env.SystemRoot || 'C:\\Windows', 'explorer.exe'), args: [copy] } : process.platform === 'darwin' ? { cmd: '/usr/bin/open', args: [copy] } : { cmd: 'xdg-open', args: [copy] };
  check('o, then Enter: exactly one program is started, the system\'s own, with the copy\'s path and nothing else', JSON.stringify(w.started) === JSON.stringify([want]), JSON.stringify(w.started));
  check('...the copy has a neutral name, the ending of its bytes, and the file\'s bytes', fs.existsSync(copy) && Buffer.from(JPEG).equals(fs.readFileSync(copy)));
  check('...and the screen says where it is and that it is not encrypted', D(w).includes('Opened a copy') && D(w).includes('not encrypted'), D(w));

  // A program that calls itself photo.jpg.
  await w.on('prog');
  await w.key('o');
  d = D(w);
  check('a program named photo.jpg is not opened: no question, a plain sentence', d.includes('by its content this file is none of them') && !d.includes('Enter: open'), d);
  await w.key(ENTER);
  check('...Enter after that starts nothing', w.started.length === 1 && fs.readdirSync(w.openDir).length === 1, JSON.stringify(w.started));
  await w.key(CLEAR);
  await w.on('evil');
  await w.key('o', ENTER);
  check('...nor one whose name ends in .exe behind a direction mark', w.started.length === 1 && fs.readdirSync(w.openDir).length === 1);
  await w.key(CLEAR);

  // A voice message.
  await w.pass(3000);
  await w.on('voice');
  await w.key('o', ENTER);
  check('a voice message opens as sound, under the ending of its bytes', w.started.length === 2 && w.started[1].args[0] === path.join(w.openDir, 'audio-2.ogg'), JSON.stringify(w.started));

  // A picture with more pixels than the app shows.
  const huge = Uint8Array.from(JPEG);
  huge.set([0xff, 0xff, 0xff, 0xff], Buffer.from(huge).indexOf(Buffer.from([0xff, 0xc0])) + 5);
  w.media.set('f-photo', huge);
  await w.on('photo');
  await w.key('o');
  check('a picture over the app\'s pixel limit is not opened', D(w).includes('Too large to show') && w.started.length === 2, D(w));
  w.media.set('f-photo', JPEG);

  // A message that disappears takes its copy along.
  await w.pass(3000);
  await w.on('gone');
  await w.key('o');
  check('a disappearing photo: the question says the copy goes with the message', D(w).includes('or the message disappears'), D(w));
  await w.key(ENTER);
  const goneCopy = w.started[2]?.args[0] ?? '';
  check('...opened', w.started.length === 3 && fs.existsSync(goneCopy), JSON.stringify(w.started));
  w.set('ann', 'gone', null);
  await settle();
  await settle();
  check('the message disappears: its copy is deleted at once, the others stay', !fs.existsSync(goneCopy) && fs.existsSync(copy), fs.readdirSync(w.openDir).join(','));
  // Deleted by the sender.
  w.set('ann', 'photo', { deleted: true, media: undefined, text: '' });
  await settle();
  await settle();
  check('the sender deletes the message: its copy is deleted', !fs.existsSync(copy), fs.readdirSync(w.openDir).join(','));
  w.screen.stop();
  check('the screen closes: every copy and their folder are gone', !fs.existsSync(w.openDir) && w.screen.leftCopies.length === 0, tree(w.home).join(','));
}

// ---------- A copy whose message runs out while nothing else happens ----------
{
  const w = world();
  w.screen.start();
  await settle();
  await w.key(ENTER);
  await w.on('gone');
  await w.key('o', ENTER);
  const f = w.started[0]?.args[0] ?? '';
  check('opened', fs.existsSync(f));
  // The clock passes the message's end; the app has not deleted the row yet.
  await w.pass(70_000);
  await settle();
  check('past the message\'s time the copy is deleted by the screen\'s own clock', !fs.existsSync(f), fs.existsSync(w.openDir) ? fs.readdirSync(w.openDir).join(',') : '');
  w.screen.stop();
}

// ---------- View once: never, by any path ----------
{
  const w = world();
  w.screen.start();
  await settle();
  await w.key(ENTER);
  const before = tree(w.home).join(',');
  took();
  await w.on('once');
  check('on a view once message neither save nor open is offered', !/w save|o open|g load/.test(D(w)), D(w));
  await w.key('w');
  check('w: refused in plain words', D(w).includes('A view once message is never saved or opened here'), D(w));
  await w.key(ENTER);
  await w.pass(3000);
  await w.on('once');
  await w.key('o');
  check('o: refused', D(w).includes('A view once message is never saved or opened here'));
  await w.key(ENTER);
  await w.pass(3000);
  await w.on('once');
  await w.key('g');
  await w.pass(3000);
  await w.on('once');
  await w.type('/save ');
  await w.paste(w.downloads);
  await w.key(ENTER, ENTER);
  check('/save: refused', D(w).includes('A view once message is never saved or opened here'), D(w));
  await w.key(CLEAR);
  // A row that turns into a view once message between the question and the answer (the database is asked again).
  await w.pass(3000);
  await w.on('photo');
  await w.key('w');
  w.rows.ann = w.rows.ann.map((m) => (m.id === 'photo' ? { ...m, once: { at: 0 } } : m));
  await w.key(ENTER);
  check('the row is read again at the answer: a view once row is not saved even then', D(w).includes('A view once message is never saved'), D(w));
  await w.pass(3000);
  // Found by a search? The app's search never returns one; the screen opens no file from results either.
  await w.key(ESC);
  await w.type('/find photo');
  await w.key(ENTER);
  await settle();
  await w.key(ESC);
  const calls = took();
  check('its bytes were never asked from the database', !calls.includes('getMedia:f-once'), calls);
  check('nothing was started', w.started.length === 0);
  check('nothing was written anywhere outside the database', tree(w.home).join(',') === before, tree(w.home).join(','));
  w.screen.stop();
}

// ---------- Letters on a message without a file are typed text ----------
{
  const w = world();
  w.screen.start();
  await settle();
  await w.key(ENTER);
  await w.on('text');
  await w.type('ok, good work', 90);
  check('"ok, good work" typed on a text message lands in the box', D(w).includes('> ok, good work') && w.started.length === 0, D(w));
  w.screen.stop();
}

// ---------- Sending a file ----------
{
  const w = world();
  const f = (name: string, bytes: Uint8Array | string): string => {
    const p = path.join(w.src, name);
    fs.writeFileSync(p, bytes);
    return p;
  };
  const photo = f('IMG 2041 at home.jpg', JPEG);
  const heic = f('IMG_0001.HEIC', Uint8Array.from([0, 0, 0, 24, ...A('ftypheic'), 0, 0, 0, 0, ...A('SECRET-GPS-48.8584N')]));
  const brokenJpeg = f('cut.jpg', JPEG.subarray(0, JPEG.length - 30));
  const doc = f('notes for Ann.txt', 'some notes');
  const empty = f('empty.txt', '');
  const big = f('big.bin', 'x'.repeat(5000));
  w.screen.start();
  await settle();
  await w.key(ENTER);
  took();

  // Refused before anything is asked or sent.
  for (const [what, arg, want] of [
    ['a file that is not there', path.join(w.src, 'nope.png'), 'There is no file'],
    ['a folder', w.src, 'That is a folder'],
    ['an empty file', empty, 'That file is empty'],
    ['a file over the server\'s limit', big, 'Files can be at most'],
    ['two files, one of them missing', `"${photo}" "${path.join(w.src, 'nope.png')}"`, 'There is no file'],
    ['eleven files', Array.from({ length: 11 }, () => `"${doc}"`).join(' '), 'At most 10 files'],
  ] as const) {
    await w.type('/file ');
    await w.paste(arg);
    await w.key(ENTER);
    check(`/file with ${what}: refused with a plain sentence, nothing is sent`, D(w).includes(want) && !took().includes('sendMedia'), D(w));
    await w.key(CLEAR);
    await w.pass(2000);
  }
  await w.type('/file');
  await w.key(ENTER);
  check('/file with no path: says how', D(w).includes('Type the path after /file'), D(w));
  await w.key(CLEAR);

  // A photo: dragged in, in quotes, with spaces.
  await w.type('/file ');
  await w.paste(`"${photo}"`);
  await w.key(ENTER);
  let d = D(w);
  check('a photo: the question names the chat, the file, its size in pixels (as it is shown) and bytes', d.includes('Send to Ann: photo IMG 2041 at home.jpg \u00b7 48 x 64'), d);
  check('...says that hidden data was removed and that the name is not sent', /hidden data removed \(\d+ bytes\), full size/.test(d.replace(/\s+/g, ' ')) && d.includes('its name is not sent'), d);
  check('...and how to send or cancel', d.includes('Enter sends') && d.includes('Esc cancels'), d);
  check('...nothing is sent yet', !took().includes('sendMedia'));
  await w.type('look at this');
  await w.key(ENTER);
  const sent = w.chats.sent[0];
  check('Enter sends it through the app\'s own sendMedia: a photo, with the caption', took().includes('sendMedia:ann:image:image/jpeg:') && sent?.caption === 'look at this', log.join(' '));
  check('...its width and height are set (turned: 48 x 64), no small preview, no name', sent?.w === 48 && sent?.h === 64 && sent?.thumb === undefined && sent?.fname === undefined, JSON.stringify({ ...sent, bytes: 0, data: 0 }));
  check('...nothing of the hidden texts is in what was sent', !!sent && !has(sent.bytes, 'SECRET') && sent.bytes.length < JPEG.length);
  check('...the picture itself is in it, byte for byte', !!sent && Buffer.from(sent.bytes).includes(Buffer.from(PICTURE)));
  check('...and the turn of the picture survives (a 26-byte EXIF block that says 6)', !!sent && Buffer.from(sent.bytes).includes(Buffer.from([0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, 6])));
  check('...it was never offered as view once or as a forward', !log.join(' ').includes('FWD-OR-ONCE'));

  // Several together.
  {
    const second = f('second.jpg', JPEG);
    const before = w.chats.sent.length;
    await w.type('/file ');
    await w.paste(`"${doc}" "${photo}" "${second}" "${photo}"`);
    await w.key(ENTER);
    d = D(w).replace(/\s+/g, ' ');
    check('several files: how many (the same one twice counts once) and what each goes as', d.includes('3 files') && d.includes('1 goes as plain file under its name') && d.includes('hidden data such as the place') && d.includes('second.jpg (photo)'), d);
    check('...nothing is sent yet', !took().includes('send'));
    await w.type('all of it');
    await w.key(ENTER);
    const said = took();
    check('Enter: the photos as one album with the caption, then the file without it', said.includes('sendAlbum:ann:2:"all of it"') && /sendAlbum.*sendMedia:ann:file:[^ ]*:10:"":name=notes for Ann\.txt/.test(said), said);
    check('...every photo without its hidden data', w.chats.sent.slice(before).filter((x) => x.kind === 'image').every((x) => !has(x.bytes, 'SECRET')) && w.chats.sent.length === before + 3);
    await w.type('/file ');
    await w.paste(`"${photo}" "${heic}"`);
    await w.key(ENTER);
    check('one that can not be cleaned: asked for all, by name', D(w).includes('IMG_0001.HEIC') && D(w).replace(/\s+/g, ' ').includes('1 of these 2 files can not be cleaned'), D(w));
    await w.key('n');
    check('...any other key: none of them waits, none is sent', !took().includes('send') && !D(w).includes('Send to Ann'), D(w));
    await w.pass(2000);
    await w.type('/file ');
    await w.paste(`"${photo}" "${doc}"`);
    await w.key(ENTER);
    fs.writeFileSync(doc, 'other notes, longer');
    await w.key(ENTER);
    check('one of them was changed after the question: nothing at all is sent', D(w).includes('The file was changed after you chose it') && !took().includes('send'), D(w));
    fs.writeFileSync(doc, 'some notes');
    await w.key(CLEAR);
    await w.pass(2000);
  }

  // Esc cancels.
  await w.type('/file ');
  await w.paste(photo);
  await w.key(ENTER);
  await w.key(ESC);
  check('Esc: not sent, and said so', !took().includes('sendMedia') && D(w).includes('the file was not sent'), D(w));
  await w.key(ENTER);
  check('...Enter after that sends nothing', !took().includes('send'));

  // Enter twice in one breath.
  await w.pass(2000);
  await w.type('/file ');
  await w.paste(photo);
  now += 1000;
  w.screen.input(ENTER);
  await new Promise<void>((r) => setTimeout(r, 25));
  await settle();
  now += 120;
  w.screen.input(ENTER);
  await new Promise<void>((r) => setTimeout(r, 25));
  await settle();
  check('Enter twice in one breath: the question is there, nothing is sent', !took().includes('sendMedia') && D(w).includes('Send to Ann: photo'), D(w));
  await w.key(ESC);

  // The file changes between the question and the sending.
  await w.pass(2000);
  await w.type('/file ');
  await w.paste(photo);
  await w.key(ENTER);
  fs.writeFileSync(photo, Buffer.concat([JPEG, Buffer.from('more')]));
  await w.key(ENTER);
  check('the file was changed after the question: said, nothing is sent', D(w).includes('The file was changed after you chose it') && !took().includes('sendMedia'), D(w));
  fs.writeFileSync(photo, JPEG);
  await w.pass(2000);
  await w.type('/file ');
  await w.paste(photo);
  await w.key(ENTER);
  fs.rmSync(photo);
  await w.key(ENTER);
  check('the file is gone after the question: said, nothing is sent', D(w).includes('no longer where it was') && !took().includes('sendMedia'), D(w));
  fs.writeFileSync(photo, JPEG);

  // A picture that can not be cleaned.
  for (const [what, file] of [['a HEIC photo', heic], ['a JPEG that is cut off', brokenJpeg]] as const) {
    await w.pass(2000);
    await w.type('/file ');
    await w.paste(file);
    await w.key(ENTER);
    d = D(w);
    check(`${what}: not offered as a photo; a question says hidden data may be inside`, /Send it as a plain file, as it is\? Hidden data such as the place it was taken may be inside/.test(d.replace(/\s+/g, ' ')) && d.includes('y: yes, as a plain file') && !d.includes('Send to Ann'), d);
    await w.key(ENTER);
    check(`${what}: Enter is no answer to that question`, !took().includes('sendMedia') && !D(w).includes('Send to Ann'));
  }
  await w.pass(2000);
  await w.type('/file ');
  await w.paste(heic);
  await w.key(ENTER, 'y');
  d = D(w);
  check('after y: it waits as a plain file, under its name, with the warning still on screen', d.includes('Send to Ann: file IMG_0001.HEIC') && /hidden data such as the place it was taken or who made it may be inside/.test(d.replace(/\s+/g, ' ')), d);
  await w.key(ENTER);
  const sentFile = w.chats.sent[w.chats.sent.length - 1];
  check('...and goes as a file of no stated type, unchanged', took().includes(`sendMedia:ann:file:${FILE_MIME}:`) && sentFile?.fname === 'IMG_0001.HEIC' && has(sentFile.bytes, 'ftypheic'), log.join(' '));

  // A document.
  await w.pass(2000);
  await w.type('/file ');
  await w.paste(doc);
  await w.key(ENTER);
  d = D(w);
  check('a document: no extra question, but the line about hidden data is there', d.includes('Send to Ann: file notes for Ann.txt') && d.includes('sent under this name') && /hidden data such as/.test(d.replace(/\s+/g, ' ')), d);
  await w.type('/quit');
  await w.key(ENTER);
  check('a caption that looks like a command is not run and not sent', !took().includes('sendMedia') && D(w).includes('A file is waiting to be sent'), D(w));
  await w.key(CLEAR);
  await w.key(ENTER);
  check('Enter with no caption sends it', took().includes('sendMedia:ann:file:') && w.chats.sent[w.chats.sent.length - 1].caption === '');

  // Leaving the chat with a file waiting.
  await w.pass(2000);
  await w.type('/file ');
  await w.paste(doc);
  await w.key(ENTER);
  await w.key('\t', DOWN, ENTER);
  check('another chat is opened while a file waits: it is not sent, and not sent there', !took().includes('sendMedia') && !D(w).includes('Send to'), D(w));
  await w.key(ENTER);
  check('...Enter in the other chat sends nothing', !took().includes('send'));
  w.screen.stop();
}

// ---------- Search ----------
{
  const w = world();
  w.screen.start();
  await settle();
  took();
  // From the chat list, across all chats.
  await w.type('/harbour');
  check('in the list, a line that starts with / is a search of the messages, and says so', D(w).includes('Enter searches the messages of all chats'), D(w));
  await w.key(ENTER);
  await settle();
  let d = D(w);
  check('results: the chat, the day or time, and the line with the hit in brackets', /Bo \u00b7 \d\d.\d\d see you at the \[Harbour\] tomorrow/.test(d) && /Ann \u00b7 \d\d.\d\d plain text about the \[harbour\]/.test(d), d);
  check('...how many, newest first', d.includes('Search in all chats: harbour \u00b7 2 found, newest first') && d.indexOf('[Harbour]') < d.indexOf('[harbour]'), d);
  check('looking at results opens no chat and marks nothing read', took() === '' && w.chats.contacts[1].unread === 2, log.join(' '));
  await w.key(DOWN, UP, DOWN);
  check('still nothing', took() === '');
  await w.key(ENTER);
  await settle();
  d = D(w);
  check('Enter opens the chat at that message', took().includes('open:ann') && /> +\d\d.\d\d +plain text about the harbour/.test(w.term.dump()), log.join(' ') + d);
  check('...and the bottom line says how to get back', d.includes('Esc back to the search results'), d);
  await w.key(ESC);
  check('Esc: the results again, the same one chosen', D(w).includes('Search in all chats: harbour') && /\n > Ann/.test(w.term.dump()), D(w));
  await w.key(UP, ENTER);
  await settle();
  check('another result, in another chat: that chat opens (the read rule is the chat\'s own)', took().includes('open:bo') && /> +\d\d.\d\d +see you at the Harbour/.test(w.term.dump()), log.join(' '));
  // Answer it.
  await w.key('r');
  await w.type('on my way');
  await w.key(ENTER);
  check('a found message can be answered', took().includes('send:bo:"on my way"'), log.join(' '));
  await w.key(ESC);
  check('Esc from the box: the results', D(w).includes('Search in all chats'), D(w));
  await w.key(ESC);
  await settle();
  check('Esc again: back to where the search was started (the chat list, no chat open)', took().includes('close') && D(w).includes('letters find a chat') && !D(w).includes('Search in'), log.join(' ') + D(w));

  // In one chat, far back.
  await w.key(UP, UP, ENTER);
  took();
  await w.type('/find harbour');
  await w.key(ENTER);
  await settle();
  d = D(w);
  check('/find in a chat searches that chat only', d.includes('Search in Ann: harbour \u00b7 1 found') && !d.includes('Bo'), d);
  await w.key(ENTER);
  await settle();
  check('the hit is on screen already: the window is left as it is', !took().includes('loadAround') && /> +\d\d.\d\d +plain text about the harbour/.test(w.term.dump()), log.join(' '));
  await w.key(ESC, ESC);
  await settle();
  check('Esc, Esc: the chat again, at its newest messages, the keyboard in the box', D(w).includes('Enter send') && D(w).includes('invgpj.exe'), D(w));

  // Nothing found, too short, replaced.
  await w.type('/find zzzz');
  await w.key(ENTER);
  await settle();
  check('nothing found: said', D(w).includes('nothing found') && D(w).includes('No message has these words'), D(w));
  await w.key(ESC);
  await w.type('/find z');
  await w.key(ENTER);
  check('one letter: refused', D(w).includes('two letters at least'), D(w));
  await w.key(CLEAR);
  w.screen.stop();
}

// ---------- A hit outside the loaded window, and what is new below ----------
{
  const w = world();
  w.screen.start();
  await settle();
  await w.key(ENTER);
  // The window holds only the newest two messages.
  w.chats.messages = w.rows.ann.slice(-2);
  (w.chats as Row).hasOlder = true;
  await w.key('\x1b[I');
  took();
  await w.type('/find harbour');
  await w.key(ENTER);
  await settle();
  await w.key(ENTER);
  await settle();
  let d = D(w);
  check('a hit that is not loaded: loadAround brings it, and it is the chosen message', took().includes('loadAround:text') && /> +\d\d.\d\d +plain text about the harbour/.test(w.term.dump()), log.join(' ') + d);
  check('...the chat says that newer messages follow', d.includes('Newer messages follow'), d);
  // A message arrives while the window is far back: the app keeps it out of the window.
  w.rows.ann = [...w.rows.ann, { peer: 'ann', id: 'late', ts: now, out: false, text: 'arrived meanwhile', status: 'received' }];
  w.chats.contacts = w.chats.contacts.map((x) => (x.pub === 'ann' ? { ...x, unread: 1 } : x));
  w.set('ann', 'none', {});
  await settle();
  d = D(w);
  check('a message that arrives meanwhile: no "new messages below" made up from old rows', !/new messages? below/.test(d), d);
  await w.key(ESC, ESC);
  await settle();
  d = D(w);
  check('back from the search: the newest messages are there again, the one that arrived too', took().includes('loadLatest') && d.includes('arrived meanwhile') && !d.includes('Newer messages follow'), log.join(' ') + d);
  w.screen.stop();
}

// ---------- A newer search replaces an older one; typing is never held up ----------
{
  const w = world();
  // Many rows, so that a search takes many turns of the event loop.
  w.rows.bo = Array.from({ length: 400 }, (_, i) => ({ peer: 'bo', id: `m${i}`, ts: now - 100_000 - i * 1000, out: false, text: i % 100 === 0 ? `needle ${i}` : `hay ${i}`, status: 'seen' }));
  w.screen.start();
  await settle();
  await w.type('/hay');
  now += 1000;
  w.screen.input(ENTER);
  await new Promise<void>((r) => setImmediate(r));
  // While it runs: Esc, and another search.
  check('the search runs while keys are still taken', w.searching.now === 1);
  now += 1000;
  w.screen.input(ESC);
  now += 200;
  (w.screen as unknown as { tick(): void }).tick();
  await new Promise<void>((r) => setImmediate(r));
  await w.type('/needle');
  now += 1000;
  w.screen.input(ENTER);
  for (let i = 0; i < 40 && w.searching.now > 1; i++) await new Promise<void>((r) => setImmediate(r));
  check('a newer search ends the older one (it stops at its next row)', w.searching.started === 2 && w.searching.now <= 1, JSON.stringify(w.searching));
  for (let i = 0; i < 1200 && w.searching.now > 0; i++) await new Promise<void>((r) => setImmediate(r));
  await settle();
  const d = D(w);
  check('only the newer search\'s results are shown', d.includes('Search in all chats: needle \u00b7 4 found') && !d.includes('hay'), d);
  w.screen.stop();
}

// ---------- /receipts groups ----------
{
  const w = world();
  w.screen.start();
  await settle();
  await w.key(ENTER);
  took();
  await w.type('/receipts groups');
  await w.key(ENTER);
  check('/receipts groups says the state', took() === '' && D(w).includes('Read receipts in groups: off.') && D(w).includes('Read receipts are off altogether'), D(w));
  await w.type('/receipts groups on');
  await w.key(ENTER);
  check('/receipts groups on while receipts are off: refused, as the app greys the box out', took() === '' && D(w).includes('Turn them on first: /receipts on'), D(w));
  await w.key(CLEAR);
  await w.type('/receipts on');
  await w.key(ENTER);
  check('/receipts on says that groups are a switch of their own', took() === 'receipts:true' && D(w).includes('Not in groups (/receipts groups on)'), D(w));
  await w.type('/receipts groups on');
  await w.key(ENTER);
  check('/receipts groups on: the app\'s own setting', took() === 'groupReceipts:true' && D(w).includes('Read receipts in groups: on.'), log.join(' '));
  await w.type('/receipts groups off');
  await w.key(ENTER);
  check('/receipts groups off: in the app\'s words', took() === 'groupReceipts:false' && D(w).includes('Group members see your messages as delivered, not as read'), D(w));
  await w.type('/receipts groups maybe');
  await w.key(ENTER);
  check('anything else: refused', took() === '' && D(w).includes('Type /receipts groups on or /receipts groups off'));
  w.screen.stop();
}

// ---------- Without the files hook (other tests): nothing is saved, opened or started ----------
{
  const w = world();
  const term = new VTerm(100, 30);
  const bare = new ChatScreen((w.screen as unknown as Row).core, w.chats as never, 'me', { cols: () => 100, rows: () => 30, write: (s) => term.write(s), color: true }, { looking: () => {}, now: () => now });
  bare.start();
  await settle();
  now += 1000;
  bare.input(ENTER);
  await settle();
  const said: string[] = [];
  for (const k of ['w', 'o']) {
    Object.assign(bare as unknown as Row, { sel: 'photo', focus: 'log' });
    now += 3000;
    bare.input(k);
    await settle();
    said.push(term.dump().replace(/\s+/g, ' '));
  }
  check('no files hook: a plain sentence, nothing written', said[0].includes('Files can not be saved here') && said[1].includes('Files can not be opened here') && tree(w.home, w.home).length === 0, said.join(' | '));
  bare.stop();
}

console.log(failures ? `\ntui-files-screen: ${failures} FAILED (${passed} passed)` : `tui-files-screen: all ${passed} passed`);
process.exit(failures ? 1 : 0);
