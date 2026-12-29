// The chat screen's glue (cli/src/tui/screen.ts) with a stand-in for the
// app's chat controller, a terminal made for the test and a clock that only
// moves when the test says so: which keys count as "someone looks at this
// chat", what is asked before it is done, what never sends by itself.
// No server, no real terminal.
// Run: npm run test:tui

import { ChatScreen } from '../src/tui/screen.ts';
import { QUIET_MS } from '../src/tui/read.ts';
import { canStar } from '../../web/src/lib/star.ts';
import { reactionOf } from '../../shared/src/emoji.ts';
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
/** Lets promises and queued paints run. */
const settle = async () => {
  for (let i = 0; i < 6; i++) await new Promise<void>((r) => setImmediate(r));
};

const ME = 'me';
type Row = Record<string, any>;

/** What the test notes, in order: looking on/off, and the controller's calls. */
let log: string[] = [];
const took = (): string => log.splice(0).join(' ');
let now = 1_000_000;

function world() {
  const kv = new Map<string, unknown>();
  const rows: Record<string, Row[]> = {
    ann: [{ peer: 'ann', id: 'a0', ts: now - 6000, out: true, text: '', deleted: true, starred: true, status: 'sent' }, { peer: 'ann', id: 'a1', ts: now - 5000, out: false, text: 'hello from Ann', status: 'seen' }, { peer: 'ann', id: 'a2', ts: now - 4000, out: true, text: 'my own words', status: 'sent' }],
    bo: [{ peer: 'bo', id: 'b1', ts: now - 3000, out: false, text: 'hello from Bo', status: 'seen' }],
    eve: [{ peer: 'eve', id: 'e1', ts: now - 2000, out: false, text: 'you do not know me', status: 'received' }],
  };
  let hidden = true;
  const chats = {
    status: 'online', error: '', errorPeer: '', queued: 0, unreachable: false, refusedNote: '', clockNote: '', hidePreviews: false,
    hasOlder: false, loadingOlder: false, hasNewer: false, canTrim: false, unreadFrom: null as string | null,
    active: null as string | null, messages: [] as Row[],
    contacts: [
      { pub: 'ann', name: 'Ann', alias: '', status: 'accepted', lastTs: now - 4000, lastText: 'my own words', lastOut: true, unread: 0 },
      { pub: 'bo', name: 'Bo', alias: '', status: 'accepted', lastTs: now - 3000, lastText: 'hello from Bo', lastOut: false, unread: 0 },
      { pub: 'eve', name: 'Eve', alias: '', status: 'request', lastTs: now - 2000, lastText: 'you do not know me', lastOut: false, unread: 1 },
    ] as Row[],
    get sorted() {
      return this.contacts.filter((c) => c.status !== 'request' && !c.archived);
    },
    get archived() {
      return this.contacts.filter((c) => c.archived);
    },
    get requests() {
      return this.contacts.filter((c) => c.status === 'request');
    },
    get unreadTotal() {
      return this.contacts.reduce((n, c) => n + c.unread, 0);
    },
    reminders: [] as Row[], scheduled: [] as Row[], isMuted: (x: Row) => !!x.muted && !(x.mutedUntil <= now), reminderOf: () => undefined, scheduledFor: () => [] as Row[],
    isNotes: () => false,
    readOn(group: boolean) {
      return this.readReceipts && (!group || this.groupReadReceipts);
    },
    memberName: (p: string) => p,
    memberOwnName: (p: string) => p,
    canEdit: (m: Row) => m.out && !m.deleted,
    canDeleteForAll: (m: Row) => m.out && !m.deleted,
    quoteOf: (m: Row) => ({ id: m.id, author: m.out ? ME : m.peer, text: m.text, kind: 'text' }),
    async open(pub: string) {
      log.push(`open:${pub}${hidden ? '(hidden)' : ''}`);
      await null;
      this.active = pub;
      this.messages = rows[pub] ?? [];
      // (The app marks a chat read as it opens, if someone is looking.)
      if (!hidden) this.read(pub);
      changed();
    },
    close() {
      log.push('close');
      this.active = null;
      this.messages = [];
    },
    read(pub: string) {
      const c = this.contacts.find((x) => x.pub === pub)!;
      c.unread = 0;
      rows[pub] = rows[pub].map((m) => (m.status === 'received' ? { ...m, status: 'seen' } : m));
      if (this.active === pub) this.messages = rows[pub];
    },
    async markRead() {
      log.push(`markRead:${this.active}${hidden ? '(hidden)' : ''}`);
      if (this.active && !hidden) this.read(this.active);
      changed();
    },
    /** A message from outside (as the app's inbox would add it). */
    arrive(pub: string, id: string, text: string) {
      const seen = !hidden && this.active === pub;
      const m = { peer: pub, id, ts: now, out: false, text, status: seen ? 'seen' : 'received' };
      rows[pub] = [...rows[pub], m];
      const c = this.contacts.find((x) => x.pub === pub)!;
      if (!seen) c.unread++;
      c.lastText = text;
      c.lastOut = false;
      c.lastTs = now;
      if (this.active === pub) this.messages = rows[pub];
      changed();
    },
    async send(pub: string, text: string, reply?: Row) {
      log.push(`send:${pub}:${JSON.stringify(text)}${reply ? `:re=${reply.id}` : ''}`);
      rows[pub] = [...rows[pub], { peer: pub, id: `s${rows[pub].length}`, ts: now, out: true, text, status: 'sent' }];
      if (this.active === pub) this.messages = rows[pub];
      changed();
    },
    async edit(m: Row, text: string) {
      log.push(`edit:${m.id}:${text}`);
    },
    async react(m: Row, e: string) {
      log.push(`react:${m.id}:${e}`);
    },
    async deleteForMe(m: Row) {
      log.push(`deleteForMe:${m.id}`);
    },
    async deleteForEveryone(m: Row) {
      log.push(`deleteForEveryone:${m.id}`);
    },
    async pinMessage(m: Row) {
      log.push(`pin:${m.id}`);
    },
    async unpinMessage(pub: string) {
      log.push(`unpin:${pub}`);
    },
    async setStarred(m: Row, on: boolean) {
      log.push(`star:${m.id}:${on}`);
    },
    async retry(m: Row) {
      log.push(`retry:${m.id}`);
    },
    readReceipts: false,
    groupReadReceipts: false,
    async setReadReceipts(on: boolean) {
      log.push(`receipts:${on}`);
      this.readReceipts = on;
    },
    async accept(pub: string) {
      log.push(`accept:${pub}`);
      this.contacts.find((x) => x.pub === pub)!.status = 'accepted';
      changed();
    },
    async block(pub: string) {
      log.push(`block:${pub}`);
    },
    async remove(pub: string) {
      log.push(`remove:${pub}`);
    },
    async leaveGroup(pub: string) {
      log.push(`leave:${pub}`);
    },
    async setTimer(pub: string, ttl: number) {
      log.push(`timer:${pub}:${ttl}`);
    },
    async setMuted(pub: string, on: boolean) {
      log.push(`mute:${pub}:${on}`);
    },
    async setMarked(pub: string, on: boolean) {
      log.push(`marked:${pub}:${on}`);
    },
    trimToLatest() {},
  };
  let changed = () => {};
  const core = {
    watchScreen: (_c: unknown, fn: () => void) => ((changed = fn), () => (changed = () => {})),
    displayName: (c: Row) => c.alias || c.name,
    kvGet: async (k: string) => kv.get(k),
    kvSet: async (k: string, v: unknown) => void kv.set(k, v),
    kvDel: async (k: string) => void kv.delete(k),
    shownBlocks: (text: string) => [{ kind: 'p', spans: [{ text }] }],
    runStart: () => true,
    runEnd: () => true,
    countedMem: () => ({}),
    groupStatus: () => 'sent',
    unreached: () => [],
    waitingFor: () => [],
    preview: (m: Row) => m.text,
    quoteText: (q: Row) => q.text,
    pinnable: () => true,
    canStar,
    mentionsIn: () => [],
    activeMembers: () => [],
    ttlLabel: (t: number) => `${t} s`,
    TTL_CHOICES: [{ ttl: 0, label: 'Off' }, { ttl: 3600, label: '1 hour' }, { ttl: 86400, label: '1 day' }, { ttl: 604800, label: '1 week' }],
    REACTIONS: ['A', 'B', 'C', 'D', 'E', 'F'],
    reactionOf,
    NOTE_CUT: 4000,
    safetyNumber: async () => '11111 22222 33333 44444 55555 66666 77777 88888 99999 00000 11111 22222',
  };
  const term = new VTerm(100, 30);
  const screen = new ChatScreen(core as never, chats as never, ME, { cols: () => term.cols, rows: () => term.rows, write: (s) => term.write(s), color: true }, {
    looking: (on) => {
      hidden = !on;
      log.push(on ? 'LOOK' : 'AWAY');
    },
    now: () => now,
  });
  /** One key press (a read of its own, long after the one before), then everything that follows from it. */
  const key = async (...keys: string[]) => {
    for (const k of keys) {
      now += 1000;
      screen.input(k);
      // (An Esc alone is decided a moment later.)
      now += 100;
      (screen as unknown as { tick(): void }).tick();
      await settle();
    }
  };
  /** A word typed: one key after the other, `gap` ms apart. */
  const type = async (word: string, gap: number) => {
    now += 1000;
    for (const ch of word) {
      now += gap;
      screen.input(ch);
      await settle();
    }
  };
  /** Time passes without a key. */
  const pass = async (ms: number) => {
    now += ms;
    (screen as unknown as { tick(): void }).tick();
    await settle();
  };
  return { chats, kv, term, screen, key, type, pass, rows };
}

