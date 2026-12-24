//! End-to-end integration tests for issue #889:
//! - Encrypted (SQLCipher + VLTA) → standard upstream-compatible storage migration
//! - Text messages, media attachments (VLTA → plaintext), self-keys, account config
//! - Velta-specific encrypted-storage device guidance (and NO warning in standard mode)
//! - Multiple profiles migration
//! - Restoring a backup in standard-storage mode produces another standard profile
//! - Failure and cancellation leave the source encrypted profile untouched
//! - #889 review: profiles with MANY device messages keep the count verification honest

use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use anyhow::{Context as _, Result};
use deltachat::accounts::Accounts;
use deltachat::chat::{self, ChatId};
use deltachat::config::Config;
use deltachat::contact::ContactId;
use deltachat::context::Context;
use deltachat::imex::{has_backup, imex, ImexMode};
use deltachat::message::{Message, Viewtype};

const TEST_DEK_HEX: &str = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";
const TEST_DEK_RAW: &str = "x'00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff'";

// Serialize env mutation of VELTA_DB_KEY across tests in this binary.
static ENV_LOCK: LazyLock<tokio::sync::Mutex<()>> = LazyLock::new(|| tokio::sync::Mutex::new(()));

fn set_db_key(raw: Option<&str>) {
    match raw {
        Some(k) => std::env::set_var("VELTA_DB_KEY", k),
        None => std::env::remove_var("VELTA_DB_KEY"),
    }
}

async fn self_fingerprint(ctx: &Context) -> Result<String> {
    let dir = tempfile::tempdir()?;
    imex(ctx, ImexMode::ExportSelfKeys, dir.path(), None).await?;
    let mut keys = Vec::new();
    for entry in std::fs::read_dir(dir.path())? {
        let p = entry?.path();
        if p.file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.contains("public-key"))
        {
            keys.push(std::fs::read_to_string(&p)?);
        }
    }
    keys.sort();
    anyhow::ensure!(!keys.is_empty(), "expected exported self public key");
    Ok(keys.join("\n"))
}

/// Populate a profile with account configuration, self-keys, a text message,
/// and a media attachment message. Returns the self-key fingerprint.
async fn populate_profile(
    ctx: &Context,
    addr: &str,
    displayname: &str,
    text_body: &str,
    media_bytes: &[u8],
) -> Result<String> {
    deltachat::transport::add_pseudo_transport(ctx, addr).await?;
    ctx.set_config(Config::Displayname, Some(displayname)).await?;

    // Generate and persist OpenPGP self-keys.
    deltachat::key::ensure_secret_key_exists(ctx).await?;
    let fp = self_fingerprint(ctx).await?;

    // Create Saved Messages (self chat) and add text + media messages.
    let chat_id = ChatId::create_for_contact(ctx, ContactId::SELF).await?;
    let mut text_msg = Message::new_text(text_body.to_string());
    chat::send_msg(ctx, chat_id, &mut text_msg).await?;

    let mut file_msg = Message::new(Viewtype::File);
    file_msg
        .set_file_from_bytes(ctx, "sample.bin", media_bytes)?;
    file_msg.set_text("Attachment caption".to_string());
    chat::send_msg(ctx, chat_id, &mut file_msg).await?;

    Ok(fp)
}

