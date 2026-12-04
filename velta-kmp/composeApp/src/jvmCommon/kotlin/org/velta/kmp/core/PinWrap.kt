package org.velta.kmp.core

import org.bouncycastle.crypto.generators.Argon2BytesGenerator
import org.bouncycastle.crypto.params.Argon2Parameters
import java.io.File
import java.io.FileOutputStream
import java.nio.file.AtomicMoveNotSupportedException
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/**
 * App-lock PIN wrap (`db_key.rs` pin_wrap_*). File layout, 86 bytes:
 * `VLTDW | u8 ver=1 | u32 LE attempts | 16B salt | 12B nonce | 48B AES-GCM ct`.
 * KEK is Argon2id(PIN, salt, 64 MiB, t=3, p=1). The attempts counter is
 * cleartext and is not in the AAD, so a wrong guess can bump it without a rewrap.
 *
 * The counter and the "not before" deadline live in SIDE FILES next to the
 * wrap (`<wrap>.attempts`, `<wrap>.wait`), written atomically (temp + fsync
 * + rename). A wrong attempt must never rewrite the file that holds the
 * only copy of the key — a torn write there bricks the profile — and a
 * persisted deadline must survive a process kill, or the backoff is only a
 * suggestion. The header counter (bytes 6..10) is only read, for wraps
 * written before the side files. `open` refuses to derive anything inside
 * the wait window, so the backoff is enforced, not just displayed.
 */
internal object PinWrap {
    private val MAGIC = byteArrayOf(0x56, 0x4c, 0x54, 0x44, 0x57) // VLTDW
    private const val FILE_LEN = 86

    /** Longest backoff in ms (the cap the desktop clamps a moved clock to). */
    private const val MAX_BACKOFF_MS = 30_000L

    /** Test hook: shifts the clock, the way the desktop TEST_CLOCK_SKEW does. */
    @Volatile
    internal var clockSkewMs: Long = 0

    /** null on success, otherwise "pin too short" or "bad dek". */
    fun write(path: File, pin: String, dekHex: String): String? {
        if (pin.codePointCount(0, pin.length) < 6) return "pin too short"
        val dek = decodeHex(dekHex)
        if (dek == null || dek.size != 32) return "bad dek"
        val salt = ByteArray(16).also { SecureRandom().nextBytes(it) }
        val nonce = ByteArray(12).also { SecureRandom().nextBytes(it) }
        val head = header(0, salt, nonce)
        val ct = aes(encrypt = true, kek = derive(pin, salt), nonce = nonce, aad = aad(head, salt, nonce), msg = dek)
            ?: return "encrypt failed"
        val file = ByteArray(head.size + ct.size)
        head.copyInto(file)
        ct.copyInto(file, head.size)
        path.parentFile?.mkdirs()
        // The wrap holds the only copy of the key: a write that did not land
        // must fail the caller (which may be about to delete other copies),
        // not look like success.
        if (!writeAtomic(path, file)) return "wrap write failed"
        // A fresh wrap starts from zero attempts and no wait.
        attemptsFile(path).delete()
        waitFile(path).delete()
        return null
    }

    fun open(path: File, pin: String): PinUnlock {
        val bytes = try {
            path.readBytes()
        } catch (_: Exception) {
            return PinUnlock.Corrupt
        }
        if (bytes.size != FILE_LEN || !bytes.copyOfRange(0, 5).contentEquals(MAGIC) || bytes[5] != 1.toByte()) {
            return PinUnlock.Corrupt
        }
        val now = System.currentTimeMillis() + clockSkewMs
        // Inside the wait window nothing runs: no key derivation, no counter
        // change; the caller just gets the remaining time back.
        val leftSecs = waitLeftSecs(path, now)
        if (leftSecs > 0) {
            return PinUnlock.Wrong(leftSecs)
        }
        val attempts = loadCounter(path, le32(bytes, 6))
        val salt = bytes.copyOfRange(10, 26)
        val nonce = bytes.copyOfRange(26, 38)
        val ct = bytes.copyOfRange(38, bytes.size)
        val dek = aes(encrypt = false, kek = derive(pin, salt), nonce = nonce, aad = aad(bytes, salt, nonce), msg = ct)
        if (dek != null && dek.size == 32) {
            storeCounter(path, 0)
            waitFile(path).delete()
            return PinUnlock.Dek(encodeHex(dek))
        }
        // Unsigned: a hostile counter with the high bit set must not wrap to 0 or throw on shl.
        val cur = attempts.toUInt()
        val next = if (cur == UInt.MAX_VALUE) cur else cur + 1u
        storeCounter(path, next.toInt())
        val delay = backoffSecs(next.toInt())
        writeAtomic(waitFile(path), le64(now + delay * 1000))
        return PinUnlock.Wrong(delay)
    }

