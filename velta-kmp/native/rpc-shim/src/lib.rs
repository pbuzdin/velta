//! In-process deltachat core for the Velta KMP Android client (#192, #357).
//!
//! One JSON-lines session, same framing as `deltachat-rpc-server`. Kotlin
//! calls `sendLine`; responses call `RpcShim.onNativeLine`. There is no
//! listening port — other apps cannot open the core. The session ends with
//! `RpcShim.onNativeExit`.
//!
//! `velta_set_push_device_token` used to be answered here, before yerpc;
//! it is on the JSON-RPC surface since #225 and dispatches normally.

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use deltachat_jsonrpc::api::{Accounts, CommandApi};
use futures_util::StreamExt;
#[cfg(target_os = "android")]
use jni::objects::{GlobalRef, JClass, JString, JValue};
#[cfg(target_os = "android")]
use jni::{JNIEnv, JavaVM};
use tokio::sync::{mpsc, RwLock};
use tokio::task::JoinHandle;
use yerpc::{RpcClient, RpcSession};

mod db_key;
// The p2p loop host has no desktop caller yet: its only entries are the JNI
// exports (Kotlin drives it). #398/#454 light it up on desktop.
#[cfg(target_os = "android")]
mod loop_host;
// Host `cargo check --tests` typechecks the bridge. The desktop sidecar
// does not link it: Dash stays Android-only, same as Loop.
#[cfg(any(target_os = "android", test))]
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
mod dash_host;
#[cfg(any(target_os = "android", test))]
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
mod transfer_host;

/// Engine log line. `p2p.rs` calls this; it is not the core session log.
/// stderr ALWAYS: in the desktop sidecar (#424) stdout is the RPC channel —
/// a log line there would corrupt the JSON-lines framing. On Android this
/// surfaces in logcat like any println.
pub(crate) fn log(msg: &str) {
    eprintln!("velta-shim: {msg}");
}

/// Per-start stop signal (#224). A stale permit must not kill the next session.
static STOP: std::sync::RwLock<Option<Arc<tokio::sync::Notify>>> = std::sync::RwLock::new(None);

/// `true` only while a session accepts `send_line`. `stop_core` clears it
/// before the worker thread has exited, so a later start waits and opens
/// a new Accounts instead of reusing a dying one.
static SERVING: AtomicBool = AtomicBool::new(false);

/// Serializes start and stop. Held across the previous worker's join so two
/// `Accounts` never open the same directory.
static START_LOCK: Mutex<()> = Mutex::new(());

static WORKER: Mutex<Option<std::thread::JoinHandle<()>>> = Mutex::new(None);

static LIVE: Mutex<Option<mpsc::UnboundedSender<String>>> = Mutex::new(None);

/// Session's DEK in `x'<64 hex>'` form for the shim's own attachment-key
/// readers (Dash, Loop, `readBlob`). Held in memory, never `VELTA_DB_KEY`
/// in the environment; cleared by `stop_core`.
static SESSION_DB_KEY: std::sync::RwLock<Option<String>> = std::sync::RwLock::new(None);

#[cfg(target_os = "android")]
static VM: Mutex<Option<JavaVM>> = Mutex::new(None);
#[cfg(target_os = "android")]
static SHIM_CLASS: Mutex<Option<GlobalRef>> = Mutex::new(None);

/// Clears the session when the worker exits, including panic, and (on
/// Android) tells Kotlin. Constructed only after `Accounts::new` succeeds.
struct SessionGuard;

impl SessionGuard {
    fn arm() -> Self {
        SERVING.store(true, Ordering::SeqCst);
        SessionGuard
    }
}

#[cfg(target_os = "android")]
impl Drop for SessionGuard {
    fn drop(&mut self) {
        SERVING.store(false, Ordering::SeqCst);
        if let Ok(mut live) = LIVE.lock() {
            *live = None;
        }
        jni_on_exit();
    }
}

/// Desktop bin: the process ending IS the session end — no callback.
#[cfg(not(target_os = "android"))]
impl Drop for SessionGuard {
    fn drop(&mut self) {
        SERVING.store(false, Ordering::SeqCst);
        if let Ok(mut live) = LIVE.lock() {
            *live = None;
        }
    }
}

/// One yerpc session. `incoming` is `send_line`. `outgoing` is one JSON
/// object per line, no trailing newline. Ends on [stop] or a dropped sender.
async fn run_session(
    state: CommandApi,
    mut incoming: mpsc::UnboundedReceiver<String>,
    outgoing: mpsc::Sender<String>,
    stop: Arc<tokio::sync::Notify>,
) {
    let (client, mut out_receiver) = RpcClient::new();
    let session = RpcSession::new(client.clone(), state);
    let mut tasks: Vec<JoinHandle<()>> = Vec::new();
    loop {
        tokio::select! {
            biased;
            _ = stop.notified() => break,
            incoming = incoming.recv() => match incoming {
                Some(line) => {
                    let session = session.clone();
                    let handle = tokio::spawn(async move {
                        session.handle_incoming(&line).await;
                    });
                    tasks.retain(|h| !h.is_finished());
                    tasks.push(handle);
                }
                None => break,
            },
            outgoing_msg = out_receiver.next() => match outgoing_msg {
                Some(message) => match serde_json::to_string(&message) {
                    Ok(line) => {
                        if outgoing.send(line).await.is_err() {
                            break;
                        }
                    }
                    Err(e) => eprintln!("velta-rpc-shim: encode failed: {e}"),
                },
                None => break,
            },
        }
    }
    for handle in tasks {
        handle.abort();
    }
}

fn worker_main(
    accounts_dir: String,
    stop: Arc<tokio::sync::Notify>,
    ready: std::sync::mpsc::Sender<i32>,
    blobs_done: bool,
) {
    let rt = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        // Debug builds of core's account/DB paths exceed tokio's 2 MiB
        // default worker stack (overflows `add_account` on Windows).
        // Virtual reservation only; pages commit on use.
        .thread_stack_size(16 * 1024 * 1024)
        .build()
    {
        Ok(rt) => rt,
        Err(e) => {
            eprintln!("velta-rpc-shim: tokio runtime failed: {e}");
            let _ = ready.send(-1);
            return;
        }
    };
    rt.block_on(async move {
        let accounts = match Accounts::new(PathBuf::from(&accounts_dir), true).await {
            Ok(accounts) => Arc::new(RwLock::new(accounts)),
            Err(e) => {
                eprintln!("velta-rpc-shim: Accounts::new failed: {e:#}");
                let _ = ready.send(-3);
                return;
            }
        };
        // The core owns the accounts root now: only after this point may
        // shim-owned files land in it (#643 — fresh profiles bricked when
        // the marker preceded Accounts::new).
        if blobs_done {
            db_key::write_blobs_done_marker(std::path::Path::new(&accounts_dir));
        }
        let state = CommandApi::from_arc(accounts.clone()).await;
        let (in_tx, in_rx) = mpsc::unbounded_channel();
        let (out_tx, mut out_rx) = mpsc::channel(64);
        *LIVE.lock().expect("live") = Some(in_tx);
        let _ended = SessionGuard::arm();
        let _ = ready.send(1);
        let session = tokio::spawn({
            let stop = stop.clone();
            async move {
                run_session(state, in_rx, out_tx, stop).await;
            }
        });
        while let Some(line) = out_rx.recv().await {
            // #424: one emit hook, two transports — Android calls back into
            // Kotlin over JNI, the desktop bin prints to stdout.
            emit_line(&line);
        }
        session.abort();
        let _ = session.await;
    });
}

