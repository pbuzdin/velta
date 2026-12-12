package org.velta.kmp

import org.velta.kmp.core.relaySendAddr
import org.velta.kmp.ui.relayDemoteConfirm
import org.velta.kmp.ui.relaySendConfirm
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

/** Sending pin selection, matching rpc-core.js `_sendAddr`. */
class RelayActionsTest {
    private val addrs = listOf("Primary@example.org", "second@other.example")

    @Test
    fun pinBeatsConfiguredAndFirst() {
        assertEquals("second@other.example", relaySendAddr(addrs, "Second@other.example", "primary@example.org"))
        assertEquals("Primary@example.org", relaySendAddr(addrs, "missing@example.org", "primary@example.org"))
        assertEquals("Primary@example.org", relaySendAddr(addrs, null, null))
        assertEquals("Primary@example.org", relaySendAddr(addrs, "  ", ""))
        assertNull(relaySendAddr(emptyList(), "a@b.c", null))
    }

    @Test
    fun confirmsUseTheWebCopy() {
        val send = relaySendConfirm("a@relay.example")
        assertEquals("Send via {addr}?", send.title)
        assertEquals("Use for sending", send.ok)
        assertEquals("a@relay.example", send.args["addr"])
        val demote = relayDemoteConfirm("a@relay.example", "b@other.example")
        assertEquals("Stop using {addr} for sending?", demote.title)
        assertEquals("a@relay.example", demote.titleArgs["addr"])
        assertEquals("b@other.example", demote.args["addr"])
        assertEquals("Stop using for sending", demote.ok)
    }
}
