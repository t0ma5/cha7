<script lang="ts">
  // The top of the start page: logo, name, tagline and the three chips. On the
  // landing variant also "Try the demo" / "How it works" and the demo in a
  // phone. Used by the app's start page (Welcome.svelte) and by the static
  // landing page of cha7.pages.dev (web/landing), so the two look the same.
  import Icon from './Icon.svelte';

  let {
    landing,
    phone,
  }: {
    /** The full promo page (no invite, no device link): buttons, phone, side by side on wide screens. */
    landing: boolean;
    /** Show the demo in a phone (not in the installed app, where the start screen is for a link). */
    phone: boolean;
  } = $props();

  /** The phone runs the demo itself only where there is room and motion is welcome; else a picture of it. */
  const liveDemo =
    typeof matchMedia === 'function' && matchMedia('(min-width: 900px) and (prefers-reduced-motion: no-preference)').matches;
</script>

<header class="hero" class:split={landing}>
  <div class="intro">
    <span class="logo big" aria-hidden="true"></span>
    <h1>cha7</h1>
    <p class="tagline">A private messenger you host yourself.</p>
    <ul class="chips" aria-label="In short">
      <li><Icon name="lock" /> End-to-end encrypted</li>
      <li><Icon name="add-user" /> Invite only</li>
      <li><Icon name="incognito" /> No phone number</li>
    </ul>
    {#if landing}
      <div class="acts">
        <a class="btn" href="/demo">Try the demo</a>
        <a class="btn ghost" href="/whitepaper">How it works</a>
      </div>
    {/if}
  </div>
  {#if landing && phone}
    <!-- The real app on the demo's made-up chats (/demo): live on wide screens, a still picture on phones and with reduced motion. -->
    <a class="phone" href="/demo" aria-label="Try the demo: the real app on made-up chats">
      {#if liveDemo}
        <iframe src="/demo?hero" title="cha7 demo" tabindex="-1" aria-hidden="true"></iframe>
      {:else}
        <img src="/demo-still.webp" alt="" width="320" height="640" decoding="async" />
      {/if}
    </a>
  {/if}
</header>

<style>
  .hero {
    display: flex;
    flex-direction: column;
    align-items: center;
    text-align: center;
    gap: 10px;
    padding: 16px 0 8px;
  }
  .intro {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 10px;
  }
  .acts {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: 10px;
    margin-top: 10px;
  }
  .btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-height: 44px;
    padding: 10px 20px;
    border-radius: var(--radius-ctl);
    border: 1px solid var(--accent);
    background: var(--accent);
    color: var(--accent-ink);
    font-weight: 600;
    text-decoration: none;
  }
  .btn.ghost {
    background: transparent;
    color: var(--text);
    border-color: var(--field-border);
  }
  /* The demo in a phone: under the words on phones, beside them on wide screens. */
  .phone {
    display: block;
    flex-shrink: 0;
    width: min(300px, 80vw);
    aspect-ratio: 1 / 2;
    margin-top: 18px;
    border: 9px solid #1c2230;
    border-radius: 34px;
    overflow: hidden;
    background: var(--bg);
    box-shadow: 0 20px 60px rgb(0 0 0 / 0.5), 0 0 0 1px #2b3345;
    animation: rise 0.7s ease-out both;
  }
  .phone iframe,
  .phone img {
    display: block;
    width: 100%;
    height: 100%;
    border: 0;
    object-fit: cover;
    object-position: top;
    pointer-events: none;
  }
  .phone:focus-visible {
    outline: 3px solid var(--accent);
    outline-offset: 4px;
  }
  @keyframes rise {
    from {
      opacity: 0;
      transform: translateY(24px);
    }
  }
  @media (min-width: 900px) {
    .hero.split {
      flex-direction: row;
      justify-content: center;
      gap: 72px;
      padding-top: 32px;
    }
    .hero.split .intro {
      align-items: flex-start;
      text-align: left;
      max-width: 420px;
    }
    .hero.split .chips,
    .hero.split .acts {
      justify-content: flex-start;
    }
    .hero.split .phone {
      width: 320px;
      margin-top: 0;
    }
  }
  .hero h1 {
    font-size: 2.6rem;
    letter-spacing: -0.04em;
    margin-top: 6px;
  }
  .tagline {
    margin: 0;
    max-width: 30ch;
    font-size: 1.1rem;
    color: var(--text);
  }
  /* Plain text, no frames: only the buttons below look clickable. The icons part the items (dots would start a wrapped line). */
  .chips {
    list-style: none;
    margin: 6px 0 0;
    padding: 0;
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: 4px 18px;
  }
  .chips li {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 0.82rem;
    color: var(--muted);
  }
</style>