/// Opens one session. Returns 1, or -1 (generic) / -3 (`Accounts::new`).
/// A session that is already serving returns 1 without a second `Accounts`.
///
/// `db_key` is the 64-hex database-encryption DEK. It is handed to the core
/// in memory (`deltachat::accounts::set_velta_db_key`, patch #20) before the
/// worker exists — never written to `VELTA_DB_KEY` in this process's
/// environment. Empty string = keyless (upstream behavior).
/// The three entry points `main.rs` (#424) drives. `pub` because the bin is
/// a separate crate from the lib; not part of any external API contract.
#[doc(hidden)]
pub fn start_core(accounts_dir: String, db_key: String) -> i32 {
    let _lock = START_LOCK.lock().expect("start lock");
    if SERVING.load(Ordering::SeqCst) {
        set_xfer_app_locked(false);
        return 1;
    }
    if let Some(prev) = WORKER.lock().expect("worker").take() {
        let _ = prev.join();
    }
    // Never inherit a key from an earlier session in this process: a start
    // that runs keyless must not see the previous session's key or an
    // inherited VELTA_DB_KEY.
    set_core_key(None);
    let mut blobs_done = false;
    if !db_key.is_empty() {
        // One canonical DEK form: bare hex and `x'hex'` both accepted here,
        // the migration gets bare hex, the core gets `x'hex'`.
        let Some(hex) = db_key::canonical_dek(&db_key) else {
            crate::log("start refused: db key is not a 256-bit hex key");
            return -3;
        };
        // #259 step 2: convert pre-#20 plaintext databases first (patch #20
        // never falls back — an unmigrated profile would stay closed). When
        // a migration fails with nothing already encrypted, the key stays
        // off this start and the retry happens next boot.
        let prep = db_key::prepare(std::path::Path::new(&accounts_dir), Some(&hex));
        crate::log(&format!(
            "db-key prepare: migrated {} already {} locked {} rekeyed {}",
            prep.migrated, prep.already, prep.locked, prep.rekeyed
        ));
        blobs_done = prep.blobs_done;
        if prep.use_key {
            // A database that could not be re-keyed yet keeps the whole
            // session on the legacy key (databases and attachments alike).
            set_core_key(Some(prep.key_override.as_deref().unwrap_or(&hex)));
        } else {
            crate::log("running keyless this start; retrying migration next boot");
        }
    }
    let stop = Arc::new(tokio::sync::Notify::new());
    *STOP.write().expect("stop lock") = Some(stop.clone());
    let (ready_tx, ready_rx) = std::sync::mpsc::channel();
    let handle = match std::thread::Builder::new()
        .name("velta-rpc-shim".into())
        // `Accounts::new` and DB setup run directly on this block_on stack.
        .stack_size(16 * 1024 * 1024)
        .spawn(move || worker_main(accounts_dir, stop, ready_tx, blobs_done))
    {
        Ok(handle) => handle,
        Err(e) => {
            eprintln!("velta-rpc-shim: thread spawn failed: {e}");
            return -1;
        }
    };
    *WORKER.lock().expect("worker") = Some(handle);
    match ready_rx.recv_timeout(Duration::from_secs(60)) {
        Ok(code) => {
            if code == 1 {
                set_xfer_app_locked(false);
            }
            code
        }
        Err(_) => {
            eprintln!("velta-rpc-shim: core did not become ready");
            -1
        }
    }
}

/// Installs (or with `None` clears) the session's core DB key in memory via
/// patch #20's `set_velta_db_key` and in `SESSION_DB_KEY` for the shim's own
/// attachment-key providers. Never writes the DEK to `VELTA_DB_KEY` in the
/// process environment (`--db-key-stdin` goal, A3).
fn set_core_key(hex: Option<&str>) {
    let locked = hex.is_none();
    let core_key = hex.map(db_key::core_env_key);
    *SESSION_DB_KEY.write().unwrap_or_else(|e| e.into_inner()) = core_key.clone();
    deltachat::accounts::set_velta_db_key(core_key);
    set_xfer_app_locked(locked);
    std::env::remove_var("VELTA_DB_KEY");
}

#[cfg(any(target_os = "android", test))]
fn set_xfer_app_locked(locked: bool) {
    velta_xfer::set_app_locked(locked);
}

#[cfg(not(any(target_os = "android", test)))]
fn set_xfer_app_locked(_locked: bool) {}

/// Session DEK in core form (`x'<64 hex>'`) for Dash, Loop, `readBlob` and `unsealBlobToFile`.
#[cfg(any(target_os = "android", test))]
pub(crate) fn session_db_key() -> Option<String> {
    SESSION_DB_KEY
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
}

#[doc(hidden)]
pub fn stop_core() -> i32 {
    let _lock = START_LOCK.lock().expect("start lock");
    set_xfer_app_locked(true);
    SERVING.store(false, Ordering::SeqCst);
    if let Some(stop) = STOP.write().expect("stop lock").take() {
        stop.notify_one();
    }
    if let Ok(mut live) = LIVE.lock() {
        *live = None;
    }
    // Do not keep the DEK in memory (or inherited env) after the core stops.
    set_core_key(None);
    0
}

/// Desktop sidecar shutdown on stdin EOF: signal stop and join the worker so
/// the tokio runtime and SQLite pools drop BEFORE `main` returns. Without the
/// join, process `exit()` races background core teardown and the sidecar can
/// die by signal instead of exiting 0. Android keeps non-blocking `stop_core`.
#[doc(hidden)]
pub fn stop_core_wait() -> i32 {
    let code = stop_core();
    if let Some(prev) = WORKER.lock().expect("worker").take() {
        let _ = prev.join();
    }
    code
}

#[doc(hidden)]
pub fn send_line(line: String) -> i32 {
    let guard = match LIVE.lock() {
        Ok(guard) => guard,
        Err(_) => return -1,
    };
    match guard.as_ref() {
        Some(tx) => match tx.send(line) {
            Ok(()) => 0,
            Err(_) => -1,
        },
        None => -1,
    }
}

#[cfg(target_os = "android")]
/// Cache the VM and `RpcShim` from the Java thread that called `startCore`.
/// `FindClass` from the worker later would use the system loader and miss it.
fn remember_vm(env: &mut JNIEnv) -> bool {
    let vm = match env.get_java_vm() {
        Ok(vm) => vm,
        Err(e) => {
            eprintln!("velta-rpc-shim: JavaVM: {e}");
            return false;
        }
    };
    let class = match env.find_class("org/velta/kmp/core/RpcShim") {
        Ok(class) => class,
        Err(e) => {
            let _ = env.exception_clear();
            eprintln!("velta-rpc-shim: RpcShim class: {e}");
            return false;
        }
    };
    let global = match env.new_global_ref(class) {
        Ok(global) => global,
        Err(e) => {
            let _ = env.exception_clear();
            eprintln!("velta-rpc-shim: global ref: {e}");
            return false;
        }
    };
    *VM.lock().expect("vm") = Some(vm);
    *SHIM_CLASS.lock().expect("class") = Some(global);
    true
}

