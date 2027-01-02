# VENDORISSUES.MD — vendored-code issues and upstream candidates

Issues we found in third-party code that Velta vendors or depends on. Each
entry records the evidence, the local workaround, and what an upstream fix
(or pull request) would look like. If you upgrade a vendored file, re-check
every entry marked "patched locally" — our patches are not carried upstream
and will be silently lost if the file is replaced.

---

## virtual-scroller (vendored `app/vendor/virtual-scroller.js`)

Upstream: catamphetamine/virtual-scroller (`virtual-scroller-dom` build,
minified UMD, no inline version — check `git log` for the vendoring date).

### 1. Layout math mixes coordinate spaces under CSS `zoom` (blank lists)

**Status: patched locally (the `__vsZoom` block at the top of the vendored
file) — re-apply when re-vendoring.**

`getBoundingClientRect()` returns zoom-scaled (visual) pixels, while
`scrollTop` / `offsetHeight` / `clientHeight` and the CSS pixel values the
scroller writes into its spacer paddings are unscaled (local) pixels. The
scroller measures item heights with the former and computes the visible
window with the latter, so inside a `zoom`ed subtree every layout pass mixes
two units. Observed with Velta's interface scale (CSS zoom on `<html>`):

- `paddingTop`/`paddingBottom` computed from rect heights render
  double-zoomed (rect px applied as CSS px inside the zoomed subtree again).
- Scrolling to the bottom of a deep history can land the viewport entirely
  inside the inflated bottom spacer — the chat renders blank (reproduced on
  Android at Interface scale ≠ Normal, and on desktop Chrome with a long
  mock history).
- Spurious `[virtual-scroller] Item index N height changed unexpectedly: it
  was X, but now it is Y` warnings whenever the zoom factor changes between
  measurements of the same row.

**Evidence:** `vendor/virtual-scroller.js` — `getNthRenderedItemTopOffset`,
`getNthRenderedItemHeight`, `ItemsContainer.getHeight` and
`getItemsContainerTopOffset` all read `getBoundingClientRect()`, while
`ScrollableContainer.getHeight` uses `offsetHeight` and
`ScrollableContainer.getVisibleAreaBounds` uses `scrollTop + getHeight()`.
Minimal repro: render a list taller than one viewport inside
`<div style="zoom: 1.15">`, scroll to the bottom, observe the viewport land
in the bottom padding.

**Local fix:** the vendored file defines `__vsZoom()` (computed `zoom` of
`document.documentElement`, defaulting to 1) and divides the four
rect-derived measurements by it, so all layout math runs in local pixels.
Upstream fix sketch: same normalization (read `getComputedStyle(root).zoom`),
or measure items with `offsetTop`/`offsetHeight` chains so rect values are
never involved.

### 2. `ignoreScrollEvents` never suppresses anything (race, minor)

**Status: report-only. No local workaround needed so far.**

`Scroll.scrollToY` sets `this.ignoreScrollEvents = !0`, performs the
programmatic scroll, and resets the flag to `undefined` — synchronously:

```js
{key:"scrollToY",value:function(e){this.ignoreScrollEvents=!0,
 this.scrollableContainer.scrollToY(e),this.ignoreScrollEvents=void 0}}
```

Scroll events dispatch asynchronously, so by the time `onScrollListener`
checks `!n.ignoreScrollEvents` the flag is already cleared: the guard is
dead code, and every programmatic scroll (initial position, prepend
corrections) is handled as if the user had scrolled. Mostly harmless — the
"scrolled far away → re-layout" path even papers over issue 1 in short
lists — but it makes scroll-position restoration unpredictable and looks
like an unintended async-ordering bug. Upstream fix: reset the flag from the
scroll listener (one-shot) instead of synchronously, or compare
`getScrollY()` against the requested value.

### 18. A viewport past the last measured row paints item 0 (blank history)

**Status: patched locally — re-apply when re-vendoring.**

When the height walk finishes and no measured row meets the viewport
(scroll resting in the estimated bottom spacer, or clamped into the
padding while a full rerender has detached the rows), stock
`getShownItemIndexes` returns null. The caller then paints only item 0
and warns `The list is supposed to be visible but no visible item has
been found`. Scroll stays at the bottom, so the screen is empty padding.
Sending a message does this: `setItems` rebuilds the rows, and one smooth
scroll to `scrollHeight` can stop in that spacer.

Prerender margin is one viewport (`getPrerenderMarginRatio` is hardcoded
to 1). Rows that end exactly where the viewport starts still count as
found, so the tail is rendered above the fold and nothing pins scroll
onto it.

**Local fix** in `getShownItemIndexes` / the layout pass:

- A hit whose top is at or below the visible bottom, or a finished walk
  with nothing on screen, returns a tail window through the last item
  with `snapToEnd`.
- After the last-item walk, if the shown window's bottom is at or above
  the visible top (`getBeforeItemsHeight(last + 1) - verticalSpacing <=
  visible.top`), return that same tail window and `snapToEnd`. A window
  that still intersects the viewport is left alone, and an unmeasured
  batch returns before this check.
- Layout calls `scrollToY(1e9)` after `updateState` when `snapToEnd` is
  set. The browser clamps that to the real end.

**Caller side** (not inside the vendored file): a near-bottom send calls
`_scrollBottomSettling()` rather than one smooth `_scrollBottom()`.
`onMsgUpdated` calls `onItemHeightDidChange` after `replaceWith`, because
the scroller measures the current list child. Notifying before the swap
keeps the old height; the next scroll then redoes layout. The same notify
follows a link-preview image, a group-call card swap, and the audio
failure box. Tests: `tests/virtual-scroller-tail.test.mjs`,
`tests/chat-msg-update-hardening.test.mjs`.

### 32. `setItems` rerenders the DOM list from scratch whenever the items array reference changes

**Status: fixed upstream in 1.16.5 and vendored 2026-12-07. Velta's old
`__vsKeyed` block is removed; callers provide `updateItemElement` with the
item-identity contract. The remaining zoom/tail/debug-log patches still
re-apply after vendor upgrades.**

The DOM adapter decides between an incremental DOM diff and a full
teardown with a reference check: `prevState.items === state.items`. Any
`setItems()` with a newly allocated array — which is every incremental
update in chat-view: `_prependHistory` (older page), `_loadNewer`,
arrival batches, tail refetches — takes the `Rerender the list from
scratch` branch: it unmounts every visible row and re-appends them.
`_renderItem`'s row cache hides the HTML rebuild, but the
detach/reattach still fires `disconnectedCallback` /
`connectedCallback` on every custom element inside rows (avatars
re-resolve fingerprints, media re-binds) and forces full subtree
style/layout recalc per row — the "whole message tree re-renders on
every incremental addition" profile.

Upstream fix sketch: reconcile by `getItemId` (keep nodes whose id still
occupies the same slot, reuse the rest by id, unmount only out-of-window
keys, skip `insertBefore` for nodes already in position — it detaches
first even when the position is unchanged).

**ACCEPTED UPSTREAM** — catamphetamine/virtual-scroller#24 merged
2026-12-03 (`f526c409`) and shipped in npm `1.16.5` (published minutes
after the merge). The maintainer rewrote the implementation in their own
shape (`_getItemId` and `_updateItemElement` captured on the instance,
with an update-or-create split instead of our keyed-map walk). Velta
passes `updateItemElement` that reuses the node only for the same item
object; changed objects render a replacement. The element-identity
budgets in `tests/virtual-scroller-keyed.test.mjs` guard both paths.
The 1.16.5 npm bundle also contains temporary keyed-path `console.log`
calls; the vendored copy removes that four-call debug block.

**Local fix** (`__vsKeyed`): when `getItemId` is present, the previous
window is non-empty and every current child maps 1:1 to a previous item
key (no key collisions, `childNodes.length === prevWindow.length`), the
render reconciles keyed: unmount out-of-window keys, then walk the new
window top→bottom keeping/moving/reusing nodes and rendering only
genuinely new keys; a same-key-different-object swap replaces that one
node. Anything ambiguous (missing id, duplicate key, desynced child
count) falls back to the stock path. chat-view also passes
`initialScrollPosition` (1e9, vendor's own `snapToEnd` idiom — the DOM
clamps) for bottom opens so the first mount renders the tail window
instead of mounting window 0 and dragging the settling pin down over it.
Tests: `tests/virtual-scroller-keyed.test.mjs`,
`tests/virtual-scroller-tail.test.mjs`.

---

## elena (vendored `app/vendor/elena.js`, @elenajs/core 1.0.1)

**REMOVED 2026-12-04:** `app/vendor/elena.js` is deleted; `components.js`
now uses a small local base class (`VeltaElement`) with full-innerHTML
renders and no template diffing. Entries #3, #8 and #9 below are moot —
kept for history.

### 3. A `null` prop default makes attribute values go through `JSON.parse`

**Status: worked around by convention (never declare a prop default as
`null` — see AGENTS.md §11). Upstream PR is a two-line fix.**

Elena decides how to coerce an attribute by `typeof` of the declared prop
default. `typeof null === "object"`, so a prop declared with a `null`
default routes every attribute value through the `JSON.parse` branch —
plain string attributes then log `Invalid JSON: …` warnings and coerce to
junk. Hit in practice with `VeltaAvatar`'s `addr` field (fixed by
declaring a string default; AGENTS.md §11 records the rule).

**Evidence:** `elena.js` attribute coercion —

```js
case"object":case"array":if(!s)return s;try{return JSON.parse(s)}catch{…}
```

— the switch is driven by the default's `typeof`. Upstream fix: guard with
`value !== null && typeof value === "object"` (and ideally treat
unparseable strings as the raw string rather than warning).

### 8. Re-render diff deletes the hydrated children of nested custom elements

**Status: worked around locally (the "self-heal" block in
`VeltaAvatar.connectedCallback`, `app/js/components.js:33` — re-check on
any elena re-vendor).**

Elena's re-render path re-parses the template string via `innerHTML` and
diffs the parsed children against the live tree. A custom element inside a
parsed template is bare (unhydrated — its connectedCallback has not run), so
the diff pass sees the live component's rendered children as extra nodes and
deletes them, leaving the element connected but empty. Triggered by
Velta's chat-list pattern: `<velta-chat-item>` / `<velta-chat-head>`
templates contain nested `<velta-avatar>` elements, so every re-render of a
row can strip its avatar. The self-heal block detects
`childElementCount === 0` and deletes Elena's render caches (`this.D`,
`this.F`) to force a full first-render on the next pass.

**Evidence:** `elena.js` re-render —

```js
…i=e.L.reduce(…).replace(/>\s+</g,"><").trim(),r=S();r.innerHTML=i,w(t,r.content.childNodes)…
```

— `w()` walks the freshly parsed (bare) clone against the live tree. Any
future Elena component nested inside another Elena component's `html`
template hits the same deletion. Upstream fix: make the diff hydrate-aware —
skip custom-element subtrees the template did not render itself, or
re-create and wait for hydration instead of pruning their children.

### 9. A prop with no declared default warns once per instance on every render

**Status: worked around by convention (declare a default for every prop —
extends the AGENTS.md §11 rules). Trivial upstream fix.**

A prop absent from the declared defaults (or without a literal default)
makes Elena log a warning on every render of every instance. In list
components that are re-created per render (`velta-avatar` in chat-list rows)
this is warning spam, not a signal. Observed with `VeltaAvatar`'s `addr`
(comment at `app/js/components.js:22`).

**Evidence:** `elena.js` render path warns when a prop value is `undefined`
against the expected-defaults table, once per instance per pass. Upstream
fix: warn once per class (module-level `Set` of warned tags/props), and skip
the warning when the caller supplied the attribute — an undeclared default
is then a non-event, not an error.

---

## wry / Tauri (framework, not vendored)

### 4. Tauri init scripts throw inside opaque-origin frames

**Status: worked around (`webxdc_serve` stubs `window.__TAURI_INTERNALS__`
into the served index.html — see lib.rs).**

Tauri's own core+plugin init scripts run in every frame, including
opaque-origin sandboxed iframes where `window.__TAURI_INTERNALS__` setup
didn't happen, producing
`Cannot read properties of undefined (reading 'plugins')` console noise
(webxdc mini-app frames). Details and the workaround are in AGENTS.md §11.
Upstream fix: skip (or guard) init scripts when `origin` is opaque.

### 5. Android WebView drops `target="_blank"` links

**Status: worked around (chat-view routes message links through
`plugin:opener|open_url` on Android).** Known wry limitation; filing an
upstream issue mainly helps tracking — a `setSupportMultipleWindows`
escape hatch would be the ask.

