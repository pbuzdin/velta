package org.velta.kmp.ui

import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.ContentScale

/** Desktop has no animation decoder without extra deps: still first frame. */
@Composable
actual fun AnimatedImageIfAny(path: String, contentScale: ContentScale, modifier: Modifier): Boolean = false
