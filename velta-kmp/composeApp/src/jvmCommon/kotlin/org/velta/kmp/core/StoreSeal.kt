package org.velta.kmp.core

import java.security.SecureRandom
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/**
 * Seals small app-private documents (the Send later queue, #809) under the
 * database key (the DEK, 64 hex chars). The DEK is Keystore-wrapped, and
 * with the app lock on it only exists after the unlock flow, so a sealed
 * document cannot be read while the app is locked.
 *
 * Layout: "vls1:" + base64(12-byte nonce | AES-256-GCM ciphertext+tag). The
 * AES key is HMAC-SHA256(DEK, "velta-kmp/send-later/v1"), so the document
 * never uses the DEK itself. The prefix is bound in as AAD.
 */
internal object StoreSeal {
    private const val PREFIX = "vls1:"
    private val LABEL = "velta-kmp/send-later/v1".toByteArray(Charsets.UTF_8)
    private val AAD = PREFIX.toByteArray(Charsets.UTF_8)

    private fun subKey(dekHex: String): SecretKeySpec? {
        val dek = decodeHex(dekHex)
        if (dek == null || dek.size != 32) return null
        val mac = Mac.getInstance("HmacSHA256").apply { init(SecretKeySpec(dek, "HmacSHA256")) }
        return SecretKeySpec(mac.doFinal(LABEL), "AES")
    }

    fun seal(dekHex: String, plain: String): String? {
        val key = subKey(dekHex) ?: return null
        return try {
            val nonce = ByteArray(12).also { SecureRandom().nextBytes(it) }
            val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply {
                init(Cipher.ENCRYPT_MODE, key, GCMParameterSpec(128, nonce))
                updateAAD(AAD)
            }
            PREFIX + Base64.getEncoder().encodeToString(nonce + cipher.doFinal(plain.toByteArray(Charsets.UTF_8)))
        } catch (_: Exception) {
            null
        }
    }

    /** Null for a wrong key, a changed blob, or something that is not a sealed document. */
    fun open(dekHex: String, sealed: String): String? {
        if (!sealed.startsWith(PREFIX)) return null
        val key = subKey(dekHex) ?: return null
        return try {
            val raw = Base64.getDecoder().decode(sealed.removePrefix(PREFIX))
            if (raw.size < 12 + 16) return null
            val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply {
                init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, raw.copyOfRange(0, 12)))
                updateAAD(AAD)
            }
            String(cipher.doFinal(raw, 12, raw.size - 12), Charsets.UTF_8)
        } catch (_: Exception) {
            null
        }
    }
}
