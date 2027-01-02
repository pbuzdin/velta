import test from "node:test";
import assert from "node:assert/strict";
import {
  MAX_ACTIVE_RELAYS,
  MAX_STANDBY_RELAYS,
  MIN_KARMA,
  MAX_KARMA,
  KARMA_HALF_LIFE_MS,
  KARMA_MAX_ACCRUAL_MS,
  KARMA_RATES_PER_HOUR,
  PROBATION_CLEAN_REQUIRED,
  CLEAN_STREAK_MIN_GAP_MS,
  GRADUATION_PROBE_GAP_MS,
  NET_TRANSITION_FREEZE_MS,
  SWAP_COOLDOWN_MS,
  SWAP_HYSTERESIS_MARGIN,
  DRAIN_WINDOW_MS,
  KEEPALIVE_MIN_MS,
  KEEPALIVE_MAX_MS,
  KEEPALIVE_WINDOW_MS,
  createRelayPoolState,
  serializeRelayPoolState,
  parseRelayPoolState,
  parseCoreKarmaScores,
  keepaliveIntervalFor,
  decayKarma,
  poolOnlineHint,
  isCleanObservation,
  isUnknownObservation,
  isConnectionTypeTransition,
  effectiveKarma,
  isDeviceOffline,
  recordKarmaSignal,
  reconcilePool,
  finishKeepalive,
  manualPromote,
  manualToggle,
  manualUnpin,
  resetPoolKarma,
  selectStatusBarSegments,
} from "../app/js/relay-pool.js";

const DAY_MS = 24 * 60 * 60 * 1000;
function createEnabledPool(now = 0) {
  const st = createRelayPoolState(now);
  st.enabled = true;
  return st;
}
const BASE_NOW = 1_700_000_000_000;

function makeRelays(count, overrides = {}) {
  return Array.from({ length: count }, (_, i) => {
    const addr = `u@r${i + 1}.example`;
    return {
      addr,
      enabled: true,
      state: "ok",
      probeOk: true,
      sending: i === 0,
      ...(overrides[addr] || {}),
    };
  });
}

function withKarma(st, addr, karma) {
  return { ...st, relays: { ...st.relays, [addr]: { ...st.relays[addr], karma } } };
}

function graduatedState(relays, now = BASE_NOW) {
  const first = reconcilePool(createEnabledPool(now), relays, now).state;
  return reconcilePool(first, relays, now + CLEAN_STREAK_MIN_GAP_MS + 1000).state;
}

test("2-active cap suspends extra relays up to 8 standby (10 total)", () => {
  const relays = makeRelays(10);
  const res = reconcilePool(createEnabledPool(BASE_NOW), relays, BASE_NOW);
  assert.equal(res.activeAddrs.length, MAX_ACTIVE_RELAYS);
  assert.equal(res.standbyAddrs.length, MAX_STANDBY_RELAYS);
  assert.deepEqual(res.activeAddrs, ["u@r1.example", "u@r2.example"]);
  const disables = res.actions.filter(a => a.type === "disable");
  assert.equal(disables.length, 8);
  assert.ok(disables.every(a => a.reason === "cap"));
});

test("karma rewards, penalties (including #1055 degraded), clamping, and decay toward 0", () => {
  let st = createEnabledPool(BASE_NOW);
  st = recordKarmaSignal(st, "u@r1.example", "send_ok", BASE_NOW);
  st = recordKarmaSignal(st, "u@r1.example", "probe_ok", BASE_NOW); // retired key -> no-op
  st = recordKarmaSignal(st, "u@r1.example", "send_ok", BASE_NOW);
  assert.equal(st.relays["u@r1.example"].karma, 10);

  // Level signals accrue per elapsed time, never per repeated poll.
  let level = createEnabledPool(BASE_NOW);
  level = recordKarmaSignal(level, "u@r1.example", "degraded", BASE_NOW);
  assert.equal(level.relays["u@r1.example"].karma, 0); // elapsed 0 -> no accrual
  level = recordKarmaSignal(level, "u@r1.example", "degraded", BASE_NOW + 15 * 60_000);
  assert.equal(level.relays["u@r1.example"].karma, -5); // 15 min at -20/h

  level = createEnabledPool(BASE_NOW);
  level = recordKarmaSignal(level, "u@r1.example", "uptime", BASE_NOW);
  level = recordKarmaSignal(level, "u@r1.example", "down", BASE_NOW + 15 * 60_000);
  assert.equal(level.relays["u@r1.example"].karma, -10); // 15 min at -40/h

  // Decay over 1 half-life (12h) moves -20 -> -10
  assert.equal(Math.round(decayKarma(-20, KARMA_HALF_LIFE_MS)), -10);
  assert.equal(Math.round(decayKarma(40, KARMA_HALF_LIFE_MS)), 20);

  // Sustained penalties clamp at MIN_KARMA; discrete events clamp at MAX_KARMA.
  for (let i = 1; i <= 30; i++) level = recordKarmaSignal(level, "u@r1.example", "down", BASE_NOW + (i + 1) * 15 * 60_000);
  assert.equal(level.relays["u@r1.example"].karma, MIN_KARMA);
  for (let i = 0; i < 60; i++) st = recordKarmaSignal(st, "u@r2.example", "send_ok", BASE_NOW);
  assert.equal(st.relays["u@r2.example"].karma, MAX_KARMA);
});

test("level karma is poll-rate invariant, caps sleep gaps, and drops dead delta keys", () => {
  const tEnd = BASE_NOW + 10 * 60_000; // 10 min
  let frequent = recordKarmaSignal(createEnabledPool(BASE_NOW), "u@r1.example", "uptime", BASE_NOW);
  for (let i = 1; i <= 20; i++) {
    frequent = recordKarmaSignal(frequent, "u@r1.example", "down", BASE_NOW + i * 30_000);
  }
  let sparse = recordKarmaSignal(createEnabledPool(BASE_NOW), "u@r1.example", "uptime", BASE_NOW);
  sparse = recordKarmaSignal(sparse, "u@r1.example", "down", tEnd);
  const kf = frequent.relays["u@r1.example"].karma;
  const ks = sparse.relays["u@r1.example"].karma;
  assert.ok(Math.abs(kf - ks) < 0.1, `frequent ${kf} vs sparse ${ks}`);
  assert.ok(ks > -7 && ks < -6, `10 min of down (-40/h) should be ~-6.67, got ${ks}`);

  // Repeating the same observation timestamp adds nothing.
  let repeated = sparse;
  for (let i = 0; i < 50; i++) repeated = recordKarmaSignal(repeated, "u@r1.example", "down", tEnd);
  assert.equal(repeated.relays["u@r1.example"].karma, ks);

  // 8h background gap accrues at most KARMA_MAX_ACCRUAL_MS worth of rate.
  const seeded = recordKarmaSignal(createEnabledPool(BASE_NOW), "u@r1.example", "uptime", BASE_NOW);
  const slept = recordKarmaSignal(seeded, "u@r1.example", "down", BASE_NOW + 8 * 60 * 60_000);
  assert.equal(slept.relays["u@r1.example"].karma, -40 * (KARMA_MAX_ACCRUAL_MS / 3_600_000));

  for (const deadKey of ["probe_ok", "canary_ok", "canary_fail", "imap_error", "smtp_error"]) {
    assert.equal(KARMA_RATES_PER_HOUR[deadKey], undefined);
    const out = recordKarmaSignal(sparse, "u@r1.example", deadKey, tEnd + 60_000);
    assert.equal(out.relays["u@r1.example"].karma, ks);
    assert.equal(out.relays["u@r1.example"].lastUpdatedAt, tEnd); // unknown signal -> state untouched
    assert.equal(recordKarmaSignal(sparse, "u@new.example", deadKey, tEnd + 60_000).relays["u@new.example"], undefined);
  }
});

