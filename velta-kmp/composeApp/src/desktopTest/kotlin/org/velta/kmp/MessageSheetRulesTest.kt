package org.velta.kmp

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.serialization.json.Json
import org.velta.kmp.core.MessageObject
import org.velta.kmp.ui.DeleteChoice
import org.velta.kmp.ui.ReactionChip
import org.velta.kmp.ui.ReactionNote
import org.velta.kmp.ui.SHEET_REACTIONS
import org.velta.kmp.ui.SheetAction
import org.velta.kmp.ui.SheetAction.*
import org.velta.kmp.ui.SheetChat
import org.velta.kmp.ui.SheetContext
import org.velta.kmp.ui.canDeleteForAll
import org.velta.kmp.ui.canEditMsg
import org.velta.kmp.ui.deleteConfirmChoices
import org.velta.kmp.ui.selectionFragment
import org.velta.kmp.ui.deletedMessageActions
import org.velta.kmp.ui.formatServerUrl
import org.velta.kmp.ui.messageInfoStateKeys
import org.velta.kmp.ui.messageSheetActions
import org.velta.kmp.ui.messageSheetRows
import org.velta.kmp.ui.MAX_REACTION_NOTE_CHARS
import org.velta.kmp.ui.MAX_REACTION_WIRE_BYTES
import org.velta.kmp.ui.REACTION_NOTE_NBSP
import org.velta.kmp.ui.clampReactionNote
import org.velta.kmp.ui.encodeReactionWithNote
import org.velta.kmp.ui.myReaction
import org.velta.kmp.ui.myReactionNote
import org.velta.kmp.ui.reactionNoteBudget
import org.velta.kmp.ui.sanitizeReactionNote
import org.velta.kmp.ui.splitReactionChip
import org.velta.kmp.ui.reactionChips
import org.velta.kmp.ui.reactionChipLabel
import org.velta.kmp.ui.reactionToggle
import org.velta.kmp.ui.sheetLinks
import org.velta.kmp.ui.sheetOrder
import org.velta.kmp.ui.shownReactions
import org.velta.kmp.ui.stripTrackingUrl

/**
 * #334 step 5: the phone message sheet rules, vectors taken from stable
 * (chat-view.js _msgContextMenu, ui.js messageSheetRows /
 * deleteConfirmChoices / buildReactionRow, reactions.js, msg-edit.js,
 * admin-group.js, trackers.js, format.js).
 */
class MessageSheetRulesTest {

    private fun msg(
        fromId: Long = 2,
        viewType: String = "Text",
        text: String = "hello",
        file: String? = null,
        downloadState: String? = "Done",
        isPinned: Boolean = false,
        hasHtml: Boolean = false,
        isInfo: Boolean = false,
        state: Int = 16,
        showPadlock: Boolean = true,
    ) = MessageObject(
        id = 42, chatId = 10, fromId = fromId, text = text, viewType = viewType, file = file,
        downloadState = downloadState, isPinned = isPinned, hasHtml = hasHtml, isInfo = isInfo,
        state = state, showPadlock = showPadlock,
    )

    private fun sheet(m: MessageObject, ctx: SheetContext = SheetContext()) = sheetOrder(messageSheetActions(m, ctx))

    @Test
    fun incomingTextSheetMatchesStableOrder() {
        // Buckets send, keep, file, own, text, meta, then the tail (Delete).
        assertEquals(
            listOf(Reply, Forward, Pin, SaveToSaved, CopyText, CopyMention, SelectText, Select, Info, Delete),
            sheet(msg()),
        )
    }

    @Test
    fun ownTextAddsEditAndResend() {
        assertEquals(
            listOf(Reply, Forward, Pin, SaveToSaved, Edit, Resend, CopyText, CopyMention, SelectText, Select, Info, Delete),
            sheet(msg(fromId = 1)),
        )
    }

