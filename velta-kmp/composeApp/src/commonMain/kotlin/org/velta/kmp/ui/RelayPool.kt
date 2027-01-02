package org.velta.kmp.ui

import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlin.math.abs
import kotlin.math.pow

/**
 * #1056: Smart relay pool — 2 active (primary + backup) + up to 8 suspended
 * standby relays with local per-device karma failover, offline gating,
 * anti-flapping hysteresis/cooldown, short swap-out drain window, and
 * 3-6 day background keepalive/straggler-drain sweeps.
 *
 * Pure, deterministic state machine mirroring app/js/relay-pool.js.
 */

const val MAX_ACTIVE_RELAYS = 2
const val MAX_STANDBY_RELAYS = 8
const val MAX_POOL_RELAYS = MAX_ACTIVE_RELAYS + MAX_STANDBY_RELAYS

const val MIN_KARMA = -100.0
const val MAX_KARMA = 100.0
const val KARMA_HALF_LIFE_MS = 12L * 60 * 60 * 1000
const val FAILOVER_KARMA_THRESHOLD = -15.0
const val SWAP_HYSTERESIS_MARGIN = 10.0
const val SWAP_COOLDOWN_MS = 5L * 60 * 1000
const val DRAIN_WINDOW_MS = 20L * 1000

const val KEEPALIVE_MIN_MS = 3L * 24 * 60 * 60 * 1000
const val KEEPALIVE_MAX_MS = 6L * 24 * 60 * 60 * 1000
const val KEEPALIVE_WINDOW_MS = 20L * 1000

const val RELAY_POOL_PREF_PREFIX = "velta-relay-pool:"

// Discrete event impulses; continuous states accrue per hour (mirror relay-pool.js).
val KARMA_DELTAS: Map<String, Double> = mapOf(
    "send_ok" to 5.0,
)

val KARMA_RATES_PER_HOUR: Map<String, Double> = mapOf(
    "uptime" to 4.0,
    "delayed" to -10.0,
    "degraded" to -20.0,
    "unreachable" to -30.0,
    "offline" to -40.0,
    "down" to -40.0,
)

const val KARMA_MAX_ACCRUAL_MS = 15L * 60 * 1000
const val PROBATION_CLEAN_REQUIRED = 2
const val CLEAN_STREAK_MIN_GAP_MS = 30L * 1000
const val GRADUATION_PROBE_GAP_MS = 60L * 1000
const val NET_TRANSITION_FREEZE_MS = 15L * 1000
const val CORE_KARMA_SCALE = 10.0

private val LEVEL_SIGNAL_BY_STATE: Map<String, String> = mapOf(
    "ok" to "uptime",
    "delayed" to "delayed",
    "degraded" to "degraded",
    "unreachable" to "unreachable",
    "offline" to "offline",
    "down" to "down",
)

private val UNHEALTHY_STATES = setOf("down", "offline", "unreachable", "degraded", "error")
private val HARD_FAIL_STATES = setOf("down", "offline", "unreachable", "error")

private val poolJson = Json { ignoreUnknownKeys = true; encodeDefaults = true }

fun normRelayAddr(addr: String?): String = (addr ?: "").trim().lowercase()

fun relayDomainOf(addr: String?): String {
    val s = normRelayAddr(addr)
    val at = s.lastIndexOf('@')
    return if (at >= 0) s.substring(at + 1) else s
}

/** Deterministic FNV-1a 32-bit hash mapped into [KEEPALIVE_MIN_MS, KEEPALIVE_MAX_MS]. */
fun keepaliveIntervalFor(addr: String): Long {
    val s = normRelayAddr(addr)
    var h = 0x811c9dc5u
    for (ch in s) {
        h = h xor ch.code.toUInt()
        h *= 0x01000193u
    }
    val span = (KEEPALIVE_MAX_MS - KEEPALIVE_MIN_MS).toULong()
    return KEEPALIVE_MIN_MS + (h.toULong() % (span + 1uL)).toLong()
}

