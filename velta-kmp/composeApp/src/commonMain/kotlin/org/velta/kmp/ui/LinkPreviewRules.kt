package org.velta.kmp.ui

import kotlin.io.encoding.Base64
import kotlin.io.encoding.ExperimentalEncodingApi
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put

/**
 * Link previews (app/js/link-preview.js + the shell gates in lib.rs).
 * Pure rules only: storage, the first link, invite skips, public-IP,
 * icon URL/dimensions, HTML decode. The fetch lives in jvmCommon.
 */

const val LINK_PREVIEW_KEY = "velta-link-preview"
const val LINK_PREVIEW_CHATS_KEY = "velta-link-preview-chats"

/** Drawer hint. The fetch is this device's IP (link-preview.js). */
const val LINK_PREVIEW_IP_WARNING =
    "A link preview is loaded from this device, so the website learns your IP address. Someone in a private or group chat may own that site, or be able to edit the page, and can send you the link so the preview reveals your address to them."

val LINK_PREVIEW_OPTIONS: List<Pair<String, String>> = listOf(
    "off" to "Off",
    "picture" to "Send a picture",
    "fetch" to "Load on this device",
)

/** Baked card width (link-preview.js CARD_W). */
internal const val PREVIEW_CARD_W = 480

/** Page body cap and og:image cap (lib.rs fetch_capped / read_bounded). */
internal const val PREVIEW_BODY_CAP = 256 * 1024
internal const val PREVIEW_IMAGE_CAP = 512 * 1024

internal const val PREVIEW_UA =
    "Mozilla/5.0 (Linux; Android) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Mobile Safari/537.36 Velta/1"

data class LinkPreview(val title: String?, val description: String?, val image: String?)

/** "1" and per-chat "on" are the old single switch: this device fetched. */
fun linkPreviewModeOf(raw: String?): String {
    if (raw == "picture" || raw == "fetch" || raw == "off") return raw
    if (raw == "1" || raw == "on") return "fetch"
    return "off"
}

/** Off removes the global key. Legacy values store as "fetch". */
fun linkPreviewStored(mode: String?): String? {
    val next = linkPreviewModeOf(mode)
    return if (next == "off") null else next
}

fun linkPreviewLabel(mode: String): String =
    LINK_PREVIEW_OPTIONS.firstOrNull { it.first == mode }?.second ?: "Off"

/** `${accountId}:${chatId}`. A bare chat id is not a key. */
fun linkPreviewChatKey(accountId: Long, chatId: Long): String = "$accountId:$chatId"

fun parseLinkPreviewChats(raw: String?): Map<String, String> {
    if (raw.isNullOrBlank()) return emptyMap()
    return try {
        Json.parseToJsonElement(raw).jsonObject.mapNotNull { (k, v) ->
            val s = (v as? JsonPrimitive)?.contentOrNull ?: v.jsonPrimitive.contentOrNull
            if (s == null) null else k to s
        }.toMap()
    } catch (_: Exception) {
        emptyMap()
    }
}

fun encodeLinkPreviewChats(map: Map<String, String>): String = buildJsonObject {
    for ((k, v) in map) put(k, v)
}.toString()

/**
 * Per-chat entry wins. A missing entry follows [global]. Keys with no
 * colon are ignored (legacy bare chat ids).
 */
fun effectiveLinkPreview(global: String, chats: Map<String, String>, accountId: Long, chatId: Long): String {
    val hit = chats[linkPreviewChatKey(accountId, chatId)] ?: return linkPreviewModeOf(global)
    return linkPreviewModeOf(hit)
}

/**
 * [mode] null clears the override. An explicit mode equal to the drawer
 * is stored as a clear (setLinkPreviewMode(null)). Keys with no colon
 * are purged on every write.
 */
fun writeLinkPreviewChats(
    current: Map<String, String>,
    accountId: Long,
    chatId: Long,
    mode: String?,
    global: String,
): String {
    val next = current.toMutableMap()
    val key = linkPreviewChatKey(accountId, chatId)
    val stored = mode?.let { linkPreviewModeOf(it) }
    val drawer = linkPreviewModeOf(global)
    if (stored == null || stored == drawer) next.remove(key) else next[key] = stored
    next.keys.filter { ':' !in it }.toList().forEach { next.remove(it) }
    return encodeLinkPreviewChats(next)
}

/**
 * Chat-menu cycle: follow drawer (null) → off → picture → fetch.
 * A step that would store the drawer mode clears the override instead,
 * and a step that would not change the stored value is skipped.
 */
