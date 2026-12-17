# Remind me and Send later (plan, 17.12.26, second version)

> **Built 17.12.26** (P0 to P5; no groups, no media). Where the build differs
> from the plan below, the plan text is left as it was and the difference is
> listed here.
>
> - **Server frames carry `op`.** `{ t: 'later', op: 'put' | 'del' | 'done', id, to, s }`
>   and `{ t: 'later', op: 'list', list }`. Without it the answer to a `put`
>   (202 held) and "handed over" (202) could not be told apart. `done` is the
>   frame for a scheduled message that went (202) or failed for good.
> - **`del` of a scheduled message that already failed** answers with the
>   status it failed with (not 404), and that counts as the `ack`.
> - **A failed row** is filed at a far-future `at` (so the range of due rows
>   never reads it); `hot.lf` counts them, so a connect reads the table only
>   when there is one. At most 50 wait for an `ack`.
> - **`h` of a `put`** is checked as a host by the inbox (400), not by the
>   frame parser (shared/src/protocol.ts can't import fed.ts).
> - **A server that is off the admin's list, paused, down or on another
>   version at T** all count as "try again" (503), as the edge case
>   "Another server" says; only a recipient's own 4xx, an address that is no
>   address, and running out of time fail for good (out of time: status 408).
> - **No `Message.rem`.** The kv list `reminders` is the one place a reminder
>   is kept (by `"<chat> <message id>"`, with the quote on the device that
>   set it); the bell and the chip are drawn from it. A removed or delivered
>   one stays as a mark (`at` 0) for 35 days, so a late older change can't
>   bring it back.
> - **Scheduled messages** are one kv value `later` (by id), not `later:<id>`.
> - **`remind-test.ts`** has the presets, the rules and the parser;
>   **`later-test.ts`** has the scheduler (`sched.ts`), the put rule, the
>   frames, the payloads, the lists and sealing to day T (the plan put these
>   in `inbox-test.ts` and `e2e-test.ts`).
> - **Typed form:** a number right next to the understood words makes the
>   whole line a plain note (`tomorrow 25:00` is not "tomorrow 9:00").
> - **Passkey backups** carry that reminders are set, without their quotes,
>   and no scheduled message (they never carry message text).
> - **The bubble of a delivered reminder** shows the original "as it is now"
>   only when it is a note in the loaded part of Notes; else the sealed quote.
> - **Notes in list view** switch to the chat view when an unread reminder is
>   there (it shows only in the chat view).
> - **The cleanup's time is in `hot` only while something is held** ("held
>   mode", `hot.cl`). With nothing held the alarm's own time is the cleanup's,
>   as before, and an ordinary message writes no row for it. The first held
>   envelope writes `hot.cl` (the alarm then set, or 0); the alarm run after
>   which nothing is held removes it. No migration write for old inboxes.
> - **Limit on `later` frames:** 240 a minute per account.
> - **Alarm cost** was not measured here (no server was run): every alarm run
>   logs one line under `DEV_MODE` (`[alarm] self= out= retry= failed= left=
>   cleanup= next= ms=`). Smoke: `scripts/later-smoke.ts`.

Nothing is built. This is the plan to read first. Line numbers are as of
17.12.26 (the working tree, Notes just built) and will drift; DOCS.md is
being edited, so its line numbers drift first (go by the section names).

**Owner's decision (17.12.26):** Remind me is a held message to myself. Same
mechanism as Send later: my app seals it now, my own inbox holds the sealed
envelope, an alarm delivers it to my own devices at T. At most 4 weeks
ahead. The separate "wake" design of the first version is gone: no `wake`
frame, no `hello.wk`, no service-worker cache, no wake reconcile.

The roadmap text this replaces (taken out of README):

- **Remind me.** "Remind me" on any message, or `remind me … in 8 days` in
  Notes.
- **Send later.** Write now, pick a time: the app seals and signs the message
  now, the inbox holds the sealed envelope and delivers it at that time (it
  learns when, never what). At most about a week ahead.
- Follow-up ("remind me if no reply in 2 days") is dropped. Not in this plan.

## Short version

| | Remind me | Send later |
|---|---|---|
| What it is | a sealed envelope from me to me, held until T | a sealed envelope from me to a contact, held until T |
| Who holds it | my own inbox | my own inbox |
| Server learns | "a message to myself at T" (so: a reminder) | "from me, to X, at T", from the moment I schedule |
| Limit ahead | 4 weeks (28 days) | about 7 days (6 d 18 h to 7 d) |
| Where it arrives | in Notes, as an unread message at T | in the contact's chat, as a normal message |
| Cost each | about 1.2 DO requests, 3 to 7 rows written | a normal message + 1 DO request + 3 rows written |
| Hours | 23 to 33 | 13 to 19 (+5 to 8 for groups, optional) |

Order: the held-envelope path on the server (P1), Remind me as its first
user (P2), the typed form (P3, droppable), then Send later to others (P4,
P5). Total without groups: about 38 to 55 agent hours. The first version was
49 to 71. Saved: about 11 to 16 hours, and the riskiest client part (the
service worker) is not touched at all.

**4 weeks is safe.** Short reason: a message to myself is sealed to my own
key of the delivery day, and every device of mine can work out that key
from the chain it already has. Details under "Why 4 weeks works".

**No blocker found.** Five things to know before building are listed at the
end under "Found while checking".

## What exists today (checked in code)

**Push.**
- One push subscription per device, in the inbox table `push`
  (`worker/src/inbox.ts:526`), sent by the app on connect
  (`web/src/lib/push.ts:31-49`).
- The message push is empty: headers `TTL: 86400`, `Urgency: high`,
  `Topic: cha7-new` (`worker/src/push.ts:63-90`).
- `pushAll` pushes every device that is not connected-and-in-front, at most
  once per 15 s per device (`inbox.ts:1882-1903`).
- The service worker shows "New message" for an empty push
  (`web/public/sw.js:229-273`). It reads nothing and has no key. **This plan
  does not change it.**
- Brave on Android has no push (DOCS 3209-3211). iPhone: installed app only
  (DOCS 3162). A web app cannot schedule a local notification, so only the
  server can wake a closed device.
- A copy to my own devices never pushes today: a send pushes only when the
  sender is not the owner (`inbox.ts:2419`), and a `self` frame has no push
  at all (`inbox.ts:2140-2158`).

**InboxDO alarm.**
- One alarm per Durable Object, and it is in use: retention cleanup
  (`alarm()`, `inbox.ts:2753-2804`). Every run does the whole cleanup and
  re-arms for the next expiry, at most once a day.
- Armed by `ensureAlarm` (only if none is set, `inbox.ts:747-751`) and
  `alarmBy` (`inbox.ts:754-758`). `setAlarm` counts as one row written.
- Nothing remembers when cleanup is due if another alarm comes first. So a
  second use of the alarm needs the handler rebuilt. This is the delicate
  server change, and it is the same in both versions of this plan.

**Envelopes and delivery.**
- A send is checked on arrival: `ts` at most 10 minutes ahead, at most 30
  days old (`inbox.ts:2427`; `shared/src/protocol.ts:135-137`), the
  signature, and the key it is sealed to (`envKeyOk`,
  `protocol.ts:247-250`).
- `envKeyOk(env, now)`: `k <= epochOf(now) + 1` and `now < rkeyExpiry(k) +
  10 min`. So a key of a future day is refused **today**, and accepted on
  its day.
- `ts` and `k` are inside the signature and the cipher's associated data
  (`protocol.ts:226-239`). Nobody can change them later.
- Hold-and-forward: live to connected devices, else one row in `msgs`
  (`acceptEnv`, `holdThenStore`, `inbox.ts:2494-2607`). `acceptEnv` can tell
  its caller that a device needs a push (`onWake`).

**Rotating keys** (`shared/src/rkey.ts`, DOCS › Rotating keys, line 2563).
- One key pair per UTC day, taken from a one-way chain. A device stores the
  chain key of the oldest day it still needs and **works out every later
  day** (`rkey.ts:1-17`; `day()` in `web/src/lib/keys.ts:160-170`).
- A key is usable by senders until the end of its day + 7 days
  (`rkeyExpiry`, `rkey.ts:67`). Its private half is kept until that + the
  retention + 2 days (`oldestNeeded`, `rkey.ts:78-80`).
- Public keys are published 35 days ahead and topped up when fewer than 28
  are left (`RKEY_AHEAD`, `RKEY_TOPUP`, `rkey.ts:32-34`; `topUp`,
  `keys.ts:251-257`).
- An app opens nothing sealed to a day more than 37 days ahead of its clock
  (`secretFor`, `keys.ts:210-215`).
- A device link and a backup carry the chain (DOCS › Rotating keys › Several devices).
- A new chain (`reset`) is made only when no device has the old one and
  nothing usable is published (same DOCS paragraph; `keys.ts:301-304`).

**Sync between my devices.**
- `sync` payloads to my own inbox (`SyncPayload`, `shared/src/payload.ts`
  from line 330), sent with `syncOut`
  (`web/src/lib/chats.svelte.ts:1420-1422`), applied in
  `web/src/lib/batch.ts`.
- From my own key only `sync` payloads do anything; every other payload
  type from myself is ignored (`batch.ts:489-493`, `:537-539`).
- A synced message (`op: 'msg'`) becomes a row with `out: true`, status
  sent, and **never counts as unread** (`batch.ts:1297-1342`).
- Unread is: `contact.unread` (raised for a received message,
  `batch.ts:606`), rows with `out: false` and status `received`, and the
  "Unread" divider at the first such row
  (`chats.svelte.ts:3030`). `sync` `read` clears it on my other devices
  (`batch.ts:1284-1296`).
- So today Notes can never have an unread message. The reminder will be the
  first.

**UI places.**
- Message menu: `msgMenu` snippet, `web/src/components/ChatView.svelte:3694`.
- Composer `ChatView.svelte:4446`, Send button `:4546`, attach menu
  `:4483-4504`.
- Note page header: `web/src/components/NotePage.svelte:291-293`.
- Reply quotes exist with a tap that jumps to the quoted message
  (`quoteOf`, `chats.svelte.ts:3175-3188`).
- `DatePicker.svelte` picks a day only and greys out the future
  (`DatePicker.svelte:2-4`). A time picker is new work.

**Free plan** (DOCS line 4818). Per day: 100,000 Workers requests, 100,000
DO requests, 5,000,000 rows read, 100,000 rows written, 13,000 GB-s of DO
duration (DOCS 1516-1517). A message costs about 1 Workers + 1.2 DO
requests and 0 to 4.2 rows written.

---

## The shared part: held envelopes in my own inbox

Built once (P1), used by both features.

### Wire

**Client frames (app to my inbox, over the open socket):**

```
{ t: 'later', op: 'put', at: number, env: Envelope, h?: string, hk?: string }
{ t: 'later', op: 'del', to: string, id: string }
{ t: 'later', op: 'list' }
{ t: 'later', op: 'ack', to: string, id: string }    // Send later only: I saw the failure
```

`put` is taken when all of this holds:

- `env.from` is the owner, the signature is good, `env.ts === at`.
- `at` is at least 1 minute ahead (2 seconds in `DEV_MODE`).
- **To myself** (`env.to === env.from`): `at <= now + 28 days` and
  `env.k === epochOf(at)` (sealed to my key of the delivery day).
- **To someone else:** `at <= now + 7 days`, `env.k <= epochOf(now) + 1`,
  and `at <= rkeyExpiry(env.k) - 6 h`.
- The limit is not reached: 50 held to myself, 20 to others.
- A second `put` with the same `to` and `id` replaces the first (change the
  time, edit: one step, no gap).

`h`, `hk`: the recipient's server, for a contact on another server.

**Server frames:**

```
{ t: 'later', id: string, to: string, s: number }
{ t: 'later', list: { id: string, to: string, at: number, s: number }[] }
```

- Answer to `put`: 202 held, 400 malformed or too far ("Up to 4 weeks
  ahead." / "Up to 7 days ahead." is the app's line), 410 key does not fit
  the time, 507 limit reached.
- Answer to `del`: 200 removed, 404 not held (it went already, or never
  was).
- Answer to `list`: what is held. Asked once after a device link or a
  restore, not on every connect.

No new HTTP route. The envelope format does not change. The Worker's code
still runs only on `/api/*` and `/inbox/*` (`wrangler.jsonc:24`).

### Server (`worker/src/inbox.ts`, schema v18)

```
later (at INTEGER, dest TEXT, id TEXT, env TEXT, h TEXT, hk TEXT,
       tries INTEGER, s INTEGER, PRIMARY KEY (at, dest, id)) WITHOUT ROWID
```

- Due rows are a range on the key: no index, no scan. The count for the
  limits reads at most 70 rows.
- **The alarm becomes a small scheduler.** Two things can be due: held
  envelopes and the cleanup. New pure module `shared/src/sched.ts`: given
  the next held time, the cleanup time and now, it says what is due and
  when the next alarm is. `alarm()` then does: due held envelopes, the
  cleanup only if its own time has come, one `setAlarm` for the earlier of
  the two. The cleanup's time is kept in the `hot` value (`interface Hot`,
  `inbox.ts:206`), set where `ensureAlarm` and `alarmBy` are called today
  (`inbox.ts:688`, `:931`, `:1026`, `:2606`, `:2801`). All five go through
  one new method.
- **A due envelope to myself:** `acceptEnv(env, now)` in the same inbox, for
  every device, and `pushAll` for the devices that are not in front. No
  hop, no certificate, no retry: the envelope is already where it belongs.
  Then the row is deleted.
- **A due envelope to someone else:** Part 2.
- Over the daily read cap (`inbox.ts:2756`): held envelopes to myself are
  still delivered (the owner's own, a few rows).
- `wipe()` (`inbox.ts:627-645`) already deletes everything and the alarm.
- Held rows count in the admin's Usage card (`storeReport`, `inbox.ts:696`).

---

## Part 1: Remind me

### Why 4 weeks works

Asked: seal to the key of the delivery day, and check every expiry path.

1. **Which key.** The app seals the reminder to **my own** key of day
   `epochOf(T)`. It needs no lookup and no published key for that: it works
   the key out from the chain (`day(e)`, `keys.ts:160-170`). `mine(now)`
   (`keys.ts:202-207`) gives today's only, so one small method is added:
   my keys of a given day.
2. **At my inbox today.** The normal check would refuse a future key
   (`envKeyOk`: `k <= epochOf(now) + 1`). That is why the `put` path has its
   own rule (`k === epochOf(at)`), and why such an envelope can only enter
   as a held one.
3. **At T.** The inbox runs the normal `envKeyOk(env, now)`: `k` is today,
   not expired for 8 more days. Passes.
4. **After T.** If a device is offline, the envelope waits in `msgs` like
   any message, up to the retention. The private key of day T is kept until
   T + 1 + 7 + retention + 2 days (`rkey.ts:78-80`). Same window as for
   every message: 40 days from T.
5. **Opening it.** `secretFor(k)` refuses days more than 37 ahead of the
   device's clock (`keys.ts:213`). At T the day is today. Passes on every
   device.
6. **I add a device before T.** The link carries the chain; the new device
   works out day T like the others. It gets the reminder.
7. **I restore from a backup before T.** The backup carries the chain as it
   was that day; later days are worked out from it. It gets the reminder.
8. **A device that waits for its keys** (same DOCS paragraph) leaves what it
   can't read on the server and gets it once it has the chain.
9. **I start a new chain before T** (`reset`). This happens only when no
   device has the old chain. Then held reminders can't be opened by anyone.
   The fix is cheap: the device that resets has just restored its data, and
   with it the list of reminders (below); after a reset it deletes the held
   envelopes it knows and puts them again, sealed to the new chain. A reset
   on a device with no data at all loses the reminders with everything
   else.
10. **Forward secrecy.** A held reminder is sealed to a key that does not
    expire before T + 8 days, so whoever steals a device before T can read
    it. They can read the note it points to anyway.

**The honest limit is not the keys.** For a message to myself the chain
gives any future day, so a year would open just as well. What 28 days buys:
it is the range every inbox is guaranteed to hold published keys for (35,
topped up at 28), it is inside what `secretFor` accepts even on a device
whose clock is wrong by a week, and a sealed row does not sit on the server
for a year. Past the cap the sheet says "Up to 4 weeks ahead." and offers
nothing else. No second mechanism for far dates.

### What I see

**Set one.**
- Message menu, any chat, any message that is not deleted, not view-once,
  not a group line, not itself a reminder: **Remind me** (bell icon), after
  Pin.
- Note page header: a bell button, title "Remind me", before Pin.
- Both open the same sheet, **Remind me**:
  - `In 1 hour`
  - `This evening, 18:00` (only shown before 17:00)
  - `Tomorrow, 9:00`
  - `Next week (Mon, 9:00)`
  - `Pick date and time…` (day, hour, minute in steps of 5; days past 4
    weeks greyed out)
  - the line "Up to 4 weeks ahead."
  - if a reminder is set already: `Remove reminder`
- Then a toast: "Reminder set: Fri 25 Dec, 9:00".
- Offline: greyed out, "Needs a connection." (The inbox has to take it.)
- If no device of mine can be woken: "Notifications are off. The reminder
  shows in Notes when you open cha7." In Brave on Android: "Brave on
  Android can't wake cha7. The reminder shows in Notes when you open cha7."

**Until T.**
- A small bell and the time in the bubble's meta line, and on the note's
  card in the list view. Tap the bell: the sheet (change or remove).
- **Reminders** chip in the Notes tag row (next to Archived and Trash), with
  a count: the held ones, soonest first. A row: the first line, the chat
  name if it is not a note, the time. Tap: the message or note. Each row
  has Change time and Remove.

**At T: it arrives in Notes.**
- A new message at the bottom of Notes, on the incoming side, with the
  time T. It says **Reminder** (bell) and under it the quote of what I
  wanted to be reminded of:
  - a note: its first lines (the quote); tap opens the note;
  - a message in another chat: the quote with the chat's name ("Anna" or
    the group's name); tap opens that chat at the message.
  - If the original is on this device the bubble shows it as it is now
    (an edited note shows its new text). If it is gone, the quote sealed
    when I set the reminder is what is left.
- It is **unread**: Notes gets the unread badge in the chat list, and the
  "Unread" divider stands above it when I open Notes. Reading it on one
  device clears it on the others (the `read` sync that exists).
- Its menu: **Remind me again** (the sheet), Copy, Select, Delete. No Edit,
  no Reply, no Forward, no Archive.
- Reminder messages show in Notes' chat view only. They are not note cards
  in the list view, not in the tag row's counts, not in the Notes export.
- Notes stays where it is in the chat list (pinned first); only its badge
  and last line change ("Reminder: <first line>").

**The notification.**
- App closed: the usual push. The service worker shows what it shows for
  any message: "New message". Unchanged code.
- App running in the background: the page's own pop-up, title "Reminder",
  body by the existing setting (nothing, or the first 140 characters with
  "Show message text in notifications").
- App in front: nothing pops up; the badge on Notes and, if Notes is open,
  the message itself.
- Brave on Android, or no push: unread in Notes on the next open.

**Typed in Notes** (P3, last, droppable). A note whose first line starts
with `remind me` and has a time at its start or end:

- `remind me to call the bank in 8 days`, `remind me Fri 9:00 to send the
  invoice`.
- Understood: `in N minutes / hours / days / weeks`, `today 18:00`,
  `tomorrow`, `tomorrow 9:00`, a weekday, a date (`24.12.`, `24.12.26`,
  `24 Dec`, `2026-12-24`), with or without a time; `9:00`, `9am`, `9 pm`. A
  day without a time is 9:00.
- While typing, a chip above the message box shows what was understood:
  "bell Fri 25 Dec, 9:00 ✕". Tap to change, ✕ for a plain note. No chip: a
  plain note. Past 4 weeks: the chip says "Up to 4 weeks ahead" and the
  note is sent without a reminder.
- English only. Only the first line. Not inside code.

### Wire changes

**The held envelope's payload** (sealed, from me to me, `ts` = T):

```
{ t: 'sync', op: 'reminder', peer: string, id: string, q: Quote }
```

- `peer`, `id`: the message I want to be reminded of (a note: `peer` is my
  own key).
- `q`: the quote of it as of now (the existing `Quote`: id, author, kind,
  at most 200 characters; nothing of a disappearing message's text).
- The envelope's own `id` is the reminder's id (`rid`), and becomes the id
  of the message in Notes.

**The record on my devices** (an ordinary sync copy, sent when I set,
change or remove a reminder):

```
{ t: 'sync', op: 'remind', peer: string, id: string, rid: string, at: number, set: number }
```

- `at`: when; `0`: removed. `rid`: the held envelope. `set`: when I changed
  it; the newest wins, as with `pinmsg` and `note`.
- This is how my devices know the held ones: the bell and the Reminders
  chip are drawn from it. It goes into backups and device links. A device
  that was linked or restored asks the inbox once (`later` `list`) and
  drops records of reminders that are no longer held.

### Client changes

- `shared/src/payload.ts`: the two ops, encode and strict decode.
- `web/src/lib/keys.ts`: my keys of a given day (for sealing to day T).
  `web/src/lib/inbox.ts`: `holdForMe(id, at, payload)`: seal with `k =
  epochOf(at)` and `ts = at`, send `put`, wait for the answer.
- `web/src/lib/batch.ts`:
  - `remind`: set or clear `Message.rem = { at, rid, set }` and the kv index
    `reminders`.
  - `reminder`: a new row in Notes: `peer` me, `id` the envelope's id, `out:
    false`, status `received` (or `seen` if Notes is open in front), `ts`
    the arrival time, `reply` the quote, `rmd: { peer, id }`; raise
    `unread` on the Notes row, set its last line, push a `notify` effect
    (title "Reminder"). Clear the bell on the original.
  - `delete` for a reminder row (today the sync `delete` only touches my
    sent rows, `batch.ts:1344`).
- `web/src/lib/chats.svelte.ts`: `setReminder`, `removeReminder`; opening
  Notes marks reminders read and must send **no receipt** to my own key
  (`readAll`, to be checked); the quote's tap opens another chat at a
  message (`jumpTo` exists).
- After a chain `reset`: delete and put the reminders in the index again.
- When the original is deleted, expires or goes to the trash for good: the
  device that does it removes the reminder.
- `web/src/components/TimeSheet.svelte` (presets + day / hour / minute
  columns). Shared with Send later.
- `ChatView.svelte` (menu entry, bell, the reminder bubble, its menu),
  `NotePage.svelte` (bell button), `NotesList.svelte` (Reminders chip, bell
  on cards, reminder rows kept out of the cards).
- `web/src/lib/remind.ts` (pure): presets, the 4-week rule, later the
  parser.
- `web/public/sw.js`: **no change.**

### Edge cases

- **Cancel and delivery race.** `del` answers 404: it went already. The app
  then deletes the delivered reminder message on all my devices (sync
  `delete`). A notification may have shown for a moment; nothing else is
  left.
- **Change the time while it is being delivered.** The new `put` is taken
  as a new held envelope with the same id; apps drop ids they have seen
  (`batch.ts:488`). So the app uses a **new** `rid` for a changed time and
  sends `del` for the old one. If the `del` says 404, the old one arrived:
  it stays as the reminder, and the new one comes too. Accepted: two
  reminders are better than none.
- **Set on the laptop, phone closed.** At T the envelope goes to every
  device. The phone is pushed ("New message"), opens, takes the envelope and
  shows the reminder in Notes. It needs nothing it did not already have:
  the reminder carries its own quote.
- **A device that never got the original** (history not copied): the quote
  is the reminder.
- **The note was edited after I set it.** The bubble shows the note as it is
  now; the sealed quote is only the fallback.
- **The original is a disappearing message.** The quote carries no text
  (`expQuote`). If it is gone at T, the reminder says "Disappearing
  message" and the chat's name.
- **A message and a reminder in the same minute:** two unread things, one
  "New message" notification. As for two messages today.
- **Phone off at T:** the envelope waits in my inbox (retention), the push
  waits at the push service for 24 hours (`push.ts:76`).
- **I am removed from the server before T:** the inbox is wiped, reminders
  with it.
- **Time zones:** T is a moment. "Fri 9:00" set in Vilnius fires at 9:00
  Vilnius time wherever I am.
- **The seconds:** the app adds 0 to 59 random seconds to the minute I
  picked, so the push does not leave on the full minute.

### Privacy (precise)

- **My server learns:** that I hold a message to myself for time T, so that
  I have a reminder then; how many (at most 50); when I set, change or
  remove one. It holds the sealed envelope until T. All reminders have the
  same size (the smallest padding size).
- **It does not learn:** the text, the chat, the message.
- **Changed against the roadmap text:** "the text stays on my devices" is
  now "the quote (at most 200 characters) lies sealed on my server until
  T". Sealed to my own key like every sync copy that waits there for an
  offline device. See open question 15.
- **The push services** get the same empty push as for a message. They
  cannot tell a reminder from a message.
- **On the lock screen:** "New message" from a closed app. From a running
  app, what the existing notification settings allow.
- **App lock:** nothing new outside the sealed database. The reminder is a
  message row and a kv value, sealed like the rest.

### Limits

- 50 held reminders per account. One per message. From 1 minute to 4 weeks
  ahead.
- Needs a connection to set, change or remove.
- Not in P2P chats. Not on view-once messages. No repeating reminders.
- A closed app says "New message", not "Reminder".

### Cost per reminder (worked out, to be measured in P1)

Account with two devices, one closed:

| Step | DO req | Rows written | Rows read |
|---|---|---|---|
| Set: `put` frame | 0.05 | 1 + 0 or 1 (alarm moved) | up to 50 (the limit count) |
| Set: `remind` sync copy | 0.05 | 1 to 2.1 | about 2 |
| At T: the alarm | 1 | 1 (row deleted) + 1 (next alarm) | 1 + the `push` rows |
| At T: delivery to my devices | 0 | 0 to 2.1 | about 2 |
| **Total** | **about 1.1** | **3 to 7** | **under 60** |

- No Workers request at all. 1,000 reminders a day: about 1% of DO
  requests, 3 to 7% of rows written.
- Storage: about 2.5 KB per held reminder; 50 per member is 125 KB.
- **Duration is the unknown.** An alarm wakes an inbox for about 10 s; at
  128 MB about 1.3 GB-s. 1,000 a day would be about 10% of 13,000 GB-s. Not
  measured in DOCS today. Measured in P1.

---

## Part 2: Send later (to others)

The small step after Remind me. Unchanged from the first version of this
plan except that the table, the frames, the alarm and the time sheet exist
by then.

### The design

The app seals and signs the message now, with `ts` = T, and puts it into my
own inbox. At T my inbox hands it to the recipient's inbox exactly as a
send from me would arrive. Until T nothing leaves my server.

- **Why `ts` = T:** a disappearing timer counts from the sender's stamp
  (`web/src/lib/expire.ts:37-39`). Sealed with today's stamp, a 1-hour
  message scheduled for Friday would arrive dead.
- **Why about a week here and not 4:** for someone else I can only seal to a
  key their inbox hands out, and it hands out today's (`currentRkey`,
  `rkey.ts:124-129`). Today's key expires at the end of today (UTC) + 7
  days. The app makes sure it holds their key of today (one lookup if not),
  then allows T up to `min(now + 7 days, that key's expiry - 6 hours)`: 6 d
  18 h to 7 d. Four weeks would need a key lookup by day, also between
  servers. Later, if wanted (4 to 6 hours).

### What I see

- 1:1 chats, text (with reply quote, formatting, the chat's disappearing
  timer). Not in Notes, not in P2P, not with View once, not while editing.
- Long-press (right-click) on Send: **Send later…**. The same entry in the
  attach menu above View once.
- The sheet: `In 1 hour`, `Tomorrow, 9:00`, `Pick date and time…`, and "Up
  to 7 days ahead. Sealed now; the server learns when, never what."
- Toast "Scheduled for Fri 25 Dec, 9:00". Offline: "Needs a connection."
- A bar above the message box: "clock 1 scheduled · Fri 25 Dec, 9:00". Tap:
  a sheet with each one: the text, the time, **Send now**, **Edit**,
  **Change time**, **Delete**.
- Scheduled messages are not in the timeline or the chat list until sent.
  At T the message appears as a normal sent message on all my devices.
- Not delivered: it appears with "Not sent" and the usual retry.
- The recipient sees a normal message at T. Nothing says "scheduled".

### Wire

- The `later` frames above. A final failure is sent to my devices as `{ t:
  'later', id, to, s }` on every connect until one answers `ack`.
- Sync op, so every device can show, edit and resend it:

```
{ t: 'sync', op: 'later', peer: string, id: string, at: number, set: number,
  msg?: { text: string, reply?: Quote, ttl?: number } }
```

`at: 0`: cancelled. Newest `set` wins.

### Server (added to P1's path)

- Recipient on this server: a new RPC on their inbox, `heldSend(inbox,
  body)`: `takeSend` (`inbox.ts:2382`) with the push mark and without the
  certificate check, as `fedSend` does (`inbox.ts:2299`). Still checked:
  member, blocked, limits, key, signature.
- Recipient on another server (P5): what `fedOutbound` does
  (`worker/src/fed.ts:509-602`), started from the inbox: trusted list, a
  fresh certificate (`issueCert`, `worker/src/util.ts:149`), the server's
  signature. The shared part moves into one function both use.
- 202: delete the row, tell my devices. 429, 503, 507, no answer: retry
  after 1, 5, 15, 60 minutes, then hourly, marked as a retry
  (`inbox.ts:2526`), until 10 minutes before the key expires. 400, 403,
  410, out of time: failed; the row stays without the envelope until an
  `ack`.

### Client

- `sendLater(to, id, at, payload)` in `web/src/lib/inbox.ts`: today's key
  for `to` (else `lookup`, `inbox.ts:1133`), seal with `ts = at`, `put`.
- Scheduled messages live in kv (`later:<id>`), not in `messages`, until
  sent: timeline, search, export and chat list untouched. Each device turns
  the item into a sent row at T.
- Blocking or removing the contact, or deleting the chat: `del`.

### Edge cases

- **Their key rotates before T.** Expected. The envelope is sealed to the
  key of the day I scheduled, usable 7 more days; the limit keeps T inside.
- **They add a device.** It has the chain; it reads the message.
- **They start a new chain.** The message can't be opened; my side shows one
  tick for ever. Same as for any message sent just before such a reset.
- **Disappearing timer.** Counts from T. A timer changed before T does not
  reach the held message; Edit reseals.
- **View once.** Not offered: my devices keep no content of a view-once
  message I send (`payload.ts:335-339`), so it could not be edited or
  resent.
- **Edit.** A new `put`, same id. **Cancel.** `del`; 404 means "Already
  sent", and the app offers Delete for everyone. **Send now.** `del`, then
  a normal send.
- **I am removed before T:** inbox wiped, nothing sent. **They block me or
  leave:** their inbox answers 202 and drops it, as today
  (`inbox.ts:2410`, `:2415`, `:2418`).
- **Another server:** mine holds it, mine fires. The other one sees nothing
  until T. Down or off the list at T: retries, then "Not sent".
- **Groups:** one envelope per member (no fan-out on the server). Someone
  removed before T still gets their sealed copy; someone added gets
  nothing. Not in the first version (P6).
- **Photos and files:** the file would reach their inbox days early
  (`payload.ts:69`). Not in the first version.

### Privacy

- **My server learns, when I schedule:** that I scheduled, to whom, the
  exact time, the size bucket. It holds the sealed envelope up to a week.
- **The recipient's server** gets nothing before T, then an ordinary
  envelope. One weak hint: it names a key up to 7 days old, which ordinary
  messages from a once-a-week writer do too.
- **Forward secrecy** stays at 40 days.

### Limits and cost

- 1:1, text, 20 scheduled per account, 2 minutes to about 7 days.
- Against a normal message: one DO request more, one Workers request less,
  about 3 rows written more, one more inbox wake (mine, at T). Plus one key
  lookup when the key held is not today's.

---

## Where the idea is weak (after the owner's decision)

1. **A closed app says "New message", not "Reminder".** That is the price of
   leaving the service worker alone, and I think it is the right trade: the
   badge is on Notes and the message says what it is.
2. **Reminders pile up in Notes.** Every reminder leaves a message there.
   That is the wanted record, but 200 of them between the notes is clutter.
   Kept out of the list view and the export; deletable; and a later, small
   step could clear reminder messages older than 30 days. Not built now.
3. **The typed form** still costs more than it gives (4 to 6 hours, one
   language, "wrong day" bugs). Narrow, with the chip, last, droppable.
4. **4 weeks is a choice, not a wall** (see "Why 4 weeks works"). If a year
   is ever wanted, it is the two numbers in the `put` rule and `secretFor`;
   the mechanism stays the same.
5. **Send later in groups and with media** double the work and leak (a
   removed member still gets it; a file arrives early). Out of v1.
6. **Holding a contact's envelope in the recipient's inbox** would save
   6 to 8 hours but makes cancel uncertain across servers. Still advised
   against.

## Phases (agent hours, padded)

Docs for each feature go into DOCS.md in the same change.

| | What | Hours | First version |
|---|---|---|---|
| P0 | `TimeSheet.svelte`, `remind.ts` (presets, the 4-week rule), `scripts/remind-test.ts` | 3 to 4 | 4 to 6 |
| P1 | Server: `sched.ts`, the alarm as scheduler, `later` table and frames, delivery to myself with push, schema v18, tests, rows and duration measured | 7 to 10 | 6 to 9 |
| P2 | Remind me in the app: sealing to day T, the two ops, the reminder message in Notes (unread, quote, jump to another chat), bell, Reminders chip, change, remove, backup and link, re-put after a reset | 9 to 13 | 15 to 21 (app + service worker) |
| P3 | Typed form in Notes: parser and chip (droppable) | 4 to 6 | 3 to 5 |
| | **Remind me** | **23 to 33** | **28 to 41** |
| P4 | Send later, 1:1 text, one server: hand-over RPC, retries, failures; app: fresh key, kv items, `later` op, bar and sheet, edit, cancel, send now | 9 to 13 | 14 to 20 |
| P5 | Send later to a contact on another server | 4 to 6 | 4 to 6 |
| | **Send later** | **13 to 19** | **18 to 26** |
| P6 | Optional: Send later in groups | 5 to 8 | 5 to 8 |
| P7 | Last pass: README, Known limits, measured free-plan numbers, landing cards | 2 to 3 | 3 to 4 |
| | **Total without groups** | **38 to 55** | **49 to 71** |

Saved: 11 to 16 hours. Where: no service-worker work (5 to 7), no wake list
and reconcile (about 3), no "due until done" state and banner (about 2),
Send later reuses P1 (about 5). P1 itself grows by an hour: it now holds
envelopes, not just times.

Order: P0, P1, P2, then P3 (or skip it), then P4, P5, P7. P6 only on a yes.

## Tests

**Unit scripts (`scripts/`):**

- `remind-test.ts`: presets at edge times (23:30, month end, a
  daylight-saving change), the 4-week rule to the minute, later the parser
  (each accepted form; must-not-match: "remind me" in the middle, in code,
  the past, `in 0 days`, `31.02.`, past 4 weeks).
- `later-test.ts` (new): the `put` rule as a pure function: to myself (`k`
  must be the day of `at`, also across midnight UTC; 28 days and one minute
  refused) and to others (the two limits, the key rule at day borders); the
  retry steps; `parseClientFrame` for the new frames.
- `inbox-test.ts` (add): `sched.ts`: what is due and the next alarm for
  every mix; cleanup never lost when held envelopes come first; nothing due
  sets no alarm.
- `e2e-test.ts` (add): seal to my key of day T today, open it with the
  clock at T, on a second device made from a link, and from a backup; a
  reset chain can't open it.
- `batch-test.ts` (add): `remind` (newest `set` wins, any order),
  `reminder` (row in Notes, `out: false`, unread raised once, not twice on
  a replay; `seen` when Notes is open), `read` clears it, `delete` removes
  it, `later`.
- `notes-test.ts` (add): reminder rows are no note cards, not counted in
  the tag row, not exported.
- `backup-test.ts`, `lock-test.ts` (add): the reminder index and scheduled
  items survive a backup, a link, the lock turned on and off.

**Smoke checks on local servers** (`npm run smoke`, `smoke:rows`,
`smoke:fed`; move `worker/.wrangler/state` aside first, stop every wrangler
and workerd child after; in `DEV_MODE` the smallest "ahead" is 2 seconds and
a push endpoint may be `localhost`, `worker/src/push.ts:52`):

- A reminder 3 s ahead, sealed to today's key: nothing before T; at T both
  devices of the account get the envelope, the fake push endpoint gets one
  empty POST with the headers of a message push. A device in front: no
  push.
- `put` with `k` of another day than `at`: 410. With `at` 29 days ahead:
  400. The 51st: 507.
- `del` before T: 200 and nothing arrives. `del` after T: 404.
- A stored message and a held envelope together: the envelope is delivered,
  and the cleanup alarm is still set for its own time.
- `smoke:rows`: rows for set, fire, remove, against the table above.
- Send later (P4): nothing before T, one message after, `ts` = `at`; edit;
  cancel; recipient over its limit (retried, delivered once); recipient
  offline (stored once, pushed). `smoke:fed` (P5): between two local
  servers; the other one stopped at T: "Not sent".

**By hand, before each ship:** Chrome on Android (installed), an installed
iPhone app, a computer with the browser closed at T, Brave on Android
(unread in Notes on open), each with the app lock on and off; a reminder
set on one device and read on the other.

## Risks

1. **The alarm change breaks retention cleanup.** Pure function, tests, the
   meter before and after, the "cleanup still armed" smoke check.
2. **Duration on the free plan is not measured.** If P1 shows more than
   about 2 GB-s per wake: lower the limits, or round T to 5 minutes so
   several share a wake.
3. **An unread message in Notes is new ground.** Everything that assumes
   "Notes rows are mine" must be looked at: the list view, the note page,
   export, receipts on read, edit and delete rules, search results. P2's
   hours include that; the tests above pin it.
4. **Sealing to a future key is a new thing for the app.** Only for
   envelopes to myself, only through `put`; the normal send path keeps its
   rule.
5. **A wrong device clock at the day border** would pick the wrong day. The
   app uses the server-corrected clock, and the inbox checks `k` against
   `at`.
6. **Hours.** `ChatView.svelte` is 6,255 lines.

## Found while checking (no blocker)

1. A copy to myself never pushes today (`inbox.ts:2419`, `:2140-2158`). The
   delivery of a held envelope to myself must ask for the push itself.
2. From my own key only `sync` payloads are acted on (`batch.ts:537-539`).
   So the reminder is a new `sync` op, not a `text` message.
3. The sync `delete` only touches rows I sent (`batch.ts:1344`). The
   reminder row is `out: false`; the rule gets one more case.
4. Opening a chat marks received rows read and may queue a read receipt to
   the chat's key. For Notes that key is mine: `readAll` must send none.
   To be checked first thing in P2.
5. `mine(now)` gives only today's keys (`keys.ts:202-207`). A method for a
   given day is added; `day(e)` under it already does the work.

## Open questions for the owner (numbering kept)

1. ~~Wake the whole account or only devices that know the reminder?~~
   **Dropped.** There is no wake list. The held envelope goes to every
   device of mine, like any message.
2. **What does the notification say?** Changed. Closed app: "New message",
   as for any message (service worker untouched). Running app: "Reminder",
   and the text only if "Show message text in notifications" is on.
   Recommended: accept.
3. ~~May reminder times sit outside the sealed database?~~ **Dropped.**
   Nothing sits outside it.
4. **Where is the list?** Same answer, sharper: the "Reminders" chip in the
   Notes tag row lists the held ones (not yet delivered). Delivered ones are
   messages in Notes.
5. **The typed form: keep, narrow, or drop?** Unchanged. Recommended:
   narrow, with the chip, built last (P3), dropped if hours run out.
6. **Defaults:** a day without a time is 9:00; "This evening" 18:00; "Next
   week" Monday 9:00. Unchanged.
7. **Repeating reminders?** Unchanged: no. "Remind me again" on the
   delivered message covers it.
8. ~~My inbox or the recipient's?~~ **Decided:** mine.
9. **Photos and files in Send later v1?** Unchanged: no.
10. **Groups in Send later?** Unchanged: not in v1 (P6 later, or never).
11. **Limits:** 50 reminders, 20 scheduled messages, fixed constants.
    Unchanged. New numbers: 4 weeks and 7 days.
12. **Should the recipient see "scheduled"?** Unchanged: no.
13. **A week or four weeks?** Changed. Reminders: 4 weeks (decided), by
    sealing to my own key of the delivery day. Send later to others stays
    at a week; 4 weeks there needs a key lookup by day. Recommended: leave
    it.
14. **Send later right after Remind me, or wait?** Changed. It is now 13 to
    19 hours on a path that Remind me has already proven. Recommended:
    build P4 after two weeks of using Remind me, P5 with it.
15. **New. Does the held reminder carry the quote (sealed, at most 200
    characters), or only which message?** With the quote, a device without
    the original still shows what the reminder is about; the price is that
    sealed text of mine lies on my server until T. Recommended: with the
    quote.
16. **New. A reminder for a note I delete or trash before T:** remove the
    reminder with it? Recommended: yes, when the note is deleted for good;
    a note in the trash keeps it (the quote still says what it was).
17. **New. Do reminder messages in Notes clear themselves?** Recommended:
    not now. Decide after a month of use (weak point 2).
