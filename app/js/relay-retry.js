// Which relays a failed message may be retried through (#394).
// Strict pin: none. Skip paused relays and the address that just failed.

// Own send still pending after this long: the composer offers another relay.
export const STUCK_SEND_MS = 20_000;

// Oldest own pending message at least waitMs old, or null. `ts` is ms, or
// seconds when it is below 1e12. Items may be messages or `{type:"msg", msg}`.
export function stuckOutgoing(items, nowMs, waitMs = STUCK_SEND_MS) {
  let best = null;
  let bestTs = Infinity;
  const now = Number(nowMs);
  for (const it of items || []) {
    const m = it?.type === "msg" ? it.msg : it;
    if (!m || m.from !== 1 || m.state !== "pending") continue;
    const raw = Number(m.ts);
    if (!Number.isFinite(raw) || raw <= 0) continue;
    const ts = raw < 1e12 ? raw * 1000 : raw;
    if (!Number.isFinite(now) || now - ts < waitMs) continue;
    if (ts < bestTs) {
      bestTs = ts;
      best = m;
    }
  }
  return best;
}

export function otherRelayChoices(transports, states, sentVia) {
  const paused = new Set();
  for (const row of states || []) {
    if (row && row.enabled === false && row.addr) paused.add(String(row.addr).toLowerCase());
  }
  const failed = String(sentVia || "").trim().toLowerCase();
  const out = [];
  for (const tr of transports || []) {
    const addr = String(tr?.addr || "").trim();
    if (!addr) continue;
    const key = addr.toLowerCase();
    if (paused.has(key) || (failed && key === failed)) continue;
    out.push(addr);
  }
  return out;
}
