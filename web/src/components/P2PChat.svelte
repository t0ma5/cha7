<script lang="ts">
  // The P2P chat with one contact: its own panel over the normal chat. Text,
  // photos, voice notes and files, in memory only (see lib/p2p.svelte.ts).
  // Nothing here is ever stored.
  import { onDestroy, onMount, tick } from 'svelte';
  import type { Chats } from '../lib/chats.svelte.ts';
  import type { P2pFile } from '../lib/p2p.svelte.ts';
  import { fmtDur } from '../lib/media.ts';
  import { VoiceRecorder, recordingSupported } from '../lib/recorder.ts';
  import FormattedText from './FormattedText.svelte';
  import Icon from './Icon.svelte';
  import ImageViewer from './ImageViewer.svelte';

  let { chats, name, onHide }: { chats: Chats; name: string; onHide: () => void } = $props();

  const p2p = $derived(chats.p2p);
  const st = $derived(p2p.session?.state);
  let draft = $state('');
  let error = $state('');
  let log: HTMLOListElement | undefined = $state();
  let box: HTMLTextAreaElement | undefined = $state();

  const time = (ts: number) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  /** Phones and tablets: Enter makes a new line; the send button sends (as in the normal chat). */
  const touchKeyboard = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;

  // Phones: the keyboard of the normal chat may have left the page scrolled
  // (iPhone keeps that offset), which pushed this panel's top and bottom off
  // screen. Start from a clean, unscrolled screen.
  onMount(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    window.scrollTo(0, 0);
  });

  // The keyboard opening makes the list shorter: keep its bottom in view.
  // Restores the distance to the bottom both ways (no drift when it closes).
  let bottomGap = 0;
  $effect(() => {
    const el = log;
    if (!el || typeof ResizeObserver === 'undefined') return;
    let h = el.clientHeight;
    const ro = new ResizeObserver(() => {
      const nh = el.clientHeight;
      if (nh !== h) el.scrollTop = el.scrollHeight - nh - bottomGap;
      h = nh;
    });
    ro.observe(el);
    return () => ro.disconnect();
  });

  // New messages keep the view at the bottom.
  $effect(() => {
    void p2p.messages.length;
    void tick().then(() => log?.scrollTo({ top: log.scrollHeight }));
  });

  // Connected: cursor in the box, ready to type (not on touch screens: the keyboard would cover the chat).
  $effect(() => {
    if (st === 'connected' && !touchKeyboard) void tick().then(() => box?.focus({ preventScroll: true }));
  });

  $effect(() => {
    void draft;
    if (!box) return;
    box.style.height = 'auto';
    box.style.height = `${box.scrollHeight + 2}px`;
  });

  function send(e: SubmitEvent) {
    e.preventDefault();
    error = '';
    if (!draft.trim()) return;
    try {
      p2p.send(draft);
      draft = '';
    } catch (err) {
      error = err instanceof Error ? err.message : 'Send failed.';
    }
  }

  // ---------- Photos, audio and files ----------

  let fileInput: HTMLInputElement | undefined = $state();
  /** Files being made ready (a photo is shrunk first). */
  let preparing = $state(0);
  let viewer = $state<{ url: string; mime: string } | null>(null);

  const fmtSize = (n: number) => (n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);
  const percent = (f: P2pFile) => Math.floor((f.done / f.size) * 100);
  const moving = (f: P2pFile) => !f.failed && !f.gone && f.done < f.size;

  async function sendFiles(files: File[]) {
    error = '';
    for (const f of files) {
      preparing++;
      try {
        await p2p.sendFile(f);
      } catch (err) {
        error = err instanceof Error ? err.message : 'Send failed.';
      } finally {
        preparing--;
      }
    }
  }

  /** A photo that finished loading made the list taller: stay at the bottom if we were there. */
  /** Takes the file away from a player that is going (Safari keeps its decoder until then). */
  function unloadMedia(node: HTMLMediaElement) {
    return {
      destroy() {
        node.pause();
        node.removeAttribute('src');
        node.load();
      },
    };
  }
  function grown() {
    if (log && bottomGap < 120) log.scrollTo({ top: log.scrollHeight });
  }

  // The photo that is open was let go (memory freed): close the viewer.
  $effect(() => {
    if (viewer && !p2p.messages.some((m) => m.file?.url === viewer?.url)) viewer = null;
  });

  // Esc closes the open photo only (caught before the chat's own handler, which would hide this panel).
  $effect(() => {
    if (!viewer) return;
    const onEsc = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopImmediatePropagation();
      viewer = null;
    };
    addEventListener('keydown', onEsc, true);
    return () => removeEventListener('keydown', onEsc, true);
  });

  // ---------- Voice notes ----------

  let rec: VoiceRecorder | null = null;
  let recording = $state(false);
  let recSeconds = $state(0);
  let recTimer: ReturnType<typeof setInterval> | null = null;

  async function startRecording() {
    error = '';
    rec = new VoiceRecorder();
    rec.onAutoStop = () => void stopRecording(true);
    try {
      await rec.start();
    } catch (err) {
      rec = null;
      error = err instanceof Error ? err.message : 'Recording failed.';
      return;
    }
    recording = true;
    recSeconds = 0;
    recTimer = setInterval(() => (recSeconds = rec?.seconds ?? 0), 250);
  }

  async function stopRecording(send: boolean) {
    if (recTimer) clearInterval(recTimer);
    recTimer = null;
    recording = false;
    const r = rec;
    rec = null;
    if (!r) return;
    if (!send) return r.cancel();
    const out = await r.stop();
    if (!out) return void (error = 'Nothing was recorded.');
    if (out.dur < 1) return; // accidental tap
    try {
      await p2p.sendFile(out.data, 'Voice message', out.dur);
    } catch (err) {
      error = err instanceof Error ? err.message : 'Send failed.';
    }
  }

  // Leaving the panel (or the chat ending) stops a running recording: mic off, nothing sent.
  onDestroy(() => {
    if (recTimer) clearInterval(recTimer);
    if (rec) {
      rec.onAutoStop = null;
      rec.cancel();
    }
  });

  function onKey(e: KeyboardEvent) {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !touchKeyboard) {
      e.preventDefault();
      (e.currentTarget as HTMLTextAreaElement).form?.requestSubmit();
    }
  }
