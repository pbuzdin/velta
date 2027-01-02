# Velta KMP client — agent notes

Native Android + Desktop client (Kotlin Multiplatform + Compose Multiplatform).
Tracking issue: **#192**. Phase status + honest gaps: [PHASES.md](docs/PHASES.md).
Read this file before touching anything in `velta-kmp/`, then use the Routing
table at the bottom to read the topic slices for your task (`velta-kmp/docs/`).
Root repo rules also apply (`../AGENTS.md` — quilt, §6.6 privacy, generated
files, PR flow).

**Status (master, 1.1.3 bump untagged):** KMP is WIP; **Tauri (`org.velta`) remains the
shipping Android app** (`org.velta.kmp` installs beside it; rust-ui preview is a
separate experiment #314). N1–N3 and #321 visual shell shipped; N4 release signing
open. `#334` step 11 and `#358` slices are in; **#323–#328 are CLOSED** (verified
2026-12-28). Still open: desktop webxdc, relay-side UnifiedPush delivery, ktlint/detekt.
Android `versionName` `1.1.3`, desktop `packageVersion` `1.1.3` (source:
`composeApp/build.gradle.kts`; untagged on master — latest published prerelease is
still `kmp-1.1.2-preview`). Full dated feature ledger
moved verbatim to [agent-ui.md](docs/agent-ui.md). Desktop has no PIN and does not
run webxdc apps (this is not the Tauri webxdc sandbox).

## Layout

Source/module tree and native shim layout moved verbatim to
[agent-layout.md](docs/agent-layout.md). Key non-negotiable source-set rules
(kept inline because they break compilation or builds when violated):

Expect/actual lives in commonMain + one actual per target; anything JVM-only
that BOTH targets need goes in jvmCommon (wire it with `dependsOn(commonMain.get())`).
⚠️ expect/actual files must NOT share a FILE NAME across source sets — the
JVM facade classes collide (Media.kt → MediaAndroid.kt/MediaDesktop.kt).
⚠️ ANY source change (including renames) needs the tar-sync below; renames
also need explicit `rm` of the old file in the WSL copy (overlay keeps it).
⚠️ The tar-sync only OVERLAYS: files deleted on the Windows side linger in
~/velta-kmp-build forever (a stale Chrome.kt from Nov 2 survived until it
broke the build with duplicate declarations). `rm` such files explicitly.
⚠️ Every Kotlin file MUST carry its `package` line — a package-less file
lands in the default package and its symbols are unresolvable from
org.velta.kmp.*; the errors appear in the CONSUMING files, not the culprit.
⚠️ FragmentActivity traps: (1) registered ActivityResult launchers crash
with "lower 16 bits for requestCode" — route results through AppHolder
instead; (2) biometric 1.1.0 drags fragment < 1.3 (breaks ActivityResult)
— explicit `fragment-ktx` 1.8.x is in the catalog, keep it.
⚠️ Release builds run lintVitalRelease, which catches what debug builds
don't — run `assembleRelease` locally before shipping build-file changes.

## Ground rules

- The JSON-RPC contract is frozen: deltachat **JSON Lines over stdio (desktop) or JNI (Android)**,
  **positional params** (`#[rpc(all_positional)]`), one yerpc session per
  connection. Never introduce a second API surface.
