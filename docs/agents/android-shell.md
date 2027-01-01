# Android shell — agent notes

Extracted from AGENTS.md. The Android-side specifics of the Tauri shell:
in-app browser chain, background sync, keyboard/IME handling, text zoom and
on-device diagnosis.

## In-app browser chain (1.4.1 → 1.4.16)

`openInAppBrowser(url)` invokes `open_in_app_browser` (JNI →
`org.velta.InAppBrowser`). The chain, in order:

1. **Chrome Custom Tab** — the normal path. Launched from the ACTIVITY
   (`InAppBrowser.attach`): launching from the application context crashed
   with AndroidRuntimeException (modern androidx no longer adds
   FLAG_ACTIVITY_NEW_TASK for non-Activity contexts). Provider selection
   (1.4.16): the user's DEFAULT browser wins when it offers the
   CustomTabsService; else the first visible service provider; else
   `CustomTabsClient.getPackageName(CT_CANDIDATES)`. Earlier versions
   picked any provider by PackageManager order, which sent links to Chrome
   Dev while Edge was default. A bare CustomTabsIntent resolves like
   ACTION_VIEW, so devices whose default browser has no Custom Tabs
   support (vivo.browser) opened a full browser task — hence the explicit
   provider. KEEP: the `<queries>` block needs BOTH the
   CustomTabsService intent and ACTION_VIEW/https — package visibility
   hides the providers and the default browser on API 30+ otherwise.
   The `VeltaIAB` log tag carries `provider=… default=…` diagnosis lines.
2. **Default browser** — `InAppBrowser.kt` catches the launch failure
   (`launchUrl` does not fall back on its own) and re-launches via plain
   ACTION_VIEW + FLAG_ACTIVITY_NEW_TASK.
3. **Native second-WebView overlay** (`openWebView` via the
   `open_webview_browser` command): a fullscreen `android.webkit.WebView`
   over the activity (bar: host + open-external + close; BACK handled by an
   OnBackPressedCallback registered AFTER wry's so it wins while open —
   see `MainActivity.attach`; JS + domStorage on, file/content access off,
   no bridges). A top-level browsing context ignores X-Frame-Options;
   plain-http renders because the network security config permits
   cleartext app-wide (1.4.13; the SPA never top-level-navigates and the
   CSP blocks plain-http subresources, so the shell's own cleartext stays
   the loopback media server).
4. **System browser** (unreleased v1.5.15) — `plugin:opener|open_url`,
   then `window.open`. The JS iframe overlay that used to be the last
   resort is removed: many sites refused framing, and the PWA already
   opens links in a new window. Outside Tauri (`openInAppBrowser` in a
   browser or installed PWA, any OS including Android Chrome)
   `window.open(url, "_blank", "noopener")` is the only path. Only
   http(s) URLs are opened.

JNI gotcha: `find_class` for app classes is unreliable from Rust worker
threads attached via `attach_current_thread` (boot classloader context), so
`org.velta.InAppBrowser` is resolved once and cached as a global ref in
`setApplicationContext`. System classes work from anywhere. Desktop keeps
its system-browser convention — `open_in_app_browser` is
`#[cfg(target_os = "android")]` and errors elsewhere.

## Background sync