fun cycleLinkPreviewOverride(current: String?, global: String): String? {
    val order = listOf<String?>(null, "off", "picture", "fetch")
    val cur = current?.let { linkPreviewModeOf(it) }
    val drawer = linkPreviewModeOf(global)
    val start = order.indexOf(cur).let { if (it < 0) 0 else it }
    for (step in 1..order.size) {
        val candidate = order[(start + step) % order.size]
        val stored = if (candidate == null || candidate == drawer) null else candidate
        if (stored != cur) return stored
    }
    return null
}

/** Menu row token. No override shows the drawer mode, same as the web menu. */
fun linkPreviewMenuToken(override: String?, global: String): String = when (
    override?.let(::linkPreviewModeOf) ?: linkPreviewModeOf(global)
) {
    "picture" -> "lp-picture"
    "fetch" -> "lp-fetch"
    else -> "lp-off"
}

/** proxy_enabled + proxy_url → the first line to pass, or null for a direct fetch. */
fun activeProxyUrl(enabled: String?, url: String?): String? {
    if ((enabled ?: "") != "1") return null
    return url?.lineSequence()?.map { it.trim() }?.firstOrNull { it.isNotEmpty() }
}

/** What a preview fetch may do with a proxy string. Anything else fails closed. */
sealed class LinkProxy {
    data object Direct : LinkProxy()
    data object Reject : LinkProxy()
    data class Socks(
        val host: String,
        val port: Int,
        val user: String?,
        val pass: String?,
        /** socks5h: the target name is resolved by the proxy, never here. */
        val remoteDns: Boolean,
    ) : LinkProxy()
    data class Http(val host: String, val port: Int, val user: String?, val pass: String?) : LinkProxy()
}

/** First non-empty line. socks5, socks5h, and http only. */
fun classifyLinkProxy(proxy: String?): LinkProxy {
    val first = proxy?.lineSequence()?.map { it.trim() }?.firstOrNull { it.isNotEmpty() } ?: return LinkProxy.Direct
    val sep = first.indexOf("://")
    if (sep <= 0) return LinkProxy.Reject
    val scheme = first.substring(0, sep).lowercase()
    val rest = first.substring(sep + 3)
    if (rest.isEmpty()) return LinkProxy.Reject
    val at = rest.lastIndexOf('@')
    val userInfo = if (at >= 0) rest.substring(0, at) else null
    val hostport = if (at >= 0) rest.substring(at + 1) else rest
    if (hostport.isEmpty()) return LinkProxy.Reject
    val (host, port) = splitHostPort(hostport) ?: return LinkProxy.Reject
    val (user, pass) = splitUserInfo(userInfo)
    return when (scheme) {
        "socks5" -> LinkProxy.Socks(host, port, user, pass, remoteDns = false)
        "socks5h" -> LinkProxy.Socks(host, port, user, pass, remoteDns = true)
        "http" -> LinkProxy.Http(host, port, user, pass)
        else -> LinkProxy.Reject
    }
}

private fun splitUserInfo(raw: String?): Pair<String?, String?> {
    if (raw.isNullOrEmpty()) return null to null
    val colon = raw.indexOf(':')
    val user = percentDecode(if (colon < 0) raw else raw.substring(0, colon))
    val pass = if (colon < 0) null else percentDecode(raw.substring(colon + 1))
    return user to pass
}

private fun splitHostPort(hostport: String): Pair<String, Int>? {
    val host: String
    val portStr: String
    if (hostport.startsWith("[")) {
        val end = hostport.indexOf(']')
        if (end < 0 || end + 1 >= hostport.length || hostport[end + 1] != ':') return null
        host = hostport.substring(1, end)
        portStr = hostport.substring(end + 2)
    } else {
        val colon = hostport.lastIndexOf(':')
        if (colon <= 0 || colon == hostport.lastIndex) return null
        host = hostport.substring(0, colon)
        portStr = hostport.substring(colon + 1)
    }
    val port = portStr.toIntOrNull() ?: return null
    if (host.isEmpty() || port !in 1..65535) return null
    return host to port
}

private fun percentDecode(s: String): String = decodeUriComponent(s)

private val MD_LINK = Regex("""\[[^\]\n]+\]\((https?://[^)\s]+)\)""")
private val BARE_LINK = Regex("""\bhttps?://[^\s<>"')\]]+""")

/** Markdown [label](url) anywhere wins; otherwise the first bare URL. */
fun firstLink(text: String?): String? {
    val t = text ?: return null
    MD_LINK.find(t)?.let { return it.groupValues[1] }
    return BARE_LINK.find(t)?.value
}

