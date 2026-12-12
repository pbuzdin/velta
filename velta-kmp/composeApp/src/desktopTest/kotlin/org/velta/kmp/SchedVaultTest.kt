package org.velta.kmp

import org.velta.kmp.core.CorePlatform
import org.velta.kmp.core.RpcTransport
import org.velta.kmp.core.StoreSeal
import org.velta.kmp.ui.SCHED_KEY
import org.velta.kmp.ui.SCHED_NEXT_KEY
import org.velta.kmp.ui.SchedOp
import org.velta.kmp.ui.SchedResult
import org.velta.kmp.ui.SchedVault
import org.velta.kmp.ui.ScheduledBook
import org.velta.kmp.ui.decodeDoc
import org.velta.kmp.ui.schedNextFromPrefs
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

private class FakePlatform(var dek: String?, private val sealing: Boolean = true) : CorePlatform {
    val prefs = mutableMapOf<String, String>()
    var writes = 0
    override fun accountsDir() = "."
    override fun spawnRpcServer(accountsDir: String): RpcTransport? = null
    override fun pref(key: String) = prefs[key]
    override fun setPref(key: String, value: String?) {
        if (value == null) prefs.remove(key) else prefs[key] = value
    }
    override fun setPrefs(updates: Map<String, String?>): Boolean {
        writes++
        for ((key, value) in updates) setPref(key, value)
        return true
    }
    override fun storeSealing() = sealing
    override fun sealStore(plain: String) = dek?.let { StoreSeal.seal(it, plain) }
    override fun openStore(sealed: String) = dek?.let { StoreSeal.open(it, sealed) }
}

/** SchedVault / ScheduledBook: sealed queue, plain next-wake pref, one-time migration (#809). */
class SchedVaultTest {
    private val dek = "00112233445566778899aabbccddeeff".repeat(2)
    private val legacy = """{"version":1,"items":[{"id":"a","accountId":1,"chatId":2,"text":"private note","quoteId":null,""" +
        """"dueAt":5000,"status":"pending","attempts":0,"createdAt":1}]}"""

    private fun book(p: FakePlatform, now: Long = 1_000): ScheduledBook {
        val vault = SchedVault(p) { now }
        return ScheduledBook(load = vault::load, save = vault::save, clock = { now }, ids = { "n" })
    }

    @Test
    fun aPlainQueueIsSealedOnceAndThePlainCopyIsReplaced() {
        val p = FakePlatform(dek)
        p.prefs[SCHED_KEY] = legacy
        val b = book(p)
        assertFalse(b.locked)
        assertEquals(1, b.doc.items.size)
        assertEquals("private note", b.doc.items.single().text)
        val stored = assertNotNull(p.prefs[SCHED_KEY])
        assertTrue(stored.startsWith("vls1:"))
        assertTrue("private note" !in stored)
        assertEquals("5000", p.prefs[SCHED_NEXT_KEY])
        // A second start reads the sealed copy and changes nothing.
        val again = book(p)
        assertEquals(b.doc, again.doc)
        assertEquals(stored, p.prefs[SCHED_KEY])
    }

    @Test
    fun withoutAKeyNothingIsReadOrWrittenAndOpsAreRefused() {
        val p = FakePlatform(null)
        p.prefs[SCHED_KEY] = legacy
        val b = book(p)
        assertTrue(b.locked)
        assertTrue(b.doc.items.isEmpty())
        assertIs<SchedResult.Rejected>(b.op(SchedOp.Add(1, 2, "new", null, 9_000)))
        assertEquals(legacy, p.prefs[SCHED_KEY])
        // The key comes back (unlock): the queue opens and is sealed.
        p.dek = dek
        assertTrue(b.refresh())
        assertEquals("private note", b.doc.items.single().text)
        assertTrue(p.prefs.getValue(SCHED_KEY).startsWith("vls1:"))
    }

