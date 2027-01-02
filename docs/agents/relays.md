# Relays — agent notes

Extracted from AGENTS.md. Everything about the multi-relay UI in app.js.

## Relay status line (`#relay-line`)

Thin strip below the sidebar header; one equal-width segment per configured
relay (up to `MAX_RELAYS = 5` in the core, `configure.rs`), each colored by
that relay's own status — green connected / yellow connecting or retrying /
amber unreachable-for-new-connections (#76) / amber **delayed** (#102: relay
up, SMTP retrying — the combined title reads "Sending delayed — the relay is
retrying", raised by send-pipeline Warning/Error diagnostics via
`isSendFailureDiagnostic`, cleared on `smtp-message-sent` or connectivity
3000+, error toasts throttled to one per 60 s by
`createRelaySendErrorState` in diagnostics.js) / grey **offline** (probe
failing past the 10 min `RELAY_OFFLINE_AFTER_MS` grace — a relay down for
days is a fact, not an active problem; overrides every core state including
stale-green) / red down / blue demo or local-chat mode. Per-relay status
comes from parsing the core's
`get_connectivity_html` (the only per-transport status the core exposes;
ceiling noted in `parseConnectivityHtml`). With one relay the line is the
old single bar; the combined `get_connectivity` view drives the 45 s
NotConnected grace and the line's overall semantics. Animated dashes while a
message is in flight to the relay (driven by rpc-core's `send-activity`).

**The core's dot is a LAST-SESSION-STATE, not live reachability** (#76): an
established IMAP session keeps a relay green while the relay refuses new
connections — seen live with a relay dead for new TLS reported "Connected"
for hours. `refreshRelayStatusInner` therefore schedules a shell-side probe
per relay domain (`probe_relay`, lib.rs — a real TLS request via ureq, 6 s
timeout; a bare TCP connect is useless behind a fake-IP VPN, the local proxy
accepts instantly). Any HTTP response counts as reachable; a transport error
downgrades a core-green segment to `data-state="unreachable"` (amber, seg +
chip) with the tooltip suffix "not accepting new connections (web check
failed)". Probe entries carry `failedSince` (the first consecutive failure,
preserved across the 60 s re-probe cycles): once a relay keeps failing for
`RELAY_OFFLINE_AFTER_MS` (10 min), `relaySegmentDisplayState` drops the
segment to `data-state="offline"` (grey seg + chip, tooltip "offline (not
accepting connections for a while)") — including core-red, since the probe
is ground truth for reachability. A passing probe clears `failedSince` and
the segment recovers on the next render. Probes run at most once per domain
per 60 s (`relayProbeCache`);
a 60 s `setInterval(refreshRelayStatus)` drives them while the core is
silent. `parseConnectivityHtml` now also captures the SMTP dot the core
renders OUTSIDE the transport `<li>`s ("Outgoing messages" section — the
per-transport loop can't see it) and the sending relay's segment inherits
it worst-of. The HTML
parsing (segments + SMTP dot + smtp-via) is pinned by
`tests/relay-connectivity-parse.test.mjs`, and the offline escalation by
`tests/relay-offline-state.test.mjs` — both run the production functions
via the slice harness.

## Send failover status + strict pin (#286)

`app/js/relay-failover.js`: `sendFailover(pin, smtpVia)` is non-null when
the SMTP loop is bound to a relay other than the pin. The Relays modal then
shows a `.relay-failover` status banner (role=status, `--text` on
`--bg-sidebar`, the `.load-error` surface) reading "Sending via X — Y
failed". The sending segment's tooltip says the same, and
`createFailoverLog` writes one diagnostics line when the fallback starts,
changes or ends. The checkbox "Only send via the pinned relay" stores
`ui.velta.send_strict` ("1"/unset, per device) and is read by core patch
#288 (quilt #30): no failover for sending, receive unchanged. With strict on
and the pin not OK, the banner reads "Only sending via X — it is not
reachable, messages wait for it". Tests: `tests/send-failover-286.test.mjs`.

## Relay detail chips (`#relay-detail`)

Reworked in 1.4.52 from a stacked detail bar into one chip per relay-line
segment. Absolutely positioned ABOVE the line (`bottom: 100%` inside
`.relay-zone`, z-index over `.sidebar-head`) so it covers the sidebar
header — never the chat list or the category chips below the line (the old
below-the-line bar covered them on desktop hover and mobile pull-down).
The chip row reuses the line's flex template (equal widths, same gap), so
each chip sits directly above its own segment.

Chip content is info-only: the masked domain plus the quota percent —
`chat.example.uk` renders as `cha*.uk · 55%` (`maskRelayDomain`: first
3 chars, one asterisk, TLD visible); the old `<meter>` gauge is gone and
the percent text carries its warning colors instead (green < 70, amber
70–90, red > 90 via `data-level`). Status text ("· connecting") appears
only when the relay has no quota line to show. Unmasked domain, status text and the
full quota line ride the `title` tooltip; chip borders mirror the segment
state — red down, amber #76 unreachable, grey offline.
The relay SELECTED for sending is the transport the SMTP loop is actually
bound to (#79): the vendored core exposes it as `<span class="smtp-via">`
in the connectivity HTML's Outgoing section (VENDORISSUES entry 10 —
re-apply on core upgrades); `parseConnectivityHtml` surfaces it as
`smtpVia` and the envelope + dashes key to its domain. On failover the
marker follows the messages and moves back on reconnect. **Rotation is
covered too**: the core re-elects a transport on disconnect/failure (2.63
made it deterministic — #8797 resets the loop's `transport_id`, and it
reconnects to the most recently successful transport first), and the
marker keeps telling the truth because `smtpVia` is re-read on every
relay-status refresh (ConnectivityChanged, boot, account switch, and the
60 s probe interval — a fully silent rotation can show the old envelope
for up to a minute; the next refresh is always exact). When the marker's
domain differs from the configured address the diagnostics log tags the
send line with "(failover)". Old cores report
nothing and the envelope falls back to the displayed sending address
(`state.account.addr`'s domain — the pin, else `configured_addr`, or the only relay when unmatched) — the
wasm core's patch series has no #10 equivalent yet (fold into #112), so
the PWA runs on that fallback. Demo/
local mode is never marked. The envelope marks identity, not activity — the
line's animated dashes stay the messages-in-flight signal — but its color
reports SMTP-loop health via `data-smtp`: green ok, amber retrying
(`connecting` or the #102 delayed state), red down, grey unknown (old core
without the #79 patch). Revealed by
hovering the line (desktop) or pulling down at the top of the chat list on
mobile (touch listeners on `#chat-list`); hides itself after a few
seconds. Quota comes from the connectivity page's `quota-list` (same
HTML-parsing ceiling as the segments — the transport `<li>`s nest the quota
`<ul>`, so `parseConnectivityHtml` slices the transports section and
matches each transport to the next `<li class="transport">` / end of
section; a first-`</li>` match silently truncates the quota).

## Multi-relay manager (`openRelaysModal`)

Reached from the drawer's "Relays of this profile…" — the single entry
point (group/channel info sheets deliberately show no relay rows; the
account transports are identical on every group and relay management is
account-scoped). The GROUP INFO MEMBERS list shows each member's relay
domain as the row subtitle with the full address in the tooltip (#72 —
the "which relay is everyone on" read; core 2.62 exposes one address per
contact via `get_full_chat_by_id` + `get_contacts_by_ids`). Previously
the profile modal also carried relay row(s)
— a single `Relay:` row for one transport, a collapsed `Relays (n)`
details list for several (`showChatInfo` renders them; 1:1
contact profiles instead show the contact's own relay from their address,
since the core exposes no per-contact relay list; the self profile keeps
its transports list). `list_transports` for
the list; `delete_transport` for
removal — immediate since core 2.60.0: the core refuses only the *last*
relay, re-elects the sending transport as needed and informs contacts via
keyupdate messages; `transports-modified` events refresh the modal and the
status line live. `add_transport_from_qr` with `check_qr` validation and
`configure-progress` step UI for adding.

Demo mode: MockCore carries a relay surface (`relayDomains` +
`listTransports`/`setSendRelay`/`deleteTransport`/`getConnectivityHtml` +
`setTransportEnabled`/`listTransportStates`),
so the Relays modal is fully demoable — the second demo relay renders
as unreachable, which exercises the stale-transport hint.

**Add relays automatically (quilt #23).** Upstream `init_transports` turns
`Config::Autorelay` on and onboards extra transports from a hardcoded
candidate list until the profile has three. Velta defaults it **false**
and exposes the switch in this modal (`setConfig("autorelay", …)`). A
one-time JS migration (`RpcCore.migrateAutorelayDefault`, marker
`velta-autorelay-default`) flips legacy profiles off.

**Disable / Enable (quilt #24, #189).** Each card can pause a relay
without deleting it. Paused addrs live in `ui.velta.disabled_transports`
(JSON, per device, like the send pin). Sends drop them immediately; on running IO inbox
loops rebuild after a 0.5 s debounced restart (#1128), and
`background_fetch_any` skips them at load. A send
pin naming a paused relay is voided. RPCs `set_transport_enabled` /
`list_transport_states`; old cores hide the toggle. All paused = the
profile is offline by choice.

## Deep links

`addRelayFlow` also takes a preset code, so a clicked/pasted `dcaccount:`
deeplink (`handleDeeplinkFromUrl` → `chooseRelayOrNewProfile`) can offer
"add the relay to this profile" alongside the legacy "create a new profile"
path (`addAccountFromInvite`). Android registers the raw
`dcaccount:`/`dclogin:`/`dcbackup:` schemes as intent filters; raw scheme
URLs are opaque (no query/hash to parse), so `extractInviteLink` matches
them with a regex and `extractBackupLink` routes `dcbackup:` deep links
into `receiveSecondDeviceProfile` (presetCode).

## Sending relay

**Pin (web "Set as sender" / KMP "Use for sending", VENDORISSUES #11, re-keyed 2026-10-10).** The
user chooses the sending relay. The choice is stored in the Velta-owned ui
config key **`ui.velta.send_transport`** (the transport's addr; `ui.*` keys
are stored verbatim by the core, per device, NOT synced, included in
backups). `rpc-core.setSendRelay(addr)` writes it; core patch #11
(`smtp.rs`) reads it on every SMTP connect:

- **Order:** pinned transport first, then upstream's order (most recently
  successful first, chatmail/core #8771, in 2.63) as failover, then the
  relay score below. No pin, an
  empty pin, or a pin naming a removed transport = pure upstream order.
- **Dead-pin backoff:** a connect failure and a send rejection (an SMTP
  reply after a successful connect) both start `VELTA_PIN_BACKOFF` (5 min).
  During that window the pin is tried last, after every other relay. A
  successful connect clears it. The in-memory map is lost on I/O restart
  and re-seeded from the `smtp_failure` row. A connect failure writes that
  row only after 3 failures in a row, so one blip does not stick.
- **Same burst:** a relay-class send error (4xx, a network drop, or a 5xx
  other than recipient 5.1/5.2) tries the next relay immediately. The last
  SMTP reply is kept on the message (300 chars at most) and shown if the
  retry limit is hit. Strict pin still tries only the pinned relay.
- **Out of relays:** if every relay tried in that wake refused the message
  for good (a permanent reply about the relay), the message fails at once
  with the last reply. On a single-relay account that is every permanent
  rejection. A transient reply, a dropped connection, or a relay that could
  not be reached keeps the message waiting for the next wake.
- **Last relay error:** `ui.velta.smtp_last_error` holds, per relay address,
  the last connect error or SMTP reply (300 chars at most). A successful
  connect or send clears that relay's entry. The Relays screen reads it.
- **Retry on another relay (#394):** a failed bubble can re-queue that one
  message on a chosen address (`Param::VeltaSmtpBind`). An empty choice
  picks the next relay in this send order, skipping the address in Sent via,
  paused relays, and (while an uncooled candidate remains) cooled relays
  (#1122), and refusing when strict pin is on. While the bind is set
  the wake dials only that relay. The bind lasts for that one send: it goes
  when the message is sent and when the send fails for good, and a plain
  retry drops it. If the bound relay does not connect, the row waits for
  the next wake like any other retry and the messages behind it are still
  sent. A connect that fails before any relay accepts the session spends
  no budget when the row is not bound: offline, all relays paused, and
  relay outage all return one connect error, so the row stays queued with
  `retries` at 0 and the message goes out on reconnect (#856); only a
  bound row — and a relay rejection after a connect — moves the counter.
  While every IMAP connection is in error nothing is dialed at all; the
  next IMAP login wakes the SMTP loop, and queued work also looks again
  every 30 s (#898). A row that fails locally after the connect (it does
  not load or render) spends the same budget as a relay rejection and does
  not hold the rows behind it.
  With IMAP up and SMTP down, one pass dials each relay once for all
  unbound rows together, read receipts included; a bound row still gets its
  own attempt. The pause between such passes grows with the outage, from
  30 s to 10 min (#898); an IMAP login, a new message or `maybe_network`
  ends it early.
  While the platform reports a network the composer offers the same dialog
  once an own send in the open chat has been pending for 20 seconds
  (`#btn-other-relay`; hidden while `navigator.onLine` is false in the
  webview). The core's `get_connectivity` is not the gate — relays
  refusing and no network both land near 1000, and relays refusing is
  when picking another relay helps. A message already queued is not
  queued again: a second copy would finish on the live relay and drop the
  bind, so the button would leave the sending relay unchanged. The live
  SMTP attempt is aborted and that same row dials the bound relay. The
  chosen address is also stored as the send pin, so new messages try that
  relay first. The order starts from `velta_send_candidates` (`upstream_sorted_transports`
  with `velta_karma_sort` applied, then pin first — or last during the 300s
  backoff — and paused/strict filters); the automatic ("Next relay") pick in
  `velta_other_relay` then skips cooled relays while an uncooled candidate
  remains (#1122). Filtering cooled rows happens in `velta_other_relay`, not
  `velta_send_candidates`, so a cooled bound relay stays "available" to
  `velta_prepare_bind` and waits out its cooldown instead of failing the
  message for good. The always-on composer tray is not built.
- **Return to the pin (#1122):** when a connection is live on another
  transport, `velta_reconnect_for_pin` drops it and reconnects with the pin
  first only if the pin has no `velta_connect_failed` entry since its last
  success (e.g. the user just pinned it). A pin that failed before — in or
  past its 5-min backoff — is tried first again on the next fresh connect
  once `VELTA_PIN_BACKOFF` expires (`velta_pin_first` unchanged), but backoff
  expiry alone no longer drops a healthy live connection to redial a
  repeatedly failing pin every 5 minutes.
- **From:** in 2.63 the SMTP envelope AND the rendered From header use the
  addr of the transport the loop is bound to (`smtp.from`, set in
  `Smtp::connect`), so From follows the pin (and a failover). On 2.63
  `setSendRelay` ALSO sets `configured_addr` (the core validates that the
  addr is a configured transport; it is the self-contact/"primary" address
  the UI shows). Upstream #8711 (draft) removes `ConfiguredAddr`: then
  `set_config("configured_addr")` fails with "unknown key", rpc-core
  catches exactly that and writes only the pin; From still follows the
  bound transport, while the core's self-contact address becomes the oldest
  transport (`get_primary_self_addr` = first transport by id).
  Since #1164, immediate failover (#391) also re-renders the queued
  message for the next relay before resending it, so the outer and
  protected `From` and the `Autocrypt` address follow that relay while the
  Message-ID stays the same. Before, the resent payload kept the previous
  relay's address and could be rejected with `Invalid FROM` (#1130).
- **Displayed sending address** (`state.account.addr`, `rpc-core
  _sendAddr`): with `validate: true` (`getAccount`) an enabled pin that names
  a configured transport, else an enabled `configured_addr` (cores before
  #8711), else the first enabled transport (skips disabled candidates via
  `list_transport_states`; falls back to `configured_addr` / first transport
  when all are paused, and fails open when `list_transport_states` is missing
  or fails). With `validate: false` (drawer list) it returns the pin directly
  without RPC validation. KMP twin: `relaySendAddr(..., enabledByAddr)` +
  `liveSendPin` in `core/RpcModels.kt` (`relayCards` in `VeltaCore.kt`). Core
  refuses to dial a paused pin (`velta_pinned_transport` checks the disabled
  set), which is why disabled candidates are skipped (#1110).
- **Migration (once per account, flag `ui.velta.send_transport_migrated`):**
  before the re-key the pin WAS `configured_addr`. If the new key is unset
  and `configured_addr` names a non-first transport, it is adopted as the
  pin; a first-transport `configured_addr` is the core default, not a
  choice, and stays unpinned.
- **Removing** the pinned relay clears the pin (`deleteTransport`).

The segmented status line marks the relay the SMTP loop is ACTUALLY bound
to (#10 `smtp-via`), falling back to the displayed sending address.

**Switching sender (#1129):** no `Stop using for sending` demote button —
the old button called `setSendRelay` on the *first other transport* without
checking its health. Each non-sender, non-user-paused card instead offers
its own **Set as sender** (`data-sendvia`), which confirms then calls
`setSendRelay(tr.addr)` on that specific relay. Status pills separate
`Sending now` (bound `smtpVia` carrier) from `Default sender` (send pin).

**Live card status pill (#1129):** computed by `relayCardState` from core
`enabled`, pool `manualDisabled`/timers, IMAP/probe `effState`
(`relaySegmentDisplayState(st.state, probe, now)`), `isVia`/`isSenderPin`
and `classifyRelayError(lastErr)` — one of `Paused` (userPaused only),
`Unreachable`, `Send issue` (when `lastErr` present even if IMAP `ok`),
`Sending now`, `Default sender`, `connecting…`, `Receiving OK`. Status
color lives on the pill dot; pill text is `--text` on `--bg-hover` (WCAG AA).

## Relay score (karma, VENDORISSUES #393)

Each SMTP attempt on a relay leaves a weight in `velta_smtp_karma`. The last
10 hours reorder the relays that come after the pin.

- **Keys:** `ui.velta.karma` is the score blob the screens read, an object
  of `{addr: {s: score, n: samples}}` (`s` in `[-1000, 1000]` milli-units).
  `ui.velta.karma_salt` is the salt of the network key. Both are ui config:
  per device, not synced. The table is `velta_smtp_karma` (`transport_id`,
  `network_key`, `at`, `weight`), made the first time a score is stored or
  read. `velta_karma_publish` only writes `ui.velta.karma` when the blob
  changed.
- **Weights:** success +1; 4xx and the fake-permanent 5.5.0 −2; timeout −4;
  connection refused, TLS and other 5xx −8. `NetworkUnreachable` and
  `HostUnreachable` (`io.kind()`, matched since #1122 — covers errno 101)
  weigh −4 (timeout class). Recipient 5.1.x / 5.2.x and a plain network drop
  with no SMTP reply are not stored. A name that does not resolve weighs
  like a timeout: the resolver keeps its own reason in the log only, so a
  relay whose domain is gone and a resolver that is down look alike.
  Connect-failure weights are held per wake and only stored by
  `velta_karma_flush_connect` if another relay connected in that wake or
  core connectivity is `Working`/`Connected`; stored negative weights also
  set a `velta_smtp_cooldown` entry.
- **Samples:** a relay moves only with 3 samples or more on this network.
  Under that it ranks 0 and keeps upstream's order.
- **Window:** 10 hours; a row ages out at 10 h. Since #896 the score is a
  read-time EWMA: a fresh sample keeps its full pull and an old one fades
  toward 0 with the time left in the window, so a relay that has not been
  tried comes back on its own. Karma never reads `smtp2` counters; each
  message gives up on its own 45-minute clock from `first_queued_at`.
  "Reset relay scores" under **More relay settings** in the Relays modal clears the scores
  (`reset_relay_karma`).
- **Network:** the key is `sha256(salt || local route address)`. The address
  is what a UDP connect to 192.0.2.1 / 2001:db8::1 picks as the source. No
  packet is sent. A public-IP change on the same LAN keeps the key. Wasm and
  any host where the probe fails share one `unknown` bucket.
- **Off for one relay:** with fewer than two relays that may send there is
  nothing to reorder, so no key is made, nothing is stored and nothing is
  published.
- **Limits:** on a fresh connect the pin goes first unless it is inside the
  300 s backoff, and strict pin is unchanged. The table and both keys are
  dropped from backups. "Retry on another relay" (`velta_other_relay`, #394)
  reads `velta_send_candidates` (`upstream_sorted_transports` **includes**
  `velta_karma_sort`, then pin/paused/strict rules) and since #1122 also
  skips cooled relays while an uncooled candidate remains. Explicit picks in
  the retry dialog still list cooled relays (user override) and
  `connect_configured` still leaves a bound `velta_only` row undialed with
  `NoRelayAvailable` while its relay is cooled.
- **Screens:** web shows the score after the address once `n >= 3`, with
  "Relay score {score} over the last 10 hours on this network" as the
  mark's aria-label. KMP shows the same mark and reads the same sentence to
  TalkBack.

## Smart relay pool (#1056, health gates #1110, karma/probation #1122)

Twins: `app/js/relay-pool.js` and KMP `ui/RelayPool.kt` (pure state machine,
kept behaviorally identical; tests `tests/relay-pool.test.mjs` and KMP
`RelayPoolTest.kt`). Pool state is per device/account (`velta-relay-pool:`),
not synced. Relay settings states this explicitly (pool choices stay on this
device and do not sync) so active-set differences across devices are not
reported as a sync bug. Pool owns **which transports are warm/enabled**
(`set_transport_enabled`); core owns **SMTP dial order and cooldowns**
(`velta_karma_sort`, `velta_smtp_cooldown`). Scores are not merged into one
model, but pool ranking consumes core's SMTP score via `coreKarma` (below).
**Pool is opt-in, default OFF** (`createRelayPoolState` / `RelayPoolState.enabled`
defaults `false`; explicit saved `enabled: true` honored) until the user turns
it on in Relay settings. `saveRelayPoolState` skips the `localStorage.setItem` /
`platform.setPref` write when serialized JSON is unchanged; JS `syncRelayPool`
accepts optional pre-fetched `{transports, states}` (`known`) and resolves
`sending` from `state.account.addr` (JS) / `card.sending` (KMP) — no extra RPC.

- **Enabled set vs active set:** pool's lever is `set_transport_enabled`.
  `reconcilePool` step 8 enables active relays (`activeAddrs`, default max 2),
  relays inside `drainingUntil` or `keepaliveUntil` windows, AND the core
  send-pinned (`sending`) relay unless pool `manualDisabled`: pool **never
  auto-disables the core send pin** and re-enables a pool-paused pin.
  `setSendRelay` (`rpc-core.js` and KMP `VeltaCore.setSendRelay`) also calls
  `set_transport_enabled(addr, true)` immediately to unpause core; web
  `[data-sendvia]` and KMP `setSendRelayNow` clear pool `manualDisabled` via
  `manualToggle(..., true)` and re-sync pool right away. Every other
  non-`manualDisabled`, non-`sending` standby is **paused in core as a cold
  standby** between 3–6 day keepalive sweeps or 60 s graduation probes
  (one at a time, `keepaliveIntervalFor`). Web modal
  `Pause`/`Resume`/`Wake for now` calls `setTransportEnabled` + `manualToggle`
  (pool opt-out is `manualDisabled`; `userPaused` in the view model separates
  user pause from pool cold standby — see modal card contracts above); KMP
  native card's `off` mark still reads `card.enabled`. Since #1128,
  `velta_set_transport_enabled` schedules a debounced (500 ms) IO restart via
  `context.restart_io_if_running()` when the disabled set actually changes (3
  quilt ops under `#1128` in `VENDORISSUES.MD`): generation counter coalesces
  one batch of `applyRelayPoolActions` toggles into a single IO restart, only
  while IO is running. Thus a swapped-in cold standby's IMAP loop / `SchedBox`
  and a keepalive window's inbox loop actually start within ~0.5 s instead of
  waiting for an unrelated IO restart, and manual `Pause`/`Resume` applies to
  running IO on the same debounce (one scheduler write lock
  across restart's stop+start, so a concurrent stop cannot be undone). Before #1128, `set_transport_enabled` only
  wrote `ui.velta.disabled_transports` raw config and toggled inbox loops only
  at the next IO start.
- **Manual overrides:**
  - `manualToggle(disable)` sets `manualDisabled = true`, clears `pinned`,
    drain and keepalive timers and removes from active; pool never auto-enables it.
  - `manualToggle(enable)` clears `manualDisabled = false` and opens a warm
    `keepaliveUntil = now + keepaliveWindowMs` window. It does **not**
    `manualPromote` or evict a healthy active relay. Without the keepalive window
    a re-enabled non-active standby would have no `shouldEnable` reason in step 8
    and get re-paused on the next sync (and `lastKeepaliveAt = now` blocks step 7
    keepalive for 3–6 days) (#1110 review fix). After the window ends, pool parks
    it with `disable` reason `keepalive_end` unless it landed in a free active slot.
    Keeping a specific relay pinned active in the pool is explicit **Keep active
    in pool** on web (`data-promote`, KMP **Promote** → `manualPromote`, sets
    `pinned = true` — user override, even for an unhealthy relay).
- **Pin is attribution, not health (#1110):** `reconcilePool` only fast-inserts
  `sendingKey` into a free active slot (and only gives it trim priority) when
  `sendingHealthy`: not `manualDisabled`, `enabled !== false` (JS) / `enabled` (KMP),
  `state` non-null and not in `UNHEALTHY_STATES` (`down`, `offline`, `unreachable`,
  `degraded`, `error`), and `probeOk !== false`. Unknown/unprobed or paused sending
  relays go through the normal fill instead. Step 3 fill sorts `pinned` → core
  `enabled` → promotion tier → `effectiveKarma` → config order. Promotion
  tiers (`promotionTier`, #1122): 0 = proven-clean (`isCleanObservation` and
  `cleanStreak >= PROBATION_CLEAN_REQUIRED`, or a paused/unknown standby with
  `state == null`, `probeOk !== false` and `cleanStreak >= 2`), 1 =
  probation-clean (clean now, `cleanStreak` still < 2), 2 = unknown/unprobed
  not yet graduated or known non-clean reachable state (`delayed`,
  `connecting`, `state == null` with `cleanStreak < 2`), 3 = unhealthy or
  `probeOk === false`. Tier beats karma, so an unprobed or dead high-karma
  relay cannot take a free slot ahead of a clean one, and tiers never leave
  a free slot empty while any candidate exists.
- **Pool karma signals (#1122):**
  - Continuous states accrue `KARMA_RATES_PER_HOUR` inside `reconcilePool`
    step 1 over elapsed time (`min(elapsed, KARMA_MAX_ACCRUAL_MS)` with
    `KARMA_MAX_ACCRUAL_MS` = 15 min, so a long background/sleep gap never
    dumps hours of penalty at once) after 12 h half-life decay toward 0:
    `uptime` +4/h (`state === "ok"` and `probeOk !== false`), `delayed` −10/h,
    `degraded` −20/h, `unreachable` −30/h, `offline` −40/h, `down` −40/h
    (`probeOk === false` with another state maps to `unreachable`). Polling
    more often does not change the score; repeated calls at the same `now`
    accrue 0. Callers no longer run their own `recordKarmaSignal` loops.
  - `send_ok` (`KARMA_DELTAS`, +5) is a discrete event impulse: web's
    `smtp-message-sent` listener (`app.js`) and KMP's `SmtpMessageSent`
    handler (`AppModel.notePoolSendOk`, targeting `smtpVia` else `sending`
    card) call `recordKarmaSignal`. Retired never-emitted keys (`probe_ok`,
    `canary_ok`, `canary_fail`, `imap_error`, `smtp_error`) were removed from
    `KARMA_DELTAS` and are no-ops.
- **Core SMTP blend (`coreKarma`):** observations carry `coreKarma` = core
  `ui.velta.karma` `s` (`-1000..1000`) only for entries with `n >= 3`
  (`CORE_KARMA_MIN_SAMPLES`; web `parseCoreKarmaScores`, KMP `relayKarma`
  fetched fresh in `syncRelayPool`). `effectiveKarma` returns
  `clampKarma((local + clampKarma(s / CORE_KARMA_SCALE)) / 2)` (`CORE_KARMA_SCALE`
  = 10 → `s/10` is `[-100, 100]`) when `coreKarma` is finite, else local
  `karma`. `effectiveKarma` drives free-slot fill, active cap, `unhealthyActives`
  sort and `<= FAILOVER_KARMA_THRESHOLD` (−15) karma trigger, `healthyStandbys`
  sort and the `SWAP_HYSTERESIS_MARGIN` check. Core's `s` already filters
  recipient-only 5xx and offline connect misses, so pool does **not** parse
  `ui.velta.smtp_last_error` text (which includes recipient typos).
- **Penalty freeze & offline gates:** `reconcilePool` suppresses negative
  level accrual when `options.online === false` or `allActiveFailing`
  (`>= 2` prior active relays in `HARD_FAIL_STATES` or with `probeOk === false`).
  `online` is `poolOnlineHint(rawOnline, lastTransitionAt, now)`:
  `rawOnline` is `navigator.onLine !== false` on web, `networkAvailable` on
  KMP (on Android updated by `VeltaApplication.registerNetworkCallback`
  `onAvailable` → `true`, `onLost` → `cm.activeNetwork != null` (handoff-safe:
  `onLost(old)` can follow `onAvailable(new)`), plus an initial
  `cm.activeNetwork != null` call into `AppModel.onNetworkAvailable`; on
  desktop JVM `CorePlatform.poolNetworkAvailableHint()` checks non-loopback
  interfaces with an address and `syncRelayPool` applies it via
  `applyPoolNetworkHint()` only on value changes — link-up heuristic like
  Android's `activeNetwork != null`, not internet validation, and
  `null`/exception keeps the last state).
  `lastTransitionAt` updates on web `online`/`offline`/native `velta-network`
  and on every KMP network callback; on web the `navigator.connection`
  `change` event updates it only when `connection.type` is exposed and
  actually changed (`isConnectionTypeTransition`), since that event also
  fires on `rtt`/`downlink`/`effectiveType` jitter; for
  `NET_TRANSITION_FREEZE_MS` (15 s) after a local network transition the
  hint is `false`, freezing penalties and swaps. `reconcilePool` also passes
  `online` into `isDeviceOffline` (which gates auto-swap and keepalive start)
  on both clients — KMP no longer hardcodes `online = true`. Keeping
  `allActiveFailing` at `>= 2` is deliberate: with 1 active relay on a live
  network (`online: true`), a failure is treated as that relay's fault and
  still accrues karma penalties; single-active local loss is covered by the
  OS `online` signal and the 15 s transition window.
- **Probation (`cleanStreak`, #1122):** `isCleanObservation` requires
  `state === "ok"` and `probeOk !== false`. `coreKarma` is not consulted
  (a paused standby is not sent through, so a stale negative SMTP score
  would lock it out); `coreKarma` only affects ranking via `effectiveKarma`. In `reconcilePool` step 1 a clean observation increments
  `cleanStreak` (capped at `PROBATION_CLEAN_REQUIRED` = 2) and sets
  `lastCleanAt = now` only if `lastCleanAt == 0` or at least
  `CLEAN_STREAK_MIN_GAP_MS` (30 s) has passed since `lastCleanAt`; an unknown
  observation (`state == null` and `probeOk !== false`) OR transient
  `state == "connecting"` with `probeOk !== false` keeps both unchanged (no
  streak reset on connect churn); any other non-clean observation resets both
  to 0. Ungraduated standbys (`cleanStreak < PROBATION_CLEAN_REQUIRED`) get a
  keepalive graduation probe after `GRADUATION_PROBE_GAP_MS` (60 s) gap
  instead of waiting 3–6 days for their keepalive interval (step 7, one
  standby at a time), so a new or reset standby graduates in ~1–3 min rather
  than days/weeks; 3–6 day keepalive sweeps still apply to graduated ones.
  Stale probe guard (#1128):
  at `byKey` construction in `reconcilePool`, a relay with `enabled === false`
  and `state == null` (paused and absent from the connectivity page) gets its
  `probeOk` treated as unmeasured (`undefined`/`null`) because
  `scheduleRelayProbes` only probes `segs` — a cached `probeOk === false` on
  such a relay is stale from before pausing and would otherwise keep resetting
  `cleanStreak`, dropping tier to 3, and falsely applying the `unreachable`
  level penalty (−30/h) to a parked relay. Enabled relays with `probeOk ===
  false` keep the live failure signal (reset streak, known-unhealthy). Auto-swap
  (`healthyStandbys`, excluding standbys already swapped in during the current
  pass so one pass never swaps two actives into the same standby) requires
  `cleanStreak >= 2` and that the standby is not
  known-unhealthy (`state` not in `UNHEALTHY_STATES`, `probeOk !== false`) — a
  graduated paused standby with unknown state (even with a stale failed probe
  from before pausing) can swap in, while ungraduated or live-failing relays
  cannot. Hard-down unpinned active relays (`HARD_FAIL_STATES` or
  `probeOk === false`) run first in step 5a: they bypass **`SWAP_COOLDOWN_MS`**
  as well as `SWAP_HYSTERESIS_MARGIN` and the karma comparison, and all
  concurrently hard-down unpinned actives that can be filled (when `offline`
  gate allows) swap in one pass to distinct standbys — a second outage inside
  the 5 min cooldown no longer waits 5 min (still gated by `offline` /
  `allActiveFailing` device-offline detection). Soft degradation and ranking
  swaps (step 5b) keep `cooldownOk`, the margin and one swap per pass. Return
  `swapped` reports the first executed swap in the pass; step 8 failover
  reasons use the full per-pass swapped in/out key sets. Manual **Promote** bypasses probation
  (`pinned` first in fill, `allowAutoSwap: false`). Persistence: JS
  `parseRelayPoolState` must whitelist `cleanStreak` (clamped `0..2`) and
  `lastCleanAt` (`>= 0`); KMP `RelayPoolEntry` has defaults `0`/`0L` with
  `coerceIn`/`maxOf` in `parseRelayPoolState`. Round-trip tests cover both.

- **Shared twin vectors:** `tests/vectors/relay-pool-vectors.json` (generated by
  `node tools/gen-relay-pool-vectors.mjs`; `--check` verifies freshness) pins
  input state + observations + `poolOnlineHint` and expected `reconcilePool` /
  `recordKarmaSignal` transitions. Replayed by JS
  (`tests/relay-pool-vectors.test.mjs`) and Kotlin desktopTest
  (`RelayPoolVectorsTest.kt`, numeric tolerance `1e-5`). Any pool rule change
  updates both twins and regenerates the fixture in the same PR. Isolated
  `velta-kmp`-only build copies can set `VELTA_POOL_VECTORS_FILE` (or `-Dvelta.poolVectorsFile`)
  to the JSON path; full checkouts find it by walking up from `user.dir`.

## Do-not-regress

- The drawer's saved-relays bookmark list was removed — profile = identity
  (drawer), relay = property of a profile (Relays modal). Do not resurrect.
- The `transports-modified` listener in app.js (relay status line + any
  open Relays modal) must stay — it is the only signal for relay changes
  synced from another device.
- `refreshRelayStatus` keeps its coalescing: its own `get_connectivity`
  RPCs emit further ConnectivityChanged events, and the unguarded handler
  multiplied storms.

## No built-in Yggdrasil (#29, wontfix)

Closed 2026-09-30 as not planned. Do not embed a Yggdrasil node, and do not
add the "Proxies" drawer that issue asked for.

`core/src/net/proxy.rs` already sends all mail except local chat through
one proxy. `ProxyConfig` accepts HTTP CONNECT, HTTPS, SOCKS5 (`socks5://`),
and Shadowsocks (`ss://`). The keys are `proxy_url` and `proxy_enabled`.
The settings drawer does not read or write them, and that is intentional
after this close: a node on the device (yggstack, or the official Android
VPN) is the mesh endpoint. One proxy is global. A mesh-only SOCKS listener
breaks clearnet chatmail unless it also dials ordinary internet.

There is no small Rust crate that joins Yggdrasil and returns a TCP socket.
Every library that speaks the protocol is a node (key, `200::/7` address,
peers). Research: https://github.com/pbuzdin/velta/issues/29#issuecomment-5886901455.
- Sending dashes (`send-activity`, rpc-core `_trackSending`/`_untrackSending`):
  the terminal MsgDelivered/MsgFailed events can be LOST — the Android
  background poller consumes events while the app is hidden, a transport
  reconnect drops mid-flight events, and a pending message deleted before
  delivery never emits one — each stuck the dashes on until the next send
  or account switch (user reports: "stuck on sending animation"). rpc-core
  now force-clears after 90 s (`sendingBackstopMs` instance knob) and
  `reconcileSending()` re-checks the tracked ids against the core; app.js
  calls it on visibility resume and on `velta-core-status` connected.
  Pinned by `tests/send-activity.test.mjs`.
