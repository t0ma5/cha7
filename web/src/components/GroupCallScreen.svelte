<script lang="ts">
  // A group voice call on screen (see lib/groupcall.svelte.ts). Like the 1:1
  // call screen (CallScreen.svelte), it lives at the top of the app:
  //   ringing        full screen: "NAME is calling GROUP", Accept / Decline
  //   calling … on   full screen: the group, state or timer, who is in the
  //                  call (connecting, muted, speaking), Mute, Speaker, Leave;
  //                  the back arrow folds it to a bar above the app
  // Voice only: no camera, no screen sharing. It also holds one <audio>
  // element per person in the call.
  import type { Chats } from '../lib/chats.svelte.ts';
  import { displayName } from '../lib/chats.svelte.ts';
  import { activeMembers } from '../lib/groups.ts';
  import { fmtDur } from '../lib/media.ts';
  import { trapFocus } from '../lib/focus.ts';
  import Avatar from './Avatar.svelte';
  import Icon from './Icon.svelte';

  let { chats, myPub }: { chats: Chats; myPub: string } = $props();

  const gc = $derived(chats.gcalls);
  const call = $derived(gc.call);
  const group = $derived(call ? chats.contacts.find((x) => x.pub === call.g) : undefined);
  const name = $derived(group ? displayName(group) : 'Group');
  const ringing = $derived(call?.state === 'ringing');
  const who = (pub: string) => chats.memberName(pub, call?.g);
  /** Members who are not in the call (yet): shown under the ones who are. */
  const away = $derived.by(() => {
    const g = group?.group;
    if (!g || !call) return [];
    const inCall = new Set(gc.peers.map((p) => p.pub));
    return activeMembers(g).filter((p) => p !== myPub && !inCall.has(p));
  });
  const ipLine = $derived(
    chats.p2p.relayOnly
      ? 'Relay only is on: your IP address stays hidden from the others (theirs may not).'
      : "Direct call: everyone in it sees each other's IP address.",
  );

  // ---------- Timer ----------

  let now = $state(Date.now());
  $effect(() => {
    if (!call?.since) return;
    now = Date.now();
    const t = setInterval(() => (now = Date.now()), 500);
    return () => clearInterval(t);
  });
  const status = $derived(
    !call ? '' : call.state === 'calling' ? 'Ringing…' : call.state === 'joining' ? 'Joining…' : fmtDur(Math.max(0, (now - call.since) / 1000)),
  );

  // ---------- Speaker (only where the browser can choose the output) ----------

  const canPick = typeof HTMLMediaElement !== 'undefined' && 'setSinkId' in HTMLMediaElement.prototype;
  /** The outputs to switch between; the one in use first. Fewer than two: no button. */
  let outs = $state<MediaDeviceInfo[]>([]);
  let outAt = $state(0);
  /** The output every voice plays on ('' : the usual one). */
  let sink = $state('');

  async function loadOuts() {
    try {
      const all = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audiooutput');
      // "default" and "communications" repeat a real device: the real ones are the list.
      const real = all.filter((d) => d.deviceId !== 'default' && d.deviceId !== 'communications' && d.deviceId !== '');
      const def = all.find((d) => d.deviceId === 'default');
      const first = real.findIndex((d) => d.groupId === def?.groupId);
      if (first > 0) real.unshift(...real.splice(first, 1));
      outs = real.length > 1 ? real : [];
      outAt = 0;
    } catch {
      outs = [];
    }
  }

  // The names of the outputs are only readable once the microphone is allowed: so, when the call is on.
  const on = $derived(call?.state === 'connected');
  $effect(() => {
    if (!canPick) return;
    if (on) void loadOuts();
    else if (!call) {
      outs = [];
      sink = ''; // the next call starts on the usual output
    }
  });

  function nextOut() {
    outAt = (outAt + 1) % outs.length;
    sink = outs[outAt].deviceId;
  }

  /** One person's voice on its <audio> element, on the chosen output. */
  function voice(node: HTMLAudioElement, p: { stream: MediaStream; sink: string }) {
    const set = (v: { stream: MediaStream; sink: string }) => {
      if (node.srcObject !== v.stream) node.srcObject = v.stream;
      if (canPick) void node.setSinkId(v.sink).catch(() => (gc.error = "Couldn't switch the speaker."));
      // Starting or accepting the call was the tap browsers want before they play sound.
      void node.play().catch(() => {});
    };
    set(p);
    return {
      update: set,
      destroy() {
        node.srcObject = null;
      },
    };
  }

  // ---------- Folding, keys ----------

  const folded = $derived(!!call && !ringing && gc.small);

  // The bar sits above the app, like a 1:1 call's (only one of the two is ever on).
  $effect(() => {
    if (!folded) return;
    document.documentElement.style.setProperty('--callbar', '46px');
    return () => document.documentElement.style.setProperty('--callbar', '0px');
  });

  // Esc folds the call screen (never leaves the call). It doesn't reach the chat underneath.
  $effect(() => {
    if (!call || folded || ringing) return;
    const onEsc = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopImmediatePropagation();
      gc.small = true;
    };
    addEventListener('keydown', onEsc, true);
    return () => removeEventListener('keydown', onEsc, true);
  });
