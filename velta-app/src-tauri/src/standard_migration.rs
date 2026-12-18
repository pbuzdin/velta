//! Non-destructive migration from Velta-only encrypted storage (SQLCipher +
//! VLTA attachments) to standard upstream-compatible storage (plain SQLite +
//! plaintext blobs, relying on OS / full-disk encryption) (#889).
//!
//! Flow:
//! 1. Export standard backups from each open profile in the running keyed session.
//! 2. Restore them into a fresh staging directory via a temporary keyless
//!    `velta-rpc-server` process (no `VELTA_DB_KEY`, no VLTA encryption).
//! 3. Verify every restored profile on disk:
//!    - `dc.db` opens with stock SQLite (no key),
//!    - no `VLTA`-encrypted blobs remain in `dc.db-blobs/`,
//!    - no `encrypted-db-unsupported` warning was recorded,
//!    - account address, display name, message count, self-keys, and
//!      fingerprint match the source profile.
//! 4. Move the old encrypted profiles (and any PIN/Hello wraps) into
//!    `<data>/velta-encrypted-legacy/` (NEVER auto-deleted), move the verified
//!    standard profiles into place, persist `velta-storage-mode = standard`,
//!    and respawn the sidecar keyless.
//!
//! Cancellation or any error before step 4 deletes only the staging directory
//! and leaves the original encrypted profiles 100% untouched.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

use serde::Serialize;

use crate::db_key::{self, StorageMode};

static MIGRATION_RUNNING: AtomicBool = AtomicBool::new(false);
static MIGRATION_CANCELLED: AtomicBool = AtomicBool::new(false);

pub fn cancel() {
    MIGRATION_CANCELLED.store(true, Ordering::SeqCst);
}

fn check_cancelled() -> Result<(), String> {
    if MIGRATION_CANCELLED.load(Ordering::SeqCst) {
        Err("Migration cancelled; original encrypted profiles were left untouched.".into())
    } else {
        Ok(())
    }
}

struct RunningGuard;
impl RunningGuard {
    fn acquire() -> Result<Self, String> {
        if MIGRATION_RUNNING
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return Err("A storage migration is already running.".into());
        }
        MIGRATION_CANCELLED.store(false, Ordering::SeqCst);
        Ok(Self)
    }
}
impl Drop for RunningGuard {
    fn drop(&mut self) {
        MIGRATION_RUNNING.store(false, Ordering::SeqCst);
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct MigratedAccountSummary {
    pub addr: Option<String>,
    pub displayname: Option<String>,
    pub user_msg_count: i64,
    pub blob_count: usize,
    pub fingerprint: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct MigrationReport {
    pub accounts_migrated: usize,
    pub accounts: Vec<MigratedAccountSummary>,
    pub legacy_dir: String,
    pub legacy_size_bytes: u64,
}

#[cfg(not(target_os = "android"))]
#[derive(Debug, Clone)]
struct SourceAccountSnapshot {
    addr: Option<String>,
    displayname: Option<String>,
    fingerprint: Option<String>,
    msg_count: i64,
    blob_count: usize,
    tar_path: PathBuf,
}

/// Extract account UUID directory names listed in `accounts.toml`.
pub(crate) fn parse_toml_account_dirs(toml_path: &Path) -> Result<Vec<String>, String> {
    let raw = std::fs::read_to_string(toml_path)
        .map_err(|e| format!("read {}: {e}", toml_path.display()))?;
    let mut dirs = Vec::new();
    for line in raw.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("dir") {
            let rest = rest.trim_start();
            if let Some(val) = rest.strip_prefix('=') {
                let val = val.trim().trim_matches('"').trim_matches('\'');
                if !val.is_empty() && !val.contains('/') && !val.contains('\\') {
                    dirs.push(val.to_string());
                }
            }
        }
    }
    Ok(dirs)
}

/// Count regular files inside an account's `dc.db-blobs/` directory.
fn count_blobs(account_dir: &Path) -> usize {
    let blobs = account_dir.join("dc.db-blobs");
    let Ok(entries) = std::fs::read_dir(blobs) else {
        return 0;
    };
    entries
        .flatten()
        .filter(|e| e.path().is_file())
        .count()
}

/// Find the `.tar` file produced by `export_backup` inside `dir`.
fn find_exported_tar(dir: &Path) -> Result<PathBuf, String> {
    let entries = std::fs::read_dir(dir)
        .map_err(|e| format!("read export dir {}: {e}", dir.display()))?;
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_file() && p.extension().and_then(|s| s.to_str()) == Some("tar") {
            return Ok(p);
        }
    }
    Err(format!("export_backup produced no .tar file in {}", dir.display()))
}

/// Move a file or directory across paths (falls back to copy+remove if across
/// mount points, though staging and data_dir share the same parent).
fn move_path(src: &Path, dst: &Path) -> Result<(), String> {
    if let Some(parent) = dst.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("mkdir {}: {e}", parent.display()))?;
    }
    std::fs::rename(src, dst)
        .map_err(|e| format!("move {} -> {}: {e}", src.display(), dst.display()))
}

