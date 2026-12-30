package org.velta.kmp.ui

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

/**
 * A running webxdc app (P3a). androidMain hosts the archive in a WebView
 * with an injected `window.webxdc` backed by the core RPCs; desktop has no
 * webxdc apps (the desktop client is the web app).
 */
@Composable
expect fun WebxdcScreen(model: AppModel, screen: AppModel.Screen.Webxdc)

/** Manifest icon decoded by the platform helper, else the accent webxdc glyph circle. */
@Composable
internal fun WebxdcIcon(iconDataUrl: String?, size: Dp, iconSize: Dp) {
    val bitmap = remember(iconDataUrl) { iconDataUrl?.let(::decodeDataImage) }
    if (bitmap != null) {
        Image(
            bitmap = bitmap,
            contentDescription = null,
            contentScale = ContentScale.Fit,
            modifier = Modifier.size(size).clip(RoundedCornerShape(size * 0.22f)),
        )
    } else {
        Box(
            Modifier.size(size).background(Velta.tokens.accent, CircleShape),
            contentAlignment = Alignment.Center,
        ) {
            Icon(
                VeltaIcons.webxdc,
                contentDescription = null,
                modifier = Modifier.size(iconSize),
                tint = Velta.tokens.onAccent,
            )
        }
    }
}

/**
 * App bar (icon + name, Back and Close) shared by both platforms' webxdc
 * screens. The content modifier already carries the Scaffold insets and is
 * opaque on `tokens.bg`, so chat kept underneath is fully covered.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun WebxdcScaffold(
    model: AppModel,
    screen: AppModel.Screen.Webxdc,
    content: @Composable (Modifier) -> Unit,
) {
    LaunchedEffect(screen.msgId) { model.loadWebxdcMeta(screen.msgId) }
    val meta = model.webxdcMeta[screen.msgId]
    val title = webxdcAppTitle(meta?.name, screen.title, L.t("Webxdc app"))
    Scaffold(
        modifier = Modifier.fillMaxSize(),
        containerColor = Velta.tokens.bg,
        topBar = {
            TopAppBar(
                title = {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        WebxdcIcon(meta?.iconDataUrl, size = 28.dp, iconSize = 16.dp)
                        Spacer(Modifier.size(10.dp))
                        Text(
                            title,
                            modifier = Modifier.weight(1f, fill = false),
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                },
                navigationIcon = {
                    TextButton(onClick = { model.closeWebxdc() }) {
                        Icon(
                            VeltaIcons.chevronLeft,
                            contentDescription = L.t("Back"),
                            modifier = Modifier.size(26.dp),
                            tint = Velta.tokens.textDim,
                        )
                    }
                },
                actions = {
                    IconButton(onClick = { model.closeWebxdc() }) {
                        Icon(
                            VeltaIcons.close,
                            contentDescription = L.t("Close"),
                            tint = Velta.tokens.textDim,
                        )
                    }
                },
            )
        },
    ) { inner ->
        Box(Modifier.padding(inner).fillMaxSize()) {
            content(Modifier.fillMaxSize())
        }
    }
}
