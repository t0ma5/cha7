<script lang="ts">
  // The reactions to a message: a small pill just under its bubble, each
  // emoji once with how many chose it. A tap takes my own back. Used by the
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
  {#each items as r (r.e)}{r.e}{#if r.n > 1}<span class="rn">{r.n}</span>{/if}{/each}
</button>

<style>
  /* Reactions: a small pill just under the bubble, overlapping its edge. */
  .reacts {
    align-self: flex-start;
    margin: -8px 0 0 8px;
    position: relative;
    z-index: 2;
    display: inline-flex;
    align-items: center;
    gap: 2px;
    padding: 1px 6px;
    font-size: 0.85rem;
    line-height: 1.3;
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 999px;
    color: var(--text);
  }
  /* Under my message (.out: its row, in either chat): at the bubble's right end. */
  :global(.out) .reacts {
    align-self: flex-end;
    margin: -8px 8px 0 0;
  }
  .reacts:disabled {
    opacity: 1;
    cursor: default;
  }
  .reacts .rn {
    font-size: 0.7rem;
    color: var(--muted);
    margin-left: 2px;
  }
</style>
