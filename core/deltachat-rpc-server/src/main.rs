#![recursion_limit = "256"]
//! Delta Chat core RPC server.
//!
//! It speaks JSON Lines over stdio.
use std::env;
use std::path::PathBuf;
use std::sync::Arc;

use anyhow::{Context as _, Result, anyhow};
use deltachat::constants::DC_VERSION_STR;
use deltachat_jsonrpc::api::{Accounts, CommandApi};
use futures_lite::stream::StreamExt;
use tokio::io::{self, AsyncBufReadExt, BufReader};
use tracing_subscriber::EnvFilter;
use yerpc::RpcServer as _;

#[cfg(target_family = "unix")]
use tokio::signal::unix as signal_unix;

use tokio::sync::RwLock;
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;
use yerpc::{RpcClient, RpcSession};

/// Pins Linux glibc's mmap threshold so that freed message buffers go back to the kernel.
///
/// See M_MMAP_THRESHOLD in <https://man7.org/linux/man-pages/man3/mallopt.3.html>:
/// glibc by default starts with a M_MMAP_THRESHOLD threshold of 128 KiB
/// but raises it to the size of every freed block that exceeds it,
/// up to 32 MiB on 64-bit systems,
/// and trims the heap only from its top end once twice that much is free.
/// Fixating the threshold disables the adjustment: allocations at or above it
/// that the free list cannot satisfy are mmapped and unmapped on free,
/// at the price of the kernel zeroing each such buffer after unmap.
/// Large message processing (allocations above 128KiB) very slightly slows
/// down to the kernel zeroing the buffers, but it's hardly measurable,
/// while overall process memory allocation behaviour significantly improves.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
fn tune_malloc() {
    unsafe {
        libc::mallopt(libc::M_MMAP_THRESHOLD, 128 * 1024);
    }
}

#[cfg(not(all(target_os = "linux", target_env = "gnu")))]
fn tune_malloc() {}

#[tokio::main(flavor = "multi_thread")]
async fn main() {
    tune_malloc();
    // Logs from `log` crate and traces from `tracing` crate
    // are configurable with `RUST_LOG` environment variable
    // and go to stderr to avoid interfering with JSON-RPC using stdout.
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::from_default_env())
        .with_writer(std::io::stderr)
        .init();

    let r = main_impl().await;
    // From tokio documentation:
    // "For technical reasons, stdin is implemented by using an ordinary blocking read on a separate
    // thread, and it is impossible to cancel that read. This can make shutdown of the runtime hang
    // until the user presses enter."
    if let Err(error) = &r {
        log::error!("Error: {error:#}.")
    }
    std::process::exit(if r.is_ok() { 0 } else { 1 });
}

