<script lang="ts">
  // One of the app's own line icons (lib/icons.ts): takes the text's colour and size.
  import { FILLED, ICONS, type IconName } from '../lib/icons.ts';

  let { name, label = '' }: { name: IconName; label?: string } = $props();
</script>

<svg
  class="ic"
  class:fill={FILLED.has(name)}
  class:play={name === 'play'}
  class:more={name === 'more'}
  class:mark={name === 'github'}
  viewBox={name === 'github' ? '-2 -2 20 20' : '0 0 24 24'}
  role={label ? 'img' : undefined}
  aria-label={label || undefined}
  aria-hidden={label ? undefined : 'true'}
  focusable="false"
>
  <path d={ICONS[name]} />
</svg>

<style>
  /* The drawing has air around it, so the box is larger than the text, and takes no more room than a letter would. */
  .ic {
    width: 1.3em;
    height: 1.3em;
    margin: -0.15em -0.05em;
    display: inline-block;
    vertical-align: -0.125em;
    flex-shrink: 0;
    fill: none;
    stroke: currentColor;
    stroke-width: var(--ic-line, 1.75px);
    stroke-linecap: round;
    stroke-linejoin: var(--ic-join, round);
    overflow: visible;
  }
  /* The line keeps its width whatever the icon's size: a tick of 14 px is as clear as a button's icon. */
  .ic path {
    vector-effect: non-scaling-stroke;
  }
  .fill {
    fill: currentColor;
  }
  .mark {
    stroke: none;
  }
  /* Three dots: points, a little stronger than a line. */
  .more {
    stroke-width: 3px;
  }
</style>
