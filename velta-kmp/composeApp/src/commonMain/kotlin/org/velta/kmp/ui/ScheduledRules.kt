package org.velta.kmp.ui

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull

/** On-device "Send later" (app/js/scheduled.js). Nothing is handed to a relay
 *  until it is due; then it goes out through the normal send path. */
internal const val SCHED_KEY = "velta-scheduled"
internal const val SEND_LATER_KEY = "velta-send-later"
internal const val SCHED_TEXT_MAX = 64 * 1024
internal const val STALE_SENDING_MS = 2 * 60 * 1000L
internal const val SCHED_MIN_LEAD_MS = 60_000L
internal const val SCHED_INTERRUPT = "Interrupted while sending — check the chat before sending again"
/** AlarmManager rejects a past trigger, and a past exact alarm fires at once. */
internal const val SCHED_ALARM_PAD_MS = 1_000L
/** Locked, or a wake that could not send: wait this long instead of looping. */
internal const val SCHED_LOCK_RETRY_MS = 60_000L

internal val SCHED_PRESETS = listOf("hour", "tonight", "tomorrow", "monday")

private val BACKOFF_MS = longArrayOf(60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000)
private val UNCERTAIN = Regex(
    "tim(ed|e) ?out|dropped|closed|restart|not running|disconnect|reconnect",
    RegexOption.IGNORE_CASE,
)
private val LOCAL_INPUT = Regex("""^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$""")

internal data class SchedItem(
    val id: String,
    val accountId: Long,
    val chatId: Long,
    val text: String,
    val quoteId: Long?,
    val dueAt: Long,
    val createdAt: Long,
    val status: String,
    val error: String?,
    val attempts: Int,
    val retryAt: Long?,
    val claimedAt: Long?,
    val uncertain: Boolean,
)

internal data class SchedDoc(val version: Int = 1, val items: List<SchedItem> = emptyList())

internal sealed class SchedOp {
    data class Add(val accountId: Long, val chatId: Long, val text: String, val quoteId: Long?, val dueAt: Long) : SchedOp()
    data class Update(val id: String, val text: String? = null, val dueAt: Long? = null) : SchedOp()
    data class Remove(val id: String) : SchedOp()
    data class Claim(val id: String) : SchedOp()
    data class Done(val id: String) : SchedOp()
    data class Fail(val id: String, val error: String, val uncertain: Boolean) : SchedOp()
    data object Recover : SchedOp()
}

internal sealed class SchedResult {
    data object Ok : SchedResult()
    data class Added(val id: String) : SchedResult()
    data class Rejected(val error: String? = null) : SchedResult()
    data class Recovered(val n: Int) : SchedResult()
}

internal sealed class SchedUi {
    data object Closed : SchedUi()
    data class Pick(val editId: String?, val back: SchedUi) : SchedUi()
    data class Browse(val chatId: Long?) : SchedUi()
    data class EditText(val id: String, val chatId: Long?) : SchedUi()
    data class ConfirmDelete(val id: String, val chatId: Long?) : SchedUi()
}

internal fun backoffMs(attempts: Int): Long {
    val i = (attempts.coerceAtLeast(1) - 1).coerceAtMost(BACKOFF_MS.lastIndex)
    return BACKOFF_MS[i]
}

internal fun isUncertainError(err: String?): Boolean = UNCERTAIN.containsMatchIn(err ?: "")

