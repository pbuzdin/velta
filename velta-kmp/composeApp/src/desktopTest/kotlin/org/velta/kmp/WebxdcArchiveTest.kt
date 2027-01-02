package org.velta.kmp

import org.velta.kmp.ui.WebxdcArchive
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.util.zip.ZipEntry
import java.util.zip.ZipInputStream
import java.util.zip.ZipOutputStream
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** #1012 / #audit: KMP webxdc archive central-index reads without ZipInputStream rescan. */
class WebxdcArchiveTest {
    private fun zip(entries: List<Triple<String, ByteArray, Boolean>>): ByteArray {
        val bos = ByteArrayOutputStream()
        ZipOutputStream(bos).use { z ->
            for ((name, data, deflate) in entries) {
                val e = ZipEntry(name)
                if (!deflate) {
                    e.method = ZipEntry.STORED
                    e.size = data.size.toLong()
                    e.crc = java.util.zip.CRC32().apply { update(data) }.value
                }
                z.putNextEntry(e)
                z.write(data)
                z.closeEntry()
            }
        }
        return bos.toByteArray()
    }

    private fun found(e: WebxdcArchive.Entry): ByteArray {
        assertTrue(e is WebxdcArchive.Entry.Found, "expected Found, got $e")
        return (e as WebxdcArchive.Entry.Found).bytes
    }

    private fun centralStart(a: ByteArray): Int {
        // ZipOutputStream writes EOCD with no comment -> last 22 bytes.
        assertEquals(0x06054b50L, u32(a, a.size - 22))
        return u32(a, a.size - 22 + 16).toInt()
    }

    private fun centralEntry(a: ByteArray, n: Int): Int {
        var p = centralStart(a)
        repeat(n) {
            val nameLen = u16(a, p + 28)
            val extraLen = u16(a, p + 30)
            val commentLen = u16(a, p + 32)
            p += 46 + nameLen + extraLen + commentLen
        }
        assertEquals(0x02014b50L, u32(a, p))
        return p
    }

    private fun u16(a: ByteArray, off: Int): Int =
        (a[off].toInt() and 0xff) or ((a[off + 1].toInt() and 0xff) shl 8)

    private fun u32(a: ByteArray, off: Int): Long =
        (a[off].toLong() and 0xffL) or ((a[off + 1].toLong() and 0xffL) shl 8) or
            ((a[off + 2].toLong() and 0xffL) shl 16) or ((a[off + 3].toLong() and 0xffL) shl 24)

    private fun putU16(a: ByteArray, off: Int, v: Int) {
        a[off] = (v and 0xff).toByte()
        a[off + 1] = ((v ushr 8) and 0xff).toByte()
    }

    private fun putU32(a: ByteArray, off: Int, v: Long) {
        a[off] = (v and 0xff).toByte()
        a[off + 1] = ((v ushr 8) and 0xff).toByte()
        a[off + 2] = ((v ushr 16) and 0xff).toByte()
        a[off + 3] = ((v ushr 24) and 0xff).toByte()
    }

    @Test
    fun readsStoredAndDeflatedEntries() {
        val big = ByteArray(100_000) { 'x'.code.toByte() }
        val archive = zip(listOf(
            Triple("index.html", "<html>hi</html>".toByteArray(), false),
            Triple("assets/app.js", big, true),
        ))
        assertContentEquals("<html>hi</html>".toByteArray(), found(WebxdcArchive.readEntry(archive, "index.html")))
        assertContentEquals(big, found(WebxdcArchive.readEntry(archive, "assets/app.js")))
    }

    @Test
    fun namesMatchExactlyExceptOneLeadingSlash() {
        val archive = zip(listOf(
            Triple("index.html", "a".toByteArray(), true),
            Triple("../escape.txt", "b".toByteArray(), true),
        ))
        assertContentEquals("a".toByteArray(), found(WebxdcArchive.readEntry(archive, "/index.html")))
        assertTrue(WebxdcArchive.readEntry(archive, "./index.html") is WebxdcArchive.Entry.Missing)
        assertTrue(WebxdcArchive.readEntry(archive, "assets/../index.html") is WebxdcArchive.Entry.Missing)
        assertTrue(WebxdcArchive.readEntry(archive, "missing.css") is WebxdcArchive.Entry.Missing)
        assertContentEquals("b".toByteArray(), found(WebxdcArchive.readEntry(archive, "../escape.txt")))
        assertEquals("/index.html", WebxdcArchive.normalize("//index.html"))
    }

    @Test
    fun nonZipBytesAreUnsupported() {
        assertTrue(WebxdcArchive.readEntry("not a zip".toByteArray(), "index.html") is WebxdcArchive.Entry.Unsupported)
        assertTrue(WebxdcArchive.readEntry(ByteArray(0), "index.html") is WebxdcArchive.Entry.Unsupported)
    }

    @Test
    fun corruptPkLocalHeaderWithoutEocdIsUnsupportedNot404() {
        // Old looksLikeZip only checked 'P','K' -> ZipInputStream failed/stopped and returned Missing (404).
        val broken = ByteArray(128)
        broken[0] = 'P'.code.toByte()
        broken[1] = 'K'.code.toByte()
        broken[2] = 3
        broken[3] = 4
        assertNull(WebxdcArchive.index(broken))
        assertTrue(WebxdcArchive.readEntry(broken, "index.html") is WebxdcArchive.Entry.Unsupported, "broken PK archive must fall back to core, not 404")
    }

