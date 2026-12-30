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
    fun failedUnsealNeverFallsBackToSourceBytesAndDeletesPartialCache() = withTempDir { dir ->
        val src = File(dir, "sealed.bin").apply { writeBytes("VLTA-ciphertext-bytes".toByteArray()) }
        val cache = File(dir, "cache")

        // Simulates a writer that leaves partial bytes on failure.
        val badUnseal: (String, String) -> Boolean = { _, d ->
            File(d).writeBytes("PARTIAL".toByteArray())
            false
        }
        val out = ByteArrayOutputStream()
        val err = BlobUnseal.writeToStream(src.absolutePath, out, cache, badUnseal)
        assertNotNull(err)
        assertEquals("nothing from raw source or partial unseal may be written on failure", 0, out.size())
        assertTrue(cache.listFiles().orEmpty().none { it.isFile && it.length() > 0L })

        // Cache is not poisoned: next attempt runs unseal again and succeeds.
        val goodUnseal: (String, String) -> Boolean = { _, d ->
            File(d).writeBytes("full plaintext".toByteArray())
            true
        }
        val out2 = ByteArrayOutputStream()
        val err2 = BlobUnseal.writeToStream(src.absolutePath, out2, cache, goodUnseal)
        assertNull(err2)
        assertTrue(out2.toByteArray().contentEquals("full plaintext".toByteArray()))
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
