// webxdc_serve.rs — serving webxdc app files over the webxdc:// protocol.
//
// The WebView cannot relay its own asset fetches, so the handler performs
// real JSON-RPC round-trips to the core: requests use string ids prefixed
// "wxdc-", which the response forwarders route back into wxdc_pending
// (see RpcState). Every served app gets its own origin (webxdc://localhost
// on mac/linux, http://webxdc.localhost on Windows/Android), so the app's
// scripts stay outside the host page's CSP and origin.

use tauri::Manager;

use crate::{guess_mime, percent_decode, RpcState};

pub const WEBXDC_SHIM: &str = include_str!("webxdc-shim.js");

// Webxdc apps must have no network access (webxdc spec). The app's CSP in
// tauri.conf.json does not cover custom-protocol responses, so every
// webxdc response carries its own policy: only the webxdc origin plus
// data:/blob:, no remote hosts. 'unsafe-inline'/'unsafe-eval' stay allowed
// for scripts because apps (and the injected __TAURI_INTERNALS__ stub) rely
// on them. Same policy shape as Delta Chat desktop. The webxdc origins are
// listed explicitly next to 'self': the frame is sandboxed into an opaque
// origin, and the app's own assets must keep loading no matter how the
// WebView resolves 'self' there.
//
// No `webrtc 'block'` directive (Delta Chat desktop ships it): Chromium does
// not recognize it and logs "Unrecognized Content-Security-Policy directive
// 'webrtc'" for every webxdc app. WebRTC is instead disabled in the injected
// shim, which stubs the RTCPeerConnection constructors before the app's
// scripts run (see webxdc-shim.js).
/// Phase 0 of docs/research/archive/webxdc-group-calls.md: no webxdc document may
/// use the mic, camera, screen capture or location. Chromium already refuses
/// getUserMedia in the opaque origin ("Invalid security origin"); this header
/// (+ the iframe `allow` list and the shim stub) is defence in depth for
/// WebKit shells. KEEP on every webxdc response.
pub const WEBXDC_PERMISSIONS_POLICY: &str = "camera=(), microphone=(), display-capture=(), geolocation=(), \
    usb=(), serial=(), hid=(), bluetooth=(), midi=()";

/// Windows WebView2 runs every Tauri init script in child frames. The one that
/// creates `window.__TAURI_INTERNALS__` is not reliable there (it also defines
/// non-configurable `isTauri`, which this must not touch), and `path/init.js`
/// then throws reading `.plugins`. Registered as the first plugin so it runs
/// before that script. Other platforms do not inject main-frame scripts into
/// iframes.
#[cfg_attr(not(windows), allow(dead_code))] // only used by the Windows shim (and tests)
pub const FRAME_INTERNALS_JS: &str = r#"(function(){if(window.__TAURI_INTERNALS__)return;Object.defineProperty(window,"__TAURI_INTERNALS__",{value:{plugins:{}}});})();"#;

#[cfg(windows)]
pub fn frame_internals_shim<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("velta-frame-internals")
        .js_init_script_on_all_frames(FRAME_INTERNALS_JS)
        .build()
}

pub const WEBXDC_CSP: &str = "default-src 'self' http://webxdc.localhost https://webxdc.localhost webxdc://localhost; \
    style-src 'self' http://webxdc.localhost https://webxdc.localhost webxdc://localhost 'unsafe-inline' blob:; \
    font-src 'self' http://webxdc.localhost https://webxdc.localhost webxdc://localhost data: blob:; \
    script-src 'self' http://webxdc.localhost https://webxdc.localhost webxdc://localhost 'unsafe-inline' 'unsafe-eval' blob:; \
    connect-src 'self' http://webxdc.localhost https://webxdc.localhost webxdc://localhost data: blob:; \
    img-src 'self' http://webxdc.localhost https://webxdc.localhost webxdc://localhost data: blob:; \
    media-src 'self' http://webxdc.localhost https://webxdc.localhost webxdc://localhost data: blob:; \
    frame-src 'self' http://webxdc.localhost https://webxdc.localhost webxdc://localhost data: blob:";

