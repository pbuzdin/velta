package org.velta.kmp

import kotlin.test.Test
import kotlin.test.assertEquals
import org.velta.kmp.core.MessageObject
import org.velta.kmp.ui.mergeLiveMessageUpdates
import org.velta.kmp.ui.visibleAppends

class MessageUpdateRulesTest {
    private fun msg(id: Long, ts: Long, sortTs: Long = ts, text: String = "m$id") =
        MessageObject(id = id, timestamp = ts, sortTimestamp = sortTs, text = text)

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

    @Test
    fun `backfilled older message with higher id sorts before newer message when all history is loaded`() {
        // Core #479: Dec 28 09:01 arrives first (id 500), then Dec 27 WebPreview Bot arrives later (id 501).
        val dec28 = msg(id = 500L, ts = 1_766_912_460L, text = "09:01")
        val dec27 = msg(id = 501L, ts = 1_766_826_000L, text = "WebPreview Bot TL;DR")

        val (merged, added) = mergeLiveMessageUpdates(
            loaded = listOf(dec28),
            requestedIds = setOf(501L),
            fetched = listOf(dec27),
            visibleIds = setOf(500L, 501L),
            hasMoreMessages = false,
        )

        assertEquals(listOf(501L, 500L), merged.map { it.id })
        assertEquals(listOf(501L), added.map { it.id })
    }

    @Test
    fun `backfilled message inside loaded window inserts in chronological order instead of tail`() {
        val dec26 = msg(id = 499L, ts = 1_766_740_000L)
        val dec28 = msg(id = 500L, ts = 1_766_912_460L)
        val dec27 = msg(id = 501L, ts = 1_766_826_000L)

        val (merged, added) = mergeLiveMessageUpdates(
            loaded = listOf(dec26, dec28),
            requestedIds = setOf(501L),
            fetched = listOf(dec27),
            visibleIds = setOf(499L, 500L, 501L),
            hasMoreMessages = true,
        )

        assertEquals(listOf(499L, 501L, 500L), merged.map { it.id })
        assertEquals(listOf(501L), added.map { it.id })
    }

    @Test
    fun `backfilled message older than paged window waits for paging instead of appending to bottom`() {
        val dec28a = msg(id = 499L, ts = 1_766_908_800L)
        val dec28b = msg(id = 500L, ts = 1_766_912_460L)
        val dec27 = msg(id = 501L, ts = 1_766_826_000L)

        val (merged, added) = mergeLiveMessageUpdates(
            loaded = listOf(dec28a, dec28b),
            requestedIds = setOf(501L),
            fetched = listOf(dec27),
            visibleIds = setOf(499L, 500L, 501L),
            hasMoreMessages = true,
        )

        assertEquals(listOf(499L, 500L), merged.map { it.id })
        assertEquals(emptyList(), added)
    }

    @Test
    fun `hidden reaction mail with higher id is still excluded`() {
        val dec28 = msg(id = 500L, ts = 1_766_912_460L)
        val reaction = msg(id = 501L, ts = 1_766_912_500L)

        val (merged, added) = mergeLiveMessageUpdates(
            loaded = listOf(dec28),
            requestedIds = setOf(501L),
            fetched = listOf(reaction),
            visibleIds = setOf(500L),
            hasMoreMessages = false,
        )

        assertEquals(listOf(500L), merged.map { it.id })
        assertEquals(emptyList(), added)
    }
}
