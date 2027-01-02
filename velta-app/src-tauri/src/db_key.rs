//! Database encryption at rest (#178, phases 1–2 — desktop and Android).
//!
//! One random 256-bit DEK per install. The raw SQLCipher key (`x'<64 hex>'`,
//! skips PBKDF2) reaches the core via the `VELTA_DB_KEY` env var (core quilt
//! patch #20): desktop passes it to the spawned rpc-server sidecar (`cmd.env`,
//! never `install_env` in the parent), Android calls [`install_env`] before
//! `Accounts::new`. The DEK itself lives in the OS
//! keychain — desktop: `keyring` (Windows Credential Manager/DPAPI, macOS
//! login Keychain, Linux Secret Service); Android: AndroidKeyStore KEK
//! wrapping the DEK (`org.velta.VeltaKeystore`, blob in `noBackupFilesDir`).
//! Windows Hello (`dbkey.wrap.hello`, `win_hello.rs`) and the app-lock PIN
//! each replace that keychain item. No plaintext key file ever exists.
//!
//! Before the core opens anything, every `<accounts>/<uuid>/dc.db` is
//! classified and plaintext databases are migrated in-process
//! (`sqlcipher_export` through the same bundled SQLCipher core uses) while
//! the files are not open by anyone. Hard rule from the plan (§3.3): an
//! account we cannot open stays LOCKED — the UI shows a locked screen and
//! onboarding never runs; we never create a fresh account over unreadable
//! data.

use std::path::{Path, PathBuf};
use std::time::Instant;

// The shared migration core (12-02 audit finding 5: the shell and the shim
// carried two drifting copies of this code — one implementation now).
pub use velta_dbkey::{
    inspect_profile, resolve_storage_mode, verify_standard_migration,
    write_storage_mode, ProfileVerification, StorageMode,
};
use velta_dbkey::{opens, prepare_dbs_with_progress, sync_dir};
#[cfg(any(target_os = "android", test))]
use velta_dbkey::prepare_dbs;

/// Install `VELTA_DB_KEY` for this process. This is the only writer of that
/// variable in the crate.
///
/// Desktop never uses this: the sidecar gets `cmd.env` before the child
/// exists. Android still calls it after the tokio runtime exists
/// (biometric/PIN unlock arrives later). The invariant is "once per
/// process, one function, before `Accounts::new` on that start attempt" —
/// not a claim that the mutation happens pre-thread on Android.
#[cfg(target_os = "android")]
pub fn install_env(raw: &str) {
    // Runtime env mutation is process-global. Callers must not race a
    // concurrent `Accounts::new` on this start attempt.
    #[allow(unused_unsafe, deprecated)]
    unsafe {
        std::env::set_var("VELTA_DB_KEY", raw);
    }
}

#[cfg(not(target_os = "android"))]
const KEYCHAIN_SERVICE: &str = "chat.velta.dbkey";
#[cfg(not(target_os = "android"))]
const KEYCHAIN_USER: &str = "default";

pub struct Prepare {
    /// Pass the key to the sidecar this session.
    pub use_key: bool,
    /// Plaintext databases converted this run.
    pub migrated: usize,
    /// Already encrypted with our key.
    pub already: usize,
    /// Unreadable even with our key (stays locked this session).
    pub locked: usize,
}

fn log(msg: &str) {
    crate::log(&format!("db-key: {msg}"));
}

/// What the keychain said about the install DEK.
#[derive(Debug)]
pub enum Lookup {
    /// A well-formed 64-hex key.
    Found(String),
    /// No item stored (fresh install, or the keychain was reset).
    NoEntry,
    /// Keychain unavailable, unreadable, or the item is corrupt.
    Unavailable,
}

/// Why this session runs without a usable key — surfaced in the UI.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeyIssue {
    /// No OS keychain (e.g. no Linux Secret Service): stays unencrypted.
    KeychainUnavailable,
    /// Encrypted databases exist but the keychain has no key for them.
    /// No new key is created (no mixed keys); they stay locked.
    KeyMissing,
}

/// Key policy (plan §3.3): a new DEK is only generated when NO encrypted
/// database exists. If encrypted data exists and the keychain lost the
/// key, creating a fresh one would encrypt new accounts with a second key
/// while the old ones stay locked — never do that.
/// Returns (key to use, whether to create+store a new key, issue for UI).
pub fn decide_key(lookup: Lookup, has_encrypted: bool) -> (Option<String>, bool, Option<KeyIssue>) {
    match lookup {
        Lookup::Found(hex) => (Some(hex), false, None),
        Lookup::NoEntry if has_encrypted => (None, false, Some(KeyIssue::KeyMissing)),
        Lookup::NoEntry => (None, true, None),
        Lookup::Unavailable if has_encrypted => (None, false, Some(KeyIssue::KeyMissing)),
        Lookup::Unavailable => (None, false, Some(KeyIssue::KeychainUnavailable)),
    }
}

#[cfg(not(target_os = "android"))]
fn keychain_entry_legacy() -> Option<keyring::Entry> {
    keyring::Entry::new(KEYCHAIN_SERVICE, KEYCHAIN_USER)
        .map_err(|e| log(&format!("keychain unavailable: {e}")))
        .ok()
}

/// #527: the DEK credential is scoped per identity. The pre-fix item was
/// ONE SHARED credential (fixed service + user) that every Velta build on
/// the machine read and rewrote — a test-rig build re-keyed the real
/// profile's store with its own fresh key. The scope is the tauri
/// identifier.
#[cfg(not(target_os = "android"))]
fn keychain_entry(identity: &str) -> Option<keyring::Entry> {
    keyring::Entry::new(&format!("{KEYCHAIN_SERVICE}.{identity}"), KEYCHAIN_USER)
        .map_err(|e| log(&format!("keychain unavailable: {e}")))
        .ok()
}

/// Startup DEK selection with the #527 legacy adoption: the scoped item
/// wins; without it, the pre-scoping shared DEK is adopted only when it
/// demonstrably opens this identity's databases (a foreign key must never
/// encrypt a plaintext store it cannot be recovered for).
#[cfg(not(target_os = "android"))]
fn startup_lookup(scoped: Lookup, legacy_hex: Option<String>, opens_ours: bool) -> Lookup {
    match scoped {
        Lookup::Found(hex) => Lookup::Found(hex),
        Lookup::NoEntry if legacy_hex.is_some() && opens_ours => {
            Lookup::Found(legacy_hex.expect("checked"))
        }
        other => other,
    }
}

#[cfg(not(target_os = "android"))]
fn keychain_lookup(entry: Option<&keyring::Entry>) -> Lookup {
    let Some(entry) = entry else { return Lookup::Unavailable };
    match entry.get_password() {
        Ok(hex) if hex.len() == 64 && hex.chars().all(|c| c.is_ascii_hexdigit()) => Lookup::Found(hex),
        Ok(_) => {
            // A mangled item is not recoverable and must not be overwritten
            // silently: the databases it may have encrypted stay locked.
            log("keychain item is corrupt; treating as unavailable");
            Lookup::Unavailable
        }
        Err(keyring::Error::NoEntry) => Lookup::NoEntry,
        Err(e) => {
            log(&format!("keychain read failed: {e}"));
            Lookup::Unavailable
        }
    }
}

/// Store `hex` and prove it stuck: the write must succeed AND a fresh read
/// must return the same key. A store that accepts the write but does not
/// keep it (shared/foreign credential store, #527) must never lead to a
/// re-key.
#[cfg(not(target_os = "android"))]
fn persist_verified(
    set: impl FnOnce(&str) -> Result<(), String>,
    get: impl FnOnce() -> Option<String>,
    hex: &str,
) -> bool {
    if let Err(e) = set(hex) {
        log(&format!("keychain write failed: {e}"));
        return false;
    }
    if get().as_deref() != Some(hex) {
        log("keychain read-back mismatch after write; not using the new key");
        return false;
    }
    true
}

/// Stores the DEK in the keychain and proves the store kept it. Callers
/// about to delete a wrap that holds the ONLY copy of the key must route
/// through this — a write the store accepts but drops (#527 shape) must
/// never lead to that deletion.
#[cfg(not(target_os = "android"))]
fn store_dek_verified(entry: &keyring::Entry, dek: &str) -> bool {
    persist_verified(
        |hex| entry.set_password(hex).map_err(|e| e.to_string()),
        || entry.get_password().ok(),
        dek,
    )
}

/// Generate and store a new DEK. `None` = the keychain refused or lost it.
#[cfg(not(target_os = "android"))]
fn create_dek(entry: Option<&keyring::Entry>) -> Option<String> {
    let entry = entry?;
    let bytes = crate::random_bytes::<32>();
    let hex: String = data_encoding::HEXLOWER.encode(&bytes);
    let ok = persist_verified(
        |h| entry.set_password(h).map_err(|e| e.to_string()),
        || entry.get_password().ok(),
        &hex,
    );
    if !ok {
        return None;
    }
    log("generated a new database key");
    Some(hex)
}

/// Every `<root>/<uuid>/dc.db` — including accounts whose `dc.db` is
/// missing but whose migration backup `dc.db.plain.bak` exists (a crash
/// between the two swap renames). The shared scanner with this host's
/// backup suffixes.
fn account_dbs(accounts_root: &Path) -> Vec<PathBuf> {
    velta_dbkey::account_dbs(accounts_root, &["plain.bak"], &log)
}

/// Any database that is not plaintext (or an unrecoverable interrupted
/// swap's leftover) means a key has been used on this install before.
pub fn has_encrypted(accounts_root: &Path) -> bool {
    account_dbs(accounts_root)
        .iter()
        .any(|db| db.is_file() && !opens(db, None))
}

