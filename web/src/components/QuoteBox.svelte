<script lang="ts">
  // A quoted message: who wrote it, and a line of it (a photo, audio, video or
  // file: an icon first). Above a reply in its bubble (a tap goes to the quoted
  // message), and over the message box while a reply is being written (no
  // tap). Used by the normal chat and the P2P chat.
  import Icon from './Icon.svelte';

  let {
    name,
    kind = 'text',
    text,
    wrap = false,
    onclick,
  }: {
    /** The first line: the author ("Replying to …" over the message box). */
    name: string;
    kind?: 'text' | 'image' | 'audio' | 'video' | 'file';
    text: string;
    /** The text may run over several lines (else one line, cut with "…"). */
    wrap?: boolean;
    /** A tap on it. Without one it is a plain box (over the message box). */
    onclick?: () => void;
  } = $props();
</script>

{#snippet body()}
  <span class="qname">{name}</span>
  <span class="qtext">
    {#if kind === 'image'}<Icon name="image" />{:else if kind === 'audio'}<Icon name="music" />{:else if kind === 'video'}<Icon name="video" />{:else if kind === 'file'}<Icon name="file" />{/if}
    {#if wrap}{text}{:else}<span>{text}</span>{/if}
  </span>
{/snippet}

{#if onclick}
  <button type="button" class="quote" {onclick}>{@render body()}</button>
{:else}
  <div class="quote static">{@render body()}</div>
{/if}

<style>
  .quote {
    display: flex;
    flex-direction: column;
    text-align: left;
    gap: 1px;
    background: rgba(0, 0, 0, 0.22);
    border-left: 3px solid var(--accent);
    border-radius: 6px;
    padding: 4px 8px;
    color: var(--text);
    font-weight: 400;
    min-width: 0;
    width: 100%;
  }
  .quote.static {
    background: var(--panel-2);
  }
  /* A quote inside my bubble looks like their bubble (.out: my message's row, in either chat). */
  :global(.out) .quote {
    background: var(--in);
  }
  .qname {
    font-size: 0.75rem;
    font-weight: 600;
    color: var(--text); /* the dark chat blue would not read on grey */
  }
  .qtext {
    font-size: 0.85rem;
    color: var(--muted);
    display: flex;
    align-items: center;
    gap: 4px;
    min-width: 0;
  }
  .qtext > span {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
</style>
