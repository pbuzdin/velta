package org.velta.kmp.ui

import android.graphics.BitmapFactory
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap

actual fun decodeImage(path: String): ImageBitmap? =
    (unsealedBytes(path)?.let { BitmapFactory.decodeByteArray(it, 0, it.size) } ?: BitmapFactory.decodeFile(path))
        ?.asImageBitmap()
