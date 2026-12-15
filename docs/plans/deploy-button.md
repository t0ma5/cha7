# Deploy to Cloudflare button (plan, 14.12.26; secrets redone 15.12.26 after Ember; corrected 15.12.26 after a review and a local spike)

Not approved for building. Nothing was deployed. A local spike ran (see Spike results).

## Goal
- A "Deploy to Cloudflare" button in the README.
- One click makes a new cha7 instance on the visitor's own Cloudflare account:
  - the Worker;
  - both Durable Objects;
  - the app;
  - a copy of the repo on their GitHub, with automatic builds.
- Then they open `https://<name>.<subdomain>.workers.dev/#admin=<their secret>` and are the admin.

## What Cloudflare allows (checked in the docs, December 2026)
- The button deploys Workers only, not Pages. So a button instance is one Worker that serves the
  app as static assets and the API.
- Durable Objects are made by the button. SQLite-backed ones work on the Workers Free plan, which
  cha7 already uses.
- Secrets are asked for in the deploy form when listed in `.dev.vars.example`. A description for
  each can go in `package.json`. The docs do not say:
  - whether commented lines are skipped;
  - whether a form value is set on the Worker or handed to the deploy command as an environment
    variable.

  Both are in the owner's button run (see Spike results).
- "Cloudflare does not fully support monorepos": a subdirectory must build on its own, with its
  dependencies. cha7's `web/` and `worker/` both need `shared/`. So the button points at the repo
  root, not a subdirectory: one root `wrangler.jsonc` and one root build.
- The form fills its build and deploy commands from the root `package.json` scripts `build` and
  `deploy`. Without a `deploy` script it uses `npx wrangler deploy`; without `build`, nothing.
- Static asset requests are free and don't count toward the 100,000 a day. `run_worker_first`
  takes a path list, so the Worker runs only on `/api/*` and `/inbox/*`, like `_routes.json` today.
- A path that matches no file runs the Worker, unless the assets answer it themselves. With
  `not_found_handling: "404-page"` they do, but only when a `404.html` exists (spike, a).
- `_headers` and `_redirects` work for asset responses. They are not applied to what the Worker
  answers (the same as Pages Functions today).
- Payment method:
  - the docs don't ask for one for Durable Objects on Free or for TURN (the TURN page says "no
    credit card required");
  - R2 is the one that needs a card, and cha7 doesn't use R2;
  - to be confirmed in the button run.

## Design
1. **One Worker that also serves the app.**
   - `worker/src/index.ts` fetch handler:
     - `/api/*` goes through `prefilterApi`, then to RegistryDO;
     - `/inbox/*` goes through `prefilterInbox`, then to InboxDO;
     - the path is split the way Pages gives `params.path`: the part after `/api/` or `/inbox/`,
       cut at `/`, each piece decoded, empty pieces refused. One shared function, so the two
       Functions files and the Worker use the same code (`parseApiPath`, `parseInboxPath` take
       the pieces);
     - anything else is a 404 (assets never reach it);
     - the "check, then pass to the Durable Object" step is one shared function in `shared/`,
       called by both Pages Functions and the Worker. Federation later adds its forwarding there
       once, not twice (see Federation).
   - New root `wrangler.jsonc` for button instances:
     - `main` worker/src/index.ts;
     - `assets.directory` web/dist;
     - `run_worker_first: ["/api/*", "/inbox/*"]`;
     - `not_found_handling: "404-page"`;
     - `workers_dev: true`, `preview_urls: false`, observability off (as in worker/wrangler.jsonc);
     - DO bindings and migration v1 as in worker/wrangler.jsonc;
     - `vars`: `DEV_MODE: "0"` only. No `ALLOWED_ORIGINS`, no `CF_PAGES_SCRIPT`, and no
       `VAPID_PUBLIC` (the deploy makes it as a secret; a var of the same name would clash);
     - `secrets.required`: `CERT_KEY`, `ADMIN_BOOTSTRAP`, `VAPID_PRIVATE_JWK`, `VAPID_PUBLIC`.
   - **`web/public/404.html`** (new, small, no script, fits the CSP). Without it every junk path
     (`/wp-login.php`, `/.env`) runs the Worker and counts toward the 100,000. With it, none do
     (spike, a). The live Pages instance gets it too: junk then answers 404 instead of the app.
   - **`web/public/.assetsignore`** with `_routes.json`: otherwise Worker mode serves that file to
     anyone (spike, c). Pages still reads `_routes.json` from dist; check the Pages deploy output
     still says "Uploading _routes.json".
   - `_headers` and `_redirects` from web/public work unchanged (spike, b).
   - Root `package.json`:
     - `"build": "npm run build -w web"`;
     - `"deploy": "node scripts/deploy-worker.mjs"`;
     - `wrangler` in the root devDependencies (today it is only in worker/ and web/), the same
       pinned version.
