//! Plaintext → SQLCipher database migration, shim side (#259 step 2).
//!
//! Core patch #20 opens accounts with the in-memory `set_velta_db_key` key
//! (or legacy `VELTA_DB_KEY`) and never falls back,
//! so a profile created by a pre-#20 build (plaintext `dc.db`) upgrades to
//! a DEK-shipping build and stays closed forever unless the plaintext
//! database is converted first.
//!
//! The file work (classify, `sqlcipher_export` + verify + swap, rollback,
//! the identity proof before a backup is deleted) lives in the shared
//! `velta-dbkey` crate now — the desktop shell uses the same code, and a
//! fix lands once (12-02 audit: the two copies had already drifted). What
//! stays here is the shim's OWN policy on top: the legacy-key rekey (old
//! Android builds wrote a nibble-doubled key string) and the attachment
//! re-encryption scan that follows it.

use std::fs;
use std::path::{Path, PathBuf};

use velta_dbkey::{account_dbs, bak_superseded, convert, opens, prepare_dbs, rollback_unfinished, sibling};

pub use velta_dbkey::{canonical_dek, core_env_key};

const BAK_SIBLINGS: [&str; 2] = ["plain.bak", "oldkey.bak"];

fn slog(msg: &str) {
    crate::log(msg);
}

pub struct Prepare {
    /// Pass the key to the core this session.
    pub use_key: bool,
    /// Plaintext databases converted this run.
    pub migrated: usize,
    /// Already encrypted with our key.
    pub already: usize,
    /// Unreadable even with our key (stays locked this session).
    pub locked: usize,
    /// Databases re-keyed from the pre-fix key string this run.
    pub rekeyed: usize,
    /// The attachment re-key scan finished completely this run; the caller
    /// drops the done-marker only after the core initialized the accounts
    /// root (#643).
    pub blobs_done: bool,
    /// Run the core with this key instead of the one passed in: some database
    /// could not be re-keyed yet and still only opens with the legacy key.
    /// Attachments stay under the same key, so nothing is stranded.
    pub key_override: Option<String>,
}

/// Android builds before the hex fix wrote the DEK as a key string that
/// repeated each byte's high nibble (`b >> 4` twice), so existing profiles
/// are keyed with that string, not with the DEK's real hex. Derive it from
/// the real key. None when it is the same string (a key that is its own
/// legacy form: a wrap written by those builds, or any all-`0x11`-style key).
pub fn legacy_key(new_hex: &str) -> Option<String> {
    let hex = new_hex.to_ascii_lowercase();
    if hex.len() != 64 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let old: String = hex
        .as_bytes()
        .chunks(2)
        .flat_map(|pair| [pair[0] as char, pair[0] as char])
        .collect();
    (old != hex).then_some(old)
}

/// Re-key every account database that only opens with the legacy key.
/// Returns (databases re-keyed, any database still only on the legacy key).
/// A database that opens with neither key is never touched.
fn rekey_pass(accounts_root: &Path, old_hex: &str, new_hex: &str) -> (usize, bool) {
    let (mut done, mut pending) = (0, false);
    for db in account_dbs(accounts_root, &BAK_SIBLINGS, &slog) {
        let bak = sibling(&db, "oldkey.bak");
        let marker = sibling(&db, "rekeying");

        // Crash between the two swap renames: dc.db gone, old copy present.
        if !db.exists() && bak.exists() && opens(&bak, Some(old_hex)) {
            slog(&format!("restoring pre-rekey copy over missing {}", db.display()));
            if let Err(e) = fs::rename(&bak, &db) {
                slog(&format!("restore failed for {}: {e}", db.display()));
                pending = true;
                continue;
            }
        }
        if !db.is_file() {
            continue;
        }
        // Marker = a swap may have been interrupted. Either key opening the
        // live file means it is whole; only a live file that opens with
        // neither is moved aside (never deleted) for the old copy.
        if marker.exists() {
            if opens(&db, Some(new_hex)) || opens(&db, Some(old_hex)) {
                let _ = fs::remove_file(&marker);
            } else if bak.exists() && opens(&bak, Some(old_hex)) {
                if let Err(e) = rollback_unfinished(&db, &bak, &marker, &slog) {
                    slog(&format!("rekey rollback FAILED for {}: {e}", db.display()));
                    continue;
                }
            }
        }
        if opens(&db, Some(new_hex)) {
            if bak.exists() {
                match bak_superseded(&db, &bak, Some(old_hex), new_hex) {
                    Ok(()) => {
                        let _ = fs::remove_file(&bak);
                    }
                    Err(e) => slog(&format!("KEEPING backup {}: {e}", bak.display())),
                }
            }
        } else if opens(&db, Some(old_hex)) {
            match convert(&db, Some(old_hex), new_hex, "oldkey.bak", "rekeying", &slog) {
                Ok(()) => {
                    done += 1;
                    slog(&format!("re-keyed {}", db.display()));
                }
                Err(e) => {
                    pending = true;
                    slog(&format!("REKEY FAILED for {} (keeps the old key): {e}", db.display()));
                }
            }
        }
    }
    (done, pending)
}

