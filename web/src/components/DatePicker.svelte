<script lang="ts">
  // A small month calendar for "jump to date", drawn by the app (the browser's
  // own picker ignores the app colours). Future days are disabled.
  // Keys: arrows move a day/week, PageUp/PageDown a month, Enter picks, Esc closes.
  import { onMount } from 'svelte';
  import Icon from './Icon.svelte';
  import { trapFocus } from '../lib/focus.ts';

  let { start, onPick, onClose }: { start: number; onPick: (dayStart: number) => void; onClose: () => void } = $props();

  const dayStart = (t: number) => {
    const d = new Date(t);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  };
  const today = dayStart(Date.now());
  // svelte-ignore state_referenced_locally
  let focus = $state(Math.min(dayStart(start), today));
  const shown = $derived(new Date(focus));
  const year = $derived(shown.getFullYear());
  const month = $derived(shown.getMonth());

  /** Monday-first weekday names in the user's language. */
  const weekdays = Array.from({ length: 7 }, (_, i) =>
    new Date(2024, 0, 1 + i).toLocaleDateString([], { weekday: 'narrow' }),
  );
  const title = $derived(shown.toLocaleDateString([], { month: 'long', year: 'numeric' }));

  /** The month's days, padded so the first one sits under its weekday. */
  const cells = $derived.by(() => {
    const first = new Date(year, month, 1);
    const lead = (first.getDay() + 6) % 7; // Monday = 0
    const days = new Date(year, month + 1, 0).getDate();
    const out: (number | null)[] = Array(lead).fill(null);
    for (let d = 1; d <= days; d++) out.push(new Date(year, month, d).getTime());
    return out;
  });

  function shiftDays(n: number) {
    const d = new Date(focus);
    d.setDate(d.getDate() + n);
    focus = Math.min(d.getTime(), today);
  }
  function shiftMonths(n: number) {
    const d = new Date(focus);
    const want = d.getDate();
    d.setDate(1);
    d.setMonth(d.getMonth() + n);
    d.setDate(Math.min(want, new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate()));
    focus = Math.min(d.getTime(), today);
  }

  let grid: HTMLElement | undefined = $state();
  $effect(() => {
    void focus;
    grid?.querySelector<HTMLButtonElement>('button[data-focus="1"]')?.focus();
  });

  function onKey(e: KeyboardEvent) {
    const moves: Record<string, () => void> = {
      ArrowLeft: () => shiftDays(-1),
      ArrowRight: () => shiftDays(1),
      ArrowUp: () => shiftDays(-7),
      ArrowDown: () => shiftDays(7),
      PageUp: () => shiftMonths(-1),
      PageDown: () => shiftMonths(1),
    };
    if (moves[e.key]) {
      e.preventDefault();
      moves[e.key]();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    }
  }

  // A tap outside closes it.
  let box: HTMLElement | undefined = $state();
  onMount(() => {
    const away = (e: PointerEvent) => {
      if (box && !box.contains(e.target as Node)) onClose();
    };
    const t = setTimeout(() => addEventListener('pointerdown', away, true), 0);
    return () => {
      clearTimeout(t);
      removeEventListener('pointerdown', away, true);
    };
  });
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<div class="picker" role="dialog" aria-label="Jump to date" tabindex="-1" bind:this={box} onkeydown={onKey} use:trapFocus>
  <div class="head">
    <button type="button" class="icon-btn" aria-label="Previous month" onclick={() => shiftMonths(-1)}><Icon name="back" /></button>
    <span class="title">{title}</span>
    <button
      type="button"
      class="icon-btn next"
      aria-label="Next month"
      disabled={year === new Date(today).getFullYear() && month === new Date(today).getMonth()}
      onclick={() => shiftMonths(1)}><Icon name="back" /></button>
  </div>
  <div class="grid" role="grid" bind:this={grid}>
    {#each weekdays as w, i (i)}<span class="wd" aria-hidden="true">{w}</span>{/each}
    {#each cells as c, i (i)}
      {#if c === null}
        <span></span>
      {:else}
        <button
          type="button"
          class="day"
          class:today={c === today}
          class:focus={c === focus}
          data-focus={c === focus ? '1' : undefined}
          tabindex={c === focus ? 0 : -1}
          disabled={c > today}
          aria-label={new Date(c).toLocaleDateString([], { dateStyle: 'full' })}
          onclick={() => onPick(c)}>{new Date(c).getDate()}</button>
      {/if}
    {/each}
  </div>
  <button type="button" class="link todaybtn" onclick={() => onPick(today)}>Today</button>
</div>

<style>
  .picker {
    position: absolute;
    top: 52px;
    right: 8px;
    z-index: 8;
    width: 280px;
    padding: 10px;
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: var(--radius-card);
    box-shadow: 0 12px 32px rgba(0, 0, 0, 0.45);
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .head {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  .title {
    font-weight: 700;
    font-size: 0.95rem;
    text-transform: capitalize;
  }
  .next :global(svg) {
    transform: scaleX(-1);
  }
  .grid {
    display: grid;
    grid-template-columns: repeat(7, 1fr);
    gap: 2px;
  }
  .wd {
    text-align: center;
    font-size: 0.7rem;
    font-weight: 600;
    color: var(--muted);
    padding: 4px 0;
  }
  .day {
    aspect-ratio: 1 / 1;
    padding: 0;
    background: none;
    color: var(--text);
    font-weight: 500;
    font-size: 0.85rem;
    border-radius: var(--radius-ctl);
  }
  .day:not(:disabled):hover {
    background: var(--panel-2);
  }
  .day.today {
    box-shadow: inset 0 0 0 1px var(--green);
    color: var(--green);
  }
  .day.focus {
    background: var(--green);
    color: var(--accent-ink);
  }
  .day:disabled {
    color: var(--border);
  }
  .todaybtn {
    align-self: center;
    font-size: 0.85rem;
  }
</style>