    @Test
    fun failedOwnMessageAddsRetryOnAnotherRelay() {
        // #394 chat-view _msgContextMenu: own + failed (core state 24) + not a
        // Loop chat. It follows Resend in the "own" bucket.
        assertEquals(
            listOf(Reply, Forward, Pin, SaveToSaved, Edit, Resend, RetryOtherRelay, CopyText, CopyMention, SelectText, Select, Info, Delete),
            sheet(msg(fromId = 1, state = 24)),
        )
        assertFalse(RetryOtherRelay in sheet(msg(fromId = 1, state = 22)), "still sending: nothing failed")
        assertFalse(RetryOtherRelay in sheet(msg(state = 24)), "someone else's message")
        assertFalse(RetryOtherRelay in sheet(msg(fromId = 1, state = 24), SheetContext(chat = SheetChat(isP2p = true))))
    }

    @Test
    fun linkPressPutsLinkActionsInTheTextBucket() {
        val items = sheet(msg(text = "see https://example.com"), SheetContext(linkHref = "https://example.com"))
        assertEquals(
            listOf(Reply, Forward, Pin, SaveToSaved, CopyLink, ShareLink, OpenLink, CopyText, CopyMention, SelectText, Select, Info, Delete),
            items,
        )
        // No share target → no Share link; non-http hrefs give no link items.
        assertFalse(ShareLink in sheet(msg(), SheetContext(linkHref = "https://a.b", canShareLink = false)))
        assertFalse(CopyLink in sheet(msg(), SheetContext(linkHref = "mailto:x@y.z")))
    }

    @Test
    fun readOnlyChatsHideReplyAndPin() {
        val items = sheet(msg(), SheetContext(chat = SheetChat(readOnly = true)))
        assertFalse(Reply in items)
        assertFalse(Pin in items)
        assertTrue(Forward in items)
    }

    @Test
    fun pinFollowsAdminCapsAndPinnedState() {
        assertTrue(Unpin in sheet(msg(isPinned = true)))
        // Admin group where someone else is admin: no pin.
        val notAdmin = SheetChat(isGroup = true, groupAdminId = 7)
        assertFalse(Pin in sheet(msg(), SheetContext(chat = notAdmin)))
        assertTrue(Pin in sheet(msg(), SheetContext(chat = SheetChat(isGroup = true, groupAdminId = 1))))
    }

    @Test
    fun mediaGetsDownloadStickerGetsSave() {
        val img = sheet(msg(viewType = "Image", text = "", file = "/b/p.jpg"))
        assertEquals(listOf(Reply, Forward, Pin, SaveToSaved, Download, CopyMention, Select, Info, Delete), img)
        // Not yet downloaded (no file, state Available): still offers Download.
        assertTrue(Download in sheet(msg(viewType = "File", text = "", file = null, downloadState = "Available")))
        assertFalse(Download in sheet(msg(viewType = "File", text = "", file = null)))
        // Gif maps to stable "image".
        assertTrue(Download in sheet(msg(viewType = "Gif", text = "", file = "/b/a.gif")))
        // Voice has no Download (stable: image/video/file only).
        assertFalse(Download in sheet(msg(viewType = "Voice", text = "", file = "/b/v.ogg")))
        // Stickers: Save sticker on received ones only.
        assertTrue(SaveSticker in sheet(msg(viewType = "Sticker", text = "", file = "/b/s.webp")))
        assertFalse(SaveSticker in sheet(msg(fromId = 1, viewType = "Sticker", text = "", file = "/b/s.webp")))
    }

    @Test
    fun copyTextOnlyForTextSelectTextForAnyCaption() {
        val captioned = sheet(msg(viewType = "Image", text = "caption", file = "/b/p.jpg"))
        assertFalse(CopyText in captioned)
        assertTrue(SelectText in captioned)
    }

    @Test
    fun showRepliesRidesTheTailBeforeDelete() {
        val items = sheet(msg(), SheetContext(replyCount = 2))
        assertEquals(listOf(ShowReplies, Delete), items.takeLast(2))
    }

    @Test
    fun infoMessagesGetNoSheetAndHeldDeletesGetThreeItems() {
        assertEquals(emptyList(), messageSheetActions(msg(isInfo = true), SheetContext()))
        assertEquals(listOf(Select, Info, Delete), sheetOrder(deletedMessageActions()))
    }

    @Test
    fun rowsSplitTilesFromDanger() {
        val (tiles, danger) = messageSheetRows(sheet(msg()))
        assertEquals(listOf(Delete), danger)
        assertFalse(tiles.any { it.danger })
        assertEquals("Copy", CopyText.caption)
        assertEquals("Save", SaveToSaved.caption)
        assertEquals("Sticker", SaveSticker.caption)
    }

