package org.velta.kmp

import org.velta.kmp.core.ChatListItem
import org.velta.kmp.ui.ADMIN_GROUPS_ENABLED
import org.velta.kmp.ui.groupAdminIdOf
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** Core 2.71.0 (chatmail/core#9006): admin groups archived, isEncrypted removed. */
class Core271CompatTest {
    @Test
    fun adminGroupsAreDisabled() {
        assertFalse(ADMIN_GROUPS_ENABLED)
        // An older core (or stale JSON) that still sends groupAdminId is ignored.
        assertNull(groupAdminIdOf("4"))
        assertNull(groupAdminIdOf(null))
    }

    @Test
    fun missingIsEncryptedCountsAsEncrypted() {
        // ChatListItem from a 2.71 core has no isEncrypted field.
        assertTrue(ChatListItem(id = 1, name = "Ann").isEncrypted)
        assertEquals(false, ChatListItem(id = 1, name = "Ann", isEncrypted = false).isEncrypted)
    }
}
