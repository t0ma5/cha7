// Build check of the demo (run by `npm run build` after both builds).
// The demo shares the visitor's origin with their real cha7, so it must never
// get at its storage, its service worker or the server. Fails the build when:
//   - demo/main.ts doesn't import lockdown.ts before anything else
//   - lockdown.ts no longer swaps IndexedDB, both storages, fetch, WebSocket,
//     BroadcastChannel, Web Locks, the service worker and passkeys
//     (navigator.credentials)
//   - the built demo page or its scripts register a service worker, link the
//     app's manifest, or lack the lockdown
//   - the app's own page (index.html) loads anything of the demo

import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const web = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(web, 'dist');
const fails = [];
const need = (ok, what) => {
  if (!ok) fails.push(what);
};

const main = readFileSync(join(web, 'demo', 'main.ts'), 'utf8');
const firstImport = main.split('\n').find((l) => /^\s*import\b/.test(l)) ?? '';
need(/from '\.\/lockdown\.ts'/.test(firstImport), "demo/main.ts: the first import must be './lockdown.ts'");

const lock = readFileSync(join(web, 'demo', 'lockdown.ts'), 'utf8');
for (const name of ["'indexedDB'", "'localStorage'", "'sessionStorage'", "'fetch'", "'WebSocket'", "'XMLHttpRequest'", "'RTCPeerConnection'", "'BroadcastChannel'", "'serviceWorker'", "'locks'", "'caches'", "'WebTransport'", "'SharedWorker'", "'setAppBadge'", "'clearAppBadge'", "'credentials'"])
  need(lock.includes(name), `demo/lockdown.ts no longer swaps ${name}`);

need(existsSync(join(dist, 'demo.html')), 'dist/demo.html is missing');
const page = existsSync(join(dist, 'demo.html')) ? readFileSync(join(dist, 'demo.html'), 'utf8') : '';
need(!/sw\.js|manifest/.test(page), 'dist/demo.html must not link the service worker or the app manifest');
need(!/src="\/assets\//.test(page), 'dist/demo.html must load only /demo-assets/');

const dir = join(dist, 'demo-assets');
const js = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.js')) : [];
need(js.length > 0, 'no demo scripts in dist/demo-assets');
const all = js.map((f) => readFileSync(join(dir, f), 'utf8')).join('\n');
need(all.includes('cha7-demo-lockdown'), 'the built demo has no lockdown');
need(!/serviceWorker\s*\.\s*register|\/sw\.js/.test(all), 'the built demo registers a service worker');
need(!all.includes("new BroadcastChannel('cha7-lock')") || all.includes('cha7-demo-lockdown'), 'lock channel without lockdown');

// Order in the built page: one entry script, the lockdown inside it, and no
// other script that runs before it. A chunk the entry imports statically
// would run first (imports are hoisted), before the lockdown.
const entries = [...page.matchAll(/<script[^>]*\ssrc="\/demo-assets\/([^"]+\.js)"/g)].map((m) => m[1]);
need(entries.length === 1 && (page.match(/<script\b/g) ?? []).length === 1, 'dist/demo.html must load exactly one script');
const entry = entries[0] && existsSync(join(dir, entries[0])) ? readFileSync(join(dir, entries[0]), 'utf8') : '';
need(entry.includes('cha7-demo-lockdown') && entry.includes('Demo: no network.'), "the demo's entry script does not hold the lockdown");
need(!/(?:^|[;}\n])\s*import\s*(?:[\w$*{},\s]+from\s*)?["']/.test(entry), "the demo's entry script imports another script statically: it would run before the lockdown");
// Inside the entry: the lockdown's code comes before the app's first use of the database.
const at = (s) => (entry.indexOf(s) < 0 ? Infinity : entry.indexOf(s));
need(at('Demo: no network.') < at('indexedDB.open('), 'in the built demo the lockdown comes after app code');

const index = readFileSync(join(dist, 'index.html'), 'utf8');
need(!index.includes('demo-assets'), 'dist/index.html loads demo files');

if (fails.length) {
  console.error(`Demo check FAILED:\n  - ${fails.join('\n  - ')}`);
  process.exit(1);
}
console.log(`Demo check ok (${js.length} scripts).`);
