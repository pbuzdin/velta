# Velta — Tauri desktop/Android shell

This directory is the **Tauri v2** wrapper around the Velta PWA in `../app`.
It produces a native Windows installer and a native Android APK from a single
frontend codebase.

**Current stable version:** `1.5.18` (copied from `src-tauri/tauri.conf.json`)
**Bundled core:** `deltachat-core-rust 2.73.0` (copied from `../core/Cargo.toml`)

**Release status:** `1.5.18` above is the bumped version on master — the latest published GitHub release is still **v1.5.17** (2026-12-27). No `v1.5.18` tag or release has been cut yet.

## Unreleased on master (for 1.5.18)

- **Fully encrypted backups and safer restore:** optional **Fully encrypt backup (database and attachments)** checkbox (Argon2id + AES-256-GCM chunked outer encryption, default standard TAR kept); native restore stages into an encrypted staging DB beside the profile dir with ephemeral key, blob rollback and hardened unpack so failed imports keep DB encryption and original data (#1176, #1180, #1203, #1231, #1206).
- **Faster search, chat list and history:** SQLCipher FTS5 trigram pre-filter for literal global search (#1185), batch chat-list first-screen hydration (#1175), bounded `(timestamp, id)` history seeks (#1173); updated by per-chat top-1 seeks (#1205), one-call `get_chatlist_all` (#1230), bounded SQL `LIMIT` search pages (#1216) and contentless background-backfilled FTS v2 (#1208, #1233).
- **Group `#C<8hex>` permalinks on web/Tauri and clearer `#V` chips:** copyable group reference in Group info and clickable chips (#1163); `#V` chips get a jump icon and tooltip (#1162).
- **Relay failover and pool clarity:** failover re-renders `From`/`Autocrypt` for the next relay (`Invalid FROM` fix, #1165); pool hints state choices stay on this device and do not sync (#1190); IO restarts for paused-transport toggles are atomic (#1159).
- **Android (Tauri shell):** chat notifications bundle per account under a silent summary (#1166), foreground sync card stays separate (#1153); push settings warn about battery/background restriction on Velta or the UnifiedPush distributor with OEM background-settings shortcuts (#1168); UnifiedPush `PushFetchJob` wakes finish fetches under a wake lock and stamp push health after fetch (#999); `BackgroundPolicyTest` runs in CI (`tests.yml` `tauri-android-unit`).
- **Hardening and perf:** core webxdc/HTTP byte caps (32 MiB / 1 MiB manifest, #1189); payload-free sidecar RPC trace logs (#1178); legacy profile deletion off main thread (#1170); unused `list_folder_files` IPC command removed (#1171); `zbus` 5.19.3 / `zvariant` 5.15.2 lock updates.
- **Web/PWA/webxdc security and push (#1212, #1213, #1210, #1211, #1224, #1228, #1229):** webxdc widget renders untrusted-labelled snapshot-only state with verified acks (#1212); v3 group invite links ask explicit confirmation before joining with an existing profile (#1213); lazy-import retries restricted to fetch failures (#1210); strict send pin holds when paused and smart pool (now opt-in OFF by default) never disables the pin (#1211, #1224); local webxdc serving caps entries at 32 MiB / archive at 256 MiB, clears decrypted archive cache on close/switch/lock and routes `index.html`/icons through core (`min_api` core-parsed, #1228); push jobs use per-run gate tokens and drain once after the last pass instead of 1.5 s fixed sleeps per pass (#1229).
- **Core, supply chain and perf (#1215, #1220, #1230, #1216, #1204, #1207, #1218–#1225):** lazy `textTruncated` + `get_message_full_text` avoids shipping full text on every history row (#1230); `curve25519-dalek` 4.1.4 and SRI-locked esbuild fallback (#1215); `velta-transfer`/`velta-xfer` DoS bounds (#1220); queued-mail borrow without clone (#1204); minimal-struct trace parse (#1207); Lufi worker encryption, chatlist DOM reconcile, linear late-merge, storage-size cache, gallery hydration/dispose bounds (#1218–#1225).

Full draft user notes: [../.github/release-notes/v1.5.18.md](../.github/release-notes/v1.5.18.md). Other tracks in the same release wave: KMP `1.1.3` and CLI `1.0.4` (both untagged on master).

## In 1.5.5

- **Liquid glass composer** (off by default) — Chat appearance, Windows and
  Android WebView only. macOS keeps the solid field.
- **Sending notification** (Android) — a silent card while an outgoing
  message still uploads with the app backgrounded.
- **Linux packages on the GitHub release** — `.deb`, AppImage, and Arch
  package, glibc 2.36+. No Linux self-update.

## What's new in 1.5.4

- **Windows Hello works end to end** (Windows): the database key is held
  through the system KeyCredentialManager surface, the prompt auto-focuses,
  and the app-lock PIN can remain as the other way in.
- **Text-only mode**: hide attachments and link previews for unknown
  senders (default), everyone, or nobody — reveal per item.
- **Show in folder** (desktop) in the message context menu; **relay send
  failover status** with an optional strict pinned-relay mode.
- **Attachment encryption at rest is out of preview** — native profiles
  encrypt blobs, thumbnails and upload staging with the database key.
- **Linux packages**: .deb, AppImage and Arch — packaged builds are
  compatible with Debian 12 (glibc 2.36) and newer, gated by
  `tools/check-glibc.py`.

## What's new in 1.5.3

- **Pure black (AMOLED)** option for the dark theme; elevated surfaces stay
  slightly grey.
- **Stickers in attachments menu** (opt-in) moves the sticker button there.
- **Documents open in the default app** from a decrypted copy (desktop,
  Android with Save as… fallback; PWA opens pdf/text in a tab).
- **Collapsible chat list** on wide windows (chevron or Ctrl/⌘+B).
- Replies, webxdc sender chips and the @mention picker fixes; the article
  card is no longer on master.

## What's new in 1.5.2

- **Windows Hello** (Windows) can hold the database key. Turning it on
  removes the Credential Manager copy. Cold start stays locked until Hello
  succeeds. The app-lock PIN can stay as the other way in.
- **Large chats** no longer freeze the app on the reply count. Restart
  core does not stack, and stopping mail gives up after 15 seconds.
- Light theme keyboard focus uses a darker ring (`#1a68b8`).

## What's new in 1.5

- **SOCKS5 proxy** replaces the archived DNS tunnel: save and switch
  proxies, share them as `velta://proxy` links / QR / chat cards.
- **Native attachments encrypted at rest** (VLTA). Profile databases were
  already encrypted on Android in 1.4.89.
- **Pause a relay** without deleting it; **Add relays automatically** is
  opt-in (default off).
- **App-lock PIN** also unlocks the auto-lock screen (in-place verify,
  shared backoff with the cold-start gate).
- **File logging off by default.** About Velta and Velta Diagnostics have
  the on/off switch plus Copy log / Share. `boot:` heartbeats still write.
- **Push notifications** in Settings show when UnifiedPush registration
  failed, with the distributor's reason.

## What's new in 1.4.x

The 1.4 series is a UX pass over the shell and the embedded PWA. Highlights:

- **Brutal theme** — a third, always-dark neobrutalist theme (2px ink
  borders, hard offset shadows, vivid main-yellow selected rows and
  outgoing bubbles). Theme picker: Auto / Dark / Light / Brutal.
- **Chat-list action bar** — the bottom bar switches the list between
  Chats, Contacts, Calls and a QR view; the header search button and the
  "+" button open in-list views too (live chat search; new chat / group /
  invite actions). Button visibility is configurable in the drawer, and
  the drawer is toggled by the bar's Menu button (no more header menu
  button, no floating context menu).
- **Calls view** — recent calls ended on this device. The core keeps no
  call log (calls are plain messages), so Velta records its own local log.
- **Verified badge** — a rosette next to a contact's name once the
  contact's key is verified via a secure-join QR handshake.
- **Chat history loading strip** — a blue gradient sweep under the chat
  header while history loads.
- **Virtualized contacts** — the contacts view mounts only the visible
  rows, keeping the WebView DOM budget flat on large address books.
- **Notification titles** show the chat name (the background poller had
  titled every push "Velta"); the release pipeline posts a changelog
  notification per published version.
- **24-hour timestamps** everywhere, and WCAG-AA contrast fixes for
  meta lines, outgoing quotes and both themes.
- **Android in-app browser fixed** — message links open in a Chrome
  Custom Tab (with system-browser fallback); the old iframe fallback
  was blocked by most sites.

Release notes per version: see the GitHub releases page and the main
README's UX section. The sections below are the 1.3.x history.

## What's new in 1.3.7

- **New: incoming-message notifications** — messages arriving while the app
  is in the background show a system notification (sender + message preview,
  throttled). Android 13+ `POST_NOTIFICATIONS` permission is requested at
  boot. Tapping a notification opens the app (deep-linking to the specific
  chat is a planned refinement).
- **New: upgrade-safe release signing in CI** — the Android workflow signs
  with a persistent keystore from repo secrets, so successive builds install
  over each other without uninstalling (which wiped accounts). Without the
  secrets configured, CI falls back to an ephemeral key with a loud warning;
  see `.github/workflows/build-android.yml` for the one-time setup.
- Guaranteed sync under Doze / process death: shipped in the main APK as a
  `remoteMessaging` foreground service (`CoreService`) with a Rust-side
  background event poller — see the main README's background-sync notes.

## What's new in 1.3.6

- **Fixed:** video seeking and mid-file playback on media served by the
  loopback HTTP server — Range requests now seek to the requested offset and
  stream exactly the requested interval (the old handler truncated the file
  from byte 0 without seeking, so `bytes=100-199` returned the first 100
  bytes labelled as 100-199). Full GETs stream in 64 KiB chunks instead of
  buffering the entire video in memory, and unusable Range headers get a
  proper `416` response.
- **Fixed:** oversized media (poster extraction) could allocate the whole
  file into memory and IPC before the size check ran — `read_media_bytes`
  now refuses files above 128 MiB via metadata before any read.
- Regression tests: `media_tests` in `src-tauri/src/lib.rs` (offset-correct
  206 payloads, suffix/open-ended ranges, 416, streamed full GET,
  pre-allocation size guard).

## What's new in 1.3.5

- **Fixed:** incoming-message notifications and chat updates going silent
  after the app idled longer than the RPC timeout — the event long-poll no
  longer abandons a timed-out `get_next_event` (whose backend waiter would
  consume the event for a response the frontend had already forgotten).
  Timed-out polls are re-issued with a 240 s backstop and their late
  responses are dispatched instead of dropped, with account attribution and
  epoch filtering intact. Regression suite: `tests/rpc-event-poll.test.mjs`.

## What's new in 1.3.4

- **Pairing consent:** LAN beacons advertise presence only (name + addresses)
  — they no longer carry the pairing token. A Nearby tap now sends a pairing
  request that the other device must explicitly approve (or it expires after
  120 s); a wrong or forged token is rejected without a prompt. QR-invite
  pairing is unchanged: presenting the token from a scanned ticket remains
  the out-of-band proof (the pairing-consent security review passed 2026-09-05).
- **Account isolation:** switching profiles can no longer leave the previous
  account's chat actionable or let its in-flight requests land in the new
  account (stale sends, cache pollution, A→B→A races). Account transitions
  tear down account-owned UI synchronously, RPCs stay pinned to their entry
  account, unsent drafts are kept per (account, chat), and open confirmations
  settle on switch. Regression suites under `tests/` (76 tests, `node --test`).

## What's new in 1.3.x

- **Local chat (beta):** serverless end-to-end-encrypted 1:1 chat between
  devices on the same network (iroh QUIC, no relay). Devices are discovered
  via UDP LAN beacons; Nearby pairing requires approval on the other device,
  or scan an invite QR. See `src-tauri/src/p2p.rs` and `AGENTS.md` §5.4.
- **Account switcher:** the drawer lists every profile in the accounts file;
  tap to switch (IO runs for all accounts, so nothing is disconnected).
- **Relay management:** save up to 3 chatmail relays, create accounts on any
  of them, or delete them. The "Welcome to Velta" splash (full-screen, shown
  on first boot with a collapsed app-log footer) offers three paths — create a profile on a relay (typed address or camera scan of
  the relay QR), add as second device (receive a `dcbackup:` transfer), or
  restore from a backup file.
- **Fixed:** Local chat Retry crash (spawn outside runtime), peers flipping
  offline (QUIC idle timeout → 20 s keepalives), chat-open crash after
  pairing. QR camera scanning was removed (unreliable in WebViews); pairing
  uses LAN beacons, codes are pasted instead.

## Architecture

```
┌─────────────────────────────────────────────────────────────┐
│  WebView (system WebView, no bundled browser)                 │
│  ../app (vanilla JS + web components + virtual-scroller)      │
└──────────────────▲───────────────────────▲────────────────────┘
                 │                       │
   transport.js auto-detects backend      │
                 │                       │
    ┌────────────┴───────────────────────┴────────────┐
    │  velta-app/src-tauri (Rust)                    │
    │                                                    │
    │  Windows: spawns ../deltachat-rpc-server.exe as   │
    │           a sidecar, talks over stdio → Tauri IPC   │
    │                                                    │
    │  Android: links deltachat-jsonrpc in-process as   │
    │           a native .so via yerpc RpcSession         │
    └────────────────────────────────────────────────────┘
```

The frontend never touches the network directly. It speaks JSON-RPC 2.0 to the
core through `app/js/rpc-core.js`, which is wrapped by `app/js/transport.js`
to pick the right backend at runtime:

1. `window.DcBridge` — Android WebView JS bridge (future option)
2. `window.__TAURI__` — Tauri IPC (`invoke("rpc")` / `emit("dc-rpc")`)
3. Opt-in worker-wasm core (PWA only)
4. In-memory `MockCore` for browser development

## Repository layout

```
velta-app/
├── src-tauri/
│   ├── Cargo.toml            # Rust package manifest
│   ├── tauri.conf.json       # Tauri window/bundle/mobile config
│   ├── src/
│   │   ├── lib.rs            # Android in-process core + Windows sidecar bridge
│   │   └── main.rs           # Tauri entry point
│   ├── gen/android/          # Generated Gradle project (after android init)
│   ├── icons/                # App icons for Windows/Android
│   └── target/release/bundle/# Build artifacts (.msi, .exe, .apk, .aab)
└── README.md                 # This file

The actual frontend lives one level up:

../app/
├── index.html                # Main app shell
├── css/main.css              # Single hand-written stylesheet
├── js/
│   ├── app.js                # Bootstrap, chat list, modals, PWA lifecycle
│   ├── chat-view.js          # Message history, composer, selection
│   ├── components.js         # web components (local VeltaElement base)
│   ├── rpc-core.js           # Real JSON-RPC core wrapper
│   ├── transport.js          # Backend auto-detection
│   ├── ui.js                 # Drawer, menus, modals, toasts
│   └── mock-core.js          # In-memory demo backend
├── vendor/
│   └── virtual-scroller.js   # Virtual list helper
└── sw.js                     # App-shell service worker
```

## Prerequisites

### Windows build

- Rust stable (1.77.2+)
- Node.js 18+ (for the Tauri build tooling)
- Tauri CLI: `cargo install tauri-cli --version "^2"`
- The sidecar binary must already exist at:
  `velta-app/src-tauri/binaries/deltachat-rpc-server-x86_64-pc-windows-msvc.exe`
  (it is referenced from `tauri.conf.json` bundle resources and copied next to
  the installed executable).

### Android build

- Android Studio SDK + NDK (tested with NDK 27.2.12479018)
- Rust Android targets installed:
  `rustup target add aarch64-linux-android armv7-linux-androideabi i686-linux-android x86_64-linux-android`
- Tauri CLI v2
- On this project the Android builds are run inside WSL with the NDK in
  `/home/pave/android/ndk/27.2.12479018` and the debug keystore in
  `/home/pave/android/keystore/velta-debug.keystore`.

## Build & run

### Windows

```bash
cd velta-app

# Development run
cargo tauri dev

# Release installer (.msi + NSIS .exe)
cargo tauri build

# Artifacts:
#   src-tauri/target/release/bundle/msi/Velta_1.1.0_x64_en-US.msi
#   src-tauri/target/release/bundle/nsis/Velta_1.1.0_x64-setup.exe
```

### Android

This repo includes convenience scripts for the WSL build environment used here:

```bash
# Build the release APK (sets JAVA_HOME, ANDROID_HOME, NDK toolchain, etc.)
../../tools/wsl-android-build.sh

# Sign the APK with the debug keystore
../../tools/wsl-android-sign.sh
```

Manual steps:

```bash
# One-time setup
cargo tauri android init

# Development build / run on device
cargo tauri android dev --target aarch64

# Release APK / AAB
cargo tauri android build --target aarch64

# Artifacts:
#   src-tauri/gen/android/app/build/outputs/apk/universal/release/app-universal-release-unsigned.apk
#   src-tauri/gen/android/app/build/outputs/bundle/universalRelease/app-universal-release.aab
```

`gen/android` is committed. After `cargo tauri android init`, re-apply the
`androidx.fragment:fragment-ktx:1.8.6` pin in `app/build.gradle.kts`
(biometric 1.1.0 can otherwise drag fragment < 1.3 and fail release
`lintVital`). Do not launch a registered `ActivityResult` launcher from
`MainActivity` (a `FragmentActivity`): request codes overflow 16 bits
(`Can only use lower 16 bits for requestCode`). Scanner / file-picker
results must go through a process-wide singleton or a dedicated plain
`Activity`.

Self-hosted relays whose notifier uses a different VAPID keypair pass
`-PveltaVapidKey=<public-key>` (or set `VELTA_VAPID_KEY`) when building
the APK. The default is the upstream chatmail notifier key, so a stock
build keeps working with chatmail relays. The PWA cannot read Gradle and
keeps the same default in `app/js/web-push.js`.

The project uses a **debug keystore** for the signed test APK:

```bash
export JAVA_HOME=/home/pave/jdk/jdk-17
export PATH=$JAVA_HOME/bin:/home/pave/android/build-tools/35.0.0:$PATH

UNSIGNED=src-tauri/gen/android/app/build/outputs/apk/universal/release/app-universal-release-unsigned.apk
ALIGNED=src-tauri/gen/android/app/build/outputs/apk/universal/release/app-universal-release-zipaligned.apk
SIGNED=src-tauri/gen/android/app/build/outputs/apk/universal/release/app-universal-release-signed.apk
KS=/home/pave/android/keystore/velta-debug.keystore

zipalign -p -f 4 "$UNSIGNED" "$ALIGNED"
apksigner sign --ks "$KS" --ks-pass pass:velta123 --key-pass pass:velta123 \
  --out "$SIGNED" "$ALIGNED"
```

Install on the phone:

```bash
adb install -r app-universal-release-signed.apk
```

## Data storage

Account databases, keys, and blobs live in the platform app-data directory:

- Windows: `%LOCALAPPDATA%/org.velta/accounts`
- Android: app-private storage (survives updates, wiped on uninstall)

Logs for the Tauri build:

- Windows: `%LOCALAPPDATA%/Velta/logs/velta.log`
- Android: `/sdcard/Android/data/org.velta/files/logs/velta.log` or the app-private
  `logs/` directory depending on the device.

## Stable release checklist

- [x] Desktop Windows installer works end-to-end.
- [x] Android APK builds and installs.
- [x] Onboarding starts I/O after account creation so messages sync without a restart.
- [x] Event loop (`get_next_event`) + chat-list refresh deliver incoming chats and messages live.
- [x] Safe-area insets keep the UI clear of the Android status/navigation bars.
- [x] Capability files grant Tauri event permissions on desktop and mobile.
- [x] File, photo, video and generic-file sending works on desktop; large messages show a download button that fetches the full body.

## Notes

- The frontend has no bundler. Any change under `../app/` is immediately visible
  in `cargo tauri dev` and in the PWA after bumping the `CACHE` constant in
  `../app/sw.js`.
- `Cargo.toml` pins the core via `path = "../../core/deltachat-jsonrpc"` on Android.
  On Windows the core is the prebuilt `deltachat-rpc-server.exe` sidecar.
- The JSON-RPC surface used by the UI is documented in the core's OpenRPC spec:
  `deltachat-rpc-server --openrpc`.