static WXDC_RPC_COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

// Last app whose index.html was served. Spec-violating apps built with
// absolute asset paths ("/assets/…" — vite's default base "/") drop the
// /<account>/<msg>/ prefix, and those requests arrive with no app context.
// Velta opens exactly one webxdc app at a time, so un-prefixed paths
// resolve against the app that is currently open. Ceiling: with several
// Velta windows open, a closed app's assets may resolve against a stale
// entry — harmless (still 404 unless names collide).
static OPEN_APP: std::sync::Mutex<Option<(u32, u32)>> = std::sync::Mutex::new(None);

/// Called by the manager (webxdc_begin command) right before the app frame
/// loads — the only way OPEN_APP gets set (V-05/#63 gate).
pub fn set_open_app(account: u32, msg: u32) {
    let switched = {
        let mut open = OPEN_APP.lock().unwrap_or_else(|e| e.into_inner());
        let switched = open.is_some_and(|(a, m)| a != account || m != msg);
        *open = Some((account, msg));
        switched
    };
    // Switching to another instance drops the previous instance's decrypted
    // archive cache immediately.
    if switched {
        clear_archive_cache();
    }
}

/// Called by the manager (webxdc_end command) when the app frame closes:
/// a closed instance's blobs stop being served. Only clears when the named
/// instance is still the open one, so a late close cannot undo a newer open.
pub fn clear_open_app(account: u32, msg: u32) {
    let mut g = OPEN_APP.lock().unwrap();
    if *g == Some((account, msg)) {
        *g = None;
    }
}

/// Icon files are readable for instances that are not open (the chat list
/// card shows them). Only the real image icons the webxdc spec names —
/// never any other `icon.*` file an app might ship.
pub fn is_public_icon(path: &str) -> bool {
    path == "icon.png" || path == "icon.jpg"
}

pub fn webxdc_resolve_line(app: &tauri::AppHandle, line: &str) {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(line) else { return; };
    let Some(id) = value.get("id").and_then(|v| v.as_str()).map(str::to_string) else { return; };
    let state = app.state::<RpcState>();
    let sender = state.wxdc_pending.lock().unwrap().remove(&id);
    if let Some(sender) = sender {
        let _ = sender.send(line.to_string());
    }
}

async fn webxdc_rpc(
    app: &tauri::AppHandle,
    method: &str,
    params: serde_json::Value,
) -> Result<serde_json::Value, String> {
    // A counter, not a timestamp: parallel asset requests could share a
    // nanosecond stamp (100 ns clock resolution on Windows), and a colliding
    // id overwrote the first waiter in wxdc_pending.
    let id = format!(
        "wxdc-{}",
        WXDC_RPC_COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    );
    let request = serde_json::json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params});
    let (tx, rx) = tokio::sync::oneshot::channel::<String>();
    {
        // Scope the State borrow: the response arrives via the forwarders
        // (reader thread / android task) while this future is suspended.
        // Register the waiter BEFORE sending, or a fast response can arrive
        // while no one is registered and get dropped.
        let state = app.state::<RpcState>();
        state.wxdc_pending.lock().unwrap().insert(id.clone(), tx);
        if let Err(e) = state.send_rpc(&request.to_string()) {
            state.wxdc_pending.lock().unwrap().remove(&id);
            return Err(e);
        }
    }
    let line = tokio::time::timeout(std::time::Duration::from_secs(30), rx)
        .await
        .map_err(|_| "webxdc request timed out".to_string())?
        .map_err(|_| "webxdc request dropped".to_string())?;
    let value: serde_json::Value = serde_json::from_str(&line).map_err(|e| e.to_string())?;
    if let Some(err) = value.get("error") {
        return Err(format!("webxdc rpc error: {err}"));
    }
    Ok(value.get("result").cloned().unwrap_or(serde_json::Value::Null))
}

