<script lang="ts">
  // The P2P chat with one contact: its own panel over the normal chat. Text
  // only, in memory only (see lib/p2p.svelte.ts). Nothing here is ever stored.
  import { onMount, tick } from 'svelte';
  import type { Chats } from '../lib/chats.svelte.ts';
  import { formatText } from '../lib/text.ts';
  import Icon from './Icon.svelte';

  let { chats, name, onHide }: { chats: Chats; name: string; onHide: () => void } = $props();

  const p2p = $derived(chats.p2p);
  const st = $derived(p2p.session?.state);
  let draft = $state('');
  let error = $state('');
  let log: HTMLOListElement | undefined = $state();
  let box: HTMLTextAreaElement | undefined = $state();

  const time = (ts: number) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  /** Phones and tablets: Enter makes a new line; the send button sends (as in the normal chat). */
  const touchKeyboard = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;

  // Phones: the keyboard of the normal chat may have left the page scrolled
  // (iPhone keeps that offset), which pushed this panel's top and bottom off
  // screen. Start from a clean, unscrolled screen.
  onMount(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    window.scrollTo(0, 0);
  });

  // The keyboard opening makes the list shorter: keep its bottom in view.
  // Restores the distance to the bottom both ways (no drift when it closes).
  let bottomGap = 0;
  $effect(() => {
    const el = log;
    if (!el || typeof ResizeObserver === 'undefined') return;
    let h = el.clientHeight;
    const ro = new ResizeObserver(() => {
      const nh = el.clientHeight;
      if (nh !== h) el.scrollTop = el.scrollHeight - nh - bottomGap;
      h = nh;
    });
    ro.observe(el);
    return () => ro.disconnect();
  });

  // New messages keep the view at the bottom.
  $effect(() => {
    void p2p.messages.length;
    void tick().then(() => log?.scrollTo({ top: log.scrollHeight }));
  });

  // Connected: cursor in the box, ready to type (not on touch screens: the keyboard would cover the chat).
  $effect(() => {
    if (st === 'connected' && !touchKeyboard) void tick().then(() => box?.focus({ preventScroll: true }));
  });

  $effect(() => {
    void draft;
    if (!box) return;
    box.style.height = 'auto';
    box.style.height = `${box.scrollHeight + 2}px`;
  });

  function send(e: SubmitEvent) {
    e.preventDefault();
    error = '';
    if (!draft.trim()) return;
    try {
      p2p.send(draft);
      draft = '';
    } catch (err) {
      error = err instanceof Error ? err.message : 'Send failed.';
    }
  }

  function onKey(e: KeyboardEvent) {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !touchKeyboard) {
      e.preventDefault();
      (e.currentTarget as HTMLTextAreaElement).form?.requestSubmit();
    }
  }
</script>

