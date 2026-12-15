// Prepares this checkout to be deployed as YOUR OWN cha7 instance, from the
// command line. Run once, from the repository root (Node 22.19+).
//
// cha7 runs as ONE Worker (the same setup the "Deploy to Cloudflare" button
// makes, and the live instance since 15.12.26):
//
//   node scripts/setup-instance.mjs --name my-cha7
//
//   --name   the Worker's name: the app will be https://<name>.<your subdomain>.workers.dev
//            (lowercase letters, digits and dashes)
//   It puts the name in the root wrangler.jsonc, makes your one-time admin
//   secret and prints the commands to run. The other keys are made by the
//   first deploy (scripts/deploy-worker.mjs) and kept on Cloudflare only.
//
// Nothing is sent anywhere. (`--worker` is still accepted; it is the only way now.)

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomSecret } from './instance-keys.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const arg = (k) => {
  const i = args.indexOf(k);
  return i >= 0 ? args[i + 1] : undefined;
};
const name = arg('--name');
const fail = (msg) => {
  console.error(msg);
  process.exit(1);
};

if (!name || !/^[a-z0-9](?:[a-z0-9-]{0,56}[a-z0-9])?$/.test(name))
  fail(`Give a name: --name my-cha7 (lowercase letters, digits, dashes; not starting or ending with a dash).`);
if (args.includes('--domain')) fail('--domain is not needed: a custom domain added to the Worker later just works.');

{
  const p = join(root, 'wrangler.jsonc');
  const s = readFileSync(p, 'utf8');
  const re = /^(\s*)"name": "[^"]*"/m;
  if (!re.test(s)) fail('wrangler.jsonc: could not find "name" (was the file changed by hand?)');
  writeFileSync(p, s.replace(re, `$1"name": "${name}"`));
}

const bootstrap = randomSecret();
console.log(`Done.

  Worker name:     ${name}   (written to wrangler.jsonc)
  Admin secret:    ${bootstrap}
                   Shown only here. It works once; you need it in the last step.

Next, from this folder (after \`npm install\` and \`npx wrangler login\`):

  PowerShell:
    $env:ADMIN_BOOTSTRAP = '${bootstrap}'
    npm run build
    npm run deploy

  bash:
    export ADMIN_BOOTSTRAP='${bootstrap}'
    npm run build
    npm run deploy

The first deploy makes the other keys (membership key, Web Push pair) and
keeps them on Cloudflare. Later deploys are just: npm run build, npm run deploy
(the variable is not needed again).

Then become the admin, once: open the address the deploy printed, with this at the end:
  /#admin=${bootstrap}
`);
