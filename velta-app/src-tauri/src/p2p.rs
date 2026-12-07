//! Local-only P2P chat over iroh — Tauri glue.
//!
//! The engine itself (wire protocol, pairing, 1:1 + group chat, media
//! transfer, folder zips, at-rest vault) lives in the shared `velta-p2p`
//! crate (`packages/velta-p2p`), one source for this shell and the KMP
//! rpc-shim. This module keeps only what is Tauri-shaped: the managed
//! state, the `#[tauri::command]` surface, the `p2p-event` WebView sink,
//! and app-lock start/stop.

use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};

use anyhow::{anyhow, Result};
use serde_json::Value;
use std::path::PathBuf;

pub use velta_p2p::*;

// ---------------------------------------------------------------------------
// Tauri glue: managed state + commands
// ---------------------------------------------------------------------------

/// Shareable handle to the engine slot, for the async startup task.
pub type EngineSlot = std::sync::Arc<Mutex<Option<Arc<P2p>>>>;

/// Managed state; the commands take `State<'_, P2pState>`, so exactly this
/// type (not a wrapper) must be passed to `app.manage()`. The engine fills in
/// asynchronously after setup, so commands must tolerate it not being ready
/// for the first moments.
pub struct P2pState {
    engine: EngineSlot,
    /// Data directory for a restart after `p2p_set_enabled(true)`.
    dir: std::sync::Mutex<Option<PathBuf>>,
    /// Media blob root for a restart (set together with `dir`).
    blobs: std::sync::Mutex<Option<PathBuf>>,
    /// Whether the engine should run. The startup task checks this after
    /// `P2p::start` so a disable request racing the boot spawn still wins.
    enabled: std::sync::Arc<std::sync::Mutex<bool>>,
}

impl P2pState {
    pub fn empty() -> Self {
        Self {
            engine: std::sync::Arc::new(Mutex::new(None)),
            dir: std::sync::Mutex::new(None),
            blobs: std::sync::Mutex::new(None),
            enabled: std::sync::Arc::new(std::sync::Mutex::new(false)),
        }
    }

    /// A clone of the engine slot to hand to [`spawn_startup`].
    pub fn slot(&self) -> EngineSlot {
        self.engine.clone()
    }

    /// A clone of the enabled flag to hand to [`spawn_startup`].
    pub fn enabled_flag(&self) -> std::sync::Arc<std::sync::Mutex<bool>> {
        self.enabled.clone()
    }

    pub fn set_dir(&self, dir: PathBuf) {
        *self.dir.lock().unwrap() = Some(dir);
    }

    pub fn set_blobs(&self, blobs: PathBuf) {
        *self.blobs.lock().unwrap() = Some(blobs);
    }

    pub fn blobs(&self) -> Option<PathBuf> {
        self.blobs.lock().unwrap().clone()
    }
}

fn engine(state: &P2pState) -> Result<Arc<P2p>> {
    state
        .engine
        .lock()
        .unwrap()
        .clone()
        .ok_or_else(|| anyhow!("P2P engine is still starting"))
}

/// The engine's UI sink: emits `p2p-event` to the WebView; on Android every
/// event also feeds the transfer foreground-service observer (#454).
fn event_sink(app: tauri::AppHandle) -> Sink {
    Sink::Events(Arc::new(move |value: Value| {
        #[cfg(target_os = "android")]
        crate::saf::observe(&value);
        use tauri::Emitter;
        let _ = app.emit("p2p-event", value);
    }))
}

#[cfg(target_os = "android")]
fn set_multicast_lock(held: bool) {
    let result = crate::with_android_class(
        &crate::APP_P2P_MULTICAST_CLASS,
        "P2pMulticastLock",
        |env, context, class| {
            if held {
                env.call_static_method(
                    class,
                    "acquire",
                    "(Landroid/content/Context;)V",
                    &[context.into()],
                )
            } else {
                env.call_static_method(class, "release", "()V", &[])
            }
            .map_err(|e| e.to_string())?;
            Ok(())
        },
    );
    if let Err(e) = result {
        crate::log(&format!("p2p multicast lock update failed: {e}"));
    }
}

