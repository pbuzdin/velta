import test from "node:test";
import assert from "node:assert/strict";
import {
  RELAY_HEALTH_STALE_MS,
  CANARY_INTERVAL_MS,
  CANARY_STALE_AFTER_MS,
  CANARY_TIMEOUT_MS,
  parseRelayHealthPayload,
  normalizeRelayProbe,
  createRelayCanaryState,
} from "../app/js/relay-canary.js";

test("#1055 parseRelayHealthPayload: valid ok, degraded, stale, and invalid payloads", () => {
  const nowSec = 1_766_930_400;
  const nowMs = nowSec * 1000;

  assert.deepEqual(
    parseRelayHealthPayload(JSON.stringify({ v: 1, status: "ok", updated_at: nowSec - 60 }), nowMs),
    { status: "ok", updatedAt: nowSec - 60 },
  );

  assert.deepEqual(
    parseRelayHealthPayload(JSON.stringify({ v: 1, status: "degraded", updated_at: nowSec - 10 }), nowMs),
    { status: "degraded", updatedAt: nowSec - 10 },
  );

  // Stale updated_at (> 5 min) escalates ok -> degraded
  assert.deepEqual(
    parseRelayHealthPayload(
      JSON.stringify({ v: 1, status: "ok", updated_at: nowSec - (RELAY_HEALTH_STALE_MS / 1000) - 1 }),
      nowMs,
    ),
    { status: "degraded", updatedAt: nowSec - (RELAY_HEALTH_STALE_MS / 1000) - 1 },
  );

  // Non-JSON, wrong schema version, unknown status -> null (triggers third-party fallback)
  assert.equal(parseRelayHealthPayload("<html>not json</html>", nowMs), null);
  assert.equal(parseRelayHealthPayload({ v: 2, status: "ok", updated_at: nowSec }, nowMs), null);
  assert.equal(parseRelayHealthPayload({ v: 1, status: "weird", updated_at: nowSec }, nowMs), null);
  assert.equal(parseRelayHealthPayload({ v: 1, status: "ok" }, nowMs), null);
});

test("#1055 normalizeRelayProbe: handles structured and legacy boolean responses", () => {
  const nowSec = 1_766_930_400;
  const nowMs = nowSec * 1000;

  assert.deepEqual(normalizeRelayProbe(true, nowMs), { ok: true, health: null, updatedAt: null });
  assert.deepEqual(normalizeRelayProbe(false, nowMs), { ok: false, health: null, updatedAt: null });
  assert.deepEqual(
    normalizeRelayProbe({ reachable: true, health: "ok", updated_at: nowSec - 30 }, nowMs),
    { ok: true, health: "ok", updatedAt: nowSec - 30 },
  );
  assert.deepEqual(
    normalizeRelayProbe({ reachable: true, health: "ok", updated_at: nowSec - 400 }, nowMs),
    { ok: true, health: "degraded", updatedAt: nowSec - 400 },
  );
  assert.deepEqual(
    normalizeRelayProbe({ reachable: true, health: null, updated_at: null }, nowMs),
    { ok: true, health: null, updatedAt: null },
  );
});

test("#1055 self-canary: strict gating on 2+ active relays, online, syncEnabled, staleness", () => {
  const canary = createRelayCanaryState();
  const t0 = 1_000_000;
  const twoRelays = [
    { domain: "a.example.org", state: "ok" },
    { domain: "b.example.org", state: "ok" },
  ];

  // Disabled when syncEnabled=false (single-device without bcc_self — never touches Saved Messages)
  assert.equal(
    canary.pickCanaryTarget({ activeRelays: twoRelays, sendDomain: "a.example.org", now: t0, online: true, syncEnabled: false }),
    null,
  );
  // Disabled when offline
  assert.equal(
    canary.pickCanaryTarget({ activeRelays: twoRelays, sendDomain: "a.example.org", now: t0, online: false, syncEnabled: true }),
    null,
  );
  // Disabled with < 2 relays
  assert.equal(
    canary.pickCanaryTarget({ activeRelays: [twoRelays[0]], sendDomain: "a.example.org", now: t0, online: true, syncEnabled: true }),
    null,
  );

  // First observation seeds lastObservedAt = t0; not stale yet
  assert.equal(
    canary.pickCanaryTarget({ activeRelays: twoRelays, sendDomain: "a.example.org", now: t0, online: true, syncEnabled: true }),
    null,
  );

  // After staleAfterMs, picks b.example.org as target
  const tStale = t0 + CANARY_STALE_AFTER_MS + 1;
  assert.deepEqual(
    canary.pickCanaryTarget({ activeRelays: twoRelays, sendDomain: "a.example.org", now: tStale, online: true, syncEnabled: true }),
    { sourceDomain: "a.example.org", targetDomain: "b.example.org" },
  );
});

test("#1055 self-canary: flags target degraded ONLY after source SMTP succeeds and timeout elapses", () => {
  const canary = createRelayCanaryState();
  const t0 = 1_000_000;

  // Case 1: SMTP never confirmed -> abandoned without blaming B
  canary.markProbeStarted("a.example.org", "b.example.org", t0);
  assert.deepEqual(canary.evaluateTimeouts(t0 + CANARY_TIMEOUT_MS + 1), []);
  assert.equal(canary.isDegraded("b.example.org"), false);
  assert.deepEqual(canary.evaluateTimeouts(t0 + CANARY_TIMEOUT_MS * 2 + 1), []);
  assert.equal(canary.isDegraded("b.example.org"), false);
  assert.equal(canary.getPending(), null);

  // Case 2: SMTP confirmed on A, B misses delivery past timeout -> B flagged degraded
  const t1 = t0 + CANARY_INTERVAL_MS + 10_000;
  canary.markProbeStarted("a.example.org", "b.example.org", t1);
  assert.equal(canary.onSmtpSent("a.example.org", t1 + 1000), true);
  assert.deepEqual(canary.evaluateTimeouts(t1 + 1000 + CANARY_TIMEOUT_MS - 1), []);
  assert.deepEqual(canary.evaluateTimeouts(t1 + 1000 + CANARY_TIMEOUT_MS), ["b.example.org"]);
  assert.equal(canary.isDegraded("b.example.org"), true);

  // Delivery observed on B clears degraded
  assert.equal(canary.onDeliveryObserved("b.example.org", t1 + 200_000), true);
  assert.equal(canary.isDegraded("b.example.org"), false);
});

test("#1055 self-canary: account-global delivery event resolves in-flight canary cleanly", () => {
  const canary = createRelayCanaryState();
  const t0 = 5_000_000;
  canary.markProbeStarted("a.example.org", "b.example.org", t0);
  canary.onSmtpSent("a.example.org", t0 + 500);
  canary.onDeliveryObserved("", t0 + 2500);
  assert.equal(canary.getPending(), null);
  assert.equal(canary.isDegraded("b.example.org"), false);
});
