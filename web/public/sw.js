// cha7 service worker: makes the app installable and loadable offline.
// - /inbox and /api are never touched (always network).
// - Page loads: network first, so a new deploy is picked up on the next
//   online load. The cached copy is used when offline, and also when the
//   network takes longer than NAV_WAIT_MS (a phone whose radio is just
//   waking up): the app then starts at once and the network answer still
//   updates the cache for next time.
// - /assets/* (content-hashed): cache first.

// - POST /share (the manifest's share_target): files or text another app
//   shared into cha7. They are kept on this device (a cache of their own) and
//   the app is opened, which asks where to send them. Nothing of it goes to
//   the network. Only a share from the device is taken, not a form another
//   site posts here (`shareAllowed`), and only up to a size (SHARE_MAX_BYTES).

const CACHE = 'cha7-v5';
const NAV_WAIT_MS = 2500;
/** What was shared into the app and not sent yet (lib/sharein.ts reads and empties it). */
const SHARE_CACHE = 'cha7-share';
const SHARE_META = '/share-data/meta';
const SHARE_FILE = '/share-data/file/';
/** More files than a chat takes at once are not kept (the app says "only the first 10"). */
const SHARE_MAX_FILES = 20;
/** Shared text is cut here (a message holds 10 KB). */
const SHARE_MAX_TEXT = 20000;
/** Files are kept up to this much in all; what comes after is not kept (counted as "more"). */
const SHARE_MAX_BYTES = 512 * 1024 * 1024;
/** A request that says it is bigger than this is not read at all. */
const SHARE_MAX_BODY = SHARE_MAX_BYTES + 16 * 1024 * 1024;

/**
 * Is this POST /share a share from the device (the share sheet), and not a
 * form on some other site posting here?
 *
 * A share from the share sheet is a top-level page load that no page started:
 * it has no referrer, and the browser marks it `Sec-Fetch-Site: none`. A form
 * on another site is marked `cross-site` (`same-site` from a sister address)
 * and carries that site's `Origin`.
 *
 * What a service worker can see of that: the browser adds `Sec-Fetch-Site`
 * and `Origin` after it has asked the service worker, so here they are
 * usually not there. They are checked if they are. What is always there:
 * - `mode` and `destination`: only a top-level page load is taken (never a
 *   frame inside another page, never a script's request);
 * - `referrer`: another site's page that posts here names itself, unless it
 *   chose to send no referrer. Empty (the share sheet), an app on this
 *   device (`android-app://…`, which no page can send) or this app: taken.
 * So a page that hides its referrer can still open the app with text or
 * files of its choosing. That is all it can do: nothing is sent anywhere,
 * the app shows what was shared and asks whom to send it to, and what is
 * not sent is dropped after 15 minutes.
 */
function shareAllowed(req, self_origin) {
  if (req.mode !== 'navigate' || (req.destination && req.destination !== 'document')) return false;
  const site = req.headers.get('Sec-Fetch-Site');
  if (site && site !== 'none' && site !== 'same-origin') return false;
  const origin = req.headers.get('Origin');
  if (origin && origin !== 'null' && origin !== self_origin) return false;
  if (req.referrer && !req.referrer.startsWith('android-app://')) {
    try {
      if (new URL(req.referrer).origin !== self_origin) return false;
    } catch {
      return false;
    }
  }
  const length = Number(req.headers.get('Content-Length') || 0);
  return !(length > SHARE_MAX_BODY);
}

/**
 * Something was shared into cha7: keep it in the share cache (replacing what
 * was there) and go to the app. Whatever goes wrong, the answer is the app.
 */
async function takeShare(req) {
  try {
    // Not a share from this device, or too big to read: nothing is kept, nothing replaced.
    if (!shareAllowed(req, self.location.origin)) return Response.redirect('/', 303);
    const form = await req.formData();
    await caches.delete(SHARE_CACHE);
    const cache = await caches.open(SHARE_CACHE);
    const str = (k) => {
      const v = form.get(k);
      return typeof v === 'string' ? v.slice(0, SHARE_MAX_TEXT) : '';
    };
    const files = form.getAll('files').filter((f) => typeof f !== 'string' && f.size > 0);
    const kept = [];
    let bytes = 0;
    for (const f of files.slice(0, SHARE_MAX_FILES)) {
      if (bytes + f.size > SHARE_MAX_BYTES) break;
      bytes += f.size;
      kept.push(f);
    }
    const meta = {
      at: Date.now(),
      title: str('title'),
      text: str('text'),
      url: str('url'),
      more: files.length - kept.length,
      files: kept.map((f) => ({ name: String(f.name || '').slice(0, 300), type: String(f.type || ''), last: Number(f.lastModified) || 0 })),
    };
    for (let i = 0; i < kept.length; i++) {
      await cache.put(SHARE_FILE + i, new Response(kept[i], { headers: { 'Content-Type': 'application/octet-stream' } }));
    }
    // Written last: without it the app sees nothing shared.
    await cache.put(SHARE_META, new Response(JSON.stringify(meta), { headers: { 'Content-Type': 'application/json' } }));
  } catch {
    // not a form, or no room to keep it: the app opens without it
  }
  return Response.redirect('/?share=1', 303);
}

