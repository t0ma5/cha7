// Deploys the static landing page (web/dist-pages, from `npm run build` and
// `npm run build:pages-site`) to the Pages project "cha7" -> https://cha7.pages.dev
//
// It deploys from a copy OUTSIDE the repository: from inside it, wrangler
// looks up the folders for a wrangler config and would use that instead (on
// 15.12.26 it deployed the whole app with its Functions that way). The page
// has no app and no Functions, so the output must not say "Uploading
// Functions bundle" or "Uploading _routes.json".
//
// Run: npm run deploy:pages-site

import { cpSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = join(root, 'web', 'dist-pages');
if (!existsSync(join(src, 'index.html'))) {
  console.error('web/dist-pages is missing: run npm run build, then npm run build:pages-site.');
  process.exit(1);
}
const dir = mkdtempSync(join(tmpdir(), 'cha7-pages-site-'));
cpSync(src, dir, { recursive: true });
const wrangler = join(root, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const r = spawnSync(process.execPath, [wrangler, 'pages', 'deploy', '.', '--project-name', 'cha7', '--branch', 'main'], {
  cwd: dir,
  stdio: 'inherit',
  env: { ...process.env, WRANGLER_HIDE_BANNER: 'true' },
});
rmSync(dir, { recursive: true, force: true });
process.exit(r.status ?? 1);
