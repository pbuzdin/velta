package org.velta.kmp.ui

/** Same keys and polarity as the web drawer (`ui.js` notifyChecked). */
internal const val PREF_NOTIFY = "velta-notify"
internal const val PREF_NOTIFY_SYSTEM = "velta-notify-system"
internal const val PREF_NOTIFY_MENTIONS = "velta-notify-mentions"
internal const val PREF_NOTIFY_TEXT = "velta-notify-text"
internal const val PREF_NOTIFY_VIBRATION = "velta-notify-vibration"
internal const val PREF_NOTIFY_SOUNDS = "velta-notify-sounds"
internal const val PREF_NOTIFY_CALLS = "velta-notify-calls"

internal data class NotifyPrivacy(
    val enabled: Boolean,
    val system: Boolean,
    val mentionsOnly: Boolean,
    val showContent: Boolean,
    val vibration: Boolean,
    val sounds: Boolean,
    val calls: Boolean,
)

/** Absent key is on, except replies-only, which is on only when stored as "1". */
internal fun notifyPrivacy(pref: (String) -> String?): NotifyPrivacy = NotifyPrivacy(
    enabled = pref(PREF_NOTIFY) != "0",
    system = pref(PREF_NOTIFY_SYSTEM) != "0",
    mentionsOnly = pref(PREF_NOTIFY_MENTIONS) == "1",
    showContent = pref(PREF_NOTIFY_TEXT) != "0",
    vibration = pref(PREF_NOTIFY_VIBRATION) != "0",
    sounds = pref(PREF_NOTIFY_SOUNDS) != "0",
    calls = pref(PREF_NOTIFY_CALLS) != "0",
)

/** On-by-default: drop the key when on, store "0" when off. */
internal fun notifyOnPref(on: Boolean): String? = if (on) null else "0"

/** Replies-only is off by default: store "1" when on, drop the key when off. */
internal fun notifyMentionsPref(on: Boolean): String? = if (on) "1" else null

internal fun messageNoticeAllowed(enabled: Boolean, system: Boolean): Boolean = enabled && system

/**
 * Mentions-only, matching the Android poller (notify-more): `@` anywhere,
 * or the display name as a case-insensitive substring ("sam" matches
 * "samantha"). Unknown or blank self → only `@`. A blank name must not
 * match every body the way `contains("")` would.
 */
internal fun mentionsOnlyAllows(text: String, name: String?): Boolean {
    val lower = text.lowercase()
    if ('@' in lower) return true
    val n = name?.trim()?.lowercase().orEmpty()
    if (n.isEmpty()) return false
    return n in lower
}

/** Show-content off keeps the chat and sender names and replaces the body. */
internal fun privacyNoticeText(body: String, showContent: Boolean, hidden: String): String =
    if (showContent) body else hidden

/**
 * Message channel id per sound/vibration combination. "messages" (both on)
 * is the channel older builds created, so it keeps its id.
 */
internal fun messageChannelFor(sound: Boolean, vibrate: Boolean): String = when {
    sound && vibrate -> "messages"
    sound -> "messages-no-vibration"
    vibrate -> "messages-no-sound"
    else -> "messages-silent"
}

/** System settings name of that channel (English key, L.t at the call site). */
internal fun messageChannelName(sound: Boolean, vibrate: Boolean): String = when {
    sound && vibrate -> "Messages"
    sound -> "Messages (no vibration)"
    vibrate -> "Messages (no sound)"
    else -> "Messages (silent)"
}

/** Vibration and in-chat sounds are Android channel settings. */
internal expect fun notifyAlertsAvailable(): Boolean
