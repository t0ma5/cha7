# cha7

Private, invite-only, end-to-end encrypted 1:1 text messenger for the browser.
Cloudflare Pages (`cha7`, client) + a Worker (`cha7-inbox`) holding one
Durable Object inbox per user. The server only ever stores signed ciphertext
and deletes it once the recipient acknowledges it (30 days if never delivered).

**Status: Phase 5 (beta complete), deployed at https://cha7.pages.dev.** Invite-only
membership, identities, passphrase backup, installable app, contacts with
message requests and blocking, local chat history, end-to-end encryption,
delivered/read ticks, offline send queue (messages and receipts), opt-in
notifications, swipe actions (edit mine, quote theirs, delete for me), paged
local history, per-chat drafts, grouped messages, undo delete, whole-history
in-chat search (Ctrl/Cmd+F), multi-select copy/delete, per-chat scroll memory,
chat-list filter, pin/mute, badge count, and local chat export/clear.
No forward secrecy yet (static keys).

## Layout

| Path | What |
|---|---|
| `shared/` | Wire protocol: envelope, canonical signing bytes, limits, validation. Plain TS. |
| `worker/` | Worker `cha7-inbox`: `InboxDO` (one per member: WebSocket hibernation, auth, store/deliver/ack, retention alarm) and `RegistryDO` (single: admin, invites, members, certificates). No public URL. |
| `web/` | Svelte 5 + Vite client (PWA), Functions `inbox/[[path]].ts` and `api/[[path]].ts` proxying to the DOs, `public/_headers` (CSP), `public/_routes.json`, `public/sw.js`. |
| `scripts/smoke.ts` | End-to-end test against local dev servers (43 checks). |
| `scripts/hibernation.ts` | Production check that an idle socket still receives (consumes an invite). |
| `scripts/icons.ts` | Renders the PNG app icons. |

## Landing page

The plain home URL (no invite or device link in the fragment) is a small
promo page: the circle logo, a one-line pitch, a **Restore identity**
box (backup file + passphrase), then "What is cha7?", eight key features, how
to join (ask a member for an invite link) and a link to the source on GitHub
(`t0ma5/cha7`, private for now). Invite and device links show only the logo
and their own box. Everything is self-hosted (no external fonts, images or
scripts; the CSP allows none). Screenshots come later, when the UX settles.
Code: `web/src/components/Welcome.svelte`.

## Membership (Phase 1)

- **Admin bootstrap:** Worker secret `ADMIN_BOOTSTRAP`, one-shot. Opening
  `https://cha7.pages.dev/#admin=<secret>` creates the admin account. After
  first use it is dead (unless `DEV_MODE=1`, local only).
- **Invites:** any member's browser makes a random token, sends only its
  SHA-256 (signed by the member key) to `/api/invite`. Single use, 7 days.
  Redemption is signed by the new key, so it is bound to it. Members can have
  3 open invites and create 5 a day; the admin has no per-person limit (100
  open in total). Me › Invite.
- **One link onboarding:** the link is `#invite=<token>&c=<pub>.<name>`, so
  it also carries the inviter's contact (a link without it is refused). After
  joining, the new member's app adds the inviter and sends an
  E2EE `hello` with `inviteProof(token)` = SHA-256(`cha7-invite-proof-v1:` +
  token). The inviter's app kept that proof when it made the invite (kv
  `myInvites`, this device only) and, on a match, adds the newcomer as a
  contact ("Joined with your invite") instead of a message request. Each proof
  works once. The server stores SHA-256(token), a different value, so it
  can't forge a hello; a hello without a matching proof is dropped. The new
  member lands in the chat with the inviter; the backup is asked for by the
  yellow card, not a blocking screen.
- **Who invited whom:** the registry stores `invites.created_by` and
  `members.invited_by`. Me › Admin › Members shows "invited by …" for each
  member, so the admin can trace and remove unknown accounts and whoever
  brought them in. A stolen invite link still lets one stranger in (as
  before); the real invitee's link then fails, which shows the theft.
- **Membership certificate:** `HMAC-SHA256(CERT_KEY, cha7-cert-v1|pub)`, sent
  as header `Cha7-Member` on every `/send`. Inboxes only exist (accept a
  socket, store mail) after the registry activates them.
