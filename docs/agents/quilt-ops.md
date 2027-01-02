# Core quilt ops, Rust rules and module map

Moved from root AGENTS.md §4.1/§5.2/§6.1 on 2026-12-28 during the AGENTS budget
restructure. Machine source of truth for ops is `tools/apply-core-patches.py`; refer
to patches by GitHub issue number, not bare quilt op number.

## Per-op quilt table (verbatim from root AGENTS §4.1)

| Tracker (quilt op) | What | Files |
|---|------|-------|
| — (quilt #7) | animated WebP byte-exact — RETIRED at 2.63.0 (upstream #8777) | — |
| #163 (quilt #10) | SMTP loop's bound transport → `smtp-via` in the connectivity HTML (#79) | smtp.rs, scheduler.rs, scheduler/connectivity.rs, smtp_tests.rs |
| #164 (quilt #11) | "Use for sending" pin: `ui.velta.send_transport` first, upstream recency failover, 5-min dead-pin backoff; since 2.64 a server-rejected send (upstream `smtp_failure`) backs the pin off too, so upstream's fallback wins until the backoff expires / the pin connects / a send on it succeeds | smtp.rs, smtp_tests.rs |
| #1193 | Held non-fresh `MsgsChanged` flushed after multi-message fetch: `#480` fetch coalescer dropped all `emit_msgs_changed*` on hold and only replayed `ChatlistItemChanged(None)` plus `batch.fresh` `IncomingMsg` (fresh important `InFresh` messages), so seen/old history rows, own multi-device-synced mail, calls and non-fresh updates never notified an open chat view (`chat-view` refreshes on `msgs-changed`/`incoming-msg`, not `chatlist-item-changed`). `VeltaFetchBatch` now records suppressed chat ids (`0` for unknown scope) in a `BTreeSet` and flush emits one coalesced `MsgsChanged { msg_id: 0 }` per such chat not already in `fresh` (direct `emit_event`, no per-chat chatlist fanout). Pre-existing since `#480` (in v1.5.17), not from the 1 Jan perf merges. 6 ops | context.rs, imap/imap_tests.rs |
| #165 (quilt #12) | `background_fetch` 10 s bound + I/O restart for dead IDLE sockets (#42/#25 P8) | context.rs |
| #166 (quilt #13) | push-token accepted/rejected Info/Warning events (Diagnostics chat) | imap.rs |
| #1181 | Scheduled cargo-deny and reviewed Iroh advisory exceptions: `deny.yml` push trigger `velta` (was `main`), daily cron `37 5 * * *`, `workflow_dispatch`, PR path filter includes `deny.yml`, token `contents: read`. Reviewed all 22 iroh-family ignores against iroh 0.35.0 (`rustls-webpki ^0.102` fixes only >=0.103.10+; `hickory-resolver ^0.25.1` fixes only >=0.26.2): each of the 22 verified individually still required with cargo-deny 0.22.2. Comments now record exact patched ranges, `hickory` DNSSEC features disabled in current build (`cargo tree -e features`), zone-text parser vs wire reachability, and drop conditions (iroh with webpki >=0.103.16 / hickory >=0.26.2). 2 ops | .github/workflows/deny.yml, deny.toml |
| #167 (quilt #14) | reply-thread queries: `chat::get_reply_counts(chat)` (quoted msg → count, both sides scoped to the chat) + `get_reply_ids(chat, msg)` over `msgs.mime_in_reply_to`, hidden rows excluded (`replies.hidden=0`, 1.4.84: send_edit_request's own hidden copy quotes the original, so an edited caption counted as a reply); thin jsonrpc wrappers. 2 ops; the chat.rs op anchors on the `/// Returns true if device message…` doc line so that comment stays on `was_device_msg_ever_added`. No schema change (a dbversion bump would collide with upstream migrations). Since 1.5.2, #29 forces `msgs_index1` (`CROSS JOIN` on `rfc724_mid`, `+quoted.chat_id`); the old join used the chat_id index on both sides and scanned the chat twice. Since 11-04 (#263) the `q=`/`a=` param match is `GLOB` (case-sensitive): `LIKE` also matched a webxdc's `Q=` and counted an app as a reply | chat.rs, deltachat-jsonrpc/src/api.rs |
| #168 (quilt #15) | `get_server_metadata` RPC: per-transport relay capabilities (TURN/calls, iroh relay, push, app versions) from IMAP METADATA the scheduler already fetches. 6 ops | transport.rs, deltachat-jsonrpc api.rs + types/login_param.rs |
| #175 (quilt #17) | jsonrpc `maybe_network` clones the contexts under `accounts.read()` and awaits scheduler interrupts AFTER releasing it (#175, 1.4.85): a queued `start_io`/`stop_io` writer behind a stuck IO restart (dead proxy, up to 30 s per task) blocked every UI RPC, so chat switching "did nothing" on Android after a send. `proxy_android::maybe_network` does the same | deltachat-jsonrpc/src/api.rs |
| #170 (quilt #16) | extends #15 (ops must stay after it): IMAP IDLE, COMPRESS=DEFLATE, and max SMTP recipients on that metadata. UI: D flag ("not known yet" until the relay has connected), recipient limit and "compressed connection" in the details line. 8 ops | imap.rs, transport.rs, api.rs, login_param.rs |
| #177 (quilt #19) | admin groups (#177) — **disabled and archived at core 2.71.0** (upstream 2.71 removed `mailing_list_address`, the anchor of the jsonrpc ops). 42 ops archived verbatim in `archive/admin-groups/core-patch-ops.py` (restore: `archive/admin-groups/README.md`). Live: 4 "#19 grpid compat" ops so `ADMINFPR:randomid` group IDs stay valid and pre-2.71 admin groups route as ordinary groups. No admin enforcement, no `create_group_with_admin`, no `FullChat.groupAdminId` | tools.rs, mimeparser.rs, tools_tests.rs |
| #176 (quilt #18) | scheduler interrupts (`interrupt_inbox/smtp/ephemeral_task/location/recently_seen`, and since 1.4.90 `interrupt_inbox_idle` + `maybe_network_lost`) use `try_read()`: never wait behind an IO start/stop holding the scheduler lock (#176) | scheduler.rs |
| #178 (quilt #20) | keyed SQLCipher open: `x'<64 hex>'` key in `Accounts::load_accounts`/`add_account` (#178) from in-memory `set_velta_db_key(Option<String>)` once called (never env; rpc-shim uses this so `--db-key-stdin` DEK never re-enters env), else `VELTA_DB_KEY` env. Unset key and env keeps upstream empty-passphrase behavior. 4 ops | accounts.rs |
| #181 (quilt #21) | `start_io_for_all_accounts` / `stop_io_for_all_accounts` clone the contexts under a short `accounts.read()` and start/stop with NO account manager lock (stops in parallel) (#181, 1.4.90). They held `accounts.write()` across `Scheduler::stop` (up to 30 s per IMAP/SMTP task), freezing every RPC (`get_context`): the 30 s chat-open timeouts, worst with a saved DNS tunnel. Test hook `VELTA_TEST_STOP_IO_DELAY_MS` (no-op unset) for `tests/core-stall/stop_io_stall.py` | deltachat-jsonrpc/src/api.rs, scheduler.rs |
| #1183 | Global `search_msgs` / `search_msgs_bounded` substring search inside SQLCipher (updated by #1208, #1233, #1216): FTS5 `trigram case_sensitive 0` index `msgs_velta_search_fts` is now contentless (`content=''`, `contentless_delete=1`, 4 shadow tables, no `_content` text copy), indexes only visible (`hidden=0`) rows via 3 triggers, and `migrations::run` runs fast DDL only (no blocking backfill on open and no `PRAGMA schema_version` write on normal opens — `schema_version` bumped only in `sql.import` so pooled connections drop stale schema caches). Initial/resumed backfill runs in 1000-row keyset `INSERT OR REPLACE` chunks outside the open transaction under an async mutex, recording cursor `velta_msgs_search_idx_v2_pos` and setting atomic marker `velta_msgs_search_idx_v2=1` only after completion. Once marker is `'1'`, literal >=3-char non-wildcard queries constrain via `msgs_velta_search_fts MATCH ?` (escaped phrase; contentless FTS has no `txt` column) and keep exact `IFNULL(txt_normalized, txt) LIKE ?` post-filter plus visibility/blocked filters; while marker is absent (backfilling) both `search_msgs` and `search_msgs_bounded` spawn/resume backfill and serve exact legacy `LIKE` scans so partial indexes never drop matches. Legacy fallback also kept on index SQL error. Index pages live inside SQLCipher at rest. 5 ops | context.rs, sql/migrations.rs, context_tests.rs |
| #229 (quilt #22, config) | `set_raw_config` / `get_raw_config` no longer hold `config_cache` across SQL (setters + cache fills serialize on `config_mtx`): a long SQL holder plus any `set_config` froze every RPC via the fair RwLock (#229, after 1.5.0). Slow-SQL diagnostics: `velta_take_slow_sql_log()` → velta.log `core slow sql: …` (Android watchdog) | sql.rs, lib.rs, sql_tests.rs |
| #178 (quilt #22, attachments) | Native attachment encryption (#178). Since core 2.70 the QR-code overlay avatar is read through `open_blob` too (hunks 33a/33b; upstream's new overlay read VLTA ciphertext with `tokio::fs::read`): the shared `velta-attachment` crate derives a profile key from the raw DEK, wraps a random key per blob, and authenticates independent 64 KiB chunks for seek/Range reads. Core encrypts writes and legacy blobs, hashes plaintext for dedup, decrypts all consumers, and exports standard plaintext backup entries. Since 11-04 `change_passphrase` re-derives `attachment_key` (blobs under the old passphrase key are not re-wrapped — no caller yet). The #22 slow-SQL timing in `Sql::call` uses `crate::tools::SystemTime`, never `std::time::Instant` — `Instant::now()` panics on wasm32 (unreachable trap in `add_account`, #261). 51 ops | Cargo.toml/lock, blob.rs + tests, context.rs, imex.rs + transfer.rs, message.rs, mimefactory.rs, net/http.rs, webxdc.rs and other plaintext readers |
| #284 (quilt #23) | Automatic relay onboarding is opt-in: `init_transports` defaults `Config::Autorelay` to **false** (upstream sets true), the Relays modal toggles it ("Add relays automatically" → generic `setConfig`), and a one-time per-account JS migration (`migrateAutorelayDefault`, marker `velta-autorelay-default` in localStorage) flips legacy profiles off. Velta's "Relays you pick" is the brand — upstream's auto-onboard adds transports from a candidate list silently (#relays) | configure.rs |
| #189 (quilt #24) | Per-relay enable/disable (#189): `ui.velta.disabled_transports` ui-key holds paused addrs (JSON); `velta_disabled_transports/set_transport_enabled/transport_states` in transport.rs; sends exclude paused relays (smtp connect loop), inbox loops + `background_fetch_any` skip them at load (toggles apply via debounced IO restart, #1128); a pin on a paused relay is voided. RPCs `set_transport_enabled` + `list_transport_states` (`VeltaTransportState`). Since 11-04 pausing closes a relay's LIVE SMTP connection too (was: 60 s stale timeout). 11 ops | transport.rs, smtp.rs, scheduler.rs, deltachat-jsonrpc/src/api.rs + api/types/login_param.rs, smtp/smtp_tests.rs |
| #242 (quilt #25) | `Imap::update_metadata` does the IMAP METADATA + TURN DNS work WITHOUT `context.metadata` held; a short write lock reads the expiry before and stores the result after (#241). A dead proxy held it 30 s, freezing `get_server_metadata` (Relays modal) and call ICE lookups | imap.rs |
| #243 (quilt #26) | `get_raw_config` cache miss takes no `config_mtx` (#22 serialized it behind setters waiting on the write connection: uncached `get_config` timed out). `Sql::config_gen` (AtomicU64) is bumped by set/uncache/import BEFORE the write; a miss fills the cache only if the generation is unchanged, so a late read never overwrites a newer write (#241); since 11-04 the SETTER re-checks the generation before its cache insert too (an uncache/import racing the SQL write could otherwise be resurrected stale) | sql.rs, sql_tests.rs |
| #244 (quilt #27) | #18's `try_read` misses are no longer lost: `interrupt_inbox_idle` / `maybe_network_lost` / `interrupt_inbox` / `interrupt_smtp` set `SchedulerState::velta_wake_pending`; `start` (running or `do_start`, incl. pause resume) swaps it and interrupts inbox + SMTP + ephemeral (#241; since 11-04 the ephemeral/location/seen skips are remembered too) | scheduler.rs |
| #245 (quilt #28) | `get_connectivity_html` uses `try_read` on the scheduler state and answers "Connecting…" during an IO start/stop instead of waiting up to 30 s (`get_connectivity` already reads the lock-free connectivities list). Tests: connectivity.rs `test_velta_scheduler_lock_held_no_wait_no_lost_wake`; `tests/core-stall/stop_io_stall.py` also asserts uncached `get_config`, `get_connectivity_html`, `get_server_metadata` < 1 s (#241) | scheduler/connectivity.rs |
| #250 (quilt #29) | `get_reply_counts` lookup by `rfc724_mid` (#249/#250, 1.5.2): one replace op, `CROSS JOIN msgs quoted ON quoted.rfc724_mid = …` and `+quoted.chat_id=?`. The unary plus stops the chat filter from becoming the access path. A running statement is still not cancelled — `Sql::call` waits out `block_in_place`, and `sqlite3_interrupt` is not wired (it would roll back the write transaction on that connection). Add it only when `core slow sql` shows a statement that still owns a pool slot after Restart returns | chat.rs |
| #288 (quilt #30) | Strict pinned send relay (#286): `ui.velta.send_strict`="1" + a pin → `connect_configured` tries only the pin (no failover), drops a connection bound elsewhere, and fails with "Only sending via the pinned relay {addr}". Send only; receive stays multi-relay; inert without a pin. Relays modal checkbox "Only send via the pinned relay"; failover status/log in `app/js/relay-failover.js`. Front-end rule: `relayFailoverLog` in app.js is created at MODULE TOP — boot-time relay refreshes call it before mid-module declarations evaluate (a restore that put it back mid-file reintroduced the 3e697cb1 TDZ and took the demo chat list down with it) | smtp.rs |
| #662 (quilt #22 ext) | Blob migration lock retry: `ensure_encrypted` re-persists on lock-shaped raw os errors (Windows 5/32, unix 16/26) with 150/300/450 ms backoff; per-file detail demoted to `info!`, one summary warning per pass. The rename-over-original fails while AV/indexer/preview handles hold the file — a busy Windows profile logged a WARNING per locked blob on every open (observed 2026-12-02). Failed blobs stay plaintext, retried next open; no data loss either way. | blob.rs, apply-core-patches.py (hunk 10) |
| #659 | "Sent from Velta" hint: `render_headers` adds `Chat-Velta-Client: 1` only when the message is encrypted (it rides in the protected inner part; the outer copy list is `chat-is-post-message`/`subject`/`to` only, so relays never see it). `ui.velta.client_marker`="0" stops it (unset = send; the drawer's "Tell contacts I use Velta" switch, localStorage `velta-client-marker`, is copied into every account on boot/switch like read receipts). The receiver trusts it only when `mime_parser.was_encrypted()` and sets `Param::VeltaClient` (`b'~'`, chosen to stay clear of upstream letters); `Message::is_from_velta()` → jsonrpc `MessageObject.isFromVelta` → rpc-core `fromVelta` (incoming only) → `VELTA_MARK_SVG` in a `.velta-mark` span before the timestamp, timestamp color, `aria-label` "Sent from Velta"; the drawer's "Tell contacts I use Velta" switch carries the same mark (the outline `P.veltaMark` stand-in is retired). A hint, not proof: any client can send the header. The wasm series copies master `core/`, so the PWA gets it with no series change. KMP shows nothing yet. 8 ops | headerdef.rs, mimefactory.rs, param.rs, mimeparser.rs, message.rs, jsonrpc types/message.rs, mimefactory_tests.rs |
| #1179 | Fully encrypted backup option: `ImexMode::ExportEncryptedBackup = 13` and `export_encrypted_backup` RPC (non-empty passphrase required; default `ExportBackup` TAR unchanged for interop). Exports SQLCipher DB encrypted with the passphrase (`export_database`) then streams standard backup TAR through `tokio::io::duplex` into an outer Argon2id (`m=19456, t=2, p=1`) + AES-256-GCM chunk container (64 KiB chunks, header/salt/nonce prefix with per-chunk AAD and LAST flag, bounded verifier rejecting truncation/trailing bytes). Plaintext inner TAR/blobs never touch disk (atomic `.part` rename + `TempPathGuard`). Import detects format with a short-read-safe non-consuming `fill_buf` magic peek (#1206 — 1-3 byte chunk delivery still detected, tiny/truncated prefixes fail cleanly, key material zeroized) and auto-detects both formats; outer decrypt authenticates first chunk before touching target DB/blobs; inner import uses staged SQLCipher `sql.import` with staging pass / target key custody from #1203/#1231 (see #1174 row). UI export pane checkbox `data-encrypt-all` (hidden on PWA; default off) calls `exportEncryptedBackup` (`LONG_RPC_METHODS`). 9 ops | imex.rs, Cargo.toml, Cargo.lock, deltachat-jsonrpc/src/api.rs |
| #683 | `msgs(chat_id, timestamp, id)` index (#682 P2): `CREATE INDEX IF NOT EXISTS msgs_velta_chat_ts_index` at the end of `migrations::run` — no dbversion step (a local number would collide with upstream's next migration on re-vendor), the name avoids the `msgs_indexN` sequence. Parent lookup on send 23.9 → 0.04 ms, `send_msg` 20.6 → 0.8 ms (26x) on a 50k-message chat. 1 op | sql/migrations.rs |
| #684 | First unread in one SQL query (#682 P3): `get_first_unread_message_of_chat` was an N+1 walk (`get_chat_msgs` + one `get_state` per message, 528 ms on a 50k-message chat; the code's own TODO asked for SQL). New `chat::get_first_unread_msg_id()` answers with a single indexed SELECT over msgs (msgs_index7 family): visible (hidden=0) incoming fresh/noticed messages ordered after every seen incoming message in the list's `(timestamp, id)` order, oldest wins; outgoing states are skipped without stopping the walk — the old loop's exact semantics. The jsonrpc body is one call (signature unchanged); the unused `ChatItem`/`get_chat_msgs`/`MessageState` imports went with it. Test: `chat_tests::test_velta_first_unread_single_query` pins the old walk's expected ids across seen/noticed/fresh/outgoing mixes. 5 ops | chat.rs, chat_tests.rs, deltachat-jsonrpc/src/api.rs |
| #391 | Send failover: a relay-class SMTP error (4xx, network drop, 5xx other than recipient 5.1/5.2) tries the next relay in the same wake; already-tried relays are skipped. Recipient 5.1/5.2 still fails the message. Strict pin is unchanged. When nothing is left to dial, a wake whose every attempt was a permanent relay reply fails the message at once with that reply (every permanent rejection on a single-relay account); anything else waits for the next wake, and the reply that caused the rotation stays the connectivity error. During the 300s pin backoff the pin is tried last, not second. The relay address and the last SMTP reply (300 chars at most) are stored on the message; the retry-limit failure shows that reply. `ui.velta.smtp_last_error` feeds the Relays screen. Web and KMP message info show Sent via. KMP Relays has the strict checkbox. 28 ops | smtp.rs, smtp_tests.rs, param.rs, message.rs, jsonrpc types/message.rs |
| #480 | Fetch batch: imap rows of one prefetch are one SQLite transaction (`insert_imap_rows`), and a multi-message `fetch_many_msgs` holds per-message `MsgsChanged` / `IncomingMsg` / chat-list events on that task only, then flushes one `ChatlistItemChanged` (no chat id) plus the last fresh `IncomingMsg` of each chat (clients notify per chat). A guard held by the caller flushes even when the fetch is cancelled. One-message fetches stay per-message. `IncomingMsgBunch` still fires once. Desktop and KMP already reload from those two events. | imap.rs, context.rs, events/chatlist_events.rs |
| #394 | Retry a failed message on one other relay. `resend_message_via` stores the address on the message and the next SMTP wake dials only that relay. A message already in `smtp2` is not queued again (`retries` restarts at 0); the in-flight attempt is aborted so it cannot finish on the live relay and drop the bind. The chosen address also becomes the send pin (`ui.velta.send_transport`), so later messages try that relay first. An empty address picks the next candidate in send order, skipping Sent via, paused and (since #1122) cooled relays while an uncooled candidate remains. Strict pin refuses. The bind lasts for that one send: sent, failed for good, or a plain retry drops it. A bound row whose relay does not connect waits for the next wake and does not hold the rows behind it. Web: bubble button, menu item, relay picker modal; on touch the bubble's action buttons sit under it at 44px. KMP: the same sheet item and dialog (`RelayRetry.kt`), `resend_message_via` over the shim. 22 ops | smtp.rs, smtp_tests.rs, scheduler.rs, param.rs, message.rs, chat.rs, jsonrpc api.rs |
| #393 | Relay karma: each SMTP attempt on a relay is scored over a rolling 10h window (success +1, 4xx and fake-permanent 5.5.0 −2, timeout −4, refused/TLS/relay 5xx −8; recipient 5.1/5.2 and a plain network drop are not stored; a name that does not resolve counts as a timeout). Under 3 samples the score does not move upstream order. Nothing is keyed, stored or published with fewer than two relays that may send. The network key is a salted hash of the default-route local address (no packet, no phone-home); a public-IP change on the same LAN keeps the key. Salt, rows, and the `ui.velta.karma` blob are dropped from backups. The pin still goes first unless it is in the 300s backoff; strict pin is unchanged. Relays screens show the score; KMP reads the web's aria-label sentence to TalkBack. `docs/agents/relays.md` has the keys and the limits. 8 ops | smtp.rs, smtp_tests.rs, imex.rs |
| #889 | Encrypted-storage device notice: replaces upstream's experimental DB-encryption warning on keyed profiles with Velta's own guidance. Since #916 the notice no longer names the retired "Convert to upstream-compatible storage" button, and profiles that stored the older text get it rewritten in place on the next keyed open. 1 op | context.rs |
| #799 | Paged reads and batch chat-list loading: `get_chat_history_page` returns one window of a chat's ids and messages so opening a chat no longer loads every message id; `get_chatlist_page` returns ordered ids plus first-screen items (`CHATLIST_FIRST_SCREEN` 50) and `get_chatlist_items_by_entries` batch-loads row chunks of 400. Batch last-message lookup uses correlated per-chat top-1 index seeks (`ORDER BY timestamp DESC, id DESC LIMIT 1`) instead of a `ROW_NUMBER()` window over the full history (#1205). One-call `get_chatlist_all` RPC returns ordered ids plus all hydrated items for full-list consumers (#1230): web `getChatList` and KMP `chatlistAll` use it directly (no eager `missing` batch after a 50-item page) and fall back on `-32601` to entries + one plain batch; `get_chatlist_page` remains for paged callers and fallback. `Chat`/`Message`/`Contact` single-row loaders share row mappers with batch loaders. History windows use bounded `(timestamp, id)` index seeks and `SELECT 1` existence checks instead of `COUNT(*)`/`OFFSET` scans (#1173). 17 ops | chat.rs, chat/chat_tests.rs, chatlist.rs, message.rs, contact.rs, deltachat-jsonrpc/src/api.rs, deltachat-jsonrpc/src/lib.rs, deltachat-jsonrpc/src/api/types/chat_list.rs, deltachat-jsonrpc/Cargo.toml |
| #1011 | Remaining round trips and chat storage size: `get_chat_message_index` returns a message's index in its chat's `(timestamp, id)` order plus visible count; `get_chat_storage_bytes` returns a chat's stored attachment bytes in one call. `get_chat_storage_bytes` no longer loads every `Message` row and parses strings per message: it runs one SQL query selecting file-bearing rows and performs file length/stat lookups inside `spawn_blocking` (#1211) instead of O(messages) `Message::load_from_db` + sync file opens on async workers. KMP falls back to the id list / chunked sum when the RPC method is missing. 3 ops | chat.rs, deltachat-jsonrpc/src/api.rs |
| #896 | Relay karma split from the message retry clock (Refs #898). Karma ranks relays with a read-time EWMA over the 10 h window (recent samples pull harder, old ones fade) and never reads `smtp2` counters. A message gives up on its own clock: bound connect misses spend `connect_failures_bound`, post-connect rejects spend `reject_failures`, an unbound miss spends neither; the budget is 45 minutes from `first_queued_at`. Known-offline does not dial. `reset_relay_karma` backs the "Reset relay scores" button on the relay list. 12 ops | smtp.rs, smtp/smtp_tests.rs, scheduler.rs, scheduler/connectivity.rs, chat.rs, imex.rs, deltachat-jsonrpc/src/api.rs |
| #852 | Reaction with an optional short text note: `send_reaction_with_note` encodes `<emoji>\u00A0<note>` into a single <= 29-byte hidden RFC 9078 reaction token (ASCII spaces -> `U+00A0`, matching upstream `Reaction::new` `< 30` bytes & `split_ascii_whitespace`), so every Delta Chat client displays the note inside the reaction chip with zero chat-history clutter; broadcast channels strip notes. Legacy `Chat-Reaction-Note` headers from older Velta builds remain parsed into fork-safe `velta_reaction_notes` / `velta_pending_reaction_notes` tables. Bubble chips with a note never show a count number (the note is already inside the token); plain chips show count only above 1 (web `reactionChipsHtml`, KMP `reactionChipLabel`). 26 ops | reaction.rs, mimefactory.rs, mimeparser.rs, receive_imf.rs, summary.rs, sql.rs, headerdef.rs, param.rs, sql/migrations.rs, events/payload.rs, deltachat-jsonrpc api.rs + types + lib.rs |
| #924 | Message mentions `#V<8hex>`: `#V` + the first 8 lowercase hex chars of SHA-256 over the RFC 5322 Message-ID, which every member stores identically (`#v`/`#m` and bare hex also accepted by `normalize_message_ref` / parsers). `get_message_ref(account_id, msg_id)` computes it; `find_message_by_ref(account_id, chat_id, ref_hex)` resolves it inside that one chat only (oldest wins on a collision). Web renders the token as an outlined mention-sized pill (transparent fill, link-ink ring, no underline so text stays on the bare bubble); KMP renders a `codeBackground` chip without underline; self-mentions use a solid `accent` fill + `onAccent` ink without underline; the menu item "Copy message link" copies it. 3 ops | message.rs, message/message_tests.rs, deltachat-jsonrpc/src/api.rs |
| #898 | SMTP queue stalls and follow-ups. While every IMAP connection is in error the skipped pass returns a 30 s deferral while anything is queued (it used to return Ok, read as "queue empty", and sleep), and every successful IMAP login interrupts the SMTP loop. A row that fails locally after the connect (row does not load, key does not parse, mail does not render) spends its reject budget and no longer blocks the rows behind it. The six `smtp2` retry columns (#896) are checked one by one and added in one transaction, which also repairs a half-upgraded database. With IMAP up and SMTP down, the first unbound row that reaches no relay ends dialing for the other unbound rows and read receipts of that pass (bound rows keep their own attempt), and the pause between such passes grows from 30 s to 10 min. `docs/agents/relays.md` has the details. 18 ops | smtp.rs, smtp/smtp_tests.rs, scheduler.rs |
| #1095 | Edit of display-truncated plain text (#1095, wire format updated by #1230): `send_edit_request` blocks `mime_modified` (HTML-modified mail) instead of `has_html()` so display-only truncation remains editable. `Message::untruncated_plain_text()` and `editable_full_text()` return full DB text only for non-`mime_modified` messages. `MessageObject` no longer ships a full-body `fullText`/`full_text` string clone on every history row: it carries boolean `textTruncated` (`text_truncated`), and clients fetch full text on demand via `get_message_full_text(account_id, message_id)`. Web `canEditMsg` allows `hasHtml` with `textTruncated`, `_setEdit` fetches `core.getMessageFullText(id)` with session/message-index guards and `editPrefillText` fails closed (`''`) on a truncated message without fetched full text so a `[...]` preview is never saved. Test `html::tests::test_velta_edit_truncated_plain_text` (runs under CI `test(velta)`). 5 ops | chat.rs, html.rs, deltachat-jsonrpc/src/api/types/message.rs |
| #1122 | Relay health/karma follow-ups (Refs #1122). `velta_karma_weight_connect` matches `ErrorKind::NetworkUnreachable`/`HostUnreachable` by `io.kind()` → −4 (`velta_karma_flush_connect` still drops held connect weights unless network proved up). `velta_other_relay` skips `velta_smtp_cooldown` rows while an uncooled candidate remains (non-empty fallback; strict pin unchanged) — filtered there, not in `velta_send_candidates`, so `velta_prepare_bind` never treats a cooled bound relay as unavailable and fails the message. `velta_reconnect_for_pin`: a pin with a `velta_connect_failed` entry no longer drops a live connection on `bound` when its 300 s backoff expires (pin is still first on the next fresh connect via `velta_pin_first`); a pin with no failure entry (newly pinned) still reconnects immediately. Pool twin karma/probation changes live outside `core/` (see `docs/agents/relays.md`). Tests: `test_velta_karma_weight_network_unreachable`, `test_velta_other_relay_skips_cooled`, `test_velta_reconnect_for_pin_keeps_live_bound`. 5 ops | smtp.rs, smtp/smtp_tests.rs |
| #1128 (Refs #1122, #1106) | Apply paused-transport toggles to running IO: `velta_set_transport_enabled` returns early when `disabled` set unchanged (no config write, no restart generation bump) and otherwise writes `ui.velta.disabled_transports` then bumps `SchedulerState.velta_transport_apply_gen` (`pub(crate) AtomicU64`) and spawns a 500 ms debounced task calling `context.restart_io_if_running()` only if its generation is still current. Pool action batches and rapid user toggles coalesce into one IO restart on a running scheduler; stopped/paused IO is never started. `SchedulerState::restart` holds one `inner.write()` guard across `do_stop`+`do_start` so a concurrent `stop()` queued during restart cannot be undone by `start()` (also covers `configure`/`autorelay` restarts). RPC rustdoc and `Scheduler::start` comment updated. Tests in `scheduler::velta_io_apply_tests`: `test_velta_transport_toggle_applies_to_running_io`, `test_velta_stop_during_debounce_keeps_io_stopped`, `test_velta_restart_atomic_vs_queued_stop`. 7 ops | scheduler.rs, transport.rs, deltachat-jsonrpc/src/api.rs |
| #1174 | Staged backup restore keeps encrypted profile and key (extended by #1203, #1231 and #1206): `import_backup_stream` runs unpack, `sql.import`, `check_backup_version` and migrations in a temporary staging `Context` created in the profile parent directory (so same-filesystem blob renames work and cross-device staging cannot split) with an ephemeral random `StagingPassphrase` key (`StagingPassphrase::generate`, zeroized) so the staged DB on disk is SQLCipher-encrypted, never plaintext SQLite. Unpack accepts only sanitized safe relative TAR entry names and blob files — rejects raw-header path traversal, symlinks and duplicate blob basenames before touching target data. Only after staging succeeds, `commit_staged_backup` moves staged blobs into live blobdir via rename (keeping rollback-aside copies of overwritten/added blobs and removing new ones on failure) and imports into the already-open live pool via `sql.import`, with rollback on import failure and a `PRAGMA schema_version` cookie bump after commit so pooled connections re-read schema (FTS v2 tables included). `sql.import` failure before commit leaves live DB, encryption key and original blobs untouched. On wasm, series `0016`/`0008` stage in a separate in-memory FS staging Context with `VACUUM INTO` snapshots and rollback rather than writing directly into the live pool/blobdir. Short-read-safe encrypted backup magic detection uses non-consuming `fill_buf` peek (#1206) so short reads never misdetect standard vs encrypted backups. 5 ops | imex.rs |
| #1200 / #1201 (Refs #1176, #1174) | Harden staged backup restore: stage in `.velta-restore-staging-*` inside `dbfile`'s parent directory (writable app-private storage on Android <=12, avoids Linux `tmpfs`, same FS as `blobdir`), remove stale `.velta-restore-staging-*` dirs before restore, encrypt `staging.sqlite` with an ephemeral 32-byte random hex passphrase (zeroized on drop via `StagingPassphrase`) passed to `context.sql.import`, and move blobs via `fs::rename` (falling back to `copy`+`rename`+`remove` on `CrossesDevices`). Follow-up hardening (Sec #1/#2/#3): unpack uses only `unpack_in` result, regular files only, rejects duplicate basenames; commit renames colliding live blobs aside into rollback dir and restores them plus removes new blobs on any failure (no post-commit `run_migrations` error-after-commit); wasm32 stages into separate MemVfs DB + shim-fs blobdir and commits only after version/migration checks with pre-staged live DB/blob rollback (`0016`/`0008` series adjusted). `imex.rs` byte-identical to `velta-core`. 3 ops | imex.rs |
| #1161 | Group chat permalinks `#C<8hex>`: `#C` + first 8 lowercase hex of SHA-256 over `"velta-chat-ref:" + grpid` (domain-separated from `#V`). `chat_ref_hex` / `normalize_chat_ref` (`#C`/`#c`/bare 8 hex, no bare `c` strip), `get_chat_ref(account_id, chat_id)` and account-wide `find_chat_by_ref(account_id, ref_hex)` over non-blocked `Group` chats with non-empty `grpid` (oldest id wins on collision; JSON-RPC returns bare hex / local chat id). Web renders `.msg-ref.chat-ref` chips that hydrate locally (batched `findChatsByRefs` via `find_chats_by_refs` RPC in #1230 — one `SELECT id, grpid` + single SHA-256 hash per group per batch — with `findChatByRef` fallback, `LruCache` and 5-min negative TTL invalidated on group-list change, plus `getChat` via `createChatRefResolver` in `chat-refs.js`) to avatar + name (14ch cap + flex shrink) + `#C` token and open via `onOpenChat`, keep plain `#C` for non-members, and offer Open group / Copy on right-click/long-press; adds a copyable Group reference row to group info; mock-core + ru/fr strings. 3 ops | chat.rs, chat/chat_tests.rs, deltachat-jsonrpc/src/api.rs |
| #1164 (Refs #1130) | Relay failover re-renders the queued message for the next relay: `VeltaRendered` keeps the `QueuedMail` and renders it again when the connected relay's address differs, so outer and protected `From` and `Autocrypt` match the relay that sends, with the same Message-ID. Before, immediate failover (#391) resent the payload rendered for the previous relay, which could be rejected with `Invalid FROM`. Test `test_velta_failover_rerenders_from_for_next_relay`. 6 ops | smtp.rs, smtp/smtp_tests.rs |
| #1177 | Redact sidecar RPC trace logs: `deltachat-rpc-server` trace no longer logs raw `RPC recv {message}` / `RPC send {message}` lines (which carried backup passphrases, passwords, message bodies and response payloads). Payload-free helpers `rpc_trace_on_recv` / `rpc_trace_on_send` correlate by JSON-RPC `id` (numbers/strings only) over a bounded `Mutex<HashMap>` (`RPC_TRACE_MAX_PENDING` = 10,000, bounded memory) and log `RPC method=... duration_ms=... status=ok` or `status=error code=<i64>`; `error.message`, params and results never logged. Server-initiated messages log method + `status=server_message` only; untracked responses log `method="<untracked>"` status without payload. Method names capped at 64 chars and `{:?}`-escaped against log injection. Parsing runs only when `log::log_enabled!(Trace)`. Lock poisoning / bad JSON never affect RPC handling. The envelope is read by a minimal serde visitor that keeps only `method`, `id` and `error.code` and skips `params`/`result`/`error.message` without building a JSON tree (Refs #1178). 2 ops | deltachat-rpc-server/src/main.rs |
| #1186 | Hard caps on webxdc blob and `get_http_response` reads: `get_blob` (`webxdc.rs`) reads at most `max_bytes + 1` decompressed bytes via bounded `take()` (`futures_lite`), rejects entries over cap before CRC/allocation growth, verifies CRC32 on in-cap entries (manifest cap 1 MiB, `get_webxdc_blob` entry cap 32 MiB); `get_http_response` calls `read_url_blob_capped` (`net/http.rs` `fetch_url_with_limit`) enforcing 32 MiB cap on Content-Length and streamed frames without `http_cache` read/write; upstream `read_url_blob`/`read_url` paths unchanged (`max_bytes=None` keeps cache behavior); `net.rs` `pub use` adds `read_url_blob_capped`. Shortens quilt `#22-attachment` `webxdc.rs` hunk 39 `applied` marker to `async fn get_blob(archive: &mut BlobZipReader` (anchor/text unchanged; matches both 2-arg and 3-arg signature). Tests in `webxdc.rs` (`velta_webxdc_cap_tests`) and `net/http.rs` (`velta_http_cap_tests`, local TCP server) — all `test_velta_*` (CI `test(velta)`). 8 ops | webxdc.rs, net/http.rs, net.rs, deltachat-jsonrpc/src/api.rs |

## Core §4.1 build rules, migration and upstream context (verbatim non-table text)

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
shipped without them. Restored 2026-10-10. Current quilt at core 2.73.0 (502 ops, 64 files;
intent in VENDORISSUES.MD):

**Refer to core patches by their GitHub tracker issue (e.g. #250), not the quilt op number.** Quilt numbers (#20, #23…) are not clickable and collide with old issue numbers. Use them only where the applicator or series files need them (op ids, `VENDORISSUES.MD` section numbers), and put the issue next to them: "#250 (quilt #29)". Closed #178 still tracks the live quilt #20 and #22-attachment ops, and closed #189 tracks quilt #24. They stay closed because the feature shipped. Wasm series work is tracked in #112 (closed) and #261.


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
`core/**`, the tool, or rpc-core.js. Its `wasm-series-status` job is blocking
(no `continue-on-error`): `lock-status`, `apply-on-copy` + `verify-copy` and
wasm32 `cargo check` on `nightly-2026-08-01` run on every `core/**`/quilt PR so
wasm series apply or `http_wasm` compile breaks fail on the PR. The full
`wasm-core-opt-in.yml` build + browser smoke + backup e2e also triggers on
`core/**` and `apply-core-patches.py` PRs. COREUPDATE.md §0 has the re-vendor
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

## Core module map (verbatim from root AGENTS §5.2 table)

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

## Rust conventions and RPC lock rule (verbatim from root AGENTS §6.1)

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

## JSON-RPC bridge and internals note (verbatim from root AGENTS §5.2/§5.3)

Some modules are `pub` only when the `internals` feature is enabled.

### 5.3 JSON-RPC bridge (`core/deltachat-jsonrpc/`)

Exposes the core through `deltachat-jsonrpc/src/api.rs` and the `yerpc` crate.
The API is consumed by the Velta PWA, the Python `deltachat-rpc-client`, and the
`deltachat-rpc-server` binary. Use `deltachat-rpc-server --openrpc` to dump the
full API spec.
