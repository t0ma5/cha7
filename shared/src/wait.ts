// The server tells an app to wait, and the app does.
//
// Some refusals have an end the server knows: an inbox over its daily read
// limit works again at 00:00 UTC, a per-minute limit at the next minute. An
// app that is not told asks again every minute until then: up to 1,440
// requests a day per inbox and sender, each of them refused.
//
// So such an answer says how long: `Retry-After: <seconds>` on an HTTP answer,
// `wait <seconds>` as the reason of a WebSocket close 1013. Seconds from now,
// not a time of day: a device clock that is wrong still waits the right time.
// The server keeps nothing for this; the number comes from the clock alone.
//
// Here: the pure half. `Holds` remembers until when each target must be left
// alone. No network, no storage: unit-tested (scripts/wait-test.ts). The
// app's half is web/src/lib/clock.ts `heldFetch`, the bot's cli/src/client.ts.

/** The HTTP header with the wait, in whole seconds. */
export const WAIT_HEADER = 'Retry-After';
/** The WebSocket close code that may carry a wait ("try again later"). */
export const WAIT_CLOSE = 1013;
/** A wait is never shorter than this... */
export const WAIT_MIN_S = 1;
/** ...and never longer (a day and an hour: whatever a server says, also a wrong or hostile one). */
export const WAIT_MAX_S = 25 * 3600;
/** Each wait gets up to this share on top, so not every app comes back in the same second (after 00:00 UTC)... */
export const WAIT_JITTER = 0.05;
/** ...but never more than this. */
export const WAIT_JITTER_MAX_MS = 5 * 60_000;
/** A person who does something gets one try during a wait, if the last try is at least this old. */
export const WAIT_RESUME_MS = 60_000;
/** Waits longer than this are worth keeping over a reload or a new run. */
export const WAIT_KEEP_MS = 2 * 60_000;
/** A bad signature or certificate will be bad the next time too: the server says to wait this long (seconds). */
export const WAIT_AUTH_S = 900;
/** At most this many targets are remembered. */
const MAX_HOLDS = 2000;

