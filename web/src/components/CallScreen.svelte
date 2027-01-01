<script lang="ts">
  // The voice call on screen (see lib/call.svelte.ts). Lives at the top of the
  // app, not in a chat: a call rings, and goes on, whatever page is open.
  //   ringing        full screen: "NAME is calling", Accept / Decline
  //   calling … on   full screen: name, state or timer, Mute, Camera, Speaker,
  //                  End; the back arrow folds it to a bar above the app
  // Once connected, each side can turn its camera on: their video is shown
  // large, mine small in a corner. The folded bar shows no video.
  // On a computer a small button in the top corner shares the screen in
  // place of the camera; the other side sees it whole, marked "Screen".
  // It also holds the <audio> element the other side is heard through.
  import type { Chats } from '../lib/chats.svelte.ts';
  import { displayName } from '../lib/chats.svelte.ts';
  import { fmtDur } from '../lib/media.ts';
  import { trapFocus } from '../lib/focus.ts';
  import { screenSupported } from '../lib/call.svelte.ts';
  import {
    DARK_EVERY_MS,
    DARK_H,
    DARK_W,
    LIGHT_MAX_K,
    LIGHT_MAX_PX,
    LIGHT_MIN_K,
    LIGHT_MIN_PX,
    clampLightK,
    clampLightPx,
    darkStreak,
    kelvinToCss,
    loadLightPrefs,
    meanLuma,
    saveLightPrefs,
    tooDark,
  } from '../lib/ringlight.ts';
  import Icon from './Icon.svelte';

  let { chats }: { chats: Chats } = $props();

  const calls = $derived(chats.calls);
  const call = $derived(calls.call);
  const name = $derived.by(() => {
    const c = call ? chats.contacts.find((x) => x.pub === call.peer) : undefined;
    return c ? displayName(c) : 'Contact';
  });
  const ringing = $derived(call?.state === 'ringing');
  const ipLine = $derived(
    chats.p2p.relayOnly
      ? 'Relay only is on: your IP address stays hidden from them (theirs may not).'
      : "Direct call: you'll both see each other's IP address.",
  );

  // ---------- The other side's audio ----------

  let audio: HTMLAudioElement | undefined = $state();
  $effect(() => {
    if (!audio) return;
    audio.srcObject = calls.remote;
    // Starting or accepting the call was the tap browsers want before they play sound.
    if (calls.remote) void audio.play().catch(() => {});
  });

  // ---------- Video (their camera large, mine small; both silent: the sound is the <audio> element) ----------

  let theirs: HTMLVideoElement | undefined = $state();
  let mine: HTMLVideoElement | undefined = $state();
  $effect(() => {
    if (!theirs) return;
    theirs.srcObject = calls.video;
    if (calls.video) void theirs.play().catch(() => {});
  });
  $effect(() => {
    if (!mine) return;
    mine.srcObject = calls.preview;
    if (calls.preview) void mine.play().catch(() => {});
  });
  const hasVideo = $derived(!!calls.video || !!calls.preview);
  /** Sharing a screen is offered on computers only, once the call can carry video. */
  const canShare = screenSupported();
  const shareOk = $derived(canShare && calls.canVideo && (call?.state === 'connected' || call?.state === 'reconnecting'));

  // ---------- On a computer ----------
  // A mouse and a window with room: with a camera on, the name and the time go up into the row of
  // the back arrow, so the video gets their height. Phones, tablets and narrow windows keep them below it.

  const wideMq = matchMedia('(min-width: 700px) and (hover: hover) and (pointer: fine)');
  let wide = $state(wideMq.matches);
  $effect(() => {
    const on = () => (wide = wideMq.matches);
    wideMq.addEventListener('change', on);
    return () => wideMq.removeEventListener('change', on);
  });
  const desk = $derived(wide && hasVideo);

  /** On a computer the dialog itself takes the focus, not its first button: no focus ring until Tab is used. */
  function quietFocus(node: HTMLElement) {
    if (wide) node.focus({ preventScroll: true });
  }

  let stage: HTMLDivElement | undefined = $state();
  /** The video fills the whole screen (Esc, the button or a double-click ends it). */
  let full = $state(false);
  const canFull = $derived(wide && document.fullscreenEnabled);
  function toggleFull() {
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    else void stage?.requestFullscreen().catch(() => {});
  }
  function stageDbl(e: MouseEvent) {
    if (canFull && (calls.video || full) && !(e.target as Element).closest('button')) toggleFull();
  }

  // ---------- Timer ----------

  let now = $state(Date.now());
  $effect(() => {
    if (!call?.since) return;
    now = Date.now();
    const t = setInterval(() => (now = Date.now()), 500);
    return () => clearInterval(t);
  });
  const status = $derived(
    !call
      ? ''
      : call.state === 'calling'
        ? 'Calling…'
        : call.state === 'connecting'
          ? 'Connecting…'
          : call.state === 'reconnecting'
            ? 'Reconnecting…'
            : fmtDur(Math.max(0, (now - call.since) / 1000)),
  );

  // ---------- Speaker (only where the browser can choose the output) ----------

  const canPick = typeof HTMLMediaElement !== 'undefined' && 'setSinkId' in HTMLMediaElement.prototype;
  /** The outputs to switch between; the one in use first. Fewer than two: no button. */
  let outs = $state<MediaDeviceInfo[]>([]);
  let outAt = $state(0);

  async function loadOuts() {
    try {
      const all = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audiooutput');
      // "default" and "communications" repeat a real device: the real ones are the list.
      const real = all.filter((d) => d.deviceId !== 'default' && d.deviceId !== 'communications' && d.deviceId !== '');
      const def = all.find((d) => d.deviceId === 'default');
      const first = real.findIndex((d) => d.groupId === def?.groupId);
      if (first > 0) real.unshift(...real.splice(first, 1));
      outs = real.length > 1 ? real : [];
      outAt = 0;
    } catch {
      outs = [];
    }
  }

  // The names of the outputs are only readable once the microphone is allowed: so, when the call is on.
  const on = $derived(call?.state === 'connected');
  $effect(() => {
    if (!canPick) return;
    if (on) void loadOuts();
    else if (!call) {
      outs = [];
      void audio?.setSinkId('').catch(() => {}); // the next call starts on the usual output
    }
  });

  async function nextOut() {
    const i = (outAt + 1) % outs.length;
    try {
      await audio?.setSinkId(outs[i].deviceId);
      outAt = i;
    } catch {
      calls.error = "Couldn't switch the speaker.";
    }
  }

  // ---------- Folding, keys ----------

  const folded = $derived(!!call && !ringing && calls.small);

  // The bar sits above the app: the app (and the P2P panel on phones) makes room through --callbar.
  $effect(() => {
    document.documentElement.style.setProperty('--callbar', folded ? '46px' : '0px');
    return () => document.documentElement.style.removeProperty('--callbar');
  });

  // ---------- Light: a frame of plain colour around the call screen that lights my face (lib/ringlight.ts) ----------
  // Only on this screen, nothing is sent. It starts off in every call; brightness and warmth are kept on this device.

  const saved = loadLightPrefs();
  let light = $state(false);
  let lightPx = $state(saved.px);
  let lightK = $state(saved.k);
  let panel = $state(false);
  let moreBtn: HTMLButtonElement | undefined = $state();
  let panelEl: HTMLDivElement | undefined = $state();
  let lightCtl: HTMLSpanElement | undefined = $state();
  let frame: HTMLDivElement | undefined = $state();

  /** The light is offered only while my camera is on in a running call (not for a shared screen: there is no face to light). */
  const lightOk = $derived(!!calls.preview && !calls.sharing && (call?.state === 'connected' || call?.state === 'reconnecting'));
  const lit = $derived(light && lightOk);

  // Camera off or call over: the light goes off and stays off. Folded to the bar: the settings close.
  $effect(() => {
    if (!lightOk) light = false;
    if (!lightOk || folded) panel = false;
  });

  function openPanel() {
    light = true; // the sliders are set by looking at the light
    panel = true;
  }
  function closePanel(refocus = false) {
    panel = false;
    if (refocus) moreBtn?.focus();
  }
  // Opened: the first slider has the focus (keyboard). A tap anywhere else closes it.
  $effect(() => {
    if (!panel || !panelEl) return;
    panelEl.querySelector('input')?.focus();
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node | null;
      if (t && (panelEl?.contains(t) || lightCtl?.contains(t))) return;
      panel = false;
    };
    addEventListener('pointerdown', onDown, true);
    return () => removeEventListener('pointerdown', onDown, true);
  });

  // A long press on the Light button (touch, pen) opens the settings; the tap that ends it doesn't toggle.
  const HOLD_MS = 500;
  let holdTimer: ReturnType<typeof setTimeout> | undefined;
  let held = false;
  function holdStart(e: PointerEvent) {
    held = false;
    clearTimeout(holdTimer);
    if (e.pointerType === 'mouse') return;
    holdTimer = setTimeout(() => {
      held = true;
      openPanel();
    }, HOLD_MS);
  }
  const holdEnd = () => clearTimeout(holdTimer);
  function lightTap() {
    if (held) return void (held = false);
    light = !light;
  }
  $effect(() => () => clearTimeout(holdTimer));

  // A mouse: the light is dimmed around the pointer, so what is under it doesn't blind.
  $effect(() => {
    const el = frame;
    if (!el) return;
    const onMove = (e: PointerEvent) => {
      if (e.pointerType !== 'mouse') return;
      el.style.setProperty('--mx', `${e.clientX}px`);
      el.style.setProperty('--my', `${e.clientY}px`);
      el.classList.add('recede');
    };
    const onLeave = () => el.classList.remove('recede');
    addEventListener('pointermove', onMove, { passive: true });
    document.documentElement.addEventListener('pointerleave', onLeave);
    return () => {
      removeEventListener('pointermove', onMove);
      document.documentElement.removeEventListener('pointerleave', onLeave);
    };
  });

  // "Too dark?": with my camera on and the light off, my own picture is measured
  // every 2 s on a tiny canvas. Two dark looks in a row show the hint; it never
  // turns the light on. Not while the light is on, the camera is off or the
  // call is folded to the bar (no picture on screen then).
  let dark = $state(false);
  $effect(() => {
    const v = mine;
    if (!v || !lightOk || light || folded) return;
    const cv = document.createElement('canvas');
    cv.width = DARK_W;
    cv.height = DARK_H;
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    if (!ctx) return;
    let streak = 0;
    const t = setInterval(() => {
      if (document.hidden || v.readyState < 2 || !v.videoWidth) return;
      try {
        ctx.drawImage(v, 0, 0, DARK_W, DARK_H);
        streak = darkStreak(streak, meanLuma(ctx.getImageData(0, 0, DARK_W, DARK_H).data));
      } catch {
        streak = 0; // a picture that can't be read is not called dark
      }
      dark = tooDark(streak);
    }, DARK_EVERY_MS);
    return () => {
      clearInterval(t);
      cv.width = cv.height = 0; // gives the canvas' memory back
      dark = false;
    };
  });

  // Esc closes the light settings if they are open; else it folds the call screen
  // (never ends a call). It doesn't reach the chat underneath.
  $effect(() => {
    if (!call || folded) return;
    const onEsc = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopImmediatePropagation();
      if (panel) return closePanel(true);
      if (!ringing) calls.small = true;
    };
    addEventListener('keydown', onEsc, true);
    return () => removeEventListener('keydown', onEsc, true);
  });
