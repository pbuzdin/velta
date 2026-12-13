package org.velta.kmp

import java.time.Instant
import java.time.ZoneOffset
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import org.velta.kmp.core.CorePlatform
import org.velta.kmp.ui.AppModel
import org.velta.kmp.ui.CivilTime
import org.velta.kmp.ui.SCHED_INTERRUPT
import org.velta.kmp.ui.SCHED_KEY
import org.velta.kmp.ui.SCHED_RETRIES_KEY
import org.velta.kmp.ui.SchedOp
import org.velta.kmp.ui.SchedResult
import org.velta.kmp.ui.scheduledBookOf
import org.velta.kmp.ui.STALE_SENDING_MS
import org.velta.kmp.ui.addDays
import org.velta.kmp.ui.applyOp
import org.velta.kmp.ui.backoffMs
import org.velta.kmp.ui.decodeDoc
import org.velta.kmp.ui.dueItems
import org.velta.kmp.ui.encodeDoc
import org.velta.kmp.ui.fromLocalInput
import org.velta.kmp.ui.isUncertainError
import org.velta.kmp.ui.nextWake
import org.velta.kmp.ui.presetTime
import org.velta.kmp.ui.schedAlarmAfterPass
import org.velta.kmp.ui.schedAlarmAfterPassFor
import org.velta.kmp.ui.schedAlarmAt
import org.velta.kmp.ui.schedAlarmFor
import org.velta.kmp.ui.schedRetries
import org.velta.kmp.ui.schedRetriesAfter
import org.velta.kmp.ui.schedRetryDelayMs
import org.velta.kmp.ui.toLocalInput
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** app/js/scheduled.js ops, presets and the no-double-send claim. */
class ScheduledRulesTest {
    @Test
    fun claimIsOnceUncertainIsNeverRetriedAndStaleSendBecomesUncertain() {
        val now = 1_000_000L
        val (doc, added) = applyOp(org.velta.kmp.ui.SchedDoc(), SchedOp.Add(1, 2, " hi ", 9, now + 5), now) { "a" }
        assertEquals("a", (added as SchedResult.Added).id)
        assertEquals(9L, doc.items.single().quoteId)

        val (claimed, won) = applyOp(doc, SchedOp.Claim("a"), now + 5)
        assertIs<SchedResult.Ok>(won)
        val (_, lost) = applyOp(claimed, SchedOp.Claim("a"), now + 6)
        assertIs<SchedResult.Rejected>(lost)
        val (_, edited) = applyOp(claimed, SchedOp.Update("a", text = "nope"), now + 6)
        assertIs<SchedResult.Rejected>(edited)

        val (failed, _) = applyOp(claimed, SchedOp.Fail("a", "timed out", uncertain = true), now + 7)
        assertTrue(failed.items.single().uncertain)
        assertTrue(dueItems(failed, now + 9_999, wake = true).isEmpty())
        assertNull(nextWake(failed))

        val (certain, _) = applyOp(claimed, SchedOp.Fail("a", "relay down", uncertain = false), now + 7)
        assertEquals(now + 7 + backoffMs(1), certain.items.single().retryAt)
        assertTrue(dueItems(certain, now + 7, wake = false).isEmpty())
        assertEquals(1, dueItems(certain, now + 7, wake = true).size)
        assertEquals(backoffMs(1), 60_000L)
        assertEquals(backoffMs(4), 60 * 60_000L)

        val staleAt = now + 5 + STALE_SENDING_MS
        val (recovered, n) = applyOp(claimed, SchedOp.Recover, staleAt)
        assertEquals(1, (n as SchedResult.Recovered).n)
        assertEquals(SCHED_INTERRUPT, recovered.items.single().error)
        assertTrue(dueItems(recovered, staleAt + 1, wake = true).isEmpty())

        val (clean, zero) = applyOp(doc, SchedOp.Recover, now)
        assertEquals(0, (zero as SchedResult.Recovered).n)
        assertEquals(doc, clean)

        assertTrue(isUncertainError("connection dropped"))
        assertTrue(!isUncertainError("relay down"))
        val (_, blank) = applyOp(org.velta.kmp.ui.SchedDoc(), SchedOp.Add(1, 2, "  ", null, now + 1), now)
        assertIs<SchedResult.Rejected>(blank)
    }