const SCOPE_RE = /^\/(?:inbox\/[A-Za-z0-9_-]{43}|api\/[a-z]{1,16})(?=[/?#]|$)/;

/**
 * What a wait is for: one inbox (`/inbox/<key>`, whatever is asked of it) or
 * one action of the registry (`/api/<action>`). Never the whole server: one
 * full inbox must not stop a message to another. `url`: a path or a whole
 * address. null: not a request the server answers with a wait.
 */
export function scopeOf(url: string): string | null {
  const path = url.replace(/^[a-z]+:\/\/[^/]*/i, '');
  return SCOPE_RE.exec(path)?.[0] ?? null;
}

/** Seconds within what an app accepts; null if it is not a number of seconds. */
function clampSeconds(raw: string): number | null {
  if (!/^\d{1,9}$/.test(raw)) return null;
  return Math.min(WAIT_MAX_S, Math.max(WAIT_MIN_S, Number(raw)));
}

/** The wait an HTTP answer asks for, in seconds (1 s to 25 h); null if it asks for none. */
export function retryAfter(headers: { get(name: string): string | null }): number | null {
  return clampSeconds((headers.get(WAIT_HEADER) ?? '').trim());
}

/** The wait a WebSocket close asks for, in seconds; null if it asks for none (Cloudflare's own 1013 has no reason). */
export function closeWait(code: number, reason: string): number | null {
  if (code !== WAIT_CLOSE) return null;
  const m = /^wait (\d{1,9})$/.exec(reason);
  return m ? clampSeconds(m[1]) : null;
}

/** The reason of a close that asks for a wait (the server's side). */
export const waitReason = (seconds: number): string => `wait ${Math.max(WAIT_MIN_S, Math.ceil(seconds))}`;

/** Seconds until the next UTC day begins (daily limits start again then). At least 1. */
export function untilMidnight(now: number): number {
  return Math.max(WAIT_MIN_S, Math.ceil((86_400_000 - (now % 86_400_000)) / 1000));
}

/** Seconds until the next minute begins (per-minute limits count in whole minutes). At least 1. */
export function untilNextMinute(now: number): number {
  return Math.max(WAIT_MIN_S, Math.ceil((60_000 - (now % 60_000)) / 1000));
}

interface Hold {
  /** Left alone until then. */
  until: number;
  /** When the wait was noted, or the last try a person got. */
  tried: number;
  /** A person asked for one try: the next request goes. */
  open: boolean;
}

/**
 * Until when each target must be left alone. A request for a held target is
 * not sent at all: that is the point. Three things end a wait: its time, an
 * answer without a wait (a person's try that worked), and a clock that makes
 * no sense any more.
 *
 * Times are the device clock (Date.now()): only how long matters. A clock
 * set back in between, or a wait that is further away than any server may
 * ask for, counts as over: never "wait a week".
 */
export class Holds {
  private map = new Map<string, Hold>();
  // Plain fields (no parameter properties): the unit tests load this file with Node's type stripping.
  private rand: () => number;

  /** `rand`: 0 to 1, for the extra seconds (a fixed one in tests). */
  constructor(rand: () => number = Math.random) {
    this.rand = rand;
  }

  private get(scope: string, now: number): Hold | null {
    const h = this.map.get(scope);
    if (!h) return null;
    // Over, or the clock was set back (the try is in the future), or forward by more than any wait.
    if (h.until <= now || h.tried > now || h.until - now > WAIT_MAX_S * 1000 + WAIT_JITTER_MAX_MS) {
      this.map.delete(scope);
      return null;
    }
    return h;
  }

  /** The server asked to wait `seconds` for this target. Returns until when (device clock). */
  hold(scope: string, seconds: number, now: number): number {
    const s = Math.min(WAIT_MAX_S, Math.max(WAIT_MIN_S, Number.isFinite(seconds) ? seconds : WAIT_MIN_S));
    const ms = s * 1000;
    const until = Math.round(now + ms + Math.min(WAIT_JITTER_MAX_MS, ms * WAIT_JITTER) * this.rand());
    if (this.map.size >= MAX_HOLDS && !this.map.has(scope)) {
      for (const k of [...this.map.keys()]) this.get(k, now);
      if (this.map.size >= MAX_HOLDS) this.map.clear();
    }
    this.map.set(scope, { until, tried: now, open: false });
    return until;
  }

  /**
   * An HTTP answer for this target: with a wait, it is held; without one, a
   * wait there was is over. Returns until when it is held now (0: it isn't).
   */
  note(scope: string, headers: { get(name: string): string | null }, now: number): number {
    const s = retryAfter(headers);
    if (s !== null) return this.hold(scope, s, now);
    this.map.delete(scope);
    return 0;
  }

  /** The wait is over (the server took a request, or said hello). True if there was one. */
  clear(scope: string): boolean {
    return this.map.delete(scope);
  }

  /** Until when this target is held (0: it isn't). */
  until(scope: string, now: number): number {
    return this.get(scope, now)?.until ?? 0;
  }

  /**
   * How long until a request may go by itself (0: now). A person's try that
   * is open counts as "now": see `pass`.
   */
  wait(scope: string, now: number): number {
    const h = this.get(scope, now);
    return !h || h.open ? 0 : h.until - now;
  }

  /**
   * A person is here (they sent something, tapped "Try again", came back to
   * the app). True: the next request for this target goes, once. False: the
   * last try was a moment ago, or nothing is held.
   */
  resume(scope: string, now: number): boolean {
    const h = this.get(scope, now);
    if (!h) return false;
    if (h.open) return true;
    if (now - h.tried < WAIT_RESUME_MS) return false;
    h.tried = now;
    h.open = true;
    return true;
  }

  /**
   * A request is about to go. True: send it (nothing is held, or this is the
   * one try a person got, which is used up now). False: don't.
   */
  pass(scope: string, now: number): boolean {
    const h = this.get(scope, now);
    if (!h) return true;
    if (!h.open) return false;
    h.open = false;
    return true;
  }

  /**
   * The waits worth keeping (more than 2 minutes left): target -> [until,
   * last try]. The last try is kept too, so a reload is not a new try: a
   * person still gets one a minute, not one per reload.
   */
  dump(now: number): Record<string, [number, number]> {
    const out: Record<string, [number, number]> = {};
    for (const k of [...this.map.keys()]) {
      const h = this.get(k, now);
      if (h && h.until - now > WAIT_KEEP_MS) out[k] = [h.until, h.tried];
    }
    return out;
  }

  /**
   * Takes back what `dump` gave, after a reload. Whatever is over, further
   * away than 25 hours (the clock was changed meanwhile), or not a wait at
   * all is dropped. A wait noted since the start stays as it is. A last try
   * in the future (the clock was set back) counts as long ago.
   */
  restore(saved: unknown, now: number): void {
    if (typeof saved !== 'object' || saved === null || Array.isArray(saved)) return;
    for (const [scope, v] of Object.entries(saved as Record<string, unknown>)) {
      if (this.map.size >= MAX_HOLDS) return;
      if (!Array.isArray(v) || v.length !== 2 || scopeOf(scope) !== scope || this.map.has(scope)) continue;
      const [until, tried] = v as unknown[];
      if (typeof until !== 'number' || !Number.isFinite(until) || typeof tried !== 'number' || !Number.isFinite(tried)) continue;
      if (until <= now || until - now > WAIT_MAX_S * 1000) continue;
      this.map.set(scope, { until, tried: tried > now ? 0 : tried, open: false });
    }
  }
}
