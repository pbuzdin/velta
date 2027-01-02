# Velta wasm core patches — home and ownership

**Answer (Pavel / Day 5):** yes — Velta will have its **own fresh wasm core**,
meaning a **Velta-owned forward-port of chatmail/core 2.62+** targeting
`wasm32-unknown-unknown`, not a fork or submodule of
`experintellia/slothfulchat-web`.

| We do | We do not |
|---|---|
| Port MPL-2.0 (or dual MPL/GPL) **ideas** from the prototype’s WASM-CORE patches | Copy the GPL web app / desktop frontend into Velta |
| Keep a Velta-built `velta-wasm` wrapper (MPL) + Unlicense-style WS→TCP bridge pattern | Depend on slothfulchat-web as the long-term source tree |
| Gate Android/desktop so they stay on the native path | Apply wasm patches in production CI by default |

## Where the code lives

| Location | Role |
|---|---|
| Spike side tree `/workspace/velta-wasm-port` | Proven Day 3–5 workspace (artifact + e2e) |
| `series/*.patch` + `series.txt` (this dir) | **Extracted** discrete patches (Day 6) from side-tree commits after baseline `0a10087` (= Velta master `core/` at extract time). `Cargo.lock` hunks stripped — regenerate lock via cargo |
| `support/{crates,vendor-crates}/` | `velta-tokio-wasm` (Velta-original, MPL-2.0, Day 12) + vendored async-imap / astral-tokio-tar / mail-builder |
| [`velta-tokio-wasm-requirements.md`](velta-tokio-wasm-requirements.md) | Clean-room requirements + method for the tokio facade (Day 12) |
| [`VENDORED.md`](VENDORED.md) | Day 11 register: vendored crates (upstream base, licence, local delta, native effect) + per-patch re-apply notes |
| `support/locks/` | **Pinned** copy lockfiles (Day 9): `core.Cargo.lock`, `velta-wasm.Cargo.lock`, `PROVENANCE` |
| `tools/apply-wasm-core-patches.py` | **Opt-in** applicator — **apply-on-copy only** by default |
| `packages/velta-wasm/` (MPL) | Minimal JSON-RPC wasm wrapper; copied into apply-on-copy dest |
| `scripts/smoke-velta-wasm.mjs` | Headless `get_system_info` smoke (`PACKAGE_ROOT` supported) |
| `scripts/e2e-velta-wasm-backup.mjs` | #331: passphrase / encrypted import rejected clearly; failed imports (future `backup_version`, missing `config` schema) leave live `displayname` and open pool intact; plaintext tar does not hit `sqlcipher_export` (`PACKAGE_ROOT`) |
| `scripts/e2e-velta-wasm-network.mjs` | alice→bob e2e over a local `ws-tcp-proxy` → public chatmail (`PACKAGE_ROOT`, `WS_TCP_PROXY`) |
| [`../wasm-core-landing-checklist.md`](../wasm-core-landing-checklist.md) | What must be green before **any** merge into production `core/` |

Master `core/` stays on Velta’s production quilt (`tools/apply-core-patches.py`).
The current core 2.73.0 quilt is **398 operations across 55 files** (admin groups #177 archived); historical
baselines used 13 ops at 2.62, 21 at 2.63.0, 23 at 2.64.0, and 25 at 2.65.0.

> **Checked for 2.71.0 (2026-12-16).** All 12 patches apply unchanged on a
> copy (verify-copy OK); `refresh-lock` re-pinned both locks for the new core
> Cargo.lock (only the deltachat crate versions moved; wasm-bindgen stays
> 0.2.128).

> **Refreshed for 2.70.0 (2026-12-16).** Three patches re-anchored. 0002: upstream's workspace rusqlite is 0.43 already (the 0.37 → 0.40 hunk is gone), wasm32 pgp follows rPGP 0.22.1, context moved around the new `hkdf` dep and url 2.5.9. 0007: key.rs `generate_keypair` timer (Autocrypt 2 branch) and the migrations.rs tools import. 0012: `export_database` now also scrubs the #393 relay karma in the wasm branch, and the memory-VFS helpers moved to sqlite-wasm-rs 0.6. 0.6 hands out `MemVfsUtil` only through an unsafe `get()`, and core is `#![forbid(unsafe_code)]` (CI caught a direct call), so 0012 and the velta-wasm wrapper call the new safe support crate `support/crates/velta-wasm-memvfs`, which owns that unsafe call and pins sqlite-wasm-rs `=0.6.3` with its `wasm-bindgen` feature (0.6 moved the host hooks behind that feature; without it the wasm-pack link fails on undefined `rust_sqlite_wasm_host_*` symbols). Local check with zig as the clang stand-in: wasm32 `cargo check` and `wasm-pack build` both succeed. Locks re-pinned via `refresh-lock`; wasm-bindgen follows upstream's lock to 0.2.128. apply-on-copy + verify-copy green; the wasm32 check runs in CI (this box has no clang for ring).

> **Refreshed for 2.69.0 (2026-11-10).** One patch needed re-anchoring: 0006's blob.rs `BlobDirContents::new` hunk (upstream folded the first `filter_map` into an async closure and added a non-file-entry `filter_map` stage). 0001-0005, 0007, 0008, 0010, 0011 unchanged. Locks re-pinned via `refresh-lock` (wasm-bindgen stays 0.2.130); apply-on-copy + verify-copy green; wasm32 check clean.

> **Refreshed for 2.68.0 (2026-11-09).** Only two patches needed re-anchoring:
> 0005's accounts.rs `use anyhow::bail` gating hunk dropped (upstream removed
> the import — the one remaining call site is fully-qualified
> `anyhow::bail!`; the tokio oneshot/time cfg hunks stay) and 0007's three
> context.rs `tools::Time::now()` hunks re-anchored on the current line
> numbers (upstream removed the `debug_logging` field between them).
> 0001–0004, 0006, 0008, 0010, 0011 unchanged. Locks re-pinned via
> `refresh-lock` (wasm-bindgen stays 0.2.130); apply-on-copy + verify-copy
> green; wasm32 check clean.

