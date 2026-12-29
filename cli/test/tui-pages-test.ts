// The pages the chat screen lays over the chats (cli/src/tui/panes.ts and what
// screen.ts does with them): forward, starred, Send later, reminders, a long
// note, a checklist, a new contact, a new group, the sound. A stand-in for the
// app's controller, a clock that only moves when the test says so. The app's
// own rules for times, tasks, stars and links are the real ones.
// Run: npm run test:tui

import { ChatScreen } from '../src/tui/screen.ts';
import { splitPaths } from '../src/tui/files.ts';
import { richLines } from '../src/tui/view.ts';
import { MAX_FORMAT_NOTE, boxesOf, plainText, shownBlocks, toggleTask } from '../../web/src/lib/markdown.ts';
import { LATER_TOO_FAR, REMIND_TOO_FAR, laterOk, parseWhen, remindOk, whenText } from '../../web/src/lib/remind.ts';
import { untilText } from '../../web/src/lib/mute.ts';
import { takesFiles } from '../../web/src/lib/sharein.ts';
import { canStar } from '../../web/src/lib/star.ts';
import { cleanName, parseContactLink } from '../../shared/src/index.ts';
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
const ME = 'M'.repeat(43);
const KEY = 'K'.repeat(42) + 'A';
/** Monday 21 December 2026, 12:00 where the test runs. */
const START = new Date(2026, 11, 21, 12, 0, 0, 0).getTime();
const HOUR = 3600_000;
const DAY = 24 * HOUR;
let now = START;
let log: string[] = [];
const took = (): string => log.splice(0).join(' ');

const LONG = `# Everything about boats\n${'A line of a long note about boats.\n'.repeat(200)}THE-VERY-END`;
const LIST = 'Packing\n- [ ] tent\n- [x] stove\n  - [ ] gas\n- [ ] map';

