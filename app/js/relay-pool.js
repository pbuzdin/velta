// #1056: Smart relay pool — 2 active (primary + backup) + up to 8 suspended
// standby relays with local per-device karma failover, offline gating,
// anti-flapping hysteresis/cooldown, short swap-out drain window, and
// 3-6 day background keepalive/straggler-drain sweeps.
//
// Pure, deterministic state machine (no DOM / RPC / clock side effects).
// Mirror of velta-kmp/.../ui/RelayPool.kt.

export const MAX_ACTIVE_RELAYS = 2;
export const MAX_STANDBY_RELAYS = 8;
export const MAX_POOL_RELAYS = MAX_ACTIVE_RELAYS + MAX_STANDBY_RELAYS;

export const MIN_KARMA = -100;
export const MAX_KARMA = 100;
export const KARMA_HALF_LIFE_MS = 12 * 60 * 60 * 1000; // 12h decay toward 0
export const FAILOVER_KARMA_THRESHOLD = -15;
export const SWAP_HYSTERESIS_MARGIN = 10;
export const SWAP_COOLDOWN_MS = 5 * 60 * 1000; // 5m anti-flap cooldown
export const DRAIN_WINDOW_MS = 20 * 1000;      // 20s IMAP drain on reachable swap-out

export const KEEPALIVE_MIN_MS = 3 * 24 * 60 * 60 * 1000; // 3 days
export const KEEPALIVE_MAX_MS = 6 * 24 * 60 * 60 * 1000; // 6 days
export const KEEPALIVE_WINDOW_MS = 20 * 1000;            // 20s brief IMAP sweep

export const RELAY_POOL_STORAGE_PREFIX = "velta-relay-pool:";

export const KARMA_DELTAS = Object.freeze({
  uptime: 2,
  send_ok: 5,
  probe_ok: 3,
  canary_ok: 4,
  delayed: -6,
  degraded: -10,
  imap_error: -12,
  smtp_error: -12,
  unreachable: -15,
  canary_fail: -18,
  offline: -20,
  down: -20,
});

const UNHEALTHY_STATES = new Set(["down", "offline", "unreachable", "degraded", "error"]);
const HARD_FAIL_STATES = new Set(["down", "offline", "unreachable", "error"]);

export function normAddr(addr) {
  return String(addr || "").trim().toLowerCase();
}

export function domainOf(addr) {
  const s = normAddr(addr);
  const at = s.lastIndexOf("@");
  return at >= 0 ? s.slice(at + 1) : s;
}

/** Deterministic FNV-1a 32-bit hash mapped into [KEEPALIVE_MIN_MS, KEEPALIVE_MAX_MS]. */
export function keepaliveIntervalFor(addr) {
  const s = normAddr(addr);
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  const span = KEEPALIVE_MAX_MS - KEEPALIVE_MIN_MS;
  return KEEPALIVE_MIN_MS + (h % (span + 1));
}

export function clampKarma(v) {
  if (!Number.isFinite(v)) return 0;
  return Math.max(MIN_KARMA, Math.min(MAX_KARMA, v));
}

/** Exponential decay toward neutral (0) so recovered relays earn back trust. */
export function decayKarma(karma, elapsedMs, halfLifeMs = KARMA_HALF_LIFE_MS) {
  if (!Number.isFinite(karma) || karma === 0) return 0;
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0 || halfLifeMs <= 0) return clampKarma(karma);
  const decayed = karma * Math.pow(0.5, elapsedMs / halfLifeMs);
  return Math.abs(decayed) < 0.01 ? 0 : clampKarma(decayed);
}

export function createRelayEntry(addr, now = 0) {
  return {
    karma: 0,
    lastUpdatedAt: now,
    lastKeepaliveAt: now,
    keepaliveIntervalMs: keepaliveIntervalFor(addr),
    pinned: false,
    manualDisabled: false,
    drainingUntil: null,
    keepaliveUntil: null,
  };
}

export function createRelayPoolState(now = 0) {
  return {
    version: 1,
    enabled: true,
    activeAddrs: [],
    lastSwapAt: 0,
    relays: {},
    createdAt: now,
  };
}

