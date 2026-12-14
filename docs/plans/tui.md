# cha7 tui: linked-device terminal client (Fable plan, 14.12.26)

Not approved for building. Nothing was run.

## Architecture
- Run the real `Chats` class (web/src/lib/chats.svelte.ts) headless in Node; no second controller.
- Build: cli/build-tui.mjs, an esbuild plugin compiling `*.svelte.ts` with svelte/compiler
  `compileModule`. Runes work outside components; one `$effect.root` in cli/src/tui/bridge.svelte.ts
  drives repaints.
- New web/src/lib/env.ts `{ origin, online(), hidden(), WebSocket, fetch }`, about 15 call sites
  (inbox.ts, clock.ts, link.ts, media.ts, chats.svelte.ts).
- Split db.ts: types and pure helpers go to dbtypes.ts.
- Node db (cli/src/tui/db.ts, swapped in at bundle time):
  - `node:sqlite` (no native build; Windows ARM64; Node >= 22.13);
  - `batchTx` = BEGIN / read needs / planBatch / write / COMMIT;
  - rows sealed with lockcrypto.ts under a random db key;
  - media stored as files.
- fake-indexeddb only in tests, as the conformance reference.
- Stubs: p2p, call, groupcall, push, notify, update, voicerec, passkey, the canvas half of media.ts
  (split into mediawire.ts / mediaimage.ts).
- Fallback if the headless compile fails: extract chatcore.ts from chats.svelte.ts.

## Linking
- `cha7 tui link <url>` plus the 8-char code; `fetchLink` with a file-backed LinkStore.
- scrypt via `node:crypto` with maxmem raised.
- The step after the download is shared with Welcome.svelte (next to `applyRestored`).
- Profile directory `~/.cha7/tui-<profile>/`:
  - account.json in the state.ts format (seed, certificate, device id, db key);
  - db.sqlite;
  - files/;
  - optional vault passphrase;
  - a lock file.
- Forget:
  - `forgotten` (signed proof): wipe everything except saved files;
  - unproven 4003: stop, wipe nothing;
  - 4001: "Account removed";
  - `cha7 tui unlink`: local wipe.

## UI
- Own renderer, about 700-900 lines: alternate screen, three panes, line-diff repaint, readline
  keypresses, bracketed paste, Intl.Segmenter plus a width table.
- Windows Terminal (VT, sixel since 1.22); conhost gets text only.
- Not Ink (React, flicker), not blessed (unmaintained), not terminal-kit (heavy).

## Phases (agent hours, padded; the live-only rework adds to these, see Server cost › 5)
- P0 headless core (env.ts, dbtypes, SQLite db, build, stubs, live-only on the server): 52-72.
- P1 MVP (link/unlock/forget, list, chat, text, receipts and read state, sync, outbox, waits,
  device name "cha7 TUI on <OS>", gap line, state catch-up): 45-65.
- P2 groups, replies, reactions, edits, deletes, requests, timers, message catch-up: 30-45.
- P3 files and photos:
  - `/file <path>`;
  - received files saved to files/<chat>/;
  - one inline image protocol, else "o to open";
  - voice played through the system player;
  - files for a live asker.

  23-34.
- P4 search, bell, device renaming, `cha7 tui sync` and `resync`, docs: 16-27.
- Total 165-240 (P0+P1 only: 100-135).
- Never: calls, P2P, passkeys, backups.
- Cut: voice recording, view-once, image shrinking, multi-protocol images, OS notifications.

## Server cost (reworked 14.12.26: "live-only" TUI; read from the code, nothing run)

### 1. How it works today
- Envelopes are addressed to the account, not to a device. One InboxDO per account key. One
  envelope is sealed once, to the account's rotating key; every device of mine can open it.
