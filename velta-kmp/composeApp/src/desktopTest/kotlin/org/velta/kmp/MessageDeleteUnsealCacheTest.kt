package org.velta.kmp

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.yield
import kotlinx.serialization.json.Json
import org.velta.kmp.core.CoreEvent
import org.velta.kmp.core.CorePlatform
import org.velta.kmp.core.RpcTransport
import org.velta.kmp.ui.AppModel
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.Test
import kotlin.test.assertEquals

/** Message deletions coalesce decrypted-cache wipes and skip other accounts. */
class MessageDeleteUnsealCacheTest {

    private fun event(contextId: Long, payload: String) =
        Json.decodeFromString(CoreEvent.serializer(), """{"contextId":$contextId,"event":$payload}""")

    @Test
    fun msgDeletedBurstsCoalesceWipesAndSkipOtherAccounts() = runBlocking {
        val wipes = AtomicInteger()
        val transport = ScriptedRpcTransport(
            CONNECT_CHAT_SCRIPT + mapOf(
                "get_chat_history_page" to "ERROR:method not found",
                "get_message_ids" to "[]",
                "get_draft" to "null",
            ),
        )
        val platform = object : CorePlatform {
            override fun accountsDir(): String = "/tmp/velta-kmp-unseal-wipe-test"
            override fun spawnRpcServer(accountsDir: String): RpcTransport = transport
            override fun wipeUnsealedMediaCache() {
                wipes.incrementAndGet()
            }
        }
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val model = AppModel(platform, scope)
        try {
            model.connect()
            withTimeout(10_000) { while (model.screen != AppModel.Screen.ChatList) yield() }
            assertEquals(1L, model.accountId)
            assertEquals(0, wipes.get())

            // Expiry batch of 20 deletions in current account -> ONE coalesced wipe.
            for (i in 0 until 20) {
                model.handleEvent(event(1L, """{"kind":"MsgDeleted","chatId":5,"msgId":${10 + i}}"""))
            }
            withTimeout(5_000) { while (wipes.get() < 1) delay(20) }
            delay(600)
            assertEquals(1, wipes.get(), "burst of 20 MsgDeleted events produces one coalesced wipe")

            // Other account (contextId=2 != model.accountId=1): must not wipe.
            for (i in 0 until 5) {
                model.handleEvent(event(2L, """{"kind":"MsgDeleted","chatId":5,"msgId":${100 + i}}"""))
            }
            model.handleEvent(event(1L, """{"kind":"MsgsChanged","chatId":5,"msgId":12}"""))
            model.handleEvent(event(1L, """{"kind":"MsgDelivered","chatId":5,"msgId":12}"""))
            delay(600)
            assertEquals(1, wipes.get(), "other-account deletes and non-delete events do not wipe")

            // Next quiet-separated deletion burst triggers exactly one more wipe.
            model.handleEvent(event(1L, """{"kind":"MsgDeleted","chatId":0,"msgId":0}"""))
            withTimeout(5_000) { while (wipes.get() < 2) delay(20) }
            delay(600)
            assertEquals(2, wipes.get(), "later deletion burst coalesces to one more wipe")
        } finally {
            scope.cancel()
        }
    }
}
