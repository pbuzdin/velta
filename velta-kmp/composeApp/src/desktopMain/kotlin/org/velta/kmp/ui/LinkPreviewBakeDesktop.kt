package org.velta.kmp.ui

import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.toComposeImageBitmap
import java.awt.BasicStroke
import java.awt.Color
import java.awt.Font
import java.awt.RenderingHints
import java.awt.geom.RoundRectangle2D
import java.awt.image.BufferedImage
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import javax.imageio.IIOImage
import javax.imageio.ImageIO
import javax.imageio.ImageWriteParam
import kotlin.math.ceil
import kotlin.math.max
import kotlin.math.round

/** Desktop card: java.awt BufferedImage, JPEG 0.72. Logical size is 480px (not the web 2x canvas). */
actual fun bakePreviewJpeg(preview: LinkPreview, url: String): ByteArray? = runCatching {
    val photo = preview.image?.let { dataUrlBytes(it) }?.let { ImageIO.read(ByteArrayInputStream(it)) }
    val hostFont = Font(Font.SANS_SERIF, Font.PLAIN, 14)
    val titleFont = Font(Font.SANS_SERIF, Font.BOLD, 22)
    val descFont = Font(Font.SANS_SERIF, Font.PLAIN, 16)
    val signFont = Font(Font.SANS_SERIF, Font.BOLD, 16)
    val probe = BufferedImage(1, 1, BufferedImage.TYPE_INT_RGB).createGraphics()
    try {
        fun widthOf(font: Font, s: String): Float {
            probe.font = font
            return probe.fontMetrics.stringWidth(s).toFloat()
        }
        val pad = 16
        val cardW = PREVIEW_CARD_W
        val maxW = (cardW - pad * 2).toFloat()
        val sign = "Sent with Velta"
        val chipW = ceil(widthOf(signFont, sign).toDouble()).toInt() + 20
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
        val titleLines = wrapLines(title, maxW) { widthOf(titleFont, it) }.take(2)
        val descLines = preview.description?.let { wrapLines(it, maxW) { widthOf(descFont, it) }.take(3) }.orEmpty()
        val hostMax = if (photo != null) maxW else max(40f, (chipX - pad - 8).toFloat())
        val host = wrapLines(hostOf(url) ?: "", hostMax) { widthOf(hostFont, it) }.firstOrNull().orEmpty()
        val textH = 16 + 18 + 8 + titleLines.size * 28 +
            (if (descLines.isNotEmpty()) 8 + descLines.size * 22 else 0) + 16
        val img = BufferedImage(cardW, (imgH + textH).coerceAtLeast(1), BufferedImage.TYPE_INT_RGB)
        val g = img.createGraphics()
        try {
            g.setRenderingHint(RenderingHints.KEY_TEXT_ANTIALIASING, RenderingHints.VALUE_TEXT_ANTIALIAS_ON)
            g.setRenderingHint(RenderingHints.KEY_ANTIALIASING, RenderingHints.VALUE_ANTIALIAS_ON)
            g.color = Color(0x1c, 0x1c, 0x26)
            g.fillRect(0, 0, cardW, img.height)
            if (photo != null && landscape) {
                g.drawImage(photo, 0, 0, cardW, imgH, null)
            } else if (photo != null) {
                val scale = max(cardW.toDouble() / photo.width, imgH.toDouble() / photo.height)
                val sw = max(1, (cardW / scale).toInt())
                val sh = max(1, (imgH / scale).toInt())
                val sx = (photo.width - sw) / 2
                val sy = (photo.height - sh) / 2
                g.drawImage(photo, 0, 0, cardW, imgH, sx, sy, sx + sw, sy + sh, null)
            }
            var y = imgH + 16
            g.color = Color(0x8f, 0x8f, 0x9c)
            g.font = hostFont
            g.drawString(host, pad, y + 14)
            y += 26
            g.color = Color(0xf2, 0xf2, 0xf5)
            g.font = titleFont
            for (line in titleLines) {
                g.drawString(line, pad, y + 20)
                y += 28
            }
            g.color = Color(0xb7, 0xb7, 0xc2)
            g.font = descFont
            y += 4
            for (line in descLines) {
                g.drawString(line, pad, y + 16)
                y += 22
            }
            val chip = RoundRectangle2D.Float(chipX.toFloat(), chipY.toFloat(), chipW.toFloat(), chipH.toFloat(), 12f, 12f)
            g.color = Color(15, 15, 20, (0.78f * 255).toInt())
            g.fill(chip)
            g.color = Color(242, 242, 245, (0.35f * 255).toInt())
            g.stroke = BasicStroke(1f)
            g.draw(chip)
            g.font = signFont
            g.color = Color(0xf2, 0xf2, 0xf5)
            g.drawString(sign, chipX + 10, chipY + 19)
        } finally {
            g.dispose()
        }
        val out = ByteArrayOutputStream()
        val writer = ImageIO.getImageWritersByFormatName("jpeg").next()
        val param = writer.defaultWriteParam
        if (param.canWriteCompressed()) {
            param.compressionMode = ImageWriteParam.MODE_EXPLICIT
            param.compressionQuality = 0.72f
        }
        writer.output = ImageIO.createImageOutputStream(out)
        try {
            writer.write(null, IIOImage(img, null, null), param)
        } finally {
            writer.dispose()
        }
        out.toByteArray()
    } finally {
        probe.dispose()
    }
}.getOrNull()

actual fun decodeDataImage(dataUrl: String): ImageBitmap? {
    val bytes = dataUrlBytes(dataUrl) ?: return null
    return runCatching { ImageIO.read(ByteArrayInputStream(bytes))?.toComposeImageBitmap() }.getOrNull()
}