#[cfg(not(target_os = "android"))]
fn set_multicast_lock(_held: bool) {}

/// Starts the engine on Tauri's async runtime and publishes it into `slot`,
/// unless the engine was disabled (the flag is re-checked after `P2p::start`
/// so a disable request racing the spawn still wins).
pub fn spawn_startup(
    app: tauri::AppHandle,
    slot: EngineSlot,
    enabled: std::sync::Arc<std::sync::Mutex<bool>>,
    dir: PathBuf,
    blobs_dir: PathBuf,
) {
    let enabled_guard = enabled.lock().unwrap();
    if !*enabled_guard {
        crate::log("p2p chat engine disabled — not starting");
        return;
    }
    if APP_LOCKED.load(Ordering::SeqCst) {
        crate::log("p2p chat engine not started: the app is locked");
        return;
    }
    set_multicast_lock(true);
    // One start at a time, and none over a running engine (the page asks
    // again after every reload and the unlock hook asks too).
    if slot.lock().unwrap().is_some() || STARTING.swap(true, Ordering::SeqCst) {
        return;
    }
    drop(enabled_guard);
    tauri::async_runtime::spawn(async move {
        let started = P2p::start(dir, blobs_dir, event_sink(app.clone())).await;
        match started {
            Ok(engine) => {
                let publish = {
                    let enabled_guard = enabled.lock().unwrap();
                    let publish = *enabled_guard && !APP_LOCKED.load(Ordering::SeqCst);
                    if publish {
                        *slot.lock().unwrap() = Some(engine.clone());
                    } else {
                        set_multicast_lock(false);
                    }
                    STARTING.store(false, Ordering::SeqCst);
                    publish
                };
                if !publish {
                    engine.close().await;
                    crate::log("p2p chat engine not started: disabled or app locked meanwhile");
                    return;
                }
                crate::log("p2p chat engine started");
            }
            Err(e) => {
                let _enabled_guard = enabled.lock().unwrap();
                set_multicast_lock(false);
                STARTING.store(false, Ordering::SeqCst);
                crate::log(&format!("p2p chat engine failed to start: {e:#}"));
            }
        }
    });
}

static STARTING: AtomicBool = AtomicBool::new(false);
/// Set between an app lock and the next unlock.
static APP_LOCKED: AtomicBool = AtomicBool::new(false);

/// App lock: stops the Loop engine and seals its directory (no read, no
/// write) before the key goes away. The preference stays on, so
/// [`app_unlocked`] brings Loop back.
pub fn app_locked(app: &tauri::AppHandle) {
    use tauri::Manager;
    APP_LOCKED.store(true, Ordering::SeqCst);
    let Some(state) = app.try_state::<P2pState>() else {
        set_multicast_lock(false);
        return;
    };
    let running = {
        let _enabled_guard = state.enabled.lock().unwrap();
        set_multicast_lock(false);
        state.engine.lock().unwrap().take()
    };
    if let Some(engine) = running {
        velta_p2p::vault::lock(engine.dir());
        tauri::async_runtime::spawn(async move {
            engine.close().await;
            crate::log("p2p chat engine stopped: app locked");
        });
    }
}

/// After an unlock (the attachment key is set again): reopens Loop when it
/// is on. Migrates plaintext state files on the first keyed start.
pub fn app_unlocked(app: &tauri::AppHandle) {
    use tauri::Manager;
    let Some(state) = app.try_state::<P2pState>() else {
        APP_LOCKED.store(false, Ordering::SeqCst);
        return;
    };
    let _enabled_guard = state.enabled.lock().unwrap();
    APP_LOCKED.store(false, Ordering::SeqCst);
    drop(_enabled_guard);
    let (Some(dir), Some(blobs)) = (state.dir.lock().unwrap().clone(), state.blobs()) else {
        return;
    };
    let (slot, enabled) = (state.slot(), state.enabled_flag());
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        // An engine that started on the lock screen ran without the key:
        // restart it so its plaintext files are sealed now.
        let running = {
            let _enabled_guard = enabled.lock().unwrap();
            let running = slot.lock().unwrap().take();
            if running.is_some() {
                set_multicast_lock(false);
            }
            running
        };
        if let Some(engine) = running {
            engine.close().await;
        }
        spawn_startup(app, slot, enabled, dir, blobs);
    });
}

