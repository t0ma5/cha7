<script lang="ts">
  // Settings › Devices, "Log out this device" (lib/logout.ts). The first tap
  // says what goes and what stays; the only device of an account (or one that
  // can't tell) also asks for a typed word, since the account goes with it.
  import Icon from './Icon.svelte';
  import type { Chats } from '../lib/chats.svelte.ts';
  import type { Identity } from '../lib/identity.ts';
  import { agoText } from '../lib/autobackup.ts';
  import { inDemo } from '../lib/demoflag.ts';
  import { logOut } from '../lib/logout.ts';
  import { runPasskeyRefresh, type PasskeyState } from '../lib/passkey.ts';
  import { holdReload } from '../lib/update.svelte.ts';

  let { chats, me, onBackup }: { chats: Chats; me: Identity; onBackup: () => void } = $props();

  const WORD = 'LOG OUT';
  let asking = $state(false);
  let typed = $state('');
  let busy = $state(false);
  let error = $state('');
  /** The passkey backup, brought up to date when the question opens (null: none); undefined while that runs. */
  let pk = $state.raw<PasskeyState | null | undefined>(undefined);
  let askedAt = $state(0);

  $effect(() => {
    if (busy) return holdReload('log out');
  });

  const others = $derived(chats.devices.filter((d) => d.id !== chats.deviceId));
  /** The server's device list is in (not while this device has been offline since it was opened). */
  const known = $derived(chats.devices.length > 0);
  /** The admin removed the account: there is nothing left to lose but what is stored here. */
  const removed = $derived(chats.status === 'removed');
  const alone = $derived(others.length === 0 && !removed);
  const offline = $derived(chats.status === 'offline' || chats.status === 'connecting');
  const seen = (ts: number) => new Date(ts).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' });

  function ask() {
    asking = true;
    typed = error = '';
    pk = undefined;
    askedAt = Date.now();
    // What changed since the last daily upload belongs in the backup before this device goes.
    void runPasskeyRefresh(me, { force: true }).then((s) => (pk = s), () => (pk = null));
  }

  async function go() {
    if (busy || (alone && typed.trim().toUpperCase() !== WORD)) return;
    if (inDemo()) {
      error = 'Not in the demo: there is no account on this page to log out of.';
      return;
    }
    busy = true;
    error = '';
    try {
      await logOut(chats);
    } catch {
      error = 'What is stored here could not be deleted. Close other cha7 tabs, reload this page and look here again, or clear the data of this site in the browser.';
      busy = false;
    }
  }
</script>

<section class="panel out" aria-labelledby="out-h">
  <h2 id="out-h"><Icon name="leave" /> Log out this device</h2>
  <p class="small">
    {#if removed}
      This account was removed from the server. This deletes what is left of it here: chats and files.
    {:else}
      Deletes your account, chats and files from this device and takes it off the list above. Your account stays: use it on your other devices, or
      bring it back here with a device link or a backup.
    {/if}
  </p>
  {#if !asking}
    <button type="button" class="ghost danger" onclick={ask}>Log out this device</button>
  {:else}
    {#if alone}
      <div class="note warn">
        <span>
          <strong>{known ? 'This is your only device.' : "No connection, so cha7 can't see if you have another device."}</strong>
          Without another device or a backup, your account is lost for good.
          {#if pk === undefined}
            Looking at your backups…
          {:else if pk && !pk.error && pk.at >= askedAt}
            Your passkey backup is up to date: account, contacts and groups, no messages.
          {:else if pk && pk.at > 0}
            Your passkey backup is from {agoText(pk.at, Date.now())}: account, contacts and groups, no messages.
          {:else if me.backedUpAt}
            Last backup file: {agoText(me.backedUpAt, Date.now())}. What came after it isn't in it.
          {:else}
            You have no backup yet.
          {/if}
        </span>
      </div>
      <button type="button" class="ghost" disabled={busy} onclick={onBackup}>Back up first</button>
    {:else if removed}
      <p class="small">The chats on this device are deleted for good.</p>
    {:else}
      <p class="small">Your account stays on:</p>
      <ul class="stay small">
        {#each others as d (d.id)}
          <li>{chats.deviceName(d.id)} <span class="muted">· seen {seen(d.seen)}</span></li>
        {/each}
      </ul>
      <p class="small">Messages, photos and files that only this device has are deleted for good.</p>
    {/if}
    {#if chats.queued > 0 && !removed}
      <p class="note warn"><span>{chats.queued === 1 ? '1 message has' : `${chats.queued} messages have`} not been sent yet and never will be if you log out now.</span></p>
    {/if}
    {#if offline && !alone}
      <p class="note warn"><span>No connection: your other devices will still list this one. Tap “Forget” there.</span></p>
    {/if}
    {#if alone}
      <label for="out-word">Type {WORD} to confirm</label>
      <input id="out-word" bind:value={typed} autocomplete="off" disabled={busy} />
    {/if}
    <div class="btns">
      <button type="button" class="ghost danger" disabled={busy || (alone && typed.trim().toUpperCase() !== WORD)} onclick={go}>
        {busy ? 'Logging out…' : 'Yes, log out'}
      </button>
      <button type="button" class="ghost" disabled={busy} onclick={() => (asking = false)}>Stay</button>
    </div>
    {#if error}<p class="error small" role="alert">{error}</p>{/if}
  {/if}
</section>

<style>
  .stay {
    margin: 0;
    padding-left: 1.2em;
    overflow-wrap: anywhere;
  }
  .btns {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  .danger {
    color: var(--danger) !important;
  }
</style>
