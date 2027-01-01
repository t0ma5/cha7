<script lang="ts">
  // "Jump to date": three short scrolling columns (4 rows each), day / month /
  // year, and a search button. Drawn by the app (the browser's picker ignores the app colours).
  // Future dates stay visible but greyed out and can't be chosen.
  // Keys: Up/Down change the focused column, Left/Right move between columns,
  // Enter goes, Esc closes.
  import { onMount, tick } from 'svelte';
  import { trapFocus } from '../lib/focus.ts';
  import Icon from './Icon.svelte';

  let { start, onPick, onClose }: { start: number; onPick: (dayStart: number) => void; onClose: () => void } = $props();

  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  // svelte-ignore state_referenced_locally
  const init = new Date(Math.min(start, today));
  let day = $state(init.getDate());
  let month = $state(init.getMonth());
  let year = $state(init.getFullYear());

  const years = Array.from({ length: 6 }, (_, i) => now.getFullYear() - 5 + i);
  const months = Array.from({ length: 12 }, (_, i) => new Date(2024, i, 1).toLocaleDateString([], { month: 'short' }));
  const daysIn = $derived(new Date(year, month + 1, 0).getDate());
  const days = $derived(Array.from({ length: daysIn }, (_, i) => i + 1));

  const future = (y: number, m: number, d: number) => new Date(y, m, d).getTime() > today;
  // Keep the day valid when the month or year changes (31 Jan -> Feb, or into the future).
  $effect(() => {
    if (day > daysIn) day = daysIn;
    while (day > 1 && future(year, month, day)) day--;
    if (future(year, month, 1) && month > 0) month = now.getMonth();
  });

  const go = () => onPick(new Date(year, month, day).getTime());

  let box: HTMLElement | undefined = $state();
  onMount(() => {
    // Selected entries in view.
    void tick().then(() => box?.querySelectorAll<HTMLElement>('[aria-selected="true"]').forEach((el) => el.scrollIntoView({ block: 'center' })));
    const away = (e: PointerEvent) => {
      if (box && !box.contains(e.target as Node)) onClose();
    };
    const t = setTimeout(() => addEventListener('pointerdown', away, true), 0);
    return () => {
      clearTimeout(t);
      removeEventListener('pointerdown', away, true);
    };
  });

  /** Arrow keys inside one column: step its value (skipping greyed-out ones). */
  function colKey(e: KeyboardEvent, which: 'day' | 'month' | 'year') {
    if (e.key === 'Enter') {
      e.preventDefault();
      go();
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onClose();
      return;
    }
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      const cols = [...(box?.querySelectorAll<HTMLElement>('[role="listbox"]') ?? [])];
      const i = cols.indexOf(e.currentTarget as HTMLElement);
      cols[(i + (e.key === 'ArrowRight' ? 1 : -1) + cols.length) % cols.length]?.focus();
      return;
    }
    const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    if (which === 'day') {
      const d = day + step;
      if (d >= 1 && d <= daysIn && !future(year, month, d)) day = d;
    } else if (which === 'month') {
      const m = month + step;
      if (m >= 0 && m <= 11 && !future(year, m, 1)) month = m;
    } else {
      const y = year + step;
      if (years.includes(y) && !future(y, 0, 1)) year = y;
    }
    void tick().then(() =>
      (e.target as HTMLElement).querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' }),
    );
  }
</script>

<div class="picker" role="dialog" aria-label="Jump to date" tabindex="-1" bind:this={box} use:trapFocus>
  <div class="cols">
    <div class="col">
      <span class="h">Day</span>
      <div class="list" role="listbox" tabindex="0" aria-label="Day" onkeydown={(e) => colKey(e, 'day')}>
        {#each days as d (d)}
          <button
            type="button"
            role="option"
            tabindex="-1"
            aria-selected={d === day}
            disabled={future(year, month, d)}
            onclick={() => (day = d)}>{d}</button>
        {/each}
      </div>
    </div>
    <div class="col">
      <span class="h">Month</span>
      <div class="list" role="listbox" tabindex="0" aria-label="Month" onkeydown={(e) => colKey(e, 'month')}>
        {#each months as m, i (i)}
          <button
            type="button"
            role="option"
            tabindex="-1"
            aria-selected={i === month}
            disabled={future(year, i, 1)}
            onclick={() => (month = i)}>{m}</button>
        {/each}
      </div>
    </div>
    <div class="col">
      <span class="h">Year</span>
      <div class="list" role="listbox" tabindex="0" aria-label="Year" onkeydown={(e) => colKey(e, 'year')}>
        {#each years as y (y)}
          <button type="button" role="option" tabindex="-1" aria-selected={y === year} onclick={() => (year = y)}>{y}</button>
        {/each}
      </div>
    </div>
  </div>
  <div class="actions">
    <button type="button" class="link" onclick={() => onPick(today)}>Today</button>
    <button type="button" class="link gobtn" aria-label="Show messages from this day" title="Show this day" onclick={go}><Icon name="search" /></button>
  </div>
</div>

<style>
  .picker {
    position: absolute;
    top: 52px;
    right: 8px;
    z-index: 8;
    width: 236px;
    padding: 8px;
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: var(--radius-card);
    box-shadow: var(--drop, 0 12px 32px rgba(0, 0, 0, 0.45));
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .cols {
    display: grid;
    grid-template-columns: 1fr 1.3fr 1.3fr;
    gap: 4px;
  }
  .col {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
  }
  .h {
    font-size: 0.66rem;
    font-weight: 700;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--muted);
    text-align: center;
  }
  .list {
    /* Four rows (each 5 + 5 px padding, a 0.85rem line and a 2 px gap). */
    height: calc(4 * (10px + 0.85rem * 1.25 + 2px) + 2px);
    overflow-y: auto;
    scrollbar-width: none;
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 2px;
    border-radius: var(--radius-ctl);
    background: var(--bg);
  }
  .list:focus-visible {
    outline: 2px solid var(--green);
    outline-offset: 0;
  }
  .list button {
    flex-shrink: 0;
    background: none;
    color: var(--text);
    font-weight: 500;
    font-size: 0.85rem;
    line-height: 1.25;
    padding: 5px 0;
    border-radius: 6px;
    font-variant-numeric: tabular-nums;
  }
  /* Hover: a clear green tint (the dark panel grey was hard to see). */
  .list button:not(:disabled):not([aria-selected='true']):hover {
    background: color-mix(in srgb, var(--green) 30%, var(--bg));
    color: var(--text-hover, #fff);
  }
  .list button[aria-selected='true'] {
    background: var(--green);
    color: var(--accent-ink);
    font-weight: 700;
  }
  /* Future: still readable, clearly not choosable. */
  .list button:disabled {
    color: var(--muted);
    opacity: 0.55;
    cursor: default;
  }
  .actions {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  .actions .link {
    font-size: 0.85rem;
  }
  /* Same look as "Today": just the green icon, no button background. */
  .actions .gobtn {
    padding: 4px 2px;
    font-size: 1.05rem;
    line-height: 1;
  }
</style>
