# Deploy to Cloudflare button (plan, 14.12.26)

Not approved for building. Nothing was run.

## Goal
- A "Deploy to Cloudflare" button in the README.
- One click makes a new cha7 instance on the visitor's own Cloudflare account:
  - the Worker;
  - both Durable Objects;
  - the app;
  - a copy of the repo on their GitHub, with automatic builds.
- Then they open `https://<name>.<subdomain>.workers.dev`, type their admin password, and are
  the admin.

## What Cloudflare allows (checked in the docs, December 2026)
- The button deploys Workers only, not Pages. So a button instance is one Worker that serves the
  app as static assets and the API.
- Durable Objects are made by the button. SQLite-backed ones work on the Workers Free plan, which
  cha7 already uses.
- Secrets are asked for in the deploy form when listed in `.dev.vars.example`. A description for
  each can go in `package.json`.
- A repo subdirectory must build on its own (with its dependencies). cha7's `web/` and `worker/`
  both need `shared/`. So the button points at the repo root, not a subdirectory: one root
  `wrangler.jsonc` and one root build.
- Static asset requests are free and don't count toward the 100,000 a day. `run_worker_first`
  takes a path list, so the Worker runs only on `/api/*` and `/inbox/*`, like `_routes.json` today.
- Payment method:
  - the docs don't ask for one for Durable Objects on Free or for TURN (the TURN page says "no
    credit card required");
  - R2 is the one that needs a card, and cha7 doesn't use R2;
  - to be confirmed with a fresh test account (step 6).

## Design
1. **One Worker that also serves the app.**
   - `worker/src/index.ts` fetch handler:
     - `/api/*` goes through `prefilterApi`, then to RegistryDO;
     - `/inbox/*` goes through `prefilterInbox`, then to InboxDO;
     - this is the same code as the two Pages Functions today (shared/src), so nothing is copied;
     - anything else is a 404 (assets never reach it).
   - New root `wrangler.jsonc` for button instances:
     - `main` worker/src/index.ts;
     - `assets.directory` web/dist;
     - `run_worker_first: ["/api/*", "/inbox/*"]`;
     - `not_found_handling: "404-page"`;
     - `workers_dev: true`;
     - DO bindings and migration v1 as in worker/wrangler.jsonc.
   - `_headers` and `_redirects` from web/public apply to Workers assets too (check the CSP and
     the service worker headers in step 6).
2. **The live instance stays on Pages.** Push back on "we have to move from Pages Functions to
   Workers":
   - a button instance has to be a Worker, yes;
   - cha7.pages.dev should not move;
   - a member's keys, chats, passkeys and push subscription belong to the app's address. A new
     address means every member restores from a backup on every device, and passkey backups
     stop matching.
   - So both modes stay:
     - Pages + Functions + worker/wrangler.jsonc for the live instance;
     - one Worker + root wrangler.jsonc for button instances.
   - The app build is the same file set; the forwarding code is shared, so the two Functions
     files stay 15 lines each.
   - A later move of the live instance would be its own plan, with a data move.
3. **Two secrets to type instead of five values.**
   - `INSTANCE_SECRET`: 32 random bytes, base64url. The Worker derives from it with HKDF:
     - `CERT_KEY`;
     - the VAPID private key (P-256 scalar, public point with noble, already bundled).
     
     It is used only when `CERT_KEY` / `VAPID_PRIVATE_JWK` aren't set, so the live instance is
     unchanged. That is config, not protocol, so the no-backward-compat rule isn't touched.
   - `ADMIN_BOOTSTRAP`: a password the new admin chooses and types once in the app.
   - Making a random value in a browser form is the weak spot. The README links a key page on
     the site, `/newkey` (static, made in the browser, nothing sent): one click gives a fresh
     `INSTANCE_SECRET` to copy.
   - `VAPID_PUBLIC` var: derived the same way when empty (it already goes to the app in `hello`).
4. **No origin to set.** When `ALLOWED_ORIGINS` is empty, the Worker allows only its own request
   origin (the WebSocket check in inbox.ts, the push `sub` in push.ts). A custom domain added later
   just works.
5. **Usage card.** `CF_PAGES_SCRIPT` is Pages-only. In Worker mode the card counts the instance's
   own Worker script (its name comes from the environment). Optional secrets stay optional:
   - `CF_ANALYTICS_TOKEN` and `CF_ACCOUNT_ID` for the Usage card;
   - `TURN_KEY_ID` and `TURN_KEY_API_TOKEN` for the relay. Without them, P2P and calls try direct
     only. The docs explain how to add them later in the dashboard.
6. **Test with a fresh Cloudflare account** (the owner signs it up; no card):
   - press the button from a fork;
   - check: no card asked, DOs made, the first admin, an invite, a second account, push, a call,
     headers (CSP, service worker scope, no-cache on version.json), 404 for junk, `/api` junk
     refused before a DO wakes;
   - check the request count against 100,000 after an hour of normal use.
7. **Docs.**
   - README:
     - the button;
     - a "Run your own" section (button path, CLI path with setup-instance.mjs);
     - the free plan limits.
   - DOCS:
     - Worker mode;
     - the secrets and derivation;
     - updating (the button's repo copy doesn't follow upstream on its own: "Sync fork" on GitHub,
       then Workers Builds redeploys).
   - setup-instance.mjs gets `--worker` for the same layout from the command line.

## Downsides and limits
- **Two hosting modes to keep working.** Smoke tests run both (local `wrangler dev` of the root
  config, plus today's Pages dev).
- **Addresses:** `workers.dev` can be blocked in some countries just like `pages.dev`; a custom
  domain is the fix (a Worker route, free).
- **Updates:**
  - button instances update only when their owner syncs the fork;
  - instances never talk to each other, so a lagging one only hurts itself;
  - a new envelope version still needs all devices of that instance to update.
- **Abuse:** a public button makes it easy to run cha7 for anything. Each instance is its owner's
  responsibility, on their account.
- **Unknown until step 6:**
  - whether the button form handles a root config with a monorepo build smoothly;
  - the exact first-deploy time (Workers Builds, `npm ci` of the whole workspace).

## Effort (agent hours)
- Worker fetch handler, root config, root build script: 3-4.
- INSTANCE_SECRET derivation, origin default, `/newkey` page: 3-4.
- Usage card in Worker mode: 1-2.
- `.dev.vars.example`, package.json descriptions, button, README, DOCS, setup-instance `--worker`:
  2-3.
- Tests:
  - unit tests (derivation, origin default, fetch routing);
  - smoke on the root config;
  - the fresh-account run with the owner.

  3-4.
- Total: about 12-17 hours.

## Order
1. Worker mode works locally (`wrangler dev` at the root) with the smoke test.
2. Secrets derivation and origin default, with tests.
3. Fresh-account run from a fork, with the owner.
4. Button, docs, push.
