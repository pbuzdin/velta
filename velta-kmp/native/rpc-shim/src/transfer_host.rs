#![cfg_attr(not(target_os = "android"), allow(dead_code))]
//! JNI bridge for LAN tap + 6-digit SAS confirmation profile transfer
//! (`packages/velta-transfer`) on KMP Android.

use std::sync::{Mutex, OnceLock};

use serde_json::json;
use tokio::runtime::Runtime;
use velta_transfer::{DiscoveredReceiver, LanScanner, SenderSession};

static RT: OnceLock<Runtime> = OnceLock::new();
static SCANNER: Mutex<Option<LanScanner>> = Mutex::new(None);
static PENDING: Mutex<Option<SenderSession>> = Mutex::new(None);

fn runtime() -> Result<&'static Runtime, String> {
    if let Some(rt) = RT.get() {
        return Ok(rt);
    }
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .map_err(|e| format!("transfer runtime: {e}"))?;
    let _ = RT.set(rt);
    RT.get().ok_or_else(|| "transfer runtime unavailable".to_string())
}

pub fn scan_start() -> String {
    let Ok(rt) = runtime() else {
        return "[]".to_string();
    };
    let mut guard = SCANNER.lock().unwrap_or_else(|e| e.into_inner());
    if guard.is_none() {
        let _enter = rt.enter();
        if let Ok(scanner) = LanScanner::start() {
            *guard = Some(scanner);
        }
    }
    let list = guard.as_ref().map(|s| s.snapshot()).unwrap_or_default();
    serde_json::to_string(&list).unwrap_or_else(|_| "[]".to_string())
}

pub fn scan_poll() -> String {
    let guard = SCANNER.lock().unwrap_or_else(|e| e.into_inner());
    let list = guard.as_ref().map(|s| s.snapshot()).unwrap_or_default();
    serde_json::to_string(&list).unwrap_or_else(|_| "[]".to_string())
}

pub fn scan_stop() {
    let mut guard = SCANNER.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(scanner) = guard.take() {
        scanner.stop();
    }
}

pub fn connect(receiver_json: String, sender_name: String) -> String {
    let rt = match runtime() {
        Ok(r) => r,
        Err(e) => return json!({"error": e}).to_string(),
    };
    let receiver: DiscoveredReceiver = match serde_json::from_str(&receiver_json) {
        Ok(r) => r,
        Err(e) => return json!({"error": format!("invalid receiver: {e}")}).to_string(),
    };
    // Cancel any previous pending handshake.
    if let Some(prev) = PENDING.lock().unwrap_or_else(|e| e.into_inner()).take() {
        rt.block_on(prev.cancel());
    }
    match rt.block_on(SenderSession::connect(&receiver, &sender_name)) {
        Ok(session) => {
            let resp = json!({
                "sas": session.sas,
                "receiverName": session.receiver_name,
            })
            .to_string();
            *PENDING.lock().unwrap_or_else(|e| e.into_inner()) = Some(session);
            resp
        }
        Err(e) => json!({"error": format!("{e:#}")}).to_string(),
    }
}

pub fn confirm() -> String {
    let rt = match runtime() {
        Ok(r) => r,
        Err(e) => return json!({"error": e}).to_string(),
    };
    let Some(session) = PENDING.lock().unwrap_or_else(|e| e.into_inner()).take() else {
        return json!({"error": "no pending transfer confirmation"}).to_string();
    };
    match rt.block_on(session.confirm()) {
        Ok(qr) => json!({"qr": qr}).to_string(),
        Err(e) => json!({"error": format!("{e:#}")}).to_string(),
    }
}

pub fn cancel() {
    let Ok(rt) = runtime() else { return };
    if let Some(session) = PENDING.lock().unwrap_or_else(|e| e.into_inner()).take() {
        rt.block_on(session.cancel());
    }
}
