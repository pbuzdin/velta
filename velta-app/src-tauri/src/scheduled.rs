//! Scheduled messages: Tauri commands over `scheduled.json` (pure rules in
//! scheduled_store.rs) plus the Android send path that runs without the
//! WebView. docs/scheduled-messages.md.
//!
//! Desktop: the page's runner (app/js/scheduled.js) sends through
//! rpc-core's sendMessage; this file only stores the document.
//! Android: the shell owns sending (alarm receiver and page both end up in
//! `run_due`), serialized by one async mutex, each item claimed in the file
//! before its send_msg — so the alarm and the page can never both send it.

use crate::scheduled_store as store;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

static FILE_LOCK: Mutex<()> = Mutex::new(());

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn new_id(now: i64) -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    format!("s{now:x}{:x}{n:x}", std::process::id())
}

// Android: AppData resolves to the app's filesDir root — the same place
// ScheduledAlarm.kt reads (like notify-prefs.json). Desktop: local data dir.
// Android: no AppHandle needed (a headless core sends due items too);
// Host::data_dir is the same Context.getDataDir() that AppData resolves to.
fn path(app: &tauri::AppHandle) -> Option<PathBuf> {
    #[cfg(target_os = "android")]
    {
        path_android_or(Some(app))
    }
    #[cfg(not(target_os = "android"))]
    {
        use tauri::Manager;
        app.path().app_local_data_dir().ok().map(|d| d.join(store::FILE))
    }
}

#[cfg(target_os = "android")]
fn path_android_or(app: Option<&tauri::AppHandle>) -> Option<PathBuf> {
    use tauri::Manager;
    if let Some(p) = app.and_then(|a| a.path().resolve(store::FILE, tauri::path::BaseDirectory::AppData).ok()) {
        return Some(p);
    }
    crate::Host::current().data_dir().map(|d| d.join(store::FILE))
}

/// Plain next-wake time (UTC ms) next to a sealed `scheduled.json`, so
/// ScheduledAlarm.kt can arm the alarm at boot without the key (#621).
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub const NEXT_FILE: &str = "scheduled-next";
/// Content of NEXT_FILE when a sealed queue has nothing to wake for. The file
/// is not removed then: ScheduledAlarm.kt takes sealed + no NEXT_FILE as "wake
/// time not recorded yet" and arms a retry.
const NO_WAKE: &str = "none";
/// While locked, a due wake is retried this much later.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
const LOCKED_RETRY_MS: i64 = 15 * 60 * 1000;

fn write_next(p: &Path, doc: &Value) {
    let next = p.with_file_name(NEXT_FILE);
    let want = store::next_wake(doc).map_or_else(|| NO_WAKE.to_string(), |at| at.to_string());
    if std::fs::read_to_string(&next).ok().as_deref() != Some(want.as_str()) {
        let _ = crate::store_seal::write_atomic(&next, want.as_bytes());
    }
}

/// Locked: nothing can be sent. A wake time that has passed moves
/// LOCKED_RETRY_MS ahead, or ScheduledAlarm.kt would re-arm it one second from
/// now. Anything else (NO_WAKE, a later time, not recorded) stays as it is.
/// Returns whether a message was due.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
fn defer_locked(p: &Path, now: i64) -> bool {
    let _g = FILE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let next = p.with_file_name(NEXT_FILE);
    let at = match std::fs::read_to_string(&next) {
        Ok(s) => s.trim().parse::<i64>().ok(),
        // A plaintext queue has no NEXT_FILE; the alarm came from the queue.
        Err(_) => std::fs::read(p)
            .ok()
            .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
            .and_then(|doc| store::next_wake(&doc)),
    };
    let due = at.is_some_and(|at| at <= now);
    if due {
        let _ = crate::store_seal::write_atomic(&next, (now + LOCKED_RETRY_MS).to_string().as_bytes());
    }
    due
}

