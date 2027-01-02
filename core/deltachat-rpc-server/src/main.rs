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

/// The only parts of a JSON-RPC envelope the trace looks at.
///
/// Parameters, results, the error message and data, and every other member are
/// skipped without being materialized, so tracing a multi-MB payload does not
/// build a JSON tree of it. Only a number or string id is kept (as the same
/// serde_json::Value the pending map is keyed by).
#[derive(Debug, Default)]
struct RpcTraceEnvelope {
    /// Some only when method is a string.
    method: Option<String>,
    /// Whether an id member is present (even if null).
    has_id: bool,
    /// Some only when id is a number or a string.
    id: Option<serde_json::Value>,
    /// Whether error is present and not null.
    is_error: bool,
    /// error.code when error is an object whose code is an integer fitting i64.
    error_code: Option<i64>,
}

fn rpc_trace_skip_seq<'de, A: serde::de::SeqAccess<'de>>(seq: &mut A) -> Result<(), A::Error> {
    while seq.next_element::<serde::de::IgnoredAny>()?.is_some() {}
    Ok(())
}

fn rpc_trace_skip_map<'de, A: serde::de::MapAccess<'de>>(map: &mut A) -> Result<(), A::Error> {
    while map
        .next_entry::<serde::de::IgnoredAny, serde::de::IgnoredAny>()?
        .is_some()
    {}
    Ok(())
}

/// A method member: keeps strings, skips anything else.
#[derive(Default)]
struct RpcTraceMethod(Option<String>);

impl<'de> serde::Deserialize<'de> for RpcTraceMethod {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> serde::de::Visitor<'de> for V {
            type Value = RpcTraceMethod;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("any JSON value")
            }
            fn visit_str<E>(self, v: &str) -> Result<RpcTraceMethod, E> {
                Ok(RpcTraceMethod(Some(v.to_owned())))
            }
            fn visit_string<E>(self, v: String) -> Result<RpcTraceMethod, E> {
                Ok(RpcTraceMethod(Some(v)))
            }
            fn visit_unit<E>(self) -> Result<RpcTraceMethod, E> {
                Ok(RpcTraceMethod(None))
            }
            fn visit_none<E>(self) -> Result<RpcTraceMethod, E> {
                Ok(RpcTraceMethod(None))
            }
            fn visit_bool<E>(self, _: bool) -> Result<RpcTraceMethod, E> {
                Ok(RpcTraceMethod(None))
            }
            fn visit_i64<E>(self, _: i64) -> Result<RpcTraceMethod, E> {
                Ok(RpcTraceMethod(None))
            }
            fn visit_u64<E>(self, _: u64) -> Result<RpcTraceMethod, E> {
                Ok(RpcTraceMethod(None))
            }
            fn visit_f64<E>(self, _: f64) -> Result<RpcTraceMethod, E> {
                Ok(RpcTraceMethod(None))
            }
            fn visit_seq<A: serde::de::SeqAccess<'de>>(
                self,
                mut seq: A,
            ) -> Result<RpcTraceMethod, A::Error> {
                rpc_trace_skip_seq(&mut seq)?;
                Ok(RpcTraceMethod(None))
            }
            fn visit_map<A: serde::de::MapAccess<'de>>(
                self,
                mut map: A,
            ) -> Result<RpcTraceMethod, A::Error> {
                rpc_trace_skip_map(&mut map)?;
                Ok(RpcTraceMethod(None))
            }
        }
        deserializer.deserialize_any(V)
    }
}

/// An id member: keeps numbers and strings as serde_json::Value, skips anything else.
#[derive(Default)]
struct RpcTraceId(Option<serde_json::Value>);

