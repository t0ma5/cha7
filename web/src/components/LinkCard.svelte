<script lang="ts">
  import Qr from './Qr.svelte';

  let { link, label, note = '' }: { link: string; label: string; note?: string } = $props();
  let copied = $state(false);
  let failed = $state(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(link);
      copied = true;
      setTimeout(() => (copied = false), 1500);
    } catch {
      failed = true;
    }
  }
</script>

<div class="card">
  <Qr text={link} {label} />
  <div class="row">
    <input readonly value={link} aria-label={label} onfocus={(e) => e.currentTarget.select()} />
    <button type="button" onclick={copy}>{copied ? 'Copied' : 'Copy'}</button>
  </div>
  {#if failed}<p class="muted">Copy failed. Select the link and copy it by hand.</p>{/if}
  {#if note}<p class="muted">{note}</p>{/if}
</div>

<style>
  .card {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .row {
    display: flex;
    gap: 8px;
  }
  .muted {
    margin: 0;
  }
</style>