</script>

{#each gc.streams as v (v.pub)}
  <audio autoplay use:voice={{ stream: v.stream, sink }}></audio>
{/each}

{#if call && ringing}
  <div class="callscreen" role="alertdialog" aria-modal="true" aria-label="{who(call.by)} is calling {name}" use:trapFocus>
    <div class="card ring">
      <span class="avatar" aria-hidden="true"><Icon name="group" /></span>
      <div class="who">{name}</div>
      <div class="what">{who(call.by)} is calling the group</div>
      <p class="small muted">{ipLine}</p>
      {#if gc.error}<p class="error" role="alert">{gc.error}</p>{/if}
      <div class="answer">
        <button type="button" class="accept" onclick={() => void gc.accept()}><Icon name="phone" /> Accept</button>
        <button type="button" class="decline" onclick={() => gc.decline()}><Icon name="phone-off" /> Decline</button>
      </div>
      <p class="small muted">Declining only stops the ringing here. You can still join from the group's chat.</p>
    </div>
  </div>
{:else if call && folded}
  <div class="callbar" role="status" aria-label="Group call in {name}">
    <button type="button" class="open" title="Show the call" onclick={() => (gc.small = false)}>
      <Icon name="group" /><span class="nm">{name}</span><span class="st">{status}</span>
    </button>
    <button type="button" class="icon-btn" aria-label={call.muted ? 'Unmute' : 'Mute'} aria-pressed={call.muted} onclick={() => gc.toggleMute()}><Icon name={call.muted ? 'mic-off' : 'mic'} /></button>
    <button type="button" class="end" onclick={() => gc.end()}>Leave</button>
  </div>
{:else if call}
  <div class="callscreen" role="dialog" aria-modal="true" aria-label="Group call in {name}" use:trapFocus>
    <div class="card">
      <button type="button" class="icon-btn fold" aria-label="Back to the chats (the call goes on)" title="Back to the chats (the call goes on)" onclick={() => (gc.small = true)}><Icon name="back" /></button>
      <span class="avatar" aria-hidden="true"><Icon name="group" /></span>
      <div class="who">{name}</div>
      <div class="what" role="status">{status}</div>
      <ul class="people" aria-label="In the call">
        <li class:speaking={gc.speaking}>
          <Avatar {chats} pub={myPub} name={chats.memberName(myPub, call.g)} size={32} />
          <span class="pn">You</span>
          <span class="ps">
            {#if call.muted}<Icon name="mic-off" label="Muted" />{:else if gc.speaking}<Icon name="speaker" label="Speaking" />{/if}
          </span>
        </li>
        {#each gc.peers as p (p.pub)}
          <li class:speaking={p.speaking} class:wait={p.state !== 'connected'}>
            <Avatar {chats} pub={p.pub} name={who(p.pub)} size={32} />
            <span class="pn">{who(p.pub)}</span>
            <span class="ps">
              {#if p.state === 'connecting'}Connecting…{:else if p.state === 'reconnecting'}Reconnecting…{:else if p.muted}<Icon name="mic-off" label="Muted" />{:else if p.speaking}<Icon name="speaker" label="Speaking" />{/if}
            </span>
          </li>
        {/each}
        {#each away as pub (pub)}
          <li class="wait">
            <Avatar {chats} {pub} name={who(pub)} size={32} />
            <span class="pn">{who(pub)}</span>
            <span class="ps">{call.state === 'calling' ? 'Ringing…' : 'Not in the call'}</span>
          </li>
        {/each}
      </ul>
      <p class="small muted">{ipLine}</p>
      {#if gc.error}<p class="error" role="alert">{gc.error}</p>{/if}
      <div class="ctl">
        <button type="button" class="round" aria-pressed={call.muted} onclick={() => gc.toggleMute()}>
          <span class="disc"><Icon name={call.muted ? 'mic-off' : 'mic'} /></span>{call.muted ? 'Unmute' : 'Mute'}
        </button>
        {#if outs.length > 1}
          <button type="button" class="round" title={outs[outAt]?.label || undefined} onclick={nextOut}>
            <span class="disc"><Icon name="speaker" /></span>Speaker
          </button>
        {/if}
        <button type="button" class="round hang" onclick={() => gc.end()}>
          <span class="disc"><Icon name="phone-off" /></span>Leave
        </button>
      </div>
      {#if outs.length > 1 && outs[outAt]?.label}<p class="small muted out">{outs[outAt].label}</p>{/if}
    </div>
  </div>
{/if}

<style>
  audio {
    display: none;
  }
  /* Over everything, like the 1:1 call screen: a call can't be missed. */
  .callscreen {
    position: fixed;
    inset: 0;
    z-index: 60;
    display: grid;
    place-items: center;
    padding: max(16px, env(safe-area-inset-top)) 16px max(16px, env(safe-area-inset-bottom));
    background: color-mix(in srgb, var(--bg) 94%, transparent);
    overflow-y: auto;
  }
  .card {
    position: relative;
    width: min(420px, 100%);
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 8px;
    padding: 28px 20px 22px;
    text-align: center;
    border-radius: var(--radius-card);
    border: 1px solid var(--border);
    background: var(--panel);
  }
  .card.ring {
    border: 2px solid var(--green);
    background: color-mix(in srgb, var(--green) 14%, var(--panel));
  }
  .card p {
    margin: 0;
  }
  .fold {
    position: absolute;
    top: 8px;
    left: 8px;
  }
  .avatar {
    width: 72px;
    height: 72px;
    border-radius: 50%;
    display: grid;
    place-items: center;
    font-size: 1.8rem;
    color: var(--green);
    background: color-mix(in srgb, var(--green) 16%, transparent);
  }
  .ring .avatar {
    animation: pulse 1.2s ease-in-out infinite;
  }
  @keyframes pulse {
    50% {
      transform: scale(1.12);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .ring .avatar {
      animation: none;
    }
  }
  .who {
    max-width: 100%;
    font-size: 1.4rem;
    font-weight: 700;
    overflow-wrap: anywhere;
  }
  .what {
    font-size: 1.05rem;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
  }
  /* Who is in the call: one row each. Whoever speaks gets a green edge; whoever isn't connected is dimmed. */
  .people {
    width: 100%;
    margin: 8px 0 4px;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .people li {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 6px 10px;
    text-align: left;
    border-radius: 12px;
    border: 2px solid transparent;
    background: var(--panel-2);
  }
  .people li.speaking {
    border-color: var(--green);
  }
  .people li.wait {
    opacity: 0.6;
  }
  .pn {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-weight: 600;
  }
  .ps {
    flex-shrink: 0;
    font-size: 0.85rem;
    color: var(--muted);
  }
  .speaking .ps {
    color: var(--green);
  }
  .answer {
    width: 100%;
    display: flex;
    gap: 10px;
    margin-top: 14px;
  }
  .answer button {
    flex: 1;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    padding-block: 14px;
    font-size: 1.05rem;
    font-weight: 700;
  }
  .accept {
    background: var(--logo-green);
    color: #0b0d12;
    border-color: var(--logo-green);
  }
  .decline {
    background: var(--call-end, var(--danger));
    color: #fff;
    border-color: var(--call-end, var(--danger));
  }
  .ctl {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: 12px clamp(10px, 4vw, 22px);
    margin-top: 16px;
  }
  .round {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 6px;
    padding: 0;
    border: 0;
    background: none;
    color: var(--text);
    font-size: 0.8rem;
  }
  .disc {
    width: 58px;
    height: 58px;
    border-radius: 50%;
    display: grid;
    place-items: center;
    font-size: 1.3rem;
    background: var(--panel-2);
    border: 1px solid var(--border);
  }
  .round[aria-pressed='true'] .disc {
    background: var(--text);
    color: var(--bg);
  }
  .hang .disc {
    background: var(--call-end, var(--danger));
    border-color: var(--call-end, var(--danger));
    color: #fff;
  }
  .out {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  /* A running call, folded: a green bar above the app (the app makes room, see --callbar). */
  .callbar {
    position: fixed;
    top: env(safe-area-inset-top);
    left: 0;
    right: 0;
    height: 46px;
    z-index: 45;
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 0 10px;
    background: color-mix(in srgb, var(--green) 22%, var(--panel));
    border-bottom: 1px solid var(--green);
  }
  .callbar .open {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 4px;
    border: 0;
    background: none;
    color: var(--text);
    font-weight: 600;
    text-align: left;
  }
  .callbar .open :global(svg) {
    color: var(--green);
  }
  .nm {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .st {
    flex-shrink: 0;
    color: var(--muted);
    font-weight: 400;
    font-variant-numeric: tabular-nums;
  }
  .callbar .end {
    padding: 6px 14px;
    background: var(--call-end, var(--danger));
    border-color: var(--call-end, var(--danger));
    color: #fff;
  }
</style>
