# Velta — Agent Guide

Root operating guide for agents on Velta. **Read this file first, then use the
Routing table (§11)** to open only topic docs for what you touch. Grep topic docs
for a symbol and Read with offset/limit — do NOT full-Read 80 KB maps into context.
Full annotated tree: [docs/agents/repo-map.md](docs/agents/repo-map.md).

> **Scope note:** Velta workspace around a vendored copy of upstream
> [Delta Chat core](https://github.com/chatmail/core) (`core/`; version in
> `core/Cargo.toml`, currently 2.73.0). Wrappers: `app/`, `velta-app/`,
> `velta-kmp/`, `deltachat-backend/`.

**Releases / versions:** latest GitHub releases are Tauri `v1.5.17` (2026-12-27)
and KMP prerelease `kmp-1.1.2-preview` (`org.velta.kmp`, installs beside
`org.velta`); CLI latest release is `cli-v1.0.3` (`cli-v*` tags never take
`/releases/latest`). **Master is bumped, NOT tagged/released:** Tauri/PWA `1.5.18`,
KMP `1.1.3` (desktop `1.1.3`), CLI `1.0.4` (no tags pushed). Prepared tables:
[docs/agents/release-history.md](docs/agents/release-history.md); draft notes in
`.github/release-notes/` (`v1.5.18.md`, `kmp-1.1.3.md`, `cli-v1.0.4.md`); user
summary in `README.md`. Exact versions come from `tauri.conf.json`, `Cargo.toml`s
and KMP `composeApp/build.gradle.kts` (Tauri/PWA bumps via `node tools/bump.mjs`).

## 1. Project overview

One plain web frontend (`app/`, vanilla JS + local custom elements, no bundler,
no runtime npm deps) hosted in shells; `app/js/transport.js` picks backend and
speaks JSON-RPC or falls back to `app/js/mock-core.js` (demo mode).

- **Tauri desktop/Android (`velta-app/`)** — **shipping Android app** (`org.velta`)
  and desktop shell. WebView UI; core in-process on Android (`deltachat-jsonrpc`
  library), `deltachat-rpc-server` sidecar on desktop.
- **`velta-kmp/`** — WIP native Kotlin Multiplatform + Compose client (#192;
  Android `org.velta.kmp` beside `org.velta`; desktop experimental package `1.1.3`).
  Core in-process via `rpc-shim` cdylib (Android) or `velta-rpc-server` (desktop).
  `versionName` `1.1.3` (untagged bump). N1–N3, `#321` shell, #334 step 11, #358 slices in;
  **#323–#328 CLOSED** (verified 2026-12-28; older notes saying open are stale).
  Open: N4 release signing, desktop webxdc, relay-side UnifiedPush delivery,
  ktlint/detekt. Desktop has no PIN and no webxdc apps. Ledger
  `velta-kmp/docs/PHASES.md`, rules `velta-kmp/AGENTS.md`. GPLv3 reuse from
  deltachat-android/ArcaneChat Android: keep copyright headers + upstream path +
  commit comment + entry in `velta-kmp/THIRD_PARTY.md`. `build-kmp.yml` runs on
  master pushes touching `velta-kmp/**`/`core/**` (+ shim path deps), **arm64-v8a
  only** (`velta-kmp-arm64-apk`, minified `velta-kmp-arm64-release-apk` for FPS
  numbers, desktop zips not notarized); **desktop jobs ONLY on manual
  `workflow_dispatch`**. Generated `ui/VeltaTokens.kt`, `ui/VeltaIcons.kt`,
  `ui/LangRu.kt`, `ui/LangFr.kt`: **never hand-edit** (run `gen-kmp-theme.mjs`,
  `gen-kmp-icons.mjs`, `gen-kmp-strings.mjs`; `tests/kmp-*.test.mjs` gates).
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

## 2. Directory layout

Per-file tree: [docs/agents/repo-map.md](docs/agents/repo-map.md).

```
app/ web UI      core/ vendored core    velta-app/ Tauri shell    velta-kmp/ KMP client + rpc-shim
packages/ velta-cli, velta-p2p, db-key-core, attachment-crypto, velta-wasm
deltachat-backend/ prebuilt RPC servers    scripts/ build-pwa, relay-invite, e2e checks
tools/ apply-core-patches.py, generators, bump.mjs, rpc-screen-trace.mjs, build helpers
tests/ *.test.mjs suites   docs/ docs + docs/agents/ topic notes + research   design/ token snapshot
```

### 2.1 Disk cleanup — safe-to-delete folders (10 GB+ rule)

- **Disk cleanup (>10 GB, rebuilt by next build):** `velta-app/src-tauri/target/`,
  `core/target/`, `core/target-win/`, `core/target-android/`. **NEVER delete for
  space:** `velta-app/src-tauri/binaries/`, `deltachat-backend/`, `core/test-data/`,
  `signing/`. Full cleanup/rebrand notes in `docs/agents/agent-notes.md`.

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

## 4. Build and test commands