impl<'de> serde::Deserialize<'de> for RpcTraceId {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> serde::de::Visitor<'de> for V {
            type Value = RpcTraceId;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("any JSON value")
            }
            fn visit_str<E>(self, v: &str) -> Result<RpcTraceId, E> {
                Ok(RpcTraceId(Some(serde_json::Value::String(v.to_owned()))))
            }
            fn visit_string<E>(self, v: String) -> Result<RpcTraceId, E> {
                Ok(RpcTraceId(Some(serde_json::Value::String(v))))
            }
            fn visit_i64<E>(self, v: i64) -> Result<RpcTraceId, E> {
                Ok(RpcTraceId(Some(serde_json::Value::from(v))))
            }
            fn visit_u64<E>(self, v: u64) -> Result<RpcTraceId, E> {
                Ok(RpcTraceId(Some(serde_json::Value::from(v))))
            }
            fn visit_f64<E>(self, v: f64) -> Result<RpcTraceId, E> {
                Ok(RpcTraceId(
                    serde_json::Number::from_f64(v).map(serde_json::Value::Number),
                ))
            }
            fn visit_unit<E>(self) -> Result<RpcTraceId, E> {
                Ok(RpcTraceId(None))
            }
            fn visit_none<E>(self) -> Result<RpcTraceId, E> {
                Ok(RpcTraceId(None))
            }
            fn visit_bool<E>(self, _: bool) -> Result<RpcTraceId, E> {
                Ok(RpcTraceId(None))
            }
            fn visit_seq<A: serde::de::SeqAccess<'de>>(
                self,
                mut seq: A,
            ) -> Result<RpcTraceId, A::Error> {
                rpc_trace_skip_seq(&mut seq)?;
                Ok(RpcTraceId(None))
            }
            fn visit_map<A: serde::de::MapAccess<'de>>(
                self,
                mut map: A,
            ) -> Result<RpcTraceId, A::Error> {
                rpc_trace_skip_map(&mut map)?;
                Ok(RpcTraceId(None))
            }
        }
        deserializer.deserialize_any(V)
    }
}

/// An integer code member: keeps integers fitting i64, like Value::as_i64.
#[derive(Default)]
struct RpcTraceCode(Option<i64>);

impl<'de> serde::Deserialize<'de> for RpcTraceCode {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> serde::de::Visitor<'de> for V {
            type Value = RpcTraceCode;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("any JSON value")
            }
            fn visit_i64<E>(self, v: i64) -> Result<RpcTraceCode, E> {
                Ok(RpcTraceCode(Some(v)))
            }
            fn visit_u64<E>(self, v: u64) -> Result<RpcTraceCode, E> {
                Ok(RpcTraceCode(i64::try_from(v).ok()))
            }
            fn visit_unit<E>(self) -> Result<RpcTraceCode, E> {
                Ok(RpcTraceCode(None))
            }
            fn visit_none<E>(self) -> Result<RpcTraceCode, E> {
                Ok(RpcTraceCode(None))
            }
            fn visit_bool<E>(self, _: bool) -> Result<RpcTraceCode, E> {
                Ok(RpcTraceCode(None))
            }
            fn visit_f64<E>(self, _: f64) -> Result<RpcTraceCode, E> {
                Ok(RpcTraceCode(None))
            }
            fn visit_str<E>(self, _: &str) -> Result<RpcTraceCode, E> {
                Ok(RpcTraceCode(None))
            }
            fn visit_string<E>(self, _: String) -> Result<RpcTraceCode, E> {
                Ok(RpcTraceCode(None))
            }
            fn visit_seq<A: serde::de::SeqAccess<'de>>(
                self,
                mut seq: A,
            ) -> Result<RpcTraceCode, A::Error> {
                rpc_trace_skip_seq(&mut seq)?;
                Ok(RpcTraceCode(None))
            }
            fn visit_map<A: serde::de::MapAccess<'de>>(
                self,
                mut map: A,
            ) -> Result<RpcTraceCode, A::Error> {
                rpc_trace_skip_map(&mut map)?;
                Ok(RpcTraceCode(None))
            }
        }
        deserializer.deserialize_any(V)
    }
}

/// An error member: present and non-null means an error; reads code from objects.
#[derive(Default)]
struct RpcTraceError {
    is_error: bool,
    code: Option<i64>,
}

impl RpcTraceError {
    fn present() -> Self {
        RpcTraceError {
            is_error: true,
            code: None,
        }
    }
}

