<script lang="ts">
  // "Nearby" page for one contact: opens a P2P chat with no internet and no
  // server, on the wifi or hotspot both devices are on. The two devices show
  // each other a QR code (lib/nearwire.ts, lib/p2p.svelte.ts): one shows, the
  // other scans and shows its own, the first scans that. Once connected this
  // page closes and the usual P2P chat panel takes over.
  // Nothing on this page talks to the network: it works with the app loaded
  // from the service worker's cache.
  import { onDestroy, tick } from 'svelte';
  import { displayName, type Chats } from '../lib/chats.svelte.ts';
  import type { Contact } from '../lib/db.ts';
  import { trapFocus } from '../lib/focus.ts';
  import { holdAutoLock } from '../lib/lock.svelte.ts';
  import { NEAR_QR_PREFIX } from '../lib/nearwire.ts';
  import { QrScanner } from '../lib/qrscan.ts';
  import Icon from './Icon.svelte';
  import Qr from './Qr.svelte';

  let { chats, c, name, onClose }: { chats: Chats; c: Contact; name: string; onClose: () => void } = $props();

  const p2p = $derived(chats.p2p);
  const session = $derived(p2p.session?.peer === c.pub ? p2p.session : null);
  /** My code, while there is one to show. */
  const code = $derived(session?.near?.code ?? '');
  /** I showed first: their answer is still to be scanned. */
  const first = $derived(session?.state === 'calling');
  /** The last try got as far as both codes scanned, and then no connection came. */
  const failed = $derived(p2p.notes[c.pub] === 'nearfailed');

  let busy = $state(false);
  /** Their answer is in: the browsers are connecting. */
  let accepted = $state(false);
  let scanning = $state(false);
  let error = $state('');
  let hint = $state('');
  let pasted = $state('');
  let copied = $state(false);
  let video: HTMLVideoElement | undefined = $state();
  let scanner: QrScanner | null = null;
  /** The last code that was refused: the camera sees it again many times a second. */
  let refused = '';

  const said = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong. Try again.');

  // Connected: the P2P chat panel shows from here.
  $effect(() => {
    if (session?.state === 'connected') onClose();
  });

  onDestroy(() => {
    scanner?.stop();
    // Left before the chat was open: a half-made connection is of no use.
    p2p.nearCancel();
  });

  function reset() {
    error = '';
    hint = '';
    refused = '';
    accepted = false;
    copied = false;
  }

  async function show() {
    reset();
    busy = true;
    // The camera question (see warmCamera) takes the focus away: that is not "the app went to the background".
    holdAutoLock();
    try {
      await p2p.nearOffer(c.pub);
    } catch (e) {
      error = said(e);
    } finally {
      busy = false;
    }
  }

  async function join(text: string) {
    reset();
    busy = true;
    holdAutoLock();
    try {
      await p2p.nearJoin(c.pub, text);
    } catch (e) {
      error = said(e);
    } finally {
      busy = false;
    }
  }

  /** Why a code was not taken, in words. */
  function refusal(kind: 'other' | 'forged' | 'stale', text: string): string {
    if (kind === 'other') return `That isn't a cha7 nearby code. Scan the code on ${name}'s screen.`;
    if (kind === 'stale') return `That code answers another code, not the one on this device. Tap Start over on both devices.`;
    const who = chats.nearSender(text);
    if (who && who.pub !== c.pub) return `That code is from ${displayName(who)}, not from ${name}. Open the chat with ${displayName(who)} to use it.`;
    return `Refused: that code wasn't made by ${name} for you. Nearby only works between two contacts, each in the chat with the other.`;
  }

  /** One scanned or pasted code. true: it was taken, the scan is over. */
  function take(text: string): boolean {
    if (text === refused) return false;
    const kind = p2p.nearCheck(c.pub, text);
    if (kind === 'answer') {
      reset();
      try {
        p2p.nearAccept(text);
        accepted = true;
      } catch (e) {
        error = said(e);
      }
      return true;
    }
    if (kind === 'offer') {
      // Also when I am showing a first code myself (we both tapped Show): theirs stands, mine goes.
      void join(text);
      return true;
    }
    refused = text;
    hint = refusal(kind, text);
    return false;
  }

  async function scan() {
    scanner?.stop();
    error = '';
    hint = '';
    refused = '';
    scanning = true;
    await tick();
    if (!video) return void (scanning = false);
    const s = new QrScanner('paste the code (under "No camera?")');
    scanner = s;
    holdAutoLock();
    try {
      await s.start(video, (text) => {
        const done = take(text);
        if (done) scanning = false;
        return done;
      });
    } catch (e) {
      // Whatever went wrong, the camera is off.
      s.stop();
      if (scanner !== s) return;
      scanning = false;
      error = said(e);
    }
  }

  function stopScan() {
    scanner?.stop();
    scanner = null;
    scanning = false;
  }

  function startOver() {
    stopScan();
    reset();
    p2p.nearCancel();
    delete p2p.notes[c.pub];
  }

  function usePasted(e: SubmitEvent) {
    e.preventDefault();
    hint = '';
    error = '';
    refused = '';
    // Whatever came along with the copy (a line break, spaces in front) is not part of the code.
    const at = pasted.indexOf(NEAR_QR_PREFIX);
    const text = (at < 0 ? pasted : pasted.slice(at)).replace(/[\r\n]+/g, '');
    if (take(text)) pasted = '';
  }

  async function copyCode() {
    try {
      await navigator.clipboard.writeText(code);
      copied = true;
    } catch {
      error = "Couldn't copy. Select the code and copy it by hand.";
    }
  }

  function onScanKey(e: KeyboardEvent) {
    // Keys stay in the scanner (the chat behind it has shortcuts of its own).
    e.stopPropagation();
    if (e.key === 'Escape') {
      e.preventDefault();
      stopScan();
    }
  }
