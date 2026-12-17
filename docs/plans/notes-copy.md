# Notes: an encrypted copy on the server (plan, 17.12.26)

Nothing is built. Not approved for building yet (owner, 17.12.26).

**Owner's answers to the open questions (17.12.26):**
1. Photos and files in the first build: **yes** (P4 stays in).
2. Cap: **100 MB per member by default** (admin can change it, 0 to
   1,024). Still nothing is kept until a person turns the copy on: the
   per-person switch stays off by default.
8. Pinned note in the copy: **no**. No "meta" record; a restored device
   doesn't get its pin back.
All other questions (3 to 7, 9 to 13): **the plan's picks** below.

This is the plan to read first. Line numbers are as of
17.12.26 (commit b2ee082, inbox schema v18) and will drift; go by the
function names.

**The idea (owner, 17.12.26):** opt-in, off by default. Notes only, never
chats. One sealed record per note in my own inbox (InboxDO), plus the
note's photos and files kept there. The key comes from the account's seed
(HKDF, own label), so every device that has the account opens the copy.
A switch on the Notes info page; the admin must allow it, with a size cap
per member; turning it off deletes the copy; a new or restored device
pulls the copy.

## Short version

- **Records:** table `ncopy` in my InboxDO, one row per note, sealed
  (XChaCha20-Poly1305, key from the seed), padded to 1 / 2 / 4 / 8 / 16 /
  32 KB. The record id is an HMAC of the note id, not the note id.
- **Files:** table `nfiles` in the same InboxDO (no R2: none is bound, and
  chunks in DO SQLite is what cha7 has). Same chunk format as today's
  blobs, uploaded with `keep=1`, never touched by `blobdone`, the device
  sweep or retention. A long note's text is one such file.
- **Who writes:** the device where I made the change. Replace is
  compare-and-swap on a keyed tag of the content (`h`); on a clash the
  server hands back what it has, the app merges with the same newest-wins
  rules as today (`edited`, `archAt`, `trashAt`) and puts again.
- **Delete** leaves a small mark (no content) for 1 year, so a device that
  was away for months deletes the note too and does not put it back.
- **On / off lives on the server** (`hot.nc`), told to every device in
  `hello`. No new sync op, no change to backups, links or passkey data.
- **Transport:** WebSocket frames `ncopy` (20 frames = 1 request), up to
  64 records per frame. Files over the existing `PUT .../blob/...`.