/// Scan, migrate and decide whether the sidecar may get the key. Called
/// once per desktop startup, before the sidecar exists.
#[cfg(any(target_os = "android", test))]
pub fn prepare(accounts_root: &Path, key_hex: Option<&str>) -> Prepare {
    let core = prepare_dbs(account_dbs(accounts_root), key_hex, &log);
    Prepare {
        use_key: core.use_key,
        migrated: core.migrated,
        already: core.already,
        locked: core.locked,
    }
}

/// #527/#541: the core's accounts root is `<data>/` (shallow: uuid dirs
/// directly under it) on current layouts but `<data>/accounts/` on legacy
/// ones. Key decisions must see BOTH, or `has_encrypted` is blind to the
/// real databases and a fresh DEK is minted over them.
#[cfg(not(target_os = "android"))]
pub fn core_roots(data_dir: &Path) -> Vec<PathBuf> {
    vec![data_dir.to_path_buf(), data_dir.join("accounts")]
}

#[cfg(not(target_os = "android"))]
fn has_encrypted_any(data_dir: &Path) -> bool {
    core_roots(data_dir).iter().any(|r| has_encrypted(r))
}

/// The databases of THIS identity's core accounts under `root`: only a root
/// that holds `accounts.toml`, and only child dirs the toml names. Anything
/// else under the data dir (a nested accounts tree, p2p-blobs, stray files)
/// is never encrypted by us.
#[cfg(not(target_os = "android"))]
fn listed_account_dbs(root: &Path) -> Vec<PathBuf> {
    let Ok(toml) = std::fs::read_to_string(root.join("accounts.toml")) else {
        return Vec::new();
    };
    account_dbs(root)
        .into_iter()
        .filter(|db| {
            db.parent()
                .and_then(|d| d.file_name())
                .and_then(|n| n.to_str())
                .is_some_and(|n| toml.contains(n))
        })
        .collect()
}

/// `prepare` over every candidate root (core accounts only), results summed.
#[cfg(not(target_os = "android"))]
pub fn prepare_all(data_dir: &Path, key_hex: Option<&str>) -> Prepare {
    prepare_all_with_progress(data_dir, key_hex, &|_, _| {})
}

/// [`prepare_all`] with one event per database checked or migrated.
#[cfg(not(target_os = "android"))]
pub fn prepare_all_with_progress(
    data_dir: &Path,
    key_hex: Option<&str>,
    progress: &dyn Fn(usize, usize),
) -> Prepare {
    let mut total = Prepare { use_key: false, migrated: 0, already: 0, locked: 0 };
    let mut any_key = false;
    let mut any_db = false;
    let roots = core_roots(data_dir)
        .into_iter()
        .map(|r| {
            let dbs = listed_account_dbs(&r);
            (r, dbs)
        })
        .collect::<Vec<_>>();
    let db_count = roots.iter().map(|(_, dbs)| dbs.len()).sum();
    let mut previous = 0;
    for (_root, dbs) in roots {
        if dbs.is_empty() {
            continue;
        }
        let root_count = dbs.len();
        any_db = true;
        let p = prepare_dbs_with_progress(dbs, key_hex, &log, &|done, _| {
            progress(previous + done, db_count);
        });
        previous += root_count;
        any_key |= p.use_key;
        total.migrated += p.migrated;
        total.already += p.already;
        total.locked += p.locked;
    }
    total.use_key = any_key || (key_hex.is_some() && !any_db);
    total
}

/// Pure key decision for startup: (key, create, issue, adopted-legacy).
#[cfg(not(target_os = "android"))]
fn startup_decision(
    data_dir: &Path,
    scoped: Lookup,
    legacy_hex: Option<String>,
) -> (Option<String>, bool, Option<KeyIssue>, bool) {
    let mut lookup = scoped;
    let mut adopted = false;
    if let (true, Some(l)) = (matches!(lookup, Lookup::NoEntry | Lookup::Unavailable), legacy_hex) {
        let ours = core_roots(data_dir)
            .iter()
            .flat_map(|r| account_dbs(r))
            .any(|db| opens(&db, Some(l.as_str())));
        lookup = startup_lookup(lookup, Some(l), ours);
        adopted = matches!(lookup, Lookup::Found(_));
    }
    let (hex, create, issue) = decide_key(lookup, has_encrypted_any(data_dir));
    (hex, create, issue, adopted)
}

/// Desktop startup entry point: load/create the DEK, migrate plaintext
/// databases, and return the raw key for the sidecar env — `None` runs the
/// session without encryption. The third element is true when a PIN wrap or
/// a Windows Hello wrap is the key root: the session starts LOCKED (keyless
/// sidecar) until `pin_unlock` or `hello_unlock`.
/// Desktop startup with one callback per checked or migrated database.

// ---- Storage mode & legacy encrypted archive (#889) -----------------------

pub const LEGACY_ENCRYPTED_DIR: &str = "velta-encrypted-legacy";

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct LegacyEncryptedInfo {
    pub exists: bool,
    pub path: Option<String>,
    pub created_at: Option<String>,
    pub accounts: Vec<String>,
    pub size_bytes: u64,
}

pub fn legacy_encrypted_dir(data_dir: &Path) -> PathBuf {
    data_dir.join(LEGACY_ENCRYPTED_DIR)
}

pub fn dir_size_bytes(dir: &Path) -> u64 {
    let mut total = 0u64;
    let Ok(entries) = std::fs::read_dir(dir) else {
        return 0;
    };
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_dir() {
            total = total.saturating_add(dir_size_bytes(&p));
        } else if let Ok(meta) = entry.metadata() {
            total = total.saturating_add(meta.len());
        }
    }
    total
}

pub fn legacy_encrypted_info(data_dir: &Path) -> LegacyEncryptedInfo {
    let dir = legacy_encrypted_dir(data_dir);
    if !dir.is_dir() {
        return LegacyEncryptedInfo {
            exists: false,
            path: None,
            created_at: None,
            accounts: Vec::new(),
            size_bytes: 0,
        };
    }
    let meta_raw = std::fs::read_to_string(dir.join("migration-meta.json")).ok();
    let meta: Option<serde_json::Value> = meta_raw
        .as_deref()
        .and_then(|s| serde_json::from_str(s).ok());
    let created_at = meta
        .as_ref()
        .and_then(|m| m.get("created_at"))
        .and_then(|v| v.as_str())
        .map(String::from);
    let accounts = meta
        .as_ref()
        .and_then(|m| m.get("accounts"))
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default();
    LegacyEncryptedInfo {
        exists: true,
        path: Some(dir.to_string_lossy().into_owned()),
        created_at,
        accounts,
        size_bytes: dir_size_bytes(&dir),
    }
}

type StorageStatusCache = std::sync::Mutex<Option<(PathBuf, serde_json::Value)>>;

static STORAGE_STATUS_CACHE: StorageStatusCache = std::sync::Mutex::new(None);

pub fn invalidate_storage_status_cache() {
    if let Ok(mut slot) = STORAGE_STATUS_CACHE.lock() {
        *slot = None;
    }
}

fn cached_storage_status(
    cache: &StorageStatusCache,
    data_dir: &Path,
    compute: impl FnOnce(&Path) -> serde_json::Value,
) -> serde_json::Value {
    if let Ok(slot) = cache.lock() {
        if let Some((dir, value)) = slot.as_ref() {
            if dir.as_path() == data_dir {
                return value.clone();
            }
        }
    }
    // Never hold the mutex across SQLCipher opens or directory walks.
    let value = compute(data_dir);
    if let Ok(mut slot) = cache.lock() {
        *slot = Some((data_dir.to_path_buf(), value.clone()));
    }
    value
}

fn compute_storage_status(data_dir: &Path) -> serde_json::Value {
    let (mode, has_encrypted) = storage_summary(data_dir);
    let legacy = legacy_encrypted_info(data_dir);
    serde_json::json!({
        "mode": mode.as_str(),
        "has_encrypted": has_encrypted,
        "legacy": legacy,
        // #916: plaintext storage is retired — no conversion into standard mode.
        "can_convert": false,
    })
}

pub fn storage_status_json(data_dir: &Path) -> serde_json::Value {
    cached_storage_status(&STORAGE_STATUS_CACHE, data_dir, compute_storage_status)
}

/// Separate explicit action (#889): delete the preserved old Velta-only
/// encrypted profiles after the user has verified the converted standard
/// profiles. Never called automatically.
pub fn delete_legacy_encrypted(data_dir: &Path) -> Result<u64, String> {
    let dir = legacy_encrypted_dir(data_dir);
    if !dir.is_dir() {
        return Ok(0);
    }
    let freed = dir_size_bytes(&dir);
    std::fs::remove_dir_all(&dir)
        .map_err(|e| format!("failed to delete old encrypted profiles: {e}"))?;
    invalidate_storage_status_cache();
    log(&format!("deleted legacy encrypted profiles ({freed} bytes freed)"));
    Ok(freed)
}

/// Effective storage mode for this install (#889).
/// Single-pass status pair: runs `has_encrypted*` once instead of rescanning
/// every account DB again after `storage_mode` already computed it.
#[cfg(not(target_os = "android"))]
pub fn storage_summary(data_dir: &Path) -> (StorageMode, bool) {
    let has_encrypted = has_encrypted_any(data_dir);
    let mode = resolve_storage_mode(
        data_dir,
        has_encrypted,
        hello_locked(data_dir) || pin_locked(data_dir),
    );
    (mode, has_encrypted)
}

#[cfg(target_os = "android")]
pub fn storage_summary(data_dir: &Path) -> (StorageMode, bool) {
    let has_encrypted = has_encrypted(data_dir);
    let mode = resolve_storage_mode(data_dir, has_encrypted, false);
    (mode, has_encrypted)
}

#[cfg(not(target_os = "android"))]
pub fn storage_mode(data_dir: &Path) -> StorageMode {
    resolve_storage_mode(
        data_dir,
        has_encrypted_any(data_dir),
        hello_locked(data_dir) || pin_locked(data_dir),
    )
}

