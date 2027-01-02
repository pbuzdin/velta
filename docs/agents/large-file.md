# Large file via Lufi (#138) — agent notes

Attach menu → **Large file**. Tauri shell only (desktop + Android); hidden in
the PWA (no shell to tunnel through the account proxy, no CSP connect-src for
arbitrary Lufi hosts) and in local (p2p) chats.

## Flow

1. Pick (`plugin:dialog|open`; Android content:// → `resolve_content_uri`).
2. `lufi_open_file(path)` registers the file → `{handle, size, name}`;
   slices are read by handle only (`lufi_read_slice`, base64 of 750 000 B).
3. `lufi_config(server, proxy)` = `GET <server>/about/config` → `max_delay`,
   `delay_for_size`, `default_delay`, `max_file_size`,
   `force_burn_after_reading`, `stop_upload`, `need_authentication`.
4. Dialog: server URL (persisted `velta-lufi-server`), expiry
   (`lufiDelayChoices`: largest `delay_for_size` threshold ≤ size caps,
   else `max_delay`; 0 = unlimited → "Never"), "delete after first download".
5. `lufi_ws_open` → per slice `lufi_ws_send(frame)` → reply JSON. Progress
   modal, Cancel = AbortController → `{id, mod_token, cancel:true}` frame so
   the server drops the partial file.
6. Message text: `📦 name (size)\n<server>/r/<short>#<key>\nAvailable until …`.
   `{server, short, token, deleteUrl, expiresAt}` stored in localStorage
   `velta-lufi-files` keyed `<account>:<msgId>`; Message info shows it and
   "Delete from server" (`POST /d/<short>/<token>?_format=json` — that route
   skips Lufi's CSRF check).

## Wire compatibility (Lufi 0.07.x, upload.disroot.org runs 0.07.4)

- frame = `JSON(meta) + "XXMOJOXX" + JSON.stringify(sjcl.encrypt(key, btoa(slice)))`
  — the payload is a JSON *string* containing SJCL's JSON (double-encoded,
  lufi-down.js does `JSON.parse` then `sjcl.decrypt`).
- meta = `{total, part, size, name, type, delay, del_at_first_view, zipped:false, id, i:0}`;
  `id` is null on slice 0, then the `short` from the first reply.
- key = base64 of 32 random bytes (like `genRandomKey`), only in `#fragment`.
- SJCL defaults (AES-128-CCM, PBKDF2-SHA256 ×10 000, 64-bit tag). Velta passes
  one random salt per file (so `cachedPbkdf2` derives once, ~125 ms/slice in
  V8 instead of PBKDF2 per slice) and a fresh random IV per slice; both ride
  in each slice's JSON, so the download page is unaffected.
- Lufi's sjcl build has no `codec.bytes` — lufi.js converts via hex.

## Network (KEEP)

`lufi.rs` is a minimal RFC 6455 client (masked text frames out, pings
answered, fragments joined, 4 MB reply cap) over rustls + webpki-roots, TCP
via `link_preview_proxy(proxy)`: none → direct, `socks5`/`socks5h` → SOCKS5
with remote DNS, `http` → CONNECT. Anything else
(Shadowsocks, https proxy, garbage) is an Err. No direct fallback, ever. No
new crates: rustls/webpki-roots/socks are ureq's own.

## Verification

- `node --test tests/lufi.test.mjs` — mock Lufi server: multi-slice upload
  decrypted the lufi-down.js way, SJCL params, meta keys, cancel frame,
  refusals, expiry table, server normalization, link parsing, token store,
  SJCL hash pin, wiring.
- `cargo test --lib lufi` (src-tauri) — URL parsing, accept key (RFC 6455
  vector), frame codec at all length forms, fail-closed proxies, slice reads.
  `-- --ignored` adds a live upload+delete against upload.disroot.org.
- Full round trip through the Rust client (done 2026-10-15, random bytes,
  deleted right after): `cargo build --example lufi-pipe`, then a node script
  that runs `lufiUpload` with a transport writing frames to the pipe's stdin,
  downloads via `wss://<server>/download/<short>` (`{"part":n}` …
  `{"ended":true}`), `decryptSlice`s and compares sha256; also through a local
  SOCKS5 proxy (`socks5h://`), which saw only `CONNECT upload.disroot.org:443`
  by name. Never upload real user data when testing.

## Open / on-device

- Android: content:// picks are copied to app storage first (big files
  double disk use briefly); progress modal on a phone.