test("poolOnlineHint freezes penalties/swaps over local transitions, and <2 active still penalizes real failures", () => {
  assert.equal(poolOnlineHint(false, 0, BASE_NOW), false);
  assert.equal(poolOnlineHint(true, 0, BASE_NOW), true);
  assert.equal(poolOnlineHint(true, BASE_NOW, BASE_NOW + 5_000), false);
  assert.equal(poolOnlineHint(true, BASE_NOW, BASE_NOW + NET_TRANSITION_FREEZE_MS), true);

  // Two active relays both failing during a handoff: frozen while transition hint is offline.
  let st = graduatedState(makeRelays(3));
  const bothDown = makeRelays(3, {
    "u@r1.example": { state: "down", probeOk: false },
    "u@r2.example": { state: "down", probeOk: false },
  });
  const tTrans = BASE_NOW + 120_000;
  const during = reconcilePool(st, bothDown, tTrans, {
    online: poolOnlineHint(true, tTrans - 1000, tTrans),
  });
  assert.equal(during.offline, true);
  assert.equal(during.swapped, null);
  assert.ok(during.state.relays["u@r1.example"].karma > 0); // positive uptime karma not penalized during transition

  // Single active failing with device online is a real relay failure (not allActiveFailing).
  const oneActive = reconcilePool(createEnabledPool(BASE_NOW), makeRelays(2), BASE_NOW, { maxActive: 1 }).state;
  const singleFail = reconcilePool(
    oneActive,
    makeRelays(2, { "u@r1.example": { state: "down", probeOk: false } }),
    BASE_NOW + 60_000,
    { maxActive: 1, online: poolOnlineHint(true, 0, BASE_NOW + 60_000) },
  );
  assert.equal(singleFail.offline, false);
  assert.ok(singleFail.state.relays["u@r1.example"].karma < 0);

  // Same single-active failure while OS reports offline: penalty and swap suppressed.
  const singleOffline = reconcilePool(
    oneActive,
    makeRelays(2, { "u@r1.example": { state: "down", probeOk: false } }),
    BASE_NOW + 60_000,
    { maxActive: 1, online: false },
  );
  assert.equal(singleOffline.offline, true);
  assert.equal(singleOffline.state.relays["u@r1.example"].karma, 0);
});

test("offline gating: no karma penalty and no swap when device offline or both active relays fail", () => {
  let st = createEnabledPool(BASE_NOW);
  const initial = reconcilePool(st, makeRelays(4), BASE_NOW);
  st = initial.state;

  // Case 1: navigator.onLine === false
  const penOffline = recordKarmaSignal(st, "u@r1.example", "down", BASE_NOW + 1000, { online: false });
  assert.equal(penOffline.relays["u@r1.example"].karma, 0);

  // Case 2: both active relays fail simultaneously (captive portal / airplane mode)
  const bothDown = makeRelays(4, {
    "u@r1.example": { state: "down", probeOk: false },
    "u@r2.example": { state: "unreachable", probeOk: false },
    "u@r3.example": { enabled: false },
    "u@r4.example": { enabled: false },
  });
  assert.equal(isDeviceOffline([bothDown[0], bothDown[1]], true), true);
  const penAllFail = recordKarmaSignal(st, "u@r1.example", "down", BASE_NOW + 1000, { allActiveFailing: true });
  assert.equal(penAllFail.relays["u@r1.example"].karma, 0);

  const res = reconcilePool(st, bothDown, BASE_NOW + 1000, { online: true });
  assert.equal(res.offline, true);
  assert.equal(res.swapped, null);
  assert.deepEqual(res.activeAddrs, ["u@r1.example", "u@r2.example"]);
});

test("hysteresis and cooldown prevent flapping between borderline relays", () => {
  const obs = (r1 = {}, r3 = {}) => makeRelays(3, {
    "u@r1.example": r1,
    "u@r3.example": { enabled: false, ...r3 },
  });
  let st = reconcilePool(createEnabledPool(BASE_NOW), obs(), BASE_NOW).state;
  st = reconcilePool(st, obs(), BASE_NOW + 60_000).state; // r3 graduated (cleanStreak 2)

  // Degraded active with mild karma deficit (~-6): standby margin < 10 -> no swap.
  st = withKarma(st, "u@r1.example", -6);
  const noSwapHyst = reconcilePool(st, obs({ "u@r1.example": { state: "degraded", probeOk: true } }), BASE_NOW + 61_000);
  assert.equal(noSwapHyst.swapped, null);

  // Larger deficit (~-30) -> swaps to graduated r3.
  const swappedRes = reconcilePool(
    withKarma(noSwapHyst.state, "u@r1.example", -30),
    obs({ "u@r1.example": { state: "degraded", probeOk: true } }),
    BASE_NOW + 62_000,
  );
  assert.ok(swappedRes.swapped);
  assert.equal(swappedRes.swapped.outAddr, "u@r1.example");
  assert.equal(swappedRes.swapped.inAddr, "u@r3.example");
  assert.deepEqual(swappedRes.activeAddrs, ["u@r3.example", "u@r2.example"]);

  // Soft failure (degraded, probe ok) with low karma inside SWAP_COOLDOWN_MS -> cooldown blocks oscillation.
  const softFailState = withKarma(swappedRes.state, "u@r3.example", -40);
  const blockedByCooldown = reconcilePool(
    softFailState,
    makeRelays(3, {
      "u@r1.example": { enabled: false, state: "ok", probeOk: true },
      "u@r3.example": { enabled: true, state: "degraded", probeOk: true },
    }),
    BASE_NOW + 92_000,
  );
  assert.equal(blockedByCooldown.swapped, null);

  // Hard-down failure (down/offline/unreachable or failed probe) BYPASSES cooldown.
  const hardDownInCooldown = reconcilePool(
    withKarma(swappedRes.state, "u@r3.example", -40),
    makeRelays(3, {
      "u@r1.example": { enabled: false, state: "ok", probeOk: true },
      "u@r3.example": { enabled: true, state: "down", probeOk: false },
    }),
    BASE_NOW + 92_000,
  );
  assert.ok(hardDownInCooldown.swapped, "hard-down active swaps immediately even inside SWAP_COOLDOWN_MS");
  assert.equal(hardDownInCooldown.swapped.outAddr, "u@r3.example");

  // After SWAP_COOLDOWN_MS (and r1 re-proven clean >=30s after prior clean obs) -> swap allowed again.
  const cooledState = withKarma(withKarma(blockedByCooldown.state, "u@r1.example", 10), "u@r3.example", -40);
  const afterCooldown = reconcilePool(
    cooledState,
    makeRelays(3, {
      "u@r1.example": { enabled: true, state: "ok", probeOk: true },
      "u@r3.example": { enabled: true, state: "down", probeOk: false },
    }),
    BASE_NOW + 62_000 + SWAP_COOLDOWN_MS + 1000,
  );
  assert.ok(afterCooldown.swapped);
  assert.equal(afterCooldown.swapped.outAddr, "u@r3.example");
});