function cloneState(state) {
  const base = state && typeof state === "object" ? state : createRelayPoolState(0);
  const relays = {};
  if (base.relays && typeof base.relays === "object") {
    for (const [k, v] of Object.entries(base.relays)) {
      relays[k] = { ...v };
    }
  }
  return {
    version: 1,
    enabled: base.enabled !== false,
    activeAddrs: Array.isArray(base.activeAddrs) ? [...base.activeAddrs] : [],
    lastSwapAt: Number.isFinite(base.lastSwapAt) ? base.lastSwapAt : 0,
    relays,
    createdAt: Number.isFinite(base.createdAt) ? base.createdAt : 0,
  };
}

export function serializeRelayPoolState(state) {
  return JSON.stringify(cloneState(state));
}

export function parseRelayPoolState(raw) {
  if (!raw || typeof raw !== "string") return createRelayPoolState(0);
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return createRelayPoolState(0);
    const st = cloneState(parsed);
    const cleanRelays = {};
    for (const [k, v] of Object.entries(st.relays)) {
      const key = normAddr(k);
      if (!key || !v || typeof v !== "object") continue;
      cleanRelays[key] = {
        karma: clampKarma(Number(v.karma) || 0),
        lastUpdatedAt: Number.isFinite(v.lastUpdatedAt) ? v.lastUpdatedAt : 0,
        lastKeepaliveAt: Number.isFinite(v.lastKeepaliveAt) ? v.lastKeepaliveAt : 0,
        keepaliveIntervalMs: Number.isFinite(v.keepaliveIntervalMs) && v.keepaliveIntervalMs >= KEEPALIVE_MIN_MS && v.keepaliveIntervalMs <= KEEPALIVE_MAX_MS
          ? v.keepaliveIntervalMs
          : keepaliveIntervalFor(key),
        pinned: !!v.pinned,
        manualDisabled: !!v.manualDisabled,
        drainingUntil: Number.isFinite(v.drainingUntil) ? v.drainingUntil : null,
        keepaliveUntil: Number.isFinite(v.keepaliveUntil) ? v.keepaliveUntil : null,
      };
    }
    st.relays = cleanRelays;
    st.activeAddrs = st.activeAddrs.map(normAddr).filter(Boolean);
    return st;
  } catch {
    return createRelayPoolState(0);
  }
}

/**
 * Offline gating: returns true when the device itself appears offline
 * (navigator.onLine === false, or all >=2 active relays are failing
 * simultaneously with no healthy relay or probe succeeding).
 */
export function isDeviceOffline(activeObservations, onlineHint = true) {
  if (onlineHint === false) return true;
  if (!Array.isArray(activeObservations) || activeObservations.length < 2) return false;
  const anyHealthy = activeObservations.some(o => o && (o.state === "ok" || o.probeOk === true));
  if (anyHealthy) return false;
  const allFailing = activeObservations.every(
    o => o && (HARD_FAIL_STATES.has(o.state) || o.probeOk === false)
  );
  return allFailing;
}

/**
 * Apply a karma reward or penalty signal for one relay.
 * Penalties are ignored when offline gating is active.
 */
export function recordKarmaSignal(state, addr, signal, now, opts = {}) {
  const key = normAddr(addr);
  if (!key) return cloneState(state);
  const delta = KARMA_DELTAS[signal];
  if (delta == null) return cloneState(state);

  const next = cloneState(state);
  const entry = next.relays[key] || createRelayEntry(key, now);
  const elapsed = entry.lastUpdatedAt > 0 ? Math.max(0, now - entry.lastUpdatedAt) : 0;
  entry.karma = decayKarma(entry.karma, elapsed);
  entry.lastUpdatedAt = now;

  // Offline gating: never penalize when device is offline or all active relays fail together.
  if (delta < 0 && (opts.online === false || opts.allActiveFailing === true)) {
    next.relays[key] = entry;
    return next;
  }

  entry.karma = clampKarma(entry.karma + delta);
  next.relays[key] = entry;
  return next;
}

/** Reset all local karma scores to neutral (0). */
export function resetPoolKarma(state, now = 0) {
  const next = cloneState(state);
  for (const entry of Object.values(next.relays)) {
    entry.karma = 0;
    entry.lastUpdatedAt = now;
  }
  return next;
}

