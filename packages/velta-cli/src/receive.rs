//! Receive a Velta profile from an existing device via:
//! 1. Terminal QR code (core BackupAcceptor -> DCACCEPT1:...)
//! 2. LAN tap + 6-digit confirmation PIN (velta-transfer SAS handoff -> DCACCEPT1:...)

use std::io::{self, BufRead, Write};

use anyhow::{anyhow, bail, Context as _, Result};
use deltachat::config::Config;
use deltachat::context::Context;
use deltachat::imex::BackupAcceptor;
use deltachat::{EventEmitter, EventType};
use serde_json::json;
use tokio::sync::mpsc;
use velta_transfer::{IncomingTap, ReceiverHost};

use crate::cli::Cli;
use crate::core_client::Client;
use crate::qr;
use crate::security::sanitize_line;

/// Summary of a newly imported profile account.
#[derive(Debug, Clone)]
pub struct ImportedAccount {
    pub id: u32,
    pub addr: String,
    pub name: String,
}

/// Active profile receive session shared by `velta receive` and `velta tui`.
pub struct ReceiveSession {
    pub account_id: u32,
    pub ctx: Context,
    pub qr_text: String,
    pub qr_blocks: String,
    pub device_name: String,
    pub lan_active: bool,
    /// Whether UDP discovery beacons were live at start (so resume restores
    /// lan_active only when beacons can actually advertise us).
    pub lan_beacons_live: bool,
    pub acceptor: Option<BackupAcceptor>,
    pub lan_host: Option<ReceiverHost>,
    pub tap_rx: Option<mpsc::Receiver<IncomingTap>>,
    /// Flips true while LAN challenge offers are paused by anti-grinding
    /// cooldown and back to false when they auto-resume.
    pub lan_stopped: Option<tokio::sync::watch::Receiver<bool>>,
    pub events: EventEmitter,
}

impl ReceiveSession {
    /// Mark the profile Velta-encrypted (as the desktop app does, and before
    /// any database exists), add an unconfigured account, start
    /// `BackupAcceptor`, and unless `no_lan` is set start the LAN UDP beacon
    /// and the iroh receiver for the 6-digit code.
    pub async fn start(
        client: &mut Client,
        device_name: Option<&str>,
        no_lan: bool,
    ) -> Result<Self> {
        crate::core_client::mark_encrypted_storage(client.root());
        let account_id = client
            .accounts
            .add_account()
            .await
            .context("creating unconfigured account for profile transfer")?;
        let Some(ctx) = client.accounts.get_account(account_id) else {
            let _ = client.accounts.remove_account(account_id).await;
            bail!("newly created account {account_id} disappeared");
        };
        let events = ctx.get_event_emitter();
        let acceptor = match BackupAcceptor::prepare(&ctx).await {
            Ok(a) => a,
            Err(e) => {
                let _ = client.accounts.remove_account(account_id).await;
                return Err(e).context("starting backup acceptor");
            }
        };
        let qr_text = deltachat::qr::format_accept(&acceptor.qr())?;
        let qr_blocks = match qr::render_half_blocks(&qr_text) {
            Ok(b) => b,
            Err(e) => {
                drop(acceptor);
                ctx.stop_ongoing().await;
                let _ = client.accounts.remove_account(account_id).await;
                return Err(e);
            }
        };
        let label = device_name
            .map(velta_transfer::sanitize_device_name)
            .unwrap_or_else(velta_transfer::default_device_name);

        let (lan_host, tap_rx, lan_active, lan_stopped) = if no_lan {
            (None, None, false, None)
        } else {
            match ReceiverHost::start(label.clone(), qr_text.clone()).await {
                // LAN is only "active" when the discovery beacons are really
                // going out; the iroh endpoint can be up while the beacon
                // socket is dead, and then "tap <name> on your phone" would
                // instruct the user to do something impossible (#966).
                Ok((host, rx)) => {
                    let live = host.beacons_live();
                    let stopped = host.lan_stopped_watch();
                    (Some(host), Some(rx), live, Some(stopped))
                }
                Err(_) => (None, None, false, None),
            }
        };

        Ok(Self {
            account_id,
            ctx,
            qr_text,
            qr_blocks,
            device_name: label,
            lan_active,
            lan_beacons_live: lan_active,
            acceptor: Some(acceptor),
            lan_host,
            tap_rx,
            lan_stopped,
            events,
        })
    }

