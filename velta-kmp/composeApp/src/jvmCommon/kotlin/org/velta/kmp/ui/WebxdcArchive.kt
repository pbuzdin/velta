package org.velta.kmp.ui

import java.util.zip.CRC32
import java.util.zip.Inflater

/**
 * #1012: webxdc app files read from the instance's .xdc archive bytes in the
 * shell, instead of get_webxdc_blob (whole files as base64 JSON-RPC).
 *
 * Uses the ZIP central directory (parsed once per cached archive via
 * [WebxdcArchive.index]) so reading an entry is O(1) lookup + at most that one
 * entry's inflate — never a ZipInputStream scan/decompress of preceding
 * entries per asset. Per-entry cap is 32 MiB (matches core get_webxdc_blob
 * cap, #1186) and entries inflate into one exact-size ByteArray with a CRC32
 * check. Unsupported/ZIP64/encrypted/oversize/corrupt entries return
 * Unsupported so the caller falls back to core get_webxdc_blob; Missing is
 * returned ONLY when a valid central directory lacks the requested name.
 *
 * Entry names match exactly, like the core's find_zip_entry: only one leading
 * '/' is ignored, so "index.html" and "/index.html" are the same file, and
 * "./x" or "a/../x" never alias another entry. Nothing is written to disk.
 */
internal object WebxdcArchive {
    /** Largest entry inflated into memory (matches core #1186 32 MiB cap). */
    const val MAX_ENTRY_BYTES: Int = 32 * 1024 * 1024

    /** Largest whole .xdc file cached decrypted in memory. */
    const val MAX_ARCHIVE_BYTES: Long = 256L * 1024L * 1024L

    private const val EOCD_SIG = 0x06054b50L
    private const val CEN_SIG = 0x02014b50L
    private const val LOC_SIG = 0x04034b50L

    sealed class Entry {
        class Found(val bytes: ByteArray) : Entry()
        object Missing : Entry()
        /** Encrypted entry, unsupported method, corrupt archive, or too large. */
        object Unsupported : Entry()
    }

    fun normalize(path: String): String = if (path.startsWith("/")) path.substring(1) else path

    /**
     * Parses EOCD + central directory once. Returns null when the bytes are
     * not a readable single-disk non-ZIP64 central-directory archive (caller
     * must fall back to core, never answer 404 from that failure).
     */
    fun index(archive: ByteArray): WebxdcIndex? {
        if (archive.size < 22) return null
        return try {
            val eocd = findEocd(archive)
            val disk = u16(archive, eocd + 4)
            val cdDisk = u16(archive, eocd + 6)
            if (disk != 0 || cdDisk != 0) return null
            val nDisk = u16(archive, eocd + 8)
            val nTotal = u16(archive, eocd + 10)
            // 0xFFFF / 0xFFFFFFFF sentinels mean ZIP64 structures -> core fallback.
            if (nDisk == 0xffff || nTotal == 0xffff || nDisk != nTotal) return null
            val cdSize = u32(archive, eocd + 12)
            val cdOff = u32(archive, eocd + 16)
            if (cdSize == 0xffffffffL || cdOff == 0xffffffffL) return null
            val fileLen = archive.size.toLong()
            if (cdOff + cdSize > eocd.toLong() || cdOff + cdSize > fileLen) return null
            if (46L * nTotal > cdSize) return null
            if (cdOff + 46L * nTotal > fileLen) return null

            val cdEnd = (cdOff + cdSize).toInt()
            val entries = LinkedHashMap<String, WebxdcIndex.Meta>()
            var pos = cdOff.toInt()
            for (i in 0 until nTotal) {
                if (pos < 0 || pos.toLong() + 46L > cdEnd.toLong() || pos.toLong() + 46L > fileLen) return null
                if (u32(archive, pos) != CEN_SIG) return null
                val flags = u16(archive, pos + 8)
                val method = u16(archive, pos + 10)
                val crc = u32(archive, pos + 16)
                val csize = u32(archive, pos + 20)
                val usize = u32(archive, pos + 24)
                val nameLen = u16(archive, pos + 28)
                val extraLen = u16(archive, pos + 30)
                val commentLen = u16(archive, pos + 32)
                val localOffset = u32(archive, pos + 42)
                val recEnd = pos.toLong() + 46L + nameLen + extraLen + commentLen
                if (recEnd > cdEnd.toLong() || recEnd > fileLen) return null

                if (nameLen > 0) {
                    val name = String(archive, pos + 46, nameLen, Charsets.UTF_8)
                    val unsupported = (flags and 1) != 0 || (method != 0 && method != 8) ||
                        usize == 0xffffffffL || csize == 0xffffffffL || localOffset == 0xffffffffL ||
                        usize > MAX_ENTRY_BYTES || csize > MAX_ENTRY_BYTES
                    // First entry with a given name wins (core find_zip_entry).
                    if (!name.endsWith("/") && !entries.containsKey(name)) {
                        entries[name] = WebxdcIndex.Meta(unsupported, method, crc, csize, usize, localOffset)
                    }
                }
                pos = recEnd.toInt()
            }
            WebxdcIndex(archive, entries)
        } catch (_: Exception) {
            null
        }
    }