- **Cost:** an edit is 1 frame, about 1 row read, 1 to 2 rows written. A
  first upload of 1,000 text notes is about 20 frames, 1,000 rows read,
  1,020 written (1% of the day's 100,000). A restore of them is 6 frames
  and 1,000 rows read.
- **Effort:** about 19.5 agent hours in 6 phases. Text only (P0 to P3, P5)
  is about 16.5.

## Where the idea is wrong or weak (read this first)

1. **"Lose every device with no backup and the notes are gone" stays
   true.** The copy opens only with the seed. No device, no backup file
   and no passkey means no seed, so the copy is ciphertext nobody can
   open. What the copy really fixes:
   - a **passkey restore** brings no messages at all today
     (`PasskeyPayload = Omit<Payload, 'seed' | 'messages'>`,
     web/src/lib/backup.ts:230): with the copy, notes come back;
   - a **backup file** is as old as the day it was saved, and has no
     photos or files (DOCS.md "Backup": "Photos, audio and files are
     never in the file");
   - a **linked device** gets only the newest messages that fit and no
     files (web/src/lib/link.ts:202-205, `newestThatFit`).
   So the honest pitch is "passkey backup + Notes copy = notes and their
   photos survive losing every device". The switch must say that the key
   still has to be kept (wording below).
2. **"My server" is the wrong word.** For a member who is not the admin it
   is somebody else's server. Use "the server".
3. **"Removed on delete" is not enough.** A device that was away longer
   than the retention (30 days) never gets the `delete` sync op. With the
   row simply gone, that device cannot tell "deleted elsewhere" from "never
   uploaded", and puts the note back. So a delete leaves a mark (id only,
   no content) for 1 year.
4. **"A new device pulls everything" is right for text, wrong for files.**
   Pulling every photo and video at once costs one request per chunk and
   fills a phone. Records come at once; files come like any media today
   (auto-download rules, or on tap).
5. **The promise changes.** Today: "the server only relays, sync copies are
   deleted once delivered". With this on, notes have **no forward
   secrecy**: whoever gets the seed later (a stolen backup file with its
   passphrase, a stolen passkey, an unlocked device) and can ask the
   server opens every note ever kept, trashed ones too. The owner said
   this; DOCS, the white paper and the landing page must say it too
   (P5), or their "only relays" lines become false.
6. **Trash "for 30 days" cannot be enforced by the server.** Trash state is
   inside the sealed record. A trashed note leaves the copy when one of my
   devices next runs its trash sweep. No device for 3 months: the trashed
   note sits on the server for 3 months.
7. **Photos and videos, not text, are the whole cost.** 10,000 text notes
   are about 20 MB. One 25 MB video is one 25 MB video. The Free plan
   gives the account 5 GB for everything (DOCS.md "Staying within the
   Cloudflare Free plan"). Hence a cap per member and files as their own
   phase.

**A cheaper option exists, and I do not recommend it:** one sealed
snapshot of all note texts, uploaded at most once a day (the passkey data
blob's pattern, worker/src/registry.ts:412-441). About 4 agent hours.
It loses up to a day of edits, has no photos and re-uploads everything on
any change. The per-note design is 4 times the work and is the one worth
having.

## What exists today (checked in code)

**Notes are message rows in a chat with my own key.**
- `isNotes(pub)` is `pub === this.me.pub` (web/src/lib/chats.svelte.ts:581).
  A note is a `Message` row (web/src/lib/db.ts:241-328) for which `isNote`
  holds (web/src/lib/notes.ts:95: not `sys`, `deleted`, `once`, `rmd`).
  An album is several rows with one `al`.
- New note: `addNote` (chats.svelte.ts:3368) → `enqueue`
  (chats.svelte.ts:4090): stored at once as `sent`, nothing goes to anyone.
- Edit: `edit` (chats.svelte.ts:3331-3361), stamp `at = max(now, edited+1)`.
- Archive / trash: `setNoteTrashed` (chats.svelte.ts:1100) and its archive
  twin just above; stamps `archAt`, `trashAt`.
- Delete for ever: `deleteForMe` / `deleteManyForMe` → `removeLocal`
  (chats.svelte.ts:3549-3584). The row is dropped: **no tombstone on the
  device**.
- 30-day purge: `sweepTrash` (chats.svelte.ts:1148), per device, "nothing
  is sent".
- Clear history: `clearHistory` (chats.svelte.ts:2694), local only.

**Sync between my devices only happens when I have a second device.**
- `syncOut` does nothing unless `this.multi` (chats.svelte.ts:1441-1443).
  `edit` builds the copy only `if (this.multi)` (chats.svelte.ts:3356).
  So the copy needs its own path; it cannot ride on sync.
- Ops (shared/src/payload.ts:330-418): `msg` (332), `edit` with `at` (362),
  `delete` (363), `note` with `arch` / `trash` and `at` (392).
- Applying them (web/src/lib/batch.ts, `Planner.sync`, 1207): `note`
  newest `at` wins (1248-1267); `edit` newest wins, tie: the text that
  sorts last (1402-1422); `delete` in my notes drops the row (1423).
- Sync envelopes sit in my inbox until every device acked, or the
  retention (30 days) ends.

**Long notes and files.**
- Text over 10 KB (up to `MAX_NOTE_BYTES`, 1 MB, payload.ts:545) travels
  as an encrypted file: `noteCopy` (chats.svelte.ts:1172) makes a fresh
  `BlobRef`; `uploadSelfCopy` (4047) uploads it to my own inbox and says
  `blobdone` for this device; the other device runs `fetchNote` (1187).
  With one device nothing is uploaded at all.
- A file is chunks of 1.5 MB (`CHUNK_BYTES`, shared/src/blob.ts:25), each
  sealed with a per-file key (web/src/lib/blobcrypt.ts:26-35,
  deterministic for a ref and content). Upload:
  `PUT /inbox/<to>/blob/<id>/<idx>?n=<total>` (web/src/lib/media.ts:432);
  download: signed `GET` (media.ts:493).
- **Where:** table `blobs` in the recipient's InboxDO
  (worker/src/inbox.ts:562-566). No R2 anywhere (wrangler.jsonc has only
  the two Durable Object bindings).
- **How a file is deleted today**, five ways, all of which a kept file
  must escape: `blobDoneOne` when every device has it (inbox.ts:1884-1910),
  `sweep` after a device went (1921-1931), retention in `cleanup`
  (`DELETE FROM blobs WHERE created < ?`, 3183), a removed sender (2327),
  the shared-file grace (1940-1952). `cleanup` also sets the next alarm
  from `MIN(created)` of `blobs` (3192-3200).
- Caps: 200 MB per inbox, 50 MB per sender, 120 chunk uploads a minute
  (blob.ts:42-45); the admin's `maxFileMB` (inbox.ts:869).

**Identity and keys: every way onto a new device carries the seed.**
- The account is one 32-byte seed (web/src/lib/identity.ts:14-24, 51-58).
- Backup file: `seed` in the payload (backup.ts:41, 175).
- Device link: `identity.seed` in the bundle (link.ts:42, 201-210).
- Passkey restore: the wrap is the sealed seed
  (web/src/lib/passkeycrypto.ts:10, 63-66).
- Precedent for a seed-derived key with its own label, and for sealed data
  kept on the server by choice: `dataKey = HKDF(seed, "data")`
  (passkeycrypto.ts:45, 58), table `pkdata` (registry.ts:244).
- The rotating keys (web/src/lib/keys.ts) are not touched.

**InboxDO.**
- `SCHEMA_VERSION = 18` (inbox.ts:217). `hot` is one KV value read on
  every wake (inbox.ts:245-268).
- Frames come through `onFrame` (inbox.ts:2152); the model to copy is
  `onLater` (2926): rate limit, answer frame, one synchronous piece.
  A frame is at most 128 KB of text (`MAX_WS_FRAME_CHARS`, 321).
- `hello` (inbox.ts:1412-1428) tells the app the server's limits; the app
  takes them in `onHello` (chats.svelte.ts:500).
- One alarm: `alarm` (3098), `cleanup` (3166), `cleanupBy` (834).
- Admin settings: `ServerConfig` (shared/src/config.ts:6-49), clamped by
  `parseConfig` (config.ts:95); the registry tells every inbox with
  `configChanged` (registry.ts:1038 → inbox.ts:749), which runs a cleanup
  within a minute.
- A removed member: `wipe` (inbox.ts:695) calls `storage.deleteAll()`.
- The admin's Usage card: `storeReport` (inbox.ts:762) reads one row per
  stored message and chunk.
- The daily read cap per inbox (`overReadCap`, inbox.ts:1250; default
  300,000 rows) and the dev meter.

## What I see (exact places and wording)

### Notes info page (ChatView.svelte, the `{#if notes}` section at 3826)

A new block above "Export notes", only when the server allows it
(`hello.nc.cap > 0`):

> **Keep an encrypted copy on the server** [switch]
>
> Off: "Your notes are on your devices and in your backup only."
>
> On: "212 notes · 14 MB of 100 MB · up to date"
> (or "Copying 120 of 800…", "3 changes waiting for a connection",
> "Full: new notes are not copied")
> Buttons: **Check now**

Small text under it, always:

> "Only your account key opens the copy. The server can't read it. It sees
> how many notes there are, about how big each is, and when one changes.
> Notes only, never chats."

Turning on asks first:

> **Keep a copy of your notes on the server?**
> "Notes, their photos and files are encrypted on this device and kept on
> the server until you turn this off. Anyone who gets your account key
> (your backup file and its passphrase, or your passkey) can open the
> copy."
> [Cancel] [Keep a copy]

If no passkey is saved and no backup file was ever made, one more line in
that dialog, with a link each: "The copy is no use without your account
key. Save a **passkey** or a **backup file** too."

Turning off asks first:

> **Delete the copy on the server?**
> "Your notes stay on this device and on your other devices. The copy is
> deleted for all of them."
> [Cancel] [Delete the copy]

When the server does not allow it (`cap` 0): the block is not shown.
When the admin turned it off while I had a copy: "The admin turned server
copies off. Your copy is deleted on 16 Jan. Your notes stay on your
devices." (switch off and disabled).

A file that is not on this device and not in the copy: "3 photos or files
are not on this device and were not copied." (another device of mine that
has them copies them on its next check).

### Notes (the quiet backup line, ChatView.svelte:3605)

With the copy on, "Last backup: 9 days ago · Back up" is shown only when
there is neither a passkey nor a backup file: "Your server copy needs your
account key: · Back up".

### A new or restored device

After a passkey restore, a backup restore or a link, the first `hello`
says the copy is on. Notes shows "Getting your notes from the server…
(120 of 800)". Photos and files appear as they do after a link today and
load on tap or by the auto-download rules.

### Settings › Admin › Server settings (Home.svelte, the list at 376)

> **Notes copy per member** [ 0 ] MB
> "0: off. Members can keep an encrypted copy of their notes, photos and
> files on this server, up to this size each. It uses the server's
> storage: 12 members × 100 MB = 1.2 GB of the 5 GB a Free plan has.
> Setting it to 0 deletes existing copies after 30 days; a lower number
> deletes nothing, but a member over it can't add."

### Settings › Admin › Usage today (Usage.svelte)

One more line in "What cha7 stores": "Notes copies: 3 members, 41 MB".

## Wire changes (exact shapes)

No new payload type, no new sync op, no envelope change:
`PROTOCOL_VERSION` stays 5 (shared/src/protocol.ts:17). App and server go
out in one deploy; all clients update (no old-format support).

### `hello` (protocol.ts:292), one optional field

```ts
/** Notes copy. `cap`: bytes the admin allows per member (0: not allowed). `on`: this account keeps one.
 *  `n`, `b`: records and bytes kept now (records and files). `end`: the admin turned copies off; the copy is deleted then (ms). */
nc?: { cap: number; on: boolean; n: number; b: number; end?: number };
```

### Client → server (`ClientFrame`, protocol.ts:362)

```ts
| { t: 'ncopy'; q: number; op: 'on' | 'off' }
/** Up to NCOPY_BATCH (64) records, the frame under 100,000 characters.
 *  `id`: record id. `base`: the tag I think the server has ('' none; '-' put over a delete mark).
 *  `h`: the new tag. `d`: the sealed record, base64url. */
| { t: 'ncopy'; q: number; op: 'put'; recs: { id: string; base: string; h: string; d: string }[] }
/** Delete records (they become marks) and kept files. */
| { t: 'ncopy'; q: number; op: 'del'; ids: string[]; files?: string[] }
/** Ids, tags and sizes, 500 a page, in id order. */
| { t: 'ncopy'; q: number; op: 'list'; after?: string }
/** Kept files: id and size, 500 a page. */
| { t: 'ncopy'; q: number; op: 'files'; after?: string }
/** Whole records in id order, as many as fit 256 KB (a blank device). */
| { t: 'ncopy'; q: number; op: 'pull'; after?: string }
/** These records (up to 64); the answer has as many as fit 256 KB. */
| { t: 'ncopy'; q: number; op: 'get'; ids: string[] }
/** Only the tags of these records (up to 200): the cheap check. */
| { t: 'ncopy'; q: number; op: 'tags'; ids: string[] }
```

### Server → client (`ServerFrame`, protocol.ts:279)

```ts
/** Answer to on / off (s: 200, 403 not allowed, 429), and sent to every socket of the account when it changes. */
| { t: 'ncopy'; op: 'state'; q?: number; s: number; nc: { cap: number; on: boolean; n: number; b: number; end?: number } }
/** s: 200, 403 (copy is off or read-only), 429. Per record: 200 stored; 409 the tag differs
 *  (`h`, `d`: what is kept); 410 a delete mark is there; 413 too big; 507 the cap is reached. */
| { t: 'ncopy'; op: 'put'; q: number; s: number; res: { id: string; s: number; h?: string; d?: string }[]; n: number; b: number }
| { t: 'ncopy'; op: 'del'; q: number; s: number; n: number; b: number }
/** recs: [id, h, size]. gone: ids with a delete mark. */
| { t: 'ncopy'; op: 'list'; q: number; s: number; recs: [string, string, number][]; gone: string[]; next?: string }
| { t: 'ncopy'; op: 'files'; q: number; s: number; files: [string, number][]; next?: string }
/** `miss` (get only): asked for and neither kept nor marked. */
| { t: 'ncopy'; op: 'pull' | 'get'; q: number; s: number; recs: { id: string; h: string; d: string }[]; gone: string[]; next?: string; miss?: string[] }
/** [id, tag]; tag '' = not kept, '-' = delete mark. */
| { t: 'ncopy'; op: 'tags'; q: number; s: number; tags: [string, string][] }
```

Shapes checked in `parseClientFrame`: `id` is 22 base64url characters
(`MSG_ID_RE`), `h` 16 base64url characters, `base` is `''`, `'-'` or a tag,
`d` base64url of 1,064 to 32,808 bytes (a bucket + 40), `q` an integer
below 2^31.

### Kept files (HTTP, the existing blob path)

- Upload: `PUT /inbox/<me>/blob/<id>/<idx>?n=<total>&keep=1`, signed with a
  new context so `keep` cannot be added or taken away on the way:
  `CTX_BLOB_KEEP = 'cha7-blobkeep-v1'`, same fields as
  `blobPutSigningBytes` (blob.ts:70). Only `from === inbox`. Never through
  another server (`fedBlob` refuses it).
- Download: the same signed `GET` as today. The owner's GET looks in
  `blobs` first, then in `nfiles`. A reader's GET (group media) never
  looks in `nfiles`.
- Delete: the `del` frame's `files`.

### The record (client only; the server sees `id`, `h`, `d`)

Keys, in a new pure file `web/src/lib/notecopy.ts` (the pattern of
passkeycrypto.ts:45):

```
k(label) = HKDF-SHA256(ikm = seed, salt = "cha7-notes-copy-v1", info = label, 32 bytes)
recKey  = k("rec")    seals records
idKey   = k("id")     record id = HMAC-SHA256(idKey, note id)[0..16], base64url (22 chars)
tagKey  = k("tag")    tag h     = HMAC-SHA256(tagKey, id | canonical record)[0..12], base64url (16 chars)
fileKey = k("file")   a long note's file (below)
```

- **Canonical record:** JSON with a fixed key order and nothing that is
  per device: `{v:1, id, ts, kind, text, edited?, reply?, fwd?, media?
  {id, key, nb, n, size, kind, mime, w?, h?, dur?, wave?, thumb?, fname?},
  al?, card?, loc?, arch?, archAt?, trash?, trashAt?, note?, imported?,
  react?}`. Left out: `status`, `starred`, `rcv`, `mts`, `media.have`,
  `uploaded`, `error`, `asked`, `removed`, `rd`.
- **Padding:** `[length, 4 bytes][JSON][zeros]` up to 1, 2, 4, 8, 16 or
  32 KB. A record that does not fit 32 KB has its text moved to a file
  (as a long note).
- **Seal:** `seal(recKey, AD, padded)` from lockcrypto.ts (random 24-byte
  nonce), `AD = canonical('cha7-ncopy-v1', [my key, record id])`: the
  server cannot hand out another record or another account's in its place.
- **A long note's file** has a ref worked out from the text, the same on
  every device: `HKDF(fileKey, note id | SHA-256(text))` → 64 bytes → id
  (16), key (32), nonce prefix (16); `size` = the text's bytes. Another
  text gives another key, so no nonce is ever used twice with different
  data. The record carries it as `note` and the title-and-tags caption as
  `text`, exactly like the `msg` sync op (payload.ts:354). With the copy
  on, `noteCopy` (chats.svelte.ts:1172) uses this ref for the sync op too:
  one upload serves both.
- **One more record, "meta":** id = HMAC(idKey, "meta"), content `{v:1,
  meta:1, pin?, pinAt?}`: the pinned note (the chat row's `pinMsg`,
  `pinMsgAt`, db.ts:168-170). Newest `pinAt` wins.

## Server changes (worker/src/inbox.ts, schema v19)

```sql
-- v19: the owner's notes copy (shared/src/ncopy.ts). One sealed record per note.
-- A delete mark: d NULL, h '', sz 0, at = when (ms). at is 0 for a record: no edit time is kept.
CREATE TABLE IF NOT EXISTS ncopy (
  id TEXT PRIMARY KEY, h TEXT NOT NULL, sz INTEGER NOT NULL, at INTEGER NOT NULL, d BLOB
) WITHOUT ROWID;
-- Kept files of notes. Like blobs, but nothing deletes them except the owner (del, off) and wipe.
CREATE TABLE IF NOT EXISTS nfiles (
  id TEXT NOT NULL, idx INTEGER NOT NULL, total INTEGER NOT NULL, size INTEGER NOT NULL, data BLOB NOT NULL,
  PRIMARY KEY (id, idx)
);
```

No migration write for old inboxes (both tables are `IF NOT EXISTS`).

`hot.nc?: { n: number; b: number; f: number; end?: number; day?: number; w?: number }`:
live records, bytes (records and files), files, the admin-off date, and
the record writes of UTC day `day`. Not set: the copy is off. Kept exact;
written once per frame that changed a count or a size (most edits stay in
their size bucket and write nothing here).

New, by piece:
- **`onNcopy`** next to `onLater`. `rateOk('ncopy', NCOPY_FRAMES_PER_MINUTE)`.
  - `on`: 403 if `cfg().notesCopyMB` is 0, else sets `hot.nc` and tells
    every socket (`state`).
  - `off`: drops both tables' rows (try `DROP TABLE` + create and read the
    meter: if it bills fewer rows than `DELETE`, use it), deletes
    `hot.nc`, tells every socket.
  - `put`, per record, in one synchronous piece: read `h, sz` of the row (1
    row); no row and `base` '' → insert; a mark and `base` '-' → insert;
    a mark otherwise → 410; `h === base` → replace; else 409 with the
    kept `h`, `d`. Before a write: size bucket valid (413), `b + growth <=
    cap` (507), day's writes under `NCOPY_WRITES_PER_DAY` (429 for the
    frame). The rule itself is a pure function in `shared/src/ncopy.ts`
    (`ncopyStep(stored, base)`), like `laterPutCheck`.
  - `del`: a record becomes a mark (`UPDATE`, 1 row); a mark for an id
    never kept is still written (a device may hold that note). Files:
    `DELETE FROM nfiles WHERE id = ?`.
  - `list`, `files`, `pull`, `get`, `tags`: plain range reads on the key.
    A full `list` (it reads every row anyway) also sets `hot.nc.n`, `b`
    right if they drifted, and deletes marks older than `NCOPY_MARK_DAYS`
    (365). No alarm for marks.
