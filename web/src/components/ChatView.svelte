<script lang="ts">
  import { tick } from 'svelte';
  import { MAX_MEDIA_BYTES } from '@cha7/shared';
  import { displayName, preview, type Attachment, type Chats } from '../lib/chats.svelte.ts';
  import { safetyNumber } from '../lib/safety.ts';
  import type { Message } from '../lib/db.ts';
  import { fmtDur, isImageFile, normalizeAudioMime, prepareAudio, prepareImage } from '../lib/media.ts';
  import { VoiceRecorder, recordingSupported } from '../lib/recorder.ts';
  import MediaView from './MediaView.svelte';
  import Icon from './Icon.svelte';
  import ImageViewer from './ImageViewer.svelte';
  import type { Quote } from '@cha7/shared';

  let { chats, myPub, onBack }: { chats: Chats; myPub: string; onBack: () => void } = $props();

  const c = $derived(chats.activeContact);
  let draft = $state('');
  let error = $state('');
  let info = $state(false);
  let alias = $state('');
  let safety = $state('');
  let confirmDelete = $state(false);
  let log: HTMLOListElement | undefined = $state();
  let box: HTMLTextAreaElement | undefined = $state();
  let fileInput: HTMLInputElement | undefined = $state();
  /** Only follow new messages if the user is already near the bottom. */
  let stick = true;

  // Composer modes
  let replyTo = $state<Quote | null>(null);
  let editing = $state<Message | null>(null);
  let menuFor = $state<string | null>(null);
  let confirmAll = $state<string | null>(null);

  // Attachment preview
  let pending = $state<{ a: Attachment; url: string } | null>(null);
  let caption = $state('');
  let preparing = $state(false);
  let dragging = $state(false);

  // Voice recording
  let rec: VoiceRecorder | null = null;
  let recording = $state(false);
  let recSeconds = $state(0);
  let recTimer: ReturnType<typeof setInterval> | null = null;

  // Full-screen photo
  let viewer = $state<{ url: string; mime: string } | null>(null);
  let flashId = $state<string | null>(null);

  const time = (ts: number) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const day = (ts: number) => {
    const d = new Date(ts);
    const now = new Date();
    const y = new Date(now);
    y.setDate(now.getDate() - 1);
    if (d.toDateString() === now.toDateString()) return 'Today';
    if (d.toDateString() === y.toDateString()) return 'Yesterday';
    return d.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short', year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric' });
  };
  const newDay = (i: number) =>
    i === 0 || new Date(chats.messages[i - 1].ts).toDateString() !== new Date(chats.messages[i].ts).toDateString();

  const label = (st: string) =>
    st === 'sending'
      ? chats.status === 'online' ? 'Sending' : 'Waiting for connection'
      : ({ sent: 'Sent', delivered: 'Delivered', read: 'Read' } as Record<string, string>)[st] ?? '';
  const authorName = (q: Quote) => (q.author === myPub ? 'You' : c ? displayName(c) : '');

  $effect(() => {
    void chats.messages.length;
    if (stick) tick().then(() => log?.scrollTo({ top: log.scrollHeight }));
  });

  $effect(() => {
    void chats.active;
    stick = true;
  });

  function onScroll() {
    if (log) stick = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  }

  $effect(() => {
    void draft;
    if (!box) return;
    box.style.height = 'auto';
    box.style.height = `${box.scrollHeight + 2}px`;
  });

  $effect(() => {
    if (info && c) {
      alias = c.alias;
      safetyNumber(myPub, c.pub).then((s) => (safety = s));
    }
  });

  function onKeyWindow(e: KeyboardEvent) {
    if (e.key !== 'Escape') return;
    if (viewer) viewer = null;
    else if (menuFor) menuFor = null;
    else if (pending) cancelPending();
    else if (editing) cancelEdit();
    else if (replyTo) replyTo = null;
    else if (!info) onBack();
  }

  const fail = (err: unknown, fallback: string) => (error = err instanceof Error ? err.message : fallback);

  // ---------- Sending ----------

  async function send(e: SubmitEvent) {
    e.preventDefault();
    if (!c) return;
    error = '';
    chats.error = '';
    stick = true;
    if (editing) {
      const m = editing;
      try {
        await chats.edit(m, draft);
        cancelEdit();
      } catch (err) {
        fail(err, 'Edit failed.');
      }
      return;
    }
    if (!draft.trim()) return;
    const text = draft;
    // Snapshot: a live $state proxy cannot be stored in IndexedDB.
    const reply = replyTo ? $state.snapshot(replyTo) : undefined;
    draft = '';
    replyTo = null;
    try {
      await chats.send(c.pub, text, reply);
    } catch (err) {
      fail(err, 'Send failed.');
    }
  }

  async function retry(m: Message) {
    error = '';
    chats.error = '';
    try {
      await chats.retry(m);
    } catch (err) {
      fail(err, 'Send failed.');
    }
  }

  function onKey(e: KeyboardEvent) {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      (e.currentTarget as HTMLTextAreaElement).form?.requestSubmit();
    }
  }

  // ---------- Message menu ----------

  function startReply(m: Message) {
    menuFor = null;
    cancelEdit();
    replyTo = chats.quoteOf(m);
    box?.focus();
  }

  function startEdit(m: Message) {
    menuFor = null;
    replyTo = null;
    editing = m;
    draft = m.text;
    box?.focus();
  }

  function cancelEdit() {
    if (editing) draft = '';
    editing = null;
  }

  async function copy(m: Message) {
    menuFor = null;
    try {
      await navigator.clipboard.writeText(m.text);
    } catch {
      error = 'Copy failed.';
    }
  }

  async function delForMe(m: Message) {
    menuFor = null;
    await chats.deleteForMe(m);
  }

  async function delForAll(m: Message) {
    menuFor = null;
    confirmAll = null;
    try {
      await chats.deleteForEveryone(m);
    } catch (err) {
      fail(err, 'Delete failed.');
    }
  }

  async function jumpTo(id: string) {
    const el = log?.querySelector(`[data-id="${CSS.escape(id)}"]`);
    if (!el) {
      error = 'That message is no longer here.';
      return;
    }
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    flashId = id;
    setTimeout(() => (flashId = null), 1200);
  }

  // ---------- Attachments ----------

  async function takeFile(f: File) {
    error = '';
    preparing = true;
    try {
      let a: Attachment;
      if (isImageFile(f)) {
        const p = await prepareImage(f);
        a = { kind: 'image', data: p.data, mime: p.mime, w: p.w, h: p.h, thumb: p.thumb };
      } else if (normalizeAudioMime(f.type)) {
        if (f.size > MAX_MEDIA_BYTES) throw new Error('Audio is over 10 MB.');
        const p = await prepareAudio(f, f.name.slice(0, 120));
        a = { kind: 'audio', data: p.data, mime: p.mime, dur: p.dur, fname: p.fname };
      } else {
        throw new Error('Only photos and audio files can be sent.');
      }
      cancelPending();
      pending = { a, url: URL.createObjectURL(a.data) };
      caption = editing ? '' : draft;
      if (!editing) draft = '';
    } catch (err) {
      fail(err, "Can't use that file.");
    } finally {
      preparing = false;
    }
  }

  function cancelPending() {
    if (pending) URL.revokeObjectURL(pending.url);
    pending = null;
    caption = '';
  }

  async function sendPending() {
    if (!pending || !c) return;
    const { a } = pending;
    // Snapshot: a live $state proxy cannot be stored in IndexedDB.
    const reply = replyTo ? $state.snapshot(replyTo) : undefined;
    const cap = caption;
    cancelPending();
    replyTo = null;
    stick = true;
    try {
      await chats.sendMedia(c.pub, a, cap, reply);
    } catch (err) {
      fail(err, 'Send failed.');
    }
  }

  function onPaste(e: ClipboardEvent) {
    const f = [...(e.clipboardData?.files ?? [])][0];
    if (f) {
      e.preventDefault();
      void takeFile(f);
    }
  }

  function onDrop(e: DragEvent) {
    e.preventDefault();
    dragging = false;
    const f = e.dataTransfer?.files?.[0];
    if (f && c?.status !== 'blocked') void takeFile(f);
  }

  function onDragOver(e: DragEvent) {
    if ([...(e.dataTransfer?.types ?? [])].includes('Files')) {
      e.preventDefault();
      dragging = true;
    }
  }

  // ---------- Voice notes ----------

  async function startRecording() {
    error = '';
    rec = new VoiceRecorder();
    rec.onAutoStop = () => void stopRecording(true);
    try {
      await rec.start();
    } catch (err) {
      rec = null;
      fail(err, 'Recording failed.');
      return;
    }
    recording = true;
    recSeconds = 0;
    recTimer = setInterval(() => (recSeconds = rec?.seconds ?? 0), 250);
  }

  async function stopRecording(send: boolean) {
    if (recTimer) clearInterval(recTimer);
    recTimer = null;
    recording = false;
    const r = rec;
    rec = null;
    if (!r) return;
    if (!send) {
      r.cancel();
      return;
    }
    const out = await r.stop();
    if (!out || !c) {
      error = 'Nothing was recorded.';
      return;
    }
    if (out.dur < 1) return; // accidental tap
    // Snapshot: a live $state proxy cannot be stored in IndexedDB.
    const reply = replyTo ? $state.snapshot(replyTo) : undefined;
    replyTo = null;
    stick = true;
    try {
      await chats.sendMedia(c.pub, { kind: 'audio', data: out.data, mime: out.mime, dur: out.dur }, '', reply);
    } catch (err) {
      fail(err, 'Send failed.');
    }
  }
