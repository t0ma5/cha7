<script lang="ts">
  // Settings > Backup: "Automatic backup to a folder" (lib/autobackup.ts).
  // Off: a passphrase, how often, then the folder picker. On: where, when the
  // last one was written, what went wrong, "Back up now" and "Stop".
  import { onMount } from 'svelte';
  import Icon from './Icon.svelte';
  import { holdReload } from '../lib/update.svelte.ts';
  import { passphraseProblem } from '../lib/backup.ts';
  import { AUTO_KEEP, agoText, type AutoBackup, type AutoEvery } from '../lib/autobackup.ts';
  import {
    allowAutoBackup, autoBackupPermission, autoBackupSupported, loadAutoBackup, pickAutoBackupFolder, runAutoBackup, setAutoBackupOptions, turnOffAutoBackup, turnOnAutoBackup,
    type AutoResult,
  } from '../lib/autobackup-run.ts';

  let {
    name,
    lockOn,
    onResult,
  }: {
    /** My name (a passphrase built around it is refused, as for a backup by hand). */
    name: string;
    lockOn: boolean;
    /** A backup was tried here: the page that holds the reminder hears of it. */
    onResult: (r: AutoResult) => void;
  } = $props();

  const supported = autoBackupSupported();
  let cfg = $state<AutoBackup | null>(null);
  let loaded = $state(false);
  /** The browser wants a tap before it writes to the folder again. */
  let ask = $state(false);
  let busy = $state<'' | 'key' | 'run' | 'off'>('');
  let error = $state('');
  let said = $state('');
  let confirmStop = $state(false);

  // Turning it on
  let setup = $state(false);
  let p1 = $state('');
  let p2 = $state('');
  let every = $state<AutoEvery>('week');
  let withHistory = $state(false);
  // Being set up, or at work: no automatic update reload.
  $effect(() => {
    if (busy || setup || p1 || p2) return holdReload('auto backup');
  });
  const problem = $derived(p1 ? passphraseProblem(p1, name) : null);
  const mismatch = $derived(p2.length > 0 && p1 !== p2);

  async function refresh() {
    cfg = await loadAutoBackup();
    ask = !!cfg && (await autoBackupPermission()) === 'prompt';
    loaded = true;
  }
  onMount(() => void refresh().catch(() => (loaded = true)));

  function took(r: AutoResult) {
    onResult(r);
    if (r.st === 'done' || r.st === 'error' || r.st === 'ask') cfg = r.cfg;
    ask = r.st === 'ask';
    said = r.st === 'done' ? `Backup written: ${r.cfg.lastFile ?? ''}` : r.st === 'busy' ? 'A backup is being written already.' : '';
  }

  async function turnOn(e: SubmitEvent) {
    e.preventDefault();
    if (problem || !p1 || p1 !== p2 || busy) return;
    error = '';
    said = '';
    try {
      // The folder first: the browser only opens its picker right after a tap, and the key takes a few seconds.
      const folder = await pickAutoBackupFolder();
      if (!folder) return;
      busy = 'key';
      cfg = await turnOnAutoBackup(folder, p1, every, withHistory);
      p1 = p2 = '';
      setup = false;
      busy = 'run';
      took(await runAutoBackup({ force: true }));
    } catch (err) {
      error = err instanceof Error ? err.message : 'That did not work.';
    } finally {
      busy = '';
    }
  }

  async function now() {
    if (busy) return;
    error = '';
    said = '';
    busy = 'run';
    try {
      took(await runAutoBackup({ force: true }));
    } finally {
      busy = '';
    }
  }

  async function allow() {
    error = '';
    if (await allowAutoBackup()) {
      ask = false;
      await now();
    } else error = "The browser didn't allow it. Try again, or stop automatic backups and choose the folder again.";
  }

  async function setOpt(o: { every?: AutoEvery; history?: boolean }) {
    cfg = (await setAutoBackupOptions(o)) ?? cfg;
  }

  async function stop() {
    busy = 'off';
    try {
      await turnOffAutoBackup();
      cfg = null;
      ask = false;
      confirmStop = false;
      said = '';
      error = '';
    } finally {
      busy = '';
    }
  }
</script>

