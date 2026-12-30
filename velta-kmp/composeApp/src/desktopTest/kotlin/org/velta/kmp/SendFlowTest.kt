package org.velta.kmp

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.coroutines.yield
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.velta.kmp.core.CorePlatform
import org.velta.kmp.core.MessageObject
import org.velta.kmp.core.RpcTransport
import org.velta.kmp.ui.AppModel
import org.velta.kmp.ui.DashFetchUi
import org.velta.kmp.ui.OpenScroll
import org.velta.kmp.ui.resendRequestText
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * P3 write path: the composer drives `misc_set_draft` → `misc_send_draft`,
 * clears the composer, and quotes ride `quotedMessageId`.
 */
class SendFlowTest {

    private fun scriptedPlatform(transport: RpcTransport): CorePlatform = object : CorePlatform {
        override fun accountsDir(): String = "/tmp/velta-kmp-send-test"
        override fun spawnRpcServer(accountsDir: String): RpcTransport = transport
    }

    private suspend fun openTestChat(model: AppModel) {
        model.connect()
        withTimeout(10_000) {
            while (model.screen != AppModel.Screen.ChatList) yield()
        }
        model.openChat(model.chats.first())
        withTimeout(10_000) {
            while (model.screen !is AppModel.Screen.Chat) yield()
        }
    }

