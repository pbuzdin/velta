import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";

const root = new URL("../", import.meta.url);
const read = (path) => readFileSync(new URL(path, root), "utf8");

// JSON-RPC methods the vendored core registers: every fn inside CommandApi.
function coreMethods() {
  const src = read("core/deltachat-jsonrpc/src/api.rs");
  const names = new Set();
  for (const m of src.matchAll(/\n\s+(?:pub )?(?:async )?fn (\w+)\s*\(/g)) {
    if (!m[1].startsWith("inner_")) names.add(m[1]);
  }
  return names;
}

// Archived on purpose: admin groups are disabled since core 2.71 (#177) and
// both callers are behind ADMIN_GROUPS_RPC / ADMIN_GROUPS_ENABLED = false.
const DISABLED = new Set(["create_group_with_admin"]);

function calledInJs(src) {
  const names = new Set();
  // this._call("m", …) / this._callWithTimeout(ms, "m", …) and ternaries
  // such as this._call(flag ? "a" : "b", …).
  const re = /\._call(?:WithTimeout)?\(([^;]*?)\)/gs;
  for (const m of src.matchAll(re)) {
    const args = m[1];
    const head = args.split(",").slice(0, 2).join(",");
    for (const s of head.matchAll(/"([a-z][a-z0-9_]*)"/g)) names.add(s[1]);
  }
  return names;
}

function calledInKotlin(src) {
  const names = new Set();
  for (const m of src.matchAll(/client\.call\(\s*"([a-z][a-z0-9_]*)"/g)) names.add(m[1]);
  return names;
}

// Repo-relative, "/"-separated paths (what `read` and the callers'
// `endsWith("/Name.kt")` expect). path.join would switch to "\" on Windows
// and match nothing there.
function kotlinSources(dir) {
  const out = [];
  for (const ent of readdirSync(new URL(dir, root), { withFileTypes: true })) {
    const p = dir + ent.name;
    if (ent.isDirectory()) out.push(...kotlinSources(p + "/"));
    else if (ent.name.endsWith(".kt")) out.push(p);
  }
  return out;
}

test("core 2.73.0 no longer registers the deprecated QR SVG methods", () => {
  const methods = coreMethods();
  assert.ok(methods.has("get_chat_securejoin_qr_code"));
  assert.ok(methods.has("get_backup_qr"));
  assert.ok(methods.has("create_qr_svg"));
  assert.equal(methods.has("get_chat_securejoin_qr_code_svg"), false);
  assert.equal(methods.has("get_backup_qr_svg"), false);
});

test("JSON-RPC methods called by rpc-core.js exist in the vendored core", () => {
  const methods = coreMethods();
  const called = calledInJs(read("app/js/rpc-core.js"));
  assert.ok(called.has("get_chat_securejoin_qr_code"), "invite QR uses the text method");
  assert.ok(called.has("get_backup_qr"), "backup QR uses the text method");
  assert.ok(called.size > 40, `parsed too few calls: ${called.size}`);
  const missing = [...called].filter((n) => !methods.has(n) && !DISABLED.has(n)).sort();
  assert.deepEqual(missing, [], `rpc-core.js calls methods the core does not have: ${missing.join(", ")}`);
});

test("JSON-RPC methods called by Velta KMP exist in the vendored core", () => {
  const methods = coreMethods();
  const called = new Set();
  // VeltaCore is the Delta Chat JSON-RPC client. LoopRules / DashRules call
  // the local p2p and xfer hosts, which are not core methods.
  for (const file of kotlinSources("velta-kmp/composeApp/src/commonMain/")) {
    if (!file.endsWith("/VeltaCore.kt") && !file.endsWith("/CallCore.kt")) continue;
    for (const n of calledInKotlin(read(file))) called.add(n);
  }
  assert.ok(called.has("get_chat_securejoin_qr_code"), "KMP invite QR uses the text method");
  assert.ok(called.size > 20, `parsed too few calls: ${called.size}`);
  const missing = [...called].filter((n) => !methods.has(n) && !DISABLED.has(n)).sort();
  assert.deepEqual(missing, [], `KMP calls methods the core does not have: ${missing.join(", ")}`);
});

test("removed QR SVG RPC names are not called", () => {
  const files = [
    "app/js/rpc-core.js",
    "velta-kmp/composeApp/src/commonMain/kotlin/org/velta/kmp/core/VeltaCore.kt",
  ];
  for (const file of files) {
    const src = read(file);
    assert.doesNotMatch(src, /_call\w*\(\s*"get_chat_securejoin_qr_code_svg"/);
    assert.doesNotMatch(src, /_call\w*\([^)]*"get_backup_qr_svg"/);
    assert.doesNotMatch(src, /client\.call\(\s*"get_chat_securejoin_qr_code_svg"/);
    assert.doesNotMatch(src, /client\.call\(\s*"get_backup_qr_svg"/);
  }
});
