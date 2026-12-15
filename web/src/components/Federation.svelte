<script lang="ts">
  // Settings › Admin › Federation: the servers this admin trusts
  // (shared/src/fed.ts). A member here can write text to a member there, and
  // back, once both admins have added each other's server. Opening the card
  // reads each server's static /version.json (free for them); nothing runs on
  // a timer.
  import { MAX_FED_PEERS, fedStateText, serverFingerprint, versionGap, type FedResponse, type FedRow } from '@cha7/shared';
  import { fedAdmin } from '../lib/api.ts';
  import type { Identity } from '../lib/identity.ts';

  let { me }: { me: Identity } = $props();

  let fed = $state<FedResponse | null>(null);
  let busy = $state(false);
  let error = $state('');
  /** This server's fingerprint, and each listed server's (by key). */
  let prints = $state<Record<string, string>>({});
  let address = $state('');
  /** A server that answered, waiting for "its fingerprint is the same as the one its admin read to me". */
  let probe = $state<{ host: string; key: string; v: number } | null>(null);
  /** When the list was last read: the Refresh button waits a minute. */
  let readAt = $state(0);
  let now = $state(Date.now());

  async function prints_for(r: FedResponse) {
    const keys = [r.key, ...r.peers.map((p) => p.key), ...(r.probe ? [r.probe.key] : [])];
    for (const k of keys) if (!prints[k]) prints[k] = await serverFingerprint(k);
  }

  async function run(op: Parameters<typeof fedAdmin>[1], host = '', key = ''): Promise<FedResponse | null> {
    busy = true;
    error = '';
    try {
      const r = await fedAdmin(me, op, host, key);
      await prints_for(r);
      if (r.error) error = r.error;
      return r;
    } catch (err) {
      error = err instanceof Error ? err.message : 'Could not reach the server.';
      return null;
    } finally {
      busy = false;
    }
  }

  async function load() {
    const r = await run('list');
    if (r) {
      fed = r;
      readAt = Date.now();
      now = readAt;
    }
  }
  void load();

  /** Changes the list, then reads it again (with who is online). */
  async function change(op: 'pause' | 'resume' | 'remove' | 'check', host: string) {
    const r = await run(op, host);
    if (r && !r.error) await load();
  }

  async function ask(e: SubmitEvent) {
    e.preventDefault();
    probe = null;
    const r = await run('probe', address);
    if (r?.probe) probe = r.probe;
  }

  async function add() {
    if (!probe) return;
    const r = await run('add', probe.host, probe.key);
    if (r && !r.error) {
      probe = null;
      address = '';
      await load();
    }
  }

  const canRefresh = $derived(now - readAt >= 60_000);
  const full = $derived(!!fed && fed.peers.length >= MAX_FED_PEERS);

  function versionLine(p: FedRow, mine: number): string {
    if (!p.online) return 'no answer';
    const v = p.fileV ?? p.v;
    return `online · ${versionGap(mine, v)}${p.built ? ` · built ${p.built}` : ''}`;
  }
</script>

<section class="panel">
  <h2>Federation</h2>
  <p class="muted small">
    Servers you trust. A member here and a member there can chat (messages, files, calls) once <strong>both</strong>
    admins have added the other server and compared fingerprints. No groups between servers yet.
  </p>
  {#if fed}
    <div class="box">
      <p class="small"><strong>This server:</strong> {location.host}</p>
      <p class="small">Fingerprint: <code>{prints[fed.key] ?? '…'}</code> · protocol {fed.v}</p>
      <p class="muted small">Give the other admin this address and read them the fingerprint (not by cha7).</p>
    </div>
    {#if fed.peers.length}
      <ul class="peers">
        {#each fed.peers as p (p.host)}
          <li>
            <div class="row">
              <strong>{p.host}</strong>
              <span class="state" class:bad={p.state === 'key' || p.state === 'version' || p.state === 'refused'} class:off={p.paused}>{fedStateText(p, fed.v)}</span>
            </div>
            <p class="muted small"><code>{prints[p.key] ?? '…'}</code></p>
            <p class="muted small">{versionLine(p, fed.v)}</p>
            <div class="actions">
              <button type="button" class="ghost" disabled={busy} onclick={() => change('check', p.host)}>Check now</button>
              <button type="button" class="ghost" disabled={busy} onclick={() => change(p.paused ? 'resume' : 'pause', p.host)}>{p.paused ? 'Resume' : 'Pause'}</button>
              <button type="button" class="ghost danger" disabled={busy} onclick={() => change('remove', p.host)}>Remove</button>
            </div>
          </li>
        {/each}
      </ul>
    {:else}
      <p class="small">No servers yet.</p>
    {/if}
    {#if !full}
      <form onsubmit={ask}>
        <label for="fedhost">Add a server</label>
        <input id="fedhost" bind:value={address} placeholder="chat.example.org" autocomplete="off" spellcheck="false" autocapitalize="off" />
        <button type="submit" disabled={busy || !address.trim()}>{busy && !probe ? 'Asking…' : 'Ask that server'}</button>
      </form>
    {:else}
      <p class="muted small">The list is full ({MAX_FED_PEERS} servers).</p>
    {/if}
    {#if probe}
      <div class="box" role="group" aria-label="Compare the fingerprint">
        <p class="small"><strong>{probe.host}</strong> answered. Its fingerprint:</p>
        <p><code class="big">{prints[probe.key] ?? '…'}</code></p>
        <p class="muted small">
          Ask its admin to read you the fingerprint from their Federation card. Add the server only if it is the same.
          {versionGap(fed.v, probe.v) === 'same as yours' ? '' : `Its version: ${versionGap(fed.v, probe.v)}.`}
        </p>
        <div class="actions">
          <button type="button" disabled={busy} onclick={add}>It is the same: add</button>
          <button type="button" class="ghost" disabled={busy} onclick={() => (probe = null)}>Cancel</button>
        </div>
      </div>
    {/if}
    <p class="muted small">
      A trusted server can send your members messages and files and use your server's daily requests and storage until
      you pause or remove it. Your server learns which people on other servers your members write to, never what.
    </p>
    <button type="button" class="ghost" disabled={busy || !canRefresh} onclick={load}>{canRefresh ? 'Refresh' : 'Refreshed'}</button>
  {:else if !error}
    <p class="muted small">Loading…</p>
  {/if}
  {#if error}<p class="error small" role="alert">{error}</p>{/if}
</section>

<svelte:window onfocus={() => (now = Date.now())} />

<style>
  .box {
    margin: 0.5rem 0;
    padding: 0.5rem 0.75rem;
    border: 1px solid var(--border);
    border-radius: 10px;
  }
  .box p {
    margin: 0.2rem 0;
  }
  .peers {
    list-style: none;
    margin: 0.5rem 0;
    padding: 0;
    display: grid;
    gap: 0.75rem;
  }
  .peers li {
    padding: 0.5rem 0.75rem;
    border: 1px solid var(--border);
    border-radius: 10px;
  }
  .peers p {
    margin: 0.15rem 0;
  }
  .row {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    gap: 0.1rem 0.75rem;
  }
  .state {
    color: var(--muted);
    font-size: 0.9rem;
  }
  .state.bad {
    color: var(--danger);
  }
  .state.off {
    color: var(--attn);
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    margin-top: 0.4rem;
  }
  code {
    overflow-wrap: anywhere;
  }
  .big {
    font-size: 1.05rem;
  }
  form {
    display: grid;
    gap: 0.4rem;
    margin: 0.75rem 0;
  }
</style>
