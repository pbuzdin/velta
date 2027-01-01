use super::*;
use crate::{
    message::Viewtype,
    test_utils::{TestContext, TestContextManager, send_large_file_message},
};

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_set_uid_next_validity() {
    let t = TestContext::new_alice().await;
    assert_eq!(get_uid_next(&t.ctx, 1, "Inbox").await.unwrap(), 0);
    assert_eq!(get_uidvalidity(&t.ctx, 1, "Inbox").await.unwrap(), 0);

    set_uidvalidity(&t.ctx, 1, "Inbox", 7).await.unwrap();
    assert_eq!(get_uidvalidity(&t.ctx, 1, "Inbox").await.unwrap(), 7);
    assert_eq!(get_uid_next(&t.ctx, 1, "Inbox").await.unwrap(), 0);

    // For another transport there is still no UIDVALIDITY set.
    assert_eq!(get_uidvalidity(&t.ctx, 2, "Inbox").await.unwrap(), 0);

    set_uid_next(&t.ctx, 1, "Inbox", 5).await.unwrap();
    set_uidvalidity(&t.ctx, 1, "Inbox", 6).await.unwrap();
    assert_eq!(get_uid_next(&t.ctx, 1, "Inbox").await.unwrap(), 5);
    assert_eq!(get_uidvalidity(&t.ctx, 1, "Inbox").await.unwrap(), 6);

    assert_eq!(get_uid_next(&t.ctx, 2, "Inbox").await.unwrap(), 0);
    assert_eq!(get_uidvalidity(&t.ctx, 2, "Inbox").await.unwrap(), 0);
}

#[test]
fn test_build_sequence_sets() {
    assert_eq!(build_sequence_sets(&[]).unwrap(), vec![]);

    let cases = vec![
        (vec![1], "1"),
        (vec![3291], "3291"),
        (vec![1, 3, 5, 7, 9, 11], "1,3,5,7,9,11"),
        (vec![1, 2, 3], "1:3"),
        (vec![1, 4, 5, 6], "1,4:6"),
        ((1..=500).collect(), "1:500"),
        (vec![3, 4, 8, 9, 10, 11, 39, 50, 2], "3:4,8:11,39,50,2"),
    ];
    for (input, s) in cases {
        assert_eq!(
            build_sequence_sets(&input).unwrap(),
            vec![(input, s.into())]
        );
    }

    let has_number = |(uids, s): &(Vec<u32>, String), number| {
        uids.contains(&number) && s.split(',').any(|n| n.parse::<u32>().unwrap() == number)
    };

    let numbers: Vec<_> = (2..=500).step_by(2).collect();
    let result = build_sequence_sets(&numbers).unwrap();
    for (_, set) in &result {
        assert!(set.len() < 1010);
        assert!(!set.ends_with(','));
        assert!(!set.starts_with(','));
    }
    assert!(result.len() == 1); // these UIDs fit in one set
    for &number in &numbers {
        assert!(result.iter().any(|r| has_number(r, number)));
    }

    let numbers: Vec<_> = (1..=1000).step_by(3).collect();
    let result = build_sequence_sets(&numbers).unwrap();
    for (_, set) in &result {
        assert!(set.len() < 1010);
        assert!(!set.ends_with(','));
        assert!(!set.starts_with(','));
    }
    let (last_uids, last_str) = result.last().unwrap();
    assert_eq!(
        last_uids.get((last_uids.len() - 2)..).unwrap(),
        &[997, 1000]
    );
    assert!(last_str.ends_with("997,1000"));
    assert!(result.len() == 2); // This time we need 2 sets
    for &number in &numbers {
        assert!(result.iter().any(|r| has_number(r, number)));
    }

    let numbers: Vec<_> = (30000000..=30002500).step_by(4).collect();
    let result = build_sequence_sets(&numbers).unwrap();
    for (_, set) in &result {
        assert!(set.len() < 1010);
        assert!(!set.ends_with(','));
        assert!(!set.starts_with(','));
    }
    assert_eq!(result.len(), 6);
    for &number in &numbers {
        assert!(result.iter().any(|r| has_number(r, number)));
    }
}

