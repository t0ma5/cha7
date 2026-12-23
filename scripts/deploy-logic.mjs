// The decisions of scripts/deploy-worker.mjs, apart from the commands it
// runs, so they can be tested without Cloudflare (scripts/deploy-test.ts).

import { BOOTSTRAP_RE } from './instance-keys.mjs';

/** The secrets a cha7 Worker needs. The first three are made by the deploy; the last one is the owner's. */
export const MADE_SECRETS = ['CERT_KEY', 'VAPID_PRIVATE_JWK', 'VAPID_PUBLIC'];
export const ADMIN_SECRET = 'ADMIN_BOOTSTRAP';

/** A Worker's name as Cloudflare takes it. */
const NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * `--name` on the command line, in both ways of writing it: `--name other`
 * and `--name=other`. Returns { name: the last one given ('' if none),
 * rest: the other arguments, given: was there one at all }.
 */
export function nameArg(args = []) {
  let name = '';
  let given = false;
  const rest = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--name') {
      given = true;
      name = args[++i] ?? '';
    } else if (a.startsWith('--name=')) {
      given = true;
      name = a.slice('--name='.length);
    } else rest.push(a);
  }
  return { name, rest, given };
}

/**
 * The name of the Worker this deploy goes to.
 * - `--name` on the command line wins (`--name other` or `--name=other`);
 *   one without a value stops the deploy, it never falls back to another name;
 * - in Cloudflare's own builds (Workers Builds) the Worker may have been
 *   renamed in the form: CLOUDFLARE_CI_OVERRIDE_WORKER_NAME is its name
 *   then, whatever the config file says;
 * - else "name" in the config file.
 * Returns { name } or { stop }.
 */
export function workerName(configText, env = {}, args = []) {
  const arg = nameArg(args);
  if (arg.given && !arg.name) return { stop: '--name needs a value: `--name my-worker` or `--name=my-worker`.' };
  const fromArg = arg.name;
  const fromCi = (env.CLOUDFLARE_CI_OVERRIDE_WORKER_NAME ?? '').trim();
  const fromConfig = /^\s*"name"\s*:\s*"([^"]*)"/m.exec(configText)?.[1] ?? '';
  const name = fromArg || fromCi || fromConfig;
  if (!name) return { stop: 'No Worker name: wrangler.jsonc has no "name".' };
  if (!NAME_RE.test(name)) return { stop: 'The Worker name must be lowercase letters, digits and dashes (at most 63).' };
  return { name, from: fromArg ? '--name' : fromCi ? 'the build (CLOUDFLARE_CI_OVERRIDE_WORKER_NAME)' : 'wrangler.jsonc' };
}

/**
 * Reads what `wrangler secret list --format json` gave.
 * - { names }: the Worker's secret names;
 * - { none: true, said }: there is no such Worker yet (a first deploy from
 *   the command line; the Deploy button makes the Worker before the build);
 * - { stop }: anything else. The deploy must not go on then: it can't know
 *   which keys exist, and a new CERT_KEY would lock every member out.
 * `isNew`: the owner says this is the first deploy (CHA7_NEW_WORKER=1), for
 * when wrangler's words for "no such Worker" are not known here.
 */
export function readSecretList(result, isNew = false) {
  const out = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  const said = out.split('\n').map((l) => l.trim()).filter(Boolean);
  if (result.status === 0) {
    let list;
    try {
      // The list alone, or the list among other lines wrangler may print (a banner, a notice).
      const text = String(result.stdout ?? '');
      const from = text.indexOf('[');
      const to = text.lastIndexOf(']');
      list = JSON.parse(from >= 0 && to > from ? text.slice(from, to + 1) : text);
    } catch {
      return { stop: 'Could not read the list of secrets (not JSON).' };
    }
    if (!Array.isArray(list) || !list.every((s) => s && typeof s.name === 'string')) return { stop: 'Could not read the list of secrets (not a list of names).' };
    return { names: list.map((s) => s.name) };
  }
  // Cloudflare's code for "no such script" is 10007; wrangler's words have changed over time.
  if (isNew || /\b10007\b/.test(out) || /worker\b.*\b(not found|does not exist)/i.test(out) || /script\b.*\bnot found/i.test(out) || /script_not_found/.test(out)) return { none: true, said };
  return { stop: '`wrangler secret list` failed, and not with "no such Worker".', said };
}

