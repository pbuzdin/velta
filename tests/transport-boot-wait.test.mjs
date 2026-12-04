// createCore must wait for the desktop shell's boot (wait_for_boot) before
// its handshake timers start, and must never fall into the demo core while
// the boot is still running.
import test from "node:test";
import assert from "node:assert/strict";

globalThis.window = globalThis.window || globalThis;
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
globalThis.addEventListener = globalThis.addEventListener || (() => {});
globalThis.dispatchEvent = globalThis.dispatchEvent || (() => true);
globalThis.CustomEvent = globalThis.CustomEvent || class { constructor(t, o) { this.type = t; this.detail = o?.detail; } };
globalThis.location = { search: "" };

test("createCore waits for wait_for_boot before the handshake", async () => {
  const { createCore } = await import("../app/js/transport.js");
  const calls = [];
  let releaseBoot;
  const boot = new Promise((r) => { releaseBoot = r; });
  window.__TAURI__ = {
    core: {
      invoke: (cmd) => {
        calls.push(cmd);
        if (cmd === "wait_for_boot") return boot;
        return Promise.reject(new Error("core not answering in this test"));
      },
    },
    event: { listen: async () => () => {} },
  };
  const p = createCore();
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(calls.includes("wait_for_boot"), "asked the shell to wait");
  assert.ok(!calls.includes("rpc"), "no handshake while the boot runs");
  releaseBoot();
  const core = await p; // handshake fails fast here, so it ends in the demo core
  assert.ok(calls.includes("rpc"), "handshake starts after the boot");
  assert.equal(core.backend?.kind, "mock");
  delete window.__TAURI__;
});
