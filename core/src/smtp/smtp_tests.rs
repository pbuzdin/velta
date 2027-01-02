use anyhow::Result;

use crate::test_utils::{TestContext, TestContextManager};
use crate::transport;

// Velta patch (#11): "Use for sending" pins a transport via the ui config
// key; the pin goes first, upstream's recency order is the failover.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_pinned_send_transport() -> Result<()> {
    let mut tcm = TestContextManager::new();
    let t = &tcm.unconfigured().await;

    transport::add_pseudo_transport(t, "foo@example.net").await?;
    transport::add_pseudo_transport(t, "bar@example.net").await?;
    transport::add_pseudo_transport(t, "baz@example.net").await?;
    let transports = super::sorted_transports(t).await?;
    let [(id_foo, _), (id_bar, _), (id_baz, _)] = transports[..] else {
        panic!("Unexpected number of transports");
    };
    super::record_success(t, id_baz).await?;
    let ids = |v: Vec<(u32, crate::transport::ConfiguredLoginParam)>| {
        v.into_iter().map(|(id, _)| id).collect::<Vec<_>>()
    };

    // No pin: upstream order (most recently successful first).
    assert_eq!(
        ids(super::sorted_transports(t).await?),
        [id_baz, id_foo, id_bar]
    );

    // Pin wins over recency (case-insensitive addr).
    t.set_ui_config(super::VELTA_SEND_TRANSPORT_KEY, Some("Bar@Example.net"))
        .await?;
    assert_eq!(super::velta_pinned_transport(t).await?, Some(id_bar));
    assert_eq!(
        ids(super::sorted_transports(t).await?),
        [id_bar, id_baz, id_foo]
    );

    // A pin naming a removed/unknown transport is ignored.
    t.set_ui_config(super::VELTA_SEND_TRANSPORT_KEY, Some("gone@example.net"))
        .await?;
    assert_eq!(super::velta_pinned_transport(t).await?, None);
    assert_eq!(
        ids(super::sorted_transports(t).await?),
        [id_baz, id_foo, id_bar]
    );

    // Empty = unset.
    t.set_ui_config(super::VELTA_SEND_TRANSPORT_KEY, Some(""))
        .await?;
    assert_eq!(super::velta_pinned_transport(t).await?, None);
    Ok(())
}

// Velta patch (#24, #189): pausing a transport hides it from the send
// order and voids the pin; the roundtrip is case-insensitive and unknown
// addresses are stored but stay inert.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_transport_enabled() -> Result<()> {
    let t = TestContext::new().await;
    transport::add_pseudo_transport(&t, "foo@example.net").await?;
    transport::add_pseudo_transport(&t, "bar@example.net").await?;
    transport::add_pseudo_transport(&t, "baz@example.net").await?;

    // Nothing paused initially.
    assert!(
        crate::transport::velta_disabled_transports(&t)
            .await?
            .is_empty()
    );
    let addrs = |v: Vec<(u32, crate::transport::ConfiguredLoginParam)>| {
        v.into_iter()
            .map(|(_, lp)| lp.addr.to_lowercase())
            .collect::<Vec<_>>()
    };
    let before = addrs(super::sorted_transports(&t).await?);
    assert_eq!(before.len(), 3);

    // Pause one: it drops out of the send order, case-insensitively.
    crate::transport::velta_set_transport_enabled(&t, "Bar@Example.net", false).await?;
    assert!(
        crate::transport::velta_disabled_transports(&t)
            .await?
            .contains(&"bar@example.net".to_string())
    );
    let after = addrs(super::sorted_transports(&t).await?);
    assert_eq!(after, vec!["foo@example.net", "baz@example.net"]);

    // A pin on a paused transport is ignored.
    t.set_ui_config(super::VELTA_SEND_TRANSPORT_KEY, Some("bar@example.net"))
        .await?;
    assert_eq!(super::velta_pinned_transport(&t).await?, None);

    // Clear the pin before re-checking the order: it still names bar.
    t.set_ui_config(super::VELTA_SEND_TRANSPORT_KEY, Some(""))
        .await?;

    // Resume: the transport is back. Unpausing an unknown address is a
    // no-op that must not error.
    crate::transport::velta_set_transport_enabled(&t, "bar@example.net", true).await?;
    assert_eq!(addrs(super::sorted_transports(&t).await?), before);
    crate::transport::velta_set_transport_enabled(&t, "gone@example.net", true).await?;
    assert!(
        crate::transport::velta_disabled_transports(&t)
            .await?
            .is_empty()
    );
    Ok(())
}

// Velta patch (#11): a pin that just failed to connect drops behind the most
// recently successful transport; once VELTA_PIN_BACKOFF passed (or the pin
// connected again) it is first again.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_pin_backoff() -> Result<()> {
    let mut tcm = TestContextManager::new();
    let t = &tcm.unconfigured().await;

    transport::add_pseudo_transport(t, "foo@example.net").await?;
    transport::add_pseudo_transport(t, "bar@example.net").await?;
    transport::add_pseudo_transport(t, "baz@example.net").await?;
    let transports = super::sorted_transports(t).await?;
    let [(id_foo, _), (id_bar, _), (id_baz, _)] = transports[..] else {
        panic!("Unexpected number of transports");
    };
    super::record_success(t, id_baz).await?;
    let upstream = super::upstream_sorted_transports(t).await?;
    let order = |pin, failed: &std::collections::BTreeMap<u32, crate::tools::Time>| {
        let mut v = upstream.clone();
        super::velta_pin_first(&mut v, pin, failed);
        v.into_iter().map(|(id, _)| id).collect::<Vec<_>>()
    };
    let mut failed = std::collections::BTreeMap::new();

    assert_eq!(order(Some(id_bar), &failed), [id_bar, id_baz, id_foo]);

    // Just failed: after every other relay, not second.
    failed.insert(id_bar, crate::tools::Time::now());
    assert!(super::velta_pin_backed_off(&failed, id_bar));
    assert_eq!(order(Some(id_bar), &failed), [id_baz, id_foo, id_bar]);
    failed.insert(id_foo, crate::tools::Time::now());
    assert_eq!(order(Some(id_foo), &failed), [id_baz, id_bar, id_foo]);

    // Backoff expired: first again.
    let long_ago =
        crate::tools::Time::now() - super::VELTA_PIN_BACKOFF - std::time::Duration::from_secs(1);
    failed.insert(id_bar, long_ago);
    assert!(!super::velta_pin_backed_off(&failed, id_bar));
    assert_eq!(order(Some(id_bar), &failed), [id_bar, id_baz, id_foo]);

    // A single transport stays first even while backing off.
    let mut only = vec![upstream[0].clone()];
    failed.insert(upstream[0].0, crate::tools::Time::now());
    super::velta_pin_first(&mut only, Some(upstream[0].0), &failed);
    assert_eq!(only.len(), 1);
    Ok(())
}

fn velta_reply(word: &str) -> async_smtp::response::Response {
    async_smtp::response::Response::new(
        async_smtp::response::Code {
            severity: async_smtp::response::Severity::PermanentNegativeCompletion,
            category: async_smtp::response::Category::MailSystem,
            detail: async_smtp::response::Detail::One,
        },
        vec![word.to_string()],
    )
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_smtp_recipient_does_not_rotate() -> Result<()> {
    assert!(super::velta_smtp_recipient(&velta_reply(
        "5.1.1 user unknown"
    )));
    assert!(super::velta_smtp_recipient(&velta_reply(
        "5.2.2 mailbox full"
    )));
    assert!(!super::velta_smtp_recipient(&velta_reply("5.7.1 rejected")));
    assert!(!super::velta_smtp_recipient(&velta_reply(
        "5.5.0 Service unavailable"
    )));
    let mut params = crate::param::Params::new();
    params.set(crate::param::Param::VeltaSmtpVia, "bar@example.net");
    params.set(crate::param::Param::VeltaSmtpErr, "550 5.7.1 no");
    let parsed: crate::param::Params = params.to_string().parse()?;
    assert_eq!(
        parsed.get(crate::param::Param::VeltaSmtpVia),
        Some("bar@example.net")
    );
    assert_eq!(
        parsed.get(crate::param::Param::VeltaSmtpErr),
        Some("550 5.7.1 no")
    );
    Ok(())
}

/// Velta #391: a wake that ran out of relays fails the message only when
/// every attempt was a permanent reply about the relay.
#[test]
fn test_velta_rotation_fails_only_when_all_permanent() {
    use super::{VeltaAttempt, VeltaRejection, VeltaRotation, velta_rejection};
    use async_smtp::response::{Category, Code, Detail, Response, Severity};

    let reply = |word: &'static str, detail: Detail| {
        Response::new(
            Code {
                severity: Severity::PermanentNegativeCompletion,
                category: Category::MailSystem,
                detail,
            },
            vec![word.to_string()],
        )
    };
    let spam = || reply("5.7.1 rejected", Detail::One);
    let fake = || reply("5.5.0 Service unavailable", Detail::Zero);
    let unknown = || reply("5.1.1 user unknown", Detail::One);

    // How a permanent reply sorts.
    assert_eq!(
        velta_rejection(&unknown(), false),
        VeltaRejection::Recipient
    );
    assert_eq!(velta_rejection(&unknown(), true), VeltaRejection::Recipient);
    assert_eq!(velta_rejection(&fake(), true), VeltaRejection::Retry);
    assert_eq!(velta_rejection(&spam(), false), VeltaRejection::Rotate);
    assert_eq!(velta_rejection(&spam(), true), VeltaRejection::Retry);

    let permanent = Some("permanent: 550 5.7.1 rejected");
    let transient = Some("transient: 450 4.7.1 try later");
    let text = |failure: Option<anyhow::Error>| failure.map(|err| err.to_string());

    // One relay, rejected for good: fail now with that reply.
    let mut rotation = VeltaRotation::new();
    rotation.note(Some(VeltaAttempt::PermanentRelay), permanent);
    assert_eq!(
        text(rotation.failure()),
        Some("Permanent SMTP error: permanent: 550 5.7.1 rejected".to_string())
    );

    // Every relay rejected for good: the last reply is the failure.
    let mut rotation = VeltaRotation::new();
    rotation.note(Some(VeltaAttempt::PermanentRelay), permanent);
    rotation.note(
        Some(VeltaAttempt::PermanentRelay),
        Some("permanent: 554 no"),
    );
    assert_eq!(
        text(rotation.failure()),
        Some("Permanent SMTP error: permanent: 554 no".to_string())
    );

    // Anything else in the wake keeps the message queued.
    let kept: [Vec<(Option<VeltaAttempt>, Option<&str>)>; 4] = [
        vec![(Some(VeltaAttempt::Other), transient)],
        vec![(None, Some("io: connection reset"))],
        vec![
            (Some(VeltaAttempt::PermanentRelay), permanent),
            (Some(VeltaAttempt::Other), transient),
        ],
        vec![
            (Some(VeltaAttempt::Other), transient),
            (Some(VeltaAttempt::PermanentRelay), permanent),
        ],
    ];
    for attempts in kept {
        let mut rotation = VeltaRotation::new();
        for (attempt, error) in attempts.clone() {
            rotation.note(attempt, error);
        }
        assert!(rotation.failure().is_none(), "{attempts:?}");
    }
}