### 6. WebView2 media requests bypass custom-protocol interception

**Status: worked around (`app/js/media.js` keeps the loopback HTTP media
server running as the fallback path).** Chromium/WebView2: an `<img>` boot
probe proves custom protocols work, but media elements bypass the
interception for the same scheme — so media can never ride the
`blobfile:` protocol even when images can. Upstream (Chromium) issue; the
probe/fallback ladder in `media.js` documents the behavior.

---

## jsQR (vendored `app/vendor/jsQR.js`)

No issues found; vendored as a fallback for Android WebViews that ship no
`BarcodeDetector` (or one whose `detect()` hangs — see `qr-scan.js`).

The file is the upstream webpack dist build minified with
`esbuild --minify --target=es2015` (257 KB -> 131 KB, ~46 KB gzipped). Re-minify
the same way when updating; verified by decoding generated QR codes.

---

## Delta Chat core (vendored `core/`, upstream chatmail/core)

Re-vendor note: every Velta core change is an op in the quilt
`tools/apply-core-patches.py` (live: #10 -> velta#163, #11 -> velta#164, #12 -> velta#165, #13 -> velta#166, #14 -> velta#167, #15 -> velta#168; #16 extends #15, #17 -> velta#175, #18 -> velta#176; retired: #7) and
re-applies mechanically — `apply`, then `verify` and `tree-check --fetch`
must pass (COREUPDATE.md §0; CI `core-patches.yml` enforces both). Hand
edits to `core/` that are not quilt ops are lost on re-vendor — exactly how
#12 and #13 silently vanished in the 2.63.0 re-vendor (2aac743, v1.4.64).

### Upstream status (assessed 2026-10-29)

None of the core patches are implemented upstream, and the trackers
(#163–168, #175, #176) have no upstream comments. The one proposal that got
a real conversation — per-transport server metadata (#15/#16), filed as
upstream issue chatmail/core#8857 — was **closed**: hpk42 stated the
upstream trajectory for multi-relay is "fully automatic, where core
determines to replace failing relays, adds new relays", with API exposure
gated on Delta Chat's UX lead; link2xt doubted exposing that metadata level
but acknowledged a need for structured JSON connectivity output (Parla, the
GTK client, currently parses Velta's connectivity HTML reports). Velta's
upstream PRs — core #8182 (Iroh 1.0) and relay #1061 (iroh-relay 1.0
co-hosting) — are open with no reviews, each blocked on the other.

Upstream is nonetheless converging with several diagnoses, solving them
automatically instead: 2.64 switches transports after send rejections
(`smtp_failure`, the automatic cousin of #11's user pin), 2.66 removed
`configured_addr` (the auto-relay trajectory; #11 survives via its
`ui.velta.send_transport` re-key), and 2.65/2.66 refactored
`background_fetch_any`, markseen (one transaction) and scheduler start-waits
— the same latency territory as #12/#17/#18 without the lock-across-interrupt
bug fix.

Working posture: carry the quilt as the product differentiator (four
re-vendors 2.63→2.66 applied all ops clean); escalate #12/#17/#18 upstream
as small PRs rather than issues (issues went unanswered, and those diffs are
minimal with no API surface); reframe #15/#16 as the connectivity-JSON need
Parla shares; re-check #11/#16 assumptions whenever upstream's automatic
relay replacement lands.

### 7. Recoding an animated WebP strips its animation (static JPEG out)

> **RETIRED at core 2.63.0 (2026-10-09):** upstream chatmail/core **#8777**
> (merged 2026-10-09 as 81140d51, "do not reencode animated WebPs into
> JPEG") landed the fix natively — the real
> WebP decoder's `has_animation()` gates the recode, animated non-avatar
> images return byte-exact, and animated avatars are deliberately flattened
> (stricter than our header sniff, which skipped recoding unconditionally).
> The patch ops are removed from `tools/apply-core-patches.py` and the
> unfiled draft `docs/upstream/0001-*.patch` is deleted; do not re-add.

**Status (historical): patched locally (`core/src/blob.rs` —
`is_animated_webp()` early
exit in `check_or_recode_to_size`; re-apply on every core upgrade, the call
site is the `Velta patch` block right before the `ImageReader`
construction). Kept through 2.62.0.**

`check_or_recode_to_size()` decodes every Image-viewtype attachment with the
`image` crate when it exceeds the media-quality byte limit or carries Exif,
then re-encodes as JPEG. The `image` crate decodes only the first frame of an
animated WebP, and JPEG has no alpha — so a large (or Exif-carrying) animated
webp sent as a photo arrives as a static, opaque JPEG. Upstream knows: the
recode block carries a TODO about lost animation/transparency.

Patch: before the decode, sniff the first 4 KiB of the container; a
RIFF/WEBP header containing an `ANMF` chunk (animation-frame chunk, only
present in animated webps) returns the blob unchanged — byte-exact send,
animation and transparency intact. Static webps keep the normal recode path
(Exif stripping, downscale). Trade-off: an animated webp above the byte limit
stays above it (chatmail's own size ceiling still applies server-side), and
Exif metadata is not stripped from animated webps.

Upstream fix: handle animation (or at least skip recoding for formats the
`image` crate cannot re-encode losslessly) inside
`check_or_recode_to_size()` — then drop this patch.

### 10. The SMTP loop's bound transport is not exposed to clients (#79)

**Tracker: pbuzdin/velta#163.**

**Status: patched locally (`core/src/smtp.rs` + `core/src/scheduler.rs` +
`core/src/scheduler/connectivity.rs` — all blocks carry the `Velta patch
(#79)` marker; quilt ops "#10 …"). Since 2.63.0 upstream #8797 resets
`transport_id`/`from` in `disconnect()` itself, so the op there only clears
the shared handle. Pinned by `test_velta_disconnect_clears_sending_transport`
in `smtp_tests.rs`.**

The SMTP loop tries every configured transport on (re)connect (newest first)
and uses whichever connects, but `configured_addr` is only re-elected when a
transport is REMOVED — and nothing tells clients which transport actually
won. UIs that mark "the sending relay" (Velta's envelope) key off
`configured_addr` and lie during failover. Upstream direction: selection is
"moving to the authority of the SMTP loop" (chatmail/core#8619).

Patch: `Smtp` carries a shared `sending_transport: Arc<AtomicU32>` set on
connect success and cleared in `disconnect()`; `SmtpConnectionState` clones
the handle out of the loop-owned connection; `get_connectivity_html` emits
`<span class="smtp-via">{addr}</span>` in the Outgoing-messages `<li>` when
a transport is bound. Velta's `parseConnectivityHtml` reads it and keys the
envelope/dashes to it (`relaySmtpVia`), falling back to `configured_addr`
for unpatched cores. Upstream fix: expose the bound transport properly
(e.g. an RPC or event per chatmail/core#8619) — then drop this patch.

> **Upstream status (2026-10-10):** feature request chatmail/core **#8798**
> ("Client-facing signal for which SMTP transport actually sent a message")
> is open; a maintainer asked for the use case (2026-10-06) and Pavel
> answered (user-facing "Sent via <relay>" + delivery debugging); no API
> agreed yet. Removal series: #8619/#8705/#8703/#8709/#8797 merged, **#8771
> merged 2026-10-06 and shipped in 2.63.0** (most recently successful SMTP
> transport first), **#8711** ("refactor: remove ConfiguredAddr") still an
> open draft; umbrella #8572. When a core carrying the #8798 API ships, port
> Velta's consumer (`relaySmtpVia`) to it and drop this patch.

### 11. "Use for sending" does not pin the sending transport (core/src/smtp.rs)

**Tracker: pbuzdin/velta#164.**

**Status: patched locally (quilt ops "#11 …", `core/src/smtp.rs` +
`smtp_tests.rs`). Re-keyed 2026-10-10** from `configured_addr` to the
Velta-owned ui key `ui.velta.send_transport`, because upstream **#8711**
(open draft) deletes `Config::ConfiguredAddr` — the old patch read it in
`sorted_transports()` and would stop compiling, and the JS wrote it.

Upstream 2.63 `Smtp::connect_configured()` tries transports in
`sorted_transports()` order — most-recent-SMTP-success first (#8771),
insertion id as tie-break. Nothing lets the user choose; Pavel's
requirement: "I need to select relay for sending myself."

Patch:
- `VELTA_SEND_TRANSPORT_KEY = "ui.velta.send_transport"` holds the chosen
  transport's addr (`ui.*` = stored verbatim via `get_ui_config`, per
  device, not synced). Unset/empty/unknown addr = no pin.
- `velta_pin_first()` moves the pinned transport to the front of
  upstream's order (`upstream_sorted_transports()`, body unchanged).
- Dead-pin backoff: `Smtp::velta_connect_failed` remembers connect failures
  (in memory, cleared on success); a pin that failed within
  `VELTA_PIN_BACKOFF` (5 min) goes second, behind the most recently
  successful transport — at most one connect timeout per window instead of
  one per reconnect (the regression #8771 fixed for unpinned cores).
- Return to the pin: if a live connection is on another transport and the
  pin is not backing off, `connect_configured` disconnects so the next
  connect tries the pin first (also makes a fresh pin take effect on the
  next send).
- From: 2.63 renders queued mail with the bound transport's addr
  (2.64: `Connection.from`), so From follows the pin/failover. JS keeps writing
  `configured_addr` on cores that have it (self-contact/"primary" address,
  core-side validation) and ignores "unknown key" after #8711.

Core 2.64.0 (2026-10-20): upstream switches transport when the server
rejects a send (`record_failure` → `smtp_failure` row, disconnect; d766641ce)
and moved `transport_id`/`from`/`last_success` into `smtp::Connection`.
Decision (Pavel, 2026-10-20): **the pin must not override an active
failure.** Op "#11 send rejection backs the pin off" puts the transport in
`velta_connect_failed` on Permanent/Transient SMTP errors (same 5-min
`VELTA_PIN_BACKOFF`), so the next connect uses upstream's fallback and the
"live connection yields to the pin" step does not pull it back. The pin is
retried when the backoff expires, or earlier if the fallback cannot
connect; a successful send on it clears `smtp_failure`. After a restart the
in-memory map is empty, so `velta_seed_send_failure()` starts a fresh
backoff if the pin still has an `smtp_failure` row.

Tests: `test_smtp_candidates` (upstream, unpinned order unchanged),
`test_velta_pinned_send_transport`, `test_velta_pin_backoff`,
`test_velta_pin_yields_to_send_failure` (2.64) in
`smtp_tests.rs`; JS contract in `tests/send-relay-pin.test.mjs`. Drop when
upstream grows a first-class preferred-transport API.

### 12. A push wake-up waits out a dead IDLE socket (core/src/context.rs)

**Tracker: pbuzdin/velta#165.**

**Status: patched locally (quilt op "#12 …"). Originally 78df479 (#42/#25
P8); dropped by the 2.63.0 re-vendor (it was a hand edit), restored
2026-10-10.** `Context::background_fetch` interrupts IDLE and waits for the
fetch; on a half-open socket (NAT timeout, Doze freezer) the read blocks up
to `net::TIMEOUT` (60 s). Patch: bound `wait_for_work_done` at 10 s, then
`restart_io_if_running()` and wait again, so the wake-up reconnects on fresh
sockets. Upstream fix: a bounded fetch / stale-session detection in
`background_fetch`.

2026-10-28: the restart runs in a spawned task. `Accounts::background_fetch`
wraps the call in a timeout (Velta: 15 s), the restart starts at 10 s and
its stop can take 30 s, so the timeout dropped it between stop and start
and left IO stopped (chat list frozen until a manual core restart).

### 13. Push-token registration is invisible to the UI (core/src/imap.rs)

**Tracker: pbuzdin/velta#166.**

**Status: patched locally (quilt op "#13 …"). Originally f133237 (1.4.29);
dropped by the 2.63.0 re-vendor, restored 2026-10-10.**
`Session::register_token` only logs. Patch: emit `EventType::Info`
("Transport N: push notifications registered — …") on SETMETADATA success
and `EventType::Warning` ("… relay did not accept the push token …") on
failure; the Diagnostics chat (app.js, rpc-core Info/Warning → diagnostic)
shows them. Upstream fix: a structured push-registration status API.

#110 (2026-10-15): the event texts now carry the relay addr (`Transport N (addr): …`, via a `velta_transport_addr` SELECT on `transports`) so the Relays modal can show a "(U)" mark per relay.


**Tracker: pbuzdin/velta#167.**

#14 (2026-10-22): reply-thread queries for the chat view's "N replies" chip and
thread overlay: `get_reply_counts(account_id, chat_id)` (quoted msg id -> reply
count, one GROUP BY over `mime_in_reply_to`) and `get_reply_ids(account_id,
message_id)` (reply ids, oldest first). jsonrpc-only for now — the wasm surface
needs the same two methods when the PWA picks the feature up. Until a core
build ships them, the chat view falls back to exact counts over the loaded
window only (chip hidden while older pages are unloaded).
2026-10-22 follow-up: both the replies and the quoted message are scoped to
`chat_id` (`AND quoted.chat_id=?`), the SQL is a Rust `\`-continued literal
(no embedded whitespace runs), and the chat.rs op anchors on the
`/// Returns true if device message…` doc line so that comment stays on
`was_device_msg_ever_added`. `get_reply_ids` also takes `chat_id`. No index on
`mime_in_reply_to`: it would need a migration/dbversion bump inside the
vendored core (collides with upstream's numbering on re-vendor); the query is
a per-chat scan through the existing chat_id index. UI: docs/reply-threads.md.
2026-10-22 fix (Android report: no counts in a group): incoming replies store
the raw `In-Reply-To` header (`<id@host>`) while `rfc724_mid` is bare, so the
join matched none of them; and every message carries In-Reply-To (the chat's
latest message), so plain messages after a parent would count as replies.
Both queries now match `TRIM(mime_in_reply_to, '<> ')` and require a quote
param (`q`) on a non-forward (no `a`) row.

### 15. Relay capabilities are invisible to clients (core/src/transport.rs)

**Tracker: pbuzdin/velta#168.**

**Status: patched locally (`core/src/transport.rs` +
`core/deltachat-jsonrpc/src/api.rs` +
`core/deltachat-jsonrpc/src/api/types/login_param.rs` — quilt ops "#15
…").**

The scheduler already fetches per-transport IMAP METADATA on every connect
(`/shared/vendor/deltachat/turn`, `/shared/vendor/deltachat/appversions`,
the iroh relay URL) and caches it in `context.metadata`, keyed by transport
id — that is how calls get their TURN credentials and push decides whether
to write a device token. None of it is exposed: a UI cannot show which of
the user's relays supports calls, push, iroh or (by probing) the C3 web
endpoints. cmcall detects the same TURN signal behaviorally by placing a
real call; a UI needs the static capability, not a measurement.

Patch: `Context::get_server_metadata()` joins the `transports` table
(id -> addr) with the metadata cache and returns, keyed by the transport's
email address: `iroh_relay`, `supports_push`, `has_turn` (true only when
the metadata carried a REAL `UnresolvedIceServer::Turn` — the core
fabricates fallback STUN servers when metadata is missing, and those are
not call support), `app_versions`, `comment`, `admin`. jsonrpc
`get_server_metadata(account_id)` wraps it for the UIs (camelCase JSON);
the Relays modal renders one-letter flags per relay row (C/I/P/W, silver =
not offered / not known yet, green = advertised). Transports the scheduler
has not connected to yet are absent — the UI shows "not known yet" rather
than "not offered".

Upstream fix: a public per-transport server-metadata accessor (or folding
the fields into `list_transports`) — then drop the patch. Proposed upstream
as chatmail/core#8857; **closed 2026-10** — hpk42: multi-relay is heading
"fully automatic", exposure gated on DC's UX lead; link2xt doubted exposing
this level but wants structured JSON connectivity output (Parla parses the
HTML reports). Reframe there if retried.

### 16. IDLE / COMPRESS / recipient limit per relay are invisible to clients (core/src/imap.rs, transport.rs)

Extends #15. `update_metadata` (runs after every IMAP connect) records the
session's IDLE and COMPRESS=DEFLATE capabilities into `ServerMetadata`
(`velta_can_idle` / `velta_can_compress`, `None` until the first
connection); `get_server_metadata` returns them as `canIdle` /
`canCompress` plus the already-parsed `maxSmtpRcptTo`
(`/shared/vendor/deltachat/maxsmtprecipients`). The relays modal shows D
(instant delivery) as a flag and the limit/compression in the details
line. Quilt ops `#16 …` in tools/apply-core-patches.py; must stay after the
#15 ops (anchored on their inserted text). The wasm copy inherits it (the
wasm series applies on top of the quilted core). Same upstream picture as
#15 (chatmail/core#8857 closed; see the upstream-status note above). Drop
when upstream exposes
per-transport capabilities.

### 17. `maybe_network` holds the account manager lock across interrupts (deltachat-jsonrpc/src/api.rs)

**Tracker: pbuzdin/velta#175.**

**Status: patched locally (quilt op "#17 …", 1.4.85).** Upstream fix: interrupt outside the accounts lock in `maybe_network`.

`maybe_network` awaited every scheduler interrupt while holding
`accounts.read()`. An IO restart (push/background fetch patch #12, proxy
change) holds the scheduler lock while tasks stuck on a dead proxy wind down
(`Scheduler::stop` waits up to 30 s per task). A `start_io`/`stop_io` writer
queued behind that reader then blocked every other RPC (tokio's RwLock is
fair), so `get_chat`/`get_messages` stalled until the UI's 30 s RPC timeout:
chat switching "did nothing" on Android after a send. The op clones the
contexts under the lock and interrupts after releasing it.

### 18. Scheduler interrupts wait behind an IO restart (core/src/scheduler.rs)

**Tracker: pbuzdin/velta#176. Status: patched locally (quilt ops "#18 …").**
`SchedulerState::interrupt_{inbox,smtp,ephemeral_task,location,recently_seen}`
awaited `inner.read()`. An IO stop/restart holds `inner.write()` while the
IMAP/SMTP tasks wind down (30 s each, more over a dead proxy). The lock is
fair, so `send_msg` (chat.rs) and `markseen_msgs` (opening a chat) queued
behind it: `rpc timeout: send_msg`, and chats would not open. Patch: use
`try_read()` and skip when a start or stop holds the lock. A starting
scheduler fetches and sends on its own, and a stopping one would ignore the
signal. Upstream fix: non-blocking interrupts.

**Follow-up (#181 harness):** `interrupt_inbox_idle` (behind `maybe_network`
and background fetch) and `maybe_network_lost` still awaited `inner.read()`;
`tests/core-stall/stop_io_stall.py` showed `maybe_network` blocked for the
whole IO stop. Two more ops ("#18 interrupt_inbox_idle …", "#18
maybe_network_lost …") switch them to `try_read()`.

### 19. Admin groups (port of ArcaneChat/core; chat.rs, receive_imf.rs, securejoin.rs, qr.rs, …)

**Tracker: pbuzdin/velta#177. Status: DISABLED and ARCHIVED at core 2.71.0 (2026-12-16).** Upstream 2.71
(chatmail/core#9006) removed `FullChat.mailing_list_address` / `get_mailinglist_addr()`, the anchors of the
jsonrpc `groupAdminId` ops; the feature is off for now instead of re-anchored. 42 ops moved verbatim to
`archive/admin-groups/core-patch-ops.py` (restore steps in `archive/admin-groups/README.md`). Still live: 4
"#19 grpid compat" ops (tools.rs `validate_group_id`, mimeparser.rs `get_chat_group_id`, tools_tests.rs) so
admin groups created before 2.71 keep routing as ordinary groups. Until 2.70 it was patched locally (quilt
ops "#19 admin groups …", 46 ops, 12 files incl. tests); the text below describes that archived state.
Port of ArcaneChat/core c9b9666 ("add group with admin"), a2683e9 ("allow
admins to remove messages from others") and 9aa16dc ("ignore pinned messages
changes from non-admins"); same wire format, so Velta ↔ ArcaneChat interoperate.
The group ID is `ADMINFINGERPRINT:randomid`; the admin is the contact whose key
fingerprint is the prefix. Every receiving core enforces: member add,
removing others (self-leave stays allowed), name/description/avatar,
ephemeral timer and pins only from the admin; delete-for-everyone of others'
messages only by the admin; an admin grpid creating a group from a non-admin
is ignored. Invites carry the base id in `x=` and the name in `z=` (stock
clients see a plain contact invite); a non-admin aborts the securejoin.
jsonrpc: `create_group_with_admin`, `FullChat.groupAdminId`.
Deviations from ArcaneChat (security): `validate_group_id` requires a 40/64
hex fingerprint (ArcaneChat accepts an EMPTY prefix, which made `get_admin_contact_id`
match address contacts with an empty fingerprint); admin delete-for-everyone
is limited to messages of that same admin group, and the request must carry
that group's ID (ArcaneChat's a2683e9 let ANY member delete ANY message in
regular groups, and it checked the trash chat's grpid so admin deletes never
matched on 2.66); `delete_msgs_ext` keeps the own-messages check for
non-admins instead of commenting it out; no broadcast secret on creation.
Rust tests: `test_velta_*` in chat_tests.rs / tools_tests.rs. Plan, interop
with stock Delta Chat and limits: archive/admin-groups/admin-groups-plan.md.
Single admin only (the creator); multiple admins need a new header that
ArcaneChat would ignore.

### 20. Database encryption at rest: keyed open (core/src/accounts.rs)

**Tracker: pbuzdin/velta#178. Status: patched locally (quilt ops "#20 …", 4 ops, 1 file).**
Upstream deprecated db encryption (chatmail/core#7403) but 2.66 still ships
`Context::open`/`change_passphrase` on SQLCipher. `Accounts` however always
opened with an empty passphrase (`load_accounts`, `add_account`), so an
encrypted dc.db stayed closed and a fresh one was created plaintext. The ops
open with the raw SQLCipher key `x'<64 hex>'` from `set_velta_db_key` (in-memory
handoff once called, used by the rpc-shim so `--db-key-stdin` never re-enters
`VELTA_DB_KEY` in env) or legacy `VELTA_DB_KEY` env when `set_velta_db_key` was
never called — existing encrypted databases unlock, fresh ones are encrypted
at creation, and a wrong key returns `Ok(false)` (account closed, never an
error). Unset key and env keeps upstream behavior byte-for-byte, so the wasm
build and stock rpc-server users are unaffected. The velta-app desktop shell
generates the DEK into the OS keychain and migrates plaintext databases
BEFORE the core opens anything (`velta-app/src-tauri/src/db_key.rs`:
desktop passes the key over sidecar stdin `--db-key-stdin`, which the shim
hands to `start_core` → `set_velta_db_key` in memory; Tauri Android sets it
in-process via env with the DEK from AndroidKeyStore / org.velta.VeltaKeystore); the
guard test `test_velta_keyed_open_roundtrip` rides the quilt and fails to
compile if a core bump removes `Context::open`. Plan and phases (Android
Keystore, PWA snapshot encryption): docs/security/db-encryption-plan.md.

### 21. IO start/stop for all accounts holds the account manager write lock (deltachat-jsonrpc/src/api.rs)

**Tracker: pbuzdin/velta#181. Status: patched locally (quilt ops "#21 …").**
`start_io_for_all_accounts` / `stop_io_for_all_accounts` awaited each
scheduler start/stop under `accounts.write()`. `Scheduler::stop` waits up to
30 s per IMAP/SMTP task, and every other RPC takes `accounts.read()` in
`get_context`, so `get_chat`, `get_message_ids` and
`get_chatlist_items_by_entries` hung for N × 30 s (the UI's 30 s chat-open
timeouts). A start queued behind a stop held the same lock. The op clones
the contexts under a short read lock and starts/stops them with no lock
held (stops in parallel). A test hook, `VELTA_TEST_STOP_IO_DELAY_MS`
(no-op when unset), stretches `Scheduler::stop` so
`tests/core-stall/stop_io_stall.py` (real deltachat-rpc-server, CI
`core-patches`) reproduces the stall: before the patch 7 chat reads took
7.7 s, after it 3–4 ms. Upstream fix: no `Accounts` lock across IO
start/stop.

### 22A. Attachment encryption at rest: wrapped keys and seekable chunks (core blob I/O)

**Tracker: pbuzdin/velta#178. Status: patched locally (quilt ops "#22 attachment encryption …" plus "#22 change_passphrase …", 51 ops, 16 files).**
The shared `packages/attachment-crypto` crate (`velta-attachment`) lives outside
`core/` so the whole-tree quilt has no undeclared files and the desktop shell
does not link the entire core. For Velta raw SQLCipher DEKs it derives an
attachment master key with HKDF-SHA256 (`velta/attachments/v1`). Every unique
blob gets a random 256-bit file key wrapped by AES-256-GCM and a random 128-bit
file id. Independent 64 KiB chunks have random 96-bit nonces and authenticated
file id, chunk index, final flag, total length and chunk length; the fixed
128-byte VLTA header authenticates the wrapped key and format metadata. The
reader supports backward seeks and Range requests without decrypting the prefix.
Missing/wrong keys, malformed headers, truncation and modified ciphertext fail
closed; legacy plaintext blobs remain readable and migrate in place with atomic
`NamedTempFile::persist` replacements. Plaintext hashes preserve deduplication
despite randomized ciphertext. Core writes, MIME, image/vCard/webxdc readers,
HTTP caches, native media and thumbnails use the plaintext reader. Backup export
streams standard plaintext entries and import encrypts under the destination
profile key. Empty/ordinary upstream passphrases retain legacy behavior; PWA
keeps whole-OPFS-snapshot encryption because WASM has no raw DEK.

Addendum (#260, 2026-11-04): `change_passphrase` now re-derives the attachment
key from the new passphrase (op "#22 change_passphrase …") — previously new
blobs encrypted under the stale pre-change key and failed closed after the
next restart. shortcut: blobs written under the previous passphrase key are
not re-wrapped yet; no caller exists today (jsonrpc does not expose
change_passphrase), and the feature that exposes it ships the re-wrap
migration.

Addendum (core 2.70.0, 2026-12-16): upstream's new QR-code overlay
(`get_overlay`, upstream #8977) read the chat or contact avatar with
`tokio::fs::read` and embedded the VLTA ciphertext as a JPEG. Op "#22 …
qr_code_generator.rs, hunk 33a" reads it through `open_blob` (a missing file
still degrades to the letter avatar with upstream's warning); hunk 33b tests
a keyed avatar.

### 23. Automatic relay onboarding is opt-in (core configure + Relays modal)

**Tracker: pbuzdin/velta#284. Status: patched locally (quilt ops "#23 autorelay opt-in …", 1 op, 1 file).**
Upstream core 2.66 turns `Config::Autorelay` on at the end of every
`init_transports`: a background task then silently onboards extra transports
from a hardcoded candidate list (nine.testrun.org, chatmail.cc, …) until the
profile has three. That contradicts Velta's "Relays you pick": the quilt op
flips the default to **false** (init_transports runs only for unconfigured
profiles, so a later re-configure never touches the user's choice), and the
Relays modal exposes the switch ("Add relays automatically" → generic
`setConfig("autorelay", …)`; null/"0" = off). Profiles configured before this
change carry autorelay=1; a one-time per-account migration
(`RpcCore.migrateAutorelayDefault`, marker `velta-autorelay-default` in
localStorage, retried on the next open when the core read fails) flips them
off at upgrade — nobody could have opted in before, the UI did not exist.
Deliberately NOT built: proactive sending-relay switching (the sending pin +
automatic failover stay; a stable sending relay is better for DKIM/reputation
and failover already covers outages).

### 24. Per-relay enable/disable: pause a relay without deleting it

**Tracker: pbuzdin/velta#189. Status: patched locally (quilt ops "#24 …", 11 ops, 6 files).**
The Relays modal offered only "Use for sending" (#11/#164) and Remove — the only way
to stop a misbehaving relay was deleting it, losing the address. Paused transports
live in the Velta-owned ui key `ui.velta.disabled_transports` (JSON array of
lowercased addrs, per device like the send pin). Sends exclude paused relays in the
SMTP connect loop; the inbox loops and `background_fetch_any` skip them at
`ConfiguredLoginParam::load_all` (toggling applies at the next IO start); a send pin
on a paused relay is voided. RPCs `set_transport_enabled(addr, enabled)` and
`list_transport_states()` (typed `VeltaTransportState`). Upstream will not take this
(auto-philosophy, chatmail/core#8857).

Addendum (#260, 2026-11-04): pausing a relay now closes its LIVE SMTP
connection too (op "#24 pause closes …"): the connect-loop candidate filter
only stopped new connects, so a connected relay kept sending until the 60 s
stale-connection timeout — exactly the "stop a misbehaving relay now" case
the feature exists for.

### 22B. Config cache lock held across SQL awaits (core/src/sql.rs)

**Tracker: pbuzdin/velta#229. Status: patched locally (quilt ops "#22 …").**
`Sql::set_raw_config` held `config_cache.write()` across its INSERT, and a
cache miss in `get_raw_config` held it across the SELECT. With a long SQL
holder (receive, housekeeping, a heavy query on a big encrypted db) any
`set_config` kept the lock, and the fair RwLock then queued every cached
config read behind it. Nearly every RPC reads config, so the whole app froze
(`rpc timeout: get_config`, chat switching). A separate `config_mtx` now
serializes setters and cache fills; the cache lock only guards the in-memory
map. Guard test `test_velta_config_read_not_blocked_by_sql_holder`
(unpatched: a cached read waited 2.6 s behind a 3 s holder). Diagnostics:
`Sql::call` records pool waits / connection holds >= 2 s
(`velta_take_slow_sql_log`), which the Android shell logs as `core slow sql: …`.

Addendum (#260, 2026-11-04): `set_raw_config` now re-checks `config_gen`
before its cache insert (op "#26 set_raw_config …"). The setter cached
unconditionally after the SQL write; an `uncache_raw_config`/`Sql::import`
that ran meanwhile had bumped the generation and cleared the cache, and the
late insert permanently resurrected a stale value (upstream serialized this
with the old cache write lock held across the write). Same guard pattern as
the #26 read path.



### 25–28. Stall follow-ups (#241)

**Status: patched locally (quilt ops "#25 …" – "#28 …").** #25 `update_metadata`
no longer holds `context.metadata` across IMAP/DNS; #26 cache-miss config reads
without `config_mtx`, guarded by a generation counter; #27 interrupts skipped by
#18 `try_read` are replayed on the next scheduler start; #28
`get_connectivity_html` reports "Connecting…" instead of waiting behind an IO
start/stop. Upstream candidates: #25 and #28 apply to stock core as-is.

Addendum (#260, 2026-11-04): #27 now also remembers the three remaining #18
`try_read` skips — `interrupt_ephemeral_task`, `interrupt_location`,
`interrupt_recently_seen` — and both start arms deliver
`interrupt_ephemeral_task` alongside inbox+SMTP (5 ops, marker "#260"). A
disappearing-message timer shortened exactly during an IO restart no longer
waits for the next unrelated interrupt.

### 29. `get_reply_counts` scans by `chat_id` and overlaps restarts (#249, #250)

**Status: patched locally (quilt ops "#29 …").** The quoted-message lookup
joined on `mime_in_reply_to` without an index and rescanned on every
"Restart core" overlap; #29 looks the quoted message up by the `rfc724_mid`
index and makes overlapping restarts no-ops. Upstream candidate: applies to
stock core as-is.

### 30. Strict pinned sending (#286, #288)

**Status: patched locally (quilt ops "#30 …", 4 ops, 1 file).** The Relays
modal's "Only send via the pinned relay" option sets the Velta-owned UI key
`ui.velta.send_strict`. With both that key and a send pin present, the SMTP
connect loop retains only the pinned transport, closes an existing connection
bound to another transport, and reports failure against that pinned address
instead of silently failing over. Receiving remains multi-relay, and the
option is inert without a pin. These ops must stay after #11 and #24 because
their anchors include those patches' send-pin and paused-relay logic.

### 31. File-transfer capability header (#470, tracker #490)

**Status: patched locally (quilt ops "#31 …", 5 ops, 4 files).** Encrypted
mail carries `Chat-Velta-Xfer: 1` when the UI key `ui.velta.xfer` is `1`
(the Tauri shell sets it, KMP and the PWA do not). A signed message with the
header from a key-contact stores `ui.velta.xfer.peer.<contact id>`
(timestamp); a message without it never clears the mark. The app routes
large 1:1 files over the iroh ticket path only to contacts with that mark,
and every other recipient gets a normal email attachment. Velta-only, so
nothing goes upstream. The fifth op is a test only
(`test_velta_xfer_capability_echo`): an empty reaction is an encrypted
message, so it carries the header too; the app uses it to echo the
capability back to a peer it has only received from.

## #547 — sealed vCards break shared-contact parse/import

**Status: patched locally (quilt ops "#32 …", 2 ops, 1 file).** Attachment
sealing encrypts blobs in place on keyed accounts (default on), but the
jsonrpc `parse_vcard`/`import_vcard` read the attachment with raw
`fs::read` — a sealed `.vcf` failed `str::from_utf8` ("invalid utf-8
sequence of 1 bytes from index 7"; byte 7 is the `0x80` inside the VLTA
magic `VLTA\x01\0\0\x80`). Every shared-contact card then fell back to the
message summary as its display name ("Chat with Бот теперь умеет…"
instead of the bot's real name) and tapping Import errored. Both paths now
read through the seal-aware `blob::open_blob(...).read_all()` (the selected
account provides the key); `parse_vcard` falls back to the raw read when no
account is selected (headless/tests). The read now yields a `String`, so
the `parse_vcard` op also covers the call line (`parse_vcard(&vcard)`); left
outside the op at first, it showed up as tree-check drift. Velta-only
sealing, so nothing goes upstream.

### #33. Empty backup import divides by zero (core/src/imex.rs)

**Status: patched locally (quilt ops "#33 …", 5 ops, 1 file).** `ProgressReader`
and `ProgressWriter` computed `1000 * done / file_size`. A 0-byte file (and a
transfer that reports size 0) panicked before `ImexProgress(0)`, so the app
kept the fresh empty profile. `import_backup` now bails on an empty file, and
`imex_permille` returns 0 when the total is 0. Upstream-worthy: the division
is in stock chatmail/core.

### #659. "Sent from Velta" hint header (Chat-Velta-Client)

**Status: patched locally (quilt ops "#659 …", 8 ops, 7 files).** Core sent
no client identification (only `Chat-Version`), so a received message could
not say it came from Velta. `render_headers` now adds `Chat-Velta-Client: 1`
when the message is encrypted, so it sits in the protected inner part and
never in the outer headers or in unencrypted mail. `ui.velta.client_marker`
= `"0"` turns it off (default: send). On receive, `mimeparser` sets
`Param::VeltaClient` only when `was_encrypted()`, so a forged outer or
unencrypted header is ignored; `Message::is_from_velta()` and jsonrpc
`MessageObject.isFromVelta` expose it. The param key is `b'~'`, off the
letter range upstream uses; a re-vendor that adds a param on `~` fails to
compile (duplicate discriminant), so it cannot drift silently. A hint, not
proof: any client can send the header. Velta-only, nothing goes upstream.
Test: `mimefactory_tests::test_velta_client_marker`.

### #479. Sync backlog newest-first after cold open (core/src/imap.rs, core/src/imap/session.rs)

**Status: patched locally (quilt ops "#479 …", 10 ops, 4 files; tests
`test_newest_first_walk_covers_the_backlog` and
`test_newest_first_walk_survives_restart_and_failure` in
core/src/imap/imap_tests.rs, run against the real `imap_sync` table).** When
the persisted watermark (`imap_sync.uid_next`) trails the mailbox by more than
one batch (500 UIDs), `fetch_new_msg_batch` prefetches the newest window
first and walks down to the watermark, so the most recent chat fills in during
the first batch after a cold open. A backlog of at most one batch is fetched
exactly like upstream (`BatchPlan::Ascending`).

The persisted watermark does not move while the walk is running; it jumps to
the first window's top + 1 when the last (oldest) window has been fetched. The
cursor (`Imap::newest_first`, per folder) lives in memory only: after a crash,
a restart or a UIDVALIDITY change the walk simply starts over from the newest
window, and messages that are already known are skipped by
`prefetch_should_download` (headers only), so nothing is ever left behind the
watermark. A failed batch keeps the cursor and fetches the same window again.
Within a window results stay ascending (`BTreeMap` order); ordering across
windows is by message timestamp, as for any late arrival. Pure fetch
scheduling; nothing goes upstream. Re-anchor on core upgrades.

**Switch ("Sync latest messages first").** The Velta-owned ui config
`ui.velta.fetch_newest_first` (unset or anything but `"0"` = on) selects the
walk; `"0"` makes `plan_batch_for_mode` return `Ascending` and drops the
in-memory cursor, i.e. the unchanged upstream oldest-first batches. Switching
mid-walk loses nothing (the watermark never moved). Test:
`test_sync_latest_first_switch`.

**Ordering safety (newer messages reach `receive_imf` before older ones).**
Audited against core's group-state guards, each proved by a DB-backed test that
delivers the sender's messages newest-first (`test_out_of_order_*` in
imap_tests.rs):
- member list: per-contact `add_timestamp`/`remove_timestamp` from
  `Chat-Group-Member-Timestamps` (`update_chats_contacts_timestamps`) —
  already safe (remove/re-add/remove in both orders);
- group name and description: `(timestamp, value)` compare against
  `GroupNameTimestamp`/`GroupDescriptionTimestamp` — already safe;
- group avatar: `AvatarTimestamp` via `update_timestamp` — already safe;
- ephemeral timer: **gap, closed** by op "#479 an explicit timer change records
  its timestamp": a change that equals the current value (e.g. "off" after
  "1 hour" while the receiver still has "off") recorded no
  `EphemeralSettingsTimestamp`, so the older "1 hour" arriving later won.
  Explicit changes from a member admin now bump the timestamp even when the
  value is unchanged.
Not covered (cosmetic, self-healing): a contact's display name from the
`From` header is last-processed-wins (`authname`, no timestamp), and members
added/removed by messages from legacy peers without
`Chat-Group-Member-Timestamps` (only ad-hoc groups; Velta clients always send
it) apply unconditionally.

### #480. One SQLite transaction for the imap rows of a fetch batch (core/src/imap.rs)

**Status: patched locally (quilt ops "#480 …", 14 ops, 4 files —
core/src/imap.rs, core/src/imap/imap_tests.rs, core/src/context.rs,
core/src/events/chatlist_events.rs; tests `test_insert_imap_rows_batch` and
`test_velta_coalesce_fetch_events`).** Upstream
inserts one `imap` row per prefetched message, each its own autocommit — 500
transactions for a 500-message backlog. `fetch_new_msg_batch` now parses all
responses first and collects the rows (`ImapRow`), writes them with
`insert_imap_rows` in ONE transaction (same upsert as before), and only then
runs the unchanged per-message download decisions. The rows have to exist
before that second pass and before `fetch_many_msgs`:
`prefetch_should_download` calls `markseen_on_imap_table`, and receive_imf runs
`UPDATE imap SET target=…, rfc724_mid=… WHERE rfc724_mid=…` while the batch is
downloaded — both need the row of the message being handled. `set_uid_next`
and the fetch-error behaviour are untouched, so a failed batch is not marked
done.

The message rows themselves stay one `receive_imf` per message: that function
awaits between writes, so it cannot share one SQLite transaction across the
batch. What a multi-message fetch was still doing is one `MsgsChanged` or
`IncomingMsg` (plus two chat-list events) per message. `fetch_many_msgs` for
more than one UID now runs inside a task-local scope. Those emitters hold the
events on that task only — a send finishing on another task still emits — and
the scope's drop flushes one `ChatlistItemChanged` with no chat id, then the
last fresh `IncomingMsg` of each chat that asked for a notification. One per
chat, not one per batch: both clients notify per chat, so a reconnect burst
that spans several chats must still notify each of them. The flush runs
before `IncomingMsgBunch`; a guard held by the caller outlives the task-local
scope, so a fetch cancelled mid-batch (a network change) still flushes instead
of dropping the held events, and a second flush emits nothing. A one-message
fetch is unchanged, so the live append path stays.
`IncomingMsgBunch` still fires once per non-empty batch. Desktop (`rpc-core.js`
treats `ChatlistItemChanged` without a chat as "all", and `IncomingMsgBunch`
as `msgs-changed` for the open chat) and KMP (`ChatlistItemChanged` with a
null chat reloads the list, `IncomingMsgBunch` reloads chats) already handle
that, so no consumer edit. Test: `test_velta_coalesce_fetch_events` (several
chats, a repeat flush, a cancelled fetch). There is no in-tree fake IMAP
server, so no test drives `fetch_new_msg_batch` end to end and no backlog was
timed. No
protocol or schema change. Re-anchor on core upgrades.

### #1193. Flush held non-fresh `MsgsChanged` after fetch batches (core/src/context.rs)

**Status: patched locally (quilt ops "#1193 …", 6 ops, 2 files already in
quilt; tests `test_velta_coalesce_fetch_events` and
`test_velta_fetch_batch_flushes_non_fresh_msgs_changed`).** The #480
coalescer above suppressed `emit_msgs_changed*` during a multi-message
fetch and recorded only `IncomingMsg` calls in `batch.fresh`. During
history sync `receive_imf` calls `ChatId::emit_msg_event(important=false)`
(`chat.rs` emits `MsgsChanged`, not `IncomingMsg`) for seen/old non-fresh
messages, own multi-device-synced mail (`mime_parser.incoming == false`),
call system messages and non-important updates; those suppressed
`MsgsChanged` had no `fresh` entry and were never emitted at flush. Desktop
`chat-view.js` refreshes an open chat on `msgs-changed` / `incoming-msg`,
not `chatlist-item-changed`, so the sidebar updated while the open message
list stayed stale until the 20 s live poll or reopen. Now `VeltaFetchBatch`
keeps a `BTreeSet<u32>` of suppressed chat ids (`0` for `without_ids`) and
flush emits one coalesced `MsgsChanged { chat_id, msg_id: 0 }` per chat not
already covered by a flushed `IncomingMsg`, via `emit_event` directly so no
per-chat chat-list events multiply. Event count stays O(chats per batch),
never O(messages). Pre-existing in `#480` (also in tag `v1.5.17`). No
protocol or schema change. Re-anchor after the `#480` ops.

### #483. Blob-less second-device backup transfer (core/src/imex.rs, core/src/imex/transfer.rs)

**Status: patched locally, opt-in and OFF by default (quilt ops "#483 …", 10
ops, 2 files; test `imex::transfer::tests::test_blobless_backup_ships_db_only`).**
`BackupProvider::prepare(context)` is unchanged and ships every blob (no caller
changed: ffi, jsonrpc, repl and the core tests keep using it).
`BackupProvider::prepare_with(context, true)` makes the QUIC stream carry the
database only — schema, messages and keys, no blobdir entries — through the new
`export_database_stream` (same tar layout minus the blobs, so
`import_backup_stream` takes it unchanged); size and progress count the
database only. `export_backup_stream` and the file export are deliberately not
touched (wasm series 0013 patches that blob loop, and the #22 hunks around it
stay as they are).

Nothing in core fetches the missing media afterwards, so the receiver has the
messages but not their files: only an app that shows placeholders and can
re-download (the #478 lazy-media UX) should pass `true`. No app or RPC surface
calls it yet; that is the follow-up. No protocol or schema change. Re-anchor on
core upgrades.

### #478. Sync timing log (core/src/imap.rs)

**Status: patched locally (quilt op "#478 sync timing log", 1 op, 1 file).** The
measure-first instrument for the sync-speed track (#478-#483): `fetch_new_messages`
now emits one `VELTA-SYNC-TIMING` info line per folder fetch run — transport id,
folder, message count, wall seconds — so a cold-open backlog's cost is visible in
Diagnostics without a debugger. Deliberately minimal: the newest-first (#479) and
batch-insert/event-coalescing (#480) ops will anchor on the same loop and need this
baseline to prove their win. A pure log line; nothing to take upstream. The clock is `tools::SystemTime`,
not `std::time::Instant`: `Instant::now()` panics on wasm32 (#331).

### #391. Send failover: next relay in-burst + dead-pin memory (core/src/smtp.rs)

**Status: patched locally (quilt ops "#391 …", 28 ops, 5 files).** Connect
demotion after 3 failures in a row stays (`velta_connect_streak`,
`test_velta_connect_failure_demotes_after_streak`). A relay-class send error
(4xx, network drop, 5xx other than recipient 5.1/5.2) now tries the next
relay in the same wake; already-tried transports are skipped so the dead one
is not dialed again. Recipient 5.1/5.2 still fails that message. Strict pin
is still the only candidate. During `VELTA_PIN_BACKOFF` the pin is last, not
second.

When nothing is left to dial, the wake ends one of two ways
(`VeltaRotation`). If every attempt was a permanent reply about the relay (a
single-relay account, strict pin, or every relay refusing), the message fails
at once with the last reply, as upstream did on the first one; without that
it would have been retried 7 times over 10–30 minutes before showing the same
text. Anything else (a transient reply, a dropped connection, or a relay that
merely could not be reached) keeps the message queued for the next wake. The
reply that caused the rotation stays the last send error, so the connectivity
status shows it instead of "Failed to connect to any SMTP server".
`smtp_send` fails a message only for the `Failure` it returns itself, so
the loop marks this one (`velta_fail_queued_msg`); the queue entry is
removed by the caller either way.

The relay address and the last SMTP reply are stored on the message
(`Param::VeltaSmtpVia` / `VeltaSmtpErr`, the reply capped at 300 chars like
the per-relay note); when retries run out the bubble shows that reply instead
of "Number of retries exceeded the limit." Each relay's last error is also in
`ui.velta.smtp_last_error` for the Relays screen. Web and KMP message info
show "Sent via". KMP Relays has the same strict checkbox as the web. Tests:
`test_velta_smtp_recipient_does_not_rotate`,
`test_velta_rotation_fails_only_when_all_permanent`,
`test_velta_rotation_failure_fails_the_message`, `test_velta_pin_backoff`,
`test_velta_pin_yields_to_send_failure`. There is still no live two-relay
SMTP harness: the decision logic is tested, `velta_send_trying_relays` is not
driven end to end. Re-anchor on core upgrades.

### #394. Retry a failed message on another relay (core/src/smtp.rs)

**Status: patched locally (quilt ops "#394 …", 22 ops, 7 files).**
`resend_message_via` stores the chosen address on the message
(`Param::VeltaSmtpBind`) and re-queues it. A message already in `smtp2`
is not queued again: the extra row was sent on the live relay and that
send's success cleared the bind, so the button left the sending relay
unchanged. `retries` restarts at 0, the in-flight SMTP attempt is aborted,
and the same row dials the bound relay. The chosen address is also stored
as `ui.velta.send_transport`, so later messages try that relay first. An empty address picks the next
candidate in send order (pin first, last during `VELTA_PIN_BACKOFF`),
skipping the Sent via address and paused relays. Strict pin returns an
error: only the pin may send. While the bind is set, that wake connects
only to that address, so same-burst failover does not rotate away from it.

The bind lasts for that one send. It goes when the message is sent and
when the send is over for good: a `Failure`, the retry limit, or a relay
that is gone (paused, or strict pin on another address), which fails the
message with "That relay is not available." A plain `resend_msgs` drops it
too, so a retry after a failure is back on the normal order. In the first
push only a success cleared it: a failed bound message kept its relay and
a plain retry went there again.

A bound row whose relay does not connect does not hold the queue. In the
first push that connect failure came back as an error from
`send_msg_to_smtp`, which ends the batch, and the row's retry count only
moved after a connect. Every message queued behind it waited until the
relay returned. Now the wake counts toward the limit, the row stays
queued, and `send_smtp_messages` goes on with the rows behind it and
returns "Retry" at the end, which keeps the scheduler's 30 s cadence. When
the retries are spent the message fails with the connect error
(`velta_bound_unreachable`). A connect that fails before any relay accepts
the session spends no budget when the row is not bound: offline, every
relay paused, and relay outage all return one connect error, so the row
stays queued with `retries` at 0 and the message goes out on reconnect
(#856). Only a bound row — and a relay rejection after a connect — moves
the counter.

Web: a third button on the failed bubble and a context-menu item open a
modal with "Next relay" and each live relay's address
(`app/js/relay-retry.js`). The composer shows that dialog's button only
after an own message in the open chat has been pending for 20 seconds and
the platform reports a network (`navigator.onLine` in the webview — web,
desktop, and PWA alike). The core's `get_connectivity` is deliberately
not the gate: relays refusing and no network both land near 1000, and
relays refusing is exactly when picking another relay helps.
The always-on tray from #392 is not built. On touch the bubble's action buttons move under
the bubble, 44px each. KMP has the same item in the message sheet and the
same dialog (`RelayRetry.kt`); the RPC goes through the JSON-lines shim,
which needed no change. Reputation order is #393 and is not in this patch.
Tests: `test_velta_other_relay`, `test_velta_bound_row_waits_then_fails`,
`test_velta_unbound_connect_stays_pending`,
`test_velta_plain_retry_drops_the_bind`,
`test_velta_resend_via_keeps_one_row`, `tests/relay-retry.test.mjs`,
`RelayRetryRulesTest`. Nothing drives a bound send against an SMTP server.
Re-anchor on core upgrades.

### #684. First-unread lookup is an N+1 walk (deltachat-jsonrpc/src/api.rs)

**Status: patched locally (quilt ops "#684 …", 5 ops, 3 files).** The jsonrpc
`get_first_unread_message_of_chat` (which carried its own `TODO: implement
this in core with an SQL query`) loaded every chat item via `get_chat_msgs()`
and then ran one `get_state()` query per message, walking newest-to-oldest
back to the last seen incoming message — 528 ms in a 50k-message chat
(#682, item P3; target <5 ms). Core now has
`chat::get_first_unread_msg_id()`: a single indexed SELECT over `msgs`
(msgs_index7 family) that returns the oldest visible incoming
fresh/noticed message ordered after every seen incoming message in the
message list's `(timestamp, id)` order — outgoing states are skipped
without stopping the walk, exactly the old loop's semantics. The jsonrpc
body is one call; the now-unused `ChatItem`/`get_chat_msgs`/`MessageState`
imports went with it. Velta-only, nothing to take upstream (the TODO is
upstream's, but the endpoint semantics are only exercised by Velta's UI).
Test: `chat_tests::test_velta_first_unread_single_query` pins the old
walk's expected ids across seen/noticed/fresh/outgoing mixes.

## #662 — blob migration warns per locked file, never retries the lock

**Status: patched locally (quilt op "#22 attachment encryption (core/src/blob.rs, hunk 10)" extended, same tracker).** `migrate_plaintext_blobs` runs on every account open (#178 routes the keyed open through the deprecated `Context::open`), sealing legacy plaintext blobs by rename-over-original. Windows refuses the rename while any handle holds the file — antivirus scans, the search indexer, a media preview streaming the just-received image — so a busy profile logged one `Cannot encrypt attachment … Access is denied (os error 5)` WARNING per locked blob on every boot, burying the diagnostics chat (observed live, 2026-12-02). No data loss: the rename is atomic, a failed persist leaves the plaintext original, and the next open retried. The op now retries the persist on lock-shaped raw os errors (Windows 5/32, unix EBUSY/ETXTBSY 16/26) with 150/300/450 ms backoff, demotes per-file detail to `info!`, and emits one summary warning per pass (`N blob(s) stayed plaintext; next open retries`). No upstream candidate: the whole migration is Velta's (#178).

## #91 — generated bindings do not emit an OpenRPC file

**Status: patched locally (quilt op "#91 OpenRPC binding export
(deltachat-jsonrpc-bindings/build.rs)", 1 op, 1 file).** The JSON-RPC crate
already derives schemas and exposes `CommandApi::openrpc_specification()`,
but the bindings build script only wrote TypeScript and Qt output. The build
now writes `typescript/generated/openrpc.json` in the same pass and creates
both generated directories when absent. The artifact contains 189 methods on
core 2.69.0 (2.70.0 removed `get_similar_chat_ids` and
`create_group_chat_unencrypted`) and remains generated, not checked in. Upstream candidate: the
`fs::write` addition is runtime-neutral and can live upstream.

## #741 — periodic live refresh transfers every message ID

**Status: patched locally (quilt ops "#741 …", 3 ops, 3 files).** The
100-second safety refresh used `get_message_ids` even when the client only
needed the newest page. Core now exposes one indexed
`get_last_message_ids` query with a hard 1000-row ceiling. The client asks for
256 rows, merges them into the cached suffix, and falls back to the full list
only when the two lists do not overlap. A stale older page is also detected
when requested IDs no longer load and performs one full rebuild. This keeps
the dropped-event safety net while avoiding a full ID array on ordinary large
chat polls. Test: `test_last_message_ids_are_bounded_and_keep_chat_order`;
the JSON side is pinned by `rpc-account-isolation.test.mjs`.

## #683 — no (chat_id, timestamp) index on msgs: every send and chat-list summary is O(chat size)

**Status: patched locally (quilt op "#683 msgs(chat_id,timestamp,id) index (migrations.rs)", 1 op, 1 file).** Perf review #682, plan item P2. The `msgs` table only had `msgs_index2 (chat_id)` (plus single-column indexes on timestamp/state/etc.), so the parent-message lookup on send (`chat::parent_query`, `core/src/chat.rs`: `WHERE chat_id=? … ORDER BY timestamp DESC, id DESC LIMIT 1`) built a temp B-tree over the whole chat on every send, and the chat-list summary paid the same per chat. A/B on a 50k-message chat DB with `CREATE INDEX … ON msgs(chat_id, timestamp, id)`: parent query 23.9 → 0.04 ms, `send_msg` 20.6 → 0.8 ms (26x), 40 chat-list items 24 → 7.8 ms; the index built in 30 ms on 55k rows.

The op appends one `CREATE INDEX IF NOT EXISTS msgs_velta_chat_ts_index ON msgs (chat_id, timestamp, id)` at the end of `migrations::run` instead of taking a dbversion step: a local migration number (171) would collide with upstream's next migration on re-vendor — our build would have stamped 171 into user databases and upstream's 171 would then be skipped forever (the same reason #14 rejected a schema change). Running on every open is idempotent and covers both fresh and existing databases; upstream's numbering stays untouched. The name deliberately avoids the `msgs_indexN` sequence so a future upstream migration adding its own `msgs_index9` cannot collide (worst case: two equivalent indexes until the op is retired). Worth proposing upstream as a normal migration; retire the op once an upstream release ships an equivalent index.

## #393 — relay reputation (karma) per network over a 10h window

**Status: patched locally (quilt ops "#393 …", 8 ops, 3 files).** `upstream_sorted_transports` still starts from upstream's recency order (`smtp_success` / `smtp_failure`). After that, events in `velta_smtp_karma` over the last 10 hours reorder a relay only once it has 3 samples on the current network. No decay inside the window: a row ages out at 10h. Weights: success +1, 4xx and the fake-permanent 5.5.0 −2, timeout −4, connection refused / TLS / other 5xx −8. Recipient 5.1.x and 5.2.x, and a plain network drop with no SMTP reply, are not stored (weight 0). A name that does not resolve weighs like a timeout: the resolver reports an empty answer as its own error and keeps its reason in the log only, so a relay whose domain is gone and a resolver that is down look alike. The user's pin still goes first unless it is inside `VELTA_PIN_BACKOFF`; strict pin is unchanged.

The network key is `sha256(salt || local route address)`. The address comes from a UDP connect to the documentation ranges 192.0.2.1 and 2001:db8::1, which does not transmit, so nothing is phoned. A public-IP change on the same LAN keeps the key. Wasm, and any host where the probe fails, shares one `unknown` bucket. The salt lives in `ui.velta.karma_salt`. Export drops the table, the salt, and the `ui.velta.karma` score blob (addrs and scores only, no key) so a backup cannot be used to brute-force the address. The Relays screen (web and KMP) shows the score once `n >= 3`. The web gives the mark the aria-label "Relay score {score} over the last 10 hours on this network"; KMP gives TalkBack the same sentence, since the bare mark is only a number. The composer tray (#392) is not in this patch; it can read the same blob.

Nothing happens for one relay. With fewer than two relays that may send (`velta_karma_matters`, paused ones do not count) there is no order to change, so no network key is made, no row is stored and nothing is published. In the first push every connect of a single-relay account still created the salt and the table and wrote a config row.

Tests: `test_velta_relay_karma_orders_after_min_samples`, `test_velta_relay_karma_needs_two_live_relays`. `docs/agents/relays.md` has the keys and the limits.

## DCACCEPT — the device showing the QR is the one receiving

**Status: patched locally (quilt ops "#accept …", 20 ops).** `DCBACKUP` is a pull: the device that shows the QR has the profile, the scanner calls `get_backup`. `DCACCEPT1:` is the reverse. An unconfigured account calls `accept_backup`, which listens (ALPN `/deltachat/backup-accept`, relay disabled, same LAN). `get_accept_backup_qr` is the code on screen. The configured device scans it and calls `send_backup`, which pauses IO, exports, and pushes the same size-prefix-plus-tar stream. A wrong token does not finish the listener. Cancel and drop return an error so the UI can delete the empty profile. The phone must confirm before sending: the stream includes the secret key.

## #851 — `ui.velta.reaction_preview` gates the chatlist reaction overlay

**Status: patched locally (quilt ops "#851 …", 3 ops, 2 files).** Upstream rewrites the chatlist preview to "X reacted 👍 to …" whenever a reaction is newer than the last message (`Summary::new_with_reaction_details` + the `LastReaction*` chat params). That is the only chat-list surfacing a reaction has — the hidden reaction rows are excluded from ordering and fresh counts — but it is still activity a user may want fully silent. The new gate is a `ui.` config key, `ui.velta.reaction_preview` (unset or anything but "0" = on, client_marker semantics), checked *before* `get_last_reaction_if_newer_than` so the whole overlay lookup is skipped when off (`velta_reaction_preview_enabled` returns `Result<bool>`, so the call site uses `?`). Web (`velta-reaction-preview` localStorage) and KMP (same pref name) mirror the key per account via `set_config` like `ui.velta.client_marker` (#659). `ConfigSynced.key` is the `Config` enum, so a `ui.*` write cannot ride it, and `ChatlistChanged` only refreshes order. `set_ui_config` therefore emits `ChatlistItemChanged { chat_id: None }` after storing this key, and both clients refetch the visible rows. KMP writes only when the stored off-ness differs (unset stays on; turning it back on after an account switch writes `"1"`). The preview switch is hidden on the wasm backend. The per-row read goes through the #26 config cache.

## #924 — "#V<8hex>" message mentions: chat-scoped Message-ID reference lookup

**Status: patched locally (quilt ops "#924 …", 3 ops, 3 files).** A group member can point at one earlier message with `#V` + the first 8 lowercase hex chars of SHA-256 over the message's RFC 5322 Message-ID (`rfc724_mid`), which every member's device stores identically, unlike the device-local `msgs.id`. Core computes the reference in one place so Tauri and KMP agree: `message::message_ref_hex`, exposed as jsonrpc `get_message_ref(account_id, msg_id) -> Option<String>` (null without a Message-ID or for a missing/trashed message). `find_message_by_ref(account_id, chat_id, ref_hex) -> Option<u32>` hashes the `rfc724_mid` of the visible (`hidden=0`) messages of that one chat and returns the local id, or null. It accepts upper or lower case hex and an optional `#V` (or legacy `#m`) prefix, and never looks outside the given chat, so a reference cannot probe other chats. On the rare 32-bit collision inside one chat the oldest message wins. No existing method or the message object changes, so wasm and existing clients are unaffected. Test: `test_velta_find_message_by_ref`.

## #898 — the SMTP queue slept through an IMAP outage; one bad row blocked it

**Status: patched locally (quilt ops "#898 …", 18 ops, 3 files).** Follow-up to #898; it extends that patch, so there is nothing to send upstream. `send_smtp_messages` does not dial while every IMAP connection is in error. It returned `Ok` for that, which the SMTP loop reads as "queue empty" and sleeps without a timer. Nothing in the IMAP loop woke it, so a message queued during the outage stayed pending until the next send or `maybe_network`. Now such a pass returns `VeltaDeferred(30)` while any of `smtp2`, `smtp_mdns`, `smtp_status_updates` or `multi_device_sync` has rows, and every successful IMAP login in `inbox_loop` calls `interrupt_smtp`. Tests: `test_velta_known_offline_defers_queued_mail`, `test_velta_imap_reconnect_wakes_smtp`.

An error after the connect that is not an SMTP reply (the `smtp2` row does not load, a key does not parse, the mail does not render) left `send_msg_to_smtp` as `Err` and ended the pass. #898 had removed the `retries` bump that used to bound this, so the row stayed first and nothing behind it was ever sent. The pass now records it with `velta_note_reject(…, "local", …)`: the same backoff and 45-minute budget as a reject, then the message fails. The rows behind it go out in the same pass. If the database cannot record the failure either, the pass still ends with the error. Test: `test_velta_local_failure_does_not_block_the_queue`.

The six retry columns of `smtp2` (#896) were added by six separate `ALTER TABLE` statements, and only `next_attempt_at` was looked for. A process killed in between left a database that never sent again: with 1-3 columns the first `ALTER` failed on every pass with "duplicate column name", with 4-5 every update of the retry clock failed with "no such column". `velta_smtp_retry_cols` now checks each column and adds the missing ones in one transaction, which also completes a database that is already in that state. Test: `test_velta_retry_cols_complete_a_partial_upgrade`.

#898 also stopped a failed connect from ending the pass, so with IMAP up and SMTP down (blocked port, SMTP service down) every queued row dialed every relay again, and the pass came back after a fixed 30 s. Now the first unbound row that dials and reaches no relay sets `velta_no_relay` for the pass: the other unbound rows and the read receipts wait for the next one. Bound rows still get their own attempt, since their budget only moves with one. The pause equals the length of the outage so far, from 30 s to 600 s (`velta_no_relay_wait`), or the next `next_attempt_at` if that is earlier. It starts over after a pass without such a miss and while every IMAP connection is in error. No message budget moves (#856). Test: `test_velta_smtp_outage_dials_once_per_pass`.

## #1122 — relay health/karma scoring follow-ups and pool probation

**Status: patched locally (quilt ops "#1122 …", 5 ops, 2 files), plus pool twin changes outside `core/`.** Implements the non-deferred parts of #1122 (`Velta Pulse`) after #1110; deliberately does not merge core `ui.velta.karma` and pool karma into one scoreboard, add two-timescale EWMAs, Wilson confidence or RTT tie-breakers.

Core ops:
- **`velta_karma_weight_connect` unreachable errors:** `std::io::ErrorKind::NetworkUnreachable` and `HostUnreachable` now match in `io.kind()` with `VELTA_KARMA_MED` (−4, timeout weight) instead of falling through to string matching and returning `None`. Because `velta_karma_flush_connect` only stores held connect weights when another relay connected in the wake or `get_connectivity()` is `Working`/`Connected`, device-wide offline outages still store nothing. Since weight < 0, a stored note also cools the transport via `velta_karma_cool` as before.
- **`velta_other_relay` cooldown filter:** skips `velta_smtp_cooldown` rows while an uncooled candidate remains (`velta_cooled_ids`, non-empty fallback, matching unbound `connect_configured`; strict pin still refuses earlier). Placed in `velta_other_relay`, **not** `velta_send_candidates`: `velta_prepare_bind` treats a bound address missing from `velta_send_candidates` as unavailable and deletes the `smtp2` row + fails the message permanently. Putting cooldown filtering in `velta_send_candidates` would turn a 60 s cooldown on a bound relay into permanent message failure. Also fixed the trap where `velta_other_relay` picked a cooled relay, `velta_resend_via` bound `velta_only` to it, and `connect_configured` filtered `velta_only` down to an empty candidate list without dialing. Note `velta_send_candidates` already applies `velta_karma_sort` through `upstream_sorted_transports`; only the cooldown filter was missing from retry picks.
- **Pin reconnect without dropping healthy live sessions:** `velta_reconnect_for_pin(pin, bound, &velta_connect_failed)` is true only for `pin != bound` and no `velta_connect_failed` entry for `pin`. A newly chosen pin (never failed since connect) still drops a live non-pin connection and reconnects immediately. A pin that failed before (in or past `VELTA_PIN_BACKOFF` = 300 s) no longer forces a disconnect of a healthy live bound session every 5 minutes; it is retried on the next natural fresh connect, with `velta_pin_first` putting it first again once backoff expired.

Tests: `test_velta_karma_weight_network_unreachable`, `test_velta_other_relay_skips_cooled`, `test_velta_reconnect_for_pin_keeps_live_bound` (all run under CI `test(velta)`). `docs/agents/relays.md` has the pool twin karma rate, blend, offline/transition freeze and `cleanStreak` probation rules.

## #1128 — apply paused-transport toggles to running IO

**Status: patched locally (quilt ops "#1128 …", 7 ops, 3 files), plus pool twin changes outside `core/`.** Closes the pool cold-standby IO-apply gap: `velta_set_transport_enabled` previously only wrote `ui.velta.disabled_transports` via `set_ui_config` (`set_raw_config`), so `scheduler.rs` inbox loops (`SchedBox`) were built with the new paused set only at the next IO start. Pool `applyRelayPoolActions` does not call `start_io`/`stop_io`, so cold-standby keepalive windows and fast swaps into paused standbys could promote a relay with no running IMAP loop.

Core ops:
- **`SchedulerState.velta_transport_apply_gen` (`scheduler.rs`):** `pub(crate)` `std::sync::atomic::AtomicU64` field (`#[derive(Default)]` already on `SchedulerState`, so `new()` unchanged). Counts transport-toggle change generations for debounce coalescing.
- **`velta_set_transport_enabled` debounced apply (`transport.rs`):** reads current disabled list into `before`; if `disabled == before` after mutation returns `Ok(())` with no SQL write and no restart spawn (idempotent toggles never restart IO). On change writes config as before, then increments generation, clones `Context` into a spawned task that sleeps 500 ms and calls `context.restart_io_if_running()` only when its captured generation still equals the current counter. Uses core's own `restart_io_if_running()` (`context.rs`) — no-op on stopped/paused IO, restarts via `scheduler.restart` (one `inner.write()` guard held across stop+start after the hardening below) in its own task with no caller locks held. Pool batches call `setTransportEnabled` sequentially within milliseconds → coalesce into one IO apply within ~0.5 s; manual Relays toggles apply within ~0.5 s too.

Test: `scheduler::velta_io_apply_tests::test_velta_transport_toggle_applies_to_running_io` (runs under CI `scheduler::` and `test(velta)` filters) starts IO on `TestContext::new_alice()`, pauses its transport and asserts its inbox loop disappears without an external IO call while `is_running()` stays true, asserts an idempotent repeat toggle leaves generation unchanged, resumes and asserts inbox loop returns, then stops IO and asserts a later toggle never starts it (still not running after 700 ms). `docs/agents/relays.md` and `docs/agents/quilt-ops.md` updated.

Follow-up hardening (4 more ops → 7 ops across 3 files):
- **Atomic `SchedulerState::restart` (`scheduler.rs`):** previously `is_running()` (read lock, released) → `stop()` (write lock, released) → `start()` (new write lock). A `stop_io()` queued behind `restart`'s in-flight `stop()` saw `Stopped` (no-op) and returned, then `restart`'s `start()` started IO again — undoing a concurrent `stop_io()` (app backgrounding, shutdown). Now `restart` holds one `inner.write()` guard and calls `do_stop` + `do_start` directly (same lock pattern as `start`/`stop`/`pause`), also covering upstream callers `configure.rs` and `autorelay.rs`. Concurrent `set_transport_enabled` calls on different addrs still read-modify-write the disabled list non-atomically (pre-existing #189 behavior, unchanged).
- **Docs/comments:** `Scheduler::start` paused-transport comment and jsonrpc `set_transport_enabled` rustdoc now describe the debounced restart on running IO instead of "next IO start".
- **Tests:** `test_velta_stop_during_debounce_keeps_io_stopped` (toggle then `stop_io` inside the 500 ms debounce window; IO stays stopped past the deadline) and `test_velta_restart_atomic_vs_queued_stop` (holds `inner.write()` guard, queues `restart` then `stop` behind fair-RwLock FIFO order, drops guard and asserts IO ends stopped — fails on the old lock-dropping `restart`, passes on atomic `restart`).

## #1174 — staged backup restore keeps encryption on failed import (Refs #1174, pbuzdin/velta-core#5)

**Status: patched locally (quilt ops "#1174 ...", 4 new ops, 1 file; plus shortened marker on quilt #22-attachment hunk 21).** `import_backup_stream_inner` unpacked blobs into the live blobdir and ran `context.sql.import` on the live DB before `check_backup_version` and migrations. On failure it closed `context.sql`, deleted `context.sql.dbfile` and reopened with `""` — on an unconfigured SQLCipher profile opened with a key (Velta raw DEK via `set_velta_db_key`) that dropped encryption (`is_encrypted` → `Some(false)`), and a retry restored into plaintext. Blobs and DB content were also overwritten before validation.
- **Staging:** `import_backup_stream` builds a temporary staging `Context` (`tempfile::tempdir()` + `ContextBuilder`) and runs unpack, `sql.import` (backup passphrase), `check_backup_version` and `run_migrations` on staging. `ProgressReader` progress still goes to the live context; staging events stay on staging's channel. Staging pool is closed and its temp dir removed on both success and failure — no per-file cleanup needed and no half-unpacked leftovers in the live blobdir.
- **Commit:** only after staging succeeds, `commit_staged_backup` copies staged blobs to `tmp-imex-<rand>` files in the target blobdir and `fs::rename`s them under `attachment_migration` lock (serialized against background `migrate_plaintext_blobs` from `Context::open`; newly added blobs removed if commit fails), then imports the unencrypted staged DB into the already-open live pool via `context.sql.import(staging_db, "")` (SQLite `sqlcipher_export` into `main` keeps `main`'s key — target pool never closed, never reopened with `""`, `is_encrypted` unchanged). Target `run_migrations` and post-import steps run on real context; `ImexProgress(999)` and `AccountsItemChanged` emitted in original order; inner error context strings unchanged.
- **Existing marker:** quilt #22-attachment hunk 21's `applied` marker spanned the deleted failure-reopen tail and old `if res.is_ok()` blocks. Shortened to `crate::blob::migrate_plaintext_blobs(context)` (present in both old and new text, absent from hunk 21 `anchor`); `anchor`/`text` unchanged so fresh apply and `tree-check` are unaffected and `apply` stays idempotent (`0 applied, 424 already present`).
- **Tests:** `imex::tests::test_velta_failed_import_keeps_encryption_and_retry` and `test_velta_failed_import_keeps_original_db_and_blobs` — names `test_velta_*` so monorepo CI `test(velta)` runs both. Both fail on pre-fix code with `is_encrypted` `Some(false)` and pass with fix. `core/src/imex.rs` byte-identical to pbuzdin/velta-core#5 (`7319c392`).
quilt 424 ops / 56 files.
## #1161 — Group chat permalinks: "#C<8hex>" cross-device group references
**Status: patched locally (quilt ops "#1161 …", 3 ops, 3 files).** A group member can point at another group with `#C` + the first 8 lowercase hex chars of SHA-256 over `"velta-chat-ref:" + grpid` (domain-separated from `#V` message refs). `grpid` is the `Chat-Group-Id` shared by all members on all devices, unlike the local `chats.id`. `chat::chat_ref_hex` computes it; `chat::normalize_chat_ref` accepts `#C`/`#c` or bare 8 hex (case-insensitive; bare `c` is never stripped as a prefix because `c` is a hex digit). `get_chat_ref(account_id, chat_id) -> Option<String>` returns the bare 8 hex for a non-blocked `Chattype::Group` with non-empty `grpid` (else null). `find_chat_by_ref(account_id, ref_hex) -> Option<u32>` scans the account's non-blocked groups (`ORDER BY id`, oldest wins on a 32-bit collision) and returns the caller's own local group `chat_id`, or null — never resolving `#V` tokens, 1:1 chats, channels or blocked groups. Web renders `#C…` outside URLs/code as a `.msg-ref.chat-ref` chip that opens the resolved group via `onOpenChat` (toast when not a member), and group info has a copyable "Group reference" row. Group join for non-members still uses invite links/QR (out of scope). Test: `chat::chat_tests::test_velta_group_chat_ref` and `tests/chat-refs.test.mjs`.
quilt 423 ops / 56 files.
## #1164 — relay failover re-renders From and Autocrypt for the next relay (Refs #1130)
**Status: patched locally (quilt ops "#1164 …", 6 ops, 2 files).** `send_msg_to_smtp` rendered a queued message once, with the address of the relay connected at that moment, and `velta_send_trying_relays` (#391) resent that same payload through the next relay after a relay-class rejection. The SMTP envelope then used the new relay's address, but the outer `From`, the protected `From` and the `Autocrypt` `addr=` still named the previous relay, which a chatmail relay can reject with `Invalid FROM` (#1130). Later recipient chunks of the same queue entry reused the stale payload too.
- **`VeltaRendered` (`smtp.rs`):** holds the `QueuedMail`, the self keys, the rendered body and the address it was rendered for. Before each attempt, `for_connection` re-renders the queued mail when the connected relay's address differs; the Message-ID is the stored `rfc724_mid`, so it stays the same. A render error fails the message like a local SMTP error. With no connection nothing is sent, so nothing is re-rendered.
- **Call site:** `send_msg_to_smtp` keeps the cloned `QueuedMail` and passes `&mut rendered` for every chunk, so a chunk after a failover is rendered for the relay that sends it.
- **Not affected:** later wakes render the row again for the relay connected then; MDNs call `smtp_send` directly without immediate failover.
- **Marker:** the #391 op "rotate before the 30s idle" marker is shortened to `velta_send_trying_relays(context, chunk,`, since #1164 changed its arguments.
- Test: `smtp::smtp_tests::test_velta_failover_rerenders_from_for_next_relay` runs two local plaintext SMTP servers; the first rejects DATA with `550 5.7.1`, the second accepts. It checks the envelope senders, the outer `From`, the decrypted `From` and `Autocrypt`, the same outer and inner Message-ID, no leftover of the first address, and that the recipient can read the resent message. It fails on the old code (resent outer `From` is the first relay).
quilt 426 ops / 56 files.
## #1186 — hard byte caps on get_webxdc_blob and get_http_response (Refs #1186)
**Status: patched locally (quilt ops "#1186 ...", 8 new ops across 4 files (3 already quilted + `src/net.rs` re-export); shortened marker on #22-attachment `webxdc.rs` hunk 39).** `get_blob` (`core/src/webxdc.rs`) used `async_zip` `read_to_end_checked` (`read_to_end` + CRC32) with no size bound — full decompressed entry allocated before icon dimension checks, and `get_http_response` (`api.rs` → `read_url_blob` → `fetch_url`) used `response.collect()` with no limit and cached the body in `http_cache`. PWA catalog fallback still used `get_http_response` (Tauri already uses capped raw-byte `download_xdc_bytes` from #1012).
- **`get_blob` / `webxdc.rs`:** `get_blob(archive, name, max_bytes)` reads via `futures_lite` `take(max_bytes + 1)` so `buf` can never exceed `max_bytes + 1` bytes; errors with `"webxdc entry {name} exceeds {max_bytes} byte limit"` when `buf.len() > max_bytes`, otherwise verifies CRC32 via `reader.compute_hash() == expected_crc` (only called after EOF reached). Manifest callers pass `MAX_WEBXDC_MANIFEST_BYTES` (1 MiB), `get_webxdc_blob` main entry passes `MAX_WEBXDC_BLOB_BYTES` (32 MiB). `webxdc_tests.rs` untouched (tests appended as `mod velta_webxdc_cap_tests` in `webxdc.rs` to avoid touching upstream `webxdc_tests.rs`).
- **`net/http.rs`:** original `fetch_url` becomes thin wrapper `fetch_url_with_limit(..., None)` so all upstream callers keep identical behavior and `http_cache` writes. `fetch_url_with_limit` with `Some(max)` checks `Content-Length > max` before body read, loops `body.frame().await` and bails once `buf.len() + data.len()` would exceed `max` (`saturating_add`), and skips `http_cache_put`. New `pub async fn read_url_blob_capped(context, url, max_bytes)` calls it uncached so oversized cached rows cannot be loaded either.
- **`api.rs`:** `get_http_response` calls `read_url_blob_capped` with 32 MiB `MAX_GET_HTTP_RESPONSE_BYTES` (matches frontend `MAX_APP_BYTES` and Tauri `download_capped` 32 MiB). Return shape `HttpResponse` unchanged.
- **`net.rs`:** `pub use http::{...}` adds `read_url_blob_capped` so `deltachat::net::read_url_blob_capped` resolves from `deltachat-jsonrpc` (`http` module itself is `pub(crate)`).
- **Existing marker shortened:** #22-attachment `webxdc.rs` hunk 39 `applied` marker contained old 2-arg `get_blob` signature; shortened to `async fn get_blob(archive: &mut BlobZipReader` (present in old 2-arg and new 3-arg lines, absent from hunk 39 `anchor` which still names `SeekZipFileReader<BufReader<File>>`); `anchor`/`text` unchanged so fresh apply/tree-check unaffected and `apply` idempotent (`0 applied, 428 already present`).
- **Tests (all `test_velta_*`, CI `test(velta)` runs all 5):** `test_velta_webxdc_blob_rejects_over_limit_entry` (256 KiB deflate entry against 1 KiB cap), `test_velta_webxdc_blob_keeps_valid_entry_with_crc`, `test_velta_capped_http_rejects_content_length_before_reading_body` (server sends headers with 1 MB Content-Length then holds socket open 10 s; client must error within 3 s without waiting), `test_velta_capped_http_rejects_stream_over_limit_without_length` (64 KiB no-length stream vs 4 KiB cap within 5 s), `test_velta_capped_http_accepts_within_limit`.
quilt 428 ops / 57 files.

## #1177 — sidecar RPC trace redacts payloads (Refs #1177)

**Status: patched locally (quilt ops "#1177 ...", 2 ops, 1 newly quilted file `core/deltachat-rpc-server/src/main.rs`).** With `RUST_LOG=trace` the sidecar previously logged full incoming/outgoing JSON lines, leaking request params (backup passphrases, mail passwords, outgoing message text), response results and `error.message` strings. Trace lines now carry method name, `duration_ms`, `status` (`ok`/`error`/`server_message`) and numeric error `code` only. Id→(method, Instant) correlation map is `Mutex<HashMap>` capped at 10,000 entries with 64-char method names formatted `{:?}`; poisoned lock or non-object JSON skips trace logging without affecting RPCs. Envelope parse runs only under `log::log_enabled!(log::Level::Trace)`. Mirror PR in `pbuzdin/velta-core`. Tests run in the `rpc-server` test suite.
quilt 477 ops / 64 files.

## #1180 — encrypted backup detection across short reads (core/src/imex.rs, core/Cargo.toml, core/Cargo.lock)

**Status: patched locally (quilt ops "#1180 ...", 9 ops, 3 files already in quilt).**
`import_backup_stream` checked `ENCRYPTED_BACKUP_MAGIC` with a single
`fill_buf()`, which may return fewer than 16 bytes on a network stream, so a
short first read could treat an encrypted backup as a plaintext TAR and fail
the restore. The prefix is now collected across reads (stopping at EOF for
tiny or empty inputs), compared with the magic, and chained back in front of
the reader. The two `key.fill(0)` wipes of the derived backup key now use
`zeroize`, added as a direct dependency (already in `Cargo.lock`). Test:
`test_encrypted_backup_detected_with_short_reads`. Because the new ops changed
text inside two older ops, the #1179 imex.rs #4 marker is now the
`BufReader::new(backup_file)` line and the #22 Cargo.lock hunk 1 marker drops
its trailing `]`. Refs #1180.

## #1179 — fully encrypted backup including attachments (Refs #1179)

**Status: patched locally (quilt ops "#1179 ...", 9 ops across 4 files — `imex.rs`, `Cargo.toml`, `Cargo.lock`, jsonrpc `api.rs`).** Adds `ImexMode::ExportEncryptedBackup = 13` and JSON-RPC `export_encrypted_backup` alongside unchanged `export_backup` (standard TAR default kept). Outer container is Argon2id (19 MiB, t=2, p=1) + AES-256-GCM with 64 KiB chunks, LAST flag and AAD binding header/index/flags over the standard inner SQLCipher backup TAR (inner DB encrypted with the same passphrase). Inner TAR is piped into encryption so plaintext tar/blobs never touch disk. `import_backup` auto-detects outer magic and both formats; first-chunk AEAD auth runs before inner import. Tauri desktop/Android export pane adds **Fully encrypt backup (database and attachments)** checkbox (default unchecked, hidden on PWA, empty passphrase blocked with toast); `app/js/core-watchdog.js` timeout list includes the new RPC. `mock-core.js`/`rpc-core.js` lockstep maintained per JSON-RPC rules. `docs/agents/security-model.md` updated. Mirror PR in `pbuzdin/velta-core`.
quilt 477 ops / 64 files.

## #1183 — SQLCipher-resident FTS5 trigram substring index for global search (Refs #1183)

**Status: patched locally (quilt ops "#1183 ...", 3 ops across 4 files including newly quilted `core/src/context/context_tests.rs`).** Global `Context::search_msgs` for ≥3-character literal queries without `%`/`_` pre-filters via contentless-delete FTS5 `trigram case_sensitive 0` table `msgs_velta_search_fts` (`content=''`, `contentless_delete=1` — no `_content` shadow table duplicating message text; `MATCH` escaped phrase on trigram index) and then applies the unchanged exact `IFNULL(m.txt_normalized, m.txt) LIKE ?` predicate, visibility filters, ordering and `LIMIT 1000`; on query `Err`, incomplete backfill, or short/wildcard queries it falls back to untouched legacy SQL. Migration (no `dbversion` bump) does fast DDL only (drop legacy v1 default-content table/`_content` once and create contentless-delete table + `hidden=0` sync triggers); initial backfill runs in throttled 1000-row keyset `INSERT OR REPLACE` transactions outside the open-blocking transaction (`contentless_delete=1` makes per-row replace atomic and idempotent), with progress cursor `velta_msgs_search_idx_v2_pos` and atomic completion marker `velta_msgs_search_idx_v2='1'`, serialized across spawns by one async mutex. Until marker `'1'`, `search_msgs` uses legacy LIKE so partial indexes never serve incomplete results. `PRAGMA schema_version` bump lives only in `sql.import()` (startup perf follow-up Refs #1185), and backfill DML never bumps `schema_version`. Now 5 ops across 4 files (`sql.rs` added). Tests: reference-equivalence sweeps incl. non-ASCII case-fold and special-character queries, hidden transitions via MATCH index scans, v1 `_content` drop upgrade, chunk cursor resume and page-count comparison, SQLCipher at-rest plaintext absence + reopen + backup import concurrent pool, and `#[ignore]` 1M benchmark. Index lives inside the encrypted DB file (at-rest protection unchanged). Mirror PR in `pbuzdin/velta-core`.
quilt 477 ops / 64 files.

## #799 follow-ups — bounded history seeks and batch chat-list hydration (#1173, #1175)

**Status: patched locally (updates existing `#799` ops; see `quilt-ops.md` row `#799` for current 17-op row).** `#1173` replaces `COUNT(*)`/`OFFSET` work in `history_around`/`history_from`/`history_before`/`history_after` with bounded `(timestamp, id)` index seeks on `msgs_velta_chat_ts_index` and row-value predicates plus `SELECT 1 … LIMIT 1` existence checks (`test_velta_chat_history_window_seek_sweep`). `#1175` changes `get_chatlist_page` to hydrate only the first 50 items (`CHATLIST_FIRST_SCREEN`) while returning all ordered `ids` and makes `get_chatlist_items_by_entries` batch-load in 400-row chunks via bulk `IN`/`GROUP BY`/window `ROW_NUMBER()` SQL (each last message and contact loaded once; per-entry fallback on miss). 11 new ops for #1175. KMP `VeltaCore.kt` batches missing `items` in one `get_chatlist_items_by_entries` call and falls back on older cores (`ResumeSessionTest`).
quilt 477 ops / 64 files.

quilt 475 ops / 64 files.

## #1214 — bounded newest-first message search SQL and RPC (Refs #1214)

**Status: patched locally (quilt ops "#1214 ...", 3 ops in already-quilted `context.rs`, `context_tests.rs`, `deltachat-jsonrpc/src/api.rs`).** Additive `search_messages_bounded` / `Context::search_msgs_bounded` returns at most `min(limit, 1000)` newest-first ids using SQL `LIMIT` (trigram FTS prefilter for >=3-char literals; `(chat_id, timestamp, id)` newest-first scan for 2-char/wildcard chat queries, `id DESC` global). `search_messages` is unchanged for KMP/CLI/desktop. Web `rpc-core.searchMessages` uses the bounded page, falls back on `-32601` (fixing the global `slice(-limit).reverse()` oldest-of-1000 inversion), and supports `AbortSignal` local waiter cancellation that skips stale `get_messages`. `openChatSearch` aborts prior runs on keystroke and modal close. Tests: `test_velta_search_msgs_bounded`, `tests/search-bounded.test.mjs`.

## #1164 follow-up — sending borrows the queued mail instead of cloning it (Refs #1165, #1164)
**Status: patched locally (quilt ops "#1164 ... (mimefactory.rs)", 9 new ops in `mimefactory.rs`; the #1164 `smtp.rs` ops and the MDN call in the #896 `smtp.rs` whole-file op updated).** #1164 kept the `QueuedMail` so failover can render it again, but `render_queued_mail` took it by value, so `send_msg_to_smtp` cloned the whole `QueuedMail`, including `raw_message` with attachments, on every send, and `VeltaRendered::for_connection` cloned it again on each failover re-render.
- **`mimefactory.rs`:** `render_queued_mail(queued_mail: &QueuedMail, ...)`. The unencrypted path copies `raw_message` once into the output (it was moved before), the encrypted paths append the borrowed bytes as before, and `rfc724_mid`, the recipient keys and the broadcast secret are cloned (small). The test helper passes `&queued_mail`.
- **`smtp.rs`:** `send_msg_to_smtp` passes `&queued_mail`, `for_connection` passes `self.queued_mail`, and the MDN send passes `&queued_mdn`.
- Test: `smtp::smtp_tests::test_velta_failover_rerenders_from_for_next_relay` and the SMTP and mimefactory tests pass.
quilt 484 ops / 64 files.
