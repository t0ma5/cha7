// Importing chat history from WhatsApp and Telegram exports into a cha7 chat.
// Pure (no IndexedDB, no DOM), so it can be tested in node.
//
// Everything happens on this device: the file is read here, nothing is sent
// to the server or to the contact. Imported messages are kept like any other
// (backups, device links) and marked `imported`.
//
// Formats:
// - WhatsApp: the export zip holds `<chat>.txt` and (WhatsApp Web) `<chat>.md`.
//   The .txt is the main source: times to the second. The .md adds the one
//   thing the .txt lacks, which message a reply quotes. Either alone works.
// - Telegram Desktop: `result.json` (a 1:1 chat), alone or zipped with its
//   folder so the photos come along.
// - cha7's own .txt export (lib/export.ts), picked with the WhatsApp button:
//   its header names the other person, so "me" is known, not guessed.

import { reactionOf, type Reaction } from '@cha7/shared';

export type ImportSource = 'whatsapp' | 'telegram' | 'cha7';

/** The source's name, as the app shows it. */
export const sourceName = (s: ImportSource): string => ({ whatsapp: 'WhatsApp', telegram: 'Telegram', cha7: 'cha7' })[s];

/** One message as read from an export, before it is placed in a chat. */
export interface RawMsg {
  ts: number;
  /** Sender as the export names it (WhatsApp: the name; Telegram: from_id). */
  sender: string;
  text: string;
  /** Media the export left out, or a file inside the zip. */
  media?: { kind: 'image' | 'video' | 'audio' | 'file'; file?: string; w?: number; h?: number; dur?: number };
  edited?: boolean;
  /** Index (in `msgs`) of the message this one replies to. */
  replyTo?: number;
  /** Reactions by sender: each one emoji (shared/src/emoji.ts); anything else the export had is left out. */
  reactions?: { sender: string; e: Reaction }[];
}

export interface ParsedChat {
  source: ImportSource;
  /** Everyone who wrote, with a display name and a message count, most active first. */
  senders: { id: string; name: string; count: number }[];
  /** Best guess of which sender is me ("You" on WhatsApp; the other id on Telegram). */
  me: string | null;
  msgs: RawMsg[];
}

/** Most milliseconds `fileOrderTimes` adds: an imported message never leaves the second its export gave it. */
export const IMPORT_ORDER_SPAN = 999;

/**
 * The times imported messages are kept under, from the times the export
 * gave (in file order). An export often names only the minute, so several
 * messages share one time; the chat sorts by time, and they would come out
 * in any order. Each later message with a time already seen gets one more
 * millisecond (at most IMPORT_ORDER_SPAN), so the chat shows them in the
 * order of the file. The first one keeps its time exactly.
 */
export function fileOrderTimes(ts: readonly number[]): number[] {
  const seen = new Map<number, number>();
  return ts.map((t) => {
    const n = seen.get(t) ?? 0;
    seen.set(t, n + 1);
    return t + Math.min(n, IMPORT_ORDER_SPAN);
  });
}

// ---------- Zip (stored or deflated entries, no zip64) ----------

export interface ZipEntry {
  name: string;
  read: () => Promise<Uint8Array>;
}

const u16 = (b: Uint8Array, o: number) => b[o] | (b[o + 1] << 8);
const u32 = (b: Uint8Array, o: number) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;

export function isZip(b: Uint8Array): boolean {
  return b.length > 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04;
}

/** Most one compressed file of a zip may unpack to (a hostile zip can't fill memory). */
export const MAX_ZIP_ENTRY = 256 * 1024 * 1024;
/** Most all compressed files read from one zip may unpack to, together. */
export const MAX_ZIP_TOTAL = 2 * 1024 * 1024 * 1024;
const ZIP_TOO_BIG = 'A file in that zip is too big to unpack here.';

/**
 * Lists a zip's files. Reads each one only when asked (`read`). What a
 * compressed file unpacks to is capped, each (`maxEntry`) and all that are
 * read together (`maxTotal`): the sizes the zip states are not trusted, the
 * bytes are counted as they come out.
 */
