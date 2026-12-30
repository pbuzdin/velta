package org.velta.kmp

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.yield
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonPrimitive
import org.velta.kmp.core.CorePlatform
import org.velta.kmp.core.RpcTransport
import org.velta.kmp.ui.AppModel
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/** F1: older-page loads must check account + chat (`stillOn`), not chat id alone. */
class OlderPageAccountGuardTest {

    private class AccountedTransport(script: Map<String, String>, private val paged: Boolean) : ScriptedRpcTransport(script) {
        @Volatile var holdMethod: String? = null
        @Volatile private var heldLine: String? = null

        override fun send(line: String) {
            val m = holdMethod
            if (m != null && line.contains("\"$m\"")) {
                holdMethod = null
                heldLine = line
            } else {
                super.send(line)
            }
        }

        fun releaseHeld() {
            val line = heldLine ?: error("no held request")
            heldLine = null
            super.send(line)
        }

        private fun rowJson(acc: Long, id: Int): String {
            val base = if (acc == 1L) 0 else 1000
            return """"$id":{"kind":"message","id":$id,"chatId":5,"fromId":2,"text":"acc$acc-$id","viewType":"Text","state":16,"timestamp":${1_700_000_000 + id - base}}"""
        }

        override fun reshape(method: String, request: JsonObject, scripted: String): String {
            if (method == "get_chat_history_page" && !paged) return "ERROR:method not found"
            if (method != "get_message_ids" && method != "get_messages" && method != "get_chat_history_page") {
                return scripted
            }
            val p = request["params"]!!.jsonArray
            val acc = p[0].jsonPrimitive.content.toLong()
            val base = if (acc == 1L) 0 else 1000
            val all = (base + 1)..(base + 305)
            when (method) {
                "get_message_ids" -> return all.joinToString(",", "[", "]")
                "get_messages" -> return p[1].jsonArray.joinToString(",", "{", "}") {
                    rowJson(acc, it.jsonPrimitive.content.toInt())
                }
                else -> {
                    val limit = p[7].jsonPrimitive.content.toInt()
                    val beforeId = (p[2] as? JsonPrimitive)?.content?.toIntOrNull()
                    val to: Int
                    val from: Int
                    val hasNewer: Boolean
                    if (beforeId != null && beforeId in all) {
                        to = all.indexOf(beforeId)
                        from = (to - limit).coerceAtLeast(0)
                        hasNewer = true
                    } else if (beforeId != null) {
                        to = all.count { it < beforeId }
                        from = (to - limit).coerceAtLeast(0)
                        hasNewer = to < all.count()
                    } else {
                        to = all.count()
                        from = (to - limit).coerceAtLeast(0)
                        hasNewer = false
                    }
                    val slice = all.drop(from).take(to - from)
                    val ids = slice.joinToString(",")
                    val rows = slice.joinToString(",") { rowJson(acc, it) }
                    return """{"ids":[$ids],"messages":{$rows},"hasOlder":${from > 0},"hasNewer":$hasNewer}"""
                }
            }
        }
    }

    private fun script(): Map<String, String> = CONNECT_CHAT_SCRIPT + mapOf(
        "select_account" to "null",
        "start_io_for_all_accounts" to "null",
        "get_account_info" to """{"id":1,"addr":"a@example.org","isConfigured":true}""",
        "get_chatlist_entries" to "[5]",
        "get_chatlist_items_by_entries" to
            """{"5":{"kind":"ChatListItem","id":5,"name":"Chat 5","summaryText2":"x","lastUpdated":1,"freshMessageCounter":0}}""",
        "get_draft" to "null",
        "get_messages" to "{}",
        "get_message_ids" to "[]",
        "remove_draft" to "null",
        "marknoticed_chat" to "null",
        "markseen_msgs" to "null",
        "set_chat_visibility" to "null",
    )

    private fun platform(transport: RpcTransport) = object : CorePlatform {
        override fun accountsDir(): String = "/tmp/velta-kmp-f1-test"
        override fun spawnRpcServer(accountsDir: String): RpcTransport = transport
    }

    private suspend fun awaitOpenChat5(model: AppModel) {
        model.openChat(model.chats.first { it.id == 5L })
        withTimeout(10_000) {
            while (
                (model.screen as? AppModel.Screen.Chat)?.chatId != 5L ||
                model.chatMessages.size != AppModel.MESSAGE_PAGE_SIZE ||
                model.chatLoading
            ) yield()
        }
    }

    private suspend fun startHeldOlderLoad(model: AppModel, transport: AccountedTransport, method: String) {
        transport.holdMethod = method
        model.loadOlderMessages()
        val ok = kotlinx.coroutines.withTimeoutOrNull(10_000) {
            while (transport.holdMethod != null) yield()
            true
        }
        if (ok != true) {
            error("older load never reached held $method; loadingOlder=${model.loadingOlder} chatLoading=${model.chatLoading} tail=${transport.requests.takeLast(8)}")
        }
    }

    private suspend fun finishHeldOlderLoad(model: AppModel, transport: AccountedTransport) {
        transport.releaseHeld()
        withTimeout(10_000) { while (model.loadingOlder) yield() }
    }

    @Test
    fun idListOlderPageDoesNotPrependAfterSwitchToSameChatIdOnOtherAccount() = runBlocking {
        val transport = AccountedTransport(script(), paged = false)
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val model = AppModel(platform(transport), scope)
        try {
            model.connect()
            withTimeout(10_000) { while (model.screen != AppModel.Screen.ChatList) yield() }
            awaitOpenChat5(model)
            assertTrue(model.hasMoreMessages)

            startHeldOlderLoad(model, transport, "get_message_ids")

            model.switchAccount(2L)
            withTimeout(10_000) {
                while (model.accountId != 2L || model.screen != AppModel.Screen.ChatList) yield()
            }
            awaitOpenChat5(model)
            val account2Ids = model.chatMessages.map { it.id }
            assertEquals(((1106L..1305L).toList()), account2Ids)

            finishHeldOlderLoad(model, transport)

            assertEquals(2L, model.accountId)
            assertEquals(account2Ids, model.chatMessages.map { it.id }, "account 1 rows must not enter account 2 window")
            assertTrue(model.chatMessages.all { it.text?.startsWith("acc2-") == true })
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun pagedOlderPageDoesNotPrependAfterSwitchToSameChatIdOnOtherAccount() = runBlocking {
        val transport = AccountedTransport(script(), paged = true)
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val model = AppModel(platform(transport), scope)
        try {
            model.connect()
            withTimeout(10_000) { while (model.screen != AppModel.Screen.ChatList) yield() }
            awaitOpenChat5(model)
            assertTrue(model.hasMoreMessages)
            assertEquals(106L, model.chatMessages.first().id)

            startHeldOlderLoad(model, transport, "get_chat_history_page")

            model.switchAccount(2L)
            withTimeout(10_000) {
                while (model.accountId != 2L || model.screen != AppModel.Screen.ChatList) yield()
            }
            awaitOpenChat5(model)
            assertEquals(1106L, model.chatMessages.first().id)

            finishHeldOlderLoad(model, transport)

            assertEquals(2L, model.accountId)
            assertEquals((1106L..1305L).toList(), model.chatMessages.map { it.id }, "stale paged page not prepended")
            assertEquals(200, model.chatMessages.size)
        } finally {
            scope.cancel()
        }
    }
}