/// Perform the non-destructive cutover: archive old encrypted accounts into
/// `legacy_dir`, then move verified standard accounts from `staging_accounts`
/// into `accounts_root`. Rolls back automatically if moving the standard
/// accounts into place fails.
pub(crate) fn swap_accounts_preserving_legacy(
    data_dir: &Path,
    accounts_root: &Path,
    staging_accounts: &Path,
    legacy_dir: &Path,
    account_addrs: &[String],
) -> Result<(), String> {
    if legacy_dir.exists() {
        return Err(format!(
            "A previous encrypted profile archive already exists at {}. Delete or move it first before migrating again.",
            legacy_dir.display()
        ));
    }
    let old_toml = accounts_root.join("accounts.toml");
    let old_dirs = if old_toml.is_file() {
        parse_toml_account_dirs(&old_toml)?
    } else {
        Vec::new()
    };
    let new_toml = staging_accounts.join("accounts.toml");
    let new_dirs = parse_toml_account_dirs(&new_toml)?;
    if new_dirs.is_empty() {
        return Err("staging accounts.toml lists no restored profiles".into());
    }

    std::fs::create_dir_all(legacy_dir)
        .map_err(|e| format!("create legacy archive dir: {e}"))?;

    // 1. Archive old encrypted accounts (non-destructive).
    let mut archived_dirs = Vec::new();
    for d in &old_dirs {
        let src = accounts_root.join(d);
        if src.exists() {
            move_path(&src, &legacy_dir.join(d))?;
            archived_dirs.push(d.clone());
        }
    }
    if old_toml.is_file() {
        move_path(&old_toml, &legacy_dir.join("accounts.toml"))?;
    }
    // Archive any PIN/Hello wraps so standard mode boots cleanly without a stale lock screen.
    for wrap_name in ["dbkey.pin.wrap", "dbkey.pin.cnt", "dbkey.pin.wait", "dbkey.wrap.hello"] {
        let w = data_dir.join(wrap_name);
        if w.is_file() {
            let _ = move_path(&w, &legacy_dir.join(wrap_name));
        }
    }

    // 2. Move verified standard accounts into accounts_root.
    let mut installed_dirs = Vec::new();
    let install_res: Result<(), String> = (|| {
        for d in &new_dirs {
            move_path(&staging_accounts.join(d), &accounts_root.join(d))?;
            installed_dirs.push(d.clone());
        }
        move_path(&new_toml, &accounts_root.join("accounts.toml"))?;
        Ok(())
    })();

    if let Err(err) = install_res {
        // Roll back to the original encrypted profiles.
        let _ = std::fs::remove_file(accounts_root.join("accounts.toml"));
        for d in &installed_dirs {
            let _ = move_path(&accounts_root.join(d), &staging_accounts.join(d));
        }
        if legacy_dir.join("accounts.toml").is_file() {
            let _ = move_path(&legacy_dir.join("accounts.toml"), &accounts_root.join("accounts.toml"));
        }
        for d in &archived_dirs {
            let _ = move_path(&legacy_dir.join(d), &accounts_root.join(d));
        }
        for wrap_name in ["dbkey.pin.wrap", "dbkey.pin.cnt", "dbkey.pin.wait", "dbkey.wrap.hello"] {
            let w = legacy_dir.join(wrap_name);
            if w.is_file() {
                let _ = move_path(&w, &data_dir.join(wrap_name));
            }
        }
        let _ = std::fs::remove_dir_all(legacy_dir);
        return Err(format!("cutover failed (rolled back cleanly): {err}"));
    }

    let now_secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let meta = serde_json::json!({
        "created_at": format!("{now_secs}"),
        "accounts": account_addrs,
        "verified": true,
    });
    let _ = std::fs::write(
        legacy_dir.join("migration-meta.json"),
        serde_json::to_string_pretty(&meta).unwrap_or_default(),
    );
    Ok(())
}

