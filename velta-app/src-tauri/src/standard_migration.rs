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

/// `ContactId::DEVICE` in the vendored core (core/src/contact.rs): the sender
/// of device-chat notices.
#[cfg(not(target_os = "android"))]
const DEVICE_CONTACT_ID: u32 = 5;

/// Every key-wrap file name that may sit in the data dir and must move with
/// the encrypted profiles (#889 review). Desktop writes `dbkey.wrap` plus
/// the `.attempts` / `.wait` side files (`db_key.rs` `pin_wrap_path`,
/// `pin_counter_path`, `pin_wait_path`) and `dbkey.wrap.hello` (Windows
/// Hello); Android/wasm builds write the `dbkey.pin.*` names. Archiving BOTH
/// families is safe — names absent on this platform are no-ops — while a
/// leftover wrap on desktop respawns a keyed sidecar over the now-plaintext
/// databases and locks the migrated profile.
const WRAP_FAMILY_FILES: [&str; 7] = [
    "dbkey.wrap",
    "dbkey.wrap.attempts",
    "dbkey.wrap.wait",
    "dbkey.wrap.hello",
    "dbkey.pin.wrap",
    "dbkey.pin.cnt",
    "dbkey.pin.wait",
];

/// Move every wrap-family file found in `data_dir` into `legacy_dir`. Only
/// files that exist are moved; missing names are no-ops.
fn archive_wraps(data_dir: &Path, legacy_dir: &Path) -> Result<(), String> {
    for wrap_name in WRAP_FAMILY_FILES {
        let w = data_dir.join(wrap_name);
        if w.is_file() {
            move_path(&w, &legacy_dir.join(wrap_name))?;
        }
    }
    Ok(())
}

/// Move every wrap-family file found in `legacy_dir` back into `data_dir`
/// (rollback: the encrypted profiles become live again and need their key
/// wraps where the lock-screen and unlock code look for them).
fn restore_wraps(legacy_dir: &Path, data_dir: &Path) -> Result<(), String> {
    for wrap_name in WRAP_FAMILY_FILES {
        let w = legacy_dir.join(wrap_name);
        if w.is_file() {
            move_path(&w, &data_dir.join(wrap_name))?;
        }
    }
    Ok(())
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
    device_msg_count: i64,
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
    // Archive any PIN/Hello wraps so standard mode boots cleanly without a
    // stale lock screen. BOTH filename families (#889 review): the desktop
    // wrap is `dbkey.wrap` (+ side files) and it is the ONLY copy of the DEK
    // once a PIN or Hello is set — leaving it live respawns a keyed sidecar
    // over the now-plaintext databases (locked profile); the Android names
    // are harmless no-ops here.
    archive_wraps(data_dir, legacy_dir)?;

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
        // Roll back to the original encrypted profiles. Every step is
        // checked (#889 review): claiming "rolled back cleanly" while a
        // move failed would hide a half-restored install, and deleting the
        // archive before the moves are PROVEN would destroy the only copy
        // of the old encrypted profiles (non-destructive invariant).
        let mut rollback_errors: Vec<String> = Vec::new();
        match std::fs::remove_file(accounts_root.join("accounts.toml")) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => rollback_errors.push(format!("remove installed accounts.toml: {e}")),
        }
        for d in &installed_dirs {
            if let Err(e) = move_path(&accounts_root.join(d), &staging_accounts.join(d)) {
                rollback_errors.push(format!("move installed profile {d} back to staging: {e}"));
            }
        }
        if legacy_dir.join("accounts.toml").is_file() {
            if let Err(e) =
                move_path(&legacy_dir.join("accounts.toml"), &accounts_root.join("accounts.toml"))
            {
                rollback_errors.push(format!("restore accounts.toml: {e}"));
            }
        }
        for d in &archived_dirs {
            if let Err(e) = move_path(&legacy_dir.join(d), &accounts_root.join(d)) {
                rollback_errors.push(format!("restore profile {d}: {e}"));
            }
        }
        if let Err(e) = restore_wraps(legacy_dir, data_dir) {
            rollback_errors.push(e);
        }
        if rollback_errors.is_empty() {
            // Everything moved back; the archive held nothing else (it was
            // created fresh by this call). A plain remove_dir refuses a
            // non-empty dir instead of destroying unrecognized leftovers.
            if let Err(e) = std::fs::remove_dir(legacy_dir) {
                rollback_errors.push(format!("remove the emptied legacy archive: {e}"));
            }
        }
        if rollback_errors.is_empty() {
            return Err(format!("cutover failed (rolled back cleanly): {err}"));
        }
        return Err(format!(
            "cutover failed ({err}); automatic rollback was INCOMPLETE: {}. The old encrypted profiles are preserved in {} — delete or move that archive only after checking the profiles are intact.",
            rollback_errors.join("; "),
            legacy_dir.display()
        ));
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

