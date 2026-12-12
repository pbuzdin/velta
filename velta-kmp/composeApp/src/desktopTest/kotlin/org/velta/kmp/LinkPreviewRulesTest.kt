package org.velta.kmp

import org.velta.kmp.ui.cycleLinkPreviewOverride
import org.velta.kmp.ui.effectiveLinkPreview
import org.velta.kmp.ui.fetchablePreviewUrl
import org.velta.kmp.ui.firstLink
import org.velta.kmp.ui.hostOf
import org.velta.kmp.ui.imageIsIcon
import org.velta.kmp.ui.isPublicIp
import org.velta.kmp.ui.jpegDims
import org.velta.kmp.ui.linkPreviewChatKey
import org.velta.kmp.ui.linkPreviewMenuToken
import org.velta.kmp.ui.linkPreviewModeOf
import org.velta.kmp.ui.linkPreviewStored
import org.velta.kmp.ui.parseLinkPreviewChats
import org.velta.kmp.ui.pngDims
import org.velta.kmp.ui.previewImageUrlOk
import org.velta.kmp.ui.receiveFetchesPreview
import org.velta.kmp.ui.senderPreviewUrl
import org.velta.kmp.ui.writeLinkPreviewChats
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** link-preview.js storage and the lib.rs public-IP / icon gates. */
class LinkPreviewRulesTest {
    private val fp = "0123456789abcdef0123456789abcdef01234567"
    private val invite = "https://i.delta.chat/#$fp"
    private val relay = "https://relay.example/i/Tok_en-1234"
    private val page = "https://example.com/a"

    @Test
    fun modeLegacyValues() {
        assertEquals("off", linkPreviewModeOf(null))
        assertEquals("off", linkPreviewModeOf(""))
        assertEquals("off", linkPreviewModeOf("0"))
        assertEquals("off", linkPreviewModeOf("junk"))
        assertEquals("picture", linkPreviewModeOf("picture"))
        assertEquals("fetch", linkPreviewModeOf("fetch"))
        assertEquals("fetch", linkPreviewModeOf("1"))
        assertEquals("fetch", linkPreviewModeOf("on"))
        assertNull(linkPreviewStored("off"))
        assertNull(linkPreviewStored(null))
        assertEquals("fetch", linkPreviewStored("1"))
        assertEquals("fetch", linkPreviewStored("on"))
        assertEquals("picture", linkPreviewStored("picture"))
        assertEquals("lp-fetch", linkPreviewMenuToken(null, "fetch"))
        assertEquals("lp-off", linkPreviewMenuToken(null, "off"))
        assertEquals("lp-picture", linkPreviewMenuToken("picture", "off"))
    }

    @Test
    fun perChatKeyFollowsDrawerAndPurgesBareIds() {
        assertEquals("2:9", linkPreviewChatKey(2, 9))
        assertEquals("picture", effectiveLinkPreview("picture", emptyMap(), 2, 9))
        assertEquals("fetch", effectiveLinkPreview("off", mapOf("2:9" to "1"), 2, 9))
        assertEquals("fetch", effectiveLinkPreview("off", mapOf("2:9" to "on"), 2, 9))
        assertEquals("off", effectiveLinkPreview("off", mapOf("9" to "fetch"), 2, 9))
        val written = writeLinkPreviewChats(
            mapOf("9" to "fetch", "2:9" to "off"),
            accountId = 2,
            chatId = 9,
            mode = "picture",
            global = "off",
        )
        val parsed = parseLinkPreviewChats(written)
        assertEquals(mapOf("2:9" to "picture"), parsed)
        val cleared = parseLinkPreviewChats(
            writeLinkPreviewChats(parsed, 2, 9, mode = "off", global = "off"),
        )
        assertTrue(cleared.isEmpty())
        // global off + follow-drawer skips the "off" step, which would store nothing
        assertEquals("picture", cycleLinkPreviewOverride(null, "off"))
        assertEquals("picture", cycleLinkPreviewOverride("off", "off"))
        assertNull(cycleLinkPreviewOverride("fetch", "fetch"))
        val sameAsDrawer = parseLinkPreviewChats(
            writeLinkPreviewChats(mapOf("2:9" to "picture"), 2, 9, mode = "picture", global = "picture"),
        )
        assertNull(sameAsDrawer["2:9"])
    }

    @Test
    fun firstLinkPrefersMarkdownAndSkipsInvites() {
        assertEquals(page, firstLink("see $page and https://other.example/b"))
        assertEquals("https://b.example/y", firstLink("see $page [lab](https://b.example/y)"))
        assertEquals("http://example.com/a", firstLink("http://example.com/a"))
        assertEquals(invite, firstLink("$invite https://example.com/later"))
        assertNull(fetchablePreviewUrl("$invite https://example.com/later"))
        assertEquals("evil.example", hostOf("https://example.com@evil.example/path"))
        assertNull(fetchablePreviewUrl("https://deltachat.id/ada"))
        assertEquals("https://id.deltachat.id/ada", fetchablePreviewUrl("https://id.deltachat.id/ada"))
        assertNull(fetchablePreviewUrl(relay))
        assertNull(fetchablePreviewUrl("https://localhost/x"))
        assertNull(fetchablePreviewUrl("http://example.com/a"))
        assertEquals(page, fetchablePreviewUrl("hello $page"))
    }

