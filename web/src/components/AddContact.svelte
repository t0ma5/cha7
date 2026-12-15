<script lang="ts">
  import { cleanName, parseContactLink } from '@cha7/shared';
  import type { Chats } from '../lib/chats.svelte.ts';

  let {
    chats,
    initial = null,
    onAdded,
    onCancel,
  }: {
    chats: Chats;
    /** A contact link that opened the app. `h`: the server it names, if any. */
    initial?: { pub: string; name: string; h?: string } | null;
    onAdded: (pub: string) => void;
    onCancel: () => void;
  } = $props();

  // svelte-ignore state_referenced_locally
  let input = $state(initial ? initial.pub : '');
  // svelte-ignore state_referenced_locally
  let name = $state(initial?.name ?? '');
  let error = $state('');
  let busy = $state(false);

  /**
   * Accepts a full contact link, just the fragment, or a bare key. `home`:
   * the server the person lives on, when it is another one than this
   * (shared/src/fed.ts): from the link's `&h=`, else from the link's address.
   */
  const parsed = $derived.by(() => {
    const p = parseContactLink(input, location.host);
    // The link that opened the app is shown as a bare key: its server comes from the link.
    if (p && initial && p.pub === initial.pub && !p.home && initial.h && initial.h !== location.host) return { ...p, home: initial.h };
    return p;
  });

  $effect(() => {
    if (parsed?.name && !name) name = parsed.name;
  });

  async function add(e: SubmitEvent) {
    e.preventDefault();
    if (!parsed) return;
    busy = true;
    error = '';
    try {
      onAdded(await chats.add(parsed.pub, cleanName(name), parsed.home));
    } catch (err) {
      error = err instanceof Error ? err.message : 'Could not add contact.';
    } finally {
      busy = false;
    }
  }
</script>

<form class="panel" onsubmit={add}>
  <label for="link">Their contact link</label>
  <input
    id="link"
    bind:value={input}
    placeholder="https://…/#c=…"
    autocomplete="off"
    spellcheck="false"
    class:invalid={input.length > 0 && !parsed}
  />
  {#if input.length > 0 && !parsed}<p class="error small">That doesn't look like a cha7 contact link.</p>{/if}
  {#if parsed?.home}
    <p class="muted small">
      On another server: <strong>{parsed.home}</strong>. Your admin must have that server on the trusted list. Only text
      goes there for now: no photos, files, calls or groups.
    </p>
  {/if}
  <label for="cname">Name</label>
  <input id="cname" bind:value={name} maxlength="64" placeholder="How you'll see them" />
  <div class="actions">
    <button type="submit" disabled={!parsed || busy}>{busy && parsed?.home ? 'Asking that server…' : 'Add and open chat'}</button>
    <button type="button" class="ghost" onclick={onCancel}>Cancel</button>
  </div>
  {#if error}<p class="error">{error}</p>{/if}
</form>

<style>
  .actions {
    display: flex;
    gap: 8px;
  }
</style>