fn find_account_dir(root: &Path, idx: usize) -> Result<PathBuf> {
    let raw = std::fs::read_to_string(root.join("accounts.toml"))?;
    let dirs: Vec<String> = raw
        .lines()
        .filter_map(|l| {
            let t = l.trim();
            let rest = t.strip_prefix("dir")?.trim_start().strip_prefix('=')?;
            let v = rest.trim().trim_matches('"').trim_matches('\'');
            (!v.is_empty()).then(|| v.to_string())
        })
        .collect();
    let d = dirs
        .get(idx)
        .with_context(|| format!("missing account dir at index {idx}"))?;
    Ok(root.join(d))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn encrypted_to_standard_migration_preserves_text_media_keys_config_and_clears_warning() -> Result<()> {
    let _guard = ENV_LOCK.lock().await;
    let src_root = tempfile::tempdir()?;
    let backup_dir = tempfile::tempdir()?;
    let dst_root = tempfile::tempdir()?;
    let media_payload = b"hello-upstream-compatible-media-payload-1234567890";

    // 1. Create Velta-only encrypted profile (SQLCipher + VLTA attachment encryption).
    set_db_key(Some(TEST_DEK_RAW));
    let mut src_accounts = Accounts::new(src_root.path().to_path_buf(), true).await?;
    let src_id = src_accounts.add_account().await?;
    let src_ctx = src_accounts.get_account(src_id).context("src account")?;
    let src_fp = populate_profile(
        &src_ctx,
        "alice@example.org",
        "Alice",
        "Hello from Velta encrypted profile",
        media_payload,
    )
    .await?;

    // Verify encrypted profile received Velta-specific guidance (not upstream's misleading warning).
    assert!(
        chat::was_device_msg_ever_added(&src_ctx, "encrypted-db-unsupported").await?,
        "encrypted profile should record the Velta-specific guidance message"
    );
    let device_chat = ChatId::create_for_contact(&src_ctx, ContactId::DEVICE).await?;
    let dev_msgs = chat::get_chat_msgs(&src_ctx, device_chat).await?;
    let mut found_velta_guidance = false;
    for item in dev_msgs {
        if let chat::ChatItem::Message { msg_id } = item {
            let m = Message::load_from_db(&src_ctx, msg_id).await?;
            let txt = m.get_text();
            if txt.contains("Velta-only encrypted storage") {
                // #916 retired the convert-to-plaintext flow the #889 notice pointed at.
                assert!(
                    !txt.contains("Convert to upstream-compatible storage"),
                    "guidance must not point at the retired convert-to-standard flow"
                );
                assert!(
                    !txt.contains("experimental database encryption"),
                    "must not show upstream's misleading experimental warning"
                );
                found_velta_guidance = true;
            }
        }
    }
    assert!(found_velta_guidance, "Velta-specific guidance text not found");

    // Verify source DB is SQLCipher-encrypted and attachment blob is VLTA-encrypted on disk.
    let src_acc_dir = find_account_dir(src_root.path(), 0)?;
    assert!(
        !velta_dbkey::opens(&src_acc_dir.join("dc.db"), None),
        "source db must be SQLCipher-encrypted"
    );
    let src_inspect = velta_dbkey::inspect_profile(&src_acc_dir, Some(TEST_DEK_HEX))
        .map_err(anyhow::Error::msg)?;
    assert!(
        src_inspect.vlta_blob_count >= 1,
        "source attachment must be VLTA-encrypted on disk"
    );

    // 2. Export standard backup from encrypted profile.
    imex(&src_ctx, ImexMode::ExportBackup, backup_dir.path(), None).await?;
    let tar_path = has_backup(&src_ctx, backup_dir.path()).await?;
    drop(src_ctx);
    drop(src_accounts);

    // 3. Restore into a destination profile opened WITHOUT VELTA_DB_KEY (standard mode).
    set_db_key(None);
    let mut dst_accounts = Accounts::new(dst_root.path().to_path_buf(), true).await?;
    let dst_id = dst_accounts.add_account().await?;
    let dst_ctx = dst_accounts.get_account(dst_id).context("dst account")?;
    imex(&dst_ctx, ImexMode::ImportBackup, tar_path.as_ref(), None).await?;

    // 4. Verify restored profile: config, self-keys, text, media, NO warning, NO VLTA, plain SQLite!
    assert_eq!(
        dst_ctx.get_primary_self_addr().await?.as_str(),
        "alice@example.org"
    );
    assert_eq!(
        dst_ctx.get_config(Config::Displayname).await?.as_deref(),
        Some("Alice")
    );
    let dst_fp = self_fingerprint(&dst_ctx).await?;
    assert_eq!(dst_fp, src_fp, "self-key fingerprint must match");
    assert!(
        !chat::was_device_msg_ever_added(&dst_ctx, "encrypted-db-unsupported").await?,
        "standard profile must NOT trigger encrypted-db warning"
    );

    // Read messages and attachment bytes in standard mode (no VELTA_DB_KEY).
    let dst_chat = ChatId::create_for_contact(&dst_ctx, ContactId::SELF).await?;
    let items = chat::get_chat_msgs(&dst_ctx, dst_chat).await?;
    let mut saw_text = false;
    let mut saw_media = false;
    for item in items {
        if let chat::ChatItem::Message { msg_id } = item {
            let m = Message::load_from_db(&dst_ctx, msg_id).await?;
            if m.get_text() == "Hello from Velta encrypted profile" {
                saw_text = true;
            }
            if let Some(file_path) = m.get_file(&dst_ctx) {
                let raw_bytes = std::fs::read(&file_path)?;
                assert!(
                    !raw_bytes.starts_with(b"VLTA"),
                    "restored attachment on disk must be plaintext, not VLTA"
                );
                assert_eq!(raw_bytes, media_payload, "attachment bytes must match");
                saw_media = true;
            }
        }
    }
    assert!(saw_text, "text message missing after migration");
    assert!(saw_media, "media attachment missing after migration");

    drop(dst_ctx);
    drop(dst_accounts);

    // Verify on-disk stock SQLite readability + velta_dbkey::verify_standard_migration.
    let dst_acc_dir = find_account_dir(dst_root.path(), 0)?;
    assert!(
        velta_dbkey::opens(&dst_acc_dir.join("dc.db"), None),
        "migrated db must open with stock SQLite (no key)"
    );
    let dst_inspect = velta_dbkey::inspect_profile(&dst_acc_dir, None)
        .map_err(anyhow::Error::msg)?;
    assert_eq!(dst_inspect.vlta_blob_count, 0);
    assert!(!dst_inspect.has_encrypted_db_warning);
    velta_dbkey::verify_standard_migration(&src_inspect, &dst_inspect)
        .map_err(anyhow::Error::msg)?;

    // 5. Verify source encrypted profile is STILL readable (non-destructive).
    set_db_key(Some(TEST_DEK_RAW));
    let reopened = Accounts::new(src_root.path().to_path_buf(), true).await?;
    let reopened_ctx = reopened.get_account(src_id).context("reopened src")?;
    assert!(reopened_ctx.is_open().await);
    assert_eq!(
        reopened_ctx.get_primary_self_addr().await?.as_str(),
        "alice@example.org"
    );
    set_db_key(None);
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn multiple_profiles_migrate_independently_to_standard_storage() -> Result<()> {
    let _guard = ENV_LOCK.lock().await;
    let src_root = tempfile::tempdir()?;
    let b1 = tempfile::tempdir()?;
    let b2 = tempfile::tempdir()?;
    let dst_root = tempfile::tempdir()?;

    set_db_key(Some(TEST_DEK_RAW));
    let mut src_accounts = Accounts::new(src_root.path().to_path_buf(), true).await?;
    let id1 = src_accounts.add_account().await?;
    let id2 = src_accounts.add_account().await?;
    let c1 = src_accounts.get_account(id1).context("c1")?;
    let c2 = src_accounts.get_account(id2).context("c2")?;

    let fp1 = populate_profile(&c1, "one@example.org", "One", "Msg One", b"media-one").await?;
    let fp2 = populate_profile(&c2, "two@example.org", "Two", "Msg Two", b"media-two").await?;

    imex(&c1, ImexMode::ExportBackup, b1.path(), None).await?;
    imex(&c2, ImexMode::ExportBackup, b2.path(), None).await?;
    let tar1 = has_backup(&c1, b1.path()).await?;
    let tar2 = has_backup(&c2, b2.path()).await?;
    drop(c1);
    drop(c2);
    drop(src_accounts);

    // Restore both into standard storage without VELTA_DB_KEY.
    set_db_key(None);
    let mut dst_accounts = Accounts::new(dst_root.path().to_path_buf(), true).await?;
    let d1 = dst_accounts.add_account().await?;
    let d2 = dst_accounts.add_account().await?;
    let dc1 = dst_accounts.get_account(d1).context("dc1")?;
    let dc2 = dst_accounts.get_account(d2).context("dc2")?;
    imex(&dc1, ImexMode::ImportBackup, tar1.as_ref(), None).await?;
    imex(&dc2, ImexMode::ImportBackup, tar2.as_ref(), None).await?;

    assert_eq!(dc1.get_primary_self_addr().await?.as_str(), "one@example.org");
    assert_eq!(dc2.get_primary_self_addr().await?.as_str(), "two@example.org");
    assert_eq!(self_fingerprint(&dc1).await?, fp1);
    assert_eq!(self_fingerprint(&dc2).await?, fp2);
    assert!(!chat::was_device_msg_ever_added(&dc1, "encrypted-db-unsupported").await?);
    assert!(!chat::was_device_msg_ever_added(&dc2, "encrypted-db-unsupported").await?);

    drop(dc1);
    drop(dc2);
    drop(dst_accounts);

    for idx in 0..2 {
        let dir = find_account_dir(dst_root.path(), idx)?;
        let insp = velta_dbkey::inspect_profile(&dir, None).map_err(anyhow::Error::msg)?;
        assert_eq!(insp.vlta_blob_count, 0);
        assert!(!insp.has_encrypted_db_warning);
    }
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn standard_mode_backup_restore_produces_standard_profile_without_warning() -> Result<()> {
    let _guard = ENV_LOCK.lock().await;
    set_db_key(None);

    let root1 = tempfile::tempdir()?;
    let bdir = tempfile::tempdir()?;
    let root2 = tempfile::tempdir()?;

    let mut a1 = Accounts::new(root1.path().to_path_buf(), true).await?;
    let id1 = a1.add_account().await?;
    let c1 = a1.get_account(id1).context("c1")?;
    let fp1 = populate_profile(&c1, "std@example.org", "Std", "Plain SQLite msg", b"plain-blob").await?;
    imex(&c1, ImexMode::ExportBackup, bdir.path(), None).await?;
    let tar = has_backup(&c1, bdir.path()).await?;
    drop(c1);
    drop(a1);

    let mut a2 = Accounts::new(root2.path().to_path_buf(), true).await?;
    let id2 = a2.add_account().await?;
    let c2 = a2.get_account(id2).context("c2")?;
    imex(&c2, ImexMode::ImportBackup, tar.as_ref(), None).await?;
    assert!(!chat::was_device_msg_ever_added(&c2, "encrypted-db-unsupported").await?);
    assert_eq!(self_fingerprint(&c2).await?, fp1);
    drop(c2);
    drop(a2);

    let dir2 = find_account_dir(root2.path(), 0)?;
    let insp = velta_dbkey::inspect_profile(&dir2, None).map_err(anyhow::Error::msg)?;
    assert_eq!(insp.vlta_blob_count, 0);
    assert!(!insp.has_encrypted_db_warning);
    assert_eq!(insp.addr.as_deref(), Some("std@example.org"));
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn failed_or_cancelled_migration_leaves_source_encrypted_profile_untouched() -> Result<()> {
    let _guard = ENV_LOCK.lock().await;
    let src_root = tempfile::tempdir()?;
    let dst_root = tempfile::tempdir()?;
    let corrupt_dir = tempfile::tempdir()?;

    set_db_key(Some(TEST_DEK_RAW));
    let mut src_accounts = Accounts::new(src_root.path().to_path_buf(), true).await?;
    let src_id = src_accounts.add_account().await?;
    let src_ctx = src_accounts.get_account(src_id).context("src")?;
    let src_fp = populate_profile(
        &src_ctx,
        "keep@example.org",
        "Keep Me",
        "Must survive failed migration",
        b"precious-media",
    )
    .await?;
    drop(src_ctx);
    drop(src_accounts);

    // Attempt to restore a corrupt/truncated backup into a keyless staging destination.
    let bad_tar = corrupt_dir.path().join("delta-chat-backup-corrupt.tar");
    std::fs::write(&bad_tar, b"not-a-valid-tar-archive")?;
    set_db_key(None);
    let mut dst_accounts = Accounts::new(dst_root.path().to_path_buf(), true).await?;
    let dst_id = dst_accounts.add_account().await?;
    let dst_ctx = dst_accounts.get_account(dst_id).context("dst")?;
    assert!(
        imex(&dst_ctx, ImexMode::ImportBackup, &bad_tar, None)
            .await
            .is_err(),
        "corrupt backup import must fail"
    );
    drop(dst_ctx);
    drop(dst_accounts);

    // Source encrypted profile must still open with VELTA_DB_KEY with all data intact.
    set_db_key(Some(TEST_DEK_RAW));
    let reopened = Accounts::new(src_root.path().to_path_buf(), true).await?;
    let ctx = reopened.get_account(src_id).context("reopened")?;
    assert!(ctx.is_open().await);
    assert_eq!(ctx.get_primary_self_addr().await?.as_str(), "keep@example.org");
    assert_eq!(self_fingerprint(&ctx).await?, src_fp);
    let self_chat = ChatId::create_for_contact(&ctx, ContactId::SELF).await?;
    let msgs = chat::get_chat_msgs(&ctx, self_chat).await?;
    assert!(msgs.len() >= 2, "source messages must be completely intact");
    set_db_key(None);
    Ok(())
}

/// #889 review (P2-3): a profile history with MORE than the one automatic
/// encrypted-db notice — error notices and other device messages accumulate —
/// must not break the message-count verification. The restored profile drops
/// ALL device messages (`import_backup` runs `delete_and_reset_all_device_msgs`),
/// so the source count must be compared device-message-aware: the shell
/// snapshots `number_of_chat_messages` minus the device-chat message count,
/// exactly the computation mirrored here against the real core. The old
/// slack (total − 1) assumed exactly one device message and aborted the
/// conversion for such profiles.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn several_device_messages_keep_the_count_verification_honest() -> Result<()> {
    let _guard = ENV_LOCK.lock().await;
    let src_root = tempfile::tempdir()?;
    let backup_dir = tempfile::tempdir()?;
    let dst_root = tempfile::tempdir()?;

    set_db_key(Some(TEST_DEK_RAW));
    let mut src_accounts = Accounts::new(src_root.path().to_path_buf(), true).await?;
    let src_id = src_accounts.add_account().await?;
    let src_ctx = src_accounts.get_account(src_id).context("src account")?;
    populate_profile(
        &src_ctx,
        "notices@example.org",
        "Notices",
        "user message one",
        b"media-one",
    )
    .await?;

    // Two MORE device messages on top of the automatic encrypted-db guidance.
    for label in ["velta-test-notice-1", "velta-test-notice-2"] {
        let mut notice = Message::new_text(format!("device notice {label}"));
        chat::add_device_msg(&src_ctx, Some(label), Some(&mut notice)).await?;
    }

    // What the shell snapshots over RPC: the get_info total plus the
    // device-chat message count (same non-hidden visibility as
    // get_chat_msgs_ext — device messages are never hidden).
    let info = src_ctx.get_info().await?;
    let total: i64 = info
        .get("number_of_chat_messages")
        .context("number_of_chat_messages missing")?
        .parse()?;
    let device_chat = ChatId::create_for_contact(&src_ctx, ContactId::DEVICE).await?;
    let device_count = chat::get_chat_msgs(&src_ctx, device_chat)
        .await?
        .iter()
        .filter(|item| matches!(item, chat::ChatItem::Message { .. }))
        .count() as i64;
    assert!(
        device_count >= 3,
        "guidance + two planted notices expected, got {device_count}"
    );

    let src_acc_dir = find_account_dir(src_root.path(), 0)?;
    let src_inspect = velta_dbkey::inspect_profile(&src_acc_dir, Some(TEST_DEK_HEX))
        .map_err(anyhow::Error::msg)?;

    imex(&src_ctx, ImexMode::ExportBackup, backup_dir.path(), None).await?;
    let tar_path = has_backup(&src_ctx, backup_dir.path()).await?;
    drop(src_ctx);
    drop(src_accounts);

    set_db_key(None);
    let mut dst_accounts = Accounts::new(dst_root.path().to_path_buf(), true).await?;
    let dst_id = dst_accounts.add_account().await?;
    let dst_ctx = dst_accounts.get_account(dst_id).context("dst account")?;
    imex(&dst_ctx, ImexMode::ImportBackup, tar_path.as_ref(), None).await?;
    drop(dst_ctx);
    drop(dst_accounts);

    let dst_acc_dir = find_account_dir(dst_root.path(), 0)?;
    let dst_inspect = velta_dbkey::inspect_profile(&dst_acc_dir, None).map_err(anyhow::Error::msg)?;
    assert_eq!(dst_inspect.vlta_blob_count, 0);

    // Device-aware source snapshot (the shell's computation): passes.
    let src_now = velta_dbkey::ProfileVerification {
        addr: src_inspect.addr.clone(),
        displayname: src_inspect.displayname.clone(),
        user_msg_count: (total - device_count).max(0),
        chat_count: 0,
        keypair_count: 1,
        blob_count: src_inspect.blob_count,
        vlta_blob_count: 0,
        has_encrypted_db_warning: false,
    };
    velta_dbkey::verify_standard_migration(&src_now, &dst_inspect)
        .map_err(anyhow::Error::msg)?;

    // The old one-device-message slack: would have aborted the conversion.
    let src_old = velta_dbkey::ProfileVerification {
        user_msg_count: (total - 1).max(0),
        ..src_now.clone()
    };
    assert!(
        velta_dbkey::verify_standard_migration(&src_old, &dst_inspect).is_err(),
        "the old '-1' slack must break with {device_count} device messages"
    );

    // The source encrypted profile is still readable (non-destructive).
    set_db_key(Some(TEST_DEK_RAW));
    let reopened = Accounts::new(src_root.path().to_path_buf(), true).await?;
    let reopened_ctx = reopened.get_account(src_id).context("reopened src")?;
    assert!(reopened_ctx.is_open().await);
    set_db_key(None);
    Ok(())
}
