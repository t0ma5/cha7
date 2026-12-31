<script lang="ts">
  // Settings › Backup: "Passkey backup" (lib/passkey.ts). Off: what it is and
  // one button. On: the saved passkeys (where from, which address, when),
  // "Check passkey" and "Remove" per line, "Add another passkey".
  import { onMount } from 'svelte';
  import { fromB64url } from '@cha7/shared';
  import Icon from './Icon.svelte';
  import type { Identity } from '../lib/identity.ts';
  import { holdReload } from '../lib/update.svelte.ts';
  import { agoText } from '../lib/autobackup.ts';
  import {
    WINDOWS_PICK, onWindows, passkeyProblem, pkAbandon, pkCheck, pkConfirm, pkCreate, pkLine, pkRemove, pkRows, pkSave, runPasskeyRefresh,
    type PasskeyState, type PkCreated, type PkRow,
  } from '../lib/passkey.ts';

  let {
    me,
    takeFlow,
    onState,
  }: {
    me: Identity;
    /** A passkey being made already (the reminder's "Save to passkey" was tapped): this card takes it from there, once. */
    takeFlow?: () => Promise<PkCreated> | null;
    /** The backup was turned on, changed or removed here: the page that holds the reminder hears of it. */
    onState: (s: PasskeyState | null) => void;
  } = $props();

  const host = location.hostname;
  /** Why it can't be offered ('' = it can); null until known. */
  let why = $state<string | null>(null);
  let rows = $state.raw<PkRow[] | null>(null);
  let listError = $state('');
  let st = $state.raw<PasskeyState | null>(null);
  /** What is going on: making the passkey, saving, checking or removing one line, refreshing. */
  let busy = $state('');
  /** A new passkey that still has to be asked once (a second tap). */
  let pending = $state.raw<PkCreated | null>(null);
  let error = $state('');
  let said = $state('');
  /** What "Check passkey" found, per line. */
  let checked = $state<Record<string, { ok: boolean; line: string }>>({});
  let confirmRemove = $state<string | null>(null);

  // A passkey being made or saved: no automatic update reload.
  $effect(() => {
    if (busy || pending) return holdReload('passkey backup');
  });

  async function load() {
    listError = '';
    try {
      const r = await pkRows(me);
      rows = r.rows;
      st = r.state;
      onState(r.state);
    } catch (e) {
      listError = pkLine(e);
      rows ??= [];
    }
  }

  onMount(() => {
    void passkeyProblem().then((p) => (why = p), () => (why = ''));
    const flow = takeFlow?.() ?? null;
    if (flow) adopt(flow);
    else void load();
  });

  /** Passkeys already saved on this address: a password manager that holds one says so instead of making a second. */
  const taken = (): Uint8Array[] =>
    (rows ?? []).flatMap((r) => {
      const id = r.meta?.host === host && r.meta.cred ? fromB64url(r.meta.cred) : null;
      return id && id.length ? [id] : [];
    });

  async function finish(c: PkCreated, prf: Uint8Array) {
    busy = 'save';
    const s = await pkSave(me, c, prf);
    st = s;
    onState(s);
    said = 'Saved. On a new device, tap “Restore with passkey”.';
    await load();
  }

  /** Follows a passkey that is being made: saves it, or asks for the second tap. */
  function adopt(p: Promise<PkCreated>) {
    error = said = '';
    busy = 'make';
    p.then((c) => {
      if (c.prf) return finish(c, c.prf);
      pending = c;
    })
      .catch((e) => (error = pkLine(e)))
      .finally(() => {
        busy = '';
        if (rows === null) void load();
      });
  }

  // Both passkey steps start in the tap itself, with nothing awaited before
  // the browser's call (Safari refuses a passkey prompt that isn't a tap's doing).
  function save() {
    if (busy) return;
    adopt(pkCreate(me.name, taken()));
  }
  function second() {
    const c = pending;
    if (busy || !c) return;
    error = said = '';
    busy = 'make';
    pkConfirm(c)
      .then((prf) => {
        pending = null;
        return finish(c, prf);
      })
      .catch((e) => (error = pkLine(e)))
      .finally(() => (busy = ''));
  }
  function dropPending() {
    if (pending) pkAbandon(pending);
    pending = null;
    error = '';
    said = 'Nothing was saved. Delete “cha7 backup” in your password manager.';
  }

  function check(row: PkRow) {
    if (busy) return;
    error = said = '';
    busy = `check:${row.id}`;
    pkCheck(me, row)
      .then(() => {
        checked[row.id] = { ok: true, line: 'Works' };
        // (A label that just got its keys reads differently now.)
        if (!row.meta?.box) void load();
      })
      .catch((e) => (checked[row.id] = { ok: false, line: pkLine(e) }))
      .finally(() => (busy = ''));
  }

  async function remove(row: PkRow) {
    if (busy) return;
    error = said = '';
    busy = `remove:${row.id}`;
    try {
      await pkRemove(me, row);
      confirmRemove = null;
      delete checked[row.id];
      said = 'Removed here. Delete “cha7 backup” in your password manager too.';
      await load();
    } catch (e) {
      error = pkLine(e);
    } finally {
      busy = '';
    }
  }

  async function refresh() {
    if (busy) return;
    error = said = '';
    busy = 'fresh';
    try {
      st = await runPasskeyRefresh(me, { force: true });
      onState(st);
      if (!st) await load();
    } finally {
      busy = '';
    }
  }

  const day = (at: number) => (at > 0 ? new Date(at).toLocaleDateString() : '');
