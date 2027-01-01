# Release CI & sidecar builds — agent notes

Incidents and recipes for the release pipelines (`.github/workflows/`), the
Windows sidecar rebuild, and the OpenSSL/Perl build-time dependency.

## Incident 1 (v1.4.24): BOM in `tauri.conf.json` killed BOTH release workflows

**Symptom.** The `Release` workflow for tag `v1.4.24` failed on both jobs
(`windows / build-windows` and `android / build-android`) ~10 minutes in, at
the `velta-app v1.4.24` custom-build-script step:

```
unable to parse JSON Tauri config file at .../tauri.conf.json because
expected value at line 1 column 1
```

"line 1 column 1" means the very first byte was not `{` — the file carried a
UTF-8 BOM (`EF BB BF`).

**Root cause.** The version bump (`1.4.23` → `1.4.24`) rewrote
`tauri.conf.json` with PowerShell 5.1 `Set-Content -Encoding UTF8`, which
always writes a BOM. Five other files swept the same way (sw.js, mock-core.js,
main.css, README.md, AGENTS.md) also got BOMs; every parser except
tauri-build's JSON loader tolerated them, so local syntax checks passed and
the failure only surfaced in CI.

**Fix.** Strip the leading `EF BB BF` bytes from all six files. Rule (also in
AGENTS §6.2): never rewrite repo files with `Set-Content -Encoding UTF8`;
use `[IO.File]::WriteAllText`/`WriteAllBytes` (BOM-less UTF-8), or verify and
strip BOMs of every touched file before committing.

**Detection gap worth remembering.** `node --check`, `JSON.parse`, cargo
(TOML), and all browsers accept a BOM; only tauri-build rejects it. A BOM in
`tauri.conf.json` costs a full 10-minute CI run before failing — check for it
whenever a scripted edit touches that file.

## Incident 2 (v1.4.44): macOS release died on a Windows-only helper

**Symptom.** Tag `v1.4.44` built Windows and Android, then
`macos / build-macos` failed in "Build Tauri macOS app + DMG". The release
and notify jobs were skipped, so nothing was published.

```
error: function `chat_link_with_token` is never used
   --> src/lib.rs
    = note: `-D dead-code` implied by `-D warnings`
```

**Root cause.** The function only builds the `velta://chat?…&t=` link, and
its only caller is the `#[cfg(target_os = "windows")]` toast handler.
`build-macos.yml` and `build-windows.yml` both export
`RUSTFLAGS=-D warnings`. On macOS the helper is dead code. Android does
not set that flag, so its job passed.

**Fix.** Compile the helper on Windows only, the same `cfg` as its caller.
Any new function used from a single platform's code needs that `cfg` too,
or the next macOS (or Windows) release fails the same way.

The same failure hit the first `v1.5.2` tag (`41622053781`): Windows and
Android passed, `macos / build-macos` rejected unused `hello_wrap_path`
and `hello_wrap_ct` in `db_key.rs`. No GitHub release had been published,
so the lightweight tag was moved to `7c73c606`, which compiles
`hello_wrap_path` on Windows only and `hello_wrap_ct` on Windows and in
tests. The tag push started rebuild `41631815133`.

## Incident 3 (v1.5.4): three tag moves in one evening

The 1.5.4 tag was pushed three times before a release actually published.
Each failure was caught before or during the build, nothing was published
from a broken tag, but the pattern is worth memorizing.

**Move 1 — boot TDZ, caught pre-build.** The #286 failover restore
(`43026862`) re-applied `d9a8f9bf`'s hunks verbatim, including the
mid-module `relayFailoverLog` declaration that `3e697cb1` had already
moved to module top. With the app's top-level-await boot starting earlier
in the file, mock boot died with `Cannot access 'relayFailoverLog' before
initialization` and the demo chat list never rendered — the e2e smoke
timed out on `.chat-item` "Ada Byron". Running `scripts/e2e-smoke.mjs`
locally (with `CHROMIUM_PATH` pointed at Edge; Playwright browsers are not
installed locally) reproduces it in seconds. **Before tagging, run the
e2e smoke, not just the node suite** — the fake-DOM suite does not
execute the real boot order. The fix also taught the smoke the current
blobfile probe origin (`http://blobfile.localhost/__velta-probe`,
scheme-as-hostname, next to the packaged `blobfile://` shape).

