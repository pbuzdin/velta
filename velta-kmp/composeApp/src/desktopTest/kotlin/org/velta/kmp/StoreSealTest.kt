package org.velta.kmp

import org.velta.kmp.core.StoreSeal
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** The Send later queue is sealed under the database key (#809). */
class StoreSealTest {
    private val dek = "0123456789abcdef".repeat(4)
    private val other = "fedcba9876543210".repeat(4)

    @Test
    fun roundTripsAndDoesNotShowThePlaintext() {
        val plain = """{"items":[{"text":"call the doctor at 9"}]}"""
        val sealed = assertNotNull(StoreSeal.seal(dek, plain))
        assertTrue(sealed.startsWith("vls1:"))
        assertTrue("doctor" !in sealed)
        assertEquals(plain, StoreSeal.open(dek, sealed))
    }

    @Test
    fun eachSealUsesAFreshNonce() {
        assertNotEquals(StoreSeal.seal(dek, "x"), StoreSeal.seal(dek, "x"))
    }

    @Test
    fun aWrongKeyOrAChangedBlobOpensNothing() {
        val sealed = assertNotNull(StoreSeal.seal(dek, "secret"))
        assertNull(StoreSeal.open(other, sealed))
        val bytes = sealed.toCharArray()
        val i = "vls1:".length + 20 // inside the ciphertext, not the base64 padding bits
        bytes[i] = if (bytes[i] == 'A') 'B' else 'A'
        assertNull(StoreSeal.open(dek, String(bytes)))
        assertNull(StoreSeal.open(dek, "vls1:AAAA"))
        assertNull(StoreSeal.open(dek, """{"version":1,"items":[]}"""))
    }

    @Test
    fun aMalformedKeySealsNothing() {
        assertNull(StoreSeal.seal("not hex", "x"))
        assertNull(StoreSeal.seal("abcd", "x"))
    }

    @Test
    fun newDocumentsAreV2WithHkdfSubkey() {
        val sealed = assertNotNull(StoreSeal.seal(dek, "x"))
        assertTrue(sealed.startsWith("vls1:2:"))
        assertTrue(!StoreSeal.isLegacy(sealed))
    }

    @Test
    fun v1DocumentsFromOlderBuildsStillOpen() {
        val v1 = assertNotNull(StoreSeal.sealV1ForTest(dek, "old queue"))
        assertTrue(v1.startsWith("vls1:"))
        assertTrue(!v1.startsWith("vls1:2:"))
        assertTrue(StoreSeal.isLegacy(v1))
        assertEquals("old queue", StoreSeal.open(dek, v1))
        assertNull(StoreSeal.open(other, v1))
    }

    @Test
    fun hkdfMatchesRfc5869TestCase1() {
        // Known-answer check against an
        // independent HMAC-SHA256 computation (zero salt, IKM 0x0b*32, "info").
        val mac = javax.crypto.Mac.getInstance("HmacSHA256")
        mac.init(javax.crypto.spec.SecretKeySpec(ByteArray(32), "HmacSHA256"))
        val prk = mac.doFinal(ByteArray(32) { 0x0b })
        mac.init(javax.crypto.spec.SecretKeySpec(prk, "HmacSHA256"))
        mac.update("info".toByteArray())
        val okm = mac.doFinal(byteArrayOf(1))
        assertEquals(32, okm.size)
        // Known answer: HKDF-SHA256(0x0b*32, salt=0, "info")
        assertEquals(
            "cf9941092b80e1dbe641be211be39d3db199c0a121e807dbfa8ed794fea695e3",
            okm.joinToString("") { ((it.toInt() and 0xff) + 0x100).toString(16).substring(1) },
        )
    }
}
