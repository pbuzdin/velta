package org.velta.kmp

import org.velta.kmp.ui.directChatIdOrNull
import org.velta.kmp.ui.profileSendCreatesChat
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** Group avatar → contact profile must not create a chat. Send message may. */
class SenderProfileTest {
    @Test
    fun zeroFromTheCoreMeansNoDirectChat() {
        assertNull(directChatIdOrNull(0))
        assertEquals(42L, directChatIdOrNull(42))
    }

    @Test
    fun sendCreatesAChatOnlyWhenOpenedOverAnotherAndNoneExists() {
        assertTrue(profileSendCreatesChat(openedOverAnotherChat = true, directChatId = 0))
        assertFalse(profileSendCreatesChat(openedOverAnotherChat = true, directChatId = 9))
        assertFalse(profileSendCreatesChat(openedOverAnotherChat = false, directChatId = 0))
    }
}
