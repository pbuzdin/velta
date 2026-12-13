package org.velta.kmp.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog

private val PRESET_LABEL = mapOf(
    "hour" to "In 1 hour",
    "tonight" to "Tonight",
    "tomorrow" to "Tomorrow morning",
    "monday" to "Monday morning",
)

@Composable
internal fun ScheduledHost(model: AppModel) {
    when (val ui = model.schedUi) {
        SchedUi.Closed -> Unit
        is SchedUi.Pick -> PickSheet(model, ui)
        is SchedUi.Browse -> BrowseSheet(model, ui)
        is SchedUi.EditText -> EditTextSheet(model, ui)
        is SchedUi.ConfirmDelete -> DeleteSheet(model, ui)
    }
}

@Composable
private fun PickSheet(model: AppModel, ui: SchedUi.Pick) {
    val openedAt = remember(ui.editId) { wallClockMillis() }
    val editing = ui.editId?.let { id -> model.scheduledDoc.items.firstOrNull { it.id == id } }
    val presets = SCHED_PRESETS.mapNotNull { kind -> presetTime(kind, openedAt)?.let { kind to it } }
    val start = remember(ui.editId) {
        editing?.dueAt?.takeIf { it > openedAt } ?: presets.firstOrNull()?.second ?: openedAt + 3_600_000L
    }
    var custom by remember(ui.editId) { mutableStateOf(toLocalInput(start)) }
    var err by remember(ui.editId) { mutableStateOf<String?>(null) }
    SchedDialog(
        title = L.t(if (ui.editId != null) "Edit time" else "Send later"),
        onDismiss = { model.closeSched() },
        buttons = {
            TextButton(onClick = { model.closeSched() }) { Text(L.t("Cancel")) }
            TextButton(onClick = {
                val at = fromLocalInput(custom)
                if (at == null || at <= wallClockMillis()) err = L.t("Pick a time in the future")
                else model.commitSchedule(at)
            }) { Text(L.t("Schedule")) }
        },
    ) {
        presets.forEach { (kind, at) ->
            TextButton(onClick = { model.commitSchedule(at) }, modifier = Modifier.fillMaxWidth()) {
                Text(L.t(PRESET_LABEL.getValue(kind)) + " · " + formatDue(at))
            }
        }
        OutlinedTextField(
            value = custom,
            onValueChange = { custom = it; err = null },
            label = { Text(L.t("Pick date and time")) },
            singleLine = true,
            isError = err != null,
            modifier = Modifier.fillMaxWidth().padding(top = 8.dp),
        )
        err?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }
        Text(
            L.t("Your time zone: {tz}").replace("{tz}", localZoneName()),
            style = MaterialTheme.typography.bodySmall,
            color = Velta.tokens.textDim,
            modifier = Modifier.padding(top = 8.dp),
        )
        if (!scheduledSendsWhileClosed) {
            Text(
                L.t("Scheduled messages are sent only while Velta is open."),
                style = MaterialTheme.typography.bodySmall,
                color = Velta.tokens.textDim,
            )
        }
    }
}

