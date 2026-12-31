// The Android app (android/) shows this web app in a WebView, which has no
// web push, no notifications, no way to keep a call going in the background,
// no downloads and no share target. For those it puts `cha7Shell` into the
// page: a small port that takes and gives JSON texts (and takes a file to
// save, in pieces). It exists only on the server's own address, and only in
// the page itself (android/, MainActivity.kt). In a browser there is none, and
// nothing here does anything.

import type { PushSub } from './push.ts';

type ToShell =
  /** A page has started. Nothing to do: from now on the app can ask it things (`idle`). */
  | { t: 'here' }
  /** Ask for Android's notification permission. Answer: `perm`. */
  | { t: 'perm' }
  /** Register with the push service for this server key. Answer: `sub`. */
  | { t: 'push'; vapid: string }
  | { t: 'unpush' }
  /** A call rings while the app is in the background: ring there (false: it ended, or was answered elsewhere). `name`: who calls, said a moment later and only with pop-ups on. */
  | { t: 'ring'; on: boolean; name?: string }
  /** Show this while the app is in the background. Tapped: `open`. */
  | { t: 'notify'; pub: string; title: string; body: string }
  /** Take all of those away (this device is being logged out). */
  | { t: 'unnotify' }
  /** What alerts need on this phone. Answer: `checks`. */
  | { t: 'checks' }
  | { t: 'setting'; what: ShellSetting }
  /** Nothing here needs to go on in the background: my timers may stand still until I am seen again. (The answer to `idle`.) */
  | { t: 'idle' }
  /** I am in a call: the app must go on in the background, microphone included. */
  | { t: 'call'; on: boolean }
  /** Save a file on the phone. Answer: `save`, then one more for each piece sent after it. */
  | { t: 'save'; name: string; type: string; size: number }
  /** I can take what another app shares now (false: not any more, it waits). Answer: `shared`, whenever there is something. */
  | { t: 'share'; on: boolean };

/** The pages of Android's settings the app can open. */
export type ShellSetting = 'notify' | 'full' | 'battery' | 'app';

/** What alerts for a closed app need, as Android says it right now. */
export interface ShellChecks {
  version: string;
  notify: boolean;
  /** Calls may show over the lock screen. */
  full: boolean;
  /** The app may go on in the background (only its own line needs that). */
  battery: boolean;
  via: 'google' | 'mozilla' | '';
  /** The line to Mozilla is open; if not, `problem` is the cause. */
  up: boolean;
  problem: string;
}

/** What another app shared. `url`: where this page can fetch the file; it never leaves the phone. */
export interface ShellShare {
  files: { name: string; type: string; url: string }[];
  title: string;
  text: string;
  more: number;
}

type FromShell = { t: 'perm'; on: boolean } | ({ t: 'sub' } & Partial<PushSub>) | { t: 'save'; ok: boolean } | ({ t: 'shared' } & ShellShare) | { t: 'open'; pub: string } | { t: 'idle' } | ({ t: 'checks' } & ShellChecks);

interface Port {
  postMessage(message: string | ArrayBuffer): void;
  onmessage: ((ev: MessageEvent) => void) | null;
}

const port = typeof window === 'undefined' ? undefined : (window as { cha7Shell?: Port }).cha7Shell;

/** Is this the Android app, and not a browser? */
export const inShell = port !== undefined;

let onShare: ((s: ShellShare) => void) | null = null;
let onOpen: ((pub: string) => void) | null = null;
let mayRest: () => boolean = () => true;
const waiting = new Map<string, Set<(m: FromShell) => void>>();
if (port) {
  port.onmessage = (ev) => {
    let m: FromShell;
    try {
      m = JSON.parse(String(ev.data)) as FromShell;
    } catch {
      return;
    }
    if (m.t === 'shared') return onShare?.(m);
    if (m.t === 'open') return onOpen?.(m.pub);
    if (m.t === 'idle') return mayRest() ? tellShell({ t: 'idle' }) : undefined;
    const all = waiting.get(m.t);
    waiting.delete(m.t);
    all?.forEach((done) => done(m));
  };
  // The app can only talk to a page that has said something. A locked page, or one without an account, says nothing else.
  port.postMessage(JSON.stringify({ t: 'here' } satisfies ToShell));
}

export function tellShell(m: ToShell): void {
  port?.postMessage(JSON.stringify(m));
}

