package org.velta.kmp

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import org.velta.kmp.ui.READ_MORE_LINES
import org.velta.kmp.ui.bubbleFoldsLongText
import org.velta.kmp.ui.bubbleMaxLines
import org.velta.kmp.ui.markdownAnnotated
import org.velta.kmp.ui.messageInvites
import org.velta.kmp.ui.parseInviteLink
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** #321 step 4: the bubble markdown subset (port of app/js/markdown.js). */
class MarkdownTest {

    private val accent = Color(0xFF5AA2E6)
    private val bg = Color(0x0FF4F4F4)
    private val ink = Color(0xFFF2F2F5)

    @Test
    fun readMoreCapIsTwelveLines() {
        assertEquals(12, READ_MORE_LINES)
    }

    @Test
    fun storedOriginalShowsOnlyShowFullMessage() {
        // Plain long text keeps the Read more fold.
        assertTrue(bubbleFoldsLongText(hasHtml = false))
        assertEquals(12, bubbleMaxLines(hasHtml = false, expanded = false))
        assertEquals(Int.MAX_VALUE, bubbleMaxLines(hasHtml = false, expanded = true))
        // A stored original: unclamped, no Read more / Show less.
        assertEquals(false, bubbleFoldsLongText(hasHtml = true))
        assertEquals(Int.MAX_VALUE, bubbleMaxLines(hasHtml = true, expanded = false))
        assertEquals(Int.MAX_VALUE, bubbleMaxLines(hasHtml = true, expanded = true))
    }

    @Test
    fun boldItalicUnderlineCode() {
        val s = markdownAnnotated("**b** __u__ *i* _j_ `c`", accent, bg, ink)
        assertEquals("b u i j c", s.text)
        val spans = s.spanStyles
        assertEquals(5, spans.size)
        assertEquals(FontWeight.Bold, spans[0].item.fontWeight)
        assertEquals(TextDecoration.Underline, spans[1].item.textDecoration)
        assertEquals(true, spans[2].item.fontStyle == androidx.compose.ui.text.font.FontStyle.Italic)
        assertEquals(true, spans[3].item.fontStyle == androidx.compose.ui.text.font.FontStyle.Italic)
        assertEquals(androidx.compose.ui.text.font.FontFamily.Monospace, spans[4].item.fontFamily)
        assertEquals(bg, spans[4].item.background)
    }

    @Test
    fun linksAndBareUrlsAreAnnotated() {
        val s = markdownAnnotated("see [docs](https://velta.cc/x) and https://a.b/c", accent, bg, ink)
        assertEquals("see docs and https://a.b/c", s.text)
        val urls = s.getUrlAnnotations("URL", "https://velta.cc/x")
        assertTrue(urls.isNotEmpty(), "labeled link annotated")
        assertTrue(s.getUrlAnnotations("URL", "https://a.b/c").isNotEmpty(), "bare url annotated")
    }

    @Test
    fun quoteLineIsBarPlusDimInk() {
        // Web .msg-text blockquote: 3px accent bar, dim ink, no italic. The
        // caller picks the colors per side (in: accent+dim, out: lighter bar,
        // out-link ink); defaults fall back to accent/textColor.
        val s = markdownAnnotated("> quoted note", accent, bg, ink, quoteBar = accent, quoteInk = Color(0xFF8B8B96))
        assertEquals("▎quoted note", s.text)
        val bar = s.spanStyles.first { s.text.substring(it.start, it.end) == "▎" }
        assertEquals(accent, bar.item.color)
        val body = s.spanStyles.filter { s.text.substring(it.start, it.end) == "quoted note" }
        assertTrue(body.any { it.item.color == Color(0xFF8B8B96) }, "quote ink is the passed quoteInk")
        assertTrue(body.none { it.item.fontStyle == androidx.compose.ui.text.font.FontStyle.Italic }, "no italic")
        val o = markdownAnnotated("> quoted note", accent, bg, ink, quoteBar = Color(0xFFD9E9FA), quoteInk = Color(0xFFDFEAF6))
        val obar = o.spanStyles.first { o.text.substring(it.start, it.end) == "▎" }
        assertEquals(Color(0xFFD9E9FA), obar.item.color)
    }

