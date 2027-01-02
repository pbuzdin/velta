package org.velta.kmp

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.yield
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.velta.kmp.core.CorePlatform
import org.velta.kmp.core.RpcTransport
import org.velta.kmp.ui.AppModel
import java.util.concurrent.CopyOnWriteArrayList
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * Answers every request from a static method→result script; methods without
 * an entry (e.g. get_next_event_batch) simply never get a response, like a real
 * long-poll. A result starting with "ERROR:" is answered as a JSON-RPC error
 * with that message instead. Records all requests for assertions.
 */
open class ScriptedRpcTransport(private val script: Map<String, String>) : RpcTransport {

    companion object {
        /** Answer for a harmless read-only method tests never script — the
         * connectivity-HTML parse feeds the chat-list strip (an unscripted
         * call would hang the refresh coroutine instead of failing a test). */
        val DEFAULT_ANSWERS = mapOf(
            "get_connectivity_html" to "\"\"",
            // Accounts screen reads the proxy; an unscripted call must not hang.
            "get_config" to "null",
            // Relay cards read pause state. Missing answer hangs refreshRelays.
            "list_transport_states" to "[]",
            "set_transport_enabled" to "null",
            // Every chat open reads its pin tray.
            "get_pinned_messages" to "[]",
            // Resume / login / switch mirror the auto-download limit.
            "set_config" to "null",
            // An unread chat asks for its "Unread messages" line on open.
            "get_first_unread_message_of_chat" to "null",
            // Every chat load asks. Empty = no replies, and the call returns.
            "get_reply_counts" to "{}",
            "get_reply_ids" to "[]",
            // A backgrounded model asks once the 5 s linger ends.
            "is_sending_finished" to "true",
            // Group and channel profiles read this on open.
            "get_chat_description" to "\"\"",
            // Profile storage asks on open. An empty list returns; a missing
            // answer hangs the coroutine until the 30 s timeout.
            "get_message_ids" to "[]",
            // #799. Cores without the windowed page answer method-not-found;
            // an unscripted call would hang the open instead of falling back.
            "get_chat_history_page" to "ERROR:method not found",
            // Same fallback contract as the history page: an unscripted
            // get_chatlist_all call must answer, or loadChats hangs instead of
            // falling back to chatlistEntries + chatlistItems.
            "get_chatlist_all" to "ERROR:method not found",
            // #1011. Same contract: cores without the index / storage ops answer
            // method-not-found; an unscripted call would hang the jump or profile.
            "get_chat_message_index" to "ERROR:method not found",
            "get_chat_storage_bytes" to "ERROR:method not found",
            // #465: the Loop engine is sealed-by-default — the model sends
            // this on every loop init; without an answer setSeal hangs the
            // init coroutine and loopReady never sets (#473 fixture gap).
            "p2p_set_seal" to "null",
        )
    }

    val requests = CopyOnWriteArrayList<String>()
    /** Live per-test overrides, consulted before the static script — for
     * flows where a later call must answer differently (#507 update tests). */
    val dynamic = java.util.concurrent.ConcurrentHashMap<String, String>()
    private var onLine: ((String) -> Unit)? = null
    var closed = false
        private set

    override fun start(onLine: (String) -> Unit, onExit: () -> Unit) {
        this.onLine = onLine
    }

    override fun send(line: String) {
        requests.add(line)
        val obj = Json.parseToJsonElement(line).jsonObject
        val id = obj["id"]!!.jsonPrimitive.content
        val method = obj["method"]!!.jsonPrimitive.content
        val scripted = dynamic[method] ?: script[method] ?: DEFAULT_ANSWERS[method] ?: return
        val result = reshape(method, obj, scripted)
        if (result.startsWith("ERROR:")) {
            onLine?.invoke(
                """{"id":$id,"error":{"code":-1,"message":"${result.removePrefix("ERROR:")}"}}""",
            )
        } else {
            onLine?.invoke("""{"id":$id,"result":$result}""")
        }
    }

    override fun close() {
        closed = true
    }

    /** Hook for subclasses that tailor an answer to the request, e.g.
     *  [WindowRpcTransport] answering get_messages by the requested ids.
     *  [request] is the parsed JSON-RPC request line. */
    protected open fun reshape(
        method: String,
        request: kotlinx.serialization.json.JsonObject,
        scripted: String,
    ): String = scripted
}

/** Connect + one configured account + one chat (id 5, "Test Chat"): the
 *  shared base script for model tests that open a chat (#223, #511). */
