// B5: DB_LOCK_STATUS publication and velta-db-locked emit happen only AFTER
// the sidecar spawn, and unlock commands await full boot completion (after
// lock publication, before Respawn) so a fast PIN/Hello entry cannot race the
// boot keyless spawn or receive a stale velta-db-locked afterwards.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const lib = readFileSync(new URL("../velta-app/src-tauri/src/lib.rs", import.meta.url), "utf8");

const body = (src, head) => {
  const from = src.indexOf(head);
  assert.ok(from >= 0, head);
  return src.slice(from, src.indexOf("\n}\n", from));
};

test("boot thread publishes DB_LOCK_STATUS after spawn_sidecar, right before velta-db-locked", () => {
  const boot = lib.slice(lib.indexOf("let mut lock_event: Option<serde_json::Value> = None;"), lib.indexOf("p2p::spawn_startup(app_handle.clone()"));
  const spawn = boot.indexOf("sidecar::spawn_sidecar(&app_handle, db_key, true);");
  const publish = boot.indexOf("*DB_LOCK_STATUS.lock().unwrap() = Some(status.clone());");
  const emit = boot.indexOf('app_handle.emit("velta-db-locked", status)');
  assert.ok(spawn > 0 && publish > spawn && emit > publish, "spawn -> DB_LOCK_STATUS -> emit");
  assert.ok(boot.indexOf("*DB_LOCK_STATUS") === publish, "no earlier DB_LOCK_STATUS write");
});

test("lock_now publishes DB_LOCK_STATUS after keyless spawn_sidecar, before emit", () => {
  const lock = body(lib, "async fn lock_now(app: tauri::AppHandle)");
  const spawn = lock.indexOf("sidecar::spawn_sidecar(&app, None, false);");
  const publish = lock.indexOf("*DB_LOCK_STATUS.lock().unwrap() = Some(status.clone());");
  const emit = lock.indexOf('app.emit("velta-db-locked", status)');
  assert.ok(spawn > 0 && publish > spawn && emit > publish, "spawn -> DB_LOCK_STATUS -> emit");
});

test("unlock_with_pin and unlock_with_hello await desktop boot done before key derivation and respawn", () => {
  const pin = body(lib, "async fn unlock_with_pin(app: tauri::AppHandle");
  const nonAndroid = pin.slice(pin.indexOf("#[cfg(not(target_os = \"android\"))]"));
  assert.ok(nonAndroid.indexOf("wait_desktop_boot_done().await;") > 0, "pin unlock awaits boot done");
  assert.ok(nonAndroid.indexOf("wait_desktop_boot_done().await;") < nonAndroid.indexOf("db_key::pin_unlock"), "awaits before pin_unlock");
  assert.ok(nonAndroid.indexOf("wait_desktop_boot_done().await;") < nonAndroid.indexOf("spawn_sidecar"), "awaits before spawn_sidecar");

  const hello = body(lib, "async fn unlock_with_hello(app: tauri::AppHandle");
  const win = hello.slice(hello.indexOf("#[cfg(windows)]"));
  assert.ok(win.indexOf("wait_desktop_boot_done().await;") > 0 && win.indexOf("wait_desktop_boot_done().await;") < win.indexOf("db_key::hello_unlock"), "hello unlock awaits boot done first");
});

test("BootGuard marks desktop_boot_done after boot exit and helper uses send_replace", () => {
  const guardDrop = body(lib, "impl Drop for BootGuard");
  assert.ok(guardDrop.includes("mark_desktop_boot_done();"));
  const mark = body(lib, "fn mark_desktop_boot_done()");
  assert.ok(mark.includes("send_replace(true)"));
  assert.ok(!mark.includes(".send("));
  // Unlock waits on desktop_boot_done (published after lock status), not only
  // RpcState DesktopBoot::Ready (set inside spawn_sidecar before status write).
  const wait = body(lib, "async fn wait_desktop_boot_done()");
  assert.ok(wait.includes("desktop_boot_done_tx().subscribe()"));
});
