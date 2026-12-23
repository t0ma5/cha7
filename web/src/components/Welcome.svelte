<script lang="ts">
  import { BOOTSTRAP_RE, BOOTSTRAP_RULE, BOOTSTRAP_WHERE, DEVICE_NAMES_KEY, cleanName, parseFragment, type FragmentAction } from '@cha7/shared';
  import { isInstalled, isIOS } from '../lib/pwa.ts';
  import { join } from '../lib/api.ts';
  import { pendingSeed, saveIdentity, type Identity } from '../lib/identity.ts';
  import { restoreBackup } from '../lib/backup.ts';
  import { FILES_OWNED_KEY, kvDel, kvSet, markSeen, putContact, putMessage } from '../lib/db.ts';
  import { restoreHeld } from '../lib/heldstore.ts';
  import { fetchLink, forgetLink } from '../lib/link.ts';
  import { saveChain } from '../lib/keys.ts';
  import { cleanContacts, cleanGroups, cleanMessages, unsentFailed } from '../lib/backup.ts';
  import { applyRestored } from '../lib/restore.ts';
  import { passkeyRestored, passkeySupported, pkRestore } from '../lib/passkey.ts';

  import Icon from './Icon.svelte';
  import PromoHero from './PromoHero.svelte';
  import PromoAbout from './PromoAbout.svelte';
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
    /**
     * Invite token or bootstrap secret from the link, if any (+ who sent the invite).
     * A bootstrap with secret '' (`#admin` alone, or `bad`: the link's secret broke the rule) asks for it here.
     */
    invite: { kind: 'invite' | 'bootstrap'; secret: string; inviterName?: string; bad?: boolean } | null;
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
    // An admin link with a secret that breaks the rule, or none: the admin form says what to do.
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
      // The rows' file ids are the other device's: at its first start this one gives each row its own (db.ts `ownFiles`).
      await kvDel(FILES_OWNED_KEY);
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
      // My reminders and scheduled messages (the inbox is asked once what it still holds).
      await restoreHeld(r.held);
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

  // ---------- The admin secret, asked for here ----------
  // `#admin` alone opens this form with a field for the secret, so it never
  // sits in an address or the browser's history. A link whose secret breaks
  // the rule opens it too, saying why (the secret set on Cloudflare is
  // likely the same one, so it says where to change it).
  /** The bootstrap form asks for the secret (the link had none, or a bad one). */
  // svelte-ignore state_referenced_locally
  const askSecret = invite?.kind === 'bootstrap' && !invite.secret;
  let adminSecret = $state('');
  const secretTyped = $derived(adminSecret.trim());
  const secretOk = $derived(BOOTSTRAP_RE.test(secretTyped));
  const ruleText = `The admin secret must be ${BOOTSTRAP_RULE}.`;
  // svelte-ignore state_referenced_locally
  const badLink = invite?.kind === 'bootstrap' && !!invite.bad;

  async function doJoin(e: SubmitEvent) {
    e.preventDefault();
    if (!invite || !cleaned) return;
    const secret = askSecret ? secretTyped : invite.secret;
    if (invite.kind === 'bootstrap' && !BOOTSTRAP_RE.test(secret)) {
      error = ruleText;
      return;
    }
    busy = true;
    error = '';
    try {
      const seed = await pendingSeed();
      const res = await join(invite.kind, secret, seed);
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
  <PromoHero {landing} phone={!installedApp} />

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
      {#if askSecret}
        <label for="asecret">Your admin secret (ADMIN_BOOTSTRAP)</label>
        <input
          id="asecret"
          type="password"
          bind:value={adminSecret}
          maxlength="200"
          autocomplete="off"
          autocapitalize="off"
          spellcheck="false"
          required />
        {#if badLink && !secretTyped}
          <p class="error small" role="alert">
            The secret in that link can't work: it must be {BOOTSTRAP_RULE}. If it is the one you set on Cloudflare, change
            it in {BOOTSTRAP_WHERE}, then paste the new one here. (A secret with # or % can't travel in a link: paste it.)
          </p>
        {:else if secretTyped && !secretOk}
          <p class="error small" role="alert">{ruleText}</p>
        {:else}
          <p class="muted small">The one you set when you deployed this server. It works once.</p>
        {/if}
      {/if}
      <label for="name">Your name, as contacts will see it</label>
      <input id="name" bind:value={name} maxlength="64" autocomplete="nickname" required />
      <p class="muted small">
        Your account lives only on this device.{#if invite.inviterName}{' '}You'll be connected to {invite.inviterName} right away.{/if}
        Save an encrypted backup soon after (the yellow card reminds you).
      </p>
      <button type="submit" disabled={busy || !cleaned || (askSecret && !secretOk)}>{busy ? 'Creating…' : 'Create my account'}</button>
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
    <PromoAbout />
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
</style>
