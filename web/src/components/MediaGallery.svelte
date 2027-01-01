<script lang="ts">
  // Every photo, video, audio, file and link of one chat, newest first: grids of photos
  // and videos, lists of audio, files (name, size, Save) and links, each with its date. Photos stay
  // shown like in the chat (blurred only if chosen in Settings); tap opens the viewer. "In chat" closes this and
  // scrolls to the message.
  // "Clean up" removes this chat's stored photos, videos, audio or files (or all of
  // them) from this device, after showing how much that frees. The messages
  // stay and say "Removed from this device". Nothing else is touched: not the
  // server, not my other devices, not the other side.
  import type { Chats } from '../lib/chats.svelte.ts';
  import { listMedia, listWithLinks, type CleanKind, type Message } from '../lib/db.ts';
  import { linksOf } from '../lib/markdown.ts';
  import { shortLink, siteLabel } from '../lib/text.ts';
  import MediaView from './MediaView.svelte';
  import Icon from './Icon.svelte';
  import { trapFocus } from '../lib/focus.ts';

  let {
    chats,
    peer,
    onClose,
    onShow,
    onOpenImage,
    cleanFirst = false,
  }: {
    chats: Chats;
    peer: string;
    /** Open with the Clean up panel showing (from Settings > General > Storage). */
    cleanFirst?: boolean;
    onClose: () => void;
    onShow: (id: string) => void;
    /** `m`: the photo's message, so the viewer can delete it. */
    onOpenImage: (url: string, mime: string, m: Message) => void;
  } = $props();

  /** A message deleted from the viewer: its tile goes. */
  export function forget(id: string) {
    if (items) items = items.filter((m) => m.id !== id);
  }

  let tab = $state<'image' | 'video' | 'audio' | 'file' | 'link'>('image');
  let items = $state<Message[] | null>(null);
  let linkMsgs = $state<Message[]>([]);

  $effect(() => {
    void Promise.all([listMedia(peer), listWithLinks(peer)]).then(([media, withLinks]) => {
      linkMsgs = withLinks;
      items = media;
    });
  });

  // ---------- Clean up ----------
  type Stats = Record<CleanKind, { n: number; bytes: number }>;
  type CleanPick = CleanKind | 'all';
  /** The panel: closed (null), or open with what is stored and what was picked. */
  let clean = $state<{ stats: Stats | null; pick: CleanPick | null } | null>(null);
  let cleanBusy = $state(false);
  let cleanNote = $state('');
  let cleanError = $state('');
  const CLEAN_KINDS: { id: CleanPick; label: string; kinds: CleanKind[] }[] = [
    { id: 'image', label: 'Photos', kinds: ['image'] },
    { id: 'video', label: 'Videos', kinds: ['video'] },
    { id: 'audio', label: 'Audio', kinds: ['audio'] },
    { id: 'file', label: 'Files', kinds: ['file'] },
    { id: 'all', label: 'All', kinds: ['image', 'video', 'audio', 'file'] },
  ];
  /** How many files and bytes a choice covers. */
  function sumOf(stats: Stats, kinds: CleanKind[]): { n: number; bytes: number } {
    return kinds.reduce((t, k) => ({ n: t.n + stats[k].n, bytes: t.bytes + stats[k].bytes }), { n: 0, bytes: 0 });
  }
  const picked = $derived.by(() => {
    const choice = CLEAN_KINDS.find((k) => k.id === clean?.pick);
    return clean?.stats && choice ? { ...choice, ...sumOf(clean.stats, choice.kinds) } : null;
  });

  async function openClean() {
    if (clean) {
      clean = null;
      return;
    }
    cleanNote = '';
    cleanError = '';
    clean = { stats: null, pick: null };
    try {
      const stats = await chats.mediaStats(peer);
      if (clean) clean = { stats, pick: null };
    } catch {
      clean = null;
      cleanError = 'Could not read what is stored.';
    }
  }

  // svelte-ignore state_referenced_locally
  if (cleanFirst) void openClean();

  async function runClean() {
    const p = picked;
    if (!p || !p.n || cleanBusy) return;
    cleanBusy = true;
    cleanError = '';
    try {
      const n = await chats.cleanMedia(peer, p.kinds);
      clean = null;
      cleanNote = `Removed ${n === 1 ? '1 file' : `${n} files`} (${size(p.bytes)}) from this device.`;
      // The rows changed: read the list again, so every tile shows what is left.
      items = await listMedia(peer);
    } catch {
      cleanError = 'Could not clean up. Try again.';
    } finally {
      cleanBusy = false;
    }
  }

  /** One row per link (a message can hold several). */
  const links = $derived(
    linkMsgs.flatMap((m) =>
      // (Not a link inside code or a spoiler: the chat doesn't show those as links either.)
      linksOf(m.text).map((href, k) => ({ key: `${m.id}:${k}`, id: m.id, href, ts: m.ts, out: m.out, from: m.from })),
    ),
  );

  /** Who sent it: me, the contact, or (in a group chat) the member by name. */
  const sentBy = (m: { out: boolean; from?: string }) => (m.out ? 'You' : m.from ? chats.memberName(m.from, peer) : 'Them');

  // Keep download state fresh: the chat's copy of a message changes when its file arrives.
  const live = (m: Message) => chats.messages.find((x) => x.id === m.id) ?? m;
  /** What Clean up (or the clean-up of old media) removed from this device: counted and shown only when asked for. */
  let showRemoved = $state(false);
  const isRemoved = (m: Message) => !!m.media?.removed && !m.media.have;
  const all = $derived((items ?? []).map(live).filter((m) => m.media));
  const removedN = $derived(all.filter(isRemoved).length);
  const listed = $derived(showRemoved ? all : all.filter((m) => !isRemoved(m)));
  const photos = $derived(listed.filter((m) => m.media?.kind === 'image'));
  const videos = $derived(listed.filter((m) => m.media?.kind === 'video'));
  const audio = $derived(listed.filter((m) => m.media?.kind === 'audio'));
  const files = $derived(listed.filter((m) => m.media?.kind === 'file'));

  const size = (n: number) => (n > 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.ceil(n / 1024)} KB`);
  const when = (ts: number) => new Date(ts).toLocaleDateString([], { day: 'numeric', month: 'short' });
  const monthOf = (ts: number) => new Date(ts).toLocaleDateString([], { month: 'long', year: 'numeric' });
  /** Splits a newest-first list into month sections. */
  function byMonth<T extends { ts: number }>(list: T[]): { month: string; items: T[] }[] {
    const out: { month: string; items: T[] }[] = [];
    for (const x of list) {
      const m = monthOf(x.ts);
      if (out.at(-1)?.month !== m) out.push({ month: m, items: [] });
      out.at(-1)!.items.push(x);
    }
    return out;
  }
  const host = (href: string) => {
    try {
      return new URL(href).hostname.replace(/^www\./, '');
    } catch {
      return href;
    }
  };
  const tabs = $derived([
    { id: 'image' as const, icon: 'image' as const, label: 'Photos', n: photos.length },
    { id: 'video' as const, icon: 'video' as const, label: 'Videos', n: videos.length },
    { id: 'audio' as const, icon: 'music' as const, label: 'Audio', n: audio.length },
    { id: 'file' as const, icon: 'file' as const, label: 'Files', n: files.length },
    { id: 'link' as const, icon: 'link' as const, label: 'Links', n: links.length },
  ]);
</script>

<div class="gallery" role="dialog" aria-modal="true" aria-label="Photos, videos, audio, files and links" use:trapFocus>
  <header>
    <button type="button" class="icon-btn" aria-label="Close" onclick={onClose}><Icon name="back" /></button>
    <div class="title">Shared in this chat</div>
    <button type="button" class="ghost small cleanbtn" aria-expanded={!!clean} onclick={openClean}><Icon name="broom" /> Clean up</button>
  </header>
  {#if clean}
    <div class="clean" role="group" aria-label="Clean up">
      {#if !clean.stats}
        <p class="muted small">Counting…</p>
      {:else}
        {@const stats = clean.stats}
        <p class="small">Remove from this device, to free space:</p>
        <div class="seg">
          {#each CLEAN_KINDS as k (k.id)}
            {@const t = sumOf(stats, k.kinds)}
            <button type="button" aria-pressed={clean.pick === k.id} disabled={!t.n || cleanBusy} onclick={() => clean && (clean.pick = k.id)}>
              <span>{k.label}</span>
              <span class="n">{t.n ? `${t.n} · ${size(t.bytes)}` : 'none'}</span>
            </button>
          {/each}
        </div>
        {#if picked && picked.n}
          <p class="small">
            This removes <strong>{picked.n === 1 ? '1 file' : `${picked.n} files`}</strong> and frees about <strong>{size(picked.bytes)}</strong> on this device.
            The messages stay, marked “Removed from this device”.
          </p>
          <div class="cleanbtns">
            <button type="button" class="ghost danger" disabled={cleanBusy} onclick={runClean}>{cleanBusy ? 'Removing…' : 'Yes, remove'}</button>
            <button type="button" class="ghost" disabled={cleanBusy} onclick={() => (clean = null)}>Keep</button>
          </div>
        {/if}
        <p class="muted small">
          Only this device: nothing is deleted for the other side, on your other devices or on the server.
          It can't be undone here{chats.multi ? '; a removed file can be asked back from another device of yours that still has it' : ''}.
          View once messages and files still being sent are left alone.
        </p>
      {/if}
    </div>
  {/if}
  {#if cleanNote}<p class="note" role="status"><span>{cleanNote}</span></p>{/if}
  {#if cleanError}<p class="error" role="alert">{cleanError}</p>{/if}
  <div class="seg" role="tablist">
    {#each tabs as t (t.id)}
      <button type="button" role="tab" aria-selected={tab === t.id} onclick={() => (tab = t.id)}>
        <Icon name={t.icon} />
        <span>{t.label}</span>
        <span class="n">{t.n}</span>
      </button>
    {/each}
  </div>

  {#if removedN && tab !== 'link'}
    <p class="gone muted small">
      <span>{removedN === 1 ? '1 file was' : `${removedN.toLocaleString()} files were`} removed from this device.</span>
      <button type="button" class="link small" aria-pressed={showRemoved} onclick={() => (showRemoved = !showRemoved)}>{showRemoved ? 'Hide' : 'Show'}</button>
    </p>
  {/if}

  <div class="body">
    {#if items === null}
      <p class="empty"><span class="muted small">Loading…</span></p>
    {:else if tab === 'image'}
      {#each byMonth(photos) as g (g.month)}
        <h3 class="month">{g.month}</h3>
        <ul class="grid">
          {#each g.items as m (m.id)}
            <li class="tile">
              <MediaView {chats} {m} onOpenImage={(url, mime) => onOpenImage(url, mime, m)} />
              <button type="button" class="goto" aria-label="Show in chat" title="Show in chat" onclick={() => onShow(m.id)}><Icon name="chats" /></button>
              <span class="tcap">{when(m.ts)} · {size(m.media!.size)}</span>
            </li>
          {/each}
        </ul>
      {:else}
        <p class="empty"><Icon name="image" /><span>{removedN ? 'No photos on this device.' : 'No photos in this chat yet.'}</span></p>
      {/each}
    {:else if tab === 'video'}
      {#each byMonth(videos) as g (g.month)}
        <h3 class="month">{g.month}</h3>
        <ul class="grid vgrid">
          {#each g.items as m (m.id)}
            <li class="tile">
              <!-- The same picture-and-play as in the chat; it plays right here, full screen from the player's own button. -->
              <MediaView {chats} {m} onOpenImage={(url, mime) => onOpenImage(url, mime, m)} />
              <button type="button" class="goto" aria-label="Show in chat" title="Show in chat" onclick={() => onShow(m.id)}><Icon name="chats" /></button>
              <span class="tcap">{sentBy(m)} · {when(m.ts)} · {size(m.media!.size)}</span>
            </li>
          {/each}
        </ul>
      {:else}
        <p class="empty"><Icon name="video" /><span>{removedN ? 'No videos on this device.' : 'No videos in this chat yet.'}</span></p>
      {/each}
    {:else if tab === 'audio'}
      {#each byMonth(audio) as g (g.month)}
        <h3 class="month">{g.month}</h3>
        <ul class="cards">
          {#each g.items as m (m.id)}
            <li class="card">
              <span class="badge" aria-hidden="true"><Icon name={m.media?.fname ? 'music' : 'mic'} /></span>
              <div class="main">
                <MediaView {chats} {m} onOpenImage={(url, mime) => onOpenImage(url, mime, m)} />
                <span class="sub">{sentBy(m)} · {when(m.ts)}</span>
              </div>
              <button type="button" class="goto flat" aria-label="Show in chat" title="Show in chat" onclick={() => onShow(m.id)}><Icon name="chats" /></button>
            </li>
          {/each}
        </ul>
      {:else}
        <p class="empty"><Icon name="music" /><span>{removedN ? 'No audio on this device.' : 'No audio in this chat yet.'}</span></p>
      {/each}
    {:else if tab === 'file'}
      {#each byMonth(files) as g (g.month)}
        <h3 class="month">{g.month}</h3>
        <ul class="cards">
          {#each g.items as m (m.id)}
            <li class="card">
              <span class="badge" aria-hidden="true"><Icon name="file" /></span>
              <div class="main">
                <!-- Name, size and Save (or the load button), the same row as in the chat. -->
                <MediaView {chats} {m} onOpenImage={(url, mime) => onOpenImage(url, mime, m)} noIcon />
                <span class="sub">{sentBy(m)} · {when(m.ts)}</span>
              </div>
              <button type="button" class="goto flat" aria-label="Show in chat" title="Show in chat" onclick={() => onShow(m.id)}><Icon name="chats" /></button>
            </li>
          {/each}
        </ul>
      {:else}
        <p class="empty"><Icon name="file" /><span>{removedN ? 'No files on this device.' : 'No files in this chat yet.'}</span></p>
      {/each}
    {:else}
      {#each byMonth(links) as g (g.month)}
        <h3 class="month">{g.month}</h3>
        <ul class="cards">
          {#each g.items as l (l.key)}
            <li class="card">
              <span class="badge" aria-hidden="true"><Icon name="link" /></span>
              <!-- First line: the site's label when the site is a known one ("YouTube · dQw4w9WgXcQ"), else the host. The address stays under it. -->
              <a class="main linkmain" href={l.href} title={l.href} target="_blank" rel="noopener noreferrer">
                <span class="host">{siteLabel(l.href) ?? host(l.href)}</span>
                <span class="url">{shortLink(l.href)}</span>
                <span class="sub">{sentBy(l)} · {when(l.ts)}</span>
              </a>
              <button type="button" class="goto flat" aria-label="Show in chat" title="Show in chat" onclick={() => onShow(l.id)}><Icon name="chats" /></button>
            </li>
          {/each}
        </ul>
      {:else}
        <p class="empty"><Icon name="link" /><span>No links in this chat yet.</span></p>
      {/each}
    {/if}
  </div>
</div>

<style>
  .gallery {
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
    gap: 8px;
  }
  .gone {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px 10px;
    margin: 0;
  }
  .title {
    font-weight: 700;
    font-size: 1.05rem;
    letter-spacing: -0.01em;
  }
  .cleanbtn {
    margin-left: auto;
    white-space: nowrap;
  }
  /* Clean up: what to remove, how much it frees, one confirm. */
  .clean {
    display: flex;
    flex-direction: column;
    gap: 8px;
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: var(--radius-card);
    padding: 12px;
  }
  .clean p {
    margin: 0;
  }
  .clean .seg {
    background: var(--bg);
  }
  .clean .seg button {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 2px;
  }
  .clean .n {
    background: none;
    padding: 0;
    font-weight: 500;
  }
  .cleanbtns {
    display: flex;
    gap: 8px;
  }
  .n {
    font-size: 0.72rem;
    font-weight: 700;
    color: var(--muted);
    background: var(--bg);
    border-radius: 999px;
    padding: 0 7px;
    line-height: 1.5;
  }
  .body {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding-bottom: 12px;
  }
  .month {
    margin: 14px 2px 8px;
    font-size: 0.72rem;
    font-weight: 700;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--muted);
  }
  .month:first-child {
    margin-top: 4px;
  }
  /* Photos: square tiles. */
  .grid {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(104px, 1fr));
    gap: 6px;
  }
  .tile {
    position: relative;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .tile :global(.img) {
    width: 100%;
    aspect-ratio: 1 / 1 !important;
    border-radius: var(--radius-ctl);
  }
  /* Videos: wider tiles, each in its own shape (a player needs the room). */
  .vgrid {
    grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
    align-items: start;
  }
  .tile :global(.video) {
    width: 100%;
    border-radius: var(--radius-ctl);
  }
  .tcap {
    font-size: 0.68rem;
    color: var(--muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .goto {
    width: 30px;
    height: 30px;
    padding: 0;
    display: grid;
    place-items: center;
    border-radius: 50%;
    background: color-mix(in srgb, var(--bg) 70%, transparent);
    color: var(--text);
    font-size: 0.8rem;
  }
  .tile .goto {
    position: absolute;
    top: 6px;
    right: 6px;
    z-index: 2;
  }
  .goto.flat {
    background: var(--panel-2);
    flex-shrink: 0;
  }
  .goto:hover {
    color: var(--green);
  }
  /* Audio and links: cards. */
  .cards {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .card {
    display: flex;
    align-items: center;
    gap: 12px;
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: var(--radius-card);
    padding: 10px 12px;
  }
  .badge {
    width: 38px;
    height: 38px;
    flex-shrink: 0;
    display: grid;
    place-items: center;
    border-radius: var(--radius-ctl);
    background: var(--panel-2);
    color: var(--green);
  }
  .main {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .main :global(audio) {
    width: 100%;
  }
  .main :global(.file) {
    width: 100%;
  }
  .sub {
    font-size: 0.72rem;
    color: var(--muted);
  }
  .linkmain {
    text-decoration: none;
    color: var(--text);
  }
  .host {
    font-weight: 600;
    font-size: 0.92rem;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  /* Links: the app green, no underline (same as in the chat). */
  .url {
    color: var(--green);
    font-size: 0.8rem;
    text-decoration: none;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .linkmain:hover .host {
    color: var(--green);
  }
  .empty {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 10px;
    margin: 0;
    padding: 56px 16px;
    color: var(--muted);
    font-size: 0.9rem;
    text-align: center;
  }
  .empty :global(svg) {
    font-size: 2rem;
    opacity: 0.5;
  }
</style>