    /// Cleanly abort and remove the unconfigured account.
    pub async fn cancel(mut self, client: &mut Client) {
        if let Some(host) = self.lan_host.take() {
            host.stop().await;
        }
        self.acceptor.take();
        self.ctx.stop_ongoing().await;
        let _ = client.accounts.remove_account(self.account_id).await;
    }

    /// Finalize a completed transfer, select the imported account, and read
    /// its address and display name.
    pub async fn finish_success(mut self, client: &mut Client) -> Result<ImportedAccount> {
        if let Some(host) = self.lan_host.take() {
            host.stop().await;
        }
        let _ = client.accounts.select_account(self.account_id).await;
        // The first transport's address: the legacy `addr` config is not
        // written for accounts created by the current core.
        let addr = sanitize_line(&crate::core_client::self_addr(&self.ctx).await);
        let name = sanitize_line(
            &self
                .ctx
                .get_config(Config::Displayname)
                .await?
                .unwrap_or_default(),
        );
        Ok(ImportedAccount {
            id: self.account_id,
            addr,
            name,
        })
    }
}

/// Headless/interactive CLI flow for `velta receive`.
pub async fn run_cli(
    cli: &Cli,
    client: &mut Client,
    device_name: Option<&str>,
    no_lan: bool,
) -> Result<()> {
    // One stdin reader for the whole session: per-tap reader threads would
    // outlive a cancelled prompt and eat the next prompt's answer.
    let (stdin_tx, stdin_rx) = mpsc::unbounded_channel::<String>();
    std::thread::spawn(move || {
        let stdin = io::stdin();
        let mut input = stdin.lock();
        loop {
            let mut line = String::new();
            match input.read_line(&mut line) {
                Ok(0) | Err(_) => break,
                Ok(_) if stdin_tx.send(line).is_err() => break,
                Ok(_) => {}
            }
        }
    });
    run_cli_with_stdin(cli, client, device_name, no_lan, stdin_rx).await
}

