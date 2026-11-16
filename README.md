# cha7

Private, invite-only, end-to-end encrypted 1:1 text messenger for the browser.
Cloudflare Pages (`cha7`, client) + a Worker (`cha7-inbox`) holding one
Durable Object inbox per user. The server only ever stores signed ciphertext
and deletes it once the recipient acknowledges it (30 days if never delivered).

**Status: Phase 1, deployed at https://cha7.pages.dev.** Invite-only
membership, identities, passphrase backup, installable app. Messages are
signed but **NOT encrypted yet** (Phase 3). Contacts come in Phase 2.

## Layout

| Path | What |
|---|---|
| `shared/` | Wire protocol: envelope, canonical signing bytes, limits, validation. Plain TS. |
| `worker/` | Worker `cha7-inbox`: `InboxDO` (one per member: WebSocket hibernation, auth, store/deliver/ack, retention alarm) and `RegistryDO` (single: admin, invites, members, certificates). No public URL. |
| `web/` | Svelte 5 + Vite client (PWA), Functions `inbox/[[path]].ts` and `api/[[path]].ts` proxying to the DOs, `public/_headers` (CSP), `public/_routes.json`, `public/sw.js`. |
| `scripts/smoke.ts` | End-to-end test against local dev servers (36 checks). |
| `scripts/icons.ts` | Renders the PNG app icons. |

## Membership (Phase 1)

- **Admin bootstrap:** Worker secret `ADMIN_BOOTSTRAP`, one-shot. Opening
  `https://cha7.pages.dev/#admin=<secret>` creates the admin account. After
  first use it is dead (unless `DEV_MODE=1`, local only).
- **Invites:** the admin's browser makes a random token, sends only its
  SHA-256 (signed by the admin key) to `/api/invite`. Link `#invite=<token>`,
  single use, 7 days. Redemption is signed by the new key, so it is bound to it.
- **Membership certificate:** `HMAC-SHA256(CERT_KEY, cha7-cert-v1|pub)`, sent
  as header `Cha7-Member` on every `/send`. Inboxes only exist (accept a
  socket, store mail) after the registry activates them.
- **Identity:** one 32-byte seed in IndexedDB. Ed25519 for signing; X25519
  (Phase 3) is derived from it. Backup = scrypt(N=2^17) + XChaCha20-Poly1305
  file with the header as associated data.
- **Fragments** (`#invite=`, `#admin=`, `#c=`) are read once and wiped from
  the address bar; they never reach the server.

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

`npm run check` type-checks everything.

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
