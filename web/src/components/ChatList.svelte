<script lang="ts">
  import { displayName, type Chats } from '../lib/chats.svelte.ts';
  import { kvGet, kvSet, type Contact } from '../lib/db.ts';
  import { TAB_MIN_CHATS, inTab, isChatTab, isUnreadChat, type ChatTab } from '../lib/chatfilter.ts';
  import Icon from './Icon.svelte';

  let { chats, onOpen }: { chats: Chats; onOpen: (pub: string) => void } = $props();

  let filter = $state('');
  const q = $derived(filter.trim().toLowerCase());
  /** Name or last-message text, case-insensitive; empty filter matches everything. */
  const hit = (c: Contact) =>
    !q || displayName(c).toLowerCase().includes(q) || (c.group?.invite?.state.name ?? '').toLowerCase().includes(q) ||
    // A group that waits for my answer shows nothing of its chat, so its last line doesn't match either.
    // Nor does any last line while previews are hidden: a search must not tell what they say.
    (!c.group?.invite && !chats.hidePreviews && (c.lastText ?? '').toLowerCase().includes(q));

  // ---------- Tabs: All / Unread / Groups (lib/chatfilter.ts) ----------
  // Only on this device, and remembered here. Shown once there are enough
  // chats for a filter to be worth it; with fewer, the list is just the list.
  const TAB_KEY = 'chatTab';
  let picked = $state<ChatTab>('all');
  void kvGet<string>(TAB_KEY)
    .then((v) => {
      if (isChatTab(v)) picked = v;
    })
    .catch(() => {});
  function pickTab(t: ChatTab) {
    picked = t;
    void kvSet(TAB_KEY, t).catch(() => {});
  }
  const tabsShown = $derived(chats.sorted.length + chats.archived.length >= TAB_MIN_CHATS);
  /** The tab in use: the remembered one only while the tabs are on screen. */
  const tab = $derived<ChatTab>(tabsShown ? picked : 'all');
  /** In the tab? (The open chat stays in "Unread" while it is open: reading it must not make it jump away.) */
  const inView = (c: Contact) => inTab(c, tab, chats.active);
  const unreadChats = $derived([...chats.sorted, ...chats.archived].filter((c) => isUnreadChat(c)).length);
  const TABS: readonly { id: ChatTab; label: string }[] = [
    { id: 'all', label: 'All' },
    { id: 'unread', label: 'Unread' },
    { id: 'groups', label: 'Groups' },
  ];

  // Requests wait for an answer: they show in "All" and "Unread"; in "Groups", only the groups that ask.
  const requestsShown = $derived(chats.requests.filter((c) => hit(c) && (tab !== 'groups' || !!c.group)));
  const chatsShown = $derived(chats.sorted.filter((c) => hit(c) && inView(c)));
  // Archived chats: out of the list, behind one "Archived" entry at its end.
  // A new message doesn't bring a chat back; the entry shows how many are unread.
  // Inside a tab, the entry holds the archived chats of that tab only (and is gone when there are none).
  const archivedAll = $derived(chats.archived.filter(inView));
  const archivedShown = $derived(archivedAll.filter(hit));
  const archivedUnread = $derived(archivedAll.reduce((n, c) => n + (c.status === 'blocked' ? 0 : c.unread || (c.marked ? 1 : 0)), 0));
  let showArchived = $state(false);
  /** Open by a tap, and while a search finds something in there. */
  const archOpen = $derived(showArchived || (!!q && archivedShown.length > 0));

  /** Avatar colours (see `.avatar.tN`): the logo's four first, then eight more. */
  const TINTS = 12;
  /**
   * Avatar colour per chat: by the order chats were added (oldest first), so
   * no two chats share a colour until there are more than 12. Stable while
   * the list doesn't change; a removed chat shifts the ones added after it.
   */
  const tints = $derived.by(() => {
    const order = [...chats.contacts].sort((a, b) => a.added - b.added || (a.pub < b.pub ? -1 : 1));
    return new Map(order.map((c, i) => [c.pub, i % TINTS]));
  });
  const tint = (pub: string) => `t${tints.get(pub) ?? 0}`;

  const when = (ts: number) => {
    if (!ts) return '';
    const d = new Date(ts);
    const today = new Date();
    return d.toDateString() === today.toDateString()
      ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      : d.toLocaleDateString([], { day: 'numeric', month: 'short' });
  };