async fn run_cli_with_stdin(
    cli: &Cli,
    client: &mut Client,
    device_name: Option<&str>,
    no_lan: bool,
    mut stdin_rx: mpsc::UnboundedReceiver<String>,
) -> Result<()> {
    let mut session = ReceiveSession::start(client, device_name, no_lan).await?;

    if cli.json {
        println!(
            "{}",
            json!({
                "status": "waiting",
                "qr": session.qr_text,
                "deviceName": session.device_name,
                "lanActive": session.lan_active,
            })
        );
    } else {
        print!("{}", qr::with_fixed_colors(&session.qr_blocks));
        println!("Waiting for another Velta device on the same Wi-Fi:");
        println!("  1. Scan this QR with the device that has the profile, OR");
        if session.lan_active {
            println!(
                "  2. On that device open Nearby devices and tap \"{}\" (6-digit PIN).",
                sanitize_line(&session.device_name)
            );
        } else {
            println!("  2. LAN discovery is disabled.");
        }
        println!("Keep this terminal open until you see Profile transferred. Ctrl-C cancels.");
    }

    #[cfg(test)]
    if let Some(host) = &session.lan_host {
        if let Some(tx) = TEST_LAN_ADDR.lock().unwrap().take() {
            let addr = host.node_addr();
            let _ = tx.send(velta_transfer::DiscoveredReceiver {
                node_id: addr.node_id.to_string(),
                addrs: addr.direct_addresses.iter().copied().collect(),
                name: session.device_name.clone(),
            });
        }
    }

    let mut acceptor = session
        .acceptor
        .take()
        .ok_or_else(|| anyhow!("backup acceptor missing"))?;
    let mut last_pct: Option<u16> = None;
    let mut pending_tap: Option<IncomingTap> = None;
    let mut pending_sender = String::new();
    // Once stdin reaches EOF nobody can answer a LAN confirmation any more.
    let mut stdin_closed = false;
    let mut lan_watch_open = session.lan_stopped.is_some();
    let outcome: Result<()> = loop {
        let has_tap = pending_tap.is_some();
        let remote_cancel_fut = async {
            if let Some(ref tap) = pending_tap {
                tap.remote_cancelled.cancelled().await;
            } else {
                std::future::pending::<()>().await;
            }
        };
        let answer_fut = async {
            if has_tap && !stdin_closed {
                stdin_rx.recv().await
            } else {
                std::future::pending::<Option<String>>().await
            }
        };
        let tap_recv_fut = async {
            if !has_tap {
                if let Some(ref mut rx) = session.tap_rx {
                    rx.recv().await
                } else {
                    std::future::pending::<Option<IncomingTap>>().await
                }
            } else {
                std::future::pending::<Option<IncomingTap>>().await
            }
        };

        let lan_watch_fut = async {
            match session.lan_stopped.as_mut() {
                Some(rx) if lan_watch_open => {
                    if rx.changed().await.is_err() {
                        None
                    } else {
                        Some(*rx.borrow())
                    }
                }
                _ => std::future::pending::<Option<bool>>().await,
            }
        };
        tokio::select! {
            res = &mut acceptor => {
                break res;
            }
            _ = tokio::signal::ctrl_c() => {
                break Err(anyhow!("transfer cancelled"));
            }
            change = lan_watch_fut => {
                match change {
                    Some(true) => {
                        // Cooldown pause after several unfinished handshakes:
                        // warn, keep QR open, stay subscribed for resume.
                        session.lan_active = false;
                        let warning = velta_transfer::LAN_STOPPED_TOO_MANY_ABANDONED;
                        if cli.json {
                            println!("{}", json!({"status": "lan_stopped", "reason": warning}));
                        } else {
                            eprintln!("\nWarning: {warning}");
                        }
                    }
                    Some(false) => {
                        session.lan_active = session.lan_beacons_live;
                        let note = velta_transfer::LAN_RESUMED_AFTER_PAUSE;
                        if cli.json {
                            println!("{}", json!({"status": "lan_resumed", "reason": note}));
                        } else {
                            eprintln!("\n{note}");
                        }
                    }
                    None => {
                        // Watch sender dropped: stop polling closed receiver.
                        lan_watch_open = false;
                    }
                }
            }
            ev = session.events.recv() => {
                if let Some(ev) = ev {
                    if let EventType::ImexProgress(p) = ev.typ {
                        if p > 0 && p < 1000 {
                            let pct = p / 10;
                            if last_pct != Some(pct) {
                                last_pct = Some(pct);
                                if cli.json {
                                    println!("{}", json!({"status": "progress", "permille": p}));
                                } else {
                                    eprint!("\rReceiving profile... {pct}%   ");
                                    let _ = io::stderr().flush();
                                }
                            }
                        }
                    }
                }
            }
            tap = tap_recv_fut => {
                let Some(tap) = tap else {
                    // Channel closed: drop the receiver so select stops
                    // waking immediately on it every iteration.
                    session.tap_rx = None;
                    continue;
                };
                if cli.no_prompt || stdin_closed {
                    // No answer can come from a closed stdin: reject at once
                    // instead of holding the confirmation slot.
                    tap.respond(false);
                    continue;
                }
                let sender = sanitize_line(&tap.sender_name);
                let sas = sanitize_line(&tap.sas);
                if cli.json {
                    println!("{}", json!({"status": "confirm", "sender": sender, "pin": sas}));
                } else {
                    pending_sender = sender.clone();
                    print!("{}", sas_prompt_text(&sender, &sas));
                    let _ = io::stdout().flush();
                }
                while stdin_rx.try_recv().is_ok() {}
                pending_tap = Some(tap);
            }
            _ = remote_cancel_fut => {
                if let Some(tap) = pending_tap.take() {
                    drop(tap);
                    if !cli.json {
                        println!("\nSender cancelled. Still waiting...");
                    }
                }
            }
            line = answer_fut => {
                match line {
                    Some(line) => {
                        if let Some(tap) = pending_tap.take() {
                            let approved =
                                matches!(line.trim().to_ascii_lowercase().as_str(), "y" | "yes");
                            tap.respond(approved);
                            if !cli.json {
                                if approved {
                                    println!("Confirmed on this device — waiting for {pending_sender} to confirm and send. Keep this terminal open.");
                                } else {
                                    println!("Rejected. Still waiting...");
                                }
                            }
                        }
                    }
                    // stdin hit EOF (closed pipe or /dev/null). Stop polling it:
                    // a closed receiver returns None immediately and would spin.
                    // Nobody can confirm the pending code, so reject it.
                    None => {
                        stdin_closed = true;
                        if let Some(tap) = pending_tap.take() {
                            tap.respond(false);
                            if !cli.json {
                                println!("\nInput closed. Transfer rejected. Still waiting for the QR scan...");
                            }
                        }
                    }
                }
            }
        }
    };

    if let Some(tap) = pending_tap.take() {
        tap.respond(false);
    }

    match outcome {
        Ok(()) => {
            let imported = session.finish_success(client).await?;
            if cli.json {
                println!(
                    "{}",
                    json!({
                        "status": "done",
                        "accountId": imported.id,
                        "addr": imported.addr,
                        "name": imported.name,
                    })
                );
            } else {
                if last_pct.is_some() {
                    eprintln!("\rReceiving profile... 100%");
                }
                if imported.name.is_empty() {
                    println!(
                        "Profile transferred: {} (account {})",
                        imported.addr, imported.id
                    );
                } else {
                    println!(
                        "Profile transferred: {} <{}> (account {})",
                        imported.name, imported.addr, imported.id
                    );
                }
                println!("Done — you can close this terminal now, or run velta tui.");
            }
            Ok(())
        }
        Err(e) => {
            session.cancel(client).await;
            Err(e)
        }
    }
}

