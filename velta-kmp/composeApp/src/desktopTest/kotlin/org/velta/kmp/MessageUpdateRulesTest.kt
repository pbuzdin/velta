package org.velta.kmp

import kotlin.test.Test
import kotlin.test.assertEquals
import org.velta.kmp.ui.visibleAppends

class MessageUpdateRulesTest {
    @Test
    fun `a hidden reaction or edit id is not appended`() {
        val loaded = setOf(10L)
        val visible = setOf(10L, 12L)
        assertEquals(listOf(12L), visibleAppends(loaded, 10L, listOf(11L, 12L), visible))
    }

    @Test
    fun `an older id waits for paging`() {
        assertEquals(emptyList(), visibleAppends(setOf(10L), 10L, listOf(9L), setOf(9L, 10L)))
    }

    @Test
    fun `an id already on screen is not appended again`() {
        assertEquals(emptyList(), visibleAppends(setOf(10L, 12L), 12L, listOf(12L), setOf(10L, 12L)))
    }
}