/// The document, or an error: while the app is locked a sealed store is not
/// read, and a failed open is never treated as an empty queue (a later write
/// would replace the sealed queue with it).
fn read(p: &Path) -> Result<Value, String> {
    let Some(bytes) = crate::store_seal::read(p, crate::store_seal::SCHEDULED)? else {
        return Ok(store::empty());
    };
    let doc = serde_json::from_slice::<Value>(&bytes)
        .ok()
        .filter(Value::is_object)
        .ok_or("scheduled.json is unreadable")?;
    let doc = store::normalize(doc);
    if crate::store_seal::state(p) == crate::store_seal::State::Sealed {
        write_next(p, &doc);
    }
    Ok(doc)
}

fn write(p: &Path, doc: &Value) -> Result<(), String> {
    // Sealed (atomic temp + fsync + rename) when a key is available.
    crate::store_seal::write(p, crate::store_seal::SCHEDULED, doc.to_string().as_bytes())?;
    if crate::store_seal::state(p) == crate::store_seal::State::Sealed {
        write_next(p, doc);
    } else if crate::store_seal::state(p) == crate::store_seal::State::Plain {
        // Plaintext queue: the alarm reads the queue itself.
        let _ = std::fs::remove_file(p.with_file_name(NEXT_FILE));
    }
    Ok(())
}

/// One op under the file lock; returns (doc, result).
pub fn op(app: &tauri::AppHandle, op: &Value) -> Result<(Value, Value), String> {
    let p = path(app).ok_or("no app data dir")?;
    op_at(&p, op)
}

fn op_at(p: &PathBuf, op: &Value) -> Result<(Value, Value), String> {
    let p = p.clone();
    let out = {
        let _g = FILE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let mut doc = read(&p)?;
        let now = now_ms();
        let result = store::apply(&mut doc, op, now, || new_id(now));
        if op["op"].as_str() != Some("list") {
            write(&p, &doc)?;
        }
        (doc, result)
    };
    if op["op"].as_str() != Some("list") {
        rearm();
    }
    Ok(out)
}

#[tauri::command]
pub fn scheduled_op(app: tauri::AppHandle, op: Value) -> Result<Value, String> {
    let (doc, result) = self::op(&app, &op)?;
    Ok(json!({"doc": doc, "result": result}))
}

/// Re-arm the single Android alarm for the next due item (ScheduledAlarm.kt
/// reads scheduled.json itself, so boot re-registration needs no Rust).
#[cfg(target_os = "android")]
pub fn rearm() {
    let r = crate::with_android_class(&crate::APP_SCHEDULED_CLASS, "ScheduledAlarm", |env, context, class_ref| {
        env.call_static_method(class_ref, "rearm", "(Landroid/content/Context;)V", &[(&context).into()])
            .map_err(|e| e.to_string())?;
        Ok(())
    });
    if let Err(e) = r {
        crate::log(&format!("scheduled: rearm failed: {e}"));
    }
}

#[cfg(not(target_os = "android"))]
pub fn rearm() {}

