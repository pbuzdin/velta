package org.velta.kmp

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.font.FontWeight
import org.velta.kmp.ui.ANN_HASHTAG
import org.velta.kmp.ui.ANN_MSG_REF
import org.velta.kmp.ui.findMessageRefs
import org.velta.kmp.ui.markdownAnnotated
import org.velta.kmp.ui.messageRefToken
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/** #924: "#V<8hex>" message mentions (port of app/js/msg-refs.js). */
class MsgRefsTest {

    private fun refs(s: String) = findMessageRefs(s).map { it.ref }

    private fun annotations(s: String, tag: String) =
        markdownAnnotated(s, Color.Blue, Color.LightGray, Color.Black)
            .getStringAnnotations(tag, 0, s.length + 8)
            .map { it.item }

    @Test
    fun parsesTokensAndNormalizesCase() {
        assertEquals(listOf("3f9a1c02"), refs("#V3f9a1c02"))
        assertEquals(listOf("3f9a1c02", "abcdef12"), refs("see #V3f9a1c02, and (#VABCDEF12)."))
        assertEquals(listOf("3f9a1c02"), refs("#v3f9a1c02"))
        assertEquals(listOf("3f9a1c02"), refs("#m3f9a1c02"), "legacy #m tokens still parse")
        assertEquals("#V3f9a1c02", messageRefToken("3F9A1C02"))
        assertEquals("", messageRefToken("3f9a1c0"))
        assertEquals("", messageRefToken(null))
    }

    @Test
    fun rejectsWrongLengthAndGluedTokens() {
        assertEquals(emptyList(), refs("#V3f9a1c0"))
        assertEquals(emptyList(), refs("#V3f9a1c02f"))
        assertEquals(emptyList(), refs("#V3f9a1c02zz"))
        assertEquals(emptyList(), refs("a#V3f9a1c02"))
        assertEquals(emptyList(), refs("/#V3f9a1c02"))
        assertEquals(emptyList(), refs("#Vzzzzzzzz"))
        assertEquals(emptyList(), refs("#Vitalik"))
    }

    @Test
    fun rendersChipNotHashtag() {
        assertEquals(listOf("3f9a1c02"), annotations("see #V3F9A1C02 please", ANN_MSG_REF))
        assertEquals(emptyList(), annotations("see #V3F9A1C02 please", ANN_HASHTAG))
        assertEquals(listOf("#velta"), annotations("#velta", ANN_HASHTAG))
    }

    @Test
    fun chipHasMentionSurfaceFillWithoutUnderline() {
        val text = "#V3f9a1c02"
        val s = markdownAnnotated(text, Color.Blue, Color.LightGray, Color.Black)
        val hit = s.spanStyles.first { s.text.substring(it.start, it.end) == text }
        assertEquals(Color.Blue, hit.item.color)
        assertEquals(Color.LightGray, hit.item.background)
        assertEquals(FontWeight.Medium, hit.item.fontWeight)
        assertTrue(hit.item.textDecoration != TextDecoration.Underline)
    }

    @Test
    fun skipsUrlsLinksAndCodeSpans() {
        for (s in listOf(
            "https://example.com/#V3f9a1c02",
            "https://example.com/x#V3f9a1c02",
            "[label](https://example.com/#V3f9a1c02)",
            "example.com/#V3f9a1c02",
            "`#V3f9a1c02`",
        )) {
            assertTrue(annotations(s, ANN_MSG_REF).isEmpty(), s)
        }
    }
}