</script>

<audio bind:this={audio} autoplay></audio>

{#if call && ringing}
  <div class="callscreen" role="alertdialog" aria-modal="true" aria-label="{name} is calling" use:trapFocus>
    <div class="card ring">
      <span class="avatar" aria-hidden="true"><Icon name="phone" /></span>
      <div class="who">{name}</div>
      <div class="what">is calling</div>
      <p class="small muted">{ipLine}</p>
      {#if calls.error}<p class="error" role="alert">{calls.error}</p>{/if}
      <div class="answer">
        <button type="button" class="accept" onclick={() => void calls.accept()}><Icon name="phone" /> Accept</button>
        <button type="button" class="decline" onclick={() => calls.decline()}><Icon name="phone-off" /> Decline</button>
      </div>
    </div>
  </div>
{:else if call && folded}
  <div class="callbar" role="status" aria-label="Call with {name}">
    <button type="button" class="open" title="Show the call" onclick={() => (calls.small = false)}>
      <Icon name="phone" /><span class="nm">{name}</span><span class="st">{status}</span>
    </button>
    <button type="button" class="icon-btn" aria-label={call.muted ? 'Unmute' : 'Mute'} aria-pressed={call.muted} onclick={() => calls.toggleMute()}><Icon name={call.muted ? 'mic-off' : 'mic'} /></button>
    <button type="button" class="end" onclick={() => calls.end()}>End</button>
  </div>
{:else if call}
  <div class="callscreen" class:lit role="dialog" aria-modal="true" aria-label="Call with {name}" tabindex="-1" style:--light-px={lit ? `${lightPx}px` : undefined} use:trapFocus use:quietFocus>
    {#if lit}<div bind:this={frame} class="lightframe" style:border-width="{lightPx}px" style:border-color={kelvinToCss(lightK)} aria-hidden="true"></div>{/if}
    <div class="card" class:vid={hasVideo} class:desk>
      <button type="button" class="icon-btn fold" aria-label="Back to the chats (the call goes on)" title="Back to the chats (the call goes on)" onclick={() => (calls.small = true)}><Icon name="back" /></button>
      {#if lightOk || shareOk}
        <!-- Small buttons in the top corner (the row below keeps Mute, Camera, End): share my screen, and the light. With the light on, its settings sit beside it. -->
        <span bind:this={lightCtl} class="lightctl">
          {#if lightOk && light}
            <button bind:this={moreBtn} type="button" class="icon-btn" aria-label="Light settings" title="Brightness and warmth" aria-expanded={panel} onclick={() => (panel ? closePanel() : openPanel())}><Icon name="sliders" /></button>
          {/if}
          {#if lightOk}
            <button
              type="button"
              class="icon-btn lightbtn"
              aria-label="Light"
              aria-pressed={light}
              title="Light: a bright frame around this screen lights your face. Hold for brightness and warmth."
              onclick={lightTap}
              onpointerdown={holdStart}
              onpointerup={holdEnd}
              onpointercancel={holdEnd}
              onpointerleave={holdEnd}
              oncontextmenu={(e) => e.preventDefault()}><Icon name="light" /></button>
          {/if}
          {#if shareOk}
            <button
              type="button"
              class="icon-btn"
              aria-label={calls.sharing ? 'Stop sharing your screen' : 'Share your screen'}
              aria-pressed={calls.sharing}
              title={calls.sharing ? 'Stop sharing your screen' : 'Share your screen (your camera is off meanwhile)'}
              disabled={calls.camBusy}
              onclick={() => void calls.toggleScreen()}><Icon name="screen" /></button>
          {/if}
        </span>
      {/if}
      {#snippet whoLines()}
        <div class="who">{call?.state === 'calling' ? `Calling ${name}…` : name}</div>
        <div class="what" role="status">{call?.state === 'calling' ? 'Waiting for an answer' : status}</div>
      {/snippet}
      {#if desk}<div class="whoTop">{@render whoLines()}</div>{/if}
      {#if hasVideo}
        <!-- svelte-ignore a11y_no_static_element_interactions -->
        <div bind:this={stage} class="stage" class:screen={calls.videoScreen} ondblclick={stageDbl} onfullscreenchange={() => (full = document.fullscreenElement === stage)}>
          {#if calls.video}
            <video bind:this={theirs} class="theirs" autoplay playsinline muted aria-label={calls.videoScreen ? `${name}'s screen` : `${name}'s camera`}></video>
            {#if calls.videoScreen}<span class="tag"><Icon name="screen" /> Screen</span>{/if}
          {:else}
            <span class="avatar" aria-hidden="true"><Icon name="phone" /></span>
          {/if}
          {#if calls.preview}
            <video bind:this={mine} class="mine" class:mirror={calls.mirror} class:shared={calls.sharing} autoplay playsinline muted aria-label={calls.sharing ? 'Your screen, as it is shared' : 'Your camera'}></video>
            {#if calls.cams > 1 && !calls.sharing}
              <button type="button" class="icon-btn flip" aria-label="Switch camera" title="Switch camera" disabled={calls.camBusy} onclick={() => void calls.flipCam()}><Icon name="retry" /></button>
            {/if}
          {/if}
          {#if canFull && (calls.video || full)}
            <button type="button" class="icon-btn fullbtn" aria-label={full ? 'Leave full screen' : 'Full screen'} title={full ? 'Leave full screen (Esc)' : 'Full screen (or double-click the video)'} onclick={toggleFull}><Icon name={full ? 'compress' : 'expand'} /></button>
          {/if}
        </div>
      {:else}
        <span class="avatar" aria-hidden="true"><Icon name="phone" /></span>
      {/if}
      {#if !desk}{@render whoLines()}{/if}
      {#if !hasVideo}<p class="small muted">{ipLine}</p>{/if}
      {#if calls.error}<p class="error" role="alert">{calls.error}</p>{/if}
      {#if calls.sharing}<p class="small muted" role="status">You are sharing your screen.</p>{/if}
      {#if calls.camNote}<p class="small muted" role="status">{calls.camNote}</p>{/if}
      {#if dark && lightOk && !light}
        <div role="status"><button type="button" class="darkhint" onclick={() => (light = true)}><Icon name="light" /> Too dark? Turn on Light</button></div>
      {/if}
      <div class="ctl">
        <!-- (On a computer, in a video call, white with a crossed-out icon means off, for both: .desk .off.) -->
        <button type="button" class="round" class:off={call.muted} aria-pressed={call.muted} onclick={() => calls.toggleMute()}>
          <span class="disc"><Icon name={call.muted ? 'mic-off' : 'mic'} /></span>{call.muted ? 'Unmute' : 'Mute'}
        </button>
        {#if calls.canVideo && (call.state === 'connected' || call.state === 'reconnecting')}
          <button type="button" class="round" class:off={!calls.preview || calls.sharing} aria-pressed={!!calls.preview && !calls.sharing} disabled={calls.camBusy} onclick={() => void calls.toggleCam()}>
            <span class="disc"><Icon name={desk && (!calls.preview || calls.sharing) ? 'video-off' : 'video'} /></span>{calls.preview && !calls.sharing ? 'Camera off' : 'Camera'}
          </button>
        {/if}
        {#if outs.length > 1}
          <button type="button" class="round" title={outs[outAt]?.label || undefined} onclick={nextOut}>
            <span class="disc"><Icon name="speaker" /></span>Speaker
          </button>
        {/if}
        <button type="button" class="round hang" onclick={() => calls.end()}>
          <span class="disc"><Icon name="phone-off" /></span>End
        </button>
      </div>
      {#if panel && lightOk}
        <div bind:this={panelEl} class="lightpanel" role="group" aria-label="Light settings">
          <button type="button" class="icon-btn lightclose" aria-label="Close the light settings" title="Close" onclick={() => closePanel(true)}><Icon name="close" /></button>
          <label>
            <span class="lbl">Brightness <span class="val">{lightPx} px</span></span>
            <input
              type="range"
              min={LIGHT_MIN_PX}
              max={LIGHT_MAX_PX}
              step="1"
              value={lightPx}
              aria-valuetext="{lightPx} pixels"
              oninput={(e) => (lightPx = clampLightPx(Number(e.currentTarget.value)))}
              onchange={() => saveLightPrefs({ px: lightPx, k: lightK })} />
          </label>
          <label>
            <span class="lbl">Warmth <span class="val">{lightK} K</span></span>
            <input
              type="range"
              min={LIGHT_MIN_K}
              max={LIGHT_MAX_K}
              step="100"
              value={lightK}
              aria-valuetext="{lightK} kelvin"
              oninput={(e) => (lightK = clampLightK(Number(e.currentTarget.value)))}
              onchange={() => saveLightPrefs({ px: lightPx, k: lightK })} />
          </label>
          <p class="small muted">Left is warm, right is white.</p>
        </div>
      {/if}
      {#if outs.length > 1 && outs[outAt]?.label}<p class="small muted out">{outs[outAt].label}</p>{/if}
    </div>
  </div>
{/if}

<style>
  audio {
    display: none;
  }
  /* Focus rings inside the buttons: outside, the video right under the top row covers their lower edge. */
  .icon-btn:focus-visible {
    outline-offset: -2px;
  }
  /* Over everything, the photo viewer included: a call can't be missed. */
  .callscreen:focus {
    outline: none;
  }
  .callscreen {
    position: fixed;
    inset: 0;
    z-index: 60;
    display: grid;
    place-items: center;
    /* --light-px: the width of the light's frame (0 with the light off); everything sits inside it. */
    padding: calc(max(16px, env(safe-area-inset-top)) + var(--light-px, 0px)) calc(16px + var(--light-px, 0px)) calc(max(16px, env(safe-area-inset-bottom)) + var(--light-px, 0px));
    background: color-mix(in srgb, var(--bg) 94%, transparent);
    overflow-y: auto;
  }
  /* With the light on, nothing of the chat behind shows inside the frame. */
  .callscreen.lit {
    background: var(--bg);
  }
  /* The light: a frame of one plain colour on all four sides of the screen. Width and colour come from the sliders. */
  .lightframe {
    position: fixed;
    inset: 0;
    border-style: solid;
    pointer-events: none;
  }
  /* A mouse on the screen: the frame fades out around the pointer (--mx, --my are set while it moves). */
  .lightframe:global(.recede) {
    -webkit-mask-image: radial-gradient(circle 120px at var(--mx) var(--my), rgb(0 0 0 / 0.08) 35%, #000 100%);
    mask-image: radial-gradient(circle 120px at var(--mx) var(--my), rgb(0 0 0 / 0.08) 35%, #000 100%);
  }
  /* The small buttons (light, share screen): top right of the card, across from the back arrow. */
  .lightctl {
    position: absolute;
    top: 8px;
    right: 8px;
    display: flex;
    gap: 4px;
  }
  .lightbtn {
    touch-action: manipulation;
    -webkit-touch-callout: none;
    user-select: none;
  }
  .lightctl [aria-pressed='true'],
  .lightctl [aria-expanded='true'] {
    background: var(--text);
    color: var(--bg);
  }
  .lightctl :disabled {
    opacity: 0.6;
  }
  .lightpanel {
    position: relative;
    width: min(320px, 100%);
    display: flex;
    flex-direction: column;
    gap: 10px;
    margin-top: 10px;
    padding: 12px 44px 12px 14px;
    text-align: left;
    border-radius: var(--radius-card);
    border: 1px solid var(--border);
    background: var(--panel-2);
  }
  .lightpanel label {
    display: flex;
    flex-direction: column;
    gap: 4px;
    font-size: 0.9rem;
  }
  .lightpanel .lbl {
    display: flex;
    justify-content: space-between;
    gap: 8px;
  }
  .lightpanel .val {
    color: var(--muted);
    font-variant-numeric: tabular-nums;
  }
  .lightpanel input {
    width: 100%;
    margin: 0;
    accent-color: var(--accent);
  }
  .lightclose {
    position: absolute;
    top: 0;
    right: 0;
  }
  .darkhint {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    margin-top: 6px;
    padding: 6px 12px;
    font-size: 0.9rem;
    border-radius: 999px;
    border: 1px solid var(--attn);
    background: color-mix(in srgb, var(--attn) 14%, var(--panel));
    color: var(--text);
  }
  .card {
    position: relative;
    width: min(420px, 100%);
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 8px;
    padding: 28px 20px 22px;
    text-align: center;
    border-radius: var(--radius-card);
    border: 1px solid var(--border);
    background: var(--panel);
  }
  .card.ring {
    border: 2px solid var(--green);
    background: color-mix(in srgb, var(--green) 14%, var(--panel));
  }
  .card p {
    margin: 0;
  }
  .fold {
    position: absolute;
    top: 8px;
    left: 8px;
  }
  /* With a camera on: a wider card, the video on top (below the back arrow). */
  .card.vid {
    width: min(720px, 100%);
    padding-top: 52px;
  }
  .stage {
    position: relative;
    width: 100%;
    aspect-ratio: 4 / 3;
    /* The light's frame takes its width off the top and bottom: the buttons stay on screen. */
    /* On a short screen the video gives way first (name, time and two rows of buttons need about 360 px). */
    max-height: calc(min(58vh, 100dvh - 360px) - 2 * var(--light-px, 0px));
    min-height: 120px;
    display: grid;
    place-items: center;
    overflow: hidden;
    border-radius: 12px;
    background: #000;
  }
  /* A phone held upright: their camera is upright too. */
  @media (max-width: 600px) and (orientation: portrait) {
    .stage {
      aspect-ratio: 3 / 4;
    }
  }
  /* Their screen: as wide as a screen on every device (a phone held upright too), shown whole. */
  .stage.screen {
    aspect-ratio: 16 / 9;
  }
  /* A computer, with a camera on: name and time in the top row, 12 px of air under it, a larger video. */
  .card.desk {
    width: min(960px, 100%);
    padding-top: 64px;
  }
  .whoTop {
    position: absolute;
    top: 8px;
    /* (Clear of the buttons on both sides: up to three at the right.) */
    left: 160px;
    right: 160px;
    height: 44px;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 10px;
  }
  .whoTop .who {
    min-width: 0;
    font-size: 1rem;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .whoTop .what {
    flex-shrink: 0;
    font-size: 0.95rem;
  }
  .desk .stage {
    /* (The buttons under it, a hint and the name of the speaker need about 300 px.) */
    max-height: calc(min(74vh, 100dvh - 300px) - 2 * var(--light-px, 0px));
  }
  .desk .mine {
    max-width: 200px;
  }
  .stage:fullscreen {
    border-radius: 0;
  }
  .stage:fullscreen .mine {
    right: 16px;
    bottom: 16px;
    max-width: 260px;
  }
  .fullbtn {
    position: absolute;
    left: 8px;
    bottom: 8px;
    color: #fff;
    background: rgb(0 0 0 / 0.5);
  }
  .tag {
    position: absolute;
    top: 8px;
    left: 8px;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 3px 8px;
    font-size: 0.75rem;
    border-radius: 999px;
    color: #fff;
    background: rgb(0 0 0 / 0.6);
  }
  .theirs {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: contain;
  }
  /* My own camera: small, in the corner, turned like a mirror (not the back camera). */
  .mine {
    position: absolute;
    right: 8px;
    bottom: 8px;
    width: 26%;
    max-width: 150px;
    max-height: 42%;
    object-fit: cover;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: #000;
  }
  .mine.mirror {
    transform: scaleX(-1);
  }
  /* My shared screen: whole, never cut. */
  .mine.shared {
    object-fit: contain;
  }
  .flip {
    position: absolute;
    top: 8px;
    right: 8px;
    color: #fff;
    background: rgb(0 0 0 / 0.5);
  }
  .avatar {
    width: 72px;
    height: 72px;
    border-radius: 50%;
    display: grid;
    place-items: center;
    font-size: 1.8rem;
    color: var(--green);
    background: color-mix(in srgb, var(--green) 16%, transparent);
  }
  .ring .avatar {
    animation: pulse 1.2s ease-in-out infinite;
  }
  @keyframes pulse {
    50% {
      transform: scale(1.12);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .ring .avatar {
      animation: none;
    }
  }
  .who {
    max-width: 100%;
    font-size: 1.4rem;
    font-weight: 700;
    overflow-wrap: anywhere;
  }
  .what {
    font-size: 1.05rem;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
  }
  .answer {
    width: 100%;
    display: flex;
    gap: 10px;
    margin-top: 14px;
  }
  .answer button {
    flex: 1;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    padding-block: 14px;
    font-size: 1.05rem;
    font-weight: 700;
  }
  .accept {
    background: var(--logo-green);
    color: #0b0d12;
    border-color: var(--logo-green);
  }
  .decline {
    background: var(--call-end, var(--danger));
    color: #fff;
    border-color: var(--call-end, var(--danger));
  }
  .ctl {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: 12px clamp(10px, 4vw, 22px);
    margin-top: 16px;
  }
  .round:disabled {
    opacity: 0.6;
  }
  .round {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 6px;
    padding: 0;
    border: 0;
    background: none;
    color: var(--text);
    font-size: 0.8rem;
  }
  .disc {
    width: 58px;
    height: 58px;
    border-radius: 50%;
    display: grid;
    place-items: center;
    font-size: 1.3rem;
    background: var(--panel-2);
    border: 1px solid var(--border);
  }
  .round[aria-pressed='true'] .disc {
    background: var(--text);
    color: var(--bg);
  }
  .desk .round .disc {
    background: var(--panel-2);
    color: var(--text);
  }
  .desk .round.off .disc {
    background: var(--text);
    color: var(--bg);
  }
  .round.hang .disc {
    background: var(--call-end, var(--danger));
    border-color: var(--call-end, var(--danger));
    color: #fff;
  }
  .out {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  /* A running call, folded: a green bar above the app (the app makes room, see --callbar). */
  .callbar {
    position: fixed;
    top: env(safe-area-inset-top);
    left: 0;
    right: 0;
    height: 46px;
    z-index: 45;
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 0 10px;
    background: color-mix(in srgb, var(--green) 22%, var(--panel));
    border-bottom: 1px solid var(--green);
  }
  .callbar .open {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 4px;
    border: 0;
    background: none;
    color: var(--text);
    font-weight: 600;
    text-align: left;
  }
  .callbar .open :global(svg) {
    color: var(--green);
  }
  .nm {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .st {
    flex-shrink: 0;
    color: var(--muted);
    font-weight: 400;
    font-variant-numeric: tabular-nums;
  }
  .callbar .end {
    padding: 6px 14px;
    background: var(--call-end, var(--danger));
    border-color: var(--call-end, var(--danger));
    color: #fff;
  }
</style>