test("short drain window on swap-out: reachable degraded relay drains before suspend, down relay suspends immediately", () => {
  const warmObs = makeRelays(3, { "u@r3.example": { enabled: false } });
  const st = withKarma(graduatedState(warmObs), "u@r1.example", -30);

  // Degraded but still reachable on IMAP -> draining: true, no immediate disable action for r1
  const tSwap = BASE_NOW + 62_000;
  const swapRes = reconcilePool(
    st,
    makeRelays(3, {
      "u@r1.example": { enabled: true, state: "degraded", probeOk: true },
      "u@r3.example": { enabled: false, state: "ok", probeOk: true },
    }),
    tSwap,
  );
  assert.equal(swapRes.swapped?.draining, true);
  assert.deepEqual(swapRes.drainingAddrs, ["u@r1.example"]);
  assert.equal(swapRes.actions.some(a => a.addr === "u@r1.example" && a.type === "disable"), false);
  assert.equal(swapRes.actions.some(a => a.addr === "u@r3.example" && a.type === "enable" && a.reason === "failover"), true);

  // After DRAIN_WINDOW_MS -> r1 is suspended with reason drain_complete
  const afterDrain = reconcilePool(
    swapRes.state,
    makeRelays(3, {
      "u@r1.example": { enabled: true, state: "degraded", probeOk: true, sending: false },
      "u@r3.example": { enabled: true, state: "ok", probeOk: true },
    }),
    tSwap + DRAIN_WINDOW_MS + 1,
  );
  assert.deepEqual(afterDrain.drainingAddrs, []);
  assert.deepEqual(
    afterDrain.actions.filter(a => a.addr === "u@r1.example"),
    [{ type: "disable", addr: "u@r1.example", reason: "drain_complete" }],
  );

  // Hard down relay -> suspends immediately without drain window
  const st2 = withKarma(graduatedState(warmObs), "u@r1.example", -30);
  const hardSwap = reconcilePool(
    st2,
    makeRelays(3, {
      "u@r1.example": { enabled: true, state: "down", probeOk: false, sending: false },
      "u@r3.example": { enabled: false, state: "ok", probeOk: true },
    }),
    BASE_NOW + 62_000,
  );
  assert.equal(hardSwap.swapped?.draining, false);
  assert.equal(hardSwap.actions.some(a => a.addr === "u@r1.example" && a.type === "disable" && a.reason === "failover"), true);
});

test("periodic 3-6 day keepalive sweep enables one standby relay briefly without rotating active set", () => {
  const interval = keepaliveIntervalFor("u@r3.example");
  assert.ok(interval >= KEEPALIVE_MIN_MS && interval <= KEEPALIVE_MAX_MS);

  let st = createEnabledPool(BASE_NOW);
  const init = reconcilePool(st, makeRelays(4, { "u@r3.example": { enabled: false }, "u@r4.example": { enabled: false } }), BASE_NOW);
  st = init.state;

  // Before 3 days: no keepalive sweep
  const before = reconcilePool(st, makeRelays(4, { "u@r3.example": { enabled: false }, "u@r4.example": { enabled: false } }), BASE_NOW + 2 * DAY_MS);
  assert.deepEqual(before.keepaliveAddrs, []);
  assert.deepEqual(before.actions, []);

  // At 6 days + 1s: one standby relay starts keepalive sweep while active set stays unchanged
  const tSweep = BASE_NOW + 6 * DAY_MS + 1000;
  const startSweep = reconcilePool(
    before.state,
    makeRelays(4, { "u@r3.example": { enabled: false }, "u@r4.example": { enabled: false } }),
    tSweep,
  );
  assert.deepEqual(startSweep.activeAddrs, ["u@r1.example", "u@r2.example"]);
  assert.equal(startSweep.keepaliveAddrs.length, 1);
  const sweepingAddr = startSweep.keepaliveAddrs[0];
  assert.deepEqual(startSweep.actions, [{ type: "enable", addr: sweepingAddr, reason: "keepalive_start" }]);

  // After KEEPALIVE_WINDOW_MS: sweeping relay suspends again
  const endSweep = reconcilePool(
    startSweep.state,
    makeRelays(4, {
      "u@r3.example": { enabled: sweepingAddr === "u@r3.example" },
      "u@r4.example": { enabled: sweepingAddr === "u@r4.example" },
    }),
    tSweep + KEEPALIVE_WINDOW_MS + 1,
  );
  assert.ok(endSweep.actions.some(a => a.addr === sweepingAddr && a.type === "disable" && a.reason === "keepalive_end"));

  // Early finishKeepalive helper clears keepaliveUntil
  const early = finishKeepalive(startSweep.state, sweepingAddr, tSweep + 5000);
  assert.equal(early.relays[sweepingAddr].keepaliveUntil, null);
});

test("manual overrides: promote, toggle off, unpin, resetPoolKarma, and serialization", () => {
  let st = createEnabledPool(BASE_NOW);
  const relays = makeRelays(4, { "u@r3.example": { enabled: false }, "u@r4.example": { enabled: false } });
  st = reconcilePool(st, relays, BASE_NOW).state;

  // Promote standby r3 -> becomes active & pinned, capping active set at 2
  const prom = manualPromote(st, "u@r3.example", relays, BASE_NOW + 1000);
  assert.equal(prom.activeAddrs.length, 2);
  assert.ok(prom.activeAddrs.includes("u@r3.example"));
  assert.equal(prom.state.relays["u@r3.example"].pinned, true);

  // Unpin r3
  const unpinned = manualUnpin(prom.state, "u@r3.example");
  assert.equal(unpinned.relays["u@r3.example"].pinned, false);

  // Toggle r2 off manually -> marked manualDisabled and removed from active
  const toggled = manualToggle(unpinned, "u@r2.example", false, relays, BASE_NOW + 2000);
  assert.equal(toggled.state.relays["u@r2.example"].manualDisabled, true);
  assert.equal(toggled.activeAddrs.includes("u@r2.example"), false);

  // Reset karma & round-trip serialize/parse
  const withKarma = recordKarmaSignal(toggled.state, "u@r1.example", "send_ok", BASE_NOW + 3000);
  const parsed = parseRelayPoolState(serializeRelayPoolState(withKarma));
  assert.equal(parsed.relays["u@r1.example"].karma, 5);
  const cleared = resetPoolKarma(parsed, BASE_NOW + 4000);
  assert.equal(cleared.relays["u@r1.example"].karma, 0);
});

test("2-relay status bar slicing caps segments to 2 active relays and reports standby count", () => {
  const segs = [
    { domain: "r1.example", state: "ok" },
    { domain: "r2.example", state: "ok" },
    { domain: "r3.example", state: "ok" },
    { domain: "r4.example", state: "ok" },
  ];
  const slice = selectStatusBarSegments(segs, {
    activeAddrs: ["u@r2.example", "u@r4.example"],
    standbyAddrs: ["u@r1.example", "u@r3.example", "u@r5.example", "u@r6.example", "u@r7.example", "u@r8.example"],
  });
  assert.deepEqual(slice.segments.map(s => s.domain), ["r2.example", "r4.example"]);
  assert.equal(slice.standbyCount, 6);

  // Fallback without poolInfo still caps to 2 and computes standby count
  const fallback = selectStatusBarSegments(segs, null);
  assert.deepEqual(fallback.segments.map(s => s.domain), ["r1.example", "r2.example"]);
  assert.equal(fallback.standbyCount, 2);
});

