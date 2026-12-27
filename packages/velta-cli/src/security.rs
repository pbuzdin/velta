//! Security primitives for the terminal front-end (#928):
//! terminal-escape sanitizing, database-key custody, and the profile-lock probe.

use std::fs::{File, OpenOptions, TryLockError};
use std::io::{self, BufRead, IsTerminal, Read};
use std::path::{Path, PathBuf};

use anyhow::{anyhow, bail, Context, Result};
use zeroize::{Zeroize, Zeroizing};

// ---------------------------------------------------------------------------
// Terminal sanitizer
// ---------------------------------------------------------------------------

/// Longest escape sequence we will swallow before giving up and resuming
/// normal output. Bounds the work an attacker can hide behind one ESC.
const MAX_SEQ: usize = 4096;

fn is_bidi_control(c: char) -> bool {
    matches!(c,
        '\u{061C}'
        | '\u{200E}'..='\u{200F}'
        | '\u{202A}'..='\u{202E}'
        | '\u{2066}'..='\u{2069}'
    )
}

/// Strip everything a terminal could interpret from untrusted text:
/// ANSI CSI / OSC / DCS / APC / PM / SOS sequences (7-bit ESC and 8-bit C1
/// introducers), other ESC sequences, C0/C1 control characters, and Unicode
/// bidi override / isolate controls.
///
/// `multiline = false` also folds newlines, carriage returns and tabs into
/// spaces (chat titles, sender names, one-line previews). `multiline = true`
/// keeps `\n` and `\t` (message bodies).
pub fn sanitize_terminal_text(input: &str, multiline: bool) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\x1b' => {
                skip_escape(&mut chars);
            }
            // 8-bit C1 introducers.
            '\u{9b}' => skip_csi(&mut chars),
            '\u{9d}' => skip_until_st(&mut chars, true),
            '\u{90}' | '\u{98}' | '\u{9e}' | '\u{9f}' => skip_until_st(&mut chars, false),
            '\n' | '\t' if multiline => out.push(c),
            '\n' | '\t' | '\r' => out.push(' '),
            c if is_bidi_control(c) => {}
            c if c.is_control() => {}
            c => out.push(c),
        }
    }
    out
}

/// Single-line convenience wrapper.
pub fn sanitize_line(input: &str) -> String {
    sanitize_terminal_text(input, false)
}

type Chars<'a> = std::iter::Peekable<std::str::Chars<'a>>;

fn skip_escape(chars: &mut Chars<'_>) {
    let Some(&next) = chars.peek() else { return };
    match next {
        '[' => {
            chars.next();
            skip_csi(chars);
        }
        ']' => {
            chars.next();
            skip_until_st(chars, true);
        }
        'P' | 'X' | '^' | '_' => {
            chars.next();
            skip_until_st(chars, false);
        }
        // ESC followed by another control (e.g. ESC ESC): drop the ESC only,
        // the next iteration handles the control itself.
        c if c.is_control() => {}
        // nF sequences: ESC + intermediates (0x20..=0x2F) + final byte,
        // e.g. charset selection `ESC ( B`.
        '\u{20}'..='\u{2f}' => {
            let mut n = 0;
            while let Some(&c) = chars.peek() {
                if ('\u{20}'..='\u{2f}').contains(&c) && n < MAX_SEQ {
                    chars.next();
                    n += 1;
                } else {
                    break;
                }
            }
            if let Some(&c) = chars.peek() {
                if !c.is_control() {
                    chars.next();
                }
            }
        }
        // Two-byte ESC sequences (ESC c, ESC 7, ESC =, ...).
        _ => {
            chars.next();
        }
    }
}

/// CSI: parameter bytes 0x30..=0x3F, intermediate bytes 0x20..=0x2F, one
/// final byte 0x40..=0x7E. A control character aborts the sequence (and is
/// dropped by the main loop).
fn skip_csi(chars: &mut Chars<'_>) {
    let mut n = 0;
    while let Some(&c) = chars.peek() {
        n += 1;
        if n > MAX_SEQ {
            return;
        }
        match c {
            '\u{20}'..='\u{3f}' => {
                chars.next();
            }
            '\u{40}'..='\u{7e}' => {
                chars.next();
                return;
            }
            _ => return,
        }
    }
}