- Slice encryption + frame JSON run in `app/js/lufi-worker.js` (pure codec in
  `lufi-frame.js`, bundled standalone to `dist/js/lufi-worker.js` by
  `scripts/build-tauri-frontend.mjs`). The page only reads slices by handle
  (`lufi_read_slice`) and sends frames (`lufi_ws_send`), so multi-MB SJCL CCM
  and JSON work never blocks the WebView main thread. One worker per upload;
  it is terminated in `lufiUpload` `finally` (finish, cancel, or error), and
  Cancel terminates it immediately via `signal`. Inline `encryptPartFrame`
  runs only when no `Worker` global exists (node harness).
- Receiving side has no special card yet: the link opens in the in-app
  browser, the Lufi page decrypts.

## Second provider: Cryptex (2026-10-28)

Lufi was down, so the attach menu's Large file first asks **Upload with**
Lufi or Cryptex (remembered in `velta-large-provider`). If the chosen one is
unreachable, Velta offers the other.

- Network: `cryptex.rs`, plain HTTPS via ureq through the account proxy
  (same `link_preview_proxy` rules, no direct fallback). The renderer never
  calls the server: it refuses app origins (`Disallowed CORS origin` on
  preflight, checked 2026-10-28), so the PWA has no Cryptex (Large file is
  Tauri-only anyway).
- Upload: one file (`lufi_open_file` handle), 1 GB pre-check (JS and Rust),
  random 24-char password per upload (`cryptex_new_password`), retention
  30m…7d (default 7d), optional "delete after the first download"
  (`autodestroy`). Multipart is streamed from disk with byte progress
  (`cryptex_progress`) and Cancel (`cryptex_cancel`).
- API key: entered in the upload dialog, `localStorage` `velta-cryptex-key`,
  sent as `X-API-Key` only to the configured server, excluded from settings
  export (with server/files/provider keys). Never hardcode or commit one.
- Message: `📦 name (size)\nhttps://<server>/<id>#<password>\nAvailable until …`.
  The site's own page auto-fills id + #password, so the link is the web
  fallback. Velta parses it (`parseCryptexLink`) and renders a card with
  **Download**: `/api/open` → `/api/download` (token) →
  `GET /api/download/<token>` in Rust. Android saves through the save
  dialog's content:// URI; desktop into Downloads (sanitized name, never a
  renderer-chosen path). The server's returned `url` was broken
  (`http://…/api/api/download/…`, 500), so only the token is used.
- Receivers need no API key (open/download worked without one, 2026-10-28).
- Sender: id + password kept in `velta-cryptex-files`; Message info shows
  expiry and **Delete from server** (`/api/destroy`).
- Not E2E like Lufi: the server stores the file behind the password and
  sees it while storing.
- Live test: `CRYPTEX_KEY_FILE=<file> cargo test --lib cryptex -- --ignored`
  (create, open and download without key, compare bytes, destroy, verify gone).

# Part 2 — "Velta Beam (both online)" (formerly "Send directly")

Built-in webxdc (`app/webxdc/send-direct/` → `app/builtin/send-direct.xdc`,
AGENTS.md §5.4.2) over the realtime channel Velta's host now implements
(docs/agents/webxdc.md). Sender: Choose a file (`importFiles`) → OFFER
broadcast every 2.5 s + a status update (`Offering …` info line, lets late
openers see the offer). Receiver: Receive (enabled once a live OFFER is
heard) → REQ windows of 8 chunks, re-asked after 1.5 s → assembled bytes
must match the offer's SHA-256 → Save to chat / Download. Several
receivers can pull at once (chunks are broadcast, sender de-dupes bursts).
Receivers broadcast PROG (`have/n`, done+SHA-256 verdict) every ~1 s; the
sender lists each receiver with a percent bar and "N receivers" (stale after
10 s silence if partway, dropped if they had nothing). In the host it opens
as a panel below the chat header (`webxdc-panel.js`; expand/collapse never
reloads the frame). `index.html` loads `webxdc.js` before `main.js`: Delta
Chat installs `window.webxdc` only for that URL. Velta injects its shim
already and skips a second load.

