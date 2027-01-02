# KMP agent protocol, RPC and storage facts (moved from velka-kmp/AGENTS.md)

Moved verbatim on 2026-12-28 during AGENTS budget restructure. Originally
verified against vendored core 2.69.0; repo core is now 2.73.0 — re-check
version-sensitive entries against `core/` before relying on them.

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
  Background Dash sends (`askDashCopy`, `sweepDash`, `honorDashResend`) use
  `send_msg` (`sendMessage`) instead so they never overwrite or consume the
  chat's saved draft. On KMP a selected reply fragment (`replyFragment`)
  still sends as `> ` quote lines prefixed to text (`fragmentQuotePrefix`)
  with `quotedMessageId = null`, across text, attachment, sticker, voice
  and scheduled sends (web `_takeQuote` since #1132 sends native
  `quotedText` → `MessageData.quoted_text` → `m.quote` `JustText`; KMP
  native fragment quotes not ported yet).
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
  the draft, then tears down in a LAZY job published under `lockGate` with
  a per-lock `lockSeq`: only the newest lock's job (still `locked`) sets or
  clears `lockTearingDown`, calls `shutdownCore()` and wipes/re-locks, so a
  lock → unlock-during-draft → lock sequence cannot run two stops. Draft
  save still runs for an unlock that arrives mid-draft, but the stop is
  skipped under `lockGate` when `!locked`. `onAppUnlocked` unlocks under
  `lockGate` and either connects immediately on a still-running core
  (teardown skips stop) or `pending.join()`s a committed teardown before
  `connect(dekHex)`. `connect()` and `shutdownCore()` share `coreGate`:
  `connectGen` (`@Volatile`) and `connecting` are set under it; core publish
  (`attachCoreIfCurrent`) checks `gen == connectGen` after `RpcClient` init
  inside `coreGate`; post-`systemInfo()` `coreVersion`/`connected`/`locked`
  publish re-checks `gen` inside `coreGate`; `shutdownCore()` bumps
  `connectGen` and clears `core`/`transport`/`connected` and runs
  `platform.stopRpcServer()` inside `coreGate` (#1138). Tests:
  `AppLockTest`, `AppLockFastUnlockTest`, `ConnectAttachGenerationTest`
  (in `AppLockTest.kt`). Controls
  (`AppLockRow` + PIN dialog) live on Privacy & security (`Screen.Storage`),
  not Profiles (`AppLockRow` moved in #1113, #1109; `PinDialog` outside the
  scrollable `Column` — `PinDialogLayoutTest` targets `Screen.Storage`).
  `RpcShim.stopCoreOnce()` runs native `stopCore()` then wipes plaintext
  scratch once (`BlobUnseal.wipeScratch`: `unsealed-blobs`, `open-docs`,
  `edits` via `EditScratch.dir`); `wipeScratch()` bumps an `AtomicLong` wipe
  generation that `BlobUnseal.cachedFile` and `unsealToFile` check after
  unsealing, deleting `dst` and failing if a wipe ran mid-unseal so a late
  atomic rename cannot recreate plaintext after lock (#1116, #1120). Wipe
  failures are logged (`println`), not swallowed silently. `VeltaApplication.onCreate()`
  also runs `BlobUnseal.wipeScratch()` synchronously before `AppHolder.obtain()`
  so plaintext left by a crash/OS kill (where `stopCoreOnce` never ran) is
  dropped at process start too (mirrors desktop `purge_open_docs`). HTML
  attachment preview (`HtmlScreen.android.kt`) reads blobs via
  `BlobUnseal.readText(path)` (VLTA-unsealed through `cachedFile`, plain pass-through), never raw
  `File(path).readText()` — otherwise HTML attachments opened as ciphertext
  after #1118 (`tests/audit-report-followup-guards.test.mjs`). Open/download
  filenames go through `safeOpenName` (UTF-8 byte budget, default ≤240 B <
  255-byte `NAME_MAX`, short extension kept — never `.take(120)` chars which
  allowed up to 480 bytes for CJK/emoji on Linux and Android). The sync
  service is `remoteMessaging` like stable's CoreService (dataSync has the
  Android 15 6 h/day cap); `onTimeout` stops it cleanly as a guard.
- Database encryption + migration (#259 step 2): since #1086 the DEK reaches
  the core in memory via `deltachat::accounts::set_velta_db_key` in `x'<hex>'`
  form (core patch #178 key format — env `VELTA_DB_KEY` is removed, never
  `set_var`). The shim's own VLTA attachment readers read the same in-memory
  value from `SESSION_DB_KEY` via `session_db_key()` (`readBlob`,
  `unsealBlobToFile`, Dash, Loop; `unsealBlobToFile` was switched off env in
  #1118 — `tests/dek-install-env.test.mjs` forbids production `env::var("VELTA_DB_KEY")`).
  Before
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
## External deep links and backup restore security (#1169, #1176, #1180, 2027-01-01 sync)

- **External links pre-fill only (#1169):** BROWSABLE `dclogin:` / `dcaccount:` / `dcbackup:` links arriving via VIEW intents or shares and explicit `VELTAP2P1:` intents are marked `external = true` and never auto-run `welcomeSubmit` / `welcomeReceive` or `acceptLoopTicket`. They fill the Create / Second-device form or open Loop's paste dialog; an explicit user Continue / Pair tap is required (matches web `handleDeeplinkFromUrl`). Camera QR scans keep auto-submit because scanning is already user intent. Covered by `OnboardingTest`.
- **Backup restore on KMP goes through core `import_backup`:** `VeltaCore.importBackup` calls JSON-RPC `import_backup`, which on native core uses #1176's staged restore (`imex.rs`): unpack, import and migrations run in a separate temporary staging `Context` and commit into the already-open live pool via `sql.import` (live key preserved — on current master after #1203/#1231 staging DB lives beside the profile dir under an ephemeral `StagingPassphrase`, blobs move by rename with rollback-aside, and `PRAGMA schema_version` is bumped after commit; unpack rejects traversal/symlink/duplicate entries). A failed import never reopens the live DB without its key. `import_backup` auto-detects both standard TAR backups and #1179's fully encrypted outer container (Argon2id 19 MiB, t=2, p=1 + AES-256-GCM 64 KiB chunks with LAST flag/AAD over inner SQLCipher TAR); wrong-passphrase authentication fails before touching target DB or blobs. KMP's UI does not add a new export checkbox for #1180 — Tauri/web export UI owns that toggle.

## KMP unseal, Dash, webxdc and chatlist RPC contract update (core 2.73.0, quilt 502 ops, verified 2027-01-02)

Verified against master after #1217, #1229, #1230, #1234 merges (all PRs merged, 0 open):

- **Chat list loading (`VeltaCore.chatlistAll`, `core/VeltaCore.kt`):** calls JSON-RPC `get_chatlist_all(accountId, listFlags, queryString, queryContactId)` returning ordered `ids` plus all hydrated `items` in one round trip. `AppModel.loadChats` and `loadArchivedChats` call `chatlistAll`; on missing-method (`-32601` / method not found) sticky `chatlistAllMissing` switches to `chatlistEntries` + `chatlistItems` (`get_chatlist_items_by_entries` batch). `loadChats` no longer calls `get_chatlist_page` for full lists (`chatlistPage` API retained for paged callers).
- **Shim JNI surface (`core/RpcShim.kt`):** `startDash(accountsDir: String, cacheDir: String)` (called once via `startDashOnce(accountsDir, cacheDir)` from `CorePlatform.openDash` with `context.cacheDir.absolutePath`), `unsealBlobToFile(src, dst): Boolean` (internal scratch path only), `unsealBlobToStream(src: String, out: java.io.OutputStream): Boolean` (direct chunked stream to caller `OutputStream` — used by `BlobUnseal.writeToStream`), and `setAppLocked(locked: Boolean)` (`RpcShim.setAppLockedSafe` wrapper; default no-op `CorePlatform.setNativeAppLocked` on non-Android).
- **Native unseal and lock semantics:** `unseal_blob_to_file` accepts only canonical `dst` inside `unsealed-blobs/` (direct file) or `open-docs` (`open-docs/<file>` or one subdir level, no `ParentDir` components, non-symlink regular file if existing) and checks `velta_xfer::app_locked()` at start and immediately before atomic `rename`. `unsealBlobToStream` checks lock per chunk. `set_core_key(None)` marks native `velta_xfer` app lock immediately; `stop_core` sets lock synchronously before waking the worker to stop; `start_core` clears lock on `SERVING` reuse and on `Ok(1)` ready; `AppModel.lockNow` also calls `platform.setNativeAppLocked(true)` immediately under `lockGate` (and `setNativeAppLocked(false)` on unlock paths) so locks hold even during pre-draft-save teardown. `unseal_blob_to_file` / `unseal_blob_to_writer` use `session_db_key()` — never env `VELTA_DB_KEY`.
- **Dash offer scope (`dash_host.rs`):** candidate paths are canonicalized and accepted only under account `-blobs` roots at expected depth (`<acct>/<x>-blobs`, `accounts/<acct>/<x>-blobs`, or direct `<x>-blobs`), `xfer-in/`, `xfer/out/`, or inside app cache root only `attach-*`/`share-*` direct entries and `edits/` direct files. Anything else (including `dc.db`, `shared_prefs`, `dbkey.wrap`, `unsealed-blobs`) is refused.
- **Unsealed blob cache and shutdown:** `BlobUnseal.cachedFile` keeps a 256 MiB byte-bounded in-memory LRU index (key = SHA-256 over `srcPath` + file length + mtime, lazy once-per-directory load, hourly RAM age sweep) so cache hits do not `listFiles()` or `setLastModified` on disk. `writeToStream` never populates the cache (streams directly; `MainActivity` SAF `createDocument` deletes target URI on write error). `AppModel` coalesces `MsgDeleted` wipes per 300 ms burst and only for current-account relevant deletes; `shutdownCore` swaps core state/generation under `coreGate` then stops Loop/Dash and RPC outside the lock before scratch wipe.

