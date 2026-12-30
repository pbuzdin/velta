//! Shared plaintext → SQLCipher database migration core (Velta #178).
//!
//! One implementation of the file work both hosts used to carry as two
//! drifting copies (12-02 audit, finding 5): classify each
//! `<accounts>/<uuid>/dc.db` as plaintext / ours / foreign, convert it
//! (`sqlcipher_export` into `dc.db.enc`, verify integrity + `user_version`
//! + row counts, swap with the plaintext bytes kept as `*.bak` until a
//! later start proves the new file), roll an interrupted swap back, and —
//! before a backup is deleted — prove the live database descends from the
//! backup by IDENTITY, not row counts (counts shrink in real use: message
//! deletes, ephemeral housekeeping).
//!
//! Hosts keep their own policy: which roots to scan, what a key means
//! (keychain / PIN / Hello wrap / legacy rekey), and what to hand the core.
//! The `log` callback keeps crate output in the host's log channel.

use std::fs;
use std::path::{Path, PathBuf};

use rusqlite::Connection;

/// Tables whose row counts must survive the export (shell parity).
pub const COUNT_TABLES: [&str; 5] = ["msgs", "chats", "contacts", "config", "keypairs"];

/// Suffixes a migration backup may hide under, for the host's dir scans.
pub const PLAIN_BAK: &str = "plain.bak";

/// Marker written before a plaintext upgrade swap and removed as soon as the
/// new database is verified or may be handed to the core: from then on it can
/// hold data `plain.bak` lacks, so a rollback would lose it. Unlike `migrating`
/// (which lives only while the swap itself runs) it means "swapped, not yet
/// verified". It holds a fingerprint of the key, never the key, so a later
/// start rolls back only when it has that same key.
pub const VERIFYING: &str = "verifying";

/// Non-fingerprint payload in [`VERIFYING`]: the live encrypted db may be used
/// (never rolled back), but `plain.bak` failed verification and must never be
/// auto-pruned by the unmarked `Kind::Ours` branch. Never equals a key hash.
const KEEP_BAK_MARK: &str = "keep-backup";

/// Stable, non-reversible fingerprint of a DEK for the [`VERIFYING`] marker
/// (two salted FNV-1a 64 lanes; only used to recognise the same key).
fn key_fingerprint(key_hex: &str) -> String {
    let lane = |salt: u64| {
        let mut h: u64 = 0xcbf2_9ce4_8422_2325 ^ salt;
        for b in key_hex.trim().to_ascii_lowercase().bytes() {
            h ^= u64::from(b);
            h = h.wrapping_mul(0x0000_0100_0000_01b3);
        }
        h
    };
    format!("{:016x}{:016x}", lane(0), lane(0x9e37_79b9_7f4a_7c15))
}

fn write_verifying(db: &Path, key_hex: &str) -> std::io::Result<()> {
    let m = sibling(db, VERIFYING);
    fs::write(&m, key_fingerprint(key_hex).as_bytes())?;
    sync_file(&m)
}

/// True when `dc.db.verifying` exists and was written for this key.
fn verifying_for_key(db: &Path, key_hex: &str) -> bool {
    fs::read_to_string(sibling(db, VERIFYING))
        .map(|s| s.trim() == key_fingerprint(key_hex))
        .unwrap_or(false)
}

/// Durably removes both markers that allow a rollback to `plain.bak`.
/// Whatever blocks deleting the backup (directory permissions, an open
/// handle) can block this too, so an emptied marker counts as absent.
fn clear_markers(db: &Path) {
    let markers = [VERIFYING, "migrating"].map(|s| sibling(db, s));
    if !markers.iter().any(|m| m.exists()) {
        return;
    }
    for m in markers.iter().filter(|m| m.exists()) {
        if fs::remove_file(m).is_err() {
            let _ = fs::write(m, b"").and_then(|()| sync_file(m));
        }
    }
    sync_dir(db.parent().unwrap_or(Path::new(".")));
}

fn keep_bak_marked(db: &Path) -> bool {
    fs::read_to_string(sibling(db, VERIFYING))
        .map(|s| s.trim() == KEEP_BAK_MARK)
        .unwrap_or(false)
}

/// Replaces rollback-capable markers with the non-rollback [`KEEP_BAK_MARK`].
/// Writes existing marker files in place where possible, so a read-only
/// directory still updates them (`migrating` removal/truncate leaves it empty,
/// which `unfinished_swap` also treats as absent).
fn mark_keep_bak(db: &Path) -> bool {
    let m = sibling(db, VERIFYING);
    let wrote = fs::write(&m, KEEP_BAK_MARK.as_bytes()).and_then(|()| sync_file(&m)).is_ok();
    let mig = sibling(db, "migrating");
    if mig.exists() && fs::remove_file(&mig).is_err() {
        let _ = fs::write(&mig, b"").and_then(|()| sync_file(&mig));
    }
    sync_dir(db.parent().unwrap_or(Path::new(".")));
    wrote && keep_bak_marked(db)
}

/// A db we can classify.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    /// Opens without a key.
    Plain,
    /// Opens with our key (already migrated, or created keyed).
    Ours,
    /// Opens with neither — wrong or missing key. LOCKED, never touched.
    Foreign,
}

/// `dc.db` → `dc.db.<suffix>` in the same directory.
pub fn sibling(db: &Path, suffix: &str) -> PathBuf {
    let mut name = db.file_name().unwrap_or_default().to_os_string();
    name.push(format!(".{suffix}"));
    db.with_file_name(name)
}

/// SQLite's own companion of `db`: `dc.db` → `dc.db-wal` / `-shm` / `-journal`.
fn companion(db: &Path, suffix: &str) -> PathBuf {
    let mut name = db.file_name().unwrap_or_default().to_os_string();
    name.push(suffix);
    db.with_file_name(name)
}

/// Opens `path`, keyed with `key_hex` when given; true when a query succeeds.
pub fn opens(path: &Path, key_hex: Option<&str>) -> bool {
    let Ok(conn) = Connection::open(path) else {
        return false;
    };
    if let Some(hex) = key_hex {
        if conn
            .pragma_update(None, "key", format!("x'{hex}'"))
            .is_err()
        {
            return false;
        }
    }
    conn.query_row("SELECT count(*) FROM sqlite_master", [], |_| Ok(()))
        .is_ok()
}

/// Opens `path`, keyed with `key_hex` when given.
fn open_with(path: &Path, key_hex: Option<&str>) -> Result<Connection, String> {
    let conn = Connection::open(path).map_err(|e| format!("open failed: {e}"))?;
    if let Some(k) = key_hex {
        conn.pragma_update(None, "key", format!("x'{k}'"))
            .map_err(|e| format!("key failed: {e}"))?;
    }
    Ok(conn)
}

pub fn classify(path: &Path, key_hex: Option<&str>) -> Kind {
    if opens(path, None) {
        return Kind::Plain;
    }
    if key_hex.is_some_and(|k| opens(path, Some(k))) {
        return Kind::Ours;
    }
    Kind::Foreign
}

pub fn count(conn: &Connection, table: &str) -> Result<i64, String> {
    conn.query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get(0))
        .map_err(|e| format!("{table}: {e}"))
}

/// fsync a file (and on unix its directory) so a rename after it cannot
/// publish an empty or torn file after a power loss.
pub fn sync_file(path: &Path) -> std::io::Result<()> {
    // Windows: FlushFileBuffers refuses read-only handles (os error 5) —
    // open for writing or every migration fails its fsync step.
    fs::OpenOptions::new().write(true).open(path)?.sync_all()
}

pub fn sync_dir(dir: &Path) {
    #[cfg(unix)]
    if let Ok(d) = fs::File::open(dir) {
        let _ = d.sync_all();
    }
    #[cfg(not(unix))]
    let _ = dir; // Windows: no std directory fsync; the .bak covers it.
}

/// Every `<root>/<uuid>/dc.db` — including accounts whose `dc.db` is
/// missing but whose migration backup exists (a crash between the two swap
/// renames). `bak_siblings` lists the backup suffixes the host knows
/// (the desktop keeps `plain.bak`; the shim also keeps an `oldkey.bak`
/// from legacy rekeys).
pub fn account_dbs(accounts_root: &Path, bak_siblings: &[&str], log: &dyn Fn(&str)) -> Vec<PathBuf> {
    match fs::read_dir(accounts_root) {
        Ok(entries) => entries
            .flatten()
            .map(|e| e.path().join("dc.db"))
            .filter(|db| {
                db.is_file() || bak_siblings.iter().any(|s| sibling(db, s).is_file())
            })
            .collect(),
        Err(e) => {
            log(&format!("cannot read {}: {e}", accounts_root.display()));
            Vec::new()
        }
    }
}

