<script lang="ts">
  import { tick } from 'svelte';
  import { displayName, type Chats } from '../lib/chats.svelte.ts';
  import { safetyNumber } from '../lib/safety.ts';
  import type { Message } from '../lib/db.ts';

  let { chats, myPub, onBack }: { chats: Chats; myPub: string; onBack: () => void } = $props();

  const c = $derived(chats.activeContact);
  let draft = $state('');
  let error = $state('');
  let info = $state(false);
  let alias = $state('');
  let safety = $state('');
  let confirmDelete = $state(false);
  let log: HTMLOListElement | undefined = $state();
  let box: HTMLTextAreaElement | undefined = $state();
  /** Only follow new messages if the user is already near the bottom. */
  let stick = true;

  const time = (ts: number) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const day = (ts: number) => {
    const d = new Date(ts);
    const now = new Date();
    const y = new Date(now);
    y.setDate(now.getDate() - 1);
    if (d.toDateString() === now.toDateString()) return 'Today';
    if (d.toDateString() === y.toDateString()) return 'Yesterday';
    return d.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short', year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric' });
  };
  const newDay = (i: number) =>
    i === 0 || new Date(chats.messages[i - 1].ts).toDateString() !== new Date(chats.messages[i].ts).toDateString();

  const TICKS: Record<string, string> = { sent: '✓', delivered: '✓✓', read: '✓✓' };
  const label = (st: string) =>
    st === 'sending'
      ? chats.status === 'online' ? 'Sending' : 'Waiting for connection'
      : ({ sent: 'Sent', delivered: 'Delivered', read: 'Read' } as Record<string, string>)[st] ?? '';

  $effect(() => {
    void chats.messages.length;
    if (stick) tick().then(() => log?.scrollTo({ top: log.scrollHeight }));
  });

  // Opening a chat always starts at the bottom.
  $effect(() => {
    void chats.active;
    stick = true;
  });

  function onScroll() {
    if (log) stick = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  }

  // Grow the message box with its content (up to the CSS max-height).
  $effect(() => {
    void draft;
    if (!box) return;
    box.style.height = 'auto';
    box.style.height = `${box.scrollHeight + 2}px`;
  });

  function onEsc(e: KeyboardEvent) {
    if (e.key === 'Escape' && !info) onBack();
  }

  $effect(() => {
    if (info && c) {
      alias = c.alias;
      safetyNumber(myPub, c.pub).then((s) => (safety = s));
    }
  });

  async function send(e: SubmitEvent) {
    e.preventDefault();
    if (!c || !draft.trim()) return;
    error = '';
    chats.error = '';
    stick = true;
    const text = draft;
    draft = '';
    try {
      await chats.send(c.pub, text);
    } catch (err) {
      error = err instanceof Error ? err.message : 'Send failed.';
    }
  }

  async function retry(m: Message) {
    error = '';
    chats.error = '';
    try {
      await chats.retry(m);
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

<svelte:window onkeydown={onEsc} />

{#if c}
  <section class="chat">
    <header>
      <button type="button" class="ghost back" onclick={onBack} aria-label="Back to chats">←</button>
      <div class="title">
        <div class="name">{displayName(c)}</div>
        <div class="sub">🔒 End-to-end encrypted</div>
        {#if c.alias && c.name && c.alias !== c.name}<div class="sub">calls themselves “{c.name}”</div>{/if}
      </div>
      <button type="button" class="ghost" aria-pressed={info} onclick={() => (info = !info)}>Info</button>
    </header>

    {#if info}
      <div class="panel">
        <label for="alias">Name on this device</label>
        <div class="row">
          <input id="alias" bind:value={alias} maxlength="64" placeholder={c.name || 'Name'} />
          <button type="button" onclick={() => chats.rename(c.pub, alias)}>Save</button>
        </div>
        <span class="label">Safety number</span>
        <code class="safety">{safety}</code>
        <p class="muted small">
          Ask {displayName(c)} to open this screen. If both numbers match, nobody swapped your contact links.
        </p>
        <div class="row">
          {#if c.status === 'blocked'}
            <button type="button" class="ghost" onclick={() => chats.unblock(c.pub)}>Unblock</button>
          {:else}
            <button type="button" class="ghost danger" onclick={() => chats.block(c.pub)}>Block</button>
          {/if}
          {#if confirmDelete}
            <button type="button" class="ghost danger" onclick={() => chats.remove(c.pub).then(onBack)}>
              Yes, delete chat
            </button>
            <button type="button" class="ghost" onclick={() => (confirmDelete = false)}>Keep</button>
          {:else}
            <button type="button" class="ghost danger" onclick={() => (confirmDelete = true)}>Delete chat</button>
          {/if}
        </div>
        <p class="muted small">Deleting removes the history on this device only. It can't be undone.</p>
      </div>
    {/if}

    {#if c.status === 'request'}
      <div class="banner">
        <span><strong>{displayName(c)}</strong> isn't in your contacts. Accept to keep chatting, or block.</span>
        <div class="row">
          <button type="button" onclick={() => chats.accept(c.pub)}>Accept</button>
          <button type="button" class="ghost danger" onclick={() => chats.block(c.pub)}>Block</button>
        </div>
      </div>
    {:else if c.status === 'blocked'}
      <div class="banner">
        <span>You blocked this contact. Their messages are dropped.</span>
        <button type="button" class="ghost" onclick={() => chats.unblock(c.pub)}>Unblock</button>
      </div>
    {/if}

    <ol class="log" bind:this={log} onscroll={onScroll}>
      {#each chats.messages as m, i (m.id)}
        {#if newDay(i)}<li class="day"><span>{day(m.ts)}</span></li>{/if}
        <li class:out={m.out}>
          <div class="bubble">
            <div class="text">{m.text}</div>
            <div class="time">
              {time(m.ts)}
              {#if m.out}
                {#if m.status === 'failed'}
                  <button type="button" class="link retry" onclick={() => retry(m)}>Not sent · retry</button>
                {:else if m.status === 'sending'}
                  <span class="tick" title={label(m.status)} aria-label={label(m.status)}>🕓</span>
                {:else}
                  <span class="tick" class:read={m.status === 'read'} title={label(m.status)} aria-label={label(m.status)}>{TICKS[m.status] ?? ''}</span>
                {/if}
              {/if}
            </div>
          </div>
        </li>
      {:else}
        <li class="empty">Say hi to {displayName(c)}.</li>
      {/each}
    </ol>

    {#if error || chats.error}<p class="error" role="alert">{error || chats.error}</p>{/if}
    {#if chats.status !== 'online' && chats.queued}
      <p class="muted small" role="status">Offline. {chats.queued} waiting to send when you're back online.</p>
    {/if}

    <form class="composer" onsubmit={send}>
      <textarea
        bind:this={box}
        bind:value={draft}
        rows="1"
        placeholder={c.status === 'blocked' ? 'Unblock to send messages' : 'Message'}
        onkeydown={onKey}
        aria-label="Message"
        disabled={c.status === 'blocked'}
      ></textarea>
      <button type="submit" disabled={c.status === 'blocked' || draft.trim() === ''}>Send</button>
    </form>
  </section>
{/if}

<style>
  .chat {
    display: flex;
    flex-direction: column;
    gap: 10px;
    flex: 1;
    min-height: 0;
  }
  header {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .back {
    padding: 6px 12px;
  }
  .title {
    flex: 1;
    min-width: 0;
  }
  .name {
    font-weight: 700;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .sub {
    font-size: 0.75rem;
    color: var(--muted);
  }
  .row {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
    align-items: center;
  }
  .label {
    font-size: 0.85rem;
    color: var(--muted);
  }
  .safety {
    font-size: 1rem;
    letter-spacing: 0.05em;
    word-spacing: 0.3em;
    line-height: 1.7;
  }
  .danger {
    color: var(--danger) !important;
  }
  .banner {
    display: flex;
    flex-direction: column;
    gap: 8px;
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 10px 12px;
    font-size: 0.9rem;
  }
  .log {
    flex: 1;
    min-height: 120px;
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
  .text {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .time {
    font-size: 0.7rem;
    color: var(--muted);
    text-align: right;
    display: flex;
    gap: 6px;
    justify-content: flex-end;
    align-items: center;
  }
  .tick {
    letter-spacing: -0.2em;
  }
  .tick.read {
    color: #6fd3ff;
  }
  .retry {
    font-size: 0.7rem;
    color: var(--danger);
    padding: 0;
  }
  .empty {
    color: var(--muted);
    justify-content: center;
    padding: 24px 0;
  }
  .day {
    justify-content: center;
    margin: 6px 0;
  }
  .day span {
    font-size: 0.75rem;
    color: var(--muted);
    background: var(--panel);
    border-radius: 999px;
    padding: 2px 10px;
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