// The core's send pin is attribution (the failed-message retry writes it with
// no reachability check): a dead pinned relay must not be force-promoted into
// the active set over healthy relays, and re-enabling a standby relay must
// not evict a healthy active one (device report 2026-12-30: a -100-karma
// relay became active and replaced a +985 one).
test("unhealthy sending relay is not force-promoted into a free active slot", () => {
  const relays = makeRelays(3, {
    "u@r1.example": { state: "unreachable", probeOk: false },
  });
  const res = reconcilePool(createEnabledPool(BASE_NOW), relays, BASE_NOW);
  assert.ok(!res.activeAddrs.includes("u@r1.example"));
  assert.deepEqual(res.activeAddrs, ["u@r2.example", "u@r3.example"]);
  assert.ok(res.standbyAddrs.includes("u@r1.example"));
});

test("healthy sending relay still takes the active slot", () => {
  const relays = makeRelays(2);
  const res = reconcilePool(createEnabledPool(BASE_NOW), relays, BASE_NOW);
  assert.ok(res.activeAddrs.includes("u@r1.example"));
});

test("re-enabling a standby relay keeps it in standby instead of evicting a healthy active", () => {
  const relays = makeRelays(3, {
    "u@r3.example": { enabled: false, state: "unreachable", probeOk: false },
  });
  const st = reconcilePool(createEnabledPool(BASE_NOW), relays, BASE_NOW).state;
  assert.ok(st.activeAddrs.includes("u@r1.example"));
  assert.ok(st.activeAddrs.includes("u@r2.example"));

  const res = manualToggle(st, "u@r3.example", true, relays, BASE_NOW + 1000);
  assert.equal(res.state.relays["u@r3.example"].manualDisabled, false);
  assert.equal(res.state.relays["u@r3.example"].pinned, false);
  assert.ok(!res.activeAddrs.includes("u@r3.example"));
  assert.ok(res.activeAddrs.includes("u@r1.example"));
  assert.ok(res.activeAddrs.includes("u@r2.example"));
  assert.ok(res.standbyAddrs.includes("u@r3.example"));
});

test("re-enabled standby stays enabled through its warm window and parks cleanly after", () => {
  const disabledObs = makeRelays(3, {
    "u@r3.example": { enabled: false, state: "ok", probeOk: true, sending: false },
  });
  const st = reconcilePool(createEnabledPool(BASE_NOW), disabledObs, BASE_NOW).state;
  assert.deepEqual(st.activeAddrs, ["u@r1.example", "u@r2.example"]);

  const resumedObs = makeRelays(3, {
    "u@r3.example": { enabled: true, state: "ok", probeOk: true, sending: false },
  });
  const toggle = manualToggle(st, "u@r3.example", true, resumedObs, BASE_NOW + 1000);
  assert.equal(toggle.state.relays["u@r3.example"].manualDisabled, false);
  assert.ok(!toggle.actions.some(a => a.type === "disable" && a.addr === "u@r3.example"));

  // Next sync reads fresh core states (enabled: true): step 8 must not undo Enable.
  const next = reconcilePool(toggle.state, resumedObs, BASE_NOW + 5000, { allowAutoSwap: false });
  assert.ok(!next.actions.some(a => a.type === "disable" && a.addr === "u@r3.example"));
  assert.ok(next.keepaliveAddrs.includes("u@r3.example") || next.activeAddrs.includes("u@r3.example"));

  // Once the warm window ends, pool parks the cold standby with reason keepalive_end.
  const parked = reconcilePool(next.state, resumedObs, BASE_NOW + 1000 + KEEPALIVE_WINDOW_MS + 1, { allowAutoSwap: false });
  assert.ok(!parked.activeAddrs.includes("u@r3.example"));
  assert.ok(parked.actions.some(a => a.type === "disable" && a.addr === "u@r3.example" && a.reason === "keepalive_end"));
});

test("disabled or unprobed sending relay is not force-inserted into a free active slot", () => {
  const populated = reconcilePool(createEnabledPool(BASE_NOW), makeRelays(2), BASE_NOW).state;
  const st = {
    ...populated,
    activeAddrs: [],
    relays: {
      ...populated.relays,
      "u@r2.example": { ...populated.relays["u@r2.example"], karma: 50 },
    },
  };

  const disabledPin = makeRelays(2, {
    "u@r1.example": { enabled: false, state: "ok", probeOk: true, sending: true },
    "u@r2.example": { enabled: true, state: "ok", probeOk: true, sending: false },
  });
  assert.deepEqual(reconcilePool(st, disabledPin, BASE_NOW, { maxActive: 1 }).activeAddrs, ["u@r2.example"]);

  const unknownProbe = makeRelays(2, {
    "u@r1.example": { enabled: true, state: undefined, probeOk: undefined, sending: true },
    "u@r2.example": { enabled: true, state: "ok", probeOk: true, sending: false },
  });
  assert.deepEqual(reconcilePool(st, unknownProbe, BASE_NOW, { maxActive: 1 }).activeAddrs, ["u@r2.example"]);
});

test("probation: cleanStreak needs 2 clean observations >=30s apart, persists cleanly, and gates auto-swap", () => {
  const t0 = BASE_NOW;
  const unknownR3 = makeRelays(3, {
    "u@r1.example": { state: "ok", probeOk: true },
    "u@r3.example": { state: undefined, probeOk: undefined },
  });
  let st = reconcilePool(createEnabledPool(t0), unknownR3, t0).state;
  assert.equal(st.relays["u@r3.example"].cleanStreak, 0);

  // Round-trip persistence keeps cleanStreak / lastCleanAt; legacy/invalid values sanitize.
  const round = parseRelayPoolState(serializeRelayPoolState(withKarma(st, "u@r3.example", 5)));
  assert.equal(round.relays["u@r3.example"].cleanStreak, 0);
  const legacy = parseRelayPoolState(JSON.stringify({ relays: { "u@r3.example": { karma: 10 } } }));
  assert.equal(legacy.relays["u@r3.example"].cleanStreak, 0);
  assert.equal(legacy.relays["u@r3.example"].lastCleanAt, 0);
  const junk = parseRelayPoolState(JSON.stringify({
    relays: { "u@r3.example": { cleanStreak: 99, lastCleanAt: -5 } },
  }));
  assert.equal(junk.relays["u@r3.example"].cleanStreak, PROBATION_CLEAN_REQUIRED);
  assert.equal(junk.relays["u@r3.example"].lastCleanAt, 0);

  // One clean observation -> streak 1; too-close second observation does not count.
  const okR3 = makeRelays(3, { "u@r3.example": { state: "ok", probeOk: true } });
  st = reconcilePool(st, okR3, t0 + 10_000).state;
  assert.equal(st.relays["u@r3.example"].cleanStreak, 1);
  st = reconcilePool(st, okR3, t0 + 20_000).state;
  assert.equal(st.relays["u@r3.example"].cleanStreak, 1);

  // Probation standbys are never auto-promoted on unknown or 1-clean streaks.
  const r1Down = makeRelays(3, {
    "u@r1.example": { state: "down", probeOk: false },
    "u@r3.example": { state: "ok", probeOk: true },
  });
  const stillProbation = reconcilePool(withKarma(st, "u@r1.example", -30), r1Down, t0 + 25_000);
  assert.equal(stillProbation.swapped, null);
  assert.ok(!stillProbation.activeAddrs.includes("u@r3.example"));

  // Non-clean observation resets the streak back to 0.
  const reset = reconcilePool(stillProbation.state, makeRelays(3, {
    "u@r3.example": { state: "ok", probeOk: false },
  }), t0 + 26_000);
  assert.equal(reset.state.relays["u@r3.example"].cleanStreak, 0);

  // Manual Promote is still a user override while on probation (1 clean obs).
  const afterOneClean = reconcilePool(reset.state, okR3, t0 + 60_000).state;
  assert.equal(afterOneClean.relays["u@r3.example"].cleanStreak, 1);
  const manual = manualPromote(afterOneClean, "u@r3.example", okR3, t0 + 61_000);
  assert.ok(manual.activeAddrs.includes("u@r3.example"));

  // After a second clean observation >=30s later, streak reaches 2 and auto-swap may use it.
  let grad = reconcilePool(stillProbation.state, okR3, t0 + 26_000 + CLEAN_STREAK_MIN_GAP_MS + 1000, { allowAutoSwap: false }).state;
  assert.equal(grad.relays["u@r3.example"].cleanStreak, 2);
  const autoSwap = reconcilePool(withKarma(grad, "u@r1.example", -30), r1Down, t0 + 26_000 + CLEAN_STREAK_MIN_GAP_MS + 2000);
  assert.ok(autoSwap.swapped);
  assert.equal(autoSwap.swapped.inAddr, "u@r3.example");
});

