<script lang="ts">
  // The lock screen: all there is of the app until the database key is back.
  // Nothing stored is read or decrypted here, and nothing is connected.
  import { onMount } from 'svelte';
  import { LOCK_MAX_TRIES } from '@cha7/shared';
  import Icon from './Icon.svelte';
  import { holdReload } from '../lib/update.svelte.ts';
  import { finishMigration, unlockWithBio, unlockWithPin, wipeDevice, type LockRecord } from '../lib/lock.svelte.ts';

  let { rec, onOpen }: { rec: LockRecord; onOpen: () => void } = $props();

  let pin = $state('');
  let busy = $state(false);
  let error = $state('');
  /** Tries left after a wrong PIN (null: none was wrong yet). */
  let left = $state<number | null>(null);
  /** The server no longer has its half of the key: the PIN can't open this device any more. */
  let gone = $state(false);
  /** The server no longer takes this copy's unlock token (an old copy of the data): the PIN can't open it. */
  let stale = $state(false);
  let online = $state(typeof navigator === 'undefined' ? true : navigator.onLine);
  /** Finishing an interrupted change of the lock, 0..1. */
  let progress = $state<number | null>(null);
  let stuck = $state(false);
  let wipeOpen = $state(false);
  let wipeText = $state('');
  let wiping = $state(false);

  // Mid-unlock (a PIN typed or being checked, a change being finished): no automatic update reload.
  $effect(() => {
    if (busy || pin || progress !== null || wipeOpen || wiping) return holdReload('unlock');
  });

  onMount(() => {
    const on = () => (online = navigator.onLine);
    addEventListener('online', on);
    addEventListener('offline', on);
    return () => {
      removeEventListener('online', on);
      removeEventListener('offline', on);
    };
  });

  const say = (e: unknown, fallback: string) => (e instanceof Error && e.message ? e.message : fallback);

  /** Unlocked: finish what a closed tab or a crash interrupted, then the app. */
  async function opened() {
    if (rec.mig) {
      progress = 0;
      try {
        await finishMigration((p) => (progress = p));
      } catch (e) {
        stuck = true;
        error = say(e, 'Could not finish.');
        return;
      }
    }
    onOpen();
  }

  // Straight from the tap, nothing awaited first: Safari only opens the passkey sheet then.
  function withBio() {
    if (busy) return;
    error = '';
    busy = true;
    unlockWithBio(rec)
      .then(opened)
      .catch((e) => (error = say(e, 'That did not work. Use the PIN.')))
      .finally(() => (busy = false));
  }

  async function withPin(e: SubmitEvent) {
    e.preventDefault();
    if (busy || !pin) return;
    error = '';
    busy = true;
    try {
      const r = await unlockWithPin(rec, pin);
      pin = '';
      if (r.r === 'ok') return await opened();
      if (r.r === 'gone') gone = true;
      else if (r.r === 'stale') stale = true;
      else {
        left = r.left;
        if (r.left === 0) gone = true;
      }
    } catch (err) {
      error = say(err, 'Could not check the PIN.');
    } finally {
      busy = false;
    }
  }

  async function wipe() {
    wiping = true;
    await wipeDevice();
  }
</script>

<main class="narrow lock">
  <span class="logo big" aria-hidden="true"></span>
  {#if progress !== null}
    <h1>{rec.mig === 'off' ? 'Removing the lock…' : 'Encrypting…'}</h1>
    <progress max="1" value={progress}></progress>
    <p class="muted small">Finishing what was interrupted. Keep cha7 open.</p>
    {#if stuck}
      <p class="error small" role="alert">{error}</p>
      <button type="button" onclick={() => location.reload()}>Try again</button>
    {/if}
  {:else}
    <h1><Icon name="lock" /> cha7 is locked</h1>

    {#if rec.bio}
      <button type="button" disabled={busy} onclick={withBio}><Icon name="fingerprint" /> Unlock with Face ID / fingerprint</button>
    {/if}

    {#if stale}
      <p class="error small" role="alert">
        The PIN can't open this copy of cha7's data: it is older than the last PIN unlock (for example a restored browser profile or a copied
        phone). Nothing was checked, and the try was counted.
        {rec.bio
          ? 'Face ID / fingerprint still works; then set the PIN again in Settings.'
          : 'Delete the data on this device, then restore a backup or link this device again.'}
      </p>
    {:else if gone}
      <p class="error small" role="alert">
        The PIN can't open this device any more: it was wrong {LOCK_MAX_TRIES} times, or this device was forgotten from another one.
        {rec.bio
          ? 'Face ID / fingerprint still works.'
          : 'What is stored here can never be read again. Delete it, then restore a backup or link this device again.'}
      </p>
    {:else}
      <form onsubmit={withPin}>
        <label for="lockpin">PIN</label>
        <input
          id="lockpin"
          type="password"
          inputmode="numeric"
          pattern="[0-9]*"
          autocomplete="off"
          enterkeyhint="go"
          bind:value={pin}
          disabled={busy} />
        <button type="submit" class={rec.bio ? 'ghost' : ''} disabled={busy || !pin}>{busy ? 'Checking…' : 'Unlock'}</button>
      </form>
      {#if !online}
        <p class="muted small" role="status">
          No connection. The PIN is checked with the server, so it needs the internet{rec.bio ? '; Face ID / fingerprint works without' : ''}.
        </p>
      {/if}
      {#if left !== null}
        <p class="error small" role="alert">
          Wrong PIN. {left} {left === 1 ? 'try' : 'tries'} left{left <= 3 ? `: after that the PIN stops working for good${rec.bio ? '' : ', and what is stored here can never be read again'}.` : '.'}
        </p>
      {/if}
    {/if}
    {#if error}<p class="error small" role="alert">{error}</p>{/if}

    {#if wipeOpen}
      <p class="small">
        Deletes the account and all chats from this device. Nothing here can be read without the PIN{rec.bio ? ' or the passkey' : ''}.
        Afterwards you can restore a backup file or link this device from another one of yours.
      </p>
      <label for="lockwipe">Type DELETE to confirm</label>
      <input id="lockwipe" bind:value={wipeText} autocomplete="off" />
      <button type="button" class="ghost danger" disabled={wipeText !== 'DELETE' || wiping} onclick={wipe}>
        {wiping ? 'Deleting…' : 'Delete data on this device'}
      </button>
      <button type="button" class="ghost" onclick={() => (wipeOpen = false)}>Cancel</button>
    {:else}
      <button type="button" class="link small" onclick={() => (wipeOpen = true)}>Forgot the PIN?</button>
    {/if}
  {/if}
</main>

<style>
  .lock {
    text-align: center;
    padding-top: max(32px, env(safe-area-inset-top));
  }
  .lock .logo {
    align-self: center;
  }
  h1 {
    font-size: 1.2rem;
    margin: 0;
  }
  form {
    display: flex;
    flex-direction: column;
    gap: 10px;
    text-align: left;
  }
  input {
    text-align: center;
    letter-spacing: 0.3em;
  }
  #lockwipe {
    letter-spacing: normal;
  }
  progress {
    width: 100%;
    accent-color: var(--green);
  }
  button.link {
    align-self: center;
  }
</style>
