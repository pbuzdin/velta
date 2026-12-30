package org.velta.kmp.ui

/**
 * How a tapped attachment opens (#334 step 11), mirrored from stable
 * chat-view.js documentOpenPlan / isMediaFilePath (#279). Pure — no
 * Compose, no platform — so the desktop tests pin it.
 */

private val MEDIA_FILE = Regex("\\.(?:png|jpe?g|gif|webp|bmp|avif)$", RegexOption.IGNORE_CASE)
private val HTML_FILE = Regex("\\.x?html?$", RegexOption.IGNORE_CASE)

/** Images the in-app lightbox shows (animated webp/gif included). */
fun isMediaFilePath(path: String?): Boolean = MEDIA_FILE.containsMatchIn(path ?: "")

enum class OpenPlan { Html, Lightbox, Native }

/** Stable on Android: HTML is untrusted web content, images stay in the
 *  lightbox, everything else goes to the system's default app. */
fun documentOpenPlan(path: String?, name: String?, android: Boolean): OpenPlan {
    val ref = name ?: path ?: ""
    if (HTML_FILE.containsMatchIn(path ?: "") || HTML_FILE.containsMatchIn(ref)) return OpenPlan.Html
    return if (android && isMediaFilePath(path)) OpenPlan.Lightbox else OpenPlan.Native
}

/** stable attachmentName: the message's file name, else the blob's. */
fun attachmentName(fileName: String?, path: String): String =
    fileName?.takeIf { it.isNotBlank() } ?: path.substringAfterLast('/')

/**
 * A name safe for open/download filenames (no path separators or controls), capped
 * to [maxBytes] UTF-8 bytes on a code-point boundary (default 240 < ext4/f2fs
 * 255-byte NAME_MAX). 120 chars alone was not enough: 120 CJK chars are 360
 * bytes and 120 emoji are 480 bytes. Preserves a short extension when possible.
 */
fun safeOpenName(name: String, maxBytes: Int = 240): String {
    val cleaned = name.replace(Regex("[/\\\\:*?\"<>|\\u0000-\\u001f]"), "_").trim().trimStart('.')
    if (cleaned.isEmpty()) return "file"
    val budget = maxBytes.coerceAtLeast(64)
    if (cleaned.encodeToByteArray().size <= budget) return cleaned
    val dot = cleaned.lastIndexOf('.')
    val ext = if (dot > 0 && cleaned.length - dot <= 16) cleaned.substring(dot) else ""
    val stem = if (ext.isNotEmpty()) cleaned.substring(0, cleaned.length - ext.length) else cleaned
    val out = truncateUtf8(stem, budget, ext)
    return out.ifEmpty { "file" }
}

private fun truncateUtf8(s: String, maxBytes: Int, suffix: String): String {
    val out = StringBuilder()
    var used = suffix.encodeToByteArray().size
    var i = 0
    while (i < s.length) {
        val step = if (s[i].isHighSurrogate() && i + 1 < s.length && s[i + 1].isLowSurrogate()) 2 else 1
        val piece = s.substring(i, i + step)
        val bytes = piece.encodeToByteArray().size
        if (used + bytes > maxBytes) break
        out.append(piece)
        used += bytes
        i += step
    }
    return out.toString() + suffix
}

/** Lightbox caption: stable passes the file name, else a plain noun. */
fun lightboxCaption(fileName: String?, viewType: String): String =
    fileName?.takeIf { it.isNotBlank() } ?: if (viewType == "Sticker") "sticker" else "photo"

/** Pinch zoom range and double-tap level (stable openImageLightbox). */
const val LIGHTBOX_MAX_SCALE = 8f
const val LIGHTBOX_DOUBLE_TAP_SCALE = 2.5f

/** Clamp a pinch result; at <= 1.02 the image snaps back to fit. */
fun lightboxScale(raw: Float): Float {
    val s = raw.coerceIn(1f, LIGHTBOX_MAX_SCALE)
    return if (s <= 1.02f) 1f else s
}
