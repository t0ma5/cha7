<script lang="ts">
  // My devices: list, link a new one by QR, forget an old one.
  import { onDestroy } from 'svelte';
  import { MAX_DEVICE_NAME_CHARS } from '@cha7/shared';
  import type { Chats } from '../lib/chats.svelte.ts';
  import type { Identity } from '../lib/identity.ts';
  import { listAllMessages, listContacts } from '../lib/db.ts';
  import { heldForBackup } from '../lib/heldstore.ts';
  import { createLink, formatCode } from '../lib/link.ts';
  import { loadChain } from '../lib/keys.ts';
  import LinkCard from './LinkCard.svelte';
  import { diagClear, diagLines } from '../lib/diag.ts';
  import Icon from './Icon.svelte';
  import { holdReload } from '../lib/update.svelte.ts';

  let { chats, me }: { chats: Chats; me: Identity } = $props();

  let link = $state<{ link: string; code: string; exp: number; left: number } | null>(null);
  let busy = $state(false);
  // A link for a new device is on screen, or being made: no automatic update reload.
  $effect(() => {
    if (busy || link) return holdReload('device link');
  });
  let error = $state('');
  let left = $state(0);
  let confirmForget = $state<string | null>(null);
  let timer: ReturnType<typeof setInterval> | null = null;

  // ---------- A device's name: tap it to change it (like a contact's name on this device) ----------
  let renaming = $state<string | null>(null);
  let renameText = $state('');
  function startRename(id: string) {
    renaming = id;
    // The name I typed, if any; the device's own name is the placeholder.
    renameText = chats.deviceNames[id]?.name ?? '';
    confirmForget = null;
  }
  async function saveName(e: SubmitEvent, id: string) {
    e.preventDefault();
    renaming = null;
    await chats.renameDevice(id, renameText).catch(() => {});
  }
  /** What the field shows while empty: the name the device gave itself (what an empty name falls back to). */
  const ownNameOf = (id: string) => chats.deviceNames[id]?.auto || `Device ${id.slice(0, 4)}`;

  // ---------- Connection log (see lib/diag.ts) ----------
  let logOpen = $state(false);
  let logText = $state('');
  let logCopied = $state(false);
  function showLog() {
    logText = diagLines().join('\n');
    logOpen = true;
    logCopied = false;
  }
  async function copyLog() {
    try {
      await navigator.clipboard.writeText(diagLines().join('\n'));
      logCopied = true;
    } catch {
      logCopied = false;
    }
  }

  const fmt = (ts: number) => new Date(ts).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' });

  async function makeLink() {
    busy = true;
    error = '';
    try {
      const chain = await loadChain();
      if (!chain) throw new Error('This device has no keys yet. Open cha7 on your other device once, then try again.');
      link = await createLink(me, chain, await listContacts(), await listAllMessages(), $state.snapshot(chats.deviceNames), await heldForBackup());
      tickDown();
      if (timer) clearInterval(timer);
      timer = setInterval(tickDown, 1000);
    } catch (err) {
      error = err instanceof Error ? err.message : 'Could not create the link.';
    } finally {
      busy = false;
    }
  }

  function tickDown() {
    if (!link) return;
    left = Math.max(0, Math.round((link.exp - Date.now()) / 1000));
    if (left === 0) {
      link = null;
      if (timer) clearInterval(timer);
    }
  }

  onDestroy(() => timer && clearInterval(timer));
</script>

