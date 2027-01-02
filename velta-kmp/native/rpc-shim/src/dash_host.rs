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

use std::path::{Component, Path, PathBuf};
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
static CACHE_DIR: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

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

pub fn start_dash(dir: String, cache_dir: String) -> i32 {
    let _ = CACHE_DIR.set(PathBuf::from(cache_dir));
    // Read the in-memory session key per use: cleared between shim sessions.
    velta_xfer::set_attachment_key_provider(Box::new(|| {
        let raw = crate::session_db_key()?;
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
    match std::thread::Builder::new()
        .name("velta-dash".into())
        .spawn(move || worker(dir, rx, stop))
    {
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

async fn call(
    state: &Arc<XferState>,
    accounts: &Path,
    method: &str,
    params: &Value,
) -> Result<Value> {
    let state_dir = accounts.join("xfer");
    let incoming = accounts.join("xfer-in");
    match method {
        "xfer_offer" => {
            let path = arg(params, 0);
            let relay = opt_str(params, 1);
            let name = opt_str(params, 2);
            let offer_path = validate_offer_path(accounts, Path::new(&path))?;
            let x = velta_xfer::bounded(state.ensure_at(relay, state_dir))
                .await
                .map_err(|e| anyhow!(e))?;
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
                    return Ok(
                        json!({ "error": format!("{e:#}"), "code": "bad-ticket", "email": true }),
                    );
                }
            };
            let x = velta_xfer::bounded(state.ensure_at(relay, state_dir))
                .await
                .map_err(|e| anyhow!(e))?;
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
                Err(e) => {
                    json!({ "error": e.to_string(), "code": e.code(), "email": e.wants_email() })
                }
            })
        }
        "xfer_withdraw" => {
            let hash = arg(params, 0);
            let relay = opt_str(params, 1);
            let x = velta_xfer::bounded(state.running_or_start(relay, state_dir))
                .await
                .map_err(|e| anyhow!(e))?;
            x.withdraw(&hash);
            Ok(Value::Null)
        }
        "xfer_status" => {
            let hashes = str_list(params, 0);
            let relay = opt_str(params, 1);
            let x = velta_xfer::bounded(state.running_or_start(relay, state_dir))
                .await
                .map_err(|e| anyhow!(e))?;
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
                    return Ok(
                        json!({ "ready": false, "relay": relay, "relayConnected": false, "error": e }),
                    );
                }
                Err(_) => {
                    return Ok(
                        json!({ "ready": false, "relay": relay, "relayConnected": false, "error": "timeout" }),
                    );
                }
            };
            let (relay_url, relay_connected, direct) = x.connectivity().await;
            Ok(
                json!({ "ready": true, "relay": relay_url, "relayConnected": relay_connected, "direct": direct }),
            )
        }
        "xfer_file_size" => {
            let path = arg(params, 0);
            let n =
                tokio::task::spawn_blocking(move || velta_xfer::plaintext_len(Path::new(&path)))
                    .await
                    .map_err(|e| anyhow!("{e}"))?
                    .map_err(|e| anyhow!(e))?;
            Ok(json!(n))
        }
        _ => Err(anyhow!("unknown method")),
    }
}

fn arg(params: &Value, i: usize) -> String {
    params
        .get(i)
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string()
}

fn opt_str(params: &Value, i: usize) -> Option<String> {
    params
        .get(i)
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
}

fn str_list(params: &Value, i: usize) -> Vec<String> {
    params
        .get(i)
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(|s| s.to_string()))
                .collect()
        })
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

