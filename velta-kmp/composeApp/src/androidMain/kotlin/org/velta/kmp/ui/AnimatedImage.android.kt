package org.velta.kmp.ui

import android.graphics.ImageDecoder
import android.graphics.drawable.AnimatedImageDrawable
import android.os.Build
import android.widget.ImageView
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.viewinterop.AndroidView
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File
import java.nio.ByteBuffer

/** Animated WebP needs ImageDecoder (API 28); older phones keep the still frame. */
private fun decodeAnimated(path: String): AnimatedImageDrawable? {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.P) return null
    return runCatching {
        val bytes = unsealedBytes(path)
        val source = if (bytes != null) {
            ImageDecoder.createSource(ByteBuffer.wrap(bytes))
        } else {
            ImageDecoder.createSource(File(path))
        }
        ImageDecoder.decodeDrawable(source) as? AnimatedImageDrawable
    }.getOrNull()
}

@Composable
actual fun AnimatedImageIfAny(path: String, contentScale: ContentScale, modifier: Modifier): Boolean {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.P) return false
    val drawable by produceState<AnimatedImageDrawable?>(null, path) {
        value = withContext(Dispatchers.IO) { decodeAnimated(path) }
    }
    val d = drawable ?: return false
    DisposableEffect(d) {
        d.repeatCount = AnimatedImageDrawable.REPEAT_INFINITE
        d.start()
        onDispose { d.stop() }
    }
    AndroidView(
        factory = { ctx -> ImageView(ctx).apply { adjustViewBounds = true } },
        update = { view ->
            view.scaleType = when (contentScale) {
                ContentScale.Fit, ContentScale.Inside -> ImageView.ScaleType.FIT_CENTER
                ContentScale.Crop -> ImageView.ScaleType.CENTER_CROP
                else -> ImageView.ScaleType.FIT_XY
            }
            if (view.drawable !== d) view.setImageDrawable(d)
        },
        modifier = modifier,
    )
    return true
}
