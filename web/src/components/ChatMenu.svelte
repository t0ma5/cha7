<script lang="ts">
  // The menu of a row of the chat list: Mute, Pin to top, Archive, Mark as
  // unread (lib/chatmenu.ts says which, the chat info page offers the same).
  // It opens at the press (a right-click, a long press) or at its row (the
  // keyboard), over the page, moved so that all of it is on the screen.
  // Opening and closing it is the list's business; here: where it sits, its
  // keys, and Esc / a press elsewhere (lib/msgmenu.ts, as a message's menu).
  import { onMount } from 'svelte';
  import { menuKeys } from '../lib/focus.ts';
  import { watchMenu } from '../lib/msgmenu.ts';
  import { placeMenu, type ChatAct } from '../lib/chatmenu.ts';
  import Icon from './Icon.svelte';

  let {
    name,
    acts,
    x,
    y,
    onPick,
    onClose,
  }: {
    /** The chat's name, for screen readers. */
    name: string;
    acts: ChatAct[];
    /** Where it was asked for, in the window. */
    x: number;
    y: number;
    onPick: (a: ChatAct) => void;
    /** `back`: the keyboard closed it, so the focus goes back to the row. */
    onClose: (back: boolean) => void;
  } = $props();

  let el: HTMLDivElement | undefined = $state();

  /** Puts it on the screen (via the CSSOM: the strict CSP allows no style attribute). */
  function place() {
    if (!el) return;
    const at = placeMenu(x, y, el.offsetWidth, el.offsetHeight, document.documentElement.clientWidth, window.innerHeight);
    el.style.left = `${at.left}px`;
    el.style.top = `${at.top}px`;
  }

  onMount(() => {
    place();
    const stop = watchMenu((why) => onClose(why === 'esc'), () => undefined, '.rowmenu');
    // The window changed (a phone turned, the keyboard came): where it sat means nothing now.
    const gone = () => onClose(false);
    addEventListener('resize', gone);
    return () => {
      stop();
      removeEventListener('resize', gone);
    };
  });

  /** Tab leaves a menu: it closes, and the focus goes on from the row. */
  function onKey(e: KeyboardEvent) {
    if (e.key === 'Tab') onClose(true);
  }
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="rowmenu" role="menu" tabindex="-1" aria-label="Options for the chat {name}" bind:this={el} use:menuKeys onkeydown={onKey} oncontextmenu={(e) => e.preventDefault()}>
  {#each acts as a (a.id)}
    <button type="button" role="menuitem" onclick={() => onPick(a)}><Icon name={a.icon} /> {a.label}</button>
  {/each}
</div>

<style>
  .rowmenu {
    position: fixed;
    /* Until it is placed (the same frame): at the corner, not seen jumping. */
    left: 0;
    top: 0;
    z-index: 30;
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 180px;
    max-width: calc(100vw - 16px);
    max-height: calc(100vh - 16px);
    max-height: calc(100dvh - 16px);
    overflow-y: auto;
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 4px;
    box-shadow: var(--drop, 0 6px 24px rgba(0, 0, 0, 0.35));
    /* A long press opened it: the finger still down must not select or call anything up. */
    -webkit-touch-callout: none;
    user-select: none;
    -webkit-user-select: none;
  }
  .rowmenu:focus {
    outline: none;
  }
  .rowmenu button {
    display: flex;
    gap: 10px;
    align-items: center;
    background: none;
    color: var(--text);
    text-align: left;
    font-weight: 500;
    font-size: 0.9rem;
    padding: 8px 10px;
    white-space: nowrap;
  }
  .rowmenu button:hover {
    background: var(--panel-2);
  }
  /* The icons in one column, whatever their width. */
  .rowmenu button :global(.fa) {
    width: 1.2em;
  }
  /* Phones and tablets: 44 px rows, an easy tap. A mouse keeps them compact. */
  @media (pointer: coarse) {
    .rowmenu button {
      min-height: 44px;
    }
  }
</style>
