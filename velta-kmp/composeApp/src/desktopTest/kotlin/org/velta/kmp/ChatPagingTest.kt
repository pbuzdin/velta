package org.velta.kmp

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.yield
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.velta.kmp.core.CorePlatform
import org.velta.kmp.core.RpcTransport
import org.velta.kmp.ui.AppModel
import org.velta.kmp.ui.L
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * #223 chat paging: opening a chat fetches only the LAST window of message
 * ids; scrolling near the older end fetches the page before it; a reload
 * preserves the wider window the user already pulled in.
 */
class ChatPagingTest {

    private val totalMessages = AppModel.MESSAGE_PAGE_SIZE + 105 // forces a second page

    private fun allIds(): String = (1..totalMessages).joinToString(",", "[", "]")

    private fun allMessages(): String {
        val entries = (1..totalMessages).joinToString(",") { n ->
            """"$n":{"kind":"message","id":$n,"chatId":5,"fromId":2,"text":"m$n","viewType":"Text","state":16,"timestamp":${1_700_000_000 + n}}"""
        }
        return "{$entries}"
    }

    private fun scriptedPlatform(transport: RpcTransport): CorePlatform = object : CorePlatform {
        override fun accountsDir(): String = "/tmp/velta-kmp-paging-test"
        override fun spawnRpcServer(accountsDir: String): RpcTransport = transport
    }

    /** Params array of the Nth get_messages request. */
    private fun windowOf(transport: ScriptedRpcTransport, nth: Int): List<Long> {
        val line = transport.requests.filter { "\"get_messages\"" in it }[nth]
        val params = Json.parseToJsonElement(line).jsonObject["params"]!!.jsonArray
        return params[1].jsonArray.map { it.jsonPrimitive.content.toLong() }
    }

    private suspend fun awaitRequests(transport: ScriptedRpcTransport, method: String, count: Int) {
        withTimeout(10_000) {
            while (transport.requests.count { "\"$method\"" in it } < count) yield()
        }
    }

    /** Waits until the model STATE settles — a sent request is not a processed
     * response, and the load* paths flip state only after decoding. */
    private suspend fun awaitState(condition: () -> Boolean) {
        withTimeout(10_000) {
            while (!condition()) yield()
        }
    }

    @Test
    fun chatOpensOnLastPageAndLoadOlderFetchesTheRest() = runBlocking {
        val transport = ScriptedRpcTransport(
            CONNECT_CHAT_SCRIPT + mapOf(
                "get_message_ids" to allIds(),
                "get_messages" to allMessages(),
            ),
        )
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val model = AppModel(scriptedPlatform(transport), scope)
        try {
            model.connect()
            withTimeout(10_000) { while (model.screen != AppModel.Screen.ChatList) yield() }
            model.openChat(model.chats.first())
            withTimeout(10_000) { while (model.screen !is AppModel.Screen.Chat) yield() }

            awaitRequests(transport, "get_messages", 1)
            // loadOlderMessages is a no-op while chatLoading is still true, so
            // wait for the open load to finish completely (CI race).
            awaitState { model.hasMoreMessages && !model.chatLoading } // open page processed
            val firstWindow = windowOf(transport, 0)
            assertEquals(AppModel.MESSAGE_PAGE_SIZE, firstWindow.size, "open must fetch the LAST page only")
            assertEquals(totalMessages.toLong(), firstWindow.last(), "the window must cover the NEWEST ids")
            assertEquals((totalMessages - AppModel.MESSAGE_PAGE_SIZE + 1).toLong(), firstWindow.first())
            assertTrue(model.hasMoreMessages, "older pages must be announced")

            model.loadOlderMessages()
            awaitRequests(transport, "get_messages", 2)
            awaitState { !model.hasMoreMessages } // older page processed
            val secondWindow = windowOf(transport, 1)
            assertEquals(totalMessages - AppModel.MESSAGE_PAGE_SIZE, secondWindow.size, "the remainder is one page")
            assertEquals(1L, secondWindow.first())
            assertFalse(model.hasMoreMessages, "nothing older than page one")
        } finally {
            scope.cancel()
        }
    }

