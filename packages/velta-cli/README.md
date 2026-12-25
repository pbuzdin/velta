# velta-cli

A minimal, secure command-line and terminal UI for Velta (#928). It links the
vendored Delta Chat core (`deltachat`) in-process together with
`packages/db-key-core`, so there is no sidecar, no JSON-RPC hop and no quilt
patch: `core/` is untouched.

The binary is called `velta`.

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

There is no OS keyring on Android, so an encrypted profile asks for its
database key with the masked prompt, or reads it from stdin with
`--db-key-stdin`. Without `--data-dir` the CLI looks in
`$XDG_DATA_HOME/org.velta` or `~/.local/share/org.velta`.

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
velta [--data-dir PATH] [--account ID] [--db-key-stdin] [--json] [--no-graphics] [--no-prompt] [--no-update-check] <command>

  accounts                 list accounts
  chats                    list chats
  messages <chat-id> [--limit N]
  send <chat-id> <text...> [--timeout SECONDS]
  watch                    stream core events as NDJSON until Ctrl+C
  qr [chat-id]             invite / verify QR as Unicode half-blocks
  create --auto | --relay HOST_OR_LINK [--name NAME]
                           create a new account
  tui                      interactive two-pane UI
  update [--check] [-y] [--prerelease] [--version TAG] [--force]
                           check for or install a newer Velta CLI release
```

`--data-dir` defaults to the desktop app's data dir (`~/.local/share/org.velta`
on Linux, `~/Library/Application Support/org.velta` on macOS,
`%LOCALAPPDATA%\org.velta` on Windows). It may also point straight at the
accounts root; the shallow and legacy nested layouts are both recognised.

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
`dcaccount:` or `dclogin:` link. Exactly one of `--auto` and `--relay` is
required. `--name` sets the display name.

```sh
# Desktop: the new database key is generated and kept in the OS keyring.
velta create --auto --name "Alice"
velta create --relay nine.testrun.org
velta --json create --relay dcaccount:https://nine.testrun.org/new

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
created as Velta-encrypted storage, like the desktop app. Its database key is
chosen before anything is created:

- `--db-key-stdin`: the key from stdin.
- Otherwise, if the OS keyring works: the key already stored there is reused,
  or a new key is generated and saved in the keyring.
- Otherwise, on a terminal: a masked prompt asks for a 64-hex key. Pressing
  Enter generates one and shows it once; save it, because it is not stored
  anywhere and is needed every time the profile is opened.
- Otherwise (`--no-prompt` or no terminal): `create` stops with an error that
  explains how to pass a key.

Other commands still refuse a missing profile.

## Updates

Velta CLI releases are published on their own schedule, independent of the
desktop app, as GitHub Releases tagged `cli-vMAJOR.MINOR.PATCH` (pre-releases
add a suffix, e.g. `cli-v0.2.0-preview.1`). Pushing such a tag runs
`.github/workflows/velta-cli.yml`, which publishes these assets plus a combined
`SHA256SUMS.txt`:

```
velta-linux-x86_64        velta-graphics-linux-x86_64
velta-macos-arm64         velta-graphics-macos-arm64
velta-windows-x86_64.exe  velta-graphics-windows-x86_64.exe
velta-android-arm64       velta-graphics-android-arm64
```

The tag version should match the `version` in `packages/velta-cli/Cargo.toml`.

- **Checking.** Plain CLI commands look at a cached check at most once a day.
  When the cache is older, a detached background process refreshes it, so the
  command itself never waits for the network and network errors stay silent.
  If the cache shows a newer stable release, an interactive terminal gets one
  line on stderr after the command:
  `Update available: 0.2.0 (current 0.1.0). Run 'velta update'.`
  No check or notice happens with `--json`, when stderr is not a terminal,
  with `--no-update-check`, or with `VELTA_NO_UPDATE_CHECK=1` (`true`, `yes`
  and `on` also count).
- **Cache.** `~/.cache/velta-cli/update-check.json` on Linux and Termux
  (`$XDG_CACHE_HOME`), `~/Library/Caches/velta-cli/` on macOS,
  `%LOCALAPPDATA%\velta-cli\` on Windows. With `--data-dir PATH` it is
  `PATH/velta-cli-update-check.json`.
- **`velta update --check`** asks GitHub now, bypassing the cache, and prints
  the current and latest version (JSON with `--json`). It exits 0 whether or
  not an update is available.
- **`velta update`** asks for confirmation (`--yes`/`-y` skips it; without a
  terminal `--yes` is required), downloads `SHA256SUMS.txt` and the asset for
  this platform and build (`velta` or `velta-graphics`), checks the SHA-256,
  and only then replaces the running executable. The new file is written next
  to it and renamed into place (mode `0755`); on Windows the running `.exe` is
  first renamed to `<name>.old`, which is removed on the next start.
  `--prerelease` also considers pre-releases, and `--version cli-vX.Y.Z`
  installs that exact release, older ones included.
- A binary under Homebrew (`/opt/homebrew/`, `Cellar/`) or in a system
  directory (`/usr/bin/`, `/usr/lib/`, ...) is not replaced; `velta update`
  says to use the package manager instead. `--force` overrides that.
- `velta update` does not open the profile and never asks for the database key.

The download is checked against the `SHA256SUMS.txt` of the same release, which
catches corrupted or incomplete downloads. Release assets are not signed yet.

### TUI keys

| Key | Action |
| --- | --- |
| `j`/`k`, Up/Down | move in the focused pane (chat list or timeline) |
| `Tab`, `h`/`l`, Left/Right | switch pane |
| `i`, `Enter` | compose; `Enter` sends, `Esc` cancels |
| `g`/`G`, Home/End | jump to top / bottom |
| `PgUp` | load older messages |
| `p` | preview the newest image in the open chat (placeholder without graphics); any key closes it |
| `?` | show the key help; any key closes it |
| `U` | open the update dialog when the status bar shows `↑ <version> [U]` |
| `q`, `Ctrl+C` | quit and restore the terminal |

The TUI checks for updates in the background at startup (same cache and
opt-outs as the CLI) and shows a quiet `↑ 0.2.0 [U]` badge in the status bar
when a newer release exists. `U` opens a dialog with the current and latest
version, the release URL and the release notes (`j`/`k` scroll). `Enter` or `i`
installs it with the same SHA-256 check, showing download, verification and
install progress; afterwards the TUI restarts into the new binary (on Windows
it asks you to start `velta` again). `d` dismisses that version, so the badge
stays hidden until a newer one is released. `Esc` or `q` closes the dialog.

Pasted text goes into the composer as text, line breaks included; it never sends
and never runs as commands, and outside the composer it is ignored. This needs a
terminal with bracketed paste and does not work on Windows, where a paste still
arrives as key presses.

When the profile has no configured account, `velta tui` shows a welcome screen
instead of failing. Choose **Autopick fastest relay** or **Custom relay** (a
domain, `https://` URL, or `dcaccount:`/`dclogin:` link), optionally type a
display name, and press Enter. Progress is shown while the account is created;
Esc or Ctrl+C cancels, and a failed attempt leaves no unfinished account. When
the account is ready the chat view opens on it.

The loop sleeps on terminal input and core events, so idle CPU stays near zero.
Only events that change the chat list or the open timeline cause a reload, and
reloads happen at most every 250 ms. Keyboard input is handled before queued core
events, and taking events off the queue is capped at 20 ms per pass, so typing
stays responsive during a large sync. A message sent from the composer shows
`queued, not sent yet` until the relay accepts it.
A panic hook restores the terminal.

## Security

- **Database key.** The key is never read from a command-line argument or from
  the environment. Sources, in order: `--db-key-stdin` (first line of stdin),
  the OS keyring entry the desktop app uses, then a masked prompt (disable with
  `--no-prompt`). Key buffers are zeroized. An inherited `VELTA_DB_KEY` is
  dropped; the CLI sets it inside its own process only after it has the key,
  because that is the only way the core takes it (#178), and before the async
  runtime starts. Profiles locked with an app-lock PIN keep the key in a PIN
  wrap rather than the keyring; pass the key with `--db-key-stdin` for those.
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
- **Images (`graphics`).** Decoding is pure Rust, in memory, with no temp files:
  at most 16 MiB per file, 4096x4096 pixels, and a 128 MiB decoder allocation
  cap. Previews are never automatic; they only appear after `p`, so contact
  requests never show images unasked.

## Tests

```sh
cargo test --manifest-path packages/velta-cli/Cargo.toml --no-default-features
cargo test --manifest-path packages/velta-cli/Cargo.toml --features graphics
```
