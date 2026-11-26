<script lang="ts">
  // Full-screen photo viewer. Opens fitted to the screen; double-tap /
  // double-click (or the zoom button) shows full size, then drag/scroll to
  // pan. Tap the dark area, the X, or press Esc to close.
  import { onMount, tick } from 'svelte';
  import Icon from './Icon.svelte';
  import { trapFocus } from '../lib/focus.ts';

  let { url, mime, onClose }: { url: string; mime: string; onClose: () => void } = $props();

  let zoom = $state(false);
  let stage: HTMLDivElement | undefined = $state();
  let img: HTMLImageElement | undefined = $state();
  let closeBtn: HTMLButtonElement | undefined = $state();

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

<div class="ov" role="dialog" aria-modal="true" aria-label="Photo" use:trapFocus>
  <div class="bar">
    <a class="icon-btn" href={url} download={fileName} aria-label="Save photo"><Icon name="download" /></a>
    <button type="button" class="icon-btn" aria-label={zoom ? 'Fit to screen' : 'Full size'} onclick={() => toggle()}>
      <Icon name={zoom ? 'zoom-out' : 'zoom-in'} />
    </button>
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
    onpointerdown={down}
    onpointermove={move}
    onpointerup={up}
    onpointerleave={up}
  >
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
    <img bind:this={img} src={url} alt="" draggable="false" ondblclick={toggle} />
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
  .stage {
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
  .zoom img {
    max-width: none;
    max-height: none;
    cursor: zoom-out;
  }
</style>