#[test]
fn test_uid_grouper() {
    // Input: sequence of (rowid: i64, uid: u32, target: String)
    // Output: sequence of (target: String, rowid_set: Vec<i64>, uid_set: String)
    let grouper = UidGrouper::from([(1, 2, "INBOX".to_string())]);
    let res: Vec<(String, Vec<i64>, String)> = grouper.into_iter().collect();
    assert_eq!(res, vec![("INBOX".to_string(), vec![1], "2".to_string())]);

    let grouper = UidGrouper::from([(1, 2, "INBOX".to_string()), (2, 3, "INBOX".to_string())]);
    let res: Vec<(String, Vec<i64>, String)> = grouper.into_iter().collect();
    assert_eq!(
        res,
        vec![("INBOX".to_string(), vec![1, 2], "2:3".to_string())]
    );

    let grouper = UidGrouper::from([
        (1, 2, "INBOX".to_string()),
        (2, 2, "INBOX".to_string()),
        (3, 3, "INBOX".to_string()),
    ]);
    let res: Vec<(String, Vec<i64>, String)> = grouper.into_iter().collect();
    assert_eq!(
        res,
        vec![("INBOX".to_string(), vec![1, 2, 3], "2:3".to_string())]
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_loop_queries_do_not_scan_imap() -> Result<()> {
    let t = TestContext::new_alice().await;
    let mut scans = Vec::new();
    for (name, query) in [
        ("PENDING_DELETIONS", PENDING_DELETIONS),
        ("PENDING_SEEN_FLAGS", PENDING_SEEN_FLAGS),
    ] {
        for step in t.query_plan(query).await? {
            // A step on the `imap` table (not `imap_markseen`) may only look up single rows
            // by rowid or read the partial index of rows pending deletion. With any other index
            // SQLite walks at least every `imap` row of the transport.
            let reads_imap = step.contains(" imap ") || step.ends_with(" imap");
            if reads_imap
                && !step.contains("USING INTEGER PRIMARY KEY (rowid=?)")
                && !step.contains("USING INDEX imap_pending_deletions ")
            {
                scans.push(format!("{name}: {step}"));
            }
        }
    }
    assert!(scans.is_empty(), "{scans:#?}");
    Ok(())
}

async fn imap_row_count(t: &TestContext) -> Result<usize> {
    t.sql
        .count("SELECT COUNT(*) FROM imap WHERE folder='INBOX'", ())
        .await
}

/// Velta patch (#480): the batch insert keeps the per-message upsert
/// semantics, and the rows are there for `markseen_on_imap_table` and for the
/// `UPDATE imap SET target=..., rfc724_mid=...` that receive_imf runs while
/// the batch is being downloaded.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_insert_imap_rows_batch() -> Result<()> {
    let t = TestContext::new_alice().await;
    let row = |uid, mid: &str, target: &str| ImapRow {
        transport_id: 1,
        rfc724_mid: mid.to_string(),
        folder: "INBOX".to_string(),
        uid,
        uidvalidity: 7,
        target: target.to_string(),
    };
    insert_imap_rows(&t, &[]).await?;
    assert_eq!(imap_row_count(&t).await?, 0);

    insert_imap_rows(
        &t,
        &[
            row(1, "a@example.org", "INBOX"),
            row(2, "b@example.org", "INBOX"),
            row(3, "c@example.org", ""),
        ],
    )
    .await?;
    assert_eq!(imap_row_count(&t).await?, 3);

    // The same UID again is an upsert, not a second row.
    insert_imap_rows(&t, &[row(2, "b2@example.org", "")]).await?;
    assert_eq!(imap_row_count(&t).await?, 3);
    let (mid, target): (String, String) = t
        .sql
        .query_row("SELECT rfc724_mid, target FROM imap WHERE uid=2", (), |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .await?;
    assert_eq!((mid.as_str(), target.as_str()), ("b2@example.org", ""));

    // markseen finds the batch-inserted row by Message-ID ...
    markseen_on_imap_table(&t, "a@example.org").await?;
    assert_eq!(
        t.sql
            .count(
                "SELECT COUNT(*) FROM imap_markseen JOIN imap ON imap.id=imap_markseen.id
                 WHERE imap.rfc724_mid='a@example.org'",
                ()
            )
            .await?,
        1
    );
    // ... and a receive-time UPDATE (server-side deletion) hits it.
    t.sql
        .execute(
            "UPDATE imap SET target='' WHERE rfc724_mid=?",
            ("a@example.org",),
        )
        .await?;
    assert_eq!(
        t.sql
            .count("SELECT COUNT(*) FROM imap WHERE target='' AND uid=1", ())
            .await?,
        1
    );
    Ok(())
}

/// Velta patch (#480, #1193): a multi-message fetch holds per-message events and
/// flushes one chat-list reload, the last fresh IncomingMsg of each fresh
/// chat and one coalesced MsgsChanged per chat whose MsgsChanged had no
/// fresh IncomingMsg. Outside a batch nothing is held, a flush repeats
/// nothing, and a fetch cancelled mid-batch still flushes.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_coalesce_fetch_events() {
    use crate::chat::ChatId;
    use crate::events::EventType;
    use crate::message::MsgId;

    let t = TestContext::new_alice().await;
    let drain = || {
        let mut out = Vec::new();
        while let Ok(ev) = t.evtracker.try_recv() {
            out.push(ev.typ);
        }
        out
    };
    let incoming = |evs: &[EventType]| -> Vec<(ChatId, MsgId)> {
        evs.iter()
            .filter_map(|ev| match ev {
                EventType::IncomingMsg { chat_id, msg_id } => Some((*chat_id, *msg_id)),
                _ => None,
            })
            .collect()
    };
    let msgs_changed = |evs: &[EventType]| -> usize {
        evs.iter()
            .filter(|ev| matches!(ev, EventType::MsgsChanged { .. }))
            .count()
    };
    let held = |evs: &[EventType]| -> bool {
        evs.iter().any(|ev| {
            matches!(
                ev,
                EventType::MsgsChanged { .. }
                    | EventType::IncomingMsg { .. }
                    | EventType::ChatlistChanged
                    | EventType::ChatlistItemChanged { .. }
            )
        })
    };

    // Outside a batch nothing is held.
    t.emit_msgs_changed(ChatId::new(1), MsgId::new(1));
    assert_eq!(msgs_changed(&drain()), 1);

    let batch = t.velta_fetch_batch();
    let guard = crate::imap::VeltaFetchCoalesce {
        context: &t,
        batch: batch.clone(),
    };
    t.velta_scope_fetch_batch(batch.clone(), async {
        t.emit_msgs_changed(ChatId::new(1), MsgId::new(2));
        t.emit_incoming_msg(ChatId::new(2), MsgId::new(4));
        t.emit_incoming_msg(ChatId::new(4), MsgId::new(5));
        // The same chat again: only its last fresh message is flushed.
        t.emit_incoming_msg(ChatId::new(2), MsgId::new(6));
        assert!(!held(&drain()));
        t.velta_flush_coalesced_events(&batch);
        let flushed = drain();
        assert_eq!(msgs_changed(&flushed), 1);
        assert!(flushed.iter().any(|ev| matches!(
            ev,
            EventType::MsgsChanged { chat_id, msg_id }
                if *chat_id == ChatId::new(1) && *msg_id == MsgId::new(0)
        )));
        assert_eq!(
            incoming(&flushed),
            vec![
                (ChatId::new(2), MsgId::new(6)),
                (ChatId::new(4), MsgId::new(5)),
            ]
        );
        assert!(
            flushed
                .iter()
                .any(|ev| matches!(ev, EventType::ChatlistItemChanged { chat_id: None }))
        );
    })
    .await;

    // Events are not held any more, and a second flush emits nothing.
    t.emit_msgs_changed(ChatId::new(1), MsgId::new(3));
    assert_eq!(msgs_changed(&drain()), 1);
    drop(guard);
    assert!(drain().is_empty());

    // A fetch cancelled mid-batch: the scope is dropped before it finishes,
    // and the guard still flushes what was held.
    let batch = t.velta_fetch_batch();
    let guard = crate::imap::VeltaFetchCoalesce {
        context: &t,
        batch: batch.clone(),
    };
    let scoped = t.velta_scope_fetch_batch(batch.clone(), async {
        t.emit_incoming_msg(ChatId::new(7), MsgId::new(9));
        std::future::pending::<()>().await;
    });
    tokio::pin!(scoped);
    let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
    assert!(
        std::future::Future::poll(scoped.as_mut(), &mut cx).is_pending(),
        "a fetch that never finishes stays inside the batch scope"
    );
    drop(scoped);
    assert!(drain().is_empty());
    drop(guard);
    let flushed = drain();
    assert_eq!(incoming(&flushed), vec![(ChatId::new(7), MsgId::new(9))]);
}

/// Velta patch (#1193): non-fresh / non-important message changes emit
/// MsgsChanged without IncomingMsg during a fetch. Held MsgsChanged events
/// must still reach open views at flush (one per chat), never silently drop.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_velta_fetch_batch_flushes_non_fresh_msgs_changed() {
    use crate::chat::ChatId;
    use crate::events::EventType;
    use crate::message::MsgId;

    let t = TestContext::new_alice().await;
    let drain = || {
        let mut out = Vec::new();
        while let Ok(ev) = t.evtracker.try_recv() {
            out.push(ev.typ);
        }
        out
    };
    let changed_pairs = |evs: &[EventType]| -> Vec<(ChatId, MsgId)> {
        evs.iter()
            .filter_map(|ev| match ev {
                EventType::MsgsChanged { chat_id, msg_id } => Some((*chat_id, *msg_id)),
                _ => None,
            })
            .collect()
    };
    let incoming = |evs: &[EventType]| -> Vec<(ChatId, MsgId)> {
        evs.iter()
            .filter_map(|ev| match ev {
                EventType::IncomingMsg { chat_id, msg_id } => Some((*chat_id, *msg_id)),
                _ => None,
            })
            .collect()
    };

    let batch = t.velta_fetch_batch();
    let guard = crate::imap::VeltaFetchCoalesce {
        context: &t,
        batch: batch.clone(),
    };
    t.velta_scope_fetch_batch(batch.clone(), async {
        t.emit_msgs_changed_without_msg_id(ChatId::new(10));
        t.emit_msgs_changed_without_msg_id(ChatId::new(10));
        t.emit_msgs_changed(ChatId::new(11), MsgId::new(101));
        t.emit_msgs_changed(ChatId::new(11), MsgId::new(102));
        t.emit_msgs_changed_without_ids();
        t.emit_msgs_changed(ChatId::new(12), MsgId::new(119));
        t.emit_incoming_msg(ChatId::new(12), MsgId::new(120));
        assert!(
            changed_pairs(&drain()).is_empty(),
            "events held during batch"
        );
        assert!(incoming(&drain()).is_empty());
        t.velta_flush_coalesced_events(&batch);

        let flushed = drain();
        let mut pairs = changed_pairs(&flushed);
        pairs.sort_by_key(|(c, m)| (c.to_u32(), m.to_u32()));
        assert_eq!(
            pairs,
            vec![
                (ChatId::new(0), MsgId::new(0)),
                (ChatId::new(10), MsgId::new(0)),
                (ChatId::new(11), MsgId::new(0)),
            ]
        );
        assert_eq!(incoming(&flushed), vec![(ChatId::new(12), MsgId::new(120))]);
        assert_eq!(
            flushed
                .iter()
                .filter(|ev| matches!(ev, EventType::ChatlistItemChanged { chat_id: None }))
                .count(),
            1
        );
        assert!(drain().is_empty());
        t.velta_flush_coalesced_events(&batch);
        assert!(drain().is_empty(), "second flush emits nothing");
    })
    .await;

    t.emit_msgs_changed(ChatId::new(10), MsgId::new(999));
    assert_eq!(
        changed_pairs(&drain()),
        vec![(ChatId::new(10), MsgId::new(999))]
    );
    drop(guard);

    let batch2 = t.velta_fetch_batch();
    let guard2 = crate::imap::VeltaFetchCoalesce {
        context: &t,
        batch: batch2.clone(),
    };
    let scoped = t.velta_scope_fetch_batch(batch2.clone(), async {
        t.emit_msgs_changed_without_msg_id(ChatId::new(20));
        t.emit_msgs_changed(ChatId::new(20), MsgId::new(201));
        std::future::pending::<()>().await;
    });
    tokio::pin!(scoped);
    let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
    assert!(std::future::Future::poll(scoped.as_mut(), &mut cx).is_pending());
    drop(scoped);
    assert!(drain().is_empty());
    drop(guard2);
    let flushed2 = drain();
    assert_eq!(
        changed_pairs(&flushed2),
        vec![(ChatId::new(20), MsgId::new(0))]
    );
}

