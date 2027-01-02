package org.velta.kmp.ui

import org.velta.kmp.core.RpcShim
import java.io.File
import java.io.OutputStream
import java.security.MessageDigest
import java.util.concurrent.atomic.AtomicLong

/** App-private scratch dir for streamed unsealed blobs; set by VeltaApplication. */
internal object UnsealScratch {
    @Volatile var dir: File? = null
    @Volatile var openDir: File? = null
}

/**
 * Shared unseal seam for save, open, video, audio and media metadata. Core
 * blobs are VLTA-sealed at rest on Android, so none of those consumers may
 * read the core path directly or fall back to raw bytes when unseal fails.
 */
internal object BlobUnseal {
    private const val MAX_CACHE_BYTES = 256L * 1024L * 1024L
    private const val SWEEP_AGE_MS = 24L * 3600L * 1000L
    private const val SWEEP_INTERVAL_MS = 60L * 60L * 1000L
    private const val KEY_HEX_CHARS = "0123456789abcdef"
    private val wipeGeneration = AtomicLong(0)
    private val cacheLock = Any()

    private class Entry(val fileName: String, val size: Long, var lastAccess: Long)

    private class DirState {
        val lru = LinkedHashMap<String, Entry>(32, 0.75f, true)
        var totalBytes: Long = 0
        var initialized: Boolean = false
        var lastSweepMs: Long = 0L
    }

    /** In-memory per-dir index built once lazily; avoids dir.listFiles() per open. */
    private val dirStates = HashMap<String, DirState>()

    private fun cacheKey(srcPath: String): String {
        val src = File(srcPath)
        val len = src.length()
        val mtime = src.lastModified()
        val digest = MessageDigest.getInstance("SHA-256")
            .digest("$srcPath\n$len\n$mtime".toByteArray(Charsets.UTF_8))
        val out = CharArray(32)
        for (i in 0 until 16) {
            val b = digest[i].toInt() and 0xff
            out[i * 2] = KEY_HEX_CHARS[b ushr 4]
            out[i * 2 + 1] = KEY_HEX_CHARS[b and 0x0f]
        }
        return String(out)
    }

    private fun removeEntry(dir: File, st: DirState, key: String) {
        val e = st.lru.remove(key) ?: return
        st.totalBytes = (st.totalBytes - e.size).coerceAtLeast(0L)
        File(dir, e.fileName).delete()
    }

    private fun initDirState(dir: File, st: DirState, now: Long) {
        if (st.initialized) return
        st.lastSweepMs = now
        dir.listFiles()?.forEach { f ->
            if (f.isFile && !f.name.startsWith('.')) {
                val mtime = f.lastModified()
                if (mtime < now - SWEEP_AGE_MS) {
                    f.delete()
                } else {
                    val len = f.length()
                    st.lru[f.name] = Entry(f.name, len, mtime)
                    st.totalBytes += len
                }
            }
        }
        st.initialized = true
    }

    private fun evictToFit(dir: File, st: DirState, keepKey: String, maxBytes: Long) {
        if (st.totalBytes <= maxBytes) return
        val candidates = st.lru.keys.filter { it != keepKey }
        val it = candidates.iterator()
        while (st.totalBytes > maxBytes && it.hasNext()) {
            val k = it.next()
            removeEntry(dir, st, k)
        }
    }

    /**
     * Cached plaintext file for [srcPath] under [cacheDir]. Cache key includes
     * `(path, length, mtime)` so a replaced source invalidates automatically.
     * Byte-bounded in-memory LRU (`maxBytes`, 256 MiB default) with no
     * `listFiles()` or mtime write per call: RAM index is built once per dir and
     * age sweep runs at most once per hour from RAM timestamps. Native writer
     * publishes atomically via rename; failed unseals or a lock wipe racing the
     * unseal delete output and return null.
     */
    fun cachedFile(
        srcPath: String,
        cacheDir: File? = UnsealScratch.dir,
        unseal: (String, String) -> Boolean = { s, d -> RpcShim.unsealFile(s, d) },
        maxBytes: Long = MAX_CACHE_BYTES,
    ): File? {
        val dir = cacheDir ?: return null
        val gen = wipeGeneration.get()
        val now = System.currentTimeMillis()
        val key = cacheKey(srcPath)
        val dst = File(dir, key)
        val dirKey = dir.absolutePath

        synchronized(cacheLock) {
            dir.mkdirs()
            val st = dirStates.getOrPut(dirKey) { DirState() }
            initDirState(dir, st, now)
            if (now - st.lastSweepMs >= SWEEP_INTERVAL_MS) {
                st.lastSweepMs = now
                val stale = st.lru.filterValues { now - it.lastAccess >= SWEEP_AGE_MS }.keys.toList()
                for (k in stale) removeEntry(dir, st, k)
            }
            val hit = st.lru[key]
            if (hit != null) {
                if (gen != wipeGeneration.get()) {
                    removeEntry(dir, st, key)
                    return null
                }
                if (dst.isFile && dst.length() == hit.size) {
                    hit.lastAccess = now
                    return dst
                }
                removeEntry(dir, st, key)
            }
        }

        val ok = runCatching { unseal(srcPath, dst.absolutePath) }.getOrDefault(false)
        if (!ok || gen != wipeGeneration.get() || !dst.isFile) {
            dst.delete()
            synchronized(cacheLock) {
                dirStates[dirKey]?.let { st ->
                    st.lru.remove(key)?.let { st.totalBytes = (st.totalBytes - it.size).coerceAtLeast(0L) }
                }
            }
            return null
        }
        val size = dst.length()
        synchronized(cacheLock) {
            if (gen != wipeGeneration.get()) {
                dst.delete()
                return null
            }
            val st = dirStates.getOrPut(dirKey) { DirState() }
            st.lru.remove(key)?.let { st.totalBytes = (st.totalBytes - it.size).coerceAtLeast(0L) }
            st.lru[key] = Entry(key, size, now)
            st.totalBytes += size
            evictToFit(dir, st, key, maxBytes)
        }
        return dst
    }

