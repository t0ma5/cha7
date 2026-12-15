# Live move: cha7.boxtaiwan.com from Pages to the Worker cha7-inbox (runbook, 15.12.26)

Prepared, nothing done yet: no deploy, no DNS change, no dashboard change. This is design point 2
of [deploy-button.md](deploy-button.md).

## What changes
- **Today:** the app is the Pages project `cha7` (`cha7.pages.dev`, and `cha7.boxtaiwan.com` as its
  custom domain). Its two Functions pass `/api/*` and `/inbox/*` to the Durable Objects in the
  Worker `cha7-inbox`, which has no address of its own.
- **After phase A:** `cha7.boxtaiwan.com` is a custom domain of the Worker `cha7-inbox`. The Worker
  serves the app's files and runs its code on `/api/*` and `/inbox/*` only. `cha7.pages.dev` keeps
  working as today (the move period).
- **After phase B:** `cha7.pages.dev` is a plain static site (start page, demo, white paper). No
  app and no Functions there.
- **What never changes:** the Worker's name, its Durable Object classes and migrations (all
  accounts and messages), the secrets, the address `cha7.boxtaiwan.com`.

## Why members on cha7.boxtaiwan.com notice nothing
- Same address, so the same browser storage: keys, chats, the app lock, push subscription.
- Passkeys are bound to the host name (`rp.id`): unchanged.
- The service worker is the same file at the same address. The app's files have the same names
  when Pages and the Worker are deployed from the same build (step 3), so nothing is fetched
  again and no "Update" banner shows.
- Open apps lose their connection for a moment at the switch and connect again by themselves,
  as on every deploy.

## Built for it (in the repo, not deployed)
- `worker/wrangler.jsonc`: the app's files (`assets`, `../web/dist`), code only on `/api/*` and
  `/inbox/*`, the 404 page, and the route `cha7.boxtaiwan.com` as a custom domain. Name, classes,
  migrations, vars and secrets as before.
- The root `wrangler.jsonc` stays the button's config (no route, no vars).
- `npm run dev:worker` keeps the real local address (`--infer-origin-from-routes=false`): with a
  route in the config wrangler would otherwise show the Worker every local request as coming to
  `cha7.boxtaiwan.com`, and local pages could not connect.
- `npm run deploy:live`: `npm run build`, then `wrangler deploy` in `worker/`.
- `npm run test:config` checks the two configs against each other, the route, and the Pages
  bindings of the move period.
- The static site for phase B: `web/pages-site/` (`npm run build:pages-site`, into
  `web/dist-pages`), with its test (`npm run test:pages-site`).