    @Test
    fun editRulesMirrorMsgEdit() {
        assertTrue(canEditMsg(msg(fromId = 1)))
        assertFalse(canEditMsg(msg(fromId = 2)))
        assertFalse(canEditMsg(msg(fromId = 1, text = "  ")))
        assertFalse(canEditMsg(msg(fromId = 1, hasHtml = true)))
        assertFalse(canEditMsg(msg(fromId = 1, viewType = "Sticker")))
        assertFalse(canEditMsg(msg(fromId = 1, viewType = "Webxdc")))
        assertTrue(canEditMsg(msg(fromId = 1, viewType = "Image", text = "cap")))
    }

    @Test
    fun deleteForAllRules() {
        val chat = SheetChat()
        assertTrue(canDeleteForAll(chat, listOf(msg(fromId = 1))))
        assertFalse(canDeleteForAll(chat, listOf(msg(fromId = 2))))
        assertFalse(canDeleteForAll(chat, listOf(msg(fromId = 1), null)))
        assertFalse(canDeleteForAll(SheetChat(isSaved = true), listOf(msg(fromId = 1))))
        assertFalse(canDeleteForAll(SheetChat(isEncrypted = false), listOf(msg(fromId = 1))))
        // Admin of an admin group may delete others' messages for everyone.
        assertTrue(canDeleteForAll(SheetChat(isGroup = true, groupAdminId = 1), listOf(msg(fromId = 2))))
        assertEquals(listOf(DeleteChoice.Cancel, DeleteChoice.ForMe), deleteConfirmChoices(false))
        assertEquals(listOf(DeleteChoice.Cancel, DeleteChoice.ForMe, DeleteChoice.ForEveryone), deleteConfirmChoices(true))
    }

    @Test
    fun reactionRowAndToggle() {
        assertEquals(11, SHEET_REACTIONS.size)
        assertEquals(SHEET_REACTIONS, shownReactions(SHEET_REACTIONS, "👍"))
        val custom = shownReactions(SHEET_REACTIONS, "🦄")
        assertEquals(11, custom.size)
        assertEquals("🦄", custom.first())
        assertFalse("💯" in custom)

        val chips = listOf(ReactionChip("👍", 2, true), ReactionChip("❤️", 1, false))
        assertEquals("👍", myReaction(chips))
        val remove = reactionToggle(chips, "👍")
        assertEquals(emptyList(), remove.send)
        assertTrue(remove.removing)
        assertEquals(listOf(ReactionChip("👍", 1, false), ReactionChip("❤️", 1, false)), remove.chips)
        val replace = reactionToggle(chips, "❤️")
        assertEquals(listOf("❤️"), replace.send)
        assertEquals(listOf(ReactionChip("👍", 1, false), ReactionChip("❤️", 2, true)), replace.chips)
    }

    @Test
    fun reactionChipsParseCoreReactions() {
        val wire = Json.parseToJsonElement(
            """{"reactionsByContact":{"1":["👍"],"5":["👍"]},"reactions":[{"emoji":"👍","count":2,"isFromSelf":true}]}""",
        )
        assertEquals(listOf(ReactionChip("👍", 2, true)), reactionChips(wire))
        assertEquals(emptyList(), reactionChips(null))
    }

    @Test
    fun trackingStripMatchesTrackersJs() {
        assertEquals("https://a.com/p?x=1", stripTrackingUrl("https://a.com/p?x=1&utm_source=n&fbclid=z"))
        assertEquals("https://a.com/p", stripTrackingUrl("https://a.com/p?utm_medium=x"))
        // Host-limited names: kept elsewhere, stripped on their host.
        assertEquals("https://a.com/?s=1", stripTrackingUrl("https://a.com/?s=1"))
        assertEquals("https://x.com/u/status/1", stripTrackingUrl("https://x.com/u/status/1?s=20&t=abc"))
        assertEquals("https://youtu.be/id?t=5", stripTrackingUrl("https://youtu.be/id?t=5&si=xyz"))
        // Untouched: clean links, invite fragments, non-http.
        val invite = "https://i.delta.chat/?utm_source=x#0123456789ABCDEF0123456789ABCDEF01234567&a=b"
        assertEquals(invite, stripTrackingUrl(invite))
        assertEquals("mailto:a@b.c?utm_source=x", stripTrackingUrl("mailto:a@b.c?utm_source=x"))
        assertEquals("https://a.com/p?q=1#frag", stripTrackingUrl("https://a.com/p?q=1&gclid=2#frag"))
    }

