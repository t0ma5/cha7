// Prepares this checkout to be deployed as YOUR OWN cha7 instance, from the
// command line. Run once, from the repository root (Node 22.19+).
//
// As ONE Worker (the same setup the "Deploy to Cloudflare" button makes):
//
//   node scripts/setup-instance.mjs --worker --name my-cha7
//
//   --name   the Worker's name: the app will be https://<name>.<your subdomain>.workers.dev
//   It puts the name in the root wrangler.jsonc, makes your one-time admin
//   secret and prints the two commands to run. The other keys are made by the
//   first deploy (scripts/deploy-worker.mjs) and kept on Cloudflare only.
//
// As a Pages project plus the Worker "cha7-inbox":
//
//   node scripts/setup-instance.mjs --name my-cha7
//   node scripts/setup-instance.mjs --name my-cha7 --domain https://chat.example.org
//
//   --name    the Pages project name: the app will be https://<name>.pages.dev
//             (lowercase letters, digits and dashes; it must be free on pages.dev)
//   --domain  optional: a custom domain you will add to the Pages project later
//   It:
//   1. makes the secrets: CERT_KEY and ADMIN_BOOTSTRAP (32 random bytes each),
//      and a Web Push (VAPID) key pair, P-256;
//   2. writes them to .instance-secrets.json (git-ignored), ready for
//      `npx wrangler deploy --secrets-file`;
//   3. puts your app's address in worker/wrangler.jsonc (ALLOWED_ORIGINS) and
//      your push public key (VAPID_PUBLIC), and your project name in
//      web/wrangler.jsonc.
//
// Nothing is sent anywhere. Running it again makes NEW secrets: only do that
// before the first deploy (a new CERT_KEY invalidates every membership).

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeVapidPair, randomSecret } from './instance-keys.mjs';
import { pagesWorkerConfig } from './instance-config.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const arg = (k) => {
  const i = args.indexOf(k);
  return i >= 0 ? args[i + 1] : undefined;
};
const name = arg('--name');
const domain = arg('--domain');
const oneWorker = args.includes('--worker');
const fail = (msg) => {
  console.error(msg);
  process.exit(1);
};
const edit = (file, pairs) => {
  const p = join(root, file);
  let s = readFileSync(p, 'utf8');
  for (const [re, to] of pairs) {
    if (!re.test(s)) fail(`${file}: could not find ${re} (was the file changed by hand?)`);
    s = s.replace(re, to);
  }
  writeFileSync(p, s);
};

if (!name || !/^[a-z0-9](?:[a-z0-9-]{0,56}[a-z0-9])?$/.test(name))
  fail(`Give a name: --name my-cha7 (lowercase letters, digits, dashes; not starting or ending with a dash).`);

if (oneWorker) {
  if (domain) fail('--domain is not needed with --worker: a custom domain added to the Worker later just works.');
  edit('wrangler.jsonc', [[/^(\s*)"name": "[^"]*"/m, `$1"name": "${name}"`]]);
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
  process.exit(0);
}

if (domain && !/^https:\/\/[a-z0-9.-]+$/.test(domain)) fail('--domain must look like https://chat.example.org (no path, no slash at the end).');
const out = join(root, '.instance-secrets.json');
if (existsSync(out) && !args.includes('--force'))
  fail('.instance-secrets.json exists already. New secrets after a deploy would lock everyone out: add --force only if nothing was deployed with the old ones.');

const vapid = await makeVapidPair();
const bootstrap = randomSecret();
const secrets = {
  CERT_KEY: randomSecret(),
  ADMIN_BOOTSTRAP: bootstrap,
  VAPID_PRIVATE_JWK: vapid.VAPID_PRIVATE_JWK,
};
writeFileSync(out, JSON.stringify(secrets, null, 2) + '\n', { mode: 0o600 });

const origins = [`https://${name}.pages.dev`, ...(domain ? [domain] : [])].join(',');
{
  // Your address and push key in; the live instance's own address and app files out.
  const p = join(root, 'worker/wrangler.jsonc');
  const made = pagesWorkerConfig(readFileSync(p, 'utf8'), origins, vapid.VAPID_PUBLIC);
  if (made.error) fail(made.error);
  writeFileSync(p, made.text);
}
edit('web/wrangler.jsonc', [
  [/"name": "[^"]*"/, `"name": "${name}"`],
  [/\/\/ Pages project "[^"]*" -> https:\/\/[^\s]*/, `// Pages project "${name}" -> https://${name}.pages.dev`],
]);

console.log(`Done.

  App address:       https://${name}.pages.dev${domain ? `  (and ${domain})` : ''}
  Secrets saved in:  .instance-secrets.json  (git-ignored; delete it after step 7 of the guide)
  Config changed:    worker/wrangler.jsonc (ALLOWED_ORIGINS, VAPID_PUBLIC), web/wrangler.jsonc (name)

Next (DOCS.md, "By hand: a Pages project plus the Worker"):
  cd worker; npx wrangler deploy --secrets-file ../.instance-secrets.json
  cd ../web; npx wrangler pages project create ${name} --production-branch main
  npm run build; npx wrangler pages deploy dist --project-name ${name} --branch main

Then become the admin, once, by opening:
  https://${name}.pages.dev/#admin=${bootstrap}
`);
