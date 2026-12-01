// cha7 service worker: makes the app installable and loadable offline.
// - /inbox and /api are never touched (always network).
// - Page loads: network first, so a new deploy is picked up on the next
//   online load. The cached copy is used when offline, and also when the
//   network takes longer than NAV_WAIT_MS (a phone whose radio is just
//   waking up): the app then starts at once and the network answer still
//   updates the cache for next time.
// - /assets/* (content-hashed): cache first.

const CACHE = 'cha7-v5';
const NAV_WAIT_MS = 2500;

/** The app's own files a page names (content-hashed, under /assets/). */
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
      for (const key of await caches.keys()) if (key !== CACHE) await caches.delete(key);
      // Files of the demo an earlier worker kept: not part of the app (see the fetch handler).
      const cache = await caches.open(CACHE);
      for (const key of await cache.keys()) if (new URL(key.url).pathname.startsWith('/demo')) await cache.delete(key);
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/inbox/') || url.pathname.startsWith('/api/') || url.pathname === '/version.json') return;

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
          // Another version of the app: the files of the one before go (their names
          // never come back). Parts loaded when first used are fetched again then.
          if (old.length && (old.length !== assets.length || old.some((a) => !assets.includes(a)))) {
            for (const key of await cache.keys()) {
              const path = new URL(key.url).pathname;
              if (path.startsWith('/assets/') && !assets.includes(path)) await cache.delete(key);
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
// with one exception: a call ringing. That push has a payload, encrypted for
// this device, that says only {"t":"call"}: no caller, no key. It shows
// "Incoming call"; a tap opens the app, which gets the waiting call the usual
// way and rings if it still does.
self.addEventListener('push', (event) => {
  let call = false;
  try {
    call = event.data?.json()?.t === 'call';
  } catch {
    // no payload, or not ours: a message
  }
  event.waitUntil(
    (async () => {
      // App already open and visible: the live connection shows the message (or the call).
      // A notification is shown all the same and taken away at once: Safari counts
      // every push that shows none, and after a few it ends the subscription.
      const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const inFront = wins.some((w) => w.visibilityState === 'visible' && w.focused);
      const tag = call ? 'cha7-call' : 'cha7-new';
      if (inFront) {
        // Its own tag: a notification already there for an earlier message stays as it is.
        await self.registration.showNotification('cha7', { body: call ? 'Incoming call' : 'New message', tag: 'cha7-seen', silent: true, icon: '/icon-192.png', badge: '/icon-192.png' });
        for (const n of await self.registration.getNotifications({ tag: 'cha7-seen' })) n.close();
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