    @Test
    fun hashtagsGetAccent() {
        val s = markdownAnnotated("look #Velta now", accent, bg, ink)
        assertEquals("look #Velta now", s.text)
        assertTrue(s.spanStyles.any { it.item.color == accent && s.text.substring(it.start, it.end) == "#Velta" })
    }

    @Test
    fun bulletsAndNumbers() {
        val s = markdownAnnotated("- a\n- b\n1. c", accent, bg, ink)
        assertEquals("•  a\n•  b\n1. c", s.text)
    }

    @Test
    fun bareLinksTakeTheTierRules() {
        val s = markdownAnnotated("see github.com/u/r and main.js and example.com:8080/a", accent, bg, ink)
        assertEquals("see github.com/u/r and main.js and example.com:8080/a", s.text)
        assertTrue(s.getStringAnnotations("URL", 0, s.length).any { it.item == "https://github.com/u/r" }, "tier1 path links")
        assertTrue(s.getStringAnnotations("URL", 0, s.length).any { it.item == "https://example.com:8080/a" }, "port+tail links tier1")
        assertTrue(
            s.getStringAnnotations("URL", 0, s.length).none { it.item.contains("main.js") },
            "file names never link",
        )
    }

    @Test
    fun mentionsResolveMembers() {
        val members = listOf(org.velta.kmp.ui.MentionMember(7, "Pavel", "A1B2"))
        val s = markdownAnnotated("hey @Pavel check @Pavel (A1B2)", accent, bg, ink, members)
        // Web chip: the parens are visually hidden, the code rides a space.
        assertEquals("hey @Pavel check @Pavel A1B2", s.text)
        val anns = s.getStringAnnotations("MENTION", 0, s.length)
        assertEquals(3, anns.size, "both forms resolve; the coded chip has chip + code spans")
        assertTrue(anns.all { it.item == "7" })
    }

    @Test
    fun mentionChipHidesParensAndMarksSelf() {
        val members = listOf(
            org.velta.kmp.ui.MentionMember(1, "Pavel", "A1B2"),
            org.velta.kmp.ui.MentionMember(7, "Ada", "C0FE"),
        )
        val meBg = Color(0xFF5AA2E6)
        val meInk = Color(0xFF10131A)
        val meStyle = SpanStyle(color = meInk, background = meBg, fontWeight = FontWeight.Bold)
        val s = markdownAnnotated("hi @Ada (C0FE) and @Pavel (A1B2)", accent, bg, ink, members, selfMentionStyle = meStyle)
        assertEquals("hi @Ada C0FE and @Pavel A1B2", s.text)
        val code = s.spanStyles.filter { s.text.substring(it.start, it.end).trim() == "C0FE" }
        assertTrue(code.isNotEmpty(), "code span exists")
        assertTrue(
            code.all { it.item.fontFamily == FontFamily.Monospace && it.item.fontWeight == FontWeight.Normal },
            "code is small mono, normal weight",
        )
        val self = s.spanStyles.filter { s.text.substring(it.start, it.end) == "@Pavel" }
        assertTrue(
            self.any {
                it.item.fontWeight == FontWeight.Bold && it.item.textDecoration != TextDecoration.Underline &&
                    it.item.color == meInk && it.item.background == meBg
            },
            "self-mention uses the flipped accent fill and on-accent ink without underline (mention-me)",
        )
        val other = s.spanStyles.filter { s.text.substring(it.start, it.end) == "@Ada" }
        assertTrue(
            other.any { it.item.fontWeight == FontWeight.Medium && it.item.textDecoration == null },
            "others are medium, no underline",
        )
    }

    @Test
    fun inviteLinksGetInviteAnnotation() {
        val fp = "A".repeat(40)
        val s = markdownAnnotated("join: https://velta.cc/join/#$fp", accent, bg, ink)
        // The annotation carries the CANONICAL i.delta.chat link — the core
        // only parses that scheme, mirrors are normalized before the join.
        assertTrue(
            s.getStringAnnotations("INVITE", 0, s.length).any { it.item == "https://i.delta.chat/#$fp" },
            "invite annotated with the canonical link",
        )
        assertTrue(
            s.getStringAnnotations("URL", 0, s.length).none { it.item.endsWith(fp) },
            "not a plain URL",
        )
    }