fun clampKarma(v: Double): Double =
    if (v.isNaN() || v.isInfinite()) 0.0 else v.coerceIn(MIN_KARMA, MAX_KARMA)

fun decayKarma(karma: Double, elapsedMs: Long, halfLifeMs: Long = KARMA_HALF_LIFE_MS): Double {
    if (karma.isNaN() || karma == 0.0) return 0.0
    if (elapsedMs <= 0L || halfLifeMs <= 0L) return clampKarma(karma)
    val decayed = karma * 0.5.pow(elapsedMs.toDouble() / halfLifeMs.toDouble())
    return if (abs(decayed) < 0.01) 0.0 else clampKarma(decayed)
}

@Serializable
data class RelayPoolEntry(
    val karma: Double = 0.0,
    val lastUpdatedAt: Long = 0L,
    val lastKeepaliveAt: Long = 0L,
    val keepaliveIntervalMs: Long = KEEPALIVE_MIN_MS,
    val pinned: Boolean = false,
    val manualDisabled: Boolean = false,
    val drainingUntil: Long? = null,
    val keepaliveUntil: Long? = null,
    val cleanStreak: Int = 0,
    val lastCleanAt: Long = 0L,
)

@Serializable
data class RelayPoolState(
    val version: Int = 1,
    /** Opt-in default OFF until user enables Smart Relay Pool. */
    val enabled: Boolean = false,
    val activeAddrs: List<String> = emptyList(),
    val lastSwapAt: Long = 0L,
    val relays: Map<String, RelayPoolEntry> = emptyMap(),
    val createdAt: Long = 0L,
)

data class RelayObservation(
    val addr: String,
    val enabled: Boolean = true,
    val state: String? = null,
    val probeOk: Boolean? = null,
    val sending: Boolean = false,
    /** Core `ui.velta.karma` score s (-1000..1000) once n >= 3, else null. */
    val coreKarma: Double? = null,
)

data class RelayPoolAction(
    val type: String, // "enable" | "disable"
    val addr: String,
    val reason: String, // "cap" | "failover" | "drain_complete" | "keepalive_start" | "keepalive_end"
)

data class RelaySwapEvent(
    val outAddr: String,
    val inAddr: String,
    val reason: String,
    val draining: Boolean,
)

data class RelayPoolReconcileResult(
    val state: RelayPoolState,
    val activeAddrs: List<String>,
    val standbyAddrs: List<String>,
    val drainingAddrs: List<String>,
    val keepaliveAddrs: List<String>,
    val actions: List<RelayPoolAction>,
    val swapped: RelaySwapEvent?,
    val offline: Boolean,
)

data class StatusBarRelaySlice<T>(
    val segments: List<T>,
    val standbyCount: Int,
    val standbyAddrs: List<String>,
)

fun createRelayEntry(addr: String, nowMs: Long = 0L): RelayPoolEntry =
    RelayPoolEntry(
        karma = 0.0,
        lastUpdatedAt = nowMs,
        lastKeepaliveAt = nowMs,
        keepaliveIntervalMs = keepaliveIntervalFor(addr),
    )

fun serializeRelayPoolState(state: RelayPoolState): String =
    poolJson.encodeToString(state)

fun parseRelayPoolState(raw: String?): RelayPoolState {
    if (raw.isNullOrBlank()) return RelayPoolState()
    return runCatching {
        val parsed = poolJson.decodeFromString<RelayPoolState>(raw)
        val cleanRelays = parsed.relays.entries.mapNotNull { (k, v) ->
            val key = normRelayAddr(k)
            if (key.isEmpty()) null else key to v.copy(
                karma = clampKarma(v.karma),
                keepaliveIntervalMs = if (v.keepaliveIntervalMs in KEEPALIVE_MIN_MS..KEEPALIVE_MAX_MS) {
                    v.keepaliveIntervalMs
                } else {
                    keepaliveIntervalFor(key)
                },
                cleanStreak = v.cleanStreak.coerceIn(0, PROBATION_CLEAN_REQUIRED),
                lastCleanAt = maxOf(0L, v.lastCleanAt),
            )
        }.toMap()
        parsed.copy(
            version = 1,
            activeAddrs = parsed.activeAddrs.map(::normRelayAddr).filter { it.isNotEmpty() },
            relays = cleanRelays,
        )
    }.getOrDefault(RelayPoolState())
}