pub async fn webxdc_serve(
    app: tauri::AppHandle,
    request: tauri::http::Request<Vec<u8>>,
) -> tauri::http::Response<Vec<u8>> {
    let not_found = || {
        tauri::http::Response::builder()
            .status(404)
            .header("Access-Control-Allow-Origin", "*")
            .body(b"not found".to_vec())
            .unwrap()
    };
    let uri = request.uri().to_string();
    // http://webxdc.localhost/<account>/<msg>/<path> and webxdc://localhost/<...>
    let rest = match uri.split_once("://") {
        Some((_, rest)) => match rest.split_once('/') {
            Some((_, rest)) => rest,
            None => return not_found(),
        },
        None => return not_found(),
    };
    let rest = rest.split('?').next().unwrap_or(rest);
    let mut segments = rest.split('/');
    // Absolute-path apps ("/assets/…") carry no <account>/<msg> prefix —
    // resolve against the currently open app (see OPEN_APP above).
    let (account, msg, path) = match (
        segments.next().and_then(|s| s.parse::<u32>().ok()),
        segments.next().and_then(|s| s.parse::<u32>().ok()),
    ) {
        (Some(account), Some(msg)) => (account, msg, segments.collect::<Vec<_>>().join("/")),
        _ => {
            let fallback = *OPEN_APP.lock().unwrap();
            match fallback {
                Some((account, msg)) => (account, msg, rest.to_string()),
                None => return not_found(),
            }
        }
    };
    let path = percent_decode(&path);
    let path = if path.is_empty() { "index.html".to_string() } else { path };

    // V-05/#63: a frame may only read the instance that is CURRENTLY open.
    // Without this gate any webxdc app (opaque origin, but the server sent
    // Access-Control-Allow-Origin: *) could fetch another instance's blobs
    // by naming its <account>/<msg> prefix directly. The manager registers
    // the app via the webxdc_begin command right before the frame loads, so
    // the opening index request matches; anything else with a mismatched
    // prefix is refused. Unprefixed (absolute-path) subresources fall back
    // to the open app below, unchanged. Icon files are exempt: the chat
    // list card loads them for apps that are NOT open (public by design —
    // the icon is visible to every chat member anyway).
    let is_icon = is_public_icon(&path);
    if !is_icon {
        match *OPEN_APP.lock().unwrap() {
            Some(open) if open == (account, msg) => {}
            _ => return not_found(),
        }
    }

    // Some apps load `<script src="webxdc.js">` (the webxdc dev-server
    // convention). The shim is injected into index.html anyway, but alias
    // the path to it so those requests stop 404ing.
    if path == "__velta-shim.js" || path == "webxdc.js" {
        return tauri::http::Response::builder()
            .header("Content-Type", "text/javascript; charset=utf-8")
            .header("Cache-Control", "no-cache")
            .body(WEBXDC_SHIM.as_bytes().to_vec())
            .unwrap();
    }

    let is_index = path == "index.html";
    // (OPEN_APP is set by the webxdc_begin command from the manager, NOT by
    // an index request — a mismatched-prefix index fetch must not re-point
    // the gate at the attacker's chosen instance, V-05/#63.)
    // #1012: read the entry from the account's .xdc blob in the shell. The
    // get_webxdc_blob fallback (base64 JSON) stays for archives the local
    // reader cannot handle and for the core's special answers.
    let mut bytes = match local_webxdc_blob(&app, account, msg, &path).await {
        LocalBlob::Bytes(b) => b,
        LocalBlob::Missing => return not_found(),
        LocalBlob::Fallback => {
            let base64_blob = match webxdc_rpc(
                &app,
                "get_webxdc_blob",
                serde_json::json!([account, msg, path]),
            )
            .await
            {
                Ok(serde_json::Value::String(b64)) => b64,
                _ => return not_found(),
            };
            match data_encoding::BASE64_NOPAD.decode(base64_blob.trim_end_matches('=').as_bytes()) {
                Ok(b) => b,
                Err(_) => return not_found(),
            }
        }
    };

    if is_index {
        // Inject the shim before the app's own scripts run so
        // window.webxdc exists by the time app code executes. The
        // __TAURI_INTERNALS__ line is only a backstop for later page
        // scripts: document-created plugin scripts run first, and on
        // Windows those are covered by frame_internals_shim.
        let html = String::from_utf8_lossy(&bytes).to_string();
        let head_at = html
            .find("<head")
            .and_then(|i| html[i..].find('>').map(|j| i + j + 1))
            .unwrap_or(0);
        let mut injected = String::with_capacity(html.len() + 256);
        injected.push_str(&html[..head_at]);
        injected.push_str("<script>window.__TAURI_INTERNALS__=window.__TAURI_INTERNALS__||{plugins:{},metadata:{}};</script>");
        injected.push_str("<script src=\"__velta-shim.js\"></script>");
        injected.push_str(&html[head_at..]);
        bytes = injected.into_bytes();
    }

    let mime = guess_mime(&path).to_string();
    tauri::http::Response::builder()
        .header("Content-Type", mime)
        .header("Cache-Control", "no-cache")
        .header("Content-Security-Policy", WEBXDC_CSP)
        .header("Permissions-Policy", WEBXDC_PERMISSIONS_POLICY)
        .header("Access-Control-Allow-Origin", "*")
        .body(bytes)
        .unwrap()
}

