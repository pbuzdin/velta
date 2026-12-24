//! End-to-end check of the real `velta-rpc-server` sidecar binary: a profile
//! created keyless (stock plaintext SQLite + plaintext blobs in the blobdir)
//! must upgrade in place to SQLCipher + VLTA when restarted with a DEK, and a
//! wrong DEK must never convert or overwrite an encrypted database.

use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{self, Receiver};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{json, Value};

const DEK_A: &str = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";
const DEK_B: &str = "ffeeddccbbaa99887766554433221100ffeeddccbbaa99887766554433221100";

struct Sidecar {
    child: Child,
    stdin: Option<ChildStdin>,
    rx: Receiver<Value>,
    stderr_lines: std::sync::Arc<std::sync::Mutex<Vec<String>>>,
    next_id: u64,
}

impl Sidecar {
    fn start(accounts_dir: &Path, db_key: &str) -> Self {
        let mut child = Command::new(env!("CARGO_BIN_EXE_velta-rpc-server"))
            .env("VELTA_ACCOUNTS_DIR", accounts_dir)
            .env("VELTA_DB_KEY", db_key)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn velta-rpc-server");

        let stdout = child.stdout.take().expect("stdout");
        let (tx, rx) = mpsc::channel();
        thread::spawn(move || {
            let reader = BufReader::new(stdout);
            for line in reader.lines() {
                let Ok(line) = line else { break };
                if line.trim().is_empty() {
                    continue;
                }
                if let Ok(val) = serde_json::from_str::<Value>(&line) {
                    if tx.send(val).is_err() {
                        break;
                    }
                }
            }
        });

        let stderr = child.stderr.take().expect("stderr");
        let stderr_lines = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let err_sink = stderr_lines.clone();
        thread::spawn(move || {
            let reader = BufReader::new(stderr);
            for line in reader.lines() {
                let Ok(line) = line else { break };
                if let Ok(mut v) = err_sink.lock() {
                    v.push(line);
                }
            }
        });

        let stdin = child.stdin.take().expect("stdin");
        Self {
            child,
            stdin: Some(stdin),
            rx,
            stderr_lines,
            next_id: 1,
        }
    }

    fn call(&mut self, method: &str, params: Value) -> Result<Value, String> {
        let id = self.next_id;
        self.next_id += 1;
        let line =
            json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}).to_string();
        let stdin = self.stdin.as_mut().ok_or("stdin closed")?;
        writeln!(stdin, "{line}").map_err(|e| format!("write {method}: {e}"))?;
        stdin.flush().map_err(|e| format!("flush {method}: {e}"))?;

        let deadline = Instant::now() + Duration::from_secs(30);
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                let errs = self.stderr_lines.lock().unwrap();
                return Err(format!(
                    "timeout waiting for {method}; stderr tail: {:?}",
                    tail(&errs)
                ));
            }
            match self.rx.recv_timeout(left) {
                Ok(msg) if msg.get("id") == Some(&json!(id)) => {
                    if let Some(err) = msg.get("error") {
                        return Err(format!("{method} error: {err}"));
                    }
                    return Ok(msg.get("result").cloned().unwrap_or(Value::Null));
                }
                Ok(_) => continue, // core event notification, not our response
                Err(e) => {
                    let errs = self.stderr_lines.lock().unwrap();
                    return Err(format!(
                        "channel closed on {method}: {e}; stderr tail: {:?}",
                        tail(&errs)
                    ));
                }
            }
        }
    }

    /// Clean EOF shutdown like a normal app close; panics with stderr on any
    /// non-zero exit (signal exit on Unix has code() == None).
    fn shutdown(mut self) {
        self.stdin.take();
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            if let Ok(Some(status)) = self.child.try_wait() {
                if !status.success() {
                    let errs = self.stderr_lines.lock().unwrap();
                    panic!(
                        "sidecar non-zero exit {:?}; stderr tail: {:?}",
                        status.code(),
                        tail(&errs)
                    );
                }
                return;
            }
            if Instant::now() > deadline {
                let _ = self.child.kill();
                let _ = self.child.wait();
                let errs = self.stderr_lines.lock().unwrap();
                panic!(
                    "sidecar did not exit after stdin EOF; stderr tail: {:?}",
                    tail(&errs)
                );
            }
            thread::sleep(Duration::from_millis(50));
        }
    }
}