#[cfg(target_os = "android")]
pub(crate) fn jni_call(method: &str, line: Option<&str>) {
    let vm = {
        let guard = match VM.lock() {
            Ok(guard) => guard,
            Err(_) => return,
        };
        let Some(vm) = guard.as_ref() else {
            return;
        };
        // JavaVM is a raw pointer with no Drop. Copy it so the callback can
        // re-enter send_line without taking this mutex.
        match unsafe { JavaVM::from_raw(vm.get_java_vm_pointer()) } {
            Ok(vm) => vm,
            Err(_) => return,
        }
    };
    let class = match SHIM_CLASS.lock() {
        Ok(guard) => guard.clone(),
        Err(_) => return,
    };
    let Some(class) = class else {
        return;
    };
    let mut env = match vm.attach_current_thread() {
        Ok(env) => env,
        Err(e) => {
            eprintln!("velta-rpc-shim: attach failed: {e}");
            return;
        }
    };
    let call = if let Some(line) = line {
        let s = match env.new_string(line) {
            Ok(s) => s,
            Err(e) => {
                let _ = env.exception_clear();
                eprintln!("velta-rpc-shim: string alloc failed: {e}");
                return;
            }
        };
        env.call_static_method(
            &class,
            method,
            "(Ljava/lang/String;)V",
            &[JValue::Object(s.as_ref())],
        )
    } else {
        env.call_static_method(&class, method, "()V", &[])
    };
    if let Err(e) = call {
        let _ = env.exception_clear();
        eprintln!("velta-rpc-shim: {method} failed: {e}");
    }
}

#[cfg(target_os = "android")]
fn jni_on_line(line: &str) {
    jni_call("onNativeLine", Some(line));
}

/// One outgoing JSON line from the session. Android: JNI callback into
/// Kotlin (`RpcShim.onNativeLine`). Desktop bin (#424): stdout, one line
/// with a trailing `\n` — byte-compatible with deltachat-rpc-server.
#[cfg(target_os = "android")]
fn emit_line(line: &str) {
    jni_on_line(line);
}

#[cfg(not(target_os = "android"))]
fn emit_line(line: &str) {
    use std::io::Write;
    let mut out = std::io::stdout().lock();
    let _ = out.write_all(line.as_bytes());
    let _ = out.write_all(b"\n");
    let _ = out.flush();
}

#[cfg(target_os = "android")]
fn jni_on_exit() {
    jni_call("onNativeExit", None);
}

#[cfg(target_os = "android")]
pub(crate) fn jni_on_loop_line(line: &str) {
    jni_call("onLoopLine", Some(line));
}

#[cfg(target_os = "android")]
pub(crate) fn jni_on_loop_exit() {
    jni_call("onLoopExit", None);
}

#[cfg(target_os = "android")]
pub(crate) fn jni_on_dash_line(line: &str) {
    jni_call("onDashLine", Some(line));
}

#[cfg(all(not(target_os = "android"), test))]
pub(crate) fn jni_on_dash_line(_line: &str) {}

#[cfg(target_os = "android")]
pub(crate) fn jni_on_dash_exit() {
    jni_call("onDashExit", None);
}

#[cfg(all(not(target_os = "android"), test))]
pub(crate) fn jni_on_dash_exit() {}

/// JNI: `RpcShim.startDash(accountsDir, cacheDir) -> 1`, or -1. Does not open a port.
#[cfg(target_os = "android")]
#[no_mangle]
pub extern "system" fn Java_org_velta_kmp_core_RpcShim_startDash<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    accounts_dir: JString<'local>,
    cache_dir: JString<'local>,
) -> i32 {
    if !remember_vm(&mut env) {
        return -1;
    }
    let dir: String = match env.get_string(&accounts_dir) {
        Ok(s) => s.into(),
        Err(_) => return -1,
    };
    let cache: String = match env.get_string(&cache_dir) {
        Ok(s) => s.into(),
        Err(_) => return -1,
    };
    dash_host::start_dash(dir, cache)
}

/// JNI: `RpcShim.stopDash() -> 0`. Idempotent.
#[cfg(target_os = "android")]
#[no_mangle]
pub extern "system" fn Java_org_velta_kmp_core_RpcShim_stopDash(
    _env: JNIEnv,
    _class: JClass,
) -> i32 {
    dash_host::stop_dash()
}

/// JNI: `RpcShim.sendDashLine(line) -> 0`, or -1 when the engine is not up.
#[cfg(target_os = "android")]
#[no_mangle]
pub extern "system" fn Java_org_velta_kmp_core_RpcShim_sendDashLine(
    mut env: JNIEnv,
    _class: JClass,
    line: JString,
) -> i32 {
    let line: String = match env.get_string(&line) {
        Ok(s) => s.into(),
        Err(_) => return -1,
    };
    dash_host::send_dash_line(line)
}

/// JNI: `RpcShim.startLoop(accountsDir) -> 1`, or -1. Does not open a port.
#[cfg(target_os = "android")]
#[no_mangle]
pub extern "system" fn Java_org_velta_kmp_core_RpcShim_startLoop<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    accounts_dir: JString<'local>,
) -> i32 {
    if !remember_vm(&mut env) {
        return -1;
    }
    let dir: String = match env.get_string(&accounts_dir) {
        Ok(s) => s.into(),
        Err(_) => return -1,
    };
    loop_host::start_loop(dir)
}

/// JNI: `RpcShim.stopLoop() -> 0`. Idempotent.
#[cfg(target_os = "android")]
#[no_mangle]
pub extern "system" fn Java_org_velta_kmp_core_RpcShim_stopLoop(
    _env: JNIEnv,
    _class: JClass,
) -> i32 {
    loop_host::stop_loop()
}

/// JNI: `RpcShim.sendLoopLine(line) -> 0`, or -1 when the engine is not up.
#[cfg(target_os = "android")]
#[no_mangle]
pub extern "system" fn Java_org_velta_kmp_core_RpcShim_sendLoopLine(
    mut env: JNIEnv,
    _class: JClass,
    line: JString,
) -> i32 {
    let line: String = match env.get_string(&line) {
        Ok(s) => s.into(),
        Err(_) => return -1,
    };
    loop_host::send_loop_line(line)
}

/// JNI: `RpcShim.startCore(accountsDir, dbKey) -> 1`, or a negative code.
#[cfg(target_os = "android")]
#[no_mangle]
pub extern "system" fn Java_org_velta_kmp_core_RpcShim_startCore<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    accounts_dir: JString<'local>,
    db_key: JString<'local>,
) -> i32 {
    if !remember_vm(&mut env) {
        return -1;
    }
    let dir: String = match env.get_string(&accounts_dir) {
        Ok(s) => s.into(),
        Err(_) => return -1,
    };
    let key: String = match env.get_string(&db_key) {
        Ok(s) => s.into(),
        Err(_) => String::new(),
    };
    start_core(dir, key)
}

/// JNI: `RpcShim.stopCore() -> 0`. Idempotent.
#[cfg(target_os = "android")]
#[no_mangle]
pub extern "system" fn Java_org_velta_kmp_core_RpcShim_stopCore(
    _env: JNIEnv,
    _class: JClass,
) -> i32 {
    stop_core()
}

/// JNI: `RpcShim.sendLine(line) -> 0`, or -1 when no session is serving.
#[cfg(target_os = "android")]
#[no_mangle]
pub extern "system" fn Java_org_velta_kmp_core_RpcShim_sendLine(
    mut env: JNIEnv,
    _class: JClass,
    line: JString,
) -> i32 {
    let line: String = match env.get_string(&line) {
        Ok(s) => s.into(),
        Err(_) => return -1,
    };
    send_line(line)
}

/// Largest blob [read_blob] decrypts into memory (the Tauri blobfile
/// full-GET cap). Bigger files are not pictures the UI decodes.
#[cfg(any(target_os = "android", test))]
const MAX_READ_BLOB_BYTES: u64 = 32 * 1024 * 1024;