fn sas_prompt_text(sender: &str, sas: &str) -> String {
    format!(
        "\n────────────────────────────────────────────\n  Incoming transfer from {sender}\n  6-digit code: {sas}\n  Compare this code on BOTH screens.\n  Type y + Enter HERE to approve, then confirm on {sender}.\n────────────────────────────────────────────\nApprove transfer? [y/N]: "
    )
}

#[cfg(test)]
static TEST_LAN_ADDR: std::sync::Mutex<
    Option<tokio::sync::oneshot::Sender<velta_transfer::DiscoveredReceiver>>,
> = std::sync::Mutex::new(None);

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    /// Receiving is Velta-encrypted storage from the start, and a receive
    /// that is called off leaves no account behind.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn receive_is_encrypted_storage_and_cancel_removes_the_account() {
        let d = tempfile::tempdir().unwrap();
        let mut client = Client::open(d.path()).await.unwrap();
        let root = client.root().to_path_buf();

        let session = ReceiveSession::start(&mut client, Some("Test CLI"), true)
            .await
            .unwrap();
        assert_eq!(
            velta_dbkey::read_storage_mode(&root),
            Some(velta_dbkey::StorageMode::VeltaEncrypted)
        );
        assert!(
            !session.lan_active,
            "--no-lan must not start the LAN receiver"
        );
        assert!(
            session.qr_text.starts_with("DCACCEPT"),
            "{}",
            session.qr_text
        );
        assert!(session.qr_blocks.contains('█'));
        assert_eq!(client.accounts.get_all(), vec![session.account_id]);

        session.cancel(&mut client).await;
        assert!(client.accounts.get_all().is_empty());
        let toml = std::fs::read_to_string(root.join("accounts.toml")).unwrap();
        assert!(!toml.contains("dir ="), "{toml}");
    }

    /// stdin at EOF while a LAN tap waits for its 6-digit confirmation: the
    /// tap is rejected, the loop keeps waiting for the QR scan without
    /// spinning on the closed stdin, and a later tap is rejected at once.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn stdin_eof_during_pending_confirmation_rejects_without_spinning() {
        use clap::Parser;
        let d = tempfile::tempdir().unwrap();
        let mut client = Client::open(d.path()).await.unwrap();
        let cli = Cli::try_parse_from(["velta", "receive", "--name", "EOF test"]).unwrap();
        let (addr_tx, addr_rx) = tokio::sync::oneshot::channel();
        *TEST_LAN_ADDR.lock().unwrap() = Some(addr_tx);
        let (stdin_tx, stdin_rx) = mpsc::unbounded_channel::<String>();

        let run = run_cli_with_stdin(&cli, &mut client, Some("EOF test"), false, stdin_rx);
        tokio::pin!(run);

        let mut receiver = None;
        let mut addr_rx = addr_rx;
        let receiver = loop {
            tokio::select! {
                biased;
                res = &mut run => panic!("receive ended early: {res:?}"),
                got = &mut addr_rx, if receiver.is_none() => {
                    receiver = Some(got.expect("LAN receiver address"));
                }
                _ = tokio::time::sleep(Duration::from_millis(20)), if receiver.is_some() => {
                    break receiver.take().unwrap();
                }
            }
        };

        // Phone taps; the CLI shows the code and waits for an answer.
        let target = receiver.clone();
        let phone = tokio::spawn(async move {
            let session = velta_transfer::SenderSession::connect(&target, "Phone")
                .await
                .unwrap();
            session.confirm().await
        });
        tokio::time::sleep(Duration::from_millis(1500)).await;
        assert!(!phone.is_finished(), "tap should wait for confirmation");

        // stdin hits EOF (/dev/null or a closed pipe).
        drop(stdin_tx);

        let rejected = tokio::time::timeout(Duration::from_secs(10), async {
            tokio::select! {
                res = &mut run => panic!("receive ended early: {res:?}"),
                res = phone => res.unwrap(),
            }
        })
        .await
        .expect("EOF must reject the pending confirmation instead of spinning");
        let err = rejected.unwrap_err();
        assert!(format!("{err:#}").contains("rejected"), "{err:#}");

        // A later tap is rejected immediately because stdin is closed.
        let target = receiver.clone();
        let later = tokio::spawn(async move {
            let session = velta_transfer::SenderSession::connect(&target, "Phone 2")
                .await
                .unwrap();
            session.confirm().await
        });
        let rejected = tokio::time::timeout(Duration::from_secs(10), async {
            tokio::select! {
                res = &mut run => panic!("receive ended early: {res:?}"),
                res = later => res.unwrap(),
            }
        })
        .await
        .expect("later tap must be rejected while stdin is closed");
        assert!(rejected.is_err());
    }
}

#[cfg(test)]
mod sas_banner_tests {
    use super::sas_prompt_text;

    #[test]
    fn prompt_names_sender_and_both_confirmations_not_phone() {
        let s = sas_prompt_text("ThinkPad", "482 910");
        assert!(s.contains("ThinkPad"));
        assert!(s.contains("482 910"));
        assert!(s.contains("BOTH screens"));
        assert!(s.contains("y + Enter HERE"));
        assert!(
            !s.to_lowercase().contains("phone"),
            "PC-to-PC / PC-to-tablet must not say phone: {s}"
        );
    }
}