</script>

{#snippet chatRow(c: Contact)}
        <button type="button" class="row" class:active={chats.active === c.pub} aria-current={chats.active === c.pub ? 'true' : undefined} onclick={() => onOpen(c.pub)}>
          <span class="avatar {tint(c.pub)}" class:blocked={c.status === 'blocked'} aria-hidden="true">
            <!-- A group chat shows the group icon, a contact their initial. -->
            {#if c.group}<Icon name="group" />{:else}{[...displayName(c)][0]?.toUpperCase() ?? '?'}{/if}
          </span>
          <span class="mid">
            <span class="name"><span class="nm">{displayName(c)}</span>{#if c.verified && !c.group}<span class="vtick"><Icon name="verified" label="Safety number verified" /></span>{/if}</span>
            <span class="last">
              {#if c.status === 'blocked'}
                Blocked
              {:else if chats.calls.call?.peer === c.pub}
                <span class="you">{chats.calls.call.state === 'ringing' ? 'Is calling' : 'Call'}</span>
              {:else if chats.calls.notes[c.pub]?.kind === 'missed'}
                <span class="you">Missed call</span>
              {:else if chats.p2p.invites[c.pub]}
                <span class="you">Wants a P2P chat</span>
              {:else if chats.p2p.session?.peer === c.pub}
                <span class="you">P2P chat open</span>
              {:else if chats.hidePreviews}
                <!-- "Hide message previews": no text, no "Photo", only that something new is there. -->
                {#if c.unread}New {c.unread === 1 ? 'message' : 'messages'}{/if}
              {:else if c.lastText}
                {#if c.lastOut}<span class="you">You:</span>{' '}{/if}{c.lastText}
              {:else}
                No messages yet
              {/if}
            </span>
          </span>
          <span class="meta">
            <span class="time">
              {#if c.ttl}<Icon name="timer" label="Disappearing messages" />{/if}
              {#if c.pinned}<Icon name="pin" label="Pinned" />{/if}
              {#if c.muted}<Icon name="mute" label="Muted" />{/if}
              {when(c.lastTs)}
            </span>
            <span class="badges">
              <!-- Unread messages that mention me: shown even when the group is muted. -->
              {#if c.group?.mentions}<span class="badge at" title="You were mentioned"><Icon name="at" label="You were mentioned" /></span>{/if}
              {#if c.unread && c.status !== 'blocked'}<span class="badge" class:quiet={c.muted}>{c.unread}</span>
              {:else if c.marked && c.status !== 'blocked'}<span class="badge dot" class:quiet={c.muted} role="img" title="Marked as unread" aria-label="Marked as unread"></span>{/if}
            </span>
          </span>
        </button>
{/snippet}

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

{#if tabsShown}
  <div class="tabs" role="group" aria-label="Show chats">
    {#each TABS as t (t.id)}
      <button type="button" aria-pressed={tab === t.id} onclick={() => pickTab(t.id)}>
        {t.label}{#if t.id === 'unread' && unreadChats}<span class="n">{unreadChats}</span>{/if}
      </button>
    {/each}
  </div>
{/if}

<!-- Only the chats scroll: the search and the tabs above stay put, and so does the scroll bar. -->
<div class="lists">
  {#if requestsShown.length}
    <h3 class="section">Requests</h3>
    <ul class="list">
      {#each requestsShown as c (c.pub)}
        <li>
          <button type="button" class="row" class:active={chats.active === c.pub} aria-current={chats.active === c.pub ? 'true' : undefined} onclick={() => onOpen(c.pub)}>
            {#if c.group?.invite}
              <!-- A group that waits for my Join or Ignore: someone added me, or added me back. Nothing of it is shown. -->
              <span class="avatar req" aria-hidden="true"><Icon name="group" /></span>
              <span class="mid">
                <span class="name"><span class="nm">{c.group.invite.state.name}</span></span>
                <span class="last"><span class="you">{chats.memberName(c.group.invite.by, c.pub)} added you{c.group.out === 'invited' ? '' : ' back'}</span></span>
              </span>
              <span class="meta">
                <span class="time">{when(c.group.invite.at)}</span>
                <span class="badge">1</span>
              </span>
            {:else}
            <span class="avatar req" aria-hidden="true">?</span>
            <span class="mid">
              <span class="name"><span class="nm">{displayName(c)}</span></span>
              <span class="last">{chats.hidePreviews ? 'Message request' : c.lastText}</span>
            </span>
            <span class="meta">
              <span class="time">{when(c.lastTs)}</span>
              {#if c.unread}<span class="badge">{c.unread}</span>{/if}
            </span>
            {/if}
          </button>
        </li>
      {/each}
    </ul>
  {/if}

  {#if chatsShown.length}
    {#if requestsShown.length}<h3 class="section">Chats</h3>{/if}
    <ul class="list">
      {#each chatsShown as c (c.pub)}
        <li>{@render chatRow(c)}</li>
      {/each}
    </ul>
  {:else if q && !archivedShown.length}
    <p class="empty">No chats match “{filter.trim()}”.</p>
  {:else if !q && tab !== 'all' && !requestsShown.length && !archivedAll.length}
    <p class="empty">{tab === 'unread' ? 'No unread chats.' : 'No group chats yet.'}</p>
  {:else if !q && !requestsShown.length && !archivedAll.length}
    <p class="empty">
      No chats yet. Tap <strong>Add</strong> and paste a friend's contact link, or share yours from
      <strong>Settings</strong>.
    </p>
  {/if}

  {#if archivedAll.length && (!q || archivedShown.length)}
    <button type="button" class="row archrow" aria-expanded={archOpen} onclick={() => (showArchived = !showArchived)}>
      <span class="avatar req" aria-hidden="true"><Icon name="archive" /></span>
      <span class="mid">
        <span class="name"><span class="nm">Archived</span></span>
        <span class="last">{archivedAll.length === 1 ? '1 chat' : `${archivedAll.length} chats`}</span>
      </span>
      <span class="meta">
        {#if archivedUnread}<span class="badge" title="Unread in archived chats">{archivedUnread}</span>{/if}
      </span>
    </button>
    {#if archOpen}
      <ul class="list arch">
        {#each archivedShown as c (c.pub)}
          <li>{@render chatRow(c)}</li>
        {/each}
      </ul>
    {/if}
  {/if}
</div>

<style>
  .filter,
  .tabs {
    flex-shrink: 0;
  }
  .lists {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    overflow-x: hidden;
  }
  .filter {
    position: sticky;
    top: 0;
    z-index: 1;
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 0 0 6px;
    padding: 4px 10px;
    background: var(--panel-2);
    border: 1px solid transparent;
    border-radius: var(--radius-ctl);
    color: var(--muted);
  }
  .filter input {
    flex: 1;
    min-width: 0;
    background: transparent;
    border: 0;
    color: var(--text);
    padding: 4px 0;
    min-height: 34px; /* with the box's padding: a 44 px field */
  }
  .filter input:focus {
    outline: none;
  }
  .filter:focus-within {
    border-color: var(--accent);
  }
  /* All / Unread / Groups: small pills under the search field. */
  .tabs {
    display: flex;
    gap: 6px;
    margin: 0 0 6px;
  }
  .tabs button {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 4px 12px;
    border-radius: 999px;
    background: var(--panel-2);
    color: var(--muted);
    font-size: 0.85rem;
    font-weight: 500;
  }
  .tabs button:hover {
    color: var(--text);
  }
  .tabs button[aria-pressed='true'] {
    background: color-mix(in srgb, var(--green) 22%, var(--panel-2));
    color: var(--text);
  }
  .tabs .n {
    font-size: 0.72rem;
    font-weight: 700;
    color: var(--attn);
  }
  .you {
    color: var(--muted);
  }
  .section {
    margin: 10px 8px 2px;
    font-size: 0.72rem;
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
    border-radius: var(--radius-ctl);
    padding: 9px 8px;
    text-align: left;
    font-weight: 400;
  }
  .row:hover {
    background: var(--panel);
  }
  .row.active {
    background: var(--panel-2);
    box-shadow: inset 3px 0 0 var(--green);
  }
  .avatar {
    width: 44px;
    height: 44px;
    border-radius: 50%;
    background: var(--panel-2);
    color: var(--text);
    font-size: 1.05rem;
    display: grid;
    place-items: center;
    font-weight: 700;
    flex-shrink: 0;
  }
  /* Avatars: the logo's four colours, then eight more, solid, letter in a readable ink. */
  .avatar.t0 {
    background: var(--blue);
    color: #0b0d12;
  }
  .avatar.t1 {
    background: var(--red);
    color: #fff;
  }
  .avatar.t2 {
    background: var(--green);
    color: #0b0d12;
  }
  .avatar.t3 {
    background: var(--yellow);
    color: #0b0d12;
  }
  .avatar.t4 {
    background: #e07bd6;
    color: #0b0d12;
  }
  .avatar.t5 {
    background: #f08c3c;
    color: #0b0d12;
  }
  .avatar.t6 {
    background: #4fc3d9;
    color: #0b0d12;
  }
  .avatar.t7 {
    background: #a98bf0;
    color: #0b0d12;
  }
  .avatar.t8 {
    background: #9bc53d;
    color: #0b0d12;
  }
  .avatar.t9 {
    background: #8a5a44;
    color: #fff;
  }
  .avatar.t10 {
    background: #2f8f86;
    color: #fff;
  }
  .avatar.t11 {
    background: #c9b8a0;
    color: #0b0d12;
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
    display: flex;
    align-items: center;
    font-weight: 600;
    letter-spacing: -0.005em;
    min-width: 0;
  }
  .nm {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  /* The verified tick next to a contact's name. */
  .vtick {
    display: inline-flex;
    flex-shrink: 0;
    margin-left: 5px;
    color: var(--green);
    font-size: 0.8em;
  }
  /* "Archived": one entry under the chats; a tap shows what is in it. */
  .archrow {
    margin-top: 4px;
    color: var(--muted);
  }
  .archrow .name {
    font-weight: 500;
  }
  .list.arch {
    margin-left: 8px;
    border-left: 2px solid var(--border);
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
    background: var(--attn);
    color: var(--attn-ink);
    border-radius: 999px;
    font-size: 0.75rem;
    font-weight: 700;
    padding: 0 7px;
    min-width: 20px;
    text-align: center;
  }
  /* Marked as unread: a dot, no number. */
  .badge.dot {
    width: 12px;
    height: 12px;
    min-width: 0;
    padding: 0;
  }
  .badge.quiet {
    background: var(--panel-2);
    color: var(--muted);
  }
  .badges {
    display: flex;
    align-items: center;
    gap: 4px;
  }
  /* "@": an unread message mentions me. */
  .badge.at {
    display: inline-grid;
    place-items: center;
    padding: 0 5px;
    min-height: 18px;
    font-size: 0.7rem;
  }
  .empty {
    color: var(--muted);
    text-align: center;
    padding: 40px 16px;
  }
</style>
