// The chat screen's glue: the app's chat controller on one side, the pure
// parts on the other (keys.ts decodes what is typed, view.ts lays the screen
// out, paint.ts puts it on the terminal, read.ts decides when a chat counts
// as looked at).
//
// Everything is done through the controller's own methods, the ones the
// app's components call (send, edit, react, delete, accept, join, leave,
// the timer …): the app's limits, checks and error texts apply as they do in
// the browser. Names, previews, quotes and formatted text come from the
// app's own functions.
//
// Every text that other people control passes `clean` (text.ts) on its way
// into the model: the short name for it here is `c`.
//
// Files: a received file leaves the sealed database only through
// `fileBytes` below (never a view once message), under a name made by
// files.ts, and is started only as what strip.ts says it is by its bytes.
// A file that is sent goes through strip.ts `planFile` first: a photo
// without its hidden data, or a plain file after a clear warning.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { EMPTY, editOf, insert, moveRow, type Edit } from './edit.ts';
import { FileError, Opened, openCommand, safeName, saveBytes, saveTarget, shownName, splitPaths, typedPath, type SaveTarget, type Starter } from './files.ts';
import { Keys, type Ev } from './keys.ts';
import { Painter, type Frame } from './paint.ts';
import { Form, Picker, editKey, type FormOptions, type PickOptions, type PickRow } from './panes.ts';
import { ReadRule } from './read.ts';
import { HIDDEN_NOTE, planFile, sniff, type Plan } from './strip.ts';
import { BOLD, DIM, RED, clean, cleanTyped, graphemes } from './text.ts';
import { anchorAt, layout, resolveTop, reveal, type ChatModel, type Info, type ListItem, type LogItem, type Model, type Notice, type Page } from './view.ts';

type Core = typeof import('./core.svelte.ts');
type Chats = InstanceType<Core['Chats']>;
type Contact = import('./core.svelte.ts').Contact;
type Message = import('./core.svelte.ts').Message;
type Quote = import('./core.svelte.ts').Quote;
type Reaction = import('./core.svelte.ts').Reaction;
type Attachment = import('./core.svelte.ts').Attachment;
type Block = ReturnType<Core['shownBlocks']>[number];

const c = clean;

/** The terminal, as the screen needs it. */
export interface TermIO {
  cols(): number;
  rows(): number;
  write(s: string): void;
  /** Colours may be used (NO_COLOR is not set). */
  color: boolean;
}

export interface ScreenHooks {
  /** The app's "someone is looking" switch (tui.ts `setLooking`). */
  looking(on: boolean): void;
  now(): number;
  /**
   * Files on this computer: the folder for readable copies ("open"), how a
   * viewer is started, and the folder downloads go to. Without it nothing is
   * saved, opened or started (the tests of everything else).
   */
  files?: { openDir: string; start: Starter; downloads(): string };
}

/** Files that wait above the message box to be sent (one, or several together). */
interface Waiting {
  pub: string;
  items: WaitingFile[];
  at: number;
}

interface WaitingFile {
  plan: Plan;
  /** The file's own name (its last path part). */
  name: string;
  file: string;
  /** As the file was when it was read: checked again before it is sent. */
  size: number;
  mtime: number;
}

/** One message on a page of its own: a long note in full, a checklist to tick. */
interface Reader {
  peer: string;
  id: string;
  top: number;
  /** The task the keyboard is on. */
  box: number;
  follow: boolean;
  /** The text as ticked here, while the app is still writing it (`writes`: how many of those are under way). */
  text: string | null;
  writes: number;
  /** When text was last typed here: a space or an Enter in the rhythm of typing ticks nothing. */
  typedAt: number;
}

interface Hit {
  peer: string;
  id: string;
  /** The row of the results list (cleaned). */
  text: string;
}

/** A search and what it found. */
interface Found {
  q: string;
  /** The chat that was searched (null: all chats). */
  scope: string | null;
  hits: Hit[];
  sel: number;
  top: number;
  busy: boolean;
  /** Not a search: the starred messages. */
  stars?: boolean;
  /** The search stopped at its limit. */
  full: boolean;
  /** On screen (false: a result's chat is open; Esc brings the list back). */
  shown: boolean;
  /** Where the search was started from. */
  back: { open: string | null; focus: 'list' | 'box' };
}

/** The message box takes at most this much text (the app's own limits are checked when it is sent). */
const BOX_LIMIT = 1_100_000;
const FLASH_MS = 6000;
/** A key pressed this long after a line appeared puts it away. */
const FLASH_MIN_MS = 1500;
const QUIT_MS = 3000;
/** After a question was taken back by a key it did not offer: keys that follow within this time of each other are dropped. */
const SWALLOW_MS = 700;
/** A question that is answered with Enter takes it only after this long on the screen. */
const ASK_ENTER_MS = 500;
const DRAFT_WAIT_MS = 400;
/** A line that names a file's path stays longer. */
const PATH_MS = 30_000;
/** A search across all chats needs at least this many letters (as in the app). */
const FIND_MIN = 2;
/** What may wait to be sent together, in bytes (the app's own number for an album: ChatView.svelte ALBUM_MAX_BYTES). */
const FILES_MAX_BYTES = 40 * 1024 * 1024;
/** kv, on this device only: a short sound for new messages. */
const SOUND_KEY = 'tui:sound';
/** Messages that come together make one sound. */
const SOUND_GAP_MS = 3000;
const LIST_COMMANDS = ['help', 'quit', 'find', 'starred', 'scheduled', 'reminders', 'add', 'group', 'sound'];
const TIME_EXAMPLES = '18:00, tomorrow 9:00, fri 14:30, 24.12. 9:00, in 2 hours';
const ONCE_NO = 'A view once message is never saved or opened here. Open it on your phone.';

const HELP: readonly string[] = [
  'Everywhere',
  '  Tab            between the chat list and the open chat',
  '  Ctrl+C twice   quit (what you typed is kept as a draft)',
  '  Ctrl+L         draw the screen again',
  '',
  'Chat list',
  '  Up, Down       choose a chat (PageUp, PageDown, Home, End: further)',
  '  Enter          open it; on "Archived": show or hide the archived chats',
  '  letters        find a chat by name; Backspace changes it, Esc clears it',
  '  /words Enter   search the messages of all chats for these words',
  '  /starred  /scheduled  /reminders  /add  /group  /sound    as below, also without an open chat',
  '  ?              this page',
  '',
  'Writing',
  '  Enter          send',
  '  Ctrl+J         new line (Alt+Enter too, where the terminal passes it on)',
  '  Left, Right    by letter; with Ctrl, or Alt+B / Alt+F: by word',
  '  Home, End      start / end of the line (Ctrl+A, Ctrl+E)',
  '  Ctrl+W         delete the word before the cursor (Alt+Backspace)',
  '  Ctrl+Delete    delete the word after it (Alt+D)',
  '  Ctrl+U, Ctrl+K delete to the start / end of the line',
  '  Up             on the first line: to the messages',
  '  PageUp, PageDown   scroll the chat',
  '  Esc            cancel a reply or an edit; else back to the chat list',
  '  Pasted text lands in the box and is never sent by itself.',
  '',
  'Messages (Up from the box)',
  '  Up, Down       choose a message; Down past the newest: back to the box',
  '  PageUp, PageDown, Home, End   further; older messages load by themselves',
  '  r or Enter     reply',
  '  e              edit your message (for an hour)',
  '  x              react with one of six, or take your reaction back. Any other emoji: /react',
  '  d              delete: for you or, your own for two days, for everyone (asks; Enter confirms)',
  '  t              try again to send a message that failed',
  '  s              star or unstar',
  '  p              pin or unpin the message, for everyone in the chat (asks; Enter confirms)',
  '  q              go to the message this one answers',
  '  f              forward: type to find a chat, Tab ticks up to three, Enter; then Enter confirms',
  '  v              read it on a page of its own: a long note in full; in your notes, tick a checklist (Space)',
  '  On a photo, a video, a sound or a file:',
  '  w              save it in your Downloads folder (asks; Enter confirms). Elsewhere: /save <path>',
  '  o              open a photo, a video or a sound with your computer\'s own program (asks; Enter confirms)',
  '  g              load it now, try again, or get it from your other devices',
  '  other letters  go to the box: just type',
  '  Esc            back to the box',
  '',
  'Commands (typed in the box)',
  '  /help          this page',
  '  /info          the contact: safety number, verified, server',
  '  /members       who is in the group',
  '  /timer         disappearing messages: /timer off, 1h, 1d or 1w',
  '  /mute <time>   mute this chat for a time (/mute 8h, /mute tomorrow 9:00); /mute alone: until /unmute',
  '  /unmute        /pin  /unpin       /archive  /unarchive',
  '  /unread        mark the chat as unread and close it',
  '  /receipts      read receipts on this device: /receipts on or off (off at first)',
  '                 in groups: /receipts groups on or off',
  '  /later <time>  write a message that is sent at that time: 18:00, tomorrow 9:00, fri 14:30, in 2 hours',
  '  /scheduled     what waits to be sent later: send it now, change it, delete it',
  '  /remind <time> remind me of the chosen message (it comes to your notes); /remind off takes it back',
  '  /reminders     the reminders that are set: go to the message, change the time, remove',
  '  /starred       the starred messages of this chat; /starred all: of every chat',
  '  /add <link>    add a contact by their link; /add alone on a message with a shared contact adds that one',
  '  /group <name>  make a group with your contacts',
  '  /sound on      a short sound for new messages while nobody looks; /sound off (off at first)',
  '  /file <path>   send a file, or several (at most ten): a photo goes without its hidden data (place, camera, time)',
  '                 the path may be typed, pasted or dragged into the window; then Enter sends, Esc cancels',
  '  /save <path>   save the chosen message\'s file in that folder, or under that name',
  '  /react <emoji> react to the chosen message with any one emoji; /react alone takes yours back',
  '  /find <words>  search this chat. Enter opens a result at its message, Esc comes back',
  '  /pinned        go to the pinned message',
  '  /accept  /block  /decline    a message request   (/unblock)',
  '  /join  /ignore               an invitation to a group',
  '  /leave         leave the group (asks first)',
  '  /quit          quit',
  '  A message that starts with / : type // instead.',
  '',
  'Files',
  '  A saved file is a plain copy on your disk: no longer encrypted. It never replaces a file',
  '  that is there ("name (2).pdf"), and is marked as downloaded where the system has such a mark.',
  '  Only photos, videos and sound are ever opened, told by what is in the file, not by its name.',
  '  The readable copy made for that is deleted when cha7 ends, or when the message disappears.',
  '  Sent photos keep their full size here (the app on a phone shrinks them).',
  '  Anything that can not be cleaned of hidden data is sent only as a plain file, and says so first.',
  '',
  'Not in the terminal yet',
  '  View once messages stay closed: open them on your phone. They are never saved or opened here.',
  '  Calls, P2P chats, voice recording, changing a group and most settings: on your other devices.',
  '  Copying: select text with the mouse, as in any terminal.',
];

/** The letters that do something on a chosen message. */
const LOG_KEYS = 'rexdtspcf';
// Rows of a chat that are always the same (one object each: the layout keeps what it worked out for them).
const NOTE_OLDER: LogItem = { kind: 'note', key: 'older', text: 'Earlier messages: PageUp' };
const NOTE_OLDER_LOADING: LogItem = { kind: 'note', key: 'older', text: 'Loading earlier messages\u2026' };
const NOTE_NEWER: LogItem = { kind: 'note', key: 'newer', text: 'Newer messages follow: PageDown (End on a message: the newest)' };
const NOTE_EMPTY: LogItem = { kind: 'note', key: 'empty', text: 'No messages yet.' };
const NOTE_UNREAD: LogItem = { kind: 'unread', key: 'unread' };
/** More letters, on a message that has a file. On any other message they are typed text. */
const FILE_KEYS = 'wog';