/// Plaintext of a blob: core seals attachments at rest under the session
/// key (VLTA), so the UI cannot hand the raw file to an image decoder.
/// Legacy plaintext files pass through. None when unreadable, sealed under
/// another key, or over the cap. `db_key` is the session's core-form DEK.
#[cfg(any(target_os = "android", test))]
fn read_blob(path: &std::path::Path, db_key: Option<&str>) -> Option<Vec<u8>> {
    let key = db_key.and_then(|raw| {
        velta_attachment::AttachmentKey::from_db_key(raw)
            .ok()
            .flatten()
    });
    let reader = velta_attachment::AttachmentReader::open(path, key.as_ref()).ok()?;
    if reader.len() > MAX_READ_BLOB_BYTES {
        return None;
    }
    reader.read_all().ok()
}

/// JNI: `RpcShim.readBlob(path) -> ByteArray?` — see [read_blob].
#[cfg(target_os = "android")]
#[no_mangle]
pub extern "system" fn Java_org_velta_kmp_core_RpcShim_readBlob<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    path: JString<'local>,
) -> jni::sys::jbyteArray {
    let path: String = match env.get_string(&path) {
        Ok(s) => s.into(),
        Err(_) => return std::ptr::null_mut(),
    };
    let db_key = session_db_key();
    match read_blob(std::path::Path::new(&path), db_key.as_deref())
        .and_then(|b| env.byte_array_from_slice(&b).ok())
    {
        Some(arr) => arr.into_raw(),
        None => std::ptr::null_mut(),
    }
}

/// Streaming counterpart to `read_blob` for non-image consumers (save, open,
/// video, audio). `AttachmentReader` verifies each VLTA chunk's AES-GCM tag
/// while `std::io::copy` streams to a temp file beside `dst`, so memory use is
/// one chunk regardless of blob size and the 32 MiB `read_blob` cap does not
/// apply. Plaintext files pass through. `dst` is replaced only by atomic
/// rename after a complete verified read; on failure `dst` is left untouched
/// and the partial temp file is removed.
/// Canonicalizes `dst` parent and restricts publication to app unsealed scratch
/// (`unsealed-blobs/` direct, or `open-docs/` and one subdirectory level inside
/// `open-docs/`). Also rejects existing symlink `dst` targets. Runs
/// `create_dir_all` only after confirming lexical parent shape so we do not
/// create directories inside arbitrary private dirs.
fn validate_unseal_dst(dst: &std::path::Path) -> anyhow::Result<std::path::PathBuf> {
    let parent = dst
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| anyhow::anyhow!("dst missing parent"))?;
    let name = dst
        .file_name()
        .filter(|n| !n.is_empty() && *n != "." && *n != "..")
        .ok_or_else(|| anyhow::anyhow!("dst missing filename"))?;
    // Lexical check before mkdir: parent components (after normalize of trailing
    // `.`) must already end in unsealed-blobs or open-docs(/<one>) — rejects
    // `unsealed-blobs/..` and `unsealed-blobs/../shared_prefs` without touching fs.
    let comps: Vec<std::path::Component<'_>> = parent.components().collect();
    let tail_names: Vec<&std::ffi::OsStr> = comps
        .iter()
        .rev()
        .filter_map(|c| match c {
            std::path::Component::Normal(s) => Some(*s),
            std::path::Component::CurDir => None,
            _ => None,
        })
        .take(2)
        .collect();
    // Reject any ParentDir in the raw parent path outright (no `..` tricks).
    if comps
        .iter()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        anyhow::bail!("dst parent traversal rejected");
    }
    if tail_names.is_empty() {
        anyhow::bail!("dst outside scratch dirs");
    }
    let last = tail_names[0];
    let parent_of_last = tail_names.get(1).copied();
    let lexical_ok = if last == "unsealed-blobs" || last == "open-docs" {
        true
    } else if let Some(pp) = parent_of_last {
        pp == "open-docs"
    } else {
        false
    };
    if !lexical_ok {
        anyhow::bail!("dst outside allowed scratch dirs");
    }

    std::fs::create_dir_all(parent)?;
    let canon_parent = std::fs::canonicalize(parent)?;
    let direct_unsealed = canon_parent.file_name() == Some(std::ffi::OsStr::new("unsealed-blobs"));
    let direct_open = canon_parent.file_name() == Some(std::ffi::OsStr::new("open-docs"));
    let sub_open = canon_parent.file_name() != Some(std::ffi::OsStr::new("unsealed-blobs"))
        && canon_parent
            .parent()
            .and_then(|p| p.file_name())
            .map(|s| s == std::ffi::OsStr::new("open-docs"))
            .unwrap_or(false);
    if !(direct_unsealed || direct_open || sub_open) {
        anyhow::bail!("canonical dst outside allowed scratch dirs");
    }
    let out = canon_parent.join(name);
    if let Ok(meta) = std::fs::symlink_metadata(&out) {
        if meta.file_type().is_symlink() || !meta.is_file() {
            anyhow::bail!("dst exists and is not a regular file");
        }
    }
    Ok(out)
}

/// Shared streaming unseal into any `std::io::Write`: verifies each VLTA chunk
/// and checks `app_locked()` before opening, per chunk and after EOF so an
/// in-flight unseal aborts promptly when the app locks.
#[cfg(any(target_os = "android", test))]
fn unseal_blob_to_writer<W: std::io::Write>(
    src: &std::path::Path,
    out: &mut W,
    db_key: Option<&str>,
) -> anyhow::Result<()> {
    use std::io::Read as _;
    if velta_xfer::app_locked() {
        anyhow::bail!("app locked");
    }
    let key = db_key.and_then(|raw| {
        velta_attachment::AttachmentKey::from_db_key(raw)
            .ok()
            .flatten()
    });
    let mut reader = velta_attachment::AttachmentReader::open(src, key.as_ref())
        .map_err(|e| anyhow::anyhow!("open attachment: {e:#}"))?;
    let expected = reader.len();
    let mut written: u64 = 0;
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        if velta_xfer::app_locked() {
            anyhow::bail!("app locked during stream");
        }
        match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                out.write_all(&buf[..n])?;
                written += n as u64;
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e.into()),
        }
    }
    if written != expected {
        anyhow::bail!("attachment length mismatch");
    }
    Ok(())
}

/// Streaming unseal to a file via `.part` temp + atomic rename. Scope-limited
/// to unsealed scratch dirs, fail-closed when `app_locked()`, and re-checks
/// `app_locked()` immediately before `rename` so an in-flight unseal racing a
/// lock never publishes plaintext after lock wipe.
#[cfg(any(target_os = "android", test))]
fn unseal_blob_to_file(
    src: &std::path::Path,
    dst: &std::path::Path,
    db_key: Option<&str>,
) -> anyhow::Result<()> {
    static NEXT_TMP: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    if velta_xfer::app_locked() {
        anyhow::bail!("app locked");
    }
    let dst_checked = validate_unseal_dst(dst)?;
    let dir = dst_checked
        .parent()
        .map(|p| p.to_path_buf())
        .ok_or_else(|| anyhow::anyhow!("dst parent missing"))?;
    let key = db_key.and_then(|raw| {
        velta_attachment::AttachmentKey::from_db_key(raw)
            .ok()
            .flatten()
    });
    let mut reader = velta_attachment::AttachmentReader::open(src, key.as_ref())
        .map_err(|e| anyhow::anyhow!("open attachment: {e:#}"))?;
    let expected = reader.len();
    let tmp = dir.join(format!(
        ".unseal-{}-{}.part",
        std::process::id(),
        NEXT_TMP.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    ));
    let work = |reader: &mut velta_attachment::AttachmentReader| -> anyhow::Result<()> {
        let mut out = std::fs::File::create(&tmp)?;
        let written = std::io::copy(reader, &mut out)?;
        if written != expected {
            anyhow::bail!("attachment length mismatch");
        }
        out.sync_all()?;
        drop(out);
        if velta_xfer::app_locked() {
            let _ = std::fs::remove_file(&tmp);
            anyhow::bail!("app locked before publish");
        }
        std::fs::rename(&tmp, &dst_checked)?;
        Ok(())
    };
    let result = work(&mut reader);
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    result
}

