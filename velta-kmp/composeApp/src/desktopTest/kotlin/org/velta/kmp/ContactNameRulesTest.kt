package org.velta.kmp

import org.velta.kmp.core.Contact
import org.velta.kmp.core.RpcClient
import org.velta.kmp.core.RpcTransport
import org.velta.kmp.ui.botChatTitle
import org.velta.kmp.ui.contactDisplayName
import org.velta.kmp.ui.senderFace
import kotlin.test.Test
import kotlin.test.assertEquals

/**
 * A bot renames with set_config("displayname"). display_name follows authname
 * unless a local rename froze it. The chat-title override exists only for
 * that frozen case — a cached authname must not cover a title core already moved.
 */
class ContactNameRulesTest {
    @Test
    fun `chat title keeps the core name once display_name caught up`() {
        val caughtUp = Contact(id = 42, displayName = "New Bot Name", name = "", address = "b@x.org", authName = "New Bot Name", isBot = true)
        assertEquals(null, botChatTitle(caughtUp))
        val stuck = Contact(id = 42, displayName = "Old Bot Name", name = "Old Bot Name", address = "b@x.org", authName = "New Bot Name", isBot = true)
        assertEquals("New Bot Name", botChatTitle(stuck))
        val human = Contact(id = 43, displayName = "Alice", name = "Alice", address = "a@x.org", authName = "Alice Renamed", isBot = false)
        assertEquals(null, botChatTitle(human))
    }

    @Test
    fun `bot shows the live authname`() {
        val bot = Contact(id = 42, displayName = "Old Bot Name", name = "Old Bot Name", address = "b@x.org", authName = "New Bot Name", isBot = true)
        assertEquals("New Bot Name", contactDisplayName(bot))
    }

    @Test
    fun `human keeps display_name even when the authname changed`() {
        val human = Contact(id = 43, displayName = "Alice", name = "Alice", address = "a@x.org", authName = "Alice Renamed", isBot = false)
        assertEquals("Alice", contactDisplayName(human))
    }

    @Test
    fun `bot without authname falls back like before`() {
        val bot = Contact(id = 44, displayName = "Bot", name = "", address = "b2@x.org", authName = "", isBot = true)
        assertEquals("Bot", contactDisplayName(bot))
        val bare = Contact(id = 45, displayName = "", name = "", address = "b3@x.org", authName = "", isBot = true)
        assertEquals("b3@x.org", contactDisplayName(bare))
    }

    @Test
    fun `core sends camelCase authName on ContactObject`() {
        val json = """{"id":42,"displayName":"Old Bot Name","name":"Old Bot Name","address":"b@x.org",
            "color":"#888888","authName":"New Bot Name","status":"","isBlocked":false,
            "isKeyContact":false,"e2eeAvail":true,"lastSeen":0,"freshness":"Normal","isBot":true}"""
        // The production decoder (RpcClient.json) — lenient over keys the
        // model does not render (isKeyContact, e2eeAvail, ...).
        val transport = object : RpcTransport {
            override fun start(onLine: (String) -> Unit, onExit: () -> Unit) {}
            override fun send(line: String) {}
            override fun close() {}
        }
        val c = RpcClient(transport).json.decodeFromString<Contact>(json)
        assertEquals("New Bot Name", c.authName)
        assertEquals("New Bot Name", contactDisplayName(c))
    }

    @Test
    fun `group sender labels show the bot's live name`() {
        val bot = Contact(id = 42, displayName = "Old Bot Name", name = "Old Bot Name", address = "b@x.org", authName = "New Bot Name", isBot = true, color = "#888888")
        assertEquals("New Bot Name", senderFace(bot, null, null, "fallback").name)
        val human = Contact(id = 43, displayName = "Alice", name = "Alice", address = "a@x.org", authName = "Alice Renamed", isBot = false, color = "#888888")
        assertEquals("Alice", senderFace(human, null, null, "fallback").name)
    }
}
