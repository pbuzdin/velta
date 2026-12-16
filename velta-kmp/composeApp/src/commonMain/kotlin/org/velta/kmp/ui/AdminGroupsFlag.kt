package org.velta.kmp.ui

/**
 * ADMIN_GROUPS_DISABLED (#177): admin groups are disabled and archived since
 * core 2.71.0 (archive/admin-groups/README.md). The core no longer has
 * `create_group_with_admin` and FullChat no longer carries `groupAdminId`,
 * so existing admin groups behave as ordinary groups. The admin rules
 * (ChatMenuRules, MessageSheetRules, EphemeralRules, ...) stay for a later
 * restore; the new-group switch is hidden while this is false.
 */
const val ADMIN_GROUPS_ENABLED = false

/** FullChat.groupAdminId as the UI sees it: always null while disabled. */
fun groupAdminIdOf(raw: String?): Long? = if (ADMIN_GROUPS_ENABLED) raw?.toLongOrNull() else null
