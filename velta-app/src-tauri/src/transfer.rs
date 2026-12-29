//! Tauri commands for LAN tap + 6-digit SAS confirmation profile transfer
//! into Velta CLI/TUI (`packages/velta-transfer`).

use serde::Serialize;
use std::sync::atomic::{AtomicU64, Ordering};
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;
use velta_transfer::{DiscoveredReceiver, LanScanner, SenderSession};

#[derive(Default)]
pub struct TransferState {
    scanner: Mutex<Option<LanScanner>>,
    pending: Mutex<Option<SenderSession>>,
    confirm_cancel: Mutex<Option<CancellationToken>>,
    /// Monotonic token for connects; bumping it also cancels an in-flight connect.
    connect_gen: AtomicU64,
}

impl TransferState {
    fn bump_connect_gen(&self) -> u64 {
        self.connect_gen.fetch_add(1, Ordering::SeqCst).wrapping_add(1)
    }

    fn connect_gen_is_current(&self, gen: u64) -> bool {
        self.connect_gen.load(Ordering::SeqCst) == gen
    }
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
    let gen = state.bump_connect_gen();
    // Cancel any previous pending handshake first. Never hold `pending` across
    // an await: take the old session out first.
    let prev = state.pending.lock().await.take();
    if let Some(prev) = prev {
        prev.cancel().await;
    }
    let session = SenderSession::connect(&receiver, &sender_name)
        .await
        .map_err(|e| format!("{e:#}"))?;
    let mut guard = state.pending.lock().await;
    if !state.connect_gen_is_current(gen) {
        // A newer connect or a cancel won during the handshake: never
        // overwrite `pending` (it belongs to the newer flow, or is empty).
        // Cancel our own session so the receiver's prompt is dismissed and
        // return Err — stale page JS ignores Err for its old seq, whereas a
        // late Ok would make it call transfer_lan_cancel and kill B's session.
        drop(guard);
        session.cancel().await;
        return Err("transfer connect superseded".to_string());
    }
    let info = LanConnectInfo {
        sas: session.sas.clone(),
        receiver_name: session.receiver_name.clone(),
    };
    *guard = Some(session);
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
    // Invalidate an in-flight connect before releasing anything: it will
    // discard and cancel its own session after connect() resolves.
    state.bump_connect_gen();
    if let Some(cancel) = state.confirm_cancel.lock().await.take() {
        cancel.cancel();
    }
    let pending = state.pending.lock().await.take();
    if let Some(session) = pending {
        session.cancel().await;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::TransferState;

    #[test]
    fn connect_generation_invalidates_prior_and_cancelled_connects() {
        let state = TransferState::default();
        let a = state.bump_connect_gen();
        assert!(state.connect_gen_is_current(a));
        let b = state.bump_connect_gen();
        assert!(state.connect_gen_is_current(b) && !state.connect_gen_is_current(a));
        // transfer_lan_cancel bumps without a follow-up connect: A stays invalid.
        state.bump_connect_gen();
        assert!(!state.connect_gen_is_current(a) && !state.connect_gen_is_current(b));
    }
}
