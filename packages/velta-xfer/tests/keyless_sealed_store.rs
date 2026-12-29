use std::fs;
use std::sync::Mutex;
use std::time::Duration;

use velta_attachment::AttachmentKey;
use velta_xfer::XferState;

static TEST_KEY: Mutex<Option<AttachmentKey>> = Mutex::new(None);

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn keyless_session_on_sealed_storage_refused_and_files_untouched() {
    let key = AttachmentKey::from_db_key(&format!("x'{}'", "5".repeat(64)))
        .unwrap()
        .unwrap();
    velta_xfer::set_attachment_key_provider(Box::new(|| TEST_KEY.lock().unwrap().clone()));
    *TEST_KEY.lock().unwrap() = Some(key);

    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path().join("xfer-state");
    let src = tmp.path().join("src-doc.bin");
    fs::write(&src, b"document plaintext bytes for transfer test").unwrap();

    let state = XferState::default();
    let x = state.ensure_at(None, dir.clone()).await.unwrap();
    let node_before = x.node_id();
    let ticket = x.offer(&src, None, Duration::from_secs(3600)).await.unwrap();
    let hash = ticket.hash.clone();
    assert!(x.status(&hash).is_some());

    let id_path = dir.join("identity.key");
    let offers_path = dir.join("offers.json");
    assert!(velta_attachment::is_encrypted(&id_path).unwrap());
    assert!(velta_attachment::is_encrypted(&offers_path).unwrap());
    let id_bytes = fs::read(&id_path).unwrap();
    let offers_bytes = fs::read(&offers_path).unwrap();
    let out_files_before = fs::read_dir(dir.join("out")).unwrap().count();

    // Session lock/close drops the key and stops the endpoint.
    state.close().await;
    drop(x);
    *TEST_KEY.lock().unwrap() = None;

    let state2 = XferState::default();
    let r1 = state2.ensure_at(None, dir.clone()).await;
    let state3 = XferState::default();
    let r2 = state3.running_or_start(None, dir.clone()).await;

    let id_untouched = fs::read(&id_path).unwrap() == id_bytes && velta_attachment::is_encrypted(&id_path).unwrap();
    let offers_untouched =
        fs::read(&offers_path).unwrap() == offers_bytes && velta_attachment::is_encrypted(&offers_path).unwrap();
    let out_files_after = fs::read_dir(dir.join("out")).unwrap().count();

    state2.close().await;
    state3.close().await;
    *TEST_KEY.lock().unwrap() = Some(AttachmentKey::from_db_key(&format!("x'{}'", "5".repeat(64))).unwrap().unwrap());
    let state4 = XferState::default();
    let unlocked = state4.ensure_at(None, dir.clone()).await;
    let (same_node, offer_back) = match &unlocked {
        Ok(x4) => (x4.node_id() == node_before, x4.status(&hash).is_some()),
        Err(_) => (false, false),
    };
    state4.close().await;

    assert!(id_untouched, "identity.key changed or became plaintext");
    assert!(offers_untouched, "offers.json changed or became plaintext");
    assert!(r1.is_err(), "ensure_at must refuse keyless start on sealed state");
    assert!(r2.is_err(), "running_or_start must refuse keyless start on sealed state");
    assert_eq!(out_files_after, out_files_before, "stored out/ copies changed");
    assert!(same_node && offer_back, "keyed reopen after lock keeps node id and offers");
}
