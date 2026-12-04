use super::*;
use crate::test_utils::TestContext;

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
