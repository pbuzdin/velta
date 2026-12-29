import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const rs = (p) => readFileSync(new URL(`../velta-app/src-tauri/src/${p}`, import.meta.url), "utf8");
const seal = rs("store_seal.rs");

test("store_seal::set_app_locked also drives velta_xfer session lock flag", () => {
  const from = seal.indexOf("pub fn set_app_locked(locked: bool)");
  assert.ok(from >= 0);
  const body = seal.slice(from, seal.indexOf("\n}\n", from));
  assert.match(body, /APP_LOCKED\.store\(locked, Ordering::SeqCst\)/);
  assert.match(body, /velta_xfer::set_app_locked\(locked\);/);
});
