<script lang="ts">
  // Message text as it is drawn: Markdown (lib/markdown.ts). Links, bold /
  // italic / strike, `code`, headings, lists and tasks, quotes, code blocks,
  // tables, and ||spoilers||. Everything is a text node: nothing of a message
  // is ever set as HTML, and an image in the text is never loaded (it is a link).
  // A spoiler shows as a grey block until it is tapped; what it hides is not
  // in the page before that (so "find in page" or a screen reader can't read it).
  //
  // The markup below: plain lines (most messages) are drawn right in the
  // bubble's pre-wrap text, as typed, so there is no white space between the
  // tags up to the end of `inl`. Blocks (`blk`) sit in .md, where it is not drawn.
  //
  // Drawn tidy, never changed: spaces at the end of lines and extra empty
  // lines are left out (tidyBlocks), a link that is its own address is shown
  // as a site label or short (shownLink), and a message of one emoji is
  // large (`big`). The text itself stays as typed everywhere else.
  import { MAX_FORMAT_TEXT, shownBlocks, tidyBlocks, toggleTask, type Block, type Item, type Span } from '../lib/markdown.ts';
  import { shownLink, stripBidi } from '../lib/text.ts';
  import { mentionParts } from '../lib/groups.ts';
  import { tagParts } from '../lib/tags.ts';
  import Icon from './Icon.svelte';

  let {
    text,
    mentions = [],
    mentionsMe = false,
    big = 0,
    onTask,
    onTag,
    max = MAX_FORMAT_TEXT,
  }: {
    /**
     * Set where a tag (`#plans`, lib/tags.ts) can be tapped: called with the
     * tag's key. Without it a tag is only drawn (the P2P chat, view once).
     */
    onTag?: (tag: string) => void;
    /** A longer text is shown as typed (links only). A note's own page raises it (MAX_FORMAT_NOTE). */
    max?: number;
    /**
     * Set where the task boxes can be ticked (my notes): called with the
     * number of the tapped box, from 0 in reading order. Without it the boxes
     * are only drawn.
     */
    onTask?: (n: number) => void;
    text: string;
    /** Group chats: the names under which the members this message mentions may stand in it ("@Name" is highlighted). */
    mentions?: string[];
    /** One of the mentions is me (it stands out more). */
    mentionsMe?: boolean;
    /**
     * 1: the text is only one emoji (bigEmoji in lib/text.ts) and may be drawn
     * large. The view decides: a caption under a photo stays small.
     */
    big?: number;
  } = $props();

  // Only emoji: nothing to format (and `*️⃣*️⃣` must not read as italics).
  const blocks = $derived(big ? tidyBlocks([{ kind: 'p', spans: [{ text: stripBidi(text) }] }]) : shownBlocks(text, max));
  /** A tap on a tag: its messages are shown (the bubble's own taps, a double tap or a selection, don't get it). */
  function tapTag(e: Event, tag: string) {
    e.preventDefault();
    e.stopPropagation();
    onTag?.(tag);
  }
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
  /** Is the text of this link its own address (not the words of a `[text](address)` link)? */
  const own = (p: Span) => !!p.href && (p.text === p.href || `https://${p.text}` === p.href);
  /**
   * A link whose text is its own address is shown as the site's label when
   * the site is a known one (siteLabel: `YouTube · dQw4w9WgXcQ`), else short
   * (shortLink: no https://, www. or lone end slash) and, when long, cut in
   * the middle (cutLink). It still opens the whole address, which is also its
   * tooltip, and the message, copies, quotes and search keep it whole. A link
   * with words of its own (`[text](address)`) shows them as they are.
   */
  const linkText = (p: Span) => (own(p) ? shownLink(p.text, p.href!) : p.text);
  /**
   * The number of each task box, in reading order (for onTask). Empty when
   * the boxes can't be ticked here, or can't be matched to the lines of the
   * text one to one (toggleTask would then change nothing).
   */
  const boxNo = $derived.by(() => {
    const map = new Map<Item, number>();
    if (!onTask || toggleTask(text, 0, max) === null) return map;
    const walk = (list: Block[]) => {
      for (const b of list) {
        if (b.kind === 'quote') walk(b.blocks);
        else if (b.kind === 'list') {
          for (const it of b.items) {
            if (it.box) map.set(it, map.size);
            walk(it.blocks);
          }
        }
      }
    };
    walk(blocks);
    return map;
  });
  /** Room for the numbers of an ordered list: by the digits of its longest number. */
  const digits = (b: Extract<Block, { kind: 'list' }>) => Math.min(4, Math.max(...b.items.map((it) => String(it.num ?? 0).length)));
</script>