#[tauri::command]
pub fn p2p_status(state: tauri::State<'_, P2pState>) -> Result<Value, String> {
    engine(&state)
        .map_err(|e| e.to_string())
        .map(|e| e.status())
}

/// Enables or disables the Local chat engine. Disabling stops all engine
/// tasks (the endpoint socket is released); enabling restarts it. The
/// preference itself lives in the WebView's localStorage and is applied on
/// every boot, so a disable here just needs to outlive this session.
#[tauri::command]
pub async fn p2p_set_enabled(
    state: tauri::State<'_, P2pState>,
    app: tauri::AppHandle,
    enabled: bool,
) -> Result<(), String> {
    if enabled {
        *state.enabled.lock().unwrap() = true;
        // The page asks on load, usually before the desktop boot has read the
        // database key. An engine started now would run keyless (plaintext
        // state files, no sealed vault) and the boot's own start would then
        // find the slot taken. Wait until the key is in place.
        #[cfg(not(target_os = "android"))]
        {
            use tauri::Manager;
            if let Some(boot) = app.try_state::<crate::RpcState>() {
                boot.wait_for_boot().await;
            }
        }
        let dir = state
            .dir
            .lock()
            .unwrap()
            .clone()
            .ok_or("p2p data dir unavailable")?;
        let Some(blobs) = state.blobs() else {
            return Err("p2p blobs dir unavailable".into());
        };
        spawn_startup(app, state.slot(), state.enabled_flag(), dir, blobs);
    } else {
        let running = {
            let mut enabled_guard = state.enabled.lock().unwrap();
            *enabled_guard = false;
            set_multicast_lock(false);
            state.engine.lock().unwrap().take()
        };
        if let Some(engine) = running {
            engine.close().await;
            crate::log("p2p chat engine stopped");
        }
    }
    Ok(())
}

/// At-rest seal for Loop blobs. The WebView owns the preference; this only
/// flips the process flag the engine reads at the start of each transfer.
#[tauri::command]
pub fn p2p_set_seal(enabled: bool) {
    set_seal_media(enabled);
}

