# Core Upgrade Test Plan

How to upgrade the vendored Delta Chat core (`core/`) — or swap a prebuilt
`deltachat-rpc-server` binary — without breaking Velta. This plan exists
because the frontend and the core are coupled through a wide, mostly
undocumented JSON-RPC/event surface, and because core behavior changes
(e.g. event emission rates, IMAP idle loops) surface as *frontend* symptoms:
re-render storms, log spam, and battery drain rather than clean errors.

Last updated for core `2.73.0` (see `core/Cargo.toml` `version` and the
statement in `README.md`; feature-by-feature notes per release live in
`CORE-CAPABILITIES.MD`). 2.73.0 notes (2026-12-21; upstream tag 2026-12-21):
**DB migrations 172 & 173** add `sendable` and `received` columns to
`msgs_status_updates` (for broadcast subscriber WebXDC updates, chatmail/core#8139).
Upstream removed `get_securejoin_qr_svg()` and `generate_backup_qr()` (neither
used by Velta), dropped `textwrap` from `Cargo.toml`, added `CantSendReason`
import to `webxdc.rs`, and guarded `imap` inserts against racing `msgs.deleted`.
Quilt was **376 ops across 54 files** at the 2.73.0 re-vendor (#22 qr_code_generator hunks 32/33 retired;
#22 Cargo.toml hunk 4, #22 webxdc.rs hunk 37, and #480 imap.rs re-anchored with
the `msgs.deleted` check preserved in `insert_imap_rows`). 2.72.0 notes (2026-12-18; upstream tag 2026-12-17):
small release. Upstream removed `export_self_keys` / `import_self_keys`;
the quilt puts them back because identity backup still calls them.
Accept-backup (#881) and the ops after the 2.72 re-anchor bring the live
quilt to 335 operations across 49 files.
`open()` gained an encrypted-database warning; the attachment-key derivation
stays. No new DB migration. 2.71.0 notes (2026-12-16; upstream released the
same day): essentially one upstream change, chatmail/core#9006 "Remove APIs
around unencrypted messages". **No new DB migration** (sql.rs only runs
`UPDATE chats SET type=Group WHERE type=140`, turning leftover mailing-list
chats into groups); 2.70's migration 171 caveat still applies to anyone
jumping from 2.69. JSON-RPC removals: `FullChat/BasicChat/ChatListItem.isEncrypted`,
`FullChat.mailingListAddress`, `ChatType.Mailinglist`, `Contact.isKeyContact`,
`Contact.e2eeAvail`, `Message.showPadlock`, `Qr.FprOk`, `Qr.Addr`, and the
deprecated `create_contact` / `lookup_contact_id_by_addr` (plus vCard
address-book import). Consumers: web/Tauri `rpc-core.js` treats a missing
`isEncrypted` as encrypted (`c.isEncrypted !== false`; `!!` would have put the
open-lock "Not encrypted" badge on every 1:1 chat), `showPadlock !== false`
already did; KMP's `ChatListItem.isEncrypted` now defaults to true (it fed
`SheetChat.isEncrypted` and so delete-for-everyone), FullChat parsing already
used `!= "false"` and `MessageObject.showPadlock` defaults to true. The
`Mailinglist` chat-type checks in app/js and KMP are dead code now, left
alone. **Admin groups (#177, quilt #19) disabled and archived:** three #19
jsonrpc ops anchored on the removed `mailing_list_address`; 42 ops moved to
`archive/admin-groups/core-patch-ops.py`, 4 "#19 grpid compat" ops stay so
pre-2.71 admin groups keep routing as ordinary groups; UI switch and admin
gating off in web/Tauri and KMP (`archive/admin-groups/README.md`). Quilt
332 → 290 ops (48 → 44 files). Re-anchor: #479 receive_imf.rs "an explicit
timer change records its timestamp" dropped its `is_group_admin_contact()`
check (that helper was a #19 op). Every other op applied unchanged. Wasm
series: 12/12 apply unchanged; locks re-pinned. 2.70.0 notes (2026-12-16; upstream released
2026-12-15): **DB migration 171 (`unencrypted_chats_migration`) is one-way —
back up before the first 2.70 build, no downgrade.** Upstream removed
unencrypted send and receive (upstream #8808): `force_encryption` is gone,
incoming unencrypted mail is dropped ("Fetched unencrypted message,
ignoring"), ad-hoc groups and mailing lists become member-less read-only
groups, address-contacts get `Origin::Hidden` with the address appended to
their name, and those chats and contacts lose their params (ListId, avatar
timestamps) for a grey icon. Profiles that had `force_encryption=0` get one
device message (new stock string 250; 174 and 230 are gone). Removed APIs:
`create_group_chat_unencrypted` (ad-hoc groups, upstream #8974) and the
similar-chats list; Velta used neither. JSON-RPC: `create_qr_svg` now takes
`(accountId, text)` because it draws an avatar or icon overlay (upstream
#8977) — `rpc-core.js` passes `this.accountId` and `brandCoreQrSvg` swaps
the new overlay for the Velta logo; upstream #7756 adds `isDeviceTalk` and chat-list
`profileImage` / `archived` / `pinned` (the old names are deprecated but
still sent; web and KMP prefer the new ones). `set_file_and_deduplicate`
ignores the MIME argument. Autocrypt 2 groundwork (off by default, config
`autocrypt2`), public-key cache removed, rPGP 0.22.1, mailparse 0.19,
rusqlite 0.43 → bundled SQLCipher 4.20.0 / SQLite 3.54.1 (was 4.6.1, same
SQLCipher 4 file format): the hosts' own rusqlite (Tauri shell, KMP
rpc-shim, `packages/db-key-core`) moved 0.37 → 0.43 in lockstep so cargo
still links one SQLCipher. `add_or_lookup` no longer returns SELF for the own
address (upstream #9019); `ChatModified` now fires when `can_send` changes
during Secure-Join. Quilt 330 → 332 ops (48 files). Re-anchors: #177
(quilt #19) chat.rs now anchors on the `create_group_ext` doc comment
(upstream deleted `create_group_unencrypted`) and the ephemeral.rs import
(upstream dropped `Config`); #178 (quilt #22) Cargo.lock (webpki-roots
1.0.12), Cargo.toml (url 2.5.9), contact.rs `make_vcard` (upstream minimizes
the Autocrypt certificate), mimefactory `build_body_file` (upstream dropped
the webxdc MIME match); #480 `fetch_many_msgs` gained the fetch-lock guard
argument. New ops: #178 (quilt #22) hunk 33a — upstream's new QR overlay
read the avatar with `tokio::fs::read`, which returns VLTA ciphertext for an
encrypted profile; it now reads through `open_blob` (test hunk 33b). The
#659 client-marker test and the #22 blobless-backup test were ported to the
no-unencrypted core. Wasm series: 0002, 0007 and 0012 re-anchored; 0012
and the velta-wasm wrapper ported to sqlite-wasm-rs 0.6 (rusqlite 0.43
pulls it; the memory-VFS API moved to rsqlite_vfs); locks re-pinned
(wasm-bindgen 0.2.128, from upstream's lock). Prior notes: 2.69.0 notes
(2026-11-10; upstream released
2026-11-09, hours after the 2.68.0 re-vendor): no DB migration, no config
surface change, mostly chores — the pick-up matters for one fix: upstream
simplified the webxdc determination (mimefactory now resolves
`Viewtype::Webxdc` to `application/webxdc+zip` directly), fixing webxdc
apps sometimes being received as plain files. CI switched its lint workflow
to zizmor. Quilt re-anchor: #22 mimefactory hunk 29 (the anchor's
`.get(Param::MimeType)` lines were folded into the new `let mimetype = …`
one-liner). Prior notes: 2.68.0 (2026-11-09; folds in 2.67.0 +
2.68.0, upstream 11-02/11-05): no DB migration, no config surface change.
Mostly dependency bumps — mail-builder 1.0→2.0, mailparse 0.18, tokio 1.54,
uuid 1.29, webpki-roots 1.0.11. Functional: webxdc detected by the
`application/webxdc+zip` MIME type; broken webxdc icons fall back to a
default icon instead of an error; long messages truncate at load time
instead of save time; Secure-Join prefers the `vc-` prefix where accepted
(`vg-` fallback); RFC 9788 legacy-display support removed; webxdc
debug-logging integration removed (Velta never used it). Quilt re-anchors:
#19 mimeparser import (`truncate_msg_text` moved to message.rs), #19
chat_tests insertion point (upstream `long_text()` helper), #22 Cargo.lock
hunk 1 (webpki-roots 1.0.11). Prior notes: 2.66.0 (2026-10-29): no DB
migration; two
config removals land the long-announced upstream break — `configured_addr`
is GONE (Velta's #11 pin was re-keyed to `ui.velta.send_transport` in
advance; `rpc-core.js` falls back cleanly on cores without the key) and
`webxdc_realtime_enabled` is removed (Velta never used it). `markseen_msgs`
became one transaction with the read-receipt queueing and `update_msg_state()`
is synchronous — no quilt op touched those paths, but consumers reading
`MsgRead` event timing see no change. Scheduler start no longer waits for
the IMAP/SMTP loops. The 45-op quilt applied unchanged on the first try.
yerpc 0.7.1, tokio 1.53.3, clipboard-win 5.4.3; preloaded DNS cache update.
2.65.0 notes (2026-10-23, c280e05): no DB
migration, no JSON-RPC API change — upstream adds a visible unpin info
message (`MessageUnpinned`), stops ignoring `background_fetch_any` join
errors, bumps webpki; the re-vendor applied every quilt op unchanged.
2.63.0 notes: legacy `addr`/`mail_pw` configs are
gone (identity backup + invite-claim now configure via `add_transport`;
the JSON-RPC `EnteredLoginParam` is flat camelCase with a required
top-level `password`, not the nested imap/smtp struct), the animated-WebP vendored
patch #7 is retired (upstream #8777 = 81140d51). The 2.63.0 re-vendor
(2aac743) silently lost two hand edits that were never quilt ops (#12,
#13) — restored 2026-10-10; the quilt is now 21 ops and CI enforces it.

2.64.0 notes (2026-10-20): **DB migration 169 (`smtp_failure`) is one-way —
back up before the first 2.64 build, no downgrade**; upstream now switches
SMTP transport after a server-rejected send (`smtp_failure`, d766641ce) and
refactored `Smtp` into `smtp::Connection` — #10/#11 re-anchored, #11 gained
"send rejection backs the pin off" (+ restart seeding from `smtp_failure`)
and `test_velta_pin_yields_to_send_failure`; quilt is 23 ops. JSON-RPC is
additive only (`get_message_summary_text`, `add_pseudo_transport`; Velta does
not use them yet). wasm series: 0007 (Connection.last_success) and 0010
(stop() timeout+abort, #8832; TaskTracker import cfg-gated) refreshed,
locks re-pinned. velta-core-service was archived the same day
(pinned to v2.62.0, no CI; since removed from the tree) and is no longer
part of core updates.

## 0. Re-apply the Velta patches FIRST

Velta carries local patches inside the vendored `core/` tree. Re-vendoring
upstream replaces the whole tree and wipes them. **The quilt
`tools/apply-core-patches.py` is the single source of truth: every Velta
change inside `core/` must be an op there** (anchor + marker); a hand edit
that is not an op is lost on the next re-vendor — that is how #12 and #13
vanished in 2.63.0. Current quilt at core 2.73.0 — **502 ops in 64 files**
(intent per patch in VENDORISSUES.MD; upstream status — none implemented,
multi-relay heading "fully automatic" upstream, escalation posture — in
VENDORISSUES.MD "Upstream status (assessed 2026-10-29)"):

| Patch | Ops | Files | What |
|---|---|---|---|
| #7 | 0 | — | animated WebP byte-exact — RETIRED at 2.63.0 (upstream #8777) |
| #10 | 12 | smtp.rs, scheduler.rs, scheduler/connectivity.rs, smtp/smtp_tests.rs | SMTP loop's bound transport → `smtp-via` in the connectivity HTML (#79) + test |
| #11 | 8 | smtp.rs, smtp/smtp_tests.rs | "Use for sending" pin, re-keyed to `ui.velta.send_transport` (upstream #8711 removes ConfiguredAddr); pinned first, recency failover, 5-min dead-pin backoff + tests |
| #12 | 1 | context.rs | `background_fetch` 10 s bound + I/O restart for dead IDLE sockets (restored) |
| #13 | 2 | imap.rs | push-token accepted/rejected Info/Warning events (restored) |
| #14 | 2 | chat.rs, deltachat-jsonrpc/src/api.rs | reply-thread queries (`get_reply_counts` / `get_reply_ids`) + jsonrpc wrappers |
| #15 | 6 | transport.rs, deltachat-jsonrpc/src/api.rs, deltachat-jsonrpc/src/api/types/login_param.rs | `get_server_metadata` RPC: per-transport relay capabilities (TURN/calls, iroh relay, push, app versions) from the IMAP METADATA the scheduler already fetches |
| #16 | 8 | imap.rs, transport.rs, deltachat-jsonrpc/src/api.rs, deltachat-jsonrpc/src/api/types/login_param.rs | extends #15: `update_metadata` records the session's IMAP IDLE + COMPRESS=DEFLATE and the `/shared/vendor/deltachat/maxsmtprecipients` limit into `ServerMetadata`; `get_server_metadata` returns `canIdle`/`canCompress`/`maxSmtpRcptTo` (`null` until the relay connected). Must apply after the #15 ops |
| #17 | 1 | deltachat-jsonrpc/src/api.rs | `maybe_network` clones the contexts under `accounts.read()` and interrupts after releasing it — an IO restart holds the scheduler lock up to 30 s/task while tasks wind down, and the old lock-across-interrupt blocked every RPC on every account (Android chat-open stalls; trackers #175/#176) |
| #18 | 7 | core/src/scheduler.rs | scheduler interrupts (`inbox`/`smtp`/`ephemeral_task`/`location`/`recently_seen`/`inbox_idle`/`maybe_network_lost`) use `try_read()` and skip while a start/stop holds the write lock |
| #19 | 4 | tools.rs, mimeparser.rs, tools/tools_tests.rs | admin groups (#177): **disabled and archived at 2.71.0**; only the group-ID compat ops stay (42 ops in `archive/admin-groups/core-patch-ops.py`) |
| #20 | 4 | accounts.rs | keyed SQLCipher open via in-memory `set_velta_db_key` (never `VELTA_DB_KEY` env) (#178) |
| #21 | 2 | deltachat-jsonrpc/src/api.rs, scheduler.rs | start/stop_io_for_all_accounts release the account lock (#181) |
| #22 (attachments) | 51 | blob.rs and blob consumers, Cargo.toml/lock, context.rs | native attachment encryption VLTA (#178), including attachment-key re-derivation on passphrase change |
| #22 (config) | 8 | sql.rs, sql/sql_tests.rs, lib.rs | config cache no longer held across SQL; serialized setters/cache fills and slow-SQL diagnostics (#229) |
| #23 | 1 | configure.rs | autorelay default off (#relays) |
| #24 | 11 | transport.rs, smtp.rs, scheduler.rs, jsonrpc, smtp/smtp_tests.rs | per-relay enable/disable, including closing a paused relay's live SMTP connection (#189) |
| #91 | 1 | deltachat-jsonrpc-bindings/build.rs | export the generated OpenRPC document beside the TypeScript bindings |
| #25 | 4 | imap.rs | metadata updates release `context.metadata` across IMAP/DNS work (#242) |
| #26 | 8 | sql.rs, sql/sql_tests.rs | generation-guarded config cache fills without `config_mtx` on cache-miss reads (#243) |
| #27 | 13 | scheduler.rs, scheduler/connectivity.rs | replay scheduler interrupts skipped by `try_read()` on the next start (#244) |
| #28 | 1 | scheduler/connectivity.rs | lock-free connectivity response during IO start/stop (#245) |
| #29 | 1 | chat.rs | `get_reply_counts` looks up quoted messages by `rfc724_mid` with an indexed `CROSS JOIN` (#250) |
| #30 | 4 | smtp.rs | strict pinned sending: `ui.velta.send_strict` restricts SMTP candidates to the pin, closes a foreign bound connection, and names the pinned relay on failure (#286/#288) |

Re-vendor steps:

```
# 1. swap in the pristine upstream tree for the new tag (core/ = tarball/tag)
# 2. re-apply the quilt
python3 tools/apply-core-patches.py apply                # CONFLICT = anchor moved; nothing is written
# 3. prove it
python3 tools/apply-core-patches.py verify               # must report 315/315 (any missing marker fails)
python3 tools/apply-core-patches.py tree-check --fetch   # pristine v<Cargo.toml version> + quilt == core/
python3 tools/apply-core-patches.py self-test            # if you touched the tool
# 4. build + targeted tests (WSL on Windows)
cd core && cargo fmt -p deltachat --check && cargo check -p deltachat --lib --tests --locked
cargo nextest run -p deltachat --lib --locked -E 'test(/^(smtp|scheduler|context|imap|push)::/) | test(smtp) | test(background_fetch)'
```

The script is anchor-based (not line-diffs), so it tolerates unrelated
upstream churn. `CONFLICT` output means upstream reshaped an anchor — port
that op by hand using its VENDORISSUES entry, then update the op's
anchor/text in the script (never hand-edit `core/` alone). `verify` fails
on any missing marker, whether or not the anchor still exists (before
2026-10-10 it silently skipped ops whose marker AND anchor were gone and
still printed "N/N" — a false green). `tree-check` applies the quilt to the
pristine upstream tag (`--fetch` downloads
`github.com/chatmail/core/archive/refs/tags/v<version>.tar.gz`; or pass
`--upstream DIR`) and compares the whole tree: any file outside the quilt's
files that differs, drift in a quilt file, and extra or missing files fail.
Git-ignored paths are skipped; CRLF/LF-only differences are tolerated
except under `test-data/` (raw mail — upstream keeps CRLF bytes; the
2.61-2.63 vendors had 23 `.eml` files LF-converted, fixed 2026-10-10).
Directory symlinks upstream (`python/tests/data/key`) may be real
directories in a Windows checkout; same bytes = OK. CI
(`.github/workflows/core-patches.yml`) runs all of this on every push/PR
touching `core/**`, the tool or rpc-core.js. Remember the consumers table
below: patching `core/` alone changes nothing until the sidecar / APK /
prebuilts are rebuilt.

## 0b. Opt-in: re-apply the wasm series (Architecture C track)

> **Core 2.71.0 check (2026-12-16):** all 12 patches apply unchanged;
> `refresh-lock` re-pinned both locks (deltachat crate versions only).
>
> **Core 2.70.0 refresh (2026-12-16):** 0002, 0007 and 0012 re-anchored;
> 0012 and the velta-wasm wrapper moved to sqlite-wasm-rs 0.6.3; locks
> re-pinned with wasm-bindgen 0.2.128 (upstream's lock). Details in
> `docs/research/wasm-patches/README.md`.
>
> **Series at core 2.69.0 (2026-11-10):** ten patch files
> — 0001–0008, 0010, and 0011. The 0009 gap is intentional: its test-only
> changes were superseded by the production #22 attachment operations. Patch
> 0011 carries the current blob sync_fs facade and memfs `open_blob` routing.
> (2.66.0 refresh was #260/#261, 2026-11-04.)
> `support/locks/PROVENANCE` pins `wasm_bindgen_version=0.2.130`; use the
> matching CLI. Historical 2.63–2.65 rebase evidence remains in
> `docs/research/wasm-patches/README.md`, but is not a substitute for current
> verification. Landing the series into production `core/` still waits on the
> checklist §7 merge gate below; the working opt-in PWA does not waive it.

After §0 is green the wasm patch series
(`docs/research/wasm-patches/`) is re-applied with the dedicated, opt-in
applicator — **never** let a core upgrade silently ship wasm patches to
native consumers:

```
python tools/apply-wasm-core-patches.py apply-on-copy        # copy under .wasm-core-apply/, master core/ untouched
python tools/apply-wasm-core-patches.py verify-copy          # must report 10/10
```

Land them into production `core/` only after the merge gate in
`docs/research/wasm-core-landing-checklist.md` §7 passes
(Pavel's written go-ahead included). Per-bump rebase checklist lives in that
checklist §7; `refresh-lock` re-pins the copy's lockfiles (wasm-bindgen and
friends must stay pinned — Day 7/9 drift gotchas). Consuming the landed tree
means rebuilding every consumer in the table below again.

Rollback for the wasm layer specifically: it is a discrete patch stack, so
one revert of the landing commit(s) restores stock `core/` for native builds
(the series is `cfg(target_arch = "wasm32")`-gated; native behaviour is
parity-tested per checklist §3). Downgrade caveat from §9 applies unchanged
for database state.

## 1. Where the core is consumed

Every consumer must be rebuilt or swapped when the core changes:

| Consumer | Core form | Where it comes from |
|---|---|---|
| Windows desktop (Tauri) | sidecar process | `velta-app/src-tauri/binaries/deltachat-rpc-server-x86_64-pc-windows-msvc.exe` |
| Android (Tauri) | in-process Rust library | `core` workspace built into the APK by the gradle/NDK build |
| Browser/PWA | in-worker WebAssembly core | `packages/velta-wasm` built from an opt-in patched copy of `core/`; loaded by `app/js/worker-wasm.js` and packaged by `scripts/build-pwa.mjs` |
| Browser test rig / legacy remote transport | remote sidecar over WS/HTTP | `deltachat-backend/windows-x86_64/` and `deltachat-backend/android-arm64/` prebuilts |

## 2. The frontend contract (what must keep working)

`app/js/rpc-core.js` is the single integration point. An upgrade is only
compatible if all of the following hold:

**RPC methods actually called by the frontend** (grep `_call("` in
`rpc-core.js` for the authoritative list): `get_all_account_ids`,
`get_selected_account_id`, `select_account`, `start_io_for_all_accounts`,
`get_message_ids`, `get_messages`, `get_message`, `get_message_html`,
`send_msg`, `markseen_msgs`, `delete_messages`, `delete_messages_for_all`,
`forward_messages`, `save_msgs`, `send_reaction`, `download_full_message`,
`get_connectivity`, `get_connectivity_html`, `set_config`/
`set_config_from_qr`/`check_qr` (account + relay flows), `list_transports`/
`add_transport_from_qr`/`delete_transport` (multi-relay; since core 2.60.0
removal is immediate via `delete_transport` — `set_transport_unpublished`
no longer exists), `provide_backup`/
`get_backup_qr` + imex family, vCard family, chatlist methods,
`search_messages` (chat fulltext search),
`set_pinned_message_state`/`get_pinned_messages` (pinned messages),
`get_chat_contacts` (single-chat contact for out-of-list chats).
Payloads use
the JSON-RPC positional style; message loads expect the
`MessageLoadResult { kind: "message" }` tag.

**Event kinds the frontend maps** (`_handleCoreEvent`): `IncomingMsg`,
`IncomingMsgBunch` (no ids — frontend treats as "any chat"), `MsgsChanged`,
`MsgDelivered`, `MsgRead`, `MsgReadCountChanged`, `MsgFailed`,
`ChatlistChanged`, `ChatlistItemChanged`, `ChatModified`, `MsgsNoticed`,
`TransportsModified` (relays changed — mapped to `transports-modified`;
2.60.0+ emits it on the modifying device too, so it drives the reactive
relay status line and any open Relays modal), `MessagePinned` /
`MessageUnpinned` (mapped to `pinned-changed`; drives the chat-view pinned
strip), `ConnectivityChanged`,
`ConfigureProgress`, `ImexProgress`, and the
Info/Warning/Error family. Events arrive as `get_next_event` long-poll
responses shaped `{ contextId, event: { kind, chatId, msgId, ... } }`.

**Wire-format pitfalls:** the core serializes camelCase (`chatId`, `msgId`);
some transports deliver snake_case — `rpc-core.js` accepts both, but a new
renamed field silently breaks a feature with no error. `MessageState` and
viewtype enums are mapped in `_mapState`/`_mapViewtype`; new states arriving
for known messages will render as the fallback branch. Real 2.61.0 victims
of exactly this class: `BasicChat` lost `dmChatContact` (single-chat
contacts now come from `get_chat_contacts` — losing this silently emptied
the chat-head presence subtitle), the `Account` object lost `addr`, and
`Contact.was_seen_recently` became the `freshness` enum.

**Delivery contract:** every event must reach the frontend exactly once, and
`get_next_event` semantics (park until an event exists; each event handed to
exactly one waiter; response survives a client-side timeout) are load-bearing
— `tests/rpc-event-poll.test.mjs` pins the frontend side.

## 3. Phase 0 — Pre-flight

- [ ] Record the current core ref: `git -C core log -1`, `core/Cargo.toml`
      `version`, and the upstream version you are merging/upgrading to.
- [ ] Update the hardcoded core version in `app/js/ui.js` (`CORE_VERSION`,
      drawer footer + about modal) and `README.md`'s core-version mentions —
      the drawer footer also self-corrects at runtime via `get_system_info`.
- [ ] Clean working tree; note the app version you will release with.
- [ ] Baseline on the OLD core, so failures later are attributable:
      core tests under nextest in WSL (§4) and `node --test tests/**/*.test.mjs` (both
      must pass before you start; don't chase pre-existing failures
      mid-upgrade).

## 4. Phase 1 — Offline gates (no network, no accounts)

```bash
wsl -e bash -lc "cd /mnt/c/Users/pave/Velta/velta/core && \
  cargo nextest run --workspace --locked"   # core tests, process-per-test
cd core && scripts/clippy.sh && scripts/deny.sh   # CI quality gates
node --test tests/**/*.test.mjs      # frontend contract suites (repo root; Node 24 cannot scan tests/)
```

`deny.sh` needs `cargo-deny`, which is not installed in the WSL distro
(as of the 2.62.0 upgrade). Either install it once
(`cargo install cargo-deny --locked` in WSL) or skip it with a stated
justification — "zero dependency changes in `git diff core/Cargo.lock`"
is a valid one, since licenses/advisories can only change through deps.

Native Windows `cargo` cannot build the core: `openssl-sys` (SQLCipher
bundled) needs a perl with `Locale::Maketext::Simple`, which the MSYS perl
lacks — always run core `cargo` commands in WSL.

Plain `cargo test` is **not** a reliable gate: 2.60.0's suite has known
cross-test pollution via the process-global `SystemTime::shift()` test
helper (the tests print this warning themselves) — a varying set of ~4
time-dependent tests (`test_maybe_warn_on_outdated`, blob dedup, calls,
pinned-messages, …) fails per run, and every one of them passes in process
isolation. This is why upstream CI gates on `cargo nextest run --workspace`
(process-per-test). If nextest is not installed, re-run failed tests each
in its own `cargo test -p deltachat --lib <name>` process and require those
to pass.

- [ ] Core tests green under nextest / process-isolated reruns (skip
      `--ignored` slow tests unless the
      upgrade touches their area).
- [ ] Frontend suites green: `rpc-event-poll.test.mjs` (event long-poll
      contract: exactly-once dispatch, late-response salvage, account
      attribution), `rpc-account-isolation.test.mjs`,
      `chat-account-isolation.test.mjs`,
      `chat-msg-update-hardening.test.mjs` (duplicate-update short-circuit,
      tail-refetch coalescing), `app-account-isolation.test.mjs`.
- [ ] Frontend compiles clean against the new core's shapes: run
      `cd velta-app && cargo tauri dev` and boot past the splash.

## 5. Phase 2 — Single-account live check (desktop, real relay)

Use the AGENTS.md §7.2 setup: `tools/serve-dev.py` for the no-store static
frontend, a fresh sidecar binary, one throwaway chatmail account
(`dcaccount:` QR). Keep `velta.log`
(`%LOCALAPPDATA%\Velta\logs\velta.log`) open in a tail.

- [ ] Boot: transport switches mock → real; no "Event polling failed" lines
      (long-poll parks silently for minutes when idle).
- [ ] Receive: incoming message appears once (one pair of `onIncoming` log
      lines per message is normal for the polled event + bunch; two pairs is
      a duplication regression — see §7).
- [ ] Send: state walks pending → sent → delivered → read via `msg-state`
      events; ticks update in place.
- [ ] Read receipts: `markseen_msgs` produces no visible churn; the chat list
      unread counter clears.
- [ ] Connectivity bar: settles green; `get_connectivity_html` parses (per-
      relay segments + quota render in the drawer's detail bar).
- [ ] Idle 10+ minutes with the app open: log stays quiet (no repeating
      lines every few seconds).

## 6. Phase 3 — Functional pass (two accounts)

Two throwaway accounts SecureJoined to each other, one side driven by raw
RPC (`deltachat-rpc-client` or the test rig bridge), the other by the UI.

- [ ] Text, reply/quote, forward, reactions, edit if supported.
- [ ] Media both directions: image (aspect-box reveal), video (poster → tap
      to load → seeking works — a past regression had the sidecar mis-serve
      HTTP Range requests, which killed seeking; verify seeking in the
      DevTools network panel shows 206 responses), voice/audio, file
      download flow, oversized download ("Tap to download" path).
- [ ] Delete for me / delete for everyone propagates and removes the row.
- [ ] Group: create, invite via QR (SecureJoin), member list, outgoing to N.
- [ ] Second-device backup transfer (`DCBACKUP2`), vCard share/import.
- [ ] Account switch A→B→A while a send is in flight (isolation contract).
- [ ] Muted/archived/pinned chat list behaviors; drafts survive switches.

## 7. Phase 4 — Event-storm regression (the reason this plan exists)

A core upgrade can change how often events fire; the frontend is now
hardened (coalesced relay refresh, throttled tail refetch, duplicate-update
short-circuit — see AGENTS.md §11) but the failure mode is subtle and worth
re-checking on every upgrade:

- [ ] **Ignored-mail loop:** leave the account idle at the inbox for ~10 min
      with `velta.log` tailed. A repeating pattern of
      `chat-view onIncoming chatId=N current=N` pairs every ~2 s with the
      polls reporting `found 0 new` means the core is re-fetching an ignored
      mail each idle cycle (observed with `receive_imf.rs: Fetched
      unencrypted message, ignoring` — the mail was never marked seen on the
      server). Check the core diff for changes in `receive_imf.rs` /
      `imap.rs` seen-flag handling before blaming the frontend.
- [ ] **Console hygiene:** with DevTools open, no repeating
      `[virtual-scroller] The item is no longer rendered onscreen
      (onItemHeightDidChange)` warnings during idle or scrolling.
- [ ] **Event dedup:** a known event produces exactly one UI reaction —
      duplicate `onIncoming` pairs 1-5 ms apart indicate either double
      dispatch (frontend regression — `tests/rpc-event-poll.test.mjs`
      catches it) or the core emitting the same event twice (core regression).
- [ ] **DOM budget:** leave the app open ~15 min; the once-per-10-min DOM
      watchdog (`DOM budget: +N nodes…` in the Velta Diagnostics chat / log)
      must not fire.
- [ ] **Relay feedback:** during a send, the connectivity bar animates and
      settles; `relay: sending via …` diagnostics appear in short bursts, not
      continuously.

## 8. Phase 5 — Device checks

- [ ] Android APK with the in-process core: boot, receive while foreground,
      notification shows sender + snippet, tap-through works.
- [ ] Deep links (`velta://`, `dcaccount:`, `dclogin:`, `dcbackup:`) still
      route.
- [ ] Local chat (P2P) still works with the upgraded core in the same APK
      (it shares the tokio runtime and account dir).

## 9. Acceptance criteria & rollback

Ship the upgrade only when: all Phase 1 gates pass, Phase 2-4 have no open
finding that changes user-visible behavior, and `velta.log` over a 30-minute
idle+active session shows no repeating-line storms.

Rollback: the prebuilts are per-release artifacts — keep the previous
`deltachat-backend/*/deltachat-rpc-server*` and
`velta-app/src-tauri/binaries/` binaries (or the previous release tag)
and re-swap; the frontend has no schema migration state (accounts live in the
core's account dir — downgrade across a core that migrated the database is
NOT safe; test db-open-on-old-core before shipping a risky upgrade).

## 10. Build recipes

```bash
# Core RPC server (Windows sidecar / test rig) — native Windows build,
# needs tools/strawberry-perl + tools/nasm first on PATH (docs/agents/build-recipes.md §4.3.1);
# the recipe below writes to a separate target dir so it never fights the
# WSL test runs over core/target:
cd core && CARGO_TARGET_DIR=target-win cargo build -p deltachat-rpc-server --release
# → copy target-win/release/deltachat-rpc-server.exe into
#   velta-app/src-tauri/binaries/ (renamed with the target triple, and as
#   plain deltachat-rpc-server.exe) and deltachat-backend/windows-x86_64/

# Android (aarch64) prebuilt for deltachat-backend/android-arm64/ (Android
# PWA test rig only — the shipped APK builds the vendored core itself via
# gradle/NDK, and CI's build-android.yml handles releases):
# must be built in WSL with a Linux NDK. Windows-native cross-compile fails
# in openssl-sys (perl Configure exits 255) even with strawberry-perl on
# PATH and cargo-ndk driving the NDK wrappers (verified on the 2.62.0
# upgrade, 2026-09-26). Until rebuilt, that binary stays on its old core —
# acceptable: its consumer is the test rig, and core RPC changes so far
# have been additive for what the frontend calls.
```
