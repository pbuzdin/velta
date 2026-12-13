package org.velta.kmp.ui

import java.io.BufferedInputStream
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.net.IDN
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.net.URI
import java.util.Base64
import java.util.zip.GZIPInputStream
import javax.net.ssl.SNIHostName
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocket
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob

/**
 * fetch_link_preview (lib.rs). HTTPS only, 10s, body 256 KB, image 512 KB,
 * at most 3 redirects. A direct fetch resolves first and connects only when
 * EVERY address is public — it does not connect and filter after.
 * socks5 / socks5h / http proxies are used; the target name is sent to the
 * proxy and is not resolved here (socks5h must not be). Any other scheme
 * returns null and does not fall back to a direct fetch.
 */

private val cache = LinkPreviewCache(CoroutineScope(SupervisorJob() + Dispatchers.IO))

/** Time budget of one request, like the web fetch's 10 s. */
private const val FETCH_BUDGET_NS = 10_000_000_000L

actual fun cachedLinkPreview(url: String): LinkPreview? = cache.cached(url)

actual fun linkPreviewCacheHas(url: String): Boolean = cache.has(url)

actual suspend fun fetchLinkPreview(url: String, proxy: String?): LinkPreview? {
    if (!url.startsWith("https://")) return null
    return cache.get(url) { runCatching { fetchBlocking(url, proxy) }.getOrNull() }
}

private fun fetchBlocking(url: String, proxy: String?): LinkPreview? {
    val gate = classifyLinkProxy(proxy)
    if (gate is LinkProxy.Reject) return null
    val page = fetchDocument(url, gate, PREVIEW_BODY_CAP, redirectsLeft = 3) ?: return null
    val fields = extractPreviewFields(page)
    var image: String? = null
    val img = fields.image
    if (img != null && img.startsWith("https://") && previewImageUrlOk(img)) {
        val got = fetchDocument(img, gate, PREVIEW_IMAGE_CAP, redirectsLeft = 3, image = true)
        if (got != null) {
            val bytes = dataUrlBytes(got) // image path returns a data URL, not html
            if (bytes != null && !imageIsIcon(bytes)) image = got
        }
    }
    val title = fields.title
    val description = fields.description
    if (title == null && description == null && image == null) return null
    return LinkPreview(title, description, image)
}

/** HTML, or a data URL when [image] is set. A non-image body or an over-cap image returns null. */
private fun fetchDocument(
    start: String,
    proxy: LinkProxy,
    cap: Int,
    redirectsLeft: Int,
    image: Boolean = false,
): String? {
    var url = start
    var left = redirectsLeft
    while (true) {
        val got = getOnce(url, proxy, cap, image) ?: return null
        if (got.code in 300..399) {
            if (left <= 0) return null
            val loc = got.location ?: return null
            val next = try {
                URI(url).resolve(loc.trim()).toString()
            } catch (_: Exception) {
                return null
            }
            if (!next.startsWith("https://")) return null
            left -= 1
            url = next
            continue
        }
        if (got.code !in 200..299) return null
        return if (image) got.dataUrl else got.text
    }
}

private class Got(val code: Int, val location: String?, val text: String?, val dataUrl: String?)

