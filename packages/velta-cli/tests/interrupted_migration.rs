//! A plaintext upgrade that stopped between its two renames leaves an account
//! without `dc.db`; the only copy of its data is `dc.db.plain.bak`. Opening
//! that profile made the core create an empty `dc.db`, and the app's next
//! start then replaced the backup with it.

use std::fs;

use deltachat::accounts::Accounts;
use deltachat::config::Config;
use deltachat::context::ContextBuilder;
use velta_cli::core_client::{prepare_key, UnlockOptions};
use velta_cli::security::ensure_profile_free;
use velta_dbkey::{account_dbs, prepare_dbs, sibling, PLAIN_BAK};

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn refuses_an_interrupted_upgrade_and_the_app_still_recovers_it() {
    let key = "ab".repeat(32);
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("accounts");
    let mut accounts = Accounts::new(root.clone(), true).await.unwrap();
    let id = accounts.add_account().await.unwrap();
    let ctx = accounts.get_account(id).unwrap();
    ctx.set_config(Config::Displayname, Some("Alice"))
        .await
        .unwrap();
    let db = ctx.get_dbfile().to_path_buf();
    drop((ctx, accounts));
    // The databases and the profile lock are released in the background.
    let wal = db.with_file_name("dc.db-wal");
    for _ in 0..100 {
        if !wal.exists() && ensure_profile_free(&root).is_ok() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    assert!(!wal.exists());

    fs::rename(&db, sibling(&db, PLAIN_BAK)).unwrap();
    fs::write(sibling(&db, "migrating"), b"1").unwrap();

    let opts = UnlockOptions {
        db_key_stdin: false,
        db_key_file: None,
        interactive: false,
        desktop_profile: false,
    };
    let err = prepare_key(dir.path(), &opts, false)
        .unwrap_err()
        .to_string();
    assert!(err.contains("interrupted"), "{err}");
    assert!(!db.exists());

    // The app's next start.
    let app = prepare_dbs(
        account_dbs(&root, &[PLAIN_BAK], &|_| {}),
        Some(&key),
        &|_| {},
    );
    assert_eq!((app.migrated, app.failed), (1, 0));
    #[allow(deprecated)]
    let ctx = ContextBuilder::new(db)
        .with_password(velta_dbkey::core_env_key(&key))
        .open()
        .await
        .unwrap();
    let name = ctx.get_config(Config::Displayname).await.unwrap();
    assert_eq!(name.as_deref(), Some("Alice"));
}