2. **The live instance moves to the same Worker setup: one hosting mode** (owner, 15.12.26;
   replaces "the live instance stays on Pages").
   - **Prepared 15.12.26, not switched.** The runbook is [live-move.md](live-move.md): the
     switch minute by minute, the way back, the message to members, phase B.
     - Decided in the build: the live config stays `worker/wrangler.jsonc` (name `cha7-inbox`,
       its vars, now with `assets` and the route `cha7.boxtaiwan.com`). The root config stays
       the button's. `test:config` keeps the two in step.
     - The first `wrangler deploy` in `worker/` with this config is the switch. wrangler can take
       the address over from the Pages project in that one step (it asks); if Cloudflare
       refuses, the runbook has the longer way.
     - Phase B is built but not used: the static site (`web/pages-site`, `web/dist-pages`) and
       its test. Its service worker only removes the old app's one.
     - Found: the start page refuses a pasted device link that names another host, so moving a
       pages.dev device needs "paste from the `#` on". A small app change would make it plain
       "paste the link" (not built; in the runbook as the owner's choice).
   - Why: one setup to test and deploy; the two Pages Functions and `_routes.json` go; federation
     forwards in one place; the live site runs the same code as every button copy.
   - Same cost: the Worker runs only on `/api/*` and `/inbox/*` (as Pages Functions do today);
     the app files are free in both.
   - **The unified Worker is the existing `cha7-inbox`**, with the app files and the fetch handler
     added. Its Durable Objects stay, so no account, inbox or message row moves.
   - **`cha7.boxtaiwan.com` keeps everything:** the custom domain moves from the Pages project to
     the `cha7-inbox` Worker, same address. Keys, chats, passkeys (`rp.id` = host name) and push
     subscriptions are per address in the browser, so they stay.
   - **`cha7.pages.dev` can't point at a Worker.** Devices on it move during a move period: link the
     phone or computer as a new device on `cha7.boxtaiwan.com` (device linking), then stop using
     pages.dev. Members are told in cha7 itself (an admin message), not by the pages.dev site.
   - **After the move period, `cha7.pages.dev` becomes a plain static site:** no app, no Functions,
     no `_routes.json`. It keeps `/demo`, the features page and a link to GitHub, plus `404.html`.
     It does not say where cha7 moved. `ALLOWED_ORIGINS` drops `https://cha7.pages.dev`.
   - Live deploy becomes one `wrangler deploy` (worker/ or root config, decided in the build): app
     and server go out together. A bad deploy breaks both, so roll back with Workers versions
     (`wrangler rollback`), and keep the version.json check after each deploy.
   - Two modes run only during the move period; the smoke test and federation plan for one.
   - Effort: about 4-6 hours (custom domain switch, live config, the static pages.dev site, the
     admin message, docs), after the button works.
3. **One secret in the form; the deploy makes the rest** (the Ember way, see Prior art).
   - **Settled by the first button run (15.12.26, see Button run 1):**
     - the form puts `ADMIN_BOOTSTRAP` on the Worker as a secret **before** the build. The
       deploy's environment does not get it. So the script finds it on the Worker and keeps it;
     - the Worker exists before the first build, so "no Worker yet" never happens from the
       button. It is only for a first deploy from the command line, where the admin secret comes
       from the environment (kept as the second way);
     - neither on the Worker nor in the environment: the script stops;
     - the form shows every `vars` entry as a field (`DEV_MODE` was shown). So the root config
       has no `vars` at all: the script passes `WORKER_NAME`, `npm run dev:one` passes `DEV_MODE`
       for local runs;
     - the form drops anything in angle brackets from the description. The text has none now;
     - a commented line in `.dev.vars.example` and the `secrets.required` names add no fields;
     - a project renamed in the form: the build sets `CLOUDFLARE_CI_OVERRIDE_WORKER_NAME`. The
       script uses it as the Worker's name (for the secret list, the deploy and `WORKER_NAME`).
   - As built: `scripts/deploy-worker.mjs`, its decisions in `scripts/deploy-logic.mjs`, the keys
     in `scripts/instance-keys.mjs` (shared with `setup-instance.mjs`). It also passes
     `--keep-vars` (variables set in the dashboard stay), stops if `web/dist` has no `index.html`
     or `404.html`, and has `CHA7_NEW_WORKER=1` for a first command-line deploy whose
     "no such Worker" words it does not know.
   - The design as planned before the run:
   - The button's deploy command is the root `npm run deploy` = `node scripts/deploy-worker.mjs`:
     1. `wrangler secret list` (it prints JSON by default) for the Worker's secret names. No
        Worker yet = none. Any other failure stops the deploy, so existing secrets are never
        replaced by guesses.
     2. Makes only the missing ones, with the code that `scripts/setup-instance.mjs` already has
        (moved into one shared module, not written again):
        - `CERT_KEY`: 32 random bytes, base64url (the Worker refuses under 32 bytes);
        - `VAPID_PRIVATE_JWK`: a P-256 private key as a JSON string with `kty`, `crv`, `x`, `y`,
          `d`;
        - `VAPID_PUBLIC`: the same pair's public key, the raw 65-byte point, base64url. The two
          are always made together; one without the other stops the deploy.
     3. `ADMIN_BOOTSTRAP`, both ways the form may hand it over (the docs don't say which):
        - already a secret on the Worker: left alone;
        - else in the deploy's environment (`process.env.ADMIN_BOOTSTRAP`): checked against
          `BOOTSTRAP_RE` and put in the secrets file;
        - neither, or a value that doesn't fit: the deploy stops with a plain message saying
          what to type. It never makes one itself: the build log is the only place it could
          show it, and the log masks nothing.
     4. Reads the Worker's name from the root config and passes it on:
        `--var WORKER_NAME:<name>` (for the Usage card, point 5).
     5. Writes the secrets to a temp JSON file (mode 600) and runs
        `wrangler deploy --secrets-file <file>`, so code and secrets go up in one step; deletes
        the file afterwards, also when the deploy fails.
     6. Later deploys find them and keep them: no member's certificate or push subscription
        breaks on an update.
   - Never prints a secret.
   - `--secrets-file` is in our wrangler (4.163.0), and `setup-instance.mjs` and the README use
     it already. Nothing to check.
   - **The admin secret is a link, not a typed password.**
     - The app has no field for it: the first admin opens `/#admin=<secret>` (or pastes that
       link on the start screen). The secret must be 22 to 128 characters of letters, digits,
       `-` and `_` (`BOOTSTRAP_RE`); anything else is refused as "Invite is invalid".
     - It works once. After the first admin exists, changing it does nothing.
     - Recommended: keep the link. The form text (root package.json,
       `"cloudflare": { "bindings": { "ADMIN_BOOTSTRAP": { "description": ... } } }`) says
       "22 or more letters and digits, no spaces; you open
       `https://<your address>/#admin=<this>` once", and the README says the same with an
       example. About 0.5 h.
     - Not recommended: a "type your admin secret" field in the app. 1-2 h more, a new start
       screen state to test, and it saves one paste.
     - Before first use, a wrong or lost one is changed in the Worker's Settings > Variables and
       Secrets.
   - Root `.dev.vars.example` has `ADMIN_BOOTSTRAP` and nothing else, not even commented lines
     (until the button run shows commented lines are skipped). Never `DEV_MODE`: `DEV_MODE=1`
     from a form would let the admin secret be used again and again.
   - Local dev at the root needs its own `.dev.vars` (git-ignored). The smoke script writes it
     from `worker/.dev.vars.example`, which stays as it is.
   - The live instance is untouched: it keeps deploying with its own secrets as today.
   - Dropped from the 14.12 design: `INSTANCE_SECRET`, the HKDF derivation in the Worker, and the
     `/newkey` page.
4. **No origin to set.**
   - The WebSocket check (inbox.ts `handleWs`): when `ALLOWED_ORIGINS` is not set or empty, the
     only allowed Origin is the request's own (`new URL(req.url).origin`). A custom domain added
     later just works. Written with care:
     - today the code does `ALLOWED_ORIGINS.split(',')`: a missing variable throws, and an empty
       one gives `['']`, which lets in a request with no Origin header at all;
     - so: split, trim, drop empty entries; an empty Origin is always refused;
     - a test for each case (unset, empty, set; no Origin, own, foreign).
   - The command line sends the app's address as Origin already, so it passes.
   - The push `sub` (push.ts): it has no request to read, the push goes out when the device is
     away. Two ways:
     - **chosen: keep the origin with the push subscription.** The socket already knows its
       checked Origin (the attachment's `o`). The `push` row gets an `origin` column, filled in
       the same INSERT that stores the subscription: no extra row written. `sub` = that origin,
       else the first of `ALLOWED_ORIGINS` (the live instance's rows from before the change).
       The hard-coded `https://cha7.pages.dev` goes: no other instance may name the live one as
       its contact;
     - not chosen: a variable from the deploy script. The script does not know the workers.dev
       address before the first deploy, and a custom domain added later would not be followed.
5. **Usage card in Worker mode.**
   - A Worker cannot read its own name, and the button lets the owner rename it. So the deploy
     script passes `WORKER_NAME` (point 3).
   - `shared/src/usage.ts`: `WORKER_SCRIPT = 'cha7-inbox'` is fixed today, and cha7's own count
     comes from the Pages numbers. New: with `WORKER_NAME` set, the own count is that script's
     requests from the Workers numbers, and the Pages lines are left out.
   - `Usage.svelte`: the texts say "Pages Functions" and `CF_PAGES_SCRIPT`. In Worker mode they
     say "this Worker", and the "busiest Pages projects" list becomes the busiest Workers.
   - `CF_PAGES_SCRIPT` stays for the live instance.
   - Optional secrets stay optional:
     - `CF_ANALYTICS_TOKEN` and `CF_ACCOUNT_ID` for the Usage card;
     - `TURN_KEY_ID` and `TURN_KEY_API_TOKEN` for the relay. Without them, P2P and calls try
       direct only. The docs explain how to add them later in the dashboard.
6. **The owner's button run** on a fresh Cloudflare account (no card) and a throwaway fork: the
   checklist under Spike results. It comes before the real build (see Order).
7. **Docs.**
   - README:
     - the button;
     - a "Run your own" section (button path, CLI path with setup-instance.mjs);
     - the admin link and what to type in the form;
     - the free plan limits.
   - DOCS:
     - Worker mode;
     - the secrets the first deploy makes, and that they are kept;
     - trimming the build token (see Prior art: Ember);
     - updating (the button's repo copy doesn't follow upstream on its own: "Sync fork" on GitHub,
       then Workers Builds redeploys);
     - the after-deploy checklist for button owners;
     - pick the address before inviting anyone (a custom domain first, if wanted);
     - never delete or replace `CERT_KEY`: members' certificates, and later the server's
       fingerprint for friend servers, depend on it.
   - setup-instance.mjs gets `--worker` for the same layout from the command line.

## Downsides and limits
- **Two hosting modes only until the live site moves** (point 2). The smoke test is tied to Pages
  dev today (`BASE`, port 8788). It gets a second way to start: `wrangler dev` of the root config
  on its own port, same tests. After the move, the Pages way goes.
- **No fewer requests than Pages.** Every `/api` and `/inbox` call still costs one Worker request
  and one Durable Object request.
- **Addresses:** `workers.dev` can be blocked in some countries just like `pages.dev`; a custom
  domain is the fix (a Worker route, free).
- **Updates:**
  - button instances update only when their owner syncs the fork;
  - instances never talk to each other, so a lagging one only hurts itself;
  - a new envelope version still needs all devices of that instance to update.
- **Abuse:** a public button makes it easy to run cha7 for anything. Each instance is its owner's
  responsibility, on their account.
- **"No Worker yet" is read from wrangler's error text** (Ember matches `Worker "..." not found`).
  The text can change with a wrangler update. So wrangler stays pinned, and the button run notes
  the exact text. A text that doesn't match stops the deploy; it never makes new keys.
- **Unknown until the button run:**
  - whether the form handles a root config with a workspace build;
  - whether commented `.dev.vars.example` lines and `secrets.required` add form fields;
  - how the form value arrives (the script handles both);
  - whether junk paths stay off the Worker on Cloudflare itself, as they do locally;
  - the exact first-deploy time (Workers Builds, `npm ci` of the whole workspace).

## Spike results (15.12.26)
Local only: `wrangler dev` 4.163.0, a tiny Worker that counts its own runs, a copy of `web/dist`
as assets, `run_worker_first: ["/api/*", "/inbox/*"]`, `not_found_handling: "404-page"`. Nothing
touched Cloudflare or GitHub. All of it to be seen again on Cloudflare in the button run.

- **a. Junk paths and the Worker.**
  - Without `404.html`: every junk path ran the Worker. `/wp-login.php`, `/x/y.js`, `/.env`,
    `/assets/nope.js`, `/some/page`, GET and POST: 11 of 11.
  - With `404.html`: none did. GET answers 404 with that page, POST answers 405, the Worker's
    count stayed 0. Only `/api/...` and `/inbox/...` ran it.
  - `/api` and `/inbox` without a slash after them are not Worker paths: 404 from the assets.
  - So `404.html` is required, not a nicety.
- **b. `_headers` and `_redirects`.**
  - All 7 header rules read and applied: the CSP and the rest on `/`, `no-store` on
    `/version.json`, `no-cache` on `/sw.js`, the year-long cache on `/assets/*`, and the
    `/demo` rule (its own CSP, `X-Frame-Options: SAMEORIGIN`; the `!` lines work).
  - The 404 page gets the `/*` headers too.
  - Worker answers get none of them (as on Pages).
  - `/share / 303` works for GET and for POST.
- **c. `_routes.json`.** Served to anyone (200) without `.assetsignore`; 404 with it.
  `_headers` and `_redirects` are never served.
- **d. `wrangler secret list` for a Worker that doesn't exist.** Not run: it needs the account.
  After run 1: the button never meets this (the Worker exists before the build). It is only a
  first deploy from the command line, still not seen; the script knows Cloudflare's code 10007
  and the usual words, and has `CHA7_NEW_WORKER=1` for the rest.

### Button run 1 (15.12.26, a friend's Cloudflare account, the test branch)
From the branch `deploy-button-spike`, pushed as `t0ma5/cha7-button-test`. The whole run took
about 45 seconds.

- **The form.**
  - A "Git account" picker and "Create private Git repository" (ticked by default).
  - Project name (typed: `cha7`).
  - One secret field, `ADMIN_BOOTSTRAP`, with our description. Bold and code show. But
    `https://<your address>/#admin=<this secret>` showed as just `https://`: the parts in angle
    brackets were dropped as HTML.
  - Not shown: the commented `TEST_COMMENTED` line, and the `secrets.required` names (`CERT_KEY`,
    the VAPID pair).
  - Shown as a plain field to edit: `DEV_MODE` (value 0), because it was in the root `vars`.
  - Build command `npm run build`, deploy command `npm run deploy`, preview command
    `npx wrangler preview`. "Enable Preview builds" is ON by default. "Protect with Cloudflare
    Access" off. "Advanced settings" closed.
  - No card asked (the account was not brand new, so not fully confirmed).
- **The build.**
  - The copy is a NEW private repo seeded from ours ("Cloning seed repository... Pushing to
    destination"), not a fork. So "Sync fork" does not exist for it.
  - No "No package.json was found" failure.
  - node 24.22.1, npm 10.9.2; `npm clean-install`, 99 packages, 8 s; "3 high severity
    vulnerabilities" from npm audit (see Audit).
  - The script's lines: Worker name `cha7`; in the deploy environment none of `ADMIN_BOOTSTRAP`,
    `TEST_COMMENTED`, `CERT_KEY`, the VAPID names; secrets on the Worker: `ADMIN_BOOTSTRAP`.
    So the form sets the secret on the Worker before the build, and the Worker exists already.
  - Build variables present: `CI`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_BASE_URL`,
    `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_CI_MATCH_WORKER_TAG`, `CLOUDFLARE_CI_OVERRIDE_WORKER_NAME`,
    `WORKERS_CI`, `WORKERS_CI_BRANCH`, `WORKERS_CI_BUILD_UUID`, `WORKERS_CI_COMMIT_SHA`.
  - Kept `ADMIN_BOOTSTRAP`; made `CERT_KEY`, `VAPID_PRIVATE_JWK`, `VAPID_PUBLIC`. 45 files
    uploaded. No value printed.
- **After it.**
  - Secrets: `ADMIN_BOOTSTRAP`, `CERT_KEY`, `VAPID_PRIVATE_JWK`, `VAPID_PUBLIC`. Variables:
    `DEV_MODE=0`, `WORKER_NAME=cha7`. Durable Objects: `INBOX` and `REGISTRY`.
  - With curl on the new address: `/` 200, `/demo` 200; `/wp-login.php`, `/.env`,
    `/_routes.json` 404; `GET /api/join` 405, `/api/junk` 404; `version.json` is `no-store`; the
    CSP header is there; `POST /share` answers 303 to `/`.
- **Not tested in run 1** (moved to run 2): a second deploy (secrets kept), the admin link, an
  invite, a message, a photo, a call, push, and the request count against the Usage card.
- **What it changed in the build:** see point 3 ("Settled by the first button run").

### Audit (15.12.26)
- `npm audit`: 3 high, all one thing: `ws` 8.21.0 inside `miniflare`, inside `wrangler` 4.163.0
  ("memory exhaustion by unbounded automatic pong responses", GHSA-37g9-w4hg-h9qr).
- It is the local dev server's WebSocket code. It is a build and development tool only: nothing
  of it is in the Worker or in the app that gets deployed.
- `miniflare` pins `ws` to exactly 8.21.0, so no small update fixes it. The fix is wrangler
  4.171 or newer (4.173.1 today), which brings a new `workerd` (a new line in `allowScripts`)
  and about 140 changed packages.
- **Done after that, as its own step: wrangler 4.173.1** (root, `worker/`, `web/`; `workerd`
  1.20261208.1 in `allowScripts`; `ws` 8.23.1). `npm audit`: 0 vulnerabilities.
  - From the changelog 4.164 to 4.173.1, what touches us: Node.js 22.19 or newer is required
    (4.173.0; Cloudflare's builds ran 24.22.1); secrets are labelled "Secret" in wrangler's
    output (4.172.0); source maps are uploaded only with observability on (4.171.0; ours is
    off, as before); a `.dev.vars` that is not UTF-8 stops `wrangler dev` (4.165.0).
  - Nothing in it about `--secrets-file`, `--keep-vars`, `--var`, `run_worker_first`,
    `secrets.required`, `wrangler secret list` or `pages deploy`.
  - A new banner line recommends another tool on every run (4.173.1). It goes to stderr. The
    deploy script now hides the banner for its own calls and reads the secret list even with
    other lines around it.
  - Not checkable here: the real answer of `wrangler secret list` for a Worker that does not
    exist (needs an account).

### Button run 2: the owner's checklist (own fresh Cloudflare account, the real build)
Run 2 uses the real button: `main` is public since 3d2fc67. Commands are PowerShell; run them one
at a time.

1. **Push first** what is new on `main` (wrangler 4.173.1, the "Update cha7" workflow): the
   button copies what is on GitHub.
2. **Press the button in the README**, signed in to the fresh Cloudflare account:
   `https://deploy.workers.cloudflare.com/?url=https://github.com/t0ma5/cha7`
   - If Cloudflare first asks to connect GitHub: connect, then open the address again.
3. **Look at the form. Note:**
   - only one field to fill in, `ADMIN_BOOTSTRAP`? (`DEV_MODE` must be gone.)
   - its text is whole now, ending "...with `/#admin=` and this secret at the end, once, to
     become the admin"?
   - is a card asked for anywhere? (This account is fresh: this settles it.)
4. **Turn "Enable Preview builds" off.** Type an admin secret of 22 or more letters and digits
   and keep it. Press Deploy. Note the time.
5. **The build log.** Copy the lines that start with `[cha7]`. Expected:
   `secrets on the Worker: ADMIN_BOOTSTRAP`, `ADMIN_BOOTSTRAP: on the Worker already, kept`,
   `secrets made now: CERT_KEY, VAPID_PRIVATE_JWK, VAPID_PUBLIC`.
6. **Deploy a second time, first of all** (Builds > the last build > "Retry build", or push an
   empty commit to the copy). Expected in the new log: `secrets made now: (none)` and
   `secrets kept: CERT_KEY, VAPID_PRIVATE_JWK, VAPID_PUBLIC, ADMIN_BOOTSTRAP`. Copy them. If a
   key is made again here: stop, do not go on.
7. **Settings > Variables and Secrets.** Expected: the four secrets, and one variable,
   `WORKER_NAME`. No `DEV_MODE`.
8. **The seeded copy on GitHub and the "Update cha7" workflow** (the private repo Cloudflare
   made):
   - is there a `.github/workflows/update-cha7.yml` in it? Note yes or no;
   - if no: the build log must say `This copy has no "Update cha7" workflow` and print a long
     link. Open the link: does GitHub's editor open with the file name and the text filled in?
     (That link form is not in GitHub's docs.) Press "Commit changes";
   - if yes: the build log must say nothing about it;
   - its history (the "commits" link): cha7's commits, or one new commit? Just note it (the
     workflow works either way);
   - Settings > Actions > General > Workflow permissions: tick "Allow GitHub Actions to create
     and approve pull requests";
   - Actions > Update cha7 > Run workflow. Expected right after the button: the run is green and
     either says "Nothing to update" or opens a pull request "Update cha7 to ..." whose changes
     are only `.cha7-upstream` plus whatever the button changed in the copy (note which files);
   - to see a real update: wait for the next push to `t0ma5/cha7`, run the workflow again,
     look at the pull request (what changed, the list of commits), merge it, and check that
     Cloudflare builds and the log says `secrets made now: (none)`;
   - also once without the tick of the setting: the run must end green with a yellow warning
     and a link to open the pull request by hand.
9. **Note the Worker's request count** (Worker > Metrics, requests, last 30 minutes).
10. **In a browser, on the new address:**
    - open it with `/#admin=` and your secret at the end: are you the admin? Save a backup;
    - make an invite, join with a second browser or phone, send a message and a photo each way;
    - a call between the two (same Wi-Fi: there is no relay key);
    - on a phone: install the app, allow notifications, close it, send it a message: does the
      push come?
    - reload: no "update" loop, and it opens offline.
11. **Junk.** Put the address in, then run:
    ```powershell
    $b = 'https://NAME.SUBDOMAIN.workers.dev'
    ```
    ```powershell
    foreach ($p in '/wp-login.php','/.env','/x/y.js','/_routes.json','/_headers','/api','/some/page','/wp-login.php','/.env','/x/y.js') { curl.exe -s -o NUL -w "%{http_code} $p`n" "$b$p" }
    ```
    ```powershell
    curl.exe -s -o NUL -w "%{http_code} /api/junk`n" "$b/api/junk"
    ```
    Expected: 404 for all eleven.
12. **Wait 5 minutes, read the request count again** (as in step 9). The eleven requests of
    step 11 must have added 1 (only `/api/junk`), not 11. Note both numbers.
13. **The Usage card** (needs the two optional secrets `CF_ANALYTICS_TOKEN` and `CF_ACCOUNT_ID`
    on the Worker; skip if you don't want to make a token for a throwaway):
    - does it say "Worker requests" and "cha7's own Worker requests (NAME)"?
    - is that number close to the dashboard's count for the Worker? If it is much higher, the
      Workers numbers count the free static files too: note it.
14. **After an hour of normal use:** the account's requests today against 100,000.
15. **Send back:** what the form showed (3), the time (4), the `[cha7]` lines of both builds
    (5, 6), the names (7), `.github` yes or no (8), what worked in step 10, the two counts
    (9, 12), the Usage card (13), the number from step 14.
16. **Clean up.** On Cloudflare: delete the Worker. On GitHub: delete the seeded copy and
    `cha7-button-test`. Here, the old test branch:
    ```powershell
    git -C D:\WEBSITES\cha7 worktree remove --force D:\WEBSITES\cha7-button-spike
    ```
    ```powershell
    git -C D:\WEBSITES\cha7 branch -D deploy-button-spike
    ```
17. The spike worktree, its branch and `t0ma5/cha7-button-test` are gone already (the two
    commands in step 16 are not needed any more).

## Prior art: elm-chat (checked 15.12.26)
[shawnbure/elm-chat](https://github.com/shawnbure/elm-chat) is an E2EE chat on Cloudflare with a
working Deploy button. Its root `wrangler.jsonc`:
- one Worker that serves the app files and the API;
- one SQLite Durable Object class (`new_sqlite_classes`);
- no secrets.

What it shows for this plan:
- **SQLite Durable Objects from a button work on Free.** This is the same shape as our design, so
  the main risk is smaller.
- **Do not copy its `run_worker_first: true`.** It sends every request through the Worker: every
  file, image and bot probe counts toward the shared 100,000 a day. Keep
  `["/api/*", "/inbox/*"]`.
- **It needs no secrets, so its button finishes in one go.** Ours asks for one, ADMIN_BOOTSTRAP
  (the deploy makes the others, see Prior art: Ember). Test how the button form shows it, and say
  in the README what to type there.
- **It keeps two configs in step with a check script** (`check:wrangler-configs`): the root
  config (button) and the worker's own. Worth copying: a small test that the root config and
  `worker/wrangler.jsonc` list the same Durable Object classes, migrations and bindings.
- **It has a checklist for after a deploy, with a redacted report:**
  1. Cloudflare found the root config ("No Wrangler configuration detected" = stop);
  2. the build and deploy commands are the expected ones;
  3. test with two browsers.

  For us: the first admin signs in, invites a second account, the two exchange a message, a photo and
  a call. Put this checklist in DOCS for button owners.

## Prior art: Ember (checked 15.12.26)
[NYLLON-SOFTWARE/ember](https://github.com/NYLLON-SOFTWARE/ember) is a Slack-like team chat on
Cloudflare with a working Deploy button (about 1,400 stars).
- **Secrets are made at deploy time.** `apps/worker/scripts/deploy.ts` lists the Worker's secrets,
  makes the missing session secret and VAPID key pair, and uploads them with
  `wrangler deploy --secrets-file`. The form asks only for a setup password. Design point 3 copies
  this.
- **The setup password is taken both ways.** A secret already on the Worker is left alone;
  otherwise the script reads it from its environment and puts it in the secrets file. Ours does
  the same for `ADMIN_BOOTSTRAP`.
- **"No Worker yet"** is a failed `secret list` whose output matches `Worker "..." not found`.
  Any other failure stops the deploy.
- **Updates.** The button's copy leaves out `.github`, so Ember's deploy prints a link that adds
  an "Update Ember" workflow. The workflow opens a pull request for each new release, and merging
  it deploys. Worth copying as an "Update cha7" workflow: it fixes "button instances update only
  when their owner syncs the fork". Optional, +2-3 h.
- **The build token.** Workers Builds makes `<Worker> build token` with edit rights to nearly the
  whole account. Ember's guide tells owners to trim it to Workers Scripts, Account Settings, User
  Details and Memberships. Our DOCS need the same note.
- **First-deploy gotchas for the README:**
  - if Cloudflare first asks to connect GitHub, press the button again afterwards;
  - a first build failing with "No package.json ... was found" built too early: push any commit
    to the copy.
- **Not to copy:**
  - its `run_worker_first` runs the Worker on everything except a list of asset folders;
  - it needs R2 for files, which the owner has to turn on first. cha7 needs no R2.

## Federation (checked 15.12.26)
The Federation item in the README is the plan; no federation code exists yet. It forces no change
to this design.
- `CERT_KEY` made once by the deploy and kept is what federation's server signing key needs. The
  script's rule "unclear failure = stop, never make new keys" matters more then: a new `CERT_KEY`
  would change the server's fingerprint for every friend server.
- `/api/instance` is a new API action through `parseApiPath`, in both modes. Not added now.
- The own-origin default doesn't touch server-to-server sends: they carry no Origin and are
  checked by certificate.
- A custom domain keeps the Worker and `CERT_KEY`, so it stays the same server if federation
  names servers by key and uses the address only to find them. A renamed Worker is a new server.
- Done now: the shared forward function (point 1). Docs: the two lines in point 7.
- The Update workflow stays optional for the button but becomes required before federation: button
  instances that update only when their owners sync would stay cut off from each other for
  weeks after an envelope change.

## Built so far (15.12.26, on main, not committed, not deployed)
- **The front door** (`shared/src/frontdoor.ts`): path split, cheap checks, forward. Called by both
  Pages Functions and by the new fetch handler in `worker/src/index.ts`.
- **Root `wrangler.jsonc`**: one Worker, assets `web/dist`, code on `/api/*` and `/inbox/*` only,
  `404-page`, local port 8801, `secrets.required` with the four names. For local runs and the
  smoke test. Found on the way: with `secrets.required`, wrangler reads only the listed names
  from `.dev.vars`, so `VAPID_PUBLIC` has to be on the list (as point 1 says). Left for point 3:
  the deploy script, the Worker's final name, the root `build`/`deploy` scripts and the root
  wrangler dependency.
- **`web/public/404.html`** and **`.assetsignore`**. Nothing relied on Pages answering unknown
  paths with the app (checked; the list is in DOCS, "Unknown paths get a 404 page").
- **Origins** (`shared/src/origin.ts`): the own-address default, empty Origin always refused.
- **Push contact**: `push.origin` (inbox schema v17), filled in the same write as the
  subscription; the fixed `https://cha7.pages.dev` is gone. A row from before uses the first
  `https` entry of `ALLOWED_ORIGINS` until its device connects again (one row written, once).
- **Tests**: `test:frontdoor` (42 checks), `test:origin` (38), and the smoke test in both setups,
  with new checks (junk paths get the 404 page, no Origin and a foreign Origin are refused, the
  push names the address the device subscribed from).
- The live deploy path is unchanged: Worker, then Pages, as today. DOCS has the deploy note.
- All of the above is committed (4aeea28) and live.
- **Usage card in Worker mode** (point 5; built after, not committed yet):
  - one rule (`usageMode`): `CF_PAGES_SCRIPT` set = Pages mode, as today; else `WORKER_NAME` set =
    Worker mode; neither = Pages mode with no name;
  - Worker mode counts the Worker named by `WORKER_NAME` from the Workers numbers already asked
    for (no new query), lists the busiest Workers, and says "Worker requests";
  - the deploy script passes the Worker's real name as `WORKER_NAME`; `npm run dev:one` passes
    `cha7` for local runs (the root config has no `vars` since run 1);
  - after the live move: remove `CF_PAGES_SCRIPT`, set `WORKER_NAME` to `cha7-inbox`;
  - `test:usage`: 154 checks (22 new: the rule, Worker mode, the neither case, the moved live
    instance);
  - not checked against real numbers (no token used): whether Cloudflare's Workers numbers count
    only the requests that ran code, or the free static files too. One line to look at in the
    button run (the card's own count against the dashboard's).
- The Usage card is committed (adfd059) and live.
- **The deploy and the button** (points 3 and 7; built after run 1, not committed yet):
  - `scripts/deploy-worker.mjs` (`npm run deploy`), `scripts/deploy-logic.mjs`,
    `scripts/instance-keys.mjs`; `setup-instance.mjs` uses the same keys module and has
    `--worker`;
  - root `package.json`: `build`, `deploy`, `dev:one`, the form text, wrangler 4.163.0 as a root
    dependency; root `.dev.vars.example` with the one line;
  - root `wrangler.jsonc` without `vars`;
  - `test:deploy` (58 checks: the keys, the Worker's name, the secret list, what is made and
    kept, the script itself in dry mode, no value printed) and `test:config` (26 checks: root
    config against `worker/wrangler.jsonc`, and what the form reads);
  - the smoke test against `npm run dev:one`'s setup: all passed;
  - README: the button and a short "Run your own". DOCS: "Run your own cha7" in full (what the
    deploy makes, the address, the build token, the checklist after a deploy, updating, by hand
    with Pages);
  - `npm audit`: see Audit. Nothing changed for it.
- The deploy and the button are committed (3d2fc67) and public.
- **wrangler 4.173.1** (see Audit) and **the "Update cha7" workflow** (built after, not
  committed yet):
  - `.github/workflows/update-cha7.yml`: weekly and by hand, never in `t0ma5/cha7` itself. It
    clones cha7, runs the copy's own `scripts/update-copy.mjs` (never the one just fetched: fetched
    code gets no write access), puts the result on the branch
    `cha7-update` and opens one pull request (the same one is reused). Merging deploys;
  - no git merge (a copy shares no history with cha7): the copy notes the cha7 commit it is at
    (`.cha7-upstream`), and an update takes over what cha7 changed since. A file both changed:
    cha7's wins, the pull request shows it. The first update sets every cha7 file. The Worker's
    name and workflow files are never touched;
  - follows `main`, not tags (cha7 has none, and `main` is what the live instance runs). The
    owner of cha7 has nothing to do when publishing;
  - the deploy script tells a copy without the workflow how to add it (a link to GitHub's
    editor with the file filled in), only in Cloudflare's builds, never with a login in it;
  - the copy's owner must tick "Allow GitHub Actions to create and approve pull requests" once
    (off by default on a personal repo). Without it the branch is still pushed and the run
    shows a link;
  - `test:update` (58 checks, the script run on two git repos made for the test) and nine more
    in `test:deploy` (67);
  - not tested: the workflow on GitHub itself (run 2, step 8). No YAML checker was at hand; the
    file was read through by hand.

## Effort (agent hours)
- Worker fetch handler with the shared path split and shared forward function, root config,
  `404.html`, `.assetsignore`, root build and deploy scripts: done.
- Deploy script (secrets made once then kept, both ways for the admin secret, the Worker's name),
  shared key-making module, origin default: done.
- Push `sub` from the subscription's own origin (new column): done.
- Usage card in Worker mode (usage.ts and Usage.svelte): done.
- `.dev.vars.example`, package.json descriptions, button, README, DOCS, setup-instance `--worker`:
  done.
- Tests:
  - unit tests: origin default, fetch routing, path split, secrets made once then kept: done;
  - the config check (root vs worker, see Prior art): done;
  - the smoke test in both modes: done by hand (dev servers started by hand). A one-command
    start that also writes the root `.dev.vars`: left, 0.5-1.
- Button run 1: done. Button run 2 with the owner, and what it changes: 1-2.
- Total: about 16.5-22.5 hours, plus 2-3 for the optional Update workflow (required before
  federation), plus 4-6 to move the live site (point 2).
- Left after 15.12.26: about 1.5-3 hours of that total (button run 2 and the one-command smoke
  start). The wrangler update and the Update workflow: done. Then the live move (4-6).
- Was 11-16 before the review. More because of: the push `sub`, the Usage card's Worker branch,
  the smoke test in both modes, `404.html` and the button run as its own step.

## Order
1. Local spike. Done 15.12.26 (see Spike results).
2. The button run on a bare branch. Done 15.12.26 on a friend's account (Button run 1).
3. Worker mode works locally (`wrangler dev` at the root) with the smoke test. Done 15.12.26.
4. Origin default and push `sub`, with tests. Done 15.12.26. Deploy script (secrets made once,
   then kept). Done 15.12.26.
5. Usage card in Worker mode. Done 15.12.26.
6. Button and docs. Done 15.12.26, not pushed.
7. Button run 2 with the real build, on the owner's own fresh account (the checklist above).
   Then push: the button in the README is live from that push.
8. Move the live site (point 2): `cha7.boxtaiwan.com` to `cha7-inbox`, the move period, then
   pages.dev as the plain static site. Prepared 15.12.26 (config, static site, tests, runbook
   [live-move.md](live-move.md)). The switch itself, the message and phase B wait for the owner.
