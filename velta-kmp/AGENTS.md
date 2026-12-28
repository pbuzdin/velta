# Velta KMP client — agent notes

Native Android + Desktop client (Kotlin Multiplatform + Compose Multiplatform).
Tracking issue: **#192**. Phase status + honest gaps: **docs/PHASES.md**.
Read this file before touching anything in this folder.

**2026-11-13: the #321 visual shell is COMPLETE — all five steps shipped
and audited against the code** (theme tokens, web-parity icons, stable
composer/header, bubbles/quote/markdown/list rows, appearance settings +
en/ru/fr strings). KMP is a work in progress; the Tauri app remains
Velta's shipping Android client; the Rust UI preview is a separate
work-in-progress experiment (#314). Phase plan in #192: N1 design port
(Prism + identity matrix — shipped, see PrismIdentityTest), N2
conversation notifications + RPC timeout/respawn (shipped), N3 AGSL glass
on the composer and header (shipped), N4 release signing still open.
Fidelity follow-ups #323–#328 closed 2026-11-21 (#329 closed 2026-11-14).
#334 steps 1–10 are in. Step 11 is in: search in chat,
image viewer and opening files, in-app video and voice, group
rename/add/remove, second-device QR plus export backup, SOCKS5 via
`velta://proxy`, Android message links in a Custom Tab, and Android
webxdc in a WebView (`get_webxdc_blob`). Desktop does not run the apps.
This is not the Tauri sandbox.
The 0.9.0 / #358 wave is in (pin tray, read position, disappearing
timer, own-profile editor, auto-download / text-only, background
catch-up / boot / toggle / UnifiedPush settings, swipe motion, attach
editor, floating reply card, swipe-back blink fix); #357 JNI, the
#378 rotation FGS fix, and the launcher icon (#382 badge, later the ice default plus an App icon picker) are in too.
Later #358 slices in this tree: strict relay and `velta://proxy` message
cards (`ui/InviteCards.kt`; `velta://ws` stays plain text), sticker sends
via `send_msg` viewtype `Sticker` so a reply quote survives, chat
appearance (text size, corners, hyphenation, liquid-glass composer
switch), and an Android app-lock PIN beside the biometric lock. Desktop
has no PIN control and does not encrypt a keyless accounts dir. No
Windows Hello. Stickers open from the Attach menu only — the composer
button and its `velta-stickers-in-attach` pref are gone (web parity).
Reply threads count quotes (`get_reply_counts`; the loaded window counts
only when history is complete), show "N replies" and a side button, and
open a 70% sheet (history dimmed, go-down hidden) that keeps the next send quoting the parent
(`ui/ThreadRules.kt`). Forward and share pickers filter with the same chips
(All / People / Groups / Channels / Bots / Saved). The forward picker
also has the known-contacts toggle. Subscribed channels (InBroadcast) are not forward targets. An owned outgoing channel offers
Invite via link/QR. Backgrounding with the connection on waits 5 s, then
posts a silent "Sending…" card while `is_sending_finished` is false and
drops it on resume. Groups and channels use the same editor for the
name, picture, and description. A 1:1 contact offers Edit name, local
only; the bio stays read-only.
A mail bubble clamps at 12 visual lines (`READ_MORE_LINES` in
`ui/Markdown.kt`): Read more / Show less. "Show Full Message…" is
separate and only when `hasHtml`. A picture or video leaves 5dp under
itself before the caption. Tapping a group or contact invite you already
joined opens that chat (`secure_join` returns the existing id).
`versionName` is 1.1.2-preview (Android). The desktop installer `packageVersion` stays 1.1.2. Slice ledger: docs/PHASES.md.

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
- `.so` files are NEVER committed (`jniLibs/**` gitignored; same rule as the
  Tauri `binaries/`). Build per machine/CI.
- Repo-wide: no private relay hostnames/IPs in tracked files or issues.
- GPLv3 reuse: code from deltachat-android or ArcaneChat Android (both
  GPLv3) may be reused. Keep their copyright headers, add an upstream
  path and a commit comment, and list each source in THIRD_PARTY.md.
- Parallel sessions work in this repo: `git status` first, commit named paths
  only, never stash. Pushes go through a temp worktree cherry-pick onto
  `origin/master` (local master runs behind with duplicate commits).

## Build & verify (WSL is the build host)

Every gradle run MUST start with a fresh tar-sync — skipping it once shipped
stale jniLibs and cost an hour:

```sh
wsl.exe -e bash -lc 'export JAVA_HOME="$HOME/.local/jdks/temurin-21"; export PATH="$JAVA_HOME/bin:$PATH"; export ANDROID_HOME="$HOME/Android/Sdk"
tar --exclude=velta-kmp/.gradle --exclude=velta-kmp/build --exclude=velta-kmp/native -cf - -C /mnt/c/Users/pave/Velta/velta velta-kmp | tar -xf - -C ~/velta-kmp-build/
cd ~/velta-kmp-build/velta-kmp
./gradlew --no-daemon :composeApp:desktopTest :composeApp:assembleDebug :composeApp:packageDistributionForCurrentOS'
```

`ANDROID_HOME` in that recipe is the Linux SDK (`$HOME/Android/Sdk`, platform android-36, an ELF `aapt`). WSL Gradle pointed at the Windows SDK (`/mnt/c/Users/.../Android/Sdk`) sees only `aapt.exe` and reports build-tools 35.0.0 as corrupted. Do not commit `local.properties`.

Full local gate = desktopTest + assembleDebug + desktop package, then CI green
(`gh run list --workflow build-kmp.yml`). Since #507 the `build` job also
assembles the minified release APK (debug-key fallback signing) and uploads
`velta-kmp-arm64-release-apk` — FPS numbers only count on that artifact, not
on debug builds. Compose compiler stability reports/metrics land in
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
in composition. Blobs are sealed at rest (VLTA) on Android: decode through
the androidMain actuals, which unseal via `RpcShim.readBlob`, never by
handing the raw path to BitmapFactory/MediaMetadataRetriever. Identity fingerprints cache per chat (`identityCache`,
cleared on ContactsChanged); UI reloads pause between Android onStop/onStart
(`uiReloadsPaused`, NOT `uiVisible` — desktop never sets the latter) and
replay as one flush on resume. The `shim` job in `build-kmp.yml`
reuses the #369 native-lib cache for the LTO `.so` when inputs are
unchanged; cache keys are recorded BEFORE rust-cache restores
`core/target/` (details: `docs/agents/release-ci.md`). The real-binary IT needs
`VELTA_KMP_RPC_SERVER=~/velta-core-build/core/target/release/deltachat-rpc-server`
(linux build lives in `~/velta-core-build/core/`).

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

## UI (#321 visual shell + N3 glass)

- Chat-list header: centered logo + search ONLY (toggles the Search side
  view — the icon swaps to close while it is open, web syncHeaderButtons),
  then the relay strip. One segment per transport with its OWN state color
  (web parseConnectivityHtml port — see `ui/RelayStates.kt`; empty parse =
  the single account-connectivity segment). **The 6dp meter is the only
  tappable part** (opens Relays): the zone's 10dp padding bands are visual
  spacing, NOT hit area — padding before clickable, or the bands swallow
  the category chips' taps below. Pull-down >32dp while the list sits at
  the very top overlays the web's `.relay-detail` chips for 4s (web
  pull-open): one pill per segment — `maskRelayDomain` ("rel*.dev" — first
  3 chars + star + last dot label) + segment title, the send relay marked
  with an envelope in its own state color. Both list gestures ride the
  ChatsView CONTAINER, not the LazyColumn — empty categories render the
  empty-state Box instead of a list and the gestures must survive.
