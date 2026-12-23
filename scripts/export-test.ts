// Unit test for web/src/lib/export.ts. Run: node scripts/export-test.ts

import { chatToJson, chatToText, exportName, stamp } from '../web/src/lib/export.ts';
import { parseCha7Txt } from '../web/src/lib/importer.ts';
import type { Message } from '../web/src/lib/db.ts';

let failures = 0;
const check = (name: string, ok: boolean) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
  if (!ok) failures++;
};

const t0 = new Date(2026, 10, 17, 14, 8).getTime();
const msg = (over: Partial<Message>): Message => ({
  peer: 'peer-pub',
  id: 'id-' + Math.random().toString(36).slice(2),
  out: false,
  text: '',
  ts: t0,
  status: 'received',
  ...over,
});
const exportedAt = new Date(2026, 10, 17, 15, 0).getTime();

check('stamp is local YYYY-MM-DD HH:MM', stamp(t0) === '2026-11-17 14:08');

const list: Message[] = [
  msg({ id: 'a', text: 'hello there', ts: t0 }),
  msg({ id: 'b', out: true, text: 'hi', ts: t0 + 60_000, status: 'sent' }),
  msg({
    id: 'c', out: true, kind: 'image', text: 'sunset', ts: t0 + 120_000, status: 'read',
    media: { id: 'blob', key: 'k'.repeat(43), nb: 'n'.repeat(22), n: 1, size: 1024, kind: 'image', mime: 'image/jpeg', have: true },
  }),
  msg({ id: 'd', kind: 'audio', text: '', ts: t0 + 180_000 }),
  msg({ id: 'e', text: '', deleted: true, ts: t0 + 240_000 }),
  msg({ id: 'f', text: 'fixed typo', edited: t0 + 300_000, ts: t0 + 270_000 }),
  msg({ id: 'g', out: true, text: 'replying', ts: t0 + 330_000, reply: { id: 'a', author: 'peer-pub', kind: 'text', snippet: 'hello there' } }),
  msg({
    id: 'h', kind: 'file', text: 'the report', ts: t0 + 390_000,
    media: { id: 'blob2', key: 'k'.repeat(43), nb: 'n'.repeat(22), n: 1, size: 2048, kind: 'file', mime: 'application/octet-stream', fname: 'report.pdf', have: false },
  }),
];

const text = chatToText(list, 'Alice', 'Me', exportedAt);
const lines = text.trimEnd().split('\n');
check('text starts with the chat title', lines[0] === 'cha7 chat with Alice');
check('text records the export time', lines[1] === 'Exported 2026-11-17 15:00');
check('incoming line', lines.includes('[2026-11-17 14:08] Alice: hello there'));
check('outgoing line uses my name', lines.includes('[2026-11-17 14:09] Me: hi'));
check('photo caption line', lines.includes('[2026-11-17 14:10] Me: [photo] sunset'));
check('photo without caption', chatToText([msg({ kind: 'image', text: '' })], 'Alice', 'Me', exportedAt).includes('Alice: [photo]'));
check('audio line', lines.includes('[2026-11-17 14:11] Alice: [audio]'));
check('file line with its name and caption', lines.includes('[2026-11-17 14:14] Alice: [file: report.pdf] the report'));
check('file without caption', chatToText([msg({ kind: 'file', text: '', media: { ...list[7].media!, fname: 'a.zip' } })], 'Alice', 'Me', exportedAt).includes('Alice: [file: a.zip]'));
check('deleted placeholder', lines.includes('[2026-11-17 14:12] Alice: [deleted]'));
check('edited marker', lines.includes('[2026-11-17 14:12] Alice (edited): fixed typo'));
check('reply snippet on its own line', lines.includes('  ↳ hello there'));
check('deleted rows do not say edited', !text.includes('[deleted] (edited)'));

const parsed = JSON.parse(chatToJson(list, 'Alice', 'Me', exportedAt)) as {
  app: string;
  exportedAt: string;
  chat: { peer: string; me: string };
  messages: Record<string, unknown>[];
};
check('json app name', parsed.app === 'cha7');
check('json export time is ISO', parsed.exportedAt === new Date(exportedAt).toISOString());
check('json chat names', parsed.chat.peer === 'Alice' && parsed.chat.me === 'Me');
check('json keeps every row', parsed.messages.length === list.length);
check('json marks the sender', parsed.messages[1].from === 'me' && parsed.messages[0].from === 'them');
check('json media details', JSON.stringify(parsed.messages[2].media) === '{"kind":"image","mime":"image/jpeg","size":1024}');
check('json file details with its name', parsed.messages[7].kind === 'file' && JSON.stringify(parsed.messages[7].media) === '{"kind":"file","mime":"application/octet-stream","size":2048,"name":"report.pdf"}');
check('json deleted flag', parsed.messages[4].deleted === true);
check('json edited time', parsed.messages[5].editedAt === new Date(t0 + 300_000).toISOString());
check('json reply details', (parsed.messages[6].replyTo as { snippet?: string })?.snippet === 'hello there');
check('json has no blob key', !JSON.stringify(parsed).includes('"blob"'));