#[tauri::command]
pub fn p2p_set_name(state: tauri::State<'_, P2pState>, name: String) -> Result<(), String> {
    engine(&state)
        .map_err(|e| e.to_string())?
        .set_name(name)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn p2p_create_invite(state: tauri::State<'_, P2pState>) -> Result<String, String> {
    let engine = engine(&state).map_err(|e| e.to_string())?;
    engine.create_invite().await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn p2p_accept_invite(
    state: tauri::State<'_, P2pState>,
    ticket: String,
) -> Result<Value, String> {
    let engine = engine(&state).map_err(|e| e.to_string())?;
    engine
        .accept_invite(&ticket)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn p2p_send(
    state: tauri::State<'_, P2pState>,
    peer_id: String,
    text: String,
    reply_to: Option<String>,
    reply_text: Option<String>,
) -> Result<serde_json::Value, String> {
    engine(&state)
        .map_err(|e| e.to_string())?
        .send(&peer_id, &text, reply_to.as_deref(), reply_text.as_deref())
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn p2p_send_file(
    state: tauri::State<'_, P2pState>,
    app: tauri::AppHandle,
    peer_id: String,
    path: String,
    name: String,
    caption: String,
) -> Result<serde_json::Value, String> {
    // V-07/#65: like every path the renderer names, this one needs
    // Rust-side pick evidence before we read the file and send it.
    crate::picked::check(&app, std::path::Path::new(&path))?;
    // Returns once the outgoing row exists. The copy runs in the background.
    let engine = engine(&state).map_err(|e| e.to_string())?;
    let size = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
    let shown = name.clone();
    let (id, stored_path) = tauri::async_runtime::spawn_blocking(move || {
        engine
            .send_file(&peer_id, &path, &name, &caption)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())??;
    Ok(
        serde_json::json!({ "id": id, "path": stored_path.to_string_lossy(), "name": shown, "size": size }),
    )
}

/// #454 follow-up: sends a picked folder as one STORE zip built in Rust.
/// Returns `{id, path, name, size}`.
#[tauri::command]
pub async fn p2p_send_folder(
    state: tauri::State<'_, P2pState>,
    app: tauri::AppHandle,
    peer_id: String,
    path: String,
    caption: String,
) -> Result<serde_json::Value, String> {
    crate::picked::check(&app, std::path::Path::new(&path))?;
    let engine = engine(&state).map_err(|e| e.to_string())?;
    let (id, stored, name) = tauri::async_runtime::spawn_blocking(move || {
        engine
            .send_folder(&peer_id, &path, &caption)
            .map_err(|e| format!("{e:#}"))
    })
    .await
    .map_err(|e| e.to_string())??;
    let size = std::fs::metadata(&stored).map(|m| m.len()).unwrap_or(0);
    Ok(
        serde_json::json!({ "id": id, "path": stored.to_string_lossy(), "name": name, "size": size }),
    )
}

/// #454 Android: sends a folder picked with `saf_pick_tree` as one streamed
/// zip (same reply as `p2p_send_folder`).
#[cfg(target_os = "android")]
#[tauri::command]
pub async fn p2p_send_tree(
    state: tauri::State<'_, P2pState>,
    peer_id: String,
    uri: String,
    caption: String,
) -> Result<serde_json::Value, String> {
    crate::saf::check_picked(&uri)?;
    let engine = engine(&state).map_err(|e| e.to_string())?;
    let (id, stored, name, size) = tauri::async_runtime::spawn_blocking(move || {
        let (base, listing) = crate::saf::list_tree(&uri)?;
        let plan = velta_p2p::zip::FolderZip::from_listing(listing)?;
        let len = plan.len();
        let (id, stored, name) = engine.send_zip(&peer_id, plan, &base, &caption)?;
        anyhow::Ok((id, stored, name, len))
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| format!("{e:#}"))?;
    Ok(
        serde_json::json!({ "id": id, "path": stored.to_string_lossy(), "name": name, "size": size }),
    )
}

/// #454 Android: sends a `content://` file picked in the system picker,
/// read once straight into the stored copy (no uploads/ copy first).
/// Returns `{id, path, name, size}`.
#[cfg(target_os = "android")]
#[tauri::command]
pub async fn p2p_send_content_uri(
    state: tauri::State<'_, P2pState>,
    peer_id: String,
    uri: String,
    caption: String,
) -> Result<serde_json::Value, String> {
    if !uri.starts_with("content://") {
        return Err("not a content URI".into());
    }
    let engine = engine(&state).map_err(|e| e.to_string())?;
    let (id, stored, name, size) = tauri::async_runtime::spawn_blocking(move || {
        let (name, size) = crate::saf::describe(&uri)?;
        let reader = crate::saf::open_read(&uri)?;
        let (id, stored) = engine.send_reader(&peer_id, &name, size, reader, &caption)?;
        anyhow::Ok((id, stored, name, size))
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| format!("{e:#}"))?;
    Ok(
        serde_json::json!({ "id": id, "path": stored.to_string_lossy(), "name": sanitize_name(&name), "size": size }),
    )
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
pub async fn p2p_send_tree(
    peer_id: String,
    uri: String,
    caption: String,
) -> Result<serde_json::Value, String> {
    let _ = (peer_id, uri, caption);
    Err("folder trees are Android-only".into())
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
pub async fn p2p_send_content_uri(
    peer_id: String,
    uri: String,
    caption: String,
) -> Result<serde_json::Value, String> {
    let _ = (peer_id, uri, caption);
    Err("content URIs are Android-only".into())
}

/// #454 Android: the transfer notification's Cancel.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) fn cancel_many(app: &tauri::AppHandle, pairs: &[(String, String)]) {
    use tauri::Manager;
    let Some(state) = app.try_state::<P2pState>() else {
        return;
    };
    let Ok(engine) = engine(&state) else { return };
    for (peer, id) in pairs {
        let _ = engine.cancel_file(peer, id);
    }
}

/// #454: resumes an interrupted 1:1 send from what the receiver holds.
#[tauri::command]
pub fn p2p_resume_file(
    state: tauri::State<'_, P2pState>,
    peer_id: String,
    id: String,
) -> Result<(), String> {
    engine(&state)
        .map_err(|e| e.to_string())?
        .resume_file(&peer_id, &id)
        .map_err(|e| e.to_string())
}

/// #454: cancels a 1:1 transfer in either direction.
#[tauri::command]
pub fn p2p_cancel_file(
    state: tauri::State<'_, P2pState>,
    peer_id: String,
    id: String,
) -> Result<(), String> {
    engine(&state)
        .map_err(|e| e.to_string())?
        .cancel_file(&peer_id, &id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn p2p_remove_peer(state: tauri::State<'_, P2pState>, peer_id: String) -> Result<(), String> {
    engine(&state)
        .map_err(|e| e.to_string())?
        .remove_peer(&peer_id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn p2p_messages(
    state: tauri::State<'_, P2pState>,
    peer_id: String,
    limit: Option<usize>,
) -> Result<Vec<Value>, String> {
    engine(&state)
        .map_err(|e| e.to_string())?
        .messages(&peer_id, limit.unwrap_or(200))
        .map_err(|e| e.to_string())
}

/// Pairs with a nearby (LAN-beaconed) device: the frontend calls this when the
/// user taps a device in the "Nearby" list — no QR needed.
#[tauri::command]
pub async fn p2p_pair_nearby(
    state: tauri::State<'_, P2pState>,
    node_id: String,
) -> Result<Value, String> {
    let engine = engine(&state).map_err(|e| e.to_string())?;
    engine
        .pair_nearby(&node_id)
        .await
        .map_err(|e| e.to_string())
}

/// Approves or denies a pending pairing request (the `pair-request` event).
#[tauri::command]
pub fn p2p_approve_pair(
    state: tauri::State<'_, P2pState>,
    node_id: String,
    accept: bool,
) -> Result<(), String> {
    engine(&state)
        .map_err(|e| e.to_string())?
        .approve_pair(&node_id, accept)
        .map_err(|e| e.to_string())
}

// -- Local group chats (Phase 2). Same shape as the 1:1 commands above. -----

/// Creates a group of this device plus 1..=3 paired devices.
#[tauri::command]
pub fn p2p_group_create(
    state: tauri::State<'_, P2pState>,
    name: String,
    member_ids: Vec<String>,
) -> Result<Value, String> {
    engine(&state)
        .map_err(|e| e.to_string())?
        .group_create(&name, &member_ids)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn p2p_group_add(
    state: tauri::State<'_, P2pState>,
    gid: String,
    node_id: String,
) -> Result<Value, String> {
    engine(&state)
        .map_err(|e| e.to_string())?
        .group_add(&gid, &node_id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn p2p_group_remove(
    state: tauri::State<'_, P2pState>,
    gid: String,
    node_id: String,
) -> Result<Value, String> {
    engine(&state)
        .map_err(|e| e.to_string())?
        .group_remove(&gid, &node_id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn p2p_group_rename(
    state: tauri::State<'_, P2pState>,
    gid: String,
    name: String,
) -> Result<Value, String> {
    engine(&state)
        .map_err(|e| e.to_string())?
        .group_rename(&gid, &name)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn p2p_group_disband(state: tauri::State<'_, P2pState>, gid: String) -> Result<Value, String> {
    engine(&state)
        .map_err(|e| e.to_string())?
        .group_disband(&gid)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn p2p_group_leave(state: tauri::State<'_, P2pState>, gid: String) -> Result<Value, String> {
    engine(&state)
        .map_err(|e| e.to_string())?
        .group_leave(&gid)
        .map_err(|e| e.to_string())
}

/// Typing hint for a 1:1 chat (`peer_id`) or a group (`gid`). Best effort:
/// returns how many peers it reached (0 for offline / protocol-1 peers).
#[tauri::command]
pub fn p2p_typing(
    state: tauri::State<'_, P2pState>,
    peer_id: Option<String>,
    gid: Option<String>,
    on: bool,
) -> Result<usize, String> {
    let e = engine(&state).map_err(|e| e.to_string())?;
    match (peer_id, gid) {
        (Some(p), None) => e
            .typing_peer(&p, on)
            .map(|r| r as usize)
            .map_err(|e| e.to_string()),
        (None, Some(g)) => e.typing_group(&g, on).map_err(|e| e.to_string()),
        _ => Err("give either peerId or gid".to_string()),
    }
}

/// Deletes the local data of a group that is over (left / removed / disbanded).
#[tauri::command]
pub fn p2p_group_delete(state: tauri::State<'_, P2pState>, gid: String) -> Result<(), String> {
    engine(&state)
        .map_err(|e| e.to_string())?
        .group_delete(&gid)
        .map_err(|e| e.to_string())
}

/// `{created: [...], member: [...]}`: what unpairing this device does to groups.
#[tauri::command]
pub fn p2p_peer_groups(
    state: tauri::State<'_, P2pState>,
    peer_id: String,
) -> Result<Value, String> {
    engine(&state)
        .map_err(|e| e.to_string())?
        .peer_group_impact(&peer_id)
        .map_err(|e| e.to_string())
}

/// Returns `{id, seq, ts, tsEff, queued}`.
#[tauri::command]
pub fn p2p_group_send(
    state: tauri::State<'_, P2pState>,
    gid: String,
    text: String,
    reply_to: Option<String>,
    reply_text: Option<String>,
) -> Result<serde_json::Value, String> {
    engine(&state)
        .map_err(|e| e.to_string())?
        .group_send(&gid, &text, reply_to.as_deref(), reply_text.as_deref())
        .map_err(|e| e.to_string())
}

/// Sends a media file to the group's online members (32 MiB cap). Returns
/// `{id, ts, tsEff, file, members: [{id, state}]}`; progress follows as
/// `group-file-progress` events.
#[tauri::command]
pub async fn p2p_group_send_file(
    state: tauri::State<'_, P2pState>,
    app: tauri::AppHandle,
    gid: String,
    path: String,
    name: String,
    caption: Option<String>,
) -> Result<serde_json::Value, String> {
    // V-07/#65: same pick-evidence gate as p2p_send_file.
    crate::picked::check(&app, std::path::Path::new(&path))?;
    // Copies the file: off the UI thread.
    let engine = engine(&state).map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        engine
            .group_send_file(&gid, &path, &name, caption.as_deref().unwrap_or(""))
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Sends a group file again to one member that missed it or whose stream failed.
#[tauri::command]
pub fn p2p_group_file_retry(
    state: tauri::State<'_, P2pState>,
    gid: String,
    id: String,
    member: String,
) -> Result<(), String> {
    engine(&state)
        .map_err(|e| e.to_string())?
        .group_file_retry(&gid, &id, &member)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn p2p_group_messages(
    state: tauri::State<'_, P2pState>,
    gid: String,
    limit: Option<usize>,
) -> Result<Vec<Value>, String> {
    engine(&state)
        .map_err(|e| e.to_string())?
        .group_messages(&gid, limit.unwrap_or(200))
        .map_err(|e| e.to_string())
}
