package org.velta.kmp.ui

/** Ids from a targeted MsgsChanged fetch that belong at the end of the open window.
 *  get_messages returns hidden reaction and edit mails when asked by id.
 *  get_message_ids does not. Appending those ids draws them as new bubbles. */
fun visibleAppends(
    loadedIds: Set<Long>,
    maxLoadedId: Long,
    fetchedIds: List<Long>,
    visibleIds: Set<Long>,
): List<Long> =
    fetchedIds.filter { it !in loadedIds && it > maxLoadedId && it in visibleIds }