function world(cols = 110) {
  const kv = new Map<string, unknown>();
  const rows: Record<string, Row[]> = {
    ann: [
      { peer: 'ann', id: 'a1', ts: now - 50_000, out: false, text: 'the harbour at \u001b[31mnine', status: 'seen', starred: true },
      { peer: 'ann', id: 'card', ts: now - 40_000, out: false, text: '', status: 'seen', card: { pub: KEY, name: 'Zoe', h: 'far.example', hk: 'HK' } },
      { peer: 'ann', id: 'once', ts: now - 30_000, out: false, text: 'secret', status: 'seen', once: { at: 0 } },
      { peer: 'ann', id: 'a2', ts: now - 20_000, out: true, text: 'my own words', status: 'sent' },
    ],
    bo: [{ peer: 'bo', id: 'b1', ts: now - 10_000, out: false, text: 'starred by me too', status: 'seen', starred: true }],
    [ME]: [
      { peer: ME, id: 'n1', ts: now - 9000, out: true, text: LONG, status: 'sent' },
      { peer: ME, id: 'n2', ts: now - 8000, out: true, text: LIST, status: 'sent' },
    ],
    G: [{ peer: 'G', id: 'g1', ts: now - 5000, out: true, text: 'to all', status: 'sent' }],
  };
  const person = (pub: string, name: string, more: Row = {}): Row => ({ pub, name, alias: '', status: 'accepted', lastTs: now, lastText: 'x', lastOut: false, unread: 0, ...more });
  let changed = () => {};
  const put = (peer: string, id: string, to: Row) => {
    rows[peer] = rows[peer].map((m) => (m.id === id ? { ...m, ...to } : m));
    if (chats.active === peer) chats.messages = rows[peer];
    changed();
  };
  const chats = {
    status: 'online', error: '', errorPeer: '', queued: 0, unreachable: false, refusedNote: '', clockNote: '', hidePreviews: false,
    hasOlder: false, loadingOlder: false, hasNewer: false, canTrim: false, unreadFrom: null as string | null,
    active: null as string | null, messages: [] as Row[], readReceipts: false, groupReadReceipts: false, multi: true, retention: 30 * DAY, maxFile: 1e7, autoDownload: 'always', maxGroup: 5,
    onNotify: null as null | ((t: string, b: string, p: string) => void),
    reminders: [] as Row[], scheduled: [] as Row[], isMuted: (x: Row) => !!x.muted && !(x.mutedUntil <= now),
    contacts: [
      person('ann', 'Ann'), person('bo', 'Bo'), person('cy', 'Cy'), person(ME, 'Notes'), person('eve', 'Eve', { status: 'request' }), person('dan', 'Dan', { status: 'blocked' }),
      person('G', 'The group', { group: { members: [ME, 'ann'], owner: 'ann' } }), person('L', 'Left group', { group: { members: [], owner: 'ann', out: 'left' } }),
    ] as Row[],
    get sorted() {
      return this.contacts.filter((x) => x.status !== 'request');
    },
    archived: [] as Row[],
    get requests() {
      return this.contacts.filter((x) => x.status === 'request');
    },
    get people() {
      return this.contacts.filter((x) => !x.group && x.status === 'accepted' && x.pub !== ME);
    },
    unreadTotal: 0,
    isNotes: (p: string) => p === ME,
    readOn: () => false, memberName: (p: string) => p, memberOwnName: (p: string) => p,
    canEdit: (m: Row) => m.out && !m.deleted, canDeleteForAll: () => false, canRemind: (m: Row) => !m.deleted && !m.once,
    canSchedule: (x: Row) => !x.group && x.pub !== ME && x.status === 'accepted',
    reminderOf(peer: string, id: string) {
      return this.reminders.find((r) => r.peer === peer && r.id === id);
    },
    scheduledFor(pub: string) {
      return this.scheduled.filter((x) => x.peer === pub);
    },
    quoteOf: (m: Row) => ({ id: m.id, author: m.peer, text: m.text, kind: 'text' }),
    quoteFor: async (peer: string, id: string) => (rows[peer]?.some((m) => m.id === id) ? { id, snippet: 'q' } : undefined),
    async open(pub: string) {
      await null;
      this.active = pub;
      this.messages = rows[pub] ?? [];
      changed();
    },
    close() {
      this.active = null;
      this.messages = [];
    },
    async markRead() {},
    trimToLatest() {},
    async loadAround() {
      return false;
    },
    async send(pub: string, text: string) {
      log.push(`send:${pub}:${text}`);
    },
    slowEdit: null as null | Promise<void>,
    async edit(m: Row, text: string) {
      log.push(`edit:${m.id}`);
      if (this.slowEdit) await this.slowEdit;
      put(m.peer, m.id, { text, edited: now });
    },
    async setStarred(m: Row, on: boolean) {
      put(m.peer, m.id, { starred: on });
    },
    async forwardMany(ms: Row[], pubs: string[]) {
      log.push(`forward:${ms.map((m) => m.id)}:${pubs}`);
      return { sent: ms.length, skipped: 0 };
    },
    fail: '',
    slowLater: null as null | Promise<void>,
    async sendLater(pub: string, text: string, at: number, reply?: Row) {
      if (this.slowLater) await this.slowLater;
      if (this.fail) throw new Error(this.fail);
      log.push(`later:${pub}:${text}:${at - START}${reply ? `:re=${reply.id}` : ''}`);
      this.scheduled = [...this.scheduled, { peer: pub, id: `s${this.scheduled.length}`, at, set: 1, msg: { text } }];
      changed();
      return at;
    },
    async changeLater(id: string, to: Row) {
      log.push(`change:${id}:${JSON.stringify(to)}`);
      this.scheduled = this.scheduled.map((x) => (x.id === id ? { ...x, at: to.minute ?? x.at, msg: { text: to.text ?? x.msg.text } } : x));
      changed();
      return to.minute ?? 0;
    },
    async cancelLater(id: string) {
      log.push(`cancel:${id}`);
      this.scheduled = this.scheduled.filter((x) => x.id !== id);
      changed();
      return true;
    },
    async sendLaterNow(id: string) {
      log.push(`now:${id}`);
    },
    async setReminder(t: Row, _q: Row, at: number) {
      log.push(`remind:${t.id}:${at - START}`);
      this.reminders = [...this.reminders.filter((r) => r.id !== t.id), { ...t, rid: 'r', at, set: 1 }];
      changed();
      return at;
    },
    async removeReminder(_peer: string, id: string) {
      log.push(`unremind:${id}`);
      this.reminders = this.reminders.filter((r) => r.id !== id);
      changed();
    },
    async reminderLines() {
      return this.reminders.map((r) => ({ r, line: 'about the harbour', chat: 'Ann' }));
    },
    async add(pub: string, name: string, home: string, key: string) {
      if (this.fail) throw new Error(this.fail);
      log.push(`add:${pub === KEY ? 'KEY' : pub}:${name}:${home}:${key}`);
      rows[pub] = [];
      this.contacts = [...this.contacts, person(pub, name)];
      return pub;
    },
    async setMuted(pub: string, on: boolean, until = 0) {
      log.push(`mute:${pub}:${on}:${until && until - START}`);
      this.contacts = this.contacts.map((x) => (x.pub === pub ? { ...x, muted: on, mutedUntil: until || undefined } : x));
      changed();
    },
    slowGroup: null as null | Promise<void>,
    async createGroup(name: string, pubs: string[]) {
      if (this.slowGroup) await this.slowGroup;
      log.push(`group:${name}:${pubs}`);
      rows.NG = [];
      this.contacts = [...this.contacts, person('NG', name, { group: { members: [ME, ...pubs], owner: ME } })];
      return 'NG';
    },
  };
  const core = {
    watchScreen: (_c: unknown, fn: () => void) => ((changed = fn), () => (changed = () => {})),
    displayName: (x: Row) => x.alias || x.name,
    kvGet: async (k: string) => kv.get(k), kvSet: async (k: string, v: unknown) => void kv.set(k, v), kvDel: async (k: string) => void kv.delete(k),
    shownBlocks, plainText, toggleTask, MAX_FORMAT_NOTE, NOTE_CUT: 4096,
    runStart: () => true, runEnd: () => true, countedMem: () => ({}), groupStatus: () => 'sent', unreached: () => [], waitingFor: () => [],
    preview: (m: Row) => m.text, quoteText: (q: Row) => q.text, pinnable: () => true, canStar, mentionsIn: () => [], activeMembers: () => [],
    ttlLabel: String, TTL_CHOICES: [], REACTIONS: ['A'], onceLabel: () => 'View once', canOpenOnce: () => true, clockNow: () => now,
    getMessage: async (peer: string, id: string) => rows[peer]?.find((m) => m.id === id),
    laterOk, remindOk, parseWhen, whenText, LATER_TOO_FAR, REMIND_TOO_FAR, untilText, takesFiles, MAX_FORWARD_CHATS: 3, MIN_GROUP_CREATE: 3, STARRED_MAX: 500, cleanName, MAX_ALBUM: 10,
    contactLink: (s: string) => parseContactLink(s, 'my.example'),
    listStarredAll: async (_n: number, inChat: (p: string) => boolean) => Object.values(rows).flat().filter((m) => m.starred && canStar(m) && inChat(m.peer)).sort((a, b) => b.ts - a.ts),
    searchAll: async () => (log.push('search'), 0), tagQuery: () => null, SEARCH_ALL_MAX: 500,
  };
  const term = new VTerm(cols, 30);
  const raw: string[] = [];
  const screen = new ChatScreen(core as never, chats as never, ME, { cols: () => term.cols, rows: () => term.rows, write: (s) => (raw.push(s), term.write(s)), color: true }, { looking: () => {}, now: () => now });
  const tick = () => (screen as unknown as { tick(): void }).tick();
  const key = async (...keys: string[]) => {
    for (const k of keys) {
      now += 1000;
      screen.input(k);
      now += 100;
      tick();
      await settle();
    }
  };
  /** A line typed and Enter, each a key of its own. */
  const line = async (text: string) => {
    await key(...text, ENTER);
  };
  const type = async (word: string, gap: number) => {
    now += 1000;
    for (const ch of word) {
      now += gap;
      screen.input(ch);
      await settle();
    }
  };
  const open = async (name: string) => {
    await key(ESC, ESC, ESC, ESC, ...name, ENTER);
  };
  const bells = () => raw.filter((s) => s === '\x07').length;
  return { chats, kv, term, screen, key, line, type, open, rows, put, bells, change: () => changed(), D: () => term.dump() };
}
const ENTER = '\r';
const ESC = '\x1b';
const UP = '\x1b[A';
const DOWN = '\x1b[B';
const END = '\x1b[F';
const TAB = '\t';
const CLEAR = '\x15';

