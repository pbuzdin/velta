package org.velta.kmp.ui

import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.ContentScale

/**
 * Draws [path] as a looping animation (animated WebP / GIF) when the
 * platform can play it, and returns true. Returns false for still images
 * or unsupported platforms, so the caller draws its static bitmap.
 * Support report: animated WebP stickers did not animate in KMP, because
 * every picture was decoded to one static bitmap.
 */
@Composable
expect fun AnimatedImageIfAny(
    path: String,
    contentScale: ContentScale,
    modifier: Modifier = Modifier,
): Boolean
