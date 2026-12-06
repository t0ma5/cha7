<script lang="ts">
  // "P2P Cha7" page for one contact (header button, arrow-right-arrow-left icon): start
  // or join a P2P chat, how it works, and the relay-only privacy option. A full
  // page over the chat, like "Shared in this chat". Also the way to "Nearby":
  // the same chat with no internet, set up by QR codes (P2PNear).
  import type { Chats } from '../lib/chats.svelte.ts';
  import type { Contact } from '../lib/db.ts';
  import Icon from './Icon.svelte';
  import { trapFocus } from '../lib/focus.ts';

  let {
    chats,
    c,
    name,
    onClose,
    onOpenChat,
    onNear,
  }: { chats: Chats; c: Contact; name: string; onClose: () => void; onOpenChat: () => void; onNear: () => void } = $props();

  const p2p = $derived(chats.p2p);
  const here = $derived(p2p.session?.peer === c.pub);
  const invite = $derived(!!p2p.invites[c.pub]);
  const can = $derived(chats.canP2p(c));
  const ipLine = $derived(
    p2p.relayOnly
      ? 'Relay only is on: your IP address stays hidden from them (theirs may not).'
      : "You'll both see each other's IP address.",
  );
  /** Why a P2P chat can't be started with this contact. */
  /** The demo at /demo (demo/main.ts marks the page): WebRTC is off there on purpose, the browser is not to blame. */
  const demo = typeof document !== 'undefined' && !!document.documentElement.dataset.demo;
  const why = $derived(
    chats.isNotes(c.pub)
      ? 'Not for Saved Messages: there is nobody on the other side.'
      : c.status === 'blocked'
        ? 'Unblock this contact first.'
        : c.status !== 'accepted'
          ? 'Accept this contact first.'
          : chats.status === 'removed'
            ? 'Account removed.'
            : demo
              ? 'Not in the demo: P2P chat and calls need a real account.'
              : "This browser can't make P2P connections.",
  );

  function start() {
    onClose();
    void p2p.start(c.pub);
  }
  function join() {
    onClose();
    void p2p.join(c.pub);
  }
</script>

<div class="page" role="dialog" aria-modal="true" aria-label="P2P Cha7" use:trapFocus>
  <header>
    <button type="button" class="icon-btn" aria-label="Close" onclick={onClose}><Icon name="back" /></button>
    <div class="title"><Icon name="p2p" /> P2P Cha7</div>
  </header>

  <div class="body">
    <section class="panel now">
      {#if here}
        <p><strong>{p2p.session?.state === 'connected' ? `A P2P chat with ${name} is open.` : p2p.session?.state === 'calling' ? `Waiting for ${name} to join…` : `Connecting to ${name}…`}</strong></p>
        <div class="seg">
          <button type="button" onclick={() => (onClose(), onOpenChat())}>Open</button>
          <button type="button" class="danger" onclick={() => (p2p.end(), onClose())}>End</button>
        </div>
      {:else if invite && can}
        <p><strong>{name} wants a P2P chat.</strong> {ipLine} Nothing is saved. It ends when either of you closes it.</p>
        <div class="seg">
          <button type="button" onclick={join}>Join</button>
          <button type="button" onclick={() => p2p.decline(c.pub)}>Decline</button>
        </div>
      {:else if can}
        <p>Peer to peer chat with {name} when you are both online. Not saved anywhere.</p>
        <p class="small">{ipLine} It ends when either of you closes it.</p>
        <button type="button" class="go" onclick={start}><Icon name="p2p" /> Start P2P chat</button>
      {:else}
        <p class="muted">{why}</p>
      {/if}
    </section>

    {#if can && !here}
      <section class="panel">
        <h2>No internet?</h2>
        <p class="small">
          {chats.status === 'online' ? '' : "You're offline. "}When you and {name} are together on the same wifi or hotspot, a P2P chat can start without any server: you scan each other's code.
        </p>
        <button type="button" class="go" onclick={onNear}><Icon name="qr" /> Nearby (no internet)</button>
      </section>
    {/if}

    <section class="panel">
      <h2>Privacy</h2>
      <label class="check">
        <input type="checkbox" checked={p2p.relayOnly} onchange={(e) => void chats.setP2pRelayOnly(e.currentTarget.checked)} />
        Relay only (hide my IP address)
      </label>
      <p class="muted small">
        On: every P2P chat and call goes through a relay (TURN), so contacts never see your IP address. A
        little slower, and none starts while the relay is unavailable. Turning it on ends an open P2P chat or call.
        For all your contacts; kept on this device (also in Settings › Privacy).
      </p>
    </section>

    <section class="panel">
      <h2>How it works</h2>
      <ul class="how">
        <li><strong>Direct.</strong> Your two browsers talk straight to each other (WebRTC data channel), encrypted end to end (DTLS). The cha7 server doesn't carry the chat.</li>
        <li><strong>Setting up.</strong> Two encrypted, signed cha7 messages (an offer and an answer) carry the connection details. They prove the other side is really {name}, so nobody in between can listen in.</li>
        <li><strong>Finding a path.</strong> A STUN server (Cloudflare) helps both sides find a direct path. When the networks block that (strict mobile or company networks), a TURN relay (Cloudflare) passes the encrypted traffic along. It can't read it.</li>
        <li><strong>Not saved.</strong> Messages live in memory only: nothing is stored on the server or on your devices, synced, backed up or exported.</li>
        <li><strong>Photos, voice notes, files.</strong> Up to 25 MB each, straight to {name}. Photos are shrunk and lose their location data; other files go as they are and can only be saved, not opened here.</li>
        <li><strong>Ends</strong> when either of you taps End, closes cha7, or leaves it in the background for more than a minute.</li>
        <li><strong>Both online.</strong> The other side must have cha7 open to see the request (no notification), and has a minute to join.</li>
      </ul>
    </section>
  </div>
</div>

<style>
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
  .go {
    align-self: flex-start;
    display: inline-flex;
    align-items: center;
    gap: 8px;
  }
  .seg {
    display: flex;
    gap: 8px;
  }
  .seg button {
    flex: 1;
  }
  .danger {
    color: var(--danger) !important;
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
</style>