<section class="panel auto" aria-labelledby="auto-h">
  <h2 id="auto-h"><Icon name="folder" /> Automatic backup to a folder</h2>
  {#if !supported}
    <p class="muted small">This browser can't write to a folder by itself. Chrome and Edge can; here, save a backup file by hand now and then.</p>
  {:else if !loaded}
    <p class="muted small">…</p>
  {:else if cfg}
    <p class="small">
      On: an encrypted backup goes to <strong>{cfg.folder}</strong>
      {cfg.every === 'day' ? 'every day' : 'every week'}, while cha7 is open. The newest {AUTO_KEEP} are kept.
    </p>
    <p class="small status" aria-live="polite">
      {#if cfg.last}
        <span class="ok"><Icon name="check" /></span> Last automatic backup: {agoText(cfg.last, Date.now())}, {new Date(cfg.last).toLocaleString()}
      {:else}
        No automatic backup written yet.
      {/if}
    </p>
    {#if cfg.error}<p class="error small" role="alert"><Icon name="warn" /> {cfg.error}</p>{/if}
    {#if ask}
      <div class="note warn">
        <span>The browser wants your OK before cha7 writes to the folder again.</span>
        <button type="button" class="ghost" onclick={allow}>Allow backups to {cfg.folder}</button>
      </div>
    {/if}
    <span class="label">How often</span>
    <div class="seg">
      <button type="button" aria-pressed={cfg.every === 'week'} onclick={() => setOpt({ every: 'week' })}>Weekly</button>
      <button type="button" aria-pressed={cfg.every === 'day'} onclick={() => setOpt({ every: 'day' })}>Daily</button>
    </div>
    <label class="check">
      <input type="checkbox" checked={cfg.history} onchange={(e) => setOpt({ history: e.currentTarget.checked })} />
      Include chat history
    </label>
    <div class="btns">
      <button type="button" class="ghost" disabled={!!busy || ask} onclick={now}>{busy === 'run' ? 'Writing…' : 'Back up now'}</button>
      {#if confirmStop}
        <button type="button" class="ghost danger" disabled={!!busy} onclick={stop}>Yes, stop</button>
        <button type="button" class="ghost" onclick={() => (confirmStop = false)}>Keep on</button>
      {:else}
        <button type="button" class="ghost" disabled={!!busy} onclick={() => (confirmStop = true)}>Stop automatic backups</button>
      {/if}
    </div>
    {#if confirmStop}<p class="muted small">cha7 forgets the folder and the backup key. The files already in the folder stay; delete them yourself if you want.</p>{/if}
    {#if said}<p class="small" role="status">{said}</p>{/if}
    {#if error}<p class="error small" role="alert">{error}</p>{/if}
    <p class="muted small">
      The files open in Restore with the passphrase you set here. cha7 keeps a key made from it on this device{lockOn ? ', sealed by the app lock' : ''}, not the
      passphrase: whoever can open cha7 here can write backups, and whoever has this device's data and the folder can read them{lockOn ? ' once the app is unlocked' : ''}.
      The folder's cloud service only ever sees encrypted files. Photos and files of chats are not in a backup.
    </p>
  {:else if setup}
    <form onsubmit={turnOn}>
      <p class="small">
        Pick a folder once (one that Dropbox, OneDrive or another service syncs is a good choice) and a passphrase. cha7 then writes an encrypted backup there by
        itself, whenever it is open and one is due.
      </p>
      <label for="ab1">Passphrase for automatic backups (12+ characters)</label>
      <input id="ab1" type="password" bind:value={p1} autocomplete="new-password" required />
      {#if problem}<p class="error small">{problem}</p>{/if}
      <label for="ab2">Repeat passphrase</label>
      <input id="ab2" type="password" bind:value={p2} autocomplete="new-password" required />
      {#if mismatch}<p class="error small">Passphrases don't match.</p>{/if}
      <span class="label">How often</span>
      <div class="seg">
        <button type="button" aria-pressed={every === 'week'} onclick={() => (every = 'week')}>Weekly</button>
        <button type="button" aria-pressed={every === 'day'} onclick={() => (every = 'day')}>Daily</button>
      </div>
      <label class="check">
        <input type="checkbox" bind:checked={withHistory} />
        Include chat history (bigger files)
      </label>
      <p class="muted small">
        Keep the passphrase in a password manager: it is needed to restore, and cha7 doesn't store it. It can be the same as for backups you save by hand.
      </p>
      <div class="btns">
        <button type="submit" class="ghost" disabled={!!busy || !!problem || !p1 || p1 !== p2}>
          {busy === 'key' ? 'Making the key… (a few seconds)' : busy === 'run' ? 'Writing the first backup…' : 'Choose folder and turn on'}
        </button>
        <button type="button" class="ghost" disabled={!!busy} onclick={() => ((setup = false), (p1 = p2 = ''), (error = ''))}>Cancel</button>
      </div>
      {#if error}<p class="error" role="alert">{error}</p>{/if}
    </form>
  {:else}
    <p class="small">cha7 can write an encrypted backup into a folder of yours by itself, weekly or daily, for example a folder that a cloud service syncs.</p>
    <div class="btns">
      <button type="button" class="ghost" onclick={() => (setup = true)}>Set up</button>
    </div>
  {/if}
</section>

<style>
  .auto,
  form {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .auto p {
    margin: 0;
  }
  .label {
    font-size: 0.85rem;
    color: var(--muted);
  }
  .btns {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
  }
  .ok {
    color: var(--ok);
  }
  .danger {
    color: var(--danger);
  }
  .seg {
    align-self: flex-start;
  }
</style>