const BLOBS_DONE: &str = ".velta-dek-v2";

/// Re-encrypt one blob from the legacy attachment key to the new one.
/// Ok(true) = rewritten, Ok(false) = nothing to do (plain, already new, or
/// opens with neither key: left alone).
fn reencrypt_blob(
    path: &Path,
    old: &velta_attachment::AttachmentKey,
    new: &velta_attachment::AttachmentKey,
) -> Result<bool, String> {
    if !velta_attachment::is_encrypted(path).map_err(|e| e.to_string())? {
        return Ok(false);
    }
    if velta_attachment::AttachmentReader::open(path, Some(new)).is_ok() {
        return Ok(false);
    }
    let Ok(mut reader) = velta_attachment::AttachmentReader::open(path, Some(old)) else {
        return Ok(false);
    };
    let len = reader.len();
    let tmp = sibling(path, "rekey.tmp");
    let _ = fs::remove_file(&tmp);
    let mut write = || -> Result<(), String> {
        let mut out = fs::File::create(&tmp).map_err(|e| e.to_string())?;
        velta_attachment::encrypt(new, &mut reader, len, &mut out).map_err(|e| e.to_string())?;
        out.sync_all().map_err(|e| e.to_string())?;
        let check = velta_attachment::AttachmentReader::open(&tmp, Some(new)).map_err(|e| e.to_string())?;
        if check.len() != len {
            return Err("length differs after re-encrypt".to_string());
        }
        Ok(())
    };
    if let Err(e) = write() {
        let _ = fs::remove_file(&tmp);
        return Err(e);
    }
    drop(reader);
    // Windows cannot rename over an existing file; the finished copy stays
    // as `.rekey.tmp` and is picked up by the next pass if we die in between.
    #[cfg(windows)]
    let _ = fs::remove_file(path);
    fs::rename(&tmp, path).map_err(|e| format!("swap failed: {e}"))?;
    Ok(true)
}

fn blob_files(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else { return };
    for e in entries.flatten() {
        let p = e.path();
        match e.file_type() {
            Ok(t) if t.is_dir() => blob_files(&p, out),
            Ok(t) if t.is_file() => out.push(p),
            _ => {}
        }
    }
}

/// Move attachments (account blobdirs and Loop's stored media) from the
/// legacy attachment key to the new one. Per file: write a new file, verify
/// it opens under the new key, rename over the original; a crash leaves
/// each file readable with exactly one of the two keys, and the next pass
/// finishes the rest. Accounts whose database does not open with the new
/// key are skipped. Returns whether everything was handled, which lets the
/// caller drop a done-marker so later starts skip the scan.
fn reencrypt_blobs(accounts_root: &Path, old_hex: &str, new_hex: &str) -> bool {
    let done = accounts_root.join(BLOBS_DONE);
    if done.exists() {
        return true;
    }
    let keys = (
        velta_attachment::AttachmentKey::from_db_key(&format!("x'{old_hex}'")),
        velta_attachment::AttachmentKey::from_db_key(&format!("x'{new_hex}'")),
    );
    let (Ok(Some(old)), Ok(Some(new))) = keys else { return false };
    let mut roots = vec![accounts_root.join("p2p-blobs")];
    let mut complete = true;
    if let Ok(entries) = fs::read_dir(accounts_root) {
        for e in entries.flatten() {
            let account = e.path();
            let db = account.join("dc.db");
            if db.is_file() {
                if opens(&db, Some(new_hex)) {
                    roots.push(account.join("dc.db-blobs"));
                } else {
                    complete = false;
                }
            }
        }
    }
    let mut files = Vec::new();
    for r in &roots {
        blob_files(r, &mut files);
    }
    let mut rewritten = 0;
    for f in &files {
        let name = f.file_name().unwrap_or_default().to_string_lossy().into_owned();
        if let Some(orig_name) = name.strip_suffix(".rekey.tmp") {
            // Leftover of an interrupted pass: keep it only when it is a
            // complete new-key copy and the original is gone (Windows swap).
            let orig = f.with_file_name(orig_name);
            if !orig.exists()
                && velta_attachment::AttachmentReader::open(f, Some(&new)).is_ok()
                && fs::rename(f, &orig).is_ok()
            {
                continue;
            }
            let _ = fs::remove_file(f);
            continue;
        }
        match reencrypt_blob(f, &old, &new) {
            Ok(true) => rewritten += 1,
            Ok(false) => {}
            Err(e) => {
                complete = false;
                slog(&format!("attachment re-key failed for {}: {e}", f.display()));
            }
        }
    }
    slog(&format!("attachments re-keyed: {rewritten} of {}", files.len()));
    // The done-marker is NOT written here: on a fresh profile this pass runs
    // BEFORE the core initializes the accounts root, and core's
    // Accounts::new refuses any non-account entry ("is not empty") — a
    // marker landing here bricked every fresh install (#643). start_core
    // drops the marker via write_blobs_done_marker() once the core is up.
    complete
}

