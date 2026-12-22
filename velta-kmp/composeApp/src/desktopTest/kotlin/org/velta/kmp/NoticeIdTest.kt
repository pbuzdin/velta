package org.velta.kmp

import org.velta.kmp.ui.AppModel
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue

/** Per-chat shade ids, and a clear that lands during lookup. */
class NoticeIdTest {

    @Test
    fun messageNotificationIdsStayInTheirOwnRange() {
        val samples = listOf(
            AppModel.messageNotificationId(1, 1),
            AppModel.messageNotificationId(1, 2),
            AppModel.messageNotificationId(2, 1),
            AppModel.messageNotificationId(1L shl 20, 9_000_000L),
        )
        assertEquals(samples[0], AppModel.messageNotificationId(1, 1))
        assertNotEquals(samples[0], samples[1])
        for (id in samples) {
            assertTrue(id in 40_000..47_999, "id $id")
            assertTrue(id != 1 && id != 2 && id != 3 && id != 4 && id != 1000)
        }
    }

    @Test
    fun aClearDuringLookupRefusesTheLatePost() {
        assertFalse(AppModel.shouldPostChatNotice(1, 2, foregroundOnThisChat = false))
        assertFalse(AppModel.shouldPostChatNotice(1, 1, foregroundOnThisChat = true))
        assertTrue(AppModel.shouldPostChatNotice(1, 1, foregroundOnThisChat = false))
    }
}
