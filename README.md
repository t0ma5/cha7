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
- [Reactions](DOCS.md#reactions), `*bold*` / `_italic_` / `~strike~` formatting, clickable links.
- [Forward](DOCS.md#forward), search across the whole history, Saved Messages (a chat with yourself).
- Offline queue: messages wait on the device and go out when the connection is back.
- Message requests: a stranger can send up to 10 messages until you accept.
- [Import WhatsApp / Telegram history](DOCS.md#import); export a chat as .txt or .json.

**Groups**
- [Group chats](DOCS.md#group-chats) for 3 to 10 people, with @mentions and "Delivered N/M" ticks.
- The server can't see groups: the sender's app writes to each member separately.

**Media & files**
- Photos, voice notes and audio files up to 10 MB, with a per-chat gallery.
- [File sharing](DOCS.md#file-sharing): any other file up to 10 MB.
- [View once](DOCS.md#view-once): a text, photo, voice note, audio or file that can be opened one time.
- Each file is encrypted on the device with its own key; see [Media](DOCS.md#media).

**Calls & P2P**
- [Voice calls](DOCS.md#voice-calls) (phase 1: both people have cha7 open).
- [P2P chat](DOCS.md#p2p-chat): an optional device-to-device chat where nothing is saved, with photos, voice notes and files.
- STUN tries a direct path first; an optional Cloudflare TURN relay steps in when there is none.

**Privacy & security**
- End-to-end encryption for text, photos, audio, files, receipts and sync between your devices.
- [Forward secrecy, light version](DOCS.md#rotating-keys): keys rotate daily and old ones are deleted.
- [Safety numbers](DOCS.md#safety-number) to check that nobody swapped a key.
- Push notifications carry no content: "New message", no name, no text.
- [Link cleaning](DOCS.md#link-cleaning) removes tracking parameters; read receipts can be turned off; photos can stay blurred until tapped.
- Strict Content Security Policy: no third-party scripts, fonts or images.

**Devices & backup**
- One invite link creates the account and connects the new member with whoever invited them.
- [Several devices](DOCS.md#linking-a-device) on one account, linked with a QR code plus a short code.
- [Encrypted backup file](DOCS.md#backup), protected by a passphrase only you know.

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
- **Built for the free plan.** Live chats write nothing to the database, and junk requests never wake a Durable Object. See [Staying within the Cloudflare Free plan](DOCS.md#staying-within-the-cloudflare-free-plan).
- **Honest about limits.** The server still sees who talks to whom and when. See [Known limits](DOCS.md#known-limits).

## Roadmap

In order:

- **Memory pass.** Free photo canvases right after encoding (iOS Safari has a
  hard limit on total canvas memory), skip the WebP attempt where the browser
  can't encode it (Safari: every photo is encoded twice today), then measure:
  heap snapshots in Chrome, Web Inspector on a Mac for Safari.
- **App lock + panic PIN.** cha7 has no app lock today: anyone holding an
  unlocked phone or computer can open it. Off by default; set up in
  Settings › General › Privacy (set, change or remove the PIN; auto-lock
  after a chosen time).
  - A random database key encrypts the sensitive parts of the local data
    (message text, media, contact names, the account seed and key chain);
    ids, times and peer keys stay readable so paging keeps working. The PIN
    unlocks that key.
  - The PIN is checked with the server's help: the device's inbox holds half
    of the key and counts wrong tries; after 10 it deletes its half and the
    data can't be opened. A short PIN is then safe even if someone copies
    the device's data. Unlocking needs the network.
  - While locked the app stays disconnected; push stays contentless.
  - A second "panic" PIN wipes this device, throws away all its keys at once
    (messages still waiting on the server can never be opened after that)
    and forgets the device on the server, as Forget device does, using a
    one-time token registered when the panic PIN is set.
- **Voice calls, phase 2: ringing when the app is closed.** A Web Push
  message with an encrypted payload (RFC 8291; today's push is a contentless
  wake-up) that carries only "Incoming call", no name and no key: the
  service worker shows it, a tap opens the app, and the call is answered
  there if it is still ringing (the call payload then has to wait longer
  than today's 60 s, and the caller has to ring longer). Not for Brave on
  Android (no push), and iPhone only with the app on the Home Screen.
- **White paper.** A standalone document: threat model, what the server and
  Cloudflare can and cannot see, the crypto (keys, envelopes, rotating keys,
  groups, media, view once), honest limits, and how it compares to
  Signal/WhatsApp/Telegram on those points.

Maybe:

- **Voice calls, phase 3: video.** A camera track in the same connection
  (new call kinds, so older apps refuse it cleanly), camera on/off and
  front/back, `camera=(self)` in the Permissions-Policy.
- **Deploy to Cloudflare button** in the repo. Cloudflare's button deploys
  Workers only (not Pages) and doesn't fully support monorepos (the
  subfolder must build on its own, but `web/` and `worker/` share
  `shared/`). So it first needs: the web app served as Workers static assets
  from the same Worker (replacing Pages and its Functions prefilter), one
  self-contained build, secrets declared in `.dev.vars.example` (`CERT_KEY`,
  `ADMIN_BOOTSTRAP`, VAPID keys; TURN optional) so the button prompts for
  them, and Durable Object bindings with default names. A big change to how
  cha7 is hosted.
- **Sealed sender (metadata).** Cloudflare and the inbox server see which
  key sends to which key, and when. Hiding `from` from the server would fix
  that, but the server uses it today for rate limits, blocks, the stranger
  cap and membership checks: all of those need new designs first.

Done from this list:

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

Unit tests are in `scripts/*-test.ts` (`npm run test:*`); the end-to-end
smoke test is `npm run smoke` against local dev servers. How to run it all
locally: [Development](DOCS.md#development). File map:
[Repository](DOCS.md#repository).

## License

cha7 is free software under the **GNU Affero General Public License v3.0
only** (`AGPL-3.0-only`, full text in `LICENSE`). Anyone may use, study,
change and host it; whoever runs a modified version for other people,
including as a website or server, must offer those users the source of that
version. For an encrypted messenger that matters: anyone can check what the
code they talk through actually does.

Bundled third-party code (noble crypto, Svelte, qrcode-generator, Mediabunny,
the Inter font, Font Awesome icons) keeps its own licenses: see
`THIRD_PARTY_NOTICES.md`.
