<script lang="ts">
  // App lock settings (Settings › General › Privacy): turn it on with a PIN,
  // biometric unlock, when it locks, the panic PIN, removing it.
  import { onMount } from 'svelte';
  import { MIN_PIN_DIGITS } from '@cha7/shared';
  import type { Identity } from '../lib/identity.ts';
  import type { Chats } from '../lib/chats.svelte.ts';
  import Icon from './Icon.svelte';
  import { holdReload } from '../lib/update.svelte.ts';
  import {
    LOCK_AFTER,
    bioConfirm,
    bioCreate,
    bioProblem,
    bioRemove,
    hasPlatformAuth,
    lock,
    lockChangePin,
    lockNow,
    lockRemove,
    lockRemovePanic,
    lockSetAfter,
    lockSetPanic,
    lockTurnOn,
    pinProblem,
    type BioPending,
  } from '../lib/lock.svelte.ts';

  let { me, chats }: { me: Identity; chats: Chats } = $props();

  // A PIN typed, or the lock being turned on or off: no automatic update reload.
  $effect(() => {
    if (busy || form || pin1 || pin2 || progress !== null || pending) return holdReload('lock settings');
  });

  let pin1 = $state('');
  let pin2 = $state('');
  let busy = $state(false);
  let error = $state('');
  let done = $state('');
  /** Sealing or opening what is stored, 0..1. */
  let progress = $state<number | null>(null);
  /** While the stored data is being sealed (`on`) or opened (`off`). */
  let working = $state<'on' | 'off'>('on');
  /** Which small form is open. */
  let form = $state<'pin' | 'panic' | 'remove' | null>(null);
  /** Why biometric unlock can't be offered ('' = it can); null until known. */
  let bioWhy = $state<string | null>(null);
  /** Known before any tap: the passkey call must be the first thing a tap does. */
  let platform = false;
  /** A new passkey that still has to be asked once (a second tap). */
  let pending = $state.raw<BioPending | null>(null);

  onMount(async () => {
    const why = await bioProblem();
    if (!why) platform = await hasPlatformAuth();
    bioWhy = why;
  });

  const say = (e: unknown) => (e instanceof Error && e.message ? e.message : 'That did not work. Try again.');
  function openForm(f: typeof form) {
    form = f;
    pin1 = pin2 = '';
    error = done = '';
  }
  /** What is wrong with the two PIN fields, or ''. */
  const pinsProblem = () => pinProblem(pin1) || (pin1 !== pin2 ? "The two PINs don't match." : '');

  async function run(what: () => Promise<void>, ok: string) {
    error = done = '';
    busy = true;
    try {
      await what();
      done = ok;
      form = null;
      pin1 = pin2 = '';
    } catch (e) {
      error = say(e);
    } finally {
      busy = false;
      progress = null;
    }
  }

  function turnOn() {
    const bad = pinsProblem();
    if (bad) return void (error = bad);
    working = 'on';
    progress = 0;
    void run(() => lockTurnOn(me, chats.deviceId, pin1, (p) => (progress = p)), 'The lock is on.');
  }
  function changePin() {
    const bad = pinsProblem();
    if (bad) return void (error = bad);
    void run(() => lockChangePin(me, chats.deviceId, pin1), 'PIN changed.');
  }
  function setPanic() {
    const bad = pinsProblem();
    if (bad) return void (error = bad);
    void run(() => lockSetPanic(me, pin1), 'Panic PIN set.');
  }
  function remove() {
    working = 'off';
    progress = 0;
    void run(() => lockRemove(me, (p) => (progress = p)), 'The lock is off.');
  }

  // Both passkey steps start in the tap itself, with nothing awaited before
  // the browser's call (Safari refuses a passkey prompt that isn't a tap's doing).
  function bioOn() {
    if (busy) return;
    error = done = '';
    busy = true;
    bioCreate(platform)
      .then((r) => {
        if (r === 'done') done = 'Face ID / fingerprint unlock is on.';
        else pending = r;
      })
      .catch((e) => (error = say(e)))
      .finally(() => (busy = false));
  }
  function bioSecond() {
    const p = pending;
    if (busy || !p) return;
    error = done = '';
    busy = true;
    bioConfirm(p)
      .then(() => {
        pending = null;
        done = 'Face ID / fingerprint unlock is on.';
      })
      .catch((e) => (error = say(e)))
      .finally(() => (busy = false));
  }