</script>

<div class="page" role="dialog" aria-modal="true" aria-label="Nearby chat" use:trapFocus>
  <header>
    <button type="button" class="icon-btn" aria-label="Close" onclick={onClose}><Icon name="back" /></button>
    <div class="title"><Icon name="qr" /> Nearby (no internet)</div>
  </header>

  <div class="body">
    <section class="panel now">
      {#if code}
        <p><strong>{first ? `1. Let ${name} scan this code.` : `Now let ${name} scan this code.`}</strong></p>
        <Qr text={code} mode="Alphanumeric" big label="Nearby chat code for {name}" />
        {#if first}
          <p>2. {name}'s device then shows a code of its own. Scan it.</p>
          <button type="button" class="go" onclick={() => void scan()}><Icon name="qr" /> Scan theirs</button>
        {:else}
          <p class="muted">The chat opens by itself once it is scanned. The code may change while you wait: the one on screen is always the right one.</p>
        {/if}
        <button type="button" class="ghost" onclick={startOver}>Start over</button>
      {:else if session?.near || busy}
        <p role="status"><strong>{accepted ? `Connecting to ${name}…` : 'Making your code…'}</strong></p>
        <button type="button" class="ghost" onclick={startOver}>Start over</button>
      {:else}
        <p>Chat with {name} when there is no internet: straight between your two devices, over the wifi or hotspot you are both on. No server takes part. Nothing is saved.</p>
        <ol class="steps">
          <li>One of you taps <strong>Show my code</strong>. The other taps <strong>Scan their code</strong> and scans it.</li>
          <li>The device that scanned then shows a code of its own. The first device scans that.</li>
          <li>The chat opens on both.</li>
        </ol>
        <div class="seg">
          <button type="button" onclick={() => void show()}><Icon name="qr" /> Show my code</button>
          <button type="button" onclick={() => void scan()}>Scan their code</button>
        </div>
        <p class="muted small">Allow the camera when asked: it reads the codes, and lets the two devices find each other on this network. You'll both see each other's address on this network.</p>
      {/if}
      {#if hint && !scanning}<p class="warnline" role="alert"><Icon name="warn" /> {hint}</p>{/if}
      {#if error}<p class="error" role="alert">{error}</p>{/if}
      {#if failed && !session}
        <p class="error" role="alert">
          Couldn't connect. Both devices must be on the same wifi or hotspot, and the network must let its devices reach each other (guest wifi often doesn't: use a phone's hotspot).
        </p>
      {/if}
    </section>

    <details class="panel">
      <summary>No camera?</summary>
      <p class="muted small">The codes can also go as text, when there is a way to pass text between the two devices (two browsers on one computer, for example).</p>
      {#if code}
        <input type="text" readonly value={code} aria-label="My code" onfocus={(e) => e.currentTarget.select()} />
        <button type="button" class="ghost" onclick={() => void copyCode()}><Icon name="copy" /> {copied ? 'Copied' : 'Copy my code'}</button>
      {/if}
      {#if !code || first}
        <form onsubmit={usePasted}>
          <input type="text" bind:value={pasted} placeholder="Paste their code" aria-label="Their code" autocomplete="off" autocapitalize="off" spellcheck="false" />
          <button type="submit" class="ghost" disabled={!pasted.trim()}>Use this code</button>
        </form>
      {/if}
    </details>

    <section class="panel">
      <h2>How it works</h2>
      <ul class="how">
        <li><strong>No server.</strong> The two codes carry what your browsers need to find each other (a local address, a one-time password, the fingerprint of the encryption key). Nothing is sent to cha7, and no STUN or TURN server is asked.</li>
        <li><strong>Contacts only.</strong> Each code is sealed with a key that only your account and {name}'s can make. A code from anyone else, or made for someone else, is refused.</li>
        <li><strong>Encrypted.</strong> The chat is the usual P2P chat (WebRTC data channel, DTLS), tied to the two codes, so nobody else on the network can read it or step in.</li>
        <li><strong>Same network.</strong> Both devices on one wifi, or one on the other's hotspot. A network that keeps its devices apart can't be used.</li>
      </ul>
    </section>
  </div>
</div>

{#if scanning}
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <div class="ov" role="dialog" aria-modal="true" aria-label="Scan their code" tabindex="-1" use:trapFocus onkeydown={onScanKey}>
    <div class="bar">
      <span class="ovtitle">Scan {name}'s code</span>
      <button type="button" class="icon-btn" aria-label="Close" onclick={stopScan}><Icon name="close" /></button>
    </div>
    <div class="stage">
      <!-- svelte-ignore a11y_media_has_caption -->
      <video bind:this={video} playsinline muted></video>
      <div class="frame" aria-hidden="true"></div>
    </div>
    <div class="foot" aria-live="assertive">
      <p>Point the camera at the code on {name}'s screen.</p>
      {#if hint}<p class="warnline"><Icon name="warn" /> {hint}</p>{/if}
      <button type="button" class="ghost" onclick={stopScan}>Cancel</button>
    </div>
  </div>
{/if}

<style>
  /* A full page over the chat, like the "P2P Cha7" page (P2PInfo). */
  .page {
    position: absolute;
    inset: 0;
    z-index: 6;
    display: flex;
    flex-direction: column;
    gap: 10px;
    background: var(--bg);
  }
  header {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .title {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    font-weight: 700;
    font-size: 1.05rem;
    letter-spacing: -0.01em;
  }
  .title :global(svg) {
    color: var(--green);
  }
  .body {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding-bottom: 12px;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .panel {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 16px;
  }
  .panel p {
    margin: 0;
  }
  .steps {
    margin: 0;
    padding-left: 20px;
    display: flex;
    flex-direction: column;
    gap: 6px;
    line-height: 1.4;
  }
  .go {
    align-self: flex-start;
    display: inline-flex;
    align-items: center;
    gap: 8px;
  }
  .now > .ghost {
    align-self: flex-start;
  }
  .seg {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
  }
  .seg button {
    flex: 1;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    white-space: nowrap;
  }
  .warnline {
    color: var(--attn);
  }
  details summary {
    cursor: pointer;
    font-weight: 600;
  }
  details form {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  details input {
    font-family: ui-monospace, monospace;
    font-size: 0.8rem;
  }
  .how {
    margin: 0;
    padding-left: 18px;
    display: flex;
    flex-direction: column;
    gap: 8px;
    color: var(--muted);
    font-size: 0.88rem;
    line-height: 1.45;
  }
  .how strong {
    color: var(--text);
  }

  /* The scanner: as on the safety-number check (SafetyScan). */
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
  .ovtitle {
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
  /* Where to hold the code: a square in the middle. */
  .frame {
    position: absolute;
    width: min(72vw, 64vh, 360px);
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
</style>
