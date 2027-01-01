<script lang="ts">
  // The title of a group in chat info, with a round "i" at its end: what the group does is only shown when asked for.
  // For explanations. A state, a warning or a question stays in the open.
  import type { Snippet } from 'svelte';
  import Icon from './Icon.svelte';
  import type { IconName } from '../lib/icons.ts';

  let { label, icon, children }: { label: string; icon?: IconName; children: Snippet } = $props();

  let open = $state(false);
  const id = $props.id();
</script>

<div class="head">
  <span class="label">{#if icon}<Icon name={icon} />{/if} {label}</span>
  <button type="button" class="icon-btn" aria-label="About: {label}" aria-expanded={open} aria-controls={id} onclick={() => (open = !open)}><Icon name="info" /></button>
</div>
<div class="help muted small" {id} hidden={!open}>{@render children()}</div>

<style>
  .head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    /* The button is taller than the words: it takes its room from the space around the group. */
    margin-block: -6px;
  }
  .label {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    font-size: 0.85rem;
    color: var(--muted);
  }
  /* The icon, not its round button, ends where the block under it ends. */
  .icon-btn {
    margin-right: -8px;
    color: var(--muted);
  }
  .icon-btn[aria-expanded='true'] {
    color: var(--green);
  }
  .help:not([hidden]) {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
</style>
