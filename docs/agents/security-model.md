# Security model — full rules and custody details (moved from root AGENTS §8)

Moved verbatim from root AGENTS.md §8 on 2026-12-28 during the AGENTS budget
restructure. Root AGENTS §8 carries the condensed hard invariants; read the
relevant section here when changing DEK custody, wraps, storage migration or CSP.

## 8. Security considerations

- **Encryption is handled by the core.** The frontend must never touch private
  keys or plaintext mail credentials; it only speaks JSON-RPC to the core.
- **Text-only mode (#300) is a renderer gate, not a transport guarantee.**
  `app/js/text-only-mode.js` decides what the interface loads: covered
  senders' attachments and link previews never get a media URL assigned
  (PWA service-worker reads included), but the mail core still receives
  message data per `download_limit`. Never describe it as stopping
  network downloads. The default state is `unknown` (localStorage key
  absent) and existing installs adopt it without any migration.
- **CSP.** The Tauri `tauri.conf.json` and `tauri.android.conf.json` set a
  restrictive CSP rooted in `default-src 'self'` with no `unsafe-inline` or
  `unsafe-eval` for scripts (inline scripts are blocked — that is relied on,
  e.g. by `boot-net.js`); `img-src`/`media-src` additionally allow the
  `blobfile:`/`webxdc:` custom-scheme origins and the loopback media server.
  The browser/PWA path (no Tauri header) carries the same policy as a meta
  tag in `app/index.html` (1.4.11) — Tauri-only scheme tokens (`ipc:`, `asset:`, …)
  are inert there and kept so the copies stay byte-identical. `diag.html`
  has its own looser dev policy (`unsafe-inline` for its single inline
  script). Keep it tight when adding new frontend capabilities, and update
  **all three** places together: both conf files and the meta tag.
  - `script-src` (1.4.40 cycle) carries ONE inline-script hash: the HTML
    viewer's link interceptor (`HTML_VIEW_LINK_JS` in chat-view.js) injected
    into the sandboxed srcdoc frame. The hash whitelists those EXACT bytes —
    change the snippet and the three CSP copies in one commit. Mail's own
    inline/remote scripts stay blocked.
  - `frame-src https:` used to serve the JS iframe in-app browser, which is
    removed (unreleased v1.5.15); no web UI code loads remote URLs in an
    iframe any more. Check before narrowing it. V-06's fix (#64) is elsewhere: the HTML viewer's
    `onFrameLink` now verifies `e.source === frame.contentWindow`, so only
    the srcdoc mail frame can hand links to the open chain — do not replace
    that check with origin string matching (the srcdoc frame's origin is
    opaque/null).
  - `connect-src` is loopback-only again (1.4.16): the github hosts that the
    update banner briefly added were removed — the version check runs
    shell-side (`get_latest_version` ureq command in lib.rs), and shell HTTP
    is not CSP-bound, so the renderer has NO GitHub reach. Do not re-add
    github hosts for it: release downloads 302 to a randomized CDN URL, so
    CSP path pinning can never scope them (CSP paths are not a security
    boundary), and the cross-origin page fetch fails on CORS regardless
    (GitHub's CDN sends no ACAO headers — that is what silently killed the
    banner in 1.4.14/1.4.15). Do not re-add `ws://127.0.0.1:20808` or
    `http://127.0.0.1:20809`: that service APK is gone, and nothing
    authenticated the listener. Never re-widen connect-src beyond loopback.
- **Webxdc sandbox is opaque-origin.** `webxdc-manager.js` deliberately omits
  `allow-same-origin` from the iframe sandbox: every mini-app document gets a
  unique opaque origin and can reach neither the host page nor other apps'
  data. The shim's postMessage bridge works unchanged (`webxdc_serve`
  answers with `Access-Control-Allow-Origin: *`), and `webxdc-shim.js`
  shadows `localStorage`/`sessionStorage` with an in-memory store because
  real storage throws in opaque origins. Do not re-add `allow-same-origin`
  — all webxdc apps share the `webxdc.localhost` origin, so same-origin
  would let a malicious app read every other app's blobs.
