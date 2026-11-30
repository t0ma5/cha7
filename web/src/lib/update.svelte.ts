// Notices when a newer version has been deployed while the app is open.
// Checks /version.json when the app comes back to the foreground, when the
// network returns, and every 5 minutes. Never reloads by itself (a message
// being typed would be lost); the UI offers a reload button.
//
// A version is named by the app's own files: the entry script and the
// stylesheet index.html loads (content-hashed, so they change exactly when
// the app's code or styles do). A deploy that changes only other files (the
// demo, pictures, documents) is not an update. vite.config.ts writes the
// same string into /version.json.

/** This page's version: what index.html loaded, as `/assets/<entry>.js|/assets/<style>.css`. */
function ownBuild(): string {
  const js = document.querySelector<HTMLScriptElement>('script[type="module"][src*="/assets/"]');
  const css = [...document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"][href*="/assets/"]')];
  const path = (u: string) => new URL(u, location.href).pathname;
  return [js ? path(js.src) : '', ...css.map((l) => path(l.href)).sort()].join('|');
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
    const res = await fetch(`/version.json?t=${Date.now()}`, { cache: 'no-store' });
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