/// Velta #391: the failure the rotation returns marks the message, as
/// `smtp_send` does for its own. The queue entry is the caller's to remove.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_rotation_failure_fails_the_message() -> Result<()> {
    let mut tcm = TestContextManager::new();
    let alice = &tcm.alice().await;
    let bob = &tcm.bob().await;
    let chat_id = alice.create_chat_id(bob).await;
    let mut msg = crate::message::Message::new_text("hi".to_string());
    assert!(
        crate::chat::send_msg_sync(alice, chat_id, &mut msg)
            .await
            .is_err()
    );
    alice
        .assert_warn("No SMTP connection candidates provided")
        .await;
    let queued = "SELECT COUNT(*) FROM smtp2 WHERE msg_id=?";
    assert!(alice.sql.exists(queued, (msg.id,)).await?);

    let err = anyhow::anyhow!("Permanent SMTP error: permanent: 554 5.7.1 no");
    super::velta_fail_queued_msg(alice, msg.id, &err).await;
    let msg = crate::message::Message::load_from_db(alice, msg.id).await?;
    assert_eq!(msg.state, crate::message::MessageState::OutFailed);
    assert_eq!(msg.error, Some(err.to_string()));
    alice
        .assert_warn(&format!("{} failed: {err}", msg.id))
        .await;
    assert!(alice.sql.exists(queued, (msg.id,)).await?);
    Ok(())
}

/// Velta #394: the next relay skips the one that failed, paused relays, and
/// refuses when strict pin is on.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_other_relay() -> Result<()> {
    let mut tcm = TestContextManager::new();
    let t = &tcm.unconfigured().await;
    transport::add_pseudo_transport(t, "foo@example.net").await?;
    transport::add_pseudo_transport(t, "bar@example.net").await?;
    transport::add_pseudo_transport(t, "baz@example.net").await?;
    let transports = super::sorted_transports(t).await?;
    let [(id_foo, _), (id_bar, _), (id_baz, _)] = transports[..] else {
        panic!("Unexpected number of transports");
    };
    let _ = id_foo;
    super::record_success(t, id_baz).await?;
    t.set_ui_config(super::VELTA_SEND_TRANSPORT_KEY, Some("bar@example.net"))
        .await?;
    assert_eq!(
        super::velta_other_relay(t, Some("bar@example.net")).await?,
        "baz@example.net"
    );
    t.set_ui_config(super::VELTA_SEND_STRICT_KEY, Some("1"))
        .await?;
    assert!(
        super::velta_other_relay(t, Some("bar@example.net"))
            .await
            .is_err()
    );
    t.set_ui_config(super::VELTA_SEND_STRICT_KEY, None).await?;
    crate::transport::velta_set_transport_enabled(t, "baz@example.net", false).await?;
    assert_eq!(
        super::velta_other_relay(t, Some("bar@example.net")).await?,
        "foo@example.net"
    );
    let _ = id_bar;
    Ok(())
}

/// Velta #394/#896: a bound row whose relay does not connect stays queued.
/// `connect_failures_bound` moves; `retries` does not. The message fails
/// once the time budget from the first miss has elapsed, with the connect
/// error, and the bind is gone.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_bound_row_waits_then_fails() -> Result<()> {
    let mut tcm = TestContextManager::new();
    let alice = &tcm.alice().await;
    let bob = &tcm.bob().await;
    let chat_id = alice.create_chat_id(bob).await;
    let mut msg = crate::message::Message::new_text("hi".to_string());
    assert!(
        crate::chat::send_msg_sync(alice, chat_id, &mut msg)
            .await
            .is_err()
    );
    alice
        .assert_warn("No SMTP connection candidates provided")
        .await;
    let queued = "SELECT COUNT(*) FROM smtp2 WHERE msg_id=?";
    let retries = "SELECT retries FROM smtp2 WHERE msg_id=?";
    let mut msg = crate::message::Message::load_from_db(alice, msg.id).await?;
    msg.param
        .set(crate::param::Param::VeltaSmtpBind, "down@example.net");
    msg.update_param(alice).await?;
    let rowid: i64 = alice
        .sql
        .query_row("SELECT id FROM smtp2 WHERE msg_id=?", (msg.id,), |row| {
            row.get(0)
        })
        .await?;
    let err = Some("SMTP connection failure: Failed to connect to any SMTP server");

    // Not spent: the miss counts on the bound counter, the row waits, the
    // bind stays. A wake before next_attempt_at does not select the row.
    assert!(super::velta_bound_unreachable(alice, rowid, err).await?);
    assert_eq!(alice.sql.count(retries, (msg.id,)).await?, 0);
    assert_eq!(
        alice
            .sql
            .count(
                "SELECT connect_failures_bound FROM smtp2 WHERE msg_id=?",
                (msg.id,),
            )
            .await?,
        1
    );
    assert_eq!(
        alice
            .sql
            .count(
                "SELECT reject_failures FROM smtp2 WHERE msg_id=?",
                (msg.id,)
            )
            .await?,
        0
    );
    assert!(
        super::velta_due_smtp_ids(alice, crate::tools::time())
            .await?
            .is_empty()
    );
    assert!(alice.sql.exists(queued, (msg.id,)).await?);
    let msg = crate::message::Message::load_from_db(alice, msg.id).await?;
    assert_eq!(msg.state, crate::message::MessageState::OutPending);
    assert_eq!(msg.velta_smtp_bind().as_deref(), Some("down@example.net"));

    // Spent: the clock, not a stuffed retries value, fails the row.
    let started = crate::tools::time() - super::VELTA_RETRY_BUDGET_SECS - 5;
    alice
        .sql
        .execute(
            "UPDATE smtp2 SET first_queued_at=? WHERE id=?",
            (started, rowid),
        )
        .await?;
    assert!(!super::velta_bound_unreachable(alice, rowid, err).await?);
    assert!(!alice.sql.exists(queued, (msg.id,)).await?);
    let msg = crate::message::Message::load_from_db(alice, msg.id).await?;
    assert_eq!(msg.state, crate::message::MessageState::OutFailed);
    assert_eq!(msg.error.as_deref(), err);
    assert_eq!(msg.velta_smtp_via().as_deref(), Some("down@example.net"));
    assert!(msg.velta_smtp_bind().is_none());
    alice
        .assert_warn(&format!("{} failed: {}", msg.id, err.unwrap_or_default()))
        .await;
    Ok(())
}

/// Velta #394/#856: a connect that never succeeds does not spend the retry
/// budget when the row is not bound to one relay. Offline, every relay
/// paused, and relay outage all look like this: retries stay at 0, the row
/// stays queued, and the message goes out on reconnect.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_unbound_connect_stays_pending() -> Result<()> {
    let mut tcm = TestContextManager::new();
    let alice = &tcm.alice().await;
    let bob = &tcm.bob().await;
    let chat_id = alice.create_chat_id(bob).await;
    let mut msg = crate::message::Message::new_text("hi".to_string());
    assert!(
        crate::chat::send_msg_sync(alice, chat_id, &mut msg)
            .await
            .is_err()
    );
    alice
        .assert_warn("No SMTP connection candidates provided")
        .await;
    let queued = "SELECT COUNT(*) FROM smtp2 WHERE msg_id=?";
    let retries = "SELECT retries FROM smtp2 WHERE msg_id=?";
    let rowid: i64 = alice
        .sql
        .query_row("SELECT id FROM smtp2 WHERE msg_id=?", (msg.id,), |row| {
            row.get(0)
        })
        .await?;
    let err = Some("SMTP connection failure: Failed to connect to any SMTP server");

    // The failed connect during send did not count. Nothing fails the row.
    assert_eq!(alice.sql.count(retries, (msg.id,)).await?, 0);
    assert!(alice.sql.exists(queued, (msg.id,)).await?);
    let msg = crate::message::Message::load_from_db(alice, msg.id).await?;
    assert_eq!(msg.state, crate::message::MessageState::OutPending);
    assert!(msg.velta_smtp_bind().is_none());
    assert!(msg.velta_smtp_via().is_none());

    // Even a stuffed counter cannot fail an unbound row: no bind, no spend.
    alice
        .sql
        .execute("UPDATE smtp2 SET retries=6 WHERE id=?", (rowid,))
        .await?;
    assert!(!super::velta_bound_unreachable(alice, rowid, err).await?);
    assert_eq!(alice.sql.count(retries, (msg.id,)).await?, 6);
    assert!(alice.sql.exists(queued, (msg.id,)).await?);
    let msg = crate::message::Message::load_from_db(alice, msg.id).await?;
    assert_eq!(msg.state, crate::message::MessageState::OutPending);
    Ok(())
}

/// Velta #394: a plain retry drops the bind, also when the send that
/// follows fails at once.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_plain_retry_drops_the_bind() -> Result<()> {
    let mut tcm = TestContextManager::new();
    let alice = &tcm.alice().await;
    let bob = &tcm.bob().await;
    let chat_id = alice.create_chat_id(bob).await;
    let mut msg = crate::message::Message::new_text("hi".to_string());
    assert!(
        crate::chat::send_msg_sync(alice, chat_id, &mut msg)
            .await
            .is_err()
    );
    alice
        .assert_warn("No SMTP connection candidates provided")
        .await;
    let mut msg = crate::message::Message::load_from_db(alice, msg.id).await?;
    msg.param
        .set(crate::param::Param::VeltaSmtpBind, "bar@example.net");
    msg.update_param(alice).await?;

    // Offline the resend gets no further than the queue.
    let _ = crate::chat::resend_msgs(alice, &[msg.id]).await;
    let msg = crate::message::Message::load_from_db(alice, msg.id).await?;
    assert!(msg.velta_smtp_bind().is_none());
    Ok(())
}

