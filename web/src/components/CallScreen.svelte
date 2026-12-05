<script lang="ts">
  // The voice call on screen (see lib/call.svelte.ts). Lives at the top of the
  // app, not in a chat: a call rings, and goes on, whatever page is open.
  //   ringing        full screen: "NAME is calling", Accept / Decline
  //   calling … on   full screen: name, state or timer, Mute, Camera, Speaker,
  //                  End; the back arrow folds it to a bar above the app
  // Once connected, each side can turn its camera on: their video is shown
  // large, mine small in a corner. The folded bar shows no video.
  // It also holds the <audio> element the other side is heard through.
  import type { Chats } from '../lib/chats.svelte.ts';
  import { displayName } from '../lib/chats.svelte.ts';
  import { fmtDur } from '../lib/media.ts';
  import { trapFocus } from '../lib/focus.ts';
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

  // Esc folds the call screen (never ends a call), and doesn't reach the chat underneath.
  $effect(() => {
    if (!call || folded) return;
    const onEsc = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopImmediatePropagation();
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
  <div class="callscreen" role="dialog" aria-modal="true" aria-label="Call with {name}" use:trapFocus>
    <div class="card" class:vid={hasVideo}>
      <button type="button" class="icon-btn fold" aria-label="Back to the chats (the call goes on)" title="Back to the chats (the call goes on)" onclick={() => (calls.small = true)}><Icon name="back" /></button>
      {#if hasVideo}
        <div class="stage">
          {#if calls.video}
            <video bind:this={theirs} class="theirs" autoplay playsinline muted aria-label="{name}'s camera"></video>
          {:else}
            <span class="avatar" aria-hidden="true"><Icon name="phone" /></span>
          {/if}
          {#if calls.preview}
            <video bind:this={mine} class="mine" class:mirror={calls.mirror} autoplay playsinline muted aria-label="Your camera"></video>
            {#if calls.cams > 1}
              <button type="button" class="icon-btn flip" aria-label="Switch camera" title="Switch camera" disabled={calls.camBusy} onclick={() => void calls.flipCam()}><Icon name="retry" /></button>
            {/if}
          {/if}
        </div>
      {:else}
        <span class="avatar" aria-hidden="true"><Icon name="phone" /></span>
      {/if}
      <div class="who">{call.state === 'calling' ? `Calling ${name}…` : name}</div>
      <div class="what" role="status">{call.state === 'calling' ? 'Waiting for an answer' : status}</div>
      {#if !hasVideo}<p class="small muted">{ipLine}</p>{/if}
      {#if calls.error}<p class="error" role="alert">{calls.error}</p>{/if}
      {#if calls.camNote}<p class="small muted" role="status">{calls.camNote}</p>{/if}
      <div class="ctl">
        <button type="button" class="round" aria-pressed={call.muted} onclick={() => calls.toggleMute()}>
          <span class="disc"><Icon name={call.muted ? 'mic-off' : 'mic'} /></span>{call.muted ? 'Unmute' : 'Mute'}
        </button>
        {#if calls.canVideo && (call.state === 'connected' || call.state === 'reconnecting')}
          <button type="button" class="round" aria-pressed={!!calls.preview} disabled={calls.camBusy} onclick={() => void calls.toggleCam()}>
            <span class="disc"><Icon name="video" /></span>{calls.preview ? 'Camera off' : 'Camera'}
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
      {#if outs.length > 1 && outs[outAt]?.label}<p class="small muted out">{outs[outAt].label}</p>{/if}
    </div>
  </div>
{/if}

<style>
  audio {
    display: none;
  }
  /* Over everything, the photo viewer included: a call can't be missed. */
  .callscreen {
    position: fixed;
    inset: 0;
    z-index: 60;
    display: grid;
    place-items: center;
    padding: max(16px, env(safe-area-inset-top)) 16px max(16px, env(safe-area-inset-bottom));
    background: color-mix(in srgb, var(--bg) 94%, transparent);
    overflow-y: auto;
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
    max-height: 58vh;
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
    background: var(--green);
    color: var(--accent-ink);
    border-color: var(--green);
  }
  .decline {
    background: var(--danger);
    color: #fff;
    border-color: var(--danger);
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
  .hang .disc {
    background: var(--danger);
    border-color: var(--danger);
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
    background: var(--danger);
    border-color: var(--danger);
    color: #fff;
  }
</style>
