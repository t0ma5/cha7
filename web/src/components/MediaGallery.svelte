<script lang="ts">
  // Every photo, audio and link of one chat, newest first: a grid of photos,
  // a list of audio and a list of links, each with its date. Photos stay
  // blurred like in the chat; tap opens the viewer. "In chat" closes this and
  // scrolls to the message.
  import type { Chats } from '../lib/chats.svelte.ts';
  import { listMedia, listWithLinks, type Message } from '../lib/db.ts';
  import { linkify } from '../lib/text.ts';
  import MediaView from './MediaView.svelte';
  import Icon from './Icon.svelte';

  let {
    chats,
    peer,
    onClose,
    onShow,
    onOpenImage,
  }: {
    chats: Chats;
    peer: string;
    onClose: () => void;
    onShow: (id: string) => void;
    onOpenImage: (url: string, mime: string) => void;
  } = $props();

  let tab = $state<'image' | 'audio' | 'link'>('image');
  let items = $state<Message[] | null>(null);
  let linkMsgs = $state<Message[]>([]);

  $effect(() => {
    void Promise.all([listMedia(peer), listWithLinks(peer)]).then(([media, withLinks]) => {
      linkMsgs = withLinks;
      items = media;
    });
  });

  /** One row per link (a message can hold several). */
  const links = $derived(
    linkMsgs.flatMap((m) =>
      linkify(m.text)
        .filter((p) => p.kind === 'link')
        .map((p, k) => ({ key: `${m.id}:${k}`, id: m.id, href: p.href ?? p.text, ts: m.ts, out: m.out })),
    ),
  );

  // Keep download state fresh: the chat's copy of a message changes when its file arrives.
  const live = (m: Message) => chats.messages.find((x) => x.id === m.id) ?? m;
  const photos = $derived((items ?? []).filter((m) => m.media?.kind === 'image').map(live));
  const audio = $derived((items ?? []).filter((m) => m.media?.kind === 'audio').map(live));

  const size = (n: number) => (n > 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.ceil(n / 1024)} KB`);
  const when = (ts: number) =>
    new Date(ts).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' });
</script>

<div class="gallery" role="dialog" aria-label="Photos, audio and links">
  <header>
    <button type="button" class="icon-btn" aria-label="Close" onclick={onClose}><Icon name="back" /></button>
    <div class="title">Photos, audio &amp; links</div>
  </header>
  <div class="seg">
    <button type="button" aria-pressed={tab === 'image'} onclick={() => (tab = 'image')}>Photos ({photos.length})</button>
    <button type="button" aria-pressed={tab === 'audio'} onclick={() => (tab = 'audio')}>Audio ({audio.length})</button>
    <button type="button" aria-pressed={tab === 'link'} onclick={() => (tab = 'link')}>Links ({links.length})</button>
  </div>

  <div class="body">
    {#if items === null}
      <p class="muted small empty">Loading…</p>
    {:else if tab === 'image'}
      {#if photos.length}
        <ul class="grid">
          {#each photos as m (m.id)}
            <li>
              <MediaView {chats} {m} {onOpenImage} />
              <div class="cap">
                <span>{when(m.ts)} · {size(m.media!.size)}</span>
                <button type="button" class="link" onclick={() => onShow(m.id)}>In chat</button>
              </div>
            </li>
          {/each}
        </ul>
      {:else}
        <p class="muted small empty">No photos in this chat.</p>
      {/if}
    {:else if tab === 'link'}
      {#if links.length}
        <ul class="list links">
          {#each links as l (l.key)}
            <li>
              <a href={l.href} target="_blank" rel="noopener noreferrer">{l.href}</a>
              <div class="cap">
                <span>{l.out ? 'You' : 'Them'} · {when(l.ts)}</span>
                <button type="button" class="link" onclick={() => onShow(l.id)}>In chat</button>
              </div>
            </li>
          {/each}
        </ul>
      {:else}
        <p class="muted small empty">No links in this chat.</p>
      {/if}
    {:else if audio.length}
      <ul class="list">
        {#each audio as m (m.id)}
          <li>
            <MediaView {chats} {m} {onOpenImage} />
            <div class="cap">
              <span>{m.out ? 'You' : 'Them'} · {when(m.ts)}</span>
              <button type="button" class="link" onclick={() => onShow(m.id)}>In chat</button>
            </div>
          </li>
        {/each}
      </ul>
    {:else}
      <p class="muted small empty">No audio in this chat.</p>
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
    gap: 8px;
    background: var(--bg);
  }
  header {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .title {
    font-weight: 700;
  }
  .body {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding-bottom: 8px;
  }
  .grid {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(140px, 1fr));
    gap: 10px;
  }
  .grid :global(.img) {
    width: 100%;
    aspect-ratio: 1 / 1 !important;
  }
  .list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .list li {
    background: var(--in);
    border-radius: var(--radius);
    padding: 8px 10px;
  }
  .links a {
    color: var(--text);
    text-decoration: underline;
    overflow-wrap: anywhere;
    font-size: 0.9rem;
  }
  .cap {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    margin-top: 4px;
    font-size: 0.72rem;
    color: var(--muted);
  }
  .cap .link {
    font-size: 0.72rem;
    padding: 0;
  }
  .empty {
    text-align: center;
    padding: 32px 0;
    margin: 0;
  }
</style>