/** Sends `m` and waits for the next answer of the kind `t` (null: none came in time). */
function ask<T extends FromShell['t']>(m: ToShell | ArrayBuffer, t: T, ms: number): Promise<Extract<FromShell, { t: T }> | null> {
  return new Promise((resolve) => {
    const done = (a: FromShell | null) => {
      clearTimeout(timer);
      waiting.get(t)?.delete(done);
      resolve(a as Extract<FromShell, { t: T }> | null);
    };
    const timer = setTimeout(() => done(null), ms);
    const set = waiting.get(t) ?? new Set();
    set.add(done);
    waiting.set(t, set);
    if (m instanceof ArrayBuffer) port?.postMessage(m);
    else tellShell(m);
  });
}

/** Asks for the notification permission. The person may take their time with the box. */
export const askShellPermission = async (): Promise<boolean> => (await ask({ t: 'perm' }, 'perm', 120_000))?.on === true;

/** This phone's push subscription, or null if there is none to be had (no Google services, no connection). */
export async function shellPush(vapid: string): Promise<PushSub | null> {
  const a = await ask({ t: 'push', vapid }, 'sub', 25_000);
  return a?.endpoint && a.p256dh && a.auth ? { endpoint: a.endpoint, p256dh: a.p256dh, auth: a.auth } : null;
}

/** Takes what other apps share, from now on. Returns what ends that. */
export function takeShellShares(fn: (s: ShellShare) => void): () => void {
  onShare = fn;
  tellShell({ t: 'share', on: true });
  return () => {
    if (onShare !== fn) return;
    onShare = null;
    tellShell({ t: 'share', on: false });
  };
}

/**
 * A tap on one of the app's notifications: that chat opens. (One tapped while
 * the page was gone or locked comes when the page takes shares again.)
 */
export function onShellOpen(fn: (pub: string) => void): () => void {
  onOpen = fn;
  return () => {
    if (onOpen === fn) onOpen = null;
  };
}

/**
 * Some minutes in the background, the Android app asks whether this page may
 * rest, as a browser does with a hidden tab by itself. `ok` says so. No
 * answer: it goes on, and is asked again. Pushes come in without the page.
 */
export function onShellIdle(ok: () => boolean): () => void {
  mayRest = ok;
  return () => {
    if (mayRest === ok) mayRest = () => true;
  };
}

/** Null: in a browser, or an app from before this. */
export const shellChecks = async (): Promise<ShellChecks | null> => (inShell ? ask({ t: 'checks' }, 'checks', 3_000) : null);

export const openShellSetting = (what: ShellSetting): void => tellShell({ t: 'setting', what });

// ---------- Saving a file ----------

/** One piece of a file. The app writes it before it asks for the next one, so no more than this is on its way. */
const PIECE = 1024 * 1024;

/** One file at a time: the app takes no second one meanwhile. */
let saving: Promise<unknown> = Promise.resolve();

async function save(file: Blob, name: string): Promise<boolean> {
  if ((await ask({ t: 'save', name, type: file.type, size: file.size }, 'save', 20_000))?.ok !== true) return false;
  for (let at = 0; at < file.size; at += PIECE) {
    const piece = await file.slice(at, at + PIECE).arrayBuffer();
    if ((await ask(piece, 'save', 20_000))?.ok !== true) return false;
  }
  return true;
}

/**
 * Every "Save" in cha7 is a link with `download` to a blob: address, tapped or
 * clicked by code. A WebView does nothing with those, so here the app gets
 * the file instead. The blobs are noted when their address is made (the
 * site's CSP lets nobody read a blob: address back), and forgotten with it.
 */
export function saveThroughShell(): void {
  if (!port) return;
  const blobs = new Map<string, Blob>();
  const make = URL.createObjectURL.bind(URL);
  const drop = URL.revokeObjectURL.bind(URL);
  URL.createObjectURL = (o: Blob | MediaSource) => {
    const url = make(o);
    if (o instanceof Blob) blobs.set(url, o);
    return url;
  };
  URL.revokeObjectURL = (url: string) => {
    blobs.delete(url);
    drop(url);
  };
  addEventListener('click', (e) => {
    const a = e.target instanceof Element ? e.target.closest('a') : null;
    const file = a?.hasAttribute('download') ? blobs.get(a.href) : undefined;
    if (!a || !file) return;
    e.preventDefault();
    const name = a.download || 'file';
    saving = saving.then(() => save(file, name)).then(
      (ok) => ok || alert('The file could not be saved. Is there room on the phone?'),
      () => {},
    );
  });
}
