<script lang="ts">
  // Create a group chat: a name and at least two contacts (a group needs 3
  // people), at most the admin's "Max group size". Only accepted contacts can
  // be picked. See lib/groups.ts and DOCS.md "Group chats".
  import { MIN_GROUP_CREATE, cleanName } from '@cha7/shared';
  import { displayName, type Chats } from '../lib/chats.svelte.ts';

  let {
    chats,
    onCreated,
    onCancel,
  }: {
    chats: Chats;
    onCreated: (gid: string) => void;
    onCancel: () => void;
  } = $props();

  let name = $state('');
  let picked = $state<string[]>([]);
  let error = $state('');
  let busy = $state(false);

  const people = $derived(chats.people);
  /** Me and the picked contacts. */
  const size = $derived(picked.length + 1);
  /** Why the group can't be created yet ('' = it can). */
  const reason = $derived.by(() => {
    if (people.length < MIN_GROUP_CREATE - 1) return 'A group needs at least 3 people: add two contacts first.';
    if (size < MIN_GROUP_CREATE) return `Pick at least ${MIN_GROUP_CREATE - 1} contacts: a group needs 3 people.`;
    if (size > chats.maxGroup) return `At most ${chats.maxGroup} people in a group here (you and ${chats.maxGroup - 1} contacts).`;
    if (!cleanName(name)) return 'Give the group a name.';
    return '';
  });

  function toggle(pub: string) {
    picked = picked.includes(pub) ? picked.filter((p) => p !== pub) : [...picked, pub];
  }

  async function create(e: SubmitEvent) {
    e.preventDefault();
    if (reason || busy) return;
    busy = true;
    error = '';
    try {
      onCreated(await chats.createGroup(name, picked));
    } catch (err) {
      error = err instanceof Error ? err.message : 'Could not create the group.';
    } finally {
      busy = false;
    }
  }
</script>

<form class="panel" onsubmit={create}>
  <h2>New group</h2>
  <label for="gname">Group name</label>
  <input id="gname" bind:value={name} maxlength="32" placeholder="Name" autocomplete="off" />
  <span class="label">Members · {size} of {chats.maxGroup}</span>
  {#if people.length}
    <ul class="picklist">
      {#each people as p (p.pub)}
        <li>
          <label class="pick">
            <input type="checkbox" checked={picked.includes(p.pub)} onchange={() => toggle(p.pub)} />
            <span>{displayName(p)}</span>
          </label>
        </li>
      {/each}
    </ul>
  {/if}
  <p class="muted small">
    Only your contacts can be picked. Every message goes to each member separately, end-to-end encrypted; you
    are the owner and can rename the group, add and remove members.
  </p>
  {#if reason}<p class="muted small" role="status">{reason}</p>{/if}
  <div class="actions">
    <button type="submit" disabled={!!reason || busy}>Create group</button>
    <button type="button" class="ghost" onclick={onCancel}>Cancel</button>
  </div>
  {#if error}<p class="error">{error}</p>{/if}
</form>

<style>
  .actions {
    display: flex;
    gap: 8px;
  }
  .label {
    font-weight: 600;
  }
  .picklist {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    max-height: 45vh;
    overflow-y: auto;
  }
  .pick {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 8px 2px;
    cursor: pointer;
    font-weight: 500;
    font-size: 0.95rem;
    color: var(--text);
  }
  .pick input {
    width: auto;
    flex: none;
  }
  .pick span {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
</style>
