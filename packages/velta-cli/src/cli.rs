//! Command-line parsing and headless subcommands.

use std::io::BufRead;
use std::path::PathBuf;

use anyhow::{bail, Context, Result};
use clap::{Parser, Subcommand, ValueEnum};
use serde_json::json;

use crate::core_client::{self, Client, SendOutcome};
use crate::security::{sanitize_line, sanitize_terminal_text};

#[derive(Parser, Debug)]
#[command(
    name = "velta",
    version,
    about = "Minimal, secure CLI and TUI for Velta"
)]
pub struct Cli {
    /// Velta data dir (or the accounts root itself). Defaults to the CLI's own profile directory.
    #[arg(long, global = true, value_name = "PATH")]
    pub data_dir: Option<PathBuf>,

    /// Use the Velta desktop app's profile directory (mutually exclusive with --data-dir).
    #[arg(long, global = true, conflicts_with = "data_dir")]
    pub desktop_profile: bool,

    /// Account id to use (default: the selected account).
    #[arg(long, global = true, value_name = "ID")]
    pub account: Option<u32>,

    /// Read the database key from the first line of stdin (never from argv or the environment).
    #[arg(long, global = true)]
    pub db_key_stdin: bool,

    /// Read the database key from this file (a path, never the key itself).
    #[arg(
        long,
        global = true,
        value_name = "PATH",
        conflicts_with = "db_key_stdin"
    )]
    pub db_key_file: Option<PathBuf>,

    /// Machine-readable JSON output.
    #[arg(long, global = true)]
    pub json: bool,

    /// Disable terminal graphics at runtime (top-level compatibility alias for `velta tui --no-graphics`).
    #[arg(long, hide = true)]
    pub no_graphics: bool,

    /// Disable mouse support in the TUI (top-level compatibility alias for `velta tui --no-mouse`).
    #[arg(long, hide = true)]
    pub no_mouse: bool,

    /// Never prompt for the database key.
    #[arg(long, global = true)]
    pub no_prompt: bool,

    /// Do not check for a newer Velta CLI release (also VELTA_NO_UPDATE_CHECK=1).
    #[arg(long, global = true)]
    pub no_update_check: bool,

    #[command(subcommand)]
    pub command: Command,
}

