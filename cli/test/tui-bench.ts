// How long one key press keeps the chat screen busy (cli/src/tui/screen.ts):
// the key's handling plus the drawing that follows it, with a stand-in for
// the app's controller, the app's real text formatter, and a terminal that
// only counts bytes. A measurement, not a test: it prints numbers.
// Run: node cli/test/tui-bench.ts [messages] [chats]
//
// While the screen is busy, a letter and the Enter after it can reach the
// program in one read, and Enter then counts as a line break of a paste
// (keys.ts). Under about 20 ms per key that does not happen to a person.

import { ChatScreen } from '../src/tui/screen.ts';
import { shownBlocks } from '../../web/src/lib/markdown.ts';

type Row = Record<string, any>;
const N_MSG = Number(process.argv[2] ?? 500);
const N_CHAT = Number(process.argv[3] ?? 500);
const now = Date.UTC(2026, 11, 1, 12);

const WORDS = 'the quick brown fox jumps over a lazy dog while **bold** words and _slanted_ ones and `code` pass by https://example.org/a/long/path?with=query and \u05e9\u05dc\u05d5\u05dd \u4f60\u597d \ud83d\ude00 again'.split(' ');
function longText(i: number): string {
  const out: string[] = [];
  for (let k = 0; k < 90 + (i % 40); k++) out.push(WORDS[(i * 7 + k * 13) % WORDS.length]);
  return out.join(' ') + (i % 5 === 0 ? '\n\n- one\n- two\n\n> quoted line\n' : '');
}

export function world(nMsg = N_MSG, nChat = N_CHAT) {
  const messages: Row[] = Array.from({ length: nMsg }, (_, i) => ({ peer: 'c0', id: `m${i}`, ts: now - (nMsg - i) * 60_000, out: i % 3 === 0, text: longText(i), status: i % 3 === 0 ? 'read' : 'seen' }));
  const contacts: Row[] = Array.from({ length: nChat }, (_, i) => ({ pub: `c${i}`, name: `Contact number ${i} ${WORDS[i % WORDS.length]}`, alias: '', status: 'accepted', lastTs: now - i * 90_000, lastText: longText(i).slice(0, 80), lastOut: i % 2 === 0, unread: i % 7 === 0 ? 2 : 0 }));
  let changed = () => {};
  const chats = {
    status: 'online', error: '', errorPeer: '', queued: 0, unreachable: false, refusedNote: '', clockNote: '', hidePreviews: false,
    hasOlder: false, loadingOlder: false, hasNewer: false, canTrim: false, unreadFrom: null, active: null as string | null, messages: [] as Row[], contacts,
    readReceipts: true, groupReadReceipts: true, retention: 30 * 86400_000, multi: false, maxFile: 25 * 1048576,
    get sorted() {
      return this.contacts;
    },
    archived: [], requests: [],
    get unreadTotal() {
      return 0;
    },
    isNotes: () => false, readOn: () => true, memberName: (p: string) => p, memberOwnName: (p: string) => p, canEdit: (m: Row) => m.out, canDeleteForAll: (m: Row) => m.out,
    autoOk: () => true,
    quoteOf: (m: Row) => ({ id: m.id, author: 'me', text: m.text, kind: 'text' }),
    async open(pub: string) {
      this.active = pub;
      this.messages = messages;
      changed();
    },
    close() {
      this.active = null;
      this.messages = [];
    },
    async markRead() {},
    trimToLatest() {},
  };
  const core = {
    watchScreen: (_c: unknown, fn: () => void) => ((changed = fn), () => {}),
    displayName: (c: Row) => c.alias || c.name,
    kvGet: async () => undefined, kvSet: async () => {}, kvDel: async () => {},
    shownBlocks, runStart: (all: Row[], i: number) => i === 0 || all[i - 1].out !== all[i].out, runEnd: (all: Row[], i: number) => i === all.length - 1 || all[i + 1].out !== all[i].out,
    countedMem: () => ({}), groupStatus: () => 'sent', unreached: () => [], waitingFor: () => [],
    preview: (m: Row) => m.text, quoteText: (q: Row) => q.text, pinnable: () => true, mentionsIn: () => [], activeMembers: () => [],
    ttlLabel: (t: number) => `${t} s`, TTL_CHOICES: [], REACTIONS: ['A'], NOTE_CUT: 4000, clockNow: () => now, safetyNumber: async () => '',
  };
  let bytes = 0;
  let clock = now;
  const screen = new ChatScreen(core as never, chats as never, 'me', { cols: () => 120, rows: () => 40, write: (s) => void (bytes += s.length), color: true }, { looking: () => {}, now: () => clock });
  const settle = async () => {
    for (let i = 0; i < 4; i++) await new Promise<void>((r) => setImmediate(r));
  };
  /** One key: its handling and the drawing after it, in ms. */
  const press = async (k: string): Promise<number> => {
    clock += 1000;
    await settle();
    const t0 = performance.now();
    screen.input(k);
    // (The drawing is queued as a microtask: it has run when this one is reached.)
    await Promise.resolve();
    await Promise.resolve();
    const t = performance.now() - t0;
    await settle();
    return t;
  };
  return { screen, chats, press, settle, bytes: () => bytes };
}

export function stats(ms: number[]): { median: number; p95: number; max: number } {
  const s = [...ms].sort((a, b) => a - b);
  return { median: s[Math.floor(s.length / 2)], p95: s[Math.floor(s.length * 0.95)], max: s[s.length - 1] };
}

if (process.argv[1]?.endsWith('tui-bench.ts')) {
  const fmt = (name: string, ms: number[]) => {
    const s = stats(ms);
    console.log(`${name.padEnd(58)} median ${s.median.toFixed(2)} ms   p95 ${s.p95.toFixed(2)} ms   max ${s.max.toFixed(2)} ms`);
  };
  const w = world();
  w.screen.start();
  await w.settle();
  const run = async (keys: string[]): Promise<number[]> => {
    const out: number[] = [];
    for (const k of keys) out.push(await w.press(k));
    return out;
  };
  const letters = [...'the quick brown fox jumps over a lazy dog and more words'];
  fmt(`chat list, ${N_CHAT} chats: Down`, await run(Array(40).fill('\x1b[B')));
  fmt(`chat list, ${N_CHAT} chats: a letter (find by name)`, await run([...'contact number']));
  await run(Array(20).fill('\x7f'));
  const first = await w.press('\r');
  console.log(`${`opening the chat (${N_MSG} long messages), first drawing`.padEnd(58)} ${first.toFixed(2)} ms`);
  await w.settle();
  fmt(`open chat, ${N_MSG} messages loaded: typing a letter`, await run(letters));
  fmt('...Enter-sized keys (cursor left)', await run(Array(30).fill('\x1b[D')));
  await w.press('\x15');
  fmt('...Up and Down over the messages', await run([...Array(30).fill('\x1b[A'), ...Array(29).fill('\x1b[B')]));
  fmt('...PageUp (scrolling)', await run(['\x1b', ...Array(20).fill('\x1b[5~')]));
  w.screen.stop();
}
