package org.velta.kmp

import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.velta.kmp.core.RpcClient
import org.velta.kmp.core.VeltaCore
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/** Background Dash mail/fallback/resend sends must never touch chat drafts. */
class DashNoDraftTest {
    @Test
    fun sendMessageUsesSendMsgWithoutDraftRpc() = runBlocking {
        val transport = ScriptedRpcTransport(mapOf("send_msg" to "321"))
        val core = VeltaCore(RpcClient(transport))
        try {
            val id = withTimeout(5_000) {
                core.sendMessage(1, 7, "", file = "/tmp/stored-blob", filename = "отчёт.pdf")
            }
            assertEquals(321L, id)
            assertEquals(1, transport.requests.size, "exactly one RPC call: ${transport.requests}")
            val line = transport.requests.single()
            assertTrue("\"method\":\"send_msg\"" in line, "send_msg method used: $line")
            assertTrue("\"file\":\"/tmp/stored-blob\"" in line, "file field present: $line")
            assertTrue("misc_set_draft" !in line && "misc_send_draft" !in line, "draft RPCs never called: $line")
            assertTrue(transport.requests.none { "draft" in it }, "no draft RPCs called at all: ${transport.requests}")
        } finally {
            core.close()
        }
    }
}
