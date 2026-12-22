package org.velta.kmp.ui

/** Foreground sync card. The sync service posts this id. */
internal const val SYNC_NOTIFICATION_ID = 1

/** One id for every chat card; the tag makes a chat unique. */
internal const val MESSAGE_NOTIFICATION_ID = 1000

/**
 * Ongoing sync card. Not [messageNotificationGroup]: a message group with
 * no summary of its own makes the shade reuse this card as the header.
 */
internal const val SYNC_NOTIFICATION_GROUP = "velta-sync"

/** Per-account message bundle (#433). */
internal fun messageNotificationGroup(accountId: Long): String = "velta-msg.$accountId"

/**
 * Summary for [messageNotificationGroup]. Starts at 30000 so it cannot be
 * the sync card (1), a call card (2, 3), the sending card (4), or the
 * shared message id (1000). Only the low 16 bits of the account id: two
 * accounts whose ids differ by a multiple of 65536 land on the same id,
 * so summary notify/cancel must pass [messageNotificationGroup] as the
 * tag — (tag, id) is what the shade keys on.
 */
internal fun messageGroupSummaryId(accountId: Long): Int {
    val slot = (accountId and 0xFFFF).toInt()
    return 30_000 + slot
}