/// Velta #394: rebinding a queued message keeps the one smtp row,
/// restarts its retry count, and pins the chosen relay for later sends.
/// A second row would be sent on the live relay, and that send's success
/// would drop the bind.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_resend_via_keeps_one_row() -> Result<()> {
    let mut tcm = TestContextManager::new();
    let alice = &tcm.alice().await;
    let bob = &tcm.bob().await;
    let chat_id = alice.create_chat_id(bob).await;
    let mut msg = crate::message::Message::new_text("hi".to_string());
    assert!(
        crate::chat::send_msg_sync(alice, chat_id, &mut msg)
            .await
            .is_err()
    );
    alice
        .assert_warn("No SMTP connection candidates provided")
        .await;
    crate::transport::add_pseudo_transport(alice, "other@example.net").await?;
    let queued = "SELECT COUNT(*) FROM smtp2 WHERE msg_id=?";
    assert_eq!(alice.sql.count(queued, (msg.id,)).await?, 1);
    alice
        .sql
        .execute("UPDATE smtp2 SET retries=4 WHERE msg_id=?", (msg.id,))
        .await?;
    super::velta_resend_via(alice, msg.id, "other@example.net").await?;
    assert_eq!(alice.sql.count(queued, (msg.id,)).await?, 1);
    assert_eq!(
        alice
            .sql
            .count("SELECT retries FROM smtp2 WHERE msg_id=?", (msg.id,))
            .await?,
        0
    );
    let msg = crate::message::Message::load_from_db(alice, msg.id).await?;
    assert_eq!(msg.velta_smtp_bind().as_deref(), Some("other@example.net"));
    assert_eq!(msg.state, crate::message::MessageState::OutPending);
    assert_eq!(
        alice
            .get_ui_config(super::VELTA_SEND_TRANSPORT_KEY)
            .await?
            .as_deref(),
        Some("other@example.net")
    );
    Ok(())
}

async fn rows(t: &TestContext, table: &str, id: u32) -> Result<usize> {
    t.sql
        .count(
            &format!("SELECT COUNT(*) FROM {table} WHERE transport_id=?"),
            (id,),
        )
        .await
}

// Velta patch (#391): one flaky connect must not make core forget a working
// relay. Failures below VELTA_CONNECT_DEMOTE_AFTER in a row leave the
// persisted order alone; the N-th demotes (success dropped, failure row);
// a successful connect resets the count, and a send success clears the row.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_connect_failure_demotes_after_streak() -> Result<()> {
    let mut tcm = TestContextManager::new();
    let t = &tcm.unconfigured().await;

    transport::add_pseudo_transport(t, "foo@example.net").await?;
    transport::add_pseudo_transport(t, "bar@example.net").await?;
    let transports = super::upstream_sorted_transports(t).await?;
    let [(id_foo, _), (id_bar, _)] = transports[..] else {
        panic!("Unexpected number of transports");
    };
    let ids = |v: Vec<(u32, crate::transport::ConfiguredLoginParam)>| {
        v.into_iter().map(|(id, _)| id).collect::<Vec<_>>()
    };

    // bar is the working relay.
    super::record_success(t, id_bar).await?;
    assert_eq!(
        ids(super::upstream_sorted_transports(t).await?),
        [id_bar, id_foo]
    );

    // Failures below the threshold change nothing persistent.
    let mut streak = std::collections::BTreeMap::new();
    for _ in 1..super::VELTA_CONNECT_DEMOTE_AFTER {
        assert!(!super::velta_note_connect_failure(t, &mut streak, id_bar).await?);
        assert_eq!(rows(t, "smtp_success", id_bar).await?, 1);
        assert_eq!(rows(t, "smtp_failure", id_bar).await?, 0);
        assert_eq!(
            ids(super::upstream_sorted_transports(t).await?),
            [id_bar, id_foo]
        );
    }
    // Nothing for the pin to seed after a "restart" either.
    let mut fresh = std::collections::BTreeMap::new();
    super::velta_seed_send_failure(t, Some(id_bar), &mut fresh).await?;
    assert!(fresh.is_empty());

    // A successful connect resets the count: the next failure starts over.
    streak.remove(&id_bar);
    assert!(!super::velta_note_connect_failure(t, &mut streak, id_bar).await?);
    assert_eq!(rows(t, "smtp_failure", id_bar).await?, 0);

    // N in a row: the relay is demoted persistently.
    for _ in 1..super::VELTA_CONNECT_DEMOTE_AFTER - 1 {
        assert!(!super::velta_note_connect_failure(t, &mut streak, id_bar).await?);
    }
    assert!(super::velta_note_connect_failure(t, &mut streak, id_bar).await?);
    assert_eq!(rows(t, "smtp_success", id_bar).await?, 0);
    assert_eq!(rows(t, "smtp_failure", id_bar).await?, 1);
    assert_eq!(
        ids(super::upstream_sorted_transports(t).await?),
        [id_foo, id_bar]
    );

    // A later successful send restores it.
    super::record_success(t, id_bar).await?;
    assert_eq!(rows(t, "smtp_failure", id_bar).await?, 0);
    assert_eq!(
        ids(super::upstream_sorted_transports(t).await?),
        [id_bar, id_foo]
    );
    Ok(())
}

// Velta patch (#11, core 2.64+): when the pinned transport rejects a send,
// upstream's smtp_failure fallback wins; the pin is retried after the
// backoff expires, and a successful send clears the failure for good.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_pin_yields_to_send_failure() -> Result<()> {
    let mut tcm = TestContextManager::new();
    let t = &tcm.unconfigured().await;

    transport::add_pseudo_transport(t, "foo@example.net").await?;
    transport::add_pseudo_transport(t, "bar@example.net").await?;
    transport::add_pseudo_transport(t, "baz@example.net").await?;
    let transports = super::upstream_sorted_transports(t).await?;
    let [(id_foo, _), (id_bar, _), (id_baz, _)] = transports[..] else {
        panic!("Unexpected number of transports");
    };
    super::record_success(t, id_baz).await?;
    t.set_ui_config(super::VELTA_SEND_TRANSPORT_KEY, Some("bar@example.net"))
        .await?;
    let pin = super::velta_pinned_transport(t).await?;
    assert_eq!(pin, Some(id_bar));
    let order = |upstream: Vec<(u32, crate::transport::ConfiguredLoginParam)>,
                 failed: &std::collections::BTreeMap<u32, crate::tools::Time>| {
        let mut v = upstream;
        super::velta_pin_first(&mut v, pin, failed);
        v.into_iter().map(|(id, _)| id).collect::<Vec<_>>()
    };

    // Pin rejected a send: upstream records the failure, the send path
    // backs the pin off -> the other relays go first, the pin last.
    super::record_failure(t, id_bar).await?;
    let mut failed = std::collections::BTreeMap::new();
    super::velta_note_send_failure(&mut failed, id_bar);
    assert_eq!(
        order(super::upstream_sorted_transports(t).await?, &failed),
        [id_baz, id_foo, id_bar]
    );

    // After a restart the backoff map is empty, but the smtp_failure row is
    // still active: the pin must not override it.
    let mut fresh = std::collections::BTreeMap::new();
    assert_eq!(
        order(super::upstream_sorted_transports(t).await?, &fresh),
        [id_bar, id_baz, id_foo],
        "without seeding the pin would win"
    );
    super::velta_seed_send_failure(t, pin, &mut fresh).await?;
    assert!(super::velta_pin_backed_off(&fresh, id_bar));
    // the seeded pin is last
    assert_eq!(
        order(super::upstream_sorted_transports(t).await?, &fresh),
        [id_baz, id_foo, id_bar]
    );

    // Backoff expired: the pin is retried first again.
    let long_ago =
        crate::tools::Time::now() - super::VELTA_PIN_BACKOFF - std::time::Duration::from_secs(1);
    failed.insert(id_bar, long_ago);
    assert_eq!(
        order(super::upstream_sorted_transports(t).await?, &failed),
        [id_bar, id_baz, id_foo]
    );

    // A successful send on the pin clears the failure row: nothing to seed.
    super::record_success(t, id_bar).await?;
    let mut after = std::collections::BTreeMap::new();
    super::velta_seed_send_failure(t, pin, &mut after).await?;
    assert!(after.is_empty());
    assert_eq!(
        order(super::upstream_sorted_transports(t).await?, &after),
        [id_bar, id_baz, id_foo]
    );
    Ok(())
}

// Velta patch (#10/#79): the connectivity HTML's smtp-via marker reads the
// shared handle; a disconnected loop must report "not bound" (0).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_disconnect_clears_sending_transport() -> Result<()> {
    let mut smtp = super::Smtp::new();
    let handle = smtp.sending_transport.clone();
    handle.store(7, std::sync::atomic::Ordering::SeqCst);
    smtp.disconnect();
    assert_eq!(handle.load(std::sync::atomic::Ordering::SeqCst), 0);
    assert!(smtp.connection.is_none());
    Ok(())
}

