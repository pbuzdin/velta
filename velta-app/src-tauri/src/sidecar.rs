//! Sidecar lifecycle + JSON-RPC line routing (#201 / #205).
//!
//! Parse each stdout line once and route on the *envelope* `id`. A nested
//! object that happens to carry `"id"` must not steal the dispatch.

use serde::Deserialize;
#[cfg(not(target_os = "android"))]
use tauri::{Emitter, Manager};

#[cfg(not(target_os = "android"))]
use crate::webxdc_serve::webxdc_resolve_line;
#[cfg(not(target_os = "android"))]
use crate::{accounts_root, set_attachment_db_key, set_sidecar_status, Host, RpcState};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Route {
    /// Envelope id starts with `wxdc-`.
    Webxdc,
    /// Envelope has some other id — try `resolve_web_line`, else emit.
    Web,
    /// No envelope id, or the line is not JSON: emit as `velta-rpc`.
    Emit,
}

#[derive(Deserialize)]
struct Envelope {
    #[serde(default)]
    id: Option<serde_json::Value>,
}

pub(crate) fn route_sidecar_line(line: &str) -> Route {
    let Ok(env) = serde_json::from_str::<Envelope>(line) else {
        return Route::Emit;
    };
    match env.id {
        Some(serde_json::Value::String(id)) if id.starts_with("wxdc-") => Route::Webxdc,
        Some(_) => Route::Web,
        None => Route::Emit,
    }
}

/// Envelope id as the `web_pending` key. Numbers and strings only; null and
/// missing ids are not parked. The same key is used when the request is
/// written and when the response line comes back (#49, #357).
pub(crate) fn request_id_key(line: &str) -> Option<String> {
    let env: Envelope = serde_json::from_str(line).ok()?;
    match env.id? {
        serde_json::Value::String(s) => Some(s),
        n if n.is_number() => Some(n.to_string()),
        _ => None,
    }
}

#[cfg(not(target_os = "android"))]
use std::fs::OpenOptions;
#[cfg(not(target_os = "android"))]
use std::io::{BufRead, BufReader};
#[cfg(not(target_os = "android"))]
use std::process::{Command, Stdio};
#[cfg(not(target_os = "android"))]
use std::sync::Mutex;

/// The live sidecar process, so a lock/unlock can respawn it (the key is
/// fixed per process at startup, so re-keying means a new process).
#[cfg(not(target_os = "android"))]
static SIDECAR_CHILD: Mutex<Option<std::process::Child>> = Mutex::new(None);
/// Serializes [`spawn_sidecar`] (boot spawn vs PIN/Hello unlock respawns).
#[cfg(not(target_os = "android"))]
static SPAWN_LOCK: Mutex<()> = Mutex::new(());
/// Upper bound for applying the proxy / WebSocket transport at boot.
const TRANSPORT_BOOT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(20);

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

#[cfg(windows)]
const SIDECAR_NAME: &str = "velta-rpc-server.exe";
#[cfg(target_os = "macos")]
const SIDECAR_NAME: &str = "velta-rpc-server";
// #295: Linux packages install Velta's core as /usr/bin/velta-rpc-server so
// they never clash with distro `deltachat-rpc-server` packages. Only
// absolute candidates below are tried; PATH is never searched.
#[cfg(all(unix, not(any(target_os = "macos", target_os = "android"))))]
const SIDECAR_NAME: &str = "velta-rpc-server";

#[cfg(not(target_os = "android"))]
fn find_sidecar(app: &tauri::AppHandle) -> Option<std::path::PathBuf> {
    use tauri::path::BaseDirectory;

    let candidates = [
        app.path()
            .resolve(SIDECAR_NAME, BaseDirectory::Resource)
            .ok(),
        std::env::current_exe()
            .ok()
            .and_then(|p| p.parent().map(|p| p.join(SIDECAR_NAME))),
        std::env::current_exe()
            .ok()
            .and_then(|p| p.parent().map(|p| p.join("resources").join(SIDECAR_NAME))),
        std::env::current_exe()
            .ok()
            .and_then(|p| {
                p.parent()
                    .map(|p| p.join("..").join("resources").join(SIDECAR_NAME))
            })
            .map(|p| p.canonicalize().unwrap_or(p)),
    ];

    candidates.into_iter().flatten().find(|c| c.is_file())
}