</script>

<section class="panel pk" aria-labelledby="pk-h">
  <h2 id="pk-h"><Icon name="key" /> Passkey backup</h2>
  {#if why}
    <p class="muted small">{why}</p>
  {:else}
    {#if rows?.length}
      <p class="small">
        On. On a new device, tap <strong>Restore with passkey</strong>: your account, contacts and groups come back. No passphrase, no file.
      </p>
      <ul class="keys">
        {#each rows as r (r.id)}
          {@const here = !r.meta || r.meta.host === host}
          <li>
            <Icon name="key" />
            <span class="kname">
              {r.meta?.label || 'Passkey'}
              <span class="muted small">· {r.meta?.host || 'unknown address'} · {day(r.meta?.created || r.at)}</span>
              {#if r.meta && !r.meta.box && !checked[r.id]?.ok}
                <span class="small res" role="note">Tap “Check passkey” once: it finishes an update that seals your keys to this passkey.</span>
              {/if}
              {#if checked[r.id]}
                <span class="small res" class:ok={checked[r.id].ok} class:bad={!checked[r.id].ok} role="status">
                  {#if checked[r.id].ok}<Icon name="check" />{/if}
                  {checked[r.id].line}
                </span>
              {/if}
            </span>
            <span class="acts">
              {#if confirmRemove === r.id}
                <button type="button" class="ghost danger" disabled={!!busy} onclick={() => remove(r)}>Yes, remove</button>
                <button type="button" class="ghost" onclick={() => (confirmRemove = null)}>Keep</button>
              {:else}
                <button type="button" class="ghost" disabled={!!busy || !here} title={here ? '' : `Open cha7 on ${r.meta?.host} to check this one`} onclick={() => check(r)}>
                  {busy === `check:${r.id}` ? 'Checking…' : 'Check passkey'}
                </button>
                <button type="button" class="ghost" disabled={!!busy} onclick={() => (confirmRemove = r.id)}>Remove</button>
              {/if}
            </span>
          </li>
        {/each}
      </ul>
      {#if confirmRemove}
        <p class="muted small">This passkey can then no longer restore your account. Delete “cha7 backup” in your password manager too.</p>
      {/if}
      {#if st?.error}
        <div class="note warn">
          <span>Contacts and groups are not being saved: {st.error}</span>
          <button type="button" disabled={!!busy} onclick={refresh}>{busy === 'fresh' ? 'Trying…' : 'Try again'}</button>
        </div>
      {:else if st && st.at > 0}
        <p class="small status" aria-live="polite">
          <span class="ok"><Icon name="check" /></span> Contacts and groups last saved: {agoText(st.at, Date.now())}
        </p>
      {/if}
    {:else if rows}
      <p class="small">
        <strong>iCloud Keychain</strong>, <strong>Google Password Manager</strong> or <strong>1Password</strong>. No passphrase, no file.
      </p>
    {:else if !listError}
      <p class="muted small">…</p>
    {/if}
    {#if listError}<p class="error small" role="alert">{listError} <button type="button" class="link" onclick={load}>Try again</button></p>{/if}

    {#if pending}
      <div class="note warn">
        <span>One more tap: the new passkey has to be used once.</span>
        <button type="button" disabled={!!busy} onclick={second}>{busy ? 'Waiting…' : 'Confirm with passkey'}</button>
        <button type="button" class="x" aria-label="Cancel" title="Cancel" disabled={!!busy} onclick={dropPending}><Icon name="close" /></button>
      </div>
    {:else if rows}
      {#if onWindows()}
        <div class="note warn"><span><strong>On Windows:</strong> Windows Hello (PIN, face, fingerprint) is not accepted, its passkey stays on this PC. When Windows asks, {WINDOWS_PICK}.</span></div>
      {/if}
      <div class="btns">
        <button type="button" class={rows.length ? 'ghost' : ''} disabled={!!busy || !!listError} onclick={save}>
          {busy === 'make' ? 'Waiting for the passkey…' : busy === 'save' ? 'Saving…' : rows.length ? 'Add another passkey' : 'Save to passkey'}
        </button>
      </div>
    {:else if busy}
      <p class="small" role="status">{busy === 'save' ? 'Saving…' : 'Waiting for the passkey…'}</p>
    {/if}
    {#if said}<p class="small" role="status">{said}</p>{/if}
    {#if error}<p class="error small" role="alert">{error}</p>{/if}
    <p class="muted small">
      Not included in the backup: messages, photos and files. Works on <strong>{location.origin}/</strong> only: a passkey belongs to the address it was saved on.
    </p>
  {/if}
</section>

<style>
  .pk {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .pk p {
    margin: 0;
  }
  /* Error lines start at the left like the rest of the card (panels center them elsewhere). */
  .pk p.error {
    text-align: left;
  }
  .keys {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .keys li {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
  /* Where the text would get less than this (a phone), the buttons go on a line of their own, together. */
  .kname {
    flex: 1 1 14rem;
    min-width: 0;
    font-weight: 600;
    overflow-wrap: anywhere;
  }
  .acts {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  .res {
    display: block;
    font-weight: 400;
  }
  .btns {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
  }
  .ok {
    color: var(--ok);
  }
  .bad {
    color: var(--danger);
  }
  .danger {
    color: var(--danger) !important;
  }
</style>
