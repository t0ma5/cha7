<script lang="ts">
  // A message's menu, under its bubble: the six reactions in a row at the top
  // with a "plus" for any other emoji (it opens the picker, EmojiPick, in
  // place of the entries), then the entries the chat gives it (buttons with
  // role="menuitem"), two to a row, each half the width. An entry with class
  // "wide", a line and a note take the full width. Used by
  // the normal chat and the P2P chat, so both look and work the same. Opening
  // and closing it is the chat's business (see lib/msgmenu.ts).
  import type { Snippet } from 'svelte';
  import { REACTIONS, type Reaction } from '@cha7/shared';
  import { menuKeys } from '../lib/focus.ts';
  import { noteRecent } from '../lib/reactpick.ts';
  import EmojiPick from './EmojiPick.svelte';
  import Icon from './Icon.svelte';

  let {
    reactions = true,
    mine,
    onReact,
    onGrow,
    children,
  }: {
    /** Show the row of reactions. */
    reactions?: boolean;
    /** My reaction to this message now (tapping it again takes it back). */
    mine?: string;
    onReact: (e: Reaction) => void;
    /** The menu got taller (the picker opened): the chat brings all of it into view. */
    onGrow?: () => void;
    /** The entries under the reactions. */
    children: Snippet;
  } = $props();

  /** The picker is open (the entries are away meanwhile: the menu stays small). */
  let picking = $state(false);
  /**
   * The row: the six. My own reaction, when it is another emoji, stands in
   * the last place while it is there (to show it, and to take it back with a
   * tap); the row is never longer, so it fits a 320 px phone.
   */
  const row = $derived(mine && !REACTIONS.includes(mine) ? [...REACTIONS.slice(0, -1), mine] : REACTIONS);

  function togglePicker() {
    picking = !picking;
    if (picking) onGrow?.();
  }
  /** An emoji from the picker: remembered as used lately, then it is my reaction. */
  function picked(e: Reaction) {
    if (e !== mine) void noteRecent(e);
    onReact(e);
  }
</script>

<div class="menu" class:reacting={reactions} role="menu" use:menuKeys>
  {#if reactions}
    <div class="reactrow" role="group" aria-label="React">
      {#each row as e (e)}
        <button
          type="button"
          role="menuitemcheckbox"
          class="emo"
          aria-checked={mine === e}
          aria-label={mine === e ? `Remove ${e}` : `React ${e}`}
          onclick={() => onReact(e)}>{e}</button>
      {/each}
      <button type="button" role="menuitem" class="emo plus" aria-expanded={picking} aria-label="Another emoji" title="Another emoji" onclick={togglePicker}>
        <Icon name="plus" />
      </button>
    </div>
  {/if}
  {#if picking && reactions}
    <EmojiPick {mine} onPick={picked} />
  {:else}
    {@render children()}
  {/if}
</div>

<style>
  .menu {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 2px;
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 4px;
    margin-top: 2px;
    /* Only as wide as its entries need, not as wide as a long bubble; on the bubble's side. */
    width: max-content;
    max-width: 100%;
    align-self: flex-start;
  }
  :global(.out) .menu {
    align-self: flex-end;
  }
  /* The entries come from the chat (:global: they are not this component's own elements). */
  .menu :global(button) {
    display: flex;
    gap: 8px;
    align-items: center;
    background: none;
    color: var(--text);
    text-align: left;
    font-weight: 500;
    font-size: 0.9rem;
    padding: 6px 8px;
    min-width: 0;
    flex-wrap: wrap;
  }
  /* Over both columns: Delete and its questions, the line above them, the notes. */
  .menu > :global(.wide),
  .menu > :global(hr),
  .menu > :global(span) {
    grid-column: 1 / -1;
  }
  .menu :global(button:hover) {
    background: var(--panel-2);
  }
  /* A note at the end of an entry's row ("12 min" on Edit). */
  .menu :global(.left) {
    margin-left: auto;
    padding-left: 4px;
    color: var(--muted);
    font-size: 0.7rem;
    font-weight: 400;
  }
  /* The six reactions and the plus, a row at the top of the message menu. */
  .reactrow {
    grid-column: 1 / -1;
    display: flex;
    justify-content: space-between;
    gap: 2px;
    padding: 2px 2px 6px;
    margin-bottom: 2px;
    border-bottom: 1px solid var(--border);
  }
  /* Seven in the row share its width evenly, however narrow the entries under it make the menu. */
  .menu .reactrow .emo {
    flex: 1 1 0;
    min-width: 0;
    font-size: 1.25rem;
    line-height: 1;
    padding: 6px 0;
    border-radius: 999px;
    justify-content: center;
  }
  /* With the row, the menu is wide enough for it (where the chat is: a 320 px phone gives a little less). */
  .menu.reacting {
    min-width: min(100%, 17rem);
  }
  .menu .reactrow .emo[aria-checked='true'],
  .menu .reactrow .plus[aria-expanded='true'] {
    background: color-mix(in srgb, var(--green) 30%, var(--bg));
  }
  /* The plus: as big as an emoji beside it, in the quiet colour. */
  .menu .reactrow .plus {
    font-size: 1rem;
    color: var(--muted);
  }
  /* Phones and tablets: 44 px rows, an easy tap. A mouse keeps them compact. */
  @media (pointer: coarse) {
    .menu :global(button) {
      min-height: 44px;
    }
    .menu .reactrow .emo {
      min-height: 44px;
    }
  }
</style>
