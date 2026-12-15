<script lang="ts">
  // The landing page of cha7.pages.dev: the app's own start page without the
  // app (no sign-in, no restore). Same components as Welcome.svelte, so the
  // two look the same. It does not say where the app is (owner's choice).
  import PromoHero from '../src/components/PromoHero.svelte';
  import PromoAbout from '../src/components/PromoAbout.svelte';
</script>

<main class="landing">
  <PromoHero landing={true} phone={true} />
  <PromoAbout />
</main>

<style>
  /* As .welcome.landing in Welcome.svelte. */
  .landing {
    max-width: 960px;
    margin: 0 auto;
    padding: max(32px, env(safe-area-inset-top)) 16px max(32px, env(safe-area-inset-bottom));
    display: flex;
    flex-direction: column;
    gap: 16px;
  }
</style>