/// OSC / DCS / APC / PM / SOS: swallow until ST (`ESC \` or U+009C). OSC may
/// also end with BEL. The terminator is consumed.
fn skip_until_st(chars: &mut Chars<'_>, bel_terminates: bool) {
    let mut n = 0;
    while let Some(c) = chars.next() {
        n += 1;
        if n > MAX_SEQ {
            return;
        }
        match c {
            '\u{9c}' => return,
            '\x07' if bel_terminates => return,
            '\x1b' => {
                if chars.peek() == Some(&'\u{5c}') {
                    chars.next();
                }
                return;
            }
            _ => {}
        }
    }
}

// ---------------------------------------------------------------------------
// Database key custody
// ---------------------------------------------------------------------------

/// A 256-bit database key as canonical lower-case bare hex. Wiped on drop.
pub struct DbKey(Zeroizing<String>);

impl DbKey {
    pub fn parse(raw: &str) -> Option<Self> {
        velta_dbkey::canonical_dek(raw).map(|h| DbKey(Zeroizing::new(h)))
    }
    pub fn hex(&self) -> &str {
        &self.0
    }
    /// The only form the core treats as a raw key (`x'<hex>'`).
    pub fn core_form(&self) -> Zeroizing<String> {
        Zeroizing::new(velta_dbkey::core_env_key(&self.0))
    }
}

impl std::fmt::Debug for DbKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("DbKey(<redacted>)")
    }
}

/// Read the key from the first line of stdin (`--db-key-stdin`).
pub fn key_from_stdin() -> Result<DbKey> {
    let mut line = Zeroizing::new(String::new());
    io::stdin()
        .lock()
        .take(4096)
        .read_line(&mut line)
        .context("reading the database key from stdin")?;
    DbKey::parse(&line).ok_or_else(|| anyhow!("stdin did not contain a 256-bit hex database key"))
}

pub const CLI_KEYRING_SERVICE: &str = "chat.velta.dbkey.org.velta.cli";
pub const DESKTOP_KEYRING_SERVICES: [&str; 2] = ["chat.velta.dbkey.org.velta", "chat.velta.dbkey"];

pub fn key_from_keyring(services: &[&str]) -> Option<DbKey> {
    match keyring_lookup(services) {
        KeyringLookup::Found(key) => Some(key),
        _ => None,
    }
}

/// Masked interactive prompt. Only when stderr is a terminal.
pub fn key_from_prompt(prompt: &str) -> Result<Option<DbKey>> {
    if !io::stdin().is_terminal() && !prompt_tty_available() {
        return Ok(None);
    }
    let mut answer =
        Zeroizing::new(rpassword::prompt_password(prompt).context("reading the database key")?);
    if answer.trim().is_empty() {
        return Ok(None);
    }
    let key = DbKey::parse(&answer);
    answer.zeroize();
    key.map(Some)
        .ok_or_else(|| anyhow!("that is not a 256-bit hex database key"))
}

fn prompt_tty_available() -> bool {
    File::open("/dev/tty").is_ok()
}

/// The databases of the accounts that accounts.toml names, as the desktop
/// shell sees them. Other subdirectories with a dc.db (leftovers, copies)
/// are not accounts: the core never opens them, so they must not decide
/// whether a key is needed or block the profile.
fn listed_account_dbs(root: &Path, backups: &[&str]) -> Vec<PathBuf> {
    let dbs = velta_dbkey::account_dbs(root, backups, &|_| {});
    let listed = std::fs::read_to_string(root.join("accounts.toml"))
        .ok()
        .and_then(|s| s.parse::<toml::Table>().ok())
        .and_then(|t| t.get("accounts")?.as_array().cloned());
    let Some(listed) = listed else {
        // Unreadable or unexpected file: check every database, as before.
        return dbs;
    };
    let dirs: Vec<PathBuf> = listed
        .iter()
        .filter_map(|a| Some(PathBuf::from(a.get("dir")?.as_str()?)))
        .collect();
    dbs.into_iter()
        .filter(|db| {
            db.parent()
                .is_some_and(|d| dirs.iter().any(|n| root.join(n) == d))
        })
        .collect()
}

