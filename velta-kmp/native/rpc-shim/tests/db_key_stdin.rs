//! #916: the Tauri desktop shell hands the DEK to `velta-rpc-server` as the
//! first stdin line (`--db-key-stdin`) instead of the `VELTA_DB_KEY`
//! environment variable, so the key is not in the child's environment block.

use std::io::{BufRead, BufReader, Write};
use std::path::Path;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{self, Receiver};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

const DEK: &str = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";

struct Sidecar {
    child: Child,
    stdin: Option<ChildStdin>,
    rx: Receiver<Value>,
    next_id: u64,
}

impl Sidecar {
    /// `handshake`: Some(line) passes `--db-key-stdin` and writes that first
    /// stdin line; None uses the legacy env var path.
    fn start(dir: &Path, env_key: Option<&str>, handshake: Option<&str>) -> Self {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_velta-rpc-server"));
        cmd.env("VELTA_ACCOUNTS_DIR", dir).env_remove("VELTA_DB_KEY");
        if let Some(k) = env_key {
            cmd.env("VELTA_DB_KEY", k);
        }
        if handshake.is_some() {
            cmd.arg("--db-key-stdin");
        }
        let mut child = cmd
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn velta-rpc-server");
        let mut stdin = child.stdin.take().unwrap();
        if let Some(line) = handshake {
            writeln!(stdin, "{line}").unwrap();
            stdin.flush().unwrap();
        }
        let stdout = child.stdout.take().unwrap();
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                if let Ok(v) = serde_json::from_str::<Value>(&line) {
                    if tx.send(v).is_err() {
                        break;
                    }
                }
            }
        });
        Self { child, stdin: Some(stdin), rx, next_id: 1 }
    }

    fn call(&mut self, method: &str, params: Value) -> Result<Value, String> {
        let id = self.next_id;
        self.next_id += 1;
        let stdin = self.stdin.as_mut().unwrap();
        writeln!(stdin, "{}", json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}))
            .map_err(|e| e.to_string())?;
        stdin.flush().map_err(|e| e.to_string())?;
        let deadline = Instant::now() + Duration::from_secs(30);
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            match self.rx.recv_timeout(left) {
                Ok(msg) if msg.get("id") == Some(&json!(id)) => {
                    return match msg.get("error") {
                        Some(e) => Err(format!("{method}: {e}")),
                        None => Ok(msg["result"].clone()),
                    };
                }
                Ok(_) => continue,
                Err(e) => return Err(format!("{method}: {e}")),
            }
        }
    }

    fn shutdown(mut self) {
        self.stdin.take();
        let deadline = Instant::now() + Duration::from_secs(20);
        while Instant::now() < deadline {
            if let Ok(Some(_)) = self.child.try_wait() {
                return;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }

    #[cfg(target_os = "linux")]
    fn environ(&self) -> Vec<u8> {
        std::fs::read(format!("/proc/{}/environ", self.child.id())).unwrap_or_default()
    }
}

fn only_db(root: &Path) -> std::path::PathBuf {
    std::fs::read_dir(root)
        .unwrap()
        .flatten()
        .map(|e| e.path().join("dc.db"))
        .find(|p| p.is_file())
        .expect("an account dc.db")
}

fn contains(hay: &[u8], needle: &[u8]) -> bool {
    hay.windows(needle.len()).any(|w| w == needle)
}

#[test]
fn stdin_handshake_keys_the_profile_and_keeps_the_dek_out_of_environ() {
    let root = tempfile::tempdir().unwrap();
    // The Tauri shell strips VELTA_DB_KEY from the child environment.
    let mut s = Sidecar::start(root.path(), None, Some(&format!("x'{DEK}'")));
    let id = s.call("add_account", json!([])).expect("add_account");
    s.call("set_config", json!([id, "displayname", "Stdin Key"]))
        .expect("set_config right after the handshake line");
    #[cfg(target_os = "linux")]
    {
        let env = s.environ();
        assert!(!contains(&env, DEK.as_bytes()), "DEK found in sidecar environ");
        assert!(!contains(&env, b"VELTA_DB_KEY="), "VELTA_DB_KEY left in sidecar environ");
    }
    s.shutdown();

    let db = only_db(root.path());
    assert!(!velta_dbkey::opens(&db, None), "db must be encrypted");
    assert!(velta_dbkey::opens(&db, Some(DEK)), "db opens with the stdin key");

    // Reopen with the bare-hex form on stdin and read the data back.
    let mut s = Sidecar::start(root.path(), None, Some(DEK));
    assert_eq!(s.call("get_config", json!([id, "displayname"])).unwrap(), json!("Stdin Key"));
    s.shutdown();
}

#[test]
fn empty_handshake_line_starts_keyless_and_ignores_env() {
    let root = tempfile::tempdir().unwrap();
    // An inherited env key is ignored when the flag is passed.
    let mut s = Sidecar::start(root.path(), Some(DEK), Some(""));
    s.call("add_account", json!([])).expect("add_account");
    s.shutdown();
    let db = only_db(root.path());
    assert!(velta_dbkey::opens(&db, None), "empty handshake = keyless, inherited env ignored");
}

#[test]
fn legacy_env_key_still_works_without_the_flag() {
    let root = tempfile::tempdir().unwrap();
    let mut s = Sidecar::start(root.path(), Some(DEK), None);
    s.call("add_account", json!([])).expect("add_account");
    s.shutdown();
    let db = only_db(root.path());
    assert!(velta_dbkey::opens(&db, Some(DEK)), "env path kept for other callers");
}

#[test]
fn handshake_eof_before_key_line_refuses_to_start() {
    let root = tempfile::tempdir().unwrap();
    let mut child = Command::new(env!("CARGO_BIN_EXE_velta-rpc-server"))
        .env("VELTA_ACCOUNTS_DIR", root.path())
        .env("VELTA_DB_KEY", DEK)
        .arg("--db-key-stdin")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    drop(child.stdin.take());
    let status = child.wait().unwrap();
    assert_eq!(status.code(), Some(2));
    assert!(std::fs::read_dir(root.path()).unwrap().flatten().all(|e| !e.path().join("dc.db").exists()));
}