// ---------- Forward ----------
{
  const w = world();
  w.screen.start();
  await settle();
  await w.open('Ann');
  await w.key(UP, 'f');
  check('f: a list of chats to forward to', w.D().includes('Forward to') && w.D().includes('[ ] Bo') && w.D().includes('[ ] Notes') && w.D().includes('[ ] # The group'), w.D());
  check('...without requests, blocked contacts and groups I left', !w.D().includes('Eve') && !w.D().includes('Dan') && !w.D().includes('Left group'), w.D());
  await w.key('b', 'o', ENTER);
  check('letters find a chat; Enter asks, with its name', w.D().includes('Forward this message to Bo?') && took() === '', w.D());
  await w.key('x');
  check('any other key: nothing is forwarded', took() === '' && w.D().includes('Cancelled'));
  await w.key('f', TAB, DOWN, TAB, DOWN, TAB, DOWN, TAB);
  check('Tab ticks three at most', (w.D().match(/\[x\]/g) ?? []).length === 3 && w.D().includes('At most 3'), w.D());
  await w.key(ENTER, ENTER);
  check('Enter, Enter: forwarded to the three', /^forward:a2:\w+,\w+,\w+$/.test(took()));
  // Typed by mistake on a message: the letters are a filter, the Enter in the rhythm of typing asks, nothing goes.
  await w.key(UP);
  await w.type('forget it\r', 90);
  check('a word typed on a message forwards nothing', took() === '');
  await w.key(ESC, ESC);
  await w.key(UP, UP, 'f');
  check('a view once message is not forwarded', w.D().includes('can not be forwarded'), w.D());
  // Deleted while the question stands there.
  await w.key(ESC, UP, 'f', 'b', 'o', ENTER);
  w.put('ann', 'a2', { deleted: true, text: '' });
  await w.key(ENTER);
  check('a message deleted meanwhile is not forwarded', took() === '' && w.D().includes('Nothing was forwarded'), w.D());
  w.screen.stop();
}