    @Test
    fun aSealedQueueStaysClosedWithTheWrongKeyAndIsNeverOverwritten() {
        val p = FakePlatform(dek)
        val b = book(p)
        assertIs<SchedResult.Added>(b.op(SchedOp.Add(1, 2, "hello", null, 7_000)))
        val sealed = p.prefs.getValue(SCHED_KEY)
        assertEquals("7000", p.prefs[SCHED_NEXT_KEY])
        assertTrue("hello" !in sealed)
        p.dek = "ff".repeat(32)
        val locked = book(p)
        assertTrue(locked.locked)
        assertIs<SchedResult.Rejected>(locked.op(SchedOp.Remove("n")))
        assertEquals(sealed, p.prefs[SCHED_KEY])
        // The alarm still has its time from the plain pref.
        assertEquals(7_000L, schedNextFromPrefs(p.prefs[SCHED_NEXT_KEY], p.prefs[SCHED_KEY], 0))
    }

    @Test
    fun lockDropsTheOpenedQueueFromMemory() {
        val p = FakePlatform(dek)
        val b = book(p)
        b.op(SchedOp.Add(1, 2, "hello", null, 7_000))
        b.lock()
        assertTrue(b.doc.items.isEmpty())
        assertTrue(b.locked)
        assertTrue(b.refresh())
        assertEquals(1, b.doc.items.size)
    }

    @Test
    fun aSaveWritesTheQueueAndTheWakeTimeInOneCommit() {
        val p = FakePlatform(dek)
        val b = book(p)
        p.writes = 0
        assertIs<SchedResult.Added>(b.op(SchedOp.Add(1, 2, "hello", null, 7_000)))
        assertEquals(1, p.writes)
        assertTrue(p.prefs.getValue(SCHED_KEY).startsWith("vls1:"))
        assertEquals("7000", p.prefs[SCHED_NEXT_KEY])
        assertIs<SchedResult.Ok>(b.op(SchedOp.Remove("n")))
        assertEquals(2, p.writes)
        assertNull(p.prefs[SCHED_KEY])
        assertNull(p.prefs[SCHED_NEXT_KEY])
    }

    @Test
    fun openingASealedQueueRestoresAMissingWakeTime() {
        val p = FakePlatform(dek)
        val b = book(p)
        assertIs<SchedResult.Added>(b.op(SchedOp.Add(1, 2, "hello", null, 7_000)))
        val sealed = p.prefs.getValue(SCHED_KEY)
        p.prefs.remove(SCHED_NEXT_KEY)
        val again = book(p)
        assertFalse(again.locked)
        assertEquals("hello", again.doc.items.single().text)
        assertEquals(sealed, p.prefs[SCHED_KEY])
        assertEquals("7000", p.prefs[SCHED_NEXT_KEY])
    }

    @Test
    fun anEmptyQueueLeavesNoPrefsBehind() {
        val p = FakePlatform(dek)
        val b = book(p)
        b.op(SchedOp.Add(1, 2, "hello", null, 7_000))
        b.op(SchedOp.Remove("n"))
        assertNull(p.prefs[SCHED_KEY])
        assertNull(p.prefs[SCHED_NEXT_KEY])
    }

    @Test
    fun aPlatformWithoutAKeyKeepsThePlainQueue() {
        val p = FakePlatform(null, sealing = false)
        val b = book(p)
        assertFalse(b.locked)
        b.op(SchedOp.Add(1, 2, "desk", null, 7_000))
        assertEquals("desk", decodeDoc(p.prefs[SCHED_KEY]).items.single().text)
    }

    @Test
    fun nextWakeFromPrefsCoversAQueueSealedLater() {
        // Upgrade: plaintext queue, no next pref yet.
        assertEquals(5_000L, schedNextFromPrefs(null, legacy, 0))
        // Sealed queue and no next pref: nothing to arm.
        assertNull(schedNextFromPrefs(null, "vls1:AAAA", 0))
        assertNull(schedNextFromPrefs(null, null, 0))
        assertEquals(42L, schedNextFromPrefs("42", "vls1:AAAA", 0))
    }
}
