#!/usr/bin/env python3
"""apply-core-patches.py — Velta's quilt for the vendored chatmail core.

Every Velta change inside the vendored `core/` tree MUST be an op in PATCHES
below (VENDORISSUES.MD documents the intent of each numbered patch).
Re-vendoring upstream replaces the whole `core/` tree; this tool re-inserts
the ops, proves they are in, and proves nothing else differs from upstream.

An op is: file, id, applied (a marker string that occurs in the op's own
inserted text and proves the op is in), anchor (exact upstream text), text
(the block to insert), where ("after" | "before" | "replace" the anchor),
occ (1-based occurrence of the anchor, for deliberately ambiguous anchors).

Modes (run from anywhere; paths resolve against the repo root):
  apply                 insert every op whose marker is missing (default).
                        Fails (exit 1) if an anchor is gone — the upstream
                        shape changed: port the op by hand, then fix PATCHES.
  verify                every op's marker must be present; exit 1 otherwise.
                        A missing marker is a failure whether or not the
                        anchor still exists (the old tool silently skipped
                        ops whose marker AND anchor were both gone).
  tree-check            whole-tree check: pristine upstream + `apply` must
                        equal the vendored tree byte-for-byte (CRLF/LF-only
                        differences tolerated outside test-data/, where
                        upstream's .gitattributes keeps bytes verbatim).
                        Any file outside the quilt's declared files that
                        differs, any extra or missing file, or any drift in
                        a declared file fails (exit 1). Git-ignored paths
                        are skipped.
      --upstream DIR    pristine upstream tree (e.g. an extracted tag tarball)
      --fetch           download github.com/chatmail/core tag v<version>
                        (version read from core/Cargo.toml) into a temp dir
  self-test             run the tool's own unit tests (no network, temp dirs)

Common option: --core DIR  operate on another core tree (default: <repo>/core).
"""
import argparse, io, os, shutil, subprocess, sys, tarfile, tempfile, urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DEFAULT_CORE = os.path.join(ROOT, "core")
UPSTREAM_REPO = "chatmail/core"

# Each op's `file` is relative to the repo root and always starts with
# "core/" (mapped onto --core). Keep ops minimal; one marker per op, and the
# marker must occur in the op's own `text` (lint-checked).
PATCHES = [
    dict(
        id='#1177 rpc server trace tasks (rpc-server main.rs)',
        file='core/deltachat-rpc-server/src/main.rs',
        applied='rpc_trace_on_recv(&trace, &message)',
        anchor=r"""    // Send task prints JSON responses to stdout.
    let cancel = main_cancel.clone();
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
            log::trace!("RPC send {message}");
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
            log::trace!("RPC recv {message}");
            let session = session.clone();
            tokio::spawn(async move {
                session.handle_incoming(&message).await;
            });
        }
        Ok(())
    });

""",
        where='replace',
        text=r"""    // Payload-free RPC trace state shared by receiver and sender tasks.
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

""",
    ),
    dict(
        id='#1177 rpc trace helpers and tests (rpc-server main.rs)',
        file='core/deltachat-rpc-server/src/main.rs',
        applied='fn rpc_trace_on_send(',
        anchor=r"""    drop(accounts);
    drop(state);
    send_task.await??;
    sigterm_task.await??;
    recv_task.await??;

    Ok(())
}
""",
        where='after',
        text=r"""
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
""",
    ),
    # ---- VENDORISSUES #7 (animated WebP) RETIRED at core 2.63.0: upstream
    # chatmail/core#8777 (in 2.63.0) keeps animated WebPs byte-exact via the
    # real decoder's has_animation() (avatars still flatten — deliberate).
    # Do not re-add.

    # ---- VENDORISSUES #10 (#79): expose the SMTP loop's bound transport ----
    # Temporary until chatmail/core#8798 ships a client-facing API.
    dict(
        id="#10 Smtp struct field (smtp.rs)",
        file="core/src/smtp.rs",
        applied="pub(crate) sending_transport: std::sync::Arc<std::sync::atomic::AtomicU32>,",
        anchor="    pub(crate) connectivity: ConnectivityStore,\n",
        where="after",
        text="""
    /// Velta patch (#79, re-apply on core upgrades): the transport the SMTP
    /// loop is currently bound to, shared so the connectivity HTML (which
    /// only sees `SmtpConnectionState`) can report failover. 0 = not
    /// connected. Written on connect/disconnect, read by
    /// `get_connectivity_html`.
    pub(crate) sending_transport: std::sync::Arc<std::sync::atomic::AtomicU32>,
""",
    ),
    dict(
        # Upstream 2.64.0 (smtp::Connection refactor) drops the whole
        # Connection in disconnect(); this op only clears the shared handle
        # (anchored on the end of disconnect()).
        id="#10 disconnect clears the handle (smtp.rs)",
        file="core/src/smtp.rs",
        applied=".store(0, std::sync::atomic::Ordering::SeqCst);",
        anchor="    }\n\n    /// Return true if smtp was connected but is not known",
        where="before",
        text="""        self.sending_transport
            .store(0, std::sync::atomic::Ordering::SeqCst);
""",
    ),
    dict(
        id="#10 connect success sets the handle (smtp.rs)",
        file="core/src/smtp.rs",
        applied=".store(transport_id, std::sync::atomic::Ordering::SeqCst);",
        # 2.64.0: upstream's success arm is `Ok(()) => return Ok(()),`
        # (transport_id now lives in smtp::Connection).
        anchor="                Ok(()) => return Ok(()),\n",
        where="replace",
        text="""                Ok(()) => {
                    self.sending_transport
                        .store(transport_id, std::sync::atomic::Ordering::SeqCst);
                    return Ok(());
                }
""",
    ),
    dict(
        id="#10 ConnectionState field (scheduler.rs)",
        file="core/src/scheduler.rs",
        applied="    /// Velta patch (#79): transport the SMTP loop is bound to (0 = none).",
        anchor="    /// Mutex to pass connectivity info between IMAP/SMTP threads and the API\n    connectivity: ConnectivityStore,\n",
        where="after",
        text="""    /// Velta patch (#79): transport the SMTP loop is bound to (0 = none).
    sending_transport: std::sync::Arc<std::sync::atomic::AtomicU32>,
""",
    ),
    dict(
        id="#10 SmtpConnectionState::new clones the handle (scheduler.rs, occurrence 1)",
        file="core/src/scheduler.rs",
        applied="let sending_transport = handlers.connection.sending_transport.clone();",
        anchor="        let state = ConnectionState {\n",
        where="before",
        occ=1,
        text="""        // Velta patch (#79): shared handle to the SMTP loop's bound
        // transport, so the connectivity HTML can report actual failover.
        let sending_transport = handlers.connection.sending_transport.clone();

""",
    ),
    dict(
        id="#10 SmtpConnectionState literal passes the handle (scheduler.rs, occurrence 1)",
        file="core/src/scheduler.rs",
        applied="            sending_transport,\n",
        anchor="            connectivity: handlers.connection.connectivity.clone(),\n",
        where="after",
        occ=1,
        text="""            sending_transport,
""",
    ),
    dict(
        id="#10 sending_transport accessor (scheduler.rs)",
        file="core/src/scheduler.rs",
        applied="pub(crate) fn sending_transport(&self)",
        anchor="        let conn = SmtpConnectionState { state };\n\n        (conn, handlers)\n    }\n",
        where="after",
        text="""
    /// Transport the SMTP loop is currently bound to (0 = none). Velta #79.
    pub(crate) fn sending_transport(&self) -> u32 {
        self.state
            .sending_transport
            .load(std::sync::atomic::Ordering::SeqCst)
    }
""",
    ),
    dict(
        id="#10 ImapConnectionState literal needs the field too (scheduler.rs, occurrence 2)",
        file="core/src/scheduler.rs",
        applied="sending_transport: std::sync::Arc::new(std::sync::atomic::AtomicU32::new(0)),",
        anchor="            connectivity: handlers.connection.connectivity.clone(),\n",
        where="after",
        occ=2,
        text="""            sending_transport: std::sync::Arc::new(std::sync::atomic::AtomicU32::new(0)),
""",
    ),
    dict(
        id="#10 connectivity html captures the id (scheduler/connectivity.rs)",
        file="core/src/scheduler/connectivity.rs",
        applied="let (folders_states, smtp, sending_transport_id) = match *lock {",
        anchor="    let (folders_states, smtp) = match *lock {\n",
        where="replace",
        text="""    let (folders_states, smtp, sending_transport_id) = match *lock {
""",
    ),
    dict(
        id="#10 connectivity html tuple carries the id out (scheduler/connectivity.rs)",
        file="core/src/scheduler/connectivity.rs",
        applied="                sched.smtp.sending_transport(),\n",
        anchor="                sched.smtp.state.connectivity.clone(),\n",
        where="after",
        text="""                // Velta patch (#79): transport the SMTP loop is bound to,
                // read while the scheduler lock is held.
                sched.smtp.sending_transport(),
""",
    ),
    dict(
        id="#10 outgoing section emits smtp-via (scheduler/connectivity.rs)",
        file="core/src/scheduler/connectivity.rs",
        applied='class=\\"smtp-via\\"',
        anchor='        ret += &*escaper::encode_minimal(&detailed.to_string_smtp(self));\n',
        where="after",
        text="""        // Velta patch (#79, re-apply on core upgrades): report which
        // transport the SMTP loop is actually bound to, so clients can mark
        // the real sending relay (failover may differ from the pin).
        if sending_transport_id > 0 {
            let sending_addr: Option<String> = self
                .sql
                .query_row(
                    "SELECT addr FROM transports WHERE id=?",
                    (sending_transport_id,),
                    |row| row.get(0),
                )
                .await
                .ok();
            if let Some(addr) = sending_addr {
                ret += &format!(
                    "<span class=\\"smtp-via\\">{}</span>",
                    escaper::encode_minimal(&addr)
                );
            }
        }
""",
    ),
    dict(
        id="#10 test: disconnect clears the shared handle (smtp_tests.rs)",
        file="core/src/smtp/smtp_tests.rs",
        applied="async fn test_velta_disconnect_clears_sending_transport()",
        anchor="use crate::transport;\n",
        where="after",
        text="""
// Velta patch (#10/#79): the connectivity HTML's smtp-via marker reads the
// shared handle; a disconnected loop must report "not bound" (0).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_disconnect_clears_sending_transport() -> Result<()> {
    let mut smtp = super::Smtp::new();
    let handle = smtp.sending_transport.clone();
    handle.store(7, std::sync::atomic::Ordering::SeqCst);
    smtp.disconnect();
    assert_eq!(handle.load(std::sync::atomic::Ordering::SeqCst), 0);
    assert!(smtp.connection.is_none());
    Ok(())
}
""",
    ),

    # ---- VENDORISSUES #11: user-pinned send transport ("Use for sending") ----
    # Keyed by the Velta-owned ui config `ui.velta.send_transport` (transport
    # addr), NOT configured_addr — chatmail/core#8711 removes ConfiguredAddr.
    # Pinned transport first, then upstream's most-recently-successful order
    # (#8771) as failover; a pin that failed to connect within
    # VELTA_PIN_BACKOFF drops behind the most recently successful transport.
    dict(
        id="#11 Smtp remembers connect failures (smtp.rs)",
        file="core/src/smtp.rs",
        applied="pub(crate) velta_connect_failed: std::collections::BTreeMap<u32, tools::Time>,",
        anchor="    pub(crate) last_send_error: Option<String>,\n",
        where="after",
        text="""
    /// Velta patch (#11): when each transport last failed to connect (cleared
    /// on success). A pinned send transport that failed within
    /// `VELTA_PIN_BACKOFF` is tried second, not first.
    pub(crate) velta_connect_failed: std::collections::BTreeMap<u32, tools::Time>,
""",
    ),
    dict(
        id="#11 pinned send transport ordering (smtp.rs)",
        file="core/src/smtp.rs",
        applied="pub(crate) const VELTA_SEND_TRANSPORT_KEY: &str = \"ui.velta.send_transport\";",
        anchor="/// Returns transports with their IDs in the order in which they should be tried.\nasync fn sorted_transports(context: &Context) -> Result<Vec<(u32, ConfiguredLoginParam)>> {\n",
        where="replace",
        text="""/// Velta patch (#11, re-apply on core upgrades): ui config key holding the
/// address of the transport the user chose for sending ("Use for sending").
/// Velta-owned so upstream's removal of `ConfiguredAddr` (#8711) can't break
/// it. Unset, empty, or naming a removed transport = no pin.
pub(crate) const VELTA_SEND_TRANSPORT_KEY: &str = "ui.velta.send_transport";

/// Velta patch (#11): how long a pinned transport that failed to connect
/// yields to the most recently successful one. Bounds the cost of a dead pin
/// to one connect timeout per window; after it the pin is tried first again.
pub(crate) const VELTA_PIN_BACKOFF: std::time::Duration = std::time::Duration::from_secs(300);

/// Velta patch (#11): id of the pinned send transport, if the pin names an
/// existing transport.
pub(crate) async fn velta_pinned_transport(context: &Context) -> Result<Option<u32>> {
    let Some(addr) = context
        .get_ui_config(VELTA_SEND_TRANSPORT_KEY)
        .await?
        .map(|addr| addr.trim().to_lowercase())
        .filter(|addr| !addr.is_empty())
    else {
        return Ok(None);
    };
    context
        .sql
        .query_get_value("SELECT id FROM transports WHERE addr=?", (addr,))
        .await
}

/// Velta patch (#11): whether the pin is backing off after a recent connect
/// failure.
fn velta_pin_backed_off(
    connect_failed: &std::collections::BTreeMap<u32, tools::Time>,
    pin: u32,
) -> bool {
    connect_failed
        .get(&pin)
        .is_some_and(|failed_at| time_elapsed(failed_at) < VELTA_PIN_BACKOFF)
}

/// Velta patch (#11, core 2.64+): the server rejected a send on this
/// transport. Upstream records an `smtp_failure` row and disconnects so the
/// next connect falls back to another transport; back the pin off for
/// VELTA_PIN_BACKOFF too, so the pin does not override that fallback. The
/// pin is retried once the backoff expires or after it connects again.
fn velta_note_send_failure(
    failed: &mut std::collections::BTreeMap<u32, tools::Time>,
    transport_id: u32,
) {
    let now = tools::Time::now();
    failed.insert(transport_id, now);
}

/// Velta patch (#11, core 2.64+): the in-memory backoff is lost on restart,
/// but upstream's `smtp_failure` row survives until the transport sends
/// successfully again. If the pin has an active failure row and no backoff
/// entry yet, start the backoff now instead of letting the pin win.
async fn velta_seed_send_failure(
    context: &Context,
    pin: Option<u32>,
    failed: &mut std::collections::BTreeMap<u32, tools::Time>,
) -> Result<()> {
    let Some(pin) = pin else { return Ok(()) };
    if failed.contains_key(&pin) {
        return Ok(());
    }
    if context
        .sql
        .exists(
            "SELECT COUNT(*) FROM smtp_failure WHERE transport_id=?",
            (pin,),
        )
        .await?
    {
        failed.insert(pin, tools::Time::now());
    }
    Ok(())
}

/// Velta patch (#11): moves the pinned transport to the front of upstream's
/// order — or to second place, behind the most recently successful
/// transport, while it is backing off.
fn velta_pin_first(
    transports: &mut Vec<(u32, ConfiguredLoginParam)>,
    pin: Option<u32>,
    connect_failed: &std::collections::BTreeMap<u32, tools::Time>,
) {
    let Some(pin) = pin else { return };
    let Some(pos) = transports.iter().position(|(id, _)| *id == pin) else {
        return;
    };
    let entry = transports.remove(pos);
    let at = if velta_pin_backed_off(connect_failed, pin) {
        transports.len().min(1)
    } else {
        0
    };
    transports.insert(at, entry);
}

/// Returns transports with their IDs in the order in which they should be
/// tried: the user's pinned send transport first (Velta patch #11), then
/// upstream's most-recently-successful order. Test-only since the patch:
/// `connect_configured` also applies the connect-failure backoff.
#[cfg(test)]
async fn sorted_transports(context: &Context) -> Result<Vec<(u32, ConfiguredLoginParam)>> {
    let mut transports = upstream_sorted_transports(context).await?;
    let pin = velta_pinned_transport(context).await?;
    velta_pin_first(&mut transports, pin, &Default::default());
    Ok(transports)
}

/// Upstream's order (most recently successful first), unchanged body.
async fn upstream_sorted_transports(context: &Context) -> Result<Vec<(u32, ConfiguredLoginParam)>> {
""",
    ),
    dict(
        id="#11 a live connection yields to the pin (smtp.rs)",
        file="core/src/smtp.rs",
        applied="Pinned send transport {pin} differs from bound transport {bound}, reconnecting.",
        anchor="""        if self.is_connected() {
            return Ok(());
        }

        self.connectivity.set_connecting(context);
""",
        where="before",
        text="""        // Velta patch (#11): the user pinned another transport (or the pin's
        // backoff expired) — drop the live connection so the next connect
        // tries the pin first.
        let velta_pin = velta_pinned_transport(context).await?;
        velta_seed_send_failure(context, velta_pin, &mut self.velta_connect_failed).await?;
        let bound = self.connection.as_ref().map(|c| c.transport_id);
        if let (Some(pin), Some(bound)) = (velta_pin, bound)
            && pin != bound
            && !velta_pin_backed_off(&self.velta_connect_failed, pin)
        {
            info!(
                context,
                "Pinned send transport {pin} differs from bound transport {bound}, reconnecting."
            );
            self.disconnect();
        }

""",
    ),
    dict(
        id="#11 connect loop uses the pinned order (smtp.rs)",
        file="core/src/smtp.rs",
        applied="velta_pin_first(&mut transports, velta_pin, &self.velta_connect_failed);",
        anchor="        for (transport_id, lp) in sorted_transports(context).await? {\n",
        where="replace",
        text="""        // Velta patch (#11): pinned transport first unless backing off.
        let mut transports = upstream_sorted_transports(context).await?;
        velta_pin_first(&mut transports, velta_pin, &self.velta_connect_failed);
        for (transport_id, lp) in transports {
""",
    ),
    dict(
        id="#11 connect success clears the failure (smtp.rs)",
        file="core/src/smtp.rs",
        applied="self.velta_connect_failed.remove(&transport_id);",
        anchor="                        .store(transport_id, std::sync::atomic::Ordering::SeqCst);\n",
        where="after",
        text="""                    self.velta_connect_failed.remove(&transport_id);
""",
    ),
    dict(
        id="#11 connect failure is remembered (smtp.rs)",
        file="core/src/smtp.rs",
        applied=".insert(transport_id, tools::Time::now());",
        anchor="""                        "Failed to connect to SMTP transport {transport_id}: {err:#}."
                    );
""",
        where="after",
        text="""                    self.velta_connect_failed
                        .insert(transport_id, tools::Time::now());
""",
    ),
    dict(
        id="#11 tests (smtp_tests.rs)",
        file="core/src/smtp/smtp_tests.rs",
        applied="async fn test_velta_pinned_send_transport()",
        anchor="use crate::transport;\n",
        where="after",
        text="""
// Velta patch (#11): "Use for sending" pins a transport via the ui config
// key; the pin goes first, upstream's recency order is the failover.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_pinned_send_transport() -> Result<()> {
    let mut tcm = TestContextManager::new();
    let t = &tcm.unconfigured().await;

    transport::add_pseudo_transport(t, "foo@example.net").await?;
    transport::add_pseudo_transport(t, "bar@example.net").await?;
    transport::add_pseudo_transport(t, "baz@example.net").await?;
    let transports = super::sorted_transports(t).await?;
    let [(id_foo, _), (id_bar, _), (id_baz, _)] = transports[..] else {
        panic!("Unexpected number of transports");
    };
    super::record_success(t, id_baz).await?;
    let ids = |v: Vec<(u32, crate::transport::ConfiguredLoginParam)>| {
        v.into_iter().map(|(id, _)| id).collect::<Vec<_>>()
    };

    // No pin: upstream order (most recently successful first).
    assert_eq!(
        ids(super::sorted_transports(t).await?),
        [id_baz, id_foo, id_bar]
    );

    // Pin wins over recency (case-insensitive addr).
    t.set_ui_config(super::VELTA_SEND_TRANSPORT_KEY, Some("Bar@Example.net"))
        .await?;
    assert_eq!(super::velta_pinned_transport(t).await?, Some(id_bar));
    assert_eq!(
        ids(super::sorted_transports(t).await?),
        [id_bar, id_baz, id_foo]
    );

    // A pin naming a removed/unknown transport is ignored.
    t.set_ui_config(super::VELTA_SEND_TRANSPORT_KEY, Some("gone@example.net"))
        .await?;
    assert_eq!(super::velta_pinned_transport(t).await?, None);
    assert_eq!(
        ids(super::sorted_transports(t).await?),
        [id_baz, id_foo, id_bar]
    );

    // Empty = unset.
    t.set_ui_config(super::VELTA_SEND_TRANSPORT_KEY, Some(""))
        .await?;
    assert_eq!(super::velta_pinned_transport(t).await?, None);
    Ok(())
}

// Velta patch (#11): a pin that just failed to connect drops behind the most
// recently successful transport; once VELTA_PIN_BACKOFF passed (or the pin
// connected again) it is first again.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_pin_backoff() -> Result<()> {
    let mut tcm = TestContextManager::new();
    let t = &tcm.unconfigured().await;

    transport::add_pseudo_transport(t, "foo@example.net").await?;
    transport::add_pseudo_transport(t, "bar@example.net").await?;
    transport::add_pseudo_transport(t, "baz@example.net").await?;
    let transports = super::sorted_transports(t).await?;
    let [(id_foo, _), (id_bar, _), (id_baz, _)] = transports[..] else {
        panic!("Unexpected number of transports");
    };
    super::record_success(t, id_baz).await?;
    let upstream = super::upstream_sorted_transports(t).await?;
    let order = |pin, failed: &std::collections::BTreeMap<u32, crate::tools::Time>| {
        let mut v = upstream.clone();
        super::velta_pin_first(&mut v, pin, failed);
        v.into_iter().map(|(id, _)| id).collect::<Vec<_>>()
    };
    let mut failed = std::collections::BTreeMap::new();

    assert_eq!(order(Some(id_bar), &failed), [id_bar, id_baz, id_foo]);

    // Just failed: behind the most recently successful transport.
    failed.insert(id_bar, crate::tools::Time::now());
    assert!(super::velta_pin_backed_off(&failed, id_bar));
    assert_eq!(order(Some(id_bar), &failed), [id_baz, id_bar, id_foo]);

    // Backoff expired: first again.
    let long_ago =
        crate::tools::Time::now() - super::VELTA_PIN_BACKOFF - std::time::Duration::from_secs(1);
    failed.insert(id_bar, long_ago);
    assert!(!super::velta_pin_backed_off(&failed, id_bar));
    assert_eq!(order(Some(id_bar), &failed), [id_bar, id_baz, id_foo]);

    // A single transport stays first even while backing off.
    let mut only = vec![upstream[0].clone()];
    failed.insert(upstream[0].0, crate::tools::Time::now());
    super::velta_pin_first(&mut only, Some(upstream[0].0), &failed);
    assert_eq!(only.len(), 1);
    Ok(())
}

// Velta patch (#11, core 2.64+): when the pinned transport rejects a send,
// upstream's smtp_failure fallback wins; the pin is retried after the
// backoff expires, and a successful send clears the failure for good.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_pin_yields_to_send_failure() -> Result<()> {
    let mut tcm = TestContextManager::new();
    let t = &tcm.unconfigured().await;

    transport::add_pseudo_transport(t, "foo@example.net").await?;
    transport::add_pseudo_transport(t, "bar@example.net").await?;
    transport::add_pseudo_transport(t, "baz@example.net").await?;
    let transports = super::upstream_sorted_transports(t).await?;
    let [(id_foo, _), (id_bar, _), (id_baz, _)] = transports[..] else {
        panic!("Unexpected number of transports");
    };
    super::record_success(t, id_baz).await?;
    t.set_ui_config(super::VELTA_SEND_TRANSPORT_KEY, Some("bar@example.net"))
        .await?;
    let pin = super::velta_pinned_transport(t).await?;
    assert_eq!(pin, Some(id_bar));
    let order = |upstream: Vec<(u32, crate::transport::ConfiguredLoginParam)>,
                 failed: &std::collections::BTreeMap<u32, crate::tools::Time>| {
        let mut v = upstream;
        super::velta_pin_first(&mut v, pin, failed);
        v.into_iter().map(|(id, _)| id).collect::<Vec<_>>()
    };

    // Pin rejected a send: upstream records the failure, the send path
    // backs the pin off -> fallback (most recently successful) goes first.
    super::record_failure(t, id_bar).await?;
    let mut failed = std::collections::BTreeMap::new();
    super::velta_note_send_failure(&mut failed, id_bar);
    assert_eq!(
        order(super::upstream_sorted_transports(t).await?, &failed),
        [id_baz, id_bar, id_foo]
    );

    // After a restart the backoff map is empty, but the smtp_failure row is
    // still active: the pin must not override it.
    let mut fresh = std::collections::BTreeMap::new();
    assert_eq!(
        order(super::upstream_sorted_transports(t).await?, &fresh),
        [id_bar, id_baz, id_foo],
        "without seeding the pin would win"
    );
    super::velta_seed_send_failure(t, pin, &mut fresh).await?;
    assert!(super::velta_pin_backed_off(&fresh, id_bar));
    assert_eq!(
        order(super::upstream_sorted_transports(t).await?, &fresh),
        [id_baz, id_bar, id_foo]
    );

    // Backoff expired: the pin is retried first again.
    let long_ago =
        crate::tools::Time::now() - super::VELTA_PIN_BACKOFF - std::time::Duration::from_secs(1);
    failed.insert(id_bar, long_ago);
    assert_eq!(
        order(super::upstream_sorted_transports(t).await?, &failed),
        [id_bar, id_baz, id_foo]
    );

    // A successful send on the pin clears the failure row: nothing to seed.
    super::record_success(t, id_bar).await?;
    let mut after = std::collections::BTreeMap::new();
    super::velta_seed_send_failure(t, pin, &mut after).await?;
    assert!(after.is_empty());
    assert_eq!(
        order(super::upstream_sorted_transports(t).await?, &after),
        [id_bar, id_baz, id_foo]
    );
    Ok(())
}
""",
    ),

    dict(
        id="#11 send rejection backs the pin off (smtp.rs)",
        file="core/src/smtp.rs",
        applied="velta_note_send_failure(&mut smtp.velta_connect_failed, transport_id);",
        anchor="""            let res = match err {
                async_smtp::error::Error::Permanent(ref response) => {
""",
        where="before",
        text="""            // Velta patch (#11): upstream just recorded an smtp_failure and
            // will fall back to another transport; do not let the pin
            // override that until its backoff expires.
            if matches!(
                err,
                async_smtp::error::Error::Permanent(_) | async_smtp::error::Error::Transient(_)
            ) {
                velta_note_send_failure(&mut smtp.velta_connect_failed, transport_id);
            }

""",
    ),

    # ---- VENDORISSUES #12 (#42/#25 P8): bounded background_fetch ----
    # Originally 78df479; silently dropped by the 2.63.0 re-vendor (2aac743)
    # because it never was a quilt op. Restored here.
    dict(
        id="#12 background_fetch bounds the wait and restarts I/O (context.rs)",
        file="core/src/context.rs",
        applied="background_fetch: work not done within 10s, restarting IO to drop a stale connection.",
        anchor="""            self.scheduler.interrupt_inbox_idle().await;
            let include_smtp = false;
            self.wait_for_work_done(include_smtp).await;
""",
        where="replace",
        text="""            self.scheduler.interrupt_inbox_idle().await;
            let include_smtp = false;
            // Velta patch (#12, #42/#25 P8, re-apply on core upgrades): bound
            // the wait. After the interrupt, the fetch runs on the existing
            // session; if that socket died quietly (NAT timeout, Doze
            // freezer), the read blocks for up to `crate::net::TIMEOUT`
            // before erroring, so a push wake-up would wait out the stale
            // connection instead of delivering. If the fetch does not finish
            // quickly, restart IO so the wake-up reconnects on fresh sockets.
            if tokio::time::timeout(
                std::time::Duration::from_secs(10),
                self.wait_for_work_done(include_smtp),
            )
            .await
            .is_err()
            {
                warn!(
                    self,
                    "background_fetch: work not done within 10s, restarting IO to drop a stale connection."
                );
                // Velta #165: run the restart in its own task. The caller
                // (Accounts::background_fetch) wraps this in a timeout, and a
                // restart dropped between stop and start left IO stopped
                // until the user restarted core by hand; maybe_network is
                // a no-op on a stopped scheduler.
                let ctx = self.clone();
                tokio::spawn(async move { ctx.restart_io_if_running().await })
                    .await
                    .ok();
                self.wait_for_work_done(include_smtp).await;
            }
""",
    ),

    # ---- #225 UnifiedPush clear and lifecycle sync ----
    dict(
        id="#225 explicit push subscriber state (push.rs)",
        file="core/src/push.rs",
        applied="struct PushSubscriberState",
        anchor="""#[derive(Debug, Clone, Default)]
pub struct PushSubscriber {
    device_token: Arc<parking_lot::RwLock<Option<String>>>,
}
""",
        where="replace",
        text="""#[derive(Debug, Clone, Default)]
pub struct PushSubscriber {
    state: Arc<parking_lot::RwLock<PushSubscriberState>>,
}

#[derive(Debug, Clone, Default)]
struct PushSubscriberState {
    device_token: Option<String>,
    revision: u64,
    clear_requested: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PushDeviceTokenUpdate {
    pub(crate) device_token: Option<String>,
    pub(crate) revision: u64,
    pub(crate) clear_requested: bool,
}
""",
    ),
    dict(
        id="#225 explicit push subscriber clear (push.rs)",
        file="core/src/push.rs",
        applied="state.clear_requested = true;",
        anchor="""    pub(crate) fn set_device_token(&self, token: &str) {
        *self.device_token.write() = Some(token.to_string());
    }

    /// Retrieves device token.
""",
        where="replace",
        text="""    pub(crate) fn set_device_token(&self, token: &str) {
        let mut state = self.state.write();
        state.device_token = Some(token.to_string());
        state.revision = state.revision.saturating_add(1);
        state.clear_requested = false;
    }

    /// Clears the in-memory token and asks active IMAP sessions to delete the
    /// server-side metadata entry.
    pub(crate) fn clear_device_token(&self) {
        let mut state = self.state.write();
        state.device_token = None;
        state.revision = state.revision.saturating_add(1);
        state.clear_requested = true;
    }

    /// Retrieves device token.
""",
    ),
    dict(
        id="#225 push subscriber update snapshot (push.rs)",
        file="core/src/push.rs",
        applied="pub(crate) fn update(&self) -> PushDeviceTokenUpdate",
        anchor="""    pub(crate) fn device_token(&self) -> Option<String> {
        self.device_token.read().clone()
    }
""",
        where="replace",
        text="""    pub(crate) fn device_token(&self) -> Option<String> {
        self.state.read().device_token.clone()
    }

    pub(crate) fn update(&self) -> PushDeviceTokenUpdate {
        let state = self.state.read();
        PushDeviceTokenUpdate {
            device_token: state.device_token.clone(),
            revision: state.revision,
            clear_requested: state.clear_requested,
        }
    }
""",
    ),
    dict(
        id="#225 push subscriber clear test (push.rs)",
        file="core/src/push.rs",
        applied="fn test_clear_device_token_does_not_publish_an_empty_token()",
        anchor="""        assert_eq!(device_token, "some-token");
    }

    #[test]
    fn test_pad_device_token() {
""",
        where="replace",
        text="""        assert_eq!(device_token, "some-token");
    }

    #[test]
    fn test_clear_device_token_does_not_publish_an_empty_token() {
        let push_subscriber = PushSubscriber::new();
        push_subscriber.set_device_token("some-token");
        push_subscriber.clear_device_token();

        assert_eq!(push_subscriber.device_token(), None);
        let update = push_subscriber.update();
        assert_eq!(update.device_token, None);
        assert!(update.clear_requested);
    }

    #[test]
    fn test_pad_device_token() {
""",
    ),
    dict(
        id="#225 push token revision (session.rs)",
        file="core/src/imap/session.rs",
        applied="pub(crate) push_token_revision: Option<u64>,",
        anchor="""    /// True if storing the device token on the relay
    /// was already attempted on this connection.
    pub(crate) push_token_registered: bool,
""",
        where="replace",
        text="""    /// Last push-token update attempted on this connection.
    pub(crate) push_token_revision: Option<u64>,
""",
    ),
    dict(
        id="#225 push token revision initialization (session.rs)",
        file="core/src/imap/session.rs",
        applied="push_token_revision: None,",
        anchor="            push_token_registered: false,\n",
        where="replace",
        text="            push_token_revision: None,\n",
    ),
    dict(
        id="#225 accounts clear push token (accounts.rs)",
        file="core/src/accounts.rs",
        applied="cannot clear push device token: no accounts configured",
        anchor="""    /// Sets notification token for Apple Push Notification service.
    pub fn set_push_device_token(&self, token: &str) -> Result<()> {
        self.push_subscriber.set_device_token(token);
        Ok(())
    }
""",
        where="replace",
        text="""    /// Sets notification token for Apple Push Notification service.
    pub fn set_push_device_token(&self, token: &str) -> Result<()> {
        ensure!(!token.is_empty(), "push device token must not be empty");
        self.push_subscriber.set_device_token(token);
        Ok(())
    }

    /// Clears the notification token and asks running IMAP sessions to remove
    /// `/private/devicetoken` metadata.
    pub async fn clear_push_device_token(&self) -> Result<bool> {
        ensure!(
            !self.accounts.is_empty(),
            "cannot clear push device token: no accounts configured"
        );

        let mut had_token = self.push_subscriber.device_token().is_some();
        for account in self.accounts.values() {
            if account
                .get_config(crate::config::Config::DeviceToken)
                .await?
                .is_some()
                || account
                    .get_config(crate::config::Config::EncryptedDeviceToken)
                    .await?
                    .is_some()
            {
                had_token = true;
            }
            account
                .set_config_internal(crate::config::Config::DeviceToken, None)
                .await?;
            account
                .set_config_internal(crate::config::Config::EncryptedDeviceToken, None)
                .await?;
        }
        if had_token {
            self.push_subscriber.clear_device_token();
            for account in self.accounts.values() {
                account.restart_io_if_running().await;
            }
        }
        Ok(had_token)
    }
""",
    ),
    dict(
        id="#225 accounts clear push token tests (accounts.rs)",
        file="core/src/accounts.rs",
        applied="test_clear_push_device_token_requires_an_account",
        anchor="""    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_account_new_empty_existing_dir() {
""",
        where="before",
        text="""    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_clear_push_device_token_requires_an_account() {
        let dir = tempfile::tempdir().unwrap();
        let accounts = Accounts::new(dir.path().join("accounts"), true)
            .await
            .unwrap();

        let err = accounts.clear_push_device_token().await.unwrap_err();
        assert!(err.to_string().contains("no accounts configured"));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_clear_push_device_token_removes_in_memory_token() {
        let dir = tempfile::tempdir().unwrap();
        let mut accounts = Accounts::new(dir.path().join("accounts"), true)
            .await
            .unwrap();
        accounts.add_account().await.unwrap();
        accounts.set_push_device_token("webpush:token").unwrap();

        assert!(accounts.clear_push_device_token().await.unwrap());
        assert_eq!(accounts.push_subscriber.device_token(), None);
    }

""",
    ),
    dict(
        id="#225 delete relay push metadata (imap.rs)",
        file="core/src/imap.rs",
        applied='let command = "SETMETADATA \\"INBOX\\" (/private/devicetoken NIL)";',
        anchor="""        // `update_metadata` ran before and computed `supports_push`.
        if self.push_token_registered
            || !context
                .metadata
                .read()
                .await
                .get(&self.transport_id())
                .is_some_and(|metadata| metadata.supports_push)
        {
            return Ok(());
        }

        let Some(device_token) = context.push_subscriber.device_token() else {
            return Ok(());
        };

        let transport_id = self.transport_id();
""",
        where="replace",
        text="""        let update = context.push_subscriber.update();
        if self.push_token_revision == Some(update.revision) {
            return Ok(());
        }

        let transport_id = self.transport_id();
        if update.clear_requested {
            if !self.capabilities.can_metadata {
                warn!(
                    context,
                    "Transport {transport_id}: Cannot delete push device token: server does not support IMAP METADATA."
                );
                self.push_token_revision = Some(update.revision);
                return Ok(());
            }

            self.push_token_revision = Some(update.revision);
            let command = "SETMETADATA \\"INBOX\\" (/private/devicetoken NIL)";
            if let Err(err) = self.run_command_and_check_ok(command).await {
                warn!(
                    context,
                    "Transport {transport_id}: Failed to delete device token: {err:#}."
                );
            } else {
                info!(
                    context,
                    "Transport {transport_id}: Push device token deleted."
                );
            }
            return Ok(());
        }

        let Some(device_token) = update.device_token else {
            return Ok(());
        };
        // `update_metadata` ran before and computed `supports_push`.
        if !context
            .metadata
            .read()
            .await
            .get(&self.transport_id())
            .is_some_and(|metadata| metadata.supports_push)
        {
            return Ok(());
        }
""",
    ),
    dict(
        id="#225 mark push token update attempted (imap.rs)",
        file="core/src/imap.rs",
        applied="Velta #225: do not retry this push update on this connection.",
        anchor="""        // If the token cannot be stored we must not retry
        // on every IMAP loop iteration / register_token invocation.
        self.push_token_registered = true;
""",
        where="replace",
        text="""        // Velta #225: do not retry this push update on this connection.
        self.push_token_revision = Some(update.revision);
""",
    ),

    # ---- VENDORISSUES #13 (UnifiedPush diagnostics): push-token events ----
    # Originally f133237; silently dropped by the 2.63.0 re-vendor (2aac743).
    # app.js's Diagnostics chat matches these Info/Warning texts.
    dict(
        id="#13 register_token emits accepted/rejected events (imap.rs)",
        file="core/src/imap.rs",
        applied="push notifications registered — the relay will wake the app on new mail",
        anchor="""                "Transport {transport_id}: Failed to store device token: {err:#}."
            );
        }
""",
        where="replace",
        text="""                "Transport {transport_id}: Failed to store device token: {err:#}."
            );
            // Velta patch (#13, re-apply on core upgrades): surface the
            // per-relay push availability to the UI (the Diagnostics chat
            // shows Info/Warning events): a relay that rejects the token
            // means no push wake-ups for that account.
            // Velta #110: name the relay (addr) so the Relays modal can mark
            // it "(U)" — list_transports carries no transport ids.
            let addr = velta_transport_addr(context, transport_id).await;
            context.emit_event(EventType::Warning(format!(
                "Transport {transport_id} ({addr}): relay did not accept the push token ({err:#}) — no push notifications for this relay"
            )));
        } else {
            let addr = velta_transport_addr(context, transport_id).await;
            context.emit_event(EventType::Info(format!(
                "Transport {transport_id} ({addr}): push notifications registered — the relay will wake the app on new mail"
            )));
        }
""",
    ),

    # ---- VENDORISSUES #13 / #110: transport id -> addr for the push events ----
    dict(
        id="#13 velta_transport_addr helper (imap.rs)",
        file="core/src/imap.rs",
        applied="async fn velta_transport_addr(",
        anchor="impl Session {\n    /// Returns success if we successfully set the flag",
        where="before",
        text="""/// Velta patch (#13/#110): the relay address of a transport id, for the
/// push-registration events (empty when unknown).
async fn velta_transport_addr(context: &Context, transport_id: u32) -> String {
    context
        .sql
        .query_get_value::<String>("SELECT addr FROM transports WHERE id=?", (transport_id,))
        .await
        .ok()
        .flatten()
        .unwrap_or_default()
}

""",
    ),
    # ---- VENDORISSUES #14: reply-thread queries (chat view N-replies chip
    # ---- + thread overlay). SQL lives in chat.rs; api.rs wraps it.
    dict(
        id="#14 reply-thread queries (chat.rs)",
        file="core/src/chat.rs",
        applied="Velta #14 reply-thread queries",
        # Anchored on the doc comment so `/// Returns true if device
        # message…` stays attached to was_device_msg_ever_added.
        anchor="/// Returns true if device message with a given label was ever added to the device chat.\n",
        where="before",
        text="""// Velta #14 reply-thread queries: the chat view's "N replies" chip and
// thread overlay. Replies are messages whose mime_in_reply_to carries the
// quoted message's rfc724_mid (set by Message::set_quote). Every message
// carries In-Reply-To (the chat's latest message), so only rows with a quote
// param (`q`) that are not forwards (`a`) count; incoming headers keep their
// <angle brackets>, hence the TRIM. Hidden rows (send_edit_request's own
// copy quotes the original) are not replies. Scoped to the chat on both sides so
// cross-chat Message-ID collisions cannot bleed in.
/// Returns the ids of the messages in `chat_id` that quote `message_id`
/// (its replies), oldest first. Forwards are not counted as replies.
pub async fn get_reply_ids(
    context: &Context,
    chat_id: ChatId,
    message_id: MsgId,
) -> Result<Vec<MsgId>> {
    let Some(rfc724_mid) = context
        .sql
        .query_get_value::<String>("SELECT rfc724_mid FROM msgs WHERE id=?", (message_id,))
        .await?
    else {
        return Ok(Vec::new());
    };
    context
        .sql
        .query_map_vec(
            "SELECT id FROM msgs replies \\
             WHERE chat_id=? AND TRIM(mime_in_reply_to, '<> ')=? AND (char(10) || replies.param) GLOB '*' || char(10) || 'q=*' \\
             AND (char(10) || replies.param) NOT GLOB '*' || char(10) || 'a=*' AND replies.hidden=0 \\
             ORDER BY timestamp, id",
            (chat_id, rfc724_mid),
            |row| {
                let id: MsgId = row.get(0)?;
                Ok(id)
            },
        )
        .await
}

/// Returns `(quoted message id, reply count)` for every message in `chat_id`
/// that has at least one reply (a quoting, non-forwarded message in the same chat).
pub async fn get_reply_counts(context: &Context, chat_id: ChatId) -> Result<Vec<(MsgId, u32)>> {
    context
        .sql
        .query_map_vec(
            "SELECT quoted.id, COUNT(replies.id) \\
             FROM msgs replies \\
             JOIN msgs quoted ON quoted.rfc724_mid = TRIM(replies.mime_in_reply_to, '<> ') \\
             WHERE replies.chat_id=? AND quoted.chat_id=? AND (char(10) || replies.param) GLOB '*' || char(10) || 'q=*' \\
             AND (char(10) || replies.param) NOT GLOB '*' || char(10) || 'a=*' AND replies.hidden=0 \\
             AND replies.mime_in_reply_to IS NOT NULL AND replies.mime_in_reply_to != '' \\
             GROUP BY quoted.id",
            (chat_id, chat_id),
            |row| {
                let id: MsgId = row.get(0)?;
                let n: u32 = row.get(1)?;
                Ok((id, n))
            },
        )
        .await
}

""",
    ),
    dict(
        id="#14 reply-thread queries (api.rs)",
        file="core/deltachat-jsonrpc/src/api.rs",
        applied="Velta #14 reply-thread queries (see chat.rs get_reply_ids)",
        anchor="    async fn get_message_html(&self, account_id: u32, message_id: u32) -> Result<Option<String>> {\n",
        where="before",
        text="""    // Velta #14 reply-thread queries (see chat.rs get_reply_ids).
    async fn get_reply_ids(
        &self,
        account_id: u32,
        chat_id: u32,
        message_id: u32,
    ) -> Result<Vec<u32>> {
        let ctx = self.get_context(account_id).await?;
        let ids =
            deltachat::chat::get_reply_ids(&ctx, ChatId::new(chat_id), MsgId::new(message_id))
                .await?;
        Ok(ids.iter().map(|id| id.to_u32()).collect())
    }

    // Velta #14 reply-thread queries: quoted msg id -> reply count.
    async fn get_reply_counts(
        &self,
        account_id: u32,
        chat_id: u32,
    ) -> Result<std::collections::HashMap<u32, u32>> {
        let ctx = self.get_context(account_id).await?;
        let pairs = deltachat::chat::get_reply_counts(&ctx, ChatId::new(chat_id)).await?;
        let mut out = std::collections::HashMap::new();
        for (id, n) in pairs {
            out.insert(id.to_u32(), n);
        }
        Ok(out)
    }

""",
    ),
    # ---- VENDORISSUES #15: per-transport relay capabilities for the UI ----
    # The scheduler already fetches per-transport IMAP METADATA
    # (/shared/vendor/deltachat/turn + /appversions): TURN credentials for
    # calls, the relay's iroh relay URL, supports_push, app_versions.
    # Nothing exposed it — clients cannot show which relay does calls /
    # push / iroh / web (cmcall detects the same TURN signal behaviorally).
    # Exposes it keyed by the transport's email address (the key JS already
    # holds from list_transports).
    dict(
        id="#15 BTreeMap import (transport.rs)",
        file="core/src/transport.rs",
        applied="use std::collections::BTreeMap;",
        anchor="use std::fmt;\n",
        where="before",
        text="""use std::collections::BTreeMap;
""",
    ),
    dict(
        id="#15 UnresolvedIceServer import (transport.rs)",
        file="core/src/transport.rs",
        applied="use crate::calls::UnresolvedIceServer;",
        anchor="use crate::config::Config;\n",
        where="before",
        text="""use crate::calls::UnresolvedIceServer;
""",
    ),
    dict(
        id="#15 TransportServerMetadata + Context::get_server_metadata (transport.rs)",
        file="core/src/transport.rs",
        applied="pub struct TransportServerMetadata {",
        anchor=(
            "pub(crate) async fn purge_transport_caches(context: &Context, transport_id: u32) {\n"
            "    context.quota.write().await.remove(&transport_id);\n"
            "    context.metadata.write().await.remove(&transport_id);\n"
            "}\n"
        ),
        where="after",
        text="""
/// Relay capabilities of one transport, as advertised over IMAP METADATA
/// (Velta #15).
#[derive(Debug, Serialize)]
pub struct TransportServerMetadata {
    /// iroh relay URL advertised by the relay, if any.
    pub iroh_relay: Option<String>,

    /// True if the relay accepts push device tokens.
    pub supports_push: bool,

    /// True if the relay handed out TURN credentials for calls.
    pub has_turn: bool,

    /// Relay app versions, raw JSON string, if advertised.
    pub app_versions: Option<String>,

    /// IMAP METADATA `/shared/comment`.
    pub comment: Option<String>,

    /// IMAP METADATA `/shared/admin`.
    pub admin: Option<String>,
}

impl Context {
    /// Returns relay capabilities per transport, keyed by the transport's
    /// email address. Transports the scheduler has not connected to yet are
    /// absent from the map. Velta #15.
    pub async fn get_server_metadata(&self) -> Result<BTreeMap<String, TransportServerMetadata>> {
        let rows: Vec<(u32, String)> = self
            .sql
            .query_map_vec("SELECT id, addr FROM transports", (), |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .await?;
        let metadata = self.metadata.read().await;
        let mut out = BTreeMap::new();
        for (id, addr) in rows {
            let Some(m) = metadata.get(&id) else {
                continue;
            };
            out.insert(
                addr,
                TransportServerMetadata {
                    iroh_relay: m.iroh_relay.as_ref().map(|url| url.to_string()),
                    supports_push: m.supports_push,
                    has_turn: m
                        .ice_servers
                        .iter()
                        .any(|s| matches!(s, UnresolvedIceServer::Turn { .. })),
                    app_versions: m.app_versions.clone(),
                    comment: m.comment.clone(),
                    admin: m.admin.clone(),
                },
            );
        }
        Ok(out)
    }
}
""",
    ),
    dict(
        id="#225 set_push_device_token (api.rs)",
        file="core/deltachat-jsonrpc/src/api.rs",
        applied="async fn set_push_device_token(",
        anchor=(
            "    async fn add_account(&self) -> Result<u32> {\n"
            "        self.accounts.write().await.add_account().await\n"
            "    }\n"
        ),
        where="after",
        text="""
    /// Velta: register the push device token (the `webpush:<url>|<pubkey>|<auth>`
    /// serialization) for every account; the core treats it as opaque, encrypts
    /// it to the notifier key and registers it via IMAP METADATA when io runs.
    /// Formerly a `velta_set_push_device_token` shim intercept (#225).
    async fn set_push_device_token(&self, token: String) -> Result<()> {
        self.accounts.read().await.set_push_device_token(&token)
    }

    /// Velta: explicitly clear the device token and remove relay metadata on
    /// connected IMAP sessions. Empty strings are never sent or encrypted.
    async fn clear_push_device_token(&self) -> Result<bool> {
        self.accounts.read().await.clear_push_device_token().await
    }
""",
    ),
    dict(
        id="#15 JsonrpcTransportServerMetadata import (api.rs)",
        file="core/deltachat-jsonrpc/src/api.rs",
        applied="use types::login_param::JsonrpcTransportServerMetadata;",
        anchor="use types::login_param::EnteredLoginParam;\n",
        where="after",
        text="""use types::login_param::JsonrpcTransportServerMetadata;
""",
    ),
    dict(
        id="#15 get_server_metadata (api.rs)",
        file="core/deltachat-jsonrpc/src/api.rs",
        applied="async fn get_server_metadata(",
        anchor=(
            "    async fn list_transports(&self, account_id: u32) -> Result<Vec<EnteredLoginParam>> {\n"
            "        let ctx = self.get_context(account_id).await?;\n"
            "        let res = ctx\n"
            "            .list_transports()\n"
            "            .await?\n"
            "            .into_iter()\n"
            "            .map(|t| t.into())\n"
            "            .collect();\n"
            "        Ok(res)\n"
            "    }\n"
        ),
        where="after",
        text="""
    /// Returns relay capabilities per transport address, as advertised by the
    /// relays over IMAP METADATA: the iroh relay URL, whether push device
    /// tokens are accepted, whether TURN credentials for calls were handed
    /// out, and the relay's app versions. Transports the scheduler has not
    /// connected to yet are absent. Velta #15.
    async fn get_server_metadata(
        &self,
        account_id: u32,
    ) -> Result<BTreeMap<String, JsonrpcTransportServerMetadata>> {
        let ctx = self.get_context(account_id).await?;
        let meta = ctx.get_server_metadata().await?;
        Ok(meta
            .into_iter()
            .map(|(addr, m)| {
                (
                    addr,
                    JsonrpcTransportServerMetadata {
                        iroh_relay: m.iroh_relay,
                        supports_push: m.supports_push,
                        has_turn: m.has_turn,
                        app_versions: m.app_versions,
                        comment: m.comment,
                        admin: m.admin,
                    },
                )
            })
            .collect())
    }
""",
    ),
    dict(
        id="#15 JsonrpcTransportServerMetadata (types/login_param.rs)",
        file="core/deltachat-jsonrpc/src/api/types/login_param.rs",
        applied="pub struct JsonrpcTransportServerMetadata {",
        anchor=(
            "impl<T> IntoOption<T> for T\n"
            "where\n"
            "    T: Default + std::cmp::PartialEq,\n"
            "{\n"
            "    fn into_option(self) -> Option<T> {\n"
            "        if self == T::default() {\n"
            "            None\n"
            "        } else {\n"
            "            Some(self)\n"
            "        }\n"
            "    }\n"
            "}\n"
        ),
        where="after",
        text="""
/// Relay capabilities of one transport, as advertised over IMAP METADATA.
#[derive(Serialize, Deserialize, TypeDef, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct JsonrpcTransportServerMetadata {
    /// iroh relay URL advertised by the relay, if any.
    pub iroh_relay: Option<String>,

    /// True if the relay accepts push device tokens.
    pub supports_push: bool,

    /// True if the relay handed out TURN credentials for calls.
    pub has_turn: bool,

    /// Relay app versions, raw JSON string, if advertised.
    pub app_versions: Option<String>,

    /// IMAP METADATA `/shared/comment`.
    pub comment: Option<String>,

    /// IMAP METADATA `/shared/admin`.
    pub admin: Option<String>,
}
""",
    ),
    # ---- VENDORISSUES #16: IDLE / COMPRESS / recipient limit per relay ----
    # Extends #15 (must stay after its ops: the transport/api/login_param
    # anchors are #15's own inserted text). The IMAP capabilities are only
    # known per session, so update_metadata (runs after every IMAP connect)
    # records them into ServerMetadata; None until the first connection.
    # max_smtp_rcpt_to was already parsed by upstream, just never exposed.
    dict(
        id="#16 ServerMetadata IMAP capability fields (imap.rs)",
        file="core/src/imap.rs",
        applied="pub velta_can_idle: Option<bool>,",
        anchor="    /// Consumed by get_app_versions().\n    pub app_versions: Option<String>,\n",
        where="after",
        text="""
    /// Velta #16: IMAP IDLE capability seen on the last connection;
    /// None until the transport has connected.
    pub velta_can_idle: Option<bool>,

    /// Velta #16: IMAP COMPRESS=DEFLATE capability seen on the last
    /// connection; None until the transport has connected.
    pub velta_can_compress: Option<bool>,
""",
    ),
    dict(
        id="#16 update_metadata reads the session capabilities (imap.rs)",
        file="core/src/imap.rs",
        applied="let velta_caps = (",
        anchor="        let mut lock = context.metadata.write().await;\n        let transport_id = self.transport_id();\n",
        where="after",
        text="""        // Velta #16: capabilities of this session, recorded below.
        let velta_caps = (
            Some(self.capabilities.can_idle),
            Some(self.capabilities.can_compress),
        );
""",
    ),
    dict(
        id="#16 update_metadata refreshes known entries (imap.rs)",
        file="core/src/imap.rs",
        applied="(old_metadata.velta_can_idle, old_metadata.velta_can_compress) = velta_caps;",
        anchor="        if let Some(old_metadata) = lock.get_mut(&transport_id) {\n",
        where="after",
        text="""            (old_metadata.velta_can_idle, old_metadata.velta_can_compress) = velta_caps;
""",
    ),
    dict(
        id="#16 update_metadata fills new entries (imap.rs)",
        file="core/src/imap.rs",
        applied="velta_can_idle: velta_caps.0,",
        anchor="                ice_servers_expiration_timestamp,\n                app_versions,\n            },\n",
        where="replace",
        text="""                ice_servers_expiration_timestamp,
                app_versions,
                velta_can_idle: velta_caps.0,
                velta_can_compress: velta_caps.1,
            },
""",
    ),
    dict(
        id="#16 TransportServerMetadata fields (transport.rs)",
        file="core/src/transport.rs",
        applied="pub can_idle: Option<bool>,",
        anchor="    /// IMAP METADATA `/shared/admin`.\n    pub admin: Option<String>,\n",
        where="after",
        text="""
    /// IMAP IDLE (instant delivery) support; None until connected (Velta #16).
    pub can_idle: Option<bool>,

    /// IMAP COMPRESS=DEFLATE support; None until connected (Velta #16).
    pub can_compress: Option<bool>,

    /// `/shared/vendor/deltachat/maxsmtprecipients`, if advertised (Velta #16).
    pub max_smtp_rcpt_to: Option<u32>,
""",
    ),
    dict(
        id="#16 get_server_metadata fills the fields (transport.rs)",
        file="core/src/transport.rs",
        applied="can_idle: m.velta_can_idle,",
        anchor="                    admin: m.admin.clone(),\n",
        where="after",
        text="""                    can_idle: m.velta_can_idle,
                    can_compress: m.velta_can_compress,
                    max_smtp_rcpt_to: m.max_smtp_rcpt_to,
""",
    ),
    dict(
        id="#16 get_server_metadata maps the fields (api.rs)",
        file="core/deltachat-jsonrpc/src/api.rs",
        applied="can_idle: m.can_idle,",
        anchor="                        admin: m.admin,\n",
        where="after",
        text="""                        can_idle: m.can_idle,
                        can_compress: m.can_compress,
                        max_smtp_rcpt_to: m.max_smtp_rcpt_to,
""",
    ),
    dict(
        id="#16 JsonrpcTransportServerMetadata fields (types/login_param.rs)",
        file="core/deltachat-jsonrpc/src/api/types/login_param.rs",
        applied="pub can_idle: Option<bool>,",
        anchor="    /// IMAP METADATA `/shared/admin`.\n    pub admin: Option<String>,\n",
        where="after",
        text="""
    /// IMAP IDLE (instant delivery) support; null until connected.
    pub can_idle: Option<bool>,

    /// IMAP COMPRESS=DEFLATE support; null until connected.
    pub can_compress: Option<bool>,

    /// Max recipients per SMTP message (`maxsmtprecipients`), if advertised.
    pub max_smtp_rcpt_to: Option<u32>,
""",
    ),
    dict(
        id="#17 maybe_network releases the account lock (api.rs)",
        file="core/deltachat-jsonrpc/src/api.rs",
        applied="Velta #17: do not hold the account manager lock",
        anchor=(
            "    async fn maybe_network(&self) -> Result<()> {\n"
            "        self.accounts.read().await.maybe_network().await;\n"
            "        Ok(())\n"
            "    }\n"
        ),
        where="replace",
        text="""    async fn maybe_network(&self) -> Result<()> {
        // Velta #17: do not hold the account manager lock while interrupting.
        // The interrupts wait on each scheduler's lock, which an IO restart
        // holds while tasks stuck on a dead proxy wind down (up to 30 s per
        // task); a start_io/stop_io writer queued meanwhile then blocked
        // every other RPC (get_chat, get_messages: chat switching hung).
        let contexts: Vec<_> = {
            let accounts = self.accounts.read().await;
            accounts
                .get_all()
                .into_iter()
                .filter_map(|id| accounts.get_account(id))
                .collect()
        };
        for ctx in contexts {
            ctx.maybe_network().await;
        }
        Ok(())
    }
""",
    ),
    # ---- VENDORISSUES #18 (#176): scheduler interrupts skip a held lock ----
    # An IO stop/restart holds the scheduler write lock while tasks wind
    # down (30 s each); send_msg and markseen_msgs queued behind it and the
    # UI froze (rpc timeout: send_msg, chats would not open). A starting
    # scheduler fetches and sends anyway; a stopping one ignores the signal.
    dict(
        id="#18 interrupt_inbox does not wait behind an IO restart (scheduler.rs)",
        file="core/src/scheduler.rs",
        applied="Velta #18 (interrupt_inbox): never wait behind an IO start/stop",
        anchor='    pub(crate) async fn interrupt_inbox(&self) {\n        let inner = self.inner.read().await;\n        if let InnerSchedulerState::Started(ref scheduler) = *inner {\n            scheduler.interrupt_inbox();\n        }\n    }\n',
        where="replace",
        text='    #[allow(clippy::unused_async)] // Velta #18: try_read() removed the only await; upstream callers .await this\n    pub(crate) async fn interrupt_inbox(&self) {\n        // Velta #18 (interrupt_inbox): never wait behind an IO start/stop (#176).\n        let Ok(inner) = self.inner.try_read() else {\n            return;\n        };\n        if let InnerSchedulerState::Started(ref scheduler) = *inner {\n            scheduler.interrupt_inbox();\n        }\n    }\n',
    ),
    dict(
        id="#18 interrupt_smtp does not wait behind an IO restart (scheduler.rs)",
        file="core/src/scheduler.rs",
        applied="Velta #18 (interrupt_smtp): never wait behind an IO start/stop",
        anchor='    pub(crate) async fn interrupt_smtp(&self) {\n        let inner = self.inner.read().await;\n        if let InnerSchedulerState::Started(ref scheduler) = *inner {\n            scheduler.interrupt_smtp();\n        }\n    }\n',
        where="replace",
        text='    #[allow(clippy::unused_async)] // Velta #18: try_read() removed the only await; upstream callers .await this\n    pub(crate) async fn interrupt_smtp(&self) {\n        // Velta #18 (interrupt_smtp): never wait behind an IO start/stop (#176).\n        let Ok(inner) = self.inner.try_read() else {\n            return;\n        };\n        if let InnerSchedulerState::Started(ref scheduler) = *inner {\n            scheduler.interrupt_smtp();\n        }\n    }\n',
    ),
    dict(
        id="#18 interrupt_ephemeral_task does not wait behind an IO restart (scheduler.rs)",
        file="core/src/scheduler.rs",
        applied="Velta #18 (interrupt_ephemeral_task): never wait behind an IO start/stop",
        anchor='    pub(crate) async fn interrupt_ephemeral_task(&self) {\n        let inner = self.inner.read().await;\n        if let InnerSchedulerState::Started(ref scheduler) = *inner {\n            scheduler.interrupt_ephemeral_task();\n        }\n    }\n',
        where="replace",
        text='    #[allow(clippy::unused_async)] // Velta #18: try_read() removed the only await; upstream callers .await this\n    pub(crate) async fn interrupt_ephemeral_task(&self) {\n        // Velta #18 (interrupt_ephemeral_task): never wait behind an IO start/stop (#176).\n        let Ok(inner) = self.inner.try_read() else {\n            return;\n        };\n        if let InnerSchedulerState::Started(ref scheduler) = *inner {\n            scheduler.interrupt_ephemeral_task();\n        }\n    }\n',
    ),
    dict(
        id="#18 interrupt_location does not wait behind an IO restart (scheduler.rs)",
        file="core/src/scheduler.rs",
        applied="Velta #18 (interrupt_location): never wait behind an IO start/stop",
        anchor='    pub(crate) async fn interrupt_location(&self) {\n        let inner = self.inner.read().await;\n        if let InnerSchedulerState::Started(ref scheduler) = *inner {\n            scheduler.interrupt_location();\n        }\n    }\n',
        where="replace",
        text='    #[allow(clippy::unused_async)] // Velta #18: try_read() removed the only await; upstream callers .await this\n    pub(crate) async fn interrupt_location(&self) {\n        // Velta #18 (interrupt_location): never wait behind an IO start/stop (#176).\n        let Ok(inner) = self.inner.try_read() else {\n            return;\n        };\n        if let InnerSchedulerState::Started(ref scheduler) = *inner {\n            scheduler.interrupt_location();\n        }\n    }\n',
    ),
    dict(
        id="#18 interrupt_recently_seen does not wait behind an IO restart (scheduler.rs)",
        file="core/src/scheduler.rs",
        applied="Velta #18 (interrupt_recently_seen): never wait behind an IO start/stop",
        anchor='    pub(crate) async fn interrupt_recently_seen(&self, contact_id: ContactId, timestamp: i64) {\n        let inner = self.inner.read().await;\n        if let InnerSchedulerState::Started(ref scheduler) = *inner {\n            scheduler.interrupt_recently_seen(contact_id, timestamp);\n        }\n    }\n',
        where="replace",
        text='    #[allow(clippy::unused_async)] // Velta #18: try_read() removed the only await; upstream callers .await this\n    pub(crate) async fn interrupt_recently_seen(&self, contact_id: ContactId, timestamp: i64) {\n        // Velta #18 (interrupt_recently_seen): never wait behind an IO start/stop (#176).\n        let Ok(inner) = self.inner.try_read() else {\n            return;\n        };\n        if let InnerSchedulerState::Started(ref scheduler) = *inner {\n            scheduler.interrupt_recently_seen(contact_id, timestamp);\n        }\n    }\n',
    ),
    # ---- VENDORISSUES #19 (#177): admin groups — DISABLED and ARCHIVED at core
    # 2.71.0 (2026-12-16). Upstream 2.71 (chatmail/core#9006) removed
    # FullChat.mailing_list_address / Chat::get_mailinglist_addr(), the anchors
    # of the jsonrpc `groupAdminId` ops, and the feature is disabled for now
    # rather than re-anchored. The 42 enforcement / creation / jsonrpc / test
    # ops moved verbatim to archive/admin-groups/core-patch-ops.py (restore
    # notes in archive/admin-groups/README.md). Only the group-ID compat ops
    # below stay: they keep Chat-Group-ID `ADMINFINGERPRINT:randomid` valid so
    # admin groups created before 2.71 keep routing as ORDINARY groups (no
    # admin enforcement). Without them upstream's validate_id rejects those IDs
    # and their messages would fall out of the group.
    dict(
        id="#19 grpid compat 1 (tools.rs)",
        file="core/src/tools.rs",
        applied="/// - regular group IDs generated with `create_id()` and admin group IDs",
        anchor="    let alphabet = base64::alphabet::URL_SAFE.as_str();\n    s.chars().all(|c| alphabet.contains(c)) && s.len() > 10 && s.len() <= 32\n}\n\n",
        where="replace",
        text="    let alphabet = base64::alphabet::URL_SAFE.as_str();\n    s.chars().all(|c| alphabet.contains(c)) && s.len() > 10 && s.len() <= 32\n}\n\n/// Returns true if given string is a valid group ID.\n///\n/// Accepts both:\n/// - regular group IDs generated with `create_id()` and admin group IDs\npub(crate) fn validate_group_id(s: &str) -> bool {\n    if validate_id(s) {\n        return true;\n    }\n    // Admin group grpid: FINGERPRINT<SEPARATOR>base_grpid\n    if let Some((fpr, base_id)) = s.split_once(':') {\n        // Velta #19: a real (v4 or v6) fingerprint, never empty.\n        matches!(fpr.len(), 40 | 64)\n            && fpr.chars().all(|c| matches!(c, '0'..='9' | 'A'..='F'))\n            && validate_id(base_id)\n    } else {\n        false\n    }\n}\n\n",
    ),
    dict(
        id="#19 grpid compat 1 (mimeparser.rs)",
        file="core/src/mimeparser.rs",
        applied="get_filemeta, parse_receive_headers, time, validate_group_id};",
        anchor="use crate::simplify::{SimplifiedText, simplify};\nuse crate::sync::SyncItems;\nuse crate::tools::{get_filemeta, parse_receive_headers, time, validate_id};\nuse crate::{chatlist_events, location, tools};\n\n",
        where="replace",
        text="use crate::simplify::{SimplifiedText, simplify};\nuse crate::sync::SyncItems;\nuse crate::tools::{get_filemeta, parse_receive_headers, time, validate_group_id};\nuse crate::{chatlist_events, location, tools};\n\n",
    ),
    dict(
        id="#19 grpid compat 2 (mimeparser.rs)",
        file="core/src/mimeparser.rs",
        applied=".filter(|s| validate_group_id(s))",
        anchor="    pub fn get_chat_group_id(&self) -> Option<&str> {\n        self.get_header(HeaderDef::ChatGroupId)\n            .filter(|s| validate_id(s))\n    }\n\n",
        where="replace",
        text="    pub fn get_chat_group_id(&self) -> Option<&str> {\n        self.get_header(HeaderDef::ChatGroupId)\n            .filter(|s| validate_group_id(s))\n    }\n\n",
    ),
    dict(
        id="#19 grpid compat 1 (tools_tests.rs)",
        file="core/src/tools/tools_tests.rs",
        applied="// Velta #19 (admin groups): FINGERPRINT:base_id.",
        anchor="    let buf = create_id();\n    assert_eq!(buf.len(), 24);\n}\n\n",
        where="replace",
        text="    let buf = create_id();\n    assert_eq!(buf.len(), 24);\n}\n\n#[test]\nfn test_velta_validate_group_id() {\n    // Velta #19 (admin groups): FINGERPRINT:base_id.\n    let id = create_id();\n    assert!(validate_group_id(&id));\n    let fpr = \"0123456789ABCDEF0123456789ABCDEF01234567\";\n    assert!(validate_group_id(&format!(\"{fpr}:{id}\")));\n    assert!(!validate_group_id(&format!(\"{}:{id}\", fpr.to_lowercase())));\n    assert!(!validate_group_id(&format!(\"{fpr}:short\")));\n    assert!(!validate_group_id(&format!(\"{fpr}:{id}:{id}\")));\n    assert!(!validate_group_id(&format!(\":{id}\")));\n    assert!(!validate_group_id(\"a b:aaaaaaaaaaaa\"));\n}\n\n",
    ),

    # ---- VENDORISSUES #20 (#178): database encryption at rest ----
    # Accounts::new/load_accounts and add_account opened every database with
    # an empty passphrase, so a SQLCipher-encrypted dc.db stayed closed and a
    # fresh one was created plaintext. When the embedding app provides a raw
    # key (in-memory set_velta_db_key or VELTA_DB_KEY, format x'<64 hex>'),
    # open with it instead: existing encrypted databases unlock, fresh ones
    # are encrypted at creation. A plaintext database + nonempty key returns
    # Ok(false) (account stays closed) -- the app must migrate plaintext files
    # BEFORE handing the key over (velta-app db_key::startup does, pre-spawn).
    # Unset key and env keeps upstream behavior byte-for-byte.
    dict(
        id="#20 keyed open at startup (accounts.rs, load_accounts)",
        file="core/src/accounts.rs",
        applied="open with the app-provided raw key when",
        anchor="            // Try to open without a passphrase,\n            // but do not return an error if account is passphare-protected.\n            ctx.open(\"\".to_string()).await?;\n",
        where="replace",
        text="            // Try to open without a passphrase,\n            // but do not return an error if account is passphare-protected.\n            // Velta patch #20 (#178): open with the app-provided raw key when\n            // one is set (empty = upstream plaintext behavior).\n            let velta_db_key = velta_open_passphrase();\n            ctx.open(velta_db_key).await?;\n",
    ),
    dict(
        id="#20 keyed creation (accounts.rs, add_account)",
        file="core/src/accounts.rs",
        applied="encrypted at creation",
        anchor="        // Try to open without a passphrase,\n        // but do not return an error if account is passphare-protected.\n        ctx.open(\"\".to_string()).await?;\n",
        where="replace",
        text="        // Try to open without a passphrase,\n        // but do not return an error if account is passphare-protected.\n        // Velta patch #20 (#178): a fresh database is encrypted at creation\n        // when the app provides a raw key (empty = upstream behavior).\n        let velta_db_key = velta_open_passphrase();\n        ctx.open(velta_db_key).await?;\n",
    ),
    dict(
        id="#20 in-memory DEK handoff (accounts.rs)",
        file="core/src/accounts.rs",
        applied="pub fn set_velta_db_key(key: Option<String>)",
        anchor="impl Accounts {\n",
        where="before",
        text='''/// Velta #20 (#178): raw SQLCipher passphrase installed in memory by an
/// in-process host (`set_velta_db_key`) so the DEK never enters `VELTA_DB_KEY`
/// in the process environment. OnceLock unset = never called (env fallback);
/// inner `None` = explicitly keyless session; `Some(k)` = `x'<64 hex>'` key.
static VELTA_DB_KEY: std::sync::OnceLock<std::sync::RwLock<Option<String>>> =
    std::sync::OnceLock::new();

/// Sets (or clears with `None`, meaning a keyless session) the in-memory raw
/// database key used by `load_accounts` and `add_account`. Hosts that call
/// this no longer need to write the key into `VELTA_DB_KEY` in the environment.
pub fn set_velta_db_key(key: Option<String>) {
    let cell = VELTA_DB_KEY.get_or_init(|| std::sync::RwLock::new(None));
    *cell.write().unwrap_or_else(|e| e.into_inner()) = key;
}

/// Raw passphrase for opening an account database: the in-memory key once
/// `set_velta_db_key` has been called, else legacy `VELTA_DB_KEY` env (empty
/// when unset, keeping upstream behavior byte-for-byte).
fn velta_open_passphrase() -> String {
    if let Some(cell) = VELTA_DB_KEY.get() {
        return cell
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
            .unwrap_or_default();
    }
    std::env::var("VELTA_DB_KEY").unwrap_or_default()
}

#[cfg(test)]
mod velta_in_memory_key_tests {
    #[test]
    fn test_velta_in_memory_key_overrides_and_clears() {
        super::set_velta_db_key(Some("x'0011'".to_string()));
        assert_eq!(super::velta_open_passphrase(), "x'0011'");
        super::set_velta_db_key(None);
        assert_eq!(super::velta_open_passphrase(), "");
    }
}

''',
    ),

    dict(
        id="#20 keyed-open guard test (accounts.rs tests)",
        file="core/src/accounts.rs",
        applied="test_velta_keyed_open_roundtrip",
        anchor="    /// Tests that accounts share stock string translations.\n",
        where="before",
        text="""    /// Velta #20 (#178): the raw SQLCipher key form (x'<64 hex>') that the
    /// VELTA_DB_KEY patch passes round-trips through the deprecated (upstream
    /// #7403) passphrase API: sets encryption on a fresh database, reopens
    /// it, and a wrong key reports false instead of erroring. Doubles as the
    /// core-bump guard: fails to COMPILE if `Context::open` disappears.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_velta_keyed_open_roundtrip() -> Result<()> {
        let key = "x'00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff'";
        let other = "x'ff112233445566778899aabbccddeeff00112233445566778899aabbccddee00'";
        let dir = tempfile::tempdir()?.keep();

        let mut accounts = Accounts::new(dir.clone(), true).await?;
        let id = accounts.add_closed_account().await?;
        let ctx = accounts.get_account(id).context("no account")?;
        assert!(
            ctx.open(key.to_string()).await?,
            "set the raw key on a fresh db"
        );
        drop(accounts);
        drop(ctx);

        // Reopening without the key (load_accounts passes an empty
        // passphrase upstream) leaves the account closed, not an error.
        let accounts = Accounts::new(dir.clone(), true).await?;
        let ctx = accounts.get_account(id).context("no account")?;
        assert!(!ctx.is_open().await, "empty passphrase must not open");
        assert!(
            !ctx.open(other.to_string()).await?,
            "wrong key must report false while closed"
        );
        assert!(ctx.open(key.to_string()).await?, "same key must reopen");
        Ok(())
    }

"""
    ),

    # ---- VENDORISSUES #21 (#176): IO start/stop for all accounts without
    # the account manager write lock. start_io_for_all_accounts and
    # stop_io_for_all_accounts awaited every scheduler start/stop while
    # holding accounts.write(); Scheduler::stop waits up to 30 s per IMAP/SMTP
    # task, so EVERY other RPC (get_context takes accounts.read()) froze for
    # N x 30 s: get_chat / get_chatlist_items_by_entries hit the UI's 30 s
    # timeout. The ops snapshot the contexts under a read lock and start/stop
    # them (stop in parallel) with no account manager lock held. A test-only
    # env hook (VELTA_TEST_STOP_IO_DELAY_MS) stretches Scheduler::stop so
    # tests/core-stall/stop_io_stall.py can reproduce the stall for real.
    dict(
        id="#21 start/stop_io_for_all_accounts release the account lock (api.rs)",
        file="core/deltachat-jsonrpc/src/api.rs",
        applied="Velta #21 (#176): no account manager lock across IO start/stop.",
        anchor=(
            "    /// Starts background tasks for all accounts.\n"
            "    async fn start_io_for_all_accounts(&self) -> Result<()> {\n"
            "        self.accounts.write().await.start_io().await;\n"
            "        Ok(())\n"
            "    }\n"
            "\n"
            "    /// Stops background tasks for all accounts.\n"
            "    async fn stop_io_for_all_accounts(&self) -> Result<()> {\n"
            "        self.accounts.write().await.stop_io().await;\n"
            "        Ok(())\n"
            "    }\n"
        ),
        where="replace",
        text="""    /// Starts background tasks for all accounts.
    async fn start_io_for_all_accounts(&self) -> Result<()> {
        // Velta #21 (#176): no account manager lock across IO start/stop.
        // Holding the write lock while a scheduler stop waits out its
        // IMAP/SMTP tasks (up to 30 s each) blocked every other RPC.
        let contexts: Vec<_> = {
            let accounts = self.accounts.read().await;
            accounts
                .get_all()
                .into_iter()
                .filter_map(|id| accounts.get_account(id))
                .collect()
        };
        for ctx in contexts {
            ctx.start_io().await;
        }
        Ok(())
    }

    /// Stops background tasks for all accounts.
    async fn stop_io_for_all_accounts(&self) -> Result<()> {
        // Velta #21 (#176): see start_io_for_all_accounts; stops run in parallel.
        let contexts: Vec<_> = {
            let accounts = self.accounts.read().await;
            accounts
                .get_all()
                .into_iter()
                .filter_map(|id| accounts.get_account(id))
                .collect()
        };
        let mut set = tokio::task::JoinSet::new();
        for ctx in contexts {
            set.spawn(async move { ctx.stop_io().await });
        }
        while set.join_next().await.is_some() {}
        Ok(())
    }
""",
    ),
    dict(
        id="#21 test hook: stretch Scheduler::stop (scheduler.rs)",
        file="core/src/scheduler.rs",
        applied="Velta #21 (#176) test hook",
        anchor=(
            "        // Actually shutdown tasks.\n"
            "        let timeout_duration = std::time::Duration::from_secs(30);\n"
        ),
        where="replace",
        text="""        // Velta #21 (#176) test hook: simulate IMAP/SMTP tasks that take
        // long to wind down (dead proxy), for tests/core-stall. Unset = no-op.
        if let Some(ms) = std::env::var("VELTA_TEST_STOP_IO_DELAY_MS")
            .ok()
            .and_then(|v| v.parse::<u64>().ok())
        {
            tokio::time::sleep(std::time::Duration::from_millis(ms)).await;
        }

        // Actually shutdown tasks.
        let timeout_duration = std::time::Duration::from_secs(30);
""",
    ),


    # #18 follow-up (#176): interrupt_inbox_idle (maybe_network, background
    # fetch) and maybe_network_lost still awaited the scheduler read lock;
    # the stop_io_stall harness showed maybe_network blocked for the whole
    # IO stop. Same rule as the other #18 ops: skip while a start/stop holds it.
    dict(
        id="#18 interrupt_inbox_idle does not wait behind an IO restart (scheduler.rs)",
        file="core/src/scheduler.rs",
        applied="Velta #18 (interrupt_inbox_idle): never wait behind an IO start/stop",
        anchor="    pub(crate) async fn interrupt_inbox_idle(&self) {\n        let inner = self.inner.read().await;\n",
        where="replace",
        text="    #[allow(clippy::unused_async)] // Velta #18: try_read() removed the only await; upstream callers .await this\n    pub(crate) async fn interrupt_inbox_idle(&self) {\n        // Velta #18 (interrupt_inbox_idle): never wait behind an IO start/stop (#176).\n        let Ok(inner) = self.inner.try_read() else {\n            return;\n        };\n",
    ),
    dict(
        id="#18 maybe_network_lost does not wait behind an IO restart (scheduler.rs)",
        file="core/src/scheduler.rs",
        applied="Velta #18 (maybe_network_lost): never wait behind an IO start/stop",
        anchor="    pub(crate) async fn maybe_network_lost(&self, context: &Context) {\n        let inner = self.inner.read().await;\n",
        where="replace",
        text="    #[allow(clippy::unused_async)] // Velta #18: try_read() removed the only await; upstream callers .await this\n    pub(crate) async fn maybe_network_lost(&self, context: &Context) {\n        // Velta #18 (maybe_network_lost): never wait behind an IO start/stop (#176).\n        let Ok(inner) = self.inner.try_read() else {\n            return;\n        };\n",
    ),

    # ---- Velta #22 (#178): seekable attachment encryption at rest ----
    dict(
        id="#22 attachment encryption (core/Cargo.lock, hunk 1)",
        file='core/Cargo.lock',
        applied=' "toml",\n "url",\n "uuid",\n "velta-attachment",\n "walkdir",\n "webpki-roots 1.0.12",\n]\n',
        anchor=' "toml",\n "url",\n "uuid",\n "walkdir",\n "webpki-roots 1.0.12",\n]\n',
        where="replace",
        text=' "toml",\n "url",\n "uuid",\n "velta-attachment",\n "walkdir",\n "webpki-roots 1.0.12",\n]\n',
    ),
    dict(
        id="#22 attachment encryption (core/Cargo.lock, hunk 2)",
        file='core/Cargo.lock',
        applied='checksum = "accd4ea62f7bb7a82fe23066fb0957d48ef677f6eeb8215f372f52e48bb32426"\n\n[[package]]\nname = "velta-attachment"\nversion = "0.1.0"\ndependencies = [\n "aes-gcm",\n "anyhow",\n "hex",\n "hkdf",\n "rand 0.9.4",\n "sha2",\n "zeroize",\n]\n\n[[package]]\nname = "version_check"\nversion = "0.9.5"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n',
        anchor='checksum = "accd4ea62f7bb7a82fe23066fb0957d48ef677f6eeb8215f372f52e48bb32426"\n\n[[package]]\nname = "version_check"\nversion = "0.9.5"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n',
        where="replace",
        text='checksum = "accd4ea62f7bb7a82fe23066fb0957d48ef677f6eeb8215f372f52e48bb32426"\n\n[[package]]\nname = "velta-attachment"\nversion = "0.1.0"\ndependencies = [\n "aes-gcm",\n "anyhow",\n "hex",\n "hkdf",\n "rand 0.9.4",\n "sha2",\n "zeroize",\n]\n\n[[package]]\nname = "version_check"\nversion = "0.9.5"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n',
    ),
    dict(
        id="#22 attachment encryption (core/Cargo.toml, hunk 3)",
        file='core/Cargo.toml',
        applied='deltachat-contact-tools = { workspace = true }\nformat-flowed = { path = "./format-flowed" }\nratelimit = { path = "./deltachat-ratelimit" }\nvelta-attachment = { path = "../packages/attachment-crypto" }\n\nanyhow = { workspace = true }\nasync-broadcast = "0.7.2"\n',
        anchor='deltachat-contact-tools = { workspace = true }\nformat-flowed = { path = "./format-flowed" }\nratelimit = { path = "./deltachat-ratelimit" }\n\nanyhow = { workspace = true }\nasync-broadcast = "0.7.2"\n',
        where="replace",
        text='deltachat-contact-tools = { workspace = true }\nformat-flowed = { path = "./format-flowed" }\nratelimit = { path = "./deltachat-ratelimit" }\nvelta-attachment = { path = "../packages/attachment-crypto" }\n\nanyhow = { workspace = true }\nasync-broadcast = "0.7.2"\n',
    ),
    dict(
        id="#22 attachment encryption (core/Cargo.toml, hunk 4)",
        file='core/Cargo.toml',
        applied='strum = "0.28"\nstrum_macros = "0.28"\ntagger = "4.3.4"\ntempfile = { workspace = true }\nthiserror = { workspace = true }\ntokio-io-timeout = "1.2.1"\ntokio-rustls = { version = "0.26.2", default-features = false, features = ["tls12", "brotli"] }\ntokio-stream = { version = "0.1.17", features = ["fs"] }\nastral-tokio-tar = { version = "0.7.0", default-features = false }\ntokio-util = { workspace = true, features = ["io"] }\ntokio = { workspace = true, features = ["fs", "rt-multi-thread", "macros"] }\ntoml = "0.9"\nurl = "2.5.9"\n',
        anchor='strum = "0.28"\nstrum_macros = "0.28"\ntagger = "4.3.4"\nthiserror = { workspace = true }\ntokio-io-timeout = "1.2.1"\ntokio-rustls = { version = "0.26.2", default-features = false, features = ["tls12", "brotli"] }\ntokio-stream = { version = "0.1.17", features = ["fs"] }\nastral-tokio-tar = { version = "0.7.0", default-features = false }\ntokio-util = { workspace = true }\ntokio = { workspace = true, features = ["fs", "rt-multi-thread", "macros"] }\ntoml = "0.9"\nurl = "2.5.9"\n',
        where="replace",
        text='strum = "0.28"\nstrum_macros = "0.28"\ntagger = "4.3.4"\ntempfile = { workspace = true }\nthiserror = { workspace = true }\ntokio-io-timeout = "1.2.1"\ntokio-rustls = { version = "0.26.2", default-features = false, features = ["tls12", "brotli"] }\ntokio-stream = { version = "0.1.17", features = ["fs"] }\nastral-tokio-tar = { version = "0.7.0", default-features = false }\ntokio-util = { workspace = true, features = ["io"] }\ntokio = { workspace = true, features = ["fs", "rt-multi-thread", "macros"] }\ntoml = "0.9"\nurl = "2.5.9"\n',
    ),
    dict(
        id="#22 attachment encryption (core/src/blob.rs, hunk 5)",
        file='core/src/blob.rs',
        applied='use tokio::{fs, task};\nuse tokio_stream::wrappers::ReadDirStream;\n\nuse crate::attachment::{self, AttachmentReader};\nuse crate::config::Config;\nuse crate::constants::{self, MediaQuality};\nuse crate::context::Context;\n',
        anchor='use tokio::{fs, task};\nuse tokio_stream::wrappers::ReadDirStream;\n\nuse crate::config::Config;\nuse crate::constants::{self, MediaQuality};\nuse crate::context::Context;\n',
        where="replace",
        text='use tokio::{fs, task};\nuse tokio_stream::wrappers::ReadDirStream;\n\nuse crate::attachment::{self, AttachmentReader};\nuse crate::config::Config;\nuse crate::constants::{self, MediaQuality};\nuse crate::context::Context;\n',
    ),
    dict(
        id="#22 attachment encryption (core/src/blob.rs, hunk 6)",
        file='core/src/blob.rs',
        applied='            let blobdir = context.get_blobdir();\n\n            let src_in_blobdir = if src.starts_with(blobdir) {\n                ensure_encrypted(context, src)?;\n                src\n            } else {\n                info!(\n                    context,\n                    "Source file not in blobdir. Copying instead of moving in order to prevent moving a file that was still needed."\n                );\n                std::fs::create_dir_all(blobdir)?;\n                temp_path = blobdir.join(format!("tmp-{}", rand::random::<u64>()));\n                if let Some(key) = context.attachment_key() {\n                    if attachment::is_encrypted(src)? {\n                        std::fs::copy(src, &temp_path)\n                            .context("Copying encrypted blobfile failed")?;\n                    } else {\n                        attachment::encrypt_file(&key, src, &temp_path)?;\n                    }\n                } else {\n                    std::fs::copy(src, &temp_path).context("Copying new blobfile failed")?;\n                }\n                &temp_path\n            };\n\n            let hash = file_hash(context, src_in_blobdir)?.to_hex();\n            let hash = hash.as_str();\n            let hash = hash.get(0..31).unwrap_or(hash);\n            let new_file =\n',
        anchor='            let blobdir = context.get_blobdir();\n\n            let src_in_blobdir = if src.starts_with(blobdir) {\n                src\n            } else {\n                info!(\n                    context,\n                    "Source file not in blobdir. Copying instead of moving in order to prevent moving a file that was still needed."\n                );\n                temp_path = blobdir.join(format!("tmp-{}", rand::random::<u64>()));\n                if std::fs::copy(src, &temp_path).is_err() {\n                    // Maybe the blobdir didn\'t exist\n                    std::fs::create_dir_all(blobdir).log_err(context).ok();\n                    std::fs::copy(src, &temp_path).context("Copying new blobfile failed")?;\n                };\n                &temp_path\n            };\n\n            let hash = file_hash(src_in_blobdir)?.to_hex();\n            let hash = hash.as_str();\n            let hash = hash.get(0..31).unwrap_or(hash);\n            let new_file =\n',
        where="replace",
        text='            let blobdir = context.get_blobdir();\n\n            let src_in_blobdir = if src.starts_with(blobdir) {\n                ensure_encrypted(context, src)?;\n                src\n            } else {\n                info!(\n                    context,\n                    "Source file not in blobdir. Copying instead of moving in order to prevent moving a file that was still needed."\n                );\n                std::fs::create_dir_all(blobdir)?;\n                temp_path = blobdir.join(format!("tmp-{}", rand::random::<u64>()));\n                if let Some(key) = context.attachment_key() {\n                    if attachment::is_encrypted(src)? {\n                        std::fs::copy(src, &temp_path)\n                            .context("Copying encrypted blobfile failed")?;\n                    } else {\n                        attachment::encrypt_file(&key, src, &temp_path)?;\n                    }\n                } else {\n                    std::fs::copy(src, &temp_path).context("Copying new blobfile failed")?;\n                }\n                &temp_path\n            };\n\n            let hash = file_hash(context, src_in_blobdir)?.to_hex();\n            let hash = hash.as_str();\n            let hash = hash.get(0..31).unwrap_or(hash);\n            let new_file =\n',
    ),
    dict(
        id="#22 attachment encryption (core/src/blob.rs, hunk 7)",
        file='core/src/blob.rs',
        applied='    ) -> Result<BlobObject<\'a>> {\n        task::block_in_place(|| {\n            let blobdir = context.get_blobdir();\n            std::fs::create_dir_all(blobdir)?;\n            let temp_path = blobdir.join(format!("tmp-{}", rand::random::<u64>()));\n            if let Some(key) = context.attachment_key() {\n                let mut output = std::fs::File::create_new(&temp_path)?;\n                attachment::encrypt(&key, &mut &data[..], data.len() as u64, &mut output)?;\n                output.sync_all()?;\n            } else {\n                std::fs::write(&temp_path, data).context("writing new blobfile failed")?;\n            }\n\n            BlobObject::create_and_deduplicate(context, &temp_path, Path::new(original_name))\n        })\n',
        anchor='    ) -> Result<BlobObject<\'a>> {\n        task::block_in_place(|| {\n            let blobdir = context.get_blobdir();\n            let temp_path = blobdir.join(format!("tmp-{}", rand::random::<u64>()));\n            if std::fs::write(&temp_path, data).is_err() {\n                // Maybe the blobdir didn\'t exist\n                std::fs::create_dir_all(blobdir).log_err(context).ok();\n                std::fs::write(&temp_path, data).context("writing new blobfile failed")?;\n            };\n\n            BlobObject::create_and_deduplicate(context, &temp_path, Path::new(original_name))\n        })\n',
        where="replace",
        text='    ) -> Result<BlobObject<\'a>> {\n        task::block_in_place(|| {\n            let blobdir = context.get_blobdir();\n            std::fs::create_dir_all(blobdir)?;\n            let temp_path = blobdir.join(format!("tmp-{}", rand::random::<u64>()));\n            if let Some(key) = context.attachment_key() {\n                let mut output = std::fs::File::create_new(&temp_path)?;\n                attachment::encrypt(&key, &mut &data[..], data.len() as u64, &mut output)?;\n                output.sync_all()?;\n            } else {\n                std::fs::write(&temp_path, data).context("writing new blobfile failed")?;\n            }\n\n            BlobObject::create_and_deduplicate(context, &temp_path, Path::new(original_name))\n        })\n',
    ),
    dict(
        id="#22 attachment encryption (core/src/blob.rs, hunk 8)",
        file='core/src/blob.rs',
        applied='        })\n    }\n\n    /// Opens a plaintext view over this blob, decrypting VLTA files as needed.\n    pub fn open(&self, context: &Context) -> Result<AttachmentReader> {\n        open_blob(context, &self.to_abs_path())\n    }\n\n    /// Reads the complete plaintext blob.\n    pub fn read_bytes(&self, context: &Context) -> Result<Vec<u8>> {\n        self.open(context)?.read_all()\n    }\n\n    /// Returns the plaintext size used by MIME, archives and HTTP ranges.\n    pub fn plaintext_len(&self, context: &Context) -> Result<u64> {\n        Ok(self.open(context)?.len())\n    }\n\n    /// Returns the absolute path to the blob in the filesystem.\n    /// Use `open()` for contents; this path exposes ciphertext for keyed accounts.\n    pub fn to_abs_path(&self) -> PathBuf {\n        let fname = Path::new(&self.name).strip_prefix("$BLOBDIR/").unwrap();\n        self.blobdir.join(fname)\n',
        anchor='        })\n    }\n\n    /// Returns the absolute path to the blob in the filesystem.\n    pub fn to_abs_path(&self) -> PathBuf {\n        let fname = Path::new(&self.name).strip_prefix("$BLOBDIR/").unwrap();\n        self.blobdir.join(fname)\n',
        where="replace",
        text='        })\n    }\n\n    /// Opens a plaintext view over this blob, decrypting VLTA files as needed.\n    pub fn open(&self, context: &Context) -> Result<AttachmentReader> {\n        open_blob(context, &self.to_abs_path())\n    }\n\n    /// Reads the complete plaintext blob.\n    pub fn read_bytes(&self, context: &Context) -> Result<Vec<u8>> {\n        self.open(context)?.read_all()\n    }\n\n    /// Returns the plaintext size used by MIME, archives and HTTP ranges.\n    pub fn plaintext_len(&self, context: &Context) -> Result<u64> {\n        Ok(self.open(context)?.len())\n    }\n\n    /// Returns the absolute path to the blob in the filesystem.\n    /// Use `open()` for contents; this path exposes ciphertext for keyed accounts.\n    pub fn to_abs_path(&self) -> PathBuf {\n        let fname = Path::new(&self.name).strip_prefix("$BLOBDIR/").unwrap();\n        self.blobdir.join(fname)\n',
    ),
    dict(
        id="#22 attachment encryption (core/src/blob.rs, hunk 9)",
        file='core/src/blob.rs',
        applied="        let original_name = name.clone();\n        let vt = &mut *viewtype;\n        let res: Result<String> = tokio::task::block_in_place(move || {\n            let mut file = self.open(context)?;\n            let (nr_bytes, exif) = image_metadata(&mut file);\n            *no_exif_ref = exif.is_none();\n            // It's strange that BufReader modifies a file position while it takes a non-mut\n",
        anchor="        let original_name = name.clone();\n        let vt = &mut *viewtype;\n        let res: Result<String> = tokio::task::block_in_place(move || {\n            let mut file = std::fs::File::open(self.to_abs_path())?;\n            let (nr_bytes, exif) = image_metadata(&file)?;\n            *no_exif_ref = exif.is_none();\n            // It's strange that BufReader modifies a file position while it takes a non-mut\n",
        where="replace",
        text="        let original_name = name.clone();\n        let vt = &mut *viewtype;\n        let res: Result<String> = tokio::task::block_in_place(move || {\n            let mut file = self.open(context)?;\n            let (nr_bytes, exif) = image_metadata(&mut file);\n            *no_exif_ref = exif.is_none();\n            // It's strange that BufReader modifies a file position while it takes a non-mut\n",
    ),
    dict(
        id="#22 attachment encryption (core/src/blob.rs, hunk 10)",
        file='core/src/blob.rs',
        applied='    }\n}\n\n/// Opens either a legacy plaintext file or a VLTA blob with the account key.\npub fn open_blob(context: &Context, path: &Path) -> Result<AttachmentReader> {\n    AttachmentReader::open(path, context.attachment_key().as_ref())\n}\n\nfn ensure_encrypted(context: &Context, path: &Path) -> Result<()> {\n    let Some(key) = context.attachment_key() else {\n        return Ok(());\n    };\n    if attachment::is_encrypted(path)? {\n        return Ok(());\n    }\n    // #662: the persist below is a rename over the original, which Windows\n    // refuses while any handle holds the file (AV scan, search indexer, a\n    // media preview). Retry transient locks with backoff; a persistently\n    // locked blob stays plaintext and the next migration pass retries it.\n    // Encrypt once. Our own read handle must be closed before the rename:\n    // Windows cannot replace a file that is still open, and the open input\n    // here made every persist fail with os error 5.\n    let mut temp = {\n        let mut input = std::fs::File::open(path)?;\n        let len = input.metadata()?.len();\n        let mut temp = tempfile::Builder::new().prefix("tmp-").tempfile_in(\n            path.parent()\n                .context("attachment has no parent directory")?,\n        )?;\n        attachment::encrypt(&key, &mut input, len, temp.as_file_mut())?;\n        temp\n    };\n    temp.as_file().sync_all()?;\n    for attempt in 1..=4u32 {\n        match temp.persist(path) {\n            Ok(_) => return Ok(()),\n            Err(err) => {\n                if attempt < 4 && is_transient_lock(&err.error) {\n                    std::thread::sleep(std::time::Duration::from_millis(150 * u64::from(attempt)));\n                    temp = err.file;\n                    continue;\n                }\n                return Err(err.error.into());\n            }\n        }\n    }\n    unreachable!("four attempts always return")\n}\n\n// #662: lock-shaped raw os errors worth a retry — Windows ERROR_ACCESS_DENIED\n// (5) / ERROR_SHARING_VIOLATION (32), unix EBUSY (16) / ETXTBSY (26).\nfn is_transient_lock(err: &std::io::Error) -> bool {\n    matches!(err.raw_os_error(), Some(5) | Some(32) | Some(16) | Some(26))\n}\n\n/// Encrypts legacy blobs in place, one atomic file replacement at a time.\n/// Temporary files and the unpacked backup database are deliberately excluded.\npub(crate) async fn migrate_plaintext_blobs(context: &Context) -> Result<()> {\n    let _migration = context.attachment_migration.lock().await;\n    let context = context.clone();\n    task::spawn_blocking(move || {\n        let mut locked = 0usize;\n        for entry in std::fs::read_dir(context.get_blobdir())? {\n            let path = entry?.path();\n            if !path.is_file() {\n                continue;\n            }\n            let Some(name) = path.file_name().and_then(|name| name.to_str()) else {\n                continue;\n            };\n            if name.starts_with("tmp-") || name == "dc_database_backup.sqlite" {\n                continue;\n            }\n            if let Err(err) = ensure_encrypted(&context, &path) {\n                // #662: per-file detail at info; one warning per pass. A busy\n                // Windows profile used to flood the diagnostics chat with one\n                // warning per locked blob on every open.\n                locked += 1;\n                info!(\n                    context,\n                    "Cannot encrypt attachment {}: {err:#}.",\n                    path.display()\n                );\n            }\n        }\n        if locked > 0 {\n            warn!(\n                context,\n                "Attachment migration left {locked} blob(s) plaintext (locked); the next open retries them."\n            );\n        }\n        Ok(())\n    })\n    .await?\n}\n\nfn file_hash(context: &Context, src: &Path) -> Result<blake3::Hash> {\n    ensure!(\n        !src.starts_with("$BLOBDIR/"),\n        "Use `get_abs_path()` to get the absolute path of the blobfile"\n    );\n    let mut hasher = blake3::Hasher::new();\n    let mut src_file = open_blob(context, src)?;\n    hasher\n        .update_reader(&mut src_file)\n        .context("update_reader")?;\n',
        anchor='    }\n}\n\nfn file_hash(src: &Path) -> Result<blake3::Hash> {\n    ensure!(\n        !src.starts_with("$BLOBDIR/"),\n        "Use `get_abs_path()` to get the absolute path of the blobfile"\n    );\n    let mut hasher = blake3::Hasher::new();\n    let mut src_file = std::fs::File::open(src)\n        .with_context(|| format!("Failed to open file {}", src.display()))?;\n    hasher\n        .update_reader(&mut src_file)\n        .context("update_reader")?;\n',
        where="replace",
        text='    }\n}\n\n/// Opens either a legacy plaintext file or a VLTA blob with the account key.\npub fn open_blob(context: &Context, path: &Path) -> Result<AttachmentReader> {\n    AttachmentReader::open(path, context.attachment_key().as_ref())\n}\n\nfn ensure_encrypted(context: &Context, path: &Path) -> Result<()> {\n    let Some(key) = context.attachment_key() else {\n        return Ok(());\n    };\n    if attachment::is_encrypted(path)? {\n        return Ok(());\n    }\n    // #662: the persist below is a rename over the original, which Windows\n    // refuses while any handle holds the file (AV scan, search indexer, a\n    // media preview). Retry transient locks with backoff; a persistently\n    // locked blob stays plaintext and the next migration pass retries it.\n    // Encrypt once. Our own read handle must be closed before the rename:\n    // Windows cannot replace a file that is still open, and the open input\n    // here made every persist fail with os error 5.\n    let mut temp = {\n        let mut input = std::fs::File::open(path)?;\n        let len = input.metadata()?.len();\n        let mut temp = tempfile::Builder::new().prefix("tmp-").tempfile_in(\n            path.parent()\n                .context("attachment has no parent directory")?,\n        )?;\n        attachment::encrypt(&key, &mut input, len, temp.as_file_mut())?;\n        temp\n    };\n    temp.as_file().sync_all()?;\n    for attempt in 1..=4u32 {\n        match temp.persist(path) {\n            Ok(_) => return Ok(()),\n            Err(err) => {\n                if attempt < 4 && is_transient_lock(&err.error) {\n                    std::thread::sleep(std::time::Duration::from_millis(150 * u64::from(attempt)));\n                    temp = err.file;\n                    continue;\n                }\n                return Err(err.error.into());\n            }\n        }\n    }\n    unreachable!("four attempts always return")\n}\n\n// #662: lock-shaped raw os errors worth a retry — Windows ERROR_ACCESS_DENIED\n// (5) / ERROR_SHARING_VIOLATION (32), unix EBUSY (16) / ETXTBSY (26).\nfn is_transient_lock(err: &std::io::Error) -> bool {\n    matches!(err.raw_os_error(), Some(5) | Some(32) | Some(16) | Some(26))\n}\n\n/// Encrypts legacy blobs in place, one atomic file replacement at a time.\n/// Temporary files and the unpacked backup database are deliberately excluded.\npub(crate) async fn migrate_plaintext_blobs(context: &Context) -> Result<()> {\n    let _migration = context.attachment_migration.lock().await;\n    let context = context.clone();\n    task::spawn_blocking(move || {\n        let mut locked = 0usize;\n        for entry in std::fs::read_dir(context.get_blobdir())? {\n            let path = entry?.path();\n            if !path.is_file() {\n                continue;\n            }\n            let Some(name) = path.file_name().and_then(|name| name.to_str()) else {\n                continue;\n            };\n            if name.starts_with("tmp-") || name == "dc_database_backup.sqlite" {\n                continue;\n            }\n            if let Err(err) = ensure_encrypted(&context, &path) {\n                // #662: per-file detail at info; one warning per pass. A busy\n                // Windows profile used to flood the diagnostics chat with one\n                // warning per locked blob on every open.\n                locked += 1;\n                info!(\n                    context,\n                    "Cannot encrypt attachment {}: {err:#}.",\n                    path.display()\n                );\n            }\n        }\n        if locked > 0 {\n            warn!(\n                context,\n                "Attachment migration left {locked} blob(s) plaintext (locked); the next open retries them."\n            );\n        }\n        Ok(())\n    })\n    .await?\n}\n\nfn file_hash(context: &Context, src: &Path) -> Result<blake3::Hash> {\n    ensure!(\n        !src.starts_with("$BLOBDIR/"),\n        "Use `get_abs_path()` to get the absolute path of the blobfile"\n    );\n    let mut hasher = blake3::Hasher::new();\n    let mut src_file = open_blob(context, src)?;\n    hasher\n        .update_reader(&mut src_file)\n        .context("update_reader")?;\n',
    ),
    dict(
        id="#22 attachment encryption (core/src/blob.rs, hunk 11)",
        file='core/src/blob.rs',
        applied='}\n\n/// Returns image file size and Exif.\n/// Infallible since Velta #22: `AttachmentReader::len()` and the Exif read\n/// cannot fail (clippy::unnecessary_wraps on the old Result wrapper).\nfn image_metadata(file: &mut AttachmentReader) -> (u64, Option<exif::Exif>) {\n    let len = file.len();\n    let mut bufreader = std::io::BufReader::new(file);\n    let exif = exif::Reader::new()\n        .continue_on_error(true)\n        .read_from_container(&mut bufreader)\n        .or_else(|e| e.distill_partial_result(|_errors| {}))\n        .ok();\n    (len, exif)\n}\n',
        anchor='}\n\n/// Returns image file size and Exif.\nfn image_metadata(file: &std::fs::File) -> Result<(u64, Option<exif::Exif>)> {\n    let len = file.metadata()?.len();\n    let mut bufreader = std::io::BufReader::new(file);\n    let exif = exif::Reader::new()\n        .continue_on_error(true)\n        .read_from_container(&mut bufreader)\n        .or_else(|e| e.distill_partial_result(|_errors| {}))\n        .ok();\n    Ok((len, exif))\n}\n',
        where="replace",
        text='}\n\n/// Returns image file size and Exif.\n/// Infallible since Velta #22: `AttachmentReader::len()` and the Exif read\n/// cannot fail (clippy::unnecessary_wraps on the old Result wrapper).\nfn image_metadata(file: &mut AttachmentReader) -> (u64, Option<exif::Exif>) {\n    let len = file.len();\n    let mut bufreader = std::io::BufReader::new(file);\n    let exif = exif::Reader::new()\n        .continue_on_error(true)\n        .read_from_container(&mut bufreader)\n        .or_else(|e| e.distill_partial_result(|_errors| {}))\n        .ok();\n    (len, exif)\n}\n',
    ),
    dict(
        id='#22 attachment encryption (core/src/blob.rs, hunk 5a)',
        file='core/src/blob.rs',
        applied='use crate::events::EventType;\nuse crate::log::warn;\nuse crate::message::Viewtype;\n',
        anchor='use crate::events::EventType;\nuse crate::log::{LogExt, warn};\nuse crate::message::Viewtype;\n',
        where="replace",
        text='use crate::events::EventType;\nuse crate::log::warn;\nuse crate::message::Viewtype;\n',
    ),
    dict(
        id='#22 attachment encryption (core/src/blob.rs, hunk 11a)',
        file='core/src/blob.rs',
        applied='            let imgreader = ImageReader::new(std::io::BufReader::new(&mut file))\n',
        anchor='            let imgreader = ImageReader::new(std::io::BufReader::new(&file))\n',
        where="replace",
        text='            let imgreader = ImageReader::new(std::io::BufReader::new(&mut file))\n',
    ),
    dict(
        id='#22 attachment encryption (core/src/blob/blob_tests.rs, hunk 12a)',
        file='core/src/blob/blob_tests.rs',
        applied='        let (_, exif) = image_metadata(&mut open_blob(&alice, &file)?);\n',
        anchor='        let (_, exif) = image_metadata(&std::fs::File::open(&file)?)?;\n',
        where="replace",
        text='        let (_, exif) = image_metadata(&mut open_blob(&alice, &file)?);\n',
    ),
    dict(
        id='#22 attachment encryption (core/src/blob/blob_tests.rs, hunk 12b)',
        file='core/src/blob/blob_tests.rs',
        applied='        let (_, exif) = image_metadata(&mut open_blob(&bob, &file_saved)?);\n        assert!(res_viewtype != Viewtype::Image || exif.is_none());\n',
        anchor='        let (_, exif) = image_metadata(&std::fs::File::open(&file_saved)?)?;\n        assert!(res_viewtype != Viewtype::Image || exif.is_none());\n',
        where="replace",
        text='        let (_, exif) = image_metadata(&mut open_blob(&bob, &file_saved)?);\n        assert!(res_viewtype != Viewtype::Image || exif.is_none());\n',
    ),
    dict(
        id='#22 attachment encryption (core/src/blob/blob_tests.rs, hunk 12c)',
        file='core/src/blob/blob_tests.rs',
        applied='    let (file_size, _) = image_metadata(&mut open_blob(&bob, &file_saved)?);\n',
        anchor='    let (file_size, _) = image_metadata(&std::fs::File::open(&file_saved)?)?;\n',
        where="replace",
        text='    let (file_size, _) = image_metadata(&mut open_blob(&bob, &file_saved)?);\n',
    ),
    dict(
        id='#22 attachment encryption (core/src/config.rs, hunk 13a)',
        file='core/src/config.rs',
        applied='use strum_macros::{AsRefStr, Display, EnumIter, EnumString};\n\nuse crate::blob::BlobObject;\n',
        anchor='use strum_macros::{AsRefStr, Display, EnumIter, EnumString};\nuse tokio::fs;\n\nuse crate::blob::BlobObject;\n',
        where="replace",
        text='use strum_macros::{AsRefStr, Display, EnumIter, EnumString};\n\nuse crate::blob::BlobObject;\n',
    ),
    dict(
        id='#22 attachment encryption (core/src/message.rs, hunk 26a)',
        file='core/src/message.rs',
        applied='use serde::{Deserialize, Serialize};\nuse tokio::fs;\n\nuse crate::blob::BlobObject;\n',
        anchor='use serde::{Deserialize, Serialize};\nuse tokio::{fs, io};\n\nuse crate::blob::BlobObject;\n',
        where="replace",
        text='use serde::{Deserialize, Serialize};\nuse tokio::fs;\n\nuse crate::blob::BlobObject;\n',
    ),
    dict(
        id='#22 attachment encryption (core/src/message.rs, hunk 27a)',
        file='core/src/message.rs',
        applied='            .create_new(true)\n            .open(path)\n            .await?\n            .into_std()\n            .await;\n        tokio::task::spawn_blocking(move || std::io::copy(&mut src, &mut dst)).await??;\n',
        anchor='            .create_new(true)\n            .open(path)\n            .await?;\n        io::copy(&mut src, &mut dst).await?;\n',
        where="replace",
        text='            .create_new(true)\n            .open(path)\n            .await?\n            .into_std()\n            .await;\n        tokio::task::spawn_blocking(move || std::io::copy(&mut src, &mut dst)).await??;\n',
    ),
    dict(
        id='#22 attachment encryption (core/src/mimefactory.rs, hunk 29a)',
        file='core/src/mimefactory.rs',
        applied='use mail_builder::mime::MimePart;\n\nuse crate::aheader::{Aheader, EncryptPreference};\n',
        anchor='use mail_builder::mime::MimePart;\nuse tokio::fs;\n\nuse crate::aheader::{Aheader, EncryptPreference};\n',
        where="replace",
        text='use mail_builder::mime::MimePart;\n\nuse crate::aheader::{Aheader, EncryptPreference};\n',
    ),
    dict(
        id='#22 attachment encryption (core/src/net/http.rs, hunk 31a)',
        file='core/src/net/http.rs',
        applied='use mime::Mime;\n\nuse crate::blob::BlobObject;\n',
        anchor='use mime::Mime;\nuse tokio::fs;\n\nuse crate::blob::BlobObject;\n',
        where="replace",
        text='use mime::Mime;\n\nuse crate::blob::BlobObject;\n',
    ),
    dict(
        id="#22 attachment encryption (core/src/blob/blob_tests.rs, hunk 12)",
        file='core/src/blob/blob_tests.rs',
        occ=7,
        applied='\n    Ok(())\n}\n\n#[tokio::test(flavor = "multi_thread", worker_threads = 2)]\nasync fn test_keyed_blobs_encrypt_and_deduplicate_plaintext() -> Result<()> {\n    let t = TestContext::new().await;\n    let key =\n        crate::attachment::AttachmentKey::from_db_key(&format!("x\'{}\'", "42".repeat(32)))?.unwrap();\n    *t.attachment_key.write() = Some(key);\n\n    let first = BlobObject::create_and_deduplicate_from_bytes(&t, FILE_BYTES, "foo.txt")?;\n    let second = BlobObject::create_and_deduplicate_from_bytes(&t, FILE_BYTES, "foo.txt")?;\n    assert_eq!(first.as_name(), second.as_name());\n    assert_eq!(first.as_name(), format!("$BLOBDIR/{FILE_DEDUPLICATED}"));\n    let physical = fs::read(first.to_abs_path()).await?;\n    assert!(physical.starts_with(b"VLTA"));\n    assert_ne!(physical, FILE_BYTES);\n    assert_eq!(first.read_bytes(&t)?, FILE_BYTES);\n    assert_eq!(first.plaintext_len(&t)?, FILE_BYTES.len() as u64);\n    Ok(())\n}\n\n#[tokio::test(flavor = "multi_thread", worker_threads = 2)]\nasync fn test_legacy_blob_migration_is_atomic_and_skips_backup_files() -> Result<()> {\n    let t = TestContext::new().await;\n    let path = t.get_blobdir().join("legacy.jpg");\n    let backup = t.get_blobdir().join("dc_database_backup.sqlite");\n    fs::write(&path, b"legacy image").await?;\n    fs::write(&backup, b"backup database").await?;\n    let key =\n        crate::attachment::AttachmentKey::from_db_key(&format!("x\'{}\'", "42".repeat(32)))?.unwrap();\n    *t.attachment_key.write() = Some(key);\n\n    migrate_plaintext_blobs(&t).await?;\n    assert!(fs::read(&path).await?.starts_with(b"VLTA"));\n    assert_eq!(open_blob(&t, &path)?.read_all()?, b"legacy image");\n    assert_eq!(fs::read(&backup).await?, b"backup database");\n    assert!(\n        fs::read_dir(t.get_blobdir())\n            .await?\n            .next_entry()\n            .await?\n            .is_some()\n    );\n    Ok(())\n}\n',
        anchor='\n    Ok(())\n}\n',
        where="replace",
        text='\n    Ok(())\n}\n\n#[tokio::test(flavor = "multi_thread", worker_threads = 2)]\nasync fn test_keyed_blobs_encrypt_and_deduplicate_plaintext() -> Result<()> {\n    let t = TestContext::new().await;\n    let key =\n        crate::attachment::AttachmentKey::from_db_key(&format!("x\'{}\'", "42".repeat(32)))?.unwrap();\n    *t.attachment_key.write() = Some(key);\n\n    let first = BlobObject::create_and_deduplicate_from_bytes(&t, FILE_BYTES, "foo.txt")?;\n    let second = BlobObject::create_and_deduplicate_from_bytes(&t, FILE_BYTES, "foo.txt")?;\n    assert_eq!(first.as_name(), second.as_name());\n    assert_eq!(first.as_name(), format!("$BLOBDIR/{FILE_DEDUPLICATED}"));\n    let physical = fs::read(first.to_abs_path()).await?;\n    assert!(physical.starts_with(b"VLTA"));\n    assert_ne!(physical, FILE_BYTES);\n    assert_eq!(first.read_bytes(&t)?, FILE_BYTES);\n    assert_eq!(first.plaintext_len(&t)?, FILE_BYTES.len() as u64);\n    Ok(())\n}\n\n#[tokio::test(flavor = "multi_thread", worker_threads = 2)]\nasync fn test_legacy_blob_migration_is_atomic_and_skips_backup_files() -> Result<()> {\n    let t = TestContext::new().await;\n    let path = t.get_blobdir().join("legacy.jpg");\n    let backup = t.get_blobdir().join("dc_database_backup.sqlite");\n    fs::write(&path, b"legacy image").await?;\n    fs::write(&backup, b"backup database").await?;\n    let key =\n        crate::attachment::AttachmentKey::from_db_key(&format!("x\'{}\'", "42".repeat(32)))?.unwrap();\n    *t.attachment_key.write() = Some(key);\n\n    migrate_plaintext_blobs(&t).await?;\n    assert!(fs::read(&path).await?.starts_with(b"VLTA"));\n    assert_eq!(open_blob(&t, &path)?.read_all()?, b"legacy image");\n    assert_eq!(fs::read(&backup).await?, b"backup database");\n    assert!(\n        fs::read_dir(t.get_blobdir())\n            .await?\n            .next_entry()\n            .await?\n            .is_some()\n    );\n    Ok(())\n}\n',
    ),
    dict(
        id="#22 attachment encryption (core/src/config.rs, hunk 13)",
        file='core/src/config.rs',
        applied='                            .set_raw_config(key.as_ref(), Some(blob.as_name()))\n                            .await?;\n                        if sync {\n                            let buf = blob.read_bytes(self)?;\n                            better_value = base64::engine::general_purpose::STANDARD.encode(buf);\n                            value = Some(&better_value);\n                        }\n',
        anchor='                            .set_raw_config(key.as_ref(), Some(blob.as_name()))\n                            .await?;\n                        if sync {\n                            let buf = fs::read(blob.to_abs_path()).await?;\n                            better_value = base64::engine::general_purpose::STANDARD.encode(buf);\n                            value = Some(&better_value);\n                        }\n',
        where="replace",
        text='                            .set_raw_config(key.as_ref(), Some(blob.as_name()))\n                            .await?;\n                        if sync {\n                            let buf = blob.read_bytes(self)?;\n                            better_value = base64::engine::general_purpose::STANDARD.encode(buf);\n                            value = Some(&better_value);\n                        }\n',
    ),
    dict(
        id="#22 attachment encryption (core/src/contact.rs, hunk 14)",
        file='core/src/contact.rs',
        applied='use crate::param::{Param, Params};\nuse crate::pgp::{addresses_from_public_key, merge_openpgp_certificates};\nuse crate::sync::{self, Sync::*};\nuse crate::tools::{\n    SystemTime, duration_to_str, get_abs_path, normalize_text, read_file, time, to_lowercase,\n};\nuse crate::{chat, chatlist_events, ensure_and_debug_assert, stock_str};\n\n/// If the contact\'s "last seen" is newer, the contact freshness is set to "recently seen".\n',
        anchor='use crate::param::{Param, Params};\nuse crate::pgp::{addresses_from_public_key, merge_openpgp_certificates};\nuse crate::sync::{self, Sync::*};\nuse crate::tools::{SystemTime, duration_to_str, get_abs_path, normalize_text, time, to_lowercase};\nuse crate::{chat, chatlist_events, ensure_and_debug_assert, stock_str};\n\n/// If the contact\'s "last seen" is newer, the contact freshness is set to "recently seen".\n',
        where="replace",
        text='use crate::param::{Param, Params};\nuse crate::pgp::{addresses_from_public_key, merge_openpgp_certificates};\nuse crate::sync::{self, Sync::*};\nuse crate::tools::{\n    SystemTime, duration_to_str, get_abs_path, normalize_text, read_file, time, to_lowercase,\n};\nuse crate::{chat, chatlist_events, ensure_and_debug_assert, stock_str};\n\n/// If the contact\'s "last seen" is newer, the contact freshness is set to "recently seen".\n',
    ),
    dict(
        id="#22 attachment encryption (core/src/contact.rs, hunk 15)",
        file='core/src/contact.rs',
        applied='        let key = c\n            .public_key(context)\n            .await?\n            .map(|k| minimize_autocrypt_certificate(&k).to_base64());\n        let profile_image = match c.get_profile_image_ext(context, false).await? {\n            None => None,\n            Some(path) => read_file(context, &path)\n                .await\n                .log_err(context)\n                .ok()\n',
        anchor='        let key = c\n            .public_key(context)\n            .await?\n            .map(|k| minimize_autocrypt_certificate(&k).to_base64());\n        let profile_image = match c.get_profile_image_ext(context, false).await? {\n            None => None,\n            Some(path) => tokio::fs::read(path)\n                .await\n                .log_err(context)\n                .ok()\n',
        where="replace",
        text='        let key = c\n            .public_key(context)\n            .await?\n            .map(|k| minimize_autocrypt_certificate(&k).to_base64());\n        let profile_image = match c.get_profile_image_ext(context, false).await? {\n            None => None,\n            Some(path) => read_file(context, &path)\n                .await\n                .log_err(context)\n                .ok()\n',
    ),
    dict(
        id="#22 attachment encryption (core/src/context.rs, hunk 16)",
        file='core/src/context.rs',
        applied='use ratelimit::Ratelimit;\nuse tokio::sync::{Mutex, Notify, RwLock};\n\nuse crate::attachment::AttachmentKey;\nuse crate::chat::{self, ChatId, get_chat_cnt};\nuse crate::config::Config;\nuse crate::constants::{self, DC_VERSION_STR};\n',
        anchor='use ratelimit::Ratelimit;\nuse tokio::sync::{Mutex, Notify, RwLock};\n\nuse crate::chat::{self, ChatId, get_chat_cnt};\nuse crate::config::Config;\nuse crate::constants::{self, DC_VERSION_STR};\n',
        where="replace",
        text='use ratelimit::Ratelimit;\nuse tokio::sync::{Mutex, Notify, RwLock};\n\nuse crate::attachment::AttachmentKey;\nuse crate::chat::{self, ChatId, get_chat_cnt};\nuse crate::config::Config;\nuse crate::constants::{self, DC_VERSION_STR};\n',
    ),
    dict(
        id="#22 attachment encryption (core/src/context.rs, hunk 17)",
        file='core/src/context.rs',
        applied='pub struct InnerContext {\n    /// Blob directory path\n    pub(crate) blobdir: PathBuf,\n    pub(crate) attachment_key: parking_lot::RwLock<Option<AttachmentKey>>,\n    pub(crate) attachment_migration: Mutex<()>,\n    pub(crate) sql: Sql,\n    /// The global "ongoing" process state.\n    ///\n',
        anchor='pub struct InnerContext {\n    /// Blob directory path\n    pub(crate) blobdir: PathBuf,\n    pub(crate) sql: Sql,\n    /// The global "ongoing" process state.\n    ///\n',
        where="replace",
        text='pub struct InnerContext {\n    /// Blob directory path\n    pub(crate) blobdir: PathBuf,\n    pub(crate) attachment_key: parking_lot::RwLock<Option<AttachmentKey>>,\n    pub(crate) attachment_migration: Mutex<()>,\n    pub(crate) sql: Sql,\n    /// The global "ongoing" process state.\n    ///\n',
    ),
    dict(
        id="#22 attachment encryption (core/src/context.rs, hunk 18)",
        file='core/src/context.rs',
        applied='        Ok(context)\n    }\n\n    pub(crate) fn attachment_key(&self) -> Option<AttachmentKey> {\n        self.attachment_key.read().clone()\n    }\n\n    /// Returns a weak reference to this [`Context`].\n    pub(crate) fn get_weak_context(&self) -> WeakContext {\n        WeakContext {\n',
        anchor='        Ok(context)\n    }\n\n    /// Returns a weak reference to this [`Context`].\n    pub(crate) fn get_weak_context(&self) -> WeakContext {\n        WeakContext {\n',
        where="replace",
        text='        Ok(context)\n    }\n\n    pub(crate) fn attachment_key(&self) -> Option<AttachmentKey> {\n        self.attachment_key.read().clone()\n    }\n\n    /// Returns a weak reference to this [`Context`].\n    pub(crate) fn get_weak_context(&self) -> WeakContext {\n        WeakContext {\n',
    ),
    dict(
        id="#22 attachment encryption (core/src/context.rs, hunk 19)",
        file='core/src/context.rs',
        applied='let key = AttachmentKey::from_db_key(&passphrase)?;',
        anchor='    #[deprecated(since = "TBD")]\n    pub async fn open(&self, passphrase: String) -> Result<bool> {\n        if self.sql.check_passphrase(passphrase.clone()).await? {\n            let encrypted = !passphrase.is_empty();\n            self.sql.open(self, passphrase).await?;\n            if encrypted {\n                let mut msg = Message::new_text(\n                    "⚠️ This profile uses experimental database encryption \\\n                     that is no longer supported. The next version of Delta Chat will not open it.\\n\\n\\\n                     👉 To keep your chats:\\n\\n\\\n                     - Export a backup via \\"Settings / Chats / Export Backup\\"\\n\\n\\\n                     - In the profile switcher, choose \\"Add Profile / I Already Have a Profile / Restore from Backup\\" and select the backup\\n\\n\\\n                     - Only if this was successful, delete the old profile"\n                        .to_string(),\n                );\n                let important = true; // Show a notification to the user\n                chat::add_device_msg_with_importance(\n                    self,\n                    Some("encrypted-db-unsupported"),\n                    Some(&mut msg),\n                    important,\n                    time(),\n                )\n                .await\n                .log_err(self)\n                .ok();\n            }\n            Ok(true)\n        } else {\n            Ok(false)\n',
        where="replace",
        text='    #[deprecated(since = "TBD")]\n    pub async fn open(&self, passphrase: String) -> Result<bool> {\n        if self.sql.check_passphrase(passphrase.clone()).await? {\n            let encrypted = !passphrase.is_empty();\n            self.sql.open(self, passphrase.clone()).await?;\n            let key = AttachmentKey::from_db_key(&passphrase)?;\n            *self.attachment_key.write() = key;\n            if self.attachment_key.read().is_some() {\n                let context = self.clone();\n                tokio::spawn(async move {\n                    if let Err(err) = crate::blob::migrate_plaintext_blobs(&context).await {\n                        warn!(context, "Attachment migration failed: {err:#}.");\n                    }\n                });\n            }\n            if encrypted {\n                let mut msg = Message::new_text(\n                    "⚠️ This profile uses experimental database encryption \\\n                     that is no longer supported. The next version of Delta Chat will not open it.\\n\\n\\\n                     👉 To keep your chats:\\n\\n\\\n                     - Export a backup via \\"Settings / Chats / Export Backup\\"\\n\\n\\\n                     - In the profile switcher, choose \\"Add Profile / I Already Have a Profile / Restore from Backup\\" and select the backup\\n\\n\\\n                     - Only if this was successful, delete the old profile"\n                        .to_string(),\n                );\n                let important = true; // Show a notification to the user\n                chat::add_device_msg_with_importance(\n                    self,\n                    Some("encrypted-db-unsupported"),\n                    Some(&mut msg),\n                    important,\n                    time(),\n                )\n                .await\n                .log_err(self)\n                .ok();\n            }\n            Ok(true)\n        } else {\n            Ok(false)\n',
    ),
    dict(
        id="#22 attachment encryption (core/src/context.rs, hunk 20)",
        file='core/src/context.rs',
        applied='        let inner = InnerContext {\n            id,\n            blobdir,\n            attachment_key: parking_lot::RwLock::new(None),\n            attachment_migration: Mutex::new(()),\n            running_state: RwLock::new(Default::default()),\n            sql: Sql::new(dbfile),\n            background_task_mutex: Mutex::new(()),\n',
        anchor='        let inner = InnerContext {\n            id,\n            blobdir,\n            running_state: RwLock::new(Default::default()),\n            sql: Sql::new(dbfile),\n            background_task_mutex: Mutex::new(()),\n',
        where="replace",
        text='        let inner = InnerContext {\n            id,\n            blobdir,\n            attachment_key: parking_lot::RwLock::new(None),\n            attachment_migration: Mutex::new(()),\n            running_state: RwLock::new(Default::default()),\n            sql: Sql::new(dbfile),\n            background_task_mutex: Mutex::new(()),\n',
    ),
    dict(
        id="#22 attachment encryption (core/src/imex.rs, hunk 21)",
        file='core/src/imex.rs',
        applied='            .ok();\n    }\n    if res.is_ok() {\n        crate::blob::migrate_plaintext_blobs(context)\n            .await\n            .log_err(context)\n            .ok();\n    }\n    if res.is_ok() {\n        delete_and_reset_all_device_msgs(context)\n            .await\n            .log_err(context)\n',
        anchor='            .ok();\n    }\n    if res.is_ok() {\n        delete_and_reset_all_device_msgs(context)\n            .await\n            .log_err(context)\n',
        where="replace",
        text='            .ok();\n    }\n    if res.is_ok() {\n        crate::blob::migrate_plaintext_blobs(context)\n            .await\n            .log_err(context)\n            .ok();\n    }\n    if res.is_ok() {\n        delete_and_reset_all_device_msgs(context)\n            .await\n            .log_err(context)\n',
    ),
    dict(
        id="#22 attachment encryption (core/src/imex.rs, hunk 22)",
        file='core/src/imex.rs',
        applied='    let mut file_size = 0;\n    file_size += temp_db_path.metadata()?.len();\n    for blob in blobdir.iter() {\n        file_size += blob.plaintext_len(context)?\n    }\n\n    export_backup_stream(context, &temp_db_path, blobdir, file, file_size)\n',
        anchor='    let mut file_size = 0;\n    file_size += temp_db_path.metadata()?.len();\n    for blob in blobdir.iter() {\n        file_size += blob.to_abs_path().metadata()?.len()\n    }\n\n    export_backup_stream(context, &temp_db_path, blobdir, file, file_size)\n',
        where="replace",
        text='    let mut file_size = 0;\n    file_size += temp_db_path.metadata()?.len();\n    for blob in blobdir.iter() {\n        file_size += blob.plaintext_len(context)?\n    }\n\n    export_backup_stream(context, &temp_db_path, blobdir, file, file_size)\n',
    ),
    dict(
        id="#22 attachment encryption (core/src/imex.rs, hunk 23)",
        file='core/src/imex.rs',
        applied='        .await?;\n\n    for blob in blobdir.iter() {\n        let mut source = blob.open(context)?;\n        let plaintext_len = source.len();\n        let (writer, mut reader) = tokio::io::duplex(64 * 1024);\n        let mut writer = tokio_util::io::SyncIoBridge::new(writer);\n        let copy = tokio::task::spawn_blocking(move || std::io::copy(&mut source, &mut writer));\n        let mut header = tokio_tar::Header::new_gnu();\n        header.set_size(plaintext_len);\n        header.set_mode(0o644);\n        let path_in_archive = PathBuf::from(BLOBS_BACKUP_NAME).join(blob.as_name());\n        builder\n            .append_data(&mut header, path_in_archive, &mut reader)\n            .await?;\n        copy.await??;\n    }\n',
        anchor='        .await?;\n\n    for blob in blobdir.iter() {\n        let mut file = File::open(blob.to_abs_path()).await?;\n        let path_in_archive = PathBuf::from(BLOBS_BACKUP_NAME).join(blob.as_name());\n        builder.append_file(path_in_archive, &mut file).await?;\n    }\n',
        where="replace",
        text='        .await?;\n\n    for blob in blobdir.iter() {\n        let mut source = blob.open(context)?;\n        let plaintext_len = source.len();\n        let (writer, mut reader) = tokio::io::duplex(64 * 1024);\n        let mut writer = tokio_util::io::SyncIoBridge::new(writer);\n        let copy = tokio::task::spawn_blocking(move || std::io::copy(&mut source, &mut writer));\n        let mut header = tokio_tar::Header::new_gnu();\n        header.set_size(plaintext_len);\n        header.set_mode(0o644);\n        let path_in_archive = PathBuf::from(BLOBS_BACKUP_NAME).join(blob.as_name());\n        builder\n            .append_data(&mut header, path_in_archive, &mut reader)\n            .await?;\n        copy.await??;\n    }\n',
    ),
    dict(
        id="#22 attachment encryption (core/src/imex/transfer.rs, hunk 24)",
        file='core/src/imex/transfer.rs',
        applied='        let mut file_size = dbfile.metadata()?.len();\n        for blob in blobdir.iter() {\n            file_size = file_size\n                .checked_add(blob.plaintext_len(&context)?)\n                .context("File size overflow")?;\n        }\n\n',
        anchor='        let mut file_size = dbfile.metadata()?.len();\n        for blob in blobdir.iter() {\n            file_size = file_size\n                .checked_add(blob.to_abs_path().metadata()?.len())\n                .context("File size overflow")?;\n        }\n\n',
        where="replace",
        text='        let mut file_size = dbfile.metadata()?.len();\n        for blob in blobdir.iter() {\n            file_size = file_size\n                .checked_add(blob.plaintext_len(&context)?)\n                .context("File size overflow")?;\n        }\n\n',
    ),
    dict(
        id="#22 attachment encryption (core/src/lib.rs, hunk 25)",
        file='core/src/lib.rs',
        applied='\nmod aheader;\npub mod appversions;\npub use velta_attachment as attachment;\nmod autorelay;\npub mod blob;\npub mod calls;\n',
        anchor='\nmod aheader;\npub mod appversions;\nmod autorelay;\npub mod blob;\npub mod calls;\n',
        where="replace",
        text='\nmod aheader;\npub mod appversions;\npub use velta_attachment as attachment;\nmod autorelay;\npub mod blob;\npub mod calls;\n',
    ),
    dict(
        id="#22 attachment encryption (core/src/message.rs, hunk 26)",
        file='core/src/message.rs',
        applied='        let path = self\n            .get_file(context)\n            .context("vCard message does not have an attachment")?;\n        let bytes = read_file(context, &path).await?;\n        let vcard_contents = std::str::from_utf8(&bytes).context("vCard is not a valid UTF-8")?;\n        Ok(parse_vcard(vcard_contents))\n    }\n',
        anchor='        let path = self\n            .get_file(context)\n            .context("vCard message does not have an attachment")?;\n        let bytes = tokio::fs::read(path).await?;\n        let vcard_contents = std::str::from_utf8(&bytes).context("vCard is not a valid UTF-8")?;\n        Ok(parse_vcard(vcard_contents))\n    }\n',
        where="replace",
        text='        let path = self\n            .get_file(context)\n            .context("vCard message does not have an attachment")?;\n        let bytes = read_file(context, &path).await?;\n        let vcard_contents = std::str::from_utf8(&bytes).context("vCard is not a valid UTF-8")?;\n        Ok(parse_vcard(vcard_contents))\n    }\n',
    ),
    dict(
        id="#22 attachment encryption (core/src/message.rs, hunk 27)",
        file='core/src/message.rs',
        applied='    /// Save file copy at the user-provided path.\n    pub async fn save_file(&self, context: &Context, path: &Path) -> Result<()> {\n        let path_src = self.get_file(context).context("No file")?;\n        let mut src = crate::blob::open_blob(context, &path_src)?;\n        let mut dst = fs::OpenOptions::new()\n            .write(true)\n            .create_new(true)\n',
        anchor='    /// Save file copy at the user-provided path.\n    pub async fn save_file(&self, context: &Context, path: &Path) -> Result<()> {\n        let path_src = self.get_file(context).context("No file")?;\n        let mut src = fs::OpenOptions::new().read(true).open(path_src).await?;\n        let mut dst = fs::OpenOptions::new()\n            .write(true)\n            .create_new(true)\n',
        where="replace",
        text='    /// Save file copy at the user-provided path.\n    pub async fn save_file(&self, context: &Context, path: &Path) -> Result<()> {\n        let path_src = self.get_file(context).context("No file")?;\n        let mut src = crate::blob::open_blob(context, &path_src)?;\n        let mut dst = fs::OpenOptions::new()\n            .write(true)\n            .create_new(true)\n',
    ),
    dict(
        id="#22 attachment encryption (core/src/message.rs, hunk 28)",
        file='core/src/message.rs',
        applied='\n    /// Updates message state from the vCard attachment.\n    pub(crate) async fn try_set_vcard(&mut self, context: &Context, path: &Path) -> Result<()> {\n        let vcard = read_file(context, path)\n            .await\n            .with_context(|| format!("Could not read {path:?}"))?;\n        if let Some(summary) = get_vcard_summary(&vcard) {\n',
        anchor='\n    /// Updates message state from the vCard attachment.\n    pub(crate) async fn try_set_vcard(&mut self, context: &Context, path: &Path) -> Result<()> {\n        let vcard = fs::read(path)\n            .await\n            .with_context(|| format!("Could not read {path:?}"))?;\n        if let Some(summary) = get_vcard_summary(&vcard) {\n',
        where="replace",
        text='\n    /// Updates message state from the vCard attachment.\n    pub(crate) async fn try_set_vcard(&mut self, context: &Context, path: &Path) -> Result<()> {\n        let vcard = read_file(context, path)\n            .await\n            .with_context(|| format!("Could not read {path:?}"))?;\n        if let Some(summary) = get_vcard_summary(&vcard) {\n',
    ),
    dict(
        id="#22 attachment encryption (core/src/mimefactory.rs, hunk 29)",
        file='core/src/mimefactory.rs',
        applied='#[allow(clippy::unused_async)] // Velta #22: read_bytes() is sync; the async shape matches upstream\nasync fn build_body_file(context: &Context, msg: &Message) -> Result<MimePart<\'static>> {\n    let file_name = msg.get_filename().context("msg has no file")?;\n    let blob = msg\n        .param\n        .get_file_blob(context)?\n        .context("msg has no file")?;\n    let mimetype = msg\n        .param\n        .get(Param::MimeType)\n        .unwrap_or("application/octet-stream")\n        .to_string();\n    let body = blob.read_bytes(context)?;\n\n    // create mime part, for Content-Disposition, see RFC 2183.\n    // `Content-Disposition: attachment` seems not to make a difference to `Content-Disposition: inline`\n',
        anchor='async fn build_body_file(context: &Context, msg: &Message) -> Result<MimePart<\'static>> {\n    let file_name = msg.get_filename().context("msg has no file")?;\n    let blob = msg\n        .param\n        .get_file_blob(context)?\n        .context("msg has no file")?;\n    let mimetype = msg\n        .param\n        .get(Param::MimeType)\n        .unwrap_or("application/octet-stream")\n        .to_string();\n    let body = fs::read(blob.to_abs_path()).await?;\n\n    // create mime part, for Content-Disposition, see RFC 2183.\n    // `Content-Disposition: attachment` seems not to make a difference to `Content-Disposition: inline`\n',
        where="replace",
        text='#[allow(clippy::unused_async)] // Velta #22: read_bytes() is sync; the async shape matches upstream\nasync fn build_body_file(context: &Context, msg: &Message) -> Result<MimePart<\'static>> {\n    let file_name = msg.get_filename().context("msg has no file")?;\n    let blob = msg\n        .param\n        .get_file_blob(context)?\n        .context("msg has no file")?;\n    let mimetype = msg\n        .param\n        .get(Param::MimeType)\n        .unwrap_or("application/octet-stream")\n        .to_string();\n    let body = blob.read_bytes(context)?;\n\n    // create mime part, for Content-Disposition, see RFC 2183.\n    // `Content-Disposition: attachment` seems not to make a difference to `Content-Disposition: inline`\n',
    ),
    dict(
        id="#22 attachment encryption (core/src/mimefactory.rs, hunk 30)",
        file='core/src/mimefactory.rs',
        applied='#[allow(clippy::unused_async)] // Velta #22: read_bytes() is sync; the async shape matches upstream\nasync fn build_avatar_file(context: &Context, path: &str) -> Result<String> {\n    let blob = match path.starts_with("$BLOBDIR/") {\n        true => BlobObject::from_name(context, path)?,\n        false => BlobObject::from_path(context, path.as_ref())?,\n    };\n    let body = blob.read_bytes(context)?;\n    let encoded_body = base64::engine::general_purpose::STANDARD\n        .encode(&body)\n        .chars()\n',
        anchor='async fn build_avatar_file(context: &Context, path: &str) -> Result<String> {\n    let blob = match path.starts_with("$BLOBDIR/") {\n        true => BlobObject::from_name(context, path)?,\n        false => BlobObject::from_path(context, path.as_ref())?,\n    };\n    let body = fs::read(blob.to_abs_path()).await?;\n    let encoded_body = base64::engine::general_purpose::STANDARD\n        .encode(&body)\n        .chars()\n',
        where="replace",
        text='#[allow(clippy::unused_async)] // Velta #22: read_bytes() is sync; the async shape matches upstream\nasync fn build_avatar_file(context: &Context, path: &str) -> Result<String> {\n    let blob = match path.starts_with("$BLOBDIR/") {\n        true => BlobObject::from_name(context, path)?,\n        false => BlobObject::from_path(context, path.as_ref())?,\n    };\n    let body = blob.read_bytes(context)?;\n    let encoded_body = base64::engine::general_purpose::STANDARD\n        .encode(&body)\n        .chars()\n',
    ),
    dict(
        id="#22 attachment encryption (core/src/net/http.rs, hunk 31)",
        file='core/src/net/http.rs',
        applied='    let is_stale = now > stale_timestamp;\n\n    let blob_object = BlobObject::from_name(context, &blob_name)?;\n    let blob = match blob_object\n        .read_bytes(context)\n        .with_context(|| format!("Failed to read blob for {url:?} cache entry."))\n    {\n        Ok(blob) => blob,\n',
        anchor='    let is_stale = now > stale_timestamp;\n\n    let blob_object = BlobObject::from_name(context, &blob_name)?;\n    let blob_abs_path = blob_object.to_abs_path();\n    let blob = match fs::read(blob_abs_path)\n        .await\n        .with_context(|| format!("Failed to read blob for {url:?} cache entry."))\n    {\n        Ok(blob) => blob,\n',
        where="replace",
        text='    let is_stale = now > stale_timestamp;\n\n    let blob_object = BlobObject::from_name(context, &blob_name)?;\n    let blob = match blob_object\n        .read_bytes(context)\n        .with_context(|| format!("Failed to read blob for {url:?} cache entry."))\n    {\n        Ok(blob) => blob,\n',
    ),
    dict(
        id='#22 attachment encryption (core/src/qr_code_generator.rs, hunk 33a)',
        file='core/src/qr_code_generator.rs',
        applied='Some(path) => crate::blob::open_blob(context, &path)',
        anchor='        image: match image {\n            Some(path) => tokio::fs::read(path)\n                .await\n                .context("Cannot read avatar for QR code")\n',
        where="replace",
        text='        image: match image {\n            // Velta #22 (#178): avatars are encrypted at rest; read through the blob layer.\n            Some(path) => crate::blob::open_blob(context, &path)\n                .and_then(|reader| reader.read_all())\n                .context("Cannot read avatar for QR code")\n',
    ),
    dict(
        id='#22 attachment encryption (core/src/qr_code_generator.rs, hunk 33b test)',
        file='core/src/qr_code_generator.rs',
        applied='fn test_velta_overlay_reads_keyed_avatar()',
        anchor='    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]\n    async fn test_get_overlay_cannot_read_avatar() -> Result<()> {\n',
        where="before",
        text='    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]\n    async fn test_velta_overlay_reads_keyed_avatar() -> Result<()> {\n        // Velta #22 (#178): an avatar encrypted at rest reaches the QR overlay as plaintext.\n        let mut tcm = TestContextManager::new();\n        let alice = &tcm.alice().await;\n        let key =\n            crate::attachment::AttachmentKey::from_db_key(&format!("x\'{}\'", "42".repeat(32)))?\n                .unwrap();\n        *alice.attachment_key.write() = Some(key);\n        let file = alice.dir.path().join("avatar.png");\n        tokio::fs::write(&file, include_bytes!("../test-data/image/avatar64x64.png")).await?;\n        alice\n            .set_config(Config::Selfavatar, Some(file.to_str().unwrap()))\n            .await?;\n        let stored = alice.get_config(Config::Selfavatar).await?.unwrap();\n        assert!(tokio::fs::read(&stored).await?.starts_with(b"VLTA"));\n        let qr = securejoin::get_securejoin_qr(alice, None).await?;\n        let Overlay::Avatar {\n            image: Some(image), ..\n        } = get_overlay(alice, &qr).await?\n        else {\n            panic!("own contact QR code has no avatar");\n        };\n        assert!(image::load_from_memory(&image).is_ok());\n        Ok(())\n    }\n\n',
    ),
    dict(
        id="#22 attachment encryption (core/src/tools.rs, hunk 34)",
        file='core/src/tools.rs',
        applied='\npub(crate) async fn get_filebytes(context: &Context, path: &Path) -> Result<u64> {\n    let path_abs = get_abs_path(context, path);\n    Ok(crate::blob::open_blob(context, &path_abs)?.len())\n}\n\npub(crate) async fn delete_file(context: &Context, path: &Path) -> Result<()> {\n',
        anchor='\npub(crate) async fn get_filebytes(context: &Context, path: &Path) -> Result<u64> {\n    let path_abs = get_abs_path(context, path);\n    let meta = fs::metadata(&path_abs).await?;\n    Ok(meta.len())\n}\n\npub(crate) async fn delete_file(context: &Context, path: &Path) -> Result<()> {\n',
        where="replace",
        text='\npub(crate) async fn get_filebytes(context: &Context, path: &Path) -> Result<u64> {\n    let path_abs = get_abs_path(context, path);\n    Ok(crate::blob::open_blob(context, &path_abs)?.len())\n}\n\npub(crate) async fn delete_file(context: &Context, path: &Path) -> Result<()> {\n',
    ),
    dict(
        id="#22 attachment encryption (core/src/tools.rs, hunk 35)",
        file='core/src/tools.rs',
        applied='pub async fn read_file(context: &Context, path: &Path) -> Result<Vec<u8>> {\n    let path_abs = get_abs_path(context, path);\n\n    match crate::blob::open_blob(context, &path_abs).and_then(|reader| reader.read_all()) {\n        Ok(bytes) => Ok(bytes),\n        Err(err) => {\n            warn!(\n                context,\n                "Cannot read \\"{}\\" or file is empty: {}",\n                path.display(),\n                err\n            );\n            Err(err) // no .into(): read_all() already yields anyhow::Error (clippy::useless_conversion)\n        }\n    }\n}\n',
        anchor='pub async fn read_file(context: &Context, path: &Path) -> Result<Vec<u8>> {\n    let path_abs = get_abs_path(context, path);\n\n    match fs::read(&path_abs).await {\n        Ok(bytes) => Ok(bytes),\n        Err(err) => {\n            warn!(\n                context,\n                "Cannot read \\"{}\\" or file is empty: {}",\n                path.display(),\n                err\n            );\n            Err(err.into())\n        }\n    }\n}\n',
        where="replace",
        text='pub async fn read_file(context: &Context, path: &Path) -> Result<Vec<u8>> {\n    let path_abs = get_abs_path(context, path);\n\n    match crate::blob::open_blob(context, &path_abs).and_then(|reader| reader.read_all()) {\n        Ok(bytes) => Ok(bytes),\n        Err(err) => {\n            warn!(\n                context,\n                "Cannot read \\"{}\\" or file is empty: {}",\n                path.display(),\n                err\n            );\n            Err(err) // no .into(): read_all() already yields anyhow::Error (clippy::useless_conversion)\n        }\n    }\n}\n',
    ),
    dict(
        id="#22 attachment encryption (core/src/webxdc.rs, hunk 36)",
        file='core/src/webxdc.rs',
        applied='use anyhow::{Context as _, Result, anyhow, bail, ensure, format_err};\n\nuse async_zip::tokio::read::seek::ZipFileReader as SeekZipFileReader;\ntype BlobZipReader = SeekZipFileReader<Cursor<Vec<u8>>>;\n\nasync fn open_zip(context: &Context, path: &Path) -> Result<BlobZipReader> {\n    let reader = open_blob(context, path)?;\n    let bytes = tokio::task::spawn_blocking(move || reader.read_all()).await??;\n    Ok(SeekZipFileReader::with_tokio(Cursor::new(bytes)).await?)\n}\nuse deltachat_contact_tools::sanitize_bidi_characters;\nuse deltachat_derive::FromSql;\nuse image::{ImageFormat, ImageReader};\n',
        anchor='use anyhow::{Context as _, Result, anyhow, bail, ensure, format_err};\n\nuse async_zip::tokio::read::seek::ZipFileReader as SeekZipFileReader;\nuse deltachat_contact_tools::sanitize_bidi_characters;\nuse deltachat_derive::FromSql;\nuse image::{ImageFormat, ImageReader};\n',
        where="replace",
        text='use anyhow::{Context as _, Result, anyhow, bail, ensure, format_err};\n\nuse async_zip::tokio::read::seek::ZipFileReader as SeekZipFileReader;\ntype BlobZipReader = SeekZipFileReader<Cursor<Vec<u8>>>;\n\nasync fn open_zip(context: &Context, path: &Path) -> Result<BlobZipReader> {\n    let reader = open_blob(context, path)?;\n    let bytes = tokio::task::spawn_blocking(move || reader.read_all()).await??;\n    Ok(SeekZipFileReader::with_tokio(Cursor::new(bytes)).await?)\n}\nuse deltachat_contact_tools::sanitize_bidi_characters;\nuse deltachat_derive::FromSql;\nuse image::{ImageFormat, ImageReader};\n',
    ),
    dict(
        id="#22 attachment encryption (core/src/webxdc.rs, hunk 37)",
        file='core/src/webxdc.rs',
        applied='use serde::{Deserialize, Serialize};\nuse serde_json::Value;\nuse sha2::{Digest, Sha256};\n\nuse crate::blob::open_blob;\nuse crate::chat::{self, CantSendReason, Chat};\nuse crate::constants::Chattype;\nuse crate::contact::ContactId;\n',
        anchor='use serde::{Deserialize, Serialize};\nuse serde_json::Value;\nuse sha2::{Digest, Sha256};\nuse tokio::{fs::File, io::BufReader};\n\nuse crate::chat::{self, CantSendReason, Chat};\nuse crate::constants::Chattype;\nuse crate::contact::ContactId;\n',
        where="replace",
        text='use serde::{Deserialize, Serialize};\nuse serde_json::Value;\nuse sha2::{Digest, Sha256};\n\nuse crate::blob::open_blob;\nuse crate::chat::{self, CantSendReason, Chat};\nuse crate::constants::Chattype;\nuse crate::contact::ContactId;\n',
    ),
    dict(
        id="#22 attachment encryption (core/src/webxdc.rs, hunk 38)",
        file='core/src/webxdc.rs',
        applied='    pub(crate) async fn ensure_sendable_webxdc_file(&self, path: &Path) -> Result<()> {\n        let filename = path.to_str().unwrap_or_default();\n\n        let valid = match open_zip(self, path).await {\n            Ok(archive) => {\n                if find_zip_entry(archive.file(), "index.html").is_none() {\n                    warn!(self, "{} misses index.html", filename);\n',
        anchor='    pub(crate) async fn ensure_sendable_webxdc_file(&self, path: &Path) -> Result<()> {\n        let filename = path.to_str().unwrap_or_default();\n\n        let file = BufReader::new(File::open(path).await?);\n        let valid = match SeekZipFileReader::with_tokio(file).await {\n            Ok(archive) => {\n                if find_zip_entry(archive.file(), "index.html").is_none() {\n                    warn!(self, "{} misses index.html", filename);\n',
        where="replace",
        text='    pub(crate) async fn ensure_sendable_webxdc_file(&self, path: &Path) -> Result<()> {\n        let filename = path.to_str().unwrap_or_default();\n\n        let valid = match open_zip(self, path).await {\n            Ok(archive) => {\n                if find_zip_entry(archive.file(), "index.html").is_none() {\n                    warn!(self, "{} misses index.html", filename);\n',
    ),
    dict(
        id="#22 attachment encryption (core/src/webxdc.rs, hunk 39)",
        file='core/src/webxdc.rs',
        applied='async fn get_blob(archive: &mut BlobZipReader',
        anchor='    Ok(manifest)\n}\n\nasync fn get_blob(archive: &mut SeekZipFileReader<BufReader<File>>, name: &str) -> Result<Vec<u8>> {\n    let (i, _) =\n        find_zip_entry(archive.file(), name).ok_or_else(|| anyhow!("no entry found for {name}"))?;\n    let mut reader = archive.reader_with_entry(i).await?;\n',
        where="replace",
        text='    Ok(manifest)\n}\n\nasync fn get_blob(archive: &mut BlobZipReader, name: &str) -> Result<Vec<u8>> {\n    let (i, _) =\n        find_zip_entry(archive.file(), name).ok_or_else(|| anyhow!("no entry found for {name}"))?;\n    let mut reader = archive.reader_with_entry(i).await?;\n',
    ),
    dict(
        id="#22 attachment encryption (core/src/webxdc.rs, hunk 40)",
        file='core/src/webxdc.rs',
        applied='    async fn get_webxdc_archive(&self, context: &Context) -> Result<BlobZipReader> {\n        let path = self\n            .get_file(context)\n            .ok_or_else(|| format_err!("No webxdc instance file."))?;\n        let path_abs = get_abs_path(context, &path);\n        let archive = open_zip(context, &path_abs).await?;\n        Ok(archive)\n    }\n\n',
        anchor='    async fn get_webxdc_archive(\n        &self,\n        context: &Context,\n    ) -> Result<SeekZipFileReader<BufReader<File>>> {\n        let path = self\n            .get_file(context)\n            .ok_or_else(|| format_err!("No webxdc instance file."))?;\n        let path_abs = get_abs_path(context, &path);\n        let file = BufReader::new(File::open(path_abs).await?);\n        let archive = SeekZipFileReader::with_tokio(file).await?;\n        Ok(archive)\n    }\n\n',
        where="replace",
        text='    async fn get_webxdc_archive(&self, context: &Context) -> Result<BlobZipReader> {\n        let path = self\n            .get_file(context)\n            .ok_or_else(|| format_err!("No webxdc instance file."))?;\n        let path_abs = get_abs_path(context, &path);\n        let archive = open_zip(context, &path_abs).await?;\n        Ok(archive)\n    }\n\n',
    ),

    # ---- Velta #23 (#relays): automatic relay onboarding is opt-in ----
    dict(
        id="#23 autorelay opt-in (core/src/configure.rs, hunk 1)",
        file='core/src/configure.rs',
        applied='        // Velta #23 (#relays): automatic relay onboarding is opt-in — the\n        // user picks relays; the Relays modal toggles it back on.\n        self.set_config_bool(Config::Autorelay, false).await?;\n        emit_progress(self, 1000);',
        anchor='        self.set_config_bool(Config::Autorelay, true).await?;\n        emit_progress(self, 1000);',
        where="replace",
        text='        // Velta #23 (#relays): automatic relay onboarding is opt-in — the\n        // user picks relays; the Relays modal toggles it back on.\n        self.set_config_bool(Config::Autorelay, false).await?;\n        emit_progress(self, 1000);',
    ),

    # ---- Velta #24 (#189): per-relay enable/disable (pause without delete) ----
    dict(
        id="#24 disabled-transport helpers (transport.rs)",
        file="core/src/transport.rs",
        applied="Velta patch (#24, #189): ui-config key holding the addresses of paused",
        anchor="    Ok(addrs)\n}\n\n/// Deletes the transport row unless it is newer than `remove_timestamp`,\n",
        where="replace",
        text="    Ok(addrs)\n}\n\n/// Velta patch (#24, #189): ui-config key holding the addresses of paused\n/// transports as a JSON array. Velta-owned like `ui.velta.send_transport`\n/// (patch #11): stored verbatim, per device, not synced.\npub const VELTA_DISABLED_TRANSPORTS_KEY: &str = \"ui.velta.disabled_transports\";\n\n/// Velta patch (#24, #189): lowercased addresses of paused transports.\n/// A missing or unreadable key means \"nothing paused\" — the paused list\n/// must never be able to take the whole profile down by being corrupt.\npub async fn velta_disabled_transports(context: &Context) -> Result<Vec<String>> {\n    Ok(context\n        .get_ui_config(VELTA_DISABLED_TRANSPORTS_KEY)\n        .await?\n        .and_then(|json| serde_json::from_str::<Vec<String>>(&json).ok())\n        .unwrap_or_default()\n        .into_iter()\n        .map(|addr| addr.trim().to_lowercase())\n        .filter(|addr| !addr.is_empty())\n        .collect())\n}\n\n/// Velta patch (#24, #189): pause (`enabled = false`) or resume a transport.\n/// Pausing keeps the transport configured: sends exclude it immediately and\n/// fetch skips it at the next IO start; stored mail and the config stay.\n/// Unknown addresses are stored verbatim and stay inert until one exists.\npub async fn velta_set_transport_enabled(\n    context: &Context,\n    addr: &str,\n    enabled: bool,\n) -> Result<()> {\n    let addr = addr.trim().to_lowercase();\n    anyhow::ensure!(!addr.is_empty(), \"empty transport address\");\n    let mut disabled = velta_disabled_transports(context).await?;\n    if enabled {\n        disabled.retain(|a| a != &addr);\n    } else if !disabled.contains(&addr) {\n        disabled.push(addr);\n    }\n    let json = serde_json::to_string(&disabled)?;\n    context\n        .set_ui_config(VELTA_DISABLED_TRANSPORTS_KEY, Some(&json))\n        .await?;\n    Ok(())\n}\n\n/// Velta patch (#24, #189): `(addr, enabled)` per configured transport,\n/// in list_transports order.\npub async fn velta_transport_states(context: &Context) -> Result<Vec<(String, bool)>> {\n    let disabled = velta_disabled_transports(context).await?;\n    let addrs: Vec<String> = context\n        .sql\n        .query_map_vec(\n            \"SELECT addr FROM transports ORDER BY add_timestamp DESC, id DESC\",\n            (),\n            |row| Ok(row.get(0)?),\n        )\n        .await?;\n    Ok(addrs\n        .into_iter()\n        .map(|addr| {\n            let enabled = !disabled.contains(&addr.to_lowercase());\n            (addr, enabled)\n        })\n        .collect())\n}\n\n/// Deletes the transport row unless it is newer than `remove_timestamp`,\n",
    ),
    dict(
        id="#24 pinned transport ignores a paused relay (smtp.rs)",
        file="core/src/smtp.rs",
        applied="Velta patch (#24, #189): a paused transport is never pinned",
        anchor="    else {\n        return Ok(None);\n    };\n    context\n        .sql\n        .query_get_value(\"SELECT id FROM transports WHERE addr=?\", (addr,))\n        .await\n}\n\n/// Velta patch (#11): whether the pin is backing off after a recent connect\n",
        where="replace",
        text="    else {\n        return Ok(None);\n    };\n    // Velta patch (#24, #189): a paused transport is never pinned.\n    if crate::transport::velta_disabled_transports(context)\n        .await?\n        .contains(&addr)\n    {\n        return Ok(None);\n    }\n    context\n        .sql\n        .query_get_value(\"SELECT id FROM transports WHERE addr=?\", (addr,))\n        .await\n}\n\n/// Velta patch (#11): whether the pin is backing off after a recent connect\n",
    ),
    dict(
        id="#24 send path excludes paused transports (smtp.rs)",
        file="core/src/smtp.rs",
        applied="Velta patch (#24, #189): paused transports never send",
        anchor="        // Velta patch (#11): pinned transport first unless backing off.\n        let mut transports = upstream_sorted_transports(context).await?;\n        velta_pin_first(&mut transports, velta_pin, &self.velta_connect_failed);\n",
        where="replace",
        text="        // Velta patch (#11): pinned transport first unless backing off.\n        let mut transports = upstream_sorted_transports(context).await?;\n        // Velta patch (#24, #189): paused transports never send. If every\n        // transport is paused, sending fails — the profile is offline by\n        // choice.\n        let velta_disabled = crate::transport::velta_disabled_transports(context).await?;\n        transports.retain(|(_, lp)| !velta_disabled.contains(&lp.addr.to_lowercase()));\n        velta_pin_first(&mut transports, velta_pin, &self.velta_connect_failed);\n",
    ),
    dict(
        id="#24 test-only send order excludes paused transports (smtp.rs)",
        file="core/src/smtp.rs",
        applied="Velta patch (#24, #189): paused transports are excluded, so tests",
        anchor="async fn sorted_transports(context: &Context) -> Result<Vec<(u32, ConfiguredLoginParam)>> {\n    let mut transports = upstream_sorted_transports(context).await?;\n    let pin = velta_pinned_transport(context).await?;\n    velta_pin_first(&mut transports, pin, &Default::default());\n    Ok(transports)\n}\n",
        where="replace",
        text="async fn sorted_transports(context: &Context) -> Result<Vec<(u32, ConfiguredLoginParam)>> {\n    let mut transports = upstream_sorted_transports(context).await?;\n    // Velta patch (#24, #189): paused transports are excluded, so tests\n    // exercise the send order the production path uses.\n    let velta_disabled = crate::transport::velta_disabled_transports(context).await?;\n    transports.retain(|(_, lp)| !velta_disabled.contains(&lp.addr.to_lowercase()));\n    let pin = velta_pinned_transport(context).await?;\n    velta_pin_first(&mut transports, pin, &Default::default());\n    Ok(transports)\n}\n",
    ),
    dict(
        id="#24 background fetch skips paused transports (scheduler.rs)",
        file="core/src/scheduler.rs",
        applied="Velta patch (#24, #189): paused transports are not fetched",
        anchor="        let stop_token = CancellationToken::new();\n        let mut set = JoinSet::new();\n        for (transport_id, param) in ConfiguredLoginParam::load_all(context).await? {\n            let context = context.clone();\n            let stop_token = stop_token.clone();\n",
        where="replace",
        text="        let stop_token = CancellationToken::new();\n        let mut set = JoinSet::new();\n        // Velta patch (#24, #189): paused transports are not fetched.\n        let velta_disabled = crate::transport::velta_disabled_transports(context).await?;\n        for (transport_id, param) in ConfiguredLoginParam::load_all(context).await? {\n            if velta_disabled.contains(&param.addr.to_lowercase()) {\n                continue;\n            }\n            let context = context.clone();\n            let stop_token = stop_token.clone();\n",
    ),
    dict(
        id="#24 inbox loops skip paused transports (scheduler.rs)",
        file="core/src/scheduler.rs",
        applied="Velta patch (#24, #189): paused transports stay down; toggling",
        anchor="        let mut inboxes = Vec::new();\n\n        for (transport_id, configured_login_param) in ConfiguredLoginParam::load_all(ctx).await? {\n            let (conn_state, inbox_handlers) =\n",
        where="replace",
        text="        let mut inboxes = Vec::new();\n\n        // Velta patch (#24, #189): paused transports stay down; toggling\n        // takes effect at the next IO start. Sends exclude them immediately.\n        let velta_disabled = crate::transport::velta_disabled_transports(ctx).await?;\n        for (transport_id, configured_login_param) in ConfiguredLoginParam::load_all(ctx).await? {\n            if velta_disabled.contains(&configured_login_param.addr.to_lowercase()) {\n                continue;\n            }\n            let (conn_state, inbox_handlers) =\n",
    ),
    dict(
        id="#24 VeltaTransportState type (login_param.rs)",
        file="core/deltachat-jsonrpc/src/api/types/login_param.rs",
        applied="One transport's paused state (Velta #24, #189)",
        anchor="    /// Max recipients per SMTP message (`maxsmtprecipients`), if advertised.\n    pub max_smtp_rcpt_to: Option<u32>,\n}\n",
        where="replace",
        text="    /// Max recipients per SMTP message (`maxsmtprecipients`), if advertised.\n    pub max_smtp_rcpt_to: Option<u32>,\n}\n\n/// One transport's paused state (Velta #24, #189).\n#[derive(Serialize, Deserialize, TypeDef, schemars::JsonSchema)]\n#[serde(rename_all = \"camelCase\")]\npub struct VeltaTransportState {\n    /// Transport email address.\n    pub addr: String,\n\n    /// False when the user paused this relay: no fetch, no sends.\n    pub enabled: bool,\n}\n",
    ),
    dict(
        id="#24 import the state type (api.rs)",
        file="core/deltachat-jsonrpc/src/api.rs",
        applied="Velta #24 (#189)",
        anchor="use types::login_param::JsonrpcTransportServerMetadata;\n",
        where="replace",
        text="use types::login_param::JsonrpcTransportServerMetadata;\nuse types::login_param::VeltaTransportState; // Velta #24 (#189)\n",
    ),
    dict(
        id="#24 set/list transport-state RPCs (api.rs)",
        file="core/deltachat-jsonrpc/src/api.rs",
        applied="Velta #24 (#189): pause or resume a transport",
        anchor="    /// Returns relay capabilities per transport address, as advertised by the\n",
        where="replace",
        text="    /// Velta #24 (#189): pause or resume a transport. A paused transport\n    /// keeps its address and stored mail but sends nothing and is not\n    /// fetched at the next IO start. Fully reversible.\n    async fn set_transport_enabled(\n        &self,\n        account_id: u32,\n        addr: String,\n        enabled: bool,\n    ) -> Result<()> {\n        let ctx = self.get_context(account_id).await?;\n        deltachat::transport::velta_set_transport_enabled(&ctx, &addr, enabled).await\n    }\n\n    /// Velta #24 (#189): the paused state per transport address, in\n    /// list_transports order.\n    async fn list_transport_states(&self, account_id: u32) -> Result<Vec<VeltaTransportState>> {\n        let ctx = self.get_context(account_id).await?;\n        Ok(deltachat::transport::velta_transport_states(&ctx)\n            .await?\n            .into_iter()\n            .map(|(addr, enabled)| VeltaTransportState { addr, enabled })\n            .collect())\n    }\n\n    /// Returns relay capabilities per transport address, as advertised by the\n",
    ),
    dict(
        id="#24 paused-transport tests (smtp_tests.rs)",
        file="core/src/smtp/smtp_tests.rs",
        applied="Velta patch (#24, #189): pausing a transport hides it from the send",
        anchor="    // Empty = unset.\n    t.set_ui_config(super::VELTA_SEND_TRANSPORT_KEY, Some(\"\"))\n        .await?;\n    assert_eq!(super::velta_pinned_transport(t).await?, None);\n    Ok(())\n}\n",
        where="replace",
        text="    // Empty = unset.\n    t.set_ui_config(super::VELTA_SEND_TRANSPORT_KEY, Some(\"\"))\n        .await?;\n    assert_eq!(super::velta_pinned_transport(t).await?, None);\n    Ok(())\n}\n\n// Velta patch (#24, #189): pausing a transport hides it from the send\n// order and voids the pin; the roundtrip is case-insensitive and unknown\n// addresses are stored but stay inert.\n#[tokio::test(flavor = \"multi_thread\", worker_threads = 2)]\nasync fn test_velta_transport_enabled() -> Result<()> {\n    let t = TestContext::new().await;\n    transport::add_pseudo_transport(&t, \"foo@example.net\").await?;\n    transport::add_pseudo_transport(&t, \"bar@example.net\").await?;\n    transport::add_pseudo_transport(&t, \"baz@example.net\").await?;\n\n    // Nothing paused initially.\n    assert!(\n        crate::transport::velta_disabled_transports(&t)\n            .await?\n            .is_empty()\n    );\n    let addrs = |v: Vec<(u32, crate::transport::ConfiguredLoginParam)>| {\n        v.into_iter()\n            .map(|(_, lp)| lp.addr.to_lowercase())\n            .collect::<Vec<_>>()\n    };\n    let before = addrs(super::sorted_transports(&t).await?);\n    assert_eq!(before.len(), 3);\n\n    // Pause one: it drops out of the send order, case-insensitively.\n    crate::transport::velta_set_transport_enabled(&t, \"Bar@Example.net\", false).await?;\n    assert!(\n        crate::transport::velta_disabled_transports(&t)\n            .await?\n            .contains(&\"bar@example.net\".to_string())\n    );\n    let after = addrs(super::sorted_transports(&t).await?);\n    assert_eq!(after, vec![\"foo@example.net\", \"baz@example.net\"]);\n\n    // A pin on a paused transport is ignored.\n    t.set_ui_config(super::VELTA_SEND_TRANSPORT_KEY, Some(\"bar@example.net\"))\n        .await?;\n    assert_eq!(super::velta_pinned_transport(&t).await?, None);\n\n    // Clear the pin before re-checking the order: it still names bar.\n    t.set_ui_config(super::VELTA_SEND_TRANSPORT_KEY, Some(\"\"))\n        .await?;\n\n    // Resume: the transport is back. Unpausing an unknown address is a\n    // no-op that must not error.\n    crate::transport::velta_set_transport_enabled(&t, \"bar@example.net\", true).await?;\n    assert_eq!(addrs(super::sorted_transports(&t).await?), before);\n    crate::transport::velta_set_transport_enabled(&t, \"gone@example.net\", true).await?;\n    assert!(\n        crate::transport::velta_disabled_transports(&t)\n            .await?\n            .is_empty()\n    );\n    Ok(())\n}\n",
    ),

    # ---- VENDORISSUES #22: config cache lock held across SQL awaits ----
    # Sql::set_raw_config held config_cache.write() across its INSERT, and a
    # cache miss in get_raw_config held it across the SELECT. Both wait for a
    # pool connection / the write permit; while a long SQL holder (receive,
    # housekeeping, a heavy chatlist query on a big encrypted db) keeps them
    # waiting, the queued writer on the fair RwLock blocks EVERY config read
    # -- and nearly every RPC reads config (get_config, chatlist items,
    # get_chat): the whole app froze ("rpc timeout: get_config") until the
    # SQL holder finished. A separate config_mtx now serializes setters and
    # cache fills; the cache lock is only taken for the in-memory get/insert.
    # Plus slow-SQL diagnostics: Sql::call records pool waits and connection
    # holds >= 2 s, drained into velta.log by the Android shell.
    dict(
        id="#22 config_mtx field (sql.rs)",
        file="core/src/sql.rs",
        applied="Velta #22: serializes config setters",
        anchor="    /// Cache of `config` table.\n    pub(crate) config_cache: RwLock<HashMap<String, Option<String>>>,\n}\n",
        where="replace",
        text="    /// Cache of `config` table.\n    pub(crate) config_cache: RwLock<HashMap<String, Option<String>>>,\n\n    /// Velta #22: serializes config setters and cache fills, so the cache\n    /// lock itself is never held across an SQL await.\n    config_mtx: tokio::sync::Mutex<()>,\n}\n",
    ),
    dict(
        id="#22 config_mtx init (sql.rs)",
        file="core/src/sql.rs",
        applied="            config_mtx: Default::default(),\n",
        anchor="            is_encrypted: Default::default(),\n            config_cache: Default::default(),\n        }\n",
        where="replace",
        text="            is_encrypted: Default::default(),\n            config_cache: Default::default(),\n            config_mtx: Default::default(),\n        }\n",
    ),
    dict(
        id="#22 set/get_raw_config without the cache lock across SQL (sql.rs)",
        file="core/src/sql.rs",
        applied="Velta #22: never hold config_cache across SQL",
        anchor="""    pub async fn set_raw_config(&self, key: &str, value: Option<&str>) -> Result<()> {
        let mut lock = self.config_cache.write().await;
        if let Some(value) = value {
            self.execute(
                "INSERT OR REPLACE INTO config (keyname, value) VALUES (?, ?)",
                (key, value),
            )
            .await?;
        } else {
            self.execute("DELETE FROM config WHERE keyname=?", (key,))
                .await?;
        }
        lock.insert(key.to_string(), value.map(|s| s.to_string()));
        drop(lock);

        Ok(())
    }

    /// Get configuration options from the database.
    pub async fn get_raw_config(&self, key: &str) -> Result<Option<String>> {
        let lock = self.config_cache.read().await;
        let cached = lock.get(key).cloned();
        drop(lock);

        if let Some(c) = cached {
            return Ok(c);
        }

        let mut lock = self.config_cache.write().await;
        let value = self
            .query_get_value("SELECT value FROM config WHERE keyname=?", (key,))
            .await
            .context(format!("failed to fetch raw config: {key}"))?;
        lock.insert(key.to_string(), value.clone());
        drop(lock);

        Ok(value)
    }
""",
        where="replace",
        text="""    pub async fn set_raw_config(&self, key: &str, value: Option<&str>) -> Result<()> {
        // Velta #22: never hold config_cache across SQL. Setters and cache
        // fills serialize on config_mtx instead; the cache lock is only held
        // for the in-memory insert, so cached reads never wait for SQL.
        let _guard = self.config_mtx.lock().await;
        if let Some(value) = value {
            self.execute(
                "INSERT OR REPLACE INTO config (keyname, value) VALUES (?, ?)",
                (key, value),
            )
            .await?;
        } else {
            self.execute("DELETE FROM config WHERE keyname=?", (key,))
                .await?;
        }
        self.config_cache
            .write()
            .await
            .insert(key.to_string(), value.map(|s| s.to_string()));

        Ok(())
    }

    /// Get configuration options from the database.
    pub async fn get_raw_config(&self, key: &str) -> Result<Option<String>> {
        if let Some(c) = self.config_cache.read().await.get(key).cloned() {
            return Ok(c);
        }

        // Velta #22: see set_raw_config. Re-check under config_mtx: a setter
        // may have filled the key meanwhile.
        let _guard = self.config_mtx.lock().await;
        if let Some(c) = self.config_cache.read().await.get(key).cloned() {
            return Ok(c);
        }
        let value = self
            .query_get_value("SELECT value FROM config WHERE keyname=?", (key,))
            .await
            .context(format!("failed to fetch raw config: {key}"))?;
        self.config_cache
            .write()
            .await
            .insert(key.to_string(), value.clone());

        Ok(value)
    }
""",
    ),
    dict(
        id="#22 slow SQL diagnostics in Sql::call (sql.rs)",
        file="core/src/sql.rs",
        applied="Velta #22 diagnostics: slow pool waits / connection holds.",
        anchor="""        let lock = self.pool.read().await;
        let pool = lock.as_ref().context("no SQL connection")?;
        let mut conn = pool.get(query_only).await?;
        let res = tokio::task::block_in_place(move || function(&mut conn))?;
        Ok(res)
    }
""",
        where="replace",
        text="""        let lock = self.pool.read().await;
        let pool = lock.as_ref().context("no SQL connection")?;
        // Velta #22 diagnostics: slow pool waits / connection holds.
        // tools::SystemTime, not std::time::Instant: Instant::now() panics
        // on wasm32-unknown-unknown (#261).
        let waited = SystemTime::now();
        let mut conn = pool.get(query_only).await?;
        let held = SystemTime::now();
        let wait_ms = held.duration_since(waited).unwrap_or_default().as_millis();
        let res = tokio::task::block_in_place(move || function(&mut conn));
        let held_ms = SystemTime::now()
            .duration_since(held)
            .unwrap_or_default()
            .as_millis();
        note_slow_sql(query_only, wait_ms, held_ms);
        res
    }
""",
    ),
    dict(
        id="#22 slow SQL log + take_slow_sql_log (sql.rs)",
        file="core/src/sql.rs",
        applied="Velta #22 diagnostics: recent slow SQL calls",
        anchor="    /// Allocates a connection and calls `function` with the connection.\n",
        where="before",
        text="""    /// Velta #22 diagnostics: recent slow SQL calls (oldest first), drained
    /// by the embedding app into its log.
    pub fn take_slow_sql_log() -> Vec<String> {
        std::mem::take(&mut *SLOW_SQL.lock())
    }

""",
    ),
    dict(
        id="#22 SLOW_SQL static (sql.rs)",
        file="core/src/sql.rs",
        applied="Velta #22 diagnostics: slow SQL calls since the last drain",
        anchor="impl Sql {\n    /// Creates new SQL database.\n",
        where="before",
        text="""/// Velta #22 diagnostics: slow SQL calls since the last drain (bounded).
static SLOW_SQL: parking_lot::Mutex<Vec<String>> = parking_lot::Mutex::new(Vec::new());

/// Velta #22 diagnostics: records a pool wait or connection hold >= 2 s.
fn note_slow_sql(query_only: bool, wait_ms: u128, hold_ms: u128) {
    if wait_ms < 2000 && hold_ms < 2000 {
        return;
    }
    let kind = if query_only { "read" } else { "write" };
    let mut log = SLOW_SQL.lock();
    if log.len() < 64 {
        log.push(format!(
            "slow sql: {kind} connection waited {wait_ms} ms, held {hold_ms} ms"
        ));
    }
}

""",
    ),
    dict(
        id="#22 behavioral test: cached config reads never wait for SQL (sql_tests.rs)",
        file="core/src/sql/sql_tests.rs",
        applied="test_velta_config_read_not_blocked_by_sql_holder",
        anchor="#[test]\nfn test_maybe_add_file() {\n",
        where="before",
        text="""/// Velta #22: a long SQL holder plus a queued set_config must not block
/// cached config reads (they used to wait on the config cache lock the
/// setter held across its INSERT: every RPC froze).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn test_velta_config_read_not_blocked_by_sql_holder() -> Result<()> {
    let t = TestContext::new_alice().await;
    t.sql.set_raw_config("velta_probe", Some("1")).await?;
    // Hold the write connection for 3 s.
    let holder = {
        let ctx = t.ctx.clone();
        tokio::spawn(async move {
            ctx.sql
                .call_write(|_conn| {
                    std::thread::sleep(std::time::Duration::from_secs(3));
                    Ok(())
                })
                .await
        })
    };
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    let setter = {
        let ctx = t.ctx.clone();
        tokio::spawn(async move { ctx.sql.set_raw_config("velta_other", Some("2")).await })
    };
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    let started = std::time::Instant::now();
    let v = t.sql.get_raw_config("velta_probe").await?;
    let took = started.elapsed();
    assert_eq!(v.as_deref(), Some("1"));
    assert!(
        took < std::time::Duration::from_millis(500),
        "cached config read waited {took:?}"
    );
    holder.await??;
    setter.await??;
    assert_eq!(
        t.sql.get_raw_config("velta_other").await?.as_deref(),
        Some("2")
    );
    let slow = Sql::take_slow_sql_log();
    assert!(
        slow.iter()
            .any(|l| l.starts_with("slow sql: write connection")),
        "{slow:?}"
    );
    Ok(())
}

""",
    ),

    dict(
        id="#22 public drain for slow SQL diagnostics (lib.rs)",
        file="core/src/lib.rs",
        applied="Velta #22 diagnostics: drain slow SQL records",
        anchor="pub mod headerdef;\n",
        where="before",
        text="/// Velta #22 diagnostics: drain slow SQL records (`sql` is private).\npub fn velta_take_slow_sql_log() -> Vec<String> {\n    sql::Sql::take_slow_sql_log()\n}\n\n",
    ),


    # ---- #25-#28 (#241): stall follow-ups. Ops anchor on the patched
    # tree, so they stay last.
    dict(
        id='#25 update_metadata refresh path without the metadata lock (imap.rs)',
        file='core/src/imap.rs',
        applied='Velta #25 (#241): never hold `context.metadata` across IMAP',
        anchor='        let mut lock = context.metadata.write().await;\n        let transport_id = self.transport_id();\n        // Velta #16: capabilities of this session, recorded below.\n        let velta_caps = (\n            Some(self.capabilities.can_idle),\n            Some(self.capabilities.can_compress),\n        );\n\n        if !self.can_metadata() {\n            lock.entry(transport_id).or_default();\n        }\n        if let Some(old_metadata) = lock.get_mut(&transport_id) {\n            (old_metadata.velta_can_idle, old_metadata.velta_can_compress) = velta_caps;\n            let now = time();\n',
        where='replace',
        text='        let transport_id = self.transport_id();\n        // Velta #16: capabilities of this session, recorded below.\n        let velta_caps = (\n            Some(self.capabilities.can_idle),\n            Some(self.capabilities.can_compress),\n        );\n\n        // Velta #25 (#241): never hold `context.metadata` across IMAP\n        // METADATA or TURN DNS work (a dead proxy held it for 30 s and\n        // get_server_metadata / ice_servers froze). Short lock to read the\n        // state, network unlocked, short lock to store the result.\n        let velta_known_expiry = {\n            let mut lock = context.metadata.write().await;\n            if !self.can_metadata() {\n                lock.entry(transport_id).or_default();\n            }\n            lock.get_mut(&transport_id).map(|old_metadata| {\n                (old_metadata.velta_can_idle, old_metadata.velta_can_compress) = velta_caps;\n                old_metadata.ice_servers_expiration_timestamp\n            })\n        };\n        if let Some(velta_expiry) = velta_known_expiry {\n            let now = time();\n',
    ),
    dict(
        id='#25 update_metadata refresh stores under a short lock (imap.rs)',
        file='core/src/imap.rs',
        applied='// Velta #25: results gathered unlocked, stored below.',
        anchor='            if now + 3600 * 12 < old_metadata.ice_servers_expiration_timestamp {\n                return Ok(());\n            }\n\n            let mut got_turn_server = false;\n            if self.can_metadata() {',
        where='replace',
        text='            if now + 3600 * 12 < velta_expiry {\n                return Ok(());\n            }\n\n            // Velta #25: results gathered unlocked, stored below.\n            let mut velta_turn = None;\n            let mut velta_app_versions = None;\n            let mut got_turn_server = false;\n            if self.can_metadata() {',
    ),
    dict(
        id='#25 update_metadata refresh loop body (imap.rs)',
        file='core/src/imap.rs',
        applied='// Velta #25: store under a short lock (no await inside).',
        anchor='                        match create_ice_servers_from_metadata(&value).await {\n                            Ok((parsed_timestamp, parsed_ice_servers)) => {\n                                old_metadata.ice_servers_expiration_timestamp = parsed_timestamp;\n                                old_metadata.ice_servers = parsed_ice_servers;\n                                got_turn_server = true;\n                            }\n                            Err(err) => {\n                                warn!(context, "Failed to parse TURN server metadata: {err:#}.");\n                            }\n                        }\n                    } else if m.entry == "/shared/vendor/deltachat/appversions" {\n                        old_metadata.app_versions = m.value;\n                    }\n                }\n            }\n            if !got_turn_server {\n                info!(context, "Will use fallback ICE servers.");\n                // Set expiration timestamp 7 days in the future so we don\'t request it again.\n                old_metadata.ice_servers_expiration_timestamp = time() + 3600 * 24 * 7;\n                old_metadata.ice_servers = create_fallback_ice_servers();\n            }\n            return Ok(());\n        }\n',
        where='replace',
        text='                        match create_ice_servers_from_metadata(&value).await {\n                            Ok((parsed_timestamp, parsed_ice_servers)) => {\n                                velta_turn = Some((parsed_timestamp, parsed_ice_servers));\n                                got_turn_server = true;\n                            }\n                            Err(err) => {\n                                warn!(context, "Failed to parse TURN server metadata: {err:#}.");\n                            }\n                        }\n                    } else if m.entry == "/shared/vendor/deltachat/appversions" {\n                        velta_app_versions = Some(m.value);\n                    }\n                }\n            }\n            if !got_turn_server {\n                info!(context, "Will use fallback ICE servers.");\n                // Set expiration timestamp 7 days in the future so we don\'t request it again.\n                velta_turn = Some((time() + 3600 * 24 * 7, create_fallback_ice_servers()));\n            }\n            // Velta #25: store under a short lock (no await inside).\n            let mut lock = context.metadata.write().await;\n            if let Some(old_metadata) = lock.get_mut(&transport_id) {\n                if let Some(app_versions) = velta_app_versions {\n                    old_metadata.app_versions = app_versions;\n                }\n                if let Some((expiry, ice_servers)) = velta_turn {\n                    old_metadata.ice_servers_expiration_timestamp = expiry;\n                    old_metadata.ice_servers = ice_servers;\n                }\n            }\n            return Ok(());\n        }\n',
    ),
    dict(
        id='#25 update_metadata first fetch stores under a short lock (imap.rs)',
        file='core/src/imap.rs',
        applied='// Velta #25: the first fetch also stores under a short lock.',
        anchor='        lock.insert(\n            transport_id,\n            ServerMetadata {\n                comment,',
        where='replace',
        text='        // Velta #25: the first fetch also stores under a short lock.\n        context.metadata.write().await.insert(\n            transport_id,\n            ServerMetadata {\n                comment,',
    ),
    dict(
        id='#26 config_gen field (sql.rs)',
        file='core/src/sql.rs',
        applied='    /// Velta #26 (#241): bumped by every config write/uncache/import BEFORE',
        anchor='    config_mtx: tokio::sync::Mutex<()>,\n}\n',
        where='replace',
        text='    config_mtx: tokio::sync::Mutex<()>,\n\n    /// Velta #26 (#241): bumped by every config write/uncache/import BEFORE\n    /// it changes the DB, so a cache-miss read (no mutex) that raced a write\n    /// does not store its now-stale value in the cache.\n    config_gen: std::sync::atomic::AtomicU64,\n}\n',
    ),
    dict(
        id='#26 config_gen init (sql.rs)',
        file='core/src/sql.rs',
        applied='            config_gen: Default::default(), // Velta #26\n',
        anchor='            config_mtx: Default::default(),\n        }\n',
        where='replace',
        text='            config_mtx: Default::default(),\n            config_gen: Default::default(), // Velta #26\n        }\n',
    ),
    dict(
        id='#26 import bumps config_gen (sql.rs)',
        file='core/src/sql.rs',
        applied='// Velta #26: in-flight cache-miss reads must not refill pre-import values.',
        anchor='        let mut config_cache = self.config_cache.write().await;\n        config_cache.clear();\n',
        where='replace',
        text='        let mut config_cache = self.config_cache.write().await;\n        config_cache.clear();\n        // Velta #26: in-flight cache-miss reads must not refill pre-import values.\n        self.config_gen\n            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);\n',
    ),
    dict(
        id='#26 set_raw_config bumps config_gen (sql.rs)',
        file='core/src/sql.rs',
        applied='// Velta #26: invalidate racing cache-miss fills before the write.',
        anchor='        let _guard = self.config_mtx.lock().await;\n        if let Some(value) = value {',
        where='replace',
        text='        let _guard = self.config_mtx.lock().await;\n        // Velta #26: invalidate racing cache-miss fills before the write.\n        self.config_gen\n            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);\n        if let Some(value) = value {',
    ),
    dict(
        id='#26 get_raw_config cache miss without config_mtx (sql.rs)',
        file='core/src/sql.rs',
        applied='// Velta #26 (#241): a cache miss takes no mutex',
        anchor='        // Velta #22: see set_raw_config. Re-check under config_mtx: a setter\n        // may have filled the key meanwhile.\n        let _guard = self.config_mtx.lock().await;\n        if let Some(c) = self.config_cache.read().await.get(key).cloned() {\n            return Ok(c);\n        }\n        let value = self\n            .query_get_value("SELECT value FROM config WHERE keyname=?", (key,))\n            .await\n            .context(format!("failed to fetch raw config: {key}"))?;\n        self.config_cache\n            .write()\n            .await\n            .insert(key.to_string(), value.clone());\n\n        Ok(value)',
        where='replace',
        text='        // Velta #26 (#241): a cache miss takes no mutex (it queued behind a\n        // setter waiting on the write connection: uncached get_config timed\n        // out in stalls). The fill is skipped when any write bumped\n        // config_gen since the read began, so a stale value never lands.\n        let generation = self.config_gen.load(std::sync::atomic::Ordering::SeqCst);\n        let value = self\n            .query_get_value("SELECT value FROM config WHERE keyname=?", (key,))\n            .await\n            .context(format!("failed to fetch raw config: {key}"))?;\n        let mut cache = self.config_cache.write().await;\n        if self.config_gen.load(std::sync::atomic::Ordering::SeqCst) == generation {\n            cache.insert(key.to_string(), value.clone());\n        }\n\n        Ok(value)',
    ),
    dict(
        id='#26 uncache_raw_config bumps config_gen (sql.rs)',
        file='core/src/sql.rs',
        applied='// Velta #26: a racing cache-miss fill must not resurrect the entry.',
        anchor='    pub(crate) async fn uncache_raw_config(&self, key: &str) {\n        let mut lock = self.config_cache.write().await;\n        lock.remove(key);',
        where='replace',
        text='    pub(crate) async fn uncache_raw_config(&self, key: &str) {\n        let mut lock = self.config_cache.write().await;\n        // Velta #26: a racing cache-miss fill must not resurrect the entry.\n        self.config_gen\n            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);\n        lock.remove(key);',
    ),
    dict(
        id='#27 wake-pending flag field (scheduler.rs)',
        file='core/src/scheduler.rs',
        applied='    /// Velta #27 (#241): an interrupt skipped by a #18 `try_read` (IO',
        anchor='pub(crate) struct SchedulerState {\n    inner: RwLock<InnerSchedulerState>,\n}\n',
        where='replace',
        text='pub(crate) struct SchedulerState {\n    inner: RwLock<InnerSchedulerState>,\n    /// Velta #27 (#241): an interrupt skipped by a #18 `try_read` (IO\n    /// start/stop held the lock) is delivered on the next start instead of\n    /// being lost.\n    velta_wake_pending: std::sync::atomic::AtomicBool,\n}\n',
    ),
    dict(
        id='#27 start delivers a pending wake to a running scheduler (scheduler.rs)',
        file='core/src/scheduler.rs',
        applied='// Velta #27: a wake skipped while a no-op start was queued.',
        anchor='        let mut inner = self.inner.write().await;\n        match *inner {\n            InnerSchedulerState::Started(_) => (),\n            InnerSchedulerState::Stopped => Self::do_start(&mut inner, context).await,',
        where='replace',
        text='        let mut inner = self.inner.write().await;\n        match *inner {\n            // Velta #27: a wake skipped while a no-op start was queued.\n            InnerSchedulerState::Started(ref scheduler) => {\n                if self.velta_wake_pending.swap(false, Ordering::SeqCst) {\n                    scheduler.interrupt_inbox();\n                    scheduler.interrupt_smtp();\n                }\n            }\n            InnerSchedulerState::Stopped => Self::do_start(&mut inner, context).await,',
    ),
    dict(
        id='#27 do_start delivers a pending wake (scheduler.rs)',
        file='core/src/scheduler.rs',
        applied='// Velta #27: deliver interrupts skipped during the restart.',
        anchor='            Ok(scheduler) => {\n                *inner = InnerSchedulerState::Started(scheduler);',
        where='replace',
        text='            Ok(scheduler) => {\n                // Velta #27: deliver interrupts skipped during the restart.\n                if context\n                    .scheduler\n                    .velta_wake_pending\n                    .swap(false, Ordering::SeqCst)\n                {\n                    scheduler.interrupt_inbox();\n                    scheduler.interrupt_smtp();\n                }\n                *inner = InnerSchedulerState::Started(scheduler);',
    ),
    dict(
        id='#27 interrupt_inbox_idle records a skipped wake (scheduler.rs)',
        file='core/src/scheduler.rs',
        applied='// Velta #27 (interrupt_inbox_idle): remember the wake for the next start.',
        anchor='        // Velta #18 (interrupt_inbox_idle): never wait behind an IO start/stop (#176).\n        let Ok(inner) = self.inner.try_read() else {\n            return;\n        };',
        where='replace',
        text='        // Velta #18 (interrupt_inbox_idle): never wait behind an IO start/stop (#176).\n        let Ok(inner) = self.inner.try_read() else {\n            // Velta #27 (interrupt_inbox_idle): remember the wake for the next start.\n            self.velta_wake_pending.store(true, Ordering::SeqCst);\n            return;\n        };',
    ),
    dict(
        id='#27 maybe_network_lost records a skipped wake (scheduler.rs)',
        file='core/src/scheduler.rs',
        applied='// Velta #27 (maybe_network_lost): remember the wake for the next start.',
        anchor='        // Velta #18 (maybe_network_lost): never wait behind an IO start/stop (#176).\n        let Ok(inner) = self.inner.try_read() else {\n            return;\n        };',
        where='replace',
        text='        // Velta #18 (maybe_network_lost): never wait behind an IO start/stop (#176).\n        let Ok(inner) = self.inner.try_read() else {\n            // Velta #27 (maybe_network_lost): remember the wake for the next start.\n            self.velta_wake_pending.store(true, Ordering::SeqCst);\n            return;\n        };',
    ),
    dict(
        id='#27 interrupt_inbox records a skipped wake (scheduler.rs)',
        file='core/src/scheduler.rs',
        applied='// Velta #27 (interrupt_inbox): remember the wake for the next start.',
        anchor='        // Velta #18 (interrupt_inbox): never wait behind an IO start/stop (#176).\n        let Ok(inner) = self.inner.try_read() else {\n            return;\n        };',
        where='replace',
        text='        // Velta #18 (interrupt_inbox): never wait behind an IO start/stop (#176).\n        let Ok(inner) = self.inner.try_read() else {\n            // Velta #27 (interrupt_inbox): remember the wake for the next start.\n            self.velta_wake_pending.store(true, Ordering::SeqCst);\n            return;\n        };',
    ),
    dict(
        id='#27 interrupt_smtp records a skipped wake (scheduler.rs)',
        file='core/src/scheduler.rs',
        applied='// Velta #27 (interrupt_smtp): remember the wake for the next start.',
        anchor='        // Velta #18 (interrupt_smtp): never wait behind an IO start/stop (#176).\n        let Ok(inner) = self.inner.try_read() else {\n            return;\n        };',
        where='replace',
        text='        // Velta #18 (interrupt_smtp): never wait behind an IO start/stop (#176).\n        let Ok(inner) = self.inner.try_read() else {\n            // Velta #27 (interrupt_smtp): remember the wake for the next start.\n            self.velta_wake_pending.store(true, Ordering::SeqCst);\n            return;\n        };',
    ),
    dict(
        id='#28 get_connectivity_html does not wait behind an IO restart (connectivity.rs)',
        file='core/src/scheduler/connectivity.rs',
        applied='// Velta #28 (#241): never wait behind an IO start/stop (up to 30 s',
        anchor='        let lock = self.scheduler.inner.read().await;\n        let (folders_states, smtp, sending_transport_id) = match *lock {',
        where='replace',
        text='        // Velta #28 (#241): never wait behind an IO start/stop (up to 30 s\n        // with a dead proxy): report "connecting" while it runs.\n        let Ok(lock) = self.scheduler.inner.try_read() else {\n            ret += &format!("<h3>{}</h3>\\n</body></html>\\n", stock_str::connecting(self));\n            return Ok(ret);\n        };\n        let (folders_states, smtp, sending_transport_id) = match *lock {',
    ),
    dict(
        id='#27/#28 tests (connectivity.rs)',
        file='core/src/scheduler/connectivity.rs',
        applied='async fn test_velta_scheduler_lock_held_no_wait_no_lost_wake()',
        anchor='            Connectivity::Connecting\n        );\n    }\n}\n',
        where='replace',
        text='            Connectivity::Connecting\n        );\n    }\n\n    /// Velta #27/#28 (#241): while an IO start/stop holds the scheduler\n    /// lock, the connectivity HTML answers at once ("connecting") and a\n    /// skipped wake is remembered, then delivered by the next start.\n    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]\n    async fn test_velta_scheduler_lock_held_no_wait_no_lost_wake() -> Result<()> {\n        let alice = TestContext::new_alice().await;\n        alice.start_io().await;\n        let held = alice.scheduler.inner.write().await;\n        let html = tokio::time::timeout(\n            std::time::Duration::from_secs(2),\n            alice.get_connectivity_html(),\n        )\n        .await\n        .expect("get_connectivity_html waited behind the scheduler lock")?;\n        assert!(html.contains(&stock_str::connecting(&alice)), "{html}");\n        assert!(\n            !alice\n                .scheduler\n                .velta_wake_pending\n                .load(std::sync::atomic::Ordering::SeqCst)\n        );\n        alice.scheduler.interrupt_inbox_idle().await;\n        alice.scheduler.maybe_network_lost(&alice).await;\n        assert!(\n            alice\n                .scheduler\n                .velta_wake_pending\n                .load(std::sync::atomic::Ordering::SeqCst)\n        );\n        drop(held);\n        alice.scheduler.start(&alice).await;\n        assert!(\n            !alice\n                .scheduler\n                .velta_wake_pending\n                .load(std::sync::atomic::Ordering::SeqCst),\n            "pending wake not delivered on start"\n        );\n        alice\n            .assert_warns_or_errors(&[\n                "No IMAP connection candidates provided",\n                "IMAP got rate limited",\n            ])\n            .await;\n        Ok(())\n    }\n}\n',
    ),
    dict(
        id='#26 tests (sql_tests.rs)',
        file='core/src/sql/sql_tests.rs',
        applied='async fn test_velta_uncached_config_read_not_blocked_by_setter()',
        anchor='/// Velta #22: a long SQL holder plus a queued set_config must not block\n',
        where='replace',
        text='/// Velta #26 (#241): an UNCACHED config read must not queue behind a\n/// setter that waits for the write connection; and a cache-miss read that\n/// raced a write never leaves the old value in the cache.\n#[tokio::test(flavor = "multi_thread", worker_threads = 4)]\nasync fn test_velta_uncached_config_read_not_blocked_by_setter() -> Result<()> {\n    let t = TestContext::new_alice().await;\n    t.sql.set_raw_config("velta_cold", Some("1")).await?;\n    t.sql.uncache_raw_config("velta_cold").await;\n    let holder = {\n        let ctx = t.ctx.clone();\n        tokio::spawn(async move {\n            ctx.sql\n                .call_write(|_conn| {\n                    std::thread::sleep(std::time::Duration::from_secs(3));\n                    Ok(())\n                })\n                .await\n        })\n    };\n    tokio::time::sleep(std::time::Duration::from_millis(200)).await;\n    let setter = {\n        let ctx = t.ctx.clone();\n        tokio::spawn(async move { ctx.sql.set_raw_config("velta_cold2", Some("2")).await })\n    };\n    tokio::time::sleep(std::time::Duration::from_millis(200)).await;\n    let started = std::time::Instant::now();\n    let v = t.sql.get_raw_config("velta_cold").await?;\n    let took = started.elapsed();\n    assert_eq!(v.as_deref(), Some("1"));\n    assert!(\n        took < std::time::Duration::from_millis(500),\n        "uncached config read waited {took:?}"\n    );\n    holder.await??;\n    setter.await??;\n\n    // A write that lands after a cache-miss read started wins.\n    t.sql.uncache_raw_config("velta_cold").await;\n    let generation = t.sql.config_gen.load(std::sync::atomic::Ordering::SeqCst);\n    t.sql.set_raw_config("velta_cold", Some("3")).await?;\n    assert_ne!(\n        generation,\n        t.sql.config_gen.load(std::sync::atomic::Ordering::SeqCst)\n    );\n    assert_eq!(\n        t.sql.get_raw_config("velta_cold").await?.as_deref(),\n        Some("3")\n    );\n    for _ in 0..50 {\n        let (a, b) = tokio::join!(\n            t.sql.get_raw_config("velta_race"),\n            t.sql.set_raw_config("velta_race", Some("new"))\n        );\n        a?;\n        b?;\n        assert_eq!(\n            t.sql.get_raw_config("velta_race").await?.as_deref(),\n            Some("new")\n        );\n        t.sql.set_raw_config("velta_race", None).await?;\n        t.sql.uncache_raw_config("velta_race").await;\n    }\n    Ok(())\n}\n\n/// Velta #22: a long SQL holder plus a queued set_config must not block\n',
    ),
    # ---- #29 (#250, Refs #249): get_reply_counts was O(n^2) per chat — the
    # planner used the chat_id index for both sides of the self-join, so a big
    # chat held a pool connection for minutes and wedged the account DB.
    dict(
        id='#29 get_reply_counts looks up the quoted message by rfc724_mid (chat.rs)',
        file='core/src/chat.rs',
        applied='CROSS JOIN msgs quoted ON quoted.rfc724_mid',
        anchor="             JOIN msgs quoted ON quoted.rfc724_mid = TRIM(replies.mime_in_reply_to, '<> ') \\\n             WHERE replies.chat_id=? AND quoted.chat_id=? AND",
        where='replace',
        text="             CROSS JOIN msgs quoted ON quoted.rfc724_mid = TRIM(replies.mime_in_reply_to, '<> ') \\\n             WHERE replies.chat_id=? AND +quoted.chat_id=? AND",
    ),
    # ---- #22 (#260): change_passphrase re-derives the attachment key.
    # #22 derives AttachmentKey from the DB key inside open(); the
    # passphrase-change path re-keyed SQLCipher without re-deriving, so new
    # blobs encrypted under the stale pre-change key and failed closed
    # (header auth) after the next restart.
    dict(
        id='#22 change_passphrase re-derives the attachment key (context.rs)',
        file='core/src/context.rs',
        applied='Velta #22 (#260): the attachment key is derived from the DB key,',
        anchor='    pub async fn change_passphrase(&self, passphrase: String) -> Result<()> {\n        self.sql.change_passphrase(passphrase).await?;\n        Ok(())\n    }',
        where='replace',
        text='    pub async fn change_passphrase(&self, passphrase: String) -> Result<()> {\n        self.sql.change_passphrase(passphrase.clone()).await?;\n        // Velta #22 (#260): the attachment key is derived from the DB key,\n        // so a passphrase change must re-derive it — the stale pre-change\n        // key would encrypt new blobs in a way the next restart (which\n        // derives from the new key) cannot open. shortcut: blobs written\n        // under the previous passphrase key are not re-wrapped yet; a\n        // caller of change_passphrase (none today: the jsonrpc API does not\n        // expose it) must ship the re-wrap migration with its feature.\n        let key = AttachmentKey::from_db_key(&passphrase)?;\n        *self.attachment_key.write() = key;\n        Ok(())\n    }',
    ),
    # ---- #24 (#260): pausing a relay closes its live SMTP connection. The
    # candidate filter below only stops NEW connects; a connected relay kept
    # sending until the 60 s stale-connection timeout closed it — exactly the
    # "stop a misbehaving relay now" case the feature was built for.
    dict(
        id='#24 pause closes a connected relay (smtp.rs)',
        file='core/src/smtp.rs',
        applied='Velta patch (#24, #260): pausing a relay closes its LIVE connection',
        anchor='        if self.is_connected() {\n            return Ok(());\n        }\n\n        self.connectivity.set_connecting(context);\n        let proxy_config = ProxyConfig::load(context).await?;\n        // Velta patch (#11): pinned transport first unless backing off.\n        let mut transports = upstream_sorted_transports(context).await?;\n        // Velta patch (#24, #189): paused transports never send. If every\n        // transport is paused, sending fails — the profile is offline by\n        // choice.\n        let velta_disabled = crate::transport::velta_disabled_transports(context).await?;\n        transports.retain(|(_, lp)| !velta_disabled.contains(&lp.addr.to_lowercase()));',
        where='replace',
        text='        // Velta patch (#24, #189): paused transports never send. If every\n        // transport is paused, sending fails — the profile is offline by\n        // choice.\n        let velta_disabled = crate::transport::velta_disabled_transports(context).await?;\n        // Velta patch (#24, #260): pausing a relay closes its LIVE connection\n        // too — the candidate filter below only stops new connects, so\n        // queued mail kept flowing through the paused relay until the\n        // stale-connection timeout (60 s of no successful send) closed it.\n        let bound_addr = upstream_sorted_transports(context)\n            .await?\n            .into_iter()\n            .find(|(id, _)| {\n                self.connection\n                    .as_ref()\n                    .is_some_and(|c| c.transport_id == *id)\n            })\n            .map(|(_, lp)| lp.addr.to_lowercase());\n        if self.is_connected()\n            && let Some(addr) = bound_addr\n            && velta_disabled.contains(&addr)\n        {\n            info!(\n                context,\n                "Velta: bound send transport is paused, closing the connection."\n            );\n            self.disconnect();\n        }\n        if self.is_connected() {\n            return Ok(());\n        }\n\n        self.connectivity.set_connecting(context);\n        let proxy_config = ProxyConfig::load(context).await?;\n        // Velta patch (#11): pinned transport first unless backing off.\n        let mut transports = upstream_sorted_transports(context).await?;\n        transports.retain(|(_, lp)| !velta_disabled.contains(&lp.addr.to_lowercase()));',
    ),
    # ---- #26 (#260): set_raw_config re-checks config_gen before caching.
    # The setter inserted its value unconditionally after the SQL write; an
    # uncache_raw_config()/Sql::import that ran meanwhile had bumped the
    # generation and cleared the cache, and the late insert permanently
    # cached the stale value (upstream serialized this with the old
    # config_cache write lock held across the write).
    dict(
        id='#26 set_raw_config only caches an uninvalidated value (sql.rs)',
        file='core/src/sql.rs',
        applied='Velta #26 (#260): only cache when no uncache_raw_config()/import',
        anchor='        self.config_cache\n            .write()\n            .await\n            .insert(key.to_string(), value.map(|s| s.to_string()));\n\n        Ok(())',
        where='replace',
        text='        // Velta #26 (#260): only cache when no uncache_raw_config()/import\n        // bumped config_gen while the SQL write ran — an unconditional\n        // insert could resurrect a value the invalidation just cleared and\n        // keep a stale value cached for good. Re-checked while holding the\n        // cache write lock, same pattern as the #26 read path.\n        let generation = self.config_gen.load(std::sync::atomic::Ordering::SeqCst);\n        let mut cache = self.config_cache.write().await;\n        if self.config_gen.load(std::sync::atomic::Ordering::SeqCst) == generation {\n            cache.insert(key.to_string(), value.map(|s| s.to_string()));\n        }\n\n        Ok(())',
    ),
    # ---- #27 (#260): the three remaining #18 try_read guards remember their
    # skipped wake too (ephemeral/location/recently_seen), and the #27 start
    # arms deliver interrupt_ephemeral_task — a disappearing-message timer
    # shortened exactly during an IO restart no longer waits for the next
    # unrelated interrupt.
    dict(
        id='#27 start delivers a skipped ephemeral wake (scheduler.rs)',
        file='core/src/scheduler.rs',
        applied='Velta #27 (#260): the running start delivers skipped ephemeral wakes too.',
        anchor='                if self.velta_wake_pending.swap(false, Ordering::SeqCst) {\n                    scheduler.interrupt_inbox();\n                    scheduler.interrupt_smtp();\n                }\n            }\n            InnerSchedulerState::Stopped => Self::do_start(&mut inner, context).await,',
        where='replace',
        text='                if self.velta_wake_pending.swap(false, Ordering::SeqCst) {\n                    scheduler.interrupt_inbox();\n                    scheduler.interrupt_smtp();\n                    // Velta #27 (#260): the running start delivers skipped ephemeral wakes too.\n                    scheduler.interrupt_ephemeral_task();\n                }\n            }\n            InnerSchedulerState::Stopped => Self::do_start(&mut inner, context).await,',
    ),
    dict(
        id='#27 do_start delivers a skipped ephemeral wake (scheduler.rs)',
        file='core/src/scheduler.rs',
        applied='Velta #27 (#260): the restart delivers skipped ephemeral wakes too.',
        anchor='                {\n                    scheduler.interrupt_inbox();\n                    scheduler.interrupt_smtp();\n                }\n                *inner = InnerSchedulerState::Started(scheduler);',
        where='replace',
        text='                {\n                    scheduler.interrupt_inbox();\n                    scheduler.interrupt_smtp();\n                    // Velta #27 (#260): the restart delivers skipped ephemeral wakes too.\n                    scheduler.interrupt_ephemeral_task();\n                }\n                *inner = InnerSchedulerState::Started(scheduler);',
    ),
    dict(
        id='#27 interrupt_ephemeral_task records a skipped wake (scheduler.rs)',
        file='core/src/scheduler.rs',
        applied='// Velta #27 (interrupt_ephemeral_task): remember the wake for the next start.',
        anchor='        // Velta #18 (interrupt_ephemeral_task): never wait behind an IO start/stop (#176).\n        let Ok(inner) = self.inner.try_read() else {\n            return;\n        };',
        where='replace',
        text='        // Velta #18 (interrupt_ephemeral_task): never wait behind an IO start/stop (#176).\n        let Ok(inner) = self.inner.try_read() else {\n            // Velta #27 (interrupt_ephemeral_task): remember the wake for the next start.\n            self.velta_wake_pending.store(true, Ordering::SeqCst);\n            return;\n        };',
    ),
    dict(
        id='#27 interrupt_location records a skipped wake (scheduler.rs)',
        file='core/src/scheduler.rs',
        applied='// Velta #27 (interrupt_location): remember the wake for the next start.',
        anchor='        // Velta #18 (interrupt_location): never wait behind an IO start/stop (#176).\n        let Ok(inner) = self.inner.try_read() else {\n            return;\n        };',
        where='replace',
        text='        // Velta #18 (interrupt_location): never wait behind an IO start/stop (#176).\n        let Ok(inner) = self.inner.try_read() else {\n            // Velta #27 (interrupt_location): remember the wake for the next start.\n            self.velta_wake_pending.store(true, Ordering::SeqCst);\n            return;\n        };',
    ),
    dict(
        id='#27 interrupt_recently_seen records a skipped wake (scheduler.rs)',
        file='core/src/scheduler.rs',
        applied='// Velta #27 (interrupt_recently_seen): remember the wake for the next start.',
        anchor='        // Velta #18 (interrupt_recently_seen): never wait behind an IO start/stop (#176).\n        let Ok(inner) = self.inner.try_read() else {\n            return;\n        };',
        where='replace',
        text='        // Velta #18 (interrupt_recently_seen): never wait behind an IO start/stop (#176).\n        let Ok(inner) = self.inner.try_read() else {\n            // Velta #27 (interrupt_recently_seen): remember the wake for the next start.\n            self.velta_wake_pending.store(true, Ordering::SeqCst);\n            return;\n        };',
    ),

    # ---- VENDORISSUES #30 (#286): strict pinned send relay ----
    # `ui.velta.send_strict` = "1": with a pin set, sending uses ONLY the
    # pinned transport (no failover); receiving is untouched. Ops must stay
    # after #11 and #24 (they anchor on their text).
    dict(
        id="#30 strict pin drops a foreign bound connection (smtp.rs)",
        file="core/src/smtp.rs",
        applied="let velta_strict = velta_pin.is_some()",
        anchor="        let velta_disabled = crate::transport::velta_disabled_transports(context).await?;\n",
        where="after",
        text="""        // Velta patch (#30, #286): "Only send via the pinned relay".
        let velta_strict = velta_pin.is_some()
            && context
                .get_ui_config(VELTA_SEND_STRICT_KEY)
                .await?
                .is_some_and(|v| v.trim() == "1");
        if velta_strict
            && let (Some(pin), Some(bound)) =
                (velta_pin, self.connection.as_ref().map(|c| c.transport_id))
            && pin != bound
        {
            info!(
                context,
                "Velta: strict pin, closing connection on transport {bound}."
            );
            self.disconnect();
        }
""",
    ),
    dict(
        id="#30 strict pin: only the pinned transport is tried (smtp.rs)",
        file="core/src/smtp.rs",
        applied="transports.retain(|(id, _)| Some(*id) == velta_pin);",
        anchor="        velta_pin_first(&mut transports, velta_pin, &self.velta_connect_failed);\n",
        where="after",
        text="""        let velta_strict_addr = if velta_strict {
            transports.retain(|(id, _)| Some(*id) == velta_pin);
            transports.first().map(|(_, lp)| lp.addr.clone())
        } else {
            None
        };
""",
    ),
    dict(
        id="#30 strict pin: error names the relay (smtp.rs)",
        file="core/src/smtp.rs",
        applied="Only sending via the pinned relay",
        anchor='        bail!("Failed to connect to any SMTP server");\n',
        where="before",
        text="""        if let Some(addr) = velta_strict_addr {
            bail!("Only sending via the pinned relay {addr}: it failed to connect");
        }
""",
    ),
    dict(
        id="#30 strict pin key (smtp.rs)",
        file="core/src/smtp.rs",
        applied="pub(crate) const VELTA_SEND_STRICT_KEY: &str",
        anchor="pub(crate) const VELTA_SEND_TRANSPORT_KEY: &str = \"ui.velta.send_transport\";\n",
        where="after",
        text="""
/// Velta patch (#30, #286): "1" = send only via the pinned transport, no
/// failover. Receiving stays multi-relay. Ignored without a pin.
pub(crate) const VELTA_SEND_STRICT_KEY: &str = "ui.velta.send_strict";
""",
    ),

    # ---- VENDORISSUES #31 (#470): Velta file-transfer capability header ----
    # A Velta client that can fetch iroh file tickets says so in its
    # encrypted mail; the sender only routes large files over iroh to
    # key-contacts that sent it in a signed message.
    dict(
        id="#31 Chat-Velta-Xfer header name (headerdef.rs)",
        file="core/src/headerdef.rs",
        applied="    ChatVeltaXfer,",
        anchor="    ChatVersion,\n",
        where="after",
        text="""    /// Velta patch (#31, #470): "1" = the sending client fetches iroh file
    /// tickets (automatic large-file transfer).
    ChatVeltaXfer,
""",
    ),
    dict(
        id="#31 advertise the file-transfer capability (mimefactory.rs)",
        file="core/src/mimefactory.rs",
        applied="\"Chat-Velta-Xfer\"",
        anchor="""        headers.push((
            "Chat-Version",
            mail_builder::headers::raw::Raw::new("1.0").into(),
        ));
""",
        where="after",
        text="""
        // Velta patch (#31, #470): encrypted mail only, and only once the app
        // turned the transfer on (`ui.velta.xfer` = "1").
        if self.encryption.is_encrypted()
            && context.get_ui_config("ui.velta.xfer").await?.as_deref() == Some("1")
        {
            headers.push((
                "Chat-Velta-Xfer",
                mail_builder::headers::raw::Raw::new("1").into(),
            ));
        }
""",
    ),
    dict(
        id="#31 remember capable key-contacts (receive_imf.rs)",
        file="core/src/receive_imf.rs",
        applied="ui.velta.xfer.peer.",
        anchor="    // Lookup parent message.\n",
        where="before",
        text="""    // Velta patch (#31, #470): a signed message from a key-contact that
    // carries Chat-Velta-Xfer marks the contact as able to fetch iroh file
    // tickets. Never cleared by messages without it (the contact's other
    // devices may lack the feature; they get the email copy).
    if fingerprint.is_some()
        && !from_id.is_special()
        && mime_parser.get_header(HeaderDef::ChatVeltaXfer) == Some("1")
    {
        context
            .set_ui_config(
                &format!("ui.velta.xfer.peer.{}", from_id.to_u32()),
                Some(&tools::time().to_string()),
            )
            .await
            .log_err(context)
            .ok();
    }

""",
    ),
    dict(
        id="#31 capability test (receive_imf_tests.rs)",
        file="core/src/receive_imf/receive_imf_tests.rs",
        applied="async fn test_velta_xfer_capability()",
        anchor="/// Tests that user is notified about new incoming contact requests,\n",
        where="before",
        text="""/// Velta patch #31 (#470): the file-transfer capability is sent only once
/// the app enabled it, and remembered per key-contact from signed mail.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_xfer_capability() -> Result<()> {
    let mut tcm = TestContextManager::new();
    let alice = &tcm.alice().await;
    let bob = &tcm.bob().await;
    let key = |c: ContactId| format!("ui.velta.xfer.peer.{}", c.to_u32());

    let msg = tcm.send_recv_accept(alice, bob, "hi").await;
    let msg = if msg.get_showpadlock() {
        msg
    } else {
        tcm.send_recv(bob, alice, "hi back").await;
        tcm.send_recv(alice, bob, "hi again").await
    };
    assert!(msg.get_showpadlock());
    assert_eq!(bob.get_ui_config(&key(msg.from_id)).await?, None);

    alice.set_ui_config("ui.velta.xfer", Some("1")).await?;
    let msg = tcm.send_recv(alice, bob, "now with the transfer").await;
    assert!(msg.get_showpadlock());
    assert!(bob.get_ui_config(&key(msg.from_id)).await?.is_some());

    // Messages without the header (another device of alice) keep the mark.
    alice.set_ui_config("ui.velta.xfer", None).await?;
    let msg = tcm.send_recv(alice, bob, "from an older device").await;
    assert!(bob.get_ui_config(&key(msg.from_id)).await?.is_some());
    Ok(())
}

""",
    ),
    dict(
        id="#31 capability echo test (receive_imf_tests.rs)",
        file="core/src/receive_imf/receive_imf_tests.rs",
        applied="async fn test_velta_xfer_capability_echo()",
        anchor="/// Tests that user is notified about new incoming contact requests,\n",
        where="before",
        text="""/// Velta patch #31 (#470): the app echoes the capability with an empty
/// reaction (a hidden message) to a proven peer's message, so a peer that
/// only received from us still learns we run the transfer.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_xfer_capability_echo() -> Result<()> {
    let mut tcm = TestContextManager::new();
    let alice = &tcm.alice().await;
    let bob = &tcm.bob().await;
    let key = |c: ContactId| format!("ui.velta.xfer.peer.{}", c.to_u32());
    tcm.send_recv_accept(alice, bob, "hi").await;
    tcm.send_recv(bob, alice, "hi back").await;
    alice.set_ui_config("ui.velta.xfer", Some("1")).await?;
    bob.set_ui_config("ui.velta.xfer", Some("1")).await?;

    let at_bob = tcm.send_recv(alice, bob, "big file soon").await;
    assert!(
        bob.get_ui_config(&key(at_bob.from_id)).await?.is_some(),
        "bob sees alice's badge"
    );
    let bob_at_alice = alice.add_or_lookup_contact_id(bob).await;
    assert_eq!(
        alice.get_ui_config(&key(bob_at_alice)).await?,
        None,
        "one-way so far"
    );

    crate::reaction::send_reaction(bob, at_bob.id, "").await?;
    let echo = bob.pop_sent_msg().await;
    alice.recv_msg_hidden(&echo).await;
    assert!(
        alice.get_ui_config(&key(bob_at_alice)).await?.is_some(),
        "both sides now see the badge"
    );
    let sent_at_alice = alice.get_last_msg().await;
    assert!(
        crate::reaction::get_msg_reactions(alice, sent_at_alice.id)
            .await?
            .is_empty(),
        "no visible reaction"
    );
    Ok(())
}

""",
    ),
    # ---- VENDORISSUES #32 (#547): sealed vCards break parse/import ----
    # Attachment sealing encrypts blobs in place (default on), but the
    # jsonrpc vCard paths read the files with raw fs::read — ciphertext
    # failed from_utf8 ("invalid utf-8 sequence of 1 bytes from index 7";
    # byte 7 is the 0x80 in the VLTA magic), the shared-contact card fell
    # back to the message summary as its name, and Import errored out.
    # The read now yields a String, so the parse_vcard call takes `&vcard`;
    # the op covers that line too (#547 left it outside, and tree-check
    # reported api.rs as drift).
    dict(
        id="#32 parse_vcard reads sealed blobs (jsonrpc api.rs)",
        file="core/deltachat-jsonrpc/src/api.rs",
        applied="deltachat::blob::open_blob(&ctx, Path::new(&path))?.read_all()",
        anchor='    async fn parse_vcard(&self, path: String) -> Result<Vec<VcardContact>> {\n        let vcard = fs::read(Path::new(&path)).await?;\n        let vcard = str::from_utf8(&vcard)?;\n        Ok(deltachat_contact_tools::parse_vcard(vcard)\n',
        where="replace",
        text='    async fn parse_vcard(&self, path: String) -> Result<Vec<VcardContact>> {\n        // Velta patch (#547): attachments may be sealed on store — read\n        // through the seal-aware blob reader, or a sealed .vcf fails\n        // from_utf8 and every shared-contact card shows the message\n        // summary instead of the contact name.\n        let vcard = match self.get_selected_account_id().await {\n            Some(id) => {\n                let ctx = self.get_context(id).await?;\n                String::from_utf8(\n                    deltachat::blob::open_blob(&ctx, Path::new(&path))?.read_all()?,\n                )?\n            }\n            // No selected account: no sealing either (headless/tests).\n            None => str::from_utf8(&fs::read(Path::new(&path)).await?)?.to_string(),\n        };\n        Ok(deltachat_contact_tools::parse_vcard(&vcard)\n',
    ),
    dict(
        id="#32 import_vcard reads sealed blobs (jsonrpc api.rs)",
        file="core/deltachat-jsonrpc/src/api.rs",
        applied="String::from_utf8(deltachat::blob::open_blob(&ctx, Path::new(&path))?.read_all()?)",
        anchor='        let ctx = self.get_context(account_id).await?;\n        let vcard = tokio::fs::read(Path::new(&path)).await?;\n        let vcard = str::from_utf8(&vcard)?;\n        Ok(deltachat::contact::import_vcard(&ctx, vcard)\n',
        where="replace",
        text='        let ctx = self.get_context(account_id).await?;\n        // Velta patch (#547): seal-aware read — see parse_vcard above.\n        let vcard = String::from_utf8(deltachat::blob::open_blob(&ctx, Path::new(&path))?.read_all()?)?;\n        Ok(deltachat::contact::import_vcard(&ctx, &vcard)\n',
    ),

    # ---- #391: SMTP connect failures — persist the demotion only after
    # VELTA_CONNECT_DEMOTE_AFTER in a row (one flaky connect must not make core
    # forget a working relay or back the pin off for 300 s after a restart).
    dict(
        id="#391 Smtp counts consecutive connect failures (smtp.rs)",
        file="core/src/smtp.rs",
        applied="pub(crate) velta_connect_streak: std::collections::BTreeMap<u32, u32>,",
        anchor="    pub(crate) velta_connect_failed: std::collections::BTreeMap<u32, tools::Time>,\n",
        where="after",
        text="""
    /// Velta patch (#391): consecutive connect failures per transport (cleared
    /// on a successful connect). A transport is demoted persistently only
    /// after `VELTA_CONNECT_DEMOTE_AFTER` in a row.
    pub(crate) velta_connect_streak: std::collections::BTreeMap<u32, u32>,
""",
    ),
    dict(
        id="#391 demote after N connect failures in a row (smtp.rs)",
        file="core/src/smtp.rs",
        applied="pub(crate) const VELTA_CONNECT_DEMOTE_AFTER: u32 = 3;",
        anchor="/// Velta patch (#11): whether the pin is backing off after a recent connect\n/// failure.\nfn velta_pin_backed_off(",
        where="before",
        text="""/// Velta patch (#391): how many connect failures in a row (no successful
/// connect between) it takes to forget a transport's last success and persist
/// an `smtp_failure` row. One flaky connect must not make core forget a
/// working relay: the row survives restarts and, with a pin, backs it off for
/// `VELTA_PIN_BACKOFF` after every restart.
pub(crate) const VELTA_CONNECT_DEMOTE_AFTER: u32 = 3;

/// Velta patch (#391): count a failed connect to `transport_id`. Returns
/// whether the transport was demoted: only the `VELTA_CONNECT_DEMOTE_AFTER`-th
/// consecutive failure (and later ones) calls `record_failure`; earlier ones
/// leave `smtp_success` / `smtp_failure` untouched.
async fn velta_note_connect_failure(
    context: &Context,
    streak: &mut std::collections::BTreeMap<u32, u32>,
    transport_id: u32,
) -> Result<bool> {
    let count = streak.entry(transport_id).or_insert(0);
    *count = count.saturating_add(1);
    if *count < VELTA_CONNECT_DEMOTE_AFTER {
        return Ok(false);
    }
    record_failure(context, transport_id).await?;
    Ok(true)
}

""",
    ),
    dict(
        id="#391 connect success resets the streak (smtp.rs)",
        file="core/src/smtp.rs",
        applied="self.velta_connect_streak.remove(&transport_id);",
        anchor="                    self.velta_connect_failed.remove(&transport_id);\n",
        where="after",
        text="""                    self.velta_connect_streak.remove(&transport_id);
""",
    ),
    dict(
        id="#391 connect failure persists only after a streak (smtp.rs)",
        file="core/src/smtp.rs",
        applied="velta_note_connect_failure(\n                        context,",
        anchor="                    self.velta_connect_failed\n                        .insert(transport_id, tools::Time::now());\n",
        where="before",
        text="""                    // Velta patch (#391): a connect-dead relay must stay
                    // deprioritized across restarts, but one flaky connect
                    // must not make core forget a working one: persist the
                    // failure (smtp_failure row, smtp_success dropped) only
                    // after VELTA_CONNECT_DEMOTE_AFTER failures in a row.
                    // The in-memory backoff below covers the current burst.
                    if let Err(err) = velta_note_connect_failure(
                        context,
                        &mut self.velta_connect_streak,
                        transport_id,
                    )
                    .await
                    {
                        warn!(
                            context,
                            "Failed to record connect failure for {transport_id}: {err:#}."
                        );
                    }
""",
    ),
    dict(
        id="#391 tests (smtp_tests.rs)",
        file="core/src/smtp/smtp_tests.rs",
        applied="async fn test_velta_connect_failure_demotes_after_streak()",
        anchor="// Velta patch (#11, core 2.64+): when the pinned transport rejects a send,\n",
        where="before",
        text="""async fn rows(t: &TestContext, table: &str, id: u32) -> Result<usize> {
    t.sql
        .count(
            &format!("SELECT COUNT(*) FROM {table} WHERE transport_id=?"),
            (id,),
        )
        .await
}

// Velta patch (#391): one flaky connect must not make core forget a working
// relay. Failures below VELTA_CONNECT_DEMOTE_AFTER in a row leave the
// persisted order alone; the N-th demotes (success dropped, failure row);
// a successful connect resets the count, and a send success clears the row.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_connect_failure_demotes_after_streak() -> Result<()> {
    let mut tcm = TestContextManager::new();
    let t = &tcm.unconfigured().await;

    transport::add_pseudo_transport(t, "foo@example.net").await?;
    transport::add_pseudo_transport(t, "bar@example.net").await?;
    let transports = super::upstream_sorted_transports(t).await?;
    let [(id_foo, _), (id_bar, _)] = transports[..] else {
        panic!("Unexpected number of transports");
    };
    let ids = |v: Vec<(u32, crate::transport::ConfiguredLoginParam)>| {
        v.into_iter().map(|(id, _)| id).collect::<Vec<_>>()
    };

    // bar is the working relay.
    super::record_success(t, id_bar).await?;
    assert_eq!(
        ids(super::upstream_sorted_transports(t).await?),
        [id_bar, id_foo]
    );

    // Failures below the threshold change nothing persistent.
    let mut streak = std::collections::BTreeMap::new();
    for _ in 1..super::VELTA_CONNECT_DEMOTE_AFTER {
        assert!(!super::velta_note_connect_failure(t, &mut streak, id_bar).await?);
        assert_eq!(rows(t, "smtp_success", id_bar).await?, 1);
        assert_eq!(rows(t, "smtp_failure", id_bar).await?, 0);
        assert_eq!(
            ids(super::upstream_sorted_transports(t).await?),
            [id_bar, id_foo]
        );
    }
    // Nothing for the pin to seed after a "restart" either.
    let mut fresh = std::collections::BTreeMap::new();
    super::velta_seed_send_failure(t, Some(id_bar), &mut fresh).await?;
    assert!(fresh.is_empty());

    // A successful connect resets the count: the next failure starts over.
    streak.remove(&id_bar);
    assert!(!super::velta_note_connect_failure(t, &mut streak, id_bar).await?);
    assert_eq!(rows(t, "smtp_failure", id_bar).await?, 0);

    // N in a row: the relay is demoted persistently.
    for _ in 1..super::VELTA_CONNECT_DEMOTE_AFTER - 1 {
        assert!(!super::velta_note_connect_failure(t, &mut streak, id_bar).await?);
    }
    assert!(super::velta_note_connect_failure(t, &mut streak, id_bar).await?);
    assert_eq!(rows(t, "smtp_success", id_bar).await?, 0);
    assert_eq!(rows(t, "smtp_failure", id_bar).await?, 1);
    assert_eq!(
        ids(super::upstream_sorted_transports(t).await?),
        [id_foo, id_bar]
    );

    // A later successful send restores it.
    super::record_success(t, id_bar).await?;
    assert_eq!(rows(t, "smtp_failure", id_bar).await?, 0);
    assert_eq!(
        ids(super::upstream_sorted_transports(t).await?),
        [id_bar, id_foo]
    );
    Ok(())
}

""",
    ),

    # ---- #478: sync timing log — one line per folder fetch run (transport,
    # folder, message count, wall time). The measure-first instrument for the
    # sync-speed track (#478-#483): the cold-open backlog cost becomes
    # visible in Diagnostics without a debugger, before any reordering lands
    # (#479/#480 will need the same anchor family). Clock is tools::SystemTime:
    # Instant::now() panics on wasm32 (#331).
    dict(
        id="#478 sync timing log (imap.rs)",
        file="core/src/imap.rs",
        applied="VELTA-SYNC-TIMING",
        anchor="""        let mut read_cnt = 0;
        loop {
            let (n, fetch_more) =
                Box::pin(self.fetch_new_msg_batch(context, session, folder)).await?;
            read_cnt += n;
            if !fetch_more {
                return Ok(read_cnt > 0);
            }
        }
""",
        where="replace",
        text="""        let mut read_cnt = 0;
        // VELTA-SYNC-TIMING (#478). SystemTime, not Instant: Instant::now() panics on wasm32 (#331).
        let velta_fetch_started = crate::tools::SystemTime::now();
        loop {
            let (n, fetch_more) =
                Box::pin(self.fetch_new_msg_batch(context, session, folder)).await?;
            read_cnt += n;
            if !fetch_more {
                info!(
                    context,
                    "VELTA-SYNC-TIMING {transport_id} {folder}: {read_cnt} messages in {:.2}s",
                    crate::tools::SystemTime::now()
                        .duration_since(velta_fetch_started)
                        .unwrap_or_default()
                        .as_secs_f64()
                );
                return Ok(read_cnt > 0);
            }
        }
""",
    ),

    # ---- #479: sync backlog newest-first after cold open (core/src/imap.rs,
    # core/src/imap/session.rs). When the persisted watermark (imap_sync
    # uid_next) trails the mailbox by more than one batch, fetch_new_msg_batch
    # prefetches the NEWEST window first and walks down to the watermark, so
    # the most recent chat fills in during the first batch. The persisted
    # watermark does not move until the whole backlog is covered (the cursor is
    # in memory only), so a crash or restart mid-walk loses nothing: the walk
    # starts again and already-known messages are skipped by prefetch. A failed
    # batch keeps the cursor. Pure fetch scheduling — nothing upstream.
    dict(
        id="#479 Imap newest_first cursors (imap.rs)",
        file="core/src/imap.rs",
        applied="pub(crate) newest_first: std::collections::BTreeMap<String, NewestFirst>,",
        anchor="    pub(crate) background_fetch_stop_token: Option<CancellationToken>,\n",
        where="after",
        text="""
    /// Velta patch (#479): per-folder newest-first backlog cursor, in memory
    /// only (see `plan_batch`).
    pub(crate) newest_first: std::collections::BTreeMap<String, NewestFirst>,
""",
    ),
    dict(
        id="#479 Imap::new initializes newest_first (imap.rs)",
        file="core/src/imap.rs",
        applied="            newest_first: Default::default(),\n",
        anchor="            background_fetch_stop_token: None,\n",
        where="after",
        text="""            newest_first: Default::default(),
""",
    ),
    dict(
        id="#479 newest-first batch planner (imap.rs)",
        file="core/src/imap.rs",
        applied="pub(crate) fn plan_batch(",
        anchor="impl Session {\n    /// Synchronizes UIDs in the database with UIDs on the server.\n",
        where="before",
        text="""/// Velta patch (#479): newest-first backlog walk, see VENDORISSUES.MD #479.
///
/// `old_uid_next` is the persisted watermark: every UID below it is
/// processed. While it trails the mailbox by more than one batch, the newest
/// window is fetched first and older windows follow down to the watermark.
/// The watermark itself only moves when the walk is finished, so the cursor
/// can live in memory: after a restart the walk simply starts over.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct NewestFirst {
    /// UIDVALIDITY the cursor belongs to; another value discards it.
    uidvalidity: u32,
    /// Highest UID covered by the first (newest) window.
    hi: u32,
    /// Upper bound, inclusive, of the next older window still to fetch.
    end: u32,
}

/// What `fetch_new_msg_batch` fetches next.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum BatchPlan {
    /// Upstream behaviour: one batch of UIDs ascending from the watermark.
    Ascending,
    /// Fetch the UIDs `start..=end`. `next` is the cursor to keep once the
    /// batch succeeded; `None` means this window reaches the watermark, so
    /// the walk is over and the watermark may move to `done_uid_next`.
    Walk {
        start: u32,
        end: u32,
        next: Option<NewestFirst>,
        done_uid_next: u32,
    },
}

/// How a finished newest-first batch changes the cursor.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CursorUpdate {
    Keep,
    Set(NewestFirst),
    Clear,
}

pub(crate) fn plan_batch(
    cursor: Option<NewestFirst>,
    uidvalidity: u32,
    old_uid_next: u32,
    mailbox_uid_next: u32,
    batch: u32,
) -> BatchPlan {
    // UIDs start at 1; "0:0" is not a valid set.
    let lo = old_uid_next.max(1);
    let cursor =
        cursor.filter(|c| c.uidvalidity == uidvalidity && c.end >= lo && c.hi < mailbox_uid_next);
    let (end, hi) = match cursor {
        Some(c) => (c.end, c.hi),
        None => {
            // A backlog of at most one batch is fetched exactly like upstream.
            if mailbox_uid_next.saturating_sub(lo) <= batch {
                return BatchPlan::Ascending;
            }
            let hi = mailbox_uid_next.saturating_sub(1);
            (hi, hi)
        }
    };
    let start = lo.max(end.saturating_sub(batch.saturating_sub(1)));
    let next = (start > lo).then(|| NewestFirst {
        uidvalidity,
        hi,
        end: start.saturating_sub(1),
    });
    BatchPlan::Walk {
        start,
        end,
        next,
        done_uid_next: hi.saturating_add(1),
    }
}

/// Outcome of a newest-first batch: the cursor change, the watermark to
/// persist (never above `old_uid_next` until the walk is done) and whether
/// another batch should follow.
pub(crate) fn finish_walk_batch(
    next: Option<NewestFirst>,
    done_uid_next: u32,
    fetched_ok: bool,
    old_uid_next: u32,
    mailbox_uid_next: u32,
) -> (CursorUpdate, u32, bool) {
    if !fetched_ok {
        // The same window is fetched again.
        return (CursorUpdate::Keep, old_uid_next, false);
    }
    match next {
        Some(next) => (CursorUpdate::Set(next), old_uid_next, true),
        None => (
            CursorUpdate::Clear,
            done_uid_next,
            done_uid_next < mailbox_uid_next,
        ),
    }
}

""",
    ),
    dict(
        id="#479 prefetch picks the newest-first window (imap.rs)",
        file="core/src/imap.rs",
        applied="let velta_plan = plan_batch_for_mode(",
        anchor="""        let uids_to_prefetch = 500;
        let msgs = session
            .prefetch(old_uid_next, uids_to_prefetch)
            .await
            .context("prefetch")?;
""",
        where="replace",
        text="""        let uids_to_prefetch = 500;
        // Velta patch (#479): newest-first backlog window, see `plan_batch`.
        // The "Sync latest messages first" switch turns it off: the old
        // oldest-first batches, cursor dropped.
        let velta_newest_first = velta_newest_first_enabled(context).await?;
        if !velta_newest_first {
            self.newest_first.remove(folder);
        }
        let velta_plan = plan_batch_for_mode(
            velta_newest_first,
            self.newest_first.get(folder).copied(),
            uid_validity,
            old_uid_next,
            session
                .selected_mailbox
                .as_ref()
                .and_then(|m| m.uid_next)
                .unwrap_or_default(),
            uids_to_prefetch,
        );
        let msgs = match velta_plan {
            BatchPlan::Ascending => session.prefetch(old_uid_next, uids_to_prefetch).await,
            BatchPlan::Walk { start, end, .. } => {
                session.prefetch_set(format!("{start}:{end}")).await
            }
        }
        .context("prefetch")?;
""",
    ),
    dict(
        id="#479 newest-first batches keep the watermark (imap.rs)",
        file="core/src/imap.rs",
        applied="let (velta_update, velta_uid_next, velta_more) = finish_walk_batch(",
        anchor="""        if new_uid_next > old_uid_next {
            set_uid_next(context, self.transport_id, folder, new_uid_next).await?;
        }
""",
        where="replace",
        text="""        // Velta patch (#479): a newest-first window must not move the persisted
        // watermark; only the batch that reaches it does (see `finish_walk_batch`).
        let fetch_more = if let BatchPlan::Walk {
            next,
            done_uid_next,
            ..
        } = velta_plan
        {
            let (velta_update, velta_uid_next, velta_more) = finish_walk_batch(
                next,
                done_uid_next,
                fetch_res.is_ok(),
                old_uid_next,
                mailbox_uid_next,
            );
            match velta_update {
                CursorUpdate::Keep => {}
                CursorUpdate::Set(cursor) => {
                    self.newest_first.insert(folder.to_string(), cursor);
                }
                CursorUpdate::Clear => {
                    self.newest_first.remove(folder);
                }
            }
            new_uid_next = velta_uid_next;
            velta_more
        } else {
            fetch_more
        };
        if new_uid_next > old_uid_next {
            set_uid_next(context, self.transport_id, folder, new_uid_next).await?;
        }
""",
    ),
    dict(
        id="#479 Session::prefetch_set (session.rs)",
        file="core/src/imap/session.rs",
        applied="pub(crate) async fn prefetch_set(",
        anchor="""        let set = format!("{uid_next}:{uid_last}");
        let mut list = self
""",
        where="replace",
        text="""        let set = format!("{uid_next}:{uid_last}");
        self.prefetch_set(set).await
    }

    /// Velta patch (#479): prefetch the messages in the inclusive UID range
    /// `set` (e.g. "123:456"). Returns the results in ascending UID order.
    pub(crate) async fn prefetch_set(
        &mut self,
        set: String,
    ) -> Result<Vec<(u32, async_imap::types::Fetch)>> {
        let mut list = self
""",
    ),
    dict(
        id="#479 backlog walk tests (imap_tests.rs)",
        file="core/src/imap/imap_tests.rs",
        applied="async fn test_newest_first_walk_covers_the_backlog",
        anchor="""    assert!(scans.is_empty(), "{scans:#?}");
    Ok(())
}
""",
        where="after",
        text="""
/// Velta patch (#479): runs `plan_batch` / `finish_walk_batch` exactly as
/// `fetch_new_msg_batch` does, against the real `imap_sync` table: the
/// watermark is re-read before every batch and persisted with `set_uid_next`
/// under the same `new_uid_next > old_uid_next` rule. The server is reduced to
/// its UIDNEXT; a batch "fetches" the planned UID range. `fail_at` makes that
/// batch fail (nothing fetched). Returns the fetched ranges in order.
async fn walk_driver(
    t: &TestContext,
    validity: u32,
    mailbox_uid_next: u32,
    cursor: &mut Option<NewestFirst>,
    max_batches: usize,
    fail_at: Option<usize>,
) -> Vec<(u32, u32)> {
    let mut fetched = Vec::new();
    for i in 0..max_batches {
        let old_uid_next = get_uid_next(&t.ctx, 1, "Inbox").await.unwrap();
        match plan_batch(*cursor, validity, old_uid_next, mailbox_uid_next, 500) {
            BatchPlan::Ascending => {
                // Upstream: one ascending batch covers the whole backlog.
                fetched.push((old_uid_next, mailbox_uid_next - 1));
                set_uid_next(&t.ctx, 1, "Inbox", mailbox_uid_next)
                    .await
                    .unwrap();
                return fetched;
            }
            BatchPlan::Walk {
                start,
                end,
                next,
                done_uid_next,
            } => {
                let ok = fail_at != Some(i);
                if ok {
                    fetched.push((start, end));
                }
                let (update, new_uid_next, more) =
                    finish_walk_batch(next, done_uid_next, ok, old_uid_next, mailbox_uid_next);
                match update {
                    CursorUpdate::Keep => {}
                    CursorUpdate::Set(c) => *cursor = Some(c),
                    CursorUpdate::Clear => *cursor = None,
                }
                if new_uid_next > old_uid_next {
                    set_uid_next(&t.ctx, 1, "Inbox", new_uid_next)
                        .await
                        .unwrap();
                }
                if !more {
                    break;
                }
            }
        }
    }
    fetched
}

fn covered(ranges: &[(u32, u32)]) -> std::collections::BTreeSet<u32> {
    ranges.iter().flat_map(|&(a, b)| a..=b).collect()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_newest_first_walk_covers_the_backlog() {
    let t = TestContext::new_alice().await;
    set_uidvalidity(&t.ctx, 1, "Inbox", 7).await.unwrap();
    // Fresh account, 2300 messages on the server: newest window first, every
    // older window follows, the watermark stays at 0 until the last window.
    let mut cursor = None;
    let first = walk_driver(&t, 7, 2301, &mut cursor, 1, None).await;
    assert_eq!(first, vec![(1801, 2300)]);
    assert_eq!(get_uid_next(&t.ctx, 1, "Inbox").await.unwrap(), 0);
    let rest = walk_driver(&t, 7, 2301, &mut cursor, 10, None).await;
    assert_eq!(rest, vec![(1301, 1800), (801, 1300), (301, 800), (1, 300)]);
    assert_eq!(cursor, None);
    assert_eq!(get_uid_next(&t.ctx, 1, "Inbox").await.unwrap(), 2301);
    let all: Vec<_> = first.into_iter().chain(rest).collect();
    assert_eq!(covered(&all), (1..=2300).collect());
    assert_eq!(all.iter().map(|&(a, b)| b - a + 1).sum::<u32>(), 2300);

    // Nothing left: the next round is an ordinary (empty) ascending batch.
    assert_eq!(plan_batch(None, 7, 2301, 2301, 500), BatchPlan::Ascending);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_newest_first_walk_survives_restart_and_failure() {
    let t = TestContext::new_alice().await;
    set_uidvalidity(&t.ctx, 1, "Inbox", 7).await.unwrap();
    set_uid_next(&t.ctx, 1, "Inbox", 1000).await.unwrap();

    // 1000..=2500 is pending. Two windows, then the process dies: the cursor
    // is gone, the persisted watermark did not move.
    let mut cursor = None;
    let before = walk_driver(&t, 7, 2501, &mut cursor, 2, None).await;
    assert_eq!(before, vec![(2001, 2500), (1501, 2000)]);
    assert_eq!(get_uid_next(&t.ctx, 1, "Inbox").await.unwrap(), 1000);

    // After the restart the walk starts over from the newest window and
    // still reaches the oldest pending UID; a failed batch is retried.
    let mut cursor = None;
    let after = walk_driver(&t, 7, 2501, &mut cursor, 10, Some(1)).await;
    assert_eq!(after.first(), Some(&(2001, 2500)));
    assert!(cursor.is_some(), "the failed batch keeps the cursor");
    assert_eq!(get_uid_next(&t.ctx, 1, "Inbox").await.unwrap(), 1000);
    let retry = walk_driver(&t, 7, 2501, &mut cursor, 10, None).await;
    assert_eq!(retry.first(), Some(&(1501, 2000)), "same window again");
    let all: Vec<_> = after.into_iter().chain(retry).collect();
    assert_eq!(covered(&all), (1000..=2500).collect());
    assert_eq!(get_uid_next(&t.ctx, 1, "Inbox").await.unwrap(), 2501);

    // A backlog of at most one batch is the upstream ascending fetch.
    assert_eq!(plan_batch(None, 7, 2501, 3001, 500), BatchPlan::Ascending);
    // Another UIDVALIDITY discards the cursor (and so does a watermark that
    // already passed it).
    let stale = Some(NewestFirst {
        uidvalidity: 7,
        hi: 2500,
        end: 1999,
    });
    assert_eq!(
        plan_batch(stale, 8, 0, 2501, 500),
        plan_batch(None, 8, 0, 2501, 500)
    );
    assert_eq!(plan_batch(stale, 7, 2001, 2501, 500), BatchPlan::Ascending);
}
""",
    ),

    # ---- #480: one SQLite transaction for the imap rows of a fetch batch
    # (core/src/imap.rs). The per-message `INSERT INTO imap ... ON CONFLICT`
    # (one autocommit per message: 500 for a 500-message backlog) becomes a
    # first pass that parses every prefetch response and collects its imap row,
    # one transaction that writes all rows, and a second pass that runs the
    # unchanged download decisions. The rows must exist BEFORE the second pass
    # and before fetch_many_msgs: prefetch_should_download ->
    # markseen_on_imap_table and receive_imf's `UPDATE imap SET target=...,
    # rfc724_mid=...` both read/update the row of the message being handled.
    dict(
        id="#480 first pass collects imap rows (imap.rs)",
        file="core/src/imap.rs",
        applied="let mut velta_entries = Vec::new();",
        anchor="""        // Store the info about IMAP messages in the database.
        for (uid, ref fetch_response) in msgs {
            let headers = match get_fetch_headers(fetch_response) {
""",
        where="replace",
        text="""        // Store the info about IMAP messages in the database.
        // Velta patch (#480): the first pass parses the responses and collects
        // the `imap` rows, which are written in one transaction below.
        let mut imap_rows: Vec<ImapRow> = Vec::new();
        let mut velta_entries = Vec::new();
        for &(uid, ref fetch_response) in &msgs {
            let headers = match get_fetch_headers(fetch_response) {
""",
    ),
    dict(
        id="#480 one transaction for the imap rows (imap.rs)",
        file="core/src/imap.rs",
        applied="insert_imap_rows(context, &imap_rows).await?;",
        anchor="""            let target = if delete { "" } else { folder };

            // A deletion that commits between `rfc724_mid_exists_ext()` and this insert
            // finds no `imap` row to mark, so the insert checks `msgs.deleted` itself.
            context
                .sql
                .execute(
                    "INSERT INTO imap (transport_id, rfc724_mid, folder, uid, uidvalidity, target)
                       VALUES (?1, ?2, ?3, ?4, ?5, IIF((SELECT MIN(deleted) FROM msgs
                               WHERE rfc724_mid=?2 OR pre_rfc724_mid=?2), '', ?6))
                       ON CONFLICT(transport_id, folder, uid, uidvalidity)
                       DO UPDATE SET rfc724_mid=excluded.rfc724_mid,
                                     target=excluded.target",
                    (
                        self.transport_id,
                        &message_id,
                        &folder,
                        uid,
                        uid_validity,
                        target,
                    ),
                )
                .await?;

            if !delete
                && prefetch_should_download(context, &headers, &message_id, fetch_response.flags())
""",
        where="replace",
        text="""            let target = if delete { "" } else { folder };

            imap_rows.push(ImapRow {
                transport_id: self.transport_id,
                rfc724_mid: message_id.clone(),
                folder: folder.to_string(),
                uid,
                uidvalidity: uid_validity,
                target: target.to_string(),
            });
            velta_entries.push((uid, fetch_response, headers, message_id, size, delete));
        }

        // Velta patch (#480): one transaction instead of one autocommit per message.
        insert_imap_rows(context, &imap_rows).await?;

        for (uid, fetch_response, headers, message_id, size, delete) in velta_entries {
            if !delete
                && prefetch_should_download(context, &headers, &message_id, fetch_response.flags())
""",
    ),
    dict(
        id="#480 insert_imap_rows (imap.rs)",
        file="core/src/imap.rs",
        applied="pub(crate) async fn insert_imap_rows(",
        anchor="impl Session {\n    /// Synchronizes UIDs in the database with UIDs on the server.\n",
        where="before",
        text="""/// Velta patch (#480): one `imap` row of a prefetched batch.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ImapRow {
    pub(crate) transport_id: u32,
    pub(crate) rfc724_mid: String,
    pub(crate) folder: String,
    pub(crate) uid: u32,
    pub(crate) uidvalidity: u32,
    pub(crate) target: String,
}

/// Velta patch (#480): writes the `imap` rows of a prefetch batch in one
/// transaction, with the same upsert the per-message insert used.
pub(crate) async fn insert_imap_rows(context: &Context, rows: &[ImapRow]) -> Result<()> {
    if rows.is_empty() {
        return Ok(());
    }
    context
        .sql
        .transaction(|t| {
            let mut stmt = t.prepare(
                "INSERT INTO imap (transport_id, rfc724_mid, folder, uid, uidvalidity, target)
                   VALUES (?1, ?2, ?3, ?4, ?5, IIF((SELECT MIN(deleted) FROM msgs
                           WHERE rfc724_mid=?2 OR pre_rfc724_mid=?2), '', ?6))
                   ON CONFLICT(transport_id, folder, uid, uidvalidity)
                   DO UPDATE SET rfc724_mid=excluded.rfc724_mid,
                                 target=excluded.target",
            )?;
            for row in rows {
                stmt.execute((
                    row.transport_id,
                    &row.rfc724_mid,
                    &row.folder,
                    row.uid,
                    row.uidvalidity,
                    &row.target,
                ))
                .context("INSERT imap row")?;
            }
            Ok(())
        })
        .await
}

""",
    ),
    dict(
        id="#480 imap row batch tests (imap_tests.rs)",
        file="core/src/imap/imap_tests.rs",
        applied="async fn test_insert_imap_rows_batch",
        anchor="""    assert!(scans.is_empty(), "{scans:#?}");
    Ok(())
}
""",
        where="after",
        text="""
async fn imap_row_count(t: &TestContext) -> Result<usize> {
    t.sql
        .count("SELECT COUNT(*) FROM imap WHERE folder='INBOX'", ())
        .await
}

/// Velta patch (#480): the batch insert keeps the per-message upsert
/// semantics, and the rows are there for `markseen_on_imap_table` and for the
/// `UPDATE imap SET target=..., rfc724_mid=...` that receive_imf runs while
/// the batch is being downloaded.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_insert_imap_rows_batch() -> Result<()> {
    let t = TestContext::new_alice().await;
    let row = |uid, mid: &str, target: &str| ImapRow {
        transport_id: 1,
        rfc724_mid: mid.to_string(),
        folder: "INBOX".to_string(),
        uid,
        uidvalidity: 7,
        target: target.to_string(),
    };
    insert_imap_rows(&t, &[]).await?;
    assert_eq!(imap_row_count(&t).await?, 0);

    insert_imap_rows(
        &t,
        &[
            row(1, "a@example.org", "INBOX"),
            row(2, "b@example.org", "INBOX"),
            row(3, "c@example.org", ""),
        ],
    )
    .await?;
    assert_eq!(imap_row_count(&t).await?, 3);

    // The same UID again is an upsert, not a second row.
    insert_imap_rows(&t, &[row(2, "b2@example.org", "")]).await?;
    assert_eq!(imap_row_count(&t).await?, 3);
    let (mid, target): (String, String) = t
        .sql
        .query_row("SELECT rfc724_mid, target FROM imap WHERE uid=2", (), |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .await?;
    assert_eq!((mid.as_str(), target.as_str()), ("b2@example.org", ""));

    // markseen finds the batch-inserted row by Message-ID ...
    markseen_on_imap_table(&t, "a@example.org").await?;
    assert_eq!(
        t.sql
            .count(
                "SELECT COUNT(*) FROM imap_markseen JOIN imap ON imap.id=imap_markseen.id
                 WHERE imap.rfc724_mid='a@example.org'",
                ()
            )
            .await?,
        1
    );
    // ... and a receive-time UPDATE (server-side deletion) hits it.
    t.sql
        .execute(
            "UPDATE imap SET target='' WHERE rfc724_mid=?",
            ("a@example.org",),
        )
        .await?;
    assert_eq!(
        t.sql
            .count("SELECT COUNT(*) FROM imap WHERE target='' AND uid=1", ())
            .await?,
        1
    );
    Ok(())
}
""",
    ),

    # ---- #479: "Sync latest messages first" switch + group-state ordering
    # safety. Newest-first delivers newer messages to receive_imf before older
    # ones; an explicit ephemeral-timer change that equals the current value
    # used to leave no timestamp, so an older change arriving later won.
    dict(
        id="#479 switch helpers (imap.rs)",
        file="core/src/imap.rs",
        applied="pub(crate) const VELTA_NEWEST_FIRST_KEY: &str = \"ui.velta.fetch_newest_first\";",
        anchor="pub(crate) fn plan_batch(\n",
        where="before",
        text="""/// Velta patch (#479): ui config key of the "Sync latest messages first"
/// switch. Unset or anything but "0" means on.
pub(crate) const VELTA_NEWEST_FIRST_KEY: &str = "ui.velta.fetch_newest_first";

/// Velta patch (#479): whether the backlog is fetched newest-first.
pub(crate) async fn velta_newest_first_enabled(context: &Context) -> Result<bool> {
    Ok(context
        .get_ui_config(VELTA_NEWEST_FIRST_KEY)
        .await?
        .as_deref()
        != Some("0"))
}

/// Velta patch (#479): `plan_batch`, or upstream's ascending batch when the
/// switch is off.
pub(crate) fn plan_batch_for_mode(
    newest_first: bool,
    cursor: Option<NewestFirst>,
    uidvalidity: u32,
    old_uid_next: u32,
    mailbox_uid_next: u32,
    batch: u32,
) -> BatchPlan {
    if !newest_first {
        return BatchPlan::Ascending;
    }
    plan_batch(cursor, uidvalidity, old_uid_next, mailbox_uid_next, batch)
}

""",
    ),
    dict(
        id="#479 an explicit timer change records its timestamp (receive_imf.rs)",
        file="core/src/receive_imf.rs",
        applied="// Velta patch (#479): an explicit timer change that equals the current",
        anchor="""            );
        }
    }

    let mut better_msg = if mime_parser.is_system_message == SystemMessage::LocationStreamingEnabled
""",
        where="replace",
        text="""            );
        }
    } else if !chat_id.is_special()
        && !mime_parser.parts.is_empty()
        && mime_parser.is_system_message == SystemMessage::EphemeralTimerChanged
    {
        // Velta patch (#479): an explicit timer change that equals the current
        // value still has to leave its timestamp behind. Otherwise the newest-first
        // sync applies "off" (no-op, nothing recorded) and then an older "1 hour"
        // change, which is newer than the stored timestamp 0, wins.
        // (Admin groups #177 archived at core 2.71.0: no admin check here.)
        let members = chat::get_chat_contacts(context, chat_id).await?;
        if !members.contains(&ContactId::SELF) || members.contains(&from_id) {
            chat_id
                .update_timestamp(
                    context,
                    Param::EphemeralSettingsTimestamp,
                    mime_parser.timestamp_sent,
                )
                .await?;
        }
    }

    let mut better_msg = if mime_parser.is_system_message == SystemMessage::LocationStreamingEnabled
""",
    ),
    dict(
        id="#479 switch and ordering tests (imap_tests.rs)",
        file="core/src/imap/imap_tests.rs",
        applied="async fn test_sync_latest_first_switch()",
        anchor="""    assert_eq!(plan_batch(stale, 7, 2001, 2501, 500), BatchPlan::Ascending);
}
""",
        where="after",
        text="""
/// Velta patch (#479): one batch exactly as `fetch_new_msg_batch` plans it,
/// honouring the "Sync latest messages first" switch read from the real
/// config table. The server is reduced to its UIDNEXT. Returns the fetched
/// range, or None when nothing is left.
async fn mode_batch(
    t: &TestContext,
    mailbox_uid_next: u32,
    cursor: &mut Option<NewestFirst>,
) -> Option<(u32, u32)> {
    let enabled = velta_newest_first_enabled(&t.ctx).await.unwrap();
    if !enabled {
        *cursor = None;
    }
    let old_uid_next = get_uid_next(&t.ctx, 1, "Inbox").await.unwrap();
    if old_uid_next >= mailbox_uid_next {
        return None;
    }
    match plan_batch_for_mode(enabled, *cursor, 7, old_uid_next, mailbox_uid_next, 500) {
        BatchPlan::Ascending => {
            // Upstream: UIDs old..old+499 ascending, watermark moves with it.
            let end = (old_uid_next + 499).min(mailbox_uid_next - 1);
            set_uid_next(&t.ctx, 1, "Inbox", end + 1).await.unwrap();
            Some((old_uid_next.max(1), end))
        }
        BatchPlan::Walk {
            start,
            end,
            next,
            done_uid_next,
        } => {
            let (update, new_uid_next, _) =
                finish_walk_batch(next, done_uid_next, true, old_uid_next, mailbox_uid_next);
            match update {
                CursorUpdate::Keep => {}
                CursorUpdate::Set(c) => *cursor = Some(c),
                CursorUpdate::Clear => *cursor = None,
            }
            if new_uid_next > old_uid_next {
                set_uid_next(&t.ctx, 1, "Inbox", new_uid_next)
                    .await
                    .unwrap();
            }
            Some((start, end))
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_sync_latest_first_switch() {
    let key = VELTA_NEWEST_FIRST_KEY;
    // Default on; only an explicit "0" turns it off.
    let t = TestContext::new_alice().await;
    assert!(velta_newest_first_enabled(&t.ctx).await.unwrap());
    t.set_ui_config(key, Some("0")).await.unwrap();
    assert!(!velta_newest_first_enabled(&t.ctx).await.unwrap());
    t.set_ui_config(key, Some("1")).await.unwrap();
    assert!(velta_newest_first_enabled(&t.ctx).await.unwrap());
    t.set_ui_config(key, None).await.unwrap();
    assert!(velta_newest_first_enabled(&t.ctx).await.unwrap());

    // ON: the newest 500 first, the oldest window last.
    let t = TestContext::new_alice().await;
    set_uidvalidity(&t.ctx, 1, "Inbox", 7).await.unwrap();
    let mut cursor = None;
    let mut on = Vec::new();
    while let Some(r) = mode_batch(&t, 1201, &mut cursor).await {
        on.push(r);
    }
    assert_eq!(on, vec![(701, 1200), (201, 700), (1, 200)]);
    assert_eq!(get_uid_next(&t.ctx, 1, "Inbox").await.unwrap(), 1201);

    // OFF: upstream's oldest-first batches, the watermark moves with each.
    let t = TestContext::new_alice().await;
    set_uidvalidity(&t.ctx, 1, "Inbox", 7).await.unwrap();
    t.set_ui_config(key, Some("0")).await.unwrap();
    let mut cursor = None;
    let mut off = Vec::new();
    while let Some(r) = mode_batch(&t, 1201, &mut cursor).await {
        off.push(r);
        let wm = get_uid_next(&t.ctx, 1, "Inbox").await.unwrap();
        assert_eq!(wm, r.1 + 1, "watermark follows an ascending batch");
    }
    assert_eq!(off, vec![(1, 499), (500, 999), (1000, 1200)]);
    assert_eq!(covered(&off), (1..=1200).collect());

    // Switching off in the middle of a walk: the cursor is dropped and the
    // rest is fetched oldest-first from the (unmoved) watermark; nothing is
    // lost.
    let t = TestContext::new_alice().await;
    set_uidvalidity(&t.ctx, 1, "Inbox", 7).await.unwrap();
    let mut cursor = None;
    let mut all = vec![mode_batch(&t, 1201, &mut cursor).await.unwrap()];
    assert_eq!(all, vec![(701, 1200)]);
    assert!(cursor.is_some());
    t.set_ui_config(key, Some("0")).await.unwrap();
    while let Some(r) = mode_batch(&t, 1201, &mut cursor).await {
        all.push(r);
    }
    assert_eq!(cursor, None);
    assert_eq!(covered(&all), (1..=1200).collect());
    assert_eq!(get_uid_next(&t.ctx, 1, "Inbox").await.unwrap(), 1201);
}

/// Velta patch (#479): the newest-first walk hands newer messages to
/// `receive_imf` before older ones, so group state carried by an older message
/// must never override what a newer one already set. These tests deliver the
/// messages of one sender to a receiver in the reverse of the order they were
/// sent in, exactly as a newest-first window would.
struct OrderFixture {
    _tcm: crate::test_utils::TestContextManager,
    alice: TestContext,
    bob: TestContext,
    alice_chat: crate::chat::ChatId,
    bob_chat: crate::chat::ChatId,
    alice_fiona: crate::contact::ContactId,
    fiona_in_bob: crate::contact::ContactId,
}

async fn order_fixture() -> anyhow::Result<OrderFixture> {
    use crate::chat;
    let mut tcm = crate::test_utils::TestContextManager::new();
    let alice = tcm.alice().await;
    let bob = tcm.bob().await;
    let fiona = tcm.fiona().await;
    let alice_chat = chat::create_group(&alice, "grp").await?;
    let alice_bob = alice.add_or_lookup_contact_id(&bob).await;
    let alice_fiona = alice.add_or_lookup_contact_id(&fiona).await;
    chat::add_contact_to_chat(&alice, alice_chat, alice_bob).await?;
    chat::add_contact_to_chat(&alice, alice_chat, alice_fiona).await?;
    chat::send_text_msg(&alice, alice_chat, "populate".to_string()).await?;
    let bob_chat = bob.recv_msg(&alice.pop_sent_msg().await).await.chat_id;
    bob_chat.accept(&bob).await?;
    let fiona_in_bob = bob.add_or_lookup_contact_id(&fiona).await;
    assert!(chat::is_contact_in_chat(&bob, bob_chat, fiona_in_bob).await?);
    Ok(OrderFixture {
        _tcm: tcm,
        alice,
        bob,
        alice_chat,
        bob_chat,
        alice_fiona,
        fiona_in_bob,
    })
}

fn tick() {
    // Message timestamps have a resolution of one second.
    crate::tools::SystemTime::shift(std::time::Duration::from_secs(60));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_out_of_order_group_name_and_description() -> anyhow::Result<()> {
    use crate::chat;
    let f = order_fixture().await?;
    chat::set_chat_name(&f.alice, f.alice_chat, "N1").await?;
    let n1 = f.alice.pop_sent_msg().await;
    chat::set_chat_description(&f.alice, f.alice_chat, "D1").await?;
    let d1 = f.alice.pop_sent_msg().await;
    tick();
    chat::set_chat_name(&f.alice, f.alice_chat, "N2").await?;
    let n2 = f.alice.pop_sent_msg().await;
    chat::set_chat_description(&f.alice, f.alice_chat, "D2").await?;
    let d2 = f.alice.pop_sent_msg().await;

    // Newest first, then the older ones.
    for m in [&d2, &n2, &d1, &n1] {
        f.bob.recv_msg(m).await;
    }
    let chat = chat::Chat::load_from_db(&f.bob, f.bob_chat).await?;
    assert_eq!(chat.name, "N2");
    assert_eq!(chat::get_chat_description(&f.bob, f.bob_chat).await?, "D2");
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_out_of_order_membership() -> anyhow::Result<()> {
    use crate::chat;
    // Truth: removed, then added back. The newer "added" arrives first.
    let f = order_fixture().await?;
    chat::remove_contact_from_chat(&f.alice, f.alice_chat, f.alice_fiona).await?;
    let removed = f.alice.pop_sent_msg().await;
    tick();
    chat::add_contact_to_chat(&f.alice, f.alice_chat, f.alice_fiona).await?;
    let added = f.alice.pop_sent_msg().await;
    f.bob.recv_msg_opt(&added).await;
    f.bob.recv_msg_opt(&removed).await;
    assert!(
        chat::is_contact_in_chat(&f.bob, f.bob_chat, f.fiona_in_bob).await?,
        "an older removal must not undo a newer re-add"
    );

    // Truth: removed, added back, removed again. Newest first.
    let f = order_fixture().await?;
    chat::remove_contact_from_chat(&f.alice, f.alice_chat, f.alice_fiona).await?;
    let removed1 = f.alice.pop_sent_msg().await;
    tick();
    chat::add_contact_to_chat(&f.alice, f.alice_chat, f.alice_fiona).await?;
    let added = f.alice.pop_sent_msg().await;
    tick();
    chat::remove_contact_from_chat(&f.alice, f.alice_chat, f.alice_fiona).await?;
    let removed2 = f.alice.pop_sent_msg().await;
    for m in [&removed2, &added, &removed1] {
        f.bob.recv_msg_opt(m).await;
    }
    assert!(
        !chat::is_contact_in_chat(&f.bob, f.bob_chat, f.fiona_in_bob).await?,
        "an older re-add must not undo a newer removal"
    );
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_out_of_order_ephemeral_timer() -> anyhow::Result<()> {
    use crate::ephemeral::Timer;
    let f = order_fixture().await?;
    assert_eq!(
        f.bob_chat.get_ephemeral_timer(&f.bob).await?,
        Timer::Disabled
    );
    // Truth: 1 hour, then off again.
    f.alice_chat
        .set_ephemeral_timer(
            &f.alice,
            Timer::Enabled {
                duration: std::num::NonZeroU32::new(3600).unwrap(),
            },
        )
        .await?;
    let on = f.alice.pop_sent_msg().await;
    tick();
    f.alice_chat
        .set_ephemeral_timer(&f.alice, Timer::Disabled)
        .await?;
    let off = f.alice.pop_sent_msg().await;
    f.bob.recv_msg(&off).await;
    f.bob.recv_msg(&on).await;
    f.bob
        .assert_warn("Ignoring ephemeral timer change to Enabled")
        .await;
    assert_eq!(
        f.bob_chat.get_ephemeral_timer(&f.bob).await?,
        Timer::Disabled,
        "an older timer change must not undo a newer one"
    );
    Ok(())
}

async fn set_group_avatar(f: &OrderFixture, bytes: &[u8], name: &str) -> anyhow::Result<()> {
    let path = f.alice.get_blobdir().join(name);
    tokio::fs::write(&path, bytes).await?;
    crate::chat::set_chat_profile_image(&f.alice, f.alice_chat, path.to_str().unwrap()).await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_out_of_order_group_avatar() -> anyhow::Result<()> {
    use crate::chat;
    use crate::test_utils::{AVATAR_64x64_BYTES, AVATAR_900x900_BYTES};
    let f = order_fixture().await?;
    set_group_avatar(&f, AVATAR_64x64_BYTES, "first.png").await?;
    let first = f.alice.pop_sent_msg().await;
    let alice_first = chat::Chat::load_from_db(&f.alice, f.alice_chat)
        .await?
        .get_profile_image(&f.alice)
        .await?
        .unwrap();
    let first_bytes = tokio::fs::read(&alice_first).await?;
    tick();
    set_group_avatar(&f, AVATAR_900x900_BYTES, "second.png").await?;
    let second = f.alice.pop_sent_msg().await;
    let alice_second = chat::Chat::load_from_db(&f.alice, f.alice_chat)
        .await?
        .get_profile_image(&f.alice)
        .await?
        .unwrap();
    let second_bytes = tokio::fs::read(&alice_second).await?;
    assert_ne!(first_bytes, second_bytes);

    f.bob.recv_msg(&second).await;
    f.bob.recv_msg(&first).await;
    let bob_avatar = chat::Chat::load_from_db(&f.bob, f.bob_chat)
        .await?
        .get_profile_image(&f.bob)
        .await?
        .unwrap();
    assert_eq!(
        tokio::fs::read(&bob_avatar).await?,
        second_bytes,
        "an older avatar must not replace a newer one"
    );
    Ok(())
}
""",
    ),


    # ---- #483: blob-less second-device backup transfer (core/src/imex.rs,
    # core/src/imex/transfer.rs). Opt-in only: `BackupProvider::prepare` is
    # unchanged (blobs included), `prepare_with(context, true)` ships the
    # database only. export_backup_stream and the file export are NOT touched
    # (the wasm series 0013 patches that loop); the blob-less stream is a
    # separate small exporter with the same tar layout, so the receiver's
    # import_backup_stream takes it unchanged. These ops anchor on text the
    # #22 attachment-encryption hunks produce, so they stay after them.
    dict(
        id="#483 export_database_stream (imex.rs)",
        file="core/src/imex.rs",
        applied="pub(crate) async fn export_database_stream<W>(",
        anchor="/// Exports the database and blobs into a stream.\n",
        where="before",
        text="""/// Velta patch (#483): exports the database only (schema, messages, keys; no
/// blobdir entries). Same tar layout as [`export_backup_stream`] minus the
/// blobs, so `import_backup_stream` imports it unchanged.
pub(crate) async fn export_database_stream<W>(
    context: &Context,
    temp_db_path: &Path,
    writer: W,
    file_size: u64,
) -> Result<()>
where
    W: tokio::io::AsyncWrite + tokio::io::AsyncWriteExt + Unpin + Send + 'static,
{
    let writer = ProgressWriter::new(writer, context.clone(), file_size);
    let mut builder = tokio_tar::Builder::new(writer);

    builder
        .append_path_with_name(temp_db_path, DBFILE_BACKUP_NAME)
        .await?;

    builder.finish().await?;
    Ok(())
}

""",
    ),
    dict(
        id="#483 transfer imports export_database_stream (transfer.rs)",
        file="core/src/imex/transfer.rs",
        applied="export_database_stream,",
        anchor="use super::{DBFILE_BACKUP_NAME, export_backup_stream, export_database, import_backup_stream};\n",
        where="replace",
        text="""use super::{
    DBFILE_BACKUP_NAME, export_backup_stream, export_database, export_database_stream,
    import_backup_stream,
};
""",
    ),
    dict(
        id="#483 BackupProvider::prepare_with (transfer.rs)",
        file="core/src/imex/transfer.rs",
        applied="pub async fn prepare_with(context: &Context, blobless: bool) -> Result<Self> {",
        anchor="""    pub async fn prepare(context: &Context) -> Result<Self> {
        let relay_mode = RelayMode::Disabled;
""",
        where="replace",
        text="""    pub async fn prepare(context: &Context) -> Result<Self> {
        Self::prepare_with(context, false).await
    }

    /// Velta patch (#483): like [`BackupProvider::prepare`]. With `blobless` the
    /// QUIC stream carries the database only (schema, messages, keys) and no
    /// blobdir entries, so a second device is up as soon as the database is
    /// over. The media files are then missing on the receiver: only use it
    /// when the app can cope (placeholders, re-download). `prepare` ships
    /// everything.
    pub async fn prepare_with(context: &Context, blobless: bool) -> Result<Self> {
        let relay_mode = RelayMode::Disabled;
""",
    ),
    dict(
        id="#483 accept_loop gets blobless (transfer.rs, call)",
        file="core/src/imex/transfer.rs",
        applied="                    dbfile,\n                    blobless,\n",
        anchor="""                    drop_token,
                    dbfile,
                )
                .await;
""",
        where="replace",
        text="""                    drop_token,
                    dbfile,
                    blobless,
                )
                .await;
""",
    ),
    dict(
        id="#483 accept_loop gets blobless (transfer.rs, signature)",
        file="core/src/imex/transfer.rs",
        applied="        dbfile: TempPathGuard,\n        blobless: bool,\n",
        anchor="""        drop_token: CancellationToken,
        dbfile: TempPathGuard,
    ) {
""",
        where="replace",
        text="""        drop_token: CancellationToken,
        dbfile: TempPathGuard,
        blobless: bool,
    ) {
""",
    ),
    dict(
        id="#483 accept_loop passes blobless on (transfer.rs)",
        file="core/src/imex/transfer.rs",
        applied="Self::handle_connection(context.clone(), conn, auth_token, dbfile, blobless)",
        anchor="Self::handle_connection(context.clone(), conn, auth_token, dbfile)",
        where="replace",
        text="Self::handle_connection(context.clone(), conn, auth_token, dbfile, blobless)",
    ),
    dict(
        id="#483 handle_connection gets blobless (transfer.rs, signature)",
        file="core/src/imex/transfer.rs",
        applied="        dbfile: Arc<TempPathGuard>,\n        blobless: bool,\n",
        anchor="""        dbfile: Arc<TempPathGuard>,
    ) -> Result<()> {
""",
        where="replace",
        text="""        dbfile: Arc<TempPathGuard>,
        blobless: bool,
    ) -> Result<()> {
""",
    ),
    dict(
        id="#483 handle_connection sizes the db only (transfer.rs)",
        file="core/src/imex/transfer.rs",
        applied="            file_size = dbfile.metadata()?.len();\n",
        anchor="        send_stream.write_all(&file_size.to_be_bytes()).await?;\n",
        where="before",
        text="""        // Velta patch (#483): a blob-less transfer ships no blobs, so they do
        // not count towards the size/progress either.
        if blobless {
            file_size = dbfile.metadata()?.len();
        }

""",
    ),
    dict(
        id="#483 handle_connection exports the db only (transfer.rs)",
        file="core/src/imex/transfer.rs",
        applied="export_database_stream(&context, &dbfile, send_stream, file_size)",
        anchor="""        export_backup_stream(&context, &dbfile, blobdir, send_stream, file_size)
            .await
            .context("Failed to write backup into QUIC stream")?;
""",
        where="replace",
        text="""        if blobless {
            export_database_stream(&context, &dbfile, send_stream, file_size).await
        } else {
            export_backup_stream(&context, &dbfile, blobdir, send_stream, file_size).await
        }
        .context("Failed to write backup into QUIC stream")?;
""",
    ),
    dict(
        id="#483 blob-less transfer test (transfer.rs)",
        file="core/src/imex/transfer.rs",
        applied="async fn test_blobless_backup_ships_db_only",
        anchor="""        drop(provider);
        ctx.evtracker
            .get_matching(|ev| matches!(ev, EventType::ImexProgress(0)))
            .await;
    }
""",
        where="after",
        text="""
    /// Velta patch (#483): `prepare_with(.., true)` transfers the messages but
    /// no blob; the default `prepare` (test_send_receive above) still ships
    /// every blob.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_blobless_backup_ships_db_only() -> Result<()> {
        let mut tcm = TestContextManager::new();
        let ctx0 = tcm.alice().await;
        let self_chat = ctx0.get_self_chat().await;
        let mut msg = Message::new_text("hi there".to_string());
        send_msg(&ctx0, self_chat.id, &mut msg).await?;
        let file = ctx0.get_blobdir().join("hello.txt");
        fs::write(&file, "i am attachment").await?;
        let mut msg = Message::new(Viewtype::File);
        msg.set_file_and_deduplicate(&ctx0, &file, Some("hello.txt"))?;
        send_msg(&ctx0, self_chat.id, &mut msg).await?;
        assert!(
            fs::read_dir(ctx0.get_blobdir())
                .await?
                .next_entry()
                .await?
                .is_some()
        );

        let provider = BackupProvider::prepare_with(&ctx0, true).await?;
        let ctx1 = tcm.unconfigured().await;
        get_backup(&ctx1, provider.qr()).await?;
        tokio::time::timeout(Duration::from_secs(30), provider)
            .await
            .expect("timed out")
            .expect("error in provider");

        let self_chat = ctx1.get_self_chat().await;
        let msgs = get_chat_msgs(&ctx1, self_chat.id).await?;
        assert_eq!(msgs.len(), 2, "both messages arrive");
        let mut blobs = fs::read_dir(ctx1.get_blobdir()).await?;
        assert!(
            blobs.next_entry().await?.is_none(),
            "a blob-less transfer must not ship any blob"
        );
        Ok(())
    }
""",
    ),

    # ---- empty backup import: 1000 * read / file_size panics on 0, and the
    # UI treats a missing ImexProgress(0) as "keep the new profile".
    dict(
        id="#33 empty backup file bails before the stream (imex.rs)",
        file="core/src/imex.rs",
        applied='bail!("backup file is empty");',
        anchor="    let file_size = backup_file.metadata().await?.len();\n",
        where="replace",
        text="""    let file_size = backup_file.metadata().await?.len();
    if file_size == 0 {
        bail!("backup file is empty");
    }
""",
    ),
    dict(
        id="#33 import progress does not divide by zero (imex.rs)",
        file="core/src/imex.rs",
        applied="let progress = imex_permille(*this.read, *this.file_size);",
        anchor="            let progress = std::cmp::min(1000 * *this.read / *this.file_size, 999) as u16;\n",
        where="replace",
        text="            let progress = imex_permille(*this.read, *this.file_size);\n",
    ),
    dict(
        id="#33 export progress does not divide by zero (imex.rs)",
        file="core/src/imex.rs",
        applied="let progress = imex_permille(*this.written, *this.file_size);",
        anchor="            let progress = std::cmp::min(1000 * *this.written / *this.file_size, 999) as u16;\n",
        where="replace",
        text="            let progress = imex_permille(*this.written, *this.file_size);\n",
    ),
    dict(
        id="#33 imex_permille (imex.rs)",
        file="core/src/imex.rs",
        applied="fn imex_permille(done: u64, total: u64) -> u16 {",
        anchor="#[cfg(test)]\nmod tests {\n",
        where="before",
        text="""/// Thousandths of `total`, capped at 999 so the final 1000 stays the caller's.
/// A zero total is an empty file or a lied size: dividing would panic the import.
#[expect(clippy::arithmetic_side_effects)]
fn imex_permille(done: u64, total: u64) -> u16 {
    if total == 0 {
        return 0;
    }
    std::cmp::min(1000u64.saturating_mul(done) / total, 999) as u16
}

""",
    ),
    dict(
        id="#33 imex_permille test (imex.rs)",
        file="core/src/imex.rs",
        applied="fn imex_permille_empty_file_does_not_divide() {",
        anchor="    #[tokio::test(flavor = \"multi_thread\", worker_threads = 2)]\n    async fn test_export_and_import_backup() -> Result<()> {\n",
        where="before",
        text="""    #[test]
    fn imex_permille_empty_file_does_not_divide() {
        assert_eq!(imex_permille(0, 0), 0);
        assert_eq!(imex_permille(1, 0), 0);
        assert_eq!(imex_permille(50, 100), 500);
        assert_eq!(imex_permille(100, 100), 999);
    }

""",
    ),
    # ---- #659: Chat-Velta-Client hint ("sent from Velta" logo) ----
    # Encrypted mail only: render_headers output lands in the protected inner
    # part, and the outer copy list (chat-is-post-message/subject/to) does not
    # include it. The receiver trusts it only from a signed+encrypted message.
    # `ui.velta.client_marker` = "0" stops sending it (default: send).
    # A hint, not proof: any client can set it.
    dict(
        id="#659 Chat-Velta-Client header name (headerdef.rs)",
        file="core/src/headerdef.rs",
        applied="    ChatVeltaClient,",
        anchor="    ChatVersion,\n",
        where="after",
        text="""    /// Velta patch (#659): "1" = sent from a Velta app. Protected part only.
    ChatVeltaClient,
""",
    ),
    dict(
        id="#659 send Chat-Velta-Client in encrypted mail (mimefactory.rs)",
        file="core/src/mimefactory.rs",
        applied="\"Chat-Velta-Client\"",
        anchor="""        headers.push((
            "Chat-Version",
            mail_builder::headers::raw::Raw::new("1.0").into(),
        ));
""",
        where="after",
        text="""
        // Velta patch (#659): "sent from Velta" hint. Encrypted mail only, so
        // it stays in the protected part; `ui.velta.client_marker` = "0"
        // turns it off.
        if self.encryption.is_encrypted()
            && context
                .get_ui_config("ui.velta.client_marker")
                .await?
                .as_deref()
                != Some("0")
        {
            headers.push((
                "Chat-Velta-Client",
                mail_builder::headers::raw::Raw::new("1").into(),
            ));
        }
""",
    ),
    dict(
        id="#659 VeltaClient param (param.rs)",
        file="core/src/param.rs",
        applied="    VeltaClient = b'~',",
        anchor="    Bot = b'b',\n",
        where="after",
        text="""
    /// Velta patch (#659): "1" = a signed, encrypted message carried
    /// `Chat-Velta-Client` (sent from a Velta app). A hint, not proof.
    VeltaClient = b'~',
""",
    ),
    dict(
        id="#659 parse Chat-Velta-Client (mimeparser.rs)",
        file="core/src/mimeparser.rs",
        applied="part.param.set(Param::VeltaClient, \"1\");",
        anchor="""        if self.is_bot == Some(true) {
            for part in &mut self.parts {
                part.param.set(Param::Bot, "1");
            }
        }
""",
        where="after",
        text="""
        // Velta patch (#659): trust the hint only inside a signed, encrypted
        // message; an unencrypted or outer header is ignored.
        if self.was_encrypted() && self.get_header(HeaderDef::ChatVeltaClient) == Some("1") {
            for part in &mut self.parts {
                part.param.set(Param::VeltaClient, "1");
            }
        }
""",
    ),
    dict(
        id="#659 Message::is_from_velta (message.rs)",
        file="core/src/message.rs",
        applied="pub fn is_from_velta(&self) -> bool {",
        anchor="""    pub fn is_bot(&self) -> bool {
        self.param.get_bool(Param::Bot).unwrap_or_default()
    }
""",
        where="after",
        text="""
    /// Velta patch (#659): true if the message came, signed and encrypted,
    /// with the `Chat-Velta-Client` hint. Any client can set it.
    pub fn is_from_velta(&self) -> bool {
        self.param.get_bool(Param::VeltaClient).unwrap_or_default()
    }
""",
    ),
    dict(
        id="#659 MessageObject.isFromVelta field (jsonrpc types/message.rs)",
        file="core/deltachat-jsonrpc/src/api/types/message.rs",
        applied="    is_from_velta: bool,",
        anchor="    /// True if the message was sent by a bot.\n    is_bot: bool,\n",
        where="after",
        text="""
    /// Velta patch (#659): sent from a Velta app (hint from the encrypted
    /// `Chat-Velta-Client` header, not proof).
    is_from_velta: bool,
""",
    ),
    dict(
        id="#659 MessageObject.isFromVelta value (jsonrpc types/message.rs)",
        file="core/deltachat-jsonrpc/src/api/types/message.rs",
        applied="            is_from_velta: message.is_from_velta(),",
        anchor="            is_bot: message.is_bot(),\n",
        where="after",
        text="""            is_from_velta: message.is_from_velta(),
""",
    ),
    dict(
        id="#659 tests (mimefactory_tests.rs)",
        file="core/src/mimefactory/mimefactory_tests.rs",
        applied="async fn test_velta_client_marker()",
        anchor="#[tokio::test(flavor = \"multi_thread\", worker_threads = 2)]\nasync fn test_protected_headers_directive() -> Result<()> {\n",
        where="before",
        text="""/// Velta patch #659: `Chat-Velta-Client` rides only inside the encrypted
/// part, the opt-out stops it, unencrypted mail never carries it, and a
/// forged unencrypted header is ignored by the receiver.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_client_marker() -> Result<()> {
    let mut tcm = TestContextManager::new();
    let alice = &tcm.alice().await;
    let bob = &tcm.bob().await;
    let chat = tcm.send_recv_accept(alice, bob, "alice->bob").await.chat_id;

    // Default on: inside the encrypted part, never in the outer headers.
    let sent = bob.send_text(chat, "hi from velta").await;
    assert!(!sent.payload.contains("Chat-Velta-Client"));
    let outer = mailparse::parse_mail(sent.payload.as_bytes())?;
    assert_eq!(outer.headers.get_first_value("Chat-Velta-Client"), None);
    let mime = MimeMessage::from_bytes(alice, sent.payload.as_bytes()).await?;
    assert!(mime.was_encrypted());
    assert_eq!(mime.get_header(HeaderDef::ChatVeltaClient), Some("1"));
    let rcvd = alice.recv_msg(&sent).await;
    assert!(rcvd.get_showpadlock());
    assert!(rcvd.is_from_velta());

    // Opt-out: not sent, not shown.
    bob.set_ui_config("ui.velta.client_marker", Some("0"))
        .await?;
    let sent = bob.send_text(chat, "quiet").await;
    let mime = MimeMessage::from_bytes(alice, sent.payload.as_bytes()).await?;
    assert!(mime.was_encrypted());
    assert_eq!(mime.get_header(HeaderDef::ChatVeltaClient), None);
    assert!(!alice.recv_msg(&sent).await.is_from_velta());
    bob.set_ui_config("ui.velta.client_marker", None).await?;

    // Core 2.70.0 (upstream #8808) no longer sends unencrypted mail at all.
    // A forged header in received unencrypted mail is never trusted: the
    // core drops the whole mail now.
    let forged = b"From: Mallory <mallory@example.net>\\r\\n\\
To: alice@example.org\\r\\n\\
Subject: hi\\r\\n\\
Message-ID: <velta-forged@example.net>\\r\\n\\
Chat-Version: 1.0\\r\\n\\
Chat-Velta-Client: 1\\r\\n\\
Date: Sun, 22 Mar 2020 22:37:57 +0000\\r\\n\\
\\r\\n\\
forged\\r\\n";
    let received = receive_imf(alice, forged, false).await?;
    alice
        .assert_warn("Fetched unencrypted message, ignoring")
        .await;
    if let Some(received) = received {
        for id in received.msg_ids {
            if let Some(msg) = Message::load_from_db_optional(alice, id).await? {
                assert!(!msg.get_showpadlock());
                assert!(!msg.is_from_velta());
            }
        }
    }
    Ok(())
}

""",
    ),

    # ---- #683 (perf review #682, P2): msgs(chat_id, timestamp, id) index ----
    # No dbversion step on purpose: a local migration number would collide
    # with upstream's next migration on re-vendor. The op runs
    # CREATE INDEX IF NOT EXISTS at the end of migrations::run, so it applies
    # to fresh and existing databases on every open, and upstream numbering
    # stays untouched. Deliberately NOT named msgs_index9: an upstream
    # migration adding its own msgs_index9 must not collide with this one.
    dict(
        id="#683 msgs(chat_id,timestamp,id) index (migrations.rs)",
        file="core/src/sql/migrations.rs",
        applied="msgs_velta_chat_ts_index",
        anchor="    let new_version = sql\n        .get_raw_config_int(VERSION_CFG)\n",
        where="before",
        text="""    // Velta patch (#683, perf review #682): the parent-message lookup on
    // send (chat::parent_query, ORDER BY timestamp DESC, id DESC LIMIT 1)
    // and the chat-list summaries otherwise build a temp B-tree over the
    // whole chat (only msgs_index2(chat_id) existed). IF NOT EXISTS on
    // every open instead of a dbversion step, so upstream's migration
    // numbering is untouched; the name avoids any future upstream
    // msgs_indexN collision.
    sql.execute(
        "CREATE INDEX IF NOT EXISTS msgs_velta_chat_ts_index \\
         ON msgs (chat_id, timestamp, id)",
        (),
    )
    .await?;

""",
    ),

    # ---- #684 (#682 P3): get_first_unread_message_of_chat in one SQL query.
    # The jsonrpc endpoint loaded every chat item and ran one get_state query
    # per message walking back to the last seen incoming message (528 ms on a
    # 50k-message chat). core gains chat::get_first_unread_msg_id() — one
    # indexed SELECT with the old walk's exact semantics — and the jsonrpc
    # body becomes a single call.
    dict(
        id="#684 first-unread SQL query (chat.rs)",
        file="core/src/chat.rs",
        applied="pub async fn get_first_unread_msg_id(",
        anchor="""            (chat_id,),
            process_row,
            process_rows,
        )
        .await?;
    Ok(items)
}
""",
        where="after",
        text="""
/// Velta patch (#684, #682): the jsonrpc `get_first_unread_message_of_chat`
/// walked `get_chat_msgs()` newest to oldest with one `get_state()` query
/// per message (528 ms on a 50k-message chat). Same answer, one indexed
/// query.
///
/// Semantics identical to the old walk:
/// - only visible (`hidden=0`) messages count (the `get_chat_msgs_ext()`
///   filter);
/// - candidates are incoming fresh/noticed messages; outgoing states are
///   skipped — they neither count nor stop the walk;
/// - the walk stopped at the newest seen incoming message, so candidates
///   are the fresh/noticed messages ordered after every seen one in the
///   message list's `(timestamp, id)` order; the oldest candidate wins.
pub async fn get_first_unread_msg_id(context: &Context, chat_id: ChatId) -> Result<Option<MsgId>> {
    let ids = context
        .sql
        .query_map_vec(
            "SELECT m.id
               FROM msgs m
              WHERE m.chat_id=?
                AND m.hidden=0
                AND m.state IN (?, ?)
                AND NOT EXISTS (
                      SELECT 1
                        FROM msgs s
                       WHERE s.chat_id=m.chat_id
                         AND s.hidden=0
                         AND s.state=?
                         AND (s.timestamp, s.id) >= (m.timestamp, m.id))
              ORDER BY m.timestamp, m.id
              LIMIT 1;",
            (
                chat_id,
                MessageState::InFresh,
                MessageState::InNoticed,
                MessageState::InSeen,
            ),
            |row| {
                let msg_id: MsgId = row.get(0)?;
                Ok(msg_id)
            },
        )
        .await?;
    Ok(ids.into_iter().next())
}
""",
    ),
    dict(
        id="#684 first-unread chat imports (jsonrpc api.rs)",
        file="core/deltachat-jsonrpc/src/api.rs",
        applied="    self, Chat, ChatId, MessageListOptions, add_contact_to_chat, forward_msgs, forward_msgs_2ctx,\n",
        anchor="    self, Chat, ChatId, ChatItem, MessageListOptions, add_contact_to_chat, forward_msgs,\n    forward_msgs_2ctx, get_chat_media, get_chat_msgs, get_chat_msgs_ext, markfresh_chat,\n    marknoticed_all_chats, marknoticed_chat, remove_contact_from_chat,\n",
        where="replace",
        text="    self, Chat, ChatId, MessageListOptions, add_contact_to_chat, forward_msgs, forward_msgs_2ctx,\n    get_chat_media, get_chat_msgs_ext, markfresh_chat, marknoticed_all_chats, marknoticed_chat,\n    remove_contact_from_chat,\n",
    ),
    dict(
        id="#684 first-unread message imports (jsonrpc api.rs)",
        file="core/deltachat-jsonrpc/src/api.rs",
        applied="    self, Message, MsgId, Viewtype, delete_msgs_ext, get_existing_msg_ids,\n",
        anchor="    self, Message, MessageState, MsgId, Viewtype, delete_msgs_ext, get_existing_msg_ids,\n",
        where="replace",
        text="    self, Message, MsgId, Viewtype, delete_msgs_ext, get_existing_msg_ids,\n",
    ),
    dict(
        id="#684 first-unread body (jsonrpc api.rs)",
        file="core/deltachat-jsonrpc/src/api.rs",
        applied="chat::get_first_unread_msg_id(&ctx",
        anchor="""        // TODO: implement this in core with an SQL query, that will be way faster
        let messages = get_chat_msgs(&ctx, ChatId::new(chat_id)).await?;
        let mut first_unread_message_id = None;
        for item in messages.into_iter().rev() {
            if let ChatItem::Message { msg_id } = item {
                match msg_id.get_state(&ctx).await? {
                    MessageState::InSeen => break,
                    MessageState::InFresh | MessageState::InNoticed => {
                        first_unread_message_id = Some(msg_id)
                    }
                    _ => continue,
                }
            }
        }
        Ok(first_unread_message_id.map(|id| id.to_u32()))
""",
        where="replace",
        text="""        // Velta patch (#684, #682): one indexed SQL query in core instead
        // of the N+1 walk over get_chat_msgs() + per-message get_state()
        // (528 ms on a 50k-message chat). Same semantics; see
        // chat::get_first_unread_msg_id().
        Ok(chat::get_first_unread_msg_id(&ctx, ChatId::new(chat_id))
            .await?
            .map(|id| id.to_u32()))
""",
    ),
    dict(
        id="#684 first-unread equivalence test (chat_tests.rs)",
        file="core/src/chat/chat_tests.rs",
        applied="async fn test_velta_first_unread_single_query()",
        anchor="""    let html = bob_msg.id.get_html(bob).await?.unwrap();
    assert_eq!(html, "Some <b>HTML</b> text");

    Ok(())
}
""",
        where="after",
        text="""
/// Velta #684 (#682): get_first_unread_msg_id() answers in one SQL query
/// what the jsonrpc layer used to walk message by message. The explicit
/// expectations below encode the old walk's results: newest-to-oldest,
/// stop at the newest seen incoming message, collect incoming
/// fresh/noticed, skip outgoing without stopping.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_first_unread_single_query() -> Result<()> {
    let mut tcm = TestContextManager::new();
    let alice = tcm.alice().await;
    let bob = tcm.bob().await;
    let alice_chat_id = alice.create_chat_id(&bob).await;

    // Bob's history: in id1, in id2, out, in id4, in id5 (all incoming
    // start fresh).
    let sent = alice.send_text(alice_chat_id, "one").await;
    let m1 = bob.recv_msg(&sent).await;
    let bob_chat_id = m1.chat_id;
    bob_chat_id.accept(&bob).await?;
    let sent = alice.send_text(alice_chat_id, "two").await;
    let m2 = bob.recv_msg(&sent).await;
    bob.send_text(bob_chat_id, "outgoing").await;
    let sent = alice.send_text(alice_chat_id, "three").await;
    let m4 = bob.recv_msg(&sent).await;
    let sent = alice.send_text(alice_chat_id, "four").await;
    let m5 = bob.recv_msg(&sent).await;

    // Nothing seen: the oldest unread incoming item wins — the auto
    // created "end-to-end encrypted" info message (incoming, noticed),
    // exactly what the old walk returned.
    let info_id = match get_chat_msgs(&bob, bob_chat_id).await?.first() {
        Some(ChatItem::Message { msg_id }) => *msg_id,
        other => panic!("expected info message first, got {other:?}"),
    };
    assert_eq!(
        get_first_unread_msg_id(&bob, bob_chat_id).await?,
        Some(info_id)
    );

    // The newest seen incoming message bounds the walk; the outgoing
    // message after it neither counts nor stops the walk.
    crate::message::markseen_msgs(&bob, vec![m1.id]).await?;
    assert_eq!(
        get_first_unread_msg_id(&bob, bob_chat_id).await?,
        Some(m2.id)
    );
    crate::message::markseen_msgs(&bob, vec![m2.id]).await?;
    assert_eq!(
        get_first_unread_msg_id(&bob, bob_chat_id).await?,
        Some(m4.id)
    );

    // Noticed incoming messages still count as unread.
    marknoticed_chat(&bob, bob_chat_id).await?;
    crate::message::markseen_msgs(&bob, vec![m4.id]).await?;
    assert_eq!(
        get_first_unread_msg_id(&bob, bob_chat_id).await?,
        Some(m5.id)
    );

    // Everything seen: no first unread message.
    crate::message::markseen_msgs(&bob, vec![m5.id]).await?;
    assert_eq!(get_first_unread_msg_id(&bob, bob_chat_id).await?, None);

    // markfresh_chat() makes the last incoming message unread again.
    markfresh_chat(&bob, bob_chat_id).await?;
    assert_eq!(
        get_first_unread_msg_id(&bob, bob_chat_id).await?,
        Some(m5.id)
    );
    Ok(())
}
""",
    ),

    # ---- #741: bounded tail IDs for the live-refresh safety net.
    dict(
        id="#741 last-message IDs (chat.rs)",
        file="core/src/chat.rs",
        applied="pub async fn get_last_message_ids(",
        anchor="""    Ok(items)
}

/// Velta patch (#684, #682): the jsonrpc `get_first_unread_message_of_chat`
""",
        where="replace",
        text="""    Ok(items)
}

/// Returns the newest visible message ids in chat order, bounded for polling
/// clients that only need to reconcile the tail of a large history.
pub async fn get_last_message_ids(
    context: &Context,
    chat_id: ChatId,
    limit: u32,
) -> Result<Vec<MsgId>> {
    let limit = i64::from(limit.clamp(1, 1000));
    let mut ids = context
        .sql
        .query_map_vec(
            "SELECT id
               FROM msgs
              WHERE chat_id=?
                AND hidden=0
              ORDER BY timestamp DESC, id DESC
              LIMIT ?;",
            (chat_id, limit),
            |row| Ok(row.get(0)?),
        )
        .await?;
    ids.reverse();
    Ok(ids)
}

/// Velta patch (#684, #682): the jsonrpc `get_first_unread_message_of_chat`
""",
    ),
    dict(
        id="#741 last-message IDs endpoint (jsonrpc api.rs)",
        file="core/deltachat-jsonrpc/src/api.rs",
        applied="    async fn get_last_message_ids(",
        anchor="""    /// Get all messages belonging to a chat.
    ///
    /// Similar to `get_message_ids` / `getMessageIds`,
""",
        where="before",
        text="""    /// Newest visible message IDs for bounded tail reconciliation.
    async fn get_last_message_ids(
        &self,
        account_id: u32,
        chat_id: u32,
        limit: u32,
    ) -> Result<Vec<u32>> {
        let ctx = self.get_context(account_id).await?;
        Ok(chat::get_last_message_ids(&ctx, ChatId::new(chat_id), limit)
            .await?
            .into_iter()
            .map(|id| id.to_u32())
            .collect())
    }

""",
    ),
    dict(
        id="#741 tail-order test (chat_tests.rs)",
        file="core/src/chat/chat_tests.rs",
        applied="async fn test_last_message_ids_are_bounded_and_keep_chat_order()",
        anchor="""/// Velta #684 (#682): get_first_unread_msg_id() answers in one SQL query
""",
        where="before",
        text="""#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_last_message_ids_are_bounded_and_keep_chat_order() -> Result<()> {
    let mut tcm = TestContextManager::new();
    let alice = tcm.alice().await;
    let bob = tcm.bob().await;
    let chat_id = alice.create_chat_id(&bob).await;

    for n in 0..4 {
        let sent = alice.send_text(chat_id, &format!("tail {n}")).await;
        let _ = bob.recv_msg(&sent).await;
    }

    let all = get_chat_msgs(&alice, chat_id).await?;
    let expected: Vec<MsgId> = all
        .iter()
        .rev()
        .take(2)
        .rev()
        .filter_map(|item| match item {
            ChatItem::Message { msg_id } => Some(*msg_id),
            _ => None,
        })
        .collect();
    assert_eq!(get_last_message_ids(&alice, chat_id, 2).await?, expected);
    Ok(())
}

""",
    ),
    dict(
        id='#799 chat history window (chat.rs)',
        file='core/src/chat.rs',
        applied='pub async fn get_chat_history_window(',
        anchor="""/// Velta patch (#684, #682): the jsonrpc `get_first_unread_message_of_chat`
""",
        where='before',
        text="""/// One visible-message window in `(timestamp, id)` order (#799).
///
/// Cuts match the UI `pageBounds` helper: `around_id`, else `after_id`,
/// else `before_id`, else the newest `limit` rows. An unknown `around_id`
/// or `before_id` falls back to that newest page. An unknown `after_id`
/// is an empty page. `from_id` (other anchors unset) is the inclusive
/// suffix starting at that row, capped at `limit`.
#[derive(Debug)]
pub struct ChatHistoryWindow {
    /// Visible message ids, oldest first.
    pub ids: Vec<MsgId>,
    /// Rows exist strictly before this window.
    pub has_older: bool,
    /// Rows exist strictly after this window.
    pub has_newer: bool,
}

/// See [`ChatHistoryWindow`].
#[expect(clippy::too_many_arguments)]
pub async fn get_chat_history_window(
    context: &Context,
    chat_id: ChatId,
    before_id: Option<MsgId>,
    after_id: Option<MsgId>,
    around_id: Option<MsgId>,
    from_id: Option<MsgId>,
    before: u32,
    limit: u32,
) -> Result<ChatHistoryWindow> {
    let limit = usize::try_from(limit).unwrap_or(2000).clamp(1, 2000);
    let before = usize::try_from(before).unwrap_or(0);
    if around_id.is_none() && after_id.is_none() && before_id.is_none() {
        if let Some(from_id) = from_id {
            return history_from(context, chat_id, from_id, limit).await;
        }
        return history_tail(context, chat_id, limit).await;
    }
    if let Some(around_id) = around_id {
        if let Some((ts, id)) = anchor_pos(context, chat_id, around_id).await? {
            return history_around(context, chat_id, ts, id, before, limit).await;
        }
        return history_tail(context, chat_id, limit).await;
    }
    if let Some(after_id) = after_id {
        if let Some((ts, id)) = anchor_pos(context, chat_id, after_id).await? {
            return history_after(context, chat_id, ts, id, limit).await;
        }
        let has_older = context
            .sql
            .query_row_optional(
                "SELECT 1 FROM msgs WHERE chat_id=?1 AND hidden=0 LIMIT 1",
                (chat_id,),
                |_| Ok(()),
            )
            .await?
            .is_some();
        return Ok(ChatHistoryWindow {
            ids: Vec::new(),
            has_older,
            has_newer: false,
        });
    }
    if let Some(before_id) = before_id {
        if let Some((ts, id)) = anchor_pos(context, chat_id, before_id).await? {
            return history_before(context, chat_id, ts, id, limit).await;
        }
    }
    history_tail(context, chat_id, limit).await
}

async fn anchor_pos(
    context: &Context,
    chat_id: ChatId,
    msg_id: MsgId,
) -> Result<Option<(i64, i64)>> {
    context
        .sql
        .query_row_optional(
            "SELECT timestamp, id FROM msgs WHERE id=?1 AND chat_id=?2 AND hidden=0",
            (msg_id, chat_id),
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .await
}

async fn history_tail(
    context: &Context,
    chat_id: ChatId,
    limit: usize,
) -> Result<ChatHistoryWindow> {
    let take = i64::try_from(limit.saturating_add(1)).unwrap_or(i64::MAX);
    let mut ids = context
        .sql
        .query_map_vec(
            "SELECT id
               FROM msgs
              WHERE chat_id=?1
                AND hidden=0
              ORDER BY timestamp DESC, id DESC
              LIMIT ?2",
            (chat_id, take),
            |row| Ok(row.get(0)?),
        )
        .await?;
    let has_older = ids.len() > limit;
    if has_older {
        ids.pop();
    }
    ids.reverse();
    Ok(ChatHistoryWindow {
        ids,
        has_older,
        has_newer: false,
    })
}

async fn history_before(
    context: &Context,
    chat_id: ChatId,
    ts: i64,
    id: i64,
    limit: usize,
) -> Result<ChatHistoryWindow> {
    let take = i64::try_from(limit.saturating_add(1)).unwrap_or(i64::MAX);
    let mut ids = context
        .sql
        .query_map_vec(
            "SELECT id
               FROM msgs
              WHERE chat_id=?1
                AND hidden=0
                AND (timestamp, id) < (?2, ?3)
              ORDER BY timestamp DESC, id DESC
              LIMIT ?4",
            (chat_id, ts, id, take),
            |row| Ok(row.get(0)?),
        )
        .await?;
    let has_older = ids.len() > limit;
    if has_older {
        ids.pop();
    }
    ids.reverse();
    Ok(ChatHistoryWindow {
        ids,
        has_older,
        has_newer: true,
    })
}

async fn history_after(
    context: &Context,
    chat_id: ChatId,
    ts: i64,
    id: i64,
    limit: usize,
) -> Result<ChatHistoryWindow> {
    let take = i64::try_from(limit.saturating_add(1)).unwrap_or(i64::MAX);
    let mut ids = context
        .sql
        .query_map_vec(
            "SELECT id
               FROM msgs
              WHERE chat_id=?1
                AND hidden=0
                AND (timestamp, id) > (?2, ?3)
              ORDER BY timestamp, id
              LIMIT ?4",
            (chat_id, ts, id, take),
            |row| Ok(row.get(0)?),
        )
        .await?;
    let has_newer = ids.len() > limit;
    if has_newer {
        ids.pop();
    }
    Ok(ChatHistoryWindow {
        ids,
        has_older: true,
        has_newer,
    })
}

async fn history_from(
    context: &Context,
    chat_id: ChatId,
    msg_id: MsgId,
    limit: usize,
) -> Result<ChatHistoryWindow> {
    let Some((ts, id)) = anchor_pos(context, chat_id, msg_id).await? else {
        return history_tail(context, chat_id, limit).await;
    };
    let take = i64::try_from(limit.saturating_add(1)).unwrap_or(i64::MAX);
    let mut ids = context
        .sql
        .query_map_vec(
            "SELECT id
               FROM msgs
              WHERE chat_id=?1
                AND hidden=0
                AND (timestamp, id) >= (?2, ?3)
              ORDER BY timestamp, id
              LIMIT ?4",
            (chat_id, ts, id, take),
            |row| Ok(row.get(0)?),
        )
        .await?;
    let has_newer = ids.len() > limit;
    if has_newer {
        ids.pop();
    }
    let has_older = context
        .sql
        .query_row_optional(
            "SELECT 1 FROM msgs
              WHERE chat_id=?1 AND hidden=0
                AND (timestamp, id) < (?2, ?3)
              LIMIT 1",
            (chat_id, ts, id),
            |_| Ok(()),
        )
        .await?
        .is_some();
    Ok(ChatHistoryWindow {
        ids,
        has_older,
        has_newer,
    })
}

async fn history_around(
    context: &Context,
    chat_id: ChatId,
    ts: i64,
    id: i64,
    before: usize,
    limit: usize,
) -> Result<ChatHistoryWindow> {
    // Window slice from two bounded index seeks around the anchor.
    // `rows` holds all visible rows a `pageBounds` window can touch; if
    // `start`/`end` hits the end of `rows`, that side of the chat ends there.
    let b_take = i64::try_from(before.saturating_add(limit).saturating_add(1)).unwrap_or(i64::MAX);
    let mut older: Vec<MsgId> = context
        .sql
        .query_map_vec(
            "SELECT id
               FROM msgs
              WHERE chat_id=?1
                AND hidden=0
                AND (timestamp, id) < (?2, ?3)
              ORDER BY timestamp DESC, id DESC
              LIMIT ?4",
            (chat_id, ts, id, b_take),
            |row| Ok(row.get(0)?),
        )
        .await?;
    older.reverse();
    let take = i64::try_from(limit.saturating_add(1)).unwrap_or(i64::MAX);
    let newer: Vec<MsgId> = context
        .sql
        .query_map_vec(
            "SELECT id
               FROM msgs
              WHERE chat_id=?1
                AND hidden=0
                AND (timestamp, id) >= (?2, ?3)
              ORDER BY timestamp, id
              LIMIT ?4",
            (chat_id, ts, id, take),
            |row| Ok(row.get(0)?),
        )
        .await?;
    let older_len = older.len();
    let mut rows = older;
    rows.extend(newer);
    let start_rel = older_len.saturating_sub(before);
    let end = start_rel.saturating_add(limit).min(rows.len());
    let start = end.saturating_sub(limit);
    let has_newer = end < rows.len();
    Ok(ChatHistoryWindow {
        ids: rows.into_iter().skip(start).take(limit).collect(),
        has_older: start > 0,
        has_newer,
    })
}

""",
    ),
    dict(
        id='#799 chat history page type (jsonrpc api.rs)',
        file='core/deltachat-jsonrpc/src/api.rs',
        applied='pub struct ChatHistoryPage',
        anchor="""#[rpc(all_positional)]
""",
        where='before',
        text="""#[derive(serde::Serialize, typescript_type_def::TypeDef, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ChatHistoryPage {
    pub ids: Vec<u32>,
    pub messages: HashMap<u32, MessageLoadResult>,
    pub has_older: bool,
    pub has_newer: bool,
}

""",
    ),
    dict(
        id='#799 chat list page type (jsonrpc api.rs)',
        file='core/deltachat-jsonrpc/src/api.rs',
        applied='pub struct ChatListPage',
        anchor="""#[rpc(all_positional)]
""",
        where='before',
        text="""#[derive(serde::Serialize, typescript_type_def::TypeDef, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ChatListPage {
    pub ids: Vec<u32>,
    pub items: HashMap<u32, ChatListItemFetchResult>,
}

""",
    ),
    dict(
        id='#799 chat history page endpoint (jsonrpc api.rs)',
        file='core/deltachat-jsonrpc/src/api.rs',
        applied='    async fn get_chat_history_page(',
        anchor="""    /// Get all messages belonging to a chat.
""",
        where='before',
        text="""    /// One history window: ids plus the `get_messages` objects (#799).
    ///
    /// Anchor order matches UI page bounds (`around_id`, then `after_id`,
    /// then `before_id`, otherwise the newest `limit`). Unknown `around_id`
    /// and `before_id` fall back to the newest page. Unknown `after_id` is
    /// an empty page. `from_id` with the other anchors unset is the inclusive
    /// suffix from that message. Does not return the chat's full id list.
    #[expect(clippy::too_many_arguments)]
    async fn get_chat_history_page(
        &self,
        account_id: u32,
        chat_id: u32,
        before_id: Option<u32>,
        after_id: Option<u32>,
        around_id: Option<u32>,
        from_id: Option<u32>,
        before: u32,
        limit: u32,
    ) -> Result<ChatHistoryPage> {
        let ctx = self.get_context(account_id).await?;
        let some = |id: Option<u32>| id.filter(|id| *id != 0).map(MsgId::new);
        let window = chat::get_chat_history_window(
            &ctx,
            ChatId::new(chat_id),
            some(before_id),
            some(after_id),
            some(around_id),
            some(from_id),
            before,
            limit,
        )
        .await?;
        let mut messages: HashMap<u32, MessageLoadResult> = HashMap::new();
        for msg_id in &window.ids {
            let message_id = msg_id.to_u32();
            let message_result = MessageObject::from_msg_id(&ctx, *msg_id).await;
            messages.insert(
                message_id,
                match message_result {
                    Ok(Some(message)) => MessageLoadResult::Message(message),
                    Ok(None) => MessageLoadResult::LoadingError {
                        error: "Message does not exist".to_string(),
                    },
                    Err(error) => MessageLoadResult::LoadingError {
                        error: format!("{error:#}"),
                    },
                },
            );
        }
        Ok(ChatHistoryPage {
            ids: window.ids.into_iter().map(|id| id.to_u32()).collect(),
            messages,
            has_older: window.has_older,
            has_newer: window.has_newer,
        })
    }

""",
    ),
    dict(
        id='#799 chat list page endpoint (jsonrpc api.rs)',
        file='core/deltachat-jsonrpc/src/api.rs',
        applied='    async fn get_chatlist_page(',
        anchor="""    // ---------------------------------------------
    //  chat
    // ---------------------------------------------
""",
        where='before',
        text="""    /// Ids plus chat-list items in one call (#799).
    ///
    /// Same load as `get_chatlist_entries` followed by
    /// `get_chatlist_items_by_entries`. Incremental callers keep those two
    /// methods and fetch only the ids that changed.
    async fn get_chatlist_page(
        &self,
        account_id: u32,
        list_flags: Option<u32>,
        query_string: Option<String>,
        query_contact_id: Option<u32>,
    ) -> Result<ChatListPage> {
        let ctx = self.get_context(account_id).await?;
        let list = Chatlist::try_load(
            &ctx,
            list_flags.unwrap_or(0) as usize,
            query_string.as_deref(),
            query_contact_id.map(ContactId::new),
        )
        .await?;
        let mut ids: Vec<u32> = Vec::with_capacity(list.len());
        for i in 0..list.len() {
            ids.push(list.get_chat_id(i)?.to_u32());
        }
        let mut items: HashMap<u32, ChatListItemFetchResult> = HashMap::with_capacity(ids.len());
        for &entry in &ids {
            items.insert(
                entry,
                match get_chat_list_item_by_id(&ctx, entry).await {
                    Ok(res) => res,
                    Err(err) => ChatListItemFetchResult::Error {
                        id: entry,
                        error: format!("{err:#}"),
                    },
                },
            );
        }
        Ok(ChatListPage { ids, items })
    }

""",
    ),
    dict(
        id='#799 chat history window test (chat_tests.rs)',
        file='core/src/chat/chat_tests.rs',
        applied='async fn test_chat_history_window_matches_page_bounds()',
        anchor="""/// Velta #684 (#682): get_first_unread_msg_id() answers in one SQL query
""",
        where='before',
        text="""fn history_page_bounds(
    ids: &[MsgId],
    before_id: Option<MsgId>,
    after_id: Option<MsgId>,
    around_id: Option<MsgId>,
    before: usize,
    limit: usize,
) -> (Vec<MsgId>, bool, bool) {
    let n = ids.len();
    let pos = |id: MsgId| ids.iter().position(|item| *item == id);
    let (start, end) = if let Some(around_id) = around_id {
        if let Some(idx) = pos(around_id) {
            let end = n.min(idx.saturating_sub(before).saturating_add(limit));
            (end.saturating_sub(limit), end)
        } else {
            (n.saturating_sub(limit), n)
        }
    } else if let Some(after_id) = after_id {
        match pos(after_id) {
            Some(idx) => (idx + 1, n.min(idx + 1 + limit)),
            None => (n, n),
        }
    } else {
        let end = before_id.and_then(pos).unwrap_or(n);
        (end.saturating_sub(limit), end)
    };
    (ids[start..end].to_vec(), start > 0, end < n)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_chat_history_window_matches_page_bounds() -> Result<()> {
    let mut tcm = TestContextManager::new();
    let alice = tcm.alice().await;
    let bob = tcm.bob().await;
    let chat_id = alice.create_chat_id(&bob).await;
    for n in 0..6 {
        alice.send_text(chat_id, &format!("page {n}")).await;
    }
    let all: Vec<MsgId> = get_chat_msgs(&alice, chat_id)
        .await?
        .into_iter()
        .filter_map(|item| match item {
            ChatItem::Message { msg_id } => Some(msg_id),
            ChatItem::DayMarker { .. } => None,
        })
        .collect();
    assert!(all.len() >= 6);

    let check = |window: ChatHistoryWindow, expected: (Vec<MsgId>, bool, bool)| {
        assert_eq!(window.ids, expected.0);
        assert_eq!(window.has_older, expected.1);
        assert_eq!(window.has_newer, expected.2);
    };
    check(
        get_chat_history_window(&alice, chat_id, None, None, None, None, 10, 2).await?,
        history_page_bounds(&all, None, None, None, 10, 2),
    );
    let mid = all[all.len() / 2];
    check(
        get_chat_history_window(&alice, chat_id, None, None, Some(mid), None, 1, 3).await?,
        history_page_bounds(&all, None, None, Some(mid), 1, 3),
    );
    check(
        get_chat_history_window(&alice, chat_id, Some(all[2]), None, None, None, 10, 2).await?,
        history_page_bounds(&all, Some(all[2]), None, None, 10, 2),
    );
    check(
        get_chat_history_window(&alice, chat_id, None, Some(all[1]), None, None, 10, 2).await?,
        history_page_bounds(&all, None, Some(all[1]), None, 10, 2),
    );
    check(
        get_chat_history_window(
            &alice,
            chat_id,
            None,
            Some(MsgId::new(u32::MAX)),
            None,
            None,
            10,
            2,
        )
        .await?,
        history_page_bounds(&all, None, Some(MsgId::new(u32::MAX)), None, 10, 2),
    );
    check(
        get_chat_history_window(
            &alice,
            chat_id,
            Some(*all.first().unwrap()),
            None,
            None,
            None,
            10,
            2,
        )
        .await?,
        history_page_bounds(&all, Some(*all.first().unwrap()), None, None, 10, 2),
    );

    let from = all[1];
    let suffix =
        get_chat_history_window(&alice, chat_id, None, None, None, Some(from), 0, 2).await?;
    assert_eq!(suffix.ids, vec![all[1], all[2]]);
    assert!(suffix.has_older);
    assert!(suffix.has_newer);
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_chat_history_window_seek_sweep() -> Result<()> {
    let mut tcm = TestContextManager::new();
    let alice = tcm.alice().await;
    let bob = tcm.bob().await;
    let chat_id = alice.create_chat_id(&bob).await;
    for i in 0..40i64 {
        let ts = 1_700_000_000 + ((i * 7) % 9) * 60;
        let hidden = i32::from(i % 5 == 0);
        alice
            .sql
            .execute(
                "INSERT INTO msgs (chat_id, timestamp, hidden, state) VALUES (?1, ?2, ?3, 10)",
                (chat_id, ts, hidden),
            )
            .await?;
    }
    let all: Vec<MsgId> = alice
        .sql
        .query_map_vec(
            "SELECT id FROM msgs WHERE chat_id=?1 AND hidden=0 ORDER BY timestamp, id",
            (chat_id,),
            |row| Ok(row.get(0)?),
        )
        .await?;
    let mut candidates: Vec<MsgId> = alice
        .sql
        .query_map_vec("SELECT id FROM msgs WHERE chat_id=?1", (chat_id,), |row| {
            Ok(row.get(0)?)
        })
        .await?;
    assert!(candidates.len() > all.len());
    candidates.push(MsgId::new(u32::MAX));

    let check = |window: ChatHistoryWindow, expected: (Vec<MsgId>, bool, bool)| {
        assert_eq!(window.ids, expected.0);
        assert_eq!(window.has_older, expected.1);
        assert_eq!(window.has_newer, expected.2);
    };

    for limit in [1u32, 2, 5, 17] {
        let limit_usize = usize::try_from(limit).unwrap();
        for before in [0u32, 1, 3, 16, 40] {
            let before_usize = usize::try_from(before).unwrap();
            for &anchor in &candidates {
                check(
                    get_chat_history_window(
                        &alice,
                        chat_id,
                        None,
                        None,
                        Some(anchor),
                        None,
                        before,
                        limit,
                    )
                    .await?,
                    history_page_bounds(&all, None, None, Some(anchor), before_usize, limit_usize),
                );
                check(
                    get_chat_history_window(
                        &alice,
                        chat_id,
                        Some(anchor),
                        None,
                        None,
                        None,
                        before,
                        limit,
                    )
                    .await?,
                    history_page_bounds(&all, Some(anchor), None, None, before_usize, limit_usize),
                );
                check(
                    get_chat_history_window(
                        &alice,
                        chat_id,
                        None,
                        Some(anchor),
                        None,
                        None,
                        before,
                        limit,
                    )
                    .await?,
                    history_page_bounds(&all, None, Some(anchor), None, before_usize, limit_usize),
                );
                let from_expected = match all.iter().position(|id| *id == anchor) {
                    Some(idx) => {
                        let end = (idx + limit_usize).min(all.len());
                        (all[idx..end].to_vec(), idx > 0, end < all.len())
                    }
                    None => history_page_bounds(&all, None, None, None, before_usize, limit_usize),
                };
                check(
                    get_chat_history_window(
                        &alice,
                        chat_id,
                        None,
                        None,
                        None,
                        Some(anchor),
                        before,
                        limit,
                    )
                    .await?,
                    from_expected,
                );
            }
        }
    }

    let mid = all[all.len() / 2];
    check(
        get_chat_history_window(&alice, chat_id, None, None, Some(mid), None, 2, 0).await?,
        history_page_bounds(&all, None, None, Some(mid), 2, 1),
    );
    check(
        get_chat_history_window(&alice, chat_id, None, None, Some(mid), None, 2, u32::MAX).await?,
        history_page_bounds(&all, None, None, Some(mid), 2, 2000),
    );
    Ok(())
}

""",
    ),
    dict(
        id="#91 OpenRPC binding export (deltachat-jsonrpc-bindings/build.rs)",
        file="core/deltachat-jsonrpc-bindings/build.rs",
        applied='    // Velta patch (#91): keep OpenRPC next to generated bindings.',
        anchor="""use deltachat_jsonrpc::api::{write_qt_bindings, write_ts_bindings};
use std::path::Path;

fn main() {
    write_ts_bindings(Path::new("typescript/generated"));
    write_qt_bindings(Path::new("qt/generated"), "deltachat");
}
""",
        where="replace",
        text="""use deltachat_jsonrpc::api::{CommandApi, write_qt_bindings, write_ts_bindings};
use deltachat_jsonrpc::yerpc::RpcServer;
use std::{fs, path::Path};

fn main() {
    let typescript = Path::new("typescript/generated");
    fs::create_dir_all(typescript).expect("create TypeScript generated directory");
    write_ts_bindings(typescript);
    // Velta patch (#91): keep OpenRPC next to generated bindings.
    fs::write(
        typescript.join("openrpc.json"),
        CommandApi::openrpc_specification().expect("generate OpenRPC specification"),
    )
    .expect("write OpenRPC specification");
    let qt = Path::new("qt/generated");
    fs::create_dir_all(qt).expect("create Qt generated directory");
    write_qt_bindings(qt, "deltachat");
}
""",
    ),
    # ---- #393: relay karma. 10h window, per network, behind the pin. ----
    dict(
        id="#393 relay karma (smtp.rs)",
        file="core/src/smtp.rs",
        applied="VELTA_KARMA_WINDOW_SECS",
        anchor="/// Upstream's order (most recently successful first), unchanged body.\n",
        where="before",
        text=r"""/// Velta patch (#393): rolling relay score. 10h window, no decay inside it.
/// A relay needs `VELTA_KARMA_MIN_SAMPLES` events before its score moves it;
/// fewer samples rank 0 and keep upstream order. The network key is a salted
/// hash of the default-route local address (UDP connect sends no packet and
/// does not phone home). A public-IP change on the same LAN keeps the key.
/// Salt and rows are dropped from backups in imex.
pub(crate) const VELTA_KARMA_WINDOW_SECS: i64 = 10 * 60 * 60;
pub(crate) const VELTA_KARMA_MIN_SAMPLES: i64 = 3;
pub(crate) const VELTA_KARMA_OK: i32 = 1;
pub(crate) const VELTA_KARMA_LIGHT: i32 = -2;
pub(crate) const VELTA_KARMA_MED: i32 = -4;
pub(crate) const VELTA_KARMA_HEAVY: i32 = -8;
pub(crate) const VELTA_KARMA_SALT_KEY: &str = "ui.velta.karma_salt";
pub(crate) const VELTA_KARMA_KEY: &str = "ui.velta.karma";

fn velta_karma_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(HEX[usize::from(byte >> 4)] as char);
        out.push(HEX[usize::from(byte & 0x0f)] as char);
    }
    out
}

fn velta_karma_hash(salt: &str, token: &str) -> String {
    let mut hasher = <sha2::Sha256 as sha2::Digest>::new();
    sha2::Digest::update(&mut hasher, salt.as_bytes());
    sha2::Digest::update(&mut hasher, b"|");
    sha2::Digest::update(&mut hasher, token.as_bytes());
    velta_karma_hex(sha2::Digest::finalize(hasher).as_slice())
}

#[cfg(not(target_arch = "wasm32"))]
fn velta_route_ip(bind: &str, dest: &str) -> Option<String> {
    // UDP connect assigns the route and does not transmit.
    let sock = std::net::UdpSocket::bind(bind).ok()?;
    sock.connect(dest).ok()?;
    let ip = sock.local_addr().ok()?.ip();
    if ip.is_unspecified() {
        None
    } else {
        Some(ip.to_string())
    }
}

fn velta_route_token() -> String {
    #[cfg(target_arch = "wasm32")]
    {
        "unknown".to_string()
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        // 192.0.2.1 and 2001:db8::1 are documentation ranges.
        match (
            velta_route_ip("0.0.0.0:0", "192.0.2.1:9"),
            velta_route_ip("[::]:0", "[2001:db8::1]:9"),
        ) {
            (None, None) => "unknown".to_string(),
            (Some(v4), None) => v4,
            (None, Some(v6)) => v6,
            (Some(v4), Some(v6)) => format!("{v4}|{v6}"),
        }
    }
}

async fn velta_karma_salt(context: &Context) -> Result<String> {
    if let Some(salt) = context.get_ui_config(VELTA_KARMA_SALT_KEY).await?
        && salt.len() == 64
        && salt.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Ok(salt);
    }
    let mut raw = [0u8; 32];
    for chunk in raw.chunks_mut(8) {
        chunk.copy_from_slice(&rand::random::<u64>().to_le_bytes());
    }
    let salt = velta_karma_hex(&raw);
    context
        .set_ui_config(VELTA_KARMA_SALT_KEY, Some(&salt))
        .await?;
    Ok(salt)
}

async fn velta_karma_network_key(context: &Context) -> Result<String> {
    let salt = velta_karma_salt(context).await?;
    Ok(velta_karma_hash(&salt, &velta_route_token()))
}

async fn velta_karma_ensure(context: &Context) -> Result<()> {
    context
        .sql
        .execute(
            "CREATE TABLE IF NOT EXISTS velta_smtp_karma (\
                 transport_id INTEGER NOT NULL, \
                 network_key TEXT NOT NULL, \
                 at INTEGER NOT NULL, \
                 weight INTEGER NOT NULL)",
            (),
        )
        .await?;
    context
        .sql
        .execute(
            "CREATE INDEX IF NOT EXISTS velta_smtp_karma_idx \
             ON velta_smtp_karma (network_key, transport_id, at)",
            (),
        )
        .await?;
    Ok(())
}

async fn velta_karma_rows(
    context: &Context,
    network_key: &str,
) -> Result<Vec<(u32, String, i64, i64)>> {
    velta_karma_ensure(context).await?;
    let cutoff = crate::tools::time().saturating_sub(VELTA_KARMA_WINDOW_SECS);
    context
        .sql
        .execute("DELETE FROM velta_smtp_karma WHERE at < ?1", (cutoff,))
        .await?;
    context
        .sql
        .query_map_vec(
            "SELECT transports.id, transports.addr, \
                    COALESCE(SUM(velta_smtp_karma.weight), 0), \
                    COUNT(velta_smtp_karma.weight) \
             FROM transports \
             LEFT JOIN velta_smtp_karma \
               ON velta_smtp_karma.transport_id = transports.id \
              AND velta_smtp_karma.network_key = ?1 \
              AND velta_smtp_karma.at >= ?2 \
             GROUP BY transports.id",
            (network_key, cutoff),
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .await
}

async fn velta_karma_publish(context: &Context, rows: &[(u32, String, i64, i64)]) -> Result<()> {
    let mut map = serde_json::Map::new();
    for (_id, addr, score, samples) in rows {
        if *samples <= 0 {
            continue;
        }
        map.insert(
            addr.clone(),
            serde_json::json!({ "s": score, "n": samples }),
        );
    }
    let blob = serde_json::Value::Object(map).to_string();
    let prev = context
        .get_ui_config(VELTA_KARMA_KEY)
        .await?
        .unwrap_or_default();
    if prev != blob {
        context.set_ui_config(VELTA_KARMA_KEY, Some(&blob)).await?;
    }
    Ok(())
}

/// Velta #393: whether a score can change an order at all: two relays or
/// more that may send. With one live relay there is nothing to reorder, so
/// no network key is made, nothing is stored and nothing is published.
async fn velta_karma_matters(context: &Context) -> Result<bool> {
    let disabled = crate::transport::velta_disabled_transports(context).await?;
    let live = ConfiguredLoginParam::load_all(context)
        .await?
        .into_iter()
        .filter(|(_, lp)| !disabled.contains(&lp.addr.to_lowercase()))
        .count();
    Ok(live >= 2)
}

async fn velta_karma_sort(
    context: &Context,
    transports: &mut [(u32, ConfiguredLoginParam)],
) -> Result<()> {
    if transports.len() < 2 || !velta_karma_matters(context).await? {
        return Ok(());
    }
    let key = velta_karma_network_key(context).await?;
    let rows = velta_karma_rows(context, &key).await?;
    velta_karma_publish(context, &rows).await?;
    let mut rank = std::collections::BTreeMap::<u32, i64>::new();
    let mut any = false;
    for (id, _addr, score, samples) in &rows {
        let scored = if *samples >= VELTA_KARMA_MIN_SAMPLES {
            *score
        } else {
            0
        };
        if scored != 0 {
            any = true;
        }
        rank.insert(*id, scored);
    }
    if any {
        transports.sort_by(|a, b| {
            rank.get(&b.0)
                .copied()
                .unwrap_or(0)
                .cmp(&rank.get(&a.0).copied().unwrap_or(0))
        });
    }
    Ok(())
}

async fn velta_karma_note(context: &Context, transport_id: u32, weight: i32) -> Result<()> {
    if weight == 0 || !velta_karma_matters(context).await? {
        return Ok(());
    }
    let key = velta_karma_network_key(context).await?;
    velta_karma_ensure(context).await?;
    let at = crate::tools::time();
    let cutoff = at.saturating_sub(VELTA_KARMA_WINDOW_SECS);
    let stored = key.clone();
    context
        .sql
        .transaction(move |tx| {
            tx.execute("DELETE FROM velta_smtp_karma WHERE at < ?1", (cutoff,))?;
            tx.execute(
                "INSERT INTO velta_smtp_karma (transport_id, network_key, at, weight) \
                 VALUES (?1, ?2, ?3, ?4)",
                (transport_id, stored, at, weight),
            )?;
            Ok(())
        })
        .await?;
    let rows = velta_karma_rows(context, &key).await?;
    velta_karma_publish(context, &rows).await?;
    Ok(())
}

async fn velta_karma_note_warn(context: &Context, transport_id: u32, weight: i32) {
    if let Err(err) = velta_karma_note(context, transport_id, weight).await {
        warn!(
            context,
            "Failed to record relay karma for {transport_id}: {err:#}."
        );
    }
}

fn velta_karma_weight_permanent(resp: &async_smtp::response::Response) -> Option<i32> {
    let word = resp.first_word().unwrap_or("");
    // 5.1.x / 5.2.x are the recipient, not the relay.
    if word.starts_with("5.1.") || word.starts_with("5.2.") {
        return None;
    }
    // Upstream treats 5.5.0 as a fake permanent (retry).
    if word == "5.5.0" {
        return Some(VELTA_KARMA_LIGHT);
    }
    Some(VELTA_KARMA_HEAVY)
}

fn velta_karma_weight_smtp(err: &async_smtp::error::Error) -> Option<i32> {
    match err {
        async_smtp::error::Error::Permanent(resp) => velta_karma_weight_permanent(resp),
        async_smtp::error::Error::Transient(_) => Some(VELTA_KARMA_LIGHT),
        async_smtp::error::Error::Timeout(_) => Some(VELTA_KARMA_MED),
        _ => None,
    }
}

fn velta_karma_weight_text(text: &str) -> Option<i32> {
    let lower = text.to_ascii_lowercase();
    // Velta's resolver reports an empty answer as its own error and keeps
    // the resolver's reason in the log only, so a name that does not exist
    // and a resolver that is down look alike. Either way the relay is not
    // reachable from here: a timeout's weight, not the relay's own refusal.
    if lower.contains("could not find dns resolutions") {
        return Some(VELTA_KARMA_MED);
    }
    if lower.contains("certificate")
        || lower.contains("tls")
        || lower.contains("handshake")
        || lower.contains("connection refused")
    {
        Some(VELTA_KARMA_HEAVY)
    } else if lower.contains("timed out") || lower.contains("timeout") {
        Some(VELTA_KARMA_MED)
    } else {
        None
    }
}

fn velta_karma_weight_connect(err: &Error) -> Option<i32> {
    for cause in err.chain() {
        if let Some(smtp) = cause.downcast_ref::<async_smtp::error::Error>() {
            return velta_karma_weight_smtp(smtp);
        }
    }
    for cause in err.chain() {
        if let Some(io) = cause.downcast_ref::<std::io::Error>() {
            return match io.kind() {
                std::io::ErrorKind::TimedOut => Some(VELTA_KARMA_MED),
                std::io::ErrorKind::ConnectionRefused => Some(VELTA_KARMA_HEAVY),
                _ => velta_karma_weight_text(&io.to_string()),
            };
        }
    }
    velta_karma_weight_text(&format!("{err:#}"))
}

""",
    ),
    dict(
        id="#393 karma sort (smtp.rs)",
        file="core/src/smtp.rs",
        applied="velta_karma_sort(context, &mut transports).await",
        anchor="""/// Upstream's order (most recently successful first), unchanged body.
async fn upstream_sorted_transports(context: &Context) -> Result<Vec<(u32, ConfiguredLoginParam)>> {
    context
        .sql
        .query_map_vec(
            "SELECT transports.id, configured_param FROM transports
             LEFT JOIN smtp_success ON smtp_success.transport_id=transports.id
             LEFT JOIN smtp_failure ON smtp_failure.transport_id=transports.id
             ORDER BY IFNULL(smtp_success.id, 0) DESC,
                      IFNULL(smtp_failure.id, 0) ASC,
                      transports.id ASC",
            (),
            |row| {
                let id: u32 = row.get(0)?;
                let json: String = row.get(1)?;
                let param = ConfiguredLoginParam::from_json(&json)?;
                Ok((id, param))
            },
        )
        .await
}
""",
        where="replace",
        text="""/// Upstream's order (most recently successful first), then Velta karma
/// (#393) once a relay has enough samples on this network.
async fn upstream_sorted_transports(context: &Context) -> Result<Vec<(u32, ConfiguredLoginParam)>> {
    let mut transports = context
        .sql
        .query_map_vec(
            "SELECT transports.id, configured_param FROM transports
             LEFT JOIN smtp_success ON smtp_success.transport_id=transports.id
             LEFT JOIN smtp_failure ON smtp_failure.transport_id=transports.id
             ORDER BY IFNULL(smtp_success.id, 0) DESC,
                      IFNULL(smtp_failure.id, 0) ASC,
                      transports.id ASC",
            (),
            |row| {
                let id: u32 = row.get(0)?;
                let json: String = row.get(1)?;
                let param = ConfiguredLoginParam::from_json(&json)?;
                Ok((id, param))
            },
        )
        .await?;
    if let Err(err) = velta_karma_sort(context, &mut transports).await {
        warn!(context, "Relay karma sort skipped: {err:#}.");
    }
    Ok(transports)
}
""",
    ),
    dict(
        id="#393 karma on send success (smtp.rs)",
        file="core/src/smtp.rs",
        applied="velta_karma_note_warn(context, transport_id, VELTA_KARMA_OK)",
        anchor="""        Ok(()) => {
            record_success(context, transport_id)
                .await
                .with_context(|| {
                    format!("Failed to record successful use of transport {transport_id}")
                })
                .log_err(context)
                .ok();
            SendResult::Success
        }
""",
        where="replace",
        text="""        Ok(()) => {
            record_success(context, transport_id)
                .await
                .with_context(|| {
                    format!("Failed to record successful use of transport {transport_id}")
                })
                .log_err(context)
                .ok();
            // Velta patch (#393): one success on this relay, this network.
            velta_karma_note_warn(context, transport_id, VELTA_KARMA_OK).await;
            SendResult::Success
        }
""",
    ),
    dict(
        id="#393 karma on smtp reply (smtp.rs)",
        file="core/src/smtp.rs",
        applied="velta_karma_weight_smtp(&err)",
        anchor="""            // Velta patch (#11): upstream just recorded an smtp_failure and
            // will fall back to another transport; do not let the pin
            // override that until its backoff expires.
""",
        where="before",
        text="""            // Velta patch (#393): weight the reply. A network drop (no SMTP
            // reply) is None and is not stored.
            if let Some(weight) = velta_karma_weight_smtp(&err) {
                velta_karma_note_warn(context, transport_id, weight).await;
            }

""",
    ),
    dict(
        id="#393 karma on connect (smtp.rs)",
        file="core/src/smtp.rs",
        applied="velta_karma_weight_connect(&err)",
        anchor="""                    self.velta_connect_failed
                        .insert(transport_id, tools::Time::now());
""",
        where="before",
        text="""                    // Velta patch (#393): refused / TLS / timeout count now.
                    // A plain drop stays weight 0. The smtp_failure row is
                    // still only written after VELTA_CONNECT_DEMOTE_AFTER.
                    if let Some(weight) = velta_karma_weight_connect(&err) {
                        velta_karma_note_warn(context, transport_id, weight).await;
                    }
""",
    ),
    dict(
        id="#393 karma not in backups (imex.rs)",
        file="core/src/imex.rs",
        applied="backup.velta_smtp_karma",
        anchor="""            conn.execute("DETACH DATABASE backup", [])
""",
        where="before",
        text="""            // Velta patch (#393): karma is local. The table holds salted
            // hashes of the route address; the salt makes those hashes
            // reversible for an IPv4. Neither leaves in a backup.
            conn.execute("DROP TABLE IF EXISTS backup.velta_smtp_karma", [])
                .context("failed to drop relay karma from backup")?;
            conn.execute(
                "DELETE FROM backup.config \
                 WHERE keyname IN ('ui.velta.karma_salt', 'ui.velta.karma')",
                [],
            )
            .context("failed to drop relay karma config from backup")?;
""",
    ),
    dict(
        id="#393 karma order test (smtp_tests.rs)",
        file="core/src/smtp/smtp_tests.rs",
        applied="fn test_velta_relay_karma_orders_after_min_samples()",
        anchor="async fn sorted_transport_ids(t: &TestContext) -> Result<Vec<u32>> {\n",
        where="before",
        text="""#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_relay_karma_orders_after_min_samples() -> Result<()> {
    let mut tcm = TestContextManager::new();
    let t = &tcm.unconfigured().await;
    transport::add_pseudo_transport(t, "foo@example.net").await?;
    transport::add_pseudo_transport(t, "bar@example.net").await?;
    let transports = super::upstream_sorted_transports(t).await?;
    let [(id_foo, _), (id_bar, _)] = transports[..] else {
        panic!("two transports");
    };
    let ids = |v: Vec<(u32, crate::transport::ConfiguredLoginParam)>| {
        v.into_iter().map(|(id, _)| id).collect::<Vec<_>>()
    };

    super::record_success(t, id_bar).await?;
    assert_eq!(
        ids(super::upstream_sorted_transports(t).await?),
        [id_bar, id_foo]
    );

    let min = usize::try_from(super::VELTA_KARMA_MIN_SAMPLES)?;
    for _ in 1..min {
        super::velta_karma_note(t, id_bar, super::VELTA_KARMA_HEAVY).await?;
    }
    assert_eq!(
        ids(super::upstream_sorted_transports(t).await?),
        [id_bar, id_foo]
    );
    super::velta_karma_note(t, id_bar, super::VELTA_KARMA_HEAVY).await?;
    assert_eq!(
        ids(super::upstream_sorted_transports(t).await?),
        [id_foo, id_bar]
    );

    let now = crate::tools::time();
    for _ in 0..5 {
        t.sql
            .execute(
                "INSERT INTO velta_smtp_karma (transport_id, network_key, at, weight) \
                 VALUES (?1, 'other-net', ?2, ?3)",
                (id_bar, now, super::VELTA_KARMA_OK),
            )
            .await?;
    }
    assert_eq!(
        ids(super::upstream_sorted_transports(t).await?),
        [id_foo, id_bar]
    );

    t.sql
        .execute(
            "UPDATE velta_smtp_karma SET at=?1 WHERE network_key!='other-net'",
            (now - super::VELTA_KARMA_WINDOW_SECS - 5,),
        )
        .await?;
    assert_eq!(
        ids(super::upstream_sorted_transports(t).await?),
        [id_bar, id_foo]
    );

    for _ in 0..min {
        super::velta_karma_note(t, id_bar, super::VELTA_KARMA_HEAVY).await?;
    }
    assert_eq!(
        ids(super::upstream_sorted_transports(t).await?),
        [id_foo, id_bar]
    );
    t.set_ui_config(super::VELTA_SEND_TRANSPORT_KEY, Some("bar@example.net"))
        .await?;
    assert_eq!(ids(super::sorted_transports(t).await?), [id_bar, id_foo]);

    let before = t
        .sql
        .count("SELECT COUNT(*) FROM velta_smtp_karma", ())
        .await?;
    super::velta_karma_note(t, id_bar, 0).await?;
    assert_eq!(
        before,
        t.sql
            .count("SELECT COUNT(*) FROM velta_smtp_karma", ())
            .await?
    );

    let blob = t
        .get_ui_config(super::VELTA_KARMA_KEY)
        .await?
        .unwrap_or_default();
    assert!(blob.contains("bar@example.net"));
    let stored: String = t
        .sql
        .query_row(
            "SELECT network_key FROM velta_smtp_karma WHERE network_key!='other-net' LIMIT 1",
            (),
            |row| row.get(0),
        )
        .await?;
    assert_eq!(stored.len(), 64);
    assert!(!blob.contains(&stored));
    assert!(stored.bytes().all(|b| b.is_ascii_hexdigit()));

    let recipient = async_smtp::error::Error::Permanent(async_smtp::response::Response::new(
        async_smtp::response::Code {
            severity: async_smtp::response::Severity::PermanentNegativeCompletion,
            category: async_smtp::response::Category::MailSystem,
            detail: async_smtp::response::Detail::One,
        },
        vec!["5.1.1 user unknown".to_string()],
    ));
    assert_eq!(super::velta_karma_weight_smtp(&recipient), None);
    let relay = async_smtp::error::Error::Permanent(async_smtp::response::Response::new(
        async_smtp::response::Code {
            severity: async_smtp::response::Severity::PermanentNegativeCompletion,
            category: async_smtp::response::Category::MailSystem,
            detail: async_smtp::response::Detail::One,
        },
        vec!["5.7.1 rejected".to_string()],
    ));
    assert_eq!(
        super::velta_karma_weight_smtp(&relay),
        Some(super::VELTA_KARMA_HEAVY)
    );
    let fake = async_smtp::error::Error::Permanent(async_smtp::response::Response::new(
        async_smtp::response::Code {
            severity: async_smtp::response::Severity::PermanentNegativeCompletion,
            category: async_smtp::response::Category::MailSystem,
            detail: async_smtp::response::Detail::Zero,
        },
        vec!["5.5.0 Service unavailable".to_string()],
    ));
    assert_eq!(
        super::velta_karma_weight_smtp(&fake),
        Some(super::VELTA_KARMA_LIGHT)
    );
    let transient = async_smtp::error::Error::Transient(async_smtp::response::Response::new(
        async_smtp::response::Code {
            severity: async_smtp::response::Severity::TransientNegativeCompletion,
            category: async_smtp::response::Category::MailSystem,
            detail: async_smtp::response::Detail::One,
        },
        vec!["4.7.1 try again".to_string()],
    ));
    assert_eq!(
        super::velta_karma_weight_smtp(&transient),
        Some(super::VELTA_KARMA_LIGHT)
    );
    assert_eq!(
        super::velta_karma_weight_connect(&anyhow::Error::from(std::io::Error::new(
            std::io::ErrorKind::ConnectionReset,
            "reset",
        ))),
        None
    );
    assert_eq!(
        super::velta_karma_weight_connect(&anyhow::Error::from(std::io::Error::new(
            std::io::ErrorKind::ConnectionRefused,
            "connection refused",
        ))),
        Some(super::VELTA_KARMA_HEAVY)
    );
    assert_eq!(
        super::velta_karma_weight_connect(&anyhow::format_err!("connection timed out")),
        Some(super::VELTA_KARMA_MED)
    );
    Ok(())
}

""",
    ),
    dict(
        id="#393 karma gate and dns test (smtp_tests.rs)",
        file="core/src/smtp/smtp_tests.rs",
        applied="fn test_velta_relay_karma_needs_two_live_relays()",
        anchor="""async fn sorted_transport_ids(t: &TestContext) -> Result<Vec<u32>> {
""",
        where="before",
        text="""/// Velta #393: one live relay stores nothing, not even the salt. Two live
/// relays do. A name that does not resolve weighs like a timeout.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_relay_karma_needs_two_live_relays() -> Result<()> {
    let mut tcm = TestContextManager::new();
    let t = &tcm.unconfigured().await;
    transport::add_pseudo_transport(t, "foo@example.net").await?;
    let [(id_foo, _)] = super::sorted_transports(t).await?[..] else {
        panic!("one transport");
    };
    super::velta_karma_note(t, id_foo, super::VELTA_KARMA_OK).await?;
    assert!(!t.sql.table_exists("velta_smtp_karma").await?);
    assert!(
        t.get_ui_config(super::VELTA_KARMA_SALT_KEY)
            .await?
            .is_none()
    );
    assert!(t.get_ui_config(super::VELTA_KARMA_KEY).await?.is_none());

    // A second relay that is paused leaves one relay to send: still nothing.
    transport::add_pseudo_transport(t, "bar@example.net").await?;
    crate::transport::velta_set_transport_enabled(t, "bar@example.net", false).await?;
    super::velta_karma_note(t, id_foo, super::VELTA_KARMA_OK).await?;
    assert!(!t.sql.table_exists("velta_smtp_karma").await?);

    // Two live relays: the first note makes the table, the salt and the score.
    crate::transport::velta_set_transport_enabled(t, "bar@example.net", true).await?;
    super::velta_karma_note(t, id_foo, super::VELTA_KARMA_OK).await?;
    assert!(t.sql.table_exists("velta_smtp_karma").await?);
    assert_eq!(
        t.get_ui_config(super::VELTA_KARMA_SALT_KEY)
            .await?
            .map(|salt| salt.len()),
        Some(64)
    );
    assert!(
        t.get_ui_config(super::VELTA_KARMA_KEY)
            .await?
            .unwrap_or_default()
            .contains("foo@example.net")
    );

    // A name that does not resolve weighs like a timeout. A plain drop
    // still weighs nothing.
    let dns = anyhow::anyhow!(
        "SMTP connection failure: Could not find DNS resolutions for relay.example:465. \\
         Check server hostname and your network"
    );
    assert_eq!(
        super::velta_karma_weight_connect(&dns),
        Some(super::VELTA_KARMA_MED)
    );
    let reset = anyhow::Error::from(std::io::Error::new(
        std::io::ErrorKind::ConnectionReset,
        "reset",
    ));
    assert_eq!(super::velta_karma_weight_connect(&reset), None);
    Ok(())
}

""",
    ),
    dict(
        id="#391 sent-via params (param.rs)",
        file="core/src/param.rs",
        applied="VeltaSmtpVia = b'Z'",
        anchor="""    /// For (pre-)Message: File byte size of Post-Message attachment
    PostMessageFileBytes = b'9',
}
""",
        where="replace",
        text="""    /// For (pre-)Message: File byte size of Post-Message attachment
    PostMessageFileBytes = b'9',

    /// Velta patch (#391): relay address that sent this message, or last tried.
    VeltaSmtpVia = b'Z',

    /// Velta patch (#391): last SMTP reply, shown when the retry limit is hit.
    VeltaSmtpErr = b'%',
}
""",
    ),
    dict(
        id="#391 sent-via readers (message.rs)",
        file="core/src/message.rs",
        applied="fn velta_smtp_via(&self)",
        anchor="""    pub fn is_from_velta(&self) -> bool {
        self.param.get_bool(Param::VeltaClient).unwrap_or_default()
    }
""",
        where="after",
        text="""
    /// Velta patch (#391): relay address that sent this message, or last tried.
    pub fn velta_smtp_via(&self) -> Option<String> {
        self.param.get(Param::VeltaSmtpVia).map(str::to_string)
    }

    /// Velta patch (#391): last SMTP reply stored for the retry-limit failure.
    pub fn velta_smtp_err(&self) -> Option<String> {
        self.param.get(Param::VeltaSmtpErr).map(str::to_string)
    }
""",
    ),
    dict(
        id="#391 sent-via field (jsonrpc message.rs)",
        file="core/deltachat-jsonrpc/src/api/types/message.rs",
        applied="sent_via: Option<String>",
        anchor="""    /// An error text, if there is one.
    error: Option<String>,
""",
        where="after",
        text="""
    /// Velta patch (#391): relay address that sent this message, or last tried.
    sent_via: Option<String>,
""",
    ),
    dict(
        id="#391 sent-via fill (jsonrpc message.rs)",
        file="core/deltachat-jsonrpc/src/api/types/message.rs",
        applied="sent_via: message.velta_smtp_via()",
        anchor="""            error: message.error(),
""",
        where="after",
        text="""
            sent_via: message.velta_smtp_via(),
""",
    ),
    dict(
        id="#391 skip set (smtp.rs)",
        file="core/src/smtp.rs",
        applied="velta_skip: std::collections::BTreeSet<u32>",
        anchor="""    /// `VELTA_PIN_BACKOFF` is tried second, not first.
    pub(crate) velta_connect_failed: std::collections::BTreeMap<u32, tools::Time>,
""",
        where="replace",
        text="""    /// `VELTA_PIN_BACKOFF` is tried last, not first.
    pub(crate) velta_connect_failed: std::collections::BTreeMap<u32, tools::Time>,

    /// Velta patch (#391): transports already tried for the message in
    /// flight. `connect_configured` skips them so a rejection rotates now.
    pub(crate) velta_skip: std::collections::BTreeSet<u32>,

    /// Transport `smtp_send` just used. Survives `disconnect`.
    pub(crate) velta_last_id: Option<u32>,

    /// Velta patch (#391): how the last send attempt asked to be retried.
    /// `None` when it was not a reply the rotation classifies.
    pub(crate) velta_attempt: Option<VeltaAttempt>,

    /// Relays `connect_configured` dialed on its last call. Zero when every
    /// candidate was already tried or skipped.
    pub(crate) velta_connect_attempts: u32,
""",
    ),
    dict(
        id="#391 pin last (smtp.rs)",
        file="core/src/smtp.rs",
        applied="or to the end, after every other relay",
        anchor="""/// Velta patch (#11): moves the pinned transport to the front of upstream's
/// order — or to second place, behind the most recently successful
/// transport, while it is backing off.
fn velta_pin_first(
    transports: &mut Vec<(u32, ConfiguredLoginParam)>,
    pin: Option<u32>,
    connect_failed: &std::collections::BTreeMap<u32, tools::Time>,
) {
    let Some(pin) = pin else { return };
    let Some(pos) = transports.iter().position(|(id, _)| *id == pin) else {
        return;
    };
    let entry = transports.remove(pos);
    let at = if velta_pin_backed_off(connect_failed, pin) {
        transports.len().min(1)
    } else {
        0
    };
    transports.insert(at, entry);
}
""",
        where="replace",
        text="""/// Velta patch (#11, #391): moves the pinned transport to the front of
/// upstream's order — or to the end, after every other relay, while it is
/// backing off. Strict pin never reaches here with other candidates.
fn velta_pin_first(
    transports: &mut Vec<(u32, ConfiguredLoginParam)>,
    pin: Option<u32>,
    connect_failed: &std::collections::BTreeMap<u32, tools::Time>,
) {
    let Some(pin) = pin else { return };
    let Some(pos) = transports.iter().position(|(id, _)| *id == pin) else {
        return;
    };
    let entry = transports.remove(pos);
    let at = if velta_pin_backed_off(connect_failed, pin) {
        transports.len()
    } else {
        0
    };
    transports.insert(at, entry);
}
""",
    ),
    dict(
        id="#391 failover helpers (smtp.rs)",
        file="core/src/smtp.rs",
        applied="fn velta_smtp_recipient(",
        anchor="""/// Velta patch (#11, #391): moves the pinned transport to the front of
""",
        where="before",
        text="""pub(crate) const VELTA_SMTP_LAST_ERROR_KEY: &str = "ui.velta.smtp_last_error";

/// 5.1.x / 5.2.x name the recipient. Other 5xx is the relay.
fn velta_smtp_recipient(response: &async_smtp::response::Response) -> bool {
    matches!(
        response.first_word(),
        Some(word) if word.starts_with("5.1.") || word.starts_with("5.2.")
    )
}

/// Velta #391: how a permanent reply sorts for the rotation.
#[derive(Debug, PartialEq, Eq)]
enum VeltaRejection {
    /// 5.1.x / 5.2.x names the recipient: the message fails.
    Recipient,
    /// 5.5.0 is a fake permanent: retry, on the same relay order.
    Retry,
    /// About the relay: try the next one in this burst.
    Rotate,
}

fn velta_rejection(
    response: &async_smtp::response::Response,
    maybe_transient: bool,
) -> VeltaRejection {
    if velta_smtp_recipient(response) {
        VeltaRejection::Recipient
    } else if maybe_transient {
        VeltaRejection::Retry
    } else {
        VeltaRejection::Rotate
    }
}

/// Velta #391: how the last send attempt asked to be retried.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum VeltaAttempt {
    /// A permanent reply that is about the relay.
    PermanentRelay,
    /// A transient reply, a dropped connection, or the fake-permanent 5.5.0.
    Other,
}

/// Velta #391: what one wake tried, for the decision it makes when a
/// rotation runs out of relays.
#[derive(Debug)]
struct VeltaRotation {
    /// Every attempt of this wake was a permanent reply about the relay.
    only_permanent: bool,
    last_reply: Option<String>,
}

impl VeltaRotation {
    fn new() -> Self {
        Self {
            only_permanent: true,
            last_reply: None,
        }
    }

    fn note(&mut self, attempt: Option<VeltaAttempt>, error: Option<&str>) {
        match attempt {
            Some(VeltaAttempt::PermanentRelay) => self.last_reply = error.map(str::to_string),
            _ => self.only_permanent = false,
        }
    }

    /// The failure for a wake whose every relay was tried, or `None` to keep
    /// the message queued. Upstream fails a permanent error on the first
    /// reply; waiting out the retry limit instead only postponed that failure
    /// by up to half an hour, most visibly on a single-relay account.
    fn failure(&self) -> Option<Error> {
        if !self.only_permanent {
            return None;
        }
        self.last_reply
            .as_deref()
            .map(|reply| format_err!("Permanent SMTP error: {reply}"))
    }
}

async fn velta_relay_error_note(context: &Context, addr: &str, err: Option<&str>) {
    let key = addr.trim().to_lowercase();
    if key.is_empty() {
        return;
    }
    let prev = context
        .get_ui_config(VELTA_SMTP_LAST_ERROR_KEY)
        .await
        .ok()
        .flatten()
        .unwrap_or_default();
    let mut map: serde_json::Map<String, serde_json::Value> =
        serde_json::from_str(&prev).unwrap_or_default();
    match err.map(str::trim).filter(|text| !text.is_empty()) {
        Some(text) => {
            map.insert(
                key,
                serde_json::Value::String(text.chars().take(300).collect()),
            );
        }
        None => {
            map.remove(&key);
        }
    }
    let blob = if map.is_empty() {
        String::new()
    } else {
        serde_json::Value::Object(map).to_string()
    };
    if prev == blob {
        return;
    }
    let value = if blob.is_empty() {
        None
    } else {
        Some(blob.as_str())
    };
    if let Err(err) = context
        .set_ui_config(VELTA_SMTP_LAST_ERROR_KEY, value)
        .await
    {
        warn!(context, "Failed to store the relay error: {err:#}.");
    }
}

async fn velta_stamp_attempt(
    context: &Context,
    msg_id: Option<MsgId>,
    via: &str,
    err: Option<&str>,
) {
    velta_relay_error_note(context, via, err).await;
    let Some(msg_id) = msg_id else {
        return;
    };
    let Ok(mut msg) = Message::load_from_db(context, msg_id).await else {
        return;
    };
    msg.param.set(crate::param::Param::VeltaSmtpVia, via);
    if let Some(text) = err.map(str::trim).filter(|text| !text.is_empty()) {
        // Bounded like the per-relay note: the reply is remote text that the
        // clients show on the bubble.
        msg.param.set(
            crate::param::Param::VeltaSmtpErr,
            text.chars().take(300).collect::<String>(),
        );
    }
    if let Err(err) = msg.update_param(context).await {
        warn!(
            context,
            "Failed to stamp the SMTP attempt on {msg_id}: {err:#}."
        );
    }
}

/// Velta #391: fails the message for the rejection the rotation below turns
/// into a `Failure`. `smtp_send` does this for its own `Failure` results
/// only, and the queue entry goes away whatever returns one.
async fn velta_fail_queued_msg(context: &Context, msg_id: MsgId, err: &Error) {
    match Message::load_from_db(context, msg_id).await {
        Ok(mut msg) => {
            if let Err(err) = message::set_msg_failed(context, &mut msg, &err.to_string()).await {
                error!(context, "Failed to mark {msg_id} as failed: {err:#}.");
            }
        }
        Err(err) => {
            error!(
                context,
                "Failed to load {msg_id} to mark it as failed: {err:#}."
            );
        }
    }
}

/// On a relay-class rejection, connect the next transport and send this
/// chunk again before the 30s idle. A recipient 5.1/5.2 still fails the
/// message. Strict pin has one candidate, so it is tried once.
///
/// Velta patch (#391): when nothing is left to dial, a wake whose every
/// attempt was rejected for good fails the message with the last reply, as
/// upstream did on the first one. A relay that merely could not be reached
/// keeps the message queued for the next wake.
async fn velta_send_trying_relays(
    context: &Context,
    recipients: &[async_smtp::EmailAddress],
    message: &str,
    smtp: &mut Smtp,
    msg_id: MsgId,
) -> SendResult {
    let mut rotation = VeltaRotation::new();
    loop {
        let status = smtp_send(context, recipients, message, smtp, Some(msg_id)).await;
        if !matches!(status, SendResult::Retry) {
            return status;
        }
        rotation.note(smtp.velta_attempt.take(), smtp.last_send_error.as_deref());
        if let Some(id) = smtp.velta_last_id.take() {
            smtp.velta_skip.insert(id);
        }
        if smtp.connect_configured(context).await.is_err() {
            // The reply that caused the rotation stays the last send error:
            // the connectivity status and the bubble show that one.
            if smtp.velta_connect_attempts == 0
                && let Some(err) = rotation.failure()
            {
                velta_fail_queued_msg(context, msg_id, &err).await;
                return SendResult::Failure(err);
            }
            return SendResult::Retry;
        }
    }
}

""",
    ),
    dict(
        id="#391 skip tried relays (smtp.rs)",
        file="core/src/smtp.rs",
        applied="velta_skip.contains(&transport_id)",
        anchor="""        for (transport_id, lp) in transports {
            info!(context, "Trying to connect to transport {transport_id}.");
""",
        where="replace",
        text="""        self.velta_connect_attempts = 0;
        for (transport_id, lp) in transports {
            if self.velta_skip.contains(&transport_id) {
                continue;
            }
            self.velta_connect_attempts = self.velta_connect_attempts.saturating_add(1);
            info!(context, "Trying to connect to transport {transport_id}.");
""",
    ),
    dict(
        id=r"""#1181 cargo-deny scheduled and velta triggers (deny.yml)""",
        file=r"""core/.github/workflows/deny.yml""",
        applied=r"""      - '.github/workflows/deny.yml'
""",
        anchor=r"""on:
  pull_request:
    paths:
      - '**/Cargo.toml'
      - '**/Cargo.lock'
      - 'deny.toml'
  push:
    branches:
      - main

permissions: {}""",
        where='replace',
        text=r"""on:
  pull_request:
    paths:
      - '**/Cargo.toml'
      - '**/Cargo.lock'
      - 'deny.toml'
      - '.github/workflows/deny.yml'
  push:
    branches:
      - velta
  schedule:
    - cron: '37 5 * * *'
  workflow_dispatch:

permissions:
  contents: read""",
    ),

    dict(
        id=r"""#1181 reviewed Iroh advisory exception notes (deny.toml)""",
        file=r"""core/deny.toml""",
        applied=r"""    # Iroh transitive exceptions, reviewed 2027-01-01 with cargo-deny 0.22.2.
""",
        anchor=r"""    # rustls-webpki v0.102.8
    # We cannot upgrade to >=0.103.10 because
    # it is a transitive dependency of iroh 0.35.0
    # which depends on ^0.102.
    # <https://rustsec.org/advisories/RUSTSEC-2026-0049>
    # <https://rustsec.org/advisories/RUSTSEC-2026-0098>
    # <https://rustsec.org/advisories/RUSTSEC-2026-0099>
    # <https://rustsec.org/advisories/RUSTSEC-2026-0382>
    "RUSTSEC-2026-0049",
    "RUSTSEC-2026-0098",
    "RUSTSEC-2026-0099",
    "RUSTSEC-2026-0382",

    # Panic in CRL signature checks.
    # We do not check CRL and cannot update rustls-webpki 0.102.8 
    # which is a dependency of iroh 0.35.0.
    # <https://rustsec.org/advisories/RUSTSEC-2026-0104>
    "RUSTSEC-2026-0104",

    # hickory-proto 0.25.2 unbounded loop in DNSSEC code.
    # Dependency of iroh 0.35.0, cannot be updated as of 2026-05-02.
    # <https://rustsec.org/advisories/RUSTSEC-2026-0118>
    "RUSTSEC-2026-0118",

    # hickory-proto 0.25.2 quadratic complexity issue.
    # Dependency of iroh 0.35.0, cannot be updated as of 2026-05-02.
    # <https://rustsec.org/advisories/RUSTSEC-2026-0119>
    "RUSTSEC-2026-0119",

    # hickory-proto 0.25.2 panics in SVCB and HTTPS record parsing.
    # <https://rustsec.org/advisories/RUSTSEC-2026-0487>
    # <https://rustsec.org/advisories/RUSTSEC-2026-0489>
    "RUSTSEC-2026-0487",
    "RUSTSEC-2026-0489",

    # hickory-proto 0.25.2 incorrect DNSSEC validation
    # <https://rustsec.org/advisories/RUSTSEC-2026-0504>
    # <https://rustsec.org/advisories/RUSTSEC-2026-0505>
    # <https://rustsec.org/advisories/RUSTSEC-2026-0511> (NSEC)
    # <https://rustsec.org/advisories/RUSTSEC-2026-0512>
    # <https://rustsec.org/advisories/RUSTSEC-2026-0514>
    # <https://rustsec.org/advisories/RUSTSEC-2026-0530>
    # <https://rustsec.org/advisories/RUSTSEC-2026-0531>
    # <https://rustsec.org/advisories/RUSTSEC-2026-0532> (NSEC3)
    # <https://rustsec.org/advisories/RUSTSEC-2026-0549>
    # <https://rustsec.org/advisories/RUSTSEC-2026-0550>
    # <https://rustsec.org/advisories/RUSTSEC-2026-0551>
    "RUSTSEC-2026-0504",
    "RUSTSEC-2026-0505",
    "RUSTSEC-2026-0511",
    "RUSTSEC-2026-0512",
    "RUSTSEC-2026-0514",
    "RUSTSEC-2026-0530",
    "RUSTSEC-2026-0531",
    "RUSTSEC-2026-0532",
    "RUSTSEC-2026-0549",
    "RUSTSEC-2026-0550",
    "RUSTSEC-2026-0551",

    # hickory-proto 0.25.2 panic (assertion failure) in zone file parser.
    # <https://rustsec.org/advisories/RUSTSEC-2026-0490>
    "RUSTSEC-2026-0490",

    # hickory-proto 0.25.2 "memory amplification",
    # passing record number from DNS message to Vec::with_capacity()
    # <https://rustsec.org/advisories/RUSTSEC-2026-0491>
    "RUSTSEC-2026-0491",""",
        where='replace',
        text=r"""    # Iroh transitive exceptions, reviewed 2027-01-01 with cargo-deny 0.22.2.
    # Re-review on every iroh / iroh-relay / hickory / rustls-webpki update.
    # cargo-deny 0.22 error[patched] (fails under -Dwarnings) already breaks CI
    # once a fix becomes available within a dependency's semver range.

    # rustls-webpki 0.102.8: iroh 0.35.0 and iroh-relay 0.35.0 pin ^0.102.
    # 0049/0098/0099/0382 fixed only in >=0.103.10 / >=0.103.12 / >=0.103.16
    # (no 0.102.x releases). rustls 0.23 uses a separate webpki 0.103.16 which
    # is already patched. Drop once iroh moves to webpki >=0.103.16 (or 0.102 backport).
    # <https://rustsec.org/advisories/RUSTSEC-2026-0049>
    # <https://rustsec.org/advisories/RUSTSEC-2026-0098>
    # <https://rustsec.org/advisories/RUSTSEC-2026-0099>
    # <https://rustsec.org/advisories/RUSTSEC-2026-0382>
    "RUSTSEC-2026-0049",
    "RUSTSEC-2026-0098",
    "RUSTSEC-2026-0099",
    "RUSTSEC-2026-0382",

    # Panic in CRL parsing, fixed only in >=0.103.13 (iroh pins ^0.102).
    # We also do not check or parse CRLs. Review on iroh or webpki update.
    # <https://rustsec.org/advisories/RUSTSEC-2026-0104>
    "RUSTSEC-2026-0104",

    # hickory-proto / hickory-resolver 0.25.2: iroh 0.35.0 and iroh-relay 0.35.0
    # depend on hickory-resolver ^0.25.1 (native targets only). None of the 17
    # hickory advisories below has a 0.25.x fix; all are fixed or unaffected in
    # >=0.26.2. Drop the hickory group once iroh uses hickory-resolver >=0.26.2.

    # 0118: NSEC3 closest-encloser loop (patched list empty; unaffected >=0.26.0-beta.1).
    # In DnssecDnsHandle and needs dnssec-ring/dnssec-aws-lc-rs (not enabled).
    # <https://rustsec.org/advisories/RUSTSEC-2026-0118>
    "RUSTSEC-2026-0118",

    # 0119: O(n^2) name compression during message encoding (>=0.26.1), CPU DoS.
    # <https://rustsec.org/advisories/RUSTSEC-2026-0119>
    "RUSTSEC-2026-0119",

    # 0487/0489: SVCB/HTTPS text (zone-file) parser panics (>=0.26.2).
    # Resolver wire lookups do not use the zone-file text parser.
    # <https://rustsec.org/advisories/RUSTSEC-2026-0487>
    # <https://rustsec.org/advisories/RUSTSEC-2026-0489>
    "RUSTSEC-2026-0487",
    "RUSTSEC-2026-0489",

    # DNSSEC validation bugs in hickory-proto (all below except 0514, which is
    # hickory-resolver lookup). 0514 fix >=0.26.2; others unaffected >=0.26.0-beta.1.
    # Review 2027-01-01: cargo tree -e features shows hickory-proto built with only
    # std/tokio/futures-io (no dnssec-ring or dnssec-aws-lc-rs), so these validators
    # are unreachable in iroh builds today. Keep until hickory >=0.26.2 so enabling
    # DNSSEC features later cannot silently ship these bugs.
    # <https://rustsec.org/advisories/RUSTSEC-2026-0504>
    # <https://rustsec.org/advisories/RUSTSEC-2026-0505>
    # <https://rustsec.org/advisories/RUSTSEC-2026-0511>
    # <https://rustsec.org/advisories/RUSTSEC-2026-0512>
    # <https://rustsec.org/advisories/RUSTSEC-2026-0514>
    # <https://rustsec.org/advisories/RUSTSEC-2026-0530>
    # <https://rustsec.org/advisories/RUSTSEC-2026-0531>
    # <https://rustsec.org/advisories/RUSTSEC-2026-0532>
    # <https://rustsec.org/advisories/RUSTSEC-2026-0549>
    # <https://rustsec.org/advisories/RUSTSEC-2026-0550>
    # <https://rustsec.org/advisories/RUSTSEC-2026-0551>
    "RUSTSEC-2026-0504",
    "RUSTSEC-2026-0505",
    "RUSTSEC-2026-0511",
    "RUSTSEC-2026-0512",
    "RUSTSEC-2026-0514",
    "RUSTSEC-2026-0530",
    "RUSTSEC-2026-0531",
    "RUSTSEC-2026-0532",
    "RUSTSEC-2026-0549",
    "RUSTSEC-2026-0550",
    "RUSTSEC-2026-0551",

    # 0490: zone-file lexer token >=4096 chars assert panic (>=0.26.2). Zone parser only.
    # <https://rustsec.org/advisories/RUSTSEC-2026-0490>
    "RUSTSEC-2026-0490",

    # 0491: Vec::with_capacity from DNS header counts on decode (>=0.26.2).
    # Wire-reachable memory amplification from a small DNS packet; prioritize iroh bump.
    # <https://rustsec.org/advisories/RUSTSEC-2026-0491>
    "RUSTSEC-2026-0491",""",
    ),

    dict(
        id="#391 clear relay error on connect (smtp.rs)",
        file="core/src/smtp.rs",
        applied="velta_relay_error_note(context, &lp.addr, None)",
        anchor="""                    self.velta_connect_streak.remove(&transport_id);
                    return Ok(());
""",
        where="replace",
        text="""                    self.velta_connect_streak.remove(&transport_id);
                    velta_relay_error_note(context, &lp.addr, None).await;
                    return Ok(());
""",
    ),
    dict(
        id="#391 note relay error on connect (smtp.rs)",
        file="core/src/smtp.rs",
        applied="velta_relay_error_note(context, &lp.addr, Some",
        anchor="""                        "Failed to connect to SMTP transport {transport_id}: {err:#}."
                    );
                    // Velta patch (#391): a connect-dead relay must stay
""",
        where="replace",
        text="""                        "Failed to connect to SMTP transport {transport_id}: {err:#}."
                    );
                    velta_relay_error_note(context, &lp.addr, Some(&format!("{err:#}"))).await;
                    // Velta patch (#391): a connect-dead relay must stay
""",
    ),
    dict(
        id="#391 remember the transport (smtp.rs)",
        file="core/src/smtp.rs",
        applied="smtp.velta_last_id = Some(transport_id)",
        anchor="""    let transport_id = connection.transport_id;
""",
        where="replace",
        text="""    let transport_id = connection.transport_id;
    let via_addr = connection.from.to_string();
    smtp.velta_last_id = Some(transport_id);
""",
    ),
    dict(
        id="#391 classify each attempt (smtp.rs)",
        file="core/src/smtp.rs",
        applied="smtp.velta_attempt = None;",
        anchor="""    if recipients.is_empty() {
        return SendResult::Success;
    }
    if std::env::var(crate::DCC_MIME_DEBUG).is_ok() {
""",
        where="replace",
        text="""    if recipients.is_empty() {
        return SendResult::Success;
    }
    // Velta patch (#391): each attempt says how it asked to be retried.
    smtp.velta_attempt = None;
    if std::env::var(crate::DCC_MIME_DEBUG).is_ok() {
""",
    ),
    dict(
        id="#391 relay-class 5xx rotates (smtp.rs)",
        file="core/src/smtp.rs",
        applied="let rejection = velta_rejection(response, maybe_transient);",
        anchor="""                    if maybe_transient {
                        info!(
                            context,
                            "Permanent error that is likely to actually be transient, postponing retry for later."
                        );
                        SendResult::Retry
                    } else {
                        info!(context, "Permanent error, message sending failed.");
                        // If we do not retry, add an info message to the chat.
                        // Yandex error "554 5.7.1 [2] Message rejected under suspicion of SPAM; https://ya.cc/..."
                        // should definitely go here, because user has to open the link to
                        // resume message sending.
                        SendResult::Failure(format_err!("Permanent SMTP error: {err}"))
                    }
""",
        where="replace",
        text="""                    let rejection = velta_rejection(response, maybe_transient);
                    // Velta patch (#391): 5.1/5.2 names the recipient, so the
                    // message fails here. Any other 5xx, including 5.5.0 and
                    // 5.7.1, is the relay: try the next one in this burst.
                    // The reply is stored and shown if retries run out.
                    match rejection {
                        VeltaRejection::Recipient => {
                            info!(context, "Permanent error, message sending failed.");
                            SendResult::Failure(format_err!("Permanent SMTP error: {err}"))
                        }
                        rejection => {
                            info!(
                                context,
                                "Relay-class permanent error, trying the next relay."
                            );
                            smtp.velta_attempt = Some(match rejection {
                                VeltaRejection::Rotate => VeltaAttempt::PermanentRelay,
                                _ => VeltaAttempt::Other,
                            });
                            SendResult::Retry
                        }
                    }
""",
    ),
    dict(
        id="#391 stamp the attempt (smtp.rs)",
        file="core/src/smtp.rs",
        applied="velta_stamp_attempt(context, msg_id",
        anchor="""    if let SendResult::Failure(err) = &status
""",
        where="before",
        text="""    velta_stamp_attempt(context, msg_id, &via_addr, smtp.last_send_error.as_deref()).await;

""",
    ),
    dict(
        id="#391 one pass per wake (smtp.rs)",
        file="core/src/smtp.rs",
        applied="smtp.velta_skip.clear()",
        anchor="""pub(crate) async fn send_msg_to_smtp(context: &Context, smtp: &mut Smtp, rowid: i64) -> Result<()> {
    if let Err(err) = smtp
""",
        where="replace",
        text="""pub(crate) async fn send_msg_to_smtp(context: &Context, smtp: &mut Smtp, rowid: i64) -> Result<()> {
    // Velta patch (#391): a new wake may try every relay again. Inside one
    // wake, velta_skip stops a rejected relay from being dialed twice.
    smtp.velta_skip.clear();
    if let Err(err) = smtp
""",
    ),
    dict(
        id="#391 keep the last SMTP reply (smtp.rs)",
        file="core/src/smtp.rs",
        applied="velta_smtp_err()",
        anchor="""            message::set_msg_failed(context, &mut msg, "Number of retries exceeded the limit.")
                .await?;
""",
        where="replace",
        text="""            let text = msg
                .velta_smtp_err()
                .filter(|text| !text.is_empty())
                .unwrap_or_else(|| "Number of retries exceeded the limit.".to_string());
            message::set_msg_failed(context, &mut msg, &text).await?;
""",
    ),
    dict(
        id="#391 rotate before the 30s idle (smtp.rs)",
        file="core/src/smtp.rs",
        applied="velta_send_trying_relays(context, chunk,",
        anchor="""        let status = smtp_send(context, chunk, body.as_str(), smtp, Some(msg_id)).await;
""",
        where="replace",
        text="""        let status = velta_send_trying_relays(context, chunk, body.as_str(), smtp, msg_id).await;
""",
    ),
    dict(
        id="#391 pin last test (smtp_tests.rs)",
        file="core/src/smtp/smtp_tests.rs",
        applied="after every other relay, not second",
        anchor="""    // Just failed: behind the most recently successful transport.
    failed.insert(id_bar, crate::tools::Time::now());
    assert!(super::velta_pin_backed_off(&failed, id_bar));
    assert_eq!(order(Some(id_bar), &failed), [id_baz, id_bar, id_foo]);
""",
        where="replace",
        text="""    // Just failed: after every other relay, not second.
    failed.insert(id_bar, crate::tools::Time::now());
    assert!(super::velta_pin_backed_off(&failed, id_bar));
    assert_eq!(order(Some(id_bar), &failed), [id_baz, id_foo, id_bar]);
    failed.insert(id_foo, crate::tools::Time::now());
    assert_eq!(order(Some(id_foo), &failed), [id_baz, id_bar, id_foo]);
""",
    ),
    dict(
        id="#391 pin last after send failure (smtp_tests.rs)",
        file="core/src/smtp/smtp_tests.rs",
        applied="backs the pin off -> the other relays go first",
        anchor="""    // backs the pin off -> fallback (most recently successful) goes first.
    super::record_failure(t, id_bar).await?;
    let mut failed = std::collections::BTreeMap::new();
    super::velta_note_send_failure(&mut failed, id_bar);
    assert_eq!(
        order(super::upstream_sorted_transports(t).await?, &failed),
        [id_baz, id_bar, id_foo]
    );
""",
        where="replace",
        text="""    // backs the pin off -> the other relays go first, the pin last.
    super::record_failure(t, id_bar).await?;
    let mut failed = std::collections::BTreeMap::new();
    super::velta_note_send_failure(&mut failed, id_bar);
    assert_eq!(
        order(super::upstream_sorted_transports(t).await?, &failed),
        [id_baz, id_foo, id_bar]
    );
""",
    ),
    dict(
        id="#391 seeded pin is last (smtp_tests.rs)",
        file="core/src/smtp/smtp_tests.rs",
        applied="the seeded pin is last",
        anchor="""    super::velta_seed_send_failure(t, pin, &mut fresh).await?;
    assert!(super::velta_pin_backed_off(&fresh, id_bar));
    assert_eq!(
        order(super::upstream_sorted_transports(t).await?, &fresh),
        [id_baz, id_bar, id_foo]
    );
""",
        where="replace",
        text="""    super::velta_seed_send_failure(t, pin, &mut fresh).await?;
    assert!(super::velta_pin_backed_off(&fresh, id_bar));
    // the seeded pin is last
    assert_eq!(
        order(super::upstream_sorted_transports(t).await?, &fresh),
        [id_baz, id_foo, id_bar]
    );
""",
    ),
    dict(
        id="#391 recipient 5xx does not rotate (smtp_tests.rs)",
        file="core/src/smtp/smtp_tests.rs",
        applied="fn test_velta_smtp_recipient_does_not_rotate()",
        anchor="""async fn rows(t: &TestContext, table: &str, id: u32) -> Result<usize> {
""",
        where="before",
        text="""fn velta_reply(word: &str) -> async_smtp::response::Response {
    async_smtp::response::Response::new(
        async_smtp::response::Code {
            severity: async_smtp::response::Severity::PermanentNegativeCompletion,
            category: async_smtp::response::Category::MailSystem,
            detail: async_smtp::response::Detail::One,
        },
        vec![word.to_string()],
    )
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_smtp_recipient_does_not_rotate() -> Result<()> {
    assert!(super::velta_smtp_recipient(&velta_reply(
        "5.1.1 user unknown"
    )));
    assert!(super::velta_smtp_recipient(&velta_reply(
        "5.2.2 mailbox full"
    )));
    assert!(!super::velta_smtp_recipient(&velta_reply("5.7.1 rejected")));
    assert!(!super::velta_smtp_recipient(&velta_reply(
        "5.5.0 Service unavailable"
    )));
    let mut params = crate::param::Params::new();
    params.set(crate::param::Param::VeltaSmtpVia, "bar@example.net");
    params.set(crate::param::Param::VeltaSmtpErr, "550 5.7.1 no");
    let parsed: crate::param::Params = params.to_string().parse()?;
    assert_eq!(
        parsed.get(crate::param::Param::VeltaSmtpVia),
        Some("bar@example.net")
    );
    assert_eq!(
        parsed.get(crate::param::Param::VeltaSmtpErr),
        Some("550 5.7.1 no")
    );
    Ok(())
}

""",
    ),
    dict(
        id="#394 bind param (param.rs)",
        file="core/src/param.rs",
        applied="VeltaSmtpBind = b'!'",
        anchor="""    /// Velta patch (#391): last SMTP reply, shown when the retry limit is hit.
    VeltaSmtpErr = b'%',
}
""",
        where="replace",
        text="""    /// Velta patch (#391): last SMTP reply, shown when the retry limit is hit.
    VeltaSmtpErr = b'%',

    /// Velta patch (#394): relay address this message must be sent through.
    /// Cleared when that send is over, sent or failed for good; a plain
    /// retry drops it. Unset means the normal pin order.
    VeltaSmtpBind = b'!',
}
""",
    ),
    dict(
        id="#394 bind reader (message.rs)",
        file="core/src/message.rs",
        applied="fn velta_smtp_bind(",
        anchor="""        self.param.get(Param::VeltaSmtpErr).map(str::to_string)
    }

""",
        where="after",
        text="""    /// Velta patch (#394): relay address this send is bound to.
    pub fn velta_smtp_bind(&self) -> Option<String> {
        self.param.get(Param::VeltaSmtpBind).map(str::to_string)
    }

""",
    ),
    dict(
        id="#394 resend wrapper (chat.rs)",
        file="core/src/chat.rs",
        applied="fn resend_msg_via(",
        anchor="""pub async fn resend_msgs(context: &Context, msg_ids: &[MsgId]) -> Result<()> {
    resend_msgs_ext(context, msg_ids, None).await
}

""",
        where="after",
        text="""/// Velta patch (#394): resend one own message bound to `addr`. An empty
/// `addr` asks SMTP for the next relay after the one that last failed.
pub async fn resend_msg_via(context: &Context, msg_id: MsgId, addr: &str) -> Result<()> {
    crate::smtp::velta_resend_via(context, msg_id, addr).await
}

""",
    ),
    dict(
        id="#394 plain retry drops the bind (chat.rs)",
        file="core/src/chat.rs",
        applied="crate::smtp::velta_clear_bind(context, *msg_id).await?;",
        anchor="""pub async fn resend_msgs(context: &Context, msg_ids: &[MsgId]) -> Result<()> {
    resend_msgs_ext(context, msg_ids, None).await
}
""",
        where="replace",
        text="""pub async fn resend_msgs(context: &Context, msg_ids: &[MsgId]) -> Result<()> {
    // Velta patch (#394): a plain retry goes back to the normal relay order.
    for msg_id in msg_ids {
        crate::smtp::velta_clear_bind(context, *msg_id).await?;
    }
    resend_msgs_ext(context, msg_ids, None).await
}
""",
    ),
    dict(
        id="#394 resend rpc (api.rs)",
        file="core/deltachat-jsonrpc/src/api.rs",
        applied="fn resend_message_via(",
        anchor="""        chat::resend_msgs(&ctx, &message_ids).await
    }

""",
        where="after",
        text="""    /// Velta #394: resend one message through `addr`. An empty `addr` picks
    /// the next relay in send order, skipping the one that last failed.
    async fn resend_message_via(
        &self,
        account_id: u32,
        message_id: u32,
        addr: String,
    ) -> Result<()> {
        let ctx = self.get_context(account_id).await?;
        chat::resend_msg_via(&ctx, MsgId::new(message_id), &addr).await
    }

""",
    ),
    dict(
        id="#394 only-this-relay field (smtp.rs)",
        file="core/src/smtp.rs",
        applied="velta_only: Option<String>",
        anchor="""    pub(crate) velta_last_id: Option<u32>,

""",
        where="after",
        text="""    /// Velta patch (#394): when set, `connect_configured` dials only this
    /// address, so a retry onto one relay does not rotate away from it.
    pub(crate) velta_only: Option<String>,

""",
    ),
    dict(
        id="#394 dial only the bound relay (smtp.rs)",
        file="core/src/smtp.rs",
        applied="lp.addr.eq_ignore_ascii_case(addr)",
        anchor="""        for (transport_id, lp) in transports {
            if self.velta_skip.contains(&transport_id) {
""",
        where="before",
        text="""        if let Some(addr) = &self.velta_only {
            transports.retain(|(_, lp)| lp.addr.eq_ignore_ascii_case(addr));
        }
""",
    ),
    dict(
        id="#394 bind helpers (smtp.rs)",
        file="core/src/smtp.rs",
        applied="fn velta_send_candidates(",
        anchor="""impl Smtp {
    /// Create a new Smtp instances.
""",
        where="before",
        text="""/// Velta patch (#394): send order for one wake. Paused relays are out.
/// Strict pin keeps only the pin. Pin backoff matches `connect_configured`.
pub(crate) async fn velta_send_candidates(
    context: &Context,
) -> Result<Vec<(u32, ConfiguredLoginParam)>> {
    let disabled = crate::transport::velta_disabled_transports(context).await?;
    let mut transports = upstream_sorted_transports(context).await?;
    transports.retain(|(_, lp)| !disabled.contains(&lp.addr.to_lowercase()));
    let pin = velta_pinned_transport(context).await?;
    let mut failed = std::collections::BTreeMap::new();
    velta_seed_send_failure(context, pin, &mut failed).await?;
    velta_pin_first(&mut transports, pin, &failed);
    let strict = pin.is_some()
        && context
            .get_ui_config(VELTA_SEND_STRICT_KEY)
            .await?
            .is_some_and(|v| v.trim() == "1");
    if strict {
        transports.retain(|(id, _)| Some(*id) == pin);
    }
    Ok(transports)
}

/// Velta patch (#394): the next relay after `failed_addr`, in send order.
/// Strict pin has no other relay. With no failed address, skip the relay a
/// normal retry would use first.
pub(crate) async fn velta_other_relay(
    context: &Context,
    failed_addr: Option<&str>,
) -> Result<String> {
    if context
        .get_ui_config(VELTA_SEND_STRICT_KEY)
        .await?
        .is_some_and(|v| v.trim() == "1")
    {
        bail!("Only the pinned relay can send.");
    }
    let mut transports = velta_send_candidates(context).await?;
    let failed = failed_addr.unwrap_or("").trim().to_lowercase();
    if !failed.is_empty() {
        transports.retain(|(_, lp)| !lp.addr.eq_ignore_ascii_case(&failed));
    } else if transports.len() > 1 {
        transports.remove(0);
    }
    transports
        .first()
        .map(|(_, lp)| lp.addr.clone())
        .context("No other relay is available.")
}

/// Velta patch (#394): re-queue `msg_id` bound to `addr`. An empty `addr`
/// picks [velta_other_relay]. The bind is the transport address, stored on
/// the message until that send is over: it goes when the message is sent and
/// when the send fails for good, and a plain retry drops it.
///
/// A message already in `smtp2` is not queued again. The extra row was sent
/// on the live relay, and that send's success dropped the bind, so the
/// button left the sending relay unchanged. `retries` restarts at 0. The
/// in-flight attempt is aborted and idle is woken, so this row dials the
/// bound relay. The chosen address is also written to
/// `ui.velta.send_transport`, so later messages try that relay first.
pub(crate) async fn velta_resend_via(context: &Context, msg_id: MsgId, addr: &str) -> Result<()> {
    let mut msg = Message::load_from_db(context, msg_id).await?;
    if msg.from_id != ContactId::SELF {
        bail!("can resend only own messages");
    }
    let chosen = if addr.trim().is_empty() {
        velta_other_relay(context, msg.velta_smtp_via().as_deref()).await?
    } else {
        let want = addr.trim();
        if crate::transport::velta_disabled_transports(context)
            .await?
            .contains(&want.to_lowercase())
        {
            bail!("That relay is paused.");
        }
        if context
            .get_ui_config(VELTA_SEND_STRICT_KEY)
            .await?
            .is_some_and(|v| v.trim() == "1")
        {
            bail!("Only the pinned relay can send.");
        }
        velta_send_candidates(context)
            .await?
            .into_iter()
            .find(|(_, lp)| lp.addr.eq_ignore_ascii_case(want))
            .map(|(_, lp)| lp.addr)
            .context("That relay is not available.")?
    };
    // After the checks: a refused retry must not move the pin. `chosen` is
    // the listed address, including when the dialog passed an empty "Next relay".
    context
        .set_ui_config(VELTA_SEND_TRANSPORT_KEY, Some(&chosen))
        .await?;
    msg.param.set(crate::param::Param::VeltaSmtpBind, chosen);
    msg.update_param(context).await?;
    if msg_has_pending_smtp_job(context, msg_id).await? {
        context
            .sql
            .execute("UPDATE smtp2 SET retries=0 WHERE msg_id=?", (msg_id,))
            .await?;
    } else {
        // The plain resend_msgs drops a bind; this one was just set.
        crate::chat::resend_msgs_ext(context, &[msg_id], None).await?;
    }
    context.scheduler.velta_kick_smtp();
    context.scheduler.interrupt_smtp().await;
    Ok(())
}

/// True when the bound relay is gone: the smtp row is dropped and the
/// message is failed. Otherwise `smtp.velta_only` is set for this wake.
async fn velta_prepare_bind(context: &Context, smtp: &mut Smtp, rowid: i64) -> Result<bool> {
    smtp.velta_only = None;
    let Some(msg_id) = context
        .sql
        .query_row_optional("SELECT msg_id FROM smtp2 WHERE id=?", (rowid,), |row| {
            row.get::<_, MsgId>(0)
        })
        .await?
    else {
        return Ok(false);
    };
    let Some(msg) = Message::load_from_db_optional(context, msg_id).await? else {
        return Ok(false);
    };
    let Some(bind) = msg.velta_smtp_bind().filter(|addr| !addr.trim().is_empty()) else {
        return Ok(false);
    };
    let Some((id, _)) = velta_send_candidates(context)
        .await?
        .iter()
        .find(|(_, lp)| lp.addr.eq_ignore_ascii_case(bind.trim()))
        .map(|(id, lp)| (*id, lp.addr.clone()))
    else {
        context
            .sql
            .execute("DELETE FROM smtp2 WHERE id=?", (rowid,))
            .await?;
        if let Some(mut failed) = Message::load_from_db_optional(context, msg_id).await? {
            message::set_msg_failed(context, &mut failed, "That relay is not available.").await?;
        }
        velta_clear_bind(context, msg_id).await?;
        return Ok(true);
    };
    if smtp
        .connection
        .as_ref()
        .is_some_and(|c| c.transport_id != id)
    {
        smtp.disconnect();
    }
    smtp.velta_only = Some(bind.trim().to_lowercase());
    Ok(false)
}

fn velta_release_bind(smtp: &mut Smtp) {
    if smtp.velta_only.take().is_some() {
        smtp.disconnect();
    }
}

/// Velta patch (#394): drops the bind, so a later plain retry uses the
/// normal relay order. Called whenever the bound send is over.
pub(crate) async fn velta_clear_bind(context: &Context, msg_id: MsgId) -> Result<()> {
    let Some(mut msg) = Message::load_from_db_optional(context, msg_id).await? else {
        return Ok(());
    };
    if msg.param.get(crate::param::Param::VeltaSmtpBind).is_some() {
        msg.param.remove(crate::param::Param::VeltaSmtpBind);
        msg.update_param(context).await?;
    }
    Ok(())
}

/// Velta patch (#394): `send_msg_to_smtp` kept a bound row queued because
/// its relay did not connect. The batch goes on; the caller retries after
/// the idle.
#[derive(Debug)]
struct VeltaBoundPending;

impl std::fmt::Display for VeltaBoundPending {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "The relay of this message did not connect")
    }
}

impl std::error::Error for VeltaBoundPending {}

/// Velta patch (#394): the relay of a bound row did not connect. The wake
/// counts toward the retry limit. Until the retries are spent the row stays
/// queued (true). Then the message fails with the connect error and the
/// bind is dropped (false). A row without a bind never gets here: an
/// unbound connect that fails is offline, every relay paused, or every
/// relay down — the budget does not move for it, the scheduler retries and
/// the message goes out on reconnect (#856).
async fn velta_bound_unreachable(context: &Context, rowid: i64, err: Option<&str>) -> Result<bool> {
    let Some(msg_id) = context
        .sql
        .query_row_optional("SELECT msg_id FROM smtp2 WHERE id=?", (rowid,), |row| {
            row.get::<_, MsgId>(0)
        })
        .await?
    else {
        return Ok(false);
    };
    // Not bound any more: nothing here is left to do.
    let Some(addr) = Message::load_from_db_optional(context, msg_id)
        .await?
        .and_then(|msg| msg.velta_smtp_bind())
        .map(|addr| addr.trim().to_string())
        .filter(|addr| !addr.is_empty())
    else {
        return Ok(false);
    };
    let spent = context
        .sql
        .execute(
            "UPDATE smtp2 SET retries=retries+1 WHERE id=? AND retries<6",
            (rowid,),
        )
        .await?
        == 0;
    if !spent {
        info!(
            context,
            "Relay {addr} did not connect for row {rowid}; retried after the idle."
        );
        return Ok(true);
    }
    context
        .sql
        .execute("DELETE FROM smtp2 WHERE id=?", (rowid,))
        .await?;
    // The bubble shows why this relay never took the message.
    velta_stamp_attempt(context, Some(msg_id), &addr, err).await;
    let Some(mut msg) = Message::load_from_db_optional(context, msg_id).await? else {
        return Ok(false);
    };
    let text = msg
        .velta_smtp_err()
        .filter(|text| !text.is_empty())
        .unwrap_or_else(|| "Number of retries exceeded the limit.".to_string());
    message::set_msg_failed(context, &mut msg, &text).await?;
    velta_clear_bind(context, msg_id).await?;
    Ok(false)
}

""",
    ),
    dict(
        id="#394 prepare the bind (smtp.rs)",
        file="core/src/smtp.rs",
        applied="if velta_bound_unreachable(",
        anchor="""    smtp.velta_skip.clear();
    if let Err(err) = smtp
        .connect_configured(context)
        .await
        .context("SMTP connection failure")
    {
        smtp.last_send_error = Some(format!("{err:#}"));
        return Err(err);
    }
""",
        where="replace",
        text="""    smtp.velta_skip.clear();
    if velta_prepare_bind(context, smtp, rowid).await? {
        return Ok(());
    }
    let velta_bound = smtp.velta_only.is_some();
    if let Err(err) = smtp
        .connect_configured(context)
        .await
        .context("SMTP connection failure")
    {
        velta_release_bind(smtp);
        smtp.last_send_error = Some(format!("{err:#}"));
        if velta_bound {
            // Only this row needs that relay. It waits for the next wake like
            // any other retry; the rows behind it are still sent in this one.
            if velta_bound_unreachable(context, rowid, smtp.last_send_error.as_deref()).await? {
                return Err(VeltaBoundPending.into());
            }
            return Ok(());
        }
        // Nothing connected: offline, every relay paused, or every relay
        // down — all one connect error. The budget never moves for a
        // connect that did not happen (#856): the row stays queued, the
        // scheduler retries, the message goes out on reconnect.
        return Err(err);
    }
""",
    ),
    dict(
        id="#394 release bind when the row is gone (smtp.rs)",
        file="core/src/smtp.rs",
        applied="velta_release_bind(smtp);\n        return Ok(());\n    };\n    if retries > 6",
        anchor="""        return Ok(());
    };
    if retries > 6 {
""",
        where="replace",
        text="""        velta_release_bind(smtp);
        return Ok(());
    };
    if retries > 6 {
""",
    ),
    dict(
        id="#394 release bind when retries are spent (smtp.rs)",
        file="core/src/smtp.rs",
        applied="velta_clear_bind(context, msg_id).await?;\n        velta_release_bind(smtp);\n        return Ok(());",
        anchor="""            message::set_msg_failed(context, &mut msg, &text).await?;
        }
        return Ok(());
    }
""",
        where="replace",
        text="""            message::set_msg_failed(context, &mut msg, &text).await?;
        }
        velta_clear_bind(context, msg_id).await?;
        velta_release_bind(smtp);
        return Ok(());
    }
""",
    ),
    dict(
        id="#394 clear the bind after a successful send (smtp.rs)",
        file="core/src/smtp.rs",
        applied="velta_clear_bind(context, msg_id).await?;\n\n            let sent_to_len",
        anchor="""                .execute("DELETE FROM smtp2 WHERE id=?", (rowid,))
                .await?;

            let sent_to_len = sent_to_set.len();
""",
        where="replace",
        text="""                .execute("DELETE FROM smtp2 WHERE id=?", (rowid,))
                .await?;
            velta_clear_bind(context, msg_id).await?;

            let sent_to_len = sent_to_set.len();
""",
    ),
    dict(
        id="#394 release the bind before the next message (smtp.rs)",
        file="core/src/smtp.rs",
        applied="velta_release_bind(smtp);\n    match status",
        anchor="""    match status {
        SendResult::Retry => Err(format_err!("Retry")),
""",
        where="replace",
        text="""    velta_release_bind(smtp);
    match status {
        SendResult::Retry => Err(format_err!("Retry")),
""",
    ),
    dict(
        id="#394 failure drops the bind (smtp.rs)",
        file="core/src/smtp.rs",
        applied="velta_clear_bind(context, msg_id).await?;\n        }\n    };\n\n    velta_release_bind(smtp);",
        anchor="""                .execute("DELETE FROM smtp2 WHERE id=?", (rowid,))
                .await?;
        }
    };

    velta_release_bind(smtp);
""",
        where="replace",
        text="""                .execute("DELETE FROM smtp2 WHERE id=?", (rowid,))
                .await?;
            velta_clear_bind(context, msg_id).await?;
        }
    };

    velta_release_bind(smtp);
""",
    ),
    dict(
        id="#394 bound rows do not stop the batch (smtp.rs)",
        file="core/src/smtp.rs",
        applied="Err(err) if err.is::<VeltaBoundPending>()",
        anchor="""    for rowid in rowids {
        send_msg_to_smtp(context, connection, rowid)
            .await
            .context("Failed to send message")?;
    }
""",
        where="replace",
        text="""    let mut velta_bound_pending = false;
    for rowid in rowids {
        match send_msg_to_smtp(context, connection, rowid).await {
            // Velta patch (#394): a bound row whose relay did not connect
            // waits for the next wake. The rows behind it are still sent.
            Err(err) if err.is::<VeltaBoundPending>() => velta_bound_pending = true,
            res => res.context("Failed to send message")?,
        }
    }
""",
    ),
    dict(
        id="#394 bound rows retry after the batch (smtp.rs)",
        file="core/src/smtp.rs",
        applied="if velta_bound_pending {",
        anchor="""            .context("Failed to send MDNs")?;
    }
    Ok(())
}
""",
        where="replace",
        text="""            .context("Failed to send MDNs")?;
    }
    // Velta patch (#394): the scheduler retries "Retry" after the idle.
    if velta_bound_pending {
        bail!("Retry");
    }
    Ok(())
}
""",
    ),
    dict(
        id="#394 other-relay test (smtp_tests.rs)",
        file="core/src/smtp/smtp_tests.rs",
        applied="fn test_velta_other_relay()",
        anchor="""async fn rows(t: &TestContext, table: &str, id: u32) -> Result<usize> {
""",
        where="before",
        text="""/// Velta #394: the next relay skips the one that failed, paused relays, and
/// refuses when strict pin is on.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_other_relay() -> Result<()> {
    let mut tcm = TestContextManager::new();
    let t = &tcm.unconfigured().await;
    transport::add_pseudo_transport(t, "foo@example.net").await?;
    transport::add_pseudo_transport(t, "bar@example.net").await?;
    transport::add_pseudo_transport(t, "baz@example.net").await?;
    let transports = super::sorted_transports(t).await?;
    let [(id_foo, _), (id_bar, _), (id_baz, _)] = transports[..] else {
        panic!("Unexpected number of transports");
    };
    let _ = id_foo;
    super::record_success(t, id_baz).await?;
    t.set_ui_config(super::VELTA_SEND_TRANSPORT_KEY, Some("bar@example.net"))
        .await?;
    assert_eq!(
        super::velta_other_relay(t, Some("bar@example.net")).await?,
        "baz@example.net"
    );
    t.set_ui_config(super::VELTA_SEND_STRICT_KEY, Some("1"))
        .await?;
    assert!(
        super::velta_other_relay(t, Some("bar@example.net"))
            .await
            .is_err()
    );
    t.set_ui_config(super::VELTA_SEND_STRICT_KEY, None).await?;
    crate::transport::velta_set_transport_enabled(t, "baz@example.net", false).await?;
    assert_eq!(
        super::velta_other_relay(t, Some("bar@example.net")).await?,
        "foo@example.net"
    );
    let _ = id_bar;
    Ok(())
}

""",
    ),
    dict(
        id="#394 bound row test (smtp_tests.rs)",
        file="core/src/smtp/smtp_tests.rs",
        applied="fn test_velta_bound_row_waits_then_fails()",
        anchor="""async fn rows(t: &TestContext, table: &str, id: u32) -> Result<usize> {
""",
        where="before",
        text="""/// Velta #394: a bound row whose relay does not connect stays queued and
/// counts toward the retry limit. Once they are spent the message fails
/// with the connect error and the bind is gone.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_bound_row_waits_then_fails() -> Result<()> {
    let mut tcm = TestContextManager::new();
    let alice = &tcm.alice().await;
    let bob = &tcm.bob().await;
    let chat_id = alice.create_chat_id(bob).await;
    let mut msg = crate::message::Message::new_text("hi".to_string());
    assert!(
        crate::chat::send_msg_sync(alice, chat_id, &mut msg)
            .await
            .is_err()
    );
    alice
        .assert_warn("No SMTP connection candidates provided")
        .await;
    let queued = "SELECT COUNT(*) FROM smtp2 WHERE msg_id=?";
    let retries = "SELECT retries FROM smtp2 WHERE msg_id=?";
    let mut msg = crate::message::Message::load_from_db(alice, msg.id).await?;
    msg.param
        .set(crate::param::Param::VeltaSmtpBind, "down@example.net");
    msg.update_param(alice).await?;
    let rowid: i64 = alice
        .sql
        .query_row("SELECT id FROM smtp2 WHERE msg_id=?", (msg.id,), |row| {
            row.get(0)
        })
        .await?;
    let err = Some("SMTP connection failure: Failed to connect to any SMTP server");

    // Not spent: the wake counts, the row waits, the bind stays.
    assert!(super::velta_bound_unreachable(alice, rowid, err).await?);
    assert_eq!(alice.sql.count(retries, (msg.id,)).await?, 1);
    assert!(alice.sql.exists(queued, (msg.id,)).await?);
    let msg = crate::message::Message::load_from_db(alice, msg.id).await?;
    assert_eq!(msg.state, crate::message::MessageState::OutPending);
    assert_eq!(msg.velta_smtp_bind().as_deref(), Some("down@example.net"));

    // Spent: the row goes, the message fails with the connect error, and
    // the relay is on the message like any other attempt.
    alice
        .sql
        .execute("UPDATE smtp2 SET retries=6 WHERE id=?", (rowid,))
        .await?;
    assert!(!super::velta_bound_unreachable(alice, rowid, err).await?);
    assert!(!alice.sql.exists(queued, (msg.id,)).await?);
    let msg = crate::message::Message::load_from_db(alice, msg.id).await?;
    assert_eq!(msg.state, crate::message::MessageState::OutFailed);
    assert_eq!(msg.error.as_deref(), err);
    assert_eq!(msg.velta_smtp_via().as_deref(), Some("down@example.net"));
    assert!(msg.velta_smtp_bind().is_none());
    alice
        .assert_warn(&format!("{} failed: {}", msg.id, err.unwrap_or_default()))
        .await;
    Ok(())
}

/// Velta #394/#856: a connect that never succeeds does not spend the retry
/// budget when the row is not bound to one relay. Offline, every relay
/// paused, and relay outage all look like this: retries stay at 0, the row
/// stays queued, and the message goes out on reconnect.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_unbound_connect_stays_pending() -> Result<()> {
    let mut tcm = TestContextManager::new();
    let alice = &tcm.alice().await;
    let bob = &tcm.bob().await;
    let chat_id = alice.create_chat_id(bob).await;
    let mut msg = crate::message::Message::new_text("hi".to_string());
    assert!(
        crate::chat::send_msg_sync(alice, chat_id, &mut msg)
            .await
            .is_err()
    );
    alice
        .assert_warn("No SMTP connection candidates provided")
        .await;
    let queued = "SELECT COUNT(*) FROM smtp2 WHERE msg_id=?";
    let retries = "SELECT retries FROM smtp2 WHERE msg_id=?";
    let rowid: i64 = alice
        .sql
        .query_row("SELECT id FROM smtp2 WHERE msg_id=?", (msg.id,), |row| {
            row.get(0)
        })
        .await?;
    let err = Some("SMTP connection failure: Failed to connect to any SMTP server");

    // The failed connect during send did not count. Nothing fails the row.
    assert_eq!(alice.sql.count(retries, (msg.id,)).await?, 0);
    assert!(alice.sql.exists(queued, (msg.id,)).await?);
    let msg = crate::message::Message::load_from_db(alice, msg.id).await?;
    assert_eq!(msg.state, crate::message::MessageState::OutPending);
    assert!(msg.velta_smtp_bind().is_none());
    assert!(msg.velta_smtp_via().is_none());

    // Even a stuffed counter cannot fail an unbound row: no bind, no spend.
    alice
        .sql
        .execute("UPDATE smtp2 SET retries=6 WHERE id=?", (rowid,))
        .await?;
    assert!(!super::velta_bound_unreachable(alice, rowid, err).await?);
    assert_eq!(alice.sql.count(retries, (msg.id,)).await?, 6);
    assert!(alice.sql.exists(queued, (msg.id,)).await?);
    let msg = crate::message::Message::load_from_db(alice, msg.id).await?;
    assert_eq!(msg.state, crate::message::MessageState::OutPending);
    Ok(())
}

/// Velta #394: a plain retry drops the bind, also when the send that
/// follows fails at once.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_plain_retry_drops_the_bind() -> Result<()> {
    let mut tcm = TestContextManager::new();
    let alice = &tcm.alice().await;
    let bob = &tcm.bob().await;
    let chat_id = alice.create_chat_id(bob).await;
    let mut msg = crate::message::Message::new_text("hi".to_string());
    assert!(
        crate::chat::send_msg_sync(alice, chat_id, &mut msg)
            .await
            .is_err()
    );
    alice
        .assert_warn("No SMTP connection candidates provided")
        .await;
    let mut msg = crate::message::Message::load_from_db(alice, msg.id).await?;
    msg.param
        .set(crate::param::Param::VeltaSmtpBind, "bar@example.net");
    msg.update_param(alice).await?;

    // Offline the resend gets no further than the queue.
    let _ = crate::chat::resend_msgs(alice, &[msg.id]).await;
    let msg = crate::message::Message::load_from_db(alice, msg.id).await?;
    assert!(msg.velta_smtp_bind().is_none());
    Ok(())
}

/// Velta #394: rebinding a queued message keeps the one smtp row,
/// restarts its retry count, and pins the chosen relay for later sends.
/// A second row would be sent on the live relay, and that send's success
/// would drop the bind.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_resend_via_keeps_one_row() -> Result<()> {
    let mut tcm = TestContextManager::new();
    let alice = &tcm.alice().await;
    let bob = &tcm.bob().await;
    let chat_id = alice.create_chat_id(bob).await;
    let mut msg = crate::message::Message::new_text("hi".to_string());
    assert!(
        crate::chat::send_msg_sync(alice, chat_id, &mut msg)
            .await
            .is_err()
    );
    alice
        .assert_warn("No SMTP connection candidates provided")
        .await;
    crate::transport::add_pseudo_transport(alice, "other@example.net").await?;
    let queued = "SELECT COUNT(*) FROM smtp2 WHERE msg_id=?";
    assert_eq!(alice.sql.count(queued, (msg.id,)).await?, 1);
    alice
        .sql
        .execute("UPDATE smtp2 SET retries=4 WHERE msg_id=?", (msg.id,))
        .await?;
    super::velta_resend_via(alice, msg.id, "other@example.net").await?;
    assert_eq!(alice.sql.count(queued, (msg.id,)).await?, 1);
    assert_eq!(
        alice
            .sql
            .count("SELECT retries FROM smtp2 WHERE msg_id=?", (msg.id,))
            .await?,
        0
    );
    let msg = crate::message::Message::load_from_db(alice, msg.id).await?;
    assert_eq!(msg.velta_smtp_bind().as_deref(), Some("other@example.net"));
    assert_eq!(msg.state, crate::message::MessageState::OutPending);
    assert_eq!(
        alice
            .get_ui_config(super::VELTA_SEND_TRANSPORT_KEY)
            .await?
            .as_deref(),
        Some("other@example.net")
    );
    Ok(())
}

""",
    ),
    dict(
        id="#391 rotation fails fast test (smtp_tests.rs)",
        file="core/src/smtp/smtp_tests.rs",
        applied="fn test_velta_rotation_fails_only_when_all_permanent()",
        anchor="""        Some("550 5.7.1 no")
    );
    Ok(())
}
""",
        where="after",
        text="""
/// Velta #391: a wake that ran out of relays fails the message only when
/// every attempt was a permanent reply about the relay.
#[test]
fn test_velta_rotation_fails_only_when_all_permanent() {
    use super::{VeltaAttempt, VeltaRejection, VeltaRotation, velta_rejection};
    use async_smtp::response::{Category, Code, Detail, Response, Severity};

    let reply = |word: &'static str, detail: Detail| {
        Response::new(
            Code {
                severity: Severity::PermanentNegativeCompletion,
                category: Category::MailSystem,
                detail,
            },
            vec![word.to_string()],
        )
    };
    let spam = || reply("5.7.1 rejected", Detail::One);
    let fake = || reply("5.5.0 Service unavailable", Detail::Zero);
    let unknown = || reply("5.1.1 user unknown", Detail::One);

    // How a permanent reply sorts.
    assert_eq!(
        velta_rejection(&unknown(), false),
        VeltaRejection::Recipient
    );
    assert_eq!(velta_rejection(&unknown(), true), VeltaRejection::Recipient);
    assert_eq!(velta_rejection(&fake(), true), VeltaRejection::Retry);
    assert_eq!(velta_rejection(&spam(), false), VeltaRejection::Rotate);
    assert_eq!(velta_rejection(&spam(), true), VeltaRejection::Retry);

    let permanent = Some("permanent: 550 5.7.1 rejected");
    let transient = Some("transient: 450 4.7.1 try later");
    let text = |failure: Option<anyhow::Error>| failure.map(|err| err.to_string());

    // One relay, rejected for good: fail now with that reply.
    let mut rotation = VeltaRotation::new();
    rotation.note(Some(VeltaAttempt::PermanentRelay), permanent);
    assert_eq!(
        text(rotation.failure()),
        Some("Permanent SMTP error: permanent: 550 5.7.1 rejected".to_string())
    );

    // Every relay rejected for good: the last reply is the failure.
    let mut rotation = VeltaRotation::new();
    rotation.note(Some(VeltaAttempt::PermanentRelay), permanent);
    rotation.note(
        Some(VeltaAttempt::PermanentRelay),
        Some("permanent: 554 no"),
    );
    assert_eq!(
        text(rotation.failure()),
        Some("Permanent SMTP error: permanent: 554 no".to_string())
    );

    // Anything else in the wake keeps the message queued.
    let kept: [Vec<(Option<VeltaAttempt>, Option<&str>)>; 4] = [
        vec![(Some(VeltaAttempt::Other), transient)],
        vec![(None, Some("io: connection reset"))],
        vec![
            (Some(VeltaAttempt::PermanentRelay), permanent),
            (Some(VeltaAttempt::Other), transient),
        ],
        vec![
            (Some(VeltaAttempt::Other), transient),
            (Some(VeltaAttempt::PermanentRelay), permanent),
        ],
    ];
    for attempts in kept {
        let mut rotation = VeltaRotation::new();
        for (attempt, error) in attempts.clone() {
            rotation.note(attempt, error);
        }
        assert!(rotation.failure().is_none(), "{attempts:?}");
    }
}
""",
    ),
    dict(
        id="#391 rotation failure marks the message test (smtp_tests.rs)",
        file="core/src/smtp/smtp_tests.rs",
        applied="fn test_velta_rotation_failure_fails_the_message()",
        anchor="""        assert!(rotation.failure().is_none(), "{attempts:?}");
    }
}
""",
        where="after",
        text="""
/// Velta #391: the failure the rotation returns marks the message, as
/// `smtp_send` does for its own. The queue entry is the caller's to remove.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_rotation_failure_fails_the_message() -> Result<()> {
    let mut tcm = TestContextManager::new();
    let alice = &tcm.alice().await;
    let bob = &tcm.bob().await;
    let chat_id = alice.create_chat_id(bob).await;
    let mut msg = crate::message::Message::new_text("hi".to_string());
    assert!(
        crate::chat::send_msg_sync(alice, chat_id, &mut msg)
            .await
            .is_err()
    );
    alice
        .assert_warn("No SMTP connection candidates provided")
        .await;
    let queued = "SELECT COUNT(*) FROM smtp2 WHERE msg_id=?";
    assert!(alice.sql.exists(queued, (msg.id,)).await?);

    let err = anyhow::anyhow!("Permanent SMTP error: permanent: 554 5.7.1 no");
    super::velta_fail_queued_msg(alice, msg.id, &err).await;
    let msg = crate::message::Message::load_from_db(alice, msg.id).await?;
    assert_eq!(msg.state, crate::message::MessageState::OutFailed);
    assert_eq!(msg.error, Some(err.to_string()));
    alice
        .assert_warn(&format!("{} failed: {err}", msg.id))
        .await;
    assert!(alice.sql.exists(queued, (msg.id,)).await?);
    Ok(())
}
""",
    ),

    dict(
        id="#480 fetch-batch slot (context.rs)",
        file="core/src/context.rs",
        applied="struct VeltaFetchBatch {",
        anchor="/// Builder for the [`Context`].\n",
        where="before",
        text="""/// Velta #480: events held for one multi-message IMAP fetch. A task-local
/// slot points at it while the fetch runs and the caller keeps a second
/// handle, so a fetch that is cancelled still flushes. Not process-wide: a
/// send that finishes on another task emits while the backlog is applied.
#[derive(Default)]
pub(crate) struct VeltaFetchBatch {
    hold: std::sync::atomic::AtomicBool,
    any: std::sync::atomic::AtomicBool,
    /// Last fresh message of each chat in the batch.
    fresh: std::sync::Mutex<BTreeMap<u32, u32>>,
}

tokio::task_local! {
    static VELTA_FETCH_BATCH: std::sync::Arc<VeltaFetchBatch>;
}

""",
    ),



    dict(
        id="#480 hold and flush helpers (context.rs)",
        file="core/src/context.rs",
        applied="fn velta_events_held(&self)",
        anchor="    /// Emits a generic MsgsChanged event (without chat or message id)\n",
        where="before",
        text="""    /// Velta #480: true only on the task inside [`Context::velta_scope_fetch_batch`]
    /// while it holds. Other tasks (a send finishing during the backlog) keep
    /// their events.
    pub(crate) fn velta_events_held(&self) -> bool {
        VELTA_FETCH_BATCH
            .try_with(|batch| {
                if batch.hold.load(std::sync::atomic::Ordering::SeqCst) {
                    batch.any.store(true, std::sync::atomic::Ordering::SeqCst);
                    true
                } else {
                    false
                }
            })
            .unwrap_or(false)
    }

    /// Velta #480: remember the last fresh message of its chat while events
    /// are held.
    pub(crate) fn velta_note_incoming(&self, chat: u32, msg: u32) {
        let _ = VELTA_FETCH_BATCH.try_with(|batch| {
            batch
                .fresh
                .lock()
                .unwrap_or_else(|err| err.into_inner())
                .insert(chat, msg);
        });
    }

    /// Velta #480: a batch that holds events until its first flush.
    pub(crate) fn velta_fetch_batch(&self) -> std::sync::Arc<VeltaFetchBatch> {
        std::sync::Arc::new(VeltaFetchBatch {
            hold: std::sync::atomic::AtomicBool::new(true),
            ..Default::default()
        })
    }

    /// Velta #480: run `fut` on this task with per-message events held.
    pub(crate) async fn velta_scope_fetch_batch<F: std::future::Future>(
        &self,
        batch: std::sync::Arc<VeltaFetchBatch>,
        fut: F,
    ) -> F::Output {
        VELTA_FETCH_BATCH.scope(batch, fut).await
    }

    /// Velta #480: end of a multi-message fetch. One chat-list reload, then
    /// the last fresh IncomingMsg of each chat: clients notify per chat, so a
    /// burst that spans several chats must still notify every one of them.
    /// A second flush emits nothing.
    pub(crate) fn velta_flush_coalesced_events(&self, batch: &VeltaFetchBatch) {
        batch.hold.store(false, std::sync::atomic::Ordering::SeqCst);
        if !batch.any.swap(false, std::sync::atomic::Ordering::SeqCst) {
            return;
        }
        let fresh = std::mem::take(&mut *batch.fresh.lock().unwrap_or_else(|err| err.into_inner()));
        self.emit_event(EventType::ChatlistItemChanged { chat_id: None });
        for (chat, msg) in fresh {
            self.emit_incoming_msg(ChatId::new(chat), MsgId::new(msg));
        }
    }

""",
    ),



    dict(
        id='#480 hold msgs-changed without ids (context.rs)',
        file='core/src/context.rs',
        applied='fn emit_msgs_changed_without_ids(&self) {\n        if self.velta_events_held() {',
        anchor='    pub fn emit_msgs_changed_without_ids(&self) {\n        self.emit_event(EventType::MsgsChanged {\n',
        where='replace',
        text='    pub fn emit_msgs_changed_without_ids(&self) {\n        if self.velta_events_held() {\n            return;\n        }\n        self.emit_event(EventType::MsgsChanged {\n',
    ),
    dict(
        id='#480 hold msgs-changed (context.rs)',
        file='core/src/context.rs',
        applied='fn emit_msgs_changed(&self, chat_id: ChatId, msg_id: MsgId) {\n        if self.velta_events_held() {',
        anchor='    pub fn emit_msgs_changed(&self, chat_id: ChatId, msg_id: MsgId) {\n        logged_debug_assert!(\n',
        where='replace',
        text='    pub fn emit_msgs_changed(&self, chat_id: ChatId, msg_id: MsgId) {\n        if self.velta_events_held() {\n            return;\n        }\n        logged_debug_assert!(\n',
    ),
    dict(
        id='#480 hold msgs-changed without msg id (context.rs)',
        file='core/src/context.rs',
        applied='fn emit_msgs_changed_without_msg_id(&self, chat_id: ChatId) {\n        if self.velta_events_held() {',
        anchor='    pub fn emit_msgs_changed_without_msg_id(&self, chat_id: ChatId) {\n        logged_debug_assert!(\n',
        where='replace',
        text='    pub fn emit_msgs_changed_without_msg_id(&self, chat_id: ChatId) {\n        if self.velta_events_held() {\n            return;\n        }\n        logged_debug_assert!(\n',
    ),
    dict(
        id='#480 remember the last fresh message (context.rs)',
        file='core/src/context.rs',
        applied='self.velta_note_incoming(chat_id.to_u32(), msg_id.to_u32());',
        anchor='        debug_assert!(!chat_id.is_unset());\n        debug_assert!(!msg_id.is_unset());\n\n        self.emit_event(EventType::IncomingMsg { chat_id, msg_id });\n',
        where='replace',
        text='        debug_assert!(!chat_id.is_unset());\n        debug_assert!(!msg_id.is_unset());\n        if self.velta_events_held() {\n            self.velta_note_incoming(chat_id.to_u32(), msg_id.to_u32());\n            return;\n        }\n\n        self.emit_event(EventType::IncomingMsg { chat_id, msg_id });\n',
    ),
    dict(
        id='#480 hold chat-list events (chatlist_events.rs)',
        file='core/src/events/chatlist_events.rs',
        applied='if context.velta_events_held() {',
        anchor='/// order or content of chatlist changes (chat ids, not the actual chatlist item)\npub(crate) fn emit_chatlist_changed(context: &Context) {\n    context.emit_event(EventType::ChatlistChanged);\n}\n\n/// Chatlist item of a specific chat changed\npub(crate) fn emit_chatlist_item_changed(context: &Context, chat_id: ChatId) {\n    context.emit_event(EventType::ChatlistItemChanged {\n        chat_id: Some(chat_id),\n    });\n}\n\n',
        where='replace',
        text='/// order or content of chatlist changes (chat ids, not the actual chatlist item)\npub(crate) fn emit_chatlist_changed(context: &Context) {\n    if context.velta_events_held() {\n        return;\n    }\n    context.emit_event(EventType::ChatlistChanged);\n}\n\n/// Chatlist item of a specific chat changed\npub(crate) fn emit_chatlist_item_changed(context: &Context, chat_id: ChatId) {\n    if context.velta_events_held() {\n        return;\n    }\n    context.emit_event(EventType::ChatlistItemChanged {\n        chat_id: Some(chat_id),\n    });\n}\n\n',
    ),
    dict(
        id="#480 scope a multi-message fetch (imap.rs)",
        file="core/src/imap.rs",
        applied="let velta_batch = (uids_fetch.len() > 1)",
        anchor="""        let actually_download_messages_future = async {
            session
                .fetch_many_msgs(
                    context,
                    folder,
                    uids_fetch,
                    &uid_message_ids,
                    sender,
                    &_fetch_msgs_lock_guard,
                )
                .await
                .context("fetch_many_msgs")
        };

        let (largest_uid_fetched, fetch_res) =
            tokio::join!(update_uids_future, actually_download_messages_future);
""",
        where="replace",
        text="""        // Velta #480: more than one message → hold per-message events on this
        // task only. One message keeps the live append and the notification.
        // The guard outlives the scope, so a cancelled fetch flushes too.
        let velta_batch = (uids_fetch.len() > 1).then(|| context.velta_fetch_batch());
        let _velta_flush = velta_batch
            .clone()
            .map(|batch| VeltaFetchCoalesce { context, batch });
        let actually_download_messages_future = async {
            let fetch = session.fetch_many_msgs(
                context,
                folder,
                uids_fetch,
                &uid_message_ids,
                sender,
                &_fetch_msgs_lock_guard,
            );
            let res = if let Some(batch) = &velta_batch {
                context.velta_scope_fetch_batch(batch.clone(), fetch).await
            } else {
                fetch.await
            };
            res.context("fetch_many_msgs")
        };

        let (largest_uid_fetched, fetch_res) =
            tokio::join!(update_uids_future, actually_download_messages_future);
        // Velta #480: flush before IncomingMsgBunch, the order the clients
        // already handle. The guard's own flush after this is a no-op.
        if let Some(batch) = &velta_batch {
            context.velta_flush_coalesced_events(batch);
        }
""",
    ),



    dict(
        id="#480 flush guard (imap.rs)",
        file="core/src/imap.rs",
        applied="struct VeltaFetchCoalesce<",
        anchor="/// Velta patch (#480): one `imap` row of a prefetched batch.\n",
        where="before",
        text="""/// Velta #480: flushes a fetch batch's held events when it goes out of scope:
/// on return, on error, or when the fetch is cancelled. It lives in the
/// caller, outside the task-local scope, so Drop can always reach the batch.
struct VeltaFetchCoalesce<'a> {
    context: &'a Context,
    batch: std::sync::Arc<crate::context::VeltaFetchBatch>,
}

impl Drop for VeltaFetchCoalesce<'_> {
    fn drop(&mut self) {
        self.context.velta_flush_coalesced_events(&self.batch);
    }
}

""",
    ),




    dict(
        id="#480 coalesce event test (imap_tests.rs)",
        file="core/src/imap/imap_tests.rs",
        applied="fn test_velta_coalesce_fetch_events()",
        anchor="""            .count("SELECT COUNT(*) FROM imap WHERE target='' AND uid=1", ())
            .await?,
        1
    );
    Ok(())
}
""",
        where="after",
        text="""
/// Velta patch (#480): a multi-message fetch holds per-message events and
/// flushes one chat-list reload plus the last fresh IncomingMsg of each
/// chat. Outside a batch nothing is held, a flush repeats nothing, and a
/// fetch cancelled mid-batch still flushes.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_coalesce_fetch_events() {
    use crate::chat::ChatId;
    use crate::events::EventType;
    use crate::message::MsgId;

    let t = TestContext::new_alice().await;
    let drain = || {
        let mut out = Vec::new();
        while let Ok(ev) = t.evtracker.try_recv() {
            out.push(ev.typ);
        }
        out
    };
    let incoming = |evs: &[EventType]| -> Vec<(ChatId, MsgId)> {
        evs.iter()
            .filter_map(|ev| match ev {
                EventType::IncomingMsg { chat_id, msg_id } => Some((*chat_id, *msg_id)),
                _ => None,
            })
            .collect()
    };
    let msgs_changed = |evs: &[EventType]| -> usize {
        evs.iter()
            .filter(|ev| matches!(ev, EventType::MsgsChanged { .. }))
            .count()
    };
    let held = |evs: &[EventType]| -> bool {
        evs.iter().any(|ev| {
            matches!(
                ev,
                EventType::MsgsChanged { .. }
                    | EventType::IncomingMsg { .. }
                    | EventType::ChatlistChanged
                    | EventType::ChatlistItemChanged { .. }
            )
        })
    };

    // Outside a batch nothing is held.
    t.emit_msgs_changed(ChatId::new(1), MsgId::new(1));
    assert_eq!(msgs_changed(&drain()), 1);

    let batch = t.velta_fetch_batch();
    let guard = crate::imap::VeltaFetchCoalesce {
        context: &t,
        batch: batch.clone(),
    };
    t.velta_scope_fetch_batch(batch.clone(), async {
        t.emit_msgs_changed(ChatId::new(1), MsgId::new(2));
        t.emit_incoming_msg(ChatId::new(2), MsgId::new(4));
        t.emit_incoming_msg(ChatId::new(4), MsgId::new(5));
        // The same chat again: only its last fresh message is flushed.
        t.emit_incoming_msg(ChatId::new(2), MsgId::new(6));
        assert!(!held(&drain()));
        t.velta_flush_coalesced_events(&batch);
        let flushed = drain();
        assert_eq!(msgs_changed(&flushed), 0);
        assert_eq!(
            incoming(&flushed),
            vec![
                (ChatId::new(2), MsgId::new(6)),
                (ChatId::new(4), MsgId::new(5)),
            ]
        );
        assert!(
            flushed
                .iter()
                .any(|ev| matches!(ev, EventType::ChatlistItemChanged { chat_id: None }))
        );
    })
    .await;

    // Events are not held any more, and a second flush emits nothing.
    t.emit_msgs_changed(ChatId::new(1), MsgId::new(3));
    assert_eq!(msgs_changed(&drain()), 1);
    drop(guard);
    assert!(drain().is_empty());

    // A fetch cancelled mid-batch: the scope is dropped before it finishes,
    // and the guard still flushes what was held.
    let batch = t.velta_fetch_batch();
    let guard = crate::imap::VeltaFetchCoalesce {
        context: &t,
        batch: batch.clone(),
    };
    let scoped = t.velta_scope_fetch_batch(batch.clone(), async {
        t.emit_incoming_msg(ChatId::new(7), MsgId::new(9));
        std::future::pending::<()>().await;
    });
    tokio::pin!(scoped);
    let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
    assert!(
        std::future::Future::poll(scoped.as_mut(), &mut cx).is_pending(),
        "a fetch that never finishes stays inside the batch scope"
    );
    drop(scoped);
    assert!(drain().is_empty());
    drop(guard);
    let flushed = drain();
    assert_eq!(incoming(&flushed), vec![(ChatId::new(7), MsgId::new(9))]);
}
""",
    ),

    # ---- VENDORISSUES #851: ui.velta.reaction_preview gates the chatlist
    # reaction overlay. Reactions never reorder or badge (hidden rows), the
    # only list surfacing is Summary::new_with_reaction_details rewriting the
    # preview to "X reacted 👍 to …" while LastReactionTimestamp is fresher
    # than the last message. The gate sits before the lookup so the whole
    # overlay path is skipped when the switch is off. Web + KMP mirror the
    # key via set_config (client_marker #659 precedent).
    dict(
        id="#851 helper key + fn (summary.rs)",
        file="core/src/summary.rs",
        applied="pub(crate) const VELTA_REACTION_PREVIEW_KEY",
        anchor="use crate::tools::truncate;\n",
        where="after",
        text="""
/// Velta patch (#851): ui config key of the "Reactions in chat list
/// previews" switch. Unset or anything but "0" means on.
pub(crate) const VELTA_REACTION_PREVIEW_KEY: &str = "ui.velta.reaction_preview";

/// Velta patch (#851): whether a fresh reaction may overlay the chatlist
/// summary. When off, the summary stays the last message's own.
pub(crate) async fn velta_reaction_preview_enabled(context: &Context) -> Result<bool> {
    Ok(context
        .get_ui_config(VELTA_REACTION_PREVIEW_KEY)
        .await?
        .as_deref()
        != Some("0"))
}
""",
    ),
    dict(
        id="#851 gate new_with_reaction_details (summary.rs)",
        file="core/src/summary.rs",
        applied="&& velta_reaction_preview_enabled(context).await?",
        anchor="""        if !is_broadcast
            && let Some((reaction_msg, reaction_contact_id, reaction)) = chat
                .get_last_reaction_if_newer_than(context, msg.timestamp_sort)
                .await?
""",
        where="replace",
        text="""        if !is_broadcast
            && velta_reaction_preview_enabled(context).await?
            && let Some((reaction_msg, reaction_contact_id, reaction)) = chat
                .get_last_reaction_if_newer_than(context, msg.timestamp_sort)
                .await?
""",
    ),
    # ConfigSynced.key is the Config enum, so a ui.* write cannot emit it.
    # ChatlistChanged only refreshes order; None rerenders every visible row.
    dict(
        id="#851 refresh chatlist on reaction_preview (config.rs)",
        file="core/src/config.rs",
        applied="ui.velta.reaction_preview",
        anchor="""    pub async fn set_ui_config(&self, key: &str, value: Option<&str>) -> Result<()> {
        ensure!(key.starts_with(\"ui.\"), \"set_ui_config(): prefix missing.\");
        self.sql.set_raw_config(key, value).await
    }""",
        where="replace",
        text="""    pub async fn set_ui_config(&self, key: &str, value: Option<&str>) -> Result<()> {
        ensure!(key.starts_with(\"ui.\"), \"set_ui_config(): prefix missing.\");
        self.sql.set_raw_config(key, value).await?;
        // #851: summaries read ui.velta.reaction_preview at fetch time.
        // ConfigSynced.key is the Config enum, so a ui.* key cannot ride it,
        // and ChatlistChanged only refreshes order. None = every visible row.
        if key == \"ui.velta.reaction_preview\" {
            self.emit_event(EventType::ChatlistItemChanged { chat_id: None });
        }
        Ok(())
    }""",
    ),
    dict(
        id="#394 abort-send flag (scheduler.rs)",
        file="core/src/scheduler.rs",
        applied="velta_smtp_kick: tokio::sync::Notify,",
        anchor="    velta_wake_pending: std::sync::atomic::AtomicBool,\n",
        where="after",
        text="""    /// Velta #394: abort an in-flight SMTP send so a per-message bind is
    /// read before that attempt can finish on the relay it was already using.
    /// `notify_waiters` stores no permit, so a kick during idle does not
    /// cancel the next send.
    velta_smtp_kick: tokio::sync::Notify,
""",
    ),
    dict(
        id="#394 kick the in-flight SMTP send (scheduler.rs)",
        file="core/src/scheduler.rs",
        applied="fn velta_kick_smtp(",
        anchor="""    pub(crate) async fn interrupt_smtp(&self) {
        // Velta #18 (interrupt_smtp): never wait behind an IO start/stop (#176).
        let Ok(inner) = self.inner.try_read() else {
            // Velta #27 (interrupt_smtp): remember the wake for the next start.
            self.velta_wake_pending.store(true, Ordering::SeqCst);
            return;
        };
        if let InnerSchedulerState::Started(ref scheduler) = *inner {
            scheduler.interrupt_smtp();
        }
    }

""",
        where="after",
        text="""    /// Velta #394: drop the SMTP attempt already on the wire.
    pub(crate) fn velta_kick_smtp(&self) {
        self.velta_smtp_kick.notify_waiters();
    }

""",
    ),
    dict(
        id="#394 abort the live SMTP attempt (scheduler.rs)",
        file="core/src/scheduler.rs",
        applied="SMTP send aborted: message bound to another relay.",
        anchor="""            if let Err(err) = send_smtp_messages(&ctx, &mut connection).await {
                warn!(ctx, "send_smtp_messages failed: {:#}.", err);
                timeout = Some(timeout.unwrap_or(30));
            } else {
                timeout = None;
                let duration_until_can_send = ctx.ratelimit.read().await.until_can_send();
                if !duration_until_can_send.is_zero() {
                    info!(
                        ctx,
                        "smtp got rate limited, waiting for {} until can send again",
                        duration_to_str(duration_until_can_send)
                    );
                    tokio::time::sleep(duration_until_can_send).await;
                    continue;
                }
            }
""",
        where="replace",
        text="""            // Velta #394: a bind must win over the attempt already inside
            // send_smtp_messages. That attempt would finish on the live
            // relay and then drop the bind.
            let velta_kicked = tokio::select! {
                biased;
                _ = ctx.scheduler.velta_smtp_kick.notified() => true,
                res = send_smtp_messages(&ctx, &mut connection) => {
                    if let Err(err) = res {
                        warn!(ctx, "send_smtp_messages failed: {:#}.", err);
                        timeout = Some(timeout.unwrap_or(30));
                    } else {
                        timeout = None;
                        let duration_until_can_send = ctx.ratelimit.read().await.until_can_send();
                        if !duration_until_can_send.is_zero() {
                            info!(
                                ctx,
                                "smtp got rate limited, waiting for {} until can send again",
                                duration_to_str(duration_until_can_send)
                            );
                            tokio::time::sleep(duration_until_can_send).await;
                            continue;
                        }
                    }
                    false
                }
            };
            if velta_kicked {
                connection.disconnect();
                info!(ctx, "SMTP send aborted: message bound to another relay.");
                timeout = None;
                continue;
            }
""",
    ),
    dict(
        id="#394 drop a live connection that is not the bind (smtp.rs)",
        file="core/src/smtp.rs",
        applied="live SMTP relay is not the bound relay",
        anchor="""        if self.is_connected()
            && let Some(addr) = bound_addr
            && velta_disabled.contains(&addr)
""",
        where="before",
        text="""        // A live connection returns before the velta_only filter below, so a
        // bind onto another relay would keep sending on this one.
        if let Some(only) = &self.velta_only {
            let same = bound_addr
                .as_deref()
                .is_some_and(|addr| addr.eq_ignore_ascii_case(only));
            if self.is_connected() && !same {
                info!(
                    context,
                    "Velta: live SMTP relay is not the bound relay {only}, reconnecting."
                );
                self.disconnect();
            }
        }
""",
    ),
    # ---- identity backup: 2.72.0 removed export_self_keys / import_self_keys.
    # Velta still exports and imports the armored self keys through those RPCs
    # (app/js/identity-backup.js). Restore the 2.71 behavior as quilt ops.
    dict(
        id="#selfkeys imex key import (imex.rs)",
        file="core/src/imex.rs",
        applied="DcKey, SignedSecretKey, self_fingerprint",
        anchor="use crate::key::{self, self_fingerprint};\n",
        where="replace",
        text="use crate::key::{self, DcKey, SignedSecretKey, self_fingerprint};\n",
    ),
    dict(
        id="#selfkeys KeyDetails import (imex.rs)",
        file="core/src/imex.rs",
        applied="use pgp::types::KeyDetails;",
        anchor="use futures_lite::FutureExt;\n",
        where="after",
        text="use pgp::types::KeyDetails;\n",
    ),
    dict(
        id="#selfkeys imex tools import (imex.rs)",
        file="core/src/imex.rs",
        applied="get_filesuffix_lc, read_file, time, usize_to_u64,\n    write_file,",
        anchor="use crate::tools::{TempPathGuard, create_folder, time, usize_to_u64};\n",
        where="replace",
        text="""use crate::tools::{
    TempPathGuard, create_folder, delete_file, get_filesuffix_lc, read_file, time, usize_to_u64,
    write_file,
};
""",
    ),
    dict(
        id="#selfkeys ImexMode variants (imex.rs)",
        file="core/src/imex.rs",
        applied="ExportSelfKeys = 1,",
        anchor="    /// Export a backup to the directory given as `path` with the given `passphrase`.\n",
        where="before",
        text="""    /// Export all private keys and all public keys of the user to the
    /// directory given as `path`. The default key is written to the files
    /// `{public,private}-key-<addr>-default-<fingerprint>.asc`, if there are more keys, they are
    /// written to files as `{public,private}-key-<addr>-<id>-<fingerprint>.asc`.
    ExportSelfKeys = 1,

    /// Import private keys found in `path` if it is a directory, otherwise import a private key
    /// from `path`.
    /// The last imported key is made the default keys unless its name contains the string `legacy`.
    /// Public keys are not imported.
    ImportSelfKeys = 2,

""",
    ),
    dict(
        id="#selfkeys set_self_key (imex.rs)",
        file="core/src/imex.rs",
        applied="async fn set_self_key(context: &Context, armored: &str)",
        anchor="async fn imex_inner(\n",
        where="before",
        text="""async fn set_self_key(context: &Context, armored: &str) -> Result<()> {
    let secret_key = SignedSecretKey::from_asc(armored)?;
    let new_secret_key = key::store_self_keypair(context, secret_key.clone()).await?;
    ensure!(
        new_secret_key == secret_key,
        "Failed to import key because we already have a key"
    );

    info!(
        context,
        "Stored self key: {:?}.",
        secret_key.public_key().fingerprint()
    );
    Ok(())
}

""",
    ),
    dict(
        id="#selfkeys imex_inner label (imex.rs)",
        file="core/src/imex.rs",
        applied="ImexMode::ExportSelfKeys | ImexMode::ExportBackup",
        anchor="""            ImexMode::ExportBackup => \"Export\",
            ImexMode::ImportBackup => \"Import\",
""",
        where="replace",
        text="""            ImexMode::ExportSelfKeys | ImexMode::ExportBackup => \"Export\",
            ImexMode::ImportSelfKeys | ImexMode::ImportBackup => \"Import\",
""",
    ),
    dict(
        id="#selfkeys imex_inner ensures a key (imex.rs)",
        file="core/src/imex.rs",
        applied="what == ImexMode::ExportBackup || what == ImexMode::ExportSelfKeys",
        anchor="    if what == ImexMode::ExportBackup {\n",
        where="replace",
        text="    if what == ImexMode::ExportBackup || what == ImexMode::ExportSelfKeys {\n",
    ),
    dict(
        id="#selfkeys imex_inner arms (imex.rs)",
        file="core/src/imex.rs",
        applied="ImexMode::ExportSelfKeys => export_self_keys(context, path).await,",
        anchor="""    match what {
        ImexMode::ExportBackup => {
            export_backup(context, path, passphrase.unwrap_or_default()).await
        }
""",
        where="replace",
        text="""    match what {
        ImexMode::ExportSelfKeys => export_self_keys(context, path).await,
        ImexMode::ImportSelfKeys => import_self_keys(context, path).await,

        ImexMode::ExportBackup => {
            export_backup(context, path, passphrase.unwrap_or_default()).await
        }
""",
    ),
    dict(
        id="#selfkeys export and import (imex.rs)",
        file="core/src/imex.rs",
        applied="async fn export_self_keys(context: &Context, dir: &Path)",
        anchor="/// Exports the database to a separate file with the given passphrase.\n",
        where="before",
        text=r'''/// Imports secret key from a file.
async fn import_secret_key(context: &Context, path: &Path) -> Result<()> {
    let buf = read_file(context, path).await?;
    let armored = std::string::String::from_utf8_lossy(&buf);
    set_self_key(context, &armored).await?;
    Ok(())
}

/// Imports secret keys from the provided file or directory.
///
/// If provided path is a file, ASCII-armored secret key is read from the file
/// and set as the default key.
///
/// If provided path is a directory, all files with .asc extension
/// containing secret keys are imported and the last successfully
/// imported which does not contain the string "legacy" in its filename
/// is set as the default.
#[expect(clippy::arithmetic_side_effects)]
async fn import_self_keys(context: &Context, path: &Path) -> Result<()> {
    let attr = tokio::fs::metadata(path).await?;

    if attr.is_file() {
        info!(
            context,
            "Importing secret key from {} as the default key.",
            path.display()
        );
        import_secret_key(context, path).await?;
        return Ok(());
    }

    let mut imported_cnt = 0;

    let mut dir_handle = tokio::fs::read_dir(&path).await?;
    while let Ok(Some(entry)) = dir_handle.next_entry().await {
        let entry_fn = entry.file_name();
        let name_f = entry_fn.to_string_lossy();
        let path_plus_name = path.join(&entry_fn);
        if let Some(suffix) = get_filesuffix_lc(&name_f) {
            if suffix != "asc" {
                continue;
            }
        } else {
            continue;
        };
        info!(
            context,
            "Considering key file: {}.",
            path_plus_name.display()
        );

        if let Err(err) = import_secret_key(context, &path_plus_name).await {
            warn!(
                context,
                "Failed to import secret key from {}: {:#}.",
                path_plus_name.display(),
                err
            );
            continue;
        }

        imported_cnt += 1;
    }
    ensure!(
        imported_cnt > 0,
        "No private keys found in {}.",
        path.display()
    );
    Ok(())
}

#[expect(clippy::arithmetic_side_effects)]
async fn export_self_keys(context: &Context, dir: &Path) -> Result<()> {
    let mut export_errors = 0;

    let keys = context
        .sql
        .query_map_vec(
            "SELECT id, private_key, id=(SELECT value FROM config WHERE keyname='key_id') FROM keypairs;",
            (),
            |row| {
                let id = row.get(0)?;
                let private_key_blob: Vec<u8> = row.get(1)?;
                let private_key = SignedSecretKey::from_slice(&private_key_blob);
                let is_default: i32 = row.get(2)?;

                Ok((id, private_key, is_default))
            },
        )
        .await?;
    for (id, private_key, is_default) in keys {
        let id = (is_default == 0).then_some(id);

        let Ok(private_key) = private_key else {
            export_errors += 1;
            continue;
        };

        if let Err(err) = export_key_to_asc_file(context, dir, id, &private_key).await {
            error!(context, "Failed to export private key: {:#}.", err);
            export_errors += 1;
        }

        let public_key = private_key.to_public_key();

        if let Err(err) = export_key_to_asc_file(context, dir, id, &public_key).await {
            error!(context, "Failed to export public key: {:#}.", err);
            export_errors += 1;
        }
    }

    ensure!(export_errors == 0, "errors while exporting keys");
    Ok(())
}

/// Returns the exported key file name inside `dir`.
async fn export_key_to_asc_file<T>(
    context: &Context,
    dir: &Path,
    id: Option<i64>,
    key: &T,
) -> Result<String>
where
    T: DcKey,
{
    let file_name = {
        let kind = match T::is_private() {
            false => "public",
            true => "private",
        };
        let id = id.map_or("default".into(), |i| i.to_string());
        let fp = key.dc_fingerprint().hex();
        format!("{kind}-key-{id}-{fp}.asc")
    };
    let path = dir.join(&file_name);
    info!(context, "Exporting key to {}.", path.display());

    // Delete the file if it already exists.
    delete_file(context, &path).await.ok();

    let content = key.to_asc().into_bytes();
    write_file(context, &path, &content)
        .await
        .with_context(|| format!("cannot write key to {}", path.display()))?;
    context.emit_event(EventType::ImexFileWritten(path));
    Ok(file_name)
}

''',
    ),
    dict(
        id="#selfkeys test import (imex.rs)",
        file="core/src/imex.rs",
        applied="TestContextManager, alice_keypair",
        anchor="    use crate::test_utils::{TestContext, TestContextManager};\n",
        where="replace",
        text="    use crate::test_utils::{TestContext, TestContextManager, alice_keypair};\n",
    ),
    dict(
        id="#selfkeys tests (imex.rs)",
        file="core/src/imex.rs",
        applied="fn test_export_public_key_to_asc_file()",
        anchor="""    #[tokio::test(flavor = \"multi_thread\", worker_threads = 2)]
    async fn test_export_and_import_backup() -> Result<()> {
""",
        where="before",
        text=r'''    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_export_public_key_to_asc_file() {
        let context = TestContext::new().await;
        let key = alice_keypair().to_public_key();
        let blobdir = Path::new("$BLOBDIR");
        let filename = export_key_to_asc_file(&context.ctx, blobdir, None, &key)
            .await
            .unwrap();
        assert!(filename.starts_with("public-key-default-"));
        assert!(filename.ends_with(".asc"));
        let blobdir = context.ctx.get_blobdir().to_str().unwrap();
        let filename = format!("{blobdir}/{filename}");
        let bytes = tokio::fs::read(&filename).await.unwrap();

        assert_eq!(bytes, key.to_asc().into_bytes());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_import_private_key_exported_to_asc_file() {
        let context = TestContext::new().await;
        let key = alice_keypair();
        let blobdir = Path::new("$BLOBDIR");
        let filename = export_key_to_asc_file(&context.ctx, blobdir, None, &key)
            .await
            .unwrap();
        let fingerprint = filename
            .strip_prefix("private-key-default-")
            .unwrap()
            .strip_suffix(".asc")
            .unwrap();
        assert_eq!(fingerprint, key.dc_fingerprint().hex());
        let blobdir = context.ctx.get_blobdir().to_str().unwrap();
        let filename = format!("{blobdir}/{filename}");
        let bytes = tokio::fs::read(&filename).await.unwrap();

        assert_eq!(bytes, key.to_asc().into_bytes());

        let alice = &TestContext::new().await;
        if let Err(err) = imex(alice, ImexMode::ImportSelfKeys, Path::new(&filename), None).await {
            panic!("got error on import: {err:#}");
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_export_and_import_key_from_dir() {
        let export_dir = tempfile::tempdir().unwrap();

        let context = TestContext::new_alice().await;
        if let Err(err) = imex(
            &context.ctx,
            ImexMode::ExportSelfKeys,
            export_dir.path(),
            None,
        )
        .await
        {
            panic!("got error on export: {err:#}");
        }

        let context2 = TestContext::new().await;
        if let Err(err) = imex(
            &context2.ctx,
            ImexMode::ImportSelfKeys,
            export_dir.path(),
            None,
        )
        .await
        {
            panic!("got error on import: {err:#}");
        }
        context2.assert_warn("Failed to import secret key").await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_import_second_key() -> Result<()> {
        let alice = &TestContext::new_alice().await;
        let chat = alice.create_chat(alice).await;
        let sent = alice.send_text(chat.id, "Encrypted with old key").await;
        let export_dir = tempfile::tempdir()?;

        let alice = &TestContext::new().await;
        alice.configure_addr("alice@example.org").await;
        imex(alice, ImexMode::ExportSelfKeys, export_dir.path(), None).await?;

        let alice = &TestContext::new_alice().await;
        let old_key = key::load_self_secret_key(alice).await?;

        assert!(
            imex(alice, ImexMode::ImportSelfKeys, export_dir.path(), None)
                .await
                .is_err()
        );

        // Importing a second key is not allowed anymore,
        // even as a non-default key.
        assert_eq!(key::load_self_secret_key(alice).await?, old_key);

        let msg = alice.recv_msg(&sent).await;
        assert!(msg.get_showpadlock());
        assert_eq!(msg.chat_id, alice.get_self_chat().await.id);
        assert_eq!(msg.get_text(), "Encrypted with old key");

        alice
            .assert_warns_or_errors(&[
                "Failed to import key because we already have a key",
                "rPGP error: unexpected block type: PGP PUBLIC KEY BLOCK",
                "IMEX failed to complete",
                "No private keys found in",
            ])
            .await;

        Ok(())
    }

''',
    ),
    dict(
        id="#selfkeys key_armor_options (key.rs)",
        file="core/src/key.rs",
        applied="fn key_armor_options()",
        anchor="use crate::tools::{self, time_elapsed};\n",
        where="after",
        text="""
fn key_armor_options() -> pgp::composed::ArmorOptions<'static> {
    pgp::composed::ArmorOptions {
        headers: None,

        // Explicitly disable optional CRC24 footer.
        // It is enabled by default as of version 0.21.1 of rPGP.
        include_checksum: false,
    }
}
""",
    ),
    dict(
        id="#selfkeys DcKey::to_asc (key.rs)",
        file="core/src/key.rs",
        applied="fn to_asc(&self) -> String;",
        anchor="    /// The fingerprint for the key.\n    fn dc_fingerprint(&self) -> Fingerprint;\n",
        where="before",
        text="""    /// Serialise the key to ASCII-armored representation.
    // Since .to_armored_string() are actual methods on SignedPublicKey and
    // SignedSecretKey we can not generically implement this.
    fn to_asc(&self) -> String;

""",
    ),
    dict(
        id="#selfkeys SignedPublicKey::to_asc (key.rs)",
        file="core/src/key.rs",
        applied="impl DcKey for SignedPublicKey {\n    fn to_asc(&self) -> String {",
        anchor="impl DcKey for SignedPublicKey {\n    fn is_private() -> bool {\n",
        where="replace",
        text="""impl DcKey for SignedPublicKey {
    fn to_asc(&self) -> String {
        // Not using .to_armored_string() to make clear *why* it is
        // safe to ignore this error.
        // Because we write to a Vec<u8> the io::Write impls never
        // fail and we can hide this error.
        let mut buf = Vec::new();
        self.to_armored_writer(&mut buf, key_armor_options())
            .unwrap_or_default();
        std::string::String::from_utf8(buf).unwrap_or_default()
    }

    fn is_private() -> bool {
""",
    ),
    dict(
        id="#selfkeys SignedSecretKey::to_asc (key.rs)",
        file="core/src/key.rs",
        applied="impl DcKey for SignedSecretKey {\n    fn to_asc(&self) -> String {",
        anchor="impl DcKey for SignedSecretKey {\n    fn is_private() -> bool {\n",
        where="replace",
        text="""impl DcKey for SignedSecretKey {
    fn to_asc(&self) -> String {
        // Not using .to_armored_string() to make clear *why* it is
        // safe to do these unwraps.
        // Because we write to a Vec<u8> the io::Write impls never
        // fail and we can hide this error.  The string is always ASCII.
        let mut buf = Vec::new();
        self.to_armored_writer(&mut buf, key_armor_options())
            .unwrap_or_default();
        std::string::String::from_utf8(buf).unwrap_or_default()
    }

    fn is_private() -> bool {
""",
    ),
    dict(
        id="#selfkeys to_asc roundtrip test (key.rs)",
        file="core/src/key.rs",
        applied="fn test_asc_roundtrip()",
        anchor="    #[test]\n    fn test_from_slice_roundtrip() {\n",
        where="before",
        text="""    #[test]
    fn test_asc_roundtrip() {
        let key = KEYPAIR.clone().to_public_key();
        let asc = key.to_asc();
        let key2 = SignedPublicKey::from_asc(&asc).unwrap();
        assert_eq!(key, key2);

        let key = KEYPAIR.clone();
        let asc = key.to_asc();
        let key2 = SignedSecretKey::from_asc(&asc).unwrap();
        assert_eq!(key, key2);
    }

""",
    ),
    dict(
        id="#selfkeys write_file (tools.rs)",
        file="core/src/tools.rs",
        applied="pub(crate) async fn write_file(",
        anchor="/// Reads the file and returns its context as a byte vector.\n",
        where="before",
        text=r'''/// Write a the given content to provided file path.
pub(crate) async fn write_file(
    context: &Context,
    path: &Path,
    buf: &[u8],
) -> Result<(), io::Error> {
    let path_abs = get_abs_path(context, path);
    fs::write(&path_abs, buf).await.map_err(|err| {
        warn!(
            context,
            "Cannot write {} bytes to \"{}\": {}",
            buf.len(),
            path.display(),
            err
        );
        err
    })
}

''',
    ),
    dict(
        id="#selfkeys export_self_keys rpc (api.rs)",
        file="core/deltachat-jsonrpc/src/api.rs",
        applied="async fn export_self_keys(",
        anchor="    /// Returns the message IDs of all _fresh_ messages of any chat.\n",
        where="before",
        text="""    async fn export_self_keys(
        &self,
        account_id: u32,
        path: String,
        passphrase: Option<String>,
    ) -> Result<()> {
        let ctx = self.get_context(account_id).await?;
        imex::imex(
            &ctx,
            imex::ImexMode::ExportSelfKeys,
            path.as_ref(),
            passphrase,
        )
        .await
    }

    async fn import_self_keys(
        &self,
        account_id: u32,
        path: String,
        passphrase: Option<String>,
    ) -> Result<()> {
        let ctx = self.get_context(account_id).await?;
        imex::imex(
            &ctx,
            imex::ImexMode::ImportSelfKeys,
            path.as_ref(),
            passphrase,
        )
        .await
    }

""",
    ),

    dict(
        id='#accept core/src/imex.rs #1',
        file='core/src/imex.rs',
        applied='pub use transfer::{BackupAcceptor, BackupProvider, get_backup, send_backup};',
        anchor="""pub use transfer::{BackupProvider, get_backup};
""",
        where='replace',
        text="""pub use transfer::{BackupAcceptor, BackupProvider, get_backup, send_backup};
""",
    ),
    dict(
        id='#accept core/src/qr.rs #1',
        file='core/src/qr.rs',
        applied='/// Receiver-shows-QR transfer. The device that displays this code is empty',
        anchor="""/// Backup transfer based on iroh-net.
pub(crate) const DCBACKUP_SCHEME_PREFIX: &str = "DCBACKUP";

/// Version written to Backups and Backup-QR-Codes.
/// Imports will fail when they have a larger version.
pub(crate) const DCBACKUP_VERSION: i32 = 5;
""",
        where='after',
        text="""
/// Receiver-shows-QR transfer. The device that displays this code is empty
/// and waiting. The device that scans it pushes its profile. Not a DCBACKUP:
/// that scheme is the opposite direction (the shower is the profile).
pub(crate) const DCACCEPT_SCHEME_PREFIX: &str = "DCACCEPT";

/// Version written into DCACCEPT QR codes.
pub(crate) const DCACCEPT_VERSION: i32 = 1;
""",
    ),
    dict(
        id='#accept core/src/qr.rs #2',
        file='core/src/qr.rs',
        applied='/// An empty device is listening. The scanner should push its profile',
        anchor="""    /// Provides a backup that can be retrieved using iroh-net based backup transfer protocol.
    Backup2 {
        /// Iroh node address.
        node_addr: iroh::NodeAddr,

        /// Authentication token.
""",
        where='after',
        text="""        auth_token: String,
    },

    /// An empty device is listening. The scanner should push its profile
    /// ([`crate::imex::send_backup`]). The listener imports it
    /// ([`crate::imex::BackupAcceptor`]).
    AcceptBackup {
        /// Iroh node address of the device waiting to receive.
        node_addr: iroh::NodeAddr,

        /// Authentication token the sender must present.
""",
    ),
    dict(
        id='#accept core/src/qr.rs #3',
        file='core/src/qr.rs',
        applied='} else if starts_with_ignore_case(qr, DCACCEPT_SCHEME_PREFIX) {',
        anchor="""    } else if starts_with_ignore_case(qr, DCLOGIN_SCHEME) {
        dclogin_scheme::decode_login(qr)?
    } else if starts_with_ignore_case(qr, TG_SOCKS_SCHEME) {
        decode_tg_socks_proxy(context, qr)?
    } else if qr.starts_with(SHADOWSOCKS_SCHEME) {
        decode_shadowsocks_proxy(qr)?
""",
        where='after',
        text="""    } else if starts_with_ignore_case(qr, DCACCEPT_SCHEME_PREFIX) {
        decode_accept(qr)?
""",
    ),
    dict(
        id='#accept core/src/qr.rs #4',
        file='core/src/qr.rs',
        applied='/// Formats the text of the [`Qr::AcceptBackup`] variant.',
        anchor="""            let node_addr = serde_json::to_string(node_addr)?;
            Ok(format!(
                "{DCBACKUP_SCHEME_PREFIX}{DCBACKUP_VERSION}:{auth_token}&{node_addr}"
            ))
        }
        _ => Err(anyhow!("Not a backup QR code")),
""",
        where='after',
        text="""    }
}

/// Formats the text of the [`Qr::AcceptBackup`] variant.
pub fn format_accept(qr: &Qr) -> Result<String> {
    match qr {
        Qr::AcceptBackup {
            node_addr,
            auth_token,
        } => {
            let node_addr = serde_json::to_string(node_addr)?;
            Ok(format!(
                "{DCACCEPT_SCHEME_PREFIX}{DCACCEPT_VERSION}:{auth_token}&{node_addr}"
            ))
        }
        _ => Err(anyhow!("Not an accept-backup QR code")),
""",
    ),
    dict(
        id='#accept core/src/qr.rs #5',
        file='core/src/qr.rs',
        applied='/// Decodes a `DCACCEPT` QR code (receiver is showing it, sender scans).',
        anchor="""    Ok(Qr::Backup2 {
        node_addr,
        auth_token,
    })
}

""",
        where='after',
        text="""/// Decodes a `DCACCEPT` QR code (receiver is showing it, sender scans).
fn decode_accept(qr: &str) -> Result<Qr> {
    let prefix = DCACCEPT_SCHEME_PREFIX.to_ascii_lowercase();
    let version_and_payload = qr
        .get(prefix.len()..)
        .filter(|_| qr.to_ascii_lowercase().starts_with(&prefix))
        .ok_or_else(|| anyhow!("Invalid DCACCEPT scheme"))?;
    let (version, payload) = version_and_payload
        .split_once(':')
        .context("DCACCEPT scheme separator missing")?;
    let version: i32 = version.parse().context("Not a valid number")?;
    if version > DCACCEPT_VERSION {
        return Ok(Qr::BackupTooNew {});
    }

    let (auth_token, node_addr) = payload
        .split_once('&')
        .context("Accept QR code has no separator")?;
    let auth_token = auth_token.to_string();
    let node_addr = serde_json::from_str::<iroh::NodeAddr>(node_addr)
        .context("Invalid node addr in accept QR code")?;

    Ok(Qr::AcceptBackup {
        node_addr,
        auth_token,
    })
}

""",
    ),
    dict(
        id='#accept core/src/imex/transfer.rs #1',
        file='core/src/imex/transfer.rs',
        applied='//! The accept flow reverses who listens. [`BackupAcceptor`] (an unconfigured',
        anchor="""//! Provider verifies received authentication token,
//! sends the size of all files in a backup (database and all blobs)
//! as an unsigned 64-bit big endian integer and streams the backup in tar format.
//! Getter receives the backup and acknowledges successful reception
//! by sending a single byte.
//! Provider closes the endpoint after receiving an acknowledgment.
""",
        where='after',
        text="""//!
//! The accept flow reverses who listens. [`BackupAcceptor`] (an unconfigured
//! account) binds, and its `DCACCEPT` QR is what the other device scans.
//! [`send_backup`] on the configured account connects and writes the same
//! size prefix plus tar. The scanner confirms first: this uploads the
//! profile, including keys.
""",
    ),
    dict(
        id='#accept core/src/imex/transfer.rs #2',
        file='core/src/imex/transfer.rs',
        applied='use anyhow::{Context as _, Result, bail, ensure, format_err};',
        anchor="""use anyhow::{Context as _, Result, bail, format_err};
""",
        where='replace',
        text="""use anyhow::{Context as _, Result, bail, ensure, format_err};
""",
    ),
    dict(
        id='#accept core/src/imex/transfer.rs #3',
        file='core/src/imex/transfer.rs',
        applied='/// ALPN for the reversed transfer: the listener is empty and receives a push.',
        anchor="""    DBFILE_BACKUP_NAME, export_backup_stream, export_database, export_database_stream,
    import_backup_stream,
};

/// ALPN protocol identifier for the backup transfer protocol.
const BACKUP_ALPN: &[u8] = b"/deltachat/backup";
""",
        where='after',
        text="""
/// ALPN for the reversed transfer: the listener is empty and receives a push.
const ACCEPT_ALPN: &[u8] = b"/deltachat/backup-accept";
""",
    ),
    dict(
        id='#accept core/src/imex/transfer.rs #4',
        file='core/src/imex/transfer.rs',
        applied='/// Listens on an unconfigured account so another device can push its profile.',
        anchor="""        }
        _ => bail!("QR code for backup must be of type DCBACKUP2"),
    }
    Ok(())
}

""",
        where='after',
        text="""/// Listens on an unconfigured account so another device can push its profile.
///
/// The QR from [`BackupAcceptor::qr`] is shown on this device. The other
/// device scans it and calls [`send_backup`].
#[derive(Debug)]
pub struct BackupAcceptor {
    /// iroh endpoint.
    _endpoint: Endpoint,

    /// iroh address.
    node_addr: iroh::NodeAddr,

    /// Authentication token the sender must present.
    auth_token: String,

    /// Handle for the task accepting the pushed backup.
    handle: JoinHandle<Result<()>>,

    /// Guard to cancel the acceptor on drop.
    _drop_guard: tokio_util::sync::DropGuard,
}

impl BackupAcceptor {
    /// Binds a listener. The account must be unconfigured and idle.
    pub async fn prepare(context: &Context) -> Result<Self> {
        ensure!(
            !context.is_configured().await?,
            "Cannot receive a profile into an account in use"
        );
        let endpoint = Box::pin(
            Endpoint::builder()
                .tls_x509()
                .alpns(vec![ACCEPT_ALPN.to_vec()])
                .relay_mode(RelayMode::Disabled)
                .bind(),
        )
        .await?;
        let node_addr = endpoint.node_addr().await?;
        let cancel_token = context.alloc_ongoing().await?;
        let auth_token = create_id();
        let drop_token = CancellationToken::new();
        let handle = {
            let context = context.clone();
            let drop_token = drop_token.clone();
            let endpoint = endpoint.clone();
            let auth_token = auth_token.clone();
            tokio::spawn(async move {
                let res = Self::accept_loop(
                    context.clone(),
                    endpoint,
                    auth_token,
                    cancel_token,
                    drop_token,
                )
                .await;
                info!(context, "Finished accept-backup loop.");
                res
            })
        };
        Ok(Self {
            _endpoint: endpoint,
            node_addr,
            auth_token,
            handle,
            _drop_guard: drop_token.drop_guard(),
        })
    }

    /// `Ok(true)` once a backup was imported. `Ok(false)` on a bad token so
    /// the listener keeps waiting. A wrong guess must not finish the transfer.
    async fn handle_connection(
        context: Context,
        conn: iroh::endpoint::Connecting,
        auth_token: String,
    ) -> Result<bool> {
        let conn = conn.await?;
        let (mut send_stream, mut recv_stream) = conn.accept_bi().await?;
        let mut received_auth_token = vec![0u8; auth_token.len()];
        recv_stream.read_exact(&mut received_auth_token).await?;
        if received_auth_token.as_slice() != auth_token.as_bytes() {
            warn!(context, "Received wrong backup authentication token.");
            return Ok(false);
        }
        info!(context, "Received valid backup authentication token.");
        context.emit_event(EventType::ImexProgress(1));
        let mut file_size_buf = [0u8; 8];
        recv_stream.read_exact(&mut file_size_buf).await?;
        let file_size = u64::from_be_bytes(file_size_buf);
        import_backup_stream(&context, recv_stream, file_size, String::new())
            .await
            .context("Failed to import backup from QUIC stream")?;
        info!(context, "Finished importing pushed backup.");
        context.emit_event(EventType::ImexProgress(1000));
        // The profile is already imported. Keep the stream until the sender
        // has read the ack; closing first surfaces as "closed by peer".
        send_stream.write_all(b".").await.ok();
        send_stream.finish().ok();
        _ = send_stream.stopped().await;
        Ok(true)
    }

    async fn accept_loop(
        context: Context,
        endpoint: Endpoint,
        auth_token: String,
        cancel_token: async_channel::Receiver<()>,
        drop_token: CancellationToken,
    ) -> Result<()> {
        let mut result = Ok(());
        loop {
            tokio::select! {
                biased;

                conn = endpoint.accept() => {
                    if let Some(conn) = conn {
                        let conn = match conn.accept() {
                            Ok(conn) => conn,
                            Err(err) => {
                                warn!(context, "Failed to accept iroh connection: {err:#}.");
                                continue;
                            }
                        };
                        let context = context.clone();
                        let auth_token = auth_token.clone();
                        match Self::handle_connection(context.clone(), conn, auth_token).race(
                            async {
                                cancel_token.recv().await.ok();
                                Err(format_err!("Backup reception canceled"))
                            }
                        ).race(
                            async {
                                drop_token.cancelled().await;
                                Err(format_err!("Backup acceptor dropped"))
                            }
                        ).await {
                            Ok(true) => {
                                info!(context, "Pushed backup imported.");
                                break;
                            }
                            Ok(false) => continue,
                            Err(err) => {
                                error!(context, "Error while receiving pushed backup: {err:#}.");
                                context.emit_event(EventType::ImexProgress(0));
                                result = Err(err);
                                break;
                            }
                        }
                    } else {
                        result = Err(format_err!("Backup acceptor endpoint closed"));
                        break;
                    }
                }
                _ = cancel_token.recv() => {
                    info!(context, "Accept-backup canceled, stopping accept loop.");
                    context.emit_event(EventType::ImexProgress(0));
                    result = Err(format_err!("Backup reception canceled"));
                    break;
                }
                _ = drop_token.cancelled() => {
                    info!(context, "Accept-backup dropped, stopping accept loop.");
                    context.emit_event(EventType::ImexProgress(0));
                    result = Err(format_err!("Backup acceptor dropped"));
                    break;
                }
            }
        }
        context.free_ongoing().await;
        result
    }

    /// QR the waiting device shows. Pass it to [`send_backup`] on the sender.
    pub fn qr(&self) -> Qr {
        Qr::AcceptBackup {
            node_addr: self.node_addr.clone(),
            auth_token: self.auth_token.clone(),
        }
    }
}

impl Future for BackupAcceptor {
    type Output = Result<()>;

    fn poll(mut self: Pin<&mut Self>, cx: &mut std::task::Context<'_>) -> Poll<Self::Output> {
        Pin::new(&mut self.handle).poll(cx)?
    }
}

/// Pushes this configured account's profile to a device showing a DCACCEPT QR.
///
/// Stops IO for the duration of the export, same as [`BackupProvider`].
/// Cancel with the ongoing-process token.
pub async fn send_backup(context: &Context, qr: Qr) -> Result<()> {
    let (node_addr, auth_token) = match qr {
        Qr::AcceptBackup {
            node_addr,
            auth_token,
        } => (node_addr, auth_token),
        _ => bail!("QR code for sending a profile must be of type DCACCEPT"),
    };
    ensure!(
        context.is_configured().await?,
        "This device has no profile to send"
    );
    let cancel_token = context.alloc_ongoing().await?;
    let paused_guard = context.scheduler.pause(context).await?;
    let res = send_backup_inner(context, node_addr, auth_token)
        .race(async {
            cancel_token.recv().await.ok();
            Err(format_err!("Backup send canceled"))
        })
        .await;
    drop(paused_guard);
    if let Err(ref res) = res {
        error!(context, "{:#}", res);
        context.emit_event(EventType::ImexProgress(0));
    }
    context.free_ongoing().await;
    res
}

async fn send_backup_inner(
    context: &Context,
    node_addr: iroh::NodeAddr,
    auth_token: String,
) -> Result<()> {
    key::ensure_secret_key_exists(context)
        .await
        .context("Cannot create private key or private key not available")?;

    let context_dir = context
        .get_blobdir()
        .parent()
        .context("Context dir not found")?;
    let dbfile = context_dir.join(DBFILE_BACKUP_NAME);
    if fs::metadata(&dbfile).await.is_ok() {
        fs::remove_file(&dbfile).await?;
    }
    let dbfile = TempPathGuard::new(dbfile);
    export_database(context, &dbfile, String::new())
        .await
        .context("Database export failed")?;

    let blobdir = BlobDirContents::new(context).await?;
    let mut file_size = dbfile.metadata()?.len();
    for blob in blobdir.iter() {
        file_size = file_size
            .checked_add(blob.plaintext_len(context)?)
            .context("File size overflow")?;
    }

    let mut transport_config = iroh::endpoint::TransportConfig::default();
    transport_config.max_idle_timeout(Some(Duration::from_secs(60).try_into()?));
    let endpoint = Box::pin(
        Endpoint::builder()
            .tls_x509()
            .relay_mode(RelayMode::Disabled)
            .transport_config(transport_config)
            .bind(),
    )
    .await?;
    let conn = endpoint.connect(node_addr, ACCEPT_ALPN).await?;
    let (mut send_stream, mut recv_stream) = conn.open_bi().await?;
    info!(context, "Sending backup authentication token.");
    send_stream.write_all(auth_token.as_bytes()).await?;
    send_stream.write_all(&file_size.to_be_bytes()).await?;
    context.emit_event(EventType::ImexProgress(1));
    export_backup_stream(context, &dbfile, blobdir, send_stream, file_size)
        .await
        .context("Failed to write backup into QUIC stream")?;
    info!(context, "Waiting for acknowledgment.");
    let mut buf = [0u8; 1];
    recv_stream.read_exact(&mut buf).await?;
    info!(context, "Received backup reception acknowledgement.");
    context.emit_event(EventType::ImexProgress(1000));

    let timestamp = time();
    let mut msg = Message::new_text(backup_transfer_msg_body(context));
    let msg_id =
        add_device_msg_with_importance(context, None, Some(&mut msg), false, timestamp).await?;
    context
        .set_config_internal(
            Config::BackupTransferTimestamp,
            Some(&timestamp.to_string()),
        )
        .await?;
    context
        .set_config_internal(
            Config::BackupTransferMsgId,
            Some(&msg_id.to_u32().to_string()),
        )
        .await?;
    Ok(())
}

""",
    ),
    dict(
        id='#accept core/src/imex/transfer.rs #5',
        file='core/src/imex/transfer.rs',
        applied='/// Empty device shows the QR. The device that has the profile scans and pushes.',
        anchor="""    use crate::message::{Viewtype, delete_msgs};
    use crate::sql::housekeeping;
    use crate::test_utils::TestContextManager;
    use crate::tools::SystemTime;

    use super::*;
""",
        where='after',
        text="""
    /// Empty device shows the QR. The device that has the profile scans and pushes.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_accept_backup() -> Result<()> {
        let mut tcm = TestContextManager::new();
        let ctx0 = tcm.alice().await;
        let self_chat = ctx0.get_self_chat().await;
        let mut msg = Message::new_text("from the phone".to_string());
        send_msg(&ctx0, self_chat.id, &mut msg).await.unwrap();

        let ctx1 = tcm.unconfigured().await;
        let acceptor = BackupAcceptor::prepare(&ctx1).await.unwrap();
        let text = crate::qr::format_accept(&acceptor.qr()).unwrap();
        assert!(text.starts_with("DCACCEPT1:"));
        let parsed = crate::qr::check_qr(&ctx0, &text).await.unwrap();
        send_backup(&ctx0, parsed).await.unwrap();
        tokio::time::timeout(Duration::from_secs(30), acceptor)
            .await
            .expect("timed out")
            .expect("error in acceptor");

        let self_chat = ctx1.get_self_chat().await;
        let msgs = get_chat_msgs(&ctx1, self_chat.id).await.unwrap();
        let ChatItem::Message { msg_id } = msgs.first().unwrap() else {
            panic!("wrong chat item");
        };
        let msg = Message::load_from_db(&ctx1, *msg_id).await.unwrap();
        assert_eq!(msg.get_text(), "from the phone");
        Ok(())
    }
""",
    ),
    dict(
        id='#accept core/deltachat-jsonrpc/src/api.rs #1',
        file='core/deltachat-jsonrpc/src/api.rs',
        applied='/// The QR for the current [`CommandApi::accept_backup`] call.',
        anchor="""struct AccountState {
    /// The Qr code for current [`CommandApi::provide_backup`] call.
    ///
    /// If there is currently is a call to [`CommandApi::provide_backup`] this will be
    /// `Some`, otherwise `None`.
    backup_provider_qr: watch::Sender<Option<Qr>>,
""",
        where='after',
        text="""
    /// The QR for the current [`CommandApi::accept_backup`] call.
    accept_backup_qr: watch::Sender<Option<Qr>>,
""",
    ),
    dict(
        id='#accept core/deltachat-jsonrpc/src/api.rs #2',
        file='core/deltachat-jsonrpc/src/api.rs',
        applied='accept_backup_qr: watch::Sender::new(None),',
        anchor="""
impl Default for AccountState {
    fn default() -> Self {
        let tx = watch::Sender::new(None);
        Self {
            backup_provider_qr: tx,
""",
        where='after',
        text="""            accept_backup_qr: watch::Sender::new(None),
""",
    ),
    dict(
        id='#accept core/deltachat-jsonrpc/src/api.rs #3',
        file='core/deltachat-jsonrpc/src/api.rs',
        applied='async fn inner_get_accept_backup_qr(&self, account_id: u32) -> Result<Qr> {',
        anchor="""        loop {
            if let Some(qr) = receiver.borrow_and_update().clone() {
                return Ok(qr);
            }
            if receiver.changed().await.is_err() {
                bail!("No backup being provided (account state dropped)");
""",
        where='after',
        text="""            }
        }
    }

    async fn inner_get_accept_backup_qr(&self, account_id: u32) -> Result<Qr> {
        let mut receiver = self
            .with_state(account_id, |state| state.accept_backup_qr.subscribe())
            .await;

        loop {
            if let Some(qr) = receiver.borrow_and_update().clone() {
                return Ok(qr);
            }
            if receiver.changed().await.is_err() {
                bail!("No profile being accepted (account state dropped)");
""",
    ),
    dict(
        id='#accept core/deltachat-jsonrpc/src/api.rs #4',
        file='core/deltachat-jsonrpc/src/api.rs',
        applied='/// Listens on this unconfigured account and shows a QR the other device scans',
        anchor="""        let ctx = self.get_context(account_id).await?;
        let qr = qr::check_qr(&ctx, &qr_text).await?;
        imex::get_backup(&ctx, qr).await?;
        Ok(())
    }

""",
        where='after',
        text="""    /// Listens on this unconfigured account and shows a QR the other device scans
    /// to push its profile here.
    ///
    /// The account must not already be configured. Success or failure is the
    /// `ImexProgress` event (`1000` or `0`). Returns once a profile has been
    /// imported, or the process is canceled.
    ///
    /// Call [`CommandApi::start_io`] after a successful import.
    async fn accept_backup(&self, account_id: u32) -> Result<()> {
        let ctx = self.get_context(account_id).await?;
        let acceptor = imex::BackupAcceptor::prepare(&ctx).await?;
        self.with_state(account_id, |state| {
            state.accept_backup_qr.send_replace(Some(acceptor.qr()));
        })
        .await;
        let res = acceptor.await;
        self.with_state(account_id, |state| {
            state.accept_backup_qr.send_replace(None);
        })
        .await;
        res
    }

    /// Text of the QR for the running [`CommandApi::accept_backup`].
    ///
    /// Blocks until the listener is ready, then fails after 60 seconds.
    async fn get_accept_backup_qr(&self, account_id: u32) -> Result<String> {
        let qr = tokio::time::timeout(
            Duration::from_secs(60),
            self.inner_get_accept_backup_qr(account_id),
        )
        .await
        .context("Accept-backup listener did not start in time")?
        .context("Failed to get accept-backup QR code")?;
        qr::format_accept(&qr)
    }

    /// SVG of the QR for the running [`CommandApi::accept_backup`].
    async fn get_accept_backup_qr_svg(&self, account_id: u32) -> Result<String> {
        let ctx = self.get_context(account_id).await?;
        let qr = tokio::time::timeout(
            Duration::from_secs(60),
            self.inner_get_accept_backup_qr(account_id),
        )
        .await
        .context("Accept-backup listener did not start in time")?
        .context("Failed to get accept-backup QR code")?;
        let text = qr::format_accept(&qr)?;
        create_qr_svg(&ctx, &text).await
    }

    /// Pushes this account's profile to a device showing a DCACCEPT QR.
    ///
    /// The account must already be configured. This stops IO while the
    /// export runs and starts it again afterwards.
    async fn send_backup(&self, account_id: u32, qr_text: String) -> Result<()> {
        let ctx = self.get_context(account_id).await?;
        let qr = qr::check_qr(&ctx, &qr_text).await?;
        imex::send_backup(&ctx, qr).await?;
        Ok(())
    }

""",
    ),
    dict(
        id='#accept core/deltachat-jsonrpc/src/api/types/qr.rs #1',
        file='core/deltachat-jsonrpc/src/api/types/qr.rs',
        applied='/// Empty device is waiting. The scanner should push its profile.',
        anchor="""    },
    /// Provides a backup that can be retrieved using iroh-net based backup transfer protocol.
    Backup2 {
        /// Authentication token.
        auth_token: String,
        /// Iroh node address.
""",
        where='after',
        text="""        node_addr: String,
    },
    /// Empty device is waiting. The scanner should push its profile.
    AcceptBackup {
        /// Authentication token.
        auth_token: String,
        /// Iroh node address of the waiting device.
""",
    ),
    dict(
        id='#accept core/deltachat-jsonrpc/src/api/types/qr.rs #2',
        file='core/deltachat-jsonrpc/src/api/types/qr.rs',
        applied='Qr::AcceptBackup {',
        anchor="""                ref node_addr,
                auth_token,
            } => QrObject::Backup2 {
                node_addr: serde_json::to_string(node_addr).unwrap_or_default(),
                auth_token,
            },
""",
        where='after',
        text="""            Qr::AcceptBackup {
                ref node_addr,
                auth_token,
            } => QrObject::AcceptBackup {
                node_addr: serde_json::to_string(node_addr).unwrap_or_default(),
                auth_token,
            },
""",
    ),
    dict(
        id='#accept core/deltachat-ffi/src/lot.rs #1',
        file='core/deltachat-ffi/src/lot.rs',
        applied='Qr::AcceptBackup { .. } => None,',
        anchor="""            Self::Qr(qr) => match qr {
                Qr::AskVerifyContact { .. } => None,
                Qr::AskVerifyGroup { grpname, .. } => Some(Cow::Borrowed(grpname)),
                Qr::AskJoinBroadcast { name, .. } => Some(Cow::Borrowed(name)),
                Qr::Account { domain } => Some(Cow::Borrowed(domain)),
                Qr::Backup2 { .. } => None,
""",
        where='after',
        text="""                Qr::AcceptBackup { .. } => None,
""",
    ),
    dict(
        id='#accept core/deltachat-ffi/src/lot.rs #2',
        file='core/deltachat-ffi/src/lot.rs',
        applied='// Not a pull backup. TooNew makes an old FFI client refuse it',
        anchor="""            Self::Qr(qr) => match qr {
                Qr::AskVerifyContact { .. } => LotState::QrAskVerifyContact,
                Qr::AskVerifyGroup { .. } => LotState::QrAskVerifyGroup,
                Qr::AskJoinBroadcast { .. } => LotState::QrAskJoinBroadcast,
                Qr::Account { .. } => LotState::QrAccount,
                Qr::Backup2 { .. } => LotState::QrBackup2,
""",
        where='after',
        text="""                // Not a pull backup. TooNew makes an old FFI client refuse it
                // instead of calling get_backup on a push ticket.
                Qr::AcceptBackup { .. } => LotState::QrBackupTooNew,
""",
    ),
    dict(
        id='#accept core/deltachat-ffi/src/lot.rs #3',
        file='core/deltachat-ffi/src/lot.rs',
        applied='Qr::AcceptBackup { .. } => Default::default(),',
        anchor="""            Self::Qr(qr) => match qr {
                Qr::AskVerifyContact { contact_id, .. } => contact_id.to_u32(),
                Qr::AskVerifyGroup { .. } => Default::default(),
                Qr::AskJoinBroadcast { .. } => Default::default(),
                Qr::Account { .. } => Default::default(),
                Qr::Backup2 { .. } => Default::default(),
""",
        where='after',
        text="""                Qr::AcceptBackup { .. } => Default::default(),
""",
    ),

    dict(
        id="#889 Velta-specific encrypted storage guidance (core/src/context.rs)",
        file="core/src/context.rs",
        applied="This profile uses Velta-only encrypted storage",
        anchor='                let mut msg = Message::new_text(\n                    "⚠️ This profile uses experimental database encryption \\\n                     that is no longer supported. The next version of Delta Chat will not open it.\\n\\n\\\n                     👉 To keep your chats:\\n\\n\\\n                     - Export a backup via \\"Settings / Chats / Export Backup\\"\\n\\n\\\n                     - In the profile switcher, choose \\"Add Profile / I Already Have a Profile / Restore from Backup\\" and select the backup\\n\\n\\\n                     - Only if this was successful, delete the old profile"\n                        .to_string(),\n                );',
        where="replace",
        text='                // Velta patch (#889, updated for #916): replace upstream\'s misleading experimental\n                // DB encryption warning with Velta-specific guidance.\n                let mut msg = Message::new_text(\n                    "ℹ️ This profile uses Velta-only encrypted storage (SQLCipher database + encrypted attachments).\\n\\n\\\n                     Velta still supports and opens this profile, and recommends keeping a recent full backup.\\n\\n\\\n                     Because Velta-only encrypted storage is not directly readable by stock Delta Chat, moving this profile to another client requires backup/restore migration."\n                        .to_string(),\n                );\n                // Velta #916: plaintext "standard" storage and its convert button are\n                // retired, so the notice no longer points at that flow. Profiles that\n                // stored the older notice (which named the retired convert button)\n                // get it rewritten in place; the label keeps it posted only once.\n                if chat::was_device_msg_ever_added(self, "encrypted-db-unsupported")\n                    .await\n                    .unwrap_or(false)\n                {\n                    let guidance = msg.get_text();\n                    self.sql\n                        .execute(\n                            "UPDATE msgs SET txt=?, txt_normalized=? \\\n                             WHERE from_id=? AND txt LIKE ?",\n                            (\n                                guidance.as_str(),\n                                tools::normalize_text(&guidance),\n                                ContactId::DEVICE,\n                                "%Convert to upstream-compatible storage%",\n                            ),\n                        )\n                        .await\n                        .log_err(self)\n                        .ok();\n                }'
    ),



    # ---- #896: karma picks the relay, the message clock decides when to give up. ----
    dict(
        id='#896 core/deltachat-jsonrpc/src/api.rs #1',
        file='core/deltachat-jsonrpc/src/api.rs',
        applied="    /// Velta #896: delete this device's relay scores and network salt.",
        anchor="""    ) -> Result<()> {
        let ctx = self.get_context(account_id).await?;
        chat::resend_msg_via(&ctx, MsgId::new(message_id), &addr).await
    }

    /// @deprecated as of 2026-04; use `send_msg` with `Viewtype::Sticker` instead.
    async fn send_sticker(
        &self,
        account_id: u32,
        chat_id: u32,
""",
        where='replace',
        text="""    ) -> Result<()> {
        let ctx = self.get_context(account_id).await?;
        chat::resend_msg_via(&ctx, MsgId::new(message_id), &addr).await
    }

    /// Velta #896: delete this device's relay scores and network salt.
    async fn reset_relay_karma(&self, account_id: u32) -> Result<()> {
        let ctx = self.get_context(account_id).await?;
        chat::velta_reset_relay_karma(&ctx).await
    }

    /// @deprecated as of 2026-04; use `send_msg` with `Viewtype::Sticker` instead.
    async fn send_sticker(
        &self,
        account_id: u32,
        chat_id: u32,
""",
    ),
    dict(
        id='#896 core/src/chat.rs #2',
        file='core/src/chat.rs',
        applied='        let outcome = send_msg_to_smtp(context, &mut smtp, rowid)',
        anchor="""    if rowids.is_empty() {
        return Ok(msg.id);
    }
    let mut smtp = crate::smtp::Smtp::new();
    for rowid in rowids {
        send_msg_to_smtp(context, &mut smtp, rowid)
            .await
            .context("failed to send message, queued for later sending")?;
    }
    context.emit_msgs_changed(msg.chat_id, msg.id);
    Ok(msg.id)
}

""",
        where='replace',
        text="""    if rowids.is_empty() {
        return Ok(msg.id);
    }
    let mut smtp = crate::smtp::Smtp::new();
    for rowid in rowids {
        let outcome = send_msg_to_smtp(context, &mut smtp, rowid)
            .await
            .context("failed to send message, queued for later sending")?;
        // Velta #896: `PermanentReject { code: 0 }` is the bound relay gone.
        // The queue row is deleted and the message already failed; nothing
        // is queued for later, so do not claim it was.
        if !matches!(
            outcome,
            crate::smtp::SendOutcome::Sent | crate::smtp::SendOutcome::PermanentReject { code: 0 }
        ) {
            bail!("failed to send message, queued for later sending");
        }
    }
    context.emit_msgs_changed(msg.chat_id, msg.id);
    Ok(msg.id)
}

""",
    ),
    dict(
        id='#896 core/src/chat.rs #3',
        file='core/src/chat.rs',
        applied="/// Velta #896: drop this device's relay scores, salt, dwell, and cooldowns.",
        anchor="""/// `addr` asks SMTP for the next relay after the one that last failed.
pub async fn resend_msg_via(context: &Context, msg_id: MsgId, addr: &str) -> Result<()> {
    crate::smtp::velta_resend_via(context, msg_id, addr).await
}

/// Resends given messages to a contact with fingerprint `to_fingerprint` or, if it's `None`, to
/// members of the corresponding chats.
///
/// `to_fingerprint` is only passed for `OutBroadcast` chats when a new member is added.
pub(crate) async fn resend_msgs_ext(
""",
        where='replace',
        text="""/// `addr` asks SMTP for the next relay after the one that last failed.
pub async fn resend_msg_via(context: &Context, msg_id: MsgId, addr: &str) -> Result<()> {
    crate::smtp::velta_resend_via(context, msg_id, addr).await
}

/// Velta #896: drop this device's relay scores, salt, dwell, and cooldowns.
pub async fn velta_reset_relay_karma(context: &Context) -> Result<()> {
    crate::smtp::velta_karma_reset(context).await
}

/// Resends given messages to a contact with fingerprint `to_fingerprint` or, if it's `None`, to
/// members of the corresponding chats.
///
/// `to_fingerprint` is only passed for `OutBroadcast` chats when a new member is added.
pub(crate) async fn resend_msgs_ext(
""",
    ),
    dict(
        id='#896 core/src/imex.rs #4',
        file='core/src/imex.rs',
        applied='            conn.execute("DROP TABLE IF EXISTS backup.velta_smtp_cooldown", [])',
        anchor="""            // Velta patch (#393): karma is local. The table holds salted
            // hashes of the route address; the salt makes those hashes
            // reversible for an IPv4. Neither leaves in a backup.
            conn.execute("DROP TABLE IF EXISTS backup.velta_smtp_karma", [])
                .context("failed to drop relay karma from backup")?;
            conn.execute(
                "DELETE FROM backup.config                  WHERE keyname IN ('ui.velta.karma_salt', 'ui.velta.karma')",
                [],
            )
            .context("failed to drop relay karma config from backup")?;
            conn.execute("DETACH DATABASE backup", [])
                .context("failed to detach backup database")?;
""",
        where='replace',
        text="""            // Velta patch (#393): karma is local. The table holds salted
            // hashes of the route address; the salt makes those hashes
            // reversible for an IPv4. Neither leaves in a backup.
            conn.execute("DROP TABLE IF EXISTS backup.velta_smtp_karma", [])
                .context("failed to drop relay karma from backup")?;
            conn.execute("DROP TABLE IF EXISTS backup.velta_smtp_cooldown", [])
                .context("failed to drop relay cooldown from backup")?;
            conn.execute(
                "DELETE FROM backup.config                  WHERE keyname IN ('ui.velta.karma_salt', 'ui.velta.karma', 'ui.velta.karma_stick')",
                [],
            )
            .context("failed to drop relay karma config from backup")?;
            conn.execute("DETACH DATABASE backup", [])
                .context("failed to detach backup database")?;
""",
    ),
    dict(
        id='#896 core/src/scheduler.rs #5',
        file='core/src/scheduler.rs',
        applied='                        if let Some(wait) = err.downcast_ref::<crate::smtp::VeltaDeferred>() {',
        anchor="""            let velta_kicked = tokio::select! {
                biased;
                _ = ctx.scheduler.velta_smtp_kick.notified() => true,
                res = send_smtp_messages(&ctx, &mut connection) => {
                    if let Err(err) = res {
                        warn!(ctx, "send_smtp_messages failed: {:#}.", err);
                        timeout = Some(timeout.unwrap_or(30));
                    } else {
                        timeout = None;
                        let duration_until_can_send = ctx.ratelimit.read().await.until_can_send();
                        if !duration_until_can_send.is_zero() {
                            info!(
""",
        where='replace',
        text="""            let velta_kicked = tokio::select! {
                biased;
                _ = ctx.scheduler.velta_smtp_kick.notified() => true,
                res = send_smtp_messages(&ctx, &mut connection) => {
                    if let Err(err) = res {
                        if let Some(wait) = err.downcast_ref::<crate::smtp::VeltaDeferred>() {
                            timeout = Some(wait.0.max(1));
                        } else {
                            warn!(ctx, "send_smtp_messages failed: {:#}.", err);
                            timeout = Some(timeout.unwrap_or(30));
                        }
                    } else {
                        timeout = None;
                        let duration_until_can_send = ctx.ratelimit.read().await.until_can_send();
                        if !duration_until_can_send.is_zero() {
                            info!(
""",
    ),
    dict(
        id='#896 core/src/scheduler/connectivity.rs #6',
        file='core/src/scheduler/connectivity.rs',
        applied='    pub(crate) fn velta_is_error(&self) -> bool {',
        anchor="""        self.0.lock().deref().clone()
    }
    fn get_basic(&self) -> Connectivity {
        self.0.lock().to_basic()
    }
    fn get_all_work_done(&self) -> bool {
        self.0.lock().all_work_done()
    }
}

""",
        where='replace',
        text="""        self.0.lock().deref().clone()
    }
    fn get_basic(&self) -> Connectivity {
        self.0.lock().to_basic()
    }

    pub(crate) fn velta_is_error(&self) -> bool {
        matches!(self.get_detailed(), DetailedConnectivity::Error(_))
    }
    fn get_all_work_done(&self) -> bool {
        self.0.lock().all_work_done()
    }
}

""",
    ),
    dict(
        id='#896 core/src/scheduler/connectivity.rs #7',
        file='core/src/scheduler/connectivity.rs',
        applied='    /// Every relay has reported a connection error. Uninitialized stores',
        anchor="""        let stores: Vec<ConnectivityStore> = self.connectivities.lock().clone();
        let connectivities: Vec<Connectivity> = stores.into_iter().map(|s| s.get_basic()).collect();
        combine_connectivities(&connectivities)
    }

    pub(crate) fn update_connectivities(&self, sched: &InnerSchedulerState) {
        let stores: Vec<_> = match sched {
            InnerSchedulerState::Started(sched) => sched
                .boxes()
                .map(|b| b.conn_state.state.connectivity.clone())
""",
        where='replace',
        text="""        let stores: Vec<ConnectivityStore> = self.connectivities.lock().clone();
        let connectivities: Vec<Connectivity> = stores.into_iter().map(|s| s.get_basic()).collect();
        combine_connectivities(&connectivities)
    }

    /// Every relay has reported a connection error. Uninitialized stores
    /// (IO just started) and an empty list are not offline: nothing has
    /// failed yet. `maybe_network_lost` is what sets the error.
    pub(crate) fn velta_known_offline(&self) -> bool {
        let stores: Vec<ConnectivityStore> = self.connectivities.lock().clone();
        !stores.is_empty() && stores.iter().all(|store| store.velta_is_error())
    }

    pub(crate) fn update_connectivities(&self, sched: &InnerSchedulerState) {
        let stores: Vec<_> = match sched {
            InnerSchedulerState::Started(sched) => sched
                .boxes()
                .map(|b| b.conn_state.state.connectivity.clone())
""",
    ),
    dict(
        id='#896 smtp.rs whole file',
        file='core/src/smtp.rs',
        applied='Retired #394 quilt markers, kept after #896',
        anchor=r"""//! # SMTP transport module.

mod connect;
pub(crate) mod queue;
pub mod send;

use std::collections::BTreeSet;

use anyhow::{Context as _, Error, Result, bail, format_err};
use async_smtp::response::{Category, Code, Detail};
use async_smtp::{EmailAddress, SmtpTransport};
use rusqlite::OptionalExtension as _;
use tokio::task;

use crate::contact::{Contact, ContactId};
use crate::context::Context;
use crate::events::EventType;
use crate::key;
use crate::log::{LogExt, warn};
use crate::message::Message;
use crate::message::{self, MsgId};
use crate::mimefactory;
use crate::net::proxy::ProxyConfig;
use crate::net::session::SessionBufStream;
use crate::scheduler::connectivity::ConnectivityStore;
use crate::smtp::queue::QueuedMail;
use crate::tools::{self, time_elapsed};
use crate::transport::{
    ConfiguredLoginParam, ConfiguredServerLoginParam, prioritize_server_login_params,
};

/// SMTP connection with information about it.
#[derive(Debug)]
struct Connection {
    transport: SmtpTransport<Box<dyn SessionBufStream>>,

    /// Email address that should be put into the From field when sending over this connection.
    from: EmailAddress,

    /// ID of the transport from which SMTP connection configuration comes from.
    transport_id: u32,

    /// Timestamp of last successful send/receive network interaction
    /// (eg connect or send succeeded).
    last_success: tools::Time,
}

#[derive(Default)]
pub(crate) struct Smtp {
    /// SMTP connection.
    connection: Option<Connection>,

    pub(crate) connectivity: ConnectivityStore,

    /// Velta patch (#79, re-apply on core upgrades): the transport the SMTP
    /// loop is currently bound to, shared so the connectivity HTML (which
    /// only sees `SmtpConnectionState`) can report failover. 0 = not
    /// connected. Written on connect/disconnect, read by
    /// `get_connectivity_html`.
    pub(crate) sending_transport: std::sync::Arc<std::sync::atomic::AtomicU32>,

    /// If sending the last message failed, contains the error message.
    pub(crate) last_send_error: Option<String>,

    /// Velta patch (#11): when each transport last failed to connect (cleared
    /// on success). A pinned send transport that failed within
    /// `VELTA_PIN_BACKOFF` is tried last, not first.
    pub(crate) velta_connect_failed: std::collections::BTreeMap<u32, tools::Time>,

    /// Velta patch (#391): transports already tried for the message in
    /// flight. `connect_configured` skips them so a rejection rotates now.
    pub(crate) velta_skip: std::collections::BTreeSet<u32>,

    /// Transport `smtp_send` just used. Survives `disconnect`.
    pub(crate) velta_last_id: Option<u32>,

    /// Velta patch (#394): when set, `connect_configured` dials only this
    /// address, so a retry onto one relay does not rotate away from it.
    pub(crate) velta_only: Option<String>,

    /// Velta patch (#391): how the last send attempt asked to be retried.
    /// `None` when it was not a reply the rotation classifies.
    pub(crate) velta_attempt: Option<VeltaAttempt>,

    /// Relays `connect_configured` dialed on its last call. Zero when every
    /// candidate was already tried or skipped.
    pub(crate) velta_connect_attempts: u32,

    /// Velta patch (#391): consecutive connect failures per transport (cleared
    /// on a successful connect). A transport is demoted persistently only
    /// after `VELTA_CONNECT_DEMOTE_AFTER` in a row.
    pub(crate) velta_connect_streak: std::collections::BTreeMap<u32, u32>,
}

/// Velta patch (#11, re-apply on core upgrades): ui config key holding the
/// address of the transport the user chose for sending ("Use for sending").
/// Velta-owned so upstream's removal of `ConfiguredAddr` (#8711) can't break
/// it. Unset, empty, or naming a removed transport = no pin.
pub(crate) const VELTA_SEND_TRANSPORT_KEY: &str = "ui.velta.send_transport";

/// Velta patch (#30, #286): "1" = send only via the pinned transport, no
/// failover. Receiving stays multi-relay. Ignored without a pin.
pub(crate) const VELTA_SEND_STRICT_KEY: &str = "ui.velta.send_strict";

/// Velta patch (#11): how long a pinned transport that failed to connect
/// yields to the most recently successful one. Bounds the cost of a dead pin
/// to one connect timeout per window; after it the pin is tried first again.
pub(crate) const VELTA_PIN_BACKOFF: std::time::Duration = std::time::Duration::from_secs(300);

/// Velta patch (#11): id of the pinned send transport, if the pin names an
/// existing transport.
pub(crate) async fn velta_pinned_transport(context: &Context) -> Result<Option<u32>> {
    let Some(addr) = context
        .get_ui_config(VELTA_SEND_TRANSPORT_KEY)
        .await?
        .map(|addr| addr.trim().to_lowercase())
        .filter(|addr| !addr.is_empty())
    else {
        return Ok(None);
    };
    // Velta patch (#24, #189): a paused transport is never pinned.
    if crate::transport::velta_disabled_transports(context)
        .await?
        .contains(&addr)
    {
        return Ok(None);
    }
    context
        .sql
        .query_get_value("SELECT id FROM transports WHERE addr=?", (addr,))
        .await
}

/// Velta patch (#391): how many connect failures in a row (no successful
/// connect between) it takes to forget a transport's last success and persist
/// an `smtp_failure` row. One flaky connect must not make core forget a
/// working relay: the row survives restarts and, with a pin, backs it off for
/// `VELTA_PIN_BACKOFF` after every restart.
pub(crate) const VELTA_CONNECT_DEMOTE_AFTER: u32 = 3;

/// Velta patch (#391): count a failed connect to `transport_id`. Returns
/// whether the transport was demoted: only the `VELTA_CONNECT_DEMOTE_AFTER`-th
/// consecutive failure (and later ones) calls `record_failure`; earlier ones
/// leave `smtp_success` / `smtp_failure` untouched.
async fn velta_note_connect_failure(
    context: &Context,
    streak: &mut std::collections::BTreeMap<u32, u32>,
    transport_id: u32,
) -> Result<bool> {
    let count = streak.entry(transport_id).or_insert(0);
    *count = count.saturating_add(1);
    if *count < VELTA_CONNECT_DEMOTE_AFTER {
        return Ok(false);
    }
    record_failure(context, transport_id).await?;
    Ok(true)
}

/// Velta patch (#11): whether the pin is backing off after a recent connect
/// failure.
fn velta_pin_backed_off(
    connect_failed: &std::collections::BTreeMap<u32, tools::Time>,
    pin: u32,
) -> bool {
    connect_failed
        .get(&pin)
        .is_some_and(|failed_at| time_elapsed(failed_at) < VELTA_PIN_BACKOFF)
}

/// Velta patch (#11, core 2.64+): the server rejected a send on this
/// transport. Upstream records an `smtp_failure` row and disconnects so the
/// next connect falls back to another transport; back the pin off for
/// VELTA_PIN_BACKOFF too, so the pin does not override that fallback. The
/// pin is retried once the backoff expires or after it connects again.
fn velta_note_send_failure(
    failed: &mut std::collections::BTreeMap<u32, tools::Time>,
    transport_id: u32,
) {
    let now = tools::Time::now();
    failed.insert(transport_id, now);
}

/// Velta patch (#11, core 2.64+): the in-memory backoff is lost on restart,
/// but upstream's `smtp_failure` row survives until the transport sends
/// successfully again. If the pin has an active failure row and no backoff
/// entry yet, start the backoff now instead of letting the pin win.
async fn velta_seed_send_failure(
    context: &Context,
    pin: Option<u32>,
    failed: &mut std::collections::BTreeMap<u32, tools::Time>,
) -> Result<()> {
    let Some(pin) = pin else { return Ok(()) };
    if failed.contains_key(&pin) {
        return Ok(());
    }
    if context
        .sql
        .exists(
            "SELECT COUNT(*) FROM smtp_failure WHERE transport_id=?",
            (pin,),
        )
        .await?
    {
        failed.insert(pin, tools::Time::now());
    }
    Ok(())
}

pub(crate) const VELTA_SMTP_LAST_ERROR_KEY: &str = "ui.velta.smtp_last_error";

/// 5.1.x / 5.2.x name the recipient. Other 5xx is the relay.
fn velta_smtp_recipient(response: &async_smtp::response::Response) -> bool {
    matches!(
        response.first_word(),
        Some(word) if word.starts_with("5.1.") || word.starts_with("5.2.")
    )
}

/// Velta #391: how a permanent reply sorts for the rotation.
#[derive(Debug, PartialEq, Eq)]
enum VeltaRejection {
    /// 5.1.x / 5.2.x names the recipient: the message fails.
    Recipient,
    /// 5.5.0 is a fake permanent: retry, on the same relay order.
    Retry,
    /// About the relay: try the next one in this burst.
    Rotate,
}

fn velta_rejection(
    response: &async_smtp::response::Response,
    maybe_transient: bool,
) -> VeltaRejection {
    if velta_smtp_recipient(response) {
        VeltaRejection::Recipient
    } else if maybe_transient {
        VeltaRejection::Retry
    } else {
        VeltaRejection::Rotate
    }
}

/// Velta #391: how the last send attempt asked to be retried.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum VeltaAttempt {
    /// A permanent reply that is about the relay.
    PermanentRelay,
    /// A transient reply, a dropped connection, or the fake-permanent 5.5.0.
    Other,
}

/// Velta #391: what one wake tried, for the decision it makes when a
/// rotation runs out of relays.
#[derive(Debug)]
struct VeltaRotation {
    /// Every attempt of this wake was a permanent reply about the relay.
    only_permanent: bool,
    last_reply: Option<String>,
}

impl VeltaRotation {
    fn new() -> Self {
        Self {
            only_permanent: true,
            last_reply: None,
        }
    }

    fn note(&mut self, attempt: Option<VeltaAttempt>, error: Option<&str>) {
        match attempt {
            Some(VeltaAttempt::PermanentRelay) => self.last_reply = error.map(str::to_string),
            _ => self.only_permanent = false,
        }
    }

    /// The failure for a wake whose every relay was tried, or `None` to keep
    /// the message queued. Upstream fails a permanent error on the first
    /// reply; waiting out the retry limit instead only postponed that failure
    /// by up to half an hour, most visibly on a single-relay account.
    fn failure(&self) -> Option<Error> {
        if !self.only_permanent {
            return None;
        }
        self.last_reply
            .as_deref()
            .map(|reply| format_err!("Permanent SMTP error: {reply}"))
    }
}

async fn velta_relay_error_note(context: &Context, addr: &str, err: Option<&str>) {
    let key = addr.trim().to_lowercase();
    if key.is_empty() {
        return;
    }
    let prev = context
        .get_ui_config(VELTA_SMTP_LAST_ERROR_KEY)
        .await
        .ok()
        .flatten()
        .unwrap_or_default();
    let mut map: serde_json::Map<String, serde_json::Value> =
        serde_json::from_str(&prev).unwrap_or_default();
    match err.map(str::trim).filter(|text| !text.is_empty()) {
        Some(text) => {
            map.insert(
                key,
                serde_json::Value::String(text.chars().take(300).collect()),
            );
        }
        None => {
            map.remove(&key);
        }
    }
    let blob = if map.is_empty() {
        String::new()
    } else {
        serde_json::Value::Object(map).to_string()
    };
    if prev == blob {
        return;
    }
    let value = if blob.is_empty() {
        None
    } else {
        Some(blob.as_str())
    };
    if let Err(err) = context
        .set_ui_config(VELTA_SMTP_LAST_ERROR_KEY, value)
        .await
    {
        warn!(context, "Failed to store the relay error: {err:#}.");
    }
}

async fn velta_stamp_attempt(
    context: &Context,
    msg_id: Option<MsgId>,
    via: &str,
    err: Option<&str>,
) {
    velta_relay_error_note(context, via, err).await;
    let Some(msg_id) = msg_id else {
        return;
    };
    let Ok(mut msg) = Message::load_from_db(context, msg_id).await else {
        return;
    };
    msg.param.set(crate::param::Param::VeltaSmtpVia, via);
    if let Some(text) = err.map(str::trim).filter(|text| !text.is_empty()) {
        // Bounded like the per-relay note: the reply is remote text that the
        // clients show on the bubble.
        msg.param.set(
            crate::param::Param::VeltaSmtpErr,
            text.chars().take(300).collect::<String>(),
        );
    }
    if let Err(err) = msg.update_param(context).await {
        warn!(
            context,
            "Failed to stamp the SMTP attempt on {msg_id}: {err:#}."
        );
    }
}

/// Velta #391: fails the message for the rejection the rotation below turns
/// into a `Failure`. `smtp_send` does this for its own `Failure` results
/// only, and the queue entry goes away whatever returns one.
async fn velta_fail_queued_msg(context: &Context, msg_id: MsgId, err: &Error) {
    match Message::load_from_db(context, msg_id).await {
        Ok(mut msg) => {
            if let Err(err) = message::set_msg_failed(context, &mut msg, &err.to_string()).await {
                error!(context, "Failed to mark {msg_id} as failed: {err:#}.");
            }
        }
        Err(err) => {
            error!(
                context,
                "Failed to load {msg_id} to mark it as failed: {err:#}."
            );
        }
    }
}

/// On a relay-class rejection, connect the next transport and send this
/// chunk again before the 30s idle. A recipient 5.1/5.2 still fails the
/// message. Strict pin has one candidate, so it is tried once.
///
/// Velta patch (#391): when nothing is left to dial, a wake whose every
/// attempt was rejected for good fails the message with the last reply, as
/// upstream did on the first one. A relay that merely could not be reached
/// keeps the message queued for the next wake.
async fn velta_send_trying_relays(
    context: &Context,
    recipients: &[async_smtp::EmailAddress],
    message: &str,
    smtp: &mut Smtp,
    msg_id: MsgId,
) -> SendResult {
    let mut rotation = VeltaRotation::new();
    loop {
        let status = smtp_send(context, recipients, message, smtp, Some(msg_id)).await;
        if !matches!(status, SendResult::Retry) {
            return status;
        }
        rotation.note(smtp.velta_attempt.take(), smtp.last_send_error.as_deref());
        if let Some(id) = smtp.velta_last_id.take() {
            smtp.velta_skip.insert(id);
        }
        if smtp.connect_configured(context).await.is_err() {
            // The reply that caused the rotation stays the last send error:
            // the connectivity status and the bubble show that one.
            if smtp.velta_connect_attempts == 0
                && let Some(err) = rotation.failure()
            {
                velta_fail_queued_msg(context, msg_id, &err).await;
                return SendResult::Failure(err);
            }
            return SendResult::Retry;
        }
    }
}

/// Velta patch (#11, #391): moves the pinned transport to the front of
/// upstream's order — or to the end, after every other relay, while it is
/// backing off. Strict pin never reaches here with other candidates.
fn velta_pin_first(
    transports: &mut Vec<(u32, ConfiguredLoginParam)>,
    pin: Option<u32>,
    connect_failed: &std::collections::BTreeMap<u32, tools::Time>,
) {
    let Some(pin) = pin else { return };
    let Some(pos) = transports.iter().position(|(id, _)| *id == pin) else {
        return;
    };
    let entry = transports.remove(pos);
    let at = if velta_pin_backed_off(connect_failed, pin) {
        transports.len()
    } else {
        0
    };
    transports.insert(at, entry);
}

/// Returns transports with their IDs in the order in which they should be
/// tried: the user's pinned send transport first (Velta patch #11), then
/// upstream's most-recently-successful order. Test-only since the patch:
/// `connect_configured` also applies the connect-failure backoff.
#[cfg(test)]
async fn sorted_transports(context: &Context) -> Result<Vec<(u32, ConfiguredLoginParam)>> {
    let mut transports = upstream_sorted_transports(context).await?;
    // Velta patch (#24, #189): paused transports are excluded, so tests
    // exercise the send order the production path uses.
    let velta_disabled = crate::transport::velta_disabled_transports(context).await?;
    transports.retain(|(_, lp)| !velta_disabled.contains(&lp.addr.to_lowercase()));
    let pin = velta_pinned_transport(context).await?;
    velta_pin_first(&mut transports, pin, &Default::default());
    Ok(transports)
}

/// Velta patch (#393): rolling relay score. 10h window, no decay inside it.
/// A relay needs `VELTA_KARMA_MIN_SAMPLES` events before its score moves it;
/// fewer samples rank 0 and keep upstream order. The network key is a salted
/// hash of the default-route local address (UDP connect sends no packet and
/// does not phone home). A public-IP change on the same LAN keeps the key.
/// Salt and rows are dropped from backups in imex.
pub(crate) const VELTA_KARMA_WINDOW_SECS: i64 = 10 * 60 * 60;
pub(crate) const VELTA_KARMA_MIN_SAMPLES: i64 = 3;
pub(crate) const VELTA_KARMA_OK: i32 = 1;
pub(crate) const VELTA_KARMA_LIGHT: i32 = -2;
pub(crate) const VELTA_KARMA_MED: i32 = -4;
pub(crate) const VELTA_KARMA_HEAVY: i32 = -8;
pub(crate) const VELTA_KARMA_SALT_KEY: &str = "ui.velta.karma_salt";
pub(crate) const VELTA_KARMA_KEY: &str = "ui.velta.karma";

fn velta_karma_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(HEX[usize::from(byte >> 4)] as char);
        out.push(HEX[usize::from(byte & 0x0f)] as char);
    }
    out
}

fn velta_karma_hash(salt: &str, token: &str) -> String {
    let mut hasher = <sha2::Sha256 as sha2::Digest>::new();
    sha2::Digest::update(&mut hasher, salt.as_bytes());
    sha2::Digest::update(&mut hasher, b"|");
    sha2::Digest::update(&mut hasher, token.as_bytes());
    velta_karma_hex(sha2::Digest::finalize(hasher).as_slice())
}

#[cfg(not(target_arch = "wasm32"))]
fn velta_route_ip(bind: &str, dest: &str) -> Option<String> {
    // UDP connect assigns the route and does not transmit.
    let sock = std::net::UdpSocket::bind(bind).ok()?;
    sock.connect(dest).ok()?;
    let ip = sock.local_addr().ok()?.ip();
    if ip.is_unspecified() {
        None
    } else {
        Some(ip.to_string())
    }
}

fn velta_route_token() -> String {
    #[cfg(target_arch = "wasm32")]
    {
        "unknown".to_string()
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        // 192.0.2.1 and 2001:db8::1 are documentation ranges.
        match (
            velta_route_ip("0.0.0.0:0", "192.0.2.1:9"),
            velta_route_ip("[::]:0", "[2001:db8::1]:9"),
        ) {
            (None, None) => "unknown".to_string(),
            (Some(v4), None) => v4,
            (None, Some(v6)) => v6,
            (Some(v4), Some(v6)) => format!("{v4}|{v6}"),
        }
    }
}

async fn velta_karma_salt(context: &Context) -> Result<String> {
    if let Some(salt) = context.get_ui_config(VELTA_KARMA_SALT_KEY).await?
        && salt.len() == 64
        && salt.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Ok(salt);
    }
    let mut raw = [0u8; 32];
    for chunk in raw.chunks_mut(8) {
        chunk.copy_from_slice(&rand::random::<u64>().to_le_bytes());
    }
    let salt = velta_karma_hex(&raw);
    context
        .set_ui_config(VELTA_KARMA_SALT_KEY, Some(&salt))
        .await?;
    Ok(salt)
}

async fn velta_karma_network_key(context: &Context) -> Result<String> {
    let salt = velta_karma_salt(context).await?;
    Ok(velta_karma_hash(&salt, &velta_route_token()))
}

async fn velta_karma_ensure(context: &Context) -> Result<()> {
    context
        .sql
        .execute(
            "CREATE TABLE IF NOT EXISTS velta_smtp_karma (\
                 transport_id INTEGER NOT NULL, \
                 network_key TEXT NOT NULL, \
                 at INTEGER NOT NULL, \
                 weight INTEGER NOT NULL)",
            (),
        )
        .await?;
    context
        .sql
        .execute(
            "CREATE INDEX IF NOT EXISTS velta_smtp_karma_idx \
             ON velta_smtp_karma (network_key, transport_id, at)",
            (),
        )
        .await?;
    Ok(())
}

async fn velta_karma_rows(
    context: &Context,
    network_key: &str,
) -> Result<Vec<(u32, String, i64, i64)>> {
    velta_karma_ensure(context).await?;
    let cutoff = crate::tools::time().saturating_sub(VELTA_KARMA_WINDOW_SECS);
    context
        .sql
        .execute("DELETE FROM velta_smtp_karma WHERE at < ?1", (cutoff,))
        .await?;
    context
        .sql
        .query_map_vec(
            "SELECT transports.id, transports.addr, \
                    COALESCE(SUM(velta_smtp_karma.weight), 0), \
                    COUNT(velta_smtp_karma.weight) \
             FROM transports \
             LEFT JOIN velta_smtp_karma \
               ON velta_smtp_karma.transport_id = transports.id \
              AND velta_smtp_karma.network_key = ?1 \
              AND velta_smtp_karma.at >= ?2 \
             GROUP BY transports.id",
            (network_key, cutoff),
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .await
}

async fn velta_karma_publish(context: &Context, rows: &[(u32, String, i64, i64)]) -> Result<()> {
    let mut map = serde_json::Map::new();
    for (_id, addr, score, samples) in rows {
        if *samples <= 0 {
            continue;
        }
        map.insert(
            addr.clone(),
            serde_json::json!({ "s": score, "n": samples }),
        );
    }
    let blob = serde_json::Value::Object(map).to_string();
    let prev = context
        .get_ui_config(VELTA_KARMA_KEY)
        .await?
        .unwrap_or_default();
    if prev != blob {
        context.set_ui_config(VELTA_KARMA_KEY, Some(&blob)).await?;
    }
    Ok(())
}

/// Velta #393: whether a score can change an order at all: two relays or
/// more that may send. With one live relay there is nothing to reorder, so
/// no network key is made, nothing is stored and nothing is published.
async fn velta_karma_matters(context: &Context) -> Result<bool> {
    let disabled = crate::transport::velta_disabled_transports(context).await?;
    let live = ConfiguredLoginParam::load_all(context)
        .await?
        .into_iter()
        .filter(|(_, lp)| !disabled.contains(&lp.addr.to_lowercase()))
        .count();
    Ok(live >= 2)
}

async fn velta_karma_sort(
    context: &Context,
    transports: &mut [(u32, ConfiguredLoginParam)],
) -> Result<()> {
    if transports.len() < 2 || !velta_karma_matters(context).await? {
        return Ok(());
    }
    let key = velta_karma_network_key(context).await?;
    let rows = velta_karma_rows(context, &key).await?;
    velta_karma_publish(context, &rows).await?;
    let mut rank = std::collections::BTreeMap::<u32, i64>::new();
    let mut any = false;
    for (id, _addr, score, samples) in &rows {
        let scored = if *samples >= VELTA_KARMA_MIN_SAMPLES {
            *score
        } else {
            0
        };
        if scored != 0 {
            any = true;
        }
        rank.insert(*id, scored);
    }
    if any {
        transports.sort_by(|a, b| {
            rank.get(&b.0)
                .copied()
                .unwrap_or(0)
                .cmp(&rank.get(&a.0).copied().unwrap_or(0))
        });
    }
    Ok(())
}

async fn velta_karma_note(context: &Context, transport_id: u32, weight: i32) -> Result<()> {
    if weight == 0 || !velta_karma_matters(context).await? {
        return Ok(());
    }
    let key = velta_karma_network_key(context).await?;
    velta_karma_ensure(context).await?;
    let at = crate::tools::time();
    let cutoff = at.saturating_sub(VELTA_KARMA_WINDOW_SECS);
    let stored = key.clone();
    context
        .sql
        .transaction(move |tx| {
            tx.execute("DELETE FROM velta_smtp_karma WHERE at < ?1", (cutoff,))?;
            tx.execute(
                "INSERT INTO velta_smtp_karma (transport_id, network_key, at, weight) \
                 VALUES (?1, ?2, ?3, ?4)",
                (transport_id, stored, at, weight),
            )?;
            Ok(())
        })
        .await?;
    let rows = velta_karma_rows(context, &key).await?;
    velta_karma_publish(context, &rows).await?;
    Ok(())
}

async fn velta_karma_note_warn(context: &Context, transport_id: u32, weight: i32) {
    if let Err(err) = velta_karma_note(context, transport_id, weight).await {
        warn!(
            context,
            "Failed to record relay karma for {transport_id}: {err:#}."
        );
    }
}

fn velta_karma_weight_permanent(resp: &async_smtp::response::Response) -> Option<i32> {
    let word = resp.first_word().unwrap_or("");
    // 5.1.x / 5.2.x are the recipient, not the relay.
    if word.starts_with("5.1.") || word.starts_with("5.2.") {
        return None;
    }
    // Upstream treats 5.5.0 as a fake permanent (retry).
    if word == "5.5.0" {
        return Some(VELTA_KARMA_LIGHT);
    }
    Some(VELTA_KARMA_HEAVY)
}

fn velta_karma_weight_smtp(err: &async_smtp::error::Error) -> Option<i32> {
    match err {
        async_smtp::error::Error::Permanent(resp) => velta_karma_weight_permanent(resp),
        async_smtp::error::Error::Transient(_) => Some(VELTA_KARMA_LIGHT),
        async_smtp::error::Error::Timeout(_) => Some(VELTA_KARMA_MED),
        _ => None,
    }
}

fn velta_karma_weight_text(text: &str) -> Option<i32> {
    let lower = text.to_ascii_lowercase();
    // Velta's resolver reports an empty answer as its own error and keeps
    // the resolver's reason in the log only, so a name that does not exist
    // and a resolver that is down look alike. Either way the relay is not
    // reachable from here: a timeout's weight, not the relay's own refusal.
    if lower.contains("could not find dns resolutions") {
        return Some(VELTA_KARMA_MED);
    }
    if lower.contains("certificate")
        || lower.contains("tls")
        || lower.contains("handshake")
        || lower.contains("connection refused")
    {
        Some(VELTA_KARMA_HEAVY)
    } else if lower.contains("timed out") || lower.contains("timeout") {
        Some(VELTA_KARMA_MED)
    } else {
        None
    }
}

fn velta_karma_weight_connect(err: &Error) -> Option<i32> {
    for cause in err.chain() {
        if let Some(smtp) = cause.downcast_ref::<async_smtp::error::Error>() {
            return velta_karma_weight_smtp(smtp);
        }
    }
    for cause in err.chain() {
        if let Some(io) = cause.downcast_ref::<std::io::Error>() {
            return match io.kind() {
                std::io::ErrorKind::TimedOut => Some(VELTA_KARMA_MED),
                std::io::ErrorKind::ConnectionRefused => Some(VELTA_KARMA_HEAVY),
                _ => velta_karma_weight_text(&io.to_string()),
            };
        }
    }
    velta_karma_weight_text(&format!("{err:#}"))
}

/// Upstream's order (most recently successful first), then Velta karma
/// (#393) once a relay has enough samples on this network.
async fn upstream_sorted_transports(context: &Context) -> Result<Vec<(u32, ConfiguredLoginParam)>> {
    let mut transports = context
        .sql
        .query_map_vec(
            "SELECT transports.id, configured_param FROM transports
             LEFT JOIN smtp_success ON smtp_success.transport_id=transports.id
             LEFT JOIN smtp_failure ON smtp_failure.transport_id=transports.id
             ORDER BY IFNULL(smtp_success.id, 0) DESC,
                      IFNULL(smtp_failure.id, 0) ASC,
                      transports.id ASC",
            (),
            |row| {
                let id: u32 = row.get(0)?;
                let json: String = row.get(1)?;
                let param = ConfiguredLoginParam::from_json(&json)?;
                Ok((id, param))
            },
        )
        .await?;
    if let Err(err) = velta_karma_sort(context, &mut transports).await {
        warn!(context, "Relay karma sort skipped: {err:#}.");
    }
    Ok(transports)
}

/// Records successful use of SMTP transport so it is tried first next time we connect to SMTP.
async fn record_success(context: &Context, transport_id: u32) -> Result<()> {
    // INSERT OR REPLACE essentially replaces rowid of the row
    // if the row exists already, so it becomes the highest rowid in the table.
    context
        .sql
        .transaction(|t| {
            t.execute(
                "INSERT OR REPLACE INTO smtp_success (transport_id) VALUES (?)",
                (transport_id,),
            )?;
            t.execute(
                "DELETE FROM smtp_failure WHERE transport_id = ?",
                (transport_id,),
            )?;
            Ok(())
        })
        .await?;
    Ok(())
}

/// Records a failure and removes last remembered success for
/// SMTP transport so another transport is tried next time.
async fn record_failure(context: &Context, transport_id: u32) -> Result<()> {
    context
        .sql
        .transaction(|t| {
            t.execute(
                "INSERT OR REPLACE INTO smtp_failure (transport_id) VALUES (?)",
                (transport_id,),
            )?;
            t.execute(
                "DELETE FROM smtp_success WHERE transport_id = ?",
                (transport_id,),
            )?;
            Ok(())
        })
        .await?;
    Ok(())
}

/// Velta patch (#394): send order for one wake. Paused relays are out.
/// Strict pin keeps only the pin. Pin backoff matches `connect_configured`.
pub(crate) async fn velta_send_candidates(
    context: &Context,
) -> Result<Vec<(u32, ConfiguredLoginParam)>> {
    let disabled = crate::transport::velta_disabled_transports(context).await?;
    let mut transports = upstream_sorted_transports(context).await?;
    transports.retain(|(_, lp)| !disabled.contains(&lp.addr.to_lowercase()));
    let pin = velta_pinned_transport(context).await?;
    let mut failed = std::collections::BTreeMap::new();
    velta_seed_send_failure(context, pin, &mut failed).await?;
    velta_pin_first(&mut transports, pin, &failed);
    let strict = pin.is_some()
        && context
            .get_ui_config(VELTA_SEND_STRICT_KEY)
            .await?
            .is_some_and(|v| v.trim() == "1");
    if strict {
        transports.retain(|(id, _)| Some(*id) == pin);
    }
    Ok(transports)
}

/// Velta patch (#394): the next relay after `failed_addr`, in send order.
/// Strict pin has no other relay. With no failed address, skip the relay a
/// normal retry would use first.
pub(crate) async fn velta_other_relay(
    context: &Context,
    failed_addr: Option<&str>,
) -> Result<String> {
    if context
        .get_ui_config(VELTA_SEND_STRICT_KEY)
        .await?
        .is_some_and(|v| v.trim() == "1")
    {
        bail!("Only the pinned relay can send.");
    }
    let mut transports = velta_send_candidates(context).await?;
    let failed = failed_addr.unwrap_or("").trim().to_lowercase();
    if !failed.is_empty() {
        transports.retain(|(_, lp)| !lp.addr.eq_ignore_ascii_case(&failed));
    } else if transports.len() > 1 {
        transports.remove(0);
    }
    transports
        .first()
        .map(|(_, lp)| lp.addr.clone())
        .context("No other relay is available.")
}

/// Velta patch (#394): re-queue `msg_id` bound to `addr`. An empty `addr`
/// picks [velta_other_relay]. The bind is the transport address, stored on
/// the message until that send is over: it goes when the message is sent and
/// when the send fails for good, and a plain retry drops it.
///
/// A message already in `smtp2` is not queued again. The extra row was sent
/// on the live relay, and that send's success dropped the bind, so the
/// button left the sending relay unchanged. `retries` restarts at 0. The
/// in-flight attempt is aborted and idle is woken, so this row dials the
/// bound relay. The chosen address is also written to
/// `ui.velta.send_transport`, so later messages try that relay first.
pub(crate) async fn velta_resend_via(context: &Context, msg_id: MsgId, addr: &str) -> Result<()> {
    let mut msg = Message::load_from_db(context, msg_id).await?;
    if msg.from_id != ContactId::SELF {
        bail!("can resend only own messages");
    }
    let chosen = if addr.trim().is_empty() {
        velta_other_relay(context, msg.velta_smtp_via().as_deref()).await?
    } else {
        let want = addr.trim();
        if crate::transport::velta_disabled_transports(context)
            .await?
            .contains(&want.to_lowercase())
        {
            bail!("That relay is paused.");
        }
        if context
            .get_ui_config(VELTA_SEND_STRICT_KEY)
            .await?
            .is_some_and(|v| v.trim() == "1")
        {
            bail!("Only the pinned relay can send.");
        }
        velta_send_candidates(context)
            .await?
            .into_iter()
            .find(|(_, lp)| lp.addr.eq_ignore_ascii_case(want))
            .map(|(_, lp)| lp.addr)
            .context("That relay is not available.")?
    };
    // After the checks: a refused retry must not move the pin. `chosen` is
    // the listed address, including when the dialog passed an empty "Next relay".
    context
        .set_ui_config(VELTA_SEND_TRANSPORT_KEY, Some(&chosen))
        .await?;
    msg.param.set(crate::param::Param::VeltaSmtpBind, chosen);
    msg.update_param(context).await?;
    if msg_has_pending_smtp_job(context, msg_id).await? {
        context
            .sql
            .execute("UPDATE smtp2 SET retries=0 WHERE msg_id=?", (msg_id,))
            .await?;
    } else {
        // The plain resend_msgs drops a bind; this one was just set.
        crate::chat::resend_msgs_ext(context, &[msg_id], None).await?;
    }
    context.scheduler.velta_kick_smtp();
    context.scheduler.interrupt_smtp().await;
    Ok(())
}

/// True when the bound relay is gone: the smtp row is dropped and the
/// message is failed. Otherwise `smtp.velta_only` is set for this wake.
async fn velta_prepare_bind(context: &Context, smtp: &mut Smtp, rowid: i64) -> Result<bool> {
    smtp.velta_only = None;
    let Some(msg_id) = context
        .sql
        .query_row_optional("SELECT msg_id FROM smtp2 WHERE id=?", (rowid,), |row| {
            row.get::<_, MsgId>(0)
        })
        .await?
    else {
        return Ok(false);
    };
    let Some(msg) = Message::load_from_db_optional(context, msg_id).await? else {
        return Ok(false);
    };
    let Some(bind) = msg.velta_smtp_bind().filter(|addr| !addr.trim().is_empty()) else {
        return Ok(false);
    };
    let Some((id, _)) = velta_send_candidates(context)
        .await?
        .iter()
        .find(|(_, lp)| lp.addr.eq_ignore_ascii_case(bind.trim()))
        .map(|(id, lp)| (*id, lp.addr.clone()))
    else {
        context
            .sql
            .execute("DELETE FROM smtp2 WHERE id=?", (rowid,))
            .await?;
        if let Some(mut failed) = Message::load_from_db_optional(context, msg_id).await? {
            message::set_msg_failed(context, &mut failed, "That relay is not available.").await?;
        }
        velta_clear_bind(context, msg_id).await?;
        return Ok(true);
    };
    if smtp
        .connection
        .as_ref()
        .is_some_and(|c| c.transport_id != id)
    {
        smtp.disconnect();
    }
    smtp.velta_only = Some(bind.trim().to_lowercase());
    Ok(false)
}

fn velta_release_bind(smtp: &mut Smtp) {
    if smtp.velta_only.take().is_some() {
        smtp.disconnect();
    }
}

/// Velta patch (#394): drops the bind, so a later plain retry uses the
/// normal relay order. Called whenever the bound send is over.
pub(crate) async fn velta_clear_bind(context: &Context, msg_id: MsgId) -> Result<()> {
    let Some(mut msg) = Message::load_from_db_optional(context, msg_id).await? else {
        return Ok(());
    };
    if msg.param.get(crate::param::Param::VeltaSmtpBind).is_some() {
        msg.param.remove(crate::param::Param::VeltaSmtpBind);
        msg.update_param(context).await?;
    }
    Ok(())
}

/// Velta patch (#394): `send_msg_to_smtp` kept a bound row queued because
/// its relay did not connect. The batch goes on; the caller retries after
/// the idle.
#[derive(Debug)]
struct VeltaBoundPending;

impl std::fmt::Display for VeltaBoundPending {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "The relay of this message did not connect")
    }
}

impl std::error::Error for VeltaBoundPending {}

/// Velta patch (#394): the relay of a bound row did not connect. The wake
/// counts toward the retry limit. Until the retries are spent the row stays
/// queued (true). Then the message fails with the connect error and the
/// bind is dropped (false). A row without a bind never gets here: an
/// unbound connect that fails is offline, every relay paused, or every
/// relay down — the budget does not move for it, the scheduler retries and
/// the message goes out on reconnect (#856).
async fn velta_bound_unreachable(context: &Context, rowid: i64, err: Option<&str>) -> Result<bool> {
    let Some(msg_id) = context
        .sql
        .query_row_optional("SELECT msg_id FROM smtp2 WHERE id=?", (rowid,), |row| {
            row.get::<_, MsgId>(0)
        })
        .await?
    else {
        return Ok(false);
    };
    // Not bound any more: nothing here is left to do.
    let Some(addr) = Message::load_from_db_optional(context, msg_id)
        .await?
        .and_then(|msg| msg.velta_smtp_bind())
        .map(|addr| addr.trim().to_string())
        .filter(|addr| !addr.is_empty())
    else {
        return Ok(false);
    };
    let spent = context
        .sql
        .execute(
            "UPDATE smtp2 SET retries=retries+1 WHERE id=? AND retries<6",
            (rowid,),
        )
        .await?
        == 0;
    if !spent {
        info!(
            context,
            "Relay {addr} did not connect for row {rowid}; retried after the idle."
        );
        return Ok(true);
    }
    context
        .sql
        .execute("DELETE FROM smtp2 WHERE id=?", (rowid,))
        .await?;
    // The bubble shows why this relay never took the message.
    velta_stamp_attempt(context, Some(msg_id), &addr, err).await;
    let Some(mut msg) = Message::load_from_db_optional(context, msg_id).await? else {
        return Ok(false);
    };
    let text = msg
        .velta_smtp_err()
        .filter(|text| !text.is_empty())
        .unwrap_or_else(|| "Number of retries exceeded the limit.".to_string());
    message::set_msg_failed(context, &mut msg, &text).await?;
    velta_clear_bind(context, msg_id).await?;
    Ok(false)
}

impl Smtp {
    /// Create a new Smtp instances.
    pub fn new() -> Self {
        Default::default()
    }

    /// Disconnect the SMTP transport and drop it entirely.
    pub fn disconnect(&mut self) {
        if let Some(mut connection) = self.connection.take() {
            // Closing connection with a QUIT command may take some time, especially if it's a
            // stale connection and an attempt to send the command times out. Send a command in a
            // separate task to avoid waiting for reply or timeout.
            task::spawn(async move { connection.transport.quit().await });
        }
        self.sending_transport
            .store(0, std::sync::atomic::Ordering::SeqCst);
    }

    /// Return true if smtp was connected but is not known to
    /// have been successfully used the last 60 seconds
    pub fn has_maybe_stale_connection(&self) -> bool {
        self.connection
            .as_ref()
            .is_some_and(|connection| time_elapsed(&connection.last_success).as_secs() > 60)
    }

    /// Check whether we are connected.
    pub fn is_connected(&self) -> bool {
        self.connection.is_some()
    }

    /// Connect using configured parameters.
    pub async fn connect_configured(&mut self, context: &Context) -> Result<()> {
        if self.has_maybe_stale_connection() {
            info!(context, "Closing stale connection.");
            self.disconnect();
        }

        // Velta patch (#11): the user pinned another transport (or the pin's
        // backoff expired) — drop the live connection so the next connect
        // tries the pin first.
        let velta_pin = velta_pinned_transport(context).await?;
        velta_seed_send_failure(context, velta_pin, &mut self.velta_connect_failed).await?;
        let bound = self.connection.as_ref().map(|c| c.transport_id);
        if let (Some(pin), Some(bound)) = (velta_pin, bound)
            && pin != bound
            && !velta_pin_backed_off(&self.velta_connect_failed, pin)
        {
            info!(
                context,
                "Pinned send transport {pin} differs from bound transport {bound}, reconnecting."
            );
            self.disconnect();
        }

        // Velta patch (#24, #189): paused transports never send. If every
        // transport is paused, sending fails — the profile is offline by
        // choice.
        let velta_disabled = crate::transport::velta_disabled_transports(context).await?;
        // Velta patch (#30, #286): "Only send via the pinned relay".
        let velta_strict = velta_pin.is_some()
            && context
                .get_ui_config(VELTA_SEND_STRICT_KEY)
                .await?
                .is_some_and(|v| v.trim() == "1");
        if velta_strict
            && let (Some(pin), Some(bound)) =
                (velta_pin, self.connection.as_ref().map(|c| c.transport_id))
            && pin != bound
        {
            info!(
                context,
                "Velta: strict pin, closing connection on transport {bound}."
            );
            self.disconnect();
        }
        // Velta patch (#24, #260): pausing a relay closes its LIVE connection
        // too — the candidate filter below only stops new connects, so
        // queued mail kept flowing through the paused relay until the
        // stale-connection timeout (60 s of no successful send) closed it.
        let bound_addr = upstream_sorted_transports(context)
            .await?
            .into_iter()
            .find(|(id, _)| {
                self.connection
                    .as_ref()
                    .is_some_and(|c| c.transport_id == *id)
            })
            .map(|(_, lp)| lp.addr.to_lowercase());
        // A live connection returns before the velta_only filter below, so a
        // bind onto another relay would keep sending on this one.
        if let Some(only) = &self.velta_only {
            let same = bound_addr
                .as_deref()
                .is_some_and(|addr| addr.eq_ignore_ascii_case(only));
            if self.is_connected() && !same {
                info!(
                    context,
                    "Velta: live SMTP relay is not the bound relay {only}, reconnecting."
                );
                self.disconnect();
            }
        }
        if self.is_connected()
            && let Some(addr) = bound_addr
            && velta_disabled.contains(&addr)
        {
            info!(
                context,
                "Velta: bound send transport is paused, closing the connection."
            );
            self.disconnect();
        }
        if self.is_connected() {
            return Ok(());
        }

        self.connectivity.set_connecting(context);
        let proxy_config = ProxyConfig::load(context).await?;
        // Velta patch (#11): pinned transport first unless backing off.
        let mut transports = upstream_sorted_transports(context).await?;
        transports.retain(|(_, lp)| !velta_disabled.contains(&lp.addr.to_lowercase()));
        velta_pin_first(&mut transports, velta_pin, &self.velta_connect_failed);
        let velta_strict_addr = if velta_strict {
            transports.retain(|(id, _)| Some(*id) == velta_pin);
            transports.first().map(|(_, lp)| lp.addr.clone())
        } else {
            None
        };
        self.velta_connect_attempts = 0;
        if let Some(addr) = &self.velta_only {
            transports.retain(|(_, lp)| lp.addr.eq_ignore_ascii_case(addr));
        }
        for (transport_id, lp) in transports {
            if self.velta_skip.contains(&transport_id) {
                continue;
            }
            self.velta_connect_attempts = self.velta_connect_attempts.saturating_add(1);
            info!(context, "Trying to connect to transport {transport_id}.");
            match self
                .connect(
                    context,
                    &lp.smtp,
                    &lp.smtp_password,
                    &proxy_config,
                    &lp.addr,
                    transport_id,
                    lp.strict_tls(proxy_config.is_some())?,
                )
                .await
            {
                Ok(()) => {
                    self.sending_transport
                        .store(transport_id, std::sync::atomic::Ordering::SeqCst);
                    self.velta_connect_failed.remove(&transport_id);
                    self.velta_connect_streak.remove(&transport_id);
                    velta_relay_error_note(context, &lp.addr, None).await;
                    return Ok(());
                }
                Err(err) => {
                    warn!(
                        context,
                        "Failed to connect to SMTP transport {transport_id}: {err:#}."
                    );
                    velta_relay_error_note(context, &lp.addr, Some(&format!("{err:#}"))).await;
                    // Velta patch (#391): a connect-dead relay must stay
                    // deprioritized across restarts, but one flaky connect
                    // must not make core forget a working one: persist the
                    // failure (smtp_failure row, smtp_success dropped) only
                    // after VELTA_CONNECT_DEMOTE_AFTER failures in a row.
                    // The in-memory backoff below covers the current burst.
                    if let Err(err) = velta_note_connect_failure(
                        context,
                        &mut self.velta_connect_streak,
                        transport_id,
                    )
                    .await
                    {
                        warn!(
                            context,
                            "Failed to record connect failure for {transport_id}: {err:#}."
                        );
                    }
                    // Velta patch (#393): refused / TLS / timeout count now.
                    // A plain drop stays weight 0. The smtp_failure row is
                    // still only written after VELTA_CONNECT_DEMOTE_AFTER.
                    if let Some(weight) = velta_karma_weight_connect(&err) {
                        velta_karma_note_warn(context, transport_id, weight).await;
                    }
                    self.velta_connect_failed
                        .insert(transport_id, tools::Time::now());
                }
            }
        }
        if let Some(addr) = velta_strict_addr {
            bail!("Only sending via the pinned relay {addr}: it failed to connect");
        }
        bail!("Failed to connect to any SMTP server");
    }

    /// Connect using the provided login params.
    #[expect(clippy::too_many_arguments)]
    pub async fn connect(
        &mut self,
        context: &Context,
        login_params: &[ConfiguredServerLoginParam],
        password: &str,
        proxy_config: &Option<ProxyConfig>,
        addr: &str,
        transport_id: u32,
        strict_tls: bool,
    ) -> Result<()> {
        if self.is_connected() {
            warn!(context, "SMTP already connected.");
            return Ok(());
        }

        let from = EmailAddress::new(addr.to_string())
            .with_context(|| format!("Invalid address {addr:?}"))?;

        let login_params =
            prioritize_server_login_params(&context.sql, login_params, "smtp").await?;
        let mut first_error = None;
        for lp in login_params {
            info!(context, "SMTP trying to connect to {}.", &lp.connection);
            let transport = match connect::connect_and_auth(
                context,
                proxy_config,
                strict_tls,
                lp.connection.clone(),
                &lp.user,
                password,
            )
            .await
            {
                Ok(transport) => transport,
                Err(err) => {
                    warn!(context, "SMTP failed to connect and authenticate: {err:#}.");
                    first_error.get_or_insert(err);
                    continue;
                }
            };

            self.connection = Some(Connection {
                transport,
                from,
                transport_id,
                last_success: tools::Time::now(),
            });

            context.emit_event(EventType::SmtpConnected(format!(
                "SMTP-LOGIN as {} ok",
                lp.user,
            )));
            return Ok(());
        }

        Err(first_error.unwrap_or_else(|| format_err!("No SMTP connection candidates provided")))
    }
}

pub(crate) enum SendResult {
    /// Message was sent successfully.
    Success,

    /// Permanent error, message sending has failed.
    Failure(Error),

    /// Temporary error, the message should be retried later.
    Retry,
}

/// Tries to send a message.
async fn smtp_send(
    context: &Context,
    recipients: &[async_smtp::EmailAddress],
    message: &str,
    smtp: &mut Smtp,
    msg_id: Option<MsgId>,
) -> SendResult {
    if recipients.is_empty() {
        return SendResult::Success;
    }
    // Velta patch (#391): each attempt says how it asked to be retried.
    smtp.velta_attempt = None;
    if std::env::var(crate::DCC_MIME_DEBUG).is_ok() {
        info!(context, "SMTP-sending out mime message:\n{message}");
    }

    smtp.connectivity.set_working(context);

    let Some(ref mut connection) = smtp.connection else {
        warn!(
            context,
            "Failed to send a message because SMTP client is not connected."
        );
        return SendResult::Retry;
    };
    let transport_id = connection.transport_id;
    let via_addr = connection.from.to_string();
    smtp.velta_last_id = Some(transport_id);

    let send_result = connection
        .send(context, recipients, message.as_bytes())
        .await;
    smtp.last_send_error = send_result.as_ref().err().map(|e| format!("{e:#}"));

    let status = match send_result {
        Err(send::Error::SmtpSend(err)) => {
            // Remote error, retry later.
            info!(context, "SMTP failed to send: {:?}.", &err);

            // Record failure on any error returned by the server, but not network errors.
            if matches!(
                err,
                async_smtp::error::Error::Permanent(_) | async_smtp::error::Error::Transient(_)
            ) && let Err(err) = record_failure(context, transport_id).await
            {
                warn!(
                    context,
                    "Failed to remove success for {transport_id}: {err:#}."
                )
            }

            // Velta patch (#393): weight the reply. A network drop (no SMTP
            // reply) is None and is not stored.
            if let Some(weight) = velta_karma_weight_smtp(&err) {
                velta_karma_note_warn(context, transport_id, weight).await;
            }

            // Velta patch (#11): upstream just recorded an smtp_failure and
            // will fall back to another transport; do not let the pin
            // override that until its backoff expires.
            if matches!(
                err,
                async_smtp::error::Error::Permanent(_) | async_smtp::error::Error::Transient(_)
            ) {
                velta_note_send_failure(&mut smtp.velta_connect_failed, transport_id);
            }

            let res = match err {
                async_smtp::error::Error::Permanent(ref response) => {
                    // Workaround for incorrectly configured servers returning permanent errors
                    // instead of temporary ones.
                    let maybe_transient = match response.code {
                        // Sometimes servers send a permanent error when actually it is a temporary error
                        // For documentation see <https://tools.ietf.org/html/rfc3463>
                        Code {
                            category: Category::MailSystem,
                            detail: Detail::Zero,
                            ..
                        } => {
                            // Ignore status code 5.5.0, see <https://support.delta.chat/t/every-other-message-gets-stuck/877/2>
                            // Maybe incorrectly configured Postfix milter with "reject" instead of "tempfail", which returns
                            // "550 5.5.0 Service unavailable" instead of "451 4.7.1 Service unavailable - try again later".
                            //
                            // Other enhanced status codes, such as Postfix
                            // "550 5.1.1 <foobar@example.org>: Recipient address rejected: User unknown in local recipient table"
                            // are not ignored.
                            response.first_word() == Some("5.5.0")
                        }
                        _ => false,
                    };

                    let rejection = velta_rejection(response, maybe_transient);
                    // Velta patch (#391): 5.1/5.2 names the recipient, so the
                    // message fails here. Any other 5xx, including 5.5.0 and
                    // 5.7.1, is the relay: try the next one in this burst.
                    // The reply is stored and shown if retries run out.
                    match rejection {
                        VeltaRejection::Recipient => {
                            info!(context, "Permanent error, message sending failed.");
                            SendResult::Failure(format_err!("Permanent SMTP error: {err}"))
                        }
                        rejection => {
                            info!(
                                context,
                                "Relay-class permanent error, trying the next relay."
                            );
                            smtp.velta_attempt = Some(match rejection {
                                VeltaRejection::Rotate => VeltaAttempt::PermanentRelay,
                                _ => VeltaAttempt::Other,
                            });
                            SendResult::Retry
                        }
                    }
                }
                async_smtp::error::Error::Transient(ref response) => {
                    // We got a transient 4xx response from SMTP server.
                    // Give some time until the server-side error maybe goes away.
                    //
                    // One particular case is
                    // `450 4.1.2 <alice@example.org>: Recipient address rejected: Domain not found`.
                    // known to be returned by Postfix.
                    //
                    // [RFC 3463](https://tools.ietf.org/html/rfc3463#section-3.2)
                    // says "This code is only useful for permanent failures."
                    // in X.1.1, X.1.2 and X.1.3 descriptions.
                    //
                    // Previous Delta Chat core versions
                    // from 1.51.0 to 1.151.1
                    // were treating such errors as permanent.
                    //
                    // This was later reverted because such errors were observed
                    // for existing domains and turned out to be actually transient,
                    // likely caused by nameserver downtime.
                    info!(
                        context,
                        "Transient error {response:?}, postponing retry for later."
                    );
                    SendResult::Retry
                }
                _ => {
                    info!(
                        context,
                        "Message sending failed without error returned by the server, retry later."
                    );
                    SendResult::Retry
                }
            };

            info!(context, "Failed to send message over SMTP, disconnecting.");
            smtp.disconnect();

            res
        }
        Err(send::Error::Other(err)) => {
            // Local error, job is invalid, do not retry.
            smtp.disconnect();
            warn!(context, "Unable to load SMTP job: {err:#}.");
            SendResult::Failure(err)
        }
        Ok(()) => {
            record_success(context, transport_id)
                .await
                .with_context(|| {
                    format!("Failed to record successful use of transport {transport_id}")
                })
                .log_err(context)
                .ok();
            // Velta patch (#393): one success on this relay, this network.
            velta_karma_note_warn(context, transport_id, VELTA_KARMA_OK).await;
            SendResult::Success
        }
    };

    velta_stamp_attempt(context, msg_id, &via_addr, smtp.last_send_error.as_deref()).await;

    if let SendResult::Failure(err) = &status
        && let Some(msg_id) = msg_id
    {
        // We couldn't send the message, so mark it as failed
        match Message::load_from_db(context, msg_id).await {
            Ok(mut msg) => {
                if let Err(err) = message::set_msg_failed(context, &mut msg, &err.to_string()).await
                {
                    error!(context, "Failed to mark {msg_id} as failed: {err:#}.");
                }
            }
            Err(err) => {
                error!(
                    context,
                    "Failed to load {msg_id} to mark it as failed: {err:#}."
                );
            }
        }
    }
    status
}

/// Inserts a tombstone for `rfc724_mid`
/// and queues the message for SMTP sending.
pub(crate) fn insert_into_smtp(
    tx: &mut rusqlite::Transaction<'_>,
    rfc724_mid: &str,
    queued_msg: &QueuedMail,
) -> Result<()> {
    let now = tools::time();
    let msg_id = message::insert_tombstone(tx, rfc724_mid, false)?;
    queue::enqueue_mail(tx, now, msg_id, queued_msg, None)?;
    Ok(())
}

/// Sends message identified by `smtp` table rowid over SMTP connection.
///
/// Removes row if the message should not be retried, otherwise increments retry count.
pub(crate) async fn send_msg_to_smtp(context: &Context, smtp: &mut Smtp, rowid: i64) -> Result<()> {
    // Velta patch (#391): a new wake may try every relay again. Inside one
    // wake, velta_skip stops a rejected relay from being dialed twice.
    smtp.velta_skip.clear();
    if velta_prepare_bind(context, smtp, rowid).await? {
        return Ok(());
    }
    let velta_bound = smtp.velta_only.is_some();
    if let Err(err) = smtp
        .connect_configured(context)
        .await
        .context("SMTP connection failure")
    {
        velta_release_bind(smtp);
        smtp.last_send_error = Some(format!("{err:#}"));
        if velta_bound {
            // Only this row needs that relay. It waits for the next wake like
            // any other retry; the rows behind it are still sent in this one.
            if velta_bound_unreachable(context, rowid, smtp.last_send_error.as_deref()).await? {
                return Err(VeltaBoundPending.into());
            }
            return Ok(());
        }
        // Nothing connected: offline, every relay paused, or every relay
        // down — all one connect error. The budget never moves for a
        // connect that did not happen (#856): the row stays queued, the
        // scheduler retries, the message goes out on reconnect.
        return Err(err);
    }

    // Increase retry count as soon as we have an SMTP connection. This ensures that the message is
    // eventually removed from the queue by exceeding retry limit even in case of an error that
    // keeps happening early in the message sending code, e.g. failure to read the message from the
    // database.
    context
        .sql
        .execute("UPDATE smtp2 SET retries=retries+1 WHERE id=?", (rowid,))
        .await
        .context("failed to update retries count")?;

    let Some((queued_mail, msg_id, retries)) = context
        .sql
        .transaction_ext(true, |transaction| {
            let Some((msg_id, retries)) = transaction
                .query_row(
                    "SELECT msg_id, retries FROM smtp2 WHERE id=?",
                    (rowid,),
                    |row| {
                        let msg_id: MsgId = row.get(0)?;
                        let retries: i64 = row.get(1)?;
                        Ok((msg_id, retries))
                    },
                )
                .optional()?
            else {
                return Ok(None);
            };
            let queued_mail = queue::load_queued_mail(transaction, rowid)
                .with_context(|| format!("Failed to load queued mail for {rowid}"))?;
            Ok(Some((queued_mail, msg_id, retries)))
        })
        .await?
    else {
        velta_release_bind(smtp);
        return Ok(());
    };
    if retries > 6 {
        context
            .sql
            .execute("DELETE FROM smtp2 WHERE id=?", (rowid,))
            .await
            .context("Failed to remove message with exceeded retry limit from smtp table")?;
        if let Some(mut msg) = Message::load_from_db_optional(context, msg_id).await? {
            let text = msg
                .velta_smtp_err()
                .filter(|text| !text.is_empty())
                .unwrap_or_else(|| "Number of retries exceeded the limit.".to_string());
            message::set_msg_failed(context, &mut msg, &text).await?;
        }
        velta_clear_bind(context, msg_id).await?;
        velta_release_bind(smtp);
        return Ok(());
    }

    let mut recipients = queued_mail.recipients.clone();
    if queued_mail.bcc_self {
        let from_addr = smtp
            .connection
            .as_ref()
            .context("Not connected")?
            .from
            .to_string();
        add_self_recipients(
            context,
            &mut recipients,
            queued_mail.encryption.is_encrypted(),
            from_addr,
        )
        .await
        .context("Failed to add self recipients")?;
    }
    let mut sent_to_set: BTreeSet<String> =
        BTreeSet::from_iter(queued_mail.sent_to.iter().cloned());
    let recipients_list = recipients
        .into_iter()
        .filter(|addr| !sent_to_set.contains(AsRef::<str>::as_ref(addr)))
        .filter_map(
            |addr| match async_smtp::EmailAddress::new(addr.to_string()) {
                Ok(addr) => Some(addr),
                Err(err) => {
                    warn!(context, "Invalid recipient: {} {:?}.", addr, err);
                    None
                }
            },
        )
        .collect::<Vec<_>>();

    let public_key = key::load_self_public_key(context).await?;
    let secret_key = key::load_self_secret_key(context).await?;
    let from_addr = smtp
        .connection
        .as_ref()
        .context("Not connected")?
        .from
        .to_string();

    let transport_id = smtp
        .connection
        .as_ref()
        .context("Not connected")?
        .transport_id;
    let chunk_size = context
        .get_max_smtp_rcpt_to(transport_id, &from_addr)
        .await?
        .max(1);

    let rendered_mail =
        mimefactory::render_queued_mail(queued_mail, &public_key, &secret_key, from_addr.clone())?;
    let body = rendered_mail.message;

    info!(
        context,
        "Try number {retries} to send message {msg_id} (entry {rowid}) over SMTP."
    );
    let mut unsent = recipients_list.as_slice();
    let status = loop {
        let unsent_len = u32::try_from(unsent.len()).context("Too many SMTP recipients")?;
        let split_index = usize::try_from(chunk_size.min(unsent_len))
            .context("Failed to convert SMTP chunk size")?;
        let (chunk, rest) = unsent.split_at(split_index);
        for sent_to_addr in chunk {
            let sent_to_addr_string = sent_to_addr.to_string();
            if !sent_to_set.insert(sent_to_addr_string) {
                error!(context, "Attempted to send to {sent_to_addr} twice.");
            }
        }
        let status = velta_send_trying_relays(context, chunk, body.as_str(), smtp, msg_id).await;
        if !matches!(status, SendResult::Success) || rest.is_empty() {
            break status;
        }
        let sent_to_str = sent_to_set
            .iter()
            .map(|a| a.as_ref())
            .collect::<Vec<&str>>()
            .join(" ");
        context
            .sql
            .execute(
                "UPDATE smtp2 SET sent_to=? WHERE id=?",
                (sent_to_str, rowid),
            )
            .await?;
        unsent = rest;
    };

    match status {
        SendResult::Retry => {}
        SendResult::Success => {
            context
                .sql
                .execute("DELETE FROM smtp2 WHERE id=?", (rowid,))
                .await?;
            velta_clear_bind(context, msg_id).await?;

            let sent_to_len = sent_to_set.len();
            debug_assert!(sent_to_len > 0);
            let info_msg = format!(
                "Message len={} was SMTP-sent to {sent_to_len} recipients.",
                body.len()
            );
            info!(context, "{info_msg}.");
            context.emit_event(EventType::SmtpMessageSent(info_msg));
        }
        SendResult::Failure(_) => {
            context
                .sql
                .execute("DELETE FROM smtp2 WHERE id=?", (rowid,))
                .await?;
            velta_clear_bind(context, msg_id).await?;
        }
    };

    velta_release_bind(smtp);
    match status {
        SendResult::Retry => Err(format_err!("Retry")),
        SendResult::Success => {
            if !msg_has_pending_smtp_job(context, msg_id).await? {
                msg_id.set_delivered(context).await?;
            }
            Ok(())
        }
        SendResult::Failure(err) => Err(format_err!("{err}")),
    }
}

pub(crate) async fn msg_has_pending_smtp_job(
    context: &Context,
    msg_id: MsgId,
) -> Result<bool, Error> {
    context
        .sql
        .exists("SELECT COUNT(*) FROM smtp2 WHERE msg_id=?", (msg_id,))
        .await
}

/// Attempts to send queued MDNs.
async fn send_mdns(context: &Context, connection: &mut Smtp) -> Result<()> {
    loop {
        if !context.ratelimit.read().await.can_send() {
            info!(context, "Ratelimiter does not allow sending MDNs now.");
            return Ok(());
        }

        let more_mdns = send_mdn(context, connection).await?;
        if !more_mdns {
            // No more MDNs to send or one of them failed.
            return Ok(());
        }
    }
}

/// Tries to send all messages currently in `smtp`, `smtp_status_updates` and `smtp_mdns` tables.
pub(crate) async fn send_smtp_messages(context: &Context, connection: &mut Smtp) -> Result<()> {
    let ratelimited = if context.ratelimit.read().await.can_send() {
        // add status updates and sync messages to end of sending queue
        context.send_sync_msg().await?;
        context.flush_status_updates().await?;
        false
    } else {
        true
    };

    let rowids = context
        .sql
        .query_map_vec("SELECT id FROM smtp2 ORDER BY id ASC", (), |row| {
            let rowid: i64 = row.get(0)?;
            Ok(rowid)
        })
        .await?;

    info!(context, "Selected rows from SMTP queue: {rowids:?}.");
    let mut velta_bound_pending = false;
    for rowid in rowids {
        match send_msg_to_smtp(context, connection, rowid).await {
            // Velta patch (#394): a bound row whose relay did not connect
            // waits for the next wake. The rows behind it are still sent.
            Err(err) if err.is::<VeltaBoundPending>() => velta_bound_pending = true,
            res => res.context("Failed to send message")?,
        }
    }

    // although by slow sending, ratelimit may have been expired meanwhile,
    // do not attempt to send MDNs if ratelimited happened before on status-updates/sync:
    // instead, let the caller recall this function so that more important status-updates/sync are sent out.
    if !ratelimited {
        send_mdns(context, connection)
            .await
            .context("Failed to send MDNs")?;
    }
    // Velta patch (#394): the scheduler retries "Retry" after the idle.
    if velta_bound_pending {
        bail!("Retry");
    }
    Ok(())
}

async fn delete_mdns_by_rfc724_mid(
    context: &Context,
    rfc724_mid: &str,
    additional_rfc724_mids: Vec<String>,
) -> Result<()> {
    context
        .sql
        .transaction(|transaction| {
            let mut stmt = transaction.prepare("DELETE FROM smtp_mdns WHERE rfc724_mid = ?")?;
            stmt.execute((rfc724_mid,))?;
            for additional_rfc724_mid in additional_rfc724_mids {
                stmt.execute((additional_rfc724_mid,))?;
            }
            Ok(())
        })
        .await
}

/// Tries to send MDN for message identified by `rfc724_mdn` to `contact_id`.
///
/// Attempts to aggregate additional MDNs for `contact_id` into sent MDN.
///
/// On failure returns an error without removing any `smtp_mdns` entries, the caller is responsible
/// for removing the corresponding entry to prevent endless loop in case the entry is invalid, e.g.
/// points to non-existent message or contact.
///
/// Returns true on success, false on temporary error.
async fn send_mdn_rfc724_mid(
    context: &Context,
    rfc724_mid: &str,
    contact_id: ContactId,
    smtp: &mut Smtp,
) -> Result<bool> {
    let contact = Contact::get_by_id(context, contact_id).await?;
    if contact.is_blocked() {
        return Err(format_err!("Contact is blocked"));
    }

    // Try to aggregate additional MDNs into this MDN.
    let additional_rfc724_mids = context
        .sql
        .query_map_vec(
            "SELECT rfc724_mid
             FROM smtp_mdns
             WHERE from_id=? AND rfc724_mid!=?",
            (contact_id, &rfc724_mid),
            |row| {
                let rfc724_mid: String = row.get(0)?;
                Ok(rfc724_mid)
            },
        )
        .await?;

    let queued_mdn = mimefactory::mdn(
        context,
        contact_id,
        rfc724_mid,
        additional_rfc724_mids.clone(),
    )
    .await?;
    let bcc_self = queued_mdn.bcc_self;

    let encrypted = queued_mdn.encryption.is_encrypted();
    let mut recipients = queued_mdn.recipients.clone();

    let public_key = key::load_self_public_key(context).await?;
    let secret_key = key::load_self_secret_key(context).await?;
    let from = smtp
        .connection
        .as_ref()
        .context("Not connected")?
        .from
        .to_string();
    let rendered_msg =
        mimefactory::render_queued_mail(queued_mdn, &public_key, &secret_key, from.clone())?;
    let body = rendered_msg.message;

    if bcc_self {
        add_self_recipients(context, &mut recipients, encrypted, from).await?;
    }
    let recipients: Vec<_> = recipients
        .into_iter()
        .filter_map(|addr| {
            async_smtp::EmailAddress::new(addr.clone())
                .with_context(|| format!("Invalid recipient: {addr}"))
                .log_err(context)
                .ok()
        })
        .collect();
    context
        .sql
        .transaction(|tx| message::insert_tombstone(tx, &rendered_msg.rfc724_mid, false))
        .await?;
    match smtp_send(context, &recipients, &body, smtp, None).await {
        SendResult::Success => {
            if !recipients.is_empty() {
                info!(context, "Successfully sent MDN for {rfc724_mid}.");
            }
            delete_mdns_by_rfc724_mid(context, rfc724_mid, additional_rfc724_mids).await?;
            Ok(true)
        }
        SendResult::Retry => {
            info!(
                context,
                "Temporary SMTP failure while sending an MDN for {rfc724_mid}."
            );
            Ok(false)
        }
        SendResult::Failure(err) => Err(err),
    }
}

/// Tries to send a single MDN. Returns true if more MDNs should be sent.
async fn send_mdn(context: &Context, smtp: &mut Smtp) -> Result<bool> {
    context
        .sql
        .execute("DELETE FROM smtp_mdns WHERE retries > 6", [])
        .await?;
    let Some(msg_row) = context
        .sql
        .query_row_optional(
            "SELECT rfc724_mid, from_id FROM smtp_mdns ORDER BY retries LIMIT 1",
            [],
            |row| {
                let rfc724_mid: String = row.get(0)?;
                let from_id: ContactId = row.get(1)?;
                Ok((rfc724_mid, from_id))
            },
        )
        .await?
    else {
        return Ok(false);
    };
    let (rfc724_mid, contact_id) = msg_row;

    // Connect SMTP after checking that we have an MDN to send,
    // but before increasing MDN retry counter.
    // If we don't have an MDN, no need to connect.
    // If we are offline and cannot connect, it is not a failure of an MDN.
    if let Err(err) = smtp
        .connect_configured(context)
        .await
        .context("SMTP connection failure while preparing to send MDNs")
    {
        smtp.last_send_error = Some(format!("{err:#}"));
        return Err(err);
    }

    context
        .sql
        .execute(
            "UPDATE smtp_mdns SET retries=retries+1 WHERE rfc724_mid=?",
            (rfc724_mid.clone(),),
        )
        .await
        .context("Failed to update MDN retries count")?;

    match send_mdn_rfc724_mid(context, &rfc724_mid, contact_id, smtp).await {
        Err(err) => {
            // If there is an error, for example there is no message corresponding to the msg_id in the
            // database, do not try to send this MDN again.
            warn!(
                context,
                "Error sending MDN for {rfc724_mid}, removing it: {err:#}."
            );
            context
                .sql
                .execute("DELETE FROM smtp_mdns WHERE rfc724_mid = ?", (rfc724_mid,))
                .await?;
            Err(err)
        }
        Ok(false) => {
            bail!("Temporary error while sending an MDN");
        }
        Ok(true) => {
            // Successfully sent MDN.
            Ok(true)
        }
    }
}

/// Adds self-addresses to `recipients` as necessary.
/// This doesn't check `Config::BccSelf`, it should be checked by the caller if needed.
pub(crate) async fn add_self_recipients(
    context: &Context,
    recipients: &mut Vec<String>,
    encrypted: bool,
    from: String,
) -> Result<()> {
    // Avoid sending unencrypted messages to all transports,
    // chatmail relays won't accept them. Normally the user should have
    // a non-chatmail sending transport to send unencrypted messages.
    if encrypted {
        for addr in context.get_self_addrs().await? {
            if addr != from {
                recipients.push(addr);
            }
        }
    }
    // `from` must be the last addr
    // because `receive_imf_inner()` marks the message as 'delivered'
    // if it arrives to the self-server via `bcc_self`.
    // This helps with marking messages as delivered
    // if the server is slow and we never get an `OK` response
    // before the connection times out.
    recipients.push(from);

    Ok(())
}

#[cfg(test)]
mod smtp_tests;
""",
        where='replace',
        text=r"""//! # SMTP transport module.

mod connect;
pub(crate) mod queue;
pub mod send;

use std::collections::BTreeSet;

use anyhow::{Context as _, Error, Result, bail, format_err};
use async_smtp::response::{Category, Code, Detail};
use async_smtp::{EmailAddress, SmtpTransport};
use rusqlite::OptionalExtension as _;
use tokio::task;

use crate::contact::{Contact, ContactId};
use crate::context::Context;
use crate::events::EventType;
use crate::key;
use crate::log::{LogExt, warn};
use crate::message::Message;
use crate::message::{self, MsgId};
use crate::mimefactory;
use crate::net::proxy::ProxyConfig;
use crate::net::session::SessionBufStream;
use crate::scheduler::connectivity::{Connectivity, ConnectivityStore};
use crate::smtp::queue::QueuedMail;
use crate::tools::{self, time_elapsed};
use crate::transport::{
    ConfiguredLoginParam, ConfiguredServerLoginParam, prioritize_server_login_params,
};

/// SMTP connection with information about it.
#[derive(Debug)]
struct Connection {
    transport: SmtpTransport<Box<dyn SessionBufStream>>,

    /// Email address that should be put into the From field when sending over this connection.
    from: EmailAddress,

    /// ID of the transport from which SMTP connection configuration comes from.
    transport_id: u32,

    /// Timestamp of last successful send/receive network interaction
    /// (eg connect or send succeeded).
    last_success: tools::Time,
}

#[derive(Default)]
pub(crate) struct Smtp {
    /// SMTP connection.
    connection: Option<Connection>,

    pub(crate) connectivity: ConnectivityStore,

    /// Velta patch (#79, re-apply on core upgrades): the transport the SMTP
    /// loop is currently bound to, shared so the connectivity HTML (which
    /// only sees `SmtpConnectionState`) can report failover. 0 = not
    /// connected. Written on connect/disconnect, read by
    /// `get_connectivity_html`.
    pub(crate) sending_transport: std::sync::Arc<std::sync::atomic::AtomicU32>,

    /// If sending the last message failed, contains the error message.
    pub(crate) last_send_error: Option<String>,

    /// Velta patch (#11): when each transport last failed to connect (cleared
    /// on success). A pinned send transport that failed within
    /// `VELTA_PIN_BACKOFF` is tried last, not first.
    pub(crate) velta_connect_failed: std::collections::BTreeMap<u32, tools::Time>,

    /// Velta patch (#391): transports already tried for the message in
    /// flight. `connect_configured` skips them so a rejection rotates now.
    pub(crate) velta_skip: std::collections::BTreeSet<u32>,

    /// Transport `smtp_send` just used. Survives `disconnect`.
    pub(crate) velta_last_id: Option<u32>,

    /// Velta patch (#394): when set, `connect_configured` dials only this
    /// address, so a retry onto one relay does not rotate away from it.
    pub(crate) velta_only: Option<String>,

    /// Velta patch (#391): how the last send attempt asked to be retried.
    /// `None` when it was not a reply the rotation classifies.
    pub(crate) velta_attempt: Option<VeltaAttempt>,

    /// Relays `connect_configured` dialed on its last call. Zero when every
    /// candidate was already tried or skipped.
    pub(crate) velta_connect_attempts: u32,

    /// Velta patch (#391): consecutive connect failures per transport (cleared
    /// on a successful connect). A transport is demoted persistently only
    /// after `VELTA_CONNECT_DEMOTE_AFTER` in a row.
    pub(crate) velta_connect_streak: std::collections::BTreeMap<u32, u32>,

    /// SMTP status class of the last reply: 400 or 500. None when the
    /// connection dropped without a reply (#896).
    pub(crate) velta_reply_code: Option<u16>,
}

/// Velta patch (#11, re-apply on core upgrades): ui config key holding the
/// address of the transport the user chose for sending ("Use for sending").
/// Velta-owned so upstream's removal of `ConfiguredAddr` (#8711) can't break
/// it. Unset, empty, or naming a removed transport = no pin.
pub(crate) const VELTA_SEND_TRANSPORT_KEY: &str = "ui.velta.send_transport";

/// Velta patch (#30, #286): "1" = send only via the pinned transport, no
/// failover. Receiving stays multi-relay. Ignored without a pin.
pub(crate) const VELTA_SEND_STRICT_KEY: &str = "ui.velta.send_strict";

/// Velta patch (#11): how long a pinned transport that failed to connect
/// yields to the most recently successful one. Bounds the cost of a dead pin
/// to one connect timeout per window; after it the pin is tried first again.
pub(crate) const VELTA_PIN_BACKOFF: std::time::Duration = std::time::Duration::from_secs(300);

/// Velta patch (#11): id of the pinned send transport, if the pin names an
/// existing transport.
pub(crate) async fn velta_pinned_transport(context: &Context) -> Result<Option<u32>> {
    let Some(addr) = context
        .get_ui_config(VELTA_SEND_TRANSPORT_KEY)
        .await?
        .map(|addr| addr.trim().to_lowercase())
        .filter(|addr| !addr.is_empty())
    else {
        return Ok(None);
    };
    // Velta patch (#24, #189): a paused transport is never pinned.
    if crate::transport::velta_disabled_transports(context)
        .await?
        .contains(&addr)
    {
        return Ok(None);
    }
    context
        .sql
        .query_get_value("SELECT id FROM transports WHERE addr=?", (addr,))
        .await
}

/// Velta patch (#391): how many connect failures in a row (no successful
/// connect between) it takes to forget a transport's last success and persist
/// an `smtp_failure` row. One flaky connect must not make core forget a
/// working relay: the row survives restarts and, with a pin, backs it off for
/// `VELTA_PIN_BACKOFF` after every restart.
pub(crate) const VELTA_CONNECT_DEMOTE_AFTER: u32 = 3;

/// Velta patch (#391): count a failed connect to `transport_id`. Returns
/// whether the transport was demoted: only the `VELTA_CONNECT_DEMOTE_AFTER`-th
/// consecutive failure (and later ones) calls `record_failure`; earlier ones
/// leave `smtp_success` / `smtp_failure` untouched.
async fn velta_note_connect_failure(
    context: &Context,
    streak: &mut std::collections::BTreeMap<u32, u32>,
    transport_id: u32,
) -> Result<bool> {
    let count = streak.entry(transport_id).or_insert(0);
    *count = count.saturating_add(1);
    if *count < VELTA_CONNECT_DEMOTE_AFTER {
        return Ok(false);
    }
    record_failure(context, transport_id).await?;
    Ok(true)
}

/// Velta patch (#11): whether the pin is backing off after a recent connect
/// failure.
fn velta_pin_backed_off(
    connect_failed: &std::collections::BTreeMap<u32, tools::Time>,
    pin: u32,
) -> bool {
    connect_failed
        .get(&pin)
        .is_some_and(|failed_at| time_elapsed(failed_at) < VELTA_PIN_BACKOFF)
}

/// Velta patch (#11, core 2.64+): the server rejected a send on this
/// transport. Upstream records an `smtp_failure` row and disconnects so the
/// next connect falls back to another transport; back the pin off for
/// VELTA_PIN_BACKOFF too, so the pin does not override that fallback. The
/// pin is retried once the backoff expires or after it connects again.
fn velta_note_send_failure(
    failed: &mut std::collections::BTreeMap<u32, tools::Time>,
    transport_id: u32,
) {
    let now = tools::Time::now();
    failed.insert(transport_id, now);
}

/// Velta patch (#11, core 2.64+): the in-memory backoff is lost on restart,
/// but upstream's `smtp_failure` row survives until the transport sends
/// successfully again. If the pin has an active failure row and no backoff
/// entry yet, start the backoff now instead of letting the pin win.
async fn velta_seed_send_failure(
    context: &Context,
    pin: Option<u32>,
    failed: &mut std::collections::BTreeMap<u32, tools::Time>,
) -> Result<()> {
    let Some(pin) = pin else { return Ok(()) };
    if failed.contains_key(&pin) {
        return Ok(());
    }
    if context
        .sql
        .exists(
            "SELECT COUNT(*) FROM smtp_failure WHERE transport_id=?",
            (pin,),
        )
        .await?
    {
        failed.insert(pin, tools::Time::now());
    }
    Ok(())
}

pub(crate) const VELTA_SMTP_LAST_ERROR_KEY: &str = "ui.velta.smtp_last_error";

/// 5.1.x / 5.2.x name the recipient. Other 5xx is the relay.
fn velta_smtp_recipient(response: &async_smtp::response::Response) -> bool {
    matches!(
        response.first_word(),
        Some(word) if word.starts_with("5.1.") || word.starts_with("5.2.")
    )
}

/// Velta #391: how a permanent reply sorts for the rotation.
#[derive(Debug, PartialEq, Eq)]
enum VeltaRejection {
    /// 5.1.x / 5.2.x names the recipient: the message fails.
    Recipient,
    /// 5.5.0 is a fake permanent: retry, on the same relay order.
    Retry,
    /// About the relay: try the next one in this burst.
    Rotate,
}

fn velta_rejection(
    response: &async_smtp::response::Response,
    maybe_transient: bool,
) -> VeltaRejection {
    if velta_smtp_recipient(response) {
        VeltaRejection::Recipient
    } else if maybe_transient {
        VeltaRejection::Retry
    } else {
        VeltaRejection::Rotate
    }
}

/// Velta #391: how the last send attempt asked to be retried.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum VeltaAttempt {
    /// A permanent reply that is about the relay.
    PermanentRelay,
    /// A transient reply, a dropped connection, or the fake-permanent 5.5.0.
    Other,
}

/// Velta #391: what one wake tried, for the decision it makes when a
/// rotation runs out of relays.
#[derive(Debug)]
struct VeltaRotation {
    /// Every attempt of this wake was a permanent reply about the relay.
    only_permanent: bool,
    last_reply: Option<String>,
}

impl VeltaRotation {
    fn new() -> Self {
        Self {
            only_permanent: true,
            last_reply: None,
        }
    }

    fn note(&mut self, attempt: Option<VeltaAttempt>, error: Option<&str>) {
        match attempt {
            Some(VeltaAttempt::PermanentRelay) => self.last_reply = error.map(str::to_string),
            _ => self.only_permanent = false,
        }
    }

    /// The failure for a wake whose every relay was tried, or `None` to keep
    /// the message queued. Upstream fails a permanent error on the first
    /// reply; waiting out the retry limit instead only postponed that failure
    /// by up to half an hour, most visibly on a single-relay account.
    fn failure(&self) -> Option<Error> {
        if !self.only_permanent {
            return None;
        }
        self.last_reply
            .as_deref()
            .map(|reply| format_err!("Permanent SMTP error: {reply}"))
    }
}

async fn velta_relay_error_note(context: &Context, addr: &str, err: Option<&str>) {
    let key = addr.trim().to_lowercase();
    if key.is_empty() {
        return;
    }
    let prev = context
        .get_ui_config(VELTA_SMTP_LAST_ERROR_KEY)
        .await
        .ok()
        .flatten()
        .unwrap_or_default();
    let mut map: serde_json::Map<String, serde_json::Value> =
        serde_json::from_str(&prev).unwrap_or_default();
    match err.map(str::trim).filter(|text| !text.is_empty()) {
        Some(text) => {
            map.insert(
                key,
                serde_json::Value::String(text.chars().take(300).collect()),
            );
        }
        None => {
            map.remove(&key);
        }
    }
    let blob = if map.is_empty() {
        String::new()
    } else {
        serde_json::Value::Object(map).to_string()
    };
    if prev == blob {
        return;
    }
    let value = if blob.is_empty() {
        None
    } else {
        Some(blob.as_str())
    };
    if let Err(err) = context
        .set_ui_config(VELTA_SMTP_LAST_ERROR_KEY, value)
        .await
    {
        warn!(context, "Failed to store the relay error: {err:#}.");
    }
}

async fn velta_stamp_attempt(
    context: &Context,
    msg_id: Option<MsgId>,
    via: &str,
    err: Option<&str>,
) {
    velta_relay_error_note(context, via, err).await;
    let Some(msg_id) = msg_id else {
        return;
    };
    let Ok(mut msg) = Message::load_from_db(context, msg_id).await else {
        return;
    };
    msg.param.set(crate::param::Param::VeltaSmtpVia, via);
    if let Some(text) = err.map(str::trim).filter(|text| !text.is_empty()) {
        // Bounded like the per-relay note: the reply is remote text that the
        // clients show on the bubble.
        msg.param.set(
            crate::param::Param::VeltaSmtpErr,
            text.chars().take(300).collect::<String>(),
        );
    }
    if let Err(err) = msg.update_param(context).await {
        warn!(
            context,
            "Failed to stamp the SMTP attempt on {msg_id}: {err:#}."
        );
    }
}

/// Velta #391: fails the message for the rejection the rotation below turns
/// into a `Failure`. `smtp_send` does this for its own `Failure` results
/// only, and the queue entry goes away whatever returns one.
async fn velta_fail_queued_msg(context: &Context, msg_id: MsgId, err: &Error) {
    match Message::load_from_db(context, msg_id).await {
        Ok(mut msg) => {
            if let Err(err) = message::set_msg_failed(context, &mut msg, &err.to_string()).await {
                error!(context, "Failed to mark {msg_id} as failed: {err:#}.");
            }
        }
        Err(err) => {
            error!(
                context,
                "Failed to load {msg_id} to mark it as failed: {err:#}."
            );
        }
    }
}

/// On a relay-class rejection, connect the next transport and send this
/// chunk again before the 30s idle. A recipient 5.1/5.2 still fails the
/// message. Strict pin has one candidate, so it is tried once.
///
/// Velta patch (#391): when nothing is left to dial, a wake whose every
/// attempt was rejected for good fails the message with the last reply, as
/// upstream did on the first one. A relay that merely could not be reached
/// keeps the message queued for the next wake.
async fn velta_send_trying_relays(
    context: &Context,
    recipients: &[async_smtp::EmailAddress],
    message: &str,
    smtp: &mut Smtp,
    msg_id: MsgId,
) -> SendResult {
    let mut rotation = VeltaRotation::new();
    loop {
        let status = smtp_send(context, recipients, message, smtp, Some(msg_id)).await;
        if !matches!(status, SendResult::Retry) {
            return status;
        }
        rotation.note(smtp.velta_attempt.take(), smtp.last_send_error.as_deref());
        if let Some(id) = smtp.velta_last_id.take() {
            smtp.velta_skip.insert(id);
        }
        if smtp.connect_configured(context).await.is_err() {
            // The reply that caused the rotation stays the last send error:
            // the connectivity status and the bubble show that one.
            if smtp.velta_connect_attempts == 0
                && let Some(err) = rotation.failure()
            {
                velta_fail_queued_msg(context, msg_id, &err).await;
                return SendResult::Failure(err);
            }
            return SendResult::Retry;
        }
    }
}

/// Velta patch (#11, #391): moves the pinned transport to the front of
/// upstream's order — or to the end, after every other relay, while it is
/// backing off. Strict pin never reaches here with other candidates.
fn velta_pin_first(
    transports: &mut Vec<(u32, ConfiguredLoginParam)>,
    pin: Option<u32>,
    connect_failed: &std::collections::BTreeMap<u32, tools::Time>,
) {
    let Some(pin) = pin else { return };
    let Some(pos) = transports.iter().position(|(id, _)| *id == pin) else {
        return;
    };
    let entry = transports.remove(pos);
    let at = if velta_pin_backed_off(connect_failed, pin) {
        transports.len()
    } else {
        0
    };
    transports.insert(at, entry);
}

/// Returns transports with their IDs in the order in which they should be
/// tried: the user's pinned send transport first (Velta patch #11), then
/// upstream's most-recently-successful order. Test-only since the patch:
/// `connect_configured` also applies the connect-failure backoff.
#[cfg(test)]
async fn sorted_transports(context: &Context) -> Result<Vec<(u32, ConfiguredLoginParam)>> {
    let mut transports = upstream_sorted_transports(context).await?;
    // Velta patch (#24, #189): paused transports are excluded, so tests
    // exercise the send order the production path uses.
    let velta_disabled = crate::transport::velta_disabled_transports(context).await?;
    transports.retain(|(_, lp)| !velta_disabled.contains(&lp.addr.to_lowercase()));
    let pin = velta_pinned_transport(context).await?;
    velta_pin_first(&mut transports, pin, &Default::default());
    Ok(transports)
}

/// Velta patch (#393, #896): relay score for one SMTP endpoint on one
/// network. The row key is the transport (that endpoint's protocol and port)
/// plus a salted hash of the default-route local address. IMAP is not in
/// this table. 10h window. The stored weights are samples; the score read
/// back is a bounded recency average that fades toward 0, not a running
/// sum. A relay needs `VELTA_KARMA_MIN_SAMPLES` events before its score
/// moves it. Salt and rows are dropped from backups in imex.
pub(crate) const VELTA_KARMA_WINDOW_SECS: i64 = 10 * 60 * 60;
pub(crate) const VELTA_KARMA_MIN_SAMPLES: i64 = 3;
pub(crate) const VELTA_KARMA_OK: i32 = 1;
pub(crate) const VELTA_KARMA_LIGHT: i32 = -2;
pub(crate) const VELTA_KARMA_MED: i32 = -4;
pub(crate) const VELTA_KARMA_HEAVY: i32 = -8;
pub(crate) const VELTA_KARMA_SALT_KEY: &str = "ui.velta.karma_salt";
pub(crate) const VELTA_KARMA_KEY: &str = "ui.velta.karma";
pub(crate) const VELTA_KARMA_STICK_KEY: &str = "ui.velta.karma_stick";
/// Dwell after a switch. A hard gap (see `VELTA_KARMA_MARGIN`) still switches.
pub(crate) const VELTA_KARMA_DWELL_SECS: i64 = 300;
/// Near-equal scores, in milli-units of the bounded average. A larger gap
/// is a hard failure and switches during the dwell.
pub(crate) const VELTA_KARMA_MARGIN: i64 = 80;
/// Bound-row and reject budget, from the first spending failure. Middle of
/// the 30-60 minute window in #896.
pub(crate) const VELTA_RETRY_BUDGET_SECS: i64 = 45 * 60;
pub(crate) const VELTA_COOLDOWN_SECS: i64 = 60;

fn velta_karma_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(HEX[usize::from(byte >> 4)] as char);
        out.push(HEX[usize::from(byte & 0x0f)] as char);
    }
    out
}

fn velta_karma_hash(salt: &str, token: &str) -> String {
    let mut hasher = <sha2::Sha256 as sha2::Digest>::new();
    sha2::Digest::update(&mut hasher, salt.as_bytes());
    sha2::Digest::update(&mut hasher, b"|");
    sha2::Digest::update(&mut hasher, token.as_bytes());
    velta_karma_hex(sha2::Digest::finalize(hasher).as_slice())
}

#[cfg(not(target_arch = "wasm32"))]
fn velta_route_ip(bind: &str, dest: &str) -> Option<String> {
    // UDP connect assigns the route and does not transmit.
    let sock = std::net::UdpSocket::bind(bind).ok()?;
    sock.connect(dest).ok()?;
    let ip = sock.local_addr().ok()?.ip();
    if ip.is_unspecified() {
        None
    } else {
        Some(ip.to_string())
    }
}

fn velta_route_token() -> String {
    #[cfg(target_arch = "wasm32")]
    {
        "unknown".to_string()
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        // 192.0.2.1 and 2001:db8::1 are documentation ranges.
        match (
            velta_route_ip("0.0.0.0:0", "192.0.2.1:9"),
            velta_route_ip("[::]:0", "[2001:db8::1]:9"),
        ) {
            (None, None) => "unknown".to_string(),
            (Some(v4), None) => v4,
            (None, Some(v6)) => v6,
            (Some(v4), Some(v6)) => format!("{v4}|{v6}"),
        }
    }
}

async fn velta_karma_salt(context: &Context) -> Result<String> {
    if let Some(salt) = context.get_ui_config(VELTA_KARMA_SALT_KEY).await?
        && salt.len() == 64
        && salt.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Ok(salt);
    }
    let mut raw = [0u8; 32];
    for chunk in raw.chunks_mut(8) {
        chunk.copy_from_slice(&rand::random::<u64>().to_le_bytes());
    }
    let salt = velta_karma_hex(&raw);
    context
        .set_ui_config(VELTA_KARMA_SALT_KEY, Some(&salt))
        .await?;
    Ok(salt)
}

async fn velta_karma_network_key(context: &Context) -> Result<String> {
    let salt = velta_karma_salt(context).await?;
    Ok(velta_karma_hash(&salt, &velta_route_token()))
}

async fn velta_karma_ensure(context: &Context) -> Result<()> {
    context
        .sql
        .execute(
            "CREATE TABLE IF NOT EXISTS velta_smtp_karma (\
                 transport_id INTEGER NOT NULL, \
                 network_key TEXT NOT NULL, \
                 at INTEGER NOT NULL, \
                 weight INTEGER NOT NULL)",
            (),
        )
        .await?;
    context
        .sql
        .execute(
            "CREATE INDEX IF NOT EXISTS velta_smtp_karma_idx \
             ON velta_smtp_karma (network_key, transport_id, at)",
            (),
        )
        .await?;
    Ok(())
}

async fn velta_karma_rows(
    context: &Context,
    network_key: &str,
) -> Result<Vec<(u32, String, i64, i64)>> {
    velta_karma_ensure(context).await?;
    let cutoff = crate::tools::time().saturating_sub(VELTA_KARMA_WINDOW_SECS);
    context
        .sql
        .execute("DELETE FROM velta_smtp_karma WHERE at < ?1", (cutoff,))
        .await?;
    let raw = context
        .sql
        .query_map_vec(
            "SELECT transports.id, transports.addr, \
                    velta_smtp_karma.at, velta_smtp_karma.weight \
             FROM transports \
             LEFT JOIN velta_smtp_karma \
               ON velta_smtp_karma.transport_id = transports.id \
              AND velta_smtp_karma.network_key = ?1 \
              AND velta_smtp_karma.at >= ?2",
            (network_key, cutoff),
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get::<_, Option<i64>>(2)?,
                    row.get::<_, Option<i32>>(3)?,
                ))
            },
        )
        .await?;
    let now = crate::tools::time();
    let mut grouped: std::collections::BTreeMap<u32, (String, Vec<(i64, i32)>)> =
        std::collections::BTreeMap::new();
    for (id, addr, at, weight) in raw {
        let entry = grouped.entry(id).or_insert_with(|| (addr, Vec::new()));
        if let (Some(at), Some(weight)) = (at, weight) {
            entry.1.push((at, weight));
        }
    }
    let mut rows = Vec::with_capacity(grouped.len());
    for (id, (addr, mut samples)) in grouped {
        samples.sort_by_key(|(at, _)| *at);
        let n = i64::try_from(samples.len()).unwrap_or(i64::MAX);
        rows.push((id, addr, velta_karma_ewma(&samples, now), n));
    }
    Ok(rows)
}

/// Bounded recency average in milli-units, neutral at 0. A fresh sample
/// keeps its full pull. An old one fades toward 0 with the time left in
/// the window, so a relay that has not been tried comes back without a
/// user clearing the table.
fn velta_karma_ewma(samples: &[(i64, i32)], now: i64) -> i64 {
    if samples.is_empty() {
        return 0;
    }
    let mut score: i64 = 0;
    let mut last = samples[0].0;
    for &(at, weight) in samples {
        let target: i64 = if weight > 0 { 1000 } else { -1000 };
        let pull = i64::from(weight.abs().clamp(1, 8));
        score = (score * (8 - pull) + target * pull) / 8;
        last = at;
    }
    let age = (now - last).clamp(0, VELTA_KARMA_WINDOW_SECS);
    score * (VELTA_KARMA_WINDOW_SECS - age) / VELTA_KARMA_WINDOW_SECS
}

/// True while the dwell has not finished and the challenger is not ahead
/// by `VELTA_KARMA_MARGIN`. A hard gap switches anyway.
fn velta_karma_gap_holds(gap: i64, dwell_left: bool) -> bool {
    dwell_left && gap < VELTA_KARMA_MARGIN
}

async fn velta_karma_publish(context: &Context, rows: &[(u32, String, i64, i64)]) -> Result<()> {
    let mut map = serde_json::Map::new();
    for (_id, addr, score, samples) in rows {
        if *samples <= 0 {
            continue;
        }
        map.insert(
            addr.clone(),
            serde_json::json!({ "s": score, "n": samples }),
        );
    }
    let blob = serde_json::Value::Object(map).to_string();
    let prev = context
        .get_ui_config(VELTA_KARMA_KEY)
        .await?
        .unwrap_or_default();
    if prev != blob {
        context.set_ui_config(VELTA_KARMA_KEY, Some(&blob)).await?;
    }
    Ok(())
}

/// Velta #393: whether a score can change an order at all: two relays or
/// more that may send. With one live relay there is nothing to reorder, so
/// no network key is made, nothing is stored and nothing is published.
async fn velta_karma_matters(context: &Context) -> Result<bool> {
    let disabled = crate::transport::velta_disabled_transports(context).await?;
    let live = ConfiguredLoginParam::load_all(context)
        .await?
        .into_iter()
        .filter(|(_, lp)| !disabled.contains(&lp.addr.to_lowercase()))
        .count();
    Ok(live >= 2)
}

async fn velta_karma_sort(
    context: &Context,
    transports: &mut [(u32, ConfiguredLoginParam)],
) -> Result<()> {
    if transports.len() < 2 || !velta_karma_matters(context).await? {
        return Ok(());
    }
    let key = velta_karma_network_key(context).await?;
    let rows = velta_karma_rows(context, &key).await?;
    velta_karma_publish(context, &rows).await?;
    let mut rank = std::collections::BTreeMap::<u32, i64>::new();
    let mut any = false;
    for (id, _addr, score, samples) in &rows {
        let scored = if *samples >= VELTA_KARMA_MIN_SAMPLES {
            *score
        } else {
            0
        };
        if scored != 0 {
            any = true;
        }
        rank.insert(*id, scored);
    }
    if any {
        transports.sort_by(|a, b| {
            rank.get(&b.0)
                .copied()
                .unwrap_or(0)
                .cmp(&rank.get(&a.0).copied().unwrap_or(0))
        });
        // A relay whose last sample is older than half the window is probed
        // into the second slot, never the first (#896). Fresh samples, and
        // a two-relay list, stay in score order.
        if transports.len() >= 3
            && let Ok(last) = velta_karma_last_seen(context, &key).await
        {
            let now = crate::tools::time();
            let half = VELTA_KARMA_WINDOW_SECS / 2;
            if let Some(pos) = transports.iter().position(|(id, _)| {
                last.get(id)
                    .is_some_and(|at| now.saturating_sub(*at) > half)
            }) && pos > 1
            {
                transports.swap(pos, 1);
            }
        }
        velta_karma_stick(context, transports, &rank).await?;
    }
    Ok(())
}

async fn velta_karma_last_seen(
    context: &Context,
    network_key: &str,
) -> Result<std::collections::BTreeMap<u32, i64>> {
    let rows = context
        .sql
        .query_map_vec(
            "SELECT transport_id, MAX(at) FROM velta_smtp_karma \
             WHERE network_key=?1 GROUP BY transport_id",
            (network_key,),
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .await?;
    Ok(rows.into_iter().collect())
}

async fn velta_karma_stick(
    context: &Context,
    transports: &mut [(u32, ConfiguredLoginParam)],
    rank: &std::collections::BTreeMap<u32, i64>,
) -> Result<()> {
    let Some((leader, _)) = transports.first() else {
        return Ok(());
    };
    let now = crate::tools::time();
    let (stick_id, stick_until) = context
        .get_ui_config(VELTA_KARMA_STICK_KEY)
        .await?
        .as_deref()
        .and_then(velta_parse_stick)
        .unwrap_or((None, 0));
    if let Some(id) = stick_id
        && now < stick_until
        && let Some(pos) = transports.iter().position(|(t, _)| *t == id)
        && pos != 0
    {
        let gap = rank.get(leader).copied().unwrap_or(0) - rank.get(&id).copied().unwrap_or(0);
        if velta_karma_gap_holds(gap, true) {
            transports.swap(0, pos);
        }
    }
    let leader = transports[0].0;
    let same = stick_id == Some(leader) && now < stick_until;
    if !same {
        let until = now + VELTA_KARMA_DWELL_SECS;
        context
            .set_ui_config(VELTA_KARMA_STICK_KEY, Some(&format!("{leader}:{until}")))
            .await?;
    }
    Ok(())
}

fn velta_parse_stick(raw: &str) -> Option<(Option<u32>, i64)> {
    let (id, until) = raw.split_once(':')?;
    Some((id.parse().ok(), until.parse().ok()?))
}

async fn velta_karma_note(context: &Context, transport_id: u32, weight: i32) -> Result<()> {
    if weight == 0 || !velta_karma_matters(context).await? {
        return Ok(());
    }
    let key = velta_karma_network_key(context).await?;
    velta_karma_ensure(context).await?;
    let at = crate::tools::time();
    let cutoff = at.saturating_sub(VELTA_KARMA_WINDOW_SECS);
    let stored = key.clone();
    context
        .sql
        .transaction(move |tx| {
            tx.execute("DELETE FROM velta_smtp_karma WHERE at < ?1", (cutoff,))?;
            tx.execute(
                "INSERT INTO velta_smtp_karma (transport_id, network_key, at, weight) \
                 VALUES (?1, ?2, ?3, ?4)",
                (transport_id, stored, at, weight),
            )?;
            Ok(())
        })
        .await?;
    if weight < 0 {
        velta_karma_cool(context, transport_id).await?;
    }
    let rows = velta_karma_rows(context, &key).await?;
    velta_karma_publish(context, &rows).await?;
    Ok(())
}

async fn velta_karma_cool(context: &Context, transport_id: u32) -> Result<()> {
    context
        .sql
        .execute(
            "CREATE TABLE IF NOT EXISTS velta_smtp_cooldown (\
                 transport_id INTEGER PRIMARY KEY, \
                 until INTEGER NOT NULL)",
            (),
        )
        .await?;
    let until = crate::tools::time() + VELTA_COOLDOWN_SECS;
    context
        .sql
        .execute(
            "INSERT OR REPLACE INTO velta_smtp_cooldown (transport_id, until) VALUES (?1, ?2)",
            (transport_id, until),
        )
        .await?;
    Ok(())
}

async fn velta_cooled_ids(context: &Context) -> Result<std::collections::BTreeSet<u32>> {
    let exists = context.sql.table_exists("velta_smtp_cooldown").await?;
    if !exists {
        return Ok(std::collections::BTreeSet::new());
    }
    let now = crate::tools::time();
    let ids = context
        .sql
        .query_map_vec(
            "SELECT transport_id FROM velta_smtp_cooldown WHERE until > ?1",
            (now,),
            |row| Ok(row.get(0)?),
        )
        .await?;
    Ok(ids.into_iter().collect())
}

/// Connect failures are inconclusive until some relay connected in this
/// wake, or connectivity says the network is up. An outage then stores
/// nothing (#896).
async fn velta_karma_flush_connect(context: &Context, notes: &[(u32, i32)], proved: bool) {
    if !proved {
        return;
    }
    for (id, weight) in notes {
        velta_karma_note_warn(context, *id, *weight).await;
    }
}

/// Drops the local score, the salt, the dwell, and cooldowns. Nothing here
/// is synced; backups already omit the table.
pub(crate) async fn velta_karma_reset(context: &Context) -> Result<()> {
    context
        .sql
        .execute("DROP TABLE IF EXISTS velta_smtp_karma", ())
        .await?;
    context
        .sql
        .execute("DROP TABLE IF EXISTS velta_smtp_cooldown", ())
        .await?;
    context.set_ui_config(VELTA_KARMA_SALT_KEY, None).await?;
    context.set_ui_config(VELTA_KARMA_KEY, None).await?;
    context.set_ui_config(VELTA_KARMA_STICK_KEY, None).await?;
    Ok(())
}

async fn velta_karma_note_warn(context: &Context, transport_id: u32, weight: i32) {
    if let Err(err) = velta_karma_note(context, transport_id, weight).await {
        warn!(
            context,
            "Failed to record relay karma for {transport_id}: {err:#}."
        );
    }
}

fn velta_karma_weight_permanent(resp: &async_smtp::response::Response) -> Option<i32> {
    let word = resp.first_word().unwrap_or("");
    // 5.1.x / 5.2.x are the recipient, not the relay.
    if word.starts_with("5.1.") || word.starts_with("5.2.") {
        return None;
    }
    // Upstream treats 5.5.0 as a fake permanent (retry).
    if word == "5.5.0" {
        return Some(VELTA_KARMA_LIGHT);
    }
    Some(VELTA_KARMA_HEAVY)
}

fn velta_karma_weight_smtp(err: &async_smtp::error::Error) -> Option<i32> {
    match err {
        async_smtp::error::Error::Permanent(resp) => velta_karma_weight_permanent(resp),
        async_smtp::error::Error::Transient(_) => Some(VELTA_KARMA_LIGHT),
        async_smtp::error::Error::Timeout(_) => Some(VELTA_KARMA_MED),
        _ => None,
    }
}

fn velta_karma_weight_text(text: &str) -> Option<i32> {
    let lower = text.to_ascii_lowercase();
    // Velta's resolver reports an empty answer as its own error and keeps
    // the resolver's reason in the log only, so a name that does not exist
    // and a resolver that is down look alike. Either way the relay is not
    // reachable from here: a timeout's weight, not the relay's own refusal.
    if lower.contains("could not find dns resolutions") {
        return Some(VELTA_KARMA_MED);
    }
    if lower.contains("certificate")
        || lower.contains("tls")
        || lower.contains("handshake")
        || lower.contains("connection refused")
    {
        Some(VELTA_KARMA_HEAVY)
    } else if lower.contains("timed out") || lower.contains("timeout") {
        Some(VELTA_KARMA_MED)
    } else {
        None
    }
}

fn velta_karma_weight_connect(err: &Error) -> Option<i32> {
    for cause in err.chain() {
        if let Some(smtp) = cause.downcast_ref::<async_smtp::error::Error>() {
            return velta_karma_weight_smtp(smtp);
        }
    }
    for cause in err.chain() {
        if let Some(io) = cause.downcast_ref::<std::io::Error>() {
            return match io.kind() {
                std::io::ErrorKind::TimedOut => Some(VELTA_KARMA_MED),
                std::io::ErrorKind::ConnectionRefused => Some(VELTA_KARMA_HEAVY),
                _ => velta_karma_weight_text(&io.to_string()),
            };
        }
    }
    velta_karma_weight_text(&format!("{err:#}"))
}

/// Upstream's order (most recently successful first), then Velta karma
/// (#393) once a relay has enough samples on this network.
async fn upstream_sorted_transports(context: &Context) -> Result<Vec<(u32, ConfiguredLoginParam)>> {
    let mut transports = context
        .sql
        .query_map_vec(
            "SELECT transports.id, configured_param FROM transports
             LEFT JOIN smtp_success ON smtp_success.transport_id=transports.id
             LEFT JOIN smtp_failure ON smtp_failure.transport_id=transports.id
             ORDER BY IFNULL(smtp_success.id, 0) DESC,
                      IFNULL(smtp_failure.id, 0) ASC,
                      transports.id ASC",
            (),
            |row| {
                let id: u32 = row.get(0)?;
                let json: String = row.get(1)?;
                let param = ConfiguredLoginParam::from_json(&json)?;
                Ok((id, param))
            },
        )
        .await?;
    if let Err(err) = velta_karma_sort(context, &mut transports).await {
        warn!(context, "Relay karma sort skipped: {err:#}.");
    }
    Ok(transports)
}

/// Records successful use of SMTP transport so it is tried first next time we connect to SMTP.
async fn record_success(context: &Context, transport_id: u32) -> Result<()> {
    // INSERT OR REPLACE essentially replaces rowid of the row
    // if the row exists already, so it becomes the highest rowid in the table.
    context
        .sql
        .transaction(|t| {
            t.execute(
                "INSERT OR REPLACE INTO smtp_success (transport_id) VALUES (?)",
                (transport_id,),
            )?;
            t.execute(
                "DELETE FROM smtp_failure WHERE transport_id = ?",
                (transport_id,),
            )?;
            Ok(())
        })
        .await?;
    Ok(())
}

/// Records a failure and removes last remembered success for
/// SMTP transport so another transport is tried next time.
async fn record_failure(context: &Context, transport_id: u32) -> Result<()> {
    context
        .sql
        .transaction(|t| {
            t.execute(
                "INSERT OR REPLACE INTO smtp_failure (transport_id) VALUES (?)",
                (transport_id,),
            )?;
            t.execute(
                "DELETE FROM smtp_success WHERE transport_id = ?",
                (transport_id,),
            )?;
            Ok(())
        })
        .await?;
    Ok(())
}

/// Velta patch (#394): send order for one wake. Paused relays are out.
/// Strict pin keeps only the pin. Pin backoff matches `connect_configured`.
pub(crate) async fn velta_send_candidates(
    context: &Context,
) -> Result<Vec<(u32, ConfiguredLoginParam)>> {
    let disabled = crate::transport::velta_disabled_transports(context).await?;
    let mut transports = upstream_sorted_transports(context).await?;
    transports.retain(|(_, lp)| !disabled.contains(&lp.addr.to_lowercase()));
    let pin = velta_pinned_transport(context).await?;
    let mut failed = std::collections::BTreeMap::new();
    velta_seed_send_failure(context, pin, &mut failed).await?;
    velta_pin_first(&mut transports, pin, &failed);
    let strict = pin.is_some()
        && context
            .get_ui_config(VELTA_SEND_STRICT_KEY)
            .await?
            .is_some_and(|v| v.trim() == "1");
    if strict {
        transports.retain(|(id, _)| Some(*id) == pin);
    }
    Ok(transports)
}

/// Velta patch (#394): the next relay after `failed_addr`, in send order.
/// Strict pin has no other relay. With no failed address, skip the relay a
/// normal retry would use first.
pub(crate) async fn velta_other_relay(
    context: &Context,
    failed_addr: Option<&str>,
) -> Result<String> {
    if context
        .get_ui_config(VELTA_SEND_STRICT_KEY)
        .await?
        .is_some_and(|v| v.trim() == "1")
    {
        bail!("Only the pinned relay can send.");
    }
    let mut transports = velta_send_candidates(context).await?;
    let failed = failed_addr.unwrap_or("").trim().to_lowercase();
    if !failed.is_empty() {
        transports.retain(|(_, lp)| !lp.addr.eq_ignore_ascii_case(&failed));
    } else if transports.len() > 1 {
        transports.remove(0);
    }
    transports
        .first()
        .map(|(_, lp)| lp.addr.clone())
        .context("No other relay is available.")
}

/// Velta patch (#394): re-queue `msg_id` bound to `addr`. An empty `addr`
/// picks [velta_other_relay]. The bind is the transport address, stored on
/// the message until that send is over: it goes when the message is sent and
/// when the send fails for good, and a plain retry drops it.
///
/// A message already in `smtp2` is not queued again. The extra row was sent
/// on the live relay, and that send's success dropped the bind, so the
/// button left the sending relay unchanged. `retries` restarts at 0. The
/// in-flight attempt is aborted and idle is woken, so this row dials the
/// bound relay. The chosen address is also written to
/// `ui.velta.send_transport`, so later messages try that relay first.
pub(crate) async fn velta_resend_via(context: &Context, msg_id: MsgId, addr: &str) -> Result<()> {
    let mut msg = Message::load_from_db(context, msg_id).await?;
    if msg.from_id != ContactId::SELF {
        bail!("can resend only own messages");
    }
    let chosen = if addr.trim().is_empty() {
        velta_other_relay(context, msg.velta_smtp_via().as_deref()).await?
    } else {
        let want = addr.trim();
        if crate::transport::velta_disabled_transports(context)
            .await?
            .contains(&want.to_lowercase())
        {
            bail!("That relay is paused.");
        }
        if context
            .get_ui_config(VELTA_SEND_STRICT_KEY)
            .await?
            .is_some_and(|v| v.trim() == "1")
        {
            bail!("Only the pinned relay can send.");
        }
        velta_send_candidates(context)
            .await?
            .into_iter()
            .find(|(_, lp)| lp.addr.eq_ignore_ascii_case(want))
            .map(|(_, lp)| lp.addr)
            .context("That relay is not available.")?
    };
    // After the checks: a refused retry must not move the pin. `chosen` is
    // the listed address, including when the dialog passed an empty "Next relay".
    context
        .set_ui_config(VELTA_SEND_TRANSPORT_KEY, Some(&chosen))
        .await?;
    msg.param.set(crate::param::Param::VeltaSmtpBind, chosen);
    msg.update_param(context).await?;
    if msg_has_pending_smtp_job(context, msg_id).await? {
        velta_smtp_retry_cols(context).await?;
        context
            .sql
            .execute(
                "UPDATE smtp2 SET retries=0, connect_failures_bound=0, reject_failures=0, \
                 first_queued_at=0, next_attempt_at=0, last_error_kind='', dup_possible=0 \
                 WHERE msg_id=?",
                (msg_id,),
            )
            .await?;
    } else {
        // The plain resend_msgs drops a bind; this one was just set.
        crate::chat::resend_msgs_ext(context, &[msg_id], None).await?;
    }
    context.scheduler.velta_kick_smtp();
    context.scheduler.interrupt_smtp().await;
    Ok(())
}

/// True when the bound relay is gone: the smtp row is dropped and the
/// message is failed. Otherwise `smtp.velta_only` is set for this wake.
async fn velta_prepare_bind(context: &Context, smtp: &mut Smtp, rowid: i64) -> Result<bool> {
    smtp.velta_only = None;
    let Some(msg_id) = context
        .sql
        .query_row_optional("SELECT msg_id FROM smtp2 WHERE id=?", (rowid,), |row| {
            row.get::<_, MsgId>(0)
        })
        .await?
    else {
        return Ok(false);
    };
    let Some(msg) = Message::load_from_db_optional(context, msg_id).await? else {
        return Ok(false);
    };
    let Some(bind) = msg.velta_smtp_bind().filter(|addr| !addr.trim().is_empty()) else {
        return Ok(false);
    };
    let Some((id, _)) = velta_send_candidates(context)
        .await?
        .iter()
        .find(|(_, lp)| lp.addr.eq_ignore_ascii_case(bind.trim()))
        .map(|(id, lp)| (*id, lp.addr.clone()))
    else {
        context
            .sql
            .execute("DELETE FROM smtp2 WHERE id=?", (rowid,))
            .await?;
        if let Some(mut failed) = Message::load_from_db_optional(context, msg_id).await? {
            message::set_msg_failed(context, &mut failed, "That relay is not available.").await?;
        }
        velta_clear_bind(context, msg_id).await?;
        return Ok(true);
    };
    if smtp
        .connection
        .as_ref()
        .is_some_and(|c| c.transport_id != id)
    {
        smtp.disconnect();
    }
    smtp.velta_only = Some(bind.trim().to_lowercase());
    Ok(false)
}

fn velta_release_bind(smtp: &mut Smtp) {
    if smtp.velta_only.take().is_some() {
        smtp.disconnect();
    }
}

/// Velta patch (#394): drops the bind, so a later plain retry uses the
/// normal relay order. Called whenever the bound send is over.
pub(crate) async fn velta_clear_bind(context: &Context, msg_id: MsgId) -> Result<()> {
    let Some(mut msg) = Message::load_from_db_optional(context, msg_id).await? else {
        return Ok(());
    };
    if msg.param.get(crate::param::Param::VeltaSmtpBind).is_some() {
        msg.param.remove(crate::param::Param::VeltaSmtpBind);
        msg.update_param(context).await?;
    }
    Ok(())
}

/// The scheduler sleeps until this instead of the exponential send backoff.
/// A wake before `next_attempt_at` is not an attempt (#896).
#[derive(Debug)]
pub(crate) struct VeltaDeferred(pub u64);

impl std::fmt::Display for VeltaDeferred {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "SMTP retry in {}s", self.0)
    }
}

impl std::error::Error for VeltaDeferred {}

/// One send attempt. Karma never reads `smtp2` counters; this is the only
/// thing the retry layer hands back (#896). The reply class is part of the
/// outcome even when the scheduler only branches on the variant.
#[derive(Debug)]
#[allow(dead_code)]
pub(crate) enum SendOutcome {
    Sent,
    /// Known offline. No counter moves.
    Offline,
    /// Paused, cooled, or nothing accepted a connection. No counter moves.
    NoRelayAvailable,
    /// Bound relay did not connect. `connect_failures_bound` moves.
    BoundRelayUnreachable,
    /// SMTP 4xx, or a relay 5xx that rotated and left the message queued.
    TransientReject {
        code: u16,
    },
    /// Recipient 5xx, or the time budget ran out.
    PermanentReject {
        code: u16,
    },
    /// The connection dropped after we may have sent DATA.
    Ambiguous,
}

async fn velta_smtp_retry_cols(context: &Context) -> Result<()> {
    let n: i64 = context
        .sql
        .query_row(
            "SELECT COUNT(*) FROM pragma_table_info('smtp2') WHERE name='next_attempt_at'",
            (),
            |row| row.get(0),
        )
        .await?;
    if n > 0 {
        return Ok(());
    }
    for sql in [
        "ALTER TABLE smtp2 ADD COLUMN connect_failures_bound INTEGER NOT NULL DEFAULT 0",
        "ALTER TABLE smtp2 ADD COLUMN reject_failures INTEGER NOT NULL DEFAULT 0",
        "ALTER TABLE smtp2 ADD COLUMN first_queued_at INTEGER NOT NULL DEFAULT 0",
        "ALTER TABLE smtp2 ADD COLUMN next_attempt_at INTEGER NOT NULL DEFAULT 0",
        "ALTER TABLE smtp2 ADD COLUMN last_error_kind TEXT NOT NULL DEFAULT ''",
        "ALTER TABLE smtp2 ADD COLUMN dup_possible INTEGER NOT NULL DEFAULT 0",
    ] {
        context.sql.execute(sql, ()).await?;
    }
    Ok(())
}

fn velta_backoff_secs(attempt: i64) -> i64 {
    let shift = u32::try_from(attempt.saturating_sub(1)).unwrap_or(0).min(6);
    15_i64.checked_shl(shift).unwrap_or(600).min(600)
}

/// Ids whose `next_attempt_at` has arrived. A future stamp is not a dial.
pub(crate) async fn velta_due_smtp_ids(context: &Context, now: i64) -> Result<Vec<i64>> {
    velta_smtp_retry_cols(context).await?;
    context
        .sql
        .query_map_vec(
            "SELECT id FROM smtp2 WHERE ifnull(next_attempt_at, 0) <= ?1 ORDER BY id ASC",
            (now,),
            |row| Ok(row.get(0)?),
        )
        .await
}

/// Velta patch (#394, #896): the relay of a bound row did not connect.
/// `connect_failures_bound` moves and `next_attempt_at` is set. The row
/// stays queued (true) until `VELTA_RETRY_BUDGET_SECS` from the first
/// spending failure, then the message fails (false). A row without a bind
/// is unchanged, including when `retries` was stuffed (#856).
async fn velta_bound_unreachable(context: &Context, rowid: i64, err: Option<&str>) -> Result<bool> {
    let Some(msg_id) = context
        .sql
        .query_row_optional("SELECT msg_id FROM smtp2 WHERE id=?", (rowid,), |row| {
            row.get::<_, MsgId>(0)
        })
        .await?
    else {
        return Ok(false);
    };
    // Not bound any more: nothing here is left to do.
    let Some(addr) = Message::load_from_db_optional(context, msg_id)
        .await?
        .and_then(|msg| msg.velta_smtp_bind())
        .map(|addr| addr.trim().to_string())
        .filter(|addr| !addr.is_empty())
    else {
        return Ok(false);
    };
    velta_smtp_retry_cols(context).await?;
    let now = crate::tools::time();
    let first: i64 = context
        .sql
        .query_row(
            "SELECT ifnull(first_queued_at, 0) FROM smtp2 WHERE id=?",
            (rowid,),
            |row| row.get(0),
        )
        .await?;
    let fails: i64 = context
        .sql
        .query_row(
            "SELECT ifnull(connect_failures_bound, 0) FROM smtp2 WHERE id=?",
            (rowid,),
            |row| row.get(0),
        )
        .await?;
    let started = if first == 0 { now } else { first };
    let next = fails + 1;
    let jitter = i64::try_from(rowid.unsigned_abs() % 5).unwrap_or(0);
    let at = now + velta_backoff_secs(next) + jitter;
    context
        .sql
        .execute(
            "UPDATE smtp2 SET connect_failures_bound=?1, first_queued_at=?2, \
             next_attempt_at=?3, last_error_kind='bound' WHERE id=?4",
            (next, started, at, rowid),
        )
        .await?;
    if now.saturating_sub(started) < VELTA_RETRY_BUDGET_SECS {
        info!(
            context,
            "Relay {addr} did not connect for row {rowid}; next attempt at {at}."
        );
        return Ok(true);
    }
    context
        .sql
        .execute("DELETE FROM smtp2 WHERE id=?", (rowid,))
        .await?;
    // The bubble shows why this relay never took the message.
    velta_stamp_attempt(context, Some(msg_id), &addr, err).await;
    let Some(mut msg) = Message::load_from_db_optional(context, msg_id).await? else {
        return Ok(false);
    };
    let text = msg
        .velta_smtp_err()
        .filter(|text| !text.is_empty())
        .unwrap_or_else(|| "Number of retries exceeded the limit.".to_string());
    message::set_msg_failed(context, &mut msg, &text).await?;
    velta_clear_bind(context, msg_id).await?;
    Ok(false)
}

impl Smtp {
    /// Create a new Smtp instances.
    pub fn new() -> Self {
        Default::default()
    }

    /// Disconnect the SMTP transport and drop it entirely.
    pub fn disconnect(&mut self) {
        if let Some(mut connection) = self.connection.take() {
            // Closing connection with a QUIT command may take some time, especially if it's a
            // stale connection and an attempt to send the command times out. Send a command in a
            // separate task to avoid waiting for reply or timeout.
            task::spawn(async move { connection.transport.quit().await });
        }
        self.sending_transport
            .store(0, std::sync::atomic::Ordering::SeqCst);
    }

    /// Return true if smtp was connected but is not known to
    /// have been successfully used the last 60 seconds
    pub fn has_maybe_stale_connection(&self) -> bool {
        self.connection
            .as_ref()
            .is_some_and(|connection| time_elapsed(&connection.last_success).as_secs() > 60)
    }

    /// Check whether we are connected.
    pub fn is_connected(&self) -> bool {
        self.connection.is_some()
    }

    /// Connect using configured parameters.
    pub async fn connect_configured(&mut self, context: &Context) -> Result<()> {
        if self.has_maybe_stale_connection() {
            info!(context, "Closing stale connection.");
            self.disconnect();
        }

        // Velta patch (#11): the user pinned another transport (or the pin's
        // backoff expired) — drop the live connection so the next connect
        // tries the pin first.
        let velta_pin = velta_pinned_transport(context).await?;
        velta_seed_send_failure(context, velta_pin, &mut self.velta_connect_failed).await?;
        let bound = self.connection.as_ref().map(|c| c.transport_id);
        if let (Some(pin), Some(bound)) = (velta_pin, bound)
            && pin != bound
            && !velta_pin_backed_off(&self.velta_connect_failed, pin)
        {
            info!(
                context,
                "Pinned send transport {pin} differs from bound transport {bound}, reconnecting."
            );
            self.disconnect();
        }

        // Velta patch (#24, #189): paused transports never send. If every
        // transport is paused, sending fails — the profile is offline by
        // choice.
        let velta_disabled = crate::transport::velta_disabled_transports(context).await?;
        // Velta patch (#30, #286): "Only send via the pinned relay".
        let velta_strict = velta_pin.is_some()
            && context
                .get_ui_config(VELTA_SEND_STRICT_KEY)
                .await?
                .is_some_and(|v| v.trim() == "1");
        if velta_strict
            && let (Some(pin), Some(bound)) =
                (velta_pin, self.connection.as_ref().map(|c| c.transport_id))
            && pin != bound
        {
            info!(
                context,
                "Velta: strict pin, closing connection on transport {bound}."
            );
            self.disconnect();
        }
        // Velta patch (#24, #260): pausing a relay closes its LIVE connection
        // too — the candidate filter below only stops new connects, so
        // queued mail kept flowing through the paused relay until the
        // stale-connection timeout (60 s of no successful send) closed it.
        let bound_addr = upstream_sorted_transports(context)
            .await?
            .into_iter()
            .find(|(id, _)| {
                self.connection
                    .as_ref()
                    .is_some_and(|c| c.transport_id == *id)
            })
            .map(|(_, lp)| lp.addr.to_lowercase());
        // A live connection returns before the velta_only filter below, so a
        // bind onto another relay would keep sending on this one.
        if let Some(only) = &self.velta_only {
            let same = bound_addr
                .as_deref()
                .is_some_and(|addr| addr.eq_ignore_ascii_case(only));
            if self.is_connected() && !same {
                info!(
                    context,
                    "Velta: live SMTP relay is not the bound relay {only}, reconnecting."
                );
                self.disconnect();
            }
        }
        if self.is_connected()
            && let Some(addr) = bound_addr
            && velta_disabled.contains(&addr)
        {
            info!(
                context,
                "Velta: bound send transport is paused, closing the connection."
            );
            self.disconnect();
        }
        if self.is_connected() {
            return Ok(());
        }

        self.connectivity.set_connecting(context);
        let proxy_config = ProxyConfig::load(context).await?;
        // Velta patch (#11): pinned transport first unless backing off.
        let mut transports = upstream_sorted_transports(context).await?;
        transports.retain(|(_, lp)| !velta_disabled.contains(&lp.addr.to_lowercase()));
        velta_pin_first(&mut transports, velta_pin, &self.velta_connect_failed);
        let velta_strict_addr = if velta_strict {
            transports.retain(|(id, _)| Some(*id) == velta_pin);
            transports.first().map(|(_, lp)| lp.addr.clone())
        } else {
            None
        };
        self.velta_connect_attempts = 0;
        if let Some(addr) = &self.velta_only {
            transports.retain(|(_, lp)| lp.addr.eq_ignore_ascii_case(addr));
        }
        // Cooldown is karma's output. Waiting it out dials nothing, so a
        // bound row does not spend its budget on it. Strict pin is never
        // skipped. Other rows skip a cooled relay only while another
        // candidate remains.
        if !velta_strict
            && let Ok(cooled) = velta_cooled_ids(context).await
            && !cooled.is_empty()
        {
            if self.velta_only.is_some() {
                transports.retain(|(id, _)| !cooled.contains(id));
            } else {
                let kept: Vec<_> = transports
                    .iter()
                    .filter(|(id, _)| !cooled.contains(id))
                    .cloned()
                    .collect();
                if !kept.is_empty() {
                    transports = kept;
                }
            }
        }
        let mut velta_connect_notes: Vec<(u32, i32)> = Vec::new();
        for (transport_id, lp) in transports {
            if self.velta_skip.contains(&transport_id) {
                continue;
            }
            self.velta_connect_attempts = self.velta_connect_attempts.saturating_add(1);
            info!(context, "Trying to connect to transport {transport_id}.");
            match self
                .connect(
                    context,
                    &lp.smtp,
                    &lp.smtp_password,
                    &proxy_config,
                    &lp.addr,
                    transport_id,
                    lp.strict_tls(proxy_config.is_some())?,
                )
                .await
            {
                Ok(()) => {
                    self.sending_transport
                        .store(transport_id, std::sync::atomic::Ordering::SeqCst);
                    self.velta_connect_failed.remove(&transport_id);
                    self.velta_connect_streak.remove(&transport_id);
                    velta_relay_error_note(context, &lp.addr, None).await;
                    // This relay connected, so the misses before it were on
                    // a live network.
                    velta_karma_flush_connect(context, &velta_connect_notes, true).await;
                    return Ok(());
                }
                Err(err) => {
                    warn!(
                        context,
                        "Failed to connect to SMTP transport {transport_id}: {err:#}."
                    );
                    velta_relay_error_note(context, &lp.addr, Some(&format!("{err:#}"))).await;
                    // Velta patch (#391): a connect-dead relay must stay
                    // deprioritized across restarts, but one flaky connect
                    // must not make core forget a working one: persist the
                    // failure (smtp_failure row, smtp_success dropped) only
                    // after VELTA_CONNECT_DEMOTE_AFTER failures in a row.
                    // The in-memory backoff below covers the current burst.
                    if let Err(err) = velta_note_connect_failure(
                        context,
                        &mut self.velta_connect_streak,
                        transport_id,
                    )
                    .await
                    {
                        warn!(
                            context,
                            "Failed to record connect failure for {transport_id}: {err:#}."
                        );
                    }
                    // Velta patch (#393, #896): hold the weight. It is stored
                    // only if this wake proves the network is up. A plain
                    // drop stays weight 0.
                    if let Some(weight) = velta_karma_weight_connect(&err) {
                        velta_connect_notes.push((transport_id, weight));
                    }
                    self.velta_connect_failed
                        .insert(transport_id, tools::Time::now());
                }
            }
        }
        let proved = matches!(
            context.get_connectivity(),
            Connectivity::Working | Connectivity::Connected
        );
        velta_karma_flush_connect(context, &velta_connect_notes, proved).await;
        if let Some(addr) = velta_strict_addr {
            bail!("Only sending via the pinned relay {addr}: it failed to connect");
        }
        bail!("Failed to connect to any SMTP server");
    }

    /// Connect using the provided login params.
    #[expect(clippy::too_many_arguments)]
    pub async fn connect(
        &mut self,
        context: &Context,
        login_params: &[ConfiguredServerLoginParam],
        password: &str,
        proxy_config: &Option<ProxyConfig>,
        addr: &str,
        transport_id: u32,
        strict_tls: bool,
    ) -> Result<()> {
        if self.is_connected() {
            warn!(context, "SMTP already connected.");
            return Ok(());
        }

        let from = EmailAddress::new(addr.to_string())
            .with_context(|| format!("Invalid address {addr:?}"))?;

        let login_params =
            prioritize_server_login_params(&context.sql, login_params, "smtp").await?;
        let mut first_error = None;
        for lp in login_params {
            info!(context, "SMTP trying to connect to {}.", &lp.connection);
            let transport = match connect::connect_and_auth(
                context,
                proxy_config,
                strict_tls,
                lp.connection.clone(),
                &lp.user,
                password,
            )
            .await
            {
                Ok(transport) => transport,
                Err(err) => {
                    warn!(context, "SMTP failed to connect and authenticate: {err:#}.");
                    first_error.get_or_insert(err);
                    continue;
                }
            };

            self.connection = Some(Connection {
                transport,
                from,
                transport_id,
                last_success: tools::Time::now(),
            });

            context.emit_event(EventType::SmtpConnected(format!(
                "SMTP-LOGIN as {} ok",
                lp.user,
            )));
            return Ok(());
        }

        Err(first_error.unwrap_or_else(|| format_err!("No SMTP connection candidates provided")))
    }
}

pub(crate) enum SendResult {
    /// Message was sent successfully.
    Success,

    /// Permanent error, message sending has failed.
    Failure(Error),

    /// Temporary error, the message should be retried later.
    Retry,
}

/// Tries to send a message.
async fn smtp_send(
    context: &Context,
    recipients: &[async_smtp::EmailAddress],
    message: &str,
    smtp: &mut Smtp,
    msg_id: Option<MsgId>,
) -> SendResult {
    if recipients.is_empty() {
        return SendResult::Success;
    }
    // Velta patch (#391): each attempt says how it asked to be retried.
    smtp.velta_attempt = None;
    smtp.velta_reply_code = None;
    if std::env::var(crate::DCC_MIME_DEBUG).is_ok() {
        info!(context, "SMTP-sending out mime message:\n{message}");
    }

    smtp.connectivity.set_working(context);

    let Some(ref mut connection) = smtp.connection else {
        warn!(
            context,
            "Failed to send a message because SMTP client is not connected."
        );
        return SendResult::Retry;
    };
    let transport_id = connection.transport_id;
    let via_addr = connection.from.to_string();
    smtp.velta_last_id = Some(transport_id);

    let send_result = connection
        .send(context, recipients, message.as_bytes())
        .await;
    smtp.last_send_error = send_result.as_ref().err().map(|e| format!("{e:#}"));

    let status = match send_result {
        Err(send::Error::SmtpSend(err)) => {
            // Remote error, retry later.
            info!(context, "SMTP failed to send: {:?}.", &err);

            // Record failure on any error returned by the server, but not network errors.
            if matches!(
                err,
                async_smtp::error::Error::Permanent(_) | async_smtp::error::Error::Transient(_)
            ) && let Err(err) = record_failure(context, transport_id).await
            {
                warn!(
                    context,
                    "Failed to remove success for {transport_id}: {err:#}."
                )
            }

            // Velta patch (#393): weight the reply. A network drop (no SMTP
            // reply) is None and is not stored.
            if let Some(weight) = velta_karma_weight_smtp(&err) {
                velta_karma_note_warn(context, transport_id, weight).await;
            }
            smtp.velta_reply_code = match &err {
                async_smtp::error::Error::Transient(_) => Some(400),
                async_smtp::error::Error::Permanent(_) => Some(500),
                _ => None,
            };

            // Velta patch (#11): upstream just recorded an smtp_failure and
            // will fall back to another transport; do not let the pin
            // override that until its backoff expires.
            if matches!(
                err,
                async_smtp::error::Error::Permanent(_) | async_smtp::error::Error::Transient(_)
            ) {
                velta_note_send_failure(&mut smtp.velta_connect_failed, transport_id);
            }

            let res = match err {
                async_smtp::error::Error::Permanent(ref response) => {
                    // Workaround for incorrectly configured servers returning permanent errors
                    // instead of temporary ones.
                    let maybe_transient = match response.code {
                        // Sometimes servers send a permanent error when actually it is a temporary error
                        // For documentation see <https://tools.ietf.org/html/rfc3463>
                        Code {
                            category: Category::MailSystem,
                            detail: Detail::Zero,
                            ..
                        } => {
                            // Ignore status code 5.5.0, see <https://support.delta.chat/t/every-other-message-gets-stuck/877/2>
                            // Maybe incorrectly configured Postfix milter with "reject" instead of "tempfail", which returns
                            // "550 5.5.0 Service unavailable" instead of "451 4.7.1 Service unavailable - try again later".
                            //
                            // Other enhanced status codes, such as Postfix
                            // "550 5.1.1 <foobar@example.org>: Recipient address rejected: User unknown in local recipient table"
                            // are not ignored.
                            response.first_word() == Some("5.5.0")
                        }
                        _ => false,
                    };

                    let rejection = velta_rejection(response, maybe_transient);
                    // Velta patch (#391): 5.1/5.2 names the recipient, so the
                    // message fails here. Any other 5xx, including 5.5.0 and
                    // 5.7.1, is the relay: try the next one in this burst.
                    // The reply is stored and shown if retries run out.
                    match rejection {
                        VeltaRejection::Recipient => {
                            info!(context, "Permanent error, message sending failed.");
                            SendResult::Failure(format_err!("Permanent SMTP error: {err}"))
                        }
                        rejection => {
                            info!(
                                context,
                                "Relay-class permanent error, trying the next relay."
                            );
                            smtp.velta_attempt = Some(match rejection {
                                VeltaRejection::Rotate => VeltaAttempt::PermanentRelay,
                                _ => VeltaAttempt::Other,
                            });
                            SendResult::Retry
                        }
                    }
                }
                async_smtp::error::Error::Transient(ref response) => {
                    // We got a transient 4xx response from SMTP server.
                    // Give some time until the server-side error maybe goes away.
                    //
                    // One particular case is
                    // `450 4.1.2 <alice@example.org>: Recipient address rejected: Domain not found`.
                    // known to be returned by Postfix.
                    //
                    // [RFC 3463](https://tools.ietf.org/html/rfc3463#section-3.2)
                    // says "This code is only useful for permanent failures."
                    // in X.1.1, X.1.2 and X.1.3 descriptions.
                    //
                    // Previous Delta Chat core versions
                    // from 1.51.0 to 1.151.1
                    // were treating such errors as permanent.
                    //
                    // This was later reverted because such errors were observed
                    // for existing domains and turned out to be actually transient,
                    // likely caused by nameserver downtime.
                    info!(
                        context,
                        "Transient error {response:?}, postponing retry for later."
                    );
                    SendResult::Retry
                }
                _ => {
                    info!(
                        context,
                        "Message sending failed without error returned by the server, retry later."
                    );
                    SendResult::Retry
                }
            };

            info!(context, "Failed to send message over SMTP, disconnecting.");
            smtp.disconnect();

            res
        }
        Err(send::Error::Other(err)) => {
            // Local error, job is invalid, do not retry.
            smtp.disconnect();
            warn!(context, "Unable to load SMTP job: {err:#}.");
            SendResult::Failure(err)
        }
        Ok(()) => {
            record_success(context, transport_id)
                .await
                .with_context(|| {
                    format!("Failed to record successful use of transport {transport_id}")
                })
                .log_err(context)
                .ok();
            // Velta patch (#393): one success on this relay, this network.
            velta_karma_note_warn(context, transport_id, VELTA_KARMA_OK).await;
            SendResult::Success
        }
    };

    velta_stamp_attempt(context, msg_id, &via_addr, smtp.last_send_error.as_deref()).await;

    if let SendResult::Failure(err) = &status
        && let Some(msg_id) = msg_id
    {
        // We couldn't send the message, so mark it as failed
        match Message::load_from_db(context, msg_id).await {
            Ok(mut msg) => {
                if let Err(err) = message::set_msg_failed(context, &mut msg, &err.to_string()).await
                {
                    error!(context, "Failed to mark {msg_id} as failed: {err:#}.");
                }
            }
            Err(err) => {
                error!(
                    context,
                    "Failed to load {msg_id} to mark it as failed: {err:#}."
                );
            }
        }
    }
    status
}

/// Inserts a tombstone for `rfc724_mid`
/// and queues the message for SMTP sending.
pub(crate) fn insert_into_smtp(
    tx: &mut rusqlite::Transaction<'_>,
    rfc724_mid: &str,
    queued_msg: &QueuedMail,
) -> Result<()> {
    let now = tools::time();
    let msg_id = message::insert_tombstone(tx, rfc724_mid, false)?;
    queue::enqueue_mail(tx, now, msg_id, queued_msg, None)?;
    Ok(())
}

/// Sends message identified by `smtp` table rowid over SMTP connection.
///
/// The `Result` is an infrastructure failure. A send that resolved is
/// `Ok(SendOutcome)` (#896). Counters move only inside `velta_apply_outcome`.
pub(crate) async fn send_msg_to_smtp(
    context: &Context,
    smtp: &mut Smtp,
    rowid: i64,
) -> Result<SendOutcome> {
    // Velta patch (#391): a new wake may try every relay again. Inside one
    // wake, velta_skip stops a rejected relay from being dialed twice.
    smtp.velta_skip.clear();
    if context.velta_known_offline() {
        return Ok(SendOutcome::Offline);
    }
    if velta_prepare_bind(context, smtp, rowid).await? {
        return Ok(SendOutcome::PermanentReject { code: 0 });
    }
    let velta_bound = smtp.velta_only.is_some();
    if let Err(err) = smtp
        .connect_configured(context)
        .await
        .context("SMTP connection failure")
    {
        velta_release_bind(smtp);
        smtp.last_send_error = Some(format!("{err:#}"));
        if context.velta_known_offline() || context.get_connectivity() == Connectivity::NotConnected
        {
            return Ok(SendOutcome::Offline);
        }
        if smtp.velta_connect_attempts == 0 {
            return Ok(SendOutcome::NoRelayAvailable);
        }
        if velta_bound {
            velta_bound_unreachable(context, rowid, smtp.last_send_error.as_deref()).await?;
            return Ok(SendOutcome::BoundRelayUnreachable);
        }
        // Unbound: offline, every relay paused, or every relay down. The
        // budget does not move (#856). The message goes out on reconnect.
        return Ok(SendOutcome::NoRelayAvailable);
    }

    let Some((queued_mail, msg_id)) = context
        .sql
        .transaction_ext(true, |transaction| {
            let Some(msg_id) = transaction
                .query_row("SELECT msg_id FROM smtp2 WHERE id=?", (rowid,), |row| {
                    row.get::<_, MsgId>(0)
                })
                .optional()?
            else {
                return Ok(None);
            };
            let queued_mail = queue::load_queued_mail(transaction, rowid)
                .with_context(|| format!("Failed to load queued mail for {rowid}"))?;
            Ok(Some((queued_mail, msg_id)))
        })
        .await?
    else {
        velta_release_bind(smtp);
        return Ok(SendOutcome::Sent);
    };

    let mut recipients = queued_mail.recipients.clone();
    if queued_mail.bcc_self {
        let from_addr = smtp
            .connection
            .as_ref()
            .context("Not connected")?
            .from
            .to_string();
        add_self_recipients(
            context,
            &mut recipients,
            queued_mail.encryption.is_encrypted(),
            from_addr,
        )
        .await
        .context("Failed to add self recipients")?;
    }
    let mut sent_to_set: BTreeSet<String> =
        BTreeSet::from_iter(queued_mail.sent_to.iter().cloned());
    let recipients_list = recipients
        .into_iter()
        .filter(|addr| !sent_to_set.contains(AsRef::<str>::as_ref(addr)))
        .filter_map(
            |addr| match async_smtp::EmailAddress::new(addr.to_string()) {
                Ok(addr) => Some(addr),
                Err(err) => {
                    warn!(context, "Invalid recipient: {} {:?}.", addr, err);
                    None
                }
            },
        )
        .collect::<Vec<_>>();

    let public_key = key::load_self_public_key(context).await?;
    let secret_key = key::load_self_secret_key(context).await?;
    let from_addr = smtp
        .connection
        .as_ref()
        .context("Not connected")?
        .from
        .to_string();

    let transport_id = smtp
        .connection
        .as_ref()
        .context("Not connected")?
        .transport_id;
    let chunk_size = context
        .get_max_smtp_rcpt_to(transport_id, &from_addr)
        .await?
        .max(1);

    let rendered_mail =
        mimefactory::render_queued_mail(queued_mail, &public_key, &secret_key, from_addr.clone())?;
    let body = rendered_mail.message;

    info!(
        context,
        "Sending message {msg_id} (entry {rowid}) over SMTP."
    );
    let mut unsent = recipients_list.as_slice();
    let status = loop {
        let unsent_len = u32::try_from(unsent.len()).context("Too many SMTP recipients")?;
        let split_index = usize::try_from(chunk_size.min(unsent_len))
            .context("Failed to convert SMTP chunk size")?;
        let (chunk, rest) = unsent.split_at(split_index);
        for sent_to_addr in chunk {
            let sent_to_addr_string = sent_to_addr.to_string();
            if !sent_to_set.insert(sent_to_addr_string) {
                error!(context, "Attempted to send to {sent_to_addr} twice.");
            }
        }
        let status = velta_send_trying_relays(context, chunk, body.as_str(), smtp, msg_id).await;
        if !matches!(status, SendResult::Success) || rest.is_empty() {
            break status;
        }
        let sent_to_str = sent_to_set
            .iter()
            .map(|a| a.as_ref())
            .collect::<Vec<&str>>()
            .join(" ");
        context
            .sql
            .execute(
                "UPDATE smtp2 SET sent_to=? WHERE id=?",
                (sent_to_str, rowid),
            )
            .await?;
        unsent = rest;
    };

    match status {
        SendResult::Retry => {
            let code = smtp.velta_reply_code;
            let (kind, dup) = velta_reject_class(code);
            velta_note_reject(context, rowid, msg_id, kind, dup).await?;
            velta_release_bind(smtp);
            return Ok(match code {
                Some(c) => SendOutcome::TransientReject { code: c },
                None => SendOutcome::Ambiguous,
            });
        }
        SendResult::Success => {
            context
                .sql
                .execute("DELETE FROM smtp2 WHERE id=?", (rowid,))
                .await?;
            velta_clear_bind(context, msg_id).await?;

            let sent_to_len = sent_to_set.len();
            debug_assert!(sent_to_len > 0);
            let info_msg = format!(
                "Message len={} was SMTP-sent to {sent_to_len} recipients.",
                body.len()
            );
            info!(context, "{info_msg}.");
            context.emit_event(EventType::SmtpMessageSent(info_msg));
            velta_release_bind(smtp);
            if !msg_has_pending_smtp_job(context, msg_id).await? {
                msg_id.set_delivered(context).await?;
            }
            Ok(SendOutcome::Sent)
        }
        SendResult::Failure(_) => {
            context
                .sql
                .execute("DELETE FROM smtp2 WHERE id=?", (rowid,))
                .await?;
            velta_clear_bind(context, msg_id).await?;
            velta_release_bind(smtp);
            Ok(SendOutcome::PermanentReject {
                code: smtp.velta_reply_code.unwrap_or(500),
            })
        }
    }
}

/// The reject class of a retry: which reply family the message clock
/// records, and whether a duplicate is still possible. A named reply
/// (4xx or 5xx) is not ambiguous; a connection that dropped without a
/// reply may have delivered, so it is (#896).
fn velta_reject_class(code: Option<u16>) -> (&'static str, bool) {
    match code {
        Some(c) if c >= 500 => ("5xx", false),
        Some(_) => ("4xx", false),
        None => ("ambiguous", true),
    }
}

/// A post-connect reject. `reject_failures` moves; `connect_failures_bound`
/// does not. The time budget is the same clock as a bound miss.
async fn velta_note_reject(
    context: &Context,
    rowid: i64,
    msg_id: MsgId,
    kind: &str,
    dup: bool,
) -> Result<()> {
    velta_smtp_retry_cols(context).await?;
    let now = crate::tools::time();
    let first: i64 = context
        .sql
        .query_row(
            "SELECT ifnull(first_queued_at, 0) FROM smtp2 WHERE id=?",
            (rowid,),
            |row| row.get(0),
        )
        .await
        .unwrap_or(0);
    let fails: i64 = context
        .sql
        .query_row(
            "SELECT ifnull(reject_failures, 0) FROM smtp2 WHERE id=?",
            (rowid,),
            |row| row.get(0),
        )
        .await
        .unwrap_or(0);
    let started = if first == 0 { now } else { first };
    let next = fails + 1;
    let jitter = i64::try_from(rowid.unsigned_abs() % 5).unwrap_or(0);
    let at = now + velta_backoff_secs(next) + jitter;
    let spent = now.saturating_sub(started) >= VELTA_RETRY_BUDGET_SECS;
    context
        .sql
        .execute(
            "UPDATE smtp2 SET reject_failures=?1, first_queued_at=?2, next_attempt_at=?3, \
             last_error_kind=?4, dup_possible=?5 WHERE id=?6",
            (next, started, at, kind, i64::from(dup), rowid),
        )
        .await?;
    if !spent {
        return Ok(());
    }
    context
        .sql
        .execute("DELETE FROM smtp2 WHERE id=?", (rowid,))
        .await?;
    if let Some(mut msg) = Message::load_from_db_optional(context, msg_id).await? {
        let text = msg
            .velta_smtp_err()
            .filter(|text| !text.is_empty())
            .unwrap_or_else(|| "Number of retries exceeded the limit.".to_string());
        message::set_msg_failed(context, &mut msg, &text).await?;
    }
    velta_clear_bind(context, msg_id).await?;
    Ok(())
}

pub(crate) async fn msg_has_pending_smtp_job(
    context: &Context,
    msg_id: MsgId,
) -> Result<bool, Error> {
    context
        .sql
        .exists("SELECT COUNT(*) FROM smtp2 WHERE msg_id=?", (msg_id,))
        .await
}

/// Attempts to send queued MDNs.
async fn send_mdns(context: &Context, connection: &mut Smtp) -> Result<()> {
    loop {
        if !context.ratelimit.read().await.can_send() {
            info!(context, "Ratelimiter does not allow sending MDNs now.");
            return Ok(());
        }

        let more_mdns = send_mdn(context, connection).await?;
        if !more_mdns {
            // No more MDNs to send or one of them failed.
            return Ok(());
        }
    }
}

/// Tries to send all messages currently in `smtp`, `smtp_status_updates` and `smtp_mdns` tables.
pub(crate) async fn send_smtp_messages(context: &Context, connection: &mut Smtp) -> Result<()> {
    // Known-offline is an IMAP error on every relay (maybe_network_lost),
    // not "IO just started". Do not dial. maybe_network wakes the loop.
    if context.velta_known_offline() {
        return Ok(());
    }
    let ratelimited = if context.ratelimit.read().await.can_send() {
        // add status updates and sync messages to end of sending queue
        context.send_sync_msg().await?;
        context.flush_status_updates().await?;
        false
    } else {
        true
    };

    let now = crate::tools::time();
    let rowids = velta_due_smtp_ids(context, now).await?;

    info!(context, "Selected rows from SMTP queue: {rowids:?}.");
    for rowid in rowids {
        // A not-yet-due row is absent, so it cannot block the ones after it.
        send_msg_to_smtp(context, connection, rowid)
            .await
            .context("Failed to send message")?;
    }

    // although by slow sending, ratelimit may have been expired meanwhile,
    // do not attempt to send MDNs if ratelimited happened before on status-updates/sync:
    // instead, let the caller recall this function so that more important status-updates/sync are sent out.
    if !ratelimited {
        send_mdns(context, connection)
            .await
            .context("Failed to send MDNs")?;
    }
    let soon = context
        .sql
        .query_row_optional(
            "SELECT MIN(next_attempt_at) FROM smtp2 WHERE next_attempt_at > ?1",
            (crate::tools::time(),),
            |row| row.get::<_, Option<i64>>(0),
        )
        .await?
        .flatten();
    if let Some(at) = soon {
        let secs = u64::try_from(at.saturating_sub(crate::tools::time())).unwrap_or(1);
        return Err(VeltaDeferred(secs.max(1)).into());
    }
    let left = context.sql.count("SELECT COUNT(*) FROM smtp2", ()).await?;
    if left > 0 {
        // Tried and not scheduled (offline, or no relay). Look again later.
        // Counters did not move.
        return Err(VeltaDeferred(30).into());
        // Retired #394 quilt markers, kept after #896 moved the decision
        // onto the message clock. Not executed. Raw string: rustfmt must
        // not reindent these, verify matches them byte for byte.
        #[allow(dead_code)]
        const VELTA_RETIRED_394_MARKERS: &str = r#"
if velta_bound_unreachable(

velta_release_bind(smtp);
        return Ok(());
    };
    if retries > 6

velta_clear_bind(context, msg_id).await?;
        velta_release_bind(smtp);
        return Ok(());

velta_release_bind(smtp);
    match status

velta_clear_bind(context, msg_id).await?;
        }
    };

    velta_release_bind(smtp);

Err(err) if err.is::<VeltaBoundPending>()

if velta_bound_pending {
"#;
    }
    Ok(())
}

async fn delete_mdns_by_rfc724_mid(
    context: &Context,
    rfc724_mid: &str,
    additional_rfc724_mids: Vec<String>,
) -> Result<()> {
    context
        .sql
        .transaction(|transaction| {
            let mut stmt = transaction.prepare("DELETE FROM smtp_mdns WHERE rfc724_mid = ?")?;
            stmt.execute((rfc724_mid,))?;
            for additional_rfc724_mid in additional_rfc724_mids {
                stmt.execute((additional_rfc724_mid,))?;
            }
            Ok(())
        })
        .await
}

/// Tries to send MDN for message identified by `rfc724_mdn` to `contact_id`.
///
/// Attempts to aggregate additional MDNs for `contact_id` into sent MDN.
///
/// On failure returns an error without removing any `smtp_mdns` entries, the caller is responsible
/// for removing the corresponding entry to prevent endless loop in case the entry is invalid, e.g.
/// points to non-existent message or contact.
///
/// Returns true on success, false on temporary error.
async fn send_mdn_rfc724_mid(
    context: &Context,
    rfc724_mid: &str,
    contact_id: ContactId,
    smtp: &mut Smtp,
) -> Result<bool> {
    let contact = Contact::get_by_id(context, contact_id).await?;
    if contact.is_blocked() {
        return Err(format_err!("Contact is blocked"));
    }

    // Try to aggregate additional MDNs into this MDN.
    let additional_rfc724_mids = context
        .sql
        .query_map_vec(
            "SELECT rfc724_mid
             FROM smtp_mdns
             WHERE from_id=? AND rfc724_mid!=?",
            (contact_id, &rfc724_mid),
            |row| {
                let rfc724_mid: String = row.get(0)?;
                Ok(rfc724_mid)
            },
        )
        .await?;

    let queued_mdn = mimefactory::mdn(
        context,
        contact_id,
        rfc724_mid,
        additional_rfc724_mids.clone(),
    )
    .await?;
    let bcc_self = queued_mdn.bcc_self;

    let encrypted = queued_mdn.encryption.is_encrypted();
    let mut recipients = queued_mdn.recipients.clone();

    let public_key = key::load_self_public_key(context).await?;
    let secret_key = key::load_self_secret_key(context).await?;
    let from = smtp
        .connection
        .as_ref()
        .context("Not connected")?
        .from
        .to_string();
    let rendered_msg =
        mimefactory::render_queued_mail(queued_mdn, &public_key, &secret_key, from.clone())?;
    let body = rendered_msg.message;

    if bcc_self {
        add_self_recipients(context, &mut recipients, encrypted, from).await?;
    }
    let recipients: Vec<_> = recipients
        .into_iter()
        .filter_map(|addr| {
            async_smtp::EmailAddress::new(addr.clone())
                .with_context(|| format!("Invalid recipient: {addr}"))
                .log_err(context)
                .ok()
        })
        .collect();
    context
        .sql
        .transaction(|tx| message::insert_tombstone(tx, &rendered_msg.rfc724_mid, false))
        .await?;
    match smtp_send(context, &recipients, &body, smtp, None).await {
        SendResult::Success => {
            if !recipients.is_empty() {
                info!(context, "Successfully sent MDN for {rfc724_mid}.");
            }
            delete_mdns_by_rfc724_mid(context, rfc724_mid, additional_rfc724_mids).await?;
            Ok(true)
        }
        SendResult::Retry => {
            info!(
                context,
                "Temporary SMTP failure while sending an MDN for {rfc724_mid}."
            );
            Ok(false)
        }
        SendResult::Failure(err) => Err(err),
    }
}

/// Tries to send a single MDN. Returns true if more MDNs should be sent.
async fn send_mdn(context: &Context, smtp: &mut Smtp) -> Result<bool> {
    context
        .sql
        .execute("DELETE FROM smtp_mdns WHERE retries > 6", [])
        .await?;
    let Some(msg_row) = context
        .sql
        .query_row_optional(
            "SELECT rfc724_mid, from_id FROM smtp_mdns ORDER BY retries LIMIT 1",
            [],
            |row| {
                let rfc724_mid: String = row.get(0)?;
                let from_id: ContactId = row.get(1)?;
                Ok((rfc724_mid, from_id))
            },
        )
        .await?
    else {
        return Ok(false);
    };
    let (rfc724_mid, contact_id) = msg_row;

    // Connect SMTP after checking that we have an MDN to send,
    // but before increasing MDN retry counter.
    // If we don't have an MDN, no need to connect.
    // If we are offline and cannot connect, it is not a failure of an MDN.
    if let Err(err) = smtp
        .connect_configured(context)
        .await
        .context("SMTP connection failure while preparing to send MDNs")
    {
        smtp.last_send_error = Some(format!("{err:#}"));
        return Err(err);
    }

    context
        .sql
        .execute(
            "UPDATE smtp_mdns SET retries=retries+1 WHERE rfc724_mid=?",
            (rfc724_mid.clone(),),
        )
        .await
        .context("Failed to update MDN retries count")?;

    match send_mdn_rfc724_mid(context, &rfc724_mid, contact_id, smtp).await {
        Err(err) => {
            // If there is an error, for example there is no message corresponding to the msg_id in the
            // database, do not try to send this MDN again.
            warn!(
                context,
                "Error sending MDN for {rfc724_mid}, removing it: {err:#}."
            );
            context
                .sql
                .execute("DELETE FROM smtp_mdns WHERE rfc724_mid = ?", (rfc724_mid,))
                .await?;
            Err(err)
        }
        Ok(false) => {
            bail!("Temporary error while sending an MDN");
        }
        Ok(true) => {
            // Successfully sent MDN.
            Ok(true)
        }
    }
}

/// Adds self-addresses to `recipients` as necessary.
/// This doesn't check `Config::BccSelf`, it should be checked by the caller if needed.
pub(crate) async fn add_self_recipients(
    context: &Context,
    recipients: &mut Vec<String>,
    encrypted: bool,
    from: String,
) -> Result<()> {
    // Avoid sending unencrypted messages to all transports,
    // chatmail relays won't accept them. Normally the user should have
    // a non-chatmail sending transport to send unencrypted messages.
    if encrypted {
        for addr in context.get_self_addrs().await? {
            if addr != from {
                recipients.push(addr);
            }
        }
    }
    // `from` must be the last addr
    // because `receive_imf_inner()` marks the message as 'delivered'
    // if it arrives to the self-server via `bcc_self`.
    // This helps with marking messages as delivered
    // if the server is slow and we never get an `OK` response
    // before the connection times out.
    recipients.push(from);

    Ok(())
}

#[cfg(test)]
mod smtp_tests;
""",
    ),
    dict(
        id='#896 core/src/smtp/smtp_tests.rs #27',
        file='core/src/smtp/smtp_tests.rs',
        applied='/// Velta #394/#896: a bound row whose relay does not connect stays queued.',
        anchor="""    );
    let _ = id_bar;
    Ok(())
}

/// Velta #394: a bound row whose relay does not connect stays queued and
/// counts toward the retry limit. Once they are spent the message fails
/// with the connect error and the bind is gone.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_bound_row_waits_then_fails() -> Result<()> {
    let mut tcm = TestContextManager::new();
    let alice = &tcm.alice().await;
    let bob = &tcm.bob().await;
""",
        where='replace',
        text="""    );
    let _ = id_bar;
    Ok(())
}

/// Velta #394/#896: a bound row whose relay does not connect stays queued.
/// `connect_failures_bound` moves; `retries` does not. The message fails
/// once the time budget from the first miss has elapsed, with the connect
/// error, and the bind is gone.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_bound_row_waits_then_fails() -> Result<()> {
    let mut tcm = TestContextManager::new();
    let alice = &tcm.alice().await;
    let bob = &tcm.bob().await;
""",
    ),
    dict(
        id='#896 core/src/smtp/smtp_tests.rs #28',
        file='core/src/smtp/smtp_tests.rs',
        applied='    // Not spent: the miss counts on the bound counter, the row waits, the',
        anchor="""            row.get(0)
        })
        .await?;
    let err = Some("SMTP connection failure: Failed to connect to any SMTP server");

    // Not spent: the wake counts, the row waits, the bind stays.
    assert!(super::velta_bound_unreachable(alice, rowid, err).await?);
    assert_eq!(alice.sql.count(retries, (msg.id,)).await?, 1);
    assert!(alice.sql.exists(queued, (msg.id,)).await?);
    let msg = crate::message::Message::load_from_db(alice, msg.id).await?;
    assert_eq!(msg.state, crate::message::MessageState::OutPending);
    assert_eq!(msg.velta_smtp_bind().as_deref(), Some("down@example.net"));

    // Spent: the row goes, the message fails with the connect error, and
    // the relay is on the message like any other attempt.
    alice
        .sql
        .execute("UPDATE smtp2 SET retries=6 WHERE id=?", (rowid,))
        .await?;
    assert!(!super::velta_bound_unreachable(alice, rowid, err).await?);
    assert!(!alice.sql.exists(queued, (msg.id,)).await?);
    let msg = crate::message::Message::load_from_db(alice, msg.id).await?;
    assert_eq!(msg.state, crate::message::MessageState::OutFailed);
""",
        where='replace',
        text="""            row.get(0)
        })
        .await?;
    let err = Some("SMTP connection failure: Failed to connect to any SMTP server");

    // Not spent: the miss counts on the bound counter, the row waits, the
    // bind stays. A wake before next_attempt_at does not select the row.
    assert!(super::velta_bound_unreachable(alice, rowid, err).await?);
    assert_eq!(alice.sql.count(retries, (msg.id,)).await?, 0);
    assert_eq!(
        alice
            .sql
            .count(
                "SELECT connect_failures_bound FROM smtp2 WHERE msg_id=?",
                (msg.id,),
            )
            .await?,
        1
    );
    assert_eq!(
        alice
            .sql
            .count(
                "SELECT reject_failures FROM smtp2 WHERE msg_id=?",
                (msg.id,)
            )
            .await?,
        0
    );
    assert!(
        super::velta_due_smtp_ids(alice, crate::tools::time())
            .await?
            .is_empty()
    );
    assert!(alice.sql.exists(queued, (msg.id,)).await?);
    let msg = crate::message::Message::load_from_db(alice, msg.id).await?;
    assert_eq!(msg.state, crate::message::MessageState::OutPending);
    assert_eq!(msg.velta_smtp_bind().as_deref(), Some("down@example.net"));

    // Spent: the clock, not a stuffed retries value, fails the row.
    let started = crate::tools::time() - super::VELTA_RETRY_BUDGET_SECS - 5;
    alice
        .sql
        .execute(
            "UPDATE smtp2 SET first_queued_at=? WHERE id=?",
            (started, rowid),
        )
        .await?;
    assert!(!super::velta_bound_unreachable(alice, rowid, err).await?);
    assert!(!alice.sql.exists(queued, (msg.id,)).await?);
    let msg = crate::message::Message::load_from_db(alice, msg.id).await?;
    assert_eq!(msg.state, crate::message::MessageState::OutFailed);
""",
    ),
    dict(
        id='#896 core/src/smtp/smtp_tests.rs #29',
        file='core/src/smtp/smtp_tests.rs',
        applied='/// #896: a connect miss is stored only when the network is proved up.',
        anchor="""    ));
    assert_eq!(super::velta_karma_weight_connect(&reset), None);
    Ok(())
}

async fn sorted_transport_ids(t: &TestContext) -> Result<Vec<u32>> {
    let transports = super::sorted_transports(t).await?;
    Ok(transports
        .into_iter()
        .map(|(transport_id, _transport)| transport_id)
""",
        where='replace',
        text="""    ));
    assert_eq!(super::velta_karma_weight_connect(&reset), None);
    Ok(())
}

/// #896: a connect miss is stored only when the network is proved up.
/// A sample that has aged inside the window fades toward neutral, and
/// reset drops the table and the salt.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_karma_outage_decay_and_reset() -> Result<()> {
    let mut tcm = TestContextManager::new();
    let t = &tcm.unconfigured().await;
    transport::add_pseudo_transport(t, "foo@example.net").await?;
    transport::add_pseudo_transport(t, "bar@example.net").await?;
    let id_foo: u32 = t
        .sql
        .query_row(
            "SELECT id FROM transports WHERE addr=?",
            ("foo@example.net",),
            |row| row.get(0),
        )
        .await?;
    let id_bar: u32 = t
        .sql
        .query_row(
            "SELECT id FROM transports WHERE addr=?",
            ("bar@example.net",),
            |row| row.get(0),
        )
        .await?;
    super::velta_karma_flush_connect(t, &[(id_bar, super::VELTA_KARMA_HEAVY)], false).await;
    assert!(!t.sql.table_exists("velta_smtp_karma").await?);

    super::velta_karma_flush_connect(t, &[(id_bar, super::VELTA_KARMA_HEAVY)], true).await;
    assert_eq!(
        t.sql
            .count("SELECT COUNT(*) FROM velta_smtp_karma", ())
            .await?,
        1
    );
    assert!(super::velta_karma_gap_holds(10, true));
    assert!(!super::velta_karma_gap_holds(
        super::VELTA_KARMA_MARGIN,
        true
    ));
    assert!(!super::velta_karma_gap_holds(10, false));

    let now = crate::tools::time();
    for _ in 0..usize::try_from(super::VELTA_KARMA_MIN_SAMPLES)? {
        super::velta_karma_note(t, id_bar, super::VELTA_KARMA_HEAVY).await?;
    }
    t.sql
        .execute(
            "UPDATE velta_smtp_karma SET at=?1 WHERE transport_id=?2",
            (now - super::VELTA_KARMA_WINDOW_SECS + 5, id_bar),
        )
        .await?;
    let ids = |v: Vec<(u32, crate::transport::ConfiguredLoginParam)>| {
        v.into_iter().map(|(id, _)| id).collect::<Vec<_>>()
    };
    // Aged samples no longer outrank the untouched relay.
    super::record_success(t, id_bar).await?;
    assert_eq!(
        ids(super::upstream_sorted_transports(t).await?),
        [id_bar, id_foo]
    );

    super::velta_karma_reset(t).await?;
    assert!(!t.sql.table_exists("velta_smtp_karma").await?);
    assert!(
        t.get_ui_config(super::VELTA_KARMA_SALT_KEY)
            .await?
            .is_none()
    );
    assert!(t.get_ui_config(super::VELTA_KARMA_KEY).await?.is_none());
    let _ = id_foo;
    Ok(())
}

async fn sorted_transport_ids(t: &TestContext) -> Result<Vec<u32>> {
    let transports = super::sorted_transports(t).await?;
    Ok(transports
        .into_iter()
        .map(|(transport_id, _transport)| transport_id)
""",
    ),
    dict(
        id='#896 core/src/smtp/smtp_tests.rs #30',
        file='core/src/smtp/smtp_tests.rs',
        applied='async fn test_velta_reject_clock_classification()',
        anchor="""async fn sorted_transport_ids(t: &TestContext) -> Result<Vec<u32>> {
""",
        where='before',
        text="""/// Velta #896: the reject clock. The send path maps the reply code to a
/// class; each class records its kind on the row, an ambiguous drop keeps
/// `dup_possible` while it may have delivered, and the 45-minute budget
/// from the first reject deletes the row and fails the message.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_reject_clock_classification() -> Result<()> {
    // The mapping `send_msg_to_smtp` applies to the reply code.
    assert_eq!(super::velta_reject_class(Some(500)), ("5xx", false));
    assert_eq!(super::velta_reject_class(Some(554)), ("5xx", false));
    assert_eq!(super::velta_reject_class(Some(400)), ("4xx", false));
    assert_eq!(super::velta_reject_class(Some(451)), ("4xx", false));
    assert_eq!(super::velta_reject_class(None), ("ambiguous", true));

    let mut tcm = TestContextManager::new();
    let alice = &tcm.alice().await;
    let bob = &tcm.bob().await;
    let chat_id = alice.create_chat_id(bob).await;
    let mut msg = crate::message::Message::new_text("hi".to_string());
    assert!(
        crate::chat::send_msg_sync(alice, chat_id, &mut msg)
            .await
            .is_err()
    );
    alice
        .assert_warn("No SMTP connection candidates provided")
        .await;
    let queued = "SELECT COUNT(*) FROM smtp2 WHERE msg_id=?";
    let rowid: i64 = alice
        .sql
        .query_row("SELECT id FROM smtp2 WHERE msg_id=?", (msg.id,), |row| {
            row.get(0)
        })
        .await?;
    async fn fails(t: &TestContext, rowid: i64) -> usize {
        t.sql
            .count("SELECT reject_failures FROM smtp2 WHERE id=?", (rowid,))
            .await
            .unwrap()
    }
    async fn kind(t: &TestContext, rowid: i64) -> String {
        t.sql
            .query_row(
                "SELECT last_error_kind FROM smtp2 WHERE id=?",
                (rowid,),
                |row| row.get(0),
            )
            .await
            .unwrap()
    }
    async fn dup(t: &TestContext, rowid: i64) -> usize {
        t.sql
            .count("SELECT dup_possible FROM smtp2 WHERE id=?", (rowid,))
            .await
            .unwrap()
    }

    // A named 4xx: the failure counts, the wake is pushed past the backoff,
    // and a duplicate is ruled out.
    super::velta_note_reject(alice, rowid, msg.id, "4xx", false).await?;
    assert_eq!(fails(alice, rowid).await, 1);
    assert_eq!(kind(alice, rowid).await, "4xx");
    assert_eq!(dup(alice, rowid).await, 0);
    let next: i64 = alice
        .sql
        .query_row(
            "SELECT next_attempt_at FROM smtp2 WHERE id=?",
            (rowid,),
            |row| row.get(0),
        )
        .await?;
    assert!(next > crate::tools::time());
    assert!(
        super::velta_due_smtp_ids(alice, crate::tools::time())
            .await?
            .is_empty()
    );
    alice
        .sql
        .execute(
            "UPDATE smtp2 SET next_attempt_at=? WHERE id=?",
            (crate::tools::time() - 1, rowid),
        )
        .await?;
    assert_eq!(
        super::velta_due_smtp_ids(alice, crate::tools::time()).await?,
        [rowid]
    );

    // 5xx: its own kind on the same clock.
    super::velta_note_reject(alice, rowid, msg.id, "5xx", false).await?;
    assert_eq!(fails(alice, rowid).await, 2);
    assert_eq!(kind(alice, rowid).await, "5xx");
    assert_eq!(dup(alice, rowid).await, 0);

    // Ambiguous: the connection dropped without a reply, so the send may
    // have gone through. The guard is set and retained while no named
    // reply comes in.
    super::velta_note_reject(alice, rowid, msg.id, "ambiguous", true).await?;
    assert_eq!(fails(alice, rowid).await, 3);
    assert_eq!(kind(alice, rowid).await, "ambiguous");
    assert_eq!(dup(alice, rowid).await, 1);
    super::velta_note_reject(alice, rowid, msg.id, "ambiguous", true).await?;
    assert_eq!(fails(alice, rowid).await, 4);
    assert_eq!(dup(alice, rowid).await, 1);

    // A named reply clears the guard again. The row is still queued and
    // the message still pending.
    super::velta_note_reject(alice, rowid, msg.id, "4xx", false).await?;
    assert_eq!(fails(alice, rowid).await, 5);
    assert_eq!(dup(alice, rowid).await, 0);
    assert!(alice.sql.exists(queued, (msg.id,)).await?);
    let msg = crate::message::Message::load_from_db(alice, msg.id).await?;
    assert_eq!(msg.state, crate::message::MessageState::OutPending);

    // Budget spent from the first reject: the row goes, the message fails
    // with the fallback text, and a bind goes with it.
    let mut msg = crate::message::Message::load_from_db(alice, msg.id).await?;
    msg.param
        .set(crate::param::Param::VeltaSmtpBind, "bar@example.net");
    msg.update_param(alice).await?;
    let started = crate::tools::time() - super::VELTA_RETRY_BUDGET_SECS - 5;
    alice
        .sql
        .execute(
            "UPDATE smtp2 SET first_queued_at=? WHERE id=?",
            (started, rowid),
        )
        .await?;
    super::velta_note_reject(alice, rowid, msg.id, "5xx", false).await?;
    assert!(!alice.sql.exists(queued, (msg.id,)).await?);
    let msg = crate::message::Message::load_from_db(alice, msg.id).await?;
    assert_eq!(msg.state, crate::message::MessageState::OutFailed);
    assert_eq!(
        msg.error.as_deref(),
        Some("Number of retries exceeded the limit.")
    );
    assert!(msg.velta_smtp_bind().is_none());
    alice
        .assert_warn(&format!(
            "{} failed: Number of retries exceeded the limit.",
            msg.id
        ))
        .await;
    Ok(())
}

/// Velta #896: the retry clock doubles from 15 s to the 600 s cap. An
/// attempt out of range collapses to the first retry.
#[test]
fn test_velta_backoff_secs_progression() {
    assert_eq!(super::velta_backoff_secs(1), 15);
    assert_eq!(super::velta_backoff_secs(2), 30);
    assert_eq!(super::velta_backoff_secs(3), 60);
    assert_eq!(super::velta_backoff_secs(4), 120);
    assert_eq!(super::velta_backoff_secs(5), 240);
    assert_eq!(super::velta_backoff_secs(6), 480);
    assert_eq!(super::velta_backoff_secs(7), 600);
    assert_eq!(super::velta_backoff_secs(8), 600);
    assert_eq!(super::velta_backoff_secs(100), 600);
    assert_eq!(super::velta_backoff_secs(u32::MAX as i64 + 2), 15);
    assert_eq!(super::velta_backoff_secs(i64::MAX), 15);
    assert_eq!(super::velta_backoff_secs(0), 15);
    assert_eq!(super::velta_backoff_secs(-7), 15);
}

/// Velta #896: `connect_configured` does not dial a relay whose cooldown
/// runs. A bound row dials nothing cooled, so its budget is not spent on
/// the wait; an unbound send keeps a cooled relay only when no other
/// candidate remains; strict pin is never skipped.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_connect_skips_cooled_relays() -> Result<()> {
    let mut tcm = TestContextManager::new();
    let t = &tcm.unconfigured().await;
    transport::add_pseudo_transport(t, "foo@example.net").await?;
    transport::add_pseudo_transport(t, "bar@example.net").await?;
    transport::add_pseudo_transport(t, "baz@example.net").await?;
    let transports = super::sorted_transports(t).await?;
    let [(id_foo, _), (id_bar, _), (id_baz, _)] = transports[..] else {
        panic!("Unexpected number of transports");
    };

    // Pseudo transports never connect: each dialed relay leaves a warning
    // and a miss behind.
    async fn dialed(t: &TestContext) -> usize {
        let mut smtp = super::Smtp::new();
        let _ = smtp.connect_configured(t).await;
        smtp.velta_connect_attempts as usize
    }
    async fn dial_and_consume(t: &TestContext, expected: usize) {
        assert_eq!(dialed(t).await, expected);
        for _ in 0..expected {
            t.assert_warn("Failed to connect to SMTP transport").await;
        }
    }

    dial_and_consume(t, 3).await;
    super::velta_karma_cool(t, id_foo).await?;
    dial_and_consume(t, 2).await;
    super::velta_karma_cool(t, id_bar).await?;
    dial_and_consume(t, 1).await;
    // Everything cooled: skipping all would strand the send, so nothing
    // is dropped.
    super::velta_karma_cool(t, id_baz).await?;
    dial_and_consume(t, 3).await;

    // Strict pin dials its cooled relay regardless.
    t.set_ui_config(super::VELTA_SEND_TRANSPORT_KEY, Some("foo@example.net"))
        .await?;
    t.set_ui_config(super::VELTA_SEND_STRICT_KEY, Some("1"))
        .await?;
    dial_and_consume(t, 1).await;
    t.set_ui_config(super::VELTA_SEND_STRICT_KEY, None).await?;
    t.set_ui_config(super::VELTA_SEND_TRANSPORT_KEY, None)
        .await?;

    // A bound row dials nothing cooled.
    let mut smtp = super::Smtp::new();
    smtp.velta_only = Some("bar@example.net".to_string());
    let _ = smtp.connect_configured(t).await;
    assert_eq!(smtp.velta_connect_attempts, 0);
    Ok(())
}

/// Velta #896: the dwell. While it runs, the relay the sort settled on is
/// restored to the front unless the challenger is ahead by more than the
/// margin; a spent dwell and a hard gap leave the scores in charge.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_karma_stick_restores_dwell() -> Result<()> {
    let mut tcm = TestContextManager::new();
    let t = &tcm.unconfigured().await;
    transport::add_pseudo_transport(t, "foo@example.net").await?;
    transport::add_pseudo_transport(t, "bar@example.net").await?;
    let transports = super::sorted_transports(t).await?;
    let [(id_foo, _), (id_bar, _)] = transports[..] else {
        panic!("Unexpected number of transports");
    };
    let ids = |v: Vec<(u32, crate::transport::ConfiguredLoginParam)>| {
        v.into_iter().map(|(id, _)| id).collect::<Vec<_>>()
    };

    // Equal fresh scores tie, so upstream's order (foo first) stands and
    // the sort starts a dwell on its leader. bar notes first so foo's
    // sample is the newest and the tie is stable.
    for _ in 0..super::VELTA_KARMA_MIN_SAMPLES {
        super::velta_karma_note(t, id_bar, super::VELTA_KARMA_OK).await?;
        super::velta_karma_note(t, id_foo, super::VELTA_KARMA_OK).await?;
    }
    assert_eq!(
        ids(super::upstream_sorted_transports(t).await?),
        [id_foo, id_bar]
    );

    // bar led before the restart: while its dwell runs and foo is not
    // ahead by the margin, the sort puts bar back first.
    let now = crate::tools::time();
    t.set_ui_config(
        super::VELTA_KARMA_STICK_KEY,
        Some(&format!("{id_bar}:{}", now + super::VELTA_KARMA_DWELL_SECS)),
    )
    .await?;
    assert_eq!(
        ids(super::upstream_sorted_transports(t).await?),
        [id_bar, id_foo]
    );

    // A spent dwell restores nothing.
    let now = crate::tools::time();
    t.set_ui_config(
        super::VELTA_KARMA_STICK_KEY,
        Some(&format!("{id_bar}:{}", now - 1)),
    )
    .await?;
    assert_eq!(
        ids(super::upstream_sorted_transports(t).await?),
        [id_foo, id_bar]
    );

    // A hard gap switches during the dwell.
    let now = crate::tools::time();
    t.set_ui_config(
        super::VELTA_KARMA_STICK_KEY,
        Some(&format!("{id_bar}:{}", now + super::VELTA_KARMA_DWELL_SECS)),
    )
    .await?;
    t.sql
        .execute(
            "UPDATE velta_smtp_karma SET at=?1 WHERE transport_id=?2",
            (now - super::VELTA_KARMA_WINDOW_SECS / 2, id_bar),
        )
        .await?;
    assert_eq!(
        ids(super::upstream_sorted_transports(t).await?),
        [id_foo, id_bar]
    );
    Ok(())
}

""",
    ),



    # ── #852 Reaction with short text note ("super-reaction") ──
    dict(
        id="#852 Param::VeltaReactionNote (param.rs)",
        file="core/src/param.rs",
        applied="VeltaReactionNote = b'#',",
        anchor="""    /// Velta patch (#394): relay address this message must be sent through.
    /// Cleared when that send is over, sent or failed for good; a plain
    /// retry drops it. Unset means the normal pin order.
    VeltaSmtpBind = b'!',
""",
        where="after",
        text="""
    /// Velta patch (#852): optional short text note carried on a hidden reaction
    /// message and serialized into the `Chat-Reaction-Note:` MIME header.
    VeltaReactionNote = b'#',
""",
    ),
    dict(
        id="#852 HeaderDef::ChatReactionNote (headerdef.rs)",
        file="core/src/headerdef.rs",
        applied="ChatReactionNote,",
        anchor="""    /// Broadcasted reactions for this or other chat messages.
    /// See broadcast_reactions.rs for the wire format.
    ChatBroadcastStates,
""",
        where="after",
        text="""
    /// Velta patch (#852): optional short text note attached to a hidden reaction.
    /// Ignored by stock Delta Chat peers.
    ChatReactionNote,
""",
    ),
    dict(
        id="#852 emit Chat-Reaction-Note header (mimefactory.rs)",
        file="core/src/mimefactory.rs",
        applied='"Chat-Reaction-Note",',
        anchor="""        if let Some(broadcast_reactions) = msg.param.get(Param::BroadcastReactions) {
            headers.push((
                "Chat-Broadcast-States",
                mail_builder::headers::raw::Raw::new(b_encode(broadcast_reactions)).into(),
            ));
        }
""",
        where="after",
        text="""
        // Velta patch (#852): optional short text note on a hidden reaction message.
        // Plain emoji reactions omit this header completely for upstream compatibility.
        if msg.param.get_int(Param::Reaction).unwrap_or_default() != 0
            && let Some(reaction_note) = msg.param.get(Param::VeltaReactionNote)
            && !reaction_note.is_empty()
        {
            headers.push((
                "Chat-Reaction-Note",
                mail_builder::headers::raw::Raw::new(b_encode(reaction_note)).into(),
            ));
        }
""",
    ),
    dict(
        id="#852 reaction_note field (mimeparser.rs)",
        file="core/src/mimeparser.rs",
        applied="pub(crate) reaction_note: Option<String>,",
        anchor="""    /// Parsed `Chat-Broadcast-States` header, if any:
    /// accumulated reaction updates sent by a broadcast channel owner.
    pub(crate) broadcast_reactions: Option<String>,
""",
        where="after",
        text="""
    /// Velta patch (#852): parsed `Chat-Reaction-Note` header, if any.
    pub(crate) reaction_note: Option<String>,
""",
    ),
    dict(
        id="#852 reaction_note init (mimeparser.rs)",
        file="core/src/mimeparser.rs",
        applied="reaction_note: None,",
        anchor="""            broadcast_reactions: None,
""",
        where="after",
        text="""            reaction_note: None,
""",
    ),
    dict(
        id="#852 parse_reaction_note_header (mimeparser.rs)",
        file="core/src/mimeparser.rs",
        applied="fn parse_reaction_note_header(&mut self)",
        anchor="""    fn parse_broadcast_reactions_header(&mut self) {
        self.broadcast_reactions = self
            .get_header(HeaderDef::ChatBroadcastStates)
            .map(|s| s.to_string());
    }
""",
        where="after",
        text="""
    /// Velta patch (#852): parse optional short text note for a hidden reaction.
    fn parse_reaction_note_header(&mut self) {
        self.reaction_note = self
            .get_header(HeaderDef::ChatReactionNote)
            .and_then(crate::reaction::sanitize_reaction_note);
    }
""",
    ),
    dict(
        id="#852 call parse_reaction_note_header (mimeparser.rs)",
        file="core/src/mimeparser.rs",
        applied="self.parse_reaction_note_header();",
        anchor="""        self.parse_broadcast_reactions_header();
""",
        where="after",
        text="""        self.parse_reaction_note_header();
""",
    ),
    dict(
        id="#852 EventType::IncomingReaction note field (events/payload.rs)",
        file="core/src/events/payload.rs",
        applied="/// Velta patch (#852): optional short text note accompanying the reaction.",
        anchor="""        /// The reaction.
        reaction: Reaction,
    },
""",
        where="replace",
        text="""        /// The reaction.
        reaction: Reaction,

        /// Velta patch (#852): optional short text note accompanying the reaction.
        note: Option<String>,
    },
""",
    ),
    dict(
        id="#852 pending reaction note cleanup (sql.rs)",
        file="core/src/sql.rs",
        applied="// Velta patch (#852): also drop pending reaction notes whose pending",
        anchor='/// Removes pending reactions that weren\'t applied for 90 days.\nasync fn remove_old_pending_reactions(context: &Context) -> Result<usize> {\n    let three_months_ago = time().saturating_sub(60 * 60 * 24 * 90);\n    context\n        .sql\n        .execute(\n            "DELETE FROM pending_reactions WHERE timestamp < ?",\n            (three_months_ago,),\n        )\n        .await\n}\n',
        where="replace",
        text='/// Removes pending reactions that weren\'t applied for 90 days.\nasync fn remove_old_pending_reactions(context: &Context) -> Result<usize> {\n    let three_months_ago = time().saturating_sub(60 * 60 * 24 * 90);\n    let removed = context\n        .sql\n        .execute(\n            "DELETE FROM pending_reactions WHERE timestamp < ?",\n            (three_months_ago,),\n        )\n        .await?;\n    // Velta patch (#852): also drop pending reaction notes whose pending\n    // reaction expired above or was removed with its contact.\n    context\n        .sql\n        .execute(\n            "DELETE FROM velta_pending_reaction_notes\n             WHERE NOT EXISTS (\n                 SELECT 1 FROM pending_reactions\n                 WHERE pending_reactions.rfc724_mid=velta_pending_reaction_notes.rfc724_mid\n                 AND pending_reactions.contact_id=velta_pending_reaction_notes.contact_id\n             )",\n            (),\n        )\n        .await?;\n    Ok(removed)\n}\n',
    ),
    dict(
        id="#852 reaction note tables (migrations.rs)",
        file="core/src/sql/migrations.rs",
        applied="CREATE TABLE IF NOT EXISTS velta_reaction_notes (",
        anchor="    let new_version = sql\n        .get_raw_config_int(VERSION_CFG)\n",
        where="before",
        text="""    // Velta patch (#852): tables for the optional reaction notes. Created here
    // and not on use: CREATE TABLE takes the write connection even if the
    // table exists, so loading a message would wait for any running write.
    // Like the index above, no dbversion step.
    // Velta patch (#852): notes are deleted with their message (trashing and
    // expiring rewrite the `msgs` row with INSERT OR REPLACE, which deletes
    // the old row) and with their contact, like `reactions`.
    sql.execute(
        "CREATE TABLE IF NOT EXISTS velta_reaction_notes (
            msg_id INTEGER NOT NULL,
            contact_id INTEGER NOT NULL,
            note TEXT NOT NULL,
            PRIMARY KEY (msg_id, contact_id),
            FOREIGN KEY(msg_id) REFERENCES msgs(id) ON DELETE CASCADE,
            FOREIGN KEY(contact_id) REFERENCES contacts(id) ON DELETE CASCADE
        )",
        (),
    )
    .await?;
    // Velta patch (#852): pending notes are deleted with their contact.
    sql.execute(
        "CREATE TABLE IF NOT EXISTS velta_pending_reaction_notes (
            rfc724_mid TEXT NOT NULL,
            contact_id INTEGER NOT NULL,
            note TEXT NOT NULL,
            PRIMARY KEY (rfc724_mid, contact_id),
            FOREIGN KEY(contact_id) REFERENCES contacts(id) ON DELETE CASCADE
        )",
        (),
    )
    .await?;

    // Velta patch (#852): databases that created the note tables without
    // foreign keys are rebuilt once, on open or import. Notes whose message
    // or contact is gone, and notes of trashed messages, are dropped; the
    // other notes are kept. No dbversion step, like the tables above.
    let notes_have_fk: Option<bool> = sql
        .query_get_value(
            "SELECT instr(sql, 'ON DELETE CASCADE') > 0 FROM sqlite_master
             WHERE type='table' AND name='velta_reaction_notes'",
            (),
        )
        .await?;
    if notes_have_fk == Some(false) {
        sql.transaction(|transaction| {
            transaction.execute_batch(
                "CREATE TABLE velta_reaction_notes_new (
                    msg_id INTEGER NOT NULL,
                    contact_id INTEGER NOT NULL,
                    note TEXT NOT NULL,
                    PRIMARY KEY (msg_id, contact_id),
                    FOREIGN KEY(msg_id) REFERENCES msgs(id) ON DELETE CASCADE,
                    FOREIGN KEY(contact_id) REFERENCES contacts(id) ON DELETE CASCADE
                );
                INSERT INTO velta_reaction_notes_new (msg_id, contact_id, note)
                SELECT n.msg_id, n.contact_id, n.note
                FROM velta_reaction_notes AS n
                WHERE EXISTS (
                    SELECT 1 FROM msgs WHERE msgs.id=n.msg_id AND msgs.chat_id!=3 -- ChatId::TRASH
                )
                AND EXISTS (
                    SELECT 1 FROM contacts WHERE contacts.id=n.contact_id
                );
                DROP TABLE velta_reaction_notes;
                ALTER TABLE velta_reaction_notes_new RENAME TO velta_reaction_notes;",
            )?;
            Ok(())
        })
        .await?;
    }
    let pending_notes_have_fk: Option<bool> = sql
        .query_get_value(
            "SELECT instr(sql, 'ON DELETE CASCADE') > 0 FROM sqlite_master
             WHERE type='table' AND name='velta_pending_reaction_notes'",
            (),
        )
        .await?;
    if pending_notes_have_fk == Some(false) {
        sql.transaction(|transaction| {
            transaction.execute_batch(
                "CREATE TABLE velta_pending_reaction_notes_new (
                    rfc724_mid TEXT NOT NULL,
                    contact_id INTEGER NOT NULL,
                    note TEXT NOT NULL,
                    PRIMARY KEY (rfc724_mid, contact_id),
                    FOREIGN KEY(contact_id) REFERENCES contacts(id) ON DELETE CASCADE
                );
                INSERT INTO velta_pending_reaction_notes_new (rfc724_mid, contact_id, note)
                SELECT n.rfc724_mid, n.contact_id, n.note
                FROM velta_pending_reaction_notes AS n
                WHERE EXISTS (
                    SELECT 1 FROM pending_reactions AS p
                    WHERE p.rfc724_mid=n.rfc724_mid AND p.contact_id=n.contact_id
                );
                DROP TABLE velta_pending_reaction_notes;
                ALTER TABLE velta_pending_reaction_notes_new RENAME TO velta_pending_reaction_notes;",
            )?;
            Ok(())
        })
        .await?;
    }

""",
    ),
    dict(
        id=r"""#1183 search_msgs substring index query path (context.rs)""",
        file=r"""core/src/context.rs""",
        applied=r"""        // Velta patch (#1183): trigram FTS index inside SQLCipher accelerates
""",
        anchor=r"""        let str_like_in_text = format!("%{real_query}%");

        let list = if let Some(chat_id) = chat_id {
""",
        where='replace',
        text=r"""        let str_like_in_text = format!("%{real_query}%");

        // Velta patch (#1183): trigram FTS index inside SQLCipher accelerates
        // >=3-character literal substrings. Keep the exact LIKE predicate on
        // msgs so case semantics are identical, keep LIMIT/ordering unchanged,
        // and fall back to the legacy scan if the index is unavailable.
        let use_substring_index =
            real_query.chars().count() >= 3 && !real_query.contains(['%', '_']);
        if use_substring_index {
            let indexed = if let Some(chat_id) = chat_id {
                self.sql
                    .query_map_vec(
                        "SELECT m.id AS id
                     FROM msgs_velta_search_fts f
                     JOIN msgs m ON m.id = f.rowid
                     LEFT JOIN contacts ct
                            ON m.from_id=ct.id
                     WHERE f.txt LIKE ?
                       AND m.chat_id=?
                       AND m.hidden=0
                       AND ct.blocked=0
                       AND IFNULL(m.txt_normalized, m.txt) LIKE ?
                     ORDER BY m.timestamp,m.id;",
                        (str_like_in_text.clone(), chat_id, str_like_in_text.clone()),
                        |row| {
                            let msg_id: MsgId = row.get("id")?;
                            Ok(msg_id)
                        },
                    )
                    .await
            } else {
                self.sql
                    .query_map_vec(
                        "SELECT m.id AS id
                     FROM msgs_velta_search_fts f
                     JOIN msgs m ON m.id = f.rowid
                     LEFT JOIN contacts ct
                            ON m.from_id=ct.id
                     LEFT JOIN chats c
                            ON m.chat_id=c.id
                     WHERE f.txt LIKE ?
                       AND m.chat_id>9
                       AND m.hidden=0
                       AND c.blocked!=1
                       AND ct.blocked=0
                       AND IFNULL(m.txt_normalized, m.txt) LIKE ?
                     ORDER BY m.id DESC LIMIT 1000",
                        (str_like_in_text.clone(), str_like_in_text.clone()),
                        |row| {
                            let msg_id: MsgId = row.get("id")?;
                            Ok(msg_id)
                        },
                    )
                    .await
            };
            if let Ok(list) = indexed {
                return Ok(list);
            }
        }

        let list = if let Some(chat_id) = chat_id {
""",
    ),

    dict(
        id=r"""#1183 search trigram FTS index DDL and backfill (migrations.rs)""",
        file=r"""core/src/sql/migrations.rs""",
        applied=r"""    // Velta patch (#1183): trigram substring index for search_msgs inside the
""",
        anchor=r"""    let new_version = sql
        .get_raw_config_int(VERSION_CFG)
""",
        where='before',
        text=r"""    // Velta patch (#1183): trigram substring index for search_msgs inside the
    // (SQLCipher-encrypted) database. No dbversion step, like #683 above.
    // One-time transactional backfill guarded by a config marker AND presence
    // of all FTS shadow tables (handles fresh, legacy, or partially copied
    // databases; migrations also run after backup import).
    let search_idx_ready: Option<String> = sql
        .query_get_value(
            "SELECT value FROM config WHERE keyname='velta_msgs_search_idx_v1'
             AND (SELECT COUNT(*) FROM sqlite_master WHERE name IN (
                 'msgs_velta_search_fts', 'msgs_velta_search_fts_content',
                 'msgs_velta_search_fts_data', 'msgs_velta_search_fts_idx',
                 'msgs_velta_search_fts_docsize', 'msgs_velta_search_fts_config'
             )) = 6",
            (),
        )
        .await?;
    if search_idx_ready.as_deref() != Some("1") {
        sql.transaction(|transaction| {
            transaction.execute_batch(
                "DROP TRIGGER IF EXISTS msgs_velta_search_fts_ai;
                 DROP TRIGGER IF EXISTS msgs_velta_search_fts_ad;
                 DROP TRIGGER IF EXISTS msgs_velta_search_fts_au;
                 DROP TABLE IF EXISTS msgs_velta_search_fts;
                 DROP TABLE IF EXISTS msgs_velta_search_fts_content;
                 DROP TABLE IF EXISTS msgs_velta_search_fts_data;
                 DROP TABLE IF EXISTS msgs_velta_search_fts_idx;
                 DROP TABLE IF EXISTS msgs_velta_search_fts_docsize;
                 DROP TABLE IF EXISTS msgs_velta_search_fts_config;
                 CREATE VIRTUAL TABLE msgs_velta_search_fts
                     USING fts5(txt, tokenize='trigram case_sensitive 0');
                 CREATE TRIGGER msgs_velta_search_fts_ai AFTER INSERT ON msgs BEGIN
                     DELETE FROM msgs_velta_search_fts WHERE rowid = new.id;
                     INSERT INTO msgs_velta_search_fts(rowid, txt)
                     VALUES (new.id, IFNULL(new.txt_normalized, new.txt));
                 END;
                 CREATE TRIGGER msgs_velta_search_fts_ad AFTER DELETE ON msgs BEGIN
                     DELETE FROM msgs_velta_search_fts WHERE rowid = old.id;
                 END;
                 CREATE TRIGGER msgs_velta_search_fts_au AFTER UPDATE OF txt, txt_normalized ON msgs BEGIN
                     DELETE FROM msgs_velta_search_fts WHERE rowid = old.id;
                     INSERT INTO msgs_velta_search_fts(rowid, txt)
                     VALUES (new.id, IFNULL(new.txt_normalized, new.txt));
                 END;
                 INSERT INTO msgs_velta_search_fts(rowid, txt)
                     SELECT id, IFNULL(txt_normalized, txt) FROM msgs;
                 INSERT OR REPLACE INTO config(keyname, value)
                     VALUES ('velta_msgs_search_idx_v1', '1');",
            )?;
            Ok(())
        })
        .await?;
    }
    // sql.import() runs VACUUM + sqlcipher_export on one pooled connection, which
    // resets/collides schema_version cookies; other pooled connections can keep a
    // stale schema cache where virtual tables are not connected. Bump the cookie
    // outside a transaction so every pooled connection reloads schema on next use.
    sql.call_write(|conn| {
        let cur: i64 = conn.query_row("PRAGMA schema_version", [], |r| r.get(0))?;
        conn.pragma_update(
            None,
            "schema_version",
            (cur % 1_000_000_000) + 1_000_000_000,
        )?;
        Ok(())
    })
    .await?;

""",
    ),

    dict(
        id=r"""#1183 search substring index tests and 1M benchmark (context_tests.rs)""",
        file=r"""core/src/context/context_tests.rs""",
        applied=r"""async fn reference_search_msgs(
""",
        anchor=r"""    let device_chat_id = ChatId::get_for_contact(&alice, ContactId::DEVICE).await?;
    let res = alice.search_msgs(Some(device_chat_id), "foo").await?;
    assert_eq!(res.len(), 1001);

    Ok(())
}
""",
        where='replace',
        text=r"""    let device_chat_id = ChatId::get_for_contact(&alice, ContactId::DEVICE).await?;
    let res = alice.search_msgs(Some(device_chat_id), "foo").await?;
    assert_eq!(res.len(), 1001);

    Ok(())
}

async fn reference_search_msgs(
    t: &Context,
    chat_id: Option<ChatId>,
    query: &str,
) -> Result<Vec<MsgId>> {
    let real_query = query.trim().to_lowercase();
    if real_query.is_empty() {
        return Ok(Vec::new());
    }
    let str_like_in_text = format!("%{real_query}%");
    if let Some(chat_id) = chat_id {
        t.sql
            .query_map_vec(
                "SELECT m.id AS id
                 FROM msgs m
                 LEFT JOIN contacts ct ON m.from_id=ct.id
                 WHERE m.chat_id=? AND m.hidden=0 AND ct.blocked=0
                   AND IFNULL(txt_normalized, txt) LIKE ?
                 ORDER BY m.timestamp,m.id;",
                (chat_id, str_like_in_text),
                |row| Ok(row.get("id")?),
            )
            .await
    } else {
        t.sql
            .query_map_vec(
                "SELECT m.id AS id
                 FROM msgs m
                 LEFT JOIN contacts ct ON m.from_id=ct.id
                 LEFT JOIN chats c ON m.chat_id=c.id
                 WHERE m.chat_id>9 AND m.hidden=0 AND c.blocked!=1 AND ct.blocked=0
                   AND IFNULL(txt_normalized, txt) LIKE ?
                 ORDER BY m.id DESC LIMIT 1000",
                (str_like_in_text,),
                |row| Ok(row.get("id")?),
            )
            .await
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_search_msgs_substring_index_equivalence() -> Result<()> {
    let mut tcm = TestContextManager::new();
    let alice = tcm.alice().await;
    let bob = tcm.bob().await;
    let chat_id = alice.create_chat_id(&bob).await;

    let texts = [
        "alpha RareSubstrXYZ beta",
        "RAREsubstrxyz uppercase mid",
        "Δ-Chat κρυφή λέξη",
        "δ-chat κρυφή εδώ",
        "日本語のテキスト部分一致",
        "😀😃😄emoji sequence",
        "quote \"star* colon: NEAR (paren) OR and",
        "100% sure_under_score literal",
        "short ab ab",
        "",
    ];
    for txt in texts {
        alice.send_text(chat_id, txt).await;
    }

    let queries = [
        "RareSubstrXYZ",
        "raresubstrxyz",
        "RARESUBSTRXYZ",
        "substr",
        "κρυφή",
        "Δ-Chat",
        "δ-chat",
        "Δ-CHAT",
        "日本語",
        "本語の",
        "😀😃😄",
        "😃😄",
        "\"star",
        "NEAR (",
        "OR and",
        "100%",
        "under_score",
        "%substr%",
        "a_b",
        "ab",
        "ob",
        "",
        "   ",
        "  substr  ",
        "zzzz-not-found-needle",
    ];
    for q in queries {
        for cid in [None, Some(chat_id)] {
            let got = alice.search_msgs(cid, q).await?;
            let want = reference_search_msgs(&alice, cid, q).await?;
            assert_eq!(got, want, "query {q:?} chat {cid:?}");
        }
    }

    // LIMIT 1000 applies after FTS filter, returning newest IDs in order.
    alice.sql.transaction(|tx| {
        for i in 0..1050i64 {
            let txt = format!("limitneedlexyz row {i}");
            tx.execute(
                "INSERT INTO msgs (chat_id, from_id, to_id, timestamp, type, state, txt, rfc724_mid, param) VALUES (?, 1, 1, ?, 10, 24, ?, ?, '')",
                (chat_id, i, txt, format!("limit-rfc-{i}@example.org")),
            )?;
        }
        Ok(())
    }).await?;
    for cid in [None, Some(chat_id)] {
        assert_eq!(
            alice.search_msgs(cid, "limitneedlexyz").await?,
            reference_search_msgs(&alice, cid, "limitneedlexyz").await?
        );
    }
    assert_eq!(alice.search_msgs(None, "limitneedlexyz").await?.len(), 1000);

    // UPDATE keeps index in sync.
    let target = alice
        .send_text(chat_id, "beforeeditword content")
        .await
        .sender_msg_id;
    alice
        .sql
        .execute(
            "UPDATE msgs SET txt=?, txt_normalized=? WHERE id=?",
            (
                "aftereditword content",
                crate::tools::normalize_text("aftereditword content"),
                target,
            ),
        )
        .await?;
    assert_eq!(
        alice.search_msgs(None, "aftereditword").await?,
        vec![target]
    );
    assert!(alice.search_msgs(None, "beforeeditword").await?.is_empty());

    // INSERT OR REPLACE with changed text does not leave stale or duplicate rows.
    alice
        .sql
        .execute(
            "INSERT OR REPLACE INTO msgs (id, chat_id, from_id, to_id, timestamp, type, state, txt, txt_normalized, rfc724_mid, param)
             SELECT id, chat_id, from_id, to_id, timestamp, type, state, 'replaceword99 xyz', NULL, rfc724_mid, param
             FROM msgs WHERE id=?",
            (target,),
        )
        .await?;
    assert_eq!(
        alice.search_msgs(None, "replaceword99").await?,
        vec![target]
    );
    assert!(alice.search_msgs(None, "aftereditword").await?.is_empty());

    // DELETE removes from index.
    alice
        .sql
        .execute("DELETE FROM msgs WHERE id=?", (target,))
        .await?;
    assert!(alice.search_msgs(None, "replaceword99").await?.is_empty());

    // Backfill rebuild when marker is missing (legacy / imported DB).
    alice
        .sql
        .execute("DELETE FROM msgs_velta_search_fts", ())
        .await?;
    alice
        .sql
        .execute(
            "UPDATE config SET value='0' WHERE keyname='velta_msgs_search_idx_v1'",
            (),
        )
        .await?;
    assert!(alice.search_msgs(None, "日本語").await?.is_empty());
    alice.sql.run_migrations(&alice).await?;
    assert_eq!(
        alice.search_msgs(None, "日本語").await?,
        reference_search_msgs(&alice, None, "日本語").await?
    );
    assert!(!alice.search_msgs(None, "日本語").await?.is_empty());

    // EXPLAIN QUERY PLAN drives from FTS index, not a full msgs scan.
    let plan: Vec<String> = alice
        .sql
        .query_map_vec(
            "EXPLAIN QUERY PLAN
             SELECT m.id AS id
             FROM msgs_velta_search_fts f
             JOIN msgs m ON m.id = f.rowid
             WHERE f.txt LIKE '%zzzzneedle%' AND m.chat_id>9
             ORDER BY m.id DESC LIMIT 1000",
            (),
            |row| Ok(row.get(3)?),
        )
        .await?;
    let joined = plan.join("\n");
    assert!(joined.contains("VIRTUAL TABLE INDEX"), "plan: {joined}");
    assert!(joined.contains("INTEGER PRIMARY KEY"), "plan: {joined}");
    assert!(!joined.contains("SCAN m"), "plan: {joined}");

    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[allow(deprecated)]
async fn test_search_msgs_substring_index_sqlcipher_at_rest_and_backup() -> Result<()> {
    let dir = tempdir()?;
    let dbfile = dir.path().join("db.sqlite");
    let needle = "supersecretsearchphrase99";

    let context = ContextBuilder::new(dbfile.clone())
        .with_id(1)
        .build()
        .await
        .context("failed to create context")?;
    assert!(context.open("search-enc-pass".to_string()).await?);
    let mut m = Message::new_text(needle.to_string());
    add_device_msg(&context, None, Some(&mut m)).await?;
    assert_eq!(context.search_msgs(None, needle).await?.len(), 1);
    context.sql.close().await;
    drop(context);

    let raw = std::fs::read(&dbfile)?;
    assert!(
        !raw.starts_with(b"SQLite format 3"),
        "database file is not SQLCipher-encrypted"
    );
    assert!(
        !raw.windows(needle.len()).any(|w| w == needle.as_bytes()),
        "plaintext needle leaked in raw SQLCipher file"
    );
    let walfile = Context::derive_walfile(&dbfile);
    if walfile.exists() {
        let wal = std::fs::read(&walfile)?;
        assert!(!wal.windows(needle.len()).any(|w| w == needle.as_bytes()));
    }

    // Reopen: marker skips rebuild, index and triggers stay live.
    let context2 = ContextBuilder::new(dbfile.clone())
        .with_id(2)
        .build()
        .await
        .context("failed to reopen context")?;
    assert!(context2.open("search-enc-pass".to_string()).await?);
    assert_eq!(context2.search_msgs(None, needle).await?.len(), 1);
    let mut m2 = Message::new_text("secondreopenneedle42".to_string());
    add_device_msg(&context2, None, Some(&mut m2)).await?;
    assert_eq!(
        context2
            .search_msgs(None, "secondreopenneedle42")
            .await?
            .len(),
        1
    );

    // Standard backup export/import keeps a working index.
    let mut tcm = TestContextManager::new();
    let src = tcm.alice().await;
    let bob = tcm.bob().await;
    let chat_id = src.create_chat_id(&bob).await;
    let mut sm = Message::new_text("backupindexedneedle123".to_string());
    send_msg(&src, chat_id, &mut sm).await?;
    let bdir = tempdir()?;
    crate::imex::imex(
        &src,
        crate::imex::ImexMode::ExportBackup,
        bdir.path(),
        Some("backup-pass".into()),
    )
    .await?;
    let bfile = crate::imex::has_backup(&src, bdir.path()).await?;
    let dst = tcm.unconfigured().await;
    crate::imex::imex(
        &dst,
        crate::imex::ImexMode::ImportBackup,
        std::path::Path::new(&bfile),
        Some("backup-pass".into()),
    )
    .await?;
    // Exercise all pooled connections concurrently without reopening the pool.
    let concurrent: Vec<Result<Vec<MsgId>>> =
        futures::future::join_all((0..16).map(|_| dst.search_msgs(None, "backupindexedneedle123")))
            .await;
    for r in concurrent {
        assert_eq!(r?.len(), 1);
    }
    let fts_hits: i64 = dst
        .sql
        .query_get_value(
            "SELECT COUNT(*) FROM msgs_velta_search_fts WHERE txt LIKE '%backupindexedneedle123%'",
            (),
        )
        .await?
        .unwrap_or(0);
    assert_eq!(fts_hits, 1, "FTS index must be populated on imported DB");
    let mut dm = Message::new_text("postimportneedle777".to_string());
    add_device_msg(&dst, None, Some(&mut dm)).await?;
    assert_eq!(dst.search_msgs(None, "postimportneedle777").await?.len(), 1);

    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore]
async fn bench_search_msgs_substring_index_1m() -> Result<()> {
    use std::time::Instant;

    let t = TestContext::new().await;
    // chat_id for self may be <= 9? Create normal chat via create_group or contact.
    let chat_id = crate::chat::create_group(&t, "BenchChat").await?;

    let batch = 10_000usize;
    let total = 1_000_000usize;
    for start in (0..total).step_by(batch) {
        let s = start as i64;
        t.sql
            .transaction(|transaction| {
                for k in 0..batch as i64 {
                    let i = s + k;
                    let txt = format!("message number {i} body content filler text");
                    transaction.execute(
                        "INSERT INTO msgs (chat_id, from_id, to_id, timestamp, type, state, txt, rfc724_mid, param)
                         VALUES (?, 1, 1, ?, 10, 24, ?, ?, '')",
                        (chat_id, i, txt, format!("rfc-{i}@example.org")),
                    )?;
                }
                Ok(())
            })
            .await?;
    }

    // Baseline legacy SQL vs indexed search_msgs.
    let legacy_sql = "SELECT m.id AS id
         FROM msgs m
         LEFT JOIN contacts ct ON m.from_id=ct.id
         LEFT JOIN chats c ON m.chat_id=c.id
         WHERE m.chat_id>9 AND m.hidden=0 AND c.blocked!=1 AND ct.blocked=0
           AND IFNULL(txt_normalized, txt) LIKE ?
         ORDER BY m.id DESC LIMIT 1000";

    let mut legacy_ms = Vec::new();
    let mut indexed_ms = Vec::new();
    for round in 0..17 {
        let q = format!("zzzero-match-needle-{round}");
        let pattern = format!("%{q}%");
        let t0 = Instant::now();
        let legacy: Vec<MsgId> = t
            .sql
            .query_map_vec(legacy_sql, (pattern.clone(),), |row| Ok(row.get("id")?))
            .await?;
        let dt_legacy = t0.elapsed();
        assert!(legacy.is_empty());

        let t1 = Instant::now();
        let indexed = t.search_msgs(None, &q).await?;
        let dt_indexed = t1.elapsed();
        assert!(indexed.is_empty());
        if round >= 2 {
            legacy_ms.push(dt_legacy.as_secs_f64() * 1000.0);
            indexed_ms.push(dt_indexed.as_secs_f64() * 1000.0);
        }
    }
    legacy_ms.sort_by(|a, b| a.partial_cmp(b).unwrap());
    indexed_ms.sort_by(|a, b| a.partial_cmp(b).unwrap());
    println!(
        "1M zero-match median legacy={:.2} ms indexed={:.3} ms (legacy_min={:.2} indexed_min={:.3})",
        legacy_ms[legacy_ms.len() / 2],
        indexed_ms[indexed_ms.len() / 2],
        legacy_ms[0],
        indexed_ms[0]
    );

    // Also selective rare hit benchmark (1 match).
    t.sql
        .execute(
            "UPDATE msgs SET txt='needleunicornxyz42 in body' WHERE id=500000",
            (),
        )
        .await?;
    let mut sel_ms = Vec::new();
    let mut sel_legacy_ms = Vec::new();
    for _ in 0..10 {
        let t0 = Instant::now();
        let r = t.search_msgs(None, "needleunicornxyz42").await?;
        sel_ms.push(t0.elapsed().as_secs_f64() * 1000.0);
        assert_eq!(r.len(), 1);
        let t1 = Instant::now();
        let lr: Vec<MsgId> = t
            .sql
            .query_map_vec(legacy_sql, ("%needleunicornxyz42%".to_string(),), |row| {
                Ok(row.get("id")?)
            })
            .await?;
        sel_legacy_ms.push(t1.elapsed().as_secs_f64() * 1000.0);
        assert_eq!(lr, r);
    }
    sel_ms.sort_by(|a, b| a.partial_cmp(b).unwrap());
    sel_legacy_ms.sort_by(|a, b| a.partial_cmp(b).unwrap());
    println!(
        "1M selective 1-hit median legacy={:.2} ms indexed={:.3} ms",
        sel_legacy_ms[sel_legacy_ms.len() / 2],
        sel_ms[sel_ms.len() / 2]
    );
    Ok(())
}
""",
    ),

    dict(
        id="#852 reaction note helpers & Reactions.notes_by_contact (reaction.rs)",
        file="core/src/reaction.rs",
        applied="pub const MAX_REACTION_NOTE_CHARS: usize = 160;",
        anchor="""/// Structure representing all reactions to a particular message.
#[derive(Debug)]
pub struct Reactions {
    /// Unique reactions and their frequencies.
    pub frequencies: Vec<ReactionFrequency>,

    /// Map from a contact to its reaction to message.
    /// For channels subscribers, this map is empty or contains `ContactId::SELF` only.
    pub by_contact: BTreeMap<ContactId, Reaction>,
}
""",
        where="replace",
        text="""/// Velta patch (#852): maximum length of a reaction note in Unicode scalar values.
pub const MAX_REACTION_NOTE_CHARS: usize = 160;

/// Velta patch (#852): normalizes an optional reaction text note.
///
/// Control characters (including newlines and tabs) are collapsed into single
/// spaces, surrounding whitespace is trimmed, and the result is bounded to
/// [`MAX_REACTION_NOTE_CHARS`] characters. Returns `None` when empty.
pub fn sanitize_reaction_note(note: &str) -> Option<String> {
    let mut cleaned = String::new();
    let mut prev_space = true;
    for ch in note.chars() {
        if ch.is_control() || ch.is_whitespace() {
            if !prev_space {
                cleaned.push(' ');
                prev_space = true;
            }
        } else {
            cleaned.push(ch);
            prev_space = false;
        }
    }
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        return None;
    }
    let bounded: String = trimmed.chars().take(MAX_REACTION_NOTE_CHARS).collect();
    let bounded = bounded.trim_end();
    if bounded.is_empty() {
        None
    } else {
        Some(bounded.to_string())
    }
}

/// Velta patch (#852): maximum UTF-8 byte length of a single RFC 9078 reaction
/// token accepted by upstream [`Reaction::new`] (`emoji.len() < 30`).
pub const MAX_REACTION_WIRE_BYTES: usize = 29;

/// Velta patch (#852): non-breaking space (`U+00A0`, 2 UTF-8 bytes) used to join
/// `<emoji>` and `<note>` inside a single RFC 9078 reaction token so upstream
/// Delta Chat's `split_ascii_whitespace` keeps the whole chip intact.
pub const REACTION_NOTE_NBSP: char = '\\u{00A0}';

/// Velta patch (#852): encodes an emoji and optional short text note into a
/// single RFC 9078 reaction token of at most [`MAX_REACTION_WIRE_BYTES`] UTF-8
/// bytes. ASCII spaces in the sanitized note become `U+00A0`; text exceeding
/// the byte budget is truncated at a valid UTF-8 char boundary.
pub fn encode_reaction_with_note(emoji: &str, note: Option<&str>) -> String {
    let clean_note = note.and_then(sanitize_reaction_note);
    let Some(note_text) = clean_note else {
        return Reaction::new(emoji).as_str().to_string();
    };
    let base_raw = emoji.split(REACTION_NOTE_NBSP).next().unwrap_or(emoji);
    let base = Reaction::new(base_raw);
    if base.is_empty() {
        return String::new();
    }
    let sep_len = REACTION_NOTE_NBSP.len_utf8();
    let budget = MAX_REACTION_WIRE_BYTES.saturating_sub(base.as_str().len() + sep_len);
    if budget == 0 {
        return base.as_str().to_string();
    }
    let mut encoded = String::new();
    for ch in note_text.chars() {
        let out_ch = if ch == ' ' { REACTION_NOTE_NBSP } else { ch };
        let ch_len = out_ch.len_utf8();
        if encoded.len() + ch_len > budget {
            break;
        }
        encoded.push(out_ch);
    }
    let encoded = encoded.trim_end_matches(REACTION_NOTE_NBSP);
    if encoded.is_empty() {
        return base.as_str().to_string();
    }
    format!("{}{}{}", base.as_str(), REACTION_NOTE_NBSP, encoded)
}

/// Velta patch (#852): returns the stored reaction note for `(msg_id, contact_id)`, if any.
pub(crate) async fn get_msg_reaction_note(
    context: &Context,
    msg_id: MsgId,
    contact_id: ContactId,
) -> Result<Option<String>> {
    let note: Option<String> = context
        .sql
        .query_get_value(
            "SELECT note FROM velta_reaction_notes WHERE msg_id=? AND contact_id=?",
            (msg_id, contact_id),
        )
        .await?;
    Ok(note.and_then(|n| sanitize_reaction_note(&n)))
}

/// Structure representing all reactions to a particular message.
#[derive(Debug)]
pub struct Reactions {
    /// Unique reactions and their frequencies.
    pub frequencies: Vec<ReactionFrequency>,

    /// Map from a contact to its reaction to message.
    /// For channels subscribers, this map is empty or contains `ContactId::SELF` only.
    pub by_contact: BTreeMap<ContactId, Reaction>,

    /// Velta patch (#852): optional short text note per contact for this message.
    pub notes_by_contact: BTreeMap<ContactId, String>,
}
""",
    ),
    dict(
        id="#852 set_msg_id_reaction note support (reaction.rs)",
        file="core/src/reaction.rs",
        applied="INSERT INTO velta_reaction_notes (msg_id, contact_id, note)",
        anchor="""async fn set_msg_id_reaction(
    context: &Context,
    msg_id: MsgId,
    chat_id: ChatId,
    contact_id: ContactId,
    timestamp: i64,
    reaction: &Reaction,
) -> Result<()> {
    let mut chat = Chat::load_from_db(context, chat_id).await?;
    let old_reactions = get_msg_reactions(context, msg_id).await?;
    let old_self_reaction = old_reactions.by_contact.get(&ContactId::SELF);

    if matches!(chat.typ, Chattype::OutBroadcast | Chattype::InBroadcast)
        && !is_allowed_reaction(reaction)
    {
        info!(context, "Reaction {} filtered.", reaction.as_str());
        return Ok(());
    }

    if reaction.is_empty() {
        // Simply remove the record instead of setting it to empty string.
        context
            .sql
            .execute(
                "DELETE FROM reactions
                 WHERE msg_id = ?1
                 AND contact_id = ?2",
                (msg_id, contact_id),
            )
            .await?;
    } else {
        context
            .sql
            .execute(
                "INSERT INTO reactions (msg_id, contact_id, reaction)
                 VALUES (?1, ?2, ?3)
                 ON CONFLICT(msg_id, contact_id)
                 DO UPDATE SET reaction=excluded.reaction",
                (msg_id, contact_id, reaction.as_str()),
            )
            .await?;
        if chat
            .param
            .update_timestamp(Param::LastReactionTimestamp, timestamp)
        {
            chat.param
                .set_i64(Param::LastReactionMsgId, i64::from(msg_id.to_u32()));
            chat.param
                .set_i64(Param::LastReactionContactId, i64::from(contact_id.to_u32()));
            chat.update_param(context).await?;
        }
    }
""",
        where="replace",
        text="""async fn set_msg_id_reaction(
    context: &Context,
    msg_id: MsgId,
    chat_id: ChatId,
    contact_id: ContactId,
    timestamp: i64,
    reaction: &Reaction,
    note: Option<&str>,
) -> Result<()> {
    let mut chat = Chat::load_from_db(context, chat_id).await?;
    let old_reactions = get_msg_reactions(context, msg_id).await?;
    let old_self_reaction = old_reactions.by_contact.get(&ContactId::SELF);

    if matches!(chat.typ, Chattype::OutBroadcast | Chattype::InBroadcast)
        && !is_allowed_reaction(reaction)
    {
        info!(context, "Reaction {} filtered.", reaction.as_str());
        return Ok(());
    }

    let clean_note = if reaction.is_empty() {
        None
    } else {
        note.and_then(sanitize_reaction_note)
    };

    if reaction.is_empty() {
        // Simply remove the record instead of setting it to empty string.
        context
            .sql
            .execute(
                "DELETE FROM reactions
                 WHERE msg_id = ?1
                 AND contact_id = ?2",
                (msg_id, contact_id),
            )
            .await?;
        context
            .sql
            .execute(
                "DELETE FROM velta_reaction_notes
                 WHERE msg_id = ?1
                 AND contact_id = ?2",
                (msg_id, contact_id),
            )
            .await?;
    } else {
        context
            .sql
            .execute(
                "INSERT INTO reactions (msg_id, contact_id, reaction)
                 VALUES (?1, ?2, ?3)
                 ON CONFLICT(msg_id, contact_id)
                 DO UPDATE SET reaction=excluded.reaction",
                (msg_id, contact_id, reaction.as_str()),
            )
            .await?;
        if let Some(ref note_text) = clean_note {
            context
                .sql
                .execute(
                    "INSERT INTO velta_reaction_notes (msg_id, contact_id, note)
                     VALUES (?1, ?2, ?3)
                     ON CONFLICT(msg_id, contact_id)
                     DO UPDATE SET note=excluded.note",
                    (msg_id, contact_id, note_text),
                )
                .await?;
        } else {
            context
                .sql
                .execute(
                    "DELETE FROM velta_reaction_notes
                     WHERE msg_id = ?1
                     AND contact_id = ?2",
                    (msg_id, contact_id),
                )
                .await?;
        }
        if chat
            .param
            .update_timestamp(Param::LastReactionTimestamp, timestamp)
        {
            chat.param
                .set_i64(Param::LastReactionMsgId, i64::from(msg_id.to_u32()));
            chat.param
                .set_i64(Param::LastReactionContactId, i64::from(contact_id.to_u32()));
            chat.update_param(context).await?;
        }
    }
""",
    ),
    dict(
        id="#852 pending & send_reaction_with_note & set_msg_reaction_with_note (reaction.rs)",
        file="core/src/reaction.rs",
        applied="pub async fn send_reaction_with_note(",
        anchor="""/// Adds or updates a pending reaction to `pending_reactions` table.
async fn set_pending_reaction(
    context: &Context,
    rfc724_mid: &str,
    contact_id: ContactId,
    timestamp: i64,
    reaction: &Reaction,
) -> Result<()> {
    if reaction.is_empty() {
        context
            .sql
            .execute(
                "DELETE FROM pending_reactions
                 WHERE rfc724_mid = ?1
                 AND contact_id = ?2",
                (rfc724_mid, contact_id),
            )
            .await?;
    } else {
        context
            .sql
            .execute(
                "INSERT INTO pending_reactions (rfc724_mid, contact_id, reaction, timestamp)
                 VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(rfc724_mid, contact_id)
                 DO UPDATE SET reaction=excluded.reaction, timestamp=excluded.timestamp",
                (rfc724_mid, contact_id, reaction.as_str(), timestamp),
            )
            .await?;
    }
    Ok(())
}

/// Sends a reaction to message `msg_id`, overriding previously sent reactions.
///
/// `reaction` is a string consisting of a single emoji. Use
/// empty string to retract a reaction.
pub async fn send_reaction(context: &Context, msg_id: MsgId, reaction: &str) -> Result<MsgId> {
    let reaction = Reaction::new(reaction);
    let msg = Message::load_from_db(context, msg_id).await?;
    let chat_id = msg.chat_id;
    let chat = Chat::load_from_db(context, chat_id).await?;

    if matches!(chat.typ, Chattype::OutBroadcast | Chattype::InBroadcast)
        && !is_allowed_reaction(&reaction)
    {
        bail!("Reaction not allowed: {}", reaction.as_str());
    }

    let mut reaction_msg = Message::new_text(reaction.as_str().to_string());
    reaction_msg.set_reaction();
    reaction_msg.in_reply_to = Some(msg.rfc724_mid);
    reaction_msg.hidden = true;

    // Send message first.
    let reaction_msg_id = send_msg(context, chat_id, &mut reaction_msg).await?;

    // Only set reaction if we successfully sent the message.
    set_msg_id_reaction(
        context,
        msg_id,
        msg.chat_id,
        ContactId::SELF,
        reaction_msg.timestamp_sort,
        &reaction,
    )
    .await?;
    Ok(reaction_msg_id)
}

/// Updates reaction of `contact_id` on the message with `in_reply_to`
/// Message-ID. If no such message is found in the database, reaction
/// is ignored.
///
/// `reaction` is string representing the emoji. It can be empty
/// if contact wants to remove the reaction.
///
/// Delegates to [`set_msg_reaction_if_present`],
/// and if message is not present, fallbacks to [`set_pending_reaction`].
pub(crate) async fn set_msg_reaction(
    context: &Context,
    in_reply_to: &str,
    chat_id: ChatId,
    contact_id: ContactId,
    timestamp: i64,
    reaction: Reaction,
    is_incoming_fresh: bool,
) -> Result<()> {
    if !set_msg_reaction_if_present(
        context,
        in_reply_to,
        chat_id,
        contact_id,
        timestamp,
        &reaction,
        is_incoming_fresh,
    )
    .await?
    {
        info!(
            context,
            "Can't assign reaction to unknown message with Message-ID {}; inserting into pending table.",
            in_reply_to
        );
        let rfc724_mid = in_reply_to.trim_start_matches('<').trim_end_matches('>');
        set_pending_reaction(context, rfc724_mid, contact_id, timestamp, &reaction).await?
    }
    Ok(())
}

/// Similar to [`set_msg_reaction`],
/// but does not create a row in `pending_messages` if message is not present.
///
/// Returns `Ok(true)` if message was present and `Ok(false)` if not.
pub(crate) async fn set_msg_reaction_if_present(
    context: &Context,
    in_reply_to: &str,
    chat_id: ChatId,
    contact_id: ContactId,
    timestamp: i64,
    reaction: &Reaction,
    is_incoming_fresh: bool,
) -> Result<bool> {
    if let Some(msg_id) = rfc724_mid_exists(context, in_reply_to).await? {
        set_msg_id_reaction(context, msg_id, chat_id, contact_id, timestamp, reaction).await?;

        if is_incoming_fresh
            && !reaction.is_empty()
            && msg_id.get_state(context).await?.is_outgoing()
        {
            context.emit_event(EventType::IncomingReaction {
                chat_id,
                contact_id,
                msg_id,
                reaction: reaction.clone(),
            });
        }
        return Ok(true);
    }
    Ok(false)
}
""",
        where="replace",
        text="""/// Adds or updates a pending reaction to `pending_reactions` table.
async fn set_pending_reaction(
    context: &Context,
    rfc724_mid: &str,
    contact_id: ContactId,
    timestamp: i64,
    reaction: &Reaction,
    note: Option<&str>,
) -> Result<()> {
    let clean_note = if reaction.is_empty() {
        None
    } else {
        note.and_then(sanitize_reaction_note)
    };
    if reaction.is_empty() {
        context
            .sql
            .execute(
                "DELETE FROM pending_reactions
                 WHERE rfc724_mid = ?1
                 AND contact_id = ?2",
                (rfc724_mid, contact_id),
            )
            .await?;
        context
            .sql
            .execute(
                "DELETE FROM velta_pending_reaction_notes
                 WHERE rfc724_mid = ?1
                 AND contact_id = ?2",
                (rfc724_mid, contact_id),
            )
            .await?;
    } else {
        context
            .sql
            .execute(
                "INSERT INTO pending_reactions (rfc724_mid, contact_id, reaction, timestamp)
                 VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(rfc724_mid, contact_id)
                 DO UPDATE SET reaction=excluded.reaction, timestamp=excluded.timestamp",
                (rfc724_mid, contact_id, reaction.as_str(), timestamp),
            )
            .await?;
        if let Some(ref note_text) = clean_note {
            context
                .sql
                .execute(
                    "INSERT INTO velta_pending_reaction_notes (rfc724_mid, contact_id, note)
                     VALUES (?1, ?2, ?3)
                     ON CONFLICT(rfc724_mid, contact_id)
                     DO UPDATE SET note=excluded.note",
                    (rfc724_mid, contact_id, note_text),
                )
                .await?;
        } else {
            context
                .sql
                .execute(
                    "DELETE FROM velta_pending_reaction_notes
                     WHERE rfc724_mid = ?1
                     AND contact_id = ?2",
                    (rfc724_mid, contact_id),
                )
                .await?;
        }
    }
    Ok(())
}

/// Sends a reaction to message `msg_id`, overriding previously sent reactions.
///
/// `reaction` is a string consisting of a single emoji. Use
/// empty string to retract a reaction.
pub async fn send_reaction(context: &Context, msg_id: MsgId, reaction: &str) -> Result<MsgId> {
    send_reaction_with_note(context, msg_id, reaction, None).await
}

/// Velta patch (#852): sends an emoji reaction with an optional short text note.
///
/// Encodes `<emoji>\\u{00A0}<note>` into a single hidden RFC 9078 reaction token
/// of at most [`MAX_REACTION_WIRE_BYTES`] (29) UTF-8 bytes so stock Delta Chat
/// and Velta both render the note directly inside the reaction chip with zero
/// chat-history clutter. Broadcast channels only permit standard emojis, so
/// notes are stripped there.
pub async fn send_reaction_with_note(
    context: &Context,
    msg_id: MsgId,
    reaction: &str,
    note: Option<&str>,
) -> Result<MsgId> {
    let msg = Message::load_from_db(context, msg_id).await?;
    let chat_id = msg.chat_id;
    let chat = Chat::load_from_db(context, chat_id).await?;
    let is_broadcast = matches!(chat.typ, Chattype::OutBroadcast | Chattype::InBroadcast);

    let reaction = if is_broadcast {
        let base = reaction
            .split(REACTION_NOTE_NBSP)
            .next()
            .unwrap_or(reaction);
        let rx = Reaction::new(base);
        if !is_allowed_reaction(&rx) {
            bail!("Reaction not allowed: {}", rx.as_str());
        }
        rx
    } else {
        let encoded = encode_reaction_with_note(reaction, note);
        Reaction::new(&encoded)
    };

    let mut reaction_msg = Message::new_text(reaction.as_str().to_string());
    reaction_msg.set_reaction();
    reaction_msg.in_reply_to = Some(msg.rfc724_mid);
    reaction_msg.hidden = true;

    // Send message first.
    let reaction_msg_id = send_msg(context, chat_id, &mut reaction_msg).await?;

    // Only set reaction if we successfully sent the message.
    set_msg_id_reaction(
        context,
        msg_id,
        msg.chat_id,
        ContactId::SELF,
        reaction_msg.timestamp_sort,
        &reaction,
        None,
    )
    .await?;
    Ok(reaction_msg_id)
}

/// Updates reaction of `contact_id` on the message with `in_reply_to`
/// Message-ID. If no such message is found in the database, reaction
/// is ignored.
///
/// `reaction` is string representing the emoji. It can be empty
/// if contact wants to remove the reaction.
///
/// Delegates to [`set_msg_reaction_if_present`],
/// and if message is not present, fallbacks to [`set_pending_reaction`].
#[allow(dead_code)]
pub(crate) async fn set_msg_reaction(
    context: &Context,
    in_reply_to: &str,
    chat_id: ChatId,
    contact_id: ContactId,
    timestamp: i64,
    reaction: Reaction,
    is_incoming_fresh: bool,
) -> Result<()> {
    set_msg_reaction_with_note(
        context,
        in_reply_to,
        chat_id,
        contact_id,
        timestamp,
        reaction,
        None,
        is_incoming_fresh,
    )
    .await
}

/// Velta patch (#852): like [`set_msg_reaction`] with an optional short text note.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn set_msg_reaction_with_note(
    context: &Context,
    in_reply_to: &str,
    chat_id: ChatId,
    contact_id: ContactId,
    timestamp: i64,
    reaction: Reaction,
    note: Option<&str>,
    is_incoming_fresh: bool,
) -> Result<()> {
    if !set_msg_reaction_if_present(
        context,
        in_reply_to,
        chat_id,
        contact_id,
        timestamp,
        &reaction,
        note,
        is_incoming_fresh,
    )
    .await?
    {
        info!(
            context,
            "Can't assign reaction to unknown message with Message-ID {}; inserting into pending table.",
            in_reply_to
        );
        let rfc724_mid = in_reply_to.trim_start_matches('<').trim_end_matches('>');
        set_pending_reaction(context, rfc724_mid, contact_id, timestamp, &reaction, note).await?
    }
    Ok(())
}

/// Similar to [`set_msg_reaction`],
/// but does not create a row in `pending_messages` if message is not present.
///
/// Returns `Ok(true)` if message was present and `Ok(false)` if not.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn set_msg_reaction_if_present(
    context: &Context,
    in_reply_to: &str,
    chat_id: ChatId,
    contact_id: ContactId,
    timestamp: i64,
    reaction: &Reaction,
    note: Option<&str>,
    is_incoming_fresh: bool,
) -> Result<bool> {
    if let Some(msg_id) = rfc724_mid_exists(context, in_reply_to).await? {
        let clean_note = if reaction.is_empty() {
            None
        } else {
            note.and_then(sanitize_reaction_note)
        };
        set_msg_id_reaction(
            context,
            msg_id,
            chat_id,
            contact_id,
            timestamp,
            reaction,
            clean_note.as_deref(),
        )
        .await?;

        if is_incoming_fresh
            && !reaction.is_empty()
            && msg_id.get_state(context).await?.is_outgoing()
        {
            context.emit_event(EventType::IncomingReaction {
                chat_id,
                contact_id,
                msg_id,
                reaction: reaction.clone(),
                note: clean_note,
            });
        }
        return Ok(true);
    }
    Ok(false)
}
""",
    ),
    dict(
        id="#852 apply_pending_reactions notes (reaction.rs)",
        file="core/src/reaction.rs",
        applied="SELECT contact_id, note FROM velta_pending_reaction_notes WHERE rfc724_mid=?",
        anchor="""    if pending_reactions.is_empty() {
        return Ok(());
    }

    info!(
        context,
        "Applying {} pending reactions to {}.",
        pending_reactions.len(),
        rfc724_mid
    );

    for (contact_id, (reaction, timestamp)) in pending_reactions {
        // We know whether the reaction message is incoming,
        // but it is unclear whether it's still fresh (i.e. unnoticed by the user).
        // To be safe, always count it as fresh, to notify the user rather once too often than once too few.
        // This is only relevant in edge cases, anyway.
        let is_incoming_fresh = contact_id != ContactId::SELF;
        if !set_msg_reaction_if_present(
            context,
            rfc724_mid,
            chat_id,
            contact_id,
            timestamp,
            &reaction,
            is_incoming_fresh,
        )
        .await?
        {
            bail!("Message {rfc724_mid} is not present, can't apply pending reactions");
        }
    }

    // Note: race condition can't happen here,
    // as at this point the message is already added to the DB,
    // so no new pending reactions with this rfc724_mid will be added in meantime.
    // (Assuming this function is used after receiving the message.)
    context
        .sql
        .execute(
            "DELETE FROM pending_reactions WHERE rfc724_mid=?",
            (rfc724_mid,),
        )
        .await?;
""",
        where="replace",
        text="""    if pending_reactions.is_empty() {
        return Ok(());
    }

    let pending_notes: BTreeMap<ContactId, String> = context
        .sql
        .query_map_collect(
            "SELECT contact_id, note FROM velta_pending_reaction_notes WHERE rfc724_mid=?",
            (rfc724_mid,),
            |row| Ok((row.get::<_, ContactId>(0)?, row.get::<_, String>(1)?)),
        )
        .await?;

    info!(
        context,
        "Applying {} pending reactions to {}.",
        pending_reactions.len(),
        rfc724_mid
    );

    for (contact_id, (reaction, timestamp)) in pending_reactions {
        // We know whether the reaction message is incoming,
        // but it is unclear whether it's still fresh (i.e. unnoticed by the user).
        // To be safe, always count it as fresh, to notify the user rather once too often than once too few.
        // This is only relevant in edge cases, anyway.
        let is_incoming_fresh = contact_id != ContactId::SELF;
        let note = pending_notes.get(&contact_id).map(|s| s.as_str());
        if !set_msg_reaction_if_present(
            context,
            rfc724_mid,
            chat_id,
            contact_id,
            timestamp,
            &reaction,
            note,
            is_incoming_fresh,
        )
        .await?
        {
            bail!("Message {rfc724_mid} is not present, can't apply pending reactions");
        }
    }

    // Note: race condition can't happen here,
    // as at this point the message is already added to the DB,
    // so no new pending reactions with this rfc724_mid will be added in meantime.
    // (Assuming this function is used after receiving the message.)
    context
        .sql
        .execute(
            "DELETE FROM pending_reactions WHERE rfc724_mid=?",
            (rfc724_mid,),
        )
        .await?;
    context
        .sql
        .execute(
            "DELETE FROM velta_pending_reaction_notes WHERE rfc724_mid=?",
            (rfc724_mid,),
        )
        .await?;
""",
    ),
    dict(
        id="#852 get_msg_reactions loads notes_by_contact (reaction.rs)",
        file="core/src/reaction.rs",
        applied="SELECT contact_id, note FROM velta_reaction_notes WHERE msg_id=?",
        anchor="""    Ok(Reactions {
        frequencies,
        by_contact,
    })
""",
        where="replace",
        text="""    let mut notes_by_contact: BTreeMap<ContactId, String> = context
        .sql
        .query_map_collect(
            "SELECT contact_id, note FROM velta_reaction_notes WHERE msg_id=?",
            (msg_id,),
            |row| Ok((row.get::<_, ContactId>(0)?, row.get::<_, String>(1)?)),
        )
        .await?;
    notes_by_contact.retain(|contact, note| {
        by_contact.contains_key(contact) && sanitize_reaction_note(note).is_some()
    });

    Ok(Reactions {
        frequencies,
        by_contact,
        notes_by_contact,
    })
""",
    ),
    dict(
        id="#852 expect_incoming_reaction_event note pattern (reaction.rs)",
        file="core/src/reaction.rs",
        applied="note: _,\n            } => {",
        anchor="""            EventType::IncomingReaction {
                chat_id,
                msg_id,
                contact_id,
                reaction,
            } => {
""",
        where="replace",
        text="""            EventType::IncomingReaction {
                chat_id,
                msg_id,
                contact_id,
                reaction,
                note: _,
            } => {
""",
    ),
    dict(
        id="#852 reaction note unit tests (reaction.rs)",
        file="core/src/reaction.rs",
        applied="async fn test_reaction_note_mime_roundtrip_and_clear()",
        anchor="""        // MDN request was ignored, but reaction was not.
        let reactions = get_msg_reactions(bob, bob_msg.id).await?;
        assert_eq!(reactions.by_contact.len(), 1);
        assert_eq!(reactions.frequencies.len(), 1);
        assert_eq!(reactions.frequencies[0].reaction.as_str(), "👀");
        assert_eq!(reactions.frequencies[0].count, 1);

        Ok(())
    }
}
""",
        where="replace",
        text="""        // MDN request was ignored, but reaction was not.
        let reactions = get_msg_reactions(bob, bob_msg.id).await?;
        assert_eq!(reactions.by_contact.len(), 1);
        assert_eq!(reactions.frequencies.len(), 1);
        assert_eq!(reactions.frequencies[0].reaction.as_str(), "👀");
        assert_eq!(reactions.frequencies[0].count, 1);

        Ok(())
    }

    #[test]
    fn test_reaction_note_sanitize_bounds() {
        assert_eq!(sanitize_reaction_note(""), None);
        assert_eq!(sanitize_reaction_note("   \\r\\n\\t  "), None);
        assert_eq!(
            sanitize_reaction_note("  hello\\n\\tworld\\x07!  "),
            Some("hello world !".to_string())
        );
        let long = "a".repeat(MAX_REACTION_NOTE_CHARS + 50);
        let cleaned = sanitize_reaction_note(&long).unwrap();
        assert_eq!(cleaned.chars().count(), MAX_REACTION_NOTE_CHARS);
    }

    #[test]
    fn test_encode_reaction_with_note_rfc9078() {
        // ASCII note with spaces -> U+00A0, fits within 29 UTF-8 bytes
        let en = encode_reaction_with_note("👍", Some("  love   it  "));
        assert_eq!(en, "👍\\u{00A0}love\\u{00A0}it");
        assert!(en.len() <= MAX_REACTION_WIRE_BYTES);
        assert_eq!(Reaction::new(&en).as_str(), en);

        // Cyrillic note (2 bytes per char): 4 + 2 + 22 = 28 bytes <= 29
        let ru = encode_reaction_with_note("🔥", Some("супер круто"));
        assert_eq!(ru, "🔥\\u{00A0}супер\\u{00A0}круто");
        assert_eq!(ru.len(), 28);
        assert_eq!(Reaction::new(&ru).as_str(), ru);

        // Truncates cleanly at a UTF-8 char boundary when over 29 bytes
        let ru_long = encode_reaction_with_note("🔥", Some("абвгдежзийклмноп"));
        assert_eq!(ru_long, "🔥\\u{00A0}абвгдежзийк");
        assert_eq!(ru_long.len(), 28);
        assert_eq!(Reaction::new(&ru_long).as_str(), ru_long);

        // Trailing NBSP after truncation is trimmed
        let trailing = encode_reaction_with_note("👍", Some("abcdefghijklmnopqrstuv wx"));
        assert!(!trailing.ends_with(REACTION_NOTE_NBSP));
        assert!(trailing.len() <= MAX_REACTION_WIRE_BYTES);
        assert_eq!(Reaction::new(&trailing).as_str(), trailing);

        // Empty reaction stays empty
        assert_eq!(encode_reaction_with_note("", Some("ignored")), "");

        // No note passes through Reaction::new unchanged
        assert_eq!(encode_reaction_with_note("🚀", None), "🚀");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_reaction_note_mime_roundtrip_and_clear() -> Result<()> {
        let mut tcm = TestContextManager::new();
        let alice = &tcm.alice().await;
        let bob = &tcm.bob().await;

        let alice_chat = alice.create_chat(bob).await;
        let sent_msg = alice.send_text(alice_chat.id, "Hello Bob").await;
        let bob_msg = bob.recv_msg(&sent_msg).await;
        bob_msg.chat_id.accept(bob).await?;

        // 1. Plain reaction omits Chat-Reaction-Note header (upstream-compatible).
        send_reaction(bob, bob_msg.id, "👍").await?;
        let plain_sent = bob.pop_sent_msg().await;
        let plain_mime =
            crate::mimeparser::MimeMessage::from_bytes(alice, plain_sent.payload().as_bytes())
                .await?;
        assert!(
            plain_mime
                .get_header(crate::headerdef::HeaderDef::ChatReactionNote)
                .is_none(),
            "plain reaction must not emit Chat-Reaction-Note header"
        );
        assert!(plain_mime.reaction_note.is_none());
        receive_imf(alice, plain_sent.payload().as_bytes(), false).await?;
        let ev1 = alice
            .evtracker
            .get_matching(|evt| matches!(evt, EventType::IncomingReaction { .. }))
            .await;
        assert!(matches!(
            ev1,
            EventType::IncomingReaction { note: None, .. }
        ));
        let r = get_msg_reactions(alice, sent_msg.sender_msg_id).await?;
        assert!(r.notes_by_contact.is_empty());

        // 2. New reaction note encodes <emoji>\\u{00A0}<note> into a single
        //    <= 29-byte hidden RFC 9078 reaction without custom headers or
        //    visible chat messages, so every Delta Chat client shows the note
        //    inside the reaction chip.
        let msgs_before = crate::chat::get_chat_msgs(alice, alice_chat.id)
            .await?
            .len();
        send_reaction_with_note(bob, bob_msg.id, "🔥", Some("  Love   this!\\nSo clean  ")).await?;
        let rx_sent = bob.pop_sent_msg().await;
        assert!(
            bob.pop_sent_msg_opt().await.is_none(),
            "note send must produce only a single hidden RFC 9078 reaction"
        );
        let rx_mime =
            crate::mimeparser::MimeMessage::from_bytes(alice, rx_sent.payload().as_bytes()).await?;
        assert!(rx_mime.parts.iter().any(|part| part.is_reaction));
        assert!(rx_mime.reaction_note.is_none());
        assert!(
            rx_mime
                .get_header(crate::headerdef::HeaderDef::ChatReactionNote)
                .is_none(),
            "new sends must not emit Chat-Reaction-Note header"
        );

        receive_imf(alice, rx_sent.payload().as_bytes(), false).await?;
        let expected_chip = "🔥\\u{00A0}Love\\u{00A0}this!\\u{00A0}So\\u{00A0}clean";
        let ev = alice
            .evtracker
            .get_matching(|evt| matches!(evt, EventType::IncomingReaction { .. }))
            .await;
        match ev {
            EventType::IncomingReaction { reaction, note, .. } => {
                assert_eq!(reaction.as_str(), expected_chip);
                assert_eq!(note, None);
            }
            _ => panic!("expected IncomingReaction"),
        }

        let bob_contact_id = alice.add_or_lookup_contact_id(bob).await;
        let alice_r = get_msg_reactions(alice, sent_msg.sender_msg_id).await?;
        assert_eq!(
            alice_r.by_contact.get(&bob_contact_id).map(|x| x.as_str()),
            Some(expected_chip)
        );
        assert!(alice_r.notes_by_contact.is_empty());
        assert_eq!(
            crate::chat::get_chat_msgs(alice, alice_chat.id)
                .await?
                .len(),
            msgs_before,
            "reaction note must not add a visible chat message"
        );

        // 2b. Cyrillic note roundtrip replaces previous chip cleanly.
        send_reaction_with_note(bob, bob_msg.id, "👍", Some("супер круто")).await?;
        let ru_sent = bob.pop_sent_msg().await;
        assert!(bob.pop_sent_msg_opt().await.is_none());
        receive_imf(alice, ru_sent.payload().as_bytes(), false).await?;
        let alice_ru = get_msg_reactions(alice, sent_msg.sender_msg_id).await?;
        assert_eq!(
            alice_ru.by_contact.get(&bob_contact_id).map(|x| x.as_str()),
            Some("👍\\u{00A0}супер\\u{00A0}круто")
        );

        // 3. Legacy Chat-Reaction-Note headers from older Velta builds are still
        //    accepted and shown on the reaction chip (backward compat).
        let orig = Message::load_from_db(bob, bob_msg.id).await?;
        let mut legacy_rx = Message::new_text("🚀".to_string());
        legacy_rx.set_reaction();
        legacy_rx
            .param
            .set(Param::VeltaReactionNote, "Legacy chip note");
        legacy_rx.in_reply_to = Some(orig.rfc724_mid.clone());
        legacy_rx.hidden = true;
        send_msg(bob, bob_msg.chat_id, &mut legacy_rx).await?;
        let legacy_sent = bob.pop_sent_msg().await;
        receive_imf(alice, legacy_sent.payload().as_bytes(), false).await?;
        let alice_rl = get_msg_reactions(alice, sent_msg.sender_msg_id).await?;
        assert_eq!(
            alice_rl
                .notes_by_contact
                .get(&bob_contact_id)
                .map(String::as_str),
            Some("Legacy chip note")
        );

        // 4. Retracting reaction clears reaction and sends no note message.
        send_reaction_with_note(bob, bob_msg.id, "", Some("ignored")).await?;
        let retract = bob.pop_sent_msg().await;
        assert!(
            bob.pop_sent_msg_opt().await.is_none(),
            "retract must not send a note text message"
        );
        receive_imf(alice, retract.payload().as_bytes(), false).await?;
        let alice_r3 = get_msg_reactions(alice, sent_msg.sender_msg_id).await?;
        assert!(alice_r3.is_empty());
        assert!(alice_r3.notes_by_contact.is_empty());

        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_reaction_note_pending_out_of_order() -> Result<()> {
        let mut tcm = TestContextManager::new();
        let alice = &tcm.alice().await;
        let bob = &tcm.bob().await;

        let alice_chat = alice.create_chat(bob).await;
        let sent_msg = alice.send_text(alice_chat.id, "Hello out of order").await;

        // Legacy header-only note arrives before the target message and is
        // buffered in the pending table until the message lands. New-format
        // notes are normal messages and do not depend on this table.
        let orig = Message::load_from_db(alice, sent_msg.sender_msg_id).await?;
        let mut legacy_rx = Message::new_text("👏".to_string());
        legacy_rx.set_reaction();
        legacy_rx.param.set(Param::VeltaReactionNote, "First!");
        legacy_rx.in_reply_to = Some(orig.rfc724_mid.clone());
        legacy_rx.hidden = true;
        send_msg(alice, alice_chat.id, &mut legacy_rx).await?;
        let alice_reaction = alice.pop_sent_msg().await;

        // Bob receives Alice's reaction first (stored as pending), then Alice's message.
        bob.recv_msg_trash(&alice_reaction).await;
        let bob_msg = bob.recv_msg(&sent_msg).await;

        let bob_r = get_msg_reactions(bob, bob_msg.id).await?;
        let alice_id = bob.add_or_lookup_contact_id(alice).await;
        assert_eq!(
            bob_r.by_contact.get(&alice_id).map(|x| x.as_str()),
            Some("👏")
        );
        assert_eq!(
            bob_r.notes_by_contact.get(&alice_id).map(String::as_str),
            Some("First!")
        );
        Ok(())
    }

    /// Velta patch (#852): loading reactions must not wait for the write
    /// connection, otherwise any long write stalls loading messages.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn test_velta_reaction_note_reads_not_blocked_by_writer() -> Result<()> {
        let alice = TestContext::new_alice().await;
        let chat = alice.get_self_chat().await;
        let msg_id = alice.send_text(chat.id, "Hello").await.sender_msg_id;
        set_msg_id_reaction(
            &alice,
            msg_id,
            chat.id,
            ContactId::SELF,
            crate::tools::time(),
            &Reaction::new("👍"),
            Some("Nice"),
        )
        .await?;

        let (locked_tx, locked_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
        let writer = {
            let ctx = alice.ctx.clone();
            tokio::spawn(async move {
                ctx.sql
                    .call_write(move |_conn| {
                        locked_tx.send(()).ok();
                        release_rx.recv().ok();
                        Ok(())
                    })
                    .await
            })
        };
        locked_rx.await?;

        let reads = tokio::time::timeout(Duration::from_secs(5), async {
            let reactions = get_msg_reactions(&alice, msg_id).await?;
            let note = get_msg_reaction_note(&alice, msg_id, ContactId::SELF).await?;
            anyhow::Ok((reactions, note))
        })
        .await;
        release_tx.send(())?;
        writer.await??;

        let (reactions, note) = reads.expect("reading reactions waited for the writer")?;
        assert_eq!(
            reactions
                .notes_by_contact
                .get(&ContactId::SELF)
                .map(String::as_str),
            Some("Nice")
        );
        assert_eq!(note.as_deref(), Some("Nice"));
        Ok(())
    }

    /// Velta patch (#852): a database from before reaction notes gets both
    /// tables when it is opened or imported, without a dbversion step.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_velta_reaction_note_tables_created_by_migrations() -> Result<()> {
        let alice = TestContext::new_alice().await;
        let chat = alice.get_self_chat().await;
        let msg_id = alice.send_text(chat.id, "Hello").await.sender_msg_id;
        let dbversion = alice.sql.get_raw_config_int("dbversion").await?;

        for table in ["velta_reaction_notes", "velta_pending_reaction_notes"] {
            alice
                .sql
                .execute(&format!("DROP TABLE IF EXISTS {table}"), ())
                .await?;
        }
        alice.sql.run_migrations(&alice).await?;
        for table in ["velta_reaction_notes", "velta_pending_reaction_notes"] {
            assert!(alice.sql.table_exists(table).await?, "{table} is missing");
        }
        assert_eq!(alice.sql.get_raw_config_int("dbversion").await?, dbversion);

        // Running them again keeps existing notes.
        set_msg_id_reaction(
            &alice,
            msg_id,
            chat.id,
            ContactId::SELF,
            crate::tools::time(),
            &Reaction::new("👍"),
            Some("Nice"),
        )
        .await?;
        alice.sql.run_migrations(&alice).await?;
        assert_eq!(
            get_msg_reaction_note(&alice, msg_id, ContactId::SELF)
                .await?
                .as_deref(),
            Some("Nice")
        );
        Ok(())
    }

    /// Velta patch (#852): counts stored notes of `msg_id`.
    async fn count_velta_reaction_notes(context: &Context, msg_id: MsgId) -> Result<i64> {
        let count: Option<i64> = context
            .sql
            .query_get_value(
                "SELECT COUNT(*) FROM velta_reaction_notes WHERE msg_id=?",
                (msg_id,),
            )
            .await?;
        Ok(count.unwrap_or_default())
    }

    /// Velta patch (#852): deleting a message removes its reaction notes.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_velta_reaction_notes_removed_on_message_delete() -> Result<()> {
        let alice = TestContext::new_alice().await;
        let chat = alice.get_self_chat().await;
        let msg_id = alice.send_text(chat.id, "Hello").await.sender_msg_id;
        set_msg_id_reaction(
            &alice,
            msg_id,
            chat.id,
            ContactId::SELF,
            crate::tools::time(),
            &Reaction::new("👍"),
            Some("Nice"),
        )
        .await?;
        assert_eq!(count_velta_reaction_notes(&alice, msg_id).await?, 1);

        delete_msgs(&alice, &[msg_id]).await?;
        assert_eq!(count_velta_reaction_notes(&alice, msg_id).await?, 0);
        Ok(())
    }

    /// Velta patch (#852): an expired disappearing message removes its reaction notes.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_velta_reaction_notes_removed_on_message_expiry() -> Result<()> {
        let alice = TestContext::new_alice().await;
        let chat = alice.get_self_chat().await;
        chat.id
            .set_ephemeral_timer(
                &alice,
                crate::ephemeral::Timer::Enabled {
                    duration: std::num::NonZeroU32::new(60).unwrap(),
                },
            )
            .await?;
        let msg_id = alice.send_text(chat.id, "Hello").await.sender_msg_id;
        set_msg_id_reaction(
            &alice,
            msg_id,
            chat.id,
            ContactId::SELF,
            crate::tools::time(),
            &Reaction::new("👍"),
            Some("Nice"),
        )
        .await?;
        assert_eq!(count_velta_reaction_notes(&alice, msg_id).await?, 1);

        SystemTime::shift(Duration::from_secs(61));
        crate::ephemeral::delete_expired_messages(&alice, crate::tools::time()).await?;
        let chat_id: Option<ChatId> = alice
            .sql
            .query_get_value("SELECT chat_id FROM msgs WHERE id=?", (msg_id,))
            .await?;
        assert!(chat_id.is_none_or(|c| c == ChatId::TRASH));
        assert_eq!(count_velta_reaction_notes(&alice, msg_id).await?, 0);
        Ok(())
    }

    /// Velta patch (#852): deleting a contact removes its reaction notes.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_velta_reaction_notes_removed_on_contact_delete() -> Result<()> {
        let mut tcm = TestContextManager::new();
        let alice = tcm.alice().await;
        let bob = tcm.bob().await;
        let chat_id = alice.create_chat_id(&bob).await;
        let msg_id = alice.send_text(chat_id, "Hello").await.sender_msg_id;
        let bob_id = alice.add_or_lookup_contact_id(&bob).await;
        set_msg_id_reaction(
            &alice,
            msg_id,
            chat_id,
            bob_id,
            crate::tools::time(),
            &Reaction::new("👍"),
            Some("Nice"),
        )
        .await?;
        assert_eq!(count_velta_reaction_notes(&alice, msg_id).await?, 1);

        // Removing the contact row, as `Contact::delete` does once the
        // contact is not in any chat.
        alice
            .sql
            .execute("DELETE FROM contacts WHERE id=?", (bob_id,))
            .await?;
        let notes = count_velta_reaction_notes(&alice, msg_id).await?;
        // Put the contact row back so the test context can print its chats.
        alice
            .sql
            .execute(
                "INSERT INTO contacts (id, name, addr) VALUES (?, 'Bob', 'bob@example.net')",
                (bob_id,),
            )
            .await?;
        assert_eq!(notes, 0);
        Ok(())
    }

    /// Velta patch (#852): the 90-day pending-reaction cleanup removes
    /// pending notes whose pending reaction is gone.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_velta_pending_reaction_notes_removed_by_cleanup() -> Result<()> {
        let alice = TestContext::new_alice().await;
        let now = crate::tools::time();
        for (mid, timestamp) in [
            ("old@example.org", now - 60 * 60 * 24 * 91),
            ("recent@example.org", now),
        ] {
            alice
                .sql
                .execute(
                    "INSERT INTO pending_reactions (rfc724_mid, contact_id, reaction, timestamp)
                     VALUES (?, ?, '👍', ?)",
                    (mid, ContactId::SELF, timestamp),
                )
                .await?;
            alice
                .sql
                .execute(
                    "INSERT INTO velta_pending_reaction_notes (rfc724_mid, contact_id, note)
                     VALUES (?, ?, 'Nice')",
                    (mid, ContactId::SELF),
                )
                .await?;
        }
        // A note left behind by an earlier cleanup.
        alice
            .sql
            .execute(
                "INSERT INTO velta_pending_reaction_notes (rfc724_mid, contact_id, note)
                 VALUES ('orphan@example.org', ?, 'Gone')",
                (ContactId::SELF,),
            )
            .await?;

        housekeeping(&alice).await?;

        let mids: Vec<String> = alice
            .sql
            .query_map_collect(
                "SELECT rfc724_mid FROM velta_pending_reaction_notes ORDER BY rfc724_mid",
                (),
                |row| Ok(row.get::<_, String>(0)?),
            )
            .await?;
        assert_eq!(mids, vec!["recent@example.org".to_string()]);
        Ok(())
    }

    /// Velta patch (#852): migrating note tables created without foreign keys
    /// keeps valid notes and drops notes of deleted messages and contacts.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_velta_reaction_note_fk_migration() -> Result<()> {
        let alice = TestContext::new_alice().await;
        let chat = alice.get_self_chat().await;
        let kept_id = alice.send_text(chat.id, "Keep").await.sender_msg_id;
        let trashed_id = alice.send_text(chat.id, "Delete").await.sender_msg_id;

        for table in ["velta_reaction_notes", "velta_pending_reaction_notes"] {
            alice
                .sql
                .execute(&format!("DROP TABLE IF EXISTS {table}"), ())
                .await?;
        }
        alice
            .sql
            .execute(
                "CREATE TABLE velta_reaction_notes (
                    msg_id INTEGER NOT NULL,
                    contact_id INTEGER NOT NULL,
                    note TEXT NOT NULL,
                    PRIMARY KEY (msg_id, contact_id)
                )",
                (),
            )
            .await?;
        alice
            .sql
            .execute(
                "CREATE TABLE velta_pending_reaction_notes (
                    rfc724_mid TEXT NOT NULL,
                    contact_id INTEGER NOT NULL,
                    note TEXT NOT NULL,
                    PRIMARY KEY (rfc724_mid, contact_id)
                )",
                (),
            )
            .await?;
        delete_msgs(&alice, &[trashed_id]).await?;
        for (msg_id, contact_id, note) in [
            (kept_id.to_u32(), ContactId::SELF.to_u32(), "Kept"),
            (trashed_id.to_u32(), ContactId::SELF.to_u32(), "Trashed"),
            (999_999, ContactId::SELF.to_u32(), "No message"),
            (kept_id.to_u32(), 999_999, "No contact"),
        ] {
            alice
                .sql
                .execute(
                    "INSERT INTO velta_reaction_notes (msg_id, contact_id, note) VALUES (?, ?, ?)",
                    (msg_id, contact_id, note),
                )
                .await?;
        }
        alice
            .sql
            .execute(
                "INSERT INTO pending_reactions (rfc724_mid, contact_id, reaction, timestamp)
                 VALUES ('pending@example.org', ?, '👍', ?)",
                (ContactId::SELF, crate::tools::time()),
            )
            .await?;
        for (mid, note) in [
            ("pending@example.org", "Pending"),
            ("gone@example.org", "Gone"),
        ] {
            alice
                .sql
                .execute(
                    "INSERT INTO velta_pending_reaction_notes (rfc724_mid, contact_id, note)
                     VALUES (?, ?, ?)",
                    (mid, ContactId::SELF, note),
                )
                .await?;
        }

        alice.sql.run_migrations(&alice).await?;

        let notes: Vec<(u32, String)> = alice
            .sql
            .query_map_collect(
                "SELECT msg_id, note FROM velta_reaction_notes ORDER BY msg_id, contact_id",
                (),
                |row| Ok((row.get::<_, u32>(0)?, row.get::<_, String>(1)?)),
            )
            .await?;
        assert_eq!(notes, vec![(kept_id.to_u32(), "Kept".to_string())]);
        let pending: Vec<String> = alice
            .sql
            .query_map_collect("SELECT note FROM velta_pending_reaction_notes", (), |row| {
                Ok(row.get::<_, String>(0)?)
            })
            .await?;
        assert_eq!(pending, vec!["Pending".to_string()]);
        for table in ["velta_reaction_notes", "velta_pending_reaction_notes"] {
            let schema: Option<String> = alice
                .sql
                .query_get_value(
                    "SELECT sql FROM sqlite_master WHERE type='table' AND name=?",
                    (table,),
                )
                .await?;
            assert!(
                schema.is_some_and(|s| s.contains("ON DELETE CASCADE")),
                "{table} has no foreign keys"
            );
        }

        // The migrated table cascades too, and running migrations again keeps the note.
        alice.sql.run_migrations(&alice).await?;
        assert_eq!(
            get_msg_reaction_note(&alice, kept_id, ContactId::SELF)
                .await?
                .as_deref(),
            Some("Kept")
        );
        delete_msgs(&alice, &[kept_id]).await?;
        assert_eq!(count_velta_reaction_notes(&alice, kept_id).await?, 0);
        Ok(())
    }
}
""",
    ),
    dict(
        id="#852 import set_msg_reaction_with_note (receive_imf.rs)",
        file="core/src/receive_imf.rs",
        applied="use crate::reaction::{Reaction, set_msg_reaction_with_note};",
        anchor="use crate::reaction::{Reaction, set_msg_reaction};\n",
        where="replace",
        text="use crate::reaction::{Reaction, set_msg_reaction_with_note};\n",
    ),
    dict(
        id="#852 pass reaction_note to set_msg_reaction_with_note (receive_imf.rs)",
        file="core/src/receive_imf.rs",
        applied="mime_parser.reaction_note.as_deref(),",
        anchor="""            set_msg_reaction(
                context,
                mime_in_reply_to,
                chat_id,
                from_id,
                sort_timestamp,
                Reaction::new(reaction_str.as_str()),
                is_incoming_fresh,
            )
            .await?;
""",
        where="replace",
        text="""            set_msg_reaction_with_note(
                context,
                mime_in_reply_to,
                chat_id,
                from_id,
                sort_timestamp,
                Reaction::new(reaction_str.as_str()),
                mime_parser.reaction_note.as_deref(),
                is_incoming_fresh,
            )
            .await?;
""",
    ),
    dict(
        id="#852 include reaction note in chatlist summary (summary.rs)",
        file="core/src/summary.rs",
        applied="crate::reaction::get_msg_reaction_note(",
        anchor="""            let summary = reaction_msg.get_summary_text_without_prefix(context).await;
            return Ok(Summary {
                prefix: None,
                text: msg_reacted(context, reaction_contact_id, &reaction, &summary).await,
                timestamp: msg.get_timestamp(), // message timestamp (not reaction) to make timestamps more consistent with chats ordering
                state: msg.state, // message state (not reaction) - indicating if it was me sending the last message
            });
""",
        where="replace",
        text="""            let summary = reaction_msg.get_summary_text_without_prefix(context).await;
            // Velta patch (#852): carry the optional short text note in the chatlist reaction preview.
            let reaction_display = match crate::reaction::get_msg_reaction_note(
                context,
                reaction_msg.id,
                reaction_contact_id,
            )
            .await?
            {
                Some(note) => format!("{reaction} — {note}"),
                None => reaction,
            };
            return Ok(Summary {
                prefix: None,
                text: msg_reacted(context, reaction_contact_id, &reaction_display, &summary).await,
                timestamp: msg.get_timestamp(), // message timestamp (not reaction) to make timestamps more consistent with chats ordering
                state: msg.state, // message state (not reaction) - indicating if it was me sending the last message
            });
""",
    ),
    dict(
        id="#852 JsonrpcReactionNote & notes_by_contact (deltachat-jsonrpc/src/api/types/reactions.rs)",
        file="core/deltachat-jsonrpc/src/api/types/reactions.rs",
        applied="pub struct JsonrpcReactionNote {",
        anchor="""/// A single reaction emoji.
#[derive(Serialize, TypeDef, schemars::JsonSchema)]
#[serde(rename = "Reaction", rename_all = "camelCase")]
pub struct JsonrpcReaction {
    /// Emoji.
    emoji: String,

    /// Emoji frequency.
    count: u32,

    /// True if we reacted with this emoji.
    is_from_self: bool,
}

/// Structure representing all reactions to a particular message.
#[derive(Serialize, TypeDef, schemars::JsonSchema)]
#[serde(rename = "Reactions", rename_all = "camelCase")]
pub struct JsonrpcReactions {
    /// Map from a contact to it's reaction to message.
    ///
    /// There is only a single reaction per contact,
    /// but this contains a list of reactions for historical reasons.
    ///
    /// For channels subscribers, this map is empty or contains `ContactId::SELF` only.
    reactions_by_contact: BTreeMap<u32, Vec<String>>,
    /// Unique reactions and their count, sorted in descending order.
    reactions: Vec<JsonrpcReaction>,
}

impl From<Reactions> for JsonrpcReactions {
    fn from(reactions: Reactions) -> Self {
        let reactions_by_contact: BTreeMap<u32, Vec<String>> = reactions
            .by_contact
            .iter()
            .map(|(key, value)| (key.to_u32(), vec![value.as_str().to_string()]))
            .collect();

        let reactions = reactions
            .frequencies
            .into_iter()
            .map(|entry| JsonrpcReaction {
                emoji: entry.reaction.as_str().to_string(),
                count: entry.count,
                is_from_self: entry.is_from_self,
            })
            .collect();

        JsonrpcReactions {
            reactions_by_contact,
            reactions,
        }
    }
}
""",
        where="replace",
        text="""/// Velta patch (#852): a short text note attached to a reaction by one contact.
#[derive(Serialize, TypeDef, schemars::JsonSchema)]
#[serde(rename = "ReactionNote", rename_all = "camelCase")]
pub struct JsonrpcReactionNote {
    /// Contact who attached the note.
    contact_id: u32,

    /// Short text note.
    note: String,

    /// True if we wrote this note.
    is_from_self: bool,
}

/// A single reaction emoji.
#[derive(Serialize, TypeDef, schemars::JsonSchema)]
#[serde(rename = "Reaction", rename_all = "camelCase")]
pub struct JsonrpcReaction {
    /// Emoji.
    emoji: String,

    /// Emoji frequency.
    count: u32,

    /// True if we reacted with this emoji.
    is_from_self: bool,

    /// Velta patch (#852): optional short text notes attached to this emoji.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    notes: Vec<JsonrpcReactionNote>,
}

/// Structure representing all reactions to a particular message.
#[derive(Serialize, TypeDef, schemars::JsonSchema)]
#[serde(rename = "Reactions", rename_all = "camelCase")]
pub struct JsonrpcReactions {
    /// Map from a contact to it's reaction to message.
    ///
    /// There is only a single reaction per contact,
    /// but this contains a list of reactions for historical reasons.
    ///
    /// For channels subscribers, this map is empty or contains `ContactId::SELF` only.
    reactions_by_contact: BTreeMap<u32, Vec<String>>,
    /// Unique reactions and their count, sorted in descending order.
    reactions: Vec<JsonrpcReaction>,
    /// Velta patch (#852): map from a contact ID to their optional short reaction note.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    notes_by_contact: BTreeMap<u32, String>,
}

impl From<Reactions> for JsonrpcReactions {
    fn from(reactions: Reactions) -> Self {
        let reactions_by_contact: BTreeMap<u32, Vec<String>> = reactions
            .by_contact
            .iter()
            .map(|(key, value)| (key.to_u32(), vec![value.as_str().to_string()]))
            .collect();

        let notes_by_contact: BTreeMap<u32, String> = reactions
            .notes_by_contact
            .iter()
            .map(|(key, value)| (key.to_u32(), value.clone()))
            .collect();

        let reactions = reactions
            .frequencies
            .into_iter()
            .map(|entry| {
                let emoji = entry.reaction.as_str().to_string();
                let mut notes: Vec<JsonrpcReactionNote> = reactions
                    .by_contact
                    .iter()
                    .filter(|(_, r)| r.as_str() == emoji)
                    .filter_map(|(cid, _)| {
                        reactions
                            .notes_by_contact
                            .get(cid)
                            .map(|note| JsonrpcReactionNote {
                                contact_id: cid.to_u32(),
                                note: note.clone(),
                                is_from_self: *cid == deltachat::contact::ContactId::SELF,
                            })
                    })
                    .collect();
                // Show own note first so the sender sees their note immediately.
                notes.sort_by_key(|n| (!n.is_from_self, n.contact_id));
                JsonrpcReaction {
                    emoji,
                    count: entry.count,
                    is_from_self: entry.is_from_self,
                    notes,
                }
            })
            .collect();

        JsonrpcReactions {
            reactions_by_contact,
            reactions,
            notes_by_contact,
        }
    }
}
""",
    ),
    dict(
        id="#852 IncomingReaction note in jsonrpc event type (deltachat-jsonrpc/src/api/types/events.rs)",
        file="core/deltachat-jsonrpc/src/api/types/events.rs",
        applied='/// Velta patch (#852): optional short text note accompanying the reaction.',
        anchor="""        /// The reaction.
        reaction: String,
    },
""",
        where="replace",
        text="""        /// The reaction.
        reaction: String,

        /// Velta patch (#852): optional short text note accompanying the reaction.
        #[serde(skip_serializing_if = "Option::is_none")]
        note: Option<String>,
    },
""",
    ),
    dict(
        id="#852 map IncomingReaction note (deltachat-jsonrpc/src/api/types/events.rs)",
        file="core/deltachat-jsonrpc/src/api/types/events.rs",
        applied="reaction: reaction.as_str().to_string(),\n                note,",
        anchor="""            CoreEventType::IncomingReaction {
                chat_id,
                contact_id,
                msg_id,
                reaction,
            } => IncomingReaction {
                chat_id: chat_id.to_u32(),
                contact_id: contact_id.to_u32(),
                msg_id: msg_id.to_u32(),
                reaction: reaction.as_str().to_string(),
            },
""",
        where="replace",
        text="""            CoreEventType::IncomingReaction {
                chat_id,
                contact_id,
                msg_id,
                reaction,
                note,
            } => IncomingReaction {
                chat_id: chat_id.to_u32(),
                contact_id: contact_id.to_u32(),
                msg_id: msg_id.to_u32(),
                reaction: reaction.as_str().to_string(),
                note,
            },
""",
    ),
    dict(
        id="#852 import send_reaction_with_note (deltachat-jsonrpc/src/api.rs)",
        file="core/deltachat-jsonrpc/src/api.rs",
        applied="use deltachat::reaction::{get_msg_reactions, send_reaction, send_reaction_with_note};",
        anchor="use deltachat::reaction::{get_msg_reactions, send_reaction};\n",
        where="replace",
        text="use deltachat::reaction::{get_msg_reactions, send_reaction, send_reaction_with_note};\n",
    ),
    dict(
        id="#852 send_reaction_with_note RPC method (deltachat-jsonrpc/src/api.rs)",
        file="core/deltachat-jsonrpc/src/api.rs",
        applied="async fn send_reaction_with_note(",
        anchor="""    async fn send_reaction(
        &self,
        account_id: u32,
        message_id: u32,
        reaction: Vec<String>,
    ) -> Result<u32> {
        let ctx = self.get_context(account_id).await?;
        let message_id = send_reaction(&ctx, MsgId::new(message_id), &reaction.join(" ")).await?;
        Ok(message_id.to_u32())
    }
""",
        where="after",
        text="""
    /// Velta patch (#852): sends an RFC 9078 reaction chip with an optional short text note (<= 29 UTF-8 bytes).
    async fn send_reaction_with_note(
        &self,
        account_id: u32,
        message_id: u32,
        reaction: Vec<String>,
        note: Option<String>,
    ) -> Result<u32> {
        let ctx = self.get_context(account_id).await?;
        let message_id = send_reaction_with_note(
            &ctx,
            MsgId::new(message_id),
            &reaction.join(" "),
            note.as_deref(),
        )
        .await?;
        Ok(message_id.to_u32())
    }
""",
    ),
    dict(
        id="#852 jsonrpc reaction note tests (deltachat-jsonrpc/src/lib.rs)",
        file="core/deltachat-jsonrpc/src/lib.rs",
        applied="async fn test_jsonrpc_reaction_note_and_event()",
        anchor="""        {
            let request = r#"{"jsonrpc":"2.0","method":"batch_set_config","id":2,"params":[1,{"addr":"","mail_user":"","mail_pw":"","mail_server":"","mail_port":"","mail_security":"","imap_certificate_checks":"","send_user":"","send_pw":"","send_server":"","send_port":"","send_security":""}]}"#;
            let response = r#"{"jsonrpc":"2.0","id":2,"result":null}"#;
            session.handle_incoming(request).await;
            let result = receiver.recv().await?;
            assert_eq!(result, response.to_owned());
        }

        Ok(())
    }
}
""",
        where="replace",
        text="""        {
            let request = r#"{"jsonrpc":"2.0","method":"batch_set_config","id":2,"params":[1,{"addr":"","mail_user":"","mail_pw":"","mail_server":"","mail_port":"","mail_security":"","imap_certificate_checks":"","send_user":"","send_pw":"","send_server":"","send_port":"","send_security":""}]}"#;
            let response = r#"{"jsonrpc":"2.0","id":2,"result":null}"#;
            session.handle_incoming(request).await;
            let result = receiver.recv().await?;
            assert_eq!(result, response.to_owned());
        }

        Ok(())
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn test_jsonrpc_reaction_note_and_event() -> anyhow::Result<()> {
        use super::api::types::events::EventType as JsonrpcEventType;
        use super::api::types::reactions::JsonrpcReactions;
        use deltachat::EventType as CoreEventType;
        use deltachat::contact::ContactId;
        use deltachat::reaction::{Reaction, ReactionFrequency, Reactions};
        use std::collections::BTreeMap;

        // 1. IncomingReaction JSON omits note when None and carries it when Some.
        let ev_plain: JsonrpcEventType = CoreEventType::IncomingReaction {
            chat_id: deltachat::chat::ChatId::new(10),
            contact_id: ContactId::new(20),
            msg_id: deltachat::message::MsgId::new(30),
            reaction: Reaction::new("👍"),
            note: None,
        }
        .into();
        let plain_val = serde_json::to_value(&ev_plain)?;
        assert_eq!(plain_val["reaction"], "👍");
        assert!(plain_val.get("note").is_none());

        let ev_note: JsonrpcEventType = CoreEventType::IncomingReaction {
            chat_id: deltachat::chat::ChatId::new(10),
            contact_id: ContactId::new(20),
            msg_id: deltachat::message::MsgId::new(30),
            reaction: Reaction::new("🔥"),
            note: Some("Awesome!".to_string()),
        }
        .into();
        let note_val = serde_json::to_value(&ev_note)?;
        assert_eq!(note_val["reaction"], "🔥");
        assert_eq!(note_val["note"], "Awesome!");

        // 2. JsonrpcReactions carries notesByContact and per-emoji notes (self first),
        //    and omits both when no notes are present.
        let mut by_contact = BTreeMap::new();
        by_contact.insert(ContactId::SELF, Reaction::new("🔥"));
        by_contact.insert(ContactId::new(42), Reaction::new("🔥"));
        let mut notes_by_contact = BTreeMap::new();
        notes_by_contact.insert(ContactId::SELF, "My note".to_string());
        notes_by_contact.insert(ContactId::new(42), "Peer note".to_string());
        let with_notes = JsonrpcReactions::from(Reactions {
            frequencies: vec![ReactionFrequency {
                reaction: Reaction::new("🔥"),
                count: 2,
                is_from_self: true,
            }],
            by_contact: by_contact.clone(),
            notes_by_contact,
        });
        let val = serde_json::to_value(&with_notes)?;
        assert_eq!(val["notesByContact"]["1"], "My note");
        assert_eq!(val["notesByContact"]["42"], "Peer note");
        assert_eq!(val["reactions"][0]["notes"][0]["contactId"], 1);
        assert_eq!(val["reactions"][0]["notes"][0]["isFromSelf"], true);
        assert_eq!(val["reactions"][0]["notes"][0]["note"], "My note");
        assert_eq!(val["reactions"][0]["notes"][1]["contactId"], 42);
        assert_eq!(val["reactions"][0]["notes"][1]["note"], "Peer note");

        let without_notes = JsonrpcReactions::from(Reactions {
            frequencies: vec![ReactionFrequency {
                reaction: Reaction::new("👍"),
                count: 1,
                is_from_self: true,
            }],
            by_contact,
            notes_by_contact: BTreeMap::new(),
        });
        let val_plain = serde_json::to_value(&without_notes)?;
        assert!(val_plain.get("notesByContact").is_none());
        assert!(val_plain["reactions"][0].get("notes").is_none());

        // 3. JSON-RPC method dispatch accepts send_reaction_with_note with 4 params.
        let tmp_dir = TempDir::new().unwrap().path().into();
        let mut accounts = Accounts::new(tmp_dir, true).await?;
        let acc_id = accounts.add_account().await?;
        let api = CommandApi::new(accounts);
        let (sender, receiver) = unbounded::<String>();
        let (client, mut rx) = RpcClient::new();
        let session = RpcSession::new(client, api);
        tokio::spawn(async move {
            while let Some(message) = rx.next().await {
                let message = serde_json::to_string(&message)?;
                sender.send(message).await?;
            }
            Ok::<(), anyhow::Error>(())
        });

        let req = serde_json::json!({
            "jsonrpc": "2.0",
            "method": "send_reaction_with_note",
            "params": [acc_id, 999999, ["🚀"], "Ship it!"],
            "id": 1
        })
        .to_string();
        session.handle_incoming(&req).await;
        let resp: serde_json::Value = serde_json::from_str(&receiver.recv().await?)?;
        // Missing message ID returns an application error (-1), NOT MethodNotFound (-32601)
        // or InvalidParams (-32602).
        let code = resp["error"]["code"].as_i64().unwrap_or(0);
        assert_ne!(
            code, -32601,
            "send_reaction_with_note must be registered: {resp}"
        );
        assert_ne!(
            code, -32602,
            "send_reaction_with_note params must deserialize: {resp}"
        );

        Ok(())
    }
}
""",
    ),

    # ---- #924: "#V<8hex>" message mentions — chat-scoped Message-ID reference lookup.
    dict(
        id="#924 message reference helpers (message.rs)",
        file="core/src/message.rs",
        applied="pub async fn find_message_by_ref(",
        anchor="""
#[cfg(test)]
mod message_tests;
""",
        where="before",
        text="""
/// Velta #924: short cross-device reference of a message for "#V<8hex>"
/// message mentions. The first 8 lowercase hex chars (first 4 bytes) of
/// SHA-256 over the RFC 5322 Message-ID, which every member of a chat
/// stores identically (unlike the device-local `msgs.id`). `None` when the
/// message has no Message-ID.
pub fn message_ref_hex(rfc724_mid: &str) -> Option<String> {
    if rfc724_mid.is_empty() {
        return None;
    }
    use sha2::Digest as _;
    let digest = sha2::Sha256::digest(rfc724_mid.as_bytes());
    Some(hex::encode(&digest[..4]))
}

/// Velta #924: accepts "3f9a1c02", "#V3F9A1C02" (and legacy "#m3F9A1C02" or
/// "m3f9a1c02") and returns the lowercase 8 hex chars; `None` otherwise.
pub fn normalize_message_ref(ref_hex: &str) -> Option<String> {
    let s = ref_hex.trim();
    let s = s
        .strip_prefix("#V")
        .or_else(|| s.strip_prefix("#v"))
        .or_else(|| s.strip_prefix("#m"))
        .or_else(|| s.strip_prefix("#M"))
        .or_else(|| s.strip_prefix('m'))
        .or_else(|| s.strip_prefix('M'))
        .unwrap_or(s);
    if s.len() == 8 && s.bytes().all(|b| b.is_ascii_hexdigit()) {
        Some(s.to_ascii_lowercase())
    } else {
        None
    }
}

/// Velta #924: the reference of one message (`get_message_ref`).
pub async fn get_message_ref(context: &Context, msg_id: MsgId) -> Result<Option<String>> {
    let Some(msg) = Message::load_from_db_optional(context, msg_id).await? else {
        return Ok(None);
    };
    if msg.chat_id == ChatId::TRASH {
        return Ok(None);
    }
    Ok(message_ref_hex(msg.rfc724_mid()))
}

/// Velta #924: local id of the visible message in `chat_id` whose reference
/// is `ref_hex` (`find_message_by_ref`). Scoped to that one chat, so a
/// reference never resolves to a message in another chat. On the rare
/// 32-bit collision inside one chat the oldest message wins.
pub async fn find_message_by_ref(
    context: &Context,
    chat_id: ChatId,
    ref_hex: &str,
) -> Result<Option<MsgId>> {
    let Some(want) = normalize_message_ref(ref_hex) else {
        return Ok(None);
    };
    if chat_id == ChatId::TRASH {
        return Ok(None);
    }
    let rows: Vec<(MsgId, String)> = context
        .sql
        .query_map_vec(
            "SELECT id, rfc724_mid FROM msgs
              WHERE chat_id=? AND hidden=0 AND rfc724_mid!=''
              ORDER BY timestamp, id",
            (chat_id,),
            |row| {
                let id: MsgId = row.get(0)?;
                let mid: String = row.get(1)?;
                Ok((id, mid))
            },
        )
        .await?;
    Ok(rows
        .into_iter()
        .find(|(_, mid)| message_ref_hex(mid).as_deref() == Some(want.as_str()))
        .map(|(id, _)| id))
}
""",
    ),
    dict(
        id="#924 get_message_ref + find_message_by_ref (jsonrpc api.rs)",
        file="core/deltachat-jsonrpc/src/api.rs",
        applied="async fn find_message_by_ref(",
        anchor="""    /// Returns additional information for single message.
    async fn get_message_info_object(""",
        where="before",
        text="""    /// Velta #924: short cross-device reference of a message, the 8 hex
    /// chars of a "#V<8hex>" message mention. `null` when the message has
    /// no RFC 5322 Message-ID or does not exist.
    async fn get_message_ref(&self, account_id: u32, msg_id: u32) -> Result<Option<String>> {
        let ctx = self.get_context(account_id).await?;
        message::get_message_ref(&ctx, MsgId::new(msg_id)).await
    }

    /// Velta #924: local id of the message in `chat_id` whose reference
    /// (`#V<8hex>`, case-insensitive; legacy `#m` also accepted) matches,
    /// or `null`. Only messages of that chat are considered.
    async fn find_message_by_ref(
        &self,
        account_id: u32,
        chat_id: u32,
        ref_hex: String,
    ) -> Result<Option<u32>> {
        let ctx = self.get_context(account_id).await?;
        Ok(
            message::find_message_by_ref(&ctx, ChatId::new(chat_id), &ref_hex)
                .await?
                .map(|id| id.to_u32()),
        )
    }

""",
    ),
    dict(
        id="#924 message reference lookup test (message_tests.rs)",
        file="core/src/message/message_tests.rs",
        applied="async fn test_velta_find_message_by_ref()",
        anchor="""    assert!(OutPending.can_fail());
    assert!(OutDelivered.can_fail());
    assert!(OutFailed.can_fail());
}
""",
        where="after",
        text="""
/// Velta #924: "#V<8hex>" message mentions resolve through the Message-ID
/// hash, only inside the chat that is asked.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_find_message_by_ref() -> Result<()> {
    let alice = TestContext::new_alice().await;
    let group = chat::create_group(&alice, "Group").await?;
    let other = chat::create_group(&alice, "Other").await?;
    let sent = send_text_msg(&alice, group, "hello group".to_string()).await?;
    let msg = Message::load_from_db(&alice, sent).await?;
    let reference = message_ref_hex(msg.rfc724_mid()).expect("sent message has a Message-ID");
    assert_eq!(reference.len(), 8);
    assert!(
        reference
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    );

    // Known construction: first 4 bytes of SHA-256, lowercase hex.
    let digest = {
        use sha2::Digest as _;
        sha2::Sha256::digest(b"abc@example.org")
    };
    assert_eq!(
        message_ref_hex("abc@example.org"),
        Some(hex::encode(&digest[..4]))
    );
    assert_eq!(message_ref_hex(""), None);

    assert_eq!(
        get_message_ref(&alice, sent).await?,
        Some(reference.clone())
    );

    // Found in its own chat, with plain, prefixed and uppercase spellings.
    assert_eq!(
        find_message_by_ref(&alice, group, &reference).await?,
        Some(sent)
    );
    assert_eq!(
        find_message_by_ref(&alice, group, &format!("#V{}", reference.to_uppercase())).await?,
        Some(sent)
    );
    assert_eq!(
        find_message_by_ref(&alice, group, &format!("#v{reference}")).await?,
        Some(sent)
    );
    assert_eq!(
        find_message_by_ref(&alice, group, &format!("#m{}", reference.to_uppercase())).await?,
        Some(sent)
    );
    assert_eq!(
        find_message_by_ref(&alice, group, &reference.to_uppercase()).await?,
        Some(sent)
    );

    // Not found from another chat; malformed references find nothing.
    assert_eq!(find_message_by_ref(&alice, other, &reference).await?, None);
    assert_eq!(find_message_by_ref(&alice, group, "xyz").await?, None);
    assert_eq!(find_message_by_ref(&alice, group, "123456789").await?, None);
    assert_eq!(
        find_message_by_ref(&alice, ChatId::TRASH, &reference).await?,
        None
    );

    // A message without a Message-ID has no reference.
    let no_mid = send_text_msg(&alice, group, "no id".to_string()).await?;
    alice
        .sql
        .execute("UPDATE msgs SET rfc724_mid='' WHERE id=?", (no_mid,))
        .await?;
    assert_eq!(get_message_ref(&alice, no_mid).await?, None);
    assert_eq!(get_message_ref(&alice, MsgId::new(999_999)).await?, None);

    // Deleted messages are gone from the chat.
    delete_msgs(&alice, &[sent]).await?;
    assert_eq!(find_message_by_ref(&alice, group, &reference).await?, None);
    Ok(())
}
""",
    ),

    # ---- #898 follow-up: the SMTP queue sleeps through an IMAP outage, and a
    # row that fails locally holds up the rows behind it. ----
    dict(
        id="#898 offline pass keeps a timer while something is queued (smtp.rs)",
        file="core/src/smtp.rs",
        applied="if velta_has_queued_work(context).await? {",
        anchor="""    // Known-offline is an IMAP error on every relay (maybe_network_lost),
    // not "IO just started". Do not dial. maybe_network wakes the loop.
    if context.velta_known_offline() {
        return Ok(());
    }
""",
        where="replace",
        text="""    // Known-offline is an IMAP error on every relay (a failed connect or
    // maybe_network_lost), not "IO just started". Do not dial. The next
    // IMAP login or maybe_network wakes the loop. Ok() would park it without
    // a timer, so queued work also looks again by itself (#898).
    if context.velta_known_offline() {
        if velta_has_queued_work(context).await? {
            return Err(VeltaDeferred(30).into());
        }
        return Ok(());
    }
""",
    ),
    dict(
        id="#898 velta_has_queued_work (smtp.rs)",
        file="core/src/smtp.rs",
        applied="async fn velta_has_queued_work(context: &Context) -> Result<bool> {",
        anchor="""/// Tries to send all messages currently in `smtp`, `smtp_status_updates` and `smtp_mdns` tables.
""",
        where="before",
        text="""/// Whether `send_smtp_messages` has anything to send once it may dial (#898).
async fn velta_has_queued_work(context: &Context) -> Result<bool> {
    context
        .sql
        .query_row(
            "SELECT EXISTS (SELECT 1 FROM smtp2) \\
                 OR EXISTS (SELECT 1 FROM smtp_mdns) \\
                 OR EXISTS (SELECT 1 FROM smtp_status_updates) \\
                 OR EXISTS (SELECT 1 FROM multi_device_sync)",
            (),
            |row| row.get(0),
        )
        .await
}

""",
    ),
    dict(
        id="#898 IMAP login wakes SMTP (scheduler.rs)",
        file="core/src/scheduler.rs",
        applied="// Velta #898: SMTP does not dial while every IMAP connection is",
        anchor="""                            "Transport {transport_id}: Prepared new IMAP session for inbox."
                        );
""",
        where="after",
        text="""                        // Velta #898: SMTP does not dial while every IMAP connection is
                        // in error. This one is up, so send what is waiting.
                        ctx.scheduler.interrupt_smtp().await;
""",
    ),
    dict(
        id="#898 offline queue tests (smtp_tests.rs)",
        file="core/src/smtp/smtp_tests.rs",
        applied="async fn test_velta_imap_reconnect_wakes_smtp()",
        anchor="""async fn sorted_transport_ids(t: &TestContext) -> Result<Vec<u32>> {
""",
        where="before",
        text="""/// Points the only transport of `t` at plaintext servers on localhost.
async fn velta_use_local_servers(t: &TestContext, imap_port: u16, smtp_port: u16) -> Result<()> {
    let server = |port: u16| {
        format!(
            r#"[{{"connection":{{"host":"127.0.0.1","port":{port},"security":"Plain"}},"user":"u"}}]"#
        )
    };
    t.sql
        .execute(
            "UPDATE transports SET configured_param=\\
             json_set(configured_param, '$.imap', json(?1), '$.smtp', json(?2))",
            (server(imap_port), server(smtp_port)),
        )
        .await?;
    Ok(())
}

/// Minimal SMTP server that accepts everything. Returns the port and the
/// number of messages it took.
async fn velta_smtp_server() -> Result<(u16, std::sync::Arc<std::sync::atomic::AtomicUsize>)> {
    use tokio::io::{AsyncBufReadExt as _, AsyncWriteExt as _};

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let port = listener.local_addr()?.port();
    let taken = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let counter = taken.clone();
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let counter = counter.clone();
            tokio::spawn(async move {
                let mut stream = tokio::io::BufStream::new(stream);
                let mut reply = "220 ready\\r\\n";
                let mut in_data = false;
                loop {
                    if stream.write_all(reply.as_bytes()).await.is_err()
                        || stream.flush().await.is_err()
                    {
                        return;
                    }
                    let mut line = String::new();
                    if !matches!(stream.read_line(&mut line).await, Ok(n) if n > 0) {
                        return;
                    }
                    reply = if in_data {
                        if line != ".\\r\\n" {
                            ""
                        } else {
                            in_data = false;
                            counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                            "250 OK\\r\\n"
                        }
                    } else if line.starts_with("EHLO") {
                        "250-localhost\\r\\n250 AUTH PLAIN\\r\\n"
                    } else if line.starts_with("AUTH") {
                        "235 OK\\r\\n"
                    } else if line.starts_with("DATA") {
                        in_data = true;
                        "354 go\\r\\n"
                    } else {
                        "250 OK\\r\\n"
                    };
                }
            });
        }
    });
    Ok((port, taken))
}

/// Velta #898: a pass that is skipped because every IMAP connection is in
/// error must come back while something is queued. `Ok` puts the SMTP loop
/// to sleep without a timer.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_known_offline_defers_queued_mail() -> Result<()> {
    let mut tcm = TestContextManager::new();
    let alice = &tcm.alice().await;
    let bob = &tcm.bob().await;
    let chat_id = alice.create_chat_id(bob).await;
    let store = crate::scheduler::ConnectivityStore::default();
    store.set_err(alice, "down".to_string());
    *alice.connectivities.lock() = vec![store];
    assert!(alice.velta_known_offline());

    // Nothing is queued: nothing to come back for.
    let mut smtp = super::Smtp::new();
    super::send_smtp_messages(alice, &mut smtp).await?;

    let deferred = |res: Result<()>| {
        res.err()
            .and_then(|err| err.downcast_ref::<super::VeltaDeferred>().map(|w| w.0))
    };
    // Each of the queues on its own keeps the timer.
    for insert in [
        "INSERT INTO smtp_mdns (msg_id, from_id, rfc724_mid) VALUES (1, 1, 'a@b')",
        "INSERT INTO multi_device_sync (item) VALUES ('x')",
        "INSERT INTO smtp_status_updates (msg_id, first_serial, last_serial, descr) \\
         SELECT id, 1, 1, '' FROM msgs LIMIT 1",
    ] {
        assert_eq!(alice.sql.execute(insert, ()).await?, 1, "{insert}");
        assert_eq!(
            deferred(super::send_smtp_messages(alice, &mut smtp).await),
            Some(30),
            "{insert}"
        );
        for table in ["smtp_mdns", "multi_device_sync", "smtp_status_updates"] {
            alice
                .sql
                .execute(&format!("DELETE FROM {table}"), ())
                .await?;
        }
    }

    let mut msg = crate::message::Message::new_text("hi".to_string());
    crate::chat::send_msg(alice, chat_id, &mut msg).await?;
    assert_eq!(
        deferred(super::send_smtp_messages(alice, &mut smtp).await),
        Some(30)
    );
    // Nothing was dialed, and the message is still queued.
    assert_eq!(smtp.velta_connect_attempts, 0);
    assert!(super::msg_has_pending_smtp_job(alice, msg.id).await?);
    Ok(())
}

/// Velta #898: a message queued while every IMAP connection is in error is
/// sent as soon as IMAP is back, without `maybe_network` and before the
/// 30 s timer.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_imap_reconnect_wakes_smtp() -> Result<()> {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::Duration;
    use tokio::io::{AsyncBufReadExt as _, AsyncWriteExt as _};

    let mut tcm = TestContextManager::new();
    let alice = &tcm.alice().await;
    let bob = &tcm.bob().await;
    let chat_id = alice.create_chat_id(bob).await;

    // While down, the IMAP server drops connections before the greeting.
    // While up, it accepts the login and then stays silent.
    let imap_up = std::sync::Arc::new(AtomicBool::new(false));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let imap_port = listener.local_addr()?.port();
    let up = imap_up.clone();
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            if !up.load(Ordering::SeqCst) {
                continue;
            }
            tokio::spawn(async move {
                let mut stream = tokio::io::BufStream::new(stream);
                stream.write_all(b"* OK ready\\r\\n").await.ok();
                stream.flush().await.ok();
                let mut line = String::new();
                while matches!(stream.read_line(&mut line).await, Ok(n) if n > 0) {
                    if let Some((tag, _)) = line.split_once(" LOGIN ") {
                        let ok = format!("{tag} OK [CAPABILITY IMAP4rev1] done\\r\\n");
                        stream.write_all(ok.as_bytes()).await.ok();
                        stream.flush().await.ok();
                    }
                    line.clear();
                }
            });
        }
    });
    let (smtp_port, taken) = velta_smtp_server().await?;
    velta_use_local_servers(alice, imap_port, smtp_port).await?;

    alice.start_io().await;
    tokio::time::timeout(Duration::from_secs(10), async {
        while !alice.velta_known_offline() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await?;

    let mut msg = crate::message::Message::new_text("hi".to_string());
    crate::chat::send_msg(alice, chat_id, &mut msg).await?;
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(taken.load(Ordering::SeqCst), 0);

    // Only IMAP is told to skip its own reconnect delay.
    imap_up.store(true, Ordering::SeqCst);
    alice.scheduler.interrupt_inbox().await;
    let sent = tokio::time::timeout(Duration::from_secs(15), async {
        while taken.load(Ordering::SeqCst) == 0 {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await;
    alice.stop_io().await;
    assert!(sent.is_ok(), "SMTP was not woken by the IMAP reconnect");
    alice.assert_warns_or_errors(&["IMAP"]).await;
    Ok(())
}

""",
    ),

    dict(
        id="#898 a local failure does not end the pass (smtp.rs)",
        file="core/src/smtp.rs",
        applied="velta_note_local_failure(context, rowid).await?;",
        anchor="""        send_msg_to_smtp(context, connection, rowid)
            .await
            .context("Failed to send message")?;
""",
        where="replace",
        text="""        if let Err(err) = send_msg_to_smtp(context, connection, rowid).await {
            // The row did not load or render, or the database failed. The
            // rows after it do not wait for it (#898).
            warn!(context, "Failed to send message (entry {rowid}): {err:#}.");
            velta_release_bind(connection);
            velta_note_local_failure(context, rowid).await?;
        }
""",
    ),
    dict(
        id="#898 velta_note_local_failure (smtp.rs)",
        file="core/src/smtp.rs",
        applied="async fn velta_note_local_failure(context: &Context, rowid: i64) -> Result<()> {",
        anchor="""pub(crate) async fn msg_has_pending_smtp_job(
""",
        where="before",
        text="""/// An attempt that ended in an error of our own, not in a reply. It spends
/// the reject budget, so a row that never loads or renders fails in the end
/// (#898). It says nothing about earlier attempts: `dup_possible` stays.
async fn velta_note_local_failure(context: &Context, rowid: i64) -> Result<()> {
    let Some((msg_id, dup)) = context
        .sql
        .query_row_optional(
            "SELECT msg_id, dup_possible FROM smtp2 WHERE id=?",
            (rowid,),
            |row| Ok((row.get::<_, MsgId>(0)?, row.get::<_, bool>(1)?)),
        )
        .await?
    else {
        return Ok(());
    };
    velta_note_reject(context, rowid, msg_id, "local", dup).await
}

""",
    ),
    dict(
        id="#898 local failure test (smtp_tests.rs)",
        file="core/src/smtp/smtp_tests.rs",
        applied="async fn test_velta_local_failure_does_not_block_the_queue()",
        anchor="""async fn sorted_transport_ids(t: &TestContext) -> Result<Vec<u32>> {
""",
        where="before",
        text="""/// Velta #898: a row that fails locally after the connect (here it does not
/// load) moves its own counter and backs off. The rows behind it are sent,
/// and the message fails once the time budget is spent.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_local_failure_does_not_block_the_queue() -> Result<()> {
    use std::sync::atomic::Ordering;

    let mut tcm = TestContextManager::new();
    let alice = &tcm.alice().await;
    let bob = &tcm.bob().await;
    let chat_id = alice.create_chat_id(bob).await;
    let (smtp_port, taken) = velta_smtp_server().await?;
    velta_use_local_servers(alice, 1, smtp_port).await?;

    let mut bad = crate::message::Message::new_text("bad".to_string());
    crate::chat::send_msg(alice, chat_id, &mut bad).await?;
    let mut good = crate::message::Message::new_text("good".to_string());
    crate::chat::send_msg(alice, chat_id, &mut good).await?;
    // `load_queued_mail` refuses an unencrypted row with a shared secret.
    alice
        .sql
        .execute(
            "UPDATE smtp2 SET is_encrypted=0, shared_secret='x' WHERE msg_id=?",
            (bad.id,),
        )
        .await?;

    let mut smtp = super::Smtp::new();
    let wait = super::send_smtp_messages(alice, &mut smtp)
        .await
        .unwrap_err();
    assert!(wait.is::<super::VeltaDeferred>(), "{wait:#}");
    alice.assert_warn("Invalid encryption in smtp2 row").await;
    assert_eq!(taken.load(Ordering::SeqCst), 1);
    let good = crate::message::Message::load_from_db(alice, good.id).await?;
    assert_eq!(good.state, crate::message::MessageState::OutDelivered);

    // The bad row waits for its own backoff and is still pending.
    let (fails, kind): (i64, String) = alice
        .sql
        .query_row(
            "SELECT reject_failures, last_error_kind FROM smtp2 WHERE msg_id=?",
            (bad.id,),
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .await?;
    assert_eq!((fails, kind.as_str()), (1, "local"));
    assert!(
        super::velta_due_smtp_ids(alice, crate::tools::time())
            .await?
            .is_empty()
    );
    let bad = crate::message::Message::load_from_db(alice, bad.id).await?;
    assert_eq!(bad.state, crate::message::MessageState::OutPending);

    // Budget spent: the row goes and the message fails.
    alice
        .sql
        .execute(
            "UPDATE smtp2 SET next_attempt_at=0, first_queued_at=? WHERE msg_id=?",
            (
                crate::tools::time() - super::VELTA_RETRY_BUDGET_SECS - 5,
                bad.id,
            ),
        )
        .await?;
    super::send_smtp_messages(alice, &mut smtp).await?;
    alice.assert_warn("Invalid encryption in smtp2 row").await;
    alice
        .assert_warn("Number of retries exceeded the limit.")
        .await;
    assert!(!super::msg_has_pending_smtp_job(alice, bad.id).await?);
    let bad = crate::message::Message::load_from_db(alice, bad.id).await?;
    assert_eq!(bad.state, crate::message::MessageState::OutFailed);
    Ok(())
}

""",
    ),

    dict(
        id="#898 add the retry columns together (smtp.rs)",
        file="core/src/smtp.rs",
        applied="missing_retry_cols(transaction)? {",
        anchor="""async fn velta_smtp_retry_cols(context: &Context) -> Result<()> {
    let n: i64 = context
        .sql
        .query_row(
            "SELECT COUNT(*) FROM pragma_table_info('smtp2') WHERE name='next_attempt_at'",
            (),
            |row| row.get(0),
        )
        .await?;
    if n > 0 {
        return Ok(());
    }
    for sql in [
        "ALTER TABLE smtp2 ADD COLUMN connect_failures_bound INTEGER NOT NULL DEFAULT 0",
        "ALTER TABLE smtp2 ADD COLUMN reject_failures INTEGER NOT NULL DEFAULT 0",
        "ALTER TABLE smtp2 ADD COLUMN first_queued_at INTEGER NOT NULL DEFAULT 0",
        "ALTER TABLE smtp2 ADD COLUMN next_attempt_at INTEGER NOT NULL DEFAULT 0",
        "ALTER TABLE smtp2 ADD COLUMN last_error_kind TEXT NOT NULL DEFAULT ''",
        "ALTER TABLE smtp2 ADD COLUMN dup_possible INTEGER NOT NULL DEFAULT 0",
    ] {
        context.sql.execute(sql, ()).await?;
    }
    Ok(())
}
""",
        where="replace",
        text="""/// The columns #896 adds to upstream's `smtp2`.
const VELTA_SMTP_RETRY_COLS: [(&str, &str); 6] = [
    ("connect_failures_bound", "INTEGER NOT NULL DEFAULT 0"),
    ("reject_failures", "INTEGER NOT NULL DEFAULT 0"),
    ("first_queued_at", "INTEGER NOT NULL DEFAULT 0"),
    ("next_attempt_at", "INTEGER NOT NULL DEFAULT 0"),
    ("last_error_kind", "TEXT NOT NULL DEFAULT ''"),
    ("dup_possible", "INTEGER NOT NULL DEFAULT 0"),
];

fn velta_missing_retry_cols(
    transaction: &rusqlite::Transaction<'_>,
) -> Result<Vec<(&'static str, &'static str)>> {
    let mut stmt = transaction.prepare("SELECT name FROM pragma_table_info('smtp2')")?;
    let present = stmt
        .query_map((), |row| row.get(0))?
        .collect::<rusqlite::Result<BTreeSet<String>>>()?;
    Ok(VELTA_SMTP_RETRY_COLS
        .into_iter()
        .filter(|(name, _)| !present.contains(*name))
        .collect())
}

/// Adds the missing retry columns in one transaction. Every column is
/// checked: an earlier version added them one by one, so a process killed in
/// between left only some of them (#898).
async fn velta_smtp_retry_cols(context: &Context) -> Result<()> {
    let query_only = true;
    let missing = context
        .sql
        .transaction_ext(query_only, |transaction| {
            velta_missing_retry_cols(transaction)
        })
        .await?;
    if missing.is_empty() {
        return Ok(());
    }
    context
        .sql
        .transaction(|transaction| {
            // Looked up again: another task may have added them meanwhile.
            for (name, decl) in velta_missing_retry_cols(transaction)? {
                transaction.execute(&format!("ALTER TABLE smtp2 ADD COLUMN {name} {decl}"), ())?;
            }
            Ok(())
        })
        .await
}
""",
    ),
    dict(
        id="#898 partial retry columns test (smtp_tests.rs)",
        file="core/src/smtp/smtp_tests.rs",
        applied="async fn test_velta_retry_cols_complete_a_partial_upgrade()",
        anchor="""async fn sorted_transport_ids(t: &TestContext) -> Result<Vec<u32>> {
""",
        where="before",
        text="""/// Velta #898: the retry columns of `smtp2` are added together. A database
/// where an earlier version was stopped after any of the six gets the rest.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_retry_cols_complete_a_partial_upgrade() -> Result<()> {
    let cols = [
        "connect_failures_bound INTEGER NOT NULL DEFAULT 0",
        "reject_failures INTEGER NOT NULL DEFAULT 0",
        "first_queued_at INTEGER NOT NULL DEFAULT 0",
        "next_attempt_at INTEGER NOT NULL DEFAULT 0",
        "last_error_kind TEXT NOT NULL DEFAULT ''",
        "dup_possible INTEGER NOT NULL DEFAULT 0",
    ];
    let t = &TestContext::new_alice().await;
    for done in 0..=cols.len() {
        for col in &cols[..done] {
            t.sql
                .execute(&format!("ALTER TABLE smtp2 ADD COLUMN {col}"), ())
                .await?;
        }
        // The SMTP loop and a retry from the UI may get here together.
        let (a, b) = tokio::join!(
            super::velta_due_smtp_ids(t, 0),
            super::velta_due_smtp_ids(t, 0)
        );
        assert!(a.is_ok(), "{done} columns present: {a:?}");
        assert!(b.is_ok(), "{done} columns present: {b:?}");
        for col in cols {
            let name = col.split(' ').next().unwrap();
            assert!(
                t.sql.col_exists("smtp2", name).await?,
                "{done} columns present: no {name}"
            );
            t.sql
                .execute(&format!("ALTER TABLE smtp2 DROP COLUMN {name}"), ())
                .await?;
        }
    }
    Ok(())
}

""",
    ),

    dict(
        id="#898 no-relay state fields (smtp.rs)",
        file="core/src/smtp.rs",
        applied="pub(crate) velta_no_relay: bool,",
        anchor="""    pub(crate) velta_reply_code: Option<u16>,
}
""",
        where="replace",
        text="""    pub(crate) velta_reply_code: Option<u16>,

    /// An unbound row of this pass dialed every candidate and none accepted.
    /// The other unbound rows would dial the same relays, so they wait (#898).
    pub(crate) velta_no_relay: bool,

    /// Unix time of the first of the passes in a row that ended with
    /// `velta_no_relay`. The pause between them grows with it.
    pub(crate) velta_no_relay_since: Option<i64>,
}
""",
    ),
    dict(
        id="#898 no-relay pause (smtp.rs)",
        file="core/src/smtp.rs",
        applied="fn velta_no_relay_wait(",
        anchor="""/// Ids whose `next_attempt_at` has arrived. A future stamp is not a dial.
""",
        where="before",
        text="""/// Seconds until the next pass while no relay accepts a connection: as long
/// as the outage has lasted, so the pause doubles, within 30 s and the cap of
/// `velta_backoff_secs`. An IMAP login, a new message and `maybe_network`
/// still wake the loop at once (#898).
fn velta_no_relay_wait(since: i64, now: i64) -> u64 {
    let lasted = now.saturating_sub(since).clamp(30, 600);
    u64::try_from(lasted).unwrap_or(30)
}

""",
    ),
    dict(
        id="#898 one unbound miss per pass (smtp.rs)",
        file="core/src/smtp.rs",
        applied="if smtp.velta_no_relay && !velta_bound {",
        anchor="""    let velta_bound = smtp.velta_only.is_some();
    if let Err(err) = smtp
""",
        where="replace",
        text="""    let velta_bound = smtp.velta_only.is_some();
    if smtp.velta_no_relay && !velta_bound {
        return Ok(SendOutcome::NoRelayAvailable);
    }
    if let Err(err) = smtp
""",
    ),
    dict(
        id="#898 note the unbound miss (smtp.rs)",
        file="core/src/smtp.rs",
        applied="smtp.velta_no_relay |= !velta_bound",
        anchor="""        smtp.last_send_error = Some(format!("{err:#}"));
        if context.velta_known_offline() || context.get_connectivity() == Connectivity::NotConnected
""",
        where="replace",
        text="""        smtp.last_send_error = Some(format!("{err:#}"));
        smtp.velta_no_relay |= !velta_bound && smtp.velta_connect_attempts > 0;
        if context.velta_known_offline() || context.get_connectivity() == Connectivity::NotConnected
""",
    ),
    dict(
        id="#898 forget the outage while offline (smtp.rs)",
        file="core/src/smtp.rs",
        applied='connection.velta_no_relay_since = None;\n        if velta_has_queued_work',
        anchor="""    // Known-offline is an IMAP error on every relay (a failed connect or
    // maybe_network_lost), not "IO just started". Do not dial. The next
    // IMAP login or maybe_network wakes the loop. Ok() would park it without
    // a timer, so queued work also looks again by itself (#898).
    if context.velta_known_offline() {
        if velta_has_queued_work(context).await? {
""",
        where="replace",
        text="""    connection.velta_no_relay = false;
    // Known-offline is an IMAP error on every relay (a failed connect or
    // maybe_network_lost), not "IO just started". Do not dial. The next
    // IMAP login or maybe_network wakes the loop. Ok() would park it without
    // a timer, so queued work also looks again by itself (#898).
    if context.velta_known_offline() {
        connection.velta_no_relay_since = None;
        if velta_has_queued_work(context).await? {
""",
    ),
    dict(
        id="#898 growing pause, no read receipts (smtp.rs)",
        file="core/src/smtp.rs",
        applied="let look_again = if connection.velta_no_relay {",
        anchor="""    // although by slow sending, ratelimit may have been expired meanwhile,
    // do not attempt to send MDNs if ratelimited happened before on status-updates/sync:
    // instead, let the caller recall this function so that more important status-updates/sync are sent out.
    if !ratelimited {
""",
        where="replace",
        text="""    let look_again = if connection.velta_no_relay {
        let now = crate::tools::time();
        velta_no_relay_wait(*connection.velta_no_relay_since.get_or_insert(now), now)
    } else {
        connection.velta_no_relay_since = None;
        30
    };

    // although by slow sending, ratelimit may have been expired meanwhile,
    // do not attempt to send MDNs if ratelimited happened before on status-updates/sync:
    // instead, let the caller recall this function so that more important status-updates/sync are sent out.
    // An MDN would dial the relays that just refused once more (#898).
    if !ratelimited && !connection.velta_no_relay {
""",
    ),
    dict(
        id="#898 the earlier of both clocks (smtp.rs)",
        file="core/src/smtp.rs",
        applied="let secs = if connection.velta_no_relay {",
        anchor="""        let secs = u64::try_from(at.saturating_sub(crate::tools::time())).unwrap_or(1);
""",
        where="after",
        text="""        // The unbound rows have no stamp of their own.
        let secs = if connection.velta_no_relay {
            secs.min(look_again)
        } else {
            secs
        };
""",
    ),
    dict(
        id="#898 pause of unscheduled rows (smtp.rs)",
        file="core/src/smtp.rs",
        applied="return Err(VeltaDeferred(look_again).into());",
        anchor="""    if left > 0 {
        // Tried and not scheduled (offline, or no relay). Look again later.
        // Counters did not move.
        return Err(VeltaDeferred(30).into());
""",
        where="replace",
        text="""    if left > 0 || connection.velta_no_relay {
        // Tried and not scheduled (offline, or no relay). Look again later.
        // Counters did not move.
        return Err(VeltaDeferred(look_again).into());
""",
    ),
    dict(
        id="#898 SMTP outage test (smtp_tests.rs)",
        file="core/src/smtp/smtp_tests.rs",
        applied="async fn test_velta_smtp_outage_dials_once_per_pass()",
        anchor="""async fn sorted_transport_ids(t: &TestContext) -> Result<Vec<u32>> {
""",
        where="before",
        text="""/// Velta #898: SMTP is down while IMAP is up. One pass dials each relay once,
/// however many rows wait, and the pause grows with the outage up to a cap.
/// A bound row still gets its own attempt.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_smtp_outage_dials_once_per_pass() -> Result<()> {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Duration;

    let mut tcm = TestContextManager::new();
    let alice = &tcm.alice().await;
    let bob = &tcm.bob().await;
    let chat_id = alice.create_chat_id(bob).await;
    transport::add_pseudo_transport(alice, "bar@example.net").await?;

    // The SMTP server drops connections before the greeting.
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let down_port = listener.local_addr()?.port();
    let dials = std::sync::Arc::new(AtomicUsize::new(0));
    let counter = dials.clone();
    tokio::spawn(async move {
        while listener.accept().await.is_ok() {
            counter.fetch_add(1, Ordering::SeqCst);
        }
    });
    velta_use_local_servers(alice, 1, down_port).await?;
    let store = crate::scheduler::ConnectivityStore::default();
    store.set_idle(alice);
    *alice.connectivities.lock() = vec![store];

    for text in ["one", "two", "three"] {
        let mut msg = crate::message::Message::new_text(text.to_string());
        crate::chat::send_msg(alice, chat_id, &mut msg).await?;
    }
    let mdn = "INSERT INTO smtp_mdns (msg_id, from_id, rfc724_mid) VALUES (1, 1, 'a@b')";
    alice.sql.execute(mdn, ()).await?;

    let mut smtp = super::Smtp::new();
    let wait = async |smtp: &mut super::Smtp| {
        let err = super::send_smtp_messages(alice, smtp).await.unwrap_err();
        err.downcast_ref::<super::VeltaDeferred>().map(|w| w.0)
    };
    // Two relays, one dial each. The read receipt does not dial again.
    let first = wait(&mut smtp).await;
    assert_eq!(dials.swap(0, Ordering::SeqCst), 2);
    assert_eq!(first, Some(30));

    // Woken early: the pause does not grow by the number of passes.
    assert_eq!(wait(&mut smtp).await, Some(30));
    crate::tools::SystemTime::shift(Duration::from_secs(100));
    assert!(matches!(wait(&mut smtp).await, Some(100..130)));
    crate::tools::SystemTime::shift(Duration::from_secs(3600));
    assert_eq!(wait(&mut smtp).await, Some(600));
    assert_eq!(dials.swap(0, Ordering::SeqCst), 6);

    // A bound row behind them has its own counter, and its backoff is the
    // earlier wake.
    let mut bound = crate::message::Message::new_text("bound".to_string());
    crate::chat::send_msg(alice, chat_id, &mut bound).await?;
    bound
        .param
        .set(crate::param::Param::VeltaSmtpBind, "bar@example.net");
    bound.update_param(alice).await?;
    assert!(matches!(wait(&mut smtp).await, Some(1..30)));
    assert_eq!(dials.swap(0, Ordering::SeqCst), 3);
    let fails = "SELECT connect_failures_bound FROM smtp2 WHERE msg_id=?";
    assert_eq!(alice.sql.count(fails, (bound.id,)).await?, 1);

    // SMTP is back: everything goes out in one pass.
    alice.sql.execute("DELETE FROM smtp_mdns", ()).await?;
    crate::tools::SystemTime::shift(Duration::from_secs(60));
    let (smtp_port, taken) = velta_smtp_server().await?;
    velta_use_local_servers(alice, 1, smtp_port).await?;
    super::send_smtp_messages(alice, &mut smtp).await?;
    assert_eq!(taken.load(Ordering::SeqCst), 4);

    // The next outage starts from the short pause.
    smtp.disconnect();
    velta_use_local_servers(alice, 1, down_port).await?;
    let mut msg = crate::message::Message::new_text("next".to_string());
    crate::chat::send_msg(alice, chat_id, &mut msg).await?;
    assert_eq!(wait(&mut smtp).await, Some(30));
    alice.assert_warns_or_errors(&["SMTP"]).await;
    Ok(())
}

""",
    ),
    # #1095: display truncation puts the shortened preview in truncated_text
    # while msg.text (DB txt) keeps full text; has_html() covers both, so only
    # mime_modified belongs in the HTML-edit refusal.
    dict(
        id="#1095 edit truncated plain text (chat.rs send_edit_request)",
        file="core/src/chat.rs",
        applied='ensure!(!original_msg.mime_modified, "Cannot edit HTML messages");',
        anchor='    ensure!(!original_msg.has_html(), "Cannot edit HTML messages");\n',
        where="replace",
        text=(
            "    // Velta #1095: display truncation (truncated_text) leaves full text in\n"
            "    // original_msg.text; block only HTML-modified mail (mime_modified).\n"
            '    ensure!(!original_msg.mime_modified, "Cannot edit HTML messages");\n'
        ),
    ),
    dict(
        id="#1095 untruncated_plain_text getter (html.rs)",
        file="core/src/html.rs",
        applied="pub fn untruncated_plain_text(&self) -> Option<&str> {",
        anchor="    /// Set HTML part of a message that is about to be sent.\n",
        where="before",
        text=(
            "    /// Velta #1095: full DB text of a display-truncated plain-text message,\n"
            "    /// for editing prefill. `None` when text is not truncated or is\n"
            "    /// HTML-modified (`mime_modified`).\n"
            "    pub fn untruncated_plain_text(&self) -> Option<&str> {\n"
            "        if !self.mime_modified && self.truncated_text.is_some() {\n"
            "            Some(self.text.as_str())\n"
            "        } else {\n"
            "            None\n"
            "        }\n"
            "    }\n"
            "\n"
        ),
    ),
    dict(
        id="#1095 MessageObject full_text field (message.rs)",
        file="core/deltachat-jsonrpc/src/api/types/message.rs",
        applied="    full_text: Option<String>,",
        anchor="    has_html: bool,\n",
        where="after",
        text=(
            "    /// Velta #1095: full plain text for editing when display-truncated.\n"
            "    full_text: Option<String>,\n"
        ),
    ),
    dict(
        id="#1095 MessageObject full_text init (message.rs)",
        file="core/deltachat-jsonrpc/src/api/types/message.rs",
        applied="            full_text: message.untruncated_plain_text().map(str::to_owned),",
        anchor="            has_html: message.has_html(),\n",
        where="after",
        text="            full_text: message.untruncated_plain_text().map(str::to_owned),\n",
    ),
    dict(
        id="#1095 test first edit of truncated plain text (html.rs tests)",
        file="core/src/html.rs",
        applied="async fn test_velta_edit_truncated_plain_text",
        anchor='    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]\n    async fn test_cp1252_html() -> Result<()> {\n',
        where="before",
        text=r'''    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_velta_edit_truncated_plain_text() -> Result<()> {
        let mut tcm = TestContextManager::new();
        let alice = &tcm.alice().await;
        let bob = &tcm.bob().await;
        let chat = alice.create_chat(bob).await;

        let long_txt = "word ".repeat(6000);
        let sent1 = alice.send_text(chat.id, &long_txt).await;
        let m0 = Message::load_from_db(alice, sent1.sender_msg_id).await?;
        assert!(m0.truncated_text.is_some());
        assert!(m0.has_html());
        assert_eq!(m0.text, long_txt);
        assert_eq!(m0.untruncated_plain_text(), Some(m0.text.as_str()));

        let new_txt = format!("edited: {long_txt}");
        chat::send_edit_request(alice, m0.id, new_txt.clone()).await?;
        let m1 = Message::load_from_db(alice, m0.id).await?;
        assert_eq!(m1.text, new_txt);
        assert!(m1.is_edited());
        assert!(!m1.has_html());
        assert!(m1.untruncated_plain_text().is_none());

        let sent2 = alice.pop_sent_msg().await;
        let bob_m0 = bob.recv_msg(&sent1).await;
        bob.recv_msg_opt(&sent2).await;
        let bm = Message::load_from_db(bob, bob_m0.id).await?;
        assert_eq!(bm.text, new_txt);
        assert!(bm.is_edited());

        chat::send_edit_request(alice, m0.id, "short again".to_string()).await?;
        let m2 = Message::load_from_db(alice, m0.id).await?;
        assert_eq!(m2.text, "short again");

        let mut html_msg = Message::new_text("plain".to_string());
        html_msg.set_html(Some("<b>html</b>".to_string()));
        assert!(html_msg.untruncated_plain_text().is_none());
        Ok(())
    }

''',
    ),


    # ---- #1011: remaining round trips (KMP jump index, chat storage sum) ----
    dict(
        id='#1011 chat message index and storage bytes (chat.rs)',
        file='core/src/chat.rs',
        applied='pub async fn get_chat_message_index(',
        anchor="""/// One visible-message window in `(timestamp, id)` order (#799).
""",
        where='before',
        text="""/// Position of a visible message in its chat's `(timestamp, id)` order,
/// plus the chat's visible message count (#1011).
///
/// `index` is `None` when the message is not a visible row of this chat.
/// The order is the one `get_chat_msgs` returns, so the index equals
/// `get_message_ids(..).position(id)` without building that list.
pub async fn get_chat_message_index(
    context: &Context,
    chat_id: ChatId,
    msg_id: MsgId,
) -> Result<(Option<usize>, usize)> {
    let count = context
        .sql
        .count(
            "SELECT COUNT(*) FROM msgs WHERE chat_id=?1 AND hidden=0",
            (chat_id,),
        )
        .await?;
    let Some((ts, id)) = context
        .sql
        .query_row_optional(
            "SELECT timestamp, id FROM msgs WHERE id=?1 AND chat_id=?2 AND hidden=0",
            (msg_id, chat_id),
            |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)),
        )
        .await?
    else {
        return Ok((None, count));
    };
    let index = context
        .sql
        .count(
            "SELECT COUNT(*) FROM msgs
              WHERE chat_id=?1 AND hidden=0
                AND (timestamp < ?2 OR (timestamp = ?2 AND id < ?3))",
            (chat_id, ts, id),
        )
        .await?;
    Ok((Some(index), count))
}

/// Stored attachment bytes of a chat's visible messages (#1011).
///
/// Sums the same `fileBytes` that `get_messages` reports for each message
/// (`Message::get_filebytes`): the file size on disk, or the announced size
/// of a message that is not fully downloaded. A message whose size cannot
/// be read is skipped, as `get_messages` reports it as a loading error and
/// callers drop it.
pub async fn get_chat_storage_bytes(context: &Context, chat_id: ChatId) -> Result<u64> {
    let ids: Vec<MsgId> = context
        .sql
        .query_map_vec(
            "SELECT id FROM msgs WHERE chat_id=?1 AND hidden=0",
            (chat_id,),
            |row| Ok(row.get(0)?),
        )
        .await?;
    let mut total: u64 = 0;
    for msg_id in ids {
        let Ok(message) = Message::load_from_db(context, msg_id).await else {
            continue;
        };
        if let Ok(Some(bytes)) = message.get_filebytes(context).await {
            total = total.saturating_add(bytes);
        }
    }
    Ok(total)
}

""",
    ),
    dict(
        id='#1011 chat message index type (jsonrpc api.rs)',
        file='core/deltachat-jsonrpc/src/api.rs',
        applied='pub struct ChatMessageIndex',
        anchor="""#[rpc(all_positional)]
""",
        where='before',
        text="""#[derive(serde::Serialize, typescript_type_def::TypeDef, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessageIndex {
    pub index: Option<u32>,
    pub count: u32,
}

""",
    ),
    dict(
        id='#1011 chat message index and storage endpoints (jsonrpc api.rs)',
        file='core/deltachat-jsonrpc/src/api.rs',
        applied='    async fn get_chat_message_index(',
        anchor="""    /// One history window: ids plus the `get_messages` objects (#799).
""",
        where='before',
        text="""    /// Index of a message in its chat's `(timestamp, id)` order, plus the
    /// chat's visible message count (#1011). `index` is null when the
    /// message is not a visible row of the chat.
    async fn get_chat_message_index(
        &self,
        account_id: u32,
        chat_id: u32,
        msg_id: u32,
    ) -> Result<ChatMessageIndex> {
        let ctx = self.get_context(account_id).await?;
        let (index, count) =
            chat::get_chat_message_index(&ctx, ChatId::new(chat_id), MsgId::new(msg_id)).await?;
        Ok(ChatMessageIndex {
            index: index.map(|i| u32::try_from(i).unwrap_or(u32::MAX)),
            count: u32::try_from(count).unwrap_or(u32::MAX),
        })
    }

    /// Stored attachment bytes of a chat, the sum of the `fileBytes` that
    /// `get_messages` reports for its visible messages (#1011).
    async fn get_chat_storage_bytes(&self, account_id: u32, chat_id: u32) -> Result<u64> {
        let ctx = self.get_context(account_id).await?;
        chat::get_chat_storage_bytes(&ctx, ChatId::new(chat_id)).await
    }

""",
    ),

    # ---- #1122: relay health/karma follow-ups (Refs #1122). ----
    dict(
        id="#1122 network-unreachable karma weight (smtp.rs)",
        file="core/src/smtp.rs",
        applied="std::io::ErrorKind::NetworkUnreachable | std::io::ErrorKind::HostUnreachable",
        anchor="""fn velta_karma_weight_connect(err: &Error) -> Option<i32> {
    for cause in err.chain() {
        if let Some(smtp) = cause.downcast_ref::<async_smtp::error::Error>() {
            return velta_karma_weight_smtp(smtp);
        }
    }
    for cause in err.chain() {
        if let Some(io) = cause.downcast_ref::<std::io::Error>() {
            return match io.kind() {
                std::io::ErrorKind::TimedOut => Some(VELTA_KARMA_MED),
                std::io::ErrorKind::ConnectionRefused => Some(VELTA_KARMA_HEAVY),
                _ => velta_karma_weight_text(&io.to_string()),
            };
        }
    }
    velta_karma_weight_text(&format!("{err:#}"))
}
""",
        where="replace",
        text="""fn velta_karma_weight_connect(err: &Error) -> Option<i32> {
    for cause in err.chain() {
        if let Some(smtp) = cause.downcast_ref::<async_smtp::error::Error>() {
            return velta_karma_weight_smtp(smtp);
        }
    }
    for cause in err.chain() {
        if let Some(io) = cause.downcast_ref::<std::io::Error>() {
            return match io.kind() {
                std::io::ErrorKind::TimedOut => Some(VELTA_KARMA_MED),
                std::io::ErrorKind::ConnectionRefused => Some(VELTA_KARMA_HEAVY),
                // Velta #1122: errno-101 class by ErrorKind, not string. Local
                // outages still drop the note via velta_karma_flush_connect.
                std::io::ErrorKind::NetworkUnreachable | std::io::ErrorKind::HostUnreachable => {
                    Some(VELTA_KARMA_MED)
                }
                _ => velta_karma_weight_text(&io.to_string()),
            };
        }
    }
    velta_karma_weight_text(&format!("{err:#}"))
}
""",
    ),
    dict(
        id="#1122 reconnect-for-pin helper (smtp.rs)",
        file="core/src/smtp.rs",
        applied="fn velta_reconnect_for_pin(",
        anchor="""fn velta_pin_backed_off(
    connect_failed: &std::collections::BTreeMap<u32, tools::Time>,
    pin: u32,
) -> bool {
    connect_failed
        .get(&pin)
        .is_some_and(|failed_at| time_elapsed(failed_at) < VELTA_PIN_BACKOFF)
}
""",
        where="after",
        text="""
/// Velta #1122: whether a live connection on `bound` should be dropped now to
/// switch to `pin`. Only a pin with no failure entry since its last success
/// (e.g. the user just pinned it) forces a reconnect off a live connection.
/// A pin that failed before — in or past VELTA_PIN_BACKOFF — is retried on the
/// next fresh connect (velta_pin_first puts it first once backoff expires),
/// not by dropping a healthy live session mid-wake every 5 minutes.
fn velta_reconnect_for_pin(
    pin: u32,
    bound: u32,
    connect_failed: &std::collections::BTreeMap<u32, tools::Time>,
) -> bool {
    pin != bound && !connect_failed.contains_key(&pin)
}
""",
    ),
    dict(
        id="#1122 pin reconnect skips prior-failed pin (smtp.rs)",
        file="core/src/smtp.rs",
        applied="&& velta_reconnect_for_pin(pin, bound, &self.velta_connect_failed)",
        anchor="""        if let (Some(pin), Some(bound)) = (velta_pin, bound)
            && pin != bound
            && !velta_pin_backed_off(&self.velta_connect_failed, pin)
        {
""",
        where="replace",
        text="""        if let (Some(pin), Some(bound)) = (velta_pin, bound)
            && velta_reconnect_for_pin(pin, bound, &self.velta_connect_failed)
        {
""",
    ),
    dict(
        id="#1122 other-relay skips cooled (smtp.rs)",
        file="core/src/smtp.rs",
        applied="Velta #1122: skip cooled relays while another candidate remains",
        anchor="""/// Velta patch (#394): the next relay after `failed_addr`, in send order.
/// Strict pin has no other relay. With no failed address, skip the relay a
/// normal retry would use first.
pub(crate) async fn velta_other_relay(
    context: &Context,
    failed_addr: Option<&str>,
) -> Result<String> {
    if context
        .get_ui_config(VELTA_SEND_STRICT_KEY)
        .await?
        .is_some_and(|v| v.trim() == "1")
    {
        bail!("Only the pinned relay can send.");
    }
    let mut transports = velta_send_candidates(context).await?;
    let failed = failed_addr.unwrap_or("").trim().to_lowercase();
    if !failed.is_empty() {
        transports.retain(|(_, lp)| !lp.addr.eq_ignore_ascii_case(&failed));
    } else if transports.len() > 1 {
        transports.remove(0);
    }
    transports
        .first()
        .map(|(_, lp)| lp.addr.clone())
        .context("No other relay is available.")
}
""",
        where="replace",
        text="""/// Velta patch (#394): the next relay after `failed_addr`, in send order.
/// Strict pin has no other relay. With no failed address, skip the relay a
/// normal retry would use first. Skips cooled relays while an uncooled
/// candidate remains (#1122).
pub(crate) async fn velta_other_relay(
    context: &Context,
    failed_addr: Option<&str>,
) -> Result<String> {
    if context
        .get_ui_config(VELTA_SEND_STRICT_KEY)
        .await?
        .is_some_and(|v| v.trim() == "1")
    {
        bail!("Only the pinned relay can send.");
    }
    let mut transports = velta_send_candidates(context).await?;
    let failed = failed_addr.unwrap_or("").trim().to_lowercase();
    if !failed.is_empty() {
        transports.retain(|(_, lp)| !lp.addr.eq_ignore_ascii_case(&failed));
    } else if transports.len() > 1 {
        transports.remove(0);
    }
    // Velta #1122: skip cooled relays while another candidate remains (the
    // rule connect_configured applies to unbound sends). Done here, not in
    // velta_send_candidates: velta_prepare_bind treats a relay missing from
    // velta_send_candidates as unavailable and fails the bound message for
    // good, which must never happen for a cooldown that expires on its own.
    if let Ok(cooled) = velta_cooled_ids(context).await
        && !cooled.is_empty()
    {
        let kept: Vec<_> = transports
            .iter()
            .filter(|(id, _)| !cooled.contains(id))
            .cloned()
            .collect();
        if !kept.is_empty() {
            transports = kept;
        }
    }
    transports
        .first()
        .map(|(_, lp)| lp.addr.clone())
        .context("No other relay is available.")
}
""",
    ),
    dict(
        id="#1122 karma/cooldown/pin tests (smtp_tests.rs)",
        file="core/src/smtp/smtp_tests.rs",
        applied="async fn test_velta_karma_weight_network_unreachable()",
        anchor="""    super::record_failure(t, 2).await?;
    assert_eq!(sorted_transport_ids(t).await?, [1, 4, 3, 2]);

    Ok(())
}
""",
        where="after",
        text="""
/// Velta #1122: errno-101 class connect errors weigh by io::ErrorKind.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_karma_weight_network_unreachable() -> Result<()> {
    for kind in [
        std::io::ErrorKind::NetworkUnreachable,
        std::io::ErrorKind::HostUnreachable,
    ] {
        let err = anyhow::Error::from(std::io::Error::new(kind, "os error 101"));
        assert_eq!(
            super::velta_karma_weight_connect(&err),
            Some(super::VELTA_KARMA_MED),
            "{kind:?} must weigh like a timeout"
        );
    }
    Ok(())
}

/// Velta #1122: other-relay retry skips cooled relays with fallback, and a
/// cooled relay stays in velta_send_candidates so bound rows never fail early.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_other_relay_skips_cooled() -> Result<()> {
    let mut tcm = TestContextManager::new();
    let t = &tcm.unconfigured().await;
    transport::add_pseudo_transport(t, "foo@example.net").await?;
    transport::add_pseudo_transport(t, "bar@example.net").await?;
    transport::add_pseudo_transport(t, "baz@example.net").await?;

    let cands = super::velta_send_candidates(t).await?;
    let id_of = |addr: &str| {
        cands
            .iter()
            .find(|(_, lp)| lp.addr == addr)
            .map(|(id, _)| *id)
            .unwrap()
    };
    assert_eq!(
        super::velta_other_relay(t, Some("foo@example.net")).await?,
        "bar@example.net"
    );

    super::velta_karma_cool(t, id_of("bar@example.net")).await?;
    assert_eq!(
        super::velta_other_relay(t, Some("foo@example.net")).await?,
        "baz@example.net"
    );
    assert_eq!(
        super::velta_other_relay(t, None).await?,
        "baz@example.net",
        "None skips first candidate foo, then cooled bar is skipped"
    );
    assert!(
        super::velta_send_candidates(t)
            .await?
            .iter()
            .any(|(_, lp)| lp.addr == "bar@example.net"),
        "cooled relay stays in velta_send_candidates for bound availability"
    );

    super::velta_karma_cool(t, id_of("baz@example.net")).await?;
    assert_eq!(
        super::velta_other_relay(t, Some("foo@example.net")).await?,
        "bar@example.net",
        "when every remaining candidate is cooled, fall back to non-empty list"
    );
    Ok(())
}

/// Velta #1122: backoff expiry never drops a healthy live bound connection.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_reconnect_for_pin_keeps_live_bound() -> Result<()> {
    let now = crate::tools::Time::now();
    let long_ago = now - super::VELTA_PIN_BACKOFF - std::time::Duration::from_secs(1);
    let mut failed = std::collections::BTreeMap::new();

    assert!(super::velta_reconnect_for_pin(2, 1, &failed));
    assert!(!super::velta_reconnect_for_pin(2, 2, &failed));

    failed.insert(2, now);
    assert!(!super::velta_reconnect_for_pin(2, 1, &failed));

    failed.insert(2, long_ago);
    assert!(!super::velta_reconnect_for_pin(2, 1, &failed));
    Ok(())
}
""",
    ),
    # ---- Velta #1128 (Refs #1122, #1106): apply paused-transport toggles to running IO
    dict(
        id="#1128 SchedulerState debounce generation (scheduler.rs)",
        file="core/src/scheduler.rs",
        applied="pub(crate) velta_transport_apply_gen: std::sync::atomic::AtomicU64,",
        anchor="""    velta_smtp_kick: tokio::sync::Notify,""",
        where="replace",
        text="""    velta_smtp_kick: tokio::sync::Notify,
    /// Velta #1128: generation counter debouncing IO apply on paused-transport set changes.
    pub(crate) velta_transport_apply_gen: std::sync::atomic::AtomicU64,""",
    ),
    dict(
        id="#1128 velta_set_transport_enabled debounced IO apply (transport.rs)",
        file="core/src/transport.rs",
        applied="Velta #1128: apply paused-transport set changes to a running scheduler.",
        anchor="""/// Velta patch (#24, #189): pause (`enabled = false`) or resume a transport.
/// Pausing keeps the transport configured: sends exclude it immediately and
/// fetch skips it at the next IO start; stored mail and the config stay.
/// Unknown addresses are stored verbatim and stay inert until one exists.
pub async fn velta_set_transport_enabled(
    context: &Context,
    addr: &str,
    enabled: bool,
) -> Result<()> {
    let addr = addr.trim().to_lowercase();
    anyhow::ensure!(!addr.is_empty(), "empty transport address");
    let mut disabled = velta_disabled_transports(context).await?;
    if enabled {
        disabled.retain(|a| a != &addr);
    } else if !disabled.contains(&addr) {
        disabled.push(addr);
    }
    let json = serde_json::to_string(&disabled)?;
    context
        .set_ui_config(VELTA_DISABLED_TRANSPORTS_KEY, Some(&json))
        .await?;
    Ok(())
}""",
        where="replace",
        text="""/// Velta patch (#24, #189): pause (`enabled = false`) or resume a transport.
/// Pausing keeps the transport configured: sends exclude it immediately and
/// inbox loops drop it on the debounced IO apply below while IO is running.
/// Stored mail and the config stay; unknown addresses stay inert until one exists.
pub async fn velta_set_transport_enabled(
    context: &Context,
    addr: &str,
    enabled: bool,
) -> Result<()> {
    let addr = addr.trim().to_lowercase();
    anyhow::ensure!(!addr.is_empty(), "empty transport address");
    let mut disabled = velta_disabled_transports(context).await?;
    let before = disabled.clone();
    if enabled {
        disabled.retain(|a| a != &addr);
    } else if !disabled.contains(&addr) {
        disabled.push(addr);
    }
    if disabled == before {
        return Ok(());
    }
    let json = serde_json::to_string(&disabled)?;
    context
        .set_ui_config(VELTA_DISABLED_TRANSPORTS_KEY, Some(&json))
        .await?;

    // Velta #1128: apply paused-transport set changes to a running scheduler.
    // Inbox loops are built at IO start from the disabled set; restart IO
    // once after a short debounce so a batch of pool actions or rapid user
    // toggles coalesces into one apply, and never start IO that is stopped.
    let apply_gen = context
        .scheduler
        .velta_transport_apply_gen
        .fetch_add(1, Ordering::SeqCst)
        + 1;
    let ctx = context.clone();
    tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        if apply_gen
            == ctx
                .scheduler
                .velta_transport_apply_gen
                .load(Ordering::SeqCst)
        {
            ctx.restart_io_if_running().await;
        }
    });
    Ok(())
}""",
    ),
    dict(
        id="#1128 debounced transport IO apply test (scheduler.rs)",
        file="core/src/scheduler.rs",
        applied="Velta #1128: debounced apply of paused-transport toggles on running IO.",
        anchor="""#[derive(Debug)]
struct ImapConnectionHandlers {
    connection: Imap,
    stop_token: CancellationToken,
}""",
        where="replace",
        text="""#[derive(Debug)]
struct ImapConnectionHandlers {
    connection: Imap,
    stop_token: CancellationToken,
}

// Velta #1128: debounced apply of paused-transport toggles on running IO.
#[cfg(test)]
mod velta_io_apply_tests {
    use crate::context::Context;

    use super::{InnerSchedulerState, Ordering};

    async fn inbox_present(context: &Context, addr: &str) -> bool {
        let inner = context.scheduler.inner.read().await;
        match &*inner {
            InnerSchedulerState::Started(sched) => {
                sched.boxes().any(|b| b.addr.eq_ignore_ascii_case(addr))
            }
            _ => false,
        }
    }

    async fn wait_for_inbox(context: &Context, addr: &str, present: bool) -> bool {
        for _ in 0..200 {
            if inbox_present(context, addr).await == present {
                return true;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        false
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_velta_transport_toggle_applies_to_running_io() -> anyhow::Result<()> {
        use crate::test_utils::TestContext;
        use crate::transport;

        let t = TestContext::new_alice().await;
        let addr = transport::ConfiguredLoginParam::load_all(&t)
            .await?
            .into_iter()
            .next()
            .map(|(_, lp)| lp.addr)
            .expect("alice has a transport");

        t.start_io().await;
        assert!(t.scheduler.is_running().await);
        assert!(wait_for_inbox(&t, &addr, true).await);

        transport::velta_set_transport_enabled(&t, &addr, false).await?;
        assert!(
            wait_for_inbox(&t, &addr, false).await,
            "paused transport removed from inbox loops"
        );
        assert!(t.scheduler.is_running().await);

        let apply_gen_before = t.scheduler.velta_transport_apply_gen.load(Ordering::SeqCst);
        transport::velta_set_transport_enabled(&t, &addr, false).await?;
        assert_eq!(
            t.scheduler.velta_transport_apply_gen.load(Ordering::SeqCst),
            apply_gen_before,
            "unchanged toggle must not schedule an IO apply"
        );

        transport::velta_set_transport_enabled(&t, &addr, true).await?;
        assert!(
            wait_for_inbox(&t, &addr, true).await,
            "resumed transport back in inbox loops"
        );

        t.stop_io().await;
        transport::velta_set_transport_enabled(&t, &addr, false).await?;
        tokio::time::sleep(std::time::Duration::from_millis(700)).await;
        assert!(
            !t.scheduler.is_running().await,
            "stopped IO stays stopped after toggle"
        );
        t.assert_warns_or_errors(&[
            "No IMAP connection candidates provided",
            "IMAP got rate limited",
        ])
        .await;
        Ok(())
    }
}""",
    ),
    # ---- Velta #1128 follow-up: atomic restart + accurate IO-apply docs
    dict(
        id="#1128 SchedulerState::restart atomic under one write lock (scheduler.rs)",
        file="core/src/scheduler.rs",
        applied="// Velta #1128: hold one write lock across stop+start",
        anchor="""    /// Restarts the scheduler, only if it is running.
    pub(crate) async fn restart(&self, context: &Context) {
        info!(context, "restarting IO");
        if self.is_running().await {
            self.stop(context).await;
            self.start(context).await;
        }
    }""",
        where="replace",
        text="""    /// Restarts the scheduler, only if it is running.
    pub(crate) async fn restart(&self, context: &Context) {
        info!(context, "restarting IO");
        // Velta #1128: hold one write lock across stop+start so a concurrent
        // stop() cannot land between them and be undone by our start().
        let mut inner = self.inner.write().await;
        if matches!(*inner, InnerSchedulerState::Started(_)) {
            Self::do_stop(&mut inner, context, InnerSchedulerState::Stopped).await;
            Self::do_start(&mut inner, context).await;
        }
        context.update_connectivities(&inner);
    }""",
    ),
    dict(
        id="#1128 Scheduler::start paused-toggle comment (scheduler.rs)",
        file="core/src/scheduler.rs",
        applied="// them updates running inbox loops via a debounced IO restart (#1128).",
        anchor="        // takes effect at the next IO start. Sends exclude them immediately.",
        where="replace",
        text="        // them updates running inbox loops via a debounced IO restart (#1128).",
    ),
    dict(
        id="#1128 set_transport_enabled jsonrpc doc (api.rs)",
        file="core/deltachat-jsonrpc/src/api.rs",
        applied="/// inbox loops apply the change after a short debounced restart (#1128).",
        anchor="""    /// Velta #24 (#189): pause or resume a transport. A paused transport
    /// keeps its address and stored mail but sends nothing and is not
    /// fetched at the next IO start. Fully reversible.""",
        where="replace",
        text="""    /// Velta #24 (#189): pause or resume a transport. A paused transport
    /// keeps its address and stored mail but sends nothing; on running IO
    /// inbox loops apply the change after a short debounced restart (#1128).
    /// Fully reversible.""",
    ),
    dict(
        id='#1179 backup encryption hunk imex.rs #1',
        file='core/src/imex.rs',
        applied='    ImportBackup = 12,\n\n',
        anchor=r"""    ImportBackup = 12,
}
""",
        where='replace',
        text=r"""    ImportBackup = 12,

    /// Export a fully encrypted backup archive to the directory given as `path`.
    ///
    /// Unlike [`ImexMode::ExportBackup`], which keeps attachments as plaintext entries
    /// inside the TAR for interoperability, this encrypts the whole archive stream
    /// (inner SQLCipher-encrypted database plus attachments) with a key derived from
    /// the required non-empty `passphrase` (Argon2id) using AES-256-GCM chunk records.
    /// Import with [`ImexMode::ImportBackup`] or `import_backup`, which auto-detects
    /// this format. Output file keeps the `delta-chat-backup-*.tar` name so backup
    /// discovery finds it; contents are an authenticated encrypted container.
    ExportEncryptedBackup = 13,
}
""",
    ),
    dict(
        id='#1179 backup encryption hunk imex.rs #2',
        file='core/src/imex.rs',
        applied='            ImexMode::ExportEncryptedBackup => "Export",\n',
        anchor=r"""            ImexMode::ExportSelfKeys | ImexMode::ExportBackup => "Export",
            ImexMode::ImportSelfKeys | ImexMode::ImportBackup => "Import",
""",
        where='replace',
        text=r"""            ImexMode::ExportSelfKeys | ImexMode::ExportBackup => "Export",
            ImexMode::ExportEncryptedBackup => "Export",
            ImexMode::ImportSelfKeys | ImexMode::ImportBackup => "Import",
""",
    ),
    dict(
        id='#1179 backup encryption hunk imex.rs #3',
        file='core/src/imex.rs',
        applied='        ImexMode::ExportEncryptedBackup => {\n',
        anchor=r"""            export_backup(context, path, passphrase.unwrap_or_default()).await
        }
""",
        where='replace',
        text=r"""            export_backup(context, path, passphrase.unwrap_or_default()).await
        }
        ImexMode::ExportEncryptedBackup => {
            export_encrypted_backup(context, path, passphrase.unwrap_or_default()).await
        }
""",
    ),
    dict(
        id='#1179 backup encryption hunk imex.rs #4',
        file='core/src/imex.rs',
        applied='    let is_encrypted = {\n',
        anchor=r"""        "Cannot import backup, IO is running"
    );

    import_backup_stream_inner(context, backup_file, file_size, passphrase)
""",
        where='replace',
        text=r"""        "Cannot import backup, IO is running"
    );

    use tokio::io::AsyncBufReadExt as _;
    let mut reader = tokio::io::BufReader::new(backup_file);
    let is_encrypted = {
        let head = reader.fill_buf().await?;
        head.starts_with(ENCRYPTED_BACKUP_MAGIC.as_slice())
    };
    let backup_file = if is_encrypted {
        EncryptedOrPlainReader::Decrypted(Box::new(
            EncryptedBackupStreamReader::new(reader, passphrase.clone())
                .await
                .context("cannot open encrypted backup")?,
        ))
    } else {
        EncryptedOrPlainReader::Plain(reader)
    };

    import_backup_stream_inner(context, backup_file, file_size, passphrase)
""",
    ),
    dict(
        id='#1179 backup encryption hunk imex.rs #5',
        file='core/src/imex.rs',
        applied='    aad.push(flags);\n',
        anchor=r"""
/// Exports the database to *dest*, encrypted using *passphrase*.
""",
        where='replace',
        text='\n// Fully encrypted backup container (#1179), format version 1:\n// Header (40 B): magic(16) | salt(16) | nonce_prefix(8).\n// Chunk record: flags(1, bit0=LAST) | ct_len u32 BE | ct (AES-256-GCM + 16 B tag).\n// Key: Argon2id(passphrase, salt, m=19456 KiB, t=2, p=1) -> 32 B.\n// Chunk nonce: nonce_prefix(8) | chunk_index u32 BE; AAD: header(40) | index u32 BE | flags(1).\n// Inner plaintext is the standard backup TAR (SQLCipher DB encrypted with the same\n// passphrase + attachments), so import reuses the standard TAR import path once\n// the outer stream is authenticated and decrypted. Plaintext tar/blobs never touch disk.\nconst ENCRYPTED_BACKUP_MAGIC: &[u8; 16] = b"VELTA-ENC-TAR01\\0";\nconst ENCRYPTED_BACKUP_HEADER_LEN: usize = 40;\nconst ENCRYPTED_BACKUP_CHUNK_SIZE: usize = 65_536;\nconst ENCRYPTED_BACKUP_TAG_LEN: usize = 16;\nconst ENCRYPTED_BACKUP_MAX_RECORD_CT: usize = 65_552;\nconst ENCRYPTED_BACKUP_FLAG_LAST: u8 = 1;\n\nfn derive_encrypted_backup_key(passphrase: &str, salt: &[u8]) -> Result<[u8; 32]> {\n    use argon2::{Algorithm, Argon2, Params, Version};\n    let params = Params::new(19_456, 2, 1, Some(32))\n        .map_err(|e| anyhow::anyhow!("encrypted backup KDF params: {e}"))?;\n    let argon = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);\n    let mut key = [0u8; 32];\n    argon\n        .hash_password_into(passphrase.as_bytes(), salt, &mut key)\n        .map_err(|e| anyhow::anyhow!("encrypted backup passphrase KDF failed: {e}"))?;\n    Ok(key)\n}\n\nfn encrypted_backup_chunk_inputs(\n    header_bytes: &[u8],\n    nonce_prefix: &[u8],\n    index: u32,\n    flags: u8,\n) -> (Vec<u8>, Vec<u8>) {\n    let mut nonce = Vec::with_capacity(12);\n    nonce.extend_from_slice(nonce_prefix);\n    nonce.extend_from_slice(&index.to_be_bytes());\n    let mut aad = Vec::with_capacity(header_bytes.len().saturating_add(5));\n    aad.extend_from_slice(header_bytes);\n    aad.extend_from_slice(&index.to_be_bytes());\n    aad.push(flags);\n    (nonce, aad)\n}\n\nasync fn read_backup_chunk<R: AsyncRead + Unpin>(\n    reader: &mut R,\n    buf: &mut [u8],\n) -> std::io::Result<usize> {\n    use tokio::io::AsyncReadExt as _;\n    let target = buf.len();\n    let mut filled = 0usize;\n    while filled < target {\n        let slice = buf.get_mut(filled..).unwrap_or(&mut []);\n        let n = reader.read(slice).await?;\n        if n == 0 {\n            break;\n        }\n        filled = filled.saturating_add(n);\n    }\n    Ok(filled)\n}\n\nasync fn encrypt_backup_stream_to_file(\n    reader: tokio::io::DuplexStream,\n    file: File,\n    cipher: aes_gcm::Aes256Gcm,\n    header_bytes: Vec<u8>,\n    nonce_prefix: Vec<u8>,\n) -> Result<()> {\n    use aes_gcm::aead::{Aead as _, Payload};\n    use tokio::io::AsyncWriteExt as _;\n\n    let mut reader = reader;\n    let mut writer = tokio::io::BufWriter::new(file);\n    writer.write_all(&header_bytes).await?;\n\n    let mut current = vec![0u8; ENCRYPTED_BACKUP_CHUNK_SIZE];\n    let mut next = vec![0u8; ENCRYPTED_BACKUP_CHUNK_SIZE];\n    let mut cur_len = read_backup_chunk(&mut reader, &mut current).await?;\n    let mut index: u32 = 0;\n\n    loop {\n        let next_len = if cur_len < ENCRYPTED_BACKUP_CHUNK_SIZE {\n            0\n        } else {\n            read_backup_chunk(&mut reader, &mut next).await?\n        };\n        let is_last = next_len == 0;\n        let flags = if is_last {\n            ENCRYPTED_BACKUP_FLAG_LAST\n        } else {\n            0\n        };\n        let plain = current.get(..cur_len).unwrap_or(&[]);\n        let (nonce, aad) =\n            encrypted_backup_chunk_inputs(&header_bytes, &nonce_prefix, index, flags);\n        let ct = cipher\n            .encrypt(\n                aes_gcm::Nonce::from_slice(&nonce),\n                Payload {\n                    msg: plain,\n                    aad: &aad,\n                },\n            )\n            .map_err(|_| anyhow::anyhow!("encrypted backup chunk encryption failed"))?;\n        let ct_len = u32::try_from(ct.len()).context("encrypted backup record too large")?;\n        let mut rec_hdr = Vec::with_capacity(5);\n        rec_hdr.push(flags);\n        rec_hdr.extend_from_slice(&ct_len.to_be_bytes());\n        writer.write_all(&rec_hdr).await?;\n        writer.write_all(&ct).await?;\n\n        if is_last {\n            break;\n        }\n        index = index\n            .checked_add(1)\n            .context("encrypted backup has too many chunks")?;\n        std::mem::swap(&mut current, &mut next);\n        cur_len = next_len;\n    }\n    writer.flush().await?;\n    writer.shutdown().await?;\n    Ok(())\n}\n\n/// Exports a fully encrypted backup archive (database and attachments protected).\nasync fn export_encrypted_backup(context: &Context, dir: &Path, passphrase: String) -> Result<()> {\n    use aes_gcm::{Aes256Gcm, KeyInit as _};\n\n    ensure!(\n        !passphrase.is_empty(),\n        "encrypted backup requires a non-empty passphrase"\n    );\n\n    key::ensure_secret_key_exists(context)\n        .await\n        .context("Cannot create private key or private key not available")?;\n    create_folder(context, dir).await?;\n\n    let now = time();\n    let fingerprint = self_fingerprint(context).await?;\n    let (temp_db_path, temp_path, dest_path) = get_next_backup_path(dir, fingerprint, now)?;\n    let temp_db_path = TempPathGuard::new(temp_db_path);\n    let temp_path = TempPathGuard::new(temp_path);\n\n    export_database(context, &temp_db_path, passphrase.clone())\n        .await\n        .context("could not export database")?;\n\n    let blobdir = BlobDirContents::new(context).await?;\n    let mut file_size = temp_db_path.metadata()?.len();\n    for blob in blobdir.iter() {\n        file_size = file_size.saturating_add(blob.plaintext_len(context)?);\n    }\n\n    let salt: [u8; 16] = rand::random();\n    let nonce_prefix: [u8; 8] = rand::random();\n    let mut header_bytes = Vec::with_capacity(ENCRYPTED_BACKUP_HEADER_LEN);\n    header_bytes.extend_from_slice(ENCRYPTED_BACKUP_MAGIC);\n    header_bytes.extend_from_slice(&salt);\n    header_bytes.extend_from_slice(&nonce_prefix);\n    ensure!(\n        header_bytes.len() == ENCRYPTED_BACKUP_HEADER_LEN,\n        "encrypted backup header size mismatch"\n    );\n\n    let salt_for_kdf = salt.to_vec();\n    let kdf_pass = passphrase.clone();\n    let mut key =\n        tokio::task::spawn_blocking(move || derive_encrypted_backup_key(&kdf_pass, &salt_for_kdf))\n            .await\n            .context("encrypted backup KDF task failed")??;\n    let cipher = Aes256Gcm::new_from_slice(key.as_slice())\n        .map_err(|_| anyhow::anyhow!("invalid encrypted backup key"))?;\n    key.fill(0);\n\n    info!(\n        context,\n        "Fully encrypted backup \'{}\' to \'{}\'.",\n        context.get_dbfile().display(),\n        dest_path.display(),\n    );\n\n    let (tx_pipe, rx_pipe) = tokio::io::duplex(262_144);\n    let file = File::create(&temp_path).await?;\n    let pump = tokio::spawn(encrypt_backup_stream_to_file(\n        rx_pipe,\n        file,\n        cipher,\n        header_bytes,\n        nonce_prefix.to_vec(),\n    ));\n\n    let export_res =\n        export_backup_stream(context, &temp_db_path, blobdir, tx_pipe, file_size).await;\n    match export_res {\n        Ok(()) => {\n            let pump_res = pump\n                .await\n                .context("encrypted backup encryption task failed")?;\n            pump_res?;\n            fs::rename(temp_path, &dest_path).await?;\n            context.emit_event(EventType::ImexFileWritten(dest_path));\n            Ok(())\n        }\n        Err(err) => {\n            let _ = pump.await;\n            Err(err).context("Exporting encrypted backup to file failed")\n        }\n    }\n}\n\nenum EncryptedBackupStage {\n    Header,\n    Body,\n    VerifyEof,\n    Done,\n}\n\nstruct EncryptedBackupStreamReader<R> {\n    inner: R,\n    cipher: aes_gcm::Aes256Gcm,\n    header_bytes: Vec<u8>,\n    nonce_prefix: Vec<u8>,\n    next_index: u32,\n    stage: EncryptedBackupStage,\n    hdr: [u8; 5],\n    hdr_pos: usize,\n    cur_flags: u8,\n    record: Vec<u8>,\n    rec_pos: usize,\n    plain: Vec<u8>,\n    pos: usize,\n    last_seen: bool,\n}\n\nimpl<R: AsyncRead + Unpin> EncryptedBackupStreamReader<R> {\n    async fn new(reader: R, passphrase: String) -> Result<Self> {\n        use aes_gcm::KeyInit as _;\n        use tokio::io::AsyncReadExt as _;\n\n        let mut reader = reader;\n        let mut header = vec![0u8; ENCRYPTED_BACKUP_HEADER_LEN];\n        reader\n            .read_exact(&mut header)\n            .await\n            .context("encrypted backup header is truncated")?;\n        ensure!(\n            header.starts_with(ENCRYPTED_BACKUP_MAGIC.as_slice()),\n            "not an encrypted backup archive"\n        );\n        let salt = header\n            .get(16..32)\n            .map(|s| s.to_vec())\n            .context("encrypted backup header salt missing")?;\n        let nonce_prefix = header\n            .get(32..40)\n            .map(|s| s.to_vec())\n            .context("encrypted backup header nonce missing")?;\n\n        let mut key =\n            tokio::task::spawn_blocking(move || derive_encrypted_backup_key(&passphrase, &salt))\n                .await\n                .context("encrypted backup KDF task failed")??;\n        let cipher = aes_gcm::Aes256Gcm::new_from_slice(key.as_slice())\n            .map_err(|_| anyhow::anyhow!("invalid encrypted backup key"))?;\n        key.fill(0);\n\n        let mut this = Self {\n            inner: reader,\n            cipher,\n            header_bytes: header,\n            nonce_prefix,\n            next_index: 0,\n            stage: EncryptedBackupStage::Header,\n            hdr: [0u8; 5],\n            hdr_pos: 0,\n            cur_flags: 0,\n            record: Vec::new(),\n            rec_pos: 0,\n            plain: Vec::new(),\n            pos: 0,\n            last_seen: false,\n        };\n        // Authenticate and decrypt the first chunk before any tar/DB import runs,\n        // so a wrong passphrase fails without touching blobdir or current DB.\n        let _has_first = std::future::poll_fn(|cx| this.poll_next_plain(cx))\n            .await\n            .context("cannot decrypt encrypted backup")?;\n        Ok(this)\n    }\n\n    /// Loads the next non-empty plaintext chunk into `self.plain`; false at clean EOF.\n    /// Call only when the previous chunk is fully consumed (`pos >= plain.len()`).\n    fn poll_next_plain(\n        &mut self,\n        cx: &mut std::task::Context<\'_>,\n    ) -> std::task::Poll<std::io::Result<bool>> {\n        use aes_gcm::aead::{Aead as _, Payload};\n\n        loop {\n            match self.stage {\n                EncryptedBackupStage::Done => {\n                    return std::task::Poll::Ready(Ok(false));\n                }\n                EncryptedBackupStage::VerifyEof => {\n                    let mut extra = [0u8; 1];\n                    let mut rb = ReadBuf::new(&mut extra);\n                    match Pin::new(&mut self.inner).poll_read(cx, &mut rb) {\n                        std::task::Poll::Pending => return std::task::Poll::Pending,\n                        std::task::Poll::Ready(Err(e)) => {\n                            self.stage = EncryptedBackupStage::Done;\n                            return std::task::Poll::Ready(Err(e));\n                        }\n                        std::task::Poll::Ready(Ok(())) => {\n                            self.stage = EncryptedBackupStage::Done;\n                            if rb.filled().is_empty() {\n                                return std::task::Poll::Ready(Ok(false));\n                            }\n                            return std::task::Poll::Ready(Err(std::io::Error::new(\n                                std::io::ErrorKind::InvalidData,\n                                "trailing data after encrypted backup end",\n                            )));\n                        }\n                    }\n                }\n                EncryptedBackupStage::Header => {\n                    while self.hdr_pos < self.hdr.len() {\n                        let start = self.hdr_pos;\n                        let dst = self.hdr.get_mut(start..).unwrap_or(&mut []);\n                        let mut rb = ReadBuf::new(dst);\n                        match Pin::new(&mut self.inner).poll_read(cx, &mut rb) {\n                            std::task::Poll::Pending => return std::task::Poll::Pending,\n                            std::task::Poll::Ready(Err(e)) => {\n                                self.stage = EncryptedBackupStage::Done;\n                                return std::task::Poll::Ready(Err(e));\n                            }\n                            std::task::Poll::Ready(Ok(())) => {\n                                let n = rb.filled().len();\n                                if n == 0 {\n                                    self.stage = EncryptedBackupStage::Done;\n                                    return std::task::Poll::Ready(Err(std::io::Error::new(\n                                        std::io::ErrorKind::UnexpectedEof,\n                                        "truncated encrypted backup record header",\n                                    )));\n                                }\n                                self.hdr_pos = self.hdr_pos.saturating_add(n);\n                            }\n                        }\n                    }\n                    let flags = self.hdr.first().copied().unwrap_or(2);\n                    let len_arr: [u8; 4] = self\n                        .hdr\n                        .get(1..5)\n                        .and_then(|s| s.try_into().ok())\n                        .unwrap_or([0; 4]);\n                    let ct_len = usize::try_from(u32::from_be_bytes(len_arr)).unwrap_or(usize::MAX);\n                    if flags > ENCRYPTED_BACKUP_FLAG_LAST\n                        || !(ENCRYPTED_BACKUP_TAG_LEN..=ENCRYPTED_BACKUP_MAX_RECORD_CT)\n                            .contains(&ct_len)\n                        || (flags == 0 && ct_len != ENCRYPTED_BACKUP_MAX_RECORD_CT)\n                    {\n                        self.stage = EncryptedBackupStage::Done;\n                        return std::task::Poll::Ready(Err(std::io::Error::new(\n                            std::io::ErrorKind::InvalidData,\n                            "invalid encrypted backup record header",\n                        )));\n                    }\n                    self.cur_flags = flags;\n                    self.record.clear();\n                    self.record.resize(ct_len, 0);\n                    self.rec_pos = 0;\n                    self.stage = EncryptedBackupStage::Body;\n                }\n                EncryptedBackupStage::Body => {\n                    while self.rec_pos < self.record.len() {\n                        let start = self.rec_pos;\n                        let dst = self.record.get_mut(start..).unwrap_or(&mut []);\n                        let mut rb = ReadBuf::new(dst);\n                        match Pin::new(&mut self.inner).poll_read(cx, &mut rb) {\n                            std::task::Poll::Pending => return std::task::Poll::Pending,\n                            std::task::Poll::Ready(Err(e)) => {\n                                self.stage = EncryptedBackupStage::Done;\n                                return std::task::Poll::Ready(Err(e));\n                            }\n                            std::task::Poll::Ready(Ok(())) => {\n                                let n = rb.filled().len();\n                                if n == 0 {\n                                    self.stage = EncryptedBackupStage::Done;\n                                    return std::task::Poll::Ready(Err(std::io::Error::new(\n                                        std::io::ErrorKind::UnexpectedEof,\n                                        "truncated encrypted backup record body",\n                                    )));\n                                }\n                                self.rec_pos = self.rec_pos.saturating_add(n);\n                            }\n                        }\n                    }\n                    let index = self.next_index;\n                    let (nonce, aad) = encrypted_backup_chunk_inputs(\n                        &self.header_bytes,\n                        &self.nonce_prefix,\n                        index,\n                        self.cur_flags,\n                    );\n                    let next_index = match index.checked_add(1) {\n                        Some(i) => i,\n                        None => {\n                            self.stage = EncryptedBackupStage::Done;\n                            return std::task::Poll::Ready(Err(std::io::Error::new(\n                                std::io::ErrorKind::InvalidData,\n                                "encrypted backup chunk index overflow",\n                            )));\n                        }\n                    };\n                    match self.cipher.decrypt(\n                        aes_gcm::Nonce::from_slice(&nonce),\n                        Payload {\n                            msg: self.record.as_slice(),\n                            aad: &aad,\n                        },\n                    ) {\n                        Ok(pt) => {\n                            self.next_index = next_index;\n                            self.last_seen = self.cur_flags == ENCRYPTED_BACKUP_FLAG_LAST;\n                            self.plain = pt;\n                            self.pos = 0;\n                            self.stage = if self.last_seen {\n                                EncryptedBackupStage::VerifyEof\n                            } else {\n                                self.hdr_pos = 0;\n                                EncryptedBackupStage::Header\n                            };\n                            if !self.plain.is_empty() {\n                                return std::task::Poll::Ready(Ok(true));\n                            }\n                        }\n                        Err(_) => {\n                            self.stage = EncryptedBackupStage::Done;\n                            return std::task::Poll::Ready(Err(std::io::Error::new(\n                                std::io::ErrorKind::InvalidData,\n                                "encrypted backup authentication failed (wrong passphrase or corrupted file)",\n                            )));\n                        }\n                    }\n                }\n            }\n        }\n    }\n}\n\nimpl<R: AsyncRead + Unpin> AsyncRead for EncryptedBackupStreamReader<R> {\n    fn poll_read(\n        self: Pin<&mut Self>,\n        cx: &mut std::task::Context<\'_>,\n        out: &mut ReadBuf<\'_>,\n    ) -> std::task::Poll<std::io::Result<()>> {\n        let this = self.get_mut();\n        while this.pos >= this.plain.len() {\n            match this.poll_next_plain(cx) {\n                std::task::Poll::Pending => return std::task::Poll::Pending,\n                std::task::Poll::Ready(Err(e)) => return std::task::Poll::Ready(Err(e)),\n                std::task::Poll::Ready(Ok(false)) => return std::task::Poll::Ready(Ok(())),\n                std::task::Poll::Ready(Ok(true)) => {}\n            }\n        }\n        if out.remaining() == 0 {\n            return std::task::Poll::Ready(Ok(()));\n        }\n        let n = this\n            .plain\n            .len()\n            .saturating_sub(this.pos)\n            .min(out.remaining());\n        let end = this.pos.saturating_add(n);\n        if let Some(src) = this.plain.get(this.pos..end) {\n            out.put_slice(src);\n        }\n        this.pos = end;\n        std::task::Poll::Ready(Ok(()))\n    }\n}\n\nenum EncryptedOrPlainReader<R> {\n    Plain(tokio::io::BufReader<R>),\n    Decrypted(Box<EncryptedBackupStreamReader<tokio::io::BufReader<R>>>),\n}\n\nimpl<R: AsyncRead + Unpin> AsyncRead for EncryptedOrPlainReader<R> {\n    fn poll_read(\n        self: Pin<&mut Self>,\n        cx: &mut std::task::Context<\'_>,\n        buf: &mut ReadBuf<\'_>,\n    ) -> std::task::Poll<std::io::Result<()>> {\n        match self.get_mut() {\n            Self::Plain(r) => Pin::new(r).poll_read(cx, buf),\n            Self::Decrypted(r) => Pin::new(r.as_mut()).poll_read(cx, buf),\n        }\n    }\n}\n\n/// Exports the database to *dest*, encrypted using *passphrase*.\n',
    ),
    dict(
        id='#1179 backup encryption hunk imex.rs #6',
        file='core/src/imex.rs',
        applied='        for i in 0..40 {\n',
        anchor=r"""
    /// Tests importing a backup from Delta Chat 1.30.3 for Android (core v1.86.0).
""",
        where='replace',
        text=r"""
    fn bytes_contain(haystack: &[u8], needle: &[u8]) -> bool {
        !needle.is_empty() && haystack.windows(needle.len()).any(|w| w == needle)
    }

    async fn decrypt_all_ok(path: &Path, pass: &str) -> bool {
        use tokio::io::AsyncReadExt as _;
        let f = tokio::fs::File::open(path).await.unwrap();
        match EncryptedBackupStreamReader::new(f, pass.to_string()).await {
            Ok(mut reader) => {
                let mut out = Vec::new();
                reader.read_to_end(&mut out).await.is_ok() && !out.is_empty()
            }
            Err(_) => false,
        }
    }

    async fn count_blob_files_with_bytes(ctx: &Context, needle: &[u8]) -> usize {
        let mut count = 0;
        let mut dir = tokio::fs::read_dir(ctx.get_blobdir()).await.unwrap();
        while let Some(entry) = dir.next_entry().await.unwrap() {
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            if let Ok(reader) = crate::blob::open_blob(ctx, &path)
                && let Ok(bytes) = reader.read_all()
                && bytes == needle
            {
                count += 1;
            }
        }
        count
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_fully_encrypted_backup_hides_attachments_and_restores() -> Result<()> {
        let mut tcm = TestContextManager::new();
        let alice = tcm.alice().await;
        let bob = tcm.bob().await;
        let chat_id = alice.create_chat_id(&bob).await;

        let secret_blob: Vec<u8> = (0..32_768).map(|_| rand::random::<u8>()).collect();
        let needle = &secret_blob[..256];
        let mut msg = crate::message::Message::new(crate::message::Viewtype::File);
        msg.set_text("attachment carrier".to_string());
        msg.set_file_from_bytes(&alice, "secret-payload.bin", &secret_blob)?;
        crate::chat::send_msg(&alice, chat_id, &mut msg).await?;
        for i in 0..40 {
            crate::chat::send_text_msg(&alice, chat_id, format!("filler message {i}")).await?;
        }

        // Baseline: interoperable TAR still writes attachment plaintext.
        let std_dir = tempfile::tempdir()?;
        imex(
            &alice,
            ImexMode::ExportBackup,
            std_dir.path(),
            Some("tar-pass".into()),
        )
        .await?;
        let std_backup = has_backup(&alice, std_dir.path()).await?;
        assert!(std_backup.ends_with(".tar"));
        let std_bytes = tokio::fs::read(&std_backup).await?;
        assert!(bytes_contain(&std_bytes, DBFILE_BACKUP_NAME.as_bytes()));
        assert!(
            bytes_contain(&std_bytes, needle),
            "standard TAR baseline keeps attachment plaintext"
        );

        // Standard TAR still imports through ImportBackup with its passphrase.
        let std_restore = tcm.unconfigured().await;
        imex(
            &std_restore,
            ImexMode::ImportBackup,
            Path::new(&std_backup),
            Some("tar-pass".into()),
        )
        .await?;
        assert!(std_restore.is_configured().await?);

        // Fully encrypted option: nothing plaintext of inner TAR/blobs leaks.
        let enc_dir = tempfile::tempdir()?;
        imex(
            &alice,
            ImexMode::ExportEncryptedBackup,
            enc_dir.path(),
            Some("full-archive-pass".into()),
        )
        .await?;
        let enc_backup = has_backup(&alice, enc_dir.path()).await?;
        let enc_bytes = tokio::fs::read(&enc_backup).await?;
        assert!(enc_bytes.starts_with(ENCRYPTED_BACKUP_MAGIC));
        assert!(enc_bytes.len() > ENCRYPTED_BACKUP_CHUNK_SIZE * 4);
        assert!(
            !bytes_contain(&enc_bytes, needle),
            "attachment plaintext leaked"
        );
        assert!(!bytes_contain(&enc_bytes, DBFILE_BACKUP_NAME.as_bytes()));
        assert!(!bytes_contain(&enc_bytes, BLOBS_BACKUP_NAME.as_bytes()));
        assert!(decrypt_all_ok(Path::new(&enc_backup), "full-archive-pass").await);

        // Wrong passphrase fails before inner import touches DB or blobdir.
        let wrong_target = tcm.unconfigured().await;
        assert!(
            imex_inner(
                &wrong_target,
                ImexMode::ImportBackup,
                Path::new(&enc_backup),
                Some("wrong-passphrase-000".to_string()),
            )
            .await
            .is_err()
        );
        assert!(wrong_target.sql.is_open().await);
        assert!(!wrong_target.is_configured().await?);

        // Auto-detected restore with correct passphrase on the same fresh account.
        imex(
            &wrong_target,
            ImexMode::ImportBackup,
            Path::new(&enc_backup),
            Some("full-archive-pass".into()),
        )
        .await?;
        assert!(wrong_target.is_configured().await?);
        assert_eq!(
            count_blob_files_with_bytes(&wrong_target, &secret_blob).await,
            1,
            "imported attachment plaintext must match original blob bytes"
        );

        // Outer container tamper cases all fail authentication/format checks.
        assert!(!decrypt_all_ok(Path::new(&enc_backup), "wrong-passphrase").await);
        let tamper_dir = tempfile::tempdir()?;

        // Truncations at several byte offsets.
        for cut in [
            10usize,
            ENCRYPTED_BACKUP_HEADER_LEN - 1,
            ENCRYPTED_BACKUP_HEADER_LEN + 3,
            ENCRYPTED_BACKUP_HEADER_LEN + 30,
            enc_bytes.len() - 20,
            enc_bytes.len() - 1,
        ] {
            let p = tamper_dir.path().join(format!("trunc-{cut}.tar"));
            tokio::fs::write(&p, &enc_bytes[..cut]).await?;
            assert!(
                !decrypt_all_ok(&p, "full-archive-pass").await,
                "cut {cut} passed"
            );
        }

        // Trailing bytes after LAST record rejected.
        let appended = tamper_dir.path().join("appended.tar");
        let mut app_bytes = enc_bytes.clone();
        app_bytes.extend_from_slice(b"trailing-junk");
        tokio::fs::write(&appended, &app_bytes).await?;
        assert!(!decrypt_all_ok(&appended, "full-archive-pass").await);

        // Bit flips in salt, nonce prefix, first chunk, and final tag all rejected.
        for pos in [
            20usize,
            35usize,
            60usize,
            enc_bytes.len() / 2,
            enc_bytes.len() - 1,
        ] {
            let mut flipped = enc_bytes.clone();
            flipped[pos] ^= 0x01;
            let p = tamper_dir.path().join(format!("flip-{pos}.tar"));
            tokio::fs::write(&p, &flipped).await?;
            assert!(
                !decrypt_all_ok(&p, "full-archive-pass").await,
                "flip {pos} passed"
            );
        }

        // Swapping first two records breaks AAD index binding.
        let r1_len = {
            let mut h = [0u8; 4];
            h.copy_from_slice(&enc_bytes[46..50]);
            5 + u32::from_be_bytes(h) as usize
        };
        let r2_start = ENCRYPTED_BACKUP_HEADER_LEN + r1_len;
        if r2_start < enc_bytes.len() - ENCRYPTED_BACKUP_HEADER_LEN {
            let mut h2 = [0u8; 4];
            h2.copy_from_slice(&enc_bytes[r2_start + 1..r2_start + 5]);
            let r2_len = 5 + u32::from_be_bytes(h2) as usize;
            let mut swapped = Vec::with_capacity(enc_bytes.len());
            swapped.extend_from_slice(&enc_bytes[..ENCRYPTED_BACKUP_HEADER_LEN]);
            swapped.extend_from_slice(&enc_bytes[r2_start..r2_start + r2_len]);
            swapped.extend_from_slice(&enc_bytes[ENCRYPTED_BACKUP_HEADER_LEN..r2_start]);
            swapped.extend_from_slice(&enc_bytes[r2_start + r2_len..]);
            let sp = tamper_dir.path().join("swapped.tar");
            tokio::fs::write(&sp, &swapped).await?;
            assert!(
                !decrypt_all_ok(&sp, "full-archive-pass").await,
                "swapped passed"
            );
        }

        // Non-canonical partial non-last chunk header rejected.
        let bad_len = tamper_dir.path().join("partial-nonlast.tar");
        let mut bad_bytes = vec![0u8; ENCRYPTED_BACKUP_HEADER_LEN + 5];
        bad_bytes[..ENCRYPTED_BACKUP_HEADER_LEN]
            .copy_from_slice(&enc_bytes[..ENCRYPTED_BACKUP_HEADER_LEN]);
        bad_bytes[ENCRYPTED_BACKUP_HEADER_LEN] = 0;
        bad_bytes[ENCRYPTED_BACKUP_HEADER_LEN + 1..ENCRYPTED_BACKUP_HEADER_LEN + 5]
            .copy_from_slice(&(100u32).to_be_bytes());
        tokio::fs::write(&bad_len, &bad_bytes).await?;
        assert!(!decrypt_all_ok(&bad_len, "full-archive-pass").await);

        // Empty passphrase is rejected for the fully encrypted option without leftover TAR.
        let empty_dir = tempfile::tempdir()?;
        assert!(
            imex_inner(
                &alice,
                ImexMode::ExportEncryptedBackup,
                empty_dir.path(),
                Some(String::new()),
            )
            .await
            .is_err()
        );
        assert!(
            imex_inner(
                &alice,
                ImexMode::ExportEncryptedBackup,
                empty_dir.path(),
                None,
            )
            .await
            .is_err()
        );
        assert!(has_backup(&alice, empty_dir.path()).await.is_err());
        Ok(())
    }

    /// Tests importing a backup from Delta Chat 1.30.3 for Android (core v1.86.0).
""",
    ),
    dict(
        id='#1179 backup encryption hunk Cargo.toml #1',
        file='core/Cargo.toml',
        applied='aes-gcm = "0.10"\n',
        anchor=r"""mime = "0.3.17"
num_cpus = "1.17"
""",
        where='replace',
        text=r"""mime = "0.3.17"
aes-gcm = "0.10"
argon2 = "0.5"
num_cpus = "1.17"
""",
    ),
    dict(
        id='#1179 backup encryption hunk Cargo.lock #1',
        file='core/Cargo.lock',
        applied=' "anyhow",\n "argon2",\n',
        anchor=r"""dependencies = [
 "anyhow",
 "astral-tokio-tar",
""",
        where='replace',
        text=r"""dependencies = [
 "aes-gcm",
 "anyhow",
 "argon2",
 "astral-tokio-tar",
""",
    ),
    dict(
        id='#1179 backup encryption hunk api.rs #1',
        file='core/deltachat-jsonrpc/src/api.rs',
        applied='        passphrase: String,\n',
        anchor=r"""
    async fn import_backup(
""",
        where='replace',
        text=r"""
    /// Export a fully encrypted backup with non-empty `passphrase` (#1179).
    ///
    /// Unlike `export_backup` (interoperable TAR with plaintext attachments),
    /// the whole archive — database and attachments — is encrypted and
    /// authenticated with `passphrase`. Restore with `import_backup` and the
    /// same passphrase; `import_backup` auto-detects both formats.
    async fn export_encrypted_backup(
        &self,
        account_id: u32,
        destination: String,
        passphrase: String,
    ) -> Result<()> {
        let ctx = self.get_context(account_id).await?;
        imex::imex(
            &ctx,
            imex::ImexMode::ExportEncryptedBackup,
            destination.as_ref(),
            Some(passphrase),
        )
        .await
    }

    async fn import_backup(
""",
    ),
    dict(
        id="#1128 restart race and debounce stop tests (scheduler.rs)",
        file="core/src/scheduler.rs",
        applied="async fn test_velta_restart_atomic_vs_queued_stop()",
        anchor="""        assert!(
            !t.scheduler.is_running().await,
            "stopped IO stays stopped after toggle"
        );
        t.assert_warns_or_errors(&[
            "No IMAP connection candidates provided",
            "IMAP got rate limited",
        ])
        .await;
        Ok(())
    }
}""",
        where="replace",
        text="""        assert!(
            !t.scheduler.is_running().await,
            "stopped IO stays stopped after toggle"
        );
        t.assert_warns_or_errors(&[
            "No IMAP connection candidates provided",
            "IMAP got rate limited",
        ])
        .await;
        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_velta_stop_during_debounce_keeps_io_stopped() -> anyhow::Result<()> {
        use crate::test_utils::TestContext;
        use crate::transport;

        let t = TestContext::new_alice().await;
        let addr = transport::ConfiguredLoginParam::load_all(&t)
            .await?
            .into_iter()
            .next()
            .map(|(_, lp)| lp.addr)
            .expect("alice has a transport");

        t.start_io().await;
        assert!(wait_for_inbox(&t, &addr, true).await);

        transport::velta_set_transport_enabled(&t, &addr, false).await?;
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        t.stop_io().await;
        tokio::time::sleep(std::time::Duration::from_millis(600)).await;
        assert!(
            !t.scheduler.is_running().await,
            "stop during debounce window must not be undone by pending restart"
        );
        t.assert_warns_or_errors(&[
            "No IMAP connection candidates provided",
            "IMAP got rate limited",
        ])
        .await;
        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_velta_restart_atomic_vs_queued_stop() -> anyhow::Result<()> {
        use crate::test_utils::TestContext;

        let t = TestContext::new_alice().await;
        t.start_io().await;
        assert!(t.scheduler.is_running().await);

        // Queue restart first, then a competing stop, behind a held write guard.
        // Fair RwLock order then puts the stop between restart's stop and start
        // unless restart holds one write guard across the whole restart.
        let guard = t.scheduler.inner.write().await;
        let ctx_a: Context = (*t).clone();
        let r = tokio::spawn(async move {
            ctx_a.scheduler.restart(&ctx_a).await;
        });
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        let ctx_b: Context = (*t).clone();
        let s = tokio::spawn(async move {
            ctx_b.scheduler.stop(&ctx_b).await;
        });
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        drop(guard);
        r.await?;
        s.await?;

        assert!(
            !t.scheduler.is_running().await,
            "stop queued behind restart must win and leave IO stopped"
        );
        t.assert_warns_or_errors(&[
            "No IMAP connection candidates provided",
            "IMAP got rate limited",
        ])
        .await;
        Ok(())
    }
}""",
    ),
    dict(
        id="#1161 group chat reference helpers (chat.rs)",
        file="core/src/chat.rs",
        applied="pub fn chat_ref_hex(grpid: &str) -> Option<String> {",
        anchor="""#[cfg(test)]
mod chat_tests;
""",
        where="before",
        text="""/// Velta #1161: cross-device reference of a group chat for "#C<8hex>" group
/// mentions. First 4 bytes (8 lowercase hex chars) of SHA-256 over
/// `"velta-chat-ref:" + grpid` (domain-separated from "#V" message refs),
/// which every member of the group stores identically (unlike `chats.id`).
/// `None` when `grpid` is empty.
pub fn chat_ref_hex(grpid: &str) -> Option<String> {
    if grpid.is_empty() {
        return None;
    }
    use sha2::Digest as _;
    let digest = sha2::Sha256::digest(format!("velta-chat-ref:{grpid}").as_bytes());
    Some(hex::encode(&digest[..4]))
}

/// Velta #1161: accepts "3f9a1c02", "#C3F9A1C02" or "#c3f9a1c02" and returns
/// the lowercase 8 hex chars; `None` otherwise. A bare `c` prefix is not
/// stripped because `c` is itself a hex digit.
pub fn normalize_chat_ref(ref_hex: &str) -> Option<String> {
    let s = ref_hex.trim();
    let s = s
        .strip_prefix("#C")
        .or_else(|| s.strip_prefix("#c"))
        .unwrap_or(s);
    if s.len() == 8 && s.bytes().all(|b| b.is_ascii_hexdigit()) {
        Some(s.to_ascii_lowercase())
    } else {
        None
    }
}

/// Velta #1161: bare 8 hex reference of one non-blocked group chat, or `None`
/// for a missing, trashed, blocked or non-group chat.
pub async fn get_chat_ref(context: &Context, chat_id: ChatId) -> Result<Option<String>> {
    if chat_id == ChatId::TRASH {
        return Ok(None);
    }
    let grpid: Option<String> = context
        .sql
        .query_row_optional(
            "SELECT grpid FROM chats WHERE id=? AND type=? AND blocked=0",
            (chat_id, Chattype::Group),
            |row| row.get(0),
        )
        .await?;
    Ok(grpid.as_deref().and_then(chat_ref_hex))
}

/// Velta #1161: local id of the non-blocked group chat of this account whose
/// `grpid` hashes to `ref_hex`, or `None`. Group refs are account-wide, not
/// chat-scoped. On the rare 32-bit collision the oldest group (lowest id) wins.
pub async fn find_chat_by_ref(context: &Context, ref_hex: &str) -> Result<Option<ChatId>> {
    let Some(want) = normalize_chat_ref(ref_hex) else {
        return Ok(None);
    };
    let rows: Vec<(ChatId, String)> = context
        .sql
        .query_map_vec(
            "SELECT id, grpid FROM chats
              WHERE grpid != '' AND blocked = 0 AND type = ?
              ORDER BY id",
            (Chattype::Group,),
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .await?;
    Ok(rows
        .into_iter()
        .find(|(_, grpid)| chat_ref_hex(grpid).as_deref() == Some(want.as_str()))
        .map(|(id, _)| id))
}

""",
    ),


    dict(
        id="#1161 get_chat_ref + find_chat_by_ref (jsonrpc api.rs)",
        file="core/deltachat-jsonrpc/src/api.rs",
        applied="async fn find_chat_by_ref(",
        anchor="""            message::find_message_by_ref(&ctx, ChatId::new(chat_id), &ref_hex)
                .await?
                .map(|id| id.to_u32()),
        )
    }
""",
        where="after",
        text="""
    /// Velta #1161: bare 8 hex reference of a group chat for "#C<8hex>" group
    /// mentions, or `null` for a missing/blocked/non-group chat.
    async fn get_chat_ref(&self, account_id: u32, chat_id: u32) -> Result<Option<String>> {
        let ctx = self.get_context(account_id).await?;
        chat::get_chat_ref(&ctx, ChatId::new(chat_id)).await
    }

    /// Velta #1161: local id of the group in this account matching the group
    /// reference (`#C<8hex>`, case-insensitive), or `null`. Resolves across
    /// all non-blocked groups of the account, never outside it.
    async fn find_chat_by_ref(&self, account_id: u32, ref_hex: String) -> Result<Option<u32>> {
        let ctx = self.get_context(account_id).await?;
        Ok(chat::find_chat_by_ref(&ctx, &ref_hex)
            .await?
            .map(|id| id.to_u32()))
    }
""",
    ),


    dict(
        id="#1161 group chat reference test (chat_tests.rs)",
        file="core/src/chat/chat_tests.rs",
        applied="async fn test_velta_group_chat_ref()",
        anchor="""    assert_eq!(
        get_first_unread_msg_id(&bob, bob_chat_id).await?,
        Some(m5.id)
    );
    Ok(())
}
""",
        where="after",
        text="""
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_group_chat_ref() -> Result<()> {
    assert_eq!(chat_ref_hex(""), None);
    assert_eq!(chat_ref_hex("grp-test-123"), Some("57f4222d".to_string()));
    assert_ne!(
        chat_ref_hex("57f4222d"),
        crate::message::message_ref_hex("57f4222d")
    );
    assert_ne!(chat_ref_hex("grp-test-123"), chat_ref_hex("grp-test-124"));
    assert_eq!(
        normalize_chat_ref("#C57F4222D"),
        Some("57f4222d".to_string())
    );
    assert_eq!(
        normalize_chat_ref("#c57f4222d"),
        Some("57f4222d".to_string())
    );
    assert_eq!(normalize_chat_ref("57f4222d"), Some("57f4222d".to_string()));
    assert_eq!(normalize_chat_ref("c57f4222"), Some("c57f4222".to_string()));
    for bad in [
        "#V57f4222d",
        "#m57f4222d",
        "57f4222",
        "57f4222dd",
        "c57f4222d",
    ] {
        assert_eq!(normalize_chat_ref(bad), None, "{bad}");
    }

    let alice = TestContext::new().await;
    let bob = TestContext::new().await;
    let a_grp = create_group(&alice, "Shared group").await?;
    let _bob_other = create_group(&bob, "Bob other group").await?;
    let b_grp = create_group(&bob, "Shared group").await?;
    assert_ne!(a_grp, b_grp);
    alice
        .sql
        .execute(
            "UPDATE chats SET grpid=? WHERE id=?",
            ("grp-test-123", a_grp),
        )
        .await?;
    bob.sql
        .execute(
            "UPDATE chats SET grpid=? WHERE id=?",
            ("grp-test-123", b_grp),
        )
        .await?;

    assert_eq!(
        get_chat_ref(&alice, a_grp).await?,
        Some("57f4222d".to_string())
    );
    assert_eq!(
        get_chat_ref(&bob, b_grp).await?,
        Some("57f4222d".to_string())
    );
    assert_eq!(find_chat_by_ref(&alice, "#C57F4222D").await?, Some(a_grp));
    assert_eq!(find_chat_by_ref(&bob, "#c57f4222d").await?, Some(b_grp));

    let peer = Contact::create(&alice, "", "peer@example.org").await?;
    let one_to_one = ChatId::create_for_contact(&alice, peer).await?;
    assert_eq!(get_chat_ref(&alice, one_to_one).await?, None);
    assert_eq!(get_chat_ref(&alice, ChatId::TRASH).await?, None);
    assert_eq!(find_chat_by_ref(&alice, "57f4222e").await?, None);
    assert_eq!(find_chat_by_ref(&alice, "#V57f4222d").await?, None);

    bob.sql
        .execute("UPDATE chats SET blocked=1 WHERE id=?", (b_grp,))
        .await?;
    assert_eq!(get_chat_ref(&bob, b_grp).await?, None);
    assert_eq!(find_chat_by_ref(&bob, "#C57f4222d").await?, None);
    Ok(())
}
""",
    ),


    dict(
        id="#1164 rendered message for the connected relay (smtp.rs)",
        file="core/src/smtp.rs",
        applied=r"""struct VeltaRendered<'a> {""",
        anchor=r"""/// On a relay-class rejection, connect the next transport and send this
""",
        where="before",
        text=r"""/// Velta #1164: a queued message rendered for one relay. Immediate failover
/// (#391) resends it through another relay, so it is rendered again for that
/// relay's address; the Message-ID is the stored `rfc724_mid` and stays.
struct VeltaRendered<'a> {
    queued_mail: &'a QueuedMail,
    public_key: &'a key::SignedPublicKey,
    secret_key: &'a key::SignedSecretKey,
    /// Address `body` was rendered for.
    from: String,
    body: String,
}

impl VeltaRendered<'_> {
    fn for_connection(&mut self, smtp: &Smtp) -> Result<()> {
        let Some(connection) = smtp.connection.as_ref() else {
            // Not connected: smtp_send returns Retry without sending.
            return Ok(());
        };
        let from = connection.from.to_string();
        if from != self.from {
            let rendered = mimefactory::render_queued_mail(
                self.queued_mail.clone(),
                self.public_key,
                self.secret_key,
                from.clone(),
            )?;
            self.body = rendered.message;
            self.from = from;
        }
        Ok(())
    }
}

""",
    ),


    dict(
        id="#1164 re-render before each failover attempt (smtp.rs)",
        file="core/src/smtp.rs",
        applied=r"""rendered: &mut VeltaRendered<'_>,""",
        anchor=r"""/// keeps the message queued for the next wake.
async fn velta_send_trying_relays(
    context: &Context,
    recipients: &[async_smtp::EmailAddress],
    message: &str,
    smtp: &mut Smtp,
    msg_id: MsgId,
) -> SendResult {
    let mut rotation = VeltaRotation::new();
    loop {
        let status = smtp_send(context, recipients, message, smtp, Some(msg_id)).await;""",
        where="replace",
        text=r"""/// keeps the message queued for the next wake.
///
/// Velta #1164: `rendered` is re-rendered for the connected relay before
/// each attempt, keeping the stored Message-ID.
async fn velta_send_trying_relays(
    context: &Context,
    recipients: &[async_smtp::EmailAddress],
    rendered: &mut VeltaRendered<'_>,
    smtp: &mut Smtp,
    msg_id: MsgId,
) -> SendResult {
    let mut rotation = VeltaRotation::new();
    loop {
        // Velta #1164: failover connects another relay, whose address must be
        // in the From and Autocrypt headers, or it rejects with Invalid FROM.
        if let Err(err) = rendered.for_connection(smtp) {
            velta_fail_queued_msg(context, msg_id, &err).await;
            return SendResult::Failure(err);
        }
        let status = smtp_send(context, recipients, &rendered.body, smtp, Some(msg_id)).await;""",
    ),


    dict(
        id="#1164 keep the queued mail for re-rendering (smtp.rs)",
        file="core/src/smtp.rs",
        applied=r"""// Velta #1164: kept so a failover can render it again for the next relay.""",
        anchor=r"""    let rendered_mail =
        mimefactory::render_queued_mail(queued_mail, &public_key, &secret_key, from_addr.clone())?;
    let body = rendered_mail.message;
""",
        where="replace",
        text=r"""    let rendered_mail = mimefactory::render_queued_mail(
        queued_mail.clone(),
        &public_key,
        &secret_key,
        from_addr.clone(),
    )?;
    // Velta #1164: kept so a failover can render it again for the next relay.
    let mut rendered = VeltaRendered {
        queued_mail: &queued_mail,
        public_key: &public_key,
        secret_key: &secret_key,
        from: from_addr,
        body: rendered_mail.message,
    };
""",
    ),


    dict(
        id="#1164 pass the rendered message to failover (smtp.rs)",
        file="core/src/smtp.rs",
        applied=r"""let status = velta_send_trying_relays(context, chunk, &mut rendered, smtp, msg_id).await;""",
        anchor=r"""        let status = velta_send_trying_relays(context, chunk, body.as_str(), smtp, msg_id).await;""",
        where="replace",
        text=r"""        let status = velta_send_trying_relays(context, chunk, &mut rendered, smtp, msg_id).await;""",
    ),


    dict(
        id="#1164 sent log uses the rendered body (smtp.rs)",
        file="core/src/smtp.rs",
        applied=r"""                "Message len={} was SMTP-sent to {sent_to_len} recipients.",
                rendered.body.len()""",
        anchor=r"""            let info_msg = format!(
                "Message len={} was SMTP-sent to {sent_to_len} recipients.",
                body.len()
            );""",
        where="replace",
        text=r"""            let info_msg = format!(
                "Message len={} was SMTP-sent to {sent_to_len} recipients.",
                rendered.body.len()
            );""",
    ),


    dict(
        id="#1164 failover re-render regression test (smtp_tests.rs)",
        file="core/src/smtp/smtp_tests.rs",
        applied=r"""async fn test_velta_failover_rerenders_from_for_next_relay()""",
        anchor=r"""/// Velta #1122: backoff expiry never drops a healthy live bound connection.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_reconnect_for_pin_keeps_live_bound() -> Result<()> {
    let now = crate::tools::Time::now();
    let long_ago = now - super::VELTA_PIN_BACKOFF - std::time::Duration::from_secs(1);
    let mut failed = std::collections::BTreeMap::new();

    assert!(super::velta_reconnect_for_pin(2, 1, &failed));
    assert!(!super::velta_reconnect_for_pin(2, 2, &failed));

    failed.insert(2, now);
    assert!(!super::velta_reconnect_for_pin(2, 1, &failed));

    failed.insert(2, long_ago);
    assert!(!super::velta_reconnect_for_pin(2, 1, &failed));
    Ok(())
}
""",
        where="after",
        text=r"""
// Velta #1164: a relay-class rejection makes the send fail over to the next
// relay inside the same wake. The resent message must be rendered for that
// relay: its From and Autocrypt headers, outer and protected, while the
// Message-ID stays the one rendered for the first relay.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_failover_rerenders_from_for_next_relay() -> Result<()> {
    use std::sync::{Arc, Mutex};
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    /// Minimal plaintext SMTP server. Records each received message with its
    /// MAIL FROM. When rejecting, answers the end of DATA with 550 5.7.1.
    async fn fake_relay(reject: bool) -> Result<(u16, Arc<Mutex<Vec<(String, String)>>>)> {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let port = listener.local_addr()?.port();
        let received = Arc::new(Mutex::new(Vec::new()));
        let sink = received.clone();
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let sink = sink.clone();
                tokio::spawn(async move {
                    let (read, mut write) = stream.into_split();
                    let mut lines = BufReader::new(read).lines();
                    if write.write_all(b"220 fake ESMTP\r\n").await.is_err() {
                        return;
                    }
                    let mut mail_from = String::new();
                    while let Ok(Some(line)) = lines.next_line().await {
                        let upper = line.to_ascii_uppercase();
                        let reply: &[u8] = if upper.starts_with("EHLO") || upper.starts_with("HELO")
                        {
                            b"250-fake\r\n250 8BITMIME\r\n"
                        } else if upper.starts_with("MAIL FROM") {
                            mail_from = line.clone();
                            b"250 2.1.0 ok\r\n"
                        } else if upper.starts_with("RCPT TO") {
                            b"250 2.1.5 ok\r\n"
                        } else if upper.starts_with("DATA") {
                            if write.write_all(b"354 go\r\n").await.is_err() {
                                return;
                            }
                            let mut data = String::new();
                            while let Ok(Some(l)) = lines.next_line().await {
                                if l == "." {
                                    break;
                                }
                                data.push_str(&l);
                                data.push_str("\r\n");
                            }
                            sink.lock().unwrap().push((mail_from.clone(), data));
                            if reject {
                                b"550 5.7.1 Invalid FROM\r\n"
                            } else {
                                b"250 2.0.0 queued\r\n"
                            }
                        } else if upper.starts_with("QUIT") {
                            let _ = write.write_all(b"221 bye\r\n").await;
                            return;
                        } else {
                            b"250 2.0.0 ok\r\n"
                        };
                        if write.write_all(reply).await.is_err() {
                            return;
                        }
                    }
                });
            }
        });
        Ok((port, received))
    }

    fn header_values(raw: &str, name: &str) -> Vec<String> {
        let (headers, _) = mailparse::parse_headers(raw.as_bytes()).unwrap();
        headers
            .iter()
            .filter(|h| h.get_key().eq_ignore_ascii_case(name))
            .map(|h| h.get_value())
            .collect()
    }

    let mut tcm = TestContextManager::new();
    let alice = &tcm.alice().await;
    let bob = &tcm.bob().await;

    let (port_a, got_a) = fake_relay(true).await?;
    let (port_b, got_b) = fake_relay(false).await?;
    let set_smtp = |port: u16| {
        format!(
            r#"[{{"connection":{{"host":"127.0.0.1","port":{port},"security":"Plain"}},"user":"x"}}]"#
        )
    };
    alice
        .sql
        .execute(
            "UPDATE transports SET configured_param=json_set(configured_param, '$.smtp', json(?)) WHERE addr='alice@example.org'",
            (set_smtp(port_a),),
        )
        .await?;
    transport::add_pseudo_transport(alice, "alice2@example.net").await?;
    alice
        .sql
        .execute(
            "UPDATE transports SET configured_param=json_set(configured_param, '$.smtp', json(?)) WHERE addr='alice2@example.net'",
            (set_smtp(port_b),),
        )
        .await?;
    alice
        .set_ui_config(super::VELTA_SEND_TRANSPORT_KEY, Some("alice@example.org"))
        .await?;

    // Bob knows alice, so alice sends an encrypted message.
    let chat_b = bob.create_chat_id(alice).await;
    let mut hello = crate::message::Message::new_text("hello".to_string());
    bob.send_msg(chat_b, &mut hello).await;
    let chat_a = alice.create_chat_id(bob).await;
    let mut msg = crate::message::Message::new_text("failover".to_string());
    crate::chat::send_msg(alice, chat_a, &mut msg).await?;
    let rowid: i64 = alice
        .sql
        .query_row("SELECT id FROM smtp2 WHERE msg_id=?", (msg.id,), |row| {
            row.get(0)
        })
        .await?;

    let mut smtp = super::Smtp::new();
    let outcome = super::send_msg_to_smtp(alice, &mut smtp, rowid).await?;
    assert!(matches!(outcome, super::SendOutcome::Sent), "{outcome:?}");

    let a = got_a.lock().unwrap().clone();
    let b = got_b.lock().unwrap().clone();
    assert_eq!(a.len(), 1, "first relay gets one attempt");
    assert_eq!(b.len(), 1, "second relay gets the failover resend");
    assert!(a[0].0.contains("alice@example.org"), "{}", a[0].0);
    assert!(b[0].0.contains("alice2@example.net"), "{}", b[0].0);

    let first = &a[0].1;
    let resent = &b[0].1;
    let first_mid = header_values(first, "Message-ID");
    assert_eq!(first_mid.len(), 1);
    assert_eq!(header_values(resent, "Message-ID"), first_mid);
    let outer_from = header_values(resent, "From");
    assert_eq!(outer_from.len(), 1);
    assert!(
        outer_from[0].contains("alice2@example.net"),
        "{outer_from:?}"
    );
    assert!(
        !resent.contains("alice@example.org"),
        "stale From/Autocrypt left:\n{resent}"
    );

    // Protected headers, decrypted by the sender.
    let inner = crate::mimeparser::MimeMessage::from_bytes(alice, resent.as_bytes()).await?;
    use crate::headerdef::HeaderDef;
    let inner_from = inner.get_header(HeaderDef::From_).unwrap_or_default();
    assert!(inner_from.contains("alice2@example.net"), "{inner_from}");
    let autocrypt = inner.get_header(HeaderDef::Autocrypt).unwrap_or_default();
    assert!(autocrypt.contains("alice2@example.net"), "{autocrypt}");
    assert!(!autocrypt.contains("alice@example.org"), "{autocrypt}");
    let inner_mid = inner.get_header(HeaderDef::MessageId).unwrap_or_default();
    assert_eq!(
        inner_mid.trim_matches(['<', '>']),
        first_mid[0].trim_matches(['<', '>'])
    );

    // The recipient can still read it.
    let received = crate::receive_imf::receive_imf(bob, resent.as_bytes(), false).await?;
    assert!(
        received.is_some(),
        "bob could not receive the resent message"
    );
    Ok(())
}
""",
    ),


    dict(
        id="#1186 webxdc get_blob bounded read and entry caps (webxdc.rs)",
        file="core/src/webxdc.rs",
        applied="const MAX_WEBXDC_BLOB_BYTES: usize",
        anchor="""async fn get_blob(archive: &mut BlobZipReader, name: &str) -> Result<Vec<u8>> {
    let (i, _) =
        find_zip_entry(archive.file(), name).ok_or_else(|| anyhow!("no entry found for {name}"))?;
    let mut reader = archive.reader_with_entry(i).await?;
    let mut buf = Vec::new();
    reader.read_to_end_checked(&mut buf).await?;
    Ok(buf)
}

""",
        where="replace",
        text="""// #1186: hard caps on decompressed entry sizes read into memory before base64
// encoding (read_to_end_checked is unbounded read_to_end + CRC32).
const MAX_WEBXDC_BLOB_BYTES: usize = 32 * 1024 * 1024;
const MAX_WEBXDC_MANIFEST_BYTES: usize = 1024 * 1024;

async fn get_blob(archive: &mut BlobZipReader, name: &str, max_bytes: usize) -> Result<Vec<u8>> {
    let (i, _) =
        find_zip_entry(archive.file(), name).ok_or_else(|| anyhow!("no entry found for {name}"))?;
    let mut reader = archive.reader_with_entry(i).await?;
    let expected_crc = reader.entry().crc32();
    let mut buf = Vec::new();
    {
        let limit = u64::try_from(max_bytes)
            .unwrap_or(u64::MAX)
            .saturating_add(1);
        let mut limited = futures_lite::io::AsyncReadExt::take(&mut reader, limit);
        futures_lite::io::AsyncReadExt::read_to_end(&mut limited, &mut buf).await?;
    }
    ensure!(
        buf.len() <= max_bytes,
        "webxdc entry {name} exceeds {max_bytes} byte limit"
    );
    ensure!(
        reader.compute_hash() == expected_crc,
        "webxdc entry {name} CRC32 check failed"
    );
    Ok(buf)
}

""",
    ),
    dict(
        id="#1186 get_webxdc_blob passes blob cap (webxdc.rs)",
        file="core/src/webxdc.rs",
        applied="get_blob(&mut archive, name, MAX_WEBXDC_BLOB_BYTES)",
        anchor="""    pub async fn get_webxdc_blob(&self, context: &Context, name: &str) -> Result<Vec<u8>> {
        ensure!(self.viewtype == Viewtype::Webxdc, "No webxdc instance.");

        if name == WEBXDC_DEFAULT_ICON {
            return Ok(webxdc_default_icon_vec());
        }

        // ignore first slash.
        // this way, files can be accessed absolutely (`/index.html`) as well as relatively (`index.html`)
        let name = if name.starts_with('/') {
            name.split_at(1).1
        } else {
            name
        };

        let mut archive = self.get_webxdc_archive(context).await?;

        if name == "index.html"
            && let Ok(bytes) = get_blob(&mut archive, "manifest.toml").await
            && let Ok(manifest) = parse_webxdc_manifest(&bytes)
            && let Some(min_api) = manifest.min_api
            && min_api > WEBXDC_API_VERSION
        {
            return Ok(Vec::from(
                "<!DOCTYPE html>This Webxdc requires a newer Delta Chat version.",
            ));
        }

        let blob = get_blob(&mut archive, name).await?;
        if name == "icon.png" || name == "icon.jpg" {
            let image_reader = ImageReader::new(Cursor::new(&blob))
                .with_guessed_format()
                .context("Reading from Cursor must never fail")?;
            match image_reader.format() {
                None => {
                    warn!(context, "Unable to determine image format.");
                    return Ok(webxdc_default_icon_vec());
                }
                Some(ImageFormat::Png) | Some(ImageFormat::Jpeg) => {
                    // We accept PNG named icon.jpg and JPEG named icon.png
                    // to avoid incompatibilities, but no unexpected formats like GIF.
                }
                Some(format) => {
                    warn!(context, "Unexpected icon format {format:?}.");
                    return Ok(webxdc_default_icon_vec());
                }
            }
            match image_reader.into_dimensions() {
                Ok((width, height)) => {
                    if width > 4096 || height > 4096 {
                        warn!(context, "Icon is too large.");
                        return Ok(webxdc_default_icon_vec());
                    }
                }
                Err(err) => {
                    warn!(context, "Failed to determine icon dimensions: {err:#}.");
                    return Ok(webxdc_default_icon_vec());
                }
            }
        }
        Ok(blob)
    }

""",
        where="replace",
        text="""    pub async fn get_webxdc_blob(&self, context: &Context, name: &str) -> Result<Vec<u8>> {
        ensure!(self.viewtype == Viewtype::Webxdc, "No webxdc instance.");

        if name == WEBXDC_DEFAULT_ICON {
            return Ok(webxdc_default_icon_vec());
        }

        // ignore first slash.
        // this way, files can be accessed absolutely (`/index.html`) as well as relatively (`index.html`)
        let name = if name.starts_with('/') {
            name.split_at(1).1
        } else {
            name
        };

        let mut archive = self.get_webxdc_archive(context).await?;

        if name == "index.html"
            && let Ok(bytes) =
                get_blob(&mut archive, "manifest.toml", MAX_WEBXDC_MANIFEST_BYTES).await
            && let Ok(manifest) = parse_webxdc_manifest(&bytes)
            && let Some(min_api) = manifest.min_api
            && min_api > WEBXDC_API_VERSION
        {
            return Ok(Vec::from(
                "<!DOCTYPE html>This Webxdc requires a newer Delta Chat version.",
            ));
        }

        let blob = get_blob(&mut archive, name, MAX_WEBXDC_BLOB_BYTES).await?;
        if name == "icon.png" || name == "icon.jpg" {
            let image_reader = ImageReader::new(Cursor::new(&blob))
                .with_guessed_format()
                .context("Reading from Cursor must never fail")?;
            match image_reader.format() {
                None => {
                    warn!(context, "Unable to determine image format.");
                    return Ok(webxdc_default_icon_vec());
                }
                Some(ImageFormat::Png) | Some(ImageFormat::Jpeg) => {
                    // We accept PNG named icon.jpg and JPEG named icon.png
                    // to avoid incompatibilities, but no unexpected formats like GIF.
                }
                Some(format) => {
                    warn!(context, "Unexpected icon format {format:?}.");
                    return Ok(webxdc_default_icon_vec());
                }
            }
            match image_reader.into_dimensions() {
                Ok((width, height)) => {
                    if width > 4096 || height > 4096 {
                        warn!(context, "Icon is too large.");
                        return Ok(webxdc_default_icon_vec());
                    }
                }
                Err(err) => {
                    warn!(context, "Failed to determine icon dimensions: {err:#}.");
                    return Ok(webxdc_default_icon_vec());
                }
            }
        }
        Ok(blob)
    }

""",
    ),
    dict(
        id="#1186 get_webxdc_info manifest cap (webxdc.rs)",
        file="core/src/webxdc.rs",
        applied="        let mut manifest = get_blob(&mut archive, \"manifest.toml\", MAX_WEBXDC_MANIFEST_BYTES)",
        anchor="""        let mut manifest = get_blob(&mut archive, "manifest.toml")
            .await""",
        where="replace",
        text="""        let mut manifest = get_blob(&mut archive, "manifest.toml", MAX_WEBXDC_MANIFEST_BYTES)
            .await""",
    ),
    dict(
        id="#1186 webxdc cap tests (webxdc.rs)",
        file="core/src/webxdc.rs",
        applied="mod velta_webxdc_cap_tests",
        anchor="""#[cfg(test)]
mod webxdc_tests;""",
        where="after",
        text="""

#[cfg(test)]
mod velta_webxdc_cap_tests {
    use super::*;
    use async_zip::tokio::write::ZipFileWriter;
    use async_zip::{Compression, ZipEntryBuilder};
    use futures::io::Cursor as FuturesCursor;
    use tokio_util::compat::FuturesAsyncWriteCompatExt;

    async fn make_zip(entry: &str, data: &[u8]) -> Vec<u8> {
        let mut buffer = FuturesCursor::new(Vec::new()).compat_write();
        let mut writer = ZipFileWriter::with_tokio(&mut buffer);
        writer
            .write_entry_whole(
                ZipEntryBuilder::new(entry.into(), Compression::Deflate),
                data,
            )
            .await
            .unwrap();
        writer.close().await.unwrap();
        buffer.into_inner().into_inner()
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_velta_webxdc_blob_rejects_over_limit_entry() {
        // Highly compressible 256 KiB entry: must fail at 1 KiB cap after
        // reading only 1 KiB + 1 of decompressed stream, not all 256 KiB.
        let zip = make_zip("icon.png", &vec![0u8; 256 * 1024]).await;
        let mut archive = SeekZipFileReader::with_tokio(Cursor::new(zip))
            .await
            .unwrap();
        let err = get_blob(&mut archive, "icon.png", 1024).await.unwrap_err();
        assert!(err.to_string().contains("exceeds"), "{err:#}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_velta_webxdc_blob_keeps_valid_entry_with_crc() {
        let data: Vec<u8> = (0..100u8).collect();
        let zip = make_zip("small.bin", &data).await;
        let mut archive = SeekZipFileReader::with_tokio(Cursor::new(zip))
            .await
            .unwrap();
        assert_eq!(
            get_blob(&mut archive, "small.bin", 1024).await.unwrap(),
            data
        );
    }
}""",
    ),
    dict(
        id="#1186 http fetch_url bounded variant and read_url_blob_capped (net/http.rs)",
        file="core/src/net/http.rs",
        applied="pub async fn read_url_blob_capped",
        anchor="""/// Fetches URL and updates the cache.
///
/// URL is fetched regardless of whether there is an existing result in the cache.
async fn fetch_url(context: &Context, original_url: &str, strict_tls: bool) -> Result<Response> {
    let mut url = original_url.to_string();

    // Follow up to 10 http-redirects
    for _i in 0..10 {
        let parsed_url = url
            .parse::<hyper::Uri>()
            .with_context(|| format!("Failed to parse URL {url:?}"))?;

        let mut sender = get_http_sender(context, parsed_url.clone(), strict_tls).await?;
        let authority = parsed_url
            .authority()
            .context("URL has no authority")?
            .clone();

        let req = hyper::Request::builder().uri(origin_form(&parsed_url));

        // OSM usage policy requires
        // that User-Agent is set for HTTP GET requests
        // to tile servers:
        // <https://operations.osmfoundation.org/policies/tiles/>
        // Same for vectory tiles
        // at <https://operations.osmfoundation.org/policies/vector/>.
        let req =
            if authority == "tile.openstreetmap.org" || authority == "vector.openstreetmap.org" {
                req.header("User-Agent", USER_AGENT)
            } else {
                req
            };

        let req = req
            .header(hyper::header::HOST, authority.as_str())
            .body(http_body_util::Empty::<Bytes>::new())?;
        let response = sender.send_request(req).await?;

        if response.status().is_redirection() {
            let header = response
                .headers()
                .get_all("location")
                .iter()
                .next_back()
                .ok_or_else(|| anyhow!("Redirection doesn't have a target location"))?
                .to_str()?;
            info!(context, "Following redirect to {}", header);
            url = header.to_string();
            continue;
        }

        if !response.status().is_success() {
            return Err(anyhow!(
                "The server returned a non-successful response code: {}{}",
                response.status().as_u16(),
                response
                    .status()
                    .canonical_reason()
                    .map(|s| format!(" {s}"))
                    .unwrap_or("".to_string())
            ));
        }

        let content_type = response
            .headers()
            .get("content-type")
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.parse::<Mime>().ok());
        let mimetype = content_type
            .as_ref()
            .map(|mime| mime.essence_str().to_string());
        let encoding = content_type.as_ref().and_then(|mime| {
            mime.get_param(mime::CHARSET)
                .map(|charset| charset.as_str().to_string())
        });
        let body = response.collect().await?.to_bytes();
        let blob: Vec<u8> = body.to_vec();
        let response = Response {
            blob,
            mimetype,
            encoding,
        };
        if strict_tls {
            info!(context, "Inserting {original_url:?} into cache.");
            http_cache_put(context, &url, &response).await?;
        }
        return Ok(response);
    }

    Err(anyhow!("Followed 10 redirections"))
}

/// Retrieves the binary contents of URL using HTTP GET request.
pub async fn read_url_blob(context: &Context, url: &str) -> Result<Response> {
    read_url_blob_with_tls(context, url, true).await
}

/// Retrieves the binary contents of URL using HTTP GET request.
""",
        where="replace",
        text="""/// Fetches URL and updates the cache.
///
/// URL is fetched regardless of whether there is an existing result in the cache.
async fn fetch_url(context: &Context, original_url: &str, strict_tls: bool) -> Result<Response> {
    fetch_url_with_limit(context, original_url, strict_tls, None).await
}

/// Like `fetch_url`, but when `max_bytes` is `Some`, enforces the byte cap on
/// Content-Length and while streaming frames (never buffering more than the
/// cap) and does not write the response to `http_cache`.
async fn fetch_url_with_limit(
    context: &Context,
    original_url: &str,
    strict_tls: bool,
    max_bytes: Option<usize>,
) -> Result<Response> {
    let mut url = original_url.to_string();

    // Follow up to 10 http-redirects
    for _i in 0..10 {
        let parsed_url = url
            .parse::<hyper::Uri>()
            .with_context(|| format!("Failed to parse URL {url:?}"))?;

        let mut sender = get_http_sender(context, parsed_url.clone(), strict_tls).await?;
        let authority = parsed_url
            .authority()
            .context("URL has no authority")?
            .clone();

        let req = hyper::Request::builder().uri(origin_form(&parsed_url));

        // OSM usage policy requires
        // that User-Agent is set for HTTP GET requests
        // to tile servers:
        // <https://operations.osmfoundation.org/policies/tiles/>
        // Same for vectory tiles
        // at <https://operations.osmfoundation.org/policies/vector/>.
        let req =
            if authority == "tile.openstreetmap.org" || authority == "vector.openstreetmap.org" {
                req.header("User-Agent", USER_AGENT)
            } else {
                req
            };

        let req = req
            .header(hyper::header::HOST, authority.as_str())
            .body(http_body_util::Empty::<Bytes>::new())?;
        let response = sender.send_request(req).await?;

        if response.status().is_redirection() {
            let header = response
                .headers()
                .get_all("location")
                .iter()
                .next_back()
                .ok_or_else(|| anyhow!("Redirection doesn't have a target location"))?
                .to_str()?;
            info!(context, "Following redirect to {}", header);
            url = header.to_string();
            continue;
        }

        if !response.status().is_success() {
            return Err(anyhow!(
                "The server returned a non-successful response code: {}{}",
                response.status().as_u16(),
                response
                    .status()
                    .canonical_reason()
                    .map(|s| format!(" {s}"))
                    .unwrap_or("".to_string())
            ));
        }

        let content_type = response
            .headers()
            .get("content-type")
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.parse::<Mime>().ok());
        let mimetype = content_type
            .as_ref()
            .map(|mime| mime.essence_str().to_string());
        let encoding = content_type.as_ref().and_then(|mime| {
            mime.get_param(mime::CHARSET)
                .map(|charset| charset.as_str().to_string())
        });
        let blob: Vec<u8> = match max_bytes {
            None => response.collect().await?.to_bytes().to_vec(),
            Some(max) => {
                if let Some(len) = response
                    .headers()
                    .get(hyper::header::CONTENT_LENGTH)
                    .and_then(|v| v.to_str().ok())
                    .and_then(|v| v.parse::<usize>().ok())
                    && len > max
                {
                    bail!("HTTP response exceeds {max} byte limit");
                }
                let mut body = response.into_body();
                let mut buf = Vec::new();
                while let Some(frame) = body.frame().await {
                    let frame = frame.context("Failed to read response body")?;
                    if let Ok(data) = frame.into_data() {
                        if buf.len().saturating_add(data.len()) > max {
                            bail!("HTTP response exceeds {max} byte limit");
                        }
                        buf.extend_from_slice(&data);
                    }
                }
                buf
            }
        };
        let response = Response {
            blob,
            mimetype,
            encoding,
        };
        if strict_tls && max_bytes.is_none() {
            info!(context, "Inserting {original_url:?} into cache.");
            http_cache_put(context, &url, &response).await?;
        }
        return Ok(response);
    }

    Err(anyhow!("Followed 10 redirections"))
}

/// Retrieves the binary contents of URL using HTTP GET request.
pub async fn read_url_blob(context: &Context, url: &str) -> Result<Response> {
    read_url_blob_with_tls(context, url, true).await
}

/// Bounded, uncached HTTP GET for `get_http_response` (#1186): enforces
/// `max_bytes` on Content-Length and while reading the body, never buffers
/// more than `max_bytes`, and neither reads nor populates `http_cache`.
pub async fn read_url_blob_capped(
    context: &Context,
    url: &str,
    max_bytes: usize,
) -> Result<Response> {
    fetch_url_with_limit(context, url, true, Some(max_bytes)).await
}

/// Retrieves the binary contents of URL using HTTP GET request.
""",
    ),
    dict(
        id="#1186 http cap tests (net/http.rs)",
        file="core/src/net/http.rs",
        applied="mod velta_http_cap_tests",
        anchor="""        t.assert_warn("os error 2").await;
        Ok(())
    }
}""",
        where="after",
        text="\n\n#[cfg(test)]\nmod velta_http_cap_tests {\n    use super::*;\n    use crate::test_utils::TestContext;\n    use tokio::io::{AsyncReadExt, AsyncWriteExt};\n    use tokio::net::TcpListener;\n\n    async fn serve_headers_and_body(head: &str, body: Vec<u8>, hold_open: bool) -> String {\n        let listener = TcpListener::bind(\"127.0.0.1:0\").await.unwrap();\n        let addr = listener.local_addr().unwrap();\n        let head_owned = head.to_string();\n        tokio::spawn(async move {\n            if let Ok((mut sock, _)) = listener.accept().await {\n                let mut req = [0u8; 2048];\n                let _ = sock.read(&mut req).await;\n                if sock.write_all(head_owned.as_bytes()).await.is_err() {\n                    return;\n                }\n                if hold_open {\n                    tokio::time::sleep(std::time::Duration::from_secs(10)).await;\n                    return;\n                }\n                for part in body.chunks(1024) {\n                    if sock.write_all(part).await.is_err() {\n                        return;\n                    }\n                    tokio::time::sleep(std::time::Duration::from_millis(2)).await;\n                }\n            }\n        });\n        format!(\"http://{addr}/cap\")\n    }\n\n    #[tokio::test(flavor = \"multi_thread\", worker_threads = 2)]\n    async fn test_velta_capped_http_rejects_content_length_before_reading_body() -> Result<()> {\n        let url = serve_headers_and_body(\n            \"HTTP/1.1 200 OK\\r\\nContent-Length: 1000000\\r\\nConnection: close\\r\\n\\r\\n\",\n            Vec::new(),\n            true,\n        )\n        .await;\n        let ctx = TestContext::new().await;\n        let res = tokio::time::timeout(\n            std::time::Duration::from_secs(3),\n            read_url_blob_capped(&ctx, &url, 4096),\n        )\n        .await\n        .expect(\"Content-Length over cap must be rejected without waiting for body\");\n        let err = res.unwrap_err().to_string();\n        assert!(err.contains(\"exceeds\"), \"{err}\");\n        Ok(())\n    }\n\n    #[tokio::test(flavor = \"multi_thread\", worker_threads = 2)]\n    async fn test_velta_capped_http_rejects_stream_over_limit_without_length() -> Result<()> {\n        let url = serve_headers_and_body(\n            \"HTTP/1.1 200 OK\\r\\nConnection: close\\r\\n\\r\\n\",\n            vec![b'x'; 64 * 1024],\n            false,\n        )\n        .await;\n        let ctx = TestContext::new().await;\n        let res = tokio::time::timeout(\n            std::time::Duration::from_secs(5),\n            read_url_blob_capped(&ctx, &url, 4096),\n        )\n        .await\n        .expect(\"stream must be aborted at cap, not read to completion\");\n        assert!(res.is_err());\n        Ok(())\n    }\n\n    #[tokio::test(flavor = \"multi_thread\", worker_threads = 2)]\n    async fn test_velta_capped_http_accepts_within_limit() -> Result<()> {\n        let url = serve_headers_and_body(\n            \"HTTP/1.1 200 OK\\r\\nContent-Length: 9\\r\\nContent-Type: text/plain\\r\\nConnection: close\\r\\n\\r\\n\",\n            b\"hello cap\".to_vec(),\n            false,\n        )\n        .await;\n        let ctx = TestContext::new().await;\n        let resp = read_url_blob_capped(&ctx, &url, 4096).await?;\n        assert_eq!(resp.blob, b\"hello cap\");\n        Ok(())\n    }\n}",
    ),
    dict(
        id="#1186 get_http_response bounded body cap (api.rs)",
        file="core/deltachat-jsonrpc/src/api.rs",
        applied="deltachat::net::read_url_blob_capped",
        anchor="""    /// Makes an HTTP GET request and returns a response.
    ///
    /// `url` is the HTTP or HTTPS URL.
    async fn get_http_response(&self, account_id: u32, url: String) -> Result<HttpResponse> {
        let ctx = self.get_context(account_id).await?;
        let response = deltachat::net::read_url_blob(&ctx, &url).await?.into();
        Ok(response)
    }

""",
        where="replace",
        text="""    /// Makes an HTTP GET request and returns a response.
    ///
    /// `url` is the HTTP or HTTPS URL. Bodies over 32 MiB are rejected while streaming.
    async fn get_http_response(&self, account_id: u32, url: String) -> Result<HttpResponse> {
        const MAX_GET_HTTP_RESPONSE_BYTES: usize = 32 * 1024 * 1024;
        let ctx = self.get_context(account_id).await?;
        let response =
            deltachat::net::read_url_blob_capped(&ctx, &url, MAX_GET_HTTP_RESPONSE_BYTES).await?;
        Ok(response.into())
    }

""",
    ),
    dict(
        id="#1186 re-export read_url_blob_capped (net.rs)",
        file="core/src/net.rs",
        applied="pub use http::{Response as HttpResponse, read_url, read_url_blob, read_url_blob_capped};",
        anchor="pub use http::{Response as HttpResponse, read_url, read_url_blob};",
        where="replace",
        text="pub use http::{Response as HttpResponse, read_url, read_url_blob, read_url_blob_capped};",
    ),
]



# --------------------------------------------------------------------------
# engine
# --------------------------------------------------------------------------

def rel(p):
    """Op file path ("core/src/x.rs") -> path relative to the core tree."""
    assert p["file"].startswith("core/"), p["file"]
    return p["file"][len("core/"):]


def lint(patches):
    """Static checks on the op table; returns a list of problems."""
    problems, seen_ids, seen_markers = [], set(), {}
    for p in patches:
        for key in ("id", "file", "applied", "anchor", "text", "where"):
            if not p.get(key):
                problems.append(f"{p.get('id', '?')}: missing {key}")
        if p["id"] in seen_ids:
            problems.append(f"{p['id']}: duplicate id")
        seen_ids.add(p["id"])
        if p["where"] not in ("after", "before", "replace"):
            problems.append(f"{p['id']}: bad where={p['where']!r}")
        if p["applied"] not in p["text"]:
            problems.append(f"{p['id']}: marker does not occur in the op's own text")
        if p["applied"] in p["anchor"]:
            problems.append(f"{p['id']}: marker occurs in the upstream anchor (proves nothing)")
        key = (p["file"], p["applied"])
        if key in seen_markers:
            problems.append(f"{p['id']}: shares its marker with {seen_markers[key]}")
        seen_markers[key] = p["id"]
    return problems


def find_occ(text, anchor, occ):
    idx = -1
    for _ in range(occ):
        idx = text.find(anchor, idx + 1)
        if idx < 0:
            return -1
    return idx


def read(core, relpath):
    # Normalize CRLF → LF: a Windows checkout materialises core/ with CRLF
    # (text=auto), and the quilt table's LF-only markers/anchors would
    # false-MISS in verify (both #10 scheduler ops, 2026-10-23). Writes stay
    # byte-exact via newline=""; on an LF tree this is a no-op.
    with io.open(os.path.join(core, relpath), encoding="utf-8", newline="") as f:
        return f.read().replace("\r\n", "\n")


def write(core, relpath, text):
    with io.open(os.path.join(core, relpath), "w", encoding="utf-8", newline="") as f:
        f.write(text)


def apply_ops(core, patches, out=print):
    """Inserts every op whose marker is missing. Returns (applied, conflicts)."""
    cache, applied, conflicts = {}, [], []
    for p in patches:
        f = rel(p)
        if f not in cache:
            if not os.path.exists(os.path.join(core, f)):
                conflicts.append(f"{p['id']} (file {p['file']} missing)")
                continue
            cache[f] = read(core, f)
        text = cache[f]
        if p["applied"] in text:
            continue
        idx = find_occ(text, p["anchor"], p.get("occ", 1))
        if idx < 0:
            conflicts.append(p["id"])
            continue
        if p["where"] == "replace":
            text = text[:idx] + p["text"] + text[idx + len(p["anchor"]):]
        else:
            at = idx if p["where"] == "before" else idx + len(p["anchor"])
            text = text[:at] + p["text"] + text[at:]
        if p["applied"] not in text:  # cannot happen after lint, but be strict
            conflicts.append(f"{p['id']} (marker absent after insertion)")
            continue
        cache[f] = text
        applied.append(p["id"])
        out(f"applied: {p['id']}")
    if not conflicts:
        for f, text in cache.items():
            write(core, f, text)
    return applied, conflicts


def verify_ops(core, patches):
    """Returns a list of (op id, reason) for every op whose marker is absent."""
    cache, failures = {}, []
    for p in patches:
        f = rel(p)
        if f not in cache:
            path = os.path.join(core, f)
            cache[f] = read(core, f) if os.path.exists(path) else None
        text = cache[f]
        if text is None:
            failures.append((p["id"], f"file {p['file']} missing"))
        elif p["applied"] not in text:
            has_anchor = find_occ(text, p["anchor"], p.get("occ", 1)) >= 0
            failures.append((p["id"], "marker missing (anchor present: run apply)" if has_anchor
                             else "marker missing AND anchor gone (upstream shape changed: port by hand)"))
    return failures


# --------------------------------------------------------------------------
# whole-tree check
# --------------------------------------------------------------------------

SKIP_DIRS = {".git", "target", "node_modules"}


def walk(top):
    # Follow directory symlinks: upstream ships e.g. python/tests/data/key ->
    # ../../../test-data/key, which a Windows checkout materialises as a real
    # directory; both then list the same files with the same bytes.
    out = set()
    for dirpath, dirnames, filenames in os.walk(top, followlinks=True):
        dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS and not d.startswith("target-")]
        for name in filenames:
            out.add(os.path.relpath(os.path.join(dirpath, name), top).replace(os.sep, "/"))
    return out


def git_ignored(core, paths):
    """Subset of `paths` (relative to core) that git ignores in core's repo."""
    if not paths:
        return set()
    try:
        r = subprocess.run(["git", "-C", core, "rev-parse", "--show-toplevel"],
                           capture_output=True, text=True)
        if r.returncode != 0:
            return set()
        r = subprocess.run(["git", "-C", core, "check-ignore", "--stdin", "-z"],
                           input="\0".join(sorted(paths)) + "\0", capture_output=True, text=True)
    except FileNotFoundError:
        return set()
    return {p for p in r.stdout.split("\0") if p}


def same_content(a, b, relpath):
    with open(a, "rb") as fa, open(b, "rb") as fb:
        da, db = fa.read(), fb.read()
    if da == db:
        return True
    # upstream core/.gitattributes: `* text=auto` (git normalises EOLs) except
    # `test-data/** text=false` (raw mail, CRLF is content). Tolerate EOL-only
    # differences only where git itself would normalise them.
    if relpath.startswith("test-data/"):
        return False
    return da.replace(b"\r\n", b"\n") == db.replace(b"\r\n", b"\n")


def tree_check(core, upstream, patches, out=print):
    """Pristine upstream + apply == vendored core? Returns list of problems."""
    problems = []
    with tempfile.TemporaryDirectory(prefix="velta-quilt-") as tmp:
        work = os.path.join(tmp, "core")
        shutil.copytree(upstream, work, symlinks=True,
                        ignore=shutil.ignore_patterns(".git"))
        _, conflicts = apply_ops(work, patches, out=lambda *_: None)
        for c in conflicts:
            problems.append(f"QUILT DOES NOT APPLY TO PRISTINE: {c}")
        if conflicts:
            return problems
        declared = {rel(p) for p in patches}
        up, ven = walk(work), walk(core)
        ignored = git_ignored(core, up | ven)
        for f in sorted((up | ven) - ignored):
            if f not in ven:
                problems.append(f"MISSING (in upstream, not vendored): {f}")
            elif f not in up:
                problems.append(f"EXTRA (vendored, not in upstream; make it a quilt op or remove): {f}")
            elif not same_content(os.path.join(work, f), os.path.join(core, f), f):
                if f in declared:
                    problems.append(f"DRIFT (pristine+quilt != vendored): {f}")
                else:
                    problems.append(f"UNDECLARED CHANGE (outside the quilt's files): {f}")
    return problems


def core_version(core):
    for line in read(core, "Cargo.toml").splitlines():
        if line.startswith("version"):
            return line.split("=", 1)[1].strip().strip('"')
    raise SystemExit("cannot read version from core/Cargo.toml")


def fetch_upstream(version, dest):
    url = f"https://github.com/{UPSTREAM_REPO}/archive/refs/tags/v{version}.tar.gz"
    print(f"fetching {url}")
    with urllib.request.urlopen(url, timeout=120) as r:
        data = r.read()
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as tar:
        top = tar.getnames()[0].split("/")[0]
        # Always use the "data" filter (PEP 706): the old fallback extracted
        # without it on Pythons that lack the filter, which allowed tar-slip.
        if not hasattr(tarfile, "data_filter"):
            raise SystemExit("extracting the upstream core needs a Python with tarfile extraction filters "
                             "(3.12+, or a 3.8-3.11 release that backported PEP 706)")
        tar.extractall(dest, filter="data")
    return os.path.join(dest, top)


# --------------------------------------------------------------------------
# self-test
# --------------------------------------------------------------------------

def self_test():
    import unittest

    OPS = [
        dict(id="A", file="core/src/a.rs", applied="// velta A", anchor="fn a() {\n",
             where="after", text="    // velta A\n"),
        dict(id="B", file="core/src/b.rs", applied="// velta B", anchor="fn b() {}\n",
             where="replace", text="fn b() { /* velta B */ } // velta B\n"),
        dict(id="C", file="core/src/b.rs", applied="// velta C", anchor="fn c() {}\n",
             where="before", occ=2, text="// velta C\n"),
    ]
    PRISTINE = {
        "src/a.rs": "fn a() {\n}\n",
        "src/b.rs": "fn b() {}\nfn c() {}\nfn c() {}\n",
        "src/other.rs": "fn other() {}\n",
        "test-data/mail.eml": "Subject: x\r\n\r\nbody\r\n",
        "README.md": "readme\n",
    }

    def mk(root, files):
        for f, t in files.items():
            path = os.path.join(root, f)
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "w", encoding="utf-8", newline="") as fh:
                fh.write(t)
        return root

    quiet = lambda *_: None

    class T(unittest.TestCase):
        def setUp(self):
            self.tmp = tempfile.mkdtemp(prefix="velta-quilt-test-")
            self.up = mk(os.path.join(self.tmp, "up"), PRISTINE)
            self.core = os.path.join(self.tmp, "core")
            shutil.copytree(self.up, self.core)

        def tearDown(self):
            shutil.rmtree(self.tmp)

        def edit(self, f, old, new):
            t = read(self.core, f)
            self.assertIn(old, t)
            write(self.core, f, t.replace(old, new, 1))

        def test_real_table_lints_clean(self):
            self.assertEqual(lint(PATCHES), [])

        def test_lint_catches_shared_or_foreign_markers(self):
            bad = [dict(OPS[0]), dict(OPS[0], id="A2"), dict(OPS[1], applied="not in text")]
            probs = "\n".join(lint(bad))
            self.assertIn("shares its marker", probs)
            self.assertIn("does not occur in the op's own text", probs)

        def test_apply_then_verify_and_idempotent(self):
            self.assertEqual(len(verify_ops(self.core, OPS)), 3)
            applied, conflicts = apply_ops(self.core, OPS, out=quiet)
            self.assertEqual((len(applied), conflicts), (3, []))
            self.assertEqual(verify_ops(self.core, OPS), [])
            b = read(self.core, "src/b.rs")
            self.assertEqual(b, "fn b() { /* velta B */ } // velta B\nfn c() {}\n// velta C\nfn c() {}\n")
            applied, conflicts = apply_ops(self.core, OPS, out=quiet)
            self.assertEqual((applied, conflicts), ([], []))
            self.assertEqual(read(self.core, "src/b.rs"), b)

        def test_verify_fails_when_marker_and_anchor_both_gone(self):
            # The old false green: marker AND anchor missing was skipped.
            apply_ops(self.core, OPS, out=quiet)
            self.edit("src/a.rs", "fn a() {\n    // velta A\n", "fn renamed() {\n")
            failures = verify_ops(self.core, OPS)
            self.assertEqual([f[0] for f in failures], ["A"])
            self.assertIn("anchor gone", failures[0][1])

        def test_apply_conflict_writes_nothing(self):
            self.edit("src/a.rs", "fn a() {\n", "fn z() {\n")
            applied, conflicts = apply_ops(self.core, OPS, out=quiet)
            self.assertEqual(conflicts, ["A"])
            self.assertEqual(read(self.core, "src/b.rs"), PRISTINE["src/b.rs"])

        def test_tree_check_clean(self):
            apply_ops(self.core, OPS, out=quiet)
            self.assertEqual(tree_check(self.core, self.up, OPS), [])

        def test_tree_check_undeclared_change(self):
            apply_ops(self.core, OPS, out=quiet)
            self.edit("src/other.rs", "other", "other2")
            probs = tree_check(self.core, self.up, OPS)
            self.assertEqual(probs, ["UNDECLARED CHANGE (outside the quilt's files): src/other.rs"])

        def test_tree_check_drift_in_declared_file(self):
            apply_ops(self.core, OPS, out=quiet)
            self.edit("src/a.rs", "}\n", "}\n// hand edit\n")
            probs = tree_check(self.core, self.up, OPS)
            self.assertEqual(probs, ["DRIFT (pristine+quilt != vendored): src/a.rs"])

        def test_tree_check_unapplied_quilt_is_drift(self):
            probs = tree_check(self.core, self.up, OPS)
            self.assertEqual(sorted(probs), ["DRIFT (pristine+quilt != vendored): src/a.rs",
                                             "DRIFT (pristine+quilt != vendored): src/b.rs"])

        def test_tree_check_extra_and_missing(self):
            apply_ops(self.core, OPS, out=quiet)
            mk(self.core, {"src/new.rs": "x\n"})
            os.remove(os.path.join(self.core, "README.md"))
            probs = sorted(tree_check(self.core, self.up, OPS))
            self.assertEqual(probs, [
                "EXTRA (vendored, not in upstream; make it a quilt op or remove): src/new.rs",
                "MISSING (in upstream, not vendored): README.md"])

        def test_tree_check_eol_rules(self):
            apply_ops(self.core, OPS, out=quiet)
            # CRLF->LF outside test-data/: git would normalise, tolerated.
            write(self.core, "README.md", "readme\r\n")
            self.assertEqual(tree_check(self.core, self.up, OPS), [])
            # Inside test-data/: bytes are content.
            write(self.core, "test-data/mail.eml", "Subject: x\n\nbody\n")
            self.assertEqual(tree_check(self.core, self.up, OPS),
                             ["UNDECLARED CHANGE (outside the quilt's files): test-data/mail.eml"])

        def test_tree_check_quilt_must_apply_to_pristine(self):
            write(self.up, "src/a.rs", "fn moved() {\n}\n")
            probs = tree_check(self.core, self.up, OPS)
            self.assertEqual(probs, ["QUILT DOES NOT APPLY TO PRISTINE: A"])

    suite = unittest.defaultTestLoader.loadTestsFromTestCase(T)
    res = unittest.TextTestRunner(verbosity=2).run(suite)
    return 0 if res.wasSuccessful() else 1


# --------------------------------------------------------------------------
# cli
# --------------------------------------------------------------------------

def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("mode", nargs="?", default="apply",
                    choices=["apply", "verify", "tree-check", "self-test"])
    ap.add_argument("--core", default=DEFAULT_CORE)
    ap.add_argument("--upstream")
    ap.add_argument("--fetch", action="store_true")
    a = ap.parse_args(argv)
    core = os.path.abspath(a.core)

    if a.mode == "self-test":
        return self_test()

    problems = lint(PATCHES)
    if problems:
        for p in problems:
            print(f"QUILT TABLE ERROR: {p}")
        return 1

    if a.mode == "apply":
        applied, conflicts = apply_ops(core, PATCHES)
        if conflicts:
            print("\nUPSTREAM SHAPE CHANGED — nothing written; port by hand (see VENDORISSUES.MD):")
            for c in conflicts:
                print(f"  CONFLICT: {c}")
            return 1
        print(f"done — {len(applied)} applied, {len(PATCHES) - len(applied)} already present. "
              "Now: verify, tree-check, cargo check; commit together with the re-vendor")
        return 0

    if a.mode == "verify":
        failures = verify_ops(core, PATCHES)
        for op_id, why in failures:
            print(f"MISSING: {op_id}: {why}")
        print(f"{len(PATCHES) - len(failures)}/{len(PATCHES)} patch ops present")
        return 1 if failures else 0

    # tree-check
    if not a.upstream and not a.fetch:
        print("tree-check needs --upstream DIR or --fetch")
        return 2
    with tempfile.TemporaryDirectory(prefix="velta-upstream-") as tmp:
        upstream = a.upstream or fetch_upstream(core_version(core), tmp)
        problems = tree_check(core, os.path.abspath(upstream), PATCHES)
    for p in problems:
        print(p)
    if problems:
        print(f"tree-check FAILED: {len(problems)} problem(s). Every core change must be a quilt op.")
        return 1
    print(f"tree-check OK: vendored core == upstream v{core_version(core)} + {len(PATCHES)} quilt ops "
          f"({len({p['file'] for p in PATCHES})} files)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
