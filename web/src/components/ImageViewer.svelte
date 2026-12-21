<script lang="ts">
  // Full-screen photo viewer. Opens fitted to the screen; double-tap /
  // double-click (or the zoom button) shows full size, then drag/scroll to
  // pan. Tap the dark area, the X, or press Esc to close.
  // A photo of an album: the arrows (buttons, or the arrow keys) and a swipe
  // left / right go to the album's other photos (`onPrev` / `onNext`).
  // Under the photo's bottom right corner: when it was sent and, for mine,
  // its ticks (`time`, `status`): in the chat a photo shows neither.
  // The bar: delete for me (`onDelete`), full size, save, close.
  import { onMount, tick } from 'svelte';
  import Icon from './Icon.svelte';
  import { trapFocus } from '../lib/focus.ts';

  let {
    url,
    mime,
    onClose,
    onPrev,
    onNext,
    position = '',
    time = '',
    status = null,
    onDelete,
  }: {
    /** Set when the photo's message can be deleted for me from here. */
    onDelete?: () => void;
    /** When the photo was sent ("21:07", or with the day). */
    time?: string;
    /** My photo's status: the icon, whether it is "read", and what it says. */
    status?: { icon: 'check' | 'check-double' | 'clock' | 'warn'; read: boolean; label: string } | null;
    url: string;
    mime: string;
    onClose: () => void;
    /** Set when there is a photo before / after this one in its album. */
    onPrev?: () => void;
    onNext?: () => void;
    /** "2 / 5" for a photo of an album. */
    position?: string;
  } = $props();

  // Another photo of the album: fitted to the screen again (a writable
  // derived: a tap can zoom, a new url resets it, with no frame in between).
  let zoom = $derived.by(() => {
    void url;
    return false;
  });

  function onKey(e: KeyboardEvent) {
    if (zoom || e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.key === 'ArrowLeft' && onPrev) {
      e.preventDefault();
      onPrev();
    } else if (e.key === 'ArrowRight' && onNext) {
      e.preventDefault();
      onNext();
    }
  }

  // Swipe left / right with a finger (only while fitted to the screen: a full-size photo pans).
  let sw: { id: number; x: number; y: number } | null = null;
  function swipeDown(e: PointerEvent) {
    sw = !zoom && e.pointerType !== 'mouse' && e.isPrimary ? { id: e.pointerId, x: e.clientX, y: e.clientY } : null;
  }
  function swipeUp(e: PointerEvent) {
    const s = sw;
    sw = null;
    if (!s || s.id !== e.pointerId || zoom) return;
    const dx = e.clientX - s.x;
    const dy = e.clientY - s.y;
    if (Math.abs(dx) < 60 || Math.abs(dy) > Math.abs(dx) * 0.6) return;
    if (dx > 0) onPrev?.();
    else onNext?.();
  }
  let stage: HTMLDivElement | undefined = $state();
  let img: HTMLImageElement | undefined = $state();
  let closeBtn: HTMLButtonElement | undefined = $state();
  let cap: HTMLDivElement | undefined = $state();

  /** Puts the time and ticks right under the photo's bottom right corner (the photo is centred, its size is its own). */
  function placeCap() {
    if (!cap || !img || !stage) return;
    const r = img.getBoundingClientRect();
    const s = stage.getBoundingClientRect();
    cap.style.right = `${Math.max(8, s.right - r.right)}px`;
    cap.style.top = `${r.bottom - s.top + 4}px`;
    cap.classList.toggle('placed', r.width > 0);
  }
  $effect(() => {
    void url;
    void zoom;
    if (!stage || !time) return;
    void tick().then(placeCap);
    const ro = new ResizeObserver(placeCap);
    ro.observe(stage);
    if (img) ro.observe(img);
    return () => ro.disconnect();
  });

  const ext = $derived(mime === 'image/jpeg' ? 'jpg' : mime === 'image/png' ? 'png' : mime === 'image/gif' ? 'gif' : 'webp');
  const fileName = $derived(`cha7-photo-${new Date().toISOString().slice(0, 10)}.${ext}`);

  onMount(() => closeBtn?.focus());

  /** Toggles full size, keeping the tapped spot under the finger. */
  async function toggle(e?: MouseEvent) {
    if (!img || !stage) return;
    const r = img.getBoundingClientRect();
    const fx = e ? (e.clientX - r.left) / r.width : 0.5;
    const fy = e ? (e.clientY - r.top) / r.height : 0.5;
    zoom = !zoom;
    await tick();
    if (zoom) {
      stage.scrollLeft = fx * img.naturalWidth - stage.clientWidth / 2;
      stage.scrollTop = fy * img.naturalHeight - stage.clientHeight / 2;
    }
  }

  // Drag to pan with a mouse (touch screens pan by scrolling natively).
  let drag: { x: number; y: number; sl: number; st: number } | null = null;
  function down(e: PointerEvent) {
    if (!zoom || e.pointerType !== 'mouse' || !stage) return;
    drag = { x: e.clientX, y: e.clientY, sl: stage.scrollLeft, st: stage.scrollTop };
  }
  function move(e: PointerEvent) {
    if (!drag || !stage) return;
    stage.scrollLeft = drag.sl - (e.clientX - drag.x);
    stage.scrollTop = drag.st - (e.clientY - drag.y);
  }
  const up = () => (drag = null);