async fn sorted_transport_addrs(t: &TestContext) -> Result<String> {
    let transports = super::sorted_transports(t).await?;
    let addrs: Vec<String> = transports
        .into_iter()
        .map(|(_transport_id, transport)| transport.addr)
        .collect();
    Ok(addrs.join(" "))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_relay_karma_orders_after_min_samples() -> Result<()> {
    let mut tcm = TestContextManager::new();
    let t = &tcm.unconfigured().await;
    transport::add_pseudo_transport(t, "foo@example.net").await?;
    transport::add_pseudo_transport(t, "bar@example.net").await?;
    let transports = super::upstream_sorted_transports(t).await?;
    let [(id_foo, _), (id_bar, _)] = transports[..] else {
        panic!("two transports");
    };
    let ids = |v: Vec<(u32, crate::transport::ConfiguredLoginParam)>| {
        v.into_iter().map(|(id, _)| id).collect::<Vec<_>>()
    };

    super::record_success(t, id_bar).await?;
    assert_eq!(
        ids(super::upstream_sorted_transports(t).await?),
        [id_bar, id_foo]
    );

    let min = usize::try_from(super::VELTA_KARMA_MIN_SAMPLES)?;
    for _ in 1..min {
        super::velta_karma_note(t, id_bar, super::VELTA_KARMA_HEAVY).await?;
    }
    assert_eq!(
        ids(super::upstream_sorted_transports(t).await?),
        [id_bar, id_foo]
    );
    super::velta_karma_note(t, id_bar, super::VELTA_KARMA_HEAVY).await?;
    assert_eq!(
        ids(super::upstream_sorted_transports(t).await?),
        [id_foo, id_bar]
    );

    let now = crate::tools::time();
    for _ in 0..5 {
        t.sql
            .execute(
                "INSERT INTO velta_smtp_karma (transport_id, network_key, at, weight)                  VALUES (?1, 'other-net', ?2, ?3)",
                (id_bar, now, super::VELTA_KARMA_OK),
            )
            .await?;
    }
    assert_eq!(
        ids(super::upstream_sorted_transports(t).await?),
        [id_foo, id_bar]
    );

    t.sql
        .execute(
            "UPDATE velta_smtp_karma SET at=?1 WHERE network_key!='other-net'",
            (now - super::VELTA_KARMA_WINDOW_SECS - 5,),
        )
        .await?;
    assert_eq!(
        ids(super::upstream_sorted_transports(t).await?),
        [id_bar, id_foo]
    );

    for _ in 0..min {
        super::velta_karma_note(t, id_bar, super::VELTA_KARMA_HEAVY).await?;
    }
    assert_eq!(
        ids(super::upstream_sorted_transports(t).await?),
        [id_foo, id_bar]
    );
    t.set_ui_config(super::VELTA_SEND_TRANSPORT_KEY, Some("bar@example.net"))
        .await?;
    assert_eq!(ids(super::sorted_transports(t).await?), [id_bar, id_foo]);

    let before = t
        .sql
        .count("SELECT COUNT(*) FROM velta_smtp_karma", ())
        .await?;
    super::velta_karma_note(t, id_bar, 0).await?;
    assert_eq!(
        before,
        t.sql
            .count("SELECT COUNT(*) FROM velta_smtp_karma", ())
            .await?
    );

    let blob = t
        .get_ui_config(super::VELTA_KARMA_KEY)
        .await?
        .unwrap_or_default();
    assert!(blob.contains("bar@example.net"));
    let stored: String = t
        .sql
        .query_row(
            "SELECT network_key FROM velta_smtp_karma WHERE network_key!='other-net' LIMIT 1",
            (),
            |row| row.get(0),
        )
        .await?;
    assert_eq!(stored.len(), 64);
    assert!(!blob.contains(&stored));
    assert!(stored.bytes().all(|b| b.is_ascii_hexdigit()));

    let recipient = async_smtp::error::Error::Permanent(async_smtp::response::Response::new(
        async_smtp::response::Code {
            severity: async_smtp::response::Severity::PermanentNegativeCompletion,
            category: async_smtp::response::Category::MailSystem,
            detail: async_smtp::response::Detail::One,
        },
        vec!["5.1.1 user unknown".to_string()],
    ));
    assert_eq!(super::velta_karma_weight_smtp(&recipient), None);
    let relay = async_smtp::error::Error::Permanent(async_smtp::response::Response::new(
        async_smtp::response::Code {
            severity: async_smtp::response::Severity::PermanentNegativeCompletion,
            category: async_smtp::response::Category::MailSystem,
            detail: async_smtp::response::Detail::One,
        },
        vec!["5.7.1 rejected".to_string()],
    ));
    assert_eq!(
        super::velta_karma_weight_smtp(&relay),
        Some(super::VELTA_KARMA_HEAVY)
    );
    let fake = async_smtp::error::Error::Permanent(async_smtp::response::Response::new(
        async_smtp::response::Code {
            severity: async_smtp::response::Severity::PermanentNegativeCompletion,
            category: async_smtp::response::Category::MailSystem,
            detail: async_smtp::response::Detail::Zero,
        },
        vec!["5.5.0 Service unavailable".to_string()],
    ));
    assert_eq!(
        super::velta_karma_weight_smtp(&fake),
        Some(super::VELTA_KARMA_LIGHT)
    );
    let transient = async_smtp::error::Error::Transient(async_smtp::response::Response::new(
        async_smtp::response::Code {
            severity: async_smtp::response::Severity::TransientNegativeCompletion,
            category: async_smtp::response::Category::MailSystem,
            detail: async_smtp::response::Detail::One,
        },
        vec!["4.7.1 try again".to_string()],
    ));
    assert_eq!(
        super::velta_karma_weight_smtp(&transient),
        Some(super::VELTA_KARMA_LIGHT)
    );
    assert_eq!(
        super::velta_karma_weight_connect(&anyhow::Error::from(std::io::Error::new(
            std::io::ErrorKind::ConnectionReset,
            "reset",
        ))),
        None
    );
    assert_eq!(
        super::velta_karma_weight_connect(&anyhow::Error::from(std::io::Error::new(
            std::io::ErrorKind::ConnectionRefused,
            "connection refused",
        ))),
        Some(super::VELTA_KARMA_HEAVY)
    );
    assert_eq!(
        super::velta_karma_weight_connect(&anyhow::format_err!("connection timed out")),
        Some(super::VELTA_KARMA_MED)
    );
    Ok(())
}

/// Velta #393: one live relay stores nothing, not even the salt. Two live
/// relays do. A name that does not resolve weighs like a timeout.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_relay_karma_needs_two_live_relays() -> Result<()> {
    let mut tcm = TestContextManager::new();
    let t = &tcm.unconfigured().await;
    transport::add_pseudo_transport(t, "foo@example.net").await?;
    let [(id_foo, _)] = super::sorted_transports(t).await?[..] else {
        panic!("one transport");
    };
    super::velta_karma_note(t, id_foo, super::VELTA_KARMA_OK).await?;
    assert!(!t.sql.table_exists("velta_smtp_karma").await?);
    assert!(
        t.get_ui_config(super::VELTA_KARMA_SALT_KEY)
            .await?
            .is_none()
    );
    assert!(t.get_ui_config(super::VELTA_KARMA_KEY).await?.is_none());

    // A second relay that is paused leaves one relay to send: still nothing.
    transport::add_pseudo_transport(t, "bar@example.net").await?;
    crate::transport::velta_set_transport_enabled(t, "bar@example.net", false).await?;
    super::velta_karma_note(t, id_foo, super::VELTA_KARMA_OK).await?;
    assert!(!t.sql.table_exists("velta_smtp_karma").await?);

    // Two live relays: the first note makes the table, the salt and the score.
    crate::transport::velta_set_transport_enabled(t, "bar@example.net", true).await?;
    super::velta_karma_note(t, id_foo, super::VELTA_KARMA_OK).await?;
    assert!(t.sql.table_exists("velta_smtp_karma").await?);
    assert_eq!(
        t.get_ui_config(super::VELTA_KARMA_SALT_KEY)
            .await?
            .map(|salt| salt.len()),
        Some(64)
    );
    assert!(
        t.get_ui_config(super::VELTA_KARMA_KEY)
            .await?
            .unwrap_or_default()
            .contains("foo@example.net")
    );

    // A name that does not resolve weighs like a timeout. A plain drop
    // still weighs nothing.
    let dns = anyhow::anyhow!(
        "SMTP connection failure: Could not find DNS resolutions for relay.example:465. \
         Check server hostname and your network"
    );
    assert_eq!(
        super::velta_karma_weight_connect(&dns),
        Some(super::VELTA_KARMA_MED)
    );
    let reset = anyhow::Error::from(std::io::Error::new(
        std::io::ErrorKind::ConnectionReset,
        "reset",
    ));
    assert_eq!(super::velta_karma_weight_connect(&reset), None);
    Ok(())
}

/// #896: a connect miss is stored only when the network is proved up.
/// A sample that has aged inside the window fades toward neutral, and
/// reset drops the table and the salt.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_karma_outage_decay_and_reset() -> Result<()> {
    let mut tcm = TestContextManager::new();
    let t = &tcm.unconfigured().await;
    transport::add_pseudo_transport(t, "foo@example.net").await?;
    transport::add_pseudo_transport(t, "bar@example.net").await?;
    let id_foo: u32 = t
        .sql
        .query_row(
            "SELECT id FROM transports WHERE addr=?",
            ("foo@example.net",),
            |row| row.get(0),
        )
        .await?;
    let id_bar: u32 = t
        .sql
        .query_row(
            "SELECT id FROM transports WHERE addr=?",
            ("bar@example.net",),
            |row| row.get(0),
        )
        .await?;
    super::velta_karma_flush_connect(t, &[(id_bar, super::VELTA_KARMA_HEAVY)], false).await;
    assert!(!t.sql.table_exists("velta_smtp_karma").await?);

    super::velta_karma_flush_connect(t, &[(id_bar, super::VELTA_KARMA_HEAVY)], true).await;
    assert_eq!(
        t.sql
            .count("SELECT COUNT(*) FROM velta_smtp_karma", ())
            .await?,
        1
    );
    assert!(super::velta_karma_gap_holds(10, true));
    assert!(!super::velta_karma_gap_holds(
        super::VELTA_KARMA_MARGIN,
        true
    ));
    assert!(!super::velta_karma_gap_holds(10, false));

    let now = crate::tools::time();
    for _ in 0..usize::try_from(super::VELTA_KARMA_MIN_SAMPLES)? {
        super::velta_karma_note(t, id_bar, super::VELTA_KARMA_HEAVY).await?;
    }
    t.sql
        .execute(
            "UPDATE velta_smtp_karma SET at=?1 WHERE transport_id=?2",
            (now - super::VELTA_KARMA_WINDOW_SECS + 5, id_bar),
        )
        .await?;
    let ids = |v: Vec<(u32, crate::transport::ConfiguredLoginParam)>| {
        v.into_iter().map(|(id, _)| id).collect::<Vec<_>>()
    };
    // Aged samples no longer outrank the untouched relay.
    super::record_success(t, id_bar).await?;
    assert_eq!(
        ids(super::upstream_sorted_transports(t).await?),
        [id_bar, id_foo]
    );

    super::velta_karma_reset(t).await?;
    assert!(!t.sql.table_exists("velta_smtp_karma").await?);
    assert!(
        t.get_ui_config(super::VELTA_KARMA_SALT_KEY)
            .await?
            .is_none()
    );
    assert!(t.get_ui_config(super::VELTA_KARMA_KEY).await?.is_none());
    let _ = id_foo;
    Ok(())
}