- **`takeChunk`** (inbox.ts:957): with `keep=1`: owner only, not remote,
  copy on and not read-only, `maxFileMB` as today, `b + size <= cap`
  (507), insert into `nfiles` (`ON CONFLICT DO NOTHING`), count it in
  `hot.nc`. It does **not** call `cleanupBy`: a kept file sets no alarm.
- **`handleBlobGet`** (inbox.ts:1033): owner's GET falls back to `nfiles`.
- **`hello`** (1412): `nc` from `cfg()` and `hot.nc`, no row read.
- **`blobdone`** (2198): unchanged. It only looks in `blobs`, so a kept
  file is never deleted by it.
- **`cleanup`** (3166): unchanged for `blobs`. One addition: if `hot.nc.end`
  is set and past, the copy is deleted like `off`; the returned next time
  takes `hot.nc.end` into account.
- **`configChanged`** (749): `notesCopyMB` now 0 and a copy exists → set
  `hot.nc.end = now + 30 days` (puts and keep uploads answer 403; reads
  work). Above 0 again → `end` is removed. Lower than what is kept:
  nothing is deleted; growth answers 507.
- **`storeReport`** (762): adds `notes: hot.nc.n`, `noteBytes: hot.nc.b`
  (no row read). `InboxStore` (shared/src/usage.ts:154) and the Usage
  card get the two fields.