/// What an interrupted-cutover sweep did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CutoverSweep {
    /// Nothing to do: no archive exists, or the live `accounts.toml` is in
    /// place and every profile it lists is on disk.
    Clean,
    /// The live `accounts.toml` was in place but a profile it lists existed
    /// only in the archive (the archival or the rollback was interrupted
    /// mid-move); the archived profile was restored.
    Healed,
    /// A partially installed cutover was COMPLETED: the staged profiles were
    /// fully verified before the cutover began, and the staging tree still
    /// held its `accounts.toml` (it only leaves staging by becoming the live
    /// one), so the install was finished deterministically.
    Completed,
    /// A partially installed cutover was rolled back to the archived
    /// encrypted profiles.
    RolledBack,
}

/// Deterministic recovery for a cutover interrupted by a crash or power loss
/// (#889 review): [`swap_accounts_preserving_legacy`] moves the old
/// profiles, the old `accounts.toml`, the key wraps, the new profiles and
/// finally the new `accounts.toml` in SEPARATE renames. A kill between two
/// renames leaves the accounts root without a live `accounts.toml`:
///
/// - an EMPTY accounts root: upstream `Accounts::new` (vendored
///   `core/src/accounts.rs`) treats it as fresh and the app appears
///   factory-fresh while everything sits in the archive;
/// - a NON-EMPTY one (new profiles already moved in): `Accounts::new`
///   refuses a non-empty dir without a config ("is not empty") and the
///   sidecar never boots.
///
/// Called from the boot path before any key/mode decision. Every
/// filesystem state reachable from a crash between two renames maps to one
/// deterministic action:
///
/// 1. live `accounts.toml` present, but a profile it lists exists only in
///    the archive → the old-side archival or the post-failure rollback was
///    interrupted mid-move; restore that profile from the archive (the toml
///    is the authority on what must be on disk).
/// 2. live toml missing, staging `accounts.toml` present → the crash
///    happened between the old-side archival and the new-toml install (the
///    staging toml only leaves staging by BECOMING the live one); the staged
///    profiles were verified before the cutover started → COMPLETE the
///    install: move any remaining staged profiles, install the toml, archive
///    wraps still in the data dir, write the standard-mode marker, drop the
///    staging tree.
/// 3. live toml missing, staging toml gone → the new state cannot be
///    completed; ROLL BACK: archived profiles + archived toml + wraps go
///    back, the mode marker returns to velta-encrypted, and the archive dir
///    is removed only after every archived piece was restored (never
///    before — it may be the only copy).
/// Accounts root for cutover recovery. With a live `accounts.toml` present,
/// `accounts_root_from` resolves it. Without one — States 2 and 3 — it falls
/// back to `data_dir`, which is wrong for a nested profile (`<data_dir>/accounts`
/// holds the core root): staged profiles would land beside `accounts/` and
/// already-installed staged uuids inside `accounts/` would look missing.
/// Prefer staged uuid locations when they disagree, then the leftover nested
/// root dir (`swap` moves children out of it, never the dir itself; a shallow
/// layout never has `<data_dir>/accounts`).
#[cfg(not(target_os = "android"))]
fn cutover_accounts_root(data_dir: &Path, staged_dirs: Option<&[String]>) -> PathBuf {
    let from_toml = crate::accounts_root_from(data_dir.to_path_buf());
    if from_toml.join("accounts.toml").is_file() {
        return from_toml;
    }
    let nested = data_dir.join("accounts");
    if let Some(dirs) = staged_dirs {
        let in_nested = dirs.iter().any(|d| nested.join(d).is_dir());
        let in_shallow = dirs.iter().any(|d| data_dir.join(d).is_dir());
        if in_nested != in_shallow {
            return if in_nested { nested } else { data_dir.to_path_buf() };
        }
    }
    if nested.is_dir() { nested } else { data_dir.to_path_buf() }
}