/**
 * Offline gating: true when device is offline or all >=2 active relays fail
 * simultaneously without any healthy relay or probe.
 */
fun isDeviceOffline(activeObservations: List<RelayObservation>, onlineHint: Boolean = true): Boolean {
    if (!onlineHint) return true
    if (activeObservations.size < 2) return false
    val anyHealthy = activeObservations.any { it.state == "ok" || it.probeOk == true }
    if (anyHealthy) return false
    return activeObservations.all { (it.state in HARD_FAIL_STATES) || it.probeOk == false }
}

fun poolOnlineHint(online: Boolean, lastTransitionAt: Long = 0L, nowMs: Long = 0L): Boolean {
    if (!online) return false
    if (lastTransitionAt > 0L) {
        val dt = nowMs - lastTransitionAt
        if (dt in 0L until NET_TRANSITION_FREEZE_MS) return false
    }
    return true
}

/**
 * Clean observation for probation: core IMAP ok and probe not failing.
 * coreKarma is deliberately not consulted: a paused standby is not sent
 * through, so a stale negative SMTP score could otherwise hold it at
 * cleanStreak 0 for hours. coreKarma still drives ranking via effectiveKarma.
 */
fun isCleanObservation(obs: RelayObservation?): Boolean =
    obs != null && obs.state == "ok" && obs.probeOk != false

/**
 * Unknown observation: no connectivity state and no failed probe (e.g. a
 * paused cold standby, which is absent from the connectivity page). It is
 * neither clean nor a failure, so probation keeps the stored streak.
 */
fun isUnknownObservation(obs: RelayObservation?): Boolean =
    obs != null && obs.state == null && obs.probeOk != false

fun effectiveKarma(entry: RelayPoolEntry, obs: RelayObservation?): Double {
    val core = obs?.coreKarma
    if (core != null && core.isFinite()) {
        return clampKarma((entry.karma + clampKarma(core / CORE_KARMA_SCALE)) / 2.0)
    }
    return entry.karma
}

private fun promotionTier(obs: RelayObservation, entry: RelayPoolEntry): Int {
    val graduated = entry.cleanStreak >= PROBATION_CLEAN_REQUIRED
    if (isCleanObservation(obs)) {
        return if (graduated) 0 else 1
    }
    val dead = obs.state in UNHEALTHY_STATES || obs.probeOk == false
    if (dead) return 3
    // A paused/unknown standby that already graduated keeps proven priority;
    // brand-new unprobed standbys (cleanStreak < 2) stay in the unknown tier.
    if (isUnknownObservation(obs) && graduated) return 0
    return 2
}

private fun applyKarmaSignalToEntry(
    entry: RelayPoolEntry,
    signal: String?,
    nowMs: Long,
    online: Boolean,
    allActiveFailing: Boolean,
): RelayPoolEntry {
    val elapsed = if (entry.lastUpdatedAt > 0L) maxOf(0L, nowMs - entry.lastUpdatedAt) else 0L
    var karma = decayKarma(entry.karma, elapsed)
    val suppressPenalty = !online || allActiveFailing

    val eventDelta = signal?.let { KARMA_DELTAS[it] }
    if (eventDelta != null && !(eventDelta < 0.0 && suppressPenalty)) {
        karma = clampKarma(karma + eventDelta)
    }

    val levelRate = signal?.let { KARMA_RATES_PER_HOUR[it] }
    if (levelRate != null && !(levelRate < 0.0 && suppressPenalty) && elapsed > 0L) {
        val accrualMs = minOf(elapsed, KARMA_MAX_ACCRUAL_MS)
        karma = clampKarma(karma + levelRate * (accrualMs.toDouble() / 3_600_000.0))
    }

    return entry.copy(karma = karma, lastUpdatedAt = maxOf(entry.lastUpdatedAt, nowMs))
}

