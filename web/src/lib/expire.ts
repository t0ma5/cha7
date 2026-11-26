// Disappearing messages, the pure part (no storage, no network, no clock).
//
// A chat can have a timer (1 hour, 1 day, 1 week, or off). It is part of the
// chat's row on each device and travels only inside encrypted payloads: a
// `timer` payload when someone changes it, and `ttl` on every message sent
// while it is on. Each device works out when a message goes (`exp`, from when
// it was sent) and deletes the row and its file by itself. See DOCS.md
// "Disappearing messages".
//
// Like view once, this is the app keeping a promise, not a lock: whoever sees
// a message can copy it or photograph the screen.

import { TTL_OPTIONS, type Quote } from '@cha7/shared';

/** The choices on the chat's info page (seconds; 0 is off). */
export const TTL_CHOICES: readonly { ttl: number; label: string }[] = [
  { ttl: 0, label: 'Off' },
  { ttl: TTL_OPTIONS[0], label: '1 hour' },
  { ttl: TTL_OPTIONS[1], label: '1 day' },
  { ttl: TTL_OPTIONS[2], label: '1 week' },
];

/** "1 day" for a timer in seconds ('' for off or an unknown one). */
export function ttlLabel(ttl: number | undefined): string {
  return (ttl && TTL_CHOICES.find((x) => x.ttl === ttl)?.label) || '';
}

/** What a reply quote, a chat export and a search say instead of a disappearing message's content. */
export const EXP_PREVIEW = 'Disappearing message';

/**
 * When a message with this timer goes: `ttl` seconds after it was sent. The
 * sender's stamp counts, but never one that lies in this device's future (a
 * clock that runs ahead must not make a message live longer). undefined: no timer.
 */
export function expiryOf(sent: number, ttl: number | undefined, now: number): number | undefined {
  return ttl ? Math.min(sent, now) + ttl * 1000 : undefined;
}

/** Is this row past its time? (It is deleted by the next sweep; until then nothing shows it.) */
export const isExpired = (m: { exp?: number }, now: number): boolean => m.exp !== undefined && m.exp <= now;

/**
 * The quote of a disappearing message (a reply to it): which message, whose,
 * what kind, and nothing of what it said, so the reply doesn't keep it alive.
 */
export function expQuote(id: string, author: string, kind: Quote['kind']): Quote {
  return { id, author, kind, snippet: '', exp: true };
}

/** The line in the chat when the timer changes. `by`: "You" or a name. */
export function timerText(by: string, ttl: number | undefined): string {
  const label = ttlLabel(ttl);
  return label ? `${by} set disappearing messages to ${label}` : `${by} turned off disappearing messages`;
}