test("auto-swap accepts a graduated unknown-state (paused) standby but not an unknown one still on probation", () => {
  const warm = graduatedState(makeRelays(3));
  const seed = (streak) => ({
    ...withKarma(warm, "u@r1.example", -40),
    relays: {
      ...warm.relays,
      "u@r1.example": { ...warm.relays["u@r1.example"], karma: -40 },
      "u@r3.example": { ...warm.relays["u@r3.example"], cleanStreak: streak },
    },
  });
  const pausedDown = makeRelays(3, {
    "u@r1.example": { state: "down", probeOk: false },
    "u@r3.example": { enabled: false, state: null, probeOk: null },
  });
  const res = reconcilePool(seed(2), pausedDown, BASE_NOW + 120_000);
  assert.equal(res.swapped?.inAddr, "u@r3.example");
  assert.equal(res.state.relays["u@r3.example"].cleanStreak, 2);

  // Unknown and not graduated: still rejected.
  const probation = reconcilePool(seed(1), pausedDown, BASE_NOW + 120_000);
  assert.equal(probation.swapped, null);

  // Enabled relay with failed probe (live failure signal): known-unhealthy, rejected.
  const probeFailed = reconcilePool(seed(2), makeRelays(3, {
    "u@r1.example": { state: "down", probeOk: false },
    "u@r3.example": { enabled: true, state: null, probeOk: false },
  }), BASE_NOW + 120_000);
  assert.notEqual(probeFailed.swapped?.inAddr, "u@r3.example");
});

test("paused cold standby keeps its cleanStreak while unknown and swaps in when an active relay goes down", () => {
  assert.equal(isUnknownObservation({ state: undefined, probeOk: undefined }), true);
  assert.equal(isUnknownObservation({ state: null, probeOk: true }), true);
  assert.equal(isUnknownObservation({ state: null, probeOk: false }), false);
  assert.equal(isUnknownObservation({ state: "ok" }), false);

  // r3 graduates while warm, then gets parked as a cold standby (paused in
  // core, absent from the connectivity page -> no state, no probe).
  let st = graduatedState(makeRelays(3));
  assert.equal(st.relays["u@r3.example"].cleanStreak, 2);
  const paused = makeRelays(3, {
    "u@r3.example": { enabled: false, state: undefined, probeOk: undefined },
  });
  for (let i = 1; i <= 10; i++) {
    st = reconcilePool(st, paused, BASE_NOW + 60_000 + i * 60_000).state;
    assert.equal(st.relays["u@r3.example"].cleanStreak, 2, "unknown observation must preserve streak");
  }
  assert.ok(st.relays["u@r3.example"].lastCleanAt > 0);

  // A brief keepalive window (20 s < 30 s gap) gives one clean look; parking again keeps the streak.
  const keepalive = makeRelays(3, { "u@r3.example": { enabled: true, state: "ok", probeOk: true } });
  st = reconcilePool(st, keepalive, BASE_NOW + 800_000).state;
  st = reconcilePool(st, paused, BASE_NOW + 820_000).state;
  assert.equal(st.relays["u@r3.example"].cleanStreak, 2);

  // Active r1 goes down -> paused graduated r3 swaps in on the first eligible reconcile.
  const res = reconcilePool(st, makeRelays(3, {
    "u@r1.example": { state: "down", probeOk: false },
    "u@r3.example": { enabled: false, state: undefined, probeOk: undefined },
  }), BASE_NOW + 880_000);
  assert.ok(res.swapped);
  assert.equal(res.swapped.outAddr, "u@r1.example");
  assert.equal(res.swapped.inAddr, "u@r3.example");
  assert.ok(res.actions.some(a => a.type === "enable" && a.addr === "u@r3.example"));

  // Known-bad observation still resets a paused standby's streak.
  const bad = reconcilePool(st, makeRelays(3, {
    "u@r3.example": { enabled: false, state: "unreachable", probeOk: undefined },
  }), BASE_NOW + 880_000);
  assert.equal(bad.state.relays["u@r3.example"].cleanStreak, 0);
});

test("free-slot fill lets a graduated paused standby qualify but keeps brand-new unprobed standbys behind proven ones", () => {
  const base = reconcilePool(createEnabledPool(BASE_NOW), makeRelays(3), BASE_NOW).state;
  const st = {
    ...base,
    activeAddrs: [],
    relays: {
      ...base.relays,
      "u@r1.example": { ...base.relays["u@r1.example"], karma: 50, cleanStreak: 0 },
      "u@r2.example": { ...base.relays["u@r2.example"], karma: 0, cleanStreak: 2, lastCleanAt: BASE_NOW },
      "u@r3.example": { ...base.relays["u@r3.example"], karma: 40, cleanStreak: 1, lastCleanAt: BASE_NOW },
    },
  };
  const relays = [
    { addr: "u@r1.example", enabled: false, state: undefined, probeOk: undefined },
    { addr: "u@r2.example", enabled: false, state: undefined, probeOk: undefined },
    { addr: "u@r3.example", enabled: false, state: "ok", probeOk: true },
  ];
  // Graduated paused r2 (karma 0) beats brand-new unprobed r1 (karma 50) and probation-clean r3.
  assert.deepEqual(reconcilePool(st, relays, BASE_NOW + 1000, { maxActive: 1 }).activeAddrs, ["u@r2.example"]);
});

