<script lang="ts">
  // Phase 1 home: identity panels (link/QR, backup, install, admin invites)
  // plus the Phase 0 test chat (paste a key). Contacts arrive in Phase 2.
  import { onDestroy, onMount } from 'svelte';
  import { PUBKEY_RE, contactFragment } from '@cha7/shared';
  import { Inbox, type Status } from '../lib/inbox.ts';
  import type { Identity } from '../lib/identity.ts';
  import { createInvite } from '../lib/api.ts';
  import {
    canPromptInstall,
    isIOS,
    isInstalled,
    onInstallChange,
    persistStorage,
    promptInstall,
  } from '../lib/pwa.ts';
  import Backup from './Backup.svelte';
  import LinkCard from './LinkCard.svelte';

  interface Line {
    key: string;
    out: boolean;
    peer: string;
    text: string;
    ts: number;
  }

  let { me: initial, prefillPeer = '' }: { me: Identity; prefillPeer?: string } = $props();

  // Props are read once on purpose: Home is remounted when the identity changes.
  // svelte-ignore state_referenced_locally
  let me = $state(initial);
  // svelte-ignore state_referenced_locally
  let panel = $state<'none' | 'link' | 'backup' | 'invite'>(initial.backedUpAt ? 'none' : 'backup');
  let status = $state<Status>('connecting');
  // svelte-ignore state_referenced_locally
  let peer = $state(prefillPeer);
  let draft = $state('');
  let error = $state('');
  let lines = $state<Line[]>([]);

  let installed = $state(isInstalled());
  let canInstall = $state(canPromptInstall());
  let persisted = $state<boolean | null>(null);

  let inviteLink = $state<{ link: string; exp: number } | null>(null);
  let inviteBusy = $state(false);
  let inviteError = $state('');

  const myLink = $derived(`${location.origin}/#${contactFragment(me.pub, me.name)}`);
  const peerValid = $derived(PUBKEY_RE.test(peer.trim()));
  const short = (k: string) => `${k.slice(0, 6)}…${k.slice(-4)}`;
  const time = (ts: number) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

  // svelte-ignore state_referenced_locally
  const inbox = new Inbox(me, {
    onStatus: (s) => (status = s),
    onMessage: (m) => {
      lines.push({ key: `in:${m.from}:${m.id}`, out: false, peer: m.from, text: m.text, ts: m.ts });
      if (!peer) peer = m.from;
    },
  });

  onMount(() => {
    inbox.start();
    persistStorage().then((p) => (persisted = p));
    return onInstallChange(() => {
      installed = isInstalled();
      canInstall = canPromptInstall();
    });
  });
  onDestroy(() => inbox.stop());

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

  const toggle = (p: typeof panel) => (panel = panel === p ? 'none' : p);
</script>

<main>
  <header>
    <div class="brand">cha7 <span class="tag">beta</span></div>
    <div class="status {status}" aria-live="polite"><span class="dot"></span>{status}</div>
  </header>

  <nav>
    <span class="who">{me.name}</span>
    <button type="button" class="ghost" aria-pressed={panel === 'link'} onclick={() => toggle('link')}>My link</button>
    <button type="button" class="ghost" aria-pressed={panel === 'backup'} onclick={() => toggle('backup')}>Backup</button>
    {#if me.admin}
      <button type="button" class="ghost" aria-pressed={panel === 'invite'} onclick={() => toggle('invite')}>Invite</button>
    {/if}
  </nav>

  {#if !me.backedUpAt && panel !== 'backup'}
    <button type="button" class="banner warn" onclick={() => (panel = 'backup')}>
      No backup yet. If this browser's data is cleared, your account is gone. Save a backup now.
    </button>
  {/if}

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

  {#if panel === 'link'}
    <section class="panel">
      <h2>My contact link</h2>
      <LinkCard
        link={myLink}
        label="My contact link"
        note="Share this in person (QR) or over a channel you trust. Anyone with it can message you once they are members."
      />
      <p class="muted small">
        Storage: {persisted === null ? 'checking…' : persisted ? 'persistent' : 'may be cleared by the browser — install the app and keep a backup'}
      </p>
    </section>
  {:else if panel === 'backup'}
    <Backup
      {me}
      onDone={(id) => {
        me = id;
        panel = 'none';
      }}
      onCancel={() => (panel = 'none')}
    />
  {:else if panel === 'invite' && me.admin}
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

  <section class="peer">
    <label for="peer" class="label">Send to</label>
    <input
      id="peer"
      bind:value={peer}
      placeholder="Paste a member's key"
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
      <li class="empty">No messages yet. Contacts and real chats arrive in the next phase; for now paste a member's key above.</li>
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
  header,
  nav {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  header {
    justify-content: space-between;
  }
  nav {
    flex-wrap: wrap;
  }
  .who {
    font-weight: 600;
    margin-right: auto;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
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
  .peer {
    display: flex;
    align-items: center;
    gap: 8px;
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 8px 10px;
  }
  .label {
    color: var(--muted);
    font-size: 0.8rem;
    white-space: nowrap;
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
    min-height: 120px;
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