/// Export `db` (opened with `src_key`, plaintext when None) into a copy
/// under `key_hex`, verify it, and swap it in; the source stays as
/// `<db>.<bak_suffix>` until the caller proves the new file holds the
/// same data (see [`bak_superseded`] and [`finish_plaintext_upgrade`]).
/// Any failure leaves the source in place. Covers both migrations (`src_key = None`, `plain.bak` /
/// `migrating`) and rekeys (`src_key = Some(old)`, `oldkey.bak` /
/// `rekeying`).
pub fn convert(
    db: &Path,
    src_key: Option<&str>,
    key_hex: &str,
    bak_suffix: &str,
    marker_suffix: &str,
    log: &dyn Fn(&str),
) -> Result<(), String> {
    let key = format!("x'{key_hex}'");
    let enc = sibling(db, "enc");
    let _ = fs::remove_file(&enc);

    // std::fs::rename REPLACES an existing backup on Windows and Unix, so
    // the swap below must never run over a backup the live database does not
    // provably descend from. The core can have recreated a fresh dc.db after
    // a crash lost the live file (restore rename failed once, #962):
    // exporting that fresh db over the real backup would destroy the only
    // plaintext copy. Refuse before touching anything — the migration
    // retries next start with both files intact. A backup that never held
    // an identity has nothing of value in it and is replaced regardless
    // (same rule as [`bak_superseded`]).
    let bak = sibling(db, bak_suffix);
    if bak.exists() {
        let (bak_addr, bak_keys) = db_identity(&bak, src_key)?;
        if bak_addr.is_some() || !bak_keys.is_empty() {
            let live = db_identity(db, src_key)?;
            if live != (bak_addr, bak_keys) {
                return Err(format!(
                    "refusing to replace existing {}: the live database does not descend from it",
                    bak.display()
                ));
            }
        }
    }

    let run = || -> Result<(), String> {
        let plain = open_with(db, src_key)?;
        plain
            .execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")
            .map_err(|e| format!("checkpoint failed: {e}"))?;
        plain
            .execute(
                "ATTACH DATABASE ? AS enc KEY ?",
                rusqlite::params![enc.to_string_lossy(), key],
            )
            .map_err(|e| format!("attach failed: {e}"))?;
        if let Err(e) = plain.execute_batch("SELECT sqlcipher_export('enc');") {
            let _ = plain.execute_batch("DETACH DATABASE enc;");
            return Err(format!("sqlcipher_export failed: {e}"));
        }
        plain
            .execute_batch("DETACH DATABASE enc;")
            .map_err(|e| format!("detach failed: {e}"))?;
        let user_version: i64 = plain
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        drop(plain);

        let v = Connection::open(&enc).map_err(|e| format!("reopen enc failed: {e}"))?;
        v.pragma_update(None, "key", &key)
            .map_err(|e| format!("key on enc failed: {e}"))?;
        let integrity: String = v
            .query_row("PRAGMA integrity_check", [], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        if integrity != "ok" {
            return Err(format!("integrity_check on enc: {integrity}"));
        }
        let enc_version: i64 = v
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        if enc_version != user_version {
            v.pragma_update(None, "user_version", user_version)
                .map_err(|e| format!("user_version copy failed: {e}"))?;
        }
        for table in COUNT_TABLES {
            let plain_n = count(&open_with(db, src_key)?, table)?;
            let enc_n = count(&v, table)?;
            if plain_n != enc_n {
                return Err(format!("row count mismatch on {table}: {plain_n} vs {enc_n}"));
            }
        }
        drop(v);
        // The last close removes the source WAL. Frames still in it mean
        // another connection is open: they would be replayed into the
        // encrypted file after the swap, and the backup would lack them.
        if fs::metadata(companion(db, "-wal")).is_ok_and(|m| m.len() > 0) {
            return Err("database is still in use (WAL not checkpointed)".to_string());
        }
        Ok(())
    };

    if let Err(e) = run().and_then(|()| sync_file(&enc).map_err(|e| format!("fsync enc failed: {e}"))) {
        let _ = fs::remove_file(&enc);
        return Err(e);
    }
    let dir = db.parent().unwrap_or(Path::new("."));

    let marker = sibling(db, marker_suffix);
    if let Err(e) = fs::write(&marker, b"1").and_then(|()| sync_file(&marker)) {
        let _ = fs::remove_file(&enc);
        return Err(format!("marker write failed: {e}"));
    }
    let bak = sibling(db, bak_suffix);
    let swapped = fs::rename(db, &bak).is_ok()
        && match fs::rename(&enc, db) {
            Ok(()) => true,
            Err(e) => {
                log(&format!("second rename failed, restoring backup: {e}"));
                let _ = fs::rename(&bak, db);
                false
            }
        };
    sync_dir(dir);
    if !swapped {
        let _ = fs::remove_file(&enc);
        let _ = fs::remove_file(&marker);
        return Err("swap failed".to_string());
    }
    let _ = fs::remove_file(&marker);
    let _ = fs::remove_file(companion(db, "-wal"));
    let _ = fs::remove_file(companion(db, "-shm"));
    Ok(())
}

/// Same-boot finish of a plaintext → SQLCipher upgrade (#916): re-open the
/// newly swapped `dc.db` with the DEK, check it structurally
/// (`PRAGMA quick_check(1)`, cheap even on multi-GB databases) and prove by
/// identity that it descends from `dc.db.plain.bak`, fsync the file and its
/// directory, then delete the plaintext backup right away instead of
/// leaving it on disk until a later start. The [`VERIFYING`] marker goes
/// first: a backup that cannot be deleted is stale from here on.
///
/// On a failed verification or fsync the plaintext backup is restored (the
/// encrypted copy is quarantined as `dc.db.locked-<ts>`, never deleted) and
/// the account is plaintext again, so the next start retries the migration.
/// A crash anywhere before the backup is deleted leaves `plain.bak` (and
/// usually the marker) for the next start, which re-runs this function on
/// `Kind::Ours` (while the live db still descends from the backup) to verify
/// and prune it, or recovers it after a failed swap.
pub fn finish_plaintext_upgrade(db: &Path, key_hex: &str, log: &dyn Fn(&str)) -> Result<(), String> {
    let bak = sibling(db, PLAIN_BAK);
    let marker = sibling(db, "migrating");
    let dir = db.parent().unwrap_or(Path::new("."));

    let verify = || -> Result<(), String> {
        let enc = open_with(db, Some(key_hex))?;
        let check: String = enc
            .query_row("PRAGMA quick_check(1)", [], |r| r.get(0))
            .map_err(|e| format!("quick_check on encrypted db: {e}"))?;
        if check != "ok" {
            return Err(format!("quick_check on encrypted db: {check}"));
        }
        // Nothing has written to the new db yet, so the export's row counts
        // must still match the plaintext source exactly.
        if bak.exists() {
            let plain = open_with(&bak, None)?;
            for table in COUNT_TABLES {
                let (a, b) = (count(&plain, table)?, count(&enc, table)?);
                if a != b {
                    return Err(format!("row count mismatch on {table}: {a} vs {b}"));
                }
            }
        }
        drop(enc);
        if bak.exists() {
            bak_superseded(db, &bak, None, key_hex)?;
        }
        sync_file(db).map_err(|e| format!("fsync encrypted db failed: {e}"))
    };

    if let Err(e) = verify() {
        let rollback = if bak.exists() && opens(&bak, None) {
            match rollback_unfinished(db, &bak, &marker, log) {
                Ok(()) => {
                    clear_markers(db);
                    sync_dir(dir);
                    return Err(format!("verification failed ({e}); restored the plaintext database"));
                }
                Err(r) => format!("; rollback failed: {r}"),
            }
        } else {
            String::new()
        };
        // Not rolled back. If the encrypted db opens, the core may write to
        // it this session: it must never be rolled back later, and the
        // unverified `plain.bak` must survive so it is not pruned on identity
        // alone. Keep a non-rollback marker that blocks backup pruning.
        if opens(db, Some(key_hex)) {
            if bak.exists() {
                if !mark_keep_bak(db) {
                    clear_markers(db);
                }
            } else {
                clear_markers(db);
            }
        }
        return Err(format!("verification failed ({e}){rollback}"));
    }
    sync_dir(dir);
    clear_markers(db);
    if bak.exists() {
        // Verified: the encrypted db is the live one. A backup that cannot
        // be deleted now is pruned by the next start's identity check.
        if let Err(e) = fs::remove_file(&bak) {
            log(&format!("could not remove {}: {e}; the next start retries", bak.display()));
        }
        sync_dir(dir);
    }
    if !bak.exists() {
        log(&format!("verified {} and removed its plaintext backup", db.display()));
    }
    Ok(())
}

/// Interrupted-migration rollback, only reached with the marker present.
/// The unreadable live file is quarantined, never deleted; errors surface.
/// Its WAL / journal goes with it: SQLite would replay a valid one into the
/// restored backup and overwrite it with ciphertext. They move first, so a
/// crash in between cannot leave them beside the backup.
pub fn rollback_unfinished(db: &Path, bak: &Path, marker: &Path, log: &dyn Fn(&str)) -> Result<(), String> {
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let locked = sibling(db, &format!("locked-{ts}"));
    let moves: Vec<_> = ["-wal", "-shm", "-journal", ""]
        .iter()
        .map(|s| (companion(db, s), companion(&locked, s)))
        .filter(|(from, _)| from.exists())
        .collect();
    let undo = || {
        for (from, to) in moves.iter().rev().filter(|(from, _)| !from.exists()) {
            let _ = fs::rename(to, from);
        }
    };
    for (from, to) in &moves {
        if let Err(e) = fs::rename(from, to) {
            undo();
            return Err(format!("quarantine: {e}"));
        }
    }
    if let Err(e) = fs::rename(bak, db) {
        undo();
        return Err(format!("restore backup: {e}"));
    }
    let _ = fs::remove_file(marker);
    log(&format!("rolled back unfinished migration; live db kept as {}", locked.display()));
    Ok(())
}

/// Only "no row" and "no such table/column" (SQLITE_ERROR) mean "this
/// database holds no identity". Any other failure (not a database, wrong
/// key, busy, I/O, corrupt) means the file could not be READ, which proves
/// nothing: keep the backup instead of deleting it as identityless.
fn absent<T: Default>(r: rusqlite::Result<T>) -> Result<T, String> {
    match r {
        Ok(v) => Ok(v),
        Err(rusqlite::Error::QueryReturnedNoRows) => Ok(T::default()),
        // Prepare errors (no such table/column) arrive as SqlInputError.
        Err(rusqlite::Error::SqliteFailure(e, _))
        | Err(rusqlite::Error::SqlInputError { error: e, .. })
            if e.code == rusqlite::ErrorCode::Unknown =>
        {
            Ok(T::default())
        }
        Err(e) => Err(format!("cannot read identity: {e}")),
    }
}

/// The identity of the account a database holds: address and OpenPGP key
/// material. [`None`]/empty means the database holds no identity (fresh or
/// near-empty). Read failures surface — an unreadable database proves
/// nothing, see [`absent`].
fn db_identity(path: &Path, key_hex: Option<&str>) -> Result<(Option<String>, String), String> {
    let conn = open_with(path, key_hex)?;
    let addr = absent(conn.query_row(
        "SELECT value FROM config WHERE keyname='addr'",
        [],
        |r| r.get::<_, Option<String>>(0),
    ))?;
    let keys = absent(conn.query_row(
        "SELECT coalesce(group_concat(hex(public_key)), '') FROM \
         (SELECT public_key FROM keypairs ORDER BY id)",
        [],
        |r| r.get::<_, Option<String>>(0),
    ))?
    .unwrap_or_default();
    Ok((addr, keys))
}

/// Before the migration backup is deleted: the encrypted live database
/// must descend from the backup, never be a fresh db created over a lost
/// file. Row counts prove nothing — real use shrinks them (message
/// deletes, ephemeral housekeeping), and a grow-only check then kept the
/// plaintext backup forever next to the encrypted database it was
/// replaced by. The identity is the proof: the account address and the
/// OpenPGP key material must be the same. A backup that never held an
/// identity has nothing of value in it and is dropped regardless.
/// `bak_key` opens the backup (None = plaintext; the shim passes the old
/// key when proving an `oldkey.bak`).
pub fn bak_superseded(
    db: &Path,
    bak: &Path,
    bak_key: Option<&str>,
    key_hex: &str,
) -> Result<(), String> {
    let (bak_addr, bak_keys) = db_identity(bak, bak_key)?;
    if bak_addr.is_none() && bak_keys.is_empty() {
        return Ok(());
    }
    if bak_addr != db_identity(db, Some(key_hex))?.0 {
        return Err("identity (addr) differs from backup".to_string());
    }
    if bak_keys != db_identity(db, Some(key_hex))?.1 {
        return Err("key material differs from backup".to_string());
    }
    Ok(())
}

/// What a scan produced (host policy decides what to do with it).
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct CorePrepare {
    /// Hand the key to the core this session.
    pub use_key: bool,
    /// Plaintext databases converted this run.
    pub migrated: usize,
    /// Already encrypted with our key.
    pub already: usize,
    /// Unreadable even with our key (stays locked this session).
    pub locked: usize,
    /// Migrations that failed this run (nothing was lost; they retry next
    /// start). Drives the use-key policy below.
    pub failed: usize,
}

/// Scan, classify and migrate each database; return the counts and the
/// use-key policy. The policy (shared by both hosts): a key is handed over
/// when it does not strand every database — if nothing is encrypted yet and
/// a migration just failed, run keyless and retry next start; with
/// something already encrypted the key must go over (those databases
/// cannot open without it), and failed plaintext ones surface as locked.
pub fn prepare_dbs(dbs: Vec<PathBuf>, key_hex: Option<&str>, log: &dyn Fn(&str)) -> CorePrepare {
    prepare_dbs_with_progress(dbs, key_hex, log, &|_, _| {})
}

/// [`prepare_dbs`] with one progress event per database in the first scan.
/// A long SQLCipher export remains indeterminate while `done` is unchanged.
pub fn prepare_dbs_with_progress(
    mut dbs: Vec<PathBuf>,
    key_hex: Option<&str>,
    log: &dyn Fn(&str),
    progress: &dyn Fn(usize, usize),
) -> CorePrepare {
    let mut state = CorePrepare::default();

    // Crash between the two swap renames: dc.db gone, plaintext backup
    // present. Restore it first — otherwise the core would create a fresh
    // database in its place and the next start would prune the backup.
    for db in &dbs {
        let bak = sibling(db, PLAIN_BAK);
        if !db.exists() && opens(&bak, None) {
            log(&format!("restoring plaintext backup over missing {}", db.display()));
            if let Err(e) = fs::rename(&bak, db) {
                log(&format!("restore failed for {}: {e}", db.display()));
            } else {
                clear_markers(db);
            }
        }
    }
    dbs.retain(|db| db.is_file());

    // Classify (and migrate) each database. A `true` result means "restore
    // path reclassified this one" — it is re-examined on a second pass.
    for pass in 0..2 {
        let mut redo = Vec::new();
        let total = dbs.len();
        for (index, db) in dbs.iter().enumerate() {
            if pass == 0 {
                progress(index + 1, total);
            }
            let recount = match classify(db, key_hex) {
                Kind::Plain => {
                    let Some(k) = key_hex else { continue };
                    if let Err(e) = write_verifying(db, k) {
                        state.failed += 1;
                        log(&format!("MIGRATION FAILED for {}: marker write failed: {e}", db.display()));
                        continue;
                    }
                    match convert(db, None, k, "plain.bak", "migrating", log)
                        .inspect_err(|_| clear_markers(db))
                        .and_then(|()| finish_plaintext_upgrade(db, k, log))
                    {
                        Ok(()) => {
                            state.migrated += 1;
                            log(&format!("migrated {}", db.display()));
                        }
                        Err(e) if opens(db, Some(k)) => {
                            // Verification failed and rollback could not replace
                            // the live file, but it opens with our key: it is
                            // the database the core must open (keyed), never
                            // a reason to run keyless over an encrypted db.
                            state.already += 1;
                            log(&format!("upgrade finish failed ({e}); encrypted {} stays live", db.display()));
                        }
                        Err(e) => {
                            state.failed += 1;
                            log(&format!("MIGRATION FAILED for {}: {e}", db.display()));
                        }
                    }
                    false
                }
                Kind::Ours => {
                    let bak = sibling(db, "plain.bak");
                    let pending_for_key = key_hex.filter(|k| verifying_for_key(db, k));
                    // Only finish on the next boot when the backup still proves
                    // the live db descends from it; once the live db diverged
                    // (core wrote to it), plain.bak is stale and never replaces it.
                    if let Some(k) = pending_for_key.filter(|k| {
                        !bak.exists() || bak_superseded(db, &bak, None, k).is_ok()
                    }) {
                        match finish_plaintext_upgrade(db, k, log) {
                            Ok(()) => {
                                state.already += 1;
                                log(&format!("verified pending upgrade of {}", db.display()));
                                false
                            }
                            Err(e) if opens(db, Some(k)) => {
                                state.already += 1;
                                log(&format!("upgrade finish failed ({e}); encrypted {} stays live", db.display()));
                                false
                            }
                            Err(e) if opens(db, None) => {
                                // Rolled back to the plaintext backup: reclassify
                                // and migrate again on the second pass.
                                log(&format!("upgrade finish rolled back {}: {e}", db.display()));
                                true
                            }
                            Err(e) => {
                                log(&format!("upgrade finish failed for {}: {e}", db.display()));
                                state.locked += 1;
                                false
                            }
                        }
                    } else if keep_bak_marked(db) {
                        state.already += 1;
                        log(&format!(
                            "keeping unverified plaintext backup {} (live db never verified)",
                            bak.display()
                        ));
                        false
                    } else {
                        state.already += 1;
                        // It opens, so the core uses it from now on, whatever the
                        // identity check below decides about the backup.
                        clear_markers(db);
                        // The encrypted copy opens with the key. Drop the
                        // migration backup only once it is proven to hold the
                        // same data (never a fresh db over a lost file).
                        if bak.exists() {
                            match key_hex.map(|k| bak_superseded(db, &bak, None, k)) {
                                Some(Ok(())) => {
                                    let _ = fs::remove_file(&bak);
                                }
                                Some(Err(e)) => log(&format!("KEEPING backup {}: {e}", bak.display())),
                                None => {}
                            }
                        }
                        false
                    }
                }
                Kind::Foreign => {
                    // Foreign = "did not open with THIS key": a healthy
                    // encrypted db with a missing/other key lands here too.
                    // Never replace it with the plaintext backup. Only the
                    // migration marker proves an unfinished swap, and even
                    // then the live file is quarantined, never deleted.
                    let bak = sibling(db, "plain.bak");
                    let marker = sibling(db, "migrating");
                    // Swapped, crashed before verification, and the live file
                    // does not open with the key that did the upgrade: roll
                    // back to the plaintext backup. Only with that same key —
                    // a start with no key or another key never replaces the
                    // live file (H3).
                    let unfinished_verify = key_hex.is_some_and(|k| verifying_for_key(db, k))
                        && db.exists()
                        && !opens(db, None);
                    let unfinished_swap = fs::metadata(&marker).is_ok_and(|m| m.len() > 0);
                    if (unfinished_swap || unfinished_verify) && bak.exists() && opens(&bak, None) {
                        match rollback_unfinished(db, &bak, &marker, log) {
                            Ok(()) => {
                                clear_markers(db);
                                true
                            }
                            Err(e) => {
                                log(&format!("rollback FAILED for {}: {e}", db.display()));
                                state.locked += 1;
                                false
                            }
                        }
                    } else {
                        if bak.exists() {
                            log(&format!("LOCKED {} (keeping {} untouched)", db.display(), bak.display()));
                        }
                        state.locked += 1;
                        false
                    }
                }
            };
            if recount {
                redo.push(db.clone());
            }
        }
        if redo.is_empty() {
            break;
        }
        dbs = redo;
    }

    state.use_key = key_hex.is_some() && (state.already + state.migrated > 0 || state.failed == 0);
    state
}

/// The one place the DEK format is decided. Accepts the bare 64-hex form
/// (Android shell) or the raw SQLCipher `x'<hex>'` form (desktop shell) and
/// returns lower-case bare hex, or None when it is not a 256-bit key.
pub fn canonical_dek(s: &str) -> Option<String> {
    let s = s.trim();
    let hex = s
        .strip_prefix("x'")
        .or_else(|| s.strip_prefix("X'"))
        .and_then(|r| r.strip_suffix('\''))
        .unwrap_or(s);
    if hex.len() == 64 && hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        Some(hex.to_ascii_lowercase())
    } else {
        None
    }
}

