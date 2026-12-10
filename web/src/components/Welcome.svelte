<script lang="ts">
  import { DEVICE_NAMES_KEY, cleanName, parseFragment, type FragmentAction } from '@cha7/shared';
  import { isInstalled, isIOS } from '../lib/pwa.ts';
  import { join } from '../lib/api.ts';
  import { pendingSeed, saveIdentity, type Identity } from '../lib/identity.ts';
  import { restoreBackup } from '../lib/backup.ts';
  import { kvSet, markSeen, putContact, putMessage } from '../lib/db.ts';
  import { fetchLink, forgetLink } from '../lib/link.ts';
  import { saveChain } from '../lib/keys.ts';
  import { cleanContacts, cleanGroups, cleanMessages, unsentFailed } from '../lib/backup.ts';
  import { applyRestored } from '../lib/restore.ts';
  import { passkeyRestored, passkeySupported, pkRestore } from '../lib/passkey.ts';

  import Icon from './Icon.svelte';
  import { FORGOTTEN_FLAG } from '../lib/chats.svelte.ts';
  import { trapFocus } from '../lib/focus.ts';
  import { holdReload } from '../lib/update.svelte.ts';

  let {
    invite,
    inviteLink = null,
    deviceLink = null,
    onPasted,
    onReady,
  }: {
    /** Invite token or bootstrap secret from the link, if any (+ who sent the invite). */
    invite: { kind: 'invite' | 'bootstrap'; secret: string; inviterName?: string } | null;
    /** One-time link from my other device. */
    deviceLink?: { id: string; key: string } | null;
    /** The invite as a full link (for copying into the Home Screen app). */
    inviteLink?: string | null;
    /** A pasted invite or device link: start over with it. null: drop the current link, back to the start screen. */
    onPasted?: (a: FragmentAction | null) => void;
    onReady: (id: Identity) => void;
  } = $props();

  // Safari keeps an installed app's data apart from the browser's: on iPhone /
  // iPad (Home Screen app) and on a Mac (Safari › Add to Dock). Joining or
  // linking in the browser there means doing it again in the app later.
  // Chrome, Edge and Android share the data, so they don't need this.
  const ua = navigator.userAgent;
  const iosAny = isIOS() && !isInstalled();
  /** iOS but not Safari: Chrome / Firefox / Edge for iOS, or an app's built-in browser (Telegram, WhatsApp, Gmail…). */
  const iosOther = iosAny && (/CriOS|FxiOS|EdgiOS|OPiOS/.test(ua) || !/Safari\//.test(ua));
  const iosSafari = iosAny && !iosOther;
  /** Safari on a Mac, version 17 or later (Add to Dock came with Safari 17). */
  const macSafari =
    !isIOS() &&
    !isInstalled() &&
    /Macintosh/.test(ua) &&
    /Safari\//.test(ua) &&
    !/Chrome|Chromium|CriOS|Edg|Firefox|FxiOS|OPR/.test(ua) &&
    Number(/Version\/(\d+)/.exec(ua)?.[1] ?? 0) >= 17;
  const separateApp = iosAny || macSafari;
  const deviceWord = iosAny ? (/iPad/.test(ua) || !/iPhone|iPod/.test(ua) ? 'iPad' : 'iPhone') : 'Mac';
  /** Copying failed: the link is shown to select by hand (the address bar no longer has it). */
  let copyFailed = $state(false);
  /** Install-first screen before an invite or device link: ask, then the steps; null once past it. */
  // svelte-ignore state_referenced_locally
  let install = $state<'ask' | 'how' | null>(separateApp && ((invite && invite.kind === 'invite' && inviteLink) || deviceLink) ? 'ask' : null);
  /** The link that opened this page, to paste into the installed app. */
  // svelte-ignore state_referenced_locally
  const openedLink = deviceLink ? `${location.origin}/#link=${deviceLink.id}.${deviceLink.key}` : inviteLink;

  // ---------- Paste an invite or device link ----------
  // Links always open in Safari on iPhone; the Home Screen app has no address
  // bar. Pasting is how an invite or a device link gets into it.
  let pasted = $state('');
  let pasteError = $state('');
  /** What the last paste into the field put there ('' if the field was typed or filled another way). */
  let fromClipboard = '';

  function usePasted(e: SubmitEvent) {
    e.preventDefault();
    pasteError = '';
    const text = pasted.trim();
    const hash = text.indexOf('#');
    if (hash < 0) {
      pasteError = 'That is not a cha7 link. Copy the whole link (it has a # in it).';
      return;
    }
    if (hash > 0) {
      let host = '';
      try {
        host = new URL(text).host;
      } catch {
        // not a full URL: judge the part after # alone
      }
      if (host && host !== location.host) {
        pasteError = `That link is for ${host}, not this cha7.`;
        return;
      }
    }
    const a = parseFragment(text.slice(hash));
    if (!a) pasteError = 'That link is damaged or incomplete. Copy it again.';
    else if (a.kind === 'contact') pasteError = 'That is a contact link. Join first with an invite link, then add contacts.';
    else {
      // A device link is half of the key to the account: don't leave it on the
      // clipboard (other apps, keyboards and Universal Clipboard can read it).
      // Only when the clipboard really holds it: the field was filled by a
      // paste of exactly this text. Anything else there is not ours to wipe.
      // (Clipboard history and keyboard suggestions are out of the app's reach.)
      if (a.kind === 'link') {
        pasted = '';
        if (fromClipboard && fromClipboard === text) void navigator.clipboard?.writeText('').catch(() => {});
      }
      fromClipboard = '';
      onPasted?.(a);
    }
  }

  /** "Use a different link": drop this one, and the device-link download kept for it. */
  function otherLink() {
    void forgetLink().catch(() => {});
    onPasted?.(null);
  }

  let copied = $state(false);
  async function copyOpened() {
    if (!openedLink) return;
    try {
      await navigator.clipboard.writeText(openedLink);
      copied = true;
    } catch {
      copied = false;
      copyFailed = true;
    }
  }

  async function doLink() {
    if (!deviceLink) return;
    busy = true;
    error = '';
    try {
      const r = await fetchLink(deviceLink.id, deviceLink.key, linkCode);
      for (const c of cleanContacts(r.contacts)) await putContact(c);
      // Group chats, checked like the contacts; their messages come only with them.
      const groups = cleanGroups(r.groups);
      for (const g of groups) await putContact(g);
      for (const m of cleanMessages(r.messages, groups)) {
        await putMessage(unsentFailed(m));
        // A group message is remembered under its sender, like when it was received.
        await markSeen(m.from ?? m.peer, m.id);
      }
      // The names of my other devices (this one names itself at its first start).
      if (Object.keys(r.devices).length) await kvSet(DEVICE_NAMES_KEY, r.devices);
      await kvSet('askForgetDevices', true);
      await saveChain(r.chain); // before the account: it is never here without its rotating keys
      const id = await saveIdentity(r.identity);
      // My own "Notes" entry is not a contact the server knows.
      if (r.contacts.some((c) => c.status !== 'request' && c.pub !== id.pub)) await kvSet('contactsEverSet', true);
      onReady(id);
    } catch (err) {
      error = err instanceof Error ? err.message : 'Linking failed.';
    } finally {
      busy = false;
    }
  }

  let linkCode = $state('');
  // svelte-ignore state_referenced_locally
  let mode = $state<'join' | 'restore' | 'link'>(deviceLink ? 'link' : invite ? 'join' : 'restore');
  /** The plain home URL (no invite, no device link): show the full promo page. */
  // svelte-ignore state_referenced_locally
  const landing = !invite && !deviceLink;
  /** In the installed app the start screen is for pasting a link: no demo frame pushing it down. */
  const installedApp = isInstalled();
  /** The hero's phone runs the demo itself only where there is room and motion is welcome; else a picture of it. */
  const liveDemo =
    typeof matchMedia === 'function' && matchMedia('(min-width: 900px) and (prefers-reduced-motion: no-preference)').matches;
  /** This device was just wiped because another device of the account forgot it. */
  const forgotten = (() => {
    try {
      const v = sessionStorage.getItem(FORGOTTEN_FLAG) === '1';
      sessionStorage.removeItem(FORGOTTEN_FLAG);
      return v;
    } catch {
      return false;
    }
  })();
  /** Landing page: which small form is open over the page. */
  let sheet = $state<'link' | 'restore' | null>(null);
  function openSheet(s: 'link' | 'restore') {
    error = '';
    pasteError = '';
    sheet = s;
  }
  function closeSheet() {
    if (!busy) sheet = null;
  }
  let name = $state('');
  let busy = $state(false);
  let error = $state('');

  let file = $state<File | null>(null);
  let passphrase = $state('');

  const cleaned = $derived(cleanName(name));

  // An account being made, restored or linked, or anything typed for it: no automatic update reload.
  $effect(() => {
    if (busy || sheet || name || passphrase || file || linkCode || pasted) return holdReload('start');
  });

  async function doJoin(e: SubmitEvent) {
    e.preventDefault();
    if (!invite || !cleaned) return;
    busy = true;
    error = '';
    try {
      const seed = await pendingSeed();
      const res = await join(invite.kind, invite.secret, seed);
      const id = await saveIdentity({
        v: 1,
        seed,
        name: cleaned,
        cert: res.cert,
        admin: res.admin,
        created: Date.now(),
        backedUpAt: null,
      });
      void forgetLink().catch(() => {}); // a device-link download left unfinished
      onReady(id);
    } catch (err) {
      error = err instanceof Error ? err.message : 'Something went wrong.';
    } finally {
      busy = false;
    }
  }

  async function doRestore(e: SubmitEvent) {
    e.preventDefault();
    if (!file) return;
    busy = true;
    error = '';
    try {
      if (file.size > 64 * 1024 * 1024) throw new Error('That file is too big to be a cha7 backup.');
      onReady(await applyRestored(await restoreBackup(await file.text(), passphrase)));
    } catch (err) {
      error = err instanceof Error ? err.message : 'Restore failed.';
    } finally {
      busy = false;
    }
  }

  /** Passkeys exist in this browser: "Restore with passkey" is offered above the file form. */
  const pkCan = passkeySupported();
  let pkBusy = $state(false);
  // "Restore with passkey" (lib/passkey.ts): the browser's passkey call is the
  // first thing the tap does (Safari refuses it otherwise), so nothing is awaited before it.
  function doPasskeyRestore() {
    if (busy) return;
    busy = pkBusy = true;
    error = '';
    pkRestore()
      .then(async (r) => {
        const id = await applyRestored(r);
        await passkeyRestored();
        onReady(id);
      })
      .catch((err) => (error = err instanceof Error ? err.message : 'Restore failed.'))
      .finally(() => (busy = pkBusy = false));
  }
</script>

<main class="welcome" class:landing>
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
    {#if landing && !installedApp}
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

  {#if install === 'ask'}
    <div class="panel step">
      <h2>Install cha7 first?</h2>
      <p>
        On this {deviceWord}, the installed app keeps its own data, separate from the browser. {deviceLink
          ? 'Link it here and you would have to link the app again later.'
          : 'Join here and you would have to move your account into the app later.'}
        {#if iosOther}Installing works from Safari, so open this link there.{/if}
      </p>
      <button type="button" onclick={() => (install = 'how')}>{iosOther ? 'Open it in Safari' : 'Install the app'}</button>
      <button type="button" class="link" onclick={() => (install = null)}>{iosOther ? 'Continue here' : 'Continue in Safari'}</button>
    </div>
  {:else if install === 'how'}
    <div class="panel step">
      <h2>Install cha7</h2>
      <ol class="steps">
        <li>
          <span>Copy this {deviceLink ? 'device link' : 'invite'}.</span>
          <button type="button" onclick={copyOpened}>{copied ? 'Copied' : 'Copy link'}</button>
        </li>
        {#if iosOther}
          <li>Open <strong>Safari</strong>, paste it in the address bar and open it.</li>
          <li>There, tap <strong>Install the app</strong> and follow the steps.</li>
        {:else}
          <li>
            {#if iosSafari}
              Tap <strong>Share</strong>, then <strong>Add to Home Screen</strong>.
            {:else}
              In Safari's menu: <strong>File › Add to Dock</strong>.
            {/if}
          </li>
          <li>Open cha7 from the {iosSafari ? 'Home Screen' : 'Dock'}.</li>
          <li>{iosSafari ? 'Tap' : 'Click'} <strong>Have a link?</strong> and paste it.{#if deviceLink}{' '}Then type the code from your other device.{/if}</li>
        {/if}
      </ol>
      {#if copyFailed}
        <p class="small">Copying didn't work here. Select the link and copy it by hand:</p>
        <input class="linkbox" readonly value={openedLink} onfocus={(e) => e.currentTarget.select()} aria-label="Link" />
      {/if}
      {#if deviceLink}
        <p class="muted small">The link works once and for 10 minutes: install now, then paste it right away.</p>
      {/if}
      <button type="button" class="link" onclick={() => (install = 'ask')}>Back</button>
      <button type="button" class="link" onclick={() => (install = null)}>{iosOther ? 'Continue here instead' : 'Continue in Safari instead'}</button>
    </div>
  {:else if mode === 'link' && deviceLink}
    <div class="panel">
      <h2>Link this device</h2>
      <p class="small">
        This brings your cha7 account, contacts and chat text from your other device. Only continue if you made
        this link yourself, just now.
      </p>
      <label for="lcode">Code shown on your other device</label>
      <input
        id="lcode"
        bind:value={linkCode}
        placeholder="XXXX-XXXX"
        autocomplete="one-time-code"
        autocapitalize="characters"
        spellcheck="false"
        maxlength="12"
      />
      <button type="button" onclick={doLink} disabled={busy || linkCode.replace(/[^0-9a-z]/gi, '').length !== 8}>
        {busy ? 'Linking…' : 'Link this device'}
      </button>
      <button type="button" class="link" onclick={() => (mode = 'restore')}>Restore from a backup instead</button>
      {#if onPasted}
        <button type="button" class="link" onclick={otherLink}>Use a different link</button>
      {/if}
    </div>
  {:else if mode === 'join' && invite}
    <form class="panel" onsubmit={doJoin}>
      <h2>
        {invite.kind === 'bootstrap'
          ? 'Set up the admin account'
          : invite.inviterName
            ? `${invite.inviterName} invited you`
            : "You're invited"}
      </h2>
      <label for="name">Your name, as contacts will see it</label>
      <input id="name" bind:value={name} maxlength="64" autocomplete="nickname" required />
      <p class="muted small">
        Your account lives only on this device.{#if invite.inviterName}{' '}You'll be connected to {invite.inviterName} right away.{/if}
        Save an encrypted backup soon after (the yellow card reminds you).
      </p>
      <button type="submit" disabled={busy || !cleaned}>{busy ? 'Creating…' : 'Create my account'}</button>
      <button type="button" class="link" onclick={() => (mode = 'restore')}>I already have a backup</button>
      {#if onPasted}
        <button type="button" class="link" onclick={otherLink}>Use a different link</button>
      {/if}
    </form>
  {:else if landing}
    {#if forgotten}
      <p class="note warn gone" role="status">
        <span>Another device of your account forgot this one, so cha7 was wiped here. To use it here again, link this device anew or restore a backup.</span>
      </p>
    {/if}
    <div class="doors">
      <button type="button" class="ghost" onclick={() => openSheet('link')}><Icon name="link" /> Have a link?</button>
      <button type="button" class="ghost" onclick={() => openSheet('restore')}><Icon name="key" /> Restore from backup</button>
    </div>
    {#if sheet}
      <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
      <div class="scrim" onclick={(e) => e.target === e.currentTarget && closeSheet()}>
        <div
          class="sheet"
          role="dialog"
          aria-modal="true"
          aria-labelledby="sheet-h"
          tabindex="-1"
          use:trapFocus
          onkeydown={(e) => e.key === 'Escape' && closeSheet()}
        >
          {#if sheet === 'restore'}
            {@render restoreForm()}
          {:else}
            {@render pasteForm()}
          {/if}
          <!-- Last in order: focus starts on the form's first field. -->
          <button type="button" class="icon-btn shut" aria-label="Close" onclick={closeSheet}><Icon name="close" /></button>
        </div>
      </div>
    {/if}
  {:else}
    {@render restoreForm()}
  {/if}

  {#snippet restoreForm()}
    <form class="panel" onsubmit={doRestore}>
      <h2 id="sheet-h">Restore identity</h2>
      {#if pkCan}
        <!-- A passkey backup (Settings › Backup): no file, no passphrase. Messages and photos don't come back this way. -->
        <button type="button" class="pkbtn" onclick={doPasskeyRestore} disabled={busy}>
          <Icon name="key" /> {pkBusy ? 'Restoring…' : 'Restore with passkey'}
        </button>
        <p class="muted small or">or from a backup file:</p>
      {/if}
      <label for="file">Backup file</label>
      <input
        id="file"
        type="file"
        accept=".json,application/json"
        onchange={(e) => (file = e.currentTarget.files?.[0] ?? null)}
        required
      />
      <label for="pass">Passphrase</label>
      <input id="pass" type="password" bind:value={passphrase} autocomplete="current-password" required />
      <button type="submit" disabled={busy || !file || !passphrase}>{busy && !pkBusy ? 'Decrypting…' : 'Restore'}</button>
      {#if error && landing}<p class="error small" role="alert">{error}</p>{/if}
      {#if invite}
        <button type="button" class="link" onclick={() => (mode = 'join')}>Back to invite</button>
      {:else if deviceLink}
        <button type="button" class="link" onclick={() => (mode = 'link')}>Back to linking this device</button>
      {/if}
      {#if (invite || deviceLink) && onPasted}
        <button type="button" class="link" onclick={otherLink}>Use a different link</button>
      {/if}
    </form>
  {/snippet}

  {#snippet pasteForm()}
      <form class="panel" onsubmit={usePasted}>
        <h2 id="sheet-h">Have a link?</h2>
        <label for="paste">Paste an invite link, or a device link from your other device</label>
        <input
          id="paste"
          bind:value={pasted}
          onpaste={(e) => (fromClipboard = (e.clipboardData?.getData('text') ?? '').trim())}
          oninput={(e) => {
            if (e.currentTarget.value.trim() !== fromClipboard) fromClipboard = '';
          }}
          placeholder="https://…/#invite=…"
          autocomplete="off"
          autocapitalize="off"
          spellcheck="false" />
        <p class="muted small">
          On iPhone, links open in Safari, not in the Home Screen app: copy the link there and paste it here.
          To move an account you already use in Safari: Settings › Devices › Show link and QR, Copy.
        </p>
        <button type="submit" disabled={!pasted.trim()}>Open link</button>
        {#if pasteError}<p class="error small" role="alert">{pasteError}</p>{/if}
      </form>
  {/snippet}

  {#if error && !landing}<p class="error" role="alert">{error}</p>{/if}

  {#if landing}
    <section class="about" aria-labelledby="about-h">
      <h2 id="about-h">What is cha7?</h2>
      <p>
        A small, end-to-end encrypted, invite-only messenger. No phone number, no email: your account is a key that
        lives on your device. It runs in the browser and installs like an app on phones and computers. Messages are
        encrypted on your device before they leave it: the server only passes sealed envelopes along and deletes
        them once they're delivered. P2P voice and video calls and chats connect two devices directly (or through a relay). Anyone
        can run their own instance on Cloudflare's free plan.
      </p>

      <ul class="features">
        <li>
          <span class="fi"><Icon name="lock" /></span>
          <h3>End-to-end encrypted, post-quantum</h3>
          <p>Messages, photos, voice, files and calls are encrypted on your device. Every message is sealed with X25519 and ML-KEM together, so even a future quantum computer can't open what is recorded today.</p>
        </li>
        <li>
          <span class="fi"><Icon name="incognito" /></span>
          <h3>No phone number, no email</h3>
          <p>Your identity is a key that lives on your device. Nothing to sign up with, nothing to leak.</p>
        </li>
        <li>
          <span class="fi"><Icon name="add-user" /></span>
          <h3>Invite only</h3>
          <p>One link from a member creates your account and connects you to them. Strangers can't get in.</p>
        </li>
        <li>
          <span class="fi"><Icon name="fingerprint" /></span>
          <h3>Verify who you talk to</h3>
          <p>Compare safety numbers once, or scan each other's QR code, to be sure nobody swapped a key in between.</p>
        </li>
        <li>
          <span class="fi"><Icon name="mic" /></span>
          <h3>Photos, videos, voice and files</h3>
          <p>Albums, GIFs, short videos, voice notes and any file up to 25 MB. Crop a photo or hide parts of it before it goes; photos can stay blurred until tapped.</p>
        </li>
        <li>
          <span class="fi"><Icon name="device" /></span>
          <h3>All your devices</h3>
          <p>Link a phone and a laptop with a QR code and a short code. Same account, same chats.</p>
        </li>
        <li>
          <span class="fi"><Icon name="eye-slash" /></span>
          <h3>Quiet notifications</h3>
          <p>Push says only "New message" or "Incoming call": no name, no text, so your lock screen tells nobody anything.</p>
        </li>
        <li>
          <span class="fi"><Icon name="key" /></span>
          <h3>Your backup, your key</h3>
          <p>Save your account to a passkey in your password manager (iCloud Keychain, Google Password Manager, 1Password) and restore it with one tap, or to an encrypted file with a passphrase only you know. Nobody can recover it for you, not even the admin.</p>
        </li>
        <li>
          <span class="fi"><Icon name="group" /></span>
          <h3>Small groups</h3>
          <p>Up to 10 people (the admin sets the limit), with @mentions. The server can't even see that a group exists.</p>
        </li>
        <li>
          <span class="fi"><Icon name="timer" /></span>
          <h3>Messages that disappear</h3>
          <p>A timer per chat, from 1 hour to 1 week, or view once: a photo or text that opens one time.</p>
        </li>
        <li>
          <span class="fi"><Icon name="shield" /></span>
          <h3>App lock and panic PIN</h3>
          <p>A PIN or Face ID / fingerprint opens cha7. A second, panic PIN wipes the device on the spot.</p>
        </li>
        <li>
          <span class="fi"><Icon name="phone" /></span>
          <h3>Voice and video calls, P2P chat</h3>
          <p>Calls that ring even when the app is closed; turn the camera on once you're talking. And a device-to-device chat with replies and reactions, where nothing is saved anywhere.</p>
        </li>
        <li>
          <span class="fi"><Icon name="link" /></span>
          <h3>Clean links</h3>
          <p>Tracking codes are cut from links before they're sent: utm, fbclid, X, Threads, Instagram, TikTok.</p>
        </li>
        <li>
          <span class="fi"><Icon name="chats" /></span>
          <h3>Bring your history</h3>
          <p>Import your WhatsApp and Telegram chats, or export any chat as text, on your device only.</p>
        </li>
        <li>
          <span class="fi"><Icon name="storage" /></span>
          <h3>Light on your phone</h3>
          <p>See what uses space, clean up a chat's files, or let old ones go by themselves after 30 or 90 days.</p>
        </li>
        <li>
          <span class="fi"><Icon name="terminal" /></span>
          <h3>A bot for your scripts and AI agents</h3>
          <p>
            The <a href="https://github.com/t0ma5/cha7/blob/main/DOCS.md#cli" target="_blank" rel="noopener noreferrer">cha7 command line</a>
            gives a script or an AI agent (Claude Code, Codex, Gemini) its own account: it reports when a job is
            done, and <code>/do &lt;task&gt;</code> gives it the next one.
          </p>
        </li>
      </ul>

      <div class="join">
        <h2>How to join</h2>
        <p>Ask a member for an invite link and open it on your device. That's it: one link, and you're in the chat.</p>
      </div>

      <footer class="foot">
        <a class="gh" href="https://github.com/t0ma5/cha7" target="_blank" rel="noopener noreferrer">
          <Icon name="github" /> Source code on GitHub
        </a>
        <a class="cf" href="https://cloudflare.com" target="_blank" rel="noopener noreferrer">
          <img src="/built-with-cloudflare.svg" alt="Built with Cloudflare" width="184" height="39" />
        </a>
        <span class="muted small">Open source (AGPL-3.0)</span>
      </footer>
    </section>
  {/if}
</main>

<style>
  .welcome {
    max-width: 440px;
    margin: 0 auto;
    padding: max(32px, env(safe-area-inset-top)) 16px max(32px, env(safe-area-inset-bottom));
    display: flex;
    flex-direction: column;
    gap: 16px;
  }
  .welcome.landing {
    max-width: 960px;
  }
  .welcome > :global(.panel),
  .welcome > .error {
    width: 100%;
    max-width: 440px;
    margin-inline: auto;
  }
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
  .chips {
    list-style: none;
    margin: 6px 0 0;
    padding: 0;
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: 8px;
  }
  /* Plain text, no frames: only the buttons below look clickable. The icons part the items (dots would start a wrapped line). */
  .chips {
    gap: 4px 18px;
  }
  .chips li {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 0.82rem;
    color: var(--muted);
  }
  /* Landing: the two forms wait behind small buttons, so the page stays about cha7. */
  .gone {
    width: 100%;
    max-width: 440px;
    margin: 0 auto;
  }
  /* Install-first screen (Safari): one decision, nothing else on screen. */
  /* The quiet ways out under a form ("I already have a backup", "Use a different link"): centered. */
  .panel > button.link {
    align-self: center;
    text-align: center;
  }
  .pkbtn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
  }
  .or {
    margin: 0;
    text-align: center;
  }
  .step {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .step p {
    margin: 0;
    line-height: 1.5;
  }
  .steps {
    margin: 0;
    padding-left: 20px;
    display: flex;
    flex-direction: column;
    gap: 12px;
    line-height: 1.45;
  }
  .linkbox {
    font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
    font-size: 0.8rem;
  }
  .steps li > span {
    display: block;
    margin-bottom: 6px;
  }
  .doors {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: 8px;
  }
  .doors button {
    display: inline-flex;
    align-items: center;
    gap: 8px;
  }
  .scrim {
    position: fixed;
    inset: 0;
    z-index: 50;
    background: rgb(0 0 0 / 0.55);
    display: grid;
    place-items: center;
    padding: 16px;
    overflow-y: auto;
  }
  .sheet {
    position: relative;
    width: 100%;
    max-width: 440px;
    display: flex;
    flex-direction: column;
    gap: 8px;
    outline: none;
  }
  .sheet .shut {
    position: absolute;
    top: 8px;
    right: 8px;
    z-index: 1;
  }
  .sheet h2 {
    padding-right: 36px;
  }
  .about {
    margin-top: 8px; /* + the 16px gap = 24px, same as the summary line above the buttons */
    padding-top: 32px;
    border-top: 1px solid var(--border);
    display: flex;
    flex-direction: column;
    gap: 16px;
  }
  .about > h2,
  .about > p,
  .join {
    max-width: 640px;
    margin-inline: auto;
    text-align: center;
  }
  .about h2 {
    font-size: 1.5rem;
    letter-spacing: -0.02em;
  }
  .about p {
    margin-block: 0; /* keep the auto side margins that centre the intro */
    color: var(--muted);
    line-height: 1.55;
  }
  .features {
    list-style: none;
    margin: 8px 0;
    padding: 0;
    display: grid;
    grid-template-columns: 1fr;
    gap: 12px;
  }
  /* 16 features: 2 or 4 per row, never a half-empty row. */
  @media (min-width: 520px) {
    .features {
      grid-template-columns: repeat(2, 1fr);
    }
  }
  @media (min-width: 900px) {
    .features {
      grid-template-columns: repeat(4, 1fr);
    }
  }
  .features li {
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: var(--radius-card);
    padding: 16px;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  /* A link inside a card (cha7 send): the app green, like links in messages. */
  .features a {
    color: var(--green);
    text-decoration: none;
  }
  .features h3 {
    margin: 4px 0 0;
    font-size: 0.98rem;
    letter-spacing: -0.01em;
  }
  .features code {
    font: 0.88em ui-monospace, SFMono-Regular, Consolas, monospace;
    background: var(--panel-2);
    padding: 1px 4px;
    border-radius: 4px;
    white-space: nowrap;
  }
  .features p {
    font-size: 0.86rem;
  }
  .fi {
    width: 34px;
    height: 34px;
    display: grid;
    place-items: center;
    border-radius: var(--radius-ctl);
    background: var(--panel-2);
    color: var(--blue);
  }
  /* The logo's four colours, one per row of features. */
  .features li:nth-child(4n + 2) .fi {
    color: var(--green);
  }
  .features li:nth-child(4n + 3) .fi {
    color: var(--yellow);
  }
  .features li:nth-child(4n + 4) .fi {
    color: #ff7a63;
  }
  .join {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 8px 0;
  }
  .foot {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 10px;
    padding-top: 8px;
  }
  /* Cloudflare's own "Built with Cloudflare" button, served from this site (the CSP loads images from here only). */
  .cf {
    display: block;
    line-height: 0;
  }
  .cf img {
    display: block;
  }
  .gh {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    color: var(--text);
    text-decoration: none;
    border: 1px solid var(--border);
    border-radius: var(--radius-ctl);
    padding: 8px 14px;
    font-weight: 600;
  }
  .gh:hover {
    background: var(--panel-2);
  }
</style>