// ---------- #1012: archive reads from the blob file ----------

enum LocalBlob {
    Bytes(Vec<u8>),
    Missing,
    Fallback,
}

/// The core's built-in webxdc icon (core/src/webxdc.rs webxdc_default_icon_vec).
const DEFAULT_ICON: &[u8] = include_bytes!("../../../core/assets/icon-webxdc.png");
const WEBXDC_DEFAULT_ICON: &str = "__webxdc__/default-icon.png";

/// Decrypted archive of the most recently served instance, keyed by account,
/// message, canonical blob path + mtime + size. One entry: Velta shows one app
/// at a time; cache is cleared on app close, instance switch and app lock.
struct CachedArchive {
    account: u32,
    msg: u32,
    canon: std::path::PathBuf,
    modified: Option<std::time::SystemTime>,
    len: u64,
    bytes: std::sync::Arc<Vec<u8>>,
}

static ARCHIVE_CACHE: std::sync::Mutex<Option<CachedArchive>> = std::sync::Mutex::new(None);
/// Serializes cold archive loads (single-flight) so N concurrent asset requests
/// decrypt/read the archive once. Lock order is ALWAYS ARCHIVE_LOAD_LOCK ->
/// ARCHIVE_CACHE (never the reverse). Dropped loads happen on spawn_blocking.
static ARCHIVE_LOAD_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Drops the cached decrypted archive bytes from memory (close/lock/switch).
pub fn clear_archive_cache() {
    *ARCHIVE_CACHE.lock().unwrap_or_else(|e| e.into_inner()) = None;
}

/// Warm-cache hit check: local metadata stat only, ZERO `get_message` RPC.
fn warm_archive(account: u32, msg: u32) -> Option<std::sync::Arc<Vec<u8>>> {
    let (canon, mtime, len, bytes) = {
        let cache = ARCHIVE_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        let c = cache.as_ref()?;
        if c.account != account || c.msg != msg {
            return None;
        }
        (c.canon.clone(), c.modified, c.len, c.bytes.clone())
    };
    let meta = std::fs::metadata(&canon).ok()?;
    if meta.is_file() && meta.modified().ok() == mtime && meta.len() == len {
        Some(bytes)
    } else {
        None
    }
}

