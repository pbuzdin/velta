package org.velta

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class BackgroundPolicyTest {
    private val now = 1_800_000_000_000L

    @Test
    fun oemSettingsKeyedByMaker() {
        assertEquals("com.vivo.permissionmanager", BackgroundPolicy.oemBackgroundSettings(" vivo ").first().first)
        assertEquals(BackgroundPolicy.oemBackgroundSettings("vivo"), BackgroundPolicy.oemBackgroundSettings("iQOO"))
        assertEquals("com.miui.securitycenter", BackgroundPolicy.oemBackgroundSettings("Xiaomi").first().first)
        assertTrue(BackgroundPolicy.oemBackgroundSettings("Google").isEmpty())
        assertTrue(BackgroundPolicy.oemBackgroundSettings(null).isEmpty())
    }

    @Test
    fun healthyPushSuppressesFallback() {
        assertFalse(
            BackgroundPolicy.fallbackEnabled(
                backgroundConnection = true,
                selectedDistributor = "org.example.push",
                optedOut = false,
                lastEndpoint = now - 60_000,
                lastPush = now - 60_000,
                registrationFailed = false,
                now = now,
            )
        )
        // An endpoint receipt alone (no completed push fetch yet) does not disarm fallback.
        assertTrue(
            BackgroundPolicy.fallbackEnabled(
                true, "org.example.push", false, now - 60_000, 0, false, now,
            )
        )
    }

    @Test
    fun fallbackReturnsForMissingFailedOrStalePush() {
        assertTrue(BackgroundPolicy.fallbackEnabled(true, null, false, 0, 0, false, now))
        assertTrue(BackgroundPolicy.fallbackEnabled(true, "push", false, now, now, true, now))
        assertTrue(
            BackgroundPolicy.fallbackEnabled(
                true,
                "push",
                false,
                now - BackgroundPolicy.PUSH_FRESH_MS,
                now - BackgroundPolicy.PUSH_FRESH_MS,
                false,
                now,
            )
        )
    }

    @Test
    fun selectedPushStillAllowsWakeWhenFallbackIsOff() {
        assertTrue(BackgroundPolicy.pushWakeEnabled("push", false))
        assertFalse(BackgroundPolicy.pushWakeEnabled("push", true))
        assertFalse(BackgroundPolicy.fallbackEnabled(false, null, false, 0, 0, false, now))
    }
}
