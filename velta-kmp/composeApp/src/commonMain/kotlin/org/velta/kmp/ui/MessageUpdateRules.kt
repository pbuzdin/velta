package org.velta.kmp.ui

import org.velta.kmp.core.MessageObject

/** Canonical chat chronology, matching core's `ORDER BY timestamp, id`. */
val MESSAGE_CHRONO_ORDER: Comparator<MessageObject> =
    compareBy<MessageObject>({ it.sortTimestamp ?: it.timestamp }, { it.id })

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

/**
 * Merge targeted `MsgsChanged` / `IncomingMsg` fetches into the open chat window.
 *
 * Core #479 ("Sync latest messages first") delivers older backlog batches after
 * newer ones, so an older message can arrive with a higher SQLite `id` than
 * messages already on screen:
 * - Rows already in [loaded] are updated in place (or dropped when deleted).
 * - Visible new rows strictly older than the window's oldest row while
 *   [hasMoreMessages] is true belong in the unloaded older history and wait
 *   for paging instead of appending to the bottom or gluing across a gap.
 * - All other visible new rows are merged in canonical `(sortTimestamp, id)`
 *   order so a backfilled older message never lands below a newer one.
 */
fun mergeLiveMessageUpdates(
    loaded: List<MessageObject>,
    requestedIds: Set<Long>,
    fetched: List<MessageObject>,
    visibleIds: Set<Long>,
    hasMoreMessages: Boolean,
): Pair<List<MessageObject>, List<MessageObject>> {
    val byId = fetched.associateBy { it.id }
    val loadedIds = loaded.mapTo(HashSet()) { it.id }
    val swapped = loaded.mapNotNull { m -> if (m.id in requestedIds) byId[m.id] else m }
    val oldest = swapped.firstOrNull()
    val added = fetched.filter { m ->
        m.id !in loadedIds &&
            m.id in visibleIds &&
            !(hasMoreMessages && oldest != null && MESSAGE_CHRONO_ORDER.compare(m, oldest) < 0)
    }.sortedWith(MESSAGE_CHRONO_ORDER)
    if (added.isEmpty()) return swapped to emptyList()
    val merged = (swapped + added).sortedWith(MESSAGE_CHRONO_ORDER)
    return merged to added
}
