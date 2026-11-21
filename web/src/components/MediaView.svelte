<script lang="ts">
  // Shows a photo, audio or file from a message. Photos show as they are, or blurred
  // until opened if the person chose that (Settings › Privacy › Blur photos);
  // tap opens the full view.
  // Audio gets a speed toggle. No save button: private chat, nothing to export.
  // Any other file is a row with its name and size and, once loaded, a Save
  // link. It is never shown, played or opened here, whatever it really is.
  import { cleanFileName } from '@cha7/shared';
  import type { Chats } from '../lib/chats.svelte.ts';
  import type { Message } from '../lib/db.ts';
  import { fmtDur, thumbUrl } from '../lib/media.ts';
  import Icon from './Icon.svelte';

  let {
    chats,
    m,
    onOpenImage,
    noIcon = false,
  }: {
    chats: Chats;
    m: Message;
    onOpenImage: (url: string, mime: string) => void;
    /** A file row without its own icon (the gallery card already has one). */
    noIcon?: boolean;
  } = $props();

  const media = $derived(m.media!);
  let url = $state<string | null>(null);
  let audioEl: HTMLAudioElement | undefined = $state();
  let rate = $state(1);
  let playing = $state(false);
  let pos = $state(0);
  let length = $state(0);

  function toggle() {
    const el = audioEl;
    if (!el) return;
    if (!el.paused) {
      el.pause();
      return;
    }
    // Safari can refuse the first play() while the data isn't loaded yet (the
    // second tap then works). Show "playing" at once, and if it's refused,
    // load and try again within the same tap.
    playing = true;
    el.play().catch(() => {
      if (el.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) el.load();
      el.play().catch(() => (playing = false));
    });
  }

  function seek(t: number) {
    if (!audioEl) return;
    audioEl.currentTime = t;
    pos = t;
  }

  $effect(() => {
    // A file's URL is always typed application/octet-stream: good for saving only.
    if (media.have) chats.mediaUrl(media.id, media.kind === 'file').then((u) => (url = u));
    else url = null;
  });

  /** Cleaned again here: the name is shown and used as the name to save under. */
  const fileName = $derived(cleanFileName(media.fname ?? ''));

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
  /** Tapped "load" (the download runs; an error brings the button back). */
  let asked = $state(false);
  /** Not downloaded because of the auto-download setting: waits for a tap. */
  /** Waited longer than the server keeps files: there is nothing left to load. */
  const expired = $derived(!media.have && !m.out && Date.now() - m.ts > chats.retention);
  const waiting = $derived(
    !media.have &&
      !media.error &&
      !asked &&
      !expired &&
      !chats.autoOk(media) &&
      (m.out ? media.uploaded === true : chats.activeContact?.status === 'accepted'),
  );

  function load() {
    asked = true;
    void chats.fetchMedia({ ...m, media: { ...media, error: undefined } });
  }

  /** Not here, and the server no longer has it: my other devices may. */
  const missing = $derived(!media.have && !m.deleted && (!!media.error || expired));
  const canAsk = $derived(missing && chats.multi);
  /** Asked my other devices; waiting for one that has it to send it again. */
  const askedDevices = $derived(!media.have && !!media.asked && !media.error);

  const sizeLabel = $derived(media.size > 1024 * 1024 ? `${(media.size / 1024 / 1024).toFixed(1)} MB` : `${Math.ceil(media.size / 1024)} KB`);
</script>