/// Does any account database under `root` need a key?
pub fn has_encrypted_db(root: &Path) -> bool {
    listed_account_dbs(root, &["plain.bak"])
        .iter()
        .any(|db| db.is_file() && !velta_dbkey::opens(db, None))
}

/// Does `key` open every encrypted account database under `root`?
pub fn key_opens_all(root: &Path, key: &DbKey) -> bool {
    listed_account_dbs(root, &["plain.bak"])
        .iter()
        .filter(|db| db.is_file() && !velta_dbkey::opens(db, None))
        .all(|db| velta_dbkey::opens(db, Some(key.hex())))
}

/// Refuse a profile whose database upgrade stopped half-way. Only the app
/// finishes or rolls back an upgrade. If the core opened the profile first it
/// would create an empty `dc.db` in place of a missing one, and the app's next
/// start would replace `plain.bak`, the only copy of the data, with that empty
/// database. While a marker is set the app may still roll back to `plain.bak`,
/// which would drop whatever the CLI had written.
pub fn ensure_upgrade_finished(accounts_root: &Path) -> Result<()> {
    if !accounts_root.join("accounts.toml").is_file() {
        bail!("reading accounts.toml: no such file");
    }
    // The app only repairs accounts that accounts.toml names.
    for db in listed_account_dbs(accounts_root, &["plain.bak", "oldkey.bak"]) {
        let has = |suffix: &str| {
            std::fs::metadata(velta_dbkey::sibling(&db, suffix)).is_ok_and(|m| m.len() > 0)
        };
        let may_roll_back = has("plain.bak") && (has("migrating") || has(velta_dbkey::VERIFYING));
        if !db.is_file() || may_roll_back {
            bail!(
                "A database upgrade of this profile was interrupted ({}).\n\
                 Start the Velta app once so it can finish, then try again. Nothing was changed.",
                db.display()
            );
        }
    }
    Ok(())
}