    fun readEntry(archive: ByteArray, path: String): Entry =
        index(archive)?.readEntry(path) ?: Entry.Unsupported

    private fun findEocd(b: ByteArray): Int {
        val minPos = maxOf(0, b.size - 22 - 65535)
        var i = b.size - 22
        while (i >= minPos) {
            if (u32(b, i) == EOCD_SIG && i.toLong() + 22L + u16(b, i + 20) == b.size.toLong()) return i
            i--
        }
        throw IllegalArgumentException("no EOCD")
    }

    internal fun u16(b: ByteArray, off: Int): Int =
        (b[off].toInt() and 0xff) or ((b[off + 1].toInt() and 0xff) shl 8)

    internal fun u32(b: ByteArray, off: Int): Long =
        (b[off].toLong() and 0xffL) or
            ((b[off + 1].toLong() and 0xffL) shl 8) or
            ((b[off + 2].toLong() and 0xffL) shl 16) or
            ((b[off + 3].toLong() and 0xffL) shl 24)
}

/** Immutable central-directory index for one archive's bytes. */
internal class WebxdcIndex internal constructor(
    private val archive: ByteArray,
    private val entries: Map<String, Meta>,
) {
    internal class Meta(
        val unsupported: Boolean,
        val method: Int,
        val crc: Long,
        val csize: Long,
        val usize: Long,
        val localOffset: Long,
    )

    fun entryCount(): Int = entries.size

    fun readEntry(path: String): WebxdcArchive.Entry {
        val name = WebxdcArchive.normalize(path)
        val meta = entries[name] ?: return WebxdcArchive.Entry.Missing
        if (meta.unsupported) return WebxdcArchive.Entry.Unsupported
        try {
            val lo = meta.localOffset
            val fileLen = archive.size.toLong()
            if (lo < 0L || lo + 30L > fileLen) return WebxdcArchive.Entry.Unsupported
            val localPos = lo.toInt()
            if (WebxdcArchive.u32(archive, localPos) != 0x04034b50L) return WebxdcArchive.Entry.Unsupported
            val localNameLen = WebxdcArchive.u16(archive, localPos + 26)
            val localExtraLen = WebxdcArchive.u16(archive, localPos + 28)
            val dataStartLong = lo + 30L + localNameLen + localExtraLen
            val dataEndLong = dataStartLong + meta.csize
            if (dataStartLong < 0L || dataEndLong > fileLen) return WebxdcArchive.Entry.Unsupported

            val dataStart = dataStartLong.toInt()
            val usize = meta.usize.toInt()
            val csize = meta.csize.toInt()
            val out: ByteArray
            if (meta.method == 0) {
                if (meta.csize != meta.usize) return WebxdcArchive.Entry.Unsupported
                out = archive.copyOfRange(dataStart, dataStart + usize)
            } else {
                out = ByteArray(usize)
                val inflater = Inflater(true)
                try {
                    inflater.setInput(archive, dataStart, csize)
                    val probe = ByteArray(1)
                    var written = 0
                    while (true) {
                        val full = written >= usize
                        val n = if (full) inflater.inflate(probe, 0, 1) else inflater.inflate(out, written, usize - written)
                        if (full && n != 0) return WebxdcArchive.Entry.Unsupported
                        if (!full && n > 0) {
                            written += n
                            continue
                        }
                        if (inflater.finished()) break
                        if (inflater.needsInput() || inflater.needsDictionary()) return WebxdcArchive.Entry.Unsupported
                        if (n == 0) return WebxdcArchive.Entry.Unsupported
                    }
                    if (written != usize) return WebxdcArchive.Entry.Unsupported
                } finally {
                    inflater.end()
                }
            }
            if (CRC32().apply { update(out) }.value != meta.crc) return WebxdcArchive.Entry.Unsupported
            return WebxdcArchive.Entry.Found(out)
        } catch (_: Exception) {
            return WebxdcArchive.Entry.Unsupported
        }
    }
}

/**
 * Single-slot decrypted archive cache for the open webxdc instance. Kept in
 * jvmCommon so desktopTest can test retention/clear/invalidation directly.
 * [clear] drops the only strong reference to the parsed index and its raw
 * decrypted archive bytes on screen close/dispose, core stop and account lock.
 */
internal class WebxdcArchiveCache {
    internal class Cached(
        val account: Long,
        val msgId: Long,
        val path: String,
        val mtime: Long,
        val size: Long,
        val index: WebxdcIndex,
    ) {
        /** Local stat check only — no RPC. Detects replaced/resized blob files. */
        fun backingFileUnchanged(): Boolean {
            val f = java.io.File(path)
            return f.isFile && f.length() == size && f.lastModified() == mtime
        }
    }

    @Volatile private var entry: Cached? = null

    fun peek(account: Long, msgId: Long): Cached? {
        val e = entry ?: return null
        return if (e.account == account && e.msgId == msgId) e else null
    }

    fun fresh(account: Long, msgId: Long): Cached? {
        val e = peek(account, msgId) ?: return null
        if (e.backingFileUnchanged()) return e
        synchronized(this) {
            if (entry === e) entry = null
        }
        return null
    }

    fun put(e: Cached) {
        entry = e
    }

    fun clear() {
        entry = null
    }

    fun isEmpty(): Boolean = entry == null
}
