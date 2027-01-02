package org.velta.kmp

import org.velta.kmp.ui.WebxdcArchive
import org.velta.kmp.ui.WebxdcArchiveCache
import java.io.ByteArrayOutputStream
import java.io.File
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** User issue #3: decrypted webxdc archive cache must clear on close and never retain unreferenced bytes. */
class WebxdcArchiveCacheTest {
    private val tempFiles = mutableListOf<File>()

    @AfterTest
    fun cleanup() {
        tempFiles.forEach { it.delete() }
    }

    private fun archiveBytes(): ByteArray {
        val bos = ByteArrayOutputStream()
        ZipOutputStream(bos).use { z ->
            z.putNextEntry(ZipEntry("app.js"))
            z.write("const ok = 1;".toByteArray())
            z.closeEntry()
        }
        return bos.toByteArray()
    }

    private fun tempArchiveFile(): File {
        val f = File.createTempFile("webxdc-cache-test", ".xdc")
        f.writeBytes(archiveBytes())
        tempFiles.add(f)
        return f
    }

    @Test
    fun clearDropsCachedArchiveAndIndexReference() {
        val f = tempArchiveFile()
        val index = assertNotNull(WebxdcArchive.index(f.readBytes()))
        val cache = WebxdcArchiveCache()
        cache.put(WebxdcArchiveCache.Cached(1L, 10L, f.absolutePath, f.lastModified(), f.length(), index))
        assertFalse(cache.isEmpty())
        assertNotNull(cache.peek(1L, 10L))

        cache.clear()
        assertTrue(cache.isEmpty())
        assertNull(cache.peek(1L, 10L))
        assertNull(cache.fresh(1L, 10L), "no cached entry after close/dispose clear")
    }

    @Test
    fun warmFreshHitRequiresSameAccountMsgAndUnchangedLocalFileStat() {
        val f = tempArchiveFile()
        val index = assertNotNull(WebxdcArchive.index(f.readBytes()))
        val cache = WebxdcArchiveCache()
        cache.put(WebxdcArchiveCache.Cached(1L, 10L, f.absolutePath, f.lastModified(), f.length(), index))

        assertNotNull(cache.fresh(1L, 10L), "matching account/msg and unchanged file is warm hit")
        // Wrong account/msg never returns another instance's cached archive and does not evict it.
        assertNull(cache.fresh(2L, 10L))
        assertNull(cache.fresh(1L, 11L))
        assertNotNull(cache.peek(1L, 10L))

        // Size change (replacement blob) invalidates and evicts without any RPC.
        f.writeBytes(f.readBytes() + byteArrayOf(0))
        assertNull(cache.fresh(1L, 10L))
        assertTrue(cache.isEmpty(), "stale backing blob evicted from cache")
    }

    @Test
    fun mtimeMismatchAndMissingFileAreNotWarmHits() {
        val f = tempArchiveFile()
        val index = assertNotNull(WebxdcArchive.index(f.readBytes()))
        val wrongMtime = WebxdcArchiveCache.Cached(1L, 10L, f.absolutePath, f.lastModified() - 60_000L, f.length(), index)
        assertFalse(wrongMtime.backingFileUnchanged(), "mtime mismatch detected by local stat")

        val missing = WebxdcArchiveCache.Cached(1L, 10L, File(f.parentFile, "definitely-missing-${System.nanoTime()}.xdc").absolutePath, 1L, 1L, index)
        val cache = WebxdcArchiveCache()
        cache.put(missing)
        assertNull(cache.fresh(1L, 10L))
        assertEquals(true, cache.isEmpty())
    }
}
