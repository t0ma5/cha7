// Prepares this checkout to be deployed as YOUR OWN cha7 instance.
// Run once, from the repository root (Node 22+):
//
//   node scripts/setup-instance.mjs --name my-cha7
//   node scripts/setup-instance.mjs --name my-cha7 --domain https://chat.example.org
//
// --name    the Pages project name: the app will be https://<name>.pages.dev
//           (lowercase letters, digits and dashes; it must be free on pages.dev)
// --domain  optional: a custom domain you will add to the Pages project later
//
// It:
//   1. makes the secrets: CERT_KEY and ADMIN_BOOTSTRAP (32 random bytes each),
//      and a Web Push (VAPID) key pair, P-256;
//   2. writes them to .instance-secrets.json (git-ignored), ready for
//      `npx wrangler secret bulk`;
//   3. puts your app's address in worker/wrangler.jsonc (ALLOWED_ORIGINS) and
//      your push public key (VAPID_PUBLIC), and your project name in
//      web/wrangler.jsonc.
// Nothing is sent anywhere. Running it again makes NEW secrets: only do that
// before the first deploy (a new CERT_KEY invalidates every membership).

import { webcrypto as crypto } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const arg = (k) => {
  const i = args.indexOf(k);
  return i >= 0 ? args[i + 1] : undefined;
};
const name = arg('--name');
const domain = arg('--domain');
const fail = (msg) => {
  console.error(msg);
  process.exit(1);
};

if (!name || !/^[a-z0-9](?:[a-z0-9-]{0,56}[a-z0-9])?$/.test(name))
  fail('Give a Pages project name: --name my-cha7 (lowercase letters, digits, dashes; not starting or ending with a dash).');
if (domain && !/^https:\/\/[a-z0-9.-]+$/.test(domain)) fail('--domain must look like https://chat.example.org (no path, no slash at the end).');
const out = join(root, '.instance-secrets.json');
if (existsSync(out) && !args.includes('--force'))
  fail('.instance-secrets.json exists already. New secrets after a deploy would lock everyone out: add --force only if nothing was deployed with the old ones.');

const b64url = (bytes) => Buffer.from(bytes).toString('base64url');
const random = () => b64url(crypto.getRandomValues(new Uint8Array(32)));

const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const jwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
const vapidPublic = b64url(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)));
const bootstrap = random();
const secrets = {
  CERT_KEY: random(),
  ADMIN_BOOTSTRAP: bootstrap,
  VAPID_PRIVATE_JWK: JSON.stringify({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, d: jwk.d }),
};
writeFileSync(out, JSON.stringify(secrets, null, 2) + '\n', { mode: 0o600 });

const origins = [`https://${name}.pages.dev`, ...(domain ? [domain] : [])].join(',');
const edit = (file, pairs) => {
  const p = join(root, file);
  let s = readFileSync(p, 'utf8');
  for (const [re, to] of pairs) {
    if (!re.test(s)) fail(`${file}: could not find ${re} (was the file changed by hand?)`);
    s = s.replace(re, to);
  }
  writeFileSync(p, s);
};
edit('worker/wrangler.jsonc', [
  [/"ALLOWED_ORIGINS": "[^"]*"/, `"ALLOWED_ORIGINS": "${origins}"`],
  [/"VAPID_PUBLIC": "[^"]*"/, `"VAPID_PUBLIC": "${vapidPublic}"`],
]);
edit('web/wrangler.jsonc', [
  [/"name": "[^"]*"/, `"name": "${name}"`],
  [/\/\/ Pages project "[^"]*" -> https:\/\/[^\s]*/, `// Pages project "${name}" -> https://${name}.pages.dev`],
]);

console.log(`Done.

  App address:       https://${name}.pages.dev${domain ? `  (and ${domain})` : ''}
  Secrets saved in:  .instance-secrets.json  (git-ignored; delete it after step 7 of the guide)
  Config changed:    worker/wrangler.jsonc (ALLOWED_ORIGINS, VAPID_PUBLIC), web/wrangler.jsonc (name)

Next (README, "Run your own cha7"):
  cd worker; npx wrangler deploy
  npx wrangler secret bulk ../.instance-secrets.json
  cd ../web; npx wrangler pages project create ${name} --production-branch main
  npm run build; npx wrangler pages deploy dist --project-name ${name} --branch main

Then become the admin, once, by opening:
  https://${name}.pages.dev/#admin=${bootstrap}
`);
