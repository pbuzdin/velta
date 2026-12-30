package org.velta.kmp.ui

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/**
 * Webxdc app isolation rules (platform-free, unit-tested in desktopTest).
 *
 * Every app instance loads from its own origin, `https://a<account>m<msg>.xdc.local/`,
 * so localStorage, IndexedDB and cookies of one app are not visible to another
 * (account ids repeat message ids, so both are part of the host). The host is
 * served only by the request interceptor; nothing resolves it on the network.
 */
internal const val WEBXDC_HOST_SUFFIX = "xdc.local"

internal fun webxdcHost(accountId: Long, msgId: Long): String = "a${accountId}m${msgId}.$WEBXDC_HOST_SUFFIX"

internal fun webxdcOrigin(accountId: Long, msgId: Long): String = "https://${webxdcHost(accountId, msgId)}/"

/**
 * Policy sent with every served response: the app and its own files, inline
 * script/style (bundled apps rely on them), data:/blob: media, and no
 * connection to any other host (fetch, XHR, WebSocket, frames, forms).
 */
internal const val WEBXDC_CSP =
    "default-src 'self' data: blob: 'unsafe-inline' 'unsafe-eval'; " +
        "connect-src 'self' data: blob:; frame-src 'self'; form-action 'none'; base-uri 'self'"

/** True when this request may be served or loaded. Everything else is refused. */
internal fun webxdcRequestAllowed(scheme: String?, host: String?, expectedHost: String): Boolean =
    (scheme.equals("https", ignoreCase = true) && host.equals(expectedHost, ignoreCase = true)) ||
        scheme.equals("data", ignoreCase = true) ||
        scheme.equals("blob", ignoreCase = true) ||
        scheme.equals("about", ignoreCase = true)

/** Path inside the archive for a request on the app's own host. */
internal fun webxdcArchivePath(segments: List<String>): String =
    segments.joinToString("/").ifEmpty { "index.html" }

/**
 * A link tap the app may hand to the system chooser: a user gesture on an
 * http(s) URL. Scripts, redirects and every other scheme (intent:, file:,
 * content:, tel:, …) never leave the app.
 */
internal fun webxdcLinkLeaves(scheme: String?, userGesture: Boolean): Boolean =
    htmlLinkLeavesViewer(scheme, userGesture)

/** Core's built-in icon path when the archive has no icon.png / icon.jpg (`get_webxdc_blob` serves it). */
internal const val WEBXDC_DEFAULT_ICON_PATH = "__webxdc__/default-icon.png"

private const val WEBXDC_ICON_MAX_BYTES = 4 * 1024 * 1024
private val WEBXDC_FILE_SUFFIX = Regex("\\.xdc$", RegexOption.IGNORE_CASE)

/** Bubble + header metadata resolved from `get_webxdc_info` and `get_webxdc_blob`. */
internal data class WebxdcAppMeta(val name: String, val iconDataUrl: String?)

/** Manifest `name` from `get_webxdc_info` (core falls back to filename, may carry `.xdc`), trimmed. */
internal fun parseWebxdcAppName(info: JsonObject?): String =
    (info?.get("name") as? JsonPrimitive)?.contentOrNull?.trim().orEmpty()

internal fun webxdcIconPath(info: JsonObject?): String =
    (info?.get("icon") as? JsonPrimitive)?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }
        ?: WEBXDC_DEFAULT_ICON_PATH

/**
 * Display title: manifest name, else the message filename without `.xdc`
 * (web app.js strips `.xdc` on bubbles too), else localized [fallback].
 */
internal fun webxdcAppTitle(name: String?, fileName: String?, fallback: String = "Webxdc app"): String {
    val raw = listOfNotNull(name, fileName).firstOrNull { it.isNotBlank() } ?: return fallback
    return raw.trim().replace(WEBXDC_FILE_SUFFIX, "").trim().ifEmpty { fallback }
}

/**
 * `get_webxdc_blob` answers base64 STANDARD_NO_PAD; `decodeDataImage` (via
 * `dataUrlBytes` -> `Base64.decode`) wants padding. Returns a bounded data:
 * URL or null so the caller draws the accent placeholder instead.
 */
internal fun webxdcIconDataUrl(base64: String?): String? {
    val clean = base64?.filter { !it.isWhitespace() }.orEmpty()
    if (clean.isEmpty()) return null
    val padded = clean + "=".repeat((4 - clean.length % 4) % 4)
    val url = "data:image/png;base64,$padded"
    val bytes = dataUrlBytes(url) ?: return null
    return if (bytes.isNotEmpty() && bytes.size <= WEBXDC_ICON_MAX_BYTES) url else null
}