- Senders know nothing about my devices. The fan-out to devices is done by my inbox alone.
- A device is a row in `devices` (made on its first connect, id in the WS URL as `d`).
- `holdThenStore` (worker/src/inbox.ts): the envelope goes live to the connected devices and the
  sender's request waits up to 1.5 s (0.5 s for a hidden one) for their acks.
  - Every device acked: 0 rows written. No insert, no alarm. A live ack is matched in memory.
  - Any device missing: 1 row in `msgs` with `have` = who has it. Later that device acks:
    1 more write (the delete, or a `have` update if a third device still lacks it).
  - Extras: the alarm (1 write per backlog), a cursor move (1 write per 50 wasted rows), expiry
    deletes. That is the "about 2.1 rows per envelope".
  - From 1,000 waiting rows on, a count is kept in KV: about 4 rows per envelope.
- Reads for a send: 1 (contact row), plus about 5 once per wake. Delivery on connect: 1 row read
  per stored envelope.
- One chat message is more than one envelope. With a closed second device:
  - a message I receive: 1 envelope, plus 1 `sync read` copy per chat I open: 2 to 4 rows;
  - a message I send from the phone: the self copy plus the peer's delivered and read
    receipts: 3 envelopes, about 6 rows.
- Files: 2 rows per 1.5 MB chunk on upload. Deleted when every device said `blobdone`. A closed
  device keeps each file up to 30 days (200 MB per inbox at most).
- Every connect of any device: about 2 rows (auth nonce in, old nonce out), plus 1 per hour
  (`seen`).

### 2. Live-only device: possible, and small
- Yes. It is a server-only rule. Senders change nothing.
- Nothing is "saved for the TUI" today either. A row is saved
  when any device lacks the envelope. So the rule is: a live-only device never counts as a device
  that must have it. If the phone is offline, the row is still saved, for the phone.
- The flag: `l=1` in the WS URL on every connect. Kept as `devices.live` (schema v17, 1 write
  when it changes). It must stay a real row, so the device is always listed and can be forgotten.
  A device without a row would be an invisible reader: not acceptable.
- Worker changes:
  - `deviceIds()` = storing devices only. Then `haveAll`, `ackOne`, `blobDoneOne`, `sweep`,
    `shareSettle` and the sender caps ignore live devices with no further change.
  - `holdSet` leaves live devices out: no 1.5 s wait, no `lag`, ever.
  - Every envelope is also sent to open live sockets, not waited for, never stored for them.
    Also on the `self` path when there is no other storing device.
  - `hello.devices[]` gets `live: true`. `devseen` goes out on every connect of or to a live
    device (memory only).
  - The `contacts` frame of a live device is ignored (see 3: a stale list must not undo a removal).
  - `storeReport` does not count a live device as idle.
- My other devices learn it from `hello`. No backward compatibility: all clients update.
- Cost of a closed TUI: 0 rows per envelope, no file kept. Linking: 1 row. Each start: about 2 rows.

### 3. Downsides of pure live-only (no catch-up at all)
- History gaps. Everything that arrived while the TUI was closed is missing for good. Replies
  quote messages the TUI does not have (the quote text is in the reply; the jump goes nowhere).
- Lost items from my own devices, none replayed: sent messages, read state and unread marks,
  pins, archive, pinned message, device names, contacts added or removed, verify marks, edits,
  reactions, deletes, timer changes, group join / leave / ignore, my avatar.
- Lost items from others: edits, delete-for-everyone (the message stays readable on the TUI),
  reactions, receipts (ticks of messages sent from the TUI stay at "sent"), timer changes.
- Contacts. A contact accepted on the phone shows as a request on the TUI. A contact removed on
  the phone would be put back as accepted by the TUI's `contacts` frame on connect.