// ---------- Starred ----------
{
  const w = world();
  w.screen.start();
  await settle();
  await w.line('/starred');
  check('/starred in the list: every chat, newest first', /Starred in all chats[\s\S]*> .*Bo[\s\S]*Ann/.test(w.D()) && !w.D().includes('\u001b'), w.D());
  await w.key(ENTER);
  check('Enter opens the chat at the message', w.chats.active === 'bo' && w.D().includes('s unstar'), w.D());
  await w.key('s', ESC);
  check('Esc comes back to a list read again: what lost its star is not in it', w.D().includes('Starred in all chats') && !w.D().includes('starred by me too'), w.D());
  await w.key(ESC);
  await w.open('Bo');
  await w.line('/starred');
  check('in a chat: of this chat', w.D().includes('Starred in Bo') && w.D().includes('Nothing is starred here'), w.D());
  await w.key(ESC);
  await w.line('/starred all');
  check('/starred all: of every chat', w.D().includes('Starred in all chats') && w.D().includes('the harbour at'), w.D());
  w.screen.stop();
}

// ---------- Send later ----------
{
  const w = world();
  w.screen.start();
  await settle();
  await w.open('Ann');
  for (const [t, want] of [['', 'Type a time such as'], ['soon', 'Type a time such as'], ['in 30 days', LATER_TOO_FAR], ['21.12.2025 9:00', 'That time has passed']] as const) {
    await w.line(`/later ${t}`);
    check(`/later "${t}": said what is wrong, nothing opens`, w.D().includes(want) && !w.D().includes('To Ann'), w.D());
    await w.key(CLEAR);
  }
  await w.key(UP, 'r');
  await w.line('/later 18:00');
  check('/later 18:00: a line to type the message in, with the time and the reply', w.D().includes('To Ann \u00b7 sent Today, 18:00') && w.D().includes('As a reply to'), w.D());
  await w.key(ENTER);
  check('an empty message is not scheduled', took() === '' && w.D().includes('Type the message first'));
  await w.key(...'see you', '\n', ...'there', ENTER);
  check('Enter schedules it, with its line break and its quote; nothing is sent now', took() === `later:ann:see you\nthere:${6 * HOUR}:re=a2`);
  check('the chat says that something is scheduled', w.D().includes('One message is scheduled, the next one Today, 18:00') && !w.D().includes('Reply to'), w.D());

  w.chats.fail = 'Needs a connection.';
  await w.line('/later 2h');
  await w.key(...'offline', ENTER);
  check('it could not be scheduled: said, and the text stays', w.D().includes('Needs a connection.') && w.D().includes('> offline'), w.D());
  w.chats.fail = '';
  await w.key(ESC);
  check('Esc: the text goes to the message box, nothing is scheduled or sent', took() === '' && w.D().includes('> offline') && !w.D().includes('To Ann'), w.D());
  await w.key(CLEAR);

  await w.line('/scheduled');
  check('/scheduled lists it', w.D().includes('Scheduled messages') && w.D().includes('Today, 18:00 \u00b7 Ann  see you there'), w.D());
  await w.key(ENTER, 't', ...'tomorrow 9:00', ENTER);
  check('t: a new time', took() === `change:s0:{"minute":${START + 21 * HOUR}}` && w.D().includes('Tomorrow, 9:00'), w.D());
  await w.key(ENTER, 'e', CLEAR, ...'later then', ENTER);
  check('e: a new text', took() === 'change:s0:{"text":"see you\\nlater then"}', w.D());
  await w.key(ENTER, 's', 'n');
  check('s: asked first', took() === '');
  await w.key(ENTER, 's', ENTER);
  check('...and Enter sends it now', took() === 'now:s0');
  const had = w.chats.scheduled;
  await w.key(ENTER, 's');
  w.chats.scheduled = [];
  w.change();
  await w.key(ENTER);
  check('gone meanwhile: not "sent"', took() === '' && w.D().includes('no longer scheduled'), w.D());
  w.chats.scheduled = had;
  w.change();
  await w.key(ENTER, 'd', ENTER);
  check('d, Enter: deleted, and the list is empty', took() === 'cancel:s0' && w.D().includes('Nothing is scheduled'), w.D());
  await w.open('The group');
  await w.line('/later 18:00');
  check('not in a group', w.D().includes('one person') && took() === '', w.D());
  // Slow, then refused: Esc in between loses nothing.
  await w.key(CLEAR);
  await w.open('Cy');
  await w.line('/later 18:00');
  let answer = () => {};
  w.chats.slowLater = new Promise((r) => (answer = r));
  w.chats.fail = 'Needs a connection.';
  await w.key(...'long text', ENTER, ESC);
  answer();
  await settle();
  check('Esc while Enter is worked on, then refused: the text is still there', w.D().includes('> long text') && w.D().includes('Needs a connection.'), w.D());
  w.chats.slowLater = null;
  w.chats.fail = '';
  // The contact is removed on another device meanwhile.
  w.chats.contacts = w.chats.contacts.filter((x) => x.pub !== 'cy');
  w.change();
  await settle();
  await w.key(ENTER);
  check('the chat goes while a message for it is typed: the page closes, nothing is scheduled', took() === '' && w.D().includes('no longer here'), w.D());
  w.chats.close();
  w.change();
  // Quitting with a message half typed: a draft like any other.
  await w.key(CLEAR);
  await w.open('Bo');
  await w.line('/later 18:00');
  await w.key(...'half');
  w.screen.stop();
  await w.screen.settled();
  check('ending the program keeps it as a draft', w.kv.get('draft:bo') === 'half', String(w.kv.get('draft:bo')));
}

