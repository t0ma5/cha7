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
video, files, P2P chats, voice and video calls, group voice calls, all end-to-end encrypted in the browser.
No phone number, no email: an account is a key that lives on your device. The
server only passes sealed envelopes along and deletes them once they're
delivered. It installs as an app on phones and computers, and runs on
Cloudflare's free plan, so you can [run your own](#self-hosting) in about 15 minutes.
With [federation](#federation), two servers whose admins trust each other
let their members chat, share files and call across them, still end-to-end
encrypted: something Signal, WhatsApp and Telegram can't do.

The [demo](https://cha7.pages.dev/demo) is the real app on made-up chats, no
account needed; nothing leaves the page. Security design, what the server can
see and honest limits: the [white paper](WHITEPAPER.md) ([PDF](https://cha7.pages.dev/whitepaper.pdf)).
Security problems: [report privately](SECURITY.md).

## Features

Highlights only; the [full list](DOCS.md#features) is in the documentation.

**Privacy & security**
- End-to-end encryption for text, photos, videos, audio, files, receipts and sync between your devices.
- [Post-quantum](DOCS.md#post-quantum): every message is sealed with X25519 and ML-KEM-768 together, so messages recorded today stay safe from a future quantum computer.
- [Size padding](DOCS.md#padding): every message is padded to one of six sizes before it is sealed, so the server can't tell a "read" receipt from a short message.
- [Forward secrecy, light version](DOCS.md#rotating-keys): keys rotate daily and old ones are deleted.
- [Safety numbers](DOCS.md#safety-number) to check that nobody swapped a key, with a "verified" mark once compared; in person, [scan the other phone's code](DOCS.md#safety-qr) and cha7 compares for you.
- [App lock](DOCS.md#app-lock): a PIN or Face ID / fingerprint, local data encrypted, and a panic PIN that wipes the device.
- Private notifications: a push says only "New message" or "Incoming call", no name, no text.
- [Hide message previews](DOCS.md#hide-previews) in the chat list, and [hide cha7 in the app switcher](DOCS.md#app-switcher).
- [Link cleaning](DOCS.md#link-cleaning) removes tracking parameters; read receipts are off unless turned on; photos can stay blurred until tapped.
- Strict Content Security Policy: no third-party scripts, fonts or images.

**P2P Calls & Chats**
- [Voice calls](DOCS.md#voice-calls), with [video](DOCS.md#video-calls) switched on during the call (720p direct, 360p over the relay) and a [ring light](DOCS.md#ring-light) for dark rooms, and [screen sharing](DOCS.md#screen-share) from a computer; a closed app shows "Incoming call" (a push that says only that) and rings once it is opened.
- [Group voice calls](DOCS.md#group-calls) for groups of up to 4: every phone talks straight to every other, no media server; anyone can join while it is on.
- [P2P chat](DOCS.md#p2p-chat): an optional device-to-device chat where nothing is saved, with photos (and the photo editor), videos, voice notes and files, replies, reactions and a delivered tick.
- [Nearby](DOCS.md#nearby): the same P2P chat with no internet and no server at all, for two contacts on one wifi or hotspot: set up by scanning each other's QR code.
- STUN tries a direct path first; an optional Cloudflare TURN relay steps in when there is none.

**Devices & backup**
- One invite link creates the account and connects the new member with whoever invited them.
- [Several devices](DOCS.md#linking-a-device) on one account, linked with a QR code plus a short code.
- [Encrypted backup file](DOCS.md#backup), protected by a passphrase only you know, and a reminder when a single device has none in 30 days.
- [Automatic backups to a folder](DOCS.md#auto-backup) (Chrome, Edge): weekly or daily, encrypted, into a folder you pick, for example one your cloud drive syncs.
- [Passkey backup](DOCS.md#passkey-backup): save the account to a passkey in iCloud Keychain, Google Password Manager or 1Password with one tap; on a new device, "Restore with passkey" brings back the account, contacts and groups (no messages). Opt-in; the server keeps only ciphertext.

**AI agents & Scripts**
- [`cha7 send`](DOCS.md#cli): a command-line program with its own account (a bot, invited like a person), so a script or an agent can message you, end-to-end encrypted, that a job is done or failed: `cha7 send --to me "Backup OK"`, also `--file` and groups.
- [Replies as orders](DOCS.md#cli-listen): `cha7 listen` starts a command (an agent) for each message from the bot's owner, and only for those; the result comes back as a message. The bot says when it starts and stops listening.
- [`cli/SKILL.md`](cli/SKILL.md) tells AI agents how to use it.

**Groups**
- [Group chats](DOCS.md#group-chats) for 3 to 10 people, with @mentions and "Delivered N/M" ticks.
- The server can't see groups: the sender's app writes to each member separately.
- [Reply privately](DOCS.md#reply-privately) to a member's message, in the 1:1 chat with them.

**<a id="federation"></a>Federation: friends on other servers**
- Two cha7 servers whose admins [trust each other](DOCS.md#federation) carry chats between their members, 1:1 and in groups: text, photos, videos, voice messages, files, profile photos, voice and video calls, group calls, P2P chats, and ringing.
- Still end-to-end encrypted between the two people's devices; neither server can read anything. A file lies once, in the recipient's inbox on the recipient's server.
- The app talks only to its own server, which passes things on: the other server never sees your IP address or devices.
- Trust is mutual and pinned: each admin adds the other in Settings › Admin and compares a fingerprint. Every request and every answer between servers is signed; a server whose key changes is cut off at once.
- Contact links and shared contact cards name the person's server (`#c=…&h=their.server`); a contact's server is fixed when you add them.
- A server is known by its key, not its address: when a friend's server moves (say to its own domain), its admin tells the others once and every chat follows.
- Limits per friend server, a pause button, a Federation card with online / version / connected. A cross-server message costs each server what a local message costs.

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
- [Forward](DOCS.md#forward), search across the whole history, [Notes](DOCS.md#notes) (a chat with yourself: edit for ever, tappable todo lists).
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
- **Built for the free plan.** Live chats write nothing to the database, a message waiting for a closed phone is [one row](DOCS.md#one-row), malformed requests never wake a Durable Object, and an app the server [tells to wait](DOCS.md#wait) asks nothing until then. See [Staying within the Cloudflare Free plan](DOCS.md#staying-within-the-cloudflare-free-plan).
- **Honest about limits.** The server still sees who talks to whom and when. See [Known limits](DOCS.md#known-limits).

![Under the hood: the app on each device, one Worker that serves the app and its server, one InboxDO per account, one RegistryDO, the TURN relay and push services](docs/diagrams/under-the-hood.svg)

![A message's path: sealed on your device, an envelope on the server, opened on theirs](docs/diagrams/message-path.svg)

![Who can see what](docs/diagrams/who-sees-what.svg)

More, with the keys and groups: the [white paper](WHITEPAPER.md).

## <a id="self-hosting"></a>Run your own cha7

One instance serves one community, on your own Cloudflare account. The Free
plan is enough. You need a [Cloudflare account](https://dash.cloudflare.com/sign-up)
and a GitHub account. Two ways; the first keeps itself up to date.

**A. The Deploy to Cloudflare button (recommended: updates itself)**

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/t0ma5/cha7)

1. **Press the button.** If Cloudflare first asks to connect GitHub: connect,
   then press the button again.
2. **Fill in the form.**
   - *Project name:* it becomes your address,
     `https://NAME.YOUR-SUBDOMAIN.workers.dev`.
   - *ADMIN_BOOTSTRAP:* your one-time admin secret. Make it up: 22 or more
     letters and digits (also `-` and `_`), no spaces. Keep it for step 4.
   - Turn **Enable Preview builds** off.
3. **Deploy.** About a minute. Cloudflare makes a private **copy** of the
   code on your GitHub (not a fork), builds it, and makes the keys.
4. **Become the admin.** Open your address with `/#admin=` and your secret
   at the end, for example `https://cha7.example.workers.dev/#admin=YOUR-SECRET`.
   Once, on the phone or computer that should hold the admin account. Then
   **save a backup right away** (Settings › Backup): the admin account can't
   be replaced later.
5. **Invite people:** Settings › Invite makes single-use links.
6. **Turn on updates, once:** the build log (Workers & Pages › your Worker ›
   Deployments) prints a link to add the "Update cha7" workflow. Open it,
   signed in to GitHub, and press **Commit changes**. From then on your copy
   updates itself every day, with nothing to click: it takes what has been
   on cha7 for 2 days and Cloudflare deploys it
   ([how](DOCS.md#updating-button)). If the log prints no link, your copy
   has the workflow already.
7. **Add the call relay** (optional, about 5 minutes, no card): neither way
   can set it up, and without it calls and P2P chats often fail on mobile
   data. Make a TURN key in the Cloudflare dashboard and add it to the Worker:
   [how, step by step](DOCS.md#turn-relay). Settings › Admin reminds you
   until it's there.

**B. Fork, then import (you update by hand)**

For people who want to see every update before it runs. Nothing updates by
itself: you press Sync fork when you want the new version.

1. **Fork** this repository on GitHub (the Fork button, top right).
2. **Import it:** Cloudflare dashboard › **Workers & Pages › Create ›
   Import a repository** › pick your fork. The build command (`npm run
   build`) and deploy command (`npm run deploy`) fill in by themselves.
   - *Project name:* it becomes your address,
     `https://NAME.YOUR-SUBDOMAIN.workers.dev`.
   - *Build variables* (under advanced settings): add `ADMIN_BOOTSTRAP`, your
     one-time admin secret. Make it up: 22 or more letters and digits (also
     `-` and `_`), no spaces. Keep it for step 4.
3. **Deploy.** About a minute. The first deploy makes the keys your
   instance needs. After it, you may delete the `ADMIN_BOOTSTRAP` build
   variable: the Worker keeps its own copy.
4. **Become the admin**, **invite people**, **add the call relay**: steps 4,
   5 and 7 of way A.
5. **To update:** on your fork's GitHub page, **Sync fork › Update branch**.
   Cloudflare deploys it by itself. Keys, members and messages stay; open
   apps offer the update. GitHub shows "N commits behind" when there is
   something new; nothing tells you otherwise.

Good to know:
- **Pick your address before you invite anyone.** Accounts, passkeys and
  push belong to the address. Want your own domain? Add it to the Worker
  first (Settings › Domains & Routes), then invite.
- **The free plan's limits** are per day and for your whole Cloudflare
  account: 100,000 requests, among others. A small group stays far below.
  See [Staying within the Cloudflare Free plan](DOCS.md#staying-within-the-cloudflare-free-plan).
- **Never delete or replace the secret `CERT_KEY`.** It is the membership
  key: a new one locks every member out.

Everything else is in [Run your own cha7 (DOCS)](DOCS.md#run-your-own): what
the deploy makes, the checklist after a deploy, trimming the build token,
updating, optional extras (relay, Usage today), and how to do it all from
the command line. Way B was set up from the same files as the button, but
has not had a full run on a fresh account yet; nor has the daily update of
way A.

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
  hours.

Maybe:

- **The API on its own domain, the site purely static.** Done another way
  (15.12.26): the app and its server moved together to one Worker at
  `cha7.boxtaiwan.com`, and `cha7.pages.dev` is now a static landing page
  (no app, no Functions), so a flood against it costs nothing. Same origin,
  so none of the cross-origin work this plan needed. See
  [docs/plans/live-move.md](docs/plans/live-move.md).
- **Remind me.** "Remind me" on any message, or `remind me … in 8 days` in
  Notes. The text stays on my devices (synced between them,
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
- **Guest accounts.** For a friend who should be able to reach me but not
  be a full member. An invite with a "guest" mark makes an account that can
  write only to the member who invited it (and to groups that member
  runs), with small limits (messages a day, no files over a few MB), can't
  invite anyone and isn't found by other members' contact links. The admin
  can make a guest a full member, or remove them, in Settings › Admin.
  Covers most of what federation would be used for on a small server, on
  the server that exists. Effort: about 8–12 hours.
- **Federation, what is left** ([what it does today](#federation),
  [how it works, costs, limits](DOCS.md#federation)). Steps 0 to 2 are live:
  signed 7-day certificates and the server key, 1:1 text, then files,
  calls, push and signed answers between servers. Steps 3 (groups across
  servers) and 4 (a server that moves keeps its friends, hardening) are
  live (16.12.26). Left:
  - **one request for several members** on the same friend server: each
    copy is one request between servers today. Busy groups fit the limits
    (people the owner knows get 300 a minute per inbox), so a batch would
    only save Worker requests, about a quarter, for a format change on both
    sides. Later, if the free plan's daily requests get tight;
  - **an opt-in public list** of servers that want to be found (on GitHub,
    with a daily online check), only when about five admins ask:
    [docs/plans/federation-directory.md](docs/plans/federation-directory.md).
  - Not tested on two real Cloudflare servers yet. Two servers on one
    account need the flag `global_fetch_strictly_public` (error 1042); both
    configs set it.
- **A standby server.** My account lives on two of my own servers, for when
  one runs out of its free plan's daily requests or a country blocks it (as
  `pages.dev` in Turkey in December 2026). My devices sign in to both,
  senders try the second when the first fails, and the inbox drops
  duplicates by message id. Most of the groundwork is federation's (the
  server key, signed requests between servers). A server made with the
  Deploy button, or a fork, on a second Cloudflare account is that standby.
  About 6–8 hours.
- **`cha7 send` to someone on another server.** The command line writes only
  inside its own server today. With federation it could send to a contact
  on a trusted server too: the CLI adds the contact's server (`Cha7-Home`),
  its own server passes the message on, as the app's does. About 2–4 hours.
- **`cha7 tui`: chat from the terminal.** A full chat client for people, in
  the spirit of whatscli, built on the `cha7 send` CLI's core (crypto,
  inbox login, sending, groups, keyring). Unlike the bot it is a **linked
  device of your own account**: linked with the QR / link and short code,
  in step with your other devices (sent messages, read state, edits,
  deletes), all contacts and message requests, history on disk with
  search, received files saved to a folder. The app's `batch.ts` on a file
  store instead of IndexedDB, so the logic is shared, not copied. The
  linked-device part is also the base for any later desktop client.
  **Live only, so it costs the server nothing while closed:** the inbox
  never stores envelopes for it. On start it catches up from rows still
  stored for my other devices and from an online device of mine; until
  then a chat shows a "messages may be missing" line. About 165–240 hours
  (100–135 for a text-only first version). Planned in detail:
  [docs/plans/tui.md](docs/plans/tui.md).
- **After the Deploy to Cloudflare button** (the button is
  [built](#self-hosting): one Worker that serves the app and the API, one
  admin secret in the form, the first deploy makes the keys; a daily
  ["Update cha7" workflow](DOCS.md#updating-button) puts each new version,
  2 days old, on a copy's main branch, and Cloudflare deploys it). The live site moved to the same setup on
  15.12.26 ([docs/plans/live-move.md](docs/plans/live-move.md)). Still to
  do: a second button run on a fresh account (the retry keeps the keys, the
  app on `workers.dev`, the Update workflow). Planned in detail:
  [docs/plans/deploy-button.md](docs/plans/deploy-button.md).
- **Deniable messages (a new envelope version).** Today every envelope is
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
