package org.velta.kmp

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.yield
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonPrimitive
import org.velta.kmp.core.CorePlatform
import org.velta.kmp.core.RpcTransport
import org.velta.kmp.ui.AppModel
import java.util.concurrent.CopyOnWriteArrayList
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * A mid-session core drop self-heals via onCoreDead → connect() →
 * resumeSession(). The reconnect must NOT stomp the open chat: the app used
 * to land on the chat list, which reads as "the chat closed on its own".
 * The kept chat reloads its window from the new core; a chat of a DIFFERENT
 * resumed account does not survive (it would show stale data).
 */
class ReconnectKeepsChatTest {

    /** One configured account (1) + chat 5 with two messages. */
    private fun script() = mapOf(
        "get_system_info" to """{"deltachat_core_version":"v2.69.0"}""",
        "get_all_account_ids" to "[1]",
        "get_selected_account_id" to "1",
        "get_account_info" to """{"id":1,"addr":"a@example.org","isConfigured":true}""",
        "get_chatlist_entries" to "[5]",
        "get_chatlist_items_by_entries" to
            """{"5":{"kind":"ChatListItem","id":5,"name":"Alice","summaryText2":"x","lastUpdated":1,"freshMessageCounter":0}}""",
        "select_account" to "null",
        "start_io_for_all_accounts" to "null",
        "get_message_ids" to "[41,42]",
        "get_messages" to """{
            "41":{"kind":"message","id":41,"chatId":5,"fromId":2,"text":"hi","viewType":"Text","state":16,"timestamp":1700000001},
            "42":{"kind":"message","id":42,"chatId":5,"fromId":1,"text":"mine","viewType":"Text","state":26,"timestamp":1700000002}}""",
    )

    /** [ScriptedRpcTransport] whose RPC stream can exit on demand — the test
     *  shape of the core dropping (RpcClient's onDead fires, connect()
     *  self-heals against the next transport the platform hands out). */
    private class DeathRpcTransport(
        script: Map<String, String>,
        private val accountInfoById: Map<String, String> = emptyMap(),
    ) : ScriptedRpcTransport(script) {
        private var exit: (() -> Unit)? = null
        override fun start(onLine: (String) -> Unit, onExit: () -> Unit) {
            exit = onExit
            super.start(onLine, onExit)
        }
        override fun reshape(
            method: String,
            request: kotlinx.serialization.json.JsonObject,
            scripted: String,
        ): String {
            if (accountInfoById.isNotEmpty() && method == "get_account_info") {
                val id = request["params"]?.jsonArray?.firstOrNull()?.jsonPrimitive?.content
                return accountInfoById[id] ?: scripted
            }
            return scripted
        }
        fun die() = exit?.invoke()
    }

    /** Two accounts on the resumed core; account 2 is selected. get_account_info
     *  carries a placeholder — reshape() replaces it per requested id (an
     *  unscripted method returns before reshape ever runs). */
    private fun twoAccountScript() = mapOf(
        "get_system_info" to """{"deltachat_core_version":"v2.69.0"}""",
        "get_all_account_ids" to "[1,2]",
        "get_selected_account_id" to "2",
        "get_account_info" to """{"id":1,"addr":"a@example.org","isConfigured":true}""",
        "get_chatlist_entries" to "[6]",
        "get_chatlist_items_by_entries" to
            """{"6":{"kind":"ChatListItem","id":6,"name":"Bob","summaryText2":"x","lastUpdated":1,"freshMessageCounter":0}}""",
        "select_account" to "null",
        "start_io_for_all_accounts" to "null",
        "get_message_ids" to "[]",
    )

    @Test
    fun reconnectKeepsTheOpenChatAndReloadsItsWindow() = runBlocking {
        val transports = CopyOnWriteArrayList<DeathRpcTransport>()
        val platform = object : CorePlatform {
            override fun accountsDir(): String = "/tmp/velta-kmp-reconnect-test"
            override fun spawnRpcServer(accountsDir: String): RpcTransport =
                DeathRpcTransport(script()).also { transports.add(it) }
        }
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val model = AppModel(platform, scope)
        try {
            model.connect()
            withTimeout(10_000) { while (model.screen != AppModel.Screen.ChatList || model.chats.isEmpty()) yield() }

            model.openChat(model.chats.first())
            withTimeout(10_000) { while (model.chatMessages.isEmpty()) yield() }
            assertEquals(5L, (model.screen as AppModel.Screen.Chat).chatId)

            transports.first().die()
            // onCoreDead waits 2 s before the self-heal connect; then the
            // kept chat's window must reload from the SECOND transport.
            withTimeout(15_000) {
                while (transports.size < 2) delay(50)
                while (transports[1].requests.none { "\"get_messages\"" in it }) delay(50)
            }
            assertTrue(model.connected, "model must be reconnected")
            assertTrue(model.screen is AppModel.Screen.Chat, "open chat must survive the reconnect")
            assertEquals(5L, (model.screen as AppModel.Screen.Chat).chatId)
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun reconnectResumingADifferentAccountDropsTheStaleChat() = runBlocking {
        val transports = CopyOnWriteArrayList<DeathRpcTransport>()
        val perAccountInfo = mapOf(
            "1" to """{"id":1,"addr":"a@example.org","isConfigured":true}""",
            "2" to """{"id":2,"addr":"b@example.org","isConfigured":true}""",
        )
        val platform = object : CorePlatform {
            override fun accountsDir(): String = "/tmp/velta-kmp-reconnect-test"
            var n = 0
            override fun spawnRpcServer(accountsDir: String): RpcTransport =
                (if (n++ == 0) DeathRpcTransport(script()) else DeathRpcTransport(twoAccountScript(), perAccountInfo))
                    .also { transports.add(it) }
        }
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val model = AppModel(platform, scope)
        try {
            model.connect()
            withTimeout(10_000) { while (model.screen != AppModel.Screen.ChatList || model.chats.isEmpty()) yield() }
            model.openChat(model.chats.first())
            withTimeout(10_000) { while (model.chatMessages.isEmpty()) yield() }
            assertEquals(1L, model.accountId)

            transports.first().die()
            // The core resumes account 2: the account-1 chat on screen is
            // stale — the resume drops it to the (new account's) list. Wait
            // for BOTH (accountId flips before the screen does).
            withTimeout(15_000) {
                while (model.accountId != 2L || model.screen != AppModel.Screen.ChatList) delay(50)
            }
            assertEquals(AppModel.Screen.ChatList, model.screen)
        } finally {
            scope.cancel()
        }
    }
}
