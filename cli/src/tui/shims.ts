// The few things of a browser page that the app's own modules (the chat
// controller web/src/lib/chats.svelte.ts and what it imports) reach for,
// given to them in Node. Installed for the terminal client only: this file is
// part of dist/cha7-tui.mjs and never of the bot's program.
//
// - `location`: the server the profile is linked to (the app signs with it
//   and builds its addresses from it). `location.replace` is what the app
//   calls after it wiped itself: here that ends the session (`onLeave`).
// - `fetch`: site-relative addresses go to that server, with the Origin
//   header a page there would send.
// - `WebSocket`: the `ws` library with the same Origin (Node's own WebSocket
//   can't send one).
// - `document.hidden`: whether a person is looking at a chat. A terminal
//   can't know, so it starts hidden ("not looking"): nothing is marked read
//   by itself. `looking(true)` is for the chat screen, after a key press.
// - `navigator.onLine`: always true (a failed connect is retried anyway).
// - `indexedDB`, `IDBKeyRange`: the profile's SQLite store (idb.ts).
// - `localStorage`, `sessionStorage`: in memory, gone with the process.
// - `setTimeout`, `setInterval`: Node's own, but remembered, so that the end
//   of a session can clear what the app's code left waiting (a page is just
//   closed; a process would wait for its last timer).

import WebSocket from 'ws';
import { KeyRange, type SqliteIdb } from './idb.ts';

const g = globalThis as Record<string, unknown>;
const set = (name: string, value: unknown) => Object.defineProperty(g, name, { value, configurable: true, writable: true });

/** Sockets the app opened: closed hard when the client exits (a polite close would wait for the server). */
const sockets = new Set<WebSocket>();
let hidden = true;
const pageEvents = new EventTarget();
const windowEvents = new EventTarget();

/** Timers that are waiting (see `dropTimers`). */
const timers = new Set<NodeJS.Timeout>();
let timersWrapped = false;
/** After `dropTimers`: a timer that something left over of the session still sets must not keep the process alive. */
let sessionOver = false;

function wrapTimers(): void {
  if (timersWrapped) return;
  timersWrapped = true;
  const realTimeout = globalThis.setTimeout;
  const realInterval = globalThis.setInterval;
  const realClearTimeout = globalThis.clearTimeout;
  const realClearInterval = globalThis.clearInterval;
  set('setTimeout', (fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const t: NodeJS.Timeout = realTimeout(() => {
      timers.delete(t);
      fn(...args);
    }, ms);
    if (sessionOver) t.unref();
    timers.add(t);
    return t;
  });
  set('setInterval', (fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const t: NodeJS.Timeout = realInterval(fn, ms, ...args);
    if (sessionOver) t.unref();
    timers.add(t);
    return t;
  });
  set('clearTimeout', (t?: NodeJS.Timeout) => {
    if (t) timers.delete(t);
    realClearTimeout(t);
  });
  set('clearInterval', (t?: NodeJS.Timeout) => {
    if (t) timers.delete(t);
    realClearInterval(t);
  });
}

/** Clears every timer that is still waiting: nothing of the session runs later, and nothing keeps the process alive. */
export function dropTimers(): void {
  for (const t of timers) clearTimeout(t);
  timers.clear();
  sessionOver = true;
}

let realFetch: typeof fetch | null = null;
/** Ends the requests that are under way when the session ends (see `dropSockets`). */
let requests = new AbortController();

export interface ShimOptions {
  /** The server's origin, e.g. https://cha7.example.com */
  server: string;
  store: SqliteIdb;
  /** The app left the page for good (`location.replace`, `location.reload`): it wiped this device, or wants a fresh start. */
  onLeave: (how: 'replace' | 'reload') => void;
}

function memoryStorage(): Record<string, unknown> {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: unknown) => void m.set(k, String(v)),
    removeItem: (k: string) => void m.delete(k),
    clear: () => m.clear(),
  };
}

export function installShims(o: ShimOptions): void {
  const u = new URL(o.server);
  const origin = u.origin;
  set('location', {
    origin, protocol: u.protocol, host: u.host, hostname: u.hostname, port: u.port, href: `${origin}/`, pathname: '/', search: '', hash: '',
    replace: () => o.onLeave('replace'),
    reload: () => o.onLeave('reload'),
  });

  wrapTimers();
  sessionOver = false;
  const plainFetch = (realFetch ??= globalThis.fetch);
  set('fetch', (input: unknown, init: RequestInit = {}) => {
    const url = typeof input === 'string' && input.startsWith('/') ? origin + input : input;
    const headers = new Headers(init.headers ?? {});
    headers.set('Origin', origin);
    // The caller's own time limit or cancel still counts; the end of the session cancels too.
    const signal = init.signal ? AbortSignal.any([init.signal, requests.signal]) : requests.signal;
    return plainFetch(url as string, { ...init, headers, signal });
  });

  class PageSocket extends WebSocket {
    constructor(url: string) {
      super(url, { headers: { Origin: origin } });
      sockets.add(this);
      this.once('close', () => sockets.delete(this));
      // A browser's socket reports a failed connect as a close; here the error must have a listener, or Node stops.
      this.on('error', () => {});
    }
  }
  set('WebSocket', PageSocket);

  set('indexedDB', o.store.factory);
  set('IDBKeyRange', KeyRange);
  set('localStorage', memoryStorage());
  set('sessionStorage', memoryStorage());
  // No browser cache here (db.ts `wipeLocal` asks).
  set('caches', undefined);

  set('document', {
    get hidden() {
      return hidden;
    },
    get visibilityState() {
      return hidden ? 'hidden' : 'visible';
    },
    hasFocus: () => !hidden,
    addEventListener: (type: string, fn: EventListener) => pageEvents.addEventListener(type, fn),
    removeEventListener: (type: string, fn: EventListener) => pageEvents.removeEventListener(type, fn),
  });
  set('navigator', { onLine: true, userAgent: 'cha7-tui', language: 'en', maxTouchPoints: 0 });
  set('window', globalThis);
  set('addEventListener', (type: string, fn: EventListener) => windowEvents.addEventListener(type, fn));
  set('removeEventListener', (type: string, fn: EventListener) => windowEvents.removeEventListener(type, fn));
  set('dispatchEvent', (e: Event) => windowEvents.dispatchEvent(e));
}

/** Is a person looking at a chat right now (as far as the client was told)? */
export const isLooking = (): boolean => !hidden;

/**
 * Tells the app's code whether a person is looking. false (the start): what
 * arrives is stored unread and nothing is marked read. Returns true if it
 * changed (the caller then tells the controller: `chats.setVisible`).
 */
export function looking(on: boolean): boolean {
  if (hidden === !on) return false;
  hidden = !on;
  pageEvents.dispatchEvent(new Event('visibilitychange'));
  return true;
}

/** Ends every socket the app opened and every request it is waiting on, at once. */
export function dropSockets(): void {
  requests.abort();
  requests = new AbortController();
  for (const s of sockets) {
    try {
      s.terminate();
    } catch {
      // gone already
    }
  }
  sockets.clear();
}
