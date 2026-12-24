<script lang="ts">
  import { onMount } from 'svelte';
  import { inviteFragment, parseFragment, type FragmentAction } from '@cha7/shared';
  import { loadIdentity, type Identity } from './lib/identity.ts';
  import { forgetLink, forgetStaleLink } from './lib/link.ts';
  import { dropOldLocks, followOtherTabs, readLock, watchAutoLock, type LockRecord } from './lib/lock.svelte.ts';
  import { claimTab, tab, takeTab } from './lib/tab.svelte.ts';
  import { holdReload } from './lib/update.svelte.ts';
  import { dropStaleShare, ignoreStrayDrops, openedByShare } from './lib/sharein.ts';
  import { openedForNewNote } from './lib/pwa.ts';
  import LockScreen from './components/LockScreen.svelte';
  import Home from './components/Home.svelte';

  // The start page is a file of its own, loaded only without an account. It
  // is left out of the app's version (vite.config.ts), so changing its text
  // doesn't ask everyone who has the app open to update.
  let welcome: Promise<typeof import('./components/Welcome.svelte').default> | null = null;
  const loadWelcome = () => (welcome ??= import('./components/Welcome.svelte').then((m) => m.default));

  // Read the fragment once, then wipe it from the address bar and history so
  // invite tokens and bootstrap secrets don't linger.
  // Also set when a link is pasted on the start screen (the installed iPhone
  // app has no address bar, and links always open in Safari), and cleared by
  // "Use a different link" (an expired or used link must not be a dead end).
  let action = $state<FragmentAction | null>(parseFragment(location.hash));
  if (location.hash) history.replaceState(null, '', location.pathname + location.search);
  // Opened by a share from another app (the service worker's redirect, lib/sharein.ts): the mark goes
  // from the address. What was shared waits on this device; Home asks where to send it.
  if (openedByShare()) history.replaceState(null, '', location.pathname);
  // Opened by "New note" in the app icon's menu (the manifest's shortcut, /?new=note): read once, and the
  // mark goes from the address. Home then opens Notes with an empty note: after the lock, if there is one.
  const byNewNote = openedForNewNote();
  if (byNewNote) history.replaceState(null, '', location.pathname);
  let newNote = $state(byNewNote);

  onMount(ignoreStrayDrops);

  let me = $state<Identity | null>(null);
  /** True only if an account already existed when this link was opened. */
  let inviteIgnored = $state(false);
  let loading = $state(true);
  let loadError = $state('');
  /** The app lock is on and not opened yet: only the lock screen is shown, nothing stored is read. */
  let locked = $state.raw<LockRecord | null>(null);

  const invite = $derived(
    action?.kind === 'invite'
      ? { kind: 'invite' as const, secret: action.token, inviterName: action.inviter.name || undefined }
      : action?.kind === 'bootstrap'
        ? { kind: 'bootstrap' as const, secret: action.secret, bad: action.bad }
        : null,
  );
  /** The invite as a link again, to copy into the Home Screen app on iPhone. */
  const inviteLink = $derived(
    action?.kind === 'invite' ? `${location.origin}/#${inviteFragment(action.token, action.inviter.pub, action.inviter.name)}` : null,
  );
  // svelte-ignore state_referenced_locally
  const contactLink = action?.kind === 'contact' ? { pub: action.pub, name: action.name, h: action.h } : null;
  const deviceLink = $derived(action?.kind === 'link' ? { id: action.id, key: action.key } : null);
  /** Set only when this session created the account from an invite that names its sender. */
  let joinedVia = $state<{ pub: string; name: string; token: string } | null>(null);

  // A link that waits for its account (an invite, a device link): it is gone from the
  // address bar, so an automatic update reload would lose it.
  $effect(() => {
    if (action && !me) return holdReload('link');
  });

  /** Reads the account (after the lock, if there is one, was opened). */
  async function boot() {
    try {
      me = await loadIdentity();
      inviteIgnored = me !== null && (invite !== null || deviceLink !== null);
      // A device-link download kept for a retry: gone once there is an account, or after an hour.
      void (me ? forgetLink() : forgetStaleLink()).catch(() => {});
      // (No account: "New note" means nothing, also not for the account made next.)
      if (!me) newNote = false;
      if (me) {
        watchAutoLock();
        // Lock records this device stopped using (a changed PIN, a removed lock) leave the server.
        void dropOldLocks(me).catch(() => {});
      }
    } catch {
      loadError = 'This browser blocks local storage (private mode?). cha7 needs it to keep your account.';
    } finally {
      loading = false;
    }
  }

  // One tab of the app at a time (lib/tab.svelte.ts): with an account, this
  // tab asks whether it is the one. While another tab is, only a notice shows
  // here, with "Use here"; nothing of the app runs (no socket, nothing read).
  $effect(() => {
    if (me) claimTab();
  });
  /** The notice was up since the account was read: the other tab may have changed it, so it is read again before the app comes back. */
  let stale = $state(false);
  $effect(() => {
    if (tab.mine === false) stale = true;
    else if (tab.mine && stale) {
      loadIdentity().then(
        (id) => {
          me = id;
          stale = false;
        },
        () => location.reload(),
      );
    }
  });

  onMount(async () => {
    followOtherTabs();
    // Something shared into the app long ago and never sent: gone, also while the app is still locked.
    void dropStaleShare();
    try {
      locked = await readLock();
    } catch {
      loadError = 'This browser blocks local storage (private mode?). cha7 needs it to keep your account.';
      loading = false;
      return;
    }
    if (locked) loading = false;
    else await boot();
  });
