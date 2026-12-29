package org.velta.kmp

import org.velta.kmp.ui.WebxdcArchive
import java.io.ByteArrayOutputStream
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/** #1012: KMP webxdc archive entry reads without get_webxdc_blob. */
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
        // A literal "../" entry is only returned for that exact request; nothing is extracted to disk.
        assertContentEquals("b".toByteArray(), found(WebxdcArchive.readEntry(archive, "../escape.txt")))
        assertEquals("/index.html", WebxdcArchive.normalize("//index.html"))
    }

    @Test
    fun nonZipBytesAreUnsupported() {
        assertTrue(WebxdcArchive.readEntry("not a zip".toByteArray(), "index.html") is WebxdcArchive.Entry.Unsupported)
        assertTrue(WebxdcArchive.readEntry(ByteArray(0), "index.html") is WebxdcArchive.Entry.Unsupported)
    }
}