- **`wipe`** (695): unchanged; `deleteAll()` takes the copy with it.
- **`sweep`, `blobDoneOne`, retention:** unchanged, which is the point of
  a second table.

`shared/src/config.ts`: `notesCopyMB: number`, default **0**, range
`[0, 1024]`. `shared/src/ncopy.ts` (new): limits, the size buckets, the
put rule, the frame checks. `shared/src/prefilter.ts:116-131`: nothing
(the `keep` query is checked in the inbox; the signature covers it).

Limits (constants in `shared/src/ncopy.ts`):

| | |
|---|---|
| `NCOPY_BATCH` | 64 records per frame |
| `NCOPY_MAX_RECORD` | 32 KB padded |
| `NCOPY_MAX_ROWS` | 20,000 records and marks per account |
| `NCOPY_WRITES_PER_DAY` | 20,000 record writes per account and UTC day |
| `NCOPY_FRAMES_PER_MINUTE` | 240 |
| `NCOPY_MARK_DAYS` | 365 |
| `NCOPY_OFF_GRACE_DAYS` | 30 |
| cap | `notesCopyMB`, records and files together |

## Client changes

New files: `web/src/lib/notecopy.ts` (pure: keys, record ids, canonical
record, padding, seal / open, tag, merge, the long note's ref) and
`web/src/lib/notecopy-run.ts` (the queue and the flows; talks to the
inbox). `web/src/lib/inbox.ts`: send `ncopy` frames and resolve answers by
`q` (next to the `later` handling at 883).

**State.** `chats.copy = { cap, on, n, b, end }` from `hello` and `state`
frames (`onHello`, chats.svelte.ts:500). kv `ncq`: the notes waiting to be
put, `{ [note id]: { base, rev } }`, and the record ids waiting to be
deleted. kv `ncFiles`: kept file ids this device knows of. kv `ncSeen`:
last connect and last full check.

**Marking a note as changed** (only for what I did on this device, never
for an applied sync op), in: `enqueue` for notes (4090; covers `addNote`,
photos, albums, `importNotes`), `edit` (3331), the archive setter and
`setNoteTrashed` (1100), my reaction in notes (3490, 3505), a pin change
in notes (the meta record). `base` is the tag of the row **before** my
change (`''` for a new note), kept while it waits. Deletes: `removeLocal`
for notes (3571; covers Delete for ever, Empty trash, `sweepTrash`) queues
the record id and the note's file ids.

**The queue** runs while the socket is up and the copy is on, 5 seconds
after the last change (a burst of ticks in a checklist is one put):
1. Files first: the note's photo or file (bytes from the local media
   store, `encryptChunks` gives the same chunks every time) and a long
   note's text file, uploaded with `keep=1` unless the id is in `ncFiles`.
   A file not on this device is skipped and counted for the status line.
