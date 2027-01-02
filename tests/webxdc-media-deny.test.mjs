// Phase 0 of docs/research/archive/webxdc-group-calls.md: webxdc apps never get the
// mic, camera, screen or location on any shell. Browser-level proof (fake
// devices, auto-granting UI) lives in scripts/e2e-webxdc-media-deny.mjs and
// scripts/e2e-webxdc-pwa.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const DENIED = ["camera=()", "microphone=()", "display-capture=()", "geolocation=()"];

test("Tauri webxdc responses carry a deny-all Permissions-Policy", () => {
  const rs = src("velta-app/src-tauri/src/webxdc_serve.rs");
  const pp = rs.match(/WEBXDC_PERMISSIONS_POLICY: &str = "([^;]*?)";/s)[1];
  for (const d of DENIED) assert.ok(pp.includes(d), d);
  assert.match(rs, /\.header\("Permissions-Policy", WEBXDC_PERMISSIONS_POLICY\)/);
});

test("PWA loader document carries the same Permissions-Policy", () => {
  const ctx = { URL, Response, Promise, JSON }; ctx.globalThis = ctx; vm.createContext(ctx);
  vm.runInContext(src("app/webxdc-host/sw-route.js"), ctx);
  const pp = ctx.veltaWebxdcSw.WEBXDC_PERMISSIONS_POLICY;
  for (const d of DENIED) assert.ok(pp.includes(d), d);
  assert.match(src("app/webxdc-host/sw-route.js"), /"Permissions-Policy": WEBXDC_PERMISSIONS_POLICY/);
});

test("iframe allow list denies capture and location", () => {
  const m = src("app/js/webxdc-manager.js");
  const allow = m.match(/WEBXDC_FRAME_ALLOW =\s*"([^"]+)"/)[1];
  for (const f of ["microphone 'none'", "camera 'none'", "display-capture 'none'", "geolocation 'none'"]) assert.ok(allow.includes(f), f);
  assert.match(m, /setAttribute\("allow", WEBXDC_FRAME_ALLOW\)/);
});

test("shim makes getUserMedia/getDisplayMedia reject with NotAllowedError", async () => {
  class DOMException extends Error { constructor(m, n) { super(m); this.name = n; } }
  const navigator = { mediaDevices: { getUserMedia: async () => "STREAM", getDisplayMedia: async () => "STREAM" } };
  const win = { navigator, addEventListener() {}, parent: { postMessage() {} }, location: { search: "" }, document: { addEventListener() {}, readyState: "complete" } };
  const ctx = vm.createContext({ window: win, navigator, DOMException, Promise, Object, Map, JSON, Error, console, setTimeout, clearTimeout, self: win, parent: win.parent, location: win.location, document: win.document, addEventListener() {} });
  try { vm.runInContext(src("velta-app/src-tauri/src/webxdc-shim.js"), ctx); } catch { /* later shim parts need more DOM; the guard runs first */ }
  for (const k of ["getUserMedia", "getDisplayMedia"]) {
    await assert.rejects(navigator.mediaDevices[k]({ audio: true }), (e) => e.name === "NotAllowedError", k);
    assert.throws(() => { navigator.mediaDevices[k] = async () => "STREAM"; }, TypeError); // non-writable
    await assert.rejects(navigator.mediaDevices[k]({ audio: true }), (e) => e.name === "NotAllowedError", `${k} not overridable`);
  }
});

test("Android: capture requests are denied unless they come from the Velta UI origin", () => {
  const kt = src("velta-app/src-tauri/gen/android/app/src/main/java/org/velta/VeltaWebChromeClient.kt");
  assert.match(kt, /if \(!WebPermissionPolicy\.mayCapture\(request\.origin\?\.toString\(\)\)\) \{\s*request\.deny\(\)\s*return/);
  assert.match(kt, /APP_HOSTS = setOf\("tauri\.localhost"\)/);
  assert.ok(!/APP_HOSTS[^\n]*webxdc/.test(kt), "webxdc host never allowed");
  assert.match(kt, /origin == "null"\) return false/);
  // Mirror of mayCapture for the origins Android reports.
  const may = (o) => { if (!o || o === "null") return false; try { const u = new URL(o); return ["http:", "https:", "tauri:"].includes(u.protocol) && u.hostname === "tauri.localhost"; } catch { return false; } };
  assert.equal(may("http://tauri.localhost"), true);
  for (const o of ["http://webxdc.localhost", "https://webxdc.localhost", "webxdc://localhost", "null", "", "https://evil.example", "http://tauri.localhost.evil.example"]) assert.equal(may(o), false, o);
});


test("Tauri local webxdc caps entries at 32 MiB, clears decrypted cache and delegates min_api to core", () => {
  const arch = src("velta-app/src-tauri/src/webxdc_archive.rs");
  const serve = src("velta-app/src-tauri/src/webxdc_serve.rs");
  const lib = src("velta-app/src-tauri/src/lib.rs");
  assert.ok(arch.includes("MAX_ENTRY_BYTES: u64 = 32 * 1024 * 1024"), "entry cap 32 MiB");
  assert.ok(!arch.includes("Vec::with_capacity(size as usize)"), "never preallocates from untrusted size");
  assert.ok(!serve.includes("manifest_min_api"), "naive manifest_min_api parser removed");
  assert.ok(serve.includes("fn warm_archive(account: u32, msg: u32)"), "warm cache helper present");
  const localFn = serve.slice(serve.indexOf("async fn local_webxdc_blob("), serve.indexOf("// ---------- #1012: app browser"));
  const warmIdx = localFn.indexOf("warm_archive(account, msg)");
  const rpcIdx = localFn.indexOf('"get_message"');
  assert.ok(warmIdx > 0 && rpcIdx > warmIdx, "warm cache checked before get_message RPC");
  assert.match(localFn, /if local_uses_core_fallback\(&name\) \{\s*return LocalBlob::Fallback;\s*\}/, "fallback route runs before warm cache and RPC");
  assert.match(serve, /fn local_uses_core_fallback\(name: &str\) -> bool \{\s*matches!\(name, "index\.html" \| "icon\.png" \| "icon\.jpg"\)\s*\}/, "index.html and icons use core fallback");
  assert.ok(lib.slice(lib.indexOf("async fn lock_now("), lib.indexOf("async fn lock_now(") + 2500).includes("webxdc_serve::clear_archive_cache()"), "lock_now clears archive cache");
  const endFn = lib.slice(lib.indexOf("fn webxdc_end("), lib.indexOf("fn webxdc_end(") + 300);
  assert.ok(endFn.includes("clear_archive_cache()"), "webxdc_end clears archive cache");
});