impl<'de> serde::Deserialize<'de> for RpcTraceError {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> serde::de::Visitor<'de> for V {
            type Value = RpcTraceError;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("any JSON value")
            }
            fn visit_unit<E>(self) -> Result<RpcTraceError, E> {
                Ok(RpcTraceError::default())
            }
            fn visit_none<E>(self) -> Result<RpcTraceError, E> {
                Ok(RpcTraceError::default())
            }
            fn visit_bool<E>(self, _: bool) -> Result<RpcTraceError, E> {
                Ok(RpcTraceError::present())
            }
            fn visit_i64<E>(self, _: i64) -> Result<RpcTraceError, E> {
                Ok(RpcTraceError::present())
            }
            fn visit_u64<E>(self, _: u64) -> Result<RpcTraceError, E> {
                Ok(RpcTraceError::present())
            }
            fn visit_f64<E>(self, _: f64) -> Result<RpcTraceError, E> {
                Ok(RpcTraceError::present())
            }
            fn visit_str<E>(self, _: &str) -> Result<RpcTraceError, E> {
                Ok(RpcTraceError::present())
            }
            fn visit_string<E>(self, _: String) -> Result<RpcTraceError, E> {
                Ok(RpcTraceError::present())
            }
            fn visit_seq<A: serde::de::SeqAccess<'de>>(
                self,
                mut seq: A,
            ) -> Result<RpcTraceError, A::Error> {
                rpc_trace_skip_seq(&mut seq)?;
                Ok(RpcTraceError::present())
            }
            fn visit_map<A: serde::de::MapAccess<'de>>(
                self,
                mut map: A,
            ) -> Result<RpcTraceError, A::Error> {
                let mut code = None;
                while let Some(key) = map.next_key::<RpcTraceKey>()? {
                    if key.0 == RpcTraceKeyKind::Code {
                        code = map.next_value::<RpcTraceCode>()?.0;
                    } else {
                        map.next_value::<serde::de::IgnoredAny>()?;
                    }
                }
                Ok(RpcTraceError {
                    is_error: true,
                    code,
                })
            }
        }
        deserializer.deserialize_any(V)
    }
}

#[derive(PartialEq)]
enum RpcTraceKeyKind {
    Method,
    Id,
    Error,
    Code,
    Other,
}

struct RpcTraceKey(RpcTraceKeyKind);

impl<'de> serde::Deserialize<'de> for RpcTraceKey {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> serde::de::Visitor<'de> for V {
            type Value = RpcTraceKey;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("an object key")
            }
            fn visit_str<E>(self, v: &str) -> Result<RpcTraceKey, E> {
                Ok(RpcTraceKey(match v {
                    "method" => RpcTraceKeyKind::Method,
                    "id" => RpcTraceKeyKind::Id,
                    "error" => RpcTraceKeyKind::Error,
                    "code" => RpcTraceKeyKind::Code,
                    _ => RpcTraceKeyKind::Other,
                }))
            }
        }
        deserializer.deserialize_str(V)
    }
}

impl<'de> serde::Deserialize<'de> for RpcTraceEnvelope {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> serde::de::Visitor<'de> for V {
            type Value = RpcTraceEnvelope;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("a JSON-RPC object")
            }
            fn visit_map<A: serde::de::MapAccess<'de>>(
                self,
                mut map: A,
            ) -> Result<RpcTraceEnvelope, A::Error> {
                let mut env = RpcTraceEnvelope::default();
                // Duplicate members: the last one wins, as in serde_json::Value.
                while let Some(key) = map.next_key::<RpcTraceKey>()? {
                    match key.0 {
                        RpcTraceKeyKind::Method => {
                            env.method = map.next_value::<RpcTraceMethod>()?.0;
                        }
                        RpcTraceKeyKind::Id => {
                            env.has_id = true;
                            env.id = map.next_value::<RpcTraceId>()?.0;
                        }
                        RpcTraceKeyKind::Error => {
                            let error = map.next_value::<RpcTraceError>()?;
                            env.is_error = error.is_error;
                            env.error_code = error.code;
                        }
                        RpcTraceKeyKind::Code | RpcTraceKeyKind::Other => {
                            map.next_value::<serde::de::IgnoredAny>()?;
                        }
                    }
                }
                Ok(env)
            }
        }
        deserializer.deserialize_map(V)
    }
}

/// Parses only the envelope fields the trace needs; None for invalid JSON or non-objects.
fn rpc_trace_parse(raw: &str) -> Option<RpcTraceEnvelope> {
    serde_json::from_str::<RpcTraceEnvelope>(raw).ok()
}

/// Records a request's method and start time for completion logging, never its params.
fn rpc_trace_on_recv(state: &RpcTraceState, raw: &str) {
    let Some(env) = rpc_trace_parse(raw) else {
        return;
    };
    let Some(method) = env.method else {
        return;
    };
    let Some(id) = env.id else {
        return;
    };
    let Ok(mut pending) = state.pending.lock() else {
        return;
    };
    if pending.len() >= RPC_TRACE_MAX_PENDING {
        return;
    }
    pending.insert(
        id,
        (rpc_trace_clean_method(&method), std::time::Instant::now()),
    );
}