/**
 * The app's own files a page names (content-hashed, under /assets/): what it
 * loads at once, and the parts it loads on first use that must work with no
 * network too (`<meta name="cha7-offline">`, see vite.config.ts: the QR
 * scanner of a Nearby chat).
 */
const assetsOf = (html) => [...new Set(html.match(/\/assets\/[A-Za-z0-9._-]+/g) ?? [])];

/** A complete answer: not an error, and not a part of a file (206, what Safari asks of video and audio), which a cache can't take. */
const whole = (res) => res.ok && res.status !== 206;

/** Puts a copy into the cache. Never fails the request it belongs to (no room left, a body that can't be stored). */
function keep(req, res) {
  const copy = res.clone();
  caches
    .open(CACHE)
    .then((cache) => cache.put(req, copy))
    .catch(() => {});
}

self.addEventListener('install', () => self.skipWaiting());

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys()) if (key !== CACHE && key !== SHARE_CACHE) await caches.delete(key);
      // Files of the demo an earlier worker kept: not part of the app (see the fetch handler).
      const cache = await caches.open(CACHE);
      for (const key of await cache.keys()) if (new URL(key.url).pathname.startsWith('/demo')) await cache.delete(key);
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // Shared into the app from another app: answered here, never sent to the server.
  if (req.method === 'POST' && url.pathname === '/share') return event.respondWith(takeShare(req));
  if (req.method !== 'GET') return;
  // What was shared is read from its cache by the app itself, never served as a page or a file.
  if (url.pathname.startsWith('/share-data/')) return event.respondWith(new Response(null, { status: 404 }));
  // (/shell-shared/: what another app shared into the Android app, answered by that app.)
  if (url.pathname.startsWith('/shell-shared/') || url.pathname.startsWith('/inbox/') || url.pathname.startsWith('/api/') || url.pathname === '/version.json') return;

  if (req.mode === 'navigate') {
    let saving = Promise.resolve();
    const fromNet = (async () => {
      const res = await fetch(req);
      // Only the app shell itself may become the offline page, and only with
      // the files it loads: a shell whose assets aren't cached would start
      // blank when offline.
      if (res.ok && url.pathname === '/' && (res.headers.get('Content-Type') ?? '').includes('text/html')) {
        const copy = res.clone();
        saving = (async () => {
          const html = await copy.clone().text();
          const cache = await caches.open(CACHE);
          const assets = assetsOf(html);
          for (const a of assets) {
            if (await cache.match(a)) continue;
            const r = await fetch(a);
            if (!r.ok || (r.headers.get('Content-Type') ?? '').includes('text/html')) return; // not complete: keep the old shell
            await cache.put(a, r);
          }
          const before = await cache.match('/');
          const old = before ? assetsOf(await before.text()) : [];
          await cache.put('/', copy);
          // Another version of the app: the files of versions before the last one go
          // (their names never come back). The last one's stay until the next
          // version: a page that was answered with the old shell a moment ago (the
          // network was slow) is still loading them. Parts loaded when first used
          // are fetched again when needed.
          if (old.length && (old.length !== assets.length || old.some((a) => !assets.includes(a)))) {
            for (const key of await cache.keys()) {
              const path = new URL(key.url).pathname;
              if (path.startsWith('/assets/') && !assets.includes(path) && !old.includes(path)) await cache.delete(key);
            }
          }
        })().catch(() => {});
      }
      return res;
    })();
    // Keep the worker alive until the cache is updated, even if the cached copy answered first.
    event.waitUntil(fromNet.then(() => saving).catch(() => {}));
    event.respondWith(
      (async () => {
        const cached = url.pathname === '/' ? await caches.match('/') : undefined;
        if (!cached) {
          try {
            return await fromNet;
          } catch {
            return (await caches.match('/')) ?? Response.error();
          }
        }
        const slow = new Promise((r) => setTimeout(() => r(null), NAV_WAIT_MS));
        try {
          const first = await Promise.race([fromNet, slow]);
          return first && first.ok ? first : cached; // slow, or a server error: the cached app
        } catch {
          return cached;
        }
      })(),
    );
    return;
  }

  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(
      (async () => {
        const cached = await caches.match(req);
        if (cached) return cached;
        const res = await fetch(req);
        // Never cache an HTML fallback page under an asset name (a file gone after a deploy).
        if (whole(res) && !(res.headers.get('Content-Type') ?? '').includes('text/html')) keep(req, res);
        return res;
      })(),
    );
    return;
  }

  // The demo is not part of the installed app: always from the network, nothing of it kept.
  if (url.pathname.startsWith('/demo')) return;

  event.respondWith(
    (async () => {
      try {
        const res = await fetch(req);
        if (whole(res)) keep(req, res);
        return res;
      } catch {
        return (await caches.match(req)) ?? Response.error();
      }
    })(),
  );
});

