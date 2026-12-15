package org.velta.kmp.ui

import kotlin.io.encoding.Base64
import kotlin.io.encoding.ExperimentalEncodingApi

/*
 * Own-key fingerprint for the drawer head (support report after #841).
 * Core refuses get_contact_encryption_info for the SELF contact (id 1:
 * "Can not provide encryption info for special contact"), so #841's lookup
 * always failed and the head stayed a plain initials tile. Same route as
 * the web app (app/js/app.js wireFingerprints + avatar.js
 * fingerprintFromVcard): make_vcard([1]) carries our public key, and the
 * OpenPGP fingerprint of its primary key packet is the identity.
 */

private val VCARD_KEY = Regex(
    "KEY(?::|;[^\\r\\n]*:)data:application/pgp-keys;base64\\\\?,([A-Za-z0-9+/=]+)",
    RegexOption.IGNORE_CASE,
)
private val VCARD_FOLD = Regex("\\r?\\n[ \\t]")

/** Fingerprint hex (uppercase) of our own key from `make_vcard([1])`; null
 *  when the profile has no key yet or the vCard cannot be read. */
@OptIn(ExperimentalEncodingApi::class)
fun selfFingerprintFromVcard(vcard: String?): String? {
    if (vcard.isNullOrBlank()) return null
    val unfolded = vcard.replace(VCARD_FOLD, "")
    val b64 = VCARD_KEY.find(unfolded)?.groupValues?.get(1) ?: return null
    val bytes = runCatching { Base64.Default.decode(b64) }.getOrNull() ?: return null
    return fingerprintFromPublicKeyPackets(bytes)
}

private fun u(b: ByteArray, i: Int): Int = b[i].toInt() and 0xff

/** Body of the first public-key packet (tag 6), walking new- and old-format headers. */
internal fun firstPublicKeyPacketBody(bytes: ByteArray): ByteArray? {
    var i = 0
    while (i < bytes.size) {
        val b = u(bytes, i)
        if (b and 0x80 == 0) return null
        val tag: Int
        val hdr: Int
        val len: Int
        if (b and 0x40 != 0) {
            tag = b and 0x3f
            if (i + 1 >= bytes.size) return null
            val l1 = u(bytes, i + 1)
            when {
                l1 < 192 -> { hdr = 2; len = l1 }
                l1 < 224 -> {
                    if (i + 2 >= bytes.size) return null
                    hdr = 3; len = ((l1 - 192) shl 8) + u(bytes, i + 2) + 192
                }
                l1 == 255 -> {
                    if (i + 5 >= bytes.size) return null
                    hdr = 6
                    len = (u(bytes, i + 2) shl 24) or (u(bytes, i + 3) shl 16) or (u(bytes, i + 4) shl 8) or u(bytes, i + 5)
                }
                else -> return null // partial body lengths: not used for keys
            }
        } else {
            tag = (b shr 2) and 0x0f
            when (b and 0x03) {
                0 -> { if (i + 1 >= bytes.size) return null; hdr = 2; len = u(bytes, i + 1) }
                1 -> {
                    if (i + 2 >= bytes.size) return null
                    hdr = 3; len = (u(bytes, i + 1) shl 8) or u(bytes, i + 2)
                }
                2 -> {
                    if (i + 4 >= bytes.size) return null
                    hdr = 5
                    len = (u(bytes, i + 1) shl 24) or (u(bytes, i + 2) shl 16) or (u(bytes, i + 3) shl 8) or u(bytes, i + 4)
                }
                else -> return null
            }
        }
        if (len < 0 || i + hdr + len > bytes.size) return null
        if (tag == 6) return bytes.copyOfRange(i + hdr, i + hdr + len)
        i += hdr + len
    }
    return null
}

/** v4 = SHA-1 of 0x99||len16||body; v6 = SHA-256 of 0x9B||len32||body (first 40 hex, as core prints it). */
fun fingerprintFromPublicKeyPackets(bytes: ByteArray): String? {
    val pkt = firstPublicKeyPacketBody(bytes) ?: return null
    if (pkt.isEmpty()) return null
    val n = pkt.size
    return when (u(pkt, 0)) {
        4 -> sha1(byteArrayOf(0x99.toByte(), (n shr 8).toByte(), n.toByte()) + pkt).toHexUpper()
        6 -> sha256(
            byteArrayOf(0x9b.toByte(), (n ushr 24).toByte(), (n shr 16).toByte(), (n shr 8).toByte(), n.toByte()) + pkt,
        ).toHexUpper().take(40)
        else -> null
    }
}

private fun ByteArray.toHexUpper(): String {
    val hex = "0123456789ABCDEF"
    val sb = StringBuilder(size * 2)
    for (b in this) {
        val v = b.toInt() and 0xff
        sb.append(hex[v shr 4]).append(hex[v and 0x0f])
    }
    return sb.toString()
}

/** SHA-1 / SHA-256 digest; platform implementation (java.security on Android and desktop). */
internal expect fun digestBytes(algorithm: String, data: ByteArray): ByteArray

private fun sha1(msg: ByteArray) = digestBytes("SHA-1", msg)
private fun sha256(msg: ByteArray) = digestBytes("SHA-256", msg)
