package org.velta.kmp.ui

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.longOrNull

const val RELAY_HEALTH_STALE_SEC = 300L
const val CANARY_INTERVAL_MS = 15 * 60 * 1000L
const val CANARY_STALE_AFTER_MS = 10 * 60 * 1000L
const val CANARY_TIMEOUT_MS = 90 * 1000L

data class RelayProbeResult(
    val reachable: Boolean,
    val health: String? = null,
    val updatedAt: Long? = null,
)

data class RelayHealthParsed(
    val status: String, // "ok" | "degraded"
    val updatedAt: Long,
)

/**
 * Parse /.well-known/velta-relay-health v1 JSON payload (#1055).
 * Treats updated_at older than 5 minutes as "degraded".
 * Returns null for non-JSON or unrecognized schema (triggers third-party fallback).
 */
fun parseRelayHealthJson(body: String, nowSec: Long): RelayHealthParsed? {
    val obj = runCatching { Json.parseToJsonElement(body) as? JsonObject }.getOrNull() ?: return null
    val v = (obj["v"] as? JsonPrimitive)?.longOrNull ?: return null
    if (v != 1L) return null
    val rawStatus = (obj["status"] as? JsonPrimitive)?.takeIf { it.isString }?.content ?: return null
    if (rawStatus != "ok" && rawStatus != "degraded") return null
    val updatedAt = (obj["updated_at"] as? JsonPrimitive)?.longOrNull ?: return null
    if (updatedAt <= 0L) return null
    val effective = if (nowSec - updatedAt > RELAY_HEALTH_STALE_SEC) "degraded" else rawStatus
    return RelayHealthParsed(effective, updatedAt)
}

data class CanaryPlan(val sourceDomain: String, val targetDomain: String)

data class CanaryPending(
    val sourceDomain: String,
    val targetDomain: String,
    val startedAt: Long,
    val smtpConfirmedAt: Long? = null,
)

/**
 * Pure client-side end-to-end relay self-canary state machine (#1055).
 *
 * Noise avoidance: active probes trigger Delta Chat core's built-in hidden
 * E2EE MultiDeviceSync message (re-writing mdns_enabled with its existing
 * value when bcc_self=1 && sync_msgs!=0). Core sends it to the blocked
 * self-chat with hidden=true and delivers it to every other active relay —
 * zero Saved Messages entries and zero notifications.
 */
class RelayCanaryState(
    private val intervalMs: Long = CANARY_INTERVAL_MS,
    private val staleAfterMs: Long = CANARY_STALE_AFTER_MS,
    private val timeoutMs: Long = CANARY_TIMEOUT_MS,
) {
    private data class Rec(
        var lastObservedAt: Long,
        var lastProbeAt: Long = 0L,
        var degraded: Boolean = false,
    )

    private val relays = HashMap<String, Rec>()
    private var pending: CanaryPending? = null

    private fun norm(d: String?): String = d?.trim()?.lowercase().orEmpty()

    private fun ensure(domain: String, now: Long): Rec? {
        val d = norm(domain)
        if (d.isEmpty()) return null
        return relays.getOrPut(d) { Rec(lastObservedAt = now) }
    }

    fun pickCanaryTarget(
        activeRelays: List<RelaySeg>,
        sendDomain: String?,
        now: Long,
        online: Boolean,
        syncEnabled: Boolean,
    ): CanaryPlan? {
        if (!syncEnabled || !online || pending != null) return null
        val list = activeRelays.mapNotNull { seg ->
            val d = norm(seg.domain)
            if (d.isEmpty()) null else d to seg.state
        }
        if (list.size < 2) return null
        val source = norm(sendDomain).ifEmpty { list.first().first }
        val sourceEntry = list.firstOrNull { it.first == source } ?: return null
        if (sourceEntry.second != "ok") return null

        for ((dom, st) in list) {
            if (dom == source || st != "ok") continue
            val rec = ensure(dom, now) ?: continue
            if (now - rec.lastObservedAt < staleAfterMs) continue
            if (rec.lastProbeAt > 0L && now - rec.lastProbeAt < intervalMs) continue
            return CanaryPlan(source, dom)
        }
        return null
    }

    fun markProbeStarted(sourceDomain: String, targetDomain: String, now: Long) {
        val src = norm(sourceDomain)
        val dst = norm(targetDomain)
        if (src.isEmpty() || dst.isEmpty() || src == dst) return
        ensure(dst, now)?.lastProbeAt = now
        pending = CanaryPending(src, dst, startedAt = now, smtpConfirmedAt = null)
    }

    fun onSmtpSent(sourceDomain: String?, now: Long): Boolean {
        val p = pending ?: return false
        val src = norm(sourceDomain)
        if (src.isNotEmpty() && src != p.sourceDomain) return false
        if (p.smtpConfirmedAt == null) {
            pending = p.copy(smtpConfirmedAt = now)
            return true
        }
        return false
    }

    fun onDeliveryObserved(domain: String?, now: Long): Boolean {
        val d = norm(domain)
        var changed = false
        if (d.isNotEmpty()) {
            val rec = ensure(d, now)
            if (rec != null) {
                rec.lastObservedAt = now
                if (rec.degraded) {
                    rec.degraded = false
                    changed = true
                }
            }
            if (pending?.targetDomain == d) pending = null
            return changed
        }
        val p = pending
        if (p != null && p.smtpConfirmedAt != null) {
            val rec = ensure(p.targetDomain, now)
            if (rec != null) {
                rec.lastObservedAt = now
                if (rec.degraded) {
                    rec.degraded = false
                    changed = true
                }
            }
            pending = null
        }
        return changed
    }

    fun evaluateTimeouts(now: Long): List<String> {
        val p = pending ?: return emptyList()
        val confirmed = p.smtpConfirmedAt
        if (confirmed != null) {
            if (now - confirmed >= timeoutMs) {
                val dst = p.targetDomain
                val rec = ensure(dst, now)
                pending = null
                if (rec != null && !rec.degraded) {
                    rec.degraded = true
                    return listOf(dst)
                }
            }
            return emptyList()
        }
        if (now - p.startedAt >= timeoutMs * 2) {
            pending = null
        }
        return emptyList()
    }

    fun isDegraded(domain: String?): Boolean = relays[norm(domain)]?.degraded == true

    fun getPending(): CanaryPending? = pending

    fun reset() {
        relays.clear()
        pending = null
    }
}