2. `put` in frames of up to 64. Per record: 200 → off the queue (if not
   changed again meanwhile: `rev`). 409 → open what the server has, merge,
   write the merged row locally if it differs, put again with the server's
   tag as `base` (at most 3 rounds). 410 → the note was deleted elsewhere:
   it goes to this device's Trash (see edge cases). 507 → stays queued,
   status "Full". 429 → wait as told.
3. `del` for queued deletes.

**Merge** (pure, the rules of batch.ts): text, `edited` and `note`: newest
`edited`, tie: the text that sorts last. `arch` by `archAt`. `trash` by
`trashAt`. What never changes (`ts`, `kind`, `media`, `reply`, `al`,
`card`, `loc`, `fwd`, `imported`): the server's. `react`: mine if this
note waits in my queue, else the server's. Same result on every device and
in any order.

**With the copy on, sync uploads are kept uploads.** `uploadSelfCopy`
(4047) for a note's file uploads with `keep=1` and sends no `blobdone`.
My other devices download with the same GET as today. One upload, not two.

**The receiver checks.** `Planner.sync` (batch.ts:1207) adds an effect
`copyCheck` for a notes `msg`, `edit`, `note`, `delete` or `react` from
another device. A minute after the last one, this device asks `tags` for
those ids (1 row read each). A tag that is not this device's → `get`,
merge, put if needed. So an edit whose device died before its put, or came
from a tab running an old build, reaches the copy within a minute whenever
a second device is online.