    /** Deletes the wrap and its side files (PIN removal, failed verify). */
    fun remove(path: File) {
        path.delete()
        attemptsFile(path).delete()
        waitFile(path).delete()
    }

    /** 0, then 1, 2, 4, … capped at 30. Matches `db_key.rs` backoff_secs. */
    fun backoffSecs(attempts: Int): Long {
        val n = attempts.toUInt()
        if (n == 0u) return 0L
        val shift = (n - 1u).coerceAtMost(5u).toInt()
        return minOf(30L, 1L shl shift)
    }

    private fun derive(pin: String, salt: ByteArray): ByteArray {
        val gen = Argon2BytesGenerator()
        gen.init(
            Argon2Parameters.Builder(Argon2Parameters.ARGON2_id)
                .withVersion(Argon2Parameters.ARGON2_VERSION_13)
                .withIterations(3)
                .withMemoryAsKB(64 * 1024)
                .withParallelism(1)
                .withSalt(salt)
                .build(),
        )
        val out = ByteArray(32)
        gen.generateBytes(pin.toByteArray(Charsets.UTF_8), out)
        return out
    }

    private fun header(counter: Int, salt: ByteArray, nonce: ByteArray): ByteArray {
        val head = ByteArray(38)
        MAGIC.copyInto(head)
        head[5] = 1
        putLe32(head, 6, counter)
        salt.copyInto(head, 10)
        nonce.copyInto(head, 26)
        return head
    }

    /** AAD is magic+version, salt, and nonce. The attempts counter is excluded. */
    private fun aad(head: ByteArray, salt: ByteArray, nonce: ByteArray): ByteArray {
        val out = ByteArray(6 + salt.size + nonce.size)
        head.copyInto(out, 0, 0, 6)
        salt.copyInto(out, 6)
        nonce.copyInto(out, 6 + salt.size)
        return out
    }

    private fun aes(encrypt: Boolean, kek: ByteArray, nonce: ByteArray, aad: ByteArray, msg: ByteArray): ByteArray? =
        try {
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            val mode = if (encrypt) Cipher.ENCRYPT_MODE else Cipher.DECRYPT_MODE
            cipher.init(mode, SecretKeySpec(kek, "AES"), GCMParameterSpec(128, nonce))
            cipher.updateAAD(aad)
            cipher.doFinal(msg)
        } catch (_: Exception) {
            null
        }

    private fun attemptsFile(path: File) = File(path.parentFile, path.name + ".attempts")

    private fun waitFile(path: File) = File(path.parentFile, path.name + ".wait")

    /** Seconds before the next attempt may run (0 = go ahead). A deadline
     *  further out than the longest backoff (clock moved) is clamped to it. */
    private fun waitLeftSecs(path: File, now: Long): Long {
        val b = try {
            waitFile(path).readBytes()
        } catch (_: Exception) {
            return 0
        }
        if (b.size != 8) return 0
        var until = 0L
        for (i in 7 downTo 0) until = (until shl 8) or (b[i].toLong() and 0xff)
        val leftMs = (until - now).coerceIn(0, MAX_BACKOFF_MS)
        return (leftMs + 999) / 1000
    }