internal fun applyOp(
    doc: SchedDoc,
    op: SchedOp,
    now: Long,
    newId: (Long) -> String = ::schedId,
): Pair<SchedDoc, SchedResult> {
    val d = norm(doc)
    fun at(id: String) = d.items.indexOfFirst { it.id == id }
    return when (op) {
        is SchedOp.Add -> {
            val text = op.text
            if (text.trim().isEmpty() || text.length > SCHED_TEXT_MAX) return d to SchedResult.Rejected("empty or too long")
            if (op.dueAt <= 0L) return d to SchedResult.Rejected("bad item")
            val it = SchedItem(
                id = newId(now),
                accountId = op.accountId,
                chatId = op.chatId,
                text = text,
                quoteId = op.quoteId,
                dueAt = op.dueAt,
                createdAt = now,
                status = "pending",
                error = null,
                attempts = 0,
                retryAt = null,
                claimedAt = null,
                uncertain = false,
            )
            d.copy(items = d.items + it) to SchedResult.Added(it.id)
        }
        is SchedOp.Update -> {
            val i = at(op.id)
            if (i < 0 || d.items[i].status == "sending") return d to SchedResult.Rejected()
            var it = d.items[i]
            if (op.text != null) {
                if (op.text.trim().isEmpty() || op.text.length > SCHED_TEXT_MAX) return d to SchedResult.Rejected()
                it = it.copy(text = op.text)
            }
            if (op.dueAt != null) {
                if (op.dueAt <= 0L) return d to SchedResult.Rejected()
                it = it.copy(dueAt = op.dueAt)
            }
            it = it.copy(status = "pending", error = null, retryAt = null, uncertain = false)
            d.copy(items = d.items.replaceAt(i, it)) to SchedResult.Ok
        }
        is SchedOp.Remove -> {
            val i = at(op.id)
            if (i < 0 || d.items[i].status == "sending") return d to SchedResult.Rejected()
            d.copy(items = d.items.filterIndexed { idx, _ -> idx != i }) to SchedResult.Ok
        }
        is SchedOp.Claim -> {
            val i = at(op.id)
            val it = d.items.getOrNull(i)
            if (it == null || it.status == "sending" || it.uncertain) return d to SchedResult.Rejected()
            d.copy(items = d.items.replaceAt(i, it.copy(status = "sending", claimedAt = now))) to SchedResult.Ok
        }
        is SchedOp.Done -> {
            val next = d.items.filter { it.id != op.id }
            if (next.size == d.items.size) d to SchedResult.Rejected() else d.copy(items = next) to SchedResult.Ok
        }
        is SchedOp.Fail -> {
            val i = at(op.id)
            val it = d.items.getOrNull(i) ?: return d to SchedResult.Rejected()
            val attempts = it.attempts + 1
            val err = op.error.ifBlank { "Send failed" }.take(300)
            val next = it.copy(
                status = "error",
                error = err,
                attempts = attempts,
                claimedAt = null,
                uncertain = op.uncertain,
                retryAt = if (op.uncertain) null else now + backoffMs(attempts),
            )
            d.copy(items = d.items.replaceAt(i, next)) to SchedResult.Ok
        }
        SchedOp.Recover -> {
            var n = 0
            val next = d.items.map { it ->
                if (it.status == "sending" && now - (it.claimedAt ?: 0L) >= STALE_SENDING_MS) {
                    n++
                    it.copy(status = "error", error = SCHED_INTERRUPT, uncertain = true, retryAt = null, claimedAt = null)
                } else {
                    it
                }
            }
            if (n == 0) d to SchedResult.Recovered(0) else d.copy(items = next) to SchedResult.Recovered(n)
        }
    }
}

/** Items to send now. [wake] (start, resume) retries failed ones past their backoff. */
internal fun dueItems(doc: SchedDoc, now: Long, wake: Boolean): List<SchedItem> =
    doc.items.filter { it ->
        it.dueAt <= now && (
            it.status == "pending" ||
                (it.status == "error" && !it.uncertain && (wake || (it.retryAt ?: 0L) <= now))
            )
    }.sortedWith(compareBy({ it.dueAt }, { it.createdAt }))

/** Next instant something needs a wakeup, or null. */
internal fun nextWake(doc: SchedDoc): Long? {
    var best: Long? = null
    for (it in doc.items) {
        val at = when {
            it.status == "pending" -> it.dueAt
            it.status == "error" && !it.uncertain -> maxOf(it.dueAt, it.retryAt ?: it.dueAt)
            else -> null
        }
        if (at != null && (best == null || at < best)) best = at
    }
    return best
}

/** Android sends from an alarm. Desktop sends only while the window is open. */
expect val scheduledSendsWhileClosed: Boolean

/** When the alarm should fire. Null cancels it. A locked profile whose next
 *  item is already due waits [SCHED_LOCK_RETRY_MS] so setExact cannot tight-loop.
 *  An item left "sending" (process died mid-send) wakes again at the stale window. */
