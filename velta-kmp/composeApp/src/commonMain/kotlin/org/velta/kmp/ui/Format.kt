package org.velta.kmp.ui

/** Local-time HH:mm for message bubbles. The core's RPC timestamps are unix SECONDS. */
expect fun formatTimestamp(epochSeconds: Long): String

/** Day-separator header, local date of the message timestamp. */
expect fun formatDateHeader(epochSeconds: Long): String

/** "4 days ago" / "2 h ago" / "just now" for a contact last-seen. */
expect fun relativeLastSeen(epochSeconds: Long): String

/** Chat-list stamp, Delta Chat convention: today HH:MM, "Yesterday", 2–6
 * days weekday, same year "Oct 3", older with year (web formatListTime). */
expect fun formatListTime(epochSeconds: Long): String

/** "just now" / "5 minutes ago" / "2 days ago" (web timeAgo, en branch). */
expect fun timeAgo(epochSeconds: Long): String

/** Wall clock in unix seconds (call log timestamps; java.* is not commonMain). */
expect fun wallClockSeconds(): Long

/** Wall clock in unix milliseconds (scheduled send). */
expect fun wallClockMillis(): Long

/** Local civil time. [CivilTime.dow] is Sunday = 0, matching JS `Date.getDay()`. */
data class CivilTime(
    val year: Int,
    val month: Int,
    val day: Int,
    val hour: Int,
    val minute: Int,
    val second: Int,
    val dow: Int,
)

expect fun civilAt(epochMs: Long): CivilTime

/** Local civil time → epoch ms (DST gaps shift forward per java.time), or null for invalid calendar fields. */
expect fun epochAtCivil(year: Int, month: Int, day: Int, hour: Int, minute: Int, second: Int): Long?

expect fun localZoneName(): String

/** Weekday + day + month + time for a scheduled-message row. */
expect fun formatDue(epochMs: Long): String

/** Shell-side relay probe (#76): HTTPS GET https://domain/ with a 6 s
 * timeout; true = any HTTP response arrived (a bare TCP connect lies
 * behind fake-IP VPNs — web probe_relay). */
expect suspend fun probeRelayReachable(domain: String): Boolean

/** Structured relay probe (#1055): fetches /.well-known/velta-relay-health
 * first, falling back to https://domain/ on 404, non-JSON or transport error.
 * Direct-only path: scheduleRelayProbes skips it when a proxy is configured. */
expect suspend fun probeRelayHealth(domain: String): RelayProbeResult

/** Checks that open their own connection (relay probe) run only when no proxy
 * is configured; with one set they are skipped, never sent direct. */
fun directChecksAllowed(proxyUrl: String?): Boolean = proxyUrl.isNullOrBlank()
