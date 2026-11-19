// Connection log: what happened when, on this device only, to find out why
// messages came late (a dead connection, a slow start, a lost database…).
// Kept in localStorage, not IndexedDB, so it still works when the database
// is the problem. Holds no message content, no keys, no names: only events,
// times and counts. Shown (and copyable) in Settings › Devices.

const KEY = 'cha7-diag';
const MAX_LINES = 400;

let lines: string[] | null = null;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
/** Start of this page load: times in the log are also shown relative to it. */
const t0 = typeof performance !== 'undefined' ? performance.now() : 0;

function load(): string[] {
  if (lines) return lines;
  try {
    const raw = localStorage.getItem(KEY);
    const v = raw ? (JSON.parse(raw) as unknown) : [];
    lines = Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(-MAX_LINES) : [];
  } catch {
    lines = [];
  }
  return lines;
}

function save(): void {
  saveTimer = null;
  try {
    localStorage.setItem(KEY, JSON.stringify(load()));
  } catch {
    // storage full or blocked: the log stays in memory
  }
}

const pad = (n: number, w = 2) => String(n).padStart(w, '0');

/** Adds one line: local time, seconds since this page loaded, the event. */
export function diag(event: string): void {
  const d = new Date();
  const since = typeof performance !== 'undefined' ? ((performance.now() - t0) / 1000).toFixed(1) : '?';
  const line = `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)} +${since}s ${event}`;
  const l = load();
  l.push(line);
  if (l.length > MAX_LINES) l.splice(0, l.length - MAX_LINES);
  // Written soon, and at once when the page is being hidden (it may not come back).
  saveTimer ??= setTimeout(save, 2_000);
}

/** Writes pending lines now (page hidden or closing). */
export function diagFlush(): void {
  if (saveTimer) clearTimeout(saveTimer);
  save();
}

export function diagLines(): string[] {
  return [...load()];
}

export function diagClear(): void {
  lines = [];
  diagFlush();
}

if (typeof window !== 'undefined') {
  const nav = performance.getEntriesByType?.('navigation')[0] as PerformanceNavigationTiming | undefined;
  diag(`page load (${nav?.type ?? 'unknown'}), ${document.hidden ? 'hidden' : 'visible'}, ${navigator.onLine ? 'online' : 'offline'}${matchMedia('(display-mode: standalone)').matches ? ', installed app' : ''}`);
  document.addEventListener('visibilitychange', () => {
    diag(document.hidden ? 'hidden' : 'visible');
    if (document.hidden) diagFlush();
  });
  window.addEventListener('pageshow', (e) => {
    if (e.persisted) diag('page restored from cache (bfcache)');
  });
  window.addEventListener('pagehide', () => {
    diag('page hide');
    diagFlush();
  });
  window.addEventListener('online', () => diag('network: online'));
  window.addEventListener('offline', () => diag('network: offline'));
}
