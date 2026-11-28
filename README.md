<p align="center"><img src="web/public/icon.svg" width="96" height="96" alt="cha7 logo"></p>

# cha7

**📖 Documentation → [DOCS.md](DOCS.md)**

cha7 is a private, invite-only messenger for people who know each other:
1:1 chats and small groups, end-to-end encrypted in the browser. No phone
number, no email: an account is a key that lives on your device. The server
only passes sealed envelopes along and deletes them once they're delivered.
It is an installable web app (PWA) for phones and computers, and it runs
entirely on Cloudflare's free plan.

Live (beta): https://cha7.pages.dev

## Features

Highlights only; the [full list](DOCS.md#features) is in the documentation.

**Messaging**
- 1:1 chats with delivered / read ticks, quote replies, edit (15 min) and delete.
- [Reactions](DOCS.md#reactions), [formatting](DOCS.md#formatting): `*bold*` / `_italic_` / `~strike~`, inline code, code blocks, `||spoilers||` and `[ ]` / `[x]` [checklists](DOCS.md#checklists); clickable links.
- [Pinned message](DOCS.md#pinned-message) at the top of a chat, for everyone in it.
- Share [a contact](DOCS.md#share-contact) as a card, or [a location](DOCS.md#share-location) as plain coordinates (no map loaded, never live).
- [Forward](DOCS.md#forward), search across the whole history, Saved Messages (a chat with yourself).
- [Disappearing messages](DOCS.md#disappearing-messages): a timer per chat (1 hour, 1 day, 1 week), in 1:1 chats and groups, and a [default timer](DOCS.md#default-timer) for new chats.
- [Pinned and archived chats](DOCS.md#pin-archive) and [Mark as unread](DOCS.md#mark-unread), in step on all your devices; [All / Unread / Groups tabs](DOCS.md#chat-filters) above the chat list.
- [Keyboard shortcuts](DOCS.md#keyboard-shortcuts) on computers, and a [text size](DOCS.md#text-size) setting.
- Offline queue: messages wait on the device and go out when the connection is back.
- Message requests: a stranger can send up to 10 messages until you accept.
- [Import WhatsApp / Telegram history](DOCS.md#import); export a chat as .txt or .json.

**Groups**
- [Group chats](DOCS.md#group-chats) for 3 to 10 people, with @mentions and "Delivered N/M" ticks.
- The server can't see groups: the sender's app writes to each member separately.
- [Reply privately](DOCS.md#reply-privately) to a member's message, in the 1:1 chat with them.

**Media & files**
- Photos, [animated GIFs](DOCS.md#gif), voice notes and audio files up to 10 MB, with a per-chat gallery.
- [Short videos](DOCS.md#video): re-encoded on the device to fit the size limit (up to 720p), metadata dropped.
- [Edit a photo before sending](DOCS.md#photo-editor): crop, rotate, and hide a face or a name under a black box.
- [Several photos at once](DOCS.md#albums) (up to 10), shown as an album; [listen to a voice note](DOCS.md#voice-preview) before sending it.
- [Clean up](DOCS.md#clean-up): free a chat's photos, videos, audio or files from this device; the messages stay.
- [Auto clean-up](DOCS.md#auto-clean-up) of files older than 30 or 90 days, and a [storage](DOCS.md#storage) page with the chats that use the most.
- [File sharing](DOCS.md#file-sharing): any other file up to 10 MB.
- [View once](DOCS.md#view-once): a text, photo, video, voice note, audio or file that can be opened one time.
- Each file is encrypted on the device with its own key; see [Media](DOCS.md#media).

**Calls & P2P**
- [Voice calls](DOCS.md#voice-calls); a closed app shows "Incoming call" (a push that says only that) and rings once it is opened.
- [P2P chat](DOCS.md#p2p-chat): an optional device-to-device chat where nothing is saved, with photos, videos, voice notes and files.
- STUN tries a direct path first; an optional Cloudflare TURN relay steps in when there is none.

**Privacy & security**
- End-to-end encryption for text, photos, videos, audio, files, receipts and sync between your devices.
- [Forward secrecy, light version](DOCS.md#rotating-keys): keys rotate daily and old ones are deleted.
- [Safety numbers](DOCS.md#safety-number) to check that nobody swapped a key, with a "verified" mark once compared; in person, [scan the other phone's code](DOCS.md#safety-qr) and cha7 compares for you.
- [App lock](DOCS.md#app-lock): a PIN or Face ID / fingerprint, local data encrypted, and a panic PIN that wipes the device.
- Push notifications carry no content: "New message" or "Incoming call", no name, no text.
- [Hide message previews](DOCS.md#hide-previews) in the chat list, and [hide cha7 in the app switcher](DOCS.md#app-switcher).
- [Link cleaning](DOCS.md#link-cleaning) removes tracking parameters; read receipts can be turned off; photos can stay blurred until tapped.
- Strict Content Security Policy: no third-party scripts, fonts or images.

**Devices & backup**
- One invite link creates the account and connects the new member with whoever invited them.
- [Several devices](DOCS.md#linking-a-device) on one account, linked with a QR code plus a short code.
- [Encrypted backup file](DOCS.md#backup), protected by a passphrase only you know, and a reminder when a single device has none in 30 days.
- [Automatic backups to a folder](DOCS.md#auto-backup) (Chrome, Edge): weekly or daily, encrypted, into a folder you pick, for example one your cloud drive syncs.

**Scripts & AI agents**
- [`cha7 send`](DOCS.md#cli): a command-line program with its own account (a bot, invited like a person), so a script or an agent can message you, end-to-end encrypted, that a job is done or failed: `cha7 send --to me "Backup OK"`, also `--file` and groups.
- [Replies as orders](DOCS.md#cli-listen): `cha7 listen` starts a command (an agent) for each message from the bot's owner, and only for those; the result comes back as a message. The bot says when it starts and stops listening.
- [`cli/SKILL.md`](cli/SKILL.md) tells AI agents how to use it.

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

## Roadmap

In order:

- **Memory: measure.** Heap snapshots in Chrome, Web Inspector on a Mac for
  Safari (the fixes themselves are done, see below).
- **Demo at `/demo`: try the app without an account.** cha7.pages.dev/demo
  runs the real app's screens on made-up data, with no server, no keys and
  no account: a chat list with a few invented contacts and a group, one
  conversation that shows the features (replies, reactions, `*bold*`,
  `||spoilers||`, a checklist, an album, a voice note, a short video, a
  location and a contact card, a pinned message, view once, a disappearing
  timer, the verified tick), the media gallery, the safety-number screen,
  Settings and the app lock screen (any PIN opens it). The visitor can type
  and send; scripted replies come back after a moment. A "Demo: nothing
  leaves this page" bar and a Reset button stay on screen.
  - **Built from the real components,** so it never drifts from the app: a
    separate Vite entry (`demo.html`) swaps the data and network modules
    for in-memory ones by alias (as the CLI does with its stubs):
    `lib/db.ts` becomes a memory store seeded from fixtures, `lib/inbox.ts`
    a fake inbox that answers with scripted messages, push, keys, backup
    and calls become harmless stand-ins. The main app's bundle is
    untouched.
  - **Must never touch a visitor's real cha7:** it is the same origin, so
    the demo build has no IndexedDB, localStorage, service-worker, fetch or
    WebSocket of its own (a build check fails on any), and it registers no
    service worker.
  - **Own media only:** pictures, a voice note and a clip made for the demo
    and bundled (the CSP allows nothing else); no stock photos, no real
    people's names.
  - **Responsive like the app** (it is the app), linked from the start
    page ("Try the demo") and the README.
  - **The start page's hero shows the product, not a mood.** Next to the
    tagline, a phone-sized frame with the demo's chat in it (live on wide
    screens, a still picture on phones and with "reduce motion"), one
    quiet entrance on load, and two actions: "Try the demo" and "How it
    works" (DOCS). On phones the frame goes under the tagline. Built in the
    same change as the demo, from the same components and fixtures, so the
    hero always shows what the app really looks like.
  - Cost: Pages static files only, no Worker requests. About 1.5–2.5 hours
    of agent work, most of it the in-memory store and the fixtures.
- **White paper.** A standalone document: threat model, what the server and
  Cloudflare can and cannot see, the crypto (keys, envelopes, rotating keys,
  groups, media, view once), honest limits, and how it compares to
  Signal/WhatsApp/Telegram on those points.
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

Maybe:

- **`cha7 tui`: chat from the terminal.** A full chat client for people, in
  the spirit of whatscli, built on the `cha7 send` CLI's core (crypto,
  inbox login, sending, groups, keyring). Unlike the bot it is a **linked
  device of your own account**: linked with the QR / link and short code,
  in step with your other devices (sent messages, read state, edits,
  deletes), all contacts and message requests, history on disk with
  search, received files saved to a folder. The app's `batch.ts` on a file
  store instead of IndexedDB, so the logic is shared, not copied. The
  linked-device part is also the base for any later desktop client.
- **Voice calls, phase 3: video.** A camera track in the same connection
  (new call kinds, so older apps refuse it cleanly), camera on/off and
  front/back (`camera=(self)` is already in the Permissions-Policy, for
  scanning a safety number).
- **Deploy to Cloudflare button** in the repo. Cloudflare's button deploys
  Workers only (not Pages) and doesn't fully support monorepos (the
  subfolder must build on its own, but `web/` and `worker/` share
  `shared/`). So it first needs: the web app served as Workers static assets
  from the same Worker (replacing Pages and its Functions prefilter), one
  self-contained build, secrets declared in `.dev.vars.example` (`CERT_KEY`,
  `ADMIN_BOOTSTRAP`, VAPID keys; TURN optional) so the button prompts for
  them, and Durable Object bindings with default names. A big change to how
  cha7 is hosted.

Done from this list:

- **Voice calls, phase 2: ringing when the app is closed**: built; see
  [Voice calls](DOCS.md#voice-calls), [how it works](DOCS.md#call-ring)
  and its [limits](DOCS.md#limits-voice-calls). As planned: the push
  payload (RFC 8291) says only `{"t":"call"}`. The caller's app marks the
  send as a call (the server can't read envelopes) and the inbox takes
  that only from an accepted contact, 4 times a minute. A call now rings
  until it is 60 s old, wherever it arrives, and the caller waits 75 s; a
  call that arrives later shows as missed instead of being dropped.
- **PIN tries: a per-unlock token**: built; see
  [the unlock token](DOCS.md#lock-token) and
  [Known limits › App lock](DOCS.md#limits-app-lock). Every right PIN
  replaces the token, and a request with an older one is counted without
  the PIN being looked at. The token turns only once the device confirmed
  it saved the new one, so a crash in between locks nobody out. What stays:
  a copy made since the last PIN unlock still has the tries that are left.
- **Read cap: a budget per sender**: built; see
  [the Free plan](DOCS.md#sender-budget) and
  [Known limits](DOCS.md#limits-read-cap). Each sender gets 10% of an
  inbox's daily reads (an admin setting), then 429 until midnight UTC;
  blocked senders cost no row. The count is sampled, so it costs a few
  writes a day and survives the inbox sleeping; ten members together can
  still pause an inbox.

- **`cha7 send`** (command-line sender, and replies as orders): built; see
  [Command line](DOCS.md#cli) and [`cli/README.md`](cli/README.md). As
  planned, plus: the bot joins groups its owner puts it in, `cha7 read`
  prints the owner's messages for a script that only wants to look, and the
  owner can send `/status` and `/stop` to a running `cha7 listen`.
- **Memory pass**: built; see [Memory on phones](DOCS.md#memory). Photo
  canvases are freed right after encoding, Safari skips the WebP attempt,
  and a few other leaks are closed. Measuring is still open (above).
- **App lock + panic PIN**: built; see [App lock](DOCS.md#app-lock),
  [how it works](DOCS.md#app-lock-protocol) and its
  [limits](DOCS.md#limits-app-lock). Different from the plan in two ways:
  Face ID / fingerprint (a passkey) unlocks next to the server-checked PIN,
  and the panic PIN is a second proof the inbox checks, not a stored token.
- **Rotating keys (forward secrecy, light version)**: built; see
  [Rotating keys](DOCS.md#rotating-keys) and [Known limits](DOCS.md#known-limits). Different from the plan in
  three ways: keys rotate daily and come from a one-way chain shared by the
  account's devices (nothing to sync, rotation also while offline), contacts
  learn each other's key from the messages themselves (the server is asked
  only for a first message), and old envelopes are not read during the
  change-over (every device reloads once).
- **P2P chat** (nothing saved): built; see [Features](DOCS.md#p2p-chat). Photos, voice notes and
  files in it: built.
- **Voice calls, phase 1** (both apps open): built; see
  [Features](DOCS.md#voice-calls).
- **TURN relay for P2P chat**: built. STUN tries a direct path first; when
  none exists, Cloudflare Realtime TURN relays the encrypted traffic, with
  short-lived credentials the Worker hands to members (`/api/turn`). Needs
  the Worker secrets `TURN_KEY_ID` and `TURN_KEY_API_TOKEN` (see [Deploy](DOCS.md#deploy)).
- **P2P chat "relay only"**: built; see
  [Known limits › P2P chat](DOCS.md#limits-p2p-chat).

## Self-hosting

You need a Cloudflare account (the Free plan is enough), Node.js and
`wrangler`. In short:

1. Set the Worker secrets once with `wrangler secret put`: `CERT_KEY`,
   `ADMIN_BOOTSTRAP`, `VAPID_PRIVATE_JWK` (optional, for the P2P relay:
   `TURN_KEY_ID` and `TURN_KEY_API_TOKEN`).
2. Deploy the Worker: `cd worker && npx wrangler deploy`. It must stay named
   `cha7-inbox`.
3. Build and deploy the app to Pages:
   `cd web && npm run build && npx wrangler pages deploy dist --project-name cha7 --branch main`.

Details: [Deploy](DOCS.md#deploy).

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
