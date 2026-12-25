//! Tauri commands for LAN tap + 6-digit SAS confirmation profile transfer
//! into Velta CLI/TUI (`packages/velta-transfer`).

use serde::Serialize;
use tokio::sync::Mutex;
use velta_transfer::{DiscoveredReceiver, LanScanner, SenderSession};

#[derive(Default)]
pub struct TransferState {
    scanner: Mutex<Option<LanScanner>>,
    pending: Mutex<Option<SenderSession>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LanConnectInfo {
    pub sas: String,
    pub receiver_name: String,
}

#[tauri::command]
pub async fn transfer_lan_scan_start(
    state: tauri::State<'_, TransferState>,
) -> Result<Vec<DiscoveredReceiver>, String> {
    let mut guard = state.scanner.lock().await;
    if guard.is_none() {
        let scanner = LanScanner::start().map_err(|e| format!("{e:#}"))?;
        *guard = Some(scanner);
    }
    Ok(guard.as_ref().map(|s| s.snapshot()).unwrap_or_default())
}

#[tauri::command]
pub async fn transfer_lan_scan_poll(
    state: tauri::State<'_, TransferState>,
) -> Result<Vec<DiscoveredReceiver>, String> {
    let guard = state.scanner.lock().await;
    Ok(guard.as_ref().map(|s| s.snapshot()).unwrap_or_default())
}

#[tauri::command]
pub async fn transfer_lan_scan_stop(state: tauri::State<'_, TransferState>) -> Result<(), String> {
    let mut guard = state.scanner.lock().await;
    if let Some(scanner) = guard.take() {
        scanner.stop();
    }
    Ok(())
}

#[tauri::command]
pub async fn transfer_lan_connect(
    state: tauri::State<'_, TransferState>,
    receiver: DiscoveredReceiver,
    sender_name: String,
) -> Result<LanConnectInfo, String> {
    // Cancel any previous pending handshake first.
    if let Some(prev) = state.pending.lock().await.take() {
        prev.cancel().await;
    }
    let session = SenderSession::connect(&receiver, &sender_name)
        .await
        .map_err(|e| format!("{e:#}"))?;
    let info = LanConnectInfo {
        sas: session.sas.clone(),
        receiver_name: session.receiver_name.clone(),
    };
    *state.pending.lock().await = Some(session);
    Ok(info)
}

#[tauri::command]
pub async fn transfer_lan_confirm(
    state: tauri::State<'_, TransferState>,
) -> Result<String, String> {
    let session = state
        .pending
        .lock()
        .await
        .take()
        .ok_or_else(|| "no pending transfer confirmation".to_string())?;
    session.confirm().await.map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn transfer_lan_cancel(state: tauri::State<'_, TransferState>) -> Result<(), String> {
    if let Some(session) = state.pending.lock().await.take() {
        session.cancel().await;
    }
    Ok(())
}
