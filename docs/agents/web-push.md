# Web Push (wasm PWA)

Background "New message" notifications for the browser PWA while no Velta
tab is running. Android keeps its own UnifiedPush path (`push-settings.js`,
`UnifiedPushService.kt`); this note covers the browser only.

## Chain

1. Drawer → **Push notifications** (`<details data-webpush-section>`, shown
   only on the `worker-wasm` backend whose transport has
   `setPushDeviceToken`) → switch "Notify me when Velta is closed".
2. `app/js/web-push.js` `enableWebPush`: `Notification.requestPermission()`
   (inside the switch's change gesture) → `pushManager.subscribe({
   userVisibleOnly: true, applicationServerKey: VAPID_KEY })` → token
   `webpush:<endpoint>|<p256dh>|<auth>` (base64url, unpadded — what
   chatmail/notifiers `NotificationToken::from_str` splits on `|`).
3. `WorkerWasmTransport.setPushDeviceToken` → worker message
   `set-push-token` → `DeltaChat.set_push_device_token` in
   `packages/velta-wasm/rust/src/lib.rs` → `Accounts::set_push_device_token`
   (one token for EVERY account) + `maybe_network()` to wake IDLE loops.
   No production `core/` change and no wasm-series patch: the binding lives
   in the Velta wrapper crate.
4. Core (stock 2.63 `imap.rs register_token`): per transport whose relay
   advertises `XDELTAPUSH`, OpenPGP-encrypts the token to the notifier key
   and `SETMETADATA /private/devicetoken`. Relays without push support
   are skipped silently.
5. Relay → `notifications.delta.chat/notify` → VAPID-signed, RFC 8291
   encrypted payload `"ping"` → browser push service → SW `push` event.
6. SW (`scripts/build-pwa.mjs`): skips when a window client is focused AND
   visible; otherwise `showNotification('Velta', { body: 'New message',
   tag: 'velta-push', renotify: true })`. Tap → existing
   `notificationclick` (focus an in-scope window or open the scope; no chat
   id, so the app just comes up and syncs).

## KEEP

- The token is in core MEMORY only. `refreshWebPush` runs on every boot
  (after the account loads) and on the SW's
  `velta-push-subscription-changed` message; it never runs while the
  `velta-webpush` pref is off.
- `VAPID_KEY` must equal the notifier's key (same constant as
  `UnifiedPushService.kt`, ArcaneChat's `VAPID_KEY`). A mismatch makes the
  push service reject the notifier (FCM 403 → notifier 410) — no error in
  the browser. `tests/web-push.test.mjs` pins the two constants together.
  A subscription made under another key is dropped and recreated.
- Off = `subscription.unsubscribe()`; the dead endpoint answers 404/410 to
  the notifier. Nothing is cleared in IMAP METADATA (the core has no
  "unset token" API); the relay keeps a token that resolves to Gone.
- iOS: Safari needs iOS/iPadOS 16.4+ AND a home-screen install
  (`navigator.standalone`); the section shows the hint and a disabled
  switch otherwise. Safari also revokes subscriptions that receive pushes
  without a notification — the focused-client skip is a residual risk
  there (a focused app means the user sees the message anyway).
- The SW cannot fetch mail: the core lives in the page's worker.

## Verified (2026-10-20, box)

- `notifications.delta.chat/notify` with a raw `webpush:` token for a
  Chrome (FCM) subscription made with `VAPID_KEY` → 200 (FCM 201); the same
  with a random applicationServerKey → 410. So the notifier's VAPID key IS
  `VAPID_KEY`.
- Firefox (Playwright, Mozilla autopush over wss) subscribed with
  `VAPID_KEY`: the SW `push` event fired with data `"ping"` seconds after
  the `/notify` call. (Chrome on the box: FCM accepted, but GCM's port 5228
  is blocked, so no delivery to the browser.)
- wasm: `wasm-pack build` of velta-wasm on an apply-on-copy tree exports
  `set_push_device_token`; a dist built from it, booted in Firefox
  (`worker-wasm.js`, persist off), answers `set-push-token` with
  `push-token-set`. Generated sw.js passes `node --check`.
- A dist on an OLDER wasm (e.g. the current pwa-dist) fails the switch with
  "wasm core has no set_push_device_token (rebuild velta-wasm)": ship a new
  wasm-core run with this change before advertising the feature.

Not verified: the relay side (IMAP METADATA registration from the wasm
core — box blocks 993/465 and needs a real relay session), notification
display on a desktop/Android/iOS browser, iOS behaviour,
`pushsubscriptionchange`.

### 9.4 UnifiedPush (Android, 1.4.27+)

Push notification registration via [UnifiedPush](https://unifiedpush.org/) —
the user picks a distributor app (ntfy, NextPush, self-hosted); Velta never
talks to Google.

- **Flow:** `MainActivity.onCreate` → `UnifiedPushService.maybeRegister`
  (auto-registers only when a default distributor exists — no OS picker from
  nowhere) → distributor sends the endpoint → `UnifiedPushService.onNewEndpoint`
  serializes it as `webpush:<endpoint>|<pubkey>|<auth>` (the format the
  chatmail push relay parses, same as the upstream Delta Chat UnifiedPush
  flavor) → JNI `pushEndpointReceived` (push.rs) applies it via
  `Accounts::set_push_device_token` → the core registers it with the relay
  automatically (IMAP METADATA `/private/devicetoken`, core `push.rs` +
  `imap.rs register_token`; token is OpenPGP-encrypted to the relay's
  "notifiers" key and space-padded to hide the platform).
- **Push wake-up:** `onMessage` → `PushFetchJob.schedule` → one-shot
  JobScheduler job `PushFetchJob` (job id `0x564E`; expedited on API 31+,
  falling back to `setOverrideDeadline(0)`) → worker thread `velta-push-wake`
  under a partial wake lock (`UnifiedPushBridge.beginWake`) → JNI
  `pushFetchBlocking` (blocking `background_fetch_once(true)`, independent of
  "Use background connection") → `background_fetch` RPC through the `bg-`
  round-trip → events surface through the background poller's parked
  `get_next_event_batch` → existing `bg_notify_incoming` notifications.
  The job matters because the UnifiedPush connector releases its wake lock
  when `onMessage` returns and unbinds the service after ~5 s: a bare thread
  plus wake lock keeps the CPU awake but not the process unfrozen, so once
  `CoreService` is not running the Android 12+ Cached App Freezer and OEM
  killers (OriginOS) can freeze it mid-fetch, while JobScheduler keeps the
  process out of the cached state until `jobFinished`. Pushes arriving during
  a run coalesce into one follow-up pass (at most 3 passes); a rerun
  requested after the last pass is rescheduled from the worker's `finally`.
  `beginWake`/`endWake` wrap the whole worker body in try/finally, so the
  wake count and lock never leak if starting the core or JNI throws.
  `last_push_ms` is committed only after a successful fetch (`endWake`),
  before the lock is released. If the system stops the job early,
  `onStopJob` calls JNI `stopFetch` (`Accounts::stop_background_fetch`),
  interrupts the worker and asks for a reschedule.
- **Push job race/drain hardening (#1229)** — `PushJobGate` assigns per-run tokens so state writes from a previous/stopped run cannot clobber a newer run, and `jobFinished` eligibility is decided inside the shared gate lock. The fixed 1.5 s `sleep` after every fetch pass inside `pushFetchBlocking` is removed; instead the poller signals batch drain via a `Notify`/counter and native `waitPollDrain` waits (bounded grace) **once after the last fetch pass** before `endWake` (`jobFinished`) so posted notifications flush without holding the wake lock for fixed sleeps per pass. Grace/drain never runs after `stopFetch`/`onStopJob` for a superseded run.
- **KMP UnifiedPush push wake-up (`velta-kmp`, separate code path since
  #998)** — same concept, DIFFERENT `PushFetchJob` class: KMP's is
  `org.velta.kmp.core.PushFetchJob` (`velta-kmp/.../androidMain/kotlin/org/velta/kmp/core/PushFetchJob.kt`,
  also job id `0x564E`, in package `org.velta.kmp` rather than `org.velta`).
  `push/VeltaPushService.onMessage` schedules it instead of launching
  `AppModel.catchUpFetch` on the model scope and returning. Each pass runs
  `model.catchUpFetch("push", push = true)` — `push = true` bypasses
  `catchUpDecision` `SkipOff`, so "Use background connection" off no longer
  drops KMP push fetches (periodic wakes still skip `SkipOff`; wakes still
  skip while `uiVisible` or locked). Passes are bounded per pass by
  `BackgroundPolicy.JOB_MAX_MS` (`withTimeoutOrNull`), coalesce `rerunRequested`
  into up to `MAX_PASSES` (3) passes via `gate.runPasses` with a per-run gate (`gate.isCurrent(self)` rejects superseded runs). After the last pass only (never per pass, never after stop) `beforeComplete` runs when `anyDone && gate.isCurrent(self)`: it writes `KEY_LAST_PUSH` (`last_push_ms`) with synchronous `SharedPreferences.commit()` **before** the grace delay and before wake-lock/job release, then delays `FETCH_NOTIFY_GRACE_MS` (1.5 s) once so notifications post, and finishes with `jobFinished(params, false)`. `VeltaPushService` no longer stamps `lastPush` on push receipt, so a failed fetch never advances `last_push_ms` (#1229). Details and settings mapping in `velta-kmp/AGENTS.md`
  ("Use background connection" paragraph).
- **Core surface** — the vendored core already exposed everything needed
  (`set_push_device_token`, `background_fetch`/`stop_background_fetch` in
  core + JSON-RPC); the shell calls the accounts Arc directly via the
  `ANDROID_ACCOUNTS`/`ANDROID_RPC_TX`/`APP_HANDLE` globals. A token arriving
  before the core initializes is parked in `PENDING_PUSH_TOKEN`. The only
  vendored-core edit (1.4.29) is the observability events below (core quilt
  op #13; dropped by the 2.63.0 re-vendor, restored 2026-10-10) — the push
  registration path itself is untouched upstream behavior.
- **Observability (1.4.29)** — the Diagnostics chat shows the whole chain:
  the shell emits `velta-push` when the distributor endpoint is applied, and
  the core (quilt op #13 in `imap.rs register_token`) emits `Info`/`Warning` events per transport — "push notifications
  registered" (relay accepted the token) vs "relay did not accept the push
  token". The rpc-core `Info`/`Warning` → diagnostic mapping surfaces both.
- **Relays modal "(U)" mark (#110)** — op #13's events name the relay
  (`Transport N (addr): …`, helper `velta_transport_addr`; list_transports
  carries no ids). `app/js/relay-push.js` parses them from onDiagnostic and
  caches per domain in localStorage `velta.relayPush`; the Relays modal marks
  a row `(U)` (title/aria-label "Supports UnifiedPush push notifications")
  only when the core confirmed SETMETADATA succeeded on a relay whose
  METADATA says supports_push. No probe, no guessing: desktop/PWA (no device
  token) and never-registered relays show no mark; a later rejection clears it.
  Does not prove the relay's notifier delivers, only that it took the token.
  Since 1.4.51 `background_fetch_once` mirrors its start/done lines to
  logcat (`println!` → RustStdoutStderr): a wake can run while the process
  is half-frozen by an OEM where the buffered velta.log may never flush —
  `adb logcat -s RustStdoutStderr:*` is the reliable trace (verified: two
  natural `BackgroundFetchJob` fires, fetch done in ~0.5 s each).
- **Scheduled-fetch fallback (#52 L3, `BackgroundFetchJob.kt`)** — a
  periodic (15 min, persisted) JobScheduler job that calls the same wake
  path (`BackgroundFetchJob` JNI `fetchBlocking` →
  `background_fetch_once(false)`), covering devices without a UnifiedPush distributor
  and OEM freezers that cut a backgrounded process's sockets — a job
  unfreezes the process for its duration (the official client delivers
  through the same pattern). `onStartJob` runs JNI `fetchBlocking` on a
  worker thread: it returns once the core's `background_fetch` resolved
  (after AccountsBackgroundFetchDone; 15 s core bound since 1.4.85, was 30 s; 55 s overall; skipped while the app is in the foreground — the live IO loop already fetches, and a fetch there restarted IO under a send) plus
  1.5 s for the poller to notify, then `jobFinished(reschedule=false)`.
  `onStopJob` calls JNI `stopFetch` (`Accounts::stop_background_fetch`),
  skips the late jobFinished and returns true (reschedule). Scheduled
  idempotently from `CoreService.sync`. A healthy selected + registered
  UnifiedPush (endpoint present and `last_push_ms` within six hours — an
  endpoint receipt alone never disarms the fallback) cancels the periodic job
  and stops the persistent `CoreService` once no push wake is in flight; one
  persisted one-shot job waits at the six-hour freshness boundary so stale
  push restores both fallbacks. Missing push or registration failure keeps
  the periodic path from the start.
- **Wake vs dead IDLE (#42/#25 P8, core quilt op #12)** — `Context::
  background_fetch` now bounds its `wait_for_work_done` at 10 s: if the
  post-interrupt fetch has not finished (a half-open IDLE socket read can
  block up to `net::TIMEOUT` = 60 s), it restarts IO so a push wake-up
  reconnects on fresh sockets instead of waiting out the stale one. Device
  evidence in #50: a backgrounded app sat 8.5 min silent because the OS
  cut the socket and nothing noticed until resume.
  NOTE: the 2.63.0 re-vendor dropped this (it was a hand edit, not a quilt
  op); v1.4.64 shipped without it. Restored as quilt op #12 on 2026-10-10.
- **Cold start without the activity (2026-10-26).** `VeltaApp`
  (Application) loads `velta_app.so` in every process and hands Rust the
  context (`VeltaCore.setContext`). Every background entry point —
  `CoreService.onStartCommand` (incl. the START_STICKY restart),
  `UnifiedPushService.onNewEndpoint/onMessage`, `BackgroundFetchJob`,
  `ScheduledAlarmReceiver` (alarm; boot/update also start CoreService when
  "Use background connection" is on) — calls `VeltaCore.ensureStarted`,
  i.e. JNI `startHeadless` (lib.rs): loads notify prefs from
  `dataDir/notify-prefs.json`, refuses ordinary fallback work when
  background connection is off, while explicitly selected UnifiedPush and
  scheduled-message wake paths may opt in, then `ensure_android_core`
  creates THE single core (`ANDROID_CORE`
  OnceLock: RpcState + runtime) and, when no MainActivity ran in this
  process (`ACTIVITY_LAUNCHED`), starts IO for all accounts itself. Like
  jsonrpc patch #21, it clones the contexts under a short read lock and starts
  them after releasing it, so an activity opening meanwhile can answer RPCs.
  Tauri setup calls the same `ensure_android_core`, so the UI reuses a core a
  service already started (`app.manage(state.clone())`, `APP_HANDLE` set);
  nothing in the core path needs an AppHandle any more (emits go through
  `ui_app()`/`Host::emit`, proxy/ws state through `crate::Host`). Push and
  alarm wake-ups wait up to 20 s for a still-initializing core
  (`android_core_tx`). The service notification says "Not syncing…" when
  the core did not start (or is not up 30 s later). Rust's state files
  live in `Context.getDataDir()` (Tauri app-local data), which Kotlin reads
  via `AppFiles.read` (dataDir, then filesDir). Init order: proxy keeper boot,
  WS transport `boot_now` (awaited), `proxy::reapply_proxy`, THEN the
  request channel is published (the page cannot start_io earlier) and a
  headless start_io runs. Health checks every minute restart a proxy whose
  local listener stopped answering (the shared proxy keeper and
  `ws_transport` health checks).
- ** ceilings:** (1) A headless start ignores the page's "sync only the
  active account" (localStorage) and starts every account. (2) The VAPID
  key is `BuildConfig.VAPID_KEY` from Gradle `veltaVapidKey` /
  `VELTA_VAPID_KEY` (`app/build.gradle.kts`, #203) — default is the
  upstream chatmail notifier key; a self-hosted relay with its own
  notifier keypair passes `-PveltaVapidKey=...` at APK build. (3) The
  relay must run a chatmail version whose notifier understands `webpush:`
  tokens (verify per deployment).
- **Settings → Push notifications (#140)** — Android-only native
  `<details class="drawer-details" data-push-section>` in the drawer
  (`app/js/push-settings.js`, filled on every `toggle` open). Shell
  commands `push_status` (JSON: distributors+labels, saved, optedOut,
  lastPush ms, registration ok|failed|none + registrationError — #204,
  savedExempt = distributor battery-exempt, backgroundRestricted = API 28+
  `ActivityManager.isBackgroundRestricted`; `pushHealthWarning` shows a fix
  button → `open_background_settings`)
  / `push_select{package}` / `push_off` (push.rs) call
  `UnifiedPushBridge.kt` via the cached-class JNI pattern. Prefs file
  `velta_push`: `opted_out` (explicit Off — `maybeRegister` returns early,
  never auto-registers over it; picking a distributor clears it) and
  `last_push_ms` / `last_endpoint_ms` written by `UnifiedPushService`.
  Auto-register still covers single/default distributor when the user never
  chose. Relay line reuses the relay-push.js `velta.relayPush` cache, so it
  stays "not confirmed" until a push app registered once. Gotcha: the drawer
  is rebuilt (rebuildDrawer) — the section re-wires itself per build, keep
  state in the shell, not in the DOM.
- Test with at least two distributors (ntfy + a second one) per the
  UnifiedPush developer guidance.

---