    @Test
    fun bookRoundTripsAndASecondClaimLoses() {
        val store = mutableMapOf<String, String>()
        var now = 5_000L
        val book = scheduledBookOf(
            read = { store[SCHED_KEY] },
            write = { store[SCHED_KEY] = it },
            clock = { now },
            ids = { "a" },
        )
        assertIs<SchedResult.Added>(book.op(SchedOp.Add(3, 4, "later", null, now + 10)))
        val again = decodeDoc(store[SCHED_KEY])
        assertEquals(book.doc, again)
        assertEquals(again, decodeDoc(encodeDoc(again)))
        now = 5_010L
        assertIs<SchedResult.Ok>(book.op(SchedOp.Claim("a")))
        assertIs<SchedResult.Rejected>(book.op(SchedOp.Claim("a")))
        assertIs<SchedResult.Ok>(book.op(SchedOp.Done("a")))
        assertTrue(book.doc.items.isEmpty())
    }

    @Test
    fun alarmWaitsWhenLockedOrUnsentAndCancelsWhenOff() {
        val now = 1_000_000L
        val (doc, _) = applyOp(org.velta.kmp.ui.SchedDoc(), SchedOp.Add(1, 2, "hi", null, now + 5_000), now) { "a" }
        assertNull(schedAlarmAt(doc, enabled = false, locked = false, now = now))
        assertEquals(now + 5_000, schedAlarmAt(doc, enabled = true, locked = false, now = now))
        assertEquals(now + 5_000, schedAlarmAt(doc, enabled = true, locked = true, now = now))
        val due = doc.copy(items = listOf(doc.items.single().copy(dueAt = now - 10)))
        assertEquals(now + schedRetryDelayMs(0), schedAlarmAt(due, enabled = true, locked = true, now = now))
        assertEquals(now - 10, schedAlarmAt(due, enabled = true, locked = false, now = now))
        assertEquals(
            now + schedRetryDelayMs(0),
            schedAlarmAfterPass(due, enabled = true, locked = false, now = now, sent = false),
        )
        assertEquals(now - 10, schedAlarmAfterPass(due, enabled = true, locked = false, now = now, sent = true))
        val (claimed, _) = applyOp(doc, SchedOp.Claim("a"), now)
        assertEquals(now + STALE_SENDING_MS, schedAlarmAt(claimed, enabled = true, locked = false, now = now))
    }

    @Test
    fun aWakeThatCouldNotSendBacksOffInsteadOfLoopingEveryMinute() {
        val now = 1_000_000L
        val due = now - 10
        fun afterPass(retries: Int) =
            schedAlarmAfterPassFor(due, enabled = true, locked = false, now = now, sent = false, retries = retries)
        // The first wake that could not send still waits the old minute; every next one longer.
        assertEquals(now + 60_000L, afterPass(0))
        assertEquals(now + 5 * 60_000L, afterPass(1))
        assertEquals(now + 15 * 60_000L, afterPass(2))
        assertEquals(now + 60 * 60_000L, afterPass(3))
        assertEquals(now + 60 * 60_000L, afterPass(9), "capped at an hour")
        // Behind a locked profile the same curve.
        assertEquals(now + 5 * 60_000L, schedAlarmFor(due, enabled = true, locked = true, now = now, retries = 1))
        // Not due yet: the queue's own time, however long the streak.
        assertEquals(
            now + 3_600_000L,
            schedAlarmAfterPassFor(now + 3_600_000L, enabled = true, locked = false, now = now, sent = false, retries = 5),
        )
        // Send-later off, or an empty queue: nothing at all.
        assertNull(schedAlarmAfterPassFor(due, enabled = false, locked = false, now = now, sent = false, retries = 5))
        assertNull(schedAlarmAfterPassFor(null, enabled = true, locked = false, now = now, sent = false, retries = 5))
        // A pass that ran is not a failed wake: the queue's own time stands.
        assertEquals(due, schedAlarmAfterPassFor(due, enabled = true, locked = false, now = now, sent = true, retries = 4))
        assertEquals(0, schedRetriesAfter(sent = true, retries = 4))
        assertEquals(5, schedRetriesAfter(sent = false, retries = 4))
        assertEquals(0, schedRetries(null))
        assertEquals(0, schedRetries("junk"))
        assertEquals(3, schedRetries("3"))
        assertEquals(0, schedRetries("-2"))
    }

