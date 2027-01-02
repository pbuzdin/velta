package org.velta.kmp.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.File
import java.nio.file.Files

class BlobUnsealTest {

    private fun withTempDir(block: (File) -> Unit) {
        val dir = Files.createTempDirectory("velta-blob-unseal-test").toFile()
        try {
            block(dir)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun cachedFileUnsealsOnceAndReusesCompleteCache() = withTempDir { dir ->
        val src = File(dir, "src.bin").apply { writeBytes("VLTA-ciphertext".toByteArray()) }
        val cache = File(dir, "cache")
        val plainBytes = "plain plaintext audio/video bytes".toByteArray()
        var calls = 0
        val unseal: (String, String) -> Boolean = { s, d ->
            calls++
            assertEquals(src.absolutePath, s)
            File(d).writeBytes(plainBytes)
            true
        }

        val first = BlobUnseal.cachedFile(src.absolutePath, cache, unseal)
        assertNotNull(first)
        val second = BlobUnseal.cachedFile(src.absolutePath, cache, unseal)
        assertNotNull(second)
        assertEquals(first!!.absolutePath, second!!.absolutePath)
        assertEquals(1, calls)
        assertTrue(first.readBytes().contentEquals(plainBytes))
    }

    @Test
    fun writeToStreamStreamsDirectlyWithoutIntermediateCacheAndNeverWritesSourceRaw() = withTempDir { dir ->
        val rawCipher = "VLTA-ciphertext-bytes".toByteArray()
        val src = File(dir, "sealed.bin").apply { writeBytes(rawCipher) }

        // Failed streaming returns an error (caller deletes target URI).
        val outFail = ByteArrayOutputStream()
        val err = BlobUnseal.writeToStream(src.absolutePath, outFail, { _, os ->
            os.write("PARTIAL".toByteArray())
            false
        })
        assertNotNull(err)
        assertFalse("raw source ciphertext never written to stream", outFail.toByteArray().contentEquals(rawCipher))

        // Large stream writes straight to target with zero intermediate files on disk.
        val big = ByteArray(1024 * 1024 + 37) { (it % 251).toByte() }
        val outOk = ByteArrayOutputStream()
        val errOk = BlobUnseal.writeToStream(src.absolutePath, outOk, { s, os ->
            assertEquals(src.absolutePath, s)
            var off = 0
            while (off < big.size) {
                val n = minOf(8192, big.size - off)
                os.write(big, off, n)
                off += n
            }
            true
        })
        assertNull(errOk)
        assertTrue(outOk.toByteArray().contentEquals(big))
        assertTrue("no intermediate cache file written", dir.listFiles().orEmpty().none { it.isFile && it.name != "sealed.bin" })

        // Exception from stream writer also reported as error string.
        val errEx = BlobUnseal.writeToStream(src.absolutePath, ByteArrayOutputStream(), { _, _ ->
            throw java.io.IOException("disk full")
        })
        assertEquals("disk full", errEx)
    }

    @Test
    fun cachedFileKeyTracksSourceLenAndMtimeAndHitDoesNotTouchMtime() = withTempDir { dir ->
        val src = File(dir, "src.bin").apply { writeBytes("one".toByteArray()) }
        src.setLastModified(1_000_000L)
        val cache = File(dir, "cache")
        var calls = 0
        val unseal: (String, String) -> Boolean = { s, d ->
            calls++
            File(d).writeBytes(File(s).readBytes())
            true
        }
        val f1 = BlobUnseal.cachedFile(src.absolutePath, cache, unseal)!!
        assertNotNull(f1)
        assertEquals(1, calls)
        f1.setLastModified(12345L)
        val hit = BlobUnseal.cachedFile(src.absolutePath, cache, unseal)!!
        assertEquals(f1.absolutePath, hit.absolutePath)
        assertEquals("RAM index cache hit needs no re-unseal", 1, calls)
        assertEquals("cache hit does not write mtime to disk", 12345L, hit.lastModified())

        // Source replaced (length + mtime changed) -> different key -> re-unseal.
        src.writeBytes("second version".toByteArray())
        src.setLastModified(2_000_000L)
        val f2 = BlobUnseal.cachedFile(src.absolutePath, cache, unseal)!!
        assertEquals("changed source length/mtime invalidates cache key", 2, calls)
        assertFalse(f1.absolutePath == f2.absolutePath)
        assertTrue(f2.readText() == "second version")
    }

    @Test
    fun cachedFileByteBoundedLruEvictsLeastRecentlyUsed() = withTempDir { dir ->
        val cache = File(dir, "cache")
        val sA = File(dir, "a.bin").apply { writeBytes("A".repeat(600).toByteArray()) }
        val sB = File(dir, "b.bin").apply { writeBytes("B".repeat(600).toByteArray()) }
        val sC = File(dir, "c.bin").apply { writeBytes("C".repeat(600).toByteArray()) }
        var unsealCalls = 0
        val unseal: (String, String) -> Boolean = { s, d ->
            unsealCalls++
            File(d).writeBytes(File(s).readBytes())
            true
        }
        // Two 600-byte files fit under 1300; three (1800) do not.
        val fA = BlobUnseal.cachedFile(sA.absolutePath, cache, unseal, maxBytes = 1300L)!!
        val fB = BlobUnseal.cachedFile(sB.absolutePath, cache, unseal, maxBytes = 1300L)!!
        assertTrue("A and B both fit within 1300 bytes", fA.exists() && fB.exists())
        assertEquals(2, unsealCalls)

        // Touch A so A becomes MRU and B is LRU (RAM hit, no unseal call).
        val fAHit = BlobUnseal.cachedFile(sA.absolutePath, cache, unseal, maxBytes = 1300L)!!
        assertEquals(fA.absolutePath, fAHit.absolutePath)
        assertEquals(2, unsealCalls)

        // Add C -> LRU B evicted; MRU A and new C survive, total <= cap.
        val fC = BlobUnseal.cachedFile(sC.absolutePath, cache, unseal, maxBytes = 1300L)!!
        assertFalse("LRU B evicted", fB.exists())
        assertTrue("MRU A and new C survive", fA.exists() && fC.exists())
        assertEquals(3, unsealCalls)
        val totalBytes = cache.listFiles()!!.filter { it.isFile }.sumOf { it.length() }
        assertEquals("total cache bytes <= maxBytes", 1200L, totalBytes)
    }
    @Test
    fun unsealToFileWritesPlainOrUnsealedOnly() = withTempDir { dir ->
        val src = File(dir, "plain.bin").apply { writeBytes("plain payload".toByteArray()) }
        val dst = File(File(dir, "out"), "copy.bin")
        val passThrough: (String, String) -> Boolean = { s, d ->
            File(s).copyTo(File(d), overwrite = true)
            true
        }
        assertTrue(BlobUnseal.unsealToFile(src.absolutePath, dst, passThrough))
        assertTrue(dst.readBytes().contentEquals("plain payload".toByteArray()))

        val sealed = File(dir, "sealed2.bin").apply { writeBytes("VLTA".toByteArray()) }
        val dst2 = File(File(dir, "out"), "never.bin")
        assertFalse(BlobUnseal.unsealToFile(sealed.absolutePath, dst2, { _, _ -> false }))
        assertFalse("failed unseal leaves no destination file", dst2.exists())
    }

    @Test
    fun readTextUnsealsAndNeverReturnsSealedOrPartialBytesOnFailure() = withTempDir { dir ->
        val src = File(dir, "page.html").apply { writeText("<p>VLTA-ciphertext</p>") }
        val cache = File(dir, "cache")

        val ok = BlobUnseal.readText(src.absolutePath, cache) { s, d ->
            assertEquals(src.absolutePath, s)
            File(d).writeText("<p>decrypted html</p>")
            true
        }
        assertEquals("<p>decrypted html</p>", ok)

        val uncachedSrc = File(dir, "page2.html").apply { writeText("<p>VLTA-ciphertext-2</p>") }
        val failed = BlobUnseal.readText(uncachedSrc.absolutePath, cache) { _, d ->
            File(d).writeText("<p>partial plaintext</p>")
            false
        }
        assertNull(failed)
    }

    @Test
    fun cachedFileSweepsFilesOlderThanADay() = withTempDir { dir ->
        val cache = File(dir, "cache").apply { mkdirs() }
        val old = File(cache, "stale").apply { writeBytes(byteArrayOf(1)) }
        old.setLastModified(System.currentTimeMillis() - 25L * 3600L * 1000L)
        val src = File(dir, "input.bin").apply { writeBytes(byteArrayOf(2)) }
        val file = BlobUnseal.cachedFile(src.absolutePath, cache, { _, d -> File(d).writeBytes(byteArrayOf(3)); true })
        assertNotNull(file)
        assertFalse("stale scratch file swept", old.exists())
    }

    @Test
    fun wipeDirsClearsPlaintextFilesAndNestedSubdirsAndIgnoresMissing() = withTempDir { dir ->
        val unsealed = File(dir, "unsealed-blobs").apply { mkdirs() }
        val openDocs = File(dir, "open-docs").apply { mkdirs() }
        val missing = File(dir, "does-not-exist")
        val empty = File(dir, "empty").apply { mkdirs() }

        val cachedMedia = File(unsealed, "abcdef0123456789").apply { writeBytes("plaintext video".toByteArray()) }
        val nestedOpen = File(File(openDocs, "1735500000000").apply { mkdirs() }, "report.pdf")
            .apply { writeBytes("plaintext pdf".toByteArray()) }

        BlobUnseal.wipeDirs(listOf(unsealed, openDocs, missing, empty, null))

        assertFalse("unsealed media wiped", cachedMedia.exists())
        assertTrue("unsealed dir is empty", unsealed.listFiles().orEmpty().isEmpty())
        assertFalse("open-docs copy wiped", nestedOpen.exists())
        assertTrue("open-docs dir is empty", openDocs.listFiles().orEmpty().isEmpty())
        assertFalse("missing dir stays absent", missing.exists())
    }

    @Test
    fun wipeScratchClearsBothRegisteredScratchDirs() = withTempDir { dir ->
        val prevDir = UnsealScratch.dir
        val prevOpen = UnsealScratch.openDir
        val prevEdits = EditScratch.dir
        try {
            val unsealed = File(dir, "unsealed-blobs").apply { mkdirs() }
            val openDocs = File(dir, "open-docs").apply { mkdirs() }
            val edits = File(dir, "edits").apply { mkdirs() }
            val f1 = File(unsealed, "blob1").apply { writeBytes(byteArrayOf(1, 2, 3)) }
            val f2 = File(File(openDocs, "ts1").apply { mkdirs() }, "doc.txt").apply { writeBytes(byteArrayOf(4, 5)) }
            val f3 = File(edits, "edited.jpg").apply { writeBytes(byteArrayOf(6, 7)) }
            UnsealScratch.dir = unsealed
            UnsealScratch.openDir = openDocs
            EditScratch.dir = edits

            BlobUnseal.wipeScratch()

            assertFalse(f1.exists())
            assertFalse(f2.exists())
            assertFalse(f3.exists())
            assertTrue(unsealed.listFiles().orEmpty().isEmpty())
            assertTrue(openDocs.listFiles().orEmpty().isEmpty())
            assertTrue(edits.listFiles().orEmpty().isEmpty())
        } finally {
            UnsealScratch.dir = prevDir
            UnsealScratch.openDir = prevOpen
            EditScratch.dir = prevEdits
        }
    }

    @Test
    fun wipeMediaCachesClearsDecryptedCopiesKeepsEditsAndLeavesUnsealsWorking() = withTempDir { dir ->
        val prevDir = UnsealScratch.dir
        val prevOpen = UnsealScratch.openDir
        val prevEdits = EditScratch.dir
        try {
            val unsealed = File(dir, "unsealed-blobs").apply { mkdirs() }
            val openDocs = File(dir, "open-docs").apply { mkdirs() }
            val edits = File(dir, "edits").apply { mkdirs() }
            File(unsealed, "cached1").writeBytes(byteArrayOf(1, 2))
            File(openDocs, "copy.pdf").writeBytes(byteArrayOf(3, 4))
            val composerEdit = File(edits, "draft-edit.jpg").apply { writeBytes(byteArrayOf(5, 6, 7)) }
            UnsealScratch.dir = unsealed
            UnsealScratch.openDir = openDocs
            EditScratch.dir = edits

            BlobUnseal.wipeMediaCaches()

            assertTrue("unsealed cache emptied", unsealed.listFiles().orEmpty().isEmpty())
            assertTrue("open-docs emptied", openDocs.listFiles().orEmpty().isEmpty())
            assertTrue("staged composer edit is not a message cache and survives", composerEdit.exists())

            val src = File(dir, "other-blob.bin").apply { writeBytes(byteArrayOf(8)) }
            val fresh = BlobUnseal.cachedFile(src.absolutePath, unsealed, { _, d -> File(d).writeBytes(byteArrayOf(9)); true })
            assertNotNull("wipe did not bump generation: later unseals are not discarded", fresh)
            assertTrue(fresh!!.readBytes().contentEquals(byteArrayOf(9)))
        } finally {
            UnsealScratch.dir = prevDir
            UnsealScratch.openDir = prevOpen
            EditScratch.dir = prevEdits
        }
    }

    @Test
    fun unsealFinishingAfterWipeIsDiscarded() = withTempDir { dir ->
        val prevDir = UnsealScratch.dir
        val prevOpen = UnsealScratch.openDir
        try {
            val cache = File(dir, "unsealed-blobs").apply { mkdirs() }
            val openDocs = File(dir, "open-docs").apply { mkdirs() }
            UnsealScratch.dir = cache
            UnsealScratch.openDir = openDocs
            val src = File(dir, "src.bin").apply { writeBytes("VLTA".toByteArray()) }

            // Lock wipe lands mid-unseal, then the native writer finishes and renames dst.
            val interruptedUnseal: (String, String) -> Boolean = { _, d ->
                File(d).writeBytes("partial".toByteArray())
                BlobUnseal.wipeScratch()
                File(d).writeBytes("late plaintext".toByteArray())
                true
            }

            assertNull(BlobUnseal.cachedFile(src.absolutePath, cache, interruptedUnseal))
            assertTrue("no cached plaintext survives wipe", cache.listFiles().orEmpty().isEmpty())

            val dst = File(openDocs, "late.pdf")
            assertFalse(BlobUnseal.unsealToFile(src.absolutePath, dst, interruptedUnseal))
            assertFalse("late unsealToFile output removed after wipe", dst.exists())
        } finally {
            UnsealScratch.dir = prevDir
            UnsealScratch.openDir = prevOpen
        }
    }
}
