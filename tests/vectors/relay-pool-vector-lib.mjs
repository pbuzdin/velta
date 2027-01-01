import {
  parseRelayPoolState,
  serializeRelayPoolState,
  reconcilePool,
  recordKarmaSignal,
  poolOnlineHint,
} from "../../app/js/relay-pool.js";

export function stateJson(state) {
  return JSON.parse(serializeRelayPoolState(state));
}

export function runScenario(scenario) {
  let state = parseRelayPoolState(JSON.stringify(scenario.initial));
  return scenario.steps.map(step => {
    const now = step.now;
    const online = poolOnlineHint(step.rawOnline !== false, step.transitionAt ?? 0, now);
    if (step.op === "reconcile") {
      const res = reconcilePool(state, step.relays, now, {
        online,
        maxActive: step.maxActive ?? 2,
        allowAutoSwap: step.allowAutoSwap !== false,
      });
      state = res.state;
      return {
        state: stateJson(res.state),
        activeAddrs: res.activeAddrs,
        standbyAddrs: res.standbyAddrs,
        drainingAddrs: res.drainingAddrs,
        keepaliveAddrs: res.keepaliveAddrs,
        offline: res.offline,
        actions: res.actions.map(a => ({ type: a.type, addr: a.addr, reason: a.reason })),
        swapped: res.swapped
          ? {
            outAddr: res.swapped.outAddr,
            inAddr: res.swapped.inAddr,
            reason: res.swapped.reason,
            draining: res.swapped.draining,
          }
          : null,
      };
    }
    if (step.op === "send_ok") {
      const next = recordKarmaSignal(state, step.addr, step.signal ?? "send_ok", now, { online });
      state = next;
      return { state: stateJson(next) };
    }
    throw new Error(`unknown vector op: ${step.op}`);
  });
}

export function compareJson(expected, actual, path = "$") {
  if (expected === null || actual === null) {
    return expected === actual ? null : `${path}: expected ${JSON.stringify(expected)}, actual ${JSON.stringify(actual)}`;
  }
  if (typeof expected === "number" || typeof actual === "number") {
    if (typeof expected !== "number" || typeof actual !== "number" || !Number.isFinite(expected) || !Number.isFinite(actual)) {
      return `${path}: non-number pair ${expected} vs ${actual}`;
    }
    return Math.abs(expected - actual) <= 1e-5 ? null : `${path}: number ${expected} != ${actual}`;
  }
  if (typeof expected !== typeof actual) {
    return `${path}: type ${typeof expected} != ${typeof actual}`;
  }
  if (typeof expected !== "object") {
    return expected === actual ? null : `${path}: ${JSON.stringify(expected)} != ${JSON.stringify(actual)}`;
  }
  if (Array.isArray(expected) || Array.isArray(actual)) {
    if (!Array.isArray(expected) || !Array.isArray(actual) || expected.length !== actual.length) {
      return `${path}: array mismatch (${expected?.length} vs ${actual?.length})`;
    }
    for (let i = 0; i < expected.length; i++) {
      const err = compareJson(expected[i], actual[i], `${path}[${i}]`);
      if (err) return err;
    }
    return null;
  }
  const ek = Object.keys(expected).sort();
  const ak = Object.keys(actual).sort();
  if (ek.join("\n") !== ak.join("\n")) return `${path}: keys [${ek}] != [${ak}]`;
  for (const k of ek) {
    const err = compareJson(expected[k], actual[k], `${path}.${k}`);
    if (err) return err;
  }
  return null;
}