</script>

<section class="p2p" aria-label="P2P chat with {name}">
  <header>
    <button type="button" class="icon-btn" aria-label="Back to the normal chat" title="Back to the normal chat" onclick={onHide}><Icon name="back" /></button>
    <div class="title">
      <div class="name">{name}</div>
      <div class="sub">
        <span class="badge"><Icon name="p2p" /> P2P · not saved</span>
        <span role="status">{st === 'connected' ? 'Connected' : st === 'calling' ? `Waiting for ${name}…` : 'Connecting…'}</span>
      </div>
    </div>
    <button type="button" class="danger" onclick={() => p2p.end()}>End</button>
  </header>

  <ol class="log" bind:this={log} onscroll={() => log && (bottomGap = log.scrollHeight - log.scrollTop - log.clientHeight)}>
    {#each p2p.messages as m (m.id)}
      <li class:out={m.out}>
        <div class="wrap">
          {#if m.file}
            {@const f = m.file}
            <div class="bubble media">
              {#if f.gone}
                <div class="frow"><Icon name="file" /><span class="fname">{f.name}</span><span class="fmeta">no longer kept</span></div>
              {:else if f.kind === 'image' && f.url}
                {@const src = f.url}
                <button
                  type="button"
                  class="photo"
                  style:aspect-ratio={f.w && f.h ? `${f.w} / ${f.h}` : undefined}
                  aria-label="Open photo"
                  onclick={() => (viewer = { url: src, mime: f.mime })}>
                  <img {src} alt="" class:blur={chats.blurPhotos} onload={grown} />
                  {#if chats.blurPhotos}<span class="tap"><Icon name="image" /> Tap to view</span>{/if}
                </button>
              {:else if f.kind === 'video' && f.url}
                <!-- svelte-ignore a11y_media_has_caption -->
                <video
                  class="clip"
                  use:unloadMedia
                  style:aspect-ratio={f.w && f.h ? `${f.w} / ${f.h}` : undefined}
                  controls
                  playsinline
                  preload="metadata"
                  src={f.url}
                  onloadedmetadata={grown}></video>
                <div class="fmeta">Video{f.dur ? ` · ${fmtDur(f.dur)}` : ''} · {fmtSize(f.size)}</div>
              {:else if f.kind === 'audio' && f.url}
                <audio controls preload="metadata" src={f.url}></audio>
                <div class="fmeta">{f.name}{f.dur ? ` · ${fmtDur(f.dur)}` : ''} · {fmtSize(f.size)}</div>
              {:else}
                <div class="frow">
                  <Icon name={f.kind === 'image' ? 'image' : f.kind === 'audio' ? 'music' : f.kind === 'video' ? 'video' : 'file'} />
                  <span class="fname">{f.name}</span>
                  <span class="fmeta">{fmtSize(f.size)}</span>
                  {#if f.url && !m.out}<a class="save" href={f.url} download={f.name}>Save</a>{/if}
                </div>
              {/if}
              {#if f.failed}
                <div class="fstate warn" role="status"><Icon name="warn" /> {m.out ? 'Not sent' : 'Not received'}</div>
              {:else if moving(f)}
                <div class="fstate" role="status">
                  <progress max={f.size} value={f.done}></progress>
                  <span>{m.out ? 'Sending' : 'Receiving'} {percent(f)}%</span>
                </div>
              {/if}
            </div>
          {:else}
          <div class="bubble"><div class="text"><FormattedText text={m.text} /></div></div>
          {/if}
          <span class="time">{time(m.ts)}</span>
        </div>
      </li>
    {:else}
      <li class="empty">
        {st === 'connected'
          ? `${p2p.relayOnly ? 'Connected through the relay' : 'Connected'}. Messages, photos and files here are not saved and are gone when the chat ends.`
          : st === 'calling'
            ? `Waiting for ${name} to join…`
            : 'Connecting…'}
      </li>
    {/each}
  </ol>

  {#if error}<p class="error" role="alert">{error}</p>{/if}

  {#if recording}
    <div class="composer rec" role="status">
      <span class="dot-rec" aria-hidden="true"></span>
      <span class="rectime">Recording {fmtDur(recSeconds)}</span>
      <button type="button" class="icon-btn" aria-label="Cancel recording" onclick={() => stopRecording(false)}><Icon name="trash" /></button>
      <button type="button" class="icon-btn solid" aria-label="Send voice message" onclick={() => stopRecording(true)}><Icon name="send" /></button>
    </div>
  {:else}
    <form class="composer" onsubmit={send}>
      <input
        bind:this={fileInput}
        type="file"
        multiple
        hidden
        onchange={(e) => {
          const files = [...(e.currentTarget.files ?? [])];
          e.currentTarget.value = '';
          if (files.length) void sendFiles(files);
        }}
      />
      <button
        type="button"
        class="icon-btn"
        aria-label="Attach photos or files"
        title="Photo, video, audio or file (up to 25 MB)"
        disabled={st !== 'connected' || preparing > 0}
        onclick={() => fileInput?.click()}>{#if preparing}…{:else}<Icon name="attach" />{/if}</button>
      <textarea
        bind:this={box}
        bind:value={draft}
        rows="1"
        placeholder={st === 'connected' ? 'P2P message' : 'Not connected yet'}
        onkeydown={onKey}
        aria-label="P2P message"
        disabled={st !== 'connected'}
      ></textarea>
      {#if !draft.trim() && recordingSupported()}
        <button type="button" class="icon-btn solid" aria-label="Record voice message" disabled={st !== 'connected'} onclick={startRecording}><Icon name="mic" /></button>
      {:else}
        <button
          type="submit"
          class="icon-btn solid"
          onmousedown={(e) => e.preventDefault()}
          onpointerdown={(e) => e.preventDefault()}
          aria-label="Send"
          disabled={st !== 'connected' || draft.trim() === ''}><Icon name="send" /></button>
      {/if}
    </form>
  {/if}
</section>

{#if viewer}
  <ImageViewer url={viewer.url} mime={viewer.mime} onClose={() => (viewer = null)} />
{/if}

<style>
  /* Covers the normal chat (header, messages, message box) while open. */
  .p2p {
    position: absolute;
    inset: 0;
    z-index: 6;
    display: flex;
    flex-direction: column;
    gap: 10px;
    background: var(--bg);
  }
  /* Phones (one screen at a time): cover the whole screen, sized to what is
     visible, so the message box is always on screen. */
  @media (max-width: 879px) {
    .p2p {
      position: fixed;
      inset: 0;
      height: var(--app-h, 100dvh);
      z-index: 40;
      /* --callbar: room for the bar of a running call (see CallScreen). */
      padding: calc(max(10px, env(safe-area-inset-top)) + var(--callbar, 0px)) var(--pane-x, 12px) max(10px, env(safe-area-inset-bottom));
    }
  }
  header {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .title {
    flex: 1;
    min-width: 0;
  }
  .name {
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .sub {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 2px 8px;
    font-size: 0.75rem;
    color: var(--muted);
  }
  .badge {
    color: var(--green);
    font-weight: 600;
    white-space: nowrap;
  }
  header .danger {
    background: none;
    border: 1px solid color-mix(in srgb, var(--danger) 55%, transparent);
    color: var(--danger);
    padding: 6px 14px;
  }
  .log {
    flex: 1;
    min-height: 120px;
    overflow-y: auto;
    overflow-x: hidden;
    list-style: none;
    margin: 0 calc(-1 * var(--pane-x, 0px)) 0 0;
    padding: 4px var(--pane-x, 0px) 4px 0;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .log li {
    display: flex;
  }
  .log li.out {
    justify-content: flex-end;
  }
  .wrap {
    display: flex;
    flex-direction: column;
    gap: 2px;
    max-width: min(85%, 620px);
    min-width: 0;
  }
  .bubble {
    background: var(--in);
    border-radius: var(--radius);
    padding: 6px 10px;
  }
  .out .bubble {
    background: var(--out);
  }
  .text {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }

  /* A photo, audio or file in a bubble. */
  .bubble.media {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 6px;
    min-width: 0;
  }
  .clip {
    display: block;
    width: min(320px, 100%);
    max-height: 360px;
    border-radius: 6px;
    background: #000;
  }
  .photo {
    position: relative;
    display: block;
    width: min(320px, 100%);
    max-height: 360px;
    padding: 0;
    border: 0;
    border-radius: 6px;
    overflow: hidden;
    background: var(--panel-2);
  }
  .photo img {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
  .blur {
    filter: blur(18px);
    transform: scale(1.15);
  }
  .tap {
    position: absolute;
    inset: auto 0 6px 0;
    text-align: center;
    font-size: 0.75rem;
    color: var(--text);
    text-shadow: 0 1px 3px rgba(0, 0, 0, 0.8);
  }
  audio {
    display: block;
    width: min(300px, 100%);
    height: 40px;
  }
  .frow {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 2px 4px;
    min-width: 0;
  }
  .fname {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .fmeta {
    flex-shrink: 0;
    font-size: 0.75rem;
    color: var(--muted);
    padding: 0 4px;
  }
  .save {
    flex-shrink: 0;
    color: var(--green);
    font-weight: 600;
    text-decoration: none;
  }
  .fstate {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 0.75rem;
    color: var(--muted);
    padding: 0 4px;
    font-variant-numeric: tabular-nums;
  }
  .fstate.warn {
    color: var(--attn);
  }
  progress {
    flex: 1;
    min-width: 60px;
    height: 4px;
    accent-color: var(--green);
  }
  .time {
    font-size: 0.68rem;
    color: var(--muted);
    padding: 0 4px;
  }
  .out .time {
    align-self: flex-end;
  }
  .empty {
    margin-block: auto; /* centred in the empty chat, not stuck at the top */
    color: var(--muted);
    justify-content: center;
    text-align: center;
    padding: 24px 12px;
  }

  .composer {
    display: flex;
    gap: 6px;
    align-items: flex-end;
  }
  .composer.rec {
    align-items: center;
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 6px 10px;
  }
  .rectime {
    flex: 1;
    font-variant-numeric: tabular-nums;
  }
  .dot-rec {
    width: 10px;
    height: 10px;
    border-radius: 50%;
    background: var(--danger);
    animation: blink 1s infinite;
  }
  @keyframes blink {
    50% {
      opacity: 0.2;
    }
  }
  textarea {
    resize: none;
    max-height: 160px;
    border-radius: var(--radius-ctl);
    padding: 8px 12px;
  }
</style>
