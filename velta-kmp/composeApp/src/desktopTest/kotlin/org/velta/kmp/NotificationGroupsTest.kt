package org.velta.kmp

import org.velta.kmp.ui.MESSAGE_NOTIFICATION_ID
import org.velta.kmp.ui.SYNC_NOTIFICATION_GROUP
import org.velta.kmp.ui.SYNC_NOTIFICATION_ID
import org.velta.kmp.ui.messageGroupSummaryId
import org.velta.kmp.ui.messageNotificationGroup
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue

/** #905: the sync card is not the header of the message bundle. */
class NotificationGroupsTest {
    @Test
    fun syncCardIsItsOwnGroup() {
        assertEquals("velta-sync", SYNC_NOTIFICATION_GROUP)
        assertEquals("velta-msg.4", messageNotificationGroup(4))
        assertNotEquals(SYNC_NOTIFICATION_GROUP, messageNotificationGroup(1))
        assertNotEquals(messageNotificationGroup(1), messageNotificationGroup(2))
    }

    @Test
    fun messageSummaryIsNotTheSyncCard() {
        val taken = setOf(SYNC_NOTIFICATION_ID, 2, 3, 4, MESSAGE_NOTIFICATION_ID)
        for (account in listOf(0L, 1L, 2L, 4L, 1000L, 0xFFFFL)) {
            val id = messageGroupSummaryId(account)
            assertTrue(id !in taken, "account $account landed on $id")
            assertTrue(id >= 30_000)
        }
        assertEquals(messageGroupSummaryId(7), messageGroupSummaryId(7))
        assertNotEquals(messageGroupSummaryId(1), messageGroupSummaryId(2))
    }

    @Test
    fun aliasedSummaryIdsAreDistinctByTag() {
        // Ids use the low 16 bits: 1 and 65537 land on the same shade id.
        assertEquals(messageGroupSummaryId(1), messageGroupSummaryId(65537))
        // The group tag is what keeps the two summaries apart.
        assertNotEquals(messageNotificationGroup(1), messageNotificationGroup(65537))
    }
}