/// Rejects private files inside `accounts/` and unpicked paths outside app
/// media/staging scope. Mirrors Tauri `media_rel_allowed` + explicit staging:
/// inside `accounts/` only media `-blobs` roots at known depth, `xfer-in/` or
/// `xfer/out/`; inside app cacheDir only `attach-*`/`share-*` staged files in
/// cache root or files directly in `edits/`. Everything else (`dc.db`,
/// `accounts.toml`, `dbkey.wrap`, `shared_prefs`, unsealed scratch caches,
/// unpicked sibling files, deep `a/b/-blobs` paths) is rejected.
fn validate_offer_path(accounts: &Path, raw: &Path) -> Result<PathBuf> {
    let canon = std::fs::canonicalize(raw).map_err(|e| anyhow!("path not usable: {e}"))?;
    if !canon.is_file() {
        return Err(anyhow!("path outside allowed scope"));
    }
    let acc_canon = std::fs::canonicalize(accounts).unwrap_or_else(|_| accounts.to_path_buf());
    let cache_canon = CACHE_DIR
        .get()
        .map(|p| std::fs::canonicalize(p).unwrap_or_else(|_| p.clone()));
    if offer_path_in_scope(&acc_canon, cache_canon.as_deref(), &canon) {
        Ok(canon)
    } else {
        Err(anyhow!("path outside allowed scope"))
    }
}

fn is_acct_dir_name(s: &str) -> bool {
    if !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()) {
        return true;
    }
    let b = s.as_bytes();
    b.len() == 36
        && b.iter().enumerate().all(|(i, c)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                *c == b'-'
            } else {
                c.is_ascii_hexdigit()
            }
        })
}

fn is_blob_root_name(s: &str) -> bool {
    s.len() > "-blobs".len() && s.ends_with("-blobs")
}

/// Pure scope decision on canonical paths (`canon` canonicalized regular file,
/// `acc_canon`/`cache_canon` canonical roots). Pure so tests never race on
/// global `OnceLock` state.
fn offer_path_in_scope(acc_canon: &Path, cache_canon: Option<&Path>, canon: &Path) -> bool {
    if let Ok(rel) = canon.strip_prefix(acc_canon) {
        let mut names: Vec<&str> = Vec::new();
        for c in rel.components() {
            match c {
                Component::Normal(n) => match n.to_str() {
                    Some(s) if !s.is_empty() => names.push(s),
                    _ => return false,
                },
                _ => return false,
            }
        }
        let Some((_file, dirs)) = names.split_last() else {
            return false;
        };
        if dirs.is_empty() {
            return false;
        }
        if dirs.first() == Some(&"xfer-in") {
            return true;
        }
        if dirs.first() == Some(&"xfer") && dirs.get(1) == Some(&"out") {
            return true;
        }
        if is_blob_root_name(dirs[0]) {
            return true;
        }
        if dirs.len() >= 2 && is_acct_dir_name(dirs[0]) && is_blob_root_name(dirs[1]) {
            return true;
        }
        if dirs.len() >= 3
            && dirs[0] == "accounts"
            && is_acct_dir_name(dirs[1])
            && is_blob_root_name(dirs[2])
        {
            return true;
        }
        return false;
    }

    if let Some(cache) = cache_canon {
        if let Ok(rel) = canon.strip_prefix(cache) {
            let mut names: Vec<&str> = Vec::new();
            for c in rel.components() {
                match c {
                    Component::Normal(n) => match n.to_str() {
                        Some(s) if !s.is_empty() => names.push(s),
                        _ => return false,
                    },
                    _ => return false,
                }
            }
            if names.len() == 1 {
                let n = names[0];
                if n.starts_with('.') {
                    return false;
                }
                if let Some(rest) = n.strip_prefix("attach-") {
                    return !rest.is_empty();
                }
                if let Some(rest) = n.strip_prefix("share-") {
                    return !rest.is_empty();
                }
                return false;
            }
            if names.len() == 2 && names[0] == "edits" {
                return !names[1].starts_with('.');
            }
            return false;
        }
    }
    false
}