**Turning on (existing notes).** `on` → 200 → every note (`scanMessages`,
`isNote`, trashed and archived too) goes on the queue with `base` ''.
Records first, newest first, then files, newest first. Progress on the
info page. 409s merge as above (another device of mine started too).

**Full check** (list + what differs): when this device first learns the
copy is on; after a restore or a link; when it was away longer than the
server's retention (`hello.keep`); every 30 days; **Check now**.
- kept, same tag → nothing.
- kept, other tag → `get`, merge, put if my merge differs.
- delete mark → the local note goes to Trash (not dropped).
- not kept, no mark → put with `base` ''.
- kept, not here → `get`, add the row (`media.have` false, long note via
  `fetchNote`).
- kept files no record names, older than a day → `del`.
- a file a record names that is not kept, and is on this device → upload.
At most 500 `get`s a run; the rest the next day.

**A blank device** (restore, no notes): `pull` pages until done, rows
written in batches through the same check as a backup's rows
(`validMessage`, backup.ts:596), then `notesReset`.

**Turning off:** `off` → 200 → clear `ncq`, `ncFiles`. A `state` frame
with `on` false does the same on my other devices.

## Edge cases

- **Two devices edit one note offline.** Each puts with its own `base`;
  the second gets 409 and merges: the newest edit wins, as it already does
  between devices. Archive on one and an edit on the other both survive.
- **A device away for weeks, under 30 days.** It gets the sync ops as
  today; its own offline changes are on its queue and merge on put.
- **A device away longer than the retention.** Full check on connect.
  Notes deleted meanwhile carry a mark: they go to its Trash. Its own old
  edits lose against newer ones.
- **Delete mark and safety.** A mark met in a check or a 410 moves the
  note to the local Trash with `trashAt` now, without queueing a put. It
  is purged 30 days later by `sweepTrash`. A bug or a hostile server can
  therefore never make a device drop a note at once.
- **Delete for ever, then import the same file again.** Import ids come
  from the content (chats.svelte.ts:3409), so the id has a mark: the
  import puts with `base` '-'.
- **Trash, 30 days.** `sweepTrash` now also queues the `del`. The first of
  my devices to run it clears the record; the others get 200 on a mark.
- **Archive.** Inside the record; a change is a put.
- **Clear history in Notes** with the copy on (see open question 5): asks
  "Delete all notes on all your devices and the copy on the server?" and
  then deletes each note the normal way (sync `delete` and `del`).
- **Cap reached.** Text records are tiny, so files hit it first. Nothing
  already kept is lost; new puts that grow answer 507; the status line
  says so; the queue tries again after a delete or a day.
- **Admin lowers the cap.** As "cap reached". Nothing is deleted.
- **Admin sets 0.** Read-only for 30 days, shown with the date, then the
  copy is deleted by the cleanup alarm. Back above 0 within the 30 days:
  everything is as before.
- **A member is removed, or deletes the account.** `wipe` deletes the
  copy at once, with everything else. No grace: no passkey brings a
  removed account back either (registry.ts:974-976).
- **Clean up / auto clean-up of media** on a device: the file stays kept;
  the note can load it again from the server. (Today a cleaned-up file
  needs another device.)
- **A file that is on no device and not kept.** Stays "Not on this
  device", as today.
- **Reminders.** A reminder set on a note is a held envelope and the kv
  list, untouched. A reminder that arrived (`rmd` row) is not a note and
  is not copied.
- **Export / import.** Export is local, unchanged. Import queues its notes
  like any new note; before it starts, the app compares the import's size
  with what is left under the cap and says so.
- **Backup file restore with the copy on.** The file's notes and the copy
  merge in the full check. A note deleted since the backup has a mark (for
  a year): it goes to Trash. Older than a year: it is put back.
- **Turned on on one device while another has notes the first lacks.** The
  other's first full check puts them. A device linked with "newest that
  fit" gets the rest of the notes from the copy: a side benefit.
- **App lock.** Nothing runs while locked; the queue is in the sealed kv.
- **The read cap of the inbox is hit.** Frames fail like every other; the
  queue waits for the new day.
- **Federation.** None: the copy is in my own inbox on my own server.
  `keep=1` is refused on the path between servers.
- **Demo** (`web/demo/stubs/inbox.ts:55`): the stub's `hello` gets
  `nc: { cap: 100 MB, on: false, n: 0, b: 0 }` and answers `ncopy` frames
  from a map in the page, so the switch can be shown.