@Composable
private fun BrowseSheet(model: AppModel, ui: SchedUi.Browse) {
    val accountId = if (ui.chatId == null) null else model.accountId
    val items = itemsFor(model.scheduledDoc, accountId, ui.chatId)
    SchedDialog(
        title = L.t("Scheduled messages"),
        onDismiss = { model.closeSched() },
        buttons = { TextButton(onClick = { model.closeSched() }) { Text(L.t("Cancel")) } },
    ) {
        if (items.isEmpty()) {
            Text(L.t("No scheduled messages"), color = Velta.tokens.textDim)
        }
        items.forEach { it ->
            val sending = it.status == "sending"
            if (ui.chatId == null && model.accountId == it.accountId) {
                model.chats.firstOrNull { c -> c.id == it.chatId }?.name?.let { name ->
                    Text(name, style = MaterialTheme.typography.labelMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
            Text(schedStatus(it), style = MaterialTheme.typography.bodySmall, color = Velta.tokens.textDim)
            Text(it.text, maxLines = 4, overflow = TextOverflow.Ellipsis)
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                TextButton(onClick = { model.sendScheduledNow(it.id) }, enabled = !sending) { Text(L.t("Send now")) }
                TextButton(onClick = { model.editScheduledTime(it.id, ui.chatId) }, enabled = !sending) { Text(L.t("Edit time")) }
            }
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                TextButton(onClick = { model.editScheduledText(it.id, ui.chatId) }, enabled = !sending) { Text(L.t("Edit text")) }
                TextButton(onClick = { model.askDeleteScheduled(it.id, ui.chatId) }, enabled = !sending) { Text(L.t("Delete")) }
            }
            Spacer(Modifier.height(8.dp))
        }
        if (!scheduledSendsWhileClosed) {
            Text(
                L.t("Scheduled messages are sent only while Velta is open."),
                style = MaterialTheme.typography.bodySmall,
                color = Velta.tokens.textDim,
            )
        }
    }
}

@Composable
private fun EditTextSheet(model: AppModel, ui: SchedUi.EditText) {
    val item = model.scheduledDoc.items.firstOrNull { it.id == ui.id }
    var text by remember(ui.id) { mutableStateOf(item?.text ?: "") }
    if (item == null) {
        LaunchedEffect(ui.id) { model.closeSched() }
        return
    }
    SchedDialog(
        title = L.t("Edit scheduled message"),
        onDismiss = { model.closeSched() },
        buttons = {
            TextButton(onClick = { model.closeSched() }) { Text(L.t("Cancel")) }
            TextButton(onClick = { model.saveScheduledText(ui.id, ui.chatId, text) }, enabled = text.trim().isNotEmpty()) {
                Text(L.t("Save"))
            }
        },
    ) {
        OutlinedTextField(
            value = text,
            onValueChange = { text = it },
            label = { Text(L.t("Message")) },
            modifier = Modifier.fillMaxWidth(),
            minLines = 3,
        )
    }
}

@Composable
private fun DeleteSheet(model: AppModel, ui: SchedUi.ConfirmDelete) {
    SchedDialog(
        title = L.t("Delete scheduled message?"),
        onDismiss = { model.closeSched() },
        buttons = {
            TextButton(onClick = { model.closeSched() }) { Text(L.t("Cancel")) }
            TextButton(onClick = { model.deleteScheduled(ui.id, ui.chatId) }) { Text(L.t("Delete")) }
        },
    ) {
        Text(L.t("It will not be sent."))
    }
}

/** Title, scrolling content and a right-aligned button row. Shared with
 *  the #394 retry-on-another-relay dialog (RelayRetry.kt). */
@Composable
internal fun SchedDialog(
    title: String,
    onDismiss: () -> Unit,
    buttons: @Composable RowScope.() -> Unit,
    content: @Composable ColumnScope.() -> Unit,
) {
    Dialog(onDismissRequest = onDismiss) {
        Surface(shape = MaterialTheme.shapes.large, color = Velta.tokens.bg) {
            Column(Modifier.widthIn(min = 280.dp, max = 420.dp).padding(16.dp)) {
                Text(title, style = MaterialTheme.typography.titleMedium)
                Spacer(Modifier.height(8.dp))
                Column(Modifier.heightIn(max = 420.dp).verticalScroll(rememberScrollState()), content = content)
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End, content = buttons)
            }
        }
    }
}

private fun schedStatus(it: SchedItem): String = when {
    it.status == "sending" -> L.t("Sending…")
    it.status == "error" && it.uncertain ->
        L.t("Not sure it was sent: {error}").replace("{error}", L.t(it.error ?: ""))
    it.status == "error" ->
        L.t("Failed, will retry: {error}").replace("{error}", L.t(it.error ?: ""))
    else -> L.t("Scheduled for {time}").replace("{time}", formatDue(it.dueAt))
}
