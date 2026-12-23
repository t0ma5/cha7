<script lang="ts">
  // The P2P chat with one contact: its own panel over the normal chat. Text,
  // photos, voice notes and files, in memory only (see lib/p2p.svelte.ts).
  // Nothing here is ever stored.
  // It looks and works like the normal chat where it can: the same audio
  // player, message menu (Reply, the reactions, Copy), quotes, reaction
  // pills, tick, photo preview with Edit, and message bar.
  import { onDestroy, onMount, tick } from 'svelte';
  import type { Reaction } from '@cha7/shared';
  import type { Chats } from '../lib/chats.svelte.ts';
  import { p2pQuote, type P2pFile, type P2pMessage, type P2pQuote } from '../lib/p2p.svelte.ts';
  import { P2P_MAX_FILE_BYTES } from '../lib/p2pwire.ts';
  import { fmtDur, isImageFile, prepareGif, prepareImage, type PreparedImage } from '../lib/media.ts';
  import type { EditStep } from '../lib/photoedit.ts';
  import { VoiceRecorder, recordingSupported, waveOf } from '../lib/recorder.ts';
  import { DBL_NO_REPLY, SWIPE_NO_START, dblReply, swipeAction, swipeArmed, swipeAxis, swipeClamp, textAtPoint } from '../lib/swipe.ts';
  import { typingInMenu, watchMenu } from '../lib/msgmenu.ts';
  import { bigEmoji } from '../lib/text.ts';
  import AudioPlayer from './AudioPlayer.svelte';
  import FormattedText from './FormattedText.svelte';
  import Icon from './Icon.svelte';
  import ImageViewer from './ImageViewer.svelte';
  import MsgMenu from './MsgMenu.svelte';
  import PhotoEditor from './PhotoEditor.svelte';
  import QuoteBox from './QuoteBox.svelte';
  import Reacts from './Reacts.svelte';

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
  let lastTop = 0;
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

  function onScroll() {
    if (!log) return;
    const gap = log.scrollHeight - log.scrollTop - log.clientHeight;
    // Scrolling the list closes the message menu. Not the list moving by itself:
    // right after the menu opened, or staying at the bottom while something grows.
    // Nor while an emoji is being typed into the menu's picker: a phone's keyboard coming up moves the list.
    if (menuFor && Date.now() - menuOpenedAt > 300 && Math.abs(log.scrollTop - lastTop) > 4 && Math.abs(gap - bottomGap) > 4 && !typingInMenu()) menuFor = null;
    lastTop = log.scrollTop;
    bottomGap = gap;
  }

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

  const fail = (err: unknown, fallback: string) => (error = err instanceof Error ? err.message : fallback);

  function send(e: SubmitEvent) {
    e.preventDefault();
    error = '';
    if (!draft.trim()) return;
    try {
      p2p.send(draft, replyTo?.id);
      draft = '';
      replyTo = null;
    } catch (err) {
      fail(err, 'Send failed.');
    }
  }

  // ---------- Reply ----------

  /** The message being replied to: its quote shows over the message box and goes with the next thing sent. */
  let replyTo = $state<P2pQuote | null>(null);
  const quoteName = (q: P2pQuote) => (q.out ? 'You' : name);

  function startReply(m: P2pMessage) {
    menuFor = null;
    replyTo = p2pQuote(m);
    box?.focus();
  }

  /** The reply goes with what is sent now, once. */
  function takeReply(): string | undefined {
    const id = replyTo?.id;
    replyTo = null;
    return id;
  }

  let flashId = $state<string | null>(null);

  /** A tap on a quote: shows the quoted message, if it is still in the list. */
  function reveal(id: string) {
    const el = log?.querySelector(`[data-id="${CSS.escape(id)}"]`);
    if (!el) return void (error = 'That message is no longer here.');
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    flashId = id;
    setTimeout(() => (flashId = null), 1200);
  }

  // ---------- Message menu and reactions (as in the normal chat) ----------
  // Open (right-click, the "Message options" button or a long-press): it
  // closes on a tap or click anywhere outside it, on Esc, and when the message
  // list is scrolled (lib/msgmenu.ts).

  let menuFor = $state<string | null>(null);
  /** When the menu opened: the list may scroll by itself right then (to show the whole menu). */
  let menuOpenedAt = 0;

  $effect(() => {
    if (!menuFor) return;
    menuOpenedAt = Date.now();
    // The menu sits under its bubble, in the list: bring all of it into view.
    void tick().then(() => log?.querySelector('.menu')?.scrollIntoView({ block: 'nearest' }));
    return watchMenu(
      () => (menuFor = null),
      () => box,
    );
  });

  /** The open menu got taller (its emoji picker opened): all of it into view, and that scroll is not the person's. */
  function menuGrew() {
    menuOpenedAt = Date.now();
    void tick().then(() => log?.querySelector('.menu')?.scrollIntoView({ block: 'nearest' }));
  }

  function reactTo(m: P2pMessage, e: Reaction) {
    menuFor = null;
    try {
      p2p.react(m.id, e);
    } catch (err) {
      fail(err, 'Could not react.');
    }
  }

  /** Reactions under a bubble: each emoji once, with how many chose it (theirs first, mine last). */
  function reactSummary(m: P2pMessage): { e: string; n: number }[] {
    const out: { e: string; n: number }[] = [];
    for (const e of [m.reactThem, m.reactMe]) {
      if (!e) continue;
      const hit = out.find((x) => x.e === e);
      if (hit) hit.n++;
      else out.push({ e, n: 1 });
    }
    return out;
  }

  async function copy(m: P2pMessage) {
    menuFor = null;
    try {
      await navigator.clipboard.writeText(m.text);
    } catch {
      error = 'Copy failed.';
    }
  }

  // ---------- Gestures on a message (the normal chat's, without edit and delete) ----------
  // Touch: a long-press opens the menu, two quick taps react ❤️, a swipe to the
  // right on their message starts a reply. Mouse: right-click opens the menu,
  // a double-click on the bubble's background or the row starts a reply.

  let swipe = $state<{ id: string; dx: number; armed: boolean } | null>(null);
  /** Set while a drag or long-press ends, so the click that follows pointerup is swallowed. */
  let suppressClick = false;
  let swp: { id: string; x0: number; y0: number; pid: number; m: P2pMessage; el: HTMLElement; axis: 0 | 1 | -1 } | null = null;

  /** Hold this long on a touch screen to open the message menu. */
  const HOLD_MS = 450;
  let hold: { pid: number; x0: number; y0: number; timer: ReturnType<typeof setTimeout> } | null = null;
  let holdFiredAt = 0;

  function clearHold() {
    if (!hold) return;
    clearTimeout(hold.timer);
    hold = null;
  }

  /** Last tap on a bubble (touch): two quick taps react ❤️. */
  let lastTap: { id: string; t: number } | null = null;
  /** Kind of the last pointer that went down on a message (double-tap is for touch only, double-click for the mouse only). */
  let lastPointer = '';
  const rowDown = (e: PointerEvent) => {
    lastPointer = e.pointerType;
  };

  function doubleTap(e: MouseEvent, m: P2pMessage) {
    if (lastPointer !== 'touch') return;
    if ((e.target as HTMLElement).closest('a, button, [role="button"], input, audio')) return;
    const now = Date.now();
    if (lastTap?.id === m.id && now - lastTap.t < 350) {
      lastTap = null;
      e.preventDefault();
      reactTo(m, '❤️');
      navigator.vibrate?.(8);
      return;
    }
    lastTap = { id: m.id, t: now };
  }

  /** A double-click (mouse) starts a reply; on text it selects the word, as in any page (lib/swipe.ts). */
  function dblToReply(e: MouseEvent, m: P2pMessage) {
    if (!dblReply(lastPointer, false, { deleted: false, canReply: st === 'connected' })) return;
    if ((e.target as Element).closest(DBL_NO_REPLY)) return;
    const noSelect = (el: Element) => {
      const s = getComputedStyle(el);
      return (s.userSelect || s.webkitUserSelect) === 'none';
    };
    if (textAtPoint(document, e.clientX, e.clientY, e.currentTarget as Element, noSelect, window.getSelection())) return; // the word stays selected
    e.preventDefault();
    window.getSelection()?.removeAllRanges(); // what the double-click selected next to the point
    startReply(m);
  }
  function dblClick(e: MouseEvent, m: P2pMessage) {
    // Handled here: the row this bubble is in doesn't take it a second time.
    e.stopPropagation();
    dblToReply(e, m);
  }
  /** A double-click on a message's row, outside its bubble: the empty space left and right of it. */
  function rowDblClick(e: MouseEvent, m: P2pMessage) {
    if ((e.target as Element).closest('.bubble')) return;
    dblToReply(e, m);
  }

  /** Sets --sw via the CSSOM (allowed by the strict CSP), never a style attribute. */
  function swipeOffset(node: HTMLElement, dx: number) {
    node.style.setProperty('--sw', `${dx}px`);
    return { update: (v: number) => node.style.setProperty('--sw', `${v}px`) };
  }

  function openMenu(id: string) {
    menuFor = id;
  }

  function swipeStart(e: PointerEvent, m: P2pMessage) {
    lastPointer = e.pointerType;
    // Swipes and the long-press are touch gestures. With a mouse, dragging selects text.
    if (e.pointerType === 'mouse') return;
    suppressClick = false;
    clearHold();
    const timer = setTimeout(() => {
      hold = null;
      suppressClick = true; // the release is not a tap
      swp = null;
      swipe = null;
      openMenu(m.id);
      holdFiredAt = Date.now();
      navigator.vibrate?.(8);
    }, HOLD_MS);
    hold = { pid: e.pointerId, x0: e.clientX, y0: e.clientY, timer };
    // What has a drag of its own (the audio seek bar, links, a video) keeps it: no swipe starts there.
    if ((e.target as Element).closest(SWIPE_NO_START)) return;
    swp = { id: m.id, x0: e.clientX, y0: e.clientY, pid: e.pointerId, m, el: e.currentTarget as HTMLElement, axis: 0 };
  }

  function swipeMove(e: PointerEvent) {
    if (hold && e.pointerId === hold.pid && (Math.abs(e.clientX - hold.x0) > 10 || Math.abs(e.clientY - hold.y0) > 10)) clearHold();
    const s = swp;
    if (!s || e.pointerId !== s.pid) return;
    const dx = e.clientX - s.x0;
    const dy = e.clientY - s.y0;
    if (s.axis === 0) {
      s.axis = swipeAxis(dx, dy);
      if (s.axis === -1) {
        swp = null; // vertical: hand the gesture back to the log
        return;
      }
      if (s.axis === 1) {
        s.el.setPointerCapture?.(e.pointerId);
        menuFor = null;
      }
    }
    if (s.axis !== 1) return;
    e.preventDefault();
    // Only the reply swipe exists here (right, on their message): nothing is edited or deleted in a P2P chat.
    const action = swipeAction(dx, { out: s.m.out, deleted: false, canEdit: false, canReply: !s.m.out && st === 'connected' });
    swipe = action === 'reply' ? { id: s.id, dx: swipeClamp(dx, action), armed: swipeArmed(dx, action) } : null;
  }

  function swipeEnd(e: PointerEvent) {
    if (hold && e.pointerId === hold.pid) clearHold();
    const s = swp;
    if (!s || e.pointerId !== s.pid) return;
    swp = null;
    const was = swipe;
    swipe = null;
    // A drag is not a tap: it never opens the photo or presses the button it started on.
    if (s.axis === 1) suppressClick = true;
    if (!was?.armed) return;
    navigator.vibrate?.(8);
    startReply(s.m);
  }

  function swipeCancel(e: PointerEvent) {
    if (hold && e.pointerId === hold.pid) clearHold();
    if (!swp || e.pointerId !== swp.pid) return;
    swp = null;
    swipe = null;
  }

  // ---------- Photos, audio and files ----------

  let fileInput: HTMLInputElement | undefined = $state();
  let photoInput: HTMLInputElement | undefined = $state();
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
        await p2p.sendFile(f, '', undefined, { re: takeReply() });
      } catch (err) {
        fail(err, 'Send failed.');
      } finally {
        preparing--;
      }
    }
  }

  /** Picked with the + button or the photo button. One photo waits in the preview first; anything else goes at once. */
  async function takeFiles(files: File[]) {
    error = '';
    if (files.length === 1 && isImageFile(files[0]) && (await showPhoto(files[0]))) return;
    await sendFiles(files);
  }

  // ---------- A photo about to be sent: preview and Edit (as in the normal chat) ----------

  /**
   * The picked photo, shrunk and encoded, waiting for Send. `src` and `steps`:
   * the file it was made from and the edits so far, so a second visit to the
   * editor goes on where the first stopped and the photo is encoded only once.
   * An animated GIF has no `src`: an edit would make it a still photo.
   */
  let pending = $state.raw<{ img: PreparedImage; url: string; src: Blob | null; steps: EditStep[] } | null>(null);
  let photoInEdit = $state(false);
  let sendBtn: HTMLButtonElement | undefined = $state();

  /** true: the photo is in the preview. false: not a picture this browser can read (it then goes as a plain file). */
  async function showPhoto(f: File): Promise<boolean> {
    preparing++;
    try {
      const gif = await prepareGif(f, P2P_MAX_FILE_BYTES);
      const img = gif ?? (await prepareImage(f));
      cancelPending();
      pending = { img, url: URL.createObjectURL(img.data), src: gif ? null : f, steps: [] };
      return true;
    } catch {
      return false;
    } finally {
      preparing--;
    }
  }

  function photoEdited(p: PreparedImage, steps: EditStep[]) {
    photoInEdit = false;
    const was = pending;
    if (!was) return;
    if (p.data.size > P2P_MAX_FILE_BYTES) return void (error = 'Photos can be at most 25 MB here. The edit was not kept.');
    URL.revokeObjectURL(was.url);
    pending = { img: p, url: URL.createObjectURL(p.data), src: was.src, steps };
  }

  function cancelPending() {
    if (pending) URL.revokeObjectURL(pending.url);
    pending = null;
    photoInEdit = false;
  }

  function sendPending() {
    const p = pending;
    if (!p) return;
    error = '';
    try {
      p2p.sendPhoto(p.img, takeReply());
    } catch (err) {
      fail(err, 'Send failed.');
    }
    cancelPending();
  }

  // The photo is in the preview: Send has the focus, so Enter sends it (not on
  // touch screens, where nothing needs the focus).
  $effect(() => {
    if (pending && !photoInEdit && !touchKeyboard) void tick().then(() => sendBtn?.focus({ preventScroll: true }));
  });

  /** "Photo · 1600 × 1200 · 312 KB" under the preview. */
  const previewInfo = (img: PreparedImage) => ['Photo', img.w && img.h ? `${img.w} × ${img.h}` : '', fmtSize(img.data.size)].filter(Boolean).join(' · ');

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
  /** A photo that finished loading made the list taller: stay at the bottom if we were there. */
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

  // The same for a photo waiting to be sent, then for a reply being written:
  // Esc drops that, and the panel stays. (The open menu and the photo editor
  // take Esc themselves.)
  $effect(() => {
    if (viewer || menuFor || photoInEdit || !(pending || replyTo)) return;
    const onEsc = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopImmediatePropagation();
      if (pending) cancelPending();
      else replyTo = null;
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
    // One recording at a time: a second tap while the microphone is still opening starts nothing.
    if (rec) return;
    error = '';
    const r = new VoiceRecorder();
    rec = r;
    r.onAutoStop = () => void stopRecording(true);
    try {
      // false: cancelled while the browser was still asking (the panel was left); nothing runs.
      if (!(await r.start())) {
        if (rec === r) rec = null;
        return;
      }
    } catch (err) {
      if (rec === r) rec = null;
      fail(err, 'Recording failed.');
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
    // The waveform is worked out here, on this device, and goes with the file's header.
    const wave = await waveOf(out.data);
    try {
      await p2p.sendFile(out.data, 'Voice message', out.dur, { wave, re: takeReply() });
    } catch (err) {
      fail(err, 'Send failed.');
    }
  }

  // Leaving the panel (or the chat ending) stops a running recording: mic off, nothing sent.
  onDestroy(() => {
    if (recTimer) clearInterval(recTimer);
    if (rec) {
      rec.onAutoStop = null;
      rec.cancel();
    }
    clearHold();
    if (pending) URL.revokeObjectURL(pending.url);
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
        <span class="badge"><Icon name="p2p" /> {p2p.session?.near ? 'Nearby · no server' : 'P2P'} · not saved</span>
        <span role="status">{st === 'connected' ? 'Connected' : st === 'calling' ? `Waiting for ${name}…` : 'Connecting…'}</span>
      </div>
    </div>
    <button type="button" class="danger" onclick={() => p2p.end()}>End</button>
  </header>

  <!-- Inside a bubble, at the end of its last line: the time and, on mine, one tick once the other side
       said it arrived (a file: all of it). No read ticks here. Kept free of white space: it sits in pre-wrap text. -->
  {#snippet meta(m: P2pMessage, noTime = false)}<span class="meta"
      >{#if !noTime}<span>{time(m.ts)}</span>{/if}{#if m.out && m.acked}<span class="tick" title="Delivered"><Icon name="check" label="Delivered" /></span>{/if}</span
    >{/snippet}

  <ol class="log" bind:this={log} onscroll={onScroll}>
    {#each p2p.messages as m (m.id)}
      {@const big = !m.file ? bigEmoji(m.text) : 0}
      <!-- As in the normal chat: a photo or video by itself has no bubble and no time; a voice message or audio no time. -->
      {@const picOnly = !!m.file && !m.file.gone && !!m.file.url && (m.file.kind === 'image' || m.file.kind === 'video') && !m.reply}
      <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
      <li class="msg" class:out={m.out} class:swiping={swipe?.id === m.id} data-id={m.id} onpointerdown={rowDown} ondblclick={(e) => rowDblClick(e, m)}>
        <!-- Swipe right on their message: reply. A touch long-press or a right-click opens the menu. -->
        {#if swipe?.id === m.id}
          <span class="swipe-hint" class:armed={swipe.armed} aria-hidden="true"><Icon name="reply" /></span>
        {/if}
        <div class="wrap">
          <div
            class="bubble"
            class:media={!!m.file}
            class:nobub={picOnly}
            class:bare={!m.reply && big > 0}
            class:flash={flashId === m.id}
            use:swipeOffset={swipe?.id === m.id ? swipe.dx : 0}
            role="group"
            onpointerdown={(e) => swipeStart(e, m)}
            onpointermove={swipeMove}
            onpointerup={swipeEnd}
            onpointercancel={swipeCancel}
            onclickcapture={(e) => {
              if (suppressClick) {
                suppressClick = false;
                e.preventDefault();
                e.stopPropagation();
                return;
              }
              doubleTap(e, m);
            }}
            ondblclick={(e) => dblClick(e, m)}
            oncontextmenu={(e) => {
              e.preventDefault();
              // Android fires contextmenu for the same long-press that just opened the menu.
              if (Date.now() - holdFiredAt < 800) return;
              openMenu(m.id);
            }}>
            {#if m.reply}
              {@const q = m.reply}
              <QuoteBox name={quoteName(q)} kind={q.kind} text={q.snippet} onclick={() => reveal(q.id)} />
            {/if}
            {#if m.file}
              {@const f = m.file}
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
                <video data-solo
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
                <!-- The normal chat's player: a recorded voice note with its waveform, any other audio with the plain seek bar. -->
                <AudioPlayer url={f.url} dur={f.dur} wave={f.wave} stopOnLeave />
                {#if !f.wave}<div class="fmeta">{f.name} · {fmtSize(f.size)}</div>{/if}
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
            {:else}
              <!-- Only one emoji: drawn large (and with no bubble, unless a quote sits above). -->
              <div class="text"><FormattedText text={m.text} {big} />{#if !big}{@render meta(m)}{/if}</div>
            {/if}
            <!-- (Their voice message has neither a time nor a tick: no line at all.) -->
            {#if !picOnly && (m.file || big) && !(m.file?.kind === 'audio' && !(m.out && m.acked))}<span class="metarow">{@render meta(m, m.file?.kind === 'audio')}</span>{/if}
            <!-- Options: just outside the bubble, vertically centred (left of mine, right of theirs). -->
            <button
              type="button"
              class="more"
              class:open={menuFor === m.id}
              aria-label="Message options"
              aria-expanded={menuFor === m.id}
              onclick={() => (menuFor = menuFor === m.id ? null : m.id)}><Icon name="more" /></button>
          </div>
          {#if m.reactMe || m.reactThem}
            <Reacts items={reactSummary(m)} mine={!!m.reactMe} frozen={st !== 'connected'} onRemove={() => m.reactMe && reactTo(m, m.reactMe)} />
          {/if}
          {#if menuFor === m.id}
            <MsgMenu reactions={st === 'connected'} mine={m.reactMe} onReact={(e) => reactTo(m, e)} onGrow={menuGrew}>
              {#if st === 'connected'}
                <button type="button" role="menuitem" onclick={() => startReply(m)}><Icon name="reply" /> Reply</button>
              {/if}
              {#if m.text}
                <button type="button" role="menuitem" onclick={() => copy(m)}><Icon name="copy" /> Copy</button>
              {/if}
            </MsgMenu>
          {/if}
        </div>
      </li>
    {:else}
      <li class="empty">
        {st === 'connected'
          ? `${p2p.session?.near ? 'Connected over this network, with no server' : p2p.relayOnly ? 'Connected through the relay' : 'Connected'}. Messages, photos and files here are not saved and are gone when the chat ends.`
          : st === 'calling'
            ? `Waiting for ${name} to join…`
            : 'Connecting…'}
      </li>
    {/each}
  </ol>

  {#if error}<p class="error" role="alert">{error}</p>{/if}

  {#if pending}
    <!-- One picked photo, as it will be sent: Edit opens the photo editor. Enter sends, Esc cancels. -->
    <div class="panel preview" role="group" aria-label="Photo to send">
      <div class="pframe">
        <img src={pending.url} alt="To send" />
        {#if pending.src}
          <button type="button" class="pedit" onclick={() => (photoInEdit = true)}><Icon name="crop" /> Edit</button>
        {/if}
      </div>
      <div class="pcap">
        <span class="pinfo">{previewInfo(pending.img)}</span>
        <button type="button" class="icon-btn" aria-label="Cancel" title="Cancel" onclick={cancelPending}><Icon name="close" /></button>
        <button bind:this={sendBtn} type="button" class="icon-btn solid" aria-label="Send" title="Send" disabled={st !== 'connected'} onclick={sendPending}><Icon name="send" /></button>
      </div>
    </div>
  {/if}

  {#if replyTo}
    <div class="bar">
      <QuoteBox name={`Replying to ${quoteName(replyTo)}`} kind={replyTo.kind} text={replyTo.snippet} />
      <button type="button" class="icon-btn" aria-label="Cancel reply" onclick={() => (replyTo = null)}><Icon name="close" /></button>
    </div>
  {/if}

  {#if recording}
    <div class="composer rec" role="status">
      <span class="dot-rec" aria-hidden="true"></span>
      <span class="rectime">Recording {fmtDur(recSeconds)}</span>
      <button type="button" class="icon-btn" aria-label="Cancel recording" onclick={() => stopRecording(false)}><Icon name="trash" /></button>
      <button type="button" class="icon-btn solid" aria-label="Send voice message" onclick={() => stopRecording(true)}><Icon name="send" /></button>
    </div>
  {:else if !pending}
    <!-- Hidden while a photo waits in the preview. The same bar as the normal chat's: +, the message box with the photo button in it, mic or send. -->
    <form class="composer" onsubmit={send}>
      <input
        bind:this={fileInput}
        type="file"
        multiple
        hidden
        onchange={(e) => {
          const files = [...(e.currentTarget.files ?? [])];
          e.currentTarget.value = '';
          if (files.length) void takeFiles(files);
        }}
      />
      <!-- The photo button's own picker: photos and videos only, so Android
           opens its photo grid at once instead of asking "where from". -->
      <input
        bind:this={photoInput}
        type="file"
        accept="image/*,video/*"
        multiple
        hidden
        onchange={(e) => {
          const files = [...(e.currentTarget.files ?? [])];
          e.currentTarget.value = '';
          if (files.length) void takeFiles(files);
        }}
      />
      <!-- Only files can be attached here, so + opens the file picker itself (no menu with one entry). -->
      <button
        type="button"
        class="icon-btn"
        aria-label="Attach a file"
        title="Photo, video, audio or file (up to 25 MB)"
        disabled={st !== 'connected' || preparing > 0}
        onclick={() => fileInput?.click()}>{#if preparing}…{:else}<Icon name="attach" />{/if}</button>
      <!-- The photo shortcut sits inside the message box, at its right edge,
           only while the box is empty; the text is kept clear of it. -->
      <span class="boxwrap" class:hasphoto={!draft.trim()}>
        <textarea
          bind:this={box}
          bind:value={draft}
          rows="1"
          placeholder={st === 'connected' ? 'P2P message' : 'Not connected yet'}
          onkeydown={onKey}
          aria-label="P2P message"
          disabled={st !== 'connected'}
        ></textarea>
        {#if !draft.trim()}
          <button
            type="button"
            class="photobtn"
            aria-label="Photo or video"
            title="Photo or video"
            disabled={st !== 'connected' || preparing > 0}
            onclick={() => photoInput?.click()}><Icon name="photos" /></button>
        {/if}
      </span>
      {#if !draft.trim() && recordingSupported()}
        <button type="button" class="icon-btn solid" aria-label="Record voice message" disabled={st !== 'connected'} onclick={startRecording}><Icon name="mic" /></button>
      {:else}
        <!-- Tapping Send must not take the focus from the message box: on a
             phone that would close the keyboard after every message. -->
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

{#if photoInEdit && pending?.src}
  <PhotoEditor src={pending.src} initial={pending.steps} onDone={photoEdited} onCancel={() => (photoInEdit = false)} />
{/if}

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
  /* The list, its rows and bubbles: as in the normal chat (ChatView). */
  .log {
    flex: 1;
    min-height: 120px;
    overflow-y: auto;
    overflow-x: hidden;
    /* Dragged past its end, the list bounces by itself: the page behind it stays put. */
    overscroll-behavior: contain;
    list-style: none;
    margin: 0 calc(-1 * var(--pane-x, 0px)) 0 0;
    padding: 4px var(--pane-x, 0px) 4px 0;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .log li {
    display: flex;
    position: relative;
  }
  .log li.out {
    justify-content: flex-end;
  }
  /* Bubble (the time and tick inside it), then the reactions, then the menu when open. */
  .wrap {
    display: flex;
    flex-direction: column;
    align-items: stretch;
    gap: 2px;
    max-width: min(85%, 620px);
    min-width: 0;
  }
  .bubble {
    position: relative;
    z-index: 1;
    background: var(--in);
    border-radius: var(--radius);
    padding: 6px 10px;
    display: flex;
    flex-direction: column;
    gap: 4px;
    transition: box-shadow 0.3s, transform 0.18s ease;
    /* The reply swipe moves the bubble; --sw is set while dragging. */
    transform: translateX(var(--sw, 0px));
    touch-action: pan-y;
  }
  .out .bubble {
    background: var(--out);
  }
  .log li.swiping .bubble {
    transition: box-shadow 0.3s;
    will-change: transform;
  }
  .log li.swiping {
    user-select: none;
    -webkit-user-select: none;
  }
  .swipe-hint {
    position: absolute;
    top: 0;
    bottom: 0;
    left: 0;
    display: flex;
    align-items: center;
    padding: 0 14px;
    color: var(--muted);
    opacity: 0.6;
    pointer-events: none;
    transition: opacity 0.12s ease, transform 0.12s ease;
  }
  .swipe-hint.armed {
    opacity: 1;
    transform: scale(1.15);
    color: var(--accent-text);
  }
  /* A message of only emoji (drawn large): no bubble behind it. The little
     room below is for the reactions, which sit over the bubble's lower edge. */
  .bubble.bare {
    background: none;
    padding: 0 2px 4px;
  }
  /* The message a quote was tapped on. */
  .bubble.flash {
    box-shadow: 0 0 0 2px var(--accent);
  }
  .text {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  /* Options button: right beside the bubble, vertically centred on it (left
     of mine, right of theirs). Right-click (mouse) or long-press (touch)
     opens a bubble's menu, so it only shows for the keyboard (Tab onto it). */
  .more {
    background: none;
    color: var(--muted);
    font-size: 0.9rem;
    line-height: 1;
    position: absolute;
    top: 50%;
    transform: translateY(-50%);
    left: 100%;
    padding: 8px 4px;
    opacity: 1;
    transition: opacity 0.15s ease;
  }
  .out .more {
    left: auto;
    right: 100%;
  }
  .more:not(:focus-visible):not(.open) {
    opacity: 0;
    pointer-events: none;
  }

  /* A photo, audio or file in a bubble. */
  .bubble.media {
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
  /* The time and tick, inside the bubble at the end of its last line (as in the normal chat, ChatView). */
  .meta {
    float: right;
    display: inline-flex;
    align-items: center;
    gap: 4px;
    margin: 0.55em 0 -0.2em 12px;
    font-size: 0.7rem;
    line-height: 1.3;
    white-space: nowrap;
    color: var(--muted);
    user-select: none;
    -webkit-user-select: none;
  }
  .text :global(.md + .meta) {
    margin-top: 2px;
  }
  /* No text to stand in (a file, a voice message): a line of its own, at the right. */
  .metarow {
    align-self: flex-end;
    display: flex;
  }
  .metarow .meta {
    float: none;
    margin: 0;
  }
  .bubble.bare .metarow {
    align-self: flex-start;
    padding: 0 2px;
  }
  .out .bubble.bare .metarow {
    align-self: flex-end;
  }
  /* Under a big emoji the reactions stand below its time, not over it. */
  .bubble.bare + :global(.reacts) {
    margin-top: 0;
  }
  .meta :global(svg) {
    font-size: 0.72rem;
  }
  /* A photo or video by itself: no bubble around it. */
  .log li .bubble.nobub {
    background: none;
    padding: 0;
  }
  .tick {
    display: inline-flex;
  }
  .empty {
    margin-block: auto; /* centred in the empty chat, not stuck at the top */
    color: var(--muted);
    justify-content: center;
    text-align: center;
    padding: 24px 12px;
  }
  @media (pointer: coarse) {
    /* A long press opens the message menu (Copy is in it). iPhone and iPad have no
       contextmenu event to cancel, so without this Safari's own long press runs next
       to the menu: a word selected under the finger, the sheet of a photo or a link.
       A mouse (pointer: fine) keeps selecting text as in any page. */
    .log li {
      -webkit-touch-callout: none;
      user-select: none;
      -webkit-user-select: none;
    }
  }

  /* The photo about to be sent: the picture on a dark frame, then a line of details with Cancel and Send. */
  .preview {
    gap: 8px;
    padding: 10px;
  }
  .pframe {
    position: relative;
    display: flex;
    justify-content: center;
    background: var(--bg);
    border-radius: var(--radius-ctl);
    overflow: hidden;
  }
  /* "Edit" over a corner of the photo that waits to be sent. */
  .pedit {
    position: absolute;
    right: 6px;
    bottom: 6px;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 6px 10px;
    font-size: 0.85rem;
    background: rgb(0 0 0 / 0.7);
    color: #fff;
    border: 1px solid rgb(255 255 255 / 0.3);
  }
  .pframe img {
    display: block;
    max-width: 100%;
    max-height: min(45vh, 420px);
    object-fit: contain;
  }
  .pcap {
    display: flex;
    align-items: center;
    gap: 4px;
    padding-left: 4px;
  }
  .pinfo {
    flex: 1;
    min-width: 0;
    font-size: 0.72rem;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
  }
  /* The quote of the message being replied to, over the message box. */
  .bar {
    display: flex;
    gap: 8px;
    align-items: center;
  }

  /* The message bar: as in the normal chat. */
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
  /* The message box and the photo button laid over its right edge. */
  .boxwrap {
    position: relative;
    display: flex;
    flex: 1;
    min-width: 0;
  }
  .boxwrap.hasphoto textarea {
    padding-right: 40px;
  }
  /* Bottom right: level with the one line of an empty box, and with the last line if it has grown. */
  .photobtn {
    position: absolute;
    right: 5px;
    bottom: 5px;
    width: 32px;
    height: 32px;
    padding: 0;
    display: grid;
    place-items: center;
    border: 0;
    border-radius: 50%;
    background: none;
    color: var(--muted);
    font-size: 1.05rem;
    line-height: 1;
  }
  .photobtn:not(:disabled):hover {
    color: var(--text);
  }
</style>