/**
 * What to do about the secrets.
 * `onWorker`: the names the Worker has. `envBootstrap`: ADMIN_BOOTSTRAP from
 * the deploy's own environment ('' if not there).
 * Returns { stop } or { make: names to make now, kept: names left alone,
 * admin: 'kept' | 'env' }.
 */
export function planSecrets(onWorker, envBootstrap = '') {
  const has = (n) => onWorker.includes(n);
  if (has('VAPID_PRIVATE_JWK') !== has('VAPID_PUBLIC'))
    return { stop: 'Only one half of the Web Push key pair is on the Worker (VAPID_PRIVATE_JWK, VAPID_PUBLIC). Not touching it: fix it by hand.' };
  const make = MADE_SECRETS.filter((n) => !has(n));
  const kept = [...MADE_SECRETS, ADMIN_SECRET].filter(has);
  // A Worker with members has its CERT_KEY. One without it but with other keys was set up half: stop rather than guess.
  if (!has('CERT_KEY') && has('VAPID_PUBLIC')) return { stop: 'The Worker has a Web Push key pair but no CERT_KEY. Not making one by guess: set the secrets by hand.' };
  if (has(ADMIN_SECRET)) return { make, kept, admin: 'kept' };
  const fromEnv = envBootstrap.trim();
  if (!fromEnv)
    return {
      stop:
        'ADMIN_BOOTSTRAP is not set: not on the Worker and not in this deploy\'s environment. It is your one-time admin secret: 22 to 128 characters, letters, digits and symbols, no spaces. Set it (the Deploy form asks for it; from the command line, set the environment variable ADMIN_BOOTSTRAP) and deploy again.',
    };
  if (!BOOTSTRAP_RE.test(fromEnv)) return { stop: 'ADMIN_BOOTSTRAP must be 22 to 128 characters: letters, digits and symbols, no spaces. Change it and deploy again.' };
  return { make: [...make, ADMIN_SECRET], kept, admin: 'env' };
}

/** The option that lets `npm run deploy:live` go on with code that is not on GitHub. */
export const LIVE_OVERRIDE = '--allow-unpushed';

/**
 * May `npm run deploy:live` deploy what is in this folder? The live site
 * runs exactly what is on GitHub's main, so the deploy stops when it would
 * not: a tracked file with a change that is not committed, or a HEAD that
 * is not part of origin/main (as this clone last saw it).
 * - `status`: the output of `git status --porcelain` (null: git gave none);
 * - `pushed`: is HEAD the tip of origin/main, or an ancestor of it;
 * - `atTip`: is HEAD the tip of origin/main;
 * - `allow`: the override option was given.
 * Untracked files only warn (they are in no commit, yet the build may read
 * them). Returns { stop, warn } (stop '': go on).
 */
export function liveGuard({ status, pushed, atTip = pushed, allow = false }) {
  const warn = [];
  const how = `To deploy it anyway: npm run deploy:live -- ${LIVE_OVERRIDE}`;
  if (status === null) {
    if (allow) return { stop: '', warn: [`git could not be asked what is committed and pushed. Going on (${LIVE_OVERRIDE}).`] };
    return { stop: `git could not be asked what is committed and pushed (not a git folder, or git is missing). ${how}`, warn };
  }
  const lines = status.split('\n').filter((l) => l.trim());
  const untracked = lines.filter((l) => l.startsWith('??'));
  const changed = lines.filter((l) => !l.startsWith('??') && !l.startsWith('!!'));
  if (untracked.length) warn.push(`${untracked.length} untracked ${untracked.length === 1 ? 'file is' : 'files are'} in the folder (in no commit): ${untracked.slice(0, 5).map((l) => l.slice(3)).join(', ')}${untracked.length > 5 ? ', …' : ''}`);
  const why = [];
  if (changed.length) why.push(`${changed.length} tracked ${changed.length === 1 ? 'file has' : 'files have'} changes that are not committed (${changed.slice(0, 5).map((l) => l.slice(3)).join(', ')}${changed.length > 5 ? ', …' : ''})`);
  if (!pushed) why.push('HEAD is not on origin/main (commit and push first)');
  if (why.length) {
    if (allow) return { stop: '', warn: [...warn, `${why.join('; ')}. Going on (${LIVE_OVERRIDE}): the live site will run code that is not on GitHub.`] };
    return { stop: `${why.join('; ')}. The live site must run what is on GitHub. ${how}`, warn };
  }
  if (!atTip) warn.push('origin/main is ahead of HEAD: this deploys an older commit than the newest one on GitHub.');
  return { stop: '', warn };
}
