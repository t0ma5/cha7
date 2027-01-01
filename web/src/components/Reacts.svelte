<script lang="ts">
  // The reactions to a message: only the emoji, just under its bubble, each
  // once with how many chose it. A tap takes my own back. Used by the
  // normal chat and the P2P chat.
  let {
    items,
    mine,
    frozen = false,
    onRemove,
  }: {
    /** Each emoji once, with how many chose it. */
    items: { e: string; n: number }[];
    /** One of them is mine. */
    mine: boolean;
    /** Nothing can be changed in this chat now. */
    frozen?: boolean;
    /** A tap, when one of them is mine. */
    onRemove: () => void;
  } = $props();
</script>

<button
  type="button"
  class="reacts"
  aria-label={`Reactions: ${items.map((r) => (r.n > 1 ? `${r.e} ${r.n}` : r.e)).join(' ')}${mine ? '. Tap to remove yours' : ''}`}
  disabled={!mine || frozen}
  onclick={() => mine && onRemove()}>
  {#each items as r (r.e)}<span class="r">{r.e}{#if r.n > 1}<span class="rn">{r.n}</span>{/if}</span>{/each}
</button>

<style>
  /* Reactions: only the emoji, no pill (owner, 1.1.27), under the bubble's left corner. Below its edge, not over it: nothing would set them apart from the words. */
  .reacts {
    align-self: flex-start;
    margin: 1px 0 0 8px;
    position: relative;
    z-index: 2;
    display: inline-flex;
    /* A group may put many different emoji under one message: they go on to the next line, never past the bubble's column. */
    flex-wrap: wrap;
    max-width: calc(100% - 8px);
    align-items: center;
    gap: 2px 4px;
    padding: 0 2px 2px;
    font-size: 0.85rem;
    line-height: 1.3;
    background: none;
    border: 0;
    color: var(--text);
    text-align: left;
  }
  /* (Under my messages too it sits at the bubble's left corner: the time and ticks are at the right.) */
  .reacts:disabled {
    opacity: 1;
    cursor: default;
  }
  /* An emoji and its count stay together. */
  .reacts .r {
    white-space: nowrap;
  }
  .reacts .rn {
    font-size: 0.7rem;
    color: var(--muted);
    margin-left: 2px;
  }
</style>
