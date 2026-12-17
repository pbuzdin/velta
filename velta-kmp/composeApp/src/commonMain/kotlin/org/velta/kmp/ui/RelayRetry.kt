package org.velta.kmp.ui

import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import org.velta.kmp.core.MessageObject
import org.velta.kmp.core.RelayCard

/**
 * "Retry with another relay" (#394): the failed bubble's manual choice of
 * relay, a port of chat-view.js `_retryOtherRelay` and app/js/relay-retry.js.
 * No Compose in [otherRelayChoices]: RelayRetryRulesTest pins it against the
 * web vectors (tests/relay-retry.test.mjs).
 */

/**
 * Which relays a failed message may be retried through — relay-retry.js
 * `otherRelayChoices`. Paused relays are out, and so is the address that
 * just failed (the bubble's Sent via).
 */
internal fun otherRelayChoices(cards: List<RelayCard>, sentVia: String?): List<String> {
    val failed = sentVia.orEmpty().trim().lowercase()
    return cards.mapNotNull { card ->
        val addr = card.addr.trim()
        when {
            addr.isEmpty() || !card.enabled -> null
            failed.isNotEmpty() && addr.lowercase() == failed -> null
            else -> addr
        }
    }
}

/** The dialog's content: the message and the addresses to offer. */
data class RelayRetry(val message: MessageObject, val choices: List<String>)

/** chat-view `_retryOtherRelay`'s modal: "Failed via" when the message names
 *  a relay, then a line that the pick also sends new messages, then
 *  "Next relay" (the core's next candidate, an empty address) and one
 *  full-width row per other live relay. */
@Composable
internal fun RelayRetryDialog(model: AppModel) {
    val ui = model.relayRetry ?: return
    SchedDialog(
        title = L.t("Retry with another relay"),
        onDismiss = { model.closeRelayRetry() },
        buttons = {
            TextButton(onClick = { model.closeRelayRetry() }) { Text(L.t("Cancel")) }
        },
    ) {
        val via = ui.message.sentVia
        if (!via.isNullOrBlank()) {
            Text(
                L.t("Failed via {addr}").replace("{addr}", via),
                style = MaterialTheme.typography.bodyMedium,
                color = Velta.tokens.textDim,
            )
            Spacer(Modifier.height(8.dp))
        }
        Text(
            L.t("New messages also go out through the relay you pick."),
            style = MaterialTheme.typography.bodyMedium,
            color = Velta.tokens.textDim,
        )
        Spacer(Modifier.height(8.dp))
        val row = Modifier.fillMaxWidth().heightIn(min = 44.dp)
        TextButton(onClick = { model.resendVia(ui.message, "") }, modifier = row) { Text(L.t("Next relay")) }
        for (addr in ui.choices) {
            TextButton(onClick = { model.resendVia(ui.message, addr) }, modifier = row) { Text(addr) }
        }
    }
}