#[cfg(target_os = "android")]
pub fn storage_mode(data_dir: &Path) -> StorageMode {
    resolve_storage_mode(data_dir, has_encrypted(data_dir), false)
}

/// Whether any encrypted database currently exists under this install.
#[cfg(not(target_os = "android"))]
pub fn has_encrypted_profiles(data_dir: &Path) -> bool {
    has_encrypted_any(data_dir)
}

#[cfg(target_os = "android")]
pub fn has_encrypted_profiles(data_dir: &Path) -> bool {
    has_encrypted(data_dir)
}

#[cfg(not(target_os = "android"))]
pub fn startup_with_progress(
    accounts_data_dir: &Path,
    identity: &str,
    progress: &dyn Fn(usize, usize),
) -> (Option<String>, Option<KeyIssue>, bool) {
    let t0 = Instant::now();
    // #916: plaintext/standard storage is retired as a live mode. Upgrade a
    // leftover `standard` marker and fall through to the keyed path below;
    // `prepare_all` converts any plaintext databases to SQLCipher before the
    // sidecar opens them (interrupted `plain.bak` swaps recover inside prepare).
    if velta_dbkey::read_storage_mode(accounts_data_dir) == Some(StorageMode::Standard) {
        log("storage mode: upgrading legacy standard marker to velta-encrypted");
        if let Err(e) = write_storage_mode(accounts_data_dir, StorageMode::VeltaEncrypted) {
            log(&format!("mode marker upgrade failed: {e}"));
        }
    }
    // A wrap is the key root (the keychain item was removed when it was
    // set): no keychain read at all, no new key ever.
    if hello_locked(accounts_data_dir) || pin_locked(accounts_data_dir) {
        log("app-lock wrap present; starting locked");
        return (None, None, true);
    }
    let entry = keychain_entry(identity);
    let scoped = keychain_lookup(entry.as_ref());
    let legacy = if matches!(scoped, Lookup::NoEntry | Lookup::Unavailable) {
        match keychain_lookup(keychain_entry_legacy().as_ref()) {
            Lookup::Found(h) => Some(h),
            _ => None,
        }
    } else {
        None
    };
    let (mut hex, create, mut issue, adopted) = startup_decision(accounts_data_dir, scoped, legacy);
    if adopted {
        if let (Some(e), Some(h)) = (entry.as_ref(), hex.as_ref()) {
            let _ = e.set_password(h);
            log("adopted the legacy shared DEK into this identity's scoped item");
        }
    }
    if create {
        hex = create_dek(entry.as_ref());
        if hex.is_none() {
            issue = Some(KeyIssue::KeychainUnavailable);
        }
    }
    if let Some(i) = issue {
        log(&format!("key issue: {i:?}"));
    }
    let report = prepare_all_with_progress(accounts_data_dir, hex.as_deref(), progress);
    log(&format!(
        "prepare: {} newly encrypted, {} already encrypted, {} locked, key {} ({} ms)",
        report.migrated,
        report.already,
        report.locked,
        if report.use_key { "active" } else { "off" },
        t0.elapsed().as_millis()
    ));
    if report.use_key {
        (hex.map(|h| format!("x'{h}'")), issue, false)
    } else {
        (None, issue, false)
    }
}

#[cfg(all(not(target_os = "android"), test))]
fn startup(accounts_data_dir: &Path, identity: &str) -> (Option<String>, Option<KeyIssue>, bool) {
    startup_with_progress(accounts_data_dir, identity, &|_, _| {})
}

/// Android startup entry point (#178 phase 2): the DEK comes from the
/// Keystore via `org.velta.VeltaKeystore` (JNI, works on push/job cold
/// starts — no user auth bound to the KEK). Called from `init_android_core`
/// with the accounts ROOT (`<data>/accounts`, where `Accounts::new` puts
/// per-account dirs directly — desktop nests one level deeper through the
/// sidecar's cwd). The raw key is returned for [`install_env`] before
/// `Accounts::new`; a Keystore failure runs the session keyless, which
/// leaves already-encrypted databases closed until the Keystore works
/// again — nothing is recreated over them.
#[cfg(target_os = "android")]
pub fn android_startup(accounts_root: &Path) -> Option<String> {
    // #916: upgrade a leftover `standard` marker to encrypted; `prepare`
    // below converts any plaintext databases with the Keystore DEK.
    if velta_dbkey::read_storage_mode(accounts_root) == Some(StorageMode::Standard) {
        log("storage mode: upgrading legacy standard marker to velta-encrypted");
        if let Err(e) = write_storage_mode(accounts_root, StorageMode::VeltaEncrypted) {
            log(&format!("mode marker upgrade failed: {e}"));
        }
    }
    let t0 = Instant::now();
    let hex = crate::android_keystore_dek();
    let report = prepare(accounts_root, hex.as_deref());
    log(&format!(
        "prepare: {} newly encrypted, {} already encrypted, {} locked, key {} ({} ms)",
        report.migrated,
        report.already,
        report.locked,
        if report.use_key { "active" } else { "off" },
        t0.elapsed().as_millis()
    ));
    if report.use_key {
        hex.map(|h| format!("x'{h}'"))
    } else {
        None
    }
}

// ---- App-lock PIN (#178 phase 4, desktop) ---------------------------------
//
// The PIN replaces the OS keychain as the KEK source (plan §2.4):
// Argon2id(PIN, salt, 64 MiB / t=3) → AES-256-GCM wraps the SAME DEK into
// `<data>/dbkey.wrap`; setting a PIN removes the keychain item, clearing it
// rewrites the keychain. File layout:
// `VLTDW | u8 ver | u32 LE wrong-attempts | 16B salt | 12B nonce | 48B ct`.
// The attempts counter backs off online guessing only — a copied wrap can be
// attacked offline, so the PIN is a convenience root, not a stronger one.

#[cfg(not(target_os = "android"))]
pub fn pin_wrap_path(data_dir: &Path) -> PathBuf {
    data_dir.join("dbkey.wrap")
}

#[cfg(not(target_os = "android"))]
pub fn pin_locked(data_dir: &Path) -> bool {
    pin_wrap_path(data_dir).is_file()
}

fn derive_pin_kek(pin: &str, salt: &[u8]) -> [u8; 32] {
    use argon2::Argon2;
    let mut kek = [0u8; 32];
    let params = argon2::Params::new(64 * 1024, 3, 1, None).expect("static Argon2 params");
    Argon2::new(argon2::Algorithm::Argon2id, argon2::Version::V0x13, params)
        .hash_password_into(pin.as_bytes(), salt, &mut kek)
        .expect("Argon2id with static params cannot fail");
    kek
}

fn pin_header(counter: u32, salt: &[u8], nonce: &[u8]) -> Vec<u8> {
    let mut head = Vec::with_capacity(38);
    head.extend_from_slice(b"VLTDW");
    head.push(1);
    head.extend_from_slice(&counter.to_le_bytes());
    head.extend_from_slice(salt);
    head.extend_from_slice(nonce);
    head
}

/// Wrap `dek_hex` under `pin`. Rejects short PINs and non-hex DEKs.
pub fn pin_wrap_write(path: &Path, pin: &str, dek_hex: &str) -> Result<(), String> {
    if pin.chars().count() < 6 {
        return Err("pin too short".to_string());
    }
    if dek_hex.len() != 64 || !dek_hex.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err("bad dek".to_string());
    }
    let salt = crate::random_bytes::<16>();
    let nonce = crate::random_bytes::<12>();
    let head = pin_header(0, &salt, &nonce);
    pin_wait_clear(path);
    // The AAD binds everything EXCEPT the clear-text attempts counter
    // (bytes 6..10), which moves on wrong attempts without a rewrap.
    let mut aad = Vec::with_capacity(34);
    aad.extend_from_slice(&head[0..6]);
    aad.extend_from_slice(&salt);
    aad.extend_from_slice(&nonce);
    let ct = {
        use aes_gcm::aead::{Aead, KeyInit, Payload};
        use aes_gcm::{Aes256Gcm, Nonce};
        let cipher = Aes256Gcm::new((&derive_pin_kek(pin, &salt)).into());
        let dek = data_encoding::HEXLOWER
            .decode(dek_hex.as_bytes())
            .map_err(|_| "bad dek".to_string())?;
        cipher
            .encrypt(Nonce::from_slice(&nonce), Payload { msg: &dek, aad: &aad })
            .map_err(|_| "encrypt failed".to_string())?
    };
    let mut file = head;
    file.extend_from_slice(&ct);
    write_atomic(path, &file)?;
    // A fresh wrap starts from zero attempts.
    let _ = std::fs::remove_file(pin_counter_path(path));
    Ok(())
}

/// tmp + fsync + rename: a crash or full disk never leaves a torn or empty
/// wrap, and an existing wrap is replaced only by a complete one.
pub fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    use std::io::Write;
    let mut tmp_name = path.file_name().unwrap_or_default().to_os_string();
    tmp_name.push(".tmp");
    let tmp = path.with_file_name(tmp_name);
    let r = (|| -> std::io::Result<()> {
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        std::fs::rename(&tmp, path)?;
        if let Some(d) = path.parent() {
            sync_dir(d);
        }
        Ok(())
    })();
    r.map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("wrap write failed: {e}")
    })
}

/// The wrong-attempts counter lives in its own file next to the wrap
/// (`dbkey.wrap.attempts`). An attempt never rewrites the wrap: it is the
/// only copy of the key once the keychain item is gone, so a crash during an
/// attempt must not be able to tear it. The header counter (bytes 6..10) is
/// only read, for wraps written before this file existed.
pub fn pin_counter_path(wrap: &Path) -> PathBuf {
    let mut name = wrap.file_name().unwrap_or_default().to_os_string();
    name.push(".attempts");
    wrap.with_file_name(name)
}