/** Invite, deltachat.id, or a relay signup `/i/<token>`. */
fun skippedPreviewTarget(url: String): Boolean {
    if (parseInviteLink(url) != null) return true
    if (hostOf(url) == "deltachat.id") return true
    if (Onboarding.parseRelayInvite(url) != null) return true
    return false
}

/**
 * https URL worth a card, or null. A half-typed host (no dot) is not
 * fetched. Invites are not fetched.
 */
fun fetchablePreviewUrl(text: String?): String? {
    val url = firstLink(text) ?: return null
    if (!url.startsWith("https://")) return null
    if (skippedPreviewTarget(url)) return null
    val host = hostOf(url) ?: return null
    if (!host.contains('.')) return null
    return url
}

/** Composer card. [dismissed] is the exact URL the user crossed out. */
fun senderPreviewUrl(text: String?, enabled: Boolean, hasFile: Boolean, dismissed: String?): String? {
    if (!enabled || hasFile) return null
    val url = fetchablePreviewUrl(text) ?: return null
    if (dismissed != null && dismissed == url) return null
    return url
}

/** Text-only "all" suppresses the sender card. Unknown senders does not. */
fun senderPreviewBlocked(textOnlyMode: String): Boolean = textOnlyMode == "all"

/**
 * Receive-time fetch is plain text only. A baked card is an image, and a
 * Dash offer (xferDisplayText != null) already draws as a file card.
 * Empty text passes the viewtype gate; the link check still drops it.
 */
fun receiveFetchesPreview(viewtype: String?, text: String = ""): Boolean {
    if (!viewtype.isNullOrEmpty() && viewtype != "text") return false
    if (text.isEmpty()) return true
    return xferDisplayText(text) == null
}

fun hostOf(url: String): String? {
    val rest = when {
        url.startsWith("https://", ignoreCase = true) -> url.substring(8)
        url.startsWith("http://", ignoreCase = true) -> url.substring(7)
        else -> return null
    }
    if (rest.isEmpty()) return null
    val hostport = rest.substringBefore('/').substringBefore('?').substringBefore('#').substringAfterLast('@')
    if (hostport.isEmpty()) return null
    val host = if (hostport.startsWith("[")) {
        val end = hostport.indexOf(']')
        if (end < 0) return null
        hostport.substring(1, end)
    } else {
        hostport.substringBefore(':')
    }
    if (host.isEmpty()) return null
    return host.lowercase()
}

/** lib.rs html_escape_decode: five entities, then collapsed whitespace. */
fun htmlEscapeDecode(s: String): String =
    s.replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .split(Regex("\\s+"))
        .filter { it.isNotEmpty() }
        .joinToString(" ")

fun clipPreviewText(s: String): String = s.take(300)

data class PreviewFields(val title: String?, val description: String?, val image: String?)

/** OG, then twitter, then plain title / description. Text fields clip at 300. */
fun extractPreviewFields(html: String): PreviewFields {
    val lower = asciiLower(html)
    val title = metaContent(html, lower, listOf("og:title", "twitter:title")) ?: plainTitle(html, lower)
    val description = metaContent(html, lower, listOf("og:description", "twitter:description", "description"))
    val image = metaContent(html, lower, listOf("og:image", "twitter:image", "twitter:image:src"))
    return PreviewFields(title, description, image)
}

private fun asciiLower(s: String): String = buildString(s.length) {
    for (c in s) append(if (c in 'A'..'Z') c + 32 else c)
}

private fun metaContent(html: String, lower: String, names: List<String>): String? {
    for (name in names) {
        for (marker in listOf("property=\"$name\"", "name=\"$name\"", "property='$name'", "name='$name'")) {
            val p = lower.indexOf(marker)
            if (p < 0) continue
            val rest = html.substring(p + marker.length)
            // lib.rs prefers content=" when both quote styles are present.
            val qDouble = rest.indexOf("content=\"")
            val qSingle = rest.indexOf("content='")
            val q = if (qDouble >= 0) qDouble else qSingle
            if (q < 0 || q + 8 >= rest.length) continue
            val delim = rest[q + 8]
            val after = rest.substring(q + 9)
            val end = after.indexOf(delim)
            if (end < 0) continue
            val v = clipPreviewText(htmlEscapeDecode(after.substring(0, end).trim()))
            if (v.isNotEmpty()) return v
        }
    }
    return null
}

