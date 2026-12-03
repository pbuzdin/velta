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
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * Opening a chat must not reload itself: marknoticed (sent on open) comes
 * back as MsgsNoticed and the summary update as ChatlistItemChanged — both
 * used to route into a full loadMessages() that refetched and rebuilt the
 * freshly built message window. Both are badge/list events (web rpc-core
 * only invalidates the id cache for MsgsNoticed; web app.js refreshes only
 * the list for chatlist-item-changed): the window rides IncomingMsg and
 * per-message events (#507).
 */
class ChatOpenReloadTest {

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
        "markseen_msgs" to "null",
        "misc_set_draft" to "null",
    )

    private class Fixture(val transport: ScriptedRpcTransport, val model: AppModel, val scope: CoroutineScope)

    private suspend fun started(): Fixture {
        val transport = ScriptedRpcTransport(script())
        val platform = object : CorePlatform {
            override fun accountsDir(): String = "/tmp/velta-kmp-openreload-test"
            override fun spawnRpcServer(accountsDir: String): RpcTransport = transport
        }
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val model = AppModel(platform, scope)
        model.connect()
        withTimeout(10_000) { while (model.screen != AppModel.Screen.ChatList || model.chats.isEmpty()) yield() }
        return Fixture(transport, model, scope)
    }

    private fun count(t: ScriptedRpcTransport, method: String) = t.requests.count { "\"$method\"" in it }

    private fun event(json: String) =
        Json.decodeFromString(CoreEvent.serializer(), """{"contextId":1,"event":$json}""")

    /** Waits out the 200 ms reload coalescing window plus the calls it fires. */
    private suspend fun settle() = delay(700)

    @Test
    fun msgsNoticedAndChatlistItemChangedDoNotRefetchTheOpenWindow() = runBlocking {
        val f = started()
        try {
            f.model.openChat(f.model.chats.first())
            withTimeout(10_000) { while (f.model.chatMessages.isEmpty()) yield() }
            delay(400) // the initial reload coalescing may still be in flight
            val idsLoads = count(f.transport, "get_message_ids")
            val msgLoads = count(f.transport, "get_messages")

            // What open() itself triggers: marknoticed answers as MsgsNoticed,
            // the summary update lands as ChatlistItemChanged.
            f.model.handleEvent(event("""{"kind":"MsgsNoticed","chatId":5}"""))
            f.model.handleEvent(event("""{"kind":"ChatlistItemChanged","chatId":5}"""))
            f.settle()

            assertEquals(idsLoads, count(f.transport, "get_message_ids"), "badge events must not refetch message ids")
            assertEquals(msgLoads, count(f.transport, "get_messages"), "badge events must not refetch the message window")

            // The chat LIST did refresh (badge/summary) — loadChats runs.
            assertTrue(count(f.transport, "get_chatlist_entries") >= 2, "list refresh ran for the badge events")
        } finally {
            f.scope.cancel()
        }
    }

    @Test
    fun perMessageEventsStillTargetJustTheNamedMessage() = runBlocking {
        val f = started()
        try {
            f.model.openChat(f.model.chats.first())
            withTimeout(10_000) { while (f.model.chatMessages.isEmpty()) yield() }
            delay(400)
            val msgLoads = count(f.transport, "get_messages")
            val idsLoads = count(f.transport, "get_message_ids")

            f.model.handleEvent(event("""{"kind":"ReactionsChanged","chatId":5,"msgId":41}"""))
            f.settle()

            assertEquals(idsLoads, count(f.transport, "get_message_ids"), "no id-list refetch for a single message")
            assertEquals(msgLoads + 1, count(f.transport, "get_messages"), "exactly the named message is refetched")
            assertEquals(2, f.model.chatMessages.size, "window content intact")
        } finally {
            f.scope.cancel()
        }
    }
}
