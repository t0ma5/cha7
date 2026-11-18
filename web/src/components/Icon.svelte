<script lang="ts">
  // Font Awesome Free icon (inline SVG, inherits text color and size).
  import { FA, type IconName } from '../lib/fa.ts';

  let { name, label = '' }: { name: IconName; label?: string } = $props();
  const icon = $derived(FA[name]);
</script>

<svg
  class="fa"
  viewBox={icon.vb}
  fill="currentColor"
  role={label ? 'img' : undefined}
  aria-label={label || undefined}
  aria-hidden={label ? undefined : 'true'}
  focusable="false"
>
  <path d={icon.d} />
</svg>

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
