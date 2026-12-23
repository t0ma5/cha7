<script lang="ts">
  // Shows a photo, audio, video or file from a message. Photos show as they are, or blurred
  // until opened if the person chose that (Settings › Privacy › Blur photos);
  // tap opens the full view.
  // Audio gets a speed toggle. No save button: private chat, nothing to export.
  // Any other file is a row with its name and size and, once loaded, a Save
  // link. It is never shown, played or opened here, whatever it really is.
  // A file removed from this device ("Clean up" in the chat's media) shows as
  // "Removed from this device": the message stays, the file is gone here.
  // An animated GIF is a photo like any other: the browser plays it.
  // A video shows its first frame and a play button; the player itself (and
  // the file behind it) is only there after a tap, and goes again when the
  // bubble is scrolled far away while it isn't playing.
  // The file itself is read from the device only while the bubble is near the
  // visible part of the list (lib/near.ts): until then a photo shows its small
  // blurred preview. Far away again, it is let go (chats.holdUrl / releaseUrl).
  import { flushSync, type Snippet } from 'svelte';
  import { cleanFileName } from '@cha7/shared';
  import type { Chats } from '../lib/chats.svelte.ts';
  import type { Message } from '../lib/db.ts';
  import { clockNow } from '../lib/clock.ts';
  import { fmtDur, thumbUrl } from '../lib/media.ts';
  import { HUGE_SHOWN } from '../lib/imagesize.ts';
  import { near } from '../lib/near.ts';
  import AudioPlayer from './AudioPlayer.svelte';
  import Icon from './Icon.svelte';

  let {
    chats,
    m,
    onOpenImage,
    noIcon = false,
    tile = false,
    tail,
  }: {
    /** A file row: shown at the right end of its size line (the chat puts the time and ticks there). */
    tail?: Snippet;
    /** A photo as one square of an album's grid: it fills the square, and a tap also does what the links under a single photo do. */
    tile?: boolean;
    chats: Chats;
    m: Message;
    onOpenImage: (url: string, mime: string) => void;
    /** A file row without its own icon (the gallery card already has one). */
    noIcon?: boolean;
  } = $props();

  const media = $derived(m.media!);
  let url = $state<string | null>(null);
  let playing = $state(false);
  let pos = $state(0);

  /** Within about a screen of the visible part of the list. */
  let isNear = $state(false);
  const nearby = (v: boolean) => (isNear = v);
  // Plain values, so the effect below runs only when one really changes (the
  // message object is replaced on every receipt or reaction).
  const mediaId = $derived(media.id);
  /** A file's URL is always typed application/octet-stream: good for saving only. */
  const plain = $derived(media.kind === 'file');
  const isVideo = $derived(media.kind === 'video');
  /** A video's player is open (tapped). Closed again when it is scrolled far away and not playing. */
  let videoOn = $state(false);
  let videoEl: HTMLVideoElement | undefined = $state();
  $effect(() => {
    if (videoOn && !isNear && !playing) videoOn = false;
  });
  /**
   * Audio that plays, or is paused part-way, keeps its data when scrolled away.
   * A video's data is read only once its player is open.
   */
  const want = $derived(!!media.have && (isVideo ? videoOn : isNear || playing || pos > 0));

  /** Takes the file away from a player that is going: Safari keeps a media element's decoder until its source is gone. */
  function unload(node: HTMLMediaElement) {
    return {
      destroy() {
        node.pause();
        node.removeAttribute('src');
        node.load();
      },
    };
  }
  /** A tap on a video's picture: load it if it isn't here, else open the player. */
  function tapVideo() {
    if (media.have) {
      videoOn = true;
      // Safari only lets a video with sound start from inside a tap, and the
      // file is read a moment after this one. So the player is put on the page
      // now and asked to play right here: it starts by itself once its file is there.
      flushSync();
      void videoEl?.play().catch(() => {});
    } else if (waiting || (!m.out && !!media.error && !expired && !removed)) load();
    else if (canAsk) void chats.askDevices(m);
  }

  $effect(() => {
    if (!want) return;
    const id = mediaId;
    let held: string | null = null;
    let over = false;
    chats
      .holdUrl(id, plain)
      .then((u) => {
        if (!u) return void (tooLarge = !over && chats.tooLargeToShow(id));
        if (over) return chats.releaseUrl(id, u);
        held = u;
        url = u;
      })
      .catch(() => {});
    return () => {
      over = true;
      url = null;
      tooLarge = false;
      if (held) chats.releaseUrl(id, held);
    };
  });
  /** A picture on this device that is over the pixel limit (lib/imagesize.ts): it is not decoded, so not shown. */
  let tooLarge = $state(false);

  /** Cleaned again here: the name is shown and used as the name to save under. */
  const fileName = $derived(cleanFileName(media.fname ?? ''));

  // Set through the CSSOM (allowed by the strict CSP), not a style attribute.
  function aspect(node: HTMLElement, r: string) {
    node.style.aspectRatio = r;
    return { update: (v: string) => (node.style.aspectRatio = v) };
  }

  const ratio = $derived(tile ? '1 / 1' : media.w && media.h ? `${media.w} / ${media.h}` : '4 / 3');
  /** Tapped "load" (the download runs; an error brings the button back). */
  let asked = $state(false);
  /** Not downloaded because of the auto-download setting: waits for a tap. */
  /** Waited longer than the server keeps files: there is nothing left to load. */
  /** Removed from this device with "Clean up": nothing loads by itself, and there is nothing on the server to load. */
  const removed = $derived(!media.have && !!media.removed);
  const expired = $derived(!media.have && !removed && !m.out && clockNow() - m.ts > chats.retention);
  const waiting = $derived(
    !media.have &&
      !removed &&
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
  const missing = $derived(!media.have && !m.deleted && (!!media.error || expired || removed));
  const canAsk = $derived(missing && chats.multi);
  /** Asked my other devices; waiting for one that has it to send it again. */
  const askedDevices = $derived(!media.have && !!media.asked && !media.error);

  const sizeLabel = $derived(media.size > 1024 * 1024 ? `${(media.size / 1024 / 1024).toFixed(1)} MB` : `${Math.ceil(media.size / 1024)} KB`);

  /** In a grid there is no room for links under the photo: the square itself loads, retries or asks my other devices. */
  const tileTap = $derived(tile && !url && !waiting ? (canAsk ? 'ask' : !expired && !removed && !m.out && !media.have && !askedDevices && !!media.error ? 'load' : '') : '');
  function tapImage() {
    if (url) onOpenImage(url, media.mime);
    else if (waiting || tileTap === 'load') load();
    else if (tileTap === 'ask') void chats.askDevices(m);
  }
</script>

{#if media.kind === 'image'}
  <button
    type="button"
    class="img"
    class:tile
    use:aspect={ratio}
    use:near={nearby}
    onclick={tapImage}
    aria-label={waiting ? `Load photo (${sizeLabel})` : tileTap === 'ask' ? 'Get photo from my other devices' : tileTap === 'load' ? 'Try loading the photo again' : 'Open photo'}
    disabled={!url && !waiting && !tileTap}
  >
    {#if url}
      <img src={url} alt="" class:blur={chats.blurPhotos} />
      {#if chats.blurPhotos}<span class="state"><Icon name="image" /> Tap to view</span>{/if}
    {:else}
      {#if thumbUrl(media.thumb)}<img src={thumbUrl(media.thumb)} alt="" class="blur" />{/if}
      {#if tooLarge}<span class="state"><Icon name="warn" /> {HUGE_SHOWN}</span>{/if}
      <!-- On this device but not read yet (far from view): just the preview, no label. -->
      {#if !media.have}
      <span class="state">
        {#if media.error}
          <Icon name="warn" /> {media.error}
        {:else if askedDevices}
          Asked your other devices…
        {:else if removed}
          Removed from this device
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
    {/if}
  </button>
{:else if media.kind === 'video'}
  <div class="video" use:aspect={ratio} use:near={nearby}>
    {#if videoOn}
      <!-- There from the tap on (see tapVideo), its file a moment later: until then it shows the poster. -->
      <!-- svelte-ignore a11y_media_has_caption -->
      <video data-solo
        bind:this={videoEl}
        use:unload
        src={url ?? undefined}
        poster={thumbUrl(media.thumb) || undefined}
        controls
        playsinline
        autoplay
        preload="metadata"
        onplay={() => (playing = true)}
        onpause={() => (playing = false)}
        onended={() => (playing = false)}></video>
    {:else}
      <button
        type="button"
        class="vposter"
        onclick={tapVideo}
        aria-label={media.have ? 'Play video' : waiting ? `Load video (${sizeLabel})` : canAsk ? 'Get video from my other devices' : 'Video'}
        disabled={!media.have && !waiting && !canAsk && !(!m.out && !!media.error && !expired && !removed)}
      >
        {#if thumbUrl(media.thumb)}<img src={thumbUrl(media.thumb)} alt="" class:blur={chats.blurPhotos} />{/if}
        {#if media.have}
          <span class="vplay" aria-hidden="true"><Icon name="play" /></span>
        {/if}
        <span class="state">
          {#if media.have}
            <Icon name="video" /> {fmtDur(media.dur ?? 0)} · {sizeLabel}
          {:else if media.error}
            <Icon name="warn" /> {media.error}
          {:else if askedDevices}
            Asked your other devices…
          {:else if removed}
            Video removed from this device
          {:else if expired}
            No longer on the server
          {:else if waiting}
            <Icon name="video" /> Tap to load · {fmtDur(media.dur ?? 0)} · {sizeLabel}
          {:else if m.out}
            …
          {:else}
            Loading video…
          {/if}
        </span>
      </button>
    {/if}
  </div>
{:else if media.kind === 'file'}
  <div class="file" use:near={nearby}>
    {#if !noIcon}<span class="ficon" aria-hidden="true"><Icon name="file" /></span>{/if}
    <span class="fmain">
      <!-- The name, and Save on its line; saved under its name, never opened in the app. -->
      <span class="frow">
        <span class="fname" title={fileName}>{fileName}</span>
        {#if url}<a class="save" href={url} download={fileName}>Save</a>{/if}
      </span>
      <span class="frow">
        <span class="fstat muted small">
          {#if media.error}<Icon name="warn" /> {media.error}{:else if askedDevices}Asked your other devices…{:else if removed}Removed from this device · {sizeLabel}{:else if expired}No longer on the server{:else if media.have || waiting}{sizeLabel}{:else}Loading… · {sizeLabel}{/if}
        </span>
        {#if tail}{@render tail()}{/if}
      </span>
    </span>
  </div>
{:else}
  <div class="audio" use:near={nearby}>
    {#if media.have}
      <!-- Our own small player (AudioPlayer). The controls are there before
           the sound is read (same height, so nothing shifts when it arrives);
           the sound itself only near the view. -->
      <AudioPlayer {url} dur={media.dur} wave={media.wave} bind:playing bind:pos />
    {:else}
      <span class="muted small">
        {#if media.error}<Icon name="warn" /> {media.error}{:else if askedDevices}Asked your other devices…{:else if removed}{media.fname ? 'Audio' : 'Voice message'} removed from this device{:else if expired}No longer on the server{:else if waiting}{media.fname ? 'Audio' : 'Voice message'} · {sizeLabel}{:else}Loading {media.fname ? 'audio' : 'voice message'}…{/if}
      </span>
    {/if}
  </div>
{/if}

{#if tile}
  <!-- A square of an album: nothing under it (the square takes the tap). -->
{:else if canAsk}
  <button type="button" class="link small" onclick={() => chats.askDevices(m)}>Get it from my other devices</button>
{:else if askedDevices}
  <p class="muted small hint">It loads by itself once one of your devices that has it opens cha7.</p>
{:else if !expired && !removed && ((!m.out && !media.have && (media.error || (chats.activeContact?.status !== 'accepted' && !asked))) || (waiting && media.kind !== 'image' && media.kind !== 'video'))}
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
  /* One square of an album's grid: as wide as its cell. */
  .img.tile {
    width: 100%;
    max-height: none;
    border-radius: 4px;
  }
  .img.tile .state {
    font-size: 0.68rem;
    padding: 0 2px;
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
  /* A video: its first frame with a play button, then the browser's own player in the same box. */
  .video {
    position: relative;
    width: min(260px, 60vw);
    max-height: 360px;
    border-radius: 8px;
    overflow: hidden;
    background: #000;
  }
  .video video {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: contain;
    background: #000;
  }
  .vposter {
    display: block;
    position: relative;
    width: 100%;
    height: 100%;
    padding: 0;
    border-radius: 0;
    background: var(--panel-2);
    overflow: hidden;
  }
  .vposter:disabled {
    opacity: 1;
    cursor: default;
    /* A disabled button swallows touches: let them reach the bubble (swipe, long-press). */
    pointer-events: none;
  }
  .vposter img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }
  .vplay {
    position: absolute;
    inset: 0;
    margin: auto;
    width: 48px;
    height: 48px;
    display: grid;
    place-items: center;
    border-radius: 50%;
    background: rgb(0 0 0 / 0.6);
    color: #fff;
    font-size: 1.1rem;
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
  .frow {
    display: flex;
    align-items: baseline;
    gap: 10px;
    min-width: 0;
  }
  .fname,
  .fstat {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .fname {
    font-weight: 600;
  }
  /* The chat's time and ticks at the end of the size line: never squeezed. */
  .frow > :global(*:last-child:not(.fstat):not(.fname)) {
    flex-shrink: 0;
  }
  .save {
    flex-shrink: 0;
    color: var(--green);
    font-weight: 600;
    text-decoration: none;
  }
</style>