JSON-RPC is the only core contract across shells — see `docs/json-rpc-contract.md`.
Round-trip/byte tracer for screen calls (#1013, #799 measurements): `node
tools/rpc-screen-trace.mjs` (`tests/rpc-screen-trace.test.mjs` pins method
sequences in new/old paging modes; results and binary-encoding verdict in
`docs/json-rpc-contract.md` §"Round trips, payload size and binary data (#799)").

### 4.1 Core Rust library (`core/`)

```bash
cd core   # run from WSL — native Windows cargo needs Strawberry Perl first on PATH (§4.3.1 in build-recipes.md) else fails in openssl-sys
```

KEEP (local patches): **every change inside `core/` MUST be an op in the quilt
`tools/apply-core-patches.py`** (anchor + marker ops; NEVER hand-edit `core/`,
and never apply `docs/research/wasm-patches/` series to production `core/`).
Hand-made non-quilt edits were silently lost in a re-vendor before. Refer to
core patches by their **GitHub tracker issue** (e.g. `#250 (quilt #29)`), never
by bare quilt op number (collides with old issues); closed tracker issues can
still own live quilt ops (#178 → quilt #20/#22-attachment, #189 → #24).
Machine source of truth for ops is `tools/apply-core-patches.py`. Full per-op
table (all 488 ops / 64 files at last count), migration-169 downgrade warning,
#10/#11 relay details and upstream-status posture:
[docs/agents/quilt-ops.md](docs/agents/quilt-ops.md) · re-vendor steps `COREUPDATE.md` §0.

```bash
python3 tools/apply-core-patches.py apply        # re-insert missing ops (fails, writes nothing, on a moved anchor)
python3 tools/apply-core-patches.py verify       # every op's marker present, else exit 1
python3 tools/apply-core-patches.py tree-check --fetch   # pristine upstream tag + quilt == core/, else exit 1
python3 tools/apply-core-patches.py self-test    # the tool's own tests
```

`verify` fails on ANY missing marker; `tree-check` compares the whole tree
against pristine upstream + quilt (git-ignored paths skipped, CRLF/LF tolerated
outside `test-data/`): undeclared edits/drift fail. CI `.github/workflows/
core-patches.yml` runs self-test + verify + tree-check + pin tests + rustfmt +
`cargo check` + patched-module nextest on changes to `core/**`, the tool or
`rpc-core.js`.

```bash
# Run all Rust tests; use nextest — plain `cargo test` flakes a varying
# set of ~4 time-shift tests per run (see COREUPDATE.md §4)
cargo nextest run --workspace --locked

# Run only the default non-ignored tests (the fast set)
cargo test

# Run expensive tests marked #[ignore]
cargo test -- --ignored

# Build the C FFI library / stdio server
cargo build -p deltachat_ffi --release
cargo build -p deltachat-rpc-server --release

# Run the REPL
cargo run --locked -p deltachat-repl -- ~/profile-db

# Linting / CI quality checks
scripts/clippy.sh          # cargo clippy --workspace --all-targets --all-features
scripts/deny.sh            # cargo deny --workspace --all-features --locked check
scripts/codespell.sh       # spellcheck source code
```

Profiles (`core/Cargo.toml`): `dev` `opt-level = 1` abort-on-panic; `release`
`opt-level = "s"`, LTO, 1 codegen unit, strip; hot crypto crates keep `opt-level =
3` per-package exceptions in `velta-app` and `rpc-shim` manifests (#551; whole-tree
`opt-level=3` reverted for size). `packages/velta-wasm/rust` keeps its own size-tuned
profile (PWA wasm must stay small).

### 4.2 Velta PWA (`app/`)

```bash
node --test tests/**/*.test.mjs  # complete JS suite; required by tests.yml
node scripts/e2e-smoke.mjs     # real Chromium: demo boot/open/send/no JS errors
```

For browser smoke: `npm ci` in `scripts/` and
`npx --prefix scripts playwright install chromium` once. No build step for plain
`app/` (serve statically → `mock-core.js` UI demo; wasm mail dist recipe in
`docs/agents/build-recipes.md` §4.2.1 and `docs/pwa-self-host.md`).

KEEP:
- Every new `rpc-core.js` method needs a `mock-core.js` counterpart or demo mode
  throws. MockCore never invents read receipts (own messages rest at `delivered`,
  double tick needs MDN from 1:1 peer only); `sendMessage`/`resendMessage` emit
  `send-activity`.
- `app/` has NO service worker by design (boot unregisters them; `app/sw.js`
  deleted #48). Only C4 dist generates a versioned precache SW (`build-pwa.mjs`)
  and skips unregister via `window.VELTA_PWA` — never add SW back to plain `app/`.
- Startup scripts: `ui-scale.js`, `boot-net.js` stay parser-blocking;
  `vendor/virtual-scroller.js` stays `defer` (must exist before module scripts).
  `mock-core.js` stays OUT of prod static import graph (dynamic import only;
  shared helpers in `format.js`).
- Browser smoke scripts (`scripts/`) run on PRs and master in CI (full matrix gated
  on frontend `changes` job in `tests.yml`). Prefer behavioral tests over source
  regex for concurrency/security logic.

**Auto-update bot** (`.github/workflows/auto-update-prs.yml`, `tools/pr-auto-update.mjs`):
on master pushes touching generator inputs (or manual dispatch), merges
`origin/master` into non-draft `app/veltarus` PRs or `auto-update`-labelled human
PRs (same repo, never forks) ONLY when conflicts are solely the 6 generated outputs
and `app/locales/*.json` (flat per-key 3-way JSON merge + all 5 generators re-run).
Pushes non-force merge commit with Veltarus app token (so CI runs); clean merges
get no commit. Never resolves code or modify/delete conflicts. Tests:
`tests/pr-auto-update.test.mjs`. Full moved §4.2 text in
[docs/agents/build-recipes.md](docs/agents/build-recipes.md).

### 4.3 Tauri desktop/Android app (`velta-app/`)

```bash
cd velta-app
cargo tauri dev                 # desktop dev
cargo tauri build               # Windows installer
cargo tauri android init        # Android init (reverts gen/android patches — §4.3.4!)
cargo tauri android dev
cargo tauri android build
```

Full recipes and original post-mortems:
[docs/agents/build-recipes.md](docs/agents/build-recipes.md) (moved §4.3 verbatim).

KEEP:
- **Embedded asset staleness:** after editing `app/` force `cargo clean -p velta-app`
  before `cargo tauri build --debug --no-bundle` and relaunch (`touch` does not
  re-embed). Exe serves `http://tauri.localhost` embedded bytes (never your dev
  server on 1430); verify `fetch('js/mock-core.js', {cache:'reload'})` (no `js/`
  prefix 404s). Kill leftover `velta-app.exe`/`deltachat-rpc-server.exe` ("os error 32").
- **Hosts:** desktop `velta-app` cargo builds run on native **Windows** (WSL lacks
  GTK/gobject); desktop builds compile OUT `cfg(target_os = "android")` Rust — use
  `cargo check --target aarch64-linux-android` (§10) for JNI/Rust Android code.
  Core dep in `Cargo.toml` is `path` (`../../core`, Android `deltachat-jsonrpc`).
- **APK sidecar trap:** NEVER build APK with `velta-app/src-tauri/binaries/`
  present (staged Windows sidecar gets bundled into APK `assets/` +22 MB);
  `tools/wsl-android-build*.sh` removes it, remove manually for hand builds.
- **Capabilities ACL:** pin `"platforms"` (`default.json` desktop `["linux","macOS","windows"]`,
  `mobile.json` `android`/`iOS`) AND `"windows": ["main"]` in every capability
  (missing `windows` → matches no webview → all plugins denied → demo fallback).
  Diagnose via resolved `capabilities.json` under `target/.../out/`. `withGlobalTauri` on.
- **fs scope (#745/V-07, pinned by `tests/fs-scope-capabilities.test.mjs`):**
  `fs:deny-default` + `fs:allow-read-file` (no static scope) +
  `fs:allow-write-file` at `$APPLOCALDATA/uploads/*` ONLY. Never `fs:default`,
  recursive app-data or `*-all` scopes. Reads via `allow_picked_path` with
  `picked::user_pick` evidence; writes via `resolve_upload_path` basename under
  `AppLocalData/uploads/`. `picked::check` (non-plugin commands) applies ONLY
  `local_media_allowed` inside `AppLocalData` — cache/temp/pick evidence count
  only outside it (Windows `app_cache_dir()` == `app_local_data_dir()`).
  `transport.js` `window.VeltaBridge` probe is dead.

### 4.3.4 No Material Components in the APK (`veltaKeepMaterial`)

APK excludes `com.google.android.material` (gradle exclude + AppCompat themes +
`FrameLayout` template). **Never call `plugin:dialog` `message`/`ask`/`confirm`
on Android** (`MaterialAlertDialogBuilder` crashes; only `open`/`save` used &
granted). Opt-out bisect flag `-PveltaKeepMaterial=true`; side-by-side
`-PveltaAppIdSuffix=.foo` (`org.velta.foo`); CI `side_by_side` builds `org.velta.test`
(tag builds always `org.velta`). All in `gen/android/` init output: re-running
`cargo tauri android init` wipes them — re-apply after re-init.

### 4.4 Notifications and share-in

Full original moved to [docs/agents/android-shell.md](docs/agents/android-shell.md);
push & Web Push in [docs/agents/web-push.md](docs/agents/web-push.md).

KEEP:
- **Windows:** `notify_incoming` toast via `tauri-winrt-notification` (AUMID needs
  one installer install); fires on minimized/unfocused, not only `document.hidden`
  (`shouldNotifyIncoming`). Manual check `examples/win-toast.rs`.
- **Android:** ONLY Rust `bg_notify_incoming` posts cards via JNI into
  `Notifications.kt` (`androidx.core.app.NotificationCompat.MessagingStyle`
  explicitly, group title/sender/plain text, Person avatar, chat largeIcon). JNI
  signature must match `Notifications.show`, nullable avatars via `opt_jstring`.
  Page never double-posts.
- **Tap deep link (#20/#23):** `velta://chat?account=<id>&chat=<id>&t=<token>` with
  persistent `chat_link_token`; mismatched `t` ignored. Android `ACTION_VIEW`
  `MainActivity` (`onCreate`/`onNewIntent` → `RunEvent::Opened`), Windows toast
  in-process `on_activated`. URLs queued in `OPENED_URLS`; `deeplink` event is
  WAKE-UP ONLY → load token → listen `deeplink` → drain `take_opened_urls`
  (`deep-link://new-url` desktop plugin exception). Release `RUSTFLAGS=-D warnings`
  on macOS/Windows → gate every helper `#[cfg]` exactly like its caller
  (`chat_link_with_token` Windows-only). Tests `tests/notification-deeplink.test.mjs`.
- **PWA & Web Push:** web notifications via SW `registration.showNotification`
  sharing `notifyGateBody`; permission on user activation (`pointerdown` fallback).
  Web Push IS shipped (`app/js/web-push.js`, VAPID, relay notifier — `web-push.md`).
- **Share-in (#97):** `MainActivity` `ACTION_SEND`/`ACTION_SEND_MULTIPLE`; queue
  waits in `createShareInbox` until `shareInbox.ready()`; drain on `deeplink` +
  `visibilitychange`/`velta-foreground`; links consumed/rejected by
  `handleDeeplinkFromUrl` never become text shares. Windows only
  `SendTo\Velta.lnk` (recreate only if target differs). Tests `share-in`,
  `share-flow`, `share-receive`, `opened_args_tests`.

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

## 5. Code organization

Frontend per-file map: [docs/agents/frontend-map.md](docs/agents/frontend-map.md) (was §5.1). Web fragment replies (`replyFragment`) go in native `quotedText` → `quoted_text` (`m.quote` `JustText`), never `"> "` body lines (`mimefactory` blank-line guard keeps them out of `m.quote`); Send later and Loop/local-group captions still use `"> "` lines (#1132).

### 5.2 Core Rust library (`core/src/`)

Main crate `deltachat` modules (`accounts.rs`, `chat.rs`/`chatlist.rs`, `contact.rs`, `context.rs`, `imap.rs`/`smtp.rs`, `e2ee.rs`/`pgp.rs`/`securejoin.rs`, `message.rs`/`mime*` modules, `net.rs`/`transport.rs`, `scheduler.rs`, `events.rs`, `webxdc.rs`, `sql.rs`, `provider.rs`, `qr.rs` — full table in [docs/agents/quilt-ops.md](docs/agents/quilt-ops.md)). Some modules are `pub` only when the `internals` feature is enabled.

### 5.3 JSON-RPC bridge (`core/deltachat-jsonrpc/`)

JSON-RPC surface in `src/api.rs` over `yerpc` (`deltachat-rpc-server --openrpc` dumps full API spec); consumed by Velta PWA, Python `deltachat-rpc-client`, `deltachat-rpc-server`. Trace logs omit payloads (#1177) and parse only `method`, `id` and `error.code` instead of the full JSON tree (Refs #1178).

### 5.4 Local chat, serverless P2P (`packages/velta-p2p` + `velta-app/src-tauri/src/p2p.rs` glue + `app/js/p2p.js` + `app/js/local-chat.js`)

Full design: [docs/agents/p2p.md](docs/agents/p2p.md) (original text also moved
there verbatim). KEEP: **off by default** — fresh install opens NO QUIC sockets
or LAN beacons unasked. Protocol-2 group frames ONLY via `v2_tx`/`v2_link`
(unknown frames drop 1.4.x peers); ids/names pass `is_safe_transfer_id`/
`sanitize_name`; `p2pg:<gid>` never reaches real core; Proxy fall-throughs forward
FULL `(t, id, ...rest)` (dropping `ids` broke deletions). Switches in Loop view
(`.loop-sets`); planned iroh-email layer NOT built — read `docs/iroh-layer-plan.md`
before touching for it.

### 5.4.1 Large file via Lufi (#138)

Tauri-only (not local chats); SJCL on-device (`app/vendor/sjcl.js` pinned by
`tests/lufi.test.mjs`), slice upload via `lufi.rs`. KEEP: all network calls via
`shellProxy()` → `link_preview_proxy` (**fail closed, never direct**); deletion
token ONLY in localStorage (`velta-lufi-files`), never in message. Details
[docs/agents/large-file.md](docs/agents/large-file.md).

### 5.4.2 "Velta Beam (both online)" (was "Send directly") — built-in webxdc (#138 part 2)

- **Beam** (internal id `send-direct`, keep folder/xdc names): panel below chat
  header (`--webxdc-panel-h`), expand/close NEVER reloads frame (survives transfers);
  protocol OFFER/REQ/CHUNK 48 KiB + SHA-256 in `transfer.js`, `Seeder` fan-out —
  full original block in [docs/agents/webxdc.md](docs/agents/webxdc.md). KEEP: after editing
  `app/webxdc/send-direct/` run `node tools/build-builtin-xdc.mjs`
  (`tests/send-direct-xdc.test.mjs` fails on stale `.xdc`/tokens). Beam NOT on
  `trusted-xdc.js`.
**Group audio calls** (built-in trusted "Velta Circle" app `group-call.xdc`, host-owned full-mesh WebRTC, relay-only, cap 6; webxdc frames never get mic/camera): docs/agents/group-calls.md. KEEP: trust only by bundle SHA-256 (`app/js/trusted-xdc.js`, generated by tools/build-builtin-xdc.mjs), never by name. Every rebuild of group-call.xdc APPENDS its new hash and keeps all old ones (calls already sent to chats must keep working); never hand-edit or prune the list, and keep the folder/file names. The call is a chat card (no ringing); the in-call bar hides while the call screen is shown and uses tokens only.

### 5.5 In-app browser (Android)

Message links open Custom Tab (default browser → visible CustomTabsService provider) → native second-WebView overlay → system browser (opener plugin then `window.open`); PWA opens http(s) in new window (JS iframe overlay removed, #830). Chain, JNI and `<queries>` details moved verbatim to [docs/agents/android-shell.md](docs/agents/android-shell.md) (§5.5 original).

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

- `#![forbid(unsafe_code)]` and `core/src/lib.rs` lints authoritative; clippy
  `--workspace --all-targets --all-features -D warnings`; `cargo fmt` (no custom
  rustfmt.toml); `cargo deny` (`core/deny.toml`); `cargo update --dry-run` before
  dependency changes; tests use `tempfile`/`testdir`/`pretty_assertions` (full
  bullets verbatim in `docs/agents/quilt-ops.md`).

**Lock rule for RPC handlers (#176/#181, hard rule).** In jsonrpc handlers and shell
code reachable from RPC (`core` patches, `tunnel_*`, `lib.rs`): never `.await` a
lock while holding another; never hold `accounts.read()/write()` across long await
(IO start/stop, network, scheduler locks). Clone contexts under short read lock,
release, then await; scheduler interrupts `try_read()`. Blocking work (Go tunnel,
JNI, sync file/network I/O) → `spawn_blocking`, Tauri commands `async` (sync
commands run on Android main thread delivering every RPC response). Pinned by
`tests/core-stall/stop_io_stall.py` (chat reads <1 s during 8 s IO stop) and
`tests/tunnel-off-main-thread.test.mjs`. Keep `rpc-core.js` two distinct timeout
send blocks (one intentionally keeps pending entry on timeout for `onLate` #25) —
do NOT merge into one `_sendTracked` helper without preserving distinct policies
and `tests/rpc-event-poll.test.mjs`/soak tests. Chat-open diagnostics: deduped
`rpc-core.getChat`, `oldest:` timeout lines, `core rpc slow`/`core runtime stalled`.

### 6.2 JavaScript / Frontend

Full original §6.2 bullets verbatim in [docs/agents/frontend-map.md](docs/agents/frontend-map.md).

- ES modules, no transpiler, no frontend npm runtime deps; custom elements on
  local `VeltaElement` (`app/js/components.js`). Before touching components/
  dialogs/drawer/rows read `docs/web-components-audit.md` + `docs/web-components-plan.md`;
  before touching `showModal()`/overlays/lightbox/call screen read
  `docs/modals-audit-and-plan.md` (`<dialog>` conversion not started) and
  `docs/native-elements.md`; new shortcuts via registry plan in
  `docs/accessibility-and-keybindings.md` (no ad-hoc `keydown`), Enter ignores
  IME composition (`isComposing`).
- Icons: inline strings in `P`/`ICON` (`app/js/icons.js`, **93** canonical glyphs;
  `VeltaIcons.kt` generated via `gen-kmp-icons.mjs`). Pruned aliases test-banned —
  full replacement map in `frontend-map.md` `icons.js` entry. `LOOP_SVG`/`DASH_SVG`
  filled brand marks outside `P` via `hydrateIcons`; drawer icons pure outline;
  `qr` keeps Biticon MIT `QR_GLYPH`; `invite` has its own 20px-legible outline QR
  glyph. Drawer/bar/menu house strokes snap to integer device px via `--icon-sw-*`
  (`icon-stroke.js` → `applyIconStrokeVars` on boot, resize and UI scale).
  CSS one file `app/css/main.css`.
- No SW in `app/` (§4.2); `app/vendor/` carries local patches (`VENDORISSUES` #1/#18
  etc.) — read/re-apply from `VENDORISSUES.MD` when re-vendoring.
- **Modal async flows settle BEFORE close:** `close()` synchronously fires
  `onClose` (resolves flow with null/false) — ALWAYS `finish(result); close();`,
  never reverse (swallowed QR successes once).
- **Never open soft keyboard over camera:** scan flow `blur()`s inputs while
  scanning and focuses only on return to paste mode.
- **`display` beats `hidden` attribute:** styled containers toggled via `hidden`
  need explicit `.foo[hidden] { display: none; }`.
- **No BOM on Windows rewrites:** PowerShell `Set-Content -Encoding UTF8` writes
  UTF-8 BOM that kills `tauri-build` JSON parse — use BOM-less writes
  (`[IO.File]::WriteAllText`) or Write tool; strip `EF BB BF` if ever touched
  (`docs/agents/release-ci.md`).

### 6.3 Python

`black` + `ruff` `line-length = 120`, `isort` profile `black`; `pyproject.toml` +
`setuptools` in both `core/python` and `core/deltachat-rpc-client` (Python 3.10+).

### 6.4 Visual design

Full original rules/examples verbatim in [docs/agents/design-rules.md](docs/agents/design-rules.md).

- Token snapshot `design/velta-design-system.html` + `.svg` header matches
  `APP_VERSION`; 2px grid with documented odd exceptions (`7 10 6`, `13`, ±5 bleed,
  pin-tray `9px` radius); tokens only in reworked areas, **no `var(--x, #hex)` fallbacks**
  (`design-token-guard.test.mjs`). **No pure black/white** except AMOLED `data-amoled`
  setting (`--bg`/`--bg-chat` only).
- **WCAG AA hard rule:** normal text ≥ **4.5:1**, large (≥24px / ≥18.66px bold) and
  meaningful icons/borders ≥ **3:1** in dark, light, brutal, on incoming/outgoing
  bubbles and custom accents (dark, mid, yellow `#f2e14c`). Composite translucent
  layers over real bubble backdrop. Use `--accent-text` / `--accent-text-in`,
  `--on-accent`, `senderColorVars` from `deriveAccent` ≥4.5:1; bubble `.btn-text`
  surface-scoped rules only (`--text-meta-out` out, darkened light-in, `--accent-2`
  brutal-in), never bare `.btn-text` on bubbles.
- **User contact avatars:** always color-matrix background (never solid), equal
  rows (3/2/2/3), non-adjacent similar hues (`colorForCell`), glyph on soft-black
  badge; photo rounded square w/ dark ring (hover grow on fine pointer). Groups exempt.
- **UI checklist before commit:** (1) tokens into `:root`/light/brutal +
  `design/velta-design-system.html` + `.svg` restamped with `APP_VERSION`+date;
  (2) `node --test tests/**/*.test.mjs`; (3) `node scripts/e2e-contrast.mjs` **0
  violations** (`--quick` ~7 min, full **~20 min** — caller timeout must allow it);
  (4) `node scripts/e2e-narrow-overflow.mjs` after layout; (5) webxdc changed →
  `node scripts/e2e-xdc-contrast.mjs` **0 violations** (also overflow/id checks).
- Webxdc `velta-tokens.css` generated by `node tools/build-builtin-xdc.mjs` — never
  edit copies / raw colors (`design-token-guard` fails); velta.cc line only with
  `webxdc.veltaCall`, never other velta.cc hosts.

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

- Release-by-release pitfalls (§6.7–§6.15, 1.4.70 → 1.5.2): [docs/agents/pitfalls.md](docs/agents/pitfalls.md).

### Device-chat texts (Velta wording, no core change)

`app/js/velta-strings.js` + `_applyVeltaStrings()` on boot/reconnect; full rules and tests moved verbatim to [docs/agents/frontend-map.md](docs/agents/frontend-map.md) (Device-chat / @mentions section).

### @mentions (no core change)

`app/js/mentions.js` + `docs/mentions.md`; muted-chat notify exception `mutedChatAllows` / `mentions_in_muted` — full rules and tests moved verbatim to [docs/agents/frontend-map.md](docs/agents/frontend-map.md).

## 7. Testing strategy

### 7.1 Rust core

Unit/integration tests in `core/src/`, fixtures `core/test-data/`; use
`cargo nextest run --workspace --locked` (plain `cargo test` flakes ~4 time-shift
tests/run); `#[ignore]` slow/external tests via `cargo test -- --ignored`; fuzzing
`core/fuzz/` (`cargo-bolero`), benches `core/benches/`; live Python RPC tests need
`CHATMAIL_DOMAIN`.

### 7.2 Frontend

Renderer logic pinned by Node built-in runner without browser. Per-feature renderer
contracts (list time, reactions, commands, attach apps, i18n, hashtags/code spans,
archived admin groups, account isolation, event-poll & windowed chat-list rules)
live in [docs/agents/frontend-map.md](docs/agents/frontend-map.md) ("Renderer
contract suites"). Exact file/test counts deliberately NOT hardcoded in AGENTS
(they rot every test PR; runner/CI output is the count).

Prerequisites: `npm ci` in `velta-app/` (`tauri-bundle` needs esbuild); run from
repo root in real Git Bash on Windows:

```bash
node --test 'tests/**/*.test.mjs'
```

Environment / skip semantics (verified 2026-12-28):
- Bridge tests (5 in `tests/ws-proxy-auth.test.mjs`, 1 in `tests/ws-proxy-relays.test.mjs`)
  need `python3`+`websockets` and import Unix-only `fcntl` in `bridge.py` → they RUN
  on Linux CI (which installs `websockets`+`cryptography`) and SKIP on Windows
  without them (never expect native Windows Python to run them).
- `tests/release-version-pins.test.mjs` skips when built sidecar absent; a sidecar
  present but older than vendored core FAILS instead of skipping.
- `apply-core-patches.test.mjs` uses `python` on Windows (`python3` elsewhere);
  `pwa-onboarding.test.mjs` probes `python3` → `python` → `py -3` by running
  `--version` so Store `python3` stub is skipped when real Python present.
  `tests/pwa-web-onboarding-workflow.test.mjs` needs real Git Bash (not WindowsApps stub).
- Source guards fine for native/quilt contracts; prefer behavioral tests for
  concurrency/security. `vm` slices of `app.js` in tests
  (`tests/app-account-isolation.test.mjs`) need new imported symbols added to
  their sandbox context (PR #1030). `tests/rpc-screen-trace.test.mjs` pins tracer
  method sequences.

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

All rules below; full original prose (Hello/PIN/biometric wrap layouts & flows,
rollback internals) verbatim in [docs/agents/security-model.md](docs/agents/security-model.md).
Scanner triage policy: [docs/agents/security-triage.md](docs/agents/security-triage.md).

- **Keys in core only:** frontend never touches private keys/plaintext mail
  passwords (JSON-RPC only). `deltachat` `#![forbid(unsafe_code)]`.
- **CSP 3 copies byte-synced** (`tauri.conf.json`, `tauri.android.conf.json`,
  `app/index.html` meta — inert Tauri tokens in meta kept identical; `diag.html`
  dev separate): `default-src 'self'`, no script `unsafe-inline`/`eval` except ONE
  hash for `HTML_VIEW_LINK_JS` (change snippet → update all 3 in one commit).
  `connect-src` loopback-only (version check shell-side ureq `get_latest_version` —
  never GitHub hosts/CDN, never `127.0.0.1:20808`/`20809`). HTML viewer link handoff
  requires `e.source === frame.contentWindow` (opaque/null origin — never match origin string).
- **webxdc sandbox:** NEVER add `allow-same-origin` (opaque origin prevents reading
  other apps on shared `webxdc.localhost`). `webxdc_serve` gates non-icon blobs on
  `<account>/<msg>` set ONLY by `webxdc_begin` command (not index request), only
  `icon.*` exempt; keep ACAO `*` + instance gate. Keep `WEBXDC_CSP` on every webxdc
  response (NO `webrtc 'block'` token — WebRTC stubbed in `webxdc-shim.js`). Entry/HTTP body caps 32 MiB (#1186).
  Circle trusted by SHA-256 append-only (`trusted-xdc.js`).
- **Origins/paths/escaping:** `media_cors` sends no ACAO `*` and refuses foreign
  Origin (incl. `null`); media token 128-bit `OsRng`. `is_safe_transfer_id` on peer
  ids before paths. Escape all message strings (incl. reactions) before
  `innerHTML`. `dcbackup:` links ALWAYS `confirmModal` + pin account epoch.
  Validate PWA `web+dcaccount` `?qr=`. Invite cards only registered invite hosts;
  short links expanded shell-side (`expand_invite_link`, not renderer CORS fetch).
- **Text-only mode (#300)** is renderer gate only — core still downloads per
  `download_limit`; never claim it stops network downloads. Default `unknown` no migration.
- **DEK & storage at rest:** native keyed shells (Tauri desktop/Android, KMP
  Android) share one 256-bit DEK per install; desktop sidecar `--db-key-stdin`
  (first stdin line DEK or empty=keyless; strips env `VELTA_DB_KEY`; refuses EOF
  before line; core key held in memory via `set_velta_db_key`, never `set_var`). Single live mode `VeltaEncrypted` — plaintext `standard` retired,
  leftover markers upgrade in place before core opens DBs (`dc.db` never open
  during migration; `sync_file` `write(true)` on Windows). NEVER roll back verified
  encrypted DB to `plain.bak`; rollback/quarantine moves `-wal`/`-shm`/`-journal`.
- **Wraps / lock state (details in security-model.md):** desktop keychain per
  identity `chat.velta.dbkey.<identifier>`, Argon2id PIN (`dbkey.wrap`), Windows
  Hello (`win_hello.rs` KeyCredentialManager, `#[cfg(windows)]` for `-D warnings`,
  no DPAPI consent popup); Android `VeltaKeystore` (`[1][iv][ct|tag]` sized from
  doFinal), biometric `velta_kek_auth`, PIN `dbkey.pin.wrap`, JNI in `object` needs
  `@JvmStatic`. Wrap sessions START LOCKED (keyless sidecar until unlock re-migrates
  & respawns); lock UI uses both `mode` and `pin` from `probe_db_lock`; auto-lock
  "Use PIN" over running core verifies via `verifyAppPin` (no DEK handover, shared
  backoff, never `hideLock()`). App-locked cold starts (push/job) stay down.
  App lock controls on Privacy & security / Storage screen only (web + KMP). KMP lock/unlock vs `connect` guards: `connectGen`/`coreGate` (attach, publish, `shutdownCore` stop) and `lockSeq`/`lockGate` (one owning lock teardown) — never stop an unlocked core or attach a superseded core (#1138). VLTA on blobs/uploads/thumbs when DEK
  present (fail closed on wrong key; dedup plaintext, default TAR backups plaintext, #1179 full-enc option); `#621`
  sealed shell stores never read/written while locked; KMP desktop keyless +
  `VELTA_ACCOUNTS_DIR` required. i18n test checks all Kotlin `R.string.*` in ALL locales.
- **Zero telemetry/analytics.** Prebuilt binaries static (vendored OpenSSL/SQLite
  preferred on rebuild). §6.6 host ban applies everywhere.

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

Full original moved verbatim to [docs/agents/android-shell.md](docs/agents/android-shell.md). Rules:
- **RPC bridge:** `invoke("rpc")` returns response line (`web_pending`/
  `resolve_web_line`, desktop + Android #357); `velta-rpc` emit carries only
  pushed id-less events (+ late timed-out answers); `bg-`/`wxdc-` separate.
- **Dirs:** `%LOCALAPPDATA%/org.velta/accounts` (pre-rebrand `chat.delta.desktop.tauri`
  and `deltachat-tauri` dead — never use); Android app-private storage.
- **Background & single reader:** `CoreService` FGS from `onCreate`;
  `start_bg_event_poller` (`bg-` ids) notifies via `bg_notify_incoming` when hidden;
  `MainActivity.onStart/onStop` flag + `set_ui_visible` (`onStart` cancels hidden
  push/job fetch, `maybe_network`, `velta-foreground`). `CoreService` **NO wake
  lock**; 10-min kick skipped when push healthy (`last_push_ms` within 6 h).
  `bg-ev-` parked `get_next_event_batch` **never timed out** (#21/#22/#25 core
  can't cancel parked request); `PendingGuard` cleanup. Single reader via
  `get_event_reader_mode()=="rust"` + `events_listener_ready { visible }` handshake
  (page does not long-poll; visibility routing). Notification title via
  `get_basic_chat_info` (RPC has **NO `get_chat`**). `bg_notify_incoming` skips
  muted (`is_chat_muted`, failure notifies). Battery prompt once (`battery-prompt.js`).

### 9.3 Android background service

Removed from the tree. The page does not probe `ws://127.0.0.1:20808`.

UnifiedPush (§9.4, Tauri and KMP) is documented in [docs/agents/web-push.md](docs/agents/web-push.md) ("UnifiedPush" section). Push wake-ups on both Android shells run in a one-shot JobScheduler `PushFetchJob` (job id `0x564E` in both, but two separate classes: `org.velta.PushFetchJob` in Tauri and `org.velta.kmp.core.PushFetchJob` in KMP, #999/#998) under job/wake-lock protection so they survive connector unbind and run even with **Use background connection** off.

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

## 11. Notes for agents (operational rules)

Full dated log in [docs/agents/agent-notes.md](docs/agents/agent-notes.md); always-on rules:

- **Branches/PRs:** topic branch from fetched `origin/master` → tests → PR → merge
  on green (no direct master pushes unasked). One worktree per PR; `git status`
  first, commit named paths, NEVER `git stash`/`reset --hard` shared checkouts.
  Push `git push origin HEAD:refs/heads/<branch>`; force-push only if explicitly
  authorized with `--force-with-lease=<ref>:<sha>`. If branch commits ever held
  §6.6 hosts, rewrite branch commits before merge (merge commits carry blobs).
- **Quilt & generated files:** `core/` edits only via quilt ops. Never hand-edit
  generated `VeltaTokens.kt`, `VeltaIcons.kt`, `LangRu.kt`, `LangFr.kt`,
  `velta-tokens.css`, `app/builtin/*.xdc`, `version.gen.js`, `docs/design-*.html`
  (use `tools/` generators). Tauri/PWA bump = `node tools/bump.mjs` (also update the test-pinned `velta-app/README.md` pin and run `gen-design-tokens.mjs`/`gen-design-components.mjs`); KMP/CLI bump their manifests + lockfiles. Releases: `release.yml` is the single tag→release path (`v*` tag → assets); release notes go in `.github/release-notes/`, never README version sections. Error toasts surface in Diagnostics (1.4.30+). Rebuild
  built-in `.xdc` and append Circle hashes after source edits.
- **Environment:** core cargo in WSL (`nextest`); Tauri desktop cargo native
  Windows; KMP Gradle only WSL + Linux SDK. PowerShell 5.1 `Set-Content -Encoding UTF8`
  writes BOM and mangles inline quotes → use Write/Edit tools or `[IO.File]::WriteAllText`
  BOM-less + script files. Windows Node `require()` needs Windows/relative paths,
  not Git Bash `/c/...` strings.
- **JSON-RPC & mock lockstep:** PWA(wasm), desktop, KMP stay in lockstep
  (`all_positional`); `mock-core.js` mirrors every `rpc-core.js` method.
- **Privacy:** zero telemetry; §6.6 host ban (CI `privacy-sweep` checks PR added lines).

### Routing — read before touching an area

Grep listed topic file for symbol; Read a slice. Do not paste these into root AGENTS.

| Area / paths | Read first |
|---|---|
| File tree / per-file notes | `docs/agents/repo-map.md`, `docs/agents/frontend-map.md` |
| Components, modals, drawer, a11y/keys | Root §6.2 + `docs/web-components-audit.md`, `docs/web-components-plan.md`, `docs/modals-audit-and-plan.md`, `docs/accessibility-and-keybindings.md`, `docs/native-elements.md` |
| CSS, themes, contrast, avatars | Root §6.4 + `docs/agents/design-rules.md`, `scripts/e2e-contrast.mjs` |
| Icons (`icons.js`, `VeltaIcons.kt`) | `docs/agents/frontend-map.md` `icons.js` entry + `tests/icons.test.mjs` |
| `core/**`, quilt, re-vendor | `docs/agents/quilt-ops.md`, `COREUPDATE.md`, `VENDORISSUES.MD` |
| Tauri build, ACL/fs scopes, sidecar, WSL APK | `docs/agents/build-recipes.md` + root §4.3 |
| Android shell, notifications, share-in, links, RPC bridge, bg poller | `docs/agents/android-shell.md` |
| Push (UnifiedPush/Web Push), fallbacks | `docs/agents/web-push.md` |
| `velta-kmp/**` | `velta-kmp/AGENTS.md` + `velta-kmp/docs/agent-ui.md` (UI/ledger), `agent-protocol.md` (RPC/keystore/invite), `agent-layout.md` (layout/emulator/reload), `velta-kmp/docs/PHASES.md` |
| P2P / local chat / Loop | `docs/agents/p2p.md` + root §5.4 |
| Large files (Lufi) | `docs/agents/large-file.md` |
| webxdc / Beam app & fan-out | `docs/agents/webxdc.md` (Beam fan-out cross-ref `docs/agents/large-file.md`) |
| Calls (1:1 / Circle group calls) | `docs/agents/calls.md`, `docs/agents/group-calls.md` |
| Relays / pin / karma / multi-relay | `docs/agents/relays.md` |
| Media/VLTA, DEK/security model, scanner triage | `docs/agents/security-model.md`, `docs/agents/media.md`, `docs/agents/security-triage.md` |
| Onboarding, invites, read receipts | `docs/agents/onboarding.md`, `docs/invite-cards.md`, `docs/agents/read-receipts.md` |
| Releases, bumps, tag CI, signing | `docs/agents/release-ci.md` |
| Deep build recipes | `docs/agents/build-recipes.md` |
| Shipped/unreleased tables, test-version tally | `docs/agents/release-history.md` |
| Dated lessons, disk cleanup, profiling | `docs/agents/agent-notes.md`; old release pitfalls `docs/agents/pitfalls.md` |
| RPC contract & tracer (#799) | `docs/json-rpc-contract.md` + `tools/rpc-screen-trace.mjs` |
| Velta CLI/TUI | `packages/velta-cli/README.md` + `docs/agents/release-ci.md` |
| ASTRYX design concept WIP (outside repo) | Workspace `astryx-concept/AGENTS.md` (+ `DESIGN.md`/`PORTING.md`) + root §Design system (ASTRYX) — build-less HTML/CSS neutral tokens only, NO JS/TS/TSX/React |

## Design system (ASTRYX)

**Scope: the ASTRYX-based design concept WIP lives in workspace sibling folder
`astryx-concept/` (OUTSIDE this `velta/` git repo) — a design experiment, not
product code.** Production `app/` does NOT use ASTRYX components or React: it uses
vanilla JS on `VeltaElement` + `app/css/main.css` tokens (§6.2, §6.4). Generic ASTRYX
React-component rules (`no-<div>`, component props, `xstyle`, `main.tsx` setup) apply
**nowhere** — not to `app/` and not to `astryx-concept/` (which uses `<div>`,
`<button>`, `<label>` HTML elements directly).

Concept stack and rules (authoritative: workspace `astryx-concept/AGENTS.md`, plus
`DESIGN.md` for token mapping/rationale and `PORTING.md` for porting decisions):
- **Build-less, script-free HTML + one `<style>` block**; pure-CSS state via hidden
  `<input>`/`<label for>` and `:has()` selectors. **NO JavaScript, NO React, NO
  TypeScript/TSX, NO ASTRYX React components, no runtime deps or bundler.** Never
  scaffold `astryx template` / `astryx build` TSX output or import React/StyleX here.
- Only **ASTRYX neutral token values** (`@astryxdesign/theme-neutral@0.7.15` and
  `@astryxdesign/core@0.7.15` — mapping in concept `DESIGN.md`) are borrowed, lifted
  into the concept `:root` CSS custom properties. Colors/spacing/radii reference
  that `:root` block — no raw hex outside it.
- Core concept rules: no opaque `#000`/`#fff` surfaces/ink (off-black/off-white
  families); 4px spacing base with **Golos Text** whole-pixel line-height ladder
  (unitless line-heights banned); one accent hue on DATA only (unread/ticks/mentions;
  chrome monochrome, controls inverted); visible `:focus-visible`, `aria-label` on
  icon-only controls, 44px touch targets and 16px focused inputs at ≤700px (hit-area
  `::after` expansion that never overlaps neighbours).
- Verification gate (run from workspace root, commands in `astryx-concept/AGENTS.md`):
  `taste-skill` `lint.mjs` and `inspect.mjs` on `astryx-concept/index.html` — expected
  **0 FAIL, 1 defended WARN (`many-h1`)**. Read defended items before changing them;
  never commit temporary screenshot-state `checked` flips. Port only decisions/tokens
  into real apps via `astryx-concept/PORTING.md`, never markup wholesale.
