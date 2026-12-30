package org.velta.kmp.ui

import org.velta.kmp.core.RpcShim
import java.io.File
import java.io.OutputStream
import java.security.MessageDigest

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
        dir.mkdirs()
        val now = System.currentTimeMillis()
        dir.listFiles()?.forEach { if (it.isFile && it.lastModified() < now - SWEEP_AGE_MS) it.delete() }

        val digest = MessageDigest.getInstance("SHA-256").digest(srcPath.toByteArray(Charsets.UTF_8))
        val key = digest.take(16).joinToString("") { "%02x".format(it) }
        val dst = File(dir, key)
        if (dst.isFile && dst.length() > 0L) {
            dst.setLastModified(now)
            return dst
        }

        if (!unseal(srcPath, dst.absolutePath) || !dst.isFile) {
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
        dst.parentFile?.mkdirs()
        if (!unseal(srcPath, dst.absolutePath) || !dst.isFile) {
            dst.delete()
            return false
        }
        return true
    }

    /** Delete all plaintext files and subdirectories inside each given cache directory. */
    fun wipeDirs(dirs: Iterable<File?>) {
        for (dir in dirs) {
            if (dir == null || !dir.exists()) continue
            runCatching {
                dir.listFiles()?.forEach { child ->
                    runCatching { child.deleteRecursively() }
                }
            }
        }
    }

    /** Wipe all plaintext unsealed-blob and open-docs scratch directories. */
    fun wipeScratch() {
        wipeDirs(listOf(UnsealScratch.dir, UnsealScratch.openDir))
    }
}
