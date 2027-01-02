package org.velta.kmp

import org.velta.kmp.core.liveSendPin
import org.velta.kmp.core.relayKarma
import org.velta.kmp.ui.*
import kotlin.math.abs
import kotlin.math.roundToInt
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class RelayPoolTest {
    private val dayMs = 24L * 60 * 60 * 1000
    private val baseNow = 1_700_000_000_000L

    private fun makeRelays(count: Int, overrides: Map<String, RelayObservation> = emptyMap()): List<RelayObservation> =
        (1..count).map { i ->
            val addr = "u@r$i.example"
            overrides[addr] ?: RelayObservation(
                addr = addr,
                enabled = true,
                state = "ok",
                probeOk = true,
                sending = i == 1,
            )
        }

    private fun withKarma(st: RelayPoolState, addr: String, karma: Double): RelayPoolState =
        st.copy(relays = st.relays + (addr to st.relays.getValue(addr).copy(karma = karma)))

    private fun graduatedState(relays: List<RelayObservation>, now: Long = baseNow): RelayPoolState {
        val first = reconcilePool(RelayPoolState(createdAt = now, enabled = true), relays, now).state
        return reconcilePool(first, relays, now + CLEAN_STREAK_MIN_GAP_MS + 1000).state
    }

    @Test
    fun capsActiveRelaysToTwoAndSuspendsStandby() {
        val res = reconcilePool(RelayPoolState(createdAt = baseNow, enabled = true), makeRelays(10), baseNow)
        assertEquals(MAX_ACTIVE_RELAYS, res.activeAddrs.size)
        assertEquals(MAX_STANDBY_RELAYS, res.standbyAddrs.size)
        assertEquals(listOf("u@r1.example", "u@r2.example"), res.activeAddrs)
        val disables = res.actions.filter { it.type == "disable" }
        assertEquals(8, disables.size)
        assertTrue(disables.all { it.reason == "cap" })
    }

    @Test
    fun karmaRewardsPenaltiesDegradedAndDecay() {
        var st = RelayPoolState(createdAt = baseNow, enabled = true)
        st = recordKarmaSignal(st, "u@r1.example", "send_ok", baseNow)
        st = recordKarmaSignal(st, "u@r1.example", "probe_ok", baseNow)
        st = recordKarmaSignal(st, "u@r1.example", "send_ok", baseNow)
        assertEquals(10.0, st.relays["u@r1.example"]!!.karma)

        var level = RelayPoolState(createdAt = baseNow, enabled = true)
        level = recordKarmaSignal(level, "u@r1.example", "degraded", baseNow)
        assertEquals(0.0, level.relays["u@r1.example"]!!.karma)
        level = recordKarmaSignal(level, "u@r1.example", "degraded", baseNow + 15 * 60_000)
        assertEquals(-5.0, level.relays["u@r1.example"]!!.karma)

        level = RelayPoolState(createdAt = baseNow, enabled = true)
        level = recordKarmaSignal(level, "u@r1.example", "uptime", baseNow)
        level = recordKarmaSignal(level, "u@r1.example", "down", baseNow + 15 * 60_000)
        assertEquals(-10.0, level.relays["u@r1.example"]!!.karma)

        assertEquals(-10, decayKarma(-20.0, KARMA_HALF_LIFE_MS).roundToInt())
        assertEquals(20, decayKarma(40.0, KARMA_HALF_LIFE_MS).roundToInt())

        for (i in 1..30) {
            level = recordKarmaSignal(level, "u@r1.example", "down", baseNow + (i + 1) * 15 * 60_000)
        }
        assertEquals(MIN_KARMA, level.relays["u@r1.example"]!!.karma)
        for (i in 0 until 60) st = recordKarmaSignal(st, "u@r2.example", "send_ok", baseNow)
        assertEquals(MAX_KARMA, st.relays["u@r2.example"]!!.karma)
    }

    @Test
    fun levelKarmaIsPollRateInvariantAndCapsSleepGaps() {
        val tEnd = baseNow + 10 * 60_000
        var frequent = recordKarmaSignal(RelayPoolState(createdAt = baseNow, enabled = true), "u@r1.example", "uptime", baseNow)
        for (i in 1..20) {
            frequent = recordKarmaSignal(frequent, "u@r1.example", "down", baseNow + i * 30_000)
        }
        var sparse = recordKarmaSignal(RelayPoolState(createdAt = baseNow, enabled = true), "u@r1.example", "uptime", baseNow)
        sparse = recordKarmaSignal(sparse, "u@r1.example", "down", tEnd)
        val kf = frequent.relays["u@r1.example"]!!.karma
        val ks = sparse.relays["u@r1.example"]!!.karma
        assertTrue(abs(kf - ks) < 0.1, "frequent $kf vs sparse $ks")
        assertTrue(ks > -7.0 && ks < -6.0, "10 min of down (-40/h) should be ~-6.67, got $ks")

        var repeated = sparse
        for (i in 0 until 50) repeated = recordKarmaSignal(repeated, "u@r1.example", "down", tEnd)
        assertEquals(ks, repeated.relays["u@r1.example"]!!.karma)

        val seeded = recordKarmaSignal(RelayPoolState(createdAt = baseNow, enabled = true), "u@r1.example", "uptime", baseNow)
        val slept = recordKarmaSignal(seeded, "u@r1.example", "down", baseNow + 8 * 60 * 60_000)
        assertEquals(-40.0 * (KARMA_MAX_ACCRUAL_MS.toDouble() / 3_600_000.0), slept.relays["u@r1.example"]!!.karma)

        for (deadKey in listOf("probe_ok", "canary_ok", "canary_fail", "imap_error", "smtp_error")) {
            assertNull(KARMA_RATES_PER_HOUR[deadKey])
            val out = recordKarmaSignal(sparse, "u@r1.example", deadKey, tEnd + 60_000)
            assertEquals(ks, out.relays["u@r1.example"]!!.karma)
            assertEquals(tEnd, out.relays["u@r1.example"]!!.lastUpdatedAt)
            assertNull(recordKarmaSignal(sparse, "u@new.example", deadKey, tEnd + 60_000).relays["u@new.example"])
        }
    }

    @Test
    fun poolOnlineHintTransitionAndSingleActiveGating() {
        assertFalse(poolOnlineHint(false, 0L, baseNow))
        assertTrue(poolOnlineHint(true, 0L, baseNow))
        assertFalse(poolOnlineHint(true, baseNow, baseNow + 5_000))
        assertTrue(poolOnlineHint(true, baseNow, baseNow + NET_TRANSITION_FREEZE_MS))

        val st = graduatedState(makeRelays(3))
        val bothDown = makeRelays(
            3,
            mapOf(
                "u@r1.example" to RelayObservation("u@r1.example", true, "down", false, true),
                "u@r2.example" to RelayObservation("u@r2.example", true, "down", false, false),
            ),
        )
        val tTrans = baseNow + 120_000
        val during = reconcilePool(
            st,
            bothDown,
            tTrans,
            online = poolOnlineHint(true, tTrans - 1000, tTrans),
        )
        assertTrue(during.offline)
        assertNull(during.swapped)
        assertTrue(during.state.relays["u@r1.example"]!!.karma > 0.0)

        val oneActive = reconcilePool(RelayPoolState(createdAt = baseNow, enabled = true), makeRelays(2), baseNow, maxActive = 1).state
        val singleDown = makeRelays(
            2,
            mapOf("u@r1.example" to RelayObservation("u@r1.example", true, "down", false, true)),
        )
        val singleFail = reconcilePool(
            oneActive,
            singleDown,
            baseNow + 60_000,
            online = poolOnlineHint(true, 0L, baseNow + 60_000),
            maxActive = 1,
        )
        assertFalse(singleFail.offline)
        assertTrue(singleFail.state.relays["u@r1.example"]!!.karma < 0.0)

        val singleOffline = reconcilePool(oneActive, singleDown, baseNow + 60_000, online = false, maxActive = 1)
        assertTrue(singleOffline.offline)
        assertEquals(0.0, singleOffline.state.relays["u@r1.example"]!!.karma)
    }

    @Test
    fun offlineGatingPreventsPenaltiesAndSwaps() {
        var st = reconcilePool(RelayPoolState(createdAt = baseNow, enabled = true), makeRelays(4), baseNow).state
        val penOffline = recordKarmaSignal(st, "u@r1.example", "down", baseNow + 1000, online = false)
        assertEquals(0.0, penOffline.relays["u@r1.example"]!!.karma)

        val bothDown = makeRelays(
            4,
            mapOf(
                "u@r1.example" to RelayObservation("u@r1.example", true, "down", false, true),
                "u@r2.example" to RelayObservation("u@r2.example", true, "unreachable", false, false),
                "u@r3.example" to RelayObservation("u@r3.example", false, "ok", true, false),
                "u@r4.example" to RelayObservation("u@r4.example", false, "ok", true, false),
            ),
        )
        assertTrue(isDeviceOffline(listOf(bothDown[0], bothDown[1]), onlineHint = true))
        val res = reconcilePool(st, bothDown, baseNow + 1000, online = true)
        assertTrue(res.offline)
        assertNull(res.swapped)
        assertEquals(listOf("u@r1.example", "u@r2.example"), res.activeAddrs)
    }

    private fun flapObs(r1: RelayObservation? = null, r3: RelayObservation? = null): List<RelayObservation> = makeRelays(
        3,
        mapOf(
            "u@r1.example" to (r1 ?: RelayObservation("u@r1.example", true, "ok", true, true)),
            "u@r3.example" to (r3 ?: RelayObservation("u@r3.example", false, "ok", true, false)),
        ),
    )

    @Test
    fun hysteresisAndCooldownPreventFlapping() {
        var st = reconcilePool(RelayPoolState(createdAt = baseNow, enabled = true), flapObs(), baseNow).state
        st = reconcilePool(st, flapObs(), baseNow + 60_000).state
        assertEquals(2, st.relays["u@r3.example"]!!.cleanStreak)

        st = withKarma(st, "u@r1.example", -6.0)
        val noSwap = reconcilePool(
            st,
            flapObs(r1 = RelayObservation("u@r1.example", true, "degraded", true, true)),
            baseNow + 61_000,
        )
        assertNull(noSwap.swapped)

        val swapped = reconcilePool(
            withKarma(noSwap.state, "u@r1.example", -30.0),
            flapObs(r1 = RelayObservation("u@r1.example", true, "degraded", true, true)),
            baseNow + 62_000,
        )
        assertNotNull(swapped.swapped)
        assertEquals("u@r1.example", swapped.swapped!!.outAddr)
        assertEquals("u@r3.example", swapped.swapped!!.inAddr)
        assertTrue(swapped.swapped!!.draining)
        assertEquals(listOf("u@r3.example", "u@r2.example"), swapped.activeAddrs)

        // Soft failure inside cooldown stays blocked; hard-down bypasses cooldown.
        val softState = withKarma(swapped.state, "u@r3.example", -40.0)
        val blocked = reconcilePool(
            softState,
            makeRelays(
                3,
                mapOf(
                    "u@r1.example" to RelayObservation("u@r1.example", false, "ok", true, false),
                    "u@r3.example" to RelayObservation("u@r3.example", true, "degraded", true, false),
                ),
            ),
            baseNow + 92_000,
        )
        assertNull(blocked.swapped)

        // Self-contained graduated standby r1 (cleanStreak 2) while r3 active goes hard-down inside cooldown.
        val gradStandby = softState.copy(
            lastSwapAt = baseNow + 85_000,
            relays = softState.relays + ("u@r1.example" to softState.relays.getValue("u@r1.example").copy(cleanStreak = 2, lastCleanAt = baseNow + 60_000)),
        )
        val hardInCooldown = reconcilePool(
            gradStandby,
            makeRelays(
                3,
                mapOf(
                    "u@r1.example" to RelayObservation("u@r1.example", false, null, null, false),
                    "u@r3.example" to RelayObservation("u@r3.example", true, "down", false, false),
                ),
            ),
            baseNow + 92_000,
        )
        assertNotNull(hardInCooldown.swapped, "hard-down active swaps inside SWAP_COOLDOWN_MS")
        assertEquals("u@r3.example", hardInCooldown.swapped!!.outAddr)

        val cooledState = withKarma(withKarma(blocked.state, "u@r1.example", 10.0), "u@r3.example", -40.0)
        val afterCooldown = reconcilePool(
            cooledState,
            makeRelays(
                3,
                mapOf(
                    "u@r1.example" to RelayObservation("u@r1.example", true, "ok", true, true),
                    "u@r3.example" to RelayObservation("u@r3.example", true, "down", false, false),
                ),
            ),
            baseNow + 62_000 + SWAP_COOLDOWN_MS + 1000,
        )
        assertNotNull(afterCooldown.swapped)
        assertEquals("u@r3.example", afterCooldown.swapped!!.outAddr)
    }

    @Test
    fun shortDrainWindowOnSwapOut() {
        val warmObs = makeRelays(3, mapOf("u@r3.example" to RelayObservation("u@r3.example", false, "ok", true, false)))
        val st = withKarma(graduatedState(warmObs), "u@r1.example", -30.0)
        val tSwap = baseNow + 62_000
        val swapRes = reconcilePool(
            st,
            makeRelays(
                3,
                mapOf(
                    "u@r1.example" to RelayObservation("u@r1.example", true, "degraded", true, true),
                    "u@r3.example" to RelayObservation("u@r3.example", false, "ok", true, false),
                ),
            ),
            tSwap,
        )
        assertEquals(true, swapRes.swapped?.draining)
        assertEquals(listOf("u@r1.example"), swapRes.drainingAddrs)
        assertFalse(swapRes.actions.any { it.addr == "u@r1.example" && it.type == "disable" })
        assertTrue(swapRes.actions.any { it.addr == "u@r3.example" && it.type == "enable" && it.reason == "failover" })

        val afterDrain = reconcilePool(
            swapRes.state,
            makeRelays(
                3,
                mapOf(
                    "u@r1.example" to RelayObservation("u@r1.example", true, "degraded", true, false),
                    "u@r3.example" to RelayObservation("u@r3.example", true, "ok", true, false),
                ),
            ),
            tSwap + DRAIN_WINDOW_MS + 1,
        )
        assertEquals(emptyList(), afterDrain.drainingAddrs)
        assertEquals(
            listOf(RelayPoolAction("disable", "u@r1.example", "drain_complete")),
            afterDrain.actions.filter { it.addr == "u@r1.example" },
        )

        val st2 = withKarma(graduatedState(warmObs), "u@r1.example", -30.0)
        val hardSwap = reconcilePool(
            st2,
            makeRelays(
                3,
                mapOf(
                    "u@r1.example" to RelayObservation("u@r1.example", true, "down", false, false),
                    "u@r3.example" to RelayObservation("u@r3.example", false, "ok", true, false),
                ),
            ),
            baseNow + 62_000,
        )
        assertEquals(false, hardSwap.swapped?.draining)
        assertTrue(hardSwap.actions.any { it.addr == "u@r1.example" && it.type == "disable" && it.reason == "failover" })
    }

    @Test
    fun keepaliveSweepRunsEvery3To6DaysWithoutRotatingActive() {
        val interval = keepaliveIntervalFor("u@r3.example")
        assertTrue(interval in KEEPALIVE_MIN_MS..KEEPALIVE_MAX_MS)

        val standbyRelays = makeRelays(
            4,
            mapOf(
                "u@r3.example" to RelayObservation("u@r3.example", false, "ok", true, false),
                "u@r4.example" to RelayObservation("u@r4.example", false, "ok", true, false),
            ),
        )
        val init = reconcilePool(RelayPoolState(createdAt = baseNow, enabled = true), standbyRelays, baseNow)

        val tSweep = baseNow + 6 * dayMs + 1000
        val start = reconcilePool(init.state, standbyRelays, tSweep)
        assertEquals(listOf("u@r1.example", "u@r2.example"), start.activeAddrs)
        assertEquals(1, start.keepaliveAddrs.size)
        val sweeping = start.keepaliveAddrs.first()
        assertEquals(listOf(RelayPoolAction("enable", sweeping, "keepalive_start")), start.actions)

        val end = reconcilePool(
            start.state,
            makeRelays(
                4,
                mapOf(
                    "u@r3.example" to RelayObservation("u@r3.example", sweeping == "u@r3.example", "ok", true, false),
                    "u@r4.example" to RelayObservation("u@r4.example", sweeping == "u@r4.example", "ok", true, false),
                ),
            ),
            tSweep + KEEPALIVE_WINDOW_MS + 1,
        )
        assertTrue(end.actions.any { it.addr == sweeping && it.type == "disable" && it.reason == "keepalive_end" })
    }

    @Test
    fun manualOverrideSerializationAndStatusBarSlicing() {
        val relays = makeRelays(
            4,
            mapOf(
                "u@r3.example" to RelayObservation("u@r3.example", false, "ok", true, false),
                "u@r4.example" to RelayObservation("u@r4.example", false, "ok", true, false),
            ),
        )
        val init = reconcilePool(RelayPoolState(createdAt = baseNow, enabled = true), relays, baseNow).state
        val promoted = manualPromote(init, "u@r3.example", relays, baseNow + 1000)
        assertEquals(2, promoted.activeAddrs.size)
        assertTrue("u@r3.example" in promoted.activeAddrs)
        assertTrue(promoted.state.relays["u@r3.example"]!!.pinned)

        val toggledOff = manualToggle(promoted.state, "u@r2.example", false, relays, baseNow + 2000)
        assertTrue(toggledOff.state.relays["u@r2.example"]!!.manualDisabled)
        assertFalse("u@r2.example" in toggledOff.activeAddrs)

        val roundTrip = parseRelayPoolState(serializeRelayPoolState(toggledOff.state))
        assertEquals(toggledOff.state.activeAddrs, roundTrip.activeAddrs)

        val segs = listOf("r1.example", "r2.example", "r3.example", "r4.example")
        val slice = selectStatusBarSegments(
            segs,
            { it },
            activeAddrs = listOf("u@r2.example", "u@r4.example"),
            standbyAddrs = listOf("u@r1.example", "u@r3.example", "u@r5.example", "u@r6.example"),
        )
        assertEquals(listOf("r2.example", "r4.example"), slice.segments)
        assertEquals(4, slice.standbyCount)
    }

    @Test
    fun probationCleanStreakPersistenceAndSwapGating() {
        val t0 = baseNow
        val unknownR3 = makeRelays(
            3,
            mapOf("u@r3.example" to RelayObservation("u@r3.example", true, null, null, false)),
        )
        var st = reconcilePool(RelayPoolState(createdAt = t0, enabled = true), unknownR3, t0).state
        assertEquals(0, st.relays["u@r3.example"]!!.cleanStreak)

        val legacy = parseRelayPoolState("""{"relays":{"u@r3.example":{"karma":10}}}""")
        assertEquals(0, legacy.relays["u@r3.example"]!!.cleanStreak)
        assertEquals(0L, legacy.relays["u@r3.example"]!!.lastCleanAt)
        val junk = parseRelayPoolState("""{"relays":{"u@r3.example":{"cleanStreak":99,"lastCleanAt":-5}}}""")
        assertEquals(PROBATION_CLEAN_REQUIRED, junk.relays["u@r3.example"]!!.cleanStreak)
        assertEquals(0L, junk.relays["u@r3.example"]!!.lastCleanAt)

        val okR3 = makeRelays(3)
        st = reconcilePool(st, okR3, t0 + 10_000).state
        assertEquals(1, st.relays["u@r3.example"]!!.cleanStreak)
        st = reconcilePool(st, okR3, t0 + 20_000).state
        assertEquals(1, st.relays["u@r3.example"]!!.cleanStreak)

        val round = parseRelayPoolState(serializeRelayPoolState(st))
        assertEquals(1, round.relays["u@r3.example"]!!.cleanStreak)
        assertEquals(t0 + 10_000, round.relays["u@r3.example"]!!.lastCleanAt)

        val r1Down = makeRelays(
            3,
            mapOf(
                "u@r1.example" to RelayObservation("u@r1.example", true, "down", false, true),
                "u@r3.example" to RelayObservation("u@r3.example", true, "ok", true, false),
            ),
        )
        val stillProbation = reconcilePool(withKarma(st, "u@r1.example", -30.0), r1Down, t0 + 25_000)
        assertNull(stillProbation.swapped)
        assertFalse("u@r3.example" in stillProbation.activeAddrs)

        val probeFail = makeRelays(
            3,
            mapOf("u@r3.example" to RelayObservation("u@r3.example", true, "ok", false, false)),
        )
        val reset = reconcilePool(stillProbation.state, probeFail, t0 + 26_000)
        assertEquals(0, reset.state.relays["u@r3.example"]!!.cleanStreak)

        val afterOneClean = reconcilePool(reset.state, okR3, t0 + 60_000).state
        assertEquals(1, afterOneClean.relays["u@r3.example"]!!.cleanStreak)
        val manual = manualPromote(afterOneClean, "u@r3.example", okR3, t0 + 61_000)
        assertTrue("u@r3.example" in manual.activeAddrs)

        val grad = reconcilePool(
            stillProbation.state,
            okR3,
            t0 + 26_000 + CLEAN_STREAK_MIN_GAP_MS + 1000,
            allowAutoSwap = false,
        ).state
        assertEquals(2, grad.relays["u@r3.example"]!!.cleanStreak)
        val autoSwap = reconcilePool(
            withKarma(grad, "u@r1.example", -30.0),
            r1Down,
            t0 + 26_000 + CLEAN_STREAK_MIN_GAP_MS + 2000,
        )
        assertNotNull(autoSwap.swapped)
        assertEquals("u@r3.example", autoSwap.swapped!!.inAddr)
    }

    @Test
    fun autoSwapAcceptsGraduatedUnknownStateStandbyButNotProbationOrProbeFailed() {
        val warm = graduatedState(makeRelays(3))
        fun seed(streak: Int) = withKarma(warm, "u@r1.example", -40.0).let {
            it.copy(relays = it.relays + ("u@r3.example" to it.relays.getValue("u@r3.example").copy(cleanStreak = streak)))
        }
        val pausedDown = makeRelays(
            3,
            mapOf(
                "u@r1.example" to RelayObservation("u@r1.example", true, "down", false, true),
                "u@r3.example" to RelayObservation("u@r3.example", false, null, null, false),
            ),
        )
        val res = reconcilePool(seed(2), pausedDown, baseNow + 120_000)
        assertEquals("u@r3.example", res.swapped?.inAddr)
        assertEquals(2, res.state.relays["u@r3.example"]!!.cleanStreak)

        // Unknown and not graduated: still rejected.
        assertNull(reconcilePool(seed(1), pausedDown, baseNow + 120_000).swapped)

        // Enabled relay with failed probe (live failure signal): known-unhealthy, rejected.
        val probeFailed = reconcilePool(
            seed(2),
            makeRelays(
                3,
                mapOf(
                    "u@r1.example" to RelayObservation("u@r1.example", true, "down", false, true),
                    "u@r3.example" to RelayObservation("u@r3.example", true, null, false, false),
                ),
            ),
            baseNow + 120_000,
        )
        assertTrue(probeFailed.swapped?.inAddr != "u@r3.example")
    }

    @Test
    fun pausedColdStandbyKeepsCleanStreakWhileUnknownAndSwapsInWhenActiveGoesDown() {
        assertTrue(isUnknownObservation(RelayObservation("a", false, null, null)))
        assertTrue(isUnknownObservation(RelayObservation("a", false, null, true)))
        assertFalse(isUnknownObservation(RelayObservation("a", false, null, false)))
        assertFalse(isUnknownObservation(RelayObservation("a", true, "ok", true)))

        // r3 graduates while warm, then gets parked as a cold standby (paused in
        // core, absent from the connectivity page -> no state, no probe).
        var st = graduatedState(makeRelays(3))
        assertEquals(2, st.relays["u@r3.example"]!!.cleanStreak)
        val paused = makeRelays(3, mapOf("u@r3.example" to RelayObservation("u@r3.example", false, null, null, false)))
        for (i in 1..10) {
            st = reconcilePool(st, paused, baseNow + 60_000 + i * 60_000L).state
            assertEquals(2, st.relays["u@r3.example"]!!.cleanStreak, "unknown observation must preserve streak")
        }
        assertTrue(st.relays["u@r3.example"]!!.lastCleanAt > 0L)

        // A brief keepalive window (20 s < 30 s gap) gives one clean look; parking again keeps the streak.
        st = reconcilePool(
            st,
            makeRelays(3, mapOf("u@r3.example" to RelayObservation("u@r3.example", true, "ok", true, false))),
            baseNow + 800_000,
        ).state
        st = reconcilePool(st, paused, baseNow + 820_000).state
        assertEquals(2, st.relays["u@r3.example"]!!.cleanStreak)

        // Active r1 goes down -> paused graduated r3 swaps in on the first eligible reconcile.
        val down = makeRelays(
            3,
            mapOf(
                "u@r1.example" to RelayObservation("u@r1.example", true, "down", false, true),
                "u@r3.example" to RelayObservation("u@r3.example", false, null, null, false),
            ),
        )
        val res = reconcilePool(st, down, baseNow + 880_000)
        assertNotNull(res.swapped)
        assertEquals("u@r1.example", res.swapped!!.outAddr)
        assertEquals("u@r3.example", res.swapped!!.inAddr)
        assertTrue(res.actions.any { it.type == "enable" && it.addr == "u@r3.example" })

        // Known-bad observation still resets a paused standby's streak.
        val bad = reconcilePool(
            st,
            makeRelays(3, mapOf("u@r3.example" to RelayObservation("u@r3.example", false, "unreachable", null, false))),
            baseNow + 880_000,
        )
        assertEquals(0, bad.state.relays["u@r3.example"]!!.cleanStreak)
    }

    @Test
    fun freeSlotFillLetsGraduatedPausedStandbyQualifyAheadOfUnprobedAndProbation() {
        val base = reconcilePool(RelayPoolState(createdAt = baseNow, enabled = true), makeRelays(3), baseNow).state
        val st = base.copy(
            activeAddrs = emptyList(),
            relays = base.relays + mapOf(
                "u@r1.example" to base.relays.getValue("u@r1.example").copy(karma = 50.0, cleanStreak = 0),
                "u@r2.example" to base.relays.getValue("u@r2.example").copy(karma = 0.0, cleanStreak = 2, lastCleanAt = baseNow),
                "u@r3.example" to base.relays.getValue("u@r3.example").copy(karma = 40.0, cleanStreak = 1, lastCleanAt = baseNow),
            ),
        )
        val relays = listOf(
            RelayObservation("u@r1.example", false, null, null, false),
            RelayObservation("u@r2.example", false, null, null, false),
            RelayObservation("u@r3.example", false, "ok", true, false),
        )
        // Graduated paused r2 (karma 0) beats brand-new unprobed r1 (karma 50) and probation-clean r3.
        assertEquals(listOf("u@r2.example"), reconcilePool(st, relays, baseNow + 1000, maxActive = 1).activeAddrs)
    }

    @Test
    fun pausedColdStandbyIgnoresStaleProbeFailureForStreakTierSwapAndKarma() {
        val base = graduatedState(makeRelays(3))
        val st = withKarma(base, "u@r3.example", 20.0)
        val staleFailed = makeRelays(
            3,
            mapOf(
                "u@r1.example" to RelayObservation("u@r1.example", true, "down", false, true),
                "u@r3.example" to RelayObservation("u@r3.example", false, null, false, false),
            ),
        )
        val nullProbe = makeRelays(
            3,
            mapOf(
                "u@r1.example" to RelayObservation("u@r1.example", true, "down", false, true),
                "u@r3.example" to RelayObservation("u@r3.example", false, null, null, false),
            ),
        )
        val t = baseNow + 120_000

        val resStale = reconcilePool(st, staleFailed, t)
        val resNull = reconcilePool(st, nullProbe, t)
        assertEquals("u@r3.example", resStale.swapped?.inAddr)
        assertEquals(2, resStale.state.relays["u@r3.example"]!!.cleanStreak)
        assertEquals(resNull.state.relays["u@r3.example"]!!.karma, resStale.state.relays["u@r3.example"]!!.karma)

        val enabledProbeFailed = reconcilePool(
            st,
            makeRelays(3, mapOf("u@r3.example" to RelayObservation("u@r3.example", true, null, false, false))),
            t,
        )
        assertEquals(0, enabledProbeFailed.state.relays["u@r3.example"]!!.cleanStreak)
        assertTrue(enabledProbeFailed.state.relays["u@r3.example"]!!.karma < 20.0)
    }

    @Test
    fun hardDownActiveRelayFailsOverOnFirstEligibleReconcileWithoutHysteresis() {
        val warmObs = makeRelays(3, mapOf("u@r3.example" to RelayObservation("u@r3.example", false, "ok", true, false)))
        val st = graduatedState(warmObs)
        // Equal karma: standby (0) is not >= down active (0) + margin (10), yet the relay is hard down.
        val t = baseNow + CLEAN_STREAK_MIN_GAP_MS + 2000
        fun downObs(r1State: String?, r1Probe: Boolean?, r3State: String? = "ok") = makeRelays(
            3,
            mapOf(
                "u@r1.example" to RelayObservation("u@r1.example", true, r1State, r1Probe, true),
                "u@r3.example" to RelayObservation("u@r3.example", false, r3State, true, false),
            ),
        )
        val res = reconcilePool(st, downObs("down", false), t)
        assertNotNull(res.swapped, "hard-down failover should not wait for -40/h to cross the margin")
        assertEquals("u@r1.example", res.swapped!!.outAddr)
        assertEquals("u@r3.example", res.swapped!!.inAddr)

        // probeOk == false alone is also a hard failure.
        assertEquals("u@r3.example", reconcilePool(st, downObs("ok", false), t).swapped?.inAddr)

        // Soft degradation keeps the hysteresis margin.
        assertNull(reconcilePool(st, downObs("degraded", true), t).swapped)

        // Hard down swaps even into a graduated standby with lower karma.
        assertEquals("u@r3.example", reconcilePool(withKarma(st, "u@r3.example", -20.0), downObs("down", false), t).swapped?.inAddr)

        // ...but never into a standby that is still on probation.
        val probation = st.copy(relays = st.relays + ("u@r3.example" to st.relays.getValue("u@r3.example").copy(cleanStreak = 1)))
        assertNull(reconcilePool(probation, downObs("down", false), t).swapped)
    }

    @Test
    fun fillTiersRankProvenCleanOverProbationOverUnknownOverDead() {
        val base = reconcilePool(RelayPoolState(createdAt = baseNow, enabled = true), makeRelays(4), baseNow).state
        var st = base.copy(
            activeAddrs = emptyList(),
            relays = base.relays + mapOf(
                "u@r1.example" to base.relays.getValue("u@r1.example").copy(karma = 50.0, cleanStreak = 0),
                "u@r2.example" to base.relays.getValue("u@r2.example").copy(karma = 10.0, cleanStreak = 1, lastCleanAt = baseNow),
                "u@r4.example" to base.relays.getValue("u@r4.example").copy(karma = -5.0, cleanStreak = 1, lastCleanAt = baseNow),
            ),
        )
        val relays = listOf(
            RelayObservation("u@r1.example", true, null, null, false),
            RelayObservation("u@r2.example", true, "ok", true, false),
            RelayObservation("u@r3.example", true, "down", false, false),
            RelayObservation("u@r4.example", true, "ok", true, false),
        )
        assertEquals(listOf("u@r2.example"), reconcilePool(st, relays, baseNow + 1000, maxActive = 1).activeAddrs)

        st = st.copy(
            relays = st.relays + ("u@r4.example" to st.relays.getValue("u@r4.example").copy(cleanStreak = 2)),
        )
        assertEquals(listOf("u@r4.example"), reconcilePool(st, relays, baseNow + 2000, maxActive = 1).activeAddrs)
    }

    @Test
    fun coreKarmaBlendAffectsRankingButDoesNotBlockProbation() {
        val parsed = relayKarma("""{"u@a.example":{"s":-800,"n":5},"u@b.example":{"s":500,"n":2},"u@c.example":{"s":"bad","n":9}}""")
        assertEquals(mapOf("u@a.example" to -800), parsed)

        assertEquals(-30.0, effectiveKarma(RelayPoolEntry(karma = 20.0), RelayObservation("a", coreKarma = -800.0)))
        assertEquals(20.0, effectiveKarma(RelayPoolEntry(karma = 20.0), RelayObservation("a")))
        assertTrue(isCleanObservation(RelayObservation("a", true, "ok", true, false, -100.0)))
        assertFalse(isCleanObservation(RelayObservation("a", true, "ok", false, false, 100.0)))
        assertTrue(isCleanObservation(RelayObservation("a", true, "ok", true, false, 0.0)))
        assertTrue(isCleanObservation(RelayObservation("a", true, "ok", true, false)))

        fun relaysFor(r3core: Double, r4core: Double) = makeRelays(
            4,
            mapOf(
                "u@r3.example" to RelayObservation("u@r3.example", false, "ok", true, false, r3core),
                "u@r4.example" to RelayObservation("u@r4.example", false, "ok", true, false, r4core),
            ),
        )
        // Stale negative coreKarma (standby not sent through) no longer blocks probation.
        var st = reconcilePool(RelayPoolState(createdAt = baseNow, enabled = true), relaysFor(-200.0, 200.0), baseNow).state
        assertEquals(1, st.relays["u@r3.example"]!!.cleanStreak)
        st = reconcilePool(st, relaysFor(-200.0, 200.0), baseNow + CLEAN_STREAK_MIN_GAP_MS + 1000).state
        assertEquals(2, st.relays["u@r3.example"]!!.cleanStreak)
        assertEquals(2, st.relays["u@r4.example"]!!.cleanStreak)

        st = withKarma(withKarma(st, "u@r3.example", 30.0), "u@r1.example", -40.0)
        val res = reconcilePool(
            st,
            makeRelays(
                4,
                mapOf(
                    "u@r1.example" to RelayObservation("u@r1.example", true, "down", false, true),
                    "u@r3.example" to RelayObservation("u@r3.example", false, "ok", true, false, 100.0),
                    "u@r4.example" to RelayObservation("u@r4.example", false, "ok", true, false, 600.0),
                ),
            ),
            baseNow + 3 * 31_000 + 500,
        )
        assertNotNull(res.swapped)
        assertEquals("u@r4.example", res.swapped!!.inAddr)
    }

    @Test
    fun unhealthySendingRelayIsNotForcePromotedIntoFreeSlot() {
        val relays = makeRelays(
            3,
            mapOf(
                "u@r1.example" to RelayObservation("u@r1.example", true, "unreachable", false, true),
            ),
        )
        val res = reconcilePool(RelayPoolState(createdAt = baseNow, enabled = true), relays, baseNow)
        assertFalse(res.activeAddrs.contains("u@r1.example"))
        assertEquals(listOf("u@r2.example", "u@r3.example"), res.activeAddrs)
        assertTrue(res.standbyAddrs.contains("u@r1.example"))
    }

    @Test
    fun healthySendingRelayStillTakesTheActiveSlot() {
        val res = reconcilePool(RelayPoolState(createdAt = baseNow, enabled = true), makeRelays(2), baseNow)
        assertTrue(res.activeAddrs.contains("u@r1.example"))
    }

    @Test
    fun reEnablingStandbyRelayKeepsItStandby() {
        val relays = makeRelays(
            3,
            mapOf(
                "u@r3.example" to RelayObservation("u@r3.example", false, "unreachable", false, false),
            ),
        )
        val st = reconcilePool(RelayPoolState(createdAt = baseNow, enabled = true), relays, baseNow).state
        assertTrue(st.activeAddrs.contains("u@r1.example"))
        assertTrue(st.activeAddrs.contains("u@r2.example"))

        val res = manualToggle(st, "u@r3.example", true, relays, baseNow + 1000)
        assertEquals(false, res.state.relays["u@r3.example"]!!.manualDisabled)
        assertEquals(false, res.state.relays["u@r3.example"]!!.pinned)
        assertFalse(res.activeAddrs.contains("u@r3.example"))
        assertTrue(res.activeAddrs.contains("u@r1.example"))
        assertTrue(res.activeAddrs.contains("u@r2.example"))
        assertTrue(res.standbyAddrs.contains("u@r3.example"))
    }

    @Test
    fun liveSendPinSkipsDisabledRelay() {
        val states = mapOf("u@r1.example" to false, "u@r2.example" to true)
        assertNull(liveSendPin(" u@r1.example ", states))
        assertEquals("u@r2.example", liveSendPin("u@r2.example", states))
        assertNull(liveSendPin(" ", states))
        assertEquals("u@r9.example", liveSendPin("u@r9.example", emptyMap()))
    }

    @Test
    fun reEnabledStandbyStaysEnabledThroughItsWarmWindow() {
        val disabledObs = makeRelays(
            3,
            mapOf("u@r3.example" to RelayObservation("u@r3.example", false, "ok", true, false)),
        )
        val st = reconcilePool(RelayPoolState(createdAt = baseNow, enabled = true), disabledObs, baseNow).state
        assertEquals(listOf("u@r1.example", "u@r2.example"), st.activeAddrs)

        val resumedObs = makeRelays(
            3,
            mapOf("u@r3.example" to RelayObservation("u@r3.example", true, "ok", true, false)),
        )
        val toggle = manualToggle(st, "u@r3.example", true, resumedObs, baseNow + 1000)
        assertFalse(toggle.state.relays["u@r3.example"]!!.manualDisabled)
        assertFalse(toggle.actions.any { it.type == "disable" && it.addr == "u@r3.example" })

        val next = reconcilePool(toggle.state, resumedObs, baseNow + 5000, allowAutoSwap = false)
        assertFalse(next.actions.any { it.type == "disable" && it.addr == "u@r3.example" })
        assertTrue("u@r3.example" in next.keepaliveAddrs || "u@r3.example" in next.activeAddrs)

        val parked = reconcilePool(next.state, resumedObs, baseNow + 1000 + KEEPALIVE_WINDOW_MS + 1, allowAutoSwap = false)
        assertFalse("u@r3.example" in parked.activeAddrs)
        assertTrue(parked.actions.any { it.type == "disable" && it.addr == "u@r3.example" && it.reason == "keepalive_end" })
    }

    @Test
    fun disabledOrUnprobedSendingRelayIsNotForceInsertedIntoFreeSlot() {
        val populated = reconcilePool(RelayPoolState(createdAt = baseNow, enabled = true), makeRelays(2), baseNow).state
        val base = populated.copy(
            activeAddrs = emptyList(),
            relays = populated.relays + ("u@r2.example" to populated.relays["u@r2.example"]!!.copy(karma = 50.0)),
        )

        val disabledPin = makeRelays(
            2,
            mapOf(
                "u@r1.example" to RelayObservation("u@r1.example", false, "ok", true, true),
                "u@r2.example" to RelayObservation("u@r2.example", true, "ok", true, false),
            ),
        )
        assertEquals(listOf("u@r2.example"), reconcilePool(base, disabledPin, baseNow, maxActive = 1).activeAddrs)

        val unknownProbe = makeRelays(
            2,
            mapOf(
                "u@r1.example" to RelayObservation("u@r1.example", true, null, null, true),
                "u@r2.example" to RelayObservation("u@r2.example", true, "ok", true, false),
            ),
        )
        assertEquals(listOf("u@r2.example"), reconcilePool(base, unknownProbe, baseNow, maxActive = 1).activeAddrs)
    }

    @Test
    fun recoveredStandbyWithStaleNegativeCoreKarmaGraduatesWhileRankingPrefersHigherCoreKarma() {
        fun warm(r3core: Double) = makeRelays(
            4,
            mapOf(
                "u@r3.example" to RelayObservation("u@r3.example", false, "ok", true, false, r3core),
                "u@r4.example" to RelayObservation("u@r4.example", false, "ok", true, false, 300.0),
            ),
        )
        var st = reconcilePool(RelayPoolState(createdAt = baseNow, enabled = true), warm(-500.0), baseNow).state
        st = reconcilePool(st, warm(-500.0), baseNow + 31_000).state
        assertEquals(2, st.relays["u@r3.example"]!!.cleanStreak)

        // Paused afterwards: streak survives unknown observations regardless of stale coreKarma.
        st = reconcilePool(
            st,
            makeRelays(
                4,
                mapOf(
                    "u@r3.example" to RelayObservation("u@r3.example", false, null, null, false, -500.0),
                    "u@r4.example" to RelayObservation("u@r4.example", false, "ok", true, false, 300.0),
                ),
            ),
            baseNow + 62_000,
        ).state
        assertEquals(2, st.relays["u@r3.example"]!!.cleanStreak)

        // Ranking: r3 local 20 + core -50 -> -15; r4 local 0 + core 30 -> 15. r4 wins.
        st = withKarma(withKarma(st, "u@r3.example", 20.0), "u@r1.example", -40.0)
        val downObs = makeRelays(
            4,
            mapOf(
                "u@r1.example" to RelayObservation("u@r1.example", true, "down", false, true),
                "u@r3.example" to RelayObservation("u@r3.example", false, "ok", true, false, -500.0),
                "u@r4.example" to RelayObservation("u@r4.example", false, "ok", true, false, 300.0),
            ),
        )
        assertEquals("u@r4.example", reconcilePool(st, downObs, baseNow + 63_000).swapped?.inAddr)

        // Without r4, the graduated r3 with stale negative coreKarma is still usable (paused/unknown).
        val noR4 = st.copy(relays = st.relays + ("u@r4.example" to st.relays.getValue("u@r4.example").copy(manualDisabled = true)))
        val pausedDown = makeRelays(
            4,
            mapOf(
                "u@r1.example" to RelayObservation("u@r1.example", true, "down", false, true),
                "u@r3.example" to RelayObservation("u@r3.example", false, null, null, false, -500.0),
                "u@r4.example" to RelayObservation("u@r4.example", false, "ok", true, false, 300.0),
            ),
        )
        assertEquals("u@r3.example", reconcilePool(noR4, pausedDown, baseNow + 63_000).swapped?.inAddr)
    }

    @Test
    fun defaultPoolIsOptInOffAndPassive() {
        val fresh = RelayPoolState(createdAt = baseNow)
        assertFalse(fresh.enabled)
        assertFalse(parseRelayPoolState(null).enabled)
        val res = reconcilePool(fresh, makeRelays(4), baseNow)
        assertFalse(res.state.enabled)
        assertTrue(res.actions.isEmpty())
        assertNull(res.swapped)
        assertFalse(parseRelayPoolState(serializeRelayPoolState(fresh)).enabled)
    }

    @Test
    fun sendPinProtectedAndReEnabledByPoolAndSetSendRelayUnpauses() {
        val st = reconcilePool(
            RelayPoolState(createdAt = baseNow, enabled = true),
            makeRelays(3, mapOf("u@r1.example" to RelayObservation("u@r1.example", true, "ok", true, false))),
            baseNow,
        ).state
        val pinObs = listOf(
            RelayObservation("u@r1.example", true, "ok", true, false),
            RelayObservation("u@r2.example", false, null, null, true),
            RelayObservation("u@r3.example", true, "ok", true, false),
        )
        val res = reconcilePool(st, pinObs, baseNow + 10_000)
        assertFalse(res.actions.any { it.type == "disable" && it.addr == "u@r2.example" })
        assertTrue(res.actions.any { it.type == "enable" && it.addr == "u@r2.example" }, "pool re-enables paused send pin")
    }

    @Test
    fun connectingPreservesCleanStreakAndGraduationProbeRunsAt60sGap() {
        val t0 = baseNow
        var st = reconcilePool(
            RelayPoolState(createdAt = t0, enabled = true),
            listOf(
                RelayObservation("u@r1.example", true, "ok", true, false),
                RelayObservation("u@r2.example", true, "ok", true, false),
                RelayObservation("u@r3.example", false, null, null, false),
            ),
            t0,
        ).state
        st = reconcilePool(st, listOf(
            RelayObservation("u@r1.example", true, "ok", true, false),
            RelayObservation("u@r2.example", true, "ok", true, false),
            RelayObservation("u@r3.example", true, "ok", true, false),
        ), t0 + 5_000).state
        assertEquals(1, st.relays["u@r3.example"]!!.cleanStreak)
        st = reconcilePool(st, listOf(
            RelayObservation("u@r1.example", true, "ok", true, false),
            RelayObservation("u@r2.example", true, "ok", true, false),
            RelayObservation("u@r3.example", true, "connecting", null, false),
        ), t0 + 15_000).state
        assertEquals(1, st.relays["u@r3.example"]!!.cleanStreak)

        // Ungraduated r3 (cleanStreak 1 < 2): graduation probe due 60s after lastKeepaliveAt.
        val before = reconcilePool(st, listOf(
            RelayObservation("u@r1.example", true, "ok", true, false),
            RelayObservation("u@r2.example", true, "ok", true, false),
            RelayObservation("u@r3.example", false, null, null, false),
        ), st.relays["u@r3.example"]!!.lastKeepaliveAt + GRADUATION_PROBE_GAP_MS - 1)
        // Any keepalive due before gap must only be regular 3-6 day interval (not due here).
        assertFalse(before.keepaliveAddrs.contains("u@r3.example"))
        val due = reconcilePool(before.state, listOf(
            RelayObservation("u@r1.example", true, "ok", true, false),
            RelayObservation("u@r2.example", true, "ok", true, false),
            RelayObservation("u@r3.example", false, null, null, false),
        ), st.relays["u@r3.example"]!!.lastKeepaliveAt + GRADUATION_PROBE_GAP_MS)
        assertTrue(due.keepaliveAddrs.contains("u@r3.example"))
    }
}
