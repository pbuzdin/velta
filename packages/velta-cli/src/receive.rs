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
    pub acceptor: Option<BackupAcceptor>,
    pub lan_host: Option<ReceiverHost>,
    pub tap_rx: Option<mpsc::Receiver<IncomingTap>>,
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

        let (lan_host, tap_rx, lan_active) = if no_lan {
            (None, None, false)
        } else {
            match ReceiverHost::start(label.clone(), qr_text.clone()).await {
                Ok((host, rx)) => (Some(host), Some(rx), true),
                Err(_) => (None, None, false),
            }
        };

        Ok(Self {
            account_id,
            ctx,
            qr_text,
            qr_blocks,
            device_name: label,
            lan_active,
            acceptor: Some(acceptor),
            lan_host,
            tap_rx,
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
        println!("Waiting for Velta on your phone (same Wi-Fi):");
        println!("  1. Scan this QR code in Velta on your phone (QR -> Scan), OR");
        if session.lan_active {
            println!(
                "  2. Open Profile -> Second device on your phone and tap \"{}\" (6-digit PIN).",
                sanitize_line(&session.device_name)
            );
        } else {
            println!("  2. LAN discovery is disabled.");
        }
        println!("Press Ctrl-C to cancel.");
    }

    let mut acceptor = session
        .acceptor
        .take()
        .ok_or_else(|| anyhow!("backup acceptor missing"))?;
    let mut last_pct: Option<u16> = None;
    let mut pending_tap: Option<IncomingTap> = None;
    // One stdin reader for the whole session: per-tap reader threads would
    // outlive a cancelled prompt and eat the next prompt's answer.
    let (stdin_tx, mut stdin_rx) = mpsc::unbounded_channel::<String>();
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
            if has_tap {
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

        tokio::select! {
            res = &mut acceptor => {
                break res;
            }
            _ = tokio::signal::ctrl_c() => {
                break Err(anyhow!("transfer cancelled"));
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
                let Some(tap) = tap else { continue };
                if cli.no_prompt {
                    tap.respond(false);
                    continue;
                }
                let sender = sanitize_line(&tap.sender_name);
                let sas = sanitize_line(&tap.sas);
                if cli.json {
                    println!("{}", json!({"status": "confirm", "sender": sender, "pin": sas}));
                } else {
                    println!("\nIncoming transfer from {sender}");
                    println!("Confirm this 6-digit code matches on your phone: {sas}");
                    print!("Approve transfer? [y/N]: ");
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
                if let Some(line) = line {
                    if let Some(tap) = pending_tap.take() {
                        let approved =
                            matches!(line.trim().to_ascii_lowercase().as_str(), "y" | "yes");
                        tap.respond(approved);
                        if !cli.json {
                            if approved {
                                println!("Confirmed. Waiting for phone to send profile...");
                            } else {
                                println!("Rejected. Still waiting...");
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
            }
            Ok(())
        }
        Err(e) => {
            session.cancel(client).await;
            Err(e)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
}