</script>

<svelte:boundary onerror={(e) => console.error(e)}>
{#if loading}
  <main class="narrow"><p class="muted">Loading…</p></main>
{:else if loadError}
  <main class="narrow"><p class="error">{loadError}</p></main>
{:else if locked}
  <LockScreen
    rec={locked}
    onOpen={() => {
      locked = null;
      loading = true;
      void boot();
    }} />
{:else if me && tab.mine === false}
  <main class="narrow">
    <h1>cha7 is open in another tab</h1>
    <p class="muted">cha7 works in one tab or window at a time on a device. Go on there, or use it here: the other one then stops and shows this notice.</p>
    <button type="button" onclick={takeTab}>Use here</button>
  </main>
{:else if me && (tab.mine === null || stale)}
  <main class="narrow"><p class="muted">Loading…</p></main>
{:else if me}
  {#if inviteIgnored}
    <p class="notice">You already have an account on this device, so the link was ignored.</p>
  {/if}
  <Home {me} {contactLink} inviter={joinedVia} {newNote} />
{:else}
  {#await loadWelcome() then Welcome}
    {#key action}
      <Welcome
        {invite}
        {inviteLink}
        {deviceLink}
        onPasted={(a) => (action = a)}
        onReady={(id) => {
          if (action?.kind === 'invite') joinedVia = { ...action.inviter, token: action.token };
          me = id;
        }} />
    {/key}
  {:catch}
    <main class="narrow">
      <p class="muted">The start page could not be loaded.</p>
      <button type="button" onclick={() => location.reload()}>Reload</button>
    </main>
  {/await}
{/if}
  {#snippet failed(_error, reset)}
    <main class="narrow">
      <h1>Something broke</h1>
      <p class="muted">Your account and chats are safe on this device. Try again, or reload the page.</p>
      <button type="button" onclick={reset}>Try again</button>
      <button type="button" class="ghost" onclick={() => location.reload()}>Reload</button>
    </main>
  {/snippet}
</svelte:boundary>

<style>
  .notice {
    max-width: 760px;
    margin: 8px auto 0;
    padding: 0 16px;
    color: var(--muted);
    font-size: 0.85rem;
  }
</style>