#[cfg(not(target_os = "android"))]
pub(crate) fn sidecar_binary_path(app: &tauri::AppHandle) -> Option<std::path::PathBuf> {
    find_sidecar(app)
}

#[cfg(not(target_os = "android"))]
pub(crate) fn stop_sidecar() {
    let _spawn_guard = SPAWN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    set_attachment_db_key(None);
    if let Some(mut child) = SIDECAR_CHILD.lock().unwrap().take() {
        crate::log("stopping sidecar");
        let _ = child.kill();
        let _ = child.wait();
    }
}

/// Writes the DEK handshake line for a sidecar started with
/// `--db-key-stdin`: the key (or nothing for a keyless start) followed by
/// `\n`. The temporary buffer is zeroed afterwards.
#[cfg(not(target_os = "android"))]
fn send_db_key(stdin: &mut impl std::io::Write, key: Option<&str>) -> std::io::Result<()> {
    let mut line = key.unwrap_or_default().trim().as_bytes().to_vec();
    line.push(b'\n');
    let res = stdin.write_all(&line).and_then(|()| stdin.flush());
    line.fill(0);
    res
}

/// Apply the selected SOCKS5 proxy / WebSocket transport and WAIT for it, at
/// boot and again after an unlock (a locked boot reads the sealed lists as
/// empty): the page starts IO right after, and IO started earlier would reach
/// the relay directly (or a dead local port). Bounded, so a hung transport
/// cannot hold the page back forever.
#[cfg(not(target_os = "android"))]
pub(crate) async fn boot_transports(app: &tauri::AppHandle) {
    let host = Host::from_app(app);
    let boots = async {
        // WebSocket transport first: it sets WS_PROXY_URL synchronously before
        // publishing its local proxy. Running proxy::boot_now first saw
        // desired=None with ours==true for the saved velta-ws proxy_url, so it
        // cleared proxy_url/proxy_enabled and called restart_io (stop_io then
        // start_io on every configured account): a direct connection to the
        // mail relay on every Windows launch before the WS proxy was applied.
        crate::ws_transport::boot_now(&host).await;
        // Now write the published WS proxy (or selected SOCKS5 proxy, or clear
        // a stale own proxy only when both are off) into the profiles and wait.
        crate::proxy::boot_now(&host).await;
    };
    if tokio::time::timeout(TRANSPORT_BOOT_TIMEOUT, boots).await.is_err() {
        crate::log("boot: transports not applied within the bound; continuing");
    }
}

