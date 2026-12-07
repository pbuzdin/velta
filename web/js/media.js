// media.js — turn blob/file paths into URLs the WebView can load.
import { debugLog } from "./diagnostics.js";
import { rustLog, tauriInvoke } from "./tauri.js";


function resolveUnderAccounts(path) {
  let resolved = path.replace(/\\/g, "/");
  const isAbs = /^([a-zA-Z]:|\/)/.test(resolved);
  if (!isAbs && window.veltaAccountsDir) {
    const base = window.veltaAccountsDir.replace(/\\/g, "/").replace(/\/$/, "");
    resolved = `${base}/${resolved.replace(/^\/+/, "")}`;
  }
  return resolved;
}

// Custom schemes live at http://<scheme>.localhost on Windows/Android and
// <scheme>://localhost on macOS/Linux (same split as webxdc's baseFor).
function blobfileBase() {
  return /Windows|Android/.test(navigator.userAgent || "")
    ? "http://blobfile.localhost"
    : "blobfile://localhost";
}

// Media URL resolution order:
//   1. The blobfile:// custom protocol (boot-probed) — serverless, fixed
//      origin, real 206 ranges answered in lib.rs. The probe is itself an
//      <img> load, so a positive probe proves the exact pipeline images use.
//   2. The loopback media HTTP server (ephemeral port, per-launch token,
//      real ranges) — the probe-negative path, and the per-element fallback
//      for <video>/<audio>: WebView2's media stack bypasses custom-protocol
//      interception even when images through the same scheme work.
//   3. Tauri's asset protocol — plain GETs (posters) still work everywhere.
// The HTTP server stays running; it is the fallback, not the primary.
// Shell-only (#458 class): the blobfile scheme exists only inside the
// Tauri WebView. In the browser PWA the probe is a guaranteed-failing
// http:// element on an https:// page — a mixed-content console warning
// per boot — so it is skipped there and resolution falls through to the
// PWA's own pipeline.
if (tauriInvoke()) {
  try {
    const probe = new Image();
    probe.onload = () => { window.veltaBlobfileOk = true; };
    probe.onerror = () => {};
    probe.src = `${blobfileBase()}/__velta-probe`;
  } catch {}
}

// opts.thumb: ask the blobfile server for a downscaled JPEG (?w=720) —
// chat bubbles decode at bubble size instead of full camera resolution.
// The shell ignores the param for non-static formats (animated gif/webp) and
// small sources; every other backend (media server, asset protocol) never
// sees it because only the blobfile branch carries it — those serve the
// original and everything still renders.
export function fileUrl(path, opts = {}) {
  if (!path) return "";
  try {
    const resolved = resolveUnderAccounts(path);
    if (window.veltaBlobfileOk) {
      const q = opts.thumb ? "?w=720" : "";
      const url = `${blobfileBase()}/${encodeURIComponent(resolved)}${q}`;
      debugLog(`fileUrl path=${path} url=${url} (blobfile)`);
      return url;
    }
    const base = window.veltaMediaBase;
    if (base) {
      const q = opts.thumb ? "?w=720" : "";
      const url = `${base}/${encodeURIComponent(resolved)}${q}`;
      debugLog(`fileUrl path=${path} url=${redactMediaUrl(url)} (media server)`);
      return url;
    }
    const tauri = window.__TAURI__;
    if (tauri?.core?.convertFileSrc) {
      const url = tauri.core.convertFileSrc(resolved);
      debugLog(`fileUrl path=${path} resolved=${resolved} url=${url}`);
      return url;
    }
    // Wasm keeps blobs in the core memfs. A raw /accounts/... src is fetched
    // from the site root and 404s. The service worker answers /blob instead.
    if (wasmBlobs()) {
      const href = wasmBlobHref(resolved, document.baseURI);
      if (href) {
        debugLog(`fileUrl path=${path} url=${href} (wasm blob)`);
        return href;
      }
    }
  } catch (e) { rustLog(`fileUrl error: ${e}`); }
  return path;
}

// The media server's per-launch token is the only thing keeping other local
// processes out of the account files: keep it out of logs that users share.
export function redactMediaUrl(url) {
  return String(url ?? "").replace(/(http:\/\/127\.0\.0\.1:\d+\/)[0-9a-f]{16,}(?=\/|$)/gi, "$1<token>");
}

function wasmBlobs() {
  try {
    if (window.VELTA_PWA?.wasmCore) return true;
    return localStorage.getItem("velta-wasm") === "1";
  } catch { return false; }
}

// Only account blobs. Anything else stays a plain path.
export function wasmBlobHref(resolved, base) {
  if (!resolved || !resolved.startsWith("/accounts/") || resolved.includes("..")) return "";
  try {
    return new URL("blob?p=" + encodeURIComponent(resolved), base).href;
  } catch { return ""; }
}

let readWasmBlob = null;
export function setWasmBlobReader(fn) { readWasmBlob = fn; }

if (typeof navigator !== "undefined" && navigator.serviceWorker) {
  navigator.serviceWorker.addEventListener("message", async (e) => {
    if (e.data?.type !== "velta-blob") return;
    const port = e.ports?.[0];
    if (!port) return;
    try {
      if (!readWasmBlob) throw new Error("blob reader not ready");
      let bytes = await readWasmBlob(e.data.path);
      if (!bytes) throw new Error("empty blob");
      if (!(bytes instanceof Uint8Array)) bytes = new Uint8Array(bytes);
      port.postMessage({ bytes });
    } catch (err) {
      port.postMessage({ error: String(err?.message || err) });
    }
  });
}

// Legacy chain for per-element recovery: when a blobfile media request
// fails (WebView2 media elements, probe race), <video>/<audio>/<img> swap
// to this once before showing a failure placeholder.
export function mediaFallbackUrl(path) {
  if (!path) return "";
  const resolved = resolveUnderAccounts(path);
  const base = window.veltaMediaBase;
  if (base) return `${base}/${encodeURIComponent(resolved)}`;
  const tauri = window.__TAURI__;
  if (tauri?.core?.convertFileSrc) return tauri.core.convertFileSrc(resolved);
  if (wasmBlobs()) {
    const href = wasmBlobHref(resolved, document.baseURI);
    if (href) return href;
  }
  return path;
}

// The legacy-chain URL for a URL fileUrl() produced: `blobfile` answers 413
// to an un-ranged GET of a file over 32 MiB (it would buffer it whole), and an
// <img> or a document open cannot ask for a Range, so consumers without a
// path at hand swap to the streaming media server through this. "" when
// there is nothing different to try.
export function mediaFallbackForUrl(url) {
  try {
    const prefix = `${blobfileBase()}/`;
    if (typeof url !== "string" || !url.startsWith(prefix)) return "";
    const enc = url.slice(prefix.length).split("?")[0];
    const fb = mediaFallbackUrl(decodeURIComponent(enc));
    return fb && fb !== url ? fb : "";
  } catch { return ""; }
}