#[cfg(target_os = "android")]
#[tauri::command]
pub fn scheduled_exact_status() -> Result<Value, String> {
    crate::with_android_class(&crate::APP_SCHEDULED_CLASS, "ScheduledAlarm", |env, context, class_ref| {
        let v = env
            .call_static_method(class_ref, "canExact", "(Landroid/content/Context;)Z", &[(&context).into()])
            .and_then(|v| v.z())
            .map_err(|e| e.to_string())?;
        Ok(json!({"exact": v}))
    })
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
pub fn scheduled_exact_status() -> Result<Value, String> {
    Err("exact alarms are only on Android".into())
}

#[cfg(target_os = "android")]
#[tauri::command]
pub fn scheduled_exact_request() -> Result<(), String> {
    crate::with_android_class(&crate::APP_SCHEDULED_CLASS, "ScheduledAlarm", |env, context, class_ref| {
        env.call_static_method(class_ref, "requestExact", "(Landroid/content/Context;)V", &[(&context).into()])
            .map_err(|e| e.to_string())?;
        Ok(())
    })
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
pub fn scheduled_exact_request() -> Result<(), String> {
    Err("exact alarms are only on Android".into())
}

/// Android: send every due item through the in-process core's send_msg
/// (the same JSON-RPC call rpc-core.js sendMessage makes). Returns how
/// many went out.
#[cfg(target_os = "android")]
pub async fn run_due(app: Option<tauri::AppHandle>, wake: bool) -> Result<usize, String> {
    static RUN: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _run = RUN.lock().await;
    let file = path_android_or(app.as_ref()).ok_or("no app data dir")?;
    let op = |o: &Value| op_at(&file, o);
    // #621: while the app is locked the sealed queue is not opened; due
    // items wait for the unlock (the page's runner and the alarm re-arm
    // pick them up afterwards). The error makes the receiver ask the user to
    // open Velta.
    let locked = || {
        let due = defer_locked(&file, now_ms());
        crate::log(&format!("scheduled: run_due skipped, app locked (due={due})"));
        if due { Err("the app is locked".to_string()) } else { Ok(0) }
    };
    let Some((state, tx)) = crate::android_core_tx(std::time::Duration::from_secs(20)).await else {
        // A locked cold start never publishes the channel (init_android_core
        // waits for the unlock).
        if crate::store_seal::app_locked() {
            return locked();
        }
        return Err("core rpc channel not ready".into());
    };
    if let Ok(bytes) = std::fs::read(&file) {
        if crate::ATTACHMENT_KEY.lock().unwrap_or_else(|e| e.into_inner()).is_none()
            && (crate::store_seal::app_locked() || crate::store_seal::is_sealed_bytes(&bytes))
        {
            return locked();
        }
    }
    let (doc, _) = op(&json!({"op": "recover"}))?;
    let mut sent = 0;
    for it in store::due(&doc, now_ms(), wake) {
        let id = it["id"].as_str().unwrap_or_default().to_string();
        let (_, won) = op(&json!({"op": "claim", "id": id}))?;
        if won != json!(true) {
            continue;
        }
        match crate::bg_rpc(&tx, state, "send_msg", store::send_params(&it)).await {
            Ok(_) => {
                op(&json!({"op": "done", "id": id}))?;
                sent += 1;
            }
            Err(e) => {
                crate::log(&format!("scheduled: send {id} failed: {e}"));
                op(&json!({"op": "fail", "id": id, "error": e, "uncertain": store::is_uncertain_error(&e)}))?;
            }
        }
    }
    crate::log(&format!("scheduled: run_due wake={wake} sent={sent}"));
    crate::Host::current().emit("velta-scheduled-changed", ());
    Ok(sent)
}

#[cfg(target_os = "android")]
#[tauri::command]
pub async fn scheduled_run_due(app: tauri::AppHandle, wake: bool) -> Result<usize, String> {
    run_due(Some(app), wake).await
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
pub async fn scheduled_run_due(wake: bool) -> Result<usize, String> {
    let _ = wake;
    Err("the page sends scheduled messages on this platform".into())
}

/// Alarm receiver entry (ScheduledAlarmReceiver.kt, on a goAsync worker
/// thread): sends the due items, blocking up to `max_secs` so the receiver
/// keeps the process alive — an inexact alarm cannot start the foreground
/// service on Android 12+. false = no core in this process (Kotlin then
/// posts an "open Velta to send" notification) or the run failed. A run
/// still going at the deadline counts as taken: the core finishes it.
#[cfg(target_os = "android")]
#[no_mangle]
pub extern "system" fn Java_org_velta_ScheduledAlarmReceiver_scheduledRunBlocking(
    _env: jni::JNIEnv,
    _this: jni::objects::JObject,
    max_secs: jni::sys::jint,
) -> jni::sys::jboolean {
    if crate::android_core().is_none() {
        println!("scheduled wakeup: core not initialized");
        return 0;
    }
    let app = crate::ui_app();
    let max = std::time::Duration::from_secs(max_secs.max(1) as u64);
    let handle = tauri::async_runtime::spawn(async move { run_due(app, true).await });
    let ok = tauri::async_runtime::block_on(async move {
        match tokio::time::timeout(max, handle).await {
            Ok(Ok(Ok(_))) => true,
            Ok(Ok(Err(e))) => {
                crate::log(&format!("scheduled wakeup: {e}"));
                false
            }
            Ok(Err(_)) => false,
            Err(_) => true,
        }
    });
    ok as jni::sys::jboolean
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store_seal::test_support::{key, tmp, Session};

    fn next(p: &Path) -> Option<String> {
        std::fs::read_to_string(p.with_file_name(NEXT_FILE)).ok()
    }

    fn add(p: &PathBuf, due: i64) -> String {
        let item = json!({"accountId": 1, "chatId": 10, "text": "hi", "dueAt": due});
        let (_, r) = op_at(p, &json!({"op": "add", "item": item})).unwrap();
        r["id"].as_str().unwrap().to_string()
    }

    #[test]
    fn sealed_empty_queue_records_that_no_wake_is_needed() {
        let _s = Session::new();
        Session::set(Some(key(6)), false);
        let p = tmp("next-empty").join(store::FILE);

        // What the page's runner does every minute with nothing queued.
        op_at(&p, &json!({"op": "recover"})).unwrap();
        assert_eq!(next(&p).as_deref(), Some("none"));

        // A plaintext queue sealed at startup gets it on the first run.
        std::fs::remove_file(p.with_file_name(NEXT_FILE)).unwrap();
        std::fs::write(&p, br#"{"version":1,"items":[]}"#).unwrap();
        crate::store_seal::migrate_dir(p.parent().unwrap());
        assert_eq!(next(&p), None);
        op_at(&p, &json!({"op": "recover"})).unwrap();
        assert_eq!(next(&p).as_deref(), Some("none"));

        let id = add(&p, 5000);
        assert_eq!(next(&p).as_deref(), Some("5000"));
        op_at(&p, &json!({"op": "remove", "id": id})).unwrap();
        assert_eq!(next(&p).as_deref(), Some("none"));
    }

    #[test]
    fn locked_run_defers_only_a_due_wake() {
        let _s = Session::new();
        Session::set(Some(key(7)), false);
        let p = tmp("next-locked").join(store::FILE);
        op_at(&p, &json!({"op": "recover"})).unwrap();

        // Nothing queued: the alarm stays off.
        Session::set(None, true);
        assert!(!defer_locked(&p, 5000));
        assert_eq!(next(&p).as_deref(), Some("none"));

        Session::set(Some(key(7)), false);
        add(&p, 5000);
        Session::set(None, true);
        assert!(!defer_locked(&p, 4999));
        assert_eq!(next(&p).as_deref(), Some("5000"));
        assert!(defer_locked(&p, 5000));
        let later = (5000 + LOCKED_RETRY_MS).to_string();
        assert_eq!(next(&p), Some(later));

        // The unlock restores the real time.
        Session::set(Some(key(7)), false);
        op_at(&p, &json!({"op": "recover"})).unwrap();
        assert_eq!(next(&p).as_deref(), Some("5000"));

        // Sealed, wake time not recorded yet: left to the Kotlin retry.
        std::fs::remove_file(p.with_file_name(NEXT_FILE)).unwrap();
        Session::set(None, true);
        assert!(!defer_locked(&p, 5000));
        assert_eq!(next(&p), None);
    }

    #[test]
    fn locked_run_defers_a_due_plaintext_queue() {
        let _s = Session::new();
        let p = tmp("next-plain").join(store::FILE);
        add(&p, 5000);
        assert_eq!(next(&p), None);
        Session::set(None, true);
        assert!(!defer_locked(&p, 4999));
        assert_eq!(next(&p), None);
        assert!(defer_locked(&p, 5000));
        assert_eq!(next(&p), Some((5000 + LOCKED_RETRY_MS).to_string()));
    }
}