// ---------- Reminders ----------
{
  const w = world();
  w.screen.start();
  await settle();
  await w.open('Ann');
  await w.line('/remind 18:00');
  check('/remind without a message: says how', w.D().includes('Choose the message first') && took() === '');
  await w.key(CLEAR, UP);
  await w.line('/remind in 40 days');
  check('more than four weeks: refused', w.D().includes(REMIND_TOO_FAR) && took() === '', w.D());
  await w.key(CLEAR);
  await w.line('/remind fri 14:30');
  check('/remind fri 14:30 sets it for the chosen message', took() === `remind:a2:${4 * DAY + 2.5 * HOUR}`);
  check('the message says so', w.D().includes('reminder Fri 25 Dec, 14:30'), w.D());
  await w.line('/reminders');
  check('/reminders lists it, with what it is about', /Fri 25 Dec, 14:30 \u00b7 Ann\s+about the harbour/.test(w.D()), w.D());
  await w.key(ENTER, 't', ...'tomorrow', ENTER);
  check('t: a new time', took() === `remind:a2:${21 * HOUR}`);
  await w.key(ENTER, 'o');
  check('o: at the message', w.D().includes('my own words') && w.D().includes('r reply'), w.D());
  await w.line('/reminders');
  await w.key(ENTER, 'r', 'x');
  check('r: asked first', took() === '');
  await w.key(ESC, UP);
  await w.line('/remind off');
  check('/remind off takes it back', took() === 'unremind:a2' && !w.D().includes('reminder Tomorrow'), w.D());
  w.screen.stop();
}

