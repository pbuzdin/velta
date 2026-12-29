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
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.velta.kmp.core.CoreEvent
import org.velta.kmp.core.CorePlatform
import org.velta.kmp.core.RpcTransport
import org.velta.kmp.ui.AppModel
import org.velta.kmp.ui.L
import org.velta.kmp.ui.OpenScroll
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

    /** Fake core get_chat_history_page over [order] (row ids, oldest first)
     *  with the real core/src/chat.rs window semantics (history_from /
     *  history_before / history_tail): from_id is the INCLUSIVE suffix capped
     *  at limit with hasNewer = rows above the window; before_id is the newest
     *  `limit` rows strictly before that id; a bare limit, or an id the chat
     *  no longer has, is the newest rows with hasNewer = false. Timestamps
     *  ascend with the chat order. */
    private class HistoryWindowRpcTransport(private val order: List<Int>) :
        ScriptedRpcTransport(CONNECT_CHAT_SCRIPT + ("get_messages" to "{}")) {
        constructor(total: Int) : this((1..total).toList())

        /** Rows deleted in the core; the client learns of them by event only. */
        val deleted: MutableSet<Int> = java.util.concurrent.ConcurrentHashMap.newKeySet()

        /** Set = the next history request is parked here instead of answered. */
        @Volatile var holdNextPage = false
        @Volatile var heldPage: String? = null

        fun releaseHeldPage() = super.send(heldPage!!)

        /** Message rows sent in history pages. */
        val rowsServed = java.util.concurrent.atomic.AtomicInteger()

        /** This row is deleted right after the first history page is answered. */
        @Volatile var deleteAfterFirstPage: Int? = null

        override fun send(line: String) {
            if (holdNextPage && "\"get_chat_history_page\"" in line) {
                holdNextPage = false
                heldPage = line
            } else {
                super.send(line)
            }
        }

        private fun entry(n: Int) =
            """"$n":{"kind":"message","id":$n,"chatId":5,"fromId":2,"text":"m$n","viewType":"Text","state":16,"timestamp":${1_700_000_000 + order.indexOf(n)}}"""

        override fun reshape(method: String, request: JsonObject, scripted: String): String {
            val p = request["params"] as? kotlinx.serialization.json.JsonArray
            val rows = order.filter { it !in deleted }
            when (method) {
                "get_message_ids" -> return rows.joinToString(",", "[", "]")
                "get_messages" -> return p!![1].jsonArray.map { it.jsonPrimitive.content.toInt() }
                    .filter { it in rows }.joinToString(",", "{", "}") { entry(it) }
                "get_chat_history_page" -> {}
                else -> return scripted
            }
            val limit = p!![7].jsonPrimitive.content.toInt()
            val arg = { i: Int -> rows.indexOf((p[i] as? JsonPrimitive)?.content?.toIntOrNull() ?: -1) }
            val window = { from: Int, to: Int, hasNewer: Boolean ->
                val ids = rows.subList(from, to)
                rowsServed.addAndGet(ids.size)
                deleteAfterFirstPage?.let { deleted += it }
                """{"ids":[${ids.joinToString(",")}],"messages":{${ids.joinToString(",") { entry(it) }}},"hasOlder":${from > 0},"hasNewer":$hasNewer}"""
            }
            return when {
                arg(5) >= 0 -> {
                    val to = (arg(5) + limit).coerceAtMost(rows.size)
                    window(arg(5), to, to < rows.size)
                }
                arg(2) >= 0 -> window((arg(2) - limit).coerceAtLeast(0), arg(2), true)
                else -> window((rows.size - limit).coerceAtLeast(0), rows.size, false)
            }
        }
    }

    /** Opens the chat of [transport] on its newest page and runs [block]. */
    private fun onPagedChat(transport: HistoryWindowRpcTransport, block: suspend (AppModel) -> Unit) = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val model = AppModel(scriptedPlatform(transport), scope)
        try {
            model.connect()
            withTimeout(10_000) { while (model.screen != AppModel.Screen.ChatList) yield() }
            model.openChat(model.chats.first())
            awaitState { model.chatMessages.size == AppModel.MESSAGE_PAGE_SIZE && !model.chatLoading }
            block(model)
        } finally {
            scope.cancel()
        }
    }

    private fun AppModel.windowIds(): List<Long> = chatMessages.map { it.id }

    private fun coreEvent(json: String) =
        Json.decodeFromString(CoreEvent.serializer(), """{"contextId":1,"event":$json}""")

    // ---- The oldest loaded row is the paging anchor; core answers an id it
    // no longer has with the NEWEST page. ----

    @Test
    fun loadOlderAfterTheOldestLoadedRowWasDeletedAddsNoDuplicates() {
        val transport = HistoryWindowRpcTransport(505)
        onPagedChat(transport) { model ->
            assertEquals(306L, model.windowIds().first())
            transport.deleted += 306
            model.handleEvent(coreEvent("""{"kind":"MsgDeleted","chatId":5,"msgId":306}"""))
            awaitState { model.windowIds().first() == 307L }

            model.loadOlderMessages()
            awaitState { model.chatMessages.size > 199 }
            assertEquals((106L..305L) + (307L..505L), model.windowIds())
            assertTrue(model.hasMoreMessages)
            assertEquals(
                2,
                transport.requests.count { "\"get_chat_history_page\"" in it },
                "the deletion moved the anchor: one page, no retry",
            )
        }
    }

    @Test
    fun loadOlderBeforeTheDeletionEventAddsNoDuplicates() {
        // The core dropped the anchor row, the event is still on its way.
        val transport = HistoryWindowRpcTransport(505)
        onPagedChat(transport) { model ->
            transport.deleted += listOf(306, 307)
            model.loadOlderMessages()
            awaitState { model.chatMessages.size > AppModel.MESSAGE_PAGE_SIZE }
            val ids = model.windowIds()
            assertEquals(ids.distinct(), ids, "a repeated id is a repeated LazyColumn key")
            assertEquals((106L..505L).toList(), ids)
        }
    }

    @Test
    fun reloadAfterTheOldestLoadedRowWasDeletedKeepsTheWindow() {
        // Core follows MsgDeleted with a MsgsChanged that names no message:
        // the open chat reloads from an anchor that is gone.
        val transport = HistoryWindowRpcTransport(1500)
        onPagedChat(transport) { model ->
            transport.deleted += 1301
            model.handleEvent(coreEvent("""{"kind":"MsgDeleted","chatId":5,"msgId":1301}"""))
            model.handleEvent(coreEvent("""{"kind":"MsgsChanged","chatId":5,"msgId":0}"""))
            awaitState { model.windowIds().first() != 1301L }
            assertEquals((1302L..1500L).toList(), model.windowIds())
            assertTrue(model.hasMoreMessages)
        }
    }

    // ---- Open at the first unread row when it is above the newest page ----

    /** Opens the chat at first unread row [first] and runs [block] once rows show. */
    private fun onUnreadChat(
        transport: HistoryWindowRpcTransport,
        first: Int,
        unread: Int,
        block: suspend (AppModel) -> Unit,
    ) = runBlocking {
        transport.dynamic["get_chatlist_items_by_entries"] =
            """{"5":{"kind":"ChatListItem","id":5,"name":"Test Chat","summaryText2":"x","lastUpdated":1,"freshMessageCounter":$unread}}"""
        transport.dynamic["get_first_unread_message_of_chat"] = "$first"
        transport.dynamic["marknoticed_chat"] = "null"
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val model = AppModel(scriptedPlatform(transport), scope)
        try {
            model.connect()
            withTimeout(10_000) { while (model.screen != AppModel.Screen.ChatList) yield() }
            model.openChat(model.chats.first())
            awaitState { model.chatMessages.isNotEmpty() && !model.chatLoading }
            block(model)
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun openAtAFarUnreadRowLoadsOnlyDownToIt() {
        val transport = HistoryWindowRpcTransport(5000)
        onUnreadChat(transport, first = 4751, unread = 250) { model ->
            assertEquals((4741L..5000L).toList(), model.windowIds(), "the unread rows and 10 above them")
            assertEquals(4751L, model.unreadLineId)
            assertEquals(OpenScroll.Unread(4751L), model.openScroll)
            assertTrue(model.hasMoreMessages)
            assertTrue(transport.rowsServed.get() <= 460, "loaded ${transport.rowsServed.get()} rows for 260 shown")

            model.loadOlderMessages()
            awaitState { model.chatMessages.size > 260 }
            assertEquals((4541L..5000L).toList(), model.windowIds(), "paging goes on from the window top")
        }
    }

    @Test
    fun openAtAnUnreadRowKeepsTenRowsAboveItAcrossAPageEdge() {
        // 405 unread: the row is the 6th of the second page (4591..4790).
        val transport = HistoryWindowRpcTransport(5000)
        onUnreadChat(transport, first = 4596, unread = 405) { model ->
            assertEquals((4586L..5000L).toList(), model.windowIds())
            assertEquals(4596L, model.unreadLineId)
        }
    }

    @Test
    fun openAtAnUnreadRowPastTheCapShowsTheNewestCapRows() {
        val transport = HistoryWindowRpcTransport(5000)
        onUnreadChat(transport, first = 1001, unread = 4000) { model ->
            assertEquals((3001L..5000L).toList(), model.windowIds())
            assertTrue(model.hasMoreMessages)
            assertEquals(2000, transport.rowsServed.get(), "no row is fetched twice")
        }
    }

    @Test
    fun openAtAFarUnreadRowSurvivesADeletedPageEdge() {
        // Row 4791 is the oldest of the first page and goes before the second
        // request: core answers an id it no longer has with the newest page.
        val transport = HistoryWindowRpcTransport(5000)
        transport.deleteAfterFirstPage = 4791
        onUnreadChat(transport, first = 4751, unread = 250) { model ->
            assertEquals((4741L..5000L).filter { it != 4791L }, model.windowIds())
            assertEquals(4751L, model.unreadLineId)
        }
    }

    // ---- Jump to a row older than the paged window ----

    @Test
    fun jumpLoadsAPagedChatDownToTheTarget() {
        val transport = HistoryWindowRpcTransport(1000)
        onPagedChat(transport) { model ->
            model.jumpToMessage(500L)
            awaitState { model.pendingJumpToId == 500L }
            // 20 rows of context above the target, and no hole below it.
            assertEquals((480L..1000L).toList(), model.windowIds())
            assertEquals(321, model.pendingPrependCount)
            assertTrue(model.hasMoreMessages)

            awaitState { !model.chatLoading }
            model.loadOlderMessages()
            awaitState { model.chatMessages.size > 521 }
            assertEquals((280L..1000L).toList(), model.windowIds(), "paging goes on from the jump's oldest row")
        }
    }

    @Test
    fun jumpFollowsTheChatOrderNotTheIdOrder() {
        // Rows fetched late (a second device, an old mail) have high ids far up.
        val order = (901..1000) + (1..900)
        val transport = HistoryWindowRpcTransport(order)
        onPagedChat(transport) { model ->
            model.jumpToMessage(950L)
            awaitState { model.pendingJumpToId == 950L }
            assertEquals(order.drop(29).map { it.toLong() }, model.windowIds())
        }
    }

    @Test
    fun jumpInAPagedChatSkipsADeletedAnchorAndReportsAGoneTarget() {
        val transport = HistoryWindowRpcTransport(1000)
        onPagedChat(transport) { model ->
            transport.deleted += listOf(700, 801)
            model.jumpToMessage(700L)
            awaitState { model.toast == L.t(GONE_TOAST) }
            assertEquals(AppModel.MESSAGE_PAGE_SIZE, model.chatMessages.size)

            model.jumpToMessage(750L)
            awaitState { model.pendingJumpToId == 750L }
            assertEquals((730L..1000L).toList(), model.windowIds())
        }
    }

    @Test
    fun anOlderPageLandingAfterAJumpAddsNoDuplicates() {
        val transport = HistoryWindowRpcTransport(1000)
        onPagedChat(transport) { model ->
            transport.holdNextPage = true
            model.loadOlderMessages()
            awaitState { transport.heldPage != null }
            model.jumpToMessage(100L)
            awaitState { model.pendingJumpToId == 100L }
            assertEquals((80L..1000L).toList(), model.windowIds())

            transport.releaseHeldPage()
            awaitRequests(transport, "get_chat_history_page", 3)
            // The late page adds nothing; the next one starts at the window top.
            withTimeout(10_000) {
                while (model.hasMoreMessages) {
                    model.loadOlderMessages()
                    yield()
                }
            }
            assertEquals((1L..1000L).toList(), model.windowIds())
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

    @Test
    fun loadOlderOverlapCountsOnlyFreshRowsInPrependCount() = runBlocking {
        // Open window is ids 106..305 (loadedFromIdx = 105). Deleting the
        // oldest 5 messages shifts the next [0, 105) slice to ids 6..110: 106..110
        // are already loaded, only ids 6..105 (100 rows) are new and land at index 0.
        val transport = raceTransport(AppModel.MESSAGE_PAGE_SIZE + 105)
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val model = AppModel(scriptedPlatform(transport), scope)
        try {
            model.connect()
            withTimeout(10_000) { while (model.screen != AppModel.Screen.ChatList) yield() }
            model.openChat(model.chats.first())
            awaitState { model.chatMessages.size == AppModel.MESSAGE_PAGE_SIZE && !model.chatLoading }
            model.pendingPrependCount = 0
            transport.dynamic["get_message_ids"] = (6..305).joinToString(",", "[", "]")

            model.loadOlderMessages()
            awaitState { model.chatMessages.size == 300 }

            assertEquals((6L..305L).toList(), model.chatMessages.map { it.id }, "overlap rows deduped")
            assertEquals(100, model.pendingPrependCount, "only rows actually prepended at the front count")
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun loadOlderWithAllSliceRowsAlreadyLoadedAddsNoStalePrependCount() = runBlocking {
        // Oldest 105 ids deleted → [0, 105) slice of ids 106..305 is 106..210,
        // all already inside the loaded 106..305 window. Nothing is prepended:
        // pendingPrependCount must stay 0, or the next message size change
        // in the UI would scroll by a page that never prepended.
        val transport = raceTransport(AppModel.MESSAGE_PAGE_SIZE + 105)
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val model = AppModel(scriptedPlatform(transport), scope)
        try {
            model.connect()
            withTimeout(10_000) { while (model.screen != AppModel.Screen.ChatList) yield() }
            model.openChat(model.chats.first())
            awaitState { model.chatMessages.size == AppModel.MESSAGE_PAGE_SIZE && !model.chatLoading }
            model.pendingPrependCount = 0
            transport.dynamic["get_message_ids"] = (106..305).joinToString(",", "[", "]")

            model.loadOlderMessages()
            awaitState { !model.hasMoreMessages }
            delay(50)

            assertEquals((106L..305L).toList(), model.chatMessages.map { it.id }, "window unchanged")
            assertEquals(0, model.pendingPrependCount, "no prepend happened, no scroll compensation pending")
        } finally {
            scope.cancel()
        }
    }
}
