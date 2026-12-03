<script lang="ts">
  // "Send to…": files or text another app shared into cha7 (lib/sharein.ts)
  // wait here for a chat to be picked. Picking one opens that chat with the
  // files in the usual preview, or the text in the message box: nothing is
  // sent before Send is tapped there.
  import { displayName, type Chats } from '../lib/chats.svelte.ts';
  import type { SharedIn } from '../lib/sharein.ts';
  import { trapFocus } from '../lib/focus.ts';
  import Avatar from './Avatar.svelte';
  import Icon from './Icon.svelte';

  let {
    chats,
    shared,
    onPick,
    onCancel,
  }: {
    chats: Chats;
    shared: SharedIn;
    onPick: (pub: string) => void;
    onCancel: () => void;
  } = $props();

  /** Chats something can be sent to (contacts, Saved Messages, groups I am in), as the chat list orders them. */
  const targets = $derived(
    chats.contacts
      .filter((x) => x.status === 'accepted' && !x.group?.out)
      .sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || b.lastTs - a.lastTs),
  );
  let filter = $state('');
  const q = $derived(filter.trim().toLowerCase());
  const shown = $derived(q ? targets.filter((t) => displayName(t).toLowerCase().includes(q)) : targets);

  /** What is being shared, in a line: "3 files", a file's name, or the start of the text. */
  const what = $derived.by(() => {
    const n = shared.files.length;
    if (n > 1) return `${n} files`;
    if (n === 1) return shared.files[0].name || '1 file';
    const line = shared.text.replace(/\s+/g, ' ').trim();
    return line.length > 80 ? `${line.slice(0, 80)}…` : line;
  });

  function onKey(e: KeyboardEvent) {
    // Keys stay here (the app behind has shortcuts of its own).
    e.stopPropagation();
    if (e.key === 'Escape') {
      e.preventDefault();
      onCancel();
    }
  }
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<div class="ov" role="dialog" aria-modal="true" aria-label="Send to" tabindex="-1" use:trapFocus onkeydown={onKey}>
  <div class="panel box">
    <div class="head">
      <h2><Icon name="forward" /> Send to…</h2>
      <button type="button" class="icon-btn" aria-label="Cancel" onclick={onCancel}><Icon name="close" /></button>
    </div>
    <p class="muted small what">{what}</p>
    {#if targets.length > 8}
      <input bind:value={filter} type="search" placeholder="Search chats" aria-label="Search chats" autocomplete="off" />
    {/if}
    <ul>
      {#each shown as t (t.pub)}
        <li>
          <button type="button" class="pickrow" onclick={() => onPick(t.pub)}>
            <Avatar {chats} pub={t.pub} name={displayName(t)} size={32} icon={t.group ? 'group' : undefined} photo={!chats.isNotes(t.pub)} />
            <span class="nm">{displayName(t)}</span>
          </button>
        </li>
      {:else}
        <li class="muted small none">{targets.length ? 'No chat with that name.' : 'No chats to send to yet.'}</li>
      {/each}
    </ul>
    <p class="muted small">Nothing is sent until you tap Send in the chat.</p>
  </div>
</div>

<style>
  .ov {
    position: fixed;
    inset: 0;
    z-index: 50;
    display: grid;
    place-items: center;
    padding: max(12px, env(safe-area-inset-top)) 12px max(12px, env(safe-area-inset-bottom));
    background: rgba(0, 0, 0, 0.6);
  }
  .box {
    width: min(420px, 100%);
    max-height: min(80dvh, 560px);
  }
  .head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  h2 {
    margin: 0;
    font-size: 1rem;
    display: inline-flex;
    align-items: center;
    gap: 8px;
  }
  .what {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  input {
    font-size: 1rem;
  }
  ul {
    list-style: none;
    margin: 0;
    padding: 0;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-height: 0;
  }
  .pickrow {
    width: 100%;
    display: flex;
    align-items: center;
    gap: 10px;
    background: none;
    color: var(--text);
    font-weight: 500;
    text-align: left;
    padding: 8px;
    min-height: 48px;
  }
  .pickrow:hover {
    background: var(--panel-2);
  }
  .nm {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .none {
    padding: 10px 8px;
  }
</style>
