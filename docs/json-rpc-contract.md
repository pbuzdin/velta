# JSON-RPC is the core contract

Four shells talk to the same vendored Delta Chat core (`core/`, 2.73.0). The
only supported core API is **JSON-RPC 2.0** from `core/deltachat-jsonrpc`
(yerpc `CommandApi` / `RpcSession`). Method names and positional params
are those in `core/deltachat-jsonrpc/src/api.rs` (`#[rpc(all_positional)]`);
`deltachat-rpc-server --openrpc` dumps the spec.

A new core capability is a new JSON-RPC method (or a row in the exception
table below). It is not a new `deltachat::` call from a shell, a new env
var, or a new JNI/wasm export that skips the session.

UI code (`app/js/rpc-core.js`, `velta-kmp/…/VeltaCore.kt`) must keep using
that surface. Demo mode (`app/js/mock-core.js`) implements the same
methods.

---

## Allowed surface per shell

### 1. Desktop Tauri — sidecar stdio

`velta-app` does **not** link the core. It spawns `velta-rpc-server`
(`SIDECAR_NAME` — the shim bin from `native/rpc-shim/src/main.rs`) with
cwd = the accounts dir and speaks JSON Lines on stdio.

- Page: `app/js/transport.js` `tauriTransport` → `invoke("rpc", { request })`.
  `rpc` in `velta-app/src-tauri/src/lib.rs` writes one line to sidecar
  stdin (`write_rpc_stdin`). Desktop (#49) parks the JSON-RPC id in
  `RpcState.web_pending` and **returns** the matching response line; the
  `velta-rpc` event carries only what the core pushes (notifications).
- Shell itself: `sidecar_call` (ids `velta-shell-*`) — same stdin/pending
  path. `proxy_desktop.rs` uses it for `get_config` / `set_config` /
  `start_io` / `maybe_network`.
- webxdc protocol handler: JSON-RPC with ids `wxdc-*`, routed into
  `RpcState.wxdc_pending` (`webxdc_serve.rs`). Still JSON-RPC.

**Known reach-around:** sidecar respawn swaps stdin. `spawn_sidecar`
kills the previous child (`SIDECAR_CHILD`), starts a new process (the
SQLCipher key rides `VELTA_DB_KEY` on the process env, so re-keying
means a new process), and replaces only `RpcState.stdin`. The reader
thread is tied to that spawn's stdout; in-flight `web_pending` waiters
see "rpc response channel dropped (sidecar restart?)". Lock/unlock
(`unlock_with_pin`) depends on this. Do not "simplify" by writing to a
dead child's stdin.

### 2. Android Tauri — in-process yerpc

Same JSON-RPC methods, no sidecar. `init_android_core` builds
`deltachat_jsonrpc::api::Accounts` + `CommandApi` + `yerpc::RpcSession`
inside `libvelta_app.so`. Requests arrive on an mpsc (`RpcState.tx`);
`session.handle_incoming` runs them; responses/events emit `velta-rpc`.

- Page: the same `invoke("rpc")` command (write-only on Android; the
  forwarder emits every line).
- Headless (push / `CoreService` / job / alarm): `ensure_android_core`
  reuses the one `ANDROID_CORE` so two `Accounts` never share a
  directory. `bg_rpc` (`bg-*` ids, `bg_events.rs`) is still JSON-RPC —
  `background_fetch` and `get_next_event_batch` go through the session.

The crate **does** link `deltachat` (`Cargo.toml` android target) so the
shell can hold `ANDROID_ACCOUNTS` and call `Context` methods. That is
the in-process exception, not a second API. See the table.

### 3. PWA wasm — worker JSON-RPC

No native shell. `transport.js` (only when `VELTA_PWA.wasmCore` /
`?wasm=1` and no `__TAURI__` / `VeltaBridge`) boots
`WorkerWasmTransport` → module worker `app/js/worker-wasm.js` →
`packages/velta-wasm` `init` / `DeltaChat.receive`.

The wrapper is the same `Accounts` + `CommandApi` + `RpcSession`. JS
sends a JSON-RPC line; `on_message` posts one back. File/blob reads for
the page (`readCoreFile`, identity backup, `/blob?p=`) are memfs/sqlite
VFS helpers on the wrapper, not core mail methods.

### 4. KMP — JNI JSON-RPC (not direct core types)

Kotlin never imports core Rust types.

- **Android:** `RpcShim.startCore` (`native/rpc-shim`) loads
  `libvelta_rpc_shim.so`, which builds the same `Accounts` +
  `CommandApi` + `RpcSession` **inside the app process**. There is no
  listening port: Kotlin hands a line to `RpcShim.sendLine` (JNI), the
  session answers through the JNI callback `RpcShim.onNativeLine`;
  `JniRpcTransport` is the byte pipe and `RpcClient` / `VeltaCore` the
  typed facade. The Loop engine rides the same pattern as a second JNI
  channel (`startLoop` / `sendLoopLine` / `onLoopLine`), also without a
  port. One session per process: a second `startCore` while running
  reuses it (`startCoreOnce`).
- **Desktop:** the sidecar is the SAME shim crate's bin
  (`native/rpc-shim/src/main.rs`, shipped as `velta-rpc-server`), spoken
  to over stdio exactly like shell #1 (`ProcessRpcTransport`).

The shim adds nothing outside the session: the push device token goes
through the normal JSON-RPC method `set_push_device_token` (added
upstream-side in #225 and dispatched by yerpc like any other call — the
old pre-dispatch intercept is gone).

---

## Known exceptions

| Exception | Shells | Keep / fix | One-line reason |
|---|---|---|---|
| Sidecar respawn stdin-swap (`SIDECAR_CHILD` → `RpcState.stdin`) | Desktop Tauri | **keep** | DEK arrives over stdin (`--db-key-stdin`) and is held in memory by the shim (`set_velta_db_key`, never env); lock/unlock must replace the child without dropping the managed `RpcState`. |
| `VELTA_DB_KEY` env (`x'<64 hex>'`) | Android `init_android_core` (in-process); legacy sidecar fallback (rpc-shim `start_core` uses in-memory `set_velta_db_key` instead and strips env `VELTA_DB_KEY`) | **keep** | Quilt #20: SQLCipher open inside `Accounts::load_accounts` / `add_account` via in-memory `set_velta_db_key` once set, else env. JSON-RPC has no `open` / `change_passphrase`. Unset = upstream empty passphrase. |
| Pre-open SQLCipher migrate (`db_key.rs`) | Desktop + Android Tauri | **keep** | Plaintext `dc.db` must be rewritten before `Accounts::new` opens the files. |
| `ANDROID_ACCOUNTS` + `deltachat::Context` (`proxy_android.rs`; headless `start_io`; `stop_background_fetch`; UnifiedPush `set_push_device_token`) | Android Tauri | **keep** (narrow) | In-process owner for headless proxy/push/IO. Desktop twin already uses JSON-RPC (`proxy_desktop` / `sidecar_call`). Do not add more `Context` calls — use `bg_rpc` or a new method. |
| Wasm memfs + sqlite VFS (`vfs_*`, `sqlite_*`, OPFS checkpoint) | PWA | **keep** | Persistence for an in-memory core; not chat/mail state. |
| Wasm `deltachat::net::ws_tcp::set_ws_proxy_url` | PWA `init` | **keep** | Browser cannot dial IMAP/SMTP; the tunnel URL is process config, set once before the session. |
| PWA snapshot KEK (`dbKey` / `db-crypt.js`) | PWA | **keep** | Encrypts the OPFS snapshot. Not `VELTA_DB_KEY` / SQLCipher. |
| Attachment encrypt + Range serve (`velta-attachment`, `ATTACHMENT_KEY`, `blobfile://`, `write_attachment`) | Desktop + Android Tauri | **keep** | Shell-side media protocol (WebView Range). Core quilt #22 already encrypts blob writes inside the core. |
| Other Tauri commands (p2p, proxy *store*, ws_transport, scheduled, lufi, cryptex, notify, share, lock, media, battery, …) | Tauri shells | **keep** | OS/shell capabilities. They must not grow a second copy of core mail state. Core-visible proxy *settings* on desktop already go through JSON-RPC. |

Shell-side state that *mirrors* core state (saved SOCKS5 list, scheduled
outbox, notify prefs) is allowed only as a cache or a queue the shell
owns. The source of truth for accounts, chats, messages, and transports
is the JSON-RPC session.

---

## Round trips, payload size and binary data (#799)

JSON text stays the encoding. What a screen costs is round trips and
payload size, and both are measured with `node tools/rpc-screen-trace.mjs`:
the real `JsonRpcCore` over a scripted core, with payloads that carry every
field of the wire structs. `tests/rpc-screen-trace.test.mjs` pins the round
trips, so a change that adds one fails.

| Screen (web + Tauri data calls) | Core with `get_chatlist_all` + paging ops | Core without them |
|---|---|---|
| Chat list, full load (200 / 5000 chats) | 1 round trip: `get_chatlist_all` (ordered ids + all items hydrated in batched SQL, ~116 KB / ~2.95 MB response; ~117 KB / ~2.95 MB total) | 3 round trips: failed `get_chatlist_all` probe, then `get_chatlist_entries` + one `get_chatlist_items_by_entries` (~118 KB / ~2.97 MB total) |
| Chat list, one chat changed | 2, 24 KB (ids + the changed item) | 2 |
| Open chat, newest 50 of 50,000 | 1, 50 KB | 3, 338 KB: 289 KB of it is the full id list |
| 5 older pages | 5, 248 KB | 5, 246 KB (the id list is cached) |
| Open chat at the first unread | 2, 59 KB | 4, 348 KB |

- The aggregate quilt ops are `get_chat_history_page` (#899), `get_chatlist_page`
  (#903) and `get_chatlist_all` (folded into the same #799/#903 quilt op).
  Every client falls back to `get_message_ids` + `get_messages` and
  `get_chatlist_entries` + `get_chatlist_items_by_entries` when a method is
  missing; the failed probe costs one round trip per session and method.
- Full-list consumers (`getChatList` in JS, KMP `chatlistAll` used by `loadChats`
  and `loadArchivedChats`) call `get_chatlist_all`, which hydrates **all**
  ordered `ids` through `get_chat_list_items_batch` (chunks of 400, bulk `IN` SQL)
  and returns `{ids, items}` in one RPC. They never pre-call 50-item
  `get_chatlist_page` and then fetch an eager `missing` batch in a second round
  trip; their `-32601` fallback goes straight to `get_chatlist_entries` + one
  `get_chatlist_items_by_entries` call. `get_chatlist_page` (first 50 rows in
  `items`, `CHATLIST_FIRST_SCREEN`) remains for callers that hydrate on demand.
- On-demand message text and batch group refs: `MessageObject` carries
  `textTruncated` (`bool`) instead of duplicating the full DB body in `fullText`;
  Edit taps `get_message_full_text(account_id, message_id)` for truncated rows
  (#1095). Group chips resolve bursts through `find_chats_by_refs(account_id, refs)`
  (one SQL query, one SHA-256 per group `grpid`, capped at 256 refs per RPC);
  `find_chat_by_ref` shares the same `find_chats_by_refs` core helper (#1161).
  `find_chats_by_refs` is in the `velta` quilt only until #1161 lands in `velta-core`.
- The web app's default chat list uses incremental refresh:
  `incrementalChatList` in `app.js` reconciles entry ids and fetches items only
  for changed/visible chats. `getChatList` runs full-list loads for a search,
  in P2P mode, or on a core without chat-list events.
- Decoding is not a bottleneck. `JSON.parse` of the largest payload here, a
  2.95 MB list of 5000 chats, takes about 6 ms on desktop Node; a 50-message
  page takes 0.1 ms. A binary encoding of the same API (MessagePack, CBOR)
  would save a fraction of that, so it is not adopted. Reconsider only with
  a profile that shows encode or decode time on a screen's critical path.

### Bytes that travel as JSON

| Path | Where | Size | Verdict |
|---|---|---|---|
| `get_webxdc_blob` | Tauri protocol handler, for every file a webxdc app loads (`webxdc_serve.rs`); KMP WebView (`WebxdcScreen.android.kt`); PWA for icons only, app files go through `readCoreFile` | whole archive files, base64, no cap | moved off JSON on Tauri and KMP (#1012): the shell reads the entry from the `.xdc` blob (`get_message` gives the path, a small JSON reply). Both fall back to the RPC for encrypted zip entries, unsupported compression and a missing blob path, and for `icon.png` / `icon.jpg` and the default icon, whose format and size checks stay in the core (Tauri also serves the default icon locally). PWA icons base64-free (#799 step 2): `WorkerWasmTransport.webxdcBlobBytes` calls wasm-bindgen `DeltaChat.webxdc_blob_bytes` in the worker (core `Vec<u8>` → `Uint8Array`, 32 MiB core entry cap) and transfers it over `postMessage`; glue built before this method falls back to running `get_webxdc_blob` JSON-RPC inside the worker and transferring decoded bytes |
| `get_http_response` | app browser, downloading an `.xdc` (`app-browser.js`) | up to 32 MiB, base64 (about 43 MB of JSON) | moved off JSON on Tauri (#1012): the `download_xdc_bytes` command returns raw bytes (`tauri::ipc::Response`), capped at 32 MiB, through the account proxy when one is set. PWA base64-free (#799 step 2): `WorkerWasmTransport.httpResponseBytes` calls wasm-bindgen `DeltaChat.http_get_bytes` → bounded `deltachat::net::read_url_blob_capped` (32 MiB on native `http.rs` and wasm `http_wasm.rs` via wasm series `0015`) → `Uint8Array` over `postMessage` transfer, with zero JSON/base64 and no CSP `connect-src` change; glue before this method falls back to worker-local `get_http_response` JSON-RPC + decode |
| `send_webxdc_realtime_data`, `WebxdcRealtimeData` | webxdc realtime | at most 128 KB as a byte array | keep: the core has no binary API for it |
| `parse_vcard`, `make_vcard` | vCard cards, identity export | KB-scale | keep |
| `fetch_link_preview` (Tauri command) | link previews | at most 512 KB as a data URL | keep, capped |
| Attachments, avatars, profile images | paths in JSON; bytes over `blobfile://` / `read_media_bytes` (Tauri), `/blob?p=` (PWA), `RpcShim.readBlob` (KMP images) / `RpcShim.unsealFile` (KMP unsealed file) | — | already off JSON |

### Worker binary body channel (#799 step 2, PWA)

- Internal `Worker` messages `{ type: "binary-call", id, kind: "http" | "webxdc", ... }` →
  `{ type: "binary-ok", id, bytes, mimetype }` (transferred with `[bytes.buffer]`) or
  `{ type: "binary-error", id, error }`. They are transport framing between page and worker,
  **not** new JSON-RPC methods. Both paths cap bodies at **32 MiB** and verify
  `byteLength <= maxBytes` in the worker before posting.
- **Preferred (current `packages/velta-wasm` glue):** `worker-wasm.js` calls
  `dc.http_get_bytes(accountId, url)` (`[Uint8Array, mimetype|null]`) or
  `dc.webxdc_blob_bytes(accountId, msgId, path)` directly on the wasm-bindgen `DeltaChat` object.
  Rust calls core `Message::get_webxdc_blob` / bounded `deltachat::net::read_url_blob_capped`
  directly (account lock dropped before `.await`), so bytes go `Vec<u8>` → JS `Uint8Array` →
  transferred `ArrayBuffer` with no base64 and no JSON anywhere. Subarrays are copied/sliced to an
  exact standalone buffer before transfer; `http_get_bytes` bounds the wasm `fetch()` body while
  streaming via `Content-Length` pre-check and `ReadableStream` reader chunks + `AbortController`
  (series `0015`, no new Cargo features/lock entries).
- **Fallback (older prebuilt/cached `wasm-dist` glue lacking those exports):** worker runs the
  existing `get_http_response` / `get_webxdc_blob` JSON-RPC methods on `dc` using negative
  JSON-RPC ids (`< -1_000_000_000`, disjoint from `JsonRpcCore`'s positive ids), checks `b64.length`
  before `atob`, decodes in the worker and consumes matching responses inside `on_message` so raw
  `line` traffic on the page is unchanged. Late answers after timeout are swallowed in worker
  (`done: true` entries kept 60 s, map capped at 64). Page main thread still never sees base64 JSON;
  worker-internal base64 encode/decode remains only on this fallback.
- Timeout (`timeoutMs`, default 30 s, max 120 s) is owned by the worker on both paths; on the direct
  path a late promise resolution settles only the already-`settled` closure and posts nothing.
  Non-wasm transports (Tauri `invoke("rpc")`, loopback WS, mock) lack `httpResponseBytes` /
  `webxdcBlobBytes`, so `JsonRpcCore.getHttpResponse` and `serveIconRequest` keep the existing
  JSON-RPC base64 fallback unchanged.

### Full-list fetches that remain (#1011)

- KMP `jumpToMessage` loads every message id on each jump, also on a paged
  window, to index the anchor.
- KMP `sumStorage` loads every id and then every message in chunks, only to
  sum file sizes.
- KMP reloads the whole chat list on `ChatlistItemChanged`; the web
  refreshes the changed ids only.
- A burst of incoming messages costs one `get_message` per event on the web
  and two calls per event on KMP for a chat that is not open.

---

## Rule for new features

1. **New core capability** → new method on `CommandApi` (quilt op on
   `core/` if the implementation is not already there) + `rpc-core.js` +
   `mock-core.js`. KMP adds a `VeltaCore` wrapper if that client needs it.
2. **New OS/shell capability** (picker, notification, protocol handler,
   biometric) → a Tauri/JNI/Compose API that does **not** call
   `deltachat::` types.
3. **New bypass** (env var, JNI into `Accounts`, wasm export that holds
   `Accounts` besides `receive`) is forbidden unless this table gets a
   **keep** / **fix** row with a one-line reason.

Reviewers of KMP slices and core patches: if a change is not expressible
as JSON-RPC on every shell, it is not done.
