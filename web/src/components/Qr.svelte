<script lang="ts">
  import { qrPath } from '../lib/qr.ts';

  let { text, label }: { text: string; label: string } = $props();
  const qr = $derived(qrPath(text));
</script>

<svg
  class="qr"
  viewBox="-4 -4 {qr.size + 8} {qr.size + 8}"
  role="img"
  aria-label={label}
  shape-rendering="crispEdges"
>
  <rect x="-4" y="-4" width={qr.size + 8} height={qr.size + 8} fill="#fff" />
  <path d={qr.d} fill="#000" />
</svg>

<style>
  .qr {
    width: 100%;
    max-width: 240px;
    height: auto;
    border-radius: 8px;
    display: block;
    margin: 0 auto;
  }
</style>
