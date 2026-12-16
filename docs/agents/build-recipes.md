# Build recipes — agent notes

Extracted from AGENTS.md §4/§11: PWA dist build+verify (4.2.1), Windows sidecar rebuild (4.3.1), macOS test build (4.3.2), local Android APK in WSL (4.3.3), Linux .deb (#291). Everyday commands stay in AGENTS.md §4.

### 4.2.1 PWA dist (Architecture C) — build + verify

```bash
# wasm core assets: a CI artifact from a "wasm-core (opt-in)" run AFTER
# 643ee36 (it does not run on master pushes — dispatch it), or wasm-pack
# (packages/velta-wasm/README.md), into build/wasm-dist
gh run download <run-id> -n wasm-dist-no-opt -D build/wasm-dist
grep -c sqlite_export build/wasm-dist/velta_wasm.js   # must be > 0
# build the deployable dist → build/dist-pwa (refuses a wasm without
# sqlite_export; --allow-no-db-persist only for throwaway dists)
node scripts/build-pwa.mjs [--ws-proxy wss://host/path] [--wasm-opt [BIN]] \
  [--same-origin-proxy]   # only for a dist served by a relay (/app); never velta.cc
# verify in a real browser (10 checks; bundled chromium, then msedge/chrome)
node scripts/verify-pwa-dist.mjs
```

Self-host (any HTTPS origin, including a PWA on domain A talking to a
WebSocket proxy on domain B): `docs/pwa-self-host.md`. Quick start is
`git clone --depth 1 --branch pwa-dist` — that branch is an orphan
snapshot of `build/dist-pwa` (wasm-opt + `.wasm.br`/`.wasm.gz`, empty
`wsProxyUrl`) and is **force-pushed**, never merged into master. The
builder writes the sidecars and keeps them out of the SW precache
(`scripts/build-pwa.mjs`). Refresh the branch after a dist rebuild:
orphan commit of the dist tree, `git push --force origin HEAD:pwa-dist`.

Deploy-dist rules (10-09):
- Relay deploys build with NO `--ws-proxy` — the deployed `pwa-config.js`
  must keep `wsProxyUrl: ""` (private relay domains never ride the artifact;
  users add relays via the WS-relays flow).
- `--wasm-opt` needs a real `wasm-opt` executable; if none is installed,
  optimize the wrapper build in place first (binaryen npm ships a node
  script, not an exe):
  `npm i --prefix tools/binaryen binaryen` →
  `node tools/binaryen/node_modules/binaryen/bin/wasm-opt -Os
  build/wasm-dist/velta_wasm_bg.wasm -o <same file>` → then build
  WITHOUT the flag so the SW content hash covers the optimized bytes
  (28.4 → 17.7 MB on 1.4.62's wasm; 28.7 → 16.8 MB on the 2.63 wasm
  deployed 2026-10-14, SW `velta-pwa-3b497112c3bd`; 28.7 → 17.6 MB for
  1.4.70, deployed 2026-10-15, SW `velta-pwa-229af68c1333`).
- Deploy steps (10-13): wasm with `sqlite_*` → optimize → move
  `app/.mimosa` and `app/js/.mimosa` out → build (no `--ws-proxy`) →
  verify-pwa-dist (10 PASS) → upload the WHOLE dist including `sw.js` →
  check the served `sw.js` VERSION changed. Clients pick it up on the next
  load or foreground (`reg.update()`); a page that was already open gets
  the "Velta was updated" toast and runs the new files after one reload.
  Profiles created on dists before 643ee36 never had their dc.db saved —
  recreate or identity-restore them once.

Detection is runtime-only — `app.js` is shared by all three targets and
never branches at build time: `window.VELTA_PWA` exists ONLY in the dist
(builder-generated `pwa-config.js`), `window.__TAURI__` / `window.VeltaBridge`
mark the shells. Defense in depth: the worker-wasm transport attempt also
requires `!VeltaBridge && !__TAURI__`, so a dist accidentally served inside
Tauri still can't take over the transport. Gotchas (spike Day 19):
- 10-17: the wrapper is `packages/velta-wasm` (crate `velta-wasm`, glue
  `velta_wasm.js` / `velta_wasm_bg.wasm`; was `deltachat-wasm`). The glue
  loads its .wasm by its own built-in name, so an older `wasm-dist-no-opt`
  artifact cannot be renamed into shape — `build-pwa.mjs` refuses
  `deltachat_wasm.*`; build from a wasm-core (opt-in) run on/after the
  rename. The live dist and the `pwa-dist` branch still carry the old names
  until the next deploy; the SW VERSION hash covers file names, so that
  deploy precaches the new files and drops the old cache. Delete the stale
  `wasm/deltachat_wasm*` files from the host after uploading.
- CI artifacts from runs that predate the Day-16 push (865a9d34) lack the
  module-level `vfs_*` exports → OPFS persistence silently no-ops (worker
  checkpoint errors are swallowed). Check `grep -c vfs_list
  build/wasm-dist/velta_wasm.js` before building a dist on an artifact.
  Run timestamps are UTC, commit times +0300 — compare carefully.
  Since #106 (7c68ffd3) a persist-build worker REFUSES to answer RPC when
  OPFS is unavailable (boot-error, no silent empty boot → no stray account),
  and `checkpoint()` stages the snapshot in memory first; a mid-walk throw
  writes nothing. Since #123 (643ee36) each checkpoint writes a NEW
  `snap-<n>/{accounts,sqlite}` and flips the `current` file last; older
  generations (and the pre-643ee36 single `accounts/` tree, still restored
  when `current` is missing) are removed only after the flip, and an
  unchanged snapshot (sha256 digest) is skipped. One snapshot at a time
  (`checkpointChain`). The transport awaits a checkpoint after `init()`,
  `configureWithCredentials` / `configureWithQr`, and identity restore
  awaits one before its reload (#126); it also checkpoints on
  `visibilitychange` → hidden, which is safe now that a cut-off write is
  ignored. `acquireWasmLock` retries
  `velta-wasm-core` for 1.5s so the dying page is not treated as a second
  tab. A tab that still holds the lock after that fails, and createCore can
  still land in the demo. A crash can drop the tail since the last snapshot.
  Pinned by `tests/wasm-boot-order.test.mjs`, `tests/wasm-session.test.mjs`,
  `tests/wasm-opfs-snapshot.test.mjs` and `tests/pwa-update-and-restore.test.mjs`.
- The verify rig's static server serves the dist from memory on purpose:
  per-request reads of the 28 MB wasm flaked connections under the SW-install
  burst (install fails → registration goes redundant).
- If a SW check shows a full precache cache but `getRegistrations()` = 0,
  something is UNREGISTERING the worker (that's how the #48 boot sweep bug
  surfaced) — don't chase fetch flakes first.

Web Push in that dist (`tests/web-push.test.mjs`, docs/agents/web-push.md):
the generated sw.js has `push` (generic "New message", tag `velta-push`,
skipped while a window is focused+visible) and `pushsubscriptionchange`
(re-subscribe, then `velta-push-subscription-changed` to pages). The token
reaches the core via the velta-wasm export `set_push_device_token` (wrapper
crate, not a core patch); the core holds it in memory, so app.js re-registers
on every boot. Keep `VAPID_KEY` in web-push.js equal to UnifiedPushService.kt.

Wasm mail in that dist (`tests/ws-relays.test.mjs`, `tests/wasm-blob-url.test.mjs`):

- **Relay list.** `wsProxyUrl()` in `app/js/ws-relays.js` is the tunnel base
  passed to the worker-wasm core. An untouched install returns the baked
  `window.VELTA_PWA.wsProxyUrl` and writes nothing. After a change the URL
  is `wss://<host>` (`localStorage` `velta-ws-relays` / `velta-ws-relay`).
  The last domain cannot be removed. With nothing stored and an empty
  baked URL, the page hostname is the tunnel (a dev `localhost` stays
  proxy-less). Use, editing the in-use host, or removing it reloads
  after 400 ms — the core reads the proxy once.
  Splash "WebSocket relays" and the drawer item exist only outside Tauri
  and VeltaBridge, and only when `VELTA_PWA.wasmCore` or
  `localStorage velta-wasm===1`. Create-account prefills `activeWsRelay()`.
  Hostnames need a dot; schemes, paths, and `:port` are stripped. The dist
  CSP `connect-src` adds `https:` and `wss:` plus the baked URL. Another
  relay must allow this page's Origin. Placeholders stay `relay.example.org`.
- **Account creation is C3-gated (10-09).** All three create paths (splash
  form, profile-modal add, deeplink new-profile) run
  `ensureMailTunnelForLink(link)` first — PWA only (`VELTA_PWA.wasmCore`),
  never the shells/mock. It probes `wss://<host>/dns/<host>`
  (`probeC3Relay`, ws-relays.js): a capable relay answers its own name with
  a NON-EMPTY JSON IP array; 404 (stock chatmail), origin-gate 403, HTML,
  or silence means that host has no tunnel. If the active tunnel resolves
  the host (`probeDnsVia`), create-account stays on it and does not
  reload. The wasm worker rewrites `POST https://<host>/new` to same-origin
  `/cm-new/<host>` because stock chatmail sends no CORS header. Autopick
  first resolves `example.com` through the active tunnel and refuses a
  tunnel that only answers its own name. Capable-but-not-active →
  `addWsRelay`+`useWsRelay`+stash the link in `sessionStorage
  velta-pending-add`+reload; boot resumes the create after the
  notifications block (stash removed before use — no reload loops). Note:
  adding a relay to an EXISTING profile (`addRelayFlow`) is not gated —
  multi-transport mail in wasm still rides the single active tunnel, a
  deeper design question. Current invited standalone-proxy onboarding:
  docs/agents/onboarding.md; approved-registry and probe contract:
  docs/deploy-pwa-websocket-proxy.md. A probe proves reachability/liveness,
  not proxy trust.
- **Invite-only account creation (R1/V2 v1, 10-09).** Open signup is
  CLOSED on the private relay: nginx `/new` + `/cgi-bin/newemail.py`
  return 403; the only path is an invite link `https://<relay>/i/<token>`.
  Relay pieces live in `scripts/relay-invite/` (deployed to the box:
  `/usr/lib/cgi-bin/invite.py` + `/root/relay/invite-tool.py`, store
  `/var/lib/velta-invites/invites.json` root:www-data **0660** — the claim
  CGI must WRITE the decrement; `invite-tool save()` has to chown the
  tmp file or every mint flips it root:root and all claims 502). Flow:
  interstitial GET `/i/<token>` → same-origin PWA link
  `/app/index.html#/join?t=<token>` → `createAccountFromRelayInvite` →
  GET `/i/claim?t=` (fcgiwrap 502s request BODIES on this box — do not
  "fix" it back to POST) → flock'd atomic single-use consume →
  `configureWithCredentials`. The claim writes the decremented use before
  it creates the mailbox, and gives that use back if minting throws. A
  crash in between burns the invite instead of allowing a second claim.
  The mailbox is created through `/run/velta-mkaccount.sock` because
  doveauth does not auto-create. If that helper fails, the claim returns
  503 and gives the use back.
  Claimed credentials park in
  `sessionStorage velta-invite-creds` (30 min) so a configure failure
  retries without burning a second invite; tunnel-switch reload resumes
  via `velta-pending-invite`. Minting (on the box, root):
  `python3 /root/relay/invite-tool.py add [uses] [days] [note]` prints
  the link; omitted `days` is 2 (48 hours) and `0` does not expire.
  `list` / `revoke <token|url>`. Known simplifications vs the
  plan: raw token rides URLs (it IS the invite secret), no AEAD tickets,
  CLI minting instead of admin endpoints, no client-URL redirect dance
  (PWA is same-origin). PWA-only claim path; native clients get set up
  via dclogin: links from the operator.
- **Relay ops: checking outbound port 25 — the naive probe LIES.** A bare
  `/dev/tcp/host/25` + `head -c 80` waits for exactly 80 bytes; SMTP
  greetings are shorter, so a fully WORKING port reads as "blocked"
  (cost us a false diagnosis on 10-09). Ground truth, in order:
  1. Read ONE greeting line with its own timeout:
     `timeout 10 bash -c 'exec 3<>/dev/tcp/mx.google.com/25; timeout 5 head -1 <&3'`
     → `220 … ESMTP` = open. TCP connects but no banner = reachable yet
     tarpitted — Yandex-class receivers silently stall sources whose PTR
     is missing or mismatches the HELO name (fix rDNS at the hoster, not
     the firewall).
  2. Doubt the network path? tcpdump the SYN while probing — SYN out +
     SYN-ACK back means the path is fine and the problem is SMTP-level.
  3. Postfix's verdict lives in mail.log as
     `proxy-reject: END-OF-MESSAGE: 451 …` with `sasl_username=` proving
     the client auth was fine. mail.log uses ISO timestamps
     (`2026-10-09T14:35:56`) — grep those, NOT syslog `Oct  9` form.
  Status 10-09: outbound 25 unblocked (gmail banner 220 ✓), PTR still the
  default-pool name → tarpitted by strict receivers, queue waiting on the
  rDNS fix.
- **The logged IP is the DNS answer, printed before connect.** On wasm the
  dial is `wss://<proxy>/tcp/<ip>/993` (465 for submission, 443 for the
  autopick probe). The bridge dials that address. `/dns/<mail-domain>`
  stays `["127.0.0.1"]` so this relay's own mail does not hairpin through
  a public address; any other name is its public addresses. Private
  addresses are refused, except `127.0.0.1` on 443, 465, and 993.
  `/imap` and `/smtp` stay pinned to local mail. An old `dns_cache` entry
  can still name a previous address; fresh results come first.
  Runbook: `docs/research/websockify-c3-deploy.md`.
- **Close code 1005 is the socket shutting down.** `ws_stream_wasm` calls
  `WebSocket.close()` with no code. websockify answers that empty close
  with status 1005, which is reserved. Chrome logs "Received a broken close
  frame containing a reserved status code." A close that sends 1000 is
  answered 1000. The line is not a failed dial.
- **Account blobs and the worker version.** Wasm keeps blobs in memfs. A
  raw `/accounts/...` URL is requested from the site root and 404s.
  `fileUrl` / `mediaFallbackUrl` return `{base}blob?p=<encoded path>` only
  for `/accounts/` paths without `..`, and only when `wasmBlobs()` is set
  (same gate as the relay list). The dist service worker handles that GET
  by asking the controlling window (`velta-blob` MessageChannel);
  `app.js` wires the reply to `core.transport.readCoreFile`. A request
  that fires before the worker controls the page hits the origin and can
  be cached as a 404. `sw.js` is not precached. Its cache name is
  `velta-pwa-<12 hex>`: sha256 of each precache path plus that file's
  sha256, in precache order. Activate deletes every other cache name, so
  a redeploy must rewrite `VERSION` or browsers keep the old shell.
  Assets are cache-first from the worker's own VERSION cache; navigations
  are network-first (see "SW updates" below).
  Registration is `{ updateViaCache: 'none' }`. The drawer
  `[data-v="sw"]` matches `velta-vNN` and `velta-pwa-<12 hex>` and paints
  again on `navigator.serviceWorker.ready` (the drawer is built before the
  cache exists). `app/diag.html` still parses only `velta-v\d+`.
- **OPFS snapshot layout (#123/#126, 10-13).** SQLite does NOT live in the
  memfs: rusqlite on wasm32 keeps every db in sqlite-wasm-rs's memory VFS,
  so the old memfs-only snapshot saved accounts.toml and never dc.db (every
  reload = unconfigured profile). The wrapper exports `sqlite_list` /
  `sqlite_export` / `sqlite_import`; the worker writes
  `snap-<n>/{accounts,sqlite}` and flips the `current` file last, pruning
  older generations only after the flip (a reload mid-write keeps the last
  complete one; legacy `accounts/` is still restored). `build-pwa.mjs`
  refuses a wasm without `sqlite_export` (`--allow-no-db-persist` to
  override). The transport checkpoints on `visibilitychange` → hidden;
  identity restore awaits a checkpoint before its reload. `read-file`
  falls back to `sqlite_export`, so the backup password fallback can read
  dc.db.
- **Saves that must survive a reload (PWA avatar loss, 10-15).** Blob dirs
  ARE in the snapshot (`snap-<n>/accounts/<uuid>/dc.db-blobs/`); the avatar
  was lost because nothing saved it before the user reloaded: the 8 s
  interval and the hide flush lose any change made a few seconds before a
  reload (page cannot await OPFS while unloading). `JsonRpcCore._persist()`
  awaits a checkpoint after `setAvatar` / `setDisplayName` /
  `setSelfStatus` / `setChatImage`, and starts one (not awaited) after a
  `sendMessage` with a file. Add it to any new "user expects this to stick"
  write. KEEP the snapshot order databases → memfs walk: `vfs_list` is async
  and the core runs between awaits; it writes a blob before the row naming
  it, so dbs-first can only add orphan blobs, never a `selfavatar` /
  attachment row pointing at a missing file (the old order did — avatar
  broken after reload and `build_avatar_file` failing, so no
  Chat-User-Avatar went out). The core's own avatar path (copy → recode via
  the image crate → blobdir) works in wasm (a 4000×3000 JPEG recodes in
  ~1.3 s). `/uploads/` is outside the snapshot; `dropUpload` frees the
  picked temp file after `set_config selfavatar` / `set_chat_profile_image`
  via the worker's `remove-file` (only `/uploads/<name>`). Sent-file
  uploads are not dropped yet. `tests/wasm-blob-persist.test.mjs`,
  `tests/wasm-opfs-snapshot.test.mjs`.
- **SW updates (10-13).** Install precaches with `cache: 'reload'` (a host
  with max-age otherwise filled the new VERSION with old files — reproduced
  headless); navigations are network-first with the precached
  `index.html` as the offline fallback; pwa-config calls `reg.update()` when
  the page becomes visible and fires `velta-sw-updated` (app toast) when a
  new worker takes over an open page.
- **Identity backup password.** `mailLoginForBackup` prefers
  `listTransports()` (`password`, else `imap.password`, else `imap_password`)
  for the sending address when that row has a password, else the first row
  that has both. If the RPC list has none, it reads the selected account dir
  from `/accounts/accounts.toml` and that account's `dc.db` text only.
  No password still throws "not configured yet". Core 2.63 does not write
  `mail_pw`. Pinned by `tests/identity-backup.test.mjs`.


### 4.3.1 Rebuilding the Windows sidecar from the vendored core

`cargo build -p deltachat-rpc-server --release` in `core/` builds vendored
OpenSSL (rusqlite `bundled-sqlcipher-vendored-openssl` +
async-native-tls/vendored). On a stock Windows toolchain this fails twice —
both failures were hit and cost a 13-minute dead build; never repeat them:

- **Perl must be Strawberry Perl (or another full Windows perl).** Git Bash's
  bundled perl is missing core modules — OpenSSL's Configure aborts with
  `Can't locate Locale/Maketext::Simple.pm in @INC` (via `Params/Check.pm` →
  `IPC/Cmd.pm`). A portable Strawberry zip extracted to `tools/` and put
  first on `PATH` works; no installer or admin needed. The verified
  toolchain is now vendored locally (both gitignored): `tools/strawberry-perl/`
  (5.32.1.1 portable, `Locale::Maketext::Simple` confirmed present) and
  `tools/nasm/` (2.16.03). Build with
  `$env:PATH = "<repo>\tools\strawberry-perl\perl\bin;<repo>\tools\strawberry-perl\c\bin;<repo>\tools\nasm;$env:PATH"`.
  Re-extract after a checkout on a fresh machine — download the
  5.32.1.1 64bit-portable zip (the 5.38.x portable URL 404s) and the NASM
  win64 zip. See `docs/agents/release-ci.md` for the full recipe and
  incident notes.
- **NASM is needed for asm builds.** Without it, set `OPENSSL_NO_ASM=1`
  (builds fine, skips hand-tuned assembly).

Then copy `core/target/release/deltachat-rpc-server.exe` to
`velta-app/src-tauri/binaries/deltachat-rpc-server-x86_64-pc-windows-msvc.exe`
*and* `velta-app/src-tauri/binaries/deltachat-rpc-server.exe` — **and, for dev
runs, also to `velta-app/src-tauri/target/debug/`**: `find_sidecar` prefers
the Resource dir, which in a dev (non-bundled) run resolves next to the exe
in `target/debug`. The 2026-11-07 Hello-debugging session burned 30 minutes
on a `target/debug` sidecar still at v2.63 (pre-`VELTA_DB_KEY`): the PIN
unlock "succeeded" yet every profile stayed "locked". Kill the running
sidecar before the copy (Windows locks a running exe). Verify the swap by
piping a `get_system_info` JSON-RPC request into the exe's stdin —
it must report the vendored core's version (v2.71.0 since the 2026-12-16
re-vendor; v2.69.0 since the 2026-11-10 re-vendor; v2.66.0 since the 2026-10-29 re-vendor, shipped in 1.4.79; v2.64.0 in the 2026-10-20 interim; v2.63.0 since 1.4.63; the
previous prebuilt was silently v2.59.0, which the drawer footer exposed).
`.github/workflows/build-windows.yml` does the same via
chocolatey-installed StrawberryPerl + NASM.

### 4.3.2 macOS build (test build, ad-hoc signed)

- `tauri.macos.conf.json` swaps the Windows `bundle.resources` sidecar for
  `bundle.externalBin: binaries/deltachat-rpc-server` — Tauri resolves
  `binaries/deltachat-rpc-server-<target-triple>` (or
  `-universal-apple-darwin`) at BUILD time, even for `cargo check`, and
  ships it as `Contents/MacOS/deltachat-rpc-server`. `find_sidecar` looks
  the name up per platform (`SIDECAR_NAME`). KEEP the Windows sidecar out
  of the macOS bundle and vice versa.
- `tauri-winrt-notification` MUST stay under `[target.'cfg(windows)']` —
  under the old `not(android/ios)` gate it dragged the `windows` crates
  into macOS builds, which do not compile there.
- Desktop log dir: Windows keeps `%LOCALAPPDATA%\Velta\logs`; macOS/Linux
  use `app_log_dir()` (`~/Library/Logs/org.velta`) — there is no
  LOCALAPPDATA, and the relative fallback resolved to an unwritable `/`.
- `Info.plist` (merged by tauri-build) carries the microphone/camera usage
  strings; `Entitlements.plist` grants audio-input/camera under the
  hardened runtime. A new capability that touches a TCC-protected resource
  needs both.
- Signing: `signingIdentity: "-"` (ad-hoc), no notarization — users clear
  the quarantine once (README "Install", release notes). Setting the
  `APPLE_*` secrets (Developer ID + notarytool) in `build-macos.yml` is the
  upgrade path; the env identity overrides the config.
- Updater: `latest.json` carries `darwin-aarch64` + `darwin-x86_64`, both
  pointing at the one universal `Velta_<version>_universal.app.tar.gz`.

### 4.3.3 Local Android APK builds (WSL)

`build-velta-android-wsl.sh` (workspace script in the PARENT directory,
`C:/Users/pave/Velta/`) copies the tree to `~/velta-android-build` and builds
a debug universal aarch64 APK via `cargo tauri android build`; it prints the
APK path at the end. Needs the WSL JDK/SDK/NDK paths baked into the script
and **~25 GB free on Windows C:** — the build lives inside the WSL
ext4.vhdx, which lives on C:. Check `df -h /c` before starting: WSL-side
`df` shows the vhdx's virtual size (1007G), never the Windows free space,
which is what actually limits the vhdx's growth.

Failure catalog (both hit on 2026-09-26; the fixes live in the script):

- **openssl-src `install_dev` → `make … Error 127`,
  `aarch64-linux-android-ranlib: not found`.** The NDK ships only
  `llvm-ranlib`/`llvm-ar` — no target-tripled wrappers, which is what
  openssl's install recipe invokes. The script exports `RANLIB`/`AR`
  pointing at `llvm-ranlib`/`llvm-ar` and prepends the NDK toolchain bin to
  PATH. Keep those exports when editing the script.
- **Disk full** (above): a gradle JVM fatal error mid-build plus
  `wsl -e` refusing to start (`CreateInstance E_FAIL`) both mean the vhdx
  could not grow. Free C: space first — deleting WSL-side files does NOT
  shrink the vhdx (sparse mode is refused by WSL over corruption risk), so
  the room must exist on C: before the build starts.


## Linux .deb build (#291)

`.github/workflows/build-linux.yml`: manual `workflow_dispatch`, x86_64, in a
Debian 12 container (glibc 2.36) on an ubuntu-24.04 host. Both Rust binaries
must build inside that container; sidecar and Rust caches are isolated from
older Ubuntu builds. It installs the Tauri GTK/WebKit 4.1 deps, builds the
rpc-server sidecar (staged as `binaries/velta-rpc-server-x86_64-unknown-linux-gnu`;
`tauri.linux.conf.json` ships it as `externalBin`, so it lands next to the exe,
which `find_sidecar` checks), and uploads artifacts `velta-linux-deb` and `velta-linux-appimage` (`--bundles deb,appimage`,
`APPIMAGE_EXTRACT_AND_RUN=1`). Job `build-arch` (archlinux:base-devel
container) repackages that .deb with `packaging/arch/PKGBUILD` (velta-bin,
makepkg as user `builder`) into artifact `velta-arch-pkg`. Not on the AUR.
It stays out of release.yml and the README until more testing. CI runs
`tools/check-glibc.py 2.36` over every ELF in the .deb, extracted AppImage and
AppImage runtime, rejecting newer GLIBC requirements and reporting the maximum.
`APPIMAGE_EXTRACT_AND_RUN=1` lets linuxdeploy work without FUSE in the container.
**#295:** on Linux the core ships as `/usr/bin/velta-rpc-server` (`SIDECAR_NAME`
in sidecar.rs, `tauri.linux.conf.json` externalBin), never `deltachat-rpc-server`,
which distro packages own. `find_sidecar` only tries absolute paths and never
searches PATH. CI fails if a .deb, AppImage or Arch file list contains
`deltachat-rpc-server`, then installs ours next to the distro one. The PKGBUILD
has no provides or conflicts entries. Windows, macOS and Android are unchanged.

**AppImage on Ubuntu 22.04 (#797, unreleased v1.5.15):** the AppImage bundles Debian 12's Pango 1.50.12, which needs HarfBuzz 4 or newer, but linuxdeploy's excludelist leaves `libharfbuzz.so.0` to the host and Ubuntu 22.04 ships 2.7.4, so the app exited with `undefined symbol: hb_ot_layout_get_horizontal_baseline_tag_for_script` before any window. `tauri.linux.conf.json` now adds Debian 12's `libharfbuzz.so.0` to the AppImage through `bundle.linux.appimage.files` (the .deb is unchanged), the workflow checks the library is inside, and an `appimage-smoke` job on `ubuntu-22.04` launches the AppImage offline (`unshare -rn`) under Xvfb and requires a visible "Velta" window within 30 s (`tools/appimage-smoke.sh`). The smoke job is skipped on master warm runs.

<!-- ASTRYX:START -->
