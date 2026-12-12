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
}