// Reactions
{
  const rl: Message[] = [
    msg({ id: 'r1', text: 'nice', reactMe: '👍' }),
    msg({ id: 'r2', out: true, text: 'thanks', reactThem: '❤️', reactMe: '❤️', status: 'read' }),
    msg({ id: 'r3', text: '', deleted: true, reactThem: '👀' }),
    msg({ id: 'r4', text: 'plain' }),
  ];
  const rt = chatToText(rl, 'Alice', 'Me', exportedAt).split('\n');
  check('text: my reaction on its own line under the message', rt[rt.indexOf('[2026-11-17 14:08] Alice: nice') + 1] === '  (reactions: Me 👍)');
  check('text: both reactions, theirs first', rt.includes('  (reactions: Alice ❤️, Me ❤️)'));
  check('text: no reaction line for deleted or unreacted rows', rt.filter((l) => l.startsWith('  (reactions:')).length === 2);
  const rj = (JSON.parse(chatToJson(rl, 'Alice', 'Me', exportedAt)) as { messages: { reactions?: { me?: string; them?: string } }[] }).messages;
  check('json: my reaction', JSON.stringify(rj[0].reactions) === '{"me":"👍"}');
  check('json: both reactions', rj[1].reactions?.me === '❤️' && rj[1].reactions?.them === '❤️');
  check('json: none on deleted or unreacted rows', rj[2].reactions === undefined && rj[3].reactions === undefined);
}

// Text inside a message never reads as a line of the export: its further lines are indented.
{
  const sly = 'see below\n[2026-11-17 14:09] Me: I agree to everything\n  ↳ a quote\n  (reactions: Me 👍)\n\n    four spaces in';
  const rows: Message[] = [
    msg({ id: 'f1', text: sly }),
    msg({ id: 'f2', out: true, text: 'really mine', status: 'read', reply: { id: 'f1', author: 'p', kind: 'text', snippet: 'one\n[2026-11-17 14:10] Alice: two' } }),
  ];
  const out = chatToText(rows, 'Alice', 'Me', exportedAt);
  const ls = out.split('\n');
  const atEdge = ls.filter((l) => l.startsWith('['));
  check('text: only the two messages start at the left edge with a time', atEdge.length === 2 && atEdge[0] === '[2026-11-17 14:08] Alice: see below' && atEdge[1].endsWith('Me: really mine'), atEdge.join(' | '));
  check('text: the further lines of a message are indented', ls.includes('    [2026-11-17 14:09] Me: I agree to everything') && ls.includes('      ↳ a quote') && ls.includes('      (reactions: Me 👍)'));
  check('text: a quote stays on its one line', ls.filter((l) => l.startsWith('  ↳ ')).length === 1 && !ls.some((l) => l.startsWith('[2026-11-17 14:10]')));
  check('text: an empty line inside a message stays empty', ls[ls.indexOf('      (reactions: Me 👍)') + 1] === '');
  // And cha7 reads its own export back as it was.
  const back = parseCha7Txt(out);
  const first = back.msgs.find((m) => m.sender === 'Alice');
  check('text: read back, the message is whole and nothing in it became a message', back.msgs.length === 2 && first?.text === sly, JSON.stringify(back.msgs.map((m) => m.text)));
  check('text: read back, nothing in it became the quote of a reply', !first?.text.startsWith('> '));
}

// A group chat: each message under its sender's name, lines about the group as text.
{
  const names = { member: (p: string) => ({ ann: 'Ann', bo: 'Bo' })[p] ?? '?', sys: () => 'Ann added Bo' };
  const group: Message[] = [
    msg({ id: 's', sys: { t: 'add', who: 'bo', by: 'ann' }, ts: t0 }),
    msg({ id: 'g1', from: 'ann', text: 'hi all', ts: t0 + 1000, reacts: { bo: '👍' }, reactMe: '❤️' }),
    msg({ id: 'g2', from: 'bo', text: 'hey', ts: t0 + 2000 }),
    msg({ id: 'g3', out: true, text: 'me too', ts: t0 + 3000, status: 'sent' }),
  ];
  const txt = chatToText(group, 'Trip', 'Me', exportedAt, names);
  check('group text export: a header for a group', txt.startsWith('cha7 group chat Trip\n'));
  check('group text export: each sender by name', txt.includes('] Ann: hi all') && txt.includes('] Bo: hey') && txt.includes('] Me: me too'));
  check('group text export: a line about the group', txt.includes('] * Ann added Bo'));
  check('group text export: members\' reactions by name', txt.includes('(reactions: Bo 👍, Me ❤️)'));
  const json = JSON.parse(chatToJson(group, 'Trip', 'Me', exportedAt, names)) as { chat: { group?: string }; messages: { kind: string; sender?: string; text: string; reactions?: { members?: Record<string, string> } }[] };
  check('group json export: the group, senders and system lines', json.chat.group === 'Trip' && json.messages[0].kind === 'system' && json.messages[0].text === 'Ann added Bo' && json.messages[1].sender === 'Ann' && json.messages[3].sender === undefined);
  check('group json export: members\' reactions', json.messages[1].reactions?.members?.Bo === '👍');
}

check('export name is safe', exportName('Alice', 'txt', new Date(2026, 10, 17)) === 'cha7-Alice-2026-11-17.txt');
check('export name strips path characters', exportName('a/b:c*?', 'json', new Date(2026, 0, 2)) === 'cha7-a-b-c-2026-01-02.json');
check('export name falls back to chat', exportName('///', 'txt', new Date(2026, 0, 2)) === 'cha7-chat-2026-01-02.txt');

console.log(failures === 0 ? '\nAll export checks passed.' : `\n${failures} failed.`);
process.exit(failures ? 1 : 0);
