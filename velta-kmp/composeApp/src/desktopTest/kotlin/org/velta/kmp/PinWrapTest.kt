package org.velta.kmp

import org.velta.kmp.core.PinUnlock
import org.velta.kmp.core.PinWrap
import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertTrue

/** Tauri `pin_wrap_roundtrip_and_backoff` + corrupt stays corrupt + the
 *  side-file hardening (atomic attempts/wait, enforced backoff). */
class PinWrapTest {
    private val key = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff"
    private val other = "ff112233445566778899aabbccddeeff00112233445566778899aabbccddee00"

    private fun tempDir(): File =
        File(System.getProperty("java.io.tmpdir"), "velta-pin-wrap-test-" + System.nanoTime()).apply { mkdirs() }

    @Test
    fun roundtripBackoffAndCorruptMatchTheDesktopWrap() {
        val dir = tempDir()
        val wrap = File(dir, "dbkey.pin.wrap")
        try {
            assertEquals("pin too short", PinWrap.write(wrap, "12345", key))
            assertEquals("bad dek", PinWrap.write(wrap, "123456", "abcd"))
            assertEquals(null, PinWrap.write(wrap, "123456", key))
            assertEquals(86, wrap.length())

            assertEquals(key, assertIs<PinUnlock.Dek>(PinWrap.open(wrap, "123456")).hex)
            assertIs<PinUnlock.Wrong>(PinWrap.open(wrap, other))
            PinWrap.clockSkewMs += 60_000
            val second = assertIs<PinUnlock.Wrong>(PinWrap.open(wrap, "000000"))
            assertEquals(2L, second.delaySecs)
            PinWrap.clockSkewMs += 60_000
            val third = assertIs<PinUnlock.Wrong>(PinWrap.open(wrap, "000000"))
            assertEquals(4L, third.delaySecs)
            PinWrap.clockSkewMs += 60_000
            assertEquals(key, assertIs<PinUnlock.Dek>(PinWrap.open(wrap, "123456")).hex)
            val reset = assertIs<PinUnlock.Wrong>(PinWrap.open(wrap, "000000"))
            assertEquals(1L, reset.delaySecs)
            assertEquals(30L, PinWrap.backoffSecs(10))
            assertEquals(0L, PinWrap.backoffSecs(0))

            val flipped = wrap.readBytes().also { it[0] = 'X'.code.toByte() }
            wrap.writeBytes(flipped)
            assertIs<PinUnlock.Corrupt>(PinWrap.open(wrap, "123456"))
            assertTrue(flipped.contentEquals(wrap.readBytes()))

            val tiny = File(dir, "tiny")
            tiny.writeBytes("tiny".toByteArray())
            assertIs<PinUnlock.Corrupt>(PinWrap.open(tiny, "123456"))
            assertEquals(4, tiny.length())
        } finally {
            PinWrap.clockSkewMs = 0
            dir.deleteRecursively()
        }
    }

    /// A wrong attempt must never rewrite the file that holds the only key
    /// wrap: a crash mid-write would leave the profile keyless. The counter
    /// lives in a side file instead.
    @Test
    fun wrongAttemptNeverRewritesTheWrap() {
        val dir = tempDir()
        val wrap = File(dir, "dbkey.pin.wrap")
        try {
            assertEquals(null, PinWrap.write(wrap, "123456", key))
            val before = wrap.readBytes()
            assertIs<PinUnlock.Wrong>(PinWrap.open(wrap, "000000"))
            PinWrap.clockSkewMs += 60_000
            assertIs<PinUnlock.Wrong>(PinWrap.open(wrap, "000000"))
            PinWrap.clockSkewMs += 60_000
            assertTrue(
                before.contentEquals(wrap.readBytes()),
                "wrap bytes changed on a wrong attempt",
            )
            assertEquals(key, assertIs<PinUnlock.Dek>(PinWrap.open(wrap, "123456")).hex)
            assertTrue(
                before.contentEquals(wrap.readBytes()),
                "wrap bytes changed on a right attempt",
            )
        } finally {
            PinWrap.clockSkewMs = 0
            dir.deleteRecursively()
        }
    }

    /// The wait deadline is a persisted side file: an attempt inside the
    /// window is refused (even the correct PIN, no derivation), it survives
    /// a clock reset (fresh process), and it expires with the clock.
    @Test
    fun waitWindowIsEnforcedAndSurvivesAReopen() {
        val dir = tempDir()
        val wrap = File(dir, "dbkey.pin.wrap")
        try {
            assertEquals(null, PinWrap.write(wrap, "123456", key))
            val first = assertIs<PinUnlock.Wrong>(PinWrap.open(wrap, "000000"))
            assertEquals(1L, first.delaySecs)
            val wait = File(dir, "dbkey.pin.wrap.wait")
            assertTrue(wait.isFile, "deadline persisted")

            // Immediately again: refused with the remaining wait — the
            // correct PIN is refused too.
            assertIs<PinUnlock.Wrong>(PinWrap.open(wrap, "123456"))

            // The deadline is a file: a fresh process (skew reset) reads it too.
            val skew = PinWrap.clockSkewMs
            PinWrap.clockSkewMs = 0
            assertIs<PinUnlock.Wrong>(PinWrap.open(wrap, "123456"))

            // Past the deadline the right PIN opens and clears the wait.
            PinWrap.clockSkewMs = skew + 60_000
            assertEquals(key, assertIs<PinUnlock.Dek>(PinWrap.open(wrap, "123456")).hex)
            assertFalse(wait.exists())
        } finally {
            PinWrap.clockSkewMs = 0
            dir.deleteRecursively()
        }
    }

