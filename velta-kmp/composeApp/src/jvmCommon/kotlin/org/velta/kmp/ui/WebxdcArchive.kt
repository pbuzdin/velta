package org.velta.kmp.ui

import java.io.ByteArrayInputStream
import java.util.zip.ZipInputStream

/**
 * #1012: webxdc app files read from the instance's .xdc archive bytes in the
 * shell, instead of get_webxdc_blob (whole files as base64 JSON-RPC).
 *
 * Entry names match exactly, like the core's find_zip_entry: only one leading
 * '/' is ignored, so "index.html" and "/index.html" are the same file, and
 * "./x" or "a/../x" never alias another entry. Nothing is written to disk.
 */
internal object WebxdcArchive {
    /** Largest entry inflated into memory (zip-bomb guard). */
    const val MAX_ENTRY_BYTES: Int = 128 * 1024 * 1024

    sealed class Entry {
        class Found(val bytes: ByteArray) : Entry()
        object Missing : Entry()
        /** Encrypted entry, unsupported method, corrupt archive, or too large. */
        object Unsupported : Entry()
    }

    fun normalize(path: String): String = if (path.startsWith("/")) path.substring(1) else path

    fun readEntry(archive: ByteArray, path: String): Entry {
        val want = normalize(path).toByteArray(Charsets.UTF_8)
        try {
            ZipInputStream(ByteArrayInputStream(archive)).use { zin ->
                while (true) {
                    val e = zin.nextEntry ?: break
                    // Compare raw UTF-8 bytes of the stored name.
                    if (!e.isDirectory && e.name.toByteArray(Charsets.UTF_8).contentEquals(want)) {
                        val out = java.io.ByteArrayOutputStream()
                        val buf = ByteArray(64 * 1024)
                        var total = 0
                        while (true) {
                            val n = zin.read(buf)
                            if (n < 0) break
                            total += n
                            if (total > MAX_ENTRY_BYTES) return Entry.Unsupported
                            out.write(buf, 0, n)
                        }
                        return Entry.Found(out.toByteArray())
                    }
                    zin.closeEntry()
                }
            }
        } catch (_: Exception) {
            return Entry.Unsupported
        }
        // ZipInputStream stops at the first unreadable header; an archive with
        // no entries at all is not a zip.
        return if (looksLikeZip(archive)) Entry.Missing else Entry.Unsupported
    }

    private fun looksLikeZip(b: ByteArray): Boolean =
        b.size >= 4 && b[0] == 'P'.code.toByte() && b[1] == 'K'.code.toByte()
}