- **cli/** is not touched (it never writes notes records).

## Privacy (precise)

The server, with the copy on, learns and keeps:
- that this account keeps a copy, and since when;
- how many records there are (about the number of notes; each photo of an
  album is one) and how many delete marks;
- each record's size bucket (1 to 32 KB), not its length;
- a random-looking id per record, stable for the note's life, so it can
  count how often one note changes, and see when it is created and
  deleted (it sees the frames arrive; no time is stored with a record);
- the tag `h`: a keyed MAC. It shows that a record changed, and that a
  note went back to an earlier state (a box ticked and unticked);
- kept files: how many, their sizes to the byte (as for any file today),
  and, by timing, which record a file probably belongs to.

It does not learn: text, titles, tags, file names, thumbnails, whether a
note is archived, pinned or in the trash, which chat a quoted message came
from. The record id is not the note's message id, so it cannot be matched
with an envelope id seen earlier.

What it can do that it could not before: hand a device an **older**
version of a record, or hold back a record (the app cannot tell; a full
check on another device that has the note repairs it), and delete the copy.
It cannot forge or swap records (AEAD with the account and record id).

No forward secrecy: see "weak" point 5. And as for all of cha7: the app's
code comes from the server (DOCS.md "limits-code-delivery").

Not done, on purpose: no dummy records, no fixed-rate uploads (cost), no
padding of files (none today either).

## Limits and Free-plan cost

Free plan per day: 100,000 Workers requests, 100,000 DO requests,
5,000,000 rows read, 100,000 rows written; 5 GB stored for the whole
account. Worked out from the code, **to be measured** with the dev meter
(`[meter] inbox:frame:ncopy`) in P1.

| What | Requests | Rows read | Rows written |
|---|---|---|---|
| Copy off (everyone, by default) | 0 | 0 | 0 |
| An edit, an archive, a tick (after the 5 s wait) | 1 frame (1/20 DO) | 1 (+1 to 3 if the inbox slept) | 1 (2 if the size bucket changes) |
| A new text note | 1 frame | 1 | 2 |
| A new photo note (1 chunk) | 1 Workers + 1 DO + 1 frame | about 3 | 5 (3 file, 2 record) |
| The same today, 2 devices / 1 device | 1 + 1 / 0 | few | 3 / 0 |
| A delete | 1 frame | 1 | 2, + 1 per file chunk |
| A clash (409) | 1 more frame | 1 more | as an edit |
| First upload, 1,000 text notes | about 20 frames (1 DO request) | 1,000 | about 1,020 |
| ... plus 300 photos (75 MB) | 300 Workers + 300 DO | about 900 | about 900 |
| Restore, 1,000 notes | 6 frames | 1,000 + marks | 0 |
| ... each file, when looked at | 1 Workers + 1 DO per chunk | 2 | 0 |
| Full check (monthly, per device) | 2 to 40 frames | records + marks | 0 |
| The receiver's check | 1 frame per burst | 1 per changed note | 0 |
| Turning off, 1,000 notes | 1 frame | 0 | up to 1,000 + chunks (less if `DROP TABLE` is billed lower) |

Worst cases and what stops them:
- **A mass import** (Keep, 10,000 notes): 10,000 rows written, 10% of the
  day for the whole server. `NCOPY_WRITES_PER_DAY` (20,000) per account;
  past it 429 until 00:00 UTC and the queue waits.
- **A full check of 20,000 rows:** 20,000 rows read, 7% of the inbox's
  daily read cap (300,000). `NCOPY_MAX_ROWS` keeps it there.
- **Storage:** the only number that can really hurt. Members × cap must
  stay well under 5 GB, and each inbox can also hold 200 MB of waiting
  files (blob.ts:43). The admin field shows the product.
- **Row size:** a record is at most 32 KB; a chunk row 1.5 MB (the limit of
  a DO SQLite value is 2 MB, as for `blobs`).
- **Alarms:** none for the copy, except the one date when the admin turned
  copies off.

**What the cap should be:** (owner, 17.12.26: default **100 MB**, see the
top; the text below was the plan's first pick) setting default **0** (off
until the admin allows it). Suggested value when allowing: **100 MB** (about 20 MB holds
10,000 text notes; the rest is some hundreds of photos). On the owner's
own server with a handful of members, 200 MB is fine. Above 1,024 is not
offered.

## Phases (agent hours, padded)

| Phase | What | Hours |
|---|---|---|
| P0 | Pure parts: `web/src/lib/notecopy.ts`, `shared/src/ncopy.ts`, frames in protocol.ts, `notesCopyMB` in config.ts; `scripts/notecopy-test.ts` | 3 |
| P1 | Server, records: schema v19, `onNcopy`, `hot.nc`, cap and day counter, `hello.nc`, `configChanged` / `cleanup` for admin-off, `storeReport`; meter runs | 3.5 |
| P2 | Client, records: state, queue, marking, put / merge, turning on, full check, blank-device pull, turning off, receiver's check, Trash on a mark (no meta record: owner, 17.12.26) | 5 |
| P3 | What I see: Notes info block and dialogs, the backup line, admin setting, Usage line, demo stub | 2.5 |
| P4 | Files: `keep=1` (context, `takeChunk`, GET fall-back, `del` files), `nfiles`, `uploadSelfCopy`, the long note's ref, file part of the first upload and of the check | 3 |
| P5 | `scripts/notecopy-smoke.ts`, rows in `rows-test.ts`, DOCS.md (Notes, protocol, Free plan, Known limits, Backup), README, WHITEPAPER, landing text | 2.5 |
| | **Total** | **19.5** |

P0 to P3 and P5 without P4 is a working text-only copy (about 16.5 hours):
a note's photo then restores as "Not on this device", and a long note as
its title and tags. P4 can follow at once or later; nothing in P0 to P3 is
thrown away.

## Tests

Unit (`node scripts/notecopy-test.ts`, added to package.json as
`test:notecopy`):
- keys: fixed seed → fixed `recKey`, record id, tag (test vectors);
  another label → another key; not equal to the passkey `dataKey`.
- canonical record: the row on the writing device and the row another
  device builds from the `msg` sync op (through the real `planBatch`)
  give the **same tag**: text, photo, album photo, file, voice note,
  long note, card, place, archived, trashed, edited.
- per-device fields (`starred`, `media.have`, `status`) do not change the
  tag.
- padding: every size lands in a bucket; 32 KB + 1 is refused.
- seal / open: round trip; wrong account or wrong record id in the AD
  fails; a flipped byte fails.
- merge: table of cases; `merge(a, b) = merge(b, a)`; merging twice
  changes nothing; the tie rule equals batch.ts's.
- the long note's ref: same text → same ref on two "devices"; one byte
  changed → other id, key and nonce.
- `ncopyStep`: insert, replace, 409, 410, '-' over a mark, 413, 507.
- frames: `parseClientFrame` takes each `ncopy` shape and refuses bad ids,
  too many records, an oversized `d`.
- `config-test.ts`: `notesCopyMB` clamps to 0..1024, default 0.
- `batch-test.ts`: a notes sync op from another device gives one
  `copyCheck` effect; one for another chat gives none.
- `usage-test.ts`: the two new store fields.

Smoke (`node scripts/notecopy-smoke.ts`, local servers, the pattern of
`later-smoke.ts`; before it: move `worker/.wrangler/state` aside; run it
alone, no browser on the same server; stop every wrangler / workerd child
after):
1. `notesCopyMB` 0: `hello.nc.cap` is 0, `on` answers 403.
2. Admin sets 100: `on` → 200; a second socket gets `state`.
3. put 3 records; `list` shows them; replace with the right `base` → 200;
   with a stale `base` → 409 with the kept record.
4. Two devices: A edits offline, B archives, A reconnects → one record
   with both.
5. A photo note: kept upload; B downloads; `blobdone` from both; the file
   is still there; admin saves settings (cleanup within a minute) → still
   there.
6. Delete → mark; a third device that still holds the note runs a full
   check → the note is in its Trash; a put with `base` '' → 410.
7. Blank device with the same seed: `pull` → all records open, the file
   downloads.
8. Cap: set 1 MB, upload a 2 MB file → 507; records still go.
9. Admin sets 0 → puts 403, `hello.nc.end` set, reads work; back to 100 →
   `end` gone.
10. `off` → both tables empty, `hello.nc.on` false.
11. Remove the member → the inbox is empty.

Rows (`npm run smoke:rows`, `scripts/rows-test.ts`): an edit, a new note,
a photo note, 100 puts in two frames, a `list` of 100, `off` with 100;
and one line that an account with the copy off writes and reads exactly
what it did before (a chat message, a reconnect).

By hand, in the browser, once: the switch and both dialogs, progress on a
real first upload, a passkey restore that brings the notes back, the admin
field, the demo.

## Risks

- **The tag differs between devices for the same note** (a field one
  device normalises and another does not). Effect: needless `get`s and
  puts in a check, never data loss. Guard: the unit test through
  `planBatch`; the 500-`get` limit per run; the merge takes the server's
  value for fields that never change, after which the tags agree.
- **A wrong delete.** The only way the copy removes a note from a device
  is a delete mark, and that only moves it to Trash for 30 days.
- **Marking misses a place** where a note changes (a new feature later).
  Effect: that change reaches the copy only through another device's
  check or the monthly one. Guard: a test that walks every public method
  of the store that writes a notes row.
- **Rows written by a big import** on a busy day. The day counter.
- **Storage creep.** The cap, the admin field's sum, the Usage line.
- **`WITHOUT ROWID` with 32 KB values:** should be fine; if the meter or a
  timing says otherwise, a plain table costs one more row per put.
- **The admin-off date** is the one new use of the alarm; `cleanup`'s
  "next" must include it or the copy is never deleted. In the smoke test.
- **Docs that still say "the server only relays"** after this ships.
  Listed in P5.

## Open questions for the owner (each with my pick)

1. **Files in the first build, or text first?** Pick: build all six
   phases; P4 is its own step so it can slip without blocking.
2. **Admin default and suggested cap.** Pick: default 0 (off), suggest
   100 MB in the hint, range 0 to 1,024.
3. **Admin sets 0: delete at once or after 30 days read-only?** Pick: 30
   days. A slip of the admin's finger should not delete every member's
   copy.
4. **Block turning on without a passkey or a backup file?** Pick: no
   block, a clear line in the dialog with both links. The copy is still
   useful for a second device and for cleaned-up files.
5. **"Clear history" in Notes with the copy on.** Today it is this device
   only (chats.svelte.ts:2694) and the next check would bring everything
   back. Pick: with the copy on it deletes every note everywhere, asked
   first with that wording. (The other choice: hide it while the copy is
   on.)
6. **Delete marks for 1 year.** Pick: yes. They are about 60 bytes each.
7. **Restore: files on demand or all at once?** Pick: on demand, as media
   already works. No "download everything" button in this build.
8. **The pinned note in the copy** (the "meta" record). Pick: yes; half an
   hour, and a restore without the pin looks broken.
9. **Starred** is "this device only, never synced" (db.ts:267). Pick: stays
   out of the copy.
10. **Monthly self-check and a "Check now" button.** Pick: both.
11. **Wording.** Pick: "Keep an encrypted copy on the server", not "on my
    server".
12. **Old trashed notes on the server when no device runs.** Pick: accept
    and document it (Known limits). The other choice, telling the server a
    purge date per record, leaks which notes are in the trash and needs an
    alarm.
13. **Does a backup still matter?** Yes, and the UI must keep saying so:
    the copy has no chats and no contacts, and is no use without the key
    that only a backup file, a passkey or a device holds.