async fn main_impl() -> Result<()> {
    let mut args = env::args_os();
    let _program_name = args.next().context("no command line arguments found")?;
    if let Some(first_arg) = args.next() {
        if first_arg.to_str() == Some("--version") {
            if let Some(arg) = args.next() {
                return Err(anyhow!("Unrecognized argument {arg:?}"));
            }
            eprintln!("{DC_VERSION_STR}");
            return Ok(());
        } else if first_arg.to_str() == Some("--openrpc") {
            if let Some(arg) = args.next() {
                return Err(anyhow!("Unrecognized argument {arg:?}"));
            }
            println!("{}", CommandApi::openrpc_specification()?);
            return Ok(());
        } else {
            return Err(anyhow!("Unrecognized option {first_arg:?}"));
        }
    }
    if let Some(arg) = args.next() {
        return Err(anyhow!("Unrecognized argument {arg:?}"));
    }

    // Install signal handlers early so that the shutdown is graceful starting from here.
    let _ctrl_c = tokio::signal::ctrl_c();
    #[cfg(target_family = "unix")]
    let mut sigterm = signal_unix::signal(signal_unix::SignalKind::terminate())?;

    let path = std::env::var("DC_ACCOUNTS_PATH").unwrap_or_else(|_| "accounts".to_string());
    log::info!("Starting with accounts directory `{path}`.");
    let writable = true;
    let accounts = Accounts::new(PathBuf::from(&path), writable).await?;

    log::info!("Creating JSON-RPC API.");
    let accounts = Arc::new(RwLock::new(accounts));
    let state = CommandApi::from_arc(accounts.clone()).await;

    let (client, mut out_receiver) = RpcClient::new();
    let session = RpcSession::new(client.clone(), state.clone());
    let main_cancel = CancellationToken::new();

    // Payload-free RPC trace state shared by receiver and sender tasks.
    let rpc_trace = std::sync::Arc::new(RpcTraceState::default());

    // Send task prints JSON responses to stdout.
    let cancel = main_cancel.clone();
    let trace = std::sync::Arc::clone(&rpc_trace);
    let send_task: JoinHandle<anyhow::Result<()>> = tokio::spawn(async move {
        let _cancel_guard = cancel.clone().drop_guard();
        loop {
            let message = tokio::select! {
                _ = cancel.cancelled() => break,
                message = out_receiver.next() => match message {
                    None => break,
                    Some(message) => serde_json::to_string(&message)?,
                }
            };
            if log::log_enabled!(log::Level::Trace)
                && let Some(line) = rpc_trace_on_send(&trace, &message)
            {
                log::trace!("{line}");
            }
            println!("{message}");
        }
        Ok(())
    });

    let cancel = main_cancel.clone();
    let sigterm_task: JoinHandle<anyhow::Result<()>> = tokio::spawn(async move {
        #[cfg(target_family = "unix")]
        {
            let _cancel_guard = cancel.clone().drop_guard();
            tokio::select! {
                _ = cancel.cancelled() => (),
                _ = sigterm.recv() => {
                    log::info!("got SIGTERM");
                }
            }
        }
        let _ = cancel;
        Ok(())
    });

    // Receiver task reads JSON requests from stdin.
    let cancel = main_cancel.clone();
    let trace = std::sync::Arc::clone(&rpc_trace);
    let recv_task: JoinHandle<anyhow::Result<()>> = tokio::spawn(async move {
        let _cancel_guard = cancel.clone().drop_guard();
        let stdin = io::stdin();
        let mut lines = BufReader::new(stdin).lines();

        loop {
            let message = tokio::select! {
                _ = cancel.cancelled() => break,
                _ = tokio::signal::ctrl_c() => {
                    log::info!("got ctrl-c event");
                    break;
                }
                message = lines.next_line() => match message? {
                    None => {
                        log::info!("EOF reached on stdin");
                        break;
                    }
                    Some(message) => message,
                }
            };
            if log::log_enabled!(log::Level::Trace) {
                rpc_trace_on_recv(&trace, &message);
            }
            let session = session.clone();
            tokio::spawn(async move {
                session.handle_incoming(&message).await;
            });
        }
        Ok(())
    });

    main_cancel.cancelled().await;
    accounts.read().await.stop_io().await;
    drop(accounts);
    drop(state);
    send_task.await??;
    sigterm_task.await??;
    recv_task.await??;

    Ok(())
}

const RPC_TRACE_MAX_PENDING: usize = 10_000;
const RPC_TRACE_MAX_METHOD_CHARS: usize = 64;

#[derive(Debug, Default)]
struct RpcTraceState {
    pending: std::sync::Mutex<
        std::collections::HashMap<serde_json::Value, (String, std::time::Instant)>,
    >,
}

fn rpc_trace_clean_method(method: &str) -> String {
    method.chars().take(RPC_TRACE_MAX_METHOD_CHARS).collect()
}