/** End an in-flight keepalive sweep early (e.g. once IMAP reaches IDLE). */
export function finishKeepalive(state, addr, now = 0) {
  const key = normAddr(addr);
  const next = cloneState(state);
  if (next.relays[key]) {
    next.relays[key].keepaliveUntil = null;
    if (now > 0) next.relays[key].lastKeepaliveAt = now;
  }
  return next;
}

/**
 * Manual override: promote a relay into the active set (pinned).
 * Evicts the lowest-karma unpinned active relay if > maxActive.
 */
export function manualPromote(state, addr, relays, now, maxActive = MAX_ACTIVE_RELAYS) {
  const key = normAddr(addr);
  const next = cloneState(state);
  if (!key) return { state: next, actions: [] };

  const entry = next.relays[key] || createRelayEntry(key, now);
  entry.pinned = true;
  entry.manualDisabled = false;
  entry.drainingUntil = null;
  entry.keepaliveUntil = null;
  entry.lastKeepaliveAt = now;
  next.relays[key] = entry;

  if (!next.activeAddrs.includes(key)) {
    next.activeAddrs.push(key);
  }
  while (next.activeAddrs.length > maxActive) {
    // Evict lowest-karma unpinned active relay (or oldest other if all pinned).
    const candidates = next.activeAddrs.filter(a => a !== key);
    const unpinned = candidates.filter(a => !next.relays[a]?.pinned);
    const pool = unpinned.length ? unpinned : candidates;
    pool.sort((a, b) => (next.relays[a]?.karma ?? 0) - (next.relays[b]?.karma ?? 0));
    const victim = pool[0];
    if (!victim) break;
    next.activeAddrs = next.activeAddrs.filter(a => a !== victim);
    if (next.relays[victim]) next.relays[victim].pinned = false;
  }

  return reconcilePool(next, relays, now, { maxActive, allowAutoSwap: false });
}

/**
 * Manual override: toggle a relay on/off in Relay settings.
 * Disabling marks manualDisabled so the pool won't auto-enable it.
 * Enabling clears manualDisabled without evicting healthy actives: fill puts
 * it in a free active slot, else it gets one warm keepalive window (pool parks
 * cold standbys once that ends). Explicit Promote holds a relay in active.
 */
export function manualToggle(state, addr, enabled, relays, now, maxActive = MAX_ACTIVE_RELAYS, keepaliveWindowMs = KEEPALIVE_WINDOW_MS) {
  const key = normAddr(addr);
  const next = cloneState(state);
  if (!key) return { state: next, actions: [] };

  const entry = next.relays[key] || createRelayEntry(key, now);
  if (!enabled) {
    entry.manualDisabled = true;
    entry.pinned = false;
    entry.drainingUntil = null;
    entry.keepaliveUntil = null;
    next.relays[key] = entry;
    next.activeAddrs = next.activeAddrs.filter(a => a !== key);
    return reconcilePool(next, relays, now, { maxActive, allowAutoSwap: false });
  }

  // Enable only re-enables (manualDisabled = false), never evicting a healthy
  // active relay. A standby stays enabled for one warm keepalive window so
  // step 8 doesn't re-pause it on the very next sync while keeping 2 active.
  entry.manualDisabled = false;
  entry.drainingUntil = null;
  entry.keepaliveUntil = now + keepaliveWindowMs;
  entry.lastKeepaliveAt = now;
  next.relays[key] = entry;
  return reconcilePool(next, relays, now, { maxActive, keepaliveWindowMs, allowAutoSwap: false });
}

export function manualUnpin(state, addr) {
  const key = normAddr(addr);
  const next = cloneState(state);
  if (next.relays[key]) next.relays[key].pinned = false;
  return next;
}

/**
 * Reconcile the smart relay pool against the currently configured relays and
 * their live health observations.
 *
 * relays: [{ addr, enabled, state?, probeOk?, sending? }]
 * Returns: {
 *   state, activeAddrs, standbyAddrs, drainingAddrs, keepaliveAddrs,
 *   actions: [{ type: "enable" | "disable", addr, reason }],
 *   swapped: { outAddr, inAddr, reason, draining } | null,
 *   offline: boolean
 * }
 */
