package org.velta.kmp

// #851 reaction notice store rules (app/js/reaction-notices.js parity):
// one notice per (message, reactor), self skipped, re-tap updates and
// bumps, full removal drops, cap prunes oldest across chats.

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlinx.serialization.json.Json
import org.velta.kmp.ui.ReactionNotice
import org.velta.kmp.ui.noticeSnippetOf
import org.velta.kmp.ui.noticeStoreFromJson
import org.velta.kmp.ui.noticeStoreToJson
import org.velta.kmp.ui.reactionsByContactOf
import org.velta.kmp.ui.updateNoticeStore

private val name = { _: Long -> "Mara" }

class ReactionNoticesTest {
    @Test
    fun `per-contact parse of the raw reactions JSON`() {
        val raw = Json.parseToJsonElement(
            """{"reactions":[{"emoji":"👍","count":2,"isFromSelf":false}],
               "reactionsByContact":{"1":["👍"],"5":["😉"]}}""",
        )
        assertEquals(mapOf(1L to listOf("👍"), 5L to listOf("😉")), reactionsByContactOf(raw))
        assertEquals(emptyMap(), reactionsByContactOf(null))
    }

    @Test
    fun `upsert skips self and names the actor`() {
        val store = updateNoticeStore(emptyMap(), 7, 11, "haha", mapOf(1L to listOf("👍"), 5L to listOf("😉")), 100, name)
        val list = store[7].orEmpty()
        assertEquals(1, list.size, "contact 1 (self) never produces a notice")
        assertEquals(ReactionNotice(11, 7, 5, "Mara", "😉", 100, "haha"), list.single())
    }

    @Test
    fun `re-tap replaces emoji and bumps ts`() {
        val first = updateNoticeStore(emptyMap(), 7, 11, "haha", mapOf(5L to listOf("😉")), 100, name)
        val second = updateNoticeStore(first, 7, 11, "haha", mapOf(5L to listOf("😂")), 200, name)
        assertEquals(listOf(ReactionNotice(11, 7, 5, "Mara", "😂", 200, "haha")), second[7])
    }

    @Test
    fun `full removal drops the notice, chat emptied out`() {
        val first = updateNoticeStore(emptyMap(), 7, 11, "haha", mapOf(5L to listOf("😉")), 100, name)
        val second = updateNoticeStore(first, 7, 11, "haha", mapOf(5L to listOf("😉")), 100, name)
        val dropped = updateNoticeStore(second, 7, 11, "haha", emptyMap(), 300, name)
        assertTrue(dropped.isEmpty())
    }

    @Test
    fun `cap prunes oldest across chats`() {
        var store = emptyMap<Long, List<ReactionNotice>>()
        for (i in 0 until 110) {
            store = updateNoticeStore(store, 1, i.toLong(), "m$i", mapOf(5L to listOf("👍")), i.toLong(), name)
        }
        val all = store.values.flatten()
        assertEquals(100, all.size)
        assertTrue(all.none { it.msgId == 0L }, "oldest pruned first")
    }

    @Test
    fun `store round-trips through json`() {
        val store = updateNoticeStore(emptyMap(), 7, 11, "haha nice", mapOf(5L to listOf("😉")), 100, name)
        assertEquals(store, noticeStoreFromJson(noticeStoreToJson(store)))
        assertEquals(emptyMap(), noticeStoreFromJson(null))
        assertEquals(emptyMap(), noticeStoreFromJson("not json"))
    }

    @Test
    fun `snippet first line, 48 chars, file fallback`() {
        assertEquals("one", noticeSnippetOf("one\ntwo", null))
        assertEquals("x".repeat(48) + "…", noticeSnippetOf("x".repeat(60), null))
        assertEquals("cat.jpg", noticeSnippetOf("", "cat.jpg"))
    }
}
