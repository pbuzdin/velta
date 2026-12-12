package org.velta.kmp.ui

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Rect
import android.graphics.RectF
import android.graphics.Typeface
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import java.io.ByteArrayOutputStream
import kotlin.math.ceil
import kotlin.math.max
import kotlin.math.round

/** Android card: android.graphics.Bitmap, JPEG quality 72. */
actual fun bakePreviewJpeg(preview: LinkPreview, url: String): ByteArray? = runCatching {
    val photo = preview.image?.let { dataUrlBytes(it) }?.let { BitmapFactory.decodeByteArray(it, 0, it.size) }
    val hostPaint = textPaint(14f, bold = false)
    val titlePaint = textPaint(22f, bold = true)
    val descPaint = textPaint(16f, bold = false)
    val signPaint = textPaint(16f, bold = true)
    val pad = 16
    val cardW = PREVIEW_CARD_W
    val maxW = (cardW - pad * 2).toFloat()
    val sign = "Sent with Velta"
    val chipW = ceil(signPaint.measureText(sign).toDouble()).toInt() + 20
    val chipH = 28
    val chipX = cardW - 10 - chipW
    val chipY = 10
    val landscape = photo != null && photo.width >= photo.height
    val imgH = when {
        photo == null -> 0
        landscape -> max(1, round(cardW.toDouble() * photo.height / photo.width).toInt())
        else -> 220
    }
    val title = preview.title ?: hostOf(url) ?: url
    val titleLines = wrapLines(title, maxW) { titlePaint.measureText(it) }.take(2)
    val descLines = preview.description?.let { wrapLines(it, maxW) { descPaint.measureText(it) }.take(3) }.orEmpty()
    val hostMax = if (photo != null) maxW else max(40f, (chipX - pad - 8).toFloat())
    val host = wrapLines(hostOf(url) ?: "", hostMax) { hostPaint.measureText(it) }.firstOrNull().orEmpty()
    val textH = 16 + 18 + 8 + titleLines.size * 28 +
        (if (descLines.isNotEmpty()) 8 + descLines.size * 22 else 0) + 16
    val bmp = Bitmap.createBitmap(cardW, (imgH + textH).coerceAtLeast(1), Bitmap.Config.ARGB_8888)
    val c = Canvas(bmp)
    val fill = Paint(Paint.ANTI_ALIAS_FLAG)
    fill.color = Color.rgb(0x1c, 0x1c, 0x26)
    c.drawRect(0f, 0f, cardW.toFloat(), bmp.height.toFloat(), fill)
    if (photo != null && landscape) {
        c.drawBitmap(photo, null, Rect(0, 0, cardW, imgH), fill)
    } else if (photo != null) {
        val scale = max(cardW.toDouble() / photo.width, imgH.toDouble() / photo.height)
        val sw = max(1, (cardW / scale).toInt())
        val sh = max(1, (imgH / scale).toInt())
        val sx = (photo.width - sw) / 2
        val sy = (photo.height - sh) / 2
        c.drawBitmap(photo, Rect(sx, sy, sx + sw, sy + sh), Rect(0, 0, cardW, imgH), fill)
    }
    var y = imgH + 16
    hostPaint.color = Color.rgb(0x8f, 0x8f, 0x9c)
    c.drawText(host, pad.toFloat(), (y + 14).toFloat(), hostPaint)
    y += 26
    titlePaint.color = Color.rgb(0xf2, 0xf2, 0xf5)
    for (line in titleLines) {
        c.drawText(line, pad.toFloat(), (y + 20).toFloat(), titlePaint)
        y += 28
    }
    descPaint.color = Color.rgb(0xb7, 0xb7, 0xc2)
    y += 4
    for (line in descLines) {
        c.drawText(line, pad.toFloat(), (y + 16).toFloat(), descPaint)
        y += 22
    }
    val chip = RectF(chipX.toFloat(), chipY.toFloat(), (chipX + chipW).toFloat(), (chipY + chipH).toFloat())
    fill.color = Color.argb((0.78f * 255).toInt(), 15, 15, 20)
    c.drawRoundRect(chip, 6f, 6f, fill)
    fill.style = Paint.Style.STROKE
    fill.strokeWidth = 1f
    fill.color = Color.argb((0.35f * 255).toInt(), 242, 242, 245)
    c.drawRoundRect(chip, 6f, 6f, fill)
    signPaint.color = Color.rgb(0xf2, 0xf2, 0xf5)
    c.drawText(sign, (chipX + 10).toFloat(), (chipY + 19).toFloat(), signPaint)
    photo?.recycle()
    val out = ByteArrayOutputStream()
    bmp.compress(Bitmap.CompressFormat.JPEG, 72, out)
    bmp.recycle()
    out.toByteArray()
}.getOrNull()

actual fun decodeDataImage(dataUrl: String): ImageBitmap? {
    val bytes = dataUrlBytes(dataUrl) ?: return null
    return BitmapFactory.decodeByteArray(bytes, 0, bytes.size)?.asImageBitmap()
}

private fun textPaint(size: Float, bold: Boolean) = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    textSize = size
    typeface = if (bold) Typeface.DEFAULT_BOLD else Typeface.DEFAULT
    color = Color.WHITE
}
