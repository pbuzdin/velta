// Which relays a failed message may be retried through (#394).
// Strict pin: none. Skip paused relays and the address that just failed.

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