/// Current counter: the side file when it is a complete record, else the
/// legacy header value. A torn side file costs only the counter.
fn pin_counter_load(wrap: &Path, header: u32) -> u32 {
    match std::fs::read(pin_counter_path(wrap)) {
        Ok(b) if b.len() == 4 => u32::from_le_bytes(b[..4].try_into().unwrap()),
        _ => header,
    }
}

/// Persist the counter via temp + fsync + rename; the wrap is not touched.
/// A failed write is logged, not swallowed silently.
fn pin_counter_store(wrap: &Path, counter: u32) {
    let side = pin_counter_path(wrap);
    if counter == 0 {
        // A success clears the counter. The legacy header value is ignored
        // once the side file says 0, so write 0 rather than delete when the
        // header still holds an old count.
        let header_zero = std::fs::read(wrap)
            .ok()
            .filter(|b| b.len() >= 10)
            .is_some_and(|b| b[6..10] == [0, 0, 0, 0]);
        if header_zero {
            let _ = std::fs::remove_file(&side);
            return;
        }
    }
    if let Err(e) = write_atomic(&side, &counter.to_le_bytes()) {
        log(&format!("pin attempt counter not saved: {e}"));
    }
}

fn backoff_secs(attempts: u32) -> u64 {
    match attempts {
        0 => 0,
        n => 30.min(1u64 << (n - 1).min(5)),
    }
}

/// What opening the PIN wrap produced.
pub enum PinOpen {
    /// The DEK hex, verified by the GCM tag.
    Dek(String),
    /// Wrong PIN; the wrap now records `attempts` and asks for `delay_secs`.
    Wrong { attempts: u32, delay_secs: u64 },
    /// Not a Velta wrap (truncated/foreign bytes) — locked, never reset.
    Corrupt,
}

/// Milliseconds since the Unix epoch. Tests shift it with `test_clock_advance`.
fn now_ms() -> u64 {
    let real = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    #[cfg(test)]
    {
        return real + TEST_CLOCK_SKEW.with(|c| c.get());
    }
    #[cfg(not(test))]
    real
}

#[cfg(test)]
thread_local! {
    static TEST_CLOCK_SKEW: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
fn test_clock_advance(ms: u64) {
    TEST_CLOCK_SKEW.with(|c| c.set(c.get() + ms));
}

/// The persisted "not before" time for the next PIN attempt lives next to the
/// wrap (`<wrap>.wait`, 8 bytes LE unix ms), written atomically and kept apart
/// from the wrap itself so a restart cannot skip the wait.
fn pin_wait_path(path: &Path) -> PathBuf {
    let mut name = path.file_name().map(|n| n.to_os_string()).unwrap_or_default();
    name.push(".wait");
    path.with_file_name(name)
}

/// Seconds left before the next attempt may run (0 = go ahead). A deadline
/// further out than the longest backoff (clock moved) is clamped to it.
fn pin_wait_left(path: &Path, now: u64) -> u64 {
    let Ok(b) = std::fs::read(pin_wait_path(path)) else { return 0 };
    let Ok(raw) = <[u8; 8]>::try_from(b.as_slice()) else { return 0 };
    let until = u64::from_le_bytes(raw);
    let left_ms = until.saturating_sub(now).min(backoff_secs(u32::MAX) * 1000);
    left_ms.div_ceil(1000)
}

fn pin_wait_store(path: &Path, until_ms: u64) {
    let _ = write_atomic(&pin_wait_path(path), &until_ms.to_le_bytes());
}

fn pin_wait_clear(path: &Path) {
    let _ = std::fs::remove_file(pin_wait_path(path));
}

pub fn pin_wrap_open(path: &Path, pin: &str) -> PinOpen {
    // Inside the wait window nothing runs: no key derivation, no counter
    // change; the caller just gets the remaining time back.
    let now = now_ms();
    let left = pin_wait_left(path, now);
    if left > 0 {
        // The side file holds the live counter; the header is only the
        // legacy fallback (it stays 0 on wraps written since the side
        // files exist). Reporting the stale header here would tell the
        // user "attempt 0" mid-wait, contradicting the pre-wait message.
        let header = std::fs::read(path)
            .ok()
            .filter(|b| b.len() >= 10)
            .map(|b| u32::from_le_bytes(b[6..10].try_into().unwrap()))
            .unwrap_or(0);
        let attempts = pin_counter_load(path, header);
        return PinOpen::Wrong { attempts, delay_secs: left };
    }
    pin_wrap_open_now(path, pin, now)
}

fn pin_wrap_open_now(path: &Path, pin: &str, now: u64) -> PinOpen {
    let bytes = match std::fs::read(path) {
        Ok(b) => b,
        Err(e) => {
            log(&format!("pin wrap unreadable: {e}"));
            return PinOpen::Corrupt;
        }
    };
    if bytes.len() != 86 || &bytes[0..5] != b"VLTDW" || bytes[5] != 1 {
        return PinOpen::Corrupt;
    }
    let attempts = pin_counter_load(path, u32::from_le_bytes(bytes[6..10].try_into().unwrap()));
    let (salt, nonce, ct) = (&bytes[10..26], &bytes[26..38], &bytes[38..]);
    let mut aad = Vec::with_capacity(34);
    aad.extend_from_slice(&bytes[0..6]);
    aad.extend_from_slice(salt);
    aad.extend_from_slice(nonce);
    let open = (|| {
        use aes_gcm::aead::{Aead, KeyInit, Payload};
        use aes_gcm::{Aes256Gcm, Nonce};
        let cipher = Aes256Gcm::new((&derive_pin_kek(pin, salt)).into());
        let dek = cipher.decrypt(Nonce::from_slice(nonce), Payload { msg: ct, aad: &aad }).ok()?;
        Some(data_encoding::HEXLOWER.encode(&dek))
    })();
    match open {
        Some(hex) => {
            pin_counter_store(path, 0);
            pin_wait_clear(path);
            PinOpen::Dek(hex)
        }
        None => {
            let attempts = attempts.saturating_add(1);
            pin_counter_store(path, attempts);
            let delay_secs = backoff_secs(attempts);
            pin_wait_store(path, now + delay_secs * 1000);
            PinOpen::Wrong { attempts, delay_secs }
        }
    }
}

/// Verify the wrap with `old_pin` (when a PIN is already set), wrap the DEK
/// under `new_pin`, and drop the keychain item — the PIN replaces it. A
/// Windows Hello wrap, when that is the only copy, is decrypted to read the
/// same DEK. The DEK itself never changes, so a running keyed session is
/// unaffected.
#[cfg(not(target_os = "android"))]
pub fn pin_set(data_dir: &Path, old_pin: Option<&str>, new_pin: &str, identity: &str) -> Result<(), String> {
    let path = pin_wrap_path(data_dir);
    let dek = if path.is_file() {
        let Some(old) = old_pin else { return Err("current-pin-required".to_string()) };
        match pin_wrap_open(&path, old) {
            PinOpen::Dek(dek) => dek,
            PinOpen::Wrong { delay_secs, .. } => return Err(format!("retry:{delay_secs}")),
            PinOpen::Corrupt => return Err("corrupt".to_string()),
        }
    } else if hello_locked(data_dir) {
        #[cfg(windows)]
        {
            hello_dek(data_dir)?
        }
        #[cfg(not(windows))]
        {
            return Err("no-key".to_string());
        }
    } else {
        match keychain_lookup(keychain_entry(identity).as_ref()) {
            Lookup::Found(dek) => dek,
            Lookup::NoEntry => return Err("no-key".to_string()),
            Lookup::Unavailable => return Err("keychain-unavailable".to_string()),
        }
    };
    pin_wrap_write(&path, new_pin, &dek)?;
    invalidate_storage_status_cache();
    // Paranoia: the wrap must open with the exact PIN we just wrote.
    if !matches!(pin_wrap_open(&path, new_pin), PinOpen::Dek(_)) {
        let _ = std::fs::remove_file(&path);
        return Err("wrap verify failed".to_string());
    }
    if let Some(entry) = keychain_entry(identity) {
        match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => {}
            Err(e) => log(&format!("keychain delete failed: {e}")),
        }
    }
    log("app-lock PIN is now the key root; keychain item removed");
    Ok(())
}

/// Verify `pin`, store the DEK back in the keychain, remove the wrap.
/// A Windows Hello wrap that is still present stays the key root — the
/// keychain item is not restored.
#[cfg(not(target_os = "android"))]
pub fn pin_clear(data_dir: &Path, pin: &str, identity: &str) -> Result<(), String> {
    let path = pin_wrap_path(data_dir);
    let dek = match pin_wrap_open(&path, pin) {
        PinOpen::Dek(dek) => dek,
        PinOpen::Wrong { delay_secs, .. } => return Err(format!("retry:{delay_secs}")),
        PinOpen::Corrupt => return Err("corrupt".to_string()),
    };
    if hello_locked(data_dir) {
        let _ = std::fs::remove_file(&path);
        invalidate_storage_status_cache();
        log("app-lock PIN removed; Windows Hello remains the key root");
        return Ok(());
    }
    let Some(entry) = keychain_entry(identity) else {
        return Err("keychain-unavailable".to_string());
    };
    // The wrap is the only copy of the key until the store PROVES it kept
    // the write; a dropped write must not delete it (custody rule, #527).
    if !store_dek_verified(&entry, &dek) {
        return Err("keychain-unavailable".to_string());
    }
    let _ = std::fs::remove_file(&path);
    invalidate_storage_status_cache();
    log("app-lock PIN removed; DEK back in the keychain");
    Ok(())
}