- Chat-list bottom action bar (`ListBar`, .list-bar port, #329 COMPLETE):
  solid bgSidebar + 1dp top border, IN-FLOW (not glass), stretch 46dp
  buttons, icons at --ico-4 = 22dp. Chats/Contacts/Calls/QR toggle side
  views via `AppModel.toggleListView` (web setListView: tapping the
  active view returns to chats; active = accent ink + 2dp inset bottom
  accent line, top corners squared); "+" = the .bar-accent square (accent
  bg, radius 8 — #109: never a tab) opening the New-chat view; Menu opens
  a drawer over the list (profile, Saved Messages, your QR, join, Velta
  Loop, Relays, Settings). It stops above the bar so Menu toggles it.
  No Refresh item. Android
  back inside a side view returns to chats (`PlatformBackHandler(enabled)`)
  — the expect/actual grew an `enabled` parameter for this. At the ROOT
  (`ChatListScreen`, plain chats) `PlatformRootBackHandler` backgrounds
  the app (`moveTaskToBack`) instead of letting the activity finish to the
  launcher (#443); it arms only when nothing else can close, and later
  compositions (dialogs/sheets) still own the back first. Settings,
  Relays, Profiles, and Join consume back the same way their chevron
  does, and an open Settings group collapses before the screen closes.
  Webxdc back returns to the chat it was opened from. Desktop back is a
  no-op, so those screens keep a visible Back control.
- Category chips (#57, web .chat-cats, `CategoryChips`): All / Unread /
  People / Groups / Channels / Bots / System, equal-flex pills (11.5sp,
  active accent bg + onAccent ink). `chatCategoryOf` lives in
  `ChatCategory.kt` (pure, vector-tested): self-talk/device/deaddrop →
  system, Group → groups, Mailinglist/Broadcast → channels, single → bots
  (ContactObject.isBot) or people. Unread is a filter across the kind
  buckets, not a bucket. Selection persists under the web's
  `velta-chat-category` key; bot flags come from ONE lazy `get_contacts`
  call (web ensureContactBots) — a failed fetch keeps the old flags.
  **Swipe gesture**: a horizontal drag on the chats list steps one chip per
  gesture, left = next / right = previous (`swipeCategoryStep`, pure fn in
  ChatCategory.kt — 48px threshold, horizontal must dominate vertical by
  1.4×, the web's own axis ratio; shallower drags are scrolls and pass
  through). Works on empty categories too — the detector rides the
  container, not the list.
- Main-screen side views (rendered IN PLACE of the list, web setListView):
  Contacts (`get_contacts` rows + the `velta-known-contacts-only` toggle,
  default on; tap → create_chat_by_contact_id → open), Calls (LOCAL log
  under `velta-call-log`, capped 30, fed by the core `CallEnded` event —
  the core stores no call log), Your QR code (`get_chat_securejoin_qr_code_svg`
  → the code text IS the canonical invite link; **per-domain tabs**
  (web mountInviteDomains: `velta.cc` default-first + i.delta.chat /
  i.deltachat.id / i.gluek.info — `AppModel.INVITE_HOSTS` — plus extra
  hosts from `velta-invite-hosts`; selection persisted under
  `velta-invite-domain`, the default stores by REMOVING the key):
  `rewriteInviteHost` slices the canonical `https://i.delta.chat/#`
  prefix and re-hosts the payload byte-identical (velta.cc → the
  `/join/?` universal form, i.delta.chat keeps that core URL, mirrors →
  `/host/#`). **Every tab draws `BrandedQrSquare`** — the web's
  brandedQrSvg: LOCALLY built white 512² square, 48px quiet zone, matrix
  scaled 416/size, the VELTA_QR_LOGO badge dead-center (white ring r56,
  #1c1c1c disc r48, V mark 84×84). Every tab draws the square, including
  i.delta.chat — the shipping web app does the same since #379. The
  copied/shared link on that tab stays the canonical
  `https://i.delta.chat/#…` URL. Backup-transfer QR keeps its own core
  card. Link chip +
  Copy/Share ride the SELECTED domain's link (injected `shareText` seam,
  ACTION_SEND on Android); Scan tab reuses ScanActivity, desktop hides
  it), Search (live name filter, min 2 chars, first 30 + the Archived tab
  = `get_chatlist_entries` with listFlags=1, DC_GCL_ARCHIVED_ONLY), and
  New chat ("Start something", web newChatOptions order — new chat
  (single-pick), new group (multi-pick + name dialog + Admin group switch, hidden while admin
  groups are archived since core 2.71 (ADMIN_GROUPS_ENABLED, ui/AdminGroupsFlag.kt)
  → create_group_chat / create_group_with_admin + add_contact_to_chat),
  new channel (create_broadcast), join invite / add relay / add account →
  Join screen. "New local group (no relay)" shows when Velta Loop is on
  and the engine is up). Row previews ride `listPreview` and for media types pass
  `summaryText2` through UNCHANGED — the core's summary already embeds
  the type emoji (`summary.rs get_summary_text_ext`, add_type_emoji:
  "📷 help", "🎥 Video", "📎 file – text"; re-prefixing showed one
  received photo as "📷 📷 caption"); the "Draft:" prefix renders red
  UNTRANSLATED (the core owns that string; the web hardcodes it too —
  only "Contact request:" is an L.t key).
- Chat-list rows = the web .chat-item anatomy: 48dp avatar tile at 22%
  radius (`AvatarTile` — identity matrix for key-holding 1:1 peers, a
  single contact's PHOTO sits ON the matrix (inset 19.17%, 2.5% padding,
  #1c1c1c ring, radius 24.3% — web avatar.js/main.css:1754), saved/device
  135° #5aa2e6→#8774e1 gradient tiles with avatarStar/device icons at 55%,
  group photos full-bleed, contact-color/Prism initials otherwise),
  15.5sp/600 name + 12sp formatListTime stamp (today
  HH:MM, Yesterday, weekday < 7d, "MMM d", with year), ticks from
  summaryStatus (18-28 = outgoing: clock/warn-red/tick1/tick2-read) before
  a 14sp dim preview, right slot priority unread > pin > mute, badge =
  accent-2 pill (min 23dp, 12.5sp/600, "999+" cap; muted variant =
  textDim bg + **onBadgeMuted** ink — a generated token since the
  velta.cc/design pass; light theme = #f4f4f4, the dark ink read 2.6:1).
- Design-page contracts applied (velta.cc/design, generated from
  main.css): chips' active ink = **onAccentChip** (identical to onAccent
  in every theme today — the token exists so a future split can't break
  silently); `VeltaDialog` = the web .modal contract (centered radius-16
  bgSidebar card w/ 1px border over a 45% scrim, width ≤420dp; FULL-SCREEN
  below a 600dp window width like the web's ≤600px breakpoint; ONE filled
  accent confirm + text cancel; scrim/back dismiss; text fields use
  placeholder hints, never floating labels); `Modifier.rowSurface(...)`
  = the web states contract — shared interaction source with
  `.clickable(indication = null)`, draws hover bgHover / 2dp focusRing
  outline / selectionBg (web: "hover and focus change surfaces, never
  text"); chips pass `hover = false` (their hover changes ink).
- Settings screen (#321 step 5): theme radios (Auto/Dark/Light/Brutal) +
  "Pure black (AMOLED)" flag shown only while the effective theme is dark
  (AMOLED layers on dark — `veltaEffectiveMode` pins app.js applyTheme),
  accent presets + custom #hex through `Accent.derive` (WCAG-checked),
  language radios (en/fr/ru, native names) applying LIVE (no reload —
  compose state, not stamped DOM), and Invite link domains (add or remove
  an extra host). Persisted via the `CorePlatform.pref`
  seam under the web's OWN localStorage keys (`dw-theme`, `velta-amoled`,
  `velta-accent`, `velta-lang`, `velta-invite-hosts`, `velta-invite-domain`):
  SharedPreferences on Android,
  java.util.prefs on desktop; "en" and the stock accent store by REMOVING
  the key (web convention).
- Composer = web footer.composer (48dp icon buttons at 26dp icons,
  48dp-min 16dp-radius input wrap on bgSidebar + 1dp border, naked
  BasicTextField 15.5sp/1.3, armed-send tint). Attach menu (web
  chat-view.js): Photo / Video / Camera (FileProvider capture) / File
  (SAF mime pre-filter). Stickers is that menu, always (the composer
  button and its pref are gone — web parity). Staged attachments show a 96×64
  letterboxed thumbnail (EXIF-aware; video first frame + play/duration);
  Edit on a still opens the pre-send crop/draw editor
  (`ui/ImageEditRules.kt`: aspect presets, 90° rotate, brush, undo/redo;
  #372). Reply, edit and attachment share one floating elevated card
  above the composer (`ui/ComposerCardRules.kt`, variant A, #373);
  reduced motion shows it at once. Bubbles = .bubble CSS (radius 14,
  6dp sender-side tail, 7/10/6 padding, bgBubbleIn/Out, width
  min(480dp, 90%), 2dp shadow, 4dp list gap): group incoming (`fromId != 1`)
  = 42dp `MessageAvatar` (`AvatarTile` kind `"single"`: contact color,
  photo inset on the fingerprint, initials `#f4f4f4` at 0.38×size;
  `senderFace` prefers the wire contact, then the member row, then the
  cache; a missing color is `#888888`) + 13.5sp/600 sender name INSIDE the bubble
  (web .msg-sender is a bubble child, stickers keep it); meta row =
  11.5sp `msgMetaSize` in textMetaIn/Out, tick tints 28→ticksRead /
  24→danger; stickers = transparent bubble, no shadow/padding, 175dp cap;
  media bleeds 5dp past the padding and leaves 5dp under the picture
  (`mediaBleed` — measure +10dp headroom, report child − 2×bleed, place
  −bleed, height +5dp; web margin-bottom. The 2px top is the sender's
  own padding, and a quote already separates the picture), 320/450
  caps + radiusMedia clip + dims-reserved placeholder; video/audio/file
  cards carry size + duration chips from the wire (`MessageObject`
  fileBytes/duration/dimensionsWidth/Height); reactions live INSIDE the
  bubble as bgReply chips (accent border on the own reaction); isInfo
  messages render as .service-msg mono pills, day chips as .day-chip.
  Select text (#344) = web `.text-selecting`: no dialog, the bubble
  itself mounts a `SelectionContainer` with an in-bubble Reply/Copy/Close
  bar (rules: `MessageSheetRules.kt`); links/code/Read-more stay live.
  Quote block = .msg-quote (2.5dp accent bar, single-line ellipsis, tap
  fetch-then-jumps beyond the loaded window — `jumpPlan` caps at 50×40
  messages, toasts when gone or too far, #327); quote text inks are
  theme-keyed per web main.css 907-912/3393 (light = #4d5a68 both sides,
  brutal out = #3d3410 — LocalVeltaThemeMode exposes the resolved mode).
  Markdown = Markdown.kt + BareLinks.kt + Mentions.kt (invites →
  .invite-card → Join flow; a deltachat.id short link is fetched once
  and the first invite URL in the page becomes the card; code spans
  click-to-copy; a Dash offer (`VXFER1:` ticket, including older wording)
  is replaced by a short `📎 name · size` line so the Delta Chat explainer
  and ticket never show, #536). `> ` quote LINES render the web blockquote: ▎bar in
  the accent (out rows `quoteNameOut`) + dim ink / `outLink` on out
  rows, no italic — Compose spans cannot draw a border, so the glyph is
  the bar (`markdownAnnotated(quoteBar, quoteInk)`; #429). Mentions:
  the composer picker cycles with ↑/↓, inserts on Enter/Tab, hides on
  Esc, shows avatars + a muted "Loading members…" row, and respects
  BARE_AT_MAX; chips render the canonical name, drop the (CODE) parens
  (Compose has no visually-hidden span), and a self-mention is a solid
  accent-fill chip with on-accent ink, bold, no underline (#427). The history LazyColumn is `bgChat`: the shell Surface
  is `bgSidebar`, and a light incoming bubble is that same `#f4f4f4`.
- **Link previews** (`ui/LinkPreviewRules.kt`, `ui/LinkPreviewCard.kt`): Settings radios Off / Send a picture / Load on this device (`velta-link-preview`; off removes the key; legacy `"1"` and `"on"` read as fetch). Per-chat overrides live in `velta-link-preview-chats` under `accountId:chatId`. The chat menu cycles the override and, with none, shows the drawer mode — not a separate "Follow drawer" label. Fetch loads the page on this device (the site sees this IP; the settings hint says so). The composer shows a draft card. Invites are not previews. The rules test does not fetch a live site.
- **Send later** (`ui/ScheduledRules.kt`, `ui/ScheduledUi.kt`): text only, this device, pref `velta-scheduled`. On Android the queue is sealed (`StoreSeal`: AES-256-GCM; v2 uses an HKDF-SHA256 subkey of the database key with the store id in the AAD, and v1 documents sealed under the older HMAC subkey still open and are re-sealed as v2, #621) and only the next wake time is plain in `velta-scheduled-next`, so `SchedAlarm` can arm while the app is locked; a plaintext queue is sealed once on the first start with a key (`SchedVault.load`), and while locked it is neither read nor written (#809). Desktop has no database key and keeps plain JSON. The switch `velta-send-later` is on unless `"0"`. Desktop sends only while the window is open, and the sheet says so. Android arms one alarm for the next due item (`core/SchedAlarm.kt`, `SCHEDULE_EXACT_ALARM` when the user has allowed Alarms & reminders, otherwise inexact). The receiver hands the send to a one-shot `SchedSendJob` (expedited on Android 12+), because a receiver must finish within ~10 s even with `goAsync`. It runs even when background connection is off and does not leave the sync service up in that case. App lock does not start the core; a due item waits, and a wake that could not try (locked, core not up, job refused) backs off 1, 5, 15, 60 min through a streak in the plain pref `velta-scheduled-retries` (#824). Boot, package replace, clock, timezone, and the exact-alarm permission broadcast re-arm from the pref. No attachments, voice, Loop, or selected-text `>` prefix.
- **Velta Dash** (`ui/DashRules.kt`): a file strictly over 6 MB in a 1:1 chat with a contact who has proved Velta (`ui.velta.xfer.peer.<id>`) is offered as a `VXFER1:` card instead of the attachment. Pref `velta-iroh-xfer` is on unless `"0"`. The engine is Android-only and only when `RpcShim.dashLinked()` — a shim built before Dash fails closed. A received card can Download, show percent, Open, Retry, or Ask for the email copy. Auto-fetch stays off for groups, contact requests, text-only "all", and a configured proxy. Open in another app unseals a VLTA blob first (`unsealedBytes`); Save and Downloads still copy the sealed file. A failed offer still mails the file when it fits in 22 MB. Desktop has no Dash engine. No Lufi, no Cryptex, no composer route line. The history line still collapses the ticket to `📎 name · size` (#536).
- **Chat screen gestures** (`touchGesturesEnabled` expect/actual in
  ui/PlatformBack.kt — Android on, desktop off, the web _mobileGestures
  coarse-pointer gate; rules in `ui/SwipeRules.kt`, #371): ① category
  swipe (above); ② bubble reply swipe — drag a bubble right, engages at
  12dp, commits at 48dp, rubber-bands past that, axis-locked so a scroll
  does not start a reply; a reply arrow fades/grows and pops at the
  line; haptic tick at the commit line (re-armed below); release commits
  `startReply`. ③ history back swipe — drag the history left, commit at
  −min(72dp, 28% width) → backToChatList; the chat list peeks underneath
  with parallax; spring snap-back; Android 14+ predictive back. System
  gesture-nav edge zones are left to the system; a system cancel must
  not commit; reply and back must not both engage on one touch. Read
  positions OUTSIDE the translated layer (reading inside it halved the
  follow speed). Reduced motion (animator scale 0) skips the spring.
  **Swipe-back blink (#374):** ChatList and Chat share one `ChatStack`
  branch — the peeking list IS the list that remains after commit, so
  the last swipe frame and the first list frame match. `slideOut` lands
  on the target and navigates in the same frame; the reduced-motion path
  must not reset the pane offset before navigating.
- **Chat header** = web velta-chat-head: 42dp AvatarTile (identity
  matrix / photo / Prism tile by chat kind), 16px/600 name, status line
  (`chatHeadStatus`: "your personal space" / "local device messages" /
  "{n} members" / "{n} subscribers" / "bot" / "last seen {when}" via
  relativeLastSeen — no typing indicator (#332) and no online flag: the
  KMP contact model has no online field). Data rides `AppModel.chatHead`
  (ChatHead): set synchronously from the ChatListItem on open (color,
  avatar, identity fingerprint, bot flag), then memberCount (fullChat
  contactIds) and lastSeen (contact fetch) land async. The whole info
  zone opens the Profile screen; the right-edge button is the web's
  chat-menu dots (`VeltaIcons.dotsVerticalLg` since #1032 — `dotsVertical`
  removed from `VeltaIcons.kt`) for ALL chats — groups had no header
  entry point before. 1:1 voice and video calls are chat-menu actions
  (`startCall`); the header stays the menu dots.
  Search in chat is the header search button (and a tapped #hashtag):
  core fulltext, newest 30 hits, a hit jumps to the message
  (`ui/SearchRules.kt`, `ui/ChatSearch.kt`).
- **Pin tray** (#358 B, stable `_refreshPinnedBar` + `.pin-tray`): rides
  the header glass plate under the head row, so `headPx` (list top
  padding) includes it. `get_pinned_messages` core order, LAST = newest
  (collapsed summary); expanded list newest first, 40% window cap,
  ✕ only when `canUnpinInTray` (writable + adminCaps.canPin). Refresh on
  open, pin/unpin, `PinnedMessagesChanged`, plus the 400 ms
  MsgsChanged/MsgDeleted backstop. Rules: `ui/PinTrayRules.kt`.
- **Read position** (#358 B, stable open / `_checkSeen` / go-down):
  an unread chat asks `get_first_unread_message_of_chat` and opens with
  the "Unread messages" line at the top (window widened back to it plus
  10 rows, capped at JUMP_MAX_MESSAGES); a read chat opens at the
  bottom (`AppModel.openScroll`, consumed by the screen; no seen reports
  while it is pending). A send sets that same bottom target after its reload.
  Since #799 the window comes from `get_chat_history_page` (ids and
  messages in one call; falls back to the id list on an older core). A
  paged window remembers its oldest loaded row: core answers an id it no
  longer has with the newest page, so a deleted anchor moves to the oldest
  row left and a loaded id is never prepended twice. A reload chains the
  middle windows so no hole is left, a jump to a quote, search hit, pin or
  `#V` link older than the window loads down to the target, and an unread
  chat pages back to the first unread row instead of loading 2000 messages.
  Seen is stable's watermark (`rowCountsAsSeen` +
  `seenThrough`). Go-down shows when >220dp from the newest row; badge =
  unread incoming not yet read here; a tap = `catchUp` (marknoticed_chat,
  no receipts for skipped rows) + jump. The manual read-up-to-here
  marker is not ported: stable removed its menu item (7fb50b17, #38).
  Rules: `ui/ReadPositionRules.kt`.
- **Disappearing messages** (#358 C, stable showChatInfo row +
  openEphemeralDialog): Profile row for groups and 1:1 only; tappable
  when `canSetEphemeral` (admin groups: admin only, else disabled with
  "Only the group admin can do this" as its state). The dialog re-reads
  `get_chat_ephemeral_timer`, radios over EPHEMERAL_OPTIONS + the note,
  OK = `set_chat_ephemeral_timer` (the core posts the notice); errors stay
  in the dialog. Rules: `ui/EphemeralRules.kt`.
- **Own-profile editor** (#358 C, stable showEditProfile +
  editProfileFlow): "Edit profile" is on the menu drawer and on Settings, and
  sits on the self contact's Profile. 84dp preview, Change picture (the
  shared `attachmentPicker(PHOTO)`; `avatarPickArmed` routes the next
  `onAttachmentPicked` into the editor, not the composer) / Remove photo,
  name (max 64), description. Save = `set_config` displayname →
  selfavatar → selfstatus (only when changed), blanks as null; errors stay
  in the dialog. Settings and Profile host a ToastHost now.
  Storage sums attachment bytes from `get_message_ids` in pages of 500.
  Chats in common (1:1 only) loads on open, ids only.
  Rules: `ui/ProfileEditRules.kt`, `ui/ProfileInfoRules.kt`.
- **Auto-download limit + Text-only mode** (#358 D, stable drawer radios,
  savedDownloadLimit, text-only-mode.js, `_hiddenCard`): Settings radios.
  The limit is a device pref (`velta-download-limit`, 640 KB migrates to
  1 MB) mirrored to each account's `download_limit` at resume, welcome,
  login, switch and on change (tests answer `set_config` by default).
  Media not downloaded yet show stable's download card (tap =
  `download_full_message`). Text-only (`velta-text-only`; default
  "unknown" = contact requests only) swaps covered attachments for the
  shield card (Show / Download and show); reveals are per session and
  cleared on mode or account change; a covered message's sheet drops
  Download and Save sticker. vCards are not covered (KMP draws no card).
  Rules: `ui/MediaGateRules.kt`.
- **Background delivery** (#358, stable velta-app/src-tauri/gen/android):
  `core/BackgroundFetchJob` is stable's 15-minute persisted JobScheduler
  job (id 0x564C, any network, scheduled from MainActivity.onCreate). It
  runs `AppModel.catchUpFetch` through AppHolder (a headless model when
  the process was killed): start_io + one 30 s `background_fetch`, the
  same path a UnifiedPush wake-up takes. App lock on + no core = skip (no
  key without the user). `VeltaApplication` (stable VeltaApp) loads the
  shim and builds the shared model in every process (language applied
  for headless notifications); the core still starts on demand.
  `core/BootReceiver` (BOOT_COMPLETED, MY_PACKAGE_REPLACED) re-arms the
  job and starts VeltaForegroundService unless app lock is on; the
  service itself stops when app lock is on and no core runs.
  "Use background connection" (stable `velta-notify-bg`, Settings ›
  Notifications, Android only): off = no sync service on background, no
  boot start, and periodic job wake-ups skip (`CatchUp.SkipOff`);
  UnifiedPush push wake-ups still run (`push = true`, stable pushWakeEnabled /
  `background_fetch_once(true)`). A wake-up still skips while the activity
  is started (`uiVisible`, stable "never compete with the UI") and on
  `SkipLocked` when locked with no live core. `VeltaPushService.onMessage`
  hands the fetch to a one-shot `core/PushFetchJob` (id 0x564E, expedited on
  Android 12+ with immediate-deadline fallback, any network) instead of
  launching on the model scope from the service: the UnifiedPush connector
  releases its wake lock on `onMessage` return and unbinds after 5 s, while
  JobScheduler holds the wake lock and keeps the process unfrozen for the
  whole job without a background FGS start. The job lingers 1.5 s after a
  successful fetch so the notifications post; the ongoing notification
  opens the app (MAIN/LAUNCHER PendingIntent).
  Settings › Push notifications (stable push-settings.js +
  UnifiedPushBridge): `push/AndroidPushBridge` reports distributors,
  saved, explicit Off, last push, registration ok/failed/none (prefs
  "velta_push", written by VeltaPushService); radios + Off or the ntfy
  link; Off wins over auto-registration. The relay line uses the relays'
  supports_push metadata. Rules: `ui/PushSettingsRules.kt`.
  Polish: VeltaApplication's default-network callback → `maybe_network`
  (at most every 3 s, only when connected; lost needs nothing). The
  battery dialog "Keep messages arriving" is asked once
  (`velta-battery-opt-dismissed`, stable battery-prompt.js; configured
  account, background connection on, not exempt) with the per-maker
  dontkillmyapp link; the notification permission is asked once too.
  Message notifications are MessagingStyle conversations
  (`IncomingNotifier.notifyMessage` / `IncomingNotice`): group title,
  sender person + avatar, chat avatar, follow-ups append (max 7) until
  read, tapped or swiped; a muted chat stays quiet unless the text
  @mentions us (`mentionsMe` + `mutedChatAllows`, the
  `velta-notify-muted-mentions` switch). Notifications group per account
  (`velta-msg.<accountId>`, #433) under a silent summary
  (`messageGroupSummaryId`, never the sync card's id 1, #905). The sync
  card is its own group (`velta-sync`). The FGS notification is Delta
  Chat parity: `setWhen(0)`/`setShowWhen(false)`, PRIORITY_MIN, title
  via `loadLabel` (i18n; R.string is unreachable from Kotlin, #432).
  One fetch is bounded to 15 s (stable).
  Rules: `ui/BackgroundRules.kt`.
  Settings › Notifications matches the web keys (`ui/NotifyPrivacy.kt`). `velta-notify` and `velta-notify-system` default on (absent; `"0"` off); both must be on or no message card is posted. `velta-notify-mentions` is replies-only and default off (`"1"` on): allow `@`, or the display name as a case-insensitive substring ("sam" matches "samantha"); a blank name matches nothing. That gate is not the muted-chat gate (`mentionsMe` + `velta-notify-muted-mentions`). `velta-notify-text` off replaces the body with "New message" and keeps the chat and sender names. `velta-notify-calls` off skips the incoming-call OS card and cancels one already posted; the in-app ring still plays. Vibration (`velta-notify-vibration`) and Sounds (`velta-notify-sounds`, labelled "In-chat sounds" on the web) show only on Android. In KMP Sounds off mutes message sounds in chats AND in notifications (the no-sound channels below); Vibration is its own switch (#806). Each sound/vibration mix has its own channel (`messageChannelFor`): `messages` (both on, the id older builds made), `messages-no-vibration`, `messages-no-sound`, `messages-silent`. Ids are never deleted and recreated, because Android freezes a channel's sound and vibration at create and can restore a deleted id's old settings. The pre-release `messages-quiet` is deleted once. Turning `velta-notify-text` off also rebuilds the cards already on the Android shade with "New message" bodies, keeping sender, time and avatar and without alerting again (`redactPosted`); a card that cannot be rebuilt is removed (#823).
- **#334 step 11 (app layer).** Profile of a group: rename
  (`set_chat_name`; groups and channels only), members (36dp kind-single
  `AvatarTile`), add, remove.
  `canRemoveMember` refuses contact 1 and, inside an admin group,
  anyone who is not the admin (`groupAdminId == 1`). `groupAdminId`
  arrives as JSON null on a normal group — `JsonPrimitive.content`
  throws; the profile reader skips `JsonNull`. Accounts: "Add as a
  second device" runs `provide_backup` and `get_backup_qr` together
  (cancel = `stop_ongoing_process`); Export backup writes a tar into
  the platform cache dir and hands the newest file to `saveFile`.
  Delete profile asks you to type the address, refuses the last profile, then `remove_account`, select, and mail IO for the mode; the export row is only a tip (`ui/DeleteProfileRules.kt`).
  Add account opens the welcome splash over the profile you are in: Cancel returns to it, and a configured profile is not reused (`add_account`, then select the previous one back if setup fails).
  Sync only the active profile is the pref `velta-sync-only-active` (absent is off). On means `start_io` for the selected account and `stop_io` for the others, including on switch and after delete; off is `start_io_for_all_accounts`. Export, delete, second-device, and welcome share one busy guard.
  Welcome already receives and restores. SOCKS5 is a pasted
  `velta://proxy` link (`ui/ProxyRules.kt` = `app/js/proxy.js` plus
  `proxy_store.rs` `url_of`): `set_config` `proxy_url` /
  `proxy_enabled` on every account, then `maybe_network`. No
  saved-proxy keeper. Labels are not NFC-normalized. Android http(s)
  links: `InAppBrowser` launches a Custom Tab from the Activity
  (`androidx.browser` 1.8.0). `pickCustomTabProvider` prefers the
  default browser when it hosts tabs — the manifest `<queries>` for
  `CustomTabsService` and https VIEW is required on API 30+ or every
  provider is invisible and the link leaves the app. No provider, or
  a failed launch, opens a second WebView (JS on, no bridge, no file
  access; mailto/tel/market leave, other schemes drop). Desktop keeps
  the system browser via `LocalUriHandler`. Android webxdc runs in a
  WebView: the archive comes from `get_webxdc_blob` on
  `https://a<account>m<msgId>.xdc.local/` (one origin per app
  instance, so storage is not shared) and `window.webxdc` is injected
  (`WebxdcScreen.android.kt`). Only that host is served; other requests
  get 403, navigation stays on it, and a user tap on an http(s) link goes to
  the system chooser (`WebxdcRules.kt`, `WebxdcRulesTest`). Desktop says apps run in the web app.
  This is not the Tauri `webxdc_begin` / `webxdc_end` sandbox.
  Full HTML (`hasHtml` → `get_message_html`, and `.html` files) is a
  different WebView: JavaScript off, no bridge, network and file access
  off, origin `https://html-view.invalid/`. CSP blocks remote images.
  A tapped http(s) link leaves through `openHttp`. Desktop shows a
  notice and does not open the file.
- One GraphicsLayer records the scrolling content. Header and composer are
  overlay siblings that sample it. `rememberGraphicsLayer` lives in
  `androidx.compose.ui.graphics` (CMP 1.9), not the `layer` package.
  Backdrop boxes use `matchParentSize`. A `fillMaxSize` child expands the
  plate over the list.
- API 33 shader: rounded-slab Snell bevel, IOR 1.5, bevel 46% of the short
  side, peak shift 18% of the short side, clipped to the plate. The header
  plate includes the status-bar inset, so the lens runs under the status
  icons. Composer radius is 22dp. The header lens stays on. The composer
  lens also needs `velta-glass-composer` = `"1"` (off stores `"0"`,
  absent is off) and `glassComposerAvailable()` (Android API 31+,
  desktop false — the switch is hidden there). It is off while a reply,
  edit, attachment, or message-action bar is showing.
- **Chat appearance** (#328):
  Settings → Chat appearance. `velta-msg-font-size` is 10–22 px, step
  0.5, absent = 15.5 (storing the default removes the key).
  `velta-bubble-radius` is 0–14; null when it matches the theme radius
  (brutal 6, otherwise 14). With an override, tail and quote are
  min(6, r) and media is max(0, r−4); with none, brutal media stays 10.
  `velta-hyphens` is off only when `"0"`.
  Stickers is always an Attach row; the composer button and its
  `velta-stickers-in-attach` pref are gone (web parity). Mail chats still
  pass `p2pGroup = false`.
  The Loop composer sends text and a file (no stickers, no voice). Typing
  hints follow `velta-p2p-typing` (absent is on). A 1:1 chat can remove
  the device; a group can be renamed by its creator, left, disbanded, or
  deleted once it is over. Per-message language is
  Cyrillic vs Latin (`detectTextLang`); a tie or no letters follows the
  UI language, and French hyphenates as English. Font size and hyphens
  apply to the bubble body only. Rules: `ui/ChatAppearance.kt`.
- `MainActivity` `windowSoftInputMode` is `adjustNothing`. The chat screen
  pads the host once with `ime` union `navigationBars`. Dialogs pad
  themselves so their buttons stay above the keyboard. Do not add a second
  IME padding on the chat host, and do not switch to `adjustResize` without a phone check:
  this edge-to-edge window does not shrink when the keyboard opens.
  A scaffold that already counted `navigationBars` adds only
  `ime.exclude(navigationBars)` on the scroll viewport. A `bottomBar`
  with height pads `navigationBars` itself — an empty `ToastHost`
  measured 0×0, so a visible toast sat under the gesture bar. Full-bleed
  screens that are not a scaffold use `safeDrawing`. Do not put IME
  padding on the chat-list `GlassHost`; that shrinks the two-pane sidebar.

- **Launcher icon**: default is the official Velta V on `#0A1A2E` with a
  near-white ice short stroke (`#F2F8FC`→`#DCEBF6`, faceted). Settings →
  Appearance → App icon also offers the #382 K-badge icon (`#7EC8EE`→
  `#5AA2E6`, Golos Text ExtraBold path; credit in THIRD_PARTY.md) and
  Classic KMP (the earlier Kotlin-coloured icon). `art/velta-kmp-icon.svg`
  is the default 1024 tile; `art/velta-kmp-icon-badge.svg` is the badge
  variant. `art/make_android_icon.py` maps a tile into the inner 72/108
  of the adaptive canvas (a badge stays inside the 66/108 safe circle).
  `ic_launcher` uses the designed V placement; `ic_launcher_round` shifts
  the V down 24 px. Android switches icons with activity-aliases
  (exactly one enabled, `DONT_KILL_APP`); notifications still target
  `MainActivity`.

## Protocol facts (verified against vendored core 2.69.0)

- Chat-list wire extras decoded since #329: `ChatListItem.chat_type`
  (PascalCase "Single"/"Group"/"Mailinglist"/"OutBroadcast"/"InBroadcast"),
  `summary_status` (18-28 = outgoing), `last_message_type` (media preview
  prefixes), `dm_chat_contact` (known-contacts + bots). `ContactObject`
  carries camelCase `isBot`. `get_chatlist_entries` listFlags=1 is
  DC_GCL_ARCHIVED_ONLY (constants.rs:53 — the web passes 1 for its
  Archived tab). `get_chat_securejoin_qr_code_svg(acct, chatId|null)`
  returns `[code, svg]` — the code IS the canonical invite link.
- Creation RPCs (web rpc-core createChat): single = `create_chat_by_contact_id`,
  group = `create_group_chat(acct, name, false)` + `add_contact_to_chat`
  loop, admin group = `create_group_with_admin` (#177), channel
  = `create_broadcast(acct, name)`. The core's `CallEnded{msg_id, chat_id}`
  event feeds the local call log.
- `get_system_info` → map; version key is **`deltachat_core_version`**.
- Responses carry `"jsonrpc":"2.0"`; errors are `{"id","error":{"code","message"}}`.
- Events = **long-poll `get_next_event_batch`** (#357). One response is
  every event already queued, oldest first; each is forwarded in order.
  An empty batch waits 250 ms and is not a failure. The poll carries a
  30 s budget (#259 step 7 — a wedged core that keeps the socket open
  must not hang the loop behind a live FGS); five consecutive failures
  stop the loop and fire `onStopped` → the model's `onCoreDead`
  self-heal reconnect, the same path a dead transport takes.
- Persistence = the accounts dir (`DC_ACCOUNTS_PATH`): `get_all_account_ids`,
  `get_account_info` kind `"Configured"` / `"Unconfigured"` (no `isConfigured`
  on the wire; that field is fixture-only). The core's selected account
  persists across restarts. Resume of a configured account calls
  `select_account` and then mail IO (`start_io_for_all_accounts`, or
  `start_io` when `velta-sync-only-active` is `"1"`). An unconfigured-only
  account stays on Login and does not select or start IO. `get_all_accounts` returns every Account in one call;
  `add_account` auto-selects the new account.
- `RpcClient.call` bounds ordinary RPCs at 30s by default
  (`RpcException(method, code -2)` names the METHOD, not `id=N`);
  long-running calls opt out with `timeoutMs = null`:
  `add_transport_from_qr`, `add_transport`, `secure_join`,
  `background_fetch` (long-poll with its own timeout parameter),
  `provide_backup`, `get_backup_qr`, `get_backup`, `import_backup`,
  `export_backup`. `delete_transport` uses the default budget.
  `pending` is a `ConcurrentHashMap`: `failAll` snapshots it from
  `close()` without the registration mutex (the audit's race), and a
  call completing concurrently cannot corrupt the snapshot.
  The shim IS restartable in-process (`startCoreOnce`/`stopCoreOnce`):
  on a dead client the model drops to "core connection lost" and
  reconnects. A second `startCore` while the session is serving is
  refused (one Accounts on the dir). `transport.close()` does not stop
  the core; `stopCore` does. The next start joins the previous worker.
- Modern write path is draft-based:
  `misc_set_draft(accountId, chatId, text?, file?, filename?, quotedMessageId?, viewType?)`
  → `misc_send_draft(accountId, chatId)`; `get_draft`/`remove_draft` alongside.
  The core dedups attachment files into its blobdir itself
  (`set_file_and_deduplicate`) — never copy blobs client-side.
- `send_reaction(accountId, messageId, [emoji])` (re-send toggles off).
- Connection lifecycle (N2): a transport exit makes `RpcClient` fail all
  in-flight calls, mark itself dead (post-death `call()` throws instantly)
  and fire `onDead` — but a deliberate `close()` never counts as death.
  `AppModel.onCoreDead` drops the UI to "core connection lost" and retries
  once after 2 s. `RpcShim.startCoreOnce` reuses the running session:
  each JNI `startCore` would spawn a second core on the same accounts dir.
  The client talks through `JniRpcTransport` (`sendLine` /
  `onNativeLine`). Velta Loop is a second JNI channel on the same shim
  (`startLoop` / `sendLoopLine` / `onLoopLine`); it binds only when
  `velta-p2p` is `"1"`. Desktop `loopAvailable()` is false, so the
  switch does not turn on there. There is no listening port and no auth token (#357) —
  a second process has no socket to open. Pinned by the shim's
  `cargo test` (`session_answers_get_system_info_without_a_socket`,
  `send_line_without_a_session_fails`). Unexpected exit calls
  `onNativeExit`, which clears `running` so the retry starts a new
  session. A deliberate `close()` only detaches the listener.
- Message-event bursts are coalesced: `MsgsChanged`/`IncomingMsg`/
  `MsgsNoticed`/`MsgDelivered` mark chats dirty and flush ONE list/chat
  reload 200 ms after the burst started (the model scope is
  Dispatchers.Default → the dirty set is lock-guarded).
- `add_transport_from_qr` on a domain that ALREADY has a transport: the
  join flow SKIPS entirely (no delete, no add — straight to the chat
  list; the strip re-colors as confirmation). The earlier delete-then-
  re-add design could kill a working account's only transport if the
  add failed. The core caps transports per account; a "maximum number
  of relays (5)" error routes to the Relays screen (`relaysNotice`).
- Invites: `check_qr(accountId, qr)` parses OFFLINE — kind-tagged oneOf
  ("text" for garbage, "account"+domain for `DCACCOUNT:` invites,
  "askVerifyContact/Group/Broadcast" for secure-join); `secure_join` needs io;
  `add_transport_from_qr` onboards relays. In-message invite LINKS go
  through `parseInviteLink` first (invites.js port): it returns the
  CANONICAL `https://i.delta.chat/#<fp><payload>` — the core only parses
  that scheme, so mirror hosts (velta.cc, i.gluek.info) MUST be
  normalized before check/secure-join, and both forms require the final
  40-hex fingerprint. Percent-decoding is percent-ONLY ('+' stays
  literal; java.net.URLDecoder is both crashy on `%zz` and wrong).
  md-link `[label](invite)` renders a plain anchor (secure-join cards are
  bare-URL-only, web markdown.js); the bubble tap handler intercepts
  invite hrefs (bindInviteInterception parity). A strict relay invite
  (`https://<host>/i/<token>`, not `claim`) and a `velta://proxy` link
  become chips with a card under the text (`ui/InviteCards.kt`,
  `app/js/invite-cards.js`). Nothing is applied until the confirm.
  A relay confirm creates an account (claim, then configure) and does
  not skip the failure path back to the previous account. A proxy
  confirm calls the existing `applyProxyLink` (one URL on every
  account). `velta://ws` stays plain text — this client has no
  WebSocket transport. `http://` and a short token stay ordinary links.
- Relays: `list_transports` → Vec<EnteredLoginParam> (sending transport
  first, #164), `get_server_metadata` → map addr→metadata (#168),
  `delete_transport(addr)`, `list_transport_states`, and
  `set_transport_enabled` (#189). The Relays screen marks `· sending`
  and `off`. Use for sending writes `ui.velta.send_transport` (and
  `configured_addr` when the core still accepts that key). Stop using for
  sending moves the pin to another relay. Enable and Disable need no
  confirm. Remove clears the pin when it names that address. A missing
  state list treats every relay as enabled. Every relay paused shows a
  banner. The one relay that is already sending offers only Disable and
  Remove. The chat-list strip still owns the failover line and the C3 `W`
  probe; the card does not.
- Push: `set_push_device_token` is on the JSON-RPC surface (#225 — the
  pre-dispatch shim intercept is gone, the desktop sidecar answers it too).
  Token = `webpush:<url>|<pubKey>|<auth>`; `background_fetch(timeout_s)`
  IS on JSON-RPC. End-to-end push still needs the relay side
  (PLAN-UNIFIEDPUSH.MD items 1–3).
- Invites/QR: `check_qr(accountId, qr)` parses OFFLINE — kind oneOf
  ("text" for garbage, "account"+domain for `DCACCOUNT:`,
  "askVerifyContact/Group/Broadcast" for secure-join). The KMP scan flow
  hands the decoded payload straight to the model (no ActivityResult).
- App lock (phase-4 port): the gate is the `dbkey.bio` FILE itself —
  `VeltaLock.on()` is `bioFile.exists()` (the pref flag is a mirror,
  flipped before the plain wrap is removed; #259 step 3) → cold start
  refuses the core (`getOrCreateDek` returns null); the DEK lives in an
  auth-window wrap (`dbkey.bio`, 30 s Keystore validity after a prompt);
  unlock = prompt → `unlockDek` inside the window →
  `spawnRpcServerWithKey(dir, dek)`.
  Android also wraps that same running DEK under an app-lock PIN
  (`dbkey.pin.wrap`, `PinWrap`, the Tauri `db_key.rs` VLTDW file:
  Argon2id 64 MiB, t=3, p=1, then AES-256-GCM). Six or more characters.
  A wrong PIN bumps the clear-text counter (not in the AAD) and the
  backoff is 1s, 2s, 4s, … capped at 30s. Changing the PIN needs the
  current one. Clearing it writes the plain wrap back only when the
  biometric lock is off; when that lock is on, the bio wrap stays the
  other root. `getOrCreateDek` returns null while the PIN file exists
  and must not mint a key. Set PIN only from the key the running core
  already uses (`liveDek`); a keyless core returns `no-key`. Desktop
  `appPinSupported()` is false — do not encrypt `~/.velta-kmp/accounts`.
  No Windows Hello. Do not "fix" `VeltaKeystore.hex()`: both nibbles
  use the high nibble, and databases already open with that string.
  The PIN unwrap must return that same string. #334 step 4: the prompt's authenticators
  come from `LockPolicy.authenticators(sdk)` and never accept less than the
  key (STRONG | DEVICE_CREDENTIAL; API 28-29 STRONG + Cancel button) — the
  old BIOMETRIC_WEAK prompt passed face unlock that the key then refused.
  Failures go to `AppModel.lockError` (lock screen + lock row). Auto-lock =
  stable's "Lock when hidden" (`velta-autolock-mins`, 0/1/5/15, default
  off), wall-clock timestamp on stop, compared on start; `lockNow` saves
  the draft, stops the core and clears list/message state. The sync
  service is `remoteMessaging` like stable's CoreService (dataSync has the
  Android 15 6 h/day cap); `onTimeout` stops it cleanly as a guard.
- Database encryption + migration (#259 step 2): the DEK reaches the core
  as `VELTA_DB_KEY` (core patch #178 opens with it and never falls back). Before
  that, `start_core` runs `db_key::prepare` — a port of the shell's
  `db_key.rs`: each `<account>/dc.db` is classified (plain / ours /
  foreign), plaintext ones convert (`wal_checkpoint` → `sqlcipher_export`
  → integrity + user_version + row-count verify → swap, then the new
  encrypted copy is re-opened and verified (quick_check + row counts +
  identity) on the same boot and `dc.db.plain.bak` is deleted right away,
  #916; `dc.db.verifying` marks a swap not yet verified for crash recovery),
  interrupted swaps restore the backup, and a failed migration with
  nothing already encrypted runs the session KEYLESS instead of
  stranding the tree (retry next boot). No OS/cloud backup:
  `allowBackup=false` + `fullBackupContent=false` +
  `dataExtractionRules` (Tauri parity) — plaintext blobdir media must
  not ride a backup, and a restored DB without its wrap would brick.
- Storage mode (#916): **Android has one live storage mode — `VeltaEncrypted` (SQLCipher + VLTA)**; `standard` plaintext storage is retired as a destination and never booted keyless on a keyed platform. The menu row "Privacy & security…" opens `Screen.Storage`. Android keeps `velta-storage-mode` in `filesDir`, beside `accounts/` (`storageConvertSupported()` is `false` and `showStorageConvert` is `false`, and `AppModel.convertToStandardStorage` refuses, so Convert-to-standard cannot run). A leftover `standard` marker on a complete tree resolves to `StorageBoot.Keyed` and `CorePlatform.ensureEncryptedStorageModeForBoot()` rewrites it to `velta-encrypted` before key selection; `getOrCreateDek` supplies/creates the DEK and the shim's existing pre-open `db_key::prepare` (`velta-kmp/native/rpc-shim/src/lib.rs` `start_core`) converts every plaintext DB via `sqlcipher_export` before `Accounts::new` runs — proven in place by `tests/plaintext_upgrade.rs`. `isAppLocked` no longer has a `standard` bypass, so leftover PIN/bio wraps still lock until unlock and `spawnRpcServerWithKey` passes their DEK (shim `prepare` converts any plaintext DBs with it). `showStorageOptIn` allows a leftover `standard` marker manually (`platformCan && mode == Standard`). Interrupted OLD cutover states still run their original recovery actions first (`RestoreConverting`, `ArchiveConverting`, `RestoreLegacy`); if `accounts.converting` could not be archived, the `standard` marker stays (`upgradesStorageMarker`) so the next boot retries instead of restoring the parked tree over the live one — keep those rules and `StorageRulesTest` cases intact. `velta-encrypted-legacy` archives from earlier converts are still listed on this screen and deleted only by explicit user action. Desktop KMP has no database key (`platform.storeSealing()` is `false`) and stays keyless; the screen opens without convert or opt-in. Back on this screen does not finish the activity. Rules: `core/StorageRules.kt`.
- IncomingMsg events carry `chatId`/`msgId` (camelCase on current core;
  AppModel also accepts `chat_id`/`msg_id`). Message cards use the tag
  `velta:<accountId>:<chatId>` and an id in 40000..47999 (the old shared
  id 1000 is still cancelled). A card is skipped for the on-screen chat,
  for muted chats, and when that chat was opened or marked noticed while
  the lookup was in flight. A headless service start marks the app
  backgrounded before connect, so a resumed chat does not swallow the
  card. Tap deep-opens via the MainActivity `accountId` + `chatId` extras.
- Message timestamps on the RPC surface are unix SECONDS, not millis —
formatTimestamp/formatDateHeader must use Instant.ofEpochSecond (reading
them as millis rendered every day header as Jan 1970; TimestampTest
guards it). ⚠️ THE ONE EXCEPTION: `ChatListItem.lastUpdated` is
MILLISECONDS on the wire (web rpc-core.js:855 maps `lastTs` with that
exact comment) — reading it as seconds rendered every chat-list stamp
as "Feb 3, +58838" (FormatTimeTest guards the formatter side).
- The chatlist summary `summaryText2` ALREADY embeds the media emoji
(core summary.rs get_summary_text_ext, add_type_emoji — "📷 help",
"📷 Image", "🎥 Video", "📎 file – text"; Gif/Sticker get none) —
client previews must pass it through for media types, never re-prefix
(one received photo rendered as "📷 📷 caption"; web rpc-core.js
carries the same no-re-prefix rule).
- Per-transport strip (web parseConnectivityHtml port, `ui/RelayStates.kt`):
`get_connectivity_html` is the ONLY live per-transport source (🐴 ceiling
noted on the web too — no per-transport JSON-RPC) — one `<li class="transport">`
per relay with colored dots, worst dot wins, the SMTP dot OUTSIDE the list,
the #79 `smtp-via` span. The #76 shell-side probe is `probeRelayReachable`
expect/actual (jvmCommon: HTTPS GET 6 s — cast to **javax.net.ssl**, android.jar
has no java.net.HttpsURLConnection), 60 s min gap, failing ≥10 min = offline
grey, failing-while-green = unreachable amber. `ScriptedRpcTransport` answers
`get_connectivity_html` with "" by default so scripted tests never hang the
strip (an unscripted call would leave refreshRelayLine suspended forever).
`get_config` defaults to JSON `null`: Accounts calls it for `proxy_url`,
and an unscripted call hangs the same way. `get_reply_counts` defaults to
`{}` and `get_reply_ids` to `[]`: every chat load asks, and a missing
entry would sit until the 30 s timeout. `getConfig` returns null for
JSON null — do not read `.content` first (`JsonNull.content` throws).
- Invite-domain keys ride the web's localStorage names via CorePlatform.pref:
`velta-invite-domain` (selected QR domain; "velta.cc" stores by REMOVING the
key), builtin hosts = velta.cc / i.delta.chat / i.deltachat.id / i.gluek.info
(web BUILTIN_HOSTS, invites.js:15). Extra hosts live in `ui/InviteSurface.kt`
(`velta-invite-hosts`, Settings → Invite link domains; an empty list
stores by removing the key). `recognizedExtraHosts` is what
`parseInviteLink` consults. `deltachat.id/<name>` short links are fetched
once (memory cache) and the first invite URL in the page is the card.
Relay chips on the QR screen remain unported.
- Message state numbers (core/src/message.rs): 10=InFresh, 13=InNoticed,
  16=InSeen, 19=OutDraft, 20=OutPending, 24=OutFailed, 26=OutDelivered,
  28=OutMdnRcvd. Wire casing: `MessageLoadResult` kind is **"message"**
  (enum-level camelCase) — a PascalCase filter silently drops every real
  message; `ChatListItemFetchResult` kinds ARE PascalCase ("ChatListItem").
- The server exits when stdin reaches EOF (sidecar); the in-process shim has
  no such trap. Probe a real binary with `(printf '...'; sleep 3) | binary` —
  instant EOF skips the answer.
- `--openrpc` prints the whole method spec — ground truth for signatures.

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
