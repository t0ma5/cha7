// Notices when a newer version has been deployed while the app is open.
// Checks /version.json when the app comes back to the foreground, when the
// network returns, and every 5 minutes. Never reloads by itself (a message
// being typed would be lost); the UI offers a reload button.
//
// A version is a hash of the app's own code and styles, without the start
// page (vite.config.ts writes it into index.html and /version.json). A deploy
// that changes only other things (the start page's text, the demo, pictures,
// documents) is not an update.

import { noteReply } from './clock.ts';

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

export const update = $state({ ready: false });

async function check(): Promise<void> {
  if (update.ready || import.meta.env.DEV) return;
  try {
    const sent = Date.now();
    const res = await fetch(`/version.json?t=${sent}`, { cache: 'no-store' });
    // The answer also tells the server's time: a wrong device clock is corrected with it (lib/clock.ts).
    noteReply(res, sent, Date.now());
    if (!res.ok) return;
    const v = (await res.json()) as { build?: unknown };
    if (typeof v.build === 'string' && v.build !== (own ??= ownBuild())) update.ready = true;
  } catch {
    // offline: try again later
  }
}

export function watchForUpdates(): void {
  own ??= ownBuild();
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) void check();
  });
  window.addEventListener('online', () => void check());
  setInterval(() => {
    if (!document.hidden) void check();
  }, CHECK_EVERY_MS);
  void check();
}

export function applyUpdate(): void {
  location.reload();
}