fn read_archive(
    app: &tauri::AppHandle,
    file: &str,
    account: u32,
    msg: u32,
) -> Option<std::sync::Arc<Vec<u8>>> {
    let canon = crate::scoped_accounts_path(app, file).ok()?;
    // Serialize cold loads; re-check cache under the load lock before reading.
    let _load_guard = ARCHIVE_LOAD_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let meta = std::fs::metadata(&canon).ok()?;
    let mtime = meta.modified().ok();
    {
        let cache = ARCHIVE_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(c) = cache.as_ref() {
            if c.canon == canon && c.modified == mtime && c.len == meta.len() {
                return Some(c.bytes.clone());
            }
        }
    }
    let reader = crate::open_attachment(&canon).ok()?;
    if reader.len() > crate::webxdc_archive::MAX_ARCHIVE_BYTES {
        return None;
    }
    let bytes = std::sync::Arc::new(reader.read_all().ok()?);
    *ARCHIVE_CACHE.lock().unwrap_or_else(|e| e.into_inner()) = Some(CachedArchive {
        account,
        msg,
        canon: canon.clone(),
        modified: mtime,
        len: meta.len(),
        bytes: bytes.clone(),
    });
    Some(bytes)
}

/// Pure route: icons (format/size checks) and index.html (TOML min_api) always
/// use core `get_webxdc_blob` instead of local archive reads.
fn local_uses_core_fallback(name: &str) -> bool {
    matches!(name, "index.html" | "icon.png" | "icon.jpg")
}

fn local_entry_blob(archive: &[u8], name: &str) -> LocalBlob {
    use crate::webxdc_archive::{read_zip_entry, Entry};
    match read_zip_entry(archive, name) {
        Entry::Found(blob) => LocalBlob::Bytes(blob),
        Entry::Missing => LocalBlob::Missing,
        Entry::Unsupported => LocalBlob::Fallback,
    }
}

/// Resolves one webxdc static subasset locally. `index.html` and icons always
/// go through core `get_webxdc_blob` fallback so core's real TOML `min_api`
/// parser and format checks are authoritative (one RPC per app open for
/// `index.html`; warm static subassets never repeat `get_message` RPCs).
async fn local_webxdc_blob(
    app: &tauri::AppHandle,
    account: u32,
    msg: u32,
    path: &str,
) -> LocalBlob {
    if path == WEBXDC_DEFAULT_ICON {
        return LocalBlob::Bytes(DEFAULT_ICON.to_vec());
    }
    let name = path.strip_prefix('/').unwrap_or(path).to_string();
    if local_uses_core_fallback(&name) {
        return LocalBlob::Fallback;
    }

    // Warm hit: local file stat validation only, no `get_message` RPC.
    if let Some(archive) = warm_archive(account, msg) {
        return local_entry_blob(&archive, &name);
    }

    // Cold path only: fetch blob path + viewType once and cache archive bytes.
    let info = match webxdc_rpc(app, "get_message", serde_json::json!([account, msg])).await {
        Ok(v) => v,
        Err(_) => return LocalBlob::Fallback,
    };
    if info.get("viewType").and_then(|v| v.as_str()) != Some("Webxdc") {
        return LocalBlob::Fallback;
    }
    let Some(file) = info
        .get("file")
        .and_then(|v| v.as_str())
        .map(str::to_string)
    else {
        return LocalBlob::Fallback;
    };
    let app2 = app.clone();
    let read = tauri::async_runtime::spawn_blocking(move || read_archive(&app2, &file, account, msg)).await;
    let Ok(Some(archive)) = read else {
        return LocalBlob::Fallback;
    };
    local_entry_blob(&archive, &name)
}

// ---------- #1012: app browser .xdc downloads ----------

/// MAX_APP_BYTES in app/js/app-browser.js.
const MAX_APP_BYTES: u64 = 32 * 1024 * 1024;