- Groups. No group keys or sender keys exist (one envelope per member), so nothing breaks
  cryptographically. But the member list drifts:
  - a group made while closed is unknown: its messages are dropped without a word;
  - a missed added member: their messages are dropped, mine do not reach them;
  - a missed removal or leave: the TUI keeps sending group messages to a person who is out.
    This is a privacy bug, not a cosmetic one;
  - a missed timer change: the TUI sends messages that never disappear;
  - the next `gstate` repairs the list (states are full snapshots; a skipped version is fine).
    Two missed owner changes in a row: stuck until a resync.
- Ticks. The TUI sends "delivered" for what it gets live. No change for senders.
- The hold and the self-copy wait: better than today. A live device never delays anyone.
- No ack means no safety net. A TUI that crashes, sleeps with a half-open socket or loses its
  network for a minute silently loses what was sent in that window.
- Files. A file is deleted as soon as the phone has it. A TUI still downloading gets 404. The
  existing `want` / `ready` path then fails too: the phone re-uploads, says `blobdone`, and the
  file is gone at once because the TUI does not count.
- Idle logic. The idle question and the admin's idle count must skip live devices (they hold
  nothing). The 30-day server forget still drops the row; the TUI just registers again.
- Rotating keys. Fine. The chain is worked out forward locally. Only a chain reset by the last
  other device leaves the TUI unable to read until a key handoff reaches it live.
- First-link backlog: gone as a cost. A live device acks nothing, so no `have` writes.

Verdict on pure live-only: do not build it alone. The group and timer drift are privacy bugs.

### 4. Ways to fix the gaps, with their cost
- A. Free ride (recommended). On connect a live device sends `after=<time it was last online>`.
  The inbox sends the rows still stored for my other devices after that time. Read only.
  - 0 rows written. 1 row read per stored envelope.
  - Covers the common case: the phone has not opened cha7 since. Also covers crashes and short
    network losses while the phone is away. Also the first-link backlog.
  - Does not cover what the phone already took.
- B. Catch-up from another device (recommended). New `relay` frame: sealed bytes to one device
  id; the inbox forwards it to that device's open sockets or answers 404. Never stored.
  - After every connect the TUI asks an online device of mine (and again on `devseen`).
  - The answer is a snapshot, not a replay: contact rows, group rows with their signed state,
    device names, chat flags, and the message rows changed since the gap began. Rows already
    carry edits, deletes, reactions, ticks, read state. The TUI merges by id.
  - 0 rows written, 0 to 5 read. 2 frames plus 1 per 96 KB (20 frames = 1 request). About
    1,000 text messages: 3 to 5 frames.
  - Limit: a device of mine must be open at the same time. A frozen phone PWA does not answer;
    then A usually has the rows. Until then the chat shows a line: "Offline 14:02 to 16:40.
    Messages may be missing."
  - Not covered: messages deleted "for me" on the phone that are older than the gap.
    `cha7 tui resync` (same path, everything) repairs that. About 80 frames for a full 8 MB.
- C. Only critical kinds stored for a live device (not recommended). The server cannot read
  envelopes, so every sender's app would have to mark group and contact changes.
  - About 2.1 rows per marked envelope; maybe 5 to 20 a week.
  - It tells the server which envelopes are membership changes. Any contact could mark
    everything and bring the full cost back.
- D. A short TTL instead of zero (not recommended).
  - 2.1 rows per envelope that arrives within the TTL after a disconnect, plus 1 row per
    disconnect to note the time. 10 minutes: about 5 to 10 rows a day. 24 hours: today's cost.
  - Adds a per-device expiry to `have`. A and B cover the same cases for 0 rows.
- E. `cha7 tui sync` runs (optional, cheap to add once A and B exist). Connect, take A and B,
  exit. About 2 to 3 rows per run, whatever the number of messages. Hourly: about 60 rows a day.
- Files: the TUI downloads while live. Later it asks with `want`. For a live asker the answering
  device holds its `blobdone` until the TUI says it has the file, or 10 minutes.
  - Cost only when I ask: about 4 rows per 1.5 MB chunk (a 25 MB file: about 70 rows).

