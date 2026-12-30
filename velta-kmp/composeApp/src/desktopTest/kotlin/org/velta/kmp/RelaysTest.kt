package org.velta.kmp

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.yield
import org.velta.kmp.core.CorePlatform
import org.velta.kmp.core.RpcTransport
import org.velta.kmp.core.relayKarma
import org.velta.kmp.core.coreScoreToPoolScale
import org.velta.kmp.core.relayKarmaLabel
import org.velta.kmp.core.relayKarmaText
import org.velta.kmp.ui.AppModel
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * P4 relay cards: `list_transports` (primary first, #164) merged with
 * `get_server_metadata` (#15) by address; missing metadata = "not yet known".
 */
class RelaysTest {

    @Test
    fun relayKarmaKeepsScoresWithThreeSamples() {
        val scores = relayKarma("""{"a@example.org":{"s":-8,"n":3},"b@example.org":{"s":1,"n":2}}""")
        assertEquals(-8, scores["a@example.org"])
        assertFalse(scores.containsKey("b@example.org"))
        assertTrue(relayKarma(null).isEmpty())
        assertTrue(relayKarma("nope").isEmpty())
    }

    @Test
    fun relayKarmaLabelSaysWhatTheBareScoreMeans() {
        // The mark itself, then the web's aria-label sentence for TalkBack.
        assertEquals("+1", relayKarmaText(1))
        assertEquals("-8", relayKarmaText(-8))
        assertEquals("Relay score -8 over the last 10 hours on this network",
            relayKarmaLabel(-8, "Relay score {score} over the last 10 hours on this network"))
    }

    @Test
    fun coreScoreToPoolScaleNormalizesMilliUnits() {
        assertEquals(42, coreScoreToPoolScale(420))
        assertEquals(-18, coreScoreToPoolScale(-180))
        assertEquals(-100, coreScoreToPoolScale(-1000))
        assertEquals(100, coreScoreToPoolScale(1000))
        assertEquals(12, coreScoreToPoolScale(124))
        // Tie rule matches web Math.round (ties toward +inf): -5 -> 0 (hidden), -15 -> -1.
        assertEquals(0, coreScoreToPoolScale(-5))
        assertEquals(-1, coreScoreToPoolScale(-15))
        assertEquals(1, coreScoreToPoolScale(5))
    }

    @Test
    fun relayCardsMergeTransportsWithMetadata() = runBlocking {
        val transport = ScriptedRpcTransport(
            mapOf(
                "get_system_info" to """{"deltachat_core_version":"v2.66.0"}""",
                "get_all_account_ids" to "[1]",
                "get_selected_account_id" to "1",
                "get_account_info" to """{"id":1,"addr":"demo@example.org","isConfigured":true}""",
                "select_account" to "null",
                "start_io_for_all_accounts" to "null",
                "get_chatlist_entries" to "[]",
                "list_transports" to
                    """[{"addr":"primary@example.org","imapServer":"imap.primary.example"},{"addr":"second@other.example"}]""",
                "get_server_metadata" to
                    """{"primary@example.org":{"hasTurn":true,"irohRelay":"https://iroh.primary.example","supportsPush":true,"canIdle":true,"maxSmtpRcptTo":50,"comment":"friendly relay","admin":"ops@primary.example"}}""",
                "delete_transport" to "null",
            ),
        )
        val platform = object : CorePlatform {
            override fun accountsDir(): String = "/tmp/velta-kmp-relays-test"
            override fun spawnRpcServer(accountsDir: String): RpcTransport = transport
        }
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val model = AppModel(platform, scope)
        try {
            model.connect()
            try {
                withTimeout(10_000) {
                    while (model.screen != AppModel.Screen.ChatList) yield()
                }
            } catch (t: Throwable) {
                println("DIAG1 status=${model.status} connected=${model.connected} reqs=${transport.requests.joinToString(" | ")}")
                throw t
            }
            model.openRelays()
            try {
                withTimeout(10_000) {
                    while (model.relays.size < 2) yield()
                }
            } catch (t: Throwable) {
                println("DIAG2 status=${model.status} relays=${model.relays.size} reqs=${transport.requests.joinToString(" | ")}")
                throw t
            }

            // Quilt #11: the sending transport comes first.
            assertEquals("primary@example.org", model.relays[0].addr)
            assertEquals(true, model.relays[0].metadata?.hasTurn)
            assertEquals("friendly relay", model.relays[0].metadata?.comment)
            assertEquals(50L, model.relays[0].metadata?.maxSmtpRcptTo)
            // No metadata for the second relay → every flag "not known yet".
            assertEquals("second@other.example", model.relays[1].addr)
            assertNull(model.relays[1].metadata)
            // No pin and no configured_addr: the first transport is sending. Both are on.
            assertTrue(model.relays[0].sending)
            assertFalse(model.relays[1].sending)
            assertTrue(model.relays[0].enabled)
            assertTrue(model.relays[1].enabled)

            model.useRelayForSending("second@other.example")
            assertEquals("Use for sending", model.chatConfirm?.spec?.ok)
            model.answerChatConfirm(true)
            withTimeout(10_000) {
                while (transport.requests.none { "ui.velta.send_transport" in it && "second@other.example" in it }) yield()
            }
            assertTrue(
                transport.requests.any { "\"configured_addr\"" in it && "second@other.example" in it },
                "configured_addr pin: ${transport.requests}",
            )

            model.setRelayEnabled("primary@example.org", false)
            withTimeout(10_000) {
                while (transport.requests.none { "set_transport_enabled" in it && "primary@example.org" in it && "false" in it }) yield()
            }

            model.stopUsingRelayForSending("primary@example.org", "second@other.example")
            val demote = model.chatConfirm?.spec
            assertEquals("primary@example.org", demote?.titleArgs?.get("addr"))
            assertEquals("second@other.example", demote?.args?.get("addr"))
            model.answerChatConfirm(false)

            model.removeRelay("second@other.example")
            model.answerChatConfirm(true) // #334 step 8: removal is confirmed first
            withTimeout(10_000) {
                while (true) {
                    val deletedIdx = transport.requests
                        .indexOfFirst { "\"delete_transport\"" in it && "second@other.example" in it }
                    if (deletedIdx >= 0 &&
                        transport.requests
                            .drop(deletedIdx + 1)
                            .any { "\"list_transports\"" in it }
                    ) {
                        break
                    }
                    yield()
                }
            }
            val deleteLine = transport.requests.first { "\"delete_transport\"" in it }
            assertTrue(deleteLine.contains("""[1,"second@other.example"]"""), "delete params: $deleteLine")
        } finally {
            scope.cancel()
        }
    }
}