export function reconcilePool(state, relays, now, options = {}) {
  const maxActive = options.maxActive ?? MAX_ACTIVE_RELAYS;
  const maxStandby = options.maxStandby ?? MAX_STANDBY_RELAYS;
  const cooldownMs = options.cooldownMs ?? SWAP_COOLDOWN_MS;
  const hysteresisMargin = options.hysteresisMargin ?? SWAP_HYSTERESIS_MARGIN;
  const drainWindowMs = options.drainWindowMs ?? DRAIN_WINDOW_MS;
  const keepaliveWindowMs = options.keepaliveWindowMs ?? KEEPALIVE_WINDOW_MS;
  const onlineHint = options.online !== false;
  const allowAutoSwap = options.allowAutoSwap !== false;

  const next = cloneState(state);
  const list = Array.isArray(relays) ? relays.filter(r => r && normAddr(r.addr)) : [];
  const byKey = new Map();
  const order = [];
  for (const r of list) {
    const k = normAddr(r.addr);
    if (!byKey.has(k)) {
      byKey.set(k, r);
      order.push(k);
    }
  }

  // 1. Decay all known entries to now and initialize newly seen relays.
  for (const k of order) {
    const existing = next.relays[k];
    if (!existing) {
      next.relays[k] = createRelayEntry(k, now);
    } else {
      const elapsed = existing.lastUpdatedAt > 0 ? Math.max(0, now - existing.lastUpdatedAt) : 0;
      existing.karma = decayKarma(existing.karma, elapsed);
      existing.lastUpdatedAt = now;
      if (!existing.lastKeepaliveAt) existing.lastKeepaliveAt = now;
    }
  }

  // Prune removed relays from activeAddrs.
  next.activeAddrs = next.activeAddrs.filter(k => byKey.has(k));

  // If pool is disabled or no relays configured, report current enabled set passively.
  if (!next.enabled || order.length === 0) {
    const enabledList = order.filter(k => byKey.get(k).enabled !== false);
    const disabledList = order.filter(k => byKey.get(k).enabled === false);
    return {
      state: next,
      activeAddrs: enabledList.map(k => byKey.get(k).addr),
      standbyAddrs: disabledList.map(k => byKey.get(k).addr),
      drainingAddrs: [],
      keepaliveAddrs: [],
      actions: [],
      swapped: null,
      offline: onlineHint === false,
    };
  }

  // 2. Remove manually disabled relays from activeAddrs.
  next.activeAddrs = next.activeAddrs.filter(k => !next.relays[k].manualDisabled);

  // 3. Initial fill & cap to maxActive (2), keeping existing active set stable.
  // The core's send pin is attribution, not health ("retry via another relay"
  // writes it with no reachability check), so the auto-insert must not trust
  // it blindly: an unhealthy sending relay stays in standby and can only
  // enter the active set through the karma-sorted fill below.
  const sendingKey = order.find(k => byKey.get(k).sending && !next.relays[k].manualDisabled);
  const sendingObs = sendingKey ? byKey.get(sendingKey) : null;
  const sendingHealthy = !!sendingObs
    && sendingObs.enabled !== false
    && sendingObs.state != null
    && !UNHEALTHY_STATES.has(sendingObs.state)
    && sendingObs.probeOk !== false;
  if (sendingKey && sendingHealthy && !next.activeAddrs.includes(sendingKey) && next.activeAddrs.length < maxActive) {
    next.activeAddrs.unshift(sendingKey);
  }

  if (next.activeAddrs.length < maxActive) {
    const eligible = order
      .filter(k => !next.activeAddrs.includes(k) && !next.relays[k].manualDisabled)
      .sort((a, b) => {
        const ea = next.relays[a], eb = next.relays[b];
        if (ea.pinned !== eb.pinned) return ea.pinned ? -1 : 1;
        const onA = byKey.get(a).enabled !== false ? 1 : 0;
        const onB = byKey.get(b).enabled !== false ? 1 : 0;
        if (onA !== onB) return onB - onA;
        // Reachable relays fill ahead of dead ones regardless of karma, so a
        // dead standby cannot step over a reachable relay into a free slot.
        const deadA = UNHEALTHY_STATES.has(byKey.get(a).state) || byKey.get(a).probeOk === false;
        const deadB = UNHEALTHY_STATES.has(byKey.get(b).state) || byKey.get(b).probeOk === false;
        if (deadA !== deadB) return deadA ? 1 : -1;
        if (ea.karma !== eb.karma) return eb.karma - ea.karma;
        return order.indexOf(a) - order.indexOf(b);
      });
    for (const k of eligible) {
      if (next.activeAddrs.length >= maxActive) break;
      next.activeAddrs.push(k);
    }
  }

  if (next.activeAddrs.length > maxActive) {
    // Keep pinned, sending, highest-karma relays; demote extras to standby.
    const ranked = [...next.activeAddrs].sort((a, b) => {
      const ea = next.relays[a], eb = next.relays[b];
      if (ea.pinned !== eb.pinned) return ea.pinned ? -1 : 1;
      const sa = a === sendingKey && sendingHealthy ? 1 : 0;
      const sb = b === sendingKey && sendingHealthy ? 1 : 0;
      if (sa !== sb) return sb - sa;
      if (ea.karma !== eb.karma) return eb.karma - ea.karma;
      return next.activeAddrs.indexOf(a) - next.activeAddrs.indexOf(b);
    });
    next.activeAddrs = ranked.slice(0, maxActive);
  }

  // Active relays don't need keepalive or drain timers.
  for (const k of next.activeAddrs) {
    next.relays[k].drainingUntil = null;
    next.relays[k].keepaliveUntil = null;
    next.relays[k].lastKeepaliveAt = now;
  }

  // 4. Offline gating check against the active set.
  const activeObs = next.activeAddrs.map(k => byKey.get(k));
  const offline = isDeviceOffline(activeObs, onlineHint);

  // 5. Karma-based automatic failover (online only, with cooldown + hysteresis).
  let swapped = null;
  const standbyPool = order
    .filter(k => !next.activeAddrs.includes(k) && !next.relays[k].manualDisabled)
    .slice(0, maxStandby);

  if (allowAutoSwap && !offline && standbyPool.length > 0) {
    const cooldownOk = next.lastSwapAt === 0 || (now - next.lastSwapAt) >= cooldownMs;
    if (cooldownOk) {
      const unhealthyActives = next.activeAddrs
        .filter(k => !next.relays[k].pinned)
        .filter(k => {
          const r = byKey.get(k);
          const e = next.relays[k];
          return UNHEALTHY_STATES.has(r.state) || r.probeOk === false || e.karma <= FAILOVER_KARMA_THRESHOLD;
        })
        .sort((a, b) => next.relays[a].karma - next.relays[b].karma);

      if (unhealthyActives.length > 0) {
        const outKey = unhealthyActives[0];
        const outRelay = byKey.get(outKey);
        const outEntry = next.relays[outKey];

        const healthyStandbys = standbyPool
          .filter(k => {
            const r = byKey.get(k);
            return !UNHEALTHY_STATES.has(r.state) && r.probeOk !== false;
          })
          .sort((a, b) => {
            const ka = next.relays[a].karma, kb = next.relays[b].karma;
            if (ka !== kb) return kb - ka;
            return order.indexOf(a) - order.indexOf(b);
          });

        const inKey = healthyStandbys[0];
        if (inKey && next.relays[inKey].karma >= outEntry.karma + hysteresisMargin) {
          const idx = next.activeAddrs.indexOf(outKey);
          next.activeAddrs[idx] = inKey;
          next.lastSwapAt = now;
          next.relays[inKey].lastKeepaliveAt = now;
          next.relays[inKey].keepaliveUntil = null;
          next.relays[inKey].drainingUntil = null;

          // Short drain window if the swapped-out relay is still reachable on IMAP
          // (e.g. degraded/delayed/ok rather than hard down/offline/unreachable).
          const stillReachable = !HARD_FAIL_STATES.has(outRelay.state) && outRelay.probeOk !== false;
          outEntry.drainingUntil = stillReachable ? now + drainWindowMs : null;

          swapped = {
            outAddr: outRelay.addr,
            inAddr: byKey.get(inKey).addr,
            reason: outRelay.state || "karma",
            draining: stillReachable,
          };
        }
      }
    }
  }

  // 6. Expire completed drain windows & keepalive windows.
  const drainCompleted = new Set();
  const keepaliveCompleted = new Set();
  for (const k of order) {
    const e = next.relays[k];
    if (e.drainingUntil != null && now >= e.drainingUntil) {
      e.drainingUntil = null;
      drainCompleted.add(k);
    }
    if (e.keepaliveUntil != null && now >= e.keepaliveUntil) {
      e.keepaliveUntil = null;
      keepaliveCompleted.add(k);
    }
  }

  // 7. Periodic keepalive & straggler-drain sweep (every 3-6 days per standby relay).
  const activeSet = new Set(next.activeAddrs);
  const currentStandby = order
    .filter(k => !activeSet.has(k) && !next.relays[k].manualDisabled)
    .slice(0, maxStandby);

  const anyKeepaliveRunning = currentStandby.some(k => next.relays[k].keepaliveUntil != null && now < next.relays[k].keepaliveUntil);
  const keepaliveStarted = new Set();
  if (!offline && !anyKeepaliveRunning) {
    for (const k of currentStandby) {
      const e = next.relays[k];
      if (e.drainingUntil != null) continue;
      if (now - e.lastKeepaliveAt >= e.keepaliveIntervalMs) {
        e.keepaliveUntil = now + keepaliveWindowMs;
        e.lastKeepaliveAt = now;
        keepaliveStarted.add(k);
        break; // One standby relay at a time to preserve battery
      }
    }
  }

  // 8. Compute desired transport enabled states and emit minimal RPC actions.
  const drainingAddrs = [];
  const keepaliveAddrs = [];
  const actions = [];

  for (const k of order) {
    const r = byKey.get(k);
    const e = next.relays[k];
    const isActive = activeSet.has(k);
    const isDraining = !isActive && e.drainingUntil != null && now < e.drainingUntil;
    const isKeepalive = !isActive && e.keepaliveUntil != null && now < e.keepaliveUntil;

    if (isDraining) drainingAddrs.push(r.addr);
    if (isKeepalive) keepaliveAddrs.push(r.addr);

    const shouldEnable = isActive || isDraining || isKeepalive;
    const currentlyEnabled = r.enabled !== false;

    if (shouldEnable && !currentlyEnabled) {
      const reason = keepaliveStarted.has(k) || isKeepalive
        ? "keepalive_start"
        : swapped && normAddr(swapped.inAddr) === k
          ? "failover"
          : "cap";
      actions.push({ type: "enable", addr: r.addr, reason });
    } else if (!shouldEnable && currentlyEnabled) {
      const reason = drainCompleted.has(k)
        ? "drain_complete"
        : keepaliveCompleted.has(k)
          ? "keepalive_end"
          : swapped && normAddr(swapped.outAddr) === k
            ? "failover"
            : "cap";
      actions.push({ type: "disable", addr: r.addr, reason });
    }
  }

  const standbyAddrs = order
    .filter(k => !activeSet.has(k))
    .map(k => byKey.get(k).addr);

  return {
    state: next,
    activeAddrs: next.activeAddrs.map(k => byKey.get(k).addr),
    standbyAddrs,
    drainingAddrs,
    keepaliveAddrs,
    actions,
    swapped,
    offline,
  };
}

