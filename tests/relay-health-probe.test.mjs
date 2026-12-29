import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { normalizeRelayProbe } from "../app/js/relay-probe.js";

const appSource = readFileSync(new URL("../app/js/app.js", import.meta.url), "utf8");

// Evaluate the production relaySegmentDisplayState from app.js in isolation.
function loadDisplayState() {
  const start = appSource.indexOf("const RELAY_OFFLINE_AFTER_MS");
  const end = appSource.indexOf("// The core exposes per-transport status", start);
  assert.ok(start !== -1 && end > start, "display state markers present");
  return new Function("Date", `${appSource.slice(start, end)}\nreturn relaySegmentDisplayState;`)(Date);
}

test("normalizeRelayProbe handles legacy booleans and structured shell results", () => {
  assert.deepEqual(normalizeRelayProbe(true), { ok: true, health: null, updatedAt: null });
  assert.deepEqual(normalizeRelayProbe(false), { ok: false, health: null, updatedAt: null });
  assert.deepEqual(
    normalizeRelayProbe({ reachable: true, health: "ok", updated_at: 1766930400 }),
    { ok: true, health: "ok", updatedAt: 1766930400 },
  );
  assert.deepEqual(
    normalizeRelayProbe({ reachable: true, health: "degraded", updated_at: 1766930400 }),
    { ok: true, health: "degraded", updatedAt: 1766930400 },
  );
  // Shell probe result health is already staleness-adjusted shell-side: JS must
  // not re-check updated_at against the client clock.
  const source = readFileSync(new URL("../app/js/relay-probe.js", import.meta.url), "utf8");
  assert.doesNotMatch(source, /Date\.now\(\)/);
});

test("normalizeRelayProbe rejects unknown health strings and hides health when unreachable", () => {
  assert.deepEqual(
    normalizeRelayProbe({ reachable: true, health: "bogus", updated_at: 123 }),
    { ok: true, health: null, updatedAt: 123 },
  );
  assert.deepEqual(
    normalizeRelayProbe({ reachable: false, health: "ok", updated_at: 123 }),
    { ok: false, health: null, updatedAt: null },
  );
  assert.deepEqual(normalizeRelayProbe(null), { ok: false, health: null, updatedAt: null });
  assert.deepEqual(normalizeRelayProbe(undefined), { ok: false, health: null, updatedAt: null });
});

test("relaySegmentDisplayState surfaces degraded without masking offline/unreachable/down", () => {
  const display = loadDisplayState();
  const now = Date.now();
  assert.equal(display("ok", { ok: true, health: "degraded", ts: now }), "degraded");
  assert.equal(display("ok", { ok: true, health: "ok", ts: now }), "ok");
  assert.equal(display("connecting", { ok: true, health: "degraded", ts: now }), "connecting");
  assert.equal(display("down", { ok: true, health: "degraded", ts: now }), "down");
  assert.equal(display("ok", { ok: false, health: "degraded", ts: now }), "unreachable");
  assert.equal(display("ok", { ok: false, ts: now - 11 * 60 * 1000, failedSince: now - 11 * 60 * 1000 }), "offline");
});

test("app.js no longer carries self-canary hooks", () => {
  assert.doesNotMatch(appSource, /relayCanary|mdns_enabled.*String\(mdns\)|relay-canary\.js/);
});
