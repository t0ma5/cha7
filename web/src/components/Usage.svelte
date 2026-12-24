<script lang="ts">
  // Settings › Admin › Usage today: Cloudflare's own numbers against the Free
  // plan's limits (shared/src/usage.ts; the registry asks Cloudflare).
  import { STORE_IDLE_DAYS, usageBytes, usageCount, usageLevel, usagePercentText, usageTurnedAway, type StoreMember, type UsageKey, type UsageLine, type UsageResponse } from '@cha7/shared';
  import { usageToday } from '../lib/api.ts';
  import type { Identity } from '../lib/identity.ts';

  let { me, nameOf }: { me: Identity; /** A member's name as the admin knows it. */ nameOf: (pub: string) => string } = $props();

  /** Every hour from 00:00 UTC up to the fetch, hours without rows as 0 (the answer leaves them out). */
  function allHours(hours: { at: number; written: number }[], at: number): { at: number; written: number }[] {
    const start = Math.floor(at / 86_400_000) * 86_400_000;
    const by = new Map(hours.map((h) => [h.at, h.written]));
    const out = [];
    for (let t = start; t <= at; t += 3_600_000) out.push({ at: t, written: by.get(t) ?? 0 });
    return out;
  }

  /** "09–10": an hour of the rows-written chart, in local time. */
  const hourText = (at: number) => {
    const h = (t: number) => String(new Date(t).getHours()).padStart(2, '0');
    return `${h(at)}–${h(at + 3_600_000)}`;
  };

  let usage = $state<UsageResponse | null>(null);
  let busy = $state(false);
  let error = $state('');

  const LABELS: Record<UsageKey, string> = {
    requests: 'Requests (Workers and Pages Functions)',
    doRequests: 'Durable Object requests',
    rowsRead: 'Database rows read',
    rowsWritten: 'Database rows written',
    duration: 'Durable Object duration (GB-s)',
    storedBytes: 'Stored data',
  };
  /** Duration with one decimal while it is small (a quiet day is a few GB-s of 13,000). */
  const show = (key: UsageKey, n: number) => (key === 'storedBytes' ? usageBytes(n) : key === 'duration' && n < 100 ? n.toFixed(1) : usageCount(n));
  /** A size on the stored-data lines: small ones in KB (a few messages would read "0.0 MB"). */
  const size = (n: number) => (n < 1_000_000 ? `${Math.max(1, Math.round(n / 1000))} KB` : usageBytes(n));
  /** "3 days ago", "5 hours ago", "a few minutes ago": how old the oldest stored thing is. */
  function ago(t: number, now: number): string {
    const h = Math.max(0, (now - t) / 3_600_000);
    if (h >= 48) return `${Math.floor(h / 24)} days ago`;
    if (h >= 2) return `${Math.floor(h)} hours ago`;
    return 'less than 2 hours ago';
  }

  /** "1 device away 9 days, 900 envelopes (1.2 MB), 12 files (38 MB)": what one member's inbox holds, and for which devices. */
  function waitText(m: StoreMember): string {
    return [
      m.idle ? `${usageCount(m.idle)} ${m.idle === 1 ? 'device' : 'devices'} away ${m.idleDays ? `${m.idle === 1 ? '' : 'up to '}${usageCount(m.idleDays)}` : `${STORE_IDLE_DAYS}+`} days` : '',
      m.msgs ? `${usageCount(m.msgs)} ${m.msgs === 1 ? 'envelope' : 'envelopes'} (${size(m.msgBytes)})` : '',
      m.files ? `${usageCount(m.files)} ${m.files === 1 ? 'file' : 'files'} (${size(m.fileBytes)})` : '',
    ]
      .filter(Boolean)
      .join(', ');
  }

  /** "2 h 45 min": how much of the UTC day the numbers cover. */
  function soFar(at: number): string {
    const min = Math.floor((at % 86_400_000) / 60_000);
    return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${min % 60} min`;
  }
  /** When the UTC day of these numbers began, in local time. */
  const dayStart = (at: number) =>
    new Date(Math.floor(at / 86_400_000) * 86_400_000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

  async function load(fresh = false) {
    busy = true;
    error = '';
    try {
      usage = await usageToday(me, fresh);
    } catch (err) {
      error = err instanceof Error ? err.message : 'Could not load the usage.';
    } finally {
      busy = false;
    }
  }
  void load();

  /** By member, most waiting first (an answer kept from before the list was reported has none). */
  const waiting = $derived(usage?.store?.members ?? []);
  const noNumbers = $derived(!!usage?.setup && usage.lines.every((l) => l.used === null));
  /** Requests cha7's Functions turned away before any inbox, when they are far too many (null: all normal, or not known). */
  const turnedAway = $derived(usage ? usageTurnedAway(usage.parts.own, usage.lines.find((l) => l.key === 'doRequests')?.used ?? null) : null);
  /**
   * cha7 runs as one Worker (no Pages project): its own count is that Worker's
   * requests. Otherwise a Pages project plus the Worker "cha7-inbox" (also for
   * an answer from a server that does not say yet).
   */
  const oneWorker = $derived(usage?.parts.mode === 'worker');
  const workerName = $derived(usage?.parts.workerName || 'cha7-inbox');
  const label = (key: UsageKey) => (key === 'requests' && oneWorker ? 'Worker requests' : LABELS[key]);
</script>

<section class="panel">
  <h2>Usage today</h2>
  {#snippet line(l: UsageLine)}
    <div class="head">
      <span>{label(l.key)}</span>
      <span class="nums">
        {#if l.used === null}
          no number / {show(l.key, l.limit)}
        {:else}
          {show(l.key, l.used)} / {show(l.key, l.limit)} ({usagePercentText(l.used, l.limit)}%)
        {/if}
      </span>
    </div>
    {#if l.used !== null}
      <progress max={l.limit} value={Math.min(l.used, l.limit)} aria-label={label(l.key)}></progress>
    {/if}
    {@const y = usage?.yesterday?.[l.key]}
    {#if y !== undefined}<p class="muted small yday">Yesterday, the whole day: {show(l.key, y)} ({usagePercentText(y, l.limit)}%)</p>{/if}
  {/snippet}
  {#if usage}
    {#if !usage.setup}
      <p class="small">
        Not set up. To see Cloudflare's numbers here, make an API token with the permission Account Analytics: Read and
        set two secrets on the Worker: <code>CF_ANALYTICS_TOKEN</code> (the token) and <code>CF_ACCOUNT_ID</code> (your
        account id).
      </p>
    {:else}
      <p class="small"><strong>Today so far: {soFar(usage.at)}</strong>, since 00:00 UTC ({dayStart(usage.at)} your time).</p>
      <p class="muted small">
        Cloudflare's numbers for the whole account, against the Free plan's limits a day. Other projects on the account
        count too. To compare with Cloudflare's dashboard, pick the same period there: it may show 24 hours or more.
      </p>
      {#if noNumbers}
        <p class="error small">Cloudflare gave no numbers. Check the token's permission and the account id.</p>
      {/if}
      <ul class="lines">
        <!-- Stored data comes last, after TURN, right above what the storage holds. -->
        {#each usage.lines.filter((x) => x.key !== 'storedBytes') as l (l.key)}
          {@const level = l.used === null ? 'ok' : usageLevel(l.used, l.limit)}
          <li class={level}>
            {@render line(l)}
            {#if l.key === 'requests' && (usage.parts.worker !== null || usage.parts.pages !== null)}
              <p class="muted small note">
                {#if oneWorker}
                  {#if usage.parts.own !== null}cha7's own Worker requests ({workerName}): {usageCount(usage.parts.own)}.{/if}
                  {#if usage.parts.pages}Pages Functions of other projects: {usageCount(usage.parts.pages)}.{/if}
                {:else}
                  {#if usage.parts.pages !== null}Pages Functions, all projects: {usageCount(usage.parts.pages)}.{/if}
                  {#if usage.parts.own !== null}cha7's own Pages Functions: {usageCount(usage.parts.own)}.{/if}
                  {#if usage.parts.worker !== null}The Worker {workerName}: {usageCount(usage.parts.worker)}.{/if}
                {/if}
              </p>
              {#if usage.parts.scripts.length}
                <div class="busiest">
                  <p class="muted small">{oneWorker ? 'Busiest Workers today' : 'Busiest Pages projects today'}</p>
                  <ul>
                    {#each usage.parts.scripts as s (s.name)}
                      <li>
                        <code>{s.name}</code>
                        {#if s.name === usage.parts.ownScript}<span class="own">cha7</span>{/if}
                        <span class="n">{usageCount(s.requests)}</span>
                      </li>
                    {/each}
                  </ul>
                  {#if usage.parts.own === null}
                    <p class="muted small">
                      {#if oneWorker}
                        No number today for the Worker <code>{workerName}</code>. If cha7 runs under another name, set the
                        Worker variable <code>WORKER_NAME</code> to its name from this list.
                      {:else}
                        To see cha7's own count, and a warning when something retries in a loop, set the Worker variable
                        <code>CF_PAGES_SCRIPT</code> to cha7's name from this list.
                      {/if}
                    </p>
                  {/if}
                </div>
              {/if}
              {#if turnedAway !== null}
                <p class="error small note" role="alert">
                  Something is retrying in a loop: {usageCount(turnedAway)} requests were turned away today before reaching an
                  inbox.
                </p>
              {/if}
            {:else if l.key === 'rowsWritten' && usage.rows}
              {@const r = usage.rows}
              {@const top = Math.max(1, ...r.hours.map((x) => x.written))}
              {@const peak = r.hours.reduce<{ at: number; written: number } | null>((a, x) => (!a || x.written > a.written ? x : a), null)}
              <div class="busiest">
                <p class="muted small">
                  {[`Registry ${usageCount(r.registry)}`, `inboxes ${usageCount(r.inboxes)}`, r.other ? `other ${usageCount(r.other)}` : ''].filter(Boolean).join(' · ')}
                </p>
                {#if r.busiest.length}
                  <ul>
                    {#each r.busiest as b (b.pub)}
                      <li><span class="who">{nameOf(b.pub)}</span><span class="n">{usageCount(b.written)}</span></li>
                    {/each}
                  </ul>
                {/if}
                {#if r.hours.length}
                  <div class="hours" role="img" aria-label="Rows written per hour today">
                    {#each allHours(r.hours, usage.at) as h (h.at)}
                      <span style:height="{h.written ? Math.max(4, (h.written / top) * 100) : 1}%" title="{hourText(h.at)}: {usageCount(h.written)}"></span>
                    {/each}
                  </div>
                  {@const span = allHours(r.hours, usage.at)}
                  <div class="axis muted small" style:--bars={span.length}><span>{hourText(span[0].at).slice(0, 2)}:00</span><span>{hourText(span[span.length - 1].at).slice(-2)}:00</span></div>
                  {#if peak}<p class="muted small">Busiest hour {hourText(peak.at)} (your time): {usageCount(peak.written)} rows.</p>{/if}
                {/if}
                {#if r.other}
                  <p class="muted small">Other: Durable Objects that are neither, such as the inbox of a removed member.</p>
                {/if}
              </div>
            {:else if l.key === 'doRequests' && l.used !== null}
              <p class="muted small note">
                This counts every incoming WebSocket message. The limit counts 20 of them as one, so the real figure can
                be lower.
              </p>
            {/if}
          </li>
        {/each}
      </ul>
      {@const t = usage.turn}
      {@const turnLevel = t.used === null ? 'ok' : usageLevel(t.used, t.limit)}
      <ul class="lines">
        <li class={turnLevel}>
          <div class="head">
            <span>TURN data this month</span>
            <span class="nums">
              {#if t.used === null}
                no number / {usageBytes(t.limit)}
              {:else}
                {usageBytes(t.used)} / {usageBytes(t.limit)} ({usagePercentText(t.used, t.limit)}%)
              {/if}
            </span>
          </div>
          {#if t.used !== null}
            <progress max={t.limit} value={Math.min(t.used, t.limit)} aria-label="TURN data this month"></progress>
          {/if}
          <p class="muted small note">
            Calls & P2P chats that go through the relay, since the 1st of the month (UTC), against Cloudflare's free
            1,000GB/month (shared with its SFU). This number is approximate.
          </p>
          {#if turnLevel === 'full'}
            <p class="error small note" role="alert">
              The allowance is used up: video in calls is off on relayed paths until next month. Voice, and video on
              direct calls, go on.
            </p>
          {/if}
        </li>
        {#each usage.lines.filter((x) => x.key === 'storedBytes') as l (l.key)}
          <li class={l.used === null ? 'ok' : usageLevel(l.used, l.limit)}>{@render line(l)}</li>
        {/each}
      </ul>
    {/if}
    {#if usage.store}
      {@const s = usage.store}
      <div class="store">
        <p class="small"><strong>{usageBytes(s.db)}</strong> in its databases.</p>
        {#if s.msgs || s.files}
          <p class="small">
            Waiting for a device: {[
              s.files ? `${usageCount(s.files)} ${s.files === 1 ? 'file' : 'files'} (${size(s.fileBytes)})` : '',
              s.msgs ? `${usageCount(s.msgs)} ${s.msgs === 1 ? 'envelope' : 'envelopes'} (${size(s.msgBytes)})` : '',
            ]
              .filter(Boolean)
              .join(' and ')}{#if s.oldest}, the oldest from {ago(s.oldest, usage.at)}{/if}.{#if s.idle}{' '}{usageCount(s.idle)}
              {s.idle === 1 ? 'device has' : 'devices have'} not been online for {STORE_IDLE_DAYS}+ days.{/if}
          </p>
        {/if}
        {#if waiting.length}
          <!-- Whose devices it waits for: so the admin can ask them to open the app, or to forget an old device. -->
          <ul class="who-waits">
            {#each waiting as m (m.pub)}
              <li class="small"><span class="who">{nameOf(m.pub)}</span>: {waitText(m)}</li>
            {/each}
          </ul>
          {#if s.more}<p class="muted small">And {usageCount(s.more)} more {s.more === 1 ? 'member' : 'members'} with less.</p>{/if}
        {/if}
        {#if s.msgs || s.files}
          <p class="muted small">
            Envelopes: messages, receipts, reactions, edits, copies for other devices. Each waits until every linked
            device of its owner has it, so a device that never comes back (cleared browser data, an old phone) keeps
            all of it here, until its owner forgets it in Settings › Devices, or the server forgets it after
            {usage.own.deviceForgetDays ? `${usage.own.deviceForgetDays} days` : 'the days set below'} (Server settings, below).
          </p>
        {:else}
          <p class="muted small">
            Nothing is waiting: every device has everything.{#if waiting.length}{' '}A device away is forgotten after
              {usage.own.deviceForgetDays ? `${usage.own.deviceForgetDays} days` : 'the days set below'}, or sooner by its
              owner in Settings › Devices.{/if}
          </p>
        {/if}
        {#if s.answered < s.asked || s.asked < usage.own.members}
          <p class="muted small">
            {#if s.asked < usage.own.members}Counted from the first {usageCount(s.asked)} inboxes.{/if}
            {#if s.answered < s.asked}{usageCount(s.asked - s.answered)} didn't answer.{/if}
          </p>
        {/if}
      </div>
    {/if}
    <p class="muted small">
      This server: {usageCount(usage.own.members)}
      {usage.own.members === 1 ? 'member' : 'members'}. The registry read {usageCount(usage.own.registryReads)} of its
      {usageCount(usage.own.registryReadLimit)} rows today; each inbox may read {usageCount(usage.own.inboxReadLimit)}.
    </p>
    <p class="muted small">
      Fetched {new Date(usage.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })}.{#if usage.setup}{' '}Cloudflare's numbers can be a few minutes behind.{/if}
    </p>
  {:else if !error}
    <p class="muted small">Loading…</p>
  {/if}
  <button type="button" class="ghost" onclick={() => load(true)} disabled={busy}>{busy ? 'Loading…' : 'Refresh'}</button>
  {#if error}<p class="error small">{error}</p>{/if}
</section>

<style>
  .lines {
    list-style: none;
    margin: 0.5rem 0;
    padding: 0;
    display: grid;
    gap: 0.75rem;
  }
  .head {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    gap: 0.1rem 0.75rem;
    font-size: 0.9rem;
  }
  .nums {
    font-variant-numeric: tabular-nums;
    color: var(--muted);
  }
  .attn .nums {
    color: var(--attn);
  }
  .full .nums {
    color: var(--danger);
  }
  .note {
    margin: 0.25rem 0 0;
  }
  .yday {
    margin: 0.3rem 0 0;
  }
  /* What cha7 stores: a framed block, as the busiest projects are. */
  .store {
    margin: 0.5rem 0;
    padding: 0.5rem 0.75rem;
    border: 1px solid var(--border);
    border-radius: 10px;
  }
  .store p {
    margin: 0.2rem 0;
  }
  /* Whose devices the data waits for: one line per member. */
  .who-waits {
    list-style: none;
    margin: 0.3rem 0;
    padding: 0;
  }
  .who-waits li {
    padding: 0.1rem 0;
    overflow-wrap: anywhere;
  }
  .who-waits .who {
    font-weight: 600;
  }
  /* The busiest Pages projects: one row each, the name (long, it may wrap) and its count at the end. */
  .busiest {
    margin-top: 0.5rem;
    padding: 0.5rem 0.75rem;
    border: 1px solid var(--border);
    border-radius: 10px;
  }
  .busiest p {
    margin: 0;
  }
  .busiest ul {
    list-style: none;
    margin: 0.35rem 0;
    padding: 0;
  }
  .busiest li {
    display: flex;
    align-items: baseline;
    gap: 0.5rem;
    padding: 0.2rem 0;
    font-size: 0.85rem;
  }
  .busiest li code {
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .busiest .who {
    min-width: 0;
    overflow-wrap: anywhere;
  }
  /* Rows written per hour today: one thin bar per hour, oldest left. */
  .hours {
    display: flex;
    align-items: flex-end;
    gap: 2px;
    height: 40px;
    margin: 0.4rem 0 0.25rem;
  }
  .hours span {
    flex: 1;
    max-width: 14px;
    background: var(--accent);
    border-radius: 2px 2px 0 0;
  }
  /* Under the bars: when the first starts and the last ends, local time; as wide as the bars (14 px + 2 px gap each). */
  .axis {
    display: flex;
    justify-content: space-between;
    max-width: calc(var(--bars, 24) * 16px);
  }
  .busiest .own {
    font-size: 0.75rem;
    color: var(--green);
  }
  .busiest .n {
    margin-left: auto;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  /* The bar: a plain <progress>, coloured by the line's level. */
  progress {
    appearance: none;
    -webkit-appearance: none;
    display: block;
    width: 100%;
    height: 0.4rem;
    margin-top: 0.3rem;
    border: 0;
    border-radius: 0.2rem;
    overflow: hidden;
    background: var(--panel-2);
    color: var(--accent);
  }
  progress::-webkit-progress-bar {
    background: var(--panel-2);
  }
  progress::-webkit-progress-value {
    background: var(--accent);
  }
  progress::-moz-progress-bar {
    background: var(--accent);
  }
  .attn progress::-webkit-progress-value {
    background: var(--attn);
  }
  .attn progress::-moz-progress-bar {
    background: var(--attn);
  }
  .full progress::-webkit-progress-value {
    background: var(--danger);
  }
  .full progress::-moz-progress-bar {
    background: var(--danger);
  }
</style>
