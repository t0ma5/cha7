// Notices when a newer version has been deployed while the app is open.
// Checks /version.json when the app comes back to the foreground, when the
// network returns, and every 5 minutes. Never reloads by itself (a message
// being typed would be lost); the UI offers a reload button.

declare const __BUILD_ID__: string;

const CHECK_EVERY_MS = 5 * 60 * 1000;

export const update = $state({ ready: false });

async function check(): Promise<void> {
  if (update.ready || import.meta.env.DEV) return;
  try {
    const res = await fetch(`/version.json?t=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) return;
    const v = (await res.json()) as { build?: unknown };
    if (typeof v.build === 'string' && v.build !== __BUILD_ID__) update.ready = true;
  } catch {
    // offline: try again later
  }
}

export function watchForUpdates(): void {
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
