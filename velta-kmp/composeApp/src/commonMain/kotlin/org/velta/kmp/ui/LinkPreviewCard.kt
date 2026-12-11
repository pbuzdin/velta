package org.velta.kmp.ui

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay

/** Composer ghost for picture mode. Hidden until a preview succeeds. */
@Composable
internal fun LinkPreviewDraft(model: AppModel) {
    val chat = model.screen as? AppModel.Screen.Chat ?: return
    val url = senderPreviewUrl(
        model.composerText,
        enabled = model.editingMsg == null &&
            !senderPreviewBlocked(model.textOnlyMode) &&
            model.linkPreviewForChat(chat.chatId) == "picture",
        hasFile = model.pendingAttachment != null,
        dismissed = model.linkPreviewDismissed,
    ) ?: return
    var preview by remember(url) { mutableStateOf(cachedLinkPreview(url)) }
    LaunchedEffect(url) {
        if (linkPreviewCacheHas(url)) {
            preview = cachedLinkPreview(url)
            return@LaunchedEffect
        }
        delay(300)
        preview = model.loadLinkPreview(url)
    }
    val card = preview ?: return
    Row(
        Modifier.fillMaxWidth().padding(bottom = 6.dp),
        verticalAlignment = Alignment.Top,
    ) {
        Box(Modifier.weight(1f).widthIn(max = 420.dp)) {
            LinkPreviewCard(card, url, outgoing = true, maxImage = 120, onOpen = null)
        }
        IconButton(onClick = { model.dismissLinkPreview(url) }, modifier = Modifier.size(40.dp)) {
            Icon(
                VeltaIcons.close,
                contentDescription = L.t("Don't send link preview"),
                tint = Velta.tokens.textDim,
            )
        }
    }
}

/** Fetch-mode card under a plain-text bubble. A cached failure draws nothing. */
@Composable
internal fun LinkPreviewBubble(model: AppModel, url: String, outgoing: Boolean, openLinks: Boolean) {
    var preview by remember(url) { mutableStateOf(cachedLinkPreview(url)) }
    LaunchedEffect(url) {
        if (!linkPreviewCacheHas(url)) preview = model.loadLinkPreview(url)
    }
    val card = preview ?: return
    val uri = LocalUriHandler.current
    Box(Modifier.padding(top = 8.dp).fillMaxWidth()) {
        LinkPreviewCard(
            card,
            url,
            outgoing = outgoing,
            maxImage = 280,
            onOpen = if (!openLinks) {
                null
            } else {
                {
                    model.openHttp?.invoke(url) ?: runCatching { uri.openUri(url) }
                }
            },
        )
    }
}

@Composable
private fun LinkPreviewCard(
    preview: LinkPreview,
    url: String,
    outgoing: Boolean,
    maxImage: Int,
    onOpen: (() -> Unit)?,
) {
    val tokens = Velta.tokens
    val theme = LocalVeltaThemeMode.current
    val hostColor = when {
        !outgoing -> tokens.textMetaIn
        theme == VeltaThemeMode.Light -> Color(0xFF28699E)
        theme == VeltaThemeMode.Brutal -> tokens.textMetaOut
        else -> Color(0xFFB9D1E8)
    }
    val titleColor = when {
        outgoing && theme == VeltaThemeMode.Brutal -> Color(0xFF3D3405)
        else -> tokens.text
    }
    val descColor = when {
        !outgoing -> tokens.textDim
        theme == VeltaThemeMode.Light -> Color(0xFF5E636D)
        theme == VeltaThemeMode.Brutal -> Color(0xFF3D3405)
        else -> Color(0xFFD1D1D5)
    }
    val shape = RoundedCornerShape(tokens.radiusMedia)
    val bitmap = remember(preview.image) { preview.image?.let { decodeDataImage(it) } }
    Column(
        Modifier
            .fillMaxWidth()
            .clip(shape)
            .background(tokens.bgHover)
            .then(if (onOpen != null) Modifier.clickable(onClick = onOpen) else Modifier),
    ) {
        if (bitmap != null) {
            Image(
                bitmap,
                contentDescription = null,
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = maxImage.dp)
                    .background(Color(0xFF1C1C26)),
                contentScale = ContentScale.Fit,
            )
        }
        Column(Modifier.padding(horizontal = 10.dp, vertical = 8.dp)) {
            Text(
                hostOf(url) ?: url,
                fontSize = 12.sp,
                color = hostColor,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                preview.title ?: url,
                fontSize = 14.sp,
                fontWeight = FontWeight.SemiBold,
                color = titleColor,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
            preview.description?.let {
                Text(
                    it,
                    fontSize = 13.sp,
                    color = descColor,
                    maxLines = 4,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.padding(top = 2.dp),
                )
            }
        }
    }
}