    /** Last page of [totalMessages], oldest first, as get_chat_history_page returns it. */
    private fun historyPage(from: Int, to: Int, hasOlder: Boolean, hasNewer: Boolean): String {
        val ids = (from..to).joinToString(",")
        val entries = (from..to).joinToString(",") { n ->
            """"$n":{"kind":"message","id":$n,"chatId":5,"fromId":2,"text":"m$n","viewType":"Text","state":16,"timestamp":${1_700_000_000 + n}}"""
        }
        return """{"ids":[$ids],"messages":{$entries},"hasOlder":$hasOlder,"hasNewer":$hasNewer}"""
    }

    @Test
    fun chatOpensOnHistoryPageWithoutTheFullIdList() = runBlocking {
        val pageStart = totalMessages - AppModel.MESSAGE_PAGE_SIZE + 1
        val transport = ScriptedRpcTransport(
            CONNECT_CHAT_SCRIPT + mapOf(
                "get_chat_history_page" to historyPage(pageStart, totalMessages, hasOlder = true, hasNewer = false),
            ),
        )
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val model = AppModel(scriptedPlatform(transport), scope)
        try {
            model.connect()
            withTimeout(10_000) { while (model.screen != AppModel.Screen.ChatList) yield() }
            model.openChat(model.chats.first())
            awaitState { model.chatMessages.size == AppModel.MESSAGE_PAGE_SIZE && !model.chatLoading }
            assertEquals(0, transport.requests.count { "\"get_message_ids\"" in it })
            assertEquals(0, transport.requests.count { "\"get_messages\"" in it })
            assertEquals(pageStart.toLong(), model.chatMessages.first().id)
            assertEquals(totalMessages.toLong(), model.chatMessages.last().id)
            assertTrue(model.hasMoreMessages)
            val params = Json.parseToJsonElement(
                transport.requests.first { "\"get_chat_history_page\"" in it },
            ).jsonObject["params"]!!.jsonArray
            assertEquals(AppModel.MESSAGE_PAGE_SIZE, params[7].jsonPrimitive.content.toInt())
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun reloadAfterNewMessageKeepsTheLoadedWindow() = runBlocking {
        val transport = ScriptedRpcTransport(
            CONNECT_CHAT_SCRIPT + mapOf(
                "get_message_ids" to allIds(),
                "get_messages" to allMessages(),
            ),
        )
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val model = AppModel(scriptedPlatform(transport), scope)
        try {
            model.connect()
            withTimeout(10_000) { while (model.screen != AppModel.Screen.ChatList) yield() }
            model.openChat(model.chats.first())
            withTimeout(10_000) { while (model.screen !is AppModel.Screen.Chat) yield() }
            awaitRequests(transport, "get_messages", 1)
            awaitState { model.hasMoreMessages && !model.chatLoading }
            val openWindowTop = windowOf(transport, 0).first()
            model.loadOlderMessages()
            awaitRequests(transport, "get_messages", 2)
            awaitState { !model.hasMoreMessages }

            // Re-opening the SAME chat must NOT shrink the window back to the
            // last page — the user already pulled the older history in.
            model.openChat(model.chats.first())
            awaitRequests(transport, "get_messages", 3)
            // The reload is done when its load job's `finally` cleared
            // chatLoading (request 3 is only sent from inside that job, so
            // chatLoading is already true here). Do NOT wait on chatMessages
            // for this: it still holds the fully-loaded list from before the
            // reload, so any size check passes at once and the assertions
            // below raced the reload (flaked on master CI, 2026-12-02).
            awaitState { !model.chatLoading && model.chatMessages.isNotEmpty() }
            assertTrue(model.hasMoreMessages, "the preserved window still has older pages")
            assertEquals(
                openWindowTop,
                windowOf(transport, 2).first(),
                "reload must keep fetching from the preserved window top",
            )
        } finally {
            scope.cancel()
        }
    }

    // ---- #899 P3-1: a reload of a suffix longer than one JUMP window ----

    /** Fake core get_chat_history_page over ids 1..[total] with the real
     *  core/src/chat.rs window semantics (history_from / history_before /
     *  history_tail): from_id is the INCLUSIVE suffix capped at limit with
     *  hasNewer = rows above the window; before_id is the newest `limit` rows
     *  strictly before that id; a bare limit is the newest rows. Ids are
     *  returned ascending, timestamps ascend with the id. */
    private class HistoryWindowRpcTransport(private val total: Int) :
        ScriptedRpcTransport(CONNECT_CHAT_SCRIPT) {
        override fun reshape(method: String, request: JsonObject, scripted: String): String {
            if (method != "get_chat_history_page") return scripted
            val p = request["params"]!!.jsonArray
            val limit = p[7].jsonPrimitive.content.toInt()
            val arg = { i: Int -> (p[i] as? JsonPrimitive)?.content?.toLongOrNull() }
            val window = { from: Int, to: Int, hasOlder: Boolean, hasNewer: Boolean ->
                val ids = if (from > to) "" else (from..to).joinToString(",")
                val entries = if (from > to) "" else (from..to).joinToString(",") { n ->
                    """"$n":{"kind":"message","id":$n,"chatId":5,"fromId":2,"text":"m$n","viewType":"Text","state":16,"timestamp":${1_700_000_000 + n}}"""
                }
                """{"ids":[$ids],"messages":{$entries},"hasOlder":$hasOlder,"hasNewer":$hasNewer}"""
            }
            return when {
                arg(5) != null -> {
                    val from = arg(5)!!.toInt()
                    val to = (from + limit - 1).coerceAtMost(total)
                    window(from, to, from > 1, to < total)
                }
                arg(2) != null -> {
                    val to = arg(2)!!.toInt() - 1
                    val from = (to - limit + 1).coerceAtLeast(1)
                    window(from, to, from > 1, true)
                }
                else -> window((total - limit + 1).coerceAtLeast(1), total, total > limit, false)
            }
        }
    }

    @Test
    fun reloadOfAHugeSuffixChainsTheMiddleWindows() = runBlocking {
        // 5000 rows with the loaded window pulled back to row 1: the reload
        // suffix spans three JUMP_MAX_MESSAGES windows. The pre-fix reload
        // fetched the first suffix window plus the newest-2000 tail and
        // silently dropped rows 2001..3000 — the old id-list path fetched the
        // whole suffix uncapped and never had a hole.
        val total = 5000
        val transport = HistoryWindowRpcTransport(total)
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val model = AppModel(scriptedPlatform(transport), scope)
        try {
            model.connect()
            withTimeout(10_000) { while (model.screen != AppModel.Screen.ChatList) yield() }
            model.openChat(model.chats.first())
            awaitState { model.chatMessages.size == AppModel.MESSAGE_PAGE_SIZE && !model.chatLoading }
            // Pull the window back to row 1: 24 older pages of 200 rows.
            var size = model.chatMessages.size
            while (model.hasMoreMessages) {
                model.loadOlderMessages()
                size += AppModel.MESSAGE_PAGE_SIZE
                awaitState { model.chatMessages.size >= size }
            }
            assertEquals(total, model.chatMessages.size)
            assertEquals((1L..total).toList(), model.chatMessages.map { it.id })

            // Re-opening the SAME chat reloads the paged suffix: the chain
            // must walk the middle windows, not jump straight to the tail.
            model.openChat(model.chats.first())
            awaitRequests(transport, "get_chat_history_page", 27) // 25 walked + first TWO chain pages
            awaitState { !model.chatLoading }
            assertEquals(
                28,
                transport.requests.count { "\"get_chat_history_page\"" in it },
                "3 chained suffix windows, not suffix + tail",
            )
            assertEquals((1L..total).toList(), model.chatMessages.map { it.id }, "no hole between the chained windows")
            assertEquals(total, model.chatMessages.map { it.id }.distinct().size, "chain overlaps are deduped")
            assertFalse(model.hasMoreMessages, "nothing older than row 1")
        } finally {
            scope.cancel()
        }
    }

    // ---- #511: guard-flag races (the d9a98860 ordering) ----
    // A guard that resets only in `finally` stays up AFTER the observable
    // state (toast / rows / prepend count) is written; an observer reacting
    // to that state re-enters the same call and is silently dropped. The
    // fix drops the guard BEFORE the first observable write, so a re-entrant
    // call issued as soon as the state is visible must be honored.

    private fun idsJson(n: Int): String = (1..n).joinToString(",", "[", "]")

    /** English key of the jump-to-deleted-message toast; compare via L.t so
     *  the check holds whatever language L.lang is set to. */
    private val GONE_TOAST = "Message is no longer in this chat's history"

    private fun messagesJson(n: Int): String {
        val entries = (1..n).joinToString(",") { m ->
            """"$m":{"kind":"message","id":$m,"chatId":5,"fromId":2,"text":"m$m","viewType":"Text","state":16,"timestamp":${1_700_000_000 + m}}"""
        }
        return "{$entries}"
    }

    private fun raceTransport(n: Int) = WindowRpcTransport(
        CONNECT_CHAT_SCRIPT + mapOf(
            "get_message_ids" to idsJson(n),
            "get_messages" to messagesJson(n),
        ),
    )

    @Test
    fun jumpReentryAfterTheGoneToastIsHonored() = runBlocking {
        // 305 ids → the open window covers [106..305]. First jump hits the
        // Gone toast; the re-entry fired on that toast must run its own RPC
        // jump (id 50 lives before the window) and land, not get dropped by
        // jumpInFlight still up from the first jump.
        val transport = raceTransport(AppModel.MESSAGE_PAGE_SIZE + 105)
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val model = AppModel(scriptedPlatform(transport), scope)
        try {
            model.connect()
            withTimeout(10_000) { while (model.screen != AppModel.Screen.ChatList) yield() }
            model.openChat(model.chats.first())
            awaitState { !model.chatLoading && model.chatMessages.isNotEmpty() }
            assertEquals(AppModel.MESSAGE_PAGE_SIZE, model.chatMessages.size)

            model.jumpToMessage(10_000L)
            awaitState { model.toast == L.t(GONE_TOAST) }
            model.jumpToMessage(50L)
            awaitState { model.pendingJumpToId == 50L }
            // jumpPlan loads idx-20 context: id 50 (idx 49) plans from=29 →
            // 76 rows in front of the 200-row window.
            assertEquals(AppModel.MESSAGE_PAGE_SIZE + 76, model.chatMessages.size, "the page before the window was prepended")
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun loadOlderReentryAfterThePrependIsHonored() = runBlocking {
        // 505 ids → two full older pages. The second loadOlderMessages is
        // issued the moment the first prepend is visible; it must not be
        // dropped by a loadingOlder that resets only after these writes.
        val transport = raceTransport(2 * AppModel.MESSAGE_PAGE_SIZE + 105)
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val model = AppModel(scriptedPlatform(transport), scope)
        try {
            model.connect()
            withTimeout(10_000) { while (model.screen != AppModel.Screen.ChatList) yield() }
            model.openChat(model.chats.first())
            awaitState { !model.chatLoading && model.chatMessages.isNotEmpty() }

            model.loadOlderMessages()
            awaitState { model.pendingPrependCount == AppModel.MESSAGE_PAGE_SIZE }
            model.loadOlderMessages()
            awaitState { model.chatMessages.size == 2 * AppModel.MESSAGE_PAGE_SIZE + 105 }
            assertFalse(model.hasMoreMessages, "all three pages loaded")
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun loadOlderIsAcceptedWhileRowsFromTheOpenAreStillLanding() = runBlocking {
        // The chatLoading variant: rows become observable while the open
        // load is still unwinding (chatLoading reset only in its `finally`
        // pre-fix). A scroll firing loadOlderMessages right at that moment
        // must be honored — chatLoading already dropped BEFORE the rows.
        val transport = raceTransport(AppModel.MESSAGE_PAGE_SIZE + 105)
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val model = AppModel(scriptedPlatform(transport), scope)
        try {
            model.connect()
            withTimeout(10_000) { while (model.screen != AppModel.Screen.ChatList) yield() }
            model.openChat(model.chats.first())
            awaitState { model.chatMessages.size == AppModel.MESSAGE_PAGE_SIZE }
            model.loadOlderMessages()
            awaitState { model.pendingPrependCount == 105 }
        } finally {
            scope.cancel()
        }
    }
}