    @Test
    fun anOpenQueueStartsTheStreakOverAndALockedOneKeepsIt() = runBlocking {
        fun prefs() = HashMap<String, String>()
        fun platform(sealed: Boolean, prefs: HashMap<String, String>) = object : CorePlatform {
            override fun accountsDir(): String = "/tmp/velta-kmp-sched-test"
            override fun spawnRpcServer(accountsDir: String): org.velta.kmp.core.RpcTransport? = null
            override fun pref(key: String): String? = prefs[key]
            override fun setPref(key: String, value: String?) {
                if (value == null) prefs.remove(key) else prefs[key] = value
            }
            // A sealed queue the platform cannot open: the profile is locked.
            override fun storeSealing(): Boolean = sealed
        }
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        try {
            val open = prefs()
            open[SCHED_RETRIES_KEY] = "3"
            AppModel(platform(sealed = false, prefs = open), scope).onSetSendLater(false)
            assertNull(open[SCHED_RETRIES_KEY], "readable queue: the next wake can try")

            val locked = prefs()
            locked[SCHED_RETRIES_KEY] = "3"
            locked[SCHED_KEY] = "vls1:sealed"
            AppModel(platform(sealed = true, prefs = locked), scope).onSetSendLater(false)
            assertEquals("3", locked[SCHED_RETRIES_KEY], "locked: the curve continues")
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun defaultSchedIdGeneratesWithoutIntOverflow() {
        val ids = (1..50).map { org.velta.kmp.ui.schedId(5_000L) }.toSet()
        assertEquals(50, ids.size)
        assertTrue(ids.all { it.matches(Regex("^s1388[0-9a-f]{6}$")) })
    }

    @Test
    fun presetsUseLocalCivilTimeAndHideTonightOnceItIsTooClose() {
        val morning = utc(2026, 6, 1, 8, 0)
        val civil = ::utcCivil
        val at: (Int, Int, Int, Int, Int) -> Long? = { y, m, d, h, min -> utc(y, m, d, h, min) }
        assertEquals(morning + 3_600_000L, presetTime("hour", morning, civil, at))
        val c = utcCivil(morning)
        val (ty, tm, td) = addDays(c.year, c.month, c.day, 1)
        assertEquals(utc(ty, tm, td, 9, 0), presetTime("tomorrow", morning, civil, at))
        val delta = ((8 - c.dow) % 7).let { if (it == 0) 7 else it }
        val (my, mm, md) = addDays(c.year, c.month, c.day, delta)
        assertEquals(utc(my, mm, md, 9, 0), presetTime("monday", morning, civil, at))
        assertEquals(utc(2026, 6, 1, 20, 0), presetTime("tonight", morning, civil, at))
        assertNull(presetTime("tonight", utc(2026, 6, 1, 19, 59) + 30_000, civil, at))
        assertNull(presetTime("tonight", utc(2026, 6, 1, 20, 0), civil, at))
        assertEquals("2026-06-01T08:00", toLocalInput(morning, civil))
        assertEquals(morning, fromLocalInput("2026-06-01T08:00") { y, m, d, h, min, _ -> utc(y, m, d, h, min) })
        assertNull(fromLocalInput("2026-02-31T09:00") { _, _, _, _, _, _ -> null })
        assertNull(fromLocalInput("nope") { _, _, _, _, _, _ -> 1L })
    }

    private fun utc(y: Int, m: Int, d: Int, h: Int, min: Int): Long =
        java.time.LocalDateTime.of(y, m, d, h, min).toInstant(ZoneOffset.UTC).toEpochMilli()

    private fun utcCivil(ms: Long): CivilTime {
        val z = Instant.ofEpochMilli(ms).atZone(ZoneOffset.UTC)
        return CivilTime(z.year, z.monthValue, z.dayOfMonth, z.hour, z.minute, z.second, z.dayOfWeek.value % 7)
    }
}