/// Spawn (or respawn) the rpc-server sidecar. The DEK goes over the child's
/// stdin (`--db-key-stdin`), never its environment. The
/// reader thread rides each spawn; the child stays in SIDECAR_CHILD so the
/// next spawn (lock/unlock respawn) can kill it — never hand it to a
/// wait thread, or the respawn would leak the previous core next to the
/// new one. The managed RpcState only has its stdin swapped on a respawn.
/// `first` runs the one-time proxy boots. `probe_db_lock` is the caller's job.
#[cfg(not(target_os = "android"))]
pub(crate) fn spawn_sidecar(app: &tauri::AppHandle, key: Option<String>, first: bool) {
    // One spawn at a time: a PIN/Hello unlock racing the boot spawn (or a
    // second unlock) would otherwise kill each other's child between
    // `take()` and the new `spawn`, or swap stdin twice.
    let spawn_guard = SPAWN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    set_attachment_db_key(key.as_deref());
    // #621: seal plaintext scheduled/proxy/WS stores as soon as the key is
    // there (a locked start passes None and migrates after the unlock).
    if key.is_some() {
        use tauri::Manager;
        if let Ok(dir) = app.path().app_local_data_dir() {
            crate::store_seal::migrate_dir(&dir);
        }
    }
    if let Some(mut child) = SIDECAR_CHILD.lock().unwrap().take() {
        crate::log("stopping the previous sidecar");
        let _ = child.kill();
        let _ = child.wait();
    }
    let accounts = accounts_root(app);
    let Some(sidecar_path) = find_sidecar(app) else {
        crate::log(
            "sidecar not found; continuing with mock/remote transports available to frontend",
        );
        if let Some(st) = app.try_state::<RpcState>() {
            st.mark_boot_failed();
        }
        set_sidecar_status(
            app,
            serde_json::json!({"running": false, "stage": "missing", "error": "sidecar not found"}),
        );
        return;
    };
    crate::log(&format!("starting sidecar at {}", sidecar_path.display()));
    set_sidecar_status(
        app,
        serde_json::json!({"running": true, "stage": "starting"}),
    );

    let stderr_file = crate::log::log_dir().join("sidecar-stderr.log");
    let stderr = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&stderr_file)
        .map(Stdio::from)
        .unwrap_or_else(|e| {
            crate::log(&format!(
                "could not open sidecar stderr log: {e}; sending stderr to null"
            ));
            Stdio::null()
        });

    let mut cmd = Command::new(&sidecar_path);
    // #424: the sidecar is the shim bin now — it takes the accounts root and
    // the DEK through the same env the JNI startCore arguments map to.
    cmd.env("VELTA_ACCOUNTS_DIR", &accounts);
    // #916: never put the DEK in the child's environment (readable through
    // `/proc/<pid>/environ` and process inspectors for the whole session).
    // Strip any inherited value and hand the key over as the first stdin
    // line instead (`--db-key-stdin`); an empty line means keyless.
    cmd.env_remove("VELTA_DB_KEY");
    cmd.arg("--db-key-stdin");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    match cmd
        .current_dir(&accounts)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(stderr)
        .spawn()
    {
        Ok(mut child) => {
            let mut stdin = child.stdin.take().unwrap();
            if let Err(e) = send_db_key(&mut stdin, key.as_deref()) {
                crate::log(&format!("sidecar db-key handoff failed: {e}"));
            }
            let stdout = child.stdout.take().unwrap();
            *SIDECAR_CHILD.lock().unwrap() = Some(child);
            match app.try_state::<RpcState>() {
                Some(st) => st.replace_stdin(stdin),
                None => {
                    app.manage(RpcState::desktop(stdin));
                }
            }
            crate::log("boot: sidecar spawned");
            crate::log("boot: rpc session ready");
            set_sidecar_status(app, serde_json::json!({"running": true, "stage": "ready"}));
            let app_handle = app.clone();
            std::thread::spawn(move || {
                crate::log("sidecar reader thread started");
                let reader = BufReader::new(stdout);
                for line in reader.lines() {
                    match line {
                        Ok(line) => {
                            // NOTE: do not log every line -- it's the
                            // hot path. Route on the typed envelope id
                            // (#201); malformed JSON is still emitted.
                            match route_sidecar_line(&line) {
                                Route::Webxdc => {
                                    webxdc_resolve_line(&app_handle, &line);
                                }
                                Route::Web => {
                                    if !resolve_web_line(&app_handle, &line) {
                                        app_handle.emit("velta-rpc", line).ok();
                                    }
                                }
                                Route::Emit => {
                                    app_handle.emit("velta-rpc", line).ok();
                                }
                            }
                        }
                        Err(e) => {
                            crate::log(&format!("sidecar stdout error: {e}"));
                        }
                    }
                }
                crate::log("sidecar reader thread ended");
                set_sidecar_status(
                    &app_handle,
                    serde_json::json!({"running": false, "stage": "stopped"}),
                );
            });

            // The child stays in SIDECAR_CHILD: the reader thread above
            // reports "stopped" when stdout closes, and the next spawn's
            // kill()+wait() reaps it. Taking it here would make every
            // respawn (lock/unlock) leak the previous keyed core.
            drop(spawn_guard);

            // The reader thread above must already run here: the proxy keeper
            // and the WebSocket transport talk to the core (`sidecar_call`),
            // and their answers arrive through it.
            if first {
                tauri::async_runtime::block_on(boot_transports(app));
                crate::log("boot: transports booted");
            }
            // Only now may the page's rpc() start IO: stdin was swapped in
            // above (shell-internal callers were released then), the
            // transports are applied. Also lifts a `Failed` left by an
            // earlier failed spawn.
            if let Some(st) = app.try_state::<RpcState>() {
                st.mark_boot_ready();
            }
        }
        Err(e) => {
            crate::log(&format!("failed to start sidecar: {e}"));
            if let Some(st) = app.try_state::<RpcState>() {
                st.mark_boot_failed();
            }
            set_sidecar_status(
                app,
                serde_json::json!({"running": false, "stage": "error", "error": e.to_string()}),
            );
        }
    }
}

