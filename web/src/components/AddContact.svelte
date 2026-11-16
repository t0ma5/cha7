<script lang="ts">
  import { PUBKEY_RE, cleanName, parseFragment } from '@cha7/shared';
  import type { Chats } from '../lib/chats.svelte.ts';

  let {
    chats,
    initial = null,
    onAdded,
    onCancel,
  }: {
    chats: Chats;
    initial?: { pub: string; name: string } | null;
    onAdded: (pub: string) => void;
    onCancel: () => void;
  } = $props();

  // svelte-ignore state_referenced_locally
  let input = $state(initial ? initial.pub : '');
  // svelte-ignore state_referenced_locally
  let name = $state(initial?.name ?? '');
  let error = $state('');
  let busy = $state(false);

  /** Accepts a full contact link, just the fragment, or a bare key. */
  const parsed = $derived.by(() => {
    const s = input.trim();
    if (PUBKEY_RE.test(s)) return { pub: s, name: '' };
    const hash = s.includes('#') ? s.slice(s.indexOf('#')) : s;
    const a = parseFragment(hash);
    return a?.kind === 'contact' ? { pub: a.pub, name: a.name } : null;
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
      onAdded(await chats.add(parsed.pub, cleanName(name)));
    } catch (err) {
      error = err instanceof Error ? err.message : 'Could not add contact.';
    } finally {
      busy = false;
    }
  }
</script>

<form class="panel" onsubmit={add}>
  <h2>Add contact</h2>
  <label for="link">Their contact link</label>
  <input
    id="link"
    bind:value={input}
    placeholder="https://cha7.pages.dev/#c=…"
    autocomplete="off"
    spellcheck="false"
    class:invalid={input.length > 0 && !parsed}
  />
  {#if input.length > 0 && !parsed}<p class="error small">That doesn't look like a cha7 contact link.</p>{/if}
  <label for="cname">Name</label>
  <input id="cname" bind:value={name} maxlength="64" placeholder="How you'll see them" />
  <p class="muted small">
    Only add links you got from the person directly. To be sure nobody swapped the link, compare the safety
    number in the chat's info with theirs.
  </p>
  <div class="actions">
    <button type="submit" disabled={!parsed || busy}>Add and open chat</button>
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
