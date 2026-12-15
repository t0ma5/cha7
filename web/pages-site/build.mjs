// Builds the STATIC site for cha7.pages.dev, for after the move
// (docs/plans/live-move.md, phase B): the start page, the demo, the white
// paper and a 404 page. No app, no Pages Functions, no _routes.json.
//
//   npm run build              (the app, the demo and the white paper into web/dist)
//   npm run build:pages-site   (this: web/dist-pages, from web/dist and this folder)
//
// Deploy it from INSIDE the output folder, so wrangler finds neither
// web/wrangler.jsonc nor web/functions:
//   cd web/dist-pages; npx wrangler pages deploy . --project-name cha7 --branch main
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
const FROM_DIST = ['demo.html', 'demo-assets', 'whitepaper.html', 'whitepaper.css', 'whitepaper.pdf', 'diagrams', 'icon.svg', 'demo-still.webp', '_headers'];
/** Written for this site (this folder). */
const OWN = ['index.html', '404.html', 'sw.js'];

for (const f of FROM_DIST) if (!existsSync(join(dist, f))) fail(`web/dist/${f} is missing. Run \`npm run build\` first.`);

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
for (const f of FROM_DIST) cpSync(join(dist, f), join(out, f), { recursive: true });
for (const f of OWN) cpSync(join(here, f), join(out, f));
// An app still open in a tab asks for /version.json now and then: another
// build than its own makes it offer "Update", and the update is this site.
writeFileSync(join(out, 'version.json'), JSON.stringify({ build: 'static-site' }));

// Nothing of the app may be in it.
for (const f of ['assets', '_routes.json', '_redirects', 'manifest.webmanifest', 'functions', '_worker.js'])
  if (existsSync(join(out, f))) fail(`${f} must not be in the static site.`);

const count = (dir) => readdirSync(dir, { withFileTypes: true }).reduce((n, e) => n + (e.isDirectory() ? count(join(dir, e.name)) : 1), 0);
console.log(`Static site: web/dist-pages (${count(out)} files).`);
