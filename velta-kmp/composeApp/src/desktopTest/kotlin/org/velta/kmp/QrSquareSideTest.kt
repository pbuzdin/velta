package org.velta.kmp

import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import kotlin.test.Test
import kotlin.test.assertEquals
import org.velta.kmp.ui.QR_MAX_SIDE
import org.velta.kmp.ui.qrSquareSide

/** Shown QR codes fit min(width, height) of their space and never exceed the cap. */
class QrSquareSideTest {
    @Test
    fun portraitPhoneKeepsFullWidth() {
        assertEquals(328.dp, qrSquareSide(328.dp, 640.dp))
    }

    @Test
    fun landscapePhoneIsCappedNotStretchedToWidth() {
        assertEquals(QR_MAX_SIDE, qrSquareSide(800.dp, Dp.Infinity))
    }

    @Test
    fun tabletIsCapped() {
        assertEquals(QR_MAX_SIDE, qrSquareSide(1200.dp, 800.dp))
    }

    @Test
    fun shortBoundedSpaceShrinksToHeight() {
        assertEquals(200.dp, qrSquareSide(300.dp, 200.dp))
    }
}
