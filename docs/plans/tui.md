# cha7 tui: the account in a terminal

Status (24.12.26): steps 0 to 3 are built; how it works is in
[DOCS.md › The account in a terminal](../../DOCS.md#tui). This file keeps the
decisions and what is left.

## Decisions

- **An ordinary linked device.** The first plan had a "live only" mode: the
  server would store nothing for the terminal. Dropped. It saves little (a
  closed terminal costs about 2 rows written per message; 500 messages a day
  are about 1 % of the free 100,000), and it brings gaps in the chats, a
  server change, a repair path from another device, and a real privacy fault:
  a terminal that missed "removed from the group" would go on writing to that
  person.
- **The app's own chat code, not a copy.** `chats.svelte.ts` runs in Node as it
  is (step 0 proved it): Svelte's runes are compiled for the bundle, a few
  browser globals are supplied, and what a terminal must not do is swapped for
  stand-ins.
- **The app's own `db.ts`, on SQLite.** Only the layer below it is new
  (`cli/src/tui/idb.ts`). A second set of about 60 query functions would have
  drifted from the app.
- **No new npm packages.** `node:sqlite` is built in (Node 22.13+).
- **Never:** calls, P2P chats, passkeys, backups, voice recording, push.

## Steps

One at a time: code, review, tests, docs, push.

0. **Test (done 23.12.26).** The real chat code links, receives, sends and
   restarts in Node, with nothing stubbed or patched.
1. **Core (done 23.12.26).** Encrypted storage, profile folder and lock,
   `link`, `status`, `unlink`, the wipe when forgotten, kept tests.
2. **Text chat (done 23.12.26).** Chat list, chat, typing box; groups, replies, reactions,
   edits, deletes, message requests, disappearing messages, read state, ticks.
   View once says "open on your phone".
3. **Files and search (done 24.12.26).** `/file <path>`, saving received files, opening photos
   in the system's viewer, search.

## Left, only if someone asks

- A line when the server runs a newer version (the program does not update by
  itself).
- Several files at once; going to a date.
- To try by hand: the old Windows console window, macOS, Linux, Node 22.