`CoreService` is the periodic fallback's `remoteMessaging` foreground
service. `CoreService.sync` starts it only when "Use background connection"
is on and UnifiedPush is missing, failed, or stale; healthy push uses neither
the persistent service nor the periodic job. Its persistent notification is tappable (#82):
a MAIN/LAUNCHER `PendingIntent` (immutable) aimed at the `singleTask`
`MainActivity`, with no data or extras so the `velta://chat` deep-link path of
message notifications (#20) is never entered (pinned by
tests/android-core-service-notification.test.mjs). Rust's
`start_bg_event_poller` (lib.rs) is the single reader of
`get_next_event_batch` (ids prefixed `bg-ev-`, routed via
`RpcState.bg_pending`). The WebView does not run a competing long-poll on
Android. The poller stays active with the UI up and routes visible batches
to the WebView as `velta_core_events`; while the UI is hidden it posts
native notifications for IncomingMsg events. The frontend reports page
visibility via `set_ui_visible`, and `MainActivity.onStart/onStop` supplies
an activity flag because Home can leave `document.hidden` false while
freezing the WebView. The listener-ready handshake prevents forwarding
before the page subscription exists. The page does not post its own Android
notification.

`onStart` calls `maybe_network` and emits `velta-foreground` so the page
refetches. `CoreService` has no wake lock. Its default-network callback calls
the JNI `networkAvailable(available)` bridge; there is no
`maybe_network_lost` method. A background `maybe_network` kick runs every
600 seconds (10 minutes), while the UI is hidden and recent UnifiedPush
traffic has not made the nudge redundant, to interrupt a half-open IDLE.
The network callback and reconnect kicker run only in fallback mode; healthy
push does not duplicate those checks. A one-shot job watches the six-hour
push-freshness deadline, then restores periodic fallback when delivery goes
stale. The page asks for the battery-optimization exemption once and
remembers the answer because Doze can still suspend networking. Pure-JVM
`gen/android/app/src/test` unit tests (`BackgroundPolicyTest`,
`P2pMulticastLockLifecycleTest`) run in CI via `tests.yml`
`tauri-android-unit` (`tools/run-tauri-android-unit-tests.sh`, kotlinc +
JUnit 4; required `javascript-and-browser` gate needs it).

Notification titles: `bg_notify_incoming` defaults the title to "Velta" and
replaces it with the chat name via `get_basic_chat_info` — the RPC surface
has NO `get_chat` method, and a wrong method name fails silently
(`if let Ok`), leaving every push titled "Velta" (1.4.2 regression, fixed
1.4.3).

## Keyboard vs chat header (1.4.17)

With `enableEdgeToEdge()`, API 30+ ignores `adjustResize` — the system
PANNED the window when the soft keyboard opened and the chat header ended
up above the screen. KEEP all three parts of the fix:

- `android:windowSoftInputMode="adjustResize"` on `.MainActivity`
  (AndroidManifest.xml);
- the IME-insets listener in `MainActivity.onCreate` applying
  `ime().bottom` as content-view bottom padding while the keyboard is
  visible (closed-keyboard spacing stays with the page's
  `env(safe-area-inset-bottom)`);
- `interactive-widget=resizes-content` in the index.html viewport meta so
  the page's layout viewport resizes with the WebView.

## Mobile chat gestures (#35)

Phone only. The gestures run when the page is the overlay chat column
(`max-width: 720px`) and the pointer is not `(hover: hover) and (pointer: fine)`.
A wide window, and a narrow window with a mouse, keep the desktop layout
and do not swipe.

- Swipe right on a `.bubble` translates that bubble up to 64px. Releasing
  past 48px calls `_setReply`. Skipped when the chat is read-only, while
  messages are selected, and during Select text. Translate the bubble, not
  the row: the day chip, unread line, and read marker ride in the row.
- Swipe left on `#history-scroll` translates `#main` with the finger.
  Releasing past 72px, or 28% of the column width, calls `onBack`
  (`closeChat`, the same path as the header back button). `.swipe-back` on
  `.app` shows the sidebar while `.chat-open` would keep it
  `visibility: hidden`.
- A vertical move wins and stays a scroll. A video poster (no `controls`)
  starts both swipes (#139). The click the WebView still fires on finger-up
  does not open the lightbox. A `<video controls>` still opts out so its
  scrubber keeps the finger. An invite card starts both swipes (#87). The
  click that follows does not join, copy, or open the card. A Velta Dash
  card starts both swipes too (the poster and the card actions are
  buttons); the click that follows does not open or act. Other buttons
  still opt out.
- Reply-right and back-left do not
  run on the same finger (`_replySwipe` / `_backSwipe`). Any `touchmove`
  still cancels the long-press timer.
- `close()` cancels a back drag. A committed swipe parks `#main` at
  `translateX(100%)` with no transition before `.chat-open` drops, then
  clears that inline transform on the next frame. Clearing it in the same
  turn makes the .22s close slide run from `-100%` across the list.
- In that mobile layout `#history-scroll` is `overflow-x: hidden`, so the
  bubble slide does not scroll the history sideways.
- The close path must not leave a parked column behind (#86: a local chat's
  teardown threw, `.chat-open` stayed and the screen went blank). The swipe
  handler wraps `onBack` in try/catch and clears the inline transform if it
  failed; `closeChatUI` wraps `chatView.close()` in try/catch so the UI
  teardown always runs; `_typingStop` ignores a `TypingSender.stop()` error.

Pinned by `tests/chat-msg-update-hardening.test.mjs`. The same contract is
in AGENTS.md under "Mobile swipes (#35)".

## Touch text selection (#121)

Long-press on a bubble opens the message menu and does not start native
text selection. Select text on that menu turns selection on for that
bubble. The row's `selectstart` listener calls `preventDefault` until
then, and `-webkit-touch-callout: none` is set on `.bubble` for a coarse
pointer. A fine pointer still selects with the mouse. The link rule on
`.msg-text a` stays drag-only: do not add `user-select` there.

## Text zoom

`MainActivity` pins the WebView's `textZoom = 100` (bounded retry until the
Tauri runtime creates the WebView) — the system font scale otherwise
applies text-only zoom that inflates text out of the px-sized boxes.
Scaling is owned by the app: drawer → Interface scale (CSS zoom, see
AGENTS.md §11).

## On-device diagnosis

All core/transport diagnostics are mirrored into `velta.log` (via
`js_log`) — pull over adb with
`adb shell run-as org.velta cat /data/data/org.velta/logs/velta.log`,
which requires `android:debuggable="true"` in the AndroidManifest
(diagnosis-only ceiling — strip from release builds). Scoped storage hides
`/sdcard/Android/data/org.velta` on Android 13+; Vivo also requires the
"Install via USB" developer toggle for `adb install`.

The Diagnostics chat's **DevTools** switch, which flipped
`WebView.setWebContentsDebuggingEnabled` for `chrome://inspect` over USB,
is removed and archived in `archive/devtools/` (with `set_devtools` and
`org/velta/DevTools.kt`, including the main-looper hop that fixed issue
#12).

## Desktop (Windows) shell debugging

Start the app with
`WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9223`, then
drive the page over CDP (`/json/list` → WebSocket → `Runtime.evaluate`).
Synthetic OS clicks are unusable: a fullscreen topmost key-remapper overlay
swallows them, foreground locks block `SetForegroundWindow`, and
PrintWindow/DPI coordinate mismatches make blind clicking a lottery.
Helper scripts in the parent workspace `tools/`:
`shot-velta-window.ps1` (PrintWindow capture, DPI-aware),
`focus-velta.ps1` (raise + topmost), `click-at.ps1`, `who-is-at.ps1`
(which window owns a screen point).


## Share sheet for the QR screen (#37)

The Android WebView has no Web Share API, so "Share a link" on the QR screen
calls the shell command `share_text(text, title)` (lib.rs). It follows the
`get_battery_status` pattern: `Share` is cached as a JNI global ref in
`Java_org_velta_MainActivity_setApplicationContext`, then `Share.text(context,
text, title)` (Share.kt) starts an `ACTION_SEND` `text/plain` chooser with
`FLAG_ACTIVITY_NEW_TASK` (the stored context is the application context). It
returns false when no app can handle it, which becomes an error toast. Elsewhere
the page uses `navigator.share` when it exists and hides the button otherwise
(`app/js/qr-actions.js`). Like the rest of the Kotlin here it has no local
compile check - CI is the gate.

## Share into Velta (#97)

Outbound "Share a link" (#37, above) is a different path. This one is Velta
as the destination.

The share sheet lists Velta because `MainActivity` has one `ACTION_SEND`
filter and one `ACTION_SEND_MULTIPLE` filter (`AndroidManifest.xml`), each
with `DEFAULT` and mime types that OR: `text/plain`, `text/*`, `image/*`,
`video/*`, `audio/*`, `application/*`, `*/*`. Kotlin only adds the replay guard below;
`onNewIntent` already reaches `Rust.onNewIntent`. tao turns those intents
into `RunEvent::Opened` (plain text → `data:text/plain,…`, a text URL →
that https URL, files → `content://` or `file://`). `run()` appends every
URL to `OPENED_URLS` and emits `deeplink` as a wake-up. The page listens
first, then drains with `take_opened_urls`, so a burst during boot is not
lost and several photos are one picker. A desktop `deep-link://new-url` is not
in the queue: the plugin emits the URL and the page routes that payload.
Notification taps use the same queue (Android `Opened`, Windows toast
`on_activated`); a toast tap that only emits the URL does not open the chat.

`app/js/share-in.js` classifies the payload. `data:text/plain` is share
text. `content://`, `file://`, a Windows path, a UNC path, or an absolute
`/` path is a file. `velta://`, `dcaccount:`, `dclogin:`, `dcbackup:` and `openpgp4fpr:` are
not shares. `velta://diagnostics?show=error&copy=1` is one of those:
the Android intent host is `diagnostics` (next to `proxy` and `ws`). It
opens the local diagnostics chat and, with `copy=1`, copies the shown
lines. It does not switch profiles and carries no install token.
`handleDeeplinkFromUrl` returns true when it consumed a chat,
tunnel, backup, invite, or diagnostics link (a chat link with a bad token still counts); other
https, and any other scheme tao passed through because the text parsed as a
URL ("Re: x"), becomes share text.

Shares go through `createShareInbox` (`share-in.js`): boot drains the queue
after the chat list loaded and calls `shareInbox.ready()` last, so a
cold-start share is held, then each burst gets one picker, never two at
once. `visibilitychange` and `velta-foreground` drain again (a wake-up
emitted while the WebView was frozen is not lost; the shell keeps the URLs).
`offerShareNow` waits for a running profile switch, takes the full chat
list (fetching it when `state.chats` is only the diagnostics row or the
list search narrowed it), and opens "Share to…" (`buildSharePicker`: search
field, a chip per profile when there are several, chat rows that are not
`deaddrop`, `device`, or `readOnly`, p2p included; "No chat to share to.").
A profile chip switches and re-opens the picker on that profile. The
picked chat is opened and `ChatView.receiveShare` takes over: text only →
composer (appended to a draft); one jpg/png/gif/webp/bmp or video → the
attachment strip with the text as caption (the user taps Send). An https
link that arrives with a favicon-named file, or a square image of at most
256 px, drops that icon and keeps the link (`shareDropsLinkIcon`, 644e3cfe).
A real photo shared with a link still attaches. A document
or several files → sent at once (one file: text is the caption; several:
text first, then each file), "Sent to …" toast. `content://` is copied with
`resolve_content_uri`; a desktop path gets `allow_picked_path` and is
copied to uploads (`resolveAttachmentPath`), as the file picker does.

Root cause of "chat list not showing" (v1.4.64): `pickShareChat` built a
`velta-chat-item` per chat but never appended it, so the sheet was always
empty. `tests/share-flow.test.mjs` runs the real app.js block and asserts
the rows. `MainActivity.onCreate` also swaps a replayed SEND (launched from
Recents, or restored state) for `ACTION_MAIN` before `super.onCreate`, or
tao would offer the old share again.

Windows 11's Share flyout only lists packaged apps. Velta is unpackaged, so
`setup()` writes `%APPDATA%\Microsoft\Windows\SendTo\Velta.lnk` (target =
current exe, no `%1`). It is recreated only when that file does not contain
the exe path as UTF-16LE. Do not put anything else in Send to: each file
there is a menu entry. Send to passes paths as argv. A cold start queues
them in `set_initial_deeplink_from_env`. A warm start queues them in the
single-instance callback and leaves scheme URLs to the deep-link plugin,
which is the only `velta://` path. The same picker sends the file.

Skipped: Direct Share / ChooserTargetService, mailto, a separate
ShareActivity, and an MSIX share target. The Windows 11 Share flyout needs
package identity: a full MSIX, or a signed sparse package registered by the
installer (`uap:ShareTarget` + `AllowExternalContent`) whose activation the
exe would then read through WinRT `ShareOperation`. That is installer and
signing work, not a shell tweak; Send to covers files meanwhile. tao drops
`EXTRA_TEXT` unless the intent type is exactly `text/plain`, and with a file
share the text extra is ignored. Pinned by `tests/share-in.test.mjs`,
`tests/share-flow.test.mjs`, `tests/share-receive.test.mjs` and
`cargo test --lib opened_args_tests`. The manifest has no local compile
check; CI gradle is the gate.

## Notification preferences bridge (v1.4.54)

The drawer's nine notification switches push the full set to the shell via
`set_notify_prefs` (see AGENTS drawer contract). Shell side: `NotifyPrefs`
struct persisted to `notify-prefs.json` in app local data, plus a copy in
`filesDir` that the Kotlin layer reads directly:

- `bg_notify_incoming` gates on enabled / mentions_only ("Replies only")
  / show_content / system_new_msgs.
- `BackgroundFetchJob` owns only the periodic fallback and is disabled with
  `use_bg_connection`. An explicit, configured UnifiedPush wake bypasses
  that preference; scheduled-message alarms use the same independent path.
- Since 1.4.85 (#175) a scheduled/push fetch is skipped while the app is
  in the foreground (the live IO loop already fetches; a fetch there could
  restart IO under a send and block chat switching), and the core's
  `background_fetch` bound is 15 s (was 30 s).
- On resume, `setActivityForeground` cancels any hidden `background_fetch`
  **before** `maybe_network` and `velta-foreground`, so chat RPCs do not
  wait behind a stale socket. Headless core startup clones account
  contexts under a short read lock and starts IO after releasing it.
- `Notifications.kt` picks the channel id from vibration/sound prefs
  (Android freezes channel settings; id-switch = fresh channel).

WARNING: Kotlin changes here have no local compile check — the CI gradle
build is the only gate (a missing `CHANNEL_ID_QUIET` const broke the first
v1.4.54 android job while the local Rust build stayed green).

## Push notifications settings (#140)

Drawer → Settings → **Push notifications** (Android only, `<details>`):
state line ("Using ntfy" / "Off" / "No push app installed — using periodic
background checks"), radio picker of all `UnifiedPush.getDistributors`
(app labels) + Off, relay push support (relay-push.js cache), last push
time, and a "Get a push app (ntfy)" link when none is installed. JS:
`app/js/push-settings.js`; shell: `push_status`/`push_select`/`push_off`
(push.rs) → `UnifiedPushBridge.kt` (`status()` includes registration
ok|failed|none + registrationError, #204); explicit Off persisted in prefs
`velta_push/opted_out` and honoured by `UnifiedPushService.maybeRegister`.
VAPID public key is `BuildConfig.VAPID_KEY` from Gradle `veltaVapidKey` /
`VELTA_VAPID_KEY` (#203). See AGENTS.md §9.4.

## Lock overlay (VeltaLock)

`showLock(activity, allowPinFallback)` paints the dark lock overlay.
**Unlock with biometrics** stays on screen and retries: `reAuth` when the
core is running, `requestUnlock` (DEK unwrap) when it is keyless. **Use
PIN** is offered on both screens when the Velta PIN is on. Cold start
(`allowPinFallback && pinOn`): the WebView behind is the real PIN gate.
Auto-lock verifies in place via `VeltaCore.verifyAppLockPin` (no DEK
handover; shared backoff with the cold-start wrap) and never
`hideLock()`s. Pinned by `tests/android-lock-screen-design.test.mjs` and
`tests/privacy-security.test.mjs`.

---

## Notifications and share-in detail (from root AGENTS §4.4)

Moved verbatim from root AGENTS.md on 2026-12-28 during the AGENTS budget restructure (relative links adjusted for docs/agents/). Stale 'no Web Push yet' sentence updated to shipped Web Push (marked).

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
Grouping: message cards set group `velta-msg.<accountId>` and
`GROUP_ALERT_CHILDREN`, and `show` posts a silent per-account summary
(`setGroupSummary(true)`, tag `velta-msg.<accountId>`, id 30000) so the shade
bundles them (KMP #906 parity; #433 set the group but posted no summary, so
the cards stayed unbundled). Each card's `deleteIntent`
(`MessageGroupDismissReceiver`) and `MainActivity.onResume` call
`Notifications.dropEmptySummaries`, which cancels a summary whose group has
no chat card left. `CoreService`'s ongoing sync card uses its own group `velta-sync`
and `setGroupSummary(true)` so the message bundle never adopts the sync card
into/onto the chat bundle (KMP #905 parity).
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
Web Push for browser PWA IS shipped on master (`app/js/web-push.js`, `VAPID_KEY`, README "Web Push (browser PWA)", `web-push.md` — corrected 2026-12-28; stale "no Web Push yet" sentence replaced). Android push wake background architecture: `web-push.md`.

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

---

## Tauri RPC bridge and background sync runtime (verbatim from root AGENTS §9.2)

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
  the drawer keeps the same link under "Force background connection", plus
  "Open phone's background settings" (`open_background_settings` →
  `Battery.openSettings`: maker auto-start / background-power screens from
  `BackgroundPolicy.oemBackgroundSettings` — vivo/iQOO first — else Velta's
  app details; `package:"self"` = Velta's app details, another package =
  that app's details).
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

---

## In-app browser (verbatim from root AGENTS §5.5, moved 2026-12-28)

### 5.5 In-app browser (Android)

Message links open without leaving the app: Custom Tab (the user's default
browser first, then any visible CustomTabsService provider) → native
second-WebView overlay → system browser
(opener plugin, then `window.open`). The PWA (no `__TAURI__`, Android Chrome
included) opens http(s) links in a new window; the JS iframe overlay is
removed (unreleased v1.5.15, Refs #830). The full chain, its JNI and
launch-context gotchas and the `<queries>` requirements are documented in
docs/agents/android-shell.md.
