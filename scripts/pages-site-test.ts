// Test for the static site that cha7.pages.dev becomes after the move
// (web/pages-site, built into web/dist-pages): no app, no Functions, nothing
// about where the app is, every file it points at is there, and the old
// app's service worker is taken away safely.
// Needs web/dist (npm run build). Run: node scripts/pages-site-test.ts

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  (${detail})`}`);
  if (!ok) failures++;
};

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'web', 'dist');
const out = join(root, 'web', 'dist-pages');

if (!existsSync(join(dist, 'demo.html'))) {
  console.log('SKIP  web/dist is not built (npm run build)');
  process.exit(0);
}
const built = spawnSync(process.execPath, [join(root, 'web', 'pages-site', 'build.mjs')], { cwd: root, encoding: 'utf8' });
check('the build runs', built.status === 0, `${built.stdout}${built.stderr}`);

const has = (p: string) => existsSync(join(out, p));
const text = (p: string) => readFileSync(join(out, p), 'utf8');
const all: string[] = [];
const walk = (dir: string, rel = '') => {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) walk(join(dir, e.name), `${rel}${e.name}/`);
    else all.push(`${rel}${e.name}`);
  }
};
walk(out);

// ---------- what is there ----------
for (const p of ['index.html', '404.html', 'demo.html', 'whitepaper.html', 'whitepaper.css', 'whitepaper.pdf', 'icon.svg', 'montserrat-OFL.txt', '_headers', 'sw.js', 'version.json'])
  check(`has ${p}`, has(p));
check('has the demo\'s own files and the white paper\'s pictures', all.some((f) => f.startsWith('demo-assets/')) && all.some((f) => f.startsWith('diagrams/')));

// ---------- what is not ----------
check('no app: no /assets, no web manifest', !all.some((f) => f.startsWith('assets/')) && !has('manifest.webmanifest'));
check('no Functions: no _routes.json, no functions folder, no _worker.js', !has('_routes.json') && !has('functions') && !has('_worker.js'));
check('no redirect rules (the app\'s /share is gone with the app)', !has('_redirects'));
check('nothing of the app\'s code: no file is the app\'s entry', !all.some((f) => /^index-[A-Za-z0-9_-]{8}\.js$/.test(f)));

// ---------- the pages ----------
// The start page is the app's own start page without the app (web/landing): its
// markup is in its script bundle, so the checks read that too.
const landingJs = has('landing-assets') ? readdirSync(join(out, 'landing-assets')).filter((f) => f.endsWith('.js')).map((f) => text(`landing-assets/${f}`)).join('\n') : '';
const index = text('index.html') + '\n' + landingJs;
check('start page: the app\'s start page (its own bundle, the 16 feature cards)', landingJs.length > 0 && (landingJs.match(/class="fi[ "]/g) ?? []).length === 16, String((landingJs.match(/class="fi[ "]/g) ?? []).length));
check('start page: links to the demo, the white paper and GitHub', index.includes('href="/demo"') && index.includes('href="/whitepaper"') && index.includes('https://github.com/t0ma5/cha7'));
check('start page: none of the app\'s code (no sign-in, no restore, no server calls)', !/\/api\/|\/inbox\/|Restore from backup|Have a link\?|indexedDB/.test(landingJs));
// The owner's choice: the site does not say where cha7 is now.
const pages = [index, text('404.html')].join('\n');
check('says nothing about where the app is', !/boxtaiwan|moved|new address|workers\.dev/i.test(pages));
check('no way into an app from here: no #invite, no sign-in, no manifest link', !/#invite|#admin|#link=|rel="manifest"|serviceWorker/i.test(pages));
for (const p of ['index.html', '404.html']) {
  const t = text(p);
  // The CSP in _headers: scripts and styles from files only, nothing from elsewhere.
  // A <script> may only be a file of this site (src="/..."), never inline.
  const inlineScript = [...t.matchAll(/<script\b[^>]*>/gi)].some((m) => !/\ssrc="\/[^"]+"/.test(m[0]));
  check(`${p}: fits the CSP (no inline script or style, no outside file)`, !inlineScript && !/<style/i.test(t) && !/\sstyle=/i.test(t) && !/\son[a-z]+=/i.test(t) && !/(src|href)="https?:\/\/(?!github\.com\/t0ma5\/cha7)/i.test(t));
  const local = [...t.matchAll(/(?:src|href)="(\/[^"#?]*)"/g)].map((m) => m[1]);
  const missing = local.filter((u) => u !== '/' && !has(u.slice(1)) && !has(`${u.slice(1)}.html`));
  check(`${p}: every file it points at is in the site`, missing.length === 0, missing.join(' '));
}
check('404 page: says not found, offers the start page', text('404.html').includes('Nothing here') && text('404.html').includes('href="/"'));
{
  // The demo and the white paper came from the app's build: what they load must have come along.
  for (const p of ['demo.html', 'whitepaper.html']) {
    const local = [...text(p).matchAll(/(?:src|href)="(\/[^"#?]*)"/g)].map((m) => m[1]);
    const missing = local.filter((u) => u !== '/' && !has(u.slice(1)) && !has(`${u.slice(1)}.html`));
    check(`${p}: every file it loads is in the site`, missing.length === 0, missing.join(' '));
  }
  check('the demo loads nothing of the app\'s own /assets', !/["'(]\/assets\//.test(text('demo.html')));
}

// ---------- headers ----------
const headers = text('_headers');
check('headers: the same strict CSP for every page', headers.includes("Content-Security-Policy: default-src 'none'") && headers.includes('X-Content-Type-Options: nosniff'));
check('headers: /sw.js is never cached, so the old app\'s worker finds the new one', /\/sw\.js\r?\n\s+Cache-Control: no-cache/.test(headers));
{
  const hsts = headers.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('Strict-Transport-Security:'));
  check('headers: https only for a year, this host alone, not on the preload list', hsts.length === 1 && hsts[0] === 'Strict-Transport-Security: max-age=31536000', hsts.join(' | '));
}
check('headers: /version.json is never cached', /\/version\.json\r?\n\s+Cache-Control: no-store/.test(headers));

// ---------- the old app's service worker goes ----------
const sw = text('sw.js');
check('service worker: takes over at once, deletes the caches, unregisters itself', sw.includes('skipWaiting()') && sw.includes('caches.delete(') && sw.includes('registration.unregister()'));
check('service worker: answers no request itself (no fetch handler, no push handler)', !/addEventListener\(\s*'(fetch|push|notificationclick)'/.test(sw));
check('service worker: never touches what the app stored (no IndexedDB, no storage call)', !/indexedDB|localStorage|deleteDatabase|storage\.(clear|estimate)/.test(sw.replace(/\/\/.*$/gm, '')));
check('service worker: plain script, no imports', !/\bimport\b|importScripts/.test(sw.replace(/\/\/.*$/gm, '')));
{
  const app = JSON.parse(readFileSync(join(dist, 'version.json'), 'utf8')).build;
  const site = JSON.parse(text('version.json')).build;
  check('version.json: another build than the app\'s, so an open app offers "Update"', typeof site === 'string' && site !== app, `${site} / ${app}`);
}

// ---------- small ----------
const bytes = all.reduce((n, f) => n + statSync(join(out, f)).size, 0);
check('no file over 25 MB (the Pages limit)', all.every((f) => statSync(join(out, f)).size < 25 * 1024 * 1024), String(bytes));

console.log(failures ? `\n${failures} check(s) failed.` : '\nAll checks passed.');
process.exit(failures ? 1 : 0);
