//! Sealed small JSON stores (#621): scheduled messages, saved SOCKS5
//! proxies and WebSocket transports in the app's local data dir.
//!
//! Each store is sealed with AES-256-GCM under its own subkey, derived with
//! HKDF-SHA256 from the live attachment key (itself HKDF-SHA256 of the
//! install DEK, see velta-attachment) with a versioned per-store info
//! string. The store's file name is bound in as AAD together with the
//! format prefix and the info string, so a sealed file copied over another
//! store (or renamed) fails authentication instead of opening.
//!
//! Layout: "vss1:" + base64(12-byte nonce | ciphertext | 16-byte tag).
//!
//! Session state follows the live attachment key ([`crate::ATTACHMENT_KEY`]),
//! which the key custody sets when the DEK is applied and drops on lock:
//!   - key present: sealed mode; a plaintext file from an older build is
//!     sealed in place on first access (atomic temp + fsync + rename, then
//!     read back and verified).
//!   - no key, app locked (PIN / biometric / Windows Hello lock screen): the
//!     stores are neither read nor written.
//!   - no key, not locked (no encryption on this install, or the keychain is
//!     unavailable): plaintext, as before.
//! - A sealed file is never read as plaintext and never overwritten while no
//!   key is available, whatever the lock flag says.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use hkdf::Hkdf;
use sha2::Sha256;
use velta_attachment::AttachmentKey;
use zeroize::Zeroizing;

pub const PREFIX: &str = "vss1:";
pub const LOCKED_ERR: &str = "locked: the app is locked";

/// Set while the app-lock screen holds the DEK back.
static APP_LOCKED: AtomicBool = AtomicBool::new(false);

pub fn set_app_locked(locked: bool) {
    APP_LOCKED.store(locked, Ordering::SeqCst);
    // Keep Dash (`velta-xfer`) gated on the same session lock flag: every
    // lock/unlock/boot path already calls set_app_locked.
    velta_xfer::set_app_locked(locked);
}

pub fn app_locked() -> bool {
    APP_LOCKED.load(Ordering::SeqCst)
}

/// One sealed store: its file name (AAD) and HKDF info string.
#[derive(Clone, Copy, Debug)]
pub struct Store {
    pub file: &'static str,
    pub info: &'static [u8],
}

pub const SCHEDULED: Store = Store {
    file: crate::scheduled_store::FILE,
    info: b"velta/tauri/scheduled-store/v1",
};
pub const PROXIES: Store = Store {
    file: crate::proxy::store::FILE,
    info: b"velta/tauri/proxy-store/v1",
};
pub const WS_TRANSPORT: Store = Store {
    file: crate::ws_transport::FILE,
    info: b"velta/tauri/ws-transport/v1",
};

/// Every store sealed here, for the eager migration after the key is set.
pub const ALL: [Store; 3] = [SCHEDULED, PROXIES, WS_TRANSPORT];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum State {
    /// Plaintext file on disk.
    Plain,
    /// Sealed file, opened with this store's subkey.
    Sealed,
    /// Missing file (NotFound only).
    Missing,
    /// Sealed (or the app is locked) and no key is available.
    Locked,
    /// Present but neither valid JSON nor openable with this key/store, or a
    /// read error other than NotFound occurred.
    Unreadable,
}

fn live_key() -> Option<AttachmentKey> {
    crate::ATTACHMENT_KEY
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
}

fn subkey(key: &AttachmentKey, store: Store) -> Zeroizing<[u8; 32]> {
    let hk = Hkdf::<Sha256>::new(None, key.hkdf_ikm());
    let mut out = Zeroizing::new([0u8; 32]);
    hk.expand(store.info, out.as_mut())
        .expect("32-byte HKDF output");
    out
}

fn aad(store: Store, file_name: &str) -> Vec<u8> {
    let mut aad = Vec::with_capacity(PREFIX.len() + store.info.len() + file_name.len() + 2);
    aad.extend_from_slice(PREFIX.as_bytes());
    aad.push(0);
    aad.extend_from_slice(store.info);
    aad.push(0);
    aad.extend_from_slice(file_name.as_bytes());
    aad
}