/// Accepts an http(s) URL without credentials, like normalizeMirror /
/// absoluteUrl in app-browser.js (user mirrors may be plain http).
pub fn valid_download_url(url: &str) -> bool {
    let Some((scheme, rest)) = url.split_once("://") else {
        return false;
    };
    if !(scheme.eq_ignore_ascii_case("https") || scheme.eq_ignore_ascii_case("http")) {
        return false;
    }
    if url.len() > 4096 || url.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return false;
    }
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    !authority.is_empty() && !authority.contains('@')
}

fn download_agent(proxy: Option<&str>, timeout_ms: u64) -> Result<ureq::Agent, String> {
    let timeout = std::time::Duration::from_millis(timeout_ms.clamp(1_000, 120_000));
    let mut builder = ureq::AgentBuilder::new()
        .timeout(timeout)
        .user_agent("Mozilla/5.0 (Linux; Android) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Mobile Safari/537.36 Velta/1");
    if let Some(p) = crate::link_preview_proxy(proxy)? {
        let p = ureq::Proxy::new(&p).map_err(|_| "unsupported proxy".to_string())?;
        builder = builder.proxy(p);
    } else {
        builder = builder.resolver(crate::PublicOnlyResolver);
    }
    Ok(builder.build())
}

fn download_capped(agent: &ureq::Agent, url: &str, max: u64) -> Result<Vec<u8>, String> {
    use std::io::Read;
    let resp = agent
        .get(url)
        .call()
        .map_err(|e| format!("download failed: {e}"))?;
    if let Some(len) = resp
        .header("Content-Length")
        .and_then(|l| l.parse::<u64>().ok())
    {
        if len > max {
            return Err("download too large".into());
        }
    }
    let mut body = Vec::new();
    resp.into_reader()
        .take(max + 1)
        .read_to_end(&mut body)
        .map_err(|e| format!("download failed: {e}"))?;
    if body.len() as u64 > max {
        return Err("download too large".into());
    }
    Ok(body)
}

