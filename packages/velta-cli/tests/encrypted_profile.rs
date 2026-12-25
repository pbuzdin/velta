//! Attachments of a profile opened with a database key are ciphertext on disk.

use std::time::Duration;

use deltachat::blob::open_blob;
use deltachat::chat::add_device_msg;
use deltachat::context::{Context, ContextBuilder};
use deltachat::message::{Message, Viewtype};
use deltachat::EventType;
use velta_cli::core_client::{messages, wait_sent, SendOutcome};

async fn open_keyed(dir: &std::path::Path) -> Context {
    #[allow(deprecated)]
    ContextBuilder::new(dir.join("dc.db"))
        .with_id(1)
        .with_password(velta_dbkey::core_env_key(&"ab".repeat(32)))
        .open()
        .await
        .unwrap()
}

/// 8x4 black PNG.
const PNG: &[u8] =
    b"\x89\x50\x4e\x47\x0d\x0a\x1a\x0a\x00\x00\x00\x0d\x49\x48\x44\x52\x00\x00\x00\x08\
    \x00\x00\x00\x04\x08\x00\x00\x00\x00\x96\xa6\x21\x2c\x00\x00\x00\x0b\x49\x44\x41\
    \x54\x78\xda\x63\x60\x20\x0c\x00\x00\x24\x00\x01\x25\xc2\xa8\xe3\x00\x00\x00\x00\
    \x49\x45\x4e\x44\xae\x42\x60\x82";

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn image_attachments_are_read_through_the_core() {
    let dir = tempfile::tempdir().unwrap();
    let ctx = open_keyed(dir.path()).await;
    let mut msg = Message::new(Viewtype::Image);
    msg.set_file_from_bytes(&ctx, "photo.png", PNG).unwrap();
    let id = add_device_msg(&ctx, None, Some(&mut msg)).await.unwrap();
    let chat = Message::load_from_db(&ctx, id).await.unwrap().get_chat_id();

    let rows = messages(&ctx, chat.to_u32(), 50, None).await.unwrap();
    let row = rows.iter().find(|r| r.id == id.to_u32()).unwrap();
    let path = row.image_path.as_deref().unwrap();
    assert!(std::fs::read(path).unwrap().starts_with(b"VLTA"));

    // The placeholder shows the size of the picture, not of the ciphertext.
    let size = format!(", {} B]", PNG.len());
    assert!(row.attachment.as_ref().unwrap().ends_with(&size), "{row:?}");
    let blob = open_blob(&ctx, path).unwrap();
    #[cfg(feature = "graphics")]
    {
        let img = velta_cli::graphics::decode_bounded(blob).unwrap();
        assert_eq!((img.width(), img.height()), (8, 4));
    }
    #[cfg(not(feature = "graphics"))]
    assert_eq!(blob.read_all().unwrap(), PNG);
}

/// No relay here, so nothing can be delivered: only the waiting is tested.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn waiting_for_delivery_ends_on_the_event_or_the_timeout() {
    let dir = tempfile::tempdir().unwrap();
    let ctx = open_keyed(dir.path()).await;
    let mut msg = Message::new_text("hi".into());
    let id = add_device_msg(&ctx, None, Some(&mut msg)).await.unwrap();
    let chat_id = Message::load_from_db(&ctx, id).await.unwrap().get_chat_id();

    let events = ctx.get_event_emitter();
    let other = EventType::MsgDelivered {
        chat_id,
        msg_id: deltachat::message::MsgId::new(id.to_u32() + 1),
    };
    ctx.emit_event(other);
    let short = Duration::from_millis(300);
    let started = std::time::Instant::now();
    let outcome = wait_sent(&ctx, &events, id.to_u32(), short).await.unwrap();
    assert_eq!(outcome, SendOutcome::Queued);
    assert!(started.elapsed() >= short);

    ctx.emit_event(EventType::MsgFailed {
        chat_id,
        msg_id: id,
    });
    let started = std::time::Instant::now();
    let long = Duration::from_secs(60);
    wait_sent(&ctx, &events, id.to_u32(), long).await.unwrap();
    assert!(started.elapsed() < Duration::from_secs(30));
}

/// Paging back after the oldest loaded message was deleted must return the
/// messages before it, not the newest ones again.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn older_messages_survive_a_deleted_anchor() {
    let dir = tempfile::tempdir().unwrap();
    let ctx = open_keyed(dir.path()).await;
    let mut ids = Vec::new();
    let mut chat = None;
    for i in 0..8 {
        let mut msg = Message::new(Viewtype::Text);
        msg.set_text(format!("m{i}"));
        let id = add_device_msg(&ctx, None, Some(&mut msg)).await.unwrap();
        chat.get_or_insert(Message::load_from_db(&ctx, id).await.unwrap().get_chat_id());
        ids.push(id);
    }
    let chat = chat.unwrap().to_u32();
    let loaded = messages(&ctx, chat, 3, None).await.unwrap();
    assert_eq!(loaded.len(), 3);
    let anchor = loaded[0].clone();

    let older = velta_cli::core_client::older_messages(&ctx, chat, 3, &anchor)
        .await
        .unwrap();
    let texts: Vec<_> = older.iter().map(|m| m.text.clone()).collect();
    assert_eq!(texts, ["m2", "m3", "m4"]);

    deltachat::message::delete_msgs(&ctx, &[ids[5]])
        .await
        .unwrap();
    let older = velta_cli::core_client::older_messages(&ctx, chat, 3, &anchor)
        .await
        .unwrap();
    let texts: Vec<_> = older.iter().map(|m| m.text.clone()).collect();
    assert_eq!(texts, ["m2", "m3", "m4"]);
    assert!(older.iter().all(|m| !loaded.iter().any(|l| l.id == m.id)));
}