/// The value the core gets in `VELTA_DB_KEY`: always `x'<hex>'`, the only
/// form the core treats as a raw key and `AttachmentKey::from_db_key` accepts.
pub fn core_env_key(hex: &str) -> String {
    format!("x'{hex}'")
}


// ---- Standard vs Velta-only storage mode (#889) ---------------------------

pub const STORAGE_MODE_FILE: &str = "velta-storage-mode";
pub const VLTA_MAGIC: &[u8; 4] = b"VLTA";

/// On-disk storage mode for an install's accounts root (#889).
/// - `Standard`: upstream-compatible SQLite + plaintext blobs (no `VELTA_DB_KEY`,
///   no VLTA attachment encryption). Relies on OS / full-disk encryption.
/// - `VeltaEncrypted`: Velta-only SQLCipher + VLTA attachment encryption.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StorageMode {
    Standard,
    VeltaEncrypted,
}

impl StorageMode {
    pub fn as_str(self) -> &'static str {
        match self {
            StorageMode::Standard => "standard",
            StorageMode::VeltaEncrypted => "velta-encrypted",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s.trim() {
            "standard" => Some(StorageMode::Standard),
            "velta-encrypted" => Some(StorageMode::VeltaEncrypted),
            _ => None,
        }
    }
}

pub fn storage_mode_path(data_dir: &Path) -> PathBuf {
    data_dir.join(STORAGE_MODE_FILE)
}

pub fn read_storage_mode(data_dir: &Path) -> Option<StorageMode> {
    let raw = fs::read_to_string(storage_mode_path(data_dir)).ok()?;
    StorageMode::parse(&raw)
}

pub fn write_storage_mode(data_dir: &Path, mode: StorageMode) -> Result<(), String> {
    fs::create_dir_all(data_dir).map_err(|e| format!("create_dir_all: {e}"))?;
    let path = storage_mode_path(data_dir);
    let tmp = path.with_extension("tmp");
    fs::write(&tmp, mode.as_str()).map_err(|e| format!("write storage mode: {e}"))?;
    sync_file(&tmp).map_err(|e| format!("fsync storage mode: {e}"))?;
    fs::rename(&tmp, &path).map_err(|e| format!("rename storage mode: {e}"))?;
    if let Some(dir) = path.parent() {
        sync_dir(dir);
    }
    Ok(())
}