/// JNI: `RpcShim.unsealBlobToFile(src, dst) -> Boolean` — see [unseal_blob_to_file].
#[cfg(target_os = "android")]
#[no_mangle]
pub extern "system" fn Java_org_velta_kmp_core_RpcShim_unsealBlobToFile<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    src: JString<'local>,
    dst: JString<'local>,
) -> jni::sys::jboolean {
    let Ok(src) = env.get_string(&src) else {
        return 0;
    };
    let Ok(dst) = env.get_string(&dst) else {
        return 0;
    };
    let src_str: String = src.into();
    let dst_str: String = dst.into();
    let db_key = session_db_key();
    match unseal_blob_to_file(
        std::path::Path::new(&src_str),
        std::path::Path::new(&dst_str),
        db_key.as_deref(),
    ) {
        Ok(()) => 1,
        Err(_) => 0,
    }
}

/// JNI: `RpcShim.unsealBlobToStream(src, out) -> Boolean`. Streams chunks
/// straight into the Java `OutputStream` (no intermediate disk file and no
/// `readBlob` cap). Caller deletes the target document on `false` because a
/// pipe stream cannot be rolled back once bytes are written.
#[cfg(target_os = "android")]
struct JniOutputWriter<'a, 'local> {
    env: &'a mut JNIEnv<'local>,
    out: &'a jni::objects::JObject<'local>,
}

#[cfg(target_os = "android")]
impl std::io::Write for JniOutputWriter<'_, '_> {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        let arr = self.env.byte_array_from_slice(buf).map_err(|e| {
            std::io::Error::new(std::io::ErrorKind::Other, format!("byte array alloc: {e}"))
        })?;
        self.env
            .call_method(self.out, "write", "([B)V", &[JValue::Object(arr.as_ref())])
            .map_err(|e| {
                std::io::Error::new(
                    std::io::ErrorKind::Other,
                    format!("stream write failed: {e}"),
                )
            })?;
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

#[cfg(target_os = "android")]
#[no_mangle]
pub extern "system" fn Java_org_velta_kmp_core_RpcShim_unsealBlobToStream<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    src: JString<'local>,
    out: jni::objects::JObject<'local>,
) -> jni::sys::jboolean {
    let Ok(src) = env.get_string(&src) else {
        return 0;
    };
    let src_str: String = src.into();
    let db_key = session_db_key();
    let src_path = std::path::PathBuf::from(src_str);
    let mut writer = JniOutputWriter {
        env: &mut env,
        out: &out,
    };
    match unseal_blob_to_writer(&src_path, &mut writer, db_key.as_deref()) {
        Ok(()) => {
            if writer.env.exception_check().unwrap_or(false) {
                let _ = writer.env.exception_clear();
                0
            } else {
                1
            }
        }
        Err(_) => {
            let _ = writer.env.exception_clear();
            0
        }
    }
}

/// JNI: `RpcShim.setAppLocked(locked)` — immediate host lock flag for `velta-xfer`
/// (`app_locked` guards offers/persist/fetch and native unseal publication).
#[cfg(target_os = "android")]
#[no_mangle]
pub extern "system" fn Java_org_velta_kmp_core_RpcShim_setAppLocked(
    _env: JNIEnv,
    _class: JClass,
    locked: jni::sys::jboolean,
) {
    set_xfer_app_locked(locked != 0);
}

#[cfg(test)]
mod tests {
    use super::*;

