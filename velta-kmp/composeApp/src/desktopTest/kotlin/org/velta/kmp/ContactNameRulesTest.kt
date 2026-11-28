package org.velta.kmp

import org.velta.kmp.core.Contact
import org.velta.kmp.core.RpcClient
import org.velta.kmp.core.RpcTransport
import org.velta.kmp.ui.contactDisplayName
import org.velta.kmp.ui.senderFace
import kotlin.test.Test
import kotlin.test.assertEquals

/**
 * #641: a Delta Chat bot changes its name via set_config("displayname"); the
 * new name reaches peers only through the From header of the bot's next
 * message. Core never renames the contact (the bot's Sender header triggers
 * prevent_rename), so display_name stays the first-seen name forever while
 * authname tracks the live name. Bots show authname; manual names of humans
 * keep priority.
 */
class ContactNameRulesTest {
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