</script>

<svelte:window onkeydown={onKey} />

<div class="ov" role="dialog" aria-modal="true" aria-label="Photo" use:trapFocus>
  <div class="bar">
    {#if position}
      <button type="button" class="icon-btn" aria-label="Previous photo" disabled={!onPrev} onclick={() => onPrev?.()}><Icon name="left" /></button>
      <span class="pos" aria-live="polite">{position}</span>
      <button type="button" class="icon-btn" aria-label="Next photo" disabled={!onNext} onclick={() => onNext?.()}><Icon name="right" /></button>
      <span class="gap"></span>
    {/if}
    {#if onDelete}
      <button type="button" class="icon-btn" aria-label="Delete for me" title="Delete for me" onclick={onDelete}><Icon name="trash" /></button>
    {/if}
    <button type="button" class="icon-btn" aria-label={zoom ? 'Fit to screen' : 'Full size'} onclick={() => toggle()}>
      <Icon name={zoom ? 'zoom-out' : 'zoom-in'} />
    </button>
    <a class="icon-btn" href={url} download={fileName} aria-label="Save photo"><Icon name="download" /></a>
    <button type="button" class="icon-btn" aria-label="Close photo" bind:this={closeBtn} onclick={onClose}>
      <Icon name="close" />
    </button>
  </div>
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
  <div
    class="stage"
    class:zoom
    bind:this={stage}
    onclick={(e) => e.target === stage && onClose()}
    onpointerdown={(e) => (down(e), swipeDown(e))}
    onpointermove={move}
    onpointerup={(e) => (up(), swipeUp(e))}
    onpointercancel={() => (sw = null)}
    onpointerleave={up}
  >
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
    <img bind:this={img} class:room={!!time} src={url} alt="" draggable="false" ondblclick={toggle} onload={placeCap} />
    {#if time && !zoom}
      <div class="cap" bind:this={cap}>
        <span>{time}</span>
        {#if status}<span class="tk" class:read={status.read} class:bad={status.icon === 'warn'} title={status.label}><Icon name={status.icon} label={status.label} /></span>{/if}
      </div>
    {/if}
  </div>
</div>

<style>
  .ov {
    position: fixed;
    inset: 0;
    z-index: 50;
    display: flex;
    flex-direction: column;
    background: rgba(0, 0, 0, 0.95);
  }
  .bar {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
    padding: max(8px, env(safe-area-inset-top)) max(10px, env(safe-area-inset-right)) 8px 10px;
  }
  .bar .icon-btn {
    color: #fff;
    border-color: rgba(255, 255, 255, 0.25);
    background: rgba(0, 0, 0, 0.4);
    text-decoration: none;
  }
  /* Album: "2 / 5" between the arrows, at the left end of the bar. */
  .pos {
    align-self: center;
    color: #fff;
    font-size: 0.85rem;
    font-variant-numeric: tabular-nums;
  }
  .gap {
    flex: 1;
  }
  .stage {
    position: relative;
    flex: 1;
    min-height: 0;
    display: flex;
    overflow: hidden;
    padding: 0 8px max(8px, env(safe-area-inset-bottom));
    touch-action: pinch-zoom;
  }
  .stage.zoom {
    overflow: auto;
    padding: 0;
    cursor: grab;
    touch-action: auto;
  }
  img {
    /* margin:auto centers in both axes and still lets a zoomed image scroll to its edges. */
    margin: auto;
    display: block;
    max-width: 100%;
    max-height: calc(100dvh - 70px);
    width: auto;
    height: auto;
    object-fit: contain;
    cursor: zoom-in;
    user-select: none;
  }
  /* Room under the photo for its time and ticks. */
  img.room {
    max-height: calc(100dvh - 116px);
  }
  .zoom img {
    max-width: none;
    max-height: none;
    cursor: zoom-out;
  }
  /* The time and ticks, under the photo's bottom right corner (placed by placeCap). */
  .cap {
    position: absolute;
    display: flex;
    align-items: center;
    gap: 6px;
    color: rgba(255, 255, 255, 0.8);
    font-size: 0.75rem;
    line-height: 1.2;
    white-space: nowrap;
    visibility: hidden;
    pointer-events: none;
  }
  .cap:global(.placed) {
    visibility: visible;
  }
  .tk {
    display: inline-flex;
  }
  .tk.read {
    color: var(--green);
  }
  .tk.bad {
    color: var(--danger);
  }
</style>
