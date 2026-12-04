// createCore must wait for the desktop shell's boot (wait_for_boot) before
// its handshake timers start, so a slow boot cannot end in the demo core.
// Source pin: a behavioral run leaves the demo core's timers alive.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const src = readFileSync(new URL("../app/js/transport.js", import.meta.url), "utf8");
const lib = readFileSync(new URL("../velta-app/src-tauri/src/lib.rs", import.meta.url), "utf8");

test("createCore awaits wait_for_boot before the deadline and the handshake", () => {
  const wait = src.indexOf('shellInvoke("wait_for_boot")');
  const deadline = src.indexOf("const deadline = Date.now()");
  const init = src.indexOf("await core.init()");
  assert.ok(wait > 0 && deadline > wait && init > deadline, "wait, then deadline, then init");
});

test("the shell registers the wait_for_boot command", () => {
  assert.match(lib, /async fn wait_for_boot\(state: State<'_, RpcState>\)/);
  assert.match(lib, /generate_handler!\[js_log, rpc, wait_for_boot,/);
});