/// Velta #896: the reject clock. The send path maps the reply code to a
/// class; each class records its kind on the row, an ambiguous drop keeps
/// `dup_possible` while it may have delivered, and the 45-minute budget
/// from the first reject deletes the row and fails the message.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_reject_clock_classification() -> Result<()> {
    // The mapping `send_msg_to_smtp` applies to the reply code.
    assert_eq!(super::velta_reject_class(Some(500)), ("5xx", false));
    assert_eq!(super::velta_reject_class(Some(554)), ("5xx", false));
    assert_eq!(super::velta_reject_class(Some(400)), ("4xx", false));
    assert_eq!(super::velta_reject_class(Some(451)), ("4xx", false));
    assert_eq!(super::velta_reject_class(None), ("ambiguous", true));

    let mut tcm = TestContextManager::new();
    let alice = &tcm.alice().await;
    let bob = &tcm.bob().await;
    let chat_id = alice.create_chat_id(bob).await;
    let mut msg = crate::message::Message::new_text("hi".to_string());
    assert!(
        crate::chat::send_msg_sync(alice, chat_id, &mut msg)
            .await
            .is_err()
    );
    alice
        .assert_warn("No SMTP connection candidates provided")
        .await;
    let queued = "SELECT COUNT(*) FROM smtp2 WHERE msg_id=?";
    let rowid: i64 = alice
        .sql
        .query_row("SELECT id FROM smtp2 WHERE msg_id=?", (msg.id,), |row| {
            row.get(0)
        })
        .await?;
    async fn fails(t: &TestContext, rowid: i64) -> usize {
        t.sql
            .count("SELECT reject_failures FROM smtp2 WHERE id=?", (rowid,))
            .await
            .unwrap()
    }
    async fn kind(t: &TestContext, rowid: i64) -> String {
        t.sql
            .query_row(
                "SELECT last_error_kind FROM smtp2 WHERE id=?",
                (rowid,),
                |row| row.get(0),
            )
            .await
            .unwrap()
    }
    async fn dup(t: &TestContext, rowid: i64) -> usize {
        t.sql
            .count("SELECT dup_possible FROM smtp2 WHERE id=?", (rowid,))
            .await
            .unwrap()
    }

    // A named 4xx: the failure counts, the wake is pushed past the backoff,
    // and a duplicate is ruled out.
    super::velta_note_reject(alice, rowid, msg.id, "4xx", false).await?;
    assert_eq!(fails(alice, rowid).await, 1);
    assert_eq!(kind(alice, rowid).await, "4xx");
    assert_eq!(dup(alice, rowid).await, 0);
    let next: i64 = alice
        .sql
        .query_row(
            "SELECT next_attempt_at FROM smtp2 WHERE id=?",
            (rowid,),
            |row| row.get(0),
        )
        .await?;
    assert!(next > crate::tools::time());
    assert!(
        super::velta_due_smtp_ids(alice, crate::tools::time())
            .await?
            .is_empty()
    );
    alice
        .sql
        .execute(
            "UPDATE smtp2 SET next_attempt_at=? WHERE id=?",
            (crate::tools::time() - 1, rowid),
        )
        .await?;
    assert_eq!(
        super::velta_due_smtp_ids(alice, crate::tools::time()).await?,
        [rowid]
    );

    // 5xx: its own kind on the same clock.
    super::velta_note_reject(alice, rowid, msg.id, "5xx", false).await?;
    assert_eq!(fails(alice, rowid).await, 2);
    assert_eq!(kind(alice, rowid).await, "5xx");
    assert_eq!(dup(alice, rowid).await, 0);

    // Ambiguous: the connection dropped without a reply, so the send may
    // have gone through. The guard is set and retained while no named
    // reply comes in.
    super::velta_note_reject(alice, rowid, msg.id, "ambiguous", true).await?;
    assert_eq!(fails(alice, rowid).await, 3);
    assert_eq!(kind(alice, rowid).await, "ambiguous");
    assert_eq!(dup(alice, rowid).await, 1);
    super::velta_note_reject(alice, rowid, msg.id, "ambiguous", true).await?;
    assert_eq!(fails(alice, rowid).await, 4);
    assert_eq!(dup(alice, rowid).await, 1);

    // A named reply clears the guard again. The row is still queued and
    // the message still pending.
    super::velta_note_reject(alice, rowid, msg.id, "4xx", false).await?;
    assert_eq!(fails(alice, rowid).await, 5);
    assert_eq!(dup(alice, rowid).await, 0);
    assert!(alice.sql.exists(queued, (msg.id,)).await?);
    let msg = crate::message::Message::load_from_db(alice, msg.id).await?;
    assert_eq!(msg.state, crate::message::MessageState::OutPending);

    // Budget spent from the first reject: the row goes, the message fails
    // with the fallback text, and a bind goes with it.
    let mut msg = crate::message::Message::load_from_db(alice, msg.id).await?;
    msg.param
        .set(crate::param::Param::VeltaSmtpBind, "bar@example.net");
    msg.update_param(alice).await?;
    let started = crate::tools::time() - super::VELTA_RETRY_BUDGET_SECS - 5;
    alice
        .sql
        .execute(
            "UPDATE smtp2 SET first_queued_at=? WHERE id=?",
            (started, rowid),
        )
        .await?;
    super::velta_note_reject(alice, rowid, msg.id, "5xx", false).await?;
    assert!(!alice.sql.exists(queued, (msg.id,)).await?);
    let msg = crate::message::Message::load_from_db(alice, msg.id).await?;
    assert_eq!(msg.state, crate::message::MessageState::OutFailed);
    assert_eq!(
        msg.error.as_deref(),
        Some("Number of retries exceeded the limit.")
    );
    assert!(msg.velta_smtp_bind().is_none());
    alice
        .assert_warn(&format!(
            "{} failed: Number of retries exceeded the limit.",
            msg.id
        ))
        .await;
    Ok(())
}

/// Velta #896: the retry clock doubles from 15 s to the 600 s cap. An
/// attempt out of range collapses to the first retry.
#[test]
fn test_velta_backoff_secs_progression() {
    assert_eq!(super::velta_backoff_secs(1), 15);
    assert_eq!(super::velta_backoff_secs(2), 30);
    assert_eq!(super::velta_backoff_secs(3), 60);
    assert_eq!(super::velta_backoff_secs(4), 120);
    assert_eq!(super::velta_backoff_secs(5), 240);
    assert_eq!(super::velta_backoff_secs(6), 480);
    assert_eq!(super::velta_backoff_secs(7), 600);
    assert_eq!(super::velta_backoff_secs(8), 600);
    assert_eq!(super::velta_backoff_secs(100), 600);
    assert_eq!(super::velta_backoff_secs(u32::MAX as i64 + 2), 15);
    assert_eq!(super::velta_backoff_secs(i64::MAX), 15);
    assert_eq!(super::velta_backoff_secs(0), 15);
    assert_eq!(super::velta_backoff_secs(-7), 15);
}

/// Velta #896: `connect_configured` does not dial a relay whose cooldown
/// runs. A bound row dials nothing cooled, so its budget is not spent on
/// the wait; an unbound send keeps a cooled relay only when no other
/// candidate remains; strict pin is never skipped.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_connect_skips_cooled_relays() -> Result<()> {
    let mut tcm = TestContextManager::new();
    let t = &tcm.unconfigured().await;
    transport::add_pseudo_transport(t, "foo@example.net").await?;
    transport::add_pseudo_transport(t, "bar@example.net").await?;
    transport::add_pseudo_transport(t, "baz@example.net").await?;
    let transports = super::sorted_transports(t).await?;
    let [(id_foo, _), (id_bar, _), (id_baz, _)] = transports[..] else {
        panic!("Unexpected number of transports");
    };

    // Pseudo transports never connect: each dialed relay leaves a warning
    // and a miss behind.
    async fn dialed(t: &TestContext) -> usize {
        let mut smtp = super::Smtp::new();
        let _ = smtp.connect_configured(t).await;
        smtp.velta_connect_attempts as usize
    }
    async fn dial_and_consume(t: &TestContext, expected: usize) {
        assert_eq!(dialed(t).await, expected);
        for _ in 0..expected {
            t.assert_warn("Failed to connect to SMTP transport").await;
        }
    }

    dial_and_consume(t, 3).await;
    super::velta_karma_cool(t, id_foo).await?;
    dial_and_consume(t, 2).await;
    super::velta_karma_cool(t, id_bar).await?;
    dial_and_consume(t, 1).await;
    // Everything cooled: skipping all would strand the send, so nothing
    // is dropped.
    super::velta_karma_cool(t, id_baz).await?;
    dial_and_consume(t, 3).await;

    // Strict pin dials its cooled relay regardless.
    t.set_ui_config(super::VELTA_SEND_TRANSPORT_KEY, Some("foo@example.net"))
        .await?;
    t.set_ui_config(super::VELTA_SEND_STRICT_KEY, Some("1"))
        .await?;
    dial_and_consume(t, 1).await;
    t.set_ui_config(super::VELTA_SEND_STRICT_KEY, None).await?;
    t.set_ui_config(super::VELTA_SEND_TRANSPORT_KEY, None)
        .await?;

    // A bound row dials nothing cooled.
    let mut smtp = super::Smtp::new();
    smtp.velta_only = Some("bar@example.net".to_string());
    let _ = smtp.connect_configured(t).await;
    assert_eq!(smtp.velta_connect_attempts, 0);
    Ok(())
}