<section class="p2p" aria-label="P2P chat with {name}">
  <header>
    <button type="button" class="icon-btn" aria-label="Back to the normal chat" title="Back to the normal chat" onclick={onHide}><Icon name="back" /></button>
    <div class="title">
      <div class="name">{name}</div>
      <div class="sub">
        <span class="badge"><Icon name="p2p" /> P2P · not saved</span>
        <span role="status">{st === 'connected' ? 'Connected' : st === 'calling' ? `Waiting for ${name}…` : 'Connecting…'}</span>
      </div>
    </div>
    <button type="button" class="danger" onclick={() => p2p.end()}>End</button>
  </header>

  <ol class="log" bind:this={log} onscroll={() => log && (bottomGap = log.scrollHeight - log.scrollTop - log.clientHeight)}>
    {#each p2p.messages as m (m.id)}
      <li class:out={m.out}>
        <div class="wrap">
          <div class="bubble"><div class="text">{#each formatText(m.text) as p}{#if p.href}<a href={p.href} target="_blank" rel="noopener noreferrer">{p.text}</a>{:else if p.code}<code class="fc">{p.text}</code>{:else if p.b || p.i || p.s}<span class:fb={p.b} class:fi={p.i} class:fs={p.s}>{p.text}</span>{:else}{p.text}{/if}{/each}</div></div>
          <span class="time">{time(m.ts)}</span>
        </div>
      </li>
    {:else}
      <li class="empty">
        {st === 'connected'
          ? `${p2p.relayOnly ? 'Connected through the relay' : 'Connected'}. Messages here are not saved and are gone when the chat ends.`
          : st === 'calling'
            ? `Waiting for ${name} to join…`
            : 'Connecting…'}
      </li>
    {/each}
  </ol>

  {#if error}<p class="error" role="alert">{error}</p>{/if}

  <form class="composer" onsubmit={send}>
    <textarea
      bind:this={box}
      bind:value={draft}
      rows="1"
      placeholder={st === 'connected' ? 'P2P message' : 'Not connected yet'}
      onkeydown={onKey}
      aria-label="P2P message"
      disabled={st !== 'connected'}
    ></textarea>
    <button
      type="submit"
      class="icon-btn solid"
      onmousedown={(e) => e.preventDefault()}
      onpointerdown={(e) => e.preventDefault()}
      aria-label="Send"
      disabled={st !== 'connected' || draft.trim() === ''}><Icon name="send" /></button>
  </form>
</section>

<style>
  /* Covers the normal chat (header, messages, message box) while open. */
  .p2p {
    position: absolute;
    inset: 0;
    z-index: 6;
    display: flex;
    flex-direction: column;
    gap: 10px;
    background: var(--bg);
  }
  /* Phones (one screen at a time): cover the whole screen, sized to what is
     visible, so the message box is always on screen. */
  @media (max-width: 879px) {
    .p2p {
      position: fixed;
      inset: 0;
      height: var(--app-h, 100dvh);
      z-index: 40;
      padding: max(10px, env(safe-area-inset-top)) var(--pane-x, 12px) max(10px, env(safe-area-inset-bottom));
    }
  }
  header {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .title {
    flex: 1;
    min-width: 0;
  }
  .name {
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .sub {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 2px 8px;
    font-size: 0.75rem;
    color: var(--muted);
  }
  .badge {
    color: var(--green);
    font-weight: 600;
    white-space: nowrap;
  }
  header .danger {
    background: none;
    border: 1px solid color-mix(in srgb, var(--danger) 55%, transparent);
    color: var(--danger);
    padding: 6px 14px;
  }
  .log {
    flex: 1;
    min-height: 120px;
    overflow-y: auto;
    overflow-x: hidden;
    list-style: none;
    margin: 0 calc(-1 * var(--pane-x, 0px)) 0 0;
    padding: 4px var(--pane-x, 0px) 4px 0;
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
  .wrap {
    display: flex;
    flex-direction: column;
    gap: 2px;
    max-width: min(85%, 620px);
    min-width: 0;
  }
  .bubble {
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
  .text a {
    color: var(--green);
    text-decoration: none;
    overflow-wrap: anywhere;
  }
  .time {
    font-size: 0.68rem;
    color: var(--muted);
    padding: 0 4px;
  }
  .out .time {
    align-self: flex-end;
  }
  .empty {
    margin-block: auto; /* centred in the empty chat, not stuck at the top */
    color: var(--muted);
    justify-content: center;
    text-align: center;
    padding: 24px 12px;
  }
  .fb {
    font-weight: 700;
  }
  .fi {
    font-style: italic;
  }
  .fs {
    text-decoration: line-through;
  }
  .fc {
    font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
    font-size: 0.88em;
    background: rgba(255, 255, 255, 0.08);
    border-radius: 4px;
    padding: 1px 4px;
  }
  .composer {
    display: flex;
    gap: 6px;
    align-items: flex-end;
  }
  textarea {
    resize: none;
    max-height: 160px;
    border-radius: var(--radius-ctl);
    padding: 8px 12px;
  }
</style>