    @Test
    fun sendFlowSetsDraftThenSendsAndClearsComposer() = runBlocking {
        val transport = ScriptedRpcTransport(
            mapOf(
                "get_system_info" to """{"deltachat_core_version":"v2.66.0"}""",
                "get_all_account_ids" to "[1]",
                "get_selected_account_id" to "1",
                "get_account_info" to """{"id":1,"addr":"demo@example.org","isConfigured":true}""",
                "select_account" to "null",
                "start_io_for_all_accounts" to "null",
                "get_chatlist_entries" to "[5]",
                "get_chatlist_items_by_entries" to
                    """{"5":{"kind":"ChatListItem","id":5,"name":"Test Chat","summaryText2":"x","lastUpdated":1,"freshMessageCounter":0}}""",
                "get_message_ids" to "[]",
                "misc_set_draft" to "null",
                "misc_send_draft" to "null",
            ),
        )
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val model = AppModel(scriptedPlatform(transport), scope)
        try {
            openTestChat(model)

            model.composerText = "  hello kmp  "
            model.send()
            withTimeout(10_000) {
                while (transport.requests.none { "\"misc_send_draft\"" in it }) yield()
            }

            assertEquals("", model.composerText, "composer clears on send")
            val setDraft = transport.requests.first { "\"misc_set_draft\"" in it }
            assertTrue(
                setDraft.contains("""[1,5,"hello kmp",null,null,null,null]"""),
                "set_draft must carry trimmed text, no quote: $setDraft",
            )
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun quotedSendRidesQuotedMessageId() = runBlocking {
        val transport = ScriptedRpcTransport(
            mapOf(
                "get_system_info" to """{"deltachat_core_version":"v2.66.0"}""",
                "get_all_account_ids" to "[1]",
                "get_selected_account_id" to "1",
                "get_account_info" to """{"id":1,"addr":"demo@example.org","isConfigured":true}""",
                "select_account" to "null",
                "start_io_for_all_accounts" to "null",
                "get_chatlist_entries" to "[5]",
                "get_chatlist_items_by_entries" to
                    """{"5":{"kind":"ChatListItem","id":5,"name":"Test Chat","summaryText2":"x","lastUpdated":1,"freshMessageCounter":0}}""",
                "get_message_ids" to "[]",
                "misc_set_draft" to "null",
                "misc_send_draft" to "null",
            ),
        )
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val model = AppModel(scriptedPlatform(transport), scope)
        try {
            openTestChat(model)

            model.replyTo = MessageObject(id = 9, text = "the quoted one")
            model.composerText = "reply text"
            model.send()
            withTimeout(10_000) {
                while (transport.requests.none { "\"misc_send_draft\"" in it }) yield()
            }

            assertEquals(null, model.replyTo, "reply state clears on send")
            val setDraft = transport.requests.first { "\"misc_set_draft\"" in it }
            assertTrue(
                setDraft.contains("""[1,5,"reply text",null,null,9,null]"""),
                "set_draft must carry quotedMessageId=9: $setDraft",
            )
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun sendReloadsMessagesImmediately() = runBlocking {
        val transport = ScriptedRpcTransport(
            mapOf(
                "get_system_info" to """{"deltachat_core_version":"v2.66.0"}""",
                "get_all_account_ids" to "[1]",
                "get_selected_account_id" to "1",
                "get_account_info" to """{"id":1,"addr":"demo@example.org","isConfigured":true}""",
                "select_account" to "null",
                "start_io_for_all_accounts" to "null",
                "get_chatlist_entries" to "[5]",
                "get_chatlist_items_by_entries" to
                    """{"5":{"kind":"ChatListItem","id":5,"name":"Test Chat","summaryText2":"x","lastUpdated":1,"freshMessageCounter":0}}""",
                "get_message_ids" to "[]",
                "misc_set_draft" to "null",
                "misc_send_draft" to "null",
            ),
        )
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val model = AppModel(scriptedPlatform(transport), scope)
        try {
            openTestChat(model)

            model.openScroll = null
            model.composerText = "ping"
            model.send()
            // The message is in the db the moment send_draft returns — the
            // reload must be requested AFTER the send, not wait for events.
            withTimeout(10_000) {
                while (true) {
                    val sentIdx = transport.requests.indexOfFirst { "\"misc_send_draft\"" in it }
                    if (sentIdx >= 0 &&
                        transport.requests
                            .drop(sentIdx + 1)
                            .any { "\"get_message_ids\"" in it }
                    ) {
                        break
                    }
                    yield()
                }
            }
            withTimeout(10_000) {
                while (model.openScroll != OpenScroll.Bottom) yield()
            }
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun attachmentSendCarriesFileAndFilename() = runBlocking {
        val transport = ScriptedRpcTransport(
            mapOf(
                "get_system_info" to """{"deltachat_core_version":"v2.66.0"}""",
                "get_all_account_ids" to "[1]",
                "get_selected_account_id" to "1",
                "get_account_info" to """{"id":1,"addr":"demo@example.org","isConfigured":true}""",
                "select_account" to "null",
                "start_io_for_all_accounts" to "null",
                "get_chatlist_entries" to "[5]",
                "get_chatlist_items_by_entries" to
                    """{"5":{"kind":"ChatListItem","id":5,"name":"Test Chat","summaryText2":"x","lastUpdated":1,"freshMessageCounter":0}}""",
                "get_message_ids" to "[]",
                "misc_set_draft" to "null",
                "misc_send_draft" to "null",
            ),
        )
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val model = AppModel(scriptedPlatform(transport), scope)
        try {
            openTestChat(model)

            // The platform "picked" a file; the core dedups it into the blobdir.
            model.onAttachmentPicked("/tmp/pic.png", "pic.png")
            assertEquals("/tmp/pic.png", model.pendingAttachment?.first)
            model.send()
            withTimeout(10_000) {
                while (transport.requests.none { "\"misc_send_draft\"" in it }) yield()
            }
            // The request line can appear before the coroutine resumes and
            // clears the state — wait for the state, don't race it.
            withTimeout(10_000) {
                while (model.pendingAttachment != null) yield()
            }
            val setDraft = transport.requests.first { "\"misc_set_draft\"" in it }
            assertTrue(
                setDraft.contains("""[1,5,"","/tmp/pic.png","pic.png",null,null]"""),
                "set_draft must carry empty caption + file + filename: $setDraft",
            )
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun draftRestoreRestoresTextAndQuote() = runBlocking {
        val transport = ScriptedRpcTransport(
            mapOf(
                "get_system_info" to """{"deltachat_core_version":"v2.66.0"}""",
                "get_all_account_ids" to "[1]",
                "get_selected_account_id" to "1",
                "get_account_info" to """{"id":1,"addr":"demo@example.org","isConfigured":true}""",
                "select_account" to "null",
                "start_io_for_all_accounts" to "null",
                "get_chatlist_entries" to "[5]",
                "get_chatlist_items_by_entries" to
                    """{"5":{"kind":"ChatListItem","id":5,"name":"Test Chat","summaryText2":"x","lastUpdated":1,"freshMessageCounter":0}}""",
                "get_message_ids" to "[]",
                "get_draft" to """{"text":"saved draft","quotedMessageId":42}""",
                "get_messages" to
                    """{"42":{"kind":"message","id":42,"chatId":5,"fromId":5,"text":"the quoted msg","state":13}}""",
            ),
        )
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val model = AppModel(scriptedPlatform(transport), scope)
        try {
            openTestChat(model)
            withTimeout(10_000) {
                while (model.composerText != "saved draft" || model.replyTo?.id != 42L) yield()
            }
            assertEquals("saved draft", model.composerText)
            assertEquals("the quoted msg", model.replyTo?.text)
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun reactSendsReactionArray() = runBlocking {
        val transport = ScriptedRpcTransport(
            mapOf(
                "get_system_info" to """{"deltachat_core_version":"v2.66.0"}""",
                "get_all_account_ids" to "[1]",
                "get_selected_account_id" to "1",
                "get_account_info" to """{"id":1,"addr":"demo@example.org","isConfigured":true}""",
                "select_account" to "null",
                "start_io_for_all_accounts" to "null",
                "get_chatlist_entries" to "[5]",
                "get_chatlist_items_by_entries" to
                    """{"5":{"kind":"ChatListItem","id":5,"name":"Test Chat","summaryText2":"x","lastUpdated":1,"freshMessageCounter":0}}""",
                "get_message_ids" to "[]",
                "send_reaction" to "null",
            ),
        )
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val model = AppModel(scriptedPlatform(transport), scope)
        try {
            openTestChat(model)

            model.react(MessageObject(id = 33, text = "target"), "👍")
            withTimeout(10_000) {
                while (transport.requests.none { "\"send_reaction\"" in it }) yield()
            }

            assertEquals(null, model.messageSheet, "the sheet closes after reacting")
            val line = transport.requests.first { "\"send_reaction\"" in it }
            assertTrue(line.contains("""[1,33,["👍"]]"""), "reaction params must be [account, message, [emoji]]: $line")

            // Stable reactionToggle: our own emoji again removes it (send []).
            val mine = kotlinx.serialization.json.Json.parseToJsonElement(
                """{"reactionsByContact":{"1":["👍"]},"reactions":[{"emoji":"👍","count":1,"isFromSelf":true}]}""",
            )
            model.react(MessageObject(id = 34, text = "mine", reactions = mine), "👍")
            withTimeout(10_000) {
                while (transport.requests.none { "\"send_reaction\"" in it && "[1,34,[]]" in it }) yield()
            }
        } finally {
            scope.cancel()
        }
    }

    private fun twoChatScript(extra: Map<String, String> = emptyMap()) = mapOf(
        "get_system_info" to """{"deltachat_core_version":"v2.66.0"}""",
        "get_all_account_ids" to "[1]",
        "get_selected_account_id" to "1",
        "get_account_info" to """{"id":1,"addr":"demo@example.org","isConfigured":true}""",
        "select_account" to "null",
        "start_io_for_all_accounts" to "null",
        "get_chatlist_entries" to "[5,6]",
        "get_chatlist_items_by_entries" to
            """{"5":{"kind":"ChatListItem","id":5,"name":"Chat Five","summaryText2":"x","lastUpdated":2,"freshMessageCounter":0},"6":{"kind":"ChatListItem","id":6,"name":"Chat Six","summaryText2":"y","lastUpdated":1,"freshMessageCounter":0}}""",
        "get_message_ids" to "[]",
        "get_draft" to "null",
        "marknoticed_chat" to "null",
        "set_chat_visibility" to "null",
    ) + extra

    private suspend fun connectChatById(model: AppModel, chatId: Long) {
        model.connect()
        withTimeout(10_000) { while (model.screen != AppModel.Screen.ChatList) yield() }
        openChatById(model, chatId)
    }

    private suspend fun openChatById(model: AppModel, chatId: Long) {
        withTimeout(10_000) { while (model.chats.none { it.id == chatId }) yield() }
        model.openChat(model.chats.first { it.id == chatId })
        withTimeout(10_000) {
            while ((model.screen as? AppModel.Screen.Chat)?.chatId != chatId) yield()
        }
    }

    private suspend fun awaitSendDone(model: AppModel, transport: ScriptedRpcTransport) {
        withTimeoutOrNull(10_000) { while (model.sending) yield() }
            ?: error("send did not finish; screen=${model.screen}, requests=${transport.requests.takeLast(15)}")
    }

    private fun paramsOf(line: String) = Json.parseToJsonElement(line).jsonObject["params"]!!.jsonArray

    @Test
    fun fragmentReplySendsQuotePrefixWithoutCoreQuoteId() = runBlocking {
        val transport = ScriptedRpcTransport(
            twoChatScript(mapOf("misc_set_draft" to "null", "misc_send_draft" to "null")),
        )
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val model = AppModel(scriptedPlatform(transport), scope)
        try {
            connectChatById(model, 5L)
            model.replyTo = MessageObject(id = 9, text = "the quoted one")
            model.replyFragment = "selected\nspan  "
            model.composerText = "reply text"
            model.send()
            withTimeout(10_000) {
                while (transport.requests.none { "\"misc_send_draft\"" in it }) yield()
            }

            assertEquals(null, model.replyFragment, "fragment clears on send")
            assertEquals(null, model.replyTo, "reply state clears on send")
            val params = paramsOf(transport.requests.first { "\"misc_set_draft\"" in it })
            assertEquals("> selected\n> span\n\nreply text", params[2].jsonPrimitive.content)
            assertEquals(JsonNull, params[5], "fragment reply must not also set quotedMessageId")
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun failedSendRestoresTextWhenStillOnChat() = runBlocking {
        val transport = ScriptedRpcTransport(
            twoChatScript(mapOf("misc_set_draft" to "null", "misc_send_draft" to "ERROR:send failed")),
        )
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val model = AppModel(scriptedPlatform(transport), scope)
        try {
            connectChatById(model, 5L)
            model.composerText = "keep me"
            model.send()
            awaitSendDone(model, transport)

            assertEquals("keep me", model.composerText)
            assertTrue(model.sendError != null, "send failure surfaces an error while on the chat")
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun failedSendDoesNotRestoreTextIntoAnotherOpenChat() = runBlocking {
        val gate = CountDownLatch(1)
        val transport = object : ScriptedRpcTransport(
            twoChatScript(mapOf("misc_set_draft" to "null", "misc_send_draft" to "ERROR:send failed")),
        ) {
            override fun reshape(method: String, request: kotlinx.serialization.json.JsonObject, scripted: String): String {
                if (method == "misc_send_draft") gate.await(5, TimeUnit.SECONDS)
                return super.reshape(method, request, scripted)
            }
        }
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val model = AppModel(scriptedPlatform(transport), scope)
        try {
            connectChatById(model, 5L)
            model.composerText = "from chat A"
            model.send()
            withTimeout(10_000) { while (transport.requests.none { "\"misc_send_draft\"" in it }) yield() }

            openChatById(model, 6L)
            gate.countDown()
            awaitSendDone(model, transport)

            assertEquals("", model.composerText, "chat A's failed text must not land in chat B's composer")
            assertEquals(null, model.pendingAttachment)
            assertEquals(null, model.sendError)
        } finally {
            gate.countDown()
            scope.cancel()
        }
    }

    @Test
    fun successfulSendDoesNotClearAnotherChatsNewAttachment() = runBlocking {
        val gate = CountDownLatch(1)
        val transport = object : ScriptedRpcTransport(
            twoChatScript(mapOf("misc_set_draft" to "null", "misc_send_draft" to "null")),
        ) {
            override fun reshape(method: String, request: kotlinx.serialization.json.JsonObject, scripted: String): String {
                if (method == "misc_send_draft") gate.await(5, TimeUnit.SECONDS)
                return super.reshape(method, request, scripted)
            }
        }
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val model = AppModel(scriptedPlatform(transport), scope)
        try {
            connectChatById(model, 5L)
            model.onAttachmentPicked("/tmp/a.png", "a.png")
            model.composerText = "pic A"
            model.send()
            withTimeout(10_000) { while (transport.requests.none { "\"misc_send_draft\"" in it }) yield() }

            openChatById(model, 6L)
            model.onAttachmentPicked("/tmp/b.png", "b.png")
            gate.countDown()
            awaitSendDone(model, transport)

            assertEquals("/tmp/b.png", model.pendingAttachment?.first)
        } finally {
            gate.countDown()
            scope.cancel()
        }
    }

    @Test
    fun askDashCopySendsViaSendMsgWithoutTouchingDraft() = runBlocking {
        val transport = ScriptedRpcTransport(twoChatScript(mapOf("send_msg" to "77")))
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val model = AppModel(scriptedPlatform(transport), scope)
        try {
            connectChatById(model, 5L)
            model.askDashCopy(5L, "deadbeef")
            withTimeout(10_000) {
                while (model.dashFetches["deadbeef"] != DashFetchUi.Asked) yield()
            }

            val sendMsg = transport.requests.firstOrNull { "\"send_msg\"" in it }
            assertTrue(sendMsg != null, "askDashCopy must use send_msg")
            val params = paramsOf(sendMsg)
            assertEquals(5L, params[1].jsonPrimitive.content.toLong())
            assertEquals(resendRequestText("deadbeef"), params[2].jsonObject["text"]!!.jsonPrimitive.content)
            assertTrue(
                transport.requests.none {
                    "\"misc_set_draft\"" in it || "\"misc_send_draft\"" in it || "\"remove_draft\"" in it
                },
                "askDashCopy must never overwrite or consume a chat draft: ${transport.requests}",
            )
        } finally {
            scope.cancel()
        }
    }
}
