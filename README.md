<p align="center"><b>A private messenger you host yourself.</b><br>
End-to-end encrypted · invite only · no phone number · free on Cloudflare</p>

<p align="center">
  <a href="https://cha7.pages.dev/demo"><b>Try the demo</b></a> ·
  <a href="https://cha7.pages.dev">Website</a> ·
  <a href="https://cha7.pages.dev/whitepaper">White paper</a> ·
  <a href="DOCS.md">Docs</a> ·
  <a href="https://github.com/t0ma5/cha7/discussions">Discussions</a>
</p>

<p align="center"><img src="docs/screenshot.png" width="720" alt="The cha7 start page, with the app in a phone frame"></p>

cha7 is an invite-only messenger: 1:1 chats and small groups, photos, voice,
video, files, P2P chats, voice and video calls, all end-to-end encrypted in the browser.
No phone number, no email: an account is a key that lives on your device. The
server only passes sealed envelopes along and deletes them once they're
delivered. It installs as an app on phones and computers, and runs on
Cloudflare's free plan, so you can [run your own](#self-hosting) in about 15 minutes.

The [demo](https://cha7.pages.dev/demo) is the real app on made-up chats, no
account needed; nothing leaves the page. Security design, what the server can
see and honest limits: the [white paper](WHITEPAPER.md) ([PDF](https://cha7.pages.dev/whitepaper.pdf)).
Security problems: [report privately](SECURITY.md).

## Features

Highlights only; the [full list](DOCS.md#features) is in the documentation.

**Privacy & security**
- End-to-end encryption for text, photos, videos, audio, files, receipts and sync between your devices.
- [Post-quantum](DOCS.md#post-quantum): every message is sealed with X25519 and ML-KEM-768 together, so messages recorded today stay safe from a future quantum computer.
- [Forward secrecy, light version](DOCS.md#rotating-keys): keys rotate daily and old ones are deleted.
- [Safety numbers](DOCS.md#safety-number) to check that nobody swapped a key, with a "verified" mark once compared; in person, [scan the other phone's code](DOCS.md#safety-qr) and cha7 compares for you.
- [App lock](DOCS.md#app-lock): a PIN or Face ID / fingerprint, local data encrypted, and a panic PIN that wipes the device.
- Push notifications carry no content: "New message" or "Incoming call", no name, no text.
- [Hide message previews](DOCS.md#hide-previews) in the chat list, and [hide cha7 in the app switcher](DOCS.md#app-switcher).
- [Link cleaning](DOCS.md#link-cleaning) removes tracking parameters; read receipts can be turned off; photos can stay blurred until tapped.
- Strict Content Security Policy: no third-party scripts, fonts or images.

**P2P Calls & Chats**
- [Voice calls](DOCS.md#voice-calls), with [video](DOCS.md#video-calls) switched on during the call (720p direct, 360p over the relay) and a [ring light](DOCS.md#ring-light) for dark rooms; a closed app shows "Incoming call" (a push that says only that) and rings once it is opened.
- [P2P chat](DOCS.md#p2p-chat): an optional device-to-device chat where nothing is saved, with photos (and the photo editor), videos, voice notes and files, replies, reactions and a delivered tick.
- STUN tries a direct path first; an optional Cloudflare TURN relay steps in when there is none.

**Devices & backup**
- One invite link creates the account and connects the new member with whoever invited them.
- [Several devices](DOCS.md#linking-a-device) on one account, linked with a QR code plus a short code.
- [Encrypted backup file](DOCS.md#backup), protected by a passphrase only you know, and a reminder when a single device has none in 30 days.
- [Automatic backups to a folder](DOCS.md#auto-backup) (Chrome, Edge): weekly or daily, encrypted, into a folder you pick, for example one your cloud drive syncs.

**AI agents & Scripts**
- [`cha7 send`](DOCS.md#cli): a command-line program with its own account (a bot, invited like a person), so a script or an agent can message you, end-to-end encrypted, that a job is done or failed: `cha7 send --to me "Backup OK"`, also `--file` and groups.
- [Replies as orders](DOCS.md#cli-listen): `cha7 listen` starts a command (an agent) for each message from the bot's owner, and only for those; the result comes back as a message. The bot says when it starts and stops listening.
- [`cli/SKILL.md`](cli/SKILL.md) tells AI agents how to use it.

**Groups**
- [Group chats](DOCS.md#group-chats) for 3 to 10 people, with @mentions and "Delivered N/M" ticks.
- The server can't see groups: the sender's app writes to each member separately.
- [Reply privately](DOCS.md#reply-privately) to a member's message, in the 1:1 chat with them.

**Media & files**
- Photos, [animated GIFs](DOCS.md#gif), voice notes and audio files up to 25 MB (the admin sets the limit; 10 MB by default), with a per-chat gallery.
- [Short videos](DOCS.md#video): re-encoded on the device to fit the size limit (up to 720p), metadata dropped.
- [Edit a photo before sending](DOCS.md#photo-editor): crop, rotate, and hide a face or a name under a black box.
- [Several photos at once](DOCS.md#albums) (up to 10), shown as an album; [listen to a voice note](DOCS.md#voice-preview) before sending it; voice notes show a [waveform](DOCS.md#voice-waveform).
- [Clean up](DOCS.md#clean-up): free a chat's photos, videos, audio or files from this device; the messages stay.
- [Auto clean-up](DOCS.md#auto-clean-up) of files older than 30 or 90 days, and a [storage](DOCS.md#storage) page with the chats that use the most.
- [File sharing](DOCS.md#file-sharing): any other file up to the same limit.
- [View once](DOCS.md#view-once): a text, photo, video, voice note, audio or file that can be opened one time.
- Each file is encrypted on the device with its own key; see [Media](DOCS.md#media).

**Messaging**
- 1:1 chats with delivered / read ticks ([with the time](DOCS.md#tick-times) on hover), quote replies, edit (1 hour) and delete.
- [Profile photos](DOCS.md#avatars), sent end-to-end encrypted to accepted contacts only.
- [Share into cha7](DOCS.md#share-in) from other apps (Android, desktop Chrome / Edge).
- [Reactions](DOCS.md#reactions), [Markdown formatting](DOCS.md#formatting) (headings, lists, tables, code blocks, links; a pasted AI reply keeps its look), `||spoilers||` and `- [ ]` / `- [x]` [checklists](DOCS.md#checklists); clickable links.
- [Pinned message](DOCS.md#pinned-message) at the top of a chat, for everyone in it.
- Share [a contact](DOCS.md#share-contact) as a card, or [a location](DOCS.md#share-location) as plain coordinates (no map loaded, never live).
- [Forward](DOCS.md#forward), search across the whole history, Saved Messages (a chat with yourself).
- [Disappearing messages](DOCS.md#disappearing-messages): a timer per chat (1 hour, 1 day, 1 week), in 1:1 chats and groups, and a [default timer](DOCS.md#default-timer) for new chats.
- [Pinned and archived chats](DOCS.md#pin-archive) and [Mark as unread](DOCS.md#mark-unread), in step on all your devices; [All / Unread / Groups tabs](DOCS.md#chat-filters) above the chat list.
- [Keyboard shortcuts](DOCS.md#keyboard-shortcuts) on computers, and a [text size](DOCS.md#text-size) setting.
- Offline queue: messages wait on the device and go out when the connection is back.
- Message requests: a stranger can send up to 10 messages until you accept.
- [Import WhatsApp / Telegram history](DOCS.md#import); export a chat as .txt or .json.

**Admin**
- Member list with who invited whom; remove or rename members.
- [Pending invites](DOCS.md#pending-invites): see and delete unused invite links.
- [Server settings](DOCS.md#admin) (limits, retention, group size, invites) changed in the app, without a deploy.

## How it works

- **Keys stay on the device.** An identity is a 32-byte seed in the browser's IndexedDB; contacts, history and media live there too. See [Identity, membership and invites](DOCS.md#identity-membership-and-invites).
- **The server stores only ciphertext.** Every message is a sealed, signed envelope; the server passes it along and deletes it once it is delivered. See [Encryption and protocol](DOCS.md#encryption-and-protocol).
- **One inbox per account.** Each member has their own Durable Object (`InboxDO`) that holds their WebSockets, keeps envelopes until they are delivered, and sends Web Push. See [Delivery](DOCS.md#delivery).
- **One registry.** A single Durable Object (`RegistryDO`) handles the admin, invites, members and removals.
- **Rotating daily keys.** Each message is sealed with a one-time key to a key of the recipient that changes every day; old keys are deleted. This is forward secrecy in a light version. See [Rotating keys](DOCS.md#rotating-keys).
- **Invite-only.** Any member can make an invite link (within limits the admin sets); joining gives a membership certificate. See [Invites](DOCS.md#invites).
- **Built for the free plan.** Live chats write nothing to the database, and malformed requests never wake a Durable Object. See [Staying within the Cloudflare Free plan](DOCS.md#staying-within-the-cloudflare-free-plan).
- **Honest about limits.** The server still sees who talks to whom and when. See [Known limits](DOCS.md#known-limits).

![Under the hood: the app on each device, the Pages site, one InboxDO per account, one RegistryDO, the TURN relay and push services](docs/diagrams/under-the-hood.svg)

![A message's path: sealed on your device, an envelope on the server, opened on theirs](docs/diagrams/message-path.svg)

![Who can see what](docs/diagrams/who-sees-what.svg)

More, with the keys and groups: the [white paper](WHITEPAPER.md).

## <a id="self-hosting"></a>Run your own cha7

One instance serves one community, on your own Cloudflare account. The Free
plan is enough (see [Staying within the Cloudflare Free plan](DOCS.md#staying-within-the-cloudflare-free-plan)).
About 15 minutes. You need a [Cloudflare account](https://dash.cloudflare.com/sign-up),
[Node.js](https://nodejs.org) 22 or newer, and git. The commands work in
PowerShell, Terminal and bash alike; run them one at a time.

1. **Get the code** (fork the repository first if you want to keep your
   changes on GitHub):
   ```bash
   git clone https://github.com/t0ma5/cha7.git
   ```
   ```bash
   cd cha7
   ```
   ```bash
   npm install
   ```
2. **Log in to Cloudflare** (a browser window opens):
   ```bash
   npx wrangler login
   ```
3. **Make your instance's secrets and settings.** Pick a name for the app:
   it becomes `https://<name>.pages.dev` and must be free on pages.dev.
   ```bash
   node scripts/setup-instance.mjs --name my-cha7
   ```
   This makes the three secrets (the membership key, the one-time admin
   secret, the Web Push key pair), saves them in `.instance-secrets.json`
   (git-ignored), and writes your app's address and push key into
   `worker/wrangler.jsonc` and your name into `web/wrangler.jsonc`. Nothing
   is sent anywhere. Add `--domain https://chat.example.org` if you will use
   your own domain.
4. **Deploy the server with its secrets** (the Worker; keep its name
   `cha7-inbox`: all data is stored under it). The secrets go along with
   the first deploy: a new Worker is refused without them.
   ```bash
   cd worker
   ```
   ```bash
   npx wrangler deploy --secrets-file ../.instance-secrets.json
   ```
5. **Create and deploy the app** (Cloudflare Pages; use your name from step 3):
   ```bash
   cd ../web
   ```
   ```bash
   npx wrangler pages project create my-cha7 --production-branch main
   ```
   ```bash
   npm run build
   ```
   ```bash
   npx wrangler pages deploy dist --project-name my-cha7 --branch main
   ```
6. **Become the admin.** Step 3 printed a link like
   `https://my-cha7.pages.dev/#admin=…`. Open it once, on the phone or
   computer that should hold the admin account, and pick your name. The
   link works once; the admin account can't be moved or replaced later, so
   **save a backup right away** (Settings › Backup).
7. **Delete `.instance-secrets.json`.** Cloudflare keeps the secrets; the
   admin link is used up. (A new membership key would lock every member
   out, so never set new secrets on a running instance.)
8. **Invite people:** Settings › Invite makes single-use links.

**Optional**
- *Your own domain:* add it to the Pages project in the Cloudflare dashboard
  (Workers & Pages › your project › Custom domains). If you didn't pass
  `--domain` in step 3, add it to `ALLOWED_ORIGINS` in
  `worker/wrangler.jsonc` (comma-separated) and deploy the Worker again.
- *P2P chat relay* (helps P2P chat and calls through strict networks):
  create a TURN key in the dashboard (Realtime › TURN Server), then in
  `worker/` run `npx wrangler secret put TURN_KEY_ID` and
  `npx wrangler secret put TURN_KEY_API_TOKEN`.
- *Usage today* (Settings › Admin shows how much of the free plan is used):
  make a Cloudflare API token with Account › Account Analytics › Read, then in
  `worker/` run `npx wrangler secret put CF_ANALYTICS_TOKEN` and
  `npx wrangler secret put CF_ACCOUNT_ID` (your 32-character account id).
- *Rate limiting:* a free instance can be stopped for the day by a flood of
  junk requests; a custom domain with a Cloudflare rate-limiting rule
  closes that (see [Known limits](DOCS.md#limits-flood)).

**Updating:** `git pull`, then deploy the Worker first (`cd worker`,
`npx wrangler deploy`) and the app after it (`cd web`, `npm run build`,
`npx wrangler pages deploy dist --project-name my-cha7 --branch main`).
Open apps offer the update by themselves. Release notes that need care
(order, one-time steps) are in [Deploy](DOCS.md#deploy).

## Development

```bash
npm install
npm run check    # type-checks everything
```

Unit tests are in `scripts/*-test.ts` (`npm run test:*`; the command line's
are in `cli/test/`, `npm run test:cli`); the end-to-end smoke tests are
`npm run smoke` and `npm run smoke:cli` against local dev servers. How to run it all
locally: [Development](DOCS.md#development). File map:
[Repository](DOCS.md#repository).

## License

cha7 is free software under the **GNU Affero General Public License v3.0
only** (`AGPL-3.0-only`, full text in `LICENSE`). Anyone may use, study,
change and host it; whoever runs a modified version for other people,
including as a website or server, must offer those users the source of that
version. For an encrypted messenger that matters: anyone can check what the
code they talk through actually does.

Bundled third-party code (noble crypto, Svelte, qrcode-generator, jsQR, Mediabunny,
the Inter font, Font Awesome icons) keeps its own licenses: see
`THIRD_PARTY_NOTICES.md`.

## Roadmap

In order:

- **Memory: measure.** Heap snapshots in Chrome, Web Inspector on a Mac for
  Safari (the fixes themselves are done, see [Memory on phones](DOCS.md#memory)).
- **Check that the site serves the code on GitHub.** A web app can't check
  itself: the server sends the page and the service worker on every load,
  so changed code could skip any check built in. So the check runs
  outside: `cha7 verify <url>` builds the app from the source at the
  site's commit (`npm ci`, pinned Node) and compares every file the browser
  runs, byte for byte (`index.html`, `sw.js`, `_headers`, every asset; not
  the white paper PDF). A GitHub Action runs it every hour and alerts after
  two failures in a row. Code is pushed before it is deployed, so the live
  site never runs code GitHub doesn't have. Plus Cloudflare's deploy
  notification email (catches a stolen deploy token at once), and the build
  hash in Settings › About (a label, not a check). **Catches** a changed app
  served to everyone (operator, stolen token, Cloudflare break-in) within
  hours. **Can't catch** code served to one person, or to everyone except
  the checker; SECURITY.md says so and points people at high risk to the
  CLI built from source. First: make the build reproducible (line endings
  of `sw.js`, a Windows build vs a Linux build). Self-hosted instances at
  the same commit serve the same files, so it works for them too. About 3–4
  agent hours.
- **Rate limit in front of the site (with your own domain).** A Pages
  Function counts toward the free plan's 100,000 daily requests the moment
  it starts, even when it refuses the request at once, so nothing in the
  app's code can stop a device or a bot stuck in a loop from spending them.
  Cloudflare's free rate-limiting rule can, but only on your own domain,
  not on `pages.dev`: for example "more than 60 requests a minute from one
  IP to `/inbox/*` or `/api/*`: block for 10 minutes". Your own domain also
  helps where a whole country's providers block `pages.dev` (as in Turkey
  in December 2026). Steps for it in the self-hosting guide, and a check in
  `setup-instance.mjs` that says when an instance runs without one.
- **Social recovery.** An account is its own key: lose every device without
  a backup file and it is gone. Pick 5 contacts; the app splits a recovery
  key into 5 shares (Shamir's secret sharing) and sends one to each,
  end-to-end encrypted. Any 3 of them together give it back, fewer learn
  nothing. On a new device: ask the friends, each confirms in their app
  (ideally after a call, so nobody can pretend to be me), their shares
  arrive, the account is back. The fallback for people who never save a
  backup; the backup reminder stays. Effort: about 4–6 agent hours.

Maybe:

- **Remind me.** "Remind me" on any message, or `remind me … in 8 days` in
  Saved Messages. The text stays on my devices (synced between them,
  encrypted); the inbox only learns "wake device X at time T" (a Durable
  Object alarm, then the usual empty push), and the service worker shows the
  reminder from local storage ("Reminder" only, while the app lock is on).
  Brave on Android: shown only when cha7 is opened.
- **Follow-up.** On a message I sent: "remind me if no reply in 2 days".
  Built on Remind me; my device checks for a reply first and stays quiet if
  there is one.
- **Send later.** Write now, pick a time: the app seals and signs the message
  now, the inbox holds the sealed envelope and delivers it at that time (it
  learns when, never what). At most about a week ahead: it is sealed to the
  recipient's current rotating key.
- **Federation: talk to friends on their own cha7 servers.** The cheapest
  form: every server keeps a short list of trusted friend servers. No
  server-to-server protocol (as in Matrix), no new servers, no new costs:
  each friend runs their own instance on their own free Cloudflare account.
  cha7 is close to it already: an account is its own key (not a name on a
  server), every inbox takes envelopes over plain HTTP and checks the
  sender's signature, and everything is end-to-end encrypted, so a foreign
  server sees no content either.
  - **What blocks it today:** the membership certificate is an HMAC with the
    server's secret `CERT_KEY` (`worker/src/util.ts`), which only the own
    server can check. A friend's server would refuse my messages.
  - **1. Certificates become signatures.** Each server gets an Ed25519
    signing key and publishes the public half (`/api/instance`). Members
    get new certificates once (no old format kept).
  - **2. Trusted servers** (Settings › Admin): the admin adds
    `https://friend.pages.dev`; the server fetches and pins that server's
    public key. The inbox then accepts envelopes from its own members and
    from members of the listed servers only: the protection against spam
    from strangers' servers.
  - **3. Home server in contact links:** a contact link carries the
    person's server (`#c=…&h=friend.pages.dev`). The app sends that
    contact's messages, key requests and files to that server.
  - **4. CORS:** each server lets the apps of its trusted servers call
    `/inbox/*`.
  - **Works as before:** 1:1 chats, groups (already one envelope per
    member, so each goes to that member's server), photos and files, push,
    receipts, calls and P2P chat (their signalling goes through the inboxes).
  - **Stays per server:** linking my own devices, admin, invites for new
    accounts.
  - **Limits:** a member removed on the friend's server is not known to
    mine; they can still write to me until I block them or take the server
    off the list. What friends send me counts on my free plan (and mine on
    theirs), so the cost is shared fairly.
  - **Effort:** about 8–12 agent hours, plus tests with two local servers.
  - **5. A standby server** (later, on top of 1–4): my account lives on two
    instances, for when one runs out of its free plan's daily requests or a
    country blocks it (as `pages.dev` in Turkey in December 2026). My
    devices sign in to both, senders try the second when the first fails,
    and the inbox drops duplicates by message id. About 6–8 agent hours
    more, most of the groundwork shared with federation.
- **Group voice calls (3–4 people), no video.** Every phone connects to
  every other (a mesh, no media server); signalling through the inboxes as
  for 1:1 calls. Voice only: video to three others at once is too much for
  a phone's upload. Over TURN the traffic grows with the number of people,
  still far below the free 1,000 GB a month. About 6–10 agent hours.
- **Screen sharing in calls.** `getDisplayMedia` in place of the camera
  track. Desktop browsers only (Safari on iPhone and iPad can't share the
  screen); a phone can still watch. About 1–2 agent hours.
- **Chat without any server, on the same network.** When the internet is cut
  but the local wifi works: two phones swap the WebRTC offer and answer as
  QR codes, then talk directly (the P2P chat, its signalling by camera
  instead of the inbox). Both must already be contacts, so the keys are
  known and checked. About 4 agent hours.
- **`cha7 tui`: chat from the terminal.** A full chat client for people, in
  the spirit of whatscli, built on the `cha7 send` CLI's core (crypto,
  inbox login, sending, groups, keyring). Unlike the bot it is a **linked
  device of your own account**: linked with the QR / link and short code,
  in step with your other devices (sent messages, read state, edits,
  deletes), all contacts and message requests, history on disk with
  search, received files saved to a folder. The app's `batch.ts` on a file
  store instead of IndexedDB, so the logic is shared, not copied. The
  linked-device part is also the base for any later desktop client.
- **Deploy to Cloudflare button** in the repo. Cloudflare's button deploys
  Workers only (not Pages) and doesn't fully support monorepos (the
  subfolder must build on its own, but `web/` and `worker/` share
  `shared/`). So it first needs: the web app served as Workers static assets
  from the same Worker (replacing Pages and its Functions prefilter), one
  self-contained build, secrets declared in `.dev.vars.example` (`CERT_KEY`,
  `ADMIN_BOOTSTRAP`, VAPID keys; TURN optional) so the button prompts for
  them, and Durable Object bindings with default names. A big change to how
  cha7 is hosted.
- **Deniable messages (envelope version 4).** Today every envelope is
  signed by the sender, so a recipient whose modified app keeps the signed
  envelopes (or a server that logs them, if the recipient's keys leak
  later) can prove who wrote a message. The plan: sign only the outside
  (from, to, id, time, keys), not the text; the content stays
  authenticated by the message key, which already includes both account
  keys, so the recipient knows it is from the sender but could have made
  it themselves, and nobody else can be convinced (as in Signal). The
  server still checks senders for blocks, limits and membership; groups,
  sync copies and calls follow. **The trade-off:** someone who steals *my*
  key could then fake messages to me from any contact (today the
  signatures stop that). Worth it if cha7 is used by people for whom a
  leaked chat could be held against them, ideally after an outside review
  of the crypto. All clients update at once (no old format kept). See
  [the white paper](WHITEPAPER.md), section 8.2.

What is built is described in [DOCS.md](DOCS.md#features).
