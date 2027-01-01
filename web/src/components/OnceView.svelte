<script lang="ts">
  // The one showing of a view-once message. By the time this opens, the
  // content is already gone from the device's storage (chats.openOnce): it
  // lives only here, in memory, and is let go when the overlay closes.
  // A text is shown; a photo is shown without a save button; audio plays in
  // a small player and closes when it ends; a video plays once the same way
  // (no browser controls, so nothing to save it with or wind it back); a file
  // can be saved one time.
  // None of this stops a screenshot or another camera, and the overlay says so.
  // At the bottom, a box to answer it: the reply is sent as view once too and
  // quotes this message without any of its content; sending closes the overlay.
  import { onDestroy, onMount } from 'svelte';
  import { FILE_MIME, cleanFileName } from '@cha7/shared';
  import type { OnceContent } from '../lib/chats.svelte.ts';
  import FormattedText from './FormattedText.svelte';
  import { fmtDur } from '../lib/media.ts';
  import { onceName } from '../lib/once.ts';
  import { bigEmoji } from '../lib/text.ts';
  import { trapFocus } from '../lib/focus.ts';
  import Icon from './Icon.svelte';

  let {
    content,
    from,
    onClose,
    onReply,
    enterSends = true,
  }: {
    content: OnceContent;
    from: string;
    onClose: () => void;
    /** Sends a reply (as view once) and closes the overlay; throws if it can't be sent. Not given: no reply box. */
    onReply?: (text: string) => Promise<void>;
    /** Enter sends (desktop). Off on phones and tablets: Enter makes a new line, the button sends. */
    enterSends?: boolean;
  } = $props();

  const isImage = $derived(content.k === 'image' && !!content.data);
  const isAudio = $derived((content.k === 'voice' || content.k === 'audio') && !!content.data);
  const isVideo = $derived(content.k === 'video' && !!content.data);
  const isFile = $derived(content.k === 'file' && !!content.data);
  /** Made once, revoked when the overlay goes: nothing else holds the bytes. */
  let url = $state('');
  let closeBtn: HTMLButtonElement | undefined = $state();

  onMount(() => {
    // A file's URL is typed application/octet-stream: it can only be saved, never shown or run.
    if (content.data) url = URL.createObjectURL(isFile && content.data.type !== FILE_MIME ? new Blob([content.data], { type: FILE_MIME }) : content.data);
    closeBtn?.focus();
  });
  onDestroy(() => {
    // The player lets go of the file first (Safari keeps a media element's decoder until its source is gone).
    if (audioEl) {
      audioEl.pause();
      audioEl.removeAttribute('src');
      audioEl.load();
    }
    if (url) URL.revokeObjectURL(url);
  });

  const fileName = $derived(cleanFileName(content.fname ?? ''));
  const size = $derived.by(() => {
    const n = content.data?.size ?? 0;
    return n > 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.ceil(n / 1024)} KB`;
  });

  // ---------- Audio and video (one player: the same rules) ----------
  let audioEl: HTMLMediaElement | undefined = $state();
  let playing = $state(false);
  let pos = $state(0);
  let length = $state(0);

  /** It played to the end while a reply was being typed: the overlay stays for the reply, the audio doesn't play again. */
  let played = $state(false);

  function ended() {
    if (reply.trim() || sending) played = true;
    else onClose();
  }

  function toggle() {
    const el = audioEl;
    if (!el || played) return;
    if (!el.paused) return el.pause();
    playing = true;
    el.play().catch(() => {
      if (el.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) el.load();
      el.play().catch(() => (playing = false));
    });
  }

  // ---------- Reply (sent as view once) ----------
  let reply = $state('');
  let sending = $state(false);
  let replyError = $state('');

  async function sendReply(e?: Event) {
    e?.preventDefault();
    if (!onReply || sending || !reply.trim()) return;
    sending = true;
    replyError = '';
    try {
      await onReply(reply); // closes the overlay
    } catch (err) {
      replyError = err instanceof Error ? err.message : 'Send failed.';
      sending = false;
    }
  }

  function onReplyKey(e: KeyboardEvent) {
    // isComposing: Enter confirms a word in Chinese/Japanese/Korean input, it doesn't send.
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && enterSends) {
      e.preventDefault();
      void sendReply();
    }
  }

  // ---------- File: one save ----------
  let saved = $state(false);

  function save() {
    if (!url || saved) return;
    saved = true;
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName || 'file';
    document.body.append(a);
    a.click();
    a.remove();
  }
</script>

<!-- Esc closes it too: the chat view under it handles that key (like for the photo viewer). -->

<div class="ov" role="dialog" aria-modal="true" aria-label="View once message" use:trapFocus>
  <div class="bar">
    <span class="title"><Icon name="eye" /> {onceName(content.k)} from {from} · view once</span>
    <button type="button" class="icon-btn" aria-label="Close. The message is then gone" bind:this={closeBtn} onclick={onClose}><Icon name="close" /></button>
  </div>
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
  <div class="stage" oncontextmenu={(e) => e.preventDefault()}>
    {#if isImage && url}
      <img src={url} alt="" draggable="false" />
    {:else if isAudio && url}
      <!-- No controls, so no menu with "download"; it closes by itself when it ends. -->
      <audio data-solo
        bind:this={audioEl}
        preload="auto"
        src={url}
        onloadedmetadata={() => (length = Number.isFinite(audioEl?.duration) ? audioEl!.duration : (content.dur ?? 0))}
        ontimeupdate={() => (pos = audioEl?.currentTime ?? 0)}
        onplay={() => (playing = true)}
        onpause={() => (playing = false)}
        onended={ended}></audio>
      <div class="player">
        <button type="button" class="icon-btn solid" aria-label={playing ? 'Pause' : 'Play'} disabled={played} onclick={toggle}><Icon name={playing ? 'pause' : 'play'} /></button>
        <progress max={length || content.dur || 1} value={pos} aria-label="Position"></progress>
        <span class="t">{fmtDur(Math.round(playing || pos ? pos : length || content.dur || 0))}</span>
      </div>
    {:else if isVideo && url}
      <!-- No controls: no menu with "download", no winding back; it closes by itself when it ends. -->
      <!-- svelte-ignore a11y_media_has_caption -->
      <video data-solo
        bind:this={audioEl}
        class:done={played}
        src={url}
        playsinline
        disablepictureinpicture
        preload="auto"
        onloadedmetadata={() => (length = Number.isFinite(audioEl?.duration) ? audioEl!.duration : (content.dur ?? 0))}
        ontimeupdate={() => (pos = audioEl?.currentTime ?? 0)}
        onplay={() => (playing = true)}
        onpause={() => (playing = false)}
        onended={ended}></video>
      <div class="player">
        <button type="button" class="icon-btn solid" aria-label={playing ? 'Pause' : 'Play'} disabled={played} onclick={toggle}><Icon name={playing ? 'pause' : 'play'} /></button>
        <progress max={length || content.dur || 1} value={pos} aria-label="Position"></progress>
        <span class="t">{fmtDur(Math.round(playing || pos ? pos : length || content.dur || 0))}</span>
      </div>
    {:else if isFile}
      <div class="file">
        <span class="ficon" aria-hidden="true"><Icon name="file" /></span>
        <span class="fmain">
          <span class="fname">{fileName}</span>
          <span class="muted small">{size}</span>
        </span>
        <button type="button" class="ghost" disabled={saved || !url} onclick={save}><Icon name="download" /> {saved ? 'Saved' : 'Save'}</button>
      </div>
    {/if}
    {#if content.text}
      <!-- A text of only one emoji is drawn large; a caption under a photo stays small. -->
      {@const big = content.data ? 0 : bigEmoji(content.text)}
      <div class="text" class:cap={!!content.data} class:emo={big > 0}><FormattedText text={content.text} {big} /></div>
    {/if}
  </div>
  <p class="foot">
    {#if isFile}
      It can be saved once. When you close this, it is gone from this device.
    {:else if isAudio || isVideo}
      It plays once. When it ends or you close this, it is gone from this device.
    {:else}
      When you close this, it is gone from this device.
    {/if}
  </p>
  {#if onReply}
    {#if replyError}<p class="rerr" role="alert">{replyError}</p>{/if}
    <form class="reply" onsubmit={sendReply}>
      <textarea
        bind:value={reply}
        rows="1"
        placeholder="Reply · view once"
        aria-label={`Reply to ${from}, sent as view once`}
        disabled={sending}
        onkeydown={onReplyKey}></textarea>
      <!-- Tapping Send must not take the focus from the box (on a phone that closes the keyboard). -->
      <button
        type="submit"
        class="icon-btn solid"
        aria-label="Send reply as view once"
        onmousedown={(e) => e.preventDefault()}
        onpointerdown={(e) => e.preventDefault()}
        disabled={sending || reply.trim() === ''}><Icon name="send" /></button>
    </form>
  {/if}
</div>

<style>
  .ov {
    position: fixed;
    inset: 0;
    z-index: 50;
    display: flex;
    flex-direction: column;
    background: rgba(0, 0, 0, 0.96);
    color: #fff;
  }
  .bar {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: max(8px, env(safe-area-inset-top)) max(10px, env(safe-area-inset-right)) 8px 14px;
  }
  .title {
    flex: 1;
    min-width: 0;
    font-size: 0.9rem;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .title :global(svg) {
    color: var(--green);
    margin-right: 4px;
  }
  .bar .icon-btn {
    color: #fff;
    background: rgba(255, 255, 255, 0.12);
  }
  .stage {
    flex: 1;
    min-height: 0;
    overflow: auto;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 14px;
    padding: 8px 14px;
    user-select: none;
    -webkit-user-select: none;
    -webkit-touch-callout: none;
  }
  img {
    display: block;
    max-width: 100%;
    max-height: calc(100dvh - 240px);
    width: auto;
    height: auto;
    object-fit: contain;
    pointer-events: none;
  }
  video {
    display: block;
    max-width: 100%;
    max-height: calc(100dvh - 300px);
    width: auto;
    height: auto;
    background: #000;
    pointer-events: none;
  }
  /* Played to the end while a reply is being typed: the picture goes, the reply box stays. */
  video.done {
    visibility: hidden;
  }
  .text {
    max-width: 640px;
    width: 100%;
    font-size: 1.1rem;
    line-height: 1.45;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .text.cap {
    font-size: 0.95rem;
    text-align: center;
  }
  /* Only emoji (drawn large): in the middle, like a picture. */
  .text.emo {
    text-align: center;
  }

  .player {
    display: flex;
    align-items: center;
    gap: 12px;
    width: min(420px, 100%);
  }
  .player progress {
    flex: 1;
    min-width: 0;
    height: 6px;
    accent-color: var(--green);
  }
  .t {
    font-variant-numeric: tabular-nums;
    font-size: 0.85rem;
  }
  .file {
    display: flex;
    align-items: center;
    gap: 12px;
    width: min(460px, 100%);
    padding: 12px 14px;
    border-radius: var(--radius-card);
    background: rgba(255, 255, 255, 0.08);
  }
  .ficon {
    font-size: 1.5rem;
  }
  .fmain {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
  }
  .fname {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .foot {
    margin: 0;
    padding: 8px 14px max(12px, env(safe-area-inset-bottom));
    text-align: center;
    font-size: 0.8rem;
    color: rgba(255, 255, 255, 0.7);
  }
  /* With the reply box under it, the box takes the bottom safe area. */
  .foot:not(:last-child) {
    padding-bottom: 8px;
  }
  .rerr {
    margin: 0;
    padding: 0 14px 6px;
    text-align: center;
    font-size: 0.85rem;
    color: #ff8a80;
  }
  .reply {
    display: flex;
    align-items: flex-end;
    gap: 8px;
    width: min(640px, 100%);
    margin: 0 auto;
    padding: 0 max(10px, env(safe-area-inset-right)) max(12px, env(safe-area-inset-bottom)) max(10px, env(safe-area-inset-left));
    box-sizing: border-box;
  }
  .reply textarea {
    flex: 1;
    min-width: 0;
    max-height: 30dvh;
    field-sizing: content;
    resize: none;
    font: inherit;
    color: #fff;
    background: rgba(255, 255, 255, 0.12);
    border: 1px solid rgba(255, 255, 255, 0.25);
    border-radius: var(--radius-card);
    padding: 9px 12px;
  }
  .reply textarea::placeholder {
    color: rgba(255, 255, 255, 0.6);
  }
</style>