    @Test
    fun indexUsesCentralDirectoryWithoutScanningOrInflatingPrefixEntries() {
        val firstPayload = ByteArray(256 * 1024) { (it * 31 % 127).toByte() }
        val lastPayload = "console.log('tail-asset-ok')".toByteArray()
        val archive = zip(listOf(
            Triple("assets/first.bin", firstPayload, true),
            Triple("assets/last.js", lastPayload, true),
        ))
        // Corrupt ONLY the first entry's local file header signature at byte 0.
        // A ZipInputStream scan from byte 0 cannot read past it; central directory is intact.
        val corrupt = archive.copyOf()
        for (i in 0 until 4) corrupt[i] = 'Z'.code.toByte()
        val streamEntries = runCatching {
            ZipInputStream(ByteArrayInputStream(corrupt)).use { zin ->
                var count = 0
                while (zin.nextEntry != null) count++
                count
            }
        }.getOrDefault(-1)
        assertTrue(streamEntries == 0 || streamEntries == -1, "ZipInputStream sanity: byte-0 scan broken by corrupt first local header")

        val idx = assertNotNull(WebxdcArchive.index(corrupt))
        assertEquals(2, idx.entryCount())
        repeat(100) {
            assertContentEquals(lastPayload, found(idx.readEntry("assets/last.js")))
        }
        // Corrupt local header only affects that entry; requested entry falls back, absent name is Missing.
        assertTrue(idx.readEntry("assets/first.bin") is WebxdcArchive.Entry.Unsupported)
        assertTrue(idx.readEntry("assets/nope.js") is WebxdcArchive.Entry.Missing)
    }

    @Test
    fun entryCapIs32MiBAndOversizeIsRejectedBeforeAllocation() {
        assertEquals(32 * 1024 * 1024, WebxdcArchive.MAX_ENTRY_BYTES)
        // Incompressible-ish header lie: tiny deflate body, central usize patched above 32 MiB.
        val small = zip(listOf(Triple("a.bin", ByteArray(1024), true)))
        val lie = small.copyOf()
        val cen = centralEntry(lie, 0)
        putU32(lie, cen + 24, WebxdcArchive.MAX_ENTRY_BYTES.toLong() + 1)
        assertTrue(WebxdcArchive.index(lie)!!.readEntry("a.bin") is WebxdcArchive.Entry.Unsupported)

        // Real >32 MiB compressible payload (compresses to ~32 KiB, fails cap without big allocation).
        val bigZeros = ByteArray(WebxdcArchive.MAX_ENTRY_BYTES + 1024)
        val realBig = zip(listOf(Triple("huge.txt", bigZeros, true)))
        assertTrue(WebxdcArchive.readEntry(realBig, "huge.txt") is WebxdcArchive.Entry.Unsupported)
    }

    @Test
    fun crcMethodAndEncryptionMismatchReturnUnsupportedFallback() {
        val base = zip(listOf(Triple("a.txt", "hello".toByteArray(), false)))

        val badCrc = base.copyOf()
        putU32(badCrc, centralEntry(badCrc, 0) + 16, u32(badCrc, centralEntry(badCrc, 0) + 16) + 1)
        assertTrue(WebxdcArchive.readEntry(badCrc, "a.txt") is WebxdcArchive.Entry.Unsupported)

        val badMethod = base.copyOf()
        putU16(badMethod, centralEntry(badMethod, 0) + 10, 99)
        assertTrue(WebxdcArchive.readEntry(badMethod, "a.txt") is WebxdcArchive.Entry.Unsupported)

        val encrypted = base.copyOf()
        val cen = centralEntry(encrypted, 0)
        putU16(encrypted, cen + 8, u16(encrypted, cen + 8) or 1)
        assertTrue(WebxdcArchive.readEntry(encrypted, "a.txt") is WebxdcArchive.Entry.Unsupported)
    }

    @Test
    fun localExtraLengthUsedForDataOffsetAndZip64SentinelFallsBack() {
        val bos = ByteArrayOutputStream()
        ZipOutputStream(bos).use { z ->
            val e = ZipEntry("extra.txt")
            e.extra = byteArrayOf(0x99.toByte(), 0x99.toByte(), 2, 0, 7, 8) // 6-byte custom extra field
            z.putNextEntry(e)
            z.write("payload".toByteArray())
            z.closeEntry()
        }
        val a = bos.toByteArray()
        assertContentEquals("payload".toByteArray(), found(WebxdcArchive.readEntry(a, "extra.txt")))

        val zip64Sentinel = a.copyOf()
        putU32(zip64Sentinel, centralEntry(zip64Sentinel, 0) + 42, 0xffffffffL)
        val idx = assertNotNull(WebxdcArchive.index(zip64Sentinel))
        assertTrue(idx.readEntry("extra.txt") is WebxdcArchive.Entry.Unsupported)
        assertTrue(idx.readEntry("absent.txt") is WebxdcArchive.Entry.Missing)
    }

    @Test
    fun firstDuplicateCentralEntryWinsLikeCoreFindZipEntry() {
        val a = zip(listOf(
            Triple("aaa.txt", "first".toByteArray(), false),
            Triple("bbb.txt", "second".toByteArray(), false),
        )).copyOf()
        val secondCen = centralEntry(a, 1)
        val firstName = "aaa.txt".toByteArray()
        firstName.copyInto(a, secondCen + 46)
        assertContentEquals("first".toByteArray(), found(WebxdcArchive.readEntry(a, "aaa.txt")))
    }
}