/// What the OS keyring holds for Velta's database key.
pub enum KeyringLookup {
    /// A usable key is stored.
    Found(DbKey),
    /// The keyring works but has no Velta key yet.
    Empty,
    /// No usable keyring (Android/Termux, no Secret Service, locked, ...).
    Unavailable,
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub fn keyring_lookup(services: &[&str]) -> KeyringLookup {
    let mut reachable = false;
    for &service in services {
        let Ok(entry) = keyring::Entry::new(service, "default") else {
            continue;
        };
        match entry.get_password() {
            Ok(mut pw) => {
                reachable = true;
                let key = DbKey::parse(&pw);
                pw.zeroize();
                if let Some(key) = key {
                    return KeyringLookup::Found(key);
                }
            }
            Err(keyring::Error::NoEntry) => reachable = true,
            Err(_) => {}
        }
    }
    if reachable {
        KeyringLookup::Empty
    } else {
        KeyringLookup::Unavailable
    }
}

#[cfg(any(target_os = "android", target_os = "ios"))]
pub fn keyring_lookup(_services: &[&str]) -> KeyringLookup {
    KeyringLookup::Unavailable
}

/// Store a new database key under `service`, and read it back to confirm.
/// Callers only save when the lookup found no key.
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub fn keyring_store(service: &str, key: &DbKey) -> bool {
    let Ok(entry) = keyring::Entry::new(service, "default") else {
        return false;
    };
    if entry.set_password(key.hex()).is_err() {
        return false;
    }
    match entry.get_password() {
        Ok(mut pw) => {
            let same = DbKey::parse(&pw).is_some_and(|k| k.hex() == key.hex());
            pw.zeroize();
            same
        }
        Err(_) => false,
    }
}

#[cfg(any(target_os = "android", target_os = "ios"))]
pub fn keyring_store(_service: &str, _key: &DbKey) -> bool {
    false
}

/// A fresh random 256-bit database key from the OS RNG.
pub fn generate_key() -> Result<DbKey> {
    let mut bytes = Zeroizing::new([0u8; 32]);
    getrandom::fill(bytes.as_mut()).map_err(|e| anyhow!("OS random generator failed: {e}"))?;
    let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    DbKey::parse(&hex).ok_or_else(|| anyhow!("generated key is invalid"))
}

/// Masked line from the terminal, for setting up a new profile's key.
/// `Ok(None)` when no terminal is available.
pub fn read_masked_line(prompt: &str) -> Result<Option<Zeroizing<String>>> {
    if !io::stdin().is_terminal() && !prompt_tty_available() {
        return Ok(None);
    }
    let answer = rpassword::prompt_password(prompt).context("reading the database key")?;
    Ok(Some(Zeroizing::new(answer)))
}

/// Does any account database exist under `root` (listed in accounts.toml)?
pub fn has_account_db(root: &Path) -> bool {
    listed_account_dbs(root, &["plain.bak"])
        .iter()
        .any(|db| db.is_file())
}

// ---------------------------------------------------------------------------
// Database key files
// ---------------------------------------------------------------------------

/// Longest key file we read: a key is 64 hex characters, optionally wrapped
/// as `x'...'`, plus whitespace.
const MAX_KEY_FILE: u64 = 4096;

/// Per-user key file used when no OS keyring is available:
/// `$XDG_CONFIG_HOME/velta/db.key` or `~/.config/velta/db.key` on Linux and
/// the other Unixes, `~/Library/Application Support/velta/db.key` on macOS,
/// `%APPDATA%\velta\db.key` on Windows. It lives in the config directory,
/// not in the data dir, so copying or backing up a profile does not bundle
/// the key with its databases. `None` when the directory cannot be located.
pub fn default_keyfile_path() -> Option<PathBuf> {
    #[cfg(not(target_os = "windows"))]
    let home = || {
        std::env::var_os("HOME")
            .map(PathBuf::from)
            .filter(|h| h.is_absolute())
    };
    #[cfg(target_os = "windows")]
    let dir = std::env::var_os("APPDATA")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute());
    #[cfg(target_os = "macos")]
    let dir = home().map(|h| h.join("Library/Application Support"));
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let dir = std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .or_else(|| home().map(|h| h.join(".config")));
    dir.map(|d| d.join("velta").join("db.key"))
}

/// How strictly a key file is checked.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeyFileCheck {
    /// The per-user default `db.key`: a regular file, not a symlink, and on
    /// Unix not readable or writable by group or others.
    Private,
    /// An explicit `--db-key-file`: systemd credentials, Docker secrets and
    /// Kubernetes projected volumes may be symlinks and group-readable, so
    /// only require that it can be read and holds a key.
    Explicit,
}

// Open flags, so no `libc` dependency is needed.
#[cfg(unix)]
fn open_flags(check: KeyFileCheck) -> i32 {
    #[cfg(any(target_os = "linux", target_os = "android"))]
    let (nofollow, nonblock) = (0o400000, 0o4000);
    #[cfg(any(target_os = "solaris", target_os = "illumos"))]
    let (nofollow, nonblock) = (0x20000, 0x0080);
    #[cfg(not(any(
        target_os = "linux",
        target_os = "android",
        target_os = "solaris",
        target_os = "illumos"
    )))]
    let (nofollow, nonblock) = (0x0100, 0x0004);
    // O_NONBLOCK: never hang opening a FIFO named like a key file.
    match check {
        // O_NOFOLLOW refuses a symlink in place of the key file.
        KeyFileCheck::Private => nofollow | nonblock,
        KeyFileCheck::Explicit => nonblock,
    }
}

#[cfg(unix)]
fn nofollow_flag() -> i32 {
    open_flags(KeyFileCheck::Private) & !open_flags(KeyFileCheck::Explicit)
}

fn shell_quote(s: &str) -> String {
    if !s.is_empty()
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || "/._-~".contains(c))
    {
        s.to_string()
    } else {
        format!("'{}'", s.replace('\'', "'\\''"))
    }
}