private fun plainTitle(html: String, lower: String): String? {
    val s = lower.indexOf("<title")
    if (s < 0) return null
    val openEnd = lower.indexOf('>', s)
    if (openEnd < 0) return null
    val from = openEnd + 1
    val close = lower.indexOf("</title", from)
    if (close < 0) return null
    val v = clipPreviewText(htmlEscapeDecode(html.substring(from, close).trim()))
    return v.ifEmpty { null }
}

/**
 * og:image URLs that point at site chrome are not content.
 * Query and fragment are stripped before the path check.
 */
fun previewImageUrlOk(url: String): Boolean {
    val path = url.lowercase().substringBefore('?').substringBefore('#')
    return !(path.contains("/favicon") || path.contains("apple-touch-icon") || path.contains("/logo"))
}

/** Square PNG/JPEG at or under 256 px is an icon. Unparsable bytes are kept. */
fun imageIsIcon(bytes: ByteArray): Boolean {
    val dims = pngDims(bytes) ?: jpegDims(bytes) ?: return false
    return dims.first == dims.second && dims.first <= 256
}

fun pngDims(bytes: ByteArray): Pair<Int, Int>? {
    if (bytes.size < 24) return null
    val sig = byteArrayOf(0x89.toByte(), 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)
    if (!bytes.copyOfRange(0, 8).contentEquals(sig)) return null
    if (!bytes.copyOfRange(12, 16).contentEquals("IHDR".encodeToByteArray())) return null
    return be32(bytes, 16) to be32(bytes, 20)
}

/** First SOF0..SOF3. SOF4..15 are left unparsed, matching lib.rs. */
fun jpegDims(bytes: ByteArray): Pair<Int, Int>? {
    if (bytes.size < 4 || u8(bytes, 0) != 0xff || u8(bytes, 1) != 0xd8) return null
    var i = 2
    while (i + 9 <= bytes.size) {
        if (u8(bytes, i) != 0xff) {
            i += 1
            continue
        }
        val marker = u8(bytes, i + 1)
        if (marker in 0xc0..0xc3) {
            val h = (u8(bytes, i + 5) shl 8) or u8(bytes, i + 6)
            val w = (u8(bytes, i + 7) shl 8) or u8(bytes, i + 8)
            return w to h
        }
        if (marker == 0xff || marker in 0xd8..0xd9 || marker == 0x01) {
            i += 2
            continue
        }
        val len = (u8(bytes, i + 2) shl 8) or u8(bytes, i + 3)
        i += 2 + maxOf(len, 2)
    }
    return null
}

private fun u8(bytes: ByteArray, i: Int): Int = bytes[i].toInt() and 0xff

private fun be32(bytes: ByteArray, at: Int): Int =
    (u8(bytes, at) shl 24) or (u8(bytes, at + 1) shl 16) or (u8(bytes, at + 2) shl 8) or u8(bytes, at + 3)

/**
 * True when a direct fetch may connect. Loopback, private, link-local,
 * unspecified, multicast, broadcast, documentation, 0.0.0.0/8, CGNAT,
 * 192.0.0.0/24, 198.18.0.0/15, 240/4, v6 ULA, link-local, documentation,
 * NAT64 of a non-public v4, and v4-mapped forms of those are refused.
 * Same checks as lib.rs is_public_ip.
 */
fun isPublicIp(ip: String): Boolean {
    val v4 = parseIpv4(ip)
    if (v4 != null) return isPublicV4(v4)
    val v6 = parseIpv6(ip) ?: return false
    return isPublicV6(v6)
}

internal fun isPublicV4(o: IntArray): Boolean {
    val a = o[0]
    val b = o[1]
    val c = o[2]
    if (a == 127) return false // loopback
    if (a == 10) return false // 10/8
    if (a == 172 && b in 16..31) return false // 172.16/12
    if (a == 192 && b == 168) return false // 192.168/16
    if (a == 169 && b == 254) return false // link-local
    if (a == 0) return false // 0.0.0.0/8, includes unspecified
    if (a == 255 && b == 255 && c == 255 && o[3] == 255) return false // broadcast
    if (a in 224..239) return false // multicast
    if (a == 192 && b == 0 && c == 2) return false // 192.0.2.0/24 documentation
    if (a == 198 && b == 51 && c == 100) return false // 198.51.100.0/24
    if (a == 203 && b == 0 && c == 113) return false // 203.0.113.0/24
    if (a == 100 && (b and 0xc0) == 64) return false // 100.64/10 CGNAT
    if (a == 192 && b == 0 && c == 0) return false // 192.0.0.0/24
    if (a == 198 && (b and 0xfe) == 18) return false // 198.18/15
    if (a >= 240) return false // reserved
    return true
}

