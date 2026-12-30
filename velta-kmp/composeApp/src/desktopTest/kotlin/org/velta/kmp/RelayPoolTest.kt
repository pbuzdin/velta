package org.velta.kmp

import org.velta.kmp.core.liveSendPin
import org.velta.kmp.ui.*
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

    @Test
    fun capsActiveRelaysToTwoAndSuspendsStandby() {
        val res = reconcilePool(RelayPoolState(createdAt = baseNow), makeRelays(10), baseNow)
        assertEquals(MAX_ACTIVE_RELAYS, res.activeAddrs.size)
        assertEquals(MAX_STANDBY_RELAYS, res.standbyAddrs.size)
        assertEquals(listOf("u@r1.example", "u@r2.example"), res.activeAddrs)
        val disables = res.actions.filter { it.type == "disable" }
        assertEquals(8, disables.size)
        assertTrue(disables.all { it.reason == "cap" })
    }

    @Test
    fun karmaRewardsPenaltiesDegradedAndDecay() {
        var st = RelayPoolState(createdAt = baseNow)
        st = recordKarmaSignal(st, "u@r1.example", "send_ok", baseNow)
        st = recordKarmaSignal(st, "u@r1.example", "probe_ok", baseNow)
        st = recordKarmaSignal(st, "u@r1.example", "uptime", baseNow)
        assertEquals(10.0, st.relays["u@r1.example"]!!.karma)

        st = recordKarmaSignal(st, "u@r1.example", "degraded", baseNow)
        assertEquals(0.0, st.relays["u@r1.example"]!!.karma)

        st = recordKarmaSignal(st, "u@r1.example", "down", baseNow)
        assertEquals(-20.0, st.relays["u@r1.example"]!!.karma)

        assertEquals(-10, decayKarma(-20.0, KARMA_HALF_LIFE_MS).roundToInt())
        assertEquals(20, decayKarma(40.0, KARMA_HALF_LIFE_MS).roundToInt())
    }

    @Test
    fun offlineGatingPreventsPenaltiesAndSwaps() {
        var st = reconcilePool(RelayPoolState(createdAt = baseNow), makeRelays(4), baseNow).state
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

    @Test
    fun hysteresisAndCooldownPreventFlapping() {
        val baseRelays = makeRelays(3, mapOf("u@r3.example" to RelayObservation("u@r3.example", false, "ok", true, false)))
        var st = reconcilePool(RelayPoolState(createdAt = baseNow), baseRelays, baseNow).state

        // Margin 6 < 10 -> no swap
        st = recordKarmaSignal(st, "u@r1.example", "delayed", baseNow + 1000)
        val noSwap = reconcilePool(
            st,
            makeRelays(
                3,
                mapOf(
                    "u@r1.example" to RelayObservation("u@r1.example", true, "degraded", true, true),
                    "u@r3.example" to RelayObservation("u@r3.example", false, "ok", true, false),
                ),
            ),
            baseNow + 2000,
        )
        assertNull(noSwap.swapped)

        // Margin 16 >= 10 -> swaps r1 -> r3
        st = recordKarmaSignal(noSwap.state, "u@r1.example", "degraded", baseNow + 3000)
        val swapped = reconcilePool(
            st,
            makeRelays(
                3,
                mapOf(
                    "u@r1.example" to RelayObservation("u@r1.example", true, "degraded", true, true),
                    "u@r3.example" to RelayObservation("u@r3.example", false, "ok", true, false),
                ),
            ),
            baseNow + 4000,
        )
        assertNotNull(swapped.swapped)
        assertEquals("u@r1.example", swapped.swapped!!.outAddr)
        assertEquals("u@r3.example", swapped.swapped!!.inAddr)
        assertTrue(swapped.swapped!!.draining)

        // Within cooldown -> blocked
        val penR3 = recordKarmaSignal(swapped.state, "u@r3.example", "down", baseNow + 10_000)
        val blocked = reconcilePool(
            penR3,
            makeRelays(
                3,
                mapOf(
                    "u@r1.example" to RelayObservation("u@r1.example", false, "ok", true, true),
                    "u@r3.example" to RelayObservation("u@r3.example", true, "down", false, false),
                ),
            ),
            baseNow + 30_000,
        )
        assertNull(blocked.swapped)

        // After drain window -> r1 gets drain_complete disable when still enabled
        val drained = reconcilePool(
            swapped.state,
            makeRelays(
                3,
                mapOf(
                    "u@r1.example" to RelayObservation("u@r1.example", true, "degraded", true, true),
                    "u@r3.example" to RelayObservation("u@r3.example", true, "ok", true, false),
                ),
            ),
            baseNow + 4000 + DRAIN_WINDOW_MS + 1,
        )
        assertTrue(drained.actions.any { it.addr == "u@r1.example" && it.type == "disable" && it.reason == "drain_complete" })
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
        val init = reconcilePool(RelayPoolState(createdAt = baseNow), standbyRelays, baseNow)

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
        val init = reconcilePool(RelayPoolState(createdAt = baseNow), relays, baseNow).state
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
    fun unhealthySendingRelayIsNotForcePromotedIntoFreeSlot() {
        val relays = makeRelays(
            3,
            mapOf(
                "u@r1.example" to RelayObservation("u@r1.example", true, "unreachable", false, true),
            ),
        )
        val res = reconcilePool(RelayPoolState(createdAt = baseNow), relays, baseNow)
        assertFalse(res.activeAddrs.contains("u@r1.example"))
        assertEquals(listOf("u@r2.example", "u@r3.example"), res.activeAddrs)
        assertTrue(res.standbyAddrs.contains("u@r1.example"))
    }

    @Test
    fun healthySendingRelayStillTakesTheActiveSlot() {
        val res = reconcilePool(RelayPoolState(createdAt = baseNow), makeRelays(2), baseNow)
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
        val st = reconcilePool(RelayPoolState(createdAt = baseNow), relays, baseNow).state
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
        val st = reconcilePool(RelayPoolState(createdAt = baseNow), disabledObs, baseNow).state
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
        val populated = reconcilePool(RelayPoolState(createdAt = baseNow), makeRelays(2), baseNow).state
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
}
