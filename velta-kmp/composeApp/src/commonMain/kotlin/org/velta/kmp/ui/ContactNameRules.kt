package org.velta.kmp.ui

import org.velta.kmp.core.Contact

/** The name shown for a contact. A bot's authname follows set_config("displayname").
 *  display_name follows it too, unless a local rename filled the name column —
 *  then display_name sticks and authname is the live one. Humans keep display_name. */
fun contactDisplayName(contact: Contact): String =
    if (contact.isBot && contact.authName.isNotBlank()) contact.authName
    else contact.displayName.ifBlank { contact.name.ifBlank { contact.address } }

/** Authname to put on a 1:1 chat title, or null when the core chat name is
 *  already that name (display_name caught up). A stored first authname must
 *  not cover the title the core has since updated. */
fun botChatTitle(contact: Contact): String? =
    contact.authName.takeIf { contact.isBot && it.isNotBlank() && it != contact.displayName }
