#![cfg_attr(not(target_os = "android"), allow(dead_code))]
//! Velta Dash command bridge.
//!
//! A second JNI channel beside Loop. Kotlin calls `sendDashLine`; progress
//! and responses call `RpcShim.onDashLine`. The endpoint binds on the first
//! command, not at start. State is `<accounts>/xfer`; received files land
//! in `<accounts>/xfer-in`.
//!
//! Progress is emitted from inside `fetch`. The callback must not wait on
//! another Dash command: that worker is the one blocked in the fetch.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;

use anyhow::{anyhow, Result};
use serde_json::{json, Value};
use tokio::runtime::Runtime;
use tokio::sync::{mpsc, Notify};
use velta_xfer::{should_emit_progress, Ticket, XferState, DEFAULT_TTL};

static DASH_SERVING: AtomicBool = AtomicBool::new(false);
static DASH_LOCK: Mutex<()> = Mutex::new(());
static DASH_WORKER: Mutex<Option<JoinHandle<()>>> = Mutex::new(None);
static DASH_IN: Mutex<Option<mpsc::UnboundedSender<String>>> = Mutex::new(None);
static DASH_STOP: std::sync::RwLock<Option<Arc<Notify>>> = std::sync::RwLock::new(None);

struct DashGuard;

impl Drop for DashGuard {
    fn drop(&mut self) {
        DASH_SERVING.store(false, Ordering::SeqCst);
        if let Ok(mut live) = DASH_IN.lock() {
            *live = None;
        }
        crate::jni_on_dash_exit();
    }
}

pub fn start_dash(dir: String) -> i32 {
    // Read VELTA_DB_KEY per use: the env is cleared between shim sessions.
    velta_xfer::set_attachment_key_provider(Box::new(|| {
        let raw = std::env::var("VELTA_DB_KEY").ok()?;
        velta_attachment::AttachmentKey::from_db_key(&raw)
            .map_err(|err| {
                eprintln!("[xfer] attachment key rejected: {err}");
                err
            })
            .ok()
            .flatten()
    }));
    let _guard = DASH_LOCK.lock().expect("dash start");
    if DASH_SERVING.load(Ordering::SeqCst) {
        return 1;
    }
    if let Some(prev) = DASH_WORKER.lock().expect("dash worker").take() {
        let _ = prev.join();
    }
    let (tx, rx) = mpsc::unbounded_channel();
    let stop = Arc::new(Notify::new());
    *DASH_STOP.write().expect("dash stop") = Some(stop.clone());
    *DASH_IN.lock().expect("dash in") = Some(tx);
    DASH_SERVING.store(true, Ordering::SeqCst);
    match std::thread::Builder::new().name("velta-dash".into()).spawn(move || worker(dir, rx, stop)) {
        Ok(handle) => {
            *DASH_WORKER.lock().expect("dash worker") = Some(handle);
            1
        }
        Err(e) => {
            crate::log(&format!("dash thread: {e}"));
            DASH_SERVING.store(false, Ordering::SeqCst);
            *DASH_IN.lock().expect("dash in") = None;
            -1
        }
    }
}

pub fn stop_dash() -> i32 {
    let _guard = DASH_LOCK.lock().expect("dash stop");
    DASH_SERVING.store(false, Ordering::SeqCst);
    if let Some(stop) = DASH_STOP.write().expect("dash stop").take() {
        stop.notify_one();
    }
    if let Ok(mut live) = DASH_IN.lock() {
        *live = None;
    }
    if let Some(handle) = DASH_WORKER.lock().expect("dash worker").take() {
        let _ = handle.join();
    }
    0
}

pub fn send_dash_line(line: String) -> i32 {
    if !DASH_SERVING.load(Ordering::SeqCst) {
        return -1;
    }
    let tx = match DASH_IN.lock() {
        Ok(guard) => guard.clone(),
        Err(_) => return -1,
    };
    match tx {
        Some(tx) if tx.send(line).is_ok() => 0,
        _ => -1,
    }
}

fn worker(dir: String, mut incoming: mpsc::UnboundedReceiver<String>, stop: Arc<Notify>) {
    let _guard = DashGuard;
    let rt = match Runtime::new() {
        Ok(rt) => rt,
        Err(e) => {
            crate::log(&format!("dash runtime: {e}"));
            fail_queued(&mut incoming, &e.to_string());
            return;
        }
    };
    let accounts = PathBuf::from(dir);
    rt.block_on(async move {
        let state = Arc::new(XferState::default());
        loop {
            tokio::select! {
                biased;
                _ = stop.notified() => break,
                cmd = incoming.recv() => match cmd {
                    Some(line) => {
                        let state = state.clone();
                        let accounts = accounts.clone();
                        tokio::spawn(async move {
                            if let Some(resp) = dispatch(&state, &accounts, &line).await {
                                crate::jni_on_dash_line(&resp);
                            }
                        });
                    }
                    None => break,
                },
            }
        }
        state.close().await;
    });
}