- `scripts/setup-instance.mjs` (someone else's instance, Pages plus Worker) takes the live route
  and the app files out of its copy of the config.

## What needs the owner's OK, in this order
1. Commit and push (nothing is deployed unpushed).
2. Deploy Pages from the new build (step 3). Harmless: same app, plus nothing new.
3. **The switch** (step 4): `wrangler deploy` of `cha7-inbox`, which takes the address.
4. Remove the address from the Pages project in the dashboard (step 6).
5. Send the admin message (below).
6. Later, phase B: deploy the static site to Pages; then the config changes; then delete the
   Functions from the repo.

## Phase A, minute by minute
PowerShell 5.1. One command at a time. Pick a quiet hour.

**T-30. The repo is clean and pushed.**
```powershell
git -C D:\WEBSITES\cha7 status --short
```
```powershell
git -C D:\WEBSITES\cha7 log --oneline -1
```

**T-25. Build and check.**
```powershell
Set-Location D:\WEBSITES\cha7
```
```powershell
npm run build
```
```powershell
npm run test:config
```
Expected: "All checks passed."

**T-20. How it is now.** Keep the output.
```powershell
foreach ($h in 'cha7.boxtaiwan.com','cha7.pages.dev') { "== $h"; curl.exe -s "https://$h/version.json"; ""; foreach ($p in '/index.html','/.assetsignore','/wp-login.php','/api/join','/api/junk') { curl.exe -s -o NUL -w "%{http_code} $p`n" "https://$h$p" } }
```
On Pages, `/index.html` answers 308. On a Worker it answers 307 and `/.assetsignore` answers 404
(seen locally). That is how to tell who answers.

**T-15. Step 3: Pages gets the same build.**
```powershell
Set-Location D:\WEBSITES\cha7\web
```
```powershell
npx wrangler pages deploy dist --project-name cha7 --branch main
```
- The output must say "Uploading _routes.json".
- Then `https://cha7.pages.dev/version.json` shows the new build. Open the app once on
  pages.dev: it works.

**T-0. Step 4: the switch.**
```powershell
Set-Location D:\WEBSITES\cha7\worker
```
```powershell
npx wrangler deploy
```
- It uploads the code and the app's files, then publishes the address.
- Expected question (wrangler 4.173.1 asks it when a DNS record is in the way):
  `You already have DNS records that conflict for these Custom Domains: cha7.boxtaiwan.com`
  `Update them to point to this script instead?` Answer **y**.
- Expected end: a line with `cha7.boxtaiwan.com (custom domain)`.
- Expected downtime this way: none to a few seconds. Cloudflare swaps the record inside its own
  network; nothing waits for DNS.

**If it refuses the address instead** (for example "already in use" by the Pages project): the
code is uploaded, the address is still on Pages, the site still works. Then the longer way,
with about 1 to 5 minutes of downtime between the second and the third point:
1. Dashboard > Workers & Pages > `cha7` (the Pages project) > Custom domains >
   `cha7.boxtaiwan.com` > Remove domain.
2. Dashboard > `boxtaiwan.com` > DNS > Records > delete the CNAME `cha7` (it points to
   `cha7.pages.dev`).
3. Again:
   ```powershell
   npx wrangler deploy
   ```
4. If the address answers with a certificate error at first: wait. Cloudflare makes the
   certificate; a few minutes, rarely up to 15.

**T+1. Checks.**
```powershell
foreach ($h in 'cha7.boxtaiwan.com','cha7.pages.dev') { "== $h"; curl.exe -s "https://$h/version.json"; ""; foreach ($p in '/index.html','/.assetsignore','/wp-login.php','/api/join','/api/junk') { curl.exe -s -o NUL -w "%{http_code} $p`n" "https://$h$p" } }
```
```powershell
curl.exe -s -D - -o NUL https://cha7.boxtaiwan.com/ | Select-String -Pattern '^HTTP|content-security-policy|x-frame-options'
```
```powershell
curl.exe -s -D - -o NUL https://cha7.boxtaiwan.com/version.json | Select-String -Pattern 'cache-control'
```
Expected on `cha7.boxtaiwan.com`:
- `version.json`: the same build as on pages.dev;
- `/index.html` 307, `/.assetsignore` 404 (the Worker answers now);
- `/wp-login.php` 404, `/api/junk` 404, `/api/join` 405;
- the CSP header on `/`, `no-store` on `version.json`.

Expected on `cha7.pages.dev`: as at T-20.

**T+3. On a phone that uses cha7.boxtaiwan.com.**
- Open the app: it opens as always (no start page, no "Update" banner), and connects.
- Send a message to another device and get one back.
- Close the app, send it a message from the other device: the push comes.
- Settings: the app lock or a passkey backup check, if that phone uses one.
- On a phone that uses cha7.pages.dev: the same three.

**T+6. Step 6: tidy the Pages project.** Dashboard > Workers & Pages > `cha7` (Pages) > Custom
domains: if `cha7.boxtaiwan.com` is still listed (it will show as not active), Remove domain.
Do not touch `cha7.pages.dev`.

**T+10. Look around.**
- Dashboard > `boxtaiwan.com` > SSL/TLS > Edge Certificates: a certificate that covers
  `cha7.boxtaiwan.com` is active.
- In the app, Settings > Admin > Usage today: the line "The Worker cha7-inbox" starts to count
  (the requests of cha7.boxtaiwan.com). "cha7's own Pages Functions" is pages.dev only now.
- Send the admin message (below).

## Rollback (the address back to Pages)
Pages is still deployed and complete, so this is quick: about 3 to 5 minutes.
1. Dashboard > Workers & Pages > `cha7-inbox` > Settings > Domains & Routes >
   `cha7.boxtaiwan.com` > delete.
2. Dashboard > Workers & Pages > `cha7` (Pages) > Custom domains > Set up a custom domain >
   `cha7.boxtaiwan.com` (if it is still listed there, remove it first, then add it). Cloudflare
   offers to make the CNAME; accept.
3. Check: `https://cha7.boxtaiwan.com/index.html` answers 308 again.
4. Do not run `wrangler deploy` in `worker/` again until the cause is found: with the route in
   the file it would take the address again. For a deploy in between, take the `routes` line
   out of `worker/wrangler.jsonc` first.

A bad version of the code, with the address fine: `npx wrangler rollback` in
`D:\WEBSITES\cha7\worker` goes back one version. Not to a version from before step 4: that one
has no app files, and the address would show the 404 page for everything.

## Deploying during the move period
Both, from one build, so the two addresses have the same app:
```powershell
Set-Location D:\WEBSITES\cha7
```
```powershell
npm run deploy:live
```
```powershell
Set-Location D:\WEBSITES\cha7\web
```
```powershell
npx wrangler pages deploy dist --project-name cha7 --branch main
```
Then `version.json` on both addresses shows the same build.

## The admin message (a draft; the owner sends it)
> cha7 is moving to one address: **https://cha7.boxtaiwan.com**
>
> If you open cha7 at cha7.pages.dev, please move this device by **[date]**:
> 1. Here, in the old app: Settings > Devices > "Link a new device". Copy the link and note the
>    short code.
> 2. On the same device, open https://cha7.boxtaiwan.com in the browser. Paste the link into the
>    field on the start page, then delete everything in it before the `#`, so it starts with
>    `#link=`. Continue, and type the short code.
> 3. Your chats come over. From now on use only the new address. On a phone, install it from
>    there (Add to Home Screen) and remove the old app.
>
> If you already use cha7.boxtaiwan.com, there is nothing to do.
> After [date] the old address stops working as an app.

Why step 2 is awkward, and a choice for the owner:
- The link the old app makes starts with `https://cha7.pages.dev/`. The start page refuses a
  pasted link for another host ("That link is for cha7.pages.dev, not this cha7",
  `web/src/components/Welcome.svelte`). Pasted from the `#` on, it is taken (the host is not
  looked at then).
- Scanning the QR code opens the old address, so it does not help here.
- Better for members, a small change to the app (not built; about 1 hour with tests): let the
  start page take a device link whatever host it names, and say "not this cha7" only when the
  server does not know the link. Then step 2 is "paste the link". It changes the app, so every
  open app would offer "Update" once.
- Try the whole move once with your own phone before sending the message.

## Phase B (after the date in the message; prepared, not switched)
1. **The static site.**
   ```powershell
   Set-Location D:\WEBSITES\cha7
   ```
   ```powershell
   npm run build
   ```
   ```powershell
   npm run build:pages-site
   ```
   ```powershell
   npm run test:pages-site
   ```
   ```powershell
   Set-Location D:\WEBSITES\cha7\web\dist-pages
   ```
   ```powershell
   npx wrangler pages deploy . --project-name cha7 --branch main
   ```
   - Deploy from inside `dist-pages`: there wrangler finds neither `web\wrangler.jsonc` nor
     `web\functions`, so no Function is uploaded. The output must NOT say "Uploading
     _routes.json" or "Compiled Worker".
   - The site: start page, `/demo`, `/whitepaper`, a link to GitHub, a 404 page, the same
     headers. It does not say where the app is (the owner's choice).
   - A device that still has the app from pages.dev:
     - its service worker finds the new `/sw.js`, which deletes the cached app files, removes
       itself and loads the page again: the start page shows. No loop, no half-working app;
     - an app left open in a tab sees another `version.json` and offers "Update"; the update is
       the start page;
     - nothing the app stored is deleted (keys and chats stay in the browser's storage), but
       there is no app at that address to read it any more. That is why step 5 of the OK list
       comes weeks before this.
   - Check: `https://cha7.pages.dev/api/join` answers 404 or 405 from static files, and the
     Pages project's Functions metrics stay at 0.
2. **The server lets go of pages.dev.** In `worker/wrangler.jsonc`:
   - `ALLOWED_ORIGINS`: `"https://cha7.boxtaiwan.com"`;
   - remove the `CF_PAGES_SCRIPT` line, add `"WORKER_NAME": "cha7-inbox"` (the Usage card then
     counts the Worker and looks for no Pages script);
   - update the two checks of the move period in `scripts/config-test.ts`;
   - `npm run deploy:live`.
3. **Out of the repo:** `web/functions/`, `web/public/_routes.json`, the Durable Object bindings
   in `web/wrangler.jsonc` (or the whole file), the Pages path of `setup-instance.mjs` and its
   guide in DOCS, and the Pages way of running the smoke test. Then there is one hosting mode.
4. The Pages project itself stays (it is the static site). Its old Function deployments can be
   left; nothing calls them.

## Not known until it is done
- Whether Cloudflare lets the Worker take a host name that is a Pages custom domain in one step.
  wrangler has the question and the takeover built in; Cloudflare's docs only say a custom
  domain can't be made where a CNAME exists. Both ways are written above.
- The exact wording of wrangler's lines at the switch.
- How long the certificate takes on the longer way. `boxtaiwan.com` already has certificates for
  its subdomains, so most likely no wait.
- The 307 and 308 for `/index.html` and the 404 for `/.assetsignore` were seen with local
  `wrangler dev`, not on Cloudflare.

## Requests and rows
- No request is added. On `cha7.boxtaiwan.com` a call to `/api` or `/inbox` was one Pages Function
  request plus one Durable Object request; it becomes one Worker request plus one Durable Object
  request. Files stay free.
- Junk paths on `cha7.boxtaiwan.com` answer from static files (the 404 page), as they do now.
- No row is written by the move.