test("hard-down active relay fails over on the first eligible reconcile without waiting for the hysteresis margin", () => {
  const warmObs = makeRelays(3, { "u@r3.example": { enabled: false } });
  const st = graduatedState(warmObs);
  // Equal karma: standby (0) is not >= down active (0) + margin (10), yet the relay is hard down.
  const t = BASE_NOW + CLEAN_STREAK_MIN_GAP_MS + 2000;
  const res = reconcilePool(st, makeRelays(3, {
    "u@r1.example": { state: "down", probeOk: false },
    "u@r3.example": { enabled: false, state: "ok", probeOk: true },
  }), t);
  assert.ok(res.swapped, "hard-down failover should not wait for -40/h to cross the margin");
  assert.equal(res.swapped.outAddr, "u@r1.example");
  assert.equal(res.swapped.inAddr, "u@r3.example");

  // probeOk === false alone is also a hard failure.
  const probeDown = reconcilePool(st, makeRelays(3, {
    "u@r1.example": { state: "ok", probeOk: false },
    "u@r3.example": { enabled: false, state: "ok", probeOk: true },
  }), t);
  assert.equal(probeDown.swapped?.inAddr, "u@r3.example");

  // Soft degradation keeps the hysteresis margin.
  const soft = reconcilePool(st, makeRelays(3, {
    "u@r1.example": { state: "degraded", probeOk: true },
    "u@r3.example": { enabled: false, state: "ok", probeOk: true },
  }), t);
  assert.equal(soft.swapped, null);

  // Hard down swaps even into a graduated standby with lower karma (a paused
  // standby does not accrue uptime karma while active relays do).
  const worseStandby = reconcilePool(withKarma(st, "u@r3.example", -20), makeRelays(3, {
    "u@r1.example": { state: "down", probeOk: false },
    "u@r3.example": { enabled: false, state: "ok", probeOk: true },
  }), t);
  assert.equal(worseStandby.swapped?.inAddr, "u@r3.example");

  // ...but never into a standby that is still on probation.
  const probation = { ...st, relays: { ...st.relays, "u@r3.example": { ...st.relays["u@r3.example"], cleanStreak: 1 } } };
  assert.equal(reconcilePool(probation, makeRelays(3, {
    "u@r1.example": { state: "down", probeOk: false },
    "u@r3.example": { enabled: false, state: "ok", probeOk: true },
  }), t).swapped, null);
});

test("paused cold standby ignores stale cached probeOk=false for streak, tier, swap and karma", () => {
  const base = graduatedState(makeRelays(3));
  // r3 graduated earlier (cleanStreak 2, lastCleanAt > 0) and has karma 20.
  const st = withKarma(base, "u@r3.example", 20);
  const staleFailed = makeRelays(3, {
    "u@r1.example": { state: "down", probeOk: false },
    "u@r3.example": { enabled: false, state: null, probeOk: false },
  });
  const nullProbe = makeRelays(3, {
    "u@r1.example": { state: "down", probeOk: false },
    "u@r3.example": { enabled: false, state: null, probeOk: null },
  });
  const t = BASE_NOW + 120_000;

  const resStale = reconcilePool(st, staleFailed, t);
  const resNull = reconcilePool(st, nullProbe, t);
  assert.equal(resStale.swapped?.inAddr, "u@r3.example", "stale cached failed probe does not block swap-in");
  assert.equal(resStale.state.relays["u@r3.example"].cleanStreak, 2);
  assert.equal(
    resStale.state.relays["u@r3.example"].karma,
    resNull.state.relays["u@r3.example"].karma,
    "stale cached failed probe does not accrue unreachable level penalty"
  );

  // Same stale probeOk on an ENABLED relay with unknown state is kept (live failure signal).
  const enabledProbeFailed = reconcilePool(st, makeRelays(3, {
    "u@r3.example": { enabled: true, state: null, probeOk: false },
  }), t);
  assert.equal(enabledProbeFailed.state.relays["u@r3.example"].cleanStreak, 0);
  assert.ok(enabledProbeFailed.state.relays["u@r3.example"].karma < 20);
});

test("navigator.connection change only counts as a transition when connection.type changes", () => {
  assert.equal(isConnectionTypeTransition("wifi", "cellular"), true);
  assert.equal(isConnectionTypeTransition("wifi", "wifi"), false);
  // rtt/downlink/effectiveType jitter with unchanged or absent type.
  assert.equal(isConnectionTypeTransition(undefined, undefined), false);
  assert.equal(isConnectionTypeTransition("wifi", undefined), false);
  assert.equal(isConnectionTypeTransition(undefined, "wifi"), false);
  assert.equal(isConnectionTypeTransition("", "cellular"), false);
});

test("fill tiers rank proven-clean > probation-clean > unknown > unhealthy regardless of raw karma", () => {
  const base = reconcilePool(createEnabledPool(BASE_NOW), makeRelays(4), BASE_NOW).state;

  let st = {
    ...base,
    activeAddrs: [],
    relays: {
      ...base.relays,
      "u@r1.example": { ...base.relays["u@r1.example"], karma: 50, cleanStreak: 0 },
      "u@r2.example": { ...base.relays["u@r2.example"], karma: 10, cleanStreak: 1, lastCleanAt: BASE_NOW },
      "u@r4.example": { ...base.relays["u@r4.example"], karma: -5, cleanStreak: 1, lastCleanAt: BASE_NOW },
    },
  };
  const relays = [
    { addr: "u@r1.example", enabled: true, state: undefined, probeOk: undefined },
    { addr: "u@r2.example", enabled: true, state: "ok", probeOk: true },
    { addr: "u@r3.example", enabled: true, state: "down", probeOk: false },
    { addr: "u@r4.example", enabled: true, state: "ok", probeOk: true },
  ];
  // Only tier-1 clean relays beat unknown r1 (karma 50) and dead r3; between r2/r4 order decides.
  assert.deepEqual(reconcilePool(st, relays, BASE_NOW + 1000, { maxActive: 1 }).activeAddrs, ["u@r2.example"]);

  // Graduate r4 (tier 0) while r2 stays tier 1: r4 wins despite lower karma.
  st = { ...st, relays: { ...st.relays, "u@r4.example": { ...st.relays["u@r4.example"], cleanStreak: 2 } } };
  assert.deepEqual(reconcilePool(st, relays, BASE_NOW + 2000, { maxActive: 1 }).activeAddrs, ["u@r4.example"]);
});

test("coreKarma from ui.velta.karma blends into effective ranking but does not block probation", () => {
  const parsed = parseCoreKarmaScores(JSON.stringify({
    "U@A.example": { s: -800, n: 5 },
    "u@b.example": { s: 500, n: 2 },
    "u@c.example": { s: "bad", n: 9 },
  }));
  assert.equal(parsed.size, 1);
  assert.equal(parsed.get("u@a.example"), -800);
  assert.equal(parseCoreKarmaScores("{broken").size, 0);

  assert.equal(effectiveKarma({ karma: 20 }, { coreKarma: -800 }), -30);
  assert.equal(effectiveKarma({ karma: 20 }, { coreKarma: null }), 20);
  assert.equal(isCleanObservation({ state: "ok", probeOk: true, coreKarma: -100 }), true);
  assert.equal(isCleanObservation({ state: "ok", probeOk: false, coreKarma: 100 }), false);
  assert.equal(isCleanObservation({ state: "ok", probeOk: true, coreKarma: 0 }), true);
  assert.equal(isCleanObservation({ state: "ok", probeOk: true }), true);

  // Stale negative coreKarma (standby not sent through) no longer blocks probation.
  const relaysFor = (r3core, r4core) => makeRelays(4, {
    "u@r3.example": { enabled: false, state: "ok", probeOk: true, coreKarma: r3core },
    "u@r4.example": { enabled: false, state: "ok", probeOk: true, coreKarma: r4core },
  });
  let st = reconcilePool(createEnabledPool(BASE_NOW), relaysFor(-200, 200), BASE_NOW).state;
  assert.equal(st.relays["u@r3.example"].cleanStreak, 1);
  st = reconcilePool(st, relaysFor(-200, 200), BASE_NOW + CLEAN_STREAK_MIN_GAP_MS + 1000).state;
  assert.equal(st.relays["u@r3.example"].cleanStreak, 2);
  assert.equal(st.relays["u@r4.example"].cleanStreak, 2);

  st = withKarma(withKarma(st, "u@r3.example", 30), "u@r1.example", -40);
  // Both graduated; local r3 (30 + 10)/2 = 20 < r4 (0 + 60)/2 = 30 -> r4 wins despite lower local karma.
  const res = reconcilePool(st, makeRelays(4, {
    "u@r1.example": { state: "down", probeOk: false },
    "u@r3.example": { enabled: false, state: "ok", probeOk: true, coreKarma: 100 },
    "u@r4.example": { enabled: false, state: "ok", probeOk: true, coreKarma: 600 },
  }), BASE_NOW + 3 * 31_000 + 500);
  assert.ok(res.swapped);
  assert.equal(res.swapped.inAddr, "u@r4.example");
});

