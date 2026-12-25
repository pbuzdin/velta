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
velta [--data-dir PATH] [--account ID] [--db-key-stdin] [--json] [--no-graphics] [--no-prompt] <command>

  accounts                 list accounts
  chats                    list chats
  messages <chat-id> [--limit N]
  send <chat-id> <text...> [--timeout SECONDS]
  watch                    stream core events as NDJSON until Ctrl+C
  qr [chat-id]             invite / verify QR as Unicode half-blocks
  create --auto | --relay HOST_OR_LINK [--name NAME]
                           create a new account
  tui [--layout auto|split|single]
                           interactive UI (two panes, or one pane on narrow terminals)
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

### TUI keys

| Key | Action |
| --- | --- |
| `j`/`k`, Up/Down | move in the focused pane (chat list or timeline) |
| `Tab`, `h`/`l`, Left/Right | switch pane |
| `i`, `Enter` | compose; `Enter` sends, `Esc` cancels |
| `g`/`G`, Home/End | jump to top / bottom |
| `PgUp` | load older messages |
| `p` | preview the newest image in the open chat (placeholder without graphics); any key closes it |
| `L` | cycle the layout: `auto` -> `single` -> `split` -> `auto` |
| `?` | show the help overlay; any key closes it |
| `Esc`, `b` | single-pane layout: from the message history, back to the chat list |
| `q`, `Ctrl+C` | quit and restore the terminal |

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
