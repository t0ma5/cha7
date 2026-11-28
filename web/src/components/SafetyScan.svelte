<script lang="ts">
  // "Scan their code": the camera looks for the QR code on the other person's
  // safety-number screen. The same number as mine: the caller marks the contact
  // verified. Another number: a clear warning, and nothing is marked. The
  // camera is off as soon as there is an answer, on Cancel, and on unmount.
  import { onDestroy, onMount } from 'svelte';
  import Icon from './Icon.svelte';
  import { trapFocus } from '../lib/focus.ts';
  import { holdAutoLock } from '../lib/lock.svelte.ts';
  import { QrScanner } from '../lib/qrscan.ts';
  import { judgeSafetyScan } from '../lib/safetyqr.ts';

  let {
    number,
    name,
    onMatch,
    onClose,
  }: {
    /** My safety number for this chat (the 60 digits as shown). */
    number: string;
    name: string;
    /** The scanned code is this chat's number: mark the contact verified. */
    onMatch: () => Promise<void>;
    onClose: () => void;
  } = $props();

  let video: HTMLVideoElement | undefined = $state();
  let phase = $state<'scan' | 'match' | 'mismatch' | 'error'>('scan');
  let hint = $state('');
  let error = $state('');
  let scanner: QrScanner | null = null;

  async function start() {
    scanner?.stop();
    phase = 'scan';
    hint = '';
    error = '';
    if (!video) return;
    const s = new QrScanner();
    scanner = s;
    // The browser's camera question takes the focus away: that is not "the app went to the background".
    holdAutoLock();
    try {
      await s.start(video, (text) => {
        const v = judgeSafetyScan(text, number);
        if (v === 'other') {
          hint = "That isn't a cha7 safety code. Scan the one on their Safety number screen.";
          return false;
        }
        phase = v;
        if (v === 'match')
          void onMatch().catch(() => {
            phase = 'error';
            error = "The numbers match, but the mark couldn't be saved. Try again.";
          });
        return true;
      });
    } catch (e) {
      // Whatever went wrong, the camera is off.
      s.stop();
      if (scanner !== s) return;
      phase = 'error';
      error = e instanceof Error ? e.message : "Can't open the camera.";
    }
  }

  onMount(() => void start());
  onDestroy(() => scanner?.stop());

  function close() {
    scanner?.stop();
    onClose();
  }
  function onKey(e: KeyboardEvent) {
    // Keys stay in this overlay (the chat behind it has shortcuts of its own).
    e.stopPropagation();
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
    }
  }
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<div class="ov" role="dialog" aria-modal="true" aria-label="Scan their code" tabindex="-1" use:trapFocus onkeydown={onKey}>
  <div class="bar">
    <span class="title">Scan {name}'s code</span>
    <button type="button" class="icon-btn" aria-label="Close" onclick={close}><Icon name="close" /></button>
  </div>
  <div class="stage">
    <!-- svelte-ignore a11y_media_has_caption -->
    <video bind:this={video} class:off={phase !== 'scan'} playsinline muted></video>
    {#if phase === 'scan'}
      <div class="frame" aria-hidden="true"></div>
    {/if}
  </div>
  <div class="foot" aria-live="assertive">
    {#if phase === 'scan'}
      <p>Ask {name} to open this chat's info on their phone and show the code under Safety number.</p>
      {#if hint}<p class="hint"><Icon name="warn" /> {hint}</p>{/if}
      <button type="button" class="ghost" onclick={close}>Cancel</button>
    {:else if phase === 'match'}
      <p class="good"><Icon name="verified" /> The numbers match. {name} is marked as verified.</p>
      <button type="button" onclick={close}>Done</button>
    {:else if phase === 'mismatch'}
      <p class="bad"><Icon name="warn" /> Doesn't match. Don't trust this chat until you've checked why.</p>
      <p class="why">
        Nothing was marked. Make sure {name} showed the code of the chat with you, then scan again. If it still doesn't match, a key may have been swapped: compare the digits in person.
      </p>
      <div class="btns">
        <button type="button" onclick={() => void start()}>Scan again</button>
        <button type="button" class="ghost" onclick={close}>Close</button>
      </div>
    {:else}
      <p class="bad"><Icon name="warn" /> {error}</p>
      <div class="btns">
        <button type="button" onclick={() => void start()}>Try again</button>
        <button type="button" class="ghost" onclick={close}>Close</button>
      </div>
    {/if}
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
    padding: max(8px, env(safe-area-inset-top)) max(10px, env(safe-area-inset-right)) 8px max(12px, env(safe-area-inset-left));
  }
  .title {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-weight: 600;
  }
  .bar .icon-btn {
    color: #fff;
    border-color: rgba(255, 255, 255, 0.25);
    background: rgba(0, 0, 0, 0.4);
  }
  .stage {
    position: relative;
    flex: 1;
    min-height: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    overflow: hidden;
  }
  video {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
  video.off {
    visibility: hidden;
  }
  /* Where to hold the code: a square in the middle. */
  .frame {
    position: absolute;
    width: min(64vw, 64vh, 320px);
    aspect-ratio: 1;
    border: 3px solid rgba(255, 255, 255, 0.85);
    border-radius: 12px;
    box-shadow: 0 0 0 100vmax rgba(0, 0, 0, 0.35);
    pointer-events: none;
  }
  .foot {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 12px max(14px, env(safe-area-inset-right)) max(14px, env(safe-area-inset-bottom)) max(14px, env(safe-area-inset-left));
    background: var(--panel);
    color: var(--text);
  }
  .foot p {
    margin: 0;
    line-height: 1.4;
  }
  .hint {
    color: var(--attn);
  }
  .good {
    color: var(--ok);
    font-weight: 600;
  }
  .bad {
    color: var(--danger);
    font-weight: 600;
  }
  .why {
    color: var(--muted);
    font-size: 0.9rem;
  }
  .btns {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
  }
</style>