fn file_name(path: &Path, store: Store) -> String {
    path.file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(store.file)
        .to_string()
}

pub fn is_sealed_bytes(bytes: &[u8]) -> bool {
    bytes.starts_with(PREFIX.as_bytes())
}

/// Seals `plain` for `store` stored under `file_name`.
pub fn seal_as(
    key: &AttachmentKey,
    store: Store,
    file_name: &str,
    plain: &[u8],
) -> Result<String, String> {
    let k = subkey(key, store);
    let cipher =
        Aes256Gcm::new_from_slice(k.as_slice()).map_err(|_| "invalid store key".to_string())?;
    let mut nonce = [0u8; 12];
    getrandom::getrandom(&mut nonce).map_err(|e| e.to_string())?;
    let aad = aad(store, file_name);
    let ct = cipher
        .encrypt(
            Nonce::from_slice(&nonce),
            Payload {
                msg: plain,
                aad: &aad,
            },
        )
        .map_err(|_| "store sealing failed".to_string())?;
    let mut raw = Vec::with_capacity(12 + ct.len());
    raw.extend_from_slice(&nonce);
    raw.extend_from_slice(&ct);
    Ok(format!("{PREFIX}{}", data_encoding::BASE64.encode(&raw)))
}

/// Opens a sealed document for `store` stored under `file_name`.
pub fn open_as(
    key: &AttachmentKey,
    store: Store,
    file_name: &str,
    sealed: &str,
) -> Result<Vec<u8>, String> {
    let body = sealed
        .trim()
        .strip_prefix(PREFIX)
        .ok_or("not a sealed store")?;
    let raw = data_encoding::BASE64
        .decode(body.as_bytes())
        .map_err(|_| "sealed store is corrupt".to_string())?;
    if raw.len() < 12 + 16 {
        return Err("sealed store is corrupt".into());
    }
    let k = subkey(key, store);
    let cipher =
        Aes256Gcm::new_from_slice(k.as_slice()).map_err(|_| "invalid store key".to_string())?;
    let aad = aad(store, file_name);
    cipher
        .decrypt(
            Nonce::from_slice(&raw[..12]),
            Payload {
                msg: &raw[12..],
                aad: &aad,
            },
        )
        .map_err(|_| "sealed store authentication failed".to_string())
}

/// temp file (0600) in the same directory, fsync, rename over `path`, fsync dir.
pub fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let dir = path.parent().ok_or("no parent dir")?;
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let mut tmp = tempfile::Builder::new()
        .prefix(".vss-")
        .tempfile_in(dir)
        .map_err(|e| e.to_string())?;
    tmp.as_file_mut()
        .write_all(bytes)
        .map_err(|e| e.to_string())?;
    tmp.as_file().sync_all().map_err(|e| e.to_string())?;
    tmp.persist(path).map_err(|e| e.error.to_string())?;
    #[cfg(unix)]
    if let Ok(d) = std::fs::File::open(dir) {
        let _ = d.sync_all();
    }
    Ok(())
}

fn locked_now(bytes: Option<&[u8]>) -> bool {
    app_locked() || bytes.is_some_and(is_sealed_bytes)
}

/// Reads `store` at `path`, sealing a plaintext file in place when a key is
/// available. `Ok(None)` = no file. `Err(LOCKED_ERR)` while locked.
pub fn read(path: &Path, store: Store) -> Result<Option<Vec<u8>>, String> {
    let bytes = match std::fs::read(path) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return if app_locked() && live_key().is_none() {
                Err(LOCKED_ERR.into())
            } else {
                Ok(None)
            };
        }
        Err(e) => return Err(e.to_string()),
    };
    let name = file_name(path, store);
    match live_key() {
        Some(key) => {
            if is_sealed_bytes(&bytes) {
                let text = std::str::from_utf8(&bytes)
                    .map_err(|_| "sealed store is corrupt".to_string())?;
                open_as(&key, store, &name, text).map(Some)
            } else {
                // Plaintext from an older build: seal it in place.
                migrate_plain(path, store, &key, &bytes)?;
                Ok(Some(bytes))
            }
        }
        None => {
            if locked_now(Some(&bytes)) {
                Err(LOCKED_ERR.into())
            } else {
                Ok(Some(bytes))
            }
        }
    }
}

