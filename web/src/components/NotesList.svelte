<script lang="ts">
  // Notes as a list (the notes chat's other view): one card per note with its
  // title (the first line), two lines of preview, its tags, the date of the
  // last edit, a photo's small preview and a checklist's progress. Sorted by
  // the last edit, the pinned note first. The tag row above and the search
  // in the header filter it. A tap opens the note's page; "New note" opens
  // an empty one. Photos sent together (an album) are one card.
  //
  // Under "Trash" the cards are the notes in the trash, each with the days it
  // has left, Restore and "Delete for ever"; "Empty trash" stands where "New
  // note" is.
  //
  // The cards come from lib/notes.ts, kept by Chats (`noteCards`); only the
  // cards near the visible part are drawn (more are added on scrolling).
  import type { Chats } from '../lib/chats.svelte.ts';
  import { searchMessages } from '../lib/db.ts';
  import { BOX_DONE } from '../lib/markdown.ts';
  import { thumbUrl } from '../lib/media.ts';
  import { passesFilter, shelfCards, sortCards, trashDaysLeft, type NoteCard, type NoteFilter, type NotesShelf } from '../lib/notes.ts';
  import { clockNow } from '../lib/clock.ts';
  import { whenText } from '../lib/remind.ts';
  import { tagQuery } from '../lib/tags.ts';
  import Icon from './Icon.svelte';

  let {
    chats,
    peer,
    pinned,
    tag,
    filter,
    shelf,
    query,
    onOpen,
    onNew,
    onRestore,
    onPurge,
    onEmpty,
  }: {
    chats: Chats;
    /** The notes chat (my own key). */
    peer: string;
    /** The pinned note's id, if one is pinned: it stands first. */
    pinned?: string;
    /** The tag picked in the tag row (a key), or null. */
    tag: string | null;
    /** Only notes with a checklist, with a photo or file, or with a link; or null. */
    filter: NoteFilter | null;
    /** The notes, or the archived ones ("Archived"), or the ones in the trash ("Trash"). */
    shelf: NotesShelf;
    /** The search in the header, lower case ('' while it is too short). */
    query: string;
    onOpen: (id: string) => void;
    onNew: () => void;
    /** Trash: take these notes back (a note's message, or every photo of an album). */
    onRestore: (ids: string[]) => void;
    /** Trash: delete these for good (asked first, here). */
    onPurge: (ids: string[]) => void;
    /** Trash: delete all of it for good (asked first, here). */
    onEmpty: () => void;
  } = $props();

  const archived = $derived(shelf === 'arch');
  const trash = $derived(shelf === 'trash');
  const all = $derived(shelfCards(chats.noteCards, shelf));
  /** The messages a card stands for: its own, or every photo of its album on this shelf. */
  const idsOf = (c: NoteCard) => (c.al ? chats.noteCards.filter((x) => x.al === c.al && (x.trash !== undefined) === trash).map((x) => x.id) : [c.id]);
  /** Trash: the card whose "Delete for ever" asks first, or 'all' for "Empty trash". */
  let ask = $state<string | null>(null);
  $effect(() => {
    void shelf;
    ask = null;
  });
  /** Which album each photo belongs to: a hit on any photo of an album shows the album's card. */
  const albumOf = $derived(new Map(chats.noteCards.filter((c) => c.al).map((c) => [c.id, c.al!])));

  // The search: the cards answer at once (title, preview, tags); a walk over
  // the stored notes then finds the words anywhere in a note's text.
  let deep = $state.raw<{ q: string; ids: Set<string>; als: Set<string> } | null>(null);
  let deepTimer: ReturnType<typeof setTimeout> | undefined;
  $effect(() => {
    const q = query;
    const inTrash = trash;
    clearTimeout(deepTimer);
    if (!q) {
      deep = null;
      return;
    }
    deepTimer = setTimeout(() => {
      searchMessages(peer, q, undefined, inTrash)
        .then((ids) => {
          if (query !== q) return;
          const als = new Set<string>();
          for (const id of ids) {
            const al = albumOf.get(id);
            if (al) als.add(al);
          }
          deep = { q, ids: new Set(ids), als };
        })
        .catch(() => {});
    }, 160);
    return () => clearTimeout(deepTimer);
  });

  function matches(c: NoteCard, q: string): boolean {
    const t = tagQuery(q);
    if (t !== null) return c.tags.includes(t);
    return c.title.toLowerCase().includes(q) || c.preview.toLowerCase().includes(q) || c.tags.some((x) => `#${x}`.includes(q));
  }

  const shown = $derived.by(() => {
    const q = query;
    const found = deep && deep.q === q ? deep : null;
    const list = all.filter(
      (c) =>
        (!tag || c.tags.includes(tag)) &&
        passesFilter(c, filter) &&
        (!q || matches(c, q) || !!found?.ids.has(c.id) || (!!c.al && !!found?.als.has(c.al))),
    );
    // The trash: what went there last stands first.
    return trash ? list.sort((a, b) => (b.trash ?? 0) - (a.trash ?? 0)) : sortCards(list, pinned);
  });

  // Only a first screenful is drawn; a marker under the last card adds more when it comes near.
  const PAGE = 60;
  let limit = $state(PAGE);
  $effect(() => {
    // Another filter: from the top again.
    void tag;
    void filter;
    void shelf;
    void query;
    limit = PAGE;
  });
  function more(node: HTMLElement) {
    if (typeof IntersectionObserver === 'undefined') {
      limit = Infinity;
      return {};
    }
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) limit += PAGE;
      },
      { rootMargin: '600px 0px' },
    );
    io.observe(node);
    return { destroy: () => io.disconnect() };
  }

  const when = (ts: number) => {
    const d = new Date(ts);
    const now = new Date();
    if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    return d.toLocaleDateString([], { day: 'numeric', month: 'short', year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric' });
  };
  const kindIcon = (c: NoteCard) => (c.kind === 'audio' ? 'music' : c.kind === 'video' ? 'video' : c.kind === 'file' ? 'file' : c.kind === 'image' ? 'image' : null);
  const left = (c: NoteCard) => {
    const d = trashDaysLeft(c.trash ?? 0, clockNow());
    return d > 1 ? `${d} days left` : d === 1 ? '1 day left' : 'goes today';
  };
  const FILTER_NAME = { tasks: 'a checklist', media: 'a photo or file', links: 'a link' } as const;
  /** At most this many tags on a card; the rest as "+2". */
  const TAGS_SHOWN = 4;
</script>

<div class="notes">
  <ul class="cards" aria-label="Notes">
    {#each shown.slice(0, limit) as c (c.id)}
      {@const icon = kindIcon(c)}
      <li>
        <button type="button" class="card" onclick={() => onOpen(c.id)}>
          {#if thumbUrl(c.thumb)}
            <img class="thumb" src={thumbUrl(c.thumb)} alt="" />
          {:else if icon}
            <span class="thumb kind" aria-hidden="true"><Icon name={icon} /></span>
          {/if}
          <span class="main">
            <span class="title">{#if c.id === pinned}<span class="pinned"><Icon name="pin" label="Pinned" /></span>{/if}<span class="tt">{c.title}</span></span>
            {#if c.preview}<span class="prev">{c.preview}</span>{/if}
            <span class="foot">
              {#if c.tasks}<span class="tasks" class:alldone={c.tasks.done === c.tasks.total}>{BOX_DONE} {c.tasks.done}/{c.tasks.total}</span>{/if}
              {#if c.n && c.n > 1}<span class="count">{c.n} photos</span>{/if}
              {#if c.wait}<span class="count">text on its way</span>{/if}
              {#if chats.reminderOf(peer, c.id)}<span class="count"><Icon name="bell" label="Reminder" /> {whenText(chats.reminderOf(peer, c.id)?.at ?? 0, clockNow())}</span>{/if}
              {#each c.tags.slice(0, TAGS_SHOWN) as t (t)}<span class="chip">#{t}</span>{/each}
              {#if c.tags.length > TAGS_SHOWN}<span class="count">+{c.tags.length - TAGS_SHOWN}</span>{/if}
              <span class="date">{trash ? left(c) : when(c.at)}</span>
            </span>
          </span>
        </button>
        {#if trash}
          <div class="acts">
            {#if ask === c.id}
              <span class="sure">Delete for ever?</span>
              <button type="button" class="danger small" onclick={() => ((ask = null), onPurge(idsOf(c)))}>Delete</button>
              <button type="button" class="ghost small" onclick={() => (ask = null)}>Keep</button>
            {:else}
              <button type="button" class="ghost small" onclick={() => onRestore(idsOf(c))}><Icon name="undo" /> Restore</button>
              <button type="button" class="ghost small" onclick={() => (ask = c.id)}><Icon name="trash" /> Delete for ever</button>
            {/if}
          </div>
        {/if}
      </li>
    {:else}
      <li class="none">
        {#if !chats.notesReady}
          Loading notes…
        {:else if query}
          No notes match.
        {:else if filter}
          No {archived ? 'archived ' : ''}notes{trash ? ' in the trash' : ''} with {FILTER_NAME[filter]}{tag ? ` and #${tag}` : ''}.
        {:else if tag}
          No {archived ? 'archived ' : ''}notes{trash ? ' in the trash' : ''} with #{tag}.
        {:else if trash}
          The trash is empty.
        {:else if archived}
          No archived notes.
        {:else}
          No notes yet. Tap New note, or write one in the chat view.
        {/if}
      </li>
    {/each}
    {#if shown.length > limit}<li class="moremark" use:more aria-hidden="true"></li>{/if}
  </ul>
  <div class="newbar">
    {#if !trash}
      <button type="button" onclick={onNew}><Icon name="plus" /> New note</button>
    {:else if ask === 'all'}
      <span class="sure">Delete every note in the trash for ever?</span>
      <button type="button" class="danger" onclick={() => ((ask = null), onEmpty())}>Empty trash</button>
      <button type="button" class="ghost" onclick={() => (ask = null)}>Keep</button>
    {:else}
      <span class="sure">Notes stay here for 30 days.</span>
      <button type="button" class="danger" onclick={() => (ask = 'all')}><Icon name="trash" /> Empty trash</button>
    {/if}
  </div>
</div>

<style>
  .notes {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .cards {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    overscroll-behavior: contain;
    list-style: none;
    margin: 0;
    padding: 0 2px 2px 0;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .card {
    width: 100%;
    display: flex;
    align-items: flex-start;
    gap: 12px;
    padding: 10px 12px;
    text-align: left;
    font-weight: 400;
    background: var(--panel);
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: var(--radius-card);
  }
  .card:hover {
    background: var(--panel-2);
  }
  /* "Empty trash": red, as in the chat view and on a note's page. */
  .newbar button.danger {
    background: var(--btn-danger, var(--danger));
    color: var(--btn-danger-ink, var(--accent-ink));
  }
  .card:focus-visible {
    outline-offset: -2px;
  }
  .thumb {
    width: 52px;
    height: 52px;
    flex-shrink: 0;
    border-radius: 6px;
    object-fit: cover;
    background: var(--panel-2);
  }
  .thumb.kind {
    display: grid;
    place-items: center;
    color: var(--muted);
    font-size: 1.1rem;
  }
  .main {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .title {
    display: flex;
    align-items: center;
    gap: 6px;
    font-weight: 600;
    letter-spacing: -0.005em;
    min-width: 0;
  }
  .tt {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .pinned {
    display: inline-flex;
    flex-shrink: 0;
    color: var(--green);
    font-size: 0.8em;
  }
  /* The preview: two lines, then "…". */
  .prev {
    color: var(--muted);
    font-size: 0.9rem;
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    overflow: hidden;
    overflow-wrap: anywhere;
  }
  .foot {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px 6px;
    margin-top: 2px;
    font-size: 0.75rem;
    color: var(--muted);
  }
  .chip {
    color: var(--green);
    background: color-mix(in srgb, var(--green) 14%, transparent);
    border-radius: 4px;
    padding: 0 4px;
    font-weight: 500;
    max-width: 12em;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .tasks {
    font-weight: 600;
    font-variant-numeric: tabular-nums;
  }
  .tasks.alldone {
    color: var(--green);
  }
  .date {
    margin-left: auto;
    white-space: nowrap;
  }
  /* Trash: Restore and "Delete for ever" under the card. */
  .acts {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: flex-end;
    gap: 6px;
    padding: 4px 2px 2px;
  }
  .acts button {
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }
  .sure {
    color: var(--muted);
    font-size: 0.85rem;
    margin-right: auto;
  }
  .none {
    color: var(--muted);
    text-align: center;
    padding: 24px 12px;
  }
  .moremark {
    height: 1px;
    flex-shrink: 0;
  }
  .newbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: flex-end;
    gap: 8px;
  }
  .newbar button {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 10px 16px;
  }
</style>