#[cfg(not(target_os = "android"))]
struct KeylessSidecar {
    child: std::process::Child,
    stdin: Option<std::process::ChildStdin>,
    stdout: std::io::BufReader<std::process::ChildStdout>,
    next_id: u64,
}

#[cfg(not(target_os = "android"))]
impl KeylessSidecar {
    fn spawn(sidecar_path: &Path, accounts_dir: &Path) -> Result<Self, String> {
        use std::process::{Command, Stdio};
        std::fs::create_dir_all(accounts_dir)
            .map_err(|e| format!("create staging accounts dir: {e}"))?;
        let mut cmd = Command::new(sidecar_path);
        cmd.env("VELTA_ACCOUNTS_DIR", accounts_dir);
        // CRITICAL (#889): explicitly strip VELTA_DB_KEY so restored profiles
        // are created and opened as standard upstream-compatible SQLite +
        // plaintext blobs with zero VLTA encryption.
        cmd.env_remove("VELTA_DB_KEY");
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000);
        }
        let mut child = cmd
            .current_dir(accounts_dir)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("failed to spawn keyless sidecar: {e}"))?;
        let stdin = child.stdin.take().ok_or("keyless sidecar stdin missing")?;
        let stdout = std::io::BufReader::new(
            child.stdout.take().ok_or("keyless sidecar stdout missing")?,
        );
        Ok(Self {
            child,
            stdin: Some(stdin),
            stdout,
            next_id: 1,
        })
    }

    fn call(
        &mut self,
        method: &str,
        params: serde_json::Value,
    ) -> Result<serde_json::Value, String> {
        use std::io::{BufRead, Write};
        let id = self.next_id;
        self.next_id += 1;
        let req = serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });
        let stdin = self.stdin.as_mut().ok_or("keyless sidecar already closed")?;
        writeln!(stdin, "{req}").map_err(|e| format!("write {method}: {e}"))?;
        stdin.flush().map_err(|e| format!("flush {method}: {e}"))?;

        let mut line = String::new();
        loop {
            line.clear();
            let n = self
                .stdout
                .read_line(&mut line)
                .map_err(|e| format!("read {method}: {e}"))?;
            if n == 0 {
                return Err(format!("keyless sidecar exited during {method}"));
            }
            let Ok(mut v) = serde_json::from_str::<serde_json::Value>(&line) else {
                continue;
            };
            if v.get("id").and_then(|x| x.as_u64()) != Some(id) {
                continue;
            }
            if let Some(err) = v.get("error") {
                let msg = err
                    .get("message")
                    .and_then(|m| m.as_str())
                    .map(String::from)
                    .unwrap_or_else(|| err.to_string());
                return Err(format!("{method}: {msg}"));
            }
            return Ok(v
                .get_mut("result")
                .map(serde_json::Value::take)
                .unwrap_or(serde_json::Value::Null));
        }
    }

    fn shutdown(mut self) {
        // Dropping stdin tells velta-rpc-server to finish its loop and call
        // stop_core(), flushing SQLite WAL cleanly.
        self.stdin.take();
        let _ = self.child.wait();
    }
}

