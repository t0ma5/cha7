<script lang="ts">
  // A message's menu, under its bubble: the six reactions in a row at the top,
  // then the entries the chat gives it (buttons with role="menuitem"), two to
  // a row, each half the width. An entry with class "wide", a line and a note
  // take the full width. Used by
  // the normal chat and the P2P chat, so both look and work the same. Opening
  // and closing it is the chat's business (see lib/msgmenu.ts).
  import type { Snippet } from 'svelte';
  import { REACTIONS, type Reaction } from '@cha7/shared';
  import { menuKeys } from '../lib/focus.ts';

  let {
    reactions = true,
    mine,
    onReact,
    children,
  }: {
    /** Show the row of reactions. */
    reactions?: boolean;
    /** My reaction to this message now (tapping it again takes it back). */
    mine?: string;
    onReact: (e: Reaction) => void;
    /** The entries under the reactions. */
    children: Snippet;
  } = $props();
</script>

<div class="menu" role="menu" use:menuKeys>
  {#if reactions}
    <div class="reactrow" role="group" aria-label="React">
      {#each REACTIONS as e (e)}
        <button
          type="button"
          role="menuitemcheckbox"
          class="emo"
          aria-checked={mine === e}
          aria-label={mine === e ? `Remove ${e}` : `React ${e}`}
          onclick={() => onReact(e)}>{e}</button>
      {/each}
    </div>
  {/if}
  {@render children()}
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
  /* The six reactions, a row at the top of the message menu. */
  .reactrow {
    grid-column: 1 / -1;
    display: flex;
    justify-content: space-between;
    gap: 2px;
    padding: 2px 2px 6px;
    margin-bottom: 2px;
    border-bottom: 1px solid var(--border);
  }
  .menu .reactrow .emo {
    font-size: 1.25rem;
    line-height: 1;
    padding: 6px;
    border-radius: 999px;
    justify-content: center;
  }
  .menu .reactrow .emo[aria-checked='true'] {
    background: color-mix(in srgb, var(--green) 30%, var(--bg));
  }
  /* Phones and tablets: 44 px rows, an easy tap. A mouse keeps them compact. */
  @media (pointer: coarse) {
    .menu :global(button) {
      min-height: 44px;
    }
    .menu .reactrow .emo {
      min-width: 40px;
      min-height: 44px;
    }
  }
</style>