#[cfg(not(target_os = "android"))]
pub(crate) fn sweep_interrupted_cutover(data_dir: &Path) -> Result<CutoverSweep, String> {
    let legacy_dir = db_key::legacy_encrypted_dir(data_dir);
    if !legacy_dir.is_dir() {
        return Ok(CutoverSweep::Clean);
    }
    let staging_accounts = data_dir.join("standard-migration-staging").join("accounts");
    let staging_toml = staging_accounts.join("accounts.toml");
    let staged_dirs = if staging_toml.is_file() {
        Some(parse_toml_account_dirs(&staging_toml)?)
    } else {
        None
    };
    let accounts_root = cutover_accounts_root(data_dir, staged_dirs.as_deref());
    let live_toml = accounts_root.join("accounts.toml");

    if live_toml.is_file() {
        // State 1: restore archived profiles the live toml lists but the
        // accounts root lacks. A completed migration's archive holds OLD
        // uuid dirs that are not in the live toml — untouched here.
        let listed = parse_toml_account_dirs(&live_toml)?;
        let mut healed = Vec::new();
        for d in &listed {
            let archived = legacy_dir.join(d);
            let live = accounts_root.join(d);
            if !live.exists() && archived.is_dir() {
                move_path(&archived, &live)?;
                healed.push(d.clone());
            }
        }
        if healed.is_empty() {
            return Ok(CutoverSweep::Clean);
        }
        crate::log(&format!(
            "interrupted cutover: restored archived profile(s) the live accounts.toml lists: {}",
            healed.join(", ")
        ));
        return Ok(CutoverSweep::Healed);
    }

    if let Some(dirs) = staged_dirs.as_ref() {
        // State 2: complete the interrupted cutover from the staging tree.
        if dirs.is_empty() {
            return Err("interrupted cutover: staging accounts.toml lists no profiles".into());
        }
        for d in dirs {
            let staged = staging_accounts.join(d);
            let installed = accounts_root.join(d);
            if staged.is_dir() {
                move_path(&staged, &installed)?;
            } else if !installed.is_dir() {
                return Err(format!(
                    "interrupted cutover: staged profile {d} is neither in staging nor installed"
                ));
            }
        }
        move_path(&staging_toml, &live_toml)?;
        // The archival was interrupted mid-wrap-move: finish it, or a stale
        // wrap would respawn a keyed sidecar over standard storage.
        archive_wraps(data_dir, &legacy_dir)?;
        db_key::write_storage_mode(data_dir, StorageMode::Standard)?;
        let _ = std::fs::remove_dir_all(data_dir.join("standard-migration-staging"));
        crate::log(&format!(
            "interrupted cutover completed from the staging tree ({} profile(s)); the old encrypted profiles stay in {} until deleted explicitly",
            dirs.len(),
            legacy_dir.display()
        ));
        Ok(CutoverSweep::Completed)
    } else {
        // State 3: the new state cannot be completed — roll back.
        rollback_interrupted_cutover(data_dir, &accounts_root, &legacy_dir)?;
        Ok(CutoverSweep::RolledBack)
    }
}

/// Roll an interrupted cutover back to the archived encrypted profiles.
/// Every archived piece (profile dirs, `accounts.toml`, key wraps) goes back
/// to where the keyed boot expects it; the archive dir is removed only when
/// ALL of it was restored — it may be the only copy of the old encrypted
/// profiles (non-destructive invariant, #889).
#[cfg(not(target_os = "android"))]
fn rollback_interrupted_cutover(
    data_dir: &Path,
    accounts_root: &Path,
    legacy_dir: &Path,
) -> Result<(), String> {
    let mut errors: Vec<String> = Vec::new();
    let mut restored = 0usize;
    if let Ok(entries) = std::fs::read_dir(legacy_dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if !p.is_dir() {
                continue; // meta files and unrecognized leftovers stay put
            }
            let Some(name) = p.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            let dst = accounts_root.join(name);
            if dst.exists() {
                continue; // already restored (e.g. by the in-process rollback)
            }
            match move_path(&p, &dst) {
                Ok(()) => restored += 1,
                Err(e) => errors.push(e),
            }
        }
    }
    let mut toml_restored = false;
    if legacy_dir.join("accounts.toml").is_file() {
        match move_path(
            &legacy_dir.join("accounts.toml"),
            &accounts_root.join("accounts.toml"),
        ) {
            Ok(()) => {
                toml_restored = true;
                restored += 1;
            }
            Err(e) => errors.push(e),
        }
    }
    if let Err(e) = restore_wraps(legacy_dir, data_dir) {
        errors.push(e);
    }
    // The encrypted profiles are live again: make the mode marker say so,
    // whatever resolution would otherwise guess from the half-moved tree.
    if let Err(e) = db_key::write_storage_mode(data_dir, StorageMode::VeltaEncrypted) {
        errors.push(format!("revert storage mode marker: {e}"));
    }
    if !errors.is_empty() {
        return Err(format!(
            "interrupted cutover rollback was INCOMPLETE: {}; the archive at {} was kept (it may be the only copy of the old encrypted profiles)",
            errors.join("; "),
            legacy_dir.display()
        ));
    }
    if !toml_restored {
        // Unreachable from real crash points (the toml moves to the archive
        // before any new profile moves in); if it happens, the account list
        // cannot be rebuilt — say so instead of silently booting empty.
        return Err(format!(
            "interrupted cutover rollback: no accounts.toml in the archive at {}; the archived profiles were restored but the account list must be rebuilt manually",
            legacy_dir.display()
        ));
    }
    match std::fs::remove_dir(legacy_dir) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => {
            return Err(format!(
                "interrupted cutover rolled back but the emptied archive dir could not be removed: {e}"
            ));
        }
    }
    crate::log(&format!(
        "interrupted cutover rolled back to the encrypted profiles ({restored} piece(s) restored); re-run the conversion when ready"
    ));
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
    let result = convert_to_standard_storage_inner(app.clone()).await;
    if result.is_err() {
        // The core's IO was quiesced for the export window (#889 review,
        // P2-4): an aborted migration hands the live (keyed) sidecar back to
        // the user with IO running again. Best-effort — a failed resume is
        // logged and the next app restart re-arms IO anyway.
        resume_sidecar_io(&app).await;
    }
    result
}