/// Effective storage mode at boot (#916): Velta has one storage mode at
/// rest, `VeltaEncrypted`. A legacy `Standard` marker or an unmarked
/// plaintext install still resolves to `VeltaEncrypted` — the startup
/// `prepare` pass converts plaintext databases to SQLCipher before the core
/// opens them. `read_storage_mode` stays raw for cutover-recovery sweeps.
pub fn resolve_storage_mode(
    _data_dir: &Path,
    _has_encrypted: bool,
    _has_app_lock_wrap: bool,
) -> StorageMode {
    StorageMode::VeltaEncrypted
}

/// Verification snapshot of a single profile directory (`<uuid>/dc.db` +
/// `<uuid>/dc.db-blobs/`), used to verify a non-destructive migration to
/// standard upstream-compatible storage (#889).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProfileVerification {
    pub addr: Option<String>,
    pub displayname: Option<String>,
    pub user_msg_count: i64,
    pub chat_count: i64,
    pub keypair_count: i64,
    pub blob_count: usize,
    pub vlta_blob_count: usize,
    pub has_encrypted_db_warning: bool,
}

fn config_val(conn: &Connection, key: &str) -> Option<String> {
    conn.query_row(
        "SELECT value FROM config WHERE keyname = ?1",
        [key],
        |r| r.get::<_, String>(0),
    )
    .ok()
    .filter(|s| !s.is_empty())
}

fn count_user_msgs(conn: &Connection) -> Result<i64, String> {
    // ContactId::DEVICE is 5 in chatmail/core. Backup import resets device
    // messages (including the encrypted-db notice), so compare non-device msgs.
    match conn.query_row(
        "SELECT count(*) FROM msgs WHERE from_id != 5 AND id > 9",
        [],
        |r| r.get::<_, i64>(0),
    ) {
        Ok(n) => Ok(n),
        Err(_) => count(conn, "msgs"),
    }
}

/// Inspect a profile's SQLite database and blob directory. Passing
/// `key_hex = None` proves the database opens as standard unencrypted SQLite.
pub fn inspect_profile(
    account_dir: &Path,
    key_hex: Option<&str>,
) -> Result<ProfileVerification, String> {
    let db = account_dir.join("dc.db");
    if !db.is_file() {
        return Err(format!("missing database {}", db.display()));
    }
    let conn = open_with(&db, key_hex)?;
    // Verify schema is readable (fails if wrong key / encrypted when None).
    let _ver: i64 = conn
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .map_err(|e| format!("database not readable: {e}"))?;
    let addr = conn
        .query_row("SELECT addr FROM transports ORDER BY id LIMIT 1", [], |r| {
            r.get::<_, String>(0)
        })
        .ok()
        .filter(|s| !s.is_empty())
        .or_else(|| config_val(&conn, "configured_addr"))
        .or_else(|| config_val(&conn, "addr"));
    let displayname = config_val(&conn, "displayname");
    let user_msg_count = count_user_msgs(&conn)?;
    let chat_count = count(&conn, "chats")?;
    let keypair_count = count(&conn, "keypairs")?;
    let has_encrypted_db_warning = config_val(&conn, "devmsg_encrypted-db-unsupported").is_some();

    let mut blob_count = 0usize;
    let mut vlta_blob_count = 0usize;
    let blobs_dir = account_dir.join("dc.db-blobs");
    if blobs_dir.is_dir() {
        if let Ok(entries) = fs::read_dir(&blobs_dir) {
            for entry in entries.flatten() {
                let p = entry.path();
                if !p.is_file() {
                    continue;
                }
                blob_count += 1;
                if let Ok(mut f) = fs::File::open(&p) {
                    use std::io::Read;
                    let mut magic = [0u8; 4];
                    if f.read_exact(&mut magic).is_ok() && &magic == VLTA_MAGIC {
                        vlta_blob_count += 1;
                    }
                }
            }
        }
    }

    Ok(ProfileVerification {
        addr,
        displayname,
        user_msg_count,
        chat_count,
        keypair_count,
        blob_count,
        vlta_blob_count,
        has_encrypted_db_warning,
    })
}

