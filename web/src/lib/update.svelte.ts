// Notices when a newer version has been deployed while the app is open.
// Checks /version.json when the app comes back to the foreground, when the
// network returns, and every 5 minutes.
//
// The new version is loaded by itself only when nothing would be lost by it:
// in the background, or right when the app comes to the front, and never while
// something holds it off (`holdReload`: a call, a recording, a message being
// typed...). Otherwise the UI offers a reload button, as it always does while
// the app is in front.
//
// A version is a hash of the app's own code and styles, without the start
// page (vite.config.ts writes it into index.html and /version.json). A deploy
// that changes only other things (the start page's text, the demo, pictures,
// documents) is not an update.

import { updateBuild } from '@cha7/shared';
import { noteReply } from './clock.ts';
import { lock } from './lock.svelte.ts';
import { tab } from './tab.svelte.ts';

/** This page's version, as the build wrote it into index.html (vite.config.ts: the app's content, without the start page). */
function ownBuild(): string {
  return document.querySelector<HTMLMetaElement>('meta[name="cha7-build"]')?.content ?? '';
}

/**
 * Read once, when the app starts: later the page may gain tags that are not
 * in index.html (the stylesheet of a part that is loaded when first used),
 * and they must not look like another version.
 */
let own: string | null = null;

const CHECK_EVERY_MS = 5 * 60 * 1000;
/** The version this tab last reloaded itself for (sessionStorage): once per version, so a cached old page can't loop. */
const RELOADED_KEY = 'cha7-auto-reload';
/** The chat that was open when this tab reloaded itself (sessionStorage, this tab only, read once). */
const REOPEN_KEY = 'cha7-reopen';
/** Which chat is open now (set by Home); null: none. */
let openNow: (() => string | null) | null = null;

/** Home tells which chat is open, so an automatic reload can bring it back. */
export function keepOpenChat(f: () => string | null): void {
  openNow = f;
}

/** The chat to open again after an automatic reload, once; null if there is none. */
export function takeReopen(): string | null {
  try {
    const pub = sessionStorage.getItem(REOPEN_KEY);
    sessionStorage.removeItem(REOPEN_KEY);
    return pub;
  } catch {
    return null;
  }
}

/** In the background, the reload waits this long: what the app does on its way there (receipts, locking) goes first. */
const HIDDEN_WAIT_MS = 1000;

export const update = $state({ ready: false });

/** The version the server has (once `update.ready`). */
let next = '';
/** Only the app itself (main.ts) reloads; the demo never calls `watchForUpdates`. */
let watching = false;

// ---------- What holds a reload off ----------

const holds = new Set<{ why: string }>();

/**
 * Something is going on that a reload would lose: no automatic reload until
 * the returned function is called (calling it twice is harmless). A hold that
 * is never let go only leaves the reload button.
 */
export function holdReload(why: string): () => void {
  const h = { why };
  holds.add(h);
  return () => {
    // It ended while the app is in the background: now is the time.
    if (holds.delete(h) && document.hidden) reloadSoon();
  };
}

/** Something is going on (or typed) that a reload would lose. */
export const isHeld = (): boolean => holds.size > 0;

/** Holds a reload off for as long as `work` runs. */
export async function holding<T>(why: string, work: () => Promise<T>): Promise<T> {
  const done = holdReload(why);
  try {
    return await work();
  } finally {
    done();
  }
}

function safe(): boolean {
  // "cha7 is open in another tab": nothing of the app runs here.
  if (tab.mine === false) return true;
  // The app lock is on and open: a reload would ask for the PIN. The next lock is a reload anyway.
  if (lock.on) return false;
  return holds.size === 0;
}

function autoReload(): void {
  if (import.meta.env.DEV || !watching || !update.ready || !next || !safe()) return;
  try {
    if (sessionStorage.getItem(RELOADED_KEY) === next) return; // tried already: the button is left
    sessionStorage.setItem(RELOADED_KEY, next);
    // The chat that is open comes back after the reload (its scroll position is kept anyway).
    const open = openNow?.();
    if (open) sessionStorage.setItem(REOPEN_KEY, open);
  } catch {
    return; // no storage, no guard against a loop: the button only
  }
  location.reload();
}

let hiddenTimer: ReturnType<typeof setTimeout> | null = null;
function reloadSoon(): void {
  if (!update.ready) return;
  if (hiddenTimer) clearTimeout(hiddenTimer);
  hiddenTimer = setTimeout(() => {
    hiddenTimer = null;
    if (document.hidden) autoReload();
  }, HIDDEN_WAIT_MS);
}

// ---------- Checking ----------

/** `front`: the app just came to the front (or just started), so a reload now is not in anyone's way. */
async function check(front = false): Promise<void> {
  if (update.ready || import.meta.env.DEV) return;
  try {
    const sent = Date.now();
    const res = await fetch(`/version.json?t=${sent}`, { cache: 'no-store' });
    // The answer also tells the server's time: a wrong device clock is corrected with it (lib/clock.ts).
    noteReply(res, sent, Date.now());
    if (!res.ok) return;
    // Only `build` counts (the file also says the protocol version and the build day: shared/src/version.ts).
    const newer = updateBuild(await res.json(), (own ??= ownBuild()));
    if (!newer) return;
    next = newer;
    update.ready = true;
    if (document.hidden) reloadSoon();
    else if (front) autoReload();
  } catch {
    // offline: try again later
  }
}

export function watchForUpdates(): void {
  own ??= ownBuild();
  watching = true;
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) reloadSoon();
    else if (update.ready) autoReload();
    else void check(true);
  });
  window.addEventListener('online', () => void check());
  setInterval(() => {
    if (!document.hidden) void check();
  }, CHECK_EVERY_MS);
  void check(true);
}

export function applyUpdate(): void {
  location.reload();
}
