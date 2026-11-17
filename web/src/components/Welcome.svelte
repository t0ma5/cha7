<script lang="ts">
  import { cleanName } from '@cha7/shared';
  import { join } from '../lib/api.ts';
  import { pendingSeed, saveIdentity, type Identity } from '../lib/identity.ts';
  import { restoreBackup } from '../lib/backup.ts';
  import { kvSet, markSeen, putContact, putMessage } from '../lib/db.ts';
  import { fetchLink } from '../lib/link.ts';
  import { validContact, validMessage } from '../lib/backup.ts';

  let {
    invite,
    deviceLink = null,
    onReady,
  }: {
    /** Invite token or bootstrap secret from the link, if any (+ who sent the invite). */
    invite: { kind: 'invite' | 'bootstrap'; secret: string; inviterName?: string } | null;
    /** One-time link from my other device. */
    deviceLink?: { id: string; key: string } | null;
    onReady: (id: Identity) => void;
  } = $props();

  async function doLink() {
    if (!deviceLink) return;
    busy = true;
    error = '';
    try {
      const r = await fetchLink(deviceLink.id, deviceLink.key, linkCode);
      for (const c of r.contacts.filter(validContact)) await putContact(c);
      for (const m of r.messages.filter(validMessage)) {
        await putMessage(m);
        await markSeen(m.peer, m.id);
      }
      if (r.contacts.some((c) => c.status !== 'request')) await kvSet('contactsEverSet', true);
      onReady(await saveIdentity(r.identity));
    } catch (err) {
      error = err instanceof Error ? err.message : 'Linking failed.';
    } finally {
      busy = false;
    }
  }

  let linkCode = $state('');
  // svelte-ignore state_referenced_locally
  let mode = $state<'join' | 'restore' | 'link'>(deviceLink ? 'link' : invite ? 'join' : 'restore');
  let name = $state('');
  let busy = $state(false);
  let error = $state('');

  let file = $state<File | null>(null);
  let passphrase = $state('');

  const cleaned = $derived(cleanName(name));

  async function doJoin(e: SubmitEvent) {
    e.preventDefault();
    if (!invite || !cleaned) return;
    busy = true;
    error = '';
    try {
      const seed = await pendingSeed();
      const res = await join(invite.kind, invite.secret, seed);
      const id = await saveIdentity({
        v: 1,
        seed,
        name: cleaned,
        cert: res.cert,
        admin: res.admin,
        created: Date.now(),
        backedUpAt: null,
      });
      onReady(id);
    } catch (err) {
      error = err instanceof Error ? err.message : 'Something went wrong.';
    } finally {
      busy = false;
    }
  }

  async function doRestore(e: SubmitEvent) {
    e.preventDefault();
    if (!file) return;
    busy = true;
    error = '';
    try {
      if (file.size > 64 * 1024 * 1024) throw new Error('That file is too big to be a cha7 backup.');
      const r = await restoreBackup(await file.text(), passphrase);
      for (const c of r.contacts) await putContact(c);
      for (const m of r.messages) {
        await putMessage(m);
        if (!m.out) await markSeen(m.peer, m.id);
      }
      if (r.contacts.some((c) => c.status !== 'request')) await kvSet('contactsEverSet', true);
      onReady(await saveIdentity(r.identity));
    } catch (err) {
      error = err instanceof Error ? err.message : 'Restore failed.';
    } finally {
      busy = false;
    }
  }
</script>

<main class="narrow">
  <h1>cha7</h1>
  <p class="muted">Private, end-to-end encrypted messages. Invite only.</p>

  {#if mode === 'link' && deviceLink}
    <div class="panel">
      <h2>Link this device</h2>
      <p class="small">
        This brings your cha7 account, contacts and chat text from your other device. Only continue if you made
        this link yourself, just now.
      </p>
      <label for="lcode">Code shown on your other device</label>
      <input
        id="lcode"
        bind:value={linkCode}
        placeholder="XXXX-XXXX"
        autocomplete="one-time-code"
        autocapitalize="characters"
        spellcheck="false"
        maxlength="12"
      />
      <button type="button" onclick={doLink} disabled={busy || linkCode.replace(/[^0-9a-z]/gi, '').length !== 8}>
        {busy ? 'Linking…' : 'Link this device'}
      </button>
      <button type="button" class="link" onclick={() => (mode = 'restore')}>Restore from a backup instead</button>
    </div>
  {:else if mode === 'join' && invite}
    <form class="panel" onsubmit={doJoin}>
      <h2>
        {invite.kind === 'bootstrap'
          ? 'Set up the admin account'
          : invite.inviterName
            ? `${invite.inviterName} invited you`
            : "You're invited"}
      </h2>
      <label for="name">Your name, as contacts will see it</label>
      <input id="name" bind:value={name} maxlength="64" autocomplete="nickname" required />
      <p class="muted small">
        Your account lives only on this device.{#if invite.inviterName}{' '}You'll be connected to {invite.inviterName} right away.{/if}
        Save an encrypted backup soon after (the yellow card reminds you).
      </p>
      <button type="submit" disabled={busy || !cleaned}>{busy ? 'Creating…' : 'Create my account'}</button>
      <button type="button" class="link" onclick={() => (mode = 'restore')}>I already have a backup</button>
    </form>
  {:else}
    <form class="panel" onsubmit={doRestore}>
      <h2>Restore from backup</h2>
      {#if !invite}
        <p class="muted small">
          New here? You need an invite link from a member. Open it on this device.
        </p>
      {/if}
      <label for="file">Backup file</label>
      <input
        id="file"
        type="file"
        accept=".json,application/json"
        onchange={(e) => (file = e.currentTarget.files?.[0] ?? null)}
        required
      />
      <label for="pass">Passphrase</label>
      <input id="pass" type="password" bind:value={passphrase} autocomplete="current-password" required />
      <button type="submit" disabled={busy || !file || !passphrase}>{busy ? 'Decrypting…' : 'Restore'}</button>
      {#if invite}
        <button type="button" class="link" onclick={() => (mode = 'join')}>Back to invite</button>
      {/if}
    </form>
  {/if}

  {#if error}<p class="error" role="alert">{error}</p>{/if}
</main>
