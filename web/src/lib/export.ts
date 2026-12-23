// Local chat export: plain text for reading, JSON for tooling. Both are built
// from the rows already on this device; nothing is fetched and no media blobs
// are included (only captions, file names and sizes).

import type { Message } from './db.ts';
import { quoteText } from './once.ts';

/** The view-once messages among the rows: a reply that quotes one never shows a snippet of it. */
const onceIdsOf = (messages: Message[]) => new Set(messages.filter((m) => m.once).map((m) => m.id));

/**
 * Names for a group chat's export: who a member is, and a line about the
 * group as text. Without it (a 1:1 chat) every received message is the peer's.
 */
export interface GroupNames {
  member(pub: string): string;
  sys(m: Message): string;
  /**
   * A 1:1 chat after all: only `sys` is used (its two kinds of line: the
   * disappearing-messages timer was changed, a message was pinned), the rest
   * is as without names.
   */
  solo?: boolean;
}

const two = (n: number) => String(n).padStart(2, '0');

/** `2026-11-17 14:08` in local time. */
export function stamp(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

function body(m: Message): string {
  if (m.deleted) return '[deleted]';
  // A view-once message is never exported: not its text, caption or file name.
  if (m.once) return '[view once]';
  // Nor is a disappearing message: an export would keep it past its time.
  if (m.exp !== undefined) return '[disappearing message]';
  // A shared contact: the name that came with it (its key is in the JSON export). A shared place: its coordinates.
  if (m.card) return `[contact: ${m.card.name || 'no name'}]`;
  if (m.loc) return `[location ${m.loc.lat}, ${m.loc.lon}]`;
  if (m.kind === 'image') return m.text ? `[photo] ${m.text}` : '[photo]';
  if (m.kind === 'audio') return m.text ? `[audio] ${m.text}` : '[audio]';
  if (m.kind === 'video') return m.text ? `[video] ${m.text}` : '[video]';
  if (m.kind === 'file') {
    const tag = `[file: ${m.media?.fname ?? 'file'}]`;
    return m.text ? `${tag} ${m.text}` : tag;
  }
  return m.text;
}

/** What every line of a message after its first starts with in the text export. */
export const EXPORT_INDENT = '    ';

/**
 * A message's text as it goes into the text export: every line after the
 * first is indented. So only a line the export itself wrote can start at the
 * left edge with a time and a name: text inside a message, whatever it says,
 * never reads as another message, a quote or a reactions line.
 */
function lined(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l, i) => (i && l ? EXPORT_INDENT + l : l))
    .join('\n');
}

/** One line, whatever it held (a quote, a name). */
const oneLine = (text: string): string => text.replace(/\s*[\r\n]+\s*/g, ' ');

export function chatToText(
  messages: Message[],
  peerName: string,
  myName: string,
  exportedAt = Date.now(),
  names?: GroupNames,
): string {
  const group = names?.solo ? undefined : names;
  const lines = [group ? `cha7 group chat ${peerName}` : `cha7 chat with ${peerName}`, `Exported ${stamp(exportedAt)}`, ''];
  const onceIds = onceIdsOf(messages);
  for (const m of messages) {
    if (m.sys) {
      lines.push(`[${stamp(m.ts)}] * ${oneLine(names ? names.sys(m) : 'Chat updated')}`);
      continue;
    }
    const who = m.out ? myName : group && m.from ? group.member(m.from) : peerName;
    const edited = m.edited && !m.deleted ? ' (edited)' : '';
    lines.push(`[${stamp(m.ts)}] ${oneLine(who)}${edited}: ${lined(body(m))}`);
    if (m.reply) lines.push(`  ↳ ${oneLine(quoteText(m.reply, onceIds.has(m.reply.id)))}`);
    const others = Object.entries(m.reacts ?? {});
    if (!m.deleted && (m.reactMe || m.reactThem || others.length)) {
      const r = [
        m.reactThem ? `${peerName} ${m.reactThem}` : '',
        ...others.map(([pub, e]) => `${group ? group.member(pub) : peerName} ${e}`),
        m.reactMe ? `${myName} ${m.reactMe}` : '',
      ].filter(Boolean);
      lines.push(`  (reactions: ${r.join(', ')})`);
    }
  }
  lines.push('');
  return lines.join('\n');
}

export function chatToJson(
  messages: Message[],
  peerName: string,
  myName: string,
  exportedAt = Date.now(),
  names?: GroupNames,
): string {
  const group = names?.solo ? undefined : names;
  const onceIds = onceIdsOf(messages);
  return `${JSON.stringify(
    {
      app: 'cha7',
      exportedAt: new Date(exportedAt).toISOString(),
      chat: group ? { group: peerName, me: myName } : { peer: peerName, me: myName },
      messages: messages.map((m) => m.sys
        ? { id: m.id, at: new Date(m.ts).toISOString(), kind: 'system', text: names ? names.sys(m) : 'Chat updated' }
        : {
        id: m.id,
        at: new Date(m.ts).toISOString(),
        from: m.out ? 'me' : 'them',
        // A group chat: who of the members wrote it.
        ...(group && !m.out && m.from ? { sender: group.member(m.from) } : {}),
        kind: m.kind ?? 'text',
        // A view-once message: that it was one, and nothing of what it said.
        text: m.once || m.exp !== undefined ? '' : m.text,
        ...(m.once ? { viewOnce: true } : {}),
        // A disappearing message: that it was one, and nothing of what it said.
        ...(m.exp !== undefined ? { disappearing: true } : {}),
        ...(m.edited ? { editedAt: new Date(m.edited).toISOString() } : {}),
        ...(m.deleted ? { deleted: true } : {}),
        // A shared contact / place (not of a disappearing message: that one leaves nothing).
        ...(m.card && !m.deleted && m.exp === undefined ? { contact: { name: m.card.name, key: m.card.pub } } : {}),
        ...(m.loc && !m.deleted && m.exp === undefined ? { location: { lat: m.loc.lat, lon: m.loc.lon, accuracyMeters: m.loc.acc } } : {}),
        // Photos that were sent together as one album share this id.
        ...(m.al && m.media && !m.deleted ? { album: m.al } : {}),
        ...(m.media && !m.once && m.exp === undefined ? { media: { kind: m.media.kind, mime: m.media.mime, size: m.media.size, ...(m.media.kind === 'file' ? { name: m.media.fname ?? 'file' } : {}) } } : {}),
        ...(m.reply ? { replyTo: { id: m.reply.id, kind: m.reply.kind, snippet: quoteText(m.reply, onceIds.has(m.reply.id)) } } : {}),
        ...(!m.deleted && (m.reactMe || m.reactThem || Object.keys(m.reacts ?? {}).length)
          ? {
              reactions: {
                ...(m.reactMe ? { me: m.reactMe } : {}),
                ...(m.reactThem ? { them: m.reactThem } : {}),
                ...(group && m.reacts ? { members: Object.fromEntries(Object.entries(m.reacts).map(([pub, e]) => [group.member(pub), e])) } : {}),
              },
            }
          : {}),
      }),
    },
    null,
    2,
  )}\n`;
}

/** A safe download name, e.g. `cha7-Alice-2026-11-17.txt`. */
export function exportName(peerName: string, ext: 'txt' | 'json', at = new Date()): string {
  const safe =
    peerName
      .replace(/[^\p{L}\p{N}_-]+/gu, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'chat';
  const day = `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`;
  return `cha7-${safe}-${day}.${ext}`;
}
