package org.velta.kmp

import kotlinx.serialization.json.Json
import org.velta.kmp.core.CoreEvent
import org.velta.kmp.ui.DIAGNOSTICS_MAX_ROWS
import org.velta.kmp.ui.DiagEntry
import org.velta.kmp.ui.appendDiagnostic
import org.velta.kmp.ui.coreEventDiagnostic
import org.velta.kmp.ui.diagnosticLine
import org.velta.kmp.ui.stripBuildPaths
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class DiagnosticsRulesTest {
    private fun event(json: String) = Json.decodeFromString<CoreEvent>("""{"contextId":1,"event":$json}""")

    @Test
    fun coreLogEventsMapToLevelsLikeTheWeb() {
        assertEquals("error" to "boom", coreEventDiagnostic(event("""{"kind":"Error","msg":"boom"}""")))
        assertEquals("warning" to "careful", coreEventDiagnostic(event("""{"kind":"Warning","msg":"careful"}""")))
        assertNull(coreEventDiagnostic(event("""{"kind":"ConnectivityChanged"}"""))) // chatty info, skipped like the web
        assertNull(coreEventDiagnostic(event("""{"kind":"MsgsChanged","chatId":1}""")))
    }

    @Test
    fun chattyInfoLinesAreSkippedUnlessAboutReceiving() {
        assertNull(coreEventDiagnostic(event("""{"kind":"Info","msg":"imap.rs: idle"}""")))
        assertEquals("info" to "imap.rs: download done", coreEventDiagnostic(event("""{"kind":"Info","msg":"imap.rs: download done"}""")))
    }

    @Test
    fun buildPathsAreStripped() {
        assertEquals("core/src/sql.rs:971: x", stripBuildPaths("/home/runner/work/velta/velta/core/src/sql.rs:971: x"))
    }

    @Test
    fun identicalConsecutiveRowsCollapseAndRingIsCapped() {
        var rows = appendDiagnostic(emptyList(), "info", "a", 1)
        rows = appendDiagnostic(rows, "info", "a", 2)
        assertEquals(listOf(DiagEntry("info", "a", 2, 2)), rows)
        rows = appendDiagnostic(rows, "warning", "a", 3)
        assertEquals(2, rows.size)
        repeat(DIAGNOSTICS_MAX_ROWS + 10) { rows = appendDiagnostic(rows, "info", "row $it", it.toLong()) }
        assertEquals(DIAGNOSTICS_MAX_ROWS, rows.size)
        assertEquals("row " + (DIAGNOSTICS_MAX_ROWS + 9), rows.last().text)
    }

    @Test
    fun lineFormatMatchesTheWebConsoleStyle() {
        assertEquals("04:16:20  ⚠️ rebuilt ×3", diagnosticLine(DiagEntry("warning", "rebuilt", 0, 3), "04:16:20"))
    }
}
