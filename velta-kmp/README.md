# Velta KMP client

Native client for **Android + Desktop (Windows/macOS/Linux)** built with
Kotlin Multiplatform + Compose Multiplatform.

**Status (2026-11-21):** work in progress (#192); the Tauri app remains
Velta's shipping Android app. On master this client's Android `versionName` is
**1.1.3** (untagged — the latest published prerelease is `kmp-1.1.2-preview`).
It installs beside the Tauri app (`org.velta.kmp`),
not over it. Draft user-facing unreleased notes: `../.github/release-notes/kmp-1.1.3.md`. N1–N3 and the **#321 visual shell** are complete, and the
0.9.0 / #358 wave is in: pin tray, read position, disappearing timer,
own-profile editor, auto-download / text-only settings, background
catch-up / boot / toggle / UnifiedPush settings, swipe motion, attach
preview and crop/draw editor, floating reply card, chat appearance
(text size, corners, hyphenation, liquid-glass composer), relay and
SOCKS5 message cards, reply threads, and an Android app-lock PIN beside the biometric
lock. The composer has the web's @-mention picker (keys, avatars,
loading row) and bubbles render mention chips, web-style quote
blockquotes, and full markdown (#323–#328 all closed). Quote taps fetch
history to jump beyond the loaded window. Push tokens register through
the standard JSON-RPC surface (the shim intercept is gone). Databases
are encrypted at rest with a key the core never falls back from — a
pre-encryption profile migrates automatically on first start (export,
verify, swap, rollback backup kept) — and the accounts directory opts
out of OS/cloud backups and device transfer. The event loop watches
the core: a wedged process can no longer hang the app behind a live
foreground service. The Android back button
backgrounds the app from the root chat list instead of exiting to the
launcher (deeper layers — menus, threads, pickers — keep their own back
handling). A profile received as a second device posts a note in the
device chat saying where it came from. Local-chat media transfers ride
the end-to-end tunnel (plaintext frames inside QUIC-TLS, so images and
files arrive readable on the other device) and are VLTA-encrypted at
rest by default (#465) — the drawer's "Encrypt stored media" toggle
opts a device out; the toggle never affects the wire. A long
message clamps at 12 lines (Read more / Show less). A
message the core shortened offers Show Full Message… on Android.
Desktop shows a notice for that page. A picture leaves 5dp above its
caption. The menu drawer can turn on Velta Loop; desktop leaves the
engine off. Accounts can delete a profile (not the last one) and sync
only the active profile. Android runs webxdc in a WebView; desktop tells you to use the
web app. N4 release signing is
still open. The client onboards from invites or QR scans, manages relays,
switches accounts, sends with attachments/quotes/reactions (a sticker
keeps its reply quote), renders
images, encrypts its database at rest on Android, locks behind a biometric,
device credential, or PIN, and keeps syncing in the background. Desktop
does not add a PIN and does not encrypt its accounts directory. The default launcher is the official
Velta V on `#0A1A2E` with a near-white ice short stroke; Settings can switch
to the #382 K-badge icon or the earlier Classic KMP (Kotlin-coloured) icon.
Desktop tests
gate every push, plus a real-binary check when `VELTA_KMP_RPC_SERVER` is
set. Debug APKs are signed with the shared `composeApp/debug.keystore`
and take epoch minutes at build time as versionCode — one clock for CI
and local builds, so the newest build installs over any older one; ABI
splits keep the phone APK ~28 MB, and every CI APK carries the core shim
(#334). CI also builds a minified, debug-signed release APK
(`velta-kmp-arm64-release-apk`) — judge FPS only on that artifact, debug
Compose is far slower (#507). Performance work in #507: decoded bitmaps
ride a shared 48 MB LRU cache at display size instead of full-size decodes
on the UI thread, message events refetch just the named message instead of
the loaded window (with `@Immutable` models so unchanged bubbles skip
recomposition), identity fingerprints and UI reloads are cached/paused
sensibly, and a `:baselineprofile` module holds the startup Baseline
Profile generator plus chat-list/history scroll macrobenchmarks (manual,
device required). See [docs/PHASES.md](docs/PHASES.md) for the per-phase
ledger and what's left. Android webxdc runs from the core's blobs in a
WebView. Desktop does not run those apps. The Tauri sandbox server is
not part of this client.

| Surface | Codebase | Status |
|---|---|---|
| PWA (`../app`) | build-less web UI | flagship, unchanged |
| Tauri shell (`../velta-app`) | wraps the PWA | the shipping desktop and Android app |
| **KMP client (this dir)** | Compose UI + JSON-RPC core bridge | **work in progress**, issue #192 |

## Unreleased on master (1.1.3, since `kmp-1.1.2-preview`)

- **Android security and data hygiene:** external `dclogin:`/`dcaccount:`/`dcbackup:` links and shares only pre-fill and require user confirmation (#1169); locked core stop, message deletion and process start wipe decrypted/unsealed caches (#1120, #1148, #1132); attachment saving/opening/video/voice/`.html` preview unseal VLTA blobs with the session key (#1087, #1118, #1136); failed DB-key rollback never prunes an unverified `plain.bak` (#1144).
- **Push and OEM battery reliability:** UnifiedPush wake-ups run in `JobScheduler` `PushFetchJob` past connector unbind and with background connection off (#998, #1000); push settings warn on Velta or distributor battery/background restrictions and open OEM auto-start/background settings with App-info fallback (#1167).
- **App lock and session behavior:** lock controls on Privacy & security (#1113); lock/unlock connect race guards (#1138); unlocked sessions stay open across rotation and background sync reconnect while auto-lock still works (#1158).
- **Webxdc, chat and UI:** Android app bubbles/screens show icon and name, header Back/Close and preserved chat scroll (#1154); background Dash sends avoid clobbering drafts and restore failed sends only to their own chat (#1137); older-page loads guard against account switches (#1149); subscriber counts on owned channels (#1051); light theme and icon/translation updates.
- **Relays:** smart pool with probation, `coreKarma` blend and transition freeze (#1058, #1122, #1128); pool health gates and non-promotion of unhealthy pins (#1110); desktop OS link-state hint into pool online gate (#1187); explicit per-device non-sync hint (#1190); shared JS/Kotlin pool test vectors in `desktopTest` (#1188, set `VELTA_POOL_VECTORS_FILE` for isolated `velta-kmp`-only build dirs).
- **Core updates (2.73.0):** shared quilt now 502 ops across 64 files — batch chat-list first screen (#1175), bounded history seeks (#1173), SQLCipher FTS5 trigram search index (#1185), SMTP failover `From` re-render (#1165), staged native restore preserving DB encryption (#1176), fully encrypted backup auto-detect on import (#1180), byte caps (#1189), non-fresh `MsgsChanged` batch flush (#1194).
- **Chat list and search perf (#1205, #1230, #1216):** `loadChats`/`loadArchivedChats` use one `get_chatlist_all` (`chatlistAll`) RPC with sticky `-32601` fallback to entries + batch (no 50-item page pre-call + eager `missing` storm); batch last messages use per-chat top-1 index seeks; core global search uses bounded newest-first `LIMIT` queries with `MATCH` on the ready index and exact `LIKE` fallback during backfill.
- **Local webxdc serving (#1217):** central-directory index (no per-asset `ZipInputStream` rescan), 32 MiB entry / 256 MiB archive caps, warm cache hits without per-asset RPC, `index.html`/icons delegated to core `get_webxdc_blob` (`min_api` parsed by core), and decrypted archive cache cleared on close, lock and `stopRpcServer`.
- **Push job freshness (#1229):** `PushFetchJob` grace runs once after the last pass (`beforeComplete`, `isCurrent` guarded) and `KEY_LAST_PUSH` is stamped with synchronous `.commit()` before grace/wake release — no longer stamped on push receipt, so failed fetches do not report fresh `lastPush`.
- **Unseal, Dash and app-lock hardening (#1234):** native Dash offer paths restricted to canonical media/`xfer`/`attach-*`/`share-*`/`edits` scopes; native unseal restricted to `unsealed-blobs`/`open-docs` and lock-checked before copy, before rename and per stream chunk; `setAppLocked` sets native app lock immediately on lock/unlock/stop; saves stream straight to output (`unsealBlobToStream`, partial SAF target deleted on failure); `BlobUnseal` cache is a 256 MiB byte-bounded RAM-indexed LRU and message-delete wipes are coalesced and current-account only. `readVideoInfo` still probes via seekable cached file (#1235 follow-up).
- **Relay pool pin and failover (#1224, #1211):** pool default OFF (opt-in), never auto-disables the send pin and re-enables pool-paused pins (`setSendRelay` also re-enables transport); strict pin holds in core even if paused; hard-down swaps bypass 5-min cooldown and multi-swap in one pass; 60 s graduation probes for ungraduated standbys.
- **Core quilt 502 ops / 64 files updates:** encrypted profile-dir staging with ephemeral key, rollback and unpack path/symlink/duplicate hardening plus short-read backup magic (#1203, #1231, #1206 — also in `velta-core`), contentless FTS v2 with chunked background backfill and no `schema_version` write on normal opens (#1208, #1233), one-query `get_chat_storage_bytes` (#1211).

## What works today

- **Onboarding** — stable's welcome splash (#334): Create an account
  (relay address, `dcaccount:`/`DCLOGIN:` code, relay invite link
  `https://<relay>/i/<token>`, or **Autopick the fastest relay** — the
  core's `init_transports` probes its built-in public relay pool and keeps
  the first that answers and configures), Add as a second device
  (`DCBACKUP` code), Restore from a backup (tar / gzip). Step list driven
  by ConfigureProgress, nickname ask, version line and App log footer.
  **Scan a QR code** (welcome screen, Start something → Join, and the
  QR view; CameraX + ZXing, decoded on-device) and invite links
  (`dcaccount:`/`dclogin:`/`dcbackup:`/`openpgp4fpr:`, `i.delta.chat`)
  feed the same paths; a contact/group invite on a fresh install picks a
  relay near the inviter and joins after setup.
- **Relays** — Menu → Relays: one card per transport with C/I/P/D
  capability flags and relay-provided details. Use for sending, stop
  using, enable, or disable (`set_transport_enabled`). Remove still
  confirms; the last relay cannot be removed, and removing the sending
  relay clears that pin. A banner shows when every relay is paused.
- **Accounts** — Menu → Accounts switcher; the core's selected account persists across
  restarts (probed), so the choice survives with zero local storage.
  **Add as a second device** shows a backup QR until the other device
  takes it (cancel stops the transfer). **Export backup** writes a tar
  and asks where to save it. **SOCKS5 proxy**: paste a `velta://proxy`
  link; mail on every account goes through that server until you turn
  it off. There is no saved-proxy list (the shipping app has that).
- **Messaging** — chat list with the #57 category chips (All / Unread /
  People / Groups / Channels / Bots / System, persisted selection, lazy
  bot flags), the full #329 bottom action bar and the side views it
  toggles: Contacts (`get_contacts` + "Show only known contacts"), Calls
  (local ended-call log), Your QR code (the Tauri look: per-domain tabs —
  velta.cc / i.delta.chat / i.deltachat.id / i.gluek.info, plus extra
  hosts from Settings → Invite link domains — every tab draws the same
  white branded square QR + dark V badge, including i.delta.chat; the
  copied link is still that domain's URL, copy/share),
  Search (live filter +
  Archived tab), and Start something (new chat / group / channel with
  real create flows, join invite, add relay, add account); chat view
  (day separators, sender names in groups beside a 42dp kind-single
  avatar — contact color, photo, and fingerprint; member rows are 36dp —
  history on `--bg-chat`, media, quote blocks with
  tap-to-jump (older history loads first, like stable), **Search in
  chat** (header search button or a tapped #hashtag: core fulltext, the
  newest 30 hits, a hit jumps to the message), markdown: bold/italic/underline/code-click-to-copy,
  links, bare links, @mentions, hashtags, invite cards (a deltachat.id
  short link is fetched once) that route to the Join flow), composer
  with drafts, the attach menu (Photo / Video /
  Camera / File / Stickers — camera capture via FileProvider), a
  thumbnail preview of a staged file and a crop/draw editor for
  pictures, and a floating card above the composer for reply, edit and
  attachment. Send later queues this device's text (`velta-send-later` stays
  on unless `"0"`). Android fires one alarm for the next due item, including
  while the app is closed. Desktop sends only while the window is open.
  A pinned-messages tray sits in the chat, with an Unread
  messages line and a go-down button when you have scrolled up. Quick
  reactions, sticker picker, and delivery-state glyphs. Chat rows carry
  the web anatomy: 22%-radius avatar tiles (identity matrix, saved/device
  gradient tiles, photos), list-time stamps, draft/request red previews,
  outgoing ticks, accent-2 unread badge pills (grey when muted). Media
  previews pass the core's own emoji through (no doubled 📷). **Media and
  files**: tap a photo, GIF or sticker for the full-screen viewer (pinch
  zoom up to 8×, double tap 2.5×, drag while zoomed, tap or Back to
  close; a received sticker first offers "Add sticker"); a video plays in the
  in-app player (Stretch, 0.5–2× speed, resumes where you left off; a
  tap plays/pauses); voice and audio play inline on stable's bar (seek,
  1×/1.5×/2×, "00:03 / 00:04"); attach → Voice message records AAC
  (.m4a) with Cancel / Send; tap a file to open it in another app (an original-named copy via
  FileProvider; "No app can open this file" offers Save as…; an HTML
  file opens in the same viewer as Show Full Message…, with JavaScript
  off). A file over 6 MB to a proven 1:1 Velta contact is offered as a Dash
  card instead of an attachment when `velta-iroh-xfer` is on. The bubble
  shows the name and size and can Download, Open, Retry, or Ask for the
  email copy. Open unseals the blob. Android only, when the shim includes
  Dash. Save and Downloads still copy the sealed file. **Links** on Android open in a Custom Tab inside
  Velta (an in-app page when the phone has no Custom Tab provider);
  desktop opens the system browser. Invites still join instead of
  browsing. Link previews are Off, Send a picture, or Load on this device
  (`velta-link-preview`). A chat can override that choice; with no override
  the menu shows the drawer mode. Fetch loads the page on this device. The
  composer shows a draft card. A strict `https://<host>/i/<token>` relay invite and a
  `velta://proxy` link render as a chip and a card; confirm before a
  new account is created or the proxy is stored. `velta://ws` stays
  ordinary text. **Touch
  gestures**: swipe the chat list left/right to step through the category
  chips, swipe a bubble right to reply (arrow + haptic at the commit
  line, spring snap-back), swipe the history left to go back (the list
  peeks underneath; no blink at the end). Thresholds, rubber band,
  axis lock and system-gesture edge zones live in `SwipeRules`; touch
  form factors only, plus Android 14+ predictive back.
- **Settings** — appearance: theme (Auto/Dark/Light/Brutal), the
  "Pure black (AMOLED)" flag, custom accent color (WCAG-checked
  derivation, 8 presets + custom hex), language (English /
  Français / Русский, applied live), and Invite link domains (extra
  hosts under `velta-invite-hosts`; the four builtins stay).
  **Chat appearance** uses the web keys: message text size
  (`velta-msg-font-size`, 10–22), bubble corners
  (`velta-bubble-radius`, 0–14), hyphenation (`velta-hyphens`), and
  on Android 12+ a liquid-glass composer switch
  (`velta-glass-composer`, off by default). The header glass plate
  stays on. The composer switch is hidden on desktop. Auto-download
  limit and text-only mode use the same keys as the shipping app.
  Settings persist per platform under the same keys the web app uses.
- **Security** — on Android, database encryption at rest (Keystore-wrapped DEK →
  in-memory `set_velta_db_key`, patch #178 key contract without env handoff;
  on-disk db verified ciphertext).
  Privacy & security → App lock is the strong biometric or device credential
  (moved from Accounts in 1.1.3, #1109).
  Beside it, an app-lock PIN of 6 or more characters wraps the same key
  (`dbkey.pin.wrap`). Locked means the core never starts. Auto-lock after
  1/5/15 min hidden follows stable's "Lock when hidden" and applies when
  either lock is on. Desktop has no keystore and no PIN. No Windows Hello.
- **Persistence** — resume straight into the chat list on every start;
  the core's accounts dir holds the data, app-level settings ride the
  platform prefs (SharedPreferences / java.util.prefs).
- **Background** — a remoteMessaging foreground service (like stable; no
  Android 15 dataSync time cap) holds the process (screen
  off); an Application class restarts it after boot and after a process
  kill (headless, `am crash` verified). A 15-minute catch-up job fills
  gaps. Settings has **Use background connection** (off skips the
  service, boot start, and periodic wake-ups — UnifiedPush push wake-ups
  still fetch via one-shot `core/PushFetchJob` on master after #998, not in
  the `kmp-1.1.2-preview` APK) and a UnifiedPush distributor
  picker (or Off). Battery-allowance is asked once. Relay-side push
  delivery is still pending.
- **Profile** — the contact sheet: fingerprint identity matrix (or Prism
  tile), media counts, profile key, last seen, notifications and
  disappearing-messages state (the timer is settable here on groups and
  1:1), block/unblock, storage, and (on a 1:1) chats in common. **Edit profile** (from Settings) changes your
  name, picture and description. **Delete profile** asks you to type the
  address and refuses the last profile. **Sync only the active profile**
  is off unless `velta-sync-only-active` is `"1"`. A group profile can rename the group,
  list members, add members, and remove someone other than yourself
  (in an admin group, only the admin).
- **Notifications** — MessagingStyle conversation cards (group title,
  sender, avatars, follow-ups append) per account + chat on a Messages
  channel, for every account (events route by `contextId`); muted chats
  are skipped, and the open chat only while the app is visible; cards
  clear when the chat is opened or read elsewhere; a tap switches to the
  right account and opens the chat. A silent sync notification can
  reopen the app. Visible unseen messages get `markseen_msgs` (read
  receipts). Message alerts and the system toast default on. Replies-only
  defaults off: allow `@`, or the display name as a case-insensitive
  substring. Hiding content shows "New message" and keeps the chat and
  sender names. Call alerts can be turned off; the in-app ring still plays.
  Vibration and Sounds appear only on Android. Sounds off mutes message
  sounds in chats and in notifications; Vibration is its own switch. Each
  sound/vibration mix has its own channel (`messages`, `messages-no-vibration`,
  `messages-no-sound`, `messages-silent`). Read/delivered/failed, reactions, chat and contact changes
  and chat-list events update live (#334). (Background delivery still
  needs the relay-side UnifiedPush notifier.)
- **Look** — `VeltaTheme` built from tokens generated from Velta
  stable's `app/css/main.css` (#318): dark, light, brutal and AMOLED,
  selectable in Settings; Prism person colors and fingerprint identity matrices are
  bit-identical to the PWA (vectors pinned in `PrismIdentityTest`).
  The chat list header has the logo, search, and a relay-status strip —
  one segment per relay in its own state color, with a pull-down detail
  bar (masked relay domains + the sending relay's envelope) and the
  bottom action bar (Chats / Menu) under the list. Bubbles carry the
  Tauri design: sender-side tail corner, in-bubble timestamps with
  per-side meta colors and read-tick blue, media bleeding through the
  padding with 5dp under a picture before its caption, video/file/audio cards with size + duration chips, in-bubble
  reaction pills, mono service messages, and the .day-chip separators.
  The chat header is the web's velta-chat-head: 42dp avatar, name, and a
  status line (member count / last seen / bot), with the chat menu dots
  for every chat. All 96
  chrome icons are web-parity vectors generated from `icons.js` — no
  emoji buttons. The composer and the headers are glass on Android 13+
  (a blur on Android 12, a translucent plate otherwise). The header
  glass continues under the status icons.

## Theme, icons, and strings — all generated from the web source

Three generators keep the KMP client in the web's family; each has a
staleness test that fails CI when the committed file drifts:

```sh
node tools/gen-kmp-theme.mjs     # ui/VeltaTokens.kt   <- app/css/main.css
node tools/gen-kmp-icons.mjs     # ui/VeltaIcons.kt    <- app/js/icons.js (eval'd, no hand copies)
node tools/gen-kmp-strings.mjs   # ui/LangRu.kt, LangFr.kt <- app/locales/*.json
```

`tests/kmp-theme-tokens.test.mjs`, `tests/kmp-icons.test.mjs` and
`tests/kmp-strings.test.mjs` (part of `node --test 'tests/**/*.test.mjs'`)
fail when a generated file is stale; the strings test also fails when an
`L.t("…")` call site has no key in BOTH web packs (the English string IS
the key, per `app/js/i18n.js`; untranslated text stays English).
`Theme.kt` maps the tokens onto Material3 (`ColorScheme`, `Typography`,
`Shapes`); tokens Material has no slot for (bubbles, meta ink, read
ticks, quote names, chat ground…) come from `Velta.tokens`
(`LocalVeltaTokens`). The theme mode + AMOLED flag + custom accent
(WCAG-derived in `Accent.kt`, port of `chat-appearance.js`) are picked
in Settings; `color-mix()` tokens (hover/pressed, call screen) aren't
generated.

## Layout

```
composeApp/src/
  commonMain/    Compose UI + AppModel + VeltaCore facade (PURE Kotlin — no java.*);
                 ChatCategory.kt (#57 buckets) + QrEncode.kt (Nayuki port)
  jvmCommon/     shared JVM: process transport, java.time formatters
  androidMain/   MainActivity (FragmentActivity), AppHolder, foreground service,
                 push receiver, core/PushFetchJob (UnifiedPush wake job, #998),
                 VeltaKeystore/VeltaLock, scan/ (QR camera),
                 SAF picker, JNI shim
  desktopMain/   sidecar spawn, window entry, AWT file picker
  desktopTest/   all tests (scripted transports + real-binary IT)
native/rpc-shim/ Rust cdylib: in-process core for Android (JSON Lines over JNI)
composeApp/proguard-rules.pro — JNI + serialization keeps for R8
```

Agent conventions, build/verify recipes and protocol facts: **[AGENTS.md](AGENTS.md)**.
Phase status and honest gaps: **[docs/PHASES.md](docs/PHASES.md)**.

## Build

```sh
./gradlew :composeApp:assembleDebug                     # Android debug APK
./gradlew :composeApp:assembleRelease                   # minified release APK (R8)
./gradlew :composeApp:packageDistributionForCurrentOS   # desktop installer
./gradlew :composeApp:desktopTest                       # unit tests (+ real-binary IT when VELTA_KMP_RPC_SERVER is set)
```

Requires JDK 21 (and the Android SDK for the Android target). Release
signing reads `keystore.properties` (gitignored) when present and falls
back to the debug key otherwise. ABI splits only (no universal APK):
the arm64 debug APK is ≈ 41 MB, of which ≈ 26 MB is the stripped core
shim (no debug or symbol sections; CI checks this). CI:
`.github/workflows/build-kmp.yml` builds both targets and runs the tests
on every push touching this dir (or `core/`); the `shim` job builds the
Android core `.so` unless the native-lib cache hits (inputs unchanged,
#369), the APK job bundles it and refuses to
upload an APK without it (artifacts: `velta-kmp-arm64-apk` and
`velta-kmp-arm64-release-apk` for Android arm64, plus folder zips
`velta-kmp-windows-x64`, `velta-kmp-linux-x64`, and `velta-kmp-macos-arm64`; the desktop zips are built only when the workflow is started manually, because KMP desktop is experimental),
and `shim-test` runs the shim's
`cargo test`.

## Run the desktop demo

The app spawns `deltachat-rpc-server` and talks JSON Lines over stdio
(accounts land in `~/.velta-kmp/accounts`):

```sh
export VELTA_KMP_RPC_SERVER=/path/to/deltachat-rpc-server   # any recent build
./gradlew :composeApp:run
```

The welcome screen creates an account on a relay (or autopicks one),
adds this device as a second device, or restores a backup. There is no
email/password sign-in.

## Android core shim (P1b)

Android runs the core **in-process** — `native/rpc-shim/` is a small Rust
cdylib (Accounts + CommandApi + yerpc, one JSON-lines session) reached
through JNI (`sendLine` / `onNativeLine`, #357). There is no listening
port, so other apps cannot open the core. Build recipe (WSL, NDK exports) is in [AGENTS.md](AGENTS.md). WSL Gradle must use the Linux SDK (`$HOME/Android/Sdk`); the Windows SDK has `aapt.exe` only.
the CI `shim` job publishes ready-made `.so` artifacts (`velta-rpc-shim-so`,
laid out as `jniLibs/<abi>/`) and every CI APK already bundles them. The files stay out
of git (same rule as the Tauri `binaries/`).
