package org.velta.kmp

import org.velta.kmp.ui.showsFingerprintBadge
import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/** Web velta-avatar: the glyph sits on a photo-less 1:1 key, and nowhere else. */
class AvatarBadgeTest {
    @Test
    fun photoLessSingleWithAKeyWearsTheGlyph() {
        assertTrue(showsFingerprintBadge("single", hasKey = true, hasPhoto = false))
    }

    @Test
    fun photoGroupOrMissingKeyDoesNot() {
        assertFalse(showsFingerprintBadge("single", hasKey = true, hasPhoto = true))
        assertFalse(showsFingerprintBadge("single", hasKey = false, hasPhoto = false))
        assertFalse(showsFingerprintBadge("group", hasKey = true, hasPhoto = false))
        assertFalse(showsFingerprintBadge("saved", hasKey = true, hasPhoto = false))
        assertFalse(showsFingerprintBadge(null, hasKey = true, hasPhoto = false))
    }
}