const ENTER = '\r';
const ESC = '\x1b';
const UP = '\x1b[A';
const DOWN = '\x1b[B';
const TAB = '\t';

// ---------- The read rule, through the real key handling ----------
{
  log = [];
  const w = world();
  w.screen.start();
  await settle();
  check('starting: nobody looks, no chat is opened, nothing is marked', took() === '' && w.term.dump().includes('Ann') && w.term.dump().includes('1 unread'), w.term.dump());
  w.term.resize(90, 28);
  w.screen.resize();
  await settle();
  check('resizing: nothing', took() === '');
  w.chats.arrive('bo', 'b2', 'while the list is shown');
  await settle();
  check('a message arrives: unread, nothing marked', took() === '' && w.chats.contacts[1].unread === 1 && w.term.dump().includes('2 unread'));
  await w.key(DOWN, UP, 'x', '\x7f');
  check('moving through the list, typing a name: nothing', took() === '');
  // (The request is listed first; Ann is the first chat under it.)
  await w.key(DOWN, ENTER);
  check('Enter opens the chat: looking is switched on BEFORE the app opens it (so the app marks it read as it opens)', took() === 'LOOK open:ann', log.join(' '));
  await w.key('h', 'i');
  check('typing in it: still looking, nothing more', took() === '');
  await w.pass(QUIET_MS - 2000);
  check('just under a minute without a key: still looking', took() === '');
  w.chats.arrive('ann', 'a3', 'seen at once');
  await settle();
  check('a message that arrives now is seen', w.rows.ann.at(-1)?.status === 'seen' && w.chats.contacts[0].unread === 0);
  await w.pass(2000);
  check('a minute without a key: off', took() === 'AWAY');
  w.chats.arrive('ann', 'a4', 'nobody looked');
  await settle();
  check('a message that arrives now stays unread, under the "Unread messages" line', w.rows.ann.at(-1)?.status === 'received' && w.chats.contacts[0].unread === 1 && /Unread messages[^a-z]+Ann[^a-z]+nobody looked/.test(w.term.dump()) && took() === '', w.term.dump());
  w.term.resize(100, 30);
  w.screen.resize();
  await w.pass(5 * QUIET_MS);
  check('time and a resize: still unread', took() === '' && w.chats.contacts[0].unread === 1);
  await w.key('\x1b[C');
  check('the next key in the chat: looking again, and the chat is marked read', took() === 'LOOK markRead:ann' && w.chats.contacts[0].unread === 0 && w.rows.ann.at(-1)?.status === 'seen');
  await w.key('\x1b[O');
  check('the terminal reports losing the focus: off at once', took() === 'AWAY');
  w.chats.arrive('ann', 'a5', 'window in the back');
  await settle();
  await w.key('\x1b[I');
  check('getting the focus back is no key: the message stays unread', took() === '' && w.chats.contacts[0].unread === 1);
  await w.key(UP);
  check('Up (to the messages) is a key in the chat: marked', took() === 'LOOK markRead:ann' && w.chats.contacts[0].unread === 0);
  await w.key(DOWN, TAB);
  check('Tab to the chat list: off at once (the chat stays open beside it)', took() === 'AWAY' && w.chats.active === 'ann');
  w.chats.arrive('ann', 'a6', 'keyboard in the list');
  await settle();
  await w.key(DOWN, UP);
  check('keys in the list do not count for the open chat', took() === '' && w.chats.contacts[0].unread === 1);
  await w.key(TAB);
  check('Tab back into the chat: marked', took() === 'LOOK markRead:ann');
  await w.key('\x15', '/', 'h', 'e', 'l', 'p', ENTER);
  check('the help page covers the chat: off', took() === 'AWAY' && w.term.dump().includes('keys and commands'), log.join(' ') + w.term.dump());
  w.chats.arrive('ann', 'a7', 'behind the help page');
  await settle();
  await w.key(DOWN, UP);
  check('keys on the help page do not count', took() === '' && w.chats.contacts[0].unread === 1);
  await w.key(ESC);
  check('closing it is a key in the chat again', took() === 'LOOK markRead:ann');
  await w.key(ESC, DOWN, ENTER);
  check('another chat is opened: the old one is closed first, off, then on for the new one before it opens', took() === 'AWAY close LOOK open:bo', log.join(' '));
  check('... and the app marked it read as it opened', w.chats.contacts[1].unread === 0);
  await w.key(ESC);
  took();
  w.screen.stop();
  check('stopping: nothing is marked', took() === '' && notAllowed(w.term).length === 0 && !w.term.altOn);
}