#[cfg(not(target_os = "android"))]
fn resolve_web_line(app: &tauri::AppHandle, line: &str) -> bool {
    let Some(id) = request_id_key(line) else {
        return false;
    };
    let state = app.state::<RpcState>();
    match state.take_web_pending(&id) {
        Some(tx) => {
            let _ = tx.send(line.to_string());
            true
        }
        None => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nested_id_is_not_the_envelope_id() {
        let nested_wxdc = r#"{"jsonrpc":"2.0","id":"web-1","result":{"id":"wxdc-nested","foo":1}}"#;
        assert_eq!(
            route_sidecar_line(nested_wxdc),
            Route::Web,
            "top-level id wins; nested wxdc- must not route as webxdc"
        );

        let top_wxdc = r#"{"jsonrpc":"2.0","id":"wxdc-abc","result":{"id":"other"}}"#;
        assert_eq!(route_sidecar_line(top_wxdc), Route::Webxdc);

        let nested_only = r#"{"jsonrpc":"2.0","method":"event","params":{"id":"wxdc-nested"}}"#;
        assert_eq!(
            route_sidecar_line(nested_only),
            Route::Emit,
            "no top-level id → emit, even if a nested id looks like wxdc-"
        );
    }

    #[test]
    fn malformed_json_is_still_emitted() {
        assert_eq!(route_sidecar_line("not json"), Route::Emit);
        assert_eq!(route_sidecar_line(""), Route::Emit);
        assert_eq!(route_sidecar_line("{"), Route::Emit);
    }

    #[test]
    fn numeric_and_null_ids() {
        assert_eq!(route_sidecar_line(r#"{"id":1,"result":{}}"#), Route::Web);
        assert_eq!(
            route_sidecar_line(r#"{"id":null,"result":{}}"#),
            Route::Emit
        );
        assert_eq!(route_sidecar_line(r#"{"result":{}}"#), Route::Emit);
    }

    #[test]
    fn request_id_key_matches_the_parked_waiter() {
        assert_eq!(
            request_id_key(
                r#"{"jsonrpc":"2.0","id":1,"method":"get_all_account_ids","params":[]}"#
            )
            .as_deref(),
            Some("1")
        );
        assert_eq!(
            request_id_key(r#"{"jsonrpc":"2.0","id":1,"result":[]}"#).as_deref(),
            Some("1")
        );
        assert_eq!(
            request_id_key(r#"{"id":"bg-3","result":[]}"#).as_deref(),
            Some("bg-3")
        );
        assert_eq!(request_id_key(r#"{"id":null,"result":{}}"#), None);
        assert_eq!(request_id_key(r#"{"result":{}}"#), None);
        assert_eq!(request_id_key("not json"), None);
    }

    /// #916: the handshake line is the key plus one newline; keyless = empty line.
    #[cfg(not(target_os = "android"))]
    #[test]
    fn db_key_handshake_line_format() {
        let mut out = Vec::new();
        super::send_db_key(&mut out, Some("x'deadbeef'")).unwrap();
        assert_eq!(out, b"x'deadbeef'\n");
        let mut out = Vec::new();
        super::send_db_key(&mut out, None).unwrap();
        assert_eq!(out, b"\n");
        // A key never contains a newline that could leak into JSON-RPC.
        let mut out = Vec::new();
        super::send_db_key(&mut out, Some("  abc \n")).unwrap();
        assert_eq!(out.iter().filter(|b| **b == b'\n').count(), 1);
    }
}
