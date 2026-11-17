// cha7 service worker: makes the app installable and loadable offline.
// - /inbox and /api are never touched (always network).
// - Page loads: network first, cached copy only when offline, so a new
//   deploy is picked up on the next online load.
// - /assets/* (content-hashed): cache first.

const CACHE = 'cha7-v4';

self.addEventListener('install', () => self.skipWaiting());

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys()) if (key !== CACHE) await caches.delete(key);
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
    event.respondWith(
      (async () => {
        try {
          const res = await fetch(req);
          // Only the app shell itself may become the offline page.
          if (res.ok && url.pathname === '/' && (res.headers.get('Content-Type') ?? '').includes('text/html'))
            (await caches.open(CACHE)).put('/', res.clone());
          return res;
        } catch {
          return (await caches.match('/')) ?? Response.error();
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
        if (res.ok) (await caches.open(CACHE)).put(req, res.clone());
        return res;
      })(),
    );
    return;
  }

  event.respondWith(
    (async () => {
      try {
        const res = await fetch(req);
        if (res.ok) (await caches.open(CACHE)).put(req, res.clone());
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

// Web Push from the server carries no data (no sender, no text) by design.
self.addEventListener('push', (event) => {
  event.waitUntil(
    (async () => {
      // App already open and visible: the live connection shows the message.
      const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      if (wins.some((w) => w.visibilityState === 'visible' && w.focused)) return;
      await self.registration.showNotification('cha7', {
        body: 'New message',
        tag: 'cha7-new',
        renotify: true,
        icon: '/icon-192.png',
        badge: '/icon-192.png',
      });
    })(),
  );
});