export function readZip(b: Uint8Array, maxEntry = MAX_ZIP_ENTRY, maxTotal = MAX_ZIP_TOTAL): ZipEntry[] {
  let unpacked = 0;
  // End of central directory: the last 0x06054b50 within the last 64 KB.
  let eocd = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 65_557); i--) {
    if (u32(b, i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('That zip file is damaged.');
  const count = u16(b, eocd + 10);
  let p = u32(b, eocd + 16);
  if (p === 0xffffffff || count === 0xffff) throw new Error('That zip file is too big to read here.');
  const out: ZipEntry[] = [];
  const dec = new TextDecoder();
  for (let i = 0; i < count; i++) {
    if (u32(b, p) !== 0x02014b50) throw new Error('That zip file is damaged.');
    const method = u16(b, p + 10);
    const size = u32(b, p + 20);
    const nameLen = u16(b, p + 28);
    const extraLen = u16(b, p + 30);
    const commentLen = u16(b, p + 32);
    const local = u32(b, p + 42);
    const name = dec.decode(b.subarray(p + 46, p + 46 + nameLen));
    p += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith('/')) continue; // a folder
    out.push({
      name,
      read: async () => {
        if (u32(b, local) !== 0x04034b50) throw new Error('That zip file is damaged.');
        const start = local + 30 + u16(b, local + 26) + u16(b, local + 28);
        const data = b.subarray(start, start + size);
        if (method === 0) return data;
        if (method !== 8) throw new Error('That zip file uses a compression this app can’t read.');
        const reader = new Blob([data as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
        const parts: Uint8Array[] = [];
        let n = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          n += value.length;
          unpacked += value.length;
          if (n > maxEntry || unpacked > maxTotal) {
            await reader.cancel().catch(() => {});
            throw new Error(ZIP_TOO_BIG);
          }
          parts.push(value);
        }
        const out = new Uint8Array(n);
        let at = 0;
        for (const part of parts) {
          out.set(part, at);
          at += part.length;
        }
        return out;
      },
    });
  }
  return out;
}

// ---------- WhatsApp .txt ----------

/** Invisible marks WhatsApp puts around names and times. */
const clean = (s: string) => s.replace(/[‎‏‪-‮⁦-⁩]/g, '').replace(/[  ]/g, ' ');

// [11/16/26, 9:22:21 AM] Name: text        (iPhone, WhatsApp Web)
// 16/11/2026, 09:22 - Name: text           (Android)
const WA_LINE =
  /^\[?(\d{1,4})[./-](\d{1,2})[./-](\d{1,4}),?\s+(\d{1,2})[:.](\d{2})(?:[:.](\d{2}))?\s*([AaPp]\.?\s?[Mm]\.?)?\]?\s*(?:-\s+)?([^:]{1,80}?):\s?(.*)$/;

/** Lines WhatsApp writes itself, not messages. */
const WA_SYSTEM = /end-to-end encrypted|security code (?:changed|with)|^this message was deleted\.?$|^you deleted this message\.?$|disappearing messages|^missed (?:voice|video) call/i;

const WA_MEDIA: [RegExp, NonNullable<RawMsg['media']>['kind']][] = [
  [/^<?(?:image|photo) omitted>?$|^\[image\]$/i, 'image'],
  [/^<?(?:video|gif) omitted>?$|^\[(?:video|gif)\]$/i, 'video'],
  [/^<?audio omitted>?$|^\[(?:audio|voice message)\]$/i, 'audio'],
  [/^<?(?:sticker|document|media|contact card) omitted>?$|^\[(?:sticker|document|file)\]$/i, 'file'],
];

const EDITED_TAG = /\s*<This message was edited>$/i;

/** Kind of an attached file, by its name. */
function fileKind(f: string): NonNullable<RawMsg['media']>['kind'] {
  return /\.(jpe?g|png|webp|heic)$/i.test(f) ? 'image' : /\.(mp4|mov|3gp)$/i.test(f) ? 'video' : /\.(opus|ogg|m4a|mp3|aac|wav)$/i.test(f) ? 'audio' : 'file';
}

/**
 * Media in a WhatsApp message: iPhone writes `<attached: 00000012-PHOTO-….jpg>`,
 * Android `IMG-20261116-WA0003.jpg (file attached)`. A caption may follow on
 * the next lines; it stays the message text.
 */
function waMedia(text: string): { media: NonNullable<RawMsg['media']>; text: string } | undefined {
  const t = text.trim();
  const [first, ...rest] = t.split('\n');
  const head = first.trim();
  const att = /^<attached:\s*(.+?)>$/i.exec(head) ?? /^(\S.*?\.[a-z0-9]{2,5}) \(file attached\)$/i.exec(head);
  if (att) return { media: { kind: fileKind(att[1]), file: att[1] }, text: rest.join('\n').trim() };
  for (const [re, kind] of WA_MEDIA) if (re.test(t)) return { media: { kind }, text: '' };
  return undefined;
}

interface WaRaw {
  a: number;
  b: number;
  c: number;
  h: number;
  m: number;
  s: number;
  ampm: string;
  sender: string;
  text: string;
}

/** Day / month / year order, decided from the whole file. */
function dateOrder(rows: WaRaw[]): 'dmy' | 'mdy' | 'ymd' {
  if (rows.some((r) => r.a > 31)) return 'ymd';
  if (rows.some((r) => r.a > 12)) return 'dmy';
  if (rows.some((r) => r.b > 12)) return 'mdy';
  return rows.some((r) => r.ampm) ? 'mdy' : 'dmy'; // AM/PM is mostly US-style
}

function waTime(r: WaRaw, order: 'dmy' | 'mdy' | 'ymd'): number {
  let [d, mo, y] = order === 'dmy' ? [r.a, r.b, r.c] : order === 'mdy' ? [r.b, r.a, r.c] : [r.c, r.b, r.a];
  if (y < 100) y += 2000;
  let h = r.h;
  const pm = /^p/i.test(r.ampm);
  if (r.ampm) h = (h % 12) + (pm ? 12 : 0);
  return new Date(y, mo - 1, d, h, r.m, r.s).getTime();
}

export function parseWhatsAppTxt(input: string): RawMsg[] {
  const rows: WaRaw[] = [];
  for (const raw of input.replace(/\r\n?/g, '\n').split('\n')) {
    const line = clean(raw);
    const m = WA_LINE.exec(line);
    if (m) {
      rows.push({
        a: +m[1], b: +m[2], c: +m[3], h: +m[4], m: +m[5], s: m[6] ? +m[6] : 0,
        ampm: (m[7] ?? '').replace(/[.\s]/g, ''), sender: m[8].trim(), text: m[9],
      });
    } else if (rows.length) {
      rows[rows.length - 1].text += '\n' + line; // a message over several lines
    }
    // Lines before the first message (WhatsApp's own header) are skipped.
  }
  const order = dateOrder(rows);
  const out: RawMsg[] = [];
  for (const r of rows) {
    let text = r.text.trim();
    if (!text || WA_SYSTEM.test(text)) continue;
    const edited = EDITED_TAG.test(text);
    if (edited) text = text.replace(EDITED_TAG, '');
    const att = waMedia(text);
    out.push({ ts: waTime(r, order), sender: r.sender, text: att ? att.text : text, ...(att ? { media: att.media } : {}), ...(edited ? { edited } : {}) });
  }
  return out;
}

// ---------- cha7's own .txt export ----------
// "cha7 chat with <name>", "Exported …", then `[YYYY-MM-DD HH:MM] Name: text`,
// "Name (edited): text" for an edited one, "  ↳ quote" under a reply,
// "  (reactions: …)" and "[…] * …" lines about the chat (lib/export.ts).
// A message's further lines are indented by four spaces (an export from
// before 23.12.26 has them at the left edge: read as before).
// Times are the exporting device's local time, to the minute.

const CHA7_HEAD = /^cha7 chat with (.+)$/;
/** What a message's further lines start with (lib/export.ts EXPORT_INDENT). */
const CHA7_INDENT = '    ';
const CHA7_LINE = /^\[(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})\] (.*)$/;
const CHA7_SENDER = /^(.+?)( \(edited\))?: ([\s\S]*)$/;
const CHA7_MEDIA: [RegExp, NonNullable<RawMsg['media']>['kind']][] = [
  [/^\[photo\](?: ([\s\S]*))?$/, 'image'],
  [/^\[video\](?: ([\s\S]*))?$/, 'video'],
  [/^\[audio\](?: ([\s\S]*))?$/, 'audio'],
];
/** What the export writes instead of a message that is gone or was never exportable: nothing to import. */
const CHA7_NOTHING = /^\[(?:deleted|view once|disappearing message)\]$/;

/** A cha7 chat export (not a group's): its first two lines say so. */
export function isCha7Export(text: string): boolean {
  const [a = '', b = ''] = text.replace(/^﻿/, '').split(/\r?\n/, 2);
  return CHA7_HEAD.test(a) && b.startsWith('Exported ');
}

export function parseCha7Txt(input: string): ParsedChat {
  const lines = input.replace(/^﻿/, '').replace(/\r\n?/g, '\n').split('\n');
  const peer = CHA7_HEAD.exec(lines[0] ?? '')?.[1] ?? '';
  const msgs: RawMsg[] = [];
  let cur: { ts: number; sender: string; body: string; quote: string; edited: boolean } | null = null;
  const flush = () => {
    if (!cur) return;
    const c = cur;
    cur = null;
    const body = c.body.trim();
    if (!body || CHA7_NOTHING.test(body)) return;
    // A reply: the export has only the quoted text, shown as a quote above the message.
    const withQuote = (t: string) => (c.quote ? `> ${c.quote}${t ? `\n\n${t}` : ''}` : t);
    let media: RawMsg['media'];
    let text = body;
    for (const [re, kind] of CHA7_MEDIA) {
      const m = re.exec(body);
      if (m) {
        media = { kind };
        text = (m[1] ?? '').trim();
        break;
      }
    }
    const file = /^\[file: (.+?)\]$/.exec(body.split('\n')[0]);
    if (!media && file) {
      media = { kind: 'file', file: file[1] };
      text = body.split('\n').slice(1).join('\n').trim();
    }
    msgs.push({ ts: c.ts, sender: c.sender, text: withQuote(text), ...(media ? { media } : {}), ...(c.edited ? { edited: true } : {}) });
  };
  let skip = false;
  for (const line of lines.slice(2)) {
    const m = CHA7_LINE.exec(line);
    if (!m) {
      if (skip || !cur) continue;
      // An indented line belongs to the message above it, whatever it looks like.
      if (line.startsWith(CHA7_INDENT)) cur.body += '\n' + line.slice(CHA7_INDENT.length);
      else if (line.startsWith('  ↳ ')) cur.quote = line.slice(4).trim();
      else if (!line.startsWith('  (reactions: ')) cur.body += '\n' + line;
      continue;
    }
    flush();
    skip = false;
    const [, y, mo, d, h, mi, rest] = m;
    // A line about the chat (a timer set, a message pinned): not a message.
    if (rest.startsWith('* ')) {
      skip = true;
      continue;
    }
    // The other person is named in the header; anyone else is the one who exported it.
    let sender: string;
    let edited = false;
    let body: string;
    if (peer && rest.startsWith(`${peer} (edited): `)) [sender, edited, body] = [peer, true, rest.slice(peer.length + 11)];
    else if (peer && rest.startsWith(`${peer}: `)) [sender, body] = [peer, rest.slice(peer.length + 2)];
    else {
      const s = CHA7_SENDER.exec(rest);
      if (!s) {
        skip = true;
        continue;
      }
      [sender, edited, body] = [s[1], !!s[2], s[3]];
    }
    cur = { ts: new Date(+y, +mo - 1, +d, +h, +mi).getTime(), sender, body, quote: '', edited };
  }
  flush();
  const chat = finish('cha7', msgs, (id) => id, null);
  // Me: whoever is not the person the header names.
  chat.me = chat.senders.find((s) => s.id !== peer)?.id ?? null;
  return chat;
}

// ---------- WhatsApp .md (WhatsApp Web) ----------

interface MdMsg {
  /** Day (from the "## November 16, 2026" heading) plus the minute. */
  ts: number;
  sender: string;
  text: string;
  media?: RawMsg['media'];
  quote?: { sender: string; text: string };
}

const MD_DAY = /^##\s+(.+)$/;
const MD_MSG = /^\[(\d{1,2})[:.](\d{2})(?:\s*([AaPp])\.?\s?[Mm]\.?)?\]\s*\*\*(.+?):\*\*\s?(.*)$/;
const MD_QUOTE = /^>\s*_(.+?):\s(.*)_\s*$/;

export function parseWhatsAppMd(input: string): MdMsg[] {
  const out: MdMsg[] = [];
  let day = NaN;
  let cur: MdMsg | null = null;
  const flush = () => {
    if (!cur) return;
    cur.text = cur.text.trim();
    const att = waMedia(cur.text);
    if (att) {
      cur.media = att.media;
      cur.text = att.text;
    }
    if (cur.text || cur.media) out.push(cur);
    cur = null;
  };
  for (const raw of input.replace(/\r\n?/g, '\n').split('\n')) {
    const line = clean(raw);
    const d = MD_DAY.exec(line);
    if (d) {
      flush();
      const t = Date.parse(d[1]);
      day = Number.isNaN(t) ? NaN : new Date(new Date(t).getFullYear(), new Date(t).getMonth(), new Date(t).getDate()).getTime();
      continue;
    }
    const m = MD_MSG.exec(line);
    if (m && Number.isFinite(day)) {
      flush();
      let h = +m[1];
      if (m[3]) h = (h % 12) + (/p/i.test(m[3]) ? 12 : 0);
      cur = { ts: day + h * 3_600_000 + +m[2] * 60_000, sender: m[4].trim(), text: m[5] };
      continue;
    }
    if (!cur) continue;
    if (line === '---') {
      flush();
      continue;
    }
    const q = MD_QUOTE.exec(line);
    if (q && !cur.quote && !cur.text.trim()) {
      cur.quote = { sender: q[1].trim(), text: q[2].trim() };
      continue;
    }
    cur.text += (cur.text ? '\n' : '') + line;
  }
  flush();
  return out;
}

/** Finds the message a quote points to: the latest earlier one by that sender whose text starts with the quote. */
function findQuoted(msgs: RawMsg[], before: number, q: { sender: string; text: string }): number | undefined {
  const t = q.text.replace(/…$/, '').trim();
  const isMedia = /^(?:image|photo|video|audio|sticker|gif|document)$/i.test(t);
  for (let i = before - 1; i >= 0; i--) {
    const m = msgs[i];
    if (m.sender !== q.sender) continue;
    if (isMedia ? !!m.media : m.text && (m.text.startsWith(t) || t.startsWith(m.text))) return i;
  }
  return undefined;
}

/** WhatsApp: the .txt (if any) with the replies from the .md (if any). */
export function parseWhatsApp(txt: string | null, md: string | null): ParsedChat {
  let msgs: RawMsg[];
  const mdMsgs = md ? parseWhatsAppMd(md) : [];
  if (txt) {
    msgs = parseWhatsAppTxt(txt);
    // Attach the .md's quotes: same sender, same minute, same text.
    let from = 0;
    for (const q of mdMsgs) {
      if (!q.quote) continue;
      for (let i = from; i < msgs.length; i++) {
        const m = msgs[i];
        const sameMinute = Math.floor(m.ts / 60_000) === Math.floor(q.ts / 60_000);
        if (sameMinute && m.sender === q.sender && (m.text.trim() === q.text || (!!m.media && !!q.media))) {
          const at = findQuoted(msgs, i, q.quote);
          if (at !== undefined) m.replyTo = at;
          from = i + 1;
          break;
        }
      }
    }
  } else {
    // .md only: minutes, so keep the file's order within a minute.
    msgs = mdMsgs.map((m, i) => ({ ts: m.ts + (i % 60_000), sender: m.sender, text: m.text, ...(m.media ? { media: m.media } : {}) }));
    mdMsgs.forEach((m, i) => {
      if (m.quote) {
        const at = findQuoted(msgs, i, m.quote);
        if (at !== undefined) msgs[i].replyTo = at;
      }
    });
  }
  return finish('whatsapp', msgs, (id) => id, /^you$/i);
}

// ---------- Telegram result.json ----------

type TgEntity = { type?: string; text?: string };

/** The text without the line breaks at its start and its end. */
function trimBreaks(t: string): string {
  let a = 0;
  let b = t.length;
  while (a < b && t[a] === '\n') a++;
  while (b > a && t[b - 1] === '\n') b--;
  return t.slice(a, b);
}

/** Telegram's text pieces as Markdown (**bold**, _italic_, ~~strike~~, `code`, code blocks). */
function tgText(m: { text?: unknown; text_entities?: unknown }): string {
  const ents = Array.isArray(m.text_entities) ? (m.text_entities as TgEntity[]) : null;
  const parts: TgEntity[] = ents ?? (Array.isArray(m.text) ? (m.text as (string | TgEntity)[]).map((p) => (typeof p === 'string' ? { type: 'plain', text: p } : p)) : [{ type: 'plain', text: String(m.text ?? '') }]);
  return parts
    .map((p) => {
      const t = p.text ?? '';
      if (!t.trim()) return t;
      switch (p.type) {
        case 'bold':
          return `**${t}**`;
        case 'italic':
          return `_${t}_`;
        case 'strikethrough':
          return `~~${t}~~`;
        case 'code':
        case 'pre':
          return t.includes('\n') ? `\n\`\`\`\n${trimBreaks(t)}\n\`\`\`\n` : `\`${t}\``;
        default:
          return t; // plain, link, mention, hashtag…
      }
    })
    .join('');
}

export function parseTelegram(json: unknown): ParsedChat {
  const d = json as { type?: unknown; id?: unknown; name?: unknown; messages?: unknown };
  if (typeof d !== 'object' || d === null || !Array.isArray(d.messages)) throw new Error('That is not a Telegram chat export (result.json).');
  if (d.type !== 'personal_chat') throw new Error('Only 1:1 Telegram chats can be imported (this is a group or channel).');
  const them = `user${String(d.id)}`;
  const names = new Map<string, string>();
  const byTgId = new Map<number, number>();
  const msgs: RawMsg[] = [];
  const replies: [number, number][] = [];
  for (const m of d.messages as Record<string, unknown>[]) {
    if (m.type !== 'message' || typeof m.from_id !== 'string') continue;
    const ts = Number(m.date_unixtime) * 1000 || Date.parse(String(m.date));
    if (!Number.isFinite(ts)) continue;
    const sender = m.from_id;
    if (typeof m.from === 'string' && !names.has(sender)) names.set(sender, m.from);
    const text = tgText(m);
    let media: RawMsg['media'];
    if (typeof m.photo === 'string') {
      media = { kind: 'image', ...(m.photo.startsWith('(') ? {} : { file: m.photo }), ...(typeof m.width === 'number' ? { w: m.width, h: m.height as number } : {}) };
    } else if (typeof m.file === 'string' || m.media_type) {
      const mt = String(m.media_type ?? m.mime_type ?? '');
      const kind = /video|animation/.test(mt) ? 'video' : /audio|voice/.test(mt) ? 'audio' : /^image\//.test(mt) ? 'image' : 'file';
      const file = typeof m.file === 'string' && !m.file.startsWith('(') ? m.file : undefined;
      const dur = typeof m.duration_seconds === 'number' ? m.duration_seconds : undefined;
      media = { kind, ...(file ? { file } : {}), ...(dur ? { dur } : {}) };
    }
    if (!text.trim() && !media) continue;
    const reactions: RawMsg['reactions'] = [];
    if (Array.isArray(m.reactions)) {
      for (const r of m.reactions as { emoji?: string; recent?: { from_id?: string }[] }[]) {
        // Any single emoji (a custom sticker emoji has none; text is none): in its one spelling, as a reaction made here.
        const known = reactionOf(r.emoji);
        if (!known) continue;
        for (const who of r.recent ?? []) if (who.from_id) reactions.push({ sender: who.from_id, e: known });
      }
    }
    byTgId.set(Number(m.id), msgs.length);
    if (m.reply_to_message_id !== undefined) replies.push([msgs.length, Number(m.reply_to_message_id)]);
    msgs.push({ ts, sender, text, ...(media ? { media } : {}), ...(m.edited ? { edited: true } : {}), ...(reactions.length ? { reactions } : {}) });
  }
  for (const [i, tgId] of replies) {
    const at = byTgId.get(tgId);
    if (at !== undefined && at < i) msgs[i].replyTo = at;
  }
  const chat = finish('telegram', msgs, (id) => names.get(id) ?? id, null);
  // In a 1:1 export the other side's id is the chat's id: I am the other one.
  chat.me = chat.senders.find((s) => s.id !== them)?.id ?? null;
  return chat;
}

function finish(source: ImportSource, msgs: RawMsg[], name: (id: string) => string, meName: RegExp | null): ParsedChat {
  msgs.sort((a, b) => a.ts - b.ts); // stable: same-second messages keep their order
  const counts = new Map<string, number>();
  for (const m of msgs) counts.set(m.sender, (counts.get(m.sender) ?? 0) + 1);
  const senders = [...counts].map(([id, count]) => ({ id, name: name(id), count })).sort((a, b) => b.count - a.count);
  const me = meName ? (senders.find((s) => meName.test(s.name))?.id ?? null) : null;
  return { source, senders, me, msgs };
}

// ---------- Reading a picked file ----------

export interface PickedChat {
  chat: ParsedChat;
  /** Photos inside a zip, by the path the export uses. */
  files: Map<string, () => Promise<Uint8Array>>;
}

const textOf = (b: Uint8Array) => new TextDecoder().decode(b).replace(/^﻿/, '');

/** Reads what the person picked: a WhatsApp .txt / .md / .zip, or a Telegram .json / .zip. */
export async function readExport(source: ImportSource, name: string, bytes: Uint8Array): Promise<PickedChat> {
  const files = new Map<string, () => Promise<Uint8Array>>();
  if (isZip(bytes)) {
    const entries = readZip(bytes);
    for (const e of entries) files.set(e.name.replace(/^[^/]*\//, ''), e.read).set(e.name, e.read);
    if (source === 'telegram') {
      const json = entries.find((e) => /(^|\/)result\.json$/i.test(e.name));
      if (!json) throw new Error('No result.json in that zip. Zip the whole Telegram export folder, or pick result.json.');
      return { chat: parseTelegram(JSON.parse(textOf(await json.read()))), files };
    }
    const txt = entries.find((e) => /\.txt$/i.test(e.name));
    const md = entries.find((e) => /\.md$/i.test(e.name));
    if (!txt && !md) throw new Error('No chat (.txt or .md) in that zip.');
    const chat = parseWhatsApp(txt ? textOf(await txt.read()) : null, md ? textOf(await md.read()) : null);
    return { chat, files };
  }
  const text = textOf(bytes);
  if (source === 'telegram') {
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error('That is not a Telegram chat export (result.json).');
    }
    return { chat: parseTelegram(json), files };
  }
  // cha7's own export, picked with the WhatsApp button: read as what it is.
  if (isCha7Export(text)) return { chat: parseCha7Txt(text), files };
  const chat = /\.md$/i.test(name) ? parseWhatsApp(null, text) : parseWhatsApp(text, null);
  return { chat, files };
}

/** Text for media the export left out (shown in italics). */
export function missingLabel(kind: NonNullable<RawMsg['media']>['kind']): string {
  return `_${{ image: 'Photo', video: 'Video', audio: 'Audio', file: 'File' }[kind]} not in the export_`;
}

/** Image types cha7 can show, by file name (other files stay notes). */
export function imageMime(file: string): string | null {
  if (/\.jpe?g$/i.test(file)) return 'image/jpeg';
  if (/\.png$/i.test(file)) return 'image/png';
  if (/\.webp$/i.test(file)) return 'image/webp';
  if (/\.gif$/i.test(file)) return 'image/gif';
  return null;
}

/** Audio types cha7 can play, by file name (WhatsApp voice notes are .opus in Ogg; Telegram's are .ogg). */
export function audioMime(file: string): string | null {
  if (/\.(opus|ogg|oga)$/i.test(file)) return 'audio/ogg';
  if (/\.m4a$/i.test(file)) return 'audio/x-m4a';
  if (/\.mp3$/i.test(file)) return 'audio/mpeg';
  if (/\.aac$/i.test(file)) return 'audio/aac';
  if (/\.wav$/i.test(file)) return 'audio/wav';
  return null;
}