/// Records a request's method and start time for completion logging, never its params.
fn rpc_trace_on_recv(state: &RpcTraceState, raw: &str) {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(raw) else {
        return;
    };
    let Some(method) = value.get("method").and_then(|m| m.as_str()) else {
        return;
    };
    let Some(id) = value
        .get("id")
        .filter(|id| id.is_number() || id.is_string())
    else {
        return;
    };
    let Ok(mut pending) = state.pending.lock() else {
        return;
    };
    if pending.len() >= RPC_TRACE_MAX_PENDING {
        return;
    }
    pending.insert(
        id.clone(),
        (rpc_trace_clean_method(method), std::time::Instant::now()),
    );
}

/// Builds a payload-free completion log line: method, duration and result status.
///
/// Error responses log only the numeric code, never `error.message`. Server-initiated
/// messages log only their method and status. Returns `None` when nothing safe to log.
fn rpc_trace_on_send(state: &RpcTraceState, raw: &str) -> Option<String> {
    let value = serde_json::from_str::<serde_json::Value>(raw).ok()?;
    let obj = value.as_object()?;

    if let Some(method) = obj.get("method").and_then(|m| m.as_str()) {
        let method = rpc_trace_clean_method(method);
        return Some(format!("RPC method={method:?} status=server_message"));
    }

    let is_error = obj.get("error").is_some_and(|e| !e.is_null());
    let code = obj
        .get("error")
        .and_then(|e| e.get("code"))
        .and_then(|c| c.as_i64());
    let id = obj.get("id");
    let entry = match (id, state.pending.lock()) {
        (Some(id), Ok(mut pending)) => pending.remove(id),
        _ => None,
    };
    let (method_field, duration_field) = match entry {
        Some((method, started)) => {
            let duration_ms = started.elapsed().as_secs_f64() * 1000.0;
            (
                format!("{method:?}"),
                format!(" duration_ms={duration_ms:.2}"),
            )
        }
        None => ("\"<untracked>\"".to_string(), String::new()),
    };
    match (is_error, code) {
        (true, Some(code)) => Some(format!(
            "RPC method={method_field}{duration_field} status=error code={code}"
        )),
        (true, None) => Some(format!(
            "RPC method={method_field}{duration_field} status=error"
        )),
        (false, _) => Some(format!(
            "RPC method={method_field}{duration_field} status=ok"
        )),
    }
}

#[cfg(test)]
mod rpc_trace_tests {
    use super::*;

    #[test]
    fn test_rpc_trace_never_logs_backup_passphrase_or_result_value() {
        let state = RpcTraceState::default();
        let pass = "BACKUP_PASSPHRASE_S3CR3T_123";
        let secret_val = "PRIVATE_CONFIG_VALUE_98765";
        let req1 = serde_json::json!({
            "jsonrpc": "2.0", "id": 1, "method": "imex", "params": [1, 0, pass, false]
        })
        .to_string();
        rpc_trace_on_recv(&state, &req1);

        let res1 = serde_json::json!({
            "jsonrpc": "2.0", "id": 1, "result": { "token": pass }
        })
        .to_string();
        let line = rpc_trace_on_send(&state, &res1).expect("completion line");
        assert!(line.contains("method=\"imex\""), "{line}");
        assert!(line.contains("duration_ms="), "{line}");
        assert!(line.contains("status=ok"), "{line}");
        assert!(!line.contains(pass) && !line.contains("S3CR3T"), "{line}");

        let req2 = serde_json::json!({
            "jsonrpc": "2.0", "id": 2, "method": "get_ui_config", "params": [1, "ui.k"]
        })
        .to_string();
        rpc_trace_on_recv(&state, &req2);
        let res2 = serde_json::json!({
            "jsonrpc": "2.0", "id": 2, "result": secret_val
        })
        .to_string();
        let line2 = rpc_trace_on_send(&state, &res2).expect("completion line 2");
        assert!(line2.contains("method=\"get_ui_config\""), "{line2}");
        assert!(line2.contains("status=ok"), "{line2}");
        assert!(!line2.contains(secret_val), "{line2}");

        assert!(state.pending.lock().unwrap().is_empty());
        let dup = rpc_trace_on_send(&state, &res1).expect("untracked line");
        assert!(dup.contains("<untracked>") && !dup.contains(pass), "{dup}");
    }

