// A locked desktop boot (PIN / Windows Hello) reads the sealed proxy and
// WebSocket transport lists as empty, so the unlock applies them again. That
// boot needs the real app handle: a Host without one has no data dir and no
// sidecar, which leaves the WebSocket transport stopped and the proxy keeper
// idle for the rest of the session.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const rs = (p) => readFileSync(new URL(`../velta-app/src-tauri/src/${p}`, import.meta.url), "utf8");
const lib = rs("lib.rs");
const sidecar = rs("sidecar.rs");

const body = (src, head) => {
  const from = src.indexOf(head);
  assert.ok(from >= 0, head);
  return src.slice(from, src.indexOf("\n}\n", from));
};

test("boot_transports uses the app handle and boots WebSocket first, then one proxy pass", () => {
  const boots = body(sidecar, "async fn boot_transports(app: &tauri::AppHandle)");
  const host = boots.indexOf("Host::from_app(app)");
  const ws = boots.indexOf("crate::ws_transport::boot_now(&host)");
  const proxy = boots.indexOf("crate::proxy::boot_now(&host)");
  assert.ok(host > 0 && ws > host && proxy > ws, "WS listener before proxy pass");
  assert.equal(
    proxy,
    boots.lastIndexOf("crate::proxy::boot_now(&host)"),
    "one proxy pass after WS boot, no pre-WS pass and no second Windows pass",
  );
  assert.match(boots, /timeout\(TRANSPORT_BOOT_TIMEOUT, boots\)/);
});

test("proxy keeper serializes passes and never clears a saved active transport's velta-ws URL", () => {
  const proxyRs = rs("proxy.rs");
  const apply = body(proxyRs, "pub(super) async fn apply_proxy()");
  const lock = apply.indexOf("APPLY.lock().await");
  assert.ok(lock >= 0 && lock < apply.indexOf("platform::account_ids().await"), "APPLY lock taken first");
  assert.match(
    apply,
    /None if ours => \{[\s\S]*!detached && keep_unbooted_ws\(&cur, ws_saved_active\)[\s\S]*set_config\(id, "proxy_url", None\)/,
  );
  assert.match(
    proxyRs,
    /fn keep_unbooted_ws\(cur: &str, ws_saved_active: bool\) -> bool \{\s*cur\.starts_with\(crate::ws_transport::OURS\) && ws_saved_active\s*\}/,
  );
  assert.match(rs("ws_transport.rs"), /pub fn saved_active\(app: &crate::Host\) -> bool \{\s*store::active_id\(&app::load\(app\)\)\.is_some\(\)\s*\}/);
});

test("Android core boot boots the WS transport before starting the proxy keeper", () => {
  const ensure = lib.slice(lib.indexOf("fn ensure_android_core"), lib.indexOf("async fn android_core_tx"));
  const ws = ensure.indexOf("ws_transport::boot_now(&Host::current()).await");
  const proxy = ensure.indexOf("proxy::boot(&Host::current())");
  const reapply = ensure.indexOf("proxy::reapply_proxy().await");
  assert.ok(ws > 0 && proxy > ws && reapply > proxy, "ws boot_now -> proxy boot -> awaited reapply");
});

for (const cmd of ["unlock_with_pin", "unlock_with_hello"]) {
  test(`${cmd} applies the transports after the key, before the page reloads`, () => {
    const fn = body(lib, `async fn ${cmd}(`);
    const unlocked = fn.indexOf("store_seal::set_app_locked(false)");
    const boots = fn.indexOf("sidecar::boot_transports(&app).await");
    const event = fn.indexOf('emit("velta-db-unlocked"');
    assert.ok(unlocked > 0 && boots > unlocked && event > boots);
  });
}

test("Host::current, which has no app on the desktops, is Android only", () => {
  assert.match(lib, /#\[cfg\(target_os = "android"\)\]\n    pub fn current\(\) -> Self/);
});
