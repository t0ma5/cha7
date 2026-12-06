<script lang="ts">
  import { qrPath } from '../lib/qr.ts';

  let {
    text,
    label,
    mode = 'Byte',
    big = false,
  }: {
    text: string;
    label: string;
    /** How the text is packed (see lib/qr.ts). */
    mode?: 'Byte' | 'Alphanumeric';
    /** As large as the screen allows: a code with more in it, scanned from another phone. */
    big?: boolean;
  } = $props();
  const qr = $derived(qrPath(text, mode));
  /** White border in modules (spec says 4; 2 still scans fine from a screen). */
  const PAD = 2;
</script>

<svg
  class="qr"
  class:big
  viewBox="{-PAD} {-PAD} {qr.size + 2 * PAD} {qr.size + 2 * PAD}"
  role="img"
  aria-label={label}
  shape-rendering="crispEdges"
>
  <rect x={-PAD} y={-PAD} width={qr.size + 2 * PAD} height={qr.size + 2 * PAD} fill="#fff" />
  <path d={qr.d} fill="#000" />
</svg>

<style>
  .qr {
    width: 100%;
    max-width: 240px;
    height: auto;
    border-radius: 8px;
    display: block;
    margin: 14px auto; /* room around the white square */
  }
  .qr.big {
    max-width: min(100%, 420px, 58vh);
  }
</style>