    static APP_LOCK_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    struct AppLockTestGuard<'a>(#[allow(dead_code)] std::sync::MutexGuard<'a, ()>);

    impl Drop for AppLockTestGuard<'_> {
        fn drop(&mut self) {
            velta_xfer::set_app_locked(false);
        }
    }

    fn app_lock_guard() -> AppLockTestGuard<'static> {
        let g = APP_LOCK_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        velta_xfer::set_app_locked(false);
        AppLockTestGuard(g)
    }

    /// Sealed images must come back as plaintext, or the UI shows only the
    /// placeholder; plaintext legacy blobs pass through unchanged.
    #[test]
    fn read_blob_unseals_with_session_key() {
        let dir = std::env::temp_dir().join(format!("velta-shim-readblob-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("mkdir");
        let hex = "b".repeat(64);
        let key = velta_attachment::AttachmentKey::from_db_key(&format!("x'{hex}'"))
            .unwrap()
            .unwrap();
        let data = b"\x89PNG fake image bytes".to_vec();
        let sealed = dir.join("sealed.png");
        let mut f = std::fs::File::create(&sealed).expect("create");
        velta_attachment::encrypt(&key, &mut &data[..], data.len() as u64, &mut f).expect("seal");
        drop(f);
        let plain = dir.join("plain.png");
        std::fs::write(&plain, &data).expect("write");

        let env_key = format!("x'{hex}'");
        assert_eq!(
            read_blob(&sealed, Some(&env_key)).as_deref(),
            Some(&data[..])
        );
        assert_eq!(
            read_blob(&plain, Some(&env_key)).as_deref(),
            Some(&data[..])
        );
        assert_eq!(
            read_blob(&sealed, None),
            None,
            "sealed blob must fail closed without the key"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn seal_test_blob(
        dir: &std::path::Path,
        name: &str,
        data: &[u8],
        hex: &str,
    ) -> (std::path::PathBuf, String) {
        let key = velta_attachment::AttachmentKey::from_db_key(&format!("x'{hex}'"))
            .unwrap()
            .unwrap();
        let sealed = dir.join(name);
        let mut f = std::fs::File::create(&sealed).expect("create sealed");
        velta_attachment::encrypt(&key, &mut &data[..], data.len() as u64, &mut f).expect("seal");
        drop(f);
        (sealed, format!("x'{hex}'"))
    }

    fn no_part_files(dir: &std::path::Path) -> bool {
        match std::fs::read_dir(dir) {
            Ok(mut entries) => {
                entries.all(|e| !e.unwrap().file_name().to_string_lossy().ends_with(".part"))
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => true,
            Err(e) => panic!("read_dir failed: {e}"),
        }
    }

    #[test]
    fn unseal_to_file_streams_blobs_above_readblob_cap() {
        let _app_lock_guard = app_lock_guard();
        let dir =
            std::env::temp_dir().join(format!("velta-shim-unseal-big-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let n = (MAX_READ_BLOB_BYTES + 64 * 1024) as usize;
        let data: Vec<u8> = (0..n).map(|i| (i % 251) as u8).collect();
        let (sealed, env_key) = seal_test_blob(&dir, "big.bin", &data, &"c".repeat(64));

        assert_eq!(
            read_blob(&sealed, Some(&env_key)),
            None,
            "blob exceeds readBlob's RAM cap"
        );
        let scratch = dir.join("unsealed-blobs");
        std::fs::create_dir_all(&scratch).unwrap();
        let dst = scratch.join("unsealed.bin");
        unseal_blob_to_file(&sealed, &dst, Some(&env_key))
            .expect("streaming unseal succeeds above cap");
        assert_eq!(std::fs::read(&dst).unwrap(), data);
        assert!(no_part_files(&scratch));

        // Plaintext blobs and empty files pass through byte-exact.
        let plain = dir.join("plain.bin");
        std::fs::write(&plain, b"plain bytes").unwrap();
        let plain_dst = scratch.join("plain-out.bin");
        unseal_blob_to_file(&plain, &plain_dst, Some(&env_key)).unwrap();
        assert_eq!(std::fs::read(&plain_dst).unwrap(), b"plain bytes");
        let empty_dst = scratch.join("empty-out.bin");
        std::fs::write(&plain, b"").unwrap();
        unseal_blob_to_file(&plain, &empty_dst, None).unwrap();
        assert_eq!(std::fs::metadata(&empty_dst).unwrap().len(), 0);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn unseal_to_file_fails_closed_without_leaving_or_overwriting_dst() {
        let _app_lock_guard = app_lock_guard();
        let dir =
            std::env::temp_dir().join(format!("velta-shim-unseal-locked-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let (sealed, _) =
            seal_test_blob(&dir, "sealed.bin", b"secret voice message", &"c".repeat(64));
        let wrong_key = format!("x'{}'", "d".repeat(64));

        let scratch = dir.join("unsealed-blobs");
        std::fs::create_dir_all(&scratch).unwrap();
        let existing = scratch.join("existing.out");
        std::fs::write(&existing, b"KEEP").unwrap();
        assert!(
            unseal_blob_to_file(&sealed, &existing, None).is_err(),
            "sealed blob with no key fails"
        );
        assert_eq!(
            std::fs::read(&existing).unwrap(),
            b"KEEP",
            "existing dst not overwritten"
        );
        assert!(
            unseal_blob_to_file(&sealed, &existing, Some(&wrong_key)).is_err(),
            "wrong key fails"
        );
        assert_eq!(std::fs::read(&existing).unwrap(), b"KEEP");

        let fresh = scratch.join("fresh.out");
        assert!(unseal_blob_to_file(&sealed, &fresh, None).is_err());
        assert!(!fresh.exists(), "no dst file created on failure");
        assert!(no_part_files(&scratch), "no .part temp files left behind");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn unseal_to_file_cleans_partial_temp_when_last_or_middle_chunk_fails() {
        let _app_lock_guard = app_lock_guard();
        let dir =
            std::env::temp_dir().join(format!("velta-shim-unseal-tamper-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let (probe, env_key) = seal_test_blob(&dir, "probe.bin", b"tiny", &"c".repeat(64));
        let probe_bytes = std::fs::read(&probe).unwrap();
        let chunk_len = u32::from_be_bytes(probe_bytes[8..12].try_into().unwrap()) as usize;

        let data: Vec<u8> = (0..(2 * chunk_len + 4096))
            .map(|i| (i % 239) as u8)
            .collect();
        let (sealed, _) = seal_test_blob(&dir, "multi.bin", &data, &"c".repeat(64));
        let good = std::fs::read(&sealed).unwrap();

        // Corrupt inside the second chunk so chunk 1 already streamed to temp before failure.
        let second_chunk_off = 128 + chunk_len + 28;
        let mut bad_mid = good.clone();
        bad_mid[second_chunk_off + 4] ^= 0xff;
        std::fs::write(&sealed, &bad_mid).unwrap();
        let scratch = dir.join("unsealed-blobs");
        std::fs::create_dir_all(&scratch).unwrap();
        let dst = scratch.join("mid.out");
        assert!(
            unseal_blob_to_file(&sealed, &dst, Some(&env_key)).is_err(),
            "corrupt second chunk fails"
        );
        assert!(!dst.exists(), "partial dst not published");
        assert!(
            no_part_files(&scratch),
            "partial temp cleaned after mid-stream auth failure"
        );

        // Corrupt final byte (last chunk tag) on a fresh target.
        let mut bad_tail = good.clone();
        let last = bad_tail.len() - 1;
        bad_tail[last] ^= 0xff;
        std::fs::write(&sealed, &bad_tail).unwrap();
        let dst2 = scratch.join("tail.out");
        assert!(
            unseal_blob_to_file(&sealed, &dst2, Some(&env_key)).is_err(),
            "corrupt last tag fails"
        );
        assert!(!dst2.exists());
        assert!(no_part_files(&scratch));

        // Truncated ciphertext fails cleanly too.
        std::fs::write(&sealed, &good[..good.len() - 17]).unwrap();
        let dst3 = scratch.join("trunc.out");
        assert!(
            unseal_blob_to_file(&sealed, &dst3, Some(&env_key)).is_err(),
            "truncated file fails"
        );
        assert!(!dst3.exists());
        assert!(no_part_files(&scratch));

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// #259 step 2: a plaintext account database migrates to SQLCipher, the
    /// encrypted copy verifies, the backup drops on the confirming second
    /// run, and the key is allowed this session.
    #[test]
    fn plaintext_db_migrates_and_verifies() {
        let root = std::env::temp_dir().join(format!(
            "velta-shim-dbkey-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        let account = root.join("1");
        std::fs::create_dir_all(&account).expect("mkdir");
        let db = account.join("dc.db");
        {
            let conn = rusqlite::Connection::open(&db).expect("plain open");
            conn.execute_batch(
                "CREATE TABLE msgs (id INTEGER PRIMARY KEY, txt TEXT);
                 CREATE TABLE chats (id INTEGER PRIMARY KEY);
                 CREATE TABLE contacts (id INTEGER PRIMARY KEY);
                 CREATE TABLE config (keyname TEXT PRIMARY KEY, value TEXT);
                 CREATE TABLE keypairs (id INTEGER PRIMARY KEY);
                 INSERT INTO msgs (txt) VALUES ('hello'), ('loop');
                 INSERT INTO config (keyname, value) VALUES ('addr', 'a@example.org');",
            )
            .expect("schema");
        }
        let key = "a".repeat(64);

        let first = db_key::prepare(&root, Some(&key));
        assert_eq!(first.migrated, 1, "one plaintext db converted");
        assert!(first.use_key, "key allowed after a clean migration");

        // The live db is encrypted now and still holds the data.
        let conn = rusqlite::Connection::open(&db).expect("open enc");
        conn.pragma_update(None, "key", format!("x'{key}'"))
            .expect("key");
        let n: i64 = conn
            .query_row("SELECT count(*) FROM msgs", [], |r| r.get(0))
            .expect("count");
        assert_eq!(n, 2, "rows survived the export");
        let addr: String = conn
            .query_row("SELECT value FROM config WHERE keyname='addr'", [], |r| {
                r.get(0)
            })
            .expect("addr");
        assert_eq!(addr, "a@example.org", "identity survived");
        drop(conn);

        // Second run: already ours, and the backup is proven stale and dropped.
        let second = db_key::prepare(&root, Some(&key));
        assert_eq!(second.already, 1);
        assert!(!account.join("dc.db.plain.bak").exists(), "backup dropped");

        std::fs::remove_dir_all(&root).ok();
    }

    /// A migration failure with nothing already encrypted must NOT hand the
    /// core a key: opening the plaintext tree with a key would close it.
    /// A schema missing the count tables fails the export verification.
    #[test]
    fn failed_migration_keeps_the_session_keyless() {
        let root = std::env::temp_dir().join(format!(
            "velta-shim-dbkey-fail-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        let account = root.join("1");
        std::fs::create_dir_all(&account).expect("mkdir");
        {
            let conn = rusqlite::Connection::open(account.join("dc.db")).expect("plain open");
            conn.execute_batch("CREATE TABLE other (x TEXT); INSERT INTO other VALUES ('x');")
                .expect("schema");
        }

        let prep = db_key::prepare(&root, Some(&"b".repeat(64)));
        assert_eq!(prep.migrated, 0, "the export verification failed");
        assert!(!prep.use_key, "no key when the migration failed");
        assert!(
            opens_plain(&account.join("dc.db")),
            "the plaintext db is untouched"
        );

        std::fs::remove_dir_all(&root).ok();
    }

    /// CB2: the key must not outlive the session that set it, and never
    /// sits in the process environment during or after the session.
    #[test]
    fn session_key_does_not_leak_to_env_or_between_sessions() {
        let _app_lock_guard = app_lock_guard();
        let hex = "ab".repeat(32);
        set_core_key(Some(&hex));
        assert_eq!(
            session_db_key().as_deref(),
            Some(format!("x'{hex}'").as_str())
        );
        assert!(
            std::env::var("VELTA_DB_KEY").is_err(),
            "session key written to env"
        );
        assert_eq!(stop_core(), 0);
        assert!(
            session_db_key().is_none(),
            "stop_core left the session key behind"
        );
        assert!(
            std::env::var("VELTA_DB_KEY").is_err(),
            "stop_core left env key behind"
        );
    }

    fn tmp_root(tag: &str) -> std::path::PathBuf {
        std::env::temp_dir().join(format!(
            "velta-shim-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ))
    }

    const SCHEMA: &str = "CREATE TABLE msgs (id INTEGER PRIMARY KEY, txt TEXT);
         CREATE TABLE chats (id INTEGER PRIMARY KEY);
         CREATE TABLE contacts (id INTEGER PRIMARY KEY);
         CREATE TABLE config (keyname TEXT PRIMARY KEY, value TEXT);
         CREATE TABLE keypairs (id INTEGER PRIMARY KEY);";

    fn make_db(path: &std::path::Path, key_hex: Option<&str>, txt: &str) {
        let conn = rusqlite::Connection::open(path).expect("open");
        if let Some(k) = key_hex {
            conn.pragma_update(None, "key", format!("x'{k}'"))
                .expect("key");
        }
        conn.execute_batch(SCHEMA).expect("schema");
        conn.execute("INSERT INTO msgs (txt) VALUES (?)", [txt])
            .expect("insert");
    }

    fn live_text(path: &std::path::Path, key_hex: Option<&str>) -> Option<String> {
        let conn = rusqlite::Connection::open(path).ok()?;
        if let Some(k) = key_hex {
            conn.pragma_update(None, "key", format!("x'{k}'")).ok()?;
        }
        conn.query_row("SELECT txt FROM msgs LIMIT 1", [], |r| r.get(0))
            .ok()
    }

    /// H3 (A4): a correctly encrypted live db plus a leftover plain.bak must
    /// survive a start with no key or another key.
    #[test]
    fn foreign_start_never_replaces_live_db_with_plain_bak() {
        for start_key in [None, Some("c".repeat(64))] {
            let root = tmp_root("h3");
            let account = root.join("1");
            std::fs::create_dir_all(&account).unwrap();
            let db = account.join("dc.db");
            let key = "a".repeat(64);
            make_db(&db, Some(&key), "SECRET-LIVE");
            make_db(&account.join("dc.db.plain.bak"), None, "old-plain");

            let _ = db_key::prepare(&root, start_key.as_deref());

            assert_eq!(
                live_text(&db, Some(&key)).as_deref(),
                Some("SECRET-LIVE"),
                "live encrypted db was destroyed (start key {start_key:?})"
            );
            std::fs::remove_dir_all(&root).ok();
        }
    }

    /// H2 (A3): the desktop sidecar hands the shim `x'<hex>'`; the shim must
    /// still recognise its own keyed databases.
    #[test]
    fn prepare_accepts_both_dek_forms() {
        let key = "a".repeat(64);
        for form in [key.clone(), format!("x'{key}'")] {
            let root = tmp_root("h2");
            let account = root.join("1");
            std::fs::create_dir_all(&account).unwrap();
            make_db(&account.join("dc.db"), Some(&key), "enc");
            let hex = db_key::canonical_dek(&form).expect("canonical");
            let prep = db_key::prepare(&root, Some(&hex));
            assert_eq!((prep.already, prep.locked), (1, 0), "form {form}");
            std::fs::remove_dir_all(&root).ok();
        }
    }

    /// H2 (A3): whatever form the shell passes, the env value for the core is
    /// the canonical `x'<hex>'`, which derives an attachment key.
    #[test]
    fn core_env_key_is_canonical_for_both_forms() {
        let hex = "ab".repeat(32);
        for form in [
            hex.clone(),
            format!("x'{hex}'"),
            format!("X'{}'", hex.to_uppercase()),
        ] {
            let h = db_key::canonical_dek(&form).expect("canonical");
            assert_eq!(h, hex);
            let env = db_key::core_env_key(&h);
            assert_eq!(env, format!("x'{hex}'"));
            assert!(velta_attachment::AttachmentKey::from_db_key(&env)
                .unwrap()
                .is_some());
        }
        assert!(
            velta_attachment::AttachmentKey::from_db_key(&hex)
                .unwrap()
                .is_none(),
            "bare hex is the old bug"
        );
        assert!(db_key::canonical_dek("nothex").is_none());
        assert!(db_key::canonical_dek(&"a".repeat(63)).is_none());
    }

    /// With the migration marker (proof of an unfinished swap) the unreadable
    /// live file is quarantined, not deleted, and the backup is restored.
    #[test]
    fn marker_rollback_quarantines_instead_of_deleting() {
        let root = tmp_root("h3m");
        let account = root.join("1");
        std::fs::create_dir_all(&account).unwrap();
        let db = account.join("dc.db");
        std::fs::write(&db, b"torn garbage not a database").unwrap();
        make_db(&account.join("dc.db.plain.bak"), None, "old-plain");
        std::fs::write(account.join("dc.db.migrating"), b"1").unwrap();

        let _ = db_key::prepare(&root, Some(&"a".repeat(64)));

        assert!(std::fs::read_dir(&account)
            .unwrap()
            .flatten()
            .any(|e| e.file_name().to_string_lossy().starts_with("dc.db.locked-")));
        std::fs::remove_dir_all(&root).ok();
    }

    fn opens_plain(path: &std::path::Path) -> bool {
        let Ok(conn) = rusqlite::Connection::open(path) else {
            return false;
        };
        conn.query_row("SELECT count(*) FROM sqlite_master", [], |_| Ok(()))
            .is_ok()
    }

    /// #225: the push token registers through the standard surface — no
    /// pre-dispatch intercept anymore.
    #[tokio::test]
    async fn push_token_answers_through_the_session() {
        let dir = std::env::temp_dir().join(format!(
            "velta-shim-push-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let accounts = Arc::new(RwLock::new(
            Accounts::new(dir.clone(), true).await.expect("accounts"),
        ));
        let state = CommandApi::from_arc(accounts.clone()).await;
        let (in_tx, in_rx) = mpsc::unbounded_channel();
        let (out_tx, mut out_rx) = mpsc::channel(8);
        let stop = Arc::new(tokio::sync::Notify::new());
        let task = tokio::spawn(run_session(state, in_rx, out_tx, stop));
        in_tx
            .send(
                r#"{"jsonrpc":"2.0","id":7,"method":"set_push_device_token","params":["webpush:x|key|auth"]}"#.into(),
            )
            .expect("send");
        let line = tokio::time::timeout(Duration::from_secs(10), out_rx.recv())
            .await
            .expect("timed out")
            .expect("session closed");
        assert!(line.contains("\"result\":null"), "reply: {line}");
        drop(in_tx);
        let _ = task.await;
    }

    /// #357: the session is a channel. Nothing in this test binds a port,
    /// and the response still carries the core version.
    #[tokio::test]
    async fn session_answers_get_system_info_without_a_socket() {
        let dir = std::env::temp_dir().join(format!(
            "velta-shim-session-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let accounts = Arc::new(RwLock::new(
            Accounts::new(dir.clone(), true).await.expect("accounts"),
        ));
        let state = CommandApi::from_arc(accounts.clone()).await;
        let (in_tx, in_rx) = mpsc::unbounded_channel();
        let (out_tx, mut out_rx) = mpsc::channel(8);
        let stop = Arc::new(tokio::sync::Notify::new());
        let task = tokio::spawn(run_session(state, in_rx, out_tx, stop));
        in_tx
            .send(r#"{"jsonrpc":"2.0","id":1,"method":"get_system_info","params":[]}"#.into())
            .expect("send");
        let line = tokio::time::timeout(Duration::from_secs(10), out_rx.recv())
            .await
            .expect("timed out")
            .expect("session closed");
        assert!(line.contains("deltachat_core_version"), "reply: {line}");
        drop(in_tx);
        let _ = task.await;
    }

    /// No session, no listener: a caller that is not inside this process
    /// has nothing to connect to, and `send_line` fails closed.
    #[test]
    fn send_line_without_a_session_fails() {
        assert_eq!(
            send_line(r#"{"jsonrpc":"2.0","id":1,"method":"get_system_info","params":[]}"#.into()),
            -1
        );
    }

    #[test]
    fn stop_core_without_shim_is_a_noop() {
        let _app_lock_guard = app_lock_guard();
        assert_eq!(stop_core(), 0);
    }

    /// The stop signal is consumed by the notify: after stop_core takes the
    /// Notify, a NEW start installs a fresh one, so a stale permit can never
    /// kill a later session.
    #[tokio::test]
    async fn stop_signal_is_per_start() {
        let _app_lock_guard = app_lock_guard();
        let stop = Arc::new(tokio::sync::Notify::new());
        *STOP.write().expect("stop lock") = Some(stop.clone());
        let waiter = {
            let stop = stop.clone();
            tokio::spawn(async move { stop.notified().await })
        };
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(stop_core(), 0);
        tokio::time::timeout(Duration::from_secs(2), waiter)
            .await
            .expect("waiter must wake on stop")
            .expect("join");
        assert!(
            STOP.read().expect("stop lock").is_none(),
            "stop consumed the signal"
        );
    }

    #[test]
    fn unseal_to_file_rejects_outside_scratch_and_aborts_when_locked() {
        let _guard = app_lock_guard();
        let dir = std::env::temp_dir().join(format!(
            "velta-shim-unseal-scope-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let (sealed, env_key) =
            seal_test_blob(&dir, "sealed.bin", b"payload bytes", &"e".repeat(64));

        let files_target = dir.join("files").join("stolen.bin");
        std::fs::create_dir_all(files_target.parent().unwrap()).unwrap();
        std::fs::write(&files_target, b"ORIGINAL").unwrap();
        assert!(unseal_blob_to_file(&sealed, &files_target, Some(&env_key)).is_err());
        assert_eq!(
            std::fs::read(&files_target).unwrap(),
            b"ORIGINAL",
            "existing outside dst untouched"
        );

        for bad in [
            dir.join("shared_prefs").join("prefs.xml"),
            dir.join("cache-root-file.bin"),
            dir.join("unsealed-blobs").join("nested").join("deep.bin"),
            dir.join("unsealed-blobs").join("..").join("escape.bin"),
        ] {
            assert!(
                unseal_blob_to_file(&sealed, &bad, Some(&env_key)).is_err(),
                "must reject {bad:?}"
            );
            assert!(!bad.exists(), "must not create {bad:?}");
        }

        let ok_dst = dir.join("unsealed-blobs").join("ok.bin");
        velta_xfer::set_app_locked(true);
        assert!(
            unseal_blob_to_file(&sealed, &ok_dst, Some(&env_key)).is_err(),
            "locked blocks unseal"
        );
        assert!(!ok_dst.exists(), "locked never publishes dst");
        assert!(
            no_part_files(&dir.join("unsealed-blobs")),
            "locked leaves no .part files"
        );

        velta_xfer::set_app_locked(false);
        assert!(
            unseal_blob_to_file(&sealed, &ok_dst, Some(&env_key)).is_ok(),
            "unlock allows scratch unseal"
        );
        assert_eq!(std::fs::read(&ok_dst).unwrap(), b"payload bytes");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn unseal_to_writer_streams_directly_and_stops_on_lock() {
        let _guard = app_lock_guard();
        let dir = std::env::temp_dir().join(format!(
            "velta-shim-writer-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let data: Vec<u8> = (0..(512 * 1024 + 123)).map(|i| (i % 241) as u8).collect();
        let (sealed, env_key) = seal_test_blob(&dir, "stream.bin", &data, &"f".repeat(64));

        let mut out = Vec::new();
        unseal_blob_to_writer(&sealed, &mut out, Some(&env_key)).expect("writer unseal ok");
        assert_eq!(
            out, data,
            "streamed plaintext byte-exact without intermediate file"
        );

        velta_xfer::set_app_locked(true);
        let mut locked_out = Vec::new();
        assert!(unseal_blob_to_writer(&sealed, &mut locked_out, Some(&env_key)).is_err());
        assert!(locked_out.is_empty(), "already locked writes zero bytes");
        velta_xfer::set_app_locked(false);
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(target_os = "android")]
fn jni_string_out<'local>(env: &mut JNIEnv<'local>, s: &str) -> jni::sys::jstring {
    env.new_string(s)
        .map(|js| js.into_raw())
        .unwrap_or(std::ptr::null_mut())
}

#[cfg(target_os = "android")]
#[no_mangle]
pub extern "system" fn Java_org_velta_kmp_core_RpcShim_transferLanScanStart<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
) -> jni::sys::jstring {
    let out = transfer_host::scan_start();
    jni_string_out(&mut env, &out)
}

#[cfg(target_os = "android")]
#[no_mangle]
pub extern "system" fn Java_org_velta_kmp_core_RpcShim_transferLanScanPoll<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
) -> jni::sys::jstring {
    let out = transfer_host::scan_poll();
    jni_string_out(&mut env, &out)
}

#[cfg(target_os = "android")]
#[no_mangle]
pub extern "system" fn Java_org_velta_kmp_core_RpcShim_transferLanScanStop(
    _env: JNIEnv,
    _class: JClass,
) {
    transfer_host::scan_stop();
}

#[cfg(target_os = "android")]
#[no_mangle]
pub extern "system" fn Java_org_velta_kmp_core_RpcShim_transferLanConnect<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
    receiver_json: JString<'local>,
    sender_name: JString<'local>,
) -> jni::sys::jstring {
    let r: String = match env.get_string(&receiver_json) {
        Ok(s) => s.into(),
        Err(_) => return jni_string_out(&mut env, r#"{"error":"bad receiver"}"#),
    };
    let n: String = match env.get_string(&sender_name) {
        Ok(s) => s.into(),
        Err(_) => "Velta".to_string(),
    };
    let out = transfer_host::connect(r, n);
    jni_string_out(&mut env, &out)
}

#[cfg(target_os = "android")]
#[no_mangle]
pub extern "system" fn Java_org_velta_kmp_core_RpcShim_transferLanConfirm<'local>(
    mut env: JNIEnv<'local>,
    _class: JClass<'local>,
) -> jni::sys::jstring {
    let out = transfer_host::confirm();
    jni_string_out(&mut env, &out)
}

#[cfg(target_os = "android")]
#[no_mangle]
pub extern "system" fn Java_org_velta_kmp_core_RpcShim_transferLanCancel(
    _env: JNIEnv,
    _class: JClass,
) {
    transfer_host::cancel();
}
