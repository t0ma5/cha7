<script lang="ts">
  // The reaction picker, inside a message's menu (MsgMenu's "plus" button):
  // a field that takes the first emoji typed or pasted into it, the emoji
  // used lately on this device, and common emoji by group. The list is its
  // own file, loaded when the picker first opens.
  //
  // Keys: Tab goes field -> emoji -> out; among the emoji the arrow keys,
  // Home and End move (they are one Tab stop). Esc closes the whole menu.
  import { firstReaction } from '@cha7/shared';
  import type { EmojiGroup } from '../lib/emojilist.ts';
  import { loadRecent } from '../lib/reactpick.ts';

  let {
    mine,
    onPick,
  }: {
    /** My reaction to this message now (picking it again takes it back). */
    mine?: string;
    onPick: (e: string) => void;
  } = $props();

  let panel = $state<HTMLElement>();
  let groups = $state<EmojiGroup[] | null>(null);
  let failed = $state(false);
  let recent = $state<string[]>([]);
  let typed = $state('');
  /** Something is typed and no emoji is in it. */
  const none = $derived(typed.trim() !== '' && firstReaction(typed) === null);

  void loadRecent().then((r) => (recent = r));
  void import('../lib/emojilist.ts').then(
    (m) => (groups = m.EMOJI_GROUPS),
    () => (failed = true),
  );

  const buttons = () => [...(panel?.querySelectorAll<HTMLElement>('button.pe') ?? [])];

  /** The one emoji Tab stops at: the first, until the arrow keys moved on. */
  let stop: HTMLElement | undefined;
  function focusOn(el: HTMLElement) {
    if (stop) stop.tabIndex = -1;
    stop = el;
    el.tabIndex = 0;
    el.focus();
  }
  // When the emoji are there: the first is the Tab stop, and gets the focus
  // if it is still on the button that opened the picker (not if the person
  // is already typing in the field).
  $effect(() => {
    void groups;
    void recent;
    const first = buttons()[0];
    if (!first || (stop && panel?.contains(stop))) return;
    stop = first;
    first.tabIndex = 0;
    if (!panel?.contains(document.activeElement)) first.focus({ preventScroll: true });
  });

  function typedIn(e: Event) {
    // (While a keyboard is still composing, the text is not final.)
    if ((e as InputEvent).isComposing) return;
    const hit = firstReaction(typed);
    if (hit) onPick(hit);
  }

  function onKey(e: KeyboardEvent) {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) return;
    // These keys are the picker's own here: the menu around it does not move its focus.
    e.stopPropagation();
    const t = e.target as HTMLElement;
    const all = buttons();
    if (t.tagName === 'INPUT') {
      // Down from the field: into the emoji. The other keys move the cursor in the field.
      if (e.key === 'ArrowDown' && all.length) {
        e.preventDefault();
        focusOn(stop && all.includes(stop) ? stop : all[0]);
      }
      return;
    }
    const i = all.indexOf(t);
    if (i < 0) return;
    e.preventDefault();
    let next: HTMLElement | undefined;
    if (e.key === 'ArrowLeft') next = all[i - 1];
    else if (e.key === 'ArrowRight') next = all[i + 1];
    else if (e.key === 'Home') next = all[0];
    else if (e.key === 'End') next = all[all.length - 1];
    else {
      // Up / Down: the emoji of the nearest line that way, the one closest to straight above or below.
      const down = e.key === 'ArrowDown';
      const r = t.getBoundingClientRect();
      let best = Infinity;
      for (const b of all) {
        const q = b.getBoundingClientRect();
        const dy = down ? q.top - r.top : r.top - q.top;
        if (dy < 4) continue;
        const d = dy * 1000 + Math.abs(q.left - r.left);
        if (d < best) {
          best = d;
          next = b;
        }
      }
      // Up from the first line: back to the field.
      if (!next && !down) {
        panel?.querySelector<HTMLElement>('input')?.focus();
        return;
      }
    }
    if (next) focusOn(next);
  }
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="pick" bind:this={panel} onkeydown={onKey}>
  <label class="typed">
    <span>Or type one</span>
    <input
      type="text"
      bind:value={typed}
      oninput={typedIn}
      oncompositionend={typedIn}
      maxlength="64"
      autocomplete="off"
      autocapitalize="off"
      spellcheck="false"
      enterkeyhint="done"
      aria-describedby="pick-note" />
  </label>
  <!-- (Always there, one line: the menu keeps its height while someone types, so the chat behind does not move.) -->
  <p class="pnote" id="pick-note" role="status">{none ? 'No emoji in that.' : 'Any emoji: type or paste it.'}</p>
  <div class="plist">
    {#snippet emo(e: string)}
      <button type="button" class="pe" tabindex="-1" aria-pressed={mine === e} aria-label={mine === e ? `Remove ${e}` : `React ${e}`} onclick={() => onPick(e)}>{e}</button>
    {/snippet}
    {#if recent.length}
      <div class="grp" role="group" aria-label="Recently used">
        <p class="gname" aria-hidden="true">Recently used</p>
        <div class="grid">{#each recent as e (e)}{@render emo(e)}{/each}</div>
      </div>
    {/if}
    {#if groups}
      {#each groups as gr (gr.name)}
        <div class="grp" role="group" aria-label={gr.name}>
          <p class="gname" aria-hidden="true">{gr.name}</p>
          <div class="grid">{#each gr.list as e (e)}{@render emo(e)}{/each}</div>
        </div>
      {/each}
    {:else if failed}
      <p class="pnote long" role="status">The list could not be loaded. Type an emoji above.</p>
    {/if}
  </div>
</div>

<style>
  /* Over both columns of the menu; never wider than the menu may be (320 px phones). */
  .pick {
    grid-column: 1 / -1;
    width: 17.5rem;
    max-width: 100%;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 2px;
  }
  .typed {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 0.8rem;
    color: var(--muted);
  }
  .typed span {
    flex: none;
  }
  .typed input {
    flex: 1;
    min-width: 0;
    /* (16 px: iOS zooms into a field with smaller text.) */
    font-size: 1rem;
    padding: 4px 8px;
  }
  .pnote {
    margin: 0;
    padding: 0 4px;
    font-size: 0.8rem;
    line-height: 1.3;
    color: var(--muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .pnote.long {
    white-space: normal;
  }
  /* The emoji scroll inside the picker; the chat behind stays where it is. */
  /* (A set height, also while the list is still loading: the menu is brought into view once, at its full size.) */
  .plist {
    height: 13.5rem;
    overflow-y: auto;
    overscroll-behavior: contain;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .gname {
    margin: 0 0 2px;
    padding: 0 4px;
    font-size: 0.7rem;
    font-weight: 600;
    color: var(--muted);
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(2.25rem, 1fr));
  }
  /* (.pick .grid button: stronger than the menu's own rule for its entries.) */
  .pick .grid .pe {
    display: block;
    padding: 4px 0;
    min-height: 2.25rem;
    font-size: 1.25rem;
    line-height: 1.2;
    text-align: center;
    border-radius: 8px;
    background: none;
  }
  .pick .grid .pe:hover {
    background: var(--panel-2);
  }
  .pick .grid .pe[aria-pressed='true'] {
    background: color-mix(in srgb, var(--green) 30%, var(--bg));
  }
  @media (pointer: coarse) {
    .pick .grid .pe {
      min-height: 40px;
    }
    .grid {
      grid-template-columns: repeat(auto-fill, minmax(40px, 1fr));
    }
  }
</style>
