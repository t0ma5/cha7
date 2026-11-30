<script lang="ts">
  // The demo page: a bar that says what this is, and the real app (Home) on
  // the made-up account and chats of fixtures.ts. `?hero`: no bar, the chat
  // with Taika open (the start page shows it in a phone frame).
  import { onMount } from 'svelte';
  import { MIN_PIN_DIGITS } from '@cha7/shared';
  import { newSeed, saveIdentity, type Identity } from '../src/lib/identity.ts';
  import type { LockRecord } from '../src/lib/lock.svelte.ts';
  import Home from '../src/components/Home.svelte';
  import LockScreen from '../src/components/LockScreen.svelte';
  import { demoLock } from './stubs/lock.svelte.ts';
  import { seed } from './fixtures.ts';
  import { TAIKA } from './people.ts';

  const hero = new URLSearchParams(location.search).has('hero');
  let me = $state<Identity | null>(null);
  let failed = $state('');
  let locked = $state(false);
  const rec: LockRecord = { v: 1, id: 'demo', pub: '', salt: new Uint8Array(16), pinWrap: new Uint8Array(0), after: 60_000 };
  demoLock.show = () => (locked = true);

  onMount(async () => {
    try {
      const id = await saveIdentity({ v: 1, seed: newSeed(), name: 'Alex', cert: '', admin: true, created: Date.now() - 120 * 86400_000, backedUpAt: Date.now() });
      await seed(id, hero);
      me = id;
      if (hero) openFirst();
    } catch (e) {
      failed = e instanceof Error ? e.message : 'The demo could not start.';
    }
  });

  /** The hero shows a conversation, not the list: opens Taika's chat once the list is drawn. */
  function openFirst() {
    let tries = 0;
    const t = setInterval(() => {
      const row = [...document.querySelectorAll<HTMLElement>('button.row')].find((b) =>
        b.textContent?.includes(TAIKA.name),
      );
      if (row || ++tries > 50) clearInterval(t);
      row?.click();
      if (row) for (const ms of [600, 1500, 3000]) setTimeout(cleanTop, ms);
    }, 100);
  }

  /**
   * The phone frame starts with a whole message, not half of one: rows cut by
   * the top of the chat (and the ones above them) are hidden, as is the
   * floating day label over them.
   */
  function cleanTop() {
    const log = document.querySelector<HTMLElement>('ol.log');
    if (!log) return;
    const top = log.getBoundingClientRect().top;
    for (const li of log.querySelectorAll<HTMLElement>(':scope > li')) {
      if (li.classList.contains('floatday') || li.getBoundingClientRect().top < top + 1) li.style.visibility = 'hidden';
    }
  }
</script>

{#if !hero}
  <div class="demobar" role="note">
    <span
      ><b>Demo:</b>
      {locked ? `any PIN of ${MIN_PIN_DIGITS} digits or more opens it.` : 'made-up chats, nothing leaves this page.'}</span>
    <a href="/">cha7</a>
    <button type="button" class="ghost" onclick={() => location.reload()}>Reset</button>
  </div>
{/if}
<div class="demoapp" class:hero>
  {#if failed}
    <main class="narrow"><p class="error">{failed}</p></main>
  {:else if locked}
    <LockScreen {rec} onOpen={() => (locked = false)} />
  {:else if me}
    <Home {me} />
  {:else}
    <main class="narrow"><p class="muted">Loading the demo…</p></main>
  {/if}
</div>