    #[test]
    fn test_rpc_trace_error_logs_status_and_code_not_message() {
        let state = RpcTraceState::default();
        let pw = "SMTP_PASSWORD_zz9SECRET";
        let req = serde_json::json!({
            "jsonrpc": "2.0", "id": "str-id-1", "method": "batch_set_config",
            "params": [1, { "mail_pw": pw }]
        })
        .to_string();
        rpc_trace_on_recv(&state, &req);
        let res = serde_json::json!({
            "jsonrpc": "2.0", "id": "str-id-1",
            "error": { "code": -32602, "message": format!("invalid password {pw}") }
        })
        .to_string();
        let line = rpc_trace_on_send(&state, &res).expect("error line");
        assert!(line.contains("method=\"batch_set_config\""), "{line}");
        assert!(line.contains("duration_ms="), "{line}");
        assert!(line.contains("status=error"), "{line}");
        assert!(line.contains("-32602"), "{line}");
        assert!(
            !line.contains(pw) && !line.contains("invalid password"),
            "{line}"
        );
    }

    #[test]
    fn test_rpc_trace_server_messages_and_hostile_input_never_leak() {
        let state = RpcTraceState::default();
        let srv = serde_json::json!({
            "jsonrpc": "2.0", "method": "EventNotification",
            "params": { "body": "EVENT_SECRET_BODY_42" }
        })
        .to_string();
        let line = rpc_trace_on_send(&state, &srv).expect("server message line");
        assert!(line.contains("EventNotification"), "{line}");
        assert!(line.contains("status=server_message"), "{line}");
        assert!(!line.contains("EVENT_SECRET_BODY_42"), "{line}");

        rpc_trace_on_recv(&state, "not json PASSWORD=raw-secret");
        assert_eq!(rpc_trace_on_send(&state, "garbage SECRET"), None);
        assert_eq!(rpc_trace_on_send(&state, "[1,2,3]"), None);
        assert_eq!(rpc_trace_on_send(&state, "null"), None);
        assert!(state.pending.lock().unwrap().is_empty());

        rpc_trace_on_recv(
            &state,
            &serde_json::json!({"id": [1, 2], "method": "m", "params": []}).to_string(),
        );
        assert!(state.pending.lock().unwrap().is_empty());

        let weird_method = "evil\nmethod\r\nforged";
        rpc_trace_on_recv(
            &state,
            &serde_json::json!({"id": 77, "method": weird_method, "params": []}).to_string(),
        );
        let line = rpc_trace_on_send(
            &state,
            &serde_json::json!({"id": 77, "result": null}).to_string(),
        )
        .expect("newline method line");
        assert!(!line.contains('\n') && !line.contains('\r'), "{line}");
        assert!(line.contains("\\n"), "escaped newline expected: {line}");
    }

    #[test]
    fn test_rpc_trace_pending_map_bounded() {
        let state = RpcTraceState::default();
        {
            let mut pending = state.pending.lock().unwrap();
            for i in 0..RPC_TRACE_MAX_PENDING {
                pending.insert(
                    serde_json::json!(i),
                    ("filler".to_string(), std::time::Instant::now()),
                );
            }
        }
        let secret_method = "overflowMethodSECRET";
        let req = serde_json::json!({
            "jsonrpc": "2.0", "id": 999999, "method": secret_method, "params": ["secret"]
        })
        .to_string();
        rpc_trace_on_recv(&state, &req);
        assert_eq!(state.pending.lock().unwrap().len(), RPC_TRACE_MAX_PENDING);
        let line = rpc_trace_on_send(
            &state,
            &serde_json::json!({"id": 999999, "result": "result-secret"}).to_string(),
        )
        .expect("overflow untracked line");
        assert!(
            !line.contains(secret_method) && !line.contains("result-secret"),
            "{line}"
        );
        assert!(line.contains("status=ok"), "{line}");
    }
}