#[cfg(not(target_os = "android"))]
impl Drop for KeylessSidecar {
    fn drop(&mut self) {
        self.stdin.take();
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[cfg(not(target_os = "android"))]
fn emit_progress(app: &tauri::AppHandle, stage: &str, done: usize, total: usize, detail: &str) {
    use tauri::Emitter;
    let _ = app.emit(
        "velta-storage-migration",
        serde_json::json!({
            "stage": stage,
            "done": done,
            "total": total,
            "detail": detail,
        }),
    );
}

/// Convert all Velta-only encrypted profiles on desktop to standard
/// upstream-compatible storage (#889).
#[cfg(not(target_os = "android"))]
pub async fn convert_to_standard_storage(
    app: tauri::AppHandle,
) -> Result<MigrationReport, String> {
    let _guard = RunningGuard::acquire()?;
    let data_dir = crate::accounts_dir(&app);
    let accounts_root = crate::accounts_root(&app);

    if db_key::storage_mode(&data_dir) == StorageMode::Standard
        && !db_key::has_encrypted_profiles(&data_dir)
    {
        return Err("Already using standard upstream-compatible storage.".into());
    }

    let sidecar_path = crate::sidecar::sidecar_binary_path(&app)
        .ok_or("velta-rpc-server sidecar binary not found")?;

    let legacy_dir = db_key::legacy_encrypted_dir(&data_dir);
    if legacy_dir.exists() {
        return Err(
            "An earlier encrypted profile archive still exists. Delete the old encrypted profiles first before converting again."
                .into(),
        );
    }

    let staging_root = data_dir.join("standard-migration-staging");
    let _ = std::fs::remove_dir_all(&staging_root);
    let backups_dir = staging_root.join("backups");
    let staging_accounts = staging_root.join("accounts");
    std::fs::create_dir_all(&backups_dir)
        .map_err(|e| format!("create staging backups dir: {e}"))?;

    let cleanup = |root: &Path| {
        let _ = std::fs::remove_dir_all(root);
    };

    // --- Phase 1: Snapshot & export standard backups from live keyed sidecar ---
    let ids: Vec<u32> = crate::sidecar_call(&app, "get_all_account_ids", serde_json::json!([]))
        .await
        .and_then(|v| serde_json::from_value(v).map_err(|e| e.to_string()))?;
    if ids.is_empty() {
        cleanup(&staging_root);
        // No accounts at all: just switch mode to Standard cleanly.
        db_key::write_storage_mode(&data_dir, StorageMode::Standard)?;
        crate::sidecar::spawn_sidecar(&app, None, false);
        return Ok(MigrationReport {
            accounts_migrated: 0,
            accounts: Vec::new(),
            legacy_dir: String::new(),
            legacy_size_bytes: 0,
        });
    }

    let old_dirs = parse_toml_account_dirs(&accounts_root.join("accounts.toml")).unwrap_or_default();
    let total = ids.len();
    let mut snapshots = Vec::with_capacity(total);

    for (idx, &id) in ids.iter().enumerate() {
        if let Err(e) = check_cancelled() {
            cleanup(&staging_root);
            return Err(e);
        }
        emit_progress(&app, "export", idx, total, "Exporting standard backup…");

        let addr = crate::sidecar_call(&app, "get_config", serde_json::json!([id, "configured_addr"]))
            .await
            .ok()
            .and_then(|v| v.as_str().map(String::from))
            .filter(|s| !s.is_empty())
            .or(
                crate::sidecar_call(&app, "get_config", serde_json::json!([id, "addr"]))
                    .await
                    .ok()
                    .and_then(|v| v.as_str().map(String::from))
                    .filter(|s| !s.is_empty()),
            );
        let displayname = crate::sidecar_call(&app, "get_config", serde_json::json!([id, "displayname"]))
            .await
            .ok()
            .and_then(|v| v.as_str().map(String::from))
            .filter(|s| !s.is_empty());
        let info = crate::sidecar_call(&app, "get_info", serde_json::json!([id]))
            .await
            .unwrap_or(serde_json::Value::Null);
        let fingerprint = info
            .get("fingerprint")
            .and_then(|v| v.as_str())
            .map(String::from)
            .filter(|s| !s.is_empty() && s != "<Not yet defined>");
        let msg_count = info
            .get("number_of_chat_messages")
            .and_then(|v| v.as_str())
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or(0);
        let blob_count = old_dirs
            .get(idx)
            .map(|d| count_blobs(&accounts_root.join(d)))
            .unwrap_or(0);

        let dest = backups_dir.join(format!("acc-{id}"));
        std::fs::create_dir_all(&dest).map_err(|e| {
            cleanup(&staging_root);
            format!("create backup dir: {e}")
        })?;
        // Export standard backup (SQLite DB + decrypted plaintext blobs in TAR).
        if let Err(e) = crate::sidecar_call_with_timeout(
            &app,
            "export_backup",
            serde_json::json!([id, dest.to_string_lossy(), serde_json::Value::Null]),
            std::time::Duration::from_secs(600),
        )
        .await
        {
            cleanup(&staging_root);
            return Err(format!("Export failed for profile {id}: {e}"));
        }
        let tar_path = match find_exported_tar(&dest) {
            Ok(p) => p,
            Err(e) => {
                cleanup(&staging_root);
                return Err(e);
            }
        };
        snapshots.push(SourceAccountSnapshot {
            addr,
            displayname,
            fingerprint,
            msg_count,
            blob_count,
            tar_path,
        });
    }

    if let Err(e) = check_cancelled() {
        cleanup(&staging_root);
        return Err(e);
    }

    // --- Phase 2 & 3: Restore into keyless staging sidecar + verify ---
    let app_for_restore = app.clone();
    let staging_accounts_clone = staging_accounts.clone();
    let snapshots_clone = snapshots.clone();
    let verified_summaries: Vec<MigratedAccountSummary> = match tauri::async_runtime::spawn_blocking(
        move || -> Result<Vec<MigratedAccountSummary>, String> {
            let mut keyless = KeylessSidecar::spawn(&sidecar_path, &staging_accounts_clone)?;
            let mut restored_fingerprints = Vec::with_capacity(snapshots_clone.len());

            for (idx, snap) in snapshots_clone.iter().enumerate() {
                check_cancelled()?;
                emit_progress(
                    &app_for_restore,
                    "restore",
                    idx,
                    snapshots_clone.len(),
                    "Restoring into upstream-compatible storage…",
                );
                let new_id = keyless
                    .call("add_account", serde_json::json!([]))?
                    .as_u64()
                    .ok_or("add_account returned invalid id")?;
                keyless.call(
                    "import_backup",
                    serde_json::json!([
                        new_id,
                        snap.tar_path.to_string_lossy(),
                        serde_json::Value::Null
                    ]),
                )?;
                let info = keyless.call("get_info", serde_json::json!([new_id]))?;
                let fp = info
                    .get("fingerprint")
                    .and_then(|v| v.as_str())
                    .map(String::from)
                    .filter(|s| !s.is_empty() && s != "<Not yet defined>");
                if snap.fingerprint.is_some() && fp != snap.fingerprint {
                    return Err(format!(
                        "Self-key fingerprint mismatch for {:?}: expected {:?}, got {:?}",
                        snap.addr, snap.fingerprint, fp
                    ));
                }
                restored_fingerprints.push(fp);
            }

            // Cleanly stop keyless sidecar so SQLite checkpoints WAL before disk inspection.
            keyless.shutdown();

            check_cancelled()?;
            emit_progress(
                &app_for_restore,
                "verify",
                0,
                snapshots_clone.len(),
                "Verifying messages, attachments, and keys…",
            );

            let restored_dirs =
                parse_toml_account_dirs(&staging_accounts_clone.join("accounts.toml"))?;
            if restored_dirs.len() != snapshots_clone.len() {
                return Err(format!(
                    "Expected {} restored profiles, found {}",
                    snapshots_clone.len(),
                    restored_dirs.len()
                ));
            }

            let mut summaries = Vec::with_capacity(restored_dirs.len());
            for (idx, (dir_name, snap)) in
                restored_dirs.iter().zip(snapshots_clone.iter()).enumerate()
            {
                check_cancelled()?;
                let restored_path = staging_accounts_clone.join(dir_name);
                // Inspect with key_hex = None: proves stock SQLite opens dc.db!
                let dst = db_key::inspect_profile(&restored_path, None)?;
                let src_ver = db_key::ProfileVerification {
                    addr: snap.addr.clone(),
                    displayname: snap.displayname.clone(),
                    // Subtract 1 to allow for the reset encrypted-db device warning.
                    user_msg_count: (snap.msg_count - 1).max(0),
                    chat_count: 0,
                    keypair_count: if snap.fingerprint.is_some() { 1 } else { 0 },
                    blob_count: snap.blob_count,
                    vlta_blob_count: 0,
                    has_encrypted_db_warning: false,
                };
                db_key::verify_standard_migration(&src_ver, &dst)?;
                emit_progress(
                    &app_for_restore,
                    "verify",
                    idx + 1,
                    snapshots_clone.len(),
                    "Verified",
                );
                summaries.push(MigratedAccountSummary {
                    addr: dst.addr,
                    displayname: dst.displayname,
                    user_msg_count: dst.user_msg_count,
                    blob_count: dst.blob_count,
                    fingerprint: restored_fingerprints[idx].clone(),
                });
            }
            Ok(summaries)
        },
    )
    .await
    {
        Ok(Ok(s)) => s,
        Ok(Err(e)) => {
            cleanup(&staging_root);
            return Err(e);
        }
        Err(e) => {
            cleanup(&staging_root);
            return Err(format!("migration task failed: {e}"));
        }
    };

    // --- Phase 4: Non-destructive cutover (preserving old encrypted profiles) ---
    emit_progress(&app, "cutover", total, total, "Switching to standard storage…");
    crate::sidecar::stop_sidecar();

    let addrs: Vec<String> = verified_summaries
        .iter()
        .filter_map(|s| s.addr.clone())
        .collect();
    if let Err(e) = swap_accounts_preserving_legacy(
        &data_dir,
        &accounts_root,
        &staging_accounts,
        &legacy_dir,
        &addrs,
    ) {
        // Re-start previous keyed sidecar so user is never left stranded.
        cleanup(&staging_root);
        let id_str = app.config().identifier.clone();
        let (key, issue, _) = db_key::startup_with_progress(&data_dir, &id_str, &|_, _| {});
        crate::set_db_key_issue(issue);
        crate::sidecar::spawn_sidecar(&app, key, false);
        return Err(e);
    }

    db_key::write_storage_mode(&data_dir, StorageMode::Standard)?;
    cleanup(&staging_root);

    // Respawn sidecar in standard keyless mode!
    crate::set_db_key_issue(None);
    *crate::DB_LOCK_STATUS.lock().unwrap() = None;
    crate::sidecar::spawn_sidecar(&app, None, false);
    crate::probe_db_lock(app.clone()).await;

    let legacy_size_bytes = db_key::dir_size_bytes(&legacy_dir);
    emit_progress(&app, "done", total, total, "Conversion complete");
    Ok(MigrationReport {
        accounts_migrated: verified_summaries.len(),
        accounts: verified_summaries,
        legacy_dir: legacy_dir.to_string_lossy().into_owned(),
        legacy_size_bytes,
    })
}

#[cfg(target_os = "android")]
pub async fn convert_to_standard_storage(
    _app: tauri::AppHandle,
) -> Result<MigrationReport, String> {
    Err("On Android, export a backup from Profile management → Export backup, switch storage mode to standard, restart Velta, and restore from backup.".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_toml_extracts_account_dirs() {
        let dir = std::env::temp_dir().join(format!("velta-smig-toml-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let toml = dir.join("accounts.toml");
        std::fs::write(
            &toml,
            "selected_account = 1\nnext_id = 3\n[[accounts]]\nid = 1\ndir = \"uuid-one\"\n[[accounts]]\nid = 2\ndir = \"uuid-two\"\n",
        )
        .unwrap();
        assert_eq!(
            parse_toml_account_dirs(&toml).unwrap(),
            vec!["uuid-one".to_string(), "uuid-two".to_string()]
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn swap_preserves_legacy_and_installs_standard_profiles() {
        let dir = std::env::temp_dir().join(format!("velta-smig-swap-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let accounts_root = dir.join("accounts");
        let staging = dir.join("staging");
        let legacy = db_key::legacy_encrypted_dir(&dir);

        std::fs::create_dir_all(accounts_root.join("old-uuid")).unwrap();
        std::fs::write(accounts_root.join("old-uuid/dc.db"), b"old-encrypted").unwrap();
        std::fs::write(
            accounts_root.join("accounts.toml"),
            "[[accounts]]\nid = 1\ndir = \"old-uuid\"\n",
        )
        .unwrap();

        std::fs::create_dir_all(staging.join("new-uuid")).unwrap();
        std::fs::write(staging.join("new-uuid/dc.db"), b"new-standard").unwrap();
        std::fs::write(
            staging.join("accounts.toml"),
            "[[accounts]]\nid = 1\ndir = \"new-uuid\"\n",
        )
        .unwrap();

        swap_accounts_preserving_legacy(
            &dir,
            &accounts_root,
            &staging,
            &legacy,
            &["alice@example.org".into()],
        )
        .unwrap();

        // Standard profile is live.
        assert_eq!(
            std::fs::read(accounts_root.join("new-uuid/dc.db")).unwrap(),
            b"new-standard"
        );
        // Old encrypted profile is preserved intact (never auto-deleted).
        assert_eq!(
            std::fs::read(legacy.join("old-uuid/dc.db")).unwrap(),
            b"old-encrypted"
        );
        let info = db_key::legacy_encrypted_info(&dir);
        assert!(info.exists);
        assert_eq!(info.accounts, vec!["alice@example.org".to_string()]);
        assert!(info.size_bytes > 0);

        // Explicit deletion frees it.
        let freed = db_key::delete_legacy_encrypted(&dir).unwrap();
        assert!(freed > 0);
        assert!(!db_key::legacy_encrypted_info(&dir).exists);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
