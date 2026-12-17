<script lang="ts">
  // What my inbox holds for later, as a list: my reminders (from the
  // "Reminders" chip in Notes), or the messages scheduled in one chat (from the
  // bar above its message box). Each row can be changed or taken back; the
  // inbox has to do that, so it needs a connection.
  import { displayName, type Chats } from '../lib/chats.svelte.ts';
  import { clockNow } from '../lib/clock.ts';
  import type { Reminder } from '../lib/held.ts';
  import { NEEDS_CONNECTION, whenText } from '../lib/remind.ts';
  import { trapFocus } from '../lib/focus.ts';
  import Icon from './Icon.svelte';

  let {
    chats,
    peer = null,
    onOpen,
    onTime,
    onClose,
  }: {
    chats: Chats;
    /** A chat: its scheduled messages. null: my reminders. */
    peer?: string | null;
    /** A reminder was tapped: go to its message or note. */
    onOpen?: (r: Reminder) => void;
    /** "Change time": the time sheet for this reminder, or this scheduled message (`id`). */
    onTime: (o: { rem?: Reminder; id?: string; at: number }) => void;
    onClose: () => void;
  } = $props();

  const now = $derived.by(() => {
    void chats.reminders;
    void chats.scheduled;
    return clockNow();
  });
  const online = $derived(chats.status === 'online');
  const items = $derived(peer ? chats.scheduledFor(peer) : []);
  /** The reminders with their first line (read from this device; the quote the reminder carries if the message is not here). */
  let rems = $state.raw<{ r: Reminder; line: string; chat: string }[]>([]);
  let loaded = $state(false);
  $effect(() => {
    if (peer) return;
    void chats.reminders;
    void chats.reminderLines().then((l) => {
      rems = l;
      loaded = true;
    });
  });

  let busy = $state('');
  let error = $state('');
  /** The scheduled message being edited, and its text. */
  let editId = $state('');
  let editText = $state('');

  async function run(id: string, fn: () => Promise<unknown>) {
    if (busy) return;
    busy = id;
    error = '';
    try {
      await fn();
    } catch (e) {
      error = e instanceof Error ? e.message : 'That did not work.';
    } finally {
      busy = '';
    }
  }

  const removeRem = (r: Reminder) => run(r.rid, () => chats.removeReminder(r.peer, r.id));
  const sendNow = (id: string) => run(id, () => chats.sendLaterNow(id));
  const del = (id: string) =>
    run(id, async () => {
      if (!(await chats.cancelLater(id))) error = 'Already sent. It is in the chat now.';
    });
  const saveEdit = (id: string) =>
    run(id, async () => {
      await chats.changeLater(id, { text: editText });
      editId = '';
    });

  // The last one went (sent, or removed): nothing left to show.
  $effect(() => {
    if (peer ? !items.length : loaded && !chats.reminders.length) onClose();
  });

  function onKey(e: KeyboardEvent) {
    // Keys stay here (the chat behind has shortcuts of its own).
    e.stopPropagation();
    if (e.key === 'Escape') {
      e.preventDefault();
      if (editId) editId = '';
      else onClose();
    }
  }
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<div class="ov" role="dialog" aria-modal="true" aria-label={peer ? 'Scheduled messages' : 'Reminders'} tabindex="-1" use:trapFocus onkeydown={onKey}>
  <div class="panel box">
    <div class="head">
      <h2><Icon name={peer ? 'clock' : 'bell'} /> {peer ? 'Scheduled messages' : 'Reminders'}</h2>
      <button type="button" class="icon-btn" aria-label="Close" onclick={onClose}><Icon name="close" /></button>
    </div>
    {#if !online}<p class="muted small" role="status">{NEEDS_CONNECTION}</p>{/if}
    {#if error}<p class="error" role="alert">{error}</p>{/if}
    <ul>
      {#if peer}
        {#each items as it (it.id)}
          <li>
            {#if editId === it.id}
              <textarea rows="3" bind:value={editText} aria-label="Scheduled message" disabled={busy === it.id}></textarea>
              <div class="acts">
                <button type="button" disabled={!!busy || !online || !editText.trim()} onclick={() => saveEdit(it.id)}>Save</button>
                <button type="button" class="ghost" disabled={busy === it.id} onclick={() => (editId = '')}>Cancel</button>
              </div>
            {:else}
              <span class="line">{it.msg?.text ?? ''}</span>
              <span class="muted small"><Icon name="clock" /> {whenText(it.at, now)}</span>
              <div class="acts">
                <button type="button" class="ghost" disabled={!!busy || !online} onclick={() => sendNow(it.id)}>Send now</button>
                <button type="button" class="ghost" disabled={!!busy || !online} onclick={() => ((editId = it.id), (editText = it.msg?.text ?? ''))}>Edit</button>
                <button type="button" class="ghost" disabled={!!busy || !online} onclick={() => onTime({ id: it.id, at: it.at })}>Change time</button>
                <button type="button" class="ghost danger" disabled={!!busy || !online} onclick={() => del(it.id)}>Delete</button>
              </div>
            {/if}
          </li>
        {/each}
      {:else}
        {#each rems as x (x.r.rid)}
          <li>
            <button type="button" class="open" onclick={() => onOpen?.(x.r)}>
              <span class="line">{x.line}</span>
              <span class="muted small"><Icon name="bell" /> {whenText(x.r.at, now)}{x.chat ? ` · ${x.chat}` : ''}</span>
            </button>
            <div class="acts">
              <button type="button" class="ghost" disabled={!!busy || !online} onclick={() => onTime({ rem: x.r, at: x.r.at })}>Change time</button>
              <button type="button" class="ghost danger" disabled={!!busy || !online} onclick={() => removeRem(x.r)}>Remove</button>
            </div>
          </li>
        {/each}
      {/if}
    </ul>
    {#if peer}
      {@const c = chats.contacts.find((x) => x.pub === peer)}
      <p class="muted small">Sealed already, for {c ? displayName(c) : 'this chat'}. Your server holds each until its time and learns when, never what.</p>
    {:else}
      <p class="muted small">A reminder arrives in Notes as an unread message.</p>
    {/if}
  </div>
</div>

<style>
  .ov {
    position: fixed;
    inset: 0;
    z-index: 55;
    display: grid;
    place-items: center;
    padding: max(12px, env(safe-area-inset-top)) 12px max(12px, env(safe-area-inset-bottom));
    background: rgba(0, 0, 0, 0.6);
  }
  .box {
    width: min(440px, 100%);
    max-height: min(86dvh, 640px);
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
  ul {
    list-style: none;
    margin: 0;
    padding: 0;
    overflow-y: auto;
    min-height: 0;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  li {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 10px;
    background: var(--panel-2);
    border-radius: var(--radius-card);
  }
  .open {
    display: flex;
    flex-direction: column;
    gap: 4px;
    width: 100%;
    padding: 0;
    background: none;
    color: var(--text);
    font-weight: 400;
    text-align: left;
  }
  .line {
    display: -webkit-box;
    -webkit-line-clamp: 3;
    line-clamp: 3;
    -webkit-box-orient: vertical;
    overflow: hidden;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .acts {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .acts button {
    padding: 6px 10px;
    font-size: 0.85rem;
  }
  .ghost.danger {
    color: var(--danger);
  }
</style>