</script>

<h3><Icon name="lock" /> App lock</h3>
{#if progress !== null}
  <p class="small" role="status">{working === 'off' ? 'Removing the lock' : 'Encrypting what is stored here'}… keep cha7 open.</p>
  <progress max="1" value={progress}></progress>
{:else if !lock.on}
  <p class="muted small">
    Off. With the lock on, cha7 asks for a PIN (or Face ID / fingerprint) when it is opened, and what it keeps on this
    device is encrypted: message text, photos and files, names, your account key. The PIN is checked with the server's
    help, so unlocking needs internet; after 10 wrong tries the PIN stops working for good.
  </p>
  <div class="pins">
    <div><label for="lockp1">PIN ({MIN_PIN_DIGITS} digits or more)</label>
    <input id="lockp1" type="password" inputmode="numeric" pattern="[0-9]*" autocomplete="off" bind:value={pin1} disabled={busy} /></div>
    <div><label for="lockp2">PIN confirmation</label>
    <input id="lockp2" type="password" inputmode="numeric" pattern="[0-9]*" autocomplete="off" bind:value={pin2} disabled={busy} /></div>
  </div>
  <button type="button" class="ghost" disabled={busy || !pin1 || !pin2} onclick={turnOn}>{busy ? 'Turning on…' : 'Turn on the lock'}</button>
  <p class="muted small">
    A forgotten PIN can't be reset: without it (or biometric unlock) the data on this device is lost.
  </p>
{:else}
  <p class="muted small">On. What cha7 keeps on this device is encrypted and opens with your PIN{lock.bio ? ' or Face ID / fingerprint' : ''}.</p>
  <button type="button" class="ghost" onclick={lockNow}><Icon name="lock" /> Lock now</button>

  <p class="small">Lock when cha7 was in the background:</p>
  {#each LOCK_AFTER as o (o.ms)}
    <label class="check">
      <input type="radio" name="lockafter" checked={lock.after === o.ms} onchange={() => void lockSetAfter(o.ms).catch((e) => (error = say(e)))} />
      {o.label}
    </label>
  {/each}
  <p class="muted small">Closing or reloading cha7 always locks it. A call or a P2P chat keeps it open.</p>

  {#if lock.bio}
    <p class="small"><Icon name="fingerprint" /> Face ID / fingerprint unlock is on. It works without the internet.</p>
    <button type="button" class="ghost" disabled={busy} onclick={() => void run(bioRemove, 'Face ID / fingerprint unlock is off. Its passkey ("cha7 app lock") can be deleted in your password manager.')}>
      Turn off Face ID / fingerprint
    </button>
  {:else if pending}
    <p class="small">One more step: confirm once, so the new passkey can open the lock.</p>
    <button type="button" class="ghost" disabled={busy} onclick={bioSecond}><Icon name="fingerprint" /> Confirm with Face ID / fingerprint</button>
  {:else if bioWhy === ''}
    <button type="button" class="ghost" disabled={busy} onclick={bioOn}><Icon name="fingerprint" /> Unlock with Face ID / fingerprint</button>
    <p class="muted small">
      Saves a passkey named "cha7 app lock" on this device. The PIN keeps working. Note: the phone may accept its own
      passcode in place of your face or finger.
    </p>
  {:else if bioWhy}
    <p class="muted small">{bioWhy}</p>
  {/if}

  {#if form === 'pin'}
    <div class="pins">
      <div><label for="lockp1">New PIN ({MIN_PIN_DIGITS} digits or more)</label>
      <input id="lockp1" type="password" inputmode="numeric" pattern="[0-9]*" autocomplete="off" bind:value={pin1} disabled={busy} /></div>
      <div><label for="lockp2">New PIN confirmation</label>
      <input id="lockp2" type="password" inputmode="numeric" pattern="[0-9]*" autocomplete="off" bind:value={pin2} disabled={busy} /></div>
    </div>
    <button type="button" class="ghost" disabled={busy || !pin1 || !pin2} onclick={changePin}>{busy ? 'Changing…' : 'Change PIN'}</button>
    <button type="button" class="ghost" disabled={busy} onclick={() => openForm(null)}>Cancel</button>
  {:else if form === 'panic'}
    <p class="small">
      A second PIN for an emergency. Typed on the lock screen, it deletes everything cha7 keeps on this device, at once
      and without asking, and the server forgets this device. The screen then looks like a new install. It must differ
      from your PIN. Other devices of yours and a backup file are not touched.
    </p>
    <div class="pins">
      <div><label for="lockp1">Panic PIN ({MIN_PIN_DIGITS} digits or more)</label>
      <input id="lockp1" type="password" inputmode="numeric" pattern="[0-9]*" autocomplete="off" bind:value={pin1} disabled={busy} /></div>
      <div><label for="lockp2">Panic PIN confirmation</label>
      <input id="lockp2" type="password" inputmode="numeric" pattern="[0-9]*" autocomplete="off" bind:value={pin2} disabled={busy} /></div>
    </div>
    <button type="button" class="ghost" disabled={busy || !pin1 || !pin2} onclick={setPanic}>{busy ? 'Saving…' : lock.panic ? 'Change panic PIN' : 'Set panic PIN'}</button>
    {#if lock.panic}
      <button type="button" class="ghost danger" disabled={busy} onclick={() => void run(() => lockRemovePanic(me), 'Panic PIN removed.')}>Remove panic PIN</button>
    {/if}
    <button type="button" class="ghost" disabled={busy} onclick={() => openForm(null)}>Cancel</button>
  {:else if form === 'remove'}
    <p class="small">Removes the lock: what is stored on this device is decrypted again, and anyone holding it can open cha7.</p>
    <button type="button" class="ghost danger" disabled={busy} onclick={remove}>{busy ? 'Removing…' : 'Remove PIN'}</button>
    <button type="button" class="ghost" disabled={busy} onclick={() => openForm(null)}>Cancel</button>
  {:else}
    <div class="row">
      <button type="button" class="ghost" disabled={busy} onclick={() => openForm('pin')}>Change PIN</button>
      <button type="button" class="ghost danger" disabled={busy} onclick={() => openForm('remove')}>Remove PIN</button>
      <button type="button" class="ghost" disabled={busy} onclick={() => openForm('panic')}>{lock.panic ? 'Change Panic PIN' : 'Add Panic PIN'}</button>
    </div>
  {/if}
{/if}
{#if error}<p class="error small" role="alert">{error}</p>{/if}
{#if done}<p class="muted small" role="status">{done}</p>{/if}

<style>
  h3 {
    font-size: 0.95rem;
    margin: 10px 0 0;
    padding-top: 12px;
    border-top: 1px solid var(--border);
  }
  progress {
    width: 100%;
    accent-color: var(--green);
  }
  /* The PIN and its confirmation side by side, sharing the card's width
     evenly (phones too). A longer label wraps; the fields stay level. */
  .pins {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 8px 12px;
  }
  .pins > div {
    display: flex;
    flex-direction: column;
    justify-content: flex-end;
    gap: 8px;
    min-width: 0;
  }
  .pins input {
    width: 100%;
    box-sizing: border-box;
  }
  .row {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
</style>