/// Velta #896: the dwell. While it runs, the relay the sort settled on is
/// restored to the front unless the challenger is ahead by more than the
/// margin; a spent dwell and a hard gap leave the scores in charge.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_karma_stick_restores_dwell() -> Result<()> {
    let mut tcm = TestContextManager::new();
    let t = &tcm.unconfigured().await;
    transport::add_pseudo_transport(t, "foo@example.net").await?;
    transport::add_pseudo_transport(t, "bar@example.net").await?;
    let transports = super::sorted_transports(t).await?;
    let [(id_foo, _), (id_bar, _)] = transports[..] else {
        panic!("Unexpected number of transports");
    };
    let ids = |v: Vec<(u32, crate::transport::ConfiguredLoginParam)>| {
        v.into_iter().map(|(id, _)| id).collect::<Vec<_>>()
    };

    // Equal fresh scores tie, so upstream's order (foo first) stands and
    // the sort starts a dwell on its leader. bar notes first so foo's
    // sample is the newest and the tie is stable.
    for _ in 0..super::VELTA_KARMA_MIN_SAMPLES {
        super::velta_karma_note(t, id_bar, super::VELTA_KARMA_OK).await?;
        super::velta_karma_note(t, id_foo, super::VELTA_KARMA_OK).await?;
    }
    assert_eq!(
        ids(super::upstream_sorted_transports(t).await?),
        [id_foo, id_bar]
    );

    // bar led before the restart: while its dwell runs and foo is not
    // ahead by the margin, the sort puts bar back first.
    let now = crate::tools::time();
    t.set_ui_config(
        super::VELTA_KARMA_STICK_KEY,
        Some(&format!("{id_bar}:{}", now + super::VELTA_KARMA_DWELL_SECS)),
    )
    .await?;
    assert_eq!(
        ids(super::upstream_sorted_transports(t).await?),
        [id_bar, id_foo]
    );

    // A spent dwell restores nothing.
    let now = crate::tools::time();
    t.set_ui_config(
        super::VELTA_KARMA_STICK_KEY,
        Some(&format!("{id_bar}:{}", now - 1)),
    )
    .await?;
    assert_eq!(
        ids(super::upstream_sorted_transports(t).await?),
        [id_foo, id_bar]
    );

    // A hard gap switches during the dwell.
    let now = crate::tools::time();
    t.set_ui_config(
        super::VELTA_KARMA_STICK_KEY,
        Some(&format!("{id_bar}:{}", now + super::VELTA_KARMA_DWELL_SECS)),
    )
    .await?;
    t.sql
        .execute(
            "UPDATE velta_smtp_karma SET at=?1 WHERE transport_id=?2",
            (now - super::VELTA_KARMA_WINDOW_SECS / 2, id_bar),
        )
        .await?;
    assert_eq!(
        ids(super::upstream_sorted_transports(t).await?),
        [id_foo, id_bar]
    );
    Ok(())
}

/// Points the only transport of `t` at plaintext servers on localhost.
async fn velta_use_local_servers(t: &TestContext, imap_port: u16, smtp_port: u16) -> Result<()> {
    let server = |port: u16| {
        format!(
            r#"[{{"connection":{{"host":"127.0.0.1","port":{port},"security":"Plain"}},"user":"u"}}]"#
        )
    };
    t.sql
        .execute(
            "UPDATE transports SET configured_param=\
             json_set(configured_param, '$.imap', json(?1), '$.smtp', json(?2))",
            (server(imap_port), server(smtp_port)),
        )
        .await?;
    Ok(())
}

/// Minimal SMTP server that accepts everything. Returns the port and the
/// number of messages it took.
async fn velta_smtp_server() -> Result<(u16, std::sync::Arc<std::sync::atomic::AtomicUsize>)> {
    use tokio::io::{AsyncBufReadExt as _, AsyncWriteExt as _};

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let port = listener.local_addr()?.port();
    let taken = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let counter = taken.clone();
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let counter = counter.clone();
            tokio::spawn(async move {
                let mut stream = tokio::io::BufStream::new(stream);
                let mut reply = "220 ready\r\n";
                let mut in_data = false;
                loop {
                    if stream.write_all(reply.as_bytes()).await.is_err()
                        || stream.flush().await.is_err()
                    {
                        return;
                    }
                    let mut line = String::new();
                    if !matches!(stream.read_line(&mut line).await, Ok(n) if n > 0) {
                        return;
                    }
                    reply = if in_data {
                        if line != ".\r\n" {
                            ""
                        } else {
                            in_data = false;
                            counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                            "250 OK\r\n"
                        }
                    } else if line.starts_with("EHLO") {
                        "250-localhost\r\n250 AUTH PLAIN\r\n"
                    } else if line.starts_with("AUTH") {
                        "235 OK\r\n"
                    } else if line.starts_with("DATA") {
                        in_data = true;
                        "354 go\r\n"
                    } else {
                        "250 OK\r\n"
                    };
                }
            });
        }
    });
    Ok((port, taken))
}

/// Velta #898: a pass that is skipped because every IMAP connection is in
/// error must come back while something is queued. `Ok` puts the SMTP loop
/// to sleep without a timer.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_known_offline_defers_queued_mail() -> Result<()> {
    let mut tcm = TestContextManager::new();
    let alice = &tcm.alice().await;
    let bob = &tcm.bob().await;
    let chat_id = alice.create_chat_id(bob).await;
    let store = crate::scheduler::ConnectivityStore::default();
    store.set_err(alice, "down".to_string());
    *alice.connectivities.lock() = vec![store];
    assert!(alice.velta_known_offline());

    // Nothing is queued: nothing to come back for.
    let mut smtp = super::Smtp::new();
    super::send_smtp_messages(alice, &mut smtp).await?;

    let deferred = |res: Result<()>| {
        res.err()
            .and_then(|err| err.downcast_ref::<super::VeltaDeferred>().map(|w| w.0))
    };
    // Each of the queues on its own keeps the timer.
    for insert in [
        "INSERT INTO smtp_mdns (msg_id, from_id, rfc724_mid) VALUES (1, 1, 'a@b')",
        "INSERT INTO multi_device_sync (item) VALUES ('x')",
        "INSERT INTO smtp_status_updates (msg_id, first_serial, last_serial, descr) \
         SELECT id, 1, 1, '' FROM msgs LIMIT 1",
    ] {
        assert_eq!(alice.sql.execute(insert, ()).await?, 1, "{insert}");
        assert_eq!(
            deferred(super::send_smtp_messages(alice, &mut smtp).await),
            Some(30),
            "{insert}"
        );
        for table in ["smtp_mdns", "multi_device_sync", "smtp_status_updates"] {
            alice
                .sql
                .execute(&format!("DELETE FROM {table}"), ())
                .await?;
        }
    }

    let mut msg = crate::message::Message::new_text("hi".to_string());
    crate::chat::send_msg(alice, chat_id, &mut msg).await?;
    assert_eq!(
        deferred(super::send_smtp_messages(alice, &mut smtp).await),
        Some(30)
    );
    // Nothing was dialed, and the message is still queued.
    assert_eq!(smtp.velta_connect_attempts, 0);
    assert!(super::msg_has_pending_smtp_job(alice, msg.id).await?);
    Ok(())
}

