package org.velta.kmp.ui

import java.time.DateTimeException
import java.time.Instant
import java.time.LocalDateTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter

private val TIME = DateTimeFormatter.ofPattern("HH:mm")
private val DAY = DateTimeFormatter.ofPattern("d MMM yyyy")
private val WEEKDAY = DateTimeFormatter.ofPattern("EEE")
private val LIST_DATE = DateTimeFormatter.ofPattern("MMM d")
private val LIST_DATE_YEAR = DateTimeFormatter.ofPattern("MMM d, yyyy")
private val DUE = DateTimeFormatter.ofPattern("EEE d MMM HH:mm")

private val zone: ZoneId = ZoneId.systemDefault()

/** actual for the common expect — java.time is safe on both JVM targets (minSdk 26).
 * The core's RPC timestamps are unix SECONDS, not millis. */
actual fun formatTimestamp(epochSeconds: Long): String =
    TIME.withZone(zone).format(Instant.ofEpochSecond(epochSeconds))

/** actual — day-separator header, local date of the message timestamp. */
actual fun formatDateHeader(epochSeconds: Long): String =
    DAY.withZone(zone).format(Instant.ofEpochSecond(epochSeconds))

/** actual — contact last seen, relative. 0 or less = "Never". */
actual fun relativeLastSeen(epochSeconds: Long): String {
    if (epochSeconds <= 0L) return "Never"
    val t = Instant.ofEpochSecond(epochSeconds).atZone(zone)
    val mins = java.time.Duration.between(t, java.time.ZonedDateTime.now()).toMinutes()
    return when {
        mins < 1 -> "just now"
        mins < 60 -> "$mins min ago"
        mins < 1440 -> "${mins / 60} h ago"
        mins < 43200 -> "${mins / 1440} day${if (mins / 1440 > 1) "s" else ""} ago"
        else -> t.format(java.time.format.DateTimeFormatter.ofPattern("d MMM yyyy"))
    }
}

/** actual — chat-list stamp (web formatListTime). */
actual fun formatListTime(epochSeconds: Long): String {
    val t = Instant.ofEpochSecond(epochSeconds).atZone(zone)
    val today = java.time.LocalDate.now(zone)
    val days = java.time.temporal.ChronoUnit.DAYS.between(t.toLocalDate(), today)
    return when (days) {
        0L -> TIME.format(t)
        1L -> "Yesterday"
        in 2..6 -> WEEKDAY.format(t)
        else ->
            if (t.year == today.year) LIST_DATE.format(t) else LIST_DATE_YEAR.format(t)
    }
}

/** actual — relative time for the calls view (web timeAgo, en branch). */
actual fun timeAgo(epochSeconds: Long): String {
    if (epochSeconds <= 0L) return ""
    val secs = java.time.Duration.between(Instant.ofEpochSecond(epochSeconds), Instant.now()).seconds
    if (secs < 60) return "just now"
    val min = secs / 60
    if (min < 60) return "$min minute${if (min == 1L) "" else "s"} ago"
    val hrs = min / 60
    if (hrs < 24) return "$hrs hour${if (hrs == 1L) "" else "s"} ago"
    val days = hrs / 24
    return "$days day${if (days == 1L) "" else "s"} ago"
}

/** actual — wall clock (JVM targets only; both Android and desktop are JVM). */
actual fun wallClockSeconds(): Long = System.currentTimeMillis() / 1000

actual fun wallClockMillis(): Long = System.currentTimeMillis()

actual fun civilAt(epochMs: Long): CivilTime {
    val z = Instant.ofEpochMilli(epochMs).atZone(ZoneId.systemDefault())
    return CivilTime(z.year, z.monthValue, z.dayOfMonth, z.hour, z.minute, z.second, z.dayOfWeek.value % 7)
}

actual fun epochAtCivil(year: Int, month: Int, day: Int, hour: Int, minute: Int, second: Int): Long? = try {
    LocalDateTime.of(year, month, day, hour, minute, second).atZone(ZoneId.systemDefault()).toInstant().toEpochMilli()
} catch (_: DateTimeException) {
    null
}

actual fun localZoneName(): String = ZoneId.systemDefault().id

actual fun formatDue(epochMs: Long): String =
    DUE.withZone(ZoneId.systemDefault()).format(Instant.ofEpochMilli(epochMs))

/** actual — HTTPS probe (web probe_relay, lib.rs:714: GET https://host/, 6 s). */
actual suspend fun probeRelayReachable(domain: String): Boolean =
    kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
        try {
            val host = domain.trim().lowercase()
            if (host.isEmpty() || !host.contains(".")) return@withContext false
            val conn = java.net.URL("https://$host/").openConnection()
                as javax.net.ssl.HttpsURLConnection // android.jar has no java.net.HttpsURLConnection
            conn.connectTimeout = 6000
            conn.readTimeout = 6000
            conn.requestMethod = "GET"
            conn.instanceFollowRedirects = false
            try {
                conn.responseCode > 0 // any HTTP response = reachable
            } finally {
                conn.disconnect()
            }
        } catch (t: Throwable) {
            false
        }
    }
