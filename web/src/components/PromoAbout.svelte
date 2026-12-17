<script lang="ts">
  // "What is cha7?" and the 16 feature cards, "How to join" and the footer.
  // Used by the app's start page (Welcome.svelte) and by the static landing
  // page of cha7.pages.dev (web/landing), so the two look the same.
  import Icon from './Icon.svelte';
</script>

<section class="about" aria-labelledby="about-h">
  <h2 id="about-h">What is cha7?</h2>
  <p>
    A small, end-to-end encrypted, invite-only messenger. No phone number, no email: your account is a key that
    lives on your device. It runs in the browser and installs like an app on phones and computers. Messages are
    encrypted on your device before they leave it: the server only passes sealed envelopes along and deletes
    them once they're delivered. P2P voice and video calls and chats connect two devices directly (or through a relay). Anyone
    can run their own instance on Cloudflare's free plan, and with federation, instances whose admins trust each other let their members chat, share files and call across them.
  </p>

  <ul class="features">
    <li>
      <span class="fi"><Icon name="lock" /></span>
      <h3>End-to-end encrypted, post-quantum</h3>
      <p>Messages, photos, voice, files and calls are encrypted on your device. Every message is sealed with X25519 and ML-KEM together. Verify keys with safety numbers or a QR code.</p>
    </li>
    <li>
      <span class="fi"><Icon name="incognito" /></span>
      <h3>No phone number, invite only</h3>
      <p>Your account is a key on your device: nothing to sign up with, nothing to leak. One link from a member gets you in; strangers can't.</p>
    </li>
    <li>
      <span class="fi"><Icon name="phone" /></span>
      <h3>P2P video, calls, chats</h3>
      <p>Calls that ring even when the app is closed; turn the camera on once you're talking. And a device-to-device chat with replies and reactions, where nothing is saved anywhere.</p>
    </li>
    <li>
      <span class="fi"><Icon name="circle-nodes" /></span>
      <h3>Federation: friends on other servers</h3>
      <p>Your server and a friend's cha7 server can trust each other. Then you chat, in groups too, send photos and files, and call across them, still end-to-end encrypted. Signal, WhatsApp and Telegram can't do this.</p>
    </li>
    <li>
      <span class="fi"><Icon name="server" /></span>
      <h3>Your own server, free</h3>
      <p>Run your own cha7 on Cloudflare's free plan: press one button, and it keeps itself up to date. No server to rent, nobody else holding your chats.</p>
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
    <li>
      <span class="fi"><Icon name="key" /></span>
      <h3>Your backup, your key</h3>
      <p>One encrypted file and a passphrase only you know, saved by hand or by itself to a folder. Nobody can recover it for you, not even the admin.</p>
    </li>
    <li>
      <span class="fi"><Icon name="eye-slash" /></span>
      <h3>Private notifications</h3>
      <p>Push says only "New message" or "Incoming call": no name, no text, so your lock screen tells nobody anything.</p>
    </li>
    <li>
      <span class="fi"><Icon name="group" /></span>
      <h3>Small groups</h3>
      <p>Up to 10 people (the admin sets the limit), with @mentions. The server can't even see that a group exists.</p>
    </li>
    <li>
      <span class="fi"><Icon name="note" /></span>
      <h3>The best notes in any messenger</h3>
      <p>Notes on all your devices, end-to-end encrypted: #tags, a list of cards, long notes, export to Markdown. Bring your Keep and Obsidian notes, and your WhatsApp and Telegram chats, on your device only.</p>
    </li>
    <li>
      <span class="fi"><Icon name="search" /></span>
      <h3>Find anything</h3>
      <p>Search all your chats at once, or tap a #tag to see every message with it, in every chat. It runs on your device, even when offline.</p>
    </li>
    <li>
      <span class="fi"><Icon name="shield" /></span>
      <h3>App lock and panic PIN</h3>
      <p>A PIN or Face ID / fingerprint opens cha7. A second, panic PIN wipes the device on the spot.</p>
    </li>
    <li>
      <span class="fi"><Icon name="mic" /></span>
      <h3>Photos, videos, voice and files</h3>
      <p>Albums, GIFs, short videos, voice notes and any file up to 25 MB. Crop a photo or hide parts of it before it goes; photos can stay blurred until tapped.</p>
    </li>
    <li>
      <span class="fi"><Icon name="link" /></span>
      <h3>Clean links</h3>
      <p>Tracking codes are cut from links before they're sent: utm, fbclid, YouTube, Spotify, Amazon, IMDb, X, Threads, Instagram, TikTok, Google AMP, Mailchimp and more.</p>
    </li>
    <li>
      <span class="fi"><Icon name="device" /></span>
      <h3>All your devices</h3>
      <p>Link a phone and a laptop with a QR code and a short code. Same account, same chats.</p>
    </li>
    <li>
      <span class="fi"><Icon name="timer" /></span>
      <h3>Messages on your time</h3>
      <p>Messages that disappear after 1 hour to 1 week, or view once. Write now, send later, up to a week. Remind me on any message or note, up to 4 weeks. The server knows when, never what.</p>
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

<style>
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
