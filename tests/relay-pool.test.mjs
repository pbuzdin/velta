import test from "node:test";
import assert from "node:assert/strict";
import {
  MAX_ACTIVE_RELAYS,
  MAX_STANDBY_RELAYS,
  MIN_KARMA,
  MAX_KARMA,
  KARMA_HALF_LIFE_MS,
  SWAP_COOLDOWN_MS,
  SWAP_HYSTERESIS_MARGIN,
  DRAIN_WINDOW_MS,
  KEEPALIVE_MIN_MS,
  KEEPALIVE_MAX_MS,
  KEEPALIVE_WINDOW_MS,
  createRelayPoolState,
  serializeRelayPoolState,
  parseRelayPoolState,
  keepaliveIntervalFor,
  decayKarma,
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

test("2-active cap suspends extra relays up to 8 standby (10 total)", () => {
  const relays = makeRelays(10);
  const res = reconcilePool(createRelayPoolState(BASE_NOW), relays, BASE_NOW);
  assert.equal(res.activeAddrs.length, MAX_ACTIVE_RELAYS);
  assert.equal(res.standbyAddrs.length, MAX_STANDBY_RELAYS);
  assert.deepEqual(res.activeAddrs, ["u@r1.example", "u@r2.example"]);
  const disables = res.actions.filter(a => a.type === "disable");
  assert.equal(disables.length, 8);
  assert.ok(disables.every(a => a.reason === "cap"));
});

test("karma rewards, penalties (including #1055 degraded), clamping, and decay toward 0", () => {
  let st = createRelayPoolState(BASE_NOW);
  st = recordKarmaSignal(st, "u@r1.example", "send_ok", BASE_NOW);
  st = recordKarmaSignal(st, "u@r1.example", "probe_ok", BASE_NOW);
  st = recordKarmaSignal(st, "u@r1.example", "uptime", BASE_NOW);
  assert.equal(st.relays["u@r1.example"].karma, 10);

  // Penalize with #1055 degraded signal
  st = recordKarmaSignal(st, "u@r1.example", "degraded", BASE_NOW);
  assert.equal(st.relays["u@r1.example"].karma, 0);

  st = recordKarmaSignal(st, "u@r1.example", "down", BASE_NOW);
  assert.equal(st.relays["u@r1.example"].karma, -20);

  // Decay over 1 half-life (12h) moves -20 -> -10
  assert.equal(Math.round(decayKarma(-20, KARMA_HALF_LIFE_MS)), -10);
  assert.equal(Math.round(decayKarma(40, KARMA_HALF_LIFE_MS)), 20);

  // Clamping at MIN_KARMA / MAX_KARMA
  for (let i = 0; i < 20; i++) st = recordKarmaSignal(st, "u@r1.example", "down", BASE_NOW);
  assert.equal(st.relays["u@r1.example"].karma, MIN_KARMA);
  for (let i = 0; i < 60; i++) st = recordKarmaSignal(st, "u@r2.example", "send_ok", BASE_NOW);
  assert.equal(st.relays["u@r2.example"].karma, MAX_KARMA);
});

test("offline gating: no karma penalty and no swap when device offline or both active relays fail", () => {
  let st = createRelayPoolState(BASE_NOW);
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
  let st = createRelayPoolState(BASE_NOW);
  const relays = makeRelays(3, { "u@r3.example": { enabled: false } });
  st = reconcilePool(st, relays, BASE_NOW).state;

  // Borderline degradation: r1 karma = -6, r3 karma = 0 -> margin 6 < SWAP_HYSTERESIS_MARGIN (10)
  st = recordKarmaSignal(st, "u@r1.example", "delayed", BASE_NOW + 1000);
  const noSwapHyst = reconcilePool(
    st,
    makeRelays(3, {
      "u@r1.example": { state: "degraded", probeOk: true },
      "u@r3.example": { enabled: false },
    }),
    BASE_NOW + 2000,
  );
  assert.equal(noSwapHyst.swapped, null);

  // Drop r1 further to -16 (margin 16 >= 10) -> triggers failover swap to r3
  st = recordKarmaSignal(noSwapHyst.state, "u@r1.example", "degraded", BASE_NOW + 3000);
  const swappedRes = reconcilePool(
    st,
    makeRelays(3, {
      "u@r1.example": { state: "degraded", probeOk: true },
      "u@r3.example": { enabled: false },
    }),
    BASE_NOW + 4000,
  );
  assert.ok(swappedRes.swapped);
  assert.equal(swappedRes.swapped.outAddr, "u@r1.example");
  assert.equal(swappedRes.swapped.inAddr, "u@r3.example");
  assert.deepEqual(swappedRes.activeAddrs, ["u@r3.example", "u@r2.example"]);

  // Immediately penalize r3 within SWAP_COOLDOWN_MS -> cooldown blocks oscillation
  let afterSwap = recordKarmaSignal(swappedRes.state, "u@r3.example", "down", BASE_NOW + 10_000);
  afterSwap = recordKarmaSignal(afterSwap, "u@r3.example", "down", BASE_NOW + 10_000);
  const blockedByCooldown = reconcilePool(
    afterSwap,
    makeRelays(3, {
      "u@r1.example": { enabled: false, state: "ok" },
      "u@r3.example": { enabled: true, state: "down", probeOk: false },
    }),
    BASE_NOW + 30_000,
  );
  assert.equal(blockedByCooldown.swapped, null);

  // After SWAP_COOLDOWN_MS elapses -> failover is allowed again
  const afterCooldown = reconcilePool(
    blockedByCooldown.state,
    makeRelays(3, {
      "u@r1.example": { enabled: false, state: "ok" },
      "u@r3.example": { enabled: true, state: "down", probeOk: false },
    }),
    BASE_NOW + 4000 + SWAP_COOLDOWN_MS + 1000,
  );
  assert.ok(afterCooldown.swapped);
  assert.equal(afterCooldown.swapped.outAddr, "u@r3.example");
});

test("short drain window on swap-out: reachable degraded relay drains before suspend, down relay suspends immediately", () => {
  let st = createRelayPoolState(BASE_NOW);
  st = reconcilePool(st, makeRelays(3, { "u@r3.example": { enabled: false } }), BASE_NOW).state;
  st = recordKarmaSignal(st, "u@r1.example", "degraded", BASE_NOW + 1000);
  st = recordKarmaSignal(st, "u@r1.example", "degraded", BASE_NOW + 1000);

  // Degraded but still reachable on IMAP -> draining: true, no immediate disable action for r1
  const tSwap = BASE_NOW + 2000;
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
      "u@r1.example": { enabled: true, state: "degraded", probeOk: true },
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
  let st2 = createRelayPoolState(BASE_NOW);
  st2 = reconcilePool(st2, makeRelays(3, { "u@r3.example": { enabled: false } }), BASE_NOW).state;
  st2 = recordKarmaSignal(st2, "u@r1.example", "down", BASE_NOW + 1000);
  const hardSwap = reconcilePool(
    st2,
    makeRelays(3, {
      "u@r1.example": { enabled: true, state: "down", probeOk: false },
      "u@r3.example": { enabled: false, state: "ok", probeOk: true },
    }),
    BASE_NOW + 2000,
  );
  assert.equal(hardSwap.swapped?.draining, false);
  assert.equal(hardSwap.actions.some(a => a.addr === "u@r1.example" && a.type === "disable" && a.reason === "failover"), true);
});

test("periodic 3-6 day keepalive sweep enables one standby relay briefly without rotating active set", () => {
  const interval = keepaliveIntervalFor("u@r3.example");
  assert.ok(interval >= KEEPALIVE_MIN_MS && interval <= KEEPALIVE_MAX_MS);

  let st = createRelayPoolState(BASE_NOW);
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
  let st = createRelayPoolState(BASE_NOW);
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
  const res = reconcilePool(createRelayPoolState(BASE_NOW), relays, BASE_NOW);
  assert.ok(!res.activeAddrs.includes("u@r1.example"));
  assert.deepEqual(res.activeAddrs, ["u@r2.example", "u@r3.example"]);
  assert.ok(res.standbyAddrs.includes("u@r1.example"));
});

test("healthy sending relay still takes the active slot", () => {
  const relays = makeRelays(2);
  const res = reconcilePool(createRelayPoolState(BASE_NOW), relays, BASE_NOW);
  assert.ok(res.activeAddrs.includes("u@r1.example"));
});

test("re-enabling a standby relay keeps it in standby instead of evicting a healthy active", () => {
  const relays = makeRelays(3, {
    "u@r3.example": { enabled: false, state: "unreachable", probeOk: false },
  });
  const st = reconcilePool(createRelayPoolState(BASE_NOW), relays, BASE_NOW).state;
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
  const st = reconcilePool(createRelayPoolState(BASE_NOW), disabledObs, BASE_NOW).state;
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
  const populated = reconcilePool(createRelayPoolState(BASE_NOW), makeRelays(2), BASE_NOW).state;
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
