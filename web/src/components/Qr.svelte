<script lang="ts">
  import { qrPath } from '../lib/qr.ts';

  let { text, label }: { text: string; label: string } = $props();
  const qr = $derived(qrPath(text));
  /** White border in modules (spec says 4; 2 still scans fine from a screen). */
  const PAD = 2;
</script>

<svg
  class="qr"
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
</style>