// ---------- A long note, a checklist ----------
{
  const w = world();
  w.screen.start();
  await settle();
  await w.open('Notes');
  check('a long note shows its start and says how to read on', !w.D().includes('THE-VERY-END'));
  await w.key(UP, UP, 'v');
  check('v: the note on a page of its own, from its start', w.D().includes('Note \u00b7 Today') && w.D().includes('Everything about boats'), w.D());
  await w.key(END);
  check('End: its very end', w.D().includes('THE-VERY-END'), w.D());
  await w.key(' ', ENTER, 'x');
  check('no key changes anything in it', took() === '');
  await w.key(ESC, DOWN, 'v');
  check('a checklist: the first task is chosen', /> ?\[ \] tent/.test(w.D().replace(/ +/g, ' ')), w.D());
  await w.key(' ');
  check('Space ticks it', took() === 'edit:n2' && w.rows[ME][1].text.includes('- [x] tent'));
  await w.key(DOWN, DOWN, ' ');
  check('a task under a task is found in its place', w.rows[ME][1].text === 'Packing\n- [x] tent\n- [x] stove\n  - [x] gas\n- [ ] map', w.rows[ME][1].text);
  took();
  // Two ticks while the first is still being written.
  let done = () => {};
  w.chats.slowEdit = new Promise((r) => (done = r));
  await w.key(ENTER, DOWN, ENTER);
  done();
  await settle();
  check('two ticks right behind each other: both count', w.rows[ME][1].text === 'Packing\n- [x] tent\n- [x] stove\n  - [ ] gas\n- [x] map', w.rows[ME][1].text);
  w.chats.slowEdit = null;
  took();
  await w.key(ESC, UP, DOWN);
  await w.type('very nice day', 90);
  check('words typed on a checklist tick nothing', took() === '');
  w.put(ME, 'n2', { trash: true });
  await settle();
  check('the note goes: its page closes', w.D().includes('no longer here'), w.D());
  // The boxes of the drawing are counted as the app counts them.
  const deep = '> - [ ] in a quote\n\n1. [x] one\n   - [ ] two\n\n```\n- [ ] in code\n```\n- [ ] three';
  const blocks = shownBlocks(deep, MAX_FORMAT_NOTE);
  const seen = richLines(blocks, 40).flat().filter((x) => x.box !== undefined).map((x) => x.box);
  check('every task box has its number, in the order the app ticks them', seen.join() === boxesOf(blocks).map((_, i) => i).join() && seen.length === 4, `${seen}`);
  w.screen.stop();
}

