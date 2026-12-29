// D2 shell wiring: lock_now must mark XferState locked BEFORE closing (and
// before the key is dropped in spawn_sidecar), and both desktop unlock paths
// must clear the lock and restart Dash with the restored key. Behavioral
// XferState lock/refusal tests live in packages/velta-xfer/src/lib.rs tests.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const rs = (p) => readFileSync(new URL(`../velta-app/src-tauri/src/${p}`, import.meta.url), "utf8");
const lib = rs("lib.rs");
const xfer = rs("xfer.rs");

const body = (src, head) => {
  const from = src.indexOf(head);
  assert.ok(from >= 0, head);
  return src.slice(from, src.indexOf("\n}\n", from));
};

test("lock_now sets XferState locked before closing and before keyless respawn", () => {
  const lock = body(lib, "async fn lock_now(app: tauri::AppHandle)");
  const setLocked = lock.indexOf("state.set_locked(true);");
  const close = lock.indexOf("state.close().await;");
  const spawn = lock.indexOf("sidecar::spawn_sidecar(&app, None, false)");
  assert.ok(setLocked > 0 && close > setLocked && spawn > close, "set_locked -> close -> keyless spawn_sidecar");
});

test("unlock_with_pin and unlock_with_hello restart Dash after key is set, before velta-db-unlocked", () => {
  for (const cmd of ["unlock_with_pin", "unlock_with_hello"]) {
    const fn = body(lib, `async fn ${cmd}(`);
    const spawn = fn.lastIndexOf("sidecar::spawn_sidecar(&app, Some(raw), false);");
    const unlockDash = fn.lastIndexOf("xfer::app_unlocked(&app);");
    const emit = fn.lastIndexOf('emit("velta-db-unlocked"');
    assert.ok(spawn > 0 && unlockDash > spawn && emit > unlockDash, `${cmd}: spawn_sidecar -> xfer::app_unlocked -> emit`);
  }
});

test("xfer::app_unlocked clears locked flag synchronously before spawning restart", () => {
  const helper = body(xfer, "pub fn app_unlocked(app: &tauri::AppHandle)");
  assert.ok(helper.includes("state.set_locked(false);"), "clears lock flag");
  assert.ok(helper.indexOf("state.set_locked(false);") < helper.indexOf("tauri::async_runtime::spawn"), "flag cleared before spawn");
  assert.ok(helper.includes("state.ensure_at(None, dir).await"), "rebinds endpoint after unlock");
});

const methodBody = (src, head) => {
  const from = src.indexOf(head);
  assert.ok(from >= 0, head);
  return src.slice(from, src.indexOf("\n    }\n", from));
};

test("velta-xfer XferState guards starts under lock and sealed files without key", () => {
  const vx = readFileSync(new URL("../packages/velta-xfer/src/lib.rs", import.meta.url), "utf8");
  const ensure = methodBody(vx, "pub async fn ensure_at(");
  assert.ok(ensure.indexOf("if self.is_locked()") < ensure.indexOf("self.inner.lock().await"), "locked check before inner lock");
  assert.ok(ensure.lastIndexOf("if self.is_locked()") < ensure.indexOf("load_or_create_key"), "locked recheck under inner lock before key load");
  const runningOrStart = methodBody(vx, "pub async fn running_or_start(");
  assert.ok(runningOrStart.includes("if self.is_locked()"), "running_or_start (xfer_status sweep) refuses while locked");
});