fn fail_queued(incoming: &mut mpsc::UnboundedReceiver<String>, msg: &str) {
    while let Ok(line) = incoming.try_recv() {
        if let Some(resp) = error_for_line(&line, msg) {
            crate::jni_on_dash_line(&resp);
        }
    }
}

async fn dispatch(state: &Arc<XferState>, accounts: &Path, line: &str) -> Option<String> {
    let obj: Value = serde_json::from_str(line).ok()?;
    let id = obj.get("id")?.clone();
    let method = obj.get("method").and_then(|m| m.as_str()).unwrap_or("");
    let params = obj.get("params").cloned().unwrap_or(Value::Array(vec![]));
    let result = call(state, accounts, method, &params).await;
    Some(match result {
        Ok(value) => ok_line(&id, value),
        Err(e) => error_line(&id, &e.to_string()),
    })
}

async fn call(state: &Arc<XferState>, accounts: &Path, method: &str, params: &Value) -> Result<Value> {
    let state_dir = accounts.join("xfer");
    let incoming = accounts.join("xfer-in");
    match method {
        "xfer_offer" => {
            let path = arg(params, 0);
            let relay = opt_str(params, 1);
            let name = opt_str(params, 2);
            let offer_path = validate_offer_path(accounts, Path::new(&path))?;
            let x = velta_xfer::bounded(state.ensure_at(relay, state_dir)).await.map_err(|e| anyhow!(e))?;
            x.sweep();
            let ticket = x
                .offer(&offer_path, name.as_deref(), DEFAULT_TTL)
                .await
                .map_err(|e| anyhow!("{e:#}"))?;
            Ok(Value::String(ticket.encode()))
        }
        "xfer_fetch" => {
            let ticket = arg(params, 0);
            let relay = opt_str(params, 1);
            let peers = str_list(params, 2);
            let t = match Ticket::decode(&ticket) {
                Ok(t) => t,
                Err(e) => {
                    return Ok(json!({ "error": format!("{e:#}"), "code": "bad-ticket", "email": true }));
                }
            };
            let x = velta_xfer::bounded(state.ensure_at(relay, state_dir)).await.map_err(|e| anyhow!(e))?;
            let hash = t.hash.clone();
            let mut last = 0u64;
            let mut first = true;
            let res = x
                .fetch_from(&t, &incoming, &peers, |done, size| {
                    if should_emit_progress(&mut first, &mut last, done, size) {
                        let line = json!({ "event": "xfer-progress", "hash": hash, "done": done, "size": size }).to_string();
                        crate::jni_on_dash_line(&line);
                    }
                })
                .await;
            Ok(match res {
                Ok(p) => json!({ "path": p.to_string_lossy() }),
                Err(e) => json!({ "error": e.to_string(), "code": e.code(), "email": e.wants_email() }),
            })
        }
        "xfer_withdraw" => {
            let hash = arg(params, 0);
            let relay = opt_str(params, 1);
            let x = velta_xfer::bounded(state.running_or_start(relay, state_dir)).await.map_err(|e| anyhow!(e))?;
            x.withdraw(&hash);
            Ok(Value::Null)
        }
        "xfer_status" => {
            let hashes = str_list(params, 0);
            let relay = opt_str(params, 1);
            let x = velta_xfer::bounded(state.running_or_start(relay, state_dir)).await.map_err(|e| anyhow!(e))?;
            let mut out = serde_json::Map::new();
            for h in hashes {
                let v = x.status(&h).map(|o| {
                    json!({ "size": o.size, "exp": o.exp, "delivered": o.delivered, "path": o.path.to_string_lossy() })
                });
                out.insert(h, v.unwrap_or(Value::Null));
            }
            Ok(Value::Object(out))
        }
        "xfer_health" => {
            let relay = opt_str(params, 0);
            let x = match tokio::time::timeout(
                std::time::Duration::from_secs(5),
                state.ensure_at(relay.clone(), state_dir),
            )
            .await
            {
                Ok(Ok(x)) => x,
                Ok(Err(e)) => {
                    return Ok(json!({ "ready": false, "relay": relay, "relayConnected": false, "error": e }));
                }
                Err(_) => {
                    return Ok(json!({ "ready": false, "relay": relay, "relayConnected": false, "error": "timeout" }));
                }
            };
            let (relay_url, relay_connected, direct) = x.connectivity().await;
            Ok(json!({ "ready": true, "relay": relay_url, "relayConnected": relay_connected, "direct": direct }))
        }
        "xfer_file_size" => {
            let path = arg(params, 0);
            let n = tokio::task::spawn_blocking(move || velta_xfer::plaintext_len(Path::new(&path)))
                .await
                .map_err(|e| anyhow!("{e}"))?
                .map_err(|e| anyhow!(e))?;
            Ok(json!(n))
        }
        _ => Err(anyhow!("unknown method")),
    }
}

fn arg(params: &Value, i: usize) -> String {
    params.get(i).and_then(|v| v.as_str()).unwrap_or("").to_string()
}

