package org.velta.kmp

import org.velta.kmp.core.StorageBoot
import org.velta.kmp.core.StorageMode
import org.velta.kmp.core.formatStorageBytes
import org.velta.kmp.core.importedAddrMatches
import org.velta.kmp.core.parseStorageMode
import org.velta.kmp.core.resolvedStorageMode
import org.velta.kmp.core.showStorageConvert
import org.velta.kmp.core.showStorageDelete
import org.velta.kmp.core.showStorageOptIn
import org.velta.kmp.core.storageBoot
import org.velta.kmp.core.storageNoticeOffersScreen
import org.velta.kmp.core.upgradesStorageMarker
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class StorageRulesTest {

    @Test
    fun bootAlwaysKeysCompletedTreesAndRecoversInterruptedCutovers() {
        assertEquals(StorageBoot.Keyed, storageBoot(null, accountsToml = true, converting = false, legacy = false))
        // Legacy standard marker on a complete tree boots keyed so shim prepare
        // converts plaintext DBs before the core opens them (#916).
        assertEquals(StorageBoot.Keyed, storageBoot(StorageMode.Standard, true, false, false))
        assertEquals(StorageBoot.Keyed, storageBoot(StorageMode.Standard, false, false, false))
        // Interrupted legacy cutovers keep their exact recovery actions.
        assertEquals(StorageBoot.RestoreLegacy, storageBoot(StorageMode.Standard, false, false, true))
        assertEquals(StorageBoot.RestoreConverting, storageBoot(null, true, true, false))
        assertEquals(StorageBoot.RestoreConverting, storageBoot(StorageMode.VeltaEncrypted, true, true, true))
        assertEquals(StorageBoot.ArchiveConverting, storageBoot(StorageMode.Standard, true, true, false))
        assertEquals(StorageMode.VeltaEncrypted, resolvedStorageMode(null, platformEncrypts = true))
        assertEquals(StorageMode.VeltaEncrypted, resolvedStorageMode(StorageMode.Standard, platformEncrypts = true))
        assertEquals(StorageMode.Standard, resolvedStorageMode(null, platformEncrypts = false))
        assertEquals(StorageMode.Standard, parseStorageMode(" standard "))
    }

    /** The boot order of AndroidCorePlatform.ensureEncryptedStorageModeForBoot:
     *  the recovery action, then the marker. */
    @Test
    fun failedArchiveNeverRestoresTheParkedTreeOverTheLiveOne() {
        var mode: StorageMode? = StorageMode.Standard
        var converting = true
        var legacy = true // the archive name is taken, so the rename fails
        fun boot(): StorageBoot {
            val action = storageBoot(mode, accountsToml = true, converting, legacy)
            if (action == StorageBoot.ArchiveConverting && !legacy) {
                converting = false
                legacy = true
            }
            if (upgradesStorageMarker(mode, converting)) mode = StorageMode.VeltaEncrypted
            return action
        }
        // Every boot retries the archive; RestoreConverting would delete the live tree.
        repeat(3) { assertEquals(StorageBoot.ArchiveConverting, boot()) }
        assertEquals(StorageMode.Standard, mode)
        // The user deleted the old archive: the rename works and the marker moves on.
        legacy = false
        assertEquals(StorageBoot.ArchiveConverting, boot())
        assertEquals(StorageMode.VeltaEncrypted, mode)
        assertEquals(StorageBoot.Keyed, boot())
    }

    @Test
    fun plaintextConversionRetiredAndManualOptInAvailableOnLeftoverStandard() {
        assertTrue(storageNoticeOffersScreen("Open \"Privacy & security\" → \"Convert to upstream-compatible storage\""))
        assertFalse(storageNoticeOffersScreen("messages are end-to-end encrypted"))
        assertFalse(showStorageConvert(StorageMode.VeltaEncrypted, legacyPresent = false, platformCan = true))
        assertFalse(showStorageConvert(StorageMode.VeltaEncrypted, legacyPresent = true, platformCan = true))
        assertFalse(showStorageConvert(StorageMode.Standard, legacyPresent = false, platformCan = true))
        assertFalse(showStorageConvert(StorageMode.VeltaEncrypted, legacyPresent = false, platformCan = false))
        assertTrue(showStorageOptIn(StorageMode.Standard, platformCan = true))
        assertFalse(showStorageOptIn(StorageMode.Standard, platformCan = false))
        assertFalse(showStorageOptIn(StorageMode.VeltaEncrypted, platformCan = true))
        assertTrue(showStorageDelete(true))
        assertFalse(showStorageDelete(false))
    }

    @Test
    fun importAddressAndSize() {
        assertTrue(importedAddrMatches("", "a@ex.org"))
        assertTrue(importedAddrMatches("  A@Ex.ORG ", "a@ex.org"))
        assertFalse(importedAddrMatches("a@ex.org", "b@ex.org"))
        assertFalse(importedAddrMatches("a@ex.org", null))
        assertEquals("0 B", formatStorageBytes(0))
        assertEquals("1.5 KB", formatStorageBytes(1536))
        assertEquals("1.0 MB", formatStorageBytes(1_048_576))
    }
}