- The PWA (`/app`) stays build-less and untouched — different client, same core.
- App lock (`AppLockRow` + PIN dialog) lives on Privacy & security (`Screen.Storage`), not Profiles; `PinDialog` stays outside the scrollable `Column` (#1109, [docs/agent-protocol.md](docs/agent-protocol.md)).
- Shim VLTA blob readers (`readBlob`, `unsealBlobToFile`, Dash, Loop) use `session_db_key()`, never `env::var("VELTA_DB_KEY")` (#1114). `stopCoreOnce()` wipes unsealed scratch (`unsealed-blobs`, `open-docs`, `edits`) after `stopCore()` and bumps the `BlobUnseal` wipe generation so late in-flight unseals discard output (#1116, [docs/agent-protocol.md](docs/agent-protocol.md)).
- Webxdc local serving bounds and lifecycle (#1217): entries read via central-directory index (`WebxdcIndex` — never per-request `ZipInputStream` rescan), 32 MiB entry / 256 MiB archive caps; `index.html` and icons go through core `get_webxdc_blob` so core parses `min_api` (no local TOML line parser). `WebxdcArchiveCache` is cleared on screen close, lock and `stopRpcServer`, and warm hits skip per-asset RPC.
- Unseal/Dash native lock & path gates (#1234): Dash offers are canonical-scope checked (`validate_offer_path` — account `-blobs` roots, `xfer-in`/`xfer/out`, `cache/` `attach-*`/`share-*` and `edits/` only). Native unseal `dst` is confined to canonical `unsealed-blobs`/`open-docs` non-symlink targets and checks `velta_xfer::app_locked()` before copy and pre-rename (plus per-chunk stream checks); `setAppLocked` drives `velta-xfer` app lock on lock/unlock/stop immediately. Saves stream via `unsealBlobToStream` (SAF deletes partial target on failure). `BlobUnseal` cache is a 256 MiB byte-bounded RAM LRU keyed by `(path,len,mtime)`; `MsgDeleted` wipes are `forCurrent`-gated and coalesced. Detail: [docs/agent-protocol.md](docs/agent-protocol.md).
- `.so` files are NEVER committed (`jniLibs/**` gitignored; same rule as the
  Tauri `binaries/`). Build per machine/CI.
- External `dclogin:`/`dcaccount:`/`dcbackup:` VIEW intents and shares only pre-fill (`external = true`); user taps Continue/Pair — never auto-import/login/pair (#1169). Loop `VELTAP2P1:` opens prefilled paste dialog; camera scans still auto-submit.
- `connect()` on an already-unlocked, connected/connecting session reuses it — rotation and background sync must not re-lock an unlocked user; cold start and auto-lock timeout still lock (#1158).
- Pool choices are per device and never synced — Relays UI says so explicitly (#1190). Desktop pool online gate uses OS link-up interfaces via `poolNetworkAvailableHint()` (default `null` on Android, #1187).
- Repo-wide: no private relay hostnames/IPs in tracked files or issues.
- GPLv3 reuse: code from deltachat-android or ArcaneChat Android (both
  GPLv3) may be reused. Keep their copyright headers, add an upstream
  path and a commit comment, and list each source in THIRD_PARTY.md.
- Parallel sessions work in this repo: `git status` first, commit named paths
  only, never stash. Always branch from fetched `origin/master` (local `master` often lags) in your own worktree and open a PR (`git push origin HEAD:refs/heads/<branch>` + `gh pr create`); never cherry-pick or push directly onto master unless the user explicitly asks.

## Build & verify (WSL is the build host)

**Never run Gradle on the Windows side** (Windows JDK is 26, too new for Gradle
8.14). Every Gradle run MUST start with a fresh tar-sync from YOUR Windows
worktree — skipping it once shipped stale jniLibs.

Use an **isolated WSL build dir per worktree** (`velta-kmp-build-<worktree-basename>`):
parallel sessions share this machine and the old fixed `~/velta-kmp-build/`
recipe made concurrent sessions overwrite each other's source trees. Tar OVERLAYS
files, so if you delete/rename a file on Windows, delete the same stale path inside
your WSL build dir too (or wipe only this worktree's own `velta-kmp-build-$NAME`).

Run from Git Bash at your worktree root (contains `velta-kmp/`):

```sh
NAME=$(basename "$PWD")
WSL_DIR="velta-kmp-build-$NAME"
# Pipe tar through wsl.exe (avoids /c/... vs /mnt/c/... path mixups). Fresh dir per sync
# avoids stale deleted files lingering from earlier overlays:
wsl.exe -e bash -lc "rm -rf ~/$WSL_DIR && mkdir -p ~/$WSL_DIR"
tar --exclude=velta-kmp/.gradle --exclude=velta-kmp/build --exclude=velta-kmp/native \
    -cf - velta-kmp | wsl.exe -e bash -lc "tar -xf - -C ~/$WSL_DIR"
wsl.exe -e bash -lc "set -e; export JAVA_HOME=\$HOME/.local/jdks/temurin-21; export ANDROID_HOME=\$HOME/Android/Sdk; export PATH=\$JAVA_HOME/bin:\$PATH
  cd ~/$WSL_DIR/velta-kmp
  ./gradlew --no-daemon :composeApp:desktopTest :composeApp:assembleDebug :composeApp:packageDistributionForCurrentOS"
```

Safety on the `rm -rf` above: it removes ONLY `~/$WSL_DIR` (`velta-kmp-build-` +
current directory basename); verify `NAME` is not empty before running.

`ANDROID_HOME` above is the **Linux SDK** (`$HOME/Android/Sdk`, platform
android-36 with ELF `aapt`). Pointing WSL Gradle at Windows SDK (`/mnt/c/...`) sees
`aapt.exe` and reports build-tools corrupted. **Do not commit `local.properties`.**

Shared pool vectors note: `RelayPoolVectorsTest` reads `../tests/vectors/relay-pool-vectors.json`. Isolated `~/velta-kmp-build-<name>` tar copies contain only `velta-kmp/`, so export `VELTA_POOL_VECTORS_FILE=/path/to/relay-pool-vectors.json` for local runs (full checkouts find it by walking up from `user.dir`).

Full local gate = `desktopTest` + `assembleDebug` + `packageDistributionForCurrentOS`,
then CI green (`gh run list --workflow build-kmp.yml`). Since #507 `build` also
assembles minified release APK (debug-key fallback signing,
`velta-kmp-arm64-release-apk`) — **FPS numbers only count on that artifact**, not
debug builds. Real-binary ITs need `VELTA_KMP_RPC_SERVER` pointing to a Linux-built
`deltachat-rpc-server` (default path in tests/notes
`~/velta-core-build/core/target/release/deltachat-rpc-server`; details and the
#507 reload/media-cache rules in [agent-layout.md](docs/agent-layout.md)).

### Android shim rebuild (only when native/rpc-shim changes)

The Cargo.toml carries a size-tuned release profile (lto +
codegen-units=1 + opt-level=s + strip): 56 MB → 25.9 MB (arm64-v8a, the
only ABI CI builds since #785; x86_64 was ~28.7 MB).
⚠️ The FIRST build after a profile/dependency change recompiles the whole
core under LTO (~10 min in WSL); after that, shim-only edits are ≈ 11 s.

```sh
# arm64-v8a only — CI builds the x86_64 split no more (12-09); add the
# x86_64 exports back locally only if you need an emulator APK.
export NDK=$HOME/Android/Sdk/ndk/29.0.13846066; export TC=$NDK/toolchains/llvm/prebuilt/linux-x86_64/bin
export RANLIB=$TC/llvm-ranlib AR=$TC/llvm-ar PATH="$TC:$PATH"
export CC_aarch64_linux_android=$TC/aarch64-linux-android24-clang AR_aarch64_linux_android=$TC/llvm-ar
export CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER=$TC/aarch64-linux-android24-clang
cargo build --release --target aarch64-linux-android
$TC/llvm-strip <so> -o <stripped>   # 80 MB → 56 MB
# copy into composeApp/src/androidMain/jniLibs/arm64-v8a/libvelta_rpc_shim.so
```

Ring's cc-probe needs the `CC_<target>`/`AR_` vars — NDK 29 ships only
API-suffixed wrappers, no bare `aarch64-linux-android-clang`.

### Emulator flow

Full emulator/adb and Android lifecycle commands moved verbatim to
[agent-layout.md](docs/agent-layout.md) ("Emulator flow"). Lifecycle KEEP rules:
- `AppHolder` holds ONE process-wide `AppModel` shared by UI and
  `VeltaForegroundService` (`connect()` idempotent); shim stderr does NOT reach
  logcat (rely on Kotlin `velta-kmp:` println and return codes).
- `VeltaForegroundService.onDestroy` fires on EVERY return to foreground
  (`MainActivity.onStart` stops service for battery) — **never tear down core
  there** (`shutdownCore` only for explicit teardown).
- Lock/unlock vs `connect` races: `connectGen` + `coreGate` own core attach,
  handshake publish and `shutdownCore` stop; `lockSeq` + `lockGate` give only
  the newest `lockNow` job teardown ownership (`agent-protocol.md`, #1138).
- `MainActivity.onStop` must NOT start FGS when `isChangingConfigurations` is true
  (#378 rotation crash). "Use background connection" defaults ON (`raw != "0"`).
- Fresh emulator/install POST_NOTIFICATIONS prompt blocks startup: grant via
  `pm grant org.velta.kmp android.permission.POST_NOTIFICATIONS` + BACK. Windows
  adb cannot read `/mnt/c/...` paths; emulator `/tmp` does not persist across
  `wsl.exe` calls.

## UI rules summary (#321 shell, #358 slices — full per-feature rules in topic file)

All per-feature UI rules (chat list, bubbles, markdown, gestures, link previews,
Send later/StoreSeal, Dash, header, pin tray, read position, disappearing,
profile editor, media gate, background delivery, notification channels/privacy,
webxdc/profile sheets, appearance, launcher icons) live VERBATIM in
[agent-ui.md](docs/agent-ui.md). Highest-blast-radius invariants to remember
before reading the exact section:

- Generated files never hand-edit: `VeltaTokens.kt` (`gen-kmp-theme.mjs`),
  `VeltaIcons.kt` (`gen-kmp-icons.mjs`), `LangRu.kt`/`LangFr.kt` (`gen-kmp-strings.mjs`).
  Staleness AND missing-used-key tests fail CI (`kmp-theme-tokens`, `kmp-icons`,
  `kmp-strings` in `tests/`).
- `ui/L10n.kt` `L.t()`: English key; ONLY wrap strings that exist in BOTH web
  `ru.json` and `fr.json`; everything else stays English literal. `LangRu.kt`
  regen comes from web packs + `velta-kmp/i18n`.
- Notification channel ids (`messageChannelFor`: `messages`,
  `messages-no-vibration`, `messages-no-sound`, `messages-silent`) are NEVER
  deleted and recreated (Android freezes sound/vibration at creation and
  restores old settings on recreated id). Sounds off mutes chats AND
  notifications on KMP; drawer/web key mapping in `agent-ui.md`.
- P2P/Loop uses shared `packages/velta-p2p` engine via second JNI channel
  (`loop_host.rs`, `RpcShim.onLoopLine`), separate from core RPC socket;
  `peers.json` writes atomically (tmp + rename).

## Protocol facts summary (full facts in topic file)

Full verified RPC/core/keystore/invite/SQLite facts moved VERBATIM to
[agent-protocol.md](docs/agent-protocol.md) (originally verified against core
2.69.0; vendored core is now 2.73.0 — **re-check version-sensitive entries against
`core/` before relying on them**). Key rules:
- Frozen JSON-RPC Lines (stdio desktop / JNI Android), positional params, one
  yerpc session per connection. Canonical invite form `https://i.delta.chat/#<fp><payload>`;
  strict card hosts only (`https://host/i/<token>`, `velta://proxy`); `velta://ws`
  stays plain text unless invite rules say otherwise (see `InviteCards`/`Markdown`).
- Keystore key encoding: do NOT "fix" `VeltaKeystore.hex()` nibble layout — stored
  wraps and PIN unwrap must round-trip to the identical string (`agent-protocol.md`).
- Push token format `webpush:<url>|<pubKey>|<auth>`; UnifiedPush fetch runs via
  one-shot `core/PushFetchJob` (id `0x564E`) with `push = true` and once-after-loop grace + synchronous `last_push` commit (#1229, `agent-ui.md`
  Background delivery + root `web-push.md`).

## Test conventions

- The QrEncode round-trip test rasterizes at 8 px per module: ZXing's
  HybridBinarizer cannot binarize a 37-px synthetic symbol (the plain
  QRCodeWriter test passes only because it renders 256 px). If a new QR
  test fails with NotFoundException, scale the raster first.
- Porting arithmetic from the JS files: three bugs cost a debug cycle in
  the qr-encode.js port — (1) `rsMul` masks `z & 0xff` only ON RETURN
  (masking inside the loop feeds `z >>> 7` different bits), (2) the
  zigzag loop MUTATES `right` at the timing column (`right = 6 → 5`, then
  `-2` lands on 3, not 4 — a local `val r = if (right == 6)...` shifts
  every later column pair), (3) byte-mode `numChars` counts BYTES, not
  UTF-16 units (an astral char is 1 char but 4 numChars). Diff against
  the real `app/js/qr-encode.js` via node before re-deriving by eye.
- Porting GEOMETRY (SVG/canvas → Compose): read the GENERATOR SOURCE
  directly, never a summary — a misread QR card spec cost a broken screen
  (QR y=255 vs the real translate y=75). And keep POSITIONS and SIZES
  separate: computing a size from a `cx(x)`-style position helper silently
  includes the letterbox offset once one exists (the QR modules rendered
  ~14% oversize and collided with the caption). The same helper later
  stretched the card and grew the identity disc. The Your-QR tabs no
  longer draw that card: every domain, including i.delta.chat, uses
  `BrandedQrSquare`. Same class as the zigzag `right`-mutation trap:
  layout math that holds pre-offset breaks after.
- On-device "it didn't change" checks: `install -r` racing a live app
  process can leave the OLD UI on screen even with lastUpdateTime
  updated — force-stop + relaunch before believing a stale screenshot.
- `runBlocking`, never `runTest`, for anything touching real threads/processes
  (virtual time fires timeouts while real IO waits).
- Calls under test go in a **SupervisorJob scope** — a plain `async` child
  failing cancels the `runBlocking` parent before `assertFailsWith` can run.
- Never assert on request ORDER across coroutines; map method → id from the
  recorded sent lines. Poll loops must RE-COMPUTE their indexes each pass
  (a captured `-1` before the coroutine runs = eternal timeout).
- `ScriptedRpcTransport` (method → result JSON) for client/facade tests; a
  method missing from the script never answers = realistic long-poll. When a
  poll times out, check SCRIPT COVERAGE first — a missing entry hangs the
  call silently. Dump requests/status on timeout (DIAG pattern). A result
  starting with `ERROR:` is answered as a JSON-RPC error with that message.
- `FakeRpcTransport` (RpcClientTest) can simulate a core death via
  `exit()` — fires the transport's onExit with no responses; assert
  in-flight calls fail, post-death calls throw, `onDead` fired.
- Fixture JSON must match the WIRE, not the Rust struct names: probed truth
  is `kind:"message"` (lowercase) vs `kind:"ChatListItem"` (PascalCase) —
  reading serde attributes instead of probing shipped a silent drop-everything
  bug once. Raw-string JSON concatenation doubles quotes — write one string.
- `runBlocking` + real PNG fixtures for the decoders (DecodeImageTest).
- Prism/identity parity vectors (PrismIdentityTest) come from the WEB
implementation (name-color.js / avatar.js) — the web is the source of
truth. If a vector fails, suspect the port, never the vector: hashing
must feed only the high UTF-16 surrogate for astral code points, and the
identity used-color rule is NAME-based (Magenta and Fuchsia share an RGB
but are distinct pool entries). Re-derive vectors with node when in doubt.
- `identityFingerprintFromEncrInfo` is web `parseFingerprint`: split
  `get_contact_encryption_info` on blank lines first (the text has the
  self key AND the peer, sorted by fingerprint), then blockFpr joins the
  5-group windows inside ONE block. Taking the first 40 hex of the whole
  string paints the self key on the contact whenever it sorts first.
- Generated-file tests are the CI gate for four generators
  (`VELTA_GEN_NO_WRITE=1` re-run vs the committed file): theme tokens,
  icons, string packs. The strings generator ALSO asserts every used
  `L.t` key exists in the web pack or in `velta-kmp/i18n` — a key in
  neither is a porting bug (wrong casing), not a test failure to relax.
  A key the web pack already has stays in `app/locales`, not i18n. ⚠️ when scanning for
  call sites, strip whole-line `//` comments FIRST — the generated
  files' own headers mention `L.t("…")` and would feed themselves back
  in as a "used key".
- Delegated-property `var x by mutableStateOf` + an explicit `fun setX`
  in the same class = JVM signature clash — name the API like the web
  handlers (`onSetTheme`/`onSetAmoled`/`onSetAccent`/`onSetLang`).
- `Color(red:, green:, blue:, alpha:)` takes Float, not Double; a
  positional arg after a named one is a compile error; `Velta.tokens`
  is a @Composable getter — hoist it to a local val before any
  drawBehind/drawing lambda.
- SettingsTest pins the appearance guarantees: `veltaEffectiveMode`
  AMOLED layering, `Accent.derive` contrast floors (4.5 / 7 / 4.6,
  ticks 3) on real token sets, brutal BRUTAL_KEYS restraint, prefs
  round-trip through a NEW model, and the L.t fallback chain.

## Desktop run

```
VELTA_KMP_RPC_SERVER=<path to velta-rpc-server or deltachat-rpc-server> ./gradlew :composeApp:run
```
Accounts land in `~/.velta-kmp/accounts`. Lookup order: that env path, then
`compose.application.resources.dir`, then `bin/`, then PATH. Compose fills
that directory from `desktop-resources/common`, `desktop-resources/<os>`, and
`desktop-resources/<os>-<arch>` (`linux-x64`, `windows-x64`, `macos-arm64`).
A file in `desktop-resources/` itself is not packaged. `velta-rpc-server` is
tried before `deltachat-rpc-server` in each directory. `build-kmp.yml` uploads
`velta-kmp-arm64-apk` (Android arm64), `velta-kmp-windows-x64`,
`velta-kmp-linux-x64`, and `velta-kmp-macos-arm64` (the desktop zips only on a manual `workflow_dispatch`, since KMP desktop is experimental). Each desktop zip
includes `velta-rpc-server`. Not notarized. The Linux zip links against
the ubuntu-latest glibc. The desktop sidecar gets `VELTA_ACCOUNTS_DIR` (and
`DC_ACCOUNTS_PATH`); `velta-rpc-server` requires `VELTA_ACCOUNTS_DIR` and
exits 2 without it. `ProcessRpcTransport` drains stderr on a daemon thread
so shim `eprintln!` output cannot fill the pipe and stall the child. A boot
failure sets `bootFailed` and `Screen.Booting` renders `status` plus a Retry
button instead of an empty frame.

## Routing (`velta-kmp` topic files)

Grep the target file for your feature/symbol and Read a slice — files moved here
from this AGENTS.md on 2026-12-28 keep the full original prose.

| Task | Read first |
|---|---|
| Phase ledger, what is shipped vs open | `velta-kmp/docs/PHASES.md` + Feature ledger in `velta-kmp/docs/agent-ui.md` |
| UI screens, bubbles, notifications, Send later, Dash, gestures, settings, icons | `velta-kmp/docs/agent-ui.md` |
| JSON-RPC/RpcClient/shim protocol, invite parsing, keystore/encryption, SQLite/RPC edge rules | `velta-kmp/docs/agent-protocol.md` |
| Source-set/module tree, shim `loop_host`/`db_key` details, `baselineprofile`, emulator & lifecycle, #507 reload/image cache | `velta-kmp/docs/agent-layout.md` |
| GPL reuse / license attribution / Biticon | `velta-kmp/THIRD_PARTY.md` (root rule: GPLv3 headers + upstream path + commit ref) |
| Tauri/shared push & web-push contract | Root `docs/agents/web-push.md`, `docs/agents/relays.md` |