val CONNECT_CHAT_SCRIPT = mapOf(
    "get_system_info" to """{"deltachat_core_version":"v2.66.0"}""",
    "get_all_account_ids" to "[1]",
    "get_selected_account_id" to "1",
    "get_account_info" to """{"id":1,"addr":"demo@example.org","isConfigured":true}""",
    "get_chatlist_entries" to "[5]",
    "get_chatlist_items_by_entries" to
        """{"5":{"kind":"ChatListItem","id":5,"name":"Test Chat","summaryText2":"x","lastUpdated":1,"freshMessageCounter":0}}""",
    "select_account" to "null",
    "start_io_for_all_accounts" to "null",
)

/** [ScriptedRpcTransport] whose get_messages answers ONLY the requested ids —
 *  the real core never over-delivers, and an over-delivering fixture made the
 *  model hold every message in the chat, which broke window-size assertions
 *  (#511). ERROR: answers keep the base class's JSON-RPC error handling. */
class WindowRpcTransport(script: Map<String, String>) : ScriptedRpcTransport(script) {
    override fun reshape(
        method: String,
        request: kotlinx.serialization.json.JsonObject,
        scripted: String,
    ): String {
        if (method != "get_messages" || scripted.startsWith("ERROR:")) return scripted
        val wanted = request["params"]!!.jsonArray[1].jsonArray.map { it.jsonPrimitive.content }
        val all = Json.parseToJsonElement(scripted).jsonObject
        return wanted.mapNotNull { key -> all[key]?.let { "\"$key\":$it" } }.joinToString(",", "{", "}")
    }
}

/**
 * P2 persistence: the core's accounts dir is the storage. On connect the
 * app must resume a configured account straight into the chat list, and
 * fall back to the login screen (reusing an unconfigured account) when
 * there is nothing to resume.
 */
class ResumeSessionTest {

    private fun testScope() = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    @Test
    fun resumesConfiguredAccountOnConnect() = runBlocking {
        val transport = ScriptedRpcTransport(
            mapOf(
                "get_system_info" to """{"deltachat_core_version":"v2.66.0"}""",
                "get_all_account_ids" to "[1]",
                "get_selected_account_id" to "1",
                "get_account_info" to
                    """{"id":1,"addr":"demo@example.org","isConfigured":true}""",
                "select_account" to "null",
                "start_io_for_all_accounts" to "null",
                "get_chatlist_entries" to "[5]",
                "get_chatlist_items_by_entries" to
                    """{"5":{"kind":"ChatListItem","id":5,"name":"Test Chat","summaryText2":"hello there","lastUpdated":1730000000000,"freshMessageCounter":2}}""",
            ),
        )
        val platform = object : CorePlatform {
            override fun accountsDir(): String = "/tmp/velta-kmp-resume-test"
            override fun spawnRpcServer(accountsDir: String): RpcTransport = transport
        }
        val scope = testScope()
        val model = AppModel(platform, scope)
        try {
            model.connect()
            try {
                withTimeout(10_000) {
                    while (model.screen != AppModel.Screen.ChatList) yield()
                }
            } catch (t: Throwable) {
                println("DIAG status=${model.status} connected=${model.connected} " +
                    "coreVersion=${model.coreVersion} chats=${model.chats.size}")
                println("DIAG requests=" + transport.requests.joinToString(" | "))
                throw t
            }
            assertEquals("v2.66.0", model.coreVersion)
            assertEquals("demo@example.org", model.accountAddr)
            assertEquals(1, model.chats.size)
            assertEquals("Test Chat", model.chats.first().name)
            assertEquals(2, model.chats.first().freshMessageCounter)
            // No login attempt must have happened.
            assertTrue(transport.requests.none { it.contains("\"add_account\"") })
            // Same order as rpc-core.js init: select the resumed account,
            // start mail IO, then read the chat list.
            val selectIdx = transport.requests.indexOfFirst { "\"select_account\"" in it }
            val ioIdx = transport.requests.indexOfFirst { "\"start_io_for_all_accounts\"" in it }
            val listIdx = transport.requests.indexOfFirst { "\"get_chatlist_entries\"" in it }
            assertTrue(
                selectIdx >= 0 && ioIdx > selectIdx && listIdx > ioIdx,
                "select then io then chat list: ${transport.requests}",
            )
            assertTrue(transport.requests[selectIdx].contains("[1]"), transport.requests[selectIdx])
        } finally {
            model.let { }
            scope.cancel()
        }
    }