**Move 2 — `unused_unsafe` denial, caught by CI.** `build-windows` died
in 7m43s: the new Hello prompt focuser had `unsafe { GetForegroundWindow() }`
nested inside an outer `unsafe` block — an `unused_unsafe` WARNING locally
but a denial under CI's `-D warnings`. Local plain `cargo check` never
shows it as an error, so it slipped through. **Before tagging, run
`RUSTFLAGS="-D warnings" cargo check`** — and with the vendored
perl/nasm PATH from §4.3.1, because a wiped or flag-changed target
rebuilds `openssl-sys` from source and fails without them.

**Move 3 — tag raced a `gh pr merge`.** `gh pr merge` writes its merge
commit to REMOTE master only; the local checkout keeps its own tip, so a
tag pushed from the local tip silently missed the just-merged PR. Pushing
master then fails non-fast-forward, and a retag from the unrebased head
still misses the PR. Recipe that reconciles without touching the
ever-dirty quilt `core/` tree:

```bash
git fetch origin
git worktree add ../retag-wt origin/master
cd ../retag-wt && git cherry-pick <local-tip-sha> && git push origin HEAD:master
cd - && git pull --rebase --autostash origin master   # autostash round-trips the quilt dirt
git tag -f v1.5.4 && git push -f origin v1.5.4        # then cancel stale Release runs
```

Cancel every Release run that is not on the final tag commit
(`gh run list --workflow Release`), or two runs publish two releases.
Final state: tag `v1.5.4` = `56b7fabb`, run `42387847522`, all platforms
green, release published with full assets.

## Linux assets on the release job (master `178d745b`, not in v1.5.4)

`release.yml` calls `build-linux.yml` and uploads three artifacts next to
the Windows, Android, and macOS files:

- `Velta_<version>_amd64.deb` — Debian 12+ and Ubuntu 23.04+
- `Velta_<version>_amd64.AppImage` — other distros with glibc 2.36+ and webkit2gtk-4.1
- `velta-bin-<version>-1-x86_64.pkg.tar.zst` — Arch, `pacman -U`, not the AUR

The build runs in a Debian 12 container and checks that every packaged ELF
needs at most glibc 2.36. Ubuntu 22.04 (glibc 2.35) is out of range. Linux
has no self-update manifest. v1.5.4's release job did not download these
artifacts; a `workflow_dispatch` of `build-linux.yml` can still produce them
on its own.

## Homebrew cask (pbuzdin/homebrew-velta)

Mac users install with `brew install --cask pbuzdin/velta/velta`. The tap
repo holds one cask, `Casks/velta.rb`: the versioned
`Velta_<version>_universal.dmg` URL + sha256, `livecheck` on the GitHub
latest release, `auto_updates true` (the Tauri updater replaces the app, so
`brew upgrade` skips it unless `--greedy`), `zap` for the `org.velta` data,
cache, WebKit and log dirs, and a `postflight_steps` that clears the
download quarantine because the app is ad-hoc signed and not notarized.
Homebrew 7 style rejects legacy `postflight do` blocks and a
`depends_on macos:` at or below Homebrew's own minimum (our 10.15), so the
cask has `depends_on :macos`. The tap's own CI (`Cask tests`, macos-15)
runs `brew style`, `brew audit --online --strict` and a real install,
quarantine check and `--zap` uninstall on every push.

Bumps are automatic: `release.yml` job `homebrew` calls
`homebrew-tap.yml` with the published tag (`needs.release.outputs.tag`)
after the release is published. It downloads the release DMG, checks its
sha256 against GitHub's asset digest, rewrites `version` + `sha256` with
`tools/bump-homebrew-cask.sh` (refuses a downgrade, no-op when unchanged)
and pushes to the tap's `main`. Push credential, first match wins:

1. `HOMEBREW_TAP_SSH_KEY` secret on `pbuzdin/velta` — SSH private key for
   the write-enabled deploy key `velta release cask bump` on
   `pbuzdin/homebrew-velta` (checkout uses `ssh-key`, remote is
   `git@github.com:pbuzdin/homebrew-velta.git`).
2. Veltarus app token (`actions/create-github-app-token`, client id in the
   workflow, key in `VELTARUS_PRIVATE_KEY`), only when no SSH key is set.
   Requires the Veltarus app to be installed on `pbuzdin/homebrew-velta`;
   before 2026-12-30 it was not installed on the tap, token creation 404'd
   with `continue-on-error: true`, and the push step only warned and exited
   0 — so the cask stayed at 1.5.8 through v1.5.17 while releases went green.