fun recordKarmaSignal(
    state: RelayPoolState,
    addr: String,
    signal: String,
    nowMs: Long,
    online: Boolean = true,
    allActiveFailing: Boolean = false,
): RelayPoolState {
    val key = normRelayAddr(addr)
    if (key.isEmpty() || (KARMA_DELTAS[signal] == null && KARMA_RATES_PER_HOUR[signal] == null)) return state

    val entry = state.relays[key] ?: createRelayEntry(key, nowMs)
    val updated = applyKarmaSignalToEntry(entry, signal, nowMs, online, allActiveFailing)
    return state.copy(relays = state.relays + (key to updated))
}

fun resetPoolKarma(state: RelayPoolState, nowMs: Long = 0L): RelayPoolState =
    state.copy(relays = state.relays.mapValues { (_, v) -> v.copy(karma = 0.0, lastUpdatedAt = nowMs) })

fun finishKeepalive(state: RelayPoolState, addr: String, nowMs: Long = 0L): RelayPoolState {
    val key = normRelayAddr(addr)
    val entry = state.relays[key] ?: return state
    val updated = entry.copy(
        keepaliveUntil = null,
        lastKeepaliveAt = if (nowMs > 0L) nowMs else entry.lastKeepaliveAt,
    )
    return state.copy(relays = state.relays + (key to updated))
}

fun manualPromote(
    state: RelayPoolState,
    addr: String,
    relays: List<RelayObservation>,
    nowMs: Long,
    maxActive: Int = MAX_ACTIVE_RELAYS,
): RelayPoolReconcileResult {
    val key = normRelayAddr(addr)
    if (key.isEmpty()) return reconcilePool(state, relays, nowMs, maxActive = maxActive, allowAutoSwap = false)

    val map = state.relays.toMutableMap()
    val existing = map[key] ?: createRelayEntry(key, nowMs)
    map[key] = existing.copy(
        pinned = true,
        manualDisabled = false,
        drainingUntil = null,
        keepaliveUntil = null,
        lastKeepaliveAt = nowMs,
    )
    val active = state.activeAddrs.toMutableList()
    if (key !in active) active.add(key)

    while (active.size > maxActive) {
        val candidates = active.filter { it != key }
        val unpinned = candidates.filter { map[it]?.pinned != true }
        val pool = if (unpinned.isNotEmpty()) unpinned else candidates
        val victim = pool.minByOrNull { map[it]?.karma ?: 0.0 } ?: break
        active.remove(victim)
        map[victim]?.let { map[victim] = it.copy(pinned = false) }
    }

    return reconcilePool(
        state.copy(activeAddrs = active, relays = map),
        relays,
        nowMs,
        maxActive = maxActive,
        allowAutoSwap = false,
    )
}

fun manualToggle(
    state: RelayPoolState,
    addr: String,
    enabled: Boolean,
    relays: List<RelayObservation>,
    nowMs: Long,
    maxActive: Int = MAX_ACTIVE_RELAYS,
    keepaliveWindowMs: Long = KEEPALIVE_WINDOW_MS,
): RelayPoolReconcileResult {
    val key = normRelayAddr(addr)
    if (key.isEmpty()) return reconcilePool(state, relays, nowMs, maxActive = maxActive, allowAutoSwap = false)

    val map = state.relays.toMutableMap()
    val existing = map[key] ?: createRelayEntry(key, nowMs)
    if (!enabled) {
        map[key] = existing.copy(
            manualDisabled = true,
            pinned = false,
            drainingUntil = null,
            keepaliveUntil = null,
        )
        return reconcilePool(
            state.copy(activeAddrs = state.activeAddrs.filter { it != key }, relays = map),
            relays,
            nowMs,
            maxActive = maxActive,
            allowAutoSwap = false,
        )
    }

    // Enable only re-enables (manualDisabled = false), never evicting a healthy
    // active relay. A standby stays enabled for one warm keepalive window so
    // step 8 doesn't re-pause it on the very next sync while keeping 2 active.
    map[key] = existing.copy(
        manualDisabled = false,
        drainingUntil = null,
        keepaliveUntil = nowMs + keepaliveWindowMs,
        lastKeepaliveAt = nowMs,
    )
    return reconcilePool(
        state.copy(relays = map),
        relays,
        nowMs,
        maxActive = maxActive,
        keepaliveWindowMs = keepaliveWindowMs,
        allowAutoSwap = false,
    )
}

