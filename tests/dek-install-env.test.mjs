import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const rs = (p) => readFileSync(new URL(`../velta-app/src-tauri/src/${p}`, import.meta.url), "utf8");
const lib = rs("lib.rs");
const sidecar = rs("sidecar.rs");
const dbKey = rs("db_key.rs");

test("#202 only db_key::install_env writes VELTA_DB_KEY", () => {
  assert.match(dbKey, /pub fn install_env\(raw: &str\)/);
  assert.match(dbKey, /std::env::set_var\("VELTA_DB_KEY"/);
  assert.equal(
    (dbKey.match(/std::env::set_var\("VELTA_DB_KEY"/g) || []).length,
    1,
    "one set_var in db_key.rs"
  );
  assert.doesNotMatch(lib, /std::env::set_var\("VELTA_DB_KEY"/);
  assert.match(lib, /db_key::install_env\(&raw\)/);
  assert.equal((lib.match(/db_key::install_env\(/g) || []).length, 2, "both Android sites");
});

test("#202/#916 desktop sidecar never puts the DEK in the child env or argv", () => {
  const spawn = sidecar.slice(sidecar.indexOf("fn spawn_sidecar"), sidecar.indexOf("fn resolve_web_line"));
  assert.doesNotMatch(spawn, /cmd\.env\("VELTA_DB_KEY"/);
  assert.match(spawn, /cmd\.env_remove\("VELTA_DB_KEY"\)/);
  assert.match(spawn, /cmd\.arg\("--db-key-stdin"\)/);
  assert.match(spawn, /send_db_key\(&mut stdin, key\.as_deref\(\)\)/);
  assert.doesNotMatch(spawn, /install_env|set_var/);
});

test("#916/A3 rpc-shim hands the DEK to core in memory, never set_var", () => {
  const shim = (p) => readFileSync(new URL(`../velta-kmp/native/rpc-shim/src/${p}`, import.meta.url), "utf8");
  for (const f of ["lib.rs", "main.rs", "dash_host.rs", "loop_host.rs"]) {
    assert.doesNotMatch(shim(f), /set_var\(\s*"VELTA_DB_KEY"/, `${f} writes VELTA_DB_KEY`);
  }
  const shimLib = shim("lib.rs");
  assert.match(shimLib, /deltachat::accounts::set_velta_db_key\(core_key\)/);
  assert.match(shimLib, /std::env::remove_var\("VELTA_DB_KEY"\)/);
  for (const f of ["dash_host.rs", "loop_host.rs"]) {
    assert.doesNotMatch(shim(f), /env::var\("VELTA_DB_KEY"\)/, `${f} still reads env key`);
    assert.match(shim(f), /crate::session_db_key\(\)\?/);
  }
});

test("CLI hands DEK to core in memory (no VELTA_DB_KEY env) and key prompt defaults to No", () => {
  const cli = (p) => readFileSync(new URL(`../packages/velta-cli/${p}`, import.meta.url), "utf8");
  const cc = cli("src/core_client.rs");
  const start = cc.indexOf("fn install_core_key(");
  assert.ok(start >= 0, "install_core_key exists");
  const body = cc.slice(start, cc.indexOf("fn no_keyring_error(", start));
  assert.match(body, /deltachat::accounts::set_velta_db_key\(core_key\)/);
  assert.match(body, /remove_var\("VELTA_DB_KEY"\)/);
  assert.doesNotMatch(body, /set_var\(/);

  const tui = cli("src/tui.rs");
  assert.doesNotMatch(tui, /env::var\("VELTA_DB_KEY"\)/, "TUI never reads VELTA_DB_KEY from env");
  assert.match(tui, /session_key_hex_for_restart\(\)/);
  assert.match(tui, /cmd\.env_remove\("VELTA_DB_KEY"\)/);

  assert.match(cc, /\[y\/N\]:/);
  assert.doesNotMatch(cc, /"" \| "y" \| "yes"/, "bare Enter no longer saves keyfile");
  const readme = cli("README.md");
  assert.match(readme, /\[y\/N\]:/);
  assert.doesNotMatch(readme, /\[Y\/n\]/);
});

test("#1114 rpc-shim JNI entries never read VELTA_DB_KEY from env", () => {
  const shimLib = readFileSync(
    new URL("../velta-kmp/native/rpc-shim/src/lib.rs", import.meta.url),
    "utf8"
  );
  const prod = shimLib.slice(0, shimLib.indexOf("#[cfg(test)]"));
  assert.doesNotMatch(
    prod,
    /env::var\(\s*"VELTA_DB_KEY"/,
    "rpc-shim production code must use session_db_key(), never env::var(\"VELTA_DB_KEY\")"
  );
  for (const fnName of [
    "Java_org_velta_kmp_core_RpcShim_readBlob",
    "Java_org_velta_kmp_core_RpcShim_unsealBlobToFile",
  ]) {
    const start = prod.indexOf(fnName);
    assert.ok(start !== -1, `missing ${fnName}`);
    const body = prod.slice(start, start + 1200);
    assert.match(body, /session_db_key\(\)/, `${fnName} must use session_db_key()`);
  }
});