/// Verify `pin` and migrate any plaintext databases — returns the raw key
/// for the respawned sidecar env. The wrap's counter resets on success.
#[cfg(not(target_os = "android"))]
pub fn pin_unlock(data_dir: &Path, pin: &str) -> Result<String, String> {
    let path = pin_wrap_path(data_dir);
    let hex = match pin_wrap_open(&path, pin) {
        PinOpen::Dek(hex) => hex,
        PinOpen::Wrong { attempts, delay_secs } => {
            log(&format!("pin unlock: wrong PIN (attempt {attempts}, wait {delay_secs} s)"));
            return Err(format!("retry:{delay_secs}"));
        }
        PinOpen::Corrupt => return Err("corrupt".to_string()),
    };
    // #527: never re-key unless the wrap that holds this DEK is durably on
    // disk where startup() reads it.
    if !pin_wrap_path(data_dir).is_file() {
        return Err("wrap-missing".to_string());
    }
    let report = prepare_all(data_dir, Some(&hex));
    if !report.use_key {
        return Err("prepare-failed".to_string());
    }
    log(&format!(
        "pin unlock: {} migrated, {} already encrypted, {} locked",
        report.migrated, report.already, report.locked
    ));
    Ok(format!("x'{hex}'"))
}

// ---- Windows Hello (#178) -------------------------------------------------
//
// Same custody rule as the PIN: the wrap file replaces the keychain item.
// File layout: `VLTHW | u8 ver=1 | 12B nonce | 48B AES-GCM ct` of the DEK
// (66 bytes). The wrapping key is derived from the Hello signature
// (`win_hello.rs`); decrypting asks Windows Hello every time.

#[cfg(windows)]
pub fn hello_wrap_path(data_dir: &Path) -> PathBuf {
    data_dir.join("dbkey.wrap.hello")
}

/// Wrap body inside a well-formed Hello wrap. Wrong magic or length is not
/// a wrap.
#[cfg(any(windows, test))]
pub fn hello_wrap_ct(bytes: &[u8]) -> Option<&[u8]> {
    if bytes.len() != 66 || &bytes[0..5] != b"VLTHW" || bytes[5] != 1 {
        return None;
    }
    Some(&bytes[6..])
}

#[cfg(not(target_os = "android"))]
pub fn hello_locked(data_dir: &Path) -> bool {
    #[cfg(windows)]
    {
        std::fs::read(hello_wrap_path(data_dir))
            .ok()
            .is_some_and(|b| hello_wrap_ct(&b).is_some())
    }
    #[cfg(not(windows))]
    {
        let _ = data_dir;
        false
    }
}

#[cfg(windows)]
fn hello_ct(data_dir: &Path) -> Result<Vec<u8>, String> {
    let bytes = std::fs::read(hello_wrap_path(data_dir)).map_err(|_| "corrupt".to_string())?;
    hello_wrap_ct(&bytes)
        .map(|ct| ct.to_vec())
        .ok_or_else(|| "corrupt".to_string())
}

#[cfg(windows)]
fn hello_dek(data_dir: &Path) -> Result<String, String> {
    let raw = crate::win_hello::open(&hello_ct(data_dir)?)?;
    Ok(data_encoding::HEXLOWER.encode(&raw))
}

#[cfg(windows)]
fn drop_keychain(identity: &str) {
    if let Some(entry) = keychain_entry(identity) {
        match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => {}
            Err(e) => log(&format!("keychain delete failed: {e}")),
        }
    }
}

/// Read the current DEK from the PIN wrap, the Hello wrap, or the keychain.
#[cfg(windows)]
fn current_dek(data_dir: &Path, pin: Option<&str>, identity: &str) -> Result<String, String> {
    let path = pin_wrap_path(data_dir);
    if path.is_file() {
        let Some(pin) = pin else { return Err("current-pin-required".to_string()) };
        return match pin_wrap_open(&path, pin) {
            PinOpen::Dek(dek) => Ok(dek),
            PinOpen::Wrong { delay_secs, .. } => Err(format!("retry:{delay_secs}")),
            PinOpen::Corrupt => Err("corrupt".to_string()),
        };
    }
    if hello_locked(data_dir) {
        return hello_dek(data_dir);
    }
    match keychain_lookup(keychain_entry(identity).as_ref()) {
        Lookup::Found(dek) => Ok(dek),
        Lookup::NoEntry => Err("no-key".to_string()),
        Lookup::Unavailable => Err("keychain-unavailable".to_string()),
    }
}

/// Wrap the DEK under the Hello credential and drop the keychain copy. One
/// Hello prompt total (the sign in `seal`; creation rides it on first use).
/// The PIN wrap, if any, stays as the fallback.
#[cfg(windows)]
pub fn hello_set(data_dir: &Path, pin: Option<&str>, identity: &str) -> Result<(), String> {
    if hello_locked(data_dir) {
        return Ok(());
    }
    let dek_hex = current_dek(data_dir, pin, identity)?;
    let dek = data_encoding::HEXLOWER
        .decode(dek_hex.as_bytes())
        .map_err(|_| "bad dek".to_string())?;
    let ct = crate::win_hello::seal(&dek)?;
    let mut file = Vec::with_capacity(6 + ct.len());
    file.extend_from_slice(b"VLTHW");
    file.push(1);
    file.extend_from_slice(&ct);
    let path = hello_wrap_path(data_dir);
    write_atomic(&path, &file)?;
    invalidate_storage_status_cache();
    drop_keychain(identity);
    log("Windows Hello is now a key root; keychain item removed");
    Ok(())
}

/// Unwrap with Hello. If a PIN wrap remains, only the Hello wrap is
/// removed. Otherwise the DEK goes back to the keychain.
#[cfg(windows)]
pub fn hello_clear(data_dir: &Path, identity: &str) -> Result<(), String> {
    let dek = hello_dek(data_dir)?;
    let path = hello_wrap_path(data_dir);
    if pin_locked(data_dir) {
        let _ = std::fs::remove_file(&path);
        invalidate_storage_status_cache();
        log("Windows Hello removed; app-lock PIN remains the key root");
        return Ok(());
    }
    let Some(entry) = keychain_entry(identity) else {
        return Err("keychain-unavailable".to_string());
    };
    // Same custody rule as pin_clear: the Hello wrap is the only copy of
    // the key until the store proves it kept the write (#527 shape).
    if !store_dek_verified(&entry, &dek) {
        return Err("keychain-unavailable".to_string());
    }
    let _ = std::fs::remove_file(&path);
    invalidate_storage_status_cache();
    log("Windows Hello removed; DEK back in the keychain");
    Ok(())
}

