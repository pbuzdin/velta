package org.velta.kmp.ui

import androidx.compose.ui.graphics.ImageBitmap

/** HTTPS fetch. Null is a hard failure (unsupported proxy, blocked address, transport). */
internal expect suspend fun fetchLinkPreview(url: String, proxy: String?): LinkPreview?

/** Cached success, or null when missing or a cached failure. */
internal expect fun cachedLinkPreview(url: String): LinkPreview?

/** True once this URL has a cached success or a cached hard failure. */
internal expect fun linkPreviewCacheHas(url: String): Boolean

/** 480px-wide JPEG of the dark card, or null when the bitmap cannot be built. */
internal expect fun bakePreviewJpeg(preview: LinkPreview, url: String): ByteArray?

/** Writes [bytes] where the core can read them. Null on failure. */
internal expect fun savePreviewJpeg(bytes: ByteArray): String?

/** Removes a temporary baked card once the send finishes (best effort). */
internal expect fun deletePreviewJpeg(path: String)

/** data: URL the bubble can draw, or null. */
internal expect fun decodeDataImage(dataUrl: String): ImageBitmap?