impl Drop for Sidecar {
    fn drop(&mut self) {
        self.stdin.take();
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn tail(lines: &[String]) -> Vec<String> {
    lines.iter().rev().take(12).rev().cloned().collect()
}

fn account_dir_from_toml(root: &Path) -> PathBuf {
    let raw = std::fs::read_to_string(root.join("accounts.toml")).expect("accounts.toml");
    let rel: Vec<String> = raw
        .lines()
        .filter_map(|l| {
            let rest = l
                .trim()
                .strip_prefix("dir")?
                .trim_start()
                .strip_prefix('=')?;
            Some(rest.trim().trim_matches('"').trim_matches('\'').to_string())
        })
        .filter(|s| !s.is_empty())
        .collect();
    assert_eq!(rel.len(), 1, "expected one account dir in {raw}");
    root.join(&rel[0])
}

fn blob_files(dir: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let Ok(entries) = std::fs::read_dir(dir) else {
        return out;
    };
    for e in entries.flatten() {
        let p = e.path();
        if p.is_dir() {
            out.extend(blob_files(&p));
        } else if p.is_file() {
            out.push(p);
        }
    }
    out
}

fn open_keyed(db: &Path, hex: &str) -> rusqlite::Connection {
    let c = rusqlite::Connection::open(db).expect("open sqlite");
    c.pragma_update(None, "key", format!("x'{hex}'")).unwrap();
    c.query_row("SELECT count(*) FROM sqlite_master", [], |_| Ok(()))
        .expect("key opens database");
    c
}

#[test]
fn plaintext_profile_upgrades_to_sqlcipher_and_vlta_blobs_on_keyed_start() {
    let root = tempfile::tempdir().expect("temp accounts dir");
    let marker_body = b"VELTA_PLAINTEXT_BLOB_MARKER_0123456789".to_vec();

    // 1. Keyless boot creates a genuine upstream plaintext SQLite profile.
    let mut s1 = Sidecar::start(root.path(), "");
    let account_id = s1.call("add_account", json!([])).expect("add_account");
    let id: u64 = account_id.as_u64().expect("numeric account id");
    s1.call("set_config", json!([id, "addr", "upgrade@example.org"]))
        .expect("set addr");
    s1.call("set_config", json!([id, "displayname", "Before Upgrade"]))
        .expect("set displayname");
    assert_eq!(
        s1.call("get_config", json!([id, "displayname"])).unwrap(),
        json!("Before Upgrade")
    );
    s1.shutdown();

    let acct = account_dir_from_toml(root.path());
    let db = acct.join("dc.db");
    let mut head = [0u8; 16];
    {
        use std::io::Read;
        let mut f = std::fs::File::open(&db).unwrap();
        f.read_exact(&mut head).unwrap();
    }
    assert_eq!(
        &head, b"SQLite format 3\0",
        "run 1 created a plaintext SQLite db"
    );

    // Plant a plaintext attachment in the blobdir (same shape a standard
    // session leaves behind — core's migrate_plaintext_blobs sweeps files).
    let blobs_dir = acct.join("dc.db-blobs");
    std::fs::create_dir_all(&blobs_dir).unwrap();
    let mut blob_bytes = b"%PDF-1.4\n".to_vec();
    blob_bytes.extend_from_slice(&marker_body);
    blob_bytes.resize(8192, 0x42);
    let blob_path = blobs_dir.join("sample.pdf");
    std::fs::write(&blob_path, &blob_bytes).unwrap();

    // 2. Keyed restart must run prepare before Accounts::new, convert dc.db to
    //    SQLCipher, keep every row, and seal the plaintext blob to VLTA.
    let mut s2 = Sidecar::start(root.path(), DEK_A);
    let ids = s2
        .call("get_all_account_ids", json!([]))
        .expect("account ids");
    assert_eq!(ids, json!([id]));
    assert_eq!(
        s2.call("get_config", json!([id, "displayname"])).unwrap(),
        json!("Before Upgrade")
    );
    assert_eq!(
        s2.call("get_config", json!([id, "addr"])).unwrap(),
        json!("upgrade@example.org")
    );
    assert!(velta_dbkey::opens(&db, Some(DEK_A)), "dc.db opens with DEK");
    assert!(
        !velta_dbkey::opens(&db, None),
        "dc.db no longer opens keyless"
    );

    let deadline = Instant::now() + Duration::from_secs(15);
    let sealed_found = loop {
        let files = blob_files(&blobs_dir);
        let sealed = files.iter().any(|p| {
            std::fs::read(p)
                .map(|b| {
                    b.starts_with(b"VLTA")
                        && !b
                            .windows(marker_body.len())
                            .any(|w| w == marker_body.as_slice())
                })
                .unwrap_or(false)
        });
        if sealed {
            break true;
        }
        if Instant::now() > deadline {
            break false;
        }
        thread::sleep(Duration::from_millis(100));
    };
    assert!(
        sealed_found,
        "plaintext blob was sealed to VLTA on keyed start"
    );
    s2.shutdown();

    // 3. Next boot opens the encrypted database directly and prunes plain.bak.
    let mut s3 = Sidecar::start(root.path(), DEK_A);
    assert_eq!(
        s3.call("get_config", json!([id, "displayname"])).unwrap(),
        json!("Before Upgrade")
    );
    s3.shutdown();
    assert!(
        !velta_dbkey::sibling(&db, "plain.bak").exists(),
        "proven plaintext backup pruned"
    );
    assert!(velta_dbkey::opens(&db, Some(DEK_A)) && !velta_dbkey::opens(&db, None));

    // Sanity: keyed SQLCipher file still queries cleanly through SQLCipher key.
    let conn = open_keyed(&db, DEK_A);
    let _: i64 = conn
        .query_row("SELECT count(*) FROM msgs", [], |r| r.get(0))
        .unwrap();
}

#[test]
fn encrypted_database_with_wrong_key_is_never_replaced_or_rekeyed() {
    let root = tempfile::tempdir().expect("temp accounts dir");

    let mut s1 = Sidecar::start(root.path(), DEK_A);
    let id: u64 = s1.call("add_account", json!([])).unwrap().as_u64().unwrap();
    s1.call("set_config", json!([id, "displayname", "Secret Original"]))
        .unwrap();
    s1.shutdown();

    let db = account_dir_from_toml(root.path()).join("dc.db");
    assert!(
        !velta_dbkey::opens(&db, None),
        "run 1 created an encrypted db"
    );

    // Boot with the WRONG key: prepare must classify as Foreign and touch nothing.
    let mut s2 = Sidecar::start(root.path(), DEK_B);
    let deadline = Instant::now() + Duration::from_secs(15);
    let mut saw_exit = false;
    while Instant::now() < deadline {
        match s2.child.try_wait() {
            Ok(Some(_)) => {
                saw_exit = true;
                break;
            }
            Ok(None) => thread::sleep(Duration::from_millis(200)),
            Err(_) => break,
        }
    }
    s2.stdin.take();
    if !saw_exit {
        let _ = s2.child.kill();
        let _ = s2.child.wait();
    }
    drop(s2);

    assert!(
        velta_dbkey::opens(&db, Some(DEK_A)),
        "original DEK still opens dc.db"
    );
    assert!(!velta_dbkey::opens(&db, None), "still not plaintext");
    assert!(
        !velta_dbkey::opens(&db, Some(DEK_B)),
        "wrong DEK never re-keyed dc.db"
    );
    assert!(
        !velta_dbkey::sibling(&db, "plain.bak").exists(),
        "no bogus plaintext backup created"
    );

    let conn = open_keyed(&db, DEK_A);
    let name: Option<String> = conn
        .query_row(
            "SELECT value FROM config WHERE keyname='displayname'",
            [],
            |r| r.get(0),
        )
        .ok();
    assert_eq!(
        name.as_deref(),
        Some("Secret Original"),
        "original rows survived wrong-key boot"
    );
}
