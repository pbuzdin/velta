package org.velta.kmp

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import org.velta.kmp.ui.Accent
import org.velta.kmp.ui.VeltaTokenSets
import org.velta.kmp.ui.VeltaTokens
import kotlin.test.Test
import kotlin.test.assertTrue

/**
 * Link-preview card text (#802) meets WCAG AA (4.5:1) on the composited card
 * surface (bgHover over the bubble), in and out, in every theme and with
 * custom accents.
 */
class LinkPreviewContrastTest {
    private fun hex(c: Color) = "#%06x".format(c.toArgb() and 0xFFFFFF)

    private fun check(name: String, t: VeltaTokens) {
        val inCard = hex(Accent.opaque(t.bgHover, t.bgBubbleIn))
        val outCard = hex(Accent.opaque(t.bgHover, t.bgBubbleOut))
        val pairs = listOf(
            "in host" to (t.lpInHost to inCard),
            "in title" to (t.text to inCard),
            "in desc" to (t.lpInDesc to inCard),
            "out host" to (t.lpOutHost to outCard),
            "out title" to (t.lpOutTitle to outCard),
            "out desc" to (t.lpOutDesc to outCard),
        )
        for ((what, p) in pairs) {
            val r = Accent.contrast(hex(p.first), p.second)
            println("lp-contrast $name $what %.2f".format(r))
            assertTrue(r >= 4.5, "$name $what: %.2f < 4.5".format(r))
        }
    }

    @Test
    fun stockThemes() {
        check("dark", VeltaTokenSets.Dark)
        check("light", VeltaTokenSets.Light)
        check("brutal", VeltaTokenSets.Brutal)
        check("amoled", VeltaTokenSets.Amoled)
    }

    @Test
    fun customAccents() {
        val accents = listOf(
            "#e53935", "#ff9800", "#ffeb3b", "#4caf50", "#00bcd4", "#2196f3",
            "#3f51b5", "#9c27b0", "#e91e63", "#795548", "#ffffff", "#000000", "#808080",
        )
        for (a in accents) {
            check("dark $a", Accent.derive(VeltaTokenSets.Dark, a))
            check("light $a", Accent.derive(VeltaTokenSets.Light, a))
            check("amoled $a", Accent.derive(VeltaTokenSets.Amoled, a))
            check("brutal $a", Accent.derive(VeltaTokenSets.Brutal, a, brutal = true))
        }
    }
}