#[cfg(test)]
mod offer_scope_tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering as AtomicOrdering};

    static NEXT_DIR: AtomicU64 = AtomicU64::new(0);

    #[test]
    fn offer_scope_allows_only_media_roots_and_staged_composer_files() {
        let tag = NEXT_DIR.fetch_add(1, AtomicOrdering::Relaxed);
        let dir =
            std::env::temp_dir().join(format!("velta-dash-scope-{}-{tag}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let accounts = dir.join("files").join("accounts");
        let cache = dir.join("cache");
        let prefs = dir.join("shared_prefs");
        let blobs = accounts.join("1").join("dc.db-blobs");
        let p2p_blobs = accounts.join("p2p-blobs").join("peer1");
        let nested_acct_blobs = accounts.join("accounts").join("2").join("dc.db-blobs");
        let deep_fake_blobs = accounts.join("a").join("b").join("c-blobs");
        let xfer_in = accounts.join("xfer-in");
        let xfer_out = accounts.join("xfer").join("out");
        let xfer_part = accounts.join("xfer").join("part");
        let xfer_root = accounts.join("xfer");
        let p2p = accounts.join("p2p");
        let acct_dir = accounts.join("1");
        let edits = cache.join("edits");
        for d in [
            &blobs,
            &p2p_blobs,
            &nested_acct_blobs,
            &deep_fake_blobs,
            &xfer_in,
            &xfer_out,
            &xfer_part,
            &xfer_root,
            &p2p,
            &acct_dir,
            &edits,
            &prefs,
            &cache.join("unsealed-blobs"),
            &cache.join("open-docs"),
        ] {
            std::fs::create_dir_all(d).unwrap();
        }

        let ok_files = [
            blobs.join("photo.jpg"),
            p2p_blobs.join("a.bin"),
            nested_acct_blobs.join("n.png"),
            xfer_in.join("recv.bin"),
            xfer_out.join("abc123"),
            cache.join("attach-111-photo.jpg"),
            cache.join("share-222-doc.pdf"),
            edits.join("123-crop.jpg"),
        ];
        for f in &ok_files {
            std::fs::write(f, b"x").unwrap();
        }
        let bad_files = [
            acct_dir.join("dc.db"),
            accounts.join("accounts.toml"),
            xfer_root.join("identity.key"),
            p2p.join("identity.key"),
            xfer_part.join("inflight.bin"),
            deep_fake_blobs.join("x.bin"),
            cache.join("unsealed-blobs").join("cachedkey"),
            cache.join("open-docs").join("ts").join("doc.pdf"),
            cache.join("backup-123.tar"),
            cache.join("random.txt"),
            edits.join("nested").join("deep.jpg"),
            prefs.join("velta_prefs.xml"),
            dir.join("files").join("dbkey.wrap"),
            dir.join("picked.mp4"),
            dir.join("unseal-or-other.bin"),
        ];
        for f in &bad_files {
            if let Some(p) = f.parent() {
                std::fs::create_dir_all(p).unwrap();
            }
            std::fs::write(f, b"x").unwrap();
        }

        let acc_canon = std::fs::canonicalize(&accounts).unwrap();
        let cache_canon = std::fs::canonicalize(&cache).unwrap();

        for f in &ok_files {
            let c = std::fs::canonicalize(f).unwrap();
            assert!(
                offer_path_in_scope(&acc_canon, Some(&cache_canon), &c),
                "expected allowed: {f:?}"
            );
        }
        for f in &bad_files {
            let c = std::fs::canonicalize(f).unwrap();
            assert!(
                !offer_path_in_scope(&acc_canon, Some(&cache_canon), &c),
                "expected rejected: {f:?}"
            );
        }

        // Non-canonical `..` escape inside accounts still resolves and is rejected.
        let via_traversal = blobs.join("..").join("dc.db");
        let c = std::fs::canonicalize(&via_traversal).unwrap();
        assert!(!offer_path_in_scope(&acc_canon, Some(&cache_canon), &c));

        // Public wrapper checks canonicalization, is_file and returns generic error.
        let outside = dir.join("picked.mp4");
        assert!(validate_offer_path(&accounts, &blobs.join("photo.jpg")).is_ok());
        assert!(validate_offer_path(&accounts, &outside).is_err());
        assert!(validate_offer_path(&accounts, &accounts).is_err());
        assert!(validate_offer_path(&accounts, &dir.join("nonexistent.bin")).is_err());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