{#if media.kind === 'image'}
  <button
    type="button"
    class="img"
    use:aspect={ratio}
    onclick={() => (url ? onOpenImage(url, media.mime) : waiting && load())}
    aria-label={waiting ? `Load photo (${sizeLabel})` : 'Open photo'}
    disabled={!url && !waiting}
  >
    {#if url}
      <img src={url} alt="" class:blur={chats.blurPhotos} />
      {#if chats.blurPhotos}<span class="state"><Icon name="image" /> Tap to view</span>{/if}
    {:else}
      {#if media.thumb}<img src={thumbUrl(media.thumb)} alt="" class="blur" />{/if}
      <span class="state">
        {#if media.error}
          <Icon name="warn" /> {media.error}
        {:else if askedDevices}
          Asked your other devices…
        {:else if expired}
          No longer on the server
        {:else if waiting}
          Tap to load · {sizeLabel}
        {:else if m.out}
          …
        {:else}
          Loading…
        {/if}
      </span>
    {/if}
  </button>
{:else if media.kind === 'file'}
  <div class="file">
    {#if !noIcon}<span class="ficon" aria-hidden="true"><Icon name="file" /></span>{/if}
    <span class="fmain">
      <span class="fname" title={fileName}>{fileName}</span>
      <span class="muted small">
        {#if media.error}<Icon name="warn" /> {media.error}{:else if askedDevices}Asked your other devices…{:else if expired}No longer on the server{:else if media.have || waiting}{sizeLabel}{:else}Loading… · {sizeLabel}{/if}
      </span>
    </span>
    <!-- Saved under its name; never opened in the app. -->
    {#if url}<a class="save" href={url} download={fileName}>Save</a>{/if}
  </div>
{:else}
  <div class="audio">
    {#if url}
      <!-- Our own small player: play/pause, seek bar, time, speed. The browser's
           player brought a menu (speed again, download) and a volume button
           that phones ignore. No controls = no download item either. -->
      <audio
        bind:this={audioEl}
        preload="auto"
        src={url}
        onloadedmetadata={() => (length = Number.isFinite(audioEl?.duration) ? audioEl!.duration : (media.dur ?? 0))}
        ontimeupdate={() => (pos = audioEl?.currentTime ?? 0)}
        onplay={() => (playing = true)}
        onpause={() => (playing = false)}
        onended={() => ((playing = false), (pos = 0))}></audio>
      <div class="ctl">
        <button type="button" class="play" aria-label={playing ? 'Pause' : 'Play'} onclick={toggle}>
          <Icon name={playing ? 'pause' : 'play'} />
        </button>
        <input
          class="seek"
          type="range"
          min="0"
          max={length || media.dur || 0}
          step="0.1"
          value={pos}
          aria-label="Position"
          oninput={(e) => seek(Number(e.currentTarget.value))} />
        <span class="t">{fmtDur(Math.round(playing || pos ? pos : length || media.dur || 0))}</span>
        <button
          type="button"
          class="rate"
          aria-label={`Playback speed ${rate}×. Change speed`}
          title="Playback speed"
          onclick={cycleRate}>{rate}×</button>
      </div>
    {:else}
      <span class="muted small">
        {#if media.error}<Icon name="warn" /> {media.error}{:else if askedDevices}Asked your other devices…{:else if expired}No longer on the server{:else if waiting}{media.fname ? 'Audio' : 'Voice message'} · {sizeLabel}{:else}Loading {media.fname ? 'audio' : 'voice message'}…{/if}
      </span>
    {/if}
  </div>
{/if}

{#if canAsk}
  <button type="button" class="link small" onclick={() => chats.askDevices(m)}>Get it from my other devices</button>
{:else if askedDevices}
  <p class="muted small hint">It loads by itself once one of your devices that has it opens cha7.</p>
{:else if !expired && ((!m.out && !media.have && (media.error || (chats.activeContact?.status !== 'accepted' && !asked))) || (waiting && media.kind !== 'image'))}
  <button type="button" class="link small" onclick={load}>
    {media.error ? 'Try again' : `Load ${media.kind === 'image' ? 'photo' : media.kind} (${sizeLabel})`}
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
    /* A disabled button swallows touches: let them reach the bubble (swipe, long-press). */
    pointer-events: none;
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
  .hint {
    margin: 4px 0 0;
    max-width: min(260px, 60vw);
  }
  .audio {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .file {
    display: flex;
    align-items: center;
    gap: 10px;
    width: min(280px, 64vw);
  }
  .ficon {
    width: 34px;
    height: 34px;
    flex-shrink: 0;
    display: grid;
    place-items: center;
    border-radius: 8px;
    background: var(--panel-2);
    color: var(--green);
  }
  .fmain {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .fname {
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .save {
    flex-shrink: 0;
    color: var(--green);
    font-weight: 600;
    text-decoration: none;
  }
  .ctl {
    display: flex;
    align-items: center;
    gap: 8px;
    width: min(280px, 64vw);
  }
  .play {
    width: 34px;
    height: 34px;
    flex-shrink: 0;
    padding: 0;
    display: grid;
    place-items: center;
    border-radius: 50%;
    background: var(--green);
    color: var(--accent-ink);
    font-size: 0.85rem;
  }
  .seek {
    flex: 1;
    min-width: 0;
    padding: 0;
    border: 0;
    background: none;
    /* Grey: the green play button is enough colour. */
    accent-color: var(--muted);
    height: 20px;
  }
  .t {
    font-size: 0.72rem;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
    min-width: 2.6em;
    text-align: right;
  }
  .rate {
    padding: 1px 8px;
    border: 1px solid var(--border);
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
</style>