    /// A torn/garbage counter side file costs at most the counter, never
    /// the key.
    @Test
    fun tornCounterSideFileCostsOnlyTheCounter() {
        val dir = tempDir()
        val wrap = File(dir, "dbkey.pin.wrap")
        try {
            assertEquals(null, PinWrap.write(wrap, "123456", key))
            assertIs<PinUnlock.Wrong>(PinWrap.open(wrap, "000000"))
            PinWrap.clockSkewMs += 60_000
            File(dir, "dbkey.pin.wrap.attempts").writeBytes(byteArrayOf(0x01)) // torn
            assertEquals(key, assertIs<PinUnlock.Dek>(PinWrap.open(wrap, "123456")).hex)
            PinWrap.clockSkewMs += 60_000
            val after = assertIs<PinUnlock.Wrong>(PinWrap.open(wrap, "000000"))
            assertEquals(1L, after.delaySecs, "success reset the counter despite the torn file")
        } finally {
            PinWrap.clockSkewMs = 0
            dir.deleteRecursively()
        }
    }

    /// A legacy wrap with a non-zero in-header counter keeps backing off,
    /// and re-wrapping (PIN change) starts from zero and clears the side
    /// files.
    @Test
    fun legacyHeaderCounterIsHonouredAndRewrapResets() {
        val dir = tempDir()
        val wrap = File(dir, "dbkey.pin.wrap")
        try {
            assertEquals(null, PinWrap.write(wrap, "123456", key))
            val b = wrap.readBytes()
            b[6] = 3 // little-endian counter = 3, like pre-side-file wraps
            wrap.writeBytes(b)
            val w = assertIs<PinUnlock.Wrong>(PinWrap.open(wrap, "000000"))
            assertEquals(8L, w.delaySecs, "attempts 4 → 1 shl 3")
            PinWrap.clockSkewMs += 60_000
            assertEquals(null, PinWrap.write(wrap, "654321", key))
            assertFalse(File(dir, "dbkey.pin.wrap.attempts").exists())
            assertFalse(File(dir, "dbkey.pin.wrap.wait").exists())
            val r = assertIs<PinUnlock.Wrong>(PinWrap.open(wrap, "000000"))
            assertEquals(1L, r.delaySecs)
        } finally {
            PinWrap.clockSkewMs = 0
            dir.deleteRecursively()
        }
    }

    /// PinWrap.remove (PIN removal, failed verify) drops the wrap AND its
    /// side files, so no stale counter or wait can poison a future wrap.
    @Test
    fun removeDeletesWrapAndSideFiles() {
        val dir = tempDir()
        val wrap = File(dir, "dbkey.pin.wrap")
        try {
            assertEquals(null, PinWrap.write(wrap, "123456", key))
            assertIs<PinUnlock.Wrong>(PinWrap.open(wrap, "000000"))
            assertTrue(File(dir, "dbkey.pin.wrap.attempts").isFile)
            assertTrue(File(dir, "dbkey.pin.wrap.wait").isFile)
            PinWrap.remove(wrap)
            assertFalse(wrap.exists())
            assertFalse(File(dir, "dbkey.pin.wrap.attempts").exists())
            assertFalse(File(dir, "dbkey.pin.wrap.wait").exists())
        } finally {
            PinWrap.clockSkewMs = 0
            dir.deleteRecursively()
        }
    }

    /** A write that does not land must fail the caller and leave the old
     *  wrap (the only copy of the key) as it was. */
    @Test
    fun failedWriteReportsAnErrorAndKeepsTheOldWrap() {
        val dir = tempDir()
        val wrap = File(dir, "dbkey.pin.wrap")
        try {
            assertEquals(null, PinWrap.write(wrap, "111111", key))
            val before = wrap.readBytes()
            // A directory where the temp file belongs makes the write throw.
            File(dir, "dbkey.pin.wrap.tmp").mkdirs()
            assertEquals("wrap write failed", PinWrap.write(wrap, "222222", key))
            assertTrue(before.contentEquals(wrap.readBytes()), "old wrap untouched")
            assertEquals(key, assertIs<PinUnlock.Dek>(PinWrap.open(wrap, "111111")).hex)
        } finally {
            dir.deleteRecursively()
        }
    }
}
