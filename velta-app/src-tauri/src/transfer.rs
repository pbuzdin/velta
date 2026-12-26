//! Tauri commands for LAN tap + 6-digit SAS confirmation profile transfer
//! into Velta CLI/TUI (`packages/velta-transfer`).

use serde::Serialize;
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;
use velta_transfer::{DiscoveredReceiver, LanScanner, SenderSession};

#[derive(Default)]
pub struct TransferState {
    scanner: Mutex<Option<LanScanner>>,
    pending: Mutex<Option<SenderSession>>,
    confirm_cancel: Mutex<Option<CancellationToken>>,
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
    let cancel = CancellationToken::new();
    *state.confirm_cancel.lock().await = Some(cancel.clone());
    // On cancel the `session.confirm()` future is dropped, which drops the
    // session's QUIC streams and endpoint and aborts the receiver's prompt.
    let result = tokio::select! {
        res = session.confirm() => res.map_err(|e| format!("{e:#}")),
        _ = cancel.cancelled() => Err("transfer cancelled".to_string()),
    };
    let mut guard = state.confirm_cancel.lock().await;
    if guard.as_ref().is_some_and(|t| t == &cancel) {
        *guard = None;
    }
    result
}

#[tauri::command]
pub async fn transfer_lan_cancel(state: tauri::State<'_, TransferState>) -> Result<(), String> {
    if let Some(cancel) = state.confirm_cancel.lock().await.take() {
        cancel.cancel();
    }
    if let Some(session) = state.pending.lock().await.take() {
        session.cancel().await;
    }
    Ok(())
}
