# WebSocket transport (Android and Windows apps)

The PWA reaches IMAP/SMTP through a WebSocket byte-tunnel proxy
(`tools/deploy-ws-proxy.sh`, [deploy guide](deploy-pwa-websocket-proxy.md)).
The native Android and Windows apps can use the **same proxy** as a transport:
useful on networks where only web traffic (HTTPS on 443) gets through.

## How it works

```
core (IMAP/SMTP) ──SOCKS5──▶ 127.0.0.1:<random port>  (ws_transport.rs)
                                   │  CONNECT host:port
                                   ├─ wss://<proxy>/dns/<host>        → ["ip", …]  (cached 5 min)
                                   └─ wss://<proxy>/tcp/<ip>/<port>   ⇄ raw bytes (binary frames)
```

* `velta-app/src-tauri/src/ws_transport.rs` runs a small SOCKS5 server on a
  random loopback port (kept across restarts). SOCKS username/password is
  required (`velta-ws` + a random per-install password), so other local apps
  can't use it.
* Domain targets are resolved through the proxy's `/dns/` (the local DNS may
  be the thing that's blocked); IP targets go straight to `/tcp/`. Up to 4
  returned addresses are tried in order.
* WebSocket client: tokio + `tokio-rustls` (webpki roots, already in the
  lock — no new crates), RFC 6455 framing, masks from the OS RNG, pings
  answered. 15 s connect/handshake timeout, at most 64 concurrent
  connections (more are refused and the core retries), frames > 1 MiB
  rejected.
* Invite auth: the saved proxy's token (from a `velta://ws…&t=` link) is
  sent on every handshake as `Sec-WebSocket-Protocol: velta.v1,
  tok.<token>`; the app only checks its shape (it has no key). A 401 shows
  "the proxy refused the invite. It is invalid, expired or revoked…" in
  Test and add errors. Invites minted with `--uses N` count devices: the
  app also offers `dev.<id>` (random, per proxy URL, kept in
  `ws_transport.json` → `devices`), and a full invite (403
  `X-Velta-Refusal: device-limit`) shows "This invite has reached its device
  limit". See [deploy guide § Invite links](deploy-pwa-websocket-proxy.md#3-invite-links).
* Nothing about credentials, tokens or payload is logged; the log names only the
  proxy host and the local port. `velta://ws?…` links are logged redacted.
* Android and Windows share the module; the profile proxy is written by the
  shared keeper (`proxy.rs`, in-process core on Android, `sidecar_call`
  JSON-RPC on Windows). macOS/Linux: the WebSocket commands answer
  "unsupported" and the UI says so. The PWA already uses WebSocket natively
  ("WebSocket relays" in the drawer); the native-only drawer row is hidden
  there.

## SOCKS5 proxy vs WebSocket transport

A selected SOCKS5 proxy and this transport both use the profile's single
`proxy_url`, so **only one is in use at a time**:

* Turning on a WebSocket proxy (Use / Add and use / a link) deselects the
  saved SOCKS5 proxy (it stays saved).
* Selecting a SOCKS5 proxy turns the WebSocket transport off (it stays
  saved).
* If both were ever saved as active, the selected SOCKS5 proxy wins at boot.
* The proxy keeper only touches a profile whose `proxy_url` is empty or one
  of ours (`socks5://velta-ws:`, the keeper's `last_written` value, or a
  stale `socks5://velta-tunnel:` left by the archived DNS tunnel). A proxy
  the user set up themselves always wins and is never overwritten, so turning
  either transport off restores the previous state: ours is cleared and
  `proxy_enabled` goes back to 0. A `socks5://velta-ws:` URL is never cleared
  while a WebSocket transport is saved as active, and boot/unlock boots the WS
  listener before the keeper's proxy pass, so IO never starts direct in between.
  After any change the account's IO is restarted and the core is told the
  network changed.
* Backups/transfers: the shared detach logic (`proxy_backup_begin/end`)
  covers both, so a backup never carries a loopback or LAN proxy address.

See [SOCKS5 proxy links](socks5-proxy-link.md) for the native saved-proxy
list, sharing, credentials, and migration behavior.

## Settings

Drawer → **WebSocket transport: <name|Off>** (`app/js/ws-transport.js`):
saved proxies (URL + optional name + invite token, kept in
`ws_transport.json` in the app's private data dir like the rest of the
list (sealed at rest when the profile is encrypted, #621); rows with a token say "with invite"), Use/Stop, **Test** (asks the proxy's
`/dns/` for the profile's IMAP host — `configured_mail_server`, else the
address's domain), Share (link; with an invite it first warns that the link grants access to
the proxy), Delete (confirmed), and an add form (the address field also
takes a pasted `velta://ws` link). Adding a proxy that is already saved
with a new token replaces the saved token (and restarts the transport if
that proxy is in use).

URLs are validated strictly (JS and Rust agree): `wss://host[:port][/path]`,
no credentials, query or fragment; a bare host means `wss://`. Plain `ws://`
is accepted only for a loopback proxy (local testing).

## Share link

```
velta://ws?u=wss%3A%2F%2Fproxy.example.org&n=Office&t=<invite token>
```

Only `u` (required), `n` (name, ≤ 64 chars) and `t` (invite token:
base64url payload `.` 43-char base64url HMAC, ≤ 1024 chars), each once,
≤ 2048 chars. `deploy-ws-proxy.sh invite` prints these links. In the PWA an
invite link adds the proxy to "WebSocket relays" instead. Full `wss://` URLs,
including private paths, are preserved.
Opening or scanning it shows a confirm dialog warning that all chat traffic
goes through that server. Android claims `velta://ws` in the manifest;
desktop uses the existing `velta` scheme.

## Tests

* JS: `tests/ws-transport.test.mjs` (validation, link round-trip, list
  HTML escaping/labels, actions, confirm flow, platform notes, and SOCKS5
  mutual-exclusion wording).
* Rust (`cargo test --lib ws_transport`): URL building, SOCKS5 parsing,
  framing/accept key, store, and `socks_through_local_bridge`, which
  extracts the bridge from `tools/deploy-ws-proxy.sh`, runs it on 127.0.0.1
  (loopback allowed for the test only, one allowlisted name and the echo
  port) and pipes 100 KB through the SOCKS5 server by name and by IP, plus
  wrong-password and disallowed-port cases; `invite_auth_through_local_bridge`
  runs it with `AUTH=1` and checks valid, missing, forged, expired and
  revoked tokens (and a SOCKS CONNECT carrying the token). Skipped if
  `python3` + `websockets` are missing.
* `tests/ws-proxy-auth.test.mjs`: the same bridge from Node — 401 for
  bad/expired/revoked/missing/garbage tokens, `velta.v1` selected for a
  valid one, and `--mint`/`--list-invites` output parsed by the app. Passes
  with websockets 10.4 (Debian 12's legacy API) and 17.

## Needs device testing

* Android: Doze/background — the server runs on the app's tokio runtime;
  check IMAP IDLE survives long idle periods (the bridge has a 900 s idle
  timeout and pings every 30 s).
* Windows: sidecar restart picks the proxy back up (the keeper re-applies
  every minute).
* Network switches: open sockets drop with the WebSocket; the core
  reconnects. `/dns/` answers are cached 5 minutes.