3. `HOMEBREW_TAP_TOKEN` secret (fine-grained PAT, Contents read/write on
   the tap).

A publish run with no working credential or a failed push now **fails the
`homebrew` job** (`::error::`, exit 1) instead of leaving a green release
with a stale cask (release assets are already published at that point; fix
auth and re-run Homebrew tap for the tag). Dry runs and PR checks never push.
To redo a bump by hand: Actions → Homebrew tap → Run workflow → tag `vX.Y.Z`
(tick `dry_run` to only print the diff). PRs that touch the workflow or
script run it as a dry run against the latest release. Pinned by
`tests/homebrew-cask-workflow.test.mjs`.

## Windows sidecar rebuild (local, verified on 2026-09-22 for core 2.61.0)

1. Toolchain, vendored locally (gitignored, ~150 MB total):
   - `tools/strawberry-perl/` — Strawberry Perl 5.32.1.1 **64bit-portable**
     zip. NB: the 5.38.x portable URL 404s on strawberryperl.com; the
     5.32.1.1 one works. Extract, no relocation script present in the zip.
   - `tools/nasm/` — NASM 2.16.03 win64 zip, extracted with
     `--strip-components=1`.
   - Probe before building: `perl -e "use Locale::Maketext::Simple"` and
     `nasm -v` with the PATH below. This is exactly the module Git Bash perl
     lacks (the 13-minute dead build from §4.3.1).
2. Build (from repo root, ~15 min from scratch):

   ```powershell
   $env:PATH = "$PWD\tools\strawberry-perl\perl\bin;$PWD\tools\strawberry-perl\c\bin;$PWD\tools\nasm;$env:PATH"
   cargo build --release --locked --bin velta-rpc-server   # in velta-kmp/native/rpc-shim/ (#424)
   ```

   Watch out: build from `core/` but compose PATH from the *repo root*
   absolute path — `$PWD\tools\...` inside `core/` silently yields a PATH
   without perl and openssl-sys fails with `Command 'perl' not found`.
