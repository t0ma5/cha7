<script lang="ts">
  // A note on its own page (over the notes chat): the whole note drawn as
  // Markdown, its photos and files above the text as in the chat. "Edit" (or
  // a double tap) turns it into a text box with a small formatting bar; it is
  // saved on Done and on leaving: an edit, which my other devices follow.
  // Checklists can be ticked while not editing. A new note ("New note" in the
  // list view) starts empty; its first save sends it.
  //
  // What is typed is also kept as a draft while it is typed (kv, sealed by the
  // app lock), so a reload, the app lock, a closed tab or a crash loses
  // nothing: the note (or "New note") opens with it again. See DOCS "Notes".
  //
  // Here a long note (up to 1 MB) is drawn whole; the chat view and the list
  // show only its start.
  import { onDestroy, tick } from 'svelte';
  import { MAX_ALBUM } from '@cha7/shared';
  import type { Chats } from '../lib/chats.svelte.ts';
  import { getMessage, kvDel, kvGet, kvSet, listMessagesAround, type Message } from '../lib/db.ts';
  import { beforeLock } from '../lib/lock.svelte.ts';
  import { MAX_FORMAT_NOTE, toggleTask } from '../lib/markdown.ts';
  import { draftState, noteDraftKey, noteTitle, type NoteDraft } from '../lib/notes.ts';
  import { holdReload } from '../lib/update.svelte.ts';
  import { htmlToMarkdown } from '../lib/paste.ts';
  import { trapFocus } from '../lib/focus.ts';
  import FormattedText from './FormattedText.svelte';
  import MediaView from './MediaView.svelte';
  import Icon from './Icon.svelte';

  let {
    chats,
    peer,
    id,
    pinned,
    onClose,
    onDelete,
    onPurge,
    onOpenImage,
    onTag,
    onRemind,
  }: {
    chats: Chats;
    /** The notes chat (my own key). */
    peer: string;
    /** The note's message (an album: its first photo), or null for a new note. */
    id: string | null;
    /** The id of the chat's pinned message, if any. */
    pinned?: string;
    onClose: () => void;
    /** Delete: the rows of the note (the chat view moves them to the trash). */
    onDelete: (rows: Message[]) => void;
    /** A note in the trash, "Delete for ever" was confirmed: its rows. */
    onPurge: (rows: Message[]) => void;
    onOpenImage: (url: string, mime: string, m: Message) => void;
    /** A tag in the note was tapped. */
    onTag: (tag: string) => void;
    /** "Remind me" for this note: the chat view opens the time sheet. */
    onRemind?: (m: Message) => void;
  } = $props();

  // svelte-ignore state_referenced_locally
  let noteId = $state<string | null>(id);
  /** The note's row (an album: the first photo's); null until read, or for a new note not saved yet. */
  let m = $state.raw<Message | null>(null);
  /** Its rows with a photo, audio or file, in order (an album: every photo). */
  let media = $state.raw<Message[]>([]);
  // svelte-ignore state_referenced_locally
  let editing = $state(id === null);
  let text = $state('');
  let busy = $state(false);
  let error = $state('');
  let confirmDelete = $state(false);
  let box: HTMLTextAreaElement | undefined = $state();
  /** The page is closing (or gone): nothing is read or shown any more. */
  let closed = false;

  async function load() {
    const want = noteId;
    if (!want) return;
    const row = await getMessage(peer, want);
    if (closed || noteId !== want) return;
    if (!row || row.deleted || row.sys) {
      // Deleted (here, or on another device of mine): nothing to show.
      if (!editing) {
        void kvDel(noteDraftKey(want)).catch(() => {});
        onClose();
      }
      return;
    }
    let rows = row.media ? [row] : [];
    if (row.al) {
      const win = await listMessagesAround(peer, row.id, MAX_ALBUM, MAX_ALBUM);
      if (closed || noteId !== want) return;
      const album = (win?.rows ?? []).filter((x) => x.al === row.al && x.media && !x.deleted && !!x.trash === !!row.trash);
      if (album.length) rows = album;
    }
    m = row;
    media = rows;
    if (!draftRead) await readDraft(row);
  }

  // ---------- The draft: what is typed here and not saved yet ----------

  /** The saved text the typing started from: with it the draft can tell later whether the note was saved elsewhere since. */
  let base = '';
  /** A draft for this note is in kv (so it is deleted once nothing is unsaved). */
  let kept = false;
  /** The draft was looked for: only then is one written or deleted. */
  let draftRead = false;
  /** A draft from before the note was changed on another device: the page shows the saved note and asks. */
  let draftAsk = $state.raw<NoteDraft | null>(null);
  let draftTimer: ReturnType<typeof setTimeout> | null = null;

  /** Once, when the page has its note (a new note: at once): a draft left by a reload, the lock or a closed tab comes back. */
  async function readDraft(row: Message | null) {
    const key = noteDraftKey(row?.id ?? null);
    const d = await kvGet<NoteDraft>(key).catch(() => undefined);
    if (closed || draftRead) return;
    draftRead = true;
    if (!d) return;
    kept = true;
    const what = draftState(d, row ? row.text : null);
    if (what === 'none') return forgetDraft(key);
    // Typing has started meanwhile: that is the newer text.
    if (row ? editing : text.trim() !== '') return;
    if (!row) text = d.text;
    else if (!canEdit) return;
    else if (what === 'changed') draftAsk = d;
    else {
      base = row.text;
      text = d.text;
      editing = true;
      void tick().then(() => box?.focus({ preventScroll: true }));
    }
  }
  // svelte-ignore state_referenced_locally
  if (id === null) void readDraft(null);

  /** "Edit my text": the draft goes into the text box (nothing is saved before Done or leaving). */
  function useDraft() {
    const d = draftAsk;
    if (!d || !m) return;
    draftAsk = null;
    error = '';
    base = m.text;
    text = d.text;
    editing = true;
    void tick().then(() => box?.focus({ preventScroll: true }));
  }
  function dropDraft() {
    draftAsk = null;
    forgetDraft();
  }
  /** The note's draft leaves kv (saved, deleted, or nothing unsaved any more). */
  function forgetDraft(key = noteDraftKey(noteId)) {
    if (draftTimer) clearTimeout(draftTimer);
    draftTimer = null;
    if (!kept) return;
    kept = false;
    void kvDel(key).catch(() => {});
  }
  /** Writes the draft now (or deletes it when nothing is unsaved). */
  function writeDraft(): Promise<void> {
    if (draftTimer) clearTimeout(draftTimer);
    draftTimer = null;
    if (!draftRead || closed || draftAsk || busy) return Promise.resolve();
    if (!dirty()) {
      forgetDraft();
      return Promise.resolve();
    }
    kept = true;
    return kvSet(noteDraftKey(noteId), { text, base, at: Date.now() } satisfies NoteDraft).catch(() => {});
  }
  // A moment after the last key, like the message box's draft.
  $effect(() => {
    void text;
    if (!editing) return;
    if (draftTimer) clearTimeout(draftTimer);
    draftTimer = setTimeout(() => void writeDraft(), 400);
  });
  // At once when the app goes to the background (it may be closed or locked there), and before this tab locks.
  $effect(() => {
    const now = () => void writeDraft();
    const hidden = () => document.hidden && now();
    document.addEventListener('visibilitychange', hidden);
    window.addEventListener('pagehide', now);
    const off = beforeLock(writeDraft);
    return () => {
      document.removeEventListener('visibilitychange', hidden);
      window.removeEventListener('pagehide', now);
      off();
    };
  });
  // Unsaved text: an automatic update reload waits (lib/update.svelte.ts).
  $effect(() => {
    if (editing && text.trim() !== (m?.text ?? '').trim()) return holdReload('note');
  });

  // The note's card changes whenever its row does (an edit, a tick, its text or file arriving,
  // archived on another device): the row is read again. Not while it is being edited here.
  const card = $derived(noteId ? chats.noteCards.find((x) => x.id === noteId) : undefined);
  $effect(() => {
    void card;
    void noteId;
    if (editing && m) return;
    void load().catch(() => {});
  });

  // A new note: the cursor is in the text box at once.
  $effect(() => {
    if (id === null) void tick().then(() => box?.focus({ preventScroll: true }));
  });

  const title = $derived(editing && !m ? 'New note' : m ? noteTitle(m.text) || 'Note' : '');
  /** A long note from another device whose text hasn't arrived: only its title and tags are here. */
  const waiting = $derived(m?.note);
  /** In the trash: it is only read here, taken back or deleted for good. */
  const trashed = $derived(!!m?.trash);
  const canEdit = $derived(!!m && chats.canEdit(m) && !waiting && !trashed);
  /** The pencil and the double tap: not while a kept draft waits for its answer. */
  const mayEdit = $derived(canEdit && !draftAsk);
  const isPinned = $derived(!!m && pinned === m.id);
  const when = (ts: number) => new Date(ts).toLocaleString([], { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

  function startEdit() {
    if (!m || !mayEdit || editing) return;
    error = '';
    base = m.text;
    text = m.text;
    editing = true;
    void tick().then(() => box?.focus({ preventScroll: true }));
  }

  /** Has the text box something that isn't saved? */
  const dirty = () => editing && text.trim() !== (m?.text ?? '').trim();

  /** Saves what is in the text box: a new note is sent, a changed one is an edit. False: it could not be saved (the page says why). */
  async function save(): Promise<boolean> {
    if (!dirty()) {
      forgetDraft();
      return true;
    }
    const t = text.trim();
    const key = noteDraftKey(noteId);
    busy = true;
    error = '';
    if (draftTimer) clearTimeout(draftTimer);
    draftTimer = null;
    try {
      // The draft is on the disk until the note is: a save that is cut off loses nothing.
      kept = true;
      await kvSet(key, { text, base, at: Date.now() } satisfies NoteDraft).catch(() => {});
      if (!m) {
        const row = await chats.addNote(t);
        m = row;
        noteId = row.id;
      } else {
        if (!t && !m.media) throw new Error("A note can't be empty. Delete it instead.");
        await chats.edit(m, t);
        m = (await getMessage(peer, m.id)) ?? m;
      }
      forgetDraft(key);
      return true;
    } catch (err) {
      error = err instanceof Error ? err.message : 'Could not save the note.';
      return false;
    } finally {
      busy = false;
    }
  }

  async function done() {
    if (busy) return;
    if (!(await save())) return;
    // An empty new note: nothing was written, nothing is kept.
    if (!m) return close();
    editing = false;
  }

  async function close() {
    if (busy) return;
    if (editing && !(await save())) return;
    closed = true;
    onClose();
  }
  /** For the chat view (Esc with the focus elsewhere): close like the back button does. */
  export function requestClose() {
    void close();
  }

  // Leaving another way (the chat is closed, another chat opens): what was typed is saved all the same.
  onDestroy(() => {
    if (draftTimer) clearTimeout(draftTimer);
    if (closed) return;
    closed = true;
    // A save is on its way (Done, or the back button): it goes on by itself. Saving again here would store a new note twice.
    if (busy || !dirty()) return;
    const t = text.trim();
    const row = m;
    const key = noteDraftKey(noteId);
    // The draft stays until the note is saved: if this fails, it is there when the note is opened again.
    void kvSet(key, { text, base, at: Date.now() } satisfies NoteDraft)
      .catch(() => {})
      .then(async () => {
        if (!row) await chats.addNote(t);
        else if (t || row.media) await chats.edit(row, t);
        await kvDel(key);
      })
      .catch(() => {});
  });

  async function tick1(n: number) {
    if (!m || !canEdit) return;
    const next = toggleTask(m.text, n, MAX_FORMAT_NOTE);
    if (next === null) return;
    try {
      await chats.edit(m, next);
    } catch (err) {
      error = err instanceof Error ? err.message : 'Could not change the list.';
    }
  }

  async function act(fn: () => Promise<unknown>, fallback: string) {
    error = '';
    try {
      await fn();
    } catch (err) {
      error = err instanceof Error ? err.message : fallback;
    }
  }
  const togglePin = () => m && act(() => (isPinned ? chats.unpinMessage(peer) : chats.pinMessage(m!)), 'Could not pin it.');
  /** An album is archived as one: every photo of it. */
  const noteIds = () => (media.length > 1 ? media.map((x) => x.id) : m ? [m.id] : []);
  const toggleArchive = () => m && act(() => chats.setNoteArchived(noteIds(), !m!.arch), 'Could not archive it.');
  async function copy() {
    if (!m?.text) return;
    try {
      await navigator.clipboard.writeText(m.text);
    } catch {
      error = 'Copy failed.';
    }
  }
  /** Delete: to the trash at once (it can come back from there). In the trash: for good, asked first. */
  function remove() {
    if (!m) return;
    const rows = media.length > 1 ? media : [m];
    forgetDraft();
    closed = true;
    if (m.trash) onPurge(rows);
    else onDelete(rows);
  }
  const restore = () => m && act(() => chats.setNoteTrashed(noteIds(), false), 'Could not restore it.');

  // ---------- The formatting bar (edit mode) ----------
  // Each button types the Markdown marks: around the selected words, or at
  // the start of the selected lines. A second tap takes them away again.

  function setText(next: string, from: number, to: number) {
    text = next;
    void tick().then(() => {
      box?.focus({ preventScroll: true });
      box?.setSelectionRange(from, to);
    });
  }
  /** `**bold**`, `_italic_`, `~~strike~~`: around the selection (or the cursor). */
  function wrap(mark: string) {
    if (!box) return;
    const s = box.selectionStart;
    const e = box.selectionEnd;
    const n = mark.length;
    if (text.slice(s - n, s) === mark && text.slice(e, e + n) === mark) return setText(text.slice(0, s - n) + text.slice(s, e) + text.slice(e + n), s - n, e - n);
    setText(text.slice(0, s) + mark + text.slice(s, e) + mark + text.slice(e), s + n, e + n);
  }
  /** `# `, `- `, `- [ ] `: in front of every selected line. */
  function lead(mark: string) {
    if (!box) return;
    const s = text.lastIndexOf('\n', box.selectionStart - 1) + 1;
    const e = box.selectionEnd;
    const lines = text.slice(s, e).split('\n');
    const all = lines.every((l) => l.startsWith(mark) || !l.trim());
    const out = lines.map((l) => (all ? (l.startsWith(mark) ? l.slice(mark.length) : l) : l.trim() || lines.length === 1 ? mark + l : l)).join('\n');
    setText(text.slice(0, s) + out + text.slice(e), s + out.length, s + out.length);
  }
  /** `#` where the cursor is (a space before it if it would touch a word): a tag is typed next. */
  function hash() {
    if (!box) return;
    const s = box.selectionStart;
    const pre = s > 0 && !/\s/.test(text[s - 1]) ? ' #' : '#';
    setText(text.slice(0, s) + pre + text.slice(box.selectionEnd), s + pre.length, s + pre.length);
  }

  /** Text copied from a web page or a document keeps its formatting, as Markdown (like the message box). */
  function onPaste(e: ClipboardEvent) {
    const html = e.clipboardData?.getData('text/html');
    const md = html ? htmlToMarkdown(html) : '';
    if (!md || !box) return;
    e.preventDefault();
    const s = box.selectionStart;
    setText(text.slice(0, s) + md + text.slice(box.selectionEnd), s + md.length, s + md.length);
  }

  function onKey(e: KeyboardEvent) {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    if (confirmDelete) confirmDelete = false;
    else void close();
  }
</script>

<div class="page" role="dialog" aria-modal="true" aria-label={title || 'Note'} tabindex="-1" use:trapFocus onkeydown={onKey}>
  <header>
    <button type="button" class="icon-btn" aria-label="Back to notes" disabled={busy} onclick={close}><Icon name="back" /></button>
    <span class="pagetitle">{title}</span>
    {#if editing}
      <button type="button" class="donebtn" disabled={busy} onclick={done}><Icon name="check" /> {busy ? 'Saving…' : 'Done'}</button>
    {:else if m}
      {#if mayEdit}
        <button type="button" class="icon-btn" aria-label={m.media ? 'Edit caption' : 'Edit'} title={m.media ? 'Edit caption' : 'Edit'} onclick={startEdit}><Icon name="edit" /></button>
      {/if}
      {#if m.text}<button type="button" class="icon-btn" aria-label="Copy" title="Copy" onclick={copy}><Icon name="copy" /></button>{/if}
      {#if trashed}
      <button type="button" class="icon-btn" aria-label="Restore" title="Restore" onclick={restore}><Icon name="undo" /></button>
      <button type="button" class="icon-btn danger" aria-label="Delete for ever" title="Delete for ever" aria-expanded={confirmDelete} onclick={() => (confirmDelete = !confirmDelete)}><Icon name="trash" /></button>
      {:else}
      {#if onRemind && chats.canRemind(m)}
        {@const rm = chats.reminderOf(peer, m.id)}
        <button type="button" class="icon-btn" aria-label={rm ? 'Reminder is set' : 'Remind me'} title={rm ? 'Reminder is set: change or remove it' : 'Remind me'} aria-pressed={!!rm} onclick={() => m && onRemind(m)}><Icon name="bell" /></button>
      {/if}
      <button type="button" class="icon-btn" aria-label={isPinned ? 'Unpin' : 'Pin'} title={isPinned ? 'Unpin' : 'Pin'} aria-pressed={isPinned} onclick={togglePin}><Icon name="pin" /></button>
      <button type="button" class="icon-btn" aria-label={m.arch ? 'Unarchive' : 'Archive'} title={m.arch ? 'Unarchive' : 'Archive'} aria-pressed={!!m.arch} onclick={toggleArchive}><Icon name="archive" /></button>
      <button type="button" class="icon-btn danger" aria-label="Move to Trash" title="Move to Trash" onclick={remove}><Icon name="trash" /></button>
      {/if}
    {/if}
  </header>

  {#if trashed && !confirmDelete}
    <p class="note" role="status">In the trash. It is deleted for good after 30 days there.</p>
  {/if}
  {#if confirmDelete && m}
    <div class="note two" role="alertdialog" aria-label="Delete this note for ever?">
      <span>Delete this note for ever? It goes from all your devices and can't come back.</span>
      <button type="button" class="danger" onclick={remove}>Delete for ever</button>
      <button type="button" class="ghost" onclick={() => (confirmDelete = false)}>Keep</button>
    </div>
  {/if}
  {#if draftAsk && !editing}
    <div class="note two" role="alertdialog" aria-label="Text you typed here was not saved">
      <span>Text you typed here was not saved, and the note was changed since, on another device. Below is the note as it is now.</span>
      <button type="button" onclick={useDraft}>Edit my text</button>
      <button type="button" class="ghost" onclick={dropDraft}>Discard it</button>
    </div>
  {/if}
  {#if error}<p class="error" role="alert">{error}</p>{/if}

  {#if editing}
    <div class="fmt" role="toolbar" aria-label="Formatting">
      <button type="button" class="icon-btn" aria-label="Bold" title="Bold" onmousedown={(e) => e.preventDefault()} onclick={() => wrap('**')}><Icon name="bold" /></button>
      <button type="button" class="icon-btn" aria-label="Italic" title="Italic" onmousedown={(e) => e.preventDefault()} onclick={() => wrap('_')}><Icon name="italic" /></button>
      <button type="button" class="icon-btn" aria-label="Strike through" title="Strike through" onmousedown={(e) => e.preventDefault()} onclick={() => wrap('~~')}><Icon name="strike" /></button>
      <button type="button" class="icon-btn" aria-label="Heading" title="Heading" onmousedown={(e) => e.preventDefault()} onclick={() => lead('# ')}><Icon name="heading" /></button>
      <button type="button" class="icon-btn" aria-label="List" title="List" onmousedown={(e) => e.preventDefault()} onclick={() => lead('- ')}><Icon name="bullets" /></button>
      <button type="button" class="icon-btn" aria-label="Checklist" title="Checklist" onmousedown={(e) => e.preventDefault()} onclick={() => lead('- [ ] ')}><Icon name="tasks" /></button>
      <button type="button" class="icon-btn" aria-label="Code" title="Code" onmousedown={(e) => e.preventDefault()} onclick={() => wrap('`')}><Icon name="code" /></button>
      <button type="button" class="icon-btn" aria-label="Tag" title="Tag" onmousedown={(e) => e.preventDefault()} onclick={hash}><Icon name="tag" /></button>
    </div>
    <textarea
      bind:this={box}
      bind:value={text}
      class="edit"
      placeholder={m?.media ? 'Caption' : 'Title on the first line, then the note. #tags anywhere.'}
      aria-label="Note"
      disabled={busy}
      onpaste={onPaste}></textarea>
  {:else if m}
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div class="body" ondblclick={(e) => !(e.target as Element).closest('a, button, audio, video') && startEdit()}>
      {#if waiting}
        <div class="note" role="status">
          <span>{waiting.error ? `The text of this long note isn't here yet. ${waiting.error}` : 'The text of this long note is on its way from your other device.'}</span>
          <button type="button" onclick={() => m && void chats.fetchNote(peer, m.id)}>Try again</button>
        </div>
      {/if}
      {#if media.length > 1}
        <div class="album">
          {#each media as it (it.id)}
            <div class="tile"><MediaView {chats} m={it} tile onOpenImage={(url, mime) => onOpenImage(url, mime, it)} /></div>
          {/each}
        </div>
      {:else if media.length}
        <div class="one"><MediaView {chats} m={media[0]} onOpenImage={(url, mime) => onOpenImage(url, mime, media[0])} /></div>
      {/if}
      {#if m.card}<p class="muted">Contact: {m.card.name || 'no name'}</p>{/if}
      {#if m.loc}<p class="muted">Location: {m.loc.lat}, {m.loc.lon}</p>{/if}
      {#if m.text}
        <div class="text"><FormattedText text={m.text} max={MAX_FORMAT_NOTE} onTask={canEdit ? tick1 : undefined} {onTag} /></div>
      {/if}
      <p class="stamp muted small">
        {when(m.ts)}{#if m.edited} · edited {when(m.edited)}{/if}{#if m.arch} · archived{/if}
      </p>
    </div>
  {:else}
    <p class="muted loading">Loading…</p>
  {/if}
</div>

<style>
  /* A full page over the chat, like the chat info. */
  .page {
    position: absolute;
    inset: 0;
    z-index: 6;
    display: flex;
    flex-direction: column;
    gap: 10px;
    background: var(--bg);
  }
  header {
    display: flex;
    align-items: center;
    gap: 2px;
  }
  .pagetitle {
    flex: 1;
    min-width: 0;
    margin: 0 6px;
    font-weight: 700;
    font-size: 1.05rem;
    letter-spacing: -0.01em;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .icon-btn.danger {
    color: var(--danger);
  }
  .donebtn {
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }
  .note button.danger {
    background: var(--btn-danger, var(--danger));
    color: var(--btn-danger-ink, var(--accent-ink));
  }
  .body {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    overscroll-behavior: contain;
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 0 4px 16px 2px;
  }
  .body p {
    margin: 0;
  }
  /* The note itself: as in a bubble (line breaks as typed), without the bubble. */
  .text {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    line-height: 1.5;
    user-select: text;
    -webkit-user-select: text;
  }
  .one {
    align-self: flex-start;
    max-width: 100%;
  }
  .album {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(120px, 1fr));
    gap: 4px;
    max-width: 560px;
  }
  .tile {
    position: relative;
    aspect-ratio: 1;
    overflow: hidden;
    border-radius: 6px;
    background: var(--panel-2);
  }
  .stamp {
    margin-top: 6px;
  }
  .loading {
    text-align: center;
    padding: 24px 0;
  }
  /* The formatting bar: one row of round buttons; it scrolls sideways on a narrow phone. */
  .fmt {
    display: flex;
    gap: 2px;
    overflow-x: auto;
    flex-shrink: 0;
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: var(--radius-ctl);
    padding: 2px 4px;
  }
  .fmt .icon-btn {
    width: 40px;
    height: 40px;
    font-size: 0.95rem;
  }
  .edit {
    flex: 1;
    min-height: 0;
    width: 100%;
    resize: none;
    line-height: 1.5;
    padding: 12px;
  }
</style>
