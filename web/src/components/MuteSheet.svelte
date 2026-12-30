<script lang="ts">
  // "Mute" on a chat: for how long (lib/mute.ts). One tap mutes and closes it.
  // Opened from the menu in the chat list and from the chat info page.
  import { trapFocus } from '../lib/focus.ts';
  import { clockNow } from '../lib/clock.ts';
  import { muteChoices, muteUntil } from '../lib/mute.ts';
  import Icon from './Icon.svelte';

  let {
    name,
    group = false,
    now,
    onPick,
    onClose,
  }: {
    /** The chat's name. */
    name: string;
    group?: boolean;
    /** The time now, by the app's clock. */
    now: number;
    /** The end of the mute; 0: always. */
    onPick: (until: number) => void;
    onClose: () => void;
  } = $props();

  // svelte-ignore state_referenced_locally
  const choices = muteChoices(now);

  function onKey(e: KeyboardEvent) {
    // Keys stay here (the page behind has shortcuts of its own).
    e.stopPropagation();
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    }
  }
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions, a11y_click_events_have_key_events -->
<div class="ov" role="dialog" aria-modal="true" aria-label="Mute {name}" tabindex="-1" use:trapFocus onkeydown={onKey} onclick={(e) => e.target === e.currentTarget && onClose()}>
  <div class="panel box">
    <div class="head">
      <h2><Icon name="mute" /> <span>Mute {name}</span></h2>
      <button type="button" class="icon-btn" aria-label="Close" onclick={onClose}><Icon name="close" /></button>
    </div>
    <div class="choices">
      {#each choices as p (p.key)}
        <button type="button" class="choice" onclick={() => onPick(muteUntil(p.key, clockNow()))}>{p.label}</button>
      {/each}
    </div>
    <p class="muted small">No pop-ups and no badge count{group ? ', except for messages that mention you with @' : ''}. On this device only.</p>
    <p class="muted small">With cha7 closed or asleep, a “New message” alert without a name can still come: the server doesn't know which chats you muted.</p>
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
    max-height: 86dvh;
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
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  h2 span {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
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
  .choice:hover {
    background: var(--border);
  }
</style>
