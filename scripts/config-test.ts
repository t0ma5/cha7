// Checks the two ways of hosting stay in step: the root wrangler.jsonc (cha7
// as one Worker, what the "Deploy to Cloudflare" button deploys) against
// worker/wrangler.jsonc (the Worker "cha7-inbox" of the live instance), and
// the files the button's form and build read. Run: node scripts/config-test.ts

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  (${detail})`}`);
  if (!ok) failures++;
};

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p: string) => readFileSync(join(root, p), 'utf8');

/** JSON with // and block comments (none inside strings are touched). */
function jsonc(text: string): any {
  let out = '';
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      out += c;
      if (c === '\\') out += text[++i];
      else if (c === '"') inString = false;
    } else if (c === '"') {
      inString = true;
      out += c;
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (c === '/' && text[i + 1] === '*') {
      i = text.indexOf('*/', i + 2) + 1;
    } else out += c;
  }
  return JSON.parse(out);
}

const one = jsonc(read('wrangler.jsonc'));
const inbox = jsonc(read('worker/wrangler.jsonc'));
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

// ---------- the same server in both ----------
check('same Durable Object bindings (names and classes)', same(one.durable_objects, inbox.durable_objects), JSON.stringify(one.durable_objects));
check('same migrations', same(one.migrations, inbox.migrations), JSON.stringify(one.migrations));
check('SQLite-backed classes (the Free plan has no others)', one.migrations.every((m: any) => !m.new_classes) && one.migrations[0].new_sqlite_classes.join() === 'InboxDO,RegistryDO');
check('same compatibility date', one.compatibility_date === inbox.compatibility_date, `${one.compatibility_date} / ${inbox.compatibility_date}`);
check('same code: the root config runs worker/src/index.ts', one.main === 'worker/src/index.ts' && inbox.main === 'src/index.ts');
check('logs off in both (they would keep member keys and send times)', one.observability?.enabled === false && inbox.observability?.enabled === false);
check('no preview URLs in either', one.preview_urls === false && inbox.preview_urls === false);
check('every secret the live Worker needs is required of the one Worker too', inbox.secrets.required.every((s: string) => one.secrets.required.includes(s)), one.secrets.required.join());
check('the one Worker also needs VAPID_PUBLIC as a secret (a plain var in worker/wrangler.jsonc)', one.secrets.required.includes('VAPID_PUBLIC') && typeof inbox.vars.VAPID_PUBLIC === 'string' && same([...one.secrets.required].sort(), ['ADMIN_BOOTSTRAP', 'CERT_KEY', 'VAPID_PRIVATE_JWK', 'VAPID_PUBLIC']));

// ---------- the app's files, in both ----------
check('both serve the app as static assets from web/dist', one.assets?.directory === 'web/dist' && inbox.assets?.directory === '../web/dist');
check('code runs only on /api/* and /inbox/*', same(one.assets.run_worker_first, ['/api/*', '/inbox/*']));
check('...the same in the live config, and nothing more in either assets block', same({ ...one.assets, directory: '' }, { ...inbox.assets, directory: '' }), JSON.stringify(inbox.assets));

