package org.velta.kmp.ui

/**
 * "#V<8hex>" message mentions (#924) — port of app/js/msg-refs.js.
 *
 * A token is "#V" followed by exactly 8 hex chars: the first 8 lowercase
 * hex chars of SHA-256 over the message's RFC 5322 Message-ID, which every
 * member of a chat stores identically (unlike the device-local msg id).
 * Core computes and resolves it (get_message_ref / find_message_by_ref).
 * Parsing accepts upper or lower case hex and legacy "#m<8hex>" tokens.
 *
 * Boundaries: the "#" must not be glued to a preceding letter, digit, "_"
 * or one of & # / : . @ - = ? % +; the 8 hex chars must not be followed by
 * a letter, digit or "_". URLs and `code` spans are held out before
 * Markdown.kt scans the gaps between them.
 */
internal data class MessageRefHit(val start: Int, val end: Int, val text: String, val ref: String)

private val MSG_REF = Regex("#[vVmM]([0-9a-fA-F]{8})")
private val MSG_REF_BAD_BEFORE = Regex("[\\p{L}\\p{M}\\p{N}_&#/:.@\\-=?%+]")
private val MSG_REF_WORD_AFTER = Regex("[\\p{L}\\p{M}\\p{N}_]")
private val MSG_REF_HEX = Regex("[0-9a-f]{8}")

internal fun findMessageRefs(seg: String): List<MessageRefHit> {
    val out = mutableListOf<MessageRefHit>()
    for (m in MSG_REF.findAll(seg)) {
        val i = m.range.first
        val end = m.range.last + 1
        if (i > 0 && MSG_REF_BAD_BEFORE.containsMatchIn(seg[i - 1].toString())) continue
        if (end < seg.length && MSG_REF_WORD_AFTER.containsMatchIn(seg[end].toString())) continue
        out += MessageRefHit(i, end, m.value, m.groupValues[1].lowercase())
    }
    return out
}

/** Canonical token for a core reference ("3F9A1C02" -> "#V3f9a1c02"), or "" if invalid. */
internal fun messageRefToken(ref: String?): String {
    val s = ref?.trim()?.lowercase() ?: return ""
    return if (MSG_REF_HEX.matches(s)) "#V$s" else ""
}
