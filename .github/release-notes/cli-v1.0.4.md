# Velta CLI 1.0.4

Command-line and two-pane terminal UI release (`velta`, crate version `1.0.4`). Tag `cli-v1.0.4` when published (prereleases only carry a dash; plain `cli-v1.0.4` is a stable CLI release). Keep `--latest=false` so it never takes the Tauri `/releases/latest` slot.

### Added

- **`--db-key-file PATH` and per-user `db.key` fallback (#1010).** Point `velta` at a key file instead of passing key material on the command line; conflicts between `--db-key-file` and `--db-key-stdin` are rejected both by clap and runtime validation regardless of flag position.
- **Empty-state quick-start and clearer QR modals (#1074).** Empty chats show a quick-start guide and QR modals sit side by side.
- **Two-column Help modal and read-only hints (#1075).** Help shows a hotkey column and aligned description column with horizontal padding (wrapped descriptions keep their column, fits 80x24); read-only timelines show clean read-only footer hints and hotkeys; `--help` output cleaned up.
- **On-demand image preview polish (#1073).** Better `p` preview discoverability and targeting when `graphics` is built in.

### TUI improvements

- **Compose and onboarding cursor/styling (#1071).** Cursor placement and onboarding cursor, radio and error styling fixed.
- **Wrapped text fidelity and ellipsis (#1072).** Wrapped message and quote indents are preserved and chat lists use ellipsis.
- **Modal padding and sender-aware receive prompts (#1075, #1005).** Consistent modal horizontal padding; LAN receive names the actual sender instead of "your phone", frames the 6-digit code, and keeps the PIN visible after local approval while waiting.

### Fixed and hardened

- **Signed self-update checksums.** Releases now carry a minisign Ed25519 (prehashed) signature `SHA256SUMS.txt.minisig` for `SHA256SUMS.txt`, signed in CI with `CLI_MINISIGN_SECRET_KEY` from the tag-scoped `cli-release` GitHub Environment. `velta update` (CLI and TUI) verifies the signature against `SUMS_PUBLIC_KEY` compiled into the binary plus the tag-bound trusted comment (`Velta CLI <tag> SHA256SUMS.txt`, preventing cross-tag replay) before parsing sums or downloading the binary, so replacing release assets with a leaked release-upload token no longer produces a working trojan. Unsigned releases (including `--version` pins to pre-signing releases) are refused; offline `velta update --rollback` is unchanged.
- **Self-update safety (#1092).** Update cache never falls back to a shared temp directory when no user cache dir is set; downgrade installs are refused (`version > current` checked); previous binary is staged and renamed to `.prev` only after the new binary swap succeeds.
- **Credential handling on argv and screen (#1092, #1010).** Relay query is masked in TUI display, relay can be passed via stdin (`--relay-stdin`) instead of argv, and stdin-reading flags conflict cleanly (`--db-key-stdin` vs `--relay-stdin`, `--db-key-file`).
- **TUI stability and speed (#1092).** A chat disappearing during the 250 ms reload interval logs the error in the status line and reloads the chat list instead of exiting the event loop and dropping drafts; closed receive taps drop their receiver; wrapped row counts are cached per message and width.
- **LAN receive grinding guard (#1047).** `velta-transfer` stops LAN receive after repeated unfinished challenges.
- **Termux / APT install docs (#1001, #1007, #1009).** Arm64-only `apt` install instructions create `etc/apt/sources.list.d` first and avoid `pkg` mirror-picker prechecks.
- **In-process core updates.** CLI links core **2.73.0** with Velta's quilt at **424 ops / 56 files**, picking up reaction-note cleanup on delete (#1048), long plain-text message edit handling (#1097), in-memory DB-key handoff in core (#1086), relay unreachable-connect scoring, cooldown-aware retry picks and pin reconnect fixes (#1122), and applying paused-transport toggles to running IO (#1128).
- **In-process core updates.** CLI links core **2.73.0** with Velta's quilt at **426 ops / 56 files**, picking up reaction-note cleanup on delete (#1048), long plain-text message edit handling (#1097), in-memory DB-key handoff in core (#1086), relay unreachable-connect scoring, cooldown-aware retry picks and pin reconnect fixes (#1122), and applying paused-transport toggles to running IO (#1128).
- **In-process core updates.** CLI links core **2.73.0** with Velta's quilt at **428 ops / 57 files**, picking up reaction-note cleanup on delete (#1048), long plain-text message edit handling (#1097), in-memory DB-key handoff in core (#1086), relay unreachable-connect scoring, cooldown-aware retry picks and pin reconnect fixes (#1122), and applying paused-transport toggles to running IO (#1128).

### Assets and install

Each published `cli-v*` release carries raw `velta` and `velta-graphics` binaries for self-update (`velta update`, rollback with `velta update --rollback`) plus package archives and `.deb` files for Windows x86_64, Linux x86_64, macOS Apple Silicon and Android arm64 (Termux), and updates Homebrew, Scoop and the APT feeds via the release workflow.
