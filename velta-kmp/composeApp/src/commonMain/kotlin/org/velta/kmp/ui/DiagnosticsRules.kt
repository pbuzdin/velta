package org.velta.kmp.ui

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.velta.kmp.core.CoreEvent

/**
 * Velta Diagnostics in the KMP client: the web's local-only diagnostics
 * chat (app/js/diagnostics.js + the core "diagnostic" events in
 * rpc-core.js), kept out of the chat list and opened from Settings →
 * "Open diagnostics log".
 */
data class DiagEntry(
    val level: String, // "error" | "warning" | "info"
    val text: String,
    val tsSeconds: Long,
    val count: Int = 1,
)

const val DIAGNOSTICS_MAX_ROWS = 120

val DIAG_LEVELS = listOf("error", "warning", "info")

fun normalizeDiagLevel(level: String?): String = when (level?.lowercase()) {
    "error" -> "error"
    "warning", "warn" -> "warning"
    else -> "info"
}

fun diagLevelEmoji(level: String): String = when (normalizeDiagLevel(level)) {
    "error" -> "❌"
    "warning" -> "⚠️"
    else -> "ℹ️"
}

// Web DIAGNOSTIC_INFO_SKIP / DIAGNOSTIC_INFO_KEEP (app.js): chatty core info
// lines are dropped unless they are about receiving a message.
private val DIAG_INFO_SKIP = Regex(
    "ConnectivityChanged|ImapInboxIdle|ImapConnected|SmtpConnected|SmtpMessageSent|imap\\.rs|dns\\.rs|scheduler\\.rs|quota\\.rs|select_folder\\.rs|idle\\.rs|key\\.rs",
    RegexOption.IGNORE_CASE,
)
private val DIAG_INFO_KEEP = Regex("receive_imf|download|secure|pre-message|post-message|Receiving message", RegexOption.IGNORE_CASE)

// CI build paths ("/home/runner/work/velta/velta/core/src/sql.rs:971") keep
// only the repo-relative "core/src/…" part (web stripBuildPaths).
private val BUILD_PATH = Regex("""(?:[A-Za-z]:)?[\\/](?:[^\s:"'\\/]+[\\/])*?(?=core[\\/]src[\\/])""")

fun stripBuildPaths(text: String): String = BUILD_PATH.replace(text, "")

/** Core events the web turns into diagnostics rows (rpc-core.js _handleCoreEvent). */
private val DIAG_EVENT_KINDS = setOf(
    "Info", "Warning", "Error", "ImapConnected", "SmtpConnected",
    "SmtpMessageSent", "ImapInboxIdle", "ConnectivityChanged",
)

/** (level, message) for a core event, or null when it is not a diagnostics event / is skipped info. */
fun coreEventDiagnostic(event: CoreEvent): Pair<String, String>? {
    val kind = event.kind ?: return null
    if (kind !in DIAG_EVENT_KINDS) return null
    val o: JsonObject = event.event ?: return null
    fun str(k: String) = (o[k] as? JsonPrimitive)?.takeIf { it.isString }?.content
    val level = when (kind) {
        "Error" -> "error"
        "Warning" -> "warning"
        else -> "info"
    }
    val message = str("msg") ?: str("comment") ?: kind
    if (level == "info" && DIAG_INFO_SKIP.containsMatchIn(message) && !DIAG_INFO_KEEP.containsMatchIn(message)) return null
    return level to stripBuildPaths(message)
}

/**
 * Appends one row, collapsing an identical consecutive row into a counter
 * and capping the ring at [DIAGNOSTICS_MAX_ROWS] (web DiagnosticsStore.append).
 */
fun appendDiagnostic(rows: List<DiagEntry>, level: String, text: String, tsSeconds: Long): List<DiagEntry> {
    val lvl = normalizeDiagLevel(level)
    val clean = stripBuildPaths(text)
    val last = rows.lastOrNull()
    if (last != null && last.level == lvl && last.text == clean) {
        return rows.dropLast(1) + last.copy(count = last.count + 1, tsSeconds = tsSeconds)
    }
    val next = rows + DiagEntry(lvl, clean, tsSeconds)
    return if (next.size > DIAGNOSTICS_MAX_ROWS) next.takeLast(DIAGNOSTICS_MAX_ROWS) else next
}

/** Web diagnosticLine: "HH:MM:SS  ❌ text ×3". */
fun diagnosticLine(entry: DiagEntry, time: String): String =
    "$time  ${diagLevelEmoji(entry.level)} ${entry.text}" + if (entry.count > 1) " ×${entry.count}" else ""
