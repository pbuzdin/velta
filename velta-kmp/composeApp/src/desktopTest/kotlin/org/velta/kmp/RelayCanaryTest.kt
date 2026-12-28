package org.velta.kmp

import org.velta.kmp.ui.CANARY_INTERVAL_MS
import org.velta.kmp.ui.CANARY_STALE_AFTER_MS
import org.velta.kmp.ui.CANARY_TIMEOUT_MS
import org.velta.kmp.ui.CanaryPlan
import org.velta.kmp.ui.RELAY_HEALTH_STALE_SEC
import org.velta.kmp.ui.RelayCanaryState
import org.velta.kmp.ui.RelayHealthParsed
import org.velta.kmp.ui.RelaySeg
import org.velta.kmp.ui.parseRelayHealthJson
import org.velta.kmp.ui.relaySegmentDisplayState
import org.velta.kmp.ui.relaySeverity
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class RelayCanaryTest {
    @Test
    fun parseRelayHealthJsonHandlesValidStaleAndInvalid() {
        val now = 1_766_930_400L
        assertEquals(
            RelayHealthParsed("ok", now - 60),
            parseRelayHealthJson("""{"v":1,"status":"ok","updated_at":${now - 60}}""", now),
        )
        assertEquals(
            RelayHealthParsed("degraded", now - 10),
            parseRelayHealthJson("""{"v":1,"status":"degraded","updated_at":${now - 10}}""", now),
        )
        assertEquals(
            RelayHealthParsed("degraded", now - RELAY_HEALTH_STALE_SEC - 1),
            parseRelayHealthJson(
                """{"v":1,"status":"ok","updated_at":${now - RELAY_HEALTH_STALE_SEC - 1}}""",
                now,
            ),
        )
        assertNull(parseRelayHealthJson("<html>404</html>", now))
        assertNull(parseRelayHealthJson("""{"v":2,"status":"ok","updated_at":$now}""", now))
        assertNull(parseRelayHealthJson("""{"v":1,"status":"bogus","updated_at":$now}""", now))
    }

    @Test
    fun displayStateMapsDegradedFromHealthAndCanary() {
        assertEquals("degraded", relaySegmentDisplayState("ok", true, null, 1000L, probeHealth = "degraded"))
        assertEquals("degraded", relaySegmentDisplayState("ok", true, null, 1000L, canaryDegraded = true))
        assertEquals("down", relaySegmentDisplayState("down", true, null, 1000L, probeHealth = "degraded"))
        assertEquals(2, relaySeverity("degraded"))
    }

    @Test
    fun selfCanaryGatingAndTimeoutLifecycle() {
        val canary = RelayCanaryState()
        val relays = listOf(
            RelaySeg("a.example.org", "Connected", "ok", ""),
            RelaySeg("b.example.org", "Connected", "ok", ""),
        )
        val t0 = 1_000_000L

        assertNull(canary.pickCanaryTarget(relays, "a.example.org", t0, online = true, syncEnabled = false))
        assertNull(canary.pickCanaryTarget(relays, "a.example.org", t0, online = false, syncEnabled = true))
        assertNull(canary.pickCanaryTarget(listOf(relays[0]), "a.example.org", t0, online = true, syncEnabled = true))

        // First call seeds lastObservedAt
        assertNull(canary.pickCanaryTarget(relays, "a.example.org", t0, online = true, syncEnabled = true))

        val tStale = t0 + CANARY_STALE_AFTER_MS + 1
        assertEquals(
            CanaryPlan("a.example.org", "b.example.org"),
            canary.pickCanaryTarget(relays, "a.example.org", tStale, online = true, syncEnabled = true),
        )

        // SMTP never confirmed -> abandoned without flagging degraded
        canary.markProbeStarted("a.example.org", "b.example.org", tStale)
        assertTrue(canary.evaluateTimeouts(tStale + CANARY_TIMEOUT_MS * 2 + 1).isEmpty())
        assertFalse(canary.isDegraded("b.example.org"))

        // SMTP confirmed -> timeout flags target degraded
        val t2 = tStale + CANARY_INTERVAL_MS + 10_000L
        canary.markProbeStarted("a.example.org", "b.example.org", t2)
        assertTrue(canary.onSmtpSent("a.example.org", t2 + 1000L))
        assertEquals(listOf("b.example.org"), canary.evaluateTimeouts(t2 + 1000L + CANARY_TIMEOUT_MS))
        assertTrue(canary.isDegraded("b.example.org"))

        // Observed delivery clears degraded
        assertTrue(canary.onDeliveryObserved("b.example.org", t2 + 200_000L))
        assertFalse(canary.isDegraded("b.example.org"))
    }
}