/// Velta #898: a message queued while every IMAP connection is in error is
/// sent as soon as IMAP is back, without `maybe_network` and before the
/// 30 s timer.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_imap_reconnect_wakes_smtp() -> Result<()> {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::Duration;
    use tokio::io::{AsyncBufReadExt as _, AsyncWriteExt as _};

    let mut tcm = TestContextManager::new();
    let alice = &tcm.alice().await;
    let bob = &tcm.bob().await;
    let chat_id = alice.create_chat_id(bob).await;

    // While down, the IMAP server drops connections before the greeting.
    // While up, it accepts the login and then stays silent.
    let imap_up = std::sync::Arc::new(AtomicBool::new(false));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let imap_port = listener.local_addr()?.port();
    let up = imap_up.clone();
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            if !up.load(Ordering::SeqCst) {
                continue;
            }
            tokio::spawn(async move {
                let mut stream = tokio::io::BufStream::new(stream);
                stream.write_all(b"* OK ready\r\n").await.ok();
                stream.flush().await.ok();
                let mut line = String::new();
                while matches!(stream.read_line(&mut line).await, Ok(n) if n > 0) {
                    if let Some((tag, _)) = line.split_once(" LOGIN ") {
                        let ok = format!("{tag} OK [CAPABILITY IMAP4rev1] done\r\n");
                        stream.write_all(ok.as_bytes()).await.ok();
                        stream.flush().await.ok();
                    }
                    line.clear();
                }
            });
        }
    });
    let (smtp_port, taken) = velta_smtp_server().await?;
    velta_use_local_servers(alice, imap_port, smtp_port).await?;

    alice.start_io().await;
    tokio::time::timeout(Duration::from_secs(10), async {
        while !alice.velta_known_offline() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await?;

    let mut msg = crate::message::Message::new_text("hi".to_string());
    crate::chat::send_msg(alice, chat_id, &mut msg).await?;
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(taken.load(Ordering::SeqCst), 0);

    // Only IMAP is told to skip its own reconnect delay.
    imap_up.store(true, Ordering::SeqCst);
    alice.scheduler.interrupt_inbox().await;
    let sent = tokio::time::timeout(Duration::from_secs(15), async {
        while taken.load(Ordering::SeqCst) == 0 {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await;
    alice.stop_io().await;
    assert!(sent.is_ok(), "SMTP was not woken by the IMAP reconnect");
    alice.assert_warns_or_errors(&["IMAP"]).await;
    Ok(())
}

/// Velta #898: a row that fails locally after the connect (here it does not
/// load) moves its own counter and backs off. The rows behind it are sent,
/// and the message fails once the time budget is spent.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_local_failure_does_not_block_the_queue() -> Result<()> {
    use std::sync::atomic::Ordering;

    let mut tcm = TestContextManager::new();
    let alice = &tcm.alice().await;
    let bob = &tcm.bob().await;
    let chat_id = alice.create_chat_id(bob).await;
    let (smtp_port, taken) = velta_smtp_server().await?;
    velta_use_local_servers(alice, 1, smtp_port).await?;

    let mut bad = crate::message::Message::new_text("bad".to_string());
    crate::chat::send_msg(alice, chat_id, &mut bad).await?;
    let mut good = crate::message::Message::new_text("good".to_string());
    crate::chat::send_msg(alice, chat_id, &mut good).await?;
    // `load_queued_mail` refuses an unencrypted row with a shared secret.
    alice
        .sql
        .execute(
            "UPDATE smtp2 SET is_encrypted=0, shared_secret='x' WHERE msg_id=?",
            (bad.id,),
        )
        .await?;

    let mut smtp = super::Smtp::new();
    let wait = super::send_smtp_messages(alice, &mut smtp)
        .await
        .unwrap_err();
    assert!(wait.is::<super::VeltaDeferred>(), "{wait:#}");
    alice.assert_warn("Invalid encryption in smtp2 row").await;
    assert_eq!(taken.load(Ordering::SeqCst), 1);
    let good = crate::message::Message::load_from_db(alice, good.id).await?;
    assert_eq!(good.state, crate::message::MessageState::OutDelivered);

    // The bad row waits for its own backoff and is still pending.
    let (fails, kind): (i64, String) = alice
        .sql
        .query_row(
            "SELECT reject_failures, last_error_kind FROM smtp2 WHERE msg_id=?",
            (bad.id,),
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .await?;
    assert_eq!((fails, kind.as_str()), (1, "local"));
    assert!(
        super::velta_due_smtp_ids(alice, crate::tools::time())
            .await?
            .is_empty()
    );
    let bad = crate::message::Message::load_from_db(alice, bad.id).await?;
    assert_eq!(bad.state, crate::message::MessageState::OutPending);

    // Budget spent: the row goes and the message fails.
    alice
        .sql
        .execute(
            "UPDATE smtp2 SET next_attempt_at=0, first_queued_at=? WHERE msg_id=?",
            (
                crate::tools::time() - super::VELTA_RETRY_BUDGET_SECS - 5,
                bad.id,
            ),
        )
        .await?;
    super::send_smtp_messages(alice, &mut smtp).await?;
    alice.assert_warn("Invalid encryption in smtp2 row").await;
    alice
        .assert_warn("Number of retries exceeded the limit.")
        .await;
    assert!(!super::msg_has_pending_smtp_job(alice, bad.id).await?);
    let bad = crate::message::Message::load_from_db(alice, bad.id).await?;
    assert_eq!(bad.state, crate::message::MessageState::OutFailed);
    Ok(())
}

/// Velta #898: the retry columns of `smtp2` are added together. A database
/// where an earlier version was stopped after any of the six gets the rest.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_retry_cols_complete_a_partial_upgrade() -> Result<()> {
    let cols = [
        "connect_failures_bound INTEGER NOT NULL DEFAULT 0",
        "reject_failures INTEGER NOT NULL DEFAULT 0",
        "first_queued_at INTEGER NOT NULL DEFAULT 0",
        "next_attempt_at INTEGER NOT NULL DEFAULT 0",
        "last_error_kind TEXT NOT NULL DEFAULT ''",
        "dup_possible INTEGER NOT NULL DEFAULT 0",
    ];
    let t = &TestContext::new_alice().await;
    for done in 0..=cols.len() {
        for col in &cols[..done] {
            t.sql
                .execute(&format!("ALTER TABLE smtp2 ADD COLUMN {col}"), ())
                .await?;
        }
        // The SMTP loop and a retry from the UI may get here together.
        let (a, b) = tokio::join!(
            super::velta_due_smtp_ids(t, 0),
            super::velta_due_smtp_ids(t, 0)
        );
        assert!(a.is_ok(), "{done} columns present: {a:?}");
        assert!(b.is_ok(), "{done} columns present: {b:?}");
        for col in cols {
            let name = col.split(' ').next().unwrap();
            assert!(
                t.sql.col_exists("smtp2", name).await?,
                "{done} columns present: no {name}"
            );
            t.sql
                .execute(&format!("ALTER TABLE smtp2 DROP COLUMN {name}"), ())
                .await?;
        }
    }
    Ok(())
}

/// Velta #898: SMTP is down while IMAP is up. One pass dials each relay once,
/// however many rows wait, and the pause grows with the outage up to a cap.
/// A bound row still gets its own attempt.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_smtp_outage_dials_once_per_pass() -> Result<()> {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Duration;

    let mut tcm = TestContextManager::new();
    let alice = &tcm.alice().await;
    let bob = &tcm.bob().await;
    let chat_id = alice.create_chat_id(bob).await;
    transport::add_pseudo_transport(alice, "bar@example.net").await?;

    // The SMTP server drops connections before the greeting.
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let down_port = listener.local_addr()?.port();
    let dials = std::sync::Arc::new(AtomicUsize::new(0));
    let counter = dials.clone();
    tokio::spawn(async move {
        while listener.accept().await.is_ok() {
            counter.fetch_add(1, Ordering::SeqCst);
        }
    });
    velta_use_local_servers(alice, 1, down_port).await?;
    let store = crate::scheduler::ConnectivityStore::default();
    store.set_idle(alice);
    *alice.connectivities.lock() = vec![store];

    for text in ["one", "two", "three"] {
        let mut msg = crate::message::Message::new_text(text.to_string());
        crate::chat::send_msg(alice, chat_id, &mut msg).await?;
    }
    let mdn = "INSERT INTO smtp_mdns (msg_id, from_id, rfc724_mid) VALUES (1, 1, 'a@b')";
    alice.sql.execute(mdn, ()).await?;

    let mut smtp = super::Smtp::new();
    let wait = async |smtp: &mut super::Smtp| {
        let err = super::send_smtp_messages(alice, smtp).await.unwrap_err();
        err.downcast_ref::<super::VeltaDeferred>().map(|w| w.0)
    };
    // Two relays, one dial each. The read receipt does not dial again.
    let first = wait(&mut smtp).await;
    assert_eq!(dials.swap(0, Ordering::SeqCst), 2);
    assert_eq!(first, Some(30));

    // Woken early: the pause does not grow by the number of passes.
    assert_eq!(wait(&mut smtp).await, Some(30));
    crate::tools::SystemTime::shift(Duration::from_secs(100));
    assert!(matches!(wait(&mut smtp).await, Some(100..130)));
    crate::tools::SystemTime::shift(Duration::from_secs(3600));
    assert_eq!(wait(&mut smtp).await, Some(600));
    assert_eq!(dials.swap(0, Ordering::SeqCst), 6);

    // A bound row behind them has its own counter, and its backoff is the
    // earlier wake.
    let mut bound = crate::message::Message::new_text("bound".to_string());
    crate::chat::send_msg(alice, chat_id, &mut bound).await?;
    bound
        .param
        .set(crate::param::Param::VeltaSmtpBind, "bar@example.net");
    bound.update_param(alice).await?;
    assert!(matches!(wait(&mut smtp).await, Some(1..30)));
    assert_eq!(dials.swap(0, Ordering::SeqCst), 3);
    let fails = "SELECT connect_failures_bound FROM smtp2 WHERE msg_id=?";
    assert_eq!(alice.sql.count(fails, (bound.id,)).await?, 1);

    // SMTP is back: everything goes out in one pass.
    alice.sql.execute("DELETE FROM smtp_mdns", ()).await?;
    crate::tools::SystemTime::shift(Duration::from_secs(60));
    let (smtp_port, taken) = velta_smtp_server().await?;
    velta_use_local_servers(alice, 1, smtp_port).await?;
    super::send_smtp_messages(alice, &mut smtp).await?;
    assert_eq!(taken.load(Ordering::SeqCst), 4);

    // The next outage starts from the short pause.
    smtp.disconnect();
    velta_use_local_servers(alice, 1, down_port).await?;
    let mut msg = crate::message::Message::new_text("next".to_string());
    crate::chat::send_msg(alice, chat_id, &mut msg).await?;
    assert_eq!(wait(&mut smtp).await, Some(30));
    alice.assert_warns_or_errors(&["SMTP"]).await;
    Ok(())
}

async fn sorted_transport_ids(t: &TestContext) -> Result<Vec<u32>> {
    let transports = super::sorted_transports(t).await?;
    Ok(transports
        .into_iter()
        .map(|(transport_id, _transport)| transport_id)
        .collect())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_smtp_candidates() -> Result<()> {
    let mut tcm = TestContextManager::new();
    let t = &tcm.unconfigured().await;

    transport::add_pseudo_transport(t, "foo@example.net").await?;
    transport::add_pseudo_transport(t, "bar@example.net").await?;
    transport::add_pseudo_transport(t, "baz@example.net").await?;

    // By default first added transport is used first.
    assert_eq!(
        sorted_transport_addrs(t).await?,
        "foo@example.net bar@example.net baz@example.net"
    );
    assert_eq!(sorted_transport_ids(t).await?, [1, 2, 3]);

    super::record_success(t, 3).await?;
    assert_eq!(sorted_transport_ids(t).await?, [3, 1, 2]);

    super::record_success(t, 2).await?;
    assert_eq!(sorted_transport_ids(t).await?, [2, 3, 1]);

    super::record_success(t, 3).await?;
    assert_eq!(sorted_transport_ids(t).await?, [3, 2, 1]);

    super::record_failure(t, 3).await?;
    assert_eq!(sorted_transport_ids(t).await?, [2, 1, 3]);

    // New transport is added before all failing transports.
    transport::add_pseudo_transport(t, "qux@example.net").await?;
    assert_eq!(
        sorted_transport_addrs(t).await?,
        "bar@example.net foo@example.net qux@example.net baz@example.net"
    );
    assert_eq!(sorted_transport_ids(t).await?, [2, 1, 4, 3]);

    super::record_success(t, 4).await?;
    assert_eq!(sorted_transport_ids(t).await?, [4, 2, 1, 3]);

    super::record_failure(t, 4).await?;
    assert_eq!(sorted_transport_ids(t).await?, [2, 1, 3, 4]);
    super::record_failure(t, 3).await?;
    assert_eq!(sorted_transport_ids(t).await?, [2, 1, 4, 3]);
    super::record_failure(t, 2).await?;
    assert_eq!(sorted_transport_ids(t).await?, [1, 4, 3, 2]);

    Ok(())
}

/// Velta #1122: errno-101 class connect errors weigh by io::ErrorKind.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_karma_weight_network_unreachable() -> Result<()> {
    for kind in [
        std::io::ErrorKind::NetworkUnreachable,
        std::io::ErrorKind::HostUnreachable,
    ] {
        let err = anyhow::Error::from(std::io::Error::new(kind, "os error 101"));
        assert_eq!(
            super::velta_karma_weight_connect(&err),
            Some(super::VELTA_KARMA_MED),
            "{kind:?} must weigh like a timeout"
        );
    }
    Ok(())
}

/// Velta #1122: other-relay retry skips cooled relays with fallback, and a
/// cooled relay stays in velta_send_candidates so bound rows never fail early.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_other_relay_skips_cooled() -> Result<()> {
    let mut tcm = TestContextManager::new();
    let t = &tcm.unconfigured().await;
    transport::add_pseudo_transport(t, "foo@example.net").await?;
    transport::add_pseudo_transport(t, "bar@example.net").await?;
    transport::add_pseudo_transport(t, "baz@example.net").await?;

    let cands = super::velta_send_candidates(t).await?;
    let id_of = |addr: &str| {
        cands
            .iter()
            .find(|(_, lp)| lp.addr == addr)
            .map(|(id, _)| *id)
            .unwrap()
    };
    assert_eq!(
        super::velta_other_relay(t, Some("foo@example.net")).await?,
        "bar@example.net"
    );

    super::velta_karma_cool(t, id_of("bar@example.net")).await?;
    assert_eq!(
        super::velta_other_relay(t, Some("foo@example.net")).await?,
        "baz@example.net"
    );
    assert_eq!(
        super::velta_other_relay(t, None).await?,
        "baz@example.net",
        "None skips first candidate foo, then cooled bar is skipped"
    );
    assert!(
        super::velta_send_candidates(t)
            .await?
            .iter()
            .any(|(_, lp)| lp.addr == "bar@example.net"),
        "cooled relay stays in velta_send_candidates for bound availability"
    );

    super::velta_karma_cool(t, id_of("baz@example.net")).await?;
    assert_eq!(
        super::velta_other_relay(t, Some("foo@example.net")).await?,
        "bar@example.net",
        "when every remaining candidate is cooled, fall back to non-empty list"
    );
    Ok(())
}

/// Velta #1122: backoff expiry never drops a healthy live bound connection.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_reconnect_for_pin_keeps_live_bound() -> Result<()> {
    let now = crate::tools::Time::now();
    let long_ago = now - super::VELTA_PIN_BACKOFF - std::time::Duration::from_secs(1);
    let mut failed = std::collections::BTreeMap::new();

    assert!(super::velta_reconnect_for_pin(2, 1, &failed));
    assert!(!super::velta_reconnect_for_pin(2, 2, &failed));

    failed.insert(2, now);
    assert!(!super::velta_reconnect_for_pin(2, 1, &failed));

    failed.insert(2, long_ago);
    assert!(!super::velta_reconnect_for_pin(2, 1, &failed));
    Ok(())
}

