// Local chat export: plain text for reading, JSON for tooling. Both are built
// from the rows already on this device; nothing is fetched and no media blobs
// are included (only captions, file names and sizes).

import type { Message } from './db.ts';

const two = (n: number) => String(n).padStart(2, '0');

/** `2026-11-17 14:08` in local time. */
export function stamp(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

function body(m: Message): string {
  if (m.deleted) return '[deleted]';
  if (m.kind === 'image') return m.text ? `[photo] ${m.text}` : '[photo]';
  if (m.kind === 'audio') return m.text ? `[audio] ${m.text}` : '[audio]';
  if (m.kind === 'file') {
    const tag = `[file: ${m.media?.fname ?? 'file'}]`;
    return m.text ? `${tag} ${m.text}` : tag;
  }
  return m.text;
}

export function chatToText(
  messages: Message[],
  peerName: string,
  myName: string,
  exportedAt = Date.now(),
): string {
  const lines = [`cha7 chat with ${peerName}`, `Exported ${stamp(exportedAt)}`, ''];
  for (const m of messages) {
    const who = m.out ? myName : peerName;
    const edited = m.edited && !m.deleted ? ' (edited)' : '';
    lines.push(`[${stamp(m.ts)}] ${who}${edited}: ${body(m)}`);
    if (m.reply) lines.push(`  ↳ ${m.reply.snippet}`);
    if (!m.deleted && (m.reactMe || m.reactThem)) {
      const r = [m.reactThem ? `${peerName} ${m.reactThem}` : '', m.reactMe ? `${myName} ${m.reactMe}` : ''].filter(Boolean);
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
): string {
  return `${JSON.stringify(
    {
      app: 'cha7',
      exportedAt: new Date(exportedAt).toISOString(),
      chat: { peer: peerName, me: myName },
      messages: messages.map((m) => ({
        id: m.id,
        at: new Date(m.ts).toISOString(),
        from: m.out ? 'me' : 'them',
        kind: m.kind ?? 'text',
        text: m.text,
        ...(m.edited ? { editedAt: new Date(m.edited).toISOString() } : {}),
        ...(m.deleted ? { deleted: true } : {}),
        ...(m.media ? { media: { kind: m.media.kind, mime: m.media.mime, size: m.media.size, ...(m.media.kind === 'file' ? { name: m.media.fname ?? 'file' } : {}) } } : {}),
        ...(m.reply ? { replyTo: { id: m.reply.id, kind: m.reply.kind, snippet: m.reply.snippet } } : {}),
        ...(!m.deleted && (m.reactMe || m.reactThem)
          ? { reactions: { ...(m.reactMe ? { me: m.reactMe } : {}), ...(m.reactThem ? { them: m.reactThem } : {}) } }
          : {}),
      })),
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