fn migrate_plain(
    path: &Path,
    store: Store,
    key: &AttachmentKey,
    plain: &[u8],
) -> Result<(), String> {
    // Only a JSON document is migrated; anything else is left untouched.
    if serde_json::from_slice::<serde_json::Value>(plain)
        .map(|v| !v.is_object())
        .unwrap_or(true)
    {
        return Ok(());
    }
    let name = file_name(path, store);
    let sealed = seal_as(key, store, &name, plain)?;
    write_atomic(path, sealed.as_bytes())?;
    // Verify the sealed copy opens to the same bytes before trusting it.
    let back = std::fs::read_to_string(path).map_err(|e| e.to_string())?;
    if open_as(key, store, &name, &back)? != plain {
        return Err("sealed store verification failed".into());
    }
    // A crash mid-write by an older build could leave a plaintext temp copy.
    let _ = std::fs::remove_file(path.with_extension("json.tmp"));
    if let Some(dir) = path.parent() {
        let _ = std::fs::remove_file(dir.join(format!("{}.tmp", store.file)));
    }
    Ok(())
}

/// Writes `bytes` (plaintext JSON) to `store` at `path`, sealed when a key
/// is available. Refuses while locked.
pub fn write(path: &Path, store: Store, bytes: &[u8]) -> Result<(), String> {
    match live_key() {
        Some(key) => {
            let sealed = seal_as(&key, store, &file_name(path, store), bytes)?;
            write_atomic(path, sealed.as_bytes())
        }
        None => {
            let existing = std::fs::read(path).ok();
            if locked_now(existing.as_deref()) {
                return Err(LOCKED_ERR.into());
            }
            write_atomic(path, bytes)
        }
    }
}

/// Removes the store file. Refuses while locked.
#[allow(dead_code)]
pub fn remove(path: &Path, _store: Store) -> Result<(), String> {
    if live_key().is_none() && locked_now(std::fs::read(path).ok().as_deref()) {
        return Err(LOCKED_ERR.into());
    }
    match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

/// State of the store at `path`, without changing anything.
pub fn state(path: &Path) -> State {
    let bytes = match std::fs::read(path) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return if app_locked() && live_key().is_none() {
                State::Locked
            } else {
                State::Missing
            };
        }
        // A transient read failure on an existing file is not "missing":
        // Missing would let store_unavailable / unavailable save over it.
        Err(_) => return State::Unreadable,
    };
    let sealed = is_sealed_bytes(&bytes);
    match live_key() {
        Some(key) => {
            if !sealed {
                return State::Plain;
            }
            let store = ALL
                .iter()
                .copied()
                .find(|s| path.file_name().and_then(|n| n.to_str()) == Some(s.file));
            match (store, std::str::from_utf8(&bytes)) {
                (Some(s), Ok(t)) if open_as(&key, s, s.file, t).is_ok() => State::Sealed,
                _ => State::Unreadable,
            }
        }
        None if locked_now(Some(&bytes)) => State::Locked,
        None => State::Plain,
    }
}

/// Seals plaintext stores in `dir` right away (called once the key is set),
/// so they do not wait for their first use.
pub fn migrate_dir(dir: &Path) {
    if live_key().is_none() {
        return;
    }
    for store in ALL {
        let p: PathBuf = dir.join(store.file);
        if let Ok(bytes) = std::fs::read(&p) {
            if !is_sealed_bytes(&bytes) {
                if let Err(e) = read(&p, store) {
                    crate::log(&format!("store seal: {} not sealed: {e}", store.file));
                }
            }
        }
    }
}

#[cfg(test)]
pub(crate) mod test_support {
    use super::*;
    use std::sync::{Mutex, MutexGuard};

    /// The live key and lock flag are process-wide: store tests serialize.
    pub static GLOBAL: Mutex<()> = Mutex::new(());

    pub fn key(n: u8) -> AttachmentKey {
        AttachmentKey::from_db_key(&format!("x'{}'", format!("{n:02x}").repeat(32)))
            .unwrap()
            .unwrap()
    }

