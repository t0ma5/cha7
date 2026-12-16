# Notes: the best notes in any messenger (plan, 16.12.26)

Built P1-P8 on 17.12.26; what shipped is in DOCS › Notes, #tags and Search
across all chats, and the gaps in Known limits › Notes. Kept as the record
of the decisions.

Goal: Notes stops being a timeline you scroll and becomes a collection you
find things in, without turning cha7 into a separate notes app. Benchmark:
Telegram's Saved Messages (with tags) and Signal's Note to Self.
Tagline for the card, README and DOCS: **"The best notes in any messenger."**

## What exists (DOCS › Notes)

- A chat with my own key (`isNotes`, chats.svelte.ts:550), pinned first.
- Synced to my other devices as `sync` messages: `op: 'msg'`, `'edit'`,
  `'delete'`, `'pinmsg'` (shared/src/payload.ts:332-381). Photos, audio, files too.
- Edit for ever (no 1-hour window, chats.svelte.ts:3005), markdown, checklists
  (tap to tick), the todo switch, pins, stars (local only).
- Search is per chat only (`searchMessages`, db.ts:714, a cursor over
  `byPeerTs`). There is no search across chats.
- Rows are sealed in IndexedDB (lockcrypto), so text can't have an IndexedDB
  index: tags are found by a cursor walk, like search.

## Decisions taken (owner, 16.12.26)

- Two devices editing one note: newest edit wins, no conflict copy (one owner).
  The one case it bites: edits made on an offline phone, then on the laptop,
  then the phone comes online; the older of the two is gone. Accepted.
- Several notebooks: dropped. Tags do that job.
- Tags also in normal chats and groups (below).

## Phases (agent hours, padded)

### P1 Tags everywhere, and word search across all chats (18-28 h)

- **What a tag is:** `#` then a letter (any script), then letters, digits,
  `_` or `-`; at most 32 characters; case-insensitive (`#Plans` = `#plans`).
  Not a tag: `# Title` (a heading, has a space), `#1`, `#` inside a link,
  inline code or a code block, `C#`. One pure function `tagsOf(text)` in a new
  web/src/lib/tags.ts, unit-tested (scripts/tags-test.ts).
- **Drawn** in FormattedText.svelte as a tappable chip-like word, in every
  chat (1:1, groups, Notes, P2P chat: drawn only, not tappable there).
- **Tap a tag in a chat:** the chat's own search opens with `#plans`, hits
  are messages carrying that tag (not the word "plans" in passing). Uses the
  existing search bar, arrows and "3/12" counter.
- **Search across all chats:** typing `#plans` in the chat list's search bar
  lists every message with that tag, in every chat, newest first: chat name,
  a line of the message, the date; a tap opens the chat at that message
  (`jumpTo`, chats.svelte.ts:2831). New `searchTag(tag)` in db.ts walking
  `messages` by time, stops at 500 hits.
- **Word search across all chats** (owner, 16.12.26: together with tags):
  the chat list's search bar, on 2+ characters, shows the matching chats by
  name as today, and under them a "Messages" section: every message whose
  text, caption or file name has the words (`searchHit`, db.ts:697), in
  every chat, newest first, same rows as the tag results. One walk serves
  both (`searchAll(query)`: a query that is one `#tag` matches tags only,
  else words). Results stream in as found, stop at 500; a new keystroke
  cancels the running walk (debounce 250 ms). View-once and deleted rows
  are never found (as now).
- **Notes tag row:** at the top of Notes (both views), the tags used in Notes,
  most used first, as chips; tap one to filter, tap again to clear. Built on
  load from the notes rows (a few hundred to a few thousand: one walk, kept in
  memory, updated on send/edit/delete).
- No new message format: a tag is just text, so it syncs, exports and backs
  up as it does today. Nothing on the server changes.

### P2 List view and the note page (20-30 h)

- **Switch** in the Notes header: chat view / list view, remembered per
  device (kv, not synced).
- **List view:** one card per note: the title (the first line, `#` heading
  marks stripped), two lines of preview (plain text), tags, the date of the
  last edit, a photo thumbnail when there is one, "✓ 3/5" for a checklist.
  Sorted by last edit (`edited ?? ts`), pinned notes first. Filtered by the
  tag row. Search in the header filters the cards.
- **Note page:** a tap opens the note full screen: drawn as markdown, an
  Edit button (or double-tap) turns it into a textarea with the existing
  formatting toolbar; saves on Done and on leaving (an `edit`, which already
  syncs). Checklists stay tappable when not editing. Media of the note shown
  above the text, as in the chat.
- **New note** button in list view: opens an empty note page; the first save
  sends it.
- Album messages (several photos, `al`) are one card.

### P3 Archive (4-6 h)

- Archive a note: hidden from the list view and from the chat view's default,
  shown under an "Archived" chip in the tag row.
