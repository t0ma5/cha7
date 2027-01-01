// Builds the STATIC site of cha7.pages.dev (the landing page since the move,
// docs/plans/live-move.md): the start page (the app's own, without the app:
// web/landing), the demo, the white paper and a 404 page. No app, no Pages
// Functions, no _routes.json.
//
//   npm run build              (the app, the demo and the white paper into web/dist)
//   npm run build:pages-site   (the landing build, then this: web/dist-pages)
//   npm run deploy:pages-site  (scripts/deploy-pages-site.mjs: from a copy outside the repo)
//
// The page says nothing about where the app is. That is on purpose.

import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const dist = join(here, '..', 'dist');
const out = join(here, '..', 'dist-pages');
const fail = (msg) => {
  console.error(msg);
  process.exit(1);
};

/** Taken from the app's build as they are. */
const FROM_DIST = ['demo.html', 'demo-assets', 'whitepaper.html', 'whitepaper.css', 'whitepaper.pdf', 'diagrams', 'icon.svg', 'demo-still.webp', 'built-with-cloudflare.svg', 'montserrat-OFL.txt', '_headers'];
/** Written for this site (this folder). */
const OWN = ['404.html', 'sw.js'];
/** The start page: the app's own start page without the app (web/landing, vite.landing.config.ts). */
const landing = join(here, '..', 'dist-landing');

for (const f of FROM_DIST) if (!existsSync(join(dist, f))) fail(`web/dist/${f} is missing. Run \`npm run build\` first.`);
if (!existsSync(join(landing, 'landing.html'))) fail('web/dist-landing is missing. Run `npm run build:landing -w web` first.');

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
for (const f of FROM_DIST) cpSync(join(dist, f), join(out, f), { recursive: true });
for (const f of OWN) cpSync(join(here, f), join(out, f));
cpSync(join(landing, 'landing.html'), join(out, 'index.html'));
cpSync(join(landing, 'landing-assets'), join(out, 'landing-assets'), { recursive: true });
// An app still open in a tab asks for /version.json now and then: another
// build than its own makes it offer "Update", and the update is this site.
writeFileSync(join(out, 'version.json'), JSON.stringify({ build: 'static-site' }));

// Nothing of the app may be in it.
for (const f of ['assets', '_routes.json', '_redirects', 'manifest.webmanifest', 'functions', '_worker.js'])
  if (existsSync(join(out, f))) fail(`${f} must not be in the static site.`);

const count = (dir) => readdirSync(dir, { withFileTypes: true }).reduce((n, e) => n + (e.isDirectory() ? count(join(dir, e.name)) : 1), 0);
console.log(`Static site: web/dist-pages (${count(out)} files).`);
