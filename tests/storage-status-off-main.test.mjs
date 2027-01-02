import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const libRs = readFileSync(new URL("../velta-app/src-tauri/src/lib.rs", import.meta.url), "utf8");
const dbk = readFileSync(new URL("../velta-app/src-tauri/src/db_key.rs", import.meta.url), "utf8");

function fnBody(src, signature) {
  const start = src.indexOf(signature);
  assert.notEqual(start, -1, `missing ${signature}`);
  const end = src.indexOf("\n}\n", start);
  assert.notEqual(end, -1, `unterminated ${signature}`);
  return src.slice(start, end + 3);
}

test("get_storage_status is an async Tauri command running filesystem/SQLCipher work via spawn_blocking", () => {
  const cmd = fnBody(libRs, "async fn get_storage_status(");
  assert.ok(cmd.includes("tauri::async_runtime::spawn_blocking(move || storage_status_blocking(app))"));
  const helper = fnBody(libRs, "fn storage_status_blocking(");
  assert.ok(helper.includes("db_key::storage_status_json(&dir)"));
  assert.ok(!helper.includes("db_key::storage_mode("), "no separate storage_mode scan");
  assert.ok(!helper.includes("db_key::has_encrypted_profiles("), "no second profile scan in command path");
  assert.ok(libRs.includes("get_storage_status,"), "command stays registered in generate_handler");
});

test("storage_summary scans encrypted profiles once and feeds the result to resolve_storage_mode", () => {
  const bodies = [];
  let pos = 0;
  while (true) {
    const i = dbk.indexOf("pub fn storage_summary(", pos);
    if (i === -1) break;
    const end = dbk.indexOf("\n}\n", i);
    bodies.push(dbk.slice(i, end + 3));
    pos = end + 3;
  }
  assert.equal(bodies.length, 2, "desktop and Android storage_summary variants");
  for (const b of bodies) {
    const calls = b.match(/has_encrypted(?:_any)?\(data_dir\)/g) || [];
    assert.equal(calls.length, 1, "exactly one encrypted-profile scan in summary");
    assert.match(b, /resolve_storage_mode\(\s*data_dir,\s*has_encrypted,/);
  }
});

test("status cache is per-root, never held across scans, and cleared on wrap/legacy mutations", () => {
  const helper = fnBody(dbk, "fn cached_storage_status(");
  assert.match(helper, /cache\.lock\(\)/);
  assert.ok(helper.includes("Never hold the mutex across SQLCipher opens"));
  assert.ok(helper.includes("data_dir.to_path_buf()"), "keyed by root path");

  assert.equal((fnBody(dbk, "pub fn pin_clear(").match(/invalidate_storage_status_cache\(\);/g) || []).length, 2);
  assert.equal((fnBody(dbk, "pub fn hello_clear(").match(/invalidate_storage_status_cache\(\);/g) || []).length, 2);
  for (const sig of ["pub fn pin_set(", "pub fn hello_set(", "pub fn delete_legacy_encrypted("]) {
    assert.ok(fnBody(dbk, sig).includes("invalidate_storage_status_cache();"), `invalidates in ${sig}`);
  }

  const statusFn = fnBody(dbk, "pub fn storage_status_json(");
  assert.ok(statusFn.includes("cached_storage_status(&STORAGE_STATUS_CACHE, data_dir"));
  for (const key of ['"mode"', '"has_encrypted"', '"legacy"', '"can_convert": false']) {
    assert.ok(dbk.includes(key), `status JSON keeps ${key}`);
  }
});