// ---------- Contacts and groups ----------
{
  const w = world();
  w.screen.start();
  await settle();
  await w.line('/add nonsense');
  check('/add with no link: said', w.D().includes("doesn't look like a cha7 contact link") && took() === '', w.D());
  await w.key(ESC);
  const link = `https://far.example/#c=${KEY}`;
  now += 1000;
  w.screen.input(`\x1b[200~/add ${link}\x1b[201~`);
  await settle();
  await w.key('\x1b[C', ENTER);
  check('/add with a pasted link: the name is asked, the other server is named', w.D().includes('the name you see them under') && w.D().includes('On another server: far.example'), w.D());
  await w.key(...'Zoe', ENTER);
  check('Enter adds them and opens the chat', took() === 'add:KEY:Zoe:far.example:' && w.chats.active === KEY, w.D());
  await w.key(ESC);
  await w.line(`/add ${link}`);
  check('someone I have: their chat opens, nothing is added', took() === '' && w.D().includes('in your contacts already'), w.D());

  await w.open('Ann');
  w.chats.contacts = w.chats.contacts.filter((x) => x.pub !== KEY);
  w.change();
  await w.key(UP, UP, UP);
  await w.line('/add');
  check('/add on a shared contact: its name stands there', w.D().includes('> Zoe'), w.D());
  await w.key(ENTER);
  check('...and Enter adds them, with their server and its key', took() === 'add:KEY:Zoe:far.example:HK');

  await w.key(ESC);
  await w.line('/group');
  await w.key(ENTER);
  check('/group: a name is needed', w.D().includes('Give the group a name'), w.D());
  await w.key(...'Trip', ENTER);
  check('then the contacts, no groups, no strangers', w.D().includes('New group "Trip"') && w.D().includes('[ ] Bo') && !w.D().includes('The group') && !w.D().includes('Eve'), w.D());
  await w.key(TAB, ENTER);
  check('one contact is too few', w.D().includes('Tick at least 2') && took() === '', w.D());
  await w.key(DOWN, TAB, ENTER);
  check('two: asked, with the names', w.D().includes('Make the group "Trip" with Ann, Bo?') && took() === '', w.D());
  let made = () => {};
  w.chats.slowGroup = new Promise((r) => (made = r));
  await w.key(ENTER);
  await w.key(ESC, ...'words', ENTER);
  check('while the server works on it the list stays, and typing goes nowhere', took() === '' && w.D().includes('One moment') && w.chats.active === KEY, w.D());
  made();
  await settle();
  await w.key('\x1b[C');
  check('Enter makes it and opens it', took() === 'group:Trip:ann,bo' && w.chats.active === 'NG', w.D());
  w.screen.stop();
}

// ---------- Mute for a time ----------
{
  const w = world();
  w.screen.start();
  await settle();
  await w.open('Bo');
  await w.line('/mute 8h');
  check('/mute 8h: muted, and until when is said', /^mute:bo:true:\d+$/.test(took()) && w.D().includes('Muted until today, 20:') && w.D().includes('mute'), w.D());
  await w.line('/mute whenever');
  check('/mute with no time in it: said, nothing changes', took() === '' && w.D().includes('/mute and when it ends'), w.D());
  await w.key(CLEAR);
  await w.line('/mute 21.12.2025');
  check('...nor with one that has passed', took() === '' && w.D().includes('/mute and when it ends'), w.D());
  await w.key(CLEAR);
  await w.line('/mute');
  check('/mute alone: until /unmute', took() === 'mute:bo:true:0' && w.D().includes('until /unmute'), w.D());
  await w.line('/unmute');
  check('/unmute', took() === 'mute:bo:false:0');
  w.screen.stop();
}

// ---------- The sound ----------
{
  const w = world();
  w.screen.start();
  await settle();
  const arrive = async (gap: number) => {
    now += gap;
    w.chats.onNotify?.('Ann', 'SECRET', 'ann');
    await settle();
  };
  await arrive(5000);
  check('no sound at first', w.bells() === 0);
  w.change();
  await w.line('/sound maybe');
  check('/sound maybe: said, stays to be put right', w.D().includes('/sound on or /sound off') && w.D().includes('Find: /sound maybe'), w.D());
  await w.key(ESC);
  await w.line('/sound on');
  check('/sound on: heard once, kept on this device', w.bells() === 1 && w.kv.get('tui:sound') === true);
  await arrive(5000);
  await arrive(100);
  check('a message: one sound; the next right behind it: none', w.bells() === 2, String(w.bells()));
  now += 5000;
  w.chats.contacts = w.chats.contacts.map((x) => (x.pub === ME ? { ...x, unread: 1 } : x));
  w.change();
  await settle();
  check('a reminder that came: a sound', w.bells() === 3, String(w.bells()));
  check('nothing but the sound itself went to the terminal for it', w.term.controls.every((x) => x === 7) && notAllowed(w.term).length === 0);
  await w.line('/sound off');
  await arrive(5000);
  check('/sound off: silent again', w.bells() === 3 && w.kv.get('tui:sound') === false);
  await w.line('/find starred');
  check('/find still searches for a word that is also a command', took().includes('search'));
  w.screen.stop();
  check('ended: the app is no longer listened to', w.chats.onNotify === null);
}

