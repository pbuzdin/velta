package org.velta.kmp

import kotlin.test.Test
import kotlin.test.assertEquals
import org.velta.kmp.core.RelayCard
import org.velta.kmp.ui.otherRelayChoices

/**
 * #394: which relays a failed message may be retried through
 * (RelayRetry.kt). The first two cases are the vectors of
 * tests/relay-retry.test.mjs for app/js/relay-retry.js.
 */
class RelayRetryRulesTest {

    private val cards = listOf(
        RelayCard("a@one.test"),
        RelayCard("b@two.test"),
        RelayCard("c@three.test"),
    )

    @Test
    fun skipsTheRelayThatFailedAndPausedRelays() {
        val states = listOf(
            RelayCard("a@one.test", enabled = true),
            RelayCard("b@two.test", enabled = false),
            RelayCard("c@three.test", enabled = true),
        )
        assertEquals(listOf("c@three.test"), otherRelayChoices(states, "A@one.test"))
    }

    @Test
    fun keepsEveryLiveRelayWhenNothingHasFailedYet() {
        assertEquals(cards.map { it.addr }, otherRelayChoices(cards, ""))
        assertEquals(cards.map { it.addr }, otherRelayChoices(cards, null))
    }

    @Test
    fun blankAddressesAreNotChoices() {
        // relay-retry.js: `if (!addr) continue`, after trimming.
        assertEquals(
            listOf("a@one.test"),
            otherRelayChoices(listOf(RelayCard("   "), RelayCard(" a@one.test ")), ""),
        )
    }
}
