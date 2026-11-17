<script lang="ts">
  // Shows a photo or audio from a message. Photos stay blurred in the chat
  // (privacy: nobody reads over your shoulder); tap opens the full view.
  // Audio gets a speed toggle. No save button: private chat, nothing to export.
  import type { Chats } from '../lib/chats.svelte.ts';
  import type { Message } from '../lib/db.ts';
  import { fmtDur, thumbUrl } from '../lib/media.ts';
  import Icon from './Icon.svelte';

  let { chats, m, onOpenImage }: { chats: Chats; m: Message; onOpenImage: (url: string, mime: string) => void } = $props();

  const media = $derived(m.media!);
  let url = $state<string | null>(null);
  let audioEl: HTMLAudioElement | undefined = $state();
  let rate = $state(1);

  $effect(() => {
    if (media.have) chats.mediaUrl(media.id).then((u) => (url = u));
    else url = null;
  });

  // Keep the chosen speed across a URL arriving late (the player may remount).
  $effect(() => {
    if (audioEl) audioEl.playbackRate = rate;
  });

  const RATES = [1, 1.5, 2] as const;

  function cycleRate() {
    rate = RATES[(RATES.indexOf(rate as (typeof RATES)[number]) + 1) % RATES.length];
    if (audioEl) audioEl.playbackRate = rate;
  }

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
      <img src={url} alt="" class="blur" />
      <span class="state"><Icon name="image" /> Tap to view</span>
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
      <div class="ctl">
        <audio bind:this={audioEl} controls controlslist="nodownload" preload="metadata" src={url}></audio>
        <button
          type="button"
          class="rate"
          aria-label={`Playback speed ${rate}×. Change speed`}
          title="Playback speed"
          onclick={cycleRate}>{rate}×</button>
      </div>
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
    filter: blur(18px);
    transform: scale(1.15);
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
    flex: 1;
    min-width: 0;
    width: min(260px, 60vw);
    height: 36px;
  }
  .ctl {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .rate {
    padding: 1px 8px;
    border: 1px solid var(--line);
    border-radius: 999px;
    background: transparent;
    color: var(--text);
    font-size: 0.75rem;
    font-variant-numeric: tabular-nums;
    cursor: pointer;
  }
  .rate:hover,
  .rate:focus-visible {
    border-color: var(--accent-text);
    color: var(--accent-text);
  }
  .meta {
    font-size: 0.75rem;
    color: var(--muted);
    overflow-wrap: anywhere;
  }
</style>
