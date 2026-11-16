<script lang="ts">
  // PHASE 0 test screen: one throwaway identity per tab, paste the other
  // tab's key, exchange plaintext. Real onboarding and contacts come later.
  import { onDestroy } from 'svelte';
  import { loadOrCreateIdentity } from './lib/identity.ts';
  import { Inbox, type Status } from './lib/inbox.ts';
  import { PUBKEY_RE } from '@cha7/shared';

  interface Line {
    key: string;
    out: boolean;
    peer: string;
    text: string;
    ts: number;
  }

  const me = loadOrCreateIdentity();
  let status = $state<Status>('connecting');
  let peer = $state('');
  let draft = $state('');
  let error = $state('');
  let copied = $state(false);
  let lines = $state<Line[]>([]);

  const peerValid = $derived(PUBKEY_RE.test(peer.trim()));
  const short = (k: string) => `${k.slice(0, 6)}…${k.slice(-4)}`;
  const time = (ts: number) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

  const inbox = new Inbox(me, {
    onStatus: (s) => (status = s),
    onMessage: (m) => {
      lines.push({ key: `in:${m.from}:${m.id}`, out: false, peer: m.from, text: m.text, ts: m.ts });
      if (!peer) peer = m.from;
    },
  });
  inbox.start();
  onDestroy(() => inbox.stop());

  async function copyKey() {
    try {
      await navigator.clipboard.writeText(me.pub);
      copied = true;
      setTimeout(() => (copied = false), 1500);
    } catch {
      error = 'Could not copy. Select the key and copy it by hand.';
    }
  }

  async function send(e: SubmitEvent) {
    e.preventDefault();
    error = '';
    const to = peer.trim();
    const text = draft;
    try {
      const id = await inbox.send(to, text);
      lines.push({ key: `out:${id}`, out: true, peer: to, text, ts: Date.now() });
      draft = '';
    } catch (err) {
      error = err instanceof Error ? err.message : 'Send failed.';
    }
  }

  function onKey(e: KeyboardEvent) {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      (e.currentTarget as HTMLTextAreaElement).form?.requestSubmit();
    }
  }
</script>

<main>
  <header>
    <div class="brand">cha7 <span class="tag">phase 0</span></div>
    <div class="status {status}" aria-live="polite">
      <span class="dot"></span>{status}
    </div>
  </header>

  <section class="me">
    <span class="label">Your key</span>
    <code>{me.pub}</code>
    <button type="button" onclick={copyKey}>{copied ? 'Copied' : 'Copy'}</button>
  </section>

  <section class="peer">
    <label for="peer" class="label">Send to</label>
    <input
      id="peer"
      bind:value={peer}
      placeholder="Paste the other tab's key"
      autocomplete="off"
      spellcheck="false"
      class:invalid={peer.length > 0 && !peerValid}
    />
  </section>

  <ol class="log">
    {#each lines as l (l.key)}
      <li class:out={l.out}>
        <div class="bubble">
          {#if !l.out}<div class="from">{short(l.peer)}</div>{/if}
          <div class="text">{l.text}</div>
          <div class="time">{time(l.ts)}</div>
        </div>
      </li>
    {:else}
      <li class="empty">No messages yet. Open a second tab, copy its key here, and say hi.</li>
    {/each}
  </ol>

  {#if error}<p class="error" role="alert">{error}</p>{/if}

  <form class="composer" onsubmit={send}>
    <textarea bind:value={draft} rows="1" placeholder="Message" onkeydown={onKey} aria-label="Message"></textarea>
    <button type="submit" disabled={!peerValid || draft.trim() === ''}>Send</button>
  </form>
</main>

<style>
  main {
    display: flex;
    flex-direction: column;
    height: 100%;
    max-width: 760px;
    margin: 0 auto;
    padding: 12px 16px;
    gap: 10px;
  }
  header {
    display: flex;
    justify-content: space-between;
    align-items: center;
  }
  .brand {
    font-weight: 700;
    font-size: 1.25rem;
    letter-spacing: 0.02em;
  }
  .tag {
    font-size: 0.7rem;
    font-weight: 600;
    color: var(--muted);
    border: 1px solid var(--border);
    border-radius: 999px;
    padding: 1px 8px;
    vertical-align: middle;
  }
  .status {
    display: flex;
    align-items: center;
    gap: 6px;
    color: var(--muted);
    font-size: 0.85rem;
  }
  .dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--muted);
  }
  .status.online .dot {
    background: var(--accent);
  }
  .status.offline .dot {
    background: var(--danger);
  }
  .label {
    color: var(--muted);
    font-size: 0.8rem;
    white-space: nowrap;
  }
  .me,
  .peer {
    display: flex;
    align-items: center;
    gap: 8px;
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 8px 10px;
    min-width: 0;
  }
  code {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 0.85rem;
    user-select: all;
  }
  input,
  textarea {
    flex: 1;
    min-width: 0;
    background: var(--panel-2);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 8px 10px;
  }
  input.invalid {
    border-color: var(--danger);
  }
  button {
    background: var(--accent);
    color: var(--accent-ink);
    border: 0;
    border-radius: 8px;
    padding: 8px 14px;
    font-weight: 600;
    cursor: pointer;
  }
  button:disabled {
    opacity: 0.4;
    cursor: default;
  }
  .log {
    flex: 1;
    overflow-y: auto;
    list-style: none;
    margin: 0;
    padding: 4px 0;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .log li {
    display: flex;
  }
  .log li.out {
    justify-content: flex-end;
  }
  .bubble {
    max-width: 78%;
    background: var(--in);
    border-radius: var(--radius);
    padding: 6px 10px;
  }
  .out .bubble {
    background: var(--out);
  }
  .from {
    font-size: 0.75rem;
    color: var(--accent);
  }
  .text {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .time {
    font-size: 0.7rem;
    color: var(--muted);
    text-align: right;
  }
  .empty {
    color: var(--muted);
    justify-content: center;
    padding: 24px 0;
    text-align: center;
  }
  .error {
    color: var(--danger);
    margin: 0;
    font-size: 0.9rem;
  }
  .composer {
    display: flex;
    gap: 8px;
    align-items: flex-end;
  }
  textarea {
    resize: none;
    max-height: 160px;
  }
</style>
