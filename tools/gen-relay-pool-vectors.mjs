// Regenerates tests/vectors/relay-pool-vectors.json from the JS twin's outputs.
// The Kotlin desktopTest runner (RelayPoolVectorsTest) replays the same file
// independently and compares transitions, so cross-twin drift fails a test.
//
// Usage: node tools/gen-relay-pool-vectors.mjs          (write fixture)
//        node tools/gen-relay-pool-vectors.mjs --check  (fail if stale)

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import {
  createRelayEntry,
  createRelayPoolState,
  parseRelayPoolState,
  serializeRelayPoolState,
} from "../app/js/relay-pool.js";
import { runScenario } from "../tests/vectors/relay-pool-vector-lib.mjs";

const T0 = 1_700_000_000_000;
const OUT = new URL("../tests/vectors/relay-pool-vectors.json", import.meta.url);

function normInitial(raw) {
  return JSON.parse(serializeRelayPoolState(parseRelayPoolState(JSON.stringify(raw))));
}

function blankState(now = T0) {
  return { ...createRelayPoolState(now), enabled: true };
}

function stateWith(addrs, entries = {}, now = T0) {
  const st = blankState(now);
  st.activeAddrs = addrs.map(a => a.toLowerCase());
  for (const a of addrs) {
    const k = a.toLowerCase();
    st.relays[k] = { ...createRelayEntry(k, now), ...(entries[k] || {}) };
  }
  return normInitial(st);
}

function obs(addr, opts = {}) {
  return {
    addr,
    enabled: opts.enabled ?? true,
    state: opts.state === undefined ? "ok" : opts.state,
    probeOk: opts.probeOk === undefined ? (opts.state === "down" ? false : opts.state === "ok" ? true : null) : opts.probeOk,
    sending: opts.sending ?? false,
    coreKarma: opts.coreKarma ?? null,
  };
}

function rec(now, relays, opts = {}) {
  return {
    op: "reconcile",
    now,
    relays,
    rawOnline: opts.rawOnline ?? true,
    transitionAt: opts.transitionAt ?? 0,
    maxActive: opts.maxActive ?? 2,
    allowAutoSwap: opts.allowAutoSwap ?? true,
  };
}

function impulse(now, addr, signal = "send_ok", opts = {}) {
  return {
    op: "send_ok",
    now,
    addr,
    signal,
    rawOnline: opts.rawOnline ?? true,
    transitionAt: opts.transitionAt ?? 0,
  };
}