/// Prompt Hello and migrate any plaintext databases. Returns the raw key
/// for the respawned sidecar env.
#[cfg(windows)]
pub fn hello_unlock(data_dir: &Path, identity: &str) -> Result<String, String> {
    let hex = hello_dek(data_dir)?;
    let report = prepare_all(data_dir, Some(&hex));
    if !report.use_key {
        return Err("prepare-failed".to_string());
    }
    drop_keychain(identity);
    log(&format!(
        "hello unlock: {} migrated, {} already encrypted, {} locked",
        report.migrated, report.already, report.locked
    ));
    Ok(format!("x'{hex}'"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;
    use std::sync::atomic::{AtomicUsize, Ordering};

    const KEY: &str = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";
    const OTHER: &str = "ff112233445566778899aabbccddeeff00112233445566778899aabbccddee00";

    static TMP_N: AtomicUsize = AtomicUsize::new(0);

    fn tmpdir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "velta-dbkey-test-{}-{}",
            std::process::id(),
            TMP_N.fetch_add(1, Ordering::SeqCst)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// A tiny stand-in for a core database: the counted tables exist and a
    /// marker row is in msgs, so verification has something to bite on.
    fn plant_plain_db(dir: &Path, rows: i64) -> PathBuf {
        std::fs::create_dir_all(dir).unwrap();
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
    fn migration_round_trip_and_rollback_copy() {
        let dir = tmpdir();
        // Production layout: prepare() scans <root>/<account-uuid>/dc.db.
        let db = plant_plain_db(&dir.join("acc1"), 3);

        let p = prepare(&dir, Some(KEY));
        assert_eq!((p.migrated, p.already, p.locked, p.use_key), (1, 0, 0, true));

        // Encrypted now, plaintext no longer; rows and version survived.
        assert!(!opens(&db, None));
        assert!(!opens(&db, Some(OTHER)));
        assert_eq!(keyed_count(&db, KEY, "SELECT count(*) FROM msgs"), 3);
        assert_eq!(keyed_count(&db, KEY, "PRAGMA user_version"), 7);
        // #916: the plaintext rollback copy is verified and removed on the
        // same boot as the migration.
        let bak = dir.join("acc1").join("dc.db.plain.bak");
        assert!(!bak.exists(), "plain.bak removed on the migration boot");

        // Second startup: classified ours, still keyed.
        let p = prepare(&dir, Some(KEY));
        assert_eq!((p.migrated, p.already, p.use_key), (0, 1, true));
        assert!(!bak.exists());
        assert_eq!(keyed_count(&db, KEY, "SELECT count(*) FROM msgs"), 3);
    }

    #[test]
    fn foreign_database_is_locked_never_touched() {
        let dir = tmpdir();
        let db = plant_plain_db(&dir.join("acc1"), 1);
        // A completed previous lifecycle: encrypted with someone else's key,
        // its rollback copy already pruned.
        prepare(&dir, Some(OTHER));
        let _ = std::fs::remove_file(dir.join("acc1").join("dc.db.plain.bak"));
        assert!(!opens(&db, None));
        let p = prepare(&dir, Some(KEY));
        assert_eq!((p.locked, p.already, p.migrated), (1, 0, 0));
        // Untouched: still exactly the bytes the other key produced.
        assert!(opens(&db, Some(OTHER)));
        assert!(!dir.join("acc1").join("dc.db.plain.bak").exists());
    }

    #[test]
    fn interrupted_swap_restores_then_migrates() {
        let dir = tmpdir();
        let db = plant_plain_db(&dir.join("acc1"), 2);
        std::fs::rename(&db, dir.join("acc1").join("dc.db.plain.bak")).unwrap();
        std::fs::write(&db, b"not a database at all").unwrap();
        // Without the migration marker nothing proves a swap was interrupted:
        // the unreadable file is left alone and the backup kept.
        let p = prepare(&dir, Some(KEY));
        assert_eq!((p.locked, p.migrated), (1, 0));
        assert!(dir.join("acc1").join("dc.db.plain.bak").exists());
        std::fs::write(dir.join("acc1").join("dc.db.migrating"), b"1").unwrap();

        // The marked interrupted swap is rolled back to the plaintext backup and
        // the migration is redone in the same run.
        let p = prepare(&dir, Some(KEY));
        assert_eq!((p.locked, p.migrated, p.already), (0, 1, 0));
        assert!(!opens(&db, None));
        assert!(opens(&db, Some(KEY)));
        assert_eq!(keyed_count(&db, KEY, "SELECT count(*) FROM msgs"), 2);
    }

    #[test]
    fn policy_keyless_session_when_a_first_migration_fails() {
        let dir = tmpdir();
        let db = plant_plain_db(&dir.join("acc1"), 1);
        // Make the export target un-creatable: the migration fails, nothing
        // is encrypted yet, so the session must stay keyless and the
        // plaintext db must be untouched (retry next start, no lockout).
        std::fs::create_dir_all(dir.join("acc1").join("dc.db.enc")).unwrap();
        let p = prepare(&dir, Some(KEY));
        assert_eq!((p.migrated, p.already, p.locked, p.use_key), (0, 0, 0, false));
        assert!(opens(&db, None));

        // No keychain key at all: nothing is ever migrated.
        let dir2 = tmpdir();
        let db2 = plant_plain_db(&dir2.join("acc1"), 1);
        let p = prepare(&dir2, None);
        assert_eq!((p.migrated, p.use_key), (0, false));
        assert!(opens(&db2, None));
    }

    /// H3: a healthy encrypted db plus a leftover plain.bak must survive a
    /// start with no key or another key (the old branch deleted the live db).
    #[test]
    fn foreign_start_never_replaces_live_db_with_plain_bak() {
        for start in [None, Some(OTHER)] {
            let dir = tmpdir();
            let acc = dir.join("acc1");
            let db = plant_plain_db(&acc, 3);
            std::fs::copy(&db, acc.join("dc.db.plain.bak")).unwrap();
            assert!(velta_dbkey::convert(&db, None, KEY, "plain.bak", "migrating", &log).is_ok());
            // migrate() renamed the plain copy to .plain.bak; re-plant an old one
            std::fs::write(acc.join("dc.db.plain.bak"), b"").unwrap();
            let bak = plant_plain_db(&dir.join("old"), 1);
            std::fs::rename(&bak, acc.join("dc.db.plain.bak")).unwrap();

            let _ = prepare(&dir, start);

            assert_eq!(
                keyed_count(&db, KEY, "SELECT count(*) FROM msgs"),
                3,
                "live encrypted db destroyed (start key {start:?})"
            );
        }
    }

    /// Marker (proof of an unfinished swap) => quarantine, never delete.
    #[test]
    fn marker_rollback_quarantines_instead_of_deleting() {
        let dir = tmpdir();
        let acc = dir.join("acc1");
        let db = plant_plain_db(&acc, 2);
        std::fs::rename(&db, acc.join("dc.db.plain.bak")).unwrap();
        std::fs::write(&db, b"torn garbage not a database").unwrap();
        std::fs::write(acc.join("dc.db.migrating"), b"1").unwrap();

        let _ = prepare(&dir, Some(KEY));

        assert!(std::fs::read_dir(&acc).unwrap().flatten().any(|e| e
            .file_name()
            .to_string_lossy()
            .starts_with("dc.db.locked-")));
    }

    #[test]
    fn test_keys_are_64_hex() {
        for k in [KEY, OTHER] {
            assert_eq!(k.len(), 64);
            assert!(k.chars().all(|c| c.is_ascii_hexdigit()));
        }
    }

    /// Crash after `dc.db -> dc.db.plain.bak` but before `dc.db.enc ->
    /// dc.db`: no live db at all. Must restore and re-migrate, not let the
    /// core create a fresh database and later prune the only copy.
    #[test]
    fn crash_between_renames_restores_and_remigrates() {
        let dir = tmpdir();
        let acc = dir.join("acc1");
        let db = plant_plain_db(&acc, 4);
        std::fs::rename(&db, acc.join("dc.db.plain.bak")).unwrap();
        // A half-written export may also be left behind.
        std::fs::write(acc.join("dc.db.enc"), b"partial").unwrap();
        assert!(!db.exists());
        assert!(!has_encrypted(&dir));

        let p = prepare(&dir, Some(KEY));
        assert_eq!((p.migrated, p.locked, p.use_key), (1, 0, true));
        assert_eq!(keyed_count(&db, KEY, "SELECT count(*) FROM msgs"), 4);
        assert!(!acc.join("dc.db.enc").exists());

        // Next start: backup verified against the live db, then pruned.
        let p = prepare(&dir, Some(KEY));
        assert_eq!(p.already, 1);
        assert!(!acc.join("dc.db.plain.bak").exists());
    }

    /// The original failure: a FRESH keyed db sits where the data was and
    /// the plaintext backup still has it. The backup must never be pruned.
    #[test]
    fn backup_kept_when_live_db_is_not_the_same_data() {
        let dir = tmpdir();
        let acc = dir.join("acc1");
        let db = plant_plain_db(&acc, 5);
        let bak = acc.join("dc.db.plain.bak");
        std::fs::rename(&db, &bak).unwrap();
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

        let p = prepare(&dir, Some(KEY));
        assert_eq!(p.already, 1);
        assert!(bak.exists(), "backup with more data must be kept");
        assert!(opens(&bak, None));
    }

    /// The original bug: counts shrink in real use (message deletes,
    /// ephemeral housekeeping), so a grow-only check kept the plaintext
    /// backup forever next to the encrypted database. A shrunk live db
    /// with the same identity must still prune it.
    #[test]
    fn shrunk_live_db_still_prunes_the_backup() {
        let dir = tmpdir();
        let acc = dir.join("acc1");
        let db = plant_plain_db(&acc, 3);
        assert!(velta_dbkey::convert(&db, None, KEY, "plain.bak", "migrating", &log).is_ok());
        let bak = acc.join("dc.db.plain.bak");
        assert!(bak.exists());
        // A session deleted every message before the next startup.
        {
            let c = Connection::open(&db).unwrap();
            c.pragma_update(None, "key", format!("x'{KEY}'")).unwrap();
            c.execute("DELETE FROM msgs", []).unwrap();
        }
        let p = prepare(&dir, Some(KEY));
        assert_eq!(p.already, 1);
        assert!(!bak.exists(), "identity matches: backup pruned despite the shrink");
    }

    /// The address alone is not the whole identity: the same address over
    /// different OpenPGP key material keeps the backup.
    #[test]
    fn backup_kept_when_key_material_differs() {
        let dir = tmpdir();
        let acc = dir.join("acc1");
        let db = plant_plain_db(&acc, 1);
        let bak = acc.join("dc.db.plain.bak");
        std::fs::rename(&db, &bak).unwrap();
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
        let p = prepare(&dir, Some(KEY));
        assert_eq!(p.already, 1);
        assert!(bak.exists(), "different key material: backup kept");
    }

    /// A backup that never held an identity (a fresh, unconfigured
    /// account) has nothing of value — dropped regardless of the live db.
    #[test]
    fn identityless_backup_is_pruned() {
        let dir = tmpdir();
        let acc = dir.join("acc1");
        let db = plant_plain_db(&acc, 1);
        let bak = acc.join("dc.db.plain.bak");
        std::fs::rename(&db, &bak).unwrap();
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
        let p = prepare(&dir, Some(KEY));
        assert_eq!(p.already, 1);
        assert!(!bak.exists(), "identityless backup pruned");
    }

    #[test]
    fn key_policy_never_mixes_keys() {
        let k = || Lookup::Found(KEY.to_string());
        assert_eq!(decide_key(k(), true), (Some(KEY.to_string()), false, None));
        assert_eq!(decide_key(k(), false), (Some(KEY.to_string()), false, None));
        // Fresh install: create.
        assert_eq!(decide_key(Lookup::NoEntry, false), (None, true, None));
        // Encrypted data but no key: do NOT create, report it.
        assert_eq!(decide_key(Lookup::NoEntry, true), (None, false, Some(KeyIssue::KeyMissing)));
        assert_eq!(decide_key(Lookup::Unavailable, true), (None, false, Some(KeyIssue::KeyMissing)));
        // No keychain at all (Linux without Secret Service): plaintext, reported.
        assert_eq!(
            decide_key(Lookup::Unavailable, false),
            (None, false, Some(KeyIssue::KeychainUnavailable))
        );
    }

    #[test]
    fn has_encrypted_detects_keyed_databases() {
        let dir = tmpdir();
        plant_plain_db(&dir.join("acc1"), 1);
        assert!(!has_encrypted(&dir));
        prepare(&dir, Some(KEY));
        assert!(has_encrypted(&dir));
    }

    #[test]
    fn pin_wrap_roundtrip_and_backoff() {
        let dir = tmpdir();
        let wrap = pin_wrap_path(&dir);
        assert!(matches!(pin_wrap_write(&wrap, "12345", KEY), Err(_)), "short PIN refused");

        pin_wrap_write(&wrap, "123456", KEY).unwrap();
        assert!(matches!(pin_wrap_open(&wrap, "123456"), PinOpen::Dek(d) if d == KEY));
        assert!(!matches!(pin_wrap_open(&wrap, OTHER), PinOpen::Dek(_)));

        // Wrong attempts back off 1s, 2s, … and the counter is clear-text
        // (the OTHER attempt above already counted).
        test_clock_advance(60_000);
        assert!(matches!(pin_wrap_open(&wrap, "000000"), PinOpen::Wrong { attempts: 2, delay_secs: 2 }));
        test_clock_advance(60_000);
        assert!(matches!(pin_wrap_open(&wrap, "000000"), PinOpen::Wrong { attempts: 3, delay_secs: 4 }));
        // The right PIN still opens and resets the counter.
        test_clock_advance(60_000);
        assert!(matches!(pin_wrap_open(&wrap, "123456"), PinOpen::Dek(d) if d == KEY));
        assert!(matches!(pin_wrap_open(&wrap, "000000"), PinOpen::Wrong { attempts: 1, delay_secs: 1 }));
        assert_eq!(backoff_secs(10), 30, "capped");
    }

    /// Inside the wait window an attempt returns the remaining time without
    /// deriving a key (a correct PIN is refused too), the deadline survives a
    /// restart (it is a file), and it expires with the clock.
    #[test]
    fn pin_wait_is_enforced_before_key_derivation() {
        let dir = tmpdir();
        let wrap = pin_wrap_path(&dir);
        pin_wrap_write(&wrap, "123456", KEY).unwrap();
        assert!(matches!(pin_wrap_open(&wrap, "000000"), PinOpen::Wrong { attempts: 1, delay_secs: 1 }));
        test_clock_advance(1_000);
        assert!(matches!(pin_wrap_open(&wrap, "000000"), PinOpen::Wrong { attempts: 2, delay_secs: 2 }));

        // Immediately again: refused with the remaining wait, counter
        // untouched — both for a wrong and for the CORRECT pin (derivation
        // never runs inside the window). The window is written directly,
        // at 30 s of real wall time: the deadline races the runner, and
        // now_ms() is captured at attempt ENTRY, so a slow derivation eats
        // the window before the next call — two CI runs died on 2 s and 4 s
        // natural windows exactly this way. 30 s cannot be crossed by any
        // derivation this test can produce; expiry is then driven
        // deterministically through the test clock below.
        pin_wait_store(&wrap, now_ms() + 30_000);
        let before = std::fs::read(&wrap).unwrap();
        let t = std::time::Instant::now();
        for pin in ["000000", "123456"] {
            match pin_wrap_open(&wrap, pin) {
                PinOpen::Wrong { attempts: 2, delay_secs } => assert!(delay_secs >= 25),
                _ => panic!("attempt inside the wait must be refused"),
            }
        }
        // Two real derivations cost far more than this (64 MiB, t=3 each —
        // seconds), so a 2 s bound still proves none happened while leaving
        // CI-load headroom (the old 50 ms bound flaked on Windows runners).
        assert!(t.elapsed() < std::time::Duration::from_millis(2000), "no key derivation in the wait");
        assert_eq!(std::fs::read(&wrap).unwrap(), before, "counter not touched");

        // The deadline is persisted: a fresh process reads the same file.
        assert!(pin_wait_path(&wrap).is_file());
        assert!(pin_wait_left(&wrap, now_ms()) > 0);

        // Past the deadline the right PIN opens and clears the wait.
        test_clock_advance(31_000);
        assert!(matches!(pin_wrap_open(&wrap, "123456"), PinOpen::Dek(d) if d == KEY));
        assert!(!pin_wait_path(&wrap).exists());
    }

    /// A well-formed Hello wrap body: magic + version + 60 wrap bytes.
    #[cfg(windows)]
    fn hello_wrap_bytes(magic: &[u8; 5], ver: u8) -> Vec<u8> {
        let mut b = Vec::new();
        b.extend_from_slice(magic);
        b.push(ver);
        b.resize(66, 0xAB);
        b
    }

    #[cfg(windows)]
    #[test]
    fn hello_wrap_rejects_a_foreign_header() {
        assert!(hello_wrap_ct(&hello_wrap_bytes(b"VLTHW", 1)).is_some());
        assert!(hello_wrap_ct(&hello_wrap_bytes(b"XXXXX", 1)).is_none());
        assert!(hello_wrap_ct(&hello_wrap_bytes(b"VLTHW", 2)).is_none());
        // Wrong length is not a wrap, even with the right magic.
        assert!(hello_wrap_ct(b"VLTHW\x01tiny").is_none());
        assert!(hello_wrap_ct(b"VLTHW").is_none());
    }

    #[cfg(windows)]
    #[test]
    fn hello_availability_probe_does_not_crash() {
        let _on = crate::win_hello::available();
    }

    #[cfg(windows)]
    #[test]
    fn hello_wrap_file_starts_locked_and_pin_clear_keeps_it() {
        let dir = tmpdir();
        std::fs::write(hello_wrap_path(&dir), hello_wrap_bytes(b"VLTHW", 1)).unwrap();
        let (key, issue, locked) = startup(&dir, "test");
        assert!(key.is_none() && issue.is_none() && locked);
        assert!(hello_locked(&dir));

        pin_wrap_write(&pin_wrap_path(&dir), "123456", KEY).unwrap();
        pin_clear(&dir, "123456", "test").unwrap();
        assert!(!pin_wrap_path(&dir).exists());
        assert!(hello_locked(&dir));
    }

    #[test]
    fn pin_wrap_corrupt_is_locked_never_reset() {
        let dir = tmpdir();
        let wrap = pin_wrap_path(&dir);
        pin_wrap_write(&wrap, "123456", KEY).unwrap();
        let mut bytes = std::fs::read(&wrap).unwrap();
        bytes[0] = b'X'; // foreign magic
        std::fs::write(&wrap, bytes).unwrap();
        assert!(matches!(pin_wrap_open(&wrap, "123456"), PinOpen::Corrupt));
        let dir2 = tmpdir();
        std::fs::write(pin_wrap_path(&dir2), b"tiny").unwrap();
        assert!(matches!(pin_wrap_open(&pin_wrap_path(&dir2), "123456"), PinOpen::Corrupt));
    }

    #[test]
    fn pin_unlock_migrates_and_returns_the_key() {
        let dir = tmpdir();
        let db = plant_plain_db(&dir.join("acc1"), 2);
        std::fs::write(dir.join("accounts.toml"), "acc1").unwrap();
        pin_wrap_write(&pin_wrap_path(&dir), "654321", KEY).unwrap();
        assert!(pin_locked(&dir));

        let raw = pin_unlock(&dir, "654321").unwrap();
        assert_eq!(raw, format!("x'{KEY}'"));
        assert_eq!(keyed_count(&db, KEY, "SELECT count(*) FROM msgs"), 2);
        assert!(!opens(&db, None));

        // Wrong PIN: retry backoff, data untouched.
        assert!(matches!(
            pin_unlock(&dir, "000000"),
            Err(e) if e.starts_with("retry:")
        ));
        assert!(opens(&db, Some(KEY)));
        assert_eq!(keyed_count(&db, KEY, "SELECT count(*) FROM msgs"), 2);
        test_clock_advance(60_000);

        // Second unlock: already encrypted, same key back.
        assert_eq!(pin_unlock(&dir, "654321").unwrap(), raw);
    }

    /// #541: shallow layout (`<data>/<uuid>/dc.db`, what the sidecar uses).
    /// A foreign-keyed db must make startup refuse to mint a DEK.
    #[test]
    fn startup_does_not_mint_over_shallow_encrypted_dbs() {
        let dir = tmpdir();
        let db = plant_plain_db(&dir.join("acc1"), 2);
        let p = prepare(&dir, Some(OTHER)); // foreign key encrypts it
        assert_eq!(p.migrated, 1);
        assert!(opens(&db, Some(OTHER)));
        // the old startup looked only here and saw nothing (root cause)
        assert!(!has_encrypted(&dir.join("accounts")));
        let (hex, create, issue, _) = startup_decision(&dir, Lookup::NoEntry, None);
        assert_eq!((hex, create, issue), (None, false, Some(KeyIssue::KeyMissing)));
    }

    #[test]
    fn startup_does_not_mint_over_nested_encrypted_dbs() {
        let dir = tmpdir();
        let root = dir.join("accounts");
        let db = plant_plain_db(&root.join("acc1"), 2);
        prepare(&root, Some(OTHER));
        assert!(opens(&db, Some(OTHER)));
        let (hex, create, issue, _) = startup_decision(&dir, Lookup::NoEntry, None);
        assert_eq!((hex, create, issue), (None, false, Some(KeyIssue::KeyMissing)));
    }

    #[test]
    fn startup_mints_on_truly_fresh_dir() {
        let dir = tmpdir();
        assert_eq!(startup_decision(&dir, Lookup::NoEntry, None), (None, true, None, false));
    }

    /// #889 review (P2-5): a downgrade — an older binary without mode-file
    /// awareness re-encrypted the plaintext databases while the mode marker
    /// still said standard — must flip the marker back to velta-encrypted
    /// and take the keyed path (locked screen when the key is gone) instead
    /// of booting keyless into profiles it cannot open.
    #[test]
    fn standard_mode_flips_back_when_a_db_does_not_open_keyless() {
        let dir = tmpdir();
        let db = plant_plain_db(&dir.join("acc1"), 2);
        std::fs::write(dir.join("accounts.toml"), "acc1").unwrap();
        // The old binary's unconditional keyed startup.
        prepare(&dir, Some(KEY));
        assert!(opens(&db, Some(KEY)));
        write_storage_mode(&dir, StorageMode::Standard).unwrap();

        let identity = format!("downgrade-{}", std::process::id());
        let (hex, issue, locked) = startup_with_progress(&dir, &identity, &|_, _| {});
        assert!(hex.is_none(), "no key may be handed over: {hex:?}");
        assert!(issue.is_some(), "the key problem must surface");
        assert!(!locked);
        // The marker was flipped back for the next start.
        assert_eq!(velta_dbkey::read_storage_mode(&dir), Some(StorageMode::VeltaEncrypted));
        // The re-encrypted database was not touched.
        assert!(opens(&db, Some(KEY)));
        assert!(!opens(&db, None));
    }

    /// #916: a standard marker never boots keyless anymore. Even with a PIN
    /// wrap present it flips to velta-encrypted and locks until unlock; the
    /// unlock then runs `prepare_all` and converts the plaintext DB in place.
    #[test]
    fn standard_marker_upgrades_and_unlock_converts_plaintext_db() {
        let dir = tmpdir();
        let db = plant_plain_db(&dir.join("acc1"), 3);
        std::fs::write(dir.join("accounts.toml"), "acc1").unwrap();
        pin_wrap_write(&pin_wrap_path(&dir), "654321", KEY).unwrap();
        write_storage_mode(&dir, StorageMode::Standard).unwrap();

        let (hex, issue, locked) = startup_with_progress(&dir, "unused-identity", &|_, _| {});
        assert_eq!((hex, issue, locked), (None, None, true));
        assert_eq!(velta_dbkey::read_storage_mode(&dir), Some(StorageMode::VeltaEncrypted));

        let raw = pin_unlock(&dir, "654321").unwrap();
        assert_eq!(raw, format!("x'{KEY}'"));
        assert!(!opens(&db, None), "db is now SQLCipher encrypted");
        assert!(opens(&db, Some(KEY)), "db opens with the PIN wrap's DEK");
    }

    /// #527: unlock on a shallow store must migrate/see the real dbs.
    #[test]
    fn pin_unlock_migrates_shallow_layout() {
        let dir = tmpdir();
        let db = plant_plain_db(&dir.join("acc1"), 3);
        std::fs::write(dir.join("accounts.toml"), "acc1").unwrap();
        pin_wrap_write(&pin_wrap_path(&dir), "654321", KEY).unwrap();
        // callers used to pass <data>/accounts, which is empty here
        let raw = pin_unlock(&dir, "654321").unwrap();
        assert_eq!(raw, format!("x'{KEY}'"));
        assert!(opens(&db, Some(KEY)));
    }

    /// Nested layout: root is <data>/accounts, wrap is in <data>.
    #[test]
    fn pin_unlock_migrates_nested_layout() {
        let dir = tmpdir();
        let root = dir.join("accounts");
        let db = plant_plain_db(&root.join("acc1"), 3);
        std::fs::write(root.join("accounts.toml"), "acc1").unwrap();
        pin_wrap_write(&pin_wrap_path(&dir), "654321", KEY).unwrap();
        pin_unlock(&dir, "654321").unwrap();
        assert!(opens(&db, Some(KEY)));
    }

    /// #527: no wrap, no re-key. A keyless plaintext store must stay
    /// plaintext when unlock has nothing durable to stand on.
    #[test]
    fn pin_unlock_without_wrap_never_rekeys() {
        for nested in [false, true] {
            let dir = tmpdir();
            let root = if nested { dir.join("accounts") } else { dir.clone() };
            let db = plant_plain_db(&root.join("acc1"), 2);
            std::fs::write(root.join("accounts.toml"), "acc1").unwrap();
            assert!(pin_unlock(&dir, "654321").is_err());
            assert!(opens(&db, None), "store must stay plaintext (nested={nested})");
        }
    }

    /// A credential store that accepts the write but does not keep it must
    /// not yield a key (the shared-store loss behind #527).
    #[test]
    fn persist_verified_rejects_lost_writes() {
        assert!(!persist_verified(|_| Ok(()), || None, KEY));
        assert!(!persist_verified(|_| Ok(()), || Some(OTHER.to_string()), KEY));
        assert!(!persist_verified(|_| Err("denied".into()), || Some(KEY.to_string()), KEY));
        assert!(persist_verified(|_| Ok(()), || Some(KEY.to_string()), KEY));
    }

    /// An attempt must never rewrite the file that holds the only key wrap:
    /// a crash mid-write would leave the profile keyless.
    #[test]
    fn wrong_attempt_never_rewrites_the_wrap() {
        let dir = tmpdir();
        let wrap = pin_wrap_path(&dir);
        pin_wrap_write(&wrap, "123456", KEY).unwrap();
        let before = std::fs::read(&wrap).unwrap();
        assert!(matches!(pin_wrap_open(&wrap, "000000"), PinOpen::Wrong { attempts: 1, .. }));
        // The wait window is enforced — an immediate retry is refused
        // without deriving — so step past it like the roundtrip test does.
        test_clock_advance(60_000);
        assert!(matches!(pin_wrap_open(&wrap, "000000"), PinOpen::Wrong { attempts: 2, .. }));
        assert_eq!(std::fs::read(&wrap).unwrap(), before, "wrap bytes changed on a wrong attempt");
        test_clock_advance(60_000);
        assert!(matches!(pin_wrap_open(&wrap, "123456"), PinOpen::Dek(d) if d == KEY));
        assert_eq!(std::fs::read(&wrap).unwrap(), before, "wrap bytes changed on a right attempt");
    }

    /// A torn/garbage counter file costs at most the counter, never the key.
    #[test]
    fn torn_counter_file_does_not_lose_the_key() {
        let dir = tmpdir();
        let wrap = pin_wrap_path(&dir);
        pin_wrap_write(&wrap, "123456", KEY).unwrap();
        assert!(matches!(pin_wrap_open(&wrap, "000000"), PinOpen::Wrong { attempts: 1, .. }));
        std::fs::write(pin_counter_path(&wrap), b"\x01").unwrap(); // torn
        assert!(matches!(pin_wrap_open(&wrap, "123456"), PinOpen::Dek(d) if d == KEY));
        assert!(matches!(pin_wrap_open(&wrap, "000000"), PinOpen::Wrong { attempts: 1, .. }));
    }

    /// A legacy wrap with a non-zero in-header counter keeps backing off,
    /// and re-wrapping (PIN change) starts from zero.
    #[test]
    fn legacy_header_counter_is_honoured_and_rewrap_resets() {
        let dir = tmpdir();
        let wrap = pin_wrap_path(&dir);
        pin_wrap_write(&wrap, "123456", KEY).unwrap();
        let mut b = std::fs::read(&wrap).unwrap();
        b[6..10].copy_from_slice(&3u32.to_le_bytes());
        std::fs::write(&wrap, &b).unwrap();
        assert!(matches!(pin_wrap_open(&wrap, "000000"), PinOpen::Wrong { attempts: 4, .. }));
        pin_wrap_write(&wrap, "654321", KEY).unwrap();
        assert!(matches!(pin_wrap_open(&wrap, "000000"), PinOpen::Wrong { attempts: 1, .. }));
    }

    #[test]
    fn wrap_write_is_atomic_and_replaces() {
        let dir = tmpdir();
        let wrap = pin_wrap_path(&dir);
        pin_wrap_write(&wrap, "123456", KEY).unwrap();
        pin_wrap_write(&wrap, "654321", OTHER).unwrap();
        assert!(!wrap.with_file_name("dbkey.wrap.tmp").exists());
        assert!(matches!(pin_wrap_open(&wrap, "654321"), PinOpen::Dek(d) if d == OTHER));
    }

    /// (b) prepare_all only encrypts dbs the core's accounts.toml names, at
    /// a root that has one: a stray dc.db, an unlisted dir and a nested
    /// tree under a shallow root stay untouched.
    #[test]
    fn prepare_all_touches_only_listed_core_accounts() {
        let dir = tmpdir();
        let mine = plant_plain_db(&dir.join("uuid-mine"), 1);
        let stray = plant_plain_db(&dir.join("p2p-blobs"), 1);
        let nested = plant_plain_db(&dir.join("accounts").join("uuid-n"), 1); // no toml at that level
        std::fs::write(dir.join("accounts.toml"), "uuid-mine").unwrap();
        let p = prepare_all(&dir, Some(KEY));
        assert_eq!(p.migrated, 1);
        assert!(opens(&mine, Some(KEY)));
        assert!(opens(&stray, None), "unlisted dir untouched");
        assert!(opens(&nested, None), "nested tree without its own toml untouched");
    }

    #[cfg(not(target_os = "android"))]
    #[test]
    fn storage_summary_matches_individual_queries() {
        let dir = tmpdir();
        let empty = storage_summary(&dir);
        assert!(empty == (storage_mode(&dir), has_encrypted_profiles(&dir)));
        assert!(!empty.1);

        let _ = plant_plain_db(&dir.join("uuid-mine"), 1);
        std::fs::write(dir.join("accounts.toml"), "uuid-mine").unwrap();
        let p = prepare_all(&dir, Some(KEY));
        assert_eq!(p.migrated, 1);
        let keyed = storage_summary(&dir);
        assert!(keyed.1, "encrypted db detected after prepare_all");
        assert!(keyed == (storage_mode(&dir), has_encrypted_profiles(&dir)));
    }

    #[test]
    fn storage_status_cache_hits_until_cleared() {
        use std::cell::Cell;
        let cache: StorageStatusCache = std::sync::Mutex::new(None);
        let calls = Cell::new(0usize);
        let dir_a = PathBuf::from("/tmp/pa-storage-cache-a");
        let dir_b = PathBuf::from("/tmp/pa-storage-cache-b");
        let load = |dir: &Path| {
            cached_storage_status(&cache, dir, |d| {
                calls.set(calls.get() + 1);
                let n = calls.get();
                serde_json::json!({ "dir": d.to_string_lossy(), "n": n })
            })
        };
        assert_eq!(load(&dir_a)["n"], 1);
        assert_eq!(load(&dir_a)["n"], 1);
        assert_eq!(calls.get(), 1, "cache hit skips scan");
        assert_eq!(load(&dir_b)["n"], 2, "different root recomputes");
        assert_eq!(load(&dir_b)["n"], 2);
        *cache.lock().unwrap() = None;
        assert_eq!(load(&dir_a)["n"], 3, "cleared cache recomputes");
        invalidate_storage_status_cache();
    }

    #[cfg(target_os = "android")]
    #[test]
    fn install_env_is_the_process_writer() {
        install_env("x'deadbeef'");
        assert_eq!(std::env::var("VELTA_DB_KEY").ok().as_deref(), Some("x'deadbeef'"));
    }
}