<section class="panel">
  <h2><Icon name="device" /> Devices</h2>
  <ul class="devs">
    {#each chats.devices as d (d.id)}
      <li>
        <Icon name="device" />
        <span class="dname">
          {#if renaming === d.id}
            <form class="rename" onsubmit={(e) => saveName(e, d.id)}>
              <!-- svelte-ignore a11y_autofocus -->
              <input
                bind:value={renameText}
                maxlength={MAX_DEVICE_NAME_CHARS}
                placeholder={ownNameOf(d.id)}
                aria-label="Name for this device"
                autofocus
                onkeydown={(e) => e.key === 'Escape' && (renaming = null)}
              />
              <button type="submit" class="ghost">Save</button>
              <button type="button" class="ghost" onclick={() => (renaming = null)}>Cancel</button>
            </form>
          {:else}
            <button type="button" class="nbtn" title="Rename this device" onclick={() => startRename(d.id)}>
              <span>{d.id === chats.deviceId ? `This device · ${chats.deviceName(d.id)}` : chats.deviceName(d.id)}</span>
              <Icon name="edit" />
            </button>
          {/if}
          <span class="muted small">added {fmt(d.added)} · seen {fmt(d.seen)}{d.push ? ' · push on' : ''}</span>
        </span>
        {#if d.id !== chats.deviceId && renaming !== d.id}
          {#if confirmForget === d.id}
            <span class="small ask">Forget {chats.deviceName(d.id)}?</span>
            <button type="button" class="ghost danger" onclick={() => (chats.unlinkDevice(d.id), (confirmForget = null))}>Forget</button>
            <button type="button" class="ghost" onclick={() => (confirmForget = null)}>Keep</button>
          {:else}
            <button type="button" class="ghost" onclick={() => (confirmForget = d.id)}>Forget</button>
          {/if}
        {/if}
      </li>
    {:else}
      <li class="muted small">Connecting…</li>
    {/each}
  </ul>
  <p class="muted small">
    Tap a device's name to change it. Names are kept on your devices only, encrypted on the way between them: the
    server never sees one.
    “Forget” removes that device: the next time it opens cha7, everything on it is wiped and it can't
    connect again. Only cha7 itself obeys that: every device holds the account key, so if a device is stolen,
    make a new account.
  </p>
</section>

<section class="panel">
  <h2><Icon name="qr" /> Link a new device</h2>
  {#if link}
    <LinkCard link={link.link} label="Device link" />
    <p class="muted small">The link works for one download. If you copy it, paste it right away: the app clears the clipboard after pasting.</p>
    {#if link.left}
      <p class="note">
        <span><Icon name="warn" /> Your history is too big for one link: the newest messages go along,
        {link.left.toLocaleString()} older ones stay on this device only. A backup carries all of them.</span>
      </p>
    {/if}
    <p class="small">Then type this code on the new device:</p>
    <p class="code" aria-label="Link code">{formatCode(link.code)}</p>
    <p class="note warn">
      <span><Icon name="warn" /> Never send the
      code together with the link. Expires in {Math.floor(left / 60)}:{String(left % 60).padStart(2, '0')}.</span>
    </p>
    <button type="button" class="ghost" onclick={() => (link = null)}>Hide</button>
  {:else}
    <p class="small">
      Open the link (or scan the QR) on the new device. It gets your account, contacts and chat text. Photos and
      audio stay here: on the new device, tap “Get it from my other devices” on one to fetch it.
    </p>
    <button type="button" class="ghost" onclick={makeLink} disabled={busy}>
      <Icon name="qr" /> {busy ? 'Encrypting…' : 'Show link and QR'}
    </button>
  {/if}
  {#if error}<p class="error small">{error}</p>{/if}
</section>

<section class="panel">
  <h2>Connection log</h2>
  <p class="muted small">
    When messages arrive late, this shows why: when cha7 opened, connected, lost the connection, retried, and how
    long receiving took. Only times and events, no messages, names or keys; kept on this device. Send it to whoever
    helps you (Copy).
  </p>
  {#if logOpen}
    <pre class="log">{logText || 'Nothing logged yet.'}</pre>
    <div class="row">
      <button type="button" class="ghost" onclick={copyLog}>{logCopied ? 'Copied' : 'Copy'}</button>
      <button type="button" class="ghost" onclick={showLog}>Refresh</button>
      <button type="button" class="ghost" onclick={() => (diagClear(), showLog())}>Clear</button>
      <button type="button" class="ghost" onclick={() => (logOpen = false)}>Hide</button>
    </div>
  {:else}
    <button type="button" class="ghost" onclick={showLog}>Show log</button>
  {/if}
</section>

<style>
  .log {
    margin: 0;
    max-height: 320px;
    overflow: auto;
    padding: 8px 10px;
    border-radius: var(--radius-ctl);
    background: var(--panel-2);
    font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
    font-size: 0.7rem;
    line-height: 1.45;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .row {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  .devs {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .devs li {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
  .dname {
    flex: 1;
    min-width: 0;
    font-weight: 600;
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 2px;
  }
  .dname .muted {
    font-weight: 400;
  }
  /* The name is the rename button: plain text with a small pencil. */
  .nbtn {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    max-width: 100%;
    padding: 2px 0;
    background: none;
    color: inherit;
    font: inherit;
    font-weight: 600;
    text-align: left;
  }
  .nbtn span {
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .nbtn :global(svg) {
    flex: none;
    width: 1em;
    height: 1em;
    opacity: 0.55;
  }
  .rename {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    width: 100%;
  }
  .rename input {
    flex: 1;
    min-width: 8em;
  }
  .ask {
    flex-basis: 100%;
  }
  .danger {
    color: var(--danger) !important;
  }
  .code {
    margin: 0;
    font-family: ui-monospace, Consolas, monospace;
    font-size: 1.8rem;
    font-weight: 700;
    letter-spacing: 0.15em;
    text-align: center;
    color: var(--accent-text);
    user-select: all;
  }
</style>