private fun isPublicV6(s: IntArray): Boolean {
    // IPv4-mapped ::ffff:0:0/96
    if (s[0] == 0 && s[1] == 0 && s[2] == 0 && s[3] == 0 && s[4] == 0 && s[5] == 0xffff) {
        return isPublicV4(intArrayOf(s[6] shr 8, s[6] and 0xff, s[7] shr 8, s[7] and 0xff))
    }
    val loopback = s.all { it == 0 } || (s.slice(0..6).all { it == 0 } && s[7] == 1)
    if (loopback && s[7] == 1 && s.slice(0..6).all { it == 0 }) return false // ::1
    if (s.all { it == 0 }) return false // ::
    if ((s[0] and 0xff00) == 0xff00) return false // multicast
    if ((s[0] and 0xfe00) == 0xfc00) return false // fc00::/7 ULA
    if ((s[0] and 0xffc0) == 0xfe80) return false // fe80::/10
    if (s[0] == 0x2001 && s[1] == 0x0db8) return false // documentation
    if (s[0] == 0x0064 && s[1] == 0xff9b && s[2] == 0 && s[3] == 0 && s[4] == 0 && s[5] == 0) {
        val v4 = intArrayOf(s[6] shr 8, s[6] and 0xff, s[7] shr 8, s[7] and 0xff)
        if (!isPublicV4(v4)) return false // NAT64 of a non-public v4
    }
    return true
}

internal fun parseIpv4(s: String): IntArray? {
    val p = s.split('.')
    if (p.size != 4) return null
    val o = IntArray(4)
    for (i in 0..3) {
        val part = p[i]
        if (part.isEmpty() || part.length > 3 || part.any { it !in '0'..'9' }) return null
        val n = part.toInt()
        if (n > 255) return null
        o[i] = n
    }
    return o
}

internal fun parseIpv6(raw: String): IntArray? {
    var s = raw.trim().lowercase()
    if (s.startsWith("[") && s.endsWith("]")) s = s.substring(1, s.length - 1)
    val zone = s.indexOf('%')
    if (zone >= 0) s = s.substring(0, zone)
    if (s.isEmpty()) return null
    val compressAt = s.indexOf("::")
    if (compressAt >= 0 && compressAt != s.lastIndexOf("::")) return null
    val left: String
    val right: String
    if (compressAt >= 0) {
        left = s.substring(0, compressAt)
        right = s.substring(compressAt + 2)
    } else {
        left = s
        right = ""
    }
    val l = hextets(left, allowV4 = right.isEmpty()) ?: return null
    val r = hextets(right, allowV4 = true) ?: return null
    if (compressAt < 0) return if (l.size == 8) l else null
    val zeros = 8 - (l.size + r.size)
    if (zeros < 1) return null
    return l + IntArray(zeros) + r
}

private fun hextets(part: String, allowV4: Boolean): IntArray? {
    if (part.isEmpty()) return IntArray(0)
    val bits = part.split(':')
    val out = ArrayList<Int>(8)
    for ((i, b) in bits.withIndex()) {
        if (b.contains('.')) {
            if (!allowV4 || i != bits.lastIndex) return null
            val v4 = parseIpv4(b) ?: return null
            out.add((v4[0] shl 8) or v4[1])
            out.add((v4[2] shl 8) or v4[3])
        } else {
            if (b.isEmpty() || b.length > 4) return null
            val n = b.toIntOrNull(16) ?: return null
            out.add(n)
        }
    }
    return out.toIntArray()
}

/** Greedy word wrap. [measure] returns a width in the same unit as [maxW]. */
internal fun wrapLines(text: String, maxW: Float, measure: (String) -> Float): List<String> {
    val lines = ArrayList<String>()
    var line = ""
    for (w in text.split(Regex("\\s+")).filter { it.isNotEmpty() }) {
        val next = if (line.isEmpty()) w else "$line $w"
        if (line.isNotEmpty() && measure(next) > maxW) {
            lines.add(line)
            line = w
        } else {
            line = next
        }
    }
    if (line.isNotEmpty()) lines.add(line)
    return lines
}

@OptIn(ExperimentalEncodingApi::class)
internal fun dataUrlBytes(dataUrl: String): ByteArray? {
    val comma = dataUrl.indexOf(',')
    if (comma < 0) return null
    val meta = dataUrl.substring(0, comma).lowercase()
    if (!meta.startsWith("data:") || "base64" !in meta) return null
    return try {
        Base64.decode(dataUrl.substring(comma + 1).filter { !it.isWhitespace() })
    } catch (_: Exception) {
        null
    }
}
