<script lang="ts">
  // Message text as it is drawn: links, *bold* / _italic_ / ~strike~, `code`,
  // ```code blocks``` and ||spoilers|| (lib/text.ts). Everything is a text
  // node: nothing of a message is ever set as HTML.
  // A spoiler shows as a grey block until it is tapped; what it hides is not
  // in the page before that (so "find in page" or a screen reader can't read it).
  import { formatText, type Span } from '../lib/text.ts';
  import { mentionParts } from '../lib/groups.ts';
  import Icon from './Icon.svelte';

  let {
    text,
    mentions = [],
    mentionsMe = false,
  }: {
    text: string;
    /** Group chats: the names under which the members this message mentions may stand in it ("@Name" is highlighted). */
    mentions?: string[];
    /** One of the mentions is me (it stands out more). */
    mentionsMe?: boolean;
  } = $props();

  const spans = $derived(formatText(text));
  /** The spoilers tapped open, for the text they were tapped in (an edit hides them again). */
  let opened = $state<{ text: string; ids: number[] }>({ text: '', ids: [] });
  const isOpen = (n: number) => opened.text === text && opened.ids.includes(n);
  function reveal(e: Event, n: number) {
    e.preventDefault();
    e.stopPropagation();
    opened = { text, ids: opened.text === text ? [...opened.ids, n] : [n] };
  }
  /** What stands in for hidden text: blocks, about as long as what they hide (never longer than a short line). */
  const mask = (p: Span) => '▒'.repeat(Math.max(3, Math.min(24, [...p.text].length)));
</script>

{#each spans as p}{#if p.box}<span class="box" class:done={p.box === 'done'}><Icon name={p.box === 'done' ? 'box-done' : 'box-open'} label={p.box === 'done' ? 'Done' : 'To do'} /></span>{' '}{:else if p.pre}<pre class="fpre"><code>{p.text}</code></pre>{:else if p.sp !== undefined && !isOpen(p.sp)}<span
      class="spoiler"
      role="button"
      tabindex="0"
      aria-label="Spoiler. Tap to show"
      title="Spoiler: tap to show"
      onclick={(e) => reveal(e, p.sp!)}
      onkeydown={(e) => (e.key === 'Enter' || e.key === ' ') && reveal(e, p.sp!)}>{mask(p)}</span>{:else if p.href}<a class:shown={p.sp !== undefined} href={p.href} target="_blank" rel="noopener noreferrer">{p.text}</a>{:else if p.code}<code class="fc" class:shown={p.sp !== undefined}>{p.text}</code>{:else if p.b || p.i || p.s || p.sp !== undefined}<span class:fb={p.b} class:fi={p.i} class:fs={p.s} class:shown={p.sp !== undefined}>{p.text}</span>{:else if mentions.length}{#each mentionParts(p.text, mentions) as q}{#if q.mention}<span class="mention" class:me={mentionsMe}>{q.text}</span>{:else}{q.text}{/if}{/each}{:else}{p.text}{/if}{/each}

<style>
  /* Links in messages: the app green, no underline. */
  a {
    color: var(--green);
    text-decoration: none;
    overflow-wrap: anywhere;
  }
  /* *bold*, _italic_, ~strike~, `code` in message text. */
  .fb {
    font-weight: 700;
  }
  .fi {
    font-style: italic;
  }
  .fs {
    text-decoration: line-through;
  }
  .fc,
  .fpre {
    font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
    font-size: 0.88em;
    background: rgba(255, 255, 255, 0.08);
    border-radius: 4px;
  }
  .fc {
    padding: 1px 4px;
  }
  /* A checklist box ([ ] / [x] at a line's start): drawn, not typed. */
  .box {
    color: var(--muted);
  }
  .box.done {
    color: var(--green);
  }
  /* A code block: as typed (spaces and line breaks kept, no wrapping); a long line scrolls sideways inside the bubble. */
  .fpre {
    display: block;
    margin: 4px 0;
    padding: 6px 8px;
    max-width: 100%;
    overflow-x: auto;
    white-space: pre;
    overflow-wrap: normal;
    tab-size: 2;
    /* The log scrolls up and down: sideways scrolling here must not start a swipe on the bubble. */
    touch-action: pan-x pan-y;
  }
  .fpre code {
    font: inherit;
    background: none;
    padding: 0;
  }
  /* A spoiler: a grey block until tapped. */
  .spoiler {
    background: var(--muted);
    color: var(--muted);
    border-radius: 4px;
    cursor: pointer;
    user-select: none;
    -webkit-user-select: none;
    letter-spacing: -0.08em;
    overflow-wrap: anywhere;
  }
  .spoiler:focus-visible {
    outline: 2px solid var(--green);
    outline-offset: 1px;
  }
  /* Tapped open: still marked as what was hidden. */
  .shown {
    background: rgba(255, 255, 255, 0.1);
    border-radius: 4px;
  }
  a.shown,
  span.shown {
    padding: 0 1px;
  }
  /* An @mention in a message; one of me stands out more. */
  .mention {
    color: var(--green);
    font-weight: 600;
  }
  .mention.me {
    background: var(--panel-2);
    border-radius: 4px;
    padding: 0 3px;
  }
</style>
