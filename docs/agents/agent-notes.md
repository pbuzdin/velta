# Notes for agents (operational rules) — agent notes

Extracted from AGENTS.md §11 verbatim (the dated operational log). The distilled always-in-context rules remain in AGENTS.md §11.

## Notes for agents (operational rules)

Per-subsystem narratives live in `docs/agents/*.md` (webxdc, relays,
onboarding, p2p/local chat, android-shell, media, read-receipts) — read the
relevant one before touching that subsystem (calls: `docs/agents/calls.md`). The entries below are cross-cutting
do-not-regress rules; dates mark when the lesson was learned.

- **Phone modals keep the bottom bar; inner scroll is fine (2026-10-18,
  Pavel's decision)** — below 600px, non-compact modals opened from the chat
  list stop above the bottom action bar (`body:not(:has(.app.chat-open))
  .modal:not(.modal-compact) { height: calc(var(--dvh) - var(--list-bar-h)) }`,
  cee7084); the bar stays visible, dimmed under the scrim. Do NOT make them
  cover the bar / go "truly full screen" (ec910ce did, reverted). Nested
  scroll areas inside a modal (About's device-info `<pre>`, the chat-info
  member list) are allowed — do not add rules or checks that forbid them.
  Guarded by `tests/narrow-viewport-css.test.mjs` and
  `scripts/e2e-narrow-overflow.mjs`.

- **Chat appearance (2026-10-18)** — drawer section after Theme: message
  text size (10–22 px, step 0.5 because the stock size is 15.5), corners
  (0–14), accent (8 presets + `<input type=color>`), hyphenation switch.
  Stored per device (`velta-msg-font-size`, `velta-bubble-radius`,
  `velta-accent`, `velta-hyphens`) and applied pre-paint by the classic
  `js/chat-appearance.js` (also pins `data-theme` early). Rules: bubble
  sizes/radii go through `--msg-font-size` / `--radius-bubble|tail|quote|media`,
  never new literals (reaction chips: `.msg-reactions` font-size
  `calc(var(--msg-font-size) * 16 / 15.5)`, em spacing, `tests/reactions-scale.test.mjs`); accent-colored text/fills use `--accent`,
  `--on-accent`, `--accent-tint`, `--out-link`… (defaults = the old
  literals) so a custom accent reaches them — a new hard-coded
  `rgba(90,162,230,…)` is rejected by `tests/chat-appearance.test.mjs`.
  `deriveAccent` holds every text pair at 4.5 : 1; brutal keeps its own
  palette. Each `.msg-text` carries `lang` (`text-lang.js`) for
  `hyphens: auto`; machine text (links, e-mail spans, hashtags, code) stays
  `hyphens: manual`. Detail + platform hyphenation matrix:
  `docs/chat-appearance.md`. The same drawer holds **Liquid glass composer**
  (`glass-composer.js`, off by default): see the v1.5.9 UI motion row. Do not
  paint a second fill on `.composer-input-wrap` while `.glass-on` is set.

- **Settings export / apply (2026-10-18)** — `js/settings-transfer.js` is the
  single whitelist (`SETTINGS`: export key → localStorage key, parse,
  write). Drawer "Export settings to Saved Messages" sends one
  `Velta settings v1 (YYYY-MM-DD)` text to the self-chat (chat-list
  `kind:"saved"`, else `createChatByContactId(1)`); manual only, never call it
  from a timer or on settings change. The bubble gets "Apply these settings"
  only in the saved chat, `from === 1`, not forwarded / not a saved copy, and
  only if `parseSettings` accepts it. Apply = diff modal (settle before close)
  → `applySettings` → `refreshAfterSettingsApply` (live: theme, scale,
  appearance, bar, categories, `glass-composer`, core `media_quality` /
  `download_limit` / `mdns_enabled`). Parser: no eval, header first, every line `key: value`,
  `(note)` or blank, else the whole block is rejected; limits 4096 chars /
  80 lines / 200 per line; unknown keys ignored, invalid values skipped,
  numbers clamped. Accent is written without `#` (it would become a hashtag
  button). A new pref is exported only if it is a UI choice that makes sense
  on another device: add it to `SETTINGS`, otherwise to
  `EXCLUDED_STORAGE_KEYS`; never relays, transports, push, proxy/tunnel,
  keys, addresses, bcc_self or device info. Tests:
  `tests/settings-transfer.test.mjs`; doc: `docs/settings-transfer.md`.

- **Read-receipt lifecycle (2026-10-02, #59 follow-up)** — a "stuck single
  tick" is almost always the peer never opening the chat on-screen: the only
  MDN trigger is the watermark `markseen_msgs` in the open chat, and
  notification replies do not fire it. Diagnose from the raw core state
  (`get_message`), never from the UI; the recipe + raw-RPC probe live in
  `docs/agents/read-receipts.md`. Related trap: after editing `app/` the
  debug exe can still serve OLD renderer assets until
  `cargo clean -p velta-app` (§4.3).

- **Event-storm hardening (1.3.23)** — the failure was a core event storm
  re-rendering chat history endlessly. KEEP: rpc-core `_onLine` runs the
  late-response hook only for entries the 240 s backstop already rejected
  (running it for live entries doubles every event); chat-view
  `onMsgUpdated` calls `onItemHeightDidChange` only for mounted rows and
  SETS the new row signature for unmounted ones (deleting it made every
  duplicate event retake the full changed path); `_renderItem` seeds
  `_rowSigCache` at build time (removing it makes the first duplicate
  update rebuild mounted rows); `onMsgsChanged` coalesces refetch bursts
  (`tailRefetchGapMs`) and self-heals delivery-state ticks (keep `state`
  in the condition — a dropped event left a sending spinner stuck for
  hours); `refreshRelayStatus` coalesces connectivity-driven polls. Tests
  shrink these via instance knobs, never by deleting the gates.
- **Boot error net (1.3.26+)** — `js/boot-net.js` loads before every other
  script and routes errors into the Diagnostics sink once app.js is alive,
  `#boot-error` before that; `boot()` is stage-isolated (`uiLive` — see
  §5.1 app.js bullet).
- **Audio calls (1.3.26+, calls.js)** — the core does encrypted call
  signaling (place/accept/end ride as messages; `place_call_info` is the
  caller's SDP offer, `accept_call_info` the answer — raw SDP, non-trickle
  ICE) and the WebView does media (RTCPeerConnection + getUserMedia, ICE
  from the core's `ice_servers()`); events map to incoming-call /
  outgoing-call-accepted / incoming-call-accepted (`fromThisDevice: false`
  = another device accepted — stand down) / call-ended. The WebRTC/DOM
  adapter is injected into CallManager so
  `tests/call-state-machine.test.mjs` runs headless — keep it injected.
  Desktop mic grant needs `--use-fake-ui-for-media-stream` (wry denies
  permission requests by default — only clipboard is allowed); Android
  needs RECORD_AUDIO in the gen manifest, granted by wry's
  RustWebChromeClient (CAMERA likewise for video calls). Video calls since
  2026-10-20 (next bullet + docs/agents/calls.md).
- **Calls: mic track + Android audio route (2026-10-19, #141)** — the
  "dead microphone" was never a permission problem: calls.js opened the mic
  but never called `pc.addTrack`, so every offer was recvonly and no RTP
  left the device on any platform. KEEP `addLocalTracks()` BEFORE
  `createOffer` (caller) and AFTER `setRemoteDescription(offer)` / BEFORE
  `createAnswer` (callee); mute = `track.enabled` only. Pinned by
  `tests/call-audio-route.test.mjs` and `scripts/e2e-call-audio.mjs` (two
  CallManagers over real WebRTC in headless Chromium, fake mic; fails on 0
  packets or a non-sendrecv SDP — run it after touching calls.js). Android
  route: `CallAudio.kt` via `call_audio_start/speaker/stop` (lib.rs, cached
  class like Battery): MODE_IN_COMMUNICATION, earpiece by default (headset
  wins), `setCommunicationDevice` on API 31+ / `setSpeakerphoneOn` below,
  proximity screen-off lock on the earpiece, MODE_NORMAL on stop. The
  WebView itself flips the mode to the loudspeaker when capture starts, so
  the route call MUST follow getUserMedia, and stop MUST follow the track
  stops (never "restore the saved mode" — it is already IN_COMMUNICATION).
  Speaker and Earpiece (`aria-pressed`, fixed labels, only the active one
  highlighted) show only where the route adapter is supported (Tauri +
  Android); desktop/PWA hide both. Video
  calls would default to the loudspeaker (`defaultSpeakerOn`). Call traces
  (`[call] …`) go to the Diagnostics chat only with VELTA_DEBUG; native
  lines are logcat tag `VeltaCallAudio`. Details: docs/agents/calls.md.
- **Video calls + Delta Chat interop (2026-10-20, #141)** — the core
  carries ONE offer and ONE answer (no renegotiation) and `has_video` is
  only a label. So, like deltachat/calls-webapp: every offer (audio calls
  too) has an audio AND a video transceiver, sendrecv; the camera toggles
  mid-call with `replaceTrack` on that video sender; negotiated data
  channels id 1 `iceTrickling` and id 3 `mutedState`
  (`{audioEnabled, videoEnabled}`) are created on both sides before
  offer/answer. KEEP all three — dropping the video transceiver makes the
  camera impossible later in the call, dropping mutedState makes DC show
  our frozen/black frames. Remote video shows only when its track is
  unmuted AND mutedState did not say videoEnabled:false. Camera on →
  loudspeaker, off → earpiece, as `auto` switches (a headset keeps the
  audio). The header video icon is hidden below 480px (the chat name had 0px
  at 320px @1.15 — `scripts/e2e-narrow-overflow.mjs` chatinfo-contact
  timed out); phones use ⋮ → Video call. The call screen is built once per
  call (the `<video>` elements must survive re-renders). Run
  `scripts/e2e-call-audio.mjs` after any calls.js change.
- **PWA calls (2026-10-20, #141).** The wasm core dispatches every call RPC. An empty `ice_servers` (no tunnel DNS) falls back to turn.delta.chat by hostname in `safeIceServers()`. The speaker button is hidden. Calls ring only while a tab is open. `scripts/e2e-call-wasm.mjs` needs outbound IMAP/SMTP or a C3 tunnel (see docs/agents/calls.md).
- **Call cards (post-1.4.38, issue #8)** — call messages (core viewtype
  `Call`, mapped to "call" in `_mapViewtype`) render as a call card in the
  chat instead of the stock text string: direction + state + duration from
  `rpc-core.callState` (`call_info`; state kinds Alerting/Active/Missed/
  Declined/Canceled/Completed{duration}), red tint for missed/declined.
  States are cached per msgId (`_callStateCache`, cleared on account
  switch) because rows re-mount on every scroll pass — a new per-call RPC
  per remount would multiply. Mock answers with Completed + the stored
  duration; a demo call message lives in the Ada chat.
- **Message id cache race (2026-10-22).** `RpcCore.getMessageIds` caches a
  chat's id list; an invalidation (IncomingMsg/MsgsChanged/…) bumps
  `_msgIdGen`, and an answer whose fetch started before that bump is
  returned but NOT cached. Caching it hid a new message from history, even
  across reopen, while the chat list showed it. Test:
  `tests/thread-counts-live.test.mjs`. The "row mNNN rebuilt" diagnostics
  line now logs only real content flips (reply count, mention, transfer
  changes go to debugLog).
- **Reply threads (2026-10-22, VENDORISSUES #14) — docs/reply-threads.md.**
  Counts come from the core (`get_reply_counts`, exact even with unloaded
  pages); without the #14 core only when `hasMore` is false (window counts
  would under-count). Each counted bubble shows a passive
  `.msg-replies-count` in the meta row (phones, ≤600px; plain meta color,
  never a tap target) and a round `.msg-thread-btn` beside the bubble
  (right of incoming, left of outgoing; 32px disc in a 44px hit box,
  `aria-label="Show N replies"`). The button and the bubble share
  `.msg-thread-line` (`flex-wrap: nowrap`, `flex: 1 1 0`) so a wrapping
  `.msg-row` cannot drop the button under the bubble on a phone. The line
  also has `min-width: 50%` (223afd6, 1.4.88): with only `min-width: 0` its
  flex basis was 0, so a full-width `.unread-sep` / `.read-marker` in the
  same row fit beside it and the bubble collapsed to one letter per line
  (`tests/thread-line-collapse.test.mjs`). Shown
  from `THREAD_BUTTON_MIN_REPLIES`
  (chat-view.js, one constant — set 2 to require >1). The button and the
  menu's "Show replies" open the **thread panel**: a non-modal
  `role=dialog` bottom sheet after `#history-scroll` (70% of the chat view,
  own `.thread-body` scroll, header = "Thread · N replies" + the quoted
  original + close). History stays visible above it, the composer stays
  below, locked to the parent (quote re-locked after each send, quote-bar
  X hidden). Escape (panel or composer) and the close button close it;
  focus moves to the close button on open and back to the opener on close.
  Closes on chat switch and parent deletion. Rows inside the panel render
  with `{ inThread: true }` (no side button). Tests:
  `tests/reply-counts.test.mjs`.
- **Unread category chip (2026-10-22).** The chat list's category bar has
  an Unread chip that cuts across the kind chips (any kind can be unread),
  hideable like the others and part of the swipe cycle; its empty state
  reuses "No chats in this category". Tests: `tests/categories-bar.test.mjs`.
- **Chat open position + go-down (post-1.4.38, issue #14; read tracking
  1.4.40)** — open() lands on the manual read marker or the first unread
  message (`get_first_unread_message_of_chat`; the "Unread messages" line
  rides inside that row as `unreadFirst`), else the tail — see §5.1 "Read
  tracking". `_settleScroll(computeTop, reassert)` re-asserts the target on
  a 40 ms TIMER — rAF is unusable here (occluded windows never fire it, and
  that includes headless checks) and the target row may render late
  (computeTop returns null → hold position); `_settling` blocks seen-marking
  until it ends. The go-down button shows whenever the view is away from
  the bottom (it used to appear only on new arrivals — effectively never for
  manual scrolls); its click marks the chat read and settles to the tail
  (`_jumpToLatest`, which first reloads the tail page when the window was
  opened mid-history). Never replace the settling with a single scrollTop
  write: the virtual scroller's async layout wins and the jump silently
  lands mid-history.
- **Modal async flows (1.3.35)** — settle BEFORE close: `showModal`'s
  `onClose` resolves the flow's promise with null, so `close()`-first
  silently drops results (it swallowed every successful QR scan once).
  Always `finish(result); close();` — never the reverse.
- **Never open the Android soft keyboard over the camera** — any scan flow
  must `blur()` inputs while scanning and refocus only when returning to
  paste mode (`qr-scan.js` gates its initial `focus()` on the camera being
  unavailable).
- **CSS `display` beats the `hidden` attribute** — a styled element with
  `hidden` stays visible; add explicit `.foo[hidden] { display: none }`
  when toggling a styled container via `hidden` (bit the splash panes).
- **Never use native `prompt()`** — group creation asks via a `showModal`
  input (`askGroupName`).
- **Component prop defaults (Elena rule, retired)** — the vendored Elena
  library is removed; `VeltaElement` treats every prop as a plain string
  (no `typeof`-driven JSON coercion), so the old "never declare a prop
  default as `null`" rule no longer applies. Declared field defaults are
  now just initial values.
- **Message ids are numbers** — `_resendTail`/`onMsgsChanged` compare ids
  with `>`; string ids silently drop messages from the append-only filter.
- **Overlay/BACK conventions (1.3.36+)** — every fullscreen overlay (HTML
  viewer, webxdc, in-app browser, image lightbox) pushes ONE `{velta:…}`
  history entry on open; WryActivity's OnBackPressedCallback calls
  `mWebView.goBack()` when it can, so BACK pops the entry and a `popstate`
  listener tears the overlay down (app.js treats a revealed
  `{velta:"chat"}` as keep-the-chat). Close buttons and programmatic
  closes consume the entry via `history.back()`; reopening an already-open
  overlay REPLACES its entry (back-then-push races and loses it).
- **Update banner (1.4.14+, shell-side since 1.4.16)** — boot fires
  `checkForUpdate()` (ui.js, fire-and-forget). Inside Tauri the latest
  version comes from `get_latest_version` (lib.rs, ureq, the GitHub
  version.txt URL, 5 s timeout). The page must not fetch that URL:
  GitHub's CDN sends no CORS header and CSP `connect-src` has no github
  host (§8). Since 1.4.86 the browser branch fetches same-origin
  `/version.txt` (`UPDATE_CHECK_URL`); release.yml copies that file to the
  site root. A relative `version.txt` would request `/web/version.txt`
  and 404. Do not re-add github CSP hosts. Newer remote → drawer-bottom banner
  with Download APK + `.update` pulse on
  `#bar-menu` (box-shadow animation, no layout shift; disabled under
  `prefers-reduced-motion`). No banner when versions match, offline, or
  empty response (pre-1.4.14 releases carry no version.txt).
  Android (#60): the banner button downloads in-app —
  `download_update` (lib.rs, ureq streaming into the app cache dir,
  `update-download` progress events, URL built shell-side from the
  version so GitHub stays the only hardcoded reach; it first deletes older
  `Velta-*-arm64.apk` files from the cache dir so failed/old downloads do not
  pile up) — then
  `install_update` JNI → `UpdateInstall.kt` (FileProvider URI over the
  cache dir + ACTION_VIEW package-archive; needs the
  REQUEST_INSTALL_PACKAGES manifest permission). No browser detour;
  falls back to `plugin:opener|open_url` when the shell lacks the
  commands or the download fails. Desktop keeps the updater-plugin
  one-click path (`selfUpdate`).
- **Interface scale + theme (1.4.2+)** — `MainActivity` pins the WebView's
  `textZoom = 100` (system font scale otherwise applies text-only zoom
  that inflates text out of the px-sized boxes); scaling is app-owned via
  drawer radios (zoom on `<html>`, `velta-ui-scale`, applied pre-paint by
  the external `js/ui-scale.js` — the CSP forbids inline scripts). Root
  zoom multiplies viewport units but not percentages: the shell stays
  percentage-based (`100dvh` pushed the list bar off-screen, 1.4.14), the
  vendored virtual-scroller carries the `__vsZoom` rect normalization
  patch, and `applyUiScale` dispatches `resize` so the scroller re-measures
  (1.4.14). `text-size-adjust: 100%` on html neutralizes font boosting.
  Since 2026-10-18 `js/chat-appearance.js` also sets `data-theme` before
  first paint (from `dw-theme`); app.js `applyTheme` owns it after boot.
  Theme radios (auto/dark/light; auto is the default for fresh installs)
  and scale radios apply in place — never `rebuildDrawer()` on a radio
  change, it would close the drawer. Keyboard vs header: see
  docs/agents/android-shell.md (1.4.17).
- **Build environment** — core cargo commands run in WSL (native Windows
  cargo fails in openssl-sys: MSYS perl lacks
  `Locale::Maketext::Simple`); the Windows sidecar exe is built by
  `build-windows.yml` on tag push, so stale local binaries in
  `velta-app/src-tauri/binaries/` refresh only at release. Never build the
  Android APK with that directory present (Tauri bundles it verbatim:
  +22 MB of Windows PE in every APK); `tools/wsl-android-build*.sh` delete
  it as a guard.
- **WSL is the core + Android sandbox, NOT the desktop target** — the WSL
  checkout has no GTK/gobject dev libraries, so `cargo check`/`cargo build`
  of `velta-app`'s desktop target dies there with
  `Package 'gobject-2.0', required by 'virtual:world', not found`
  (gobject-sys pkg-config). Desktop Tauri builds/`cargo check` for
  `velta-app` run natively on Windows (vendored `tools/strawberry-perl` +
  `tools/nasm` on PATH, and kill a running `velta-app.exe` + its sidecar
  first — os error 32, §4.3).
- **PowerShell 5.1 mangles inline code — write scripts to a file.** Passing
  anything non-trivial inline (`node -e "…"`, multi-line JS, `&&`, `$`,
  embedded quotes) through a PowerShell command line gets re-parsed by
  PowerShell's grammar and fails with confusing parser errors — put the
  code in a temp `.mjs`/`.ps1` file and run that. Same grammar rule for
  calling executables: a QUOTED path must use the call operator —
  `& "C:/path/tool.CMD" args` — because `'path' args` alone is a string
  followed by tokens ("Unexpected token" parser error). Also
  cosmetic-but-noisy: `cargo check 2>&1 |` makes PowerShell print
  `NativeCommandError` walls for cargo's normal stderr progress — a
  `Finished` line means success; don't mistake the noise for failure.
  Encoding pitfalls are a separate rule (§11 "Encoding").
- **Scope guards** — `core/` is a large vendored upstream copy: avoid
  changing it unless the task is fixing/extending the core itself.
  `velta-app/src-tauri/gen/android` is generated EXCEPT the hand-maintained
  `AndroidManifest.xml`, Kotlin sources and
  `res/xml/network_security_config.xml` — edit those by hand, regenerate
  the rest.
- **Version bumps** are one command: `node tools/bump.mjs <version>` — it
  rewrites the `velta-app` package version in `velta-app/src-tauri/Cargo.toml`
  (+`Cargo.lock`), regenerates `app/js/version.gen.js` (the PWA/mock
  fallback ui.js imports), and mirrors the version into `tauri.conf.json`.
  The conf field is load-bearing for Android: tauri-cli's Android build reads
  only the conf field for `tauri.android.versionName/Code` (no Cargo
  fallback) — a missing conf version ships the APK as versionCode 1 /
  versionName "1.0" (the v1.4.58 regression). Desktop builds and
  `release.yml` use Cargo.toml. Each release commit notes both.
  Then hand-update `velta-app/README.md` "Current stable version" to match
  (`tests/release-version-pins.test.mjs`, #200) — bump.mjs does not touch it.
  README/velta.cc download links are version-less and NOT bumped:
  `release.yml` also uploads stable-named copies `Velta-android-arm64.apk`,
  `Velta-macos-universal.dmg`, `Velta-windows-x64-setup.exe`, linked as
  `https://github.com/pbuzdin/velta/releases/latest/download/<name>`. The
  versioned assets, `.sig` files and `latest.json` (updater) are unchanged —
  never rename those.
  After the release, job `website-version` copies `version.txt` to the
  `website` branch and rewrites velta.cc's "Latest release: vX.Y.Z" text.
- **Version prep without tagging (2026-12-29)** — `bump.mjs` covers Tauri/PWA
  only; KMP bumps `versionName`/`packageVersion` in
  `velta-kmp/composeApp/build.gradle.kts` (plus `velta-kmp/AGENTS.md`,
  `velta-kmp/README.md`, `velta-kmp/docs/agent-ui.md` current-version lines)
  and CLI bumps `version` in `packages/velta-cli/Cargo.toml` + its `velta-cli`
  block in `packages/velta-cli/Cargo.lock`. Keep `velta-app/README.md`
  `Current stable version` and regenerated `docs/design-tokens.html` /
  `docs/design-components.html` stamps in sync (test-enforced). Draft notes
  for `<tag>` live at `.github/release-notes/<tag>.md` (`v1.5.18.md` is
  consumed by `release.yml` once a `v*` tag exists; `kmp-1.1.3.md` and
  `cli-v1.0.4.md` are manual body sources — KMP needs
  `--prerelease --latest=false`, CLI needs `--latest=false`; `velta-cli.yml`
  tag pushes default to `--generate-notes`). Never run `release.yml`
  `workflow_dispatch` just to test: it **creates and pushes the tag**. For
  non-tag test builds use `workflow_dispatch` on `build-android.yml`
  (`side_by_side=true` → `org.velta.test` "Velta Test", artifact
  `velta-android-test` / `Velta-Test-<ver>-arm64.apk`, persistent release
  keystore), `build-windows.yml` (`warm_only=false` → NSIS/MSI artifact
  `velta-windows`) and `build-kmp.yml` (APK artifacts
  `velta-kmp-arm64-apk` debug and `velta-kmp-arm64-release-apk` minified
  debug-key-signed, plus dispatch-only desktop zips).
- **README convention** — every `##` section below "Screenshots" is wrapped
  in `<details><summary>…</summary>` with a blank line after `</summary>`,
  so the front page stays short.
- **Releases** — `release.yml` is the single tag→release path (`v*` tag
  push or manual dispatch; branch pushes build nothing — do not re-add
  `push:` triggers to the reusable workflows, and no per-job
  `concurrency` blocks: inside a reusable-workflow call `github.job` is
  empty at group-evaluation time, so android and windows collapse into one
  group and cancel each other — that killed the 1.4.6–1.4.8 releases). It
  publishes `Velta-<version>-<abi>.apk`, `version.txt` (the update-banner
  feed), `Velta_<version>_x64-setup.exe` and `latest.json` (the Windows
  self-update manifest — must stay the last-uploaded asset), writes
  `changelog.md` ("What's changed in Velta <tag>" + user-facing
  conventional commits only — feat/fix/perf/refactor/revert; the rest are
  skipped) and `announce.md` (same minus the compare link, plus a
  "Download" tag link; rides a workflow artifact to the notify
  job, which posts it to `ntfy.gluek.info/velta_changelog`). Hand-written
  highlights or thanks for a tag go in `.github/release-notes/<tag>.md`
  (optional); both texts print it above the commit list. The commit range
  starts at the newest earlier tag that HAS a published GitHub release
  (`gh release view`), so a tag whose run failed (v1.4.66: Windows/macOS
  dead-code error) is skipped and its changes land in the next notes. The keystore
  lives outside the repo tree since 2026-11-04
  (`C:\Users\pave\secrets\velta`; CI writes `signing/` fresh from secrets) and the four `ANDROID_KEY*` repo secrets — losing both
  means installed APKs can never be updated again.
  `build-windows-cross.yml` is manual-dispatch only.
- **Windows self-update** — the desktop banner button drives
  `tauri-plugin-updater`: it fetches `latest.json`, verifies the minisign
  signature, runs the NSIS installer and relaunches (`tauri-plugin-process`).
  The updater keypair lives outside the repo tree since 2026-11-04
  (`C:\Users\pave\secrets\veltaelta-updater.key` + password file) and the `TAURI_SIGNING_PRIVATE_KEY*` repo secrets — losing
  them kills the updater for every future release. Only installer installs
  self-update; a bare copied `velta-app.exe` does not.
- **JSON-RPC compatibility** — when changing the RPC surface, the PWA
  (`rpc-core.js`), the Python RPC client and any external consumers must
  stay compatible. WATCH: request-body field CASING is a silent trap —
  serde ignores unknown fields, so a renamed/renamed-back input field
  (`viewType` vs `viewtype`) vanishes without an error (see the Stickers
  bullet in §5.1; `sendMessage` now sends both casings). WATCH a second
  silent trap: ARGUMENT COUNT/SHAPE. The core answers a null where a Vec
  is expected with `invalid type: null, expected a sequence`, while
  `[accountId, [null]]` (null element) says `expected u32` instead — map
  a wire error to its exact position by probing the released rpc-server
  with hand-built params:
  `printf '{"jsonrpc":"2.0","id":1,"method":"delete_messages","params":[0,null]}' | DC_ACCOUNTS_PATH=<existing tmp dir> deltachat-backend/windows-x86_64/deltachat-rpc-server.exe`
  (deserialization happens before the account lookup, so no real account
  is needed). That recipe identified the local-chat Proxy's dropped `ids`
  argument (post-1.4.35 fix — docs/agents/p2p.md).
- **Core 2.60 relay removal** — relay removal is immediate (the core
  refuses only the last relay and re-elects sending, informing contacts
  via keyupdate); `set_transport_unpublished` no longer exists — never
  reintroduce it. Check COREUPDATE.md §7 on every core upgrade (example:
  mails the core fetches and ignores must still be marked seen on the
  server, or IMAP idle re-fetches them forever).
- **Privacy** — zero analytics/telemetry (verified against the codebase
  2026-09-15; the only documented exception is the Windows WebView2
  install bootstrap). Keep it true.
- **Frame theming (1.3.34)** — the HTML viewer and webxdc iframes are
  themed via `color-scheme`, injected per frame (srcdoc `<style>` /
  `?velta-theme=` + `documentElement.style.colorScheme`) because the
  iframe element's scheme only paints the canvas. Device chats
  (`kind === "device"`) hide the composer.
- **Error toasts go to Diagnostics (1.4.30)** — every error-path toast in
  app.js/chat-view.js routes through `errToast(text, ms)` (toast +
  `diagnosticsSink.append(`error`, ...)` → Diagnostics chat + velta.log). Toasts
  vanish in seconds; sink rows persist. New error toasts MUST use errToast,
  and plugin-invocation failures should include the resolved argument
  (e.g. the absolute path) in the message — that is what made the open_path
  bug diagnosable in one round-trip.
- **Frontend click/spacing plumbing (1.4.30)** — four failures hit in one feature;
  all four are permanent rules:
  1. `window.open`/target=_blank is silently swallowed by wry on desktop — nothing
  opens, no error. The working desktop path is the opener plugin (`plugin:opener|open_url`,
  `opener:default` capability; see `openExternal()` in chat-view.js and the update banner).
  2. Tauri desktop links go to the system browser (`openInAppBrowser` uses the
  opener plugin there). The in-app iframe overlay it once warned about is
  removed (unreleased v1.5.15); the PWA opens links in a new window.
  3. DOM inserted ASYNC (link-preview cards) is invisible to per-anchor wiring
  done at row build — wire click handling by DELEGATION at the row level.
  4. The virtual scroller inline-writes `style.paddingTop/Bottom` onto `.history
  every layout pass; spacing rules must target `.history-scroll`, never `.history`.
  Also: inline `onclick` attributes die under the CSP (no `unsafe-inline`) — wire
  listeners in DOM code, never as HTML attributes.
- **Article card (#252) is not on master** — removed in 1.5.3 (PR #276)
  and archived on `feat/article-card-252`. Do not re-land it piecemeal.
- **Collapsible chat list (#282)** — `app/js/list-collapse.js`: a floating
  chevron above the list bar's Menu button, rendered only at the two-pane
  breakpoint (`(min-width: 721px)`, same as the layout). It and Ctrl/⌘+B
  toggle `.app.list-collapsed` (the sidebar slides out via margin-left and
  is made `inert`; the chevron rotates 180°). State is `velta-list-collapsed`
  in localStorage (layout, so not in settings export). While collapsed, the
  button carries a `.ci-badge` with the unread count of chats that aren't
  muted. The slide is disabled under prefers-reduced-motion. Contrast screen:
  `list-collapsed`.
- **Opening file attachments (1.4.30, three-step lesson)** — the tap on a
  downloaded non-media file failed three ways before it opened; all three
  layers must be correct together:
  1. COMMAND permission: `opener:default` does NOT include open_path —
  `opener:allow-open-path` must be listed in BOTH capability files
  (platforms rule, §4.3).
  2. PATH SCOPE: the bare permission ships ZERO scope entries; the plugin
  computes fs_scope.is_allowed(path) AND any(Entry.matches_path_program) —
  an empty allow list denies EVERY path (“Not allowed to open path”).
  The permission must be an object with an allow scope; Velta allows
  `$APPLOCALDATA/accounts` + `/**` (all attachment blobs live there).
  3. ABSOLUTE path: the scope matches absolute paths only. The core's
  `filePath` is relative to the accounts dir — `_openFile` resolves it
  against `window.veltaAccountsDir` (get_accounts_dir, set at boot) first.
  4. DECRYPTED COPY (#279): blobs are VLTA-encrypted under hash names, so
  never open the blobdir path. `openAttachmentFile` calls `open_document`,
  which decrypts to `open-docs/<random>/<original name>` (desktop:
  AppLocalData, scope `$APPLOCALDATA/open-docs/**`; Android: cache dir via
  the FileProvider + `FileOpen.kt` ACTION_VIEW, "no-app" -> toast with
  Save as…). Copies older than a day are swept on each open. PWA: pdf/text
  open as a blob URL in a new tab, other files download. Android media stays
  in the lightbox, HTML in the sandboxed iframe (`documentOpenPlan`).
  5. SHOW IN FOLDER (#279): desktop Tauri only (`canShowInFolder`: hidden
  on Android and in the PWA). The message menu item makes the same
  `open_document` copy and reveals it, selected, with
  `plugin:opener|reveal_item_in_dir` (`{ paths: [copy] }`, allowed by
  `opener:default`). It reveals the decrypted temp copy (swept after a day),
  never the ciphertext blob.
  Debug order: reproduce → read the resolved `capabilities.json` under
  `target/<target>/release/build/velta-app-*/out/` → error toast now carries the
  resolved path. Verify with a REBUILT binary — config fixes never reach a
  running/installed app.
- **A section header can swallow functions (1.4.35)** — a duplicated
  `/* ---- deeplinks ----` divider whose `*/` was lost turned everything up
  to the NEXT divider's closer into comment text: `node --check` still
  passed, grep still "found" the definitions, and at runtime every
  fresh-install account creation died with "Setup failed:
  askNotificationPermission is not defined" (shipped in v1.4.34/1.4.35;
  addAccountFromInvite/deeplinks were dead the same way). After inserting
  dividers or moving top-level functions, run
  `node --test tests/app-source-integrity.test.mjs` — it comment-strips
  app.js and asserts the pinned definitions still exist outside comments.
- **Removed imports can kill untested UI paths in release (1.4.80)** — the
  action-bar rework removed `showContextMenu` from chat-view.js's ui.js
  import believing the message menu was its only caller, but the ATTACH
  menu still called it: every attach click died with "showContextMenu is
  not defined", the suite stayed green (no test walks the attach path),
  and it shipped. Two defenses since 1.4.81: the source-integrity suite
  asserts every ui.js export referenced in chat-view.js/app.js appears in
  that file's ui.js import (run the same file after ANY import pruning —
  it catches referenced-but-not-imported names), and the rule of thumb:
  grep the WHOLE consumer file for a name before deleting its import —
  the reworked feature is never the only place a shared helper is used.
- **Sending dashes can lose their terminal events (post-1.4.36)** — the
  relay line's send-activity bookkeeping (`rpc-core _trackSending/
  _untrackSending`) cleared only on MsgDelivered/MsgFailed, but the Android
  background poller consumes those events while the app is hidden, a
  transport reconnect drops mid-flight events, and a pending message deleted
  before delivery never emits one — the dashes stuck forever (user reports).
  Two defenses live in rpc-core: `reconcileSending()` (wired to visibility
  resume and velta-core-status connected) re-checks tracked ids via
  get_message, and a 90 s backstop (`sendingBackstopMs` knob) force-clears a
  stuck set. Any new send-like path (e.g. resendMessage) must re-track.
  Contract + pins: docs/agents/relays.md, tests/send-activity.test.mjs.
- **No built-in Yggdrasil, and the chatmail core stays mandatory** (#29 and
  #31, closed wontfix 2026-09-30). Mail already goes through one proxy URL
  (`proxy_url` in `core/src/net/proxy.rs`: HTTP CONNECT, SOCKS5, or
  Shadowsocks). A Yggdrasil node stays a separate app; do not vendor one,
  and do not add the Proxies drawer that issue asked for. The core is the
  database and the message model. `core/src/transport.rs` is one IMAP/SMTP
  relay, not a plugin slot. Local chat wraps the booted core and does not
  replace it. The opt-in SOCKS5 proxy list reuses that one `proxy_url` and
  never overrides a proxy the user set; Stop removes the keeper-owned proxy
  from every profile. The archived Android DNS tunnel used the same ownership
  rule (before 1.4.85 Off only switched routing and the proxy stayed, so sends
  stalled ~60 s on a dead proxy, #175). A profile with no relay is the welcome splash's "Enter local
  chat…". Detail: docs/agents/relays.md, docs/agents/p2p.md.
- **Encoding (2026-09-23)** — every text file is UTF-8 without BOM; no
  exceptions. On this Windows checkout the ANSI codepage is CP1251
  (Cyrillic), and tools that read or write with the default encoding —
  PowerShell 5.1 `>`/`>>`/`Out-File`/`Set-Content`/`Get-Content`, `cmd`
  redirection, some editors — silently turn `—` (U+2014, bytes `E2 80 94`)
  into `вЂ”`, `…` into `вЂ¦`, `→` into `в†'`, box-drawing into `в”‚`,
  and emoji into `рџ¤¦`. This corrupted ~570 runs across README.md,
  AGENTS.md, main.css, mock-core.js, sw.js, Cargo.toml and lib.rs (all
  repaired 2026-09-23). NEVER let a PowerShell 5.1 pipeline write a
  source or docs file: use `-Encoding utf8` explicitly, or write from
  WSL/bash, or use an editor/API that writes UTF-8 by default. If you
  ever see `вЂ`, `в”`, `В§`, `рџ` or any stray Cyrillic inside English
  prose, STOP and fix the encoding of the whole write path before
  committing — never "patch" the visible characters only. **Reading counts
  too**: `Get-Content` without `-Encoding` decodes as CP1251 and
  `Set-Content`/`Out-File` round-trips the damage back to disk — the v1.4.26
  version bump re-mojibaked `sw.js`/`Cargo.toml` exactly this way (the BOM
  check passed, the content was already corrupted; caught by an external
  PR). Read AND write with explicit UTF-8, or use the edit tools / WSL.


- **Reaction surfacing is switchable per device (#851, 2026-12-16)** —
  reactions never reorder or badge the chat list (hidden rows), their only
  list presence is the summary overlay; `ui.velta.reaction_preview`
  (quilt ops in `tools/apply-core-patches.py`, gate in
  `Summary::new_with_reaction_details`, the `Result` is `?`'d) silences it,
  mirrored from the web/KMP drawer "Reactions" section
  (`velta-reaction-preview`, written through `set_config`). `ConfigSynced`
  cannot carry a `ui.*` key and `ChatlistChanged` only refreshes order, so
  `set_ui_config` emits `ChatlistItemChanged { chat_id: None }` and both
  clients refetch the rows. KMP writes the key only when the stored
  off-ness differs: unset stays on (zero extra `set_config`, `OnboardingTest`
  keeps its call list) and off → switch account → on writes `"1"` back.
  In-chat notice rows (`velta-reaction-notices`, renderer-only) live in
  `app/js/reaction-notices.js` / KMP `ReactionNotices.kt` — one per
  (message, reactor), ids + emoji only (name and snippet resolve at render),
  same emoji keeps its timestamp, a day expires a row, capped at 100/account.
  The preview switch is hidden when `backendKind === "worker-wasm"`; the
  gate op is not in the wasm series, so the PWA core would ignore it.


- **Single VeltaEncrypted storage mode + KMP desktop boot fix (#915, #917, merged 2026-12-24)** —
  #917 lands the first slice of #916 ("from unsafe Delta Chat to Velta secure storage"):
  plaintext `standard` storage (#889) is retired as a default and live destination on
  keyed shells. `resolve_storage_mode` (`packages/db-key-core`) returns `VeltaEncrypted`
  for fresh/unmarked and `standard`-marked installs while `read_storage_mode` stays raw
  for cutover sweeps. Tauri `startup_with_progress` / `android_startup` rewrite a `standard`
  marker to `velta-encrypted` and take the normal keyed `prepare` path; KMP's
  `CorePlatform.ensureEncryptedStorageModeForBoot()` does the same and boots `standard`
  trees `StorageBoot.Keyed`. In-place upgrade works because both hosts already ran pre-open
  `prepare` (`sqlcipher_export` of `Plain` DBs) and core `Context::open` with our key spawns
  `migrate_plaintext_blobs` — #911's claim that KMP in-place opt-in could not work was
  false (`start_core` in `velta-kmp/native/rpc-shim/src/lib.rs` already called
  `db_key::prepare`). Plaintext conversion destination is refused in code too
  (Tauri `PLAINTEXT_STORAGE_RETIRED` in `convert_to_standard_storage`, `can_convert: false`,
  `convertBtn.hidden = true`; KMP `storageConvertSupported() = false`, `showStorageConvert`
  false, `StorageBoot.Keyless` removed), while interrupted old cutovers keep their original
  `sweep_interrupted_cutover` and KMP `RestoreConverting` / `ArchiveConverting` /
  `RestoreLegacy` recovery rules and `velta-encrypted-legacy` explicit delete. KMP removed
  the `isAppLocked` / `spawnRpcServerWithKey` `standard` bypasses so leftover PIN/bio wraps
  lock and unlock real upgraded DBs. Still keyless: KMP Compose Desktop (no DB-key custody,
  `storeSealing()` false). The core device message on encrypted profiles still mentions the
  old Convert-to-standard sentence — quilt text cleanup is a later #916 slice.
  Real sidecar process regression tests live in
  `velta-kmp/native/rpc-shim/tests/plaintext_upgrade.rs` (spawn `CARGO_BIN_EXE_velta-rpc-server`
  on temp dirs: keyless DB + plaintext blob → SQLCipher + VLTA with data intact and `plain.bak`
  pruned; wrong DEK never converts or overwrites). Shim runtime tokio worker and `block_on`
  stacks are now 16 MiB because debug `add_account` overflowed tokio's 2 MiB default stack on
  Windows. On Windows native debug `cargo test` runs, Strawberry Perl must lead `PATH` for
  OpenSSL builds AND test binaries can hit the Windows test-harness 2 MiB default stack
  (`0xC00000FD`) unless `RUST_MIN_STACK=33554432` is set — CI Linux does not need that env.
  #915 fixed KMP Windows desktop blank window at boot: shim `velta-rpc-server` requires
  `VELTA_ACCOUNTS_DIR` (exits 2 otherwise), not `DC_ACCOUNTS_PATH` alone; `Platform.kt` now
  sets both, `ProcessRpcTransport` drains stderr on a daemon thread (4 KB Windows pipe
  otherwise stalls the child), and `AppModel` `bootFailed` renders `status` + Retry on
  `Screen.Booting` (`connecting` drops BEFORE `bootFailed` so an immediate Retry is not
  dropped). KMP desktop runs from `Velta.exe` in a packaged folder need `createDistributable`;
  CI's Windows `velta-kmp-windows-x64.zip` artifact is still an uncompressed tar from
  `tar -a -cf` fallback when `zip` is absent on the runner (extract with `tar` / 7-Zip, not
  Windows Explorer) — separate CI packaging cleanup still open.

- **Docs sync for unreleased master after v1.5.16 (2026-12-25)** — master is
  Tauri 1.5.17 / KMP 1.1.2-preview, untagged, on core 2.73.0; the quilt is
  398 ops across 55 files (new since the tag: #889, #799, #896, #852, #924,
  #898). PR #930 merged the Velta CLI/TUI `packages/velta-cli` (#928): binary
  `velta`, core in-process, key never from argv or env, terminal output
  sanitized, profile lock probed, `graphics` feature off by default; CI
  `velta-cli.yml` uploads Linux x86_64, macOS arm64, Windows x86_64 and
  Android arm64 (Termux) test zips. KMP desktop previews build only on a
  manual `workflow_dispatch`. db-key-core clears the upgrade markers once the
  encrypted database is verified, so a used encrypted database is never
  rolled back to the old plaintext, and a rollback quarantines the WAL files.
- **Velta CLI/TUI releases and package managers (2026-12-26)** — PRs #941–#951
  landed CLI account creation (`create --auto` / `--relay`, TUI welcome with
  **Autopick fastest relay** or **Enter relay domain**), profile transfer /
  receive (`DCACCEPT`, LAN PIN + QR, `R` in TUI), `velta update` self-update
  (`src/update.rs`) and TUI upgrades (single-pane portrait layout, Velta dark
  tokens without pure black/white, mouse default on with `--no-mouse` opt-out
  and Shift+drag copy, bottom hotkey bar always on with status row above,
  read-only chats enforced via `Chat::can_send`, message row selection with
  `r`/`R`/`Ctrl+R` replies and quote bars, `@` mention picker with Velta
  `@Name (CODE)` tokens, `/` local command menu (`/new` `/group` `/add`
  `/invite` `/join` `/receive` `/help` `/welcome` `/say`; never auto-run on
  insert; drafts kept on failure; `/new` `/group` `/join` work with zero
  selected chats), `Velta CLI` window title (`SetTitle("Velta CLI")`) and
  `Velta · Chats` list title, `Ctrl+↑`/`PgUp` older and `Ctrl+↓` newer history
  paging alongside `j`/`k` row selection). Invite QR and `velta qr` now emit
  `https://velta.cc/join/?…` links (same payload rule as
  `app/js/invite-domains.js`), and `/join` / `/new` normalize those links back
  to `OPENPGP4FPR:` for core `join_securejoin` (core's `qr.rs` only parses
  `i.delta.chat` and `OPENPGP4FPR:`). Version is `1.0.1` (`Cargo.toml` must
  equal the tag without `cli-v`; `velta update` only tracks `cli-v*` tags, not
  desktop `v*` tags). CI #946/#947 skip JS/browser tests on CLI-only paths and
  skip 10+ min release builds on PRs (PRs run `test`: fmt, clippy `-D warnings`
  with/without graphics, tests, `velta-transfer` and the `build-packages.sh`
  smoke test). Pushing tag `cli-vX.Y.Z` on the merged master commit runs
  `velta-cli.yml` (`test`, 4-platform release builds incl. `aarch64-linux-android`
  NDK bionic binary, `publish`) to create GitHub Release `cli-vX.Y.Z` with raw
  `velta`/`velta-graphics` binaries + `SHA256SUMS.txt` + its minisign signature
  `SHA256SUMS.txt.minisig` (used by `velta update`, do not rename these assets)
  plus package files and `SHA256SUMS-packages.txt`
  from `packages/velta-cli/scripts/build-packages.sh`. `SHA256SUMS.txt` is
  signed in `publish` with minisign 0.12 (prehashed Ed25519, checksum-pinned
  tarball — not minisign 2.x SLH-DSA) using environment secret
  `CLI_MINISIGN_SECRET_KEY` on GitHub Environment `cli-release` (custom
  deployment tag policy `cli-v*` only, no branches). Pubkey `SUMS_PUBLIC_KEY`
  in `update.rs` is compiled into clients and checked by `minisign -R` +
  `minisign -V -H -Q` (trusted comment `Velta CLI <tag> SHA256SUMS.txt`) before
  upload; `velta update` verifies signature and that tag-bound trusted comment
  with `minisign-verify =0.3.0` (`allow_legacy = false`) before parsing sums or fetching
  the binary and refuses unsigned releases. Key rotation breaks updates from
  existing binaries; offline backup of the private key is required (GitHub
  secrets are write-only). Package managers are
  updated by scheduled workflows **inside each package repo** (no cross-repo
  PATs): Homebrew formula `Formula/velta-cli.rb` in `pbuzdin/homebrew-velta`
  (every 20 min, tests `brew install` on macOS ARM and Linux), Scoop bucket
  `pbuzdin/scoop-bucket` `bucket/velta-cli.json` (every 20 min, verifies
  `scoop install` on Windows) and APT repos in `pbuzdin/velta-packages` on
  GitHub Pages at `https://pbuzdin.github.io/velta-packages/{linux,termux}/`
  (every 15 min; `amd64` for Debian/Ubuntu with `Depends: libdbus-1-3`,
  `aarch64` for Termux; verifies Docker `apt install` and `/system/bin/linker64`).
  Termux APT install command is for arm64 (`aarch64`) apt-based Termux on its own
  shell only: pacman Termux `pkg` calls `pacman` and ignores `sources.list.d`, in
  `proot-distro` `$PREFIX`/`pkg` point nowhere, and `pkg update` runs `select_mirror`
  (`set -e`) before `apt update`, so a main-mirror outage aborts `pkg update` before
  third-party repos — `apt update && apt install velta-cli` skips that precheck.

- **Releases / KMP all-platform preview (`kmp-*`):** `release.yml` is the Tauri
  release path (`v*` tag push builds Android APK + Windows + macOS + Linux and
  creates the release with `.github/release-notes/<tag>.md` prepended to the
  conventional-commit list; manual dispatch refuses an existing tag). Tags
  are lightweight on the merged master commit (`v1.5.16` and
  `kmp-1.1.1-preview` share `ab3c159`). `build-kmp.yml` has no tag trigger and
  no GitHub Release job: KMP desktop jobs (`velta-kmp-linux-x64`,
  `velta-kmp-windows-x64`, `velta-kmp-macos-arm64` folder zips, no macOS x64)
  build only on `workflow_dispatch`. To ship a KMP preview for all platforms at
  the same commit as a Tauri release: merge the release-notes PR first, push
  lightweight `vX.Y.Z` and `kmp-<versionName>` tags on that merged master
  commit, let `release.yml` run from `v*` and run
  `gh workflow run build-kmp.yml --ref <kmp-tag>` in parallel, then
  `gh release create kmp-... --prerelease --latest=false` with the minified
  release APK `velta-kmp-arm64-release-apk` (fallback-signed by the committed
  `debug.keystore`, so it installs over older KMP previews) plus the three
  desktop zips and `SHA256SUMS.txt`. Never omit `--latest=false` on `kmp-*` or
  `cli-*` releases: GitHub has one `/releases/latest` slot per repo, and desktop
  `releases/latest/download/latest.json` + `version.txt` update checks break
  if a CLI or KMP release takes it (this is what happened to `cli-v1.0.1`).

- **Canonical icon set after icon-sheet review (2026-12-28, #1027–#1039)** —
  `P` (`app/js/icons.js`) and `VeltaIcons.kt` hold 90 glyphs; pruned aliases
  must NOT be re-added (`tests/icons.test.mjs` pins them undefined):
  `dash`/`loop`/`check`/`playDiag`/`videoPlay`/`downloadTray`/`downloadBar`/
  `bell`/`markRead`/`otherRelay`/`dotsVertical`/`openExternal`/`imageQuality`/
  `relaySend`. Brand marks `LOOP_SVG` and `DASH_SVG` live outside `P` and are
  filled — `data-icon="loop"`/`"dash"` placeholders must go through
  `hydrateIcons` (replaced to `LOOP_SVG`/`DASH_SVG`), never `P.loop`/`P.dash`.
  `qr`/`invite` share one Biticon MIT `QR_GLYPH` (`P.invite === P.qr`, 16
  `<rect>`s, no `<g transform>`); keep Biticon license in
  `velta-kmp/THIRD_PARTY.md` when touching it. KMP `ChatMenu.kt` maps legacy
  model keys `"bell"`/`"markRead"` to `VeltaIcons.notifications`/`tick2` —
  keep model keys stable even when icon fields rename. Always regenerate
  `VeltaIcons.kt` with `node tools/gen-kmp-icons.mjs` (never hand-edit).

- **Android push wake must run in a JobScheduler job, never on the push
  service scope (2026-12-28, Tauri #999, KMP #998)** — UnifiedPush's connector
  drops its wake lock when `onMessage` returns and unbinds ~5 s later, so a
  20–30 s cold fetch launched and forgotten on a service/model scope gets
  frozen or killed. Both shells hand wake-ups to a one-shot `PushFetchJob`
  (job id `0x564E` in both — two DIFFERENT classes: `org.velta.PushFetchJob`
  in Tauri `gen/android`, `org.velta.kmp.core.PushFetchJob` in KMP). Push
  fetches call `background_fetch_once(true)` / `catchUpFetch(..., push = true)`
  so "Use background connection" off never blocks push delivery (only
  periodic wakes skip `SkipOff` / fallback). Tauri rule: never stamp
  `last_push_ms` before fetching — commit it in `endWake` only after a
  successful fetch, otherwise a frozen fetch self-certifies push "healthy"
  for 6 h and disarms the `BackgroundFetchJob`/FGS fallback. Keep `beginWake`
  /`endWake` paired in `try/finally` so wake count and partial wake lock never
  leak on exceptions. Do not document or cherry-pick open follow-ups (#1000)
  as landed until merged.

- **LAN 6-digit sender flow card must keep PIN visible and never auto-close
  on done (2026-12-28, #1005)** — on Tauri `lan-transfer-send.js` / `app.js`,
  update banner text via `lanBannerModel` (`role="status" aria-live="polite"`);
  do NOT rebuild the card per phase or remove the 6-digit code node during
  `confirm`/`waiting-peer` (users still read it on the peer screen). `done`
  stays open with explicit **Done**; `error` offers **Try again** back to the
  nearby list. Nearby section stays visible with **Rescan** and its poll
  timer starts even when initial scan start throws. CLI/TUI receiver prompts
  must interpolate `tap.sender_name` (senders can be PC, tablet or phone) —
  never re-hardcode "your phone".

---

## Disk cleanup and rebrand path notes (from root AGENTS §2.1)

Moved verbatim from root AGENTS.md on 2026-12-28 during the AGENTS budget restructure (relative links adjusted for docs/agents/).

### 2.1 Disk cleanup — safe-to-delete folders (10 GB+ rule)

Any folder below can hit tens of GB. When a folder in this table exceeds
**10 GB**, deleting it is always safe; it is fully regenerated by the next
build (cost: a cold rebuild):

| Folder | Typical size | Regenerated by |
|--------|--------------|----------------|
| `velta-app/src-tauri/target/` | 20–45 GB | `cargo tauri dev` / `cargo tauri build` in `velta-app/src-tauri/` |
| `core/target/` | 10–25 GB | any `cargo build`/`test` in `core/` (WSL) |
| `core/target-win/` | ~2 GB | sidecar build (§4.3.3 recipe, `CARGO_TARGET_DIR=target-win`) |
| `core/target-android/` | ~0.6 GB | android cross builds (§4.3.3) |

Measured 2026-09-26: the whole Velta tree held ~43 GB of target dirs; deleting
all five reclaimed 51 GB on C: (Windows `AppData/Local/Temp` gave ~4 more) and
the next local APK build succeeded from scratch.

Never delete for space: `velta-app/src-tauri/binaries/` (Windows sidecar,
see §4.3), `deltachat-backend/` (prebuilt RPC servers), `core/test-data/`
(test fixtures), `signing/` (keystore).

> **Rebranding note:** this checkout predates the Velta rename, so older docs,
> scripts and muscle memory may reference pre-rebrand paths. The Tauri shell
> lived at `delta-web-app/src-tauri/` — that directory is GONE; the shell is
> `velta-app/src-tauri/` (this document already uses only the current names).
> Two pre-rebrand identifiers also linger on machines that ran old desktop
> builds: `%LOCALAPPDATA%/chat.delta.desktop.tauri` and `deltachat-tauri` are
> dead leftovers — current builds use `org.velta` (see §9.2). The WSL build
> sandbox `~/velta-android-build/velta-app/` (workspace scripts in the parent
> directory) was migrated from `delta-web-app/` to the current name; because
> cargo fingerprints embed absolute paths, the first build after the rename
> recompiles from scratch.