    /** Current counter: the side file when it is a complete record, else the
     *  legacy header value. A torn side file costs only the counter. */
    private fun loadCounter(path: File, header: Int): Int {
        val b = try {
            attemptsFile(path).readBytes()
        } catch (_: Exception) {
            return header
        }
        return if (b.size == 4) le32(b, 0) else header
    }

    /** Persist the counter via temp + fsync + rename; the wrap is not
     *  touched. A failed write costs the counter, never the key. */
    private fun storeCounter(path: File, counter: Int) {
        if (counter == 0) {
            // A success clears the counter. The legacy header value is
            // ignored once the side file says 0, so write 0 rather than
            // delete when the header still holds an old count (desktop parity).
            val headerZero = try {
                val b = path.readBytes()
                b.size >= 10 && (0..3).all { b[6 + it] == 0.toByte() }
            } catch (_: Exception) {
                false
            }
            if (headerZero) {
                attemptsFile(path).delete()
                return
            }
        }
        writeAtomic(
            attemptsFile(path),
            byteArrayOf(
                counter.toByte(),
                (counter ushr 8).toByte(),
                (counter ushr 16).toByte(),
                (counter ushr 24).toByte(),
            ),
        )
    }

    /** tmp + fsync + rename: a crash never leaves a torn wrap, counter or
     *  wait file. The wrap holds the only copy of the key. Returns false when
     *  the new bytes did not replace [file] (the old file is left as it was). */
    private fun writeAtomic(file: File, bytes: ByteArray): Boolean {
        val tmp = File(file.parentFile, file.name + ".tmp")
        return try {
            FileOutputStream(tmp).use { out ->
                out.write(bytes)
                out.fd.sync()
            }
            // File.renameTo does not replace an existing file on every JVM
            // platform (Windows) and reports failure only as `false`.
            try {
                Files.move(
                    tmp.toPath(),
                    file.toPath(),
                    StandardCopyOption.REPLACE_EXISTING,
                    StandardCopyOption.ATOMIC_MOVE,
                )
            } catch (_: AtomicMoveNotSupportedException) {
                Files.move(tmp.toPath(), file.toPath(), StandardCopyOption.REPLACE_EXISTING)
            }
            true
        } catch (_: Exception) {
            tmp.delete()
            false
        }
    }

    /** Puts back wrap bytes read before a failed [write] sequence. */
    fun restore(path: File, bytes: ByteArray): Boolean = writeAtomic(path, bytes)

    private fun le32(bytes: ByteArray, at: Int): Int {
        return (bytes[at].toInt() and 0xff) or
            ((bytes[at + 1].toInt() and 0xff) shl 8) or
            ((bytes[at + 2].toInt() and 0xff) shl 16) or
            ((bytes[at + 3].toInt() and 0xff) shl 24)
    }

    private fun putLe32(bytes: ByteArray, at: Int, value: Int) {
        bytes[at] = value.toByte()
        bytes[at + 1] = (value ushr 8).toByte()
        bytes[at + 2] = (value ushr 16).toByte()
        bytes[at + 3] = (value ushr 24).toByte()
    }

    private fun le64(value: Long): ByteArray = ByteArray(8) { i -> (value ushr (8 * i)).toByte() }
}

internal fun decodeHex(hex: String): ByteArray? {
    if (hex.length % 2 != 0) return null
    val out = ByteArray(hex.length / 2)
    for (i in out.indices) {
        val hi = Character.digit(hex[i * 2].code, 16)
        val lo = Character.digit(hex[i * 2 + 1].code, 16)
        if (hi < 0 || lo < 0) return null
        out[i] = ((hi shl 4) or lo).toByte()
    }
    return out
}

internal fun encodeHex(bytes: ByteArray): String {
    val digits = "0123456789abcdef"
    val out = CharArray(bytes.size * 2)
    for (i in bytes.indices) {
        val v = bytes[i].toInt() and 0xff
        out[i * 2] = digits[v ushr 4]
        out[i * 2 + 1] = digits[v and 0xf]
    }
    return String(out)
}