    @Test
    fun inviteParseCanonicalizesAndValidates() {
        val fp = "0123456789abcdef0123456789abcdef01234567"
        // Native scheme passes through; junk fingerprints are rejected
        // (invites.js requires 40-hex on BOTH forms).
        assertEquals("openpgp4fpr:$fp", parseInviteLink("openpgp4fpr:$fp"))
        assertNull(parseInviteLink("openpgp4fpr:junk"))
        // Mirror hosts canonicalize onto i.delta.chat before the join.
        assertEquals(
            "https://i.delta.chat/#$fp&g=Chat+RU",
            parseInviteLink("https://velta.cc/#$fp&g=Chat+RU"),
        )
        assertEquals("https://i.delta.chat/#$fp", parseInviteLink("HTTPS://i.gluek.info/#$fp"))
        // 40-hex on a NON-invite host stays a plain link (git permalinks!).
        assertNull(parseInviteLink("https://github.com/a/b/commit/$fp"))
        // ?invite= unwrapping: percent-only decode ('+' stays literal, the
        // core's qr.rs reads it as space at the param level).
        assertEquals(
            "https://i.delta.chat/#$fp&g=Chat+RU",
            parseInviteLink(
                "https://velta.cc/join/?invite=" +
                    "https%3A%2F%2Fi.delta.chat%2F%23$fp%26g%3DChat%2BRU",
            ),
        )
        // Malformed escapes don't crash — kept raw, no 40-hex match, null.
        assertNull(parseInviteLink("https://velta.cc/join/?invite=%zz"))
    }

    @Test
    fun mdLinkInvitesStayAnchors() {
        val fp = "A".repeat(40)
        val s = markdownAnnotated("[join](https://velta.cc/#$fp)", accent, bg, ink)
        assertEquals(0, s.getStringAnnotations("INVITE", 0, s.length).size, "no card for md-links")
        assertEquals(1, s.getStringAnnotations("URL", 0, s.length).size, "plain anchor instead")
    }

    @Test
    fun nonHttpsIsNeverALink() {
        val s = markdownAnnotated("ftp://x [x](javascript:alert(1))", accent, bg, ink)
        assertEquals(0, s.getUrlAnnotations("URL", "javascript:alert(1)").size)
        assertEquals("[x](javascript:alert(1))", s.text.substringAfter("ftp://x "))
    }

    @Test
    fun httpLinksAndTrimmedPunctuation() {
        val s = markdownAnnotated("see https://x.com. and http://a.b/c", accent, bg, ink)
        assertEquals("see https://x.com. and http://a.b/c", s.text)
        assertTrue(s.getUrlAnnotations("URL", "https://x.com").isNotEmpty(), "trailing dot stays outside")
        assertTrue(s.getUrlAnnotations("URL", "http://a.b/c").isNotEmpty(), "http links")
    }

    @Test
    fun hashtagRulesRejectNumbersAndGluedTags() {
        val s = markdownAnnotated("C# #123 ##no a#b #Velta", accent, bg, ink)
        val tags = s.getStringAnnotations("HASHTAG", 0, s.length).map { it.item }
        assertEquals(listOf("#Velta"), tags)
    }

    @Test
    fun quoteBlocksPlusBulletsAndNestedEmphasis() {
        val members = listOf(org.velta.kmp.ui.MentionMember(7, "Pavel", "A1B2"))
        val s = markdownAnnotated("> hi\n+ item\n**@Pavel** *`code`*", accent, bg, ink, members)
        assertTrue(s.text.startsWith("▎hi\n•  item\n"))
        assertTrue(s.getStringAnnotations("MENTION", 0, s.length).any { it.item == "7" })
        assertTrue(s.getStringAnnotations("CODE", 0, s.length).any { it.item == "code" })
        assertTrue(s.spanStyles.any { it.item.fontWeight == FontWeight.Bold && s.text.substring(it.start, it.end).contains("@Pavel") })
    }

