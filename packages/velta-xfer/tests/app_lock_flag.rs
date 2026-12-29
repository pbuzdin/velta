use std::fs;
use std::time::Duration;

use velta_xfer::XferState;

struct ResetLock;
impl Drop for ResetLock {
    fn drop(&mut self) {
        velta_xfer::set_app_locked(false);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn lock_flag_blocks_starts_writes_and_offer_copies() {
    let _reset = ResetLock;
    let tmp = tempfile::tempdir().unwrap();
    let fresh_dir = tmp.path().join("fresh-xfer");
    let src = tmp.path().join("src.bin");
    fs::write(&src, b"sample data to offer").unwrap();

    // Unlocked: endpoint starts normally.
    let state = XferState::default();
    let x = state.ensure_at(None, fresh_dir.clone()).await.unwrap();

    velta_xfer::set_app_locked(true);
    assert!(velta_xfer::app_locked());
    assert!(state.ensure_at(None, fresh_dir.clone()).await.is_err());
    assert!(state.running_or_start(None, fresh_dir.clone()).await.is_err());
    let never_started_dir = tmp.path().join("never-started");
    assert!(XferState::default().ensure_at(None, never_started_dir.clone()).await.is_err());
    assert!(!never_started_dir.join("identity.key").exists(), "no key file written while locked");

    assert!(x.offer(&src, None, Duration::from_secs(60)).await.is_err());
    assert!(!fresh_dir.join("offers.json").exists(), "no offers.json written while locked");
    let out_dir = fresh_dir.join("out");
    let out_count = if out_dir.exists() { fs::read_dir(&out_dir).unwrap().count() } else { 0 };
    assert_eq!(out_count, 0, "no stored copy written while locked");
    assert_eq!(x.sweep(), 0);
    state.close().await;

    // Unlocked again: endpoint can start and offer writes normally.
    velta_xfer::set_app_locked(false);
    let state2 = XferState::default();
    let x2 = state2.ensure_at(None, fresh_dir.clone()).await.unwrap();
    assert!(x2.offer(&src, None, Duration::from_secs(60)).await.is_ok());
    assert!(fresh_dir.join("offers.json").exists());
    state2.close().await;
}
