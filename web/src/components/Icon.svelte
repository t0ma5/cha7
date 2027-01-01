<script lang="ts">
  // Font Awesome Free icon (inline SVG, inherits text color and size).
  // With the Minimal theme on, a line icon of the same name comes with it; the
  // theme's CSS shows that one in icon buttons (lib/lines.ts, minimal.css).
  import { FA, type IconName } from '../lib/fa.ts';
  import { LINES } from '../lib/lines.ts';
  import { look } from '../lib/look.svelte.ts';

  let { name, label = '' }: { name: IconName; label?: string } = $props();
  const icon = $derived(FA[name]);
  const line = $derived(look.minimal ? LINES[name] : undefined);
</script>

<svg
  class="fa"
  class:solid={!!line}
  viewBox={icon.vb}
  fill="currentColor"
  role={label ? 'img' : undefined}
  aria-label={label || undefined}
  aria-hidden={label ? undefined : 'true'}
  focusable="false"
>
  <path d={icon.d} />
</svg>{#if line}<svg
    class="fa-line"
    viewBox="0 0 24 24"
    role={label ? 'img' : undefined}
    aria-label={label || undefined}
    aria-hidden={label ? undefined : 'true'}
    focusable="false"
  ><path d={line} /></svg>{/if}

<style>
  .fa {
    height: 1em;
    width: auto;
    display: inline-block;
    vertical-align: -0.125em;
    flex-shrink: 0;
    /* Like Font Awesome's own CSS: some glyphs (the paperclip) reach past the viewBox. */
    overflow: visible;
  }
</style>