fun manualUnpin(state: RelayPoolState, addr: String): RelayPoolState {
    val key = normRelayAddr(addr)
    val entry = state.relays[key] ?: return state
    return state.copy(relays = state.relays + (key to entry.copy(pinned = false)))
}

fun reconcilePool(
    state: RelayPoolState,
    relays: List<RelayObservation>,
    nowMs: Long,
    online: Boolean = true,
    maxActive: Int = MAX_ACTIVE_RELAYS,
    maxStandby: Int = MAX_STANDBY_RELAYS,
    cooldownMs: Long = SWAP_COOLDOWN_MS,
    hysteresisMargin: Double = SWAP_HYSTERESIS_MARGIN,
    drainWindowMs: Long = DRAIN_WINDOW_MS,
    keepaliveWindowMs: Long = KEEPALIVE_WINDOW_MS,
    allowAutoSwap: Boolean = true,
): RelayPoolReconcileResult {
    val byKey = LinkedHashMap<String, RelayObservation>()
    for (r in relays) {
        val k = normRelayAddr(r.addr)
        if (k.isNotEmpty() && k !in byKey) {
            // Paused cold standby absent from the connectivity page is not
            // probed while parked: cached probeOk == false is stale. Treat
            // probe as unmeasured; enabled relays keep probeOk unchanged.
            byKey[k] = if (!r.enabled && r.state == null) r.copy(probeOk = null) else r
        }
    }
    val order = byKey.keys.toList()
    val map = state.relays.toMutableMap()

    val priorActiveObs = state.activeAddrs
        .filter { it in byKey && map[it]?.manualDisabled == false }
        .mapNotNull { byKey[it] }
    val allActiveFailing = priorActiveObs.size >= 2 && priorActiveObs.all {
        (it.state in HARD_FAIL_STATES) || it.probeOk == false
    }

    for (k in order) {
        val existing = map[k] ?: createRelayEntry(k, nowMs)
        val r = byKey[k]!!
        val levelSignal = LEVEL_SIGNAL_BY_STATE[r.state] ?: if (r.probeOk == false) "unreachable" else null
        val updated = applyKarmaSignalToEntry(existing, levelSignal, nowMs, online, allActiveFailing)

        var cleanStreak = 0
        var lastCleanAt = 0L
        if (isCleanObservation(r)) {
            cleanStreak = existing.cleanStreak
            lastCleanAt = existing.lastCleanAt
            val sinceLastClean = nowMs - lastCleanAt
            if (!(lastCleanAt > 0L && sinceLastClean in 0L until CLEAN_STREAK_MIN_GAP_MS)) {
                cleanStreak = minOf(PROBATION_CLEAN_REQUIRED, cleanStreak + 1)
                lastCleanAt = nowMs
            }
        } else if (isUnknownObservation(r) || (r.state == "connecting" && r.probeOk != false)) {
            // Paused cold standby (unknown) or transient IMAP "connecting" with
            // no failed probe: keep earned streak, do not reset on churn.
            cleanStreak = existing.cleanStreak
            lastCleanAt = existing.lastCleanAt
        }
        map[k] = updated.copy(
            lastKeepaliveAt = if (existing.lastKeepaliveAt == 0L) nowMs else existing.lastKeepaliveAt,
            cleanStreak = cleanStreak,
            lastCleanAt = lastCleanAt,
        )
    }

    val active = state.activeAddrs.filter { it in byKey }.toMutableList()

    if (!state.enabled || order.isEmpty()) {
        val enabledList = order.filter { byKey[it]!!.enabled }
        val disabledList = order.filter { !byKey[it]!!.enabled }
        return RelayPoolReconcileResult(
            state = state.copy(activeAddrs = active, relays = map),
            activeAddrs = enabledList.map { byKey[it]!!.addr },
            standbyAddrs = disabledList.map { byKey[it]!!.addr },
            drainingAddrs = emptyList(),
            keepaliveAddrs = emptyList(),
            actions = emptyList(),
            swapped = null,
            offline = !online,
        )
    }

    active.removeAll { map[it]!!.manualDisabled }

    // The core's send pin is attribution, not health ("retry via another
    // relay" writes it with no reachability check), so the auto-insert must
    // not trust it blindly: an unhealthy sending relay stays in standby and
    // can only enter the active set through the karma-sorted fill below.
    val sendingKey = order.firstOrNull { byKey[it]!!.sending && !map[it]!!.manualDisabled }
    val sendingHealthy = sendingKey != null &&
        byKey[sendingKey]!!.enabled &&
        byKey[sendingKey]!!.state != null &&
        byKey[sendingKey]!!.state !in UNHEALTHY_STATES &&
        byKey[sendingKey]!!.probeOk != false
    if (sendingKey != null && sendingHealthy && sendingKey !in active && active.size < maxActive) {
        active.add(0, sendingKey)
    }

    if (active.size < maxActive) {
        val eligible = order
            .filter { it !in active && !map[it]!!.manualDisabled }
            .sortedWith(
                compareByDescending<String> { map[it]!!.pinned }
                    .thenByDescending { byKey[it]!!.enabled }
                    // Probation tiers: proven-clean > probation-clean >
                    // unknown/non-clean > unhealthy (never leaves a slot empty).
                    .thenBy { promotionTier(byKey[it]!!, map[it]!!) }
                    .thenByDescending { effectiveKarma(map[it]!!, byKey[it]) }
                    .thenBy { order.indexOf(it) },
            )
        for (k in eligible) {
            if (active.size >= maxActive) break
            active.add(k)
        }
    }

    if (active.size > maxActive) {
        val ranked = active.sortedWith(
            compareByDescending<String> { map[it]!!.pinned }
                .thenByDescending { it == sendingKey && sendingHealthy }
                .thenByDescending { effectiveKarma(map[it]!!, byKey[it]) }
                .thenBy { active.indexOf(it) },
        )
        active.clear()
        active.addAll(ranked.take(maxActive))
    }

    for (k in active) {
        map[k] = map[k]!!.copy(drainingUntil = null, keepaliveUntil = null, lastKeepaliveAt = nowMs)
    }

    val activeObs = active.map { byKey[it]!! }
    val offline = isDeviceOffline(activeObs, online)

    var lastSwapAt = state.lastSwapAt
    var swapped: RelaySwapEvent? = null
    val swappedInKeys = HashSet<String>()
    val swappedOutKeys = HashSet<String>()
    val standbyPool = order
        .filter { it !in active && !map[it]!!.manualDisabled }
        .take(maxStandby)

    fun sortedHealthyStandbys(): List<String> =
        standbyPool
            .filter { k ->
                if (k in swappedInKeys || k in active) return@filter false
                val r = byKey[k]!!
                val knownUnhealthy = (r.state in UNHEALTHY_STATES) || r.probeOk == false
                !knownUnhealthy && map[k]!!.cleanStreak >= PROBATION_CLEAN_REQUIRED
            }
            .sortedWith(
                compareByDescending<String> { effectiveKarma(map[it]!!, byKey[it]) }
                    .thenBy { order.indexOf(it) },
            )

    fun applySwap(outKey: String, inKey: String): Boolean {
        val idx = active.indexOf(outKey)
        if (idx < 0) return false
        val outRelay = byKey[outKey]!!
        val outEntry = map[outKey]!!
        val stillReachable = (outRelay.state !in HARD_FAIL_STATES) && outRelay.probeOk != false
        active[idx] = inKey
        lastSwapAt = nowMs
        map[inKey] = map[inKey]!!.copy(
            lastKeepaliveAt = nowMs,
            keepaliveUntil = null,
            drainingUntil = null,
        )
        map[outKey] = outEntry.copy(
            drainingUntil = if (stillReachable) nowMs + drainWindowMs else null,
        )
        swappedInKeys.add(inKey)
        swappedOutKeys.add(outKey)
        if (swapped == null) {
            swapped = RelaySwapEvent(
                outAddr = outRelay.addr,
                inAddr = byKey[inKey]!!.addr,
                reason = outRelay.state ?: "karma",
                draining = stillReachable,
            )
        }
        return true
    }

    if (allowAutoSwap && !offline && standbyPool.isNotEmpty()) {
        // 5a. Hard-down unpinned actives: bypass cooldown + margin, swap all
        // concurrently hard-down actives in one pass to distinct standbys.
        val hardFailActives = active
            .filter { !map[it]!!.pinned }
            .filter { k ->
                val r = byKey[k]!!
                (r.state in HARD_FAIL_STATES) || r.probeOk == false
            }
            .sortedWith(
                compareBy<String> { effectiveKarma(map[it]!!, byKey[it]) }
                    .thenBy { order.indexOf(it) },
            )
        for (outKey in hardFailActives) {
            if (outKey !in active) continue
            val inKey = sortedHealthyStandbys().firstOrNull() ?: break
            applySwap(outKey, inKey)
        }

        // 5b. Remaining soft/karma failover: one per pass, cooldown + margin.
        val cooldownOk = lastSwapAt == 0L || (nowMs - lastSwapAt) >= cooldownMs
        if (cooldownOk) {
            val unhealthyActives = active
                .filter { !map[it]!!.pinned }
                .filter { k ->
                    val r = byKey[k]!!
                    val e = map[k]!!
                    (r.state in UNHEALTHY_STATES) || r.probeOk == false ||
                        effectiveKarma(e, r) <= FAILOVER_KARMA_THRESHOLD
                }
                .sortedBy { effectiveKarma(map[it]!!, byKey[it]) }

            if (unhealthyActives.isNotEmpty()) {
                val outKey = unhealthyActives.first()
                val outRelay = byKey[outKey]!!
                val outEntry = map[outKey]!!
                val inKey = sortedHealthyStandbys().firstOrNull()
                val outHardFail = (outRelay.state in HARD_FAIL_STATES) || outRelay.probeOk == false
                val karmaAllows = inKey != null && (
                    outHardFail ||
                    effectiveKarma(map[inKey]!!, byKey[inKey]) >=
                    effectiveKarma(outEntry, outRelay) + hysteresisMargin
                )
                if (inKey != null && karmaAllows) applySwap(outKey, inKey)
            }
        }
    }

    val drainCompleted = HashSet<String>()
    val keepaliveCompleted = HashSet<String>()
    for (k in order) {
        var e = map[k]!!
        if (e.drainingUntil != null && nowMs >= e.drainingUntil!!) {
            e = e.copy(drainingUntil = null)
            drainCompleted.add(k)
        }
        if (e.keepaliveUntil != null && nowMs >= e.keepaliveUntil!!) {
            e = e.copy(keepaliveUntil = null)
            keepaliveCompleted.add(k)
        }
        map[k] = e
    }

    val activeSet = active.toSet()
    val currentStandby = order
        .filter { it !in activeSet && !map[it]!!.manualDisabled }
        .take(maxStandby)

    val anyKeepaliveRunning = currentStandby.any { k ->
        val until = map[k]!!.keepaliveUntil
        until != null && nowMs < until
    }
    val keepaliveStarted = HashSet<String>()
    if (!offline && !anyKeepaliveRunning) {
        for (k in currentStandby) {
            val e = map[k]!!
            if (e.drainingUntil != null) continue
            val ungraduatedProbeDue = e.cleanStreak < PROBATION_CLEAN_REQUIRED &&
                (nowMs - e.lastKeepaliveAt) >= GRADUATION_PROBE_GAP_MS
            if (ungraduatedProbeDue || nowMs - e.lastKeepaliveAt >= e.keepaliveIntervalMs) {
                map[k] = e.copy(
                    keepaliveUntil = nowMs + keepaliveWindowMs,
                    lastKeepaliveAt = nowMs,
                )
                keepaliveStarted.add(k)
                break
            }
        }
    }

    val drainingAddrs = mutableListOf<String>()
    val keepaliveAddrs = mutableListOf<String>()
    val actions = mutableListOf<RelayPoolAction>()

    for (k in order) {
        val r = byKey[k]!!
        val e = map[k]!!
        val isActive = k in activeSet
        val isDraining = !isActive && e.drainingUntil != null && nowMs < e.drainingUntil!!
        val isKeepalive = !isActive && e.keepaliveUntil != null && nowMs < e.keepaliveUntil!!

        if (isDraining) drainingAddrs.add(r.addr)
        if (isKeepalive) keepaliveAddrs.add(r.addr)

        // Never auto-disable core send pin (`sending`) unless user toggled
        // pool manualDisabled; also re-enables a pool-paused pin.
        val shouldEnable = isActive || isDraining || isKeepalive || (r.sending && !e.manualDisabled)
        if (shouldEnable && !r.enabled) {
            val reason = when {
                k in keepaliveStarted || isKeepalive -> "keepalive_start"
                k in swappedInKeys -> "failover"
                else -> "cap"
            }
            actions.add(RelayPoolAction("enable", r.addr, reason))
        } else if (!shouldEnable && r.enabled) {
            val reason = when {
                k in drainCompleted -> "drain_complete"
                k in keepaliveCompleted -> "keepalive_end"
                k in swappedOutKeys -> "failover"
                else -> "cap"
            }
            actions.add(RelayPoolAction("disable", r.addr, reason))
        }
    }

    val standbyAddrs = order.filter { it !in activeSet }.map { byKey[it]!!.addr }

    return RelayPoolReconcileResult(
        state = state.copy(activeAddrs = active, lastSwapAt = lastSwapAt, relays = map),
        activeAddrs = active.map { byKey[it]!!.addr },
        standbyAddrs = standbyAddrs,
        drainingAddrs = drainingAddrs,
        keepaliveAddrs = keepaliveAddrs,
        actions = actions,
        swapped = swapped,
        offline = offline,
    )
}

