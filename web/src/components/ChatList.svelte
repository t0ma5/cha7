<script module lang="ts">
  /** Was anything starred when the list last knew? Kept while the app runs, so the tabs are there at once when the list is drawn anew. */
  let starredSeen = false;
</script>

<script lang="ts">
  import { displayName, type Chats } from '../lib/chats.svelte.ts';
  import { SEARCH_ALL_MAX, STARRED_MAX, anyStarred, kvGet, kvSet, listStarredAll, onMessagesChanged, searchAll, searchHit, type Contact, type Message } from '../lib/db.ts';
  import { inTab, isChatTab, isUnreadChat, tabsWanted, type ChatTab } from '../lib/chatfilter.ts';
  import { chatActs, type ChatAct } from '../lib/chatmenu.ts';
  import { dragsFiles, takesFiles } from '../lib/sharein.ts';
  import { preview } from '../lib/batch.ts';
  import { shortLinks } from '../lib/text.ts';
  import { plainText } from '../lib/markdown.ts';
  import { tagQuery } from '../lib/tags.ts';
  import { onDestroy, onMount, tick, untrack } from 'svelte';
  import Icon from './Icon.svelte';
  import Avatar from './Avatar.svelte';
  import ChatMenu from './ChatMenu.svelte';
  import MuteSheet from './MuteSheet.svelte';
  import { clockNow } from '../lib/clock.ts';
  import { muteText } from '../lib/mute.ts';
  import { openLayer } from '../lib/backstack.ts';

  let {
    chats,
    onOpen,
    onOpenAt,
    onLeave,
    onFiles,
  }: {
    chats: Chats;
    onOpen: (pub: string) => void;
    /** Close the open chat (back to the list): "Mark as unread" on the chat that is open. */
    onLeave: () => void;
    /** Files dropped on a chat: it opens with them in the preview (nothing is sent before Send). */
    onFiles: (pub: string, files: File[]) => void;
    /** Open a chat at one of its messages (a hit of the search across all chats). */
    onOpenAt: (pub: string, id: string) => void;
  } = $props();

  let filter = $state('');
  const q = $derived(filter.trim().toLowerCase());
  /** Name or last-message text, case-insensitive; empty filter matches everything. */
  const hit = (c: Contact) =>
    !q || displayName(c).toLowerCase().includes(q) || (c.group?.invite?.state.name ?? '').toLowerCase().includes(q) ||
    // A group that waits for my answer shows nothing of its chat, so its last line doesn't match either.
    // Nor does any last line while previews are hidden: a search must not tell what they say.
    (!c.group?.invite && !chats.hidePreviews && (c.lastText ?? '').toLowerCase().includes(q));

  // ---------- Tabs: All / Unread / Groups / Starred (lib/chatfilter.ts) ----------
  // Only on this device, and remembered here. Shown once there are enough
  // chats for a filter to be worth it, or a message is starred ("Starred" is
  // the way to it); with fewer and none, the list is just the list.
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
  /** A message is starred in a chat that is shown (read from the database below; until then, what was last known). */
  let anyStar = $state(starredSeen);
  const tabsDue = $derived(tabsWanted(chats.sorted.length + chats.archived.length, anyStar));
  // Once on screen, the tabs stay until the list is drawn anew: when the last star goes (or a sixth chat),
  // nothing moves under the finger, and "Starred" stays open, empty, until another tab is picked.
  let tabsKept = $state(false);
  $effect(() => {
    if (tabsDue) tabsKept = true;
  });
  const tabsShown = $derived(tabsDue || tabsKept);
  /** The tab in use: the remembered one only while the tabs are on screen. */
  const tab = $derived<ChatTab>(tabsShown ? picked : 'all');
  /** In the tab? (The open chat stays in "Unread" while it is open: reading it must not make it jump away.) */
  const inView = (c: Contact) => inTab(c, tab, chats.active);
  const unreadChats = $derived([...chats.sorted, ...chats.archived].filter((c) => isUnreadChat(c)).length);
  const TABS: readonly { id: ChatTab; label: string }[] = [
    { id: 'all', label: 'All' },
    { id: 'unread', label: 'Unread' },
    { id: 'groups', label: 'Groups' },
    { id: 'starred', label: 'Starred' },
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
  let archList: HTMLUListElement | undefined = $state();
  /** A tap on "Archived": opened, its chats are brought into view (else nothing seems to happen). */
  async function toggleArchived() {
    showArchived = !showArchived;
    if (!showArchived) return;
    await tick();
    archList?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }
  /** The last message's line with its links drawn short, as in a bubble (the stored line is cut at 120). */
  const lastShown = (c: Contact) => shortLinks(c.lastText ?? '', (c.lastText ?? '').length >= 120);
  /** Open by a tap, and while a search finds something in there. */
  const archOpen = $derived(showArchived || (!!q && archivedShown.length > 0));

  const when = (ts: number) => {
    if (!ts) return '';
    const d = new Date(ts);
    const today = new Date();
    return d.toDateString() === today.toDateString()
      ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      : d.toLocaleDateString([], { day: 'numeric', month: 'short' });
  };
  /** A found message's date: with the year when it is not this one. */
  const whenHit = (ts: number) => {
    const d = new Date(ts);
    return d.getFullYear() === new Date().getFullYear() ? when(ts) : d.toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' });
  };

  // ---------- Messages: the search across all chats (db.ts `searchAll`) ----------
  // From two characters on, under the chats found by name: every message
  // whose text, caption or file name has the words, in every chat, newest
  // first. A search that is one tag (`#plans`) lists the messages that carry
  // that tag. One walk over the stored messages: hits show as they are found,
  // it stops at 500, and a new keystroke cancels the walk that is running.
  const MSG_MIN = 2;
  const MSG_WAIT_MS = 250;
  /** A message as a row of the list: a hit of the search, or a starred one. */
  interface MsgHit {
    peer: string;
    id: string;
    ts: number;
    out: boolean;
    /** Group chat: who sent it (received messages only). */
    from?: string;
    line: string;
  }
  const toHit = (m: Message, query: string): MsgHit => ({ peer: m.peer, id: m.id, ts: m.ts, out: m.out, ...(m.from ? { from: m.from } : {}), line: hitLine(m, query) });
  let hits = $state.raw<MsgHit[]>([]);
  /** The walk is running (or about to): the section says so. */
  let msgBusy = $state(false);
  /** The search the hits on screen answer. */
  let msgFor = $state('');
  let msgRun = 0;
  let msgTimer: ReturnType<typeof setTimeout> | undefined;

  /**
   * The line of a hit: the text around the words found (a file or a contact: its name).
   * No search (a starred message): the start of its text. A message without text says what it is
   * ("Photo", "Voice message", a file's name), as the chat list does.
   */
  function hitLine(m: Message, query: string): string {
    // "Hide message previews": a hit says where it is, not what it says.
    if (chats.hidePreviews) return 'Message';
    const tag = tagQuery(query);
    const needle = tag === null ? query : `#${tag}`;
    const raw = m.text ?? '';
    const i = raw.toLowerCase().indexOf(needle);
    if (!raw) return preview(m) || 'Message';
    // Only the part around the hit is read (a note can be a megabyte long).
    const from = Math.max(0, i - 80);
    const piece = plainText(raw.slice(from, from + 500)).replace(/\s+/g, ' ').trim();
    const j = piece.toLowerCase().indexOf(needle);
    const start = j > 40 ? j - 30 : 0;
    const cut = piece.slice(start, start + 140);
    const head = m.kind === 'file' && m.media?.fname && i < 0 ? `${m.media.fname}: ` : '';
    return `${head}${from > 0 || start > 0 ? '…' : ''}${cut}`;
  }

  $effect(() => {
    // In "Starred" the search field filters the starred messages: no walk over everything.
    const query = tab === 'starred' ? '' : q;
    clearTimeout(msgTimer);
    const run = ++msgRun; // whatever was running stops at its next row
    if (query.length < MSG_MIN) {
      hits = [];
      msgBusy = false;
      msgFor = '';
      return;
    }
    msgBusy = true;
    msgTimer = setTimeout(() => {
      // The chats on this device (not a group that still waits for my Join: nothing of it is shown).
      const open = new Set(chats.contacts.filter((c) => !c.group?.invite).map((c) => c.pub));
      const found: MsgHit[] = [];
      let drawn = 0;
      const draw = () => {
        drawn = Date.now();
        hits = [...found];
        msgFor = query;
      };
      searchAll(
        query,
        (m) => {
          if (run !== msgRun) return false;
          found.push(toHit(m, query));
          if (Date.now() - drawn > 150) draw();
          return true;
        },
        SEARCH_ALL_MAX,
        (peer) => open.has(peer),
      )
        .catch(() => 0)
        .then(() => {
          if (run !== msgRun) return;
          draw();
          msgBusy = false;
        });
    }, MSG_WAIT_MS);
  });
  onDestroy(() => {
    clearTimeout(msgTimer);
    msgRun++;
  });
  const byPub = $derived(new Map(chats.contacts.map((c) => [c.pub, c])));
  /** Hits of chats still on this device (a chat removed while the list is up takes its hits along). */
  const hitsShown = $derived(q.length >= MSG_MIN && msgFor === q ? hits.filter((h) => byPub.has(h.peer)) : []);

  // ---------- Starred: the starred messages of every chat (db.ts `listStarredAll`) ----------
  // Newest first, drawn like the hits of the search; a tap opens the chat at
  // the message. Read through an index: only the starred rows, however long
  // the history. The same chats as the search (not a group that still waits
  // for my Join). Read again whenever a message row is written or deleted
  // here, so a star set or taken, an edit, a delete (mine, theirs, a
  // disappearing message's) and a chat removed show at once.
  /** The chats whose messages show, as one text: it changes only when a chat comes or goes. */
  const openKey = $derived(chats.contacts.filter((c) => !c.group?.invite).map((c) => c.pub).join(' '));
  let stars = $state.raw<Message[]>([]);
  /** The list was read (before that, nothing says "none yet"). */
  let starsRead = $state(false);
  /** Counts the times the database said a message row changed. */
  let starTick = $state(0);
  let starRun = 0;
  /** `list`: the tab is open, its rows are read; else only whether there is any (for the tabs: one row looked at, none opened). */
  async function readStars(list: boolean, open: Set<string>): Promise<void> {
    const run = ++starRun;
    try {
      const rows = list ? await listStarredAll(STARRED_MAX, (p) => open.has(p)) : null;
      const any = rows ? rows.length > 0 : await anyStarred((p) => open.has(p));
      if (run !== starRun) return; // a newer read is on its way
      if (rows) {
        stars = rows;
        starsRead = true;
      }
      anyStar = starredSeen = any;
    } catch {
      // The app was locked meanwhile, or the database is busy: the next change reads again.
    }
  }
  $effect(() => {
    void starTick;
    const open = new Set(openKey.split(' '));
    const list = tab === 'starred';
    untrack(() => void readStars(list, open));
  });
  onMount(() => onMessagesChanged(() => starTick++));
  /** The starred messages on screen: of chats still here, and, with words in the search field, the ones that match them (db.ts `searchHit`). */
  const starHits = $derived(
    tab === 'starred' ? stars.filter((m) => byPub.has(m.peer) && !byPub.get(m.peer)!.group?.invite && (!q || searchHit(m, q))).map((m) => toHit(m, q)) : [],
  );

  // ---------- Files dropped on a chat's row ----------
  // (Dropped beside a chat, or on one that takes none: Home keeps the browser from opening them.)
  /** The chat the files are held over. */
  let dropOn = $state<string | null>(null);
  function rowDragOver(e: DragEvent, c: Contact) {
    if (!dragsFiles(e) || !takesFiles(c)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    dropOn = c.pub;
  }
  function rowDragLeave(e: DragEvent, c: Contact) {
    // (Going over the row's own photo or name is not leaving it.)
    if (dropOn === c.pub && !(e.currentTarget as HTMLElement).contains(e.relatedTarget as Node | null)) dropOn = null;
  }
  function rowDrop(e: DragEvent, c: Contact) {
    dropOn = null;
    if (!dragsFiles(e) || !takesFiles(c)) return;
    e.preventDefault();
    const files = [...(e.dataTransfer?.files ?? [])];
    if (files.length) onFiles(c.pub, files);
  }

  // ---------- The menu of a chat's row (ChatMenu.svelte, lib/chatmenu.ts) ----------
  // A right-click, a long press, or the menu key / Shift+F10 on a focused row:
  // Mute, Pin to top, Archive, Mark as unread, as the chat info page has them.
  // On the chats and the archived chats only: not on a request, a group that
  // waits for my Join, a found message or a starred one.
  /** A finger held this long on a row opens its menu (as on a message, ChatView). */
  const HOLD_MS = 450;
  let menu = $state.raw<{ pub: string; name: string; acts: ChatAct[]; x: number; y: number; row: HTMLElement } | null>(null);
  let hold: { pid: number; x0: number; y0: number; timer: ReturnType<typeof setTimeout> } | null = null;
  /** When a long press last opened the menu: Android sends a contextmenu for the same press. */
  let holdFiredAt = 0;
  /** The release after a long press is no tap: it must not open the chat. */
  let suppressClick = false;
  /** What the last press on a row was made with (a contextmenu doesn't say). */
  let lastPointer = '';
  /** A line when an entry could not be done (a sixth pinned chat), gone after a few seconds. */
  let menuError = $state('');
  let menuErrorTimer: ReturnType<typeof setTimeout> | undefined;

  function clearHold() {
    if (hold) clearTimeout(hold.timer);
    hold = null;
  }
  function openMenu(c: Contact, row: HTMLElement, x: number, y: number) {
    const acts = chatActs({ ...c, muted: chats.isMuted(c) }, chats.isNotes(c.pub), true);
    if (!acts.length) return;
    menu = { pub: c.pub, name: displayName(c), acts, x, y, row };
  }
  /** `back`: the focus returns to the row (the keyboard closed the menu, or an entry was picked). */
  function closeMenu(back: boolean) {
    const m = menu;
    if (!m) return;
    menu = null;
    if (back && m.row.isConnected) m.row.focus();
  }
  function rowDown(e: PointerEvent, c: Contact) {
    lastPointer = e.pointerType;
    suppressClick = false;
    clearHold();
    // A mouse has its right button. (A pen is held like a finger.)
    if (e.pointerType === 'mouse') return;
    const row = e.currentTarget as HTMLElement;
    const x0 = e.clientX;
    const y0 = e.clientY;
    const timer = setTimeout(() => {
      hold = null;
      suppressClick = true;
      holdFiredAt = Date.now();
      navigator.vibrate?.(8);
      openMenu(c, row, x0, y0);
    }, HOLD_MS);
    hold = { pid: e.pointerId, x0, y0, timer };
  }
  /** The finger moved: it scrolls the list, it does not hold a row. */
  function rowMove(e: PointerEvent) {
    if (hold && e.pointerId === hold.pid && (Math.abs(e.clientX - hold.x0) > 10 || Math.abs(e.clientY - hold.y0) > 10)) clearHold();
  }
  /** Lifted, or the browser took the touch over (it scrolls). */
  function rowUp(e: PointerEvent) {
    if (hold && e.pointerId === hold.pid) clearHold();
  }
  function rowClick(c: Contact) {
    if (suppressClick) {
      suppressClick = false;
      return;
    }
    onOpen(c.pub);
  }
  function rowContext(e: MouseEvent, c: Contact) {
    e.preventDefault();
    clearHold();
    // Android fires contextmenu for the same long press that just opened the menu.
    if (Date.now() - holdFiredAt < 800) return;
    // A long press that the browser reported first: its release is no tap either.
    if (lastPointer === 'touch' || lastPointer === 'pen') suppressClick = true;
    const row = e.currentTarget as HTMLElement;
    const r = row.getBoundingClientRect();
    // At the pointer. The keyboard (menu key, Shift+F10) has none, or one somewhere else: then at the row.
    const inRow = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
    openMenu(c, row, inRow ? e.clientX : r.left + 56, inRow ? e.clientY : r.bottom - 8);
  }
  // The row went away (archived or deleted from another device, a search that no longer finds it, another tab): its menu goes too.
  const menuRowShown = $derived(!!menu && tab !== 'starred' && (chatsShown.some((c) => c.pub === menu!.pub) || (archOpen && archivedShown.some((c) => c.pub === menu!.pub))));
  $effect(() => {
    if (menu && !menuRowShown) closeMenu(false);
  });
  function listScrolled() {
    clearHold();
    closeMenu(false);
  }
  /** "Mute" was picked: for how long (MuteSheet.svelte). */
  let muteFor = $state.raw<{ pub: string; name: string; group: boolean; now: number } | null>(null);
  // The phone's back closes the sheet, not the app (lib/backstack.ts).
  $effect(() => {
    if (muteFor) return openLayer(() => (muteFor = null));
  });
  async function mute(pub: string, until: number) {
    muteFor = null;
    try {
      await chats.setMuted(pub, true, until);
    } catch (err) {
      sayMenuError(err);
    }
  }
  function sayMenuError(err: unknown) {
    clearTimeout(menuErrorTimer);
    menuError = err instanceof Error && err.message ? err.message : 'That did not work.';
    menuErrorTimer = setTimeout(() => (menuError = ''), 6000);
  }
  async function pickAct(a: ChatAct) {
    const m = menu;
    if (!m) return;
    closeMenu(true);
    if (a.id === 'mute' && !a.on) {
      muteFor = { pub: m.pub, name: m.name, group: !!chats.contacts.find((x) => x.pub === m.pub)?.group, now: clockNow() };
      return;
    }
    menuError = '';
    clearTimeout(menuErrorTimer);
    try {
      if (a.id === 'mute') await chats.setMuted(m.pub, false);
      else if (a.id === 'pin') await chats.setPinned(m.pub, !a.on);
      else if (a.id === 'archive') await chats.setArchived(m.pub, !a.on);
      else if (a.id === 'read') await chats.markChatRead(m.pub);
      else {
        // An open chat counts as read: it closes first, as "Mark as unread" on its info page does.
        if (chats.active === m.pub) onLeave();
        await chats.setMarked(m.pub, true);
      }
    } catch (err) {
      sayMenuError(err);
    }
  }
  onDestroy(() => {
    clearHold();
    clearTimeout(menuErrorTimer);
  });
</script>

{#snippet chatRow(c: Contact)}
        <!-- Its menu (Mute, Pin, Archive, Mark as unread): a right-click, a long press, the menu key. -->
        <button
          type="button"
          class="row chat"
          class:active={chats.active === c.pub}
          class:held={menu?.pub === c.pub}
          class:dropon={dropOn === c.pub}
          aria-current={chats.active === c.pub ? 'true' : undefined}
          aria-haspopup="menu"
          onclick={() => rowClick(c)}
          onpointerdown={(e) => rowDown(e, c)}
          onpointermove={rowMove}
          onpointerup={rowUp}
          onpointercancel={rowUp}
          oncontextmenu={(e) => rowContext(e, c)}
          ondragover={(e) => rowDragOver(e, c)}
          ondragleave={(e) => rowDragLeave(e, c)}
          ondrop={(e) => rowDrop(e, c)}>
          <!-- A group chat shows the group icon, a contact their profile photo or their initial (my notes chat: its initial). -->
          <Avatar {chats} pub={c.pub} name={displayName(c)} icon={c.group ? 'group' : undefined} photo={!chats.isNotes(c.pub)} blocked={c.status === 'blocked'} />
          <span class="mid">
            <span class="name"><span class="nm">{displayName(c)}</span>{#if c.verified && !c.group}<span class="vtick"><Icon name="verified" label="Safety number verified" /></span>{/if}</span>
            <span class="last">
              {#if c.status === 'blocked'}
                Blocked
              {:else if chats.calls.call?.peer === c.pub}
                <span class="you">{chats.calls.call.state === 'ringing' ? 'Is calling' : 'Call'}</span>
              {:else if chats.gcalls.call?.g === c.pub}
                <span class="you">{chats.gcalls.call.state === 'ringing' ? 'Group call is ringing' : 'Group call'}</span>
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
                {#if c.lastOut}<span class="you">You:</span>{' '}{/if}{lastShown(c)}
              {:else}
                No messages yet
              {/if}
            </span>
          </span>
          <span class="meta">
            <span class="time">
              {#if c.ttl}<Icon name="timer" label="Disappearing messages" />{/if}
              {#if c.pinned}<Icon name="pin" label="Pinned" />{/if}
              {#if chats.isMuted(c)}<Icon name="mute" label={(chats.isMuted(c) && muteText(c, clockNow())) || 'Muted'} />{/if}
              {when(c.lastTs)}
            </span>
            <span class="badges">
              <!-- Unread messages that mention me: shown even when the group is muted. -->
              {#if c.group?.mentions}<span class="badge at" title="You were mentioned"><Icon name="at" label="You were mentioned" /></span>{/if}
              {#if c.unread && c.status !== 'blocked'}<span class="badge" class:quiet={chats.isMuted(c)}>{c.unread}</span>
              {:else if c.marked && c.status !== 'blocked'}<span class="badge dot" class:quiet={chats.isMuted(c)} role="img" title="Marked as unread" aria-label="Marked as unread"></span>{/if}
            </span>
          </span>
        </button>
{/snippet}

<!-- A message as a row: a hit of the search across all chats, or a starred message. Whose chat, who wrote it, its line, its date.
     A tap opens the chat at that message. -->
{#snippet msgRow(h: MsgHit)}
            {@const c = byPub.get(h.peer)!}
            <button type="button" class="row" onclick={() => onOpenAt(h.peer, h.id)}>
              <Avatar {chats} pub={c.pub} name={displayName(c)} size={32} icon={c.group ? 'group' : undefined} photo={!chats.isNotes(c.pub)} blocked={c.status === 'blocked'} />
              <span class="mid">
                <span class="name"><span class="nm">{displayName(c)}</span></span>
                <span class="last">{#if h.out && !chats.isNotes(h.peer)}<span class="you">You:</span>{' '}{:else if h.from && c.group}<span class="you">{chats.memberName(h.from, c.pub)}:</span>{' '}{/if}{h.line}</span>
              </span>
              <span class="meta"><span class="time">{whenHit(h.ts)}</span></span>
            </button>
{/snippet}

<div class="filter" role="search">
  <Icon name="search" />
  <!-- In "Starred" the field filters the starred messages, and says so. -->
  <input
    bind:value={filter}
    type="search"
    placeholder={tab === 'starred' ? 'Search starred messages' : 'Search chats'}
    aria-label={tab === 'starred' ? 'Search starred messages' : 'Search chats'}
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

{#if menuError}<p class="error menuerr" role="alert">{menuError}</p>{/if}

<!-- Only the chats scroll: the search and the tabs above stay put, and so does the scroll bar. -->
<div class="lists" onscroll={listScrolled}>
  {#if tab === 'starred'}
    <!-- Starred messages of every chat, newest first. No requests and no "Archived" entry here: this tab lists messages, not chats
         (a starred message of an archived chat is in it like any other). -->
    {#if starHits.length}
      <ul class="list">
        {#each starHits as h (`${h.peer} ${h.id}`)}
          <li>{@render msgRow(h)}</li>
        {/each}
      </ul>
      {#if stars.length >= STARRED_MAX}
        <p class="more">The newest {STARRED_MAX} starred messages are listed.</p>
      {/if}
    {:else if q}
      <p class="empty">No starred message matches “{filter.trim()}”. In this tab the search looks at starred messages only.</p>
    {:else if starsRead}
      <p class="empty">To star a message, open its menu and tap the star next to <strong>Delete</strong>.</p>
    {/if}
  {:else}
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
              <span class="last">{chats.hidePreviews ? 'Message request' : lastShown(c)}</span>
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
    <button type="button" class="row archrow" aria-expanded={archOpen} onclick={toggleArchived}>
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
      <ul class="list arch" bind:this={archList}>
        {#each archivedShown as c (c.pub)}
          <li>{@render chatRow(c)}</li>
        {/each}
      </ul>
    {/if}
  {/if}

  {#if q.length >= MSG_MIN}
    <!-- Messages found in every chat, newest first: a tap opens the chat at that message. -->
    <h3 class="section" aria-live="polite">Messages{#if hitsShown.length} · {hitsShown.length}{hitsShown.length >= SEARCH_ALL_MAX ? '+' : ''}{/if}{#if msgBusy} …{/if}</h3>
    {#if hitsShown.length}
      <ul class="list">
        {#each hitsShown as h (`${h.peer} ${h.id}`)}
          <li>{@render msgRow(h)}</li>
        {/each}
      </ul>
      {#if hitsShown.length >= SEARCH_ALL_MAX && !msgBusy}
        <p class="more">The newest {SEARCH_ALL_MAX} are shown. Add a word to narrow it down.</p>
      {/if}
    {:else if !msgBusy}
      <p class="more">No messages match “{filter.trim()}”.</p>
    {/if}
  {/if}
  {/if}
</div>

{#if menu}
  <ChatMenu name={menu.name} acts={menu.acts} x={menu.x} y={menu.y} onPick={pickAct} onClose={closeMenu} />
{/if}

{#if muteFor}
  <MuteSheet
    name={muteFor.name}
    group={muteFor.group}
    now={muteFor.now}
    onPick={(until) => void mute(muteFor!.pub, until)}
    onClose={() => (muteFor = null)} />
{/if}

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
    /* Dragged past its end, the list bounces by itself: the page behind it stays put. */
    overscroll-behavior: contain;
  }
  .filter {
    position: sticky;
    top: 0;
    z-index: 1;
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 0 0 6px;
    /* 45 px tall (the 40 px field, this padding, the border); the chat's own search bar matches. */
    padding: 1.5px 10px;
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
  }
  /* The clear x is no taller than the field, so the box keeps its height. */
  .filter .icon-btn {
    width: 36px;
    height: 36px;
  }
  /* Our own clear x is beside the field: the browser's one would be a second x. */
  .filter input::-webkit-search-cancel-button {
    -webkit-appearance: none;
    appearance: none;
    display: none;
  }
  /* The box shows the focus, not the field inside it (a ring there would sit right against the text). */
  .filter input:focus {
    outline: none;
    border: 0;
    box-shadow: none;
  }
  .filter:focus-within {
    border-color: var(--accent);
  }
  /* All / Unread / Groups / Starred: small pills under the search field, in one row.
     Four must fit in a 320 px phone and in the narrow column beside a chat, with no label cut. */
  .tabs {
    display: flex;
    justify-content: center;
    gap: 4px;
    margin: 0 0 6px;
  }
  .tabs button {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 4px 10px;
    white-space: nowrap;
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
    color: var(--unread, var(--attn));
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
  /* The row whose menu is open. */
  .row.held {
    background: var(--panel);
  }
  /* Files are held over this chat: as the open chat shows it (its .drop). */
  .row.dropon {
    background: color-mix(in srgb, var(--accent) 14%, var(--panel));
    outline: 2px dashed var(--accent);
    outline-offset: -2px;
  }
  @media (pointer: coarse) {
    /* A long press opens the row's menu. iPhone and iPad have no contextmenu event to cancel,
       so without this Safari's own long press runs next to it (a callout, a selection). */
    .row.chat {
      -webkit-touch-callout: none;
      user-select: none;
      -webkit-user-select: none;
    }
  }
  /* An entry of a row's menu that could not be done. */
  .menuerr {
    flex-shrink: 0;
    margin: 0 8px 6px;
    font-size: 0.85rem;
  }
  /* The focus ring inside the row: outside it, the list's edge would cut it off on the right. */
  .row:focus-visible {
    outline-offset: -2px;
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
  /* (A chat's own round picture is Avatar.svelte; here: the rows that aren't a chat.) */
  .avatar.req {
    background: var(--panel-2);
    color: var(--muted);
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
    background: var(--unread, var(--attn));
    color: var(--unread-ink, var(--attn-ink));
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
  /* Under the found messages: that there are none, or more than are shown. */
  .more {
    margin: 4px 8px 12px;
    color: var(--muted);
    font-size: 0.85rem;
  }
</style>