{#if blocks.length === 1 && blocks[0].kind === 'p'}{#if big}<span class="emo">{@render inl(blocks[0].spans)}</span>{:else}{@render inl(blocks[0].spans)}{/if}{:else if blocks.length}<div class="md">{@render blk(blocks)}</div>{/if}{#snippet words(text: string, before: string)}{#if !text.includes('#')}{text}{:else}{#each tagParts(text, before) as t}{#if !t.tag}{t.text}{:else if onTag}<button type="button" class="tagw" title="Show messages with this tag" onclick={(e) => tapTag(e, t.tag!)}>{t.text}</button>{:else}<span class="tagw">{t.text}</span>{/if}{/each}{/if}{/snippet}{#snippet inl(spans: Span[])}{#each spans as p, si}{@const bf = si ? spans[si - 1].text.slice(-1) : ''}{#if p.sp !== undefined && !isOpen(p.sp)}<span
        class="spoiler"
        role="button"
        tabindex="0"
        aria-label="Spoiler. Tap to show"
        title="Spoiler: tap to show"
        onclick={(e) => reveal(e, p.sp!)}
        onkeydown={(e) => (e.key === 'Enter' || e.key === ' ') && reveal(e, p.sp!)}>{mask(p)}</span>{:else if p.href}<a class:fb={p.b} class:fi={p.i} class:fs={p.s} class:shown={p.sp !== undefined} href={p.href} title={own(p) ? p.href : undefined} target="_blank" rel="noopener noreferrer">{linkText(p)}{#if p.host}<span class="host">{' '}({p.host})</span>{/if}</a>{:else if p.code}<code class="fc" class:fb={p.b} class:fi={p.i} class:fs={p.s} class:shown={p.sp !== undefined}>{p.text}</code>{:else if p.sp !== undefined}<span class:fb={p.b} class:fi={p.i} class:fs={p.s} class="shown">{p.text}</span>{:else if p.b || p.i || p.s}<span class:fb={p.b} class:fi={p.i} class:fs={p.s}>{@render words(p.text, bf)}</span>{:else if mentions.length}{@const parts = mentionParts(p.text, mentions)}{#each parts as q, k}{#if q.mention}<span class="mention" class:me={mentionsMe}>{q.text}</span>{:else}{@render words(q.text, k ? parts[k - 1].text.slice(-1) : bf)}{/if}{/each}{:else}{@render words(p.text, bf)}{/if}{/each}{/snippet}{#snippet blk(list: Block[])}
  {#each list as b}
    {#if b.kind === 'p'}
      <div class="fp">{@render inl(b.spans)}</div>
    {:else if b.kind === 'h'}
      <div class="fh" class:h1={b.level === 1} class:h2={b.level === 2} role="heading" aria-level={b.level}>{@render inl(b.spans)}</div>
    {:else if b.kind === 'pre'}
      <div class="fcode">
        {#if b.lang}<div class="lang">{b.lang}</div>{/if}
        <pre class="fpre"><code>{b.text}</code></pre>
      </div>
    {:else if b.kind === 'hr'}
      <div class="fhr" role="separator"></div>
    {:else if b.kind === 'quote'}
      <blockquote class="fq">{@render blk(b.blocks)}</blockquote>
    {:else if b.kind === 'list'}
      {#snippet items()}
        {#each b.items as it}
          {@const no = boxNo.get(it)}
          <li class:task={!!it.box} class:done={it.box === 'done'} value={b.ordered ? it.num : undefined}>
            {#if it.box && no !== undefined}
              <button type="button" class="box tap" class:done={it.box === 'done'} role="checkbox" aria-checked={it.box === 'done'} aria-label={it.box === 'done' ? 'Done. Tap to untick' : 'To do. Tap to tick'} onclick={() => onTask?.(no)}
                ><Icon name={it.box === 'done' ? 'box-done' : 'box-open'} /></button
              >
            {:else if it.box}<span class="box" class:done={it.box === 'done'}><Icon name={it.box === 'done' ? 'box-done' : 'box-open'} label={it.box === 'done' ? 'Done' : 'To do'} /></span>{/if}
            {@render blk(it.blocks)}
          </li>
        {/each}
      {/snippet}
      {#if b.ordered}
        <ol class="fl" class:n2={digits(b) === 2} class:n3={digits(b) === 3} class:n4={digits(b) === 4}>{@render items()}</ol>
      {:else}
        <ul class="fl">{@render items()}</ul>
      {/if}
    {:else if b.kind === 'table'}
      <div class="ftw">
        <table class="ft">
          <thead>
            <tr>
              {#each b.head as cell, k}<th class:ac={b.align[k] === 'c'} class:ar={b.align[k] === 'r'}>{@render inl(cell)}</th>{/each}
            </tr>
          </thead>
          <tbody>
            {#each b.rows as row}
              <tr>
                {#each row as cell, k}<td class:ac={b.align[k] === 'c'} class:ar={b.align[k] === 'r'}>{@render inl(cell)}</td>{/each}
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {/if}
  {/each}
{/snippet}

<style>
  /* Links in messages: the app green, no underline. */
  a {
    color: var(--green);
    text-decoration: none;
    overflow-wrap: anywhere;
  }
  /* A message of one emoji: large (2.2 times the text, no more: bigger reads as a sticker). */
  .emo {
    font-size: 2.2em;
    line-height: 1.15;
  }
  /* [text](address): the host the address really has, small, after the text. */
  .host {
    color: var(--muted);
    font-size: 0.8em;
    font-weight: 400;
    font-style: normal;
  }
  /* **bold**, *italic*, ~~strike~~, `code` in message text. */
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
  .fcode {
    font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
    font-size: 0.88em;
    background: rgba(255, 255, 255, 0.08);
    border-radius: 4px;
  }
  .fc {
    padding: 1px 4px;
  }

  /* Blocks (a heading, a list, a quote, a code block, a table…): the lines between them are not drawn as text. */
  .md {
    white-space: normal;
  }
  .fp,
  .fh,
  th,
  td {
    white-space: pre-wrap;
  }
  .fp,
  .fl,
  .fq,
  .fcode,
  .ftw {
    margin: 5px 0;
  }
  /* A heading: a bold line, sized for a bubble, not for a document. */
  .fh {
    font-weight: 700;
    line-height: 1.25;
    margin: 8px 0 3px;
  }
  .fh.h1 {
    font-size: 1.25em;
  }
  .fh.h2 {
    font-size: 1.12em;
  }
  .md > :first-child,
  .fq > :first-child,
  li > :first-child,
  li > .box + * {
    margin-top: 0;
  }
  .md > :last-child,
  .fq > :last-child,
  li > :last-child {
    margin-bottom: 0;
  }
  /* Lists: the marker hangs left of the text, so a long item wraps under its own text. */
  .fl {
    padding: 0 0 0 1.4em;
  }
  ul.fl {
    list-style: disc;
  }
  ul.fl ul.fl {
    list-style: circle;
  }
  ol.fl {
    list-style: decimal;
    font-variant-numeric: tabular-nums;
  }
  ol.fl.n2 {
    padding-left: 2em;
  }
  ol.fl.n3 {
    padding-left: 2.6em;
  }
  ol.fl.n4 {
    padding-left: 3.2em;
  }
  li {
    margin: 1px 0;
  }
  li::marker {
    color: var(--muted);
  }
  /* A task (- [ ] / - [x], or a line that starts with the box): the box stands where the bullet would. Drawn, not typed. */
  li.task {
    list-style: none;
    position: relative;
  }
  .box {
    position: absolute;
    left: -1.35em;
    color: var(--muted);
  }
  .box.done {
    color: var(--green);
  }
  /* A task that is done: muted and struck through (its own lines only, not a list inside it). */
  li.task.done > :global(.fp) {
    color: var(--muted);
    text-decoration: line-through;
  }
  /* A box that can be ticked (my notes): a button that looks like the box. */
  button.box.tap {
    padding: 0;
    background: none;
    font: inherit;
    line-height: inherit;
    border-radius: 3px;
    cursor: pointer;
    transform: none;
  }
  button.box.tap::after {
    /* A bigger target for a finger. */
    content: '';
    position: absolute;
    inset: -6px -8px;
  }
  /* A quote: a bar on the left. */
  .fq {
    padding: 0 0 0 9px;
    border-left: 3px solid color-mix(in srgb, currentColor 35%, transparent);
  }
  /* --- : a thin line. */
  .fhr {
    height: 1px;
    margin: 9px 0;
    background: color-mix(in srgb, currentColor 25%, transparent);
  }
  /* A code block: as typed (spaces and line breaks kept, no wrapping); a long line scrolls sideways inside the bubble. */
  .fcode {
    max-width: 100%;
  }
  .lang {
    padding: 4px 8px 0;
    font-family: inherit;
    font-size: 0.82em;
    color: var(--muted);
    user-select: none;
    -webkit-user-select: none;
  }
  .fpre {
    display: block;
    margin: 0;
    padding: 6px 8px;
    max-width: 100%;
    overflow-x: auto;
    font: inherit;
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
  /* A table: compact; a wide one scrolls sideways inside the bubble. */
  .ftw {
    max-width: 100%;
    overflow-x: auto;
    touch-action: pan-x pan-y;
  }
  .ft {
    border-collapse: collapse;
    font-size: 0.9em;
  }
  th,
  td {
    padding: 3px 8px;
    border: 1px solid color-mix(in srgb, currentColor 22%, transparent);
    text-align: left;
    vertical-align: top;
    /* A cell wraps at words only, so a wide table scrolls instead of squeezing its columns. */
    overflow-wrap: normal;
    word-break: normal;
    min-width: 2.5em;
    max-width: 16em;
  }
  th {
    font-weight: 700;
  }
  .ac {
    text-align: center;
  }
  .ar {
    text-align: right;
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
  /* A #tag: a word on a soft green chip. Where it can be tapped it is a button that looks the same. */
  .tagw {
    color: var(--green);
    background: color-mix(in srgb, var(--green) 14%, transparent);
    border-radius: 4px;
    padding: 0 3px;
    font-weight: 500;
    font-style: inherit;
  }
  button.tagw {
    display: inline;
    font-family: inherit;
    font-size: inherit;
    line-height: inherit;
    vertical-align: baseline;
    cursor: pointer;
    transform: none;
    user-select: text;
    -webkit-user-select: text;
  }
  button.tagw:hover {
    background: color-mix(in srgb, var(--green) 26%, transparent);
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