// ---------- A low, narrow terminal ----------
{
  const w = world(40);
  w.screen.start();
  await settle();
  await w.open('Notes');
  await w.key(UP, 'v');
  w.term.resize(30, 9);
  w.screen.resize();
  await settle();
  check('a page fits 30 x 9', w.D().includes('Note') && w.D().includes('tent'), w.D());
  await w.key(ESC, 'f');
  check('...and so does a list', w.D().includes('Find:') && w.D().includes('[ ]'), w.D());
  w.screen.stop();
}

// What is said under a line to type in is whole on a narrow screen.
{
  const w = world(44);
  w.screen.start();
  await settle();
  await w.line('/add');
  check('44 columns: the text under the line is wrapped, not cut', w.D().includes('Paste it here') || w.D().replace(/\s+/g, ' ').includes('Paste it here'), w.D());
  w.screen.stop();
}

// ---------- Several paths on one line ----------
{
  const there = new Set(['/a/b c.jpg', '/a/d.txt', '/a/e f.txt', '/a/it\'s.txt'].map((x) => x));
  const L = (s: string) => splitPaths(s, 'linux', (p) => there.has(p)).join('|');
  check('one path with a space, unquoted', L('/a/b c.jpg') === '/a/b c.jpg');
  check('two in quotes', L('"/a/b c.jpg" "/a/d.txt"') === '"/a/b c.jpg"|"/a/d.txt"');
  check('quoted and bare', L('/a/d.txt "/a/b c.jpg"') === '/a/d.txt|"/a/b c.jpg"');
  check('two bare ones', L('/a/d.txt /a/d.txt') === '/a/d.txt|/a/d.txt');
  check('a backslash before a space (not on Windows)', L('/a/b\\ c.jpg /a/e\\ f.txt') === '/a/b\\ c.jpg|/a/e\\ f.txt');
  check('a name with an apostrophe is one path', L("/a/it's.txt") === "/a/it's.txt");
  check('two in quotes, one missing: still two, so the missing one is named', L('"/a/d.txt" "/a/no.txt"') === '"/a/d.txt"|"/a/no.txt"');
  check('words that are no files: one path, as typed', L('/a/no such file.txt') === '/a/no such file.txt');
  const win = new Set(['C:\\x\\a b.jpg', 'C:\\x\\c.jpg']);
  const W = (s: string) => splitPaths(s, 'win32', (p) => win.has(p)).join('|');
  check('Windows: quoted and bare together', W('"C:\\x\\a b.jpg" C:\\x\\c.jpg') === '"C:\\x\\a b.jpg"|C:\\x\\c.jpg');
  check('Windows: as PowerShell writes them', W("& 'C:\\x\\a b.jpg' & 'C:\\x\\c.jpg'") === "'C:\\x\\a b.jpg'|'C:\\x\\c.jpg'");
}

// ---------- Times ----------
{
  const T = (s: string) => {
    const t = parseWhen(s, START);
    return t === null ? null : t - START;
  };
  check('times on their own', T('18:00') === 6 * HOUR && T('9:00') === 21 * HOUR && T('2h') === 2 * HOUR && T('in 90 min') === 1.5 * HOUR && T('24.12. 9am') === 3 * DAY - 3 * HOUR);
  check('no time: null', T('') === null && T('9') === null && T('tomorrow 25:00') === null && T('18:00 and more') === null && T('x'.repeat(100)) === null);
}

console.log(failures ? `\ntui-pages: ${failures} FAILED (${passed} passed)` : `tui-pages: all ${passed} passed`);
process.exit(failures ? 1 : 0);