    @Test
    fun startsOnBootingAndJumpsStraightToChatList() = runBlocking {
        // A configured account must never compose the onboarding screen on the
        // way up: Booting until resumeSession decides, then straight to ChatList.
        val transport = ScriptedRpcTransport(
            mapOf(
                "get_system_info" to """{"deltachat_core_version":"v2.66.0"}""",
                "get_all_account_ids" to "[1]",
                "get_selected_account_id" to "1",
                "get_account_info" to
                    """{"id":1,"addr":"demo@example.org","isConfigured":true}""",
                "select_account" to "null",
                "start_io_for_all_accounts" to "null",
                "get_chatlist_entries" to "[5]",
                "get_chatlist_items_by_entries" to
                    """{"5":{"kind":"ChatListItem","id":5,"name":"Test Chat","summaryText2":"hello there","lastUpdated":1730000000000,"freshMessageCounter":2}}""",
            ),
        )
        val platform = object : CorePlatform {
            override fun accountsDir(): String = "/tmp/velta-kmp-boot-test"
            override fun spawnRpcServer(accountsDir: String): RpcTransport = transport
        }
        val scope = testScope()
        val model = AppModel(platform, scope)
        try {
            assertEquals(AppModel.Screen.Booting, model.screen)
            model.connect()
            withTimeout(10_000) {
                while (model.screen != AppModel.Screen.ChatList) yield()
            }
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun fallsBackToLoginWhenNoConfiguredAccount() = runBlocking {
        val transport = ScriptedRpcTransport(
            mapOf(
                "get_system_info" to """{"deltachat_core_version":"v2.66.0"}""",
                "get_all_account_ids" to "[1]",
                "get_selected_account_id" to "1",
                "get_account_info" to """{"id":1,"isConfigured":false}""",
            ),
        )
        val platform = object : CorePlatform {
            override fun accountsDir(): String = "/tmp/velta-kmp-login-test"
            override fun spawnRpcServer(accountsDir: String): RpcTransport = transport
        }
        val scope = testScope()
        val model = AppModel(platform, scope)
        try {
            model.connect()
            withTimeout(10_000) {
                while (!model.connected) yield()
            }
            // Give resumeSession a beat to settle, then assert we stayed on Login.
            withTimeout(2_000) { while (true) yield() }
        } catch (t: Throwable) {
            // expected: the settle loop times out
        } finally {
            assertEquals(AppModel.Screen.Login, model.screen)
            assertTrue(model.chats.isEmpty())
            assertTrue(transport.requests.none { "\"select_account\"" in it || "\"start_io_for_all_accounts\"" in it })
            scope.cancel()
        }
    }

    /** Live core tags accounts with kind, not isConfigured. */
    @Test
    fun resumesKindConfiguredAccountAndListsRelays() = runBlocking {
        val transport = ScriptedRpcTransport(
            mapOf(
                "get_system_info" to """{"deltachat_core_version":"v2.69.0"}""",
                "get_all_account_ids" to "[1]",
                "get_selected_account_id" to "1",
                "get_account_info" to """{"id":1,"kind":"Configured","displayName":null}""",
                "select_account" to "null",
                "start_io_for_all_accounts" to "null",
                "get_chatlist_entries" to "[]",
                "list_transports" to """[{"addr":"a@relay.example"}]""",
                "get_server_metadata" to "{}",
            ),
        )
        val platform = object : CorePlatform {
            override fun accountsDir(): String = "/tmp/velta-kmp-resume-kind-test"
            override fun spawnRpcServer(accountsDir: String): RpcTransport = transport
        }
        val scope = testScope()
        val model = AppModel(platform, scope)
        try {
            model.connect()
            withTimeout(10_000) {
                while (model.screen != AppModel.Screen.ChatList) yield()
            }
            assertEquals(1L, model.accountId)
            model.openRelays()
            withTimeout(10_000) {
                while (model.relays.isEmpty()) yield()
            }
            assertEquals("a@relay.example", model.relays.first().addr)
        } finally {
            scope.cancel()
        }
    }

    /** Full-list load uses one get_chatlist_all call with zero missing-rows batch. */
    @Test
    fun chatListUsesOneGetChatlistAllCallWithoutMissingBatch() = runBlocking {
        val item5 = """{"kind":"ChatListItem","id":5,"name":"Five","summaryText2":"x","lastUpdated":10,"freshMessageCounter":0}"""
        val item6 = """{"kind":"ChatListItem","id":6,"name":"Six","summaryText2":"y","lastUpdated":20,"freshMessageCounter":0}"""
        val all = """{"ids":[6,5],"items":{"5":$item5,"6":$item6}}"""
        val transport = ScriptedRpcTransport(
            CONNECT_CHAT_SCRIPT + mapOf("get_chatlist_all" to all),
        )
        val platform = object : CorePlatform {
            override fun accountsDir(): String = "/tmp/velta-kmp-chatlist-all-one"
            override fun spawnRpcServer(accountsDir: String): RpcTransport = transport
        }
        val scope = testScope()
        val model = AppModel(platform, scope)
        try {
            model.connect()
            withTimeout(10_000) {
                while (model.chats.size < 2) yield()
            }
            assertEquals(listOf(6L, 5L), model.chats.map { it.id })
            assertEquals(listOf("Six", "Five"), model.chats.map { it.name })
            assertTrue(transport.requests.any { "\"get_chatlist_all\"" in it })
            assertFalse(transport.requests.any { "\"get_chatlist_page\"" in it })
            assertFalse(transport.requests.any { "\"get_chatlist_items_by_entries\"" in it }, "no eager missing batch after get_chatlist_all")
        } finally {
            scope.cancel()
        }
    }

    /** Core without get_chatlist_all: falls back to entries + one plain batch, no page pre-call. */
    @Test
    fun chatListFallsBackToEntriesAndBatchWhenChatlistAllMissing() = runBlocking {
        val item5 = """{"kind":"ChatListItem","id":5,"name":"Five","summaryText2":"x","lastUpdated":10,"freshMessageCounter":0}"""
        val item6 = """{"kind":"ChatListItem","id":6,"name":"Six","summaryText2":"y","lastUpdated":20,"freshMessageCounter":0}"""
        val transport = ScriptedRpcTransport(
            CONNECT_CHAT_SCRIPT + mapOf(
                // DEFAULT_ANSWERS answers get_chatlist_all with ERROR:method not found.
                "get_chatlist_entries" to "[6,5]",
                "get_chatlist_items_by_entries" to "{\"6\":$item6,\"5\":$item5}",
            ),
        )
        val platform = object : CorePlatform {
            override fun accountsDir(): String = "/tmp/velta-kmp-chatlist-all-fallback"
            override fun spawnRpcServer(accountsDir: String): RpcTransport = transport
        }
        val scope = testScope()
        val model = AppModel(platform, scope)
        try {
            model.connect()
            withTimeout(10_000) {
                while (model.chats.size < 2) yield()
            }
            assertEquals(listOf("Six", "Five"), model.chats.map { it.name })
            assertTrue(transport.requests.any { "\"get_chatlist_all\"" in it })
            assertFalse(transport.requests.any { "\"get_chatlist_page\"" in it })
            val batchCalls = transport.requests.filter { "\"get_chatlist_items_by_entries\"" in it }
            assertTrue(batchCalls.isNotEmpty(), "fallback batch items call ran")
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun spawnFailureSetsBootFailedAndRetryConnects() = runBlocking {
        val transport = ScriptedRpcTransport(CONNECT_CHAT_SCRIPT)
        var spawns = 0
        val platform = object : CorePlatform {
            override fun accountsDir(): String = "/tmp/velta-kmp-spawn-fail-test"
            override fun spawnRpcServer(accountsDir: String): RpcTransport? =
                if (spawns++ == 0) null else transport
            override fun connectHint(): String = "sidecar missing hint"
        }
        val scope = testScope()
        val model = AppModel(platform, scope)
        try {
            model.connect()
            withTimeout(10_000) { while (!model.bootFailed) yield() }
            assertEquals(AppModel.Screen.Booting, model.screen)
            assertEquals("sidecar missing hint", model.status)

            model.connect()
            withTimeout(10_000) {
                while (model.screen != AppModel.Screen.ChatList || model.bootFailed) yield()
            }
            assertTrue(model.connected)
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun handshakeFailureSetsBootFailedAndRetryConnects() = runBlocking {
        val failing = ScriptedRpcTransport(mapOf("get_system_info" to "ERROR: sidecar died"))
        val healthy = ScriptedRpcTransport(CONNECT_CHAT_SCRIPT)
        var spawns = 0
        val platform = object : CorePlatform {
            override fun accountsDir(): String = "/tmp/velta-kmp-handshake-fail-test"
            override fun spawnRpcServer(accountsDir: String): RpcTransport =
                if (spawns++ == 0) failing else healthy
        }
        val scope = testScope()
        val model = AppModel(platform, scope)
        try {
            model.connect()
            withTimeout(10_000) { while (!model.bootFailed) yield() }
            assertEquals(AppModel.Screen.Booting, model.screen)
            assertTrue(model.status.startsWith("connect failed:"), "status explains failure: ${model.status}")
            assertFalse(model.connected)

            model.connect()
            withTimeout(10_000) {
                while (model.screen != AppModel.Screen.ChatList || model.bootFailed) yield()
            }
            assertTrue(model.connected)
        } finally {
            scope.cancel()
        }
    }
}
