# Velta — Agent Guide

This document is written for AI coding agents that need to work on the Velta
project. Read it first. It describes the repository layout, technology stack,
build/test commands, and conventions as they actually exist in this checkout.

> **Scope note:** This repository is a Velta-specific workspace layered around a
> copy of the upstream [Delta Chat core](https://github.com/chatmail/core)
> (version `2.73.0`). The `core/` directory is effectively a vendored copy of
> that Rust project. Wrapper code for Velta's own clients lives in `app/`,
> `velta-app/`, and `deltachat-backend/`.

---

**Shipped in v1.5.17** (2026-12-27). It is everything on master after `v1.5.16` (2026-12-18), on core 2.73.0 (quilt 398 ops across 55 files). User-facing notes are `.github/release-notes/v1.5.17.md`; the engineering summary is [docs/agents/release-history.md](docs/agents/release-history.md). The Kotlin preview at the same commit is prerelease `kmp-1.1.2-preview` (`versionName` 1.1.2-preview, desktop package version `1.1.2`, package `org.velta.kmp` installed beside the Tauri app): a GitHub prerelease carrying the minified arm64 APK plus Windows x64, Linux x64 and macOS Apple Silicon app zips (`--prerelease --latest=false`, so `/releases/latest` stays the Tauri release).

**Unreleased on master:** master sits at the released Tauri 1.5.17, KMP 1.1.2-preview / desktop 1.1.2 and CLI 1.0.3 versions on core 2.73.0 (quilt 398 ops / 55 files — no version bump, no new release or `cli-v*` tag since 2026-12-27). Landed since v1.5.17: UnifiedPush wake jobs (`PushFetchJob`) on both Android shells with blocking fetch + post-fetch `last_push_ms` stamping on Tauri (Tauri #999, KMP #998); Tauri always-visible Nearby sender card keeping the 6-digit code visible plus sender-name-aware CLI/TUI receive prompts (#1005); `P`/`VeltaIcons.kt` icon consolidation 104 → 90 and Biticon MIT `qr`/`invite` glyph (#1027–#1039); `tools/rpc-screen-trace.mjs` + #799 measurement/audit docs (#1013) and Windows `rpc-methods-exist` path fix (#1014); Termux arm64 APT install doc hardening (#1001/#1007/#1009). Table in [docs/agents/release-history.md](docs/agents/release-history.md) ("Unreleased since v1.5.17"), dated rules in [docs/agents/agent-notes.md](docs/agents/agent-notes.md). The Velta CLI/TUI (`packages/velta-cli`) ships on its own `cli-v*` tags with self-update (`velta update`, `--rollback`) and package managers — details in `packages/velta-cli/README.md`.

---

## 1. Project overview

**Velta** is a cross-platform Delta Chat client built as a Progressive Web App
(PWA) that can be hosted in several shells:

- **Tauri desktop/Android app** (`velta-app/`) — the web UI is embedded in a
  system WebView and the Delta Chat Rust core is linked in-process.
- **`velta-kmp/`** — a work-in-progress native Android client (Compose
  Multiplatform, core in-process via the rpc-shim cdylib, #192). The
  Tauri app remains Velta's shipping Android app. N1–N3 are in AND the #321 visual
  shell is complete (2026-11-13, audited): Prism + fingerprint identity
  matrix, conversation notifications, RPC timeout/recovery, AGSL glass
  on the composer and header, theme tokens + 96 web-parity icons at that audit
  (90 canonical glyphs in `P`/`VeltaIcons.kt` on master since #1027–#1035) +
  stable composer/header + bubbles/quote/markdown/list rows + appearance
  settings (themes, custom accent, en/ru/fr) + attach menu + the
  chat-list bottom bar. #329 is closed. #334 step 11 is in: search in
  chat, image/file open, in-app video and voice, group rename/add/remove,
  second-device QR and export backup, SOCKS5 via `velta://proxy`,
  Android message links in a Custom Tab (in-app page when the device
  has no provider), and Android webxdc in a WebView. Desktop does not
  run webxdc apps. The 0.9.0 / #358 wave
  is in (pin tray, read position, profile editor, disappearing timer,
  media-gate settings, background catch-up/boot/toggle/UnifiedPush
  settings, swipe motion, attach editor, floating reply card); #357 JNI,
  the #378 rotation FGS fix, and the launcher icon (#382 badge, later the ice default plus an App icon picker) are in too.
  Later #358 slices: relay and SOCKS5 message cards, chat appearance,
  sticker sends that keep a reply quote, and an Android app-lock PIN.
  Also in: a 12-line Read more, Show Full Message… (`hasHtml`, Android
  only), 5dp under a picture caption, Velta Loop from the menu (desktop
  stays off), delete profile, sync only the active profile, storage and
  chats in common. A joined invite opens that chat.
  A relay card can set the sending relay and enable or disable that transport.
  Notification settings match the web keys: message cards, the OS toast, replies-only, message content, and call alerts. Vibration and Sounds are Android-only; in KMP Sounds off mutes message sounds in chats and in notifications.
  Link previews follow the web choice: Off, Send a picture, or Load on this device, with a per-chat override and a composer draft card.
  Send later queues text on this device. Android arms one alarm so a due item can send while the app is closed. Desktop sends only while the window is open.
  Velta Dash offers a file over 6 MB to a proven 1:1 contact and can fetch a received card. Open unseals the blob. Android only, and only when the bundled shim includes Dash.
    Two-pane chat layout from 721dp on tablets and desktop windows, like the web (#805, web #801).
Desktop has no PIN.
  `versionName` is 1.1.2-preview. Ledger: `velta-kmp/docs/PHASES.md`. GPLv3 code
  from deltachat-android or ArcaneChat Android may be reused: keep
  copyright headers, add an upstream path and a commit comment, and list
  each source in `velta-kmp/THIRD_PARTY.md`. Next is N4 (release signing;
  KMP builds as `org.velta.kmp`, `org.velta` is the shipping Tauri app);
  still open: #323–#328 fidelity follow-ups, desktop webxdc, relay-side
  UnifiedPush delivery, ktlint/detekt.
  `build-kmp.yml` builds and tests on every master push touching
  `velta-kmp/**` or `core/**`: the `shim` job builds the core `.so` for
  arm64-v8a (single ABI since #785 — the x86_64 split existed for emulator
  installs alone) unless the #369 native-lib cache hits, the `build` job bundles it into jniLibs, fails if
  the split APK lacks it, and uploads the phone APK as `velta-kmp-arm64-apk`
  (no universal APK, no x86_64 artifact)
  (#334). Since #507 it also assembles the minified release APK
  (debug-key fallback signing) as `velta-kmp-arm64-release-apk` — the
  only artifact FPS numbers count on. The same run uploads folder zips
  `velta-kmp-windows-x64`, `velta-kmp-linux-x64`, and `velta-kmp-macos-arm64`,
  each with `velta-rpc-server` (not notarized; Linux uses the runner glibc).
  KMP desktop is experimental, so the desktop jobs run only on a manual
  `workflow_dispatch` (Actions → Build KMP → Run workflow), not on PRs or
  master pushes.
  A `:baselineprofile` module
  holds the manual Baseline Profile generator + scroll macrobenchmarks
  (#507 also brought the image LRU cache, per-message-id event updates
  with `@Immutable` models, and reload/identity caching; details in
  `velta-kmp/AGENTS.md` and `velta-kmp/docs/PHASES.md`). Three
  generators keep the client in the web's family — `ui/VeltaTokens.kt`
  (from `app/css/main.css`), `ui/VeltaIcons.kt` (from `app/js/icons.js`),
  and `ui/LangRu.kt`/`LangFr.kt` (from `app/locales/*.json`) — all
  generated, never hand-edit; regenerate or the `tests/kmp-*.test.mjs`
  staleness gates fail.
- **`rust-ui/preview/`** (branch `rust-ui-preview`) — a renderer/design
  lab and work-in-progress experiment (Masonry + winit; skia/vello
  hybrid/gpu + glass compositing); a WIP experiment only, it keeps
  the renderer knowledge (vello/gpu deadlocks on Adreno,
  vello_hybrid draws no color emoji, skia met the set). Verdict: #314;
  write-up: velta.cc/news/rust-ui-take.html.

- **Standalone browser** — the wasm PWA dist (`scripts/build-pwa.mjs`) is a
  static site with the Chatmail core in a worker. Mail uses a WebSocket
  proxy on a chatmail relay; the PWA origin and the proxy host can differ
  (`docs/pwa-self-host.md`). Self-hosters clone the `pwa-dist` orphan
  branch (prebuilt + `.wasm.br`/`.gz`, force-pushed, never merged). Serving
  plain `app/` still falls back to a mock core (UI smoke test).

The unifying frontend is in `app/` (vanilla JavaScript, custom web components,
no bundler). It auto-detects the available backend via `app/js/transport.js` and
speaks a JSON-RPC interface to the real core, or falls back to
`app/js/mock-core.js`.

A prebuilt set of command-line RPC servers for Windows and Android is kept in
`deltachat-backend/`.

---

## 2. Directory layout

Top-level layout — the full annotated tree (per-file notes, docs/ contents) moved to [docs/agents/repo-map.md](agents/repo-map.md):

```
.
├── app/                      # Velta PWA frontend (vanilla JS, no build step)
├── core/                     # Delta Chat core Rust library (upstream copy)
├── velta-kmp/            # native client, work in progress (Compose, #192)
├── velta-app/            # Tauri v2 wrapper
├── deltachat-backend/        # Prebuilt deltachat-rpc-server binaries
├── (signing material moved 2026-11-04 out of the repo tree:
├── design/                   # token snapshot of app/css/main.css (HTML + SVG); restamp header with APP_VERSION
├── docs/agents/              # per-subsystem agent notes (webxdc, relays,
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
├── packages/db-key-core/     # velta-dbkey: plaintext↔SQLCipher prepare/convert/rollback, raw storage-mode marker (#178; one VeltaEncrypted mode since #916)
├── packages/velta-cli/       # velta: CLI + TUI linking the vendored core and db-key-core in-process (#928); optional --features graphics; own Cargo.lock; default profile dir org.velta.cli (own CLI keyring service; desktop profile only via --desktop-profile/--data-dir, never by default); QR/LAN 6-digit PIN transfer from the phone; update check reads versions.txt first (releases API fallback), `velta update --rollback` restores `<exe>.prev`; CI velta-cli.yml (PR tests + packager smoke test; master/tag builds; cli-v* tag GitHub Releases + package archives/.debs — flags pinned per tag class with a post-publish gate, never claim the repo Latest); README = install, usage and security
├── packages/velta-p2p/       # velta-p2p: the ONE Velta Loop engine (iroh QUIC 1:1 + groups + folder zips + at-rest vault), shared by the Tauri shell (p2p.rs glue) and the KMP rpc-shim (loop_host.rs JNI glue); host hooks: Sink::Events callback, set_logger, set_attachment_key_provider, zip::set_uri_opener (Android SAF)
├── packages/velta-wasm/      # MPL wasm wrapper — README = local wasm-pack build + e2e recipes
├── scripts/build-pwa.mjs         # C4 PWA dist builder (app/ + wasm assets + pwa-config.js + precache SW + wasm.br/gz sidecars not in PRECACHE); refuses a wasm without sqlite_export unless --allow-no-db-persist — §4.2.1; ship snapshot is git branch pwa-dist
├── scripts/relay-invite/         # invite-only signup: invite.py CGI (interstitial + claim) + invite-tool.py CLI + README (deploy/features/troubleshooting) — deployed to the private relay (§4.2.1 relay-list bullet)
├── scripts/verify-pwa-dist.mjs   # PWA dist rig: 10 checks (boot, OPFS persist incl. sqlite/, SW, identity-backup surface)
└── tools/                    # build-builtin-xdc.mjs (app/builtin/*.xdc from app/webxdc/*), icon generation, WSL APK build/sign helpers,
```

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

---

## 3. Technology stack

| Layer | Technology |
|-------|------------|
| Frontend | Plain HTML/CSS/ES modules, no transpiler or bundler |
| Components | Local base class (`VeltaElement` in `app/js/components.js`) — the vendored Elena library was removed 2026-12-04 |
| Virtual list | [virtual-scroller](https://github.com/catamphetamine/virtual-scroller) (`virtual-scroller-dom` build, vendored as `app/vendor/virtual-scroller.js`) |
| Desktop/Android shell | [Tauri v2](https://github.com/tauri-apps/tauri) (`velta-app/src-tauri`) |
| Core runtime | Rust, Tokio async runtime, SQLite (sqlcipher) |
| Crypto | rPGP, Autocrypt, SecureJoin, TLS via rustls or native-tls |
| Networking | async-imap, async-smtp, Iroh gossip, shadowsocks proxy support |
| Core protocol | JSON-RPC 2.0 over Tauri IPC, WebSocket, HTTP, or stdio |
| Python bindings | CFFI (`core/python`) and JSON-RPC (`core/deltachat-rpc-client`) |

The Rust toolchain required for the core is **1.89+** (see `core/Cargo.toml`).
Tauri (`velta-app`) requires Rust **1.77.2+** and Node.js **22+** (see the
README's requirements section).

---

## 4. Build and test commands

JSON-RPC is the only core contract across shells — see `docs/json-rpc-contract.md`.
Round-trip/byte tracer for screen calls (#1013, #799 measurements): `node
tools/rpc-screen-trace.mjs` (`tests/rpc-screen-trace.test.mjs` pins method
sequences in new/old paging modes; results and binary-encoding verdict in
`docs/json-rpc-contract.md` §"Round trips, payload size and binary data (#799)").

### 4.1 Core Rust library (`core/`)

```bash
cd core   # run from WSL — native Windows cargo needs Strawberry Perl first on PATH (§4.3.1) else fails in openssl-sys
```

> **Core 2.64.0 (2026-10-20) — one-way DB migration 169** (`smtp_failure`
> table). Once an account database has been opened by a 2.64 build it can no
> longer be opened by an older Velta (≤ the last 2.63 build): there is no
> downgrade. Tell testers to **make a backup (Settings → backup / identity
> export) before installing the first 2.64 build**, and do not side-load an
> older APK/desktop build over a 2.64 profile.

KEEP (local patches) — **every change inside `core/` MUST be an op in the
quilt `tools/apply-core-patches.py`** (anchor + marker ops; never hand-edit
`core/`, never apply the wasm series in `docs/research/wasm-patches/` to
production `core/`). The 2.63.0 re-vendor (2aac743) silently dropped two
hand-made core edits that were never quilt ops (#12, #13 below); v1.4.64
shipped without them. Restored 2026-10-10. Current quilt at core 2.73.0 (398 ops, 55 files;
intent in VENDORISSUES.MD):

**Refer to core patches by their GitHub tracker issue (e.g. #250), not the quilt op number.** Quilt numbers (#20, #23…) are not clickable and collide with old issue numbers. Use them only where the applicator or series files need them (op ids, `VENDORISSUES.MD` section numbers), and put the issue next to them: "#250 (quilt #29)". Closed #178 still tracks the live quilt #20 and #22-attachment ops, and closed #189 tracks quilt #24. They stay closed because the feature shipped. Wasm series work is tracked in #112 (closed) and #261.

| Tracker (quilt op) | What | Files |
|---|------|-------|
| — (quilt #7) | animated WebP byte-exact — RETIRED at 2.63.0 (upstream #8777) | — |
| #163 (quilt #10) | SMTP loop's bound transport → `smtp-via` in the connectivity HTML (#79) | smtp.rs, scheduler.rs, scheduler/connectivity.rs, smtp_tests.rs |
| #164 (quilt #11) | "Use for sending" pin: `ui.velta.send_transport` first, upstream recency failover, 5-min dead-pin backoff; since 2.64 a server-rejected send (upstream `smtp_failure`) backs the pin off too, so upstream's fallback wins until the backoff expires / the pin connects / a send on it succeeds | smtp.rs, smtp_tests.rs |
| #165 (quilt #12) | `background_fetch` 10 s bound + I/O restart for dead IDLE sockets (#42/#25 P8) | context.rs |
| #166 (quilt #13) | push-token accepted/rejected Info/Warning events (Diagnostics chat) | imap.rs |
| #167 (quilt #14) | reply-thread queries: `chat::get_reply_counts(chat)` (quoted msg → count, both sides scoped to the chat) + `get_reply_ids(chat, msg)` over `msgs.mime_in_reply_to`, hidden rows excluded (`replies.hidden=0`, 1.4.84: send_edit_request's own hidden copy quotes the original, so an edited caption counted as a reply); thin jsonrpc wrappers. 2 ops; the chat.rs op anchors on the `/// Returns true if device message…` doc line so that comment stays on `was_device_msg_ever_added`. No schema change (a dbversion bump would collide with upstream migrations). Since 1.5.2, #29 forces `msgs_index1` (`CROSS JOIN` on `rfc724_mid`, `+quoted.chat_id`); the old join used the chat_id index on both sides and scanned the chat twice. Since 11-04 (#263) the `q=`/`a=` param match is `GLOB` (case-sensitive): `LIKE` also matched a webxdc's `Q=` and counted an app as a reply | chat.rs, deltachat-jsonrpc/src/api.rs |
| #168 (quilt #15) | `get_server_metadata` RPC: per-transport relay capabilities (TURN/calls, iroh relay, push, app versions) from IMAP METADATA the scheduler already fetches. 6 ops | transport.rs, deltachat-jsonrpc api.rs + types/login_param.rs |
| #175 (quilt #17) | jsonrpc `maybe_network` clones the contexts under `accounts.read()` and awaits scheduler interrupts AFTER releasing it (#175, 1.4.85): a queued `start_io`/`stop_io` writer behind a stuck IO restart (dead proxy, up to 30 s per task) blocked every UI RPC, so chat switching "did nothing" on Android after a send. `proxy_android::maybe_network` does the same | deltachat-jsonrpc/src/api.rs |
| #170 (quilt #16) | extends #15 (ops must stay after it): IMAP IDLE, COMPRESS=DEFLATE, and max SMTP recipients on that metadata. UI: D flag ("not known yet" until the relay has connected), recipient limit and "compressed connection" in the details line. 8 ops | imap.rs, transport.rs, api.rs, login_param.rs |
| #177 (quilt #19) | admin groups (#177) — **disabled and archived at core 2.71.0** (upstream 2.71 removed `mailing_list_address`, the anchor of the jsonrpc ops). 42 ops archived verbatim in `archive/admin-groups/core-patch-ops.py` (restore: `archive/admin-groups/README.md`). Live: 4 "#19 grpid compat" ops so `ADMINFPR:randomid` group IDs stay valid and pre-2.71 admin groups route as ordinary groups. No admin enforcement, no `create_group_with_admin`, no `FullChat.groupAdminId` | tools.rs, mimeparser.rs, tools_tests.rs |
| #176 (quilt #18) | scheduler interrupts (`interrupt_inbox/smtp/ephemeral_task/location/recently_seen`, and since 1.4.90 `interrupt_inbox_idle` + `maybe_network_lost`) use `try_read()`: never wait behind an IO start/stop holding the scheduler lock (#176) | scheduler.rs |
| #178 (quilt #20) | keyed SQLCipher open: `VELTA_DB_KEY` (`x'<64 hex>'`) in `Accounts::load_accounts`/`add_account` (#178). Unset env keeps upstream empty-passphrase behavior. 3 ops | accounts.rs |
| #181 (quilt #21) | `start_io_for_all_accounts` / `stop_io_for_all_accounts` clone the contexts under a short `accounts.read()` and start/stop with NO account manager lock (stops in parallel) (#181, 1.4.90). They held `accounts.write()` across `Scheduler::stop` (up to 30 s per IMAP/SMTP task), freezing every RPC (`get_context`): the 30 s chat-open timeouts, worst with a saved DNS tunnel. Test hook `VELTA_TEST_STOP_IO_DELAY_MS` (no-op unset) for `tests/core-stall/stop_io_stall.py` | deltachat-jsonrpc/src/api.rs, scheduler.rs |
| #229 (quilt #22, config) | `set_raw_config` / `get_raw_config` no longer hold `config_cache` across SQL (setters + cache fills serialize on `config_mtx`): a long SQL holder plus any `set_config` froze every RPC via the fair RwLock (#229, after 1.5.0). Slow-SQL diagnostics: `velta_take_slow_sql_log()` → velta.log `core slow sql: …` (Android watchdog) | sql.rs, lib.rs, sql_tests.rs |
| #178 (quilt #22, attachments) | Native attachment encryption (#178). Since core 2.70 the QR-code overlay avatar is read through `open_blob` too (hunks 33a/33b; upstream's new overlay read VLTA ciphertext with `tokio::fs::read`): the shared `velta-attachment` crate derives a profile key from the raw DEK, wraps a random key per blob, and authenticates independent 64 KiB chunks for seek/Range reads. Core encrypts writes and legacy blobs, hashes plaintext for dedup, decrypts all consumers, and exports standard plaintext backup entries. Since 11-04 `change_passphrase` re-derives `attachment_key` (blobs under the old passphrase key are not re-wrapped — no caller yet). The #22 slow-SQL timing in `Sql::call` uses `crate::tools::SystemTime`, never `std::time::Instant` — `Instant::now()` panics on wasm32 (unreachable trap in `add_account`, #261). 51 ops | Cargo.toml/lock, blob.rs + tests, context.rs, imex.rs + transfer.rs, message.rs, mimefactory.rs, net/http.rs, webxdc.rs and other plaintext readers |
| #284 (quilt #23) | Automatic relay onboarding is opt-in: `init_transports` defaults `Config::Autorelay` to **false** (upstream sets true), the Relays modal toggles it ("Add relays automatically" → generic `setConfig`), and a one-time per-account JS migration (`migrateAutorelayDefault`, marker `velta-autorelay-default` in localStorage) flips legacy profiles off. Velta's "Relays you pick" is the brand — upstream's auto-onboard adds transports from a candidate list silently (#relays) | configure.rs |
| #189 (quilt #24) | Per-relay enable/disable (#189): `ui.velta.disabled_transports` ui-key holds paused addrs (JSON); `velta_disabled_transports/set_transport_enabled/transport_states` in transport.rs; sends exclude paused relays (smtp connect loop), inbox loops + `background_fetch_any` skip them at load (toggle applies at next IO start); a pin on a paused relay is voided. RPCs `set_transport_enabled` + `list_transport_states` (`VeltaTransportState`). Since 11-04 pausing closes a relay's LIVE SMTP connection too (was: 60 s stale timeout). 11 ops | transport.rs, smtp.rs, scheduler.rs, deltachat-jsonrpc/src/api.rs + api/types/login_param.rs, smtp/smtp_tests.rs |
| #242 (quilt #25) | `Imap::update_metadata` does the IMAP METADATA + TURN DNS work WITHOUT `context.metadata` held; a short write lock reads the expiry before and stores the result after (#241). A dead proxy held it 30 s, freezing `get_server_metadata` (Relays modal) and call ICE lookups | imap.rs |
| #243 (quilt #26) | `get_raw_config` cache miss takes no `config_mtx` (#22 serialized it behind setters waiting on the write connection: uncached `get_config` timed out). `Sql::config_gen` (AtomicU64) is bumped by set/uncache/import BEFORE the write; a miss fills the cache only if the generation is unchanged, so a late read never overwrites a newer write (#241); since 11-04 the SETTER re-checks the generation before its cache insert too (an uncache/import racing the SQL write could otherwise be resurrected stale) | sql.rs, sql_tests.rs |
| #244 (quilt #27) | #18's `try_read` misses are no longer lost: `interrupt_inbox_idle` / `maybe_network_lost` / `interrupt_inbox` / `interrupt_smtp` set `SchedulerState::velta_wake_pending`; `start` (running or `do_start`, incl. pause resume) swaps it and interrupts inbox + SMTP + ephemeral (#241; since 11-04 the ephemeral/location/seen skips are remembered too) | scheduler.rs |
| #245 (quilt #28) | `get_connectivity_html` uses `try_read` on the scheduler state and answers "Connecting…" during an IO start/stop instead of waiting up to 30 s (`get_connectivity` already reads the lock-free connectivities list). Tests: connectivity.rs `test_velta_scheduler_lock_held_no_wait_no_lost_wake`; `tests/core-stall/stop_io_stall.py` also asserts uncached `get_config`, `get_connectivity_html`, `get_server_metadata` < 1 s (#241) | scheduler/connectivity.rs |
| #250 (quilt #29) | `get_reply_counts` lookup by `rfc724_mid` (#249/#250, 1.5.2): one replace op, `CROSS JOIN msgs quoted ON quoted.rfc724_mid = …` and `+quoted.chat_id=?`. The unary plus stops the chat filter from becoming the access path. A running statement is still not cancelled — `Sql::call` waits out `block_in_place`, and `sqlite3_interrupt` is not wired (it would roll back the write transaction on that connection). Add it only when `core slow sql` shows a statement that still owns a pool slot after Restart returns | chat.rs |
| #288 (quilt #30) | Strict pinned send relay (#286): `ui.velta.send_strict`="1" + a pin → `connect_configured` tries only the pin (no failover), drops a connection bound elsewhere, and fails with "Only sending via the pinned relay {addr}". Send only; receive stays multi-relay; inert without a pin. Relays modal checkbox "Only send via the pinned relay"; failover status/log in `app/js/relay-failover.js`. Front-end rule: `relayFailoverLog` in app.js is created at MODULE TOP — boot-time relay refreshes call it before mid-module declarations evaluate (a restore that put it back mid-file reintroduced the 3e697cb1 TDZ and took the demo chat list down with it) | smtp.rs |
| #662 (quilt #22 ext) | Blob migration lock retry: `ensure_encrypted` re-persists on lock-shaped raw os errors (Windows 5/32, unix 16/26) with 150/300/450 ms backoff; per-file detail demoted to `info!`, one summary warning per pass. The rename-over-original fails while AV/indexer/preview handles hold the file — a busy Windows profile logged a WARNING per locked blob on every open (observed 2026-12-02). Failed blobs stay plaintext, retried next open; no data loss either way. | blob.rs, apply-core-patches.py (hunk 10) |
| #659 | "Sent from Velta" hint: `render_headers` adds `Chat-Velta-Client: 1` only when the message is encrypted (it rides in the protected inner part; the outer copy list is `chat-is-post-message`/`subject`/`to` only, so relays never see it). `ui.velta.client_marker`="0" stops it (unset = send; the drawer's "Tell contacts I use Velta" switch, localStorage `velta-client-marker`, is copied into every account on boot/switch like read receipts). The receiver trusts it only when `mime_parser.was_encrypted()` and sets `Param::VeltaClient` (`b'~'`, chosen to stay clear of upstream letters); `Message::is_from_velta()` → jsonrpc `MessageObject.isFromVelta` → rpc-core `fromVelta` (incoming only) → `VELTA_MARK_SVG` in a `.velta-mark` span before the timestamp, timestamp color, `aria-label` "Sent from Velta"; the drawer's "Tell contacts I use Velta" switch carries the same mark (the outline `P.veltaMark` stand-in is retired). A hint, not proof: any client can send the header. The wasm series copies master `core/`, so the PWA gets it with no series change. KMP shows nothing yet. 8 ops | headerdef.rs, mimefactory.rs, param.rs, mimeparser.rs, message.rs, jsonrpc types/message.rs, mimefactory_tests.rs |
| #683 | `msgs(chat_id, timestamp, id)` index (#682 P2): `CREATE INDEX IF NOT EXISTS msgs_velta_chat_ts_index` at the end of `migrations::run` — no dbversion step (a local number would collide with upstream's next migration on re-vendor), the name avoids the `msgs_indexN` sequence. Parent lookup on send 23.9 → 0.04 ms, `send_msg` 20.6 → 0.8 ms (26x) on a 50k-message chat. 1 op | sql/migrations.rs |
| #684 | First unread in one SQL query (#682 P3): `get_first_unread_message_of_chat` was an N+1 walk (`get_chat_msgs` + one `get_state` per message, 528 ms on a 50k-message chat; the code's own TODO asked for SQL). New `chat::get_first_unread_msg_id()` answers with a single indexed SELECT over msgs (msgs_index7 family): visible (hidden=0) incoming fresh/noticed messages ordered after every seen incoming message in the list's `(timestamp, id)` order, oldest wins; outgoing states are skipped without stopping the walk — the old loop's exact semantics. The jsonrpc body is one call (signature unchanged); the unused `ChatItem`/`get_chat_msgs`/`MessageState` imports went with it. Test: `chat_tests::test_velta_first_unread_single_query` pins the old walk's expected ids across seen/noticed/fresh/outgoing mixes. 5 ops | chat.rs, chat_tests.rs, deltachat-jsonrpc/src/api.rs |
| #391 | Send failover: a relay-class SMTP error (4xx, network drop, 5xx other than recipient 5.1/5.2) tries the next relay in the same wake; already-tried relays are skipped. Recipient 5.1/5.2 still fails the message. Strict pin is unchanged. When nothing is left to dial, a wake whose every attempt was a permanent relay reply fails the message at once with that reply (every permanent rejection on a single-relay account); anything else waits for the next wake, and the reply that caused the rotation stays the connectivity error. During the 300s pin backoff the pin is tried last, not second. The relay address and the last SMTP reply (300 chars at most) are stored on the message; the retry-limit failure shows that reply. `ui.velta.smtp_last_error` feeds the Relays screen. Web and KMP message info show Sent via. KMP Relays has the strict checkbox. 28 ops | smtp.rs, smtp_tests.rs, param.rs, message.rs, jsonrpc types/message.rs |
| #480 | Fetch batch: imap rows of one prefetch are one SQLite transaction (`insert_imap_rows`), and a multi-message `fetch_many_msgs` holds per-message `MsgsChanged` / `IncomingMsg` / chat-list events on that task only, then flushes one `ChatlistItemChanged` (no chat id) plus the last fresh `IncomingMsg` of each chat (clients notify per chat). A guard held by the caller flushes even when the fetch is cancelled. One-message fetches stay per-message. `IncomingMsgBunch` still fires once. Desktop and KMP already reload from those two events. | imap.rs, context.rs, events/chatlist_events.rs |
| #394 | Retry a failed message on one other relay. `resend_message_via` stores the address on the message and the next SMTP wake dials only that relay. A message already in `smtp2` is not queued again (`retries` restarts at 0); the in-flight attempt is aborted so it cannot finish on the live relay and drop the bind. The chosen address also becomes the send pin (`ui.velta.send_transport`), so later messages try that relay first. An empty address picks the next candidate in send order, skipping Sent via and paused relays. Strict pin refuses. The bind lasts for that one send: sent, failed for good, or a plain retry drops it. A bound row whose relay does not connect waits for the next wake and does not hold the rows behind it. Web: bubble button, menu item, relay picker modal; on touch the bubble's action buttons sit under it at 44px. KMP: the same sheet item and dialog (`RelayRetry.kt`), `resend_message_via` over the shim. 22 ops | smtp.rs, smtp_tests.rs, scheduler.rs, param.rs, message.rs, chat.rs, jsonrpc api.rs |
| #393 | Relay karma: each SMTP attempt on a relay is scored over a rolling 10h window (success +1, 4xx and fake-permanent 5.5.0 −2, timeout −4, refused/TLS/relay 5xx −8; recipient 5.1/5.2 and a plain network drop are not stored; a name that does not resolve counts as a timeout). Under 3 samples the score does not move upstream order. Nothing is keyed, stored or published with fewer than two relays that may send. The network key is a salted hash of the default-route local address (no packet, no phone-home); a public-IP change on the same LAN keeps the key. Salt, rows, and the `ui.velta.karma` blob are dropped from backups. The pin still goes first unless it is in the 300s backoff; strict pin is unchanged. Relays screens show the score; KMP reads the web's aria-label sentence to TalkBack. `docs/agents/relays.md` has the keys and the limits. 8 ops | smtp.rs, smtp_tests.rs, imex.rs |
| #889 | Encrypted-storage device notice: replaces upstream's experimental DB-encryption warning on keyed profiles with Velta's own guidance. Since #916 the notice no longer names the retired "Convert to upstream-compatible storage" button, and profiles that stored the older text get it rewritten in place on the next keyed open. 1 op | context.rs |
| #799 | Paged reads in one RPC: `get_chat_history_page` returns one window of a chat's ids and messages, so opening a chat no longer loads every message id first; `get_chatlist_page` returns a full chat list (ids and items) in one call, while incremental refresh still fetches only changed ids. The PWA and KMP use both and fall back to `get_message_ids` / `get_chatlist_entries` + `get_chatlist_items_by_entries` when the method is missing. 6 ops | chat.rs, chat/chat_tests.rs, deltachat-jsonrpc/src/api.rs |
| #896 | Relay karma split from the message retry clock (Refs #898). Karma ranks relays with a read-time EWMA over the 10 h window (recent samples pull harder, old ones fade) and never reads `smtp2` counters. A message gives up on its own clock: bound connect misses spend `connect_failures_bound`, post-connect rejects spend `reject_failures`, an unbound miss spends neither; the budget is 45 minutes from `first_queued_at`. Known-offline does not dial. `reset_relay_karma` backs the "Reset relay scores" button on the relay list. 12 ops | smtp.rs, smtp/smtp_tests.rs, scheduler.rs, scheduler/connectivity.rs, chat.rs, imex.rs, deltachat-jsonrpc/src/api.rs |
| #852 | Reaction with an optional short text note: `send_reaction_with_note` encodes `<emoji>\u00A0<note>` into a single <= 29-byte hidden RFC 9078 reaction token (ASCII spaces -> `U+00A0`, matching upstream `Reaction::new` `< 30` bytes & `split_ascii_whitespace`), so every Delta Chat client displays the note inside the reaction chip with zero chat-history clutter; broadcast channels strip notes. Legacy `Chat-Reaction-Note` headers from older Velta builds remain parsed into fork-safe `velta_reaction_notes` / `velta_pending_reaction_notes` tables. Bubble chips with a note never show a count number (the note is already inside the token); plain chips show count only above 1 (web `reactionChipsHtml`, KMP `reactionChipLabel`). 25 ops | reaction.rs, mimefactory.rs, mimeparser.rs, receive_imf.rs, summary.rs, headerdef.rs, param.rs, sql/migrations.rs, events/payload.rs, deltachat-jsonrpc api.rs + types |
| #924 | Message mentions `#V<8hex>`: `#V` + the first 8 lowercase hex chars of SHA-256 over the RFC 5322 Message-ID, which every member stores identically (`#v`/`#m` and bare hex also accepted by `normalize_message_ref` / parsers). `get_message_ref(account_id, msg_id)` computes it; `find_message_by_ref(account_id, chat_id, ref_hex)` resolves it inside that one chat only (oldest wins on a collision). Web renders the token as an outlined mention-sized pill (transparent fill, link-ink ring, no underline so text stays on the bare bubble); KMP renders a `codeBackground` chip without underline; self-mentions use a solid `accent` fill + `onAccent` ink without underline; the menu item "Copy message link" copies it. 3 ops | message.rs, message/message_tests.rs, deltachat-jsonrpc/src/api.rs |
| #898 | SMTP queue stalls and follow-ups. While every IMAP connection is in error the skipped pass returns a 30 s deferral while anything is queued (it used to return Ok, read as "queue empty", and sleep), and every successful IMAP login interrupts the SMTP loop. A row that fails locally after the connect (row does not load, key does not parse, mail does not render) spends its reject budget and no longer blocks the rows behind it. The six `smtp2` retry columns (#896) are checked one by one and added in one transaction, which also repairs a half-upgraded database. With IMAP up and SMTP down, the first unbound row that reaches no relay ends dialing for the other unbound rows and read receipts of that pass (bound rows keep their own attempt), and the pause between such passes grows from 30 s to 10 min. `docs/agents/relays.md` has the details. 18 ops | smtp.rs, smtp/smtp_tests.rs, scheduler.rs |

```bash
python3 tools/apply-core-patches.py apply        # re-insert missing ops (fails, writes nothing, on a moved anchor)
python3 tools/apply-core-patches.py verify       # every op's marker present, else exit 1
python3 tools/apply-core-patches.py tree-check --fetch   # pristine upstream tag + quilt == core/, else exit 1
python3 tools/apply-core-patches.py self-test    # the tool's own tests
```

`verify` fails on ANY missing marker (it used to skip an op whose marker
and anchor were both gone and still print "N/N"). `tree-check` downloads
the upstream tag matching `core/Cargo.toml`, applies the quilt to it and
compares the whole tree (git-ignored paths skipped; CRLF/LF-only
differences tolerated outside `test-data/`): undeclared edits, drift in a
quilt file, extra or missing files all fail. CI: `.github/workflows/
core-patches.yml` runs self-test + verify + tree-check, the quilt/pin node
tests, then rustfmt, `cargo check` and the patched modules' nextest
(smtp/scheduler/connectivity/context/imap) on every push/PR touching
`core/**`, the tool, or rpc-core.js. COREUPDATE.md §0 has the re-vendor
steps. What the #10 exposure buys (docs/agents/relays.md has the
mechanics): the relay line's envelope + send dashes key to the transport
the SMTP loop is ACTUALLY bound to, through core rotations and failovers
(2.63: #8797 transport_id reset + #8771 most-recently-successful first),
and diagnostics tag the send line "(failover)" when it differs from the
pin. #11 semantics (pin, backoff, From before/after upstream #8711,
migration from configured_addr): docs/agents/relays.md "Sending relay".
The wasm patch series has no #10/#11 equivalent (quilt-refreshed for 2.63
in #112) — the PWA falls back to the configured address.

**Upstream status (2026-10-29):** no quilt patch is implemented upstream
and the trackers (#163–168, #175, #176) have no upstream comments. The one
real conversation — server metadata (#15/#16) as chatmail/core#8857 — was
CLOSED: upstream's stated trajectory is fully automatic multi-relay
(hpk42), API exposure gated on DC's UX lead; link2xt doubted exposing the
metadata level but wants structured JSON connectivity output (Parla parses
our HTML reports). Velta's upstream PRs core #8182 (Iroh 1.0) + relay
#1061 are open, unreviewed, mutually blocked. Upstream converges with our
diagnoses automatically (2.64 smtp_failure switching, 2.66 configured_addr
removal + markseen/scheduler refactors) — re-check #11/#16 assumptions when
automatic relay replacement lands. Working posture: quilt = product
differentiator, cheap so far (4 clean re-vendors); escalate #12/#17/#18 as
small PRs, not issues; reframe #15/#16 as connectivity JSON with Parla as
co-customer. Full write-up: VENDORISSUES.MD "Upstream status".

```bash
# Run all Rust tests; use nextest — plain `cargo test` flakes a varying
# set of ~4 time-shift tests per run (see COREUPDATE.md §4)
cargo nextest run --workspace --locked

# Run only the default non-ignored tests (the fast set)
cargo test

# Run expensive tests marked #[ignore]
cargo test -- --ignored

# Build the C FFI library
cargo build -p deltachat_ffi --release

# Build the stdio JSON-RPC server
cargo build -p deltachat-rpc-server --release

# Run the REPL
cargo run --locked -p deltachat-repl -- ~/profile-db

# Linting / CI quality checks
scripts/clippy.sh          # cargo clippy --workspace --all-targets --all-features
scripts/deny.sh            # cargo deny --workspace --all-features --locked check
scripts/codespell.sh       # spellcheck source code
```

Build profiles are tuned for size in `Cargo.toml`:
- `dev` uses `opt-level = 1` and abort-on-panic.
- `release` uses `opt-level = "s"`, LTO, single codegen unit, and stripping.
- The crypto/hashing hot paths run at `opt-level = 3` via the `[profile.release.package.*]`
  exceptions in `velta-app/src-tauri/Cargo.toml` and `velta-kmp/native/rpc-shim/Cargo.toml`
  (#551: AES-GCM 386→1429 MB/s measured). A whole-tree `opt-level = 3` experiment was
  measured and reverted: +48% binary size for ~14% on blob sealing and ~0 on the
  chat-shaped RPCs that dominate sessions (see `tools/bench-sidecar.mjs`, `window.__veltaPerf`).
  `packages/velta-wasm/rust` keeps its own size-tuned profile — the PWA wasm must stay small.

### 4.2 Velta PWA (`app/`)

```bash
node --test tests/**/*.test.mjs  # complete JS suite; required by tests.yml
node scripts/e2e-smoke.mjs     # real Chromium: demo boot/open/send/no JS errors
```

**PR auto-update bot (`.github/workflows/auto-update-prs.yml`, `tools/pr-auto-update.mjs`).**
When master changes `main.css`, `icons.js`, `app/locales/**` or `gen-*` tools, it merges
`origin/master` into open non-draft PRs authored by `app/veltarus` or labelled
`auto-update` (label is repo-managed; human PRs can also be updated via Actions →
auto-update-prs → Run workflow with a PR number). It pushes only when conflicts are
limited to the six generated outputs (`docs/design-*.html`, `VeltaTokens.kt`,
`VeltaIcons.kt`, `LangRu.kt`, `LangFr.kt`) and `app/locales/*.json`: locales are
3-way merged per key (conflicting edits on the same key abort), all five generators
re-run, and a merge commit is pushed with the Veltarus app token (so CI runs).
Never force-pushes, never resolves source conflicts or modify/delete conflicts,
never touches clean merges or fork branches. Tests: `tests/pr-auto-update.test.mjs`.

For the browser smoke, run `npm ci` in `scripts/` and
`npx --prefix scripts playwright install chromium` once. CI also runs both
commands on every PR and on master. Keep source-text guards for native/quilt
contracts, but prefer behavioral coverage for concurrency and security logic.

There is **no build step** for the PWA. Open `app/index.html` directly in a
browser, or serve `app/` from any static web server. The app will use the mock
core unless a real backend is reachable. That also makes it the fastest
renderer smoke test: serve `app/` over plain http, and full UI flows are
drivable in demo mode (no Tauri build needed). The wasm mail dist is
§4.2.1; self-hosting it is `docs/pwa-self-host.md`. Demo mode here is
only the UI smoke test. **KEEP:** every new
`rpc-core.js` method needs a `mock-core.js` counterpart or demo mode throws
"not a function" the moment the UI touches it. Demo honesty (1.4.52, #53; demo image attachments are SVG data URIs pinned by `tests/mock-images.test.mjs` — #74;
MDN arrival added 1.4.53, #59): MockCore never *invents* read receipts —
own messages rest at `delivered` (1:1 fixture history reads as `read`), the
double tick needs an MDN, and a 1:1 peer returns one a few seconds after a
send (groups never do) — and `sendMessage`/`resendMessage` emit
`send-activity` like the real core so the relay line dashes and detail-chip
envelope work in the demo (demo *mode* itself still suppresses both marks:
no relay configured, nothing sends through one).

The service worker was dead by design for the plain `app/` tree and stays
dead there: boot unregisters every registration (app.js, near the PWA
comment — cache-first SWs kept serving stale JS across upgrades), and
`app/sw.js` shipped dead weight for years before deletion (#48). The C4 PWA
**dist** is the exception: it generates its own versioned precache SW
(`scripts/build-pwa.mjs`), and boot's unregister sweep skips the dist
(`window.VELTA_PWA` gate) — there the SW is the update mechanism, not a
staleness hazard. Don't re-introduce a SW into `app/` itself.
Startup script loads (#48): `ui-scale.js` and
`boot-net.js` stay parser-blocking on purpose (pre-paint scale, early error
banner); `vendor/virtual-scroller.js` is `defer` — module scripts run after
deferred scripts, so the global class exists before `new VirtualScroller`.
`mock-core.js` must stay out of the prod import graph: transport dynamic-
imports the demo core, and prod modules take the shared helpers from
`format.js` (mock-core re-exports them for demo mode and tests).

Deep build recipes (PWA dist build+verify 4.2.1, Windows sidecar rebuild 4.3.1, macOS test build 4.3.2, local Android APK in WSL 4.3.3, Linux .deb #291) moved verbatim to [docs/agents/build-recipes.md](agents/build-recipes.md).

### 4.3 Tauri desktop/Android app (`velta-app/`)

```bash
cd velta-app

# Desktop dev run
cargo tauri dev

# Build Windows installer
cargo tauri build

# Android (requires Android SDK/NDK)
cargo tauri android init
cargo tauri android dev
cargo tauri android build
```

KEEP (asset staleness trap): the debug exe embeds `app/` at compile time via
`generate_context!`, and neither `touch tauri.conf.json` nor
`touch src/lib.rs` reliably re-embeds changed renderer assets — after
editing `app/`, force the rebuild with `cargo clean -p velta-app` before
`cargo tauri build --debug --no-bundle`, then relaunch. Verify from the
running app with `fetch('js/mock-core.js', {cache:'reload'})` (paths are
relative to the `tauri.localhost` root — `fetch('mock-core.js')` 404s and
fakes a "stale build" verdict). The running exe serves `http://tauri.localhost`
embedded assets only — a leftover static dev server on the devUrl port
(1430) is NEVER consulted by current binaries; a stale module + fresh bytes
confusion means the page is loading embedded assets, not your server.

Desktop `cargo check`/`build` of this crate runs **natively on Windows only** —
the WSL sandbox lacks the GTK/gobject dev libraries (pkg-config `gobject-2.0`
failure); see §11 "Build environment".

**Never build the Android APK with `velta-app/src-tauri/binaries/` present.**
That directory holds the Windows sidecar staged for the desktop installer
(README "Build locally"); `tauri.conf.json` lists it under `bundle.resources`,
and Tauri packages resources verbatim into every target — including the APK's
`assets/` (+22 MB of useless Windows PE; 68 MB APK instead of ~45 MB). The
`tools/wsl-android-build*.sh` scripts delete the directory as a guard; if you
build by hand, remove it first.

**Capabilities need explicit `platforms` scoping.** A capabilities file
without a `platforms` field applies to ALL platforms, and tauri-build
validates each capability's permissions against the plugin manifests of the
target being built — `updater:default`/`process:allow-restart` live in
desktop-only dependency crates, so the Android build died with
"Permission updater:default not found" (cost the first v1.4.20 release run).
**fs plugin access is scope-gated (V-07/#65, narrowed in #745):**
the capability files carry `fs:deny-default` + `fs:allow-read-file` (no
static scope) + `fs:allow-write-file` scoped to `$APPLOCALDATA/uploads/*` —
NO `fs:default` (it grants recursive reads of every app dir), NO
`fs:scope-applocaldata-recursive`, NO `fs:read-all`/`fs:write-all`. Page
script can never read the account DBs or key wraps through the fs plugin. The
only reads are user picks: the renderer calls `allow_picked_path` (lib.rs)
right after a pick, which adds that path to the plugin's runtime scope
(`tauri_plugin_fs::FsExt`) only with `picked::user_pick` evidence (dialog
pick, drop, or OS "Open with") — never just because it sits in app data.
Writes go exclusively to
`resolve_upload_path` targets under `AppLocalData/uploads/`, whose filename
argument is reduced to its final component (traversal guard). New file
flows must follow this pattern — do not re-add `*-all` permissions or a
recursive app-data scope; `tests/fs-scope-capabilities.test.mjs` pins it.
`withGlobalTauri` stays on: ~50 call sites use `window.__TAURI__` (event,
notification, app), and `__TAURI_INTERNALS__.invoke` exists regardless, so
turning it off would not shrink what injected script can call.
Rule: desktop-only permissions stay in a file pinned to
`"platforms": ["linux", "macOS", "windows"]` (`capabilities/default.json`),
mobile-only ones in `mobile.json` (`android`/`iOS`); shared ones may repeat
in both.

**Every capability also needs `windows` targeting.** The runtime matches a
capability against a webview label; a file without `windows` matches NONE.
Mobile rode on `default.json`'s implicit-everywhere `windows: ["main"]` until
the platforms pinning above removed it from Android — `mobile.json` then
matched no webview, every plugin command was denied ("Command
plugin:event|listen not allowed by ACL"), core init failed and the app fell
back to demo mode with no accounts (broke 1.4.21–1.4.22, fixed 67d2e0e /
v1.4.23). `mobile.json` now carries `"windows": ["main"]`. Diagnose runtime
ACL denials from the BUILD output, not the sources: read the resolved
`capabilities.json` under `target/<target>/release/build/velta-app-*/out/`
and check identifier + platforms + windows for the platform you build.

Related dead code (1.4.23 audit): `transport.js` probes
`window.VeltaBridge` for an "android-webview" transport that nothing
injects — Android has always bootstrapped through the `tauri` transport
(`event.listen` in its `setReceiver` is the first thing an ACL break
kills). Remove or wire the probe deliberately before trusting it.

**A stale desktop debug app blocks local builds.** `velta-app.exe` left
running (with its `deltachat-rpc-server.exe` sidecar) makes tauri-build fail
with "os error 32 ... used by another process" — kill both before
`cargo check`/`tauri build`.

Note: `velta-app/src-tauri/Cargo.toml` currently pins the core via git. For
local development against the bundled `core/`, uncomment the `path` dependency.

### 4.3.4 No Material Components in the APK (`veltaKeepMaterial`)

The Tauri APK ships without `com.google.android.material` (merged from the
tested `test/no-material` branch). In `gen/android/app/`:

- `build.gradle.kts` no longer declares `material`, and a
  `configurations.all { exclude(group = "com.google.android.material") }`
  rule strips the copy that `tauri-android`, `tauri-plugin-fs`,
  `-dialog`, `-deep-link`, `-notification` pull in transitively (library
  modules still compile against it; only the app APK drops it).
- `themes.xml` (day + night) parent `Theme.AppCompat.DayNight.NoActionBar`.
- `activity_main.xml` (unused template) is a `FrameLayout`, not
  ConstraintLayout (that came in via Material).
- Caveat: `tauri-plugin-dialog`'s `showMessageDialog`
  (`MaterialAlertDialogBuilder`) would crash. JS only uses
  `plugin:dialog|open`/`save` and capabilities grant only those; do not
  call `message`/`ask`/`confirm` from the dialog plugin on Android.
- Opt-out: `-PveltaKeepMaterial=true` keeps Material in the APK
  (e.g. to bisect a regression).
- `-PveltaAppIdSuffix=.foo` gives a local side-by-side `org.velta.foo`
  build; the default is empty, so default/release builds stay `org.velta`
  with label "Velta". CI side-by-side builds (PR #133) patch
  `applicationId`/`strings.xml` in the workflow instead: `build-android.yml`
  `workflow_dispatch` input `side_by_side` (default true for manual runs)
  builds `org.velta.test` / "Velta Test" (artifact `velta-android-test`);
  tag/release builds always stay `org.velta`. On master since PR #133.
- These files are `cargo tauri android init` output: re-running init
  reverts all of this — re-apply after any re-init.

### 4.4 Notifications and share-in

**Incoming-message notifications** have platform parity: Windows
`notify_incoming` renders a three-line toast (chat name / sender / text +
circular sender avatar) via `tauri-winrt-notification` directly — AUMID is
the config identifier, so toasts only resolve after one installer install
(`examples/win-toast.rs` is the manual visual check). The page requests a
toast when the window is minimized or unfocused, not only when
`document.hidden` is set — WebView2 leaves the page visible while the
window is minimized (`shouldNotifyIncoming` in `app/js/notify-policy.js`).
Android: see below.
**Incoming-message notifications (Android)** are posted only by
`bg_notify_incoming` (lib.rs) over JNI into
`gen/android/.../org/velta/Notifications.kt`: MessagingStyle conversation per
chat (group name title / sender line / plain text — never a "Group:" prefix),
sender avatar as the Person icon, chat avatar as largeIcon, follow-up
messages append to the same conversation. KEEP: the JNI signature there must
match `Notifications.show`; optional avatar paths pass as null JStrings
(`opt_jstring`); the fallback when the Kotlin side is unreachable is a plain
title/body notification. Receiver-type confusion against
`android.app.Notification.Builder` means the compat inner class did not
resolve — import `androidx.core.app.NotificationCompat.MessagingStyle`
explicitly.
**Notification taps open the chat (issue #20):** the contract is the link
`velta://chat?account=<id>&chat=<id>&t=<token>` (account 0/absent = current
profile). The token is a persistent 128-bit hex value in app-local data
(`chat-link-token`), returned by `chat_link_token`. Android:
`Notifications.show` takes that token as its last String argument (the JNI
signature must keep matching) and sets an explicit `ACTION_VIEW` content
intent with the link on `MainActivity`; tao turns VIEW data into
`RunEvent::Opened` on cold start (onCreate) and warm start (singleTask →
onNewIntent). `run()` appends every opened URL to `OPENED_URLS` and emits
`deeplink` as a wake-up only. Windows: `notify_incoming` takes `accountId`/`chatId`, appends
the same token, and the toast's `on_activated` focuses the main window,
queues that link, and emits `deeplink` (in-process only — a toast clicked
after the app quit just launches it). Frontend: load `chat_link_token`
before handling any link, listen for `deeplink`, then drain with
`take_opened_urls`. The `deeplink` payload is not the URL.
`deep-link://new-url` is the exception: the desktop plugin does not queue,
and the page routes that payload. Then `handleDeeplinkFromUrl` →
`extractChatLink` → `openChatFromLink`
(switch account if needed, `getChat` check, `openChat`). A `velta://chat`
whose `t` does not match is ignored (issue #23), so a web page that fires
the scheme cannot switch account or open a chat. Pinned by
`tests/notification-deeplink.test.mjs`. macOS plugin notifications do not
carry the link. `chat_link_with_token` is `#[cfg(target_os = "windows")]`
because that is its only caller. The macOS and Windows release builds set
`RUSTFLAGS=-D warnings`, so an ungated helper is dead code on macOS and
fails the job (v1.4.44 never published). Gate a new helper with the same
`cfg` as the code that calls it. See docs/agents/release-ci.md.

**Incoming-message notifications (PWA, since 10-09):** `notifyIncoming`
splits into `notifyIncomingTauri` (unchanged shell paths) and
`notifyIncomingWeb` — the installed PWA/browser gets OS notifications
through the service worker (`registration.showNotification`), per-chat
`tag` so repeats replace instead of stacking. The drawer + privacy gates
(master/system/mentions/text redaction) are shared via `notifyGateBody`
and now apply to the web path too. The generated SW (§4.2.1) handles
`notificationclick`: focus an in-scope client and postMessage
`velta-notification-click {accountId, chatId}`; with no client it
`openWindow`s and stashes the click until that page sends
`velta-pending-notification` (app.js listener → `openChatFromLink`,
fail-safe on unknown chat). Web permission is asked at the same point as
the shells (after a working account, `askNotificationPermission`); a
prompt fired without user activation is silently dropped by browsers, so
it piggybacks on the next `pointerdown` via `navigator.userActivation`.
There is no Web Push yet — a notification only fires while the page
context (or its worker) can observe the message; background delivery is
the UnifiedPush track (docs/research/archive/PLAN-UNIFIEDPUSH.MD, #110) for Android and a
future Web-Push/VAPID track for browsers.

**Share into Velta (#97)** uses that same queue. KEEP: `MainActivity`
registers `ACTION_SEND` and `ACTION_SEND_MULTIPLE` (separate filters,
`DEFAULT`, mime types OR). Shares wait in `createShareInbox` until boot
calls `shareInbox.ready()` (after the chat list and the first drain); the
page always shows "Share to…" (`buildSharePicker`: search, profile chips
when several, skip `deaddrop`, `device`, and `readOnly`; p2p included),
opens the picked chat and hands over to `ChatView.receiveShare` (text and
one photo/video are staged in the composer, documents and several files
are sent). Invite and chat links are not shares: `handleDeeplinkFromUrl`
returns true when it consumed one, including a rejected token, and only
unconsumed https or non-app schemes become text. Listen for `deeplink`,
then drain; drain again on `visibilitychange`/`velta-foreground`. Windows has no share-sheet entry
(the 11 flyout is packaged-only): setup writes
`%APPDATA%\Microsoft\Windows\SendTo\Velta.lnk` and recreates it only when
the UTF-16LE target is not this exe. Do not add other files there. Outbound
QR "Share a link" is still #37 (`share_text`). Pinned by
`tests/share-in.test.mjs`, `tests/share-flow.test.mjs`,
`tests/share-receive.test.mjs` and `cargo test --lib opened_args_tests`. Detail:
docs/agents/android-shell.md.

### 4.5 Python bindings (`core/python/` and `core/deltachat-rpc-client/`)

```bash
cd core/python
pip install -e .
pytest

cd core/deltachat-rpc-client
pip install -e .
pytest
```

Both Python projects use `pyproject.toml`, require Python 3.10+, and configure
`black`/`ruff`/`isort` with line length 120.

---

## 5. Code organization

The per-file frontend map (`app/js/*` annotated one by one) moved to [docs/agents/frontend-map.md](agents/frontend-map.md) (was §5.1).

### 5.2 Core Rust library (`core/src/`)

The main crate is `deltachat` (see `core/Cargo.toml`). Key modules:

| Module | Responsibility |
|--------|--------------|
| `accounts.rs` | Multi-account management |
| `chat.rs`, `chatlist.rs` | Chats, chat list, visibility, mute |
| `contact.rs` | Contact book |
| `context.rs` | Per-account context and state |
| `imap.rs`, `smtp.rs` | Mail sync and send |
| `e2ee.rs`, `pgp.rs`, `securejoin.rs` | Encryption, key management, verification |
| `message.rs`, `mimefactory.rs`, `mimeparser.rs` | Message objects and MIME |
| `net.rs`, `transport.rs` | Network layer, proxy, connection |
| `scheduler.rs` | IMAP/SMTP scheduling loop |
| `events.rs` | Event emission |
| `webxdc.rs` | webxdc app runtime |
| `sql.rs` | SQLite schema and queries |
| `provider.rs` | Provider/server database |
| `qr.rs` | QR-code invite handling |

Some modules are `pub` only when the `internals` feature is enabled.

### 5.3 JSON-RPC bridge (`core/deltachat-jsonrpc/`)

Exposes the core through `deltachat-jsonrpc/src/api.rs` and the `yerpc` crate.
The API is consumed by the Velta PWA, the Python `deltachat-rpc-client`, and the
`deltachat-rpc-server` binary. Use `deltachat-rpc-server --openrpc` to dump the
full API spec.

### 5.4 Local chat, serverless P2P (`packages/velta-p2p` + `velta-app/src-tauri/src/p2p.rs` glue + `app/js/p2p.js` + `app/js/local-chat.js`)

A core-independent 1:1 end-to-end-encrypted transport between paired
devices on the same network (iroh QUIC, relay-less, optional mDNS
discovery). Pairing tickets, offline queues, media chunking, the
`local-chat.js` Proxy adapter and its test pins are documented in
docs/agents/p2p.md. KEEP: local chat is disabled by default — a fresh
install must not open QUIC sockets or broadcast LAN beacons unasked.
The drawer entry (navigation into the Loop view since the switches moved
there) is also shown in the browser while the preference is on, so "Enter
local chat…" can be turned off from the view's off-state. The on/off,
typing and seal switches live in the Loop view (.loop-sets), KMP parity.
Local groups (≤ 5 members, creator-signed roster, per-sender seq replay),
the typing indicator and group media (32 MiB, streamed per online member)
are protocol-2 features, documented in docs/agents/p2p.md. KEEP: every new
frame goes out only through `v2_tx`/`v2_link` (a 1.4.x peer drops the session
on a frame it does not know); group transfer ids and file names get the same
`is_safe_transfer_id`/`sanitize_name` treatment as 1:1; a `p2pg:<gid>` chat is
answered by the adapter and never reaches the real core.
KEEP also: the Proxy's relay-chat fall-throughs forward the FULL argument
list (`(t, id, ...rest)`) — an early version dropped `ids`/`{forAll}`, so
with local chat on every message deletion in normal chats failed with
serde `invalid type: null, expected a sequence` (fixed post-1.4.35).
Planned (not built): an email-backed **iroh second layer** (iroh chats
folder, "iroh" chip, live text/typing/presence with Message-ID dedup, call
signalling) that extends this engine with a relay mode and core-contact
links instead of patching core — read docs/iroh-layer-plan.md and
docs/research/iroh-layer-research.md before touching p2p.rs for it.

### 5.4.1 Large file via Lufi (#138)

Attach menu → "Large file" (Tauri shell only, not in local chats): the file
is encrypted on-device with SJCL exactly like the Lufi web client
(`app/vendor/sjcl.js` = Lufi's own sjcl.js 1.0.8, hash-pinned by
`tests/lufi.test.mjs`), uploaded slice by slice over `wss://<server>/upload`
by `lufi.rs`, and the chat gets `📦 name (size)` + `<server>/r/<short>#<key>`.
Recipients without Velta open the link in any browser; the Lufi page
decrypts. KEEP: every network call takes the account proxy from
`shellProxy()` and `lufi.rs` routes it through `link_preview_proxy` —
fail closed, never a direct fallback. KEEP: the deletion token lives only in
localStorage (`velta-lufi-files`, per account+msg), never in the message.
Server URL default `https://upload.disroot.org` (changeable in the upload
dialog, `velta-lufi-server`). Details, live round-trip recipe:
docs/agents/large-file.md.

### 5.4.2 "Velta Beam (both online)" (was "Send directly") — built-in webxdc (#138 part 2)

Renamed "Velta Beam" (manifest name, menu label, docs); internal id
`send-direct`, folder `app/webxdc/send-direct/`, `send-direct.xdc` and the
`prepare_builtin_xdc` name stay so existing messages/tests keep working.
Icon: `icon.svg` (faceted V, beam spanning the arm tips) → `icon.png` (512px, cairosvg); the build script now
packs the committed PNG. It opens as a **panel below the chat header** (in the chat-view flex flow; history shrinks, composer stays visible) (`webxdc-panel.js`
`wantsPanel`: name "Velta Beam" or `send-direct*.xdc`), height
`--webxdc-panel-h` (max(220px, 30dvh), capped at 45% of the chat view), no focus trap, no history entry; the ⤢
button expands (pushes an entry; BACK collapses), ✕ closes. Expand/collapse
only toggles classes, and reopening the open app is a no-op — the frame is
never reloaded, so a transfer survives.
Receiver progress: receivers broadcast `T_PROG {id, peer, name, have, n,
done, ok}` every 1 s (and on completion); `ReceiverTracker` (transfer.js)
gives the sender — and other receivers — a per-receiver list (percent bar,
"done" after SHA-256) and the "N receivers" status. Silent >10 s: dropped
if it had nothing, kept as "stale" if partway, done stays done.
Group fan-out (docs/agents/large-file.md "Group fan-out"): `Seeder`
(transfer.js) answers REQs from any verified piece; the source answers at
once, other seeders after 0–250 ms jitter and drop a piece seen on the
channel meanwhile (`noteChunk`), one send per piece per 1 s round, token
bucket 40 pieces/s. OFFER may carry `ph` (per-piece SHA-256/128, ≤2048
pieces) → partial seeding; without `ph` only a full verified copy seeds.
Receivers back off exponentially (1.5 s → 12 s cap, + jitter). PROG adds
`seed`/`src`; the sender broadcasts PROG `src` so it shows as a seeder.
Seeders re-announce OFFER, so late joiners see "Available now" after the
sender left. Beam is NOT on `trusted-xdc.js` (it needs no host powers).
Tests: tests/beam-fanout.test.mjs (dedupe, jitter, rate, backoff, 1 sender
+ 3 receivers with 10% loss incl. a late joiner after the sender left).

Attach menu item next to Large file: sends `app/builtin/send-direct.xdc`
into the chat and opens it. Sources in `app/webxdc/send-direct/`
(`transfer.js` = node-tested protocol: OFFER/REQ/CHUNK frames over the
webxdc realtime channel, 48 KiB chunks, windowed re-requests for lossy
gossip, pure-JS SHA-256 check; `ui.js`; `index.html`; `manifest.toml`).
KEEP: after editing them run `node tools/build-builtin-xdc.mjs` — the .xdc
is a reproducible STORE zip and `tests/send-direct-xdc.test.mjs` fails on a
stale one. Receiver saves via `webxdc.sendToChat` (normal attachment) or
Download. Host realtime wiring: docs/agents/webxdc.md.

**Group audio calls** (built-in trusted "Velta Circle" app `group-call.xdc`, host-owned full-mesh WebRTC, relay-only, cap 6; webxdc frames never get mic/camera): docs/agents/group-calls.md. KEEP: trust only by bundle SHA-256 (`app/js/trusted-xdc.js`, generated by tools/build-builtin-xdc.mjs), never by name. Every rebuild of group-call.xdc APPENDS its new hash and keeps all old ones (calls already sent to chats must keep working); never hand-edit or prune the list, and keep the folder/file names. The call is a chat card (no ringing); the in-call bar hides while the call screen is shown and uses tokens only.

### 5.5 In-app browser (Android)

Message links open without leaving the app: Custom Tab (the user's default
browser first, then any visible CustomTabsService provider) → native
second-WebView overlay → system browser
(opener plugin, then `window.open`). The PWA (no `__TAURI__`, Android Chrome
included) opens http(s) links in a new window; the JS iframe overlay is
removed (unreleased v1.5.15, Refs #830). The full chain, its JNI and
launch-context gotchas and the `<queries>` requirements are documented in
docs/agents/android-shell.md.

---

## 6. Development conventions

**Language policy: English only.** All agent output — visible replies,
thinking, code comments, commit messages, and docs — is English, matching the
project's working language. (User correction 2026-09-21 after mixed-language
replies; applies regardless of which tools or modes are active.)

**Contribution flow: PRs with tests (user rule 2026-11-16).** Every change
lands via topic branch → tests → pull request → merge on green. No direct
pushes to `master`. Tests are the suites covering the touched area (§4:
`app/` node suites, KMP `desktopTest`, core `cargo nextest`); for CSS-only
geometry changes a small checked-in e2e/geometry script is the test. Tags and
`gh release` operations are pipeline refs, not content changes — point them
at the merged PR commit.

### 6.1 Rust

- The core crate is `#![forbid(unsafe_code)]` and enables a long list of lints in
  `core/src/lib.rs`. Treat them as authoritative.
- `cargo clippy --workspace --all-targets --all-features -D warnings` is the CI
  standard.
- `cargo fmt` is the standard formatter; no custom `rustfmt.toml` exists.
- `cargo deny` is enforced via `core/deny.toml`.
- Dependencies are mostly pinned in `Cargo.lock`. Run `cargo update --dry-run`
  before accepting dependency changes.
- Tests use `tempfile`, `testdir`, and the `pretty_assertions` crate.

**Lock rule for RPC handlers (#176/#181, hard rule).** In jsonrpc handlers
and shell code reachable from RPC (core patches, `tunnel_*`, `lib.rs`):
never `.await` a lock (`.read()/.write()/.lock().await`) while holding
another, and never hold the account manager lock (`accounts.read()/write()`)
across a long await (IO start/stop, network, scheduler locks). Clone the
contexts under a short read lock, release it, then await. Scheduler
interrupts use `try_read()`. tokio's RwLock is fair: one queued writer behind
a long holder blocks every reader, i.e. every chat RPC. Blocking work (Go
tunnel library, JNI, sync file/network I/O) goes to `spawn_blocking`, and
Tauri commands that do it are `async` (sync commands run on the Android main
thread, which delivers every core RPC response to the WebView). Guarded by
`tests/core-stall/stop_io_stall.py` (real deltachat-rpc-server, CI
`core-patches`: chat reads < 1 s during an 8 s IO stop) and
`tests/tunnel-off-main-thread.test.mjs`.

**Chat-open diagnostics (1.4.90).** `rpc-core.getChat` is deduped per
(account, chat); `rpc timeout` lines end with `; oldest: METHOD Ns, …`; the
Android bridge logs `core rpc slow`, `core rpc in flight (N): …` (watchdog,
calls > 8 s) and `core runtime stalled`.

**Deferred JSON-RPC deduplication (preserved from the 2026-10-15 audit):**
`rpc-core.js` still has two similar send/timeout blocks. The second deliberately
keeps its pending entry on timeout so a late answer can follow the `onLate`
path. Do not extract a shared `_sendTracked` helper merely to remove those
lines: this is the #25 event-loss path. Any refactor must preserve the distinct
timeout policies and include soak testing plus `tests/rpc-event-poll.test.mjs`
and the single-reader coverage.

### 6.2 JavaScript / Frontend

- ES modules, no transpiler, no npm dependencies in the frontend.
- Components are custom elements built on the local `VeltaElement` base class
  (`app/js/components.js`; the vendored Elena library was removed 2026-12-04).
- Semantics/accessibility and progressive rendering of the UI: read
  `docs/web-components-audit.md` (findings A1…D4 with file:line refs) and
  `docs/web-components-plan.md` (phased plan) before touching components,
  dialogs, the drawer, the chat list or message rows.
- Modals, overlays, menus, popovers, toasts and Android BACK handling: read
  `docs/modals-audit-and-plan.md` (inventory, WebView support matrix,
  `<dialog>` conversion plan; supersedes plan items 0.4/2.4) before touching
  `showModal()`, the lightbox, webxdc/HTML-viewer/in-app-browser overlays or
  the call screen. The `<dialog>` conversion in that plan has not started.
  `docs/native-elements.md` records the native controls that landed on
  2026-10-07 (popover, forms, `<progress>`, `<time>`, composer hints,
  field-sizing); its survey tables are the original notes.
- Keyboard shortcuts and accessibility beyond the component audit (focus
  order, roving tabindex, reduced motion, forced colors, contrast, text
  scaling, touch targets, TalkBack): read `docs/accessibility-and-keybindings.md`
  (Delta Chat Desktop shortcut reference, gap table, phased plan P0–P5)
  before adding any key handler. New shortcuts go through the planned
  registry (`app/js/keybindings.js`, plan P0.1), not ad-hoc `keydown`
  listeners. Enter handlers must ignore IME composition (`isComposing`).
- SVG icons are inline strings; no icon library. Canonical set is `P`/`ICON`
  in `app/js/icons.js` (**90** glyphs on master) mirrored by generated
  `ui/VeltaIcons.kt` (`node tools/gen-kmp-icons.mjs`, never hand-edit). Pruned
  names are test-banned (`tests/icons.test.mjs`): `dash`, `loop`, `check` →
  `tick1`, `playDiag`/`videoPlay` → `playFilled`, `downloadTray`/`downloadBar`
  (use `notifications`/`download`/`smileyOutline`), `bell` → `notifications`,
  `markRead` → `tick2`, `otherRelay` → `wsTransport`, `dotsVertical` →
  `dotsVerticalLg`, `openExternal` → `openLink`, `imageQuality` → `photo`,
  `relaySend` → `send`. Filled brand marks `LOOP_SVG`/`DASH_SVG` live outside
  `P`; `data-icon="loop"`/`"dash"` placeholders hydrate to them. Drawer
  glyphs must be pure outline. `qr`/`invite` share Biticon MIT `QR_GLYPH`.
- CSS is a single hand-written file (`app/css/main.css`).
- The plain `app/` tree has no service worker (`app/sw.js` was removed,
  #48). The dist worker's cache name is the content hash in §4.2.1, not a
  hard-coded constant.
- `app/vendor/` files carry local fixes for upstream bugs (the zoom
  normalization and the tail-window snap in `virtual-scroller.js` are
  patches, not upstream code — VENDORISSUES #1 and #18).
  Read `VENDORISSUES.MD` before upgrading or re-vendoring any of them, and
  re-apply the local patches afterwards.
- **Modal async flows: settle BEFORE close.** `showModal`'s `close()` fires
  `onClose` synchronously, and `onClose` handlers typically resolve the flow's
  promise with null/`false`. If the flow calls `close()` first, the close-path
  settlement wins the `settled` race and the real result is silently dropped
  (this swallowed every successful QR scan once — the reject toasts worked,
  successes vanished). Always `finish(result); close();` — never the reverse.
- **Never open the Android soft keyboard over the camera.** Focusing an input
  raises the keyboard; any scan flow must `blur()` inputs while scanning and
  focus back only when returning to paste mode (`qr-scan.js` gates its initial
  `focus()` on the camera being unavailable).
- **CSS `display` beats the `hidden` attribute.** An element with both a
  class rule `display: flex|block|…` and the `hidden` attribute stays visible
  (author styles always win over the UA rule). Add an explicit
  `.foo[hidden] { display: none; }` whenever a styled container is toggled
  via `hidden` (bit us on the splash's action/form panes).
- **No BOM when rewriting files on Windows.** PowerShell 5.1
  `Set-Content -Encoding UTF8` always writes a UTF-8 BOM, and tauri-build's
  JSON parser dies on it (`unable to parse JSON Tauri config file … expected
  value at line 1 column 1`) — it killed both release workflows of v1.4.24
  (Windows + Android) at the `velta-app` build-script step while every other
  tool (cargo, node, browsers) accepted the BOM silently. Rewrite files with
  `[IO.File]::WriteAllText($f, $text)` / `WriteAllBytes` (BOM-less UTF-8), or
  after any `Set-Content -Encoding UTF8` sweep, check and strip the
  `EF BB BF` leading bytes of every touched file before committing. Full
  incident: `docs/agents/release-ci.md`.

### 6.3 Python

- `black` and `ruff` with `line-length = 120`.
- `isort` profile set to `black`.
- Both `core/python` and `core/deltachat-rpc-client` use `pyproject.toml` and
  `setuptools`.

### 6.4 Visual design
- Token snapshot: `design/velta-design-system.html` + `.svg`. Header version
  matches APP_VERSION. 2px spacing grid; odd steps on the ladder are amber
  documented exceptions (bubble `7 10 6`, composer `13`, ±5 media bleed,
  pin-tray `9`) — do not snap them to even pixels.
- **No pure black or pure white.** Opaque text and surface colors stay in the
  soft families: whites `#f2f2f5`/`#f4f4f4`, blacks `#0b0b10`–`#1c1c26`
  (`avatar.js` states the rule for fingerprint tiles; keep it everywhere).
  Exception: the opt-in "Pure black (AMOLED)" setting (`velta-amoled`, `html[data-theme=dark][data-amoled]`) sets only `--bg`/`--bg-chat` to #000; elevated surfaces stay grey; covered by the `amoled` theme in `scripts/e2e-contrast.mjs`.
- **WCAG AA contrast (≥ 4.5:1)** for every text/background pair. Measure with
  the WCAG relative-luminance formula and composite translucent layers over
  their real bubble color first — e.g. reply quotes sit on
  `--bg-reply` over `--bg-bubble-out`, not on a plain background. The
  `.msg-quote` palette block in `app/css/main.css` documents the current
  per-theme/per-side choices (5.2–7.0 : 1). Generic accent/dim tokens often
  fail on colored bubbles (accent on `--bg-bubble-out` measures 2.58 : 1), so
  always measure the actual combination. Bubble-internal `.btn-text`
  actions ("Show Full Message…", transfer Retry) are scoped per surface in
  main.css: `.msg-row.out` uses `--text-meta-out`, light incoming a darkened
  `#1a68b8`, brutal incoming `--accent-2` — raw accent fails on all three
  (3.0/2.85/1.67 plus 4.19 on brutal incoming). Keep new inline buttons on
  those scoped rules, not bare `.btn-text` inside a bubble.
- **Identity avatars (user contacts)** always render the color matrix as the
  background — never a solid color. The matrix uses equal-height rows
  (3 squares / 2 rects / 2 rects / 3 squares), deterministic per-fingerprint
  colors, and never places similar hues on neighboring cells (see
  `colorForCell` in `avatar.js`). The fingerprint glyph sits on a soft-black
  badge (`#1c1c1c`) in soft white (`#f4f4f4`); a contact's photo replaces the
  glyph as a rounded square padded inside the matrix with a thin dark ring.
  On a fine pointer with hover, a custom photo (`.velta-avatar-photo`) in the
  chat header and the profile sheet grows to fill the tile, matching message
  rows (#39). Group/channel avatars are exempt (solid color + photo/initials).


- **Contrast is a hard rule for every text (2026-10-20).** All text meets
  WCAG AA: **4.5:1** for normal text, **3:1** for large text (>= 24px, or
  >= 18.66px bold) and for meaningful icons and UI borders. It must hold in
  **dark, light and brutal**, on **incoming and outgoing bubbles**, and with
  **custom accents** (Chat appearance; test at least a dark, a mid and a
  light accent such as yellow `#f2e14c`). Accent-colored text uses
  `--accent-text` (UI) / `--accent-text-in` (inside bubbles); ink on accent
  fills is `--on-accent`; sender names go through `senderColorVars`
  (chat-view.js); a custom accent derives every one of them with
  `deriveAccent` (chat-appearance.js), which must keep them >= 4.5:1.
- **Tokens only in reworked areas.** Calls, the group call bar/app, Chat
  appearance, device info, settings export, multi-device note, message
  labels: colors come from custom properties; `var(--x, #hex)` fallbacks are
  banned app-wide (every token is defined). `tests/design-token-guard.test.mjs`
  enforces it; the 1:1 call screen uses the `--call-*` tokens.
- **UI change checklist** (before committing any UI change):
  1. Tokens, not raw colors/sizes; new tokens go into `:root`, light and
     brutal as needed, and into `design/velta-design-system.html` + `.svg`
     (restamp the header with APP_VERSION and the date).
  2. `node --test tests/**/*.test.mjs` (includes `bubble-label-contrast` and
     `design-token-guard`).
  3. `node scripts/e2e-contrast.mjs` (mock core; every theme × default,
     dark, mid and yellow accent; lists each offending element with its
     ratio; `--quick` = default + yellow, as in CI). Zero violations.
  4. `node scripts/e2e-narrow-overflow.mjs` after layout changes.
  5. Built-in webxdc apps (Beam, Circle) changed:
     `node scripts/e2e-xdc-contrast.mjs [--shots DIR]` (dark/light ×
     in Velta / not in Velta at 360px; also fails on horizontal overflow,
     a raw id in the text or a wrong velta.cc line). Zero violations.
- **Full contrast run takes ~20 min** (`--quick` alone is ~7 min, mostly
  waits). Give it that budget: a caller time limit kills the browser and
  the script then dies with "Target page, context or browser has been
  closed" — that is the timeout, not a real failure.
- **Webxdc design tokens.** A webxdc cannot load Velta's CSS, so each
  built-in app bundles `velta-tokens.css` (colors, radii, font size from
  main.css's dark `:root` and light blocks, light via
  `prefers-color-scheme`, plus a `--sp-*`/`--fs-*` scale), generated by
  `node tools/build-builtin-xdc.mjs` into `app/webxdc/{send-direct,group-call}/`.
  Never edit the copies; `design-token-guard` fails when one drifts from
  main.css or when the apps use raw colors/font sizes. The velta.cc line
  shows only without `webxdc.veltaCall`; never mention any other velta.cc
  host in the apps.

### 6.5 Profiling (JS + Rust)

Linters don't find runtime bottlenecks. Use:

- **JS (WebView):** Chrome/Edge DevTools → Performance while scrolling the chat
  list or opening a busy chat. Optional: wrap hot paths with
  `performance.mark` / `performance.measure` (event batch handling, chat-list
  refresh, markdown render) and read them in the same flame chart.
- **JS on phone:** Android Studio Profiler on the WebView process when DevTools
  isn't enough (CPU + memory).
- **Rust (desktop):** `cargo flamegraph` (or `samply` / `perf`) on a release
  build for sync / p2p / Tauri command cost. Criterion benches for small pure
  functions.
- **Rust on phone:** Android Studio CPU profiler / `simpleperf` on the
  in-process core.

Skip Lighthouse for the installed app; it's only weakly useful for PWA mode.

### 6.6 Public-repo hygiene — private relay identifiers (hard rule)

This repo is public; the operator's relay is private. NEVER commit the
relay's domain, its IP, the hosting-provider name, or the short host
label — not in code, docs, tests, commit messages, issue text, or release
notes. Docs and tests use `relay.example.org` / `<relay-domain>` /
`<relay-ip>` placeholders. Before EVERY push, this sweep must be empty
(binary PNG hits are fine):

```bash
git grep -nE "aeza|95\.181\.162\.170|\ba7\b" -- '*.md' '*.mjs' '*.js' '*.rs' '*.toml' '*.json'
```

CI runs an unfiltered-PR job `privacy-sweep` (`.github/workflows/privacy-sweep.yml`,
`tools/privacy-sweep.mjs`) on **added lines only** — the full-tree command above
already matches `AGENTS.md`'s own pattern line and two pre-existing negative-assertion
tests on master, so the CI check scopes to `+` lines (and `buro\.dev`) with no
path-ignore escape. Keep checking pre-push diffs too; merge commits can still carry
tainted blobs from older branch commits, so rewrite a branch before merging if its
commits ever contained a host.

On 2026-10-09 the identifiers leaked into 6 commits across 2 sessions and
the whole history was rewritten with `git filter-repo`
(--replace-text + --replace-message; force-push `88f15966` → `15372ed`).
Consequences to remember: commit SHAs from 2026-10-09 cited in old notes,
chat summaries, or issue bodies are DANGLING (pre-rewrite); old SHAs stay
fetchable on GitHub by exact SHA until GC; and any other working copy of
this repo must `git fetch && git reset --hard origin/master` before its
next push or the tainted commits come back.

---

Release-by-release pitfalls (§6.7–§6.15, 1.4.70 → 1.5.2) moved verbatim to [docs/agents/pitfalls.md](agents/pitfalls.md).

### Device-chat texts (Velta wording, no core change)

Core writes its device messages from stock strings. `app/js/velta-strings.js`
holds Velta's versions and `JsonRpcCore._applyVeltaStrings()` sends them with
`set_stock_strings` on every boot/reconnect (they are in-memory, process-wide).
The Velta welcome IS core's `core-welcome` message (StockMessage 71), so core
adds it once, at the first configure only; already-configured accounts carry
that label and never get it; imported backups are skipped by core.
`_prepareFirstConfigure()` claims `core-welcome-image` (empty message) on
unconfigured accounts so the Delta Chat photo never lands. Tests:
`tests/velta-device-messages.test.mjs`.

### @mentions (no core change)

`app/js/mentions.js` + docs/mentions.md. Wire format is plain text
`@Name (XXXX)` (XXXX = first fingerprint group, from `avatar.js
fingerprintFor`). chat-view loads the open group's members + codes
(`_loadMentionMembers`, ≤600 ms before first paint), passes them to
`renderMarkdown(text, { mentions })` and the picker; `_mentionKey` is part
of the row-cache signature. Muted-chat notify exception: `app.js`
incoming-msg (`mutedChatAllows`) and Rust `bg_notify_incoming`
(`mentions_in_muted`, `text_mentions_name`, name only). Tests:
`tests/mentions.test.mjs`.

## 7. Testing strategy

### 7.1 Rust core

- Unit and integration tests are embedded in `core/src/` and run with `cargo test`.
- Fixtures live in `core/test-data/`.
- Some tests are marked `#[ignore]` because they are slow or require external
  services; run them with `cargo test -- --ignored`.
- Fuzzing lives in `core/fuzz/` and uses `cargo-bolero`.
- Benchmarks live in `core/benches/`.
- Online/live tests require a test chatmail server; set `CHATMAIL_DOMAIN` for
  the Python RPC tests.

### 7.2 Frontend

Regression suites (Node's built-in test runner, no dependencies; the
`tauri-bundle` bundler test needs `npm ci` in `velta-app/` first). Run the
whole set — **294 files, 1978 tests as of 2026-12-28** (verified on this
Windows checkout with `velta-app/node_modules` and Python 3.12 as `python`
but no working `python3`+websockets: **1971 pass, 0 fail, 7 skipped**).
The 6 `python3`+websockets skips are 5 in `tests/ws-proxy-auth.test.mjs` and
1 in `tests/ws-proxy-relays.test.mjs` — their Python `bridge.py` imports
Unix-only `fcntl`, so they run in CI (Linux) and skip rather than run under
Windows Python. The 7th skip is `tests/release-version-pins.test.mjs` when
the built sidecar binary is absent. A sidecar that is present but older than
vendored core fails that pin instead of skipping. `python` (Python 3.12) on
PATH is enough for `apply-core-patches.test.mjs` and `pwa-onboarding.test.mjs`
(Python discovery there probes `python3` → `python` → `py -3` for a working
interpreter, so a broken Microsoft Store `python3` stub is skipped in favour
of a real `python` on PATH). The WindowsApps `bash` stub breaks
`tests/pwa-web-onboarding-workflow.test.mjs` (use real Git Bash). New
`tests/rpc-screen-trace.test.mjs` (11 tests from #1013) pins per-scenario RPC
method sequences/round trips for `tools/rpc-screen-trace.mjs`.
Includes SOCKS5 proxy, relay pause/autorelay, native attachment encryption,
Android lock-screen contracts, and logging opt-in from the 2026-11-02
PR stack. 1.4.86: diagnostics bar
leaves with the chat, history stays on screen after a send, row height is
read after replace.
1.4.82: languages #129,
app catalog #137, chats in common #171, invite-card swipes #87; New channel #155,
click-to-copy `` `code` `` spans #156, pin-tray permissions #157; 1.4.80: +link actions
(#161: menu Copy/Open, touch-only Share, mobile Show-links list), bubble
action bar with reaction row + tray, known-contacts filter; post-1.4.76: +reply threads / thread panel + live counts, Unread chip, Velta device messages, @mentions, msg-id cache race; 1.4.76: +group calls, call permissions,
network resume, contrast/token guards, webxdc tokens; 1.4.75: narrow-viewport CSS guards, device info,
chat appearance, hyphenation, settings export/apply, reactions scale):

```bash
node --test tests/**/*.test.mjs
```

Chat-list time (`app/js/format.js` `formatListTime`/`formatDay`,
`tests/format-list-time.test.mjs`): LOCAL CALENDAR days, not a 24 h window —
today `HH:MM`, yesterday `Yesterday`, 2–6 days ago weekday, same year `Oct 3`,
older with year; future timestamps never get a weekday. Never pass
`hour12:false` together with `hourCycle:'h23'` (V8 renders 00:05 as 24:05).

Instant View research (AMP vs Readability vs JSON-LD, not implemented):
`docs/research/instant-view-research.md`.

Own-reaction toggle (`app/js/reactions.js`, `tests/reaction-toggle.test.mjs`):
core `send_reaction(acc, msgId, list)` REPLACES our whole reaction set, so
`[]` removes it and `[e]` replaces it; Velta keeps one emoji per sender.
`reactionToggle(reactions, emoji)` → `{send, removing, reactions}`: tapping
the emoji we already sent removes it, any other replaces it. All entry points
(chips under the bubble, desktop quick-reaction menu, phone sheet incl. the
emoji tray, message-info chips) go through `ChatView._toggleReaction`, which
patches chips optimistically via `onMsgUpdated` and rolls back + toasts on
error. `core.setReaction(chatId, msgId, list)` (rpc + mock) is the wire call;
`addReaction`/`clearReaction` stay for the battery marker. Chips are
`<button aria-pressed>`; our emoji is `.mine` / `aria-pressed="true"` in the
chips, the sheet (`showMessageSheet({selected})`, shown first if not in the
grid) and the context menu (`pressed` item → `.ctx-item.pressed`). Local P2P
chats (`chat.isP2p`, 1:1 and groups) carry no reactions (`reactions: null`,
`addReaction` not proxied), so the React entries and chip taps are off there.

Recent commands (#135, `tests/recent-commands.test.mjs`):
`app/js/recent-commands.js`. Sending a message whose first line starts with
`/` (not edits) records that first line, trimmed, ≤64 chars, into
localStorage `velta-recent-commands` = `{acc: {global: [...], chats: {chatId:
[...]}}}` — distinct, most-recent-first, capped 10 per list (≤200 chats per
account, oldest pruned). Lookup is PER-CHAT, falling back to the account-wide
global list when the chat has none. When composer text starts with `/` (single
line) a `role=listbox` `<ul id=recent-commands>` is appended inside
`#main-composer` (made `position: relative`), `bottom: 100%`, prefix-filtered
case-insensitively. Textarea gets `aria-autocomplete/aria-expanded/
aria-controls/aria-activedescendant`. ArrowUp/Down move, Enter/Tab insert the
active option (Tab with none = first), Escape/blur/send hide; Enter with NO
active option still sends. Selection inserts `cmd + " "`, never auto-sends.
Option taps `preventDefault` on pointerdown/mousedown so the Android soft
keyboard stays up. `_bindComposer` keydown calls `handleKey` FIRST. There was
no @-mention autocomplete to reuse; styles mirror `.ctx-menu`.

Attach menu apps and commands (#137, `tests/app-browser.test.mjs`):
the attach menu adds two `<details>` — Apps (10 most recent webxdc apps
this account sent or opened, plus Browse apps…) and Commands (the same
per-chat list; a tap inserts `cmd + " "`, never sends). Recent apps are
localStorage `velta-recent-apps`. Browse loads `{mirror}/xdcget-lock.json`
through core `get_http_response` (the page CSP has no https connect-src).
The default mirror is `https://apps.testrun.org`; extras are
`velta-xdc-mirrors` (≤8). The last mirror that returned a non-empty catalog
(`velta-xdc-mirror-ok`) is tried first; a throw or an empty index skips to
the next. A download is sent only when `isValidXdc` accepts it, from that
mirror's `cache_relname`.

Admin groups (#177, core quilt #19) are **disabled and archived since core 2.71.0** (`archive/admin-groups/README.md`):
`ADMIN_GROUPS_ENABLED = false` hides the New group switch, `rpc-core.js` / `mock-core.js` never report an admin
(`getGroupAdminId` → null), KMP's `groupAdminIdOf()` returns null; grep `ADMIN_GROUPS_DISABLED`. The text below
describes the archived feature, whose rules stay in place for a restore.
Admin groups (#177, core quilt #19, ArcaneChat-compatible): `app/js/admin-group.js` (`adminCaps(chat)`) decides
which controls show from `chat.groupAdminId` (rpc-core `getGroupAdminId` → FullChat.groupAdminId; 1 = us,
null = regular group). The chat info sheet and chat-view load it themselves. Non-admins never see edit/add/invite/
pin/timer actions; the admin gets Remove on members and delete-for-everyone on any message. The receiving cores
enforce the same rules, so the UI only mirrors them. Messages from the group admin carry an
**Admin chip** in the sender line (after the bot chip; 88c1620), patched into already-rendered rows when
`groupAdminId` loads late; mock demo via `?mockadmin=`. Shipped in 1.4.88. Plan, interop and limits: archive/admin-groups/admin-groups-plan.md.

UI language (#129, `tests/i18n.test.mjs`): English in the source is the
key. `app/locales/fr.json` and `ru.json` map that key to a translation; a
blank or missing value stays English. Settings → Language (also the
`language` line in a settings export) stores `velta-lang` as `fr` or `ru`
and reloads; English removes the key. `documentElement.lang` follows it
(`ui-scale.js` before first paint). `t()` runs in menus, toasts, modals
and footer buttons, and `translateTree` fills `data-i18n*` in `index.html`.
Drawer rows whose label is `Something: on/off` stay English. Picker names
are English, Français, Русский and are not translated. Velta, Velta Circle,
Velta Beam, QR, Delta Chat and chatmail stay as written.

Hashtags (#134, `tests/hashtags.test.mjs`): `app/js/hashtags.js` finds
`#tag` (Unicode letters/marks/digits/`_`, at least one letter, ≤64 chars,
`#` must start a word — `C#`, `&#123;`, `a#b`, `##x` stay text; `#123` is an
issue number, not a tag). markdown.js scans only the text left after
[label](url), bare and scheme-less links, so URL `#fragments` are never tags,
and renders `<button type="button" class="hashtag" data-hashtag="#tag">`
(native focus + Enter/Space). chat-view's row click dispatches
`velta-hashtag`; app.js `openChatSearch(prefill)` opens the existing
"Search in chat" modal prefilled (core `search_messages` scoped to the
chat; P2P chats filter loaded rows). `` `code` `` spans (#156,
`tests/code-span.test.mjs`) are taken out before links, emphasis,
hashtags and mentions: a paired same-line backtick span renders
`<button type="button" class="msg-code" data-copy-code>` and chat-view
copies its text on click. Unpaired, empty, or cross-line backticks stay
literal. There is no fenced code block.

The suites pin renderer logic without a browser: account isolation
(rpc/chat/app), event polling, message-update hardening, read tracking,
scroll restore, incremental chat list, category bar, local groups/media/typing,
plus the newer areas — relay-line connectivity parsing, the offline
escalation (`relay-offline-state.test.mjs`) and the #102
delayed-send state machine (`relay-send-error.test.mjs`), profile deletion
wrapper boundaries (`delete-account.test.mjs`), the sync-only-active IO
funnel (`sync-only-active.test.mjs`), wasm worker boot/checkpoint ordering
driven through the real worker script (`wasm-boot-order.test.mjs`), the
identity-backup crypto + restore-ordering pins (`identity-backup.test.mjs`),
the refresh lock wait (`wasm-session.test.mjs`),
numbered OPFS snapshots + sqlite export (`wasm-opfs-snapshot.test.mjs`),
identity-restore checkpoint-before-reload and SW update (`pwa-update-and-restore.test.mjs`),
backup export naming/gating + gzip round-trip (`backup-export.test.mjs`),
PWA notifications + wake-lock wiring (`pwa-notify-wakelock.test.mjs`),
the splash version line (`splash-version.test.mjs`), and
the modal-history
contract — join-invite confirms AND the add-relay reopen points
(`join-invite-flow.test.mjs`).

The local-chat suites (`local-*.test.mjs`) pin the adapter contract of local
groups (ids, ticks derived from per-member acks, system lines, member
management), group media (per-member transfer state, aggregated bar, Retry,
de-duplication) and the typing indicator (3 s repeat / 5 s idle sender, 6 s
expiry, the off switch, multi-name text). The engine side is covered by the
`p2p::tests` Rust unit/integration tests (`cargo test --lib p2p::` in
`velta-app/src-tauri`).

These cover the account-isolation contract: stale account results (A→B→A),
entry-account-pinned RPCs, view lifetime across close/reopen, per-account
drafts, popup settlement, attachment flows (the image preview modal is
settled by clicking its Send button in the stub DOM), and the event
long-poll contract: expired `get_next_event_batch` requests stay registered so
their late responses are dispatched (never dropped) and dispatched exactly
once, with account attribution still enforced; a batch re-polls immediately
(no per-event pause, #25), `velta_core_events` notifications (Android
batches forwarded by the Rust poller) are dispatched the same way,
handlers run in arrival order and a stuck handler
holds the queue for at most `eventHandlerStallMs`. The hardening suite pins the
event-storm defenses: duplicate message updates take the changed path at
most once (no repeated `onItemHeightDidChange` for unmounted rows), row
signatures survive unmounted updates, and `msgs-changed` bursts collapse
into one tail refetch per gap. The chat list refreshes incrementally
(#25): `chatlist-changed` refetches the entry ids (plus items only for new
chats), `chatlist-item-changed{chatId}` refetches that one item, bursts
coalesce into one trailing refresh, the archived count uses ids only,
Diagnostics appends patch their row locally without chat-list RPCs, and
local chat (`velta-p2p`) or cores without `chatlistEvents` keep the full
refresh. Opening a chat costs one `getChat` (a single chatlist item, never
the whole list), handed to `chatView.open(chatId, chat)`. Row mounting is
windowed (#44): the first `CHAT_ITEM_FULL_ROWS` (40) rows are full
`<velta-chat-item>`s, the rest are fixed-height `.chat-item-ghost` divs
(66px — one real row) that an IntersectionObserver (600px rootMargin)
upgrades as they approach the viewport; ghosts are never downgraded, and
environments without IntersectionObserver (the headless harness) mount
everything as before. Item data for every row is always in `state.chats`
(one bulk RPC), so an upgrade is pure DOM work. Run them after touching `rpc-core.js`,
`app.js`, `chat-view.js` or `ui.js`.

Known-broken (pre-existing, re-checked 2026-09-26 on v1.4.38): the DOM
stubs now implement `addEventListener`, so the chat/app suites run, but
`app-account-isolation` fails cases 10–14 (late getChat completion/rejection,
account-listener refresh) and `chat-account-isolation` fails 17 (attachment
send retarget) and 23 (close cancels settling). Compare against master
before blaming a change; every other suite, `read-tracking` included, is
green.

Beyond that, the primary verification path is manual:

1. Open `app/index.html` in a browser. Force demo mode with
   `localStorage["velta-mock"] = "1"` (or the drawer's "Demo mode"
   checkbox) to verify UI behavior without a backend; the mock ships demo chats,
   media, and a 2400-message chat for scroller testing.
2. Run a real backend (`deltachat-rpc-server` or the Tauri app) and confirm
   the transport switches from mock to real.

For end-to-end verification against a **real core** (message delivery,
deletion requests, SecureJoin), the setup used during development is:

1. Serve `app/` from any static server with `Cache-Control: no-store`
   (avoids stale module caching in the browser). The ready-made option is
   `python tools/serve-dev.py [port]` (default port 8747) — it serves `app/`
   with `Cache-Control: no-store`. Plain `python -m http.server` sends no
   cache headers, and Chromium will then keep serving heuristically-fresh
   modules for hours without revalidating them.
2. Use the Tauri app (it spawns the sidecar) against an isolated accounts
   directory. The page does not connect to a loopback core service.
3. Create two throwaway chatmail accounts (`set_config_from_qr` with
   `dcaccount:https://<relay>/new`), SecureJoin them to each other, and drive
   one side via raw RPC while testing the UI on the other.

Relays rate-limit aggressive sending (HTTP 4.7.1 "too much mail"); pace
test traffic accordingly.

### 7.3 Python bindings

- `core/python` uses CFFI and pytest.
- `core/deltachat-rpc-client` uses pytest against a spawned
  `deltachat-rpc-server`.
- Helper scripts: `core/scripts/run-python-test.sh`, `run-rpc-test.sh`,
  `make-python-testenv.sh`, `make-rpc-testenv.sh`.

---

### Bounded in-memory caches (`app/js/lru.js`)

Renderer caches use the shared `LruCache` (Map-backed; evicts LRU while over
`maxItems` OR `maxBytes`; bytes = string length×2 or a `sizeOf` fn;
`canEvict` pins entries, `onEvict` hook). Don't add a plain `Map` cache that
grows per contact/URL/message, and don't use WeakMap for string keys.
Limits (agreed: ~2 MB or 100 items, whichever first): avatar `svgCache` /
`bgCache`, link-preview `CACHE` (in-flight promises removed on settle),
webxdc `infoCache` (also cleared on account switch). Exceptions:
chat-view `_rowCache`/`_rowSigCache` 300 rows, never evicting a row that
`isConnected`, eviction drops the signature too; avatar `fprCache` 1000
contacts (pending promises pinned); rpc-core `msgIdCache` 20 chats / 2 MB.
webxdc `serials` stays a plain Map on purpose: it is the delivered-serial
watermark, evicting it would re-post old updates; it is per-instance-delete
and account-switch cleared. Tests: `tests/lru-caches.test.mjs`.

## 8. Security considerations

- **Encryption is handled by the core.** The frontend must never touch private
  keys or plaintext mail credentials; it only speaks JSON-RPC to the core.
- **Text-only mode (#300) is a renderer gate, not a transport guarantee.**
  `app/js/text-only-mode.js` decides what the interface loads: covered
  senders' attachments and link previews never get a media URL assigned
  (PWA service-worker reads included), but the mail core still receives
  message data per `download_limit`. Never describe it as stopping
  network downloads. The default state is `unknown` (localStorage key
  absent) and existing installs adopt it without any migration.
- **CSP.** The Tauri `tauri.conf.json` and `tauri.android.conf.json` set a
  restrictive CSP rooted in `default-src 'self'` with no `unsafe-inline` or
  `unsafe-eval` for scripts (inline scripts are blocked — that is relied on,
  e.g. by `boot-net.js`); `img-src`/`media-src` additionally allow the
  `blobfile:`/`webxdc:` custom-scheme origins and the loopback media server.
  The browser/PWA path (no Tauri header) carries the same policy as a meta
  tag in `app/index.html` (1.4.11) — Tauri-only scheme tokens (`ipc:`, `asset:`, …)
  are inert there and kept so the copies stay byte-identical. `diag.html`
  has its own looser dev policy (`unsafe-inline` for its single inline
  script). Keep it tight when adding new frontend capabilities, and update
  **all three** places together: both conf files and the meta tag.
  - `script-src` (1.4.40 cycle) carries ONE inline-script hash: the HTML
    viewer's link interceptor (`HTML_VIEW_LINK_JS` in chat-view.js) injected
    into the sandboxed srcdoc frame. The hash whitelists those EXACT bytes —
    change the snippet and the three CSP copies in one commit. Mail's own
    inline/remote scripts stay blocked.
  - `frame-src https:` used to serve the JS iframe in-app browser, which is
    removed (unreleased v1.5.15); no web UI code loads remote URLs in an
    iframe any more. Check before narrowing it. V-06's fix (#64) is elsewhere: the HTML viewer's
    `onFrameLink` now verifies `e.source === frame.contentWindow`, so only
    the srcdoc mail frame can hand links to the open chain — do not replace
    that check with origin string matching (the srcdoc frame's origin is
    opaque/null).
  - `connect-src` is loopback-only again (1.4.16): the github hosts that the
    update banner briefly added were removed — the version check runs
    shell-side (`get_latest_version` ureq command in lib.rs), and shell HTTP
    is not CSP-bound, so the renderer has NO GitHub reach. Do not re-add
    github hosts for it: release downloads 302 to a randomized CDN URL, so
    CSP path pinning can never scope them (CSP paths are not a security
    boundary), and the cross-origin page fetch fails on CORS regardless
    (GitHub's CDN sends no ACAO headers — that is what silently killed the
    banner in 1.4.14/1.4.15). Do not re-add `ws://127.0.0.1:20808` or
    `http://127.0.0.1:20809`: that service APK is gone, and nothing
    authenticated the listener. Never re-widen connect-src beyond loopback.
- **Webxdc sandbox is opaque-origin.** `webxdc-manager.js` deliberately omits
  `allow-same-origin` from the iframe sandbox: every mini-app document gets a
  unique opaque origin and can reach neither the host page nor other apps'
  data. The shim's postMessage bridge works unchanged (`webxdc_serve`
  answers with `Access-Control-Allow-Origin: *`), and `webxdc-shim.js`
  shadows `localStorage`/`sessionStorage` with an in-memory store because
  real storage throws in opaque origins. Do not re-add `allow-same-origin`
  — all webxdc apps share the `webxdc.localhost` origin, so same-origin
  would let a malicious app read every other app's blobs.
- **webxdc blob serving is instance-gated** (V-05/#63): `webxdc_serve`
  refuses any non-icon blob whose `<account>/<msg>` prefix differs from the
  instance registered via the `webxdc_begin` command — the manager calls it
  right before setting the iframe `src` (never rely on an index request to
  set the open instance; that is the request an attacker could forge).
  ACAO `*` stays because opaque-origin frames need it for fetch(); the gate
  is what keeps cross-instance reads dead. Only `icon.*` files are exempt
  (chat-list cards load them for apps that are NOT open; icons are public
  to every chat member anyway).
- **Webxdc responses carry their own CSP** (`WEBXDC_CSP`, webxdc_serve.rs):
  the app CSP does not apply to custom-protocol responses, so without it
  mini-apps had unrestricted network access. KEEP it on every webxdc
  response; no remote hosts, webxdc origins + `data:`/`blob:` only. Do NOT
  add `webrtc 'block'` (Delta Chat desktop ships it): Chromium logs
  "Unrecognized Content-Security-Policy directive" for every webxdc app and
  ignores the directive anyway — WebRTC is instead disabled in the injected
  shim (RTCPeerConnection stubbed before app scripts run, webxdc-shim.js).
- **Blob/media servers answer only the app's own origin** (`media_cors`,
  lib.rs): no `Access-Control-Allow-Origin: *`; requests with a foreign
  Origin — including `null` from sandboxed frames (webxdc, HTML viewer) —
  are refused. The loopback media token is 128 bits from `OsRng`.
- **Peer-supplied ids never reach a path unchecked** — local-chat transfer
  ids go through `is_safe_transfer_id` (p2p.rs) before `partial-{id}`.
- **Message-derived strings are always escaped** before `innerHTML`,
  including reactions (the core accepts any short token as a reaction).
- **Deep links ask before doing damage** (1.4.28): a `dcbackup:` link (any
  web page or app can open one) confirms with the user before importing and
  switching to a profile — `handleDeeplinkFromUrl` shows a `confirmModal`
  and pins the account epoch across it. KEEP that confirmation. Note
  `chooseRelayOrNewProfile` renders no "new profile" button for `dclogin:`
  — the lookup must stay optional-chained or the flow dies on a TypeError.
- **PWA protocol handler.** `manifest.webmanifest` registers `web+dcaccount` as a
  protocol handler. Validate incoming `?qr=` parameters before passing them to
  the core.
- **Invite links.** `app/js/invites.js` parses invite links, mirrors custom hosts onto
  the canonical `https://i.delta.chat/#…` scheme the core accepts, and renders them as
  invite cards. Only links whose host is in the domain registry (drawer → "Invite link
  domains"; built-ins mirror the AndroidManifest intent filters) are treated as invites.
  Short invite links (`https://deltachat.id/<name>`, the username service) are detected
  and expanded to the full invite URL (the page JS-redirects, so it is a fetch + HTML
  extraction, not a 3xx follow): shell-side via the `expand_invite_link` command
  (renderer fetch is CORS-blocked), with a bare-fetch fallback and a localStorage cache
  (`velta-short-invites`). Until expanded, messages render a pending card hydrated by a
  document-level MutationObserver in `invites.js`. `openpgp4fpr:` QR text rides the
  same pipeline: the manifest scheme entry makes Android offer Velta, and
  `parseInviteLink` passes the text through to the core natively (1.4.26).
- **Trusted binaries.** The prebuilt `deltachat-backend/` binaries are static
  except for system libraries. If you rebuild them, prefer vendored OpenSSL and
  SQLite to minimize external runtime dependencies.
- **No unsafe code in the core.** The `deltachat` crate forbids `unsafe`; keep
  it that way.
- **Data at rest is keyed (#178) on native keyed shells (Tauri desktop/Android and KMP Android) — one live mode since #916; PWA encrypts its whole OPFS snapshot.** One random
  256-bit DEK per install opens every account's SQLCipher database; it
  reaches the core as the `VELTA_DB_KEY` env var (core quilt patch #20,
  read in `Accounts::load_accounts`/`add_account`). Tauri desktop instead
  starts `velta-rpc-server --db-key-stdin`, strips any inherited
  `VELTA_DB_KEY` from the child and writes the DEK (an empty line =
  keyless) as the first stdin line; the sidecar refuses to start if stdin
  ends before that line. Callers without the flag (KMP desktop, benches,
  tests) keep the env path. Custody per platform:
  desktop keychain (`keyring`, scoped per identity since #527:
  `chat.velta.dbkey.<identifier>` — the legacy shared `chat.velta.dbkey`
  item is adopted only when it demonstrably opens this identity's
  databases, then isolated), the app-lock PIN, or
  Windows Hello. Either wrap REPLACES the keychain as the key root. The
  PIN is Argon2id in `<data>/dbkey.wrap`. Windows Hello (rewritten 11-07,
  `cfg(windows)`, `win_hello.rs`) AES-256-GCM-wraps the DEK under
  `SHA-256("velta-hello-kek-v1" || signature)`, where the signature is a
  KeyCredentialManager sign of a fixed challenge (credential
  `chat.velta.dbkey`, created on first enable) — the signature IS the Hello
  gesture, so enable prompts once and every unlock prompts. NCrypt is NOT
  usable here: `NCryptCreatePersistedKey` on the Passport provider returns
  NTE_INVALID_PARAMETER (0x80090027) for every third-party name (creation is
  fenced to OS components; measured Win11 26300), and the default NGC
  decryption key refuses third-party decrypt (NTE_BAD_KEYSET, no prompt).
  KeyCredentialManager has no delete API — "clear" drops the wrap and leaves
  the dormant credential. The prompt (CredentialUIBroker's "Credential
  Dialog Xaml Host") is auto-focused by a watcher thread while create/sign
  is in flight — from an unpackaged desktop app it otherwise opens behind
  the calling window; the WinRT API takes no parent HWND. The wrap is
  `<data>/dbkey.wrap.hello` (`VLTHW` +
  version + `nonce‖ct`, 66 bytes). `hello_wrap_path` is `#[cfg(windows)]`
  and `hello_wrap_ct` is `#[cfg(any(windows, test))]`: a macOS release build
  denies unused functions (`-D warnings`), and an ungated helper fails the
  DMG the way v1.4.44's `chat_link_with_token` did. `hello_set` verifies the
  seal with a local GCM round-trip before the file is written and the
  keychain item is deleted; a cancelled prompt leaves the keychain. Both
  wraps may be set. Removing one leaves the other. Removing the last writes
  the keychain first, then deletes the file. Do not put a consent popup in
  front of DPAPI — any process running as the user can skip it.
  `hello_supported` is device support (`IsSupportedAsync`), not merely
  Windows; the button stays hidden otherwise. A wrap session STARTS LOCKED:
  the sidecar spawns
  keyless, `unlock_with_pin` / `unlock_with_hello` re-migrates and respawns
  it keyed (`spawn_sidecar` owns the child). The lock screen is Hello when
  that wrap exists, and the PIN form as well when `dbkey.wrap` exists.
  `lock_now` emits the same shape. `probe_db_lock` must copy both `mode`
  and `pin` or the PIN form disappears on cold start;
  Android Keystore (`org.velta.VeltaKeystore`) with the optional biometric
  lock (`org.velta.VeltaLock`: an auth-bound KEK `velta_kek_auth` wraps the
  DEK into `dbkey.wrap.auth`, the plain wrap is removed, and
  `init_android_core` bails "app-locked" until the activity's
  BiometricPrompt hands the DEK to `VeltaCore.startWithDek` — headless
  push/job cold starts stay down). Android since 1.4.89 also has the Velta
  app-lock PIN (same Argon2id wrap, `noBackupFilesDir/dbkey.pin.wrap`,
  `android_pin_set/clear/unlock` in lib.rs; with it the plain wrap is
  removed and init bails "app-locked" with `DB_LOCK_STATUS` mode pin) and
  the biometric prompt accepts `BIOMETRIC_STRONG | DEVICE_CREDENTIAL` on
  API 30+ (no negative button then; API 28-29 strong biometric only).
  The native lock overlay (`VeltaLock.showLock`) keeps a persistent
  **Unlock with biometrics** action. **Use PIN** is offered on both lock
  screens when the Velta PIN is on: cold start (`allowPinFallback` while
  the core is keyless) dismisses to the WebView PIN gate; auto-lock over
  a running core verifies in place via `VeltaCore.verifyAppLockPin` /
  JNI `verifyAppPin` (Argon2id + GCM against `dbkey.pin.wrap`, no DEK
  handover — the running core already holds the key; shared backoff with
  the cold-start gate). Auto-lock never `hideLock()`s on that button.
  A cancelled biometric prompt leaves the Unlock action; it re-auths when
  the core is running and unwraps the DEK when keyless.
  The prompt must run on the main thread (`runOnUiThread`); every unlock
  DEK goes through `db_key::prepare` (migration) before the core opens;
  failures carry the BiometricPrompt code+message to the toast, Diagnostics
  and velta.log. Android wrap layout is `[1][12B iv][ct ‖ 16B tag]` sized
  from the doFinal output (`VeltaKeystore.pack`) — sizing it from the
  32-byte plaintext threw on every wrap, so until 1.4.89 Android never
  stored a key and ran keyless. The UI lives in the app-wide **Privacy &
  security** screen (Tauri `openPrivacySecurity` on the main drawer; KMP `Screen.Storage` via Privacy & security row), not
  in Profile management. PWA: the DEK is PBKDF2/PRF-wrapped in
  OPFS (`db-crypt.js`/`db-lock.js`, optional PIN + recovery-code second
  wraps), and the whole OPFS snapshot is AES-GCM encrypted. Native attachments
  (`dc.db-blobs/`), app-local `uploads/` and `<data>/thumbs/` use the VLTA
  format when the raw DEK is present: HKDF-SHA256(`velta/attachments/v1`)
  derives a profile master key, each blob has a random wrapped file key, and
  independent AES-256-GCM 64 KiB chunks support seek and Range reads without
  plaintext temporary files. Core and native readers fail closed on a missing
  or wrong key; legacy blobs migrate one atomic replacement at a time. Deduplication
  hashes plaintext, backups contain standard plaintext entries, and imports
  encrypt under the destination key. PWA keeps its whole-snapshot protection
  (no raw DEK reaches WASM); the separate large-file/Lufi staging path is not
  VLTA-encrypted. OS notifications omit encrypted avatar images rather than
  writing plaintext copies. The desktop thumbnail cache is still wiped in
  `lock_now` and regenerates on demand from the local originals.
  Storage mode (#916): keyed shells have one live storage mode —
  SQLCipher + VLTA (`VeltaEncrypted`). Plaintext `standard` storage (#889)
  is retired as a destination: `resolve_storage_mode` returns
  `VeltaEncrypted` for fresh installs and leftover `standard` markers,
  startup rewrites a `standard` marker to `velta-encrypted` and runs the
  existing keyed `prepare` (`sqlcipher_export`) before the core opens any
  DB, and `Context::open` with our key seals remaining plaintext blobs
  (`migrate_plaintext_blobs`). Tauri `convert_to_standard_storage` refuses
  (`PLAINTEXT_STORAGE_RETIRED`, `can_convert` false, button hidden) and KMP
  `storageConvertSupported()` / `showStorageConvert` are false; KMP's
  shim `start_core` runs `db_key::prepare` pre-open, so KMP standard →
  encrypted upgrades in place without a TAR round-trip (#911 closed).
  Upgrade rollback (#916 follow-up): `dc.db.verifying` marks a swap not yet
  verified. The new encrypted `dc.db` is re-opened and checked (quick_check,
  row counts, identity) on the same boot and `dc.db.plain.bak` is deleted
  right away. The markers are cleared as soon as the database is verified or
  opens with the key, before the backup is deleted, so a used encrypted
  database is never rolled back to the old plaintext later. A rollback also
  moves `dc.db-wal`/`-shm`/`-journal` into the quarantine, because SQLite
  would replay the encrypted WAL into the restored plaintext.
  Sealed shell stores (#621): Tauri `scheduled.json`, `proxies.json` and
  `ws_transport.json` are AES-256-GCM sealed (`vss1:`, `store_seal.rs`)
  under per-store HKDF-SHA256 subkeys of the live attachment key, with the
  prefix, info string and file name as AAD. Plaintext files are sealed in
  place on the first start with a key; while the app is locked the stores
  are neither read nor written, and due scheduled messages wait for unlock.
  Desktop boots the saved proxy and WebSocket transport again after unlock,
  with the app handle.
  Interrupted pre-#916 cutovers still recover with their original sweep
  and `StorageBoot` rules. Exception: KMP Compose Desktop has no DB-key
  custody yet (`storeSealing()` false) and stays keyless. KMP desktop
  `velta-rpc-server` needs `VELTA_ACCOUNTS_DIR` (`Platform.kt` sets it with
  `DC_ACCOUNTS_PATH`) and `ProcessRpcTransport` drains stderr; failed boot
  sets `bootFailed` and renders status + Retry on `Screen.Booting` (#915).
  Agent rules: the one-time plaintext migration runs BEFORE the
  core opens anything and must never see an open `dc.db`; `sync_file` must
  open with `write(true)` on Windows (`sync_all` on a read-only handle =
  Access denied, silently killed every migration once); Kotlin `external
  fun` in an object needs `@JvmStatic` to match a static JNI symbol
  (JNI binds by name at runtime — a mismatch compiles clean everywhere);
  db_key tests live in `velta-app/src-tauri/src/db_key.rs` and need the
  §4.3.1 toolchain locally; the i18n test validates every `R.string.*` a
  Kotlin file references against `values*/strings.xml` in all locales.

---

## 9. Deployment and runtime architecture

### 9.1 PWA served statically

Plain `app/` is the UI smoke test (mock core). The wasm mail product is the C4 dist (§4.2.1);
how to host your own copy, including a PWA on origin A with the
WebSocket proxy on origin B, is `docs/pwa-self-host.md`. The deployed
dist precaches the app shell + wasm in a content-hash-named SW cache
and, since 10-09, posts OS notifications through that SW (§ notification
taps above). The vestigial-SW caveat below applies only to plain `app/`.

- Self-hosters clone `pwa-dist` (`docs/pwa-self-host.md` Quick start) and
  upload that tree except `.git`. From-source path: serve `build/dist-pwa/`
  over HTTPS (whole tree, including `sw.js` and the `.wasm.br`/`.gz`
  sidecars). Refresh `pwa-dist` after a dist rebuild: orphan commit,
  `git push --force origin HEAD:pwa-dist`. Never merge that branch.
- Plain `app/`: the service worker is unregistered at boot (stale-JS-upgrade
  incidents — see §4.2); nothing caches that tree.
- If `deltachat-rpc-server` or the Android service is running on the same
  device, plain `app/` connects over loopback WebSocket/HTTP; otherwise it
  falls back to the mock core. The wasm dist never uses that loopback path.

### 9.2 Tauri desktop/Android app

- The Tauri Rust layer embeds `deltachat-jsonrpc` as a library and exposes two
  paths: `invoke("rpc", { request })` and `emit("velta-rpc")`. Since #49 the
  desktop `rpc` command RETURNS the response line: it parks the request's
  JSON-RPC id in `RpcState.web_pending`, the sidecar reader thread resolves
  the parked waiter instead of emitting (`resolve_web_line`), and
  `tauriTransport.send` feeds the invoke resolution into the same receiver —
  rpc-core keeps its single-stream design. The broadcast now carries only
  what the core PUSHES (id-less event notifications); a response for an id
  no one waits on anymore (frontend timeout) still falls through to the
  emit path. Android uses the same park-and-return (#357). The in-process
  forwarder completes `web_pending` and does not emit that line. `bg-`
  batches and `wxdc-` fetches keep their own routing. The 180s Rust wait
  is only a leak guard — rpc-core's per-call timeouts fire first.
- Account data lives in the platform app-data directory:
  - Windows: `%LOCALAPPDATA%/org.velta/accounts` (identifier `org.velta`;
    pre-rebrand desktop builds left `%LOCALAPPDATA%/chat.delta.desktop.tauri`
    and `%LOCALAPPDATA%/deltachat-tauri` behind — dead, do not use)
  - Android: app-private storage.
- **Background sync (since 1.3.30, Android main APK).** `CoreService.kt` is a
  `remoteMessaging` foreground service started from `MainActivity.onCreate`;
  it keeps the process — and the in-process core — alive after the app is
  backgrounded. While the UI is hidden, Rust's `start_bg_event_poller`
  (lib.rs) drains `get_next_event_batch` itself (ids prefixed `bg-`, routed
  via `RpcState.bg_pending` like the `wxdc-` round-trips) and posts native
  notifications for IncomingMsg events. The frontend reports page visibility
  via `set_ui_visible`. `MainActivity.onStart`/`onStop` sets a second flag:
  Home often leaves `document.hidden` false and freezes the WebView, which
  kept the poller asleep while the page's parked poll held IncomingMsg until
  the next open. The page does not post its own Android
  notification — that second card doubled once the WebView kept running
  after Home. `onStart` cancels any push/job `background_fetch` still running
  from the hidden interval, then calls `maybe_network` and emits
  `velta-foreground` so the page refetches without queueing behind that fetch.
  `CoreService` holds the default-network callback and NO wake lock (a
  permanent PARTIAL_WAKE_LOCK kept the CPU up all day; the IDLE socket wakes
  the CPU on incoming data, as in upstream's KeepAliveService).
  A `maybe_network` kick every 10 min (`bg_events::BG_KICK_INTERVAL_SECS`,
  was 90 s) while the activity is stopped interrupts a half-open IDLE; all
  non-forced reconnect kicks share the same health gate and are skipped
  while UnifiedPush delivers (registered endpoint and last completed push
  fetch `last_push_ms` within 6 h — endpoint receipt alone never counts).
  The page asks for the battery-optimization exemption ONCE
  (`app/js/battery-prompt.js`, localStorage `velta-battery-opt-dismissed`
  remembers any answer), with a link to the dontkillmyapp.com page for the
  phone's maker (`device_maker` → `Battery.maker()` = Build.MANUFACTURER);
  the drawer keeps the same link under "Force background connection".
  Event-batch requests (ids `bg-ev-`, `src/bg_events.rs`) are never timed
  out: a parked request cannot be cancelled in the core, and the old 60 s
  timeout left it parked, so its next batch went to a caller that was gone
  and was dropped silently (#21/#22/#25). `PendingGuard` clears the
  `bg_pending` entry however a `bg_rpc` ends; a batch that arrives while
  the UI is visible, or with no waiter left, is emitted to the WebView as a
  `velta_core_events` JSON-RPC notification, which rpc-core dispatches like
  its own poll result. Unit tests: `cargo test --lib bg_events` in
  `velta-app/src-tauri` (desktop build; needs webkit2gtk-4.1 dev headers and
  a placeholder `binaries/deltachat-rpc-server-x86_64-pc-windows-msvc.exe`).
  **Single reader (#40/#52):** the page's rpc-core asks
  `get_event_reader_mode()` once at poll start; on Android it answers
  `"rust"`, the page skips its own long-poll entirely and fires the
  `events_listener_ready { visible }` handshake, and the Rust poller becomes
  the ONLY reader — it no longer pauses while the UI is up, it routes every
  batch by visibility (forwarded as `velta_core_events` while visible,
  notified natively while hidden). The handshake exists so no batch is
  forwarded before the page's `listen()` is installed and so the first
  polls cannot notify while the app is foreground; the handshake is
  idempotent and re-runs on reconnects. Any probe failure falls back to the
  old dual-reader behavior. `bg_notify_incoming` skips muted chats via
  `is_chat_muted` (#52 L1) — a lookup failure still notifies.
  Notification titles: `bg_notify_incoming` defaults the title to "Velta" and
  replaces it with the chat name via `get_basic_chat_info` — the RPC surface
  has NO `get_chat` method, and a wrong method name here fails silently
  (`if let Ok`), leaving every push titled "Velta" (1.4.2 regression, fixed
  1.4.3 after a user report).

### 9.3 Android background service

Removed from the tree. The page does not probe `ws://127.0.0.1:20808`.

UnifiedPush (§9.4, Tauri and KMP) is documented in [docs/agents/web-push.md](agents/web-push.md) ("UnifiedPush" section). Push wake-ups on both Android shells run in a one-shot JobScheduler `PushFetchJob` (job id `0x564E` in both, but two separate classes: `org.velta.PushFetchJob` in Tauri and `org.velta.kmp.core.PushFetchJob` in KMP, #999/#998) under job/wake-lock protection so they survive connector unbind and run even with **Use background connection** off.

## 10. Quick reference for common tasks

| Task | Command |
|------|---------|
| Run core tests | `wsl -e bash -lc "cd /mnt/c/Users/pave/Velta/velta/core && cargo nextest run --workspace --locked"` (plain `cargo test` flakes on time-shift tests — see `COREUPDATE.md` §4) |
| Run core lints | `cd core && scripts/clippy.sh && scripts/deny.sh` |
| Build core RPC server | `cd core && cargo build -p deltachat-rpc-server --release` |
| Type-check the Android shell | `wsl -e bash -lc "cd /mnt/c/Users/pave/Velta/velta/velta-app/src-tauri && cargo check --target aarch64-linux-android"` (desktop `cargo check` compiles the `cfg(target_os = "android")` code OUT — it proves nothing about JNI/Rust-side Android code) |
| Run Tauri dev | `cd velta-app && cargo tauri dev` |
| Serve PWA locally | `cd app && python -m http.server 8080` |
| Self-host PWA (prebuilt) | `git clone --depth 1 --branch pwa-dist --single-branch https://github.com/pbuzdin/velta.git velta-pwa` — upload except `.git`; recipe `docs/pwa-self-host.md`. Refresh: orphan commit of `build/dist-pwa`, `git push --force origin HEAD:pwa-dist` (never merge) |
| Run Python CFFI tests | `cd core/python && pytest` |
| Run Python RPC tests | `cd core/deltachat-rpc-client && pytest` |
| Upgrade the core | Follow `COREUPDATE.md` |
| Contrast audit (UI changes) | `node scripts/e2e-contrast.mjs` (`--quick` in CI, `--shots DIR`, `--json FILE`) |
| Contrast audit (Beam / Circle) | `node scripts/e2e-xdc-contrast.mjs [--shots DIR]` |
| Rebuild built-in webxdc + tokens + trusted hash | `node tools/build-builtin-xdc.mjs` |

---

## 11. Notes for agents (operational rules)

The full dated operational log (per-feature notes, release post-mortems, environment gotchas) moved verbatim to [docs/agents/agent-notes.md](agents/agent-notes.md). The always-in-context rules:

- **Scope guards** — `core/` is vendored upstream: every core edit is a quilt op (`tools/apply-core-patches.py`), never hand-edited; avoid drive-by refactors inside it (§5.2).
- **Build environment** — core cargo commands run in WSL; WSL is the core + Android sandbox, NOT the desktop build target. Plain `cargo test` flakes on ~4 time-shift tests per run (use nextest; `COREUPDATE.md` §4).
- **PowerShell 5.1 mangles inline code** — write scripts to a file and pass paths, never inline one-liners with quotes/backticks.
- **Version bumps** are one command: `node tools/bump.mjs <version>`; it does not cover the velta-app README pin (test-enforced) or the `design/` token restamp (`node tools/gen-design-tokens.mjs`).
- **Releases** — `release.yml` is the single tag→release path (`v*` tag → assets); ship PRs, never direct master pushes. Release notes go in `.github/release-notes/`, never README version sections.
- **JSON-RPC compatibility** — when changing the RPC surface, the PWA (wasm), desktop and KMP clients must stay in lockstep; `app/js/mock-core.js` mirrors the KEEP rules the tests assert.
- **Privacy** — zero analytics/telemetry (verified against the codebase); do not add any. Private relay identifiers never enter the public repo (§6.6).
- **Error toasts** surface in Diagnostics (1.4.30+); device-chat texts use Velta wording without core changes.
- Per-subsystem deep dives: [docs/agents/](agents) — p2p, calls, group-calls, web-push, webxdc, relays, media, onboarding, android-shell, large-file, security-triage, release-ci, frontend-map, repo-map, build-recipes, agent-notes, pitfalls, release-history.

## Design system (ASTRYX)

Astryx v0.7.15 · 174 components
CLI: run every command as `npx astryx <cmd>` (shown below as `astryx ...`).

SETUP (once, in app entry e.g. main.tsx) — without these, components render unstyled:
  import "@astryxdesign/core/reset.css";
  import "@astryxdesign/core/astryx.css";

WORKFLOW — start every page from a template, never from scratch:
1. `astryx build "<idea>"` — names the template to scaffold from and the parts it lacks.
2. `astryx template <name> <path>` — scaffold it; keep its frame, gap and padding; replace the content.
3. `astryx template <Block>` for parts it lacks; `astryx component <Name>` to read props before using one.
Changing an existing page? Keep it: skip step 2 and add blocks/components inside its sections.
Before you deliver a build, run `astryx doctor --built <dir>`; don't deliver it if it fails.

RULES:
- No <div> — components handle all layout and spacing.
- Read `astryx docs layout` before changing a template's frame.
- Dense data = rows (Table, List/Item), not Card-wrapped lists. Badge = counts only.
- Style with component props first, then tokens (var(--color-*|--spacing-*|--radius-*)). No raw hex/px. No StyleX/Tailwind compiler here — don't use xstyle/utility classes directly. Some templates use StyleX and need a compiler plugin; see `astryx docs styling-overview`.
- Palettes and custom colors go through the theme, never :root overrides. Run `astryx theme add <slug>` to import; `theme eject <slug>` only forks source. See `astryx docs theme`.
- SELF-CHECK: re-read the file; replace any raw <div>/<span>, imported .css/@apply, or hardcoded #hex/px with the component or a token.

`astryx help` lists every command. Key ones beyond the workflow:
  search "<query>"   find any component / hook / doc / template
  discover <words>   integrations you could add
  docs <topic>       getting-started, principles, tokens, theme … (`astryx docs` lists all)
  docs cli           commands and API reference
  docs authoring     build an integration package, and every field it holds
  upgrade --from <old version> --apply   run after a dependency bump
<!-- ASTRYX:END -->