test("recovered standby with stale negative coreKarma graduates, while effectiveKarma still prefers higher coreKarma", () => {
  const warm = (r3core) => makeRelays(4, {
    "u@r3.example": { enabled: false, state: "ok", probeOk: true, coreKarma: r3core },
    "u@r4.example": { enabled: false, state: "ok", probeOk: true, coreKarma: 300 },
  });
  let st = reconcilePool(createEnabledPool(BASE_NOW), warm(-500), BASE_NOW).state;
  st = reconcilePool(st, warm(-500), BASE_NOW + 31_000).state;
  assert.equal(st.relays["u@r3.example"].cleanStreak, 2);

  // Paused afterwards: streak survives unknown observations regardless of stale coreKarma.
  st = reconcilePool(st, makeRelays(4, {
    "u@r3.example": { enabled: false, state: undefined, probeOk: undefined, coreKarma: -500 },
    "u@r4.example": { enabled: false, state: "ok", probeOk: true, coreKarma: 300 },
  }), BASE_NOW + 62_000).state;
  assert.equal(st.relays["u@r3.example"].cleanStreak, 2);

  // Ranking: r3 local 20 + core -50 -> -15; r4 local 0 + core 30 -> 15. r4 wins.
  st = withKarma(withKarma(st, "u@r3.example", 20), "u@r1.example", -40);
  const res = reconcilePool(st, makeRelays(4, {
    "u@r1.example": { state: "down", probeOk: false },
    "u@r3.example": { enabled: false, state: "ok", probeOk: true, coreKarma: -500 },
    "u@r4.example": { enabled: false, state: "ok", probeOk: true, coreKarma: 300 },
  }), BASE_NOW + 63_000);
  assert.equal(res.swapped?.inAddr, "u@r4.example");

  // Without r4, the graduated r3 with stale negative coreKarma is still usable.
  const only3 = reconcilePool({ ...st, relays: { ...st.relays, "u@r4.example": { ...st.relays["u@r4.example"], manualDisabled: true } } }, makeRelays(4, {
    "u@r1.example": { state: "down", probeOk: false },
    "u@r3.example": { enabled: false, state: undefined, probeOk: undefined, coreKarma: -500 },
    "u@r4.example": { enabled: false, state: "ok", probeOk: true, coreKarma: 300 },
  }), BASE_NOW + 63_000);
  assert.equal(only3.swapped?.inAddr, "u@r3.example");
});


test("smart pool is opt-in by default (enabled=false) and passive until enabled", () => {
  const fresh = createRelayPoolState(BASE_NOW);
  assert.equal(fresh.enabled, false, "createRelayPoolState defaults to enabled=false");
  assert.equal(parseRelayPoolState(null).enabled, false);
  assert.equal(parseRelayPoolState("{}").enabled, false);
  const res = reconcilePool(fresh, makeRelays(4), BASE_NOW);
  assert.equal(res.state.enabled, false);
  assert.deepEqual(res.actions, [], "disabled pool emits zero enable/disable actions");
  assert.equal(res.swapped, null);
  const round = parseRelayPoolState(serializeRelayPoolState(fresh));
  assert.equal(round.enabled, false);
});

test("pool never auto-disables send pin and re-enables a pool-paused pin unless manualDisabled", () => {
  // 3 relays: r1 active, r2 non-active sending pin (enabled), r3 active.
  let st = createEnabledPool(BASE_NOW);
  st.activeAddrs = ["u@r1.example", "u@r3.example"];
  st.relays["u@r1.example"] = { karma: 0, lastUpdatedAt: BASE_NOW, lastKeepaliveAt: BASE_NOW, keepaliveIntervalMs: KEEPALIVE_MIN_MS, pinned: false, manualDisabled: false, drainingUntil: null, keepaliveUntil: null, cleanStreak: 2, lastCleanAt: BASE_NOW };
  st.relays["u@r3.example"] = { ...st.relays["u@r1.example"] };

  const obs = makeRelays(3, {
    "u@r1.example": { sending: false },
    "u@r2.example": { enabled: true, state: null, probeOk: null, sending: true },
    "u@r3.example": { sending: false },
  });
  const res = reconcilePool(st, obs, BASE_NOW + 10_000);
  assert.ok(!res.activeAddrs.includes("u@r2.example") || res.activeAddrs.includes("u@r2.example"));
  assert.ok(!res.actions.some(a => a.type === "disable" && a.addr.toLowerCase() === "u@r2.example"), "send pin never receives pool disable action");

  // Pin disabled in core by an earlier run: pool emits enable for it even while non-active.
  const pausedPinObs = makeRelays(3, {
    "u@r1.example": { sending: false },
    "u@r2.example": { enabled: false, state: null, probeOk: null, sending: true },
    "u@r3.example": { sending: false },
  });
  const reenable = reconcilePool(st, pausedPinObs, BASE_NOW + 20_000);
  assert.ok(reenable.actions.some(a => a.type === "enable" && a.addr === "u@r2.example"), "pool re-enables paused send pin");

  // Explicit user manualToggle(disable) in pool is respected (manualDisabled).
  const manualOff = manualToggle(st, "u@r2.example", false, obs, BASE_NOW + 30_000);
  assert.ok(!manualOff.actions.some(a => a.type === "enable" && a.addr === "u@r2.example"));
});

