package org.velta.kmp

import kotlin.io.encoding.Base64
import kotlin.io.encoding.ExperimentalEncodingApi
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import org.velta.kmp.ui.OfferStatus
import org.velta.kmp.ui.PendingOffer
import org.velta.kmp.ui.XFER_EMAIL_MAX
import org.velta.kmp.ui.XFER_THRESHOLD
import org.velta.kmp.ui.chooseRoute
import org.velta.kmp.ui.dashAutoFetchAllowed
import org.velta.kmp.ui.dashCaption
import org.velta.kmp.ui.decodeXferTicket
import org.velta.kmp.ui.fileCardText
import org.velta.kmp.ui.offerFailureSendsFile
import org.velta.kmp.ui.peerCapabilityKey
import org.velta.kmp.ui.planSweep

class DashRulesTest {
    @Test
    fun chooseRouteIsIrohOnlyOverTheThresholdForAProvenOneToOne() {
        val over = XFER_THRESHOLD + 1
        assertEquals("iroh", chooseRoute(over, oneToOne = true, peerIsVelta = true, enabled = true, available = true))
        assertEquals("email", chooseRoute(XFER_THRESHOLD, oneToOne = true, peerIsVelta = true, enabled = true, available = true))
        assertEquals("email", chooseRoute(over, oneToOne = false, peerIsVelta = true, enabled = true, available = true))
        assertEquals("email", chooseRoute(over, oneToOne = true, peerIsVelta = false, enabled = true, available = true))
        assertEquals("email", chooseRoute(over, oneToOne = true, peerIsVelta = true, enabled = false, available = true))
        assertEquals("email", chooseRoute(over, oneToOne = true, peerIsVelta = true, enabled = true, available = false))
    }

    @OptIn(ExperimentalEncodingApi::class)
    @Test
    fun fileCardTextCarriesTheTicketLineAndTheDecodedFields() {
        val hash = "ab".repeat(32)
        val json = """{"v":1,"hash":"$hash","size":7000001,"name":"clip.bin","exp":2000000000}"""
        val body = Base64.Default.encode(json.encodeToByteArray()).trimEnd('=').replace('+', '-').replace('/', '_')
        val ticket = "VXFER1:$body"
        val text = fileCardText("clip.bin", 7_000_001, ticket)
        assertTrue(text.contains(ticket))
        assertTrue(text.contains("https://velta.cc/dash/#transfer=$ticket"))
        val decoded = decodeXferTicket(ticket)!!
        assertEquals(hash, decoded.hash)
        assertEquals("clip.bin", decoded.name)
        assertEquals(7_000_001, decoded.size)
        assertEquals(2_000_000_000, decoded.exp)
    }

    @Test
    fun offerFailureFallsBackOnlyThroughTheEmailCap() {
        assertTrue(offerFailureSendsFile(XFER_EMAIL_MAX))
        assertFalse(offerFailureSendsFile(XFER_EMAIL_MAX + 1))
        assertEquals(22L * 1024 * 1024, XFER_EMAIL_MAX)
    }

    @Test
    fun autoFetchRequiresDashOnAcceptedChatNoTextOnlyAndNoProxy() {
        assertTrue(dashAutoFetchAllowed(true, "unknown", false, false, false))
        assertFalse(dashAutoFetchAllowed(false, "unknown", false, false, false))
        assertFalse(dashAutoFetchAllowed(true, "all", false, false, false))
        assertFalse(dashAutoFetchAllowed(true, "unknown", true, false, false))
        assertFalse(dashAutoFetchAllowed(true, "unknown", false, true, false))
        assertFalse(dashAutoFetchAllowed(true, "unknown", false, false, true))
    }

    @Test
    fun peerCapabilityKeyNamesTheContact() {
        assertEquals("ui.velta.xfer.peer.42", peerCapabilityKey(42))
    }

    @Test
    fun dashCaptionKeepsProseThatMerelyMentionsTheDashPage() {
        val ticket = "VXFER1:eyJ2IjoxLCJoYXNoIjoiY2RjZGNkY2RjZGNkY2RjZGNkY2RjZGNkY2RjZGNkY2RjZGNkY2RjZGNkY2RjZGNkY2RjZGNkY2RjZCIsInNpemUiOjcwMDAwMDAsIm5hbWUiOiJmaWxtLm1wNCJ9"
        val post = "Что нового в Velta к версии v1.5.14\n" +
            "• Velta Dash карточки в чате теперь за пределами Velta выглядят как линки на velta.cc/dash,\n" +
            "• исправлены мелкие баги.\n" +
            "Velta dev diary — подписаться:\n" +
            "https://velta.cc/dash/#transfer=$ticket"
        // The prose bullets survive; only the ticket line goes.
        assertEquals(
            "Что нового в Velta к версии v1.5.14\n" +
                "• Velta Dash карточки в чате теперь за пределами Velta выглядят как линки на velta.cc/dash,\n" +
                "• исправлены мелкие баги.\n" +
                "Velta dev diary — подписаться:",
            dashCaption(post),
        )
        // Real offer machinery still goes.
        val offer = "📦 film.mp4 (6.7 MB) was sent with Velta Dash, which sends files " +
            "up to 2 GB straight between Velta apps.\n" +
            "Open it in Velta, or get the file here: https://velta.cc/dash/#transfer=$ticket\n" +
            "my caption"
        assertEquals("my caption", dashCaption(offer))
    }

    @Test
    fun sweepMailsAnExpiredUndeliveredOfferAndWithdrawsAfterTheGrace() {
        val hash = "cd".repeat(32)
        val expired = PendingOffer(chatId = 9, name = "a.bin", size = 100, exp = 10, path = "/a", accountId = 1)
        val mailed = planSweep(
            mapOf(hash to expired),
            mapOf(hash to OfferStatus(100, 10, 0, "/stored")),
            nowMs = 11_000,
            accountId = 1,
        )
        assertEquals(listOf(hash), mailed.mail.map { it.first })
        assertEquals("/stored", mailed.mail.single().second.path)
        assertTrue(mailed.withdraw.isEmpty())

        val held = expired.copy(exp = 9_999_999, deliveredAt = 0)
        val withdrawn = planSweep(
            mapOf(hash to held),
            mapOf(hash to OfferStatus(100, held.exp, 5, "/a")),
            nowMs = 3_600_000,
            accountId = 1,
        )
        assertEquals(listOf(hash), withdrawn.withdraw)
        assertTrue(withdrawn.mail.isEmpty())
        assertNull(withdrawn.pending[hash])
    }
}