    @Test
    fun showLinksListSkipsTheSinglePressedLink() {
        assertEquals(emptyList(), sheetLinks(listOf("https://a.com"), "https://a.com", strip = true))
        assertEquals(
            listOf("https://a.com", "https://b.com/x"),
            sheetLinks(listOf("https://a.com", "https://b.com/x?utm_source=q", "https://a.com"), "https://a.com", strip = true),
        )
    }

    @Test
    fun infoHelpers() {
        assertEquals("me@x.org UID=7", formatServerUrl("<me@x.org/INBOX/;UID=7>"))
        assertEquals("me@x.org DeltaChat UID=9", formatServerUrl("<me@x.org/DeltaChat/;UID=9>"))
        assertEquals("plain", formatServerUrl("plain"))
        assertEquals("Seen" to "Encrypted", messageInfoStateKeys(msg(state = 16)))
        assertEquals("Not seen" to "Not encrypted", messageInfoStateKeys(msg(state = 10, showPadlock = false)))
        assertEquals("Not seen" to "Encrypted", messageInfoStateKeys(msg(fromId = 1, state = 26)))
        assertEquals("Seen" to "Encrypted", messageInfoStateKeys(msg(fromId = 1, state = 28)))
    }

    @Test
    fun everySheetActionHasAnEnglishStableLabel() {
        val labels = SheetAction.entries.map { it.label }
        assertEquals(labels.toSet().size, labels.size)
        assertTrue(labels.all { it.isNotBlank() })
    }

    @Test fun selectionFragmentReadsTheSelectedSpan() {
        // chat-view _selectionText: rendered-text span, whitespace collapsed.
        val hello = "hello\n  world"
        assertEquals("hello world", selectionFragment(hello, 0, hello.length))
        assertEquals("middle", selectionFragment("a middle b", 2, 8))
        assertNull(selectionFragment("abc", 2, 2), "collapsed selection is nothing")
        assertNull(selectionFragment("abc", 4, 9), "out-of-range span clamps to nothing")
        // _replyToSelection caps the quote at 800 chars.
        val long = "ab ".repeat(600)
        assertEquals(800, selectionFragment(long, 0, long.length, cap = 800)?.length)
        assertEquals("one", selectionFragment("  one\t\ntwo  ", 0, 12, cap = 3), "cap applies after collapsing")
        assertNull(selectionFragment("   \n\t ", 0, 6), "whitespace-only selection quotes nothing")
    }