/// Read a database key from a file.
pub fn key_from_file(path: &Path, check: KeyFileCheck) -> Result<DbKey> {
    let shown = sanitize_line(&path.display().to_string());
    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(open_flags(check));
    }
    let mut file = opts.open(path).map_err(|e| {
        #[cfg(unix)]
        if check == KeyFileCheck::Private
            && std::fs::symlink_metadata(path).is_ok_and(|m| m.file_type().is_symlink())
        {
            return anyhow!("the database key file {shown} is a symlink; refusing to use it");
        }
        anyhow::Error::new(e).context(format!("reading the database key file {shown}"))
    })?;
    let meta = file
        .metadata()
        .with_context(|| format!("checking the database key file {shown}"))?;
    if !meta.is_file() {
        bail!("the database key file {shown} is not a regular file");
    }
    #[cfg(unix)]
    if check == KeyFileCheck::Private {
        use std::os::unix::fs::PermissionsExt;
        let mode = meta.permissions().mode() & 0o777;
        if mode & 0o077 != 0 {
            bail!(
                "the database key file {shown} is readable by other users (mode {mode:04o}); \
                 refusing to use it. Run: chmod 600 {}",
                shell_quote(&shown)
            );
        }
    }
    let mut buf = Zeroizing::new(Vec::new());
    (&mut file)
        .take(MAX_KEY_FILE)
        .read_to_end(&mut buf)
        .with_context(|| format!("reading the database key file {shown}"))?;
    std::str::from_utf8(&buf)
        .ok()
        .and_then(DbKey::parse)
        .ok_or_else(|| {
            anyhow!("the database key file {shown} does not contain a 256-bit hex database key")
        })
}

/// Does `path` exist? A symlink counts, even a dangling one.
pub fn keyfile_exists(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok()
}

/// Save `key` to the per-user key file: a newly created parent directory gets
/// mode 0700, the file mode 0600 on Unix. Never replaces an existing file,
/// unless it already holds the same key.
pub fn save_key_to_file(path: &Path, key: &DbKey) -> Result<()> {
    use std::io::Write;
    let shown = sanitize_line(&path.display().to_string());
    if keyfile_exists(path) {
        return existing_keyfile_matches(path, key);
    }
    if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
        let shown_parent = sanitize_line(&parent.display().to_string());
        let existed = parent.is_dir();
        std::fs::create_dir_all(parent).with_context(|| format!("creating {shown_parent}"))?;
        #[cfg(unix)]
        if !existed {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700))
                .with_context(|| format!("securing {shown_parent}"))?;
        }
        #[cfg(not(unix))]
        let _ = existed;
    }
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600).custom_flags(nofollow_flag());
    }
    let mut file = match opts.open(path) {
        Ok(f) => f,
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
            return existing_keyfile_matches(path, key);
        }
        Err(e) => return Err(e).with_context(|| format!("creating the database key file {shown}")),
    };
    let line = Zeroizing::new(format!("{}\n", key.hex()));
    let written = file
        .write_all(line.as_bytes())
        .and_then(|()| file.sync_all())
        .with_context(|| format!("writing the database key file {shown}"));
    if written.is_err() {
        drop(file);
        let _ = std::fs::remove_file(path);
    }
    written
}

fn existing_keyfile_matches(path: &Path, key: &DbKey) -> Result<()> {
    let shown = sanitize_line(&path.display().to_string());
    match key_from_file(path, KeyFileCheck::Private) {
        Ok(existing) if existing.hex() == key.hex() => Ok(()),
        _ => bail!("the database key file {shown} already exists; not overwriting it"),
    }
}

/// A visible (not masked) line from the terminal, for yes/no questions.
/// `Ok(None)` when no terminal is available.
pub fn read_plain_line(prompt: &str) -> Result<Option<String>> {
    use std::io::Write;
    eprint!("{prompt}");
    let _ = io::stderr().flush();
    let mut line = String::new();
    if io::stdin().is_terminal() {
        io::stdin()
            .lock()
            .read_line(&mut line)
            .context("reading the answer")?;
        return Ok(Some(line));
    }
    #[cfg(unix)]
    if let Ok(tty) = File::open("/dev/tty") {
        io::BufReader::new(tty)
            .read_line(&mut line)
            .context("reading the answer")?;
        return Ok(Some(line));
    }
    Ok(None)
}