// ---------- what only the live Worker has ----------
check('the live Worker keeps its name (a new name would orphan every account and message)', inbox.name === 'cha7-inbox' && one.name !== 'cha7-inbox');
check('the live address is a custom domain of the live Worker, and its only route', same(inbox.routes, [{ pattern: 'cha7.boxtaiwan.com', custom_domain: true }]) && inbox.route === undefined);
check('...and that address may connect', inbox.vars.ALLOWED_ORIGINS.split(',').includes('https://cha7.boxtaiwan.com'));
check('the button config claims no address and no route', one.routes === undefined && one.route === undefined);
// With a route in the config, local `wrangler dev` would show every request as coming to that host.
check('local dev of the live Worker keeps the real local address', JSON.parse(read('worker/package.json')).scripts.dev.includes('--infer-origin-from-routes=false'));
{
  // scripts/deploy-live.mjs: the check that the folder is what is on GitHub, then the build, then wrangler deploy in worker/.
  const live = read('scripts/deploy-live.mjs');
  check(
    'one command builds and deploys the live instance, after the check that it is what is on GitHub',
    JSON.parse(read('package.json')).scripts['deploy:live'] === 'node scripts/deploy-live.mjs' &&
      live.indexOf('liveGuard(') > 0 && live.indexOf('liveGuard(') < live.indexOf("['run', 'build']") && live.indexOf("['run', 'build']") < live.indexOf("'deploy', ...extra") && live.includes("cwd: join(root, 'worker')"),
  );
}
// After the move (15.12.26): pages.dev is a static page, so only the live address may connect,
// and the Usage card counts this Worker.
check('only the live address may connect', inbox.vars.ALLOWED_ORIGINS === 'https://cha7.boxtaiwan.com');
check('the Usage card counts this Worker (Worker mode, no Pages script)', inbox.vars.WORKER_NAME === 'cha7-inbox' && inbox.vars.CF_PAGES_SCRIPT === undefined);
// One hosting mode: no Pages Functions and no Pages project config left in the repo.
check('no Pages Functions, no _routes.json, no Pages project config', !existsSync(join(root, 'web/functions')) && !existsSync(join(root, 'web/public/_routes.json')) && !existsSync(join(root, 'web/wrangler.jsonc')));

// ---------- what only the one Worker of the button has ----------
check('unknown paths get the 404 page', one.assets.not_found_handling === '404-page' && existsSync(join(root, 'web/public/404.html')));
check('the button\'s Worker lives on workers.dev, the live one only on its own domain', one.workers_dev === true && inbox.workers_dev === false);
// The Deploy form shows every var as a field to fill in.
check('no vars in the root config (the Deploy form would ask for each)', one.vars === undefined, JSON.stringify(one.vars));
check('no DEV_MODE, ALLOWED_ORIGINS or CF_PAGES_SCRIPT anywhere in the root config', !/"(DEV_MODE|ALLOWED_ORIGINS|CF_PAGES_SCRIPT)"\s*:/.test(read('wrangler.jsonc')));
check('the live Worker never runs in dev mode', inbox.vars.DEV_MODE === '0');

// ---------- what the button's form and build read ----------
const pkg = JSON.parse(read('package.json'));
check('build and deploy commands for the button', pkg.scripts.build === 'npm run build -w web' && pkg.scripts.deploy === 'node scripts/deploy-worker.mjs');
check('wrangler is a root dependency, pinned to one version', /^\d+\.\d+\.\d+$/.test(pkg.devDependencies.wrangler ?? ''), pkg.devDependencies.wrangler);
{
  const lock = JSON.parse(read('package-lock.json'));
  check('...the version the lock file installs', lock.packages['node_modules/wrangler']?.version === pkg.devDependencies.wrangler, lock.packages['node_modules/wrangler']?.version);
}
const example = read('.dev.vars.example').split('\n').map((l) => l.trim()).filter(Boolean);
check('the form asks for ADMIN_BOOTSTRAP and nothing else (.dev.vars.example has that one line, no comments)', example.length === 1 && /^ADMIN_BOOTSTRAP=/.test(example[0]), example.join(' | '));
const text = pkg.cloudflare?.bindings?.ADMIN_BOOTSTRAP?.description ?? '';
check('the form explains ADMIN_BOOTSTRAP: the rule and where to paste it', text.includes('22') && text.includes('128') && text.includes('/#admin'));
// The form drops anything in angle brackets as HTML ("https://<your address>" became "https://").
check('...with no angle brackets in the text', !/[<>]/.test(text), text);
check('every description is for a secret the form asks for', Object.keys(pkg.cloudflare.bindings).every((k) => example.some((l) => l.startsWith(`${k}=`))));
check('local runs of the one Worker pass DEV_MODE and WORKER_NAME themselves', /--var DEV_MODE:1/.test(pkg.scripts['dev:one']) && /--var WORKER_NAME:[a-z0-9-]+/.test(pkg.scripts['dev:one']));

console.log(failures ? `\n${failures} check(s) failed.` : '\nAll checks passed.');
process.exit(failures ? 1 : 0);
