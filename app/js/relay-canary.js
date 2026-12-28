// relay-canary.js — #1055 relay /health payload parsing + silent end-to-end
// self-canary state machine. Pure logic, zero DOM/core dependencies.
//
// How the self-canary avoids user-visible noise:
// The active probe triggers Delta Chat core's built-in hidden E2EE
// MultiDeviceSync message (re-writing mdns_enabled with its existing value
// when bcc_self=1 && sync_msgs!=0). Core sends that message to the blocked
// self-chat with hidden=true and delivers it to every other active relay via
// add_self_recipients — zero Saved Messages entries, zero notifications.

export const RELAY_HEALTH_STALE_MS = 5 * 60 * 1000;
export const CANARY_INTERVAL_MS = 15 * 60 * 1000;
export const CANARY_STALE_AFTER_MS = 10 * 60 * 1000;
export const CANARY_TIMEOUT_MS = 90 * 1000;

/**
 * Parse a /.well-known/velta-relay-health v1 JSON payload (string or object).
 * Returns { status: "ok" | "degraded", updatedAt: number } or null if invalid.
 * Treats updated_at older than 5 minutes as "degraded".
 */
export function parseRelayHealthPayload(raw, nowMs = Date.now()) {
  let obj = raw;
  if (typeof raw === "string") {
    try {
      obj = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== "object" || obj.v !== 1) return null;
  if (obj.status !== "ok" && obj.status !== "degraded") return null;
  const updatedAt = Number(obj.updated_at);
  if (!Number.isFinite(updatedAt) || updatedAt <= 0) return null;
  const ageMs = nowMs - updatedAt * 1000;
  const status = ageMs > RELAY_HEALTH_STALE_MS ? "degraded" : obj.status;
  return { status, updatedAt };
}

/**
 * Normalize a shell probe_relay response (structured RelayProbeResult or legacy
 * boolean) into { ok: boolean, health: "ok" | "degraded" | null, updatedAt: number | null }.
 */
export function normalizeRelayProbe(raw, nowMs = Date.now()) {
  if (typeof raw === "boolean") {
    return { ok: raw, health: null, updatedAt: null };
  }
  if (!raw || typeof raw !== "object") {
    return { ok: false, health: null, updatedAt: null };
  }
  const ok = !!raw.reachable;
  let health = raw.health === "ok" || raw.health === "degraded" ? raw.health : null;
  const updatedAt = raw.updated_at != null && Number.isFinite(Number(raw.updated_at)) ? Number(raw.updated_at) : null;
  if (health === "ok" && updatedAt != null && nowMs - updatedAt * 1000 > RELAY_HEALTH_STALE_MS) {
    health = "degraded";
  }
  return { ok, health, updatedAt };
}

function normDomain(d) {
  return String(d || "").trim().toLowerCase();
}

/**
 * Pure state machine for client-side end-to-end relay self-canary (#1055).
 * Tracks active relay A -> active relay B delivery and flags B degraded ONLY
 * when A's SMTP submission succeeded and B missed delivery within timeoutMs.
 */
export function createRelayCanaryState({
  intervalMs = CANARY_INTERVAL_MS,
  staleAfterMs = CANARY_STALE_AFTER_MS,
  timeoutMs = CANARY_TIMEOUT_MS,
} = {}) {
  /** @type {Map<string, { lastObservedAt: number, lastProbeAt: number, degraded: boolean }>} */
  const relays = new Map();
  /** @type {{ sourceDomain: string, targetDomain: string, startedAt: number, smtpConfirmedAt: number | null } | null} */
  let pending = null;

  function ensure(domain, now) {
    const d = normDomain(domain);
    if (!d) return null;
    let rec = relays.get(d);
    if (!rec) {
      rec = { lastObservedAt: now, lastProbeAt: 0, degraded: false };
      relays.set(d, rec);
    }
    return rec;
  }

  return {
    /**
     * Decide whether to launch a silent self-canary right now.
     * Strictly gated on: syncEnabled (hidden MultiDeviceSync available),
     * device online (at least one healthy relay), 2+ active relays, and
     * target relay stale past staleAfterMs & intervalMs.
     */
    pickCanaryTarget({ activeRelays = [], sendDomain = "", now = Date.now(), online = false, syncEnabled = false }) {
      if (!syncEnabled || !online || pending) return null;
      const list = activeRelays
        .map(r => ({ domain: normDomain(r.domain), state: r.state }))
        .filter(r => r.domain);
      if (list.length < 2) return null;
      const source = normDomain(sendDomain) || list[0].domain;
      const sourceEntry = list.find(r => r.domain === source);
      if (!sourceEntry || sourceEntry.state !== "ok") return null;

      for (const r of list) {
        if (r.domain === source) continue;
        // Only canary relays whose IMAP looks green (silent failure target).
        if (r.state !== "ok") continue;
        const rec = ensure(r.domain, now);
        if (!rec) continue;
        if (now - rec.lastObservedAt < staleAfterMs) continue;
        if (rec.lastProbeAt && now - rec.lastProbeAt < intervalMs) continue;
        return { sourceDomain: source, targetDomain: r.domain };
      }
      return null;
    },

    markProbeStarted(sourceDomain, targetDomain, now = Date.now()) {
      const src = normDomain(sourceDomain);
      const dst = normDomain(targetDomain);
      if (!src || !dst || src === dst) return;
      const rec = ensure(dst, now);
      if (rec) rec.lastProbeAt = now;
      pending = { sourceDomain: src, targetDomain: dst, startedAt: now, smtpConfirmedAt: null };
    },

    onSmtpSent(sourceDomain, now = Date.now()) {
      if (!pending) return false;
      const src = normDomain(sourceDomain);
      if (src && src !== pending.sourceDomain) return false;
      if (pending.smtpConfirmedAt == null) {
        pending.smtpConfirmedAt = now;
        return true;
      }
      return false;
    },

    onDeliveryObserved(domain = "", now = Date.now()) {
      const d = normDomain(domain);
      let changed = false;
      if (d) {
        const rec = ensure(d, now);
        if (rec) {
          rec.lastObservedAt = now;
          if (rec.degraded) {
            rec.degraded = false;
            changed = true;
          }
        }
        if (pending && pending.targetDomain === d) {
          pending = null;
        }
        return changed;
      }
      // Account-global receive event (e.g. IncomingMsgBunch after SMTP confirmed):
      // resolves the in-flight canary target and refreshes its observed time.
      if (pending && pending.smtpConfirmedAt != null) {
        const rec = ensure(pending.targetDomain, now);
        if (rec) {
          rec.lastObservedAt = now;
          if (rec.degraded) {
            rec.degraded = false;
            changed = true;
          }
        }
        pending = null;
      }
      return changed;
    },

    evaluateTimeouts(now = Date.now()) {
      if (!pending) return [];
      if (pending.smtpConfirmedAt != null) {
        if (now - pending.smtpConfirmedAt >= timeoutMs) {
          const dst = pending.targetDomain;
          const rec = ensure(dst, now);
          pending = null;
          if (rec && !rec.degraded) {
            rec.degraded = true;
            return [dst];
          }
        }
        return [];
      }
      // A's SMTP send never succeeded — abandon without blaming B.
      if (now - pending.startedAt >= timeoutMs * 2) {
        pending = null;
      }
      return [];
    },

    isDegraded(domain) {
      const rec = relays.get(normDomain(domain));
      return !!rec?.degraded;
    },

    getPending() {
      return pending ? { ...pending } : null;
    },

    reset() {
      relays.clear();
      pending = null;
    },
  };
}
