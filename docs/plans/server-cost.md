# Server cost: where it goes and how to cut it (plan, 14.12.26)

Not approved for building. Nothing was run, nothing was changed.

- Per-action numbers: read from the code (worker/src/inbox.ts, web/src/lib) and from the measured
  tables in DOCS.md ("Staying within the Cloudflare Free plan") and docs/plans/tui.md.
- Daily totals: a model with stated guesses about how people use the app. Not measured.
- Limits: read from Cloudflare's docs on 14.12.26.

## Short answer

- First limit to run out: **rows written** (100,000 a day).
- Second: **Workers requests** (100,000 a day, shared with the other sites on the account).
- Rows read, Durable Object requests and duration are far away.
- About 60% of the rows written are envelopes stored for a device that is away.
  About 23% are connect bookkeeping. About 11% are a push time stamp.
- Quick wins (about 8 agent hours): about 35% fewer rows written. No envelope change.
- Next steps (about 40 to 50 hours more): about 70% fewer rows written, about 75% fewer Workers requests.
- No complete redesign clearly beats the current architecture. The savings are in the storage
  format and the protocol, not in the shape of the system.

## 1. The limits (Workers Free, per UTC day)

| Limit | Per day | Shared with other projects | Notes |
|---|---|---|---|
| Workers requests (Pages Functions count) | 100,000 | yes | one per HTTP call to /api/* or /inbox/* |
| Durable Object requests | 100,000 | yes (all DOs on the account) | HTTP = 1, alarm = 1, DO-to-DO call = 1, incoming socket frame = 1/20, outgoing frame = 0 |
| Rows written | 100,000 | yes | every insert, update, delete; every index row; every KV put or delete; every setAlarm |
| Rows read | 5,000,000 | yes | KV get = 1, list = 1 per entry |
| Duration | 13,000 GB-s | yes | billed at 128 MB: 104,000 seconds of running time a day |
| Storage | 5 GB in total | yes | not per day |

How billing works, which decides what can be saved:

- A row costs 1 whatever its size (up to 2 MB). One row holding 50 envelopes costs 1.
- KV-style storage in a Durable Object is billed exactly like SQL rows. No saving there.
- A delete is a row written. So a TTL saves storage, never rows.
- Reads are 50 times more plentiful than writes. Trading a write for a few reads is always right.
- Duration counts only while a handler runs or a timer or fetch is pending. A sleeping socket costs nothing.
- Outgoing socket frames are free. Incoming ones cost 1/20 of a request.
- DOCS.md does not mention the duration limit. The Usage card (shared/src/usage.ts) does not show it.

## 2. Where the cost goes today, per action

Short names: **Fn** = Workers requests, **DO** = Durable Object requests, **W** = rows written,
**R** = rows read. "Away" = closed, frozen, or did not ack in time.

### Building blocks (from the code)

| Event | Fn | DO | W | R | Running time |
|---|---|---|---|---|---|
| Inbox wakes (first event after about 10 s idle) | 0 | 0 | 0 | 5 to 6 | - |
| Send, every device acks live | 1 | 1 | 0 (0.1 measured) | 1 to 2 | tens of ms |
| Send, a device is away | 1 | 1 | 1 insert, +1 push stamp, +1 setAlarm for the first of a backlog | 2 to 3 | tens of ms; 0.5 or 1.5 s once for a frozen socket |
| Stored envelope taken later (ack) | 0 | 0.05 | 1 | 1 to 3 | ms |
| `self` frame (sync copy) | 0 | 0.05 | 0, or 2 if another device of mine is away | 1 to 2 | ms |
| First send of a sender to an inbox that day | 0 | +1 (registry) | +1 (`mem:` key) | +3 | ms |
| Connect | 1 | 1 + about 0.15 (3 frames) | 2 (nonce in, old nonce out), +1 per hour (`seen`) | about 12 + 1 per contact + 1 per stored row | ms |
| Alarm (once a day per inbox that holds something) | 0 | 1 | 1 (next alarm), +1 per expired row | about 10 + 2 per file chunk held | ms |
| Push to one device | 0 | 0 | 1 (`push.last`), at most one per 15 s | 1 to 2 | 0.1 to 0.5 s (the call to the push service) |

Two gaps in the measured numbers:

- `scripts/load.ts` has no push subscription. The `UPDATE push SET last` (inbox.ts, `pushAll`) is
  never counted. A real phone with notifications costs about **3.1 rows per stored message, not 2.1**.
- The dev meter (worker/src/meter.ts) does not count `setAlarm` (1 row).

### Real actions

| Action | Fn | DO | W | R |
|---|---|---|---|---|
| Text to a contact whose only phone is closed (push on) | 1 | 1 | 3 (insert, push stamp, delete) | about 10 |
| + their "delivered" back to me, my phone open | 1 | 1 | 0 | about 7 |
| + the same, my phone closed by then | 1 | 1 | 2 | about 9 |
| The same text, and I have 2 devices, one closed | 1 | 1.05 | 3 + 2 (my self copy) + 2 (their receipt, stored for my closed device) = 7 | about 20 |
| + read receipts on | +1 | +1 | +2 | +8 |
| + they have 2 devices, one closed | +1 (second "delivered") | +1.05 | +2 (their read sync) +2 (second receipt) | +15 |
| Worst usual 1:1 case (both sides 2 devices, one closed each) | 4 | 4.1 | about 13 | about 50 |
| Group message, 10 members, 6 of 9 with a device away | 9 | 9 | 18 | about 80 |
| + their "delivered" receipts (60 s batches, so 1 per author and minute) | up to 9 | up to 9 | up to 18 if a device of mine is away | about 70 |
| + my self copy | 0 | 0.05 | 2 | 2 |
| One sync item (read state, pin, edit copy) with my other device away | 0 | 0.05 | 2 | 2 |
| A photo (1 chunk), one receiving device | 2 | 2.05 | 3 to 4, plus the message itself | about 15 |
| A 10 MB file (7 chunks), from DOCS.md | 14 | 14 | 22 (25 with two devices) | about 60 |
| App opened (connect) | 1 | 1.15 | 2 to 3 | 15 to 50 |
| Rate limit of a sender | 0 | 0 | 0 (a write only at 30, 45 and 60 sends in one minute) | 1 per wake |
| Daily budget of a sender (`sr:`) | 0 | 0 | 1 per about 600 rows read for them | 1 per about 600 |
| Inbox holding 1,000 or more | 0 | 0 | +1 per store, +1 per ack (4.x per envelope) | +1 |

Things that looked costly and are not:

- Rate limits. Memory, with three checkpoints. Nothing to gain.
- The alarm. One request and one or two rows per inbox and day.
- Duration. A hold only runs long (0.5 or 1.5 s) once per frozen socket. See the model below.
- The count over 1,000 rows. Only for an inbox with a device that has been away for weeks.

Things that cost more than they look:

- **Every connect writes 2 rows** for the single-use nonce. A phone app reconnects every time it
  comes to the front. 40 opens a day is 80 rows per device per day, before any message.
- **Every pushed message writes 1 row** for the 15-second push gap.
- **An account with 2 devices stores almost every envelope.** The two are rarely open at the same
  time. Each incoming message, each receipt, each sync item: 2 rows.
- **Each device of a receiver sends its own "delivered".** (web/src/lib/batch.ts, the `receipt`
  effects.) A second device that wakes two days later sends one more receipt per message.
- **A receipt that rides with a reply is still its own envelope.** Same request, but its own row.

### A model day

Guesses (change them and the totals scale):

- 20 members. 14 with one phone, 6 with a phone and a computer.
- 1,000 chat messages a day: 500 in 1:1 chats, 500 in groups of 6.
- A one-phone account has its phone away for half of what arrives. A two-device account has a
  device away for 95%.
- Read receipts off (the default). Push on. 40 connects per device and day. 100 photos.

| Where | Rows written | Share |
|---|---|---|
| Messages stored for an away device (insert + delete) | 3,810 | 38% |
| Connect: nonce in and out | 2,080 | 20% |
| Receipts stored for an away device of the author | 1,450 | 14% |
| Push stamp | 1,140 | 11% |
| My own sync copies stored for my other device | 710 | 7% |
| Photos and files | 400 | 4% |
| `seen` (hourly) | 210 | 2% |
| Membership cache, alarms, budgets | 300 | 3% |
| **Total** | **about 10,100** | |

| Limit | Used in the model day | Of the limit | Runs out at |
|---|---|---|---|
| Rows written | 10,100 | 10% | about 10 times this traffic |
| DO requests | 6,400 | 6.4% | about 16 times |
| Workers requests | 5,950 | 6% of a shared limit | about 17 times, sooner if another site is busy |
| Rows read | about 90,000 | 1.8% | about 55 times |
| Duration | about 190 GB-s | 1.5% | about 70 times |
| Storage | depends on files held for away devices | - | 25 inboxes at their 200 MB cap fill the 5 GB |

Why rows written is first:

- A stored envelope costs 2 to 3 of 100,000 rows. It costs 1 of 100,000 requests and about 10 of
  5,000,000 reads.
- Phones are away most of the day. So storing is the normal case, not the exception.
- Groups multiply it. A message to a group of 10 with everything counted is about 21 rows and
  13 requests. **About 4,700 such messages a day use up the rows**: 30 members, 155 each.
- Workers requests are second, for two reasons: every send and every receipt is one, and the
  limit is shared (the 04.12.26 flood on another site took 18% in an hour).

## 3. Ideas

Savings are against the model day (10,100 rows, 5,950 Workers requests). Hours are agent hours.

### A. Small changes, no envelope change

**A1. Keep the push gap in memory, not in a row.**
- Today: `UPDATE push SET last` per pushed device. The push already carries `Topic: cha7-new`,
  so the push service replaces an undelivered one, and the notification has one tag.
- Change: a map in memory. After a sleep (10 s idle) the gap is nearly over anyway.
- Saving: 1 row per pushed message. About 1,140 rows a day, **11%**.
- Effort: 0.5 h. Risk: now and then one more empty push. Protocol: none.

**A2. Connect without a stored nonce.**
- Today: the nonce stops a copied socket URL from being used again. It costs 2 rows per connect.
- A memory-only nonce is not enough: after a sleep a replay would work, and a replayed socket
  could ack (delete) messages.
- Change: keep the signed URL (time stamp and signature, no nonce). The inbox accepts the socket,
  puts a random challenge in the socket's attachment (free, survives sleep) and sends it. The app
  signs it. Until then: no `hello`, no delivery, any other frame closes the socket.
- Saving: 2 rows per connect. About 2,080 rows a day, **20%**. Cost: 1 more frame (1/20 request)
  and one more round trip before `hello` (some tens of ms).
- Effort: 3 to 4 h. Risk: a mistake locks everyone out, so it needs its own test. Protocol: the
  socket handshake changes (server and all clients together). No envelope change.

**A3. Write `seen` once a day, not once an hour.**
- Devices are forgotten after 30 days. An hour's precision is not needed for that.
- The `devseen` frame hangs on that write today. Send it from memory on every connect instead.
- Saving: about 170 rows a day, 1.7%. Effort: 1 h.
- Risk: "last seen" of my own devices in Settings is a day coarse (online ones still show as online).

**A4. Keep the membership answer 7 days, not 1.**
- Today: once a day per sender and inbox: 1 registry request, 1 row (`mem:`), 3 reads.
- The registry already tells every inbox at once when a member is removed (`forgetMember`).
  The daily ask is the second safety net.
- Saving: about 135 rows and 135 DO requests a day, 1.3% and 2%. Effort: 0.3 h.
- Risk: if a `forgetMember` call is lost, a removed member can write to that one inbox for up to
  7 days instead of 1. Say so in DOCS.md.

**A5. The second device does not repeat "delivered".**
- Today: each of my devices sends "delivered" for the same message.
- Change: the `msgs` frame marks stored rows another device of mine already has (the query reads
  `have` anyway: free). The app sends no "delivered" for those.
- Saving: per message to a two-device account: 1 Fn, 1 DO, up to 2 rows. About 100 rows and 105
  requests in the model, 1% and 2%. Much more where most accounts have 2 devices.
- Effort: 2 h. Risk: none for delivery; the author still got the first receipt. Protocol: one
  optional field in a server frame.

**A6. Settings and docs, no code.**
- An away second device makes every envelope of that account cost 2 rows for 30 days, and keeps
  every file. Lower "forget a device after" from 30 to 14 days in the admin settings.
- Add the duration limit to DOCS.md and a duration line to the Usage card (1.5 h).
- Add a push subscription to `scripts/load.ts` and count `setAlarm` in the meter (1.5 h), so the
  measured tables match a real phone.

**A7. File chunks as one row each.**
- Today: a chunk is 2 rows (row and key). Store the bytes under one key, the file's facts in one
  small row per file.
- Saving: 1 row per chunk. About 100 rows a day, 1%. Effort: 3 to 4 h with the migration.

**A8. A zone rate-limiting rule on the custom domain** for /api/* and /inbox/*.
- Protects the shared Workers limit from floods. No saving on a normal day. Effort: 1 h, yours
  (dashboard). Not possible on pages.dev.

### B. Protocol changes (all clients update together; fine by the project's rules)

**B1. Bundle my own sync copies.**
- Today: every sent message, read mark, pin, edit is one `self` envelope. With my other device
  away (almost always) each is 2 rows.
- Change: while `hello` says my other devices are offline, the app keeps sync items in its
  outbox (the own-devices lane exists) and sends them as **one** envelope with a list inside.
  It flushes when another device of mine comes online (`devseen`), when the app goes to the
  background, after 60 s, or when the bundle is full.
- Saving: about 80% of sync rows. 570 rows a day in the model, **6%**. For a two-device account
  it is about 40% of everything that account costs.
- Effort: 5 to 7 h. Protocol: a new sync payload (`op: 'batch'`). Envelope format unchanged.
- Risk: if the phone app is killed before the flush, my computer shows what I sent from the
  phone only after the phone opens cha7 again. Nothing is lost (the outbox is on disk).
- Privacy: slightly better. The server sees fewer, larger envelopes.

**B2. "Delivered" from the server's answer, for live deliveries.**
- Today: the receiver's app sends a "delivered" envelope for every message (or burst): 1 Fn,
  1 DO, and 2 rows if a device of the author is away.
- The inbox already knows when a device acked within the hold. Change: the send is answered 200
  ("a device has it") instead of 202 ("stored"). The author's app sets the second tick. The
  receiver's app sends no "delivered" for a message that came live. If its ack was late, the
  inbox sends it the stored copy (it does today): only then the app sends the receipt.
  "Read" receipts stay as they are.
- Saving: about 60% of receipt envelopes. 1,020 Fn and 1,020 DO a day (**17%**), 870 rows (**9%**).
  In a live group chat it removes most of the M - 1 receipts per message.
- Effort: 5 to 7 h. Protocol: a new answer to a send; a new receipt rule in the app.
- Risk: the second tick is the server's word, not a signed message from the other person. A
  dishonest server could show "delivered" for a message it dropped. It can already hold back
  messages and receipts. The server learns nothing new.
- My other devices learn the tick through a sync item (cheap with B1, costly without).

**B3. Send through my own socket.**
- Today: every envelope to someone else is an HTTP POST: 1 Workers request and 1 DO request.
- Change: the app sends a `send` frame over its open socket. My inbox passes each envelope to
  the receiver's inbox (a DO-to-DO call) and answers with a `sent` frame. HTTP stays as the
  fallback when the socket is down (as for `self` today). A group message is one frame.
- Saving: the Workers request. About 4,470 a day, **75% of all Workers requests**. DO requests
  stay the same. Rows: none.
- Effort: 6 to 9 h. Protocol: new client and server frames. Envelope unchanged.
- Risk: a send now passes two objects; my inbox stays awake during the receiver's hold (a little
  duration). Rate limits and budgets stay in the receiver's inbox.
- Privacy: no change. The server sees sender and receiver either way.
- This also takes cha7 almost off the limit it shares with the other sites.
- **Already looked at and parked twice (9.12.26 and 14.12.26).** The 75% is of cha7's own
  requests, which are small: about 1,650 a day measured on the Usage card, sends maybe half. Real
  saving today: about 800 requests a day, under 1% of the shared 100,000. It does not stop bot
  floods (the real threat to that limit). Revisit only if real use (not bots) pushes Functions
  requests above about 30% of the limit.

**B4. Log pages: many envelopes in one row.**
- Today: one row per stored envelope, deleted (or updated) per ack. 2.1 rows each.
- Change, inside each inbox:
  - a stored envelope is appended to the newest "page" row (one update = 1 row), up to about
    64 envelopes or 128 KB or one day; then a new page;
  - each device has a position (page, index). While its socket is open the position lives in the
    socket's attachment (free). It is written to `devices.cur` when the socket closes and when a
    page fills: about 1 row per session, not per envelope;
  - a page is deleted when every device is past it: 1 row per 64 envelopes;
  - the hold stays: what every device acks live is never written;
  - the count over 1,000 rows goes away (a page knows how many it holds).
- Saving: about 1.05 rows per stored envelope instead of 2.1. About 2,150 rows a day after B1
  and B2, **21% of today's total, half of what is left**.
- Effort: 22 to 30 h (schema v17 with a migration of held rows, new ack frame, tests, the load
  script, DOCS.md). Protocol: the `msgs` and `ack` frames change.
- Risk: the highest of this list. A wrong position means a lost or stuck message. A position
  lost in a crash only means duplicates (the app drops ids it has seen). Per-sender caps need a
  small count per page.
- Not possible to go below 1 row per envelope that arrives alone: it must be on disk before the
  sender is told it is safe.

**B5. A "live or nothing" mark for envelopes worth nothing later.**
- For call signalling (answer, decline, end) and similar. The sender marks them; the inbox never
  stores them. Like the existing `Cha7-Push` header.
- Saving: under 1%. Effort: 2 to 3 h. Privacy: the server learns that an envelope is short-lived.
- Do not use it for receipts, edits, deletes or group changes: those must arrive.

**B6. A read position inside replies.**
- Every message could carry "I have everything from you up to here". Then a reply is also the
  receipt. Saves the receipts that B2 does not, when people answer each other.
- Saving: maybe 3% of rows. Effort: 4 to 5 h. Changes the payload. Do it only after B2.

### C. Bigger ideas

**C1. Park a device that has been away for days** (the tui.md "live-only" rule, for any device).
- After N days away a device no longer counts as "must have it". New envelopes are not stored
  for it. When it comes back it catches up from another device of mine (tui.md, 4 A and B).
- Saving: everything stored for long-away devices. 10 to 25% of rows where many accounts have a
  rarely used second device. Files are no longer kept 30 days for it.
- Effort: 35 to 50 h. Shares almost all of its work with the TUI plan (P0 and the catch-up).
- Risk: the gaps tui.md lists. A device that comes back alone has holes until another device is
  online. It must not send to groups before it caught up (stale member lists are a privacy bug).
- Worth it only together with the TUI.

**C2. Small messages inside the push, never stored.**
- A Web Push can carry about 3 KB after its own encryption. A short text envelope is about 2 KB
  (the ML-KEM part alone is 1.1 KB). So it fits.
- But a push is "best effort". Push services drop them (device off too long, quota, permission
  taken away, Brave on Android, iPhone without the installed app). "Never stored" would mean the
  **sender's app** keeps the message until a receipt comes, and sends it again the normal way
  after a time-out. If the sender's app is closed for three days and the push was dropped, the
  message is three days late. Today a 202 means it is safe.
- It only works when every away device of the account has a working push subscription.
- Saving: up to 3 rows per short message to a closed phone. Up to 30% of rows.
- Effort: 15 to 25 h. Reliability risk: high.
- **Privacy gets worse, plainly:** today Google, Apple and Mozilla see an empty push ("something
  is new"). With this they carry the sealed message itself, see its size, and may keep it for
  up to a day. They cannot read it.
- Verdict: do not build it as "never stored". At most an opt-in experiment later.

**C3. A second write budget: D1.**
- D1 has its own Free limits: 100,000 rows written and 5,000,000 read a day, 5 GB. Separate
  from the Durable Objects' limits.
- An inbox could write stored envelopes to D1 when the DO budget is nearly used.
- It saves nothing. It doubles the headroom. It adds a network hop per write (tens of ms, billed
  as duration), a second place where data lives, and a fallback path to test.
- Effort: 10 to 15 h. Keep it as a reserve for the day the quick wins are not enough.

**C4. Files in R2.**
- **R2 needs a payment card on the account**, also for its free tier (10 GB, 1 million writes a
  month). Past the free tier it costs money. That breaks "never costs money".
- It would take files out of the 5 GB and save 3 rows per chunk. Files are 4% of rows.
- Verdict: no, unless you want a card on the account for other reasons.

**C5. Files directly between devices when both are online** (WebRTC, as P2P chats do).
- Saves 2 requests and 3 rows per chunk. Shows IP addresses to the other side unless the relay
  is forced. A second file path to keep working. Effort 15 h or more. Not worth it for 4%.

**C6. The sender keeps messages for an away receiver and sends them in one batch.**
- Rows per burst, not per message. But if the sender's app dies before the flush, messages
  2 to n are late. B4 gives the same saving on the server with no such risk. Rejected.

**C7. A longer hold, to let a pushed phone connect before anything is written.**
- The sender's request would hang for 10 s or more, and the inbox is billed for every waiting
  second: 2,000 messages x 10 s is 19% of the daily duration. Rejected.

### D. Ideas that save nothing (so nobody builds them)

- **KV-style storage instead of SQL rows:** billed the same, row for row.
- **A Worker route instead of Pages Functions:** one Workers request either way.
- **TTLs for receipts or sync items:** an expiry delete is a row written, like an ack.
- **Rate limits in memory:** they are already. No row in normal use.
- **Dropping receipts or sync items for offline devices on the server:** the server cannot tell
  them from messages (and must not). Dropping blindly loses edits, deletes and group changes.
- **More WebSocket hibernation:** already used everywhere; pings never wake an inbox.
- **Fewer wakes:** a wake is 5 or 6 reads and no write. Reads are at 2%.
- **Client-to-client sync while both devices are online:** that case already writes nothing.

## 4. Ranking (saving per hour of work)

| # | Idea | Rows written | Workers requests | Hours | New protocol |
|---|---|---|---|---|---|
| 1 | A1 push gap in memory | -11% | 0 | 0.5 | no |
| 2 | A4 membership kept 7 days | -1.3% | 0 (DO -2%) | 0.3 | no |
| 3 | A2 connect without a nonce row | -20% | 0 | 3 to 4 | handshake |
| 4 | A3 `seen` daily | -1.7% | 0 | 1 | no |
| 5 | A5 no second "delivered" | -1% (more with many 2-device accounts) | -2% | 2 | one field |
| 6 | B3 send through my socket | 0 | **-75%** | 6 to 9 | frames |
| 7 | B2 "delivered" from the server's answer | -9% | -17% | 5 to 7 | send answer |
| 8 | B1 bundle sync copies | -6% (-40% for a 2-device account) | 0 | 5 to 7 | sync payload |
| 9 | B4 log pages | -21% | 0 | 22 to 30 | msgs and ack frames |
| 10 | A7 chunks as one row | -1% | 0 | 3 to 4 | no |
| 11 | B6 read position in replies | -3% | -3% | 4 to 5 | payload |
| 12 | C3 D1 as a second budget | +100% headroom | 0 | 10 to 15 | no |
| 13 | C1 park away devices | -10 to -25% | 0 | 35 to 50 | frames |
| 14 | C2 message inside the push | up to -30% | 0 | 15 to 25 | yes; worse privacy, can delay messages |
| 15 | B5 "live or nothing" mark | under -1% | 0 | 2 to 3 | header |

## 5. Proposal

### Quick wins (about 8 hours)

- A1, A2, A3, A4, A5, and A6 (settings, the load script, the duration line).
- Result in the model day: 10,100 -> about 6,500 rows written (**-35%**). DO requests -2%.
- No envelope change. One handshake change (A2).
- Order: A1 and A4 first (under an hour together, -12%). Then A2.

### Next (about 40 to 50 hours, in this order)

1. **B3** send through my socket: Workers requests 5,950 -> about 1,500. cha7 stops competing
   with the other sites for the shared limit.
2. **B2** "delivered" from the server's answer, then **B1** sync bundles (B2 needs B1 to be cheap
   for two-device accounts).
3. **B4** log pages, last: the largest single saving, and the riskiest. Measure with
   `scripts/load.ts DRAIN=1` before and after.

Model day after all of it:

| | Today | After quick wins | After all |
|---|---|---|---|
| Rows written | 10,100 | 6,500 | about 3,000 (**-70%**) |
| Workers requests | 5,950 | 5,850 | about 1,400 (**-76%**) |
| DO requests | 6,400 | 6,250 | about 5,300 |
| Group of 10, one message, all counted | about 21 rows, 13 Fn | about 15 rows | about 7 rows, 0 to 1 Fn |

### The big redesign: none clearly wins

Three were looked at.

- **One hub object for all accounts (or one per group).**
  - Good: a group message is one frame (DO requests -85%), no Workers request per send, no
    membership checks, fewer wakes.
  - But the first limit is rows written, and a hub stores the same rows per receiver. It saves
    nothing there. B3 gets the Workers requests for 6 to 9 hours.
  - It loses the per-inbox daily caps (one bug or one flood stops everyone), puts every account's
    data in one object, and costs 60 to 100 hours.
  - Verdict: no.
- **One shared log per group, one copy for all members** (sender keys).
  - It would cut a group message from about 18 rows to 1 or 2.
  - **Privacy gets worse, plainly:** the server would hold an explicit list of who is in which
    group and how active each group is. Today a group is one ordinary envelope per member (the
    server can guess from timing; it is not told).
  - Members still have to be woken one by one, so the fan-out of requests stays.
  - 40 to 60 hours, plus new key handling when members change.
  - Verdict: no, unless groups grow past 10 and you accept the privacy cost.
- **No server storage: senders keep messages until both sides are online.**
  - Zero rows. But two phones are rarely open at the same moment. It ends "send now, read
    later", which is the product.
  - Verdict: no.

What does beat today's design is a rebuild of two parts inside it: how an inbox stores (B4) and
how the app talks to it (A2, B1, B2, B3). Same architecture, about a third of the cost.

## 6. To check before building

- That a row is billed as 1 whatever its size (Cloudflare's pricing page says rows, not bytes).
  B4 depends on it. Check one day on the dashboard with a test inbox.
- Whether the `ping` text frames answered by the runtime count as incoming messages. If they do:
  about 86 DO requests a day per socket that stays open. Not in the model.
- The real share of accounts with 2 devices and of phones with push on. The model's shares move
  with them. The admin's Usage card plus one day of `wrangler tail` with the meter would tell.
- Whether `DROP TABLE` is billed per row. If not, expiry by weekly tables would make expiry
  deletes free. Only interesting without B4.
