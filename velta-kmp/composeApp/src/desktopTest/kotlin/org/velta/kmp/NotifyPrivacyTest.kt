package org.velta.kmp

import org.velta.kmp.ui.PREF_NOTIFY
import org.velta.kmp.ui.PREF_NOTIFY_CALLS
import org.velta.kmp.ui.PREF_NOTIFY_MENTIONS
import org.velta.kmp.ui.PREF_NOTIFY_SOUNDS
import org.velta.kmp.ui.PREF_NOTIFY_SYSTEM
import org.velta.kmp.ui.PREF_NOTIFY_TEXT
import org.velta.kmp.ui.PREF_NOTIFY_VIBRATION
import org.velta.kmp.ui.mentionsOnlyAllows
import org.velta.kmp.ui.messageNoticeAllowed
import org.velta.kmp.ui.notifyMentionsPref
import org.velta.kmp.ui.notifyOnPref
import org.velta.kmp.ui.notifyPrivacy
import org.velta.kmp.ui.privacyNoticeText
import org.velta.kmp.ui.messageChannelFor
import org.velta.kmp.ui.messageChannelName
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** Drawer notification polarity, matching ui.js and the Android poller. */
class NotifyPrivacyTest {
    @Test
    fun absentKeysMatchWebDefaults() {
        val p = notifyPrivacy { null }
        assertTrue(p.enabled)
        assertTrue(p.system)
        assertFalse(p.mentionsOnly)
        assertTrue(p.showContent)
        assertTrue(p.vibration)
        assertTrue(p.sounds)
        assertTrue(p.calls)
        assertTrue(messageNoticeAllowed(p.enabled, p.system))
    }

    @Test
    fun storedZeroTurnsOnByDefaultSwitchesOff() {
        val off = mapOf(
            PREF_NOTIFY to "0",
            PREF_NOTIFY_SYSTEM to "0",
            PREF_NOTIFY_TEXT to "0",
            PREF_NOTIFY_VIBRATION to "0",
            PREF_NOTIFY_SOUNDS to "0",
            PREF_NOTIFY_CALLS to "0",
        )
        val p = notifyPrivacy { off[it] }
        assertFalse(p.enabled)
        assertFalse(p.system)
        assertFalse(p.mentionsOnly)
        assertFalse(p.showContent)
        assertFalse(p.vibration)
        assertFalse(p.sounds)
        assertFalse(p.calls)
        assertFalse(messageNoticeAllowed(p.enabled, p.system))
        assertFalse(messageNoticeAllowed(enabled = true, system = false))
        assertFalse(messageNoticeAllowed(enabled = false, system = true))
    }

    @Test
    fun repliesOnlyIsOnOnlyWhenStoredAsOne() {
        assertFalse(notifyPrivacy { null }.mentionsOnly)
        assertFalse(notifyPrivacy { if (it == PREF_NOTIFY_MENTIONS) "0" else null }.mentionsOnly)
        assertTrue(notifyPrivacy { if (it == PREF_NOTIFY_MENTIONS) "1" else null }.mentionsOnly)
        assertNull(notifyOnPref(true))
        assertEquals("0", notifyOnPref(false))
        assertEquals("1", notifyMentionsPref(true))
        assertNull(notifyMentionsPref(false))
    }

    @Test
    fun mentionsOnlyAllowsAtOrNameSubstring() {
        assertTrue(mentionsOnlyAllows("hey @sam", "Sam"))
        assertTrue(mentionsOnlyAllows("hello Sam there", "sam"))
        assertTrue(mentionsOnlyAllows("see Samantha", "Sam"))
        assertFalse(mentionsOnlyAllows("hello there", "Sam"))
        assertFalse(mentionsOnlyAllows("hello there", null))
        assertFalse(mentionsOnlyAllows("hello there", "  "))
        assertTrue(mentionsOnlyAllows("ping @room", null))
        assertTrue(mentionsOnlyAllows("ping @room", "  "))
    }

    @Test
    fun oneChannelPerAlertCombination() {
        val ids = listOf(true to true, true to false, false to true, false to false)
            .map { (sound, vibrate) -> messageChannelFor(sound, vibrate) }
        assertEquals("messages", ids[0])
        assertEquals(4, ids.toSet().size)
        assertFalse("messages-quiet" in ids)
        assertEquals("Messages (silent)", messageChannelName(false, false))
    }

    @Test
    fun soundsOffPicksTheNoSoundChannelWhateverTheVibrationIs() {
        for (vibrate in listOf(true, false)) {
            val off = notifyPrivacy { if (it == PREF_NOTIFY_SOUNDS) "0" else null }
            assertFalse(off.sounds)
            val id = messageChannelFor(off.sounds, vibrate)
            assertEquals(if (vibrate) "messages-no-sound" else "messages-silent", id)
        }
        // Vibration is its own switch: sounds on, vibration off keeps the sound.
        assertEquals("messages-no-vibration", messageChannelFor(true, false))
    }

    @Test
    fun hidingContentReplacesBodyOnly() {
        assertEquals("secret", privacyNoticeText("secret", showContent = true, hidden = "New message"))
        assertEquals("New message", privacyNoticeText("secret", showContent = false, hidden = "New message"))
    }
}
