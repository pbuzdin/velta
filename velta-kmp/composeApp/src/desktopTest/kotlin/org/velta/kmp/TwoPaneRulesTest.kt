package org.velta.kmp

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import org.velta.kmp.ui.chatSidebarWidth
import org.velta.kmp.ui.isTwoPane
import androidx.compose.ui.unit.dp

/**
 * Two-pane layout rules (#801 KMP port): the breakpoint and the sidebar
 * width clamp mirror web exactly (main.css .sidebar — clamp(300px, 33vw,
 * 420px); @media (min-width: 721px)).
 */
class TwoPaneRulesTest {
    @Test fun breakpointMatchesWeb721() {
        assertFalse(isTwoPane(720.dp), "720dp — still the phone overlay")
        assertFalse(isTwoPane(720.9.dp))
        assertTrue(isTwoPane(721.dp))
        assertTrue(isTwoPane(768.dp), "Honor tablet portrait viewport")
        assertTrue(isTwoPane(1200.dp), "tablet landscape")
    }

    @Test fun sidebarWidthClampsLikeWeb() {
        // 33% floor at 300dp (768dp tablet portrait: 253 → floor).
        assertEquals(300.dp, chatSidebarWidth(768.dp))
        assertEquals(300.dp, chatSidebarWidth(721.dp))
        // 33% in the middle: 1200dp landscape → 396dp (web clamp(…, .33, …)).
        // Float 0.33f carries an ulp — compare with a tolerance.
        assertEquals(396f, chatSidebarWidth(1200.dp).value, 0.01f)
        // Cap at 420dp from 1273dp up.
        assertEquals(420.dp, chatSidebarWidth(1400.dp))
    }
}