/// Verify that a restored standard profile faithfully preserves the source
/// encrypted profile without any SQLCipher or VLTA encryption artifacts.
pub fn verify_standard_migration(
    source: &ProfileVerification,
    target: &ProfileVerification,
) -> Result<(), String> {
    if target.vlta_blob_count > 0 {
        return Err(format!(
            "restored profile still has {} VLTA-encrypted attachment(s)",
            target.vlta_blob_count
        ));
    }
    if target.has_encrypted_db_warning {
        return Err(
            "restored standard profile unexpectedly contains the encrypted-db warning".into(),
        );
    }
    if source.addr.is_some() && target.addr != source.addr {
        return Err(format!(
            "account address mismatch: expected {:?}, got {:?}",
            source.addr, target.addr
        ));
    }
    if source.displayname.is_some() && target.displayname != source.displayname {
        return Err(format!(
            "display name mismatch: expected {:?}, got {:?}",
            source.displayname, target.displayname
        ));
    }
    if target.user_msg_count < source.user_msg_count {
        return Err(format!(
            "message count dropped: source {}, target {}",
            source.user_msg_count, target.user_msg_count
        ));
    }
    if source.keypair_count > 0 && target.keypair_count < source.keypair_count {
        return Err(format!(
            "self-key count dropped: source {}, target {}",
            source.keypair_count, target.keypair_count
        ));
    }
    // export_backup packs every regular file of the source blobdir
    // (BlobDirContents) and import unpacks them all, so the restored count
    // must reach the source's — a partial attachment loss (a blob dropped
    // from the export/import) must not pass as "attachments verified"
    // (#889 review).
    if target.blob_count < source.blob_count {
        return Err(format!(
            "attachments lost in migration: source had {} blob(s), target has {}",
            source.blob_count, target.blob_count
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: &str = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";
    const OTHER: &str = "ff112233445566778899aabbccddeeff00112233445566778899aabbccddee00";
    // Rekey pair: legacy (high-nibble-doubled) form of KEY2.
    const KEY2: &str = "0123456789abcdeffedcba98765432100123456789abcdeffedcba9876543210";

    fn log_noop(_: &str) {}
    fn old_of(new: &str) -> String {
        new.as_bytes()
            .chunks(2)
            .flat_map(|pair| [pair[0] as char, pair[0] as char])
            .collect()
    }

    fn tmpdir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "velta-dbkey-core-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// A tiny stand-in for a core database: the counted tables exist and a
    /// marker row is in msgs, so verification has something to bite on.
    fn plant_plain_db(dir: &Path, rows: i64) -> PathBuf {
        fs::create_dir_all(dir).unwrap();
        let db = dir.join("dc.db");
        let conn = Connection::open(&db).unwrap();
        conn.execute_batch(
            "CREATE TABLE msgs (id INTEGER PRIMARY KEY, txt TEXT);
             CREATE TABLE chats (id INTEGER PRIMARY KEY);
             CREATE TABLE contacts (id INTEGER PRIMARY KEY);
             CREATE TABLE config (id INTEGER PRIMARY KEY, keyname TEXT, value TEXT);
             INSERT INTO config (keyname, value) VALUES ('addr', 'me@example.org');
             CREATE TABLE keypairs (id INTEGER PRIMARY KEY);
             PRAGMA user_version = 7;",
        )
        .unwrap();
        for i in 0..rows {
            conn.execute("INSERT INTO msgs (txt) VALUES (?1)", [&format!("m{i}")])
                .unwrap();
        }
        drop(conn);
        db
    }

    fn keyed_count(db: &Path, hex: &str, sql: &str) -> i64 {
        let c = Connection::open(db).unwrap();
        c.pragma_update(None, "key", format!("x'{hex}'")).unwrap();
        c.query_row(sql, [], |r| r.get(0)).unwrap()
    }

    #[test]
    fn sibling_naming_matches_plan() {
        let db = Path::new("/x/accounts/uuid/dc.db");
        assert_eq!(sibling(db, "enc"), PathBuf::from("/x/accounts/uuid/dc.db.enc"));
        assert_eq!(sibling(db, PLAIN_BAK), PathBuf::from("/x/accounts/uuid/dc.db.plain.bak"));
    }

    #[test]
    fn canonical_dek_accepts_both_forms_and_refuses_the_rest() {
        let hex = "ab".repeat(32);
        for form in [hex.clone(), format!("x'{hex}'"), format!("X'{}'", hex.to_uppercase())] {
            assert_eq!(canonical_dek(&form).as_deref(), Some(hex.as_str()));
            assert_eq!(core_env_key(&hex), format!("x'{hex}'"));
        }
        assert_eq!(canonical_dek("nothex"), None);
        assert_eq!(canonical_dek(&"a".repeat(63)), None);
    }

    #[test]
    fn migration_round_trip_and_rollback_copy() {
        let dir = tmpdir("roundtrip");
        let db = plant_plain_db(&dir.join("acc1"), 3);

        let p = prepare_dbs(account_dbs(&dir, &[PLAIN_BAK], &log_noop), Some(KEY), &log_noop);
        assert_eq!((p.migrated, p.already, p.locked, p.use_key), (1, 0, 0, true));

        // Encrypted now, plaintext no longer; rows and version survived.
        assert!(!opens(&db, None));
        assert!(!opens(&db, Some(OTHER)));
        assert_eq!(keyed_count(&db, KEY, "SELECT count(*) FROM msgs"), 3);
        assert_eq!(keyed_count(&db, KEY, "PRAGMA user_version"), 7);
        // #916: the plaintext rollback copy is verified and removed on the
        // same boot as the migration, not kept until the next start.
        let bak = dir.join("acc1").join("dc.db.plain.bak");
        assert!(!bak.exists(), "plain.bak removed on the migration boot");
        assert!(!dir.join("acc1").join("dc.db.migrating").exists());

        // Second startup: classified ours, still keyed.
        let p = prepare_dbs(account_dbs(&dir, &[PLAIN_BAK], &log_noop), Some(KEY), &log_noop);
        assert_eq!((p.migrated, p.already, p.use_key), (0, 1, true));
        assert!(!bak.exists());
        assert_eq!(keyed_count(&db, KEY, "SELECT count(*) FROM msgs"), 3);
    }

    #[test]
    fn migration_progress_reports_each_database_once() {
        let dir = tmpdir("progress");
        let db1 = plant_plain_db(&dir.join("acc1"), 2);
        let db2 = plant_plain_db(&dir.join("acc2"), 3);
        let events = std::cell::RefCell::new(Vec::new());
        let p = prepare_dbs_with_progress(
            vec![db1.clone(), db2.clone()],
            Some(KEY),
            &log_noop,
            &|done, total| events.borrow_mut().push((done, total)),
        );
        assert_eq!((p.migrated, p.use_key), (2, true));
        assert_eq!(*events.borrow(), vec![(1, 2), (2, 2)]);
    }

    #[test]
    fn foreign_database_is_locked_never_touched() {
        let dir = tmpdir("foreign");
        let db = plant_plain_db(&dir.join("acc1"), 1);
        // A completed previous lifecycle: encrypted with someone else's key,
        // its rollback copy already pruned.
        prepare_dbs(account_dbs(&dir, &[PLAIN_BAK], &log_noop), Some(OTHER), &log_noop);
        let _ = fs::remove_file(dir.join("acc1").join("dc.db.plain.bak"));
        assert!(!opens(&db, None));
        let p = prepare_dbs(account_dbs(&dir, &[PLAIN_BAK], &log_noop), Some(KEY), &log_noop);
        assert_eq!((p.locked, p.already, p.migrated), (1, 0, 0));
        // Untouched: still exactly the bytes the other key produced.
        assert!(opens(&db, Some(OTHER)));
        assert!(!dir.join("acc1").join("dc.db.plain.bak").exists());
    }

    #[test]
    fn interrupted_swap_restores_then_migrates() {
        let dir = tmpdir("interrupted");
        let db = plant_plain_db(&dir.join("acc1"), 2);
        fs::rename(&db, dir.join("acc1").join("dc.db.plain.bak")).unwrap();
        fs::write(&db, b"not a database at all").unwrap();
        // Without the migration marker nothing proves a swap was interrupted:
        // the unreadable file is left alone and the backup kept.
        let p = prepare_dbs(account_dbs(&dir, &[PLAIN_BAK], &log_noop), Some(KEY), &log_noop);
        assert_eq!((p.locked, p.migrated), (1, 0));
        assert!(dir.join("acc1").join("dc.db.plain.bak").exists());
        fs::write(dir.join("acc1").join("dc.db.migrating"), b"1").unwrap();

        // The marked interrupted swap is rolled back to the plaintext backup
        // and the migration is redone in the same run.
        let p = prepare_dbs(account_dbs(&dir, &[PLAIN_BAK], &log_noop), Some(KEY), &log_noop);
        assert_eq!((p.locked, p.migrated, p.already), (0, 1, 0));
        assert!(!opens(&db, None));
        assert!(opens(&db, Some(KEY)));
        assert_eq!(keyed_count(&db, KEY, "SELECT count(*) FROM msgs"), 2);
    }

    /// Crash after `dc.db -> dc.db.plain.bak` but before `dc.db.enc ->
    /// dc.db`: no live db at all. Must restore and re-migrate, not let the
    /// core create a fresh database and later prune the only copy.
    #[test]
    fn crash_between_renames_restores_and_remigrates() {
        let dir = tmpdir("crash-renames");
        let acc = dir.join("acc1");
        let db = plant_plain_db(&acc, 4);
        fs::rename(&db, acc.join("dc.db.plain.bak")).unwrap();
        // A half-written export may also be left behind.
        fs::write(acc.join("dc.db.enc"), b"partial").unwrap();
        assert!(!db.exists());

        let p = prepare_dbs(account_dbs(&dir, &[PLAIN_BAK], &log_noop), Some(KEY), &log_noop);
        assert_eq!((p.migrated, p.locked, p.use_key), (1, 0, true));
        assert_eq!(keyed_count(&db, KEY, "SELECT count(*) FROM msgs"), 4);
        assert!(!acc.join("dc.db.enc").exists());

        // Next start: backup verified against the live db, then pruned.
        let p = prepare_dbs(account_dbs(&dir, &[PLAIN_BAK], &log_noop), Some(KEY), &log_noop);
        assert_eq!(p.already, 1);
        assert!(!acc.join("dc.db.plain.bak").exists());
    }

    /// The original failure: a FRESH keyed db sits where the data was and
    /// the plaintext backup still has it. The backup must never be pruned.
    #[test]
    fn backup_kept_when_live_db_is_not_the_same_data() {
        let dir = tmpdir("fresh-over");
        let acc = dir.join("acc1");
        let db = plant_plain_db(&acc, 5);
        let bak = acc.join("dc.db.plain.bak");
        fs::rename(&db, &bak).unwrap();
        // Fresh empty keyed db (what the core would create).
        {
            let c = Connection::open(&db).unwrap();
            c.pragma_update(None, "key", format!("x'{KEY}'")).unwrap();
            c.execute_batch(
                "CREATE TABLE msgs (id INTEGER PRIMARY KEY, txt TEXT);
                 CREATE TABLE chats (id INTEGER PRIMARY KEY);
                 CREATE TABLE contacts (id INTEGER PRIMARY KEY);
                 CREATE TABLE config (id INTEGER PRIMARY KEY, keyname TEXT, value TEXT);
                 CREATE TABLE keypairs (id INTEGER PRIMARY KEY);",
            )
            .unwrap();
        }
        assert!(opens(&db, Some(KEY)));

        let p = prepare_dbs(account_dbs(&dir, &[PLAIN_BAK], &log_noop), Some(KEY), &log_noop);
        assert_eq!(p.already, 1);
        assert!(bak.exists(), "backup with more data must be kept");
        assert!(opens(&bak, None));
    }

    /// The 12-02 audit bug: counts shrink in real use (message deletes,
    /// ephemeral housekeeping), so a grow-only check kept the plaintext
    /// backup forever next to the encrypted database. A shrunk live db
    /// with the same identity must still prune it.
    #[test]
    fn shrunk_live_db_still_prunes_the_backup() {
        let dir = tmpdir("shrunk");
        let acc = dir.join("acc1");
        let db = plant_plain_db(&acc, 3);
        assert!(convert(&db, None, KEY, "plain.bak", "migrating", &log_noop).is_ok());
        let bak = acc.join("dc.db.plain.bak");
        assert!(bak.exists());
        // A session deleted every message before the next startup.
        {
            let c = Connection::open(&db).unwrap();
            c.pragma_update(None, "key", format!("x'{KEY}'")).unwrap();
            c.execute("DELETE FROM msgs", []).unwrap();
        }
        let p = prepare_dbs(account_dbs(&dir, &[PLAIN_BAK], &log_noop), Some(KEY), &log_noop);
        assert_eq!(p.already, 1);
        assert!(!bak.exists(), "identity matches: backup pruned despite the shrink");
    }

    /// The address alone is not the whole identity: the same address over
    /// different OpenPGP key material keeps the backup.
    #[test]
    fn backup_kept_when_key_material_differs() {
        let dir = tmpdir("keymat");
        let acc = dir.join("acc1");
        let db = plant_plain_db(&acc, 1);
        let bak = acc.join("dc.db.plain.bak");
        fs::rename(&db, &bak).unwrap();
        {
            let c = Connection::open(&db).unwrap();
            c.pragma_update(None, "key", format!("x'{KEY}'")).unwrap();
            c.execute_batch(
                "CREATE TABLE msgs (id INTEGER PRIMARY KEY, txt TEXT);
                 CREATE TABLE chats (id INTEGER PRIMARY KEY);
                 CREATE TABLE contacts (id INTEGER PRIMARY KEY);
                 CREATE TABLE config (id INTEGER PRIMARY KEY, keyname TEXT, value TEXT);
                 INSERT INTO config (keyname, value) VALUES ('addr', 'me@example.org');
                 CREATE TABLE keypairs (id INTEGER PRIMARY KEY, public_key BLOB, private_key BLOB);
                 INSERT INTO keypairs (public_key, private_key) VALUES (x'aa', x'bb');",
            )
            .unwrap();
        }
        let p = prepare_dbs(account_dbs(&dir, &[PLAIN_BAK], &log_noop), Some(KEY), &log_noop);
        assert_eq!(p.already, 1);
        assert!(bak.exists(), "different key material: backup kept");
    }

    /// A backup that never held an identity (fresh, unconfigured account)
    /// has nothing of value — dropped regardless of the live db.
    #[test]
    fn identityless_backup_is_pruned() {
        let dir = tmpdir("noident");
        let acc = dir.join("acc1");
        let db = plant_plain_db(&acc, 1);
        let bak = acc.join("dc.db.plain.bak");
        fs::rename(&db, &bak).unwrap();
        {
            let c = Connection::open(&bak).unwrap();
            c.execute("DELETE FROM config", []).unwrap();
        }
        {
            let c = Connection::open(&db).unwrap();
            c.pragma_update(None, "key", format!("x'{KEY}'")).unwrap();
            c.execute_batch(
                "CREATE TABLE msgs (id INTEGER PRIMARY KEY, txt TEXT);
                 CREATE TABLE chats (id INTEGER PRIMARY KEY);
                 CREATE TABLE contacts (id INTEGER PRIMARY KEY);
                 CREATE TABLE config (id INTEGER PRIMARY KEY, keyname TEXT, value TEXT);
                 CREATE TABLE keypairs (id INTEGER PRIMARY KEY);",
            )
            .unwrap();
        }
        let p = prepare_dbs(account_dbs(&dir, &[PLAIN_BAK], &log_noop), Some(KEY), &log_noop);
        assert_eq!(p.already, 1);
        assert!(!bak.exists(), "identityless backup pruned");
    }

    /// Marker (proof of an unfinished swap) => quarantine, never delete.
    #[test]
    fn marker_rollback_quarantines_instead_of_deleting() {
        let dir = tmpdir("quarantine");
        let acc = dir.join("acc1");
        let db = plant_plain_db(&acc, 2);
        fs::rename(&db, acc.join("dc.db.plain.bak")).unwrap();
        fs::write(&db, b"torn garbage not a database").unwrap();
        fs::write(acc.join("dc.db.migrating"), b"1").unwrap();

        let _ = prepare_dbs(account_dbs(&dir, &[PLAIN_BAK], &log_noop), Some(KEY), &log_noop);

        assert!(fs::read_dir(&acc).unwrap().flatten().any(|e| e
            .file_name()
            .to_string_lossy()
            .starts_with("dc.db.locked-")));
    }

    /// Rekeys ride the same convert: a legacy-keyed database moves to the
    /// new key, the old copy stays until the identity proof, and a failed
    /// rekey leaves the source on the old key untouched.
    #[test]
    fn rekey_moves_a_legacy_database_and_keeps_it_on_failure() {
        let old = old_of(KEY2);
        let dir = tmpdir("rekey");
        let acc = dir.join("acc1");
        let db = {
            let p = acc.join("dc.db");
            fs::create_dir_all(&acc).unwrap();
            let c = Connection::open(&p).unwrap();
            c.pragma_update(None, "key", format!("x'{old}'")).unwrap();
            c.execute_batch(
                "CREATE TABLE msgs (id INTEGER PRIMARY KEY, txt TEXT);
                 CREATE TABLE chats (id INTEGER PRIMARY KEY);
                 CREATE TABLE contacts (id INTEGER PRIMARY KEY);
                 CREATE TABLE config (id INTEGER PRIMARY KEY, keyname TEXT, value TEXT);
                 INSERT INTO config (keyname, value) VALUES ('addr', 'a@example.org');
                 CREATE TABLE keypairs (id INTEGER PRIMARY KEY);
                 INSERT INTO msgs (txt) VALUES ('hello'), ('loop');",
            )
            .unwrap();
            drop(c);
            p
        };

        assert!(convert(&db, Some(&old), KEY2, "oldkey.bak", "rekeying", &log_noop).is_ok());
        assert_eq!(keyed_count(&db, KEY2, "SELECT count(*) FROM msgs"), 2);
        assert!(!opens(&db, Some(&old)));
        let bak = acc.join("dc.db.oldkey.bak");
        assert!(bak.exists());
        // Identity proof drops the old copy on the next start.
        assert!(bak_superseded(&db, &bak, Some(&old), KEY2).is_ok());
        fs::remove_file(&bak).unwrap();

        // A database that fails verification keeps its bytes and its key.
        let bad = acc.join("bad.db");
        {
            let c = Connection::open(&bad).unwrap();
            c.pragma_update(None, "key", format!("x'{old}'")).unwrap();
            c.execute_batch("CREATE TABLE other (x TEXT); INSERT INTO other VALUES ('x');")
                .unwrap();
        }
        assert!(convert(&bad, Some(&old), KEY2, "oldkey.bak", "rekeying", &log_noop).is_err());
        let c = Connection::open(&bad).unwrap();
        c.pragma_update(None, "key", format!("x'{old}'")).unwrap();
        let n: i64 = c.query_row("SELECT count(*) FROM other", [], |r| r.get(0)).unwrap();
        assert_eq!(n, 1, "database untouched");
    }

    /// Crash point of a rekey: (a) marker set, live file still old — the
    /// rekey is redone over the half-written `.enc`. (The other crash point,
    /// swap done with the marker left, is host policy: see the shim tests.)
    #[test]
    fn rekey_crash_between_steps_leaves_a_database_that_opens_with_one_key() {
        let old = old_of(KEY2);

        // (a) stopped after the marker, before the swap: live file still old.
        let dir = tmpdir("rekey-crash-a");
        let db = {
            let p = dir.join("1/dc.db");
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            let c = Connection::open(&p).unwrap();
            c.pragma_update(None, "key", format!("x'{old}'")).unwrap();
            c.execute_batch(
                "CREATE TABLE msgs (id INTEGER PRIMARY KEY, txt TEXT);
                 CREATE TABLE chats (id INTEGER PRIMARY KEY);
                 CREATE TABLE contacts (id INTEGER PRIMARY KEY);
                 CREATE TABLE config (id INTEGER PRIMARY KEY, keyname TEXT, value TEXT);
                 INSERT INTO config (keyname, value) VALUES ('addr', 'a@example.org');
                 CREATE TABLE keypairs (id INTEGER PRIMARY KEY);
                 INSERT INTO msgs (txt) VALUES ('hello'), ('loop');",
            )
            .unwrap();
            p
        };
        fs::write(dir.join("1/dc.db.rekeying"), b"1").unwrap();
        fs::write(dir.join("1/dc.db.enc"), b"half written garbage").unwrap();
        assert_eq!(keyed_count(&db, &old, "SELECT count(*) FROM msgs"), 2);
        assert!(convert(&db, Some(&old), KEY2, "oldkey.bak", "rekeying", &log_noop).is_ok());
        assert_eq!(keyed_count(&db, KEY2, "SELECT count(*) FROM msgs"), 2);
        assert!(!dir.join("1/dc.db.rekeying").exists());

        // (c) stopped after the swap, marker still there: the new file is live.
        // Clearing a leftover `rekeying` marker is the HOST's job (the shim's
        // `prepare` owns rekeys; `prepare_dbs` here only knows the `migrating`
        // marker) — covered by the shim's own rekey tests, not here.
    }

    /// #916: crash after the swap but before the same-boot verification
    /// deleted the backup: live db is the good encrypted copy, plain.bak
    /// and the `migrating` marker are still there. Next start keeps the
    /// encrypted db and prunes the leftover backup.
    #[test]
    fn crash_after_swap_before_backup_removal_prunes_on_next_start() {
        let dir = tmpdir("crash-after-swap");
        let acc = dir.join("acc1");
        let db = plant_plain_db(&acc, 3);
        write_verifying(&db, KEY).unwrap();
        assert!(convert(&db, None, KEY, "plain.bak", "migrating", &log_noop).is_ok());
        let bak = acc.join("dc.db.plain.bak");
        assert!(bak.exists());
        assert!(acc.join("dc.db.verifying").exists(), "marker kept until verified");

        let p = prepare_dbs(account_dbs(&dir, &[PLAIN_BAK], &log_noop), Some(KEY), &log_noop);
        assert_eq!((p.already, p.locked, p.migrated), (1, 0, 0));
        assert_eq!(keyed_count(&db, KEY, "SELECT count(*) FROM msgs"), 3);
        assert!(!bak.exists(), "leftover backup pruned");
        assert!(!acc.join("dc.db.verifying").exists());
    }

    /// #916: crash after the swap left a live file that does not open.
    /// Because the marker survives the swap, the next start rolls back to
    /// the plaintext backup and migrates again, and removes plain.bak.
    #[test]
    fn crash_after_swap_with_torn_live_db_rolls_back_and_remigrates() {
        let dir = tmpdir("crash-torn");
        let acc = dir.join("acc1");
        let db = plant_plain_db(&acc, 4);
        write_verifying(&db, KEY).unwrap();
        assert!(convert(&db, None, KEY, "plain.bak", "migrating", &log_noop).is_ok());
        fs::write(&db, b"torn encrypted database").unwrap();

        // A start without the key, or with another key, never replaces the
        // live file (it may be encrypted with a key this start lacks).
        for start in [None, Some(OTHER)] {
            let p = prepare_dbs(account_dbs(&dir, &[PLAIN_BAK], &log_noop), start, &log_noop);
            assert_eq!(p.migrated, 0);
            assert_eq!(fs::read(&db).unwrap(), b"torn encrypted database");
            assert!(acc.join("dc.db.plain.bak").exists());
        }

        // The start with the upgrading key rolls back and migrates again.

        let p = prepare_dbs(account_dbs(&dir, &[PLAIN_BAK], &log_noop), Some(KEY), &log_noop);
        assert_eq!((p.migrated, p.locked), (1, 0));
        assert_eq!(keyed_count(&db, KEY, "SELECT count(*) FROM msgs"), 4);
        assert!(!acc.join("dc.db.plain.bak").exists());
        assert!(!acc.join("dc.db.verifying").exists());
    }

    /// #916: a cutover whose verification fails restores the plaintext
    /// database (encrypted copy quarantined, never deleted), and the
    /// migration is retried on a later start.
    #[test]
    fn failed_verification_restores_plaintext_and_retries_later() {
        let dir = tmpdir("verify-fail");
        let acc = dir.join("acc1");
        let db = plant_plain_db(&acc, 2);
        assert!(convert(&db, None, KEY, "plain.bak", "migrating", &log_noop).is_ok());
        let bak = acc.join("dc.db.plain.bak");
        // The live encrypted db is replaced by one holding a different
        // identity: verification must refuse to drop the backup.
        {
            let c = Connection::open(&db).unwrap();
            c.pragma_update(None, "key", format!("x'{KEY}'")).unwrap();
            c.execute("UPDATE config SET value = 'other@example.org' WHERE keyname = 'addr'", [])
                .unwrap();
        }
        let err = finish_plaintext_upgrade(&db, KEY, &log_noop).unwrap_err();
        assert!(err.contains("restored the plaintext database"), "{err}");
        assert!(opens(&db, None), "plaintext restored");
        assert_eq!(count(&Connection::open(&db).unwrap(), "msgs").unwrap(), 2);
        assert!(!bak.exists());
        assert!(fs::read_dir(&acc).unwrap().flatten().any(|e| e
            .file_name()
            .to_string_lossy()
            .starts_with("dc.db.locked-")));

        // Later start retries and finishes cleanly.
        let p = prepare_dbs(account_dbs(&dir, &[PLAIN_BAK], &log_noop), Some(KEY), &log_noop);
        assert_eq!((p.migrated, p.locked, p.use_key), (1, 0, true));
        assert_eq!(keyed_count(&db, KEY, "SELECT count(*) FROM msgs"), 2);
        assert!(!bak.exists());
    }

    /// #916: verification refuses a live db whose key material differs
    /// from the backup, even when it opens with our key.
    #[test]
    fn finish_rejects_wrong_key_material_and_rolls_back() {
        let dir = tmpdir("verify-keys");
        let acc = dir.join("acc1");
        let db = plant_plain_db(&acc, 1);
        {
            let c = Connection::open(&db).unwrap();
            c.execute_batch(
                "ALTER TABLE keypairs ADD COLUMN public_key BLOB;
                 INSERT INTO keypairs (public_key) VALUES (x'aa');",
            )
            .unwrap();
        }
        assert!(convert(&db, None, KEY, "plain.bak", "migrating", &log_noop).is_ok());
        {
            let c = Connection::open(&db).unwrap();
            c.pragma_update(None, "key", format!("x'{KEY}'")).unwrap();
            c.execute("UPDATE keypairs SET public_key = x'bb'", []).unwrap();
        }
        assert!(finish_plaintext_upgrade(&db, KEY, &log_noop).is_err());
        assert!(opens(&db, None), "plaintext restored");
    }

    /// #962: the swap's first rename replaces an existing backup. When the
    /// core recreated a fresh (identity-less) dc.db after a crash lost the
    /// live file, converting it over the real backup would destroy the only
    /// plaintext copy — convert refuses and leaves both files untouched.
    #[test]
    fn convert_refuses_a_fresh_db_over_an_identity_backup() {
        let dir = tmpdir("bakguard-fresh");
        let acc = dir.join("acc1");
        let db = plant_plain_db(&acc, 3);
        let bak = sibling(&db, PLAIN_BAK);
        fs::rename(&db, &bak).unwrap();
        // The fresh, identity-less database the core creates over a lost
        // live file: counted tables exist, no addr, no keypairs.
        {
            let c = Connection::open(&db).unwrap();
            c.execute_batch(
                "CREATE TABLE msgs (id INTEGER PRIMARY KEY, txt TEXT);
                 CREATE TABLE chats (id INTEGER PRIMARY KEY);
                 CREATE TABLE contacts (id INTEGER PRIMARY KEY);
                 CREATE TABLE config (id INTEGER PRIMARY KEY, keyname TEXT, value TEXT);
                 CREATE TABLE keypairs (id INTEGER PRIMARY KEY);",
            )
            .unwrap();
        }
        let err = convert(&db, None, KEY, PLAIN_BAK, "migrating", &log_noop).unwrap_err();
        assert!(err.contains("refusing to replace"), "{err}");
        assert!(opens(&bak, None), "real backup untouched");
        assert_eq!(count(&Connection::open(&bak).unwrap(), "msgs").unwrap(), 3);
        assert!(opens(&db, None), "live db untouched");
        assert!(!sibling(&db, "migrating").exists(), "no marker left behind");
        assert!(!sibling(&db, "enc").exists());
    }

    /// #962, the allowed replaces: a backup that never held an identity is
    /// replaced (nothing of value, same rule as bak_superseded), and a
    /// backup with the same identity (a retry of the same migration) is
    /// replaced by the identical plaintext.
    #[test]
    fn convert_replaces_only_valueless_or_matching_backups() {
        // Identityless backup.
        let dir = tmpdir("bakguard-idless");
        let acc = dir.join("acc1");
        let db = plant_plain_db(&acc, 2);
        let bak = sibling(&db, PLAIN_BAK);
        fs::rename(&db, &bak).unwrap();
        {
            let c = Connection::open(&bak).unwrap();
            c.execute("DELETE FROM config WHERE keyname = 'addr'", []).unwrap();
        }
        plant_plain_db(&acc, 1);
        assert!(convert(&db, None, KEY, PLAIN_BAK, "migrating", &log_noop).is_ok());

        // Backup with the same identity: a retry, replaced fine.
        let dir = tmpdir("bakguard-match");
        let acc = dir.join("acc1");
        let db = plant_plain_db(&acc, 1);
        let bak = sibling(&db, PLAIN_BAK);
        fs::rename(&db, &bak).unwrap();
        fs::copy(&bak, &db).unwrap();
        assert!(convert(&db, None, KEY, PLAIN_BAK, "migrating", &log_noop).is_ok());
        assert_eq!(
            count(&Connection::open(&bak).unwrap(), "msgs").unwrap(),
            1,
            "backup now holds the (identical) migrated-from plaintext"
        );
    }

    /// Swap `db` as the upgrade does, stopping right before verification.
    fn swap_unverified(db: &Path) {
        write_verifying(db, KEY).unwrap();
        convert(db, None, KEY, PLAIN_BAK, "migrating", &log_noop).unwrap();
    }

    fn keyed_exec(db: &Path, sql: &str) {
        let c = Connection::open(db).unwrap();
        c.pragma_update(None, "key", format!("x'{KEY}'")).unwrap();
        c.execute_batch(sql).unwrap();
    }

    /// The live database took new data, then stops opening. The next start
    /// must lock it with both files untouched, never bring back `plain.bak`.
    fn assert_live_db_is_not_rolled_back(dir: &Path, db: &Path) {
        keyed_exec(db, "INSERT INTO msgs (txt) VALUES ('after the upgrade')");
        let mut live = fs::read(db).unwrap();
        live[..64].fill(0xA5);
        fs::write(db, &live).unwrap();

        let p = prepare_dbs(account_dbs(dir, &[PLAIN_BAK], &log_noop), Some(KEY), &log_noop);
        assert_eq!((p.locked, p.migrated), (1, 0));
        assert!(fs::read(db).unwrap() == live, "live database replaced by the old plaintext");
        assert!(sibling(db, PLAIN_BAK).exists(), "backup kept");
    }

    #[cfg(unix)]
    fn chmod(path: &Path, mode: u32) {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(mode)).unwrap();
    }

    /// Verification passed but `plain.bak` could not be deleted: that backup
    /// is stale from now on and must not replace the live database later.
    #[cfg(unix)]
    #[test]
    fn undeletable_backup_never_replaces_the_verified_db() {
        let dir = tmpdir("bak-undeletable");
        let acc = dir.join("acc1");
        let db = plant_plain_db(&acc, 3);
        swap_unverified(&db);
        fs::write(sibling(&db, "migrating"), b"1").unwrap(); // undeletable too
        chmod(&acc, 0o555);
        let finished = finish_plaintext_upgrade(&db, KEY, &log_noop);
        chmod(&acc, 0o755);
        finished.unwrap();
        if !sibling(&db, PLAIN_BAK).exists() {
            return; // root ignores the mode bits
        }
        assert_live_db_is_not_rolled_back(&dir, &db);
    }

    /// Verification AND the rollback failed, but the live database opens, so
    /// the core may use it this session: no rollback on a later start.
    #[cfg(unix)]
    #[test]
    fn failed_rollback_of_an_openable_db_is_not_repeated_later() {
        let dir = tmpdir("rollback-fails");
        let acc = dir.join("acc1");
        let db = plant_plain_db(&acc, 3);
        swap_unverified(&db);
        keyed_exec(&db, "UPDATE config SET value = 'other@example.org' WHERE keyname = 'addr'");
        chmod(&acc, 0o555);
        let finished = finish_plaintext_upgrade(&db, KEY, &log_noop);
        chmod(&acc, 0o755);
        if opens(&db, None) {
            return; // root ignores the mode bits
        }
        assert!(finished.unwrap_err().contains("rollback failed"));
        assert_live_db_is_not_rolled_back(&dir, &db);
    }

    /// A2 residual: verify fails on data integrity (same identity, extra row),
    /// rollback fails, and the live db opens with the key. Later starts with a
    /// writable dir must neither roll back nor prune `plain.bak`.
    #[cfg(unix)]
    #[test]
    fn failed_verify_and_rollback_keeps_unverified_backup_across_starts() {
        let dir = tmpdir("verify-rollback-fail-bak");
        let acc = dir.join("acc1");
        let db = plant_plain_db(&acc, 3);
        swap_unverified(&db);
        keyed_exec(&db, "INSERT INTO msgs (txt) VALUES ('extra row')");
        chmod(&acc, 0o555);
        let finished = finish_plaintext_upgrade(&db, KEY, &log_noop);
        chmod(&acc, 0o755);
        let err = finished.unwrap_err();
        if !err.contains("rollback failed") {
            return; // root ignores the mode bits
        }
        assert!(opens(&db, Some(KEY)), "live encrypted db opens");

        for _ in 0..2 {
            let p = prepare_dbs(account_dbs(&dir, &[PLAIN_BAK], &log_noop), Some(KEY), &log_noop);
            assert_eq!((p.already, p.migrated, p.use_key), (1, 0, true), "{p:?}");
            let bak = sibling(&db, PLAIN_BAK);
            assert!(bak.exists(), "unverified plain.bak must survive later starts");
            assert_eq!(count(&Connection::open(&bak).unwrap(), "msgs").unwrap(), 3);
            assert_eq!(keyed_count(&db, KEY, "SELECT count(*) FROM msgs"), 4, "live db not rolled back");
        }
    }

    /// The final fsync fails: not verified, so the account goes back to
    /// plaintext like any other failed verification.
    #[cfg(unix)]
    #[test]
    fn failed_fsync_restores_plaintext_and_clears_the_marker() {
        let dir = tmpdir("fsync-fails");
        let db = plant_plain_db(&dir.join("acc1"), 3);
        swap_unverified(&db);
        chmod(&db, 0o444); // sync_file needs a writable handle
        if fs::OpenOptions::new().write(true).open(&db).is_ok() {
            return; // root ignores the mode bits
        }
        assert!(finish_plaintext_upgrade(&db, KEY, &log_noop).is_err());
        assert!(opens(&db, None), "plaintext restored");
        assert!(!sibling(&db, VERIFYING).exists());
    }

    /// A start that opens the encrypted database hands it to the core even
    /// when the identity check keeps the backup.
    #[test]
    fn kept_backup_never_replaces_an_opened_db() {
        let dir = tmpdir("bak-kept");
        let db = plant_plain_db(&dir.join("acc1"), 3);
        swap_unverified(&db);
        keyed_exec(&db, "UPDATE config SET value = 'other@example.org' WHERE keyname = 'addr'");
        let p = prepare_dbs(account_dbs(&dir, &[PLAIN_BAK], &log_noop), Some(KEY), &log_noop);
        assert_eq!((p.already, p.use_key), (1, true));
        assert!(!sibling(&db, VERIFYING).exists());
        assert_live_db_is_not_rolled_back(&dir, &db);
    }

    /// A marker whose backup is already gone does not stay on disk.
    #[test]
    fn orphaned_verifying_marker_is_removed() {
        let dir = tmpdir("orphan-marker");
        let db = plant_plain_db(&dir.join("acc1"), 1);
        swap_unverified(&db);
        fs::remove_file(sibling(&db, PLAIN_BAK)).unwrap();
        prepare_dbs(account_dbs(&dir, &[PLAIN_BAK], &log_noop), Some(KEY), &log_noop);
        assert!(!sibling(&db, VERIFYING).exists());
    }

    /// A `verifying` marker on a `Kind::Ours` database runs the full finish
    /// (row counts + quick_check), not just an identity check before pruning:
    /// post-swap writes that diverge row counts roll back to the backup and
    /// the restored plaintext migrates cleanly on the second pass.
    #[test]
    fn verifying_marker_runs_full_finish_checks_on_next_start() {
        let dir = tmpdir("ours-full-finish");
        let db = plant_plain_db(&dir.join("acc1"), 3);
        swap_unverified(&db);
        keyed_exec(&db, "DELETE FROM msgs WHERE id IN (SELECT id FROM msgs LIMIT 1)");

        let p = prepare_dbs(account_dbs(&dir, &[PLAIN_BAK], &log_noop), Some(KEY), &log_noop);
        assert_eq!((p.migrated, p.locked, p.failed, p.use_key), (1, 0, 0, true));
        assert_eq!(keyed_count(&db, KEY, "SELECT count(*) FROM msgs"), 3);
        assert!(!sibling(&db, PLAIN_BAK).exists());
        assert!(!sibling(&db, VERIFYING).exists());
    }

    /// Verification and rollback both fail while the live encrypted database
    /// still opens with our key: the key must still go to the core this boot
    /// (`use_key = true`), never a keyless session over an encrypted db.
    #[cfg(unix)]
    #[test]
    fn unrolled_back_openable_encrypted_db_keeps_use_key() {
        let dir = tmpdir("ours-unrolled-key");
        let db = plant_plain_db(&dir.join("acc1"), 3);
        swap_unverified(&db);
        // sync_file(db) needs a writable handle; rollback rename needs a
        // writable parent dir. Both fail, opens(db, Some(KEY)) stays true.
        chmod(&db, 0o444);
        chmod(&dir.join("acc1"), 0o555);
        let p = prepare_dbs(account_dbs(&dir, &[PLAIN_BAK], &log_noop), Some(KEY), &log_noop);
        chmod(&dir.join("acc1"), 0o755);
        chmod(&db, 0o644);

        assert_eq!(p.already, 1);
        assert!(p.use_key, "un-rolled-back encrypted db must keep use_key true: {p:?}");
        assert!(opens(&db, Some(KEY)), "encrypted live db still opens with our key");
    }

    /// SQLite replays any valid `dc.db-wal` into the `dc.db` beside it: the
    /// encrypted database's WAL must leave with it, or it overwrites the
    /// restored plaintext with ciphertext.
    #[test]
    fn rollback_quarantines_the_wal_with_its_database() {
        let dir = tmpdir("rollback-wal");
        let acc = dir.join("acc1");
        let db = plant_plain_db(&acc, 4);
        swap_unverified(&db);
        let wal = acc.join("dc.db-wal");
        // Un-checkpointed frames, as a killed process leaves them.
        let c = Connection::open(&db).unwrap();
        c.pragma_update(None, "key", format!("x'{KEY}'")).unwrap();
        c.execute_batch("PRAGMA journal_mode=WAL; UPDATE config SET value = value; INSERT INTO msgs (txt) VALUES ('wal');")
            .unwrap();
        let frames = fs::read(&wal).unwrap();
        assert!(!frames.is_empty());
        drop(c);
        fs::write(&wal, &frames).unwrap();
        fs::write(&db, b"torn encrypted database").unwrap();

        rollback_unfinished(&db, &sibling(&db, PLAIN_BAK), &sibling(&db, "migrating"), &log_noop).unwrap();
        assert!(!wal.exists());
        assert_eq!(count(&open_with(&db, None).unwrap(), "msgs").unwrap(), 4);
        let kept = fs::read_dir(&acc).unwrap().flatten().find(|e| {
            let n = e.file_name().to_string_lossy().into_owned();
            n.starts_with("dc.db.locked-") && n.ends_with("-wal")
        });
        assert_eq!(fs::read(kept.expect("wal quarantined").path()).unwrap(), frames);
    }

    /// A rollback that cannot restore the backup puts the WAL back as well.
    #[test]
    fn failed_restore_puts_the_live_db_and_its_wal_back() {
        let dir = tmpdir("rollback-undo");
        let db = dir.join("dc.db");
        fs::write(&db, b"live").unwrap();
        fs::write(dir.join("dc.db-wal"), b"frames").unwrap();
        let missing = sibling(&db, PLAIN_BAK);
        assert!(rollback_unfinished(&db, &missing, &sibling(&db, "migrating"), &log_noop).is_err());
        assert_eq!(fs::read(&db).unwrap(), b"live");
        assert_eq!(fs::read(dir.join("dc.db-wal")).unwrap(), b"frames");
    }

    /// Another connection keeps the source WAL alive: the swap would leave it
    /// beside the encrypted database, so nothing is swapped.
    #[test]
    fn convert_refuses_a_source_whose_wal_is_still_in_use() {
        let dir = tmpdir("wal-busy");
        let db = plant_plain_db(&dir.join("acc1"), 1);
        let other = Connection::open(&db).unwrap();
        other.execute_batch("PRAGMA journal_mode=WAL; INSERT INTO msgs (txt) VALUES ('a'); BEGIN;").unwrap();
        count(&other, "msgs").unwrap(); // holds a read snapshot
        let writer = Connection::open(&db).unwrap();
        writer.execute_batch("INSERT INTO msgs (txt) VALUES ('b');").unwrap();

        let r = convert(&db, None, KEY, PLAIN_BAK, "migrating", &log_noop);
        assert!(r.is_err(), "{r:?}");
        assert!(!sibling(&db, PLAIN_BAK).exists() && !sibling(&db, "enc").exists());
        drop((other, writer));
        assert_eq!(count(&open_with(&db, None).unwrap(), "msgs").unwrap(), 3);
    }

    /// A backup that cannot be READ (not a database, or opened with the wrong
    /// key) proves nothing and must be kept, never dropped as "identityless".
    #[test]
    fn unreadable_backup_is_kept() {
        let dir = tmpdir("bak-unreadable");
        let db = dir.join("dc.db");
        {
            let c = Connection::open(&db).unwrap();
            c.pragma_update(None, "key", format!("x'{KEY}'")).unwrap();
            c.execute_batch(
                "CREATE TABLE config (id INTEGER PRIMARY KEY, keyname TEXT, value TEXT);
                 INSERT INTO config (keyname, value) VALUES ('addr', 'me@example.org');",
            )
            .unwrap();
        }
        // Garbage where the backup should be.
        let junk = dir.join("junk.bak");
        fs::write(&junk, vec![0xA5u8; 8192]).unwrap();
        assert!(bak_superseded(&db, &junk, None, KEY).is_err(), "garbage backup must be kept");
        // An encrypted backup opened with the wrong key.
        let enc_bak = dir.join("enc.bak");
        {
            let c = Connection::open(&enc_bak).unwrap();
            c.pragma_update(None, "key", format!("x'{OTHER}'")).unwrap();
            c.execute_batch(
                "CREATE TABLE config (id INTEGER PRIMARY KEY, keyname TEXT, value TEXT);
                 INSERT INTO config (keyname, value) VALUES ('addr', 'me@example.org');",
            )
            .unwrap();
        }
        assert!(bak_superseded(&db, &enc_bak, Some(KEY), KEY).is_err(), "wrong-key backup must be kept");
    }

    #[test]
    fn storage_mode_resolution_is_always_encrypted_and_keeps_raw_marker() {
        let dir = tmpdir("storage-mode");
        assert_eq!(resolve_storage_mode(&dir, false, false), StorageMode::VeltaEncrypted);
        assert_eq!(resolve_storage_mode(&dir, true, false), StorageMode::VeltaEncrypted);
        assert_eq!(resolve_storage_mode(&dir, false, true), StorageMode::VeltaEncrypted);

        write_storage_mode(&dir, StorageMode::Standard).unwrap();
        assert_eq!(read_storage_mode(&dir), Some(StorageMode::Standard));
        assert_eq!(resolve_storage_mode(&dir, true, true), StorageMode::VeltaEncrypted);

        write_storage_mode(&dir, StorageMode::VeltaEncrypted).unwrap();
        assert_eq!(read_storage_mode(&dir), Some(StorageMode::VeltaEncrypted));
        assert_eq!(resolve_storage_mode(&dir, false, false), StorageMode::VeltaEncrypted);
    }

    #[test]
    fn inspect_and_verify_standard_migration_catches_vlta_and_warning() {
        let dir = tmpdir("inspect-verify");
        let src_dir = dir.join("src");
        let dst_dir = dir.join("dst");
        plant_plain_db(&src_dir, 4);
        plant_plain_db(&dst_dir, 4);
        fs::create_dir_all(src_dir.join("dc.db-blobs")).unwrap();
        fs::create_dir_all(dst_dir.join("dc.db-blobs")).unwrap();
        fs::write(src_dir.join("dc.db-blobs/photo.jpg"), b"VLTAencryptedbytes").unwrap();
        fs::write(dst_dir.join("dc.db-blobs/photo.jpg"), b"\xff\xd8\xffplainjpeg").unwrap();

        let src = inspect_profile(&src_dir, None).unwrap();
        assert_eq!(src.vlta_blob_count, 1);
        let dst = inspect_profile(&dst_dir, None).unwrap();
        assert_eq!(dst.vlta_blob_count, 0);
        assert!(verify_standard_migration(&src, &dst).is_ok());

        // A VLTA blob in the destination fails verification.
        fs::write(dst_dir.join("dc.db-blobs/bad.bin"), b"VLTAstillencrypted").unwrap();
        let bad = inspect_profile(&dst_dir, None).unwrap();
        assert!(verify_standard_migration(&src, &bad).is_err());
    }

    /// #889 review: a PARTIAL attachment loss (some blobs made it, some
    /// didn't) must fail verification — the old check only fired when the
    /// target had zero blobs.
    #[test]
    fn partial_attachment_loss_fails_verification() {
        let dir = tmpdir("partial-blobs");
        let src_dir = dir.join("src");
        let dst_dir = dir.join("dst");
        plant_plain_db(&src_dir, 2);
        plant_plain_db(&dst_dir, 2);
        fs::create_dir_all(src_dir.join("dc.db-blobs")).unwrap();
        fs::create_dir_all(dst_dir.join("dc.db-blobs")).unwrap();
        for name in ["a.jpg", "b.jpg", "c.jpg"] {
            fs::write(src_dir.join("dc.db-blobs").join(name), b"VLTAencryptedbytes").unwrap();
        }
        // Only one of the three attachments made it across.
        fs::write(dst_dir.join("dc.db-blobs/a.jpg"), b"plainjpeg").unwrap();

        let src = inspect_profile(&src_dir, None).unwrap();
        let dst = inspect_profile(&dst_dir, None).unwrap();
        assert_eq!(src.blob_count, 3);
        assert_eq!(dst.blob_count, 1);
        assert_eq!(dst.vlta_blob_count, 0, "no VLTA artifact: the old hole");
        assert!(
            verify_standard_migration(&src, &dst).is_err(),
            "partial attachment loss must fail"
        );
        // The check is one-directional: more blobs on the target than the
        // source held is not a loss.
        let mut grown = dst.clone();
        grown.blob_count = 5;
        assert!(verify_standard_migration(&src, &grown).is_ok(), "growth is allowed");
    }

}
