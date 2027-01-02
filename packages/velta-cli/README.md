# velta-cli

A minimal, secure command-line and terminal UI for Velta (#928). It links the
vendored, quilt-patched Delta Chat core (`deltachat`) in-process together with
`packages/db-key-core`, so there is no sidecar and no JSON-RPC hop.

The binary is called `velta`.

## Install (prebuilt)

Velta CLI releases are GitHub Releases tagged `cli-vMAJOR.MINOR.PATCH`
(e.g. `cli-v1.0.4`). Each release carries raw `velta` and `velta-graphics`
binaries for self-update (`velta update`) plus package archives and `.deb`
packages. Latest published release is `cli-v1.0.3`; on master the crate
version is `1.0.4` (untagged — draft notes at
`.github/release-notes/cli-v1.0.4.md`).

**Unreleased in 1.0.4 on master (summary):** `velta update` verifies the minisign Ed25519 signature (`SHA256SUMS.txt.minisig`) on `SHA256SUMS.txt` before installing (unsigned releases and pre-signing `--version` pins refused; post-swap `.prev` rename failure now warns instead of failing an already-installed update, #1226); `--db-key-file` and per-user `db.key` fallback (#1010); DEK handed to core in memory via `set_velta_db_key` with `VELTA_DB_KEY` removed from process/child env, unencrypted keyfile save prompt defaulting to `[y/N]` (Enter = No), and TUI update restart passing the session key over stdin from process-private zeroizing memory (#1226); TUI wrap cache keyed by `(id, width)` with per-entry eviction above 4096 entries and zero per-character `String` allocations (#1226); safer update staging/rollback and masked relay credentials with `--relay-stdin` (#1092); TUI Help/cursor/wrap/preview/empty-state polish (#1071–#1075) and LAN sender-aware prompts (#1005); `versions.txt` publish serialization and retry (#1142). The `velta-transfer`/`velta-xfer` crates also gained LAN cooldown auto-resume and global pending-pool caps (#1220). Full details below and in the draft notes.

### macOS and Linux: Homebrew formula

`pbuzdin/homebrew-velta` has the formula `velta-cli` for macOS Apple Silicon
(`macos-arm64`) and Linux x86_64 (`linux-x86_64`):

```sh
brew install pbuzdin/velta/velta-cli
velta --version
```

### Windows: Scoop

```powershell
scoop bucket add pbuzdin https://github.com/pbuzdin/scoop-bucket
scoop install velta-cli
```

### Debian / Ubuntu (APT repository on GitHub Pages)

Linux x86_64 packages are served from the `velta-packages` GitHub Pages APT
repository (`libdbus-1-3` is pulled in automatically):

```sh
echo "deb [trusted=yes] https://pbuzdin.github.io/velta-packages/linux ./" \
  | sudo tee /etc/apt/sources.list.d/velta-cli.list
sudo apt update
sudo apt install velta-cli
```

Or download `velta-cli_<version>_amd64.deb` from the GitHub Release and run
`sudo apt install ./velta-cli_<version>_amd64.deb`.

### Android: Termux (APT repository on GitHub Pages)

Android arm64 Termux packages are served from the `termux` APT directory of
the same Pages repository — `velta-cli` is not in Termux's official repos.
Run these lines in Termux's own shell (`velta` lands on PATH):

```sh
dpkg --print-architecture
mkdir -p /data/data/com.termux/files/usr/etc/apt/sources.list.d
echo "deb [trusted=yes] https://pbuzdin.github.io/velta-packages/termux ./" > /data/data/com.termux/files/usr/etc/apt/sources.list.d/velta-cli.list
apt update && apt install -y velta-cli
```

The `mkdir -p` is required on fresh Termux installs: `etc/apt/sources.list.d/`
may not exist yet, so `echo > .../sources.list.d/velta-cli.list` fails with
`No such file or directory` before writing anything. Keep the source in
`sources.list.d/` rather than appending `sources.list` — `pkg`'s mirror picker
rewrites `sources.list` on every run.

Requirements: `dpkg --print-architecture` must print `aarch64`, and it must be
apt-based Termux in its own shell — not Termux's `pacman` build and not inside
`adb shell`, `su` or `proot-distro` (there `$PREFIX` or `sources.list.d` may not
be Termux's). Single-line `echo` and direct `apt` avoid multi-line `\` paste
breaks and the `pkg` wrapper's mirror check and `sources.list`-mtime cache skip
(adding a file to `sources.list.d/` does not touch `sources.list`, so `pkg
install` can skip `apt update`).

If `apt install` still says `Unable to locate package velta-cli`, check the full
`apt update` output for `Failed to fetch` / `Err:` on `pbuzdin.github.io` and
inspect `apt-cache policy velta-cli`: a failed fetch of the Velta repo still
lets Termux's main mirror succeed, so the package simply is not in the cached
lists. After a fresh `cli-v*` release, the APT index refreshes every 15 minutes
plus GitHub Pages propagation time.

Or download `velta-cli_<version>_aarch64.deb` from the GitHub Release and run
`apt install ./velta-cli_<version>_aarch64.deb`.

### Direct binary download

Raw executables on each GitHub Release: `velta-linux-x86_64`,
`velta-macos-arm64`, `velta-windows-x86_64.exe`, `velta-android-arm64` (and
`velta-graphics-*` variants). `SHA256SUMS.txt` is signed with minisign (Ed25519);
its detached signature is `SHA256SUMS.txt.minisig`. `velta update` upgrades an
existing install in place from newer `cli-v*` releases and refuses releases
without a valid signature.

To verify a manual download, fetch `SHA256SUMS.txt` and
`SHA256SUMS.txt.minisig` from the same release and run:

```sh
minisign -Vm SHA256SUMS.txt -P RWRoYwFcm2hzck0fHeuT0bl86VBKwoQi2venmAskcI14w9SVJw0Ya2pM
sha256sum -c --ignore-missing SHA256SUMS.txt   # macOS: shasum -a 256 -c --ignore-missing
```

`minisign` prints `Trusted comment: Velta CLI <tag> SHA256SUMS.txt` — check that
`<tag>` is the release tag you intended to download.

## Build

```sh
# Default: no terminal-graphics code of its own.
cargo build --release --manifest-path packages/velta-cli/Cargo.toml

# With inline image previews (ratatui-image: Kitty / Sixel / iTerm2, half-block fallback).
cargo build --release --manifest-path packages/velta-cli/Cargo.toml --features graphics
```

On Linux the OS keyring backend needs `libdbus-1-dev` and a working `pkg-config`.

### Android arm64 (Termux)

The crate builds for `aarch64-linux-android` with NDK r27c (API 24), with and
without `graphics`; `keyring` is not built on Android. `.github/workflows/velta-cli.yml`
uploads release test binaries for Linux x86_64, macOS arm64, Windows x86_64 and
Android arm64 as `velta-cli-<platform>` artifacts, each with `velta`,
`velta-graphics` and `SHA256SUMS.txt`.

In Termux, keep the binary in the Termux home (shared storage is mounted
`noexec`), then for example:

```sh
chmod +x velta
./velta --data-dir ~/velta-profile create --auto
./velta --data-dir ~/velta-profile accounts
./velta --data-dir ~/velta-profile tui
```

There is no OS keyring on Android, so an encrypted profile reads its
database key from the per-user key file (`~/.config/velta/db.key`, mode
`0600`) when that exists, or asks for it with the masked prompt, or reads it
from a file with `--db-key-file <path>` or from stdin with `--db-key-stdin`.
Without `--data-dir` the CLI uses its own default data dir
(`$XDG_DATA_HOME/org.velta.cli` or `~/.local/share/org.velta.cli`).

## Graphics: compile time and runtime

- **Compile time:** the `graphics` feature is **off by default**. Without it the
  crate adds no image decoder and no `ratatui-image`; image messages show a
  sanitized placeholder such as `[image: photo.jpg, 120 KB]`. (The core itself
  links the `image` crate for its own purposes either way.)
- **Runtime:** in a `--features graphics` build, `--no-graphics` turns previews
  off for that run. In a default build `--no-graphics` is accepted and has no
  effect.

## Usage

```
velta [--data-dir PATH | --desktop-profile] [--account ID] [--db-key-stdin | --db-key-file PATH] [--json] [--no-graphics] [--no-prompt] [--no-update-check] <command>

  accounts                 list accounts
  chats                    list chats
  messages <chat-id> [--limit N]
  send <chat-id> <text...> [--file PATH] [--timeout SECONDS]
                           send text, or a file/image with --file (text becomes the caption)
  watch                    stream core events as NDJSON until Ctrl+C
  qr [chat-id]             invite / verify QR as Unicode half-blocks
  create --auto | --relay HOST_OR_LINK | --relay-stdin [--name NAME]
                           create a new account (--relay-stdin reads link from stdin)
  receive [--name NAME] [--no-lan]
                           receive a profile from another Velta device
  tui [--layout auto|split|single]
                           interactive UI (two panes, or one pane on narrow terminals)
  update [--check] [-y] [--prerelease] [--version TAG] [--force] [--rollback]
                           check for or install a newer Velta CLI release
```

By default the CLI uses its **own** profile, separate from the Velta desktop
app: `~/.local/share/org.velta.cli` on Linux (`$XDG_DATA_HOME/org.velta.cli` if
set), `~/Library/Application Support/org.velta.cli` on macOS, and
`%LOCALAPPDATA%\org.velta.cli` on Windows. Bare `velta` commands never open or
modify the desktop app's profile.

To use the desktop app's profile instead, pass `--desktop-profile` explicitly
(or `--data-dir <path>` pointing at its data dir or accounts root — the two
flags conflict). `--data-dir` may also point straight at an accounts root; the
shallow and legacy nested layouts are both recognised. Even with
`--desktop-profile` or `--data-dir`, the CLI refuses to open a profile while
the desktop app or another `velta` holds `accounts.lock` (quit the desktop app
first).

`send` waits until the relay has accepted the message, at most `--timeout`
seconds (default 60). It prints `sent message N` and exits 0 only then. If the
message failed or is still queued it exits 1. A queued message stays in the
profile and goes out the next time Velta is online with it, so do not send it
again. With `--json`, `state` is `delivered`, `failed` or `queued`.

### Creating an account

`create` adds an account to the profile and configures it. `--auto` lets the
core pick a relay: it probes its public relay pool in parallel and uses the
fastest one that answers (`init_transports`). `--relay` uses one relay instead
and accepts a domain (`nine.testrun.org`), an `https://` URL, or a full
`dcaccount:` or `dclogin:` link. `--relay-stdin` reads that link from the first
line of stdin instead of argv, keeping a `dclogin:` password out of shell
history and process lists (cannot be combined with `--db-key-stdin`, which
also reads stdin). Exactly one of `--auto`, `--relay`, and `--relay-stdin` is
required. `--name` sets the display name. On the TUI welcome screen a typed
`dclogin:` link's query part is masked while you type.

```sh
# Desktop: the new database key is generated and kept in the OS keyring.
velta create --auto --name "Alice"
velta create --relay nine.testrun.org
velta --json create --relay dcaccount:https://nine.testrun.org/new
# Pass a dclogin: link without putting its password on argv:
velta create --relay-stdin < ~/relay-link.txt

# Termux or another system without an OS keyring: choose or generate the key.
./velta --data-dir ~/velta-profile create --auto
# or supply it yourself (64 hex characters):
head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' > ~/velta-profile.key
./velta --data-dir ~/velta-profile --db-key-stdin create --relay nine.testrun.org < ~/velta-profile.key
```

On success it prints the account id, address, display name and relay, or a JSON
object with `id`, `addr`, `name` and `relay` when `--json` is given. If
configuring fails or you press Ctrl+C, the unfinished account is removed again.

A profile that does not exist yet (`--data-dir` with no `accounts.toml`) is
created as Velta-encrypted storage, like the desktop app. `create`, `receive`
and `tui` may open such a directory; its database key is chosen before anything
is created:

- `--db-key-stdin`: the key from stdin.
- `--db-key-file <path>`: the key from that file (for example a systemd
  credential or a Docker secret).
- Otherwise, if the OS keyring works: a key already stored under the profile's
  keyring service is reused, or a new key is generated and saved there
  (`chat.velta.dbkey.org.velta.cli` for CLI profiles; the desktop app's service
  `chat.velta.dbkey.org.velta` under `--desktop-profile`).
- Otherwise, if the per-user key file already exists (and this is not
  `--desktop-profile`): its key is reused, never replaced, and a note says so.
- Otherwise, on a terminal: a masked prompt asks for a 64-hex key. Pressing
  Enter generates one. Unless this is `--desktop-profile`, the CLI then offers
  to save the key to the per-user key file
  (`Save this key to ~/.config/velta/db.key (mode 0600, unencrypted on disk)? [y/N]:`,
  default no — bare Enter never saves an unencrypted key). If it is saved, the
  CLI confirms it; if not (bare Enter, answered `n`, or saving failed), a
  generated key is shown once and the CLI waits for Enter
  before the TUI starts, so it can be saved elsewhere.
- Otherwise (`--no-prompt` or no terminal): the command stops with an error
  that explains how to pass a key.

Other commands still refuse a missing profile.

## Updates

Velta CLI releases are published on their own schedule, independent of the
desktop app, as GitHub Releases tagged `cli-vMAJOR.MINOR.PATCH` (pre-releases
add a suffix, e.g. `cli-v0.2.0-preview.1`). Pushing such a tag runs
`.github/workflows/velta-cli.yml`, which publishes these assets plus a combined
`SHA256SUMS.txt` and its minisign signature `SHA256SUMS.txt.minisig`:

```
velta-linux-x86_64        velta-graphics-linux-x86_64
velta-macos-arm64         velta-graphics-macos-arm64
velta-windows-x86_64.exe  velta-graphics-windows-x86_64.exe
velta-android-arm64       velta-graphics-android-arm64
```

The tag version should match the `version` in `packages/velta-cli/Cargo.toml`.
The publish step pins both release flags to the tag class — a dash after
`cli-v` publishes as a pre-release, a plain tag as stable — and always passes
`--latest=false`, so CLI releases never claim the repository-wide "Latest"
badge (desktop `v*` releases keep it). It re-asserts both flags on re-upload
and fails the run if the published `prerelease` state drifts from the tag
class; `velta update` scans stable releases only, so a stable release flagged
prerelease would blind it (that is how `cli-v1.0.1` went dark — see issue
#960).

- **Checking.** Plain CLI commands look at a cached check at most once a day.
  When the cache is older, a detached background process refreshes it, so the
  command itself never waits for the network and network errors stay silent.
  The refresh reads a tiny `versions.txt` first — a rolling asset on the
  `cli-latest` release, rewritten by the publish workflow after every
  `cli-v*` release, naming the current `stable=` and `preview=` tags — and
  only pages the GitHub releases API when that file is missing or unusable.
  If the cache shows a newer stable release, an interactive terminal gets one
  line on stderr after the command:
  `Update available: 0.2.0 (current 0.1.0). Run 'velta update'.`
  No check or notice happens with `--json`, when stderr is not a terminal,
  with `--no-update-check`, or with `VELTA_NO_UPDATE_CHECK=1` (`true`, `yes`
  and `on` also count).
- **Cache.** `~/.cache/velta-cli/update-check.json` on Linux and Termux
  (`$XDG_CACHE_HOME`), `~/Library/Caches/velta-cli/` on macOS,
  `%LOCALAPPDATA%\velta-cli\` on Windows. With `--data-dir PATH` it is
  `PATH/velta-cli-update-check.json`. When no user cache directory is set
  (for example `HOME` and `XDG_CACHE_HOME` both unset on Linux), no cache
  file is read or written and no background refresh runs; it never falls
  back to a shared temp directory.
- **`velta update --check`** asks GitHub now, bypassing the cache, and prints
  the current and latest version (JSON with `--json`). It exits 0 whether or
  not an update is available.
- **`velta update`** asks for confirmation (`--yes`/`-y` skips it; without a
  terminal `--yes` is required), downloads `SHA256SUMS.txt` and
  `SHA256SUMS.txt.minisig`, verifies the prehashed Ed25519 minisign signature
  against `SUMS_PUBLIC_KEY` compiled into the binary, and only then downloads
  the asset for this platform and build (`velta` or `velta-graphics`), checks
  its SHA-256 against the signed sums, and replaces the running executable.
  The new file is written next to it and renamed into place (mode `0755`); on
  Windows the running `.exe` is first renamed to `<name>.old`, which is removed
  on the next start. `--prerelease` also considers pre-releases, and `--version
  cli-vX.Y.Z` installs that exact release, older ones included (as long as it
  is signed).
- **Previous version.** Each update (including one started from the TUI)
  saves the binary it replaces as `<name>.prev` next to the executable, keeping
  only one previous copy. The backup is staged first and moved to `<name>.prev`
  only after the swap succeeds, so a failed swap leaves the old `<name>.prev`
  intact. If saving `.prev` itself fails after the new binary is already
  installed, update warns on stderr and still returns success (leaving the
  older `.prev` in place — a later `--rollback` would then step back to that
  older version, #1226). **`velta update --rollback`** puts that copy back,
  offline, and saves the binary it replaced, so running it again undoes the
  rollback. Rollback restores the local `.prev` file and does not re-check
  signatures or use the network. Without a saved copy it fails with `no previous
  version saved`.
- A binary under Homebrew (`/opt/homebrew/`, `Cellar/`) or in a system
  directory (`/usr/bin/`, `/usr/lib/`, Termux's `$PREFIX/bin/`, ...) is not
  replaced; `velta update` says to use the package manager instead. `--force`
  overrides that.
- `velta update` does not open the profile and never asks for the database key.

The download is checked against the signed `SHA256SUMS.txt` of the release:
HTTPS and SHA-256 alone only catch corrupted downloads, whereas a swapped
binary plus a forged `SHA256SUMS.txt` fails the minisign signature check and
nothing is installed. Verification uses `minisign-verify` (`=0.3.0`, pinned like Tauri: prehashed `ED`
signatures only; legacy `Ed` signatures and wrong key IDs are refused) over the
exact bytes of `SHA256SUMS.txt` before the sums are parsed or the binary is
downloaded. The signature's authenticated trusted comment must also equal
`Velta CLI <release-tag> SHA256SUMS.txt`, so signed sums and binary from one
release cannot be replayed onto a different tag to force a downgrade. Unsigned releases — including pre-signing `cli-v*` releases that
have no `SHA256SUMS.txt.minisig` — are refused by `velta update`, so an older
unsigned release can no longer be installed with `--version` (download it
manually if ever needed). The rolling `versions.txt` on `cli-latest` is
unsigned, but it only selects a tag: that tag's signed sums are still verified,
and non-explicit updates never downgrade (`version > current` is required).

### Release signing key (maintainers)

- **Public key:** `SUMS_PUBLIC_KEY` in `packages/velta-cli/src/update.rs`
  (base64 Ed25519 key `RWRoYwFcm2hzck0fHeuT0bl86VBKwoQi2venmAskcI14w9SVJw0Ya2pM`).
  Keep this value and the README manual-verification command in sync.
- **Private key:** GitHub Actions environment secret `CLI_MINISIGN_SECRET_KEY`
  on environment `cli-release` of `pbuzdin/velta`. The environment has a custom
  deployment tag policy allowing only tags matching `cli-v*` (no branches), and
  only `publish` references it. The key file is an **unencrypted** minisign 0.12
  Ed25519 secret key (`minisign -G -W`, so CI never needs an interactive password).
  Keep an offline backup (for example a password-manager secure note): GitHub
  secrets are write-only and cannot be read back.
- **Publish gates:** CI signs with checksum-pinned `minisign` 0.12 (never 2.x,
  whose default SLH-DSA keys are unsupported by `minisign-verify`). Before
  signing it derives the public key (`minisign -R`) and fails if it differs from
  `SUMS_PUBLIC_KEY` in `update.rs`; after signing it runs `minisign -V -H -Q` and
  checks the exact tag-bound trusted comment before `Create GitHub Release`
  uploads `out/*`. An empty or mismatched secret fails
  the job before any release upload, and `Update cli-latest versions.txt` only
  runs afterwards — so channel pointers never move to an unsigned release.
- **Channel pointer race guard (#1142):** tag publishes share one
  non-cancelling concurrency queue, seed missing `versions.txt` channels from
  published releases and retry transient `versions.txt` upload failures.
- **Key rotation is breaking.** Installed binaries trust only the compiled
  `SUMS_PUBLIC_KEY`; rotating to a new keypair makes existing installs reject
  releases signed by the new key. Keep the key backed up and do not rotate
  without a transition plan (or a documented manual reinstall step).
- **Scope.** Signing stops forged/swapped release assets and leaked
  release-upload tokens. A leaked token with full repository push + workflow
  rights could still push a `cli-v*` tag pointing at a modified `velta-cli.yml`
  (environment tag policies check the ref name, not commit content). See
  `docs/agents/release-ci.md` for that boundary and the tag-ruleset hardening.

### TUI keys

| Key | Action |
| --- | --- |
| `j`/`k`, Up/Down | select chat in chat list, or select a message row (highlighted with the selected-row surface) in message pane |
| `Tab`, `h`/`l`, Left/Right | switch pane |
| `i`, `Enter` | compose; `Enter` sends, `Esc` cancels |
| `g`/`G`, Home/End | jump to top / bottom |
| `Ctrl+Up`, `PgUp` | load and scroll older messages (history paging; `j`/`k` only moves the selected row) |
| `Ctrl+Down` | scroll back to newer messages |
| `p` | preview the newest image in the open chat (placeholder without graphics); any key closes it |
| `r`, `R`, `Ctrl+R` | in message pane: attach selected message as a reply and focus composer; `Esc` cancels the reply first |
| `@` + text | in composer: mention member autocomplete (`Tab`/`Enter` insert, `Esc` closes) |
| `P` | receive a profile from another device (outside the composer); `Esc` goes back (`R` on the welcome screen also opens receive) |
| `n` | open composer pre-filled with `/new ` to start a chat (draft-safe; respects read-only chats, works with zero chats) |
| `I` | show invite QR for the current chat (`Esc`/`Enter`/`q` or click closes) |
| `/` | command menu autocomplete (in composer when text starts with `/`) |
| `L` | cycle the layout: `auto` -> `single` -> `split` -> `auto` |
| `U` | open the update dialog when the status bar shows `↑ <version> [U]` |
| `?` | show the help overlay; any key closes it |
| `Esc`, `b` | single-pane layout: from the message history, back to the chat list |
| `q`, `Ctrl+C` | quit and restore the terminal |

The TUI checks for updates in the background at startup (same cache and
opt-outs as the CLI, and skipped entirely when no cache directory is set) and
shows a quiet `↑ 0.2.0 [U]` badge in the status bar
when a newer release exists. `U` opens a dialog with the current and latest
version, the release URL and the release notes (`j`/`k` scroll). `Enter` or `i`
installs it with the same minisign signature and SHA-256 checks, showing
download, verification and install progress (refused unless the target version is newer than the running
one); afterwards the TUI restarts into the new binary (on Windows
it asks you to start `velta` again). `d` dismisses that version, so the badge
stays hidden until a newer one is released. `Esc` or `q` closes the dialog.

#### Layout and portrait phones

`velta tui --layout auto|split|single` chooses the pane layout (default `auto`):

- `auto`: one pane at a time below 80 columns (portrait phones in Termux,
  narrow tmux splits), and the usual 30% / 70% split from 80 columns up. The
  layout follows the terminal width, so resizing or rotating switches it.
- `split`: always the two-pane split, as before.
- `single`: always one pane, even on a wide terminal.

`L` (Shift+L, outside the composer) cycles `auto` -> `single` -> `split` and
shows the new layout in the status bar.

In the single-pane layout:

- The chat list fills the width, with no composer row. `Enter` opens the
  selected chat and shows its message history; `l` or Right does the same.
- The open chat shows its message history full width with the composer below
  it. The pane title shows the chat name and `Esc: chats`.
- `i` starts writing. In the composer, `Esc` goes back to the message history
  (as in the split layout), and `Enter` sends and returns to the history.
- From the message history, `Esc` or `b` goes back to the chat list. `h` or
  Left also returns to the list, and `Tab` switches between the list and the
  open chat.

Below 80 columns the status bar shows short hints for the current view, for
example `↑↓ select  Enter open  ? help  q quit` on the chat list and
`Esc chats  i write  ↑↓ scroll  ? help` in a chat in the single-pane layout.
The `?` help overlay sizes itself to the terminal and wraps its text. Below 20
columns or 8 rows the TUI shows `Terminal too small` instead of the panes.

Read-only chats (device messages, channels you cannot post in, contact
requests, per core `can_send`) are marked `[ro]` in the chat list and
`(read-only)` in the open chat title. They open for reading, but `i`/`Enter` do
not open the composer and show `read-only chat — cannot send here`.

The bottom of the TUI always shows two lines: the status line (last action or
error) above a permanent hotkey bar for the focused pane (`?` opens full help).

`@` mentions follow the same format as Velta's other clients (`@Name (CODE) ` when
a key fingerprint is known, `@Name ` otherwise — `docs/mentions.md`). Typing `@`
at a word boundary in a group opens suggestions above the composer: bare `@`
lists everyone only in groups of up to 10 other members, larger groups list
matches from `@` + one character. Up/Down choose, `Enter`/`Tab` insert, `Esc`
closes until the next edit.

### `/` command menu

Typing `/` at the start of the composer opens local TUI commands above the
composer, filtered by the first token. `↑`/`↓` choose, `Tab` or `Enter` inserts
`/cmd ` (never auto-runs); once a space is typed the menu closes and `Enter`
executes a recognized local command:

- `/new <address-or-invite> [name]` — start a 1:1 chat by address, or paste an invite link (`https://…` / `OPENPGP4FPR:…`) to join with securejoin keys right away (`n` prefills `/new `). A brand-new bare address has no key yet, so its chat starts read-only until you share your invite QR (`I`) or use their invite link.
- `/group <name>` — create a group chat and open it.
- `/add <email>` — add a member to the open group. Core only allows adding **key-contacts** (contacts whose encryption key is already known); for a friend not yet in key contacts, share the group invite QR (`I` / `/invite`) so they join via securejoin.
- `/invite` (`I` outside composer) — show invite QR (and invite text) for the current chat, or your own invite QR when no chat is selected. QR and link use Velta's `https://velta.cc/join/?…` form (also used by `velta qr`).
- `/join <invite link or QR>` — join an invite via `join_securejoin` and open it; accepts `https://velta.cc/join/?…`, `https://i.delta.chat/#…`, and `OPENPGP4FPR:…`.
- `/receive` — receive a profile from a phone (`P` outside composer too).
- `/help` (`?`) — help overlay; `/welcome` (`/about`) — version and features card.
- `/say <text>` — send literal text starting with `/` if a bot command collides with a local one.
- `/attach <path> [caption]` — send a file or image from the open chat (quote paths with spaces; `~/` expands to your home directory).

If the chat `/new` or `/join` opens is archived, it is moved back to the chat list
(the TUI has no archive view; the change syncs to your other devices).
`/new`, `/group` and `/join` work even when no chat is selected (a fresh profile's
first chats); only `/say`, `/attach` and `/add` need an open chat. A command that fails keeps
the typed command in the composer so you can fix it instead of re-pasting.

Unknown `/...` tokens (`/start`, `/giphy cats`, etc.) are sent as ordinary message
text, so bot commands keep working. The chat list pane is titled `Velta · Chats` (`Chats` on very narrow split panes),
the terminal window title is set to `Velta CLI` while TUI runs (PowerShell resets
its own title after TUI exits), and the welcome screen shows the Velta CLI version.

Mouse is on by default in the chat view: click a chat to select it (click it again
to focus messages), click the timeline or composer to focus them, and scroll with
the wheel. Pass `--no-mouse` to disable mouse reporting. While mouse reporting is
on, hold **Shift** while dragging to select and copy terminal text normally.
Colors follow the dark `velta.cc/design` tokens (`#0f0f14` background, `#f2f2f5`
text, `#5aa2e6` accent for focused borders, `#2b5278` selected rows, `#8b8b96` dim
hints) — no pure black or white; QR codes use `#f2f2f5` on `#0b0b10` to stay
high-contrast and scannable.

Pasted text goes into the composer as text, line breaks included; it never sends
and never runs as commands, and outside the composer it is ignored. This needs a
terminal with bracketed paste and does not work on Windows, where a paste still
arrives as key presses.

When the profile has no configured account, `velta tui` shows a welcome screen
instead of failing. Choose **Autopick fastest relay** or **Enter relay domain** (a
domain, `https://` URL, or `dcaccount:`/`dclogin:` link; a `dclogin:` query
string is masked on screen), optionally type a
display name, and press Enter. Progress is shown while the account is created;
Esc or Ctrl+C cancels, and a failed attempt leaves no unfinished account. When
the account is ready the chat view opens on it. `R` on the welcome screen
receives a profile from another device instead; `Esc` there comes back to the
welcome screen.

The loop sleeps on terminal input and core events, so idle CPU stays near zero.
Only events that change the chat list or the open timeline cause a reload, and
reloads happen at most every 250 ms. Keyboard input is handled before queued core
events, and taking events off the queue is capped at 20 ms per pass, so typing
stays responsive during a large sync. A message sent from the composer shows
`queued, not sent yet` until the relay accepts it.
If the chat you are writing to disappears from the list (deleted or archived on
another device), the composer closes and typed keys are ignored until `Esc` or a
click. The draft is kept with that chat and is shown again if the chat returns.
A panic hook restores the terminal.

## Security

- **Database key.** The key is never read from a command-line argument or from
  the environment. Sources, in order: `--db-key-stdin` (first line of stdin),
  `--db-key-file <path>` (the key in that file; an unreadable file or a key
  that does not open the profile is an error, never a silent fallback),
  the OS keyring (CLI service `chat.velta.dbkey.org.velta.cli` first, then the
  desktop entries `chat.velta.dbkey.org.velta` and `chat.velta.dbkey`, each
  verified against every encrypted database before use; with
  `--desktop-profile` only the desktop entries are checked), the per-user key
  file (not with `--desktop-profile`), then a masked prompt (disable with
  `--no-prompt`). A key entered at that prompt is offered for saving to the
  per-user key file too, unless one already exists or `--desktop-profile`
  is used, so an existing headless profile only has to be unlocked once.
- **Per-user key file.** When no OS keyring is available (SSH, a VPS, Docker,
  Termux, a minimal Linux without Secret Service), the key can live in
  `$XDG_CONFIG_HOME/velta/db.key` or `~/.config/velta/db.key`
  (`~/Library/Application Support/velta/db.key` on macOS,
  `%APPDATA%\velta\db.key` on Windows). It is kept outside the data dir, so
  copying or backing up a profile does not bundle the key with its databases.
  The directory is created with mode `0700` and the file with mode `0600`; an
  existing key file is never overwritten. When opening a profile, the CLI
  uses this file only if it is a regular file, not a symlink, and not
  accessible by group or others; otherwise it warns on stderr (with the
  `chmod 600` to run) and asks for the key instead. If the file holds the key
  of a different profile, the CLI falls through to the prompt (and does not
  offer to overwrite it). On Windows the `0600`/`0700` modes do not apply; the
  file is protected by the user ACL on `%APPDATA%`. The file is
  not encrypted: it protects the databases about as well as an unencrypted
  SSH private key, which is fine on a single-user machine or one with full-disk
  encryption, and weak against theft of the raw disk or a backup. Key buffers are zeroized. An inherited
  `VELTA_DB_KEY` is removed; the CLI hands the key to core in memory via
  `set_velta_db_key` (#178) and never sets it in its process environment, so
  it is absent from `/proc/<pid>/environ` and inherited child environments. Profiles locked with an app-lock PIN keep
  the key in a PIN wrap rather than the keyring; pass the key with
  `--db-key-stdin` for those. When the TUI restarts after an update, a key that
  came from `--db-key-stdin` is handed over through a pipe on the new process's
  stdin, never through its environment, its arguments or a file.
- **Terminal sanitizing.** Every chat title, sender name, preview, message body
  and file name is passed through `sanitize_terminal_text`, which removes ANSI
  CSI / OSC / DCS / APC / PM / SOS sequences (including OSC 52 clipboard writes),
  other escape sequences, C0/C1 controls, and Unicode bidi overrides and
  isolates.
- **Profile lock.** Before opening, the CLI probes the core's `accounts.lock`
  and exits with a clear message if the desktop app or another `velta` holds it.
  The probe releases the lock immediately so the core can take it.
- **Interrupted upgrade.** If the app's one-time database encryption stopped
  half-way, the CLI changes nothing and asks you to start the app once, which
  finishes or rolls back the upgrade.
- **Profile transfer.** The LAN beacon carries only the CLI's ephemeral key,
  its addresses and a device name, never a secret. The phone connects over
  QUIC with mutual TLS, and both devices show a 6-digit code derived from both
  keys and one fresh nonce from each side. The phone commits to a hash of its
  nonce before the CLI sends its own, so nobody relaying between the two can
  pick a nonce for that connection. A device on the LAN could still try again
  on new connections, dropping each one whose code does not match, so the CLI
  stops LAN receive and warns you after 3 handshakes that ended without the
  other device finishing; the QR code keeps working. The CLI hands over the QR accept code only
  after the code was confirmed on both devices, and drops the waiting account
  when the transfer is cancelled or fails.
- **Images (`graphics`).** Decoding is pure Rust, in memory, with no temp files:
  at most 16 MiB per file, 4096x4096 pixels, and a 128 MiB decoder allocation
  cap. Previews are never automatic; they only appear after `p`, so contact
  requests never show images unasked.

## Tests

```sh
cargo test --manifest-path packages/velta-cli/Cargo.toml --no-default-features
cargo test --manifest-path packages/velta-cli/Cargo.toml --features graphics
# The LAN tap handshake crate, shared with the desktop app and KMP.
cargo test --manifest-path packages/velta-cli/Cargo.toml -p velta-transfer
```

## Transferring a profile from your phone

Run `velta receive`, or press `P` inside `velta tui` (on its welcome screen `R` also opens it):

```sh
velta --data-dir ~/velta-profile receive
```

Two ways to transfer on the same Wi-Fi network:
- **Scan QR code**: open Velta on the sending phone or desktop, go to the QR screen → **Scan**, scan the terminal QR (`DCACCEPT1:…`), and confirm. In `velta tui` a QR never wraps mid-code: if it does not fit the pane, the overlay shows the required size and the LAN device name instead, and redraws as soon as the terminal is enlarged.
- **LAN tap + 6-digit confirmation PIN** (same Wi-Fi; Tauri needs **1.5.17+** — not in 1.5.16): keep `velta receive` running on the computer first. Only while LAN beacons are active does line 2 show the Nearby devices menu hint at startup (if it prints `LAN discovery is disabled.`, LAN tap cannot work — fix network/firewall first; `--name NAME` sets the device name the other device sees). Then on the sender:
  - Tauri (1.5.17+ phone or desktop): drawer → **Profile management…** (also under **Profiles ▾**) → **Second device** tab.
  - Kotlin (KMP) phone: drawer → **Add as a second device…**.

  Tap the computer's name (**Tap to send**), verify the 6-digit code that appears on both screens and confirm on both. The sender stays signed in. On KMP the **Nearby devices on this Wi-Fi** list is still hidden while empty (give discovery a few seconds, or switch tabs and back to restart a failed scan). On **master after 1.5.17** (PR #1005, unreleased in 1.5.17 builds), Tauri instead shows an always-visible **Send to a nearby device with a 6-digit code** section with a live hint and **Rescan** button (scan polling recovers from initial failures), and keeps the 6-digit code visible inside a persistent status card through confirmation and sending; Done closes with an explicit **Done** button and errors offer **Try again** (1.5.17's Tauri hid the Nearby box while empty and replaced the code with a "Waiting…" card). The LAN handshake is the shared `velta-transfer` crate (SAS nonce commit-reveal; backup accept code released only after codes match), and the profile lands in Velta-encrypted storage on the CLI. Use `velta receive --no-lan` to accept QR only.