// ---------------------------------------------------------------------------
// Profile lock probe
// ---------------------------------------------------------------------------

/// Core lockfile name (`core/src/accounts.rs`, `LOCKFILE_NAME`).
pub const LOCKFILE_NAME: &str = "accounts.lock";

#[derive(Debug, PartialEq, Eq)]
pub enum LockState {
    Free,
    Held,
}

/// Check whether another Velta process (desktop app, KMP, another `velta`)
/// holds the core's `accounts.lock`, without keeping it: the core takes the
/// same lock itself inside `Accounts::new`, so holding it here would lock
/// ourselves out. The probe closes its descriptor before returning.
pub fn probe_profile_lock(accounts_root: &Path) -> Result<LockState> {
    let path: PathBuf = accounts_root.join(LOCKFILE_NAME);
    let file = match OpenOptions::new().read(true).write(true).open(&path) {
        Ok(f) => f,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(LockState::Free),
        Err(e) => return Err(e).with_context(|| format!("opening {}", path.display())),
    };
    match file.try_lock() {
        Ok(()) => {
            let _ = file.unlock();
            Ok(LockState::Free)
        }
        Err(TryLockError::WouldBlock) => Ok(LockState::Held),
        Err(TryLockError::Error(e)) => Err(e).context("checking the profile lock"),
    }
}

