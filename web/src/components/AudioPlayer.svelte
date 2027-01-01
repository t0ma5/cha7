<script lang="ts">
  // Our own small audio player: play/pause, seek bar, time, speed. Used for
  // audio in the normal chat (MediaView) and in the P2P chat. The browser's
  // player brought a menu (speed again, download) and a volume button that
  // phones ignore. No controls = no download item either.
  // A recorded voice note shows its waveform instead of the plain seek bar.
  // The controls are there before the sound is (`url` null): same height, so
  // nothing shifts when it arrives.
  import { decodeWave } from '@cha7/shared';
  import { fmtDur } from '../lib/media.ts';
  import Icon from './Icon.svelte';

  let {
    url,
    dur = 0,
    wave,
    playing = $bindable(false),
    pos = $bindable(0),
    stopOnLeave = false,
  }: {
    /** Stop the sound when the player goes off the page (the P2P chat: its files are gone with it). */
    stopOnLeave?: boolean;
    /** The sound, or null while it isn't here (the controls show, Play is off). */
    url: string | null;
    /** Length in seconds as the message says it, until the player knows better. */
    dur?: number;
    /** A recorded voice note's waveform (see WAVE_BARS in shared/src/payload.ts), or none: then the plain seek bar. */
    wave?: string;
    /** It is playing now. */
    playing?: boolean;
    /** Seconds played. */
    pos?: number;
  } = $props();

  let audioEl: HTMLAudioElement | undefined = $state();
  let rate = $state(1);
  let length = $state(0);
  /** The waveform as heights 0-1, or null. */
  const bars = $derived(wave ? decodeWave(wave) : null);
  /** How much has been played, 0-1: the bars up to here are green. */
  const played = $derived((length || dur || 0) > 0 ? pos / (length || dur || 1) : 0);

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
    // Still finding the length (see onMeta): it plays from the start, not from the far end.
    if (measuring) el.currentTime = 0;
    nudgeIfStuck(el);
    el.play().catch(() => {
      if (el.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) el.load();
      el.play().catch(() => (playing = false));
    });
  }

  // Safari can sit on a play() that never starts: a voice note from Chrome's
  // recorder (WebM) has no length in its file, and Safari waits until a seek
  // (dragging the bar back by hand got it going). If the sound hasn't moved
  // a moment after Play, the player makes that seek itself.
  const NUDGE_MS = 600;
  let nudge: ReturnType<typeof setTimeout> | undefined;
  function nudgeIfStuck(el: HTMLAudioElement) {
    clearTimeout(nudge);
    const at = el.currentTime;
    nudge = setTimeout(() => {
      if (audioEl === el && !el.paused && el.currentTime === at) el.currentTime = at;
    }, NUDGE_MS);
  }

  // No length in the file (Chrome's recorder): a seek far past the end makes
  // the browser read through it and find the length, then back to the start.
  // Afterwards the first Play starts at once, in Safari too. If the browser
  // doesn't answer, back to the start after a moment anyway.
  let measured: HTMLAudioElement | null = null;
  let measuring = false;
  function onMeta() {
    const el = audioEl;
    if (!el) return;
    if (Number.isFinite(el.duration)) {
      length = el.duration;
      return;
    }
    length = dur;
    if (measured === el) return;
    measured = el;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const back = () => {
      clearTimeout(timer);
      measuring = false;
      el.removeEventListener('durationchange', found);
      if (Number.isFinite(el.duration)) length = el.duration;
      if (el.paused) el.currentTime = 0;
    };
    const found = () => {
      if (Number.isFinite(el.duration)) back();
    };
    el.addEventListener('durationchange', found);
    timer = setTimeout(back, 1500);
    measuring = true;
    el.currentTime = 1e101;
  }
  $effect(() => () => clearTimeout(nudge));

  function seek(t: number) {
    if (!audioEl) return;
    audioEl.currentTime = t;
    pos = t;
  }

  // Keep the chosen speed across a URL arriving late (the player may remount).
  $effect(() => {
    if (audioEl) audioEl.playbackRate = rate;
  });

  const RATES = [1, 1.5, 2] as const;

  function cycleRate() {
    rate = RATES[(RATES.indexOf(rate as (typeof RATES)[number]) + 1) % RATES.length];
    if (audioEl) audioEl.playbackRate = rate;
  }

  /** Takes the file away from a player that is going (Safari keeps its decoder until then). Only with `stopOnLeave`. */
  function leave(node: HTMLMediaElement) {
    return {
      destroy() {
        if (!stopOnLeave) return;
        node.pause();
        node.removeAttribute('src');
        node.load();
      },
    };
  }
</script>

{#if url}
  <audio data-solo
    bind:this={audioEl}
    use:leave
    preload="auto"
    src={url}
    onloadedmetadata={onMeta}
    ontimeupdate={() => (pos = Math.min(audioEl?.currentTime ?? 0, length || dur || 0))}
    onplaying={() => clearTimeout(nudge)}
    onplay={() => (playing = true)}
    onpause={() => (playing = false)}
    onended={() => ((playing = false), (pos = 0))}></audio>
{/if}
<div class="ctl">
  <button type="button" class="play" aria-label={playing ? 'Pause' : 'Play'} onclick={toggle} disabled={!url}>
    <Icon name={playing ? 'pause' : 'play'} />
  </button>
  {#if bars}
    <!-- A recorded voice note: its waveform, played part in green. The
         slider lies on top, invisible, for taps, drags and the keyboard. -->
    <span class="wave">
      <!-- One unit per bar, 0.6 of it drawn: it scales to any width (a narrow phone bubble too). -->
      <svg class="bars" viewBox={`0 0 ${bars.length} 100`} preserveAspectRatio="none" aria-hidden="true">
        {#each bars as hgt, i}{@const h = Math.max(12, hgt * 100)}<rect class="bar" class:done={(i + 0.5) / bars.length <= played} x={i + 0.2} y={(100 - h) / 2} width="0.6" height={h} rx="0.3" ry="4"></rect>{/each}
      </svg>
      <input
        class="seek over"
        type="range"
        min="0"
        max={length || dur || 0}
        step="0.1"
        value={pos}
        aria-label="Position"
        oninput={(e) => seek(Number(e.currentTarget.value))} />
    </span>
  {:else}
    <input
      class="seek"
      type="range"
      min="0"
      max={length || dur || 0}
      step="0.1"
      value={pos}
      aria-label="Position"
      oninput={(e) => seek(Number(e.currentTarget.value))} />
  {/if}
  <span class="t">{fmtDur(Math.round(playing || pos ? pos : length || dur || 0))}</span>
  <button
    type="button"
    class="rate"
    aria-label={`Playback speed ${rate}×. Change speed`}
    title="Playback speed"
    onclick={cycleRate}>{rate}×</button>
</div>

<style>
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
    background: var(--btn, var(--green));
    color: var(--btn-ink, var(--accent-ink));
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
  /* A voice note's waveform: the bars, and the slider over them (invisible, still focusable). */
  .wave {
    position: relative;
    flex: 1;
    min-width: 0;
    height: 26px;
  }
  .bars {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    pointer-events: none;
  }
  .bar {
    fill: var(--muted);
    opacity: 0.55;
  }
  .bar.done {
    fill: var(--green);
    opacity: 1;
  }
  .seek.over {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    margin: 0;
    opacity: 0;
    cursor: pointer;
  }
  .wave:has(.over:focus-visible) {
    outline: 2px solid var(--green);
    outline-offset: 2px;
    border-radius: 4px;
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