#[derive(Subcommand, Debug)]
pub enum Command {
    /// List accounts in the profile.
    Accounts,
    /// List chats.
    Chats,
    /// Show the newest messages of a chat.
    Messages {
        chat_id: u32,
        /// How many messages to show.
        #[arg(long, short, default_value_t = 30)]
        limit: usize,
    },
    /// Send a text message, or a file with --file, to a chat and wait until the relay accepted it.
    Send {
        chat_id: u32,
        /// Message text, or the caption when --file is given.
        text: Vec<String>,
        /// Attach this file; images (png, jpg, jpeg, gif, webp, bmp) are sent as images.
        #[arg(long, short = 'f', value_name = "PATH")]
        file: Option<PathBuf>,
        /// Seconds to wait for delivery. After that the message stays queued and the exit code is 1.
        #[arg(long, value_name = "SECONDS", default_value_t = 60)]
        timeout: u64,
    },
    /// Stream core events as NDJSON until interrupted.
    Watch,
    /// Show the invite / verify QR code (optionally for a group chat).
    Qr { chat_id: Option<u32> },
    /// Create a new account on an autopicked or custom relay.
    #[command(group(
        clap::ArgGroup::new("relay_source")
            .required(true)
            .args(["auto", "relay", "relay_stdin"])
    ))]
    Create {
        /// Pick the fastest relay from the core's public relay pool.
        #[arg(long)]
        auto: bool,
        /// Relay domain, https:// URL, or dcaccount:/dclogin: link.
        #[arg(long, value_name = "HOST_OR_LINK", conflicts_with = "relay_stdin")]
        relay: Option<String>,
        /// Read the relay domain or dcaccount:/dclogin: link from the first line of stdin
        /// (keeps a dclogin: password out of argv and shell history).
        #[arg(long, conflicts_with_all = ["relay", "auto"])]
        relay_stdin: bool,
        /// Display name for the new account.
        #[arg(long, value_name = "NAME")]
        name: Option<String>,
    },
    /// Receive a profile from another Velta device (QR code or LAN tap + 6-digit PIN).
    Receive {
        /// Device name advertised on the local Wi-Fi network.
        #[arg(long, value_name = "NAME")]
        name: Option<String>,
        /// Only show the QR code (disable LAN discovery beacon).
        #[arg(long)]
        no_lan: bool,
    },
    /// Launch the interactive terminal UI.
    Tui {
        /// Pane layout: `auto` uses one pane below 80 columns and the
        /// two-pane split from 80 columns up; `split` and `single` force one.
        #[arg(long, value_enum, default_value = "auto", value_name = "LAYOUT")]
        layout: LayoutMode,
        /// Disable terminal graphics at runtime (graphics builds only).
        #[arg(long)]
        no_graphics: bool,
        /// Disable mouse support in the TUI (mouse is enabled by default).
        #[arg(long)]
        no_mouse: bool,
    },
    /// Check for or install a newer Velta CLI release (cli-v* on GitHub).
    Update {
        /// Only check, and print the current and latest version.
        #[arg(long)]
        check: bool,
        /// Install without asking for confirmation.
        #[arg(long, short = 'y')]
        yes: bool,
        /// Also consider pre-releases (cli-vX.Y.Z-preview.N).
        #[arg(long)]
        prerelease: bool,
        /// Install this release tag, e.g. cli-v0.2.0 (may be older).
        #[arg(long, value_name = "TAG")]
        version: Option<String>,
        /// Replace the binary even if it looks managed by a package manager.
        #[arg(long)]
        force: bool,
        /// Restore the binary saved by the last update (offline).
        #[arg(
            long,
            conflicts_with_all = ["check", "prerelease", "version", "refresh_cache"]
        )]
        rollback: bool,
        #[arg(long, hide = true)]
        refresh_cache: bool,
    },
}

/// TUI pane layout preference (`--layout`).
#[derive(ValueEnum, Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum LayoutMode {
    /// Single pane below 80 columns, two-pane split from 80 columns up.
    #[default]
    Auto,
    /// Always the two-pane split (chat list | messages).
    Split,
    /// Always one pane: the chat list, or the open chat.
    Single,
}

impl LayoutMode {
    /// Next preference of the in-TUI toggle: auto -> single -> split -> auto.
    pub fn next(self) -> Self {
        match self {
            Self::Auto => Self::Single,
            Self::Single => Self::Split,
            Self::Split => Self::Auto,
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::Split => "split",
            Self::Single => "single",
        }
    }
}

impl Cli {
    pub fn update_args(&self) -> Option<crate::update::UpdateArgs> {
        match &self.command {
            Command::Update {
                check,
                yes,
                prerelease,
                version,
                force,
                rollback,
                refresh_cache,
            } => Some(crate::update::UpdateArgs {
                check: *check,
                yes: *yes,
                prerelease: *prerelease,
                version: version.clone(),
                force: *force,
                rollback: *rollback,
                refresh_cache: *refresh_cache,
            }),
            _ => None,
        }
    }

    pub fn data_dir(&self) -> PathBuf {
        match (&self.data_dir, self.desktop_profile) {
            (Some(dir), _) => dir.clone(),
            (None, true) => core_client::desktop_data_dir(),
            (None, false) => core_client::cli_default_data_dir(),
        }
    }

    /// Cross-level global args bypass clap's `conflicts_with` when one flag is
    /// before the subcommand and the other after it, so check again at runtime.
    pub fn validate(&self) -> Result<()> {
        if self.desktop_profile && self.data_dir.is_some() {
            bail!("--desktop-profile cannot be combined with --data-dir");
        }
        if self.db_key_file.is_some() && self.db_key_stdin {
            bail!("--db-key-file cannot be combined with --db-key-stdin");
        }
        if matches!(
            self.command,
            Command::Create {
                relay_stdin: true,
                ..
            }
        ) && self.db_key_stdin
        {
            bail!("--relay-stdin cannot be combined with --db-key-stdin (both read stdin)");
        }
        Ok(())
    }