private fun getOnce(url: String, proxy: LinkProxy, cap: Int, image: Boolean): Got? {
    // One budget for the whole request, headers and body alike. Connecting
    // and the handshake have their own bounds; this one stops a server that
    // keeps the connection open by trickling.
    val deadline = System.nanoTime() + FETCH_BUDGET_NS
    val uri = try {
        URI(url)
    } catch (_: Exception) {
        return null
    }
    if (!uri.scheme.equals("https", ignoreCase = true)) return null
    val host = uri.host ?: return null
    if (host.isEmpty()) return null
    val port = if (uri.port == -1) 443 else uri.port
    val path = buildString {
        append(if (uri.rawPath.isNullOrEmpty()) "/" else uri.rawPath)
        if (uri.rawQuery != null) {
            append('?')
            append(uri.rawQuery)
        }
    }
    val sock = try {
        when (proxy) {
            LinkProxy.Direct -> connectPublic(host, port)
            is LinkProxy.Socks -> socksTunnel(proxy, host, port)
            is LinkProxy.Http -> httpTunnel(proxy, host, port)
            LinkProxy.Reject -> return null
        }
    } catch (_: Exception) {
        return null
    }
    sock.soTimeout = 10_000
    try {
        val ssl = tls(sock, host, port)
        val out = ssl.outputStream
        val hostHeader = if (port == 443) host else "$host:$port"
        val req = "GET $path HTTP/1.1\r\n" +
            "Host: $hostHeader\r\n" +
            "User-Agent: $PREVIEW_UA\r\n" +
            "Accept: ${if (image) "image/*,*/*" else "text/html,application/xhtml+xml,*/*"}\r\n" +
            "Accept-Encoding: identity\r\n" +
            "Connection: close\r\n\r\n"
        out.write(req.toByteArray(Charsets.ISO_8859_1))
        out.flush()
        val input = DeadlineInputStream(BufferedInputStream(ssl.inputStream), deadline)
        val status = readLine(input)
        val code = status.split(' ').getOrNull(1)?.toIntOrNull() ?: return null
        val headers = LinkedHashMap<String, String>()
        while (true) {
            val line = readLine(input)
            if (line.isEmpty()) break
            val colon = line.indexOf(':')
            if (colon <= 0) continue
            val name = line.substring(0, colon).trim().lowercase()
            if (name !in headers) headers[name] = line.substring(colon + 1).trim()
        }
        val location = headers["location"]
        val length = headers["content-length"]?.toLongOrNull()
        val chunked = headers["transfer-encoding"]?.lowercase()?.contains("chunked") == true
        val gzip = headers["content-encoding"]?.lowercase()?.contains("gzip") == true
        if (image) {
            if (code !in 200..299) return Got(code, location, null, null)
            val mime = headers["content-type"]?.substringBefore(';')?.trim()?.lowercase().orEmpty()
            if (!mime.startsWith("image/")) return null
            val raw = readBody(input, cap, length, chunked, rejectOverflow = true) ?: return null
            val bytes = if (gzip) gunzip(raw, cap) ?: return null else raw
            if (bytes.size > cap) return null
            val data = "data:$mime;base64,${Base64.getEncoder().encodeToString(bytes)}"
            return Got(code, location, null, data)
        }
        if (code in 300..399) return Got(code, location, null, null)
        val raw = readBody(input, PREVIEW_BODY_CAP, length, chunked, rejectOverflow = false) ?: return null
        val bytes = if (gzip) gunzip(raw, PREVIEW_BODY_CAP) ?: raw else raw
        return Got(code, location, bytes.toString(Charsets.UTF_8), null)
    } catch (_: Exception) {
        return null
    } finally {
        try {
            sock.close()
        } catch (_: Exception) {
        }
    }
}

/** Resolve, refuse unless every address is public, then connect to one of them. */
private fun connectPublic(host: String, port: Int): Socket {
    val addrs = publicAddresses(host)
    var last: Exception? = null
    for (addr in addrs) {
        try {
            val sock = Socket()
            sock.connect(InetSocketAddress(addr, port), 10_000)
            return sock
        } catch (e: Exception) {
            last = e
        }
    }
    throw last ?: java.io.IOException("no address")
}

private fun publicAddresses(host: String): List<InetAddress> {
    if (parseIpv4(host) != null || parseIpv6(host) != null) {
        if (!isPublicIp(host)) throw java.io.IOException("not public")
        return listOf(literalAddress(host))
    }
    val all = InetAddress.getAllByName(host)
    if (all.isEmpty() || all.any { it.hostAddress?.let(::isPublicIp) != true }) {
        throw java.io.IOException("not public")
    }
    return all.toList()
}

private fun literalAddress(host: String): InetAddress {
    val v4 = parseIpv4(host)
    if (v4 != null) {
        return InetAddress.getByAddress(ByteArray(4) { v4[it].toByte() })
    }
    val v6 = parseIpv6(host) ?: throw java.io.IOException("ip")
    val bytes = ByteArray(16)
    for (i in 0..7) {
        bytes[i * 2] = (v6[i] shr 8).toByte()
        bytes[i * 2 + 1] = (v6[i] and 0xff).toByte()
    }
    return InetAddress.getByAddress(bytes)
}

/** socks5h sends the target as a domain name; socks5 resolves locally first. */
private fun socksTunnel(proxy: LinkProxy.Socks, destHost: String, destPort: Int): Socket {
    val sock = Socket()
    sock.connect(InetSocketAddress(proxy.host, proxy.port), 10_000)
    sock.soTimeout = 10_000
    val out = sock.getOutputStream()
    val inp = sock.getInputStream()
    if (proxy.user != null) {
        out.write(byteArrayOf(5, 2, 0, 2))
    } else {
        out.write(byteArrayOf(5, 1, 0))
    }
    out.flush()
    val greet = readN(inp, 2)
    if (greet[0] != 5.toByte()) error("socks")
    when (greet[1].toInt() and 0xff) {
        0 -> Unit
        2 -> {
            val user = (proxy.user ?: "").toByteArray(Charsets.UTF_8)
            val pass = (proxy.pass ?: "").toByteArray(Charsets.UTF_8)
            if (user.size > 255 || pass.size > 255) error("socks auth")
            out.write(byteArrayOf(1, user.size.toByte()))
            out.write(user)
            out.write(byteArrayOf(pass.size.toByte()))
            out.write(pass)
            out.flush()
            val auth = readN(inp, 2)
            if (auth[1] != 0.toByte()) error("socks auth")
        }
        else -> error("socks method")
    }
    val req = ByteArrayOutputStream()
    if (proxy.remoteDns) {
        val name = destHost.toByteArray(Charsets.UTF_8)
        if (name.isEmpty() || name.size > 255) error("socks host")
        req.write(byteArrayOf(5, 1, 0, 3, name.size.toByte()))
        req.write(name)
    } else {
        val raw = publicAddresses(destHost).first().address
        req.write(byteArrayOf(5, 1, 0, if (raw.size == 4) 1 else 4))
        req.write(raw)
    }
    req.write(byteArrayOf((destPort shr 8).toByte(), (destPort and 0xff).toByte()))
    out.write(req.toByteArray())
    out.flush()
    val hdr = readN(inp, 4)
    if ((hdr[1].toInt() and 0xff) != 0) error("socks connect")
    when (hdr[3].toInt() and 0xff) {
        1 -> readN(inp, 4)
        4 -> readN(inp, 16)
        3 -> {
            val n = inp.read()
            if (n < 0) error("socks")
            readN(inp, n)
        }
        else -> error("socks atyp")
    }
    readN(inp, 2)
    return sock
}

private fun httpTunnel(proxy: LinkProxy.Http, destHost: String, destPort: Int): Socket {
    val sock = Socket()
    sock.connect(InetSocketAddress(proxy.host, proxy.port), 10_000)
    sock.soTimeout = 10_000
    val auth = if (proxy.user != null) {
        val token = Base64.getEncoder().encodeToString("${proxy.user}:${proxy.pass ?: ""}".toByteArray(Charsets.UTF_8))
        "Proxy-Authorization: Basic $token\r\n"
    } else {
        ""
    }
    val req = "CONNECT $destHost:$destPort HTTP/1.1\r\nHost: $destHost:$destPort\r\n$auth\r\n"
    val out = sock.getOutputStream()
    out.write(req.toByteArray(Charsets.ISO_8859_1))
    out.flush()
    val input = sock.getInputStream()
    val status = readLine(input)
    if (!status.startsWith("HTTP/1.") || status.split(' ').getOrNull(1) != "200") error("proxy")
    while (true) {
        if (readLine(input).isEmpty()) break
    }
    return sock
}

private fun tls(sock: Socket, host: String, port: Int): SSLSocket {
    val factory = SSLContext.getDefault().socketFactory
    val ssl = factory.createSocket(sock, host, port, true) as SSLSocket
    val params = ssl.sslParameters
    val ascii = try {
        IDN.toASCII(host)
    } catch (_: Exception) {
        host
    }
    if (parseIpv4(ascii) == null && parseIpv6(host) == null) {
        try {
            params.serverNames = listOf(SNIHostName(ascii))
        } catch (_: Exception) {
        }
    }
    params.endpointIdentificationAlgorithm = "HTTPS"
    ssl.sslParameters = params
    ssl.startHandshake()
    return ssl
}

private fun readBody(
    input: InputStream,
    cap: Int,
    contentLength: Long?,
    chunked: Boolean,
    rejectOverflow: Boolean,
): ByteArray? {
    if (contentLength != null && contentLength > cap) return if (rejectOverflow) null else readUpTo(input, cap)
    if (chunked) return readChunked(input, cap, rejectOverflow)
    val exact = contentLength?.toInt()
    if (exact != null) return readN(input, exact)
    return readUpTo(input, if (rejectOverflow) cap + 1 else cap).let { bytes ->
        if (rejectOverflow && bytes.size > cap) null else bytes
    }
}

private fun readChunked(input: InputStream, cap: Int, rejectOverflow: Boolean): ByteArray? {
    val out = ByteArrayOutputStream()
    while (out.size() <= cap) {
        val line = readLine(input)
        val size = line.substringBefore(';').trim().toIntOrNull(16) ?: return null
        if (size == 0) return out.toByteArray()
        if (out.size() + size > cap) return if (rejectOverflow) null else {
            val room = cap - out.size()
            if (room > 0) out.write(readN(input, room))
            out.toByteArray()
        }
        out.write(readN(input, size))
        readLine(input)
    }
    return if (rejectOverflow) null else out.toByteArray()
}

private fun readUpTo(input: InputStream, max: Int): ByteArray {
    val out = ByteArrayOutputStream()
    val tmp = ByteArray(8192)
    while (out.size() < max) {
        val n = input.read(tmp, 0, minOf(tmp.size, max - out.size()))
        if (n < 0) break
        if (n == 0) break
        out.write(tmp, 0, n)
    }
    return out.toByteArray()
}

private fun readN(input: InputStream, n: Int): ByteArray {
    val buf = ByteArray(n)
    var off = 0
    while (off < n) {
        val r = input.read(buf, off, n - off)
        if (r < 0) error("eof")
        off += r
    }
    return buf
}

private fun readLine(input: InputStream): String {
    val buf = ByteArrayOutputStream()
    while (buf.size() < 8192) {
        val b = input.read()
        if (b < 0 || b == '\n'.code) break
        if (b != '\r'.code) buf.write(b)
    }
    return buf.toString(Charsets.ISO_8859_1)
}

private fun gunzip(raw: ByteArray, cap: Int): ByteArray? = try {
    GZIPInputStream(ByteArrayInputStream(raw)).use { gz -> readUpTo(gz, cap) }
} catch (_: Exception) {
    null
}

/** Where the baked card is written for the core to read. Null where there is none. */
internal expect fun previewTempDir(): java.io.File?

actual fun savePreviewJpeg(bytes: ByteArray): String? = runCatching {
    val dir = previewTempDir()?.apply { mkdirs() }?.takeIf { it.isDirectory } ?: return null
    val dayAgo = System.currentTimeMillis() - 24 * 3600_000L
    dir.listFiles()?.forEach { f -> if (f.lastModified() < dayAgo) f.delete() }
    val out = java.io.File(dir, "lp-${System.currentTimeMillis()}.jpg")
    out.writeBytes(bytes)
    out.absolutePath
}.getOrNull()

actual fun deletePreviewJpeg(path: String) {
    runCatching {
        val dir = previewTempDir()?.canonicalFile ?: return
        val file = java.io.File(path).canonicalFile
        if (file.parentFile == dir) file.delete()
    }
}

/**
 * Reads past [deadlineNanos] fail like a timeout. soTimeout bounds one
 * wait; without this a server that trickles a byte at a time holds the
 * thread for as long as it likes (the web fetch is 10 s in total).
 */
internal class DeadlineInputStream(
    input: InputStream,
    private val deadlineNanos: Long,
    private val now: () -> Long = System::nanoTime,
) : java.io.FilterInputStream(input) {
    private fun check() {
        if (now() > deadlineNanos) throw java.net.SocketTimeoutException("link preview: over the time budget")
    }

    override fun read(): Int {
        check()
        return `in`.read()
    }

    override fun read(b: ByteArray, off: Int, len: Int): Int {
        check()
        return `in`.read(b, off, len)
    }
}