- **Identity:** one 32-byte seed in IndexedDB. Ed25519 for signing; X25519
  (Phase 3) is derived from it. Backup = scrypt(N=2^17) + XChaCha20-Poly1305
  file with the header as associated data.
- **Fragments** (`#invite=`, `#admin=`, `#c=`) are read once and wiped from
  the address bar; they never reach the server.

## Contacts (Phase 2)

- The client keeps contacts and history in IndexedDB (`contacts`,
  `messages`) and is the source of truth. On every connect it sends
  `{t:"contacts", accepted, blocked}`; single changes go as
  `{t:"contact", pub, state}` (`null` = back to stranger).
- The inbox applies the list on arrival: accepted -> delivered, blocked ->
  dropped, stranger -> delivered as a request, at most 10 messages until
  accepted (500 strangers tracked). The sender always gets 202.
- Adding someone from their link, or replying to a request, accepts them.
- Payloads: `{t:"text", text, name}` and `{t:"receipt", kind, ids}`.
- Safety number: SHA-512 of both keys -> 60 digits, same on both sides.

## Encryption (Phase 3, protocol v2)

- Pair key = HKDF-SHA256(X25519(my secret, their public), info =
  `cha7-pairkey-v2` + both Ed25519 keys sorted). X25519 keys are derived from
  the Ed25519 identity keys. Same key both ways.
- `ct` = XChaCha20-Poly1305(pair key, envelope nonce, AD =
  `cha7-aead-v2 | v | id | from | to | ts`). AD blocks reflection and moving
  ciphertext between envelopes. Envelope signature covers `ct` too.
- v1 (plaintext) envelopes are refused by the server and client.
- Receipts are encrypted envelopes too. Only sent to accepted contacts.
  "Read" only when the chat is open and the tab is visible.
- Not yet: forward secrecy (double ratchet), so a stolen identity key
  decrypts captured traffic. `npm run test:e2e` covers the crypto.

## Offline and notifications (Phase 4)

- Every outgoing message enters a persistent outbox (IndexedDB `kv/outbox`)
  first. It is flushed oldest first on send, on reconnect, on `online` and
  when the tab becomes visible. Network/5xx/429 errors keep it queued (🕓);
  other 4xx mark it failed with a retry button.
- Notifications are opt-in (Me → Settings) and only fire while the app is
  open but hidden. Default body is "New message"; text preview is a separate
  opt-in because notifications show on the lock screen. No push server, so
  nothing arrives while the app is fully closed.

## Hardening (Phase 5)

- Admin (Me -> Admin): member list and removal. Members can delete their own
  account (Me -> Settings). Both wipe the server inbox (`deleteAll`), close
  its sockets with code 4001 and tombstone the key (no rejoin). Inboxes ask
  the registry whether a sender is still a member (cached 2 min), so a
  removed member's certificate stops working. The admin can't be deleted.
- Signed registry actions (`invite`, `members`, `remove`, `delete`) carry the
  action name in the signature and a single-use nonce.
- Limits per recipient inbox: 60 messages/min per sender, 1000 stored per
  sender, 10000 stored total (429, the client's outbox retries later and
  keeps sending to other contacts).
- Inboxes create their tables only on activation, so requests to random keys
  leave no stored Durable Object behind.
- Backups now include contacts and blocks (history optional), so a restore
  doesn't wipe the server's block list. Client keeps a 32-day seen-id store
  (replays), orders received messages by arrival time, freezes contact names
  after acceptance, and never shows a stranger's text in a notification.
- Reviewed by a separate model pass (no Critical/High; Medium/Low fixed).
  Tests: `npm run smoke` (61 checks), `npm run test:e2e`, `node scripts/backup-test.ts`.

## Media, replies, edits, deletes

- Photos (shrunk to 1600 px, re-encoded WebP/JPEG, metadata dropped) and
  audio (voice notes via MediaRecorder, or mp3/m4a/ogg/wav/... files), max
  10 MB. Pick, paste, or drag & drop; preview + caption before sending.