> **Refreshed for 2.66.0 (2026-11-04, #260/#261).** 0007's blob.rs hunks
> dropped; new 0011 ports the #22 attachment-encryption blob: sync_fs
> facade over the plaintext std::fs sites, and `open_blob` cfg-routes
> wasm32 through memfs bytes + `AttachmentReader::from_memfs_bytes`
> (packages/attachment-crypto gained a `FileReader` alias; VLTA still
> fails closed — wasm has no raw DEK). file_hash / check_or_recode /
> image_metadata need NO hunks anymore (all read through open_blob).
> 0009 dropped (the #22 quilt ops already updated blob_tests).
> 0002 Cargo hunks regenerated (velta-attachment/tempfile in master,
> tokio-util io feature, wasm tables at the section boundary);
> 0004/0006 re-anchored. apply-on-copy now also mirrors
> packages/attachment-crypto into the copy; verify-copy fails hard on a
> missing series marker (partial apply). Locks re-pinned via refresh-lock
> (wasm-bindgen moved 0.2.129 -> 0.2.130; CI installs the matching
> bindgen-cli from PROVENANCE, so the pin stays self-consistent).

> **Re-vendored mail-builder 2.0.0 (#330, 2026-11-21).** Core 2.68
> asks for mail-builder 2.0.0, so the 1.0.0 `[patch.crates-io]` was
> unused (`[[patch.unused]]`) and `SystemTime::now()` panicked on
> wasm send. Same two `web-time` hunks, now on stock 2.0.0; locks
> re-pinned. Smoke still has no send step (needs a live relay;
> `e2e-velta-wasm-network.mjs` covers that).

> **Refreshed for 2.65.0 (2026-10-23).** 0002/0004/0006/0008 regenerated
> (Cargo.toml context only: upstream webpki-roots 1.0.10 bump shifted the
> hunks; no content change); others unchanged; locks re-pinned via
> `refresh-lock` (wasm-bindgen stays 0.2.129).

> **Refreshed for 2.64.0 (2026-10-20).** 0007 (upstream `smtp::Connection`
> moved `last_success`) and 0010 (upstream #8832 stop(): timeout then abort;
> the `TaskTracker` import is now cfg-gated to native, no wasm warning)
> regenerated; 0001–0006/0008/0009 unchanged; locks re-pinned
> (wasm-bindgen stays 0.2.129).

> **Rebased for 2.63.0 (#112, 2026-10-11, commit 56edd88).** The series is
> **10 patches** (`series.txt`, 0001–0010) and applies again on production
> `core/` 2.63.0: 0002 regenerated for the new workspace manifest (incl.
> the wasm32 `deltachat-time` path dep — 2.63 moved it to dev-deps), 0007
> rebased onto upstream 81140d51 (native WebP `has_animation()`), vendored
> async-imap 0.12.0 + mail-builder 1.0.0, locks re-pinned (wasm-bindgen
> stays 0.2.129). wasm32 check + wasm-pack + opt-in CI smoke/e2e green;
> the relay PWA shipped that 2.63 wasm with the 1.4.64 redeploy. Never apply the series to production
> `core/` — **it stays stock until the
> [landing checklist](../wasm-core-landing-checklist.md) is green.**

## Apply on a copy (Day 6)

```sh
# from repo root — NEVER touches master core/ by default
python3 tools/apply-wasm-core-patches.py apply-on-copy --dest /tmp/velta-wasm-copy
python3 tools/apply-wasm-core-patches.py verify-copy --dest /tmp/velta-wasm-copy

cd /tmp/velta-wasm-copy/core
CC=clang cargo check --locked -p deltachat --lib \
  --target wasm32-unknown-unknown --no-default-features

cd ../packages/velta-wasm/rust
CC=clang wasm-pack build --target web --release --no-opt --out-dir ../wasm-dist -- --locked
```

Bare `apply` is refused. Applying onto master `core/` requires an explicit
dangerous flag (not for CI). Default dest `.wasm-core-apply/` is gitignored.

**Current series:** 11 patches — 0001–0008, 0010, 0011, and 0012. The 0009 gap is
intentional: that test-only patch was retired at 2.66.0, while 0011 carries
the current memfs/open_blob port. Historical validation includes 9/9 at Day 6
and 10/10 on the 2.63 baseline in #112 (apply/verify, wasm32 check, wasm-pack,
and opt-in CI smoke/e2e). Use the commands above to validate the current
checkout rather than treating those historical runs as current evidence.

## Pinned lockfiles (Day 9)

The series strips `Cargo.lock` hunks, so an unpinned copy re-resolves ~37
crates to "latest compatible" on every run. That is how `png` 0.18.1 drifted
into the side tree (Day 7 golden scare), and a `wasm-bindgen` 0.2.130 release
would silently break the pinned `wasm-bindgen-cli`. So:

| File | Installed into the copy as |
|---|---|
| `support/locks/core.Cargo.lock` | `<dest>/core/Cargo.lock` |
| `support/locks/velta-wasm.Cargo.lock` | `<dest>/packages/velta-wasm/rust/Cargo.lock` |
| `support/locks/PROVENANCE` | inputs + output hashes, `wasm_bindgen_version` |

- `apply-on-copy` installs both locks by default and writes
  `core/.velta-wasm-pinned-lock`; `verify-copy` fails on drift. Build with
  `cargo … --locked` / `wasm-pack build … -- --locked`.
- `PROVENANCE` hashes master `core/Cargo.lock`, the series and the support /
  wrapper manifests. If any changed, `apply-on-copy` **refuses** (exit 3)
  until the locks are regenerated:
  ```sh
  python3 tools/apply-wasm-core-patches.py lock-status        # OK / STALE + reasons
  python3 tools/apply-wasm-core-patches.py refresh-lock --dest /tmp/velta-wasm-lock
  git add docs/research/wasm-patches/support/locks/
  ```
  `refresh-lock` does a fresh apply-on-copy, lets cargo re-resolve the core
  copy **starting from master `core/Cargo.lock`** (minimal: only the ~37
  wasm-related crates move), then seeds the wrapper lock from that core
  lock so shared crates (png, rusqlite, wasm-bindgen, …) are identical.
  `--no-pinned-lock` gives an exploratory unpinned copy.
- Master `core/Cargo.lock` is never written (CI asserts `git diff --exit-code -- core/`).
- CI installs `wasm-bindgen-cli` at `wasm_bindgen_version` from `PROVENANCE`.

Current `PROVENANCE` pins `wasm_bindgen_version=0.2.128`; CI and local builds
must use the matching `wasm-bindgen-cli`. The Day 9 pin was wasm-bindgen
0.2.129, rusqlite 0.40.2, libsqlite3-sys 0.38.2, and png 0.18.0; treat that
paragraph as history and read `PROVENANCE` plus the pinned locks for the
current hashes and resolved versions.

## Patch series (commit order)

See [`series.txt`](series.txt). Rough mapping to inventory WASM-CORE ids:

| Series | Intent |
|---|---|
| 0001 `wasm(time)` | deltachat-time JS clock (prototype 0002) |
| 0002–0004 `wasm(cargo)` | Cargo target gates + rusqlite 0.40, tokio shim, `[patch.crates-io]` |
| 0005–0006 `wasm(net,accounts)`, `wasm(blob,cargo)` | http/proxy wasm modules + cfg stubs, blob ReadDir |
| 0007–0008 `wasm(net,blob,time)`, `wasm(fs,net,tls)` | ws_tcp, clocks, blob sync_fs, fetch, path_exists, connect_tcp, JsClock |
| 0010 `wasm(scheduler)` | `stop()` without `tokio_util::TaskTracker` on wasm32 |
| 0011 `wasm(blob)` | 2.66 attachment-compatible sync_fs facade and memfs `open_blob` routing; 0009 was retired |
| 0012 `wasm(imex,sql)` | #331: `VACUUM INTO` + MemVfs↔memfs copy for unencrypted backup export/import; clear error for passphrase / SQLCipher files |
| 0013–0014 `wasm(imex)` / `wasm(iroh)` | #331 blob loop without Tokio runtime; #1077 compile-gate iroh / peer_channels / backup-transfer |
| 0015 `wasm(net)` | bounded `read_url_blob_capped` in `http_wasm.rs` (#1189 parity — unbreaks wasm32 `net.rs` re-export and `get_http_response`, caps browser `fetch` streams at 32 MiB via Content-Length pre-check + `ReadableStream` abort) |
| 0016 `wasm(sql)` | #1176 staged-restore port off `tempfile`/`std::fs` for wasm32 lives in quilted `imex.rs` (separate MemVfs staging DB + staging shim-fs blobdir, commits only after `backup_version`/migration checks pass, rolls back live blobs/DB on failure); `0016` checks SQLite header before closing pool in `sql.import` so failed import keeps target pool open and adds `wasm_sqlite_drop` for staging MemVfs cleanup (`0008` `imex.rs` hunk re-anchored for the new unpack loop) |

Day 10 hygiene: subjects carry WASM-CORE ids + a "Native impact" line;
0 warnings (wasm + native), no new rustfmt diffs. Gating audit and the
native dependency implications are in the
[landing checklist](../wasm-core-landing-checklist.md) §1–§2.
To edit the series: `git am` it onto a scratch git copy of master `core/`,
amend/fixup, `git format-patch --zero-commit -N`, replace `series/`, update
`series.txt`, then `refresh-lock`.

## Long-term patch home

**Near-term (chosen):** this opt-in layer. **Longer-term:** upstreamable
`cfg(target_arch = "wasm32")` / chatmail upstream.

## CI sketch (opt-in)

[`.github/workflows/wasm-core-opt-in.yml`](../../../.github/workflows/wasm-core-opt-in.yml)
runs on `workflow_dispatch`, `wasm-core/**` branches, and PRs touching
`core/**`, `tools/apply-core-patches.py`, `packages/attachment-crypto/**`,
wasm patches or wrapper (`apply-on-copy` starts from quilted master `core/`,
so core PRs must run wasm CI before merging — without `core/**` in `paths`
core quilt PRs broke series apply and wasm32 `http_wasm` symbols on master
undetected). Steps: `lock-status` → **apply-on-copy** (pinned locks) →
wasm `cargo check --locked` →
`wasm-pack` (MPL wrapper) → Playwright `get_system_info` + binary byte-method
smoke → backup import/export e2e (per-RPC timeout 90 s) → `wasm-opt -Oz`
(binaryen 120) → smoke on optimized artifact → C4 `build-pwa` + PWA dist rig.
Job `timeout-minutes: 45`; no job-level `continue-on-error` (only `wasm-opt`,
size budget and optimized-artifact smoke keep step-level flags); does **not**
hook Release workflows. `core-patches.yml` additionally has a blocking
`wasm-series-status` job (`lock-status` + `apply-on-copy` + `verify-copy` +
wasm32 `cargo check`, `timeout-minutes: 15`, no `continue-on-error`) so series
apply/compile breaks fail fast on every `core/**` PR even before the full
browser job finishes.
Day 10: `Size budget` step (raw ≤ 20 000 000, brotli-11 ≤ 5 000 000,
gzip-9 ≤ 7 800 000 bytes) and optional networking e2e via
`gh workflow run wasm-core-opt-in.yml -f e2e=true` (manual only; pinned
Unlicense proxy, `CHATMAIL_ALLOWLIST=nine.testrun.org`, 2 throwaway accounts).
Since 11-04 (#261/#272) the network e2e also sends a 4 KiB file and checks
bob's bytes, and the network + identity e2e steps fail the job (no
`continue-on-error`). Waiting for bob's messages: accept `IncomingMsg` OR
`MsgsChanged` — core marks a later message in a still-pending contact-request
chat not important and emits only `MsgsChanged` (`receive_imf.rs`
`is_old_contact_request`; same on native, #271).

## Artifact path

Spike host (Day 4):  
`/workspace/velta-wasm-port/packages/core-wasm/wasm-dist/deltachat_wasm_bg.wasm`  
(~29 MB `--no-opt`; ~18 MB after `wasm-opt -Os`).
In CI the in-repo wrapper builds to `$RUNNER_TEMP/velta-wasm-copy/packages/velta-wasm/wasm-dist/`.

## See also

- Spike log: [`../wasm-core-mail-proxy-spike.md`](../wasm-core-mail-proxy-spike.md)
- Landing checklist: [`../wasm-core-landing-checklist.md`](../wasm-core-landing-checklist.md)
- Inventory: [`../archive/wasm-core-port-inventory.md`](../archive/wasm-core-port-inventory.md)