    pub struct Session(#[allow(dead_code)] MutexGuard<'static, ()>);

    impl Session {
        pub fn new() -> Self {
            let g = GLOBAL.lock().unwrap_or_else(|e| e.into_inner());
            Self::set(None, false);
            Session(g)
        }
        pub fn set(key: Option<AttachmentKey>, locked: bool) {
            *crate::ATTACHMENT_KEY
                .lock()
                .unwrap_or_else(|e| e.into_inner()) = key;
            set_app_locked(locked);
        }
    }

    impl Drop for Session {
        fn drop(&mut self) {
            Self::set(None, false);
        }
    }

    pub fn tmp(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("velta-store-seal-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }
}

#[cfg(test)]
mod tests {
    use super::test_support::*;
    use super::*;

    #[test]
    fn seal_open_round_trip_and_fresh_nonce() {
        let k = key(1);
        for s in ALL {
            let sealed = seal_as(&k, s, s.file, br#"{"a":1}"#).unwrap();
            assert!(sealed.starts_with(PREFIX));
            assert!(!sealed.contains("\"a\""));
            assert_eq!(open_as(&k, s, s.file, &sealed).unwrap(), br#"{"a":1}"#);
            assert_ne!(sealed, seal_as(&k, s, s.file, br#"{"a":1}"#).unwrap());
            // Wrong key fails closed.
            assert!(open_as(&key(2), s, s.file, &sealed).is_err());
            // Tampered ciphertext fails closed.
            let mut t = sealed.clone().into_bytes();
            let i = PREFIX.len() + 20;
            t[i] = if t[i] == b'A' { b'B' } else { b'A' };
            assert!(open_as(&k, s, s.file, std::str::from_utf8(&t).unwrap()).is_err());
        }
    }

    #[test]
    fn subkeys_differ_per_store_and_swapped_files_are_rejected() {
        let k = key(3);
        // A blob sealed for one store never opens as another, even under its own name.
        let sealed = seal_as(&k, PROXIES, PROXIES.file, b"{}").unwrap();
        assert!(open_as(&k, WS_TRANSPORT, PROXIES.file, &sealed).is_err());
        assert!(open_as(&k, SCHEDULED, PROXIES.file, &sealed).is_err());
        // Same store key, other file name (AAD): rejected.
        let sealed = seal_as(&k, PROXIES, "proxies.json", b"{}").unwrap();
        assert!(open_as(&k, PROXIES, "proxies-copy.json", &sealed).is_err());

        // On disk: swap proxies.json and ws_transport.json.
        let _s = Session::new();
        Session::set(Some(k.clone()), false);
        let dir = tmp("swap");
        write(&dir.join(PROXIES.file), PROXIES, br#"{"proxies":["p"]}"#).unwrap();
        write(
            &dir.join(WS_TRANSPORT.file),
            WS_TRANSPORT,
            br#"{"proxies":["w"]}"#,
        )
        .unwrap();
        let p = std::fs::read(dir.join(PROXIES.file)).unwrap();
        let w = std::fs::read(dir.join(WS_TRANSPORT.file)).unwrap();
        std::fs::write(dir.join(PROXIES.file), &w).unwrap();
        std::fs::write(dir.join(WS_TRANSPORT.file), &p).unwrap();
        assert!(read(&dir.join(PROXIES.file), PROXIES).is_err());
        assert!(read(&dir.join(WS_TRANSPORT.file), WS_TRANSPORT).is_err());
        assert_eq!(state(&dir.join(PROXIES.file)), State::Unreadable);
    }

    #[test]
    fn plaintext_is_sealed_in_place_on_first_keyed_access() {
        let _s = Session::new();
        let dir = tmp("migrate");
        let plain = br#"{"version":1,"items":[{"id":"a","text":"secret-later"}]}"#;
        std::fs::write(dir.join(SCHEDULED.file), plain).unwrap();
        std::fs::write(dir.join("scheduled.json.tmp"), plain).unwrap();
        // No key, not locked: plaintext stays readable and stays plain.
        assert_eq!(
            read(&dir.join(SCHEDULED.file), SCHEDULED)
                .unwrap()
                .as_deref(),
            Some(&plain[..])
        );
        assert_eq!(std::fs::read(dir.join(SCHEDULED.file)).unwrap(), plain);

        Session::set(Some(key(4)), false);
        migrate_dir(&dir);
        let disk = std::fs::read(dir.join(SCHEDULED.file)).unwrap();
        assert!(is_sealed_bytes(&disk));
        assert!(!disk.windows(11).any(|w| w == b"secret-late"));
        assert!(
            !dir.join("scheduled.json.tmp").exists(),
            "plaintext temp leftover removed"
        );
        assert_eq!(
            read(&dir.join(SCHEDULED.file), SCHEDULED)
                .unwrap()
                .as_deref(),
            Some(&plain[..])
        );
        assert_eq!(state(&dir.join(SCHEDULED.file)), State::Sealed);
        assert!(std::fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .all(|e| !e.file_name().to_string_lossy().starts_with(".vss-")));

        // Writes stay sealed.
        write(
            &dir.join(SCHEDULED.file),
            SCHEDULED,
            br#"{"version":1,"items":[]}"#,
        )
        .unwrap();
        assert!(is_sealed_bytes(
            &std::fs::read(dir.join(SCHEDULED.file)).unwrap()
        ));
    }

    #[test]
    fn locked_refuses_reads_and_writes() {
        let _s = Session::new();
        let dir = tmp("locked");
        let p = dir.join(PROXIES.file);
        Session::set(Some(key(5)), false);
        write(&p, PROXIES, br#"{"proxies":[{"pass":"pw"}]}"#).unwrap();
        let sealed = std::fs::read(&p).unwrap();

        // Locked: key dropped, lock flag set.
        Session::set(None, true);
        assert_eq!(read(&p, PROXIES).unwrap_err(), LOCKED_ERR);
        assert_eq!(write(&p, PROXIES, b"{}").unwrap_err(), LOCKED_ERR);
        assert_eq!(remove(&p, PROXIES).unwrap_err(), LOCKED_ERR);
        assert_eq!(state(&p), State::Locked);
        assert_eq!(std::fs::read(&p).unwrap(), sealed);
        // Missing file while locked: still refused, nothing created.
        let q = dir.join(WS_TRANSPORT.file);
        assert_eq!(read(&q, WS_TRANSPORT).unwrap_err(), LOCKED_ERR);
        assert_eq!(write(&q, WS_TRANSPORT, b"{}").unwrap_err(), LOCKED_ERR);
        assert!(!q.exists());

        // Plaintext leftover while locked (not migrated yet): refused too.
        let r = dir.join(SCHEDULED.file);
        std::fs::write(&r, br#"{"items":[]}"#).unwrap();
        assert_eq!(read(&r, SCHEDULED).unwrap_err(), LOCKED_ERR);
        assert_eq!(write(&r, SCHEDULED, b"{}").unwrap_err(), LOCKED_ERR);

        // Key dropped without the lock flag (e.g. shutdown): a sealed file
        // is still never read or overwritten.
        Session::set(None, false);
        assert_eq!(read(&p, PROXIES).unwrap_err(), LOCKED_ERR);
        assert_eq!(write(&p, PROXIES, b"{}").unwrap_err(), LOCKED_ERR);
        assert_eq!(std::fs::read(&p).unwrap(), sealed);

        // Unlock: readable again.
        Session::set(Some(key(5)), false);
        assert_eq!(
            read(&p, PROXIES).unwrap().unwrap(),
            br#"{"proxies":[{"pass":"pw"}]}"#
        );
    }

    #[test]
    fn non_not_found_read_error_is_unreadable_never_missing() {
        let _s = Session::new();
        let dir = tmp("state-read-err");
        // A directory at the store path fails std::fs::read on both Windows
        // and Unix with an error other than NotFound.
        let p = dir.join(PROXIES.file);
        std::fs::create_dir_all(&p).unwrap();

        Session::set(Some(key(6)), false);
        assert_eq!(state(&p), State::Unreadable);

        Session::set(None, false);
        assert_eq!(state(&p), State::Unreadable);

        let missing = dir.join("absent.json");
        assert_eq!(state(&missing), State::Missing);
    }
}
