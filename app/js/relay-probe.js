// relay-probe.js — #1055 probe_relay response normalization (pure logic).
// Staleness is computed shell-side against the server's HTTP Date header, so
// it is not recomputed here against the client's wall clock.

/**
 * Normalize a shell probe_relay response (structured RelayProbeResult or legacy
 * boolean) into { ok: boolean, health: "ok" | "degraded" | null, updatedAt: number | null }.
 */
export function normalizeRelayProbe(raw) {
  if (typeof raw === "boolean") {
    return { ok: raw, health: null, updatedAt: null };
  }
  if (!raw || typeof raw !== "object") {
    return { ok: false, health: null, updatedAt: null };
  }
  const ok = !!raw.reachable;
  const health = raw.health === "ok" || raw.health === "degraded" ? raw.health : null;
  const updatedAt = raw.updated_at != null && Number.isFinite(Number(raw.updated_at)) ? Number(raw.updated_at) : null;
  return { ok, health: ok ? health : null, updatedAt: ok ? updatedAt : null };
}
