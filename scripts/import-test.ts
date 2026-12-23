// Unit test for web/src/lib/importer.ts (WhatsApp / Telegram imports). Run: node scripts/import-test.ts
// Sample data is made up here; no real chat is part of the repo.

import { gzip } from '../web/src/lib/link.ts';
import { IMPORT_ORDER_SPAN, audioMime, fileOrderTimes, parseTelegram, parseWhatsApp, parseWhatsAppMd, parseWhatsAppTxt, readExport, readZip } from '../web/src/lib/importer.ts';

let failures = 0;
const check = (name: string, ok: boolean, info = '') => {
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? `  (${info})` : ''}`);
};
const at = (y: number, mo: number, d: number, h: number, mi: number, s = 0) => new Date(y, mo - 1, d, h, mi, s).getTime();

// --- WhatsApp .txt, iPhone / Web style (US dates, 12 h, seconds, invisible marks)
const ios = [
  'Messages and calls are end-to-end encrypted. No one outside of this chat can read them.',
  '[11/16/26, 9:22:21 AM] Ana: ‎<image omitted>',
  '[11/16/26, 9:22:22 AM] Ana: hola :D',
  '[11/16/26, 12:27:13 PM] You: Yeah for sure',
  'and a second line',
  '[11/17/26, 1:52:43 PM] You: me too <This message was edited>',
  '[11/17/26, 1:53:00 PM] Ana: ‎This message was deleted',
  '[11/18/26, 12:23:07 PM] Ana: <video omitted>',
].join('\n');
const t = parseWhatsAppTxt(ios);
check('header and deleted lines skipped', t.length === 5, String(t.length));
check('US date, 12 h and seconds read right', t[1].ts === at(2026, 11, 16, 9, 22, 22) && t[2].ts === at(2026, 11, 16, 12, 27, 13));
check('photo placeholder becomes media', t[0].media?.kind === 'image' && t[0].text === '');
check('a message over two lines is one message', t[2].text === 'Yeah for sure\nand a second line');
check('edited tag removed and kept as a flag', t[3].text === 'me too' && t[3].edited === true);
check('video placeholder', t[4].media?.kind === 'video');

// --- WhatsApp .txt, Android style (day first, 24 h, no seconds)
const android = ['16/11/2026, 09:22 - Ana: hei', '16/11/2026, 21:05 - Bo: moi', '03/12/2026, 08:00 - Ana: <Media omitted>'].join('\n');
const a = parseWhatsAppTxt(android);
check('Android day-first dates and 24 h', a[0].ts === at(2026, 11, 16, 9, 22) && a[1].ts === at(2026, 11, 16, 21, 5) && a[2].ts === at(2026, 12, 3, 8, 0));
check('Android media placeholder', a[2].media?.kind === 'file');
check('ambiguous dates without AM/PM are read day-first', parseWhatsAppTxt('03/04/2026, 10:00 - X: y')[0].ts === at(2026, 4, 3, 10, 0));
check('ambiguous dates with AM/PM are read month-first', parseWhatsAppTxt('[03/04/26, 10:00:00 AM] X: y')[0].ts === at(2026, 3, 4, 10, 0));

// --- Exports "with media": attached files, with or without a caption
const withMedia = [
  '16/11/2026, 09:22 - Ana: IMG-20261116-WA0003.jpg (file attached)',
  'look at this',
  '16/11/2026, 09:23 - Ana: PTT-20261116-WA0004.opus (file attached)',
  '16/11/2026, 09:24 - Bo: VID-20261116-WA0005.mp4 (file attached)',
].join('\n');
const wm = parseWhatsAppTxt(withMedia);
check('Android attached photo, caption kept', wm[0].media?.kind === 'image' && wm[0].media?.file === 'IMG-20261116-WA0003.jpg' && wm[0].text === 'look at this');
check('Android voice note is audio', wm[1].media?.kind === 'audio' && wm[1].media?.file === 'PTT-20261116-WA0004.opus' && wm[1].text === '');
check('Android video attached', wm[2].media?.kind === 'video');
const iosAtt = parseWhatsAppTxt('[11/16/26, 9:22:21 AM] Ana: ‎<attached: 00000012-AUDIO-2026-11-16-09-22-21.opus>');
check('iPhone attached voice note', iosAtt[0].media?.kind === 'audio' && iosAtt[0].media?.file === '00000012-AUDIO-2026-11-16-09-22-21.opus');
check('a sentence with "(file attached)" in it is not media', !parseWhatsAppTxt('16/11/2026, 09:22 - Ana: see the doc (file attached)')[0].media);
check('audio types by name', audioMime('a.opus') === 'audio/ogg' && audioMime('b.m4a') === 'audio/x-m4a' && audioMime('c.mp3') === 'audio/mpeg' && audioMime('d.mp4') === null);

// --- WhatsApp .md with a reply, merged into the .txt
const md = [
  '# WhatsApp Chat Export: Ana',
  '---',
  '## November 16, 2026',
  '[9:22 AM] **Ana:** [Image]',
  '',
  '[9:22 AM] **Ana:** hola :D',
  '',
  '[12:27 PM] **You:**',
  '> _Ana: hola :D_',
  'Yeah for sure',
  'and a second line',
  '',
].join('\n');
const mdm = parseWhatsAppMd(md);
check('.md messages, day heading and quote read', mdm.length === 3 && mdm[2].quote?.sender === 'Ana' && mdm[2].text === 'Yeah for sure\nand a second line');
const merged = parseWhatsApp(ios, md);
check('.md reply attached to the .txt message', merged.msgs[2].replyTo === 1, String(merged.msgs[2].replyTo));
check('"You" is me on WhatsApp', merged.me === 'You' && merged.senders.some((s) => s.id === 'Ana'));
const mdOnly = parseWhatsApp(null, md);
check('.md alone works, with the reply and in order', mdOnly.msgs.length === 3 && mdOnly.msgs[2].replyTo === 1 && mdOnly.msgs[0].ts < mdOnly.msgs[1].ts);

// --- Telegram
const tg = {
  name: 'Jo', type: 'personal_chat', id: 111,
  messages: [
    { id: 1, type: 'message', date: '2026-11-17T01:26:20', date_unixtime: '1794871580', from: 'Jo', from_id: 'user111', text: 'hi', text_entities: [{ type: 'plain', text: 'hi' }] },
    { id: 2, type: 'message', date_unixtime: '1794871600', from: 'Me', from_id: 'user222', text: ['so ', { type: 'bold', text: 'big' }], text_entities: [{ type: 'plain', text: 'so ' }, { type: 'bold', text: 'big' }], reply_to_message_id: 1, edited: '2026-11-17T01:30:00' },
    { id: 3, type: 'message', date_unixtime: '1794871700', from: 'Jo', from_id: 'user111', photo: 'photos/photo_1.jpg', width: 800, height: 600, text: '', text_entities: [], reactions: [{ type: 'emoji', count: 2, emoji: '❤', recent: [{ from_id: 'user222' }] }, { type: 'emoji', count: 1, emoji: '🔥', recent: [{ from_id: 'user111' }] }, { type: 'custom_emoji', count: 1, document_id: 'stickers/x.webp', recent: [{ from_id: 'user111' }] }, { type: 'emoji', count: 1, emoji: 'lol', recent: [{ from_id: 'user222' }] }] },
    { id: 4, type: 'service', date_unixtime: '1794871800', action: 'phone_call' },
    { id: 5, type: 'message', date_unixtime: '1794871900', from: 'Jo', from_id: 'user111', photo: '(File not included. Change data exporting settings to download.)', text: '' },
    { id: 6, type: 'message', date_unixtime: '1794872000', from: 'Jo', from_id: 'user111', file: 'voice_messages/audio_1@17-11-2026_01-33-20.ogg', media_type: 'voice_message', mime_type: 'audio/ogg', duration_seconds: 7, text: '' },
  ],
};
const g = parseTelegram(tg);
check('Telegram: messages read, service skipped', g.msgs.length === 5, String(g.msgs.length));
check('Telegram: I am the id that is not the chat', g.me === 'user222');
check('Telegram: formatting kept as Markdown', g.msgs[1].text === 'so **big**');
check('Telegram: reply and edit kept', g.msgs[1].replyTo === 0 && g.msgs[1].edited === true);
check('Telegram: photo path and size', g.msgs[2].media?.file === 'photos/photo_1.jpg' && g.msgs[2].media?.w === 800);
check(
  'Telegram: any emoji is a reaction, in its one spelling (the heart gets its variation mark); a custom sticker emoji and a text are none',
  g.msgs[2].reactions?.length === 2 && g.msgs[2].reactions[0].e === '❤️' && g.msgs[2].reactions[0].sender === 'user222' && g.msgs[2].reactions[1].e === '🔥' && g.msgs[2].reactions[1].sender === 'user111',
  JSON.stringify(g.msgs[2].reactions),
);
check('Telegram: a photo not included is a placeholder', g.msgs[3].media?.kind === 'image' && !g.msgs[3].media?.file);
check('Telegram: voice note with its length', g.msgs[4].media?.kind === 'audio' && g.msgs[4].media?.file?.endsWith('.ogg') === true && g.msgs[4].media?.dur === 7);
let threw = false;
try {
  parseTelegram({ ...tg, type: 'private_group' });
} catch {
  threw = true;
}
check('Telegram: groups refused', threw);

// --- Zip: a stored entry and a deflated one
function zip(files: { name: string; data: Uint8Array; deflated?: Uint8Array }[]): Uint8Array {
  const enc = new TextEncoder();
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let off = 0;
  for (const f of files) {
    const name = enc.encode(f.name);
    const body = f.deflated ?? f.data;
    const method = f.deflated ? 8 : 0;
    const lh = new DataView(new ArrayBuffer(30));
    lh.setUint32(0, 0x04034b50, true); lh.setUint16(8, method, true);
    lh.setUint32(18, body.length, true); lh.setUint32(22, f.data.length, true); lh.setUint16(26, name.length, true);
    locals.push(new Uint8Array(lh.buffer), name, body);
    const ch = new DataView(new ArrayBuffer(46));
    ch.setUint32(0, 0x02014b50, true); ch.setUint16(10, method, true);
    ch.setUint32(20, body.length, true); ch.setUint32(24, f.data.length, true); ch.setUint16(28, name.length, true); ch.setUint32(42, off, true);
    centrals.push(new Uint8Array(ch.buffer), name);
    off += 30 + name.length + body.length;
  }
  const cd = centrals.reduce((n, b) => n + b.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
  end.setUint32(12, cd, true); end.setUint32(16, off, true);
  const parts = [...locals, ...centrals, new Uint8Array(end.buffer)];
  const out = new Uint8Array(parts.reduce((n, b) => n + b.length, 0));
  let p = 0;
  for (const b of parts) { out.set(b, p); p += b.length; }
  return out;
}
const enc = new TextEncoder();
const gz = await gzip(enc.encode(md));
const raw = gz.subarray(10, gz.length - 8); // gzip = 10-byte header + raw deflate + 8-byte trailer
const z = zip([{ name: 'chat.txt', data: enc.encode(ios) }, { name: 'chat.md', data: enc.encode(md), deflated: raw }]);
const entries = readZip(z);
check('zip lists both files', entries.map((e) => e.name).join() === 'chat.txt,chat.md');
check('zip reads a deflated file', new TextDecoder().decode(await entries[1].read()) === md);
const picked = await readExport('whatsapp', 'chat.zip', z);
check('WhatsApp zip: .txt with the .md replies', picked.chat.msgs.length === 5 && picked.chat.msgs[2].replyTo === 1);
const tz = zip([{ name: 'export/result.json', data: enc.encode(JSON.stringify(tg)) }, { name: 'export/photos/photo_1.jpg', data: new Uint8Array([1, 2, 3]) }]);
const tp = await readExport('telegram', 'export.zip', tz);
check('Telegram zip: result.json and the photo file found', tp.chat.msgs.length === 5 && !!tp.files.get('photos/photo_1.jpg'));

// --- Zip: what a compressed file unpacks to is capped (whatever size the zip states)
{
  const big = new Uint8Array(200_000); // zeros: a few hundred bytes deflated
  const bgz = await gzip(big);
  const packed = bgz.subarray(10, bgz.length - 8);
  // The first entry says it is 1 byte long: the stated size is not what counts.
  const bomb = zip([{ name: 'a.bin', data: new Uint8Array(1), deflated: packed }, { name: 'b.bin', data: big, deflated: packed }]);
  const fails = async (f: () => Promise<unknown>) => f().then(() => '', (e: Error) => e.message);
  check('zip: within the caps a file unpacks whole', (await readZip(bomb)[0].read()).length === 200_000);
  const perEntry = await fails(() => readZip(bomb, 100_000)[0].read());
  check('zip: a file that unpacks past the per-file cap is refused, with a clear error', /too big to unpack/.test(perEntry), perEntry);
  const capped = readZip(bomb, 250_000, 300_000);
  await capped[0].read();
  const total = await fails(() => capped[1].read());
  check('zip: so is the file that takes the zip past its total cap', /too big to unpack/.test(total), total);
}

// --- cha7's own .txt export (lib/export.ts), picked with the WhatsApp button.
// The bug this guards: read as a WhatsApp file, "me" was guessed by message count
// (the other person, if they wrote more), and "Name (edited)" became a third person.
{
  const cha7 = [
    'cha7 chat with Ann',
    'Exported 2026-12-19 13:24',
    '',
    '[2026-11-17 12:56] Ann: hi',
    '[2026-11-17 12:56] Ann: are you there',
    '[2026-11-17 12:56] Ann: [photo]',
    '[2026-11-17 12:57] Ben: yes',
    '[2026-11-17 12:57] Ben (edited): fixed text',
    'and a second line',
    '[2026-11-17 12:58] Ann (edited): sure',
    '  ↳ yes',
    '  (reactions: Ben ❤️)',
    '[2026-11-17 12:58] Ann: [deleted]',
    '[2026-11-17 12:59] * Ben set disappearing messages to 1 day',
    '[2026-11-17 13:00] Ben: [photo] the view: nice',
    '[2026-11-17 13:01] Ann: [file: plan.pdf]',
    '[2026-11-17 13:02] Ben: [view once]',
    '[2026-11-17 13:03] Ann: [audio]',
    '',
  ].join('\n');
  const { chat } = await readExport('whatsapp', 'cha7-Ann.txt', new TextEncoder().encode(cha7));
  const msgs = chat.msgs;
  check('cha7 export: read as cha7, not WhatsApp', chat.source === 'cha7', chat.source);
  check('cha7 export: me is whoever the header does not name, though the other wrote more', chat.me === 'Ben', String(chat.me));
  check('cha7 export: "(edited)" is no third person', chat.senders.length === 2 && chat.senders.every((s) => s.id === 'Ann' || s.id === 'Ben'), chat.senders.map((s) => s.id).join(','));
  check('cha7 export: deleted, view once and lines about the chat are left out', msgs.length === 9, String(msgs.length));
  const edited = msgs.filter((m) => m.edited);
  check('cha7 export: edited ones are marked, both sides', edited.length === 2 && edited.some((m) => m.sender === 'Ben') && edited.some((m) => m.sender === 'Ann'));
  check('cha7 export: a message over two lines stays one', msgs.some((m) => m.text === 'fixed text\nand a second line'), JSON.stringify(msgs.find((m) => m.edited && m.sender === 'Ben')?.text));
  check('cha7 export: a reply shows its quote above it, the reactions line is not text', msgs.some((m) => m.sender === 'Ann' && m.text === '> yes\n\nsure'), JSON.stringify(msgs.find((m) => m.edited && m.sender === 'Ann')?.text));
  check('cha7 export: [photo] is a photo the export left out', msgs.filter((m) => m.media?.kind === 'image').length === 2 && msgs.some((m) => m.media?.kind === 'image' && m.text === 'the view: nice'));
  check('cha7 export: [file: …] and [audio] too', msgs.some((m) => m.media?.kind === 'file' && m.media.file === 'plan.pdf') && msgs.some((m) => m.media?.kind === 'audio'));
  check('cha7 export: local times, in order', msgs[0].ts === at(2026, 11, 17, 12, 56) && msgs.every((m, i) => i === 0 || m.ts >= msgs[i - 1].ts));
  // The same chat exported from the other side: me is Ann there.
  const other = cha7.replace('cha7 chat with Ann', 'cha7 chat with Ben');
  const { chat: c2 } = await readExport('whatsapp', 'x.txt', new TextEncoder().encode(other));
  check('cha7 export from the other side: me is Ann', c2.me === 'Ann', String(c2.me));
  // A WhatsApp file is still read as WhatsApp.
  const { chat: wa } = await readExport('whatsapp', 'wa.txt', new TextEncoder().encode('[11/16/26, 9:22:21 AM] Ana: hola\n[11/16/26, 9:23:00 AM] You: hi'));
  check('a WhatsApp .txt is still WhatsApp', wa.source === 'whatsapp' && wa.me === 'You');
}

// --- Messages the export gave the same time stay in the order of the file
{
  const T = at(2026, 11, 16, 9, 22);
  const same = ['16/11/2026, 09:22 - Ana: one', '16/11/2026, 09:22 - Bo: two', '16/11/2026, 09:22 - Ana: three', '16/11/2026, 09:23 - Bo: four', '16/11/2026, 09:22 - Ana: late line'].join(String.fromCharCode(10));
  const parsed = parseWhatsAppTxt(same);
  const times = fileOrderTimes(parsed.map((m) => m.ts));
  check('same minute: each later message is one millisecond on, in file order', times.join() === [T, T + 1, T + 2, T + 60_000, T + 3].join(), times.join());
  check('same minute: the first keeps the export\'s time exactly, and the parsed messages are not changed', times[0] === parsed[0].ts && parsed.every((m) => m.ts % 60_000 === 0));
  check('same minute: sorted by the kept time, the chat reads in file order', parsed.map((m, i) => ({ m, t: times[i] })).filter((x) => x.m.ts === T).sort((a, b) => a.t - b.t).map((x) => x.m.text).join() === 'one,two,three,late line');
  check('same minute: the same file gives the same times again (a second import moves nothing)', fileOrderTimes(parsed.map((m) => m.ts)).join() === times.join());
  check('different times are left alone', fileOrderTimes([5000, 1000, 9000]).join() === '5000,1000,9000');
  const many = fileOrderTimes(new Array(1500).fill(T));
  check('never out of its second: past 1000 messages with one time, the rest share the last millisecond', many[998] === T + 998 && many[999] === T + IMPORT_ORDER_SPAN && many[1499] === T + IMPORT_ORDER_SPAN && IMPORT_ORDER_SPAN === 999);
  check('no messages: no times', fileOrderTimes([]).length === 0);
}

console.log(failures === 0 ? '\nAll import checks passed.' : `\n${failures} failed.`);
process.exit(failures ? 1 : 0);
