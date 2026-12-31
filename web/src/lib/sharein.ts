// Shared into cha7 from another app (the manifest's share_target).
//
// The service worker (public/sw.js) takes the POST, keeps the files and the
// text in a cache of their own on this device and opens the app. Here the app
// reads that cache, empties it, and asks which chat it is for. Nothing of it
// is sent anywhere before the person picks a chat and taps Send there.
//
// What waits in the cache is as the other app gave it (not sealed by the app
// lock: the service worker has no key). It is gone once taken, and after
// SHARE_KEEP_MS if it never is.

// The Android app (lib/shell.ts) has no share target of that kind: there the
// app itself hands over what was shared, also while cha7 is already open.

import { takeShellShares } from './shell.ts';

/** The service worker's cache and keys (the same names as in public/sw.js). */
const SHARE_CACHE = 'cha7-share';
const SHARE_META = '/share-data/meta';
const SHARE_FILE = '/share-data/file/';

/** Shared and not taken (the app was closed again, or never unlocked): dropped after this long. */
export const SHARE_KEEP_MS = 15 * 60_000;

/** What another app shared: files (as picked ones would be) and a text for the message box. */
export interface SharedIn {
  files: File[];
  text: string;
  /** Files beyond what the service worker keeps at once: left out. */
  more: number;
}

/**
 * Can something be sent to this chat (contacts, Notes, groups I am in)? Not to
 * a request, a blocked contact, a group I left or one that waits for my Join.
 * For "Send to…" and for files dropped on a chat in the list.
 */
export const takesFiles = (c: { status: string; group?: { out?: unknown; invite?: unknown } | null }): boolean =>
  c.status === 'accepted' && !c.group?.out && !c.group?.invite;

/** What is dragged over the page holds files (not a text or a link). */
export const dragsFiles = (e: { dataTransfer: { types: readonly string[] } | null }): boolean => [...(e.dataTransfer?.types ?? [])].includes('Files');

/**
 * Files dropped where nothing takes them (beside a chat, on the settings, on
 * the lock screen): nothing happens. Else the browser opens the file in place
 * of cha7. What does take files (a chat, a row of the list) has said so before
 * this runs. Returns what stops it.
 */
export function ignoreStrayDrops(): () => void {
  const over = (e: DragEvent) => {
    if (e.defaultPrevented || !dragsFiles(e) || (e.target instanceof HTMLInputElement && e.target.type === 'file')) return;
    e.preventDefault();
    if (e.type === 'dragover' && e.dataTransfer) e.dataTransfer.dropEffect = 'none';
  };
  addEventListener('dragover', over);
  addEventListener('drop', over);
  return () => {
    removeEventListener('dragover', over);
    removeEventListener('drop', over);
  };
}

/** What the service worker wrote down about one share. */
export interface ShareMeta {
  at: number;
  title: string;
  text: string;
  url: string;
  more: number;
  files: { name: string; type: string; last: number }[];
}

/**
 * The message text of a share: title, text and link, each once, one per line.
 * Apps fill the three fields as they like (Android puts a page's address into
 * `text`, with or without its title), so a part that is already inside
 * another one is left out.
 */
export function shareText(title: string, text: string, url: string): string {
  const t = text.trim();
  const u = url.trim();
  const h = title.trim();
  const parts: string[] = [];
  if (h && !t.includes(h) && h !== u) parts.push(h);
  if (t) parts.push(t);
  if (u && !t.includes(u)) parts.push(u);
  return parts.join('\n');
}

/** The service worker's note, checked: null if it is not one, or too old. */
export function parseShareMeta(x: unknown, now: number): ShareMeta | null {
  if (typeof x !== 'object' || x === null) return null;
  const o = x as Record<string, unknown>;
  if (typeof o.at !== 'number' || !Number.isFinite(o.at) || o.at > now + 60_000 || now - o.at > SHARE_KEEP_MS) return null;
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  const files = Array.isArray(o.files) ? o.files : [];
  return {
    at: o.at,
    title: str(o.title),
    text: str(o.text),
    url: str(o.url),
    more: typeof o.more === 'number' && o.more > 0 ? Math.floor(o.more) : 0,
    files: files.map((f) => {
      const r = (typeof f === 'object' && f !== null ? f : {}) as Record<string, unknown>;
      return { name: str(r.name), type: str(r.type), last: typeof r.last === 'number' && r.last > 0 ? r.last : 0 };
    }),
  };
}

const store = (): CacheStorage | null => {
  try {
    return typeof caches === 'undefined' ? null : caches;
  } catch {
    return null;
  }
};

/** The app was opened by a share (the service worker's redirect says so in the address). */
export const openedByShare = (): boolean => typeof location !== 'undefined' && new URLSearchParams(location.search).has('share');

/**
 * Takes what was shared out of the cache: read into memory, then deleted, so
 * it is offered once. Null: nothing waits (or it waited too long and is gone now).
 */
export async function takeShared(): Promise<SharedIn | null> {
  const cs = store();
  if (!cs) return null;
  try {
    if (!(await cs.has(SHARE_CACHE))) return null;
    const cache = await cs.open(SHARE_CACHE);
    const res = await cache.match(SHARE_META);
    const meta = res ? parseShareMeta(await res.json().catch(() => null), Date.now()) : null;
    const files: File[] = [];
    for (let i = 0; meta && i < meta.files.length; i++) {
      const f = await cache.match(SHARE_FILE + i);
      if (!f) continue;
      const m = meta.files[i];
      files.push(new File([await f.blob()], m.name || 'file', { type: m.type, ...(m.last ? { lastModified: m.last } : {}) }));
    }
    await cs.delete(SHARE_CACHE);
    if (!meta) return null;
    const text = shareText(meta.title, meta.text, meta.url);
    return files.length || text ? { files, text, more: meta.more } : null;
  } catch {
    // The cache can't be read: whatever is in it goes.
    await cs.delete(SHARE_CACHE).catch(() => {});
    return null;
  }
}

/** Deletes a share that waited too long. Run before the app lock opens too: it reads nothing of the app's own data. */
export async function dropStaleShare(): Promise<void> {
  const cs = store();
  if (!cs) return;
  try {
    if (!(await cs.has(SHARE_CACHE))) return;
    const res = await (await cs.open(SHARE_CACHE)).match(SHARE_META);
    if (!res || !parseShareMeta(await res.json().catch(() => null), Date.now())) await cs.delete(SHARE_CACHE);
  } catch {
    // nothing to do
  }
}

/** Android app: what other apps share, as it comes. Read into memory, as above. Returns what ends that. */
export function watchShellShares(fn: (s: SharedIn) => void): () => void {
  return takeShellShares(async (s) => {
    const files: File[] = [];
    let lost = 0;
    for (const f of s.files) {
      try {
        const res = await fetch(f.url);
        if (!res.ok) throw new Error(String(res.status));
        files.push(new File([await res.blob()], f.name || 'file', { type: f.type }));
      } catch {
        lost++; // the other app took it back, or it is too big for the memory
      }
    }
    const text = shareText(s.title, s.text, '');
    if (files.length || text) fn({ files, text, more: s.more + lost });
  });
}
