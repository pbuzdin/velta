package org.velta.kmp.ui

import org.velta.kmp.core.Contact

/**
 * Group management (#334 step 11): rename, who may be removed, who may
 * be added. Core `set_chat_name` rejects an empty name; self (contact 1)
 * leaves via Leave, not Remove.
 */

/** Drop control characters and trim. Null when nothing is left. */
fun groupName(raw: String): String? {
    val name = raw.filter { it.code !in 0..0x1f && it.code != 0x7f }.trim()
    return name.ifEmpty { null }
}

/** Groups and channels can be renamed. 1:1 names come from the contact. */
fun canRename(kind: String): Boolean = kind == "group" || kind == "channel"

/** #312: only an owned outgoing channel offers Invite via link/QR. */
fun offersChannelInvite(chatType: String?): Boolean = chatType == "OutBroadcast"

/** Owned outgoing channels expose a subscriber roster; InBroadcast only knows the author. */
fun showsSubscribers(chatType: String?): Boolean = chatType == "OutBroadcast"

/** Singular/plural member or subscriber count subtitle matching web velta-chat-head. */
fun chatMemberCountLabel(kind: String, count: Int, canPost: Boolean): String? = when (kind) {
    "group" -> if (count == 1) L.t("1 member") else L.t("{n} members").replace("{n}", count.toString())
    "channel" -> if (canPost) {
        if (count == 1) L.t("1 subscriber") else L.t("{n} subscribers").replace("{n}", count.toString())
    } else null
    else -> null
}

/** admin-group.js: only someone who can add members may remove, and not self. */
fun canRemoveMember(chat: MenuChat, contactId: Long): Boolean =
    chat.kind == "group" && canAddMembers(chat) && contactId > 1L

/** Contacts not already in the chat, and not self. */
fun contactsToAdd(contacts: List<Contact>, memberIds: Set<Long>): List<Contact> =
    contacts.filter { it.id > 1L && it.id !in memberIds }
