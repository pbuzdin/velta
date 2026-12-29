//! Tauri commands for Velta Dash (#470). The engine is [`velta_xfer`];
//! this module keeps path scope checks, the app-local state dir, and the
//! `xfer-progress` event. Command names stay `xfer_*`.

use std::path::{Path, PathBuf};
use std::time::Duration;

use tauri::Manager;

pub use velta_xfer::{sha_sidecar, write_plaintext_hash, xfer_display_text, PlainHasher, XferState, DEFAULT_TTL};

/// Reads the key at use time. Android sets `VELTA_DB_KEY`; desktop leaves
/// it unset and the upload static is the key. A captured key would go stale
/// when the session locks.
pub fn install_key_provider() {
    velta_xfer::set_attachment_key_provider(Box::new(|| {
        if let Ok(raw) = std::env::var("VELTA_DB_KEY") {
            if let Some(key) = velta_attachment::AttachmentKey::from_db_key(raw.trim()).ok().flatten() {
                return Some(key);
            }
        }
        crate::ATTACHMENT_KEY.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }));
}

fn state_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(app.path().app_local_data_dir().map_err(|e| e.to_string())?.join("xfer"))
}

/// After unlock (`spawn_sidecar` already set `ATTACHMENT_KEY`): clear the lock
/// flag synchronously, then rebind the Dash endpoint with the session key so
/// sealed offers load and new offers/stored copies stay sealed. Mirrors Loop's
/// `p2p::app_unlocked`.
pub fn app_unlocked(app: &tauri::AppHandle) {
    let Some(state) = app.try_state::<XferState>() else { return };
    state.set_locked(false);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Some(state) = app.try_state::<XferState>() {
            if let Ok(dir) = state_dir(&app) {
                if let Err(e) = state.ensure_at(None, dir).await {
                    crate::log(&format!("dash: endpoint restart after unlock failed: {e}"));
                }
            }
        }
    });
}

/// Offers a file for an iroh transfer; returns the ticket string to mail.
/// `relay` is the chatmail relay's advertised iroh relay (get_server_metadata),
/// or null for direct paths only. `name` is the name the receiver sees.
#[tauri::command]
pub async fn xfer_offer(
    state: tauri::State<'_, XferState>,
    app: tauri::AppHandle,
    path: String,
    relay: Option<String>,
    name: Option<String>,
    ttl_secs: Option<u64>,
) -> Result<String, String> {
    let x = velta_xfer::bounded(state.ensure_at(relay, state_dir(&app)?)).await?;
    x.sweep();
    // #609: offer path is caller-supplied — canonicalize + scope check before
    // reading/sealing/hashing anything off the filesystem.
    let path = crate::canonical_user_path(&app, &path)?;
    let ttl = ttl_secs.map(Duration::from_secs).unwrap_or(DEFAULT_TTL);
    Ok(x.offer(&path, name.as_deref(), ttl).await.map_err(|e| format!("{e:#}"))?.encode())
}

/// Fetches a ticket into the accounts dir. Returns `{path}` on success, or
/// `{error, code, email}` where `email: true` means "ask the sender to mail it".
#[tauri::command]
pub async fn xfer_fetch(
    state: tauri::State<'_, XferState>,
    app: tauri::AppHandle,
    ticket: String,
    relay: Option<String>,
    peers: Option<Vec<String>>,
) -> Result<serde_json::Value, String> {
    use tauri::Emitter;
    let t = match velta_xfer::Ticket::decode(&ticket) {
        Ok(t) => t,
        Err(e) => return Ok(serde_json::json!({ "error": format!("{e:#}"), "code": "bad-ticket", "email": true })),
    };
    let x = velta_xfer::bounded(state.ensure_at(relay, state_dir(&app)?)).await?;
    let dir = crate::accounts_dir(&app).join("xfer-in");
    let hash = t.hash.clone();
    let mut last = 0u64;
    let mut first = true;
    let peers = peers.unwrap_or_default();
    let res = x
        .fetch_from(&t, &dir, &peers, |done, size| {
            if velta_xfer::should_emit_progress(&mut first, &mut last, done, size) {
                let _ = app.emit("xfer-progress", serde_json::json!({ "hash": hash, "done": done, "size": size }));
            }
        })
        .await;
    Ok(match res {
        Ok(p) => serde_json::json!({ "path": p.to_string_lossy() }),
        Err(e) => serde_json::json!({ "error": e.to_string(), "code": e.code(), "email": e.wants_email() }),
    })
}

