import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("bindings build exports the live OpenRPC specification", () => {
  const build = read("core/deltachat-jsonrpc-bindings/build.rs");
  assert.match(build, /CommandApi::openrpc_specification/);
  assert.match(build, /Path::new\("typescript\/generated"\)/);
  assert.match(build, /typescript\.join\("openrpc\.json"\)/);
  const quilt = read("tools/apply-core-patches.py");
  assert.match(quilt, /#91 OpenRPC binding export \(deltachat-jsonrpc-bindings\/build\.rs\)/);
});