    @Test
    fun relayAndProxyLinksBecomeChips() {
        val s = markdownAnnotated(
            "join https://relay.example/i/Tok_en-1234. and velta://proxy?h=proxy.example.org&p=1080",
            accent, bg, ink,
        )
        assertTrue(s.text.contains("Relay invite: relay.example"), s.text)
        assertTrue(s.text.contains("SOCKS5 proxy: proxy.example.org:1080"), s.text)
        assertTrue("Tok_en" !in s.text, s.text)
        assertEquals(0, s.getStringAnnotations("URL", 0, s.length).size)
        val http = markdownAnnotated("http://relay.example/i/Tok_en-1234 https://relay.example/i/short", accent, bg, ink)
        assertTrue("Relay invite:" !in http.text)
        assertTrue(http.getStringAnnotations("URL", 0, http.length).isNotEmpty())
        val labeled = markdownAnnotated("[label](https://relay.example/i/Tok_en-1234)", accent, bg, ink)
        assertEquals("Relay invite: relay.example", labeled.text)
        assertEquals(0, labeled.getStringAnnotations("URL", 0, labeled.length).size)
        val ws = markdownAnnotated("see velta://ws?u=wss://x.example/cm", accent, bg, ink)
        assertTrue("velta://ws" in ws.text)
        val cards = messageInvites(
            "https://relay.example/i/short https://relay.example/i/Tok_en-1234 " +
                "velta://proxy velta://proxy?h=a.example&p=1 velta://proxy?h=b.example&p=2",
        )
        assertEquals("relay.example", cards.relay?.host)
        assertEquals("a.example", cards.socks?.host)
        assertNull(messageInvites("velta://ws?u=wss://x.example/y").socks)
    }

    @Test
    fun hugePortIsNotABareLink() {
        val s = markdownAnnotated("see example.com:99999/a", accent, bg, ink)
        assertTrue(s.getStringAnnotations("URL", 0, s.length).none { it.item.contains("99999") })
    }

    @Test
    fun dashOfferHidesExplainerAndTicket() {
        val ticket = "VXFER1:eyJ2IjoxLCJoYXNoIjoiY2RjZGNkY2RjZGNkY2RjZGNkY2RjZGNkY2RjZGNkY2RjZGNkY2RjZGNkY2RjZGNkY2RjZGNkY2RjZGNkY2RjZCIsInNpemUiOjcwMDAwMDAsIm5hbWUiOiJmaWxtLm1wNCJ9"
        val text = "📦 film.mp4 (6.7 MB) was sent with Velta Dash, which sends files up to 2 GB straight between Velta apps.\nOpen it in Velta, or learn more at https://velta.cc/dash\n$ticket"
        val s = markdownAnnotated(text, accent, bg, ink)
        assertEquals("📎 film.mp4 · 6.7 MB", s.text)
        assertTrue(s.getStringAnnotations("URL", 0, s.length).isEmpty())
        // Newer sends ride the ticket inside the dash-page link's fragment.
        val linked = "📦 film.mp4 (6.7 MB) was sent with Velta Dash, which sends files up to 2 GB straight between Velta apps.\nOpen it in Velta, or get the file here: https://velta.cc/dash/#transfer=$ticket"
        val sl = markdownAnnotated(linked, accent, bg, ink)
        assertEquals("📎 film.mp4 · 6.7 MB", sl.text)
        assertTrue(sl.getStringAnnotations("URL", 0, sl.length).isEmpty())
        val beam = "Offering Screenshot_1.jpg (576.7 KB) — open \"Velta Beam\" to receive\n$ticket"
        assertEquals("📎 film.mp4 · 6.7 MB", markdownAnnotated(beam, accent, bg, ink).text)
    }

    @Test
    fun dashMentionKeepsThePostText() {
        // A release post that only points at the dash page is ordinary text:
        // the bubble must not collapse it to the "Velta Dash" placeholder
        // (the web bubble never does; only real tickets draw the card).
        val post = "Что нового в Velta к версии v1.5.14\n" +
            "• Velta Dash карточки в чате теперь за пределами Velta выглядят как линки на velta.cc/dash,\n" +
            "• исправлены мелкие баги.\n" +
            "Скачать: https://github.com/pbuzdin/velta/releases/tag/v1.5.14"
        assertEquals(post, markdownAnnotated(post, accent, bg, ink).text)
        // The post's links stay clickable.
        assertTrue(
            markdownAnnotated(post, accent, bg, ink)
                .getStringAnnotations("URL", 0, post.length)
                .any { it.item.contains("github.com/pbuzdin/velta/releases") },
        )
    }
}

/** AnnotatedString.getUrlAnnotations exists on newer Compose; provide a
 * helper matching the annotation scope when not present. */
private fun androidx.compose.ui.text.AnnotatedString.getUrlAnnotations(
    annotation: String,
    value: String,
): List<androidx.compose.ui.text.AnnotatedString.Range<String>> =
    getStringAnnotations(annotation, 0, length).filter { it.item == value }
