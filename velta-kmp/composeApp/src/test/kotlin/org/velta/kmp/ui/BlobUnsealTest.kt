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
    fun cachedFileSweepsFilesOlderThanADay() = withTempDir { dir ->
        val cache = File(dir, "cache").apply { mkdirs() }
        val old = File(cache, "stale").apply { writeBytes(byteArrayOf(1)) }
        old.setLastModified(System.currentTimeMillis() - 25L * 3600L * 1000L)
        val src = File(dir, "input.bin").apply { writeBytes(byteArrayOf(2)) }
        val file = BlobUnseal.cachedFile(src.absolutePath, cache, { _, d -> File(d).writeBytes(byteArrayOf(3)); true })
        assertNotNull(file)
        assertFalse("stale scratch file swept", old.exists())
    }
}