- Synced: a new `sync` op `'note'` `{ peer, id, arch: boolean, at }` (newest
  `at` wins, like `pinmsg`). The flag is a field on the Message row.
- No backward compatibility: an old app that gets the op drops it, as with
  any unknown op; all clients update.

### P4 Long notes, over 10 KB (10-16 h)

- Today every message, Notes too, is capped at **10 KB of text**
  (`MAX_TEXT_BYTES`, shared/src/protocol.ts:42). It is a protocol cap: the
  padding buckets end at 14 KB and the largest envelope is 24 KB. Raising it
  for everyone grows every envelope's worst case and the inbox frame math;
  don't.
- Instead, in Notes only: a text over 10 KB is stored as an **encrypted file**
  the way photos and `note.txt` already go (blobcrypt, the media path), and
  the note row keeps the whole text on each device. The `sync` message carries
  the file reference; the other device downloads it and fills the text. An
  edit uploads a new file. Limit: 1 MB of text (a book chapter).
- **Findable like any note:** the file is only how the text travels. Once
  on a device, the row's `text` is the whole note, so search, tags, the
  list view's title and preview all work on every word. The `sync` message
  also carries the title (first line, at most 200 characters) and the tags
  as its caption, so the other device shows and finds the note by them even
  before the file has downloaded (and if it never does).
- Formatting limits raised for Notes only: `MAX_FORMAT_TEXT` 32,768 ->
  1,048,576 characters, `MAX_FORMAT_LINE` stays 2,048 (a 2 KB line with no
  break is not prose). Drawing 1 MB of markdown: only on the note page; the
  chat view and the list show the first 4 KB with "Open note".
- The composer's "Too long for one message: Send as file" stays for other
  chats; in Notes it just sends the long note.

### P5 Export to Markdown (5-8 h)

- Settings › Notes (or the Notes ⋮ menu): **Export notes (.zip)**.
- One `.md` per note, named from the title (cleaned, deduped), front-matter
  with `date`, `edited`, `tags`, `pinned`, `archived`; media in `media/`,
  linked from the note. Checklists stay `- [ ]` / `- [x]`.
- A small store-only zip writer (no compression, about 120 lines, CRC32), no
  new dependency. On the device only; nothing goes to the server.

### P6 Import (8-12 h)

- **A folder of `.md` files** (Obsidian, Joplin export, Bear, plain files):
  pick a folder or a .zip; each file becomes a note (title from the file
  name if the text has none), front-matter `tags` become `#tags`, images it
  links to are attached when found next to it. Imported notes keep their
  date (`imported`, like the WhatsApp/Telegram importer in importer.ts).
- **Google Keep** (Takeout .zip): the JSON per note: title, text, checklist
  items, labels -> tags, pinned, archived, attached images.
- Imports are synced to my other devices like any note (a burst of `sync`
  messages: count against the free plan, so import in batches of 200 with a
  progress bar, as the chat importer does).

### P7 Keeping notes safe (3-5 h)

- Notes live on my devices and in my backup only. In Notes, a quiet line
  "Last backup: 9 days ago · Back up" when there is no backup or the last
  one is over 7 days old (auto-backup on: never shown).
- iPhone/iPad Safari, not installed to the Home Screen: Safari may delete
  the site's storage after 7 days unused. A one-time card in Notes: "Add cha7
  to your Home Screen, or Safari may delete your notes."

### P8 Docs, cards, README (2-3 h)

- DOCS › Notes rewritten (tags, views, archive, long notes, export, import,
  safety); DOCS › Search gets tags and the across-chats `#` search.
- README Features: "Notes: the best notes in any messenger."
- Landing card (owner, 16.12.26): "Bring your history" becomes the Notes
  card (16 cards stay): the best notes in any messenger, tags, import from
  Keep and Obsidian, WhatsApp and Telegram chats too.

## Total

70-108 agent hours. P1 alone is useful on its own and ships first.
Order: P1, P2, P3, P7, P5, P4, P6, P8 (docs written with each phase, P8 is
the cards and the final pass).

## Tests

- scripts/tags-test.ts: what is and isn't a tag (headings, URLs, code, `C#`,
  `#1`, scripts, length, case).
- Unit: the note title/preview function, the zip writer (round trip with a
  reader in the test), the Keep and markdown importers on fixtures.
- Smoke (two devices of one account, local servers 8801-8807): a note with a
  tag syncs and shows in the other device's tag row; archive syncs; a 50 KB
  note syncs and opens; edit on one, newest wins on both.

## Risks

- Tag search across chats walks every message row and decrypts it: about
  20,000 rows a second on a phone, so 100,000 messages is about 5 seconds.
  Show results as they come; stop at 500.
- A tag word in another language: `Intl`/Unicode letter classes (`\p{L}`)
  in the tag regex; test Turkish, Finnish, Cyrillic, CJK.
- The list view on 5,000 notes: render only what is on screen (the chat view
  already windows its rows; reuse that).
