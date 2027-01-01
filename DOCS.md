# cha7 documentation

The full technical documentation of cha7. For the short version (what it is,
the feature highlights, the roadmap and the license) see the
[README](README.md).

A private, invite-only messenger for people who know each other. Everything
is end-to-end encrypted in the browser: the server only passes sealed,
signed envelopes along and deletes them once they're delivered.

- Live: https://cha7.pages.dev (beta)
- Runs entirely on Cloudflare: Pages for the app, one Worker with Durable
  Objects for the inboxes, designed to stay inside the Free plan.
- Installable web app (PWA) for phones and computers. No phone number, no
  email: an identity is a key that lives on the device.

## Contents

- [Features](#features)
  - [Messaging](#messaging)
  - [Privacy](#privacy)
  - [Accounts and devices](#accounts-and-devices)
  - [Admin](#admin)
- [How it works](#how-it-works)
- [Identity, membership and invites](#identity-membership-and-invites)
- [Encryption and protocol](#encryption-and-protocol)
- [Delivery](#delivery)
- [Federation: chats between two servers](#federation)
- [Media](#media)
- [The app](#the-app)
- [Demo (/demo)](#demo)
- [The white paper on the site](#whitepaper-page)
- [Client storage and reliability](#client-storage-and-reliability)
- [Command line (cha7 send)](#cli)
- [The account in a terminal (cha7 tui)](#tui)
- [Staying within the Cloudflare Free plan](#staying-within-the-cloudflare-free-plan)
- [Known limits](#known-limits)
- [Android app (test version)](#android-app)
- [Repository](#repository)
- [Development](#development)
- [Deploy](#deploy)
- [White paper](WHITEPAPER.md) (security design and threat model, separate file)
- [Roadmap](README.md#roadmap) (in the README)
- [License](README.md#license) (in the README)

## Features

### Messaging

- 1:1 chats with delivered / read ticks, quote replies, edit (1 hour), delete
  for me or for everyone (2 days), multi-select forward, copy and delete, undo.
- <a id="tick-times"></a>**When it was read:** hovering the ticks of my message says when:
  "Delivered 21:04", "Read 21:07" (with the date if not today); in a group
  "Read by 3 of 4 · last 21:07" or "Delivered to …". The time is when the
  receipt reached the server (its envelope stamp), stored with my message
  (`rc` on the row, `receiptTimes` / `tickText` in `web/src/lib/receipts.ts`);
  nothing new is sent. Messages from before this show just "Read".
- <a id="share-in"></a>**Share into cha7** (installed app on Android, and Chrome / Edge on a
  computer; the iPhone doesn't offer this to web apps): cha7 is in the
  system's share sheet for photos, videos, audio, any file, links and text.
  The share is a POST to `/share` that the **service worker** answers on the
  device (`takeShare` in `web/public/sw.js`): it keeps up to 20 files
  (512 MB in all; what comes after is counted as "more") and
  the text in a cache of its own (`cha7-share`) and opens the app.
  Only a share from the device is taken (`shareAllowed`): a top-level
  page load with no referrer, or one from the app itself. A form on
  another site that posts to `/share` is turned away (to `/`, nothing
  kept, nothing replaced), also inside a frame. What the worker goes by:
  the request's `mode` (`navigate`) and `destination` (`document`), its
  `referrer` (empty, an app on the device (`android-app://…`), or this
  address), and `Sec-Fetch-Site` (`none` or
  `same-origin`) and `Origin` (absent, `null` or this address) **where the
  browser shows them to a service worker**. Browsers add those two headers
  after the service worker was asked, so in practice the referrer decides;
  the share sheet sends none, which is why an empty one is taken. See
  [the limit](#limits-share-in). After the
  app lock, cha7 asks **Send to…** (`ShareTo.svelte`); the chosen chat
  opens with the files in the usual preview (edit, caption, album) or the
  text in the message box, links cleaned (`web/src/lib/sharein.ts`).
  Nothing goes to the server until you press Send. Whatever is shared is
  deleted from that cache once taken, or after 15 minutes. Until then it
  sits there unencrypted (also with the app lock on: the service worker
  has no key). Without the service worker (the very first share before it
  ever ran) the request reaches the site, which only answers "back to the
  app" (`web/public/_redirects`) and keeps nothing.
- <a id="group-chats"></a>**Group chats** (phase 1): a chat for 3 to 10 people (how many is the
  admin's *Max group size*, 3 unless raised). Text, photos, audio, files,
  replies, edits, deletes, reactions, forwards and receipts work as in a 1:1
  chat. There is no group on the server: every message is sealed once per
  member with the same encryption as any chat and sent to each member's
  inbox, so the server can't tell a group message from a 1:1 one (see
  "Group chats" under Encryption and protocol).
  - *Creating one:* **New group**, the second card on the Add page (under
    Add contact). A name and at least two of your contacts: a group
    needs 3 people. The Create button stays off under 3 people, and off
    with the reason over the limit or without a name. Only accepted contacts can be picked. Any
    member of cha7 can create groups.
  - *The owner* (who created it) can rename the group, add contacts (up to
    the limit), remove members, and make another member the owner. Nobody
    else can change the group. The owner must hand it to another member
    before leaving.
  - *Leaving, being removed:* **Leave group** tells every member; a removed
    member just stops getting copies. Either way the chat stays on that
    person's devices, read-only, with "You left" / "You were removed" where
    the message box was. A group that drops below 3 people keeps working.
  - *Leaving is final on your side.* Once you are out (you left, or were
    removed), your app drops everything that still arrives for that group:
    messages, photos, reactions, edits, deletes, receipts, renames, member
    changes. No new line appears in the chat and its name and member list
    stay as they were. Nothing of it can pull you back in.
  - *Being added needs your yes.* A group that is **made with you in it**
    (by a contact you accepted) is joined at once, as before. Being added to
    a group that already exists, or **added back** to one you left or were
    removed from, is not: your app does not rejoin. The chat shows a card,
    "NAME added you back to GROUP" (or "added you to"), with **Join** and
    **Ignore**, and the chat list shows it under *Requests*. Until you tap
    Join, the group's messages are dropped and no receipts go out, exactly
    as while you were out. **Join** makes you a member by the state you were
    shown and tells the members. **Ignore** removes the card and tells
    nobody (your other devices follow); only a later change of the group
    that still lists you asks again. The owner can take an invitation back
    by removing you again: the card then goes away. What was sent while you
    were out, or before you joined, never arrives.
  - *What the others see.* Someone the owner adds later is "invited": on the
    member list (marked *invited*, counted toward the size limit), but
    nobody writes to them and the chat says "Ann invited Cat". Only when
    their app says yes does the chat say "Cat joined" and do messages go to
    them. Someone who never answers stays invited until the owner removes
    them.
  - *In the chat:* the sender's name above each run of someone's bubbles
    (your name for a contact, else the name they gave themselves), each
    member in their own colour. Lines in the chat say who created the group,
    who joined, left or was removed, a new name, a new owner. Header tools:
    Search, Media, [Group call](#group-calls) (voice, groups of up to 4),
    Calendar (no P2P chat in a group). Tap the name
    for the group info page: name, members (owner marked), Add members /
    Remove / Make owner (owner only, with a confirm), Message or Add contact
    per member, the disappearing-messages timer, mute, pin, archive, export,
    clear history, Leave group, delete chat.
  - *Members who aren't your contacts* show under the name they gave
    themselves and are no strangers while you share a group: no message
    request, no stranger limits. Block still wins: a blocked member's
    messages are dropped, in groups too.
  - *Ticks and receipts:* per member. The clock shows only until the first
    copy has left; then one tick, two when every member has it, green when
    every member read it (each person's own read-receipts setting applies,
    as in 1:1). A copy that still waits for one member (their inbox is busy
    or full, or they haven't opened cha7 for weeks) doesn't bring the clock
    back: the bubble keeps its one tick and says "waiting for NAME"; it is
    retried by itself for that member alone. The message menu on my
    messages shows "Delivered 2/3 · Read 1/3" and each member with the
    time. **Who counts** (for the ticks and for N/M) are the members in the
    group now, without me: not someone who left or was removed since the
    message was sent, not someone who is on the list but hasn't said yes,
    and not someone I blocked (their line in the menu says so). The bubble
    says "Not delivered to NAME · retry" only for members it couldn't
    reach. A copy still waiting for someone who then leaves or is removed
    is never sent.
  - *@mentions:* typing `@` in a group's message box lists the members
    (arrows, Enter or a tap picks one). The text gets `@Name` and the
    message carries who is meant. Mentions are highlighted; a mention of you
    notifies even when the group is muted, and the chat list shows an **@**
    badge until you read it.
  - *Photos, audio and files* in a group are uploaded once (see [Media](#media)),
    not once per member.
  - Search, the media gallery, the calendar, export (.txt / .json with each
    sender's name), backups and device links cover group chats. WhatsApp /
    Telegram import stays for 1:1 chats (Telegram groups are refused).
- <a id="reactions"></a>**Reactions:** 👍 ❤️ 😅 🙏 👀 🥲 in the top row of the message
  menu, and **any other emoji** behind the **+** at its end; double-tap a
  bubble on a touch screen for ❤️. One reaction per person per message; the
  same one again takes it back. Shown under the bubble, with no pill around it (in a
  group each emoji once, with a count). While my reaction is not one of the
  six, it stands in the row in place of the last one, to take it back with a tap.
  - *The picker* (`EmojiPick.svelte`): a field that takes the first emoji
    typed or pasted (a phone's emoji keyboard, Win + . on Windows), the 12
    used last on this device (not synced, not in a backup), and about 700
    common ones by group (`emojilist.ts`, loaded when first opened, there
    offline too). It uses the system's own emoji, no pictures or font.
  - *What counts as one emoji* (`shared/src/emoji.ts`, `reactionOf`): a
    single emoji, with a skin tone where it takes one; a keycap; a flag that
    exists; a joined one that Unicode lists (families, professions). Never
    text, two emoji, or invisible characters, and at most 40 bytes. The
    tables come from Unicode 17 (`scripts/emoji-tables.mjs` builds them), so
    every browser and the terminal client answer alike. A newer single emoji
    passes; a newer joined one or flag needs the tables built again. Each has
    one spelling, so ❤ and ❤️ are the same reaction.
  - *Sent* as an encrypted `react` message (`id`, `e`; `e: ""` removes) only
    to accepted contacts, and synced to my devices (`sync` op `react`).
    Anything that is not one emoji is refused by the receiving app, and
    dropped from a message when a backup or device link is read.
  - *An app from before this* (a linked server that hasn't updated yet) knows
    only the six: it drops another emoji quietly and keeps showing the
    reaction from before.
  - A message deleted for everyone loses its reactions (none on the
    placeholder). A reaction on my own message that hasn't gone out yet
    (sending, or failed) stays on this device and is sent right behind the
    message once it leaves, also after a retry. Reactions still waiting in
    the outbox are merged: the newest one for a message replaces the unsent
    older one (also the copy for my devices), so tapping through the row
    offline sends one message, not six.
  - In the menu, Left / Right move along the reaction row and Up / Down leave
    it. In the picker Tab goes from the field to the emoji, the arrow keys,
    Home and End move among them, Esc closes the menu.
- <a id="view-once"></a>**View once:** a text, photo, video, voice note, audio or file that the other
  side can open **one time** (a video plays once, without the browser's
  controls: nothing to save it with or wind it back). In 1:1 chats and group chats; not in Saved
  Messages, not in a P2P chat, and never for a forward.
  - *Sending:* the **View once** switch at the bottom of the + menu turns
    it on for the **next** message (the + button gets a small green dot,
    and the message box says "View once"); the eye button in the photo /
    file preview and in the recording bar does the same there. It switches itself off after that one message, and
    when you change chats.
  - *Receiving:* the message is a closed bubble that says what it is and
    nothing else: "Message · view once", "Photo · view once", "Voice message
    · view once", "Audio · view once", "File · view once". No preview text
    in the chat list or a notification ("View once message"), no thumbnail,
    no file name. A tap opens it over the chat: a text is shown, a photo is
    shown (no save button), audio plays in a small player and the overlay
    closes when it ends, a file has one **Save**. The moment it opens, the
    content is deleted from this device (the text from the message, the
    file from storage); what the overlay shows lives in memory and is gone
    when it closes. The bubble then says "Opened".
  - *What can't be done with it:* forward, copy, edit, save (except a file's
    one Save), find it with search, see it in "Shared in this chat", export
    it (a view-once message exports as `[view once]`). A reply quotes it as
    "View once message": the quote carries nothing of what it said (no
    text, no file name), on every device. Reactions and delete (for me, for
    everyone) work.
  - *Replying from inside it:* the open overlay has a reply box at the
    bottom (text only; Enter sends on a desktop, on phones Enter makes a
    new line and the button sends). That reply is itself sent **as view
    once**, quoting the message as "View once message"; the overlay then
    closes and the reply is in the chat. A voice note that ends while you
    are typing leaves the overlay open for the reply (it doesn't play
    again). A reply started the normal way (swipe, menu, double-click) is
    a normal message unless you switch the eye on. No reply box when you
    can't write in the chat (blocked, left the group).
  - *Several devices:* opening it on one of your devices deletes the copy on
    your others, which then show "Opened" too.
  - *Used up only when it is shown:* the message becomes "Opened" in one
    database step (`onceTake` in `lib/once.ts`), taken only when its text
    or file is in hand and this chat is still the one on screen. If the
    file could not be loaded, the content is not on the device, the picture
    is too large to show, or the chat was left while the file loaded, it
    stays closed and can be opened later. One open at a time per message:
    a second tap, another tab or another device gets "already opened", so
    it is never shown twice.
  - *The sender* never sees it again either: their own bubble says "Photo ·
    view once" from the start, and their app deletes the content once the
    message has left. Their other devices only ever learn that a view-once
    message was sent and what kind. When the other side opens it the bubble
    says "Opened" (in a group "Photo · view once · Opened 2/4", and the
    message menu names who). "Opened" is told **whatever the read-receipts
    settings are**: it is the one thing that says the single view was used.
    It says nothing about "read": the ticks still follow Read receipts.
  - *Expiry:* a view-once message nobody opened within **14 days** is
    deleted from the receiving device and shows "Expired".
  - *What it can't do:* the app deletes it after one view, but it can't
    stop a screenshot, a screen recording or another camera, and it only
    binds apps that play by the rules (see Known limits). The app says so
    the first time the button is used.
- <a id="formatting"></a>**Formatting: Markdown,** so an AI reply pasted into cha7 keeps its
  look. Only the app draws it (`formatText` in `web/src/lib/markdown.ts`,
  hand-written, no library, no HTML: text nodes only); the text sent is what
  was typed, so the command line and exports get the Markdown itself. Unlike
  Markdown in documents, **every new line is a line break** (lines are never
  joined into paragraphs), and four spaces at the start of a line are just
  spaces (no indented code). Old messages are drawn with these rules too, so
  a WhatsApp-style `*word*` is now italic and `~word~` plain.

  | Typed | Shown |
  |---|---|
  | `**bold**`, `__bold__` | bold |
  | `*italic*`, `_italic_` | italic; `_` inside a word stays (`snake_case`), and so does a `*` between letters or digits (`2*3*4`) |
  | `***both***` | bold italic |
  | `~~strike~~` | struck through (a single `~` stays) |
  | `` `code` `` | inline code: nothing inside is formatted or linked |
  | `\*` | a backslash shows the next mark as typed (only ``* _ ~ ` [ ] \| # > < ! ( ) + -``, so `C:\path` keeps its backslashes) |
  | `# Title` … `###### Title` | a bold line, the first two a bit larger; `#hashtag` (no space) stays text |
  | `- `, `* `, `+ `, `1. `, `1) ` | list items, nested by indenting; the number typed is the number shown. `-1`, `1.5 kg` or a marker alone stay text |
  | `- [ ]`, `- [x]` | a task item with a box (see [checklists](#checklists)) |
  | `> ` | a quote with a bar on the left, nestable; `>:(` stays text |
  | ```` ``` ```` or `~~~` (plus a language) | a code block, the language small at the top, no wrapping (a long line scrolls sideways), no highlighting. A fence that is never closed runs to the end of the message |
  | `---`, `***`, `___` alone on a line | a thin line |
  | a header row, then `\|---\|:-:\|--:\|` | a table with its alignment, scrolling sideways in the bubble; up to 16 columns |
  | a bare address, `<https://…>` | a link, as before (never formatted inside) |
  | `[text](https://…)` | the text as a link, followed by the real site in small grey: `docs (example.com)`. Only http, https and mailto; anything else (`javascript:`) stays as typed. Link text that looks like another address shows the real address instead, so a link can't pose as another site |
  | `![alt](https://…)` | never loaded: drawn as a link like the one above ("image" without alt text) |
  | `<b>`, any HTML | text, as typed |

  Limits: a line longer than 2,048 characters keeps `*`, `_` and `~` as
  typed, and a message longer than 32,768 characters gets links only.
  Reading a text (its links, headings, tables, code, and the pictures and
  front matter of an imported note) takes time in step with its length,
  whatever is in it: no pattern is tried again from every character of a long
  run (`text-test` and `notes-test` time 100,000 characters of each such run).
  Where a message is one plain line (chat list, reply quote, notification,
  pinned bar, editing bar) the same parser takes the marks out
  (`plainText`): headings and list items become their text, task boxes
  `☐` / `✓`, links their text, table cells are joined with ` | `. Search
  finds words across marks (`big deal` finds `**big** deal`).
  - <a id="paste-formatting"></a>*Pasting formatted text:* text selected
    with the mouse on a web page (claude.ai, chatgpt.com, a document) comes
    with its look but no marks in the plain text. When the copied HTML has
    formatting (bold, italic, strike, code, code blocks, headings, lists,
    quotes, links, tables, lines, checkboxes), cha7 writes it into the
    message box as Markdown (`web/src/lib/paste.ts`; the HTML is read with
    `DOMParser`, never put on the page), then cleans the links as usual. A
    code block's "Copy" button is left out. Formatting made only with
    `style` (Google Docs bold) is not taken. Ctrl+Z undoes a paste. A
    one-line caption field takes it only when the result is one line.
  - *Spoilers:* `||hidden||` shows as a grey block until it is tapped (or
    Enter / Space with the keyboard); each spoiler of a message opens by
    itself and stays open until the chat is left or the message is edited.
    Bold, italic, strike, inline code and links work inside (a link can't
    be followed before the spoiler is open). The bars must touch the text
    (`a || b || c` stays plain). What a spoiler hides is **not shown
    anywhere a message is one line**: the chat list, notifications, reply
    quotes, the pinned-message bar and the "Editing" bar show `▒▒▒`
    instead, and the chat's Links list leaves out a link that is inside a
    spoiler. Before it is tapped the hidden text is not in the page at all
    (so the browser's "find in page" or a screen reader doesn't read it).
  - <a id="checklists"></a>*Checklists:* a list item `- [ ]` / `- [x]`,
    or a line that starts with `[ ]` (to do) or `[x]` (done) and a space,
    shows a box instead: an empty square, or a green ticked one. It may be
    indented; anywhere else in a line, or inside code, `[ ]` stays as typed.
    Bold, links and the rest work on the same line. Done items are muted and struck through.
    In chats with others the box is only drawn; in [Notes](#notes) a tap on a box
    of my own message ticks or unticks it (an edit, so it follows to my other
    devices). One-line places show `☐` / `✓` (not ☑: the app's font, Inter, draws it as a speaker-like shape).
    A checklist message shows its progress in the chat list and the pinned
    bar: "✓ 3/5 · Packing list" (the title line if there is one, else the first item).
  - The same formatting is drawn in the P2P chat and in the view-once
    viewer (one component, `FormattedText.svelte`).
  - See [Known limits](#limits-sharing) for what a spoiler is not.
- <a id="notes"></a>**Notes** (was "Saved Messages", and before that "Notes to self"; a chat
  still called by an old default name is renamed, a name I chose stays): a
  chat with my own key, pinned the first time and always first among pinned
  chats (unpin it and it sorts like any chat). Notes are never sent to anyone: they're stored here and
  copied to my other devices as `sync` messages (photos, audio and files too). No
  ticks, no block, no safety number; "Clear history" empties it, it can't be
  deleted. Renaming it ("name on this device") is copied to my other devices
  (a `sync` op `contact` for my own key, of which only the name I chose is
  taken). My own key is never a contact for the server: it isn't in the
  accept/block list the app sends, and it doesn't count as "has contacts".
  - *Its info page* has no Mute, Archive or Mark unread (nothing comes
    in from anyone, and Notes should stay first): **Pin to top / Unpin**
    sits beside **Export notes**. A Notes chat muted or archived before
    still shows **Unmute** / **Unarchive**, once, to undo it.
  - *Edit for ever:* my notes have no 1-hour edit limit (nobody else has a
    copy); the edit goes to my other devices as usual.
  - <a id="notes-trash"></a>*Delete goes to Trash, for 30 days:* **Delete**
    (message menu, note page, list card) moves a note to the trash at once
    ("Moved to Trash. It stays there for 30 days."), on all my devices. A
    **Trash** chip at the end of the tag row (only while the trash has
    notes) shows the trashed notes instead of the others, newest trashed
    first, with "N days left", **Restore** and **Delete for ever** (asked
    first) on each, and **Empty trash** (asked first) where New note is. In
    the chat view the trash replaces the message box with Empty trash and
    Back to notes; a trashed note opens read-only. Trashed notes are out of
    the list, the tag counts, search (in the chat and across all chats),
    the gallery, links, starred, the chat list's preview line and Export.
    A trashed note loses its pin; a trashed archived note comes back
    archived. An album deleted from its card or note page goes as one; one
    photo deleted from its own menu goes alone. Synced as the `note` op
    with `trash` instead of `arch`: `{peer, id, trash, at}`, newest `at`
    wins. Delete for ever and Empty trash use the normal delete op. After
    30 days each device deletes the note by itself (`sweepTrash`: a minute
    after start, then at most once a day), so the purge sends nothing.
    Photos and files of a trashed note stay until it is deleted for good.
    Other chats keep the plain Delete; the old Undo in Notes is gone (the
    trash replaces it).
  - *Todo list:* a switch in the + menu (where other chats have View once).
    While on, every line of the next message is sent as `- [ ] line`, so one
    message is one [checklist](#checklists); it turns off after the send.
    A tap on a box ticks it. Pin a list to keep it on top.
  - *Tag row:* at the top of Notes (both views), the [#tags](#tags) used in
    my notes, most used first, with a count. In the list view a tap filters
    the cards (tap again to clear); in the chat view it opens the chat's
    search with `#tag`. An **Archived** chip at the end shows the archived
    notes instead of the others. The tags shown are those of the notes in
    view (the trash shows the trash's tags).
  - <a id="notes-filters"></a>*Filters (list view):* three chips before the
    tags, **Checklists**, **Photos & files** and **Links**. One at a time
    (tap again to clear), together with a tag (both must match), in the
    normal notes, Archived and Trash alike. Tag counts don't follow the
    filter.
  - <a id="notes-shortcut"></a>*New note from the app icon:* the installed
    app has a **New note** shortcut (long-press the icon on Android, right
    click it on Windows). It opens `/?new=note`: the app reads it once,
    takes it out of the address, and opens Notes with an empty note page
    (after the app lock if it is on; with no account it is ignored). The
    icons are `web/public/shortcut-note-96.png` and `-192.png`, drawn by
    `scripts/icons-shortcut.py` from the app's own note icon.
  - *Two views:* the header button **Show as list / Show as chat**,
    remembered per device (not synced). The list has one card per note: the
    title (first line, `#` heading marks taken off), two lines of preview,
    the tags, a photo thumbnail, "✓ 3/5" for a checklist and the date of the
    last edit. Pinned notes come first, then by last edit; an album is one
    card. **New note** (bottom right) opens an empty note page; the first
    save sends it.
  - *Note page:* a card, or **Open note** under a long note in the chat,
    opens it full screen, drawn as Markdown. Edit (or double-tap) turns it
    into a text box with the formatting bar; it saves on Done and on
    leaving, as an edit (so it goes to my other devices). Checklists stay
    tappable.
  - *Unsaved text is kept:* what is typed on a note's page is also written
    to this device as a draft (kv `noteDraft:<note id>`, `noteDraft:new`
    for a new note; sealed by the app lock like every kv row), 0.4 s after
    the last key, at once when the app goes to the background, and before
    the app lock locks this tab (the lock waits up to 0.4 s for it). An
    automatic update reload waits while there is unsaved text. After a
    reload, the lock, a closed tab or a crash, opening that note (or **New
    note**) again shows the text box with what was typed; nothing is saved
    before Done or leaving. If the note was changed on another device
    since the draft was typed, the page shows the note as it is now with
    "Text you typed here was not saved…" and **Edit my text** / **Discard
    it**: the draft never replaces the newer text by itself. The draft is
    deleted when the note is saved or deleted. It stays on this device: it
    is not synced and not in backups.
  - *Newest edit wins:* every Notes edit sent to my other devices carries
    the time it was made (`at`, never later than the receiver's clock). A
    device keeps the newest; an older edit arriving late is dropped. Two
    edits with the same time give the same result on every device (the
    text that sorts last). The one case it bites: a note edited on an
    offline phone, then on the laptop, then the phone comes online: the
    older edit is lost. No conflict copy (one owner).
  - *Archive:* in the message menu, **Archive** / **Unarchive**. An archived
    note leaves both views and shows only under the Archived chip; search
    still finds it. Goes to my other devices as a `sync` op `note`
    `{peer, id, arch, at}` (newest `at` wins, like pins). Only in Notes.
  - *Long notes (over 10 KB, up to 1 MB):* a message is capped at 10 KB of
    text (the padding buckets end at 14 KB), so in Notes a longer text
    travels as an encrypted file (the same path as photos) and the row
    keeps the whole text on each device. Search, tags, title and preview
    work on every word. The `sync` message also carries the title and the
    tags as its caption, so the other device shows and finds the note by
    them before the file has come in. The chat view and the list draw the
    first 4 KB with **Open note**; the note page draws all of it. In other
    chats "Too long for one message: Send as file" stays.
  - *Export* (chat info › Notes › **Export notes**, saved as a .zip): one Markdown file
    per note, named after its title (cleaned, made unique), with front matter
    (`id`, `date`, `edited`, `tags`, `pinned`, `archived`); photos and files
    in `media/`, linked from the note; checklists stay `- [ ]` / `- [x]`.
    A small store-only zip writer (`lib/zip.ts`, no new dependency). Made
    on the device; nothing goes to the server.
  - *Import* (same place: **Import files or .zip**, **Import a folder**
    where the browser can pick folders): Markdown or text files (Obsidian,
    Joplin, Bear, a cha7 export) with the pictures they link to, or a Google
    Keep Takeout .zip (title, text, checklist items, labels as `#tags`,
    archived, attached images). Each file becomes a note with its date;
    front-matter `tags` become `#tags`. A note already here, or an empty
    one, is skipped. Imported notes go to my other devices like any note.
    `lib/notesimport.ts`.
  - *Keeping notes safe:* notes live on my devices and in my backup only.
    When there is no backup, or the last one is over 7 days old (and
    automatic backups are off), Notes shows a quiet line "Last backup: 9
    days ago · Back up". On an iPhone or iPad in Safari, not added to the
    Home Screen, a one-time card says Safari may delete the site's data
    after 7 days without a visit, and how to add cha7 to the Home Screen.
- <a id="tags"></a>**#tags** (every chat: 1:1, groups, Notes): `#` then a
  letter of any script, then letters, digits, `_` or `-`; at most 32
  characters; `#Plans` = `#plans`. Not a tag: `# Title` (a heading), `#1`,
  `C#`, a `#` inside a link or code. Drawn green; a tap opens the chat's
  search with `#tag`, whose hits are messages carrying that tag (not the
  word in passing). Drawn but not tappable in the P2P chat. A tag is plain
  text: nothing new is sent, nothing on the server changes.
  `web/src/lib/tags.ts`.
- <a id="search-all"></a>**Search across all chats:** the chat list's
  search box, from 2 characters, shows matching chats by name as before,
  and under them a **Messages** section: every message whose text, caption
  or file name has the words, in every chat, newest first (chat name, a
  line of the message, the time). A query that is one `#tag` finds that tag
  only. A tap opens the chat at that message. Results come in as found and
  stop at 500; a new keystroke cancels the running search. View-once and
  deleted messages are never found. It walks every stored message by time
  (the `byTs` index, database version 7) and opens each one, since rows
  are sealed and can't be indexed by text: about 20,000 rows a second on a
  phone.
- <a id="remind-me"></a>**Remind me** (up to 4 weeks ahead): **Remind me**
  in the menu of any message (any chat) or note, or the bell on the note
  page, opens a time sheet: In 1 hour, This evening 18:00 (until 17:00),
  Tomorrow 9:00, Next week (Mon 9:00), or a day, hour and minute
  (`TimeSheet.svelte`, shared with Send later). At that time the reminder arrives
  in **Notes** as an **unread** incoming message, "Reminder" with a quote of
  the note or message (for another chat with its name; a tap opens that
  chat at the message), on all my devices. Until then the original shows a
  bell with the time, and a **Reminders** chip in the Notes tag row lists
  what is waiting, with Change time and Remove. A delivered reminder's menu
  has Remind me again, Copy, Select and Delete.
  - *Typed, in Notes:* a note like `remind me to call the bank in 2 minutes`
    or `… tomorrow`, `… Fri 9:00`, `… in 3 days` shows a chip above the
    message box with the time it understood ("Today, 19:59"); tap it to
    change, × to send a plain note. English only, on purpose narrow: what
    isn't understood as a whole stays a plain note (`tomorrow 25:00`). A day
    without a time means 9:00. The note keeps its text as typed.
  - *How:* my app seals the reminder now, to **my own key of the delivery
    day** (every device of mine can work that key out; nothing is looked
    up), and hands it to my own inbox (`{t:'later', op:'put', at, env}`),
    which holds the sealed envelope in its `later` table. The inbox's alarm
    delivers it to all my devices at the time (0 to 59 random seconds into
    the minute picked, so a wake on the full minute doesn't say "reminder") and asks for the usual
    message push. The server learns *when* and *how big*, never what. The
    quote it carries is at most 200 characters, sealed like any copy
    between my devices.
  - *Notification:* with cha7 closed, the usual "New message" (the service
    worker is unchanged); with cha7 open, "Reminder" (text only as the
    "Show message text" setting allows).
  - *Synced:* the list of waiting reminders goes to my other devices
    (`sync` op `remind`, newest wins), into backups (a passkey backup keeps
    only that a reminder is set, without its quote) and to a newly linked
    device, which also asks the inbox once (`later list`). After an account
    reset the waiting reminders are sealed again to the new keys.
  - *Limits:* 50 waiting per account, at least a minute ahead, at most 4
    weeks ("Up to 4 weeks ahead."). A reminder for a note deleted for good
    is removed; one in the trash stays. Needs a connection to set.
  - *A message the other side deletes:* the reminder stays, its quote goes.
    The words leave the list on this device, a reminder that arrived
    already (its row in Notes) and one that arrives later: each then quotes
    "Message deleted" (the held envelope was sealed with the words and
    can't be changed, so the app leaves them out when it arrives; a device
    that never had the message can't know and shows the quote it was
    sent).
- <a id="send-later"></a>**Send later** (up to 7 days ahead; text in 1:1
  chats): **Send later** in the + menu, or right-click / long-press on Send
  (iOS Safari: the + menu only), opens the same time sheet (In 1 hour,
  Tomorrow 9:00, or a day and time). With text in the box it is scheduled
  at once. With an empty box the time comes first: a chip above the box
  ("Sends Fri 9:00", tap to change, × to drop it) keeps it, and the next
  Send schedules the message instead of sending it (not with view once on).
  A bar above the message box shows what is scheduled in this chat, with Send now, Edit, Change time and Delete.
  - *How:* the same held envelopes as Remind me. My app seals the message
    now to the contact's key of today, my own inbox holds it and hands it
    to theirs at the time (a contact on another server too, signed server to
    server like any federated send); their server learns nothing before.
    The envelope's time is the delivery time, so a disappearing timer
    counts from then and the contact sees it as sent then. They can't tell
    it was scheduled.
  - *Why 7 days:* the contact's key of today is valid until the end of
    today (UTC) + 7 days, minus 6 hours for retries. Sealing to their key of
    the delivery day would allow about 4 weeks; not built.
  - *If it can't go:* a server that is down, paused or not trusted at that
    moment is tried again (1, 5, 15, 60 minutes) until the key runs out;
    then it fails (out of time: status 408) and the scheduled list of that
    chat shows it as not sent. 20 waiting per account. No photos,
    files, view once or groups.
  - *A change at the very moment it leaves:* while my inbox is handing a
    message over, a new text or time for it is refused (`put` answers 409)
    and replaces nothing: the message goes as it was, once. The app says
    "It is being sent right now, as it was. The change was not kept." and
    shows the message as sent (with the text that left) when the inbox says
    so. Scheduled messages sync to my other devices
    (`sync` op `later`) and are in backups.
- **Floating date:** one day label floats at the top of the chat and shows
  the day of the messages under it (never more than one: the day separators
  themselves stay in the flow and scroll away). It shows only for older
  days, for someone scrolling back through the past; over today's messages
  it stays hidden. Clicking it, or a separator, opens the jump-to-date picker.
- <a id="p2p-chat"></a>**P2P chat** (optional, per contact; the arrow-right-arrow-left button in the chat
  header, right of the calendar, opens the "P2P Cha7" page: start or join,
  how it works, and the relay-only option): a second, separate chat with an accepted contact that runs straight
  between the two browsers over a WebRTC data channel, while both have cha7
  open. Text (formatting and links as in the normal chat), photos, voice
  notes and files. Nothing in
  it is stored on the server or on the device, synced to my other devices,
  backed up or exported; it lives in memory and is gone when it ends.
  - *Before it opens*, both sides are told: "You'll both see each other's IP
    address. Nothing is saved. It ends when either of you closes it." (it's
    for people who know each other). The contact sees a large green card in
    that chat, "<name> wants a P2P chat", with that same warning and **Join**
    / Decline: one tap joins (and "Wants a P2P chat" in the chat list), for
    60 seconds. If I have several devices open, all show it; the
    first to join gets the chat. If both press Start at once, one chat opens.
  - *The chat* is its own panel over the normal chat, marked "P2P · not
    saved", with the state (waiting, connecting, connected) and an End
    button. The back arrow (or Esc) shows the normal chat while the P2P chat
    stays connected ("P2P chat is open · Open · End").
  - *Like the normal chat:* the same message bar (+ opens the file picker
    directly, the photo icon inside the empty box opens photos and videos
    only, mic / Send). The same message menu (right-click, long-press,
    the ⋮ button): the reactions (the six and **+**), **Reply** and **Copy**;
    double-click on a message or its row, or swipe right on any message,
    replies; double-tap gives ❤️. Replies show the same quote, reactions
    the same way (one each, tap again to take it back). My messages get
    **one tick** when the other side has them (a file: all of it); there
    are no read ticks. One photo picked shows a preview with **Edit** (the
    same photo editor) before Send; several files, or a video, go at once.
    Voice notes and audio play in the same player (waveform for recorded
    voice notes, speed button). No edit, delete, albums, location, contact
    cards, view once or forwarding: the chat is gone when it ends anyway.
  - *It ends* when either side presses End, closes or reloads the app,
    loses the connection, keeps the app in the background for more than a
    minute, or blocks / deletes the contact. Both sides then see "P2P chat
    ended." in the normal chat: a line on screen, not a message.
  - *Connection:* STUN (`stun.cloudflare.com:3478`, free) finds a direct
    path. Where none exists (strict carrier or company NAT, UDP blocked),
    Cloudflare Realtime TURN relays the encrypted traffic: over UDP, TCP or
    TLS on port 443, so it gets through most firewalls. The app gets TURN
    credentials from the Worker (`/api/turn`, signed, members only, at most
    30 fetches a day per member), which makes them from its secret TURN key;
    they last 4 hours and the app reuses them while 2 hours are left. The
    Worker keeps three URLs (UDP 3478, TCP 3478, TLS 443) and never port 53
    (browsers block it). The relay sees only DTLS ciphertext and costs
    $0.05 per GB (text is tiny). Without TURN set up (no secrets), or if the
    credentials don't come within 3 seconds, it tries STUN only (an empty
    answer is remembered for 15 minutes). If nothing
    connects within 20 seconds: "Couldn't connect the P2P chat. Try again,
    or keep using the normal chat." Nothing falls back to the cha7 server.
  - *Photos, voice notes and files* (the plus button and the microphone in
    the P2P message box; several files can be picked at once): up to 25 MB
    each, sent over the same channel, one after another, with the progress
    shown on both sides ("Sending 45%", "Receiving 45%"). Photos are shrunk
    to 1600 px and re-encoded as in the normal chat (which drops location
    and other metadata); they show as a thumbnail (blurred if "Blur photos"
    is on) and open in the photo viewer. Audio (the same types as in the
    normal chat) and recorded voice notes get a player (one recording at a
    time: a second tap on the microphone while it is still opening starts
    nothing). A picture the browser can't read is not sent (a line says
    so: [why](#unreadable-photo)). Anything else goes as it is and shows as a
    row with its name, size and **Save**: it is never opened or shown by the
    app. File names are cleaned (no folders, no invisible characters, at
    most 120 characters). All of it is held in memory only and freed when
    the chat ends; past 250 MB held in one chat, the oldest files are let go
    ("no longer kept").
  - <a id="nearby"></a>*Nearby (no internet):* a P2P chat with no server at
    all, for two contacts who are together on one wifi or one phone's
    hotspot while the internet is down. On the P2P Cha7 page, under "No
    internet?": **Nearby (no internet)**. One taps **Show my code**, the
    other **Scan their code** and scans it; the scanning phone then shows a
    code of its own, the first one scans that, and the usual P2P chat opens
    on both, marked "Nearby · no server". Steps on screen; **Start over**
    begins again. **No camera?** passes the codes as text instead (two
    browsers on one computer, for example).
    - *No server:* the codes carry what the two browsers need to find each
      other (local addresses, the ICE password, the DTLS fingerprint), so
      nothing goes to cha7 and no STUN or TURN server is asked. It works
      with the app loaded offline from the service worker (the QR decoder
      is cached with the app, see below).
    - *Contacts only:* each code is sealed with a key that only my account
      and the contact's can make. A code from anyone else is refused
      ("Refused: that code wasn't made by NAME for you…"), and so is one a
      different contact made ("That code is from OTHER, not from NAME"). A
      copied code is useless to a third person: they don't hold the DTLS
      certificate behind its fingerprint.
    - *Addresses:* "Show my code" asks for the camera at once. With the
      camera allowed, browsers give real local addresses instead of hidden
      `.local` names, which some networks can't resolve; one side with a
      real address is enough. If it is refused (or not answered within 8 s)
      the code still comes, with `.local` names. The contact sees my
      address on this network, even with "Relay only" on (the page says
      so).
    - *Waiting:* the answering phone's connection gives up after roughly
      15–30 s if its code isn't scanned; it then makes a fresh answer to
      the same code and swaps the QR on screen, for up to 5 minutes.
    - *What can't work:* a guest wifi that keeps its devices apart ("Couldn't
      connect… use a phone's hotspot" after 20 s), and a hotspot with no
      address at all ("No local network found…").
    - *First use offline:* each device must have loaded the current version
      online once, so the QR decoder is in its cache (iPhone, Firefox and
      Chrome on Windows have no built-in QR reader).
- <a id="voice-calls"></a>**Voice and video calls** (the phone button in
  the chat header, left of the P2P button): a call with an accepted contact,
  audio straight between the two browsers (WebRTC, Opus), set up and
  connected exactly like a P2P chat (same signaling, STUN, TURN relay and
  "relay only" setting). Nothing about a call is stored.
  - *Calling:* the browser asks for the microphone, then "Calling NAME…"
    with a quiet ringing tone and End. No answer within 75 seconds: "No
    answer".
  - *Being called, app open:* a full-screen card over whatever is open, "NAME is
    calling", with **Accept** (green) and Decline, a ring tone (made in the
    browser, no sound file) and vibration on phones, until the call is 60
    seconds old; then it is a "Missed call". The ring is heard once the
    page was tapped or typed in at least once since it opened (`lib/ring.ts`:
    one AudioContext for the app, started inside that first tap, since
    Safari starts one nowhere else, then put to rest and woken for each
    ring); before that it is on screen and vibrates only.
  - *Microphone taken away during a call* (iPhone: a phone call, Siri): the
    call screen says "Your microphone is paused by this device" until it is
    back, or that it was turned off (then end and call again).
  - *Being called, app closed* (with "Notify me when the app is closed" on):
    the device shows a notification that says only **Incoming call**: no
    name, no number of any kind (the push that brings it carries nothing
    else, see [Web Push](#web-push)). A tap opens cha7 (after the app lock,
    if it is on); the call is waiting there and rings for what is left of
    its 60 seconds, with the caller's name. Opened too late, the chat shows
    "Missed call". Not in Brave on Android (it has no push), and on iPhone
    and iPad only with cha7 on the Home Screen.
  - The microphone is asked for only on Accept; if it
    is blocked the card says so and stays. With several devices open, all
    ring; the first to accept gets the call and the others stop. If both
    call each other at once, one call connects. A call that comes while
    another is on is declined and noted as missed.
  - *In a call:* the name, the state (connecting, the running time,
    reconnecting), **Mute**, **Speaker** (only in browsers that can choose
    the sound output and with more than one to choose from; it steps
    through them) and **End**. The back arrow (or Esc) folds the call to a
    green bar above the app (name, time, Mute, End), so chats, a P2P chat
    included, can be used meanwhile.
  - <a id="video-calls"></a>*Video:* every call starts as a voice call (no
    separate video button). Once connected, either side can press
    **Camera** in the call screen to send video, and press it again to stop
    (the camera light goes off; the other side sees the name and picture
    again). The other side's video fills the screen, my own sits small in
    a corner (mirrored); with more than one camera a switch button flips
    front / back (on a computer it steps through the cameras). If the
    camera is blocked the screen says so and the call goes on as voice.
    The green bar of a folded call shows no video.
    - *On a computer* (a mouse and a window at least 700 px wide), with a
      camera on: the name and the time stand in the top row between the back
      arrow and the small buttons, and the card is up to 960 px wide, so the
      video is larger. A double-click on the video, or the button in its
      corner, shows it full screen (Esc ends it). Mute and Camera look the
      same way there: white with a crossed-out icon means off. Phones,
      tablets and narrow windows keep the name and time under the video.
    - *Quality, to keep the relay free:* a direct path costs nothing, so
      it gets up to 1280×720, 1.5 Mbps, 30 fps (sharp on a computer
      screen too). Over the TURN relay (or while the path isn't known yet)
      360p at 400 kbps, 24 fps: about 0.4 GB per relayed hour, against
      Cloudflare's 1,000 GB free TURN data a month. Checked every 5 s while
      the camera is on; the browser goes lower by itself on a weak line.
    - *When the month's relay allowance is used up* (see Usage today):
      video is not sent over a relayed path ("Video is off: this server's
      relay allowance for the month is used up"); voice goes on, and direct
      calls keep video. The camera is not even asked for then.
    - <a id="ring-light"></a>*Light (a ring light, like Edge Light on a Mac):* while my camera is
      on, a small **Light** button (a bulb) sits in the top right corner of
      the call card, across from the back arrow (the row below keeps Mute,
      Camera, End). On: the call screen gets a frame of plain light colour
      all round (the call is inset inside it, nothing covered, the video
      gets smaller on a short screen) that lights my face in a dark room.
      With it on, a sliders button appears beside it (a long press on the
      bulb on a phone does the same; opening it turns the light on):
      **Brightness** (the frame's width, 8–40 px) and **Warmth** (2700 K
      amber-white to 6500 K white, in even mired steps). On a computer the light dims in a small circle around
      the mouse pointer. Brightness and warmth are remembered on this device
      (localStorage `cha7-ring-light`); the light itself starts off in every
      call and goes off with the camera or the call. *Too dark?* While the
      camera is on and the light off, the app looks at my own camera
      picture every 2 s (drawn 32×18, mean luma); under 0.18 twice in a row
      it offers "Too dark? Turn on Light". It never turns on by itself. All
      on the device: nothing is sent, the other side just sees a better lit
      face. A web page can't raise the screen's brightness: turn it up
      yourself. On a computer it lights the browser window only (full
      screen is better). Code: `lib/ringlight.ts`, `CallScreen.svelte`.
    - <a id="screen-share"></a>*Share my screen* (computers only: phones and
      iPads have no screen sharing in the browser, so the button isn't
      there): a small screen button in the top right corner of the call
      card, beside Light. The browser asks which screen, window or tab;
      then it goes in place of my camera ("You are sharing your screen").
      The other side, on any device, sees it whole (fitted, not cropped)
      with a small **Screen** label. Stop with the same button or the
      browser's own "Stop sharing": the camera comes back if it was on.
      Closing the picker without a choice changes nothing. No sound from
      the computer, only the microphone. Quality favours sharp text over
      motion: direct up to 1080p at 15 fps (within the camera's 1.5 Mbps),
      relayed 720p at 5 fps within 400 kbps; with the month's relay
      allowance used up, no sharing over a relayed path (as for video).
      Light is hidden while sharing.
  - *It ends* when either side presses End, closes or reloads the app,
    blocks or deletes the contact, or the connection is lost for more than
    20 seconds. Unlike a P2P chat it does not end because the app is in
    the background (see Known limits for phones). One call at a time:
    calling someone else during a call says "You're already in a call. End
    it first."
  - *Afterwards* a line shows in the normal chat, on screen only, not a
    message: "Missed call", "Call declined", "No answer", "Call ended ·
    3:12", "Call lost · 3:12" ("Missed call" in the chat list too).
  - While the tab is hidden, an incoming call also shows a pop-up
    (the name and "Incoming call") if pop-ups are on in Settings. It and
    the push's notification replace each other, so there is one.
- <a id="group-calls"></a>**Group voice calls** (the phone button in a group's
  header): voice only, for groups of up to 4 people, me included. Above
  that the button is dimmed and a tap says why: every two people in a call
  have their own connection (6 for 4 people), and each phone sends its
  voice once per other person.
  - *Starting:* every member's devices ring, with the app closed too
    ("Incoming call", as for 1:1 calls): "Ann is calling the group",
    **Accept** / **Decline**. Declining only stops the ringing on that
    device; the call goes on for the others, and the group's chat shows "A
    group call is on · **Join**". Anyone can join while it is on; a late
    joiner connects to everyone already in it. Nobody joins within 75 s:
    "Nobody joined", and the others see "Missed group call".
  - *In the call:* the group's name and the running time, one row per
    person (name, connecting / connected, muted, a green edge on whoever
    is speaking), **Mute**, **Speaker** (as for 1:1 calls) and **Leave**.
    The back arrow folds it to the green bar. No camera, no screen sharing
    and no Light in a group call.
  - *Ends:* leaving drops my connections and the others go on; the call
    ends when one person is left. Afterwards every member's chat shows
    "Group call, 4 min" (on screen only, not a message).
  - *One call at a time:* a 1:1 call that comes during a group call is
    noted as missed; a voice recording in progress is parked when I join.
  - *Direct:* everyone in it sees everyone's IP address, unless "Relay
    only" is on (then all connections go through TURN). Over TURN each
    relayed connection counts on its own, still far below the free 1,000 GB
    a month for voice.
  - Code: `lib/groupcall.svelte.ts` (the mesh), `lib/groupcall.ts`,
    `GroupCallScreen.svelte`.
- Message requests: strangers can send up to 10 messages until accepted;
  block and unblock. An inbox counts at most 500 strangers at a time (at
  most 100 of them through any one friend server); one that was last
  heard from 90 days ago is forgotten and starts at 10 again.
- Offline queue: messages, receipts and edits wait on the device and go out
  when the connection is back. What fails for a passing reason (no network,
  a busy or full inbox) is tried again after 5 s, then 10, 20, 40, at most
  60. What only waits for a contact's keys doesn't slow that down: it is
  looked at once a minute, after everything else, and never holds back
  messages to other people (`nextRetry`, `waitingLast` in
  `web/src/lib/outbox.ts`). A newer profile photo replaces an older one
  still queued for the same person. The diagnostics log (Settings) has an
  `outbox:` line when the outcome changes.
  - <a id="outbox-lanes"></a>*Two lanes:* what goes to my own inbox (the copies for my other
    devices) and what goes to everyone else are sent side by side, each in
    order (`laneOf`, `flushLane` in `web/src/lib/outbox.ts`). The server
    holds a copy for my own devices until they confirm it (up to 1.5 s for a
    frozen phone, see [one row](#one-row)); in one lane that wait held up
    every message behind it, so a chat opened while news waited, or an
    edit or reaction, reached the other person up to 1.5 s late. Now an
    edit, reaction or delete queues the other person's copy first; pin,
    archive, mark unread, verify, mark read and the other copies for my
    devices only queue and return at once. A copy of a sent message waits
    for that message to leave (the other lane wakes it). Each lane keeps its
    own retry timer and log line (`outbox (my devices): …`).
  - <a id="outbox-deleted"></a>*Deleted or edited while it is on its way:* a
    message's row is read when its entry is taken up, again after its file
    is uploaded (minutes, for a video), and once more right before the
    request that carries it (`leaving` in `flushPass`; several entries wait
    in one request's batch while the ones behind them upload). A message
    deleted before that last look is not sent, a row that is gone is never
    written back, and a caption edited meanwhile goes as edited. Deleting a
    message stops its upload (`StoppedError`, no "Send failed"); the upload
    of a file forwarded to several chats goes on, because the other chats'
    messages wait for it. The last look also marks the row `tried` (per
    member in a group: `mem[member].tried`), in the same transaction. From
    then on the envelope may be at the other side although no answer said
    so (the request is under way, or its answer was lost), so **Delete for
    everyone** and an edit also send their `delete` / `edit` to that
    person, behind the message (`mayHaveLeft`, `mayHaveCopy`; an app that
    never got the message ignores them). The mark goes when the message is
    sent, when the server refuses it for good, and when nothing was sent at
    all (no keys yet, or the server asked to wait). **Delete for me** sends
    nothing: before the mark the message never leaves, after it the other
    person keeps what they got.
- Enter sends on computers (Shift+Enter for a new line, and never while an
  input method is composing a word); on phones Enter is a new line and the
  send button sends. Tapping Send keeps the keyboard open (the button never
  takes the focus from the message box).
- **Staying at the bottom:** reading the newest messages, the chat follows
  new ones and also messages already shown that grow (the last one edited to
  a longer text, a reaction added, a photo loaded), so their end never hides
  below the screen. Scrolled up (more than 80 px from the bottom), it stays
  where you are and counts new messages on a "N new" button.
- **On-screen keyboard:** the chat shrinks to sit above it, so the last
  message stays in view. Android resizes the page itself
  (`interactive-widget=resizes-content`); on iPhone and iPad the keyboard lies
  over the page, so the app sizes itself to the visible area
  (`visualViewport`, CSS `--app-h`, `web/src/lib/viewport.ts`) and undoes the
  page shift Safari adds while typing in a chat. When the message list gets
  shorter, its bottom stays put (normal and P2P chat). A long message being
  typed or edited never grows the box past what is visible above the
  keyboard: on a phone it is at most 30% of the visible height, shrinks to
  about two lines if needed, scrolls inside and keeps the cursor line in
  view; the "Editing" quote over it is two lines at most.
- <a id="disappearing-messages"></a>**Disappearing messages:** a timer per chat, 1:1 and groups: **Off**,
  **1 hour**, **1 day** or **1 week** (chat info page: tap the name; not in
  Notes). With it on, every new message, photo, audio and file is
  deleted from every device that long after it was **sent**. How it is
  built: [Disappearing messages, how it works](#disappearing-messages-protocol);
  what it can't do: [Known limits](#limits-disappearing).
  - *Who can change it:* either side of a 1:1 chat (the contact must be
    accepted), and **any member** of a group. A line in the chat says who
    changed it to what ("Ann set disappearing messages to 1 day", "You
    turned off disappearing messages"). The chat header shows the timer
    next to "encrypted", the chat list a small stopwatch.
  - *What it applies to:* messages sent **after** the change. Older ones
    stay as they are (those sent under a timer keep that timer; those sent
    without one stay). Turning it off stops new messages from disappearing;
    it doesn't rescue ones already on their timer.
  - *In the chat* a disappearing message has a small stopwatch next to its
    time (hover: when it goes). When its time is up, the bubble and its file
    go from the device, with no placeholder. The lines about the timer stay.
  - *With the rest of the app:* edit, reactions, delete, star, search and
    view once work as usual until it goes (a starred one goes too; a
    view-once one goes at its time even if never opened). A **forward** is
    a new message under the timer of the chat it goes to. A **reply** to a
    disappearing message quotes nothing of it ("Disappearing message"), so
    the quote doesn't outlive it. An **export** has `[disappearing message]`
    in its place. A message that waited in the outbox past its time is
    never sent; one that arrives after its time is never shown.
  - *My other devices* follow the timer and delete their own copies by
    themselves. A device that was off deletes what is due the next time
    cha7 is opened on it.
  - <a id="default-timer"></a>*Default timer for new chats* (Settings › General › Privacy ›
    **Disappearing messages**: Off, 1 hour, 1 day, 1 week; off at first):
    a chat that starts on this device from then on begins with that timer.
    That is a contact I add or accept, someone who joins with my invite,
    and a group I make. It is set like any timer change: the chat gets the
    line "You set disappearing messages to …", my first message already
    carries the timer, the other side gets the usual notice and can change
    it. Chats I already have are not touched, nor is a chat whose timer
    was ever set (by the other side, or on another device of mine). The
    setting is **kept on this device**: there is no settings sync between
    my devices, so each device has its own default (the timer of a chat
    itself does follow to my other devices, as always).
- <a id="forward"></a>**Forward:** "Forward" in the message menu sends the same text, or the same
  photo / audio / file from this device, to other chats or to Notes. It's
  marked "Forwarded" (`fwd: true` in the encrypted message); who wrote it is
  not sent along. A photo, audio or file must be loaded on this device first.
  - *The picker* lists contacts, Notes and the group chats I am in
    (no blocked contacts, no groups I left or was removed from). Tick **up to
    3 chats** (then the other boxes are off and it says "Up to 3 chats"),
    then **Forward**. A view-once message can't be forwarded (in a selection
    it counts as skipped).
  - <a id="forward-once"></a>*A file to several chats is uploaded once.* A photo, video, audio or
    file forwarded to more than one chat goes to my **own** inbox one time,
    with everyone in the chosen chats as its readers (the way group media
    works), and each chat gets a normal message pointing at that one copy
    (`blob.at` = me). A 25 MB video to 3 chats: 17 upload requests instead
    of 51 (and my other devices download it once, not three times). The plan
    is a pure function (`planUploads` in `web/src/lib/forward.ts`, tested in
    `scripts/forward-test.ts`): at most `MAX_BLOB_READERS` readers per
    upload, a chat never split, and nobody gets the same upload in two
    chats (the server lets a file go once each reader has it, so their
    second copy could be gone); chats that don't fit share another upload.
    A forward to a single 1:1 chat goes the usual way (to their inbox).
    Finished shared uploads are remembered (kv `sharedUploads`, the last
    100), so a restart doesn't upload again. The file counts against **my**
    inbox's file space (200 MB) until every reader has it, or the retention.
    Each of my own rows keeps its own id for the copy on this device; the
    `sync` copy to my other devices names the stored id as `blob.src`
    (only ever with `at`, and only between my own devices). On the device
    that gets it, each row stores its file under its own id anyway (see
    [one file, one message](#file-per-row)).
  - *Several messages:* with messages selected, the top bar has **Forward**
    left of Copy and Delete. It opens the same picker and sends every
    selected message, in the order they stand in the chat, to each ticked
    chat. What can't be forwarded is left out and counted in the line shown
    after ("2 skipped"): deleted messages, and photos / audio / files not
    loaded on this device. Selection mode ends after forwarding.
  - *What else:* a contact card is forwarded as the same card; a shared
    location is never forwarded (skipped); photos of one album that are
    forwarded together arrive as an album.
  - *Limit:* at most 30 messages at once (a bigger selection gets a message
    saying so and nothing is sent), so one forward stays under the default
    "messages per minute per sender" limit in every chat. Code:
    `forwardMany`, `MAX_FORWARD_CHATS`, `MAX_FORWARD_MESSAGES` in
    `web/src/lib/chats.svelte.ts`.
- <a id="import"></a>**Import WhatsApp / Telegram / cha7 history** (chat info page: tap the contact's name; above Export): the
  history goes into the open chat, on this device only. Nothing is sent to
  the server or the contact, so it costs no Cloudflare usage; it travels in
  backups and device links like other messages (each device that wants it
  without those imports it itself).
  - *WhatsApp*: the export `.zip` (WhatsApp Web puts a `.txt` and a `.md` in
    it), or either file. The `.txt` gives times to the second; the `.md` adds
    which message each reply quotes. iPhone/Web (`[11/16/26, 9:22:21 AM] Name:
    text`) and Android (`16/11/2026, 09:22 - Name: text`) lines, day- or
    month-first dates (decided from the whole file), 12 or 24 h, messages over
    several lines, "edited" tags. WhatsApp's own lines are skipped. Media in
    an export "with media": iPhone `<attached: 00000012-PHOTO-….jpg>` and
    Android `IMG-20261116-WA0003.jpg (file attached)` lines, with a caption on
    the lines after it.
  - *Telegram*: `result.json` of a 1:1 chat (groups are refused), or the
    export folder zipped so the photos come along. Exact times, replies,
    edits, formatting (bold, italic, strike, code, as Markdown) and the reactions that are
    an emoji (not Telegram's own sticker emoji).
  - *cha7's own `.txt` export* (Export .txt of a 1:1 chat), picked with
    Import WhatsApp: recognised by its first two lines ("cha7 chat with
    Name", "Exported …") and read as itself (`parseCha7Txt`), shown as
    "from cha7". An indented line (four spaces) belongs to the message
    above it, whatever it looks like. An export from before 23.12.26 has
    a message's further lines at the left edge: read as before (a line
    there that starts with four spaces loses them). Its header names the other person, so "Which one is you?"
    starts on the other name: right whoever wrote more, and right for a file
    exported on the other side of the chat (there the names swap). "(edited)"
    marks an edited message (not a third person); `[photo]`, `[video]`,
    `[audio]` and `[file: …]` become notes of what the export left out, with
    their caption; a reply's quote is shown as a quote above it (the export
    keeps only its text); reaction lines, `[deleted]`, `[view once]`,
    `[disappearing message]` and lines about the chat (`*`) are left out.
    Times are the exporting device's, to the minute.
  - *Remove imported messages (N)* (same place, once a chat has imported
    ones): deletes every imported message of the chat, with its photos,
    after asking. They exist only on this device, so nothing is sent; what
    was sent and received in cha7 stays. For an import that went wrong (the
    wrong "Which one is you?"): remove, then import again.
  - Files up to 500 MB (read whole into memory: on phones, big zips can be
    too much for the browser tab). A compressed file inside a zip may unpack
    to 256 MB at most, and all that are read from one zip to 2 GB together
    (counted while unpacking, not taken from the sizes the zip states);
    beyond that the import stops with "A file in that zip is too big to
    unpack here."
  - A preview shows the count, the dates and "Which one is you?" ("You" on
    WhatsApp; on Telegram the id that isn't the chat's). Photos (JPG, PNG,
    WebP, GIF) and audio (voice notes `.opus` / `.ogg` as voice messages; `.m4a`,
    `.mp3`, `.aac`, `.wav` as audio) in a zip, up to 25 MB each, are kept like
    received ones. Video, documents, stickers, HEIC photos and anything the
    export left out become a note ("Video not in the export"): video would
    fill a phone's browser storage fast. Ogg voice notes may not play in
    older Safari versions. Ids come from the content, so importing the
    same file again adds nothing twice.
  - *Order:* many exports name only the minute, so several messages share
    one time, and a chat sorts by time. Each later message with a time the
    file already used is kept one millisecond on (`fileOrderTimes` in
    `importer.ts`; at most 999, so it stays in its second): the chat reads
    in the order of the file. Its id is still made from the export's own
    time, so a second import of the same file adds nothing. Messages
    imported by a version before 23.12.26 sit at the export's time, in no
    fixed order within a minute: **importing the same file again puts them
    in the file's order** (only their time changes, by under a second;
    stars, reactions and the photos stay) and reports them as "already
    here".
  - Imported messages say "· WhatsApp" / "· Telegram" under the bubble and
    can't be edited, deleted for everyone or reacted to (the contact doesn't
    have them); reply, forward, copy and delete for me work. The zip reader
    and parsers are `web/src/lib/importer.ts` (tests: `test:import`).
- <a id="link-cleaning"></a>**Link cleaning:** links in a message, caption or edit lose known tracking
  parameters and AMP wrappers: on paste (so the box shows the clean link)
  and again when sent. Gone: `utm_*`, `fbclid`, `gclid` / `gbraid` /
  `wbraid` / `dclid`, `msclkid`, `twclid`, `ttclid`, `igshid` / `igsh`,
  Mailchimp and HubSpot ids, `amp` and similar; per site `si` / `feature`
  (YouTube), `si` (Spotify), `s` / `t` (X), `ref_` (IMDb), Amazon's `tag` / `ref` / `pd_rd_*`.
  Instagram links to a post, reel or story and TikTok links to a video or person lose their whole query (what it is, is in the
  path; every parameter there is share tracking, e.g. `cnvx`, `igsh`; only
  `img_index`, which photo of a post, stays), and so do X / Twitter post links (`…/status/<id>`: `?s=`, `?t=`, `?a=`) and
  Threads post and share links (`…/@name/post/…`, `/share/…`: `?xmt=`, `?slof=`). Other pages
  of these sites lose only the known trackers (a search needs `?q=`, and
  `l.instagram.com/?u=` is the address it leads to).
  Google's `/amp/s/…` and `*.cdn.ampproject.org` links
  become the page itself, without a trailing `/amp`. On any other link `/amp`
  stays: it can be the page's own name (`wikipedia.org/wiki/Amp`). `amp` and
  `outputType` go only when they ask for AMP (`amp=1`, `outputType=amp`). The rest of a
  query stays exactly as written (it's often the page: `?v=` on YouTube, `?q=` in a search),
  and so does the text right behind a link (`[a](…)[b](…)`, a spoiler, a table's cell),
  and a link typed without `https://` stays without it (`cleanLinks` in
  `web/src/lib/text.ts`). A site counts only on its real domain: a host
  must end in the site's own domain (`youtube.com`, `x.com`…), and for
  Google and Amazon, which have one per country, in the name plus one
  country ending (`google.de`, `amazon.co.uk`, `google.com.br`). So
  `google.scam.com` or `amazon.com.scam.net` are never treated as Google
  or Amazon.
- **Links:** full `https://…` addresses and bare ones like `cha7.pages.dev/x`
  (opened as https://) become links, in the chat and in the gallery's Links tab. A bare address must end in a common
  top-level domain, so emails, `file.js`, `readme.md` or `v1.2` stay text. So does a bare address
  with letters such as `ñ` or `ü` in the site's name (`españa.com`); with `https://` it is a link.
  - *Shown short:* a link is drawn without `https://`, `http://`, `www.`
    and a lone `/` at the end, as browsers' address bars show it:
    `https://www.tiktok.com/@x/video/1` reads `tiktok.com/@x/video/1` (in
    the chat, the P2P chat, view once, the gallery's Links tab, reply quotes,
    the "Replying to" bar and the chat list's preview line). Only the
    drawn text: the link opens the whole address, and the stored message,
    a copy and search keep it whole. Taking these off
    the address itself could break it (a bare address opens as https://,
    `www.example.com` and `example.com` can be different sites, and a bare
    address with an uncommon ending isn't a link at all). A
    `[text](address)` link shows its own text (`shortLink` in
    `web/src/lib/text.ts`, drawn in `FormattedText.svelte`).
  - *Site labels:* a link to a well-known site reads as a short label, made
    from the address alone (nothing is fetched): `YouTube · dQw4w9WgXcQ` (the
    video's own code, so two videos never look the same; also a short, live, a playlist; `@channel`), `X · @user` (a post or profile),
    `TikTok · @user`, `Instagram · <code>` (a post or reel) / `@user`,
    `Threads · @user` (`Threads · <code>` for a `/share/` link), `IMDb · tt38973703` (a title; `nm…`: a person), `Spotify · <code>` (track, album, playlist, episode,
    artist, show), `GitHub · owner/repo` (`#12` for an issue, pull request
    or discussion), `Reddit · r/name` / `u/name`, and `Maps` (Google and
    Apple). Hovering shows the whole address (`title`); on a phone, copy or
    long-press it. The host must be exactly one of the site's own
    (`evil-x.com` and `x.com.example` are not X; no port, no `user@`), and
    a name in the label must be plain letters, digits, `.`, `_`, `-` (at
    most 30; a code 40), or there is no label: an address can't put words of its own
    into one. Pages of the site (`x.com/home`, `instagram.com/explore`) get
    none. The gallery's Links tab shows the label as its first line.
    `siteLabel` in `web/src/lib/text.ts`.
  - *Long links cut in the middle:* a link without a label that is still
    longer than 48 characters after the above reads as its host, the first
    path part, `…` and the end: `example.com/news/…/some-article-name`
    (`cutLink`). The host is never cut.
- **Big emoji:** a message of only one emoji (with a skin tone, a family, a
  flag or a keycap: still one) is drawn large with no bubble behind it (2.2
  times the text size), in the chat, the P2P chat and view once. Two or
  more emoji are normal text. With a reply quote or "Forwarded" above it
  the bubble stays. Not for captions (photo, video, file, album), contact
  cards and places; `1`, `#`, `:)` and `©` stay normal text. `bigEmoji` in
  `web/src/lib/text.ts` (Intl.Segmenter, with a pattern as fallback).
- **Tidy whitespace:** spaces at the end of a line, and blank lines at the
  start and end of a message, are not drawn, and two or more blank lines in
  a row are drawn as one. Not inside code. Done on the parsed blocks
  (`shownBlocks` in `web/src/lib/markdown.ts`), so Markdown reads the same.
  As with links, only the drawing changes: the message, a copy, quotes, the
  chat list and search keep the text exactly as typed.
  Invisible text-direction characters (U+202A–202E, U+2066–2069, U+200E,
  U+200F, U+061C) are left out of message text before it is drawn, linked or
  summed up (`stripBidi` in `web/src/lib/text.ts`), so a link can't show its
  letters in another order than its address has. Right-to-left scripts still
  read right to left.
- **Read receipts** (Settings › General › Privacy): **off by default** (also
  for anyone who never touched the switch). Off: contacts see "delivered",
  never "read", and you don't see their "read" either. Kept on this device. (That a view-once message was opened
  is told either way: see View once.) It saves little Cloudflare usage (a
  "delivered" receipt still goes out, and receipts are batched and ride along
  with replies); it's a privacy setting. "Delivered" goes from the first of
  my devices that gets the message: when another device of mine gets it
  later from the inbox, the inbox marks it (`got` in the `msgs` frame) and
  that device sends no second "delivered" (a "read" still goes).
- <a id="group-read-receipts"></a>**Read receipts in groups** (right below): **off by default**, and only
  counts while Read receipts is on. Off, group members see your messages as
  delivered, not read, and you don't see when they read yours ("Delivered
  N/M" is the last tick). In a group every member answers every message, and
  a message read later than it arrives costs each member a second request
  ("read" after "delivered"), so this one does save Cloudflare usage (see
  [the Free plan](#staying-within-the-cloudflare-free-plan)). Kept on this
  device. The rule is one pure function (`web/src/lib/receipts.ts`, tested
  in `scripts/groups-test.ts`): a "read" for a group message goes out as
  "delivered" unless both switches are on, and ticks show "read" in a group
  only then. Reads that came in while it was off are kept, as in 1:1: turning
  it on shows them.
- Arrow Up in an empty message box opens your last message for editing (while
  it can still be edited); Escape cancels. On computers, opening a chat puts
  the cursor in the message box (not on touch screens: the keyboard would
  cover the chat).
- Minimal bubbles: the time (24-hour, no AM/PM) and the ticks sit inside
  the bubble at the end of the last line, and move to a line of their own
  only when that line is full (or after a list or code block). In a run of
  messages sent close together, only the last bubble shows them (and one
  still sending or failed). An edited
  message shows a small pencil there; "edited 15:12" shows on hover or tap.
  Reactions sit at the bubble's bottom left corner on both sides. Longer
  notes ("Not delivered to X · retry") stay on a line under the bubble.
  - *Photos and videos:* alone they have no bubble, no time and no ticks.
    A small dark pill on the photo shows a clock while it waits to send, a
    red "!" if it failed, and the disappearing timer if the chat has one.
    With a caption, a quote or "Forwarded" they keep the bubble and time.
    Albums follow the same rule. The photo viewer shows the time and ticks
    under the photo's bottom right corner. Its bar, left to right: Delete
    for me (trash; the same as in the message menu, so no undo for a photo; in
    an album the viewer moves on to the next photo; from "Shared in this
    chat" the tile goes too, also for a photo from a part of the chat that
    is not loaded: the viewer keeps the photo's message itself), Full size,
    Save, Close. The viewer is closed and has let go of the file before the
    file is deleted. Voice messages and audio files
    show no time (ticks stay).
  - My bubbles are a darker grey
  (`--out: #232832`). Both sides keep the same gap to the edge: the chat's
  scrollbar sits at the window's edge, outside that gap.
- Message menu: right-click a bubble with a mouse, long-press it on a touch
  screen; no ⋮ buttons on screen. "Select" in the menu starts picking several
  messages (then a long-press picks or unpicks one). Keyboard users Tab to a
  ⋮ that shows just outside the focused bubble. The entries come in order
  of use, in two equal columns (Reply | Copy, Forward | Edit, Select | Pin;
  a missing entry leaves no hole), only as wide as its entries need, on the
  bubble's side: Edit shows the minutes left of its hour as "42 min"
  (not in Notes); then, under a line and full width, **Delete…**, which asks "Delete for me" or
  "Delete for everyone" (and that one asks once more), so the two can't be
  mixed up; where only "for me" is possible the entry is just that. On a
  touch screen every entry is 44 px tall; with a mouse they stay compact.
  A view-once message has no Edit, Copy or Forward.
  - *Closing it:* a click or tap anywhere outside the menu (the messages, the
    header, the message box), Esc, or scrolling the message list, however it
    was opened. A click inside the menu doesn't close it. The click that
    closes it does nothing else (it doesn't open the photo under it, start a
    swipe or a selection); only a click in the message box also puts the
    cursor there. A right-click on another message moves the menu to it.
- **Swipe a message** (touch screens only; a mouse drag selects text): right
  on any message, mine or theirs, starts a reply; left on my own starts an
  edit (while it can still be edited: an hour). No swipe deletes: Delete is
  in the message menu. Photo, audio and file messages swipe like text ones:
  editing one of mine edits its caption, as Edit in the message menu does.
  A swipe can start anywhere on the bubble, also on the photo or on the play
  and speed buttons, but not on the audio seek bar, a link or the Save link
  (`SWIPE_NO_START` in `web/src/lib/swipe.ts`), so scrubbing stays as it
  was. A short tap still opens the photo or plays the audio; a drag never
  does. Up / down drags scroll the chat.
- **Double-click a message** (mouse only; touch screens keep swipe and
  long-press): on a bubble's background it starts a reply, like Reply in
  the menu, on my own messages and on other people's, in 1:1 and group
  chats. The background is the padding, the empty rest of a line after the
  text ends, the space around the time and the ticks, a file's row, and
  **the whole row the message stands on**: the empty space beside the
  bubble, across the full width of the chat, as in Telegram, so a bubble
  full of text is still easy to reply to (`rowDblClick`; an album's row
  replies to its first photo; day lines and the unread line are not rows). **On
  the text itself a double-click selects the word**, as in any page, so it
  can be copied; no reply then. Which of the two it is, is asked of the
  browser: the caret position under the pointer, then whether the pointer
  is inside the box of the letter next to it (`textAtPoint` in
  `web/src/lib/swipe.ts`; where a browser has neither
  `caretPositionFromPoint` nor `caretRangeFromPoint`, the word the
  double-click selected decides). When a reply starts, whatever the
  double-click selected is unselected and the cursor goes to the message
  box. Never on what has a click of its own: links, the photo, buttons,
  spoilers, audio and video controls, fields (`DBL_NO_REPLY`, `dblReply`).
  Not on deleted messages, system lines, while selecting messages, or when
  I can't write in the chat. On a
  closed view-once bubble it replies too **without opening it**: for that,
  a single mouse click on such a bubble opens it after 0.3 s (touch and
  keyboard open it at once).
- Search the whole history (Ctrl/Cmd+F, from 2 letters; message text, captions and the names
  of shared files; the bar is the field, its clear ×, the count "1/5" and
  the arrows, no magnifier, so long words fit), jump to a date, per-chat drafts and
  scroll position, pin, archive and mute, chat-list filter, unread badge.
- <a id="albums"></a>**Several photos at once (albums):** the attach button's **Media /
  File** lets you pick **up to 10 files** in one go; pasting or dropping
  several works the same. They are prepared **one after another** (the
  attach button counts "3/10"), then wait in a preview: the photos as a row
  of small pictures (an ✕ on each takes it out), anything else by name, one
  caption field, Send.
  - *Photos* (animated GIFs too) go through the usual photo pipeline and
    are sent **as an album**: each photo is its own message with its own
    encrypted file and key, sent in the order picked, and all of them carry
    the same album id inside the encrypted message. The chat draws the
    photos of an album that stand together as **one grid**: two columns of
    square pictures (with an odd number, the first one is as wide as both).
  - *A tap* on a photo opens the full-screen viewer; **swipe left / right**
    (or the arrow buttons, or the arrow keys) goes through the album's
    photos that are on this device; "2 / 5" shows where you are.
  - *The caption* (and a reply quote) is on the **first** photo and shows
    under the grid. Editing the first photo edits it.
  - *Each photo stays a message:* long-press (touch) or right-click a photo
    for its own menu: react (the reaction shows in the photo's corner),
    reply, pin, forward, select, delete for me / for everyone. One line of
    time and ticks stands under the album: the ticks of the photo that is
    furthest behind, "Not sent · retry" if any of them failed.
  - *Mixed picks:* files that aren't photos go as they would one by one
    (audio as audio, anything else as a file to save), each its own
    message, right after the album. With no photo among them, the caption
    goes on the first file.
  - *View once:* with the view-once toggle on, **each photo is sent as its
    own view-once message** (no album, no grid): each is opened, and gone,
    by itself.
  - Works in 1:1 chats, groups and Notes; the chat's disappearing
    timer applies to every photo as usual. Forwarding several photos of one
    album together keeps them an album in the chat they go to. More than 10
    picked: the first 10 are taken and the app says so.
- <a id="voice-preview"></a>**Listen before sending a voice note:** while recording there are
  three buttons: **Delete** (bin), **Stop** (square) and **Send**. Send
  works as before (stop and send in one tap). **Stop** ends the recording
  and puts it in a small player where the message box was: Play / Pause,
  "0:04 / 0:23", then **Send** or **Delete**. The stopped recording is only
  in memory; Delete, sending it or starting a new recording lets go of it
  (the player is emptied and its object URL revoked).
  The view-once toggle works on it as on any voice note. If the device
  takes the microphone away while recording (iPhone: a phone call, Siri,
  the app put aside), what was recorded until then lands in the same player
  with a notice; nothing is sent by itself. Leaving the chat while the
  browser still asks for the microphone, or a second tap on the mic
  meanwhile, starts nothing: a microphone allowed after that is closed at
  once (`lib/recorder.ts`).
- <a id="voice-away"></a>**Recording goes on outside the chat:** leaving the chat (back to the
  list, another chat, Settings) does not stop a recording; the microphone
  stays on and it keeps recording. The recording lives outside the chat's
  view (`lib/voicerec.svelte.ts`), one at a time across all chats: in
  another chat the mic button is off ("A recording is running in another
  chat"). While it runs and its chat is not on screen, a red bar
  "● Recording · <chat> 0:12" sits at the top of the chat list (and, on
  phones, at the top of every other screen), so an open microphone is never
  hidden; a tap opens that chat, where the recording shows as if it was
  never left (Delete, Stop, Send to that chat). Away from its chat, the
  10-minute or size limit and a microphone taken away by the device stop
  it and keep it as that chat's voice draft (nothing is sent; in its chat
  the limit sends it, as before). Starting or answering a call stops it the
  same way (the call needs the microphone; a call that only rings leaves
  it alone). Deleting or blocking that chat, leaving or being removed from
  that group, the account being removed, logging out: the recording is
  thrown away, microphone off. An automatic update reload waits while it
  runs. P2P chat: its own recorder, unchanged (leaving ends the session).
- <a id="voice-draft"></a>**Voice draft:** a stopped recording waiting in
  the player when the chat is left is kept as that chat's voice draft
  (as is one stopped by itself away from its chat, see above). Opening the
  chat again puts it back in the player, to Send or Delete. One per chat,
  in memory only (`lib/voicedraft.ts`): closing the app, a reload or the
  app lock lets go of it, and an automatic update reload waits while one is
  kept. Under 1 second: nothing is kept (an accidental tap). The view-once
  toggle is not kept with it.
- <a id="voice-waveform"></a>**Voice note waveform:** a recorded voice note shows 48 bars instead
  of the plain seek bar, tall where it is loud and low in pauses; the part
  already played is green, and a tap or a drag on the bars jumps there (an
  invisible slider lies on top, so the keyboard and screen readers work as
  before). The sender's app works it out once after recording stops: it
  decodes the recording (`waveOf` in `lib/recorder.ts`, 16 kHz mono), cuts
  it into 48 parts and measures each part's loudness (RMS) against the
  loudest, on a gentle curve so quiet speech still shows. The 48 levels
  (0 to 31) travel in the message as `wave`, one character each (`0-9a-v`,
  48 bytes), sealed with the rest; the server learns nothing new and does
  no extra work. Only on recorded voice notes: not on audio files, view
  once notes (it would tell something before opening, like a preview
  picture), the P2P chat or the "listen before sending" player. Voice notes
  from before this have no waveform and keep the plain bar.
- <a id="share-contact"></a>**Share a contact:** attach button › **Contact** › pick one of your
  accepted contacts › **Send**. The chat gets a **contact card**: the name
  and one button.
  - *What is sent:* the contact's account key and **the name they gave
    themselves**, never the name you gave them on your device (a rename is
    your own note). Nothing else: no chat, no verified mark.
  - *What the other side sees:* **Add** (they aren't a contact yet),
    **Open chat** (they already are), **Blocked** (they blocked that
    person), or **You** (it is their own card). **Add** does what adding
    from a contact link does: the person becomes a contact on that device
    and, with the first message, a message request on the other side as
    usual. **Nobody is ever added by a card alone.** For someone who is
    already a contact the card shows the name that device knows them by,
    not the name in the card.
  - Works in groups (every member gets the card) and in Notes. A
    card can be replied to, pinned, forwarded (as the same card), deleted;
    it can't be edited or sent as view once.
- <a id="share-location"></a>**Share a location:** attach button › **Location**. The browser asks
  for permission (the first time), the app takes **one** reading of the
  device's position (as exact as the device gives, nothing cached, 20 s at
  most) and shows the coordinates and how exact they are. **Nothing is sent
  until you tap Send**; ✕ drops it.
  - *What is sent:* latitude and longitude rounded to 5 decimals (about a
    metre) and the accuracy in whole metres, inside an encrypted message
    like any other. **Never a live location:** it is where you were when
    you tapped, and it doesn't follow you.
  - *The bubble* shows "Location", the coordinates and the accuracy **as
    text. No map is drawn and nothing is loaded from anywhere.** Two
    actions: **Copy coordinates**, and **Open in …**, a plain link that
    hands the coordinates to a maps app or site **only when you tap it**:
    the phone's maps app on Android (a `geo:` link), Apple Maps on iPhone,
    iPad and Mac (`maps.apple.com`), OpenStreetMap everywhere else. The
    button says which. **Opening it shows the place to that maps service**
    (and, for a website, your IP address): that is outside cha7.
  - Works in groups and Notes; the disappearing timer applies. A
    location can be replied to, pinned and deleted, but **not forwarded**
    (where someone is doesn't get passed on with one tap), not edited and
    not sent as view once. The chat list, notifications and quotes say
    "Location", never the coordinates.
- <a id="pinned-message"></a>**Pinned message in a chat:** **Pin** in a message's menu puts that
  message in a bar at the top of the chat: "Pinned message" and one line of
  it. A tap on the bar jumps to the message (also when it is far back in
  the history); the **✕** unpins.
  - *One per chat:* pinning another message replaces the one before.
  - *For everyone in the chat:* the other side of a 1:1 chat, every member
    of a group (**any member may pin or unpin**), and my other devices all
    get the change inside encrypted messages. Two changes that cross: the
    newest wins (by its time stamp), on every device. The chat gets a line
    "X pinned a message" (unpinning writes none). Notes can have a
    pinned message too (it follows to my devices).
  - *What can be pinned:* text, photos, audio, files, contact cards,
    locations, also a disappearing message (the pin ends when the message
    does). **Not** a view-once message, a deleted one, an imported one, or
    a line about the chat.
  - *When the message goes, the pin goes:* deleted for everyone, deleted
    for me, expired, or the history cleared, each device that loses the
    message drops the pin by itself.
  - The one line in the bar hides spoilers like every one-line preview.
- <a id="chat-filters"></a>**Chat list tabs:** **All / Unread / Groups / Starred** above the chat
  list, under the search field, once there are **6 or more chats** (archived
  ones count) or a message is starred; else the tabs stay away. **Unread** holds chats with unread messages, an unread
  mention, or your own "Mark unread" (never a blocked contact) and shows
  how many there are; the chat you have open stays in it until you leave
  it. **Groups** holds group chats. **Starred** lists messages, not chats
  (see [Starred messages](#starred)). Requests stay on top in All and Unread
  (in Groups: only groups that ask you to join). **Archived** keeps
  working inside a tab: the entry holds the archived chats of that tab and
  is gone when there are none. The search field searches within the tab.
  The choice is this device's own (not synced) and is remembered.
- <a id="starred"></a>**Starred messages.** At the right end of the Delete
  row in a message's menu sits a small star: a tap stars the message (yellow)
  or takes the star back. A starred message shows a tiny star beside its time.
  The **Starred** tab above the chat list lists the starred messages of all
  chats, archived ones too, newest first (at most 500); a tap opens the chat
  at that message, and the search field looks only at starred messages there.
  - *On all my devices:* a star set or taken on one follows to the others, as
    an encrypted `star` message to my own inbox, sent only when I have more
    than one device. The other side, a group's members and the server don't
    learn of it. Per message the newest choice wins (`starAt`), also when both
    devices were offline. Stars that wait in the outbox go out as one message.
    A device that doesn't have the message passes the star over.
  - *Stars from before they were synced* are shared once by each device, so
    all end with the stars of all. A device still running an older app says
    "A message came from a newer cha7" until it is updated.
  - A backup with history and a newly linked device take the stars along; a
    chat export doesn't.
  - *Not to be starred:* view-once and deleted messages, lines about the chat,
    notes in the trash, reminders that arrived.
  - A star doesn't keep a message that disappears or is deleted for everyone.
    It does keep its file when [old files are cleaned up](#media).
- <a id="chat-menu"></a>**Menu on a chat in the list:** right-click, a long press
  on a touch screen, or the menu key / Shift+F10 opens [**Mute**](#mute), **Pin to top**,
  **Archive** and **Mark unread** (on an unread chat **Mark read**,
  which does what opening it does, read receipts too). The same entries and
  rules as on the chat info page (`web/src/lib/chatmenu.ts`), so Notes has
  only Pin. Chats in **Archived** have it too; requests, invitations, search
  hits and starred messages don't. Esc, a tap elsewhere or scrolling closes it.
- <a id="mute"></a>**Mute** ([menu in the chat list](#chat-menu) or chat info page) asks for how
  long: **1 hour**, **8 hours**, **until tomorrow, 9:00** (before 5 in the
  morning: until 9:00 the same day) or **always**. A muted chat makes no
  pop-ups and doesn't count on the app badge; messages in a group that mention me
  with @ still do. The end is shown on the chat info page and
  when pointing at the crossed bell. When it is over, new messages notify again at
  once, and the icon and the badge follow within about half a minute; what came
  in meanwhile makes no pop-ups afterwards. **Unmute** ends it earlier. It is kept on
  this device only. The end is stored on the chat's row (`mutedUntil`) and compared
  with the clock (`web/src/lib/mute.ts`); nothing is written when it passes. The
  server has no list of muted chats. With cha7 running but hidden, the app says with its
  [ack](#web-push) that a message needs no alert, so none comes. With cha7 closed, or put to sleep
  by the browser or phone, the general "New message" alert can still come. In the
  [terminal client](#tui): `/mute 8h`, `/mute tomorrow 9:00`, `/mute`, `/unmute`.
- <a id="pin-archive"></a>**Pinned and archived chats** ([menu in the chat list](#chat-menu) or chat info page): **Pin to top** keeps a chat
  above the rest of the list (at most 5; Notes is pinned the first
  time and counts). **Archive** moves a chat out of the list into
  **Archived**, one entry at the end of the list with the number of chats
  in it; a tap opens it and scrolls the opened chats into view, and the chat-list search looks in there too. An
  archived chat **stays archived when a new message comes**: the Archived
  entry then shows the unread count, and pop-ups and the app badge work as
  for any chat (to silence it, mute it; archive and mute are separate).
  Archiving unpins, pinning unarchives. Both follow to my other devices
  (mute stays per device).
- <a id="mark-unread"></a>**Mark unread** ([menu in the chat list](#chat-menu) or chat info page; in
  1:1 chats and groups, not in Notes): closes the chat and puts a
  yellow dot where the unread count would be, and one more on the app
  badge, until the chat is opened again. It follows to my other devices,
  and opening the chat on any of them takes it away everywhere. It is a
  note to myself: nothing is sent to the other side, and a read receipt
  that already went out stays out.
- <a id="reply-privately"></a>**Reply privately** (message menu, on another member's message in a
  group): opens the 1:1 chat with that member with the message quoted in
  the message box, ready to answer. Shown only for a member who is one of
  my accepted contacts (not for a blocked one, and not for someone who is
  only in the group with me). The quote is the usual one: the first
  characters of the text, or the kind of file; of a view-once or a
  disappearing message it carries nothing ("View once message",
  "Disappearing message"). Cancel it with the ✕ like any reply.
- <a id="keyboard-shortcuts"></a>**Keyboard shortcuts** (computers):

  | Keys | What |
  |---|---|
  | Esc | Closes what is on top: a message menu, the photo viewer, the calendar, "Shared in this chat", the chat info page, search, a selection, an attachment preview, an edit, a reply. With nothing open: back from the chat to the list. In Add and Settings: back to the list. |
  | Ctrl+F (Cmd+F) | Search in the open chat. Only with a chat open; elsewhere it is the browser's own find. |
  | Alt+↑ / Alt+↓ | The previous / next chat in the chat list's order (pinned first; not the archived ones). With no chat open: the last / first one. |
  | Ctrl+Enter (Cmd+Enter) | Sends the message, also where Enter alone makes a new line (touch keyboards). |
  | Enter / Shift+Enter | Send / new line (computers). |
  | ↑ in an empty message box | Edits my last message. |

  Typing is left alone: Alt+↑ / Alt+↓ do nothing while a field has text in
  it (on a Mac they move the cursor there), and Esc in a rename or search
  field only closes that. None of them does anything on the lock screen,
  or under a page or sheet that is open over the app (chat info, media, a
  photo, a call, the forward list).
- <a id="theme"></a>**Theme** (Settings › General › Theme): **cha7** (the default) or
  **Minimal**, kept on this device and applied before the first frame is
  drawn, on the lock screen too. Minimal is one flat dark page (#111111)
  with thin lines, square corners and no accent colour: what is chosen or
  done is bright, the rest gray; buttons are frames, labels are small
  capitals, messages have no bubbles (mine are at the right, theirs at the
  left). Accept stays green and Decline red, round pictures keep their full
  colours (names in a group chat are a little softer),
  and the logo is black and white: a light disc with its two
  stripes cut out, and the name beside it in capitals. The app's icon keeps
  its colours. The start page always has the
  cha7 look, and so do the Android app's own screens (its start and
  incoming call screens).
- <a id="text-size"></a>**Text size** (Settings › General › Text size): Small, Normal or
  Large, for the whole app, kept on this device. It is applied before the
  first frame is drawn, on the lock screen too. Each choice is written at
  the size it gives (message text 14.4, 16 or 18.4 px), so the buttons
  show what you pick.
- Photos, voice notes and audio files up to the instance's file limit: 25 MB
  is the built-in maximum, and the admin chooses (Settings › Admin › Settings › Chats;
  10 MB by default). The start page says "up to 25 MB" for that reason. A per-chat gallery of
  photos, audio, files and links. Received files download by themselves, only up to
  1 MB, or on a tap (Settings › General › Photos, audio and files).
- <a id="gif"></a>**Animated GIFs:** a GIF picked, pasted or dropped that really is
  animated (told by the file's first bytes and its frames, not by its name)
  is sent as the file it is, so it still moves; it shows and plays like a
  photo in the chat, the gallery, view once, group chats and the P2P chat,
  and *Blur photos* applies to it. Up to the same size limit as any photo
  or file (an animated GIF over it is refused with the reason, not sent as
  a still). A GIF with one picture goes the normal photo way (shrunk and
  re-encoded). See [Media](#media) for what is stripped from the file.
- <a id="video"></a>**Short videos:** a video picked with the attach button, pasted or
  dropped is **re-encoded on the device** before it is sent, so that it
  fits the file-size limit (10 MB by default; the admin can set 1 to 25) and carries
  nothing but picture and sound: where and when it was filmed, the camera
  and every other track of the file are gone. At most 720p and 30 frames a
  second; the longer the clip, the smaller the picture (720p up to about
  80 seconds at 10 MB, about 3 minutes at 25 MB; then 480p, then 360p). What can't fit even at 360p
  is refused with how much would: "That video is too long: about 4 minutes
  fit." A bar shows the progress, with **Cancel**. The preview before
  sending plays the clip as it will arrive. In the chat a video shows its
  first frame with a play button, its length and size; a tap opens the
  browser's own player right there (full screen from the player's button).
  Videos have their own tab in "Shared in this chat", count in Clean up,
  Auto clean-up and Storage, work in groups, as view once, forwarded,
  quoted and with a disappearing timer, and in the P2P chat. Each video is
  its own message (never part of an album). A browser that can't re-encode
  video (no WebCodecs, or no encoder for it), or a file it can't read,
  never sends it as a video: the app says why and offers **Send as a
  file** when the file fits as it is (then it travels unchanged, metadata
  included, and can only be saved on the other side). Not downloaded by
  itself with *Only up to 1 MB*: it waits for a tap, with its first frame
  showing. See [Media](#media) and [Known limits](#limits-video).
- <a id="photo-editor"></a>**Edit a photo before sending:** **Edit** on the photo that waits to
  be sent (the pen on each photo of an album) opens a full-screen editor:
  **Crop** (free, or square; drag over the part to keep, drag inside the
  frame to move it), **Rotate** (a quarter turn), and **Hide**: drag a
  rectangle over a face, a name or a number and it is covered by a **black
  box** (the default, and the safest: nothing of what was under it is
  sent) or **pixelated** in big blocks. **Undo** takes back the last
  step, **Reset** all of them, **Cancel** leaves the photo as it was,
  **Done** puts the edited photo in its place. Opening Edit again goes on
  where it stopped (the steps can still be undone). Finger or mouse; Esc
  and Ctrl+Z on a keyboard. View-once photos too. Not for animated GIFs
  (an edit would make them a still photo, so they have no Edit button),
  and not in the P2P chat. See [Media](#media).
- <a id="clean-up"></a>**Clean up** ("Shared in this chat" › **Clean up**): removes this chat's
  stored **Photos**, **Videos**, **Audio**, **Files** or **All** of them from this
  device, to free browser storage. It first shows how many files and how
  much space each choice covers, and asks once. The messages stay, with
  "Removed from this device" where the photo, player or Save link was (a
  photo keeps its small blurred preview; captions, names and sizes stay).
  Only this device: nothing is deleted for the other side, on my other
  devices or on the server, and nobody is told. With several devices, a
  removed file can be asked back ("Get it from my other devices"); only the
  device that asks gets it. Left alone: view-once messages, and files of mine
  that are still being sent (in a group: until every member has it, or while it
  can be tried again for one). Removed files are no longer counted or listed in
  "Shared in this chat": a line there says how many there are, with **Show**.
- <a id="auto-clean-up"></a>**Auto clean-up of old media** (Settings › General › Photos, audio
  and files › "Remove local copies of photos, audio and files older
  than": **Never**, **30 days**, **90 days**; Never at first): Clean up
  for all chats except **Notes** (nobody else has those files), by itself. Choosing 30 or 90 days asks once, removes what
  is older right away, and from then on looks at every start of the app
  and about once an hour while it is open. The effect is exactly Clean
  up's: the messages stay and say "Removed from this device", only this
  device is touched, nobody is told. Left alone: view-once messages, files
  of mine that are still being sent, and **starred messages, which keep
  their file** (starring is how to keep one photo or file on this device
  past the limit; unstar it and the next round takes it). "Older" goes by
  the message's time in the chat. Kept on this device.
- <a id="storage"></a>**Storage** (same card, under a line; **Show storage**): how much
  room cha7 takes on this device as the browser counts it (everything:
  messages, files, the app itself; with the browser's limit where it
  tells one), how much of that is photos, videos, audio and files (the sizes the
  messages name) in how many files, and the **10 chats that hold the
  most**, largest first. A tap on one opens that chat on "Shared in this
  chat" with **Clean up** showing. It is read when asked for (and again
  with **Refresh**), never by itself.
- <a id="file-sharing"></a>**File sharing:** any other file up to the file limit (10 MB by default, 25 MB at most; a PDF, a zip, a document, a
  photo the browser can't read such as HEIC or a video the browser can't
  re-encode, each only when you choose "Send as a file") through the attach button, drag
  and drop or paste.
  <a id="drop-on-chat"></a>*Dropped on a chat in the list* (a computer; photos and videos too): that
  chat opens with the files in the usual preview, up to 10, and nothing is
  sent before Send. Contacts, groups, Notes and archived chats take them;
  blocked chats, requests and groups you left don't. Dropped anywhere else in
  the app, nothing happens (the browser would open the file in place of cha7).
  With a P2P chat open over that chat, the preview is the normal chat's: the
  P2P chat steps aside and stays connected.
  Text already typed becomes the caption; Cancel puts it back into the
  message box (so it does for files picked any other way).
  <a id="unreadable-photo"></a>**A photo the browser can't read is never sent by itself:** a photo is
  normally re-encoded, which drops where and when it was taken and the
  camera. A picture this browser can't decode can't be re-encoded, and
  the file as it is may carry all of that. So nothing is sent: a line says
  "This browser can't read that picture, so it was not sent", with what
  the plain file would carry, and **Send as a file** (the x drops it).
  Picked together with other files, such a picture is left out ("One
  couldn't be used"); pick it alone to send it as a file. The P2P chat
  doesn't send such a picture either and points to the normal chat.
  Any such file goes end-to-end encrypted like a photo and shows as a
  file icon with two lines: its name, with **Save** beside it once it's
  loaded, then its size, with the time and ticks beside it (a caption takes
  the time instead). A
  file is never shown, played or opened in the app, whatever it is: it can
  only be saved. Caption, reply, forward, edit and delete work as for photos.
  See Media.
- Export a chat as .txt or .json. In the text, every line of a message
  after its first is indented by four spaces, and a quote or a name is one
  line: only a line the export itself wrote starts at the left edge with a
  time and a name, whatever a message says (`lined` in
  `web/src/lib/export.ts`). (With reactions: a `(reactions: …)` line in
  the text, a `reactions: { me, them }` field in the JSON; a video as
  `[video]`; a shared file as
  `[file: name]` in the text and with its name in the JSON; a contact card
  as `[contact: Name]` and `contact: { name, key }`; a location as
  `[location 60.16952, 24.93545]` and `location: { lat, lon,
  accuracyMeters }`; photos of one album share an `album` id in the JSON;
  "X pinned a message" is a line like the timer's); clear history.

### Privacy

- End-to-end encryption for text, photos, audio, files, receipts and sync.
- **Forward secrecy** (light version): every message is sealed with a
  one-time key to a key of the recipient that changes every day. Old keys are
  deleted, so a stolen account key or device can't open what was sent more
  than about 40 days earlier. See [Rotating keys](#rotating-keys).
- Safety numbers to check that nobody swapped a key. Once compared (in
  person or on a call), **Mark as verified** under the number puts a green
  tick next to the contact's name: in the chat header, on the chat info
  page and in the chat list. **Remove verified** takes it away. The mark is
  kept on my devices only (it follows to my other devices; the contact and
  the server never learn of it). A contact's key never changes in cha7, so
  the mark stays until I remove it, or remove the contact.
- <a id="safety-qr"></a>**Verify by QR code.** Under the digits the same
  number is shown as a QR code. Together in person: one opens the chat's
  info, the other taps **Scan their code** and points the camera at it.
  The same number: the contact is marked as verified (on all my devices,
  like the button) and the app says so. Another number: "Doesn't match.
  Don't trust this chat until you've checked why.", and nothing is
  marked. A QR code that isn't a cha7 safety code (an invite, a device
  link, anything else) is named as such and the scan goes on. Each side
  scans the other to get the tick on both phones. The camera is on only
  while that screen is open; no picture is kept or sent. A device without
  a camera shows the code and the digits, and no Scan button.
- **Blur photos** (Settings › General › Privacy, first option, off by
  default, kept on this device): photos in chats and in "Shared in this
  chat" stay blurred until tapped. Off, they show as they are. Audio has no
  save button.
- <a id="hide-previews"></a>**Hide message previews in the chat list** (Settings › General ›
  Privacy, off by default, kept on this device): the chat list shows
  names, times, the unread counts and "New message" / "New messages" for
  a chat with unread ones, and nothing of what was said: no text, no
  "Photo", no file names, no "You:". A message request shows "Message
  request". The chat-list search then matches names only. Lines that say
  nothing of a message stay (a call, a P2P chat, "Blocked").
- <a id="app-switcher"></a>**Hide cha7 in the app switcher** (Settings › General › Privacy,
  kept on this device): while cha7 is in the background, a plain cover
  (the logo on the background colour) lies over the whole app, so the
  picture the phone or computer keeps for its app switcher shows no
  chats. It goes the moment cha7 is in front again. **On by itself while
  the app lock is on**, and off without it, until I choose here; my
  choice then stands either way. (Someone who set a lock cares what a
  bystander sees; without a lock it is a matter of taste, so it is not
  forced on anyone.) Calls, P2P chats, uploads and downloads run on under
  the cover. See [Known limits](#limits-app-switcher).
- Push notifications carry no content: "New message" or, for a call,
  "Incoming call"; no name, no text.
- <a id="popups"></a>**Pop-ups while the app is open in the background**
  (Settings › General › Notifications, off by default): the app itself,
  still running (minimized, in a background tab, or a phone with cha7
  just switched away from), shows a notification with the **contact's or
  group's name** and "New message" ("New message request" for a stranger;
  "Incoming call" for a call). **Show message text in notifications** puts
  the first 140 characters of the text there instead (off by default:
  notifications show on the lock screen). This comes from the app on the
  device, which has the keys; nothing about it goes through a push
  service. Once the app is fully closed (or the phone has frozen it), only
  a push can wake the device, and that one says just "New message" with
  the title "cha7". Brave on Android has no push at all: there, only these
  pop-ups. The [Android app](#android-app) shows them itself, under the name
  "Show who wrote or calls, while cha7 still runs in the background".
- <a id="app-lock"></a>**App lock** (Settings › General › Privacy, off by default): cha7 asks
  for a PIN, or Face ID / a fingerprint, when it is opened, and what it
  keeps on the device is encrypted. How it is built:
  [App lock, how it works](#app-lock-protocol); what it does not do:
  [Known limits](#limits-app-lock).
  - **Turn it on** with a PIN of 6 digits or more (typed twice). Everything
    already stored is then encrypted, with a progress bar; a closed tab or a
    crash in the middle is finished after the next unlock. Make a backup
    first: a forgotten PIN can't be reset.
  - **Face ID / fingerprint** (a button under the PIN settings once the lock
    is on): saves a passkey named "cha7 app lock" on the device. On some
    devices a second tap ("Confirm") follows. It then unlocks with one tap,
    also without the internet. Where the browser's passkeys can't do it,
    the button is replaced by one line saying why. The PIN always keeps
    working.
  - **The PIN is checked with the server's help,** so unlocking with it
    needs the internet (the lock screen says so when there is none). After a
    wrong PIN the screen shows how many tries are left. After **10 wrong
    tries in a row** the server deletes its half of the key: the PIN then
    never works again, and without biometric unlock what is stored on that
    device can't be read by anyone. The lock screen warns before the last 3.
    Each right PIN also renews a token the server asks for next time, so an
    older copy of the device's data (a cloned disk, a restored phone) can't
    try PINs at all: its tries are refused unread, and counted. See
    [the unlock token](#lock-token).
  - **Lock after:** right away when cha7 goes to the background, or after 1
    minute (the start value), 5 minutes or 1 hour there. Closing or
    reloading cha7 always locks it. **Lock now** is in the same card, and on
    wide screens a lock button sits first in the top bar; it locks every open tab.
    A running call or P2P chat is never cut off, and picking a file (which
    sends the app to the background on phones) gets 5 minutes.
  - **While locked** there is only the lock screen: no connection to the
    server, nothing decrypted, nothing in memory. Push still says only "New
    message" or "Incoming call"; tapping it opens the lock screen.
  - **Change PIN**, **Remove PIN** (turns the lock off and decrypts
    everything again, with a progress bar) and **Add Panic PIN** are in the
    same card.
  - **Panic PIN** (optional, must differ from the PIN): typed on the lock
    screen like the PIN, it deletes everything cha7 keeps on that device,
    all keys included, at once and without a question, and the server
    forgets the device as [Forget device](#identity-membership-and-invites)
    does. What is left is the start page of a fresh install; nothing says
    that anything was deleted. Other devices of the account and backup
    files are not touched. It also works without the internet (then only
    the device is wiped).
  - **Forgot the PIN?** on the lock screen: "Delete data on this device"
    (type DELETE), then restore a backup file or link the device again from
    another one. There is no other way back in.
  - A backup file and a device link never carry the lock: a restored or
    newly linked device starts with the lock off.
- Strict Content Security Policy: no third-party scripts, fonts or images.

### Accounts and devices

- <a id="avatars"></a>**Profile photo** (Settings › General, at the top): pick a picture, crop
  it square in the photo editor (its avatar mode: a circle guide, Rotate,
  **Use photo**), and the app makes a 256 × 256 WebP (JPEG where the
  browser can't encode WebP) of at most 10 KB (`encodeAvatar` in
  `web/src/lib/media.ts`). **Remove** goes back to the coloured initial.
  - *Who gets it:* an `avatar` payload (`{at, img}`, `img` empty to remove),
    sealed like a message, one envelope to each **accepted** contact and
    one to my own other devices, only when it changes. A new contact gets it
    once: on accepting a request, on unblocking, when someone joins with my
    invite, and, for a contact I added by link, once anything of theirs
    arrives (so once they accepted me: `avWait`). My other devices are told
    that it still waits (`aw` in the contact's sync copy), so it goes from
    whichever of them hears from that contact.
    **A photo that got lost is asked for:** a contact writes or sends a
    receipt, and this device has no photo of theirs, not even a removed one.
    Then it sends them `{at: 1, img: '', ask: true}`: not at the first sign
    of life from them, 10 minutes after they became a contact at the
    earliest, and once a week at most. Their app
    sends the photo again, at most once an hour, and only to an accepted
    contact. Someone without a photo doesn't answer. An app from before
    January 2027 takes the question for a photo removed long ago and does
    nothing. (This covers a contact who deleted me and added me again, and
    photos that went out in December 2026 before I was accepted.)
    Never to a message request I haven't accepted, never to someone I
    blocked, never to a group as such. The server sees only one more
    envelope.
    **Taken only from a contact I accepted** (`Planner.avatar` in
    `batch.ts`): a photo from a request, a blocked person or a stranger is
    not stored at all. Whoever adds me gets my photo when I accept, and
    their app sends theirs when it hears from me. (Before 23.12.26 a
    request's photo was kept, unseen, until accepted; one kept that way
    stays.)
  - *What is kept:* checked on arrival (`shared/src/avatar.ts`): base64url,
    at most 10 KB, a still WebP or a JPEG told by its first bytes, no side
    over 512 px (so a tiny file can't unpack into a huge picture); anything
    else is dropped. Stored on the contact's row (`av`), the newest wins.
    Shown only for accepted contacts, not for blocked ones; deleting the
    chat deletes it. My own is on my Notes row, so backups and
    device links carry it and the app lock seals it with the rest.
  - *Where it shows:* the chat list, the chat header, the top of a 1:1 chat
    info page, group member lists, the @mention list, contact cards,
    Settings and the share picker (`Avatar.svelte`). Not in the Forward
    list, the call screen or beside group messages yet. *Blur photos*
    doesn't apply to it.
- One invite link creates the account *and* connects the new member with
  whoever invited them. Any member can invite (within limits).
- Several devices on one account (QR code plus a short code).
- Encrypted backup file protected by a passphrase only the user knows.
- <a id="passkey-backup"></a>**Passkey backup** (Settings › Backup, the card on top; opt-in):
  **Save to passkey** makes a passkey named "cha7 backup · <your name>" in
  the password manager (meant for **iCloud Keychain**, **Google Password
  Manager** and **1Password**; a security key or a phone reached by QR code
  can be used too) and saves the account to it. No passphrase, no file. On a new
  device: start page › Restore › **Restore with passkey**, pick it, and
  the account, contacts, blocks, group chats, open invites and (for the
  admin) member names are back. **Messages, photos and files are not
  included**, and contacts' profile photos come back when they next change
  them.
  - *What the card shows:* each saved passkey with where it was saved from
    ("Saved on iPhone", "Security key", "Phone, by QR code"), the address it
    works on and the date; **Check passkey** (one tap: the whole restore is
    tried with that passkey and nothing is written, so a passkey deleted in
    the password manager is found before it is needed; the line then says
    "Works" or why not); **Remove**; **Add another passkey** (up to 8 per
    account, for example one per password manager); when contacts and
    groups were last saved.
  - *The rotating keys are sealed to each passkey.* The backup holds the
    chain of rotating keys (the keys that open messages still on their
    way). It is stored once per saved passkey, each copy sealed to a key
    only that passkey gives. The account key alone does not open it. A
    passkey saved before 23.12.26 shows "Tap “Check passkey” once: it
    finishes an update that seals your keys to this passkey."; until that
    tap (or a restore with it) the backup keeps one copy that the account
    key opens, as before.
  - *Kept fresh by itself:* while cha7 is open, any unlocked device that
    knows of the backup uploads contacts, groups and keys again, at most
    once a day and only when something changed. A device learns of a
    passkey saved on another device when Settings › Backup is opened on it.
  - *A passkey belongs to one address.* The card says "Works on <address>
    only": a passkey saved on `cha7.pages.dev` is not offered on another
    address of the same server. Save one on each address you use (they all
    open the same account).
  - *Refused:* a passkey that can't leave the device it was made on
    (Windows Hello, a phone's passkey with sync off): "stays on this device
    only, so it is no backup". On Windows it is said before the tap: the
    card has an "On Windows" note (Windows Hello is not accepted; when
    Windows asks, pick "iPhone, iPad or Android device" and scan the QR
    code), and the browser is asked to offer the phone and security keys
    first (WebAuthn `hints`). If Windows Hello is picked anyway, the error
    says "Windows Hello is not accepted", what to pick next time, and
    where to delete the unused passkey (Windows keeps it: Settings ›
    Accounts › Passkeys). Picked at Restore, such a passkey gets the same
    plain line (read from its "backup eligible" flag), not "No cha7
    backup for this passkey". And a password manager whose passkeys give
    no key (no PRF extension): "can't keep a key for cha7". In both cases
    nothing is saved. A save only counts after the app fetched the backup
    again and opened it.
  - *Who can restore:* whoever gets into that password manager account
    (and past its screen lock or master password). That is why it is
    opt-in and never offered right after joining.
  See [how it works](#passkey-backup-protocol) and its
  [limits](#limits-passkey-backup).
- **A bot account for scripts and AI agents:** the command-line program
  `cha7` joins with an invite like a person and messages whoever invited
  it (`cha7 send --to me "Backup OK"`, files, groups); `cha7 listen` takes
  that person's replies as orders. See [Command line](#cli).
- <a id="auto-backup"></a>**Automatic backup to a folder** (Settings › Backup, under "Save a
  backup"; only in browsers that can write to a folder the person picked:
  Chrome and Edge on computers, and Chrome on Android where it has the
  folder picker; elsewhere one line says so): set a passphrase, choose
  **Weekly** (the default) or **Daily**, with or without chat history,
  then pick a folder once, for example one that Dropbox or OneDrive
  syncs. cha7 writes the first backup at once and from then on whenever
  the app is open and one is due (it looks 20 seconds after the start,
  every half hour, and when the app comes back to the front). The files
  are named `cha7-auto-backup-YYYY-MM-DD.json` (one per day; a second run
  that day replaces it), are the same format as a backup saved by hand,
  and open in **Restore** with the passphrase. The newest **4** are kept;
  older automatic backup files are deleted, and nothing else in the
  folder is ever touched (a backup saved there by hand has another name
  and stays). The card shows the folder, when the last automatic backup
  was written, and what went wrong if one failed (folder gone, no space,
  no permission; it tries again after an hour). When the browser wants a
  fresh OK before writing to the folder, a button says **Allow backups to
  <folder>**, in the card and as a note above the chat list when a backup
  is due. **Back up now** writes one right away; **Stop automatic
  backups** makes cha7 forget the folder and the key (the files stay). An
  automatic backup counts for the reminder below like one saved by hand.
  See [how it works](#auto-backup-protocol) and its
  [limits](#limits-auto-backup).
- **Backup reminder:** a short yellow note above the chat list when the
  account has **only this one device** and no backup was saved in the last
  30 days ("Last backup 41 days ago…") or ever ("No backup yet…"). Two
  buttons: **Save to passkey** (where the browser has passkeys; the tap
  makes the passkey at once and Settings › Backup shows the rest) and
  **Backup file** (opens Settings › Backup); **✕** hides the note for 30
  days. An account with a second device gets no reminder: that device is a
  way back too. Nor does one with a [passkey backup](#passkey-backup)
  whose last refresh worked: the note comes back only if the refresh is
  refused or fails for a week. When the last backup was saved is kept on
  the device (with the account); the dismissal too (`backupNoteHidden`).

### Admin

- <a id="pending-invites"></a>**Pending invites** (Settings › Admin, under Members): every invite link
  not used yet and not expired, newest first, with who made it, when, and
  when it expires; **Delete** (with a confirm) makes its link stop working at
  once (registry actions `invites` and `uninvite`, signed, admin only).
- Member list with who invited whom; remove members. Members can delete
  their own account.
- **Rename members** (admin): the server knows only keys, so a member who
  isn't your contact shows as a short key. Rename gives them a name for you;
  it stays on your device and in your encrypted backups (not device links),
  never on the server. Your name wins over the contact name; an empty name
  goes back to it. The short key stays under a renamed member.
- <a id="admin-page"></a>**The admin page** (Settings › Admin) has four
  tabs: **Overview** (Usage today, and what still needs setting up, such
  as the call relay), **People** (members, pending invites), **Settings**
  (below) and **Federation** (trusted servers). It opens on Overview.
- Server settings (Settings › Admin › Settings), changed without a deploy.
  The ones most admins change come first; the rest is folded under
  **Advanced: free-plan safety and limits** (it says how many of them differ
  from the default). A setting that differs from its default says
  "Changed · default N" under it, with **Reset** (it takes effect on Save);
  the allowed range is the field's tooltip, and the browser stops a value
  outside it. **Reset to defaults** (next to Save) saves every setting back
  to its default at once, so it asks first: "Put every setting back to its
  default?" with **Yes, reset** and **Keep**.
  - *Members and invites:* pause new members, members can invite, invite
    validity in days;
  - *Chats:* file sharing limit (photo, video, audio, files: the largest one
    file can be, 1 to 25 MB, 10 by default), max group size (members of one
    group chat, owner included: 3 by default, 3 to 10; the apps check it
    when a group is created or members are added, the server can't see
    groups; groups that are already bigger keep working), days undelivered
    messages and files are kept (up to 30);
  - *Advanced, free-plan safety:* daily read limit per inbox, the share of
    it one sender may use (10% by default, 1 to 100; see
    [the Free plan](#staying-within-the-cloudflare-free-plan)), daily read
    limit for the registry, connects per minute per inbox, messages per
    minute per sender;
  - *Advanced, strangers (message requests):* messages before acceptance,
    file space (0 to 25 MB, 2 by default);
  - *Advanced, invites per member:* open invites, new invites per day;
  - *Advanced, devices:* days after which an unseen device is forgotten.

  Stored by the registry and clamped to safe ranges. Saving sends them to
  every member's inbox (one request each, see [Telling every inbox](#telling-every-inbox) below);
  inboxes also get them with their membership checks (one per sender and week). Apps learn the file limit and the max group size from the inbox's
  hello.
- <a id="usage-today"></a>**Usage today** (Settings › Admin): how much of the Cloudflare Free plan
  is used since 00:00 UTC, each against its limit with a bar: requests
  (Workers and Pages Functions), Durable Object requests, database rows
  read, rows written, stored data, and Durable Object duration (GB-s, limit
  13,000 a day; empty if Cloudflare's analytics don't give it). 80% and more shows in yellow, 100% in
  red; **Refresh** asks again. On top it says how much of the UTC day the
  numbers cover ("Today so far: 2 h 45 min"), and each line has
  yesterday's whole day for comparison. The numbers come from Cloudflare's own
  analytics (its GraphQL API), so they cover the **whole account**, other
  projects included (the card says so; the Worker `cha7-inbox` alone is
  shown under the first line). Under them, what this server knows by itself
  without any setup: members, and the registry's rows read today against
  its cap.
  - *Per project:* under the requests line, the three Pages projects with
    the most Functions requests today (query `pagesScripts`, grouped by
    `scriptName`), and cha7's own count. cha7's own project is known by
    itself when it is the only one with Functions; with several, set the
    Worker variable `CF_PAGES_SCRIPT` to its script name
    (`pages-worker--<id>-production`, as the list shows it). A project of
    only static files makes no Functions requests at all.
  - <a id="usage-mode"></a>*Two ways of hosting, one rule*
    (`shared/src/usage.ts` `usageMode`, two plain Worker variables):
    - `CF_PAGES_SCRIPT` set: **Pages mode**, as above. The live instance
      today. It wins if both are set.
    - else `WORKER_NAME` set: **Worker mode**. cha7 runs as one Worker (the
      root `wrangler.jsonc`), and the variable holds that Worker's own name
      (a Worker can't read it by itself; `scripts/deploy-worker.mjs` passes
      `--var WORKER_NAME:<name>` on every deploy, `npm run dev:one` passes
      `cha7` locally).
    - neither: Pages mode with no name (cha7's own count is known only when
      it is the one project with Functions).
    - A value that is no script name (letters, digits, `-`, `_`, up to 100)
      counts as not set.
  - *Worker mode shows:*
    - the first line reads "Worker requests" (still the whole account's
      total, Pages Functions of other projects included);
    - under it "cha7's own Worker requests (`<name>`)": the requests of the
      Worker with that name, from the same `workers` query (grouped by
      `scriptName`). No Pages query is needed for it, and no query was added;
    - "Pages Functions of other projects", only when there are any;
    - "Busiest Workers today": the three Workers with the most requests,
      cha7's marked. Pages projects are not on this list;
    - a name that is not among Cloudflare's numbers gives no count, not 0
      (it may be misspelt): the card says "No number today for the Worker
      `<name>`" and points at `WORKER_NAME`. No Worker ran at all today: 0;
    - the "retrying in a loop" warning works on the Worker's own count the
      same way.
  - *Without the token* (`CF_ANALYTICS_TOKEN`, `CF_ACCOUNT_ID`): "Not set
    up", in both modes; what the server knows by itself is still shown.
  - *After the live site has moved onto `cha7-inbox` as one Worker:* remove
    `CF_PAGES_SCRIPT` and set `WORKER_NAME` to `cha7-inbox` in
    `worker/wrangler.jsonc`. The card then counts that Worker and looks for
    no Pages script.
  - *Who wrote the rows:* under rows written, the split registry · inboxes ·
    other, the three inboxes that wrote most (by the admin's names for the
    members), and a bar per hour since 00:00 UTC (shown in local time, with
    the busiest hour). Query `rowsBy`: `durableObjectsPeriodicGroups`,
    `sum { rowsWritten }` by `objectId` and `datetimeHour`. The registry
    knows its own object id and works out each member's inbox id from the
    account key (`idFromName`, nothing asked); "other" is any Durable Object
    that is neither, such as the inbox of a removed member. Should Cloudflare
    not answer this query, only the split is missing. With it the card asks
    Cloudflare 9 times, plus at most 40 inboxes: within the 50 subrequests a
    Free plan request may make.
  - *TURN data this month:* the relay's data sent out since the 1st of the
    month (UTC), against the **1,000 GB** Cloudflare gives free each month
    (shared by TURN and SFU; then $0.05 per GB). Query
    `callsTurnUsageAdaptiveGroups`, `sum { egressBytes }`, `date_geq` /
    `date_leq`; Cloudflare samples it, so the card calls it approximate.
    The registry keeps the number (`turnmonth`) and asks again at most once
    an hour, in the background, when a member fetches TURN credentials (or
    when the card is opened). At 100% the `/api/turn` answer carries
    `relayFull: true` and the apps send no video over the relay (see
    [Video](#video-calls)). Without the analytics secrets it is never
    full. The flag can lag up to an hour on the server, plus up to 2 hours
    of the app's cached TURN credentials.
  - *Loop warning:* when cha7's own Functions requests are more than three
    times its Durable Object requests plus 2,000, the card says "Something
    is retrying in a loop": that many requests were turned away before
    reaching an inbox (`usageTurnedAway`).
  - <a id="usage-store"></a>*What cha7 stores* (works without the analytics secrets): why "Stored
    data" is what it is. The registry asks every inbox (`InboxDO.storeReport`,
    at most 40, all at once; only when the card's numbers are fetched anew,
    so at most every 30 s with Refresh) and adds the answers up:
    - **its databases:** the inboxes' and the registry's database sizes
      (`ctx.storage.sql.databaseSize`), as Cloudflare counts them;
    - **waiting for a device:** envelopes and files (photos, videos, audio,
      files) kept because some device of their owner doesn't have them yet,
      with their size and how old the oldest is. Envelopes are not only
      messages: receipts, reactions, edits and the copies for the sender's
      other devices travel the same way, so a few people chatting make
      hundreds a day. An inbox deletes a message
      or file once **every** linked device has it; a device that isn't
      opened keeps everything for it here, until it comes back, until it is
      forgotten (Server settings, "Forget a device not seen for", 30 days
      by default), or until
      the retention runs out (30 days);
    - **idle devices:** how many devices haven't connected for 7 days or
      more (and aren't online now): usually the reason things wait.
    - <a id="usage-waiting"></a>**whose it is:** one line per member, most bytes waiting first, five at
      most ("And 2 more members with less"), e.g. "Jose: 1 device away
      9 days, 900 envelopes (1.2 MB), 12 files (38 MB)". Listed: members
      whose inbox holds something, or who have a device away 7+ days.
      The admin can ask them to open the app on that device, or to forget
      it in Settings › Devices (where each device shows when it was last
      seen). It matters beyond storage: a device that never comes back makes
      every message to that member a stored row instead of a free live
      delivery, and a new device of theirs (a link or a passkey restore)
      then receives and acknowledges that whole backlog at once (most
      likely why one such login wrote 2,650 rows in 5 minutes on
      9 December 2026).
      Names come from the admin's own member names; the inbox reports
      counts, sizes and the days since its longest-away device connected,
      read from the same rows as before (`storeMembers`).
    Only sizes, counts and one time leave an inbox: no sender, no device id,
    nothing of a message. Cost: one DO request per member and one row read per
    stored message and file chunk. With more than 38 members it says it
    counted the first 38; an inbox that didn't answer is left out and
    counted ("2 didn't answer"). Code: `sumStore` in `shared/src/usage.ts`
    (tested in `scripts/usage-test.ts`), `RegistryDO.askInboxes`. The demo
    shows made-up numbers (9 photos for a laptop not opened for 9 days).
  - *Setup (optional):* in the Cloudflare dashboard make an API token with
    **Account › Account Analytics › Read**, then in `worker/`:
    `npx wrangler secret put CF_ANALYTICS_TOKEN` and
    `npx wrangler secret put CF_ACCOUNT_ID` (the 32-character account id
    from the dashboard). Without them the card says "Not set up" and how.
  - *How:* registry action `usage`, signed by the admin key, answered by
    the registry with one query per number to
    `api.cloudflare.com/client/v4/graphql` (subrequests, not billed
    requests), kept 5 minutes (30 s after **Refresh**, never across
    00:00 UTC). The token never leaves the server. Two traps of that API
    (measured on another project, 24 December 2026): it repeats an old
    answer to a query that is word for word the same, without saying so, so
    every query gets another `limit` every 96 seconds (`queryStep`; 10,000
    is the most Cloudflare takes, the queries with many groups ask for
    9,000 and up, and an answer that fills its limit counts as none,
    `usageCut`, because the rest is cut without an error); and it
    samples, so a few big events can be missing from a long period, so this
    month's relay data is asked as "the days before" plus "today". Datasets:
    `workersInvocationsAdaptive` and `pagesFunctionsInvocationsAdaptiveGroups`
    (requests), `durableObjectsInvocationsAdaptiveGroups` (DO requests),
    `durableObjectsPeriodicGroups` (`rowsRead`, `rowsWritten`),
    `durableObjectsStorageGroups` (`storedBytes`). The row fields aren't in
    Cloudflare's documentation (it says to use introspection), but they
    answer on a live account (checked 1 December 2026); if Cloudflare ever
    changes them, that line shows no number and `wrangler tail` logs why.
    Below 10% the card shows one decimal (0.3%), so a little use doesn't read 0%. DO requests in analytics count every
    incoming WebSocket message, while the Free plan counts 20 as one, so
    that line can read higher than what counts. Code: `shared/src/usage.ts`
    (the queries and parsing, tested in `scripts/usage-test.ts`),
    `RegistryDO.usage`, `web/src/components/Usage.svelte`.

## How it works

![Under the hood: the app on each device, one Worker that serves the app and its server, one InboxDO per account, one RegistryDO, the TURN relay and push services](docs/diagrams/under-the-hood.svg)

The diagram's source is `docs/diagrams/under-the-hood.svg` (plain SVG, edit
by hand). Green: sealed envelopes between the devices and their inboxes,
through the Worker. Blue: calls and P2P chats, device to device
over WebRTC, through Cloudflare's TURN relay when no direct path works.
Yellow: Web Push, an empty wake-up only. Grey: membership and admin (the
registry; the admin's Usage card reads Cloudflare's GraphQL analytics).

- **The client is the source of truth.** Contacts, history and media live in
  the browser's IndexedDB. Nothing readable is ever stored on the server.
- **InboxDO** (SQLite-backed Durable Object, one per member, keyed by the
  member's public key): holds the owner's WebSockets (hibernation), accepts
  envelopes for the owner, delivers them, deletes them on ack, stores
  encrypted media chunks, sends Web Push.
- **RegistryDO** (single): admin, invites, members, removals, device-link
  drops.
- <a id="hosting"></a>**Where it runs** (the live instance):
  - **One Worker, `cha7-inbox`** (`worker/wrangler.jsonc`): it holds the two
    Durable Object classes, serves the app's files as static assets at
    `https://cha7.boxtaiwan.com` (a custom domain of the Worker), and runs
    its code only on `/api/*` and `/inbox/*`. Files cost no request.
  - **`https://cha7.pages.dev` is the landing page** (since 15.12.26), the
    Pages project `cha7` with static files only (`web/pages-site`): what cha7
    is, the features, the demo, the white paper, a link to GitHub. No app,
    no Functions, and it does not say where the app is. Deploy it with
    `npm run build`, `npm run build:pages-site`, `npm run deploy:pages-site`.
  - Only `https://cha7.boxtaiwan.com` is in `ALLOWED_ORIGINS`. Members who
    used pages.dev moved with a backup file (with chat history). How the
    move was done: [docs/plans/live-move.md](docs/plans/live-move.md).
  - A button instance is the same thing under another name: one Worker
    (the root `wrangler.jsonc`), on `workers.dev` or its own domain.
- <a id="front-door"></a>**The front door** (`shared/src/frontdoor.ts`): the one
  "check, then pass to the Durable Object" step.
  - It checks the path (a random URL never creates a Durable Object), runs
    the cheap checks of `shared/src/prefilter.ts`, and passes the request
    on unchanged (a WebSocket upgrade too).
  - The path is cut into pieces: the part after `/api/` or `/inbox/`, split
    at `/`, each piece decoded. An empty piece
    (`/api/join/`) fits no route: 404.
  - The Worker's fetch handler (`worker/src/index.ts`) calls it, for the live
    instance and every button instance alike.
  - Anything that is not a known `/api` or `/inbox` path: 404.
- <a id="not-found"></a>**Unknown paths get a 404 page** (`web/public/404.html`:
  no script, the white paper's stylesheet, fits the CSP).
  - Before, Pages answered any unknown path with the app (`index.html`).
    Nothing used that: the app lives at `/`, every invite, contact, device
    and admin link is `/#...`, the installed app starts at `/`, a share
    ends at `/?share=1`, a notification opens `/`, and `/demo` and
    `/whitepaper` are files.
  - As one Worker the page is required, not a nicety: without it every
    unknown path (`/wp-login.php`, `/.env`) would run the Worker's code and
    count toward the 100,000 requests a day. With it, such a path is
    answered from the static files (measured locally: 0 Worker runs).

## Identity, membership and invites

- **Identity:** a 32-byte seed in IndexedDB. Ed25519 signs; an X25519 key
  derived from the same seed is one of the two inputs of every message key.
  The public key (base64url) is the inbox id. Next to it the device keeps
  the account's chain of rotating keys (see "Rotating keys"), which is not
  derived from the seed.
- <a id="admin-bootstrap"></a>**Admin bootstrap:** one-shot Worker secret
  `ADMIN_BOOTSTRAP`: 22 to 128 printable characters, letters, digits and
  symbols, no spaces (`BOOTSTRAP_RE`, ASCII `!` to `~`), so what a password
  generator makes works. Opening `/#admin` shows "Set up the admin account"
  with a field for the secret: it goes in the request body, never in an
  address or the browser's history. `/#admin=<secret>` still works and fills
  it in (the app decodes what the browser escaped in the address, like `>`
  to `%3E`); a secret with `#` or `%` can't travel in a link, so paste it.
  A link whose secret breaks the rule opens the same form and says why, and
  where to change the secret on Cloudflare (it is most likely the one set
  there). The app
  refuses a secret that breaks the rule before sending anything. Before an
  admin exists, `/api/bootstrap` answers 409 with a plain sentence when the
  server's own `ADMIN_BOOTSTRAP` is missing or breaks the rule (such a
  secret opens nothing, so saying so gives nothing away); a well-formed
  secret that doesn't match gets the usual 403, which the app shows as
  "That isn't this server's admin secret, or the admin account exists
  already." The deploy script stops on a build variable that breaks the
  rule; the Deploy button's form saves the secret on the Worker before the
  build, where the script can't read it, so there the server's answer is
  the check.
- <a id="join-once"></a>**One invite, one member; one secret, one admin.**
  The registry handles joins one at a time per joining key and per invite
  (or the bootstrap secret): a second request that arrives while the
  first waits for the new member's inbox is answered after it
  (`oneAtATime`, `joinNow` in `worker/src/registry.ts`). Two keys with
  the same invite at the same moment: one joins, the other gets 403. One
  key twice: both get 200 and there is one member. An invite (or the
  bootstrap) is given back after a failure only if its key did not
  become a member in the meantime, and the bootstrap's "used by" is read
  and written without a wait in between.
- <a id="server-key"></a>**The server's key** (`shared/src/cert.ts`): every
  server has an Ed25519 signing key.
  - It is derived from the secret `CERT_KEY`: HKDF-SHA256 with the label
    `cha7-server-key-v1` gives the seed. Nothing new to set up, nothing
    stored: the Worker and both Durable Object classes derive it when first
    needed and keep it in memory.
  - A server is named by this key. Never replace `CERT_KEY`: every
    member's certificate would stop working, and another server would see
    a different server.
  - Its public half is published at [`/api/instance`](#api-instance).
  - <a id="signed-for-server"></a>**What an account signs for its server
    names that server.** The join (`cha7-join-v2`), every signed registry
    action (`cha7-admin-v2`: invites, members, remove, delete, config,
    usage, federation, TURN, the passkey calls), the passkey data upload
    (`cha7-pkdata-v2`) and the request for a certificate
    (`cha7-cert-get-v2`) have the server's public key as the first signed
    field. The server checks them against its own key. An account that
    is a member of two servers (the same account key at both) signs each
    request for one of them; the other answers 401.
    - *How the app knows the key* (`web/src/lib/serverkey.ts`): it asks
      `GET /api/instance?n=<random>` once and takes the key only if the
      answer is signed by that key over **this page's address** and the
      random value. A server can't name another server's key: it could
      not sign for it. The key is then kept on the device (kv
      `serverKeyOk`): one Worker request per device, not per action. The
      key the inbox's hello names (`sk`) is not proved and never signed
      for as it is; if it differs from the one kept (the server's secret
      was replaced), the key is asked for again, with proof.
    - The command line does the same (`serverKeyOf` in
      `cli/src/client.ts`) and keeps the key in its state file (`sk`). A
      state file from before has none: it is asked for when first needed.
    - Not bound this way: what is signed for an **inbox** (the connect,
      sends, files, key lookups, the app lock). Those name the inbox, and
      an inbox exists on one server.
- <a id="membership-cert"></a>**Membership certificate** (federation step 0,
  built 15.12.26): the server's signature that an account key is a member
  **until a date**.
  - Format: `<exp>.<sig>`. `exp`: the end, ms since 1970, 13 digits. `sig`:
    Ed25519 by the server's key over (`cha7-cert-v2`, account key, `exp`),
    base64url. Sent in the header `Cha7-Member` with every send, key lookup
    and file request to another inbox.
  - **It lasts 7 days.** Anyone with the server's public key can check it,
    with no secret and without asking this server: another cha7 server can
    (that is what federation needs).
  - Before 15.12.26 it was `HMAC-SHA256(CERT_KEY, cha7-cert-v1|pub)`: 43
    characters, never ending, checkable only with the secret. That format
    is not taken any more.
  - **Who hands one out:**
    - the registry, on joining (`/api/join`, `/api/bootstrap`);
    - a member's own inbox, in the `hello` of **every connect**. The inbox
      existing is the proof of membership: removing a member wipes their
      inbox first. So this needs no registry call, reads nothing and writes
      nothing;
    - the same inbox over HTTP, `GET /inbox/<key>/cert`, signed with the
      account key (`cha7-cert-get-v2`, the server's key, key, time): for the command line
      between connects, and for an app whose socket stays open for days.
      One Worker request and one Durable Object request, nothing written;
      at most 6 a minute.
  - **What the app does with it** (`web/src/lib/cert.ts`):
    - it uses the newest one it has;
    - it writes one to the device's storage only when it lasts 2 days
      longer than the stored one: 720 connects in a month are 15 writes,
      and those are on the device, never rows on the server;
    - with less than 2 days left and no hello in sight it asks its inbox
      over HTTP, on the side;
    - one that ended (or the old format) is **never sent**: the request
      waits for a new one. A refusal would cost 15 minutes of quiet.
  - **What the server answers** (the front door looks at shape and date,
    the inbox at the signature):
    - ended: 401 with the server's time and no wait. The app fetches a new
      one and asks again, once;
    - missing, junk, the old 43-character format, another account's,
      another server's, or one that claims to last longer than 7 days: 403
      and 15 minutes of quiet. (Until 16.12.26 the old format got 503 and
      "try later", for apps that were not updated yet on deploy day; that
      courtesy is gone.)
  - **Removal is still immediate.** The inboxes ask the registry whether a
    sender is still a member (the answer is kept a week, in the inbox's
    storage), and removing a member (or a self-delete) tells every inbox at
    once. The end date is the second lock: a removed member gets no new
    certificate (their inbox is gone, connect and `GET .../cert` answer
    404 or 401), so the last one runs out within 7 days whatever else
    fails, also at a server that can't ask this registry.
  - Tests: `scripts/cert-test.ts` (`npm run test:cert`),
    `scripts/certclient-test.ts` (`npm run test:certclient`), the
    certificate checks in `scripts/smoke.ts` (expired, forged, renewed,
    removed) and in `cli/test/flow-test.ts`.
- <a id="api-instance"></a>**`GET /api/instance?n=<value>`**: who this server
  is, for another server's admin (`worker/src/instance.ts`).
  - Answer: `{ "v": 5, "key": "<public key>", "n": "<value>", "sig": "<signature>" }`.
    - `v`: the protocol version (`PROTOCOL_VERSION`);
    - `key`: the server's public key, 32 bytes base64url;
    - `n`: the caller's random value, up to 32 of `A-Z a-z 0-9 - _`;
    - `sig`: the server key's signature over (`cha7-instance-v1`, the
      address it was asked at, `key`, `v`, `n`). It proves that whoever
      answers at this address holds the key, now. A fresh `n` each time
      keeps an old answer from being replayed.
  - **Answered by the Worker itself**: no Durable Object wakes, no row is
    read or written. Cost: one Worker request, the same as any junk
    `/api/...` path. `Cache-Control: no-store`.
  - Nobody calls it on a timer. An admin's server calls it when a server
    is added and on "Check now" ([Federation](#federation)).
  - Never in it: a name, the admin, members, counts, activity, or which
    servers this one trusts.
  - Not in it yet: the `listed` flag of
    [the directory plan](docs/plans/federation-directory.md). It belongs to
    the opt-in public list, needs an admin setting (a Durable Object read),
    and nothing reads it before that list exists.
  - A fingerprint people can compare (`serverFingerprint`): the first 20
    hex characters of SHA-256 of the key, in groups of four.
- <a id="telling-every-inbox"></a>**Telling every inbox** (removals, new settings): the registry first writes
  one row per inbox to a `fanout` table, then makes the calls, 40 per request
  or alarm (Workers Free allows 50 subrequests), and crosses each off when it
  succeeds. Calls with the fewest tries go first, so inboxes that keep
  failing can't hold up the rest. A failed call is retried every minute, up
  to 10 times; after that the inbox's own membership check catches up. An
  inbox trusts a "is a member" answer for **7 days** (one registry request
  and one row per sender and week, not per day; "not a member" is trusted
  for 1 day). So if a removal never reaches one inbox (all 10 tries fail),
  the removed member can still write to that one inbox, and read files
  shared with them there, for up to 7 days instead of 1. Everywhere else,
  and for joining, invites and the member list, the removal holds at once. A
  call queued again while it still waits starts over with all 10 tries.
  Removing an already removed member, or repeating a self-delete, sends the
  removal again, but at most once an hour per removed key and only during
  the day after the removal (`deleted.told` holds the last time). A removed
  member's key still signs a valid "delete", so without that limit they could
  loop it and use up the day's rows and requests for everyone. A repeat that
  isn't due writes nothing; one that is due first uses up the request's
  nonce (no replay).
- <a id="invites"></a>**Invites (any member):** the inviting app makes a random token and sends
  the server only `SHA-256(redeem)`, where
  `redeem = SHA-256("cha7-invite-redeem-v1:" + token)`. The link is
  `#invite=<token>&c=<pub>.<name>` (the inviter's contact included). Joining
  sends `redeem` (never the token), signed by the new key. Single use, 7 days.
  Members: 3 open invites, 5 a day; the admin has no personal limit.
- **One-link onboarding:** after joining, the new app adds the inviter and
  sends an encrypted `hello` with
  `proof = SHA-256("cha7-invite-proof-v1:" + token)`. The inviter's app kept
  that proof when it made the invite and, on a match, adds the newcomer as a
  contact. The server only ever sees `redeem`, so it can't compute the proof;
  a `hello` without a matching proof is dropped.
- **Who invited whom:** stored by the registry (`invites.created_by`,
  `members.invited_by`) and shown to the admin. Removing a member revokes
  their open invites.
- **Removal / self-delete:** wipes the server inbox, closes its sockets
  (code 4001) and tombstones the key (no rejoin). The admin can't be deleted.
  A removed member's sends and uploads get the same answer as any other
  (202, nothing stored), so a removed key can't tell from the replies who is
  still a member.
  Each such send still costs a request (Pages Function + Durable Object), so
  the app stops itself: once it gets 4001 it remembers that (even across
  reloads), shows a red "Account removed, sorry." in place of the message box, and never connects or sends again.
- <a id="device-names"></a>**Device names:** each device names itself from its browser and system
  ("Chrome on Windows", "Safari on iPhone", "Edge on Android", "Firefox on
  Linux"; the CLI is "cha7 CLI on Windows"; `navigator.userAgentData` where
  there is one, else the user agent, `shared/src/devicename.ts`). In
  Settings › Devices I can rename any of my devices, this one too ("Work
  laptop"); a name I typed beats the automatic one, and clearing it brings
  the automatic one back. Settings › Devices, the [idle-device
  question](#idle-device) and "Forget …?" all show the name, else "Device
  ab12" (the start of the device id), as for a device that never ran this
  version.
  - *Never on the server in clear:* a name travels to my other devices as
    an encrypted `sync` item (`op: 'devname'`, `dev`, `name`, `auto`,
    `at`), like a contact's "name on this device". The typed name and the
    automatic one are each last-writer-wins by `at` (clamped to the
    receiver's clock). Names are at most 40 characters, one line, control
    and format characters removed (`cleanDeviceName`); a name for a device
    the server doesn't list is kept for a day (it may be new), then dropped.
    Kept in kv `deviceNames`, and carried in file, automatic and passkey
    backups and in a device link, so a new device shows the names at once.
  - *When it is sent:* a device announces its own name once, again only
    when it changes or a new device of mine appears; a rename is one item.
    No new server state or frame; with all my devices online, 0 rows.
  - *Limits:* a browser can't name the model ("Chrome on Android", not
    "Pixel 8"), and an installed app shares the browser's name (its storage
    is the browser's). A device that never opens this version keeps
    "Device ab12" until I rename it.
- <a id="idle-device"></a>**"Forget it?" for an idle device:** when another device of mine hasn't
  connected for 3 days or more, my other devices ask on the chat list:
  "Chrome on Windows last connected 9 days ago. Messages wait on the server for
  it. Forget it?" **Forget** asks once more, as in Settings › Devices, then
  forgets it (below). **Not now** hides the question about that device for
  3 days (kv `idleSnooze`, on that device only). One device at a time, the
  one away longest.
  - *Why:* every message to me stays on the server, a stored row, while
    one of my devices lacks it, until the server forgets that device
    after the admin's "Forget a device not seen for" days. I know sooner
    that an old browser or phone is gone (see [whose it is](#usage-waiting)).
  - *Never asked:* about this device, a device connected now, or one the
    server forgets within a day anyway. `seen` is written only on connect,
    so the `hello` list says which devices are connected now (`on`, from
    the inbox's open sockets), and when a device connects while my app is
    open the inbox tells my other devices (`devseen` frame, at most once
    an hour per device), so a device in use is never called away.
  - *Cost:* nothing read or written: `on` and `devseen` come from the
    sockets in memory, the forget days from the cached settings
    (`forgetDays` in `hello`). Rule: `idleDevice` in `shared/src/devices.ts`
    (tested in `scripts/idle-test.ts`).
- **Forget device** (Settings › Devices): the server drops that device's
  queue and remembers its id for a year (`gone` table in the inbox). Its open
  socket is closed with 4003, and any later connect from it is turned away
  with 4003 before anything is written. The device's [app lock](#app-lock) records on the
  server go too, so its PIN stops working. This is a soft lock: every device holds the account
  key, so a modified app could still connect as a new device. For a stolen
  device, make a new account.
  - *The proof.* A forgotten device wipes itself, so it must not do that on
    the server's word: a close code is something any server (or whoever
    runs it) can send. The device that forgets another signs a statement
    with the account key: Ed25519 over the canonical bytes of context
    `cha7-unlink-v1` and `[inbox, device id, ts]` (`unlinkSigningBytes` in
    `shared/src/devices.ts`), and sends it in the `unlink` frame (`id`,
    `ts`, `sig`). The inbox checks it (no valid signature: nothing is
    forgotten, error `unlink-proof`), keeps it with the id in `gone` (`ts`,
    `sig`; inbox schema v13) and sends it to the forgotten device as an
    `unlinked` frame right before every 4003: on the open socket, and on
    each later connect from that id.
  - *What the forgotten device does.* It wipes itself (and the start page
    says why) only if the statement is signed by its own account key, names
    its own device id and is not stamped in the future (`unlinkProofOk`).
    The statement has no expiry: a forgotten device id never comes back, so
    showing it again later changes nothing. A 4003 without it, or with one
    that doesn't check out, deletes nothing: the app stops connecting (until
    it is opened again), shows "The server says this device was removed from
    your account, but couldn't prove it" and stays readable, so a backup can
    still be saved. That is also what a device sees that was forgotten
    before this proof existed, and one the panic PIN made the inbox forget
    (nobody signs anything then; that device has wiped itself already).
  - *Its own id* in an `unlink` frame is [Log out this device](#log-out).
  - What a server can still do without the key: turn a device away (it can
    refuse any connection anyway). What it can't do any more: make it delete
    its data.
- <a id="log-out"></a>**Log out this device** (end of Settings › Devices): deletes
  the account, chats and files from the device I hold and takes it off the
  list. The account lives on, on my other devices or in a backup; a device
  link or a backup brings it back here, as a new device.
  - *Asked first.* The question names the devices the account stays on and
    how many messages have not been sent yet (they never will be). On my only
    device, or when there is no connection and so no device list, it says that
    the account is lost without a backup, shows what backups there are (a
    passkey backup is brought up to date first), offers "Back up first", and
    wants `LOG OUT` typed.
  - *What happens* (`Chats.leave`, `web/src/lib/logout.ts`): a missing
    connection gets up to 5 seconds to come, and copies for my
    other devices get up to 5 seconds to leave. The app then sends the same
    signed `unlink` frame as "Forget", with its own device id. The inbox
    forgets the device (queue, push subscription, [app lock](#app-lock)
    record) and answers with the statement and 4003. Then the browser's push
    subscription, the notifications, the icon's count, the database, the caches and what this tab
    kept go, and the start page says "Logged out". The database can't be
    opened again by a write that comes late.
  - *No connection, or no answer in 8 seconds:* everything here is deleted all
    the same, and the page says that my other devices may still list this one:
    "Forget" there does the server's part.
  - *Not the same as* "Delete my account" below it, which ends the membership.
    For a stolen device neither helps: make a new account.
  - Tests: "log out" in `scripts/smoke.ts`.
- **Fragments** (`#invite=`, `#admin=`, `#c=`, `#link=`) are read once and
  wiped from the address bar; they never reach the server.
- **Pasting a link:** the start screen has a "Have a link?" button: paste an invite
  link or a device link (the whole URL, or just the part from `#`). A link
  for another host is refused, and a contact link says to join first. The
  join, link and restore screens that follow have "Use a different link",
  which drops the link and returns to the start screen: an expired device
  link or a used invite is not a dead end in the installed iPhone app (no
  address bar, no way to reload without the link).
- **iPhone / iPad / Mac and the installed app:** Safari gives an installed
  app (Home Screen on iPhone / iPad, Add to Dock on a Mac) its own storage,
  separate from the browser, and links always open in Safari. So an account
  made in Safari isn't in the app, and nothing can be opened there by
  tapping a link. cha7 handles it like this:
  - an invite or device link opened on an iPhone / iPad (any browser) or in
    Safari 17+ on a Mac (not Chrome, Edge, Firefox or Android on computers
    and Android phones, whose installed app shares the browser's data) first
    shows one screen and nothing else: "Install cha7 first?" with the
    reason, **Install the app** and **Continue in Safari**. In another iOS
    browser or an app's built-in browser (Telegram, WhatsApp…), where
    installing isn't possible, it says to open the link in Safari (copy it,
    paste it in Safari's address bar) or continue there. If copying fails,
    the link shows in a field to copy by hand. Install shows the steps: *Copy link*,
    Share › Add to Home Screen (Mac: File › Add to Dock), open cha7 from
    there, tap *Have a link?* and paste (for a device link, then the code;
    the link works once and for 10 minutes, so right away). Nothing is
    downloaded or created in Safari meanwhile;
  - the install hint in Safari says the Home Screen app starts empty and
    how to move the account: Settings › Devices › Show link and QR, Copy,
    then paste it on the app's start screen and type the code;
  - a backup file restore works in the Home Screen app too.

## Encryption and protocol

- <a id="post-quantum"></a>**Message key, post-quantum hybrid** (one per envelope, never reused): the
  sender makes a one-time X25519 key, encapsulates to the recipient's
  ML-KEM-768 key of the same epoch (`@noble/post-quantum`, FIPS 203), and
  derives
  `key (32 bytes), nonce (24) = HKDF-SHA256(X25519(one-time, recipient's
  rotating X25519 key of epoch k) || ML-KEM shared secret || X25519(sender's
  account key, recipient's account key), info = cha7-msgkey-v5 | from | to |
  k | one-time public key | ML-KEM ciphertext | rotating X25519 public key |
  rotating ML-KEM public key)`. Opening needs both the X25519 and the ML-KEM
  secret of that epoch, so an envelope recorded today stays closed to a
  future quantum computer ("harvest now, decrypt later"), and a flaw in
  ML-KEM alone opens nothing either (the same hybrid idea as Signal's
  PQXDH). The one-time secret is dropped after sealing: not even the sender
  can open the envelope again. The account-key part ties the key to both
  identities, so a rotating key alone neither opens nor makes a message.
  Not post-quantum: Ed25519 signatures (forging needs a quantum computer at
  the time, nothing recorded helps), and calls and P2P chat media (WebRTC's
  own DTLS; their session descriptions are sealed like any envelope).
  Cost: ~0.4 ms per seal or open; an envelope is about 1.5 KB larger.
- **Envelope** (version 5) `{v, id, from, to, ts, k, ek, kc, re, rk, rm?, ct, sig}`:
  `k` = the epoch of the recipient's rotating key it is sealed to, `ek` = the
  sender's one-time public key, `kc` = the ML-KEM ciphertext (1,088 bytes),
  `re` / `rk` = the sender's own current rotating X25519 key and its epoch,
  `rm` = the sender's ML-KEM key of that epoch (how a contact learns them,
  see below; `rm` is 1.2 KB, so it rides along only until the contact's
  inbox has taken an envelope that carried it, once per contact and epoch,
  and only on the first envelope of a batch). `ct` =
  XChaCha20-Poly1305(key, nonce, AD = `cha7-aead-v5 | v | id | from | to | ts
  | k | ek | kc | re | rk | rm`) of the **padded** payload (next point); `sig` = Ed25519 over canonical, length-prefixed bytes
  of every field (context `cha7-msg-v1`): this, as before, is what proves who
  sent it. Versions 1 to 4 are refused by the server and by the apps (an
  old envelope still waiting is acked as unreadable).
- <a id="padding"></a>**Size padding:** before it is sealed, the payload is framed as
  `[its length, 4 bytes big-endian][payload][zeros]` up to the smallest of
  six sizes: 512, 1,024, 2,048, 4,096, 8,192 or 14,340 bytes (the largest
  payload plus the length). The frame is inside the cipher, so the length
  and the zeros are encrypted and authenticated like the payload: nobody can
  change or probe them, and encrypted zeros look like anything else. The
  server sees only those six sizes: every receipt, reaction, delete, key
  frame and text up to about 400 Latin letters is the same 2,549-character
  envelope, so it can no longer tell a "read" from a "yes" from a short
  message. The server refuses a `ct` of any other length; the recipient
  refuses a frame whose length doesn't belong to its size or whose padding
  isn't zeros, so one payload has exactly one frame (`padPlain`,
  `unpadPlain` in `shared/src/protocol.ts`, tested in
  `scripts/padding-test.ts`).
  - *Why 512 as the smallest:* the ML-KEM ciphertext already makes every
    envelope about 1.9 KB, so 512 adds about 0.6 KB (+30% for a receipt or
    a short text; a 2,000-letter text gains almost nothing, a 10 KB one
    +35%), and 200 small envelopes still fit one delivery frame (512 KB),
    so a backlog costs no extra reads. A 1 KB floor would add 1.3 KB to
    nearly every envelope and break that. Rows written don't change, only
    the bytes in each row.
  - *Files are not padded:* a file's chunks are fixed size except the last
    one, so the server sees about how big a file is (chunk count and the
    last chunk's size). Padding the last chunk would change the file format
    and the space quotas and could nearly double what a small file stores.
  - Idea from COCOON's bucket padding (MIT). The app checks every
  Ed25519 signature strictly (RFC 8032, `zip215: false`), like the server's
  WebCrypto, so the two never disagree about an odd signature.
- **Payloads** (inside `ct`): `text` (+ reply quote), `media`, `edit`,
  `delete`, `react`, `receipt` (`delivered`, `read`, or `opened` for a
  view-once message), `sync` (to my own devices), `hello`
  (onboarding), `p2p` (setting up a P2P chat or a voice call), `keys` (a
  device of mine asks my other devices for the chain of rotating keys),
  `gstate`, `gleave` and `gjoin` (group chats, below), `timer`
  (disappearing messages, below), `contact` (a shared contact), `loc` (a
  shared place) and `pin` (the chat's pinned message; all three below).
  `text` and `media` may carry `once: true` (View once, below); a photo
  may carry `al` (its album).
  Every one of them, the envelopes from me to me included (sync copies, Saved
  Messages), is sealed the same way, so all of them are forward secret. A
  file's key is random per file and travels only inside the `media` payload,
  so files are covered too (their chunks are deleted from the server once
  delivered, or with the retention).
- <a id="group-chats-protocol"></a>**Group chats** (code: `shared/src/groups.ts`, `web/src/lib/groups.ts`,
  the group parts of `web/src/lib/batch.ts` and `chats.svelte.ts`).
  - *Pairwise fan-out, no sender keys.* A group message is the same payload
    sealed once per member (today's v5 envelopes: one-time key, rotating
    key, forward secret, post-quantum) and POSTed to each member's inbox, plus one `sync`
    copy for my own devices. The payloads `text`, `media`, `edit`, `delete`,
    `react` and `receipt` carry `g`, the group id (16 random bytes,
    base64url: 22 characters, so it never looks like a 43-character key).
    A receipt goes only to the message's sender. Removing a member is real:
    they get no more copies, and there is no shared key they could still
    hold.
  - *Group state.* `{id, name, members[], owner, ver, sig}`: `members` are
    account keys (1 to 10, no duplicates, the owner among them), `ver`
    rises by one with every change, `sig` is the owner's Ed25519 signature
    over canonical, length-prefixed bytes with its own context
    (`cha7-group-v1 | id | ver | owner | name | member count | members…`).
    It travels as `{t: 'gstate', state, via?, names?, pending?}` from the
    owner to every member, and to a member just removed so their app learns
    it. `names` are the names members gave themselves, as far as the owner
    knows: an unsigned hint for members who aren't each other's contacts.
    `pending` lists the members who were added and haven't said yes yet
    (members of that state, never its owner; anything else is refused): a
    hint for someone who comes into the group and can't know it otherwise.
  - *When a state is taken* (`judgeGroupState`, checked again by every
    device, also for my own other devices): for a group the device holds,
    only a higher `ver`, signed by the owner it knows and sent by that
    owner. A first state: signed by the `owner` it names, sent by that
    owner, I must be in `members`, and the owner must be an accepted
    contact of mine (so nobody can put a stranger in a group to write
    around message requests). Handing the group over is a state signed by
    the old owner that names the new one; the new owner sends it along as
    `via` with later states, so a member who missed it can still follow one
    change of owner. Everything else (wrong signer, lower or equal version,
    a state passed on by someone else, bad sizes) is dropped silently.
  - *Taken at once, or only asked.* A first state with `ver` 1 (the group
    was just made, with me in it) is taken at once. Every other state that
    would bring me into a group is **not taken**: a first state with a
    higher `ver` (I am added to a group that exists), and any state that
    lists me while I am out of the group. It is checked like any state
    (for someone out: signed and sent by the owner they knew, or by a new
    owner who was a member when they went out; and only from an accepted
    contact) and then kept on the chat's row as an invitation
    (`group.invite`: the state, who sent it, the names and `pending` that
    came along). The newest valid one replaces an older one. Nothing else
    about the chat changes.
  - *Out is final.* For a group a device is out of (left, removed, or
    invited and not answered) `planBatch` drops every payload with that
    `g` (`text`, `media`, `edit`, `delete`, `react`, `receipt`), every
    `gleave` and `gjoin`, and every `gstate`, with three exceptions that
    only touch the invitation: a valid state that lists me becomes (or
    replaces) it, a later state by whoever invited me that no longer lists
    me removes it, and a `gjoin` from someone the invitation names as
    `pending` takes them off that list (two people added together: the
    first one's "yes" goes to everyone once, also to the one who hasn't
    answered; dropped there, that device would treat them as "invited"
    for ever after its own Join and send them nothing). `sync` copies of messages, edits and reactions for that
    group from my own devices are dropped too. No row, no contact entry, no
    receipt, no download and no notification comes of any of it; only the
    replay markers are written. The state held when the device went out
    stays as it was, which is also what a later invitation is checked
    against.
  - *Joining.* **Join** applies the invitation's state (`acceptInvite`) and
    sends `{t: 'gjoin', g, ver}` to every other member of that state and to
    my own devices (`ver`: the version taken). **Ignore** sends nothing to
    the group; my own devices get `{t: 'sync', op: 'gignore', peer: <group
    id>, ver}`, drop the invitation they hold up to that version and
    remember it (`group.declined`), so the same state sent again doesn't
    ask again.
  - *Pending members.* For the members, someone a state adds after the
    group was made is `pending` (kept per device next to the signed list,
    like `gone`): on the list, but no message, reaction or leave is sent to
    them (`activeMembers` leaves them out; `listedMembers` and the next
    state keep them). Their `gjoin` ends that and writes "X joined". Two
    orderings are covered: a `gjoin` that arrives **before** the state that
    adds its sender is remembered (`group.early`, at most 10, from anyone:
    it only ever says that person consents) and counts when the state
    comes; a `gjoin` that never arrives is made up for by that member's
    first group message, which is taken and counts as their yes. A device
    that comes into a group takes `pending` from the owner's hint.
  - *Leaving.* `{t: 'gleave', g}` from the leaving member to every other
    member and to their own devices. The others stop writing to them at
    once; the owner's app then publishes the next version without them. An
    owner's `gleave` is ignored (hand the group over first).
  - *What counts in a group chat.* A payload with `g` only from someone on
    the list of a group this device is in (not blocked by me, and not after
    they left); an edit or delete only from whoever wrote the message; a
    message id the chat already has is never written over (the same holds
    in a 1:1 chat: a message that arrives under the id of a row the chat
    has, one of mine or an older one of theirs, is dropped, so nobody can
    replace what I sent or what they said earlier; `message` and
    `batchNeeds` in `web/src/lib/batch.ts`). Receipts are
    noted per member with their time. A receipt for a group message must
    name the group (`g`): the row is looked up under the group's id, and
    the sender must be someone the message went to (`memberReceipt`).
  - *A message's status* (`groupStatus`, `countedMem` in
    `web/src/lib/groups.ts`). The row keeps `mem[member] = {st, d, r, o}`
    for everyone the message went to (`st`: `sending`, `sent` once that
    member's inbox answered 202, `failed`). The one status is worked out
    from the members who **count now** (`countedMem`: in the group, joined,
    not blocked by me): `sending` only while no copy has left, `failed` if
    none could be sent, `sent` as soon as one has, `delivered` / `read`
    once every member reached has / read it; a copy that still waits holds
    it at `sent`. It is stored with the row whenever `mem` changes and
    worked out again when the chat is shown, from the group as it is then,
    so a member who left after the message was sent stops holding the
    ticks back at once, also for old messages and after a reload. A
    waiting copy for someone who is no longer in the group is dropped from
    the outbox and from `mem` (`memberCopy` with `null`).
  - *One transaction per change of `mem`.* A copy that left is noted with
    `updateMessage` (read and write of the row in one IndexedDB
    transaction), like the receipts are in their batch. (Before, the row
    was read, then written: a receipt that arrived between the two was
    written over, and with up to nine copies going out one after another
    that happened.) The same goes for a 1:1 message's "sent" and for the
    "uploaded" mark of a file.
  - *@mentions.* `text` and `media` in a group may carry `mentions`: up to
    10 different account keys. The receiving app keeps only members of the
    group. Outside a group the field is refused.
  - *Size.* The protocol allows 10 members; the admin's *Max group size*
    (3 to 10) is checked by the app that creates a group or adds members.
    Receiving apps accept any valid state up to 10.
  - *My other devices.* What I do to a group reaches them as the same
    `gstate` / `gleave` / `gjoin` sent to my own inbox, and is taken by the
    same rules (a `gjoin` from my own key accepts the invitation that
    device holds; one that holds none stays out and shows the card the next
    time a state lists me). Sent messages, reads, edits, deletes and
    reactions use `sync` with the group id as `peer`. Stars have a payload of
    their own, `{ t: 'star', stars: [{ p: <chat>, id, at, on }] }` (at most 100),
    accepted only from my own key. The `sync` copy of a
    group message is queued right behind the **first** member's copy, not
    behind the last: a receipt for a message a device doesn't hold yet is
    dropped there, so the copy must be at my other devices before the
    first member's receipt (which waits 3 s) is. That device takes "who it
    went to" from the group as it knows it.
- <a id="disappearing-messages-protocol"></a>**Disappearing messages, how it works** (code: `web/src/lib/expire.ts`
  for the rules, the timer parts of `web/src/lib/batch.ts` and
  `chats.svelte.ts`, `takeExpired` in `web/src/lib/db.ts`). No server part:
  the timer and every expiry are inside encrypted payloads, and the server
  can't tell a disappearing message from any other, nor that a chat has a
  timer.
  - *On the wire.* A new payload `{t: 'timer', ttl, at, g?}`: `ttl` is 0
    (off), 3600, 86400 or 604800 seconds (`TTL_OPTIONS`; anything else is
    refused), `at` when it was changed by the changer's clock, `g` the
    group. `text` and `media` may carry `ttl` (one of the three). A reply
    quote may carry `exp: true`, and then must have an empty snippet. My
    own devices get `sync` op `timer` (`peer`, `ttl`, `at`), and `ttl` on
    the `sync` copy of a message.
  - *The chat's timer* is on the chat's row (`ttl`, `ttlAt`), on every
    device by itself. A `timer` payload counts from the other side of a 1:1
    chat (accepted, or still a message request; never from someone I
    blocked, and never from someone who is no contact at all), or from a
    member (listed, not blocked) of a group I am in. **The newest change wins**: one whose `at` is not later than the
    one held is ignored, and an `at` in this device's future counts as now.
    A change that sets the value already held only moves the stamp (no
    second line). A group's timer is **not** part of its signed state (any
    member may change it, the state is the owner's); so that someone who
    joins later learns it, the owner's app sends them the timer when their
    "yes" arrives.
  - *The default timer of a new chat* (`startTimer` in `chats.svelte.ts`;
    the setting is the kv value `defaultTtl`, per device) is an ordinary
    timer change made by the app when a chat begins on this device: in
    `add` (a contact added from a link; a request answered by writing),
    `accept`, on a `hello` from someone who joined with my invite (the
    batch's `started` effect) and in `createGroup`. It is skipped when the
    chat's `ttlAt` is set (its timer was changed before). Whoever I just
    added may not know me yet, and their app drops a `timer` from a
    stranger with no contact row; so for a contact added from a link the
    payload is not sent at once but **right behind my first message** (the
    row's `ttlTell` flag, cleared by that send), by which time I am a
    contact or a request there. In the other cases the other side knows me
    and it goes at once (and once more behind the first message: the same
    `at`, so it changes nothing twice). Group members get it like any
    change; someone who joins later gets it from the owner's app as above.
  - *A message's time.* The receiving app stores `exp` = the sender's stamp
    (the envelope's `ts`, never later than this device's clock) + `ttl`.
    The message's own `ttl` counts, not the receiving chat's setting, so a
    message sent just before a change keeps what it was sent under. The
    sender's device and its other devices work out the same time from the
    same stamp. A message whose time has passed when it arrives is not
    stored (a file of it in my own inbox is let go).
  - *Deleting.* `exp` is indexed (`byExp`; only rows that have one are in
    the index). The sweep reads the rows that are due through it, deletes
    each row and its stored file in one transaction (at most 500 at a
    time), then drops their object URLs and queued sends, takes them off
    the screen and puts the chat list right (last line, unread count). It
    runs when the app starts (before anything is shown), every 30 s while
    it is open, when the app comes back to the front, and when a chat is
    opened. Nothing is sent when a message goes: each device does it alone.
  - *Quotes.* The app quotes a disappearing message without a snippet, and
    the receiving app makes any quote that points to a disappearing message
    it holds content-free again, whatever the sender's app put in it (as
    for view once).
  - *Backups and device links* carry the chat's timer and each message's
    `exp`; a message that is past its time is left out when the file or
    link is made, and dropped again when it is read.
- <a id="sharing-protocol"></a>**Albums, shared contacts, shared places and the pinned message, how
  they work** (code: `shared/src/payload.ts` for the payloads and their
  parsers; `batch.ts` for what a received one does; `chats.svelte.ts`
  `sendAlbum`, `shareContact`, `sendLocation`, `pinMessage`;
  `web/src/lib/group.ts` `logRows` for the grid; `web/src/lib/location.ts`).
  No server part in any of them: the server sees sealed envelopes of the
  usual size and nothing else. All clients must be up to date (an app from
  before these types drops them as "from a newer cha7").
  - *Album:* a `media` payload of kind `image` may carry `al`, 22
    base64url characters made by the sender's app, the same on every photo
    picked together. That is all an album is on the wire: every photo is a
    normal `media` message with its own blob, key, receipt and ticks. The
    parser refuses `al` on audio or files and together with `once`. The
    row keeps it (`Message.al`), the sync copy to my devices carries it,
    and a deleted photo loses it. The log draws consecutive rows with the
    same `al`, same sender, same day as one grid (at most 10; the first
    unread message always starts a new row, so the "Unread messages" line
    never sits inside a grid).
  - *Contact card:* `{ t: 'contact', pub, cname, name, reply?, fwd?, g?,
    ttl? }`. `pub`: an account key (43 base64url characters). `cname`: the
    shared contact's name, which must already be clean (`cleanName(cname)
    === cname`, so no control or direction characters, no stray spaces, at
    most 32 characters); anything else is refused. Never `once`, no
    `mentions`, no `text`. Stored as a row of kind `text` with no text and
    `card: { pub, name }`.
  - *Location:* `{ t: 'loc', lat, lon, acc, name, reply?, g?, ttl? }`.
    `lat` in [-90, 90], `lon` in [-180, 180], both finite numbers with **at
    most 5 decimals** (a value that isn't its own rounding is refused);
    `acc` a whole number of metres from 0 to 10,000,000 (the top value
    means "unknown"). Never `fwd`, never `once`, no `text`. Stored as a
    row of kind `text` with no text and `loc: { lat, lon, acc }`. The maps
    link is built from these numbers alone, so nothing a sender writes can
    end up in a link.
  - *Both are messages:* they go through the outbox like a text (1:1: one
    envelope; group: one per member; Notes: nothing is sent), get
    receipts and ticks, count as unread, can be quoted (the quote's snippet
    is "Contact: Name" / "Location"), reacted to, deleted for everyone and
    pinned, carry `ttl` under a disappearing timer, and are copied to my
    other devices (`sync` `msg` with `card` or `loc`, kind `text`, empty
    text). An `edit` for one is ignored. **From a stranger** they count as
    any first message does: they wait as a message request (within the
    stranger limits), with no receipt and no content in a pop-up; from
    someone blocked they are dropped.
  - *Pinned message:* `{ t: 'pin', id?, at, g? }`: `id` is the message
    that is pinned now, no `id` means unpinned; `at` is the changer's
    clock. To the other side of a 1:1 chat, or with `g` to every member of
    the group, and as `sync` `pinmsg` `{ peer, id?, at }` to my own
    devices. The chat's row holds `pinMsg: { id, by }` and `pinMsgAt`. A
    change is taken only if its `at` (never later than this device's
    "now") is **newer than `pinMsgAt`**, so the newest change wins on
    every device whatever order they arrive in. Taken only from: the
    accepted contact of a 1:1 chat (never a message request), a listed
    member of a group I am in (not one I blocked), or my own key (`sync`).
    A message this device holds and that can't be pinned (view once,
    deleted, a line) is not pinned whatever the other app says; one this
    device doesn't hold is (the bar then says "Not on this device"). A pin
    writes a line row (`sys: { t: 'pin', by }`) under the envelope's id; an
    unpin writes none. The pin is cleared locally, without telling anyone,
    when its message is deleted (for me or for everyone), expires, or the
    history is cleared. New members of a group are not told an existing
    pin (they don't have the message).
  - *Backups and device links* carry all of it: `al`, `card` and `loc` on
    rows (checked again when read: a malformed card or place drops the
    row), `pinMsg` / `pinMsgAt` on the chat's row, and "pinned a message"
    lines. With the app lock on, all of these are inside the sealed part
    of their row like the text is.
  - *Location and the browser:* the page's `Permissions-Policy` header
    (`web/public/_headers`) is `geolocation=(self)` (microphone was
    already `self`; camera became `self` later, for
    [scanning a safety number](#safety-qr)), so the app itself may ask for the
    position and nothing embedded could. The position is read once with
    `getCurrentPosition` (`enableHighAccuracy`, `maximumAge: 0`, a 20 s
    timeout); `watchPosition` is never used. Where the browser gets a
    position from (GPS, Wi-Fi names, the operating system's or the browser
    vendor's location service) is the browser's business: see
    [Known limits](#limits-sharing).
- <a id="view-once-protocol"></a>**View once** (code: `web/src/lib/once.ts` for the states, the view-once
  parts of `web/src/lib/batch.ts` and `chats.svelte.ts`,
  `web/src/components/OnceView.svelte`). No server part: the server can't
  tell a view-once message from any other.
  - *On the wire.* `text` and `media` may carry `once: true`. The receiving
    app refuses anything else in that field, `once` together with `fwd`,
    and a view-once `media` with a `thumb` (no preview picture travels).
    `edit` is refused for a view-once message; `delete` and `react` work.
  - *Receiving.* The row is stored with its content and `once: {st:
    'closed', k}` (`k`: text, image, voice, audio or file, for the bubble).
    Everything that shows a message in one line (chat list, notification,
    reply quote, export) says "View once message" for it (`preview`).
  - *Quoting one.* A reply quote may carry `once: true`: then `snippet`
    must be `''` (anything else is refused, also in a `sync` copy), so
    only `id`, `author` and `kind` travel (`onceQuote`; `Chats.quoteOf`
    makes it for every reply to a view-once message). A quote is shown as
    "View once message" when it has that mark **or** points to a message
    this device knows as view once, whatever snippet came with it
    (`quoteText`; the chat and the export). A reply typed in the overlay
    (`OnceView` `onReply`) goes out with `once: true` and that quote.
    **Checked again when a reply arrives:** inside the batch's transaction
    the quoted message is looked up (`Planner.quote` in `batch.ts`; one
    more row read, for replies without the mark only). If this device
    holds it as a view-once message (not opened yet, opened, expired, or
    one I sent) the quote is stored content-free: `once: true`, empty
    snippet. The same for the `sync` copy of my own reply from another
    device, and in group chats. So the stored row never holds a snippet of
    a view-once message, whatever the sender's app put in the quote, and
    it no longer matters whether the quoted message is in the loaded part
    of the chat.
  - <a id="reply-quotes"></a>*What a reply's quote shows is this device's
    own.* Of the quote that travels with a reply only the **id** of the
    quoted message is used. Who wrote it, what kind it is and the snippet
    are made from the row this device holds under that id in that chat
    (`quoteOfRow`, `Planner.quote` in `batch.ts`): one row read per reply,
    in the batch's transaction. So a reply can't show words under a name
    that this device never got from that name. A message quoted from
    another chat, a line about the chat, or one this device does not have
    (deleted here, older than this device's history) shows as "Message
    not on this device" with no name (`miss` on the stored quote; it is
    kept in backups and exports as that line). If the message arrives
    later and is on screen, the bubble shows it then (`liveQuote`). The
    same for group chats and for the `sync` copy of my own reply.
    Opening (`Chats.openOnce`): the file is loaded first if it isn't here
    (the auto-download setting applies as for any file), then the row is
    rewritten without text, media, "edited" or mentions (`onceScrub`,
    state `opened`) and the file deleted from the `media` store, **before**
    anything is shown; the overlay gets the content as an in-memory value
    and revokes its object URL when it closes. So a reload or a crash
    during the view can't give a second one.
  - *Telling the sender.* `{t: 'receipt', kind: 'opened', ids, g?}`, batched
    and sent like other receipts, to the sender only. It is sent regardless
    of the read-receipts setting of either side (not to someone I haven't
    accepted, and not from a group I am out of). The sender's app takes it
    only for a view-once message of its own, from the chat's peer (in a
    group: per member, `mem[member].o`), and treats it as "delivered" at
    most: "read" stays with the `read` receipt and its setting.
  - *My other devices (receiving side).* Each got its own copy of the
    message. The device that opens it sends `{t: 'sync', op: 'opened', peer,
    id}`; the others scrub their row the same way, delete the file and let
    go of its object URL. One that never loaded the file sends `blobdone`
    for it, so the copy in my inbox is deleted as for any file every device
    is done with. Group media lies in the sender's inbox and is let go by
    its reader list as always (one download per reader account).
  - *The sender's side.* The row is `once: {st: 'out', k}` and is never
    shown. Its content stays only as long as something still has to be
    sent: once every copy has left (1:1: the message is sent; group: no
    member's copy is waiting or failed) the app scrubs the row and deletes
    the file (`onceLeft`). A copy that failed keeps the content so Retry
    works. The `sync` copy for my own devices is `{op: 'msg', msg: {id, ts,
    kind, text: '', once: k, reply?, mentions?, blob?}}`: no text, no
    `media` (both refused by the receiving device if present). `blob` is
    the id of a group file in my own inbox, which my other devices count as
    done (`blobdone`) without fetching it; without that the shared upload
    would wait for them until the retention.
  - *Expiry.* `ONCE_TTL_MS` = 14 days from arrival. A closed message past
    it shows "Expired" and can't be opened; its content is deleted when the
    chat is opened, and by a sweep over all chats that runs at most once a
    day (it walks the whole message store: `listOnceClosed`).
  - *Backups and device links* never carry view-once content: `carryOnce`
    strips it when the file or bundle is made, and `cleanMessages` strips it
    again when one is read (whatever the file says; a row whose `once` part
    is malformed is dropped). An unopened message comes along as "not on
    this device" (it can still be opened where it is), an opened or expired
    one as that, mine as what kind it was. "Get it from my other devices"
    never serves a view-once file.
- **Media payload:** `{t: 'media', kind: 'image' | 'audio' | 'video' | 'file', name,
  blob: {id, key, nb, n, size, at?}, mime, w?, h?, dur?, thumb?, fname?, caption?,
  reply?, fwd?, g?, mentions?, once?, ttl?}`. `blob.at` (group media only) is the account
  key of the inbox that holds the chunks: the sender's own (see [Media](#media)). The receiving app checks all of it and drops what doesn't
  fit: `mime` from a fixed list per kind (`image/webp | jpeg | png | gif`; the
  audio types the app plays; `video/mp4 | webm` for `video`; exactly `application/octet-stream` for `file`,
  whatever the file really is, so its real type is never sent or trusted);
  `size` from 1 byte to 25 MB (the built-in maximum; an instance's own limit is enforced where the file is uploaded). A `video` must have `w` and `h` (whole
  pixels, 2 to 1920), may have `dur` and a `thumb` (its first frame, a
  JPEG of at most 160 px, within the same 8,192 characters as a photo's
  preview; none when it is view once), and has no `fname` and no album id.
  The view-once copy between my devices names it (`once: 'video'`). A `file` must have `fname`, already cleaned by
  the sender (the same rules as P2P files, `cleanFileName` in
  `shared/src/filename.ts`: no folders, no control or invisible characters,
  nothing Windows refuses, no leading dot, at most 120 characters; a name
  that cleaning would change is refused), and no `w`, `h`, `dur` or `thumb`.
  The same kinds appear in a reply quote (`kind`) and in the `sync` copy of a
  sent message (`op: 'msg'`, checked with the same rules). Only images,
  audio and video of the listed types are ever shown or played; a `file` is only
  offered for saving.
- **P2P chat.** Setting up is two envelopes: `{t: 'p2p', kind: 'offer' |
  'answer', sid, sdp}` (`sid`: 16 random bytes, base64url; `sdp`: the whole
  WebRTC session description with its ICE candidates, printable ASCII, at
  most 8,000 characters; no trickle ICE: each side waits up to 6 s for its
  candidates, relay ones included), plus `{t: 'p2p', kind: 'decline' | 'end', sid}`. They are
  sealed and signed like any message, so the DTLS certificate fingerprint in
  the SDP comes from the contact's key and nobody in between (the server
  included) can swap it: the data channel (DTLS 1.2+, SCTP) is authenticated
  and encrypted end to end without a second cha7 encryption layer inside
  it. These payloads are sent at once, never through the outbox (an
  offer is useless a minute later), with no push (but see voice calls,
  below), no receipt and no `sync`
  copy; the receiving app takes them only from accepted contacts, ignores
  any older than 60 s (by the server's stamp; the sender's clock gets the
  usual 2 minutes on top), and writes nothing for them (no message, no seen
  marker). On the channel: JSON frames, at most 32 KB each; anything
  malformed or unknown is ignored (`web/src/lib/p2pwire.ts`). The session
  itself is `web/src/lib/p2p.svelte.ts`.
  - `{t: 'msg', id, text, ts, re?}`: text up to 10 KB, as in normal
    messages. `re` is the id of the message it replies to (never its own
    id). Only the id travels: each side builds the quote from its own copy
    of that message, so a quote can't be faked; an unknown id shows the
    message without a quote.
  - `{t: 'ack', id}`: that message arrived (a file: its last byte). It
    only marks one of my own messages.
  - `{t: 'react', id, e}`: `e` is one emoji, by the rule of the normal
    chat ([Reactions](#reactions)), or `''` to take mine back. One per person per message; an id
    no longer in the list is ignored.
  - `{t: 'end'}`: the other side closed the chat.
- **P2P files.** A file is a header frame `{t: 'file', id, kind: 'image' |
  'audio' | 'video' | 'file', mime, size, name, w?, h?, dur?, wave?, re?}`
  (`wave`: a recorded voice note's 48-bar waveform, audio only, checked like
  the normal chat's; `re` as for text) followed by its bytes
  as binary frames of up to 16 KB. Each side sends one file at a time, so
  binary frames always belong to the last header (text frames may come in
  between). The sender keeps at most about 1 MB waiting in the channel
  (`bufferedAmount`, `bufferedAmountLowThreshold`). The header is checked
  strictly on both sides: `size` 1 to 25 MB; `mime` from a fixed list per
  kind (`image/webp | jpeg | png | gif`; the audio types of normal messages;
  `video/mp4 | webm` for `video`;
  `application/octet-stream` for `file`, whatever the file really is);
  `w`/`h` only on images and videos (a video must have both), `dur` only on audio and video; the name cleaned. The
  receiver sets the announced size aside once and fills it; a frame that is
  empty, over 16 KB or past the size, or a new header before the last byte,
  drops that file ("Not received"). Only images, audio and video of the listed
  types are ever shown or played; a `file` is only offered for saving. A
  picked video is re-encoded as in a normal chat, to fit 25 MB; one this
  browser can't re-encode goes as a plain file (as every video did before). The
  bytes need no encryption of their own: the channel is the end-to-end
  encrypted one above.
- **Voice calls.** Two more kinds of the same payload: `{t: 'p2p', kind:
  'call' | 'callanswer', sid, sdp}` (the SDP must have an audio line and no
  video line; Opus only where the browser lets the app choose, which keeps
  it near 3,000 characters), plus `{t: 'p2p', kind: 'taken', sid}`, sent by
  the caller on the first answer so the contact's other devices stop
  ringing. `decline` and `end` are shared with P2P chat: the session id says
  which session is meant. All the rules above hold: sealed and signed, sent
  at once and never through the outbox, no receipt, no `sync` copy,
  accepted contacts only, nothing written,
  whole SDP with no trickle ICE, relay-only filtering. Two things differ
  for the offer (`call`), see "Ringing when the app is closed" below: it is
  sent marked as a call, and it stays good for 60 s counted from when the
  server took it. The audio is
  DTLS-SRTP: its keys come from a DTLS handshake between the two browsers,
  and each side checks the other's certificate against the fingerprint in
  the SDP. That SDP arrived inside an envelope signed by the contact's key,
  so nobody in between (the cha7 server, the TURN relay) can put itself in
  the middle or read the audio: it is end-to-end encrypted as it is, and
  cha7 adds no second layer inside it. A small data channel in the same
  connection carries `{t: 'end'}`, so hanging up arrives at once even when
  the server can't be reached. It also carries video
  (`web/src/lib/callvideo.ts`): `{t: 'cam', on}` (my camera on or off,
  shown at once, no renegotiation) and `{t: 'sdp', type, sdp}` (offer /
  answer). Only the first camera turned on renegotiates (`addTrack`);
  later on / off and camera switches use `replaceTrack`. Renegotiation SDP
  goes without candidates and with addresses blanked, so it tells nothing
  new about the network ("relay only" stays true). Both at once: perfect
  negotiation, the higher public key's offer stands and the other side
  rolls its own back and answers; both cameras share the one video line.
  Caps via `RTCRtpSender.setParameters` (`maxBitrate`, `maxFramerate`,
  `scaleResolutionDownBy`); the path counts as relayed when `getStats`'
  selected candidate pair has a `relay` candidate on either side, or isn't
  known. States: caller `calling` (75 s) →
  `connecting` (20 s) → `connected` ⇄ `reconnecting` (20 s); the called side
  `ringing` (until the offer is 60 s old) → `connecting` → the same. If both call at once, the
  call of the lower public key stands and the other side answers it. The
  call itself is `web/src/lib/call.svelte.ts`; what both share is
  `web/src/lib/rtc.ts`.
  - <a id="call-ring"></a>**Ringing when the app is closed (phase 2).** The server can't
    read an envelope, so it can't know that one is a call. The caller's app
    says so: it sends the `call` envelope with the request header
    `Cha7-Push: call` (a message has `1`, everything else `0`). The inbox
    takes the mark only when all of this holds: one envelope alone (not a
    batch), not from the owner, the envelope had to be stored (some device
    of the owner isn't open and in front), the sender is an **accepted**
    contact of the owner or a member of a group the owner is in (a group
    call rings every member), and the sender has made fewer than 4 such rings
    this minute. Then every device of the owner that isn't open and in
    front, and has push set up, gets a push whose payload is the 12 bytes
    `{"t":"call"}`, encrypted for that device (see [Web Push](#web-push)).
    No caller, no key, no session id: the service worker shows "Incoming
    call" (tag `cha7-call`, so a second one replaces the first), a tap
    focuses or opens the app, and the app learns everything else the usual
    way, from the stored envelope it receives when it connects. A mark
    that doesn't qualify is treated as `1` (a message's push, with its
    15 s gap per device, kept in memory: no push writes a row); a ring push ignores that gap.
    A modified app can mark any envelope as a call: all it gains is that
    an accepted contact's phone says "Incoming call" instead of "New
    message", at most 4 times a minute.
  - <a id="call-over"></a>**The ringing stops when the call is over.** The
    caller's app marks the envelope that ends a call (`end`: hung up, gave
    up, or declined; `taken`: answered) with `Cha7-Push: over`. For each
    ring the inbox notes who rang and on which devices (one row, `rang`,
    dropped after 60 s). On `over` from that same person those devices, and
    no others, get one push `{"t":"over"}`, with the ring's `Topic` and
    `TTL`: a ring the push service hasn't delivered yet is replaced by it.
    Without such a ring the mark does nothing. A device that still rings for
    someone else is left alone. In a group call the one who rang says it when
    nobody came; and when I answer or decline a group call on one device,
    that device tells my inbox, for all my others. Pushes about calls leave
    one after the other, so "over" can't overtake its "call".
    - *What it needs:* the caller's app and both servers from January 2027
      or later. With an older one it rings for its minute, as before. A
      browser that hasn't opened cha7 since still has the old service worker:
      until it does, that one shows "New message" for the end of a call.
    - *What the server learns:* when a call stopped ringing (not why). It
      could already guess that from the envelopes.
  - **Timing** (`CALL_RING_MS` and friends in `shared/src/payload.ts`).
    Before, an offer rang for 30 s from when it reached a device and the
    caller gave up after 40 s; an offer older than 60 s was dropped. That is
    too short for "notification, tap, app starts, PIN, connect". Now one
    clock counts for both sides, the offer's age by the server's stamp: it
    rings on any device, whenever it gets there, until it is **60 s** old
    (an app opened 20 s after the call rings for the other 40), and the
    caller waits **75 s**: the 60, plus 15 for an Accept at the last second
    (microphone prompt, gathering addresses, the answer's way back). The
    push itself has a TTL of 60 s, so a phone that was off doesn't show a
    call from an hour ago. An offer that reaches a device with less than 3 s
    left, or later, doesn't ring; the app notes a **missed call** instead
    (it used to be dropped without a word), unless a `taken` for the same
    session came with it (answered on another device of mine). Longer than
    this would mostly make the caller wait: nothing after 75 s can still be
    answered, the caller's app has let go of the connection by then. The
    envelope itself stays on the server like any other until a device
    takes it (that is what makes the late "Missed call" possible).
- **Group calls.** One payload, `{t: 'gcall', g, kind, sid}` with `kind`
  `ring | join | leave | end`, and `{t: 'gcall', g, kind: 'offer' |
  'answer', sid, sdp}` (`g`: the group id; `sid`: the call; the SDP must be
  audio only). Sent like a group message, one sealed envelope per member,
  at once and never through the outbox, no receipt; taken only from
  members of that group (contact or not) and from my own other devices,
  and nothing is written for them. `ring` goes to every member, marked as
  a call (`Cha7-Push: call`). `join` goes to every member and to my own
  devices (so they stop ringing). Whoever is already in the call answers a
  `ring` or `join` with an `offer`; the newcomer `answer`s each: a full
  mesh, one `RTCPeerConnection` per pair, whole SDP, no trickle ICE, the
  same TURN credentials and "relay only" filtering as 1:1. Two people
  offer to each other only if they came in at the same moment; then the
  lower public key's offer stands. Hang-up and mute go over each link's
  data channel (`{t: 'end'}`, `{t: 'mute', on}`); a `leave` envelope only
  where that channel isn't open; `end` from the last person. A full call
  of 4 is about 24 envelopes to set up. Speaking: others from
  `getSynchronizationSources` (stats as a fallback), mine from
  `media-source` stats. One device per account in a call: a second one of
  mine joining takes over.
- **Nearby codes** (`web/src/lib/nearwire.ts`). The SDP is cut to what
  matters: ICE ufrag and password (6 bits a character), the 32-byte
  SHA-256 DTLS fingerprint, the setup role and at most 4 host candidates
  (IPv4, IPv6, or a `.local` name as its 16-byte UUID); the other side
  rebuilds a full SDP from it. A 16-byte tag follows: HMAC-SHA256 under a
  key from X25519 between the two account keys (the same Ed25519 →
  X25519 conversion as `e2e.ts`, then HKDF-SHA256), over sender, receiver
  and the description; an answer's tag also covers the exact offer bytes.
  Base45 behind `CHA7N:`, a QR in alphanumeric mode at level M: about 90
  bytes (version 6, 41×41) for one candidate, at most about 160 (version 9).
  Checked before any WebRTC call: a wrong tag, the wrong pair of accounts,
  my own offer shown back or an answer to another offer are refused.
  ICE gathering waits at most 2 s, with no ICE servers. The QR decoder
  (jsQR, otherwise loaded when first used) is named in `index.html`
  (`<meta name="cha7-offline">`), so the service worker caches it with the
  app: 47 KB gzipped more per version.
- <a id="rotating-keys"></a>**Rotating keys (forward secrecy, light version).** Code:
  `shared/src/rkey.ts` (epochs and rules), `web/src/lib/e2e.ts` (chain and
  message key), `web/src/lib/keys.ts` (what a device keeps and does),
  `worker/src/inbox.ts` (publishing and lookup).
  - *The chain.* Time is cut into epochs of 24 hours (UTC days). An account
    has one X25519 key and one ML-KEM-768 key pair per epoch, taken from a
    one-way chain: `chain key (e+1) = HKDF(chain key (e))`, `rotating
    secret (e) = HKDF(chain key (e), "cha7-fs-key-v1")`, ML-KEM key pair =
    `ml_kem768.keygen(HKDF(chain key (e), "cha7-fs-mlkem-v1", 64 bytes))`.
    Nothing new is stored, synced or backed up: whatever has the chain has
    both. A device stores only the chain key of the oldest
    epoch it still needs (IndexedDB kv `fs`) and works out the later ones.
    The chain starts from 32 random bytes, never from the account key: the
    account key alone gives none of them. (What the account key does give:
    the right to connect as a device of the account. A device that has it
    and no chain is handed the chain by another device, see "Several
    devices" below. So the chain is out of reach of someone who only holds
    a copy of the account key and stored ciphertext, such as a copied
    [passkey backup](#limits-passkey-backup) blob; it is not out of reach
    of someone who can use the account key against the server while
    another device of the account is in use.)
  - *Why a chain and not a new random key each time.* All devices of an
    account must have the same keys. With a chain no device has to send a
    new key to the others (no sync message, no "who rotates", no race), a
    device that was offline for weeks still has every key it needs, a
    restored backup works out today's keys by itself, and the keys of the
    coming weeks can be published ahead: an account whose devices are all
    closed still gets a new key every day. What it does not give is recovery
    after a theft; a random key synced to my devices would not give that
    either, because the thief has the account key and would get the sync.
  - *Rotation: every 24 hours.* It costs nothing to rotate this often (the
    chain makes it free), but it is also not what sets the protection: a
    private key can only be deleted once no message sealed to it can still
    arrive. So the window is **1 day (rotation) + 7 days (a sender may keep
    using a key it holds) + the server's retention (admin setting, at most
    30 days) + 2 days margin = 40 days** with the default retention, 17 days
    with retention set to 7. Rotating weekly instead of daily would only
    move 40 to 46. To shorten the window, lower *days undelivered messages
    are kept*; nothing else moves it much. The four numbers are constants in
    `shared/src/rkey.ts`.
  - *Signed, with an expiry.* A published key is `{e, x, m, sig}`: the
    epoch, the X25519 public key, the ML-KEM public key (1,184 bytes), and
    an Ed25519 signature by the account key over
    `cha7-rkey-v2 | account key | e | x | m`. A key without `m` (an app not
    yet updated) is never used: a message to that person waits with "They
    need to update cha7. It goes out by itself once they do." Its expiry is fixed by the epoch
    (end of that day + 7 days) and the epoch is inside the signature, so the
    server can hand a key on or hold it back, but can't make one, swap one or
    stretch its life. An app checks the signature and the expiry before it
    seals to a key, and never uses one from more than one epoch ahead. Safety
    numbers are unchanged: they compare the account keys.
  - *How a sender gets the key.* Mostly not from the server: every envelope
    carries its sender's current rotating key (`re`, `rk`, covered by the
    envelope signature), so people who write to each other always hold a
    fresh key for the reply (kept per contact in kv `rk:<key>`). Only the
    first message to someone, or the first after more than 8 days of silence
    in both directions, asks the recipient's inbox: `GET /inbox/<pub>/key`
    (members only: membership certificate, signed by the asker, 20 a minute
    per asker and inbox). The first message to an inviter after joining and
    to a contact added by link are such lookups; links and invites carry no
    rotating key (they are printed, shown as QR codes and live longer than a
    key). A message is sealed when it is sent, not when it is queued, so
    nothing sealed to an old key waits in the outbox.
  - *What the server does.* Each inbox stores its owner's signed keys (one
    value, about 80 KB with the ML-KEM keys; still one read and one write). The owner's app publishes 35 days ahead over the socket
    that is open anyway (`rkeys` frame) and tops up about once a week; the
    inbox's `hello` says what it holds. The inbox checks each signature and
    refuses envelopes sealed to an expired key or one from the future with
    410 (the sender then asks for the current key), so a wrong clock or a
    stale app can't leave a message nobody has a key for.
  - *If someone has no usable key published* (they haven't opened the
    updated app yet, or were away for more than 5 weeks): messages to them
    wait in my outbox and go out once they open cha7. In the background
    the lookup is repeated after 10 minutes, then less and less often (up
    to every 6 hours); but whenever I send something to them, the app comes
    to the front, the network returns or the socket connects, it asks again
    at once (`askAgain` in `web/src/lib/inbox.ts`), and anything that
    arrives from them ends the wait. A profile photo for such a contact
    leaves the outbox and goes once they are back, or right behind my
    next message to them (`avWait` with `avKeys`).
  - *Several devices.* A device link and a backup carry the chain, so a
    linked or restored device has the same keys at once. The very first
    device of an account makes the chain and publishes it with mode `first`,
    which the inbox takes only while it holds no keys. A device that has the
    account key but no chain (it was in use before rotating keys existed and
    another device made the chain first, also when both tried in the same
    second: the second `first` is refused) asks my other devices: a `keys`
    payload `ask` with a one-time X25519 key and a one-time ML-KEM key
    (`hx`, `hm`); a device with the chain
    answers `give`, sealed to that one-time key (envelope `k` = 0), which
    only the asking device can open and which is deleted right after. Until
    then that device shows "This device is waiting for its keys. Open cha7
    on your other device once.", sends nothing and leaves what it can't read
    on the server (it then reconnects and gets it all). If the account has
    no other device left, or nothing usable is published any more, the
    device starts a new chain (`reset`). A device whose chain differs from
    the published one drops it and asks.
  - *Deletion.* After every connect (the inbox just accepted a request
    signed with this device's clock, so the clock is right) the device moves
    its chain on to the oldest epoch still needed and overwrites the stored
    chain key: the key of day *e* goes when *e* + 1 day + 7 days + retention
    + 2 days has passed. From then on nothing on the device, in a new backup
    or in a new device link can open messages of that day. Not within the
    app's reach: old copies the browser's storage engine may keep on disk
    for a while, and backup files made earlier.
  - *What a thief gets.* With a device or a backup file (and its
    passphrase): everything sealed to the account from the chain's oldest
    kept day on (about 40 days before the theft, or before the backup was
    made), and everything later, until the account is replaced. Not what was
    sent before that. With the account key alone: nothing.
- **Separate signing contexts** for every purpose (WebSocket auth, envelopes,
  rotating keys and their lookup, admin actions, joins, file upload and
  download, shared file upload, group states, device links).
- <a id="ws-challenge"></a>**WebSocket auth:** `GET /inbox/<pub>/ws?ts&s&d`; `s` signs
  `cha7-auth-v2 | inbox | Origin | ts | d`; `ts` within 2 min, allowed
  origins only, device id `d` required. Nothing is stored to make the URL
  single-use (that cost two rows per connect). Instead the inbox takes the
  socket and sends a random 32-byte `challenge`; the app answers with an
  `auth` frame signing `cha7-ws-challenge-v1 | inbox | Origin | d |
  challenge`, within 20 s. Until then the socket gets no `hello` and no
  message, counts as no device, and any other frame (or a wrong or late
  answer) closes it with 4005. So a copied URL gets whoever has no key one
  random number and a closed socket. Unanswered sockets are closed by the
  next connect. A connect now writes nothing; the new device's row is
  written once, and its "last seen" at most once a day. Only the canonical spelling
  of a key is accepted when joining or signing registry actions.
- <a id="safety-number"></a>**Safety number:** SHA-512 of both keys → 60 digits, the same on both sides.
  "Verified" is a flag on the contact's row on my devices (`verified`,
  sealed with the row under the app lock), copied to my other devices as
  `sync` op `verify` and carried by backups and device links. It is never
  sent to the contact or the server, and nothing checks it: it records that
  *I* compared the number. Keys can't change for a contact (the key is the
  contact), so there is nothing to reset; removing the contact removes it.
  **As a QR code** (`lib/safetyqr.ts`): the text `cha7-safety-v1:` and the
  60 digits without spaces, so both phones show the same code and no other
  QR code (an invite, a device link) can ever count as a match. A scanned
  code with that prefix and exactly my 60 digits is a match and calls the
  same `setVerified` as the button; the prefix with anything else is a
  mismatch and marks nothing; any other text is "not a safety code".
  **Scanning** (`lib/qrscan.ts`): `getUserMedia` (video only, the back
  camera preferred) into a `<video>`; a frame is looked at about five times
  a second with the browser's `BarcodeDetector` where it reads QR codes
  (Chrome and Edge on Android and macOS, Safari), else with jsQR, which
  runs in the page and is loaded only when a scan starts (a frame is drawn
  to a canvas of at most 720 px and read from there). On an answer, on
  Cancel and when the screen goes away the camera tracks are stopped, the
  `<video>` is emptied and the canvas zeroed. The page's
  `Permissions-Policy` is `camera=(self)` for this: the app itself may ask
  for the camera, nothing embedded could (the only thing ever embedded is
  cha7's own [demo](#demo) on the start page: `frame-src 'self'`).
- <a id="backup"></a>**Backup** (format version 2): scrypt (N=2^17) + XChaCha20-Poly1305 with
  the file header as associated data; contains the account key, the chain of
  rotating keys as it was that day, contacts and blocks, group chats (an
  optional `groups` field: each group's signed state, its names and whether
  you are out of it; a file without it restores with no groups), your open
  invites (so the invitee's "hello" is still recognised after a restore),
  history optional (group messages come back only together with their
  group). Group rows and the group parts of messages are checked and
  cleaned like contacts and messages are (a waiting invitation and who is
  pending come along). A view-once message is in the file without its
  content (see View once). A chat's pin, archive, disappearing-messages
  timer and "verified" mark come along; a disappearing message is in the
  file with its time (one already past it is left out, and a restore drops
  what has passed since). Photos, audio and files are never in the file: a
  restored message says "Not on this device". A restore works out today's keys from the chain in the file,
  however old it is.
- <a id="auto-backup-protocol"></a>**Automatic backups, how they work.** Code: `web/src/lib/autobackup.ts`
  (what is kept, when one is due, names, which files go),
  `autobackup-run.ts` (the folder and the database), `backup.ts`
  (`deriveBackupKey`, `createBackupWithKey`).
  - *The passphrase is not stored.* When automatic backups are turned on,
    its scrypt key is made once (the same N = 2^17, r = 8, p = 1, with a
    fresh 16-byte salt) and kept with that salt in the `kv` row
    `autoBackup`, next to the schedule, the folder's name and the time and
    name of the last file. Every later file is sealed with that key and a
    fresh 24-byte nonce; its header carries the salt, so `restoreBackup`
    derives the same key from the passphrase: the file format is exactly
    the one of a backup saved by hand (version 2), and nothing in it says
    it was made by itself.
  - *With the app lock on,* the row is sealed with the database key like
    every other `kv` row, so the backup key is readable only while cha7
    is unlocked. With the lock off it is stored as it is, like the account
    key next to it.
  - *The folder* is a `FileSystemDirectoryHandle` from
    `showDirectoryPicker({ mode: 'readwrite' })`, stored in the `kv` row
    `autoBackupDir`. A handle can only be stored the way the browser hands
    it over, so this one row is never sealed (it is on the short list of
    plain rows with the lock's own record); it names a folder and holds no
    secret. Before every write `queryPermission({ mode: 'readwrite' })` is
    asked; anything but `granted` shows the "Allow backups" button, which
    calls `requestPermission` from the tap.
  - *A run* (one at a time: a flag in the tab, the Web Lock
    `cha7-auto-backup` across tabs): due when no file was written yet, the
    day or week since the last one is up, the account's `backedUpAt` was
    cleared (its keys changed, so the last file no longer brings it back),
    or the last file is dated more than an hour in the future. It builds
    the same payload as a backup by hand, writes
    `cha7-auto-backup-<local date>.json` through `createWritable()` (the
    browser writes a temporary file and swaps it in on `close()`), lists
    the folder, deletes the automatic backup files beyond the newest 4
    (only names matching `cha7-auto-backup-YYYY-MM-DD.json`), then records
    the time and sets `backedUpAt`. A failure is recorded with its reason
    and tried again after an hour. A linked device still waiting for the
    account's keys waits with it. No network is involved: the browser
    writes a local file, and whatever syncs that folder uploads it.
- <a id="passkey-backup-protocol"></a>**Passkey backup, how it works.** Code:
  `web/src/lib/passkeycrypto.ts` (the crypto, pure), `passkey.ts` (the
  passkey calls, save, check, restore, the daily refresh), `webauthn.ts`
  (the PRF parts shared with the app lock), `restore.ts` (`applyRestored`,
  which a backup file uses too), `backup.ts` (`passkeyPayload`,
  `parsePasskeyPayload`), `shared/src/passkey.ts` (limits, what is
  signed), `worker/src/registry.ts` (`pk*`).
  - *The passkey:* WebAuthn, `rp.id` = the page's host (like the app
    lock's, so no `/.well-known/webauthn` file and no request to another
    address), discoverable (`residentKey: 'required'`: a blank device must
    find it), user verification required, no attachment asked for,
    attestation `none`, no AAGUID list. Its **PRF** extension is evaluated
    with the fixed input `cha7-passkey-backup-v1` (a blank device must be
    able to ask; the answer is still a secret per passkey). The 32 bytes it
    answers with are called *PRF* below.
  - *Keys* (HKDF-SHA256, salt = that same label):
    `id = HKDF(PRF, "id")` (16 bytes: where the server keeps the wrap),
    `kek = HKDF(PRF, "wrap")`, `dataKey = HKDF(seed, "data")`, and the
    passkey's **box keys**: an X25519 secret `HKDF(PRF, "box-x")` and an
    ML-KEM-768 key pair made from `HKDF(PRF, "box-m", 64 bytes)`. Their
    public halves (32 + 1184 bytes) are the passkey's *box*.
  - *What the server holds* (the registry; ciphertext only, sealed with
    XChaCha20-Poly1305 and a random 24-byte nonce):
    - per passkey, a **wrap**: `0x01 ‖ seal(kek, AD[id], seed)`, 73 bytes;
      and its **label**: `seal(dataKey, AD[account, id], {label, host,
      credential id, created, box})`, at most 2200 bytes (a credential id
      too long to fit is left out). `box`: the passkey's public box keys.
      They are inside the seal, so only a holder of the account key can
      name the keys a copy of the chain is made for;
    - per account, one **data** blob: `0x02 ‖ seal(dataKey, AD[account],
      json)`, at most 256 KB. The JSON is a backup's payload **without the
      seed and without messages**: name, membership certificate, admin
      flag, contacts and blocks, group chats, open invites, member names,
      and the chain of rotating keys as `fsFor`: one copy per saved
      passkey, by wrap id. From every chat's row the profile photo, the
      last message's text (and who sent it, its album) and the unread
      count are taken out.
    - *A copy of the chain* (`sealChainFor`, `openChainFor`): a one-time
      X25519 public key (32 bytes) ‖ an ML-KEM-768 ciphertext (1088
      bytes) ‖ `seal(key, AD[account, id], chain)`. `key` =
      HKDF(X25519 shared secret ‖ ML-KEM shared secret), bound to the
      account, the wrap id, the one-time key, and the hashes of the
      ciphertext and of the box. Both halves must be broken to open it
      (the same hybrid as for messages). Whoever has the account key but
      not the passkey opens the rest of the blob and not the chain.
    - *Passkeys from before 23.12.26* have no box keys in their label. As
      long as one of them is saved and was not used since, the blob also
      carries the chain once in the old way (`fs`, opened by `dataKey`
      alone), so that passkey still restores everything. "Check passkey"
      or a restore with it writes its box keys into the label
      (`pkput` again, same wrap); the next upload then has a copy for it
      and no `fs`. A device stops writing `fs` for good once it uploaded
      a blob without it. A blob with the first byte `0x01` (uploaded by
      an older app) is still opened.
    The first byte is the format; an unknown one is refused ("made by a
    newer cha7"). The associated data ties a wrap to its id and the data
    to its account.
  - *Saving* (`pkCreate`, `pkConfirm`, `pkSave`): the tap calls
    `navigator.credentials.create` first, with nothing awaited before it.
    Refused right there: a passkey that is not backup-eligible (the BE
    flag, 0x08 in the authenticator data) **and** made by the device
    itself (`authenticatorAttachment: 'platform'`), and one whose PRF is
    not enabled. If the PRF answer only comes on use (some platforms), a
    second tap asks for it (`credentials.get`). Then: upload the data
    (`pkdata`), store the wrap and label (`pkput`), fetch them back
    (`pkget`) and open wrap and data with the PRF in hand. The data is
    sealed for every passkey in the account's list (`pklist`, read just
    before) and the new one; if another device saved a passkey in that
    moment (412), the list is read again and the save tried up to three
    times. Only then is the backup on. If anything fails after the passkey was made, the wrap
    is removed again, the browser is asked to tell the password manager
    (`signalUnknownCredential`, where it exists), and the message says
    "Nothing was saved. Delete "cha7 backup" in your password manager."
  - *Restoring* (`pkRestore`): `credentials.get` with an empty allow list
    (the browser shows this address's passkeys) → PRF → `id` → `GET
    /api/pkget?id=` → open the wrap → the account key worked out from the
    seed must be the one the data is sealed for → open the data → open
    this passkey's copy of the chain (no copy and no chain in the old
    way: "This backup holds no keys for this passkey yet. Open cha7 on a
    device you still use, wait a minute, then try again.") → the
    same checks and cleaning as a backup file (`parsePayload`) → the
    restore path of a backup file (`applyRestored`). The app-lock passkey
    picked by mistake has no wrap under its id: "No cha7 backup for this
    passkey".
  - *The calls* ride the existing `/api/*` forwarder (no new Function):

    | Call | Who | What |
    |---|---|---|
    | `POST /api/pkdata?for=<ids>[&first=1]` | member, signed headers (`Cha7-From`, `Cha7-Ts`, `Cha7-Sig` over `cha7-pkdata-v2` + the server's key, the account key, `first`, time, SHA-256 of the body, `for`) | replaces the data blob. `for`: the wrap ids the blob has a copy of the chain for (1 to 9, sorted, joined by dots). Refused: no `for` (400), a saved passkey of the account that `for` does not name (412 "Your saved passkeys changed. Try again.": a device that has not heard of a passkey saved elsewhere reads the list again and uploads once more, so it never replaces the blob with one that passkey can't open), a time not later than the stored one (409: no replay of an old blob), over 256 KB (413), more than 20 a day (429), no saved passkey unless `first=1` (410: the app then turns the backup off on that device). Answers how many passkeys the account has. |
    | `POST /api/pkput {id, wrap, meta}` | member, signed like the admin actions (single-use nonce) | stores a wrap and its label (again for an id the account holds already: the label of an older passkey gets its box keys this way). Refused: no data blob yet (409), an id that holds another account (409), a 9th passkey (429). |
    | `GET /api/pkget?id=` | anyone (a restoring device has no account yet) | the wrap in the header `Cha7-Wrap`, the data blob as body, `Cache-Control: no-store`; 404 for an unknown id. At most 60 a minute for all callers together (429), counted in memory before any row is read. |
    | `POST /api/pkdel {id}` | member, signed | removes the caller's wrap; with the last one the data blob goes too (also for an id that was never stored: the clean-up of a save that failed halfway). |
    | `POST /api/pklist` | member, signed | the caller's wraps (id, label, time) and when the data was last replaced. |

    Removing a member or deleting an account deletes their wraps and data
    (`tombstone`). Storage: tables `pkwrap` and `pkdata` in the registry
    (schema 6).
  - *The daily refresh* (`runPasskeyRefresh`, started where automatic
    backups are: 20 seconds after the start, then every half hour while
    the app is open; one at a time, the Web Lock `cha7-passkey-refresh`):
    due when a day has passed since the last upload or look, or at once
    when the account's rotating keys were made anew. It reads the
    account's passkeys (`pklist`) when it does not know them yet or one
    still waits for its box keys, builds the data with a copy of the
    chain for each,
    and uploads it only if the SHA-256 of what is in it and whom it is
    sealed for (not of the sealed bytes: sealing is random) differs from
    the last upload's
    (the chain of rotating keys moves on daily, so on a device in daily
    use it usually does). What the device remembers is in the `kv` row
    `passkeyBackup` (sealed by the app lock like the rest): the number of
    passkeys, that hash, the times, and why the last refresh failed. A
    failure that passes by itself (offline, a busy server) is tried again
    after an hour and only told after a week; a refusal (no longer a
    member, too big) is told at once, in the card and by the reminder
    coming back.
  - *What the server learns:* that an account has a passkey backup, how
    many passkeys, the size of the data blob and when it changes, and the
    IP address a restore or check comes from. Not the seed, not a contact,
    not which password manager.
- **Not provided:** a new key agreed with the other side for every message
  and recovery after a theft (a full Double Ratchet: all devices of an
  account share one chain, and it runs forward from whatever a thief got),
  and deniability (envelopes are signed; see Known limits).

## Delivery

- <a id="hold"></a>**Hold-and-forward.** The inbox pushes the envelope live to the devices
  that are connected and holds the sender's request up to 1.5 s for their
  acks. Every device of the inbox acked → nothing is written. Otherwise it
  is stored **once**, in one row that also says which devices already have
  it, for the devices that are offline or didn't ack; only then does the
  sender get its 202, so nothing can be lost. So with a computer open and a
  phone off, the computer gets the message live, and the one stored row
  waits for the phone alone. (Before inbox schema v16 a message was only
  held when *every* device was connected and in front; with one device
  offline it was stored at once and every device's ack was a row of its
  own.) A device that connects during the hold (a new device,
  or a page reload: the live push went to the old socket and the new one
  connected before anything was stored) gets the stored copy sent to it. A
  socket that closes during the hold ends the wait for its device: the
  message is stored right away. A retry of a held message waits for the first copy's
  outcome instead of getting a quick 202: if the inbox is evicted mid-hold,
  both requests fail and the sender retries. With a device offline a send
  now takes as long as the connected device's ack (some tens of
  milliseconds); a connected device in front that never acks (a dead
  socket, a frozen phone) costs one send the full 1.5 s, and none after
  that (see lagging sockets below).
- **Away devices.** An app that goes to the background says `away` (a frozen
  phone keeps its socket but can't ack). An away device is pushed, and a
  message is held for it only 0.5 s: a hidden desktop tab acks within
  milliseconds and nothing is stored for it; a frozen phone doesn't, and
  the message is stored (so a frozen phone costs one message half a
  second, not every one: next point). Apps with
  background pop-ups on stay "here" and notify themselves.
- <a id="lag"></a>**Lagging sockets.** A socket that misses its wait is marked `lag`,
  whether it was hidden (0.5 s) or in front (1.5 s): an iPhone whose screen
  locks with cha7 open is often frozen before the page can say `away`, and
  its socket stays open, "in front", for a minute or two until the
  connection is found dead. Without the mark every message to that account
  would wait the full 1.5 s all that time. A lagging socket is not waited
  for: the message is stored at once (or as soon as the account's other
  devices acked) and the socket is sent the stored copy, with its sequence
  number, so a page that wakes up finds everything it missed in order and
  acks it like any stored message; if the socket was dead, the device gets
  the same rows on its next connect. A lagging device also counts as not
  in front for push, so the frozen phone gets its notification. The mark
  goes as soon as the socket sends anything: an ack, `here`, `away`, any
  other frame, or a keepalive `ping` (pings are answered without waking
  the inbox, so the inbox compares the time of the last answered ping with
  the time of the miss when the next message comes). From then on it is
  waited for again; if it is still silent that costs one more wait, once.
  The mark is per socket and lives in the socket's attachment (it survives
  hibernation), written only when it is set and when it is cleared. A late
  ack of the live copy and the ack of the stored copy count once (the
  second finds the device already on the row's list, or the row gone).
  The rule is `holdSet` in `shared/src/stored.ts`.
- **Stored messages** are keyed by a time-based sequence number. Each socket
  keeps a cursor, so a (re)connect reads only what it sends, and a message
  the app can't take yet doesn't hold up the ones behind it. Acks carry the
  sequence number, so an ack is a single-key operation: it adds the device
  to the row's list, or deletes the row when it was the last device missing.
- **Several devices (same key):** a message stays until every known device
  acked it. The row lists the devices that *have* it (`msgs.have`), never
  the ones that need it, so a device linked later, or an account restored
  on a new device, still gets everything that is waiting; a forgotten
  device's entry counts for nothing. Everything I do (send, read, edit, delete, contact change, a
  chat's timer, pin and archive, a "verified" mark) is
  copied to my own inbox as an encrypted `sync` envelope, sent as a `self`
  frame over the open socket and delivered to my other devices only.
- **Photos, audio and files for a device that missed them:** the server deletes a
  file once every device it knew about at the time has it, and device links
  and backups carry message text only. A device that lacks a file the server
  no longer has (a newly linked one, or one that came back later) shows
  "Get it from my other devices": it sends a `want` sync item; each of my
  devices that has the file uploads it again to my own inbox (same key and
  nonce, so the same encrypted chunks), counts itself done, and answers
  `ready`; the asking device then downloads it. If no device with the file is
  online, the ask waits on the server like any sync item and the file loads
  once one of them opens cha7. Requests are spent only on files someone taps.
- <a id="linking-a-device"></a>**Linking a device:** the old device encrypts the account, its chain of
  rotating keys, contacts and
  chat text with a fresh key and leaves it in a 10-minute "link drop" at the
  registry; the QR code holds the drop id and key, and the new device also
  needs a typed 8-character code (40 bits; the bundle key is scrypt, N =
  2^17, r = 8, p = 1, about 128 MB and a second or so on a phone, once per
  link on each device, over the QR's secret and the code). A drop can be downloaded **once**: a
  second start deletes it, so a copied link is useless after the real device
  has it, and a thief who is first makes the real device see "already used".
  Only the start (part 0) is one-shot. The other parts of that download stay
  for 2 minutes plus 1 minute per part (3 minutes for a 1 MB drop, 10 for
  8 MB; never past the drop's own 10 minutes) and can be asked for again, so
  a slow or broken download **goes on from the part it stopped at**. The new
  device keeps every part it got, still encrypted, in IndexedDB (kv `linkdl`,
  `linkdl:<i>`) and nothing in memory between tries: a mistyped code is
  tried against that copy (no second download), and after a network drop, a
  reload or a tab the phone threw away, opening the same link again carries
  on. The copy is deleted when linking worked, on "Use a different link",
  when the link turns out damaged or expired, when an account is made another
  way, and after an hour. The app tells the cases apart: "No connection" and
  a server error say to try again (the link still works), only a real 404
  says to make a new link. If part 0 was handed out but never arrived (the
  connection died in that very answer), the link is used up and a new one is
  needed.
  Pasting a device link clears the clipboard (other apps, keyboards and
  Universal Clipboard can read it), but only if the field was filled by a
  paste of exactly that link: anything else on the clipboard is left alone.
  The app can't purge the system's clipboard history or what a keyboard
  remembers. The code is never copied with the link. A
  member can
  have at most 2 waiting at once. The bundle is gzipped before it is
  encrypted (chat text shrinks about 4–6×) and unpacks to at most 256 MB. A
  browser without `CompressionStream` (iOS before 16.4) sends it as plain
  JSON; the new device tells the two apart by the gzip magic bytes (`1f 8b`)
  and reads both. A
  drop holds up to 8 MB: a longer history doesn't block linking, the newest
  messages that fit go along (none, if it comes to that) and the app says
  how many older ones stay on the old device (a backup carries all); only an
  account and contact list that don't fit on their own stop it. The new
  device deletes the drop only after it could read the bundle, so one it
  can't read (an outdated cached app) is still there for a retry. Re-sending a part (a retry or a
  replayed request) never extends the drop's 10 minutes. Contacts and
  messages from a link are checked and their keys and names cleaned exactly
  like a backup's; group chats travel the same way (the optional `groups`
  field, cleaned like a backup's). View-once messages travel without their
  content.
- **Contacts on the server:** the inbox knows each sender's state (accepted,
  blocked, stranger) to drop blocked senders and cap strangers (my own key,
  the notes chat, is never in that list).
  - *The strangers' counts* (table `strangers` in the inbox: sender,
    messages so far, `at` = when the last one came, `h` = the friend
    server it came through, empty for this server). At most 500 rows
    (`MAX_STRANGERS`), of which at most 100 with the same `h`
    (`MAX_STRANGERS_PER_SERVER`, `strangerRoom` in
    `shared/src/protocol.ts`): one friend server can't use up the list
    for everyone else. A row not written for 90 days
    (`STRANGER_KEEP_DAYS`) is deleted: by the inbox's cleanup alarm, and
    at once when the list is full and a new stranger writes. Such a
    sender starts over at the admin's "messages before acceptance". With
    that setting at 0 no stranger's message is taken, the first included.
    Inbox schema 19 added `at` and `h` (rows from before count as written
    on the day of the update, from this server).

  The full list
  each app sends on connect only fills in unknown entries; changes travel as
  single `contact` frames, so a stale device can't undo a newer block or
  unblock. A fourth state, `group`, is for members of my group chats who
  aren't my contacts: the inbox treats them like accepted (no stranger
  message or file limits). The app sends it in the list on connect (`group`)
  and as `contact` frames when a group's members change; `group` never
  replaces `accepted` or `blocked` on the server, and when no shared group
  is left the app sets the person back to stranger. The server learns from
  it that two members share some group, not which or with whom else.
- <a id="app-lock-protocol"></a>**App lock, how it works.** Code: `web/src/lib/lockcrypto.ts`
  (the crypto, no browser APIs), `web/src/lib/lock.svelte.ts` (the record,
  unlocking, the passkey, locking again), `web/src/lib/db.ts` (rows sealed on
  the way in and opened on the way out), `shared/src/lock.ts` (the requests),
  `handleLock` in `worker/src/inbox.ts`, `LockScreen.svelte`,
  `LockSettings.svelte`.
  - **Database key.** A random 32-byte key (DK) made when the lock is turned
    on. Every sealed thing is XChaCha20-Poly1305 with a random 24-byte nonce
    in front; the associated data is `cha7-db|<store>|<length>|<key of the
    row>`, so a sealed row can't be moved to another row or store.
  - **What is sealed** (the stores of the app's IndexedDB database):
    - `messages`: everything but `peer` (the chat: a contact's account key
      or a group id), `id`, `ts` (the time the chat is ordered by), `out`
      (mine or theirs), `status` (sent, delivered, read, …), on a
      disappearing message only, `exp` (when it goes), and on a message
      whose file is stored on this device, `mts` (its `ts` once more: the
      key of the old-media index), and on a starred message `star` (its `ts`
      again: the key of the starred index). Sealed: the
      text or caption, the quoted message, who wrote it in a group, mentions,
      reactions, when it was starred or unstarred, the file's key, name, size, type and preview, edit and
      delete marks, view-once state, the lines about a group or a
      timer, the message's timer, "removed from this device", the sender's
      clock.
    - `contacts` (contacts and groups): everything but `pub` (the account
      key or group id). Sealed: both names, accepted / blocked / request,
      the last message and its time, unread count, pin, archive and mute,
      the disappearing-messages timer, the "verified" mark, a group's name,
      members, owner and signatures.
    - `kv`: every value but the lock's own record (`lock`) and the list of
      old lock ids still to be removed from the server (`lockDrop`). Sealed:
      the account (seed, name, membership certificate), the chain of
      rotating keys and what is kept of contacts' keys, the outbox, drafts,
      scroll positions, settings, the device id, invite proofs, the admin's
      member names. The key names stay readable; some hold a chat's key
      (`draft:<chat>`, `scroll:<chat>`, a slot per contact).
    - `media`: each file's bytes and type, sealed in one piece; the file id
      stays readable.
    - `seen` (ids of messages already received, with a time) is not sealed:
      it holds ids and times only.
    `out` and `status` stay readable so that marking a long chat read, or
    counting its unread messages, doesn't have to open every row. `exp`
    stays readable so that the sweep for disappearing messages finds the
    rows that are due through an index, without opening any other row; so
    a locked device shows *that* a chat has messages on a timer and when
    they go, never what they say. `mts` is there for the same reason (the
    auto clean-up and the storage page walk an index of the rows that have
    a file here); it tells which messages have a stored file, which the
    `media` store shows anyway, and not its size, name or kind. `star` tells
    which messages are starred, nothing of what they say.
  - **Sealing happens in `db.ts`.** noble's cipher is synchronous, so a row
    is sealed or opened inside the IndexedDB transaction that writes or
    reads it; the rest of the app (search, gallery, export, backup, device
    link, import) calls the same functions as before and gets plain rows. A
    file is the one thing read outside a transaction first (a Blob can't be
    read inside one). With the lock off nothing is sealed and the rows are
    as they always were.
  - **Turning it on or off** goes over everything stored in pages of 200
    rows (files one at a time). Rows say by their shape whether they are
    sealed, and reads take both kinds, so it can stop anywhere: the lock's
    record carries a flag (`mig`: `on` or `off`) from before the first row
    changes until the last one is through, and the lock screen finishes the
    job after the next unlock. The data is gone over until a whole pass
    finds nothing left to do.
  - **Two keys open DK;** it is stored wrapped under each (the same cipher):
    - *PIN.* `P = scrypt(PIN, salt)` with N = 2^15, r = 8, p = 1 (about 32 MB
      and a fraction of a second on a phone), `proof = HKDF-SHA256(P,
      "cha7-lock-proof")`, `pinKey = HKDF(P, "cha7-lock-key")`. The account's
      inbox keeps, per lock id: 32 random bytes `S` it made itself, SHA-256
      of the proof, a count of wrong tries, and the hash of an unlock token
      (below). The wrapping key is
      `HKDF(pinKey || S, "cha7-lock-wrap")`. So the PIN alone (with a copy
      of the device's data) opens nothing: each guess has to go through the
      inbox, and the inbox counts.
    - *Biometric.* A WebAuthn passkey with the PRF extension (`rp.id` = the
      site's host name, user verification required, discoverable if the
      device offers it, the device's own authenticator where there is one).
      The wrapping key is `HKDF(PRF output, "cha7-lock-bio")`. The app
      checks at setup that the passkey really answers with a PRF value;
      some platforms only do on use, hence the second tap. Both passkey
      calls are made directly in the tap, as Safari requires.
  - **Requests:** `POST /inbox/<account key>/lock`, a small JSON body.
    - `set`, `panic`, `del` (a new record; set or clear the panic proof;
      remove a record) are signed by the account key over the inbox, the
      operation, every field, a timestamp and a single-use nonce. `set`
      answers with `S` and the record's first unlock token. A changed PIN is a new record with a new id, a
      new `S` and a new token (it names the record it replaces, whose panic proof is kept);
      the old record is deleted afterwards, and until the server confirmed
      that, its id waits in `lockDrop`. The id is listed there only after
      the new record is saved on the device (when the lock is removed: after
      the device's record is gone), and the record the device uses now is
      never deleted, whatever the list says. So there is no moment in which a
      crash leaves a device whose record and server half don't match.
    - `open` is not signed (the account key is sealed on that device): it
      names the lock id (random, 16 bytes, stored on the device) and shows
      the proof and the device's unlock token. The answer is always 200:
      `ok` with the secret and the next token; `wrong` with the
      tries left; `stale` with the tries left (not this record's token: the
      PIN was not looked at); `gone` (no such record, or its secret was deleted);
      `wiped` (the panic PIN; the app does not wipe for this answer, see
      below). A right PIN sets the count back to 0; the 10th wrong or stale try in a
      row deletes `S` for good. The row is read, compared (the proofs and
      the tokens, in constant time; every hash is made before the row is
      read) and written back with nothing awaited in between, so
      parallel guesses can't share one try. At most 12 tries a minute per
      lock id; an id nobody registered costs one row read and no write.
    - `ack` (not signed either) shows the token an `open` just handed out:
      the device has saved it. Answered 204 whatever happened.
  - <a id="lock-token"></a>**The unlock token** (the rule is one pure function,
    `lockOpenStep` in `shared/src/lock.ts`, tested in `scripts/lock-test.ts`).
    Why: without it the count started again after every right PIN, so
    someone with a copy of the device's data got up to 9 guesses between
    any two of the owner's unlocks, for as long as they liked. Now:
    - The inbox keeps, per record, the SHA-256 of two tokens (32 random
      bytes each, made by the inbox): `tok`, the one the device has
      confirmed it holds, and `next`, the one handed out with the last
      right PIN and not confirmed yet. The device keeps its token in the
      plain `lock` record, next to the other things the lock screen needs.
    - A PIN is **only looked at** for an `open` that shows `tok` or `next`.
      With the right PIN, the count goes to 0, a fresh token becomes
      `next` and is in the answer. The app saves it (waiting until it is on
      the disk, `durability: 'strict'`), then sends `ack`: `next` becomes
      `tok`, and the token before is dead. Showing `next` in a later `open`
      confirms it the same way, so a lost `ack` changes nothing.
    - Any other token, or none: `stale`. Nothing about the PIN is compared,
      so the answer is the same for the right PIN and a wrong one, and the
      try is counted: the count only ever goes up for such a request.
    - *The device loses the answer* (the page dies, the phone's battery
      does, between the inbox's answer and the save): it still holds the
      old token, which is still `tok`, because nothing was confirmed. The
      next unlock works and gets a new `next`. This is why the token turns
      only on confirmation, and not the moment a right PIN is seen ("accept
      the previous token once" would do the same for the device, but would
      also take that token once from a stale copy, with the count set back).
    - *What a stale copy can still do.* A copy made **after** the owner's
      last PIN unlock holds the current token: until the owner's next PIN
      unlock it is the device, as far as the inbox can tell, and has what
      is left of the 10 tries. A copy from **before** the last confirmed
      unlock gets `stale` for everything. In between there is one narrow
      case: the owner unlocked but the `ack` didn't arrive (no later
      request either); then the token before still counts until the next
      PIN unlock or `ack`, exactly as for the crash above. The inbox can't
      tell those two apart, and the copy still needs the PIN.
    - *Two tabs.* The app reads the token from storage right before each
      try (not from the page's memory), makes one try at a time across tabs
      (the Web Locks API, where the browser has it), and when it saves the
      lock record for any other reason it keeps the token that is stored,
      never the one in memory.
    - *Biometric unlock* doesn't touch the token (it makes no request), so
      a device opened only by fingerprint keeps one token for a long time.
    - *The panic PIN* is compared for every `open`, with any token or none:
      it only ever deletes, and the device may be a copy that fell behind.
    - *Records from before* (inbox schema below 14) have no token: an
      `open` without one is taken until the first right PIN hands one out
      and it is confirmed. From then on that record needs it.
  - **Panic PIN.** Its proof (same salt, so one slow hash covers both) is a
    second hash on the lock record. When it matches, the inbox deletes the
    record and forgets the device exactly as the `unlink` frame does (queue
    dropped, sockets closed, the device id remembered as gone; without a
    signed statement, which only the unlocked account key could make), then answers
    `wiped`. The device keeps a second slow hash of the panic PIN with its
    own salt, and that match alone makes the app delete its database and
    caches and load the start page: so the wipe happens without a network
    too, and never because the server said `wiped`. An open request is not
    signed, so the answer proves nothing; `wiped` for a PIN the device
    doesn't know as its panic PIN is shown like `gone` and deletes nothing.
  - **Server table** (inbox schema v12; `tok` and `next` since v14): `locks (id, device, s, proof, panic,
    tries, at, tok, next)`, at most 16 rows per inbox. Forgetting a device deletes its
    rows; a device that just wasn't seen for 30 days keeps them (it may
    still come back and unlock).
  - **Locking** is a page reload: the key exists only in the page's memory,
    so after it there is nothing left to forget. Auto-lock compares the time
    the page went to the background with the chosen limit, by a timer and
    again when the page comes back (phones freeze hidden pages). A
    BroadcastChannel reloads the other tabs when one locks by hand, wipes,
    or turns the lock on or off.
  - **Headers:** nothing changed. Passkey calls are allowed for the page's
    own origin by default (`publickey-credentials-get` / `-create`), and the
    lock's requests go to the same origin (`connect-src 'self'`).
- <a id="web-push"></a>**Web Push:** one subscription per device, only real push services allowed.
  Real messages wake devices that are closed, away (also when the hidden app
  took the message and nothing had to be stored), or
  didn't ack a live delivery (at most once every 15 s). A hidden app that
  took a live message in a [muted](#mute) chat marks its ack (`q: 1` on the
  key), and that device isn't pushed for it. The mark goes out only while the
  app is hidden with pop-ups off; from it the server learns that this one
  message (whose sender it knows) was muted there, not in which chat, and
  stores nothing. A call, or a group message that mentions me, is never
  marked. An app that is closed or asleep can't answer in time, so there the
  push comes. It says only "a message". VAPID (ES256): public key in `wrangler.jsonc`, private key in the
  secret `VAPID_PRIVATE_JWK`. iPhone: installed app only (iOS 16.4+).
  - <a id="push-contact"></a>*The contact the push services see (`sub`)* is
    the app address the device subscribed from (`shared/src/origin.ts`
    `pushContact`).
    - The inbox knows it from the socket (its checked Origin) and keeps it
      in the subscription's own row (`push.origin`), in the same write that
      stores the subscription. No extra row is written, and none per
      message.
    - A subscription from before this (no address in its row): the first
      `https` entry of `ALLOWED_ORIGINS` is used. Its row gets the address
      the next time that device connects: one row written per device, once.
    - Neither: the push names no contact. No instance ever names another
      instance's address (the fixed `https://cha7.pages.dev` is gone).
  - *A push says one of three things:* `{"t":"msg"}` for a message,
    `{"t":"call"}` for a call that rings (see
    [Ringing when the app is closed](#call-ring)), or `{"t":"over"}` when it
    [no longer does](#call-over), and nothing else. Until
    December 2026 a message's push was empty; it has these 11 bytes because
    the push library of the [Android app](#android-app) drops an empty one.
    They are encrypted for the device as RFC 8291 says
    (`worker/src/webpush.ts`, WebCrypto only): a one-time P-256 key and a
    random 16-byte salt per push; ECDH with the subscription's public key
    (`p256dh`); HKDF-SHA256 with the subscription's auth secret and then
    the salt gives a 16-byte key and a 12-byte nonce; AES-128-GCM over the
    text plus the one-byte record delimiter; in front, the `aes128gcm`
    header (salt, record size 4096, the one-time public key). One record,
    no padding. Sent with `Content-Encoding: aes128gcm` and `Urgency: high`;
    a call and its end with `TTL: 60` and `Topic: cha7-call`, a message with a TTL of a
    day and `Topic: cha7-new`. The unit test
    (`scripts/webpush-test.ts`) checks the output against the example in
    the RFC, byte for byte. For this the inbox now keeps each
    subscription's `p256dh` and `auth` next to the endpoint (the `push`
    frame carries them; inbox schema v14). They are no secret from the
    server's side: they only let it encrypt *to* that browser. A device
    whose keys the inbox doesn't have, or whose keys are no good, gets an
    empty push instead, shown as "New message". The push service can't read
    the payload, but it sees its size and its headers: it can tell "a call" from "a message".
  - *Errors are logged:* a push the service doesn't accept is logged with
    the service's host and status (never the endpoint), visible with
    `wrangler tail`; a subscription the service calls gone (404 / 410) is
    removed.
  - *Test notification* (Settings › Notifications): the app sends a
    `pushtest` frame; 5 s later (time to leave the app: one in front shows
    nothing) the inbox pushes to every device of the account with push set
    up and answers with each service's status, shown per device in plain
    words (sent, subscription gone, key refused, service unreachable…). At
    most twice a minute.
  - *Chromium browsers* (Chrome, Brave, Edge, Opera) deliver pushes through
    Google's service; on a computer only while the browser runs (Windows:
    "Continue running background apps"). Brave on a computer needs
    brave://settings/privacy › "Use Google services for push messaging" on,
    then a restart. Brave on Android has no such switch and can't receive
    web push: the app says so and suggests Chrome or Firefox on that phone
    (Brave still shows pop-ups while cha7 is open).
  - *Android with Brave:* install cha7 from **Chrome**, **Samsung Internet**
    or **Firefox** instead (menu › Install app / Add to Home screen) to get
    notifications. Chrome and Samsung Internet wake the phone through
    Google's push service, Firefox through Mozilla's. There is
    also a test version of an [Android app](#android-app) that needs neither.
  - *Mac:* **Safari › File › Add to Dock** (macOS 14 Sonoma or newer), or
    **Install** in Chrome, Edge or Brave's address bar. Either gives cha7
    its own window, Dock icon and notifications, and updates with every
    deploy. No native Mac app is planned: a WebKit wrapper gets no web push
    or passkeys without Apple's own push service, signing and a paid
    developer account.
- **Retention:** undelivered messages and files are deleted after 30 days,
  devices not seen for 30 days are forgotten (both adjustable by the admin;
  retention 1 to 30 days). The inbox's `hello` frame tells the app the
  retention in force (`keep`, in ms, next to `maxFile`), so what the app
  says about waiting files matches the server.
  - *When it runs:* each inbox's alarm, at most once a day, at the date
    its oldest stored item expires. When the admin saves the server
    settings, every inbox's cleanup runs within a minute
    (`configChanged`), so a shorter retention or a shorter "forget a device
    after" counts at once. Before (until December 2026) the alarm kept the
    date the old, longer setting gave: lowering retention from 30 to 15
    days left 19-day-old items for up to another 11 days. Saving the
    settings again (unchanged is fine) starts the cleanup now.
- **Server responses** carry `X-Content-Type-Options: nosniff` and a
  sandboxing CSP, so nothing the server returns can run as a page.
- **Duplicates:** a retry while the first copy is in flight, or stored during
  the same wake, is answered 202 and dropped. A retry of a message written
  before the inbox last woke (its answer got lost, then the inbox slept) is
  looked up among the stored messages from its timestamp on (minus the
  10-minute clock allowance), so it is stored only once. The lookup reads at
  most 50 rows and runs only for my own devices and accepted contacts, so
  nobody can make it scan the backlog and use up the inbox's daily reads
  (and what it reads counts toward that sender's own daily budget).
  Messages written more than 10 minutes after the inbox last woke skip it
  (not simply "new messages", as this said before: an inbox that has just
  woken looks for every message of its first 10 minutes). A missed
  duplicate is harmless (the app drops it).
- **Rate limits** are counted in memory and saved at a few checkpoints
  (half, three quarters, full), so an inbox that sleeps between messages
  doesn't forget a busy sender.
- **Limits per inbox:** 60 messages a minute per sender (429), 1,000 stored
  per sender that **no device of the owner has received yet**, and 10,000
  stored in total (507 "inbox full": the sender's app says "Their inbox is
  full: 1,000 of your messages are waiting for them to open cha7"). The
  outbox retries later and keeps sending to others. A message one device has
  received but another hasn't (an old device the owner never opens again
  keeps it for up to 30 days) doesn't count toward the sender's 1,000, so a
  forgotten device can't block a long chat. 30 WebSocket connects a minute,
  counted only after the signature check, so connects without the key can't
  lock the owner out. And a daily budget of SQL rows per sender (429 with a
  reason once it is used up; see
  [the Free plan](#staying-within-the-cloudflare-free-plan)).
- **Stored counts:** exact while an inbox holds fewer than 100 messages;
  above that the total and the per-sender "waiting" counts are kept in the
  inbox's KV and adjusted on every store, first delivery and delete (the
  count is loaded first, also right after the inbox wakes: skipping that let
  the counts drift upward until a sender was refused). Bulk deletes forget
  them and they are counted again.

## <a id="federation"></a>Federation: chats between two servers

Step 1 (text) **live since 15.12.26**; step 2 (files, calls, push) **live since
16.12.26**; step 3 (groups) and step 4 (moves, hardening) **live since 16.12.26**. A
member of my server and a member of a friend's cha7 server chat as if they
were on one server, 1:1 and in groups. Both admins must have added the
other server first.

**What crosses, and what does not**

- Crosses (`FED_PAYLOADS` in `shared/src/fed.ts`):
  - 1:1 text, edits, deletes, reactions, replies, delivered and read
    receipts, the disappearing-messages timer, locations, pins, shared
    contact cards (step 1);
  - photos, videos, files, voice messages and profile photos (step 2, see
    "Files between servers");
  - calls and P2P chats (step 2): only their setup crosses, inside normal
    envelopes; the call itself goes device to device, and each side gets
    relay (TURN) credentials from its **own** server;
  - push: a message wakes the other person's devices; a call's offer from
    an accepted contact rings ("Incoming call"), from anyone else it does
    not.
  - groups and group calls (step 3, see "Groups across servers");
- Does not cross yet:
  - Nearby;
  - the command line (`cha7 send` writes only inside its own server).
- The chat header shows "on friend.example.org"; the app refuses what
  does not cross before anything is uploaded.
- Encryption is the same as inside one server: end to end, between the two
  people's devices. Neither server can read a message.

**Contact links name the server**

- My contact link is now `https://my.server/#c=<key>.<name>&h=my.server`.
- Add contact takes the full link, the part from `#` on, or a bare key
  (`parseContactLink`):
  - `&h=` names another server than mine: the contact lives there;
  - no `&h=` (an older link): the address the link points at counts;
  - a link that names one server and points at another is refused;
  - a bare key: a contact on my server.
- A friend's link opened in a browser opens **their** server's app. Paste it
  into Add contact in my own app.
- The server is fixed when the contact is added (`home` on the contact row,
  synced to my other devices). From then on:
  - my app writes to them only through that server;
  - a message that claims to be from them but came through another server
    (or from my own) is dropped;
  - a person who moves to another server is a new contact.
- Adding someone on another server asks my server first: is that server on
  the admin's list, and does it answer? If not, the contact is not added and
  the reason is shown.
- An invite link carries no server: an invite is always for this server.

**How a message travels**

1. My app talks only to my own server, as always (`connect-src 'self'`
   stays). A send or a key lookup for someone on another server carries the
   header `Cha7-Home: friend.example.org`.
2. My server's Worker (`worker/src/fed.ts`, `fedOutbound`):
   - checks my membership certificate with its own key;
   - checks from its memory: am I still a member, is that server on the
     list and usable, am I under my limit (see "What the Worker
     remembers" below: the registry is not asked per message);
   - signs the request with the server key and passes it on to
     `https://friend.example.org/inbox/<their key>/send` (or `/key`). No
     queue, no retry: the app's outbox tries again.
3. The friend's Worker (`fedInbound`) takes it only if:
   - the server signature is valid for **its own address**, this path, this
     body, this time (5 minutes either way);
   - the signing key is on its admin's list, not paused, the same key as
     when it was added;
   - both servers speak the same protocol version;
   - my certificate is signed by my server's pinned key (a server speaks
     only for its own members);
   - every envelope is from me and for that inbox.

   Before that, **my own server** checks my signature on every envelope
   it passes on (`fedOutbound`): what leaves under my server's key in a
   member's name, that member signed, and each envelope is for the inbox
   in the address. One that does not check: 400, and the friend server
   hears nothing. Cost: up to 16 Ed25519 checks per request (one per
   envelope of a batch), about 0.1 to 0.25 ms each (measured with Node's
   WebCrypto on envelopes of 2 to 64 KB), so under 4 ms for a full batch
   of the largest envelopes and about 0.15 ms for one message. They run
   after the member's per-minute count, so a flood is cut off first. A
   scheduled message handed over by the member's own inbox
   (`fedSendHeld`) was checked there when it was taken.
4. The friend's inbox gets it by RPC (`fedSend`, `fedKey`), which nothing
   outside the Worker can call. It goes through everything a local send
   goes through (my signature, blocked, strangers, rate limits, full inbox)
   except the local membership check.
5. The inbox marks the envelope with the server it came through (`h`). The
   mark is added by the receiving server from its own list. A sender or a
   server can't set it: an envelope that arrives with an `h` is refused.
6. The answer goes back the same way.

Headers between servers:

| Header | What |
|--------|------|
| `Cha7-Server` | the sending server's public key |
| `Cha7-Server-Ts` | the time, ms |
| `Cha7-Server-V` | its protocol version |
| `Cha7-Server-Sig` | its signature over (`cha7-fed-v1`, key, receiving host, method, path, time, SHA-256 of the body, member key, member certificate) |
| `Cha7-From` | the member's key |
| `Cha7-Member` | the member's certificate (signed by the sending server) |
| `Cha7-Fed` | in a refusal: the reason |

- `GET /api/peer`, signed the same way: "do you take my requests?" 204 or a
  refusal. Used when a server is added and by "Check now". Answered only to
  a server about itself: nobody learns who else is on a list.
- No new path runs Worker code: `/api/*` and `/inbox/*` as before. Button
  servers need no config change.

**What the Worker remembers** (so a message between servers costs what a
local one costs)

- The Worker keeps in its memory, per Worker instance, for **5 minutes**
  (`FED_KEEP_MS`):
  - the admin's whole list (at most 10 servers: address, pinned key,
    paused, state);
  - for each member who wrote to another server: member or not (at most
    2,000 keys, yes and no alike).
- Within those 5 minutes no message asks the registry. After them the next
  message asks once (1 registry request) and the 5 minutes start again.
- Why 5 minutes and not 1: on a small server messages come minutes apart,
  so with 1 minute nearly every message would still ask. 5 minutes is also
  the longest a pause or removal waits on another Worker instance.
- **The admin's own change applies at once** on the Worker instance that
  handled it: after an accepted `/api/fed` action (add, pause, resume,
  remove, check) that instance forgets the list; after a member is removed
  or deletes their account it forgets the members.
  - Other instances (Cloudflare may run several, in other places) follow
    within 5 minutes at most.
  - A request that was not accepted (not signed by the admin) makes
    nothing forget.
- **A server that is not on the list can't make the Worker ask the
  registry.** The whole list is remembered, so "not on it" is answered from
  memory. One exception, bounded: if the copy is older than 1 minute
  (`FED_MISS_MS`) an unknown server triggers one fresh read, so a server
  added a moment ago on another instance works within a minute. Junk can
  cause at most 1 registry request a minute per instance.
- A removed member can still write to other servers for up to 5 minutes
  through an instance that remembers them (inside the server a removal
  applies at once, as before).
- Nothing is stored for this: no row, no timer, no alarm. A new Worker
  instance starts empty and asks once.
- The Federation card (`/api/fed`) and its checks always go to the
  registry. `GET /api/peer` is answered from the Worker's memory.

**Refusals, as the member reads them** (`fedReasonText`)

| `Cha7-Fed` | Status | Meaning | The message |
|-----------|--------|---------|-------------|
| `untrusted` | 403 | not on my admin's list | fails, with the reason |
| `removed` | 403 | my admin removed that server (step 4: the row is remembered, so the reason is right) | fails |
| `refused` | 403 | the other server does not take my server's requests (not added there, paused there, or my server's key changed) | fails |
| `key` | 403 | the other server's key changed; my admin must compare again | fails |
| `unsupported` | 403 | something that does not cross (a download from another server, shared group media sent the old way) | fails |
| `paused` | 503 | my admin paused that server | waits in the outbox |
| `behind` | 503 | the other server runs an older version: its admin has to update | waits |
| `ahead` | 503 | my server runs an older version: my admin has to update | waits |
| `down` | 502 | no answer | waits |
| `unsigned` | 502 | the right server answered, but its signature was taken off on the way (a proxy): it says it signs (`fed` in `/api/instance`) | fails |
| `busy` | 429 | over a per-minute limit | waits |

**Files between servers** (step 2)

- A file lies **once**, in the recipient's inbox on the recipient's
  server, exactly as inside one server. The sender's app uploads each
  chunk to its own server with `Cha7-Home`; the sender's server checks the
  member (certificate and their signature on the chunk) and passes the
  chunk on, signed, to `PUT /inbox/<key>/blob/<id>/<n>?n=<total>` on the
  friend's server. The recipient downloads from their own server as
  always. Nothing is stored on the sender's server.
- The friend's server checks the server signature (which covers the
  query, so `?n=` cannot be changed on the way) and the member's
  certificate, then the inbox runs everything a local upload goes through
  (the member's own signature on the chunk, blocked senders, the admin's
  file-size limit, 50 MB waiting per sender), except this server's own
  membership check.
- Only an **accepted** contact on another server may send files. Someone
  not accepted there gets no file budget: the chunk is answered 202 and
  dropped, so they learn nothing.
- Group media (a file with several readers) never crosses: `unsupported`.
- Limits per friend server, counted in memory like the others: 300 chunks
  a minute (per Worker instance), 80 chunks a minute and 300 MB a day per
  inbox, 200 chunks a minute passed on per member of mine. A chunk (up to
  1.5 MB) may take 20 seconds to pass on.

| One file chunk | Worker requests | Durable Object requests | Rows written |
|---|---|---|---|
| Inside one server | 1 | 1 (inbox) | 1 |
| My server (sending) | 1 | 0 | 0 |
| The friend's server (receiving) | 1 | 1 (inbox) | 1 |

**Every answer is signed** (step 2)

- The friend's server signs its answer: its key, the signature of the
  request it answers, and the status (`fedAnswerBytes`, header
  `Cha7-Server-Sig`). My server checks it with the key its admin pinned.
- **Only an answer to a request that checked.** A server puts its
  signature on an answer only after the request's own signature checked
  (the pinned key, the address, the method and path, the body's hash, the
  member). Anything else (a server not on the list, a signature that
  does not fit, a body other than the signed one) is answered without
  one. A request that is signed right and refused for another reason (a
  clock too far off, a paused server, a version) still gets a signed
  answer, so the asking server can tell a refusal from a changed answer
  (`fedCheck`, `signAnswer` in `worker/src/fed.ts`).
- An answer that does not check (no signature, another key, or no answer)
  makes my server ask that server who it is (`/api/instance`), at most
  once a minute (`FedSuspects`, in memory):
  - it shows **another key**: the registry marks the row "key changed"
    (1 request, 1 row, once), the member gets `key`, and nothing more is
    passed on until the admin compares the new fingerprint. The card shows
    it without anyone pressing "Check now";
  - the **same key** but the answer was unsigned: `behind` (an older cha7
    there; the message waits in the outbox);
  - **no answer**: `down`, and for a minute nothing is passed on to it at
    all (the message waits).
- So a machine that took over a friend server's address gets at most one
  request, and a key change is noticed on the first message, from both
  sides.

**Groups across servers** (step 3)

- A group may have members on several trusted servers. The owner's signed
  group state then lists, for each member, **the key of their server**
  (`homes`, part of what the owner signs). Keys, not addresses, so a server
  that moves doesn't break a group. A group whose members are all on one
  server has no `homes` and is signed exactly as before.
- The state also carries the servers' addresses (`hosts`, unsigned, for
  display and to reach them): a member who is nobody's contact is reached
  by their server's key.
- Fan-out is unchanged: the sender's app writes one envelope per member;
  for a member on another server it goes through my server to theirs, one
  hop. Every member's server must trust every other member's server, else
  those copies fail with `untrusted`.
- Group media: members on my server read the shared upload as before; each
  member on another server gets their own copy, uploaded through the
  step-2 chunk path. A file with readers never crosses as such.
- A member of my group on another server may send me files (the inbox gives
  a remote sender in state `group` a file budget, like an accepted
  contact).
- Group calls (up to 4) cross like 1:1 calls: only their setup crosses,
  each side gets relay credentials from its own server.
- The per-friend-server limits count each forwarded copy, and every
  member's receipts come back as requests too. So the limit per inbox has
  two tiers (see Limits): people the owner knows (accepted contacts, group
  members) get 300 a minute and 10,000 a day from one friend server, enough
  for a busy group; strangers keep 30 a minute and 500 a day. A request
  between servers carries one copy: a batch of copies for several inboxes
  would save only about a quarter of the Worker requests (receipts can't be
  batched) for a new format on both sides, so it is not built.
- `PROTOCOL_VERSION` stays 5: an app that was not updated drops a state
  with `homes`, and an inbox that was not updated drops a remote group
  member's file with 202. Both servers and their apps must update.

**A server moves** (step 4)

- A server is known by its key; its address only finds it. When it moves
  (for example from `workers.dev` to its own domain), its admin presses
  **"Tell them this address"** in the Federation card (`announce`): my
  server sends every server on its list a signed `POST /api/peer`, body
  `{"at":"<new address>"}`.
- The friend's server takes it only from a server on its list (signed by
  the pinned key), then asks the new address who it is (`/api/instance`,
  with a fresh value): only if the **same key** answers there does it
  change the row (registry: 1 row, once). The old address goes to `was`
  (at most 3). An address another server on the list has, an address
  where another key or nothing answers, or a move by a key on no list is
  refused (409 or 403). At most 2 moves a minute per server.
- So the old address can't take over anything: it has no key. A replayed
  announcement fails the check at the new address.
- A friend's admin who types the new address by hand gets "the same server
  as <old address>" from the probe, and "add" moves the row.
- Members follow by themselves:
  - my server finds a contact's server by its key first (`Cha7-Home-Key`),
    then by address, then by an address it had (`fedResolve`);
  - my server's answers tell the app the server's address and key now
    (`Cha7-Home`, `Cha7-Home-Key`), and the app updates every contact on
    that server;
  - a message from a moved server carries its earlier addresses (`hw`), so
    a contact kept under an old address is still taken
    (`homeMatches(..., was)`).
- Cost per message unchanged.

**Hardening** (step 4)

- **A removed server is remembered** (the newest 10, as `gone` rows in the
  same stored value): a member writing there is told `removed`, not
  `untrusted`. Adding it again forgets the row.
- **A signature taken off on the way:** `/api/instance` says (unsigned)
  which federation step the server runs (`fed: 4`). An answer without a
  signature from a server that says it signs is `unsigned` (502, not
  retried): something between the servers took it off. From a server that
  says nothing it is `behind` (an older cha7).
- **The daily limits per inbox** (500 requests, 100 MB from one friend
  server) are kept in memory; once a server goes over, that is written to
  the inbox's existing gate list (1 write per server per day, only on
  abuse), so a sleeping inbox doesn't forget it. Counts below the limit
  still start again when the inbox sleeps (counting them exactly would
  cost rows).
- **The per-Worker-instance limits** stay per instance: counting them
  exactly would cost a Durable Object request per message. The per-inbox
  limits are exact.
- **A shared contact card names the person's server** (`ch`, `chk`) when
  they live on another server than the sender, so "Add" from a card puts
  them on the right server.

**Trust: the Federation card** (Settings › Admin, `Federation.svelte`)

- Shows this server's address and key fingerprint (20 hex characters).
- Add a server:
  1. type its address; my server asks it who it is (`/api/instance`);
  2. the card shows its fingerprint. Ask its admin to read theirs to you,
     not over cha7;
  3. "It is the same: add". The key is pinned.
- The other admin does the same with my server. **One-sided trust carries
  nothing**, in either direction.
- Per server: connected / added, not confirmed / the other side has not
  added you / paused / key changed / another version (and which side is
  behind); online and build day from its static `/version.json`.
- Check now, Pause / Resume, Remove (Remove asks once more: **Yes, remove** / **Keep**).
- At most 10 servers. One server, one row: the same key under a second
  address is refused. This server itself is refused.
- Nothing runs on a timer. Opening the card reads each server's
  `/version.json` (a static file: free for them).
- The list is one stored value in the registry (`fed`). It is written only
  when the admin changes it or a check finds another state.
- **A changed key** (`CERT_KEY` replaced, or another machine answering at
  that address): what that server signs is refused at once, and since
  step 2 my server notices it on the first message it passes on too (its
  answer no longer checks). The card says "key changed" and my members'
  messages to it fail. Fix: remove, compare the new fingerprint, add again.
- **Not removed with a server:** contacts that live there stay in members'
  lists; their messages fail with "isn't trusted by your admin".

**What each server learns**

- My server: which of my members writes to which key on which server, and
  when. Never the text. (Inside one server it learns the same about two
  members.)
- The friend's server: my member's key, my server's address, the time and
  size. Never my member's IP address, device, or push details.
- A third party: nothing new. `/api/instance` and `/version.json` are as
  before; the list of trusted servers is never shown to anyone but the
  admin.

**Limits** (on top of the per-sender ones)

| Limit | Value | Counted |
|-------|-------|---------|
| requests from one friend server | 600 a minute | the Worker, in memory, per Worker instance |
| requests from one friend server to one inbox, from people the owner knows (accepted, group members; their own signature checked) | 300 a minute, 10,000 a day | that inbox, in memory |
| requests from one friend server to one inbox, from anyone else (strangers, blocked, junk in someone's name) | 30 a minute, 500 a day | that inbox, in memory |
| requests passed on for one of my members | 300 a minute | the Worker, in memory, per Worker instance |
| strangers | the receiver's own setting (10 messages by default), no files | the inbox, as for local strangers |
| file chunks from one friend server | 300 a minute | the Worker, in memory, per Worker instance |
| file chunks from one friend server to one inbox | 80 a minute, 300 MB a day | that inbox, in memory |
| file chunks passed on for one of my members | 200 a minute | the Worker, in memory, per Worker instance |
| a file chunk to another server | 20 seconds | |
| a call to another server | 8 seconds, no redirects | |

- Counted in memory; no row is written for a limit.
  - The two Worker limits are per Worker instance: with several instances
    a server could get a multiple of 600 a minute past the Worker. The
    per-inbox limits are exact (one inbox, one Durable Object). The Worker
    limits only keep a flood from waking inboxes: a request refused there
    has already cost its Worker request.
  - Which tier a request to an inbox counts against: the inbox decides
    after checking the envelopes' signatures, from the contact row a send
    reads anyway. Nothing validly signed by the sender: the strangers'
    tier, and no row is read. A known sender is remembered for the wake
    (so someone un-accepted stays in the wide tier until the inbox sleeps).
  - Since this split, a stranger from a server already over the strangers'
    tier costs one row read before the 429 (it was none).
- **A friend server that turns hostile can still spend my daily Worker
  requests** until I pause or remove it (and up to 5 minutes longer on
  other Worker instances). A request refused for the per-minute limit, a
  pause or a bad signature costs 1 Worker request and no Durable Object. A
  firewall rule on an own domain stops it for free.
- A request from a server that is not on the list: 1 Worker request, no
  Durable Object (at most 1 registry request a minute, see above).

**Cost of one message between servers**

| | Worker requests | Durable Object requests | Rows written |
|---|---|---|---|
| The same message inside one server | 1 | 1 (inbox) | 0 if delivered live, else 1 |
| My server (sending) | 1 | 0 | 0 |
| The friend's server (receiving) | 1 | 1 (inbox) | 0 if delivered live, else 1 |

- Receiving costs exactly what a local message costs. Sending costs less:
  the inbox is on the other server.
- On top, per Worker instance: 1 registry request (1 row read) when its 5
  minutes are over or it is new, and on the sending side 1 per member and
  5 minutes. A chat with a message every 10 minutes pays it for every
  message; a busy chat nearly never.
- Not measured on Cloudflare: how many Worker instances run at once, and
  how long one lives, decides how often the list is read again.
- A key lookup costs the same as a message. The app asks when it needs
  the other person's current key.
- The fetch to the other server is a subrequest: not counted as a request
  on my account.
- **A server that does not federate pays nothing:** no request, no row, no
  timer. The check "is this a request between servers?" is two header
  lookups.

**Versions**

- Both servers must speak the same `PROTOCOL_VERSION`. A mismatch is told
  apart: `behind` (their admin has to update) or `ahead` (mine has to).
- Every envelope format change cuts federation until both admins have
  updated. Messages wait in the outbox meanwhile (503).
- A button server updates when its owner runs the "Update cha7" workflow.

**Local development and tests**

- `http://` and a loopback address (`127.0.0.1:8802`) are taken as a server
  only with `DEV_MODE=1`. Otherwise only `https://` and a real host name
  (no bare IP address).
- `npm run test:fed` (`scripts/fed-test.ts`): addresses, links, the list's
  rules, the signed request (with its query), the signed answer, the
  limits' counter (also by bytes), what the Worker remembers, the servers
  whose answer could not be checked, what crosses, versions, the mark;
  moves, earlier addresses, removed servers, contact cards with a server,
  group states with servers.
- `npm run smoke:fed` (`scripts/fed-smoke.ts`): starts two local servers
  (8801, 8802) with their own data and keys, plus a made-up third server
  inside the script (8803), and stops them. Trust both ways, text and
  receipts both ways, files both ways (a two-chunk file, byte for byte;
  nothing kept on the sender's server; none from someone not accepted; a
  forged chunk; group media), pause, remove, key change (also a real
  restart with another `CERT_KEY`, and noticed from the sending side),
  answers unsigned, signed by another key or missing (and "unsigned" vs
  "behind"), a server that moves (and the moves that are refused), a
  removed server, a group member's file, versions, strangers, the three
  per-minute limits. About four minutes. Needs `npm run build` first.

**Known limits**

- Not tested on two real servers on Cloudflare yet (only two local ones):
  the CPU a 1.5 MB chunk costs (its hash and three signatures) on the Free
  plan, a chunk over a slow link within 20 seconds, and a call between
  servers with real devices.
- A step-2 server sending to a step-1 server gets `behind` (that server's
  answers are unsigned), although the message was delivered; the app's
  retry is then dropped as a duplicate. Both servers should update.
- A proxy that strips the answer's signature header makes my server see
  `behind`.
- The file limits per minute are per Worker instance, like the others.
- Steps 3 and 4 are tested with two local servers only: a move between real
  addresses, a group across real servers, a group call across servers.
- A command-line bot in a group across servers sends nothing to the
  members on other servers.
- The per-day limit per inbox is in memory: it starts again when the inbox
  sleeps.
- The public list of servers (the `listed` flag) is not built.
- Nothing tells my members when a server is removed.

## Media

- **Photos** are shrunk to 1600 px and re-encoded on the device (metadata such
  as GPS dropped). **Animated GIFs** are the exception: re-encoding keeps
  one frame, so a GIF with more than one picture is sent as the file it is
  (`image/gif`, now one of the photo types), full size, within the size
  limit. What makes a file a GIF is its first six bytes (`GIF87a` /
  `GIF89a`), not its name or type; the app then walks its blocks
  (`readGif` in `web/src/lib/media.ts`) and sends only the picture data:
  **comments, plain-text blocks and application blocks other than the loop
  count (XMP and other editor data) are stripped, and anything after the
  end marker is dropped**; frames, colours and timing go byte for byte. A
  GIF's pictures themselves carry no GPS or camera data. A GIF the reader
  can't follow to its end marker, one with a single picture, or one wider
  or taller than 4096 px goes the normal photo way (a still, shrunk). The
  preview is its first frame. The Content Security Policy already allows
  it (`img-src 'self' data: blob:`).
  <a id="huge-pictures"></a>**A picture is measured before it is decoded**
  (`web/src/lib/imagesize.ts`): a small file can state a huge picture, and
  decoding 40,000 x 40,000 pixels freezes or closes the tab. Width and
  height are read from the file's first bytes (PNG, GIF, BMP, WebP, JPEG,
  HEIC / AVIF; the first 256 KB, and the rest of a JPEG or HEIC whose
  size is further in). Over **250 megapixels** (`MAX_IMAGE_PIXELS`; a
  200-megapixel phone photo, 16,320 x 12,240, is under it) the picture is
  not decoded: picked to send, the line is "That picture is too large to
  open here (over 250 megapixels)."; one that is on the device (received,
  imported) shows its small preview and "Too large to show" instead of the
  photo, a view-once one stays closed with the same line, and one received
  in a P2P chat counts as failed. The small preview inside a message is
  not shown if it states a side over 512 px (the app makes them 40 px). A
  format whose size is not read here is handled as before. **Voice notes** are recorded mono at 24 kbps (Opus/WebM;
  AAC/MP4 on Safari) with the browser's echo cancelling, noise suppression
  and auto gain, about 180 KB a minute.
- **The photo editor** (`web/src/lib/photoedit.ts`, `PhotoEditor.svelte`)
  works on the photo at its working size: the picked file is decoded onto
  one canvas of at most 1600 px (`decodeToCanvas`), the steps are applied
  to it, and **Done** encodes that canvas the way every photo is encoded
  (`encodeCanvas`: WebP, or JPEG where WebP can't be encoded, a new small
  preview, nothing but pixels in, so no metadata out). The app keeps the
  picked file and the list of steps with the waiting photo, so an edited
  photo is encoded once from the original, not twice, and a second visit
  to the editor can still undo. Steps are a list (`crop`, `rot`, `hide`
  with `black` or `pixel`); Undo and Reset draw the remaining steps again
  from the decoded photo. **Hide** paints into the pixels that are sent:
  a black box is a filled rectangle, and what was under it does not exist
  in the file. Pixelate replaces each block with one flat, coarsely
  rounded colour (blocks of at least 24 px, at most about 6 along the
  longer side of the rectangle): not a blur, and not reversible from the
  file, but a handful of colours still says more than black does, which
  is why black is the default and the editor says so. A crop sends only
  the part kept. The selection is drawn on an SVG layer over the canvas
  (attributes, not styles: the CSP stays as strict as it is).
- **Videos** are re-encoded in the sender's browser
  (`web/src/lib/videoplan.ts` for the plan, `transcode-video.ts` for the
  encode, loaded only when a video is picked) with Mediabunny on top of
  WebCodecs: **H.264 + AAC in MP4** where the browser can encode that
  (Safari, Chrome and Edge on most systems; it plays everywhere), else
  **VP9 or VP8 + Opus in WebM** (asked at run time with
  `canEncodeVideo` / `canEncodeAudio` for the planned size and rate).
  *The plan:* total bits per second = 92% of the size limit (`maxFile`
  from the server's hello) divided by the clip's length; sound takes
  64 kbps of it (stereo; 32 kbps mono when only that makes the smallest
  picture fit); the picture gets the rest, at most 1.8 Mbps at 720p,
  1.0 Mbps at 480p, 0.6 Mbps at 360p, and never more than the picked file
  had. The largest of the three sizes whose lowest rate (0.9 / 0.5 /
  0.25 Mbps) fits is taken, never larger than the source, sides rounded
  to even numbers, aspect kept, 30 frames a second at most. Under
  0.25 Mbps at 360p the clip is refused with the seconds that fit (about
  4.5 minutes at 10 MB; at 25 MB the 10 minutes come first); clips over
  10 minutes are refused unread. A higher limit makes clips longer, not
  sharper: the rates above are the top at any limit. If the
  encoder runs over the limit anyway, it is encoded once more, asking for
  less by as much as it was over; still over is a refusal. *What goes
  in:* the first video track and the first audio track only
  (`tracks: 'primary'`, both always transcoded, never copied), the
  rotation baked into the frames, no tags (`tags: {}`): no location, no
  creation time, no device name, no subtitle or data tracks. A clip whose
  sound the browser can't decode or encode is refused (never sent silent
  without saying so) and offered as a plain file. *What comes
  out:* the file in memory (at most the size limit), its size on screen,
  its length, and the first frame as a JPEG of at most 160 px that fits
  the message (smaller sizes are tried if it doesn't; none for view
  once). One video is encoded at a time; **Cancel** stops the conversion
  and releases the reader, decoders and encoders. From there a video is a
  blob like any other: its own key, chunks, one upload for a group. It is
  stored typed `video/mp4` or `video/webm` and played from an object URL
  in a `<video controls playsinline preload="metadata">` (the CSP's
  `media-src 'self' blob:` covers it; the preview picture is a `data:`
  image, covered by `img-src`). The player and the file behind it exist
  only after a tap on the first frame, and go again when the bubble is
  scrolled far away while not playing; a player that goes is emptied
  first (`removeAttribute('src')`, `load()`).
- **Audio files** of any size are re-encoded to Opus/WebM in the sender's
  browser (64 kbps stereo, 40 kbps mono): a 3-minute song goes from ~5 MB
  (mp3) or ~30 MB (wav) to ~1.4 MB, and tags and cover art (artist, album,
  comments) are dropped. The original file name is never sent ("Audio"). This uses the open-source
  [Mediabunny](https://mediabunny.dev) library (MPL-2.0, bundled, no network)
  on top of the browser's own WebCodecs, loaded only the first time it's
  needed. If the browser has no Opus encoder, or the result would be clearly
  bigger, the original is sent: mp3s with their ID3 tags stripped, other
  formats unchanged.
- **Other files** (anything that isn't a photo the browser can read, a
  video it can re-encode, or audio
  of a type the app plays; so PDFs, zips, documents, HEIC photos, SVG,
  rare audio formats, and a video sent with "Send as a file"): sent as they are, byte for byte, up to the file
  sharing limit. Nothing is cleaned: metadata inside the file (author, GPS in
  a HEIC, tags) and the file name go along, unlike photos and audio. The name
  is cleaned (no folders, no invisible characters, at most 120 characters,
  extension kept). The file's type is not sent: every file travels and is
  stored as `application/octet-stream`, on both sides, and the only thing the
  app does with it is **Save** (an `<a download>` on an object URL of that
  type). It is never rendered, played or opened in the app, so an HTML or SVG
  file can't run here. What the saved file does when opened outside cha7 is
  up to the device, as with any download: open files only from people you
  trust.
- **Encryption and transfer:** each file gets a fresh random key and nonce
  prefix, is encrypted in chunks of 1.5 MB (at most 17, for 25 MB; AD = blob id | index |
  count) and uploaded to the recipient's inbox
  (`PUT /inbox/<to>/blob/<id>/<i>`, signed). Only the owner can download
  (signed `GET`); the key travels only inside the encrypted `media` message.
  Chunks are deleted once every device has the file, on block, or after 30
  days.
  <a id="file-done"></a>A device says so with `{t: 'blobdone', id, by}`:
  the file's id and the key that uploaded it. The inbox counts it only if
  that key did upload the file (`blobs.sender`), so what a message says
  about a file concerns its sender's own files only. `by` is the message's
  sender; for a file of mine (group media, copies for my devices) my own
  key; and both when I asked my other devices for a file, because one of
  them may have uploaded it again (`fileDone` in `web/src/lib/batch.ts`).
  A frame without `by` (a tab from before 23.12.26, until it is reloaded)
  is ignored: such a file goes with the 30 days.
- <a id="file-per-row"></a>**On the device a file belongs to one message.**
  The id in a `media` message names the file on the server only (the
  download, the chunks' AD, `blobdone`). On the device a received file is
  stored under an id of its row's own: `localFileId` (HMAC-SHA-256 over the
  chat and the message id, keyed with 32 random bytes this device keeps in
  kv `fileSalt`; `web/src/lib/blobcrypt.ts`), put on the row as `media.id`
  when the message is taken in (`metaFrom`), with the server's id kept as
  `media.src` (`blobKey()` reads it). A file of mine made on this device
  keeps the random id it was given here. So two messages never share a
  stored file, whatever ids they name: showing, deleting (for me, for
  everyone, a disappearing or view-once message, clearing a chat, Clean up)
  and the URL cache all go by the row's own id and touch that row's file
  only. Two rows of one upload still download it once (the second copies
  it on the device), but only when both name the same file and the same key.
  - *Rows from before* were stored under the id their sender chose. At its
    first start with this version the app goes once over the message store
    (`ownFiles` in `db.ts`, paged, before anything else reads a message;
    kv `filesOwned`): a row whose file is not on the device gets its own id;
    of the rows whose file is here, the first to name a file keeps it, and
    any other row naming the same file gets a copy under its own id, so
    both still show it and deleting one leaves the other's. Nothing is
    deleted, at most one file is in memory at a time, and it may stop
    anywhere and run again (the same row always gets the same id). A
    restore from a backup or a device link runs it again at the first
    start, because those rows carry another device's ids. The database
    version is 8 for this: a tab still running the older app is closed out
    of the database (it shows an error until it is reloaded) instead of
    writing rows the old way.
- **Group media: one upload for everyone.** A photo, audio or file sent to
  a group is encrypted the same way and uploaded **once**, to the sender's
  **own** inbox, with the list of readers (the other members; at most 9):
  the same `PUT`, with a `Cha7-Readers` header that is inside the signature
  (context `cha7-blobshare-v1`), accepted only from the inbox's owner. The
  `media` message says where the file is (`blob.at` = the sender's key;
  the only inbox a received message may name: one that names anyone
  else's is read as naming none, `fileAtSender` in `batch.ts`, so a
  device never asks a third inbox for a file because a message said so)
  and each member downloads it there with a `GET` signed by their own key the
  same way the owner signs (`Cha7-From` names them; membership certificate
  and the registry's member check as for a send). Anyone not on the list,
  or no longer a member, gets 404. The inbox notes per reader which chunks
  it handed out (one row written per reader and chunk) and deletes the file
  10 minutes after every reader was given every chunk and the sender's own
  devices have it (the 10 minutes let a lost answer be asked for again, and
  a reader's second device that is online get it too); otherwise with the
  retention. It counts against the **sender's** inbox: 200 MB in total, 120
  uploaded chunks a minute, and 120 downloaded chunks a minute per reader. A reader's device that comes
  later uses "Get it from my other devices" as for any file. 1:1 media is
  unchanged (uploaded to the recipient's inbox). Same size limit, same
  type rules.
- **Quotas per inbox:** 50 MB per contact (and per member of one of my
  groups), 2 MB per stranger (one photo),
  200 MB in total (the owner's own uploads, copies for their devices and
  group media, may use all of it), 120 chunks a minute per sender. Image, audio and video types are
  allow-listed (no HTML or SVG); anything else is a file that is only saved.
  The server stores encrypted chunks and never learns which kind it holds.
  The size limit (admin setting *File sharing limit (photo, video, audio, files)*,
  1 to 25 MB, 10 by default) is the same for all four; a lower limit means shorter videos.
  25 MB is what the apps and the protocol are built for; the app learns the
  instance's own limit from its inbox (`maxFile` in the hello), remembers it,
  and assumes 10 MB until it has heard it once. The inbox answers 413 to a
  chunk of a file over the limit.
  **The quotas did not grow with the file size**, on purpose: 50 MB per
  contact is two waiting files of 25 MB (five of 10 MB), 200 MB per inbox is
  eight. Only files that still wait count (a file is deleted once every
  device has it), and the Free plan gives the whole account 5 GB of Durable
  Object storage: 25 full inboxes already. Higher quotas would let fewer
  people fill it.
- **Auto-download** (Settings › General › Photos, audio and files): *Always* (default),
  *Only up to 1 MB* (a shrunk photo and a few minutes
  of voice are well under that; long audio files and bigger files wait), or *Never*. A file
  that waits shows its size and loads on a tap. Browsers on iPhone can't tell
  Wi-Fi from mobile data, so this is a choice, not automatic. A waiting file
  stays on the server (counting toward the quotas below: when the inbox's
  file space is full, contacts can't send files) until it's loaded or the
  retention time passes (30 days unless the admin set less; the app knows
  it from `hello`); after that the chat shows "No longer on the server".
  The setting says so, with the real number of days. Applies to copies from my other devices too.
- **In the chat:** photos as they are, or blurred until opened with *Blur
  photos* on (the full-screen viewer can save them). Audio plays in the app's own compact player (play/pause, grey
  seek bar, or a [waveform](#voice-waveform) for a recorded voice note, time, 1× / 1.5× / 2×), with no download, menu or file details.
  *One at a time:* a voice note, audio file or video that starts playing
  pauses any other one that is playing (`lib/solo.ts`: the chat's players
  carry `data-solo`; a call's sound and the QR scanner don't, so they are
  never paused by it).
  *Safari and voice notes from Chrome:* Chrome's recorder writes WebM with
  no length in the file, and Safari could sit on Play until the bar was
  dragged. The player (`AudioPlayer.svelte`) now seeks far past the end
  once when such a file loads, so the browser reads it and finds the length
  (back to the start right after, or after 1.5 s at the latest), and if a
  Play hasn't moved after 0.6 s it makes that seek itself. A refused first
  play() is still loaded and tried again in the same tap. A video is its first frame
  (blurred with *Blur photos* on) with a play button, its length and size; a tap opens the browser's
  player in the same box, which starts playing. None of this stops a
  screenshot or a screen recording. A file is a row: file icon, name, size
  (or "Loading…", "Load file (size)" when it waits for a tap), and **Save**
  once it is on this device, on the sender's side too. The chat list and
  notifications say "File: name"; a reply quote shows the file icon and the
  name.
- **Clean up** ("Shared in this chat"): `mediaStats` walks the chat's rows
  with a cursor and adds up the files stored on this device per kind (photos, videos, audio, files);
  `cleanMedia` then, in one transaction over `messages` and `media`,
  deletes those files and marks each row (`media.have` false,
  `media.removed` true). After it the app revokes every object URL of a
  removed file (shown or not: a URL keeps the bytes in memory) and updates
  the open chat and the gallery. A removed file is never fetched by itself
  again (no auto-download, no retry, not when another device of mine asked for it); with other devices on the account it
  can be asked back like any missing file (`want` / `ready`), which clears
  the mark. Nothing is sent to anyone: the server's copy was already let
  go when the file was first loaded, and the other side's copy is theirs.
  `removed` is per device: a backup or device link doesn't carry it.

## The app

- **Landing page** (plain home URL): logo, short pitch, **Try the demo**
  and **How it works** (the [white paper](WHITEPAPER.md) as a page, `/whitepaper`), and beside them on wide screens (under
  them on phones) a phone frame with the [demo](#demo) in it: the real app
  on made-up chats, live on screens 900 px and wider, a still picture
  (`web/public/demo-still.webp`) on phones and with "reduce motion". The
  frame is a link to `/demo`; the live one can't be used in place (its
  frame takes no clicks or focus). Not in the installed app, whose start
  screen is for pasting a link. Then two small buttons ("Have a link?",
  "Restore from backup") that open their form in an overlay (Esc, ✕ or a
  tap outside closes it), what cha7 is, the features, how to join, link to
  the source, and Cloudflare's "Built with Cloudflare" button
  (`web/public/built-with-cloudflare.svg`, the official file saved here: the
  CSP loads images from the site only, and the start page asks no third
  party for anything).
- **Layout:** chat list and chat side by side on wide screens (≥ 880 px);
  one screen at a time with a bottom tab bar on phones: three large icons (Chats, Add, Settings), no text
  under them; the names are for screen readers and long presses.
- **Group chats in the app:** **New group** is the second card on the Add
  page, under Add contact (wide screens: the add-contact icon in the top bar;
  phones: Add in the tab bar). Groups are in the chat list like chats, with a group icon as
  avatar, "Name: text" as the last line, and an **@** badge for unread
  mentions. The create screen is a name and a checkbox per contact. The
  group info page is the chat info page of a group (see [Features](#features)). A group
  that waits for my Join or Ignore is listed under **Requests** (the
  section message requests are in) with "NAME added you (back)" and counts
  as one in the unread badge; it shows nothing of the chat.
- **Chat header:** tap the contact's name for the chat info page (a full
  page over the chat, like "Shared in this chat"; back arrow or Esc closes
  it): 'Rename "NAME" on this device' (NAME is the name they gave themselves;
  the chat header shows only my name for them), the disappearing-messages
  timer, mute / pin / archive, import (WhatsApp, Telegram), export
  (.txt, .json), clear history · block · delete chat (button groups in the
  same segmented style as the gallery tabs), and the safety number with
  **Mark as verified**. A verified contact has a green tick after the name;
  a chat with a timer shows it after "encrypted".
- **Chat list:** pinned chats first, then by the newest message. Archived
  chats are under one **Archived** entry at the end (count, unread badge;
  a tap opens it, a search opens it by itself when it finds something
  there). Small icons before the time: a stopwatch (disappearing messages
  on), a pin, a crossed bell (muted).
- **Header tools,** always in this order: **Search**, **Media** ("Shared in
  this chat"), **P2P Chat** (the "P2P Cha7" page; not in Notes;
  green while a P2P chat is open or asked for), **P2P Call** (starts a voice
  call at once; accepted contacts only, not in Notes, browsers with
  a microphone API; green during a call) and **Calendar**. A group chat has
  Search, Media and Calendar only. Wide screens show
  them as icons with those names as tooltips; phones (under 880 px) show one
  ⋯ button that opens a list with icon and name each (a tap elsewhere or Esc
  closes it). The search bar and the date picker close when you tap the
  messages or the message box. The count beside the search shows "3/7"
  (match 3 of 7), or "0/0" when nothing is found. The search bar and the
  chat list's search box are the same height (45 px).
- **Settings tabs,** in this order: General, Devices, Invite, My link,
  Backup, Admin (admin only).
  The image button opens photos, audio & links; the calendar button opens a
  small day / month / year selector, four rows per column (future dates
  greyed out; arrows, Enter, Esc); the green magnifier (like "Today", no button background) shows that day.
- **Back gesture:** a chat, Add or Settings is one step in the browser
  history, so the phone's back swipe or back button returns to the chat list
  instead of leaving cha7. A page open over a chat (a photo or video, a note,
  the gallery, the chat's info, the P2P pages) is one more step
  (`lib/backstack.ts`): back closes it first, in the same order as Esc, and
  the chat stays; the next back leaves the chat. A page closed by its own
  button takes its step back too, and the chat's back arrow with a page
  open goes to the list in one move. Tests: `scripts/backstack-test.ts`.
- **Keyboard:** text fields show a green focus ring; round icon buttons show
  it inside the circle, so it never runs over the button next to it; the gallery, photo viewer
  and calendar keep focus inside while open and give it back on close; the
  message menu moves with the arrow keys, Home and End (Left / Right inside
  the reaction row, which Up / Down treat as one line). The shortcuts are
  listed under [Keyboard shortcuts](#keyboard-shortcuts): Esc, Ctrl/Cmd+F
  and Ctrl/Cmd+Enter belong to the open chat (`ChatView.svelte`), Alt+↑ /
  Alt+↓ and Esc outside a chat to `Home.svelte`, which stands back while
  any `role="dialog"` page or the app-switcher cover is up.
- **Theme** (`web/src/lib/theme.ts`, `web/src/minimal.css`): the choice
  sets `data-theme="minimal"` on `<html>` and the `theme-color` of the
  browser's bars; it is read from `localStorage` in `main.ts`, like the text
  size. All of it is in `minimal.css`, every rule under
  `:root[data-theme='minimal']`: it gives the app's colour variables other
  values. Where one variable means two things, the component asks for a
  narrower one first and falls back to its cha7 value (`var(--unread,
  var(--attn))`, `var(--btn, var(--accent))`), so the cha7 look needs no
  rule of its own. New UI: use the variables, never a fixed colour, and look
  at it in both themes. The font (Montserrat, self-hosted, 38 KB, and 71 KB
  more for letters such as ő) is only fetched when this theme is on.
  `npm run test:theme` checks the scope of the rules, the contrast and the
  icons.
- **Icons** (`web/src/lib/icons.ts`, `Icon.svelte`): drawn for cha7, one set
  for both themes: 24 x 24, only lines, as SVG paths (CSP-safe, no font).
  The width of the line doesn't shrink with the icon
  (`vector-effect: non-scaling-stroke`), so the ticks beside a time are as
  clear as a button. The theme decides its width and corners (`--ic-line`,
  `--ic-join`: 1.75 px and round, in Minimal 1.5 px and sharp). Filled are
  only a star that is on, the photo editor's black box, Play (empty in
  Minimal) and GitHub's mark, which keeps GitHub's own shape. A new icon: a
  path in `icons.ts`, looked at in both themes at 22 and at 14 px. The
  Android app's notification icons (`android/app/src/main/res/drawable/ic_*.xml`)
  are drawn the same way, with a line of 2.
- **Buttons**: filled green is only for the one main step of a page (Send,
  Unlock, Create invite link, Add and open chat). Everything else in a card
  or in chat info is `class="ghost"`: a small outline as wide as its words,
  40 px high for a finger, 34 px with a mouse (`app.css`). What deletes,
  removes or stops is `class="ghost danger"`: a red outline, never filled.
  `npm run test:theme` looks for a `danger` button without it. The chosen one of
  several (Disappearing messages: Off) is gray, like the tabs.
  In chat info, group info and the Notes page, actions that belong together
  (Export, Import, Scan their code, Clear history) share one bar,
  `class="seg acts"`, so the page has one kind of frame. Four of a kind
  (Mute, Pin, Archive, Mark unread; the timer) are two rows of two on a
  phone of any width, one row where there is room.
- **Explanations in chat info** (`web/src/components/InfoHead.svelte`): each
  group has a title with a round "i" at its end; a press opens what the group
  does, a second one closes it. Only explanations go there. What is the case
  now (muted until 18:00), what must be done first (make another member the
  owner) and questions stay in the open.
- **Text size** (`web/src/lib/textsize.ts`): the choice sets `data-text`
  on `<html>`, which sets `--text-scale` (0.9, 1, 1.15) and with it the
  root font size; the app's CSS is sized in rem and follows. Text fields
  never go under 16 px (iOS Safari would zoom into them). It is read from
  `localStorage` in `main.ts` before the app is mounted (not from the
  database: that can be sealed by the app lock, and it is nothing private).
- **The app-switcher cover** (`web/src/lib/cover.ts`): one element over
  everything (`.app-cover` in `app.css`: the background colour and the
  logo). It goes up on `visibilitychange` (hidden) and `pagehide`, and on
  phones and tablets (a coarse pointer) also when the window loses focus,
  which comes first there; it goes on `visibilitychange` (visible),
  `pageshow`, the window's `focus`, a tap on it, and a short poll for
  "has focus again" where no focus event comes. On computers a lost focus
  alone doesn't raise it (the window is still in full view next to the one
  being typed in). Losing focus is ignored for 5 s after a file picker or
  the passkey sheet was opened and while a call or a P2P chat is on (the
  app lock's own `holdAutoLock` / `setLockBusy` signals). Nothing under
  the cover is stopped or unloaded.
- <a id="one-tab"></a>**One tab at a time** (`web/src/lib/tab.svelte.ts`): with
  an account, the app runs only in the tab or window that holds the Web
  Lock `cha7-tab`. Two would share one device id and one inbox socket: each
  message would be stored by whichever is first and dropped as a duplicate
  by the other, and each would write its stale unread counts over the
  other's. Any other tab shows "cha7 is open in another tab" with **Use
  here**, which takes the lock (`steal`): the first tab then stops (socket
  closed, call and P2P chat ended) and shows the same notice. A tab with
  the notice asks again when it comes to the front, so closing the app's
  tab hands the app to the next one used; it doesn't queue for the lock
  (a reload of the app's tab would hand the app to a tab in the
  background). Without Web Locks (the demo) a tab is the app as before.
- **iPhone and iPad touch:** a long press on a message opens only cha7's
  menu (Copy is in it): bubbles have `-webkit-touch-callout: none` and no
  text selection on touch screens (`pointer: coarse`); a mouse still selects
  text. The page doesn't bounce when a list is dragged past its end
  (`overscroll-behavior`). A tapped video is put on the page and asked to
  play inside the tap, so Safari starts it with sound on the first tap.
- **Mark unread** is a mark (`marked`) on the chat row, sent to my
  other devices as `sync` op `unread` and taken away by the `read` op
  that opening a chat sends anyway. **Reply privately** needs no new
  payload: it is a normal reply in the 1:1 chat whose quote names a
  message of the group (tapping the quote there finds nothing to jump to).
- **Shared in this chat** (the image button): segmented tabs Photos / Videos / Audio /
  Files / Links with counts, items grouped by month. Photos are square tiles (blurred with *Blur photos* on),
  videos are wider tiles in their own shape that play in place,
  audio, files and links are cards (a file shows its name, size, who sent it
  and when, with Save or the load button; a link shows its site in bold and the address in
  the app green, not underlined); every item has a button to show it in the
  chat. Loaded from the whole local history (`listMedia`, `listWithLinks`).
- **Settings** (the sliders icon): my contact link (QR), backup, devices, invite,
  General (notifications, photos, audio and files); Devices ends with
  [Log out this device](#log-out) and *Delete my account*; Admin for the
  admin (server settings, members).
- **Attach** (plus button left of the message box): a small menu
  that opens upwards, only as wide as its rows: **File**, **Contact** (when
  there is a contact to share), **Location** (when the browser can tell
  it), and under a thin line **View once** with a switch (see below).
  File opens the file picker, where up to 10 can be picked at once; drag
  and drop and paste take files directly. One file: the preview shows the
  photo with **Edit** on it (or the video in a player, the audio's name and player, or a file's icon and name)
  with its size, and a caption field with the view-once button, Cancel (✕)
  and Send at its right end; Enter sends, Esc cancels. Several: the same
  panel with the photos as small pictures (see [albums](#albums)). The
  message box hides meanwhile. Contact opens a list of my contacts with
  Send; Location shows the position found, then Send.
- **Photo button** (a small icon inside the message box at its right edge,
  only while the box is empty; the text is kept clear of it): opens
  a picker for photos and videos only (`accept="image/*,video/*"`), so
  Android 13 and later shows its photo grid at once, without asking where
  from: two taps to a photo instead of four. On an iPhone Safari still asks
  (Photo Library / Take Photo / Choose File); a page can't skip that. The
  picked files go the same way as File. It hides on the first typed
  character and the text gets the whole box. On a phone the row is only
  +, the message box and the mic / Send button.
- **Chat list:** a search field, the All / Unread / Groups / Starred tabs (from 6
  chats on or with a starred message, see [Chat list tabs](#chat-filters)), Requests, the chats,
  Archived.
- **Pinned message:** a bar between the header and the messages (see
  [Pinned message](#pinned-message)).
- **View once switch** (last row of the + menu; not in Notes, not
  while editing): the menu stays open when it is toggled. While it is on,
  the + button has a small green dot and the message box says "View
  once". A picked photo, an album and a voice note being recorded or kept
  still have their own eye button. See Features › View once.
- **Design** (the cha7 theme; for the other one see [Theme](#theme)): dark, Inter (self-hosted), a blue / red / green / yellow
  palette matching the logo. Exactly **one green**, `#22b26a` (`--green` in
  `web/src/app.css`), is the app's action colour: buttons (with dark text),
  links in messages (no underline), read ticks, active tabs, selections and
  the online dot. Exactly **one blue**, `#6c8feb` (`--blue`), appears only in
  the logo and its palette (an avatar colour, a landing icon). Highlighted
  backgrounds are neutral greys, never a second tone. One exception: in a
  group chat each member's name has one of eight fixed text colours
  (`memberColour` in `web/src/lib/groups.ts`), to tell senders apart. Chat
  avatars in the list have eight colours: the logo's blue, red, green and
  yellow, then orange, purple, lime and teal, given out by the order
  the chats were added, so no two share one until there are more than eight
  (`tints` in `ChatList.svelte`; a removed chat shifts the later ones). The icons are cha7's
  own line icons (`web/src/lib/icons.ts`).

## <a id="demo"></a>Demo (/demo)

**cha7.pages.dev/demo** runs the real app on made-up data, with no server,
no keys of anyone real and no account. A bar on top says "Demo: made-up
chats, nothing leaves this page. P2P chat & calls, invites and notifications need a real account", with a link to cha7 and **Reset** (a
reload: everything starts over).

- **What is in it:** an account "Alex" (the admin, so Settings › Members and
  the server settings are there too), four invented contacts and a group.
  *Taika* (pinned, verified) shows most of the app: replies, reactions,
  `**bold**` / `_italic_`, inline code, a `||spoiler||`, a checklist that is
  the chat's pinned message, an album of three photos, a voice note and a
  short video, an edited
  message, a location, a contact card, an unread divider and a view-once
  photo. *Ilke* has disappearing messages on (1 day), *Tom* is new with
  two unread messages, *Maya* is archived, *Saturday hike* is a group with
  @mentions, per-member ticks and reactions. Notes has #tags (#trip,
  #ideas, #shopping), a checklist with a reminder waiting for tomorrow 9:00,
  a link, one archived note and one in the trash; about 20 seconds after
  the demo opens, a reminder arrives there as an unread message. Taika's
  chat has a message scheduled for tomorrow 9:00 (Send now sends it, and
  she answers).
- **Reminders and scheduled messages in the demo:** the demo's inbox
  (`demo/stubs/inbox.ts`) holds them in the page and lets them go at their
  time while the page is open, through the app's own receive path: a
  reminder comes in Notes, a scheduled message goes to the made-up person.
  The demo's data hands its own ones over with `demoHold`. (The demo build
  resolves the stubs with forward slashes, `normalizePath` in
  `vite.demo.config.ts`: with Windows backslashes a stub imported by the
  demo's own files loaded twice, and the two copies didn't share state.)
- **Sending works:** text, photos, files, places, contact cards, view once,
  forwarding, editing, deleting. The made-up people answer: delivered, then
  read ticks after a moment, a heart on a photo, then a scripted reply (a
  few lines each, then general ones). In a group the first member answers.
  Calls and P2P chats only look the part in the demo: WebRTC is switched
  off there (it would ask a public STUN server for the visitor's address),
  but the buttons and screens are the app's own (`lib/demoflag.ts`).
  - *P2P Chat* shows the same page as the app, with the "Start P2P chat"
    and "No internet? · Nearby" cards; their buttons do nothing.
  - *P2P Call* (1:1) shows "Calling NAME…" for 3 s, then a running timer as
    if they had answered (`Calls.pretend`). Mute works on the screen;
    Camera and screen sharing are there and do nothing. End leaves the
    usual "Call ended · 0:12" line. No microphone, no sound, nothing sent.
  - *Group call* (Saturday hike) rings for 2.5 s, then the members come in
    one by one and take turns "speaking" (the green edge, no sound;
    `GroupCalls.pretend`). Leave leaves "Group call, 13 s".
- **The lock screen:** the lock icon at the top shows the real lock screen;
  any PIN of 6 digits or more opens it. Turning the lock on or off, a panic
  PIN and biometrics say "Not in the demo" (they keep half a key on a
  server). So do invites, removing a member and deleting the account.
- **Passkey backup:** Settings › Backup shows the card with one made-up
  saved passkey ("Saved on iPhone"); Check passkey, Remove and Add another
  passkey answer "Not in the demo: a passkey backup needs a real cha7
  account." No passkey is ever made or asked for there.
- **Built from the app itself:** a second Vite build
  (`web/vite.demo.config.ts`, entry `web/demo.html`, into `dist/` next to
  the app, scripts under `/demo-assets/`) with the app's own components and
  code. Five modules that talk to the server are swapped for stand-ins in
  `web/demo/stubs/` by an import alias (the command line does the same with
  its stubs): `inbox.ts` (online at once; what is sent goes to
  `web/demo/hub.ts`, whose people answer through the app's own receive
  path), `api.ts` (members and server settings in memory), `media.ts`
  (nothing uploaded or downloaded), `lock.svelte.ts` and `passkey.ts`
  (both as above).
  Everything else is the real code: `db.ts` runs unchanged on an in-memory
  IndexedDB (fake-indexeddb). The chats are written by `web/demo/fixtures.ts`
  before the app starts, as the app would have stored them; the people's
  keys are made fresh on each load. The app's own bundle is untouched.
- **Never touches a visitor's real cha7.** The demo is on the same origin,
  so `web/demo/lockdown.ts` runs before any app code and swaps or removes
  every way out: IndexedDB (in memory), `localStorage` and `sessionStorage`
  (in memory), `fetch` (only the demo's own files under `/demo-assets/`),
  `WebSocket`, `EventSource`, `XMLHttpRequest`, WebRTC, `BroadcastChannel` (the app
  lock's "reload the other tabs" channel), Web Locks, the service worker
  and its caches (Cache Storage), push, notifications, `navigator.storage`,
  the folder pickers and passkeys (`navigator.credentials`: its `create`
  and `get` belong to this address, which is the visitor's real cha7 too). If any swap doesn't take (every one is checked),
  the demo refuses to start. With WebRTC gone, no STUN server is ever asked
  for this browser's address: the calls and P2P buttons there only look the
  part (see above). It registers no service worker
  and links no manifest. `web/demo/check.mjs` (run by `npm run build`) fails
  the build when `lockdown.ts` isn't the first import of the demo's entry,
  stops swapping one of these, or when the built demo registers a service
  worker, lacks the lockdown, or the app's page loads demo files. It also
  checks the order in the built page: one script, the lockdown inside it
  and before the app's code, and no other script imported statically (that
  one would run first).
- **Media:** photos, a voice note and a clip are taken from `web/demo/media/`
  at build time (own files only: no stock photos, no TV or film stills, no
  real people). Without photos there (as now), drawn landscapes stand in;
  without a voice note or a clip, those two messages are left out.
  `web/demo/media/not-used/` is skipped by the build and by git.
- **On the start page** (`/demo?hero`) the demo has no bar and opens
  Taika's chat by itself, without its pinned message (the bar would cover
  the chat in the small frame) and without the clip, and starts with a
  whole message: rows cut by the top of the chat are hidden, and most of the
  space they leave is spread between the messages shown (`cleanTop` in
  `DemoApp.svelte`). The last message of Taika's chat is a voice note of mine.
- **Headers:** `/demo` (and `/demo.html`) may be framed by cha7 itself only:
  `frame-ancestors 'self'` and `X-Frame-Options: SAMEORIGIN` instead of
  `'none'` / `DENY` (the `! Header` lines in `_headers` drop the general
  ones first). The app's CSP has `frame-src 'self'` for the start page's
  phone frame. Same strict CSP otherwise.
- **The start page's still picture** (`web/public/demo-still.webp`) is made
  from the built demo by `web/demo/still.mjs` (headless Chrome or Brave
  with a throwaway profile, `/demo?hero` at 320 × 640, 2x). Make it again
  when the app's look changes; the steps are at the top of that file.
- **Developing it:** `cd web && npm run demo` (port 5174, opens the demo;
  its `/` redirects there, since that server's app page would run with the
  stand-ins). Cost: static files only, no Worker request.

## <a id="whitepaper-page"></a>The white paper on the site

`/whitepaper` is [WHITEPAPER.md](WHITEPAPER.md) as a page, made by
`web/whitepaper/build.mjs` at every `npm run build` (a small Markdown
reader, no dependency, no script on the page, the site's CSP; links into
DOCS and the README go to GitHub; the diagrams in `docs/diagrams/*.svg`
are copied to `/diagrams/`). Its **Download PDF** is
`web/public/whitepaper.pdf`, printed from that page by
`web/whitepaper/pdf.mjs` (headless Chrome or Brave, A4, light print
style); make it again when the white paper changes (steps at the top of
that file). The start page's **How it works** opens it.

## Client storage and reliability

- **Switching chats is one step.** The chat that is asked for is read
  first (its newest messages); then the open chat and its messages change
  together (`Chats.open`). Until then the chat that was open stays on
  screen, so one chat's name never stands over another chat's messages,
  and no empty chat shows in between. The last chat asked for wins.
- **Delete chat takes the draft along.** What was typed in the message box
  and the scroll position are kept per chat (`draft:<chat>`,
  `scroll:<chat>`); a chat that is deleted loses both, and the view that
  closes with it does not write them back.
- **History and media load a piece at a time.** Opening a chat reads only its
  newest 200 messages; scrolling up adds 200 more each time. At most 600 are
  held in memory: go further and the rows at the other end are dropped (they
  stay in the database, and "Earlier messages" / "Later messages" bring them
  back). Back at the newest message, the list shrinks to the newest 200 again.
  A jump to an old message (a search hit, a quoted message, a date, "show in
  chat") loads the 100 messages before and after it, not everything in
  between; while such an older part is shown, new messages are stored but
  appear only after "Latest" (sending one goes there by itself). A photo,
  audio or file is read from the database only when its bubble comes within
  about one screen of what is visible, in the chat and in the gallery; until
  then a photo shows its small blurred preview. Scrolled far away it is let
  go again (audio that is playing or paused part-way is kept). Up to 40 files
  nobody is looking at stay ready for a quick return.

- **Disappearing messages are swept, not scanned.** Rows with an expiry are
  in an index of their own (`byExp`, database version 5); the sweep opens a
  cursor on "due until now", so it reads only what it deletes: no chat is
  loaded for it, and a chat that is never opened is cleaned the same. The
  rows and their files go in one transaction, 500 at a time.
- **Old media is found through an index too.** A message row whose file
  is stored on this device carries `mts` (the message's time; `db.ts`
  sets it on every write and takes it off when the file goes), indexed as
  `byMedia` (database version 6). The auto clean-up opens a cursor on
  "older than the limit" and removes 200 files per transaction
  (`cleanOldMedia`); the storage page walks the whole index once and
  keeps one number per chat (`mediaUsage`). Neither loads a chat. Rows
  from before the index get their key in one paged pass over the message
  store the first time the updated app runs (`indexRows`, 200 rows per
  transaction, with the lock on after the unlock; the kv flag
  `rowsIndexed` says it is through).
- **Starred messages have an index as well** (`byStar` on `star`, database
  version 9, filled for older rows by the same `indexRows`). The Starred tab
  reads only those rows: 500 of them out of 100,000 take 6 ms on a PC, 21 ms
  with sealed rows, where walking all rows took 1 to 4 seconds. Building the
  index holds up the first start after the update once (about 2 seconds with
  100,000 messages on a PC).
- **Clean up** frees the `media` store (the files), not the message rows:
  see [Media](#media). The browser gives the space back when it compacts
  its storage, which can take a while.

- <a id="memory"></a>**Memory on phones.** iOS Safari has a hard limit on the canvas memory of
  a page and keeps a canvas's pixels until it is collected, so sending a
  photo frees both of its canvases (the 1600 px one and the preview) by
  setting their size to 0 as soon as they are encoded, and closes the
  decoded photo on every way out, errors included. Whether the browser can
  encode WebP is asked once (a one-pixel canvas); Safari can't, and there a
  photo goes straight to JPEG instead of being encoded twice. Also: an
  audio file's length is read through an element that is emptied again, a
  picked file's preview URL is given back when the chat is left, the audio
  shrinker lets go of its reader and decoders on every way out, and a voice
  recording that can't start releases the microphone. Several photos picked
  at once are prepared one after another, so only one is ever decoded; the
  album's preview uses the tiny previews made on the way (the photos are
  not decoded again for it), and the full-screen viewer holds one photo of
  an album at a time. A voice note stopped to listen to it has one object
  URL, revoked (and the player emptied) when it is sent or deleted. The
  photo editor holds two canvases of at most 1600 px (the decoded photo
  and the one on screen) plus a copy for the moment of a crop or a turn,
  and zeroes all of them when it closes; one photo is edited at a time.
  A video is encoded one at a time (a second one waits), read from the
  file in pieces; the result (at most the size limit) is the only large
  thing kept, and the reader, decoders and encoders are released on every
  way out, Cancel included. A video in the chat has no player (and no
  decoder) until it is tapped; the player is emptied when it goes. The QR
  scanner stops the camera, empties its `<video>` and zeroes its canvas
  when it closes. Not
  measured yet (heap snapshots in Chrome, Web Inspector for Safari).

- **Received messages are stored a batch at a time.** Everything one frame
  from the inbox brings (up to 200 messages that waited on the server, or 1
  live one) is first verified and decrypted, then written in **one**
  IndexedDB transaction, then acked with one frame, then shown with **one**
  update of the open chat and the chat list. Before, each message cost
  several transactions and a redraw, which is what made catching up after a
  while slow (most of all on iPhone).
  - The transaction reads what the decision needs (seen markers, the
    messages an edit, delete, reaction, receipt or reply quote points at,
    the contacts),
    decides, and writes, with nothing awaited in between: IndexedDB commits a
    transaction as soon as the code waits for anything else. Decrypting
    happens before it, everything that isn't storage after it.
  - Messages are decided in order against the state the batch is building,
    so a text and a later edit, delete or reaction to it in the same batch
    work, a repeated id is stored once, and a row or chat entry changed many
    times is written once, with its final values (unread counts are
    computed, not added up, so nothing is counted twice).
  - All or nothing: messages, their seen markers, the chat entries, a used
    invite. Only then the ack; a storage failure means no ack, so they come
    again. If a whole batch can't be stored, its messages are tried one by
    one, in order, so a single bad one doesn't hold back the rest.
  - Only after the commit: receipts (saved once per batch), pop-ups, photo
    and audio downloads, "file done" and contact frames, P2P signaling, and
    what another device of mine asked for (a file upload for "Get it from my
    other devices" no longer holds up the ack or the next batch).
  - The rules are in `web/src/lib/batch.ts` (pure, tested by `npm run
    test:batch`); `batchTx` in `web/src/lib/db.ts` is the transaction.
  The app remembers every message id for 41 days, so replays and duplicates
  are dropped: 30 days a message can wait on a server, 7 days a rotating
  key may still be used after its day, 2 days it is kept after that, and 2
  more. So an id is forgotten only after every key that could open its
  message is gone (`SEEN_KEEP_MS`; before 23.12.26 it was 32 days).
- The outbox is updated in a single transaction (several tabs can't lose
  each other's items) and flushed oldest first; neighbouring items for the
  same inbox go in one request. If anything is left after a flush (no
  network, a server error, an inbox that said "slow down") it retries by
  itself after 5 s, doubling up to a minute. A server error from one inbox
  (429, 503 daily limit, any 5xx) only pauses that peer for this flush;
  sending to everyone else goes on. Only "no network" stops the whole flush.
  A queued reaction is replaced by a newer one for the same message, so a
  backlog never holds two (see Reactions). Queued stars are merged into one
  message of up to 100.
- **A group message is one outbox job per member** (`g <group> <id>
  <member>`), each sealed for that member when it leaves and retried by
  itself under the rules above (429 / 503 / 5xx pause that member's inbox,
  507 "inbox full", a removed account). The row keeps per member whether the
  copy is waiting, sent or failed and when they got and read it; the one
  status the bubble shows is worked out from that. The file of a group
  message is uploaded with the first copy; if my own inbox says "later",
  all of that message's copies wait. "N waiting to send" counts a group
  message once.
- **Group chats are stored like chats:** a group's row lives in the contact
  list under its id, with the signed state, the names members gave
  themselves (former members' too, at most 40, so "Ann removed Cat" still
  says Cat), who left, who was added and hasn't said yes yet, whether I am
  out, and a waiting invitation; its messages under that id,
  each with its sender. So received group messages go through the same one
  transaction per batch, and lists, search, gallery and export need nothing
  of their own.
- **A view-once message is a normal row** with a `once` part (`closed`,
  `opened`, `expired`, `none` for one that came with a backup or link, `out`
  for mine). While closed it holds its text and file like any message, on
  the device only; after that the row holds neither. No new store, no
  schema change.
- **Reconnects** back off from 1 s to 30 s. After about 2 minutes of connects
  that never got through (server down, or the inbox paused at its daily read
  limit, which closes with code 1013), they slow to every 5–10 minutes, so a
  paused inbox doesn't cost thousands of requests a day. Opening the app,
  bringing it to the front or coming back online tries again at once.
- **Dead connections:** a connection can die without the browser noticing
  (the phone slept overnight, switched between Wi-Fi and mobile data, or a
  router dropped it): it still looks open, nothing arrives, and the browser
  can take minutes to give up, so messages seemed slow and then came all at
  once. Now every ping (each 50 s) must be answered within 10 s, and when
  the app comes to the front or the network changes it pings at once and
  waits 4 s; with no answer, the connection is dropped and a new one opened
  right away (the server answers pings even while its inbox sleeps, so this
  costs nothing extra). A probe waits for its own pong, counted (a frame
  buffered before the connection died doesn't count as "alive"); coming
  back to the app shortens a probe already running to 4 s. Contact changes,
  "file done" and "forget device" frames sent since the last pong go out
  again on the new connection (also when the browser itself reports the
  close). A probe that runs out while frames are still arriving (a backlog
  on a slow link, the pong waiting behind it) gets one more round before the
  connection is called dead.
- **Hanging connects:** a connect that hasn't opened after 10 s is dropped
  and tried again with the usual backoff, and coming back to the app replaces
  one pending over 5 s (wall clock: iOS stops the page's own timer while
  suspended) and resets the backoff (a night of failed tries in
  the background no longer leaves a long wait).
- **App start on a slow network:** the service worker serves the cached app
  if the network hasn't answered a page load within 2.5 s (a phone whose
  radio is just waking), or if it answered with a server error; the network
  answer still updates the cache, but a new app shell replaces the cached one
  only once all the files it loads are cached too (no blank start offline
  after a deploy), and an HTML fallback page is never cached as an asset.
  When a new shell is kept, the `/assets/` files the old one named and the
  new one doesn't are deleted (parts loaded on first use, like the QR
  reader, are fetched again then). The demo (`/demo*`) is never cached, nor
  a partial answer (206, what Safari asks for media); a cache that can't
  take a copy never fails the request.
- <a id="device-clock"></a>**A wrong device clock:** every signed request carries the device's time,
  and the server takes nothing more than 2 minutes off. The app learns the
  server's time from the `Date` header of answers it gets anyway (signed
  requests, `/version.json`), from `Cha7-Now` on a refusal for a stale
  time, and from `now` in the inbox's `hello`; it keeps the difference
  (kv `clockOffset`) and signs with the corrected time (`clockNow()`,
  `signedFetch` in `web/src/lib/clock.ts`, `ClockEstimate` in
  `shared/src/clock.ts`). A clock within 5 s is left alone; a new
  difference counts only when two of the last three answers agree. Message
  times, edit and delete windows, timers, view once and the rotating keys'
  days use the corrected time. Settings › General says
  "This device's clock is N min fast / slow" when it is off.
  - <a id="delete-time"></a>**Deleting goes by both clocks.** What can't
    be taken back (a disappearing message that is due, a view-once
    message nobody opened in 14 days, a note out of the trash, files of
    "delete old media", old rotating keys, old seen-ids) is deleted by
    the **earlier** of the device's own clock and the corrected one
    (`sweepNow` in `web/src/lib/clock.ts`, `SafeTime` in
    `shared/src/clock.ts`). So a server that names a time far ahead
    deletes nothing on a device, and neither does a device clock set
    ahead while the server's time is known.
    - That time never runs back: the highest one used is kept (kv
      `clockHigh`, written at most every 10 minutes). A device clock set
      back, or a server naming a time long past, keeps nothing alive that
      was due. The mark only rises once the server's time was read since
      the app started, and is taken back only when both clocks agree with
      each other (within a minute) on an earlier time.
    - What is **shown** goes by the corrected clock as before: a message
      past its time is hidden at once, a view-once message past its 14
      days can't be opened.
    - The price: on a device whose own clock is behind, the deleting
      itself happens that much later (an hour behind: an hour later; a
      clock years behind: not until it is set right).
  - **Old rotating keys** are deleted only right after the inbox accepted
    a connect, by that same earlier time, and in small steps: the chain
    moves on by at most 3 days per step and at most one step an hour
    (`PRUNE_STEP_EPOCHS`, `PRUNE_EVERY_MS` in `keys.ts`; kv `fsPruned`).
    In daily use that is one day a day. After weeks away the chain
    catches up over some hours of use, and until then old keys are kept
    longer. One wrong reading of the time costs at most 3 days of the
    oldest keys, which no waiting message needs (keys are kept 9 days
    longer than a message can wait).
- <a id="edit-order"></a>**Edits from the other side, in any order:** an
  edit carries its writer's time stamp (the envelope's, under their
  signature). The row remembers the stamp of the edit it shows (`ets`),
  and an edit with an older stamp that arrives later changes nothing; two
  with the same stamp: the one whose text sorts higher, on every device
  (`Planner.change` in `batch.ts`). So all my devices end with the same
  text, however the edits were delivered. (My own edits from my other
  devices were ordered this way already, by `at`.)
- <a id="give-up"></a>**Giving up instead of looping:** five refused connects in a row (the
  site answers, the socket doesn't open), or five 401s on key lookups and
  file requests, stop automatic tries for 15 minutes; coming back to the
  app or sending tries again at once. Coming to the front, the network
  returning and similar moments force a reconnect at most once every
  30 s. A device the server keeps refusing costs about 100 requests a day
  at most (`Refusals`, `Pace` in `shared/src/clock.ts`).
- <a id="wait"></a>**The server says how long to wait:** a refusal whose end the server
  knows says it, in seconds: `Retry-After` on an HTTP answer, `wait <seconds>`
  as the reason of a WebSocket close 1013.
  - **When:** an inbox or the registry over its daily read limit, a sender
    over today's budget, a member over a daily count (passkey backup changes,
    P2P chats, invites): until 00:00 UTC. A per-minute limit (connects, sends,
    file parts, key lookups, unlocks): until the next minute. A bad signature
    or certificate, a non-member, a wrong origin: 15 minutes.
  - **Never on:** a wrong clock (the 401 with the server's time, signed again
    at once), a refused invite, 404, the silent 202 answers, a full inbox
    (nobody knows when its owner opens the app).
  - **Per target, not per server:** the app leaves only that inbox
    (`/inbox/<key>`) or that registry action (`/api/<action>`) alone. One
    contact's full inbox never stops messages to others; the invite limit
    never stops a passkey backup.
  - **No request while waiting:** the outbox keeps the message as "sending"
    without counting a failure. Only for your own inbox the banner says "The
    server asked this device to wait until 14:32." A person's action (send,
    "Try again", coming back to the app) gets one try a minute, so a raised
    limit works at once.
  - **Waits stay right:** seconds, not a time of day, so a wrong device clock
    still waits the right time. Each app adds up to 5% (at most 5 minutes)
    so not every app comes back at 00:00:00. A wait is 1 s to 25 h, whatever
    a server says. Waits over 2 minutes survive a reload (kv `holds`), with
    the time of the last try, so a reload is not a new try; the
    CLI keeps them in its state file, so `cha7 send` from cron honours them.
  - **The server keeps nothing for this:** the wait comes from counters that
    exist anyway and the clock; no row is written. A refused connect is
    taken and closed at once (a browser can't read a refused upgrade), never
    handed to the Durable Object.
  - **Why:** before, an app refused until midnight asked again every minute:
    up to 1,440 Workers and 1,440 Durable Object requests a day per inbox
    and sender, each refused. Now one. A modified app can ignore it; every
    honest one stops (`Holds` in `shared/src/wait.ts`, `heldFetch` in
    `web/src/lib/clock.ts`).
- <a id="not-reached"></a>**Can't reach the server:** five connects in a row that never reached
  the server, over at least 5 minutes, with the device online, show "Can't
  reach the server. Try another network or VPN." (and "N waiting to send."
  when messages wait). Some countries' providers block the whole `pages.dev`
  domain (Turkey, December 2026); your own domain avoids that. A short drop
  shows nothing.
- **Offline:** the dot next to the name says "offline"; the chat list adds
  "Offline · N waiting to send" only when messages wait. Inside a chat the
  same line shows only that chat's waiting messages (`countQueuedBy` in
  `web/src/lib/outbox.ts`), never other chats'.
- <a id="update-notice"></a>**"A new version is ready":** an open app checks `/version.json` when
  it comes back to the front, when the network returns and every 5
  minutes (`web/src/lib/update.svelte.ts`).
  - **It reloads by itself when nothing is lost:** when the app goes to
    the background (after 1 s), or right when it comes to the front or
    starts. Found while you use it, it only shows the Reload button; the
    next time you leave the app it reloads.
  - **Never during:** a call or P2P chat; a recording or a recorded voice
    note; the photo editor; a draft, reply, edit or picked file in the
    message box; unsaved text on a note's page; a file upload, import or forward; the lock screen
    mid-unlock; account creation, restore or device link; backup and lock
    settings being changed. Each of these calls `holdReload()`; when the
    last one ends while the app is in the background, it reloads then.
  - **App lock on:** never by itself (a reload would ask for the PIN).
    The next lock loads the new version, or tap Reload.
  - **At most once per version per tab** (`sessionStorage`
    `cha7-auto-reload`), so a cached old page can't loop.
  - **The open chat comes back:** just before the reload the app notes
    which chat is open (`sessionStorage` `cha7-reopen`, this tab only,
    read once) and opens it again afterwards, at its saved scroll
    position, so the new version doesn't look like a reset.

  The version is a hash the build works out
  (`versionFile` in `web/vite.config.ts`) over the code and styles of every
  file the app loads, now or later, with the hashes inside file names taken
  out; the build writes it into `version.json` and into `index.html`
  (`<meta name="cha7-build">`), where the running page reads its own.
  - <a id="version-json"></a>`/version.json` is
    `{"build":"<hash>","v":5,"built":"2026-12-15"}` (`shared/src/version.ts`):
    `v` is the protocol version the server speaks (`PROTOCOL_VERSION`, read
    by the build, never typed twice), `built` the UTC day of the build.
  - The update check looks at `build` **only** (`updateBuild`): a new day
    or another `v` with the same `build` is no update.
  - `v` and `built` are for another server's admin (federation): is this
    server up, and is it behind. The file is static, so reading it costs
    this server nothing, however often. It is not signed and says nothing a
    visitor could not see by loading the app.
  - The landing page's file stays `{"build":"static-site"}`: no app and no
    server behind it, so no protocol version.
  - Test: `scripts/version-test.ts` (`npm run test:version`).

  The
  **start page** (`Welcome.svelte`) is a file of its own, loaded only
  without an account, and left out of that hash: a change to its text, the
  demo, the white paper or a picture is no update for people using the app.
- **Push while the app is in front:** the live connection shows the
  message, and the service worker shows nothing. Only on Safari and every
  iPhone / iPad browser (WebKit without Chrome's name in the user agent,
  `SHOW_EVERY_PUSH`) it shows a silent notification (tag `cha7-seen`) and
  closes it at once: Safari ends a push subscription after a few pushes
  that show nothing. On Android the closing came too late or not at all,
  leaving "New message" for a message already read. Opening the app clears
  any "New message" left in the notification shade (`clearNotifications`).
  When a new app version's files are cached, the previous version's stay
  until the next one, so a page still starting on the old version keeps
  them.
- **Lost database (iOS):** iOS can drop an installed app's IndexedDB
  connection after a long time in the background. cha7 then opens a new one
  and retries the failed step once, instead of failing until the app is
  reloaded (`withDb` in `web/src/lib/db.ts`). A read that already returned
  rows isn't retried (no duplicates), the outbox list is deduplicated (an
  update can run twice), a batch of received messages is decided again from
  what the database then holds (already stored ones are duplicates, so
  nothing is applied twice), and a database call pending over 5 s or an open
  slower than 0.3 s is logged.
- **Connection log** (Settings › Devices › Connection log): on this device
  only, in localStorage (so it works even when IndexedDB is the problem), the
  last 400 events with times: page load (and whether as installed app),
  visible / hidden, network on / off, connect, open and hello times, closes
  with their code, pings and pong times, dead connections replaced, parking
  and backoff, and each received batch (how many, live or waiting on the
  server, how long decrypting and storing took, failures). No message
  content, names or keys. *Copy*
  puts it on the clipboard to send to whoever is helping.
- Receipts wait up to 3 s to be batched; **receipts of group messages**
  ("delivered", and "read" if read receipts in groups are on) wait up to
  **60 s** (`GROUP_RECEIPT_DELAY_MS`), and every batch also leaves at once
  with anything else going to that person (a message, a reaction, an edit,
  a group change). So a burst of group messages gets one receipt per member,
  not one per message, and "Delivered N/M" may update up to a minute later.
  View-once "opened" receipts keep 3 s. All go out at once when the app is
  hidden or closed (background timers freeze). The due times are pure
  functions (`receiptDelay`, `receiptsDue` in `web/src/lib/receipts.ts`,
  tested in `scripts/groups-test.ts`) and are saved with the waiting
  receipts, so after a restart the wait goes on and overdue ones leave at
  once. Waiting receipts are also saved on the device right away,
  so an app killed within those 3 s sends them on its next start. Contact changes, "file done" and "forget device" made
  while offline are sent on the next connect.
- Signed requests are only accepted within 2 minutes of the server's clock;
  the app compares its clock with the server's and says so if it is off.
- Sizes are checked before anything is queued (10 KB text, 2 KB caption), so
  nothing is "sent" that the other app would refuse. A caption over 2 KB
  (counted as it is sent: links cleaned, UTF-8 bytes) is refused before the
  composer clears anything: the photo, the caption and the quote stay. A send
  that fails before the message is queued gives back what was typed (the text
  and its quote, a single file with its caption, a voice message in its
  small player), in the chat it was written in and only while nothing else
  was started there.
- <a id="long-text"></a>**A text over 10 KB becomes a file:** sending it shows "Too long for one
  message (N KB)." with **Send as file** and **Cancel**. **Send as file** sends it as
  `note.txt` the way a picked file goes (within the admin's file size limit,
  with a reply quote or View once if those were set); the draft is cleared
  only once the file is queued. **Cancel**, or changing the text, keeps the
  draft. In every chat, groups and Notes too. Editing a message past 10 KB
  and P2P chat still refuse (`web/src/lib/longtext.ts`).
- A message of an unknown type from a contact (sent by a newer app) is not
  acked: it waits on the server and the app asks to be reloaded. At most 20
  per contact wait, and none longer than 7 days, so a modified app can't park
  junk in an inbox for 30 days. From anyone else, and garbage (bad
  signature, undecryptable), it is acked and dropped.
- Received messages are ordered by when the server got them (the queue key;
  "now" for a live delivery), so a device that catches up after a while puts
  them among my own synced messages in the right order, not all at the
  bottom; contact names are frozen
  once accepted; a stranger's text never appears in a notification.
- Backups: the app counts a backup only after you confirm the file was saved
  (a cancelled download looks the same to the browser): after the download
  the backup panel turns into one question, "Is the backup saved?", with
  **Yes, it's saved** and "No, download again"; the yellow reminder goes
  once you confirm. After a restore or a
  device link, a note offers to forget the old device (messages are kept for
  every known device). Messages that were still on their way when the backup
  was made come back as failed, with a retry button.
- Send errors show only in the chat they belong to (app-wide ones, such as a
  wrong device clock, show in any open chat and above the chat list) and say what to do: too big, clock
  off, sending too fast, or the server's daily limit.

## <a id="cli"></a>Command line (cha7 send)

`cha7` is a Node program (Node 22 or newer) that is a cha7 member of its own:
a **bot**, invited like a person. A script or an AI agent uses it to message
you, end-to-end encrypted, and (if you set that up) to take your replies as
orders. Code: `cli/` (source in `cli/src`, built to the single file
`cli/dist/cha7.mjs`); for AI agents: [`cli/SKILL.md`](cli/SKILL.md); the
short how-to: [`cli/README.md`](cli/README.md).

The easy way is one command, `cha7 bot` (Windows: `cli\cha7-bot.cmd`,
macOS / Linux: `cli/cha7-bot`): it builds, joins, remembers the passphrase
and listens for orders. By hand:

```bash
npm install && npm run build:cli
node cli/dist/cha7.mjs join --name build-bot
node cli/dist/cha7.mjs send --to me "Backup OK"
```

### Features

- <a id="cli-bot"></a>**`cha7 bot`: set up and listen in one command.** First run: asks
  for a new passphrase and the invite link, joins, and remembers the
  passphrase in the system's own store: Windows DPAPI (bound to the Windows
  user, kept as `<state>.pass`), the macOS Keychain (`security`), the Linux
  Secret Service (`secret-tool`). Every command then reads it from there
  when `CHA7_PASSPHRASE` isn't set, so `cha7 send` needs nothing else.
  Then it listens like `cha7 listen`, with an agent preset: `claude`
  (default; `claude -p {text} --continue --permission-mode acceptEdits`,
  Claude Code from PATH, the Claude desktop app's own copy, or the usual
  install folders), `codex` (`codex exec {text}`), `gemini`
  (`gemini -p {text}`), or `--run` for anything else. Orders need the
  prefix `/do` by default. The settings (folder, agent, prefix, permission
  mode) are kept in the state file for the next run. `--at-login` writes a
  Windows Startup entry, a macOS LaunchAgent or a Linux systemd user
  service; `--no-at-login` removes it; `--forget` drops the remembered
  passphrase. A job never gets `CHA7_PASSPHRASE` in its environment.

- **Its own account.** `cha7 join <invite link>` redeems an invite exactly as
  the app does (the server gets `inviteRedeem(token)`, signed by the new
  key), makes the bot's chain of rotating keys and publishes it, and sends
  the inviter the `hello` with the invite proof, so the inviter's app adds
  the bot as a contact by itself. **Whoever made the invite is the bot's
  owner**: `--to me`. A hacked machine can send as the bot, never as you.
  Run `cha7 join` without a link and paste it when asked: no shell sees it.
  On the command line the link must be in double quotes, since cmd,
  PowerShell and bash cut it at `&`; a link cut there (the inviter's
  `&c=…` missing) is refused with that explanation. A bare link without
  the word `join` is taken as `join`.
- **`cha7 send --to <me | name | key | group> [--file path] [text | -]`.**
  Text from the arguments, from stdin with `-`, or from a pipe. Links are
  cleaned like in the app (`cleanLinks`). `--file`: any file within the
  server's file limit (10 MB by default, 25 MB at most), encrypted in chunks and uploaded like
  the app's; a PNG, JPEG, GIF or WebP (decided by the first bytes, and only
  if its pixel size can be read and no side is over 8192) goes as a picture
  the app shows, anything else as a `file` that is only saved; `--as-file`
  forces the latter. The text next to `--file` is the caption.
- **Groups.** The bot can send to a group it is in. It comes *into* a group
  only when **its owner** sent the group's state (and so owns and signed
  it): a new group at once, an existing one with the usual "yes" (`gjoin`)
  to every member. Invitations from anyone else are ignored. Group messages
  are not read.
- **`cha7 read [--wait 10m]`.** Prints the messages the owner wrote in the
  1:1 chat with the bot since the last read, and marks them read (the owner
  sees the ticks). Nobody else's messages are ever shown. A file is named,
  not downloaded; a view-once message is never stored or shown.
- <a id="cli-listen"></a>**`cha7 listen --run "<command> … {text}"`: replies as orders.** Stays
  connected and starts the command for each order from the owner, the
  message as one argument. One job at a time, more are queued (at most 20).
  The owner is told in the chat: `Started: <first 60 characters>`,
  `Queued (n ahead)`, then `Done (exit 0)` with the last 20 lines of the
  command's output (cleaned of colours and control characters, at most
  3 KB), or `Failed (exit n)` with the end of its error output. `/status`
  says what runs and what waits; `/stop` ends the running job with
  everything it started (`/stop all` also empties the queue). `--prefix
  /do`: only messages that start with `/do` are orders. `--max-age 10m`:
  older messages never are. `--timeout 1h`: a job is ended after that long.
  `--session <id>` fills `{session}` (e.g. `claude -p {text} --resume
  {session}`); `{id}` is the message's id.
- <a id="cli-alive"></a>**It says it's alive.** When `cha7 bot` or
  `cha7 listen` starts listening, the owner gets one message:
  `build-bot is listening on <computer name> (agent: claude, folder: shop)`
  (the folder's last part only, never its path; for `cha7 listen` the agent
  is the program's name). On a clean stop (Ctrl+C, SIGTERM):
  `build-bot stopped listening on <computer name>`. Both are best effort:
  the first is queued like any reply and goes out with the first
  connection, without holding the start back; the second gets 4 seconds
  and is dropped if it can't leave (late, it would be wrong). Once per
  start, not per reconnect. `--quiet` sends neither (with `--at-login`,
  the start-up entry carries `--quiet` too).
- **`cha7 whoami`** (exit 0 only if set up and the server took the
  connection), **`cha7 contacts`**, **`cha7 groups`**. `--json` on every
  command; `--profile <name>` for more than one bot.
- **Every run that connects also empties the bot's inbox**: what waited is
  received, the few kinds that matter are taken (below), and everything is
  acked, so nothing piles up on the server.
- **Exit codes:** 0 ok; 1 failed (network, server, refused); 2 not set up,
  wrong passphrase or bad usage. Errors are one short line on stderr.

### The state file

`~/.cha7/<profile>.json` (default profile `default`; `CHA7_HOME` moves the
folder, `CHA7_KEYFILE` names the file). It holds the account seed, the chain
of rotating keys, the membership certificate, the server's address and
its public key (asked for with proof at the join; what the bot signs for
the server [names that key](#signed-for-server)), the
owner, the names and groups the bot knows, other people's rotating keys, the
ids it has seen, the owner's messages not yet read, and what still has to be
sent.

- **Encrypted at rest:** scrypt (N = 2^17, r = 8, p = 1, as for backups) →
  XChaCha20-Poly1305, a fresh nonce on every write, the header (format,
  scrypt parameters, salt) as associated data. The passphrase comes from
  `CHA7_PASSPHRASE`, or is asked for without echo when there is a terminal
  (twice when the file is made; at least 8 characters). It is never printed
  or logged; neither is the seed.
- **Written safely:** a temp file, `fsync`, then a rename; mode 0600 (folder
  0700) where the system has such modes. Every change is made under a lock
  file on a fresh read, so `cha7 listen` and a `cha7 send` started by its job
  never write over each other.

### Protocol

Nothing new on the wire and nothing changed on the server: the bot is an
ordinary member. The CLI imports the app's own modules
(`shared/src`, and from `web/src/lib`: `e2e.ts`, `keys.ts`, `identity.ts`,
`groups.ts`, `text.ts`, `blobcrypt.ts`), so envelopes, signatures, the
key chain and the group rules are the same code, not a second
implementation.

- **Connect:** the WebSocket URL signed as in the app (`cha7-auth-v1`), with
  the app's address as `Origin` and a device id of its own. After `hello` it
  does what the app does: `prune` (delete rotating keys past their time),
  then `sync` with what the inbox holds: the first run publishes the chain
  with mode `first`, later runs top up 35 days ahead with `add` once fewer
  than 28 are left. A bot that did not run for weeks still has every key
  (the chain) and publishes from today on. It then sends its `contacts`
  frame: the owner as `accepted`, members of its groups as `group`.
- **Waits:** a `Retry-After` answer or a close 1013 `wait N` holds that inbox
  or action like in the app ([the server says how long to wait](#wait)).
  The bot has no person's try: `cha7 send` to a held inbox sends nothing
  and says until when, `listen` reconnects after the longer of its own back-off and the
  wait, and the outbox skips held inboxes without counting a try.
- **Send:** sealed to the recipient's rotating key: the one learned from
  their envelopes (kept in the state file), else `GET /inbox/<pub>/key`
  (signature and expiry checked). Signed, `POST /inbox/<pub>/send` with the
  certificate and `Cha7-Push: 1`. On 410 the key is looked up again and the
  message sealed once more. A group message is the same payload and id
  sealed once per member. A file is uploaded to the recipient's inbox, a
  group's file once to the bot's own inbox with the members as readers.
  A chat's disappearing-messages timer (the owner's, or a group's) is
  honoured: what the bot sends there carries its `ttl`.
- **Receive:** each envelope's signature is checked (strict Ed25519) and it
  is opened with the chain; then, by kind: a message from the **owner's 1:1
  chat** is kept for `read` / `listen` (a `delivered` receipt goes back; an
  `edit` or `delete` by the owner changes or removes one not used yet); a
  `gstate`, `gjoin`, `gleave` keeps the bot's groups right, judged with
  `judgeGroupState`; a `timer` from the owner or a group member is noted.
  Everything else is dropped: other people's messages, group messages,
  receipts, reactions, pins, calls, sync, and types this build doesn't
  know. All of it is acked. Files sent to the bot are let go (`blobdone`),
  not downloaded.
- **Things that must arrive** (the `hello`, a group "yes", the results of
  jobs) are queued in the state file and sent again on later runs until the
  server took them (at most 20 tries or 7 days).

### When a message is an order

`cha7 listen` runs something only if **all** of this holds (`judgeOrder` in
`cli/src/orders.ts`); anything else is logged with its reason (never its
text) and ignored:

1. the envelope is signed by the **owner's key** (checked like every
   envelope) and addressed to the bot;
2. it is a **1:1** message (no group id);
3. it is a plain **text** payload: not view once, not forwarded, and no
   edit, reaction, delete, file, contact, location or pin;
4. its id was **never judged before** (kept in the state file; claimed
   under the file lock before anything runs, so two listeners can't both
   run it);
5. the sender's time stamp is not older than `--max-age` (default 10
   minutes) and not more than 2 minutes in the future;
6. with `--prefix`, the text starts with it (the prefix is cut off).

`/status`, `/stop` and `/stop all` pass the same checks.

**No shell.** The `--run` template is split into arguments once, when
`listen` starts: spaces separate; `"…"` and `'…'` keep spaces together;
inside double quotes `\"` and `\\` are a quote and a backslash; every other
backslash is plain (Windows paths work); nothing else is special. `{text}`,
`{id}` and `{session}` are replaced only where they are a **whole
argument** (`--prompt={text}` is refused at start). The command is started
with `spawn(file, args, { shell: false })`, so quotes, `$`, backticks, `;`,
`|`, `&` and newlines in a message are just characters of one argument. A
message that starts with `-` could still be read by the program as one of
its options: where the program allows it, put `--` before `{text}`, or
give the text as the value of an option (`-p {text}`).

**Windows and `.cmd`.** Node refuses to start `.cmd` / `.bat` files without
a shell, and `cmd.exe` would parse the message. So the program is looked up
by the CLI itself (`PATH`, `PATHEXT`; the current folder is not searched):
an `.exe` is started as it is; a `.cmd` that is an **npm launcher** (as
`claude.cmd` is) is replaced by what it does (`node <its script>`, or the
program it names), read from the launcher's last line (`npmShimTarget` in
`cli/src/template.ts`); a launcher for another interpreter, and any other
`.cmd` / `.bat`, is refused with a hint to give the real program
(`--run "node C:\path\cli.js {text}"`).
`/stop` ends the whole process tree (`taskkill /T /F`; on other systems the
job's process group gets SIGTERM, then SIGKILL after 5 s).

### Security

- The bot's key is only ever in memory and in the encrypted state file.
  Nothing secret is printed; `CHA7_DEBUG=1` adds connection events, never
  message text or keys.
- What reaches the bot is **data**, with one exception: orders through
  `cha7 listen`, which the bot's owner sets up on purpose. `cha7 read`
  output is information for whoever reads it (`cli/SKILL.md` tells agents
  so).
- `cha7 listen` hands the owner's words to a program. Whoever holds the
  **owner's account** (their unlocked phone, their account key) can
  therefore run that program on the bot's machine: use `--prefix`, give the
  program only the rights it needs, and turn on the [app lock](#app-lock)
  on the owner's devices.
- The job inherits the listener's environment **without**
  `CHA7_PASSPHRASE`. With the passphrase remembered by `cha7 bot`, a job
  (an agent) can still call `cha7 send`: the keyring opens for any program
  of the same system user, which is the same trust as an environment
  variable, but nothing lies around in plain text and other users or other
  machines can't read it. A job that must not send needs its own system
  user. On macOS, `security` takes the passphrase as an argument when it is
  saved, so it shows for a moment in that user's process list.
- The server address must be `https://` (plain `http://` only for
  localhost). Redirects are not followed.

### Known limits of the command line

- **Not a chat client:** only the owner's 1:1 messages are read. No message
  history, no downloads of received files, no edits or deletes of what the
  bot sent, no reactions, no view once, no calls.
- **One device per bot.** The bot account is not meant to be linked to an
  app; a bot whose chain is held by another device can't ask for it.
- **The owner is fixed** at join time (the inviter). To change it, make a
  new bot (`--profile`).
- **202 is not "read".** Exit 0 means the recipient's server took the
  message. As everywhere in cha7, a removed or blocked sender also gets 202.
  If the owner's app did not take the `hello` (the invite was made on
  another device, or its record was lost), the bot's messages arrive as a
  message request.
- **A group send is "ok" if one copy went**; members it failed for are named
  on stderr.
- **Orders need the bot's clock to be right** (within `--max-age`), and a
  message sent while nobody listened is not run later than `--max-age`.
- **A job that never ends** blocks the queue until `/stop` or `--timeout`.
- **"Stopped listening" only on a clean stop.** A crash, a kill, a closed
  terminal window on Windows, a power cut or a lost connection says
  nothing: no "stopped" message does not mean the bot is up (`/status`
  does). A bot that a service manager restarts in a loop says "is
  listening" each time; `--quiet` stops that.
- **Receipts are sent** (`delivered` when a run takes a message, `read` on
  `cha7 read` or when an order is accepted), whatever the owner's own
  read-receipt setting is.
- **Pictures go as they are:** unlike the app, the command line does not
  shrink a picture or strip its metadata (GPS, camera), and sends no
  preview.
- Tests: `npm run test:cli` (unit tests, and the built program against a
  stand-in server on 127.0.0.1 with a test owner that uses the real
  crypto); `npm run smoke:cli` against local dev servers
  (see [Development](#development)).

## <a id="tui"></a>The account in a terminal (cha7 tui)

`cha7 tui` makes a computer's terminal one more **linked device** of your own
account, like a second browser. (The bot of [`cha7 send`](#cli) is the other
way round: an account of its own.) Chats, groups, files, notes, Send later,
reminders and search work in it.
Since you build it from source, nobody can change it from the website.

Needs Node 22.13 or newer (its built-in SQLite). Build it with
`npm install && npm run build:cli`: that makes `cli/dist/cha7.mjs` and, beside
it, `cli/dist/cha7-tui.mjs`. The two files belong together; the bot's commands
never load the second one.

```bash
node cli/dist/cha7.mjs tui link      # once
node cli/dist/cha7.mjs tui           # the chat screen
node cli/dist/cha7.mjs tui status
node cli/dist/cha7.mjs tui unlink
```

### Commands

- **`cha7 tui link ["<link>"]`.** On another device: Settings › Devices ›
  Link a new device. The command asks for the link (paste it; or give it in
  double quotes), a new passphrase (at least 8 characters, twice) and the
  8-character code. Everything that can fail on this computer (Node version,
  folder, passphrase, profile already in use) is checked before the link is
  used, because a link works once. After a mistyped code the download is
  kept: the same command with the same link and passphrase carries on. A link
  that is cut short never leaves a profile that starts.
- **`cha7 tui status [--wait <time>]`.** Connects, prints profile, server,
  device name, number of chats and online yes or no. Exit 0 online, 1 not.
  It leaves at once, so messages that wait on the server may stay there;
  `--wait 10s` stays connected that long first and takes them in. `--json`
  for scripts.
- **`cha7 tui unlink`.** Asks for a "yes", then deletes this device's copy of
  the account and the remembered passphrase. The account still lists the
  device: the server takes "forget this device" only from *another* device, so
  forget it there too. Until then the server keeps storing messages for it.
- `--profile <name>` is another account. Without a terminal the passphrase
  comes from `CHA7_PASSPHRASE`, and the link and the code from standard input,
  one per line.

### <a id="tui-screen"></a>The chat screen

`cha7 tui` alone opens it. It needs a real terminal (else exit 2 with a
sentence) of at least 30 x 9 characters. From 80 columns the chat list stands
beside the chat; below that, one of them is shown at a time. `F1`, or `?` in
the list and on a message, shows all keys. `NO_COLOR` is respected; nothing is
told by colour alone, and "sent", "delivered", "read" are words.

- **Chat list.** Up/Down, Enter opens. Letters find a chat by its name or its
  last line, `/words` and Enter searches the messages of all chats. `/starred`,
  `/scheduled`, `/reminders`, `/add`, `/group`, `/sound`, `/help` and `/quit` run as commands
  there too; to search for such a word, type `/find starred`.
- **Writing.** Enter sends, Ctrl+J is a new line. Pasted text lands in the box
  and is never sent by itself, whatever line breaks it holds. What you typed is
  kept as a draft. Esc goes back to the list, Ctrl+C twice quits.
- **Messages.** Up from the box chooses one: `r` reply, `e` edit, `x` react (one of the six),
  `d` delete, `t` try again, `s` star, `p` pin, `q` go to the quoted message,
  `f` forward, `v` read on a page of its own;
  with a file also `w` save, `o` open, `g` load it. Deleting, pinning, saving
  and opening ask first and only Enter, half a second later at the earliest,
  says yes: any other key cancels and what is typed right behind it is
  dropped. So a word typed there by mistake ("delivery") changes nothing.
- **Commands** in the box: `/info` (safety number), `/members`, `/timer`,
  `/mute` (with a time: `/mute 8h`), `/pin`, `/archive` (and their `un` forms), `/unread`, `/receipts`,
  `/file`, `/save`, `/react` and any emoji for the chosen message (alone: takes
  yours back), `/later`, `/scheduled`, `/remind`, `/reminders`, `/starred`, `/add`,
  `/group`, `/sound`, `/find`, `/pinned`, `/accept`, `/block`, `/decline`,
  `/join`, `/ignore`, `/leave`, `/quit`. `//` starts a message with a slash.
- **Message requests** can't be answered before `/accept` (the app lets you
  write, which accepts them).
- **Text from other people can't steer the terminal.** Control characters,
  escape codes and marks that turn the reading direction around are taken out
  or shown as a sign, in messages, names, group names and file names. Right-to-left
  text is kept in its own place in the line. No window title, no links and no
  mouse capture: select and copy with the mouse as in any terminal.

**Read state.** A chat counts as looked at only while it is open *and* a key
was pressed in it within the last 60 seconds; not while the window is in the
background (where the terminal says so). So a terminal left open marks nothing
as read. Read receipts are off at first, as on every new device:
`/receipts on`, and for groups `/receipts groups on`.

### <a id="tui-more"></a>Forward, Send later, reminders, checklists, contacts, groups

These use the app's own code and limits, and what they change shows on your
other devices as if it had been done in the app.

- **Forward** (`f` on a message): a list of chats. Letters find one, Tab ticks
  up to three, Enter goes on, and a second Enter confirms the names. View once
  messages, locations and files that aren't on this device can't be forwarded.
- **Starred messages:** `/starred` in a chat lists that chat's, `/starred all`
  (or `/starred` in the chat list) those of every chat, newest first, 500 at
  most. Enter opens the chat at the message, Esc comes back.
- **[Send later](#send-later):** `/later 18:00` opens a line for the message; a reply
  you had started goes with it. Enter there schedules, Esc puts the text into the
  message box. Only in chats with one person, 7 days ahead at most, as in the app.
  `/scheduled` lists what waits: Enter on one, then `s` send now, `e` change the
  text, `t` change the time, `d` delete.
- **[Reminders](#remind-me):** choose a message, type `/remind tomorrow 9:00`; `/remind off` takes
  it back. The message shows the time. `/reminders` lists them all: go to the
  message, change the time, remove. Four weeks ahead at most.
- **Times** for both: `18:00`, `9am`, `tomorrow 9:00`, `fri 14:30`, `24.12. 9:00`,
  `in 2 hours`, `2h`. What isn't understood as a whole is refused, never guessed.
- **Long notes and checklists:** `v` opens a message on a page of its own, a long
  note in full. In your own notes, Up/Down goes from task to task and Space (or
  Enter) ticks it. Letters do nothing there, and a space typed within a word or
  sentence ticks nothing.
- **Add a contact:** `/add` and their link (or `/add` alone, then paste it), then the
  name you want to see. With a shared contact chosen, `/add` adds that one. A
  contact on another server is named as such first.
- **Make a group:** `/group Trip`, Tab ticks the contacts (two at least), Enter,
  Enter. Changing a group later is done on another device.
- **Sound:** `/sound on` makes the terminal's own short sound (the bell character)
  for a new message nobody is looking at, and for a reminder; at most one in three
  seconds, none for muted chats. It is **off at first**, kept per device, and shows
  nothing: not who, not what. Some terminals turn it into a flash or keep it
  silent; `/sound on` plays it once so you hear which.

### <a id="tui-files"></a>Files

- **Receiving** follows the app's auto-download default: everything is loaded
  by itself and kept in the encrypted storage. A file that failed, is gone from
  the server or was removed here says so, and `g` tries again or asks your
  other devices.
- **Saving** (`w`, or `/save <folder or path>`) writes a plain, **no longer
  encrypted** copy into the Downloads folder (as Windows or XDG name it, also
  when it was moved; `CHA7_DOWNLOADS` overrides it). It never replaces a file
  ("name (2).pdf"). The sender's name is cleaned: no path parts, no invisible or
  direction characters, no names or signs Windows treats specially, and its real
  ending stays visible. The copy is marked as downloaded on Windows and macOS.
- **Opening** (`o`) only takes photos, videos and sound, told by the file's
  first bytes, never by its name: a program named `holiday.jpg` is refused. The
  system's own viewer gets a readable copy named by cha7 (`photo-1.jpg`) in the
  profile's `open/` folder, and no shell is involved. The copy goes when cha7
  ends, when its message is deleted or disappears, and, after a crash, at the
  next `cha7 tui`, `status` or `unlink`. A viewer may keep traces of its own.
- **View once** is never shown, saved or opened here, so it can still be opened
  on a phone.
- **Sending:** `/file <path>` (typed, pasted or dragged into the window) shows
  what goes, takes a caption, and Enter sends. **Several files:** drag them in
  together, or put each path in quotes: at most ten, 40 MB together. Two or more
  photos go as one album, first; then the other files one by one. The caption
  and the reply go with the first. If one of them is missing, too large or
  changed since you chose it, none is sent. Deleting the
  message stops a running upload. After quitting, an upload starts again from
  its beginning at the next start.

**Hidden data in photos.** The app redraws a photo before it sends it, which
drops where, when and with what it was taken. A terminal can't redraw, so
`cli/src/tui/strip.ts` takes JPEG, PNG, WebP and GIF files apart and builds them
again from only the parts needed to show them: EXIF (place, camera, time), XMP,
comments, small previews and anything behind the picture's end go. What stays is
the picture itself, unchanged, its colour profile, and for a JPEG that is stored
turned a 26-byte note saying so. **It fails closed:** a picture that isn't
understood to its last byte is not sent as a photo, only as a plain file after a
clear warning and a `y`. The same goes for HEIC, TIFF, raw photos, all videos and all
sound but MP3 (which goes without its tags). Photos keep their full size and have
no small preview, so they use more of the server's space than the app's.

### <a id="tui-search"></a>Search

`/find words` in a chat, `/words` in the list for all chats: the app's own
search and rules (at least two letters, 500 results at most, `#tag` finds tags,
never view once or deleted messages). The hit stands in [brackets]. Enter opens
the chat at that message, Esc goes back to the results and then to where you
were. Looking at results marks nothing as read.

### How it behaves

- **An ordinary device, no server change.** Like any linked device that is
  closed, it makes the server keep messages and files for it until it connects
  or is forgotten. It calls itself "cha7 TUI on Windows" (or Mac, Linux).
- **Your phone still gets its notifications** while nobody presses a key here.
- **Calls are left alone:** it does not ring, answer, decline or say "busy", so
  your other devices ring as if it were not there.
- **Forgotten on another device:** it checks the statement signed by your
  account, as the app does, and then deletes its data. Turned away without
  that statement, it stops and deletes nothing. If the account was removed
  from the server, it says so and keeps the data.
- **One program per profile.** A second one is refused ("in use by another
  cha7 tui"): two would share one device id and take messages from each other.
  The lock goes with the process, also when it is killed.

### <a id="tui-storage"></a>What is on the disk

The folder is `~/.cha7/tui-<profile>/` (or in `CHA7_HOME`):

- `account.json`: a random database key and the server's address, encrypted
  with the passphrase (scrypt N = 2^17, r = 8, p = 1 → XChaCha20-Poly1305, the
  header as associated data; as the bot's state file). Unless it came from
  `CHA7_PASSPHRASE`, the passphrase is remembered in the system's keyring, the
  way `cha7 bot` does it, with [the same trust](#cli): programs of the same
  system user can read it.
- `db.sqlite` (and `db.sqlite-wal` while it runs): everything else, including
  the account key and received files. Every record is sealed whole
  (XChaCha20-Poly1305) under a key made from the database key, and bound to
  its table and its place, so a record that was moved or changed is refused.

**Readable without the passphrase:** the names of the tables, how many records
there are and how big, the times of messages, and which messages belong to the
same chat (a keyed hash stands for the chat). **Not readable:** who, any name,
text, file, message id, setting, key or address. Deleted and overwritten
records are removed from the files too, within seconds or at the next clean
start and stop; until then they lie there encrypted.

**The app's own code runs on it.** `web/src/lib/db.ts` is not copied or
changed: `cli/src/tui/idb.ts` offers the part of IndexedDB that it uses, on
SQLite. So the queries, their order and the all-or-nothing writes are the
app's. The chat code (`chats.svelte.ts` and what it imports) is the app's as
well, given the few browser globals it needs by `cli/src/tui/shims.ts`; push,
app updates, passkeys, the microphone, ringing and calls are swapped for
stand-ins that do nothing (`cli/src/tui/stubs`).

### Known limits of the terminal client

- Not in it: calls, P2P chats, voice recording, view once, changing a group's
  members or name, and most settings. Do those on another device.
- In the chat itself a long note shows its start; `v` shows all of it.
- Tried on Windows only so far, with Node 24. macOS, Linux and Node 22 are not
  tested.
- The Windows console draws an emoji made of several parts (a family, a flag) as
  its first part only.
- If the program is killed hard, the terminal may stay in its full-screen state
  (open a new one). No message is lost.
- It does not update itself: `git pull`, then build again.
- A contact who joined in the moment between making the link and the first start
  can show as a message request here; `/accept` settles it.
- Going back to an older Node may leave stored records unreadable (they are in
  Node's own format, which only newer versions are sure to read).

Tests: `npm run test:tui` (the app's `db.ts` on this storage against the same
on IndexedDB, result by result; what is readable in the files; killed
processes; the lock; the screen on a virtual terminal, keys, hostile text and
file names; the photo cleaner, with random damage), `npm run smoke:tui` (the built
program as real processes against a local server it starts itself: link, restart,
killed while messages arrive, forgotten with and without proof, a call, a lost
connection, chatting and files with a peer; about seven minutes. `PART=screen` or
`PART=files` runs one part). `cli/test/tui-bench.ts` measures the time per key.

## Staying within the Cloudflare Free plan

Per day: 100,000 Workers requests (shared by every Worker and Pages Function of the account), 100,000 Durable
Object requests, 5,000,000 SQL rows read, 100,000 rows written. Going over
makes requests fail until 00:00 UTC; it never costs money.

What keeps usage low:
- **Hold-and-forward:** live chats write nothing to SQL, and a message for
  an account with a device offline is [one row, written once](#one-row).
- **Cursor delivery and sequence-number acks:** connects, deliveries and
  acks read and write only the rows they touch, never the whole backlog.
- **Cheap counts:** while an inbox holds fewer than 100 messages, the count
  is a capped COUNT once per wake (at most 100 rows); from 100 on, the exact
  total and per-sender counts live in KV (one read per wake).
- **Few requests per message:** sync copies go as WebSocket frames (20 frames
  = 1 request), several envelopes to one inbox go in one POST (up to 16), and
  receipts wait 3 s (group receipts up to 60 s) so a burst gets one receipt
  and a quick reply carries it; a file forwarded to several chats is
  [uploaded once](#forward-once).
- **Refusals say how long:** an app refused until 00:00 UTC waits until then
  instead of asking every minute (up to 1,440 refused requests a day per
  inbox and sender before, one now; see [the server says how long to
  wait](#wait)).
- **Rotating keys cost almost nothing:** an account's keys are published 35
  days ahead in one WebSocket frame, about once a week (one KV write; a new
  account signs 36 keys once, the inbox checks them once). A sender gets a
  contact's key from the contact's own messages; a lookup (1 Workers + 1 DO
  request and a few rows read; not yet measured with `scripts/load.ts`)
  happens only for a first message or after more
  than 8 days of silence, and at most every 10 minutes, then up to every 6
  hours, for someone who has no key published. Rotating itself is local
  arithmetic: no request, no row.
- **Reminders and scheduled messages pay their own way:** an account that
  holds none costs exactly what it did before ([Remind me](#remind-me)):
  the inbox's one alarm is then the cleanup's, as always, and nothing extra
  is written. Setting one writes 1 to 3 rows over the open socket (the held
  envelope; once, a note that the alarm now also serves held envelopes;
  the alarm if it moves earlier); delivering it removes that row, stores a
  copy only for a device that didn't take it live, and pushes. Per account
  at most 50 reminders and 20 scheduled messages wait, and 240 `later`
  frames a minute. Locally an alarm run took 1 to 10 ms (about 100 ms when
  it handed over 4 envelopes); the Durable Object's time in memory after
  the alarm is what the free plan counts, so on a big server many due
  reminders at once are the thing to watch.
- **Fewer connects:** keepalive every 50 s (answered without waking the
  Durable Object), no reconnect while offline or hidden (unless background
  pop-ups are on), at most 30 connects a minute per inbox.
- **Daily read cap per inbox:** every inbox counts the SQL rows it reads
  (the same meter as in development) and saves the day's total every 10,000.
  Past the cap (default 300,000, admin-adjustable) it refuses work with 503
  and closes sockets with "try again later" until 00:00 UTC, so one runaway
  inbox or an unknown bug can never use up the 5,000,000 rows the whole app
  shares. The rows other people's requests make it read count too, which is
  what the next point is for.
- <a id="sender-budget"></a>**Daily read budget per sender:** the rows an inbox reads for someone
  else's request (a send, a file upload, a download by a reader of a group
  file, a key lookup) are counted for that sender, by public key. Each
  sender may use a share of the inbox's daily cap: 10% by default (30,000
  rows; the admin sets 1 to 100%). Past it, that sender gets **429** at
  that inbox until 00:00 UTC, with the text "You reached the daily limit
  for this inbox…" (their app says so and keeps the message in the
  outbox); the owner, the owner's own devices and every other sender go on
  as before. How it stays cheap:
  - *Counted exactly, per sender:* the SQL meter marks each query with the
    sender it runs for (`as(who, …)` in `worker/src/meter.ts`), one
    synchronous piece of a request at a time, so requests that overlap
    don't get each other's rows.
  - *Saved by chance, not per request:* a sender's count lives in the
    inbox's KV (`sr:<key>`: day, rows). For a request that read *n* rows it
    is raised by one whole step (1/50 of the budget: 600 rows) with a
    chance of *n* / 600, else not at all (`budgetCharge` in
    `shared/src/config.ts`). On average that adds exactly what was read,
    with about one KV read and write per 600 rows: around 50 from nothing
    to the budget, one or two a day for a contact who just chats. Nothing
    is kept in memory, so an inbox that sleeps between a sender's requests
    (they do, after about 10 s) loses no count; a sender can't stay under
    the radar by sending slowly. The price is that the cut-off is not
    sharp: a sender is stopped somewhere around the budget (in the unit
    test, 200 runs of 4-row requests stop between half and twice of it).
  - *Turned away before a row is read:* senders over budget today, and the
    owner's **block list**, are kept in one KV value (`gate`), read once
    per wake into memory. A request from either costs no SQL row: over
    budget gets 429, blocked gets the usual 202 (a blocked sender learns
    nothing). The block list there is a copy of the `blocked` rows of
    `contacts`, updated when one changes.
  - Old `sr:` counts are deleted by the inbox's alarm.
- **Malformed junk never wakes a Durable Object:** the [front door](#front-door)
  (in the Worker's fetch handler) first
  checks method, required auth fields and their shape, timestamps (within
  2 min), origin and declared body size (`shared/src/prefilter.ts`), and
  refuses with the same status the Durable Object would. Only well-formed
  requests are forwarded; the Durable Objects still do every real check.
  The prefilter checks shape, not signatures: a well-formed request with a
  forged signature or certificate still wakes a Durable Object, which then
  refuses it.
- `WITHOUT ROWID` for every inbox table except file chunks (one write per
  change instead of two; a chunk is two: the row and its key, since v16
  without a third for an index on its date), the push endpoint written only when it changes, a schema check with one KV
  read per wake, contact lists written only on change, inboxes created only
  on activation (random keys leave nothing behind).
- <a id="cold-wake"></a>**A woken inbox reads little** (inbox schema v15). Inboxes sleep after
  about 10 s, so most messages in a real chat wake one. Before v15 a woken
  inbox counted the messages it held by reading them all (up to 99 rows per
  send and per ack), and a device that connected read the whole held
  backlog again to see what it still needed. Measured on the live instance:
  about 90 rows read per request. Now:
  - *The count is a bound from two rows.* Every stored row gets an ordinal
    (`msgs.ord`, the newest one's + 1); on wake the newest and the oldest
    row give an upper bound on how many are held. Below 1,000 (the smallest
    cap) nothing needs counting; from 1,000 the exact count lives in KV as
    before. Holes only make the bound larger (an exact count, never a wrong
    refusal), and it is part of the row, so a crash can't leave it wrong.
    The rule is pure (`shared/src/stored.ts`, tested in
    `scripts/inbox-test.ts`).
  - *A read position per device* (`devices.cur`): a device that connects
    starts after what it already acknowledged; the position moves (one row
    written) only when a connect would otherwise read more than 50 rows it
    had already, and never past a message the device hasn't acknowledged.
  - *The duplicate check runs only on a resend.* The app (and the command
    line) marks a send it already tried with the header `Cha7-Retry: 1` (on
    a `self` frame: `retry: true`); only then does the inbox look whether it
    holds that envelope. A copy that slips through is harmless: apps drop
    message ids they have seen.
  - *One KV value for what every wake reads* (`hot`: schema version, owner,
    settings, gate, today's reads, the count) instead of five, and a
    contact's state read once per request.
  - *The daily clean-up* only sweeps after it dropped a stale device, and
    the next one is at least a day away (unless a shared file's grace ends
    sooner); so a message or file past the retention can stay up to a day
    longer before it is deleted.
- <a id="one-row"></a>**A stored message is one row, written once** (inbox schema v16). Rows
  written are the tightest limit (100,000 a day for everything), and before
  v16 a message for an account with a computer open and a phone off cost 6
  of them from arrival to deletion: the message, a row for the computer's
  ack, and when the phone came back a row for its ack and three deletes.
  Now:
  - *Held first for whoever is connected* ([hold-and-forward](#hold)): the
    computer's ack comes before anything is written, so the message is
    stored once, already saying that the computer has it.
  - *Who has it is part of the row* (`msgs.have`: the ids of the devices
    that have it, joined by a space; the `acks` table is gone). An ack is
    one write: the device is added, or, when it was the last one missing,
    the row is deleted. The rules are pure (`haveHas`, `haveAdd`,
    `haveAll`, `holdSet` in `shared/src/stored.ts`, tested in
    `scripts/inbox-test.ts`).
  - *Files:* a chunk has no index on its date any more (2 rows written per
    uploaded chunk instead of 3; the daily clean-up reads one row per held
    chunk instead), and with two devices the "this device has the file"
    row of the last device is never written.

  Rows written per stored message, from arrival to deletion (measured with
  `DRAIN=1` in `scripts/load.ts`; "drain" is the offline device coming
  back and taking everything):

  | Receiver's devices | before v16 | v16 |
  |---|---|---|
  | all connected and in front | 0 | 0 |
  | one connected, one offline | 6.1 | 2.1 |
  | the same, the connected one a hidden tab | 6.1 | 2.1 |
  | two, both offline | 6.2 | 3.2 |
  | the drain alone, per message | 4.0 | 1.0 |

  (Two offline devices: the insert, the first device's ack adds it to the
  row, the second one's deletes the row. Not measured, by design: a single
  device that is offline costs 2 as before, the insert and the delete; a
  single device that is a hidden tab and acks cost 2 and now costs 0, which
  the smoke test checks.) Rows read went down with them:
  the drain reads 3.1 rows per message instead of 9.1. A file of 7 chunks
  (10 MB) costs 22 rows written from upload to deletion with one device
  (29 before) and 25 with two (34 before).

Measured with `scripts/load.ts`, which sends the way the app does, against a
warm Durable Object (the inbox already awake). "With the drain": the
offline device has come back and taken everything, so every row is gone
again; a conversation stores two envelopes per chat message for an account
with a device offline (the message or its receipt, and the owner's own
sync copy):

| per chat message (a conversation) | receiver online | receiver has a device offline | the same, with the drain |
|---|---|---|---|
| Workers requests | 1.02 | 1.02 | 1.02 |
| Durable Object requests | 1.13 | 1.18 | 1.18 + the connect |
| SQL rows written | 0.1 | 2.1 (4.1 before v16) | 4.2 (12.2 before v16) |
| SQL rows read | 1.3 | 1.8 (3.8 before v16) | 7.9 (21.9 before v16) |

In real chats with pauses the Durable Object goes to sleep between messages,
so most messages find it asleep. Measured cold (a pause of 11 s before each
message, so every send wakes the inbox; per message: wake + send + the online
device's ack; `PAUSE_MS`, `BACKLOG`, `RECONNECT` in `scripts/load.ts`), before
[schema v15](#cold-wake), with v15, and with [v16](#one-row):

| Cold inbox | Rows read before v15 | v15 | v16 | Rows written before v15 | v15 | v16 |
|---|---|---|---|---|---|---|
| All devices online, nothing held | 12 | 6 | 6 | 0.1 | 0.1 | 0.1 |
| A device offline, 75 held | 145 | 11 | 9 | 2.0 | 2.0 | 1.0 |
| A device offline, 1,200 held | 50 | 14 | 9 | 3.5 | 5.0 | 2.0 |
| A reconnect, 75 held (per connect) | 159 | 40 (first one ~160, then ~9) | 26 | 1.0 | 1.2 | 1.2 |
| The offline device comes back, 75 + 10 held (per message it takes) | | 9.1 | 3.1 | | 4.0 | 1.0 |
| The same, 1,200 + 10 held | | | 3.0 | | | 1.9 |

(The 1,200 case "before" had 3 of 10 sends refused at the per-sender cap,
so its writes aren't comparable. Once 1,000 or more may be held, the exact
count is kept in KV, one more row written per stored and per deleted
message: that is the second row at 1,200. The last two lines are the
drain, `DRAIN=1`: it was not measured before v15, nor at 1,200 with v15.
On a local server other inboxes' clean-up alarms run during these
measurements; the numbers are the receiving inbox's own wake, send and
acks.) A wake costs no extra request, since
membership answers are kept for a week (one registry request per sender,
inbox and week). Expect roughly **1 Workers + 1.2 DO requests per message**.
Ceilings, roughly:

| Free plan daily limit | ≈ chat messages per day |
|---|---|
| 100,000 Workers requests | ~50,000–98,000 |
| 100,000 Durable Object requests | ~80,000 |
| 100,000 rows written | no limit while receivers are online; ~24,000 if every receiver keeps a device offline (4.2 rows per message until the device has come back; ~8,000 before v16, at 12.2) |
| 5,000,000 rows read | ~400,000 (cold, about 9 rows per message, and 3 more for each stored one when the device takes it) |

Fixed costs come on top: each app open or reconnect is 1 Workers + 1 DO
request and a handful of rows; photos, videos, audio and files cost a request and a few
rows per 1.5 MB chunk each way (7 chunks for 10 MB, 17 for the largest
file, 25 MB; written: 2 rows per chunk for the upload and 1 for its
deletion, 3 and 1 before v16). Stored files also count toward the Free plan's 5 GB of
Durable Object storage for the whole account, which is why the file quotas
(200 MB per inbox, 50 MB per contact) stayed where they were when the file
limit went up to 25 MB.

<a id="quick-wins"></a>**Fewer rows written (December 2026).** Five small changes, no new
envelope (the plan with the numbers behind them: `docs/plans/server-cost.md`):

- A connect writes no row: the URL isn't made single-use with a stored
  nonce any more, the socket answers a [challenge](#ws-challenge) instead.
- A push writes no row: the 15 s gap between two pushes to a device is kept
  in memory.
- A device's "last seen" is written once a day, not once an hour; my other
  devices get the exact time over their sockets (`devseen`) on every connect.
- A "member" answer is kept 7 days, not 1 (a "not a member" one still 1 day).
- A second device of mine doesn't send "delivered" again.

Measured with `scripts/load.ts` (which now has push subscriptions, like a
real phone) and `npm run smoke:rows`; `setAlarm` now counts as the one row
Cloudflare bills it as:

| Rows written | before | after |
|---|---|---|
| A reconnect | 1 (2 in real use) | 0 |
| A message to an account with 2 closed devices, push on | 2.4 | 1.4 |
| 5 such messages, both devices then take them | 29 | 17 |
| A fast live chat, per message with the drain | 4.2 | 4.2 |
| The second device's "delivered" to a closed sender | 2–4 rows, 1 Workers + 1 DO request | not sent |

**Group chats cost per member.** There is no fan-out on the server: the
sender's app makes one request per other member, so a message to a group of
*M* people costs about **(M − 1) × the 1:1 cost above** (≈ (M − 1) Workers +
1.2 × (M − 1) DO requests, rows as in the table per receiving inbox), not
yet measured with `scripts/load.ts`. Rows written follow the envelopes: a
message to a group of 4 whose members each keep a device offline is about
7 stored envelopes (3 copies of the message, their receipts, the sender's
sync copy), so about 14 rows written since schema v16 (2 each) where it
was about 42 (6 each); worked out from the 1:1 measurement, not measured.
Receipts come on top as in 1:1: each
of the M − 1 readers sends "delivered" and later "read" to the sender
(batched for up to 60 s in groups, riding with replies), so a busy group of
10 can cost around 9 sends + up to 18 receipts per message (9 with read
receipts in groups off, the default: "delivered" only; fewer when several
messages share one batch): about 25 times a 1:1
message. That is why *Max group size* starts at 3 and stops at 10; at 3 a
group message costs about 2 sends + up to 4 receipts. Every request goes to
a different inbox, so no inbox's daily read cap is strained more than by
1:1 traffic, and the 50-subrequests limit is never in play (no request
fans out). A group state change (`gstate`), a leave and a "yes" to being
added (`gjoin`) are one envelope per member, like a message. Nobody writes
to a member who was added and hasn't joined, so an unanswered invitation
costs nothing after the one state. A view-once message costs what any
message costs; its `opened` receipt is one more receipt (batched with the
others), and nothing is added on the server. Group media is cheaper than M − 1 uploads: one
upload (1 request per 1.5 MB chunk) to the sender's inbox, then one
download request per chunk and reader, each reading 2 to 3 rows and writing
one (the reader's chunk mark) in the **sender's** inbox; a membership check
with the registry at most once per reader, inbox and day. The contact list
an app sends on connect also names group-only members: one row read each.

The app lock costs requests only when it is used: one request (a few rows)
to set it, change the PIN or the panic PIN, or remove it, and two per PIN
unlock (`open`: one row read, one written; `ack`: the same; a wrong PIN is
one request, one row read and one written).
Biometric unlock makes no request. The Pages Function refuses lock requests
that aren't a small JSON POST from the app's own origin before any Durable
Object wakes, and an unlock try with an unknown lock id writes nothing.

<a id="passkey-backup-cost"></a>**The passkey backup** costs, per account
that turned it on: at most **one upload a day** while the app is open (1
Workers + 1 registry request, about 3 rows read, 2 written: the data blob
and the day's counter), and nothing on a day without a change or without
the app (plus one read of the list, `pklist`, on a device that does not
know the account's passkeys yet, and one after a passkey was saved on
another device). Saving a passkey is 5 requests (the list, data, wrap,
the test fetch, the list), a check or a restore is 1 (2 rows read; a
check of a passkey from before 23.12.26 is followed once by a list, a
`pkput` and an upload), opening Settings › Backup is 1 (the list). The
data blob (at most 256 KB per account, usually a few KB plus about 1.7 KB
per saved passkey for its copy of the chain) and up to 8 wraps with
labels of about 2.3 KB each count toward the 5 GB of storage. Not measured with `scripts/load.ts`. All of it goes to the one
registry object, whose daily read cap (admin setting) covers it.

<a id="signed-limit"></a>**One member can't use up the registry.** Every
signed registry action (an invite, relay credentials, the passkey backup's
list, save and delete, deleting the account) reads and writes rows of the
one registry object, and all members share its read cap. So each member
has a count of their own (`shared/src/protocol.ts`):
**60 a minute** (`REGISTRY_SIGNED_PER_MINUTE`) and **2,000 a UTC day**
(`REGISTRY_SIGNED_PER_DAY`); past it the answer is 429 with the wait
("Too many requests. Wait a minute." / "Too many requests today. Try
again after 00:00 UTC."), given from memory with nothing read. The app
makes a handful a day (the admin page asks only when a tab is opened or
Refresh is pressed; nothing polls on a timer), so nobody meets it in
normal use. The count is checked after the signature, so only the key's
owner can use it up. The day's count is stored 10 ahead
(`REGISTRY_SIGNED_BLOCK`, kv `sg:<key>`: one row written per 10 actions,
one read when the registry sees the member again after it was out of
memory), so a registry that sleeps in between never counts fewer than
were made; a member whose actions each fall in a separate wake has at
least 200 a day. **The admin is never refused.** The other limits
(invites per member, TURN credentials, link drops, passkeys) are
unchanged.

**The admin can always remove a member.** When the registry's read cap of
the UTC day is reached, everything answers 503 until 00:00 UTC except
the admin's own **settings** (to raise the cap), **usage** (to see why)
and **remove**: a remove signed by the admin goes through; one signed by
anyone else gets the same 503, with nothing read for it.
**The open door:** `GET /api/pkget` needs no login (a device that restores
has no account yet), so anyone can call it. Each call costs **1 Workers
request** (the Pages Function) of the account's shared 100,000 a day; an
id that isn't 22 base64url characters dies in the prefilter, a well-formed
one costs 1 registry request too, and at most 60 a minute get as far as
reading 2 rows (the rest are answered 429 from memory). So a flood can't
use up rows, but it can use up requests, as a flood of any other `/api/*`
or `/inbox/*` address can; on `pages.dev` no zone rate-limiting rule can be
put in front (on a custom domain one for `/api/pkget` is worth adding).
The Worker's code runs only on `/inbox/*` and `/api/*` (`run_worker_first`),
as before: nothing new runs for this.

Group messages have not been measured under load yet.

```bash
WORKER_LOG=<path to wrangler dev log> node scripts/load.ts 25 online   # or: offline
```

The dev meter (`[meter]` lines in the worker log, `DEV_MODE=1` only) sums
rows per request, SQL and the Durable Object's key-value store alike (billed
the same: a `get` is one row read, a `put` or `delete` one row written, a
`list` one row read per entry); measure before and after any server change.
The daily read caps and the per-sender budget count the same rows, so they
now see key-value reads too (a few per wake). Each start of an inbox logs
`[meter] inbox:wake … id=<start of the object's id>`, socket frames are
labelled by type (`inbox:frame:ack`), and `…+settle` lines are an event's own
bookkeeping after it was counted.

Cold starts, a held backlog and reconnects are measured with `PAUSE_MS`,
`BACKLOG` and `RECONNECT` (the exact commands, for bash and PowerShell, are
at the top of `scripts/load.ts`). What a stored message costs until it is
deleted: `DRAIN=1` (the offline device comes back and takes everything),
with `AWAY=1` (the online device is a hidden tab) or the third argument
`none` (both devices offline). A file: `FILE=7` (chunks). A schema
migration with real rows: `KEYS_FILE` with `STOP=1` on the old Worker, then
`KEYS_FILE` with `DRAIN=1` on the new one. Run one at a time: on a local
server every run (and every smoke test) makes itself the admin.

## Known limits

A summary of the security side, with a threat model and a comparison with
Signal, WhatsApp and Telegram, is in the [white paper](WHITEPAPER.md).

- <a id="limits-code-delivery"></a>**The app's code comes from the server.** cha7 is a web app: each
  start with a network loads its code from the instance (Cloudflare Pages;
  the service worker only keeps a copy for offline use). Whoever controls
  what the instance serves (the operator, someone who takes over its
  Cloudflare or GitHub account, or Cloudflare) could serve a modified app
  that sends keys or messages elsewhere, to everyone or to one person, and
  nobody would notice. End-to-end encryption protects against a server that
  stores and relays; not against one that also writes the client. There is
  no app-store signing and no check that the served code is the code in
  this repository. Run your own instance, or trust whoever runs it.
- **Forward secrecy is the light version** (see [Rotating keys](#rotating-keys)). A stolen
  device, account key or backup file does not open messages sent more than
  about 40 days before (1 day rotation + 7 days of sender slack + up to 30
  days retention + 2 days margin; less if the admin lowers the retention).
  It does open the last 40 days and everything after: there is no key per
  message agreed with the other side and no recovery after a theft, because
  all devices of an account share one chain of keys. After a theft, make a
  new account.
- <a id="limits-notes"></a>**Notes, what they don't do yet:** a long note
  whose file is lost before another device fetched it is not asked for
  again (that device keeps the title and tags only, until the next edit).
  An app version from before long notes shows such a note as its caption
  only: update every device. The list view draws 60 cards at a time (more
  as you scroll), not only what is on screen. Imported notes are not marked
  as imported, and a note marked pinned (Keep, or `pinned` in front
  matter) comes in unpinned. Two devices editing
  one note offline: the older edit is lost ([newest wins](#notes)).
  [Trash](#notes-trash): a device offline past day 30 may delete a note
  before a Restore from another device reaches it. One trashed photo in the
  middle of an album splits the album's grid in the chat view in two. A
  long note purged before this device fetched its file leaves the server
  copy to run out by retention. A backup keeps the trash as it was, so
  restoring an old backup can purge its old trashed notes at once.
- <a id="limits-later"></a>**Remind me and Send later, what they don't do
  yet:** 4 weeks (reminders) and 7 days (scheduled messages) at most; no
  repeating reminders; Send later is text in 1:1 chats only (no photos,
  files, view once or groups). With cha7 closed the notification says only
  "New message". An original I deleted while this device was offline still
  gets its reminder (with its quote); one the other side deleted keeps its
  reminder [without the words](#remind-me), on the devices that have the
  message. A reminder set again for a message whose earlier reminder
  already arrived: if the other side then deletes the message, the earlier
  reminder's row is found by a walk over Notes, so it loses the words too. Undo after "Delete for me" brings the
  message back but not its reminder. A delivered reminder shows the
  original as it is now only for a note in the loaded part of Notes, else
  the quote saved when it was set. The typed `remind me …` form is English
  only and works in the Notes message box, not on the New note page or
  with a reply quote. The bell isn't drawn on a bare photo or video bubble
  (the menu still shows the time). Old delivered reminders stay in Notes
  until deleted.
- **No deniability:** every envelope carries the sender's signature. The
  app checks it and drops it, so a device (or a backup) holds only the plain
  text, which anyone could have typed. The signature exists only on the
  envelope while it travels and waits on the server. So proof of who wrote a
  message needs both the signed envelope and the key that opens it: a
  recipient running a modified app that keeps envelopes, or someone who
  logged envelopes on the server and later gets the recipient's keys. The
  upside of signing: a stolen account key can't be used to forge messages
  from your contacts to you.
- **Backups and forward secrecy:** a backup file holds the chain as it was
  that day. With its passphrase it opens everything sent to the account
  from about 40 days before the backup on, for as long as the account is
  used. Keep the newest backup, delete older files.
- **Deleted keys and the browser:** the app overwrites the stored chain key
  when it moves on, but can't make the browser's storage engine wipe old
  copies from the disk at once.
- **A message sealed to a key that is gone** (it waited longer than the
  retention plus the margins, which the server normally prevents) can't be
  opened: the app drops it, and the sender sees it as sent, never delivered.
- **The change to rotating keys (one-time):**
  - Every device must reload cha7 once. An app from before can neither send
    (the server answers "refused") nor read what updated apps send.
  - Messages that were still waiting on the server in the old format when
    the update went live are lost: the updated app can't read them and
    clears them from the server. Messages written in an old app after the
    update fail there and can be sent again after the reload.
  - A message to someone who hasn't opened the updated app yet waits on the
    sender's device (shown as sending) and goes out once they have.
  - With several devices: the first one opened after the update makes the
    account's keys; each other one waits for them ("This device is waiting
    for its keys…") until cha7 is opened on a device that has them.
  - **Backup files made before the update can no longer be restored**
    (format 1 has no rotating keys). The app asks for a new backup after the
    update ("No backup yet"); make one on a device that has its keys. A
    device link needs both devices updated.
- <a id="limits-metadata"></a>**Metadata: content is hidden, the traffic around it is not.**
  - **What the server (and Cloudflare, which runs it) sees:** which account
    key sends to which, when, and roughly how big things are: an
    envelope's size is one of six [padded sizes](#padding) (so receipts,
    reactions and short texts look alike, but a long text still looks long),
    and a file's size to within one chunk. The IP address of every device that connects. Each
    member's contact states (accepted, blocked, group) and devices. When a
    recipient is online, from how fast deliveries are answered. For groups,
    see [Group chats › Known limits](#group-chats): one message leaving for
    several inboxes at once hints at who is in a group together.
  - **What it never sees:** message text, photos, voice notes, files, names,
    reactions, receipts, group names and members' names, view-once content.
  - **Why the sender isn't hidden** (no "sealed sender" as in Signal): the
    server needs to know the sender for rate limits, blocks, the cap on
    messages from strangers and the member check. Even with `from` hidden,
    each send is a request from the sender's IP address that comes right
    after their app writes to their own inbox, so the timing alone still
    tells who wrote to whom. That holds even more in a small invite-only
    group on one server. Hiding it for real needs a mix network or random
    delays, which cost delivery speed; cha7 doesn't do that.
  - **Who can see it:** whoever runs the server (the admin who deployed it,
    with access to the Cloudflare account) and Cloudflare. Persisted Worker
    logs are off (`observability` in `worker/wrangler.jsonc`), so keys, IP
    addresses and send times aren't stored in Cloudflare's logs; anyone with
    access to the Cloudflare account can still watch live traffic
    (`wrangler tail`), never content. Messages are deleted from the server
    once delivered, so only what is still waiting is stored.
  - **What you can do:** a VPN or Tor hides your IP address from the server
    and Cloudflare (not who you write to). Trust the person who runs the
    server, or run your own (see [Deploy](#deploy)).
- <a id="limits-flood"></a>**Public endpoints:** anyone can send requests to
  `/inbox/*` and `/api/*`. Malformed junk is refused in the Pages Function,
  but junk shaped like a real request (right fields, forged signature) still
  reaches a Durable Object before it is refused, and every request counts as
  a Workers request either way. So a sustained flood, about 100,000 requests
  in a day, stops the whole instance until 00:00 UTC on the Free plan.
  Checking signatures in the Pages Function would only move the cost, not
  remove it. Only a custom domain with a Cloudflare rate-limiting rule (or
  the paid plan) closes that.
- <a id="limits-read-cap"></a>**The daily read cap and other people's requests.** An inbox's
  daily read cap counts the rows read for requests from others too. One
  sender can no longer use it up: each has a
  [daily budget](#sender-budget) (10% of the cap by default), and a blocked
  sender costs no row at all. What is left:
  - **Several members together** still can: at the default 10%, ten of
    them, each at their budget, pause an inbox until 00:00 UTC. The admin
    can lower the share (and remove such members).
  - **The cut-off is not sharp.** The count is sampled (that is what keeps
    it to a few writes a day), so a sender is stopped around the budget,
    not at it: sometimes well before, sometimes at up to about twice.
  - **A heavy but honest sender is stopped too,** for the rest of the UTC
    day at that one inbox: their messages wait in their outbox and go out
    after midnight UTC. Normal chatting reads a few rows per message and
    is far away from 30,000; a long backlog sent to someone whose inbox
    already holds many undelivered messages costs more per message. While
    refused, their app keeps trying about once a minute: requests, no rows.
  - **Requests still count.** A sender over budget (or blocked) still costs
    one Workers and one Durable Object request per try, as any request
    does; see the point about public endpoints above.
  - **Not counted for a sender:** app lock requests (they are the owner's
    device, and aren't signed), and pushes sent after a message.
  - **The inbox's own total** is still saved only every 10,000 rows, so an
    inbox that goes to sleep in between can read more in a day than its
    cap says (each sleep can forget up to 9,999 rows of the total). The
    per-sender counts don't have that gap.
- **Edit and delete windows** are checked against the original message's
  timestamp *and* the time the change really arrived (the server's queue
  key, or the receiving device's clock for a live delivery), neither of which
  the sender sets, so a modified client can't edit or delete late.
- **A stolen invite link** lets one stranger in; the real invitee's link
  then fails, and the admin sees who invited the stranger.
- **Losing the admin key** is permanent (no transfer, no second admin).
- **Older app versions on my other devices:** a device still running a build
  from before notes and reactions drops synced notes (and the synced name of
  the notes chat), and shows "A message came from a newer cha7. Reload…" for
  a reaction from a contact, which waits on the server (at most 20 per
  contact, 7 days) until that device is updated. Nothing is lost on updated
  devices.
- <a id="limits-app-lock"></a>**App lock:**
  - **What it is for:** someone who holds the phone or computer, and someone
    who gets a copy of what the browser stored. A copy can't be opened by
    guessing: the biometric secret never leaves the device's secure
    hardware, and PIN guesses are counted by the server: 10 wrong in a row
    and the PIN stops working for good. A copy that is older than the
    owner's last PIN unlock can't even have a guess looked at.
  - **What stays readable** in such a copy: who you talk to (account keys
    and group ids), when and how often (times and ids of messages, whether
    each was sent or received and how far it got), how many files there are
    and how big, the names of stored settings, and the connection log
    (Settings › Devices; it holds no message content). Not what was said,
    not the names, not the files, not your keys.
  - **Old copies on the disk:** turning the lock on rewrites every row, but
    the browser's storage engine may keep the old, unencrypted bytes on the
    disk for a while. The app can't make it wipe them. To be sure, turn the
    lock on before there is anything to protect, or wipe the device and
    link it again with the lock on first.
  - **The server operator** (whoever runs this instance, or Cloudflare) has
    the server half `S` and the hash of the PIN proof. With a copy of the
    device's data as well, they can try every PIN on their own computers:
    a 6-digit PIN falls in hours at most. The counter protects against
    everyone else, not against the server. A long PIN helps; biometric
    unlock doesn't depend on the server at all.
  - **Passkeys sync.** The "cha7 app lock" passkey may be copied to iCloud
    Keychain or Google Password Manager. Whoever can use that account and
    also has a copy of the device's data can open it.
  - **A face or a finger can be forced,** and the device may accept its own
    passcode in place of them: the browser decides how the person is
    checked, cha7 only asks for "verified".
  - **The PIN needs the server.** No internet, or the server down, means no
    PIN unlock (biometric still works). The server could also refuse, or
    delete its half: then the PIN never works again.
  - **A copy is as good as the device until the owner's next PIN unlock.**
    Every right PIN replaces the record's [unlock token](#lock-token), and
    a copy of the data made before that gets `stale` for every try. But a
    copy made *since* the last PIN unlock holds the current token: until
    the owner unlocks with the PIN again, it has whatever is left of the 10
    tries (at most 12 a minute). So one copy is worth at most 9 guesses, not
    9 after each of the owner's unlocks as before. Three things keep that
    window open longer: **biometric unlocks don't replace the token** (a
    device opened only by fingerprint or Face ID keeps one token for
    weeks; unlock with the PIN now and then), a device that isn't used,
    and an unlock whose confirmation never reached the server (the token
    before then counts until the next PIN unlock).
  - **A restored copy of your own is a stale copy.** If the browser's data
    is put back from an older state (a restored phone or profile, a cloned
    disk, a sync tool that copies browser profiles), its token is old and
    the PIN no longer opens it: the lock screen says so, and each try
    counts. Biometric unlock still works there; then set the PIN again in
    the settings (a new record, a new token). Without biometrics: delete
    the data on that device and link it again, or restore a backup.
  - **Two tabs unlocking in the same instant** are kept apart with the
    browser's Web Locks. A browser without them (very old ones) could end
    up with the token of the try that lost, which is the case above.
  - **No integrity for the stored data.** Rows are encrypted but the lock's
    own record and the rows aren't checked as a whole: someone who can
    *write* to the browser's storage of the locked app (not just copy it)
    could, for example, mark the lock as being removed, so that the owner's
    next unlock decrypts everything, or slip in unencrypted rows. Whoever
    can write there can also replace the app's cached code, which is worse,
    so cha7 doesn't defend this case separately.
  - **Someone with a copy of the data can use up the 10 tries** from
    anywhere (the lock id and the account key are in the copy), which
    disables the PIN on purpose; a stale copy can do that too, since its
    tries are counted (that is what stops it from guessing). Without the
    copy nobody can: the id is random. The same copy can make the inbox
    forget the device with the panic PIN, if it knows it.
  - **While unlocked** everything is in memory as before, and JavaScript
    can't scrub memory. The system's app switcher shows a picture of the
    app: with "Hide cha7 in the app switcher" (on by itself with the lock)
    that is a plain cover, but an iPhone may take its picture before the
    cover is up: see [the app switcher](#limits-app-switcher).
  - **Auto-lock is per tab** and needs the page to run or to come back: a
    frozen background page is locked the moment it is shown again, not
    before. Every reload locks, also the one after an update.
  - **Changing the PIN or removing the lock** asks for no PIN: whoever holds
    the unlocked app can do both (and read everything anyway).
  - **Panic PIN without a network** wipes the device only. The server still
    lists it and keeps messages for it until it is forgotten from another
    device or after 30 days; nobody can read those, the keys are gone. The
    same goes for "Delete data on this device" on the lock screen, which
    can't be signed. The panic PIN's local hash lets someone with a copy of
    the data guess the panic PIN (not the PIN) without the server.
  - **The passkey stays** in the password manager after biometric unlock or
    the lock is turned off (the app asks the browser to drop it where that
    is possible); it opens nothing then and can be deleted there.
  - The lock screen itself shows that cha7 is installed and locked.
- <a id="limits-p2p-chat"></a>**P2P chat:**
  - A video the browser can't re-encode is sent as the file it is, at once
    and without a question, so with whatever it says about where and when
    it was taken. The normal chat [asks first](#unreadable-photo). (A
    picture the browser can't read is not sent at all.)
  - Both sides learn each other's IP address (that is what "direct" means),
    and Cloudflare's STUN server sees each side's address when it starts. The
    cha7 server sees that two sealed envelopes passed between the two
    members, not what they were.
  - Relayed through TURN, each side still offers its own addresses first,
    so the contact can still learn your IP (direct is tried first). The TURN
    relay sees both addresses, never the content.
  - **Relay only** (Settings › General › Privacy, off by default, kept on
    this device): the browser offers only relay candidates
    (`iceTransportPolicy: 'relay'`, no STUN), so your IP addresses never reach
    the contact; theirs can still reach you unless they turn it on too. Every
    message then goes through the relay (slower to start, billed per GB like
    any relayed chat). The app doesn't rely on the browser alone: before
    the setup goes out it drops every candidate that isn't a relay one and
    blanks the related address (`raddr`, which can be your public IP) and
    the connection address. It waits up to 10 s for TURN credentials and
    asks again even after an empty answer; without them (or with no relay
    candidate) nothing is sent: "Relay only is on, but the relay isn't
    available right now…" (when joining, the request stays so Join can be
    tried again). Turning it on ends an open P2P chat; it applies from the
    next one. The warning before starting or joining says your IP stays
    hidden.
  - TURN cost: the daily cap limits credential fetches, not traffic. One
    credential relays for 4 hours, so a member running a modified app (or
    one removed less than 4 hours ago) could push large amounts of data
    through it at $0.05 per GB. Set a billing alert in Cloudflare; credentials
    aren't revoked when a member is removed.
  - The offer is a normal envelope: if no device of the contact is open, it
    waits on the server (sealed) until one opens cha7, which then drops it
    as too old. Nothing wakes a closed app (no push), and a hidden app
    shows no pop-up for it: P2P chat is for two people who are both there.
  - With several devices, one that joins after another already did (or
    after a Decline from another) waits 20 s and then says it couldn't
    connect.
  - An app from before P2P chat doesn't know the `p2p` payload: it shows "A
    message came from a newer cha7. Reload…" and leaves the offer on the
    server (at most 20 per contact, 7 days); once reloaded it drops them as
    too old. The side that asked sees "… didn't join the P2P chat." after a
    minute.
  - Messages are only in memory, but not hidden from the device: a
    screenshot, or anyone looking at the open screen, still sees them.
- <a id="limits-group-chats"></a>**Group chats** (phase 1):
  - **Every device must run the updated app.** One from before group chats
    doesn't know `gstate`: it shows "A message came from a newer cha7.
    Reload…" and group messages are dropped there (it has no group to put
    them in). No compatibility layer is built.
  - **The server sees more metadata, not content:** a group message is
    M − 1 envelopes leaving one member for M − 1 inboxes at the same moment,
    and group media names its readers to the sender's inbox. Whoever
    watches the traffic can guess who is in a group together. Names,
    texts, the group's name and its state stay encrypted.
  - **You can only be added by someone you accepted as a contact.** If the
    owner picked you but you never accepted them, your app drops the group
    silently: the owner sees you as invited, for good. Add each other
    first.
  - **Being added asks first, except for a new group.** A group made with
    you in it is joined at once; a contact you accepted can still do that
    with a new group. If you deleted the chat of a group you had left, being
    added to it again shows the card as "added you" (your device no longer
    knows it was "back"), still with Join / Ignore.
  - **What happens while you are out is gone.** Messages sent between your
    leaving (or the invitation) and your Join are dropped by your app and
    never fetched later. Senders in the group saw you as invited and did
    not write to you.
  - **Ignore is silent.** The owner and the members can't tell an ignored
    invitation from one not seen yet.
  - **An invitation is answered per account, shown per device.** A device
    that was offline past the retention misses the invitation; if another
    device of yours joined meanwhile, that one stays out until the group
    changes again (it then shows the card).
  - **A member who is invited but whose "yes" reaches some members late**
    is written to by each member from the moment that member's app has the
    yes (or sees a message from them).
  - **A member of one of your groups is no stranger to your inbox.** They
    can also write to you 1:1 without the stranger limits (it still shows
    as a message request). Block stops both.
  - **Blocking a member** drops their messages for you, in the group too;
    they still get yours (they are a member, and you write to the group).
  - **No history for new members**, no group video calls (voice only, up to
    4 people), no P2P chat in a group,
    no admins besides the one owner, no invite links for groups.
  - **Cost grows with the group** (see the Free plan section): the reason
    for the admin's limit.
  - **Changes by the owner from two devices at the same moment** can get
    the same version number; members take the first that arrives and drop
    the other. The owner's next change wins everywhere.
  - **Two changes of owner in a row** that a member misses both of (offline
    past the retention) leave that member with an old state until an owner
    they know of acts again; `via` bridges one step only.
  - **A racing change and a leave:** if the owner changes the group at the
    moment a member leaves, that member may be listed again until the
    owner's app publishes the next version without them (it does so by
    itself when it sees the leave). The leaver's app can't tell that state
    from being added back, so it may show the Join / Ignore card for a
    moment; the owner's next version takes it away again.
  - **Mentions are fixed when sent:** editing a message doesn't change who
    is mentioned. A mention is found by the `@Name` in the text: if you
    know a member under another name than the sender wrote, the mention
    still counts (badge, notification) but isn't highlighted.
  - **Receipts are per message and member**, never shown to other members:
    only the sender sees who read what. With your own read receipts off, or
    [read receipts in groups](#group-read-receipts) off (the default), you
    see "delivered" only.
  - **Group media waits for every reader.** A member who never loads a file
    (auto-download off, an account that was removed, a member removed from
    the group right after) keeps it in the sender's inbox until the
    retention; it counts toward the sender's 200 MB meanwhile. A reader's
    second device that opens cha7 after the file was let go shows "No
    longer on the server" and gets it with "Get it from my other devices".
  - **Deleting a group chat** while you are in it leaves the group first.
    The owner can't delete the chat before handing the group over (or
    removing everyone else).
  - **Messages written just before leaving** and still unsent to a member
    go out before the leave; a copy that can't be delivered keeps waiting
    (the bubble says for whom).
  - **A member who blocked you looks like one who never opens cha7:** their
    inbox takes your copy and drops it, so no receipt comes and your
    message stays at one tick. The app can't know (that is the point of a
    block), so they still count in N/M.
  - **A receipt can still be missed by a second device of yours** if it
    gets there before the copy of the message does (the copy is sent
    right behind the first member's; a member who answers within that
    moment, or a copy held up by your own inbox, can still win the race).
    The device that sent the message always has it.
- <a id="limits-share-in"></a>**Share into cha7:** a page on another site
  that hides its referrer can still post to `/share`: to the service
  worker it looks like a share from the device (the browser shows a
  service worker neither `Sec-Fetch-Site` nor `Origin`). All it gets:
  the app opens with "Send to…" and text or files of that page's choosing
  (at most 20 files, 512 MB). Nothing is sent unless the person picks a
  chat, what is not sent is dropped after 15 minutes, and a share that
  waited there is replaced. A page that names itself is turned away.
- <a id="limits-disappearing"></a>**Disappearing messages:**
  - **Deleted when both clocks say so.** A message past its time is
    hidden at once; its row and file are deleted when the device's own
    clock has passed that time too ([why](#delete-time)). On a device
    whose clock is behind, that is later by as much.
  - **A promise kept by each app, not a lock.** Until a message goes, the
    other side can read it, copy it, forward it, save its photo or file, or
    photograph the screen; a modified app can keep whatever it was sent.
    The timer tidies up after people you trust; it doesn't protect from
    them.
  - **A device that is off deletes late.** Each device deletes its own
    copies when cha7 runs on it: a phone that was off, or a device where
    cha7 isn't opened for a month, still holds the messages until it is
    opened again (then they go before anything is shown).
  - **A backup file made before a message's time still holds it**, as does
    a device link in its 10 minutes. Restoring drops what has passed, but
    the file itself is not changed: delete old backup files.
  - **An export, a saved photo or file, a copied text** made before the
    time are outside cha7 and stay. (The export leaves disappearing
    messages out; a reply quotes nothing of one.)
  - **The clocks are the devices' own.** The time counts from the sender's
    stamp. A device whose clock is wrong deletes early or late by that
    much; a message from a sender whose clock is far behind can be gone on
    arrival.
  - **Deleted from the app, not wiped from the disk:** the browser's
    storage engine may keep old copies of a deleted row or file for a
    while, as for any deleted message.
  - **The server** keeps an undelivered envelope for its normal retention
    (it can't see a timer). A device that takes it after the message's time
    drops it unseen.
  - **Notifications already shown** by the system, and the "New message"
    push, are not taken back.
  - **A timer change can cross another.** The newest change wins on every
    device; two people changing it in the same moment both see a line, and
    the later one stands. Someone who joins a group learns its timer when
    the owner's app is next online; until then their messages carry none.
  - **Every device must run the updated app** (as for every change: no
    compatibility layer). An app from before drops a `timer` payload as
    unknown and a message with `ttl` as invalid.
  - **The default timer is per device and starts where the chat starts.**
    A chat that begins on a device without the setting has no timer until
    someone sets one. If both sides have a default, the later change
    stands, like any two changes. Someone I added from their link hears of
    my timer with my first message; if they write first, their messages
    until then carry none. A timer notice from someone who is still a
    message request is taken: whoever writes to me can set the timer of
    that chat before I accept (I see the line, and can change it).
  - **With the app lock on,** when a disappearing message goes (`exp`) is
    readable on a locked device; what it says is not.
- <a id="limits-video"></a>**Videos:**
  - **Short clips only.** Everything has to fit one file of the instance's
    limit. At the default 10 MB: about 40 seconds at the best quality,
    about 80 seconds at 720p, about 4.5 minutes at the lowest (360p, mono
    sound). At 25 MB, the most an admin can allow: about 100 seconds at
    the best quality, about 3 minutes at 720p, about 5.5 minutes at 480p,
    10 minutes at 360p (no clip over 10 minutes is taken at any limit).
    Longer clips are refused, not cut.
  - **Encoding takes time and battery,** roughly the clip's own length on
    a phone, less on a computer. cha7 has to stay open and in front while
    it runs (a phone may stop a page in the background); leaving the chat
    cancels it.
  - **Not every browser can do it.** It needs WebCodecs with a video
    encoder, and for a clip with sound an audio decoder and encoder too:
    current Chrome and Edge have them; Safari has video from 16.4 but the
    sound half only from version 26 (so an older iPhone or Mac can convert
    silent clips only); Firefox only on some systems; some browsers on
    Linux none. There the video can only go as a plain file, unchanged,
    with its metadata. Files the browser can't decode (some HEVC or 10-bit
    clips outside Safari, AVI, old formats) are refused the same way.
  - **A WebM with transparency can't be converted.** Reading one needs a
    helper worker that the library starts from a `blob:` address, and the
    Content Security Policy allows workers from cha7's own address only
    (`worker-src 'self'`). Kept that way on purpose; such clips (some screen
    and canvas recordings, never a camera's) go as a plain file instead.
  - **A WebM video may not play on an older iPhone or Mac.** A sender
    whose browser can't encode H.264 + AAC (some Linux builds, some
    Firefox setups) sends VP9 or VP8 + Opus in WebM; Safari plays that
    from 17.4 on. The message arrives; the player then shows an error.
  - **The size is an estimate.** Encoders don't hit a bitrate exactly; the
    plan leaves 8% of room and encodes a second time if the first result
    is too big (the bar then starts its second half). A clip close to the
    limit can therefore take twice as long, or be refused after all.
  - **The first frame is the preview,** even when it is black (a fade-in).
    It is small (160 px at most), so it looks soft until the video loads.
  - **Every device must run the updated app.** An app from before drops a
    video message as unknown ("A message came from a newer cha7. Reload
    the app…"), like any new message type; the same for a quote of a video
    and the copy on my own devices.
  - **View once video:** it plays once in cha7's own player, without the
    browser's controls. As with every view-once message, that does not
    stop a screen recording or another camera.
  - **Imports** (WhatsApp, Telegram) still keep videos as a note ("video
    not included"), not as videos.
  - **Not verified on real devices in this build:** see the hand-off
    notes; encoding and playback differ per browser and phone.
- <a id="limits-photo-editor"></a>**Photo editor:**
  - **Pixelate is weaker than the black box.** Big flat blocks can't be
    turned back into the picture, but they keep rough colours and shapes
    (hair colour, the outline of a head, how long a word is). For anything
    that matters use the black box.
  - **Only what is covered is hidden.** A reflection, a second copy of the
    name elsewhere in the picture, or the caption are yours to check.
    Whoever already has the unedited photo still has it.
  - **Crop is drawn, not dragged by handles,** and there is no zoom, free
    rotation, drawing or text. Square is the only fixed shape.
  - **The editor starts from the picked file** each time the photo is
    opened in it, at 1600 px: on an old phone that takes a moment.
  - **Not for animated GIFs, and not in the P2P chat.**
- <a id="limits-auto-backup"></a>**Automatic backup to a folder:**
  - **The key is on the device.** cha7 keeps the key made from the
    passphrase so that it never has to ask again. Whoever can open cha7 on
    this device can write backups, and whoever copies this device's
    browser data (with the app lock off, or while it is unlocked) holds
    the key to every automatic backup file in the folder, without knowing
    the passphrase. With the app lock on the key is sealed like the rest.
    A backup saved by hand with a passphrase used nowhere else doesn't
    have this weakness.
  - **A backup file opens the account.** As with every backup: the file
    plus its passphrase is the account key, and everything sealed to the
    account from about 40 days before the file's date on. A cloud folder
    means the provider holds the encrypted files: it can't read them, but
    a weak passphrase can be guessed offline by anyone who gets a file.
    Four files in the folder are four chances; delete old ones elsewhere.
  - **Changing the passphrase** means Stop, then set it up again. Old
    files keep the old passphrase.
  - **Only while cha7 is open,** and only in browsers with the folder
    picker (Chrome, Edge; not Safari, not Firefox, not iPhone or iPad). A
    device that is rarely opened backs up rarely.
  - **The browser may ask again.** Chrome keeps the permission for a
    folder for an installed app or when "Allow on every visit" was chosen;
    otherwise it wants a tap after a restart. Until that tap no backup is
    written (the note above the chat list says so when one is due).
  - **The browser refuses some folders** (the root of a drive, system
    folders, the Downloads folder in some versions): pick or make a
    folder of your own.
  - **Photos, videos, audio and files are not in a backup,** automatic or
    not; with history off, messages aren't either.
  - **Two devices writing into the same synced folder** on the same day
    use the same file name: the sync service keeps one or makes a
    "conflicted copy". Give each device its own folder.
  - **Deleting old files only looks at the name.** A file you rename to
    look like an automatic backup would be counted and, when old, deleted.
- <a id="limits-passkey-backup"></a>**Passkey backup:**
  - **As strong as the password manager account.** Whoever gets into the
    Apple, Google or 1Password account that holds the passkey (and past
    its screen lock or master password) can restore the cha7 account on
    their own device: read what arrives from then on and write as you. A
    passphrase of your own, as for a backup file, is not part of it. That
    is why it is opt-in.
  - **Removing a passkey is not cryptographic.** "Remove" deletes the wrap
    at the server and asks the password manager to forget the passkey. The
    account key itself never changes, so a wrap that someone kept (a
    server that didn't really delete it, a copy made earlier) still opens
    with that passkey. If a password manager account was taken over,
    removing the passkey is not enough: the account key is known.
  - **The server can refuse, not read.** It holds only ciphertext and sees
    counts, sizes, times and the IP address of a restore. A dishonest
    server can withhold the backup (no restore), or hand out an older data
    blob (an older contact list and an older chain of rotating keys, which
    still works out today's keys). It can't swap in another account's
    data or another passkey's wrap: neither opens.
  - **The data's key comes from the account key alone, the chain's does
    not.** Whoever has the account key (from a backup file, a device) and
    gets the data blob can read the contact list, the groups and the
    names in it. The chain of rotating keys in it is sealed to each
    passkey: the account key does not open it. Two things this does not
    change:
    - a passkey saved before 23.12.26 and not used since keeps one copy
      of the chain in the blob that the account key opens, until "Check
      passkey" or a restore with it;
    - whoever has the account key **and can still act as a member** can
      save a passkey of their own (it shows in the list on the card) and
      is then sealed to like any other; they can also connect as a new
      device, which is handed the chain by another device of the account
      ("Several devices" under rotating keys). The sealing protects a
      blob that someone copied, not an account whose key is in use
      elsewhere.
  - **No messages, no photos, no files.** Only the account, contacts,
    blocks, groups, open invites and member names. Contacts' profile
    photos and the chat list's last lines are not in it. For history, use
    a backup file with "Include chat history", or link a second device.
  - **One address, one passkey.** A passkey works only on the address it
    was saved on (the browser's rule). On a new address of the same
    server, old passkeys are not offered: save again there. Restoring on
    the wrong address looks like "no passkey" or a cancelled sheet, which
    the browser doesn't tell apart, so the message names both.
  - **Not across Android and iPhone by itself.** iCloud Keychain stays
    with Apple devices, Google Password Manager with Android and Chrome.
    1Password (or another manager that runs on both) is the way across;
    or use the other phone by QR code for the restore; or a backup file.
  - **Needs the PRF extension.** iOS and iPadOS 18 and later (as the phone
    scanned by QR code: 18.4 and later), Android with Google Password
    Manager, current Chrome, Edge and Safari on computers. Where it is
    missing the card says so and the backup file remains. A password
    manager not named in the app may work; the save is only accepted
    after a test restore.
  - **Device-only passkeys are refused only when the browser tells.** The
    check reads the "backup eligible" flag of the new passkey; a browser
    that doesn't hand that data out can't be checked, and the passkey is
    accepted. A passkey that syncs when it is made and has sync turned off
    later is not noticed either. "Check passkey" on another device is the
    proof that it travels.
  - **A deleted passkey is only noticed when it is used.** The app can't
    see the password manager's list. "Check passkey" now and then, or a
    second passkey in another manager, covers it.
  - **Fresh only while the app is used.** Contacts added since the last
    upload are missing after a restore (at most a day old on a device
    that is opened daily). A device learns of a passkey saved elsewhere
    only when Settings › Backup is opened on it; until then it doesn't
    upload.
  - **256 KB.** An account with so many contacts and groups that the data
    is larger gets "Too many contacts and groups for a passkey backup"
    (about 1,000 contacts fit). The data is not compressed.
  - **`pkget` is open to anyone** and capped at 60 answers a minute for
    the whole server: someone flooding it can make restores fail for that
    minute and use up Workers requests
    ([cost](#passkey-backup-cost)). What it serves is ciphertext under a
    128-bit id that only the passkey gives.
  - **The served code is trusted, as everywhere.** A server that sends a
    changed app can take the account key from an unlocked device with or
    without this feature.
  - **Not tried on real devices yet.** The crypto and the server's part
    are tested (`scripts/passkey-test.ts`, `scripts/smoke.ts`); the passkey
    calls themselves are not: iCloud Keychain on an iPhone, Google
    Password Manager on Android, 1Password on both (one report from May
    2026 says its browser extension answered PRF in a non-standard way),
    a restore by QR code and one on a second address still have to be
    tried by hand. Use "Check passkey" after saving, and keep a backup
    file until then.
- <a id="limits-safety-qr"></a>**Verify by QR code:**
  - **A match proves the two screens show the same number,** nothing more:
    scan the code on the other person's own phone, in person. A photo of
    the code sent over another channel is only as good as that channel,
    and scanning your own second device (or a screenshot of your own
    screen) matches too, since both sides of a chat show the same code.
  - **Each side has to scan** to get the tick on both phones: the mark is
    only ever kept on the device (and account) that did the comparing.
  - **Camera access** is asked by the browser on the first scan and can be
    taken back in its site settings. The page's policy now allows the
    camera for cha7 itself (`camera=(self)`); nothing but this screen uses
    it. Without a camera, or with the permission refused, compare the
    digits.
  - **Poor light, a cracked or dim screen** can keep the code from being
    read; where the browser has no QR reader of its own the bundled one
    (jsQR) is slower.
- <a id="limits-clean-up"></a>**Clean up, pin, archive, verified:**
  - **Clean up can't be undone on a single device.** The file is gone from
    this device and the server let it go long ago; only another device of
    yours that still has it, or the other side sending it again, brings it
    back. It frees space in the browser's storage, which the browser hands
    back to the system in its own time.
  - **An archived chat still notifies** unless it is muted too, and still
    counts in the app badge.
  - **"Verified" proves nothing to anyone else.** It is your own note that
    you compared the number. Someone with your unlocked device can set or
    remove it.
  - **GIFs:** the file is sent as it is, so its size and exact frames are
    what the sender picked (no shrinking: a 9 MB GIF is 9 MB for everyone
    in the chat). Comments and editor data are stripped, the pictures are
    not looked into. A very large GIF can be slow on an old phone.
- <a id="limits-sharing"></a>**Albums, voice preview, contact cards, locations, pinned message,
  formatting, chat list tabs:**
  - **An album is ten messages, not one.** Each photo is uploaded and sent
    by itself, one after another: on a slow connection the album fills in
    photo by photo on the other side, and each photo counts toward the
    "messages per minute per sender" limit (and a stranger's 10 messages).
    A message sent or received in the middle splits the grid in two. The
    grid shows square crops; the full photo is one tap away.
  - **Picking several files keeps their encoded results in memory until
    they are sent** (photos: a few hundred KB each; an animated GIF goes as
    it is, up to the file limit). A pick whose prepared files pass 40 MB together
    leaves the rest out and says so. Photos are decoded one at a time.
  - **A file that can't be used in a multi-pick is skipped** (the app says
    how many); the rest still go.
  - **A voice note not sent yet is lost if the app reloads or locks:** it
    is in memory only, never written to the device. Leaving the chat keeps
    it ([recording goes on](#voice-away), [voice draft](#voice-draft)). A
    phone browser may take the microphone away while cha7 is in the
    background; what was recorded until then is kept as a voice draft.
    The small player has no seek bar (a fresh recording has no length in
    its file, so seeking is unreliable); it plays from the start.
  - **A contact card is not an introduction the app vouches for.** The
    name in it is whatever the sender's device had for that key; only the
    key is what "Add" adds. Compare safety numbers with the person if it
    matters. The shared contact is not told that their card was sent, and
    whoever gets it can pass it on.
  - **Sharing a contact tells the chat that you know that person.**
  - **A location is exactly as true as the sender's device** (or a
    modified app): it can be wrong, coarse (a computer often only knows
    its city: the accuracy line says so) or made up. It is one moment; it
    never updates.
  - **Asking the browser for a position may itself use the network:**
    browsers find a position with the operating system's or the browser
    vendor's location service (Wi-Fi and cell data sent to Apple, Google
    or Mozilla). That happens when you tap **Location**, before anything
    is sent to the chat, and is outside cha7. The permission is asked by
    the browser and can be taken back in its site settings.
  - **"Open in …" leaves cha7.** The coordinates go to the maps app or
    maps website named on the button, which then knows that someone at
    your IP address looked at that place. On a computer that is neither
    Android nor Apple the link goes to openstreetmap.org. Copy the
    coordinates instead to use any other map.
  - **A shared location can't be taken back** once it was seen ("Delete
    for everyone" removes the bubble within 2 days, not the knowledge),
    and although it can't be forwarded, the coordinates can be copied.
  - **Pinning is not a permission system.** In a group any member can
    replace or remove the pin; there is no "admins only". A modified app
    can send a pin with a time stamp of "now" again and again; the newest
    still wins, nothing else happens.
  - **The pin can differ between devices for a while:** a device that
    doesn't have the pinned message (linked later, history cleared, or the
    message never arrived) shows "Not on this device"; a device that
    deleted the message for itself has no pin while the others still do.
    Someone who joins a group later doesn't get an older pin.
  - **A spoiler is a courtesy, not a secret.** The text is sent like any
    other and is on the device: search finds it, export, "Copy" and
    forward include it (with its bars), and an app from before spoilers
    would show it with the bars around it. It only keeps the text off the
    screen until tapped, and out of previews.
  - **Formatting markers are part of the text:** ` ``` ` or `||` typed for
    another reason can format a message (three backticks need a closing
    three; the bars must touch the text). There is no way to switch
    formatting off for one message; inline code or a code block shows
    anything exactly as typed.
  - **Code blocks have no syntax colours** and no "copy" button of their
    own (Copy takes the whole message with its fences).
  - **The chat list tabs are per device** and not synced; "Unread" is
    what this device counts as unread (a muted chat with unread messages
    is in it too).
- <a id="limits-auto-clean-up"></a>**Auto clean-up, storage, mark as unread, previews:**
  - **Auto clean-up can't be undone on a single device,** like Clean up:
    a removed file comes back only from another device of mine that still
    has it, or when it is sent again. Star what must stay. It runs when
    cha7 runs: a device where the app isn't opened removes nothing.
  - **"Older" is the message's time,** not when the file was downloaded:
    an old photo loaded yesterday goes at the next round.
  - **The storage numbers are estimates.** The browser's figure covers
    everything it keeps for cha7 and is rounded by some browsers on
    purpose; some (older Safari) give none. cha7's own figure adds up the
    sizes the messages name: with the app lock on a stored file is a few
    bytes larger, and space freed by a clean-up shows in the browser's
    figure only once it compacts its storage.
  - **Marked as unread is only a mark.** The other side still sees "read"
    if a receipt went out. It is not set on a device where that chat is
    open in front at that moment.
  - **Hidden previews hide the chat list only.** Names, times and unread
    counts stay; an open chat, pop-ups (they have their own setting) and
    the search inside a chat are as before.
- <a id="limits-app-switcher"></a>**Hide cha7 in the app switcher:**
  - **An iPhone may take its picture before the cover is up.** A web app
    hears that it is leaving the screen only when the system says so, and
    iOS often snapshots first: the app switcher can then still show the
    last screen until cha7 is opened and left again. Android and computers
    tell earlier and are covered in practice, with no promise. The app
    lock, set to lock right away, is what protects the content.
  - **It hides, it doesn't lock.** Whoever brings cha7 to the front sees
    it (unless the app lock asks first). A screenshot taken while cha7 is
    in front shows it.
  - **On computers only a hidden or minimized window is covered,** not
    one that merely lost focus: a window next to the one I type in stays
    readable, and so does its picture in a window overview.
  - **On phones the cover also shows for a moment** when something takes
    the focus (the notification shade, a permission question); a tap on it
    removes it if it ever stays.
- <a id="limits-view-once"></a>**View once:**
  - **It is a promise kept by the app, not a lock.** The app deletes the
    message after one view. It can't stop a screenshot, a screen recording,
    a photo of the screen, or someone copying a text by hand; and a
    modified app can keep whatever it was sent (it has the key, like for
    any message). Send view once to people you'd trust with the message
    anyway.
  - **Every device must run the updated app.** One from before view once
    ignores the flag and shows the message like any other, as often as its
    owner likes (and a view-once photo without a thumbnail). No
    compatibility layer is built.
  - **Deleted from the app, not wiped from the disk:** the browser's
    storage engine may keep old copies of a deleted row or file for a
    while, as for any deleted message.
  - **Before it is opened it is on the device** like any message (text in
    the database, the file once it is loaded), for up to 14 days. A backup
    or device link made in that time doesn't include it.
  - **A file is saved once, and then it is a normal file** outside cha7.
    A voice note or photo can be recorded off the speaker or the screen.
  - **Unopened on one device, opened on another:** the copy on the other
    device goes when that device next gets its messages; a device that is
    never opened again keeps the closed message until its 14 days are over
    (it deletes it the next time the app runs).
  - **The sender keeps the content while a copy is unsent.** A message that
    failed for someone (in a group: for one member) stays on the sender's
    device, unseen, so Retry works; delete the message to drop it.
  - **"Opened" is always told.** With read receipts off, the sender still
    learns that a view-once message was opened (not for a message request
    you haven't accepted). Don't open it if they shouldn't know.
  - **Group media waits for every reader** as for any group file: a member
    who never opens a view-once photo keeps it in the sender's inbox until
    the retention (their app deletes its own copy after 14 days).
  - **Notifications** say "View once message", never more; a mention inside
    one still notifies.
- <a id="limits-voice-calls"></a>**Voice calls:**
  - **A closed app rings only as a notification, and only where push
    works.** "Notify me when the app is closed" must be on, on that device.
    Brave on Android has no push at all, and an iPhone or iPad only gets
    one with cha7 on the Home Screen: there a call to a closed app rings
    nowhere, the caller sees "No answer", and the other side sees "Missed
    call" the next time the app is opened. A device that hasn't opened
    cha7 since this update gets "New message" instead of "Incoming call"
    (the server doesn't have its subscription keys yet).
  - **The notification is not a ringing phone.** It is one notification
    with the system's sound and a short vibration, not a full-screen call
    with a ring tone: a web app can't show that from the background. It
    doesn't name the caller (by design). It has to be tapped, cha7 has to
    start, the app lock (if on) has to be opened, and only then does the
    real call screen ring, silently until the first tap on the page
    (browser rule for sound). All of that within 60 seconds of the call
    being made, or it is a missed call. On a slow phone that is tight.
  - **The notification changes, it doesn't go away,** when the caller gives
    up or another device of mine answers: it then says "The call is over"
    ([how](#call-over)). A browser can't be told to just remove it. If that
    push is late or lost, or the caller's app is an old one, "Incoming
    call" stays until cha7 is opened; tapping it then shows "Missed call"
    (or nothing, if the call was answered on another device of mine; a call
    I *declined* on another device shows as missed on the one that opens
    later).
  - **How long it took to arrive is up to the push service.** Google,
    Apple and Mozilla deliver when they deliver; phones in battery-saving
    modes hold pushes back. The push is dropped by the service after 60
    seconds, so a phone that was offline doesn't ring for an old call.
  - **The push service learns more than before:** that this device is
    being called, and when. Not by whom. A message push and a call push
    can be told apart: the server sends them with different `Topic` and `TTL`
    headers, and their sizes differ by a byte. The payload itself is
    encrypted for the device.
  - **Who can make my phone say "Incoming call":** only an accepted
    contact or a member of one of my groups (a group call rings every
    member, contact or not), at most 4 times a minute each. The server can't check that
    the envelope really is a call (it can't read it), so a contact with a
    modified app can show "Incoming call" for something that isn't one.
    Blocking them ends it.
  - **Both clocks matter.** Ringing time is counted from the server's
    stamp on the offer against the device's own clock; a device whose
    clock is off by half a minute rings shorter, or not at all.
  - An app that is open but hidden counts as away
    unless pop-ups are on (Settings): it gets the push like a closed one,
    and the call itself when it is shown again, ringing for what is left
    of the 60 seconds.
  - In the background: a call goes on while the browser keeps the page
    running. Computers do. iPhone and Android may stop the microphone or
    freeze the page soon after the app leaves the screen or the phone
    locks, which cuts the call ("Call lost" on the other side after 20 s).
    Keep cha7 on screen during a call on a phone.
  - IP addresses, the relay and its cost: as for P2P chat (above). Audio
    is about 30 kbit/s each way, so an hour relayed is under 30 MB.
    Turning "relay only" on ends a running call.
  - The ring tone needs one tap or click on the page since it was opened
    (browser rule for sound); before that a call shows silently. Vibration
    is Android only.
  - A lost connection is not rebuilt: the browser tries the paths it
    already has for 20 seconds (a short Wi-Fi drop), but a change of
    network (Wi-Fi to mobile data) usually ends the call. Call again.
  - With several devices, one that taps Accept in the same moment as
    another waits 20 s and then says it couldn't connect. A Decline on one
    device stops the ringing on all.
  - If both call each other at once and the microphone is then refused on
    the side whose call stands, the other side waits out its 75 seconds.
  - Speaker: phones mostly don't let a web page choose between earpiece
    and loudspeaker; the button then doesn't show and the system decides.
  - An app from before voice calls drops the `call` payload silently (it
    knows the `p2p` type but not the kind): nothing rings there and the
    caller sees "No answer". One from before P2P chat shows "A message came
    from a newer cha7. Reload…", as for a P2P chat.
  - No call history.
  - **Group calls:** after a reload a device forgets that a call is on, so
    its button rings the group again (people already in the call just
    connect). If the last people drop without hanging up, Join waits 20 s
    and then says "The group call is over." A member I blocked is not
    connected to me, though the others hear them. Members who haven't
    joined the group yet aren't rung, and a member removed during a call
    keeps their connections until they leave. Firefox can't show when I
    myself am speaking. The 1:1 call screen doesn't show the other side's
    mute.
- **File sharing needs both apps updated.** An app from before file sharing
  drops a `media` message of kind `file` without a word (it knows the type
  but not the kind, so it isn't kept on the server for an update): the sender
  sees it as sent, never delivered, and the other side sees nothing. The same
  happens there to a reply that quotes a file, and to the copy of a sent file
  on one of my own devices that isn't updated. Update both apps (and all my
  devices), then send it again. No compatibility layer is built for this.
- **Shared files:** sent unchanged, so whatever is inside (author, location,
  history of a document) goes along, and so does the file name; only photos,
  videos and audio are cleaned (a video sent with "Send as a file" is a file: not cleaned). cha7 never opens a file, but the device does once
  it is saved and opened: the usual care with downloads applies. One file at
  a time, up to the file limit (10 MB by default; the admin can set up to 25); the P2P chat takes 25 MB.
- **Big files and memory:** a file is encrypted and decrypted whole in
  memory, not as a stream. Sending or receiving a 25 MB file takes about
  twice its size for a moment (the file and its encrypted or decrypted
  copy), on top of the app itself. A computer or a recent phone has that; an
  old phone short of memory (iOS Safari is the strictest) may reload the
  page instead. Nothing is lost: an outgoing file is retried from the
  outbox, an incoming one stays on the server until it is loaded. An admin
  whose members use old phones can leave the limit at 10 MB.
- **Two big files per contact can wait.** At 25 MB a contact's 50 MB in my
  inbox is full after two files I haven't loaded (auto-download off, or all
  my devices offline); the third waits in the sender's outbox ("Their inbox
  is full for now; will retry") until I load one.
- **P2P files:** both sides hold every file of the open chat in memory (a
  25 MB file takes about twice that for a moment on arrival); a phone short
  of memory may close the page, which ends the chat. A file that is cut off
  (chat ended, connection lost) is not resumed: send it again. Other files
  are sent unchanged, metadata included; only photos and videos the
  browser can re-encode are cleaned (there is no progress bar or Cancel
  for a video being prepared here, and no "Send as a file" question: a
  video that can't be re-encoded goes as a plain file, as before).
- **A device link on the clipboard:** the app empties the clipboard after a
  pasted device link, but not the system's clipboard history (Windows,
  Android keyboards) or a synced clipboard that already took a copy. The link
  dies with its first download or after 10 minutes, and without the typed
  code it doesn't open the bundle by itself. The code is short, though: 8
  characters, 40 bits. Whoever has both the link (a photo of the QR is
  enough) and a copy of the encrypted bundle (the server holds one for those
  10 minutes; so does anyone who downloaded it first) can try all codes at
  home, also after the drop is gone: at most 2^40 runs of scrypt at 128 MB
  each, half of that on average. That is a few thousand CPU-years, in the
  order of a million dollars of rented computers by a rough estimate: far
  out of reach for a snoop, not for an attacker with real money and both
  pieces. Don't let the QR be photographed; if it was, and the server isn't
  trusted, treat the account key as possibly copied and make a new account.
- If an inbox can't be reached 10 times in a row (about 10 minutes) when a
  member is removed, it keeps accepting that key until its daily membership
  check (at most a day); the registry logs it.

## Android app (test version)

<a id="android-app"></a>`android/` is a small Android app around the web app, installed from
an APK, not from Google Play. It is a **test**: it is there to find out whether
push and ringing work well enough on real phones. So far it has only been
tried on emulators (Android 15 and 17), not on a phone.

- **What it adds** to cha7 in Chrome on the same phone: a call **rings** with
  the phone's own ring tone, for up to a minute, over the lock screen; a call
  goes on, microphone included, while another app is in front; and push works
  without Chrome or Firefox installed.
- **What is in it:** a WebView that opens my server, whose address is typed in
  once (an invite link works too; `/version.json` must answer as a cha7 server;
  a failed try is repeated twice, and the message names the cause in brackets).
  That start screen has the logo on top and a link to this repo at the bottom.
  The screens come from the server as in a browser, so **a deploy updates
  them**. A new APK is only needed when the ringing, the push or a permission
  changes. Links to other places open in the browser.
- **It is a device of its own:** the WebView shares nothing with Chrome, so it
  is linked like a new phone. Uninstalling it deletes what is on it.
- **Push** (`Push.kt`): the
  [UnifiedPush](https://unifiedpush.org/kdoc/embedded_fcm_distributor/) library
  with its built-in Google part. It subscribes with the server's VAPID key and
  gets the same kind of endpoint a browser gets (`fcm.googleapis.com`), so the
  server treats it like any browser. There is no Firebase project and no key of
  ours in the app.
  The library drops a push without a payload (seen on the emulator), which is
  why [a message's push has one](#web-push): **a server from before that change
  sends this app no "New message"**. A push that this phone's key doesn't open
  is ignored.
- **A phone without Google Play services**, or where they are switched off or
  don't answer within 8 s (`Line.kt`, `PushKey.kt`), needs no other app. cha7 keeps **its own connection to Mozilla's push service** open,
  the one Firefox uses, and gets an address there
  (`updates.push.services.mozilla.com`). It opens the pushes itself.
  - Android only lets a connection live on in a service with a **notification
    that stays**: "Waiting for messages", silent, without an icon in the status
    bar. Its channel can be turned off in Android's settings.
  - When alerts are turned on, Android asks once whether cha7 may **always run
    in the background**. Without a yes, pushes can come late or not at all while
    the phone sleeps.
  - A lost connection is made again (after 5 s, then longer each time, up to 15
    minutes; at once when a network appears). Every 15 minutes it is checked,
    and the phone is only kept awake until the answer is there. It
    comes back by itself after the phone starts, after an update of the app, and
    when Android ended the app.
  - If neither works, a box names the cause for each and the app's version. Once
    a phone uses the line, Google is only tried again after alerts were turned
    off and on.
  - Mozilla learns what Google learns otherwise: that a push came, and when.
    What it says is encrypted, and it is only "a message" or "a call".
  - **Force stop** in Android's settings ends it until cha7 is opened again. Some
    phone makers' battery rules do the same.
- <a id="android-battery"></a>**Battery:** a browser lets a hidden tab rest by itself; an app with a
  connection of its own is never frozen, so it does the same itself. After
  **5 minutes in the background** the app asks the page whether it may rest
  (`idle`), and then stops its timers. The page's connection to the server ends
  soon after, and messages and calls come as pushes. It goes on when cha7 is
  opened, or when a call rings or runs.
  - The page says no, and is asked again 5 minutes later, while **Names** is on,
    during a call, a P2P chat, a recording, an upload or download, or with
    something typed or open that a reload would lose. With the
    [app lock](#app-lock) on it locks first and rests after that: with
    **After 1 hour** it goes on for that hour, and during a call or a P2P chat,
    which the lock never cuts off, it doesn't rest at all.
  - A locked page, and one without an account, rests too. Every page says
    `here` when it starts: the app can only ask a page that has said something.
  - If Android takes the page's memory in the background, the page is only
    loaded again when cha7 is opened.
  - What stays is the line on a phone without Google: one check every 15 minutes
    while the phone sleeps, and a ping every 5 while it is awake. Mozilla's own
    pings come on top.
- **Saving** (`Saver` in `Files.kt`, `saveThroughShell` in `shell.ts`): every
  **Save**, chat export and backup file goes to **Download/cha7**. The page hands
  the file over in pieces of 1 MB; it shows up there once it is complete. A
  picture saved there is outside cha7: other apps can read it.
- **Sharing into cha7** (`Shared` in `Files.kt`, `watchShellShares` in
  `web/src/lib/sharein.ts`): cha7 is in the phone's share sheet, for up to 20
  files, or text. It then asks "Send to…", as
  [the web app does](#share-in). The page reads the files from
  `/shell-shared/…`, which the app answers itself: the server is never asked.
  While cha7 is locked the share waits, for 15 minutes at most.
- **New versions** (`Updates.kt`): once a day, while cha7 is open, the app looks at
  this repo's releases on GitHub (`android-0.2.N`) and offers a newer one:
  **Install** or **Later**. The first time, Android asks whether cha7 may install
  apps. Android only takes a file signed with the same key as the installed one.
  GitHub learns the phone's IP address and that it runs cha7 for Android, not
  which server. A test version doesn't look.
- **Ringing** (`Alerts.kt`, `RingActivity.kt`): "Incoming call" with **Open** and
  **Silence**. A push doesn't say who calls, so neither does this (see **Names**
  for when it does). Open unlocks the phone
  and opens cha7, which shows who it is and has Accept and Decline. Silence only
  stops the sound here; the caller isn't told. While the page still runs in the
  background, it starts and stops this ringing; a push for the same call within
  15 s doesn't start it again. With cha7 closed, a push [ends it](#call-over).
  - Where the phone doesn't let cha7 show over the lock screen, it rings and,
    2 s later, turns the screen on, so the notification with its buttons can be
    seen. What allows the full screen: Android 14 and later, **Special app access
    › Full screen notifications**; on some makers' phones also permissions of
    their own, such as "Show on lock screen" and "Open windows while in the
    background" in the app's settings.
- <a id="android-names"></a>**Names** (Settings › Notifications › **Show who wrote or calls, while cha7
  still runs in the background**, off by default): while Android lets the page
  run on, it has the keys and hands the app the name (and with **Show message
  text** the text) for a notification of its own, one per chat; a tap opens that
  chat. A call then says "Ann is calling", also over the lock screen. (If a push
  made it ring before the page named the caller, the ring tone starts anew when
  the name comes: Android would end it otherwise.) A lock
  screen set to hide contents shows "New message". They go when cha7 is opened
  or this device is logged out. Once Android has closed or frozen the page, only
  a push can say something, and that has no name. On a phone where cha7 keeps
  its own line, the page tends to run longer. This costs battery: with it on, the
  page doesn't [rest](#android-battery).
- <a id="android-checks"></a>**Check alerts** (Settings › Notifications, `AlertChecks.svelte`): what alerts
  need on this phone, each with a tick or a cross and a button to Android's
  setting: notifications allowed, calls over the lock screen, running in the
  background and the line to Mozilla (or: through Google), and the app's version.
  Switches that only a phone's maker has can't be read; a line there says so.
- **The port to the page** (`cha7Shell`, `web/src/lib/shell.ts`): JSON texts for
  the notification permission, the subscription, ringing, "I am in a call",
  notifications with names, what Android allows, "I am here", "may you rest?", saving and sharing (a file to
  save comes in pieces).
  The app listens only to the server's own address, and only to the page
  itself, not to a frame in it. In a browser it isn't there.
- **Safety:** no cleartext, no file access, no Android backup of the app's
  data, camera and microphone only for the server's own page. As in a browser,
  the server supplies the code that runs: this app doesn't change that.
- **Limits:**
  - No location, no passkeys, no screen sharing.
  - If the caller hangs up while cha7 is closed, it stops only if the caller's
    app and both servers [know how to say so](#call-over); else it rings on until
    the minute is over.
  - Newer Android (15 and later) quiets an app that alerts again and again
    (**Notification cooldown** in Android's settings), and calls are not exempt:
    a second alert within a minute can be quieter, and one more within 10 s of
    that silent. So a call right after a few messages may only show, not ring.
    Calls are counted apart from messages once a sound was picked by hand for
    them (Android's settings › Apps › cha7 › Notifications › **Incoming calls**
    › Sound), by the source code of Android 16. cha7 can't play the ring tone
    itself instead: Android 17 silences sound from an app in the background.
  - [Muted](#mute) chats: as with web push, a closed app still says "New
    message".
  - A battery saver or a phone maker's own rules can hold pushes back.
- **Build:** the workflow `.github/workflows/android.yml`, started by hand, makes
  the APK (GitHub › Actions › Android, at the end of the run's page; it takes a
  GitHub login). With the four signing secrets it is `cha7.app`. Without them it
  is a test version, `cha7.app.debug`, signed with a new key each time: the one
  before has to be uninstalled first.
- **Release:** the same workflow, started with **release** ticked, publishes the
  signed APK as `android-0.2.N` once the emulators pass, with the text of
  `android/RELEASE.md`. It stops if that text is the last release's. From another
  branch than main it only makes a draft.
- **Tests:** the same workflow tries the app on emulators
  (`android/emulator/check.mjs`): typing in the address, the page and its port,
  real pushes with the app in the background and closed (through Google, and on
  an emulator without Google through Mozilla), the ringing screen over a locked
  screen, a caller who gives up, names and the tap on one, staying alive during
  a call, the page's rest in the background, saving a file, taking a shared one, and
  installing a newer version over itself. The page's side of saving and sharing
  has a unit test too (`scripts/shell-test.ts`, `npm run test:shell`). It
  serves only the app's files, over https with a certificate made for that run,
  which only the APK of that test trusts. Not covered: an account, a real call,
  and how a real phone's battery rules treat it.

## Repository

| Path | What |
|---|---|
| `SECURITY.md`, `.github/ISSUE_TEMPLATE/config.yml` | How to report a security problem privately (GitHub's private vulnerability reporting is on), what counts, the known limits that aren't bugs; the links a new issue offers (security, Discussions Q&A, Ideas). |
| `WHITEPAPER.md` | Security design: threat model, what the server sees, the crypto, limits, comparison with Signal / WhatsApp / Telegram. |
| `shared/` | Wire protocol: envelope, canonical signing bytes, limits, payload and frame validation, rotating-key rules (`rkey.ts`), invite and link helpers. |
| `worker/` | Worker `cha7-inbox`, [the live instance](#hosting): `InboxDO` and `RegistryDO`, the front door, and (its `wrangler.jsonc`) the app's files from `web/dist` at the custom domain `cha7.boxtaiwan.com`. `src/push.ts` sends Web Push (VAPID); `src/webpush.ts` encrypts what a push says (RFC 8291); `src/meter.ts` counts rows read and written (SQL and key-value), per sender too. |
| `scripts/webpush-test.ts` | Unit test (`npm run test:webpush`): the RFC 8291 example byte for byte, round trips, the `push` frame with its keys, and the per-sender read budget's arithmetic. |
| `web/` | Svelte 5 + Vite client, `public/_headers` (CSP), `404.html`, `sw.js`, icons. `landing/` + `vite.landing.config.ts`: the landing page of cha7.pages.dev (the start page's look without the app); `pages-site/`: the rest of that static site (its 404 page, a service worker that removes the old app). |
| `web/src/components/PromoHero.svelte`, `PromoAbout.svelte` | The start page's top (logo, chips, demo in a phone) and its "What is cha7?" with the 16 feature cards. Used by the app's start page (`Welcome.svelte`) and by the landing page of cha7.pages.dev, so the two look the same. Tests: `scripts/pages-site-test.ts` (`npm run test:pages-site`). |
| `shared/src/frontdoor.ts`, `origin.ts` | [The front door](#front-door): path split, cheap checks, forward to the Durable Object; used by the Worker's fetch handler. Which page addresses may connect and which one a push names ([origins](#origins)). Tests: `scripts/frontdoor-test.ts` (`npm run test:frontdoor`), `scripts/origin-test.ts` (`npm run test:origin`). |
| `shared/src/cert.ts`, `worker/src/instance.ts`, `web/src/lib/cert.ts`, `web/src/lib/serverkey.ts` | [The server's key](#server-key) (derived from `CERT_KEY`), [membership certificates](#membership-cert) as its signatures that end after 7 days, and what [`/api/instance`](#api-instance) signs: WebCrypto only, the same code in the Worker, the app, the command line and the tests. The Worker's `/api/instance` (no Durable Object). The app's side: which certificate it sends, when it fetches and stores one, and [the server key it signs for](#signed-for-server). Tests: `scripts/cert-test.ts`, `scripts/certclient-test.ts`. |
| `shared/src/version.ts` | [`/version.json`](#version-json): what the build writes (`build`, `v`, `built`), the update check (`build` only), and a careful reader for another server's file. Test: `scripts/version-test.ts`. |
| `wrangler.jsonc` (root) | cha7 as one Worker for a button instance: the app's files as static assets, code only on `/api/*` and `/inbox/*`, the 404 page for the rest. No route, no vars. Also for local runs (`npm run dev:one`, port 8801). The live instance uses `worker/wrangler.jsonc`; `scripts/config-test.ts` keeps the two in step. |
| `web/pages-site/`, `scripts/pages-site-test.ts` | The static site `cha7.pages.dev` becomes after the move: start page, 404 page, a service worker that only removes the old app's one, and `build.mjs` (`npm run build:pages-site`, into `web/dist-pages`, with the demo and the white paper from `web/dist`). Its test (`npm run test:pages-site`): no app, no Functions, nothing about where the app is. |
| `scripts/instance-config.mjs` | Turns `worker/wrangler.jsonc` (the live config) into the config of someone else's Pages-plus-Worker instance: their address and push key in, the live address and the app files out. Used by `setup-instance.mjs`, tested in `config-test.ts`. |
| `docs/plans/live-move.md` | The runbook of the live move: the switch of `cha7.boxtaiwan.com` to the Worker minute by minute, the way back, the message to members, and phase B. |
| `scripts/smoke.ts` | End-to-end test against local dev servers (app lock and unlock token, per-sender read budget and the call push included). |
| `android/`, `.github/workflows/android.yml` | The [Android app](#android-app) (test version): a WebView, push, ringing, calls in the background, saving, sharing, its own updates. Kotlin, no Compose. Built on GitHub only, by hand. `RELEASE.md`: the text of the next release. |
| `web/src/lib/shell.ts` | The page's side of the [Android app](#android-app)'s port. In a browser it does nothing. Test: `scripts/shell-test.ts`. |
| `cli/` | The command-line program `cha7` (a bot account: send, read, listen): `src/` (`client.ts` the protocol client, `intake.ts` what a received message does, `orders.ts` when a message is an order, `template.ts` the `--run` command and Windows launchers, `listen.ts` the job queue, `state.ts` the encrypted state file), `build.mjs` (`dist/cha7.mjs`, and `dist/cha7-tui.mjs` for [`cha7 tui`](#tui)), `SKILL.md` (for AI agents), `test/` (`npm run test:cli`). See [Command line](#cli). |
| `cli/src/tui/` | [`cha7 tui`](#tui), the account in a terminal: `tui.ts` (the commands, a running session), `idb.ts` (the encrypted SQLite storage under the app's `db.ts`), `profile.ts` (folder, passphrase, lock), `shims.ts` (the browser globals the app's code needs), `core.svelte.ts` (what is taken from the app), `stubs/`; the screen: `screen.ts` (what keys do), `view.ts` (the layout), `paint.ts` (draws only what changed), `keys.ts`, `edit.ts` (the typing box), `panes.ts` (a list to pick from, a line to type in), `text.ts` (cleaning and measuring text), `read.ts` (the read rule); `files.ts` (saving, opening), `strip.ts` (photos without hidden data). Tests: `cli/test/tui-*.ts` (`npm run test:tui`). |
| `scripts/tui-smoke.ts` | End-to-end test of `cha7 tui`; starts and stops its own local server (`npm run smoke:tui`). |
| `scripts/cli-smoke.ts` | End-to-end test of the command line against local dev servers (`npm run smoke:cli`). |
| `scripts/fed-smoke.ts` | Federation end to end: starts two local servers and a made-up third, and stops them (`npm run smoke:fed`). |
| `scripts/fed-test.ts` | Unit test of federation: addresses, links, the trusted list, the signed request, limits (`npm run test:fed`). |
| `web/src/lib/blobcrypt.ts` | A file's key and its encrypted chunks: the pure half of `media.ts`, shared with the command line. |
| `scripts/setup-instance.mjs` | A new instance from the command line. `--worker`: the name into the root `wrangler.jsonc`, an admin secret, the commands to run. Without it (Pages plus Worker): makes the secrets (`.instance-secrets.json`, git-ignored) and writes the app's address, push key and project name into the two `wrangler.jsonc` files. See [Run your own cha7](#run-your-own). |
| `scripts/deploy-live.mjs` | `npm run deploy:live`: cha7's own live deploy. Stops unless the folder is what is on GitHub's main ([Deploy](#deploy-live-check)); its rule is `liveGuard` in `deploy-logic.mjs`. Tests: `scripts/deploy-test.ts`. |
| `scripts/deploy-worker.mjs`, `deploy-logic.mjs`, `instance-keys.mjs` | `npm run deploy`: the deploy of cha7 as one Worker (the button's deploy command). Makes the missing keys once, keeps the rest, never prints a value ([what the deploy makes](#deploy-makes)). Its decisions, apart from the commands (testable). The keys themselves, shared with `setup-instance.mjs`. Tests: `scripts/deploy-test.ts` (`npm run test:deploy`). |
| `.github/workflows/update-cha7.yml`, `scripts/update-cha7.yml`, `scripts/update-copy.mjs`, `update-logic.mjs` | The ["Update cha7" workflow](#updating-button) of a button copy (it never runs in cha7's own repo); the same text where a build can read it, for the link the deploy prints when a copy lacks the workflow; the script the workflow runs (files only: no commit, no push, no network); its decisions (testable). Tests: `scripts/update-test.ts` (`npm run test:update`, also on two small git repos it makes). |
| `scripts/config-test.ts` | `npm run test:config`: the root `wrangler.jsonc` against `worker/wrangler.jsonc` (Durable Object classes, bindings, migrations, date, secrets), and what the button's form reads (`.dev.vars.example`, the form text, the build and deploy commands, no `vars`). |
| `.dev.vars.example` (root) | One line, `ADMIN_BOOTSTRAP`: the one field the Deploy form asks for. Its text is in the root `package.json` (`cloudflare.bindings`). Not a template for local runs (that is `worker/.dev.vars.example`). |
| `scripts/load.ts` | Quota measurement (rows and requests per message). |
| `shared/src/groups.ts`, `web/src/lib/groups.ts`, `web/src/components/NewGroup.svelte` | Group chats: the signed state and its rules; members, per-member delivery, lines, names, @mentions; the create screen. (`web/src/lib/group.ts` is something else: it groups bubbles into runs.) |
| `web/src/lib/once.ts`, `web/src/components/OnceView.svelte` | View once: the states of such a message and what is left of it; the one showing. |
| `web/src/lib/expire.ts` | Disappearing messages: the timers, when a message goes, the content-free quote, the line in the chat. The sweep is `takeExpired` in `db.ts` and `sweepExpired` in `chats.svelte.ts`. Tests: in `batch-test.ts`, `backup-test.ts`, `lock-test.ts`. |
| `scripts/*-test.ts` | Unit tests: group chats (`groups-test.ts`: signed state accepted and refused, group fields and mentions in payloads, readers of a shared upload, one outbox job per member, received group payloads, leaving is final, being added needs a yes, pending members, who counts for the ticks and "Delivered N/M", a waiting copy, a copy noted on the stored row, a "yes" that arrives while my own invitation waits, backups), view once (`once-test.ts`: the `once` flag and the `opened` receipt, closed / opened / expired, opened on another device, the sender's copy, no content in search, export, backup or link, the content-free quote of a reply to one, made content-free again when the reply arrives), rotating keys (chain, message key, signed records, expiry, deletion, handoff between devices: `fs-test.ts`), crypto and payloads (photo, audio and file messages, P2P and call signaling, P2P frames and file headers, relay-only SDP too), backup, invites, client inbox, received batches, outbox, text, grouping, swipe, double-click reply and menu keys, export, device-link trim and download (resume, kept copy), disappearing messages (timer changes, also from a message request, expiry, late arrivals, quotes, sync, backup), verified / pin / archive / marked as unread from another device, the new-chat notice for the default timer, GIF blocks (`media-test.ts`: frames, what is stripped). |
| `web/src/lib/lockcrypto.ts`, `lock.svelte.ts`, `shared/src/lock.ts`, `web/src/components/LockScreen.svelte`, `LockSettings.svelte` | App lock: the crypto and sealed rows, the lock's record and unlocking, its requests, the lock screen, its settings. Unit test: `scripts/lock-test.ts` (also: the unlock token, every case of `lockOpenStep`). |
| `web/src/lib/cover.ts`, `textsize.ts` | The app-switcher cover; the text size (applied before the first paint). |
| `web/src/lib/markdown.ts`, `web/src/lib/text.ts`, `web/src/lib/paste.ts`, `web/src/components/FormattedText.svelte` | Markdown formatting as blocks and spans (`markdown.ts`), links and link cleaning (`text.ts`), pasted HTML as Markdown (`paste.ts`); the one component that draws them (text nodes only). Test: `scripts/text-test.ts`. |
| `web/src/lib/location.ts`, `chatfilter.ts` | A shared place: rounding, the text of a bubble, the maps link per platform, the one position reading. The chat list's All / Unread / Groups / Starred tabs (`star.ts`: which messages can be starred, which choice wins). `chatmenu.ts`: the entries of the chat list's menu. Reactions: `shared/src/emoji.ts` (what one emoji is; test: `scripts/emoji-test.ts`), `emojilist.ts`, `reactpick.ts`. Test: `scripts/share-test.ts` (also: the `contact`, `loc`, `pin` and album payloads, album rows of the log, export lines, backup rows). Received cards, places, albums and pins: `scripts/batch-test.ts`. |

| `web/src/lib/videoplan.ts`, `transcode.ts`, `transcode-video.ts`, `transcode-opus.ts` | Video: the plan that makes a clip fit the size limit (pure), the light entry points, and the two halves that load Mediabunny on demand (video, audio). Test: `scripts/video-test.ts` (the plan, the `video` kind in payloads, P2P headers, previews, view once, export). |
| `web/src/lib/photoedit.ts`, `web/src/components/PhotoEditor.svelte` | The photo editor: steps, rectangles, pixelation, applying a step to a canvas; the full-screen editor. Test: `scripts/photoedit-test.ts`. |
| `web/src/lib/autobackup.ts`, `autobackup-run.ts`, `web/src/components/AutoBackup.svelte` | Automatic backups to a folder: what is kept and when one is due (pure); the folder and the database; the card in Settings › Backup. Tests: in `scripts/backup-test.ts`. |
| `web/src/lib/passkeycrypto.ts`, `passkey.ts`, `webauthn.ts`, `restore.ts`, `shared/src/passkey.ts`, `web/src/components/PasskeyBackup.svelte`, `web/demo/stubs/passkey.ts` | [Passkey backup](#passkey-backup): the crypto (pure); the passkey calls, save, check, restore and the daily refresh; the WebAuthn PRF parts shared with the app lock; putting a restored account on the device (backup files use it too); limits and what is signed; the card in Settings › Backup; its demo stand-in. The server's part is `pk*` in `worker/src/registry.ts`. Tests: `scripts/passkey-test.ts` (`npm run test:passkey`), the `pk*` checks in `scripts/prefilter-test.ts` and `scripts/smoke.ts`. |
| `web/src/lib/safety.ts`, `safetyqr.ts`, `qrscan.ts`, `web/src/components/SafetyScan.svelte` | The safety number, its QR text and what a scanned code means (pure), the camera scanner (BarcodeDetector or jsQR), the scan screen. Test: `scripts/safety-test.ts` (also: the app's QR code read back by jsQR). |
| `scripts/demo-chat.ts` | Sends demo messages to a local account. |
| `web/demo/`, `web/demo.html`, `web/vite.demo.config.ts` | The [demo](#demo): lockdown, stand-ins (`stubs/`), the made-up people and chats, the build check (`check.mjs`), the start page's still picture (`still.mjs`). |
| `scripts/icons.ts`, `icons-shortcut.py` | The app icon, and the icon of the "New note" shortcut. |
| `web/src/lib/p2p.svelte.ts`, `p2pwire.ts`, `call.svelte.ts`, `rtc.ts`, `ring.ts` | P2P chat session and its frames, voice calls, the WebRTC parts both share, the ring tone. |

## <a id="run-your-own"></a>Run your own cha7

One instance serves one community, on your own Cloudflare account. Three
ways; all give the same thing (one Worker):

- [the Deploy to Cloudflare button](#button) (recommended): the fastest
  start, and its copy updates itself every day once the workflow file is
  in (one link, one click, once);
- [fork, then import](#fork-import): for people who want to see every
  update first; you update by hand with GitHub's "Sync fork";
- [the same from the command line](#one-worker-cli).

### <a id="fork-import"></a>Fork, then import (you update by hand)

The Deploy button can't make a fork: it always makes a **new** repo (a copy
that shares no history with cha7), so GitHub's "Sync fork" doesn't exist
there. With a fork, Cloudflare watches **the fork itself**, and an update is
GitHub's own Sync fork button.

1. **Fork** `t0ma5/cha7` on GitHub. A fork of a public repository is public;
   the repository holds no secret, so that is fine.
2. Cloudflare dashboard › **Workers & Pages › Create › Import a
   repository** › connect GitHub if asked › pick the fork.
   - The build command `npm run build` and the deploy command `npm run
     deploy` come from the root `package.json`, as with the button. The
     root `wrangler.jsonc` is the config, as with the button.
   - **Project name:** the Worker's name and your address,
     `https://NAME.YOUR-SUBDOMAIN.workers.dev`.
   - **Build variables** (advanced settings): `ADMIN_BOOTSTRAP`, your
     one-time admin secret (22 to 128 letters, digits, `-` or `_`). There is
     no form here to ask for it: the deploy script takes it from the build
     environment when the Worker has none yet, and stops without it.
   - Leave preview builds off.
3. **Deploy.** The first deploy makes `CERT_KEY` and the push keys and puts
   them, with the admin secret, on the Worker (as with the button). Later
   deploys keep them. Afterwards the `ADMIN_BOOTSTRAP` build variable may be
   deleted: the Worker has its own copy.
4. Become the admin, invite people, add the call relay: as with the
   button (README, steps 4 to 6).

**Updating:** on the fork's GitHub page, **Sync fork › Update branch**.
That is a push to the fork's main branch, so Cloudflare builds and deploys
it. Keys, members and messages stay; open apps offer the update. GitHub
shows "This branch is N commits behind" when there is something new.
- Before syncing, read the notes for versions that need care: [Deploy](#deploy).
- Your own changes in the fork: Sync fork merges; on a conflict GitHub asks
  you to resolve it.
- The "Update cha7" workflow (for button copies) does not run in a fork:
  Sync fork does its job.

**Not tested yet:** this way was set up from the same root config, scripts
and `package.json` as the button (tested 15.12.26), but has not had a full
run on a fresh account: that Import picks up the commands, that a build
variable reaches the deploy script, and that Sync fork deploys.

### <a id="button"></a>The Deploy to Cloudflare button

The button is in the [README](README.md#self-hosting). What it does:

- Cloudflare makes a **new private repo** on your GitHub, seeded with
  cha7's code. It is a copy, not a fork.
- It makes a Worker with your project name and the two Durable Object
  classes (`InboxDO`, `RegistryDO`, SQLite-backed, fine on the Free plan).
- It connects the repo to the Worker (Workers Builds): every push to the
  copy builds and deploys again.
- The build is `npm run build` (the app, into `web/dist`); the deploy is
  `npm run deploy` (`scripts/deploy-worker.mjs`).

The Worker (the root `wrangler.jsonc`) serves the app's files as static
assets. Its code runs only on `/api/*` and `/inbox/*`
([the front door](#front-door)); everything else is a file or the
[404 page](#not-found), and costs no Worker request.

**The form**

- *Project name*: the Worker's name and the first part of your address,
  `https://NAME.YOUR-SUBDOMAIN.workers.dev`. You can rename it there: the
  deploy follows the new name.
- *ADMIN_BOOTSTRAP*: your one-time admin secret.
  - Make it up: 22 to 128 letters and digits, also `-` and `_`. No spaces,
    no other signs.
  - The form does not check it. One that does not fit is refused later as
    "Invite is invalid". Before you have used it, you can change it: the
    Worker's Settings › Variables and Secrets, then deploy again.
  - It works once. After the admin exists, it does nothing.
- *Enable Preview builds*: turn it **off**. cha7 has no use for preview
  versions, and each would be built for nothing.
- Leave the rest as it is (build command `npm run build`, deploy command
  `npm run deploy`).
- If Cloudflare first asks to connect GitHub: connect, then press the
  button again.

**<a id="deploy-makes"></a>What the deploy makes**

`scripts/deploy-worker.mjs` runs on every deploy. It prints names only,
never a value (the build log hides nothing).

1. It lists the Worker's secrets.
2. It makes the ones that are missing, once:
   - `CERT_KEY`: the membership key (32 random bytes). It signs every
     member's certificate;
   - `VAPID_PRIVATE_JWK` and `VAPID_PUBLIC`: the Web Push key pair.
3. `ADMIN_BOOTSTRAP`: the form has put it on the Worker already; it is
   kept. (From the command line it is taken from the environment variable
   of that name. Neither: the deploy stops and says so.)
4. It uploads code, files and the new secrets in one step, and tells the
   Worker its own name (the variable `WORKER_NAME`, for
   [Usage today](#usage-mode)).

A secret that is there is **never replaced**. Later deploys say
`secrets made now: (none)`.

- **Never delete or replace `CERT_KEY`.** A new one makes every member's
  certificate worthless: nobody can send any more, and everyone would have
  to be invited again. There is no way back, Cloudflare does not show a
  secret's value.
- A new Web Push pair would only stop notifications until each device
  opens the app again.
- If the list of secrets can't be read (no network, a token without the
  right), the deploy stops. It never guesses "there are none".
- Half a push pair, or a push pair without `CERT_KEY`: it stops too. That
  is a Worker set up by hand halfway; finish it by hand.
- There are no settings to fill in. `ALLOWED_ORIGINS` is not needed: the
  Worker lets in its own address only ([origins](#origins)).

**<a id="address-first"></a>Pick the address before you invite anyone**

- A member's account, chats, passkeys and push subscription belong to the
  address they opened the app on. On a new address a member starts from a
  backup or links the device again, and a passkey backup does not open.
- So if you want your own domain: add it to the Worker first (Settings ›
  Domains & Routes › Add › Custom domain), open cha7 there, and become the
  admin there.
- Nothing else is needed for it: no setting, no new deploy.
- `workers.dev` is blocked in some countries, as `pages.dev` is. An own
  domain is the way around that too, and the only place a free
  rate-limiting rule can stand ([Known limits](#limits-flood)).

**After the first deploy: a short checklist**

1. The build log ends with `[cha7] deployed.` and shows
   `secrets made now: CERT_KEY, VAPID_PRIVATE_JWK, VAPID_PUBLIC`.
2. Settings › Variables and Secrets: four secrets (`ADMIN_BOOTSTRAP`,
   `CERT_KEY`, `VAPID_PRIVATE_JWK`, `VAPID_PUBLIC`), one variable
   (`WORKER_NAME`).
3. Open your address with `/#admin` at the end, paste your secret and pick
   your name ([how it checks the secret](#admin-bootstrap)). Save a backup
   (Settings › Backup).
4. Make an invite, open it in a second browser, send a message both ways.
5. `https://YOUR-ADDRESS/wp-login.php` answers "Nothing here" (404). That
   page is what keeps junk away from the Worker's code.
6. Trim the build token (next point).

**<a id="build-token"></a>Trim the build token**

- Workers Builds makes an API token named `NAME build token` on your
  account, with edit rights to much more than this Worker.
- My Profile › API Tokens › that token › Edit. Keep only what a deploy
  needs: Account › Workers Scripts › Edit, Account › Account Settings ›
  Read, User › User Details › Read, User › Memberships › Read. Remove the
  rest.
- Then press "Retry build" once: the log must still end with `deployed.`

**<a id="updating-button"></a>Updating a button instance**

Your copy does not follow cha7 by itself. The **"Update cha7" workflow**
does that for you, with nothing to click: it runs on GitHub, in your copy,
every day.

- It takes the newest cha7 that has been out **at least 2 days** (so a bad
  commit can be taken back before it reaches any copy), puts it on your
  main branch, and Cloudflare builds and deploys it by itself. Keys,
  members and messages stay; open apps offer the update by themselves.
- "Out for 2 days" is counted from when **GitHub received** the commit on
  cha7's main branch, not from the date written inside the commit (a
  commit's author can write any date there). The workflow asks GitHub for
  the main branch's list of pushes (the repository activity,
  `repos/t0ma5/cha7/activity`) and takes the newest push that is 2 days
  old and still part of main. A commit that was taken back off main (a
  force push) is never taken. **If that list can't be read, nothing is
  updated** and the run fails with the reason; the next day's run tries
  again.
- What changed is in the run's summary (Actions › Update cha7 › the run).
- Read the notes for versions that need care: [Deploy](#deploy).
- To stop updates: Actions › Update cha7 › "Disable workflow".

*Set it up, once:* **the workflow file.** Open your copy on GitHub and click
**Actions**. If **Update cha7** is in the list on the left, the file is there
and nothing is left to do. If not:

1. Copy all the text of
   [`scripts/update-cha7.yml`](https://raw.githubusercontent.com/t0ma5/cha7/main/scripts/update-cha7.yml).
2. In your copy: **Add file › Create new file**, with exactly this name, the
   first dot and the slashes included: `.github/workflows/update-cha7.yml`
3. Paste the text and press **Commit changes**.
4. To try it at once: **Actions › Update cha7 › Run workflow**. A green check
   means it works; Cloudflare then deploys what changed, if anything did.

(A shortcut: while the file is missing, the build log of every deploy on
Cloudflare ends with a link that opens this new file, filled in. No link there
means the file is in place.) In a **fork** ("forked from t0ma5/cha7" under the
repository's name) the workflow does nothing: press **Sync fork** instead.

*What an update does to your files* (`scripts/update-copy.mjs`; your copy
was seeded from cha7, not forked, so the two share no git history and this
is no git merge):

- Your copy notes the cha7 version it is at, in the file `.cha7-upstream`.
- An update takes over **what cha7 changed since then**: changed and new
  files are set to cha7's version, files cha7 removed are removed.
- Files cha7 did not change are left alone. Files only you have are never
  touched.
- A file that both you and cha7 changed: cha7's version wins. The update's
  commit in your copy shows the difference, so you can put your change
  back. That is the price of keeping it simple: no merge conflicts to
  solve, but your own edits to cha7's files don't survive an update of
  those files by themselves.
- The first update of a copy has no noted version yet: every file of cha7
  is set to cha7's version, once.
- The Worker's name in `wrangler.jsonc` stays yours.
- Workflow files (`.github/workflows/`) are never changed: GitHub does not
  let a workflow do that. If the workflow itself ever needs a newer text,
  the release notes say so.
  - **23.12.26: it does.** The workflow now reads the list of pushes with
    the run's own token and hands it to the update script (`--activity`),
    and the `actions/checkout` step is pinned to one exact commit
    (`11bd7190…`, v4.2.2) instead of a tag that can be moved. Replace
    your copy's `.github/workflows/update-cha7.yml` with the text of
    `scripts/update-cha7.yml`. A copy that keeps the old file still
    works after it took this update: its new update script asks GitHub
    for the list itself, without a token (GitHub allows 60 such requests
    an hour per address, shared with other runs on the same machine), and
    updates nothing on a day it gets no answer.

*Good to know:*

- The workflow follows cha7's `main` branch, 2 days behind: what the live
  cha7 itself ran 2 days ago. There are no version numbers. A bad commit
  that is undone by a new commit on top (a revert, not a force push)
  still reaches copies when it turns 2 days old, and the fix 2 days after
  it was pushed: taking a commit off main is what keeps it from copies.
- It uses no secret of yours and nothing of Cloudflare: only the run's own
  GitHub token, to write your main branch. No GitHub setting to change (it
  opens no pull request).
- It fetches cha7 from its public address, but runs **your copy's own**
  update script, the one already on your main branch: code fetched just
  then never runs with write access to your repo. A newer update script
  arrives with the update like any other file and is used from the next
  run.
- The 2 days are the safety net instead of a review: if cha7's repo ever
  got a bad or hostile commit, there are 2 days to take it back before any
  copy takes it. Want to look at every update first instead? Turn the
  workflow off and update by hand (below).
- A protected main branch that GitHub Actions may not push to makes the run
  fail with a clear message.
- It costs well under a minute of GitHub Actions a day (a private repo has
  2,000 free minutes a month).

*By hand instead* (no workflow), in a clone of your copy with a clone of
cha7 next to it:

```bash
git clone https://github.com/t0ma5/cha7.git ../cha7-upstream
```
```bash
node scripts/update-copy.mjs --upstream ../cha7-upstream
```
```bash
git add -A
```
```bash
git commit -m "Update cha7"
```
```bash
git push
```

**Optional extras** (Settings › Variables and Secrets › Add, type Secret;
they are kept across deploys):

- *The call relay* (TURN), for calls and P2P chats through mobile data and
  strict Wi-Fi: the Deploy button can't make it, so add it by hand once.
  How, step by step: [the call relay](#turn-relay).
- *Usage today* (Settings › Admin in the app): an API token with Account ›
  Account Analytics › Read as `CF_ANALYTICS_TOKEN`, and your 32-character
  account id as `CF_ACCOUNT_ID`.
- Variables you add in the dashboard stay too (the deploy passes
  `--keep-vars`).

**The free plan's limits** are per day and for the whole Cloudflare
account, all its projects together: 100,000 Worker requests, 100,000
Durable Object requests, 5 million rows read, 100,000 rows written, among
others ([Staying within the Cloudflare Free plan](#staying-within-the-cloudflare-free-plan)).
When one runs out, cha7 stops until 00:00 UTC. The app's files don't count.

### <a id="turn-relay"></a>The call relay (TURN): add it later

Calls and P2P chats try a direct path between the two devices first
(STUN). On mobile data and strict Wi-Fi that often fails; then a relay
passes the encrypted traffic along. cha7 uses Cloudflare's TURN relay.
**The Deploy button can't set it up** (a TURN key is made in the dashboard,
not by a deploy), so a new server starts without it, and Settings › Admin
says so ("Call relay: not set up").

Without it: calls and P2P chats work only where a direct path exists, and
"Relay only" (which hides your IP address from the other person) can't be
used.

**Set it up, about 5 minutes:**

1. Cloudflare dashboard › **Realtime › TURN Server** › **Create a TURN
   key**. Any name.
2. Cloudflare shows a **key ID** and a **secret** (it may call it "API
   token"). **The secret is shown only this once:** copy both now. Lost it?
   Make a new key.
3. **Workers & Pages › your Worker › Settings › Variables and Secrets › Add**,
   type **Secret**, twice:
   - `TURN_KEY_ID` = the key ID;
   - `TURN_KEY_API_TOKEN` = the secret.
   No redeploy needed; the secrets are kept across deploys.
   (From the command line instead: `npx wrangler secret put TURN_KEY_ID`,
   then `TURN_KEY_API_TOKEN`, in the folder of your Worker's config.)
4. Check: Settings › Admin no longer shows "Call relay: not set up". Then
   turn on "Relay only" (Settings › General › Privacy) and make a call: it
   connects through the relay.

**What it costs** (Cloudflare's Realtime pricing, checked December 2026):

- No card needed: it works on the free plan as it is. The live instance
  uses it this way.
- The first **1,000 GB a month** of relayed data are free, on the whole
  account. That is a lot: a relayed voice call uses some tens of MB an hour.
- Settings › Admin › Usage today shows this month's relay data against the
  1,000 GB (needs the Usage card's token).
- Two points Cloudflare's pages leave open: one page says TURN alone (without
  its video service) costs $0.05 a GB, while the pricing page says the
  1,000 GB are free for TURN too; and none says what happens past 1,000 GB
  on an account without a card. Watch the Usage card if your server makes
  many relayed video calls.

### <a id="one-worker-cli"></a>The same from the command line

You need [Node.js](https://nodejs.org) 22.19 or newer (wrangler asks for
it) and git.

```bash
git clone https://github.com/t0ma5/cha7.git
```
```bash
cd cha7
```
```bash
npm install
```
```bash
npx wrangler login
```
```bash
node scripts/setup-instance.mjs --worker --name my-cha7
```

- That writes the name into the root `wrangler.jsonc`, makes your admin
  secret, and prints the next commands: set `ADMIN_BOOTSTRAP`, then
  `npm run build` and `npm run deploy`.
- The deploy is the same script the button runs. On the very first deploy
  there is no Worker yet: the script reads that from wrangler's answer and
  goes on. Should it stop there instead, and only if a Worker of that name
  was never deployed, run it again with `CHA7_NEW_WORKER=1`. Never on a
  Worker that exists: it would get a new `CERT_KEY`.
- Later: `git pull`, `npm install`, `npm run build`, `npm run deploy`.
- Extra arguments go to wrangler: `npm run deploy -- --name other-name`.
  `--name other-name` and `--name=other-name` are both read as the
  Worker's name (the secrets are listed and the code deployed for that
  Worker, and the name is passed on once); `--name` without a value stops
  the deploy.

## Development

```bash
npm install
cp worker/.dev.vars.example worker/.dev.vars   # local-only secrets, DEV_MODE=1
npm run build                                   # the app into web/dist (the Worker serves it: needed before dev:worker)
npm run dev:worker                              # the Worker on 8787: the app and the server
npm run smoke
npm run build:cli && npm run smoke:cli          # the command line, end to end
npm run build:cli && npm run smoke:tui          # cha7 tui, end to end (starts its own server, ports 8803 to 8806)
```

- Admin: open `http://127.0.0.1:8787/#admin=local-dev-bootstrap-secret-0001`.
  A second user: open an invite link on `http://localhost:8787` (another
  origin, so separate storage; it must be listed in `ALLOWED_ORIGINS`).
- <a id="origins"></a>**Which page addresses may connect** (`ALLOWED_ORIGINS`,
  `shared/src/origin.ts`):
  - set (comma-separated; spaces and empty entries are dropped): only those
    addresses. The live instance sets it;
  - not set or empty: only the address the request itself came to. A new
    instance needs no setting, and a custom domain added later just works;
  - a request with no `Origin` is never let in, whatever the list says.
- **The Worker on 8787 serves the whole app** (the live config has the
  app's files), as the live instance does. `ALLOWED_ORIGINS` in
  `worker/.dev.vars` must hold `http://127.0.0.1:8787`.
  - `npm run dev:worker` passes `--infer-origin-from-routes=false`. Without
    it wrangler shows the Worker every local request as coming to
    `https://cha7.boxtaiwan.com` (the route in the config), and no local
    page may connect (403).
- **As one Worker** (the root `wrangler.jsonc`), the other way to run it
  locally:
  ```bash
  npm run build
  # .dev.vars next to the root wrangler.jsonc: the lines CERT_KEY, ADMIN_BOOTSTRAP, VAPID_PRIVATE_JWK, VAPID_PUBLIC of worker/.dev.vars
  npm run dev:one                                # the app and the server on 8801
  BASE=http://127.0.0.1:8801 npm run smoke
  ```
  The smoke test passes both ways. It also checks that junk paths get the
  404 page and that a connect with no Origin, or another site's, is refused.
  - The root config names its secrets (`secrets.required`), and wrangler then
    reads only those names from `.dev.vars`. So `VAPID_PUBLIC` is on that
    list there (in `worker/wrangler.jsonc` it is a plain variable).
  - The root config has no `vars`: the Deploy form would show each as a
    field. `npm run dev:one` passes the two a local run needs
    (`--var DEV_MODE:1 --var WORKER_NAME:cha7`); a `DEV_MODE` line in the
    root `.dev.vars` is not read.
  - `CHA7_DEPLOY_DRY=1 npm run deploy` shows what a deploy would do. It
    asks nothing of Cloudflare and sends nothing (`CHA7_DRY_SECRETS`: the
    secret names to pretend the Worker has, comma-separated).
- After changing `worker/.dev.vars`, restart both dev servers (hot reload
  keeps the old values); the first requests after a restart can fail while
  warming up.
- `npm run check` type-checks everything. Unit tests: `npm run test:e2e`,
  `test:fs`, `test:backup`, `test:invite`, `test:inbox`, `test:batch`, `test:prefilter`, `test:frontdoor` (the shared check-then-forward step),
  `test:origin` (allowed addresses, the push contact), `test:cert` (the server's key, certificates that end, `/api/instance`), `test:certclient` (which certificate the app sends, when it fetches and stores one),
  `test:version` (`/version.json` and the update check; the built file needs `npm run build`), `test:deploy` (the one-Worker deploy: keys made once then kept, dry runs; needs `npm run build` first for the dry runs),
  `test:config` (the two `wrangler.jsonc` files in step, what the Deploy form reads), `test:update` (the "Update cha7" workflow of a button copy; needs git), `test:media`, `test:outbox`, `test:text`,
  `test:group`, `test:groups`, `test:once`, `test:swipe`, `test:export`, `test:link`, `test:import`, `test:lock`,
  `test:webpush` (the encrypted call push against the RFC 8291 example, the per-sender read budget),
  `test:share`, `test:safety` (safety number and its QR code), `test:photoedit` (the photo editor's geometry and pixelation), `test:video` (the video plan, the `video` kind),
  `test:cli` (the command line: builds it, then unit tests and a run against a stand-in server on 127.0.0.1),
  `test:tui` (the terminal client: builds it, then its storage against IndexedDB, the files on the disk, the lock, the screen, the photo cleaner).

## Deploy

Setting up a new instance, step by step: [Run your own cha7](#run-your-own)
(the button or the command line). What follows is for updating
the live instance, and the notes of changes that needed care. A button
instance updates with one step: `npm run build`, `npm run deploy`, or a
push to the button's copy.

**The live instance** ([where it runs](#hosting)): one Worker, `cha7-inbox`,
the server and the app at `cha7.boxtaiwan.com`:

```bash
npm run deploy:live        # the check below, npm run build, then wrangler deploy in worker/
```

- <a id="deploy-live-check"></a>**Only what is on GitHub goes live** (`scripts/deploy-live.mjs`, its
  rule `liveGuard` in `scripts/deploy-logic.mjs`). Before anything is
  built, the deploy stops if a tracked file has a change that is not
  committed, or if HEAD is not on `origin/main` (not pushed), and says
  which. Untracked files only get a warning; so does an older commit that
  is on `origin/main`. To deploy anyway:
  `npm run deploy:live -- --allow-unpushed` (it says what it deploys).
  Other arguments go to `wrangler deploy`. `CHA7_DEPLOY_DRY=1` asks git and
  says what would run, building and sending nothing. `npm run deploy` (the
  Deploy button's command, for everyone else's copy) does not go through
  this check.

- The Worker deploy uploads the app's files from `web/dist`: always build
  first. `npm run deploy:live` does.
- A bad version: `npx wrangler rollback` in `worker/` (app and server go
  back together).

Signed membership certificates, the server's key, `/api/instance`, `v` and
`built` in `/version.json` (federation step 0; **built 15.12.26, not
deployed yet**): one `npm run deploy:live`, the server and the app together.
- **No way back.** After this deploy every device takes a new certificate
  in place of its old one. The Worker from before knows only the old
  format: rolled back, it would refuse everyone's sends as "not a member".
  A fix goes forward.
- No inbox migrates, no row is written by the deploy, and none per connect:
  a certificate is signed in memory. `CERT_KEY` is not touched.
- **What members see: nothing, once their app runs the new version.**
  - The deploy cuts open sockets as always; apps connect again.
  - A new app starts with the old certificate in its storage. It never
    sends it: the first hello brings a new one, and the outbox goes on. No
    tap, no question.
  - A restored backup, a passkey restore or a device link made before the
    deploy carries an old certificate too: the same, the first connect
    replaces it.
- **An app still running the old code** (a tab that was not reloaded):
  - it connects and receives as before;
  - its sends, key lookups and file uploads were answered 503 with a wait
    on deploy day (the message stayed in the outbox as "try later"). Since
    16.12.26 the old format gets 403 like any junk; by then every app had
    updated;
  - it shows "A new version is ready" (the build changed) and reloads by
    itself in the background. Then it sends.
- **The command line** (`cha7 send`, `cha7 listen`): a bot's built program
  does not update by itself. Until its owner builds it again (`git pull`,
  `npm install`, `npm run build:cli`), its sends fail with a 503 ("The
  server is busy or reached its daily limit. Try again later."), which is
  the wrong reason: say it to whoever runs a bot. After the new build
  nothing more is needed: the state file's old certificate is replaced on
  the first connect.
- Requests: none added in normal use (the certificate rides in the hello).
  `GET /inbox/<key>/cert` is used only by a device that has none it can
  use: 1 Worker request and 1 Durable Object request. `/api/instance`: 1
  Worker request, no Durable Object; nothing in cha7 calls it yet.
- Button instances get this with their next update; nothing to set.
  Their `CERT_KEY` (made by the first deploy) gives each its own key.

Federation step 1 (1:1 text between two servers, the Federation card;
**deployed 15.12.26**, after step 0 on the same day): one `npm run deploy:live`.
- **What members see: one thing.** Their contact link now ends in
  `&h=<this server>`. An app still running the old code can't read such a
  link ("That doesn't look like a cha7 contact link") until it reloads;
  it reloads by itself when it sees the new build. Old links without `&h=`
  keep working.
- Everything inside one server works as before: no envelope, certificate or
  stored format changed, `PROTOCOL_VERSION` stays 5, no inbox migrates.
- A new card in Settings › Admin: Federation, with an empty list. Until the
  admin adds a server there, nothing can cross and nothing is asked of
  anyone.
- Requests and rows: none added while the list is empty. Opening the card:
  1 Worker request, 1 registry request, 1 row read. Changing the list: 1
  row written. With a server on the list: see
  [the cost of one message](#federation).
- Rollback is possible: the old Worker ignores the stored list and old apps
  ignore a contact's `home`. Contacts on other servers would then send to
  nobody (their messages are dropped by my own server as "no such inbox").

**The landing page** `cha7.pages.dev` (static, no app, no Functions; only
when the start page's text or look changed):

```bash
npm run build
npm run build:pages-site   # the landing build (web/landing) and the static site into web/dist-pages
npm run deploy:pages-site  # deploys it from a copy outside the repository
```

- From inside the repository wrangler would find a config in a parent folder
  and use it (on 15.12.26 that deployed the whole app with its Functions).
  So the script deploys a copy from a temporary folder. Its output must not
  say "Uploading Functions bundle".

The live move (15.12.26): `cha7.boxtaiwan.com` moved from the Pages project to
the Worker `cha7-inbox`, and `cha7.pages.dev` became the landing page.
- The switch: the one-step takeover was refused (the hostname had a DNS
  record), so the domain was removed from the Pages project (which also
  deleted its CNAME), then `wrangler deploy` in `worker/` took it. About a
  minute of downtime; the certificate worked at once.
- Members on `cha7.boxtaiwan.com` kept everything (same address). Members
  who used pages.dev moved with a backup file with chat history.
- Then `ALLOWED_ORIGINS` became `https://cha7.boxtaiwan.com` only, and the
  Usage card went to Worker mode (`WORKER_NAME` `cha7-inbox`,
  `CF_PAGES_SCRIPT` gone).
- Out of the repository: `web/functions/`, `web/public/_routes.json`,
  `web/wrangler.jsonc`, `.assetsignore`, the Pages way of
  `setup-instance.mjs` and of the local smoke test. One hosting mode.
- The landing page is the app's own start page without the app: the hero and
  the 16 feature cards are shared components (`PromoHero.svelte`,
  `PromoAbout.svelte`), so the two cannot drift apart.
- The runbook: [docs/plans/live-move.md](docs/plans/live-move.md).

wrangler 4.173.1 (from 4.163.0) and the "Update cha7" workflow: **nothing
to deploy for the live instance.**
- wrangler is the build and deploy tool; the Worker's and the app's code
  did not change. It clears the `npm audit` finding (`ws` in wrangler's
  local dev server, GHSA-37g9-w4hg-h9qr).
- It needs Node.js 22.19 or newer on the machine that builds or deploys.
- The next `wrangler deploy` and `wrangler pages deploy` use it. Checked
  without deploying: both configs bundle (`wrangler deploy --dry-run`), and
  the smoke test passes in both setups.
- The workflow file is in the repo but does nothing here (it only runs in
  copies).

The Deploy button and its deploy script: **nothing to deploy for the live
instance.** The root `wrangler.jsonc` lost its `vars`, `setup-instance.mjs`
got `--worker`, and the README's button is live from the push on. The
Worker and the app did not change.

(Before the live move the order was "Worker first, then Pages", with the
app built in `web/`; the notes below were written for that.)

[Usage today in Worker mode](#usage-mode): **Worker and app, in any
order.** The live instance has `CF_PAGES_SCRIPT` set, so its card shows the
same lines as before. The answer now says the mode; an app from before
ignores that, and the new app takes an answer without it as Pages mode. The
kept answer (5 minutes) is dropped once after the Worker deploy. The app
changed, so open apps show the update banner. No request and no row is
added.

The front door, the 404 page, origins and the push contact (inbox schema
v17): **Worker and Pages, in any order.** Nothing over the wire changes and
no app reload is needed.
- Worker: each inbox migrates on its next wake. `push` gets the column
  `origin`; nothing else is touched. That wake writes the schema change and
  the inbox's one kept value, once. Open sockets are cut by the deploy as
  always and connect again.
- A device with push on: its subscription row is written once more on its
  next connect (it gets its address). Until then its pushes name the first
  `https` entry of `ALLOWED_ORIGINS`, as before.
- `ALLOWED_ORIGINS` stays set on the live instance: who may connect does
  not change. New: a connect with no `Origin` is refused even if the list
  ever held an empty entry.
- Pages: unknown paths now answer with the 404 page and status 404, no
  longer with the app ([why nothing breaks](#not-found)). The two Functions
  run the same checks as before, through the shared front door. Check the
  deploy output still says "Uploading _routes.json". `/.assetsignore` is
  served there as a small text file; it holds one file name.
- The Worker's fetch handler now forwards `/api/*` and `/inbox/*`. On the
  live `cha7-inbox` it has no public URL, so nothing reaches it.
- No request is added, and no row per message. A back-roll to the v16
  Worker is fine: it ignores the new column.

Inbox schema v16 ([a stored message is one row](#one-row)): **the Worker
only.** The app and what goes over the wire don't change, so nothing needs
a reload and the order doesn't matter. Each inbox migrates on its next
wake: `msgs` gets the column `have`; the rows of the `acks` table are
folded into it once and the table is dropped; `blobs` loses its index on
`created`. No message is lost and none is sent to a device a second time
(checked with inboxes filled on v15: the device that had acked 75 held
messages got none again, the offline one got all 75). That one wake costs
more than usual: locally 233 rows read and 2 written for an inbox that
holds nothing, 754 read and 77 written for one holding 75 messages a
device had acked (one row written per such message). The reads count
toward that inbox's daily read cap like any others. A send that is being
held at the moment of the deploy fails and the sender's app sends it
again. **There is no way back to the v15 Worker** once inboxes have
migrated: it would look for the `acks` table that is gone. A fix goes
forward.

Inbox schema v15 ([a woken inbox reads little](#cold-wake)): deploy the
Worker first, then the app. Each inbox migrates on its next wake (two new
columns, `msgs.ord` and `devices.cur`; the KV keys `schema`, `cfg`, `gate`,
`reads`, `n` folded into one value `hot`); the first wake after it counts
what it holds once. No data is moved or lost. Apps send `Cha7-Retry: 1` on
a resend; an app from before simply doesn't, and its resends may be
stored twice (receiving apps drop the copy). Reload open apps after the
deploy.

Optional, for [Usage today](#usage-today): `CF_ANALYTICS_TOKEN` and
`CF_ACCOUNT_ID` (same way, in `worker/`). Forwarding a file once and the
longer wait for group receipts changed only the app (and the `src` field of
a file in the sync copy between my own devices; every device updates).

Secrets (`CERT_KEY`, `ADMIN_BOOTSTRAP`, `VAPID_PRIVATE_JWK`) are set once with
`wrangler secret put`. Optional: the call relay, see [the call relay](#turn-relay).

Files up to 25 MB (`MAX_MEDIA_BYTES`; admin setting *File sharing limit*
now 1 to 25, still 10 by default) need **Worker and app deployed
together, the Worker first**. No migration, no new secret or binding, no
change to `_headers`; nothing changes for members until the admin raises
the limit in Settings › Admin › Settings › Chats. Reload every open tab before raising
it: an app from before drops a message whose file is over 10 MB as
unreadable. Rebuild the command line with `npm run build:cli`.

Videos, the photo editor, automatic backups and the QR check of a safety
number are in the web app only: deploy Pages, the Worker is unchanged (it
stores a video's chunks like any file's). `web/public/_headers` changed in
one place: `Permissions-Policy` now has `camera=(self)` (it was `camera=()`),
which "Scan their code" needs; the CSP is unchanged (`media-src 'self' blob:`
already covers video). Every device has to run the new app to see videos: an
older one drops a `video` message as unknown ("A message came from a newer
cha7"). One new bundled library, loaded only when a scan starts in a browser
without its own QR reader: jsQR (Apache-2.0, see `THIRD_PARTY_NOTICES.md`).
The command line (`cha7 bot` / `cha7 listen` now say when they start and
stop listening) is rebuilt with `npm run build:cli`.

The unlock token, the per-sender read budget and the call push come
together (inbox schema v14) and need **Worker and app deployed together,
the Worker first**:
- Each inbox migrates itself on its next wake: two columns on `locks`
  (`tok`, `next`), two on `push` (`p256dh`, `auth`), and the block list
  copied into KV (`gate`). No data is moved or lost.
- No new secret, no new binding, no change to `_headers` or the CSP (the
  service worker is already allowed; a push payload needs nothing more).
  One new server setting, `senderReadShare` (10 by default), shows up in
  Settings › Admin by itself.
- Protocol changes, all without a compatibility path: the `push` frame now
  must carry `p256dh` and `auth` (an app from before sends it without; the
  inbox ignores that frame instead of closing the socket, which would only
  make that app reconnect in a loop); `open` on `/lock` carries `tok` and
  its `ok` answer `next`, `set` answers with `tok`, and there is the new
  `ack`; the signed lock requests have a new signature context
  (`cha7-lock-v2`); `/send` takes `Cha7-Push: call`.
- **Reload every open cha7 tab after the deploy** (the app offers the
  update by itself). An app from before can't turn the lock on, change the
  PIN or the panic PIN until it is reloaded (its signed lock requests are
  refused with 401, on purpose: it would not keep the new record's token
  and the PIN would then be dead). An old tab that sits at the lock screen
  sends no token: fine for a record that has none yet, a counted `stale`
  try for one that has.
- Locked devices keep working: a lock record from before has no token, and
  gets its first one at the next right PIN.
- Push subscriptions made before keep working for messages. "Incoming
  call" needs the subscription's keys, which each device sends by itself
  on its first connect with the new app.
- The command line is not affected (it uses none of the three); rebuild it
  anyway with `npm run build:cli` so it ships the same shared code.

The app lock needs both halves deployed, the Worker first: its inbox gets a
new table (schema v12) by itself on its next wake, no data is moved, and an
app from before simply has no lock settings. No new secret, no new binding,
and `_headers` is unchanged.

The signed "Forget device" (inbox schema v13: two columns added to `gone` on
the next wake, no data moved) needs Worker and app deployed together: the
`unlink` frame now carries a signature, and a device link made by an app
from before can't be opened by a new one (the bundle key's scrypt cost
changed), so link again after updating both devices.

Albums, contact cards, locations, the pinned message, code blocks, spoilers
and the chat list tabs are in the web app only: deploy Pages, the Worker is
unchanged. `web/public/_headers` changed in one place (`Permissions-Policy`
now has `geolocation=(self)`), so the location button only works once that
file is deployed. Every device has to run the new app: an older one drops
the new message types ("A message came from a newer cha7"), and shows code
blocks and spoilers with their markers.


Batch of 23.12.26 (signed requests name the server, passkey backup keys
sealed per passkey, strangers' counts with a date, and the rest of that
day's list): **one deploy, the server and the app together**
(`npm run deploy:live`). `PROTOCOL_VERSION` stays 5: no envelope changed,
messages waiting on a server are read as before, and two servers on
different versions go on exchanging messages.

- **Reload every open cha7 tab after the deploy** (the app offers the
  update). An app from before signs its registry requests the old way and
  gets 401 for them until it is reloaded: creating an invite, the admin
  page, the call relay's credentials, passkey backup calls, deleting the
  account, joining, and the HTTP request for a certificate. Messages are
  not affected: connecting, sending, receiving and files are signed for
  the inbox, and every connect still brings a certificate.
- **The command line** must be rebuilt (`npm run build:cli`): an older one
  can't join, and can't fetch a certificate between connects (its sends
  work while the certificate from its last connect is good). Its state
  file is read as it is; the server's key is added to it on first use.
- **A friend server that has not updated** keeps working in both
  directions. It still signs its answers to requests that did not check;
  the updated side takes or refuses those as before.
- **Storage:** the inbox goes to schema 19 on its next wake (two columns
  added to `strangers`, existing rows dated to that day; nothing else is
  read or moved). The registry's tables are unchanged; a passkey label
  may now be up to 2200 bytes. On devices: three new kv rows
  (`clockHigh`, `fsPruned`, `serverKeyOk`), optional fields on rows
  (`ets` on a message, `miss` on a quote, `avKeys` on a contact), no
  database version change. A passkey backup made before keeps restoring;
  see [the passkey backup](#passkey-backup) for the one tap that seals
  its keys.
- **Button copies** should replace their workflow file once
  ([Updating a button instance](#updating-button)).
- `web/public/_headers` changed: `Strict-Transport-Security:
  max-age=31536000` on every file the Worker serves (this host only, no
  `includeSubDomains`, no `preload`). A browser that has seen it asks
  this address over https only, for a year: do not serve the app's
  address over plain http afterwards.

Rotating `CERT_KEY` invalidates every member's
certificate. The Worker must stay named `cha7-inbox`: Durable Object data is
tied to the script name.