    /// Whether mouse support is disabled for the TUI.
    pub fn no_mouse(&self) -> bool {
        self.no_mouse || matches!(self.command, Command::Tui { no_mouse: true, .. })
    }

    /// Graphics are on only in builds compiled with the feature and without --no-graphics.
    pub fn graphics_enabled(&self) -> bool {
        let disabled = self.no_graphics
            || matches!(
                self.command,
                Command::Tui {
                    no_graphics: true,
                    ..
                }
            );
        cfg!(feature = "graphics") && !disabled
    }
}

fn print_json(v: &serde_json::Value) {
    println!("{}", serde_json::to_string(v).unwrap_or_default());
}

fn fmt_time(ts: i64) -> String {
    // UTC, no extra dependency.
    let days = ts.div_euclid(86_400);
    let secs = ts.rem_euclid(86_400);
    let (y, m, d) = civil_from_days(days);
    format!(
        "{y:04}-{m:02}-{d:02} {:02}:{:02}",
        secs / 3600,
        (secs % 3600) / 60
    )
}

/// Howard Hinnant's civil_from_days.
pub fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

pub async fn run(cli: &Cli, client: &mut Client) -> Result<()> {
    match &cli.command {
        Command::Accounts => {
            let list = client.list_accounts().await?;
            if cli.json {
                print_json(&json!(list));
            } else {
                for a in list {
                    println!(
                        "{}{}  {}  {}",
                        a["id"],
                        if a["selected"] == true { "*" } else { " " },
                        sanitize_line(a["addr"].as_str().unwrap_or("")),
                        sanitize_line(a["name"].as_str().unwrap_or(""))
                    );
                }
            }
        }
        Command::Chats => {
            let ctx = client.context(cli.account)?;
            let rows = core_client::list_chats(&ctx).await?;
            if cli.json {
                let v: Vec<_> = rows
                    .iter()
                    .map(|r| json!({"id": r.id, "name": r.name, "preview": r.preview, "contactRequest": r.contact_request}))
                    .collect();
                print_json(&json!(v));
            } else {
                for r in rows {
                    let mark = if r.contact_request { " [request]" } else { "" };
                    println!("{:>6}  {}{}\n        {}", r.id, r.name, mark, r.preview);
                }
            }
        }
        Command::Messages { chat_id, limit } => {
            let ctx = client.context(cli.account)?;
            let rows = core_client::messages(&ctx, *chat_id, (*limit).clamp(1, 1000), None).await?;
            if cli.json {
                let v: Vec<_> = rows.iter().map(msg_json).collect();
                print_json(&json!(v));
            } else {
                for r in &rows {
                    print_msg(r);
                }
            }
        }
        Command::Send {
            chat_id,
            text,
            file,
            timeout,
        } => {
            let text = text.join(" ");
            if file.is_none() && text.trim().is_empty() {
                bail!("message text is empty (or pass --file <path>)");
            }
            let ctx = client.context(cli.account)?;
            let events = ctx.get_event_emitter();
            let id = match file {
                Some(path) => {
                    let caption = (!text.trim().is_empty()).then_some(text);
                    core_client::send_file(&ctx, *chat_id, path, caption, None).await?
                }
                None => core_client::send_text(&ctx, *chat_id, text).await?,
            };
            ctx.start_io().await;
            let timeout = std::time::Duration::from_secs(*timeout);
            let waited = core_client::wait_sent(&ctx, &events, id, timeout).await;
            ctx.stop_io().await;
            waited?;
            // Stopping lets a running SMTP transaction finish, so look again.
            let outcome = core_client::send_outcome(&ctx, id).await?;
            if cli.json {
                let (state, error) = match &outcome {
                    SendOutcome::Delivered => ("delivered", None),
                    SendOutcome::Failed(e) => ("failed", Some(sanitize_line(e))),
                    SendOutcome::Queued => ("queued", None),
                };
                print_json(
                    &json!({"msgId": id, "chatId": chat_id, "state": state, "error": error}),
                );
            }
            match outcome {
                SendOutcome::Delivered if cli.json => {}
                SendOutcome::Delivered => println!("sent message {id}"),
                SendOutcome::Failed(e) => bail!("message {id} was not sent: {e}"),
                SendOutcome::Queued => bail!(
                    "message {id} is queued, not sent yet. Do not send it again: it goes out \
                     the next time Velta is online with this profile."
                ),
            }
        }
        Command::Watch => {
            let emitter = client.accounts.get_event_emitter();
            client.accounts.start_io().await;
            loop {
                tokio::select! {
                    ev = emitter.recv() => {
                        let Some(ev) = ev else { break };
                        let line = json!({"accountId": ev.id, "event": sanitize_terminal_text(&format!("{:?}", ev.typ), true)});
                        println!("{}", serde_json::to_string(&line)?);
                    }
                    _ = tokio::signal::ctrl_c() => break,
                }
            }
            client.accounts.stop_io().await;
        }
        Command::Qr { chat_id } => {
            let ctx = client.context(cli.account)?;
            let data = core_client::invite_qr(&ctx, *chat_id).await?;
            if cli.json {
                print_json(&json!({"qr": data}));
            } else {
                let qr = crate::qr::render_half_blocks(&data)?;
                // Colours only on a terminal; redirected output stays plain.
                if std::io::IsTerminal::is_terminal(&std::io::stdout()) {
                    print!("{}", crate::qr::with_fixed_colors(&qr));
                } else {
                    print!("{qr}");
                }
                println!("{}", sanitize_line(&data));
            }
        }
        Command::Create {
            relay,
            relay_stdin,
            name,
            ..
        } => {
            let relay_input = if *relay_stdin {
                let mut line = String::new();
                std::io::stdin()
                    .lock()
                    .read_line(&mut line)
                    .context("cannot read relay link from stdin")?;
                if line.trim().is_empty() {
                    bail!("stdin did not contain a relay link on the first line");
                }
                Some(line)
            } else {
                relay.clone()
            };
            let choice = match &relay_input {
                Some(r) => crate::relay::parse_relay(r)?,
                None => crate::relay::RelayChoice::Auto,
            };
            core_client::mark_encrypted_storage(client.root());
            let (ptx, mut prx) = tokio::sync::mpsc::unbounded_channel::<String>();
            let (ctx_cancel, crx) = tokio::sync::watch::channel(false);
            let printer = tokio::spawn(async move {
                while let Some(line) = prx.recv().await {
                    eprintln!("{}", sanitize_line(&line));
                }
            });
            let control = core_client::CreateControl {
                progress: Some(ptx),
                cancel: Some(crx),
            };
            let created = {
                let fut = core_client::create_account(client, &choice, name.as_deref(), &control);
                let mut fut = std::pin::pin!(fut);
                let mut interrupted = false;
                loop {
                    tokio::select! {
                        r = &mut fut => break r,
                        _ = tokio::signal::ctrl_c(), if !interrupted => {
                            interrupted = true;
                            eprintln!("cancelling account creation…");
                            let _ = ctx_cancel.send(true);
                        }
                    }
                }
            };
            printer.abort();
            // Configuration starts IO; stop it so the scheduler shuts down
            // before the runtime goes away.
            client.accounts.stop_io().await;
            let created = created?;
            if cli.json {
                print_json(&json!({
                    "id": created.id,
                    "addr": created.addr,
                    "name": created.name,
                    "relay": created.relay,
                }));
            } else {
                println!(
                    "created account {}  {}  {}  relay {}",
                    created.id, created.addr, created.name, created.relay
                );
            }
        }
        Command::Receive { name, no_lan } => {
            crate::receive::run_cli(cli, client, name.as_deref(), *no_lan).await?;
        }
        Command::Tui { .. } => {
            crate::tui::run(cli, client).await?;
        }
        // Handled in main before the profile is opened.
        Command::Update { .. } => {}
    }
    Ok(())
}