</script>

<svelte:window onkeydown={onKeyWindow} />

{#if c}
  <section class="chat" ondragover={onDragOver} ondragleave={() => (dragging = false)} ondrop={onDrop} aria-label="Chat">
    {#if dragging}<div class="drop">Drop a photo or audio file to send</div>{/if}

    <header>
      <button type="button" class="icon-btn" onclick={onBack} aria-label="Back to chats"><Icon name="back" /></button>
      <div class="title">
        <div class="name">{displayName(c)}</div>
        <div class="sub"><Icon name="lock" /> encrypted</div>
        {#if c.alias && c.name && c.alias !== c.name}<div class="sub">calls themselves “{c.name}”</div>{/if}
      </div>
      <button type="button" class="icon-btn" aria-label="Chat info and safety number" aria-pressed={info} onclick={() => (info = !info)}><Icon name="fingerprint" /></button>
    </header>

    {#if info}
      <div class="panel">
        <label for="alias">Name on this device</label>
        <div class="row">
          <input id="alias" bind:value={alias} maxlength="64" placeholder={c.name || 'Name'} />
          <button type="button" onclick={() => chats.rename(c.pub, alias)}>Save</button>
        </div>
        <span class="label">Safety number</span>
        <code class="safety">{safety}</code>
        <p class="muted small">
          Ask {displayName(c)} to open this screen. If both numbers match, nobody swapped your contact links.
        </p>
        <div class="row">
          {#if c.status === 'blocked'}
            <button type="button" class="ghost" onclick={() => chats.unblock(c.pub)}>Unblock</button>
          {:else}
            <button type="button" class="ghost danger" onclick={() => chats.block(c.pub)}>Block</button>
          {/if}
          {#if confirmDelete}
            <button type="button" class="ghost danger" onclick={() => chats.remove(c.pub).then(onBack)}>
              Yes, delete chat
            </button>
            <button type="button" class="ghost" onclick={() => (confirmDelete = false)}>Keep</button>
          {:else}
            <button type="button" class="ghost danger" onclick={() => (confirmDelete = true)}>Delete chat</button>
          {/if}
        </div>
        <p class="muted small">Deleting removes the history on this device only. It can't be undone.</p>
      </div>
    {/if}

    {#if c.status === 'request'}
      <div class="note">
        <span>Not in your contacts.</span>
        <button type="button" onclick={() => chats.accept(c.pub)}>Accept</button>
        <button type="button" class="ghost danger" onclick={() => chats.block(c.pub)}>Block</button>
      </div>
    {:else if c.status === 'blocked'}
      <div class="note">
        <span>Blocked. Their messages are dropped.</span>
        <button type="button" class="ghost" onclick={() => chats.unblock(c.pub)}>Unblock</button>
      </div>
    {/if}

    <ol class="log" bind:this={log} onscroll={onScroll}>
      {#each chats.messages as m, i (m.id)}
        {#if newDay(i)}<li class="day"><span>{day(m.ts)}</span></li>{/if}
        <li class:out={m.out} data-id={m.id}>
          <!-- Long-press (touch) or right-click opens the message menu. -->
          <div
            class="bubble"
            class:flash={flashId === m.id}
            class:deleted={m.deleted}
            role="group"
            oncontextmenu={(e) => {
              e.preventDefault();
              menuFor = m.id;
              confirmAll = null;
            }}>
            {#if m.deleted}
              <div class="text gone"><Icon name="ban" /> {m.out ? 'You deleted this message' : 'This message was deleted'}</div>
            {:else}
              {#if m.reply}
                <button type="button" class="quote" onclick={() => jumpTo(m.reply!.id)}>
                  <span class="qname">{authorName(m.reply)}</span>
                  <span class="qtext">{m.reply.snippet}</span>
                </button>
              {/if}
              {#if m.media}<MediaView {chats} {m} onOpenImage={(url, mime) => (viewer = { url, mime })} />{/if}
              {#if m.text}<div class="text">{m.text}</div>{/if}
            {/if}
            <div class="time">
              {#if m.edited && !m.deleted}<span class="edited">edited</span>{/if}
              {time(m.ts)}
              {#if m.out && !m.deleted}
                {#if m.status === 'failed'}
                  <button type="button" class="link retry" onclick={() => retry(m)}><Icon name="warn" /> Not sent · retry</button>
                {:else if m.status === 'sending'}
                  <span class="tick" title={label(m.status)}><Icon name="clock" label={label(m.status)} /></span>
                {:else}
                  <span class="tick" class:read={m.status === 'read'} title={label(m.status)}>
                    <Icon name={m.status === 'sent' ? 'check' : 'check-double'} label={label(m.status)} />
                  </span>
                {/if}
              {/if}
              <button
                type="button"
                class="more"
                aria-label="Message options"
                aria-expanded={menuFor === m.id}
                onclick={() => ((menuFor = menuFor === m.id ? null : m.id), (confirmAll = null))}><Icon name="more" /></button>
            </div>
            {#if menuFor === m.id}
              <div class="menu" role="menu">
                {#if !m.deleted && c.status !== 'blocked'}
                  <button type="button" role="menuitem" onclick={() => startReply(m)}><Icon name="reply" /> Reply</button>
                {/if}
                {#if !m.deleted && m.text}
                  <button type="button" role="menuitem" onclick={() => copy(m)}><Icon name="copy" /> Copy text</button>
                {/if}
                {#if chats.canEdit(m) && c.status !== 'blocked'}
                  <button type="button" role="menuitem" onclick={() => startEdit(m)}><Icon name="edit" /> Edit</button>
                {/if}
                <button type="button" role="menuitem" class="danger" onclick={() => delForMe(m)}><Icon name="trash" /> Delete for me</button>
                {#if chats.canDeleteForAll(m)}
                  {#if confirmAll === m.id}
                    <button type="button" role="menuitem" class="danger" onclick={() => delForAll(m)}>Yes, delete for everyone</button>
                    <span class="muted small hint">Their app hides it. If they already saw it or saved a copy, that can't be undone.</span>
                  {:else}
                    <button type="button" role="menuitem" class="danger" onclick={() => (confirmAll = m.id)}><Icon name="trash" /> Delete for everyone</button>
                  {/if}
                {/if}
              </div>
            {/if}
          </div>
        </li>
      {:else}
        <li class="empty">Say hi to {displayName(c)}.</li>
      {/each}
    </ol>

    {#if error || chats.error}<p class="error" role="alert">{error || chats.error}</p>{/if}
    {#if chats.status !== 'online' && chats.queued}
      <p class="note" role="status"><span>Offline · {chats.queued} waiting to send</span></p>
    {/if}

    {#if pending}
      <div class="panel preview">
        {#if pending.a.kind === 'image'}
          <img src={pending.url} alt="Preview" />
        {:else}
          <audio controls src={pending.url}></audio>
          <span class="muted small">{pending.a.fname ?? 'Voice message'}{pending.a.dur ? ` · ${fmtDur(pending.a.dur)}` : ''}</span>
        {/if}
        <input bind:value={caption} placeholder="Add a caption" maxlength="1000" aria-label="Caption" />
        <div class="row">
          <button type="button" onclick={sendPending}>Send</button>
          <button type="button" class="ghost" onclick={cancelPending}>Cancel</button>
        </div>
      </div>
    {/if}

    {#if replyTo}
      <div class="bar">
        <div class="quote static">
          <span class="qname">Replying to {authorName(replyTo)}</span>
          <span class="qtext">{replyTo.snippet}</span>
        </div>
        <button type="button" class="icon-btn" aria-label="Cancel reply" onclick={() => (replyTo = null)}><Icon name="close" /></button>
      </div>
    {:else if editing}
      <div class="bar">
        <div class="quote static">
          <span class="qname">Editing</span>
          <span class="qtext">{preview(editing)}</span>
        </div>
        <button type="button" class="icon-btn" aria-label="Cancel edit" onclick={cancelEdit}><Icon name="close" /></button>
      </div>
    {/if}

    {#if recording}
      <div class="composer rec" role="status">
        <span class="dot-rec" aria-hidden="true"></span>
        <span class="rectime">Recording {fmtDur(recSeconds)}</span>
        <button type="button" class="icon-btn" aria-label="Cancel recording" onclick={() => stopRecording(false)}><Icon name="trash" /></button>
        <button type="button" class="icon-btn solid" aria-label="Send voice message" onclick={() => stopRecording(true)}><Icon name="send" /></button>
      </div>
    {:else}
      <form class="composer" onsubmit={send}>
        {#if !editing}
          <input
            bind:this={fileInput}
            type="file"
            accept="image/*,audio/*"
            hidden
            onchange={(e) => {
              const f = e.currentTarget.files?.[0];
              e.currentTarget.value = '';
              if (f) void takeFile(f);
            }}
          />
          <button
            type="button"
            class="icon-btn"
            aria-label="Attach photo or audio"
            disabled={c.status === 'blocked' || preparing}
            onclick={() => fileInput?.click()}>{#if preparing}…{:else}<Icon name="attach" />{/if}</button>
        {/if}
        <textarea
          bind:this={box}
          bind:value={draft}
          rows="1"
          placeholder={c.status === 'blocked' ? 'Unblock to send messages' : editing ? 'Edit message' : 'Message'}
          onkeydown={onKey}
          onpaste={onPaste}
          aria-label="Message"
          disabled={c.status === 'blocked'}
        ></textarea>
        {#if !editing && !draft.trim() && recordingSupported()}
          <button type="button" class="icon-btn solid" aria-label="Record voice message" disabled={c.status === 'blocked'} onclick={startRecording}><Icon name="mic" /></button>
        {:else}
          <button
            type="submit"
            class="icon-btn solid"
            aria-label={editing ? 'Save edit' : 'Send'}
            disabled={c.status === 'blocked' || (!editing && draft.trim() === '')}><Icon name={editing ? 'check' : 'send'} /></button>
        {/if}
      </form>
    {/if}
  </section>
{/if}

{#if viewer}
  <ImageViewer url={viewer.url} mime={viewer.mime} onClose={() => (viewer = null)} />
{/if}

<style>
  .chat {
    display: flex;
    flex-direction: column;
    gap: 10px;
    flex: 1;
    min-height: 0;
    position: relative;
  }
  .drop {
    position: absolute;
    inset: 0;
    z-index: 5;
    display: grid;
    place-items: center;
    border: 2px dashed var(--accent);
    border-radius: var(--radius);
    background: color-mix(in srgb, var(--bg) 85%, transparent);
    color: var(--accent);
    font-weight: 600;
    pointer-events: none;
  }
  header {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .title {
    flex: 1;
    min-width: 0;
  }
  .name {
    font-weight: 700;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .sub {
    font-size: 0.72rem;
    color: var(--muted);
  }
  .row {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
    align-items: center;
  }
  .label {
    font-size: 0.85rem;
    color: var(--muted);
  }
  .safety {
    font-size: 1rem;
    letter-spacing: 0.05em;
    word-spacing: 0.3em;
    line-height: 1.7;
  }
  .danger {
    color: var(--danger) !important;
  }
  .log {
    flex: 1;
    min-height: 120px;
    overflow-y: auto;
    list-style: none;
    margin: 0;
    padding: 4px 0;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .log li {
    display: flex;
  }
  .log li.out {
    justify-content: flex-end;
  }
  .bubble {
    position: relative;
    max-width: 85%;
    background: var(--in);
    border-radius: var(--radius);
    padding: 6px 10px;
    display: flex;
    flex-direction: column;
    gap: 4px;
    transition: box-shadow 0.3s;
  }
  .out .bubble {
    background: var(--out);
  }
  .bubble.flash {
    box-shadow: 0 0 0 2px var(--accent);
  }
  .text {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .gone {
    font-style: italic;
    font-size: 0.8rem;
    color: var(--muted);
  }

  .quote {
    display: flex;
    flex-direction: column;
    text-align: left;
    gap: 1px;
    background: rgba(0, 0, 0, 0.22);
    border-left: 3px solid var(--accent);
    border-radius: 6px;
    padding: 4px 8px;
    color: var(--text);
    font-weight: 400;
    min-width: 0;
    width: 100%;
  }
  .quote.static {
    background: var(--panel-2);
  }
  .qname {
    font-size: 0.75rem;
    font-weight: 600;
    color: var(--accent);
  }
  .qtext {
    font-size: 0.85rem;
    color: var(--muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .time {
    font-size: 0.7rem;
    color: var(--muted);
    display: flex;
    gap: 6px;
    justify-content: flex-end;
    align-items: center;
  }
  .edited {
    font-style: italic;
  }
  .tick {
    display: inline-flex;
  }
  .menu button {
    display: flex;
    gap: 8px;
    align-items: center;
  }
  .tick.read {
    color: #6fd3ff;
  }
  .retry {
    font-size: 0.7rem;
    color: var(--danger);
    padding: 0;
  }
  .more {
    background: none;
    color: var(--muted);
    padding: 0 4px;
    font-size: 0.9rem;
    line-height: 1;
  }
  .menu {
    display: flex;
    flex-direction: column;
    align-items: stretch;
    gap: 2px;
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 4px;
    margin-top: 2px;
  }
  .menu button {
    background: none;
    color: var(--text);
    text-align: left;
    font-weight: 500;
    font-size: 0.9rem;
    padding: 6px 8px;
  }
  .menu button:hover {
    background: var(--panel-2);
  }
  .hint {
    padding: 2px 8px 4px;
    max-width: 240px;
  }
  .empty {
    color: var(--muted);
    justify-content: center;
    padding: 24px 0;
  }
  .day {
    justify-content: center;
    margin: 6px 0;
  }
  .day span {
    font-size: 0.75rem;
    color: var(--muted);
    background: var(--panel);
    border-radius: 999px;
    padding: 2px 10px;
  }
  .preview img {
    max-width: 100%;
    max-height: 40vh;
    object-fit: contain;
    border-radius: 8px;
    align-self: center;
  }
  .preview audio {
    width: 100%;
  }
  .bar {
    display: flex;
    gap: 8px;
    align-items: center;
  }
  .composer {
    display: flex;
    gap: 6px;
    align-items: flex-end;
  }
  .composer textarea {
    border-radius: 20px;
    padding: 8px 14px;
  }
  .composer.rec {
    align-items: center;
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 6px 10px;
  }
  .rectime {
    flex: 1;
    font-variant-numeric: tabular-nums;
  }
  .dot-rec {
    width: 10px;
    height: 10px;
    border-radius: 50%;
    background: var(--danger);
    animation: blink 1s infinite;
  }
  @keyframes blink {
    50% {
      opacity: 0.2;
    }
  }
  textarea {
    resize: none;
    max-height: 160px;
  }
</style>
