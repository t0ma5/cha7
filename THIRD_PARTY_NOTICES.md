# Third-party notices

cha7 is licensed under the GNU Affero General Public License v3.0 only
(see `LICENSE`). The web app bundles the following third-party works, each
under its own license. Their license texts ship in the npm packages (in
`node_modules/<package>/`) and at the links below.

| Component | Version | License | Used for |
|---|---|---|---|
| [@noble/ciphers](https://github.com/paulmillr/noble-ciphers) | 2.4.0 | MIT | XChaCha20-Poly1305 |
| [@noble/curves](https://github.com/paulmillr/noble-curves) | 2.4.0 | MIT | Ed25519, X25519 |
| [@noble/hashes](https://github.com/paulmillr/noble-hashes) | 2.4.0 | MIT | SHA-256, HKDF, scrypt |
| [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) | 2.0.4 | MIT | Drawing QR codes |
| [jsQR](https://github.com/cozmo/jsQR) | 1.4.0 | Apache-2.0 | Reading a QR code from the camera (safety number), where the browser has no reader of its own |
| [Svelte](https://github.com/sveltejs/svelte) | 5.57.3 | MIT | UI runtime |
| [Mediabunny](https://github.com/Vanilagy/mediabunny) | 1.65.0 | MPL-2.0 | Re-encoding attached audio (to Opus) and video (to H.264 / AAC in MP4, or VP9 / VP8 / Opus in WebM), in the browser |
| [Inter](https://github.com/rsms/inter) (via @fontsource-variable/inter) | 5.3.0 | SIL Open Font License 1.1 | Font |
| [Montserrat](https://github.com/JulietaUla/Montserrat) | variable | SIL Open Font License 1.1 | Font of the Minimal theme (`web/src/fonts/`) |
| [Font Awesome Free](https://fontawesome.com) icons | 7.3.1 | CC BY 4.0 | The picture of the "New note" shortcut (`scripts/icons-shortcut.py`) |

Only in the Android app (`android/`), fetched by its build:

| Component | Version | License | Used for |
|---|---|---|---|
| [UnifiedPush connector](https://unifiedpush.org) and embedded FCM distributor | 3.3.6, 3.1.0 | Apache-2.0 | Web push without a browser |
| [OkHttp](https://github.com/square/okhttp) (with Okio) | 5.5.1 | Apache-2.0 | The connection to Mozilla's push service on a phone without Google |
| [Tink](https://github.com/tink-crypto/tink-java) | 1.24.0 | Apache-2.0 | Opening a push (used by UnifiedPush) |
| [AndroidX](https://developer.android.com/jetpack/androidx) activity, core, webkit | 1.13.1, 1.20.0, 1.18.0 | Apache-2.0 | The app's window and its WebView |
| [Font Awesome Free](https://fontawesome.com) icons | 7.3.1 | CC BY 4.0 | The icons of its notifications |

Notes:

- **Mediabunny (MPL-2.0):** used unmodified from npm. Its source is available
  at the link above and in `node_modules/mediabunny`. MPL-2.0 is file-level
  copyleft and compatible with the AGPL: if its files were ever modified,
  those files would stay under MPL-2.0 and their source would have to be
  published.
- **jsQR (Apache-2.0):** used unmodified
  from npm (https://github.com/cozmo/jsQR); its license text is in `node_modules/jsqr/LICENSE`. Apache-2.0
  is compatible with the AGPL-3.0 (one-way: the combined work is under the
  AGPL, jsQR's own files keep their license and notices).
- **Font Awesome icons (CC BY 4.0):** "Font Awesome Free" icons by Fonticons,
  Inc., https://fontawesome.com/license/free. Only SVG path data is used, drawn
  into a picture. The icons inside the app are cha7's own (`web/src/lib/icons.ts`).
- **GitHub's mark** on the start page is GitHub's trademark, used only to link to
  the source code there.
- **Montserrat (OFL-1.1):** © 2011 The Montserrat Project Authors. Served
  unmodified, with its licence (`web/public/montserrat-OFL.txt`).
- **Inter (OFL-1.1):** © The Inter Project Authors. The font files are served
  unmodified.

The command-line program (`cli/`, built to `cli/dist/cha7.mjs`, which is
not in the repository) bundles the three @noble libraries above and:

| Component | Version | License | Used for |
|---|---|---|---|
| [ws](https://github.com/websockets/ws) | 8.23.0 | MIT | WebSocket client in Node |

Development tools (Vite, TypeScript, Wrangler, svelte-check, esbuild) are not
bundled into the app or the command-line program and are not listed.
