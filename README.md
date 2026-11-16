# cha7

Private, invite-only, end-to-end encrypted 1:1 text messenger for the browser.
Cloudflare Pages (`cha7`, client) + a Worker (`cha7-inbox`) holding one
Durable Object inbox per user. The server only ever stores signed ciphertext
and deletes it once the recipient acknowledges it (30 days if never delivered).

**Status: Phase 0 (skeleton, local only, not deployed).** Messages are
signed but NOT encrypted yet, and there is no invite gate. Do not deploy.

## Layout

| Path | What |
|---|---|
| `shared/` | Wire protocol: envelope, canonical signing bytes, limits, validation. Plain TS. |
| `worker/` | Worker `cha7-inbox`: `InboxDO` (SQLite, WebSocket hibernation, auth, store/deliver/ack, retention alarm). No public URL. |
| `web/` | Svelte 5 + Vite client, `functions/inbox/[[path]].ts` proxy to the DO, `public/_headers` (CSP), `public/_routes.json`. |
| `scripts/smoke.ts` | End-to-end test against local dev servers. |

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
cp worker/.dev.vars.example worker/.dev.vars
npm run dev:worker          # terminal 1: Worker on 8787
npm run pages -w web        # terminal 2: build + Pages dev on 8788
BASE=http://127.0.0.1:8788 npm run smoke
```

Open http://127.0.0.1:8788 in two tabs (not duplicated tabs: each tab gets its
own throwaway identity), paste one tab's key into the other, chat.
For UI work with hot reload, also run `npm run dev -w web` (5173, proxies /inbox).

`npm run check` type-checks everything.

## Deploy order (from Phase 1)

Worker first (`cd worker && npx wrangler deploy`), then Pages
(`wrangler pages deploy web/dist --project-name cha7 --branch main`).