- Each file gets a fresh random key and nonce prefix; it is encrypted in
  1.5 MB chunks, at most 7 (XChaCha20-Poly1305, AD = blob id | index | count) and
  uploaded to the recipient's InboxDO (`PUT /inbox/<to>/blob/<id>/<i>?n=`,
  signed by the sender, membership checked, blocked senders dropped).
  Only the owner can download (`GET`, signed). The key travels only inside
  the E2EE message. Chunks are deleted after the owner has the file
  (`blobdone`), on block, or after 30 days. Quotas per inbox: 50 MB per
  sender, 200 MB total, 120 chunks/min per sender.
- Payload types: `text` (+ `reply` quote), `media`, `edit`, `delete`,
  `receipt`. Media mime types are allow-listed (no HTML/SVG blobs).
- Edit own messages within 15 min, delete for everyone within 2 days
  (both checked on both sides), delete for me any time. Delete for everyone
  only asks the other app to hide the message.
- CSP allows `blob:` for img/media; Permissions-Policy allows the microphone
  for this site only.

### Audio size

- **Voice notes:** recorded mono at 24 kbps (Opus in WebM on Chrome, Edge and
  Firefox; AAC in MP4 on Safari), about 180 KB a minute. The browser's echo
  cancelling, noise suppression and automatic gain clean the signal first,
  which also helps the codec. Code: `web/src/lib/recorder.ts`.
- **Attached audio files** over 1 MB, and uncompressed or lossless files
  (wav, aiff, flac) of any size, are re-encoded to Opus in WebM before
  encryption: 64 kbps stereo, 40 kbps mono, 48 kHz. A 3-minute song goes
  from about 5 MB (mp3) or 30 MB (wav) to about 1.4 MB, so long recordings fit
  under the 10 MB cap. Tags (artist, cover art, comments) are dropped.
  A progress line shows while it runs.
- It runs **only in the sender's browser**: the open-source
  [Mediabunny](https://mediabunny.dev) library (MPL-2.0, bundled with the
  app, no service, no network) reads the file and drives the browser's own
  WebCodecs decoder and Opus encoder. The plain audio never leaves the device;
  the CSP (`connect-src 'self'`) would block any other host anyway. The code
  (`web/src/lib/transcode.ts` + `transcode-opus.ts`, about 130 KB gzipped) is
  loaded only the first time a big audio file is attached.
- Falls back to sending the file unchanged when the browser has no WebCodecs
  Opus encoder, the format can't be read, it's over an hour, or the result
  wouldn't be at least 10% smaller.

### Privacy in the chat

- Photos stay **blurred** in the chat and the gallery until tapped; the
  full-screen viewer shows them sharp (and keeps a Save button).
- Audio has **no save button**, and the browser player's own download item is
  turned off (`controlslist="nodownload"`). This stops casual saving, not a
  screenshot or screen recording.

### Chat header

- **Tap the contact's name** for the chat menu: name on this device (field +
  Save), Mute / Pin to top, Export .txt / .json, then Clear history · Delete
  chat · Block on one line (clear and delete ask once more), and last the
  **safety number** to compare with the other person.
- **Image button** (top right): opens Photos, audio & links directly.
- Esc closes whichever is open.

### Media gallery and jump to date

