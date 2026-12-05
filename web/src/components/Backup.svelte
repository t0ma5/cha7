<script lang="ts">
  import Icon from './Icon.svelte';
  import { MEMBER_LABELS_KEY, backupFileName, createBackup, passphraseProblem } from '../lib/backup.ts';
  import { saveIdentity, type Identity } from '../lib/identity.ts';
  import { kvGet, listAllMessages, listContacts } from '../lib/db.ts';
  import { MY_INVITES_KEY, type MyInvites } from '../lib/api.ts';
  import { loadChain } from '../lib/keys.ts';
  import { holdReload } from '../lib/update.svelte.ts';

  let { me, onDone, onCancel }: { me: Identity; onDone: (id: Identity) => void; onCancel?: () => void } = $props();

  let p1 = $state('');
  let p2 = $state('');
  let busy = $state(false);
  // A passphrase typed or a backup being made: no automatic update reload.
  $effect(() => {
    if (busy || p1 || p2) return holdReload('backup');
  });
  /** File name of the backup just offered for download, waiting for "it's saved". */
  let saved = $state<string | null>(null);

  async function confirmSaved() {
    const { pub: _p, sign: _s, xSecret: _x, ...stored } = me;
    saved = null;
    onDone(await saveIdentity({ ...stored, backedUpAt: Date.now() }));
  }
  let withHistory = $state(false);
  let error = $state('');

  const problem = $derived(p1 ? passphraseProblem(p1, me.name) : null);
  const mismatch = $derived(p2.length > 0 && p1 !== p2);

  async function save(e: SubmitEvent) {
    e.preventDefault();
    if (problem || p1 !== p2) return;
    busy = true;
    error = '';
    try {
      const contacts = await listContacts();
      const chain = await loadChain();
      if (!chain) throw new Error('This device has no keys yet. Open cha7 on your other device once, then try again.');
      const blob = await createBackup(me, p1, {
        chain,
        contacts,
        messages: withHistory ? await listAllMessages() : undefined,
        invites: (await kvGet<MyInvites>(MY_INVITES_KEY)) ?? undefined,
        labels: (await kvGet<Record<string, string>>(MEMBER_LABELS_KEY)) ?? undefined,
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = backupFileName(me.name);
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      // The browser doesn't say whether the file was really saved (a cancelled
      // download looks the same): ask before counting it as backed up.
      saved = a.download;
    } catch (err) {
      error = err instanceof Error ? err.message : 'Backup failed.';
    } finally {
      busy = false;
    }
  }
</script>

{#if saved}
  <!-- The browser can't tell a saved file from a cancelled download: one clear question. -->
  <section class="panel savedq" aria-labelledby="savedq-h">
    <h2 id="savedq-h">Is the backup saved?</h2>
    <p>Check that <strong>{saved}</strong> is in your downloads (or wherever you saved it).</p>
    <button type="button" class="yes" onclick={confirmSaved}>Yes, it's saved</button>
    <button type="button" class="ghost" onclick={() => (saved = null)}>No, download again</button>
    <p class="muted small">The yellow “No backup yet” reminder goes away once you confirm.</p>
  </section>
{:else}
<form class="panel" onsubmit={save}>
  <h2><Icon name="download" /> Save a backup</h2>
  <p class="small">
    Your account exists only on this device. If this browser's data is cleared or the device is lost,
    the backup file is the <strong>only</strong> way back. Nobody, including the admin, can recover it.
  </p>
  <label for="p1">Passphrase (12+ characters, a few random words work well)</label>
  <input id="p1" type="password" bind:value={p1} autocomplete="new-password" required />
  {#if problem}<p class="error small">{problem}</p>{/if}
  <label for="p2">Repeat passphrase</label>
  <input id="p2" type="password" bind:value={p2} autocomplete="new-password" required />
  {#if mismatch}<p class="error small">Passphrases don't match.</p>{/if}
  <label class="check">
    <input type="checkbox" bind:checked={withHistory} />
    Include chat history (bigger file; contacts and blocks are always included)
  </label>
  <p class="muted small">
    Store the file somewhere other than this device (cloud drive, USB stick, email to yourself) and the
    passphrase in a password manager. Forgetting the passphrase makes the file useless.
  </p>
  <button type="submit" disabled={busy || !!problem || !p1 || p1 !== p2}>
    {busy ? 'Encrypting… (a few seconds)' : 'Download backup file'}
  </button>
  {#if onCancel}<button type="button" class="link later" onclick={onCancel}>Later</button>{/if}
  {#if error}<p class="error" role="alert">{error}</p>{/if}
</form>
{/if}

<style>
  .savedq {
    display: flex;
    flex-direction: column;
    gap: 10px;
    border: 2px solid var(--green);
  }
  .savedq p {
    margin: 0;
  }
  .savedq .yes {
    background: var(--green);
    color: var(--accent-ink);
    font-weight: 700;
    padding-block: 12px;
  }
  .later {
    align-self: center;
  }
</style>
