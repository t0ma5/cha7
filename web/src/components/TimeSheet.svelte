<script lang="ts">
  // "Remind me" and "Send later": pick a time. A few ready choices, or a day,
  // an hour and a minute (in steps of 5). Days past the limit are not offered.
  // Shared by both: a reminder may be up to 4 weeks ahead, a scheduled message
  // up to 7 days. The inbox has to take it, so it needs a connection.
  import { trapFocus } from '../lib/focus.ts';
  import {
    LATER_TOO_FAR, NEEDS_CONNECTION, REMIND_TOO_FAR, dayAt, laterMax, laterPresets, pickDays, remindMax, remindPresets, soonest, whenText,
  } from '../lib/remind.ts';
  import Icon from './Icon.svelte';

  let {
    mode,
    now,
    current = 0,
    online,
    hint = '',
    onPick,
    onRemove,
    onClose,
  }: {
    /** A reminder (up to 4 weeks), or a scheduled message (up to 7 days). */
    mode: 'remind' | 'later';
    /** The time now, by the app's clock (the server's, on a device whose clock is off). */
    now: number;
    /** The time that is set already, if one is. */
    current?: number;
    online: boolean;
    /** A line under the choices (e.g. that no device of mine can be woken). */
    hint?: string;
    /** The minute that was picked. A rejection's message is shown here. */
    onPick: (minute: number) => void | Promise<void>;
    /** A reminder is set: remove it. */
    onRemove?: () => void | Promise<void>;
    onClose: () => void;
  } = $props();

  // svelte-ignore state_referenced_locally
  const remind = mode === 'remind';
  // svelte-ignore state_referenced_locally
  const max = remind ? remindMax(now) : laterMax(now);
  // svelte-ignore state_referenced_locally
  const min = soonest(now);
  // svelte-ignore state_referenced_locally
  const presets = (remind ? remindPresets(now) : laterPresets(now)).filter((p) => p.at >= min && p.at <= max);
  // svelte-ignore state_referenced_locally
  const days = pickDays(now, max);
  const hours = Array.from({ length: 24 }, (_, i) => i);
  const minutes = Array.from({ length: 12 }, (_, i) => i * 5);

  let picking = $state(false);
  let busy = $state(false);
  let error = $state('');
  // The picker starts at the time that is set, else an hour from now (on a step of 5 minutes).
  // svelte-ignore state_referenced_locally
  const start = new Date(current > now ? current : Math.ceil((now + 3600_000) / 300_000) * 300_000);
  // svelte-ignore state_referenced_locally
  let dayStart = $state(days.find((d) => d.at === dayAt(start.getTime(), 0, 0))?.at ?? days[0].at);
  let hour = $state(start.getHours());
  let minute = $state(Math.floor(start.getMinutes() / 5) * 5);
  /** The picked day at the picked time (built from the calendar: a clock change that day is no matter). */
  const picked = $derived(dayAt(dayStart, 0, hour, minute));
  const pickedOk = $derived(picked >= min && picked <= max);

  async function pick(at: number) {
    if (busy || !online) return;
    busy = true;
    error = '';
    try {
      await onPick(at);
    } catch (e) {
      error = e instanceof Error ? e.message : 'That did not work.';
    } finally {
      busy = false;
    }
  }

  async function remove() {
    if (busy || !onRemove) return;
    busy = true;
    error = '';
    try {
      await onRemove();
    } catch (e) {
      error = e instanceof Error ? e.message : 'That did not work.';
    } finally {
      busy = false;
    }
  }

  function onKey(e: KeyboardEvent) {
    // Keys stay here (the chat behind has shortcuts of its own).
    e.stopPropagation();
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    }
  }
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<div class="ov" role="dialog" aria-modal="true" aria-label={remind ? 'Remind me' : 'Send later'} tabindex="-1" use:trapFocus onkeydown={onKey}>
  <div class="panel box">
    <div class="head">
      <h2><Icon name={remind ? 'bell' : 'clock'} /> {remind ? 'Remind me' : 'Send later'}</h2>
      <button type="button" class="icon-btn" aria-label="Close" onclick={onClose}><Icon name="close" /></button>
    </div>
    {#if current > now}
      <p class="muted small set">Set for {whenText(current, now)}</p>
    {/if}
    <div class="choices">
      {#each presets as p (p.key)}
        <button type="button" class="choice" disabled={busy || !online} onclick={() => pick(p.at)}>{p.label}</button>
      {/each}
      <button type="button" class="choice" aria-expanded={picking} disabled={busy || !online} onclick={() => (picking = !picking)}>Pick date and time…</button>
    </div>
    {#if picking}
      <div class="pick">
        <select aria-label="Day" bind:value={dayStart} disabled={busy}>
          {#each days as d (d.at)}<option value={d.at}>{d.label}</option>{/each}
        </select>
        <select aria-label="Hour" bind:value={hour} disabled={busy}>
          {#each hours as h (h)}<option value={h}>{h}</option>{/each}
        </select>
        <span aria-hidden="true">:</span>
        <select aria-label="Minute" bind:value={minute} disabled={busy}>
          {#each minutes as m (m)}<option value={m}>{String(m).padStart(2, '0')}</option>{/each}
        </select>
        <button type="button" disabled={busy || !online || !pickedOk} onclick={() => pick(picked)}>Set</button>
      </div>
      {#if !pickedOk}
        <p class="muted small">{picked < min ? 'That time has passed.' : remind ? REMIND_TOO_FAR : LATER_TOO_FAR}</p>
      {:else}
        <p class="muted small">{whenText(picked, now)}</p>
      {/if}
    {/if}
    <p class="muted small">{remind ? REMIND_TOO_FAR : `${LATER_TOO_FAR} Sealed now; the server learns when, never what.`}</p>
    {#if !online}<p class="muted small" role="status">{NEEDS_CONNECTION}</p>{/if}
    {#if hint}<p class="muted small">{hint}</p>{/if}
    {#if error}<p class="error" role="alert">{error}</p>{/if}
    {#if onRemove && current > 0}
      <button type="button" class="ghost danger" disabled={busy} onclick={remove}><Icon name="trash" /> Remove reminder</button>
    {/if}
  </div>
</div>

<style>
  .ov {
    position: fixed;
    inset: 0;
    z-index: 60;
    display: grid;
    place-items: center;
    padding: max(12px, env(safe-area-inset-top)) 12px max(12px, env(safe-area-inset-bottom));
    background: rgba(0, 0, 0, 0.6);
  }
  .box {
    width: min(380px, 100%);
    max-height: min(86dvh, 620px);
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 10px;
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
  p {
    margin: 0;
  }
  .choices {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .choice {
    width: 100%;
    text-align: left;
    background: var(--panel-2);
    color: var(--text);
    font-weight: 500;
    min-height: 44px;
  }
  .choice:not(:disabled):hover {
    background: var(--border);
  }
  .pick {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }
  .pick select {
    font: inherit;
    font-size: max(16px, 1rem);
    min-height: 40px;
    color: var(--text);
    background: var(--panel-2);
    border: 1px solid var(--field-border);
    border-radius: var(--radius-ctl);
    padding: 6px 8px;
  }
  .ghost.danger {
    color: var(--danger);
  }
  .pick select:first-child {
    flex: 1;
    min-width: 8em;
  }
</style>