### 5. Recommendation
- Build live-only with A and B. The TUI is always live-only; no "full device" mode.
- Honest limit of "no server cost":
  - closed TUI: 0 rows;
  - each start: about 2 rows;
  - using it costs what a browser tab costs: what I send or read on the TUI while the phone is
    offline is stored for the phone (2 rows each). That cannot go away.
- Changes per file:
  - shared/src/protocol.ts: `live` in `hello.devices[]`; `relay` frames both ways; `after`.
  - shared/src/stored.ts: `holdSet` and `haveAll` take storing devices only (tests).
  - shared/src/devices.ts: `DeviceInfo.live`; `idleDevice` skips live devices.
  - shared/src/payload.ts: the catch-up ask and answer; `sync` op `got` (file arrived).
  - worker/src/inbox.ts: schema v17, the rules of 2, the free ride in `deliverPending`, `relay`.
  - web/src/lib/inbox.ts: `l` and `after` on connect (through env.ts), `relay` in and out.
  - web/src/lib/chats.svelte.ts: answer a catch-up (snapshot since T); the merge; the held
    `blobdone`; `multi` is false while my only other devices are live and offline.
  - web/src/lib/batch.ts: the merge plan (rows by id, contacts and groups replaced).
  - web Settings > Devices and Home.svelte: label "Terminal, live only"; no idle question.
  - cli/src/tui: last-online time, the gap line, `resync`, `sync`.
  - DOCS.md: the mode, its limits, the cost table.
- Agent hours:
  - live-only on the server, free ride, relay, shared rules, web flags: 12 to 17;
  - catch-up: state 12 to 17, messages 10 to 15;
  - files for a live asker: 3 to 4;
  - dropped: the cost note, the unlink offer, the short forget setting: minus 4 to 6.
- Tests to add:
  - stored-test: `holdSet` / `haveAll` with live devices;
  - inbox-test: live device offline = 0 rows written (meter); online = gets the frame, no wait;
    free ride reads only; `relay` forwarded or 404, never stored; a file goes without the live
    device; a live device's `contacts` frame changes nothing;
  - idle-test: no question for a live device;
  - batch-test: merge (removed member, removed contact, timer, edit, delete, reaction, ticks);
  - tui-flow-test with peer.ts: close, 5 messages, reopen with the phone away (A fills);
    reopen after the phone took them (gap line, then B fills); kill -9 mid-stream;
  - fake-server: `live`, `after`, `relay`.
- Phases now:
  - P0 52 to 72: plus live-only, free ride and relay (server, shared, web flags);
  - P1 45 to 65: plus the gap line and the state catch-up; minus the idle note;
  - P2 30 to 45: plus the message catch-up;
  - P3 23 to 34: plus the file path for a live asker;
  - P4 16 to 27: plus `cha7 tui sync` and `resync`;
  - total 165 to 240 (was 130 to 190).
- Cheaper cut: P0 and P1 only give a correct text client with state catch-up and visible gaps:
  about 100 to 135.

## Risks
- Runes headless.
- The two db implementations drifting (conformance suite).
- PWA regressions from env.ts and the db/media splits.
- Terminal width, resize and conhost quirks.
- First-link backlog (200-message batches).
- Plaintext saved files and the remembered passphrase.
- node:sqlite is still experimental.

## Tests
- Existing: batch, link, outbox, devname, idle, inbox, cli/test.
- New:
  - dbconf-test (fake-indexeddb vs SQLite);
  - fake-server with a device list, sync, link drops, unlinked + 4003;
  - tui-flow-test with peer.ts;
  - renderer tests on a virtual screen;
  - smoke:tui;
  - a manual checklist for Windows Terminal, macOS and Linux.

## Verdict (Fable)
- Build P0 regardless: the reusable headless linked-device core, and `cha7 tui sync` almost free.
- P1-P2 worth it for the owner and terminal users. Opt-in, documented.
