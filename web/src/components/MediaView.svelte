<script lang="ts">
  // Shows a photo or audio from a message. Photos show their tiny preview
  // until the full file is here; tap opens the full view. Audio gets a speed
  // toggle and a save link, since the native player has neither.
  import type { Chats } from '../lib/chats.svelte.ts';
  import { getMedia, type Message } from '../lib/db.ts';
  import { fmtDur, thumbUrl } from '../lib/media.ts';
  import Icon from './Icon.svelte';

  let { chats, m, onOpenImage }: { chats: Chats; m: Message; onOpenImage: (url: string, mime: string) => void } = $props();

  const media = $derived(m.media!);
  let url = $state<string | null>(null);
  let audioEl: HTMLAudioElement | undefined = $state();
  let rate = $state(1);
  let saving = $state(false);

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

  const AUDIO_EXT: Record<string, string> = {
    'audio/ogg': 'ogg',
    'audio/webm': 'webm',
    'audio/mp4': 'm4a',
    'audio/mpeg': 'mp3',
    'audio/wav': 'wav',
    'audio/x-wav': 'wav',
  };

  /** A safe file name: senders choose `fname`, so strip path characters. */
  function audioName(): string {
    const ext = AUDIO_EXT[media.mime] ?? 'audio';
    const fallback = `cha7-audio-${new Date(m.ts).toISOString().slice(0, 10)}.${ext}`;
    if (!media.fname) return fallback;
    const safe = media.fname
      .replace(/[^\p{L}\p{N}._-]+/gu, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60);
    if (!safe) return fallback;
    return safe.includes('.') ? safe : `${safe}.${ext}`;
  }

  // Read the stored blob directly: no network, so this works offline.
  async function saveAudio() {
    if (saving) return;
    saving = true;
    try {
      const blob = await getMedia(media.id);
      if (!blob) return;
      const href = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = href;
      a.download = audioName();
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(href), 10_000);
    } finally {
      saving = false;
    }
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
      <audio bind:this={audioEl} controls preload="metadata" src={url}></audio>
      <div class="ctl">
        <button
          type="button"
          class="rate"
          aria-label={`Playback speed ${rate}×. Change speed`}
          title="Playback speed"
          onclick={cycleRate}>{rate}×</button>
        <button type="button" class="link small" aria-label="Save audio to this device" onclick={saveAudio} disabled={saving}>
          <Icon name="download" /> {saving ? 'Saving…' : 'Save'}
        </button>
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
  .ctl {
    display: flex;
    align-items: center;
    gap: 10px;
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
