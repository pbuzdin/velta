package org.velta.kmp

import org.velta.kmp.ui.RELAY_HEALTH_STALE_SEC
import org.velta.kmp.ui.RelayHealthParsed
import org.velta.kmp.ui.parseRelayHealthJson
import org.velta.kmp.ui.relaySegmentDisplayState
import org.velta.kmp.ui.relaySeverity
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class RelayHealthTest {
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
        assertNull(parseRelayHealthJson("""{"v":1,"status":"ok","updated_at":-5}""", now))
    }

    @Test
    fun displayStateMapsDegradedFromHealthWithoutMaskingOtherStates() {
        assertEquals("degraded", relaySegmentDisplayState("ok", true, null, 1000L, probeHealth = "degraded"))
        assertEquals("ok", relaySegmentDisplayState("ok", true, null, 1000L, probeHealth = "ok"))
        assertEquals("connecting", relaySegmentDisplayState("connecting", true, null, 1000L, probeHealth = "degraded"))
        assertEquals("down", relaySegmentDisplayState("down", true, null, 1000L, probeHealth = "degraded"))
        assertEquals("unreachable", relaySegmentDisplayState("ok", false, null, 1000L, probeHealth = "degraded"))
        assertEquals(2, relaySeverity("degraded"))
    }
}