/// Builds a payload-free completion log line: method, duration and result status.
///
/// Error responses log only the numeric code, never the error message. Server-initiated
/// messages log only their method and status. Returns None when nothing safe to log.
fn rpc_trace_on_send(state: &RpcTraceState, raw: &str) -> Option<String> {
    let env = rpc_trace_parse(raw)?;

    if let Some(method) = env.method.as_deref() {
        let method = rpc_trace_clean_method(method);
        return Some(format!("RPC method={method:?} status=server_message"));
    }

    let entry = match (env.has_id, state.pending.lock()) {
        (true, Ok(mut pending)) => env.id.as_ref().and_then(|id| pending.remove(id)),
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
    match (env.is_error, env.error_code) {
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

    /// The previous serde_json::Value-based implementation, kept as an oracle.
    mod legacy {
        use super::super::*;

        pub fn on_recv(state: &RpcTraceState, raw: &str) {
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

        pub fn on_send(state: &RpcTraceState, raw: &str) -> Option<String> {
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
                Some((method, _started)) => (format!("{method:?}"), String::new()),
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
    }

    fn pending_keys(state: &RpcTraceState) -> Vec<String> {
        let mut keys: Vec<String> = state
            .pending
            .lock()
            .unwrap()
            .iter()
            .map(|(k, (m, _))| format!("{k}={m}"))
            .collect();
        keys.sort();
        keys
    }

    fn strip_duration(line: Option<String>) -> Option<String> {
        line.map(|l| match (l.find(" duration_ms="), l.find(" status=")) {
            (Some(a), Some(b)) if a < b => format!("{}{}", &l[..a], &l[b..]),
            _ => l,
        })
    }

    #[test]
    fn test_rpc_trace_minimal_parse_matches_value_parse() {
        let big = "x".repeat(200_000);
        let cases: Vec<String> = vec![
            r#"{"jsonrpc":"2.0","id":1,"method":"get_config","params":[1,"a"]}"#.into(),
            r#"{"jsonrpc":"2.0","id":"abc","method":"m","params":[]}"#.into(),
            r#"{"jsonrpc":"2.0","id":1.5,"method":"m"}"#.into(),
            r#"{"jsonrpc":"2.0","id":1.0,"method":"m"}"#.into(),
            r#"{"jsonrpc":"2.0","id":-7,"method":"m"}"#.into(),
            r#"{"jsonrpc":"2.0","id":18446744073709551615,"method":"m"}"#.into(),
            r#"{"jsonrpc":"2.0","id":1e3,"method":"m"}"#.into(),
            r#"{"jsonrpc":"2.0","id":null,"method":"m"}"#.into(),
            r#"{"jsonrpc":"2.0","id":true,"method":"m"}"#.into(),
            r#"{"jsonrpc":"2.0","id":[1],"method":"m"}"#.into(),
            r#"{"jsonrpc":"2.0","id":{"a":1},"method":"m"}"#.into(),
            r#"{"jsonrpc":"2.0","method":"m"}"#.into(),
            r#"{"jsonrpc":"2.0","id":1,"method":5}"#.into(),
            r#"{"jsonrpc":"2.0","id":1,"method":null}"#.into(),
            r#"{"jsonrpc":"2.0","id":1,"method":["m"]}"#.into(),
            r#"{"jsonrpc":"2.0","id":1,"method":{"m":1}}"#.into(),
            r#"{"id":1,"method":"first","method":"second"}"#.into(),
            r#"{"id":1,"method":"first","method":3}"#.into(),
            r#"{"id":1,"id":"two","method":"m"}"#.into(),
            r#"{"id":1,"id":null,"method":"m"}"#.into(),
            r#"{"id":1,"meth\u006fd":"escaped-key"}"#.into(),
            r#"{"jsonrpc":"2.0","id":1,"result":null}"#.into(),
            r#"{"jsonrpc":"2.0","id":"abc","result":{"x":[1,2,{"y":null}]}}"#.into(),
            r#"{"jsonrpc":"2.0","id":1.5,"result":1}"#.into(),
            r#"{"jsonrpc":"2.0","id":1.0,"result":1}"#.into(),
            r#"{"jsonrpc":"2.0","id":null,"result":1}"#.into(),
            r#"{"jsonrpc":"2.0","id":[1],"result":1}"#.into(),
            r#"{"jsonrpc":"2.0","result":1}"#.into(),
            r#"{"jsonrpc":"2.0","id":1,"error":{"code":-32602,"message":"bad"}}"#.into(),
            r#"{"jsonrpc":"2.0","id":"abc","error":{"code":1.5}}"#.into(),
            r#"{"jsonrpc":"2.0","id":1,"error":{"code":18446744073709551615}}"#.into(),
            r#"{"jsonrpc":"2.0","id":1,"error":{"code":"x"}}"#.into(),
            r#"{"jsonrpc":"2.0","id":1,"error":{"code":-1,"code":-2}}"#.into(),
            r#"{"jsonrpc":"2.0","id":1,"error":{"message":"m","data":{"code":3}}}"#.into(),
            r#"{"jsonrpc":"2.0","id":1,"error":null}"#.into(),
            r#"{"jsonrpc":"2.0","id":1,"error":"str"}"#.into(),
            r#"{"jsonrpc":"2.0","id":1,"error":5}"#.into(),
            r#"{"jsonrpc":"2.0","id":1,"error":[]}"#.into(),
            r#"{"jsonrpc":"2.0","id":1,"error":{"code":-1},"error":null}"#.into(),
            r#"{"jsonrpc":"2.0","id":1,"error":null,"error":{"code":-3}}"#.into(),
            r#"{"jsonrpc":"2.0","method":"Event","params":{"a":1},"id":1}"#.into(),
            r#"{"jsonrpc":"2.0","method":null,"id":1,"result":2}"#.into(),
            r#"{}"#.into(),
            r#"[]"#.into(),
            r#"[1,2]"#.into(),
            r#"null"#.into(),
            r#""str""#.into(),
            r#"5"#.into(),
            r#"not json"#.into(),
            r#"{"id":1,"method":"m"} trailing"#.into(),
            r#"{"id":1,"method":"m""#.into(),
            format!(r#"{{"id":2,"method":"big","params":["{big}"]}}"#),
            format!(r#"{{"id":2,"result":"{big}"}}"#),
            format!(r#"{{"id":"abc","error":{{"code":-32000,"message":"{big}"}}}}"#),
            format!(r#"{{"method":"Event","params":{{"blob":"{big}"}}}}"#),
        ];
        for req in &cases {
            for res in &cases {
                let new_state = RpcTraceState::default();
                let old_state = RpcTraceState::default();
                rpc_trace_on_recv(&new_state, req);
                legacy::on_recv(&old_state, req);
                assert_eq!(
                    pending_keys(&new_state),
                    pending_keys(&old_state),
                    "recv {req:.80}"
                );
                let new_line = strip_duration(rpc_trace_on_send(&new_state, res));
                let old_line = strip_duration(legacy::on_send(&old_state, res));
                assert_eq!(new_line, old_line, "send req={req:.80} res={res:.80}");
                assert_eq!(
                    pending_keys(&new_state),
                    pending_keys(&old_state),
                    "after send"
                );
            }
        }
    }

    #[test]
    fn test_rpc_trace_large_params_and_result_ignored() {
        let state = RpcTraceState::default();
        let big = "BLOBDATA".repeat(500_000); // ~4 MB
        let req = format!(
            r#"{{"jsonrpc":"2.0","id":"big-1","method":"send_msg","params":[1,{{"file":"{big}"}}]}}"#
        );
        rpc_trace_on_recv(&state, &req);
        assert_eq!(
            pending_keys(&state),
            vec![r#""big-1"=send_msg"#.to_string()]
        );
        let res = format!(r#"{{"jsonrpc":"2.0","id":"big-1","result":"{big}"}}"#);
        let line = rpc_trace_on_send(&state, &res).expect("completion line");
        assert!(
            line.starts_with(r#"RPC method="send_msg" duration_ms="#),
            "{line:.200}"
        );
        assert!(line.ends_with(" status=ok"), "{line:.200}");
        assert!(!line.contains("BLOBDATA"));

        rpc_trace_on_recv(&state, r#"{"jsonrpc":"2.0","id":9,"method":"get_backup"}"#);
        let err = format!(
            r#"{{"jsonrpc":"2.0","id":9,"error":{{"code":-32001,"message":"{big}","data":"{big}"}}}}"#
        );
        let line = rpc_trace_on_send(&state, &err).expect("error line");
        assert!(line.contains(r#"method="get_backup""#), "{line:.200}");
        assert!(line.ends_with(" status=error code=-32001"), "{line:.200}");
        assert!(!line.contains("BLOBDATA"));
        assert!(state.pending.lock().unwrap().is_empty());
    }
}