/// #1012: catalog index / .xdc download in the shell, returned as raw bytes
/// (tauri::ipc::Response) instead of get_http_response's base64 JSON. Goes
/// through the account proxy when one is set, never direct then.
#[tauri::command]
pub async fn download_xdc_bytes(
    url: String,
    timeout_ms: Option<u64>,
    proxy: Option<String>,
) -> Result<tauri::ipc::Response, String> {
    if !valid_download_url(&url) {
        return Err("only http(s) URLs without credentials are supported".into());
    }
    let agent = download_agent(proxy.as_deref(), timeout_ms.unwrap_or(60_000))?;
    let bytes =
        tauri::async_runtime::spawn_blocking(move || download_capped(&agent, &url, MAX_APP_BYTES))
            .await
            .map_err(|e| e.to_string())??;
    Ok(tauri::ipc::Response::new(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frame_internals_shim_skips_istauri() {
        assert!(FRAME_INTERNALS_JS.contains("plugins"));
        assert!(!FRAME_INTERNALS_JS.contains("isTauri"));
    }

    #[test]
    fn icon_exemption_is_images_only() {
        assert!(is_public_icon("icon.png"));
        assert!(is_public_icon("icon.jpg"));
        assert!(!is_public_icon("icon.json"));
        assert!(!is_public_icon("icon.js"));
        assert!(!is_public_icon("icons/icon.png"));
    }

    #[test]
    fn close_clears_only_the_open_instance() {
        set_open_app(1, 10);
        clear_open_app(1, 11);
        assert_eq!(*OPEN_APP.lock().unwrap(), Some((1, 10)));
        clear_open_app(1, 10);
        assert_eq!(*OPEN_APP.lock().unwrap(), None);
    }

    #[test]
    fn download_urls_are_http_without_credentials() {
        assert!(valid_download_url(
            "https://apps.testrun.org/xdcget-lock.json"
        ));
        assert!(valid_download_url("http://mirror.example/apps/a.xdc"));
        assert!(!valid_download_url("file:///etc/passwd"));
        assert!(!valid_download_url("ftp://example.org/a.xdc"));
        assert!(!valid_download_url("https://user:pw@example.org/a.xdc"));
        assert!(!valid_download_url("https:///a.xdc"));
        assert!(!valid_download_url("https://example.org/a b.xdc"));
    }

    #[test]
    fn download_stops_at_the_size_cap() {
        // Content-Length and streamed bodies above the cap are refused.
        let body = vec![7u8; 1000];
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let served = body.clone();
        std::thread::spawn(move || {
            use std::io::{Read, Write};
            for stream in listener.incoming().take(3) {
                let mut s = stream.unwrap();
                let mut buf = [0u8; 1024];
                let _ = s.read(&mut buf);
                let _ = s.write_all(
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        served.len()
                    )
                    .as_bytes(),
                );
                let _ = s.write_all(&served);
            }
        });
        let agent = ureq::AgentBuilder::new().build();
        let url = format!("http://127.0.0.1:{port}/a.xdc");
        assert_eq!(download_capped(&agent, &url, 1000).unwrap(), body);
        assert_eq!(
            download_capped(&agent, &url, 999).unwrap_err(),
            "download too large"
        );
    }

    #[test]
    fn index_html_and_icons_fall_back_to_core_min_api_parser() {
        assert!(local_uses_core_fallback("index.html"));
        assert!(local_uses_core_fallback("icon.png"));
        assert!(local_uses_core_fallback("icon.jpg"));
        assert!(!local_uses_core_fallback("app.js"));
        assert!(!local_uses_core_fallback("manifest.toml"));

        let zip = crate::webxdc_archive::testzip::build(&[("app.js", b"ok()", true)]);
        assert!(matches!(
            local_entry_blob(&zip, "app.js"),
            LocalBlob::Bytes(b) if b == b"ok()"
        ));
        assert!(matches!(
            local_entry_blob(&zip, "missing.js"),
            LocalBlob::Missing
        ));
    }

    #[test]
    fn warm_cache_hits_without_rpc_and_clear_drops_decrypted_bytes() {
        static TEST_CACHE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _t = TEST_CACHE_LOCK.lock().unwrap();

        let unique = format!(
            "velta-webxdc-cache-test-{}-{}.xdc",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        );
        let tmp = std::env::temp_dir().join(unique);
        std::fs::write(&tmp, b"archive-bytes").unwrap();
        let canon = tmp.canonicalize().unwrap();
        let meta = std::fs::metadata(&canon).unwrap();
        let arc = std::sync::Arc::new(vec![1u8, 2, 3]);

        *ARCHIVE_CACHE.lock().unwrap() = Some(CachedArchive {
            account: 3,
            msg: 44,
            canon: canon.clone(),
            modified: meta.modified().ok(),
            len: meta.len(),
            bytes: arc.clone(),
        });

        // Matching account/msg + unchanged size/mtime returns same Arc in RAM.
        let hit = warm_archive(3, 44).expect("warm hit");
        assert!(std::sync::Arc::ptr_eq(&hit, &arc));
        // Different account/msg never returns cached bytes.
        assert!(warm_archive(4, 44).is_none());
        assert!(warm_archive(3, 45).is_none());

        // File size change invalidates warm hit without serving stale bytes.
        std::fs::write(&canon, b"archive-bytes-longer").unwrap();
        assert!(warm_archive(3, 44).is_none());

        // clear_archive_cache drops the entry completely.
        *ARCHIVE_CACHE.lock().unwrap() = Some(CachedArchive {
            account: 3,
            msg: 44,
            canon: canon.clone(),
            modified: std::fs::metadata(&canon).unwrap().modified().ok(),
            len: std::fs::metadata(&canon).unwrap().len(),
            bytes: arc,
        });
        assert!(warm_archive(3, 44).is_some());
        clear_archive_cache();
        assert!(ARCHIVE_CACHE.lock().unwrap().is_none());
        assert!(warm_archive(3, 44).is_none());

        let _ = std::fs::remove_file(&tmp);
    }
}