// Notification click: focus an open cha7 window (or open one) and tell it
// which chat to show.
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const pub = event.notification.data?.pub;
  event.waitUntil(
    (async () => {
      const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const win = wins[0] ?? (await self.clients.openWindow('/'));
      if (!win) return;
      await win.focus?.();
      if (pub) win.postMessage({ t: 'open', pub });
    })(),
  );
});

// Web Push from the server carries no data (no sender, no text) by design,
// but for one word, encrypted for this device: {"t":"msg"}, {"t":"call"} (a
// call rings) or {"t":"over"} (it no longer does). No caller, no key. A call
// shows "Incoming call"; a tap opens the app, which gets the waiting call the
// usual way and rings if it still does.

/**
 * Safari (and every browser on an iPhone or iPad, all WebKit; the installed
 * app there names no browser at all): each push has to show a notification.
 * Chrome and its kin, also on Android, say "AppleWebKit" too, so they are
 * told apart by their own names.
 */
const SHOW_EVERY_PUSH = (() => {
  const ua = self.navigator?.userAgent ?? '';
  return ua.includes('AppleWebKit/') && !['Chrome/', 'Chromium/', 'Android', 'Edg/'].some((x) => ua.includes(x));
})();

self.addEventListener('push', (event) => {
  let kind = '';
  try {
    kind = event.data?.json()?.t;
  } catch {
    // an empty push, or not ours: a message
  }
  const call = kind === 'call';
  event.waitUntil(
    (async () => {
      // App already open and visible: the live connection shows the message (or the call).
      const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const inFront = wins.some((w) => w.visibilityState === 'visible' && w.focused);
      const tag = call ? 'cha7-call' : 'cha7-new';
      if (inFront) {
        // Safari counts every push that shows no notification, and after a few it ends the
        // subscription: there one is shown all the same and taken away at once. Everywhere
        // else nothing is shown (on Android the taking away came too late or not at all,
        // and a "New message" stayed for a message already read).
        if (!SHOW_EVERY_PUSH) return;
        // Its own tag: a notification already there for an earlier message stays as it is.
        await self.registration.showNotification('cha7', { body: call ? 'Incoming call' : kind === 'over' ? 'The call is over' : 'New message', tag: 'cha7-seen', silent: true, icon: '/icon-192.png', badge: '/icon-192.png' });
        for (const n of await self.registration.getNotifications({ tag: 'cha7-seen' })) n.close();
        return;
      }
      if (kind === 'over') {
        // The caller gave up, or it was answered on another device. An "Incoming call" still shown says so now
        // (in place, without a sound). None there: nothing to say, but Safari wants something shown.
        if ((await self.registration.getNotifications({ tag: 'cha7-call' })).length || SHOW_EVERY_PUSH)
          await self.registration.showNotification('cha7', { body: 'The call is over', tag: 'cha7-call', silent: true, icon: '/icon-192.png', badge: '/icon-192.png' });
        return;
      }
      if (call) {
        // One at a time: a second ring (or the page's own pop-up, same tag) replaces it.
        await self.registration.showNotification('cha7', {
          body: 'Incoming call',
          tag,
          renotify: true,
          icon: '/icon-192.png',
          badge: '/icon-192.png',
          vibrate: [300, 200, 300, 200, 300],
        });
        return;
      }
      await self.registration.showNotification('cha7', {
        body: 'New message',
        tag,
        renotify: true,
        icon: '/icon-192.png',
        badge: '/icon-192.png',
      });
    })(),
  );
});
