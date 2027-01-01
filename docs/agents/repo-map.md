# Repo map — full directory tree — agent notes

The full annotated tree from AGENTS.md §2, per-file notes included (AGENTS.md keeps only the top level).

## Directory layout

```
.
├── app/                      # Velta PWA frontend (vanilla JS, no build step)
│   ├── css/main.css          # single stylesheet
│   ├── icons/                # PWA/Tauri icons, including source asset
│   ├── locales/              # #129 UI packs (fr.json, ru.json): key is the English source; blank keeps English
│   ├── js/                   # application logic
│   │   ├── app.js            # bootstrap, chat list, navigation, account switcher, relay status line, multi-relay manager, modals, PWA lifecycle; cold settings surfaces (identity-backup, Android push-settings, PWA web-push) lazy-loaded (#207)
│   │   ├── avatar.js         # contact avatars: fingerprint color-grid identity tiles
│   │   ├── boot-net.js       # pre-app.js error/unhandledrejection net: Diagnostics sink once app.js lives, #boot-error banner before
│   │   ├── chat-view.js      # message history, composer, selection actions, webxdc cards, bot command chips
│   │   ├── glass-composer.js # opt-in liquid-glass composer: Chromium SVG displacement on #main-composer. Off unless velta-glass-composer=1. Not the #304 WebGL prototype
│   │   ├── calls.js          # audio + video calls: WebRTC media + core signaling state machine, Delta Chat-style call screen (screen wake lock held from mic acquisition to releaseMedia; mic + video transceivers before offer/answer; DC data channels iceTrickling/mutedState; Android earpiece/speaker route via call_audio_* → CallAudio.kt — docs/agents/calls.md)
│   │   ├── member-list.js    # chat info member list: <velta-avatar> + name + address, live search (diacritics-insensitive), fixed-height virtual window
│   │   ├── chat-media.js     # chat info Apps/Photos/Videos/Audio/Files <details>: get_chat_media counts, lazy batched loads, virtual list/grid, search; scoped by chatId — contact profiles resolve the 1:1 chat via getChatIdByContactId and a null chatId is refused (the core reads null as ALL chats, #159)
│   │   ├── tauri.js          # the one Tauri-shell bridge: tauriInvoke()/invoke(), isTauri(), isAndroid() (case-insensitive), rustLog(); lazy lookups
│   │   ├── components.js     # local web components on a small in-file base class (<velta-avatar>, <velta-chat-item>, <velta-chat-head>, <velta-video>)
│   │   ├── diagnostics.js    # diagnostics chat store, level filter, velta://diagnostics share link, shared console-style row renderer
│   │   ├── invites.js        # invite-link registry (mirror domains), parsing, short-link expansion, invite cards, settings modal
│   │   ├── invite-cards.js   # in-chat invite cards (chat/group/relay/WS-proxy/SOCKS5 links) + native relay-invite signup in Add account — docs/invite-cards.md
│   │   ├── icons.js          # shared inline SVG set P/ICON (90 canonical glyphs after #1027–#1035; outline default, aria-hidden; drawer icons pure outline); invite = qr (shared Biticon MIT 16-rect glyph); LOOP_SVG/DASH_SVG filled brand marks outside P, data-icon="loop"/"dash" hydrate to them; pruned aliases test-banned — tests/icons.test.mjs
│   │   ├── qr-encode.js      # QR encoder with optimal numeric/alphanumeric/byte segmentation (smaller codes for every QR shown)
│   │   ├── lan-transfer-send.js # LAN 6-digit profile copy sender pure models: lanBannerModel (connecting/confirm/waiting-peer/sending/done/error), lanNearbySummary; persistent card keeps code mounted, explicit Done/Try again (#1005)
│   │   ├── local-chat.js     # local chat core adapter: Proxy interceptor for p2p:<peerId> chats, media transfers/progress, offline queue + auto-flush (see 5.4 / conventions)
│   │   ├── iroh-xfer.js      # #470 Velta Dash ("Dash", internal name xfer) — automatic iroh file transfer policy: >6 MB 1:1 attachments to contacts that announced Chat-Velta-Xfer (core #31) → ticket card (VXFER1:), own or the sender's chatmail relay (never n0), 22 MiB email cap, pre-send route (planRoute), persisted pending offers + sweep (expired → email), resend-by-email rules; engine is src-tauri/src/xfer.rs
│   │   ├── iroh-xfer-ui.js   # #470 Velta Dash glue (header badge + explainer live in app.js): composer route + pre-send planSend/xfer_health, capability echo (empty reaction), file card render/state (waiting/progress/retry/too-large), core-event handling, PWA auto-ask, own-device ask via Saved Messages
│   │   ├── webrtc-loop.js    # PWA Loop over WebRTC data channels (#468): Velta-message signaling (non-trickle, xdc status updates), no TURN, DTLS fingerprint pin, per-contact opt-in, chat + files (OPFS stream / 150 MB memory cap) — engine only, not wired to UI yet; scripts/e2e-webrtc-loop.mjs
│   │   ├── markdown.js       # escape-first message markdown: bold/italic/underline, links, lists + bot command extraction
│   │   ├── image-compress.js # outgoing photo → lossy WebP when it clearly pays (size-gated, renderer-side canvas, #81)
│   │   ├── crop-geometry.js  # image cropper selection math, pure: move, resize from any of the four corners without flipping, new selection — tests/crop-geometry.test.mjs
│   │   ├── relay-retry.js    # #394 which relays a failed message may be retried through: paused relays and the one that failed are out — tests/relay-retry.test.mjs
│   │   ├── bare-links.js     # scheme-less link detection (t.me/x, example.com) for markdown.js: TLD tiers, boundaries (#85)
│   │   ├── mentions.js       # @mentions: "@Name (XXXX)" parser (fingerprint code, rename/duplicate-proof), mentionsMe, composer member picker (listbox) — docs/mentions.md
│   │   ├── hashtags.js       # #hashtag detection for markdown.js (#134): Unicode/Cyrillic, ≥1 letter (#123 is not a tag), word-start only, ≤64 chars
│   │   ├── audio-player.js   # plain-DOM audio player (play, seek, "current / total", full width from first render) for chat bubbles + chat-info Audio rows
│   │   ├── media.js          # media URL helpers: blobfile:// protocol (boot-probed) → loopback server → asset protocol + per-element fallback
│   │   ├── p2p.js            # Local chat UI: drawer toggle, pairing, group modals (Tauri only)
│   │   ├── web-push.js       # PWA Web Push: drawer <details> switch, Notification permission, pushManager.subscribe(VAPID_KEY = notifier key, pinned to UnifiedPushService.kt), token webpush:<endpoint>|<p256dh>|<auth> → wasm set_push_device_token (all accounts), re-registered every boot; iOS 16.4+/home-screen hint (docs/agents/web-push.md)
│   │   ├── push-settings.js  # #140 Android drawer <details> "Push notifications": distributor picker/Off, relay support, last push, registrationFailed (#204) (shell push_status/push_select/push_off in push.rs → UnifiedPushBridge.kt)
│   │   ├── proxy.js          # native SOCKS5 proxies: strict v1/v2 links, drawer/settings, QR sharing, chat cards, diagnostics — docs/socks5-proxy-link.md
│   │   ├── ws-transport.js   # WebSocket transport (Android/Windows): saved proxies, velta://ws links with signed invite tokens, settings sheet — docs/websocket-transport.md
│   │   ├── scheduled.js      # scheduled messages ("Send later"): document ops (mirrored in src-tauri scheduled_store.rs), presets, ScheduledRunner (claim → send → done; no double send) — docs/scheduled-messages.md
│   │   ├── scheduled-ui.js   # Send later sheet (presets + datetime-local), per-chat / global scheduled list, Android exact-alarm prompt
│   │   ├── recent-commands.js # #135 recent "/" bot commands popup + per-(account,chat) history, localStorage
│   │   ├── app-browser.js    # #137 attach-menu recent apps/commands + webxdc catalog mirrors (localStorage)
│   │   ├── i18n.js           # #129 UI language: English source, fr/ru packs, localStorage velta-lang
│   │   ├── read-markers.js   # manual "read up to here" markers per (account, chat), localStorage-only
│   │   ├── qr-actions.js     # QR screen logic: scan-tab/share availability, copy/share link, scanned-code classification (#37)
│   │   ├── share-in.js       # inbound share (#97): text/file payloads; invite and chat links stay on the deeplink router
│   │   ├── qr-scan.js        # code acquisition: paste or camera scan (native BarcodeDetector probed with a 2s timeout, vendored jsQR fallback (`app/vendor/jsQR.js`, minified ~131 KB, loaded on demand) — many Android WebViews ship no Shape Detection API or one whose detect() hangs)
│   │   ├── format.js         # time/size/pageBounds helpers; timeTag/stampTime emit <time datetime>; formatSplashVersion (#127)
│   │   ├── mock-core.js      # in-memory demo core implementing the JSON-RPC surface (NOT in the prod import graph: transport imports it dynamically)
│   │   ├── rpc-core.js       # JsonRpcCore wrapper over transports + event mapping
│   │   ├── velta-strings.js  # Velta wording for core device-chat texts: set_stock_strings overrides (hint 70, welcome 71, update reminder 86, donation 193) applied in init()/reconnect(); "core-welcome-image" label claimed before an account's first configure (no Delta photo). No core/ change — see docs note in §6
│   │   ├── transport.js      # backend auto-detection (Tauri, WebSocket, HTTP, mock)
│   │   ├── transport-worker-wasm.js # wasm transport: hosts the core in a module worker; memfs file passthrough (readCoreFile/readCoreFileList/writeCoreFile), single-tab Web Locks gate
│   │   ├── worker-wasm.js    # wasm worker: OPFS snapshot (memfs tree + SQLite dbs via sqlite_export/import) restored before core init (persist boot FAILS LOUDLY without OPFS — #106); numbered snap-<n> + `current` pointer written last (#123); serialized, awaited after login/restore; memfs file ops
│   │   ├── identity-backup.js # V2.5 identity backup: bundle build/wrap/unwrap (WebCrypto), base64 helpers, backup download name (#104), gzipBytes/gunzipBytes (CompressionStream — returns input unchanged when unsupported; callers detect by identity to decide the .gz suffix)
│   │   ├── ws-relays.js      # PWA websocket relay list; baked VELTA_PWA.wsProxyUrl until a domain is chosen; probeC3Relay (C3 capability probe)
│   │   ├── webxdc-manager.js # webxdc host: opaque-origin sandboxed app overlay, shim postMessage relay, per-instance serials
│   ├── webxdc-host/          # PWA webxdc host: sw-route.js (SW loader route, sandbox CSP) + frame.js (in-frame .xdc loader); KEEP rules in docs/agents/webxdc.md
│   │   ├── link-preview.js   # OG cards; drawer is off / picture / fetch (#88); shellProxy() = fail-closed proxy reader for shell-side fetches
│   │   ├── text-only-mode.js # #300/#310 Text-only mode: unknown/off/all (default unknown), Auto = 1:1 contact requests only, session reveals
│   │   ├── roaming-hint.js   # #302 data roaming → suggest Text-only mode once per episode (never auto-switches)
│   │   ├── lufi.js           # #138 Lufi client logic: SJCL slice encryption (Lufi-web compatible), upload state machine, expiry rules, deletion-token store (node-tested)
│   │   ├── large-file.js     # #138 attach menu "Large file" flow: pick → expiry dialog → progress/cancel → link message; message-info delete
│   │   ├── trackers.js       # drop known tracking query params on paste and on open (#89)
│   │   ├── inapp-browser.js  # opens http(s) message links: PWA new window; Tauri Android Custom Tab → native WebView → system browser; Tauri desktop system browser
│   │   ├── notify-policy.js  # when an already-received message may raise an OS notification (Android posts from Rust; page stays quiet there; `web` flag = PWA path: hidden or unfocused)
│   │   ├── wakelock.js       # screen wake lock for calls + QR scanning: wanters refcount, re-acquired on visibilitychange, silent no-op where unsupported (node-safe)
│   │   ├── load-retry.js     # stall-safe list loads: last-good cache + "Couldn't load — Retry" banner; a failed/timed-out RPC never renders as an empty list (relays, Bots/People chips, chat list) (node-safe)
│   │   ├── typing.js         # composer side of the local-chat typing indicator (ping per keystroke, idle expiry)
│   │   ├── view-transitions.js # View Transitions: phone chat slide (chat-open/-back), two-pane pane crossfade (chat-swap, via chatView.paintTransition), list filter crossfade (chat-cats), media viewer morph (one named element). No API / prefers-reduced-motion / swipe-back / UA back animation = instant. Names only under html[data-vt]; timings are --motion-*/--ease-* tokens. Check: node scripts/e2e-view-transitions.mjs [--shots DIR]
│   │   ├── ui-scale.js       # interface scale applied pre-paint from localStorage (blocking external script, CSP-safe)
│   │   ├── version.gen.js    # generated by tools/bump.mjs — app version constant, do not hand-edit
│   │   └── ui.js             # drawer, modals, context menus, toasts
│   ├── vendor/               # third-party frontend libraries
│   │   └── virtual-scroller.js
│   ├── index.html            # main app shell
│   └── manifest.webmanifest  # PWA manifest (name: "Velta")
│
├── core/                     # Delta Chat core Rust library (upstream copy)
│   ├── src/                  # main library (~64 Rust modules, see core/src/lib.rs)
│   ├── deltachat-ffi/        # C FFI bindings (libdeltachat)
│   ├── deltachat-jsonrpc/    # JSON-RPC API wrapper over the core
│   ├── deltachat-rpc-server/ # stdio JSON-RPC server binary
│   ├── deltachat-rpc-client/ # Python JSON-RPC client
│   ├── deltachat-repl/       # CLI REPL for the core
│   ├── python/               # Python CFFI bindings
│   ├── benches/              # Rust benchmarks
│   ├── fuzz/                 # Fuzz targets
│   ├── scripts/              # CI helper scripts (clippy, deny, tests, wheels)
│   ├── test-data/            # fixtures for Rust tests
│   ├── Cargo.toml            # workspace manifest, version 2.73.0
│   ├── CMakeLists.txt        # CMake install wrapper for libdeltachat
│   └── deny.toml             # cargo-deny policy
│
├── velta-kmp/            # native client, work in progress (Compose, #192)
├── velta-app/            # Tauri v2 wrapper
│   └── src-tauri/
│       ├── Cargo.toml        # depends on deltachat-jsonrpc (path on Android)
│       ├── tauri.conf.json   # frontendDist: ../../app (version mirrors Cargo.toml — Android reads only it)
│       ├── capabilities/     # Tauri v2 ACL (default.json, mobile.json)
│       ├── gen/android/      # generated Android project (cargo tauri android)
│       ├── src/
│       │   ├── lib.rs        # Tauri commands + Android in-process core (Windows sidecar lives in sidecar.rs)
│       │   ├── sidecar.rs    # Windows/macOS rpc-server spawn + stdout JSON-RPC routing (#201/#205)
│       │   ├── push.rs       # UnifiedPush JNI: endpoint, PushFetchJob pushFetchBlocking/stopFetch, registrationFailed in status() (#204/#205, #999)
│       │   ├── db_key.rs     # DEK custody, startup prepare (converts plaintext DBs pre-sidecar), legacy standard marker upgrade (#178/#916)
│       │   ├── standard_migration.rs # legacy cutover sweep & recovery (#889); convert-to-standard retired at command level (#916)
│       │   ├── win_hello.rs  # Windows Hello KeyCredentialManager DEK wrap (Windows only)
│       │   ├── log.rs        # bounded drop-newest logger; LOG_ENABLED default OFF; boot: always writes (#196/#197)
│       │   ├── p2p.rs        # Local chat Tauri glue: managed state, commands, p2p-event sink (engine: packages/velta-p2p)
│       │   ├── proxy.rs      # saved SOCKS5 proxies + shared proxy_url keeper; backup detachment; WS mutual exclusion; stale DNS-listener cleanup
│       │   ├── proxy_android.rs / proxy_desktop.rs / proxy_store.rs # in-process / sidecar platform layers + several saved proxies, one or none active
│       │   ├── ws_transport.rs # WebSocket transport: local SOCKS5 listener tunnelled over the PWA's WS proxy (invite token at the handshake), health-checked, started before IO
│       │   ├── scheduled.rs / scheduled_store.rs # scheduled messages: native store + send runner (Android alarm via ScheduledAlarm.kt)
│       │   ├── lufi.rs       # #138 Large file: proxy-aware (fail-closed) minimal WebSocket client for Lufi /upload, slice reads, config/delete
│       │   ├── bin/          # p2p-hub.rs — headless terminal hub (debug helper)
│       │   └── main.rs       # Tauri entry point
│       └── build.rs
│
├── deltachat-backend/        # Prebuilt deltachat-rpc-server binaries
│   ├── windows-x86_64/
│   └── android-arm64/
│
├── (signing material moved 2026-11-04 out of the repo tree:
│   │                           C:\Users\pave\secrets\velta — CI recreates
│   │                           signing/ fresh from repo secrets)
├── design/                   # token snapshot of app/css/main.css (HTML + SVG); restamp header with APP_VERSION
├── docs/agents/              # per-subsystem agent notes (webxdc, relays,
│                              p2p/local chat, android-shell, media,
│                              onboarding, security-triage, large-file, calls, web-push) — referenced from §5/§11
├── docs/as-built-architecture.md # product snapshot at cd59531 (2026-10-13); no implementation plan
├── docs/design-tokens.html       # generated swatches + WCAG pairs (tools/gen-design-tokens.mjs, #182 slice 2a)
├── docs/design-components.html   # generated component preview (tools/gen-design-components.mjs, #182 phase 2a)
├── docs/web-components-audit.md  # UI semantics/a11y/progressive-rendering audit (2026-10-06)
├── docs/web-components-plan.md   # phased fix plan for that audit (quick wins → tests)
├── docs/modals-audit-and-plan.md # modal/overlay/popup inventory + native <dialog> plan
├── docs/native-elements.md       # where native HTML elements can replace custom JS/ARIA
├── docs/accessibility-and-keybindings.md # DC Desktop shortcut reference, Velta keyboard/a11y audit + plan (K1–K8, N1–N13)
├── docs/test-two-instances.md    # run two isolated desktop instances (identifier patch, sidecar, CDP automation) for 1:1/Dash testing
├── docs/iroh-layer-plan.md        # iroh second layer over chatmail: iroh folder + chip, link protocol, dedup, calls, phases (proposal)
├── docs/research/iroh-layer-research.md # what core 2.62's iroh exposes (webxdc realtime, backup), keys, calls, upstream, wasm — file:line cites
├── docs/research/android-native-hybrid-ui.md # Android native chat list/history + WebView for the rest: options, cost, WebView hotspots, recommendation (research)
├── docs/research/archive/PLAN-PWA-WEBSOCKET.MD # archived PWA plan; Architecture C shipped; production-core wasm gate stays open
├── docs/research/archive/PLAN-UNIFIEDPUSH.MD   # archived Android UnifiedPush plan (#110); current behavior in docs/agents/web-push.md
├── docs/research/wasm-core-mail-proxy-spike.md    # wasm spike log, day-by-day — status header = current state
├── docs/research/wasm-core-landing-checklist.md   # landing gate: every ⬜→✅ box; master core/ stays stock until green
├── docs/research/wasm-core-lock-landing-plan.md   # ordered review/merge steps for the core/Cargo.lock diff at landing
├── docs/pwa-self-host.md          # host your own wasm PWA; Quick start = clone branch pwa-dist; origin A + WS proxy on B
├── docs/relay-modules.md          # install / configure / uninstall: invite-only signup and the WebSocket proxy
├── docs/websocket-transport.md    # WebSocket transport for Android/Windows: velta://ws links, saved proxies, signed invites
├── docs/deploy-pwa-websocket-proxy.md # one-command server deploy guide (tools/deploy-ws-proxy.sh)
├── docs/socks5-proxy-link.md      # SOCKS5 link v1/v2, QR-alphanumeric path form, confirmation + sharing
├── docs/scheduled-messages.md     # Send later: design, Android exact/inexact alarms, Doze limits
├── docs/invite-cards.md           # invite cards in chat + relay-invite signup
├── docs/mentions.md / reply-threads.md / chat-appearance.md / settings-transfer.md # feature notes
├── docs/research/websockify-c3-deploy.md          # C3 runbook: deploy the websockify-c3 relay, verify, RELAY_WS_URL e2e
├── docs/research/wasm-patches/   # 10-patch wasm series (series.txt, VENDORED.md, pinned locks + PROVENANCE); 0011 = blob sync_fs + memfs open_blob (PWA attachments, #261); README = e2e rules (attachment round-trip, IncomingMsg vs MsgsChanged, #271/#272)
├── packages/attachment-crypto/ # velta-attachment VLTA format (#22 / #178): wrap + seekable 64 KiB chunks; native only
├── packages/velta-p2p/       # velta-p2p: the ONE Velta Loop engine (iroh QUIC 1:1 + groups + folder zips + at-rest vault), shared by the Tauri shell (p2p.rs glue) and the KMP rpc-shim (loop_host.rs JNI glue); host hooks: Sink::Events callback, set_logger, set_attachment_key_provider, zip::set_uri_opener (Android SAF)
├── packages/velta-wasm/      # MPL wasm wrapper — README = local wasm-pack build + e2e recipes
├── packages/velta-cli/       # velta: CLI + TUI on the in-process core and db-key-core (#928); optional graphics feature; CI velta-cli.yml (cli-v* tag releases + package files); README = install, usage, security
├── scripts/build-pwa.mjs         # C4 PWA dist builder (app/ + wasm assets + pwa-config.js + precache SW + wasm.br/gz sidecars not in PRECACHE); refuses a wasm without sqlite_export unless --allow-no-db-persist — §4.2.1; ship snapshot is git branch pwa-dist
├── scripts/relay-invite/         # invite-only signup: invite.py CGI (interstitial + claim) + invite-tool.py CLI + README (deploy/features/troubleshooting) — deployed to the private relay (§4.2.1 relay-list bullet)
├── scripts/verify-pwa-dist.mjs   # PWA dist rig: 10 checks (boot, OPFS persist incl. sqlite/, SW, identity-backup surface)
└── tools/                    # build-builtin-xdc.mjs (app/builtin/*.xdc from app/webxdc/*), icon generation, WSL APK build/sign helpers,
                              serve-dev.py (no-cache static server for app/)
                              rpc-screen-trace.mjs (round-trip/byte/parse-ms tracer, #799 results in docs/json-rpc-contract.md, #1013)
                              bump.mjs (the one version bump), deploy-ws-proxy.sh (one-command server deploy:
                              docs/deploy-pwa-websocket-proxy.md; has `invite NAME --uses N`, revoke)
```

