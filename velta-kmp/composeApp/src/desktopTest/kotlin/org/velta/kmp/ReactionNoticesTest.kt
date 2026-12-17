package org.velta.kmp

// #851 reaction notice store rules (app/js/reaction-notices.js parity):
// one notice per (message, reactor), self included, same emoji stays put,
// an emoji change restamps, full removal drops, cap prunes oldest, a day
// expires a row, and persisted JSON is ids + emoji only.

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlinx.serialization.json.Json
import org.velta.kmp.ui.REACTION_NOTICE_TTL_MS
import org.velta.kmp.ui.ReactionNotice
import org.velta.kmp.ui.noticeContactLabel
import org.velta.kmp.ui.noticeSnippetOf
import org.velta.kmp.ui.noticeStoreFromJson
import org.velta.kmp.ui.noticeStoreToJson
import org.velta.kmp.ui.reactionsByContactOf
import org.velta.kmp.ui.updateNoticeStore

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
    fun `upsert includes self`() {
        val store = updateNoticeStore(emptyMap(), 7, 11, mapOf(1L to listOf("👍"), 5L to listOf("😉")), 100)
        val list = store[7].orEmpty()
        assertEquals(
            listOf(ReactionNotice(11, 7, 1, "👍", 100), ReactionNotice(11, 7, 5, "😉", 100)),
            list,
        )
    }

    @Test
    fun `contact label prefers displayName`() {
        assertEquals("Mara", noticeContactLabel("Mara", ""))
        assertEquals("Mara", noticeContactLabel("", "Mara"))
        assertEquals(null, noticeContactLabel(" ", ""))
    }

    @Test
    fun `emoji change bumps ts`() {
        val first = updateNoticeStore(emptyMap(), 7, 11, mapOf(5L to listOf("😉")), 100)
        val second = updateNoticeStore(first, 7, 11, mapOf(5L to listOf("😂")), 200)
        assertEquals(listOf(ReactionNotice(11, 7, 5, "😂", 200)), second[7])
    }

    @Test
    fun `same emoji leaves the other reactor put`() {
        val first = updateNoticeStore(
            emptyMap(), 7, 11, mapOf(5L to listOf("😉"), 6L to listOf("😂")), 100,
        )
        val second = updateNoticeStore(
            first, 7, 11, mapOf(5L to listOf("🔥"), 6L to listOf("😂")), 200,
        )
        assertEquals(
            listOf(
                ReactionNotice(11, 7, 6, "😂", 100),
                ReactionNotice(11, 7, 5, "🔥", 200),
            ),
            second[7],
        )
    }

    @Test
    fun `full removal drops the notice, chat emptied out`() {
        val first = updateNoticeStore(emptyMap(), 7, 11, mapOf(5L to listOf("😉")), 100)
        val second = updateNoticeStore(first, 7, 11, mapOf(5L to listOf("😉")), 100)
        val dropped = updateNoticeStore(second, 7, 11, emptyMap(), 300)
        assertTrue(dropped.isEmpty())
    }

    @Test
    fun `a day drops the row`() {
        val first = updateNoticeStore(emptyMap(), 7, 11, mapOf(5L to listOf("😉")), 100)
        val later = updateNoticeStore(
            first, 8, 12, mapOf(6L to listOf("👍")), 100 + REACTION_NOTICE_TTL_MS + 1,
        )
        assertEquals(null, later[7])
        assertEquals(12L, later[8]!!.single().msgId)
    }

    @Test
    fun `cap prunes oldest across chats`() {
        var store = emptyMap<Long, List<ReactionNotice>>()
        for (i in 0 until 110) {
            store = updateNoticeStore(store, 1, i.toLong(), mapOf(5L to listOf("👍")), i.toLong())
        }
        val all = store.values.flatten()
        assertEquals(100, all.size)
        assertTrue(all.none { it.msgId == 0L }, "oldest pruned first")
    }

    @Test
    fun `store round-trips through json without plaintext`() {
        val store = updateNoticeStore(emptyMap(), 7, 11, mapOf(5L to listOf("😉")), 100)
        assertEquals(store, noticeStoreFromJson(noticeStoreToJson(store)))
        val legacy = """{"7":[{"msgId":11,"chatId":7,"contactId":5,"name":"Mara","emoji":"😉","ts":100,"snippet":"secret"}]}"""
        val parsed = noticeStoreFromJson(legacy)
        assertEquals(ReactionNotice(11, 7, 5, "😉", 100), parsed[7]!!.single())
        val again = noticeStoreToJson(parsed)
        assertFalse(again.contains("\"name\""))
        assertFalse(again.contains("snippet"))
        assertFalse(again.contains("secret"))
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
