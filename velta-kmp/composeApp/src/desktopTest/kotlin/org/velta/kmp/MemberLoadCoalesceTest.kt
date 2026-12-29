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
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import org.velta.kmp.core.CoreEvent
import org.velta.kmp.core.CorePlatform
import org.velta.kmp.core.RpcTransport
import org.velta.kmp.ui.AppModel
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import kotlin.test.Test
import kotlin.test.assertEquals

class MemberLoadCoalesceTest {

    private class PendingContact(val id: String, val cid: String)

    /** Answers chat 5 get_chat_contacts immediately from idsJson; parks get_contact for ids 11..13 while holdContacts is set. */
    private class ParkedMembersTransport(script: Map<String, String>) : ScriptedRpcTransport(script) {
        private var answerLine: ((String) -> Unit)? = null
        private val queue = LinkedBlockingQueue<PendingContact>()
        private val memberIds = setOf("11", "12", "13")
        val interceptIds = AtomicBoolean(false)
        val holdContacts = AtomicBoolean(true)
        val idsJson = AtomicReference("[11,12]")
        val inFlight = AtomicInteger(0)
        val maxInFlight = AtomicInteger(0)
        val totalCalls = AtomicInteger(0)

        override fun start(onLine: (String) -> Unit, onExit: () -> Unit) {
            answerLine = onLine
            super.start(onLine, onExit)
        }

        private fun contactJson(cid: String) =
            """{"id":$cid,"name":"User $cid","displayName":"User $cid","address":"u$cid@example.org"}"""

        override fun send(line: String) {
            val o = Json.parseToJsonElement(line) as? kotlinx.serialization.json.JsonObject ?: return super.send(line)
            val method = (o["method"] as? JsonPrimitive)?.content
            val id = (o["id"] as? JsonPrimitive)?.content ?: return super.send(line)
            val params = o["params"] as? JsonArray
            val arg1 = params?.getOrNull(1) as? JsonPrimitive
            if (method == "get_chat_contacts" && interceptIds.get() && arg1?.content == "5") {
                answerLine?.invoke("""{"id":$id,"result":${idsJson.get()}}""")
                return
            }
            val cid = arg1?.content
            if (method == "get_contact" && cid != null && cid in memberIds) {
                totalCalls.incrementAndGet()
                if (holdContacts.get()) {
                    val now = inFlight.incrementAndGet()
                    maxInFlight.updateAndGet { maxOf(it, now) }
                    queue.offer(PendingContact(id, cid))
                } else {
                    answerLine?.invoke("""{"id":$id,"result":${contactJson(cid)}}""")
                }
                return
            }
            super.send(line)
        }

        fun parkedCount(): Int = queue.size

        fun answerNext() {
            val p = queue.poll(5, TimeUnit.SECONDS) ?: error("no parked get_contact to answer")
            inFlight.decrementAndGet()
            answerLine?.invoke("""{"id":${p.id},"result":${contactJson(p.cid)}}""")
        }

        fun drainPending() {
            while (parkedCount() > 0) answerNext()
        }
    }

    private class Fixture(val transport: ParkedMembersTransport, val model: AppModel, val scope: CoroutineScope)

    private suspend fun started(): Fixture {
        val script = CONNECT_CHAT_SCRIPT + mapOf(
            "get_full_chat_by_id" to """{"id":5,"name":"Chan","chatType":"OutBroadcast","contactIds":[11,12],"canSend":true,"isMuted":false,"isSelfTalk":false,"isDeviceTalk":false}""",
            "get_chat_media" to "[]",
            "get_contact_encryption_info" to "\"\"",
            "get_chat_description" to "\"\"",
        )
        val transport = ParkedMembersTransport(script)
        val platform = object : CorePlatform {
            override fun accountsDir(): String = "/tmp/velta-kmp-member-coalesce-test"
            override fun spawnRpcServer(accountsDir: String): RpcTransport = transport
        }
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val model = AppModel(platform, scope)
        model.connect()
        withTimeout(10_000) { while (model.screen != AppModel.Screen.ChatList || model.chats.isEmpty()) yield() }
        return Fixture(transport, model, scope)
    }

    private fun event(json: String) =
        Json.decodeFromString(CoreEvent.serializer(), """{"contextId":1,"event":$json}""")

    @Test
    fun chatModifiedBurstsNeverOverlapMemberLoadsAndRunOneTrailingPass() = runBlocking {
        val f = started()
        try {
            f.transport.interceptIds.set(true)
            f.model.openProfile(5, "Chan")
            withTimeout(10_000) { while (f.transport.parkedCount() == 0) yield() }

            for (i in 0 until 6) {
                f.model.handleEvent(event("""{"kind":"ChatModified","chatId":5}"""))
            }
            delay(300)

            assertEquals(1, f.transport.parkedCount(), "member loads must not overlap while one is in flight")
            assertEquals(1, f.transport.maxInFlight.get(), "at most one member contact request in flight")
            assertEquals(1, f.transport.totalCalls.get(), "only the first pass started")

            // Trailing pass must read fresh contact ids, not drop the dirty flag.
            f.transport.idsJson.set("[11,12,13]")
            f.transport.holdContacts.set(false)
            f.transport.drainPending()

            val deadline = System.currentTimeMillis() + 10_000
            while (System.currentTimeMillis() < deadline) {
                f.transport.drainPending()
                val ids = f.model.chatMembers[5]?.map { it.id }
                if (ids == listOf(11L, 12L, 13L) && !f.model.chatMembersLoading) break
                delay(20)
            }
            delay(300)
            f.transport.drainPending()

            assertEquals(listOf(11L, 12L, 13L), f.model.chatMembers[5]?.map { it.id }, "trailing pass applied")
            assertEquals(5, f.transport.totalCalls.get(), "pass 1 (2 members) + one coalesced trailing pass (3 members)")
            assertEquals(1, f.transport.maxInFlight.get(), "passes stay serialized")
            assertEquals(false, f.model.chatMembersLoading)
        } finally {
            f.transport.drainPending()
            f.scope.cancel()
        }
    }
}
