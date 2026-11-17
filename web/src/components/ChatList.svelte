<script lang="ts">
  import { displayName, type Chats } from '../lib/chats.svelte.ts';
  import type { Contact } from '../lib/db.ts';
  import Icon from './Icon.svelte';

  let { chats, onOpen }: { chats: Chats; onOpen: (pub: string) => void } = $props();

  let filter = $state('');
  const q = $derived(filter.trim().toLowerCase());
  /** Name or last-message text, case-insensitive; empty filter matches everything. */
  const hit = (c: Contact) =>
    !q || displayName(c).toLowerCase().includes(q) || (c.lastText ?? '').toLowerCase().includes(q);
  const requestsShown = $derived(chats.requests.filter(hit));
  const chatsShown = $derived(chats.sorted.filter(hit));

  const when = (ts: number) => {
    if (!ts) return '';
    const d = new Date(ts);
    const today = new Date();
    return d.toDateString() === today.toDateString()
      ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      : d.toLocaleDateString([], { day: 'numeric', month: 'short' });
  };
</script>

<div class="filter" role="search">
  <Icon name="search" />
  <input
    bind:value={filter}
    type="search"
    placeholder="Search chats"
    aria-label="Search chats"
    autocomplete="off" />
  {#if filter}
    <button type="button" class="icon-btn" aria-label="Clear search" onclick={() => (filter = '')}><Icon name="close" /></button>
  {/if}
</div>

{#if requestsShown.length}
  <h3 class="section">Message requests</h3>
  <ul class="list">
    {#each requestsShown as c (c.pub)}
      <li>
        <button type="button" class="row" onclick={() => onOpen(c.pub)}>
          <span class="avatar req" aria-hidden="true">?</span>
          <span class="mid">
            <span class="name">{displayName(c)}</span>
            <span class="last">{c.lastText}</span>
          </span>
          <span class="meta">
            <span class="time">{when(c.lastTs)}</span>
            {#if c.unread}<span class="badge">{c.unread}</span>{/if}
          </span>
        </button>
      </li>
    {/each}
  </ul>
{/if}

{#if chatsShown.length}
  {#if requestsShown.length}<h3 class="section">Chats</h3>{/if}
  <ul class="list">
    {#each chatsShown as c (c.pub)}
      <li>
        <button type="button" class="row" onclick={() => onOpen(c.pub)}>
          <span class="avatar" class:blocked={c.status === 'blocked'} aria-hidden="true">
            {[...displayName(c)][0]?.toUpperCase() ?? '?'}
          </span>
          <span class="mid">
            <span class="name">{displayName(c)}</span>
            <span class="last">
              {#if c.status === 'blocked'}
                Blocked
              {:else if c.lastText}
                {#if c.lastOut}<span class="you">You: </span>{/if}{c.lastText}
              {:else}
                No messages yet
              {/if}
            </span>
          </span>
          <span class="meta">
            <span class="time">
              {#if c.pinned}<Icon name="pin" label="Pinned" />{/if}
              {#if c.muted}<Icon name="mute" label="Muted" />{/if}
              {when(c.lastTs)}
            </span>
            {#if c.unread && c.status !== 'blocked'}<span class="badge">{c.unread}</span>{/if}
          </span>
        </button>
      </li>
    {/each}
  </ul>
{:else if q}
  <p class="empty">No chats match “{filter.trim()}”.</p>
{:else if !requestsShown.length}
  <p class="empty">
    No chats yet. Tap <strong>Add</strong> and paste a friend's contact link, or share yours from
    <strong>Me</strong>.
  </p>
{/if}

<style>
  .filter {
    position: sticky;
    top: 0;
    z-index: 1;
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 0 4px 6px;
    padding: 6px 10px;
    background: var(--panel);
    border-radius: var(--radius);
    color: var(--muted);
  }
  .filter input {
    flex: 1;
    min-width: 0;
    background: transparent;
    border: 0;
    color: var(--text);
    padding: 4px 0;
  }
  .filter input:focus {
    outline: none;
  }
  .you {
    color: var(--muted);
  }
  .section {
    margin: 8px 4px 0;
    font-size: 0.8rem;
    font-weight: 600;
    color: var(--muted);
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }
  .list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
  }
  .row {
    width: 100%;
    display: flex;
    align-items: center;
    gap: 12px;
    background: transparent;
    color: var(--text);
    border-radius: var(--radius);
    padding: 10px 8px;
    text-align: left;
    font-weight: 400;
  }
  .row:hover {
    background: var(--panel);
  }
  .avatar {
    width: 44px;
    height: 44px;
    border-radius: 50%;
    background: var(--out);
    color: var(--text);
    display: grid;
    place-items: center;
    font-weight: 700;
    flex-shrink: 0;
  }
  .avatar.req {
    background: var(--panel-2);
    color: var(--muted);
  }
  .avatar.blocked {
    background: var(--panel-2);
    color: var(--danger);
  }
  .mid {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
  }
  .name {
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .last {
    color: var(--muted);
    font-size: 0.9rem;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .meta {
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 4px;
  }
  .time {
    display: flex;
    align-items: center;
    gap: 4px;
    font-size: 0.75rem;
    color: var(--muted);
  }
  .badge {
    background: var(--accent);
    color: var(--accent-ink);
    border-radius: 999px;
    font-size: 0.75rem;
    font-weight: 700;
    padding: 0 7px;
    min-width: 20px;
    text-align: center;
  }
  .empty {
    color: var(--muted);
    text-align: center;
    padding: 40px 16px;
  }
</style>