Not tracked (local runtime/build artifacts): `accounts/` (local core account
databases), `*.apk` builds, `signing/*.keystore`.

## Root AGENTS §2 package tree lines (verbatim)

```
├── packages/db-key-core/     # velta-dbkey: plaintext↔SQLCipher prepare/convert/rollback, raw storage-mode marker (#178; one VeltaEncrypted mode since #916)
├── packages/velta-cli/       # velta: CLI + TUI linking the vendored core and db-key-core in-process (#928); optional --features graphics; own Cargo.lock; default profile dir org.velta.cli (own CLI keyring service; desktop profile only via --desktop-profile/--data-dir, never by default); QR/LAN 6-digit PIN transfer from the phone; update check reads versions.txt first (releases API fallback), `velta update --rollback` restores `<exe>.prev`; CI velta-cli.yml (PR tests + packager smoke test; master/tag builds; cli-v* tag GitHub Releases + minisign-signed SHA256SUMS.txt/.minisig + package archives/.debs — flags pinned per tag class with a post-publish gate, never claim the repo Latest); README = install, usage and security
```

New agent topic files from 2026-12-28 AGENTS restructure: `docs/agents/quilt-ops.md` (per-op quilt table + core Rust rules/module map), `docs/agents/security-model.md` (DEK/custody/CSP/webxdc full security text), `docs/agents/design-rules.md` (full §6.4 visual rules), `velta-kmp/docs/agent-ui.md`, `velta-kmp/docs/agent-protocol.md`, `velta-kmp/docs/agent-layout.md` (KMP UI/protocol/layout prose moved from `velta-kmp/AGENTS.md`).