/// Scan, migrate and decide whether the core may get the key. Called once
/// per start, before the worker exists (shell `prepare` parity).
pub fn prepare(accounts_root: &Path, key_hex: Option<&str>) -> Prepare {
    let mut rekeyed = 0;
    let mut key_override = None;
    let mut blobs_done = false;
    if let Some(new) = key_hex {
        if let Some(old) = legacy_key(new) {
            let (n, pending) = rekey_pass(accounts_root, &old, new);
            rekeyed = n;
            if pending {
                // Something still only opens with the legacy key: keep the
                // whole session (databases and attachments) on it.
                key_override = Some(old);
            } else {
                blobs_done = reencrypt_blobs(accounts_root, &old, new);
            }
        }
    }
    let core = prepare_dbs(
        account_dbs(accounts_root, &BAK_SIBLINGS, &slog),
        key_override.as_deref().or(key_hex),
        &slog,
    );
    Prepare {
        use_key: core.use_key,
        migrated: core.migrated,
        already: core.already,
        locked: core.locked,
        rekeyed,
        blobs_done,
        key_override,
    }
}

/// Drops the attachment re-key done-marker. Called by start_core only after
/// the core initialized the accounts root — writing it earlier trips core's
/// Accounts::new emptiness check on fresh profiles (#643).
pub fn write_blobs_done_marker(accounts_root: &Path) {
    let _ = fs::write(accounts_root.join(BLOBS_DONE), b"1");
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;

    const NEW: &str = "0123456789abcdeffedcba98765432100123456789abcdeffedcba9876543210";
    const OTHER: &str = "0f1e2d3c4b5a69788796a5b4c3d2e1f0f0e1d2c3b4a5968778695a4b3c2d1e0f";

    fn root(tag: &str) -> PathBuf {
        let r = std::env::temp_dir().join(format!(
            "velta-shim-rekey-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        fs::create_dir_all(&r).unwrap();
        r
    }

    fn make_db(db: &Path, key: &str, with_tables: bool) {
        fs::create_dir_all(db.parent().unwrap()).unwrap();
        let c = Connection::open(db).unwrap();
        c.pragma_update(None, "key", format!("x'{key}'")).unwrap();
        let schema = if with_tables {
            "CREATE TABLE msgs (id INTEGER PRIMARY KEY, txt TEXT);
             CREATE TABLE chats (id INTEGER PRIMARY KEY);
             CREATE TABLE contacts (id INTEGER PRIMARY KEY);
             CREATE TABLE config (keyname TEXT PRIMARY KEY, value TEXT);
             CREATE TABLE keypairs (id INTEGER PRIMARY KEY);
             INSERT INTO msgs (txt) VALUES ('hello'), ('loop');
             INSERT INTO config (keyname, value) VALUES ('addr', 'a@example.org');"
        } else {
            "CREATE TABLE other (x TEXT); INSERT INTO other VALUES ('x');"
        };
        c.execute_batch(schema).unwrap();
    }

    fn msgs(db: &Path, key: &str) -> Option<i64> {
        let c = Connection::open(db).ok()?;
        c.pragma_update(None, "key", format!("x'{key}'")).ok()?;
        c.query_row("SELECT count(*) FROM msgs", [], |r| r.get(0)).ok()
    }

    fn akey(hex: &str) -> velta_attachment::AttachmentKey {
        velta_attachment::AttachmentKey::from_db_key(&format!("x'{hex}'")).unwrap().unwrap()
    }

    fn put_blob(path: &Path, hex: &str, data: &[u8]) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let mut f = fs::File::create(path).unwrap();
        velta_attachment::encrypt(&akey(hex), &mut &data[..], data.len() as u64, &mut f).unwrap();
    }

    fn blob_reads(path: &Path, hex: &str) -> Option<Vec<u8>> {
        velta_attachment::AttachmentReader::open(path, Some(&akey(hex))).ok()?.read_all().ok()
    }

    fn old_of(new: &str) -> String {
        legacy_key(new).expect("differs")
    }

    #[test]
    fn legacy_key_repeats_the_high_nibble() {
        let old = old_of(NEW);
        assert_eq!(old.len(), 64);
        assert_eq!(&old[..8], "00224466");
        assert_eq!(&old[8..16], "88aaccee");
        assert_ne!(old, NEW);
        // A key that already has equal nibbles in every byte is its own legacy form.
        assert_eq!(legacy_key(&"11".repeat(32)), None);
        assert_eq!(legacy_key("nothex"), None);
    }

    #[test]
    fn old_key_profile_moves_to_the_new_key_with_its_attachments() {
        let r = root("full");
        let old = old_of(NEW);
        make_db(&r.join("1/dc.db"), &old, true);
        put_blob(&r.join("1/dc.db-blobs/a.bin"), &old, b"photo bytes");
        put_blob(&r.join("1/dc.db-blobs/sub/b.bin"), &old, &vec![7u8; 200_000]);
        put_blob(&r.join("p2p-blobs/peer/c.bin"), &old, b"loop media");
        fs::write(r.join("1/dc.db-blobs/plain.txt"), b"legacy plaintext").unwrap();

        let first = prepare(&r, Some(NEW));
        assert_eq!(first.rekeyed, 1);
        assert!(first.use_key);
        assert_eq!(first.key_override, None);
        assert_eq!(msgs(&r.join("1/dc.db"), NEW), Some(2));
        assert_eq!(msgs(&r.join("1/dc.db"), &old), None, "old key no longer opens it");
        assert_eq!(blob_reads(&r.join("1/dc.db-blobs/a.bin"), NEW).unwrap(), b"photo bytes");
        assert_eq!(blob_reads(&r.join("1/dc.db-blobs/sub/b.bin"), NEW).unwrap(), vec![7u8; 200_000]);
        assert_eq!(blob_reads(&r.join("p2p-blobs/peer/c.bin"), NEW).unwrap(), b"loop media");
        assert!(blob_reads(&r.join("1/dc.db-blobs/a.bin"), &old).is_none());
        assert_eq!(fs::read(r.join("1/dc.db-blobs/plain.txt")).unwrap(), b"legacy plaintext");
        assert!(r.join("1/dc.db.oldkey.bak").exists(), "old copy kept until the next start verifies");
        assert!(first.blobs_done);
        assert!(!r.join(BLOBS_DONE).exists(), "prepare never writes the marker — fresh roots must stay empty for Accounts::new (#643)");

        let second = prepare(&r, Some(NEW));
        assert_eq!(second.rekeyed, 0);
        assert_eq!(second.already, 1);
        assert!(!r.join("1/dc.db.oldkey.bak").exists(), "backup dropped once the new file is proven");
        fs::remove_dir_all(&r).ok();
    }

    #[test]
    fn crash_between_steps_leaves_a_database_that_opens_with_one_key() {
        let old = old_of(NEW);

        // (a) stopped after the marker, before the swap: live file still old.
        let r = root("crash-a");
        make_db(&r.join("1/dc.db"), &old, true);
        fs::write(r.join("1/dc.db.rekeying"), b"1").unwrap();
        fs::write(r.join("1/dc.db.enc"), b"half written garbage").unwrap();
        assert_eq!(msgs(&r.join("1/dc.db"), &old), Some(2));
        let p = prepare(&r, Some(NEW));
        assert_eq!(p.rekeyed, 1);
        assert_eq!(msgs(&r.join("1/dc.db"), NEW), Some(2));
        assert!(!r.join("1/dc.db.rekeying").exists());
        fs::remove_dir_all(&r).ok();

        // (b) stopped between the two renames: dc.db gone, old copy present.
        let r = root("crash-b");
        make_db(&r.join("1/dc.db.oldkey.bak"), &old, true);
        fs::write(r.join("1/dc.db.rekeying"), b"1").unwrap();
        make_db(&r.join("1/dc.db.enc"), NEW, true);
        let p = prepare(&r, Some(NEW));
        assert_eq!(p.rekeyed, 1);
        assert_eq!(msgs(&r.join("1/dc.db"), NEW), Some(2));
        fs::remove_dir_all(&r).ok();

        // (c) stopped after the swap, marker still there: the new file is live.
        let r = root("crash-c");
        make_db(&r.join("1/dc.db"), NEW, true);
        make_db(&r.join("1/dc.db.oldkey.bak"), &old, true);
        fs::write(r.join("1/dc.db.rekeying"), b"1").unwrap();
        let p = prepare(&r, Some(NEW));
        assert_eq!(p.rekeyed, 0);
        assert_eq!(msgs(&r.join("1/dc.db"), NEW), Some(2));
        assert!(!r.join("1/dc.db.rekeying").exists());
        assert!(!r.join("1/dc.db.oldkey.bak").exists());
        fs::remove_dir_all(&r).ok();

        // (d) attachments: some already new, one half-written temp, rest old.
        let r = root("crash-d");
        make_db(&r.join("1/dc.db"), NEW, true);
        put_blob(&r.join("1/dc.db-blobs/done.bin"), NEW, b"already new");
        put_blob(&r.join("1/dc.db-blobs/todo.bin"), &old, b"still old");
        fs::write(r.join("1/dc.db-blobs/todo.bin.rekey.tmp"), b"VLTAgarbage").unwrap();
        prepare(&r, Some(NEW));
        assert_eq!(blob_reads(&r.join("1/dc.db-blobs/done.bin"), NEW).unwrap(), b"already new");
        assert_eq!(blob_reads(&r.join("1/dc.db-blobs/todo.bin"), NEW).unwrap(), b"still old");
        assert!(!r.join("1/dc.db-blobs/todo.bin.rekey.tmp").exists());
        fs::remove_dir_all(&r).ok();
    }

    #[test]
    fn a_database_that_opens_with_neither_key_is_never_touched() {
        let r = root("neither");
        make_db(&r.join("1/dc.db"), OTHER, true);
        put_blob(&r.join("1/dc.db-blobs/x.bin"), OTHER, b"foreign");
        let before = fs::read(r.join("1/dc.db")).unwrap();
        let blob_before = fs::read(r.join("1/dc.db-blobs/x.bin")).unwrap();
        let p = prepare(&r, Some(NEW));
        assert_eq!(p.rekeyed, 0);
        assert_eq!(p.locked, 1);
        assert_eq!(fs::read(r.join("1/dc.db")).unwrap(), before);
        assert_eq!(fs::read(r.join("1/dc.db-blobs/x.bin")).unwrap(), blob_before);
        assert!(!r.join("1/dc.db.oldkey.bak").exists());
        assert!(!r.join(BLOBS_DONE).exists(), "nothing was proven, so the scan repeats later");
        fs::remove_dir_all(&r).ok();
    }

    #[test]
    fn a_failed_rekey_keeps_the_session_on_the_old_key() {
        let r = root("fail");
        let old = old_of(NEW);
        // No msgs/chats/... tables: the verification of the export fails.
        make_db(&r.join("1/dc.db"), &old, false);
        put_blob(&r.join("1/dc.db-blobs/a.bin"), &old, b"keep me readable");
        let p = prepare(&r, Some(NEW));
        assert_eq!(p.rekeyed, 0);
        assert_eq!(p.key_override.as_deref(), Some(old.as_str()));
        assert!(p.use_key);
        let c = Connection::open(r.join("1/dc.db")).unwrap();
        c.pragma_update(None, "key", format!("x'{old}'")).unwrap();
        let n: i64 = c.query_row("SELECT count(*) FROM other", [], |r| r.get(0)).unwrap();
        assert_eq!(n, 1, "database untouched");
        assert_eq!(blob_reads(&r.join("1/dc.db-blobs/a.bin"), &old).unwrap(), b"keep me readable");
        assert!(!r.join(BLOBS_DONE).exists());
        fs::remove_dir_all(&r).ok();
    }

    /// The shared prepare preserves the host contract: a failed FIRST
    /// migration with nothing encrypted keeps the session keyless (retry
    /// next start) instead of locking the user out, and the plaintext db
    /// stays untouched.
    #[test]
    fn failed_first_migration_keeps_the_session_keyless() {
        let r = root("fail-migrate");
        let acc = r.join("1");
        fs::create_dir_all(&acc).unwrap();
        {
            let c = Connection::open(acc.join("dc.db")).unwrap();
            c.execute_batch("CREATE TABLE other (x TEXT); INSERT INTO other VALUES ('x');")
                .unwrap();
        }
        let p = prepare(&r, Some(NEW));
        assert_eq!((p.migrated, p.already, p.locked, p.use_key), (0, 0, 0, false));
        assert!(
            opens(&acc.join("dc.db"), None),
            "the plaintext db is untouched"
        );
        fs::remove_dir_all(&r).ok();
    }
}
