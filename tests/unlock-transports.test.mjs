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

test("boot_transports uses the app handle and boots proxy, then WebSocket", () => {
  const boots = body(sidecar, "async fn boot_transports(app: &tauri::AppHandle)");
  const host = boots.indexOf("Host::from_app(app)");
  const proxy = boots.indexOf("crate::proxy::boot_now(&host)");
  const ws = boots.indexOf("crate::ws_transport::boot_now(&host)");
  assert.ok(host > 0 && proxy > host && ws > proxy);
  assert.match(boots, /timeout\(TRANSPORT_BOOT_TIMEOUT, boots\)/);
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