    @Test
    fun reactionNoteSanitizeAndToggle() {
        assertEquals(null, sanitizeReactionNote(null))
        assertEquals(null, sanitizeReactionNote("   \n\t  "))
        assertEquals("Love this!", sanitizeReactionNote("  Love\n\tthis!  "))
        assertEquals(MAX_REACTION_NOTE_CHARS, sanitizeReactionNote("a".repeat(MAX_REACTION_NOTE_CHARS + 30))?.length)

        // RFC 9078 <= 29-byte encoding, Cyrillic 2-byte math, and prefill roundtrip
        val en = encodeReactionWithNote("👍", "  love   it  ")
        assertEquals("👍\u00A0love\u00A0it", en)
        assertTrue(en.encodeToByteArray().size <= MAX_REACTION_WIRE_BYTES)
        assertEquals("👍", splitReactionChip(en).emoji)
        assertEquals("love it", splitReactionChip(en).note)

        val ru = encodeReactionWithNote("🔥", "супер круто")
        assertEquals("🔥\u00A0супер\u00A0круто", ru)
        assertEquals(28, ru.encodeToByteArray().size)

        val ruTrunc = encodeReactionWithNote("🔥", "абвгдежзийклмноп")
        assertEquals("🔥\u00A0абвгдежзийк", ruTrunc)
        assertEquals(28, ruTrunc.encodeToByteArray().size)

        val baseBudget = reactionNoteBudget(null, "")
        assertEquals(23, baseBudget.remainingEn)
        assertEquals(11, baseBudget.remainingRu)

        val cyrBudget = reactionNoteBudget("🔥", "абвгдежзийк")
        assertEquals(1, cyrBudget.remainingEn)
        assertEquals(0, cyrBudget.remainingRu)
        assertEquals("абвгдежзийк", clampReactionNote("🔥", "абвгдежзийклм"))
        assertFalse(encodeReactionWithNote("👍", "abcdefghijklmnopqrstuv wx").endsWith(REACTION_NOTE_NBSP))

        val p1 = reactionToggle(emptyList(), "🔥", "  So good  ")
        assertEquals(listOf("🔥"), p1.send)
        assertEquals("So good", p1.note)
        assertFalse(p1.removing)
        assertEquals("🔥\u00A0So\u00A0good", p1.chips[0].emoji)
        assertEquals("🔥", myReaction(p1.chips))
        assertEquals("So good", myReactionNote(p1.chips))

        // Same emoji with a new note updates chip rather than removing.
        val p2 = reactionToggle(p1.chips, "🔥", "Updated")
        assertEquals(listOf("🔥"), p2.send)
        assertEquals("Updated", p2.note)
        assertFalse(p2.removing)
        assertEquals("🔥\u00A0Updated", p2.chips[0].emoji)
        assertEquals("Updated", myReactionNote(p2.chips))

        // Clearing note on same emoji keeps plain emoji.
        val p3 = reactionToggle(p2.chips, "🔥", "")
        assertEquals(listOf("🔥"), p3.send)
        assertEquals(null, p3.note)
        assertFalse(p3.removing)
        assertEquals("🔥", p3.chips[0].emoji)

        // Tapping same plain emoji again removes our reaction.
        val p4 = reactionToggle(p3.chips, "🔥")
        assertEquals(emptyList<String>(), p4.send)
        assertEquals(null, p4.note)
        assertTrue(p4.removing)
        assertTrue(p4.chips.isEmpty())

        // Tapping a noted chip directly removes our reaction.
        val p5 = reactionToggle(p1.chips, p1.chips[0].emoji)
        assertTrue(p5.removing)
        assertEquals(emptyList<String>(), p5.send)
    }

    @Test
    fun reactionChipsParsesOptionalNotesBackwardsCompatibly() {
        val withNotes = kotlinx.serialization.json.Json.parseToJsonElement(
            """{"reactions":[{"emoji":"🚀","count":2,"isFromSelf":true,"notes":[{"contactId":1,"note":"Ship it","isFromSelf":true},{"contactId":42,"note":"Nice","isFromSelf":false}]}]}"""
        )
        val chips = reactionChips(withNotes)
        assertEquals(1, chips.size)
        assertEquals(2, chips[0].notes.size)
        assertEquals("Ship it", myReactionNote(chips))

        val legacy = kotlinx.serialization.json.Json.parseToJsonElement(
            """{"reactions":[{"emoji":"👍","count":1,"isFromSelf":false}]}"""
        )
        val legacyChips = reactionChips(legacy)
        assertEquals(1, legacyChips.size)
        assertTrue(legacyChips[0].notes.isEmpty())
    }

    @Test
    fun reactionChipLabelCountsOnlyUnnotedGroupsAboveOne() {
        assertEquals("👍", reactionChipLabel(ReactionChip("👍", 1, false)))
        assertEquals("👍 3", reactionChipLabel(ReactionChip("👍", 3, true)))

        assertEquals("🔥 Nice note", reactionChipLabel(ReactionChip("🔥\u00A0Nice\u00A0note", 1, false)))
        assertEquals("🔥 Nice note", reactionChipLabel(ReactionChip("🔥\u00A0Nice\u00A0note", 4, true)))

        val legacyNotes = listOf(ReactionNote(1L, "Ship it", true), ReactionNote(2L, "Now", false))
        assertEquals("🚀 · Ship it +1", reactionChipLabel(ReactionChip("🚀", 2, true, legacyNotes)))
    }
}