/// Resume mail IO after [`stop_io_for_all_accounts`] quiesced it. Best-effort.
#[cfg(not(target_os = "android"))]
async fn resume_sidecar_io(app: &tauri::AppHandle) {
    if let Err(e) =
        crate::sidecar_call(app, "start_io_for_all_accounts", serde_json::json!([])).await
    {
        crate::log(&format!("storage migration: resume core IO failed: {e}"));
    }
}

#[cfg(not(target_os = "android"))]
async fn convert_to_standard_storage_inner(
    app: tauri::AppHandle,
) -> Result<MigrationReport, String> {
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

    // #889 review (P2-4): the keyed sidecar resumes IO between the export
    // calls — anything delivered after an account's export would land only
    // in the legacy archive. Stop IO for the export→cutover window: the
    // cutover respawns the sidecar anyway and every abort path resumes IO
    // (see [`convert_to_standard_storage`]). Local outgoing messages
    // composed during the window are outside what the core can pause — a
    // known, documented gap of the non-destructive flow.
    if let Err(e) =
        crate::sidecar_call(&app, "stop_io_for_all_accounts", serde_json::json!([])).await
    {
        crate::log(&format!("storage migration: could not quiesce core IO: {e}"));
    }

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
        // #889 review (P2-3): number_of_chat_messages counts device-chat
        // messages too (get_unblocked_msg_cnt), while the restored profile
        // drops ALL device messages (import_backup runs
        // delete_and_reset_all_device_msgs). A profile with more than the
        // one encrypted-db notice (error notices, welcome texts) broke the
        // old `- 1` slack and aborted the conversion forever. Count the
        // source's device messages with the same visibility the device chat
        // has (non-hidden rows, like get_chat_msgs_ext) instead of assuming.
        let device_msg_count: i64 = match crate::sidecar_call(
            &app,
            "get_chat_id_by_contact_id",
            serde_json::json!([id, DEVICE_CONTACT_ID]),
        )
        .await
        .ok()
        .and_then(|v| v.as_u64())
        {
            Some(chat_id) => crate::sidecar_call(
                &app,
                "get_message_ids",
                serde_json::json!([id, chat_id, false, false]),
            )
            .await
            .and_then(|v| {
                v.as_array()
                    .map(|a| a.len() as i64)
                    .ok_or_else(|| "get_message_ids returned no array".to_string())
            })
            .map_err(|e| format!("count device messages of profile {id}: {e}"))?,
            // No device chat: no device messages.
            None => 0,
        };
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
            device_msg_count,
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
                    // The restored profile drops ALL device messages
                    // (import_backup runs delete_and_reset_all_device_msgs),
                    // so compare against the source's non-device count —
                    // however many device notices the profile history holds
                    // (#889 review, P2-3).
                    user_msg_count: (snap.msg_count - snap.device_msg_count).max(0),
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
        // The swap's in-process rollback is checked but each step can still
        // fail; the sweep deterministically finishes (or undoes) whatever it
        // left half-done BEFORE the recovery boot reads the filesystem.
        match sweep_interrupted_cutover(&data_dir) {
            Ok(s) => crate::log(&format!("post-cutover-failure sweep: {s:?}")),
            Err(e) => crate::log(&format!("post-cutover-failure sweep failed: {e}")),
        }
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
    // The page reloads and re-arms IO on its own; start it here too so the
    // window before that reload already syncs (#889 review, P2-4).
    resume_sidecar_io(&app).await;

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

    const DEK: &str = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";
    const OLD_TOML: &str = "[[accounts]]\nid = 1\ndir = \"old-uuid\"\n";
    const NEW_TOML: &str = "[[accounts]]\nid = 1\ndir = \"new-uuid\"\n";

    fn tmpdir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "velta-smig-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// Plant the pre-cutover layout: one old encrypted profile in the
    /// accounts root (shallow layout, what `accounts_root_from` resolves
    /// without a nested toml) with its toml and a PIN wrap in the data dir.
    fn plant_old_layout(dir: &Path) {
        std::fs::create_dir_all(dir.join("old-uuid")).unwrap();
        std::fs::write(dir.join("old-uuid/dc.db"), b"old-encrypted").unwrap();
        std::fs::write(dir.join("accounts.toml"), OLD_TOML).unwrap();
        db_key::pin_wrap_write(&db_key::pin_wrap_path(dir), "123456", DEK).unwrap();
    }

    /// Plant one verified staged profile with its toml.
    fn plant_staging(dir: &Path) -> PathBuf {
        let staging_accounts = dir.join("standard-migration-staging").join("accounts");
        std::fs::create_dir_all(staging_accounts.join("new-uuid")).unwrap();
        std::fs::write(staging_accounts.join("new-uuid/dc.db"), b"new-standard").unwrap();
        std::fs::write(staging_accounts.join("accounts.toml"), NEW_TOML).unwrap();
        staging_accounts
    }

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

    /// #889 review (P1-1): the cutover must archive the DESKTOP wrap family
    /// (`dbkey.wrap` + `.attempts`/`.wait` side files + the Hello wrap) as
    /// well as the Android names — with a PIN set, the wrap is the ONLY copy
    /// of the DEK, and one left behind respawns a keyed sidecar over the
    /// now-plaintext databases (locked profile).
    #[test]
    fn swap_archives_every_wrap_family_file() {
        let dir = tmpdir("wraps");
        let legacy = db_key::legacy_encrypted_dir(&dir);
        plant_old_layout(&dir);
        let staging_accounts = plant_staging(&dir);

        for name in [
            "dbkey.wrap.attempts",
            "dbkey.wrap.wait",
            "dbkey.wrap.hello",
            "dbkey.pin.wrap",
            "dbkey.pin.cnt",
            "dbkey.pin.wait",
        ] {
            std::fs::write(dir.join(name), b"wrap-bytes").unwrap();
        }

        swap_accounts_preserving_legacy(
            &dir,
            &dir,
            &staging_accounts,
            &legacy,
            &["alice@example.org".into()],
        )
        .unwrap();

        for name in WRAP_FAMILY_FILES {
            assert!(legacy.join(name).is_file(), "{name} must be archived");
            assert!(!dir.join(name).exists(), "{name} must not stay in the data dir");
        }
        // Nothing is left for a keyed respawn to latch onto.
        assert!(!db_key::pin_locked(&dir));
        // The old encrypted profile is still preserved.
        assert_eq!(
            std::fs::read(legacy.join("old-uuid/dc.db")).unwrap(),
            b"old-encrypted"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// #889 review (P3): an install failure rolls EVERYTHING back — original
    /// profile, toml and wraps live again, archive gone — and the error says
    /// "rolled back cleanly" only because it truly was.
    #[test]
    fn failed_install_rolls_back_cleanly_and_says_so() {
        let dir = tmpdir("rollback-ok");
        let legacy = db_key::legacy_encrypted_dir(&dir);
        plant_old_layout(&dir);
        let staging_accounts = plant_staging(&dir);
        // Block the install: a non-empty directory occupies the new
        // profile's target name (a rename onto an existing directory fails
        // on every platform — an empty one only on Windows).
        std::fs::create_dir_all(dir.join("new-uuid")).unwrap();
        std::fs::write(dir.join("new-uuid/occupied"), b"occupied").unwrap();

        let err = swap_accounts_preserving_legacy(
            &dir,
            &dir,
            &staging_accounts,
            &legacy,
            &["alice@example.org".into()],
        )
        .unwrap_err();
        assert!(err.contains("rolled back cleanly"), "{err}");

        // The original encrypted state is live again, byte for byte.
        assert_eq!(
            std::fs::read(dir.join("old-uuid/dc.db")).unwrap(),
            b"old-encrypted"
        );
        assert_eq!(std::fs::read(dir.join("accounts.toml")).unwrap(), OLD_TOML.as_bytes());
        assert!(db_key::pin_locked(&dir), "wrap restored to the data dir");
        // Nothing is left half-installed, and the staged copy survived for
        // the staging cleanup.
        assert!(staging_accounts.join("new-uuid/dc.db").is_file());
        assert!(!legacy.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// #889 review (P3): a rollback step that FAILS must keep the archive
    /// dir (never delete un-proven) and the error must say so — never claim
    /// a clean rollback.
    #[test]
    fn failed_rollback_keeps_the_archive_and_says_so() {
        let dir = tmpdir("rollback-bad");
        let legacy = db_key::legacy_encrypted_dir(&dir);
        plant_old_layout(&dir);
        let staging_accounts = plant_staging(&dir);
        // A DIRECTORY occupies the toml path: the install's final rename
        // fails on it, and the rollback's remove_file fails on it too — one
        // deterministic way to leave a rollback step failing.
        std::fs::remove_file(dir.join("accounts.toml")).unwrap();
        std::fs::create_dir_all(dir.join("accounts.toml")).unwrap();

        let err = swap_accounts_preserving_legacy(
            &dir,
            &dir,
            &staging_accounts,
            &legacy,
            &["alice@example.org".into()],
        )
        .unwrap_err();
        assert!(err.contains("INCOMPLETE"), "{err}");
        assert!(err.contains(&legacy.display().to_string()), "{err}");

        // The archive dir was NOT deleted (the rollback was not proven).
        assert!(legacy.is_dir(), "archive must be kept on a failed rollback");
        // The old encrypted profile was never archived here (its toml was a
        // directory at parse time) — it stayed in the accounts root, intact.
        assert_eq!(
            std::fs::read(dir.join("old-uuid/dc.db")).unwrap(),
            b"old-encrypted"
        );
        // The wrap came back: the keyed boot path finds its key root again.
        assert!(db_key::pin_locked(&dir));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// #889 review (P1-2), crash state: the old side is fully archived, the
    /// accounts root has NO accounts.toml, and the staging tree still holds
    /// its toml → the sweep COMPLETES the cutover (the staged profiles were
    /// verified before it began), finishing the wrap archival that was
    /// interrupted mid-move.
    #[test]
    fn sweep_completes_a_cutover_interrupted_before_the_install() {
        let dir = tmpdir("sweep-complete");
        let legacy = db_key::legacy_encrypted_dir(&dir);
        // Crash point: old profile + toml in the archive, a wrap still in
        // the data dir (archival interrupted), accounts root empty, staging
        // intact.
        std::fs::create_dir_all(legacy.join("old-uuid")).unwrap();
        std::fs::write(legacy.join("old-uuid/dc.db"), b"old-encrypted").unwrap();
        std::fs::write(legacy.join("accounts.toml"), OLD_TOML).unwrap();
        std::fs::write(dir.join("dbkey.wrap"), b"wrap").unwrap();
        plant_staging(&dir);

        let outcome = sweep_interrupted_cutover(&dir).unwrap();
        assert_eq!(outcome, CutoverSweep::Completed);

        // The new state is live and complete.
        assert_eq!(
            std::fs::read(dir.join("new-uuid/dc.db")).unwrap(),
            b"new-standard"
        );
        assert_eq!(std::fs::read(dir.join("accounts.toml")).unwrap(), NEW_TOML.as_bytes());
        // Wrap archival finished: nothing keyed can respawn over standard
        // storage.
        assert!(!dir.join("dbkey.wrap").exists());
        assert!(legacy.join("dbkey.wrap").is_file());
        assert_eq!(
            velta_dbkey::read_storage_mode(&dir),
            Some(db_key::StorageMode::Standard)
        );
        assert!(!dir.join("standard-migration-staging").exists());
        // The old encrypted profiles stay preserved (never auto-deleted).
        assert_eq!(
            std::fs::read(legacy.join("old-uuid/dc.db")).unwrap(),
            b"old-encrypted"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// #889 review (P1-2), crash state: killed mid-install — one staged
    /// profile already moved into the root, another (and the toml) still in
    /// staging → the sweep completes with the remaining pieces.
    #[test]
    fn sweep_completes_a_cutover_interrupted_mid_install() {
        let dir = tmpdir("sweep-mid");
        let legacy = db_key::legacy_encrypted_dir(&dir);
        std::fs::create_dir_all(&legacy).unwrap();
        let staging_accounts = plant_staging(&dir);
        std::fs::write(legacy.join("accounts.toml"), OLD_TOML).unwrap();
        // A second staged profile; the staging toml lists both.
        std::fs::create_dir_all(staging_accounts.join("new-two")).unwrap();
        std::fs::write(staging_accounts.join("new-two/dc.db"), b"new-two-standard").unwrap();
        std::fs::write(
            staging_accounts.join("accounts.toml"),
            "[[accounts]]\nid = 1\ndir = \"new-uuid\"\n[[accounts]]\nid = 2\ndir = \"new-two\"\n",
        )
        .unwrap();
        // new-uuid is already installed; no live toml yet.
        std::fs::rename(staging_accounts.join("new-uuid"), dir.join("new-uuid")).unwrap();

        let outcome = sweep_interrupted_cutover(&dir).unwrap();
        assert_eq!(outcome, CutoverSweep::Completed);
        assert_eq!(
            std::fs::read(dir.join("new-uuid/dc.db")).unwrap(),
            b"new-standard"
        );
        assert_eq!(
            std::fs::read(dir.join("new-two/dc.db")).unwrap(),
            b"new-two-standard"
        );
        assert_eq!(
            std::fs::read(dir.join("accounts.toml")).unwrap(),
            "[[accounts]]\nid = 1\ndir = \"new-uuid\"\n[[accounts]]\nid = 2\ndir = \"new-two\"\n".as_bytes(),
        );
        assert!(!dir.join("standard-migration-staging/accounts/accounts.toml").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// #889 review (P1-2), crash state: the staging tree is gone (e.g. a
    /// partial in-process rollback followed by its cleanup) and the accounts
    /// root has no accounts.toml → the sweep ROLLS BACK to the archived
    /// encrypted profiles, wraps included.
    #[test]
    fn sweep_rolls_back_when_the_staging_tree_is_gone() {
        let dir = tmpdir("sweep-rollback");
        let legacy = db_key::legacy_encrypted_dir(&dir);
        std::fs::create_dir_all(legacy.join("old-uuid")).unwrap();
        std::fs::write(legacy.join("old-uuid/dc.db"), b"old-encrypted").unwrap();
        std::fs::write(legacy.join("accounts.toml"), OLD_TOML).unwrap();
        std::fs::write(legacy.join("dbkey.wrap"), b"wrap").unwrap();
        // No staging at all; no live toml.
        assert!(!dir.join("accounts.toml").exists());

        let outcome = sweep_interrupted_cutover(&dir).unwrap();
        assert_eq!(outcome, CutoverSweep::RolledBack);

        // The pre-migration state is live again.
        assert_eq!(
            std::fs::read(dir.join("old-uuid/dc.db")).unwrap(),
            b"old-encrypted"
        );
        assert_eq!(std::fs::read(dir.join("accounts.toml")).unwrap(), OLD_TOML.as_bytes());
        assert!(db_key::pin_locked(&dir), "wrap restored to the data dir");
        assert_eq!(
            velta_dbkey::read_storage_mode(&dir),
            Some(db_key::StorageMode::VeltaEncrypted)
        );
        // The archive is gone — it held nothing else.
        assert!(!legacy.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// #889 review (P1-2), crash state: killed mid-archival — the old toml
    /// is still live but one of the profiles it lists already moved into the
    /// archive → the sweep restores it (otherwise the core would create a
    /// fresh empty profile over the missing dir).
    #[test]
    fn sweep_restores_a_listed_profile_left_in_the_archive() {
        let dir = tmpdir("sweep-heal");
        let legacy = db_key::legacy_encrypted_dir(&dir);
        std::fs::create_dir_all(&legacy).unwrap();
        plant_old_layout(&dir);
        // old-uuid was already archived; the toml still lists it.
        std::fs::rename(dir.join("old-uuid"), legacy.join("old-uuid")).unwrap();

        let outcome = sweep_interrupted_cutover(&dir).unwrap();
        assert_eq!(outcome, CutoverSweep::Healed);
        assert_eq!(
            std::fs::read(dir.join("old-uuid/dc.db")).unwrap(),
            b"old-encrypted"
        );
        assert_eq!(std::fs::read(dir.join("accounts.toml")).unwrap(), OLD_TOML.as_bytes());
        assert!(!legacy.join("old-uuid").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A COMPLETED migration's archive (old uuid dirs that the live toml
    /// does not list) is left exactly alone, and a healthy install is a
    /// no-op.
    #[test]
    fn sweep_leaves_a_completed_migration_alone() {
        let dir = tmpdir("sweep-clean");
        let legacy = db_key::legacy_encrypted_dir(&dir);
        std::fs::create_dir_all(legacy.join("old-uuid")).unwrap();
        std::fs::write(legacy.join("old-uuid/dc.db"), b"old-encrypted").unwrap();
        std::fs::write(legacy.join("migration-meta.json"), "{\"created_at\":\"1\"}").unwrap();
        std::fs::create_dir_all(dir.join("new-uuid")).unwrap();
        std::fs::write(dir.join("new-uuid/dc.db"), b"new-standard").unwrap();
        std::fs::write(dir.join("accounts.toml"), NEW_TOML).unwrap();
        db_key::write_storage_mode(&dir, db_key::StorageMode::Standard).unwrap();

        let outcome = sweep_interrupted_cutover(&dir).unwrap();
        assert_eq!(outcome, CutoverSweep::Clean);
        assert_eq!(
            std::fs::read(dir.join("new-uuid/dc.db")).unwrap(),
            b"new-standard"
        );
        assert!(legacy.join("old-uuid/dc.db").is_file(), "archive untouched");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// B6 nested layout: live `accounts.toml` missing on `<data_dir>/accounts/`.
    /// The sweep must place staged profiles and the toml INSIDE the nested
    /// root, never in the outer wrap dir, so the post-sweep boot resolves the
    /// same core root.
    #[test]
    fn sweep_nested_completes_before_install() {
        let dir = tmpdir("sweep-nested-pre");
        let nested_root = dir.join("accounts");
        std::fs::create_dir_all(&nested_root).unwrap();
        let legacy = db_key::legacy_encrypted_dir(&dir);
        std::fs::create_dir_all(legacy.join("old-uuid")).unwrap();
        std::fs::write(legacy.join("old-uuid/dc.db"), b"old-encrypted").unwrap();
        std::fs::write(legacy.join("accounts.toml"), OLD_TOML).unwrap();
        std::fs::write(dir.join("dbkey.wrap"), b"wrap").unwrap();
        plant_staging(&dir);

        let outcome = sweep_interrupted_cutover(&dir).unwrap();
        assert_eq!(outcome, CutoverSweep::Completed);

        assert_eq!(
            std::fs::read(nested_root.join("new-uuid/dc.db")).unwrap(),
            b"new-standard"
        );
        assert_eq!(std::fs::read(nested_root.join("accounts.toml")).unwrap(), NEW_TOML.as_bytes());
        assert!(!dir.join("new-uuid").exists(), "staged profile not placed in outer wrap dir");
        assert!(!dir.join("accounts.toml").exists(), "no shallow accounts.toml shadowing nested root");
        assert_eq!(crate::accounts_root_from(dir.clone()), nested_root);
        assert!(!dir.join("dbkey.wrap").exists());
        assert!(legacy.join("dbkey.wrap").is_file());
        assert_eq!(velta_dbkey::read_storage_mode(&dir), Some(db_key::StorageMode::Standard));
        assert!(!dir.join("standard-migration-staging").exists());
        assert_eq!(std::fs::read(legacy.join("old-uuid/dc.db")).unwrap(), b"old-encrypted");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// B6 nested layout, mid-install: one staged uuid already inside the
    /// nested root, one still staged, no live toml — previously errored with
    /// "staged profile ... is neither in staging nor installed".
    #[test]
    fn sweep_nested_completes_mid_install() {
        let dir = tmpdir("sweep-nested-mid");
        let nested_root = dir.join("accounts");
        let legacy = db_key::legacy_encrypted_dir(&dir);
        std::fs::create_dir_all(&nested_root).unwrap();
        std::fs::create_dir_all(&legacy).unwrap();
        std::fs::write(legacy.join("accounts.toml"), OLD_TOML).unwrap();
        let staging_accounts = plant_staging(&dir);
        std::fs::create_dir_all(staging_accounts.join("new-two")).unwrap();
        std::fs::write(staging_accounts.join("new-two/dc.db"), b"new-two-standard").unwrap();
        std::fs::write(
            staging_accounts.join("accounts.toml"),
            "[[accounts]]\nid = 1\ndir = \"new-uuid\"\n[[accounts]]\nid = 2\ndir = \"new-two\"\n",
        )
        .unwrap();
        std::fs::rename(staging_accounts.join("new-uuid"), nested_root.join("new-uuid")).unwrap();

        let outcome = sweep_interrupted_cutover(&dir).unwrap();
        assert_eq!(outcome, CutoverSweep::Completed);
        assert_eq!(std::fs::read(nested_root.join("new-uuid/dc.db")).unwrap(), b"new-standard");
        assert_eq!(std::fs::read(nested_root.join("new-two/dc.db")).unwrap(), b"new-two-standard");
        assert!(!dir.join("new-uuid").exists() && !dir.join("new-two").exists());
        assert!(nested_root.join("accounts.toml").is_file());
        assert_eq!(crate::accounts_root_from(dir.clone()), nested_root);
        assert!(!dir.join("standard-migration-staging/accounts/accounts.toml").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// B6 nested layout, State 3 rollback (staging gone): archived uuids and
    /// toml go back into the nested root, wraps back to the shallow data dir.
    #[test]
    fn sweep_nested_rolls_back_when_staging_gone() {
        let dir = tmpdir("sweep-nested-rollback");
        let nested_root = dir.join("accounts");
        std::fs::create_dir_all(&nested_root).unwrap();
        let legacy = db_key::legacy_encrypted_dir(&dir);
        std::fs::create_dir_all(legacy.join("old-uuid")).unwrap();
        std::fs::write(legacy.join("old-uuid/dc.db"), b"old-encrypted").unwrap();
        std::fs::write(legacy.join("accounts.toml"), OLD_TOML).unwrap();
        std::fs::write(legacy.join("dbkey.wrap"), b"wrap").unwrap();

        let outcome = sweep_interrupted_cutover(&dir).unwrap();
        assert_eq!(outcome, CutoverSweep::RolledBack);

        assert_eq!(std::fs::read(nested_root.join("old-uuid/dc.db")).unwrap(), b"old-encrypted");
        assert_eq!(std::fs::read(nested_root.join("accounts.toml")).unwrap(), OLD_TOML.as_bytes());
        assert!(!dir.join("old-uuid").exists() && !dir.join("accounts.toml").exists());
        assert_eq!(crate::accounts_root_from(dir.clone()), nested_root);
        assert!(db_key::pin_locked(&dir), "wrap restored to the shallow data dir");
        assert!(!legacy.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
