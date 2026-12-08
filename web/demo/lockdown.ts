// Imported first by the demo: the demo runs on the same origin as a visitor's
// real cha7, so it must never read or change anything of it. Before any app
// code runs, every way out is swapped for an in-memory one or removed:
//   IndexedDB        -> fake-indexeddb (in memory, gone with the page)
//   localStorage,
//   sessionStorage   -> in-memory Storage
//   fetch            -> only this demo's own files (/demo-assets/), GET
//   WebSocket, EventSource, XMLHttpRequest, WebRTC (calls and P2P chat would
//   ask a public STUN server for the address), BroadcastChannel,
//   navigator.locks, service worker, its caches (Cache Storage), push,
//   notifications, folder picker, sendBeacon, WebTransport, shared workers
//   (they have a network of their own), the badge on the installed app's icon,
//   passkeys (navigator.credentials: create and get) -> gone
// demo/check.mjs fails the build if this file isn't the first thing the demo runs.

import { indexedDB as memIDB, IDBKeyRange as MemKeyRange } from 'fake-indexeddb';

export const LOCKDOWN = 'cha7-demo-lockdown';

class MemStorage implements Storage {
  private m = new Map<string, string>();
  get length() {
    return this.m.size;
  }
  key(i: number) {
    return [...this.m.keys()][i] ?? null;
  }
  getItem(k: string) {
    return this.m.get(String(k)) ?? null;
  }
  setItem(k: string, v: string) {
    this.m.set(String(k), String(v));
  }
  removeItem(k: string) {
    this.m.delete(String(k));
  }
  clear() {
    this.m.clear();
  }
}

const g = globalThis as unknown as Record<string, unknown>;

/** Replaces a global (own or inherited accessor) with a value; null-ish removes it from `in` checks too. */
function put(target: object, name: string, value: unknown): void {
  // Inherited accessors (Window.prototype.localStorage, Navigator.prototype.serviceWorker, ...).
  for (let o: object | null = Object.getPrototypeOf(target); o; o = Object.getPrototypeOf(o)) {
    if (Object.prototype.hasOwnProperty.call(o, name)) {
      try {
        delete (o as Record<string, unknown>)[name];
      } catch {
        /* not configurable: the own property below still shadows it */
      }
    }
  }
  if (value === undefined) {
    try {
      delete (target as Record<string, unknown>)[name];
    } catch {
      /* ignore */
    }
    if (!(name in target)) return;
  }
  Object.defineProperty(target, name, { value, configurable: true, writable: true });
}

put(g, 'indexedDB', memIDB);
put(g, 'IDBKeyRange', MemKeyRange);
put(g, 'localStorage', new MemStorage());
put(g, 'sessionStorage', new MemStorage());

const realFetch = fetch.bind(globalThis);
const demoFetch = (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input), location.href);
  const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
  // The demo's own files: /demo-assets/ when built, /demo/media/ on the dev server.
  const own = url.pathname.startsWith('/demo-assets/') || (import.meta.env.DEV && url.pathname.startsWith('/demo/media/'));
  if (url.origin === location.origin && own && method === 'GET') return realFetch(url.href);
  return Promise.reject(new TypeError('Demo: no network.'));
};
put(g, 'fetch', demoFetch);
// SharedWorker: it has a network of its own, which nothing here could swap. WebTransport: one more socket.
// Worker stays: video conversion (mediabunny) makes small ones from its own code, which ask nothing of the network.
const GONE = ['WebSocket', 'EventSource', 'XMLHttpRequest', 'WebTransport', 'SharedWorker', 'RTCPeerConnection', 'webkitRTCPeerConnection', 'BroadcastChannel', 'Notification', 'PushManager', 'showDirectoryPicker', 'showSaveFilePicker'];
// setAppBadge, clearAppBadge: the number on the icon of the visitor's installed cha7 is not the demo's to set.
// credentials: passkeys (navigator.credentials.create / get) belong to this address, which is the visitor's real cha7 too.
const NAV_GONE = ['serviceWorker', 'locks', 'sendBeacon', 'storage', 'setAppBadge', 'clearAppBadge', 'credentials'];
for (const name of GONE) put(g, name, undefined);
for (const name of NAV_GONE) put(navigator, name, undefined);
// The real app's offline files (Cache Storage): the app's "remove from this device" empties it.
// Kept as a name with no value: the app asks `caches?.keys?.()`, which must not throw.
Object.defineProperty(g, 'caches', { value: undefined, configurable: true, writable: true });

/** True when every swap took: the demo refuses to start otherwise. */
export function lockedDown(): boolean {
  try {
    return (
      g.indexedDB === memIDB &&
      localStorage instanceof MemStorage &&
      sessionStorage instanceof MemStorage &&
      g.fetch === demoFetch &&
      g.caches === undefined &&
      GONE.every((name) => typeof g[name] === 'undefined') &&
      NAV_GONE.every((name) => (navigator as unknown as Record<string, unknown>)[name] === undefined)
    );
  } catch {
    return false;
  }
}