    @Test
    fun senderPreviewUrlGates() {
        assertEquals(page, senderPreviewUrl("see $page", enabled = true, hasFile = false, dismissed = null))
        assertNull(senderPreviewUrl("see $page", enabled = false, hasFile = false, dismissed = null))
        assertNull(senderPreviewUrl("see $page", enabled = true, hasFile = true, dismissed = null))
        assertNull(senderPreviewUrl("see $page", enabled = true, hasFile = false, dismissed = page))
        assertEquals(page, senderPreviewUrl("see $page", enabled = true, hasFile = false, dismissed = "https://other.example/z"))
        assertNull(senderPreviewUrl("https://localhost/x", enabled = true, hasFile = false, dismissed = null))
        assertNull(senderPreviewUrl("http://example.com/a", enabled = true, hasFile = false, dismissed = null))
        assertNull(senderPreviewUrl(invite, enabled = true, hasFile = false, dismissed = null))
        assertNull(senderPreviewUrl("https://deltachat.id/ada", enabled = true, hasFile = false, dismissed = null))
        assertNull(senderPreviewUrl(relay, enabled = true, hasFile = false, dismissed = null))
    }

    @Test
    fun receiveFetchesPreview() {
        assertTrue(receiveFetchesPreview("text", "hello $page"))
        assertTrue(receiveFetchesPreview("text", ""))
        assertTrue(receiveFetchesPreview(null, ""))
        assertFalse(receiveFetchesPreview("image", "hello $page"))
        assertFalse(receiveFetchesPreview("Text", "hello $page"))
        assertFalse(receiveFetchesPreview("text", "open https://velta.cc/dash"))
        assertFalse(receiveFetchesPreview("text", "VXFER-RESEND: again"))
    }

    @Test
    fun publicIpCases() {
        val bad = listOf(
            "127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1",
            "169.254.169.254", "0.0.0.0", "100.64.0.1", "100.127.255.255", "198.18.0.1",
            "198.19.1.1", "224.0.0.1", "255.255.255.255", "240.0.0.1",
            "192.0.2.1", "198.51.100.1", "203.0.113.1", "192.0.0.1",
            "::1", "::", "fe80::1", "fc00::1", "fd12:3456::1", "ff02::1",
            "::ffff:127.0.0.1", "::ffff:10.0.0.1", "64:ff9b::7f00:1", "2001:db8::1",
            "not-an-ip",
        )
        for (ip in bad) assertFalse(isPublicIp(ip), ip)
        val good = listOf(
            "93.184.216.34", "8.8.8.8", "1.1.1.1", "172.32.0.1", "100.128.0.1",
            "2606:4700::1111", "::ffff:8.8.8.8", "64:ff9b::808:808",
        )
        for (ip in good) assertTrue(isPublicIp(ip), ip)
    }

    @Test
    fun iconUrlAndDimensions() {
        assertFalse(previewImageUrlOk("https://habr.com/img/favicons/apple-touch-icon-120.png"))
        assertFalse(previewImageUrlOk("https://x.example/favicon.ico"))
        assertFalse(previewImageUrlOk("https://x.example/favicon.png?v=2"))
        assertFalse(previewImageUrlOk("https://x.example/img/logo.png"))
        assertTrue(previewImageUrlOk("https://habr.com/share/publication/1107896/c64edba6/"))
        assertTrue(previewImageUrlOk("https://x.example/photos/cat.jpg"))
        assertTrue(previewImageUrlOk("https://x.example/blog/why-logos-are-hard"))
        assertTrue(previewImageUrlOk("https://catalog.example/p/1"))

        val square = png(120, 120)
        assertEquals(120 to 120, pngDims(square))
        assertTrue(imageIsIcon(square))
        val wide = png(1200, 630)
        assertEquals(1200 to 630, pngDims(wide))
        assertFalse(imageIsIcon(wide))
        assertTrue(imageIsIcon(png(256, 256)))
        assertFalse(imageIsIcon(png(257, 257)))
        assertFalse(imageIsIcon(png(100, 200)))

        val jpeg = byteArrayOf(
            0xFF.toByte(), 0xD8.toByte(), 0xFF.toByte(), 0xC0.toByte(),
            0x00, 0x0B, 0x08, 0x00, 0x78, 0x00, 0x78,
        )
        assertEquals(120 to 120, jpegDims(jpeg))
        assertTrue(imageIsIcon(jpeg))
        assertFalse(imageIsIcon("not an image".encodeToByteArray()))
    }

    private fun png(w: Int, h: Int): ByteArray {
        val b = ByteArray(24)
        byteArrayOf(0x89.toByte(), 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a).copyInto(b)
        b[11] = 13
        "IHDR".encodeToByteArray().copyInto(b, 12)
        putBe(b, 16, w)
        putBe(b, 20, h)
        return b
    }

    private fun putBe(b: ByteArray, at: Int, v: Int) {
        b[at] = (v ushr 24).toByte()
        b[at + 1] = (v ushr 16).toByte()
        b[at + 2] = (v ushr 8).toByte()
        b[at + 3] = v.toByte()
    }
}
