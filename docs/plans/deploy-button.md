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
  It is step 6 of the checklist.

### The owner's button run (throwaway repo, fresh Cloudflare account, no card)
The test branch is ready, local only, not pushed: branch `deploy-button-spike`, in the worktree
`D:\WEBSITES\cha7-button-spike`. It is throwaway; nothing of it goes to main as it is.

What the branch has:
- root `wrangler.jsonc` (Worker `cha7-button-test`, assets `web/dist`, Worker code on `/api/*`
  and `/inbox/*` only, `secrets.required` with four names);
- root `package.json`: `build`, `deploy`, the form text for `ADMIN_BOOTSTRAP`, wrangler 4.163.0;
- `scripts/deploy-worker.mjs`: prints lines that start with `[cha7]`, names only, never a value;
- root `.dev.vars.example`: `ADMIN_BOOTSTRAP=""` and one commented line, `# TEST_COMMENTED=...`;
- `web/public/404.html` and `web/public/.assetsignore`;
- the real fetch handler in `worker/src/index.ts`, and the own-address default for the
  WebSocket check in `inbox.ts`. So the admin link, invites, messages, photos and calls can be
  tried.

What the branch cannot answer:
- the Usage card in Worker mode (not built; `WORKER_NAME` is only set, see step 7);
- the push `sub` (not built: a push from the test instance still names `https://cha7.pages.dev`
  as contact. Push itself works; a handful of test pushes do no harm);
- calls over the relay (no TURN keys: direct only, so try a call on one Wi-Fi);
- the "Update cha7" workflow.

Steps. Commands are PowerShell; run them one at a time.

1. **Make an empty public repo** on GitHub, in the browser: `cha7-button-test`, public, no
   README, no licence. (Not a fork: an empty repo takes the branch as its `main`.)
2. **Push the branch to it** (put your GitHub name in):
   ```powershell
   git -C D:\WEBSITES\cha7-button-spike push https://github.com/YOUR-NAME/cha7-button-test.git deploy-button-spike:main
   ```
3. **Open the button**, signed in to the fresh Cloudflare account:
   `https://deploy.workers.cloudflare.com/?url=https://github.com/YOUR-NAME/cha7-button-test`
   - If Cloudflare first asks to connect GitHub: connect, then open the address again.
4. **Look at the form. Note (a screenshot is best):**
   - is the config found, or does it say "No Wrangler configuration detected" (= stop, send that)?
   - which secret fields are there: only `ADMIN_BOOTSTRAP`? Also `TEST_COMMENTED`? Also
     `CERT_KEY`, `VAPID_PRIVATE_JWK`, `VAPID_PUBLIC`?
   - is the text "Your one-time admin secret: 22 or more..." under `ADMIN_BOOTSTRAP`?
   - the build command and the deploy command, as filled in (expected: `npm run build` and
     `npm run deploy`);
   - are two Durable Objects listed? Is a card asked for anywhere?
   - if `CERT_KEY` or the VAPID names are asked for: leave them empty if the form lets you; if
     not, stop and send the screenshot.
5. **Type the admin secret**: 22 or more letters and digits (keep it, step 10 needs it). Leave
   the Worker's name as it is, or change it and note the new name. Press Deploy.
   - Note the time from the press to "Success".
   - If the first build fails with "No package.json ... was found": push any commit to the copy
     Cloudflare made on your GitHub, and note that it happened.
6. **Open the build log** (Workers & Pages > the Worker > Deployments or Builds > the first
   build). Copy every line that starts with `[cha7]`. They say:
   - the Worker's name the script saw;
   - whether `ADMIN_BOOTSTRAP` came "from the deploy environment" or was "on the Worker
     already", or neither;
   - which build variables exist (names);
   - what `wrangler secret list` said for a Worker that does not exist yet (the `|` lines);
   - which secrets were made.
   - If the build failed, copy the last 30 lines too.
7. **Worker > Settings > Variables and Secrets.** Note the names there. Expected: secrets
   `CERT_KEY`, `VAPID_PRIVATE_JWK`, `VAPID_PUBLIC`, `ADMIN_BOOTSTRAP`; variables `DEV_MODE` and
   `WORKER_NAME`.
8. **Deploy a second time**: Deployments or Builds > "Retry" on the last build (or push an empty
   commit to the copy). In the new log, the lines must read `secrets made now: (none)` and
   `secrets kept: CERT_KEY, VAPID_PRIVATE_JWK, VAPID_PUBLIC, ADMIN_BOOTSTRAP`. Copy them.
9. **Note the Worker's request count now** (Worker > Metrics, requests, last 30 minutes).
10. **In a browser, on the new address** (`https://<name>.<subdomain>.workers.dev`):
    - open `/#admin=<your secret>`: are you the admin?
    - make an invite, join with a second browser or phone, send a message and a photo each way;
    - a call between the two (same Wi-Fi);
    - on a phone: install the app, allow notifications, close it, send it a message: does the
      push come?
    - reload the app after step 8's deploy: no "update" loop, and it still opens offline.
