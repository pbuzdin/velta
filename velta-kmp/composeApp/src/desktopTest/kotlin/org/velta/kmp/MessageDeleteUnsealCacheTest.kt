package org.velta.kmp

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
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

/** N2 remainder: message deletion (incl. disappearing / other chats) drops decrypted media caches. */
class MessageDeleteUnsealCacheTest {

    private fun event(contextId: Long, payload: String) =
        Json.decodeFromString(CoreEvent.serializer(), """{"contextId":$contextId,"event":$payload}""")

    @Test
    fun msgDeletedEventWipesUnsealedCacheEvenForBackgroundChats() = runBlocking {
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

            model.handleEvent(event(1L, """{"kind":"MsgDeleted","chatId":5,"msgId":10}"""))
            assertEquals(1, wipes.get(), "foreground deletion wipes cache synchronously")

            model.handleEvent(event(2L, """{"kind":"MsgDeleted","chatId":5,"msgId":11}"""))
            assertEquals(2, wipes.get(), "other-account / background disappearing deletion also wipes")

            model.handleEvent(event(1L, """{"kind":"MsgDeleted","chatId":0,"msgId":0}"""))
            assertEquals(3, wipes.get(), "bulk deletion without msgId wipes")

            model.handleEvent(event(1L, """{"kind":"MsgsChanged","chatId":5,"msgId":12}"""))
            model.handleEvent(event(1L, """{"kind":"MsgDelivered","chatId":5,"msgId":12}"""))
            assertEquals(3, wipes.get(), "non-deletion events do not wipe")
        } finally {
            scope.cancel()
        }
    }
}