// Velta #1164: a relay-class rejection makes the send fail over to the next
// relay inside the same wake. The resent message must be rendered for that
// relay: its From and Autocrypt headers, outer and protected, while the
// Message-ID stays the one rendered for the first relay.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_failover_rerenders_from_for_next_relay() -> Result<()> {
    use std::sync::{Arc, Mutex};
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    /// Minimal plaintext SMTP server. Records each received message with its
    /// MAIL FROM. When rejecting, answers the end of DATA with 550 5.7.1.
    async fn fake_relay(reject: bool) -> Result<(u16, Arc<Mutex<Vec<(String, String)>>>)> {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let port = listener.local_addr()?.port();
        let received = Arc::new(Mutex::new(Vec::new()));
        let sink = received.clone();
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let sink = sink.clone();
                tokio::spawn(async move {
                    let (read, mut write) = stream.into_split();
                    let mut lines = BufReader::new(read).lines();
                    if write.write_all(b"220 fake ESMTP\r\n").await.is_err() {
                        return;
                    }
                    let mut mail_from = String::new();
                    while let Ok(Some(line)) = lines.next_line().await {
                        let upper = line.to_ascii_uppercase();
                        let reply: &[u8] = if upper.starts_with("EHLO") || upper.starts_with("HELO")
                        {
                            b"250-fake\r\n250 8BITMIME\r\n"
                        } else if upper.starts_with("MAIL FROM") {
                            mail_from = line.clone();
                            b"250 2.1.0 ok\r\n"
                        } else if upper.starts_with("RCPT TO") {
                            b"250 2.1.5 ok\r\n"
                        } else if upper.starts_with("DATA") {
                            if write.write_all(b"354 go\r\n").await.is_err() {
                                return;
                            }
                            let mut data = String::new();
                            while let Ok(Some(l)) = lines.next_line().await {
                                if l == "." {
                                    break;
                                }
                                data.push_str(&l);
                                data.push_str("\r\n");
                            }
                            sink.lock().unwrap().push((mail_from.clone(), data));
                            if reject {
                                b"550 5.7.1 Invalid FROM\r\n"
                            } else {
                                b"250 2.0.0 queued\r\n"
                            }
                        } else if upper.starts_with("QUIT") {
                            let _ = write.write_all(b"221 bye\r\n").await;
                            return;
                        } else {
                            b"250 2.0.0 ok\r\n"
                        };
                        if write.write_all(reply).await.is_err() {
                            return;
                        }
                    }
                });
            }
        });
        Ok((port, received))
    }

    fn header_values(raw: &str, name: &str) -> Vec<String> {
        let (headers, _) = mailparse::parse_headers(raw.as_bytes()).unwrap();
        headers
            .iter()
            .filter(|h| h.get_key().eq_ignore_ascii_case(name))
            .map(|h| h.get_value())
            .collect()
    }

    let mut tcm = TestContextManager::new();
    let alice = &tcm.alice().await;
    let bob = &tcm.bob().await;

    let (port_a, got_a) = fake_relay(true).await?;
    let (port_b, got_b) = fake_relay(false).await?;
    let set_smtp = |port: u16| {
        format!(
            r#"[{{"connection":{{"host":"127.0.0.1","port":{port},"security":"Plain"}},"user":"x"}}]"#
        )
    };
    alice
        .sql
        .execute(
            "UPDATE transports SET configured_param=json_set(configured_param, '$.smtp', json(?)) WHERE addr='alice@example.org'",
            (set_smtp(port_a),),
        )
        .await?;
    transport::add_pseudo_transport(alice, "alice2@example.net").await?;
    alice
        .sql
        .execute(
            "UPDATE transports SET configured_param=json_set(configured_param, '$.smtp', json(?)) WHERE addr='alice2@example.net'",
            (set_smtp(port_b),),
        )
        .await?;
    alice
        .set_ui_config(super::VELTA_SEND_TRANSPORT_KEY, Some("alice@example.org"))
        .await?;

    // Bob knows alice, so alice sends an encrypted message.
    let chat_b = bob.create_chat_id(alice).await;
    let mut hello = crate::message::Message::new_text("hello".to_string());
    bob.send_msg(chat_b, &mut hello).await;
    let chat_a = alice.create_chat_id(bob).await;
    let mut msg = crate::message::Message::new_text("failover".to_string());
    crate::chat::send_msg(alice, chat_a, &mut msg).await?;
    let rowid: i64 = alice
        .sql
        .query_row("SELECT id FROM smtp2 WHERE msg_id=?", (msg.id,), |row| {
            row.get(0)
        })
        .await?;

    let mut smtp = super::Smtp::new();
    let outcome = super::send_msg_to_smtp(alice, &mut smtp, rowid).await?;
    assert!(matches!(outcome, super::SendOutcome::Sent), "{outcome:?}");

    let a = got_a.lock().unwrap().clone();
    let b = got_b.lock().unwrap().clone();
    assert_eq!(a.len(), 1, "first relay gets one attempt");
    assert_eq!(b.len(), 1, "second relay gets the failover resend");
    assert!(a[0].0.contains("alice@example.org"), "{}", a[0].0);
    assert!(b[0].0.contains("alice2@example.net"), "{}", b[0].0);

    let first = &a[0].1;
    let resent = &b[0].1;
    let first_mid = header_values(first, "Message-ID");
    assert_eq!(first_mid.len(), 1);
    assert_eq!(header_values(resent, "Message-ID"), first_mid);
    let outer_from = header_values(resent, "From");
    assert_eq!(outer_from.len(), 1);
    assert!(
        outer_from[0].contains("alice2@example.net"),
        "{outer_from:?}"
    );
    assert!(
        !resent.contains("alice@example.org"),
        "stale From/Autocrypt left:\n{resent}"
    );

    // Protected headers, decrypted by the sender.
    let inner = crate::mimeparser::MimeMessage::from_bytes(alice, resent.as_bytes()).await?;
    use crate::headerdef::HeaderDef;
    let inner_from = inner.get_header(HeaderDef::From_).unwrap_or_default();
    assert!(inner_from.contains("alice2@example.net"), "{inner_from}");
    let autocrypt = inner.get_header(HeaderDef::Autocrypt).unwrap_or_default();
    assert!(autocrypt.contains("alice2@example.net"), "{autocrypt}");
    assert!(!autocrypt.contains("alice@example.org"), "{autocrypt}");
    let inner_mid = inner.get_header(HeaderDef::MessageId).unwrap_or_default();
    assert_eq!(
        inner_mid.trim_matches(['<', '>']),
        first_mid[0].trim_matches(['<', '>'])
    );

    // The recipient can still read it.
    let received = crate::receive_imf::receive_imf(bob, resent.as_bytes(), false).await?;
    assert!(
        received.is_some(),
        "bob could not receive the resent message"
    );
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_strict_pin_paused_uses_no_other_relay() -> Result<()> {
    let t = TestContext::new().await;
    transport::add_pseudo_transport(&t, "foo@example.net").await?;
    transport::add_pseudo_transport(&t, "bar@example.net").await?;
    transport::add_pseudo_transport(&t, "baz@example.net").await?;

    t.set_ui_config(super::VELTA_SEND_TRANSPORT_KEY, Some("Foo@Example.net"))
        .await?;
    t.set_ui_config(super::VELTA_SEND_STRICT_KEY, Some("1"))
        .await?;

    let ids = |v: Vec<(u32, crate::transport::ConfiguredLoginParam)>| {
        v.into_iter().map(|(id, _)| id).collect::<Vec<_>>()
    };
    let active_ids = ids(super::velta_send_candidates(&t).await?);
    assert_eq!(active_ids.len(), 1);

    // Pause the pinned relay: strict pin must not fall over to bar/baz.
    transport::velta_set_transport_enabled(&t, "foo@example.net", false).await?;
    assert!(super::velta_pinned_transport(&t).await?.is_none());
    let paused_cands = super::velta_send_candidates(&t).await?;
    assert!(
        paused_cands.is_empty(),
        "strict pin leaked paused pin into unpinned candidates: {paused_cands:?}"
    );

    let mut smtp = super::Smtp::new();
    assert!(smtp.connect_configured(&t).await.is_err());
    assert_eq!(
        smtp.velta_connect_attempts, 0,
        "strict pin with paused pin dialed other relays"
    );

    // Resume the pinned relay: it is the single candidate again.
    transport::velta_set_transport_enabled(&t, "foo@example.net", true).await?;
    assert_eq!(ids(super::velta_send_candidates(&t).await?), active_ids);

    // A pin naming a removed transport is ignored, so strict is inert without a pin.
    t.set_ui_config(super::VELTA_SEND_TRANSPORT_KEY, Some("gone@example.net"))
        .await?;
    assert_eq!(super::velta_send_candidates(&t).await?.len(), 3);
    t.set_ui_config(super::VELTA_SEND_TRANSPORT_KEY, None)
        .await?;
    assert_eq!(super::velta_send_candidates(&t).await?.len(), 3);
    Ok(())
}