pub fn msg_json(r: &core_client::MsgRow) -> serde_json::Value {
    json!({
        "id": r.id,
        "chatId": r.chat_id,
        "from": r.from,
        "outgoing": r.outgoing,
        "timestamp": r.timestamp,
        "text": r.text,
        "attachment": r.attachment,
        "mention": r.mention,
    })
}

pub fn print_msg(r: &core_client::MsgRow) {
    match &r.mention {
        Some(m) => println!("[{}] {} ({m})", fmt_time(r.timestamp), r.from),
        None => println!("[{}] {} (#{})", fmt_time(r.timestamp), r.from, r.id),
    }
    if let Some(a) = &r.attachment {
        println!("  {a}");
    }
    for line in sanitize_terminal_text(&r.text, true).lines() {
        println!("  {line}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::CommandFactory;

    #[test]
    fn parses_update_rollback() {
        let cli = Cli::try_parse_from(["velta", "update", "--rollback"]).unwrap();
        let args = cli.update_args().unwrap();
        assert!(args.rollback);
        assert!(!args.check);
        let cli = Cli::try_parse_from(["velta", "update"]).unwrap();
        assert!(!cli.update_args().unwrap().rollback);
        for other in ["--check", "--prerelease", "--version"] {
            let mut argv = vec!["velta", "update", "--rollback", other];
            if other == "--version" {
                argv.push("cli-v0.1.0");
            }
            assert!(Cli::try_parse_from(argv).is_err(), "{other}");
        }
    }

    #[test]
    fn parses_global_flags() {
        let cli = Cli::try_parse_from([
            "velta",
            "--data-dir",
            "/tmp/x",
            "--account",
            "3",
            "--db-key-stdin",
            "--json",
            "--no-graphics",
            "messages",
            "12",
            "--limit",
            "5",
        ])
        .unwrap();
        assert_eq!(cli.data_dir, Some(PathBuf::from("/tmp/x")));
        assert_eq!(cli.account, Some(3));
        assert!(cli.db_key_stdin && cli.json && cli.no_graphics);
        assert!(!cli.graphics_enabled());
        match cli.command {
            Command::Messages { chat_id, limit } => {
                assert_eq!((chat_id, limit), (12, 5));
            }
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn flags_work_after_subcommand() {
        let cli = Cli::try_parse_from(["velta", "tui", "--no-graphics", "--db-key-stdin"]).unwrap();
        assert!(!cli.graphics_enabled() && cli.db_key_stdin);
        assert!(matches!(
            cli.command,
            Command::Tui {
                layout: LayoutMode::Auto,
                no_graphics: true,
                no_mouse: false,
            }
        ));
        let cli = Cli::try_parse_from(["velta", "qr", "7"]).unwrap();
        assert!(matches!(cli.command, Command::Qr { chat_id: Some(7) }));
        let cli =
            Cli::try_parse_from(["velta", "receive", "--name", "Termux", "--no-lan"]).unwrap();
        assert!(
            matches!(cli.command, Command::Receive { name: Some(ref n), no_lan: true } if n == "Termux")
        );
    }

    #[test]
    fn desktop_profile_is_opt_in_and_conflicts_with_data_dir() {
        let cli = Cli::try_parse_from(["velta", "tui"]).unwrap();
        assert!(!cli.desktop_profile);
        cli.validate().unwrap();
        assert_eq!(cli.data_dir(), core_client::cli_default_data_dir());

        let cli = Cli::try_parse_from(["velta", "--desktop-profile", "tui"]).unwrap();
        assert!(cli.desktop_profile);
        cli.validate().unwrap();
        assert_eq!(cli.data_dir(), core_client::desktop_data_dir());

        let cli = Cli::try_parse_from(["velta", "tui", "--desktop-profile"]).unwrap();
        assert!(cli.desktop_profile);
        cli.validate().unwrap();

        let rejected = |args: &[&str]| match Cli::try_parse_from(args) {
            Ok(cli) => cli.validate().is_err(),
            Err(_) => true,
        };
        assert!(rejected(&[
            "velta",
            "--desktop-profile",
            "--data-dir",
            "/tmp/x",
            "tui"
        ]));
        assert!(rejected(&[
            "velta",
            "--data-dir",
            "/tmp/x",
            "tui",
            "--desktop-profile"
        ]));
        assert!(rejected(&[
            "velta",
            "tui",
            "--data-dir",
            "/tmp/x",
            "--desktop-profile"
        ]));
        assert!(rejected(&[
            "velta",
            "tui",
            "--desktop-profile",
            "--data-dir",
            "/tmp/x"
        ]));
    }

    #[test]
    fn no_flag_accepts_a_db_key() {
        let help = Cli::command().render_long_help().to_string();
        assert!(!help.contains("--db-key "), "{help}");
        assert!(Cli::try_parse_from(["velta", "--db-key", "00", "accounts"]).is_err());
        // `--db-key-file` names a file that holds the key; it never takes the key.
        let cli = Cli::try_parse_from(["velta", "--db-key-file", "k", "accounts"]).unwrap();
        assert_eq!(cli.db_key_file, Some(PathBuf::from("k")));
        assert!(Cli::try_parse_from(["velta", "--db-key-file", "accounts"]).is_err());
    }

    #[test]
    fn db_key_file_parses_and_conflicts_with_db_key_stdin() {
        let cli = Cli::try_parse_from(["velta", "--db-key-file", "/run/secrets/velta", "accounts"])
            .unwrap();
        assert_eq!(cli.db_key_file, Some(PathBuf::from("/run/secrets/velta")));
        assert!(!cli.db_key_stdin);
        let cli = Cli::try_parse_from(["velta", "tui", "--db-key-file=/keys/db.key"]).unwrap();
        assert_eq!(cli.db_key_file, Some(PathBuf::from("/keys/db.key")));
        assert!(Cli::try_parse_from(["velta", "tui"])
            .unwrap()
            .db_key_file
            .is_none());

        let rejected = |args: &[&str]| match Cli::try_parse_from(args) {
            Ok(cli) => cli.validate().is_err(),
            Err(_) => true,
        };
        assert!(rejected(&[
            "velta",
            "--db-key-file",
            "k",
            "--db-key-stdin",
            "tui"
        ]));
        assert!(rejected(&[
            "velta",
            "--db-key-stdin",
            "tui",
            "--db-key-file",
            "k"
        ]));
        assert!(rejected(&[
            "velta",
            "tui",
            "--db-key-file",
            "k",
            "--db-key-stdin"
        ]));
    }

    #[test]
    fn parses_create() {
        let cli = Cli::try_parse_from(["velta", "create", "--auto"]).unwrap();
        assert!(matches!(
            cli.command,
            Command::Create {
                auto: true,
                relay: None,
                ..
            }
        ));
        let cli = Cli::try_parse_from([
            "velta",
            "create",
            "--relay",
            "nine.testrun.org",
            "--name",
            "P",
        ])
        .unwrap();
        match cli.command {
            Command::Create {
                auto, relay, name, ..
            } => {
                assert!(!auto);
                assert_eq!(relay.as_deref(), Some("nine.testrun.org"));
                assert_eq!(name.as_deref(), Some("P"));
            }
            other => panic!("{other:?}"),
        }
        // Exactly one of --auto / --relay.
        assert!(Cli::try_parse_from(["velta", "create"]).is_err());
        assert!(Cli::try_parse_from(["velta", "create", "--auto", "--relay", "x.org"]).is_err());
    }

    #[test]
    fn relay_stdin_flag_parses_and_conflicts() {
        let cli = Cli::try_parse_from(["velta", "create", "--relay-stdin", "--name", "P"]).unwrap();
        assert!(matches!(cli.command, Command::Create { .. }));
        assert!(
            Cli::try_parse_from(["velta", "create", "--relay-stdin", "--relay", "x.org"]).is_err()
        );
        assert!(Cli::try_parse_from(["velta", "create", "--relay-stdin", "--auto"]).is_err());
        let same_sub = Cli::try_parse_from(["velta", "create", "--relay-stdin", "--db-key-stdin"]);
        assert!(same_sub.is_err() || same_sub.unwrap().validate().is_err());
        let before_sub =
            Cli::try_parse_from(["velta", "--db-key-stdin", "create", "--relay-stdin"]);
        assert!(before_sub.is_err() || before_sub.unwrap().validate().is_err());
    }

    #[test]
    fn tui_layout_flag() {
        let layout = |args: &[&str]| match Cli::try_parse_from(args).unwrap().command {
            Command::Tui { layout, .. } => layout,
            other => panic!("{other:?}"),
        };
        assert_eq!(layout(&["velta", "tui"]), LayoutMode::Auto);
        assert_eq!(
            layout(&["velta", "tui", "--layout", "auto"]),
            LayoutMode::Auto
        );
        assert_eq!(
            layout(&["velta", "tui", "--layout", "split"]),
            LayoutMode::Split
        );
        assert_eq!(
            layout(&["velta", "tui", "--layout=single"]),
            LayoutMode::Single
        );
        assert!(Cli::try_parse_from(["velta", "tui", "--layout", "wide"]).is_err());
        // Only the TUI takes --layout.
        assert!(Cli::try_parse_from(["velta", "chats", "--layout", "single"]).is_err());
        assert_eq!(LayoutMode::Auto.next(), LayoutMode::Single);
        assert_eq!(LayoutMode::Single.next(), LayoutMode::Split);
        assert_eq!(LayoutMode::Split.next(), LayoutMode::Auto);
    }

    #[test]
    fn no_mouse_flag_parses_before_and_after_subcommand() {
        let default_cli = Cli::try_parse_from(["velta", "tui"]).unwrap();
        assert!(!default_cli.no_mouse());
        assert!(Cli::try_parse_from(["velta", "--no-mouse", "tui"])
            .unwrap()
            .no_mouse());
        assert!(Cli::try_parse_from(["velta", "tui", "--no-mouse"])
            .unwrap()
            .no_mouse());
        assert!(Cli::try_parse_from(["velta", "send", "1", "hi", "--no-mouse"]).is_err());
    }

    #[test]
    fn tui_only_flags_are_hidden_from_headless_subcommand_help() {
        let cmd = Cli::command();
        for name in ["send", "create", "receive", "update", "messages", "chats"] {
            let mut sub = cmd
                .find_subcommand(name)
                .unwrap_or_else(|| panic!("missing subcommand {name}"))
                .clone();
            let help = sub.render_long_help().to_string();
            assert!(
                !help.contains("--no-mouse"),
                "{name} help leaked --no-mouse: {help}"
            );
            assert!(
                !help.contains("--no-graphics"),
                "{name} help leaked --no-graphics: {help}"
            );
        }
        let mut tui_sub = cmd.find_subcommand("tui").unwrap().clone();
        let tui_help = tui_sub.render_long_help().to_string();
        assert!(
            tui_help.contains("--no-mouse"),
            "tui help missing --no-mouse: {tui_help}"
        );
        assert!(
            tui_help.contains("--no-graphics"),
            "tui help missing --no-graphics: {tui_help}"
        );
    }

    #[test]
    fn send_file_flag_parses_with_optional_caption() {
        let send = |args: &[&str]| match Cli::try_parse_from(args).unwrap().command {
            Command::Send {
                chat_id,
                text,
                file,
                ..
            } => (chat_id, text, file),
            other => panic!("{other:?}"),
        };
        assert_eq!(
            send(&["velta", "send", "7", "--file", "photo.png"]),
            (7, vec![], Some(PathBuf::from("photo.png")))
        );
        assert_eq!(
            send(&["velta", "send", "7", "-f", "photo.png", "look", "here"]),
            (
                7,
                vec!["look".into(), "here".into()],
                Some(PathBuf::from("photo.png"))
            )
        );
        assert_eq!(
            send(&["velta", "send", "7", "hello", "--file=doc.pdf"]),
            (7, vec!["hello".into()], Some(PathBuf::from("doc.pdf")))
        );
        assert_eq!(
            send(&["velta", "send", "7", "hi"]),
            (7, vec!["hi".into()], None)
        );
        assert!(Cli::try_parse_from(["velta", "send", "7", "--file"]).is_err());
    }

    #[test]
    fn dates() {
        assert_eq!(civil_from_days(0), (1970, 1, 1));
        assert_eq!(civil_from_days(20_000), (2024, 10, 4));
    }
}
