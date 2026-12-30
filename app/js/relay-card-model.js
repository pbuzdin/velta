// Pure view-model helpers for the Relays modal (#1129).
// No DOM, storage or RPC side effects; labels live in app.js t() maps.

export const CORE_KARMA_SCALE = 10; // core ui.velta.karma s is -1000..1000; pool karma is -100..100

export function coreScoreToPoolScale(s) {
  if (!Number.isFinite(s)) return null;
  return Math.max(-100, Math.min(100, Math.round(s / CORE_KARMA_SCALE)));
}

export function cleanRelayAdmin(raw) {
  return String(raw || "").trim().replace(/^mailto:/i, "").trim();
}

function roundSize(s) {
  const n = Number(String(s).replace(",", "."));
  return String(n >= 10 ? Math.round(n) : Math.round(n * 10) / 10);
}

export function formatRelayQuota(quotaText) {
  const q = String(quotaText || "").trim();
  if (!q) return null;
  const pcts = [...q.matchAll(/(\d{1,3})\s*%/g)].map(x => Math.min(100, Number(x[1])));
  const pct = pcts.length ? pcts[0] : null;
  const m = q.match(/([\d]+(?:[.,]\d+)?)\s*([KMGT]i?B)\s+of\s+([\d]+(?:[.,]\d+)?)\s*([KMGT]i?B)\s+used/i);
  if (!m) {
    return { pct, label: q.replace(/\s*\d{1,3}\s*%/g, "").replace(/\s+/g, " ").trim().slice(0, 80) };
  }
  const label = m[2] === m[4]
    ? `${roundSize(m[1])} / ${roundSize(m[3])} ${m[2]}`
    : `${roundSize(m[1])} ${m[2]} / ${roundSize(m[3])} ${m[4]}`;
  return { pct, label };
}

export function classifyRelayError(raw) {
  if (raw == null || !String(raw).trim()) return null;
  const lower = String(raw).toLowerCase();
  const detail = String(raw).trim()
    .replace(/^send error:\s*/i, "")
    .replace(/^(permanent|transient|temporary):\s*/i, "");
  let kind = "other";
  if (/invalid from|from address.*(?:reject|denied|not allowed)|sender.*(?:rejected|not allowed|denied)/.test(lower)) kind = "invalid_from";
  else if (/\b535\b|authentication failed|auth failed|login failed|bad credentials/.test(lower)) kind = "auth";
  else if (/certificate|tls|ssl|handshake/.test(lower)) kind = "tls";
  else if (/timed?\s*out|timeout/.test(lower)) kind = "timeout";
  else if (/network is unreachable|host unreachable|connection refused|could not find dns|unreachable/.test(lower)) kind = "unreachable";
  else if (/transient:|temporary:|\b4\d\d\b/.test(lower)) kind = "temp_reject";
  else if (/permanent:|\b5\d\d\b/.test(lower)) kind = "perm_reject";
  const severe = kind === "invalid_from" || kind === "perm_reject" || kind === "auth";
  return { kind, detail, severe };
}

export function relayCapabilityItems(meta, pushKnown = false) {
  const m = meta || null;
  return [
    { key: "calls", on: !!m?.hasTurn },
    { key: "beam", on: !!m?.irohRelay },
    { key: "push", on: !!(m?.supportsPush || pushKnown) },
    { key: "idle", on: typeof m?.canIdle === "boolean" ? m.canIdle : null },
    { key: "web", on: null }, // C3 endpoint: caller's data-flag-w probe unhides the chip on success
  ];
}

const UNREACHABLE_STATES = new Set(["down", "offline", "unreachable"]);
const CONNECTING_STATES = new Set(["connecting", "delayed", "degraded"]);

export function relayCardState(input) {
  const poolManagedColdStandby = !!(input.poolManaged && !input.manualDisabled && input.enabled === false
    && !input.poolActive && !input.poolPinned && !input.poolDraining && !input.poolKeepalive);
  const userPaused = input.manualDisabled === true || (input.enabled === false && !poolManagedColdStandby);
  const err = userPaused ? null : classifyRelayError(input.lastErr);

  let statusKey = "receiving_ok";
  let tone = "ok";
  if (userPaused) {
    statusKey = "paused"; tone = "muted";
  } else if (UNREACHABLE_STATES.has(input.imapState)) {
    statusKey = "unreachable"; tone = input.imapState === "down" ? "danger" : "warn";
  } else if (err) {
    statusKey = "send_issue"; tone = err.severe ? "danger" : "warn";
  } else if (input.isVia) {
    statusKey = "sending_now"; tone = "ok";
  } else if (input.isSenderPin) {
    statusKey = "default_sender"; tone = "ok";
  } else if (CONNECTING_STATES.has(input.imapState)) {
    statusKey = "connecting"; tone = "warn";
  }

  let role = null;
  if (input.poolManaged && !userPaused) {
    if (input.poolDraining) role = { labelKey: "draining", dataRole: "standby" };
    else if (input.poolKeepalive) role = { labelKey: "keepalive", dataRole: "standby" };
    else if (input.poolActive && input.poolPinned) role = { labelKey: "kept_active", dataRole: "active" };
    else if (input.poolActive) role = { labelKey: "active", dataRole: "active" };
    else role = { labelKey: "standby", dataRole: "standby" };
  }

  const scaledCore = coreScoreToPoolScale(input.coreScore);
  const scoreNum = scaledCore != null
    ? scaledCore
    : (Number.isFinite(input.localKarma) ? Math.round(input.localKarma) : null);
  const score = scoreNum != null && scoreNum !== 0
    ? { text: scoreNum > 0 ? "+" + scoreNum : String(scoreNum), label: scoreNum }
    : null;

  const toggleKey = userPaused ? "resume" : poolManagedColdStandby ? "wake" : "pause";

  return {
    userPaused,
    poolManagedColdStandby,
    statusKey,
    tone,
    role,
    score,
    error: err,
    toggleKey,
    canSetSender: !input.isSenderPin && !userPaused,
  };
}