    /**
     * Stream unseal [srcPath] straight into [out] with NO intermediate cache
     * file on disk (avoids 2x flash writes and 2x free-space requirement on
     * large videos). Native checks lock state while streaming. On failure or a
     * mid-stream wipe returns an error string; caller deletes the target
     * document/URI (a pipe stream cannot be truncated back once written).
     */
    fun writeToStream(
        srcPath: String,
        out: OutputStream,
        streamUnseal: (String, OutputStream) -> Boolean = { s, os -> RpcShim.unsealStream(s, os) },
    ): String? {
        val gen = wipeGeneration.get()
        return try {
            if (!streamUnseal(srcPath, out) || gen != wipeGeneration.get()) {
                return "cannot read attachment"
            }
            out.flush()
            null
        } catch (t: Throwable) {
            t.message ?: t.toString()
        }
    }

    /** Stream unseal [srcPath] straight to [dst] (atomic in native); never copies raw [srcPath] on failure. */
    fun unsealToFile(
        srcPath: String,
        dst: File,
        unseal: (String, String) -> Boolean = { s, d -> RpcShim.unsealFile(s, d) },
    ): Boolean {
        val gen = wipeGeneration.get()
        dst.parentFile?.mkdirs()
        if (!unseal(srcPath, dst.absolutePath) || gen != wipeGeneration.get() || !dst.isFile) {
            dst.delete()
            return false
        }
        return true
    }

    /** Unsealed UTF-8 text of [srcPath]; null on failure — never falls back to raw [srcPath] bytes. */
    fun readText(
        srcPath: String,
        cacheDir: File? = UnsealScratch.dir,
        unseal: (String, String) -> Boolean = { s, d -> RpcShim.unsealFile(s, d) },
    ): String? {
        val plain = cachedFile(srcPath, cacheDir, unseal) ?: return null
        return runCatching { plain.readText(Charsets.UTF_8) }.getOrNull()
    }

    /** Delete all plaintext files and subdirectories inside each given cache directory. */
    fun wipeDirs(dirs: Iterable<File?>) {
        synchronized(cacheLock) {
            for (dir in dirs) {
                if (dir != null) dirStates.remove(dir.absolutePath)
            }
            for (dir in dirs) {
                if (dir == null || !dir.exists()) continue
                val children = runCatching { dir.listFiles() }
                    .onFailure { println("velta-kmp: scratch wipe list failed for $dir: $it") }
                    .getOrNull() ?: continue
                for (child in children) {
                    val deleted = runCatching { child.deleteRecursively() }
                        .onFailure { println("velta-kmp: scratch wipe failed for $child: $it") }
                        .getOrDefault(false)
                    if (!deleted && child.exists()) println("velta-kmp: scratch wipe left $child behind")
                }
            }
        }
    }

    /**
     * Drop decrypted message copies after message deletion without touching
     * composer `edits` or invalidating unrelated in-flight unseals (no
     * generation bump — deleted-message files only re-unseal on later open).
     */
    fun wipeMediaCaches() {
        wipeDirs(listOf(UnsealScratch.dir, UnsealScratch.openDir))
    }

    /** Invalidate in-flight unseals and wipe unsealed-blob, open-docs and edit scratch directories. */
    fun wipeScratch() {
        wipeGeneration.incrementAndGet()
        wipeDirs(listOf(UnsealScratch.dir, UnsealScratch.openDir, EditScratch.dir))
    }
}
