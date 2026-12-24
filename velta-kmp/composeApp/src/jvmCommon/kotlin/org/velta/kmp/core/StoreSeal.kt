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
 * v2 (#621 subkey fix): "vls1:2:" + base64(12-byte nonce | AES-256-GCM
 * ciphertext+tag). The AES key is HKDF-SHA256(DEK, info =
 * "velta-kmp/send-later/v2"), and the AAD is the version tag plus the store
 * id ("vls1:2:" | "velta-scheduled"), so a blob from another store or format
 * does not open.
 *
 * v1 (read only): "vls1:" + base64(...), key HMAC-SHA256(DEK,
 * "velta-kmp/send-later/v1"), AAD the prefix. Still opened, and reported by
 * [isLegacy] so the vault re-seals it as v2.
 *
 * The outer prefix stays "vls1:" so an older build sees a v2 queue as sealed
 * (and locked), never as plaintext JSON it could replace.
 */
internal object StoreSeal {
    private const val PREFIX = "vls1:"
    private const val V2_TAG = "vls1:2:"
    private val LABEL_V1 = "velta-kmp/send-later/v1".toByteArray(Charsets.UTF_8)
    private val INFO_V2 = "velta-kmp/send-later/v2".toByteArray(Charsets.UTF_8)
    private val AAD_V1 = PREFIX.toByteArray(Charsets.UTF_8)
    /** The store this seal protects (bound as AAD). */
    private val STORE_ID = "velta-scheduled".toByteArray(Charsets.UTF_8)
    private val AAD_V2 = V2_TAG.toByteArray(Charsets.UTF_8) + STORE_ID

    private fun hmac(key: ByteArray, vararg parts: ByteArray): ByteArray {
        val mac = Mac.getInstance("HmacSHA256").apply { init(SecretKeySpec(key, "HmacSHA256")) }
        for (p in parts) mac.update(p)
        return mac.doFinal()
    }

    /** HKDF-SHA256 (RFC 5869), zero salt, 32-byte output. */
    private fun hkdfSha256(ikm: ByteArray, info: ByteArray): ByteArray {
        val prk = hmac(ByteArray(32), ikm)
        return hmac(prk, info, byteArrayOf(1))
    }

    private fun decodeHex(hex: String): ByteArray? {
        if (hex.length % 2 != 0) return null
        val out = ByteArray(hex.length / 2)
        for (i in out.indices) {
            val hi = Character.digit(hex[2 * i], 16)
            val lo = Character.digit(hex[2 * i + 1], 16)
            if (hi < 0 || lo < 0) return null
            out[i] = ((hi shl 4) or lo).toByte()
        }
        return out
    }

    private fun dekBytes(dekHex: String): ByteArray? = decodeHex(dekHex)?.takeIf { it.size == 32 }

    private fun keyV2(dekHex: String): SecretKeySpec? =
        dekBytes(dekHex)?.let { SecretKeySpec(hkdfSha256(it, INFO_V2), "AES") }

    private fun keyV1(dekHex: String): SecretKeySpec? =
        dekBytes(dekHex)?.let { SecretKeySpec(hmac(it, LABEL_V1), "AES") }

    /** A v1 sealed document (needs re-sealing as v2). */
    fun isLegacy(sealed: String): Boolean = sealed.startsWith(PREFIX) && !sealed.startsWith(V2_TAG)

    fun seal(dekHex: String, plain: String): String? {
        val key = keyV2(dekHex) ?: return null
        return try {
            val nonce = ByteArray(12).also { SecureRandom().nextBytes(it) }
            val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply {
                init(Cipher.ENCRYPT_MODE, key, GCMParameterSpec(128, nonce))
                updateAAD(AAD_V2)
            }
            V2_TAG + Base64.getEncoder().encodeToString(nonce + cipher.doFinal(plain.toByteArray(Charsets.UTF_8)))
        } catch (_: Exception) {
            null
        }
    }

    /** Null for a wrong key, a changed blob, or something that is not a sealed document. */
    fun open(dekHex: String, sealed: String): String? {
        if (!sealed.startsWith(PREFIX)) return null
        val v2 = sealed.startsWith(V2_TAG)
        val key = (if (v2) keyV2(dekHex) else keyV1(dekHex)) ?: return null
        return try {
            val raw = Base64.getDecoder().decode(sealed.removePrefix(if (v2) V2_TAG else PREFIX))
            if (raw.size < 12 + 16) return null
            val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply {
                init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, raw.copyOfRange(0, 12)))
                updateAAD(if (v2) AAD_V2 else AAD_V1)
            }
            String(cipher.doFinal(raw, 12, raw.size - 12), Charsets.UTF_8)
        } catch (_: Exception) {
            null
        }
    }

    /** Test helper: a v1 document as older builds wrote it. */
    internal fun sealV1ForTest(dekHex: String, plain: String): String? {
        val key = keyV1(dekHex) ?: return null
        val nonce = ByteArray(12).also { SecureRandom().nextBytes(it) }
        val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply {
            init(Cipher.ENCRYPT_MODE, key, GCMParameterSpec(128, nonce))
            updateAAD(AAD_V1)
        }
        return PREFIX + Base64.getEncoder().encodeToString(nonce + cipher.doFinal(plain.toByteArray(Charsets.UTF_8)))
    }
}