// ---------- Nothing is done by accident ----------
{
  log = [];
  const w = world();
  w.screen.start();
  await settle();
  await w.key(DOWN, ENTER);
  took();
  // A paste: one event, with line breaks, ending in one.
  await w.key('\x1b[200~rm -rf /\rsecond line\r\x1b[201~');
  check('a paste with line breaks: nothing is sent', took() === '' && w.term.dump().includes('rm -rf /') && w.term.dump().includes('second line'));
  // The same without paste marks (a terminal that has none): text and Enter arrive together.
  await w.key('\x15\x7f\x15\x7f\x15');
  await w.key('line one\rline two\r');
  check('several lines in one read, without paste marks: nothing is sent either', took() === '' && w.term.dump().includes('line two'), log.join(' '));
  await w.key(ENTER);
  check('Enter by itself sends what is in the box, line breaks kept', took() === 'send:ann:"line one\\nline two\\n"', log.join(' '));
  await w.key('/', '/', 'x', ENTER);
  check('// sends a message that starts with /', took() === 'send:ann:"/x"', log.join(' '));
  await w.key('/', 'n', 'o', 'p', 'e', ENTER);
  check('an unknown command is not sent as a message', took() === '' && w.term.dump().includes('No command /nope'));
  await w.key('\x15');

  // Delete: asks, and asks again for everyone; only Enter confirms.
  const onMine = async () => {
    // (To the chat list from wherever the keyboard is, into the box, then up to my message.)
    await w.key(ESC, ESC, TAB, UP, UP, UP);
    took();
  };
  const inBox = () => w.term.dump().includes('Enter send');
  await w.key(UP, UP, UP);
  check('the chosen message is marked', /> +\d\d.\d\d +my own words/.test(w.term.dump()), w.term.dump());
  await w.key('d');
  check('d asks', took() === '' && w.term.dump().includes('for everyone'));
  await w.key('e');
  check('"for everyone" asks again, and wants Enter', took() === '' && w.term.dump().includes('can not be undone') && w.term.dump().includes('Enter: delete for everyone'));
  await w.key('n');
  check('any other key: nothing is deleted, and it says so', took() === '' && !w.term.dump().includes('can not be undone') && w.term.dump().includes('Cancelled'));
  await w.key('d', 'e', ESC);
  check('Esc: nothing is deleted', took() === '');
  await w.key('d', 'e', 'y');
  check('y is no answer: nothing is deleted', took() === '' && !w.term.dump().includes('can not be undone'));
  await w.key('d');
  await w.key('\x1b[200~e\r\x1b[201~');
  check('a paste never answers a question: it takes it back', took() === '' && !w.term.dump().includes('for everyone'), log.join(' '));
  await onMine();
  await w.key('d');
  await w.key('e\r');
  check('nor do keys that arrive together', took() === '' && !w.term.dump().includes('can not be undone'), log.join(' '));
  await onMine();
  await w.key('d', 'e', ENTER);
  check('d, e, Enter: deleted for everyone; the keyboard is back in the box', took() === 'deleteForEveryone:a2' && inBox(), log.join(' '));
  await onMine();
  await w.key('d', 'm');
  check('m (for me) asks too', took() === '' && w.term.dump().includes('It stays for the others'));
  await w.key(ENTER);
  check('Enter: deleted for me', took() === 'deleteForMe:a2' && inBox());
  await onMine();
  await w.key('p');
  check('p asks: pinning shows for the other side too', took() === '' && w.term.dump().includes('Pin this message for everyone in this chat?'));
  await w.key('y');
  check('y is no answer there either', took() === '');
  await onMine();
  await w.key('p', ENTER);
  check('p, Enter: pinned', took() === 'pin:a2' && inBox());
  await onMine();
  await w.key('s');
  check('s stars at once (it harms nobody), and the keyboard is back in the box', took() === 'star:a2:true' && inBox());
  await onMine();
  await w.key('x', '3');
  check('x, then a number: the reaction', took() === 'react:a2:C' && inBox());

  // Any other emoji: /react, typed in the box for the chosen message (the app's own check says what one emoji is).
  /** My reaction on a2, as if it had been set (a new row: the screen draws a row again only when it is another object). */
  const setMine = (e?: string) => {
    w.rows.ann = w.rows.ann.map((m) => (m.id === 'a2' ? { ...m, reactMe: e } : m));
    w.chats.messages = w.rows.ann;
  };
  const PARTY = String.fromCodePoint(0x1f389);
  const FAMILY = String.fromCodePoint(0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467);
  await onMine();
  await w.key('x');
  check('x says how to use another emoji', took() === '' && w.term.dump().includes('another emoji: /react'), w.term.dump());
  await w.key(ESC);
  await w.type('/react ' + PARTY, 90);
  await w.key(ENTER);
  check('/react and an emoji: the reaction to the chosen message', took() === `react:a2:${PARTY}` && inBox(), log.join(' '));
  await onMine();
  await w.type('/react ' + FAMILY, 90);
  await w.key(ENTER);
  check('a joined emoji is one emoji', took() === `react:a2:${FAMILY}`, log.join(' '));
  await onMine();
  await w.type('/react ' + String.fromCodePoint(0x2764), 90);
  await w.key(ENTER);
  check('it is sent in its one spelling (the heart gets its U+FE0F)', took() === `react:a2:${String.fromCodePoint(0x2764, 0xfe0f)}`, log.join(' '));
  for (const [what, junk] of [['a word', 'ok'], ['two emoji', PARTY + PARTY], ['an emoji and text', PARTY + ' yes'], ['a digit', '7']]) {
    await onMine();
    await w.type('/react ' + junk, 90);
    await w.key(ENTER);
    check(`/react ${what}: refused, nothing is sent`, took() === '' && w.term.dump().includes('A reaction is one emoji'), log.join(' ') + w.term.dump());
    await w.key('\x15');
  }
  await onMine();
  await w.type('/react', 90);
  await w.key(ENTER);
  check('/react alone, with no reaction of mine: says so', took() === '' && w.term.dump().includes('You have no reaction on this message'), w.term.dump());
  await w.key('\x15');
  setMine(PARTY);
  await onMine();
  check('a reaction that is not one of the six is shown', new RegExp('my own words[^\\n]*\\n[^\\n]*' + PARTY).test(w.term.dump()), w.term.dump());
  await w.type('/react ' + PARTY, 90);
  await w.key(ENTER);
  check('/react with the emoji I have already: nothing is sent (it would take it back)', took() === '' && w.term.dump().includes('That is your reaction already'), w.term.dump());
  await w.key('\x15');
  await onMine();
  await w.type('/react', 90);
  await w.key(ENTER);
  check('/react alone takes mine back', took() === `react:a2:${PARTY}` && inBox(), log.join(' '));
  await onMine();
  await w.key('x');
  check('x with a reaction of mine that is not one of the six: 0 takes it back', took() === '' && w.term.dump().includes(`yours: ${PARTY}, 0 takes it back`), w.term.dump());
  await w.key('0');
  check('0: taken back', took() === `react:a2:${PARTY}` && inBox());
  setMine();

  // Someone starts typing while the keyboard is still on the messages.
  for (const word of ['delivery', 'dey', 'please', 'xylophone1', 'den', 'dm', 'dye', 'pyjamas', 'deep', 'dmy', 'de', 'demo', 'delete everything']) {
    for (const [how, gap] of [['typed fast', 12], ['typed', 90], ['typed slowly', 320]] as const) {
      for (const tail of ['', ENTER]) {
        await onMine();
        await w.type(word + tail, gap);
        await w.pass(1500);
        const did = took();
        check(`"${word}"${tail ? ' and Enter' : ''} ${how} on a message: nothing is deleted, pinned, reacted to, edited or sent`, !/delete|pin|react|edit|send/.test(did), did);
        await w.key(ESC, ESC, TAB, '\x15');
      }
    }
  }
  await onMine();
  await w.type('hello', 90);
  check('letters that are no command go to the box: just typing works', took() === '' && w.term.dump().includes('> hello') && inBox(), w.term.dump());
  await w.key('\x15');
  await onMine();
  await w.key('d', 'e', 'l', 'i', 'v');
  check('one key a second: the question is taken back, later letters land in the box, nothing is deleted', took() === '' && w.term.dump().includes('> iv'), w.term.dump());
  await w.key('\x15');

  // A deleted message: only what works on it is offered.
  await w.key(UP, '\x1b[H');
  const dumpDel = w.term.dump();
  const hint = dumpDel.split('\n').at(-1) ?? '';
  check('a deleted message shows no "starred", and its hint offers delete only', /> +\d\d.\d\d +You deleted this message *\n/.test(dumpDel) && hint.includes('d delete') && !/star|pin|react|reply|edit/.test(hint), dumpDel);
  await w.key('s');
  check('s on it: refused', took() === '' && w.term.dump().includes('can not be starred'));
  await w.key('p');
  check('p on it: refused', took() === '' && w.term.dump().includes('can not be pinned'));
  await onMine();

  // Read receipts.
  await w.key(ESC);
  await w.type('/receipts', 90);
  await w.key(ENTER);
  check('/receipts says the state, in the words of the app', took() === '' && w.term.dump().includes('Read receipts: off. Contacts see your messages as delivered, never as read'), w.term.dump());
  await w.type('/receipts on', 90);
  await w.key(ENTER);
  check('/receipts on: the app\'s own setting is switched', took() === 'receipts:true' && w.term.dump().includes('Read receipts: on.'), log.join(' '));
  await w.type('/info', 90);
  await w.key(ENTER);
  check('/info shows it', w.term.dump().includes('Read receipts: on on this device'), w.term.dump());
  await w.key(ESC);
  took();
  await w.type('/receipts maybe', 90);
  await w.key(ENTER);
  check('anything else: refused', took() === '' && w.term.dump().includes('Type /receipts on or /receipts off'), log.join(' ') + w.term.dump());
  await w.key('\x15');
  await onMine();
  await w.key('r');
  await w.key('y', 'e', 's', ENTER);
  check('r, text, Enter: sent as a reply to it', took() === 'send:ann:"yes":re=a2', log.join(' '));
  await w.key(UP, UP, UP, UP, 'e');
  check('e on my message: its text is in the box', w.term.dump().includes('Editing your message') && w.term.dump().includes('> my own words'), w.term.dump());
  await w.key('!', ENTER);
  check('Enter saves the edit', took() === 'edit:a2:my own words!', log.join(' '));
  await w.key(UP, UP, UP, UP, UP, 'e');
  check("e on someone else's message: refused", took() === '' && w.term.dump().includes('Only your own messages can be edited'), w.term.dump());

  // A request.
  await w.key(ESC, ESC, 'E', 'v', 'e', ENTER);
  check('a request opens, clearly marked', /open:eve/.test(took()) && w.term.dump().includes('NOT IN YOUR CONTACTS') && w.term.dump().includes('/accept'), w.term.dump());
  await w.key('h', 'i', ENTER);
  check('writing to it is refused until it is answered', took() === '' && w.term.dump().includes('Answer with /accept'));
  await w.key('\x15', '/', 'd', 'e', 'c', 'l', 'i', 'n', 'e', ENTER);
  check('/decline asks first', took() === '' && w.term.dump().includes('Delete the request from Eve'));
  await w.key('n');
  await w.key('/', 'a', 'c', 'c', 'e', 'p', 't', ENTER);
  check('/accept', took() === 'accept:eve' && !w.term.dump().includes('NOT IN YOUR CONTACTS'), log.join(' '));
  await w.key('/', 't', 'i', 'm', 'e', 'r', ' ', '1', 'w', ENTER);
  check('/timer 1w', took() === 'timer:eve:604800', log.join(' '));
  await w.key('/', 't', 'i', 'm', 'e', 'r', ' ', '5', 'm', ENTER);
  check('/timer with a time the app does not offer: refused', took() === '' && w.term.dump().includes('Pick one of'));
  await w.key('\x15', '/', 'l', 'e', 'a', 'v', 'e', ENTER);
  check('/leave outside a group: refused', took() === '' && w.term.dump().includes('You are not in a group here'));

  // Ctrl+C.
  await w.key('\x15', 'd', 'r', 'a', 'f', 't');
  await w.key('\x03');
  let done = false;
  void w.screen.done.then(() => (done = true));
  await settle();
  check('Ctrl+C once: still running, the text is still in the box, the bottom line says what to do', !done && w.term.dump().includes('> draft') && w.term.dump().includes('Press Ctrl+C again to quit'));
  await w.pass(4000);
  await w.key('\x03');
  check('Ctrl+C again much later: asks again instead of quitting', !done && w.term.dump().includes('Press Ctrl+C again to quit'));
  await w.key('\x03');
  check('twice in a row: quits', done);
  w.screen.stop();
  await w.screen.settled();
  check('what was typed is kept as the chat\'s draft', w.kv.get('draft:eve') === 'draft', JSON.stringify([...w.kv]));
  check('the terminal is given back', !w.term.altOn && w.term.cursorShown && !w.term.paste && !w.term.focus);
  check('only the screen\'s own sequences were written', notAllowed(w.term).length === 0 && w.term.controls.length === 0, JSON.stringify(notAllowed(w.term).slice(0, 3)));
}

console.log(failures ? `\ntui-screen: ${failures} FAILED (${passed} passed)` : `tui-screen: all ${passed} passed`);
process.exit(failures ? 1 : 0);
