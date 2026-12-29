# KMP layout, build/runtime notes and emulator flow (moved from velka-kmp/AGENTS.md)

Moved verbatim on 2026-12-28 during AGENTS budget restructure.

## Layout

```
composeApp/src/
  commonMain/    Compose UI + AppModel + VeltaCore facade (PURE Kotlin — no java.*: compile fails even for JVM-only targets)
  jvmCommon/     shared JVM layer: process transport, java.time formatters,
                 PinWrap (Argon2id via Bouncy Castle; AES-GCM stays javax.crypto)
  androidMain/   MainActivity (FragmentActivity: BiometricPrompt; NO registered-launcher
                 startActivityForResult — 16-bit crash, use startActivity + AppHolder),
                 AppHolder (process-wide model), VeltaForegroundService, push/VeltaPushService,
                 core/PushFetchJob (one-shot UnifiedPush fetch job, #998),
                 scan/ScanActivity (CameraX + ZXing), VeltaKeystore + VeltaLock (app lock,
                 dbkey.wrap + dbkey.bio + dbkey.pin.wrap), RpcShim (JNI), CorePlatform impl, MediaAndroid,
                 AndroidIncomingNotifier (conversation notifications)
  desktopMain/   DesktopCorePlatform (sidecar spawn), Main (window + FileDialog),
                 MediaDesktop, PlatformBack actual
  desktopTest/   all tests (scripted transports + real-binary IT)
  commonMain/composeResources/drawable/v_logo.png
                 header mark. PNG only — Android painterResource throws on SVG.
                 Delete a removed SVG in the WSL tree too; tar overlay keeps it.
  ui/Glass.kt + GlassAndroid.kt + GlassDesktop.kt
                 expect/actual lens. AGSL on API 33, blur on API 31, translucent
                 below that and on desktop. Do not give the actuals the same file name.
  ui/VeltaTokens.kt + ui/VeltaIcons.kt
                 GENERATED (tools/gen-kmp-theme.mjs from app/css/main.css;
                 tools/gen-kmp-icons.mjs evals the REAL app/js/icons.js) —
                 never hand-edit; staleness tests fail CI
                 (tests/kmp-theme-tokens.test.mjs, tests/kmp-icons.test.mjs).
  ui/LangRu.kt + ui/LangFr.kt
                 GENERATED string packs (tools/gen-kmp-strings.mjs from
                 app/locales/{ru,fr}.json plus velta-kmp/i18n for KMP-only
                 keys), filtered to this client's call sites;
                 tests/kmp-strings.test.mjs fails CI on staleness AND on
                 any used key missing from both packs.
  ui/L10n.kt     L.t(): the English string IS the key (i18n.js rule) — a
                 missing pack value falls back to English. Only wrap strings
                 that exist as keys in BOTH web packs; everything else stays
                 an English literal (the sticker empty-state, #326).
  ui/Accent.kt   port of app/js/chat-appearance.js: WCAG 2.x derivation of a
                 custom accent (soft-ink HSL search, tintStable, alpha-
                 composited surfaces — bgReply/bgHover composite over their
                 real backdrops before contrast math).
  ui/BareLinks.kt + ui/Mentions.kt
                 1:1 ports of app/js/bare-links.js / mentions.js.
  ui/Markdown.kt markdown subset + parseInviteLink (canonical i.delta.chat
                 link; 40-hex on BOTH forms; safe percent-decode).
  ui/InviteSurface.kt extra hosts (`velta-invite-hosts`), invite card
                 labels, deltachat.id short links.
  ui/InviteCards.kt  strict message cards: `https://host/i/<token>` and
                 `velta://proxy` only. `velta://ws` stays plain text.
  ui/ChatAppearance.kt  text size, bubble corners, hyphenation
                 (`chat-appearance.js` / `text-lang.js`).
  ui/ThreadRules.kt reply counts, thread rows, send re-lock.
  ui/HtmlScreen.kt  full-HTML viewer. Android actual is a WebView with
                 JavaScript off. Desktop actual is a notice.
  ui/LoopRules.kt + ui/LoopScreen.kt
                 Velta Loop (#332): p2p:/p2pg: chat ids, LoopPeer/Group/
                 Row/Message, the typing.js port (SHOW_TTL 6000, sender
                 REPEAT 3000 / IDLE 5000 — `typingOnKey`/`typingOnIdle`
                 feed `loop.typingPeer`), pairing tickets, and the
                 Loop screen (enable switch `velta-p2p`, typing pref
                 `velta-p2p-typing`, peers, groups). AppModel merges the
                 rows into the chat list and runs the second channel's
                 event loop; `LoopPairDialog` / `LoopNewGroupDialog`
                 cover pairing approval and `p2p_group_create`
                 (GROUP_MAX_OTHERS 4, name ≤64).
native/rpc-shim/ Rust crate, two artifacts (#424): the Android cdylib (in-process
                 core, JSON Lines over JNI, #357) AND the desktop sidecar bin
                 `velta-rpc-server` (stdio, framing byte-compatible with
                 deltachat-rpc-server; jni is an Android-only dep; log() is
                 stderr — stdout IS the RPC framing; loop_host is
                 Android-gated). Cargo.lock is tracked (--locked).
                 size-tuned release profile (lto + codegen-units=1 + opt-level=s +
                 strip; #551's per-crate crypto exceptions carry the hot AES path —
                 a whole-tree opt-level=3 try was measured: +48% size for ~0 on
                 chat RPCs, reverted)
  native/rpc-shim/src/loop_host.rs
                 the Velta Loop JNI bridge (#332): the engine itself lives in
                 the shared `packages/velta-p2p` crate (iroh 1.5, LAN
                 discovery, no relay — ONE source for this shim and the
                 Tauri shell; media VLTA-sealed at rest, #465/#473, opt-out
                 setLoopSeal / pref velta-p2p-seal, default ON, never affects
                 the wire; keyless accounts stay plaintext). The bridge is a
                 SECOND JNI channel beside the core session — Kotlin
                 `startLoop` (binds LAN only after start; the pref gate
                 lives in Kotlin) / `sendLoopLine`, events via
                 `RpcShim.onLoopLine` (one `p2p-event` JSON-Lines stream).
                 `start_loop` registers the attachment-key provider
                 (VELTA_DB_KEY read per use — the env is cleared between
                 sessions). No listening port; the core's RPC socket is
                 untouched (#332 m2). peers.json persists ATOMICALLY
                 (unique tmp + rename): the beacon handler and the pairing
                 flow can persist concurrently, and an in-place
                 truncate+write tore the file — a torn parse reads as an
                 empty book, i.e. every pairing gone (CI flake +
                 process-death hazard, #438).
  native/rpc-shim/src/db_key.rs
                 plaintext → keyed DB migration (#259 step 2), run from
                 `start_core` before `VELTA_DB_KEY` is set — see the
                 encryption bullet below.
composeApp/proguard-rules.pro — R8 keeps: RpcShim native methods, serialization, UnifiedPush
baselineprofile/ Android-only test module (#507): startup Baseline Profile
                 generator + startup / chat-list / history macrobenchmarks.
                 Manual, needs a device (API 28+): generate with
                 `:composeApp:generateReleaseBaselineProfile`, measure with
                 `:baselineprofile:connectedBenchmarkAndroidTest` against the
                 `benchmark` buildType (release-like, debug-signed). Sign in
                 on the target device first or the scrolls run over the splash.
                 ⚠️ `:baselineprofile:assemble` needs a CONNECTED device
                 (the plugin wires profile collection into it) — a
                 device-less gate compiles the variants instead:
                 `:baselineprofile:compileBenchmarkReleaseKotlin
                 :baselineprofile:compileNonMinifiedReleaseKotlin`.
                 BaselineProfileRule lives in
                 `androidx.benchmark:benchmark-macro-junit4`
                 (`androidx.benchmark.macro.junit4`) — there is no
                 `androidx.baselineprofile:baselineprofile` artifact.
composeApp/keystore.properties — release signing (gitignored; absent → debug-key fallback)
```

## Reload, media cache and test-build notes (from KMP AGENTS Build & verify, verbatim)

Compose compiler stability reports/metrics land in
`composeApp/build/compose_reports|compose_metrics` on every compile;
`composeApp/compose_stability.conf` marks the kotlinx.serialization JSON tree
stable (MessageObject.reactions). #507 also routed single-message events to
per-id refetches: MsgsChanged/MsgDelivered/MsgFailed/MsgRead/
MsgReadCountChanged/MsgDeleted/ReactionsChanged/IncomingReaction/IncomingMsg
with a real msgId swap just that message into the loaded window (requested
ids missing from the response = deleted → row drops; ids past the newest
loaded message append); msgId 0/absent falls back to the full window reload.
The last window load / targeted update is one `chatLoadJob` — a newer one
cancels the older so a slow response cannot overwrite fresher rows. Decoded
bitmaps ride a 48 MB LRU (`ImageMemory` in ui/Media.kt, path + size-bucket
keys) — use `rememberCachedImage`/`cachedImage`, never bare `decodeImage`,
in composition. Blobs are sealed at rest (VLTA) on Android: decode images
through the androidMain actuals (`unsealedBytes` → `RpcShim.readBlob`, ≤32 MiB
cap), and route video/audio playback, save, open and `MediaMetadataRetriever`
through `BlobUnseal` (`ui/BlobUnseal.kt`) → `RpcShim.unsealFile` (streaming JNI
`unsealBlobToFile`, no RAM cap, atomic temp+rename into scratch/open dirs);
never hand raw blob paths or fall back to raw copies on unseal failure. Identity fingerprints cache per chat (`identityCache`,
cleared on ContactsChanged); UI reloads pause between Android onStop/onStart
(`uiReloadsPaused`, NOT `uiVisible` — desktop never sets the latter) and
replay as one flush on resume. The `shim` job in `build-kmp.yml`
reuses the #369 native-lib cache for the LTO `.so` when inputs are
unchanged; cache keys are recorded BEFORE rust-cache restores
`core/target/` (details: `docs/agents/release-ci.md`). The real-binary IT needs
`VELTA_KMP_RPC_SERVER=~/velta-core-build/core/target/release/deltachat-rpc-server`
(linux build lives in `~/velta-core-build/core/`).

## Emulator flow and Android lifecycle traps (verbatim from KMP AGENTS)

### Emulator flow

Windows-side JDK is 26 (too new for Gradle 8.14) — build the APK in WSL,
copy it to `C:/Users/pave/Velta/build-artifacts/`, install via the
android-emulator plugin (⚠️ Windows adb cannot read `/mnt/c/...` paths; the
plugin handles it), then raw adb
(`C:/Users/pave/AppData/Local/Android/Sdk/platform-tools/adb.exe`):

```sh
adb -s emulator-5554 shell "am force-stop org.velta.kmp; input keyevent KEYCODE_WAKEUP"
adb -s emulator-5554 shell "am start -n org.velta.kmp/.MainActivity"
adb -s emulator-5554 logcat -d | grep velta-kmp     # println only; shim stderr is INVISIBLE
```

Debugging on-device: shim stderr never reaches logcat — rely on the shim's
distinct return codes (-1 generic, -3 accounts), the Kotlin
`velta-kmp:` println lines, and the connect-ok line
(`velta-kmp: connect ok — core v2.69.0, ...`) that lands on every successful
handshake.

Android lifecycle (P4): `AppHolder` holds ONE process-wide `AppModel`
shared by the UI and `VeltaForegroundService`; `connect()` is idempotent.
Verification recipes:

```sh
# Foreground service held after backgrounding:
adb shell "input keyevent KEYCODE_HOME; sleep 2; dumpsys activity services org.velta.kmp" | grep isForeground
# Restart-on-kill: crash the process, the sticky service rebuilds the core:
adb logcat -c; adb shell "am crash org.velta.kmp"; sleep 12
adb shell pidof org.velta.kmp            # NEW pid
adb logcat -d | grep "connect ok"        # service-side handshake line
```

⚠️ `VeltaForegroundService.onDestroy` fires on EVERY return to the
foreground (MainActivity.onStart stops the service — battery pattern),
NOT only on app exit — never tear the core down there (a shutdown there
killed the RPC client mid-check_qr: Join screen showed "rpc client
closed"). The shim dies with the process; `AppModel.shutdownCore` is for
explicit teardown only.
⚠️ `MainActivity.onStop` must not start the FGS when
`isChangingConfigurations` is true (rotation / config change, #378).
Starting it there races the new activity's `onStart` stop and crashes
with `ForegroundServiceDidNotStartInTimeException`. "Use background
connection" defaults ON (`backgroundConnectionOn(raw) = raw != "0"`),
so this hit every rotation until the early return. A real backgrounding
still starts the service.
Gotchas: a fresh install shows the POST_NOTIFICATIONS dialog which BLOCKS
everything (`GrantPermissionsActivity` on top) —
`adb shell pm grant org.velta.kmp android.permission.POST_NOTIFICATIONS` +
BACK clears it; `pidof`/`ps` read empty during that transition; emulator
`/tmp` does not survive between wsl.exe calls; Windows-side JDK is 26 —
never run Gradle on the Windows side.
