<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import { contactFragment } from '@cha7/shared';
  import { Chats } from '../lib/chats.svelte.ts';
  import type { Identity } from '../lib/identity.ts';
  import { createInvite } from '../lib/api.ts';
  import { canPromptInstall, isIOS, isInstalled, onInstallChange, persistStorage, promptInstall } from '../lib/pwa.ts';
  import Backup from './Backup.svelte';
  import LinkCard from './LinkCard.svelte';
  import ChatList from './ChatList.svelte';
  import ChatView from './ChatView.svelte';
  import AddContact from './AddContact.svelte';

  let {
    me: initial,
    contactLink = null,
  }: { me: Identity; contactLink?: { pub: string; name: string } | null } = $props();

  // Props are read once on purpose: Home is remounted when the identity changes.
  // svelte-ignore state_referenced_locally
  let me = $state(initial);
  // svelte-ignore state_referenced_locally
  const chats = new Chats(initial);

  type View = 'list' | 'chat' | 'add' | 'me';
  // svelte-ignore state_referenced_locally
  let view = $state<View>(contactLink ? 'add' : 'list');
  // svelte-ignore state_referenced_locally
  let mePanel = $state<'link' | 'backup' | 'invite'>(initial.backedUpAt ? 'link' : 'backup');

  let installed = $state(isInstalled());
  let canInstall = $state(canPromptInstall());
  let persisted = $state<boolean | null>(null);

  let inviteLink = $state<{ link: string; exp: number } | null>(null);
  let inviteBusy = $state(false);
  let inviteError = $state('');

  const myLink = $derived(`${location.origin}/#${contactFragment(me.pub, me.name)}`);

  $effect(() => {
    const n = chats.unreadTotal;
    document.title = n ? `(${n}) cha7` : 'cha7';
  });

  const onVisible = () => {
    if (!document.hidden) {
      chats.poke();
      if (view === 'chat') chats.markRead();
    }
  };
  const onOnline = () => chats.poke();

  onMount(() => {
    chats.start();
    persistStorage().then((p) => (persisted = p));
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', onOnline);
    const off = onInstallChange(() => {
      installed = isInstalled();
      canInstall = canPromptInstall();
    });
    // No backup yet: start on the backup screen.
    if (!me.backedUpAt && !contactLink) view = 'me';
    return off;
  });
  onDestroy(() => {
    chats.stop();
    document.removeEventListener('visibilitychange', onVisible);
    window.removeEventListener('online', onOnline);
  });

  async function openChat(pub: string) {
    await chats.open(pub);
    view = 'chat';
  }

  function back() {
    chats.close();
    view = 'list';
  }

  async function newInvite() {
    inviteBusy = true;
    inviteError = '';
    try {
      inviteLink = await createInvite(me);
    } catch (err) {
      inviteError = err instanceof Error ? err.message : 'Could not create invite.';
    } finally {
      inviteBusy = false;
    }
  }
</script>