- **webxdc blob serving is instance-gated** (V-05/#63): `webxdc_serve`
  refuses any non-icon blob whose `<account>/<msg>` prefix differs from the
  instance registered via the `webxdc_begin` command — the manager calls it
  right before setting the iframe `src` (never rely on an index request to
  set the open instance; that is the request an attacker could forge).
  ACAO `*` stays because opaque-origin frames need it for fetch(); the gate
  is what keeps cross-instance reads dead. Only `icon.*` files are exempt
  (chat-list cards load them for apps that are NOT open; icons are public
  to every chat member anyway).
- **Webxdc responses carry their own CSP** (`WEBXDC_CSP`, webxdc_serve.rs):
  the app CSP does not apply to custom-protocol responses, so without it
  mini-apps had unrestricted network access. KEEP it on every webxdc
  response; no remote hosts, webxdc origins + `data:`/`blob:` only. Do NOT
  add `webrtc 'block'` (Delta Chat desktop ships it): Chromium logs
  "Unrecognized Content-Security-Policy directive" for every webxdc app and
  ignores the directive anyway — WebRTC is instead disabled in the injected
  shim (RTCPeerConnection stubbed before app scripts run, webxdc-shim.js).
- **Blob/media servers answer only the app's own origin** (`media_cors`,
  lib.rs): no `Access-Control-Allow-Origin: *`; requests with a foreign
  Origin — including `null` from sandboxed frames (webxdc, HTML viewer) —
  are refused. The loopback media token is 128 bits from `OsRng`.
- **Peer-supplied ids never reach a path unchecked** — local-chat transfer
  ids go through `is_safe_transfer_id` (p2p.rs) before `partial-{id}`.
- **Message-derived strings are always escaped** before `innerHTML`,
  including reactions (the core accepts any short token as a reaction).
- **Deep links ask before doing damage** (1.4.28): a `dcbackup:` link (any
  web page or app can open one) confirms with the user before importing and
  switching to a profile — `handleDeeplinkFromUrl` shows a `confirmModal`
  and pins the account epoch across it. KEEP that confirmation. Note
  `chooseRelayOrNewProfile` renders no "new profile" button for `dclogin:`
  — the lookup must stay optional-chained or the flow dies on a TypeError.
- **PWA protocol handler.** `manifest.webmanifest` registers `web+dcaccount` as a
  protocol handler. Validate incoming `?qr=` parameters before passing them to
  the core.
