import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Relay capabilities in "Relays of this profile" (VENDORISSUES #15): rendered
// as localized text chips inside each card's Details disclosure (#1129), never
// green status-like keycap dots. Sources: IMAP METADATA has_turn / iroh / push
// (with #110 diagnostic fallback), canIdle (#16), W = web/C3 endpoints (probed).

const read = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");

test("rpc-core exposes get_server_metadata; mock twin keeps demo mode honest", () => {
  const rpc = read("app/js/rpc-core.js");
  assert.match(rpc, /async getServerMetadata\(\) \{/);
  assert.match(rpc, /this\._call\("get_server_metadata", this\.accountId\)/);
  const mock = read("app/js/mock-core.js");
  assert.match(mock, /async getServerMetadata\(\) \{/);
});

test("core patch: per-transport metadata RPC rides the quilt as #15", () => {
  const tool = read("tools/apply-core-patches.py");
  assert.match(tool, /id="#15 TransportServerMetadata \+ Context::get_server_metadata \(transport\.rs\)"/);
  assert.match(tool, /id="#15 get_server_metadata \(api\.rs\)"/);
  assert.match(tool, /pub async fn get_server_metadata\(&self\) -> Result<BTreeMap<String, TransportServerMetadata>>/);
  // has_turn must require a REAL Turn server — the core fabricates fallback
  // STUN servers when metadata is missing, and those are not call support.
  assert.match(tool, /matches!\(s, UnresolvedIceServer::Turn \{ \.\. \}\)/);
});

test("modal: domain + status pill header, actions on last row, text capability chips", () => {
  const app = read("app/js/app.js");
  const css = read("app/css/main.css");
  assert.match(app, /class="relay-head"[\s\S]*?class="relay-domain"/);
  assert.match(app, /class="relay-status-pill"/);
  assert.match(app, /class="relay-actions"/);
  // At most 2 inline buttons (Set as sender + Pause/Resume) plus overflow menu.
  assert.match(app, /class="relay-act-more"[\s\S]*?class="relay-act-menu"[\s\S]*?data-remove/);
  // Capabilities come from the pure model into text chips inside Details.
  assert.match(app, /relayCapabilityItems\(meta, pushKnown\)/);
  assert.match(app, /class="relay-cap-chip"/);
  // W is probe-based, cached per domain per session, hidden until confirmed.
  assert.match(app, /data-flag-w hidden/);
  assert.match(app, /relayC3Flags\.set\(wDomain, probe\)/);
  assert.match(app, /wEl\.hidden = false/);
  // Old cores without the RPC degrade cleanly, not a crash.
  assert.match(app, /await withTimeout\(core\.getServerMetadata\?\.\(\)/);
  // Status pill text is --text on --bg-hover (AA in every theme); dot carries tone.
  assert.match(css, /\.relay-status-pill \{[^}]*background: var\(--bg-hover\);[^}]*color: var\(--text\)/);
  // Capability chips never render green status-like dots.
  assert.doesNotMatch(css, /\.relay-flag\.on::before/);
  assert.doesNotMatch(app, /relay-legend/);
  assert.match(css, /\.relay-card \{ display: flex; flex-direction: column/);
});

test("capabilities only claim what the relay advertised — no optimistic defaults in model", () => {
  const model = read("app/js/relay-card-model.js");
  assert.match(model, /export function relayCapabilityItems\(meta, pushKnown = false\)/);
  assert.doesNotMatch(model, /hasTurn \|\| true|irohRelay \|\| true|supportsPush \|\| true/);
});

test("failover hint: top banner names carrier and failed pin; pills name carrier vs default sender", () => {
  const app = read("app/js/app.js");
  // smtpVia comes from the modal's own connectivity parse, not stale state.
  assert.match(app, /statusByDomain = new Map\(parsed\.segs\.map\(s => \[s\.domain, s\]\)\)/);
  assert.match(app, /smtpVia = parsed\.smtpVia/);
  assert.match(app, /t\("Sending via \{via\} — \{failed\} failed", fo\)/);
  assert.match(app, /const failedOver = !!viaDomain && viaDomain !== pinnedDomain;/);
  assert.match(app, /sending_now: t\("Sending now"\)/);
  assert.match(app, /default_sender: t\("Default sender"\)/);
});