UI (v1.3 UX pass): ONE scroller — the whole page scrolls, no nested
flex height chain, so a host that gives the frame an odd height (Delta
Chat) still scrolls; the desktop panel keeps its cap (`min-height: 0`
on `.webxdc-frame`). The choose button lives in a sticky bottom action
bar (visible at any scroll position, thumb zone on mobile). The intro
is a collapsed `<details>` (one-line summary: peer-to-peer · no server
· SHA-256) — the quick guide doubles as the empty state ("Nothing
shared yet — …"). Once a file is listed, the title and intro hide
entirely and the file count takes the top row; a new file scrolls to
the top. Cards are stateful: green edge + green "Available now" when
actionable, dimmed while waiting, accent edge + "Sharing" chip on your
own offers, extension-initial tile per file. The footer shows the app
version; outside Velta the footer CTA reads "Direct transfers work
best in Velta · velta.cc".

Verified: node tests (lossy two-receiver simulation, tamper → mismatch,
shim join/send/leave over the bridge, xdc freshness); a two-page Chromium
run of the built .xdc with a stub webxdc relay dropping 10 % of frames
(300 kB, SHA-256 match after Save to chat). NOT verified here: the real
core path (iroh gossip between two devices) — needs an on-device check.

## Group fan-out (2026-10-23)

Every member who holds verified pieces serves them (`Seeder` in
transfer.js; the original `Sender` is a Seeder with `source: true`).
- REQ handling: the source answers immediately; other seeders schedule
  the piece after a random 1–250 ms and cancel it if any CHUNK for it
  crosses the channel first (`noteChunk`). Each seeder sends a piece at
  most once per `ROUND_MS` (1 s) and at most `RATE` (40) pieces/s (token
  bucket), so N receivers asking for the same piece cost one CHUNK.
- Integrity: offers carry `ph` = first 128 bits of each piece's SHA-256
  when n ≤ `PH_MAX` (2048 pieces ≈ 96 MB; the OFFER frame stays < 128 kB).
  Receivers verify each piece on arrival (bad pieces counted in
  `rejected`, never stored) and may seed partial downloads. Offers without
  `ph` (older senders, huge files) seed only after the whole-file SHA-256.
- Receivers re-ask with exponential backoff (1.5 s, 3 s, 6 s … cap 12 s,
  + jitter) instead of a fixed 1.5 s.
- Presence: PROG gains `seed` (serves pieces) and `src` (original sender,
  broadcast by the sender too). The card shows "Shared by …" (seeders heard
  in the last 10 s); the receiver list hides the sender.
- Late joiners: the offer arrives with the status update; seeders that
  finished re-announce OFFER (50 % per 2.5 s tick), so "Receive" enables
  without the sender. Bytes live in memory only: the file is gone once no
  holder has Beam open.
- UI: offer cards repaint only when "online" flips (a rebuild under the
  finger used to swallow the Receive tap).

Verified: tests/beam-fanout.test.mjs (coalescing, jitter + cross-seeder
dedupe, rate limit, partial seeding safety, backoff, lossy 1 sender + 3
receivers with a late joiner after the sender left, partial seeders
completing a newcomer); a 4-page Chromium run on a relayed stub channel
(sender, two receivers, sender closes, late joiner finishes, SHA-256 OK),
WCAG AA in dark/light. Not verified: real iroh gossip with 3+ devices.

Ceilings: someone holding the file must have the app open; the sender holds the whole
file in memory (`importFiles` reads it fully), so this is for files that
fit in RAM; each chunk crosses JSON-RPC as a number array (~4× size).

---

## Lufi AGENTS §5.4.1 text (moved from root AGENTS)

### 5.4.1 Large file via Lufi (#138)

Attach menu → "Large file" (Tauri shell only, not in local chats): the file
is encrypted on-device with SJCL exactly like the Lufi web client
(`app/vendor/sjcl.js` = Lufi's own sjcl.js 1.0.8, hash-pinned by
`tests/lufi.test.mjs`), uploaded slice by slice over `wss://<server>/upload`
by `lufi.rs`, and the chat gets `📦 name (size)` + `<server>/r/<short>#<key>`.
Recipients without Velta open the link in any browser; the Lufi page
decrypts. KEEP: every network call takes the account proxy from
`shellProxy()` and `lufi.rs` routes it through `link_preview_proxy` —
fail closed, never a direct fallback. KEEP: the deletion token lives only in
localStorage (`velta-lufi-files`, per account+msg), never in the message.
Server URL default `https://upload.disroot.org` (changeable in the upload
dialog, `velta-lufi-server`). Details, live round-trip recipe:
docs/agents/large-file.md.
