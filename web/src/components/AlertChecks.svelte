<script lang="ts">
  // Android app: what alerts for a closed app need on this phone, each with a
  // tick or a cross and a button to the setting (lib/shell.ts). Read again
  // whenever the app comes back to the front: that is where the person was.
  import Icon from './Icon.svelte';
  import { openShellSetting, shellChecks, type ShellChecks, type ShellSetting } from '../lib/shell.ts';

  let { pushOn }: { pushOn: boolean } = $props();

  let c = $state.raw<ShellChecks | null>(null);
  const look = async () => {
    c = (await shellChecks()) ?? c;
  };
  $effect(() => {
    void pushOn; // turned on or off: the connection changed
    void look();
  });

  interface Row {
    ok: boolean;
    text: string;
    fix?: { label: string; open: ShellSetting };
  }
  const rows = $derived.by((): Row[] => {
    if (!c) return [];
    const list: Row[] = [
      c.notify
        ? { ok: true, text: 'Notifications are allowed' }
        : { ok: false, text: 'Notifications are off, or those for messages or calls are', fix: { label: 'Allow', open: 'notify' } },
      c.full
        ? { ok: true, text: 'Calls may show over the lock screen' }
        : { ok: false, text: 'Calls may not show over the lock screen', fix: { label: 'Allow', open: 'full' } },
    ];
    if (!pushOn) return [...list, { ok: false, text: '“Notify me when the app is closed” is off' }];
    if (c.via === 'mozilla') {
      list.push(
        c.battery
          ? { ok: true, text: 'cha7 may run in the background' }
          : { ok: false, text: 'Android may stop cha7 in the background', fix: { label: 'Allow', open: 'battery' } },
        c.up
          ? { ok: true, text: 'Connected to Mozilla’s push service' }
          : { ok: false, text: `Not connected to Mozilla’s push service (${c.problem})` },
      );
    } else if (c.via === 'google') list.push({ ok: true, text: 'Alerts come through Google' });
    else list.push({ ok: false, text: 'No push service yet: turn “Notify me when the app is closed” off and on' });
    return list;
  });
</script>

<!-- (Android's box about the battery lies over the app: that one only takes the focus away.) -->
<svelte:window onfocus={() => void look()} />
<svelte:document onvisibilitychange={() => !document.hidden && void look()} />

{#if c}
  <div class="checks">
    <h3>Check alerts</h3>
    <ul>
      {#each rows as r (r.text)}
        <li class:bad={!r.ok}>
          <span class="mark" role="img" aria-label={r.ok ? 'OK' : 'Problem'}><Icon name={r.ok ? 'check' : 'close'} /></span>
          <span class="what">{r.text}</span>
          {#if r.fix}
            {@const open = r.fix.open}
            <button type="button" class="ghost" onclick={() => openShellSetting(open)}>{r.fix.label}</button>
          {/if}
        </li>
      {/each}
    </ul>
    <p class="muted small">
      All ticked, but a call only rings with a dark screen? Some phone makers have switches of their own, such as “Show on
      lock screen” or “Open new windows while running in the background”. cha7 can't see those.
      <button type="button" class="link" onclick={() => openShellSetting('app')}>Open the settings of this app</button>
    </p>
    <p class="muted small">cha7 for Android {c.version}</p>
  </div>
{/if}

<style>
  .checks {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  h3 {
    margin: 0;
    font-size: 0.95rem;
  }
  ul {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  li {
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .mark {
    display: flex;
    justify-content: center;
    flex: none;
    width: 1.25em;
    color: var(--accent);
  }
  .bad .mark {
    color: var(--danger);
  }
  .what {
    flex: 1;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .link {
    background: none;
    border: 0;
    padding: 0;
    font: inherit;
    color: var(--accent);
    text-decoration: underline;
    cursor: pointer;
  }
  p {
    margin: 0;
  }
</style>
