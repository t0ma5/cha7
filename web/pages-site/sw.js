// The static site has no app, so it needs no service worker. This file is
// here for devices that still have the app's service worker from before
// (public/sw.js): a browser looks for a newer /sw.js when the page is
// opened, finds this one, and this one takes itself away. Then the page
// loads straight from the network.
//
// It deletes the caches of the app's files, nothing else. What the app
// stored on the device (the account's keys, chats) is not touched.

self.addEventListener('install', () => self.skipWaiting());

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys()) await caches.delete(key);
      await self.registration.unregister();
      // Open pages load again, now without a service worker (the cached app would only show errors).
      const pages = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const page of pages) {
        try {
          await page.navigate(page.url);
        } catch {
          // a page this worker does not control: it gets the new site on its next load
        }
      }
    })(),
  );
});
