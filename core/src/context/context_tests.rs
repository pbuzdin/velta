use anyhow::Context as _;
use strum::IntoEnumIterator;
use tempfile::tempdir;

use super::*;
use crate::chat::{
    Chat, MuteDuration, add_device_msg, get_chat_contacts, get_chat_msgs, send_msg, set_muted,
};
use crate::chatlist::Chatlist;
use crate::constants::{Chattype, DEFAULT_MAX_SMTP_RCPT_TO};
use crate::message::Message;
use crate::test_utils::{E2EE_INFO_MSGS, TestContext, TestContextManager, receive_encrypted_imf};
use crate::tools::{SystemTime, create_outgoing_rfc724_mid};

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_get_max_smtp_rcpt_to() -> Result<()> {
    let t = TestContext::new().await;
    assert_eq!(
        t.get_max_smtp_rcpt_to(2, "alice@example.org").await?,
        DEFAULT_MAX_SMTP_RCPT_TO
    );

    for (transport_id, limit) in [(1, 3), (2, 7)] {
        t.metadata.write().await.insert(
            transport_id,
            ServerMetadata {
                max_smtp_rcpt_to: Some(limit),
                ..Default::default()
            },
        );
    }

    assert_eq!(t.get_max_smtp_rcpt_to(2, "alice@example.org").await?, 7);
    assert_eq!(t.get_max_smtp_rcpt_to(1, "alice@example.org").await?, 3);
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_wrong_db() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let dbfile = tmp.path().join("db.sqlite");
    tokio::fs::write(&dbfile, b"123").await?;
    let res = Context::new(&dbfile, 1, Events::new(), StockStrings::new()).await?;

    // Broken database is indistinguishable from encrypted one.
    assert_eq!(res.is_open().await, false);
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_get_fresh_msgs() {
    let t = TestContext::new().await;
    let fresh = t.get_fresh_msgs().await.unwrap();
    assert!(fresh.is_empty())
}

async fn receive_msg(t: &TestContext, from: &TestContext) {
    let msg = format!(
        "From: {}\n\
             To: alice@example.org\n\
             Message-ID: <{}>\n\
             Chat-Version: 1.0\n\
             Date: Sun, 22 Mar 2020 22:37:57 +0000\n\
             \n\
             hello\n",
        from.get_primary_self_addr().await.unwrap(),
        create_outgoing_rfc724_mid()
    );
    println!("{msg}");
    receive_encrypted_imf(t, from, msg.as_bytes())
        .await
        .unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_get_fresh_msgs_and_muted_chats() {
    // receive various mails in 3 chats
    let mut tcm = TestContextManager::new();
    let t = &tcm.alice().await;
    let bob = &tcm.bob().await;
    let charlie = &tcm.charlie().await;
    let dom = &tcm.dom().await;
    let bob_chat = t.create_chat(bob).await;
    let charlie_chat = t.create_chat(charlie).await;
    let dom_chat = t.create_chat(dom).await;
    assert_eq!(t.get_fresh_msgs().await.unwrap().len(), 0);

    receive_msg(t, bob).await;
    assert_eq!(
        get_chat_msgs(t, bob_chat.id).await.unwrap().len(),
        E2EE_INFO_MSGS + 1
    );
    assert_eq!(bob_chat.id.get_fresh_msg_cnt(t).await.unwrap(), 1);
    assert_eq!(t.get_fresh_msgs().await.unwrap().len(), 1);

    receive_msg(t, charlie).await;
    receive_msg(t, charlie).await;
    assert_eq!(
        get_chat_msgs(t, charlie_chat.id).await.unwrap().len(),
        E2EE_INFO_MSGS + 2
    );
    assert_eq!(charlie_chat.id.get_fresh_msg_cnt(t).await.unwrap(), 2);
    assert_eq!(t.get_fresh_msgs().await.unwrap().len(), 3);

    receive_msg(t, dom).await;
    receive_msg(t, dom).await;
    receive_msg(t, dom).await;
    assert_eq!(
        get_chat_msgs(t, dom_chat.id).await.unwrap().len(),
        E2EE_INFO_MSGS + 3
    );
    assert_eq!(dom_chat.id.get_fresh_msg_cnt(t).await.unwrap(), 3);
    assert_eq!(t.get_fresh_msgs().await.unwrap().len(), 6);

    // mute one of the chats
    set_muted(t, charlie_chat.id, MuteDuration::Forever)
        .await
        .unwrap();
    assert_eq!(charlie_chat.id.get_fresh_msg_cnt(t).await.unwrap(), 2);
    assert_eq!(t.get_fresh_msgs().await.unwrap().len(), 4); // muted charlie's messages are no longer counted

    // receive more messages
    receive_msg(t, bob).await;
    receive_msg(t, charlie).await;
    receive_msg(t, dom).await;
    assert_eq!(
        get_chat_msgs(t, charlie_chat.id).await.unwrap().len(),
        E2EE_INFO_MSGS + 3
    );
    assert_eq!(charlie_chat.id.get_fresh_msg_cnt(t).await.unwrap(), 3);
    assert_eq!(t.get_fresh_msgs().await.unwrap().len(), 6); // muted charlie is not counted

    // unmute charlie again
    set_muted(t, charlie_chat.id, MuteDuration::NotMuted)
        .await
        .unwrap();
    assert_eq!(charlie_chat.id.get_fresh_msg_cnt(t).await.unwrap(), 3);
    assert_eq!(t.get_fresh_msgs().await.unwrap().len(), 9); // charlie is counted again
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_get_fresh_msgs_and_muted_until() {
    let mut tcm = TestContextManager::new();
    let t = tcm.alice().await;
    let bob_ctx = &tcm.bob().await;
    let bob = t.create_chat(bob_ctx).await;
    receive_msg(&t, bob_ctx).await;
    assert_eq!(
        get_chat_msgs(&t, bob.id).await.unwrap().len(),
        E2EE_INFO_MSGS + 1
    );

    // chat is unmuted by default, here and in the following assert(),
    // we check mainly that the SQL-statements in is_muted() and get_fresh_msgs()
    // have the same view to the database.
    assert!(!bob.is_muted());
    assert_eq!(t.get_fresh_msgs().await.unwrap().len(), 1);

    // test get_fresh_msgs() with mute_until in the future
    set_muted(
        &t,
        bob.id,
        MuteDuration::Until(SystemTime::now() + Duration::from_secs(3600)),
    )
    .await
    .unwrap();
    let bob = Chat::load_from_db(&t, bob.id).await.unwrap();
    assert!(bob.is_muted());
    assert_eq!(t.get_fresh_msgs().await.unwrap().len(), 0);

    // to test get_fresh_msgs() with mute_until in the past,
    // we need to modify the database directly
    t.sql
        .execute(
            "UPDATE chats SET muted_until=? WHERE id=?;",
            (time() - 3600, bob.id),
        )
        .await
        .unwrap();
    let bob = Chat::load_from_db(&t, bob.id).await.unwrap();
    assert!(!bob.is_muted());
    assert_eq!(t.get_fresh_msgs().await.unwrap().len(), 1);

    // test get_fresh_msgs() with "forever" mute_until
    set_muted(&t, bob.id, MuteDuration::Forever).await.unwrap();
    let bob = Chat::load_from_db(&t, bob.id).await.unwrap();
    assert!(bob.is_muted());
    assert_eq!(t.get_fresh_msgs().await.unwrap().len(), 0);

    // to test get_fresh_msgs() with invalid mute_until (everything < -1),
    // that results in "muted forever" by definition.
    t.sql
        .execute("UPDATE chats SET muted_until=-2 WHERE id=?;", (bob.id,))
        .await
        .unwrap();
    let bob = Chat::load_from_db(&t, bob.id).await.unwrap();
    assert!(!bob.is_muted());
    assert_eq!(t.get_fresh_msgs().await.unwrap().len(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_muted_context() -> Result<()> {
    let mut tcm = TestContextManager::new();
    let t = &tcm.alice().await;
    let bob = &tcm.bob().await;
    assert_eq!(t.get_fresh_msgs().await.unwrap().len(), 0);
    t.set_config(Config::IsMuted, Some("1")).await?;
    t.create_chat(bob).await;
    receive_msg(t, bob).await;

    // muted contexts should still show dimmed badge counters eg. in the sidebars,
    // (same as muted chats show dimmed badge counters in the chatlist)
    // therefore the fresh messages count should not be affected.
    assert_eq!(t.get_fresh_msgs().await.unwrap().len(), 1);

    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_blobdir_exists() {
    let tmp = tempfile::tempdir().unwrap();
    let dbfile = tmp.path().join("db.sqlite");
    Context::new(&dbfile, 1, Events::new(), StockStrings::new())
        .await
        .unwrap();
    let blobdir = tmp.path().join("db.sqlite-blobs");
    assert!(blobdir.is_dir());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_wrong_blogdir() {
    let tmp = tempfile::tempdir().unwrap();
    let dbfile = tmp.path().join("db.sqlite");
    let blobdir = tmp.path().join("db.sqlite-blobs");
    tokio::fs::write(&blobdir, b"123").await.unwrap();
    let res = Context::new(&dbfile, 1, Events::new(), StockStrings::new()).await;
    assert!(res.is_err());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_sqlite_parent_not_exists() {
    let tmp = tempfile::tempdir().unwrap();
    let subdir = tmp.path().join("subdir");
    let dbfile = subdir.join("db.sqlite");
    let dbfile2 = dbfile.clone();
    Context::new(&dbfile, 1, Events::new(), StockStrings::new())
        .await
        .unwrap();
    assert!(subdir.is_dir());
    assert!(dbfile2.is_file());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_with_empty_blobdir() {
    let tmp = tempfile::tempdir().unwrap();
    let dbfile = tmp.path().join("db.sqlite");
    let blobdir = PathBuf::new();
    let res = Context::with_blobdir(
        dbfile,
        blobdir,
        1,
        Events::new(),
        StockStrings::new(),
        Default::default(),
    );
    assert!(res.is_err());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_with_blobdir_not_exists() {
    let tmp = tempfile::tempdir().unwrap();
    let dbfile = tmp.path().join("db.sqlite");
    let blobdir = tmp.path().join("blobs");
    let res = Context::with_blobdir(
        dbfile,
        blobdir,
        1,
        Events::new(),
        StockStrings::new(),
        Default::default(),
    );
    assert!(res.is_err());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn no_crashes_on_context_deref() {
    let t = TestContext::new().await;
    std::mem::drop(t);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_get_info() {
    let t = TestContext::new().await;

    let info = t.get_info().await.unwrap();
    assert!(info.contains_key("database_dir"));
}

#[test]
fn test_get_info_no_context() {
    let info = get_info();
    assert!(info.contains_key("deltachat_core_version"));
    assert!(!info.contains_key("database_dir"));
    assert_eq!(info.get("level").unwrap(), "awesome");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_get_info_completeness() {
    // For easier debugging,
    // get_info() shall return all important information configurable by the Config-values.
    //
    // There are exceptions for Config-values considered to be unimportant,
    // too sensitive or summarized in another item.
    let skip_from_get_info = vec![
        "addr",
        "backup_transfer_msg_id",
        "backup_transfer_timestamp",
        "displayname",
        "imap_certificate_checks",
        "mail_server",
        "mail_user",
        "mail_pw",
        "mail_port",
        "mail_security",
        "selfstatus",
        "send_server",
        "send_user",
        "send_pw",
        "send_port",
        "send_security",
        "skip_start_messages",
        "proxy_url",      // May contain passwords, don't leak it to the logs.
        "socks5_enabled", // SOCKS5 options are deprecated.
        "socks5_host",
        "socks5_port",
        "socks5_user",
        "socks5_password",
        "key_id",
        "webxdc_integration",
        "device_token",
        "encrypted_device_token",
        "stats_last_update",
        "stats_last_old_contact_id",
        "simulate_receive_imf_error", // only used in tests
        "keyupdate_baseline",         // Our own addresses, don't leak them to the logs.
    ];
    let t = TestContext::new().await;
    let info = t.get_info().await.unwrap();
    for key in Config::iter() {
        let key: String = key.to_string();
        if !skip_from_get_info.contains(&&*key)
            && !key.starts_with("configured")
            && !key.starts_with("sys.")
        {
            assert!(
                info.contains_key(&*key),
                "'{key}' missing in get_info() output"
            );
        }

        if skip_from_get_info.contains(&&*key) {
            assert!(
                !info.contains_key(&*key),
                "'{key}' should not be in get_info() output"
            );
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_search_msgs() -> Result<()> {
    let mut tcm = TestContextManager::new();
    let alice = tcm.alice().await;
    let bob = &tcm.bob().await;
    let self_talk = ChatId::create_for_contact(&alice, ContactId::SELF).await?;
    let chat = alice.create_chat(bob).await;

    // Global search finds nothing.
    let res = alice.search_msgs(None, "foo").await?;
    assert!(res.is_empty());

    // Search in chat with Bob finds nothing.
    let res = alice.search_msgs(Some(chat.id), "foo").await?;
    assert!(res.is_empty());

    // Add messages to chat with Bob.
    let mut msg1 = Message::new_text("foobar".to_string());
    send_msg(&alice, chat.id, &mut msg1).await?;

    let mut msg2 = Message::new_text("barbaz".to_string());
    send_msg(&alice, chat.id, &mut msg2).await?;

    alice.send_text(chat.id, "Δ-Chat").await;

    // Global search with a part of text finds the message.
    let res = alice.search_msgs(None, "ob").await?;
    assert_eq!(res.len(), 1);

    // Global search for "bar" matches both "foobar" and "barbaz".
    let res = alice.search_msgs(None, "bar").await?;
    assert_eq!(res.len(), 2);

    // Message added later is returned first.
    assert_eq!(res.first(), Some(&msg2.id));
    assert_eq!(res.get(1), Some(&msg1.id));

    // Search is case-insensitive.
    for chat_id in [None, Some(chat.id)] {
        let res = alice.search_msgs(chat_id, "δ-chat").await?;
        assert_eq!(res.len(), 1);
    }

    // Global search with longer text does not find any message.
    let res = alice.search_msgs(None, "foobarbaz").await?;
    assert!(res.is_empty());

    // Search for random string finds nothing.
    let res = alice.search_msgs(None, "abc").await?;
    assert!(res.is_empty());

    // Search in chat with Bob finds the message.
    let res = alice.search_msgs(Some(chat.id), "foo").await?;
    assert_eq!(res.len(), 1);

    // Search in Saved Messages does not find the message.
    let res = alice.search_msgs(Some(self_talk), "foo").await?;
    assert!(res.is_empty());

    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_search_unaccepted_requests() -> Result<()> {
    let mut tcm = TestContextManager::new();
    let t = &tcm.alice().await;
    let bob = &tcm.bob().await;
    bob.set_config(Config::Displayname, Some("BobBar")).await?;
    let msg = tcm.send_recv(bob, t, "hello bob, foobar test!").await;
    let chat_id = msg.get_chat_id();
    let chat = Chat::load_from_db(t, chat_id).await?;
    assert_eq!(chat.get_type(), Chattype::Single);
    assert!(chat.is_contact_request());
    assert_eq!(Chatlist::try_load(t, 0, None, None).await?.len(), 1);

    assert_eq!(
        Chatlist::try_load(t, 0, Some("BobBar"), None).await?.len(),
        1
    );
    assert_eq!(t.search_msgs(None, "foobar").await?.len(), 1);
    assert_eq!(t.search_msgs(Some(chat_id), "foobar").await?.len(), 1);

    chat_id.block(t).await?;

    assert_eq!(Chatlist::try_load(t, 0, None, None).await?.len(), 0);
    assert_eq!(
        Chatlist::try_load(t, 0, Some("BobBar"), None).await?.len(),
        0
    );
    assert_eq!(t.search_msgs(None, "foobar").await?.len(), 0);
    assert_eq!(t.search_msgs(Some(chat_id), "foobar").await?.len(), 0);

    let contact_ids = get_chat_contacts(t, chat_id).await?;
    Contact::unblock(t, *contact_ids.first().unwrap()).await?;

    assert_eq!(Chatlist::try_load(t, 0, None, None).await?.len(), 1);
    assert_eq!(
        Chatlist::try_load(t, 0, Some("BobBar"), None).await?.len(),
        1
    );
    assert_eq!(t.search_msgs(None, "foobar").await?.len(), 1);
    assert_eq!(t.search_msgs(Some(chat_id), "foobar").await?.len(), 1);

    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_limit_search_msgs() -> Result<()> {
    let mut tcm = TestContextManager::new();
    let alice = tcm.alice().await;

    // Add 999 messages
    let mut msg = Message::new_text("foobar".to_string());
    for _ in 0..999 {
        add_device_msg(&alice, None, Some(&mut msg)).await?;
    }
    let res = alice.search_msgs(None, "foo").await?;
    assert_eq!(res.len(), 999);

    // Add one more message, no limit yet
    add_device_msg(&alice, None, Some(&mut msg)).await?;
    let res = alice.search_msgs(None, "foo").await?;
    assert_eq!(res.len(), 1000);

    // Add one more message, that one is truncated then
    add_device_msg(&alice, None, Some(&mut msg)).await?;
    let res = alice.search_msgs(None, "foo").await?;
    assert_eq!(res.len(), 1000);

    // In-chat should not be not limited
    let device_chat_id = ChatId::get_for_contact(&alice, ContactId::DEVICE).await?;
    let res = alice.search_msgs(Some(device_chat_id), "foo").await?;
    assert_eq!(res.len(), 1001);

    Ok(())
}

async fn reference_search_msgs(
    t: &Context,
    chat_id: Option<ChatId>,
    query: &str,
) -> Result<Vec<MsgId>> {
    let real_query = query.trim().to_lowercase();
    if real_query.is_empty() {
        return Ok(Vec::new());
    }
    let str_like_in_text = format!("%{real_query}%");
    if let Some(chat_id) = chat_id {
        t.sql
            .query_map_vec(
                "SELECT m.id AS id
                 FROM msgs m
                 LEFT JOIN contacts ct ON m.from_id=ct.id
                 WHERE m.chat_id=? AND m.hidden=0 AND ct.blocked=0
                   AND IFNULL(txt_normalized, txt) LIKE ?
                 ORDER BY m.timestamp,m.id;",
                (chat_id, str_like_in_text),
                |row| Ok(row.get("id")?),
            )
            .await
    } else {
        t.sql
            .query_map_vec(
                "SELECT m.id AS id
                 FROM msgs m
                 LEFT JOIN contacts ct ON m.from_id=ct.id
                 LEFT JOIN chats c ON m.chat_id=c.id
                 WHERE m.chat_id>9 AND m.hidden=0 AND c.blocked!=1 AND ct.blocked=0
                   AND IFNULL(txt_normalized, txt) LIKE ?
                 ORDER BY m.id DESC LIMIT 1000",
                (str_like_in_text,),
                |row| Ok(row.get("id")?),
            )
            .await
    }
}

/// Count of index entries returned by an FTS MATCH-only scan for `id`.
/// On contentless FTS, MATCH reads only the index (never content table).
async fn indexed_entry_count(t: &Context, match_term: &str, id: MsgId) -> Result<usize> {
    let ids: Vec<MsgId> = t
        .sql
        .query_map_vec(
            "SELECT rowid FROM msgs_velta_search_fts WHERE msgs_velta_search_fts MATCH ?",
            (match_term,),
            |row| {
                let m: MsgId = row.get(0)?;
                Ok(m)
            },
        )
        .await?;
    Ok(ids.into_iter().filter(|x| *x == id).count())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_search_msgs_substring_index_equivalence() -> Result<()> {
    let mut tcm = TestContextManager::new();
    let alice = tcm.alice().await;
    let bob = tcm.bob().await;
    let chat_id = alice.create_chat_id(&bob).await;

    let texts = [
        "alpha RareSubstrXYZ beta",
        "RAREsubstrxyz uppercase mid",
        "Δ-Chat κρυφή λέξη",
        "δ-chat κρυφή εδώ",
        "日本語のテキスト部分一致",
        "😀😃😄emoji sequence",
        "quote \"star* colon: NEAR (paren) OR and",
        "100% sure_under_score literal",
        "short ab ab",
        "",
    ];
    for txt in texts {
        alice.send_text(chat_id, txt).await;
    }

    alice.backfill_search_index().await?;

    let queries = [
        "RareSubstrXYZ",
        "raresubstrxyz",
        "RARESUBSTRXYZ",
        "substr",
        "κρυφή",
        "Δ-Chat",
        "δ-chat",
        "Δ-CHAT",
        "日本語",
        "本語の",
        "😀😃😄",
        "😃😄",
        "\"star",
        "NEAR (",
        "OR and",
        "100%",
        "under_score",
        "%substr%",
        "a_b",
        "ab",
        "ob",
        "",
        "   ",
        "  substr  ",
        "zzzz-not-found-needle",
    ];
    for q in queries {
        for cid in [None, Some(chat_id)] {
            let got = alice.search_msgs(cid, q).await?;
            let want = reference_search_msgs(&alice, cid, q).await?;
            assert_eq!(got, want, "query {q:?} chat {cid:?}");
        }
    }

    // LIMIT 1000 applies after FTS filter, returning newest IDs in order.
    alice.sql.transaction(|tx| {
        for i in 0..1050i64 {
            let txt = format!("limitneedlexyz row {i}");
            tx.execute(
                "INSERT INTO msgs (chat_id, from_id, to_id, timestamp, type, state, txt, rfc724_mid, param) VALUES (?, 1, 1, ?, 10, 24, ?, ?, '')",
                (chat_id, i, txt, format!("limit-rfc-{i}@example.org")),
            )?;
        }
        Ok(())
    }).await?;
    for cid in [None, Some(chat_id)] {
        assert_eq!(
            alice.search_msgs(cid, "limitneedlexyz").await?,
            reference_search_msgs(&alice, cid, "limitneedlexyz").await?
        );
    }
    assert_eq!(alice.search_msgs(None, "limitneedlexyz").await?.len(), 1000);

    // UPDATE keeps index in sync.
    let target = alice
        .send_text(chat_id, "beforeeditword content")
        .await
        .sender_msg_id;
    alice
        .sql
        .execute(
            "UPDATE msgs SET txt=?, txt_normalized=? WHERE id=?",
            (
                "aftereditword content",
                crate::tools::normalize_text("aftereditword content"),
                target,
            ),
        )
        .await?;
    assert_eq!(
        alice.search_msgs(None, "aftereditword").await?,
        vec![target]
    );
    assert!(alice.search_msgs(None, "beforeeditword").await?.is_empty());

    // INSERT OR REPLACE with changed text does not leave stale or duplicate rows.
    alice
        .sql
        .execute(
            "INSERT OR REPLACE INTO msgs (id, chat_id, from_id, to_id, timestamp, type, state, txt, txt_normalized, rfc724_mid, param)
             SELECT id, chat_id, from_id, to_id, timestamp, type, state, 'replaceword99 xyz', NULL, rfc724_mid, param
             FROM msgs WHERE id=?",
            (target,),
        )
        .await?;
    assert_eq!(
        alice.search_msgs(None, "replaceword99").await?,
        vec![target]
    );
    assert!(alice.search_msgs(None, "aftereditword").await?.is_empty());

    // DELETE removes from index.
    alice
        .sql
        .execute("DELETE FROM msgs WHERE id=?", (target,))
        .await?;
    assert!(alice.search_msgs(None, "replaceword99").await?.is_empty());

    // While completion marker is missing, search falls back to exact legacy
    // scan; explicit backfill restores index and marker switches back to MATCH.
    alice
        .sql
        .execute(
            "DELETE FROM config WHERE keyname='velta_msgs_search_idx_v2'",
            (),
        )
        .await?;
    assert_eq!(
        alice.search_msgs(None, "日本語").await?,
        reference_search_msgs(&alice, None, "日本語").await?
    );
    assert!(!alice.search_msgs(None, "日本語").await?.is_empty());
    alice.backfill_search_index().await?;
    let marker_after: Option<String> = alice
        .sql
        .query_get_value(
            "SELECT value FROM config WHERE keyname='velta_msgs_search_idx_v2'",
            (),
        )
        .await?;
    assert_eq!(marker_after.as_deref(), Some("1"));
    assert_eq!(
        alice.search_msgs(None, "日本語").await?,
        reference_search_msgs(&alice, None, "日本語").await?
    );

    // EXPLAIN QUERY PLAN drives from FTS index, not a full msgs scan.
    let plan: Vec<String> = alice
        .sql
        .query_map_vec(
            "EXPLAIN QUERY PLAN
             SELECT m.id AS id
             FROM msgs_velta_search_fts f
             JOIN msgs m ON m.id = f.rowid
             WHERE msgs_velta_search_fts MATCH ? AND m.chat_id>9
             ORDER BY m.id DESC LIMIT 1000",
            ("\"zzzzneedle\"",),
            |row| Ok(row.get(3)?),
        )
        .await?;
    let joined = plan.join("\n");
    assert!(joined.contains("VIRTUAL TABLE INDEX"), "plan: {joined}");
    assert!(joined.contains("0:M"), "plan uses MATCH index: {joined}");
    assert!(joined.contains("INTEGER PRIMARY KEY"), "plan: {joined}");
    assert!(!joined.contains("SCAN m"), "plan: {joined}");

    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[allow(deprecated)]
async fn test_search_msgs_substring_index_sqlcipher_at_rest_and_backup() -> Result<()> {
    let dir = tempdir()?;
    let dbfile = dir.path().join("db.sqlite");
    let needle = "supersecretsearchphrase99";

    let context = ContextBuilder::new(dbfile.clone())
        .with_id(1)
        .build()
        .await
        .context("failed to create context")?;
    assert!(context.open("search-enc-pass".to_string()).await?);
    let mut m = Message::new_text(needle.to_string());
    add_device_msg(&context, None, Some(&mut m)).await?;
    assert_eq!(context.search_msgs(None, needle).await?.len(), 1);
    context.sql.close().await;
    drop(context);

    let raw = std::fs::read(&dbfile)?;
    assert!(
        !raw.starts_with(b"SQLite format 3"),
        "database file is not SQLCipher-encrypted"
    );
    assert!(
        !raw.windows(needle.len()).any(|w| w == needle.as_bytes()),
        "plaintext needle leaked in raw SQLCipher file"
    );
    let walfile = Context::derive_walfile(&dbfile);
    if walfile.exists() {
        let wal = std::fs::read(&walfile)?;
        assert!(!wal.windows(needle.len()).any(|w| w == needle.as_bytes()));
    }

    // Reopen: marker skips rebuild, index and triggers stay live.
    let context2 = ContextBuilder::new(dbfile.clone())
        .with_id(2)
        .build()
        .await
        .context("failed to reopen context")?;
    assert!(context2.open("search-enc-pass".to_string()).await?);
    assert_eq!(context2.search_msgs(None, needle).await?.len(), 1);
    let mut m2 = Message::new_text("secondreopenneedle42".to_string());
    add_device_msg(&context2, None, Some(&mut m2)).await?;
    assert_eq!(
        context2
            .search_msgs(None, "secondreopenneedle42")
            .await?
            .len(),
        1
    );

    // Standard backup export/import keeps a working index.
    let mut tcm = TestContextManager::new();
    let src = tcm.alice().await;
    let bob = tcm.bob().await;
    let chat_id = src.create_chat_id(&bob).await;
    let mut sm = Message::new_text("backupindexedneedle123".to_string());
    send_msg(&src, chat_id, &mut sm).await?;
    let bdir = tempdir()?;
    crate::imex::imex(
        &src,
        crate::imex::ImexMode::ExportBackup,
        bdir.path(),
        Some("backup-pass".into()),
    )
    .await?;
    let bfile = crate::imex::has_backup(&src, bdir.path()).await?;
    let dst = tcm.unconfigured().await;
    crate::imex::imex(
        &dst,
        crate::imex::ImexMode::ImportBackup,
        std::path::Path::new(&bfile),
        Some("backup-pass".into()),
    )
    .await?;
    // Exercise all pooled connections concurrently without reopening the pool.
    let concurrent: Vec<Result<Vec<MsgId>>> =
        futures::future::join_all((0..16).map(|_| dst.search_msgs(None, "backupindexedneedle123")))
            .await;
    for r in concurrent {
        assert_eq!(r?.len(), 1);
    }
    dst.backfill_search_index().await?;
    let fts_hits: i64 = dst
        .sql
        .query_get_value(
            "SELECT COUNT(*) FROM msgs_velta_search_fts WHERE msgs_velta_search_fts MATCH 'backupindexedneedle123'",
            (),
        )
        .await?
        .unwrap_or(0);
    assert_eq!(fts_hits, 1, "FTS index must be populated on imported DB");
    let mut dm = Message::new_text("postimportneedle777".to_string());
    add_device_msg(&dst, None, Some(&mut dm)).await?;
    assert_eq!(dst.search_msgs(None, "postimportneedle777").await?.len(), 1);

    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore]
async fn bench_search_msgs_substring_index_1m() -> Result<()> {
    use std::time::Instant;

    let t = TestContext::new().await;
    // chat_id for self may be <= 9? Create normal chat via create_group or contact.
    let chat_id = crate::chat::create_group(&t, "BenchChat").await?;

    let batch = 10_000usize;
    let total = 1_000_000usize;
    for start in (0..total).step_by(batch) {
        let s = start as i64;
        t.sql
            .transaction(|transaction| {
                for k in 0..batch as i64 {
                    let i = s + k;
                    let txt = format!("message number {i} body content filler text");
                    transaction.execute(
                        "INSERT INTO msgs (chat_id, from_id, to_id, timestamp, type, state, txt, rfc724_mid, param)
                         VALUES (?, 1, 1, ?, 10, 24, ?, ?, '')",
                        (chat_id, i, txt, format!("rfc-{i}@example.org")),
                    )?;
                }
                Ok(())
            })
            .await?;
    }

    t.backfill_search_index().await?;
    // Baseline legacy SQL vs indexed search_msgs.
    let legacy_sql = "SELECT m.id AS id
         FROM msgs m
         LEFT JOIN contacts ct ON m.from_id=ct.id
         LEFT JOIN chats c ON m.chat_id=c.id
         WHERE m.chat_id>9 AND m.hidden=0 AND c.blocked!=1 AND ct.blocked=0
           AND IFNULL(txt_normalized, txt) LIKE ?
         ORDER BY m.id DESC LIMIT 1000";

    let mut legacy_ms = Vec::new();
    let mut indexed_ms = Vec::new();
    for round in 0..17 {
        let q = format!("zzzero-match-needle-{round}");
        let pattern = format!("%{q}%");
        let t0 = Instant::now();
        let legacy: Vec<MsgId> = t
            .sql
            .query_map_vec(legacy_sql, (pattern.clone(),), |row| Ok(row.get("id")?))
            .await?;
        let dt_legacy = t0.elapsed();
        assert!(legacy.is_empty());

        let t1 = Instant::now();
        let indexed = t.search_msgs(None, &q).await?;
        let dt_indexed = t1.elapsed();
        assert!(indexed.is_empty());
        if round >= 2 {
            legacy_ms.push(dt_legacy.as_secs_f64() * 1000.0);
            indexed_ms.push(dt_indexed.as_secs_f64() * 1000.0);
        }
    }
    legacy_ms.sort_by(|a, b| a.partial_cmp(b).unwrap());
    indexed_ms.sort_by(|a, b| a.partial_cmp(b).unwrap());
    println!(
        "1M zero-match median legacy={:.2} ms indexed={:.3} ms (legacy_min={:.2} indexed_min={:.3})",
        legacy_ms[legacy_ms.len() / 2],
        indexed_ms[indexed_ms.len() / 2],
        legacy_ms[0],
        indexed_ms[0]
    );

    // Also selective rare hit benchmark (1 match).
    t.sql
        .execute(
            "UPDATE msgs SET txt='needleunicornxyz42 in body' WHERE id=500000",
            (),
        )
        .await?;
    let mut sel_ms = Vec::new();
    let mut sel_legacy_ms = Vec::new();
    for _ in 0..10 {
        let t0 = Instant::now();
        let r = t.search_msgs(None, "needleunicornxyz42").await?;
        sel_ms.push(t0.elapsed().as_secs_f64() * 1000.0);
        assert_eq!(r.len(), 1);
        let t1 = Instant::now();
        let lr: Vec<MsgId> = t
            .sql
            .query_map_vec(legacy_sql, ("%needleunicornxyz42%".to_string(),), |row| {
                Ok(row.get("id")?)
            })
            .await?;
        sel_legacy_ms.push(t1.elapsed().as_secs_f64() * 1000.0);
        assert_eq!(lr, r);
    }
    sel_ms.sort_by(|a, b| a.partial_cmp(b).unwrap());
    sel_legacy_ms.sort_by(|a, b| a.partial_cmp(b).unwrap());
    println!(
        "1M selective 1-hit median legacy={:.2} ms indexed={:.3} ms",
        sel_legacy_ms[sel_legacy_ms.len() / 2],
        sel_ms[sel_ms.len() / 2]
    );
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_check_passphrase() -> Result<()> {
    let dir = tempdir()?;
    let dbfile = dir.path().join("db.sqlite");

    let context = ContextBuilder::new(dbfile.clone())
        .with_id(1)
        .build()
        .await
        .context("failed to create context")?;
    assert_eq!(context.open("foo".to_string()).await?, true);
    assert_eq!(context.is_open().await, true);
    drop(context);

    let context = ContextBuilder::new(dbfile)
        .with_id(2)
        .build()
        .await
        .context("failed to create context")?;
    assert_eq!(context.is_open().await, false);
    assert_eq!(context.check_passphrase("bar".to_string()).await?, false);
    assert_eq!(context.open("false".to_string()).await?, false);
    assert_eq!(context.open("foo".to_string()).await?, true);

    let device_chat_id = ChatId::get_for_contact(&context, ContactId::DEVICE).await?;
    let msgs = chat::get_chat_msgs(&context, device_chat_id).await?;
    assert_eq!(msgs.len(), 1);

    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_no_encrypted_db_device_msg_for_unencrypted_db() -> Result<()> {
    let dir = tempdir()?;
    let context = ContextBuilder::new(dir.path().join("db.sqlite"))
        .open()
        .await?;
    assert_eq!(
        chat::was_device_msg_ever_added(&context, "encrypted-db-unsupported").await?,
        false
    );
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_context_change_passphrase() -> Result<()> {
    let dir = tempdir()?;
    let dbfile = dir.path().join("db.sqlite");

    let context = ContextBuilder::new(dbfile)
        .with_id(1)
        .build()
        .await
        .context("failed to create context")?;
    assert_eq!(context.open("foo".to_string()).await?, true);
    assert_eq!(context.is_open().await, true);

    context
        .set_config(Config::Addr, Some("alice@example.org"))
        .await?;

    context
        .change_passphrase("bar".to_string())
        .await
        .context("Failed to change passphrase")?;

    assert_eq!(
        context.get_config(Config::Addr).await?.unwrap(),
        "alice@example.org"
    );

    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_ongoing() -> Result<()> {
    let context = TestContext::new().await;

    // No ongoing process allocated.
    assert!(context.shall_stop_ongoing().await);

    let receiver = context.alloc_ongoing().await?;

    // Cannot allocate another ongoing process while the first one is running.
    assert!(context.alloc_ongoing().await.is_err());

    // Stop signal is not sent yet.
    assert!(receiver.try_recv().is_err());

    assert!(!context.shall_stop_ongoing().await);

    // Send the stop signal.
    context.stop_ongoing().await;

    // Receive stop signal.
    receiver.recv().await?;

    assert!(context.shall_stop_ongoing().await);

    // Ongoing process is still running even though stop signal was received,
    // so another one cannot be allocated.
    assert!(context.alloc_ongoing().await.is_err());

    context.free_ongoing().await;

    // No ongoing process allocated, should have been stopped already.
    assert!(context.shall_stop_ongoing().await);

    // Another ongoing process can be allocated now.
    let _receiver = context.alloc_ongoing().await?;

    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_get_next_msgs() -> Result<()> {
    let alice = TestContext::new_alice().await;
    let bob = TestContext::new_bob().await;

    let alice_chat = alice.create_chat(&bob).await;

    assert_eq!(alice.get_next_msgs().await?.len(), E2EE_INFO_MSGS);
    assert!(bob.get_next_msgs().await?.is_empty());

    let sent_msg = alice.send_text(alice_chat.id, "Hi Bob").await;
    let received_msg = bob.recv_msg(&sent_msg).await;

    let bob_next_msg_ids = bob.get_next_msgs().await?;
    assert_eq!(bob_next_msg_ids.len(), 1);
    assert_eq!(bob_next_msg_ids.first(), Some(&received_msg.id));

    bob.set_config_u32(Config::LastMsgId, received_msg.id.to_u32())
        .await?;
    assert!(bob.get_next_msgs().await?.is_empty());

    // Next messages include self-sent messages.
    let alice_next_msg_ids = alice.get_next_msgs().await?;
    assert_eq!(alice_next_msg_ids.len(), 1);
    assert_eq!(alice_next_msg_ids.first(), Some(&sent_msg.sender_msg_id));

    alice
        .set_config_u32(Config::LastMsgId, sent_msg.sender_msg_id.to_u32())
        .await?;
    assert!(alice.get_next_msgs().await?.is_empty());

    Ok(())
}

// Velta patch (#1214): bounded search limit/order/parity coverage.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_search_msgs_bounded() -> Result<()> {
    let mut tcm = TestContextManager::new();
    let alice = tcm.alice().await;
    let bob = tcm.bob().await;
    let chat_id = alice.create_chat_id(&bob).await;
    let other_chat = crate::chat::create_group(&alice, "OtherChat").await?;

    alice
        .sql
        .transaction(|tx| {
            for i in 0..40i64 {
                let txt = format!("NEEDLE word ab row {i}");
                tx.execute(
                    "INSERT INTO msgs (chat_id, from_id, to_id, timestamp, type, state, txt, rfc724_mid, param) VALUES (?, 1, 1, ?, 10, 24, ?, ?, '')",
                    (chat_id, 1000 + i, &txt, format!("bnd-a-{i}@example.org")),
                )?;
            }
            for i in 0..10i64 {
                let txt = format!("unrelated tail {i}");
                tx.execute(
                    "INSERT INTO msgs (chat_id, from_id, to_id, timestamp, type, state, txt, rfc724_mid, param) VALUES (?, 1, 1, ?, 10, 24, ?, ?, '')",
                    (chat_id, 2000 + i, &txt, format!("bnd-tail-{i}@example.org")),
                )?;
            }
            for i in 0..5i64 {
                let txt = format!("needle other chat {i}");
                tx.execute(
                    "INSERT INTO msgs (chat_id, from_id, to_id, timestamp, type, state, txt, rfc724_mid, param) VALUES (?, 1, 1, ?, 10, 24, ?, ?, '')",
                    (other_chat, 5000 + i, &txt, format!("bnd-o-{i}@example.org")),
                )?;
            }
            Ok(())
        })
        .await?;

    for q in ["needle", "ab", "  NEEDLE  ", "10%"] {
        for cid in [None, Some(chat_id)] {
            let full = alice.search_msgs(cid, q).await?;
            for want_limit in [1usize, 7, 50] {
                let want: Vec<MsgId> = if cid.is_some() {
                    full.iter().rev().take(want_limit).copied().collect()
                } else {
                    full.iter().take(want_limit).copied().collect()
                };
                let got = alice.search_msgs_bounded(cid, q, want_limit as u32).await?;
                assert_eq!(got, want, "query {q:?} chat {cid:?} limit {want_limit}");
            }
        }
    }

    assert_eq!(
        alice
            .search_msgs_bounded(Some(chat_id), "ab", 7)
            .await?
            .len(),
        7
    );
    assert_eq!(
        alice
            .search_msgs_bounded(Some(chat_id), "needle", 0)
            .await?,
        Vec::<MsgId>::new()
    );
    assert!(
        alice
            .search_msgs_bounded(Some(chat_id), "missing-zzz", 10)
            .await?
            .is_empty()
    );
    let capped = alice.search_msgs_bounded(None, "needle", 5000).await?;
    assert_eq!(capped.len(), 45);
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_cache_is_cleared_when_io_is_started() -> Result<()> {
    let alice = TestContext::new_alice().await;
    assert_eq!(alice.get_config(Config::Displayname).await?, None);

    // Change the config circumventing the cache
    // This simulates what the notification plugin on iOS might do
    // because it runs in a different process
    alice
        .sql
        .execute(
            "INSERT OR REPLACE INTO config (keyname, value) VALUES ('displayname', 'Alice 2')",
            (),
        )
        .await?;

    // Alice's Delta Chat doesn't know about it yet:
    assert_eq!(alice.get_config(Config::Displayname).await?, None);

    // Starting IO will fail of course because no server settings are configured,
    // but it should invalidate the caches:
    alice.start_io().await;

    alice
        .assert_warn("No IMAP connection candidates provided")
        .await;
    alice.assert_warn("IMAP got rate limited").await;

    assert_eq!(
        alice.get_config(Config::Displayname).await?,
        Some("Alice 2".to_string())
    );

    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_search_index_schema_version_stable_on_reopen() -> Result<()> {
    let dir = tempdir()?;
    let dbfile = dir.path().join("db.sqlite");
    async fn schema_version(c: &Context) -> Result<Option<i64>> {
        c.sql
            .query_get_value::<i64>("PRAGMA schema_version", ())
            .await
    }

    let context = ContextBuilder::new(dbfile.clone())
        .with_id(1)
        .build()
        .await?;
    assert!(context.open("sv-pass".to_string()).await?);
    let v1 = schema_version(&context).await?;
    // Running migrations again on the open pool writes nothing either.
    context.sql.run_migrations(&context).await?;
    assert_eq!(schema_version(&context).await?, v1);
    context.sql.close().await;
    drop(context);

    for id in 2..4 {
        let c = ContextBuilder::new(dbfile.clone())
            .with_id(id)
            .build()
            .await?;
        assert!(c.open("sv-pass".to_string()).await?);
        assert_eq!(
            schema_version(&c).await?,
            v1,
            "schema_version must not change on a normal reopen"
        );
        c.sql.close().await;
    }
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_search_index_skips_hidden_and_tracks_hidden_changes() -> Result<()> {
    let mut tcm = TestContextManager::new();
    let alice = tcm.alice().await;
    let bob = tcm.bob().await;
    let chat_id = alice.create_chat_id(&bob).await;

    let visible = alice
        .send_text(chat_id, "hiddenfilterneedle visible")
        .await
        .sender_msg_id;
    let hidden = alice
        .send_text(chat_id, "hiddenfilterneedle hidden")
        .await
        .sender_msg_id;
    alice
        .sql
        .execute("UPDATE msgs SET hidden=1 WHERE id=?", (hidden,))
        .await?;
    alice.backfill_search_index().await?;

    // Becoming hidden removes the row from the index (update trigger watches hidden).
    assert_eq!(
        indexed_entry_count(&alice, "hiddenfilterneedle", hidden).await?,
        0
    );
    assert_eq!(
        indexed_entry_count(&alice, "hiddenfilterneedle", visible).await?,
        1
    );

    // Backfill rebuild skips hidden rows.
    alice
        .sql
        .execute(
            "DELETE FROM config WHERE keyname IN ('velta_msgs_search_idx_v2', 'velta_msgs_search_idx_v2_pos')",
            (),
        )
        .await?;
    alice.backfill_search_index().await?;
    assert_eq!(
        indexed_entry_count(&alice, "hiddenfilterneedle", visible).await?,
        1
    );
    assert_eq!(
        indexed_entry_count(&alice, "hiddenfilterneedle", hidden).await?,
        0
    );
    assert_eq!(
        alice.search_msgs(None, "hiddenfilterneedle").await?,
        vec![visible]
    );

    // Newly inserted hidden rows are not indexed.
    alice
        .sql
        .execute(
            "INSERT INTO msgs (chat_id, from_id, to_id, timestamp, type, state, txt, hidden, rfc724_mid, param)
             VALUES (?, 1, 1, 1, 10, 24, 'hiddenfilterneedle inserted hidden', 1, 'hid-ins@example.org', '')",
            (chat_id,),
        )
        .await?;
    let inserted_hidden: MsgId = alice
        .sql
        .query_get_value(
            "SELECT id FROM msgs WHERE rfc724_mid='hid-ins@example.org'",
            (),
        )
        .await?
        .context("inserted row")?;
    assert_eq!(
        indexed_entry_count(&alice, "hiddenfilterneedle", inserted_hidden).await?,
        0
    );

    // INSERT OR REPLACE turning a visible row hidden drops it from the index.
    alice
        .sql
        .execute(
            "INSERT OR REPLACE INTO msgs (id, chat_id, from_id, to_id, timestamp, type, state, txt, hidden, rfc724_mid, param)
             SELECT id, chat_id, from_id, to_id, timestamp, type, state, txt, 1, rfc724_mid, param
             FROM msgs WHERE id=?",
            (visible,),
        )
        .await?;
    assert_eq!(
        indexed_entry_count(&alice, "hiddenfilterneedle", visible).await?,
        0
    );

    // Becoming visible again indexes the row, and search finds it.
    alice
        .sql
        .execute("UPDATE msgs SET hidden=0 WHERE id=?", (hidden,))
        .await?;
    assert_eq!(
        indexed_entry_count(&alice, "hiddenfilterneedle", hidden).await?,
        1
    );
    assert_eq!(
        alice.search_msgs(None, "hiddenfilterneedle").await?,
        vec![hidden]
    );
    alice
        .sql
        .execute("UPDATE msgs SET hidden=0 WHERE id=?", (visible,))
        .await?;
    assert_eq!(
        alice.search_msgs(None, "hiddenfilterneedle").await?,
        reference_search_msgs(&alice, None, "hiddenfilterneedle").await?
    );
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_search_index_v1_upgrade_to_contentless() -> Result<()> {
    let t = TestContext::new().await;
    let chat_id = crate::chat::create_group(&t, "UpgradeChat").await?;
    t.backfill_search_index().await?;

    // Simulate a DB created by legacy v1 #1183: default-content FTS table with
    // `_content` shadow table, `v1` marker and non-hidden triggers.
    t.sql
        .call_write(|conn| {
            conn.execute_batch(
                "DROP TRIGGER IF EXISTS msgs_velta_search_fts_ai;
                 DROP TRIGGER IF EXISTS msgs_velta_search_fts_ad;
                 DROP TRIGGER IF EXISTS msgs_velta_search_fts_au;
                 DROP TABLE IF EXISTS msgs_velta_search_fts;
                 DROP TABLE IF EXISTS msgs_velta_search_fts_content;
                 CREATE VIRTUAL TABLE msgs_velta_search_fts
                     USING fts5(txt, tokenize='trigram case_sensitive 0');
                 CREATE TRIGGER msgs_velta_search_fts_ai AFTER INSERT ON msgs BEGIN
                     INSERT INTO msgs_velta_search_fts(rowid, txt)
                     VALUES (new.id, IFNULL(new.txt_normalized, new.txt));
                 END;
                 CREATE TRIGGER msgs_velta_search_fts_ad AFTER DELETE ON msgs BEGIN
                     DELETE FROM msgs_velta_search_fts WHERE rowid = old.id;
                 END;
                 CREATE TRIGGER msgs_velta_search_fts_au AFTER UPDATE OF txt ON msgs BEGIN
                     DELETE FROM msgs_velta_search_fts WHERE rowid = old.id;
                     INSERT INTO msgs_velta_search_fts(rowid, txt)
                     VALUES (new.id, IFNULL(new.txt_normalized, new.txt));
                 END;",
            )?;
            Ok(())
        })
        .await?;
    t.sql
        .execute(
            "INSERT INTO msgs (chat_id, from_id, to_id, timestamp, type, state, txt, rfc724_mid, param)
             VALUES (?, 1, 1, 1, 10, 24, 'oldtriggerneedle body', 'old-trig@example.org', '')",
            (chat_id,),
        )
        .await?;
    t.sql
        .execute(
            "INSERT OR REPLACE INTO config(keyname, value) VALUES ('velta_msgs_search_idx_v1', '1')",
            (),
        )
        .await?;

    // Migration swaps schema + triggers only (no inline backfill, no marker '1').
    t.sql.run_migrations(&t).await?;
    let content_shadow: i64 = t
        .sql
        .query_get_value(
            "SELECT COUNT(*) FROM sqlite_master WHERE name='msgs_velta_search_fts_content'",
            (),
        )
        .await?
        .unwrap_or(1);
    assert_eq!(
        content_shadow, 0,
        "v1 `_content` shadow table removed on upgrade"
    );
    let table_sql: Option<String> = t
        .sql
        .query_get_value(
            "SELECT sql FROM sqlite_master WHERE type='table' AND name='msgs_velta_search_fts'",
            (),
        )
        .await?;
    assert!(
        table_sql.unwrap_or_default().contains("contentless_delete"),
        "table is contentless-delete"
    );
    // Fallback still answers correctly before backfill.
    assert_eq!(t.search_msgs(None, "oldtriggerneedle").await?.len(), 1);

    t.backfill_search_index().await?;
    let au: Option<String> = t
        .sql
        .query_get_value(
            "SELECT sql FROM sqlite_master WHERE type='trigger' AND name='msgs_velta_search_fts_au'",
            (),
        )
        .await?;
    assert!(au.unwrap_or_default().contains("hidden"));
    let v1_marker: Option<String> = t
        .sql
        .query_get_value(
            "SELECT value FROM config WHERE keyname='velta_msgs_search_idx_v1'",
            (),
        )
        .await?;
    assert_eq!(v1_marker, None, "old v1 config marker cleaned up");
    assert_eq!(t.search_msgs(None, "oldtriggerneedle").await?.len(), 1);
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[allow(deprecated)]
async fn test_search_index_contentless_chunked_backfill_and_size() -> Result<()> {
    // 1) Storage comparison on plain SQLCipher/rusqlite connections (no triggers
    // or background tasks): v1 default-content vs v2 contentless-delete.
    let dir = tempdir()?;
    let base_path = dir.path().join("base.sqlite");
    let base_pages = {
        let c = rusqlite::Connection::open(&base_path)?;
        c.execute_batch("CREATE TABLE msgs(id INTEGER PRIMARY KEY, txt TEXT, txt_normalized TEXT, hidden INTEGER DEFAULT 0);")?;
        let tx = c.unchecked_transaction()?;
        {
            let mut st = tx
                .prepare("INSERT INTO msgs(id, txt, txt_normalized, hidden) VALUES (?, ?, ?, 0)")?;
            for i in 1..=20_000i64 {
                let txt = format!(
                    "Проверка сообщения номер {i}: разговор о планах, встречах, маршрутах и сроках поставки на следующую неделю."
                );
                let norm = crate::tools::normalize_text(&txt);
                st.execute(rusqlite::params![i, txt, norm])?;
            }
        }
        tx.commit()?;
        c.query_row("PRAGMA page_count", [], |r| r.get::<_, i64>(0))?
    };
    let make_fts_pages = |name: &str, v1: bool| -> Result<i64> {
        let p = dir.path().join(name);
        std::fs::copy(&base_path, &p)?;
        let c = rusqlite::Connection::open(&p)?;
        if v1 {
            c.execute_batch(
                "CREATE VIRTUAL TABLE msgs_velta_search_fts USING fts5(txt, tokenize='trigram case_sensitive 0');
                 INSERT INTO msgs_velta_search_fts(rowid, txt)
                     SELECT id, IFNULL(txt_normalized, txt) FROM msgs WHERE hidden=0;",
            )?;
            let shadows: i64 = c.query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE name GLOB 'msgs_velta_search_fts_*'",
                [],
                |r| r.get(0),
            )?;
            assert_eq!(shadows, 5, "v1 has 5 shadow tables including _content");
        } else {
            c.execute_batch(
                "CREATE VIRTUAL TABLE msgs_velta_search_fts USING fts5(txt, content='', contentless_delete=1, tokenize='trigram case_sensitive 0');
                 INSERT INTO msgs_velta_search_fts(rowid, txt)
                     SELECT id, IFNULL(txt_normalized, txt) FROM msgs WHERE hidden=0;",
            )?;
            let content_shadow: i64 = c.query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE name='msgs_velta_search_fts_content'",
                [],
                |r| r.get(0),
            )?;
            assert_eq!(content_shadow, 0, "contentless v2 has NO _content table");
            let shadows: i64 = c.query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE name GLOB 'msgs_velta_search_fts_*'",
                [],
                |r| r.get(0),
            )?;
            assert_eq!(shadows, 4, "v2 has only 4 index shadow tables");
        }
        Ok(c.query_row("PRAGMA page_count", [], |r| r.get::<_, i64>(0))?)
    };
    let pages_v1 = make_fts_pages("v1.sqlite", true)?;
    let pages_v2 = make_fts_pages("v2.sqlite", false)?;
    println!(
        "FTS page counts for 20k msgs: base={base_pages}, v1={pages_v1} ({:.2}x), v2={pages_v2} ({:.2}x)",
        pages_v1 as f64 / base_pages as f64,
        pages_v2 as f64 / base_pages as f64
    );
    assert!(
        pages_v2 < pages_v1,
        "contentless v2 uses fewer pages than default-content v1: {pages_v2} < {pages_v1}"
    );

    // 2) Chunked backfill on real Context with > 2 chunks of rows.
    let dir2 = tempdir()?;
    let dbfile = dir2.path().join("ctx.sqlite");
    let ctx = ContextBuilder::new(dbfile).with_id(9).build().await?;
    assert!(ctx.open("chunk-pass".to_string()).await?);
    let chat_id = crate::chat::create_group(&ctx, "ChunkChat").await?;
    let total: i64 = 2 * 1_000 + 37;
    ctx.sql
        .transaction(|t| {
            for i in 0..total {
                let txt = if i == total - 5 {
                    format!("最后特殊needle{i}尾部 text {i}")
                } else {
                    format!("chunked backfill row number {i} with enough words to index nicely")
                };
                t.execute(
                    "INSERT INTO msgs (chat_id, from_id, to_id, timestamp, type, state, txt, rfc724_mid, param)
                     VALUES (?, 1, 1, ?, 10, 24, ?, ?, '')",
                    rusqlite::params![chat_id, i, txt, format!("chunk-rfc-{i}@example.org")],
                )?;
            }
            Ok(())
        })
        .await?;
    ctx.sql
        .execute(
            "DELETE FROM config WHERE keyname='velta_msgs_search_idx_v2'",
            (),
        )
        .await?;
    ctx.sql
        .execute(
            "INSERT OR REPLACE INTO config(keyname, value) VALUES ('velta_msgs_search_idx_v2_pos', '5')",
            (),
        )
        .await?;
    ctx.sql.run_migrations(&ctx).await?;
    let sv_before: i64 = ctx
        .sql
        .query_get_value("PRAGMA schema_version", ())
        .await?
        .unwrap_or(0);
    ctx.backfill_search_index().await?;
    let sv_after: i64 = ctx
        .sql
        .query_get_value("PRAGMA schema_version", ())
        .await?
        .unwrap_or(0);
    assert_eq!(
        sv_before, sv_after,
        "chunked backfill DML must not bump schema_version"
    );

    let pos_left: Option<String> = ctx
        .sql
        .query_get_value(
            "SELECT value FROM config WHERE keyname='velta_msgs_search_idx_v2_pos'",
            (),
        )
        .await?;
    assert_eq!(pos_left, None, "progress cursor cleared after completion");
    let marker: Option<String> = ctx
        .sql
        .query_get_value(
            "SELECT value FROM config WHERE keyname='velta_msgs_search_idx_v2'",
            (),
        )
        .await?;
    assert_eq!(marker.as_deref(), Some("1"));
    for q in ["number 2030", "needle", "最后特殊", "尾部"] {
        assert_eq!(
            ctx.search_msgs(Some(chat_id), q).await?,
            reference_search_msgs(&ctx, Some(chat_id), q).await?,
            "query {q}"
        );
    }
    ctx.sql.close().await;
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_search_index_non_ascii_and_special_match_equivalence() -> Result<()> {
    let mut tcm = TestContextManager::new();
    let alice = tcm.alice().await;
    let bob = tcm.bob().await;
    let chat_id = alice.create_chat_id(&bob).await;

    let texts = [
        "Привет Мир, как дела?",
        "ПРИВЕТ друг",
        "Größe Straße größe",
        "foo-bar (baz): \"qux\" *star* [x]",
        "Δ-Chat κρυφή λέξη",
        "δ-chat κρυφή εδώ",
        "日本語のテキスト部分一致",
        "emoji 🚀 rocket sequence",
        "double  space inner",
    ];
    for t in texts {
        alice.send_text(chat_id, t).await;
    }
    alice.backfill_search_index().await?;

    let queries = [
        "привет",
        "ПРИВЕТ",
        "мир как",
        "größe",
        "GRÖSSE",
        "straße",
        "Δ-Chat",
        "δ-chat",
        "Δ-CHAT",
        "κρυφή",
        "κρυφή λέξ",
        "日本語",
        "🚀 roc",
        "foo-bar",
        "\"qux\"",
        "*star*",
        "baz):",
        "double  space",
        "space inn",
    ];
    for q in queries {
        for cid in [None, Some(chat_id)] {
            assert_eq!(
                alice.search_msgs(cid, q).await?,
                reference_search_msgs(&alice, cid, q).await?,
                "query {q:?} chat {cid:?}"
            );
        }
    }
    assert!(!alice.search_msgs(Some(chat_id), "привет").await?.is_empty());
    Ok(())
}