const size = (n: number): string => (n > 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.ceil(n / 1024)} KB`);
const hhmm = (ts: number): string => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const pad2 = (n: number): string => String(n).padStart(2, '0');
/** A time for a file's name: 20261223-141502. */
const stamp = (ts: number): string => {
  const d = new Date(ts);
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
};
const sameDay = (a: number, b: number): boolean => new Date(a).toDateString() === new Date(b).toDateString();
/** The chat list's time: today the time, else the day (as the app's list). */
const when = (ts: number, now: number): string => (!ts ? '' : sameDay(ts, now) ? hhmm(ts) : new Date(ts).toLocaleDateString([], { day: 'numeric', month: 'short' }));
/** A day line in a chat (as the app's). */
function dayText(ts: number, now: number): string {
  if (sameDay(ts, now)) return 'Today';
  if (sameDay(ts, now - 24 * 3600_000)) return 'Yesterday';
  const d = new Date(ts);
  return d.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short', year: d.getFullYear() === new Date(now).getFullYear() ? undefined : 'numeric' });
}

export class ChatScreen {
  private readonly core: Core;
  private readonly chats: Chats;
  private readonly me: string;
  private readonly term: TermIO;
  private readonly hooks: ScreenHooks;
  private readonly keys = new Keys();
  private readonly painter: Painter;
  private readonly rule: ReadRule;

  private focus: 'list' | 'box' | 'log' = 'list';
  /** The chat the screen has open (the controller's `active` follows a moment later). */
  private open: string | null = null;
  private opening = false;
  private listKey: string | null = null;
  private listTop = 0;
  private filter = '';
  private showArchived = false;
  private box: Edit = EMPTY;
  private reply: Quote | null = null;
  private editing: Message | null = null;
  private boxBeforeEdit = '';
  private sel: string | null = null;
  private anchor: ChatModel['anchor'] = null;
  private revealSel = false;
  private freshFrom: string | null = null;
  /** The "Unread messages" line of messages that came while nobody looked (the app sets its own when a chat opens). */
  private line: string | null = null;
  private tailId: string | null = null;
  private flash: (Notice & { until: number; since: number }) | null = null;
  private asking: { text: string; keys: Map<string, () => void>; at: number } | null = null;
  private overlay: { title: string; lines: string[]; top: number } | null = null;
  private picker: Picker | null = null;
  private form: Form | null = null;
  private reader: Reader | null = null;
  private readerBlocks: { text: string; blocks: Block[] } | null = null;
  private sound = false;
  private soundAt = -Infinity;
  /** Unread rows in my notes (reminders that came); null until the chats are known. */
  private remindersCame: number | null = null;
  private ctrlCAt = -Infinity;
  private swallowUntil = -Infinity;
  private draftFor: string | null = null;
  private draftReady = false;
  private draftAt: number | null = null;
  private draftWrite: Promise<void> = Promise.resolve();
  private info: Info | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private paintQueued = false;
  private unwatch: (() => void) | null = null;
  private stopped = false;
  private blocks = new WeakMap<Message, Block[]>();
  private pins = new Map<string, Message | null>();
  // What was worked out for a message or a chat and is still true (both are never changed in place by the app, only replaced).
  private itemCache = new WeakMap<Message, { sig: string; item: LogItem }>();
  private itemGen = '';
  private rowCache = new WeakMap<Contact, { sig: string; item: ListItem }>();
  private nameCache = new WeakMap<Contact, string>();
  private ids = new WeakMap<object, number>();
  private idSeq = 0;
  private dayCache = new Map<string, LogItem>();
  /** Readable copies made for "open", and the message each belongs to. */
  private readonly opened: Opened | null;
  private openedOf = new Map<string, { peer: string; id: string; exp?: number }>();
  private sweeping = false;
  private sweepAt: number | null = null;
  /** Copies that could not be deleted when the screen closed (open in another program). */
  leftCopies: string[] = [];
  /** Files someone asked to load (the app's auto-download setting said no, or it had failed). */
  private loadAsked = new Set<string>();
  private attach: Waiting | null = null;
  private found: Found | null = null;
  private findRun = 0;
  /** A search result whose chat is still opening. */
  private jump: { pub: string; id: string } | null = null;
  /** The window reached the newest message when it was last looked at. */
  private tailWhole = false;
  private finish!: (why: 'quit') => void;
  /** Resolves when the person quits. */
  readonly done: Promise<'quit'>;
  /** The last frame that was painted (for tests and screen dumps). */
  lastFrame: Frame | null = null;

  constructor(core: Core, chats: Chats, me: string, term: TermIO, hooks: ScreenHooks) {
    this.core = core;
    this.chats = chats;
    this.me = me;
    this.term = term;
    this.hooks = hooks;
    this.opened = hooks.files ? new Opened(hooks.files.openDir) : null;
    this.painter = new Painter((s) => term.write(s), term.color);
    this.rule = new ReadRule({
      show: (on) => hooks.looking(on),
      // (Only the chat that is really open: one that is still opening marks itself.)
      mark: (chat) => {
        if (this.chats.active === chat) void this.chats.markRead().catch(() => {});
      },
    });
    this.done = new Promise((r) => (this.finish = r));
  }

  start(): void {
    this.painter.enter();
    this.unwatch = this.core.watchScreen(this.chats, () => this.changed());
    // The app says when a message came that nobody saw arrive (not in a muted chat). Only that it came is used.
    this.chats.onNotify = () => this.beep();
    void this.core.kvGet<boolean>(SOUND_KEY).then((on) => (this.sound = on === true)).catch(() => {});
    this.schedule();
  }

  /**
   * Gives the terminal back and keeps what was typed. Safe to call twice.
   * Returns once the draft is on its way to the disk (closing the profile
   * waits for the write itself).
   */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    // The terminal first: whatever else fails here, it is the shell's again.
    this.painter.leave();
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const copies = () => {
      this.findRun++;
      this.leftCopies = this.opened?.clear() ?? [];
      this.openedOf.clear();
    };
    const form = () => {
      // (A message for later that was not finished: its text is a draft like any other.)
      this.closeForm();
      this.chats.onNotify = null;
    };
    for (const step of [copies, form, () => this.unwatch?.(), () => this.rule.off(), () => this.saveDraft()]) {
      try {
        step();
      } catch {
        // the next step still runs
      }
    }
  }

  /** Resolves when the draft that `stop` saved is written (the profile must not be closed before). */
  settled(): Promise<void> {
    return this.draftWrite;
  }

  /** How many messages still wait to be sent. */
  get unsent(): number {
    return this.chats.queued;
  }

  resize(): void {
    if (this.stopped) return;
    this.painter.reset();
    this.schedule();
  }

  /** An error from outside the screen's own actions: a line on the screen, never raw text on the terminal. */
  report(text: string): void {
    this.say(text, true);
    this.schedule();
  }

  input(chunk: string): void {
    if (this.stopped) return;
    const now = this.hooks.now();
    for (const ev of this.keys.feed(chunk, now)) this.handle(ev, now);
    this.arm();
    this.schedule();
  }

  // ---------- Time ----------

  private arm(): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const due = [this.keys.due(), this.rule.due(), this.flash?.until ?? null, this.draftAt, this.sweepAt].filter((x): x is number => x !== null);
    if (!due.length) return;
    const wait = Math.max(1, Math.min(...due) - this.hooks.now());
    this.timer = setTimeout(() => this.tick(), Math.min(wait, 0x7fffffff));
  }

  private tick(): void {
    this.timer = null;
    if (this.stopped) return;
    const now = this.hooks.now();
    for (const ev of this.keys.flush(now)) this.handle(ev, now);
    this.rule.tick(now);
    if (this.flash && now >= this.flash.until) this.flash = null;
    if (this.draftAt !== null && now >= this.draftAt) this.saveDraft();
    if (this.sweepAt !== null && now >= this.sweepAt) this.sweep();
    this.arm();
    this.schedule();
  }

  // ---------- The app changed ----------

  private changed(): void {
    if (this.stopped) return;
    const ch = this.chats;
    // The open chat is gone (deleted on another device, an invitation ignored).
    if (this.open && !this.opening && ch.active !== this.open) {
      this.open = null;
      this.resetChat();
      this.focus = 'list';
      this.rule.off();
    }
    // A reminder that came is an unread row of my notes; nothing else there is ever unread.
    const mine = ch.contacts.find((x) => ch.isNotes(x.pub));
    const came = mine?.unread ?? 0;
    if (mine) {
      if (this.remindersCame !== null && came > this.remindersCame && !ch.isMuted(mine)) this.beep();
      this.remindersCame = came;
    }
    // The message on its own page is gone (deleted, disappeared), or its chat is.
    if (this.reader && !this.opening && !this.readerRow()) {
      this.reader = null;
      this.say('That message is no longer here.');
    }
    // So is the chat a message for later was being written to.
    if (this.form?.o.pub && !this.form.busy && !this.contact(this.form.o.pub)) {
      this.form = null;
      this.say('That chat is no longer here.', true);
    }
    if (this.open && ch.active === this.open) {
      const ms = ch.messages;
      const lastMsg = ms[ms.length - 1];
      // Nobody is looking: what arrives now is unread, and gets the line the app draws above unread messages.
      if (this.rule.looking !== this.open) {
        const first = ms.find((m) => !m.out && m.status === 'received');
        if (first) {
          // (The line stays where it is while the message under it is still unread; one that was read since makes room for a new one.)
          const cur = this.line ?? ch.unreadFrom;
          const under = cur ? ms.find((m) => m.id === cur) : undefined;
          if (!under || under.status !== 'received') this.line = first.id;
        }
      }
      // Further up in the chat: what arrives is counted in "new messages below".
      // (Only what was added behind the newest message. A window that was swapped for another part of the
      // history, or grew by a page of older "newer" rows, brought nothing new.)
      const whole = !ch.hasNewer;
      if (lastMsg && lastMsg.id !== this.tailId) {
        const from = this.tailId ? ms.findIndex((m) => m.id === this.tailId) : -1;
        if (this.anchor && !this.freshFrom && from >= 0 && whole && this.tailWhole) {
          const fresh = ms.slice(from + 1).find((m) => !m.out && !m.sys);
          if (fresh) this.freshFrom = fresh.id;
        }
        this.tailId = lastMsg.id;
      }
      this.tailWhole = whole;
      if (!whole) this.freshFrom = null;
      if (this.sel && !ms.some((m) => m.id === this.sel)) {
        this.sel = null;
        if (this.focus === 'log') this.focus = 'box';
      }
    }
    // A message that was deleted or has disappeared takes its readable copy along.
    if (this.openedOf.size) this.sweep();
    this.schedule();
  }

  // ---------- Small helpers ----------

  private say(text: string, bad = false, ms = FLASH_MS): void {
    const now = this.hooks.now();
    this.flash = { text: c(text), s: bad ? RED | BOLD : BOLD, until: now + ms, since: now };
  }

  /** A small number for an object, to tell "the same list as before" cheaply. */
  private idOf(o: object): number {
    let n = this.ids.get(o);
    if (!n) this.ids.set(o, (n = ++this.idSeq));
    return n;
  }

  /** Runs one of the app's actions; what it refuses with is said on the bottom line. */
  private run(fn: () => Promise<unknown>, fallback: string): void {
    void (async () => fn())()
      .catch((e: unknown) => this.say(e instanceof Error && e.message ? e.message : fallback, true))
      .then(() => {
        this.arm();
        this.schedule();
      });
  }

  private ask(text: string, keys: Record<string, () => void>): void {
    this.asking = { text, keys: new Map(Object.entries(keys)), at: this.hooks.now() };
  }

  private beep(): void {
    const now = this.hooks.now();
    if (!this.sound || this.stopped || now - this.soundAt < SOUND_GAP_MS) return;
    this.soundAt = now;
    this.painter.bell();
  }

  /** A page is over the chats: nothing of a chat is being looked at. */
  private get covered(): boolean {
    return !!(this.form || this.picker || this.reader || this.overlay || this.found?.shown);
  }

  private pickFrom(o: PickOptions): void {
    this.picker = new Picker(o, this.hooks.now());
  }

  private askLine(o: FormOptions): void {
    this.form = new Form(o, this.hooks.now());
  }

  /** Puts the typing line away; what was typed goes where its `cancel` says. */
  private closeForm(): void {
    const f = this.form;
    if (!f) return;
    this.form = null;
    // (Also when the program ends while Enter is worked on: a draft too many is better than a text lost.)
    f.o.cancel?.(f.edit.text);
  }

  /** Keeps a text that was typed for a chat as its draft: in its box if that is open and empty, else on the disk, if no other draft is there. */
  private keepText(pub: string, text: string): void {
    if (!text.trim() || !this.contact(pub)) return;
    if (this.open === pub && !this.box.text && !this.editing) {
      this.box = editOf(text);
      this.touchDraft();
      return;
    }
    const key = 'draft:' + pub;
    this.draftWrite = this.draftWrite
      .then(async () => {
        if (!(await this.core.kvGet<string>(key))) await this.core.kvSet(key, text);
      })
      .catch(() => {});
  }

  private contact(pub: string | null = this.open): Contact | undefined {
    return pub ? this.chats.contacts.find((x) => x.pub === pub) : undefined;
  }

  private name(x: Contact): string {
    return x.group?.invite ? x.group.invite.state.name : this.core.displayName(x);
  }

  private frozen(x: Contact | undefined): boolean {
    return !x || x.status === 'blocked' || !!x.group?.out;
  }

  private isBlocked = (pub: string): boolean => this.chats.contacts.some((x) => x.pub === pub && !x.group && x.status === 'blocked');

  private counts(m: Message, x: Contact | undefined) {
    return this.core.countedMem(m.mem, x?.group, this.isBlocked);
  }

  private statusOf(m: Message, x: Contact | undefined): string {
    return m.out && m.mem && x?.group ? this.core.groupStatus(this.counts(m, x)) : m.status;
  }

  // ---------- Drafts (kept per chat, where the app keeps them) ----------

  private saveDraft(): void {
    this.draftAt = null;
    const pub = this.draftFor;
    if (!pub || !this.draftReady || this.editing) return;
    const text = this.box.text;
    if (!this.chats.contacts.some((x) => x.pub === pub)) return;
    const before = this.draftWrite;
    this.draftWrite = (async () => {
      await before;
      await (text ? this.core.kvSet('draft:' + pub, text) : this.core.kvDel('draft:' + pub)).catch(() => {});
    })();
  }

  private touchDraft(): void {
    if (this.draftReady && !this.editing) this.draftAt = this.hooks.now() + DRAFT_WAIT_MS;
  }

  // ---------- Opening and leaving a chat ----------

  private resetChat(): void {
    this.box = EMPTY;
    this.reply = null;
    this.editing = null;
    this.sel = null;
    this.anchor = null;
    this.freshFrom = null;
    this.line = null;
    this.tailId = null;
    this.draftFor = null;
    this.draftReady = false;
    this.draftAt = null;
    this.tailWhole = false;
    this.attach = null;
    this.reader = null;
  }

  private leaveChat(): void {
    if (!this.open) return;
    if (this.attach) this.say(this.attach.items.length > 1 ? 'The files were not sent.' : 'The file was not sent.');
    this.saveDraft();
    this.rule.off();
    this.open = null;
    this.opening = false;
    this.chats.close();
    this.resetChat();
  }

  private openChat(pub: string, now: number): void {
    if (this.open === pub) {
      this.focus = 'box';
      return;
    }
    this.leaveChat();
    this.open = pub;
    this.opening = true;
    this.focus = 'box';
    this.filter = '';
    this.listKey = pub;
    this.draftFor = pub;
    // (A draft of the chat just left may still be on its way to the disk: this one is read after it.)
    const written = this.draftWrite;
    // Opening with Enter is a key in this chat: someone looks, so the app marks it read as it opens.
    this.rule.key(pub, now, true);
    void written
      .then(() => this.core.kvGet<string>('draft:' + pub))
      .catch(() => undefined)
      .then((saved) => {
        if (this.open !== pub) return;
        if (typeof saved === 'string' && saved && !this.box.text) this.box = editOf(cleanTyped(saved).slice(0, BOX_LIMIT));
        this.draftReady = true;
        this.schedule();
      });
    void this.chats
      .open(pub)
      .catch((e: unknown) => this.say(e instanceof Error ? e.message : 'Could not open the chat.', true))
      .then(() => {
        if (this.open !== pub) return;
        this.opening = false;
        const ms = this.chats.messages;
        this.tailId = ms[ms.length - 1]?.id ?? null;
        this.tailWhole = !this.chats.hasNewer;
        this.changed();
        // Opened from a search result: on to its message.
        const j = this.jump;
        if (j?.pub === pub) {
          this.jump = null;
          void this.jumpTo(j.id);
        }
      });
  }

  /** Opens a message's chat at that message. (Opening a chat is a key in it: the read rule applies as for any chat.) */
  private goTo(peer: string, id: string, now: number): void {
    if (this.open === peer && !this.opening) {
      this.focus = 'log';
      return void this.jumpTo(id);
    }
    this.jump = { pub: peer, id };
    if (this.open !== peer) this.openChat(peer, now);
  }

  /** Shows the chat at one message (a search result, the pinned message, a quoted one), wherever it is in the history. */
  private async jumpTo(id: string): Promise<void> {
    const ch = this.chats;
    const pub = this.open;
    try {
      // (The app's own way to a message far back: the window becomes the messages around it.)
      const ok = ch.messages.some((m) => m.id === id) || (await ch.loadAround(id));
      if (this.open !== pub || ch.active !== pub) return;
      if (!ok) {
        this.say('That message is no longer here.', true);
        return;
      }
      const ms = ch.messages;
      this.tailId = ms[ms.length - 1]?.id ?? null;
      this.tailWhole = !ch.hasNewer;
      this.freshFrom = null;
      this.anchor = null;
      this.sel = id;
      this.focus = 'log';
      this.revealSel = true;
    } catch {
      this.say('Could not go to that message.', true);
    } finally {
      this.schedule();
    }
  }

  // ---------- Keys ----------

  private handle(ev: Ev, now: number): void {
    try {
      this.handleEv(ev, now);
    } catch (e) {
      this.say(e instanceof Error ? e.message : 'Something went wrong.', true);
    }
  }

  private handleEv(ev: Ev, now: number): void {
    if (ev.t === 'focus') {
      // Losing the focus ends "looking" at once; getting it back is no key.
      this.rule.focus(ev.on);
      return;
    }
    const wasOpen = this.open;
    // A line that was said a while ago makes room with the next key.
    if (this.flash && now >= this.flash.since + FLASH_MIN_MS) this.flash = null;
    this.keyEv(ev, now);
    // The read rule: a key counts for the open chat only while the keyboard is in it.
    const inChat = this.open !== null && !this.covered && (this.focus === 'box' || this.focus === 'log');
    this.rule.key(inChat ? this.open : null, now, this.open !== wasOpen);
  }

  private keyEv(ev: Ev, now: number): void {
    if (ev.t === 'key' && ev.name === 'char' && ev.ctrl && ev.ch === 'c') {
      if (this.asking) this.asking = null;
      // (A page whose Enter is being worked on stays until that is done; Ctrl+C twice still quits.)
      else if (this.form && !this.form.busy) this.closeForm();
      else if (this.picker && !this.picker.busy) this.picker = null;
      else if (this.reader) this.reader = null;
      else if (this.overlay) this.overlay = null;
      else if (this.found?.shown && !this.form && !this.picker) this.closeFound(now);
      else if (now - this.ctrlCAt < QUIT_MS) this.finish('quit');
      else {
        this.ctrlCAt = now;
        const going = this.chats.queued ? ` ${this.chats.queued} not sent yet: sending goes on the next time cha7 tui runs (a file starts again from its beginning).` : '';
        this.flash = { text: `Press Ctrl+C again to quit. What you typed is kept as a draft.${going}`, s: BOLD, until: now + QUIT_MS, since: now };
      }
      return;
    }
    if (ev.t === 'key' && ev.name === 'char' && ev.ctrl && ev.ch === 'l') return this.painter.reset();
    if (this.asking) return this.askKey(ev, now);
    // The rest of a word whose first letters took a question back: dropped, key by key, until a pause.
    if (now < this.swallowUntil) {
      this.swallowUntil = now + SWALLOW_MS;
      return;
    }
    if (this.info?.small && this.covered) return;
    if (this.form) return this.formKey(ev, this.form, now);
    if (this.picker) return this.pickKey(ev, this.picker, now);
    if (this.reader) return this.readerKey(ev, this.reader, now);
    if (this.overlay) return this.overlayKey(ev);
    if (this.found?.shown) return this.foundKey(ev, now);
    if (this.info?.small) return;
    if (ev.t === 'key' && ev.name === 'tab') {
      if (this.focus === 'list') {
        if (this.open) this.focus = 'box';
      } else this.focus = 'list';
      return;
    }
    if (this.focus === 'list') return this.listKeyEv(ev, now);
    if (this.focus === 'log') return this.logKey(ev, now);
    return this.boxKey(ev, now);
  }

  /** One letter that came alone (a paste never counts as a command). */
  private letter(ev: Ev): string {
    return ev.t === 'text' && ev.solo && graphemes(ev.text).length === 1 ? ev.text.toLowerCase() : '';
  }

  /**
   * A question is on the bottom line. Only a key it offers answers it, and
   * only when that key came alone. Anything else takes the question back,
   * and what is typed right behind it is dropped: someone typing a word
   * while the keyboard is on the messages must not run its letters as
   * commands ("delivery" would otherwise delete a message for everyone).
   */
  private askKey(ev: Ev, now: number): void {
    const a = this.asking;
    if (!a) return;
    this.asking = null;
    // (Enter answers only once the question has been there for a moment: an Enter in the rhythm of typing ends a word, it answers nothing.)
    const enter = ev.t === 'key' && ev.name === 'enter' && ev.solo && now - a.at >= ASK_ENTER_MS;
    const offered = enter ? 'enter' : this.letter(ev);
    const fn = offered ? a.keys.get(offered) : undefined;
    if (fn) return fn();
    this.say('Cancelled: nothing was changed.');
    // (Esc is a plain "no": what is typed after it is meant.)
    if (!(ev.t === 'key' && ev.name === 'esc')) this.swallowUntil = now + SWALLOW_MS;
  }

  private overlayKey(ev: Ev): void {
    const o = this.overlay;
    if (!o) return;
    const h = Math.max(1, this.info?.overlayH ?? 10);
    const max = Math.max(0, o.lines.length - h);
    if (ev.t === 'key') {
      if (ev.name === 'esc' || ev.name === 'enter') this.overlay = null;
      else if (ev.name === 'up') o.top = Math.max(0, o.top - 1);
      else if (ev.name === 'down') o.top = Math.min(max, o.top + 1);
      else if (ev.name === 'pageup') o.top = Math.max(0, o.top - (h - 1));
      else if (ev.name === 'pagedown') o.top = Math.min(max, o.top + (h - 1));
      else if (ev.name === 'home') o.top = 0;
      else if (ev.name === 'end') o.top = max;
    } else if (this.letter(ev) === 'q') this.overlay = null;
  }

  private help(): void {
    this.overlay = { title: 'cha7 in the terminal \u00b7 keys and commands \u00b7 Esc closes', lines: [...HELP], top: 0 };
  }

  // ---------- The chat list ----------

  /** A chat's name as it is found by (cleaned once per chat). */
  private nameOf(x: Contact): string {
    let n = this.nameCache.get(x);
    if (n === undefined) this.nameCache.set(x, (n = c(this.core.displayName(x)).toLowerCase()));
    return n;
  }

  private hit(x: Contact): boolean {
    const q = this.filter.trim().toLowerCase();
    // (A line that starts with / is a search of the messages, not of the names.)
    if (!q || q.startsWith('/')) return true;
    return (
      this.nameOf(x).includes(q) ||
      c(x.group?.invite?.state.name ?? '').toLowerCase().includes(q) ||
      (!x.group?.invite && !this.chats.hidePreviews && c(x.lastText ?? '').toLowerCase().includes(q))
    );
  }

  private listMemo: { sig: string; items: ListItem[] } | null = null;

  private listItems(now: number): ListItem[] {
    const ch = this.chats;
    // (Asked for twice per key, by the key's handling and by the drawing: the same answer while nothing changed.)
    const sig = [this.idOf(ch.contacts), this.filter, this.open, this.showArchived, ch.hidePreviews, new Date(now).toDateString()].join('\n');
    if (this.listMemo?.sig === sig) return this.listMemo.items;
    const items: ListItem[] = [];
    this.listMemo = { sig, items };
    const head = (key: string, name: string): ListItem => ({ kind: 'head', key, name, preview: '', time: '', marks: '' });
    const today = new Date(now).toDateString();
    const row = (x: Contact, kind: 'chat' | 'request'): ListItem => {
      // (The app replaces a chat's row when it changes: the same object means the same line.)
      const sig = `${kind}|${this.open === x.pub ? 1 : 0}|${ch.hidePreviews ? 1 : 0}|${today}`;
      const had = this.rowCache.get(x);
      if (had && had.sig === sig) return had.item;
      const item = make(x, kind);
      this.rowCache.set(x, { sig, item });
      return item;
    };
    const make = (x: Contact, kind: 'chat' | 'request'): ListItem => {
      const inv = x.group?.invite;
      if (inv) {
        return {
          kind: 'request', key: x.pub, name: `? # ${c(inv.state.name)}`,
          preview: `${c(ch.memberName(inv.by, x.pub))} added you${x.group?.out === 'invited' ? '' : ' back'}`,
          time: c(when(inv.at, now)), marks: '(1)', fresh: true, open: this.open === x.pub,
        };
      }
      const blocked = x.status === 'blocked';
      const marks = [
        x.ttl ? 'timer' : '', x.pinned ? 'pin' : '', ch.isMuted(x) ? 'mute' : '', blocked ? 'blocked' : '', x.group?.mentions ? '@' : '',
        x.unread && !blocked ? `(${x.unread})` : x.marked && !blocked ? '(new)' : '',
      ].filter(Boolean).join(' ');
      const preview =
        kind === 'request'
          ? ch.hidePreviews ? 'Message request' : c(x.lastText ?? '')
          : ch.hidePreviews
            ? x.unread ? `New ${x.unread === 1 ? 'message' : 'messages'}` : ''
            : x.lastText ? (x.lastOut ? 'You: ' : '') + c(x.lastText) : 'No messages yet';
      return {
        kind, key: x.pub,
        name: (kind === 'request' ? '? ' : '') + (x.group ? '# ' : '') + c(this.core.displayName(x)),
        preview, time: c(when(x.lastTs, now)), marks,
        fresh: !blocked && (x.unread > 0 || !!x.marked), open: this.open === x.pub,
      };
    };
    const requests = ch.requests.filter((x) => this.hit(x));
    const shown = ch.sorted.filter((x) => this.hit(x));
    const archived = ch.archived;
    const archShown = archived.filter((x) => this.hit(x));
    if (requests.length) {
      items.push(head('h:req', 'Requests \u00b7 not in your contacts'));
      for (const x of requests) items.push(row(x, 'request'));
    }
    if (shown.length) {
      if (requests.length) items.push(head('h:chats', 'Chats'));
      for (const x of shown) items.push(row(x, 'chat'));
    } else if (this.filter.trim() && !archShown.length && !requests.length) {
      items.push({ kind: 'empty', key: 'none', name: `No chats match "${c(this.filter.trim())}".`, preview: '', time: '', marks: '' });
    } else if (!this.filter.trim() && !requests.length && !archived.length) {
      items.push({ kind: 'empty', key: 'none', name: 'No chats yet. Add a contact on your phone or in the browser: it shows here.', preview: '', time: '', marks: '' });
    }
    if (archived.length && (!this.filter.trim() || archShown.length)) {
      const unread = archived.reduce((n, x) => n + (x.status === 'blocked' ? 0 : x.unread || (x.marked ? 1 : 0)), 0);
      const openNow = this.showArchived || (!!this.filter.trim() && archShown.length > 0);
      items.push({
        kind: 'archived', key: 'archived', name: `Archived ${openNow ? '(Enter hides)' : '(Enter shows)'}`,
        preview: archived.length === 1 ? '1 chat' : `${archived.length} chats`, time: '', marks: unread ? `(${unread})` : '', fresh: unread > 0,
      });
      if (openNow) for (const x of archShown) items.push(row(x, 'chat'));
    }
    return items;
  }

  private pickable = (it: ListItem): boolean => it.kind === 'chat' || it.kind === 'request' || it.kind === 'archived';

  private listSel(items: ListItem[]): number {
    let i = items.findIndex((it) => this.pickable(it) && it.key === this.listKey);
    if (i < 0) i = items.findIndex((it) => this.pickable(it) && it.key === this.open);
    if (i < 0) i = items.findIndex(this.pickable);
    this.listKey = i >= 0 ? items[i].key : null;
    return i;
  }

  private listKeyEv(ev: Ev, now: number): void {
    const items = this.listItems(now);
    const sel = this.listSel(items);
    const move = (d: number) => {
      let i = sel;
      for (let n = Math.abs(d); n > 0; n--) {
        let j = i + Math.sign(d);
        while (j >= 0 && j < items.length && !this.pickable(items[j])) j += Math.sign(d);
        if (j < 0 || j >= items.length) break;
        i = j;
      }
      if (i >= 0) this.listKey = items[i].key;
    };
    // (A command may carry a contact's link, longer than any name.)
    const add = (text: string) => {
      const next = this.filter + c(text);
      this.filter = next.slice(0, next.startsWith('/') ? 1000 : 80);
    };
    if (ev.t === 'paste') return add(ev.text);
    if (ev.t === 'text') {
      if (this.letter(ev) === '?' && !this.filter) return this.help();
      add(ev.text);
      this.listKey = null;
      return;
    }
    if (ev.t !== 'key') return;
    const page = Math.max(1, Math.floor((this.info?.listH ?? 10) / 2) - 1);
    switch (ev.name) {
      case 'up': return move(-1);
      case 'down': return move(1);
      case 'pageup': return move(-page);
      case 'pagedown': return move(page);
      case 'home': return move(-items.length);
      case 'end': return move(items.length);
      case 'backspace':
        this.filter = ev.alt || ev.ctrl ? '' : graphemes(this.filter).slice(0, -1).join('');
        this.listKey = null;
        return;
      case 'esc':
        this.filter = '';
        return;
      case 'f1': return this.help();
      case 'enter': {
        // (An Enter that came with other input is part of a paste, not a choice.)
        if (!ev.solo) return;
        if (this.filter.startsWith('/')) return this.listCommand();
        const it = items[sel];
        if (!it) return;
        if (it.kind === 'archived') this.showArchived = !this.showArchived;
        else this.openChat(it.key, now);
        return;
      }
      default:
    }
  }

  /** A line that starts with / in the chat list: a search of all chats (/words or /find words), or a command that needs no open chat. */
  private listCommand(): void {
    const line = this.filter.trim();
    this.filter = '';
    this.listKey = null;
    const name = line.slice(1).split(/\s+/)[0].toLowerCase();
    if (name === 'help') return this.help();
    if (name === 'quit') return this.finish('quit');
    if (LIST_COMMANDS.includes(name) && name !== 'find') {
      const rest = line.slice(1 + name.length).trim();
      if (name === 'starred') return this.starred(null);
      if (this.anywhere(name, rest)) return;
      // (Not finished, "/sound maybe": it stays to be put right.)
      this.filter = line;
      return;
    }
    this.find(name === 'find' ? line.slice(5) : line.slice(1), null);
  }

  // ---------- The message box ----------

  private setBox(e: Edit): void {
    if (e === this.box) return;
    if (e.text.length > BOX_LIMIT) {
      this.say('That is more text than a message or a note can hold.', true);
      return;
    }
    const typed = e.text !== this.box.text;
    this.box = e;
    if (typed) this.touchDraft();
  }

  private boxKey(ev: Ev, now: number): void {
    const b = this.box;
    const w = this.info?.boxW ?? 40;
    const other = () => {
      const e = editKey(b, ev, w);
      if (e) this.setBox(e);
    };
    if (ev.t !== 'key') return other();
    switch (ev.name) {
      case 'enter':
        // Alone, Enter sends. Together with other input it is a line break of a paste.
        if (ev.solo) return this.submit(now);
        return this.setBox(insert(b, '\n'));
      case 'newline': return this.setBox(insert(b, '\n'));
      case 'up': {
        const e = moveRow(b, -1, w);
        if (e) return this.setBox(e);
        return this.toLog();
      }
      case 'pageup': return this.scroll(-1);
      case 'pagedown': return this.scroll(1);
      case 'f1': return this.help();
      case 'esc':
        if (this.editing) return this.cancelEdit();
        if (this.attach) {
          this.say(this.attach.items.length > 1 ? 'Cancelled: the files were not sent.' : 'Cancelled: the file was not sent.');
          this.attach = null;
          return;
        }
        if (this.reply) {
          this.reply = null;
          return;
        }
        if (this.chats.error) {
          this.chats.error = '';
          return;
        }
        // Came here from a search result: back to the results.
        if (this.found) return this.backToFound();
        this.focus = 'list';
        return;
      default: return other();
    }
  }

  private cancelEdit(): void {
    if (!this.editing) return;
    this.editing = null;
    this.box = editOf(this.boxBeforeEdit);
    this.boxBeforeEdit = '';
  }

  /** Why no message can be sent in this chat ('' when one can). */
  private closedWhy(x: Contact | undefined): string {
    const ch = this.chats;
    if (ch.status === 'removed') return 'Account removed, sorry.';
    if (ch.status === 'unproven') return 'This device is offline: the server says it was removed from your account.';
    if (!x) return '';
    if (x.group?.invite) return 'Join the group to write here: /join (or /ignore).';
    const out = x.group?.out;
    if (out) return out === 'left' ? 'You left this group.' : out === 'removed' ? 'You were removed from this group.' : 'You are not in this group.';
    if (x.status === 'blocked') return 'Blocked. Their messages are dropped. /unblock lets you write again.';
    if (x.status === 'request') return 'Not in your contacts. Answer with /accept, /block or /decline first.';
    return '';
  }

  private submit(now: number): void {
    const pub = this.open;
    const x = this.contact();
    const raw = this.box.text;
    if (!pub) return;
    if (this.attach) return this.sendAttach(now);
    if (raw.startsWith('/') && !raw.startsWith('//') && !this.editing) return this.command(raw.trim());
    const text = raw.startsWith('//') ? raw.slice(1) : raw;
    const ch = this.chats;
    if (this.editing) {
      const m = this.editing;
      this.run(async () => {
        await ch.edit(m, text);
        if (this.editing === m) this.cancelEdit();
      }, 'Edit failed.');
      return;
    }
    if (!text.trim()) return;
    const closed = this.closedWhy(x);
    if (closed || !x) {
      this.say(closed || 'This chat is not on this device.', true);
      return;
    }
    ch.error = '';
    const reply = this.reply ?? undefined;
    // @mentions in a group: the members named in the text, as the app works them out.
    const g = x.group;
    const named = g
      ? this.core.mentionsIn(
          text,
          this.core.activeMembers(g).filter((p) => p !== this.me).map((p) => ({ pub: p, names: [ch.memberOwnName(p, pub), ch.memberName(p, pub)].filter(Boolean) })),
        )
      : undefined;
    this.box = EMPTY;
    this.reply = null;
    this.anchor = null;
    this.freshFrom = null;
    this.line = null;
    this.draftAt = null;
    void this.core.kvDel('draft:' + pub).catch(() => {});
    this.run(async () => {
      try {
        await ch.send(pub, text, reply, false, named, false);
      } catch (e) {
        // Not sent: the text comes back, into the chat it was typed in and only while its box is still empty.
        if (this.open === pub && !this.box.text && !this.editing) {
          this.box = editOf(raw);
          if (!this.reply && reply) this.reply = reply;
          this.touchDraft();
        } else if (ch.contacts.some((y) => y.pub === pub)) {
          void this.core.kvGet<string>('draft:' + pub).then((saved) => (saved ? undefined : this.core.kvSet('draft:' + pub, raw))).catch(() => {});
        }
        throw e;
      }
    }, 'Send failed.');
  }

  // ---------- Commands ----------

  private command(line: string): void {
    // (A line that was said before, such as where a file was saved, makes room for what this command says.)
    this.flash = null;
    const [name, ...args] = line.slice(1).split(/\s+/);
    const ch = this.chats;
    const pub = this.open;
    const x = this.contact();
    const done = () => {
      this.box = EMPTY;
      this.touchDraft();
    };
    const need = (ok: boolean, why: string): boolean => {
      if (!ok) this.say(why, true);
      return ok;
    };
    if (!pub || !x) return;
    const title = c(this.name(x));
    /** What follows the command's name, as it was typed (a path may hold spaces). */
    const rest = line.slice(1 + name.length).trim();
    switch (name.toLowerCase()) {
      case 'later': {
        const closed = this.closedWhy(x);
        if (!need(!closed, closed)) return;
        if (!need(ch.canSchedule(x), 'Send later works in a chat with one person, not in groups or your notes.')) return;
        const at = this.timeOf(rest, 'later');
        if (at === null) return;
        done();
        return this.writeLater(x, at);
      }
      case 'remind': {
        const m = this.msgs().find((y) => y.id === this.sel);
        if (!need(!!m, 'Choose the message first (Up from the box), then type /remind and a time.')) return;
        const msg = m as Message;
        const cur = ch.reminderOf(msg.peer, msg.id);
        if (rest.toLowerCase() === 'off') {
          if (!need(!!cur, 'No reminder is set for this message.')) return;
          done();
          return this.run(async () => {
            await ch.removeReminder(msg.peer, msg.id);
            this.say('The reminder is removed.');
          }, 'Could not remove the reminder.');
        }
        if (!need(ch.canRemind(msg), 'No reminder can be set for this message.')) return;
        const at = this.timeOf(rest, 'remind');
        if (at === null) return;
        done();
        return this.setReminder(msg.peer, msg.id, at);
      }
      case 'starred':
        if (!need(!rest || rest.toLowerCase() === 'all', 'Type /starred for this chat, or /starred all.')) return;
        done();
        return this.starred(rest ? null : pub);
      case 'add': {
        const m = this.msgs().find((y) => y.id === this.sel);
        if (!rest && m?.card && !m.deleted) {
          if (!need(m.card.pub !== this.me, "That's you.")) return;
          done();
          return this.nameContact({ pub: m.card.pub, name: m.card.name, home: m.card.h ?? '', key: m.card.hk ?? '' }, true);
        }
        if (this.anywhere('add', rest)) done();
        return;
      }
      case 'scheduled':
      case 'reminders':
      case 'group':
      case 'sound':
        if (this.anywhere(name.toLowerCase(), rest)) done();
        return;
      case 'file': {
        const closed = this.closedWhy(x);
        if (!need(!closed, closed)) return;
        if (!need(!!rest, 'Type the path after /file (or type "/file " and drag the files into the window).')) return;
        done();
        return this.fileCmd(rest, pub);
      }
      case 'save': {
        const m = this.msgs().find((y) => y.id === this.sel);
        if (!need(!!m && !!m.media && !m.deleted, 'Choose the message with the file first (Up from the box), then type /save and a folder or a path.')) return;
        let target: SaveTarget | null = null;
        if (rest) {
          try {
            target = saveTarget(typedPath(rest));
          } catch (e) {
            need(false, e instanceof FileError ? e.message : 'That path can not be used.');
            return;
          }
        }
        done();
        return this.saveAsk(m as Message, target);
      }
      case 'react': {
        // Any emoji as a reaction to the chosen message; without one, mine is taken back.
        // (Typed and sent with Enter like every command: no letter on the messages does this.)
        const m = this.msgs().find((y) => y.id === this.sel);
        if (!need(!!m, 'Choose the message first (Up from the box), then type /react and an emoji.')) return;
        const msg = m as Message;
        if (!need(!(msg.deleted || msg.imported || this.frozen(x) || msg.trash || msg.rmd), 'No reactions on this message.')) return;
        const mine = msg.reactMe;
        if (!rest) {
          if (!need(!!mine, 'You have no reaction on this message. /react and an emoji sets one.')) return;
          done();
          return this.acted(() => ch.react(msg, mine as Reaction), 'Could not react.');
        }
        // The app's own check (shared/src/emoji.ts): exactly one emoji, in its one spelling.
        const e = this.core.reactionOf(rest);
        if (!need(!!e, 'A reaction is one emoji: type /react and one emoji, nothing else.')) return;
        if (!need(e !== mine, 'That is your reaction already. /react alone takes it back.')) return;
        done();
        return this.acted(() => ch.react(msg, e as Reaction), 'Could not react.');
      }
      case 'find':
        if (!need([...rest].length >= FIND_MIN, 'Type /find and the words to search this chat for (two letters at least).')) return;
        done();
        return this.find(rest, pub);
      case 'pinned':
        if (!need(!!x.pinMsg, 'No message is pinned in this chat.')) return;
        done();
        return void this.jumpTo((x.pinMsg as { id: string }).id);
      case 'help':
        done();
        return this.help();
      case 'quit':
        done();
        return this.finish('quit');
      case 'accept':
        if (!need(x.status === 'request' && !x.group, 'There is no request to accept here.')) return;
        done();
        return this.run(() => ch.accept(pub), 'Could not accept.');
      case 'block':
        if (!need(!x.group && !ch.isNotes(pub) && x.status !== 'blocked', 'Nobody to block here.')) return;
        done();
        return this.run(() => ch.block(pub), 'Could not block.');
      case 'unblock':
        if (!need(x.status === 'blocked', 'This contact is not blocked.')) return;
        done();
        return this.run(() => ch.unblock(pub), 'Could not unblock.');
      case 'decline':
        if (!need(x.status === 'request' && !x.group, 'There is no request to decline here.')) return;
        done();
        return this.ask(`Delete the request from ${title} and its messages? They are not told.  y: yes   any other key: no`, {
          y: () => {
            this.leaveChat();
            this.focus = 'list';
            this.run(() => ch.remove(pub), 'Could not delete the request.');
          },
        });
      case 'join':
        if (!need(!!x.group?.invite, 'There is no invitation to answer here.')) return;
        done();
        return this.run(() => ch.joinGroup(pub), 'Could not join.');
      case 'ignore':
        if (!need(!!x.group?.invite, 'There is no invitation to answer here.')) return;
        done();
        return this.run(() => ch.ignoreInvite(pub), 'Could not ignore it.');
      case 'leave':
        if (!need(!!x.group && !x.group.out, 'You are not in a group here.')) return;
        done();
        return this.ask(`Leave ${title}? Every member is told.  y: yes, leave   any other key: no`, { y: () => this.run(() => ch.leaveGroup(pub), 'Could not leave.') });
      case 'members':
        if (!need(!!x.group, 'This is not a group.')) return;
        done();
        return this.members(x);
      case 'info':
        done();
        return this.showInfo(x);
      case 'timer': {
        const arg = (args[0] ?? '').toLowerCase();
        const choices: Record<string, number> = { off: 0, '0': 0 };
        for (const t of this.core.TTL_CHOICES) if (t.ttl) choices[t.label.replace(/^1 /, '1').slice(0, 2)] = t.ttl;
        const now = x.ttl ? this.core.ttlLabel(x.ttl) : 'off';
        if (!arg) {
          this.say(`Disappearing messages: ${now}. Change it with /timer off, /timer 1h, /timer 1d or /timer 1w.`);
          return done();
        }
        if (!need(arg in choices, 'Pick one of: /timer off, /timer 1h, /timer 1d, /timer 1w.')) return;
        done();
        return this.run(async () => {
          await ch.setTimer(pub, choices[arg]);
          this.say(choices[arg] ? `Disappearing messages: ${this.core.ttlLabel(choices[arg])}. New messages are deleted for everyone after that time.` : 'Disappearing messages: off.');
        }, 'Could not set the timer.');
      }
      case 'receipts': {
        // The app's own setting (Settings, Privacy, "Send read receipts"), kept on this device.
        const arg = (args[0] ?? '').toLowerCase();
        const what = (on: boolean): string =>
          on
            ? `Read receipts: on. Contacts see when you read their messages, and you see when they read yours.${ch.groupReadReceipts ? ' In groups too.' : ' Not in groups (/receipts groups on).'} Kept on this device.`
            : "Read receipts: off. Contacts see your messages as delivered, never as read, and you don't see when they read yours either. Kept on this device.";
        if (!arg) {
          this.say(`${what(ch.readReceipts)}  Change: /receipts on, /receipts off.`);
          return done();
        }
        if (arg === 'groups') {
          // The app's second switch (Settings, Privacy, "Also in groups"): it only counts while the first one is on.
          const g = (args[1] ?? '').toLowerCase();
          const inGroups = (on: boolean): string =>
            on
              ? 'Read receipts in groups: on. Group members see when you read their messages, and you see when they read yours. Kept on this device.'
              : "Read receipts in groups: off. Group members see your messages as delivered, not as read, and you don't see when they read yours. Saves requests on the server. Kept on this device.";
          if (!g) {
            this.say(`${inGroups(ch.groupReadReceipts && ch.readReceipts)}${ch.readReceipts ? '' : ' (Read receipts are off altogether: /receipts on.)'}  Change: /receipts groups on, /receipts groups off.`);
            return done();
          }
          if (!need(g === 'on' || g === 'off', 'Type /receipts groups on or /receipts groups off.')) return;
          if (!need(g === 'off' || ch.readReceipts, 'Read receipts are off on this device. Turn them on first: /receipts on.')) return;
          done();
          return this.run(async () => {
            await ch.setGroupReadReceipts(g === 'on');
            this.say(inGroups(g === 'on'));
          }, 'Could not change it.');
        }
        if (!need(arg === 'on' || arg === 'off', 'Type /receipts on or /receipts off (in groups: /receipts groups on or off).')) return;
        done();
        return this.run(async () => {
          await ch.setReadReceipts(arg === 'on');
          this.say(what(arg === 'on'));
        }, 'Could not change it.');
      }
      case 'unmute':
        done();
        return this.run(() => ch.setMuted(pub, false), 'Could not change it.');
      case 'mute': {
        const now = this.core.clockNow();
        const always = !rest || rest.toLowerCase() === 'always';
        const until = always ? 0 : this.core.parseWhen(rest, now);
        if (!need(until === 0 || (until !== null && until > now), `Type /mute, or /mute and when it ends, such as ${TIME_EXAMPLES}.`)) return;
        done();
        return this.run(async () => {
          await ch.setMuted(pub, true, until as number);
          this.say(until ? `Muted until ${this.core.untilText(until, now)}, on this device.` : 'Muted until /unmute, on this device.');
        }, 'Could not change it.');
      }
      case 'pin':
      case 'unpin':
        done();
        return this.run(() => ch.setPinned(pub, name.toLowerCase() === 'pin'), 'Could not change it.');
      case 'archive':
      case 'unarchive':
        if (!need(!ch.isNotes(pub), 'Notes stays in the list.')) return;
        done();
        return this.run(() => ch.setArchived(pub, name.toLowerCase() === 'archive'), 'Could not change it.');
      case 'unread':
        done();
        // (As in the app: the chat closes, since an open chat counts as read, and shows as unread in the list.)
        this.leaveChat();
        this.focus = 'list';
        this.listKey = pub;
        return this.run(() => ch.setMarked(pub, true), 'Could not mark it.');
      default:
        this.say(`No command /${c(name)}. /help lists them. A message that starts with / : type // instead.`, true);
    }
  }

  private members(x: Contact): void {
    const g = x.group;
    if (!g) return;
    const ch = this.chats;
    const lines: string[] = [];
    for (const p of this.core.listedMembers(g)) {
      const tags = [
        p === this.me ? 'you' : '', p === g.owner ? 'owner' : '', g.pending?.includes(p) ? 'invited, has not joined yet' : '', g.gone?.includes(p) ? 'left' : '',
        this.isBlocked(p) ? 'blocked by you' : '',
        p !== this.me && !ch.contacts.some((y) => y.pub === p && !y.group && y.status === 'accepted') ? 'not in your contacts' : '',
      ].filter(Boolean);
      lines.push(`  ${c(ch.memberName(p, x.pub)) || '(no name)'}${tags.length ? `  (${tags.join(', ')})` : ''}`);
    }
    lines.push('', 'Adding, removing and renaming are done on your other devices.');
    this.overlay = { title: `${c(this.name(x))} \u00b7 ${lines.length - 2} members \u00b7 Esc closes`, lines, top: 0 };
  }

  private showInfo(x: Contact): void {
    const ch = this.chats;
    const lines: string[] = [];
    const title = c(this.name(x));
    if (ch.isNotes(x.pub)) lines.push('Messages to yourself, on all your devices.');
    else if (x.group) {
      lines.push(`Group, ${this.core.activeMembers(x.group).length} members. /members lists them.`);
      if (x.group.out) lines.push(this.closedWhy(x));
    } else {
      if (x.alias && x.name && x.alias !== x.name) lines.push(`Calls themselves: ${c(x.name)}`);
      lines.push(
        x.status === 'request' ? 'NOT IN YOUR CONTACTS. Anyone who has your link can write to you; the name is what they typed.'
          : x.status === 'blocked' ? 'Blocked: their messages are dropped.'
            : 'In your contacts.',
      );
      if (x.home) lines.push(`On another server: ${c(x.home)}. Your server passes everything on to it.`);
      lines.push(x.verified ? 'Verified: you compared the safety number and marked it.' : 'Not verified: the safety number below was never marked as compared.');
    }
    lines.push(`Disappearing messages: ${x.ttl ? this.core.ttlLabel(x.ttl) : 'off'}`);
    if (!ch.isNotes(x.pub)) lines.push(`Read receipts${x.group ? ' in groups' : ''}: ${ch.readOn(!!x.group) ? 'on' : 'off'} on this device${x.group ? ' (/receipts groups on, /receipts groups off)' : ' (/receipts on, /receipts off)'}`);
    if (ch.isMuted(x)) lines.push(`${this.core.muteText(x, this.core.clockNow())}.`);
    this.overlay = { title: `${title} \u00b7 Esc closes`, lines, top: 0 };
    if (x.group || ch.isNotes(x.pub)) return;
    const o = this.overlay;
    void this.core.safetyNumber(this.me, x.pub).then((n) => {
      if (this.overlay !== o || !n) return;
      const g = n.split(' ');
      o.lines.push('', 'Safety number', ...[0, 4, 8].map((i) => '  ' + g.slice(i, i + 4).join(' ')), '', `Compare it with ${title}'s screen, in person or on a call. If it matches, nobody is listening`, 'in between. Marking it as verified is done on your other devices.');
      this.schedule();
    }).catch(() => {});
  }

  // ---------- The messages ----------

  private msgs(): Message[] {
    const ch = this.chats;
    if (!this.open || ch.active !== this.open) return [];
    const notes = ch.isNotes(this.open);
    return ch.messages.filter((m) => !(notes && (m.trash || m.arch)));
  }

  private toLog(): void {
    const list = this.msgs().filter((m) => !m.sys);
    if (!list.length) return;
    this.focus = 'log';
    // Always from the newest message: where the choice starts must not depend on an earlier visit.
    this.sel = list[list.length - 1].id;
    this.revealSel = true;
  }

  private scroll(dir: -1 | 1): void {
    const i = this.info;
    if (!i || !i.logKeys.length) return;
    const top = Math.max(0, i.logTop + dir * Math.max(1, i.logH - 2));
    this.anchor = anchorAt(i.logKeys, top, i.logH);
    if (!this.anchor) this.atBottom();
    if (top === 0 && dir < 0) this.older();
  }

  private atBottom(): void {
    this.freshFrom = null;
    const ch = this.chats;
    if (ch.hasNewer) {
      // More of the history follows (the chat was opened at a message far back): it is added below,
      // and the rows on screen stay where they are, so nothing is skipped.
      const i = this.info;
      const pub = this.open;
      let pin: ChatModel['anchor'] = null;
      if (i && i.logKeys.length) {
        const top = Math.max(0, i.logKeys.length - i.logH);
        pin = { key: i.logKeys[top], off: top - i.logKeys.indexOf(i.logKeys[top]) };
      }
      void ch
        .loadNewer()
        .then((n) => {
          if (!n || !pin || this.open !== pub || this.anchor) return;
          this.anchor = pin;
          this.schedule();
        })
        .catch(() => {});
    } else if (ch.canTrim) ch.trimToLatest();
  }

  private older(): void {
    const ch = this.chats;
    if (ch.hasOlder && !ch.loadingOlder) {
      // (The first row keeps its place: the anchor names a message, not a row number.)
      const i = this.info;
      if (i && !this.anchor && i.logKeys.length) this.anchor = { key: i.logKeys[0], off: 0 };
      void ch.loadOlder().catch(() => {});
    }
  }

  private logKey(ev: Ev, now: number): void {
    const list = this.msgs().filter((m) => !m.sys);
    const at = list.findIndex((m) => m.id === this.sel);
    const m = list[at];
    if (!m) {
      this.focus = 'box';
      return;
    }
    const go = (i: number) => {
      const j = Math.max(0, Math.min(list.length - 1, i));
      this.sel = list[j].id;
      this.revealSel = true;
      if (j === 0) this.older();
    };
    if (ev.t === 'key') {
      const page = Math.max(1, Math.floor((this.info?.logH ?? 10) / 3));
      switch (ev.name) {
        case 'up': return go(at - 1);
        case 'down':
          // (The last message of a window further back: the next ones are loaded, the choice stays.)
          if (at === list.length - 1 && this.chats.hasNewer) return this.atBottom();
          if (at === list.length - 1) {
            this.focus = 'box';
            this.anchor = null;
            this.atBottom();
            return;
          }
          return go(at + 1);
        case 'pageup': return go(at - page);
        case 'pagedown': return go(at + page);
        case 'home': return go(0);
        case 'end':
          this.focus = 'box';
          this.anchor = null;
          if (this.chats.hasNewer) void this.chats.loadLatest().catch(() => {});
          return this.atBottom();
        case 'esc':
          // Came here from a search result: back to the results.
          if (this.found) this.backToFound();
          else this.focus = 'box';
          return;
        case 'enter':
          if (ev.solo) this.act('r', m);
          return;
        case 'f1': return this.help();
        default:
          return;
      }
    }
    const l = this.letter(ev);
    if (l === '?') return this.help();
    if (l && LOG_KEYS.includes(l)) return this.act(l, m);
    // On a message with a file: save, open, load. On one that answers another: go there.
    if (l && FILE_KEYS.includes(l) && m.media && !m.deleted) return this.act(l, m);
    if (l === 'q' && m.reply && !m.deleted) return void this.jumpTo(m.reply.id);
    if (l === 'v' && this.readable(m)) return this.read(m, now);
    // Anything else that is typed or pasted is meant for the box.
    if (ev.t === 'text' || ev.t === 'paste') {
      this.focus = 'box';
      this.boxKey(ev, now);
    }
  }

  /** Runs an action on a message and puts the keyboard back in the box. */
  private acted(fn: () => Promise<unknown>, fallback: string): void {
    this.focus = 'box';
    this.run(fn, fallback);
  }

  private canPin(m: Message, x: Contact | undefined): boolean {
    const ch = this.chats;
    return this.core.pinnable(m) && !m.deleted && !m.imported && !m.rmd && !this.frozen(x) && ch.status !== 'removed' && !!x && (ch.isNotes(m.peer) || x.status === 'accepted');
  }

  private canRetry(m: Message, x: Contact | undefined): boolean {
    return m.out && !m.deleted && (this.statusOf(m, x) === 'failed' || (!!m.mem && this.core.unreached(this.counts(m, x)).length > 0));
  }

  private act(key: string, m: Message): void {
    const ch = this.chats;
    const x = this.contact();
    const frozen = this.frozen(x);
    const notes = ch.isNotes(m.peer);
    const no = (why: string) => this.say(why, true);
    switch (key) {
      case 'r':
        if (m.deleted || frozen || m.trash) return no('This message can not be answered.');
        if (this.closedWhy(x)) return no(this.closedWhy(x));
        this.cancelEdit();
        this.reply = ch.quoteOf(m);
        this.focus = 'box';
        return;
      case 'e':
        if (this.attach) return no('A file is waiting to be sent: Enter sends it, Esc cancels.');
        if (!ch.canEdit(m) || frozen) return no(m.out && !m.deleted ? 'Messages can only be edited for an hour.' : 'Only your own messages can be edited.');
        if (notes && !m.media && m.text.length > this.core.NOTE_CUT) return no('A long note is edited on its own page, on your other devices.');
        this.reply = null;
        if (!this.editing) this.boxBeforeEdit = this.box.text;
        this.editing = m;
        this.box = editOf(cleanTyped(m.text));
        this.focus = 'box';
        return;
      // What changes something is done from a question, and the keyboard goes back to the box when it is done:
      // on the messages every letter is a command, so nobody should be left there typing.
      case 'x': {
        if (m.deleted || m.imported || frozen || m.trash || m.rmd) return no('No reactions on this message.');
        const R = this.core.REACTIONS;
        const keys: Record<string, () => void> = {};
        R.forEach((e, i) => (keys[String(i + 1)] = () => this.acted(() => ch.react(m, e as Reaction), 'Could not react.')));
        // My reaction is another emoji (set with /react, or on another device): 0 takes it back.
        const mine = m.reactMe;
        const other = !!mine && !R.includes(mine);
        if (mine && other) keys['0'] = () => this.acted(() => ch.react(m, mine), 'Could not react.');
        const yours = mine ? `   (yours: ${c(mine)}, ${other ? '0' : 'the same number'} takes it back)` : '';
        return this.ask(`React:  ${R.map((e, i) => `${i + 1} ${e}`).join('   ')}${yours}   another emoji: /react and the emoji   any other key: cancel`, keys);
      }
      case 's':
        // The app's own rule (lib/star.ts): not a deleted or view-once message, a line about the chat, a note in the trash, a reminder.
        if (!this.core.canStar(m)) return no(m.deleted ? 'A deleted message can not be starred.' : 'This message can not be starred.');
        return this.acted(() => ch.setStarred(m, !m.starred), 'Could not change it.');
      case 'p': {
        // Pinning shows for the other side too: asked first, and answered with Enter (a letter could be part of a word).
        if (x?.pinMsg?.id === m.id) {
          return this.ask(`Unpin this message${notes ? '' : ' for everyone in this chat'}?  Enter: unpin   any other key: no`, { enter: () => this.acted(() => ch.unpinMessage(m.peer), 'Could not unpin it.') });
        }
        if (!this.canPin(m, x)) return no('This message can not be pinned.');
        return this.ask(`Pin this message${notes ? '' : ' for everyone in this chat'}?  Enter: pin   any other key: no`, { enter: () => this.acted(() => ch.pinMessage(m), 'Could not pin it.') });
      }
      case 't': {
        if (!this.canRetry(m, x)) return no('Only a message that was not sent can be tried again.');
        ch.error = '';
        return this.acted(() => ch.retry(m), 'Send failed.');
      }
      case 'f':
        return this.forward(m);
      case 'c':
        return this.say('Copying: select the text with the mouse, as in any terminal.');
      case 'w':
        return this.saveAsk(m, null);
      case 'o':
        return this.openAsk(m);
      case 'g': {
        const md = m.media;
        if (!md) return;
        if (m.once) return no(ONCE_NO);
        if (md.have) return this.say(md.kind === 'file' ? 'It is on this device: w saves it.' : 'It is on this device: w saves it, o opens it.');
        const st = this.fileState(m, x);
        if (st.canLoad) {
          this.loadAsked.add(md.id);
          return this.run(() => ch.fetchMedia({ ...m, media: { ...md, error: undefined } }), 'Could not load it.');
        }
        // The app's "Get it from my other devices".
        if (st.canAsk) return this.run(() => ch.askDevices(m), 'Could not ask your other devices.');
        return this.say(st.text || 'It is loading.');
      }
      case 'd': {
        // Deleting is answered with Enter: "y" could be the next letter of a word someone is typing.
        if (notes) {
          return this.ask('Move this note to the trash (on all your devices, for 30 days)?  Enter: yes   any other key: no', {
            enter: () => this.acted(() => (m.rmd ? ch.deleteForMe(m) : ch.setNoteTrashed([m.id], true)), 'Delete failed.'),
          });
        }
        const forMe = () => this.acted(() => ch.deleteForMe(m), 'Delete failed.');
        const askMe = () => this.ask('Delete this message here and on your other devices? It stays for the others.  Enter: delete   any other key: no', { enter: forMe });
        if (!ch.canDeleteForAll(m)) return askMe();
        return this.ask('Delete:  m: for me   e: for everyone   any other key: cancel', {
          m: askMe,
          e: () => this.ask('Delete for everyone? It can not be undone.  Enter: delete for everyone   any other key: no', { enter: () => this.acted(() => ch.deleteForEveryone(m), 'Delete failed.') }),
        });
      }
      default:
    }
  }

  // ---------- Received files ----------

  /**
   * Where a message's file is, in the app's own terms (its MediaView): here,
   * loading, waiting for a key, failed, gone from the server, removed here,
   * or asked from my other devices. `text` is what the chat says about it.
   */
  private fileState(m: Message, x: Contact | undefined): { text: string; canLoad: boolean; canAsk: boolean } {
    const md = m.media;
    const ch = this.chats;
    if (!md || md.have) return { text: '', canLoad: false, canAsk: false };
    const removed = !!md.removed;
    const expired = !removed && !m.out && this.core.clockNow() - m.ts > ch.retention;
    const canAsk = !m.deleted && (!!md.error || expired || removed) && ch.multi;
    const asked = !!md.asked && !md.error;
    const accepted = x?.status === 'accepted' || ch.isNotes(m.peer) || !!x?.group;
    const tapped = this.loadAsked.has(md.id);
    // Not loaded because the app's auto-download setting says so, or because the sender is not a contact yet.
    const waiting = !removed && !md.error && !expired && !tapped && (ch.autoOk(md) ? !m.out && !accepted : m.out ? md.uploaded === true : accepted);
    const canLoad = !expired && !removed && ((!m.out && !!md.error) || waiting);
    const ask = canAsk ? ' \u00b7 g: get it from my other devices' : '';
    let text: string;
    if (md.error) text = `${md.error}${canLoad ? ' \u00b7 g tries again' : ''}${ask}`;
    else if (asked) text = 'Asked your other devices\u2026 It loads by itself once one of them that has it opens cha7.';
    else if (removed) text = `Removed from this device${ask}`;
    else if (expired) text = `No longer on the server${ask}`;
    else if (waiting) text = 'Not loaded \u00b7 g loads it';
    else text = 'Loading\u2026';
    return { text, canLoad, canAsk: canAsk && !asked };
  }

  /** The line of a photo, a video, a sound or a file in the chat: what it is, how large, and where it is. */
  private mediaLine(m: Message, x: Contact | undefined): string {
    const md = m.media;
    if (!md) return '';
    const core = this.core;
    const what =
      md.kind === 'image' ? `Photo${md.w && md.h ? ` \u00b7 ${md.w} x ${md.h}` : ''}`
        : md.kind === 'video' ? `Video \u00b7 ${core.fmtDur(md.dur ?? 0)}`
          : md.kind === 'audio' ? (md.fname ? `Audio: ${c(md.fname)}${md.dur ? ` \u00b7 ${core.fmtDur(md.dur)}` : ''}` : `Voice message \u00b7 ${core.fmtDur(md.dur ?? 0)}`)
            // (The name as it would be saved: its real ending is the last thing in it.)
            : `File: ${c(safeName(md.fname ?? ''))}`;
    const st = this.fileState(m, x).text;
    return `[${what} \u00b7 ${size(md.size)}]${st ? ` ${c(st)}` : ''}`;
  }

  /**
   * A message's file as bytes: the one way a received file leaves the sealed
   * database. Never for a view once message, whatever led here (a key on the
   * message, /save, a search result, the pinned message, a quote). The row is
   * read from the database again: what counts is the message as it is now.
   */
  private async fileBytes(m: Message): Promise<{ row: Message; bytes: Uint8Array }> {
    if (m.once) throw new FileError(ONCE_NO);
    const row = await this.core.getMessage(m.peer, m.id);
    if (!row || row.deleted || !row.media) throw new FileError('That message has no file any more.');
    if (row.once) throw new FileError(ONCE_NO);
    if (!row.media.have) throw new FileError('The file is not on this device.');
    const blob = await this.core.getMedia(row.media.id);
    if (!blob) throw new FileError('The file is no longer on this device.');
    return { row, bytes: new Uint8Array(await blob.arrayBuffer()) };
  }

  /** The name a file is saved under: a file's own (made safe later), else one that says what it is and when it was sent. */
  private saveName(m: Message, bytes: Uint8Array): string {
    const md = m.media;
    if (md?.kind === 'file') return md.fname || 'file';
    const noun = md?.kind === 'image' ? 'photo' : md?.kind === 'video' ? 'video' : md?.fname ? 'audio' : 'voice';
    // (The ending is the one that fits the bytes, whatever type the sender claimed.)
    return `cha7-${noun}-${stamp(m.ts)}.${sniff(bytes)?.ext ?? 'bin'}`;
  }

  private saveAsk(m: Message, target: SaveTarget | null): void {
    const f = this.hooks.files;
    if (!f) return this.say('Files can not be saved here.', true);
    if (m.once) return this.say(ONCE_NO, true);
    if (m.media && !m.media.have) return this.say(`The file is not on this device. ${this.fileState(m, this.contact()).text}`, true);
    this.run(async () => {
      const { row, bytes } = await this.fileBytes(m);
      const dir = target?.dir ?? f.downloads();
      const name = safeName(target?.name ?? this.saveName(row, bytes));
      this.ask(`Save ${shownName(name, 48)} (${size(bytes.length)}) in ${dir}? The saved copy is not encrypted${row.exp ? ', and it stays when the message disappears' : ''}.  Enter: save   any other key: no`, {
        enter: () =>
          this.acted(async () => {
            const now = await this.fileBytes(row);
            const saved = saveBytes(dir, name, now.bytes);
            this.say(`Saved: ${saved.path}  (a plain copy, not encrypted${saved.marked === false ? '; it could not be marked as a download' : ''})`, false, PATH_MS);
          }, 'Could not save it.'),
      });
    }, 'Could not save it.');
  }

  private openAsk(m: Message): void {
    const f = this.hooks.files;
    const opened = this.opened;
    if (!f || !opened) return this.say('Files can not be opened here.', true);
    if (m.once) return this.say(ONCE_NO, true);
    if (m.media && !m.media.have) return this.say(`The file is not on this device. ${this.fileState(m, this.contact()).text}`, true);
    /** What the file is, by its own bytes. Throws for everything that is not a photo, a video or a sound. */
    const kindOf = (bytes: Uint8Array) => {
      const k = sniff(bytes);
      if (!k) throw new FileError('Only photos, videos and sound are opened from here, and by its content this file is none of them. It can be saved: w.');
      if (k.kind === 'image') {
        const s = this.core.imageSize(bytes);
        if (!s || this.core.tooManyPixels(s)) throw new FileError(`${this.core.HUGE_SHOWN}: this picture is not opened from here. It can be saved: w.`);
      }
      return k;
    };
    this.run(async () => {
      const { row, bytes } = await this.fileBytes(m);
      const k = kindOf(bytes);
      const noun = k.kind === 'image' ? 'photo' : k.kind === 'audio' ? 'sound' : 'video';
      this.ask(`Open this ${noun} with your computer's own program for it? A readable copy is put in ${f.openDir} and deleted when cha7 ends${row.exp ? ' or the message disappears' : ''}.  Enter: open   any other key: no`, {
        enter: () =>
          this.acted(async () => {
            const now = await this.fileBytes(row);
            const kind = kindOf(now.bytes);
            const key = `${row.peer} ${row.id}`;
            // (Its name is ours, its ending the one that fits the bytes: nothing the sender wrote reaches the program that is started.)
            const file = opened.put(key, kind.kind, kind.ext, now.bytes);
            this.openedOf.set(key, { peer: row.peer, id: row.id, ...(row.exp ? { exp: row.exp } : {}) });
            this.planSweep();
            const cmd = openCommand(file);
            f.start(cmd.cmd, cmd.args, () => {
              this.say(`No program could be started to open it. The copy is ${file} until cha7 ends.`, true, PATH_MS);
              this.schedule();
            });
            this.say(`Opened a copy: ${file}  (not encrypted; deleted when cha7 ends)`, false, PATH_MS);
          }, 'Could not open it.'),
      });
    }, 'Could not open it.');
  }

  /** When to look at the copies again: when the next of their messages disappears, or soon if one could not be deleted. */
  private planSweep(retry = false): void {
    const times = [...this.openedOf.values()].map((o) => o.exp).filter((t): t is number => !!t).map((t) => t + 1000);
    if (retry) times.push(this.hooks.now() + 5000);
    this.sweepAt = times.length ? Math.max(this.hooks.now() + 500, Math.min(...times)) : null;
  }

  /** Deletes the copy of every message that is gone: deleted (by anyone), disappeared, or no longer a file. */
  private sweep(): void {
    const opened = this.opened;
    this.sweepAt = null;
    if (!opened || this.sweeping || !this.openedOf.size) return;
    this.sweeping = true;
    void (async () => {
      let stuck = false;
      for (const [key, o] of [...this.openedOf]) {
        let gone = false;
        try {
          const row = await this.core.getMessage(o.peer, o.id);
          gone = !row || !!row.deleted || !row.media || !!row.once || (!!row.exp && row.exp <= this.core.clockNow());
        } catch {
          // The database could not be asked (it is closing): the end of the program deletes the copy.
          continue;
        }
        if (!gone) continue;
        if (opened.drop(key)) this.openedOf.delete(key);
        else stuck = true;
      }
      this.sweeping = false;
      if (this.stopped) return;
      this.planSweep(stuck);
      this.arm();
    })();
  }

  // ---------- Sending a file ----------

  private fileCmd(raw: string, pub: string): void {
    const ch = this.chats;
    const mb = (n: number): string => (n / 1048576).toFixed(1);
    const parts = splitPaths(raw);
    const most = this.core.MAX_ALBUM;
    /** Reads one file and says what it goes as. With several, an error names the file it is about. */
    const readOne = async (file: string): Promise<WaitingFile> => {
      const about = parts.length > 1 ? `${shownName(safeName(path.basename(file)), 40)}: ` : '';
      const tooLarge = (n: number): FileError => new FileError(`${about}Files can be at most ${Math.round(ch.maxFile / 1048576)} MB here (this one is ${mb(n)} MB).`);
      let st: fs.Stats;
      try {
        st = await fs.promises.stat(file);
      } catch {
        throw new FileError(`There is no file ${file}.`);
      }
      if (st.isDirectory()) throw new FileError(`${about}That is a folder. Type the path of a file.`);
      if (!st.isFile()) throw new FileError(`${about}That is not a file.`);
      if (st.size === 0) throw new FileError(`${about}That file is empty.`);
      if (st.size > ch.maxFile) throw tooLarge(st.size);
      // Read once: these bytes are what is looked at, shown in the question, and sent.
      let bytes: Uint8Array;
      try {
        bytes = new Uint8Array(await fs.promises.readFile(file));
      } catch {
        throw new FileError(`The file ${file} can not be read.`);
      }
      const plan = planFile(bytes, path.basename(file), this.core.MAX_IMAGE_PIXELS);
      if (plan.bytes.length > ch.maxFile) throw tooLarge(plan.bytes.length);
      if (bytes.length !== st.size) throw new FileError(`${about}The file changed while it was read. Nothing was sent.`);
      return { plan, name: path.basename(file), file, size: st.size, mtime: st.mtimeMs };
    };
    this.run(async () => {
      if (parts.length > most) throw new FileError(`At most ${most} files at a time (these are ${parts.length}).`);
      const items: WaitingFile[] = [];
      let sum = 0;
      for (const p of parts) {
        const file = typedPath(p);
        if (items.some((i) => i.file === file)) continue;
        const it = await readOne(file);
        sum += it.plan.bytes.length;
        if (sum > FILES_MAX_BYTES) throw new FileError(`Together these files are too large: at most ${FILES_MAX_BYTES / 1048576} MB at a time.`);
        items.push(it);
      }
      if (this.open !== pub) return;
      const wait = () => {
        if (this.open !== pub) return;
        this.cancelEdit();
        this.attach = { pub, items, at: this.hooks.now() };
        this.focus = 'box';
      };
      // A picture, a film or a sound that can not be cleaned: never sent as it is without a clear yes.
      const dirty = items.filter((i) => i.plan.as === 'file' && i.plan.ask);
      const why = (i: WaitingFile): string => (i.plan.as === 'file' ? i.plan.why : '');
      if (!dirty.length) return wait();
      if (items.length === 1) {
        return this.ask(`${why(dirty[0])} Send it as a plain file, as it is? Hidden data such as the place it was taken may be inside.  y: yes, as a plain file   any other key: no`, { y: wait });
      }
      const names = dirty.slice(0, 3).map((i) => shownName(safeName(i.name), 32)).join(', ') + (dirty.length > 3 ? ` and ${dirty.length - 3} more` : '');
      this.ask(`${dirty.length} of these ${items.length} files can not be cleaned of hidden data: ${names}. Send ${dirty.length === 1 ? 'it' : 'them'} as plain files, as they are? The place they were taken may be inside.  y: yes   any other key: no, send nothing`, { y: wait });
    }, 'Could not read the file.');
  }

  /** The line above the box while files wait: what goes, how large, to whom, and what goes with it. */
  private attachHead(a: Waiting, title: string): string {
    const end = 'Type a caption if you like \u00b7 Enter sends \u00b7 Esc cancels';
    if (a.items.length > 1) {
      const total = a.items.reduce((n, i) => n + i.plan.bytes.length, 0);
      const names = a.items.map((i) => `${shownName(i.plan.as === 'file' ? this.core.cleanFileName(i.name) : safeName(i.name), 24)} (${i.plan.as === 'audio' ? 'sound' : i.plan.as})`).join(', ');
      const n = a.items.filter((i) => i.plan.as === 'file').length;
      // (What matters first: there is room for three rows, and many names fill them.)
      const plain = n ? `${n} go${n === 1 ? 'es' : ''} as plain file${n === 1 ? '' : 's'} under ${n === 1 ? 'its name' : 'their names'}. ${HIDDEN_NOTE} ` : '';
      const clean = n < a.items.length ? 'Photos and sounds go without hidden data and names. ' : '';
      return `Send to ${title}: ${a.items.length} files \u00b7 ${size(total)}. ${plain}${clean}Enter sends \u00b7 Esc cancels \u00b7 ${names}`;
    }
    const it = a.items[0];
    const p = it.plan;
    const what =
      p.as === 'photo' ? `photo ${shownName(safeName(it.name), 32)} \u00b7 ${p.w} x ${p.h} \u00b7 ${size(p.bytes.length)} \u00b7 ${p.note} \u00b7 its name is not sent`
        : p.as === 'audio' ? `sound ${shownName(safeName(it.name), 32)} \u00b7 ${this.core.fmtDur(p.dur)} \u00b7 ${size(p.bytes.length)} \u00b7 ${p.note} \u00b7 its name is not sent`
          : `file ${shownName(this.core.cleanFileName(it.name), 40)} \u00b7 ${size(p.bytes.length)} \u00b7 sent under this name. ${HIDDEN_NOTE}`;
    return `Send to ${title}: ${what}  \u00b7  ${end}`;
  }

  private sendAttach(now: number): void {
    const a = this.attach;
    const x = this.contact();
    if (!a) return;
    const pub = a.pub;
    const raw = this.box.text;
    const ch = this.chats;
    const many = a.items.length > 1;
    if (raw.startsWith('/') && !raw.startsWith('//')) {
      this.say(`${many ? 'Files are' : 'A file is'} waiting to be sent: Enter sends ${many ? 'them' : 'it'}, Esc cancels. (A caption that starts with / : type // instead.)`, true);
      return;
    }
    // (An Enter in the rhythm of the one that ended "/file …" sends nothing.)
    if (now - a.at < ASK_ENTER_MS) return;
    const closed = this.closedWhy(x);
    if (closed || !x || this.open !== pub) {
      this.say(closed || 'This chat is not on this device.', true);
      return;
    }
    const caption = (raw.startsWith('//') ? raw.slice(1) : raw).trim();
    const reply = this.reply ?? undefined;
    const g = x.group;
    const named = g && caption
      ? this.core.mentionsIn(
          caption,
          this.core.activeMembers(g).filter((p) => p !== this.me).map((p) => ({ pub: p, names: [ch.memberOwnName(p, pub), ch.memberName(p, pub)].filter(Boolean) })),
        )
      : undefined;
    ch.error = '';
    this.attach = null;
    this.box = EMPTY;
    this.reply = null;
    this.anchor = null;
    this.freshFrom = null;
    this.line = null;
    this.draftAt = null;
    void this.core.kvDel('draft:' + pub).catch(() => {});
    this.run(async () => {
      /** The caption has gone out with a file: it does not come back into the box. */
      let gone = false;
      try {
        // The files as they are now must be the ones that were read: one that changed or went since, and none is sent.
        for (const it of a.items) {
          const which = many ? `${shownName(safeName(it.name), 40)}: ` : '';
          let st: fs.Stats;
          try {
            st = await fs.promises.stat(it.file);
          } catch {
            throw new FileError(`${which}The file is no longer where it was. Nothing was sent.`);
          }
          if (st.size !== it.size || st.mtimeMs !== it.mtime) throw new FileError(`${which}The file was changed after you chose it. Nothing was sent: choose it again with /file.`);
        }
        const core = this.core;
        const what = (it: WaitingFile): Attachment => {
          const p = it.plan;
          const data = (type: string): Blob => new Blob([p.bytes as Uint8Array<ArrayBuffer>], { type });
          return p.as === 'photo' ? { kind: 'image', data: data(p.mime), mime: p.mime, w: p.w, h: p.h }
            : p.as === 'audio' ? { kind: 'audio', data: data(p.mime), mime: p.mime, dur: p.dur, fname: 'Audio' }
              : { kind: 'file', data: data(core.FILE_MIME), mime: core.FILE_MIME, fname: core.cleanFileName(it.name) };
        };
        // The app's own way out: its limits and checks, its upload, its queue and its retry. As there, the photos go first,
        // as one album, then the rest one by one; the caption and the quote go with the very first of them.
        const photos = a.items.filter((i) => i.plan.as === 'photo');
        const rest = photos.length > 1 ? a.items.filter((i) => i.plan.as !== 'photo') : [...photos, ...a.items.filter((i) => i.plan.as !== 'photo')];
        if (photos.length > 1) {
          const before = new Set(ch.messages.map((m) => m.id));
          try {
            await ch.sendAlbum(pub, photos.map(what), caption, reply, named);
            gone = true;
          } catch (e) {
            // (Broken off after the first photo: the caption went with that one.)
            gone = this.open === pub && ch.messages.some((m) => m.out && !before.has(m.id));
            throw e;
          }
        }
        for (const it of rest) {
          await ch.sendMedia(pub, what(it), gone ? '' : caption, gone ? undefined : reply, false, gone ? undefined : named, false);
          gone = true;
        }
      } catch (e) {
        // Not sent: the caption comes back, where it was typed.
        if (!gone && this.open === pub && !this.box.text && !this.editing && raw) {
          this.box = editOf(raw);
          this.touchDraft();
        }
        throw e;
      }
    }, 'Send failed.');
  }

  // ---------- Search ----------

  /** The text around the words that were found, with the hit in [brackets]: the app's own rule for the line of a hit. */
  private hitText(m: Message, q: string): string {
    if (this.chats.hidePreviews) return 'Message';
    const core = this.core;
    const tag = core.tagQuery(q);
    const needle = tag === null ? q : `#${tag}`;
    const mark = (text: string): string => {
      const t = c(text);
      const i = t.toLowerCase().indexOf(needle);
      return i < 0 ? t : `${t.slice(0, i)}[${t.slice(i, i + needle.length)}]${t.slice(i + needle.length)}`;
    };
    const raw = m.text ?? '';
    const i = raw.toLowerCase().indexOf(needle);
    if (i < 0 && !raw) return m.card ? `Contact: ${mark(m.card.name)}` : m.media?.fname ? `File: ${mark(m.media.fname)}` : 'Message';
    // Only the part around the hit is read (a note can be very long).
    const from = Math.max(0, i - 80);
    const piece = core.plainText(raw.slice(from, from + 500)).replace(/\s+/g, ' ').trim();
    const j = piece.toLowerCase().indexOf(needle);
    const start = j > 40 ? j - 30 : 0;
    const head = m.media?.kind === 'file' && m.media.fname && i < 0 ? `${mark(m.media.fname)}: ` : '';
    return `${head}${from > 0 || start > 0 ? '\u2026' : ''}${mark(piece.slice(start, start + 140))}`;
  }

  /**
   * Searches the stored messages of one chat or of all chats with the app's
   * own search (db.ts `searchAll`, the rules of `searchHit`: text, captions,
   * names of files and of shared contacts; never view once, deleted or
   * trashed ones). Results show as they are found; a new search ends the one
   * that is running. Looking at results marks nothing as read.
   */
  private find(words: string, scope: string | null): void {
    this.flash = null;
    const q = words.trim();
    if ([...q].length < FIND_MIN) {
      this.say('Type at least two letters to search for.', true);
      return;
    }
    const ch = this.chats;
    const run = ++this.findRun;
    const back = this.found?.back ?? { open: this.open, focus: this.open && this.focus !== 'list' ? ('box' as const) : ('list' as const) };
    // The chats on this device (not a group that still waits for my Join: nothing of it is shown).
    const byPub = new Map(ch.contacts.filter((x) => !x.group?.invite).map((x) => [x.pub, x] as const));
    const f: Found = { q, scope, hits: [], sel: 0, top: 0, busy: true, full: false, shown: true, back };
    this.found = f;
    const now = this.hooks.now();
    const low = q.toLowerCase();
    const limit = this.core.SEARCH_ALL_MAX;
    void this.core
      .searchAll(
        q,
        (m) => {
          if (run !== this.findRun) return false;
          const x = byPub.get(m.peer);
          if (!x) return true;
          const who = m.out ? 'You' : x.group && m.from ? c(ch.memberName(m.from, x.pub)) || '(no name)' : '';
          const where = scope ? [] : [(x.group ? '# ' : '') + c(this.name(x))];
          f.hits.push({ peer: m.peer, id: m.id, text: `${[...where, ...(who ? [who] : []), c(when(m.ts, now))].join(' \u00b7 ')}  ${this.hitText(m, low)}` });
          this.schedule();
          return true;
        },
        limit,
        (peer) => (scope ? peer === scope : byPub.has(peer)),
      )
      .catch(() => 0)
      .then((n) => {
        if (run !== this.findRun) return;
        f.busy = false;
        f.full = n >= limit;
        this.schedule();
      });
  }

  /**
   * The starred messages of one chat, or of all, as a list like the results of
   * a search: Enter opens the chat at the message, Esc comes back. Read
   * through the database's own index of stars. `keep`: the row chosen before.
   */
  private starred(scope: string | null, keep?: Found): void {
    const ch = this.chats;
    const run = ++this.findRun;
    const back = this.found?.back ?? { open: this.open, focus: this.open && this.focus !== 'list' ? ('box' as const) : ('list' as const) };
    const byPub = new Map(ch.contacts.filter((x) => !x.group?.invite).map((x) => [x.pub, x] as const));
    const f: Found = { q: '', stars: true, scope, hits: [], sel: 0, top: 0, busy: true, full: false, shown: true, back };
    this.found = f;
    const now = this.hooks.now();
    const limit = this.core.STARRED_MAX;
    void this.core
      .listStarredAll(limit, (peer) => (scope ? peer === scope : byPub.has(peer)))
      .then((ms) => {
        if (run !== this.findRun) return;
        f.hits = ms.filter((m) => byPub.has(m.peer)).map((m) => {
          const x = byPub.get(m.peer) as Contact;
          const who = m.out ? 'You' : x.group && m.from ? c(ch.memberName(m.from, x.pub)) || '(no name)' : '';
          const where = scope ? [] : [(x.group ? '# ' : '') + c(this.name(x))];
          const line = ch.hidePreviews ? 'Message' : c(this.core.preview(m)).replace(/\s+/g, ' ');
          return { peer: m.peer, id: m.id, text: `${[...where, ...(who ? [who] : []), c(when(m.ts, now))].join(' \u00b7 ')}  ${line}` };
        });
        f.full = ms.length >= limit;
        if (keep) {
          const was = keep.hits[keep.sel];
          const i = was ? f.hits.findIndex((h) => h.peer === was.peer && h.id === was.id) : -1;
          f.sel = i >= 0 ? i : Math.max(0, Math.min(f.hits.length - 1, keep.sel));
          f.top = Math.min(keep.top, f.sel);
        }
      })
      .catch(() => this.say('Could not read the starred messages.', true))
      .then(() => {
        if (run !== this.findRun) return;
        f.busy = false;
        this.schedule();
      });
  }

  /** From a result's chat back to the list it was picked from. (A star may have been taken off meanwhile: that list is read again.) */
  private backToFound(): void {
    const f = this.found;
    if (!f) return;
    if (f.stars) this.starred(f.scope, f);
    else f.shown = true;
  }

  private foundOverlay(): Page | null {
    const f = this.found;
    if (!f?.shown) return null;
    const x = f.scope ? this.contact(f.scope) : undefined;
    const where = f.scope ? (x ? c(this.name(x)) : 'this chat') : 'all chats';
    const n = f.hits.length;
    const count = f.busy ? `${n} so far, searching\u2026` : n ? `${n} found${f.full ? ' (the newest; there are more)' : ''}, newest first` : 'nothing found';
    const lines = n ? f.hits.map((h, i) => (i === f.sel ? '> ' : '  ') + h.text) : [f.busy ? '  Searching\u2026' : '  No message has these words. (View once and deleted messages are never searched.)'];
    if (f.stars) {
      const many = f.busy ? '' : n ? ` \u00b7 ${n}${f.full ? ' (the newest; there are more)' : ''}, newest first` : '';
      return { title: `Starred in ${where}${many}`, lines: n ? lines : [f.busy ? '  Loading\u2026' : '  Nothing is starred here. s on a message stars it.'], top: f.top, ...(n ? { sel: f.sel } : {}) };
    }
    return { title: `Search in ${where}: ${c(f.q)} \u00b7 ${count}`, lines, top: f.top, ...(n ? { sel: f.sel } : {}) };
  }

  private foundKey(ev: Ev, now: number): void {
    const f = this.found;
    if (!f || ev.t !== 'key') return;
    const h = Math.max(1, this.info?.overlayH ?? 10);
    const go = (i: number) => {
      f.sel = Math.max(0, Math.min(f.hits.length - 1, i));
      if (f.sel < f.top) f.top = f.sel;
      else if (f.sel >= f.top + h) f.top = f.sel - h + 1;
    };
    switch (ev.name) {
      case 'up': return go(f.sel - 1);
      case 'down': return go(f.sel + 1);
      case 'pageup': return go(f.sel - (h - 1));
      case 'pagedown': return go(f.sel + (h - 1));
      case 'home': return go(0);
      case 'end': return go(f.hits.length - 1);
      case 'esc': return this.closeFound(now);
      case 'enter': {
        const hit = f.hits[f.sel];
        if (!ev.solo || !hit) return;
        f.shown = false;
        return this.goTo(hit.peer, hit.id, now);
      }
      default:
    }
  }

  /** Puts the results away and goes back to where the search was started. */
  private closeFound(now: number): void {
    const f = this.found;
    if (!f) return;
    this.found = null;
    this.findRun++;
    this.jump = null;
    const b = f.back;
    const there = b.open !== null && this.chats.contacts.some((x) => x.pub === b.open);
    if (b.open !== this.open) {
      if (there && b.open) this.openChat(b.open, now);
      else this.leaveChat();
    } else if (this.open && this.chats.hasNewer) {
      // The same chat, but at a message far back: its newest messages again.
      this.anchor = null;
      this.sel = null;
      void this.chats.loadLatest().catch(() => {});
    }
    this.focus = this.open ? b.focus : 'list';
  }

  // ---------- Pages over the chats: a list to pick from, a line to type in, one message to read ----------

  private pickKey(ev: Ev, p: Picker, now: number): void {
    if (p.busy) return;
    if (ev.t === 'key' && ev.name === 'esc') {
      this.picker = null;
      return;
    }
    if (ev.t === 'key' && ev.name === 'enter') {
      // (An Enter of a paste, or in the rhythm of the one that brought the list up, picks nothing.)
      if (!ev.solo || now - p.at < ASK_ENTER_MS) return;
      const keys = p.chosen();
      if (keys.length) p.o.pick(keys);
      return;
    }
    if (p.handle(ev, this.info?.overlayH ?? 10) === 'full') this.say(`At most ${p.o.max}.`, true);
  }

  private formKey(ev: Ev, f: Form, now: number): void {
    if (f.busy) return;
    if (ev.t === 'key' && ev.name === 'esc') return this.closeForm();
    if (ev.t === 'key' && ev.name === 'enter' && ev.solo) {
      if (now - f.at < ASK_ENTER_MS) return;
      f.busy = true;
      this.run(async () => {
        try {
          await f.o.submit(f.edit.text);
          // (Unless it led on to another line.)
          if (this.form === f) this.form = null;
        } finally {
          f.busy = false;
        }
      }, 'That did not work.');
      return;
    }
    f.handle(ev, this.info?.boxW ?? 40);
  }

  /** The commands that need no open chat. False: not run, what was typed stays. */
  private anywhere(name: string, rest: string): boolean {
    switch (name) {
      case 'scheduled':
        this.scheduledList();
        return true;
      case 'reminders':
        this.remindersList();
        return true;
      case 'add':
        return this.addContact(rest);
      case 'group':
        this.newGroup(rest);
        return true;
      case 'sound': {
        const arg = rest.toLowerCase();
        const what = (on: boolean): string => (on ? 'Sound: on. A new message makes the terminal\'s short sound while nobody looks at the chat, not in muted chats. Kept on this device.' : 'Sound: off. Kept on this device.');
        if (!arg) {
          this.say(`${what(this.sound)}  Change: /sound on, /sound off.`);
          return true;
        }
        if (arg !== 'on' && arg !== 'off') {
          this.say('Type /sound on or /sound off.', true);
          return false;
        }
        this.run(async () => {
          await this.core.kvSet(SOUND_KEY, arg === 'on');
          this.sound = arg === 'on';
          this.say(what(this.sound));
          // (Once, to hear what it is, and whether this terminal makes one at all.)
          if (this.sound) this.painter.bell();
        }, 'Could not change it.');
        return true;
      }
      default:
        return false;
    }
  }

  // ---------- Forward ----------

  private canForward(m: Message): boolean {
    return !m.deleted && !m.sys && !m.once && !m.loc && !(m.media && !m.media.have) && !!(m.text || m.media || m.card);
  }

  private forward(m: Message): void {
    if (m.media && !m.media.have && !m.deleted && !m.once) return this.say(`The file is not on this device. ${this.fileState(m, this.contact()).text}`, true);
    if (!this.canForward(m)) return this.say('This message can not be forwarded.', true);
    const ch = this.chats;
    const most = this.core.MAX_FORWARD_CHATS;
    this.pickFrom({
      title: `Forward to \u00b7 up to ${most} chats \u00b7 who wrote it is not sent along`,
      rows: () =>
        ch.contacts
          .filter((x) => this.core.takesFiles(x))
          .sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || b.lastTs - a.lastTs)
          .map((x) => ({ key: x.pub, text: (x.group ? '# ' : '') + c(this.name(x)) })),
      max: most,
      empty: 'No chat to forward to.',
      hint: 'Up/Down choose \u00b7 Tab ticks \u00b7 letters find a chat \u00b7 Enter goes on \u00b7 Esc cancels',
      pick: (pubs) => {
        this.picker = null;
        const names = pubs.map((p) => this.contact(p)).filter((x): x is Contact => !!x).map((x) => c(this.name(x))).join(', ');
        this.ask(`Forward this message to ${names}?  Enter: forward   any other key: no`, {
          enter: () =>
            this.acted(async () => {
              // (As it is now: one that was deleted or has disappeared meanwhile goes nowhere.)
              const row = await this.core.getMessage(m.peer, m.id);
              if (!row || !this.canForward(row) || (row.exp && row.exp <= this.core.clockNow())) throw new Error('That message is no longer here. Nothing was forwarded.');
              const { sent } = await ch.forwardMany([row], pubs);
              if (!sent) throw new Error('Nothing was forwarded.');
              this.say(`Forwarded to ${names}.`);
            }, 'Forward failed.'),
        });
      },
    });
  }

  // ---------- Send later, reminders ----------

  /** A time that was typed, if one can be set for it; else what is wrong is said, and null. */
  private timeOf(text: string, what: 'later' | 'remind'): number | null {
    try {
      return this.timeFor(text, what);
    } catch (e) {
      this.say(`${(e as Error).message}${text ? '' : ` After /${what}.`}`, true);
      return null;
    }
  }

  private timeFor(text: string, what: 'later' | 'remind'): number {
    const core = this.core;
    const now = core.clockNow();
    const at = text ? core.parseWhen(text, now) : null;
    if (at === null) throw new Error(`Type a time such as ${TIME_EXAMPLES}.`);
    if (!(what === 'later' ? core.laterOk(at, now) : core.remindOk(at, now))) {
      throw new Error(at > now + 3600_000 ? (what === 'later' ? core.LATER_TOO_FAR : core.REMIND_TOO_FAR) : 'That time has passed, or is less than a minute away.');
    }
    return at;
  }

  /** The line a message for later is typed in. Nothing of it can be sent at once by mistake: Enter there schedules. */
  private writeLater(x: Contact, at: number): void {
    const ch = this.chats;
    const pub = x.pub;
    const reply = this.reply ?? undefined;
    this.askLine({
      title: `To ${c(this.name(x))} \u00b7 sent ${this.core.whenText(at, this.core.clockNow())}`,
      lines: [
        '', ...(reply ? [`As a reply to ${this.quoteLine(reply, x)}`] : []),
        'Your server keeps it, encrypted, and sends it at that time, also when this computer is off.', '/scheduled lists it: change it, send it now, delete it.',
      ],
      multi: true,
      pub,
      hint: 'Enter schedules it \u00b7 Ctrl+J new line \u00b7 Esc cancels (the text goes to the message box)',
      submit: async (text) => {
        if (!text.trim()) throw new Error('Type the message first, or Esc cancels.');
        // (As the chat is now: removed or blocked on another device, and nothing goes there.)
        const y = this.contact(pub);
        const closed = this.closedWhy(y);
        if (closed || !y || !ch.canSchedule(y)) throw new Error(closed || 'That chat is no longer here.');
        const set = await ch.sendLater(pub, text, at, reply);
        if (this.open === pub && this.reply === reply) this.reply = null;
        this.say(`Scheduled: it is sent ${this.core.whenText(set, this.core.clockNow())}. /scheduled lists it.`);
      },
      cancel: (text) => this.keepText(pub, text),
    });
  }

  private scheduledList(): void {
    const ch = this.chats;
    const core = this.core;
    this.pickFrom({
      title: 'Scheduled messages',
      rows: () =>
        ch.scheduled.map((it): PickRow => {
          const x = this.contact(it.peer);
          return { key: it.id, text: `${core.whenText(it.at, core.clockNow())} \u00b7 ${x ? c(this.name(x)) : '(no name)'}  ${ch.hidePreviews ? 'Message' : c(core.plainText((it.msg?.text ?? '').slice(0, 500))).replace(/\s+/g, ' ')}` };
        }),
      max: 1,
      empty: 'Nothing is scheduled. /later and a time, in a chat, writes a message for later.',
      hint: 'Up/Down choose \u00b7 Enter: send now, change or delete \u00b7 Esc closes',
      pick: ([id]) => {
        const it = ch.scheduled.find((y) => y.id === id);
        if (!it?.msg) return;
        const text = it.msg.text;
        const x = this.contact(it.peer);
        const to = x ? c(this.name(x)) : '(no name)';
        const at = core.whenText(it.at, core.clockNow());
        this.ask(`The message to ${to}, ${at}:  s: send it now   e: change the text   t: change the time   d: delete it   any other key: nothing`, {
          s: () =>
            this.ask(`Send it to ${to} now?  Enter: send   any other key: no`, {
              enter: () =>
                this.run(async () => {
                  if (!ch.scheduled.some((y) => y.id === id)) throw new Error('It is no longer scheduled: it was sent or deleted already.');
                  await ch.sendLaterNow(id);
                  this.say(`Sent to ${to}.`);
                }, 'Could not send it.'),
            }),
          d: () =>
            this.ask(`Delete the message to ${to}? It is not sent then.  Enter: delete   any other key: no`, {
              enter: () =>
                this.run(async () => {
                  this.say((await ch.cancelLater(id)) ? 'Deleted: it will not be sent.' : 'Too late: it was sent already.');
                }, 'Could not delete it.'),
            }),
          e: () =>
            this.askLine({
              title: `To ${to} \u00b7 sent ${at} \u00b7 new text`,
              lines: [],
              text,
              multi: true,
              hint: 'Enter saves \u00b7 Ctrl+J new line \u00b7 Esc cancels, the message stays as it was',
              submit: async (t) => {
                await ch.changeLater(id, { text: t });
                this.say('Changed.');
              },
            }),
          t: () => this.newTime(`To ${to} \u00b7 now ${at} \u00b7 new time`, 'later', (when) => ch.changeLater(id, { minute: when })),
        });
      },
    });
  }

  /** The line a new time is typed in. */
  private newTime(title: string, what: 'later' | 'remind', set: (at: number) => Promise<number>): void {
    this.askLine({
      title,
      lines: ['', `Such as ${TIME_EXAMPLES}.`],
      hint: 'Enter sets it \u00b7 Esc cancels, the time stays as it was',
      submit: async (t) => {
        const at = await set(this.timeFor(t.trim(), what));
        this.say(`Set for ${this.core.whenText(at, this.core.clockNow())}.`);
      },
    });
  }

  private async putReminder(peer: string, id: string, at: number): Promise<number> {
    const q = await this.chats.quoteFor(peer, id);
    if (!q) throw new Error('That message is no longer here.');
    return this.chats.setReminder({ peer, id }, q, at);
  }

  private setReminder(peer: string, id: string, at: number): void {
    this.run(async () => {
      const set = await this.putReminder(peer, id, at);
      this.say(`Reminder set for ${this.core.whenText(set, this.core.clockNow())}. It comes to your notes, on all your devices.`);
    }, 'Could not set the reminder.');
  }

  private remindersList(): void {
    const ch = this.chats;
    const core = this.core;
    const key = (x: { peer: string; id: string }): string => `${x.peer} ${x.id}`;
    /** What each reminder is about, once it is read. */
    const about = new Map<string, string>();
    const read = async () => {
      for (const l of await ch.reminderLines()) about.set(key(l.r), `${l.chat ? `${c(l.chat)}  ` : ''}${ch.hidePreviews ? 'Message' : c(l.line).replace(/\s+/g, ' ')}`);
      this.schedule();
    };
    this.pickFrom({
      title: 'Reminders',
      rows: () => ch.reminders.map((x): PickRow => ({ key: key(x), text: `${core.whenText(x.at, core.clockNow())} \u00b7 ${about.get(key(x)) ?? '\u2026'}` })),
      max: 1,
      empty: 'No reminder is set. Choose a message (Up from the box) and type /remind and a time.',
      hint: 'Up/Down choose \u00b7 Enter: go to the message, change or remove \u00b7 Esc closes',
      pick: ([k]) => {
        const x = ch.reminders.find((y) => key(y) === k);
        if (!x) return;
        const at = core.whenText(x.at, core.clockNow());
        this.ask(`Reminder ${at}:  o: go to the message   t: change the time   r: remove the reminder   any other key: nothing`, {
          o: () => {
            this.picker = null;
            this.found = null;
            this.findRun++;
            if (!this.contact(x.peer)) return this.say('That chat is no longer here.', true);
            this.goTo(x.peer, x.id, this.hooks.now());
          },
          t: () => this.newTime(`Reminder \u00b7 now ${at} \u00b7 new time`, 'remind', (when) => this.putReminder(x.peer, x.id, when)),
          r: () =>
            this.ask(`Remove the reminder ${at}?  Enter: remove   any other key: no`, {
              enter: () =>
                this.run(async () => {
                  await ch.removeReminder(x.peer, x.id);
                  this.say('The reminder is removed.');
                }, 'Could not remove the reminder.'),
            }),
        });
      },
    });
    void read().catch(() => {});
  }

  // ---------- Contacts and groups ----------

  private addContact(link: string): boolean {
    if (!link) {
      this.askLine({
        title: 'Add a contact \u00b7 their cha7 link',
        lines: ['', 'They find it in cha7 under Settings, "My contact link" (it holds "#c="). Paste it here.'],
        hint: 'Enter goes on \u00b7 Esc cancels',
        submit: (t) => this.nameContact(this.linkOf(t)),
      });
      return true;
    }
    try {
      this.nameContact(this.linkOf(link));
      return true;
    } catch (e) {
      this.say((e as Error).message, true);
      return false;
    }
  }

  private linkOf(text: string): { pub: string; name: string; home: string; key: string } {
    const p = this.core.contactLink(text);
    if (!p) throw new Error("That doesn't look like a cha7 contact link.");
    return { ...p, key: '' };
  }

  /** The second step: the name they are shown under. Enter adds them and opens the chat. */
  private nameContact(p: { pub: string; name: string; home: string; key: string }, shared = false): void {
    if (p.pub === this.me) throw new Error("That's your own link.");
    const had = this.chats.contacts.find((x) => x.pub === p.pub && !x.group && x.status === 'accepted');
    if (had) {
      this.form = null;
      this.say(`${c(this.name(had))} is in your contacts already.`);
      return this.openChat(p.pub, this.hooks.now());
    }
    const blocked = this.isBlocked(p.pub);
    this.askLine({
      title: shared ? `Add ${c(p.name) || '(no name)'}, shared in the chosen message \u00b7 the name you see them under` : 'Add a contact \u00b7 the name you see them under',
      lines: [
        '',
        ...(p.home ? [`On another server: ${c(p.home)}. Your admin must have that server on the trusted list.`] : []),
        ...(blocked ? ['You blocked this person: adding them ends that.'] : []),
        'They get a message request until they add you too.',
      ],
      text: c(p.name),
      hint: 'Enter adds them \u00b7 Esc cancels',
      submit: async (name) => {
        const pub = await this.chats.add(p.pub, this.core.cleanName(name), p.home, p.key);
        if (this.stopped) return;
        this.form = null;
        this.openChat(pub, this.hooks.now());
      },
    });
  }

  private newGroup(raw: string): void {
    const ch = this.chats;
    const least = this.core.MIN_GROUP_CREATE - 1;
    if (ch.people.length < least) return this.say(`A group needs at least ${least + 1} people: you and ${least} contacts.`, true);
    const name = this.core.cleanName(raw);
    if (!name) {
      return this.askLine({
        title: 'New group \u00b7 its name',
        lines: ['', 'The members see it.'],
        hint: 'Enter goes on \u00b7 Esc cancels',
        submit: (t) => {
          if (!this.core.cleanName(t)) throw new Error('Give the group a name.');
          this.form = null;
          this.newGroup(t);
        },
      });
    }
    const most = Math.max(least, ch.maxGroup - 1);
    this.pickFrom({
      title: `New group "${c(name)}" \u00b7 who is in it? (${least} to ${most} contacts)`,
      rows: () => ch.people.map((x) => ({ key: x.pub, text: c(this.name(x)) + (x.home ? ` (on ${c(x.home)})` : '') })),
      max: most,
      empty: 'No contacts.',
      hint: 'Tab ticks a contact \u00b7 letters find one \u00b7 Enter goes on \u00b7 Esc cancels',
      pick: (pubs) => {
        if (pubs.length < least) return this.say(`Tick at least ${least} contacts with Tab.`, true);
        const names = pubs.map((p) => this.contact(p)).filter((x): x is Contact => !!x).map((x) => c(this.name(x))).join(', ');
        this.ask(`Make the group "${c(name)}" with ${names}? They are told.  Enter: make it   any other key: no`, {
          enter: () => {
            // (The list stays until the server answered: what is typed meanwhile must not land in a chat, or in the new group.)
            const p = this.picker;
            if (!p) return;
            p.busy = true;
            this.run(async () => {
              try {
                const id = await ch.createGroup(name, pubs);
                if (this.stopped) return;
                this.picker = null;
                this.openChat(id, this.hooks.now());
              } finally {
                p.busy = false;
              }
            }, 'Could not make the group.');
          },
        });
      },
    });
  }

  // ---------- One message on a page of its own ----------

  private readable(m: Message): boolean {
    return !!m.text && !m.deleted && !m.once && !m.sys;
  }

  /** A checklist of mine: its tasks can be ticked (in my notes, as in the app). */
  private tickable(m: Message): boolean {
    const ch = this.chats;
    if (!ch.isNotes(m.peer) || !m.text.includes('[') || !ch.canEdit(m)) return false;
    // (Worked out once per message: a long note is formatted whole for it.)
    let is = this.tasksIn.get(m);
    if (is === undefined) this.tasksIn.set(m, (is = this.core.toggleTask(m.text, 0, this.core.MAX_FORMAT_NOTE) !== null));
    return is;
  }
  private tasksIn = new WeakMap<Message, boolean>();

  private read(m: Message, now: number): void {
    this.reader = { peer: m.peer, id: m.id, top: 0, box: 0, follow: false, text: null, writes: 0, typedAt: now };
  }

  private readerRow(): Message | undefined {
    const o = this.reader;
    const ch = this.chats;
    if (!o || this.open !== o.peer || ch.active !== o.peer) return undefined;
    const m = ch.messages.find((y) => y.id === o.id);
    return m && this.readable(m) && !m.trash ? m : undefined;
  }

  private readerKey(ev: Ev, o: Reader, now: number): void {
    const quick = now - o.typedAt < SWALLOW_MS;
    if (ev.t !== 'key') {
      o.typedAt = now;
      const l = this.letter(ev);
      if (l === 'q') this.reader = null;
      // (A space between typed words ticks nothing.)
      else if (l === ' ' && !quick) this.tickBox(o);
      return;
    }
    const h = Math.max(1, this.info?.overlayH ?? 10);
    const max = Math.max(0, (this.info?.overlayRows ?? 0) - h);
    const m = this.readerRow();
    const tasks = m && this.tickable(m) ? (this.info?.overlayBoxes ?? 0) : 0;
    const box = (i: number) => {
      o.box = Math.max(0, Math.min(tasks - 1, i));
      o.follow = true;
    };
    switch (ev.name) {
      case 'esc':
        this.reader = null;
        return;
      case 'up':
        if (tasks) return box(o.box - 1);
        o.top = Math.max(0, o.top - 1);
        return;
      case 'down':
        if (tasks) return box(o.box + 1);
        o.top = Math.min(max, o.top + 1);
        return;
      case 'pageup':
        o.top = Math.max(0, o.top - (h - 1));
        return;
      case 'pagedown':
        o.top = Math.min(max, o.top + (h - 1));
        return;
      case 'home':
        o.top = 0;
        if (tasks) box(0);
        return;
      case 'end':
        o.top = max;
        if (tasks) box(tasks - 1);
        return;
      case 'enter':
        if (ev.solo && !quick) this.tickBox(o);
        return;
      default:
    }
  }

  /** Ticks or unticks the chosen task: an edit of the note, so it follows to my other devices. */
  private tickBox(o: Reader): void {
    const m = this.readerRow();
    if (!m || !this.tickable(m)) return;
    // (Two ticks right after each other: the second starts from the first, also while that one is still being written.)
    const next = this.core.toggleTask(o.text ?? m.text, o.box, this.core.MAX_FORMAT_NOTE);
    if (next === null) return this.say('This list can not be ticked here.', true);
    o.text = next;
    o.writes++;
    this.run(async () => {
      try {
        await this.chats.edit(m, next);
      } finally {
        if (--o.writes === 0) o.text = null;
      }
    }, 'Could not change the list.');
  }

  /** The page that is on top, if it is one of these, and what the keys do on it. */
  private page(): (Page & { hint: string }) | null {
    const f = this.form;
    if (f) return { title: f.o.title, lines: f.o.lines, top: 0, input: { label: '> ', edit: f.edit }, hint: f.busy ? 'One moment\u2026' : f.o.hint };
    const p = this.picker;
    if (p) {
      const { lines, sel } = p.lines();
      const top = p.scroll(sel, Math.max(1, this.info?.overlayH ?? 10));
      return { title: p.o.title, lines, top, ...(sel >= 0 ? { sel } : {}), input: { label: 'Find: ', edit: editOf(c(p.filter)) }, hint: p.busy ? 'One moment\u2026' : p.o.hint };
    }
    const o = this.reader;
    const m = o ? this.readerRow() : undefined;
    if (!o || !m) return null;
    const text = o.text ?? m.text;
    if (this.readerBlocks?.text !== text) this.readerBlocks = { text, blocks: this.core.shownBlocks(text, this.core.MAX_FORMAT_NOTE) };
    const ticks = this.tickable(m);
    const now = this.hooks.now();
    const x = this.contact();
    const who = this.chats.isNotes(m.peer) ? 'Note' : m.out ? 'You' : x?.group && m.from ? c(this.chats.memberName(m.from, x.pub)) || '(no name)' : x ? c(this.name(x)) : '';
    const missing = m.note ? ['', m.note.error ? 'The rest of this note is not here yet.' : 'The rest of this note is on its way.'] : [];
    return {
      title: `${who} \u00b7 ${dayText(m.ts, now)} ${hhmm(m.ts)}${m.edited ? ' \u00b7 edited' : ''}`,
      lines: missing, top: o.top,
      text: { blocks: this.readerBlocks.blocks, box: ticks ? o.box : -1, follow: o.follow },
      hint: `${ticks ? 'Up/Down choose a task \u00b7 Space ticks it \u00b7 PageUp/PageDown scroll' : 'Up/Down, PageUp/PageDown scroll'} \u00b7 Esc closes`,
    };
  }

  // ---------- The model ----------

  private blocksOf(m: Message, notes: boolean): Block[] {
    let b = this.blocks.get(m);
    if (!b) {
      const cut = notes && m.text.length > this.core.NOTE_CUT;
      b = m.text ? this.core.shownBlocks(cut ? m.text.slice(0, this.core.NOTE_CUT) : m.text) : [];
      this.blocks.set(m, b);
    }
    return b;
  }

  private quoteLine(q: Quote, x: Contact | undefined): string {
    const ch = this.chats;
    let quote = q;
    if (q.miss) {
      const cur = ch.messages.find((y) => y.id === q.id);
      if (cur && !cur.sys) quote = ch.quoteOf(cur);
    }
    const who = quote.miss ? '' : quote.author === this.me ? 'You' : x?.group ? ch.memberName(quote.author, x.pub) : x ? this.core.displayName(x) : '';
    const kind = quote.kind === 'image' ? 'Photo' : quote.kind === 'audio' ? 'Voice message' : quote.kind === 'video' ? 'Video' : quote.kind === 'file' ? 'File' : 'Message';
    const text = this.core.quoteText(quote) || kind;
    return c(who ? `${who}: ${text}` : text);
  }

  private dayOf = new WeakMap<Message, string>();
  /** The calendar day of a message (worked out once). */
  private day(m: Message): string {
    let d = this.dayOf.get(m);
    if (d === undefined) this.dayOf.set(m, (d = new Date(m.ts).toDateString()));
    return d;
  }

  /**
   * The chat's rows as the layout takes them. A message's item is worked out
   * once and handed out again while nothing it shows has changed (the app
   * replaces a message's row when it changes, it never edits it in place):
   * a key press in a long chat then costs a walk over the list, not the
   * formatting and line breaking of every message.
   */
  private logItems(x: Contact, now: number): LogItem[] {
    const ch = this.chats;
    const core = this.core;
    const ms = this.msgs();
    const all = ch.messages;
    const notes = ch.isNotes(x.pub);
    const showRead = ch.readOn(!!x.group);
    const lineAt = this.line ?? ch.unreadFrom;
    const today = new Date(now).toDateString();
    // What an item shows besides its own message: the contacts (names, who is blocked), this chat (its pin, its
    // members), the connection, the settings, the day. When any of it changes, every item is worked out anew.
    const gen = [this.idOf(ch.contacts), this.idOf(x), ch.status, showRead, notes, today, ch.multi, ch.autoDownload, ch.retention, this.idOf(ch.reminders)].join('|');
    if (gen !== this.itemGen) {
      this.itemGen = gen;
      this.itemCache = new WeakMap();
      this.dayCache.clear();
    }
    const minute = Math.floor(now / 60_000);
    const items: LogItem[] = [];
    if (ch.hasOlder) items.push(ch.loadingOlder ? NOTE_OLDER_LOADING : NOTE_OLDER);
    let prev: Message | undefined;
    let at = -1;
    for (const m of ms) {
      const i = (at = all.indexOf(m, at + 1));
      const newDay = !prev || this.day(prev) !== this.day(m);
      if (newDay) {
        let d = this.dayCache.get(m.id);
        if (!d) this.dayCache.set(m.id, (d = { kind: 'day', key: 'day:' + m.id, text: c(dayText(m.ts, now)) }));
        items.push(d);
      }
      if (m.id === lineAt) items.push(NOTE_UNREAD);
      const first = newDay || core.runStart(all, i) || m.id === lineAt || !!prev?.sys;
      const lastOfRun = core.runEnd(all, i) || all[i + 1]?.id === lineAt;
      // (A view once message and a file that is not here say things that change with the clock: looked at once a minute.)
      const clock = m.once || (m.media && !m.media.have) ? minute : 0;
      const sig = `${first ? 1 : 0}${lastOfRun ? 1 : 0}|${clock}|${m.media && this.loadAsked.has(m.media.id) ? 1 : 0}`;
      let hit = this.itemCache.get(m);
      if (!hit || hit.sig !== sig) {
        const item: LogItem = m.sys
          ? { kind: 'sys', key: m.id, text: c(core.sysText(m.sys, (p) => ch.memberName(p, m.peer), this.me)) }
          : this.msgItem(m, x, now, first, lastOfRun, notes, showRead);
        this.itemCache.set(m, (hit = { sig, item }));
      }
      items.push(hit.item);
      prev = m;
    }
    if (!ms.length && !this.opening) items.push(NOTE_EMPTY);
    // The chat is shown at a message far back: its newer messages are not in this window.
    if (ch.hasNewer && ms.length) items.push(NOTE_NEWER);
    return items;
  }

  /** One message as the layout takes it. */
  private msgItem(m: Message, x: Contact, now: number, first: boolean, lastOfRun: boolean, notes: boolean, showRead: boolean): LogItem {
    const ch = this.chats;
    const core = this.core;
    const head = !first ? null : m.rmd ? 'Reminder' : m.out ? 'You' : x.group && m.from ? c(ch.memberName(m.from, x.pub)) || '(no name)' : c(core.displayName(x));
    const labels: string[] = [];
    const extra: string[] = [];
    let blocks: Block[] = [];
    if (m.deleted) extra.push(m.out ? 'You deleted this message' : 'This message was deleted');
    else {
      if (m.fwd) labels.push('Forwarded');
      if (m.once) {
        // View once: never its content. It stays closed here, so it can still be opened once on a phone.
        extra.push(c(core.onceLabel(m, now)) + (core.canOpenOnce(m, now) ? ' \u00b7 open it on your phone' : ''));
      } else {
        if (m.media) {
          extra.push(this.mediaLine(m, x));
        } else if (m.kind && m.kind !== 'text' && !m.card && !m.loc) extra.push(`[${c(core.preview(m))}]`);
        if (m.card) extra.push(`[Contact: ${c(m.card.name) || 'no name'}${m.card.h ? ` on ${c(m.card.h)}` : ''}] choose this message and type /add`);
        if (m.loc) extra.push(`[Location: ${c(core.coordsText(m.loc))} \u00b7 ${c(core.accText(m.loc.acc))}]`);
        if (m.note) extra.push(m.note.error ? 'Long note \u00b7 its text is not here yet' : 'Long note \u00b7 its text is on its way');
        blocks = this.blocksOf(m, notes);
        if (notes && m.text.length > core.NOTE_CUT) extra.push('(A long note: this is its start. v on it reads all of it.)');
      }
    }
    const reacts: string[] = [];
    for (const e of [m.reactThem, ...Object.values(m.reacts ?? {}), m.reactMe]) {
      if (!e) continue;
      const hit = reacts.findIndex((r) => r.startsWith(c(e) + ' '));
      if (hit >= 0) reacts[hit] = `${c(e)} ${Number(reacts[hit].split(' ')[1]) + 1}`;
      else reacts.push(`${c(e)} 1`);
    }
    const tail: string[] = [];
    let bad = false;
    if (m.starred && core.canStar(m)) tail.push('starred');
    if (x.pinMsg?.id === m.id && !m.deleted) tail.push('pinned');
    if (m.edited && !m.deleted) tail.push('edited');
    if (m.exp) tail.push('disappears');
    if (m.imported) tail.push(`from ${m.imported}`);
    const rem = m.deleted ? undefined : ch.reminderOf(m.peer, m.id);
    if (rem) tail.push(`reminder ${core.whenText(rem.at, now)}`);
    const shown = m.out && !m.deleted && !notes && !m.imported ? this.statusOf(m, x) : null;
    if (shown) {
      const cm = this.counts(m, x);
      const missed = m.mem ? core.unreached(cm).length : 0;
      const waits = m.mem ? core.waitingFor(cm).length : 0;
      if (shown === 'failed') {
        tail.push('NOT SENT \u00b7 Up, then t tries again');
        bad = true;
      } else if (shown === 'sending') tail.push(ch.status === 'online' ? 'sending' : 'waiting for connection');
      else if (lastOfRun || missed || waits) tail.push(shown === 'read' && !showRead ? 'delivered' : shown);
      if (missed && shown !== 'failed') {
        tail.push(`not sent to ${missed} \u00b7 t tries again`);
        bad = true;
      }
    }
    const item: LogItem = {
      kind: 'msg', key: m.id, own: m.out && !m.rmd, head, time: c(hhmm(m.ts)),
      ...(m.reply && !m.deleted ? { quote: this.quoteLine(m.reply, x) } : {}),
      labels, blocks, extra, reacts: reacts.map((r) => (r.endsWith(' 1') ? r.slice(0, -2) : r)).join('   '), tail: tail.join(' \u00b7 '), ...(bad ? { bad } : {}),
    };
    return item;
  }

  private pinned(x: Contact): string {
    const pin = x.pinMsg;
    if (!pin) return '';
    const key = `${x.pub} ${pin.id}`;
    const here = this.chats.messages.find((m) => m.id === pin.id);
    if (here) return c(this.core.preview(here)) || 'Message';
    if (!this.pins.has(key)) {
      this.pins.set(key, null);
      void this.chats.pinnedMessage(x.pub).then((row) => {
        if (row) this.pins.set(key, row);
        else this.pins.set(key + ' none', null);
        this.schedule();
      }).catch(() => {});
      return '';
    }
    const row = this.pins.get(key);
    return row ? c(this.core.preview(row)) || 'Message' : this.pins.has(key + ' none') ? 'Not on this device' : '';
  }

  private model(now: number): Model {
    const ch = this.chats;
    const core = this.core;
    const x = this.contact();
    const items = this.listItems(now);
    const sel = this.listSel(items);
    const status =
      ch.status === 'online' ? 'online' : ch.status === 'connecting' ? 'connecting\u2026' : ch.status === 'offline' ? 'OFFLINE'
        : ch.status === 'removed' ? 'ACCOUNT REMOVED' : 'OFFLINE (device removed)';
    const alerts: Notice[] = [];
    const waiting = ch.queued ? ` ${ch.queued} waiting to send.` : '';
    if (ch.status === 'removed') alerts.push({ text: 'Account removed, sorry.', s: RED | BOLD });
    else if (ch.status === 'unproven') {
      alerts.push({ text: "The server says this device was removed from your account, but couldn't prove it. Nothing was deleted here, and this device stays offline. If you didn't forget it from another device, link again.", s: RED | BOLD });
    }
    if (ch.error && (!ch.errorPeer || ch.errorPeer === ch.active)) alerts.push({ text: c(ch.error) + (this.focus === 'box' ? '  (Esc puts this away)' : ''), s: RED | BOLD });
    const refused = ch.refusedNote;
    if (refused) alerts.push({ text: c(refused) + waiting, s: RED | BOLD });
    else if (ch.unreachable && ch.status !== 'online') alerts.push({ text: "Can't reach the server. Try another network or VPN." + waiting, s: RED | BOLD });
    else if (ch.status === 'offline' && ch.queued) alerts.push({ text: `Offline \u00b7 ${ch.queued} waiting to send`, s: BOLD });
    if (ch.clockNote) alerts.push({ text: c(ch.clockNote), s: DIM });

    let chat: ChatModel | null = null;
    let title = '';
    let sub = '';
    if (x && this.open) {
      const g = x.group;
      const notices: Notice[] = [];
      title = (g ? '# ' : '') + c(this.name(x));
      const subs: string[] = [];
      if (x.status === 'request' && !g) subs.push('NOT IN YOUR CONTACTS');
      if (x.status === 'blocked') subs.push('blocked');
      if (g?.out) subs.push(g.out === 'left' ? 'you left' : g.out === 'removed' ? 'you were removed' : 'invited');
      else if (g) subs.push(`${core.activeMembers(g).length} members`);
      else if (x.home) subs.push(`on ${c(x.home)}`);
      if (x.verified && !g) subs.push('verified');
      if (x.ttl && !g?.out) subs.push(`timer ${core.ttlLabel(x.ttl)}`);
      if (ch.isMuted(x)) subs.push('muted');
      sub = subs.join(' \u00b7 ');
      if (x.status === 'request' && !g) {
        notices.push({ text: `Not in your contacts. ${title} is the name they typed themselves.  /accept   /block   /decline`, s: BOLD });
      } else if (x.status === 'blocked') notices.push({ text: 'Blocked. Their messages are dropped.  /unblock', s: BOLD });
      const inv = g?.invite;
      if (inv) {
        notices.push({
          text: `${c(ch.memberName(inv.by, x.pub))} added you${g?.out === 'invited' ? '' : ' back'} to ${c(inv.state.name)}. ${inv.state.members.length} people. Until you join, nothing from this group arrives here: no messages, no changes. Ignore tells nobody.  /join   /ignore`,
          s: BOLD,
        });
      }
      const pin = this.pinned(x);
      if (pin) notices.push({ text: `Pinned: ${pin}`, s: DIM });
      const later = ch.scheduledFor(x.pub);
      if (later.length) notices.push({ text: `${later.length === 1 ? 'One message is' : `${later.length} messages are`} scheduled, the next one ${core.whenText(later[0].at, now)}  /scheduled`, s: DIM });
      chat = {
        notices,
        items: ch.active === this.open ? this.logItems(x, now) : [{ kind: 'note', key: 'opening', text: 'Opening\u2026' }],
        sel: this.sel, anchor: this.anchor, freshFrom: this.freshFrom, closed: this.closedWhy(x),
      };
    }
    let boxHead = '';
    if (this.editing) boxHead = 'Editing your message \u00b7 Enter saves \u00b7 Esc cancels';
    else if (this.attach) boxHead = c(this.attachHead(this.attach, title)) + (this.reply ? `  \u00b7  as a reply to ${this.quoteLine(this.reply, x)}` : '');
    else if (this.reply) boxHead = `Reply to ${this.quoteLine(this.reply, x)}  (Esc cancels)`;
    let hint = '';
    const back = this.found ? 'Esc back to the search results' : '';
    const page = this.page();
    if (page) hint = page.hint;
    else if (this.overlay) hint = 'Up/Down, PageUp/PageDown scroll \u00b7 Esc closes';
    else if (this.found?.shown) hint = 'Up/Down choose \u00b7 Enter opens the chat at that message \u00b7 Esc back';
    else if (this.focus === 'list') {
      hint = this.filter.startsWith('/')
        ? (LIST_COMMANDS.includes(this.filter.slice(1).split(/\s+/)[0].toLowerCase()) ? 'Enter runs this command \u00b7 Esc clears' : 'Enter searches the messages of all chats for these words \u00b7 Esc clears')
        : `Up/Down choose \u00b7 Enter open \u00b7 letters find a chat \u00b7 /words search messages \u00b7 ${this.open ? 'Tab to the chat \u00b7 ' : ''}? help \u00b7 Ctrl+C twice quits`;
    } else if (this.focus === 'box') {
      hint = this.attach
        ? `Enter sends the ${this.attach.items.length > 1 ? 'files' : 'file'} \u00b7 Esc cancels \u00b7 what you type is ${this.attach.items.length > 1 ? 'the caption of the first' : 'its caption'}`
        : `Enter send \u00b7 Ctrl+J new line \u00b7 Up messages \u00b7 PgUp/PgDn scroll \u00b7 ${back || 'Esc chat list'} \u00b7 /help`;
    }
    else {
      const m = this.msgs().find((y) => y.id === this.sel);
      const parts: string[] = [];
      if (m) {
        const frozen = this.frozen(x);
        if (!m.deleted && !frozen) parts.push('r reply');
        if (ch.canEdit(m) && !frozen) parts.push('e edit');
        if (!m.deleted && !m.imported && !frozen && !m.rmd) parts.push('x react');
        if (this.canRetry(m, x)) parts.push('t try again');
        if (this.core.canStar(m)) parts.push(m.starred ? 's unstar' : 's star');
        if (x?.pinMsg?.id === m.id) parts.push('p unpin');
        else if (this.canPin(m, x)) parts.push('p pin');
        const md = m.deleted || m.once ? undefined : m.media;
        if (md?.have) parts.push('w save', ...(md.kind === 'file' ? [] : ['o open']));
        else if (md) {
          const st = this.fileState(m, x);
          if (st.canLoad) parts.push(md.error ? 'g try again' : 'g load');
          else if (st.canAsk) parts.push('g get it from my other devices');
        }
        if (this.readable(m) && (m.text.length > this.core.NOTE_CUT || this.tickable(m))) parts.push(this.tickable(m) ? 'v read, tick' : 'v read all');
        if (this.canForward(m)) parts.push('f forward');
        if (m.reply && !m.deleted) parts.push('q quoted');
        parts.push(m.out && md?.have && md.uploaded === false ? 'd delete (stops the upload)' : 'd delete');
      }
      hint = [...parts, 'Up/Down choose', back || 'Esc back', '? help'].join(' \u00b7 ');
    }
    return {
      status, title, sub, unread: ch.unreadTotal, focus: this.focus,
      list: { items, sel, top: this.listTop, filter: c(this.filter) },
      chat, box: this.box, boxHead, alerts, hint,
      flash: this.flash ? { text: this.flash.text, s: this.flash.s } : null,
      ask: this.asking?.text ?? '',
      overlay: page ?? this.overlay ?? this.foundOverlay(),
    };
  }

  // ---------- Painting ----------

  private schedule(): void {
    if (this.paintQueued || this.stopped) return;
    this.paintQueued = true;
    queueMicrotask(() => {
      this.paintQueued = false;
      if (this.stopped) return;
      try {
        this.paint();
      } catch (e) {
        // A frame that could not be worked out: said on the next one, never as raw text.
        this.flash = { text: `The screen could not be drawn (${e instanceof Error ? c(e.name) : 'error'}).`, s: RED | BOLD, until: this.hooks.now() + FLASH_MS, since: this.hooks.now() };
      }
    });
  }

  private paint(): void {
    const now = this.hooks.now();
    const cols = this.term.cols();
    const rows = this.term.rows();
    let m = this.model(now);
    let out = layout(m, cols, rows);
    if (m.chat && out.info.logKeys.length) {
      // The chosen message is brought into view; the anchor of a message that is gone is dropped.
      let anchor = this.anchor;
      if (this.revealSel && this.sel && this.focus === 'log') anchor = reveal(out.info.logKeys, out.info.logTop, out.info.logH, this.sel);
      else if (anchor && resolveTop(out.info.logKeys, anchor, out.info.logH) >= Math.max(0, out.info.logKeys.length - out.info.logH)) anchor = null;
      if (anchor !== this.anchor) {
        const was = this.anchor;
        this.anchor = anchor;
        if (was && !anchor) this.atBottom();
        m = this.model(now);
        out = layout(m, cols, rows);
      }
    }
    this.revealSel = false;
    this.info = out.info;
    this.listTop = out.info.listTop;
    if (this.reader && m.overlay?.text) {
      this.reader.top = out.info.overlayTop;
      this.reader.follow = false;
    }
    this.lastFrame = out.frame;
    this.painter.paint(out.frame, cols, rows);
  }
}