/// Velta patch (#479): runs `plan_batch` / `finish_walk_batch` exactly as
/// `fetch_new_msg_batch` does, against the real `imap_sync` table: the
/// watermark is re-read before every batch and persisted with `set_uid_next`
/// under the same `new_uid_next > old_uid_next` rule. The server is reduced to
/// its UIDNEXT; a batch "fetches" the planned UID range. `fail_at` makes that
/// batch fail (nothing fetched). Returns the fetched ranges in order.
async fn walk_driver(
    t: &TestContext,
    validity: u32,
    mailbox_uid_next: u32,
    cursor: &mut Option<NewestFirst>,
    max_batches: usize,
    fail_at: Option<usize>,
) -> Vec<(u32, u32)> {
    let mut fetched = Vec::new();
    for i in 0..max_batches {
        let old_uid_next = get_uid_next(&t.ctx, 1, "Inbox").await.unwrap();
        match plan_batch(*cursor, validity, old_uid_next, mailbox_uid_next, 500) {
            BatchPlan::Ascending => {
                // Upstream: one ascending batch covers the whole backlog.
                fetched.push((old_uid_next, mailbox_uid_next - 1));
                set_uid_next(&t.ctx, 1, "Inbox", mailbox_uid_next)
                    .await
                    .unwrap();
                return fetched;
            }
            BatchPlan::Walk {
                start,
                end,
                next,
                done_uid_next,
            } => {
                let ok = fail_at != Some(i);
                if ok {
                    fetched.push((start, end));
                }
                let (update, new_uid_next, more) =
                    finish_walk_batch(next, done_uid_next, ok, old_uid_next, mailbox_uid_next);
                match update {
                    CursorUpdate::Keep => {}
                    CursorUpdate::Set(c) => *cursor = Some(c),
                    CursorUpdate::Clear => *cursor = None,
                }
                if new_uid_next > old_uid_next {
                    set_uid_next(&t.ctx, 1, "Inbox", new_uid_next)
                        .await
                        .unwrap();
                }
                if !more {
                    break;
                }
            }
        }
    }
    fetched
}