- **Invite links.** `app/js/invites.js` parses invite links, mirrors custom hosts onto
  the canonical `https://i.delta.chat/#…` scheme the core accepts, and renders them as
  invite cards. Only links whose host is in the domain registry (drawer → "Invite link
  domains"; built-ins mirror the AndroidManifest intent filters) are treated as invites.
  Short invite links (`https://deltachat.id/<name>`, the username service) are detected
  and expanded to the full invite URL (the page JS-redirects, so it is a fetch + HTML
  extraction, not a 3xx follow): shell-side via the `expand_invite_link` command
  (renderer fetch is CORS-blocked), with a bare-fetch fallback and a localStorage cache
  (`velta-short-invites`). Until expanded, messages render a pending card hydrated by a
  document-level MutationObserver in `invites.js`. `openpgp4fpr:` QR text rides the
  same pipeline: the manifest scheme entry makes Android offer Velta, and
  `parseInviteLink` passes the text through to the core natively (1.4.26).
- **Trusted binaries.** The prebuilt `deltachat-backend/` binaries are static
  except for system libraries. If you rebuild them, prefer vendored OpenSSL and
  SQLite to minimize external runtime dependencies.
- **No unsafe code in the core.** The `deltachat` crate forbids `unsafe`; keep
  it that way.
- **Data at rest is keyed (#178) on native keyed shells (Tauri desktop/Android and KMP Android) — one live mode since #916; PWA encrypts its whole OPFS snapshot.** One random
  256-bit DEK per install opens every account's SQLCipher database; it
  reaches Tauri Android in-process core as the `VELTA_DB_KEY` env var
  (core quilt patch #20). The rpc-shim sidecar instead hands the DEK to the
  core in memory (`set_velta_db_key`, patch #20 — never `set_var` in env)
  and reads session attachment keys from memory. Tauri desktop
  starts `velta-rpc-server --db-key-stdin`, strips any inherited
  `VELTA_DB_KEY` from the child and writes the DEK (an empty line =
  keyless) as the first stdin line; the sidecar refuses to start if stdin
  ends before that line. Callers without the flag (KMP desktop, benches,
  tests) pass the env value once at startup; `main` strips it from env. Custody per platform:
  desktop keychain (`keyring`, scoped per identity since #527:
  `chat.velta.dbkey.<identifier>` — the legacy shared `chat.velta.dbkey`
  item is adopted only when it demonstrably opens this identity's
  databases, then isolated), the app-lock PIN, or
  Windows Hello. Either wrap REPLACES the keychain as the key root. The
  PIN is Argon2id in `<data>/dbkey.wrap`. Windows Hello (rewritten 11-07,
  `cfg(windows)`, `win_hello.rs`) AES-256-GCM-wraps the DEK under
  `SHA-256("velta-hello-kek-v1" || signature)`, where the signature is a
  KeyCredentialManager sign of a fixed challenge (credential
  `chat.velta.dbkey`, created on first enable) — the signature IS the Hello
  gesture, so enable prompts once and every unlock prompts. NCrypt is NOT
  usable here: `NCryptCreatePersistedKey` on the Passport provider returns
  NTE_INVALID_PARAMETER (0x80090027) for every third-party name (creation is
  fenced to OS components; measured Win11 26300), and the default NGC
  decryption key refuses third-party decrypt (NTE_BAD_KEYSET, no prompt).
  KeyCredentialManager has no delete API — "clear" drops the wrap and leaves
  the dormant credential. The prompt (CredentialUIBroker's "Credential
  Dialog Xaml Host") is auto-focused by a watcher thread while create/sign
  is in flight — from an unpackaged desktop app it otherwise opens behind
  the calling window; the WinRT API takes no parent HWND. The wrap is
  `<data>/dbkey.wrap.hello` (`VLTHW` +
  version + `nonce‖ct`, 66 bytes). `hello_wrap_path` is `#[cfg(windows)]`
  and `hello_wrap_ct` is `#[cfg(any(windows, test))]`: a macOS release build
  denies unused functions (`-D warnings`), and an ungated helper fails the
  DMG the way v1.4.44's `chat_link_with_token` did. `hello_set` verifies the
  seal with a local GCM round-trip before the file is written and the
  keychain item is deleted; a cancelled prompt leaves the keychain. Both
  wraps may be set. Removing one leaves the other. Removing the last writes
  the keychain first, then deletes the file. Do not put a consent popup in
  front of DPAPI — any process running as the user can skip it.
  `hello_supported` is device support (`IsSupportedAsync`), not merely
  Windows; the button stays hidden otherwise. A wrap session STARTS LOCKED:
  the sidecar spawns
  keyless, `unlock_with_pin` / `unlock_with_hello` re-migrates and respawns
  it keyed (`spawn_sidecar` owns the child). The lock screen is Hello when
  that wrap exists, and the PIN form as well when `dbkey.wrap` exists.
  `lock_now` emits the same shape. `probe_db_lock` must copy both `mode`
  and `pin` or the PIN form disappears on cold start;
  Android Keystore (`org.velta.VeltaKeystore`) with the optional biometric
  lock (`org.velta.VeltaLock`: an auth-bound KEK `velta_kek_auth` wraps the
  DEK into `dbkey.wrap.auth`, the plain wrap is removed, and
  `init_android_core` bails "app-locked" until the activity's
  BiometricPrompt hands the DEK to `VeltaCore.startWithDek` — headless
  push/job cold starts stay down). Android since 1.4.89 also has the Velta
  app-lock PIN (same Argon2id wrap, `noBackupFilesDir/dbkey.pin.wrap`,
  `android_pin_set/clear/unlock` in lib.rs; with it the plain wrap is
  removed and init bails "app-locked" with `DB_LOCK_STATUS` mode pin) and
  the biometric prompt accepts `BIOMETRIC_STRONG | DEVICE_CREDENTIAL` on
  API 30+ (no negative button then; API 28-29 strong biometric only).
  The native lock overlay (`VeltaLock.showLock`) keeps a persistent
  **Unlock with biometrics** action. **Use PIN** is offered on both lock
  screens when the Velta PIN is on: cold start (`allowPinFallback` while
  the core is keyless) dismisses to the WebView PIN gate; auto-lock over
  a running core verifies in place via `VeltaCore.verifyAppLockPin` /
  JNI `verifyAppPin` (Argon2id + GCM against `dbkey.pin.wrap`, no DEK
  handover — the running core already holds the key; shared backoff with
  the cold-start gate). Auto-lock never `hideLock()`s on that button.
  A cancelled biometric prompt leaves the Unlock action; it re-auths when
  the core is running and unwraps the DEK when keyless.
  The prompt must run on the main thread (`runOnUiThread`); every unlock
  DEK goes through `db_key::prepare` (migration) before the core opens;
  failures carry the BiometricPrompt code+message to the toast, Diagnostics
  and velta.log. Android wrap layout is `[1][12B iv][ct ‖ 16B tag]` sized
  from the doFinal output (`VeltaKeystore.pack`) — sizing it from the
  32-byte plaintext threw on every wrap, so until 1.4.89 Android never
  stored a key and ran keyless. The UI lives in the app-wide **Privacy &
  security** screen (Tauri `openPrivacySecurity` on the main drawer; KMP `Screen.Storage` via Privacy & security row), not
  in Profile management. PWA: the DEK is PBKDF2/PRF-wrapped in
  OPFS (`db-crypt.js`/`db-lock.js`, optional PIN + recovery-code second
  wraps), and the whole OPFS snapshot is AES-GCM encrypted. Native attachments
  (`dc.db-blobs/`), app-local `uploads/` and `<data>/thumbs/` use the VLTA
  format when the raw DEK is present: HKDF-SHA256(`velta/attachments/v1`)
  derives a profile master key, each blob has a random wrapped file key, and
  independent AES-256-GCM 64 KiB chunks support seek and Range reads without
  plaintext temporary files. Core and native readers fail closed on a missing
  or wrong key; legacy blobs migrate one atomic replacement at a time. Deduplication
  hashes plaintext, default TAR backups contain standard plaintext entries, and imports
  encrypt under the destination key. The optional fully encrypted backup
  (`export_encrypted_backup` / `ImexMode::ExportEncryptedBackup`, #1179, UI checkbox
  on Tauri desktop/Android default unchecked, hidden on PWA) wraps the standard
  inner SQLCipher TAR in an outer Argon2id (19 MiB, t=2, p=1) + AES-256-GCM
  container using 64 KiB authenticated chunks with a LAST flag and AAD binding
  header/index/flags so attachments are encrypted too; inner TAR is piped
  straight into encryption so plaintext TAR/blobs never touch disk, and
  `import_backup` auto-detects both formats (first-chunk AEAD auth before inner
  import). On native core (`#1174`/`#1176`), `import_backup_stream` stages
  unpack, `sql.import`, version check and migrations in a separate temporary
  staging `Context`, then `commit_staged_backup` copies blobs under
  `attachment_migration` lock and imports into the already-open live pool
  (`sqlcipher_export` into `main` keeps the live key; pool never reopened with
  `""`), so a failed import keeps DB encryption and original blobs intact. PWA keeps its whole-snapshot protection
  (no raw DEK reaches WASM); the separate large-file/Lufi staging path is not
  VLTA-encrypted. OS notifications omit encrypted avatar images rather than
  writing plaintext copies. The desktop thumbnail cache is still wiped in
  `lock_now` and regenerates on demand from the local originals.
  Storage mode (#916): keyed shells have one live storage mode —
  SQLCipher + VLTA (`VeltaEncrypted`). Plaintext `standard` storage (#889)
  is retired as a destination: `resolve_storage_mode` returns
  `VeltaEncrypted` for fresh installs and leftover `standard` markers,
  startup rewrites a `standard` marker to `velta-encrypted` and runs the
  existing keyed `prepare` (`sqlcipher_export`) before the core opens any
  DB, and `Context::open` with our key seals remaining plaintext blobs
  (`migrate_plaintext_blobs`). Tauri `convert_to_standard_storage` refuses
  (`PLAINTEXT_STORAGE_RETIRED`, `can_convert` false, button hidden) and KMP
  `storageConvertSupported()` / `showStorageConvert` are false; KMP's
  shim `start_core` runs `db_key::prepare` pre-open, so KMP standard →
  encrypted upgrades in place without a TAR round-trip (#911 closed).
  Upgrade rollback (#916 follow-up): `dc.db.verifying` marks a swap not yet
  verified. The new encrypted `dc.db` is re-opened and checked (quick_check,
  row counts, identity) on the same boot and `dc.db.plain.bak` is deleted
  right away. The markers are cleared as soon as the database is verified or
  opens with the key, before the backup is deleted, so a used encrypted
  database is never rolled back to the old plaintext later. A rollback also
  moves `dc.db-wal`/`-shm`/`-journal` into the quarantine, because SQLite
  would replay the encrypted WAL into the restored plaintext.
  Sealed shell stores (#621): Tauri `scheduled.json`, `proxies.json` and
  `ws_transport.json` are AES-256-GCM sealed (`vss1:`, `store_seal.rs`)
  under per-store HKDF-SHA256 subkeys of the live attachment key, with the
  prefix, info string and file name as AAD. Plaintext files are sealed in
  place on the first start with a key; while the app is locked the stores
  are neither read nor written, and due scheduled messages wait for unlock.
  Desktop boots the saved proxy and WebSocket transport again after unlock,
  with the app handle.
  Interrupted pre-#916 cutovers still recover with their original sweep
  and `StorageBoot` rules. Exception: KMP Compose Desktop has no DB-key
  custody yet (`storeSealing()` false) and stays keyless. KMP desktop
  `velta-rpc-server` needs `VELTA_ACCOUNTS_DIR` (`Platform.kt` sets it with
  `DC_ACCOUNTS_PATH`) and `ProcessRpcTransport` drains stderr; failed boot
  sets `bootFailed` and renders status + Retry on `Screen.Booting` (#915).
  Agent rules: the one-time plaintext migration runs BEFORE the
  core opens anything and must never see an open `dc.db`; `sync_file` must
  open with `write(true)` on Windows (`sync_all` on a read-only handle =
  Access denied, silently killed every migration once); Kotlin `external
  fun` in an object needs `@JvmStatic` to match a static JNI symbol
  (JNI binds by name at runtime — a mismatch compiles clean everywhere);
  db_key tests live in `velta-app/src-tauri/src/db_key.rs` and need the
  §4.3.1 toolchain locally; the i18n test validates every `R.string.*` a
  Kotlin file references against `values*/strings.xml` in all locales.

## Public-repo leak rewrite history (from root AGENTS §6.6 tail)

On 2026-10-09 the identifiers leaked into 6 commits across 2 sessions and
the whole history was rewritten with `git filter-repo`
(--replace-text + --replace-message; force-push `88f15966` → `15372ed`).
Consequences to remember: commit SHAs from 2026-10-09 cited in old notes,
chat summaries, or issue bodies are DANGLING (pre-rewrite); old SHAs stay
fetchable on GitHub by exact SHA until GC; and any other working copy of
this repo must `git fetch && git reset --hard origin/master` before its
next push or the tainted commits come back.
