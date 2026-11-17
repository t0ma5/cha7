<script lang="ts">
  // Shows a photo or audio from a message. Photos show their tiny preview
  // until the full file is here; tap opens the full view.
  import type { Chats } from '../lib/chats.svelte.ts';
  import type { Message } from '../lib/db.ts';
  import { fmtDur, thumbUrl } from '../lib/media.ts';
  import Icon from './Icon.svelte';

  let { chats, m, onOpenImage }: { chats: Chats; m: Message; onOpenImage: (url: string, mime: string) => void } = $props();

  const media = $derived(m.media!);
  let url = $state<string | null>(null);

  $effect(() => {
    if (media.have) chats.mediaUrl(media.id).then((u) => (url = u));
    else url = null;
  });

  // Set through the CSSOM (allowed by the strict CSP), not a style attribute.
  function aspect(node: HTMLElement, r: string) {
    node.style.aspectRatio = r;
    return { update: (v: string) => (node.style.aspectRatio = v) };
  }

  const ratio = $derived(media.w && media.h ? `${media.w} / ${media.h}` : '4 / 3');
  const sizeLabel = $derived(media.size > 1024 * 1024 ? `${(media.size / 1024 / 1024).toFixed(1)} MB` : `${Math.ceil(media.size / 1024)} KB`);
</script>

{#if media.kind === 'image'}
  <button
    type="button"
    class="img"
    use:aspect={ratio}
    onclick={() => url && onOpenImage(url, media.mime)}
    aria-label="Open photo"
    disabled={!url}
  >
    {#if url}
      <img src={url} alt="" />
    {:else}
      {#if media.thumb}<img src={thumbUrl(media.thumb)} alt="" class="blur" />{/if}
      <span class="state">
        {#if media.error}
          <Icon name="warn" /> {media.error}
        {:else if m.out}
          …
        {:else}
          Loading…
        {/if}
      </span>
    {/if}
  </button>
{:else}
  <div class="audio">
    {#if url}
      <audio controls preload="metadata" src={url}></audio>
    {:else}
      <span class="muted small">
        {#if media.error}<Icon name="warn" /> {media.error}{:else}Loading {media.fname ? 'audio' : 'voice message'}…{/if}
      </span>
    {/if}
    <span class="meta">
      {#if media.fname}<Icon name="music" /> {media.fname}{:else}<Icon name="mic" /> Voice{/if}{media.dur ? ` · ${fmtDur(media.dur)}` : ''} · {sizeLabel}
    </span>
  </div>
{/if}

{#if !m.out && !media.have && (media.error || chats.activeContact?.status !== 'accepted')}
  <button type="button" class="link small" onclick={() => chats.fetchMedia({ ...m, media: { ...media, error: undefined } })}>
    {media.error ? 'Try again' : `Load ${media.kind === 'image' ? 'photo' : 'audio'} (${sizeLabel})`}
  </button>
{/if}

<style>
  .img {
    display: block;
    position: relative;
    width: min(260px, 60vw);
    max-height: 360px;
    padding: 0;
    border-radius: 8px;
    overflow: hidden;
    background: var(--panel-2);
    cursor: zoom-in;
  }
  .img:disabled {
    cursor: default;
    opacity: 1;
  }
  .img img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }
  .blur {
    filter: blur(8px);
    transform: scale(1.1);
  }
  .state {
    position: absolute;
    inset: auto 0 6px 0;
    text-align: center;
    font-size: 0.75rem;
    color: var(--text);
    text-shadow: 0 1px 2px #000;
  }
  .audio {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  audio {
    width: min(260px, 60vw);
    height: 36px;
  }
  .meta {
    font-size: 0.75rem;
    color: var(--muted);
    overflow-wrap: anywhere;
  }
</style>
