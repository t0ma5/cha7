<script lang="ts">
  // Full-screen photo editor, before a photo is sent: Crop (free or square),
  // Rotate, and Hide (rectangles filled black, or pixelated in big blocks).
  // Works on one canvas at the photo's working size (lib/photoedit.ts), from
  // the picked file; Done encodes it the way every photo is encoded.
  // `avatar`: the same editor for a profile photo. Only a square crop (always
  // on) and Rotate; Done hands back the small square picture (`onAvatar`).
  import { onDestroy, onMount } from 'svelte';
  import Icon from './Icon.svelte';
  import { trapFocus } from '../lib/focus.ts';
  import { holdReload } from '../lib/update.svelte.ts';
  import { decodeToCanvas, encodeAvatar, encodeCanvas, freeCanvas, type PreparedImage } from '../lib/media.ts';
  import {
    MIN_CROP, MIN_HIDE, applyStep, cropOk, dragRect, inRect, moveRect, renderSteps, startCrop,
    type EditStep, type HideMode, type Rect,
  } from '../lib/photoedit.ts';

  let {
    src,
    initial = [],
    avatar = false,
    onDone,
    onAvatar,
    onCancel,
  }: {
    /** The picture to edit: the picked file. */
    src: Blob;
    /** Steps from an earlier visit to the editor: they can be undone like new ones. */
    initial?: EditStep[];
    /** A profile photo is being made: a square part of the picture, nothing else. */
    avatar?: boolean;
    /** The edited photo, encoded, and the steps that made it. */
    onDone?: (p: PreparedImage, steps: EditStep[]) => void;
    /** `avatar`: the square part, encoded as a profile photo (base64url). */
    onAvatar?: (img: string) => void;
    onCancel: () => void;
  } = $props();

  /** The decoded photo, untouched: what Undo and Reset draw from. */
  let base: HTMLCanvasElement | null = null;
  /** The canvas on screen: the photo with every step so far. */
  let view: HTMLCanvasElement | undefined = $state();
  let overlay: SVGSVGElement | undefined = $state();
  let dims = $state({ w: 1, h: 1 });
  /** The room the picture has on screen (the stage, measured), and the size it is shown at: never larger than it is. */
  let stageW = $state(0);
  let stageH = $state(0);
  const shown = $derived.by(() => {
    const s = Math.min(1, Math.max(0, stageW - 16) / dims.w, Math.max(0, stageH - 8) / dims.h);
    return { w: Math.max(1, Math.floor(dims.w * s)), h: Math.max(1, Math.floor(dims.h * s)) };
  });
  let ready = $state(false);
  let busy = $state(false);
  let error = $state('');

  // Read once: the editor is opened anew for every photo.
  // svelte-ignore state_referenced_locally
  let steps = $state.raw<EditStep[]>(initial);
  /** Something was done (or undone) in this visit. */
  let changed = false;
  // svelte-ignore state_referenced_locally
  let tool = $state<'crop' | 'hide' | null>(avatar ? 'crop' : null);
  // svelte-ignore state_referenced_locally
  let square = $state(avatar);
  let hideMode = $state<HideMode>('black');
  /** Crop: the part that stays. */
  let sel = $state.raw<Rect | null>(null);
  /** Hide: the rectangle being drawn. */
  let draft = $state.raw<Rect | null>(null);

  onMount(async () => {
    try {
      base = await decodeToCanvas(src);
      if (!view) return;
      renderSteps(base, view, steps);
      dims = { w: view.width, h: view.height };
      if (avatar) sel = startCrop(dims.w, dims.h, true);
      ready = true;
    } catch (e) {
      error = e instanceof Error ? e.message : "Can't read that image.";
    }
  });
  // An edit in the making: no automatic update reload while the editor is open.
  onDestroy(holdReload('photo editor'));
  onDestroy(() => {
    if (base) freeCanvas(base);
    base = null;
    if (view) freeCanvas(view);
  });

  function redraw() {
    if (!base || !view) return;
    renderSteps(base, view, steps);
    dims = { w: view.width, h: view.height };
  }
  function push(s: EditStep) {
    if (!view) return;
    applyStep(view, s);
    steps = [...steps, s];
    changed = true;
    dims = { w: view.width, h: view.height };
  }
  function undo() {
    if (!steps.length || busy) return;
    steps = steps.slice(0, -1);
    changed = true;
    redraw();
    if (tool === 'crop') sel = startCrop(dims.w, dims.h, square);
  }
  function reset() {
    if (busy) return;
    changed ||= steps.length > 0;
    steps = [];
    tool = avatar ? 'crop' : null;
    sel = draft = null;
    redraw();
    if (avatar) sel = startCrop(dims.w, dims.h, true);
  }
  function rotate() {
    if (busy || !ready) return;
    push({ t: 'rot' });
    if (tool === 'crop') sel = startCrop(dims.w, dims.h, square);
  }
  function pick(t: 'crop' | 'hide') {
    tool = tool === t ? null : t;
    draft = null;
    sel = tool === 'crop' ? startCrop(dims.w, dims.h, square) : null;
  }
  function setSquare(on: boolean) {
    square = on;
    sel = startCrop(dims.w, dims.h, on);
  }
  const canCrop = $derived(cropOk(sel, dims.w, dims.h));
  function applyCrop() {
    if (!cropOk(sel, dims.w, dims.h)) return;
    push({ t: 'crop', r: sel });
    tool = null;
    sel = null;
  }

  // ---------- Drawing with a finger or the mouse ----------
  let drag: { id: number; x: number; y: number; move: Rect | null } | null = null;
  /** A pointer's place in picture pixels. */
  function at(e: PointerEvent): { x: number; y: number } {
    const b = overlay!.getBoundingClientRect();
    return { x: ((e.clientX - b.left) / Math.max(1, b.width)) * dims.w, y: ((e.clientY - b.top) / Math.max(1, b.height)) * dims.h };
  }
  function down(e: PointerEvent) {
    if (!tool || !ready || busy || drag || (e.pointerType === 'mouse' && e.button !== 0)) return;
    e.preventDefault();
    const p = at(e);
    // Crop: a drag that starts inside the selection moves it; outside, it draws a new one.
    drag = { id: e.pointerId, x: p.x, y: p.y, move: tool === 'crop' && sel && !(sel.w === dims.w && sel.h === dims.h) && inRect(sel, p.x, p.y) ? sel : null };
    overlay?.setPointerCapture(e.pointerId);
  }
  function move(e: PointerEvent) {
    if (!drag || drag.id !== e.pointerId) return;
    const p = at(e);
    if (tool === 'crop') sel = drag.move ? moveRect(drag.move, p.x - drag.x, p.y - drag.y, dims.w, dims.h) : dragRect(drag.x, drag.y, p.x, p.y, dims.w, dims.h, square);
    else draft = dragRect(drag.x, drag.y, p.x, p.y, dims.w, dims.h);
  }
  function up(e: PointerEvent) {
    if (!drag || drag.id !== e.pointerId) return;
    drag = null;
    if (tool === 'hide') {
      const r = draft;
      draft = null;
      if (r && r.w >= MIN_HIDE && r.h >= MIN_HIDE) push({ t: 'hide', r, mode: hideMode });
    } else if (tool === 'crop' && sel && (sel.w < 2 || sel.h < 2)) {
      // A tap, not a drag: back to the starting selection.
      sel = startCrop(dims.w, dims.h, square);
    }
  }
  function cancelDrag() {
    drag = null;
    draft = null;
  }

  async function done() {
    if (busy || !view || !ready) return;
    if (avatar) return doneAvatar();
    if (!changed) return onCancel(); // nothing changed: the photo stays as it is
    busy = true;
    error = '';
    try {
      onDone?.(await encodeCanvas(view), steps);
    } catch (e) {
      error = e instanceof Error ? e.message : "Can't encode that image.";
      busy = false;
    }
  }

  /** A profile photo: the square inside the frame, made small (lib/media.ts `encodeAvatar`). */
  async function doneAvatar() {
    if (!view) return;
    const r = sel && sel.w >= MIN_CROP && sel.h >= MIN_CROP ? sel : startCrop(dims.w, dims.h, true);
    busy = true;
    error = '';
    try {
      onAvatar?.(await encodeAvatar(view, r));
    } catch (e) {
      error = e instanceof Error ? e.message : "Can't use that picture.";
      busy = false;
    }
  }

  function onKey(e: KeyboardEvent) {
    // Keys stay in the editor (the chat behind it has shortcuts of its own).
    e.stopPropagation();
    if (e.key === 'Escape') {
      e.preventDefault();
      if (tool && !avatar) pick(tool);
      else onCancel();
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      undo();
    }
  }

  /** The crop selection with everything outside it dimmed (one path, even-odd). */
  const dimPath = $derived(sel ? `M0 0H${dims.w}V${dims.h}H0ZM${sel.x} ${sel.y}h${sel.w}v${sel.h}h${-sel.w}Z` : '');
  /** Lines of the overlay keep about the same thickness on screen whatever the picture's size. */
  const line = $derived(Math.max(2, Math.round(Math.max(dims.w, dims.h) / 300)));
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<div class="ov" role="dialog" aria-modal="true" aria-label={avatar ? 'Profile photo' : 'Edit photo'} tabindex="-1" use:trapFocus onkeydown={onKey}>
  <div class="bar">
    <button type="button" class="ghost" onclick={onCancel} disabled={busy}>Cancel</button>
    <span class="gap"></span>
    <button type="button" class="icon-btn" aria-label="Undo the last step" title="Undo" disabled={!steps.length || busy} onclick={undo}><Icon name="undo" /></button>
    <button type="button" class="ghost" disabled={!steps.length || busy} onclick={reset}>Reset</button>
    <button type="button" class="done" disabled={busy || !ready} onclick={done}>{busy ? 'Saving…' : avatar ? 'Use photo' : 'Done'}</button>
  </div>

  <div class="stage" class:drawing={!!tool} bind:clientWidth={stageW} bind:clientHeight={stageH}>
    <!-- The picture and, exactly over it, the layer that is drawn on. Sized here (through the CSSOM: the CSP allows that). -->
    <div class="fit" class:hidden={!ready} style:width="{shown.w}px" style:height="{shown.h}px">
      <canvas bind:this={view}></canvas>
      {#if ready}
        <!-- svelte-ignore a11y_no_static_element_interactions -->
        <svg
          bind:this={overlay}
          class="over"
          class:on={!!tool}
          viewBox="0 0 {dims.w} {dims.h}"
          preserveAspectRatio="none"
          aria-hidden="true"
          onpointerdown={down}
          onpointermove={move}
          onpointerup={up}
          onpointercancel={cancelDrag}
        >
          {#if tool === 'crop' && sel}
            <path d={dimPath} fill="#000" fill-opacity="0.55" fill-rule="evenodd" />
            <rect x={sel.x} y={sel.y} width={sel.w} height={sel.h} fill="none" stroke="#fff" stroke-width={line} />
            <!-- A profile photo is shown round: the circle is what will be seen of the square. -->
            {#if avatar}<circle cx={sel.x + sel.w / 2} cy={sel.y + sel.h / 2} r={Math.min(sel.w, sel.h) / 2} fill="none" stroke="#fff" stroke-opacity="0.7" stroke-width={line} />{/if}
          {/if}
          {#if draft}
            <rect x={draft.x} y={draft.y} width={draft.w} height={draft.h} fill="#000" fill-opacity={hideMode === 'black' ? 1 : 0.5} stroke="#fff" stroke-width={line} />
          {/if}
        </svg>
      {/if}
    </div>
    {#if !ready && !error}<p class="wait">Opening…</p>{/if}
  </div>

  <div class="foot">
    {#if error}<p class="error" role="alert"><Icon name="warn" /> {error}</p>{/if}
    {#if avatar}
      <p class="tip">Drag over the part to use, or drag inside the frame to move it. It is shown round, and small.</p>
    {:else if tool === 'crop'}
      <div class="opts">
        <div class="seg">
          <button type="button" aria-pressed={!square} onclick={() => setSquare(false)}>Free</button>
          <button type="button" aria-pressed={square} onclick={() => setSquare(true)}>Square</button>
        </div>
        <button type="button" disabled={!canCrop || busy} onclick={applyCrop}><Icon name="check" /> Crop</button>
      </div>
      <p class="tip">Drag over the part to keep. Drag inside the frame to move it.</p>
    {:else if tool === 'hide'}
      <div class="opts">
        <div class="seg">
          <button type="button" aria-pressed={hideMode === 'black'} onclick={() => (hideMode = 'black')}><Icon name="hide-box" /> Black box</button>
          <button type="button" aria-pressed={hideMode === 'pixel'} onclick={() => (hideMode = 'pixel')}><Icon name="pixelate" /> Pixelate</button>
        </div>
      </div>
      <p class="tip">
        Drag over what to hide: a face, a name, a number.
        {hideMode === 'black' ? 'A black box is the safest: nothing of what is under it is sent.' : 'Pixelate uses big blocks. For anything that matters, use the black box: it keeps nothing.'}
      </p>
    {/if}
    <div class="tools">
      {#if !avatar}<button type="button" class="tool" aria-pressed={tool === 'crop'} disabled={!ready || busy} onclick={() => pick('crop')}><Icon name="crop" /> Crop</button>{/if}
      <button type="button" class="tool" disabled={!ready || busy} onclick={rotate}><Icon name="retry" /> Rotate</button>
      {#if !avatar}<button type="button" class="tool" aria-pressed={tool === 'hide'} disabled={!ready || busy} onclick={() => pick('hide')}><Icon name="eye-slash" /> Hide</button>{/if}
    </div>
  </div>
</div>

<style>
  .ov {
    position: fixed;
    inset: 0;
    z-index: 60;
    display: flex;
    flex-direction: column;
    background: #000;
    color: #fff;
  }
  .bar {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: max(8px, env(safe-area-inset-top)) max(10px, env(safe-area-inset-right)) 8px max(10px, env(safe-area-inset-left));
  }
  .gap {
    flex: 1;
  }
  .bar .ghost,
  .bar .icon-btn {
    color: #fff;
    border-color: rgba(255, 255, 255, 0.25);
    background: rgba(255, 255, 255, 0.08);
  }
  .done {
    font-weight: 700;
  }
  .stage {
    flex: 1;
    min-height: 0;
    min-width: 0;
    display: grid;
    grid-template: minmax(0, 1fr) / minmax(0, 1fr);
    place-items: center;
    overflow: hidden;
  }
  .fit {
    grid-area: 1 / 1;
    position: relative;
  }
  .fit.hidden {
    visibility: hidden;
  }
  canvas {
    display: block;
    width: 100%;
    height: 100%;
  }
  .over {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    pointer-events: none;
  }
  .over.on {
    pointer-events: auto;
    cursor: crosshair;
    /* A finger draws here: it doesn't scroll or zoom the page. */
    touch-action: none;
  }
  .stage.drawing {
    user-select: none;
    -webkit-user-select: none;
  }
  .wait {
    grid-area: 1 / 1;
    color: rgba(255, 255, 255, 0.7);
  }
  .foot {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 8px max(10px, env(safe-area-inset-right)) max(10px, env(safe-area-inset-bottom)) max(10px, env(safe-area-inset-left));
    background: var(--panel);
    color: var(--text);
  }
  .foot p {
    margin: 0;
  }
  .tip {
    font-size: 0.8rem;
    color: var(--muted);
    line-height: 1.35;
  }
  .opts {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .tools {
    display: flex;
    gap: 6px;
  }
  .tool {
    flex: 1;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    background: var(--panel-2);
    color: var(--text);
    border: 1px solid var(--border);
    font-weight: 600;
    padding: 10px 6px;
  }
  .tool[aria-pressed='true'] {
    border-color: var(--green);
    color: var(--accent-text);
  }
</style>