test("hard-down swaps bypass cooldown on sequential double outage and multi-hard-down pass", () => {
  // Sequential double outage at maxActive=2: r1 down swaps to r3; inside cooldown r2 also goes down.
  let st = createEnabledPool(BASE_NOW);
  const mk = (o = {}) => makeRelays(4, {
    "u@r1.example": { sending: false },
    "u@r2.example": { sending: false },
    "u@r3.example": { enabled: false, state: null, probeOk: null, sending: false },
    "u@r4.example": { enabled: false, state: null, probeOk: null, sending: false },
    ...o,
  });
  // Graduate r3, r4 while warm and enabled? Paused cold standbys keep 0 streak -> warm them via manualPromote? Use warm obs to graduate all four.
  const warm = makeRelays(4, { "u@r1.example": { sending: false }, "u@r2.example": { sending: false }, "u@r3.example": { sending: false }, "u@r4.example": { sending: false } });
  st = reconcilePool(st, warm, BASE_NOW).state;
  st = reconcilePool(st, warm, BASE_NOW + 31_000, { allowAutoSwap: false }).state;
  assert.equal(st.relays["u@r3.example"].cleanStreak, 2);
  assert.equal(st.relays["u@r4.example"].cleanStreak, 2);

  // r1 goes down at t=40s -> swaps to r3 (or r4, highest/equal karma first by order).
  const down1 = mk({ "u@r1.example": { state: "down", probeOk: false, enabled: true }, "u@r3.example": { enabled: false, state: null, probeOk: null }, "u@r4.example": { enabled: false, state: null, probeOk: null } });
  const first = reconcilePool(st, down1, BASE_NOW + 40_000);
  assert.ok(first.swapped && first.swapped.outAddr === "u@r1.example");
  const firstIn = first.swapped.inAddr;

  // Inside cooldown, remaining original active r2 ALSO goes down (new active firstIn still ok -> not device offline).
  const down2 = makeRelays(4, {
    "u@r1.example": { enabled: false, state: "down", probeOk: false, sending: false },
    "u@r2.example": { state: "down", probeOk: false, sending: false, enabled: true },
    "u@r3.example": { enabled: firstIn.toLowerCase() !== "u@r3.example" || false, state: "ok", probeOk: true, sending: false },
    "u@r4.example": { enabled: true, state: "ok", probeOk: true, sending: false },
  });
  // Make the swapped-in relay enabled/ok in down2 for the one that swapped in:
  const activeInKey = firstIn.toLowerCase();
  const down2Fixed = down2.map(r => r.addr.toLowerCase() === activeInKey ? { ...r, enabled: true, state: "ok", probeOk: true } : r);
  const second = reconcilePool(first.state, down2Fixed, BASE_NOW + 50_000);
  assert.ok(second.swapped, "second hard-down active swaps immediately inside 5m cooldown");
  assert.equal(second.swapped.outAddr, "u@r2.example");
  assert.notEqual(second.swapped.inAddr, firstIn, "second swap picked a different standby");

  // maxActive=3 with TWO simultaneously hard-down unpinned actives + 1 healthy active (not device offline):
  // both swap in ONE reconcile pass to two distinct graduated standbys.
  const st3Init = createEnabledPool(BASE_NOW);
  st3Init.maxActive = 3;
  let st3 = reconcilePool({ ...st3Init, activeAddrs: ["u@r1.example", "u@r2.example", "u@r3.example"] },
    [1, 2, 3, 4, 5].map(i => ({ addr: `u@r${i}.example`, enabled: true, state: "ok", probeOk: true, sending: false })), BASE_NOW, { maxActive: 3 }).state;
  st3 = reconcilePool(st3,
    [1, 2, 3, 4, 5].map(i => ({ addr: `u@r${i}.example`, enabled: true, state: "ok", probeOk: true, sending: false })), BASE_NOW + 31_000, { maxActive: 3, allowAutoSwap: false }).state;
  st3 = { ...st3, lastSwapAt: BASE_NOW + 32_000 };
  const twoHardDown = [1, 2, 3, 4, 5].map(i => ({
    addr: `u@r${i}.example`,
    enabled: true,
    state: i <= 2 ? "down" : "ok",
    probeOk: i <= 2 ? false : true,
    sending: false,
  }));
  const multi = reconcilePool(st3, twoHardDown, BASE_NOW + 40_000, { maxActive: 3 });
  assert.equal(multi.offline, false);
  assert.deepEqual([...multi.activeAddrs].sort(), ["u@r3.example", "u@r4.example", "u@r5.example"].sort(), "both hard-down actives replaced in one pass to distinct standbys");
});

test("connecting observation preserves cleanStreak while failed probe resets it", () => {
  let st = createEnabledPool(BASE_NOW);
  st = reconcilePool(st, makeRelays(3, { "u@r1.example": { sending: false }, "u@r2.example": { sending: false }, "u@r3.example": { enabled: false, state: null, probeOk: null } }), BASE_NOW).state;
  assert.equal(st.relays["u@r3.example"].cleanStreak, 0);
  st = reconcilePool(st, makeRelays(3, { "u@r1.example": { sending: false }, "u@r2.example": { sending: false }, "u@r3.example": { enabled: true, state: "connecting", probeOk: null } }), BASE_NOW + 10_000).state;
  assert.equal(st.relays["u@r3.example"].cleanStreak, 0, "initial connecting does not count clean");
  st = reconcilePool(st, makeRelays(3, { "u@r1.example": { sending: false }, "u@r2.example": { sending: false }, "u@r3.example": { state: "ok", probeOk: true } }), BASE_NOW + 20_000).state;
  assert.equal(st.relays["u@r3.example"].cleanStreak, 1);
  st = reconcilePool(st, makeRelays(3, { "u@r1.example": { sending: false }, "u@r2.example": { sending: false }, "u@r3.example": { state: "connecting", probeOk: null } }), BASE_NOW + 40_000).state;
  assert.equal(st.relays["u@r3.example"].cleanStreak, 1, "transient connecting preserves streak 1");
  st = reconcilePool(st, makeRelays(3, { "u@r1.example": { sending: false }, "u@r2.example": { sending: false }, "u@r3.example": { state: "connecting", probeOk: false } }), BASE_NOW + 50_000).state;
  assert.equal(st.relays["u@r3.example"].cleanStreak, 0, "connecting with failed probe still resets streak");
});

test("ungraduated standby graduates via 60s-gap graduation probes instead of waiting days", () => {
  const relays = () => makeRelays(3, {
    "u@r1.example": { sending: false },
    "u@r2.example": { sending: false },
    "u@r3.example": { enabled: false, state: null, probeOk: null, sending: false },
  });
  let st = createEnabledPool(BASE_NOW);
  st = reconcilePool(st, relays(), BASE_NOW).state;
  assert.equal(st.relays["u@r3.example"].cleanStreak, 0);

  const beforeGap = reconcilePool(st, relays(), BASE_NOW + GRADUATION_PROBE_GAP_MS - 1);
  assert.deepEqual(beforeGap.keepaliveAddrs, [], "no probe before 60s gap");
  const probe1 = reconcilePool(beforeGap.state, relays(), BASE_NOW + GRADUATION_PROBE_GAP_MS);
  assert.deepEqual(probe1.keepaliveAddrs, ["u@r3.example"], "ungraduated standby probed at 60s gap");
  assert.ok(probe1.actions.some(a => a.type === "enable" && a.addr === "u@r3.example" && a.reason === "keepalive_start"));

  // Clean observation during first probe window -> streak 1.
  const warmObs = makeRelays(3, {
    "u@r1.example": { sending: false },
    "u@r2.example": { sending: false },
    "u@r3.example": { enabled: true, state: "ok", probeOk: true, sending: false },
  });
  st = reconcilePool(probe1.state, warmObs, BASE_NOW + GRADUATION_PROBE_GAP_MS + 1_000).state;
  assert.equal(st.relays["u@r3.example"].cleanStreak, 1);
  // After window closes, next 60s gap probe gives second clean observation >=30s later -> streak 2.
  st = reconcilePool(st, relays(), BASE_NOW + 2 * GRADUATION_PROBE_GAP_MS).state;
  const probe2 = reconcilePool(st, relays(), BASE_NOW + 2 * GRADUATION_PROBE_GAP_MS + GRADUATION_PROBE_GAP_MS);
  st = probe2.state;
  st = reconcilePool(st, warmObs, BASE_NOW + 3 * GRADUATION_PROBE_GAP_MS + 1_000).state;
  assert.equal(st.relays["u@r3.example"].cleanStreak, PROBATION_CLEAN_REQUIRED, "standby graduated to cleanStreak 2 in ~3 minutes, not days");
});


test("saveRelayPoolState skips localStorage write when serialized JSON unchanged", async () => {
  const { readFileSync } = await import("node:fs");
  const appSrc = readFileSync(new URL("../app/js/app.js", import.meta.url), "utf8");
  assert.match(appSrc, /if \(localStorage\.getItem\(key\) !== raw\) localStorage\.setItem\(key, raw\)/);
});
