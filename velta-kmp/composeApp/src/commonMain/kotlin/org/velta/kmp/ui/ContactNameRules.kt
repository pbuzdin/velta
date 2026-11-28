package org.velta.kmp.ui

import org.velta.kmp.core.Contact

/** The name shown for a contact. A bot's contact is never renamed by the
 *  core (its Sender header triggers prevent_rename on receive), so
 *  display_name stays the first-seen name forever while authname tracks the
 *  bot's live set_config("displayname") on every incoming message. Bots carry
 *  no meaningful manual rename, so the live authname wins for them; manual
 *  names of humans keep priority (#641). */
fun contactDisplayName(contact: Contact): String =
    if (contact.isBot && contact.authName.isNotBlank()) contact.authName
    else contact.displayName.ifBlank { contact.name.ifBlank { contact.address } }
