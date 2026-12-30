import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Velta #24 (#189): per-relay enable/disable — pause a relay without
// deleting it. Source-contract test in the relay-capabilities style: the
// RPC surface, the mock twin, the quilt ops, and the three exclusion
// points (send, inbox loops, background fetch) must all stay in place.

const read = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");

test("rpc-core exposes #24 RPCs; mock twin keeps demo mode honest", () => {
  const rpc = read("app/js/rpc-core.js");
  assert.match(rpc, /async setTransportEnabled\(addr, enabled\) \{/);
  assert.match(rpc, /this\._call\("set_transport_enabled", this\.accountId, addr, enabled\)/);
  assert.match(rpc, /async listTransportStates\(\) \{/);
  assert.match(rpc, /this\._call\("list_transport_states", this\.accountId\)/);
  const mock = read("app/js/mock-core.js");
  assert.match(mock, /async setTransportEnabled\(addr, enabled\) \{/);
  assert.match(mock, /async listTransportStates\(\) \{/);
  assert.match(mock, /enabled: !this\.pausedRelays\.includes\(d\)/);
});

test("Relays modal: toggle, Paused pill only on user pause, all-paused hint", () => {
  const app = read("app/js/app.js");
  assert.match(app, /data-toggle>\$\{escapeHtml\(toggleLabel\)\}/);
  assert.match(app, /pause: t\("Pause"\), resume: t\("Resume"\), wake: t\("Wake for now"\)/);
  // relay-off dimming applies ONLY to userPaused — pool cold standbys never get it (#1129).
  assert.match(app, /if \(vm\.userPaused\) row\.classList\.add\("relay-off"\)/);
  assert.match(app, /All relays are paused — the profile is offline until one is enabled\./);
  assert.match(app, /await core\.setTransportEnabled\(tr\.addr, !relayOn\)/);
  const css = read("app/css/main.css");
  assert.match(css, /\.relay-card\.relay-off \.relay-domain \{ color: var\(--text-dim\); \}/);
  assert.doesNotMatch(css, /\.relay-card\.relay-off[^{]*\{[^}]*opacity:/, "no opacity dimming on text (WCAG AA)");
});

test("core patch: paused transports ride the quilt as #24 and are excluded in all three paths", () => {
  const tool = read("tools/apply-core-patches.py");
  assert.match(tool, /id="#24 disabled-transport helpers \(transport\.rs\)"/);
  assert.match(tool, /id="#24 pinned transport ignores a paused relay \(smtp\.rs\)"/);
  assert.match(tool, /id="#24 send path excludes paused transports \(smtp\.rs\)"/);
  assert.match(tool, /id="#24 inbox loops skip paused transports \(scheduler\.rs\)"/);
  assert.match(tool, /VELTA_DISABLED_TRANSPORTS_KEY: &str = /);
  const transport = read("core/src/transport.rs");
  assert.match(transport, /pub async fn velta_set_transport_enabled\(/);
  const smtp = read("core/src/smtp.rs");
  assert.match(smtp, /paused transports never send/);
  assert.match(smtp, /a paused transport is never pinned/);
  const scheduler = read("core/src/scheduler.rs");
  assert.match(scheduler, /paused transports are not fetched/);
  assert.match(scheduler, /paused transports stay down/);
  const api = read("core/deltachat-jsonrpc/src/api.rs");
  assert.match(api, /async fn set_transport_enabled\(/);
  assert.match(api, /async fn list_transport_states\(/);
  const types = read("core/deltachat-jsonrpc/src/api/types/login_param.rs");
  assert.match(types, /pub struct VeltaTransportState \{/);
});