- **Photos, audio & links** (image button in the chat header): every photo,
  audio and web link of the chat from the whole local history, newest first.
  Photos in a grid, audio in a list (with size), links in a list, each with
  its date. Tap a photo for the viewer,
  play audio in place, or "In chat" to scroll to the message (older pages are
  loaded until it's on screen). IndexedDB cursor walks (`listMedia`, `listWithLinks`).
- **Jump to date:** the calendar button next to search, or tapping a date
  separator, opens the browser's date picker. Older history pages in until the
  chosen day is loaded, then the chat scrolls to its first message. A day
  without messages shows the next day that has some.

## Several devices, push, icons

- **Devices (same account key):** each device has a random id (`d` in the
  WS URL). The inbox keeps a message until every known device acked it
  (`acks` table; files: `blob_done`). Devices not seen for 30 days are
  forgotten; Me -> Devices can forget one (it does not lock it out: every
  device holds the key).
- **Linking:** the old device encrypts account + contacts + text history
  with a fresh key, uploads it to a 10-minute registry "link drop"
  (`/api/linkput`, signed by a member; `/api/linkget`, the 128-bit id is the
  secret) and shows `#link=<id>.<key>` as QR. The key never reaches the server.
- **Self-sync:** with more than one device, every send/edit/delete/read/
  contact change also goes to my own inbox as an encrypted `sync` payload
  (accepted only from my own key). Media for my other devices is uploaded to
  my own inbox too. The server merges (never replaces) accept/block lists.
- **Web Push:** one endpoint per device (frame `push`), only real push
  services allowed. Messages marked `Cha7-Push: 1` (texts/media; not
  receipts or sync) wake devices without an open socket, at most every 15 s.
  The push has no payload; the service worker shows "New message". VAPID
  (ES256) public key in `wrangler.jsonc`, private key = secret
  `VAPID_PRIVATE_JWK`. iPhone: only for the installed app (iOS 16.4+).
- **Icons:** Font Awesome Free, generated from the official zip by
  `python -I scripts/icons-fa.py <zip>` into `web/src/lib/fa.ts`
  (SVG paths, CSP-safe), rendered by `Icon.svelte`.

## Reliability notes

- A received message and its "seen" marker are written in one IndexedDB
  transaction; only then is it acked. A storage failure means no ack, so the
  server delivers it again.
- Messages of a type this app doesn't know (sent by a newer app) are not
  acked: they wait on the server and the app asks to be reloaded. Garbage
  (bad signature, undecryptable, broken payload) is still acked and dropped.
- The outbox is updated in a single IndexedDB transaction, so several tabs
  can't lose each other's queued messages.
- Devices with an open socket are never dropped as stale; "forget device"
  closes its socket (code 4002) and its acks stop counting.
- User-entered keys (contact links, manual add, backup restore) are turned
  into their canonical base64url spelling.

## Staying in the Free plan

Free plan per day: 100k Workers requests (Pages Functions count), 100k
Durable Object requests, 5M SQL rows read, 100k rows written. `scripts/load.ts` plays a chat (2 members, one with an offline second
device, receipts and self-sync) and sums the rows the dev meter logs
(`[meter]` lines, `DEV_MODE=1` only). Cost before hold-and-forward: about 3 rows read and 3
rows written per envelope (a chat message with its receipt and sync copy is
3-5 envelopes). What keeps it there: acks touch only the acked message; one
device = no ack table; counts, owner, membership and rate limits live in
memory; schema checked with one KV read per wake; deliveries in insert order
(no extra index); contact lists only write on change; cleanup queries indexed.

**Usage estimate (Free plan):**

Hold-and-forward: when every device of the receiving inbox is connected, the
server pushes the envelope live and holds the sender's request up to 1.5 s
for the acks. All acked = **nothing is written**. Otherwise it is stored (one
row, no hidden rowid) and only then does the sender get its 202, so nothing
can be lost.

**Saving requests** (requests are what runs out first):

- **Sync copies over the open socket.** With several devices, everything I
  do (a sent message, "read", an edit) is copied to my own inbox for my other
  devices. That copy goes as a `self` frame over the WebSocket the app
  already has open (20 frames = 1 request) instead of a POST (1 Workers + 1
  DO request). The inbox answers `sent` with a status, delivers to my other
  devices only (never back to the sender) and stores it if one is offline.
  No answer within 5 s: the app falls back to HTTP.
- **Batches.** `POST /inbox/<to>/send` takes one envelope or an array of up to
  16 from the same sender (answer `{"s": [202, ...]}`), so a backlog after
  being offline, or a receipt together with a reply, is one request. The
  outbox sends neighbouring items for the same inbox together, in order.
- **Receipts wait 3 s** (was 0.4 s): a burst of messages gets one receipt,
  "delivered" turns into "read" before it leaves if the chat is open, and a
  reply sent in the meantime takes the waiting receipts along in its POST.
- **Fewer reconnects.** Keepalive ping every 50 s (was 30; Cloudflare closes
  idle sockets after ~100 s). A dropped socket is not reconnected while the
  browser is offline, or while the page is hidden unless background pop-ups
  are on (Web Push covers closed apps); becoming visible or online reconnects
  at once.

Measured with `scripts/load.ts`, which sends the way the app does (2026-11-18):

| per chat message (a conversation) | receiver online | receiver has an offline device |
|---|---|---|
| Workers requests | **1.02** (was 2.0) | **1.02** (was 3.0) |
| Durable Object requests | **1.12** (was 2.1) | **1.17** (was 3.15) |
| SQL rows written | 0 | ~4.0 |
| SQL rows read | ~2.0 | ~5.5 |

| Free plan daily limit | ≈ chat messages/day |
|---|---|
| 100,000 Workers requests | ~98,000 in conversations; ~50,000 if every message is read alone and never answered |
| 100,000 Durable Object requests | ~85,000; ~48,000 in the same worst case |
| 100,000 rows written | no limit while receivers are online; **~25,000 if every receiver has a device offline** |
| 5,000,000 rows read | ~900,000+ |

So the first ceiling is now **rows written (~25,000/day) when receivers keep
a device offline**, otherwise **requests at ~50,000–98,000/day**. Fixed
costs come on top: each app open or reconnect is 1 Workers + 1 DO request
and ~11 rows; photos and audio cost 1 request and 1 row per 1.5 MB chunk each
way. Going over a limit makes requests fail until 00:00 UTC; it never costs
money on the Free plan.

```bash
BASE=http://127.0.0.1:8790 WORKER_LOG=<path to wrangler dev log> node scripts/load.ts 25 online   # or: offline
```

## Protocol (Phase 0)

- Identity = Ed25519 key. Public key (base64url) is the inbox id.
- `GET /inbox/<pub>/ws?ts&n&s` — owner connects. `s` signs
  `cha7-auth-v1 | inbox | Origin | ts | n`; `n` is single-use, `ts` within 2 min.
- `POST /inbox/<to>/send` — anyone posts a signed envelope
  `{v,id,from,to,ts,nonce,ct,sig}`; signature (`cha7-msg-v1`) covers every field
  including `to`. Duplicate `(from,id)` is answered 202 and not redelivered.
- Server pushes `{t:"msgs",envs}`; client replies `{t:"ack",keys}` and the
  messages are deleted. `ping` → `pong` without waking the DO.

## Local development

```bash
npm install
cp worker/.dev.vars.example worker/.dev.vars   # local-only secrets, DEV_MODE=1
npm run dev:worker          # terminal 1: Worker on 8787
npm run pages -w web        # terminal 2: build + Pages dev on 8788
BASE=http://127.0.0.1:8788 npm run smoke
```

Admin: open `http://127.0.0.1:8788/#admin=local-dev-bootstrap-secret-0001`.
Second user: open the invite link on `http://localhost:8788` (a different
origin, so separate storage).
For UI work with hot reload, also run `npm run dev -w web` (5173, proxies /inbox).

`npm run check` type-checks everything. `npm run test:swipe`, `test:text`,
`test:group`, `test:export` and `test:outbox` run the pure-node unit tests.

## Deploy

Worker first, then Pages:

```bash
cd worker && npx wrangler deploy
cd ../web && npm run build && npx wrangler pages deploy dist --project-name cha7 --branch main
```

Secrets (`CERT_KEY`, `ADMIN_BOOTSTRAP`) are set once with
`wrangler secret put` / `--secrets-file`. Rotating `CERT_KEY` invalidates
every member's certificate. The Worker must stay named `cha7-inbox`:
Durable Object data is tied to the script name.

## License

cha7 is free software under the **GNU Affero General Public License v3.0
only** (`AGPL-3.0-only`, full text in `LICENSE`). Anyone may use, study,
change and host it; whoever runs a modified version for other people,
including as a website or server, must offer those users the source of that
version. For an encrypted messenger that matters: anyone can check what the
code they talk through actually does. The landing page links to the source.

Bundled third-party code (noble crypto, Svelte, qrcode-generator, Mediabunny,
the Inter font, Font Awesome icons) keeps its own licenses: see
`THIRD_PARTY_NOTICES.md`.