internal fun schedAlarmAt(doc: SchedDoc, enabled: Boolean, locked: Boolean, now: Long): Long? {
    if (!enabled) return null
    val next = nextWake(doc)
    val at = when {
        next != null -> next
        doc.items.any { it.status == "sending" } -> now + STALE_SENDING_MS
        else -> return null
    }
    if (locked && at <= now + SCHED_ALARM_PAD_MS) return now + SCHED_LOCK_RETRY_MS
    return at
}

/** A wake that did not send still-due mail waits out the same retry. */
internal fun schedAlarmAfterPass(
    doc: SchedDoc,
    enabled: Boolean,
    locked: Boolean,
    now: Long,
    sent: Boolean,
): Long? {
    val at = schedAlarmAt(doc, enabled, locked, now) ?: return null
    if (!sent && at <= now + SCHED_ALARM_PAD_MS) return now + SCHED_LOCK_RETRY_MS
    return at
}

internal fun itemsFor(doc: SchedDoc, accountId: Long?, chatId: Long?): List<SchedItem> =
    doc.items
        .filter { (accountId == null || it.accountId == accountId) && (chatId == null || it.chatId == chatId) }
        .sortedBy { it.dueAt }

internal fun presetTime(
    kind: String,
    nowMs: Long = wallClockMillis(),
    civil: (Long) -> CivilTime = ::civilAt,
    at: (Int, Int, Int, Int, Int) -> Long? = { y, m, d, h, min -> epochAtCivil(y, m, d, h, min, 0) },
): Long? {
    val now = civil(nowMs)
    fun atDay(offset: Int, hour: Int): Long? {
        val (y, m, d) = addDays(now.year, now.month, now.day, offset)
        return at(y, m, d, hour, 0)
    }
    val t = when (kind) {
        "hour" -> nowMs + 3_600_000L
        "tonight" -> atDay(0, 20)
        "tomorrow" -> atDay(1, 9)
        "monday" -> {
            val delta = ((8 - now.dow) % 7).let { if (it == 0) 7 else it }
            atDay(delta, 9)
        }
        else -> null
    } ?: return null
    return if (t - nowMs >= SCHED_MIN_LEAD_MS) t else null
}

internal fun toLocalInput(ms: Long, civil: (Long) -> CivilTime = ::civilAt): String {
    val d = civil(ms)
    return "${d.year.pad4()}-${d.month.pad2()}-${d.day.pad2()}T${d.hour.pad2()}:${d.minute.pad2()}"
}

internal fun fromLocalInput(
    v: String,
    at: (Int, Int, Int, Int, Int, Int) -> Long? = ::epochAtCivil,
): Long? {
    val m = LOCAL_INPUT.matchEntire(v.trim()) ?: return null
    val sec = m.groupValues[6].toIntOrNull() ?: 0
    return at(
        m.groupValues[1].toInt(),
        m.groupValues[2].toInt(),
        m.groupValues[3].toInt(),
        m.groupValues[4].toInt(),
        m.groupValues[5].toInt(),
        sec,
    )
}

/** Gregorian day shift. [dow] is JS `Date.getDay()`: Sunday = 0. */
internal fun addDays(year: Int, month: Int, day: Int, offset: Int): Triple<Int, Int, Int> {
    var y = year
    var m = month
    var d = day + offset
    while (d > dim(y, m)) {
        d -= dim(y, m)
        m++
        if (m > 12) {
            m = 1
            y++
        }
    }
    while (d < 1) {
        m--
        if (m < 1) {
            m = 12
            y--
        }
        d += dim(y, m)
    }
    return Triple(y, m, d)
}

internal fun encodeDoc(doc: SchedDoc): String = buildJsonObject {
    put("version", JsonPrimitive(1))
    put("items", buildJsonArray { doc.items.forEach { add(encodeItem(it)) } })
}.toString()

internal fun decodeDoc(raw: String?): SchedDoc {
    if (raw.isNullOrBlank()) return SchedDoc()
    val root = try {
        Json.parseToJsonElement(raw) as? JsonObject
    } catch (_: Exception) {
        null
    } ?: return SchedDoc()
    val arr = root["items"] as? JsonArray ?: return SchedDoc()
    return SchedDoc(items = arr.mapNotNull { el -> (el as? JsonObject)?.let(::decodeItem) })
}