/// Stops offering a file (delivered, mailed, or expired) and deletes the
/// stored copy.
#[tauri::command]
pub async fn xfer_withdraw(
    state: tauri::State<'_, XferState>,
    app: tauri::AppHandle,
    hash: String,
    relay: Option<String>,
) -> Result<(), String> {
    let dir = state_dir(&app)?;
    let x = velta_xfer::bounded(state.running_or_start(relay, dir)).await?;
    x.withdraw(&hash);
    Ok(())
}

/// State of open offers for the UI's resend loop: `{hash: {size, exp,
/// delivered, path} | null}`. `path` is the stored copy to mail when a
/// ticket expires undelivered. Starts the endpoint (serving the saved
/// offers again) if it is not running yet.
#[tauri::command]
pub async fn xfer_status(
    state: tauri::State<'_, XferState>,
    app: tauri::AppHandle,
    hashes: Vec<String>,
    relay: Option<String>,
) -> Result<serde_json::Value, String> {
    let dir = state_dir(&app)?;
    let x = velta_xfer::bounded(state.running_or_start(relay, dir)).await?;
    let mut out = serde_json::Map::new();
    for h in hashes {
        let v = x.status(&h).map(|o| {
            serde_json::json!({ "size": o.size, "exp": o.exp, "delivered": o.delivered, "path": o.path.to_string_lossy() })
        });
        out.insert(h, v.unwrap_or(serde_json::Value::Null));
    }
    Ok(serde_json::Value::Object(out))
}

/// Plaintext size of a file the composer is about to send (sealed uploads
/// are VLTA ciphertext on disk), without reading it into the webview.
#[tauri::command]
pub async fn xfer_file_size(app: tauri::AppHandle, path: String) -> Result<u64, String> {
    // #609: caller-supplied path — scope check before opening anything.
    let path = crate::canonical_user_path(&app, &path)?;
    tokio::task::spawn_blocking(move || velta_xfer::plaintext_len(Path::new(&path)))
        .await
        .map_err(|e| e.to_string())?
}

/// Pre-send check: can this device offer a file right now? Starts the
/// endpoint if needed and waits up to 4 s for it to reach its home relay.
/// `{ready, relay, relayConnected, direct}`: `relayConnected` false with a
/// relay means a receiver on another network can't reach us right now.
#[tauri::command]
pub async fn xfer_health(
    state: tauri::State<'_, XferState>,
    app: tauri::AppHandle,
    relay: Option<String>,
) -> Result<serde_json::Value, String> {
    // Answers within ~11 s whatever happens; a failure is a reason the
    // composer can show, not a rejected call. 5 s, not ENSURE_MAX.
    let dir = state_dir(&app)?;
    let x = match tokio::time::timeout(Duration::from_secs(5), state.ensure_at(relay.clone(), dir)).await {
        Ok(Ok(x)) => x,
        Ok(Err(e)) => return Ok(serde_json::json!({ "ready": false, "relay": relay, "relayConnected": false, "error": e })),
        Err(_) => return Ok(serde_json::json!({ "ready": false, "relay": relay, "relayConnected": false, "error": "timeout" })),
    };
    let (relay_url, relay_connected, direct) = x.connectivity().await;
    Ok(serde_json::json!({ "ready": true, "relay": relay_url, "relayConnected": relay_connected, "direct": direct }))
}
