package org.velta.kmp.ui

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.longOrNull

const val RELAY_HEALTH_STALE_SEC = 300L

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
 * [referenceNowSec] is the server's clock (from the HTTP Date header), falling
 * back to local time only when no Date header is present, so client clock skew
 * does not turn fresh files into false degraded readings.
 * Returns null for non-JSON or unrecognized schema (triggers fallback to `/`).
 */
fun parseRelayHealthJson(body: String, referenceNowSec: Long): RelayHealthParsed? {
    val obj = runCatching { Json.parseToJsonElement(body) as? JsonObject }.getOrNull() ?: return null
    val v = (obj["v"] as? JsonPrimitive)?.longOrNull ?: return null
    if (v != 1L) return null
    val rawStatus = (obj["status"] as? JsonPrimitive)?.takeIf { it.isString }?.content ?: return null
    if (rawStatus != "ok" && rawStatus != "degraded") return null
    val updatedAt = (obj["updated_at"] as? JsonPrimitive)?.longOrNull ?: return null
    if (updatedAt <= 0L) return null
    val effective = if (referenceNowSec - updatedAt > RELAY_HEALTH_STALE_SEC) "degraded" else rawStatus
    return RelayHealthParsed(effective, updatedAt)
}