11. **Junk and headers.** Put the address in, then run:
    ```powershell
    $b = 'https://NAME.SUBDOMAIN.workers.dev'
    ```
    ```powershell
    foreach ($p in '/wp-login.php','/.env','/x/y.js','/_routes.json','/_headers','/api','/some/page','/wp-login.php','/.env','/x/y.js') { curl.exe -s -o NUL -w "%{http_code} $p`n" "$b$p" }
    ```
    ```powershell
    curl.exe -s -o NUL -w "%{http_code} POST /xmlrpc.php`n" -X POST "$b/xmlrpc.php"
    ```
    ```powershell
    curl.exe -s -o NUL -w "%{http_code} %{redirect_url} POST /share`n" -X POST "$b/share"
    ```
    ```powershell
    foreach ($p in '/','/version.json','/sw.js','/api/junk') { "== $p"; curl.exe -s -D - -o NUL "$b$p" | Select-String -Pattern '^HTTP|cache-control|content-security-policy|x-frame-options' }
    ```
    Expected: 404 for the ten GETs, 405 for the POST, 303 to `/` for `/share`; a CSP on `/`,
    `no-store` on `/version.json`, `no-cache` on `/sw.js`, no CSP on `/api/junk`. Copy the
    output.
12. **Wait 5 minutes, then read the request count again** (as in step 9). The junk in step 11
    must have added 1 (only `/api/junk`), not 12. Note both numbers.
13. **After an hour of normal use**: the account's requests today against 100,000.
14. **Send back:** the form screenshot (4), the time (5), the `[cha7]` lines of both builds
    (6, 8), the names (7), what worked in step 10, the output of step 11, the two counts
    (9, 12), and the number from step 13.
15. **Clean up.** On Cloudflare: delete the Worker (its Durable Objects go with it). On GitHub:
    delete `cha7-button-test` and the copy Cloudflare made. Here:
    ```powershell
    git -C D:\WEBSITES\cha7 worktree remove --force D:\WEBSITES\cha7-button-spike
    ```
    ```powershell
    git -C D:\WEBSITES\cha7 branch -D deploy-button-spike
    ```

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
  - the root `wrangler.jsonc` sets `WORKER_NAME` to `cha7`; the deploy script will pass the real
    name;
  - after the live move: remove `CF_PAGES_SCRIPT`, set `WORKER_NAME` to `cha7-inbox`;
  - `test:usage`: 154 checks (22 new: the rule, Worker mode, the neither case, the moved live
    instance);
  - not checked against real numbers (no token used): whether Cloudflare's Workers numbers count
    only the requests that ran code, or the free static files too. One line to look at in the
    button run (the card's own count against the dashboard's).

## Effort (agent hours)
- Worker fetch handler with the shared path split and shared forward function, root config,
  `404.html`, `.assetsignore`: done. Root build and deploy scripts: 0.5-1 left.
- Deploy script (secrets made once then kept, both ways for the admin secret, the Worker's name),
  shared key-making module: 2.5-3.5. Origin default: done.
- Push `sub` from the subscription's own origin (new column): done.
- Usage card in Worker mode (usage.ts and Usage.svelte): done.
- `.dev.vars.example`, package.json descriptions, button, README, DOCS, setup-instance `--worker`:
  2-3.
- Tests:
  - unit tests: origin default, fetch routing, path split: done. Secrets made once then kept: left;
  - the smoke test in both modes: done by hand (three dev servers started by hand). A one-command
    start that also writes the root `.dev.vars`: left;
  - the config check (root vs worker, see Prior art): left;

  2-3 left.
- The button run with the owner (the branch for it, the run, what it changes): 1-2.
- Total: about 16.5-22.5 hours, plus 2-3 for the optional Update workflow (required before
  federation), plus 4-6 to move the live site (point 2).
- Left after 15.12.26: about 8.5-12.5 hours of that total (deploy script, docs and button, the
  remaining tests, the button run).
- Was 11-16 before the review. More because of: the push `sub`, the Usage card's Worker branch,
  the smoke test in both modes, `404.html` and the button run as its own step.

## Order
1. Local spike. Done 15.12.26 (see Spike results).
2. The button run with the owner, on a bare branch (the checklist above). Its answers fix point 3
   and the `.dev.vars.example` before the real work.
3. Worker mode works locally (`wrangler dev` at the root) with the smoke test. Done 15.12.26.
4. Origin default and push `sub`, with tests. Done 15.12.26. Deploy script (secrets made once,
   then kept): waits for step 2.
5. Usage card in Worker mode. Done 15.12.26.
6. A second button run with the real build.
7. Button, docs, push.
8. Move the live site (point 2): `cha7.boxtaiwan.com` to `cha7-inbox`, the move period, then
   pages.dev as the plain static site.