pub fn ensure_profile_free(accounts_root: &Path) -> Result<()> {
    if probe_profile_lock(accounts_root)? == LockState::Held {
        bail!(
            "This Velta profile is in use by another Velta process ({} is locked).\n\
             Close the Velta desktop app, or the other `velta` command, and try again.",
            accounts_root.join(LOCKFILE_NAME).display()
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generated_keys_are_random_hex() {
        let a = generate_key().unwrap();
        let b = generate_key().unwrap();
        assert_eq!(a.hex().len(), 64);
        assert!(a.hex().bytes().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(a.hex(), b.hex());
    }

    #[test]
    fn strips_csi() {
        assert_eq!(sanitize_line("a\x1b[31mred\x1b[0m b"), "ared b");
        assert_eq!(sanitize_line("\x1b[2J\x1b[Hclear"), "clear");
        assert_eq!(sanitize_line("\u{9b}31mred"), "red");
    }

    #[test]
    fn strips_osc52_clipboard_hijack() {
        assert_eq!(sanitize_line("hi\x1b]52;c;ZXZpbA==\x07there"), "hithere");
        assert_eq!(sanitize_line("hi\x1b]52;c;ZXZpbA==\x1b\\there"), "hithere");
        assert_eq!(sanitize_line("\x1b]0;evil title\x07ok"), "ok");
        assert_eq!(sanitize_line("\u{9d}52;c;AAAA\u{9c}ok"), "ok");
    }

    #[test]
    fn strips_dcs_apc_pm_sos() {
        assert_eq!(sanitize_line("a\x1bP1;2qXX\x1b\\b"), "ab");
        assert_eq!(sanitize_line("a\x1b_Gf=100;payload\x1b\\b"), "ab");
        assert_eq!(sanitize_line("a\x1b^pm\x1b\\b"), "ab");
        assert_eq!(sanitize_line("a\x1bXsos\u{9c}b"), "ab");
        assert_eq!(sanitize_line("a\u{90}q\u{9c}b"), "ab");
    }

    #[test]
    fn strips_other_escapes_and_controls() {
        assert_eq!(sanitize_line("a\x1b(Bb"), "ab");
        assert_eq!(sanitize_line("a\x1bcb"), "ab");
        assert_eq!(sanitize_line("a\x00\x07\x08\x7f\u{85}b"), "ab");
        assert_eq!(sanitize_line("trailing\x1b"), "trailing");
        assert_eq!(sanitize_line("unterminated\x1b]52;c;AAAA"), "unterminated");
    }

    #[test]
    fn strips_bidi_controls() {
        let s = "a\u{202E}txt.exe\u{202C}\u{2066}b\u{2069}\u{200F}\u{200E}\u{061C}c";
        assert_eq!(sanitize_line(s), "atxt.exebc");
    }

    #[test]
    fn keeps_utf8_and_emoji() {
        let s = "Привет, мир! 👨‍👩‍👧 ❤️ 日本語";
        assert_eq!(sanitize_line(s), s);
        assert_eq!(sanitize_terminal_text(s, true), s);
    }

    #[test]
    fn newline_policy() {
        assert_eq!(sanitize_line("a\nb\tc\rd"), "a b c d");
        assert_eq!(sanitize_terminal_text("a\nb\tc\rd", true), "a\nb\tc d");
    }

    #[test]
    fn db_key_parse_and_redaction() {
        let k = DbKey::parse(&format!("  x'{}' \n", "AB".repeat(32))).unwrap();
        assert_eq!(k.hex(), "ab".repeat(32));
        assert_eq!(&*k.core_form(), &format!("x'{}'", "ab".repeat(32)));
        assert_eq!(format!("{k:?}"), "DbKey(<redacted>)");
        assert!(DbKey::parse("hunter2").is_none());
    }

    #[test]
    fn unfinished_upgrades_are_refused() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::write(
            root.join("accounts.toml"),
            "[[accounts]]\nid = 1\ndir = \"acc1\"\n",
        )
        .unwrap();
        let (db, unlisted) = (root.join("acc1/dc.db"), root.join("old2/dc.db"));
        for d in [&db, &unlisted] {
            std::fs::create_dir(d.parent().unwrap()).unwrap();
            std::fs::write(velta_dbkey::sibling(d, "plain.bak"), b"data").unwrap();
        }
        let err = ensure_upgrade_finished(root).unwrap_err().to_string();
        assert!(err.contains("interrupted"), "{err}");

        // Swapped but not verified yet: the app may still roll back.
        std::fs::write(&db, b"data").unwrap();
        let marker = velta_dbkey::sibling(&db, velta_dbkey::VERIFYING);
        std::fs::write(&marker, b"fingerprint").unwrap();
        assert!(ensure_upgrade_finished(root).is_err());

        // An emptied marker allows no rollback, a backup the app kept on
        // purpose has none, and accounts.toml does not name `old2`.
        std::fs::write(&marker, b"").unwrap();
        ensure_upgrade_finished(root).unwrap();
        std::fs::remove_file(&marker).unwrap();
        ensure_upgrade_finished(root).unwrap();
    }

    #[test]
    fn key_check_ignores_databases_that_are_not_accounts() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::write(
            root.join("accounts.toml"),
            "[[accounts]]\nid = 1\ndir = \"acc1\"\n",
        )
        .unwrap();
        std::fs::create_dir(root.join("acc1")).unwrap();
        // An empty file is a valid empty plaintext SQLite database.
        std::fs::write(root.join("acc1/dc.db"), b"").unwrap();
        // A leftover encrypted database that accounts.toml does not name.
        std::fs::create_dir(root.join("stray")).unwrap();
        std::fs::write(root.join("stray/dc.db"), [0x42u8; 64]).unwrap();
        assert!(!has_encrypted_db(root));
        let key = DbKey::parse(&"ab".repeat(32)).unwrap();
        assert!(key_opens_all(root, &key));
    }

    #[test]
    fn profile_lock_contention() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(probe_profile_lock(dir.path()).unwrap(), LockState::Free);
        let lock_path = dir.path().join(LOCKFILE_NAME);
        let holder = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(&lock_path)
            .unwrap();
        holder.lock().unwrap();
        // flock is per open file description, so a second open conflicts even
        // within one process on Linux.
        assert_eq!(probe_profile_lock(dir.path()).unwrap(), LockState::Held);
        let err = ensure_profile_free(dir.path()).unwrap_err().to_string();
        assert!(err.contains("in use"), "{err}");
        holder.unlock().unwrap();
        assert_eq!(probe_profile_lock(dir.path()).unwrap(), LockState::Free);
        ensure_profile_free(dir.path()).unwrap();
    }

    #[test]
    fn probe_does_not_keep_the_lock() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(LOCKFILE_NAME), b"").unwrap();
        probe_profile_lock(dir.path()).unwrap();
        let f = File::open(dir.path().join(LOCKFILE_NAME)).unwrap();
        f.try_lock().expect("probe must release the lock");
    }

    #[test]
    fn key_file_round_trip_and_private_permissions() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config/velta/db.key");
        let key = DbKey::parse(&"AB".repeat(32)).unwrap();
        assert!(!keyfile_exists(&path));
        save_key_to_file(&path, &key).unwrap();
        assert!(keyfile_exists(&path));
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            format!("{}\n", key.hex())
        );
        let got = key_from_file(&path, KeyFileCheck::Private).unwrap();
        assert_eq!(got.hex(), key.hex());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode(&path), 0o600);
            assert_eq!(mode(path.parent().unwrap()), 0o700);
        }
        // Saving the same key again is fine; a different key never replaces it.
        save_key_to_file(&path, &key).unwrap();
        let other = DbKey::parse(&"cd".repeat(32)).unwrap();
        let err = save_key_to_file(&path, &other).unwrap_err().to_string();
        assert!(err.contains("already exists"), "{err}");
        assert_eq!(
            key_from_file(&path, KeyFileCheck::Private).unwrap().hex(),
            key.hex()
        );
    }

    #[cfg(unix)]
    #[test]
    fn private_key_file_refuses_loose_permissions_and_symlinks() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("db.key");
        let key = DbKey::parse(&"ab".repeat(32)).unwrap();
        std::fs::write(&path, format!("{}\n", key.hex())).unwrap();

        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
        let err = key_from_file(&path, KeyFileCheck::Private)
            .unwrap_err()
            .to_string();
        assert!(err.contains("chmod 600"), "{err}");
        assert!(err.contains("0644"), "{err}");
        // An explicit --db-key-file may be group-readable (Docker secrets, ...).
        assert_eq!(
            key_from_file(&path, KeyFileCheck::Explicit).unwrap().hex(),
            key.hex()
        );

        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        let link = dir.path().join("link.key");
        std::os::unix::fs::symlink(&path, &link).unwrap();
        let err = key_from_file(&link, KeyFileCheck::Private)
            .unwrap_err()
            .to_string();
        assert!(err.contains("symlink"), "{err}");
        assert_eq!(
            key_from_file(&link, KeyFileCheck::Explicit).unwrap().hex(),
            key.hex()
        );
        // Saving never writes through an existing symlink.
        let err = save_key_to_file(&link, &key).unwrap_err().to_string();
        assert!(err.contains("already exists"), "{err}");

        // Not a regular file.
        let err = key_from_file(dir.path(), KeyFileCheck::Private)
            .unwrap_err()
            .to_string();
        assert!(err.contains("not a regular file"), "{err}");
    }

    #[test]
    fn key_file_must_hold_a_key() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("db.key");
        std::fs::write(&path, "hunter2\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        }
        let err = key_from_file(&path, KeyFileCheck::Explicit)
            .unwrap_err()
            .to_string();
        assert!(err.contains("256-bit hex"), "{err}");
        assert!(!err.contains("hunter2"), "{err}");
        let err = key_from_file(&dir.path().join("absent"), KeyFileCheck::Explicit)
            .unwrap_err()
            .to_string();
        assert!(err.contains("absent"), "{err}");
    }

    #[test]
    fn default_keyfile_lives_in_the_config_dir_not_the_data_dir() {
        if let Some(path) = default_keyfile_path() {
            assert!(path.ends_with("velta/db.key"), "{}", path.display());
            assert!(path.is_absolute(), "{}", path.display());
            assert!(!path.to_string_lossy().contains("org.velta.cli"));
        }
    }
}