<main>
  {#if view !== 'chat'}
    <header>
      <div class="brand">cha7 <span class="tag">beta</span></div>
      <div class="status {chats.status}" aria-live="polite"><span class="dot"></span>{chats.status}</div>
    </header>
    <nav>
      <button type="button" class="ghost" aria-pressed={view === 'list'} onclick={() => (view = 'list')}>
        Chats{#if chats.unreadTotal}&nbsp;<span class="count">{chats.unreadTotal}</span>{/if}
      </button>
      <button type="button" class="ghost" aria-pressed={view === 'add'} onclick={() => (view = 'add')}>Add</button>
      <button type="button" class="ghost" aria-pressed={view === 'me'} onclick={() => (view = 'me')}>Me</button>
    </nav>
  {/if}

  {#if view !== 'me' && view !== 'chat' && !me.backedUpAt}
    <button type="button" class="banner warn" onclick={() => ((view = 'me'), (mePanel = 'backup'))}>
      No backup yet. If this browser's data is cleared, your account is gone. Save a backup now.
    </button>
  {/if}

  {#if view === 'list'}
    {#if !installed && (canInstall || isIOS())}
      <div class="banner">
        {#if canInstall}
          <span>Install cha7 as an app so your browser keeps its data.</span>
          <button type="button" onclick={() => promptInstall()}>Install</button>
        {:else}
          <span>On iPhone/iPad: tap Share, then “Add to Home Screen”. Safari deletes data of sites you don't visit for 7 days; the installed app is kept.</span>
        {/if}
      </div>
    {/if}
    <div class="scroll">
      <ChatList {chats} onOpen={openChat} />
    </div>
  {:else if view === 'chat'}
    <ChatView {chats} myPub={me.pub} onBack={back} />
  {:else if view === 'add'}
    <AddContact {chats} initial={contactLink} onAdded={openChat} onCancel={() => (view = 'list')} />
  {:else if view === 'me'}
    <div class="scroll col">
      <div class="who">
        <strong>{me.name}</strong>{#if me.admin}&nbsp;<span class="tag">admin</span>{/if}
      </div>
      <div class="tabs">
        <button type="button" class="ghost" aria-pressed={mePanel === 'link'} onclick={() => (mePanel = 'link')}>My link</button>
        <button type="button" class="ghost" aria-pressed={mePanel === 'backup'} onclick={() => (mePanel = 'backup')}>Backup</button>
        {#if me.admin}
          <button type="button" class="ghost" aria-pressed={mePanel === 'invite'} onclick={() => (mePanel = 'invite')}>Invite</button>
        {/if}
      </div>

      {#if mePanel === 'link'}
        <section class="panel">
          <h2>My contact link</h2>
          <LinkCard
            link={myLink}
            label="My contact link"
            note="Let friends scan it with their phone camera, or send it over a channel you trust. Only members can message you."
          />
          <p class="muted small">
            Storage: {persisted === null ? 'checking…' : persisted ? 'persistent' : 'may be cleared by the browser — install the app and keep a backup'}
            {#if me.backedUpAt}· Last backup {new Date(me.backedUpAt).toLocaleDateString()}{/if}
          </p>
        </section>
      {:else if mePanel === 'backup'}
        <Backup
          {me}
          onDone={(id) => {
            me = id;
            mePanel = 'link';
          }}
          onCancel={() => (view = 'list')}
        />
      {:else if mePanel === 'invite' && me.admin}
        <section class="panel">
          <h2>Invite someone</h2>
          <p class="small">Each link works once and expires in 7 days. Send it privately to one person.</p>
          {#if inviteLink}
            <LinkCard
              link={inviteLink.link}
              label="Invite link"
              note={`Expires ${new Date(inviteLink.exp).toLocaleString()}. It is not stored anywhere else: copy it now.`}
            />
          {/if}
          <button type="button" onclick={newInvite} disabled={inviteBusy}>
            {inviteBusy ? 'Creating…' : inviteLink ? 'Create another' : 'Create invite link'}
          </button>
          {#if inviteError}<p class="error">{inviteError}</p>{/if}
        </section>
      {/if}
    </div>
  {/if}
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
  header,
  nav,
  .tabs {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  header {
    justify-content: space-between;
  }
  .scroll {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
  }
  .col {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .who {
    font-size: 1.1rem;
  }
  .brand {
    font-weight: 700;
    font-size: 1.25rem;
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
  .count {
    background: var(--accent);
    color: var(--accent-ink);
    border-radius: 999px;
    font-size: 0.75rem;
    padding: 0 6px;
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
  .banner {
    display: flex;
    align-items: center;
    gap: 10px;
    justify-content: space-between;
    text-align: left;
    background: var(--panel);
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 8px 12px;
    font-size: 0.9rem;
    font-weight: 400;
  }
  .banner.warn {
    border-color: var(--danger);
  }
</style>