fn covered(ranges: &[(u32, u32)]) -> std::collections::BTreeSet<u32> {
    ranges.iter().flat_map(|&(a, b)| a..=b).collect()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_newest_first_walk_covers_the_backlog() {
    let t = TestContext::new_alice().await;
    set_uidvalidity(&t.ctx, 1, "Inbox", 7).await.unwrap();
    // Fresh account, 2300 messages on the server: newest window first, every
    // older window follows, the watermark stays at 0 until the last window.
    let mut cursor = None;
    let first = walk_driver(&t, 7, 2301, &mut cursor, 1, None).await;
    assert_eq!(first, vec![(1801, 2300)]);
    assert_eq!(get_uid_next(&t.ctx, 1, "Inbox").await.unwrap(), 0);
    let rest = walk_driver(&t, 7, 2301, &mut cursor, 10, None).await;
    assert_eq!(rest, vec![(1301, 1800), (801, 1300), (301, 800), (1, 300)]);
    assert_eq!(cursor, None);
    assert_eq!(get_uid_next(&t.ctx, 1, "Inbox").await.unwrap(), 2301);
    let all: Vec<_> = first.into_iter().chain(rest).collect();
    assert_eq!(covered(&all), (1..=2300).collect());
    assert_eq!(all.iter().map(|&(a, b)| b - a + 1).sum::<u32>(), 2300);

    // Nothing left: the next round is an ordinary (empty) ascending batch.
    assert_eq!(plan_batch(None, 7, 2301, 2301, 500), BatchPlan::Ascending);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_newest_first_walk_survives_restart_and_failure() {
    let t = TestContext::new_alice().await;
    set_uidvalidity(&t.ctx, 1, "Inbox", 7).await.unwrap();
    set_uid_next(&t.ctx, 1, "Inbox", 1000).await.unwrap();

    // 1000..=2500 is pending. Two windows, then the process dies: the cursor
    // is gone, the persisted watermark did not move.
    let mut cursor = None;
    let before = walk_driver(&t, 7, 2501, &mut cursor, 2, None).await;
    assert_eq!(before, vec![(2001, 2500), (1501, 2000)]);
    assert_eq!(get_uid_next(&t.ctx, 1, "Inbox").await.unwrap(), 1000);

    // After the restart the walk starts over from the newest window and
    // still reaches the oldest pending UID; a failed batch is retried.
    let mut cursor = None;
    let after = walk_driver(&t, 7, 2501, &mut cursor, 10, Some(1)).await;
    assert_eq!(after.first(), Some(&(2001, 2500)));
    assert!(cursor.is_some(), "the failed batch keeps the cursor");
    assert_eq!(get_uid_next(&t.ctx, 1, "Inbox").await.unwrap(), 1000);
    let retry = walk_driver(&t, 7, 2501, &mut cursor, 10, None).await;
    assert_eq!(retry.first(), Some(&(1501, 2000)), "same window again");
    let all: Vec<_> = after.into_iter().chain(retry).collect();
    assert_eq!(covered(&all), (1000..=2500).collect());
    assert_eq!(get_uid_next(&t.ctx, 1, "Inbox").await.unwrap(), 2501);

    // A backlog of at most one batch is the upstream ascending fetch.
    assert_eq!(plan_batch(None, 7, 2501, 3001, 500), BatchPlan::Ascending);
    // Another UIDVALIDITY discards the cursor (and so does a watermark that
    // already passed it).
    let stale = Some(NewestFirst {
        uidvalidity: 7,
        hi: 2500,
        end: 1999,
    });
    assert_eq!(
        plan_batch(stale, 8, 0, 2501, 500),
        plan_batch(None, 8, 0, 2501, 500)
    );
    assert_eq!(plan_batch(stale, 7, 2001, 2501, 500), BatchPlan::Ascending);
}

/// Velta patch (#479): one batch exactly as `fetch_new_msg_batch` plans it,
/// honouring the "Sync latest messages first" switch read from the real
/// config table. The server is reduced to its UIDNEXT. Returns the fetched
/// range, or None when nothing is left.
async fn mode_batch(
    t: &TestContext,
    mailbox_uid_next: u32,
    cursor: &mut Option<NewestFirst>,
) -> Option<(u32, u32)> {
    let enabled = velta_newest_first_enabled(&t.ctx).await.unwrap();
    if !enabled {
        *cursor = None;
    }
    let old_uid_next = get_uid_next(&t.ctx, 1, "Inbox").await.unwrap();
    if old_uid_next >= mailbox_uid_next {
        return None;
    }
    match plan_batch_for_mode(enabled, *cursor, 7, old_uid_next, mailbox_uid_next, 500) {
        BatchPlan::Ascending => {
            // Upstream: UIDs old..old+499 ascending, watermark moves with it.
            let end = (old_uid_next + 499).min(mailbox_uid_next - 1);
            set_uid_next(&t.ctx, 1, "Inbox", end + 1).await.unwrap();
            Some((old_uid_next.max(1), end))
        }
        BatchPlan::Walk {
            start,
            end,
            next,
            done_uid_next,
        } => {
            let (update, new_uid_next, _) =
                finish_walk_batch(next, done_uid_next, true, old_uid_next, mailbox_uid_next);
            match update {
                CursorUpdate::Keep => {}
                CursorUpdate::Set(c) => *cursor = Some(c),
                CursorUpdate::Clear => *cursor = None,
            }
            if new_uid_next > old_uid_next {
                set_uid_next(&t.ctx, 1, "Inbox", new_uid_next)
                    .await
                    .unwrap();
            }
            Some((start, end))
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_sync_latest_first_switch() {
    let key = VELTA_NEWEST_FIRST_KEY;
    // Default on; only an explicit "0" turns it off.
    let t = TestContext::new_alice().await;
    assert!(velta_newest_first_enabled(&t.ctx).await.unwrap());
    t.set_ui_config(key, Some("0")).await.unwrap();
    assert!(!velta_newest_first_enabled(&t.ctx).await.unwrap());
    t.set_ui_config(key, Some("1")).await.unwrap();
    assert!(velta_newest_first_enabled(&t.ctx).await.unwrap());
    t.set_ui_config(key, None).await.unwrap();
    assert!(velta_newest_first_enabled(&t.ctx).await.unwrap());

    // ON: the newest 500 first, the oldest window last.
    let t = TestContext::new_alice().await;
    set_uidvalidity(&t.ctx, 1, "Inbox", 7).await.unwrap();
    let mut cursor = None;
    let mut on = Vec::new();
    while let Some(r) = mode_batch(&t, 1201, &mut cursor).await {
        on.push(r);
    }
    assert_eq!(on, vec![(701, 1200), (201, 700), (1, 200)]);
    assert_eq!(get_uid_next(&t.ctx, 1, "Inbox").await.unwrap(), 1201);

    // OFF: upstream's oldest-first batches, the watermark moves with each.
    let t = TestContext::new_alice().await;
    set_uidvalidity(&t.ctx, 1, "Inbox", 7).await.unwrap();
    t.set_ui_config(key, Some("0")).await.unwrap();
    let mut cursor = None;
    let mut off = Vec::new();
    while let Some(r) = mode_batch(&t, 1201, &mut cursor).await {
        off.push(r);
        let wm = get_uid_next(&t.ctx, 1, "Inbox").await.unwrap();
        assert_eq!(wm, r.1 + 1, "watermark follows an ascending batch");
    }
    assert_eq!(off, vec![(1, 499), (500, 999), (1000, 1200)]);
    assert_eq!(covered(&off), (1..=1200).collect());

    // Switching off in the middle of a walk: the cursor is dropped and the
    // rest is fetched oldest-first from the (unmoved) watermark; nothing is
    // lost.
    let t = TestContext::new_alice().await;
    set_uidvalidity(&t.ctx, 1, "Inbox", 7).await.unwrap();
    let mut cursor = None;
    let mut all = vec![mode_batch(&t, 1201, &mut cursor).await.unwrap()];
    assert_eq!(all, vec![(701, 1200)]);
    assert!(cursor.is_some());
    t.set_ui_config(key, Some("0")).await.unwrap();
    while let Some(r) = mode_batch(&t, 1201, &mut cursor).await {
        all.push(r);
    }
    assert_eq!(cursor, None);
    assert_eq!(covered(&all), (1..=1200).collect());
    assert_eq!(get_uid_next(&t.ctx, 1, "Inbox").await.unwrap(), 1201);
}

/// Velta patch (#479): the newest-first walk hands newer messages to
/// `receive_imf` before older ones, so group state carried by an older message
/// must never override what a newer one already set. These tests deliver the
/// messages of one sender to a receiver in the reverse of the order they were
/// sent in, exactly as a newest-first window would.
struct OrderFixture {
    _tcm: crate::test_utils::TestContextManager,
    alice: TestContext,
    bob: TestContext,
    alice_chat: crate::chat::ChatId,
    bob_chat: crate::chat::ChatId,
    alice_fiona: crate::contact::ContactId,
    fiona_in_bob: crate::contact::ContactId,
}

async fn order_fixture() -> anyhow::Result<OrderFixture> {
    use crate::chat;
    let mut tcm = crate::test_utils::TestContextManager::new();
    let alice = tcm.alice().await;
    let bob = tcm.bob().await;
    let fiona = tcm.fiona().await;
    let alice_chat = chat::create_group(&alice, "grp").await?;
    let alice_bob = alice.add_or_lookup_contact_id(&bob).await;
    let alice_fiona = alice.add_or_lookup_contact_id(&fiona).await;
    chat::add_contact_to_chat(&alice, alice_chat, alice_bob).await?;
    chat::add_contact_to_chat(&alice, alice_chat, alice_fiona).await?;
    chat::send_text_msg(&alice, alice_chat, "populate".to_string()).await?;
    let bob_chat = bob.recv_msg(&alice.pop_sent_msg().await).await.chat_id;
    bob_chat.accept(&bob).await?;
    let fiona_in_bob = bob.add_or_lookup_contact_id(&fiona).await;
    assert!(chat::is_contact_in_chat(&bob, bob_chat, fiona_in_bob).await?);
    Ok(OrderFixture {
        _tcm: tcm,
        alice,
        bob,
        alice_chat,
        bob_chat,
        alice_fiona,
        fiona_in_bob,
    })
}

fn tick() {
    // Message timestamps have a resolution of one second.
    crate::tools::SystemTime::shift(std::time::Duration::from_secs(60));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_out_of_order_group_name_and_description() -> anyhow::Result<()> {
    use crate::chat;
    let f = order_fixture().await?;
    chat::set_chat_name(&f.alice, f.alice_chat, "N1").await?;
    let n1 = f.alice.pop_sent_msg().await;
    chat::set_chat_description(&f.alice, f.alice_chat, "D1").await?;
    let d1 = f.alice.pop_sent_msg().await;
    tick();
    chat::set_chat_name(&f.alice, f.alice_chat, "N2").await?;
    let n2 = f.alice.pop_sent_msg().await;
    chat::set_chat_description(&f.alice, f.alice_chat, "D2").await?;
    let d2 = f.alice.pop_sent_msg().await;

    // Newest first, then the older ones.
    for m in [&d2, &n2, &d1, &n1] {
        f.bob.recv_msg(m).await;
    }
    let chat = chat::Chat::load_from_db(&f.bob, f.bob_chat).await?;
    assert_eq!(chat.name, "N2");
    assert_eq!(chat::get_chat_description(&f.bob, f.bob_chat).await?, "D2");
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_out_of_order_membership() -> anyhow::Result<()> {
    use crate::chat;
    // Truth: removed, then added back. The newer "added" arrives first.
    let f = order_fixture().await?;
    chat::remove_contact_from_chat(&f.alice, f.alice_chat, f.alice_fiona).await?;
    let removed = f.alice.pop_sent_msg().await;
    tick();
    chat::add_contact_to_chat(&f.alice, f.alice_chat, f.alice_fiona).await?;
    let added = f.alice.pop_sent_msg().await;
    f.bob.recv_msg_opt(&added).await;
    f.bob.recv_msg_opt(&removed).await;
    assert!(
        chat::is_contact_in_chat(&f.bob, f.bob_chat, f.fiona_in_bob).await?,
        "an older removal must not undo a newer re-add"
    );

    // Truth: removed, added back, removed again. Newest first.
    let f = order_fixture().await?;
    chat::remove_contact_from_chat(&f.alice, f.alice_chat, f.alice_fiona).await?;
    let removed1 = f.alice.pop_sent_msg().await;
    tick();
    chat::add_contact_to_chat(&f.alice, f.alice_chat, f.alice_fiona).await?;
    let added = f.alice.pop_sent_msg().await;
    tick();
    chat::remove_contact_from_chat(&f.alice, f.alice_chat, f.alice_fiona).await?;
    let removed2 = f.alice.pop_sent_msg().await;
    for m in [&removed2, &added, &removed1] {
        f.bob.recv_msg_opt(m).await;
    }
    assert!(
        !chat::is_contact_in_chat(&f.bob, f.bob_chat, f.fiona_in_bob).await?,
        "an older re-add must not undo a newer removal"
    );
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_out_of_order_ephemeral_timer() -> anyhow::Result<()> {
    use crate::ephemeral::Timer;
    let f = order_fixture().await?;
    assert_eq!(
        f.bob_chat.get_ephemeral_timer(&f.bob).await?,
        Timer::Disabled
    );
    // Truth: 1 hour, then off again.
    f.alice_chat
        .set_ephemeral_timer(
            &f.alice,
            Timer::Enabled {
                duration: std::num::NonZeroU32::new(3600).unwrap(),
            },
        )
        .await?;
    let on = f.alice.pop_sent_msg().await;
    tick();
    f.alice_chat
        .set_ephemeral_timer(&f.alice, Timer::Disabled)
        .await?;
    let off = f.alice.pop_sent_msg().await;
    f.bob.recv_msg(&off).await;
    f.bob.recv_msg(&on).await;
    f.bob
        .assert_warn("Ignoring ephemeral timer change to Enabled")
        .await;
    assert_eq!(
        f.bob_chat.get_ephemeral_timer(&f.bob).await?,
        Timer::Disabled,
        "an older timer change must not undo a newer one"
    );
    Ok(())
}

async fn set_group_avatar(f: &OrderFixture, bytes: &[u8], name: &str) -> anyhow::Result<()> {
    let path = f.alice.get_blobdir().join(name);
    tokio::fs::write(&path, bytes).await?;
    crate::chat::set_chat_profile_image(&f.alice, f.alice_chat, path.to_str().unwrap()).await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_out_of_order_group_avatar() -> anyhow::Result<()> {
    use crate::chat;
    use crate::test_utils::{AVATAR_64x64_BYTES, AVATAR_900x900_BYTES};
    let f = order_fixture().await?;
    set_group_avatar(&f, AVATAR_64x64_BYTES, "first.png").await?;
    let first = f.alice.pop_sent_msg().await;
    let alice_first = chat::Chat::load_from_db(&f.alice, f.alice_chat)
        .await?
        .get_profile_image(&f.alice)
        .await?
        .unwrap();
    let first_bytes = tokio::fs::read(&alice_first).await?;
    tick();
    set_group_avatar(&f, AVATAR_900x900_BYTES, "second.png").await?;
    let second = f.alice.pop_sent_msg().await;
    let alice_second = chat::Chat::load_from_db(&f.alice, f.alice_chat)
        .await?
        .get_profile_image(&f.alice)
        .await?
        .unwrap();
    let second_bytes = tokio::fs::read(&alice_second).await?;
    assert_ne!(first_bytes, second_bytes);

    f.bob.recv_msg(&second).await;
    f.bob.recv_msg(&first).await;
    let bob_avatar = chat::Chat::load_from_db(&f.bob, f.bob_chat)
        .await?
        .get_profile_image(&f.bob)
        .await?
        .unwrap();
    assert_eq!(
        tokio::fs::read(&bob_avatar).await?,
        second_bytes,
        "an older avatar must not replace a newer one"
    );
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_is_encrypted_copy_of_downloaded_msg() -> Result<()> {
    let t = TestContext::new_alice().await;

    for (rfc724_mid, pre_rfc724_mid, download_state) in [
        ("done@localhost", "", DownloadState::Done),
        (
            "available_post@localhost",
            "pre@localhost",
            DownloadState::Available,
        ),
    ] {
        t.sql
            .execute(
                "INSERT INTO msgs (rfc724_mid, pre_rfc724_mid, download_state) VALUES (?,?,?)",
                (rfc724_mid, pre_rfc724_mid, download_state),
            )
            .await?;
    }

    let encrypted: &[u8] = b"Content-Type: multipart/encrypted; protocol=\"application/pgp-encrypted\"; boundary=\"x\"\r\n\r\n";
    let unencrypted: &[u8] = b"Content-Type: text/plain\r\n\r\n";
    for (headers, message_id, expected) in [
        (encrypted, "done@localhost", true),
        (unencrypted, "done@localhost", false),
        (encrypted, "pre@localhost", true),
        (encrypted, "available_post@localhost", false),
        (encrypted, "unknown@localhost", false),
    ] {
        let (headers, _) = mailparse::parse_headers(headers)?;
        assert_eq!(
            is_encrypted_copy_of_downloaded_msg(&t, &headers, message_id).await?,
            expected,
            "{message_id}"
        );
    }
    Ok(())
}

/// Calls `receive_imf_inner` after adding the respective rows to the `imap` table.
/// Returns the rfc724_mid and the result of receive_imf.
async fn recv_with_imap_rows(
    t: &TestContext,
    payload: &[u8],
    transport_ids: &[u32],
) -> Result<(String, Option<ReceivedMsg>)> {
    let rfc724_mid = add_imap_rows(t, payload, transport_ids).await?;
    let received = receive_imf_inner(t, &rfc724_mid, payload, false).await?;
    Ok((rfc724_mid, received))
}

/// Emulates prefetch adding rows to the `imap` table during prefetch.
async fn add_imap_rows(t: &TestContext, payload: &[u8], transport_ids: &[u32]) -> Result<String> {
    let mail = mailparse::parse_mail(payload)?;
    let rfc724_mid = prefetch_get_message_id(&mail.headers).unwrap();
    for transport_id in transport_ids {
        t.sql
            .execute(
                "INSERT INTO imap (transport_id, rfc724_mid, folder, uid, target, uidvalidity)
                 VALUES (?1, ?2, 'INBOX',
                         (SELECT IFNULL(MAX(uid), 0) + 1 FROM imap WHERE transport_id=?1),
                         'INBOX', 1)",
                (transport_id, &rfc724_mid),
            )
            .await?;
    }
    Ok(rfc724_mid)
}

/// Query whether `rfc724_mid` is marked for deletion,
/// as a Vec where each item corresponds to one message on one of the transports.
async fn is_marked_for_deletion(t: &TestContext, rfc724_mid: &str) -> Result<Vec<bool>> {
    t.sql
        .query_map_vec(
            "SELECT target='' FROM imap WHERE rfc724_mid=?",
            (rfc724_mid,),
            |row| Ok(row.get::<_, bool>(0)?),
        )
        .await
}

/// In single-device mode (`bcc_self=0`),
/// processed messages are deleted on all relays.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_server_deletion() -> Result<()> {
    for bcc_self in [false, true] {
        let mut tcm = TestContextManager::new();
        let alice = &tcm.alice().await;
        let bob = &tcm.bob().await;
        bob.set_config_bool(Config::BccSelf, bcc_self).await?;

        let chat_msg = alice.send_text(alice.create_chat_id(bob).await, "hi").await;
        alice.add_transport("alice@relay.example.net").await;
        crate::keyupdate::maybe_send_keyupdate_message(alice).await?;
        let keyupdate = alice.pop_sent_msg().await;

        for (sent, is_trash) in [(&chat_msg, false), (&keyupdate, true)] {
            let (rfc724_mid, received) =
                recv_with_imap_rows(bob, sent.payload.as_bytes(), &[1, 2]).await?;
            assert_eq!(received.unwrap().chat_id.is_trash(), is_trash);
            assert_eq!(
                is_marked_for_deletion(bob, &rfc724_mid).await?,
                [!bcc_self, !bcc_self]
            );
        }
    }
    Ok(())
}

/// With `bcc_self=0`, the pre-message is deleted from all relays when it is received,
/// and the post-message when it is downloaded.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_server_deletion_pre_and_post_msg() -> Result<()> {
    for bcc_self in [false, true] {
        let mut tcm = TestContextManager::new();
        let alice = &tcm.alice().await;
        let bob = &tcm.bob().await;
        bob.set_config_bool(Config::BccSelf, bcc_self).await?;

        let chat_id = alice.create_chat_id(bob).await;
        let (pre_msg, post_msg, _) =
            send_large_file_message(alice, chat_id, Viewtype::File, &vec![0u8; 200_000]).await?;

        let transports = &[1, 2];
        let post_rfc724_mid = add_imap_rows(bob, post_msg.payload.as_bytes(), transports).await?;

        let (pre_rfc724_mid, received) =
            recv_with_imap_rows(bob, pre_msg.payload.as_bytes(), transports).await?;
        let msg = Message::load_from_db(bob, received.unwrap().msg_ids[0]).await?;
        assert_eq!(msg.download_state, DownloadState::Available);
        assert_eq!(
            is_marked_for_deletion(bob, &pre_rfc724_mid).await?,
            [!bcc_self, !bcc_self]
        );
        assert_eq!(
            is_marked_for_deletion(bob, &post_rfc724_mid).await?,
            [false, false]
        );

        let received =
            receive_imf_inner(bob, &post_rfc724_mid, post_msg.payload.as_bytes(), false).await?;
        assert_eq!(received.unwrap().chat_id.is_trash(), true);
        let msg = Message::load_from_db(bob, msg.id).await?;
        assert_eq!(msg.download_state, DownloadState::Done);
        assert_eq!(
            is_marked_for_deletion(bob, &post_rfc724_mid).await?,
            [!bcc_self, !bcc_self]
        );
    }
    Ok(())
}

/// Unencrypted, undecryptable, and unsigned messages are ignored,
/// and kept on the server even in single-device mode (`bcc_self=0`),
/// so that the user can read them with a different MUA
///
/// Trashing them would mean that a copy of the message that arrives later
/// (e.g. because the message was moved between folders) is deleted on the server.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_server_keeps_unusable_msgs() -> Result<()> {
    async fn assert_ignored(
        t: &TestContext,
        payload: &[u8],
        extra_warnings: &[&str],
    ) -> Result<()> {
        let (rfc724_mid, received) = recv_with_imap_rows(t, payload, &[1]).await?;
        for warning in extra_warnings {
            t.assert_warn(warning).await;
        }
        t.assert_warn("Fetched unencrypted message, ignoring").await;
        assert!(received.is_none());
        assert_eq!(is_marked_for_deletion(t, &rfc724_mid).await?, [false]);

        let headers = mailparse::parse_mail(payload)?.headers;
        assert_eq!(
            is_encrypted_copy_of_downloaded_msg(t, &headers, &rfc724_mid).await?,
            false
        );
        Ok(())
    }

    let mut tcm = TestContextManager::new();
    let alice = &tcm.alice().await;
    let bob = &tcm.bob().await;
    let fiona = &tcm.fiona().await;
    for t in [alice, bob] {
        t.set_config_bool(Config::BccSelf, false).await?;
    }

    let unencrypted = b"From: Fiona <fiona@example.net>\r\n\
        To: bob@example.net\r\n\
        Subject: Hello\r\n\
        Message-ID: <unencrypted@example.net>\r\n\
        Date: Sun, 22 Mar 2020 22:37:57 +0000\r\n\
        \r\n\
        Hello from another email app\r\n";
    assert_ignored(bob, unencrypted, &[]).await?;

    let undecryptable = alice
        .send_text(alice.create_chat_id(fiona).await, "for fiona")
        .await;
    assert_ignored(
        bob,
        undecryptable.payload.as_bytes(),
        &["decryption failed: decrypt_the_ring: missing key"],
    )
    .await?;

    let unsigned = include_bytes!("../../test-data/message/thunderbird_encrypted_unsigned.eml");
    assert_ignored(alice, unsigned, &[]).await?;

    Ok(())
}
