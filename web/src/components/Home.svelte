<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import { contactFragment } from '@cha7/shared';
  import { Chats } from '../lib/chats.svelte.ts';
  import type { Identity } from '../lib/identity.ts';
  import { createInvite, deleteAccount, listMembers, removeMember } from '../lib/api.ts';
  import { displayName } from '../lib/chats.svelte.ts';
  import { canPromptInstall, isIOS, isInstalled, onInstallChange, persistStorage, promptInstall } from '../lib/pwa.ts';
  import Backup from './Backup.svelte';
  import LinkCard from './LinkCard.svelte';
  import ChatList from './ChatList.svelte';
  import ChatView from './ChatView.svelte';
  import AddContact from './AddContact.svelte';
  import Icon from './Icon.svelte';
  import Devices from './Devices.svelte';
  import { applyUpdate, update } from '../lib/update.svelte.ts';
  import { pushSupported, pushWanted, setPushWanted, subscribePush, unsubscribePush } from '../lib/push.ts';
  import {
    loadNotifySettings,
    notifyPermission,
    notifySupported,
    onNotificationClick,
    requestNotifyPermission,
    saveNotifySettings,
    showNotification,
    type NotifySettings,
  } from '../lib/notify.ts';
  import { kvGet, kvSet, wipeLocal } from '../lib/db.ts';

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
  let mePanel = $state<'link' | 'backup' | 'invite' | 'settings' | 'devices'>(initial.backedUpAt ? 'link' : 'backup');
  let pushOn = $state(false);
  let pushBusy = $state(false);
  let pushMsg = $state('');

  async function setPushOn(on: boolean) {
    pushMsg = '';
    pushBusy = true;
    try {
      if (on) {
        if (!(await requestNotifyPermission())) throw new Error('The browser blocked notifications. Allow them in the site settings.');
        if (!chats.vapid) throw new Error('Push is not set up on the server yet.');
        chats.setPush(await subscribePush(chats.vapid));
      } else {
        await unsubscribePush();
        chats.setPush(null);
      }
      await setPushWanted(on);
      pushOn = on;
    } catch (err) {
      pushMsg = err instanceof Error ? err.message : 'Could not change push.';
      pushOn = false;
    } finally {
      pushBusy = false;
    }
  }
  let notify = $state<NotifySettings>({ enabled: false, preview: false });
  let notifyMsg = $state('');
  let installDismissed = $state(true);

  let members = $state<{ pub: string; joined: number; admin: boolean }[] | null>(null);
  let membersError = $state('');
  let confirmRemove = $state<string | null>(null);

  let deleteText = $state('');
  let deleteBusy = $state(false);
  let deleteError = $state('');

  async function loadMembers() {
    membersError = '';
    try {
      members = await listMembers(me);
    } catch (err) {
      membersError = err instanceof Error ? err.message : 'Could not load members.';
    }
  }

  async function doRemove(pub: string) {
    membersError = '';
    try {
      await removeMember(me, pub);
      confirmRemove = null;
      await loadMembers();
    } catch (err) {
      membersError = err instanceof Error ? err.message : 'Could not remove.';
    }
  }

  async function doDelete() {
    deleteBusy = true;
    deleteError = '';
    try {
      await deleteAccount(me);
      chats.stop();
      await wipeLocal();
      location.replace('/');
    } catch (err) {
      deleteError = err instanceof Error ? err.message : 'Could not delete.';
      deleteBusy = false;
    }
  }

  const memberName = (pub: string) => {
    if (pub === me.pub) return `${me.name} (you)`;
    const c = chats.contacts.find((x) => x.pub === pub);
    return c ? displayName(c) : `${pub.slice(0, 8)}…${pub.slice(-4)}`;
  };

  $effect(() => {
    if (view === 'me' && mePanel === 'invite' && me.admin && members === null) void loadMembers();
  });

  let installed = $state(isInstalled());
  let canInstall = $state(canPromptInstall());
  let persisted = $state<boolean | null>(null);

  let inviteLink = $state<{ link: string; exp: number } | null>(null);
  let inviteBusy = $state(false);
  let inviteError = $state('');

  const myLink = $derived(`${location.origin}/#${contactFragment(me.pub, me.name)}`);

  type BadgeNavigator = Navigator & {
    setAppBadge?: (n?: number) => Promise<void>;
    clearAppBadge?: () => Promise<void>;
  };

  $effect(() => {
    const n = chats.unreadTotal;
    document.title = n ? `(${n}) cha7` : 'cha7';
    // Installed apps show the count on their icon where the browser allows it.
    const nav = navigator as BadgeNavigator;
    if (n && nav.setAppBadge) void nav.setAppBadge(n).catch(() => {});
    else if (nav.clearAppBadge) void nav.clearAppBadge().catch(() => {});
  });

  const onVisible = () => {
    if (!document.hidden) {
      chats.poke();
      if (view === 'chat') chats.markRead();
    }
  };
  const onOnline = () => chats.poke();

  async function setNotify(next: NotifySettings) {
    notifyMsg = '';
    if (next.enabled && !(await requestNotifyPermission())) {
      next = { ...next, enabled: false };
      notifyMsg = 'The browser blocked notifications. Allow them in the site settings, then try again.';
    }
    notify = next;
    await saveNotifySettings(next);
  }

  chats.onNotify = (title, body, pub) => {
    if (!notify.enabled) return;
    const text = !body ? 'New message request' : notify.preview ? body.slice(0, 140) : 'New message';
    void showNotification(title, text, pub, openChat);
  };

  onMount(() => {
    chats.start();
    loadNotifySettings().then((s) => (notify = { ...s, enabled: s.enabled && notifyPermission() === 'granted' }));
    kvGet<boolean>('installDismissed').then((d) => (installDismissed = d === true));
    pushWanted().then((w) => (pushOn = w && notifyPermission() === 'granted'));
    const offClick = onNotificationClick((pub) => void openChat(pub));
    persistStorage().then((p) => (persisted = p));
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', onOnline);
    const off = onInstallChange(() => {
      installed = isInstalled();
      canInstall = canPromptInstall();
    });
    // No backup yet: start on the backup screen.
    if (!me.backedUpAt && !contactLink) view = 'me';
    return () => {
      off();
      offClick();
    };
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
    <nav class="main-nav">
      <button type="button" class="ghost" aria-pressed={view === 'list'} onclick={() => (view = 'list')}>
        Chats{#if chats.unreadTotal}&nbsp;<span class="count">{chats.unreadTotal}</span>{/if}
      </button>
      <button type="button" class="ghost" aria-pressed={view === 'add'} onclick={() => (view = 'add')}>Add</button>
      <button type="button" class="ghost" aria-pressed={view === 'me'} onclick={() => (view = 'me')}>Me</button>
    </nav>
  {/if}

  {#if view !== 'me' && view !== 'chat' && !me.backedUpAt}
    <p class="note warn">
      <span>No backup yet. Lose this browser, lose the account.</span>
      <button type="button" onclick={() => ((view = 'me'), (mePanel = 'backup'))}>Back up</button>
    </p>
  {/if}

  {#if update.ready}
    <p class="note" role="status">
      <span>A new version of cha7 is ready.</span>
      <button type="button" onclick={applyUpdate}>Reload</button>
    </p>
  {/if}

  {#if chats.status === 'removed'}
    <p class="note warn" role="alert">
      <span>This account was removed from cha7. You can't send or receive any more.</span>
    </p>
  {/if}

  {#if chats.status === 'offline' && view !== 'chat'}
    <p class="note" role="status">
      <span>Offline{chats.queued ? ` · ${chats.queued} waiting to send` : ''}</span>
    </p>
  {/if}

  {#if view === 'list'}
    {#if !installed && !installDismissed && (canInstall || isIOS())}
      <div class="note">
        {#if canInstall}
          <span>Install the app so your data stays safe.</span>
          <button type="button" onclick={() => promptInstall()}>Install</button>
        {:else}
          <span>Tap Share, then “Add to Home Screen” to keep your data safe.</span>
        {/if}
        <button
          type="button"
          class="x"
          aria-label="Dismiss"
          onclick={() => {
            installDismissed = true;
            void kvSet('installDismissed', true);
          }}><Icon name="close" /></button>
      </div>
    {/if}
    <div class="scroll">
      <ChatList {chats} onOpen={openChat} />
    </div>
  {:else if view === 'chat'}
    {#key chats.active}<ChatView {chats} myPub={me.pub} onBack={back} />{/key}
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
        <button type="button" class="ghost" aria-pressed={mePanel === 'devices'} onclick={() => (mePanel = 'devices')}>Devices</button>
        <button type="button" class="ghost" aria-pressed={mePanel === 'settings'} onclick={() => (mePanel = 'settings')}>Settings</button>
        {#if me.admin}
          <button type="button" class="ghost" aria-pressed={mePanel === 'invite'} onclick={() => (mePanel = 'invite')}>Admin</button>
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
      {:else if mePanel === 'devices'}
        <Devices {chats} {me} />
      {:else if mePanel === 'settings'}
        <section class="panel">
          <h2>Notifications</h2>
          <label class="check">
            <input
              type="checkbox"
              checked={pushOn}
              disabled={pushBusy || !pushSupported()}
              onchange={async (e) => {
                const el = e.currentTarget;
                await setPushOn(el.checked);
                el.checked = pushOn;
              }}
            />
            Notify me when the app is closed
          </label>
          {#if !pushSupported()}
            <p class="muted small">
              {isIOS() && !installed ? 'On iPhone/iPad: add cha7 to the Home Screen first, then open it from there.' : "This browser can't do push here."}
            </p>
          {:else}
            <p class="muted small">
              Shows only “New message” — no name, no text. The push goes through your browser maker's push service
              (Google, Apple, Mozilla or Microsoft): it sees when you get messages, never what.
            </p>
          {/if}
          {#if pushMsg}<p class="error small">{pushMsg}</p>{/if}
          {#if notifySupported()}
            <label class="check">
              <input
                type="checkbox"
                checked={notify.enabled}
                onchange={async (e) => {
                  const el = e.currentTarget;
                  await setNotify({ ...notify, enabled: el.checked });
                  el.checked = notify.enabled; // the browser may have refused
                }}
              />
              Pop-ups while the app is open in the background
            </label>
            <label class="check">
              <input
                type="checkbox"
                checked={notify.preview}
                disabled={!notify.enabled}
                onchange={(e) => setNotify({ ...notify, preview: e.currentTarget.checked })}
              />
              Show message text in notifications
            </label>
            <p class="muted small">
              Works while cha7 is open (also minimized or in a background tab). When the app is fully closed,
              nothing arrives until you open it. Text preview is off by default because notifications show on
              the lock screen.
            </p>
            {#if notifyMsg}<p class="error small">{notifyMsg}</p>{/if}
          {:else}
            <p class="muted small">This browser doesn't support notifications.</p>
          {/if}
        </section>
        <section class="panel">
          <h2>Delete my account</h2>
          {#if me.admin}
            <p class="muted small">The admin account can't be deleted: nobody could invite new members after that.</p>
          {:else}
            <p class="small">
              Ends your membership, wipes your inbox on the server, and erases your account and all chats from this
              browser. Contacts can't message you any more. This can't be undone; a backup file won't bring the account back.
            </p>
            <label for="del">Type DELETE to confirm</label>
            <input id="del" bind:value={deleteText} autocomplete="off" />
            <button type="button" class="ghost danger" disabled={deleteText !== 'DELETE' || deleteBusy} onclick={doDelete}>
              {deleteBusy ? 'Deleting…' : 'Delete my account'}
            </button>
            {#if deleteError}<p class="error small">{deleteError}</p>{/if}
          {/if}
        </section>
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
        <section class="panel">
          <h2>Members {members ? `(${members.length})` : ''}</h2>
          <p class="muted small">The server only knows keys, not names. Names come from your contacts.</p>
          {#if members}
            <ul class="members">
              {#each members as m (m.pub)}
                <li>
                  <span class="mname">{memberName(m.pub)}{#if m.admin}&nbsp;<span class="tag">admin</span>{/if}</span>
                  <span class="muted small">joined {new Date(m.joined).toLocaleDateString()}</span>
                  {#if !m.admin}
                    {#if confirmRemove === m.pub}
                      <button type="button" class="ghost danger" onclick={() => doRemove(m.pub)}>Yes, remove</button>
                      <button type="button" class="ghost" onclick={() => (confirmRemove = null)}>Keep</button>
                    {:else}
                      <button type="button" class="ghost danger" onclick={() => (confirmRemove = m.pub)}>Remove</button>
                    {/if}
                  {/if}
                </li>
              {/each}
            </ul>
            <p class="muted small">Removing wipes their server inbox and stops their messages within about 2 minutes. It can't be undone; they'd need a new invite and a new account.</p>
          {/if}
          <button type="button" class="ghost" onclick={loadMembers}>Refresh</button>
          {#if membersError}<p class="error small">{membersError}</p>{/if}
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
    padding: max(10px, env(safe-area-inset-top)) 12px max(10px, env(safe-area-inset-bottom));
    gap: 8px;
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
    overflow-x: hidden;
  }
  nav,
  .tabs {
    flex-wrap: wrap;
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
    font-size: 1.1rem;
  }
  .main-nav button {
    padding: 5px 12px;
    font-size: 0.9rem;
    border-radius: 999px;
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
  .check {
    display: flex;
    gap: 10px;
    align-items: center;
    font-size: 0.95rem;
    color: var(--text);
  }
  .check input {
    width: auto;
  }
  .members {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .members li {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }
  .mname {
    flex: 1;
    min-width: 0;
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .danger {
    color: var(--danger) !important;
  }
</style>
