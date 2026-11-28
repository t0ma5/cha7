// When is a received message an ORDER for `cha7 listen`? Pure rules, tested
// in cli/test/cli-test.ts. Everything that fails one of them is logged and
// ignored: it is never run, and never answered.

import { AUTH_SKEW_MS, PUBKEY_RE } from '@cha7/shared';

/** What is known about a received message once its envelope signature was checked and it was decrypted. */
export interface Candidate {
  id: string;
  /** The key that signed the envelope. */
  from: string;
  /** The inbox it was addressed to. */
  to: string;
  /** The sender's clock (inside the signature). */
  ts: number;
  /** Payload type (`text`, `media`, `edit`, ...), or `unknown`. */
  kind: string;
  text?: string;
  /** Group id, if it is a group message. */
  g?: string;
  once?: boolean;
  fwd?: boolean;
}

export interface OrderCtx {
  owner: string;
  me: string;
  now: number;
  maxAgeMs: number;
  /** Only messages that start with this are orders (it is cut off). */
  prefix?: string;
  /** Was this id judged before (persisted)? */
  seen(id: string): boolean;
}

export type Control = 'stop' | 'stop-all' | 'status';
export type Verdict = { ok: true; text: string; control?: Control } | { ok: false; why: string };

const CONTROLS: Record<string, Control> = { '/stop': 'stop', '/stop all': 'stop-all', '/status': 'status' };

/** A message is an order only if every rule holds. `why` never contains message text. */
export function judgeOrder(m: Candidate, c: OrderCtx): Verdict {
  if (!PUBKEY_RE.test(c.owner) || m.from !== c.owner) return { ok: false, why: 'not from the owner' };
  if (m.to !== c.me) return { ok: false, why: 'not addressed to the bot' };
  if (m.g !== undefined) return { ok: false, why: 'a group message' };
  if (m.kind !== 'text') return { ok: false, why: `not a text message (${m.kind})` };
  if (m.once) return { ok: false, why: 'a view-once message' };
  if (m.fwd) return { ok: false, why: 'a forwarded message' };
  if (typeof m.text !== 'string' || m.text.length === 0) return { ok: false, why: 'empty' };
  if (c.seen(m.id)) return { ok: false, why: 'seen before' };
  if (!Number.isFinite(m.ts) || m.ts < c.now - c.maxAgeMs) return { ok: false, why: 'too old' };
  if (m.ts > c.now + AUTH_SKEW_MS) return { ok: false, why: 'dated in the future' };
  if (m.text.includes('\0')) return { ok: false, why: 'contains a NUL character' };
  const control = CONTROLS[m.text.trim().toLowerCase()];
  if (control) return { ok: true, text: m.text.trim(), control };
  if (c.prefix) {
    if (!m.text.startsWith(c.prefix)) return { ok: false, why: 'without the prefix' };
    const text = m.text.slice(c.prefix.length).trim();
    return text ? { ok: true, text } : { ok: false, why: 'empty after the prefix' };
  }
  return { ok: true, text: m.text };
}

// ---------- A job's output, as it is sent back ----------

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

/** The last `maxLines` lines of a command's output, without colours and control characters, at most `maxBytes` of UTF-8. */
export function tailText(raw: string, maxLines = 20, maxBytes = 3000): string {
  const lines = raw
    .replace(ANSI_RE, '')
    .split('\n')
    // A progress bar rewrites its line with \r: keep what was shown last.
    .map((l) => (l.replace(/\r+$/, '').split('\r').pop() ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '').replace(/\s+$/, ''));
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  let out = lines.slice(-maxLines).join('\n');
  const enc = new TextEncoder();
  if (enc.encode(out).length > maxBytes) {
    const chars = [...out];
    let size = 0;
    let i = chars.length;
    while (i > 0 && size + enc.encode(chars[i - 1]).length <= maxBytes - 4) size += enc.encode(chars[--i]).length;
    out = '…' + chars.slice(i).join('');
  }
  return out;
}

/** The first characters of an order, for "Started: ..." (one line). */
export function firstChars(text: string, n = 60): string {
  const one = text.replace(/\s+/g, ' ').trim();
  const chars = [...one];
  return chars.length > n ? chars.slice(0, n).join('') + '…' : one;
}

/** "10m", "90s", "2h", "1d", or a bare number of seconds -> ms. null: not a time. */
export function parseDuration(s: string): number | null {
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)?$/.exec(s.trim());
  if (!m) return null;
  const unit = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] ?? 's'] ?? 1000;
  const ms = Number(m[1]) * unit;
  return Number.isFinite(ms) && ms >= 0 && ms <= 365 * 86_400_000 ? Math.round(ms) : null;
}

// ---------- "I am up" / "I stopped" ----------

/** One line, no control characters, not too long: a name as it goes into a message. */
const label = (x: string, n = 60): string => firstChars(x.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' '), n) || '?';

/** A program's or folder's last path part; `dropExt`: without ".exe" and the like (".../bin/claude.exe" -> "claude"). */
export function baseName(p: string, dropExt = false): string {
  const last = p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? '';
  return dropExt ? last.replace(/\.(exe|cmd|bat|mjs|js|sh)$/i, '') || last : last;
}

/** What the owner is told when the listener starts. */
export function listeningText(bot: string, host: string, agent: string, dir: string): string {
  return `${label(bot)} is listening on ${label(host)} (agent: ${label(agent)}, folder: ${label(baseName(dir) || dir)})`;
}

/** What the owner is told on a clean stop. */
export function stoppedText(bot: string, host: string): string {
  return `${label(bot)} stopped listening on ${label(host)}`;
}