fn opt_str(params: &Value, i: usize) -> Option<String> {
    params.get(i).and_then(|v| v.as_str()).filter(|s| !s.is_empty()).map(|s| s.to_string())
}

fn str_list(params: &Value, i: usize) -> Vec<String> {
    params
        .get(i)
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|v| v.as_str().map(|s| s.to_string())).collect())
        .unwrap_or_default()
}

fn ok_line(id: &Value, result: Value) -> String {
    json!({"jsonrpc":"2.0","id": id, "result": result}).to_string()
}

fn error_line(id: &Value, msg: &str) -> String {
    json!({"jsonrpc":"2.0","id": id, "error": {"code": -1, "message": msg}}).to_string()
}

fn error_for_line(line: &str, msg: &str) -> Option<String> {
    let obj: Value = serde_json::from_str(line).ok()?;
    Some(error_line(obj.get("id")?, msg))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn unknown_method_is_an_rpc_error() {
        let state = Arc::new(XferState::default());
        let line = r#"{"jsonrpc":"2.0","id":3,"method":"nope","params":[]}"#;
        let resp = dispatch(&state, Path::new("."), line).await.unwrap();
        let parsed: Value = serde_json::from_str(&resp).unwrap();
        assert_eq!(parsed["id"], 3);
        assert_eq!(parsed["error"]["message"], "unknown method");
    }
}

/// Rejects private files inside `accounts/` (such as `dc.db`, `accounts.toml`,
/// `xfer/identity.key`, or `p2p/`): inside `accounts/`, only files under a
/// `*-blobs` directory, `xfer-in/`, or `xfer/out/` may be offered.
fn validate_offer_path(accounts: &Path, raw: &Path) -> Result<PathBuf> {
    use std::path::Component;
    let canon = std::fs::canonicalize(raw).map_err(|e| anyhow!("path not usable: {e}"))?;
    if !canon.is_file() {
        return Err(anyhow!("path outside allowed scope"));
    }
    let acc_canon = std::fs::canonicalize(accounts).unwrap_or_else(|_| accounts.to_path_buf());
    if let Ok(rel) = canon.strip_prefix(&acc_canon) {
        let mut names: Vec<&str> = Vec::new();
        for c in rel.components() {
            match c {
                Component::Normal(n) => match n.to_str() {
                    Some(n) => names.push(n),
                    None => return Err(anyhow!("path outside allowed scope")),
                },
                _ => return Err(anyhow!("path outside allowed scope")),
            }
        }
        let Some((_file, dirs)) = names.split_last() else {
            return Err(anyhow!("path outside allowed scope"));
        };
        let allowed = dirs.iter().enumerate().any(|(i, d)| {
            d.ends_with("-blobs")
                || (i == 0 && *d == "xfer-in")
                || (i == 0 && *d == "xfer" && dirs.get(1) == Some(&"out"))
        });
        if !allowed {
            return Err(anyhow!("path outside allowed scope"));
        }
    }
    Ok(canon)
}

#[cfg(test)]
mod offer_scope_tests {
    use super::*;

    #[test]
    fn validate_offer_path_blocks_private_accounts_files_and_allows_blobs() {
        let dir = std::env::temp_dir().join(format!("velta-dash-scope-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let accounts = dir.join("accounts");
        let blobs = accounts.join("1").join("dc.db-blobs");
        let xfer_in = accounts.join("xfer-in");
        let xfer_out = accounts.join("xfer").join("out");
        let xfer_root = accounts.join("xfer");
        let p2p = accounts.join("p2p");
        for d in [&blobs, &xfer_in, &xfer_out, &p2p] {
            std::fs::create_dir_all(d).unwrap();
        }
        let ok_blob = blobs.join("photo.jpg");
        let ok_in = xfer_in.join("recv.bin");
        let ok_out = xfer_out.join("abc123");
        let bad_db = accounts.join("1").join("dc.db");
        let bad_toml = accounts.join("accounts.toml");
        let bad_id = xfer_root.join("identity.key");
        let bad_p2p = p2p.join("identity.key");
        let outside = dir.join("picked.mp4");
        for f in [&ok_blob, &ok_in, &ok_out, &bad_db, &bad_toml, &bad_id, &bad_p2p, &outside] {
            std::fs::write(f, b"x").unwrap();
        }

        assert!(validate_offer_path(&accounts, &ok_blob).is_ok());
        assert!(validate_offer_path(&accounts, &ok_in).is_ok());
        assert!(validate_offer_path(&accounts, &ok_out).is_ok());
        assert!(validate_offer_path(&accounts, &outside).is_ok());

        assert!(validate_offer_path(&accounts, &accounts).is_err());
        assert!(validate_offer_path(&accounts, &bad_db).is_err());
        assert!(validate_offer_path(&accounts, &bad_toml).is_err());
        assert!(validate_offer_path(&accounts, &bad_id).is_err());
        assert!(validate_offer_path(&accounts, &bad_p2p).is_err());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