/**
 * Pure helper for the 2-relay chat-list status bar:
 * slices segments to at most maxActive (2) active relays and computes
 * the standby count for the subtle "+N" badge/tooltip.
 */
fun <T> selectStatusBarSegments(
    segments: List<T>,
    domainOfSegment: (T) -> String?,
    activeAddrs: List<String> = emptyList(),
    standbyAddrs: List<String> = emptyList(),
    maxActive: Int = MAX_ACTIVE_RELAYS,
): StatusBarRelaySlice<T> {
    if (segments.isEmpty()) {
        return StatusBarRelaySlice(emptyList(), standbyAddrs.size, standbyAddrs)
    }
    val selected = if (activeAddrs.isNotEmpty()) {
        val activeDomains = activeAddrs.map(::relayDomainOf).filter { it.isNotEmpty() }.toSet()
        val matched = segments.filter { seg ->
            val d = relayDomainOf(domainOfSegment(seg))
            d.isNotEmpty() && d in activeDomains
        }
        if (matched.isNotEmpty()) matched.take(maxActive) else segments.take(maxActive)
    } else {
        segments.take(maxActive)
    }
    val standbyCount = if (standbyAddrs.isNotEmpty()) {
        standbyAddrs.size
    } else {
        maxOf(0, segments.size - selected.size)
    }
    return StatusBarRelaySlice(selected, standbyCount, standbyAddrs)
}