3. Verify: the shim bin speaks JSON-RPC on stdio; `--version` prints
   `velta-rpc-server <DC_VERSION_STR>` and exits (#529) — its identity
   is the vendored core it compiled against, pinned by the release-version-pins test
   (which runs the staged sidecar with `--version`; before #529 the shim had
   no handler and the test skipped in CI / failed wherever `binaries/` exists).
4. Copy to all three destinations:
   - `velta-app/src-tauri/binaries/velta-rpc-server-x86_64-pc-windows-msvc.exe`
   - `velta-app/src-tauri/binaries/velta-rpc-server.exe`
   - `deltachat-backend/windows-x86_64/velta-rpc-server.exe`

CI does the equivalent via chocolatey StrawberryPerl + NASM
(`build-windows.yml`). The `gh run view <id> --log-failed` grep that finds
this class of failure fast: `Select-String "unable to parse|error: failed"`.

## Can we drop Perl and OpenSSL? (assessed 2026-09-22: no, and why)

Why they exist at all:

- `rusqlite` with `bundled-sqlcipher-vendored-openssl` builds SQLCipher from
  source; SQLCipher's encryption needs a libcrypto, and on Windows/Android
  there is no OS-provider option (CommonCrypto is Apple-only) — OpenSSL it is.
- OpenSSL built from source runs `perl Configure` — Perl is OpenSSL's own
  build tool, not a Velta choice. NASM only feeds OpenSSL's asm kernels.

Options considered and rejected:

1. **`OPENSSL_NO_ASM=1`** — drops the NASM requirement (documented fallback,
   slightly slower OpenSSL). Does NOT drop Perl. Viable if NASM ever rots.
2. **Prebuilt OpenSSL (vcpkg/system)** — removes the source build (and Perl)
   but replaces it with per-platform prebuilts that must match MSVC/NDK
   ABIs; more packaging surface, weaker supply-chain story than vendored
   source. Not worth it for a build-time-only cost.
3. **rustls everywhere** — TLS is increasingly rustls already (2.61.0 ships
   rustls 0.23.45), but SQLCipher still needs libcrypto; rustls cannot
   substitute.
4. **Plain SQLite without SQLCipher** — removes OpenSSL entirely but the
   account database (keys, message plaintext) is then unencrypted at rest.
   Security regression; out of the question.

Conclusion: Perl + NASM are build-time-only (never shipped in artifacts),
CI installs them automatically, and the local toolchain is vendored under
`tools/` (gitignored). The cost is ~15 minutes of build time; every
alternative either breaks security or adds more moving parts than it
removes.

## Incident 4 (v1.5.5): aapt2 rejects `&apos;` in values-fr

The Android "Sending…" notification's French string shipped as
`Envoi d&apos;un message…` in `values-fr/bg_strings.xml`. The Windows-side
build and all Kotlin compilation passed, but CI's
`mergeUniversalReleaseResources` died with "Failed to flatten XML for
resource 'bg_sending' — Invalid unicode escape sequence in string"
(run 42740251545). The repo's own convention in `values-fr/strings.xml`
is a backslash-escaped literal apostrophe (`l\'envoyer`) — aapt2's
flattener handles that form everywhere it is already used. Fix: write
`Envoi d\'un message` (commit `535f6197`); run 42743151158 went green.

Rules:
- In `gen/android/app/src/main/res/values*/`, escape apostrophes as `\'`
  (match `strings.xml`), never as `&apos;`.
- Kotlin errors and resource errors surface in different stages — a green
  `cargo check` says nothing about `values-*` XML; only the Gradle
  resource merge does. Dispatch `build-android.yml` before tagging when a
  release touches `res/`.

## CI build caches (2026-11-16, PRs #369 + #377) — how the fast builds work and how they break

The native-library cache (`984415e4`) skips the KMP shim LTO build, the
desktop/Windows-GNU sidecars and the wasm-pack core on a content-addressed
hit; the bundle cache (`5b9aeed1`) extends the pattern to the unsigned
bundles themselves (Android APK dir, Windows NSIS/MSI, Linux deb/AppImage).
A bundle hit skips cargo AND bundling; measured warm jobs: Android 107s,
Windows 116s, Linux 122s (baselines 19m12s / 10m40s / ~11m).

Since #785 the caches only serve push/tag/dispatch runs on Windows:
pull requests run `cargo test --locked` (debug profile, ~15-17 min) with a
0-byte placeholder sidecar (tests never spawn it; tauri's build.rs only
checks the resource exists) and never touch the bundle cache — the full
release+LTO compile, the updater signature and both packagers stay
validated on exactly the pushes releases ship from. The KMP shim builds
the arm64-v8a target only (`8c694518`).

Rules the caches live by — break one and the failure mode is below:

- **Record cache keys in an early step, never inline in the cache action.**
  `hashFiles('src-tauri/**', 'core/**')` evaluated in the cache step runs
  AFTER rust-cache restored `core/target/` and `src-tauri/target/`, and the
  restored build outputs change the hash every run → the cache is silently
  unhittable (every run looks like a miss). Key first into a step output,
  restore with `steps.<id>.outputs.hash`.
- **Exact keys only, no `restore-keys`.** A near-hit restores an artifact
  built from different inputs; the identity checks below then fail the job.
- **Identity checks run on every hit and fail loudly.** Android: aapt2
  `versionName` must equal `tauri.conf.json`'s version and `applicationId`
  must equal the (side-by-side-patched) `build.gradle.kts` — note aapt2
  badging writes `package: name=` with a space. Windows: NSIS filename
  carries the conf version; MSI + updater `.sig` present. Linux: `.deb`/
  AppImage filenames carry the conf version; `.sig` present; the file-list
  and GLIBC gates re-verify cached contents. A red job here means the key
  has a blind spot — fix the key, never delete the check.
- **Signed artifacts are never cached.** Signing reruns every time; only
  unsigned bundles are cached.
- **Warm master runs (#793 macOS/Windows, #794 Linux/Android; unreleased v1.5.15).** Each release workflow builds the release set without packaging on master pushes that touch Cargo manifests, lockfiles, `.cargo/config.toml` or the workflow, and on a weekly cron, and saves its Rust (and sidecar, Gradle, tauri-cli) caches from master only, so tags and PRs restore them. `workflow_dispatch` with `warm_only` tests a warm run on a branch without saving.
- **Checksum-pinned tauri-cli (#798).** The master/tag-only tauri-cli installs download the wrapper and the runner's platform package tarballs, check them with `sha256sum -c` against committed hashes, and install from the verified tarballs.
- **Only master writes.** A cache entry is readable by the ref that saved
  it and by the default branch, nothing else: a PR or tag entry serves that
  one PR/tag alone and still counts against the repo's 10 GB. Every writer
  in the PR/release workflows is master-gated — `rust-cache` `save-if`,
  `actions/cache/restore` plus a master-only `actions/cache/save`,
  `setup-gradle` `cache-read-only` — pinned by
  `tests/ci-cache-scope.test.mjs`. The bundle and APK caches are
  restore-only (their key hashes every source file and the version, so no
  master run can produce a later release's entry). `build-windows-cross.yml`
  and `wasm-core-opt-in.yml` keep the combined `actions/cache@`: off the
  release path, where a same-branch re-run is the only reader.
- **Release runs always miss** (the version bump changes `tauri.conf.json`,
  which `src-tauri/**` hashes) — releases pay the full build by design, so
  a stale-version installer is impossible.
- **Caches evict after ~7 idle days** (GitHub policy): the first build of a
  quiet week is cold (~10–19m); every subsequent run hits. GitHub also
  evicts least-recently-used entries once the repo passes 10 GB, whatever
  they are. 2026-12-13: nine PR-private entries from `build-kmp.yml`
  (2.6 GB) took the store to 10.3 GB and overnight the master sidecar and
  macOS Rust entries were gone. When a release starts cold, read
  `gh cache list --limit 100` first; a `warm_only` dispatch on master
  rebuilds the sidecar/Rust entries. `setup-gradle` ends every key with the
  commit SHA, so each master push leaves a new ~300 MB set: the
  `prune-cache` job in `build-kmp.yml` keeps the newest six per key family (Gradle sets, and since #825 the `kmp-shim-android-` sets, whose key hashes `core/**`).
- When a cache key changes shape (as in #377's early-record fix), the first
  run after the change is a cold run that re-saves under the new key; the
  second run proves the hit path plus the identity checks.

## Core, wasm and Android JVM CI gates (2027-01-01 sync, #1188/#1195/#1196)

- **`tests.yml` `tauri-android-unit`:** runs `bash tools/run-tauri-android-unit-tests.sh` on PRs for pure-JVM tests under `velta-app/src-tauri/gen/android/app/src/test` (`BackgroundPolicyTest`, `P2pMulticastLockLifecycleTest`) without compiling Rust or Tauri Android Gradle tasks (`build-android.yml` itself does not run on PRs).
- **`core-patches.yml` `wasm-series-status` is blocking (no `continue-on-error`):** on every `core/**` / quilt-tool / attachment-crypto PR it runs `lock-status`, `apply-on-copy` + `verify-copy` and `cargo check --locked -p deltachat --lib --target wasm32-unknown-unknown --no-default-features` on pinned `nightly-2026-08-01` with `clang` (`timeout-minutes: 15`). Previously it ran only `lock-status` (hash inputs) with `continue-on-error: true`, which let series context drift and `http_wasm.rs` symbol breaks merge green.
- **`wasm-core-opt-in.yml` triggers on `core/**` too:** `pull_request` and `push` (`wasm-core/**` branches) `paths` include `core/**`, `packages/attachment-crypto/**` and `tools/apply-core-patches.py` alongside series/wrapper paths, because `apply-on-copy` starts from quilted master `core/`. Job `timeout-minutes: 45` (full cold run ~12–15 min; bounds hangs well below GitHub's 6 h default) and job-level `continue-on-error` stays off. It produces `wasm-dist-no-opt` and `dist-pwa` artifacts used by `pwa-web.yml`.
- **Hang fail-fast in backup e2e:** `scripts/e2e-velta-wasm-backup.mjs` bounds every RPC inside `page.evaluate` with a 90 s `Promise.race` timer (cleaned up in `.finally`); a panicking core task that never replies now fails the step with `<method>: timed out after 90000 ms` instead of hanging for hours.
- **Required-check caveat:** both `core-patches.yml` and `wasm-core-opt-in.yml` filter `pull_request.paths`, and `master` has no branch protection. Making a path-filtered check required in GitHub settings without an unfiltered aggregate gate blocks PRs that don't touch those paths (the gate jobs never report).

## F-Droid repository (pbuzdin/velta-fdroid, 2026-12-01)

Android users can install and update Velta from our own F-Droid repository,
`https://pbuzdin.github.io/velta-fdroid/repo` (fingerprint
`1C2E8C4127071DA491BFBD6FA569D8A8677EC9408FFC3D3F845943A4B54D637D`). Add-repo link:
`fdroidrepos://pbuzdin.github.io/velta-fdroid/repo?fingerprint=1C2E8C4127071DA491BFBD6FA569D8A8677EC9408FFC3D3F845943A4B54D637D`.
Official F-Droid always builds from source, even for reproducible builds, and
that is too slow for us. So the repo republishes the APKs from our releases.

- **Where:** the separate public repo `pbuzdin/velta-fdroid`. Its
  `publish.yml` downloads `Velta-<x.y.z>-arm64.apk` from the latest 3
  non-draft, non-prerelease releases, runs `fdroid update` (fdroidserver
  2.4.6) and deploys `_site/` with `actions/deploy-pages`. APKs live only in
  the Pages artifact, never in git. The stable-named `Velta-android-arm64.apk`
  and test APKs are never picked up.
- **Triggers:** the `fdroid` job in `release.yml` sends a `velta-release`
  repository_dispatch after the release is published. It also runs daily at
  04:17 UTC, by hand, and on a push to its metadata.
- **Dispatch token:** the job mints a Veltarus app token for `velta-fdroid`
  from `VELTARUS_PRIVATE_KEY`. The app must be installed on `velta-fdroid`.
  If it isn't, the job falls back to the `VELTA_FDROID_DISPATCH_TOKEN` secret
  (a fine-grained PAT with Contents: write on velta-fdroid). With neither it
  only warns, which never fails the release, and the daily run picks the
  release up.
- **Signing:** the index (index-v1.jar, index-v2 + entry.jar) is signed with
  the repo key, alias `velta-fdroid`, stored as the velta-fdroid secrets
  `FDROID_KEYSTORE_B64`, `FDROID_KEYSTORE_PASS` and `FDROID_KEY_PASS`.
  **Never rotate it casually:** a new key changes the fingerprint and every
  user has to re-add the repo. The APKs keep the release signing key
  (`ANDROID_KEYSTORE_B64`), so GitHub and F-Droid installs update each other.
- **App text:** `metadata/org.velta.yml` plus `metadata/org.velta/en-US/`
  (icon, screenshots). "What's new" comes from each release body, cut at the
  first `## ` platform section and limited to 500 chars.
- **versionCode** must keep rising (`1.5.11` -> `1005011`); F-Droid offers the
  highest one.

## Velta CLI self-update signing (minisign)

`velta update` (CLI and TUI, via `install_release` in
`packages/velta-cli/src/update.rs`) refuses to install unsigned `SHA256SUMS.txt`.

- **Assets.** `SHA256SUMS.txt` (unchanged name/format, covers the 8 raw
  `velta*`/`velta-graphics-*` binaries) and detached `SHA256SUMS.txt.minisig`.
  Both URLs exist on every `Release` (`fetch_tag` API assets and the
  `versions.txt` direct-URL builder). `install_release` downloads the signature
  and sums, verifies the signature over the exact sums bytes, then parses sums
  and checks the platform entry before downloading the binary, then checks
  SHA-256. Failure at any step leaves `<exe>` and `.prev` untouched.
- **Algorithm.** `minisign-verify =0.3.0` (pinned exact like Tauri: zero deps,
  Ed25519-only — 0.3.2 pulls in SLH-DSA code we never use) with
  `key.verify(sums, &sig, false)`:
  prehashed Ed25519 (`ED`) only, `allow_legacy = false` rejects legacy `Ed`
  signatures, and key ID + global (trusted-comment) signature are checked.
  The authenticated trusted comment must equal `Velta CLI <tag> SHA256SUMS.txt`
  for `release.tag_name` — without this, an asset-swapping attacker could copy
  signed sums + `.minisig` + binary from an older signed release onto a newer
  tag and cause a cross-tag replay/downgrade.
  `versions.txt` stays unsigned: it only names a tag, signed sums of that tag
  are still verified, and non-explicit updates refuse `version <= current`.
  `velta update --rollback` is offline and restores local `<exe>.prev`.
- **Key custody.** Private key is GitHub Actions environment secret
  `CLI_MINISIGN_SECRET_KEY` on environment `cli-release` (repo `pbuzdin/velta`).
  The key is an unencrypted minisign 0.12 Ed25519 secret key (`minisign -G -W`)
  so signing is non-interactive. Environment settings:
  `deployment_branch_policy = {protected_branches: false, custom_branch_policies: true}`
  and one deployment policy `{name: "cli-v*", type: "tag"}` — branch refs cannot
  deploy to `cli-release`, so `workflow_dispatch` on a branch job fails to get
  the environment. Only `publish` (already `if: startsWith(github.ref,
  'refs/tags/cli-v')`) sets `environment: cli-release`. Plaintext local backup
  on maintainer machine: `C:\Users\pave\.minisign\velta-cli.key` (pubkey beside
  it in `.pub`) — move a copy into an offline/password-manager backup and never
  commit it. GitHub secrets are write-only.
- **Signer binary.** `minisign` **0.12** Linux tarball from
  `jedisct1/minisign` releases, SHA-256 pinned
  (`9a599b48ba6eb7b1e80f12f36b94ceca7c00b7a5173c95c3efc88d9822957e73`) and
  checked with `sha256sum -c -` in both `test` and `publish`. Do **not** switch
  to minisign 2.x: 2.x defaults to SLH-DSA (`minisign2`) keys/signatures, which
  `minisign-verify` (Ed25519 only) rejects.
- **Publish order and gates.** After combined `SHA256SUMS.txt` is written in
  `out/`, `Sign SHA256SUMS.txt with minisign`:
  1. fails on empty `CLI_MINISIGN_SECRET_KEY`;
  2. writes key with `umask 077` + `printf '%s'`, `trap rm -f` cleanup;
  3. derives pubkey (`minisign -R`) and requires it to equal `SUMS_PUBLIC_KEY`
     read from `update.rs`;
  4. signs `minisign -S -H` and self-verifies `minisign -V -H -Q`, asserting the
     raw trusted comment equals `Velta CLI ${TAG} SHA256SUMS.txt` (the exact
     string `update.rs` requires).
  Then `Create GitHub Release` uploads `out/*` (which already includes
  `SHA256SUMS.txt.minisig`, with `--clobber` on re-runs), and
  `Update cli-latest versions.txt` runs last — channel pointers never advance
  to an unsigned release. Re-running `publish` on an existing tag replaces both
  sums and signature together.
- **Tests.** `update.rs` unit tests verify minisign 0.12 vectors, tampered sums,
  wrong pubkey, production pubkey rejecting test signatures, legacy `Ed`
  rejection, malformed signatures and `install_release` refusing a release
  without the `.minisig` asset. `test` job verifies the same fixture files in
  `packages/velta-cli/tests/fixtures/` with the pinned official `minisign` CLI
  (including proving `-H` rejects the valid legacy fixture).
  `tests/cli-update-signature.test.mjs` checks workflow ordering/pins and
  executes the sign script against a fake `minisign` for good/empty/wrong
  secrets and temp-key cleanup.

**Residual threat boundary (read before claiming more).** Signing stops an
attacker who can upload/replace release assets or rewrite `SHA256SUMS.txt` on a
release (for example a leaked release-upload token or GitHub release asset
swap): they cannot produce a signature that verifies under `SUMS_PUBLIC_KEY`.
It does **not** by itself stop a leaked PAT with full repository push rights
from pushing `cli-v*` pointing at a commit whose `velta-cli.yml` exfiltrates
`CLI_MINISIGN_SECRET_KEY` — GitHub environment tag policies check ref names,
not commit contents, and `master` currently has no branch protection and the
repo has no rulesets (checked 2027-01-01). Hardening options, none enabled by
this change alone: a GitHub ruleset on `refs/tags/cli-v*` restricting
creation/update/deletion to the release maintainer (bypass actor `pbuzdin`
user id `1329807`), branch protection/ruleset on `master` requiring PRs and
restricting pushes, or adding a required reviewer on `cli-release` (manual
approval click per release).

**Rotation.** Existing binaries trust only their compiled `SUMS_PUBLIC_KEY`.
Changing `SUMS_PUBLIC_KEY` + `CLI_MINISIGN_SECRET_KEY` makes all older installs
reject new releases (they see signature verification failure). Keep the
original key backed up; only rotate with an explicit transition plan.
