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
    private const val SWEEP_AGE_MS = 24L * 3600L * 1000L
    private val wipeGeneration = AtomicLong(0)

    /**
     * Cached plaintext file for [srcPath] under [cacheDir]. Core blobs are
     * immutable once downloaded; the native writer publishes atomically via
     * rename, so an existing non-empty cache file is complete and reusable.
     * Failed unseals delete any partial output and return null.
     */
    fun cachedFile(
        srcPath: String,
        cacheDir: File? = UnsealScratch.dir,
        unseal: (String, String) -> Boolean = { s, d -> RpcShim.unsealFile(s, d) },
    ): File? {
        val dir = cacheDir ?: return null
        val gen = wipeGeneration.get()
        dir.mkdirs()
        val now = System.currentTimeMillis()
        dir.listFiles()?.forEach { if (it.isFile && it.lastModified() < now - SWEEP_AGE_MS) it.delete() }

        val digest = MessageDigest.getInstance("SHA-256").digest(srcPath.toByteArray(Charsets.UTF_8))
        val key = digest.take(16).joinToString("") { "%02x".format(it) }
        val dst = File(dir, key)
        if (dst.isFile && dst.length() > 0L) {
            if (gen != wipeGeneration.get()) {
                dst.delete()
                return null
            }
            dst.setLastModified(now)
            return dst
        }

        if (!unseal(srcPath, dst.absolutePath) || gen != wipeGeneration.get() || !dst.isFile) {
            dst.delete()
            return null
        }
        dst.setLastModified(now)
        return dst
    }

    /** Stream unsealed plaintext of [srcPath] into [out]; null on success, error string on failure. */
    fun writeToStream(
        srcPath: String,
        out: OutputStream,
        cacheDir: File? = UnsealScratch.dir,
        unseal: (String, String) -> Boolean = { s, d -> RpcShim.unsealFile(s, d) },
    ): String? {
        val plain = cachedFile(srcPath, cacheDir, unseal) ?: return "cannot read attachment"
        return try {
            plain.inputStream().use { it.copyTo(out) }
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