export function buildVectorDoc() {
  const scenarios = [];

  {
    const rel = [1, 2, 3, 4, 5, 6].map(i => obs(`u@r${i}.example`));
    scenarios.push({
      name: "initial fill of 2 actives and deterministic same-time polls",
      initial: blankState(T0),
      steps: [
        rec(T0, rel),
        rec(T0, rel),
        rec(T0 + 60_000, rel),
        rec(T0 + 600_000, rel, { allowAutoSwap: false }),
        rec(T0 + 3_000_000, [obs("u@r1.example", { state: "down" }), obs("u@r2.example", { state: "ok" }), ...rel.slice(2)], { transitionAt: T0 }),
        rec(T0 + 5_700_000, [obs("u@r1.example", { state: "ok" }), ...rel.slice(1)], { transitionAt: T0 - 100_000 }),
      ],
    });
  }

  {
    const init = stateWith(["u@r1.example", "u@r2.example"], {}, T0);
    const down = [obs("u@r1.example", { state: "down" }), obs("u@r2.example", { state: "down" })];
    const mixed = [obs("u@r1.example", { state: "down" }), obs("u@r2.example", { state: "ok" })];
    scenarios.push({
      name: "OS offline gate then 15s transition freeze then resume",
      initial: init,
      steps: [
        rec(T0 + 60_000, down, { rawOnline: true }),
        rec(T0 + 120_000, mixed, { rawOnline: false }),
        rec(T0 + 180_000, mixed, { rawOnline: true, transitionAt: T0 + 180_000 }),
        rec(T0 + 194_999, mixed, { rawOnline: true, transitionAt: T0 + 180_000 }),
        rec(T0 + 195_000, mixed, { rawOnline: true, transitionAt: T0 + 180_000 }),
        rec(T0 + 260_000, mixed, { rawOnline: true, transitionAt: T0 + 180_000 }),
      ],
    });
  }

  {
    const init = stateWith(["u@r1.example", "u@r2.example"], {}, T0);
    const bothDown = [obs("u@r1.example", { state: "down" }), obs("u@r2.example", { state: "down" })];
    const oneUp = [obs("u@r1.example", { state: "down" }), obs("u@r2.example", { state: "ok" })];
    scenarios.push({
      name: "allActiveFailing >=2 gate and partial recovery",
      initial: init,
      steps: [
        rec(T0 + 30_000, bothDown),
        rec(T0 + 90_000, bothDown),
        rec(T0 + 150_000, oneUp),
        rec(T0 + 210_000, oneUp, { rawOnline: false }),
      ],
    });
  }

  {
    const init = stateWith(["u@r1.example"], {}, T0);
    const singleDown = [obs("u@r1.example", { state: "down" })];
    scenarios.push({
      name: "maxActive=1 deliberate single-active penalty and OS offline override",
      initial: init,
      steps: [
        rec(T0 + 60_000, singleDown, { maxActive: 1, rawOnline: true, transitionAt: T0 }),
        rec(T0 + 120_000, singleDown, { maxActive: 1, rawOnline: true, transitionAt: T0 }),
        rec(T0 + 180_000, singleDown, { maxActive: 1, rawOnline: false }),
        rec(T0 + 240_000, [obs("u@r1.example", { state: "ok" })], { maxActive: 1, rawOnline: true, transitionAt: T0 }),
      ],
    });
  }

  {
    const init = stateWith(["u@r1.example", "u@r2.example"], {}, T0);
    const clean = [
      obs("u@r1.example", { state: "down" }),
      obs("u@r2.example", { state: "ok" }),
      obs("u@r3.example", { state: "ok" }),
    ];
    const t1 = T0 + 10_000;
    scenarios.push({
      name: "probation cleanStreak 30s min gap graduation and hard-down failover",
      initial: init,
      steps: [
        rec(t1, clean),
        rec(t1 + 10_000, clean),
        rec(t1 + 40_000, clean),
        rec(t1 + 60_000, clean),
        rec(t1 + 90_000, [
          obs("u@r1.example", { state: "down" }),
          obs("u@r2.example", { state: "ok" }),
          obs("u@r3.example", { state: "ok" }),
        ]),
        rec(t1 + 120_000, [
          obs("u@r1.example", { state: "ok" }),
          obs("u@r2.example", { state: "ok" }),
          obs("u@r3.example", { state: "ok" }),
        ]),
      ],
    });
  }

  {
    const init = stateWith(["u@r1.example", "u@r2.example"], {}, T0);
    const softSlow = [obs("u@r1.example", { state: "delayed" }), obs("u@r2.example", { state: "ok" }), obs("u@r3.example", { state: "ok" })];
    scenarios.push({
      name: "soft degradation respects hysteresis margin and cooldown",
      initial: init,
      steps: [
        rec(T0 + 20_000, softSlow, { rawOnline: true, transitionAt: T0 - 30_000 }),
        rec(T0 + 400_000, softSlow, { rawOnline: true, transitionAt: T0 - 300_000 }),
        impulse(T0 + 450_000, "u@r1.example"),
        impulse(T0 + 460_000, "u@r1.example", "send_ok", { rawOnline: false }),
        impulse(T0 + 470_000, "u@r1.example", "not_a_signal"),
      ],
    });
  }

  {
    const k = "u@r3.example";
    const entry = { ...createRelayEntry(k, T0), cleanStreak: 1, lastCleanAt: T0 - 40_000, karma: -5 };
    const init = {
      ...stateWith(["u@r1.example", "u@r2.example"], {}, T0),
      relays: {
        ...stateWith(["u@r1.example", "u@r2.example"], {}, T0).relays,
        [k]: entry,
      },
    };
    scenarios.push({
      name: "paused cold standby stale probe guard vs live failure penalty",
      initial: init,
      steps: [
        rec(T0 + 30_000, [
          obs("u@r1.example", { state: "down" }),
          obs("u@r2.example", { state: "down" }),
          obs(k, { enabled: false, state: null, probeOk: false }),
        ], { transitionAt: T0 - 60_000 }),
        rec(T0 + 90_000, [
          obs("u@r1.example", { state: "ok" }),
          obs("u@r2.example", { state: "down" }),
          obs(k, { enabled: false, state: null, probeOk: false }),
        ], { transitionAt: T0 - 60_000 }),
        rec(T0 + 150_000, [
          obs("u@r1.example", { state: "ok" }),
          obs("u@r2.example", { state: "ok" }),
          obs(k, { enabled: true, state: "down", probeOk: false }),
        ], { transitionAt: T0 - 60_000 }),
      ],
    });
  }

  {
    const init = stateWith(["u@r1.example", "u@r2.example"], {}, T0);
    const steps = [];
    for (const dt of [30_000, 90_000, 150_000, 240_000]) {
      steps.push(rec(T0 + dt, [
        obs("u@r1.example", { state: "ok", coreKarma: 800 }),
        obs("u@r2.example", { state: "ok", coreKarma: -800 }),
        obs("u@r3.example", { state: "ok", coreKarma: -600 }),
        obs("u@r4.example", { state: "ok", coreKarma: 900 }),
      ], { transitionAt: T0 - 60_000 }));
    }
    // Also probation candidate carrying a stale negative coreKarma.
    steps.push(rec(T0 + 300_000, [
      obs("u@r1.example", { state: "down", coreKarma: -800 }),
      obs("u@r2.example", { state: "ok", coreKarma: -500 }),
      obs("u@r5.example", { state: "ok", coreKarma: -900 }),
    ], { transitionAt: T0 - 60_000 }));
    scenarios.push({ name: "coreKarma blend in ranking and probation cleanliness", initial: init, steps });
  }

  {
    const init = stateWith(["u@r1.example", "u@r2.example"], {}, T0);
    const obsSet = [
      obs("u@r1.example", { state: "down" }),
      obs("u@r2.example", { state: "ok" }),
      obs("u@r3.example", { state: "ok" }),
      obs("u@r4.example", { state: "ok" }),
    ];
    scenarios.push({
      name: "drain and keepalive window expiry transitions",
      initial: init,
      steps: [
        rec(T0 + 40_000, obsSet, { transitionAt: T0 - 60_000 }),
        rec(T0 + 40_000 + 5_000, obsSet, { transitionAt: T0 - 60_000 }),
        rec(T0 + 40_000 + 19_000, obsSet, { transitionAt: T0 - 60_000 }),
        rec(T0 + 40_000 + 21_000, obsSet, { transitionAt: T0 - 60_000 }),
        rec(T0 + 40_000 + 25_000, obsSet, { transitionAt: T0 - 60_000 }),
        rec(T0 + 40_000 + 60_000, obsSet, { transitionAt: T0 - 60_000, allowAutoSwap: false }),
      ],
    });
  }

  {
    const base = stateWith(["u@r1.example", "u@r2.example"], {}, T0);
    const kPin = "u@r3.example";
    const kOff = "u@r4.example";
    const st = {
      ...base,
      relays: {
        ...base.relays,
        [kPin]: { ...createRelayEntry(kPin, T0), pinned: true, karma: -20 },
        [kOff]: { ...createRelayEntry(kOff, T0), manualDisabled: true, karma: 50 },
      },
    };
    const rel = [1, 2, 3, 4, 5].map(i => obs(`u@r${i}.example`, i === 1 || i === 2 ? { state: "down" } : { state: "ok" }));
    scenarios.push({
      name: "pinned and manualDisabled entries respected during reconcile",
      initial: st,
      steps: [
        rec(T0 + 30_000, rel, { transitionAt: T0 - 60_000 }),
        rec(T0 + 120_000, rel, { transitionAt: T0 - 60_000 }),
      ],
    });
  }

  {
    // Mixed-case initial keys and addresses exercise parser normalization.
    const raw = blankState(T0);
    raw.activeAddrs = ["U@R1.EXAMPLE", "u@R2.Example"];
    raw.relays = {
      "U@R1.EXAMPLE": { ...createRelayEntry("u@r1.example", T0), karma: 3.5 },
      "u@R2.Example": { ...createRelayEntry("u@r2.example", T0), karma: -2 },
    };
    scenarios.push({
      name: "case normalization through parser and serialize round trip",
      initial: raw,
      steps: [
        rec(T0 + 30_000, [
          obs("U@R1.Example", { state: "ok" }),
          obs("u@R2.example", { state: "ok" }),
          obs("u@R3.example", { state: "ok" }),
        ], { transitionAt: T0 - 60_000 }),
      ],
    });
  }

  {
    scenarios.push({
      name: "empty and missing active observations pruning paths",
      initial: stateWith(["u@r1.example", "u@r2.example"], {}, T0),
      steps: [
        rec(T0 + 30_000, [], { transitionAt: T0 - 60_000 }),
        rec(T0 + 90_000, [obs("u@r1.example", { state: "ok" })], { transitionAt: T0 - 60_000 }),
        rec(T0 + 150_000, [], { transitionAt: T0 - 60_000 }),
        rec(T0 + 210_000, [obs("u@r2.example", { state: "ok" }), obs("u@r5.example", { state: "ok" }), obs("u@r6.example", { state: "ok" })], { transitionAt: T0 - 60_000 }),
        rec(T0 + 270_000, [obs("u@r5.example", { state: "ok" })], { transitionAt: T0 - 60_000 }),
      ],
    });
  }


  {
    // Opt-in default OFF: passive observation only, zero enable/disable actions.
    scenarios.push({
      name: "default opt-in OFF pool is passive and never toggles relays",
      initial: createRelayPoolState(T0),
      steps: [
        rec(T0, [obs("u@r1.example"), obs("u@r2.example", { state: "down", probeOk: false }), obs("u@r3.example", { enabled: true })]),
        rec(T0 + 120_000, [obs("u@r1.example", { state: "down", probeOk: false }), obs("u@r2.example"), obs("u@r3.example")]),
      ],
    });
  }

  {
    // Core send pin never auto-disabled; a pool-disabled pin gets re-enabled.
    const init = stateWith(["u@r1.example"], {}, T0);
    init.relays["u@r2.example"] = { ...createRelayEntry("u@r2.example", T0), cleanStreak: 2, lastCleanAt: T0 };
    scenarios.push({
      name: "send pin protected from pool disable and re-enabled when paused",
      initial: normInitial(init),
      steps: [
        rec(T0 + 10_000, [obs("u@r1.example", { sending: false }), obs("u@r2.example", { enabled: true, sending: true }), obs("u@r3.example", { enabled: true, sending: false })]),
        rec(T0 + 20_000, [obs("u@r1.example", { sending: false }), obs("u@r2.example", { enabled: false, sending: true }), obs("u@r3.example", { enabled: true, sending: false })]),
      ],
    });
  }

  {
    // Sequential hard-down outage inside 5m cooldown bypasses cooldown on second outage;
    // and maxActive=3 double hard-down swaps both in one pass to distinct standbys.
    const init = stateWith(["u@r1.example", "u@r2.example"], {}, T0);
    for (const a of ["u@r3.example", "u@r4.example"]) {
      init.relays[a] = { ...createRelayEntry(a, T0), cleanStreak: 2, lastCleanAt: T0 };
    }
    const r1Down = [obs("u@r1.example", { state: "down", probeOk: false, sending: false }), obs("u@r2.example", { sending: false }), obs("u@r3.example", { enabled: false, state: null, probeOk: null }), obs("u@r4.example", { enabled: false, state: null, probeOk: null })];
    scenarios.push({
      name: "hard-down swaps bypass cooldown on sequential double outage",
      initial: normInitial(init),
      steps: [
        rec(T0 + 30_000, r1Down),
        rec(T0 + 40_000, [obs("u@r1.example", { enabled: false, state: "down", probeOk: false, sending: false }), obs("u@r2.example", { state: "down", probeOk: false, sending: false }), obs("u@r3.example"), obs("u@r4.example", { enabled: false, state: null, probeOk: null })]),
      ],
    });
  }

  {
    const init = stateWith(["u@r1.example", "u@r2.example", "u@r3.example"], {}, T0);
    for (const a of ["u@r4.example", "u@r5.example"]) {
      init.relays[a] = { ...createRelayEntry(a, T0), cleanStreak: 2, lastCleanAt: T0 };
    }
    init.lastSwapAt = T0 + 5_000;
    const rows = [
      obs("u@r1.example", { state: "down", probeOk: false, sending: false }),
      obs("u@r2.example", { state: "down", probeOk: false, sending: false }),
      obs("u@r3.example", { sending: false }),
      obs("u@r4.example", { enabled: false, state: null, probeOk: null }),
      obs("u@r5.example", { enabled: false, state: null, probeOk: null }),
    ];
    scenarios.push({
      name: "maxActive 3 swaps two hard-down actives in one pass under cooldown",
      initial: normInitial(init),
      steps: [
        { ...rec(T0 + 30_000, rows), maxActive: 3 },
      ],
    });
  }

  {
    // Transient connecting observation preserves cleanStreak; failed probe still resets.
    const init = stateWith(["u@r1.example", "u@r2.example"], { "u@r1.example": {}, "u@r2.example": {} }, T0);
    init.relays["u@r3.example"] = { ...createRelayEntry("u@r3.example", T0), cleanStreak: 2, lastCleanAt: T0 };
    scenarios.push({
      name: "connecting observation preserves cleanStreak but failed probe resets it",
      initial: normInitial(init),
      steps: [
        rec(T0 + 45_000, [obs("u@r1.example"), obs("u@r2.example"), obs("u@r3.example", { enabled: false, state: "connecting", probeOk: null })]),
        rec(T0 + 50_000, [obs("u@r1.example"), obs("u@r2.example"), obs("u@r3.example", { enabled: true, state: "connecting", probeOk: false })]),
      ],
    });
  }

  {
    // Ungraduated standby probed on 60s graduation gap instead of waiting 3-6 days.
    const init = stateWith(["u@r1.example", "u@r2.example"], {}, T0);
    scenarios.push({
      name: "ungraduated standby gets graduation probe after 60s gap",
      initial: normInitial(init),
      steps: [
        rec(T0, [obs("u@r1.example"), obs("u@r2.example"), obs("u@r3.example", { enabled: false })]),
        rec(T0 + 59_999, [obs("u@r1.example"), obs("u@r2.example"), obs("u@r3.example", { enabled: false })]),
        rec(T0 + 60_000, [obs("u@r1.example"), obs("u@r2.example"), obs("u@r3.example", { enabled: false })]),
        rec(T0 + 65_000, [obs("u@r1.example"), obs("u@r2.example"), obs("u@r3.example", { enabled: true })]),
      ],
    });
  }

  return {
    version: 1,
    description: "Shared relay-pool vectors for app/js/relay-pool.js and KMP ui/RelayPool.kt. Regenerate: node tools/gen-relay-pool-vectors.mjs",
    scenarios: scenarios.map(s => {
      const outputs = runScenario(s);
      return {
        name: s.name,
        initial: s.initial,
        steps: s.steps.map((step, i) => ({ ...step, expect: outputs[i] })),
      };
    }),
  };
}

const invokedDirectly = process.argv[1]
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  const text = JSON.stringify(buildVectorDoc(), null, 2) + "\n";
  const outPath = fileURLToPath(OUT);
  if (process.argv.includes("--check")) {
    let current = "";
    try { current = readFileSync(outPath, "utf8"); } catch { /* missing */ }
    if (current !== text) {
      console.error("relay-pool-vectors.json is stale — run node tools/gen-relay-pool-vectors.mjs");
      process.exit(1);
    }
    console.log("relay-pool-vectors.json up to date");
  } else {
    mkdirSync(path.dirname(outPath), { recursive: true });
    writeFileSync(outPath, text);
    console.log(`wrote ${outPath} (${text.length} bytes)`);
  }
}