/**
 * Pure helper for the 2-relay chat-list status bar:
 * slices segments to at most maxActive (2) active relays and computes
 * the standby count for the subtle "+N" badge/tooltip.
 */
export function selectStatusBarSegments(segments, poolInfo = null, maxActive = MAX_ACTIVE_RELAYS) {
  const list = Array.isArray(segments) ? segments : [];
  if (list.length === 0) {
    const standbyCount = poolInfo?.standbyAddrs ? poolInfo.standbyAddrs.length : 0;
    return { segments: [], standbyCount, standbyAddrs: poolInfo?.standbyAddrs || [] };
  }

  let selected;
  if (poolInfo && Array.isArray(poolInfo.activeAddrs) && poolInfo.activeAddrs.length > 0) {
    const activeDomains = new Set(poolInfo.activeAddrs.map(domainOf).filter(Boolean));
    const matched = list.filter(s => s.domain && activeDomains.has(domainOf(s.domain)));
    selected = matched.length > 0 ? matched.slice(0, maxActive) : list.slice(0, maxActive);
  } else {
    selected = list.slice(0, maxActive);
  }

  const standbyAddrs = poolInfo && Array.isArray(poolInfo.standbyAddrs) ? poolInfo.standbyAddrs : [];
  const standbyCount = standbyAddrs.length > 0
    ? standbyAddrs.length
    : Math.max(0, list.length - selected.length);

  return {
    segments: selected,
    standbyCount,
    standbyAddrs,
  };
}