/** Pref-backed document. Mutations match scheduled.js `applyOp` and only
 *  rewrite the pref when the document changes. */
internal class ScheduledBook(
    private val read: () -> String?,
    private val write: (String) -> Unit,
    private val clock: () -> Long = { wallClockMillis() },
    private val ids: (Long) -> String = ::schedId,
) {
    var doc: SchedDoc = decodeDoc(read())
        private set
    var onChange: (SchedDoc) -> Unit = {}

    fun op(op: SchedOp): SchedResult = synchronized(gate) {
        val (next, result) = applyOp(doc, op, clock(), ids)
        if (next != doc) {
            doc = next
            write(encodeDoc(next))
            onChange(next)
        }
        result
    }

    private val gate = Any()
}

internal fun schedId(now: Long): String {
    val n = kotlin.random.Random.nextLong(0, 36L * 36 * 36 * 36 * 36 * 36)
    return "s" + now.toString(16) + n.toString(16).padStart(6, '0').takeLast(6)
}

private fun norm(doc: SchedDoc): SchedDoc {
    val items = doc.items.filter { it.id.isNotEmpty() }
    return if (doc.version == 1 && items.size == doc.items.size) doc else SchedDoc(1, items)
}

private fun <T> List<T>.replaceAt(i: Int, value: T): List<T> = mapIndexed { idx, it -> if (idx == i) value else it }

private fun dim(year: Int, month: Int): Int {
    val leap = month == 2 && year % 4 == 0 && (year % 100 != 0 || year % 400 == 0)
    return when (month) {
        1, 3, 5, 7, 8, 10, 12 -> 31
        4, 6, 9, 11 -> 30
        2 -> if (leap) 29 else 28
        else -> 30
    }
}

private fun Int.pad2() = toString().padStart(2, '0')
private fun Int.pad4() = toString().padStart(4, '0')

private fun encodeItem(it: SchedItem) = buildJsonObject {
    put("id", JsonPrimitive(it.id))
    put("accountId", JsonPrimitive(it.accountId))
    put("chatId", JsonPrimitive(it.chatId))
    put("text", JsonPrimitive(it.text))
    put("quoteId", it.quoteId?.let { JsonPrimitive(it) } ?: JsonNull)
    put("dueAt", JsonPrimitive(it.dueAt))
    put("createdAt", JsonPrimitive(it.createdAt))
    put("status", JsonPrimitive(it.status))
    put("error", it.error?.let { JsonPrimitive(it) } ?: JsonNull)
    put("attempts", JsonPrimitive(it.attempts))
    put("retryAt", it.retryAt?.let { JsonPrimitive(it) } ?: JsonNull)
    put("claimedAt", it.claimedAt?.let { JsonPrimitive(it) } ?: JsonNull)
    put("uncertain", JsonPrimitive(it.uncertain))
}

private fun decodeItem(o: JsonObject): SchedItem? {
    val id = o.str("id") ?: return null
    if (id.isEmpty()) return null
    return SchedItem(
        id = id,
        accountId = o.lng("accountId") ?: return null,
        chatId = o.lng("chatId") ?: return null,
        text = o.str("text") ?: return null,
        quoteId = o.lng("quoteId"),
        dueAt = o.lng("dueAt") ?: return null,
        createdAt = o.lng("createdAt") ?: 0L,
        status = o.str("status") ?: "pending",
        error = o.str("error"),
        attempts = o.lng("attempts")?.toInt() ?: 0,
        retryAt = o.lng("retryAt"),
        claimedAt = o.lng("claimedAt"),
        uncertain = (o["uncertain"] as? JsonPrimitive)?.booleanOrNull ?: false,
    )
}

private fun JsonObject.str(key: String): String? = (this[key] as? JsonPrimitive)?.contentOrNull
private fun JsonObject.lng(key: String): Long? = (this[key] as? JsonPrimitive)?.contentOrNull?.toLongOrNull()
