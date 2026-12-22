package org.velta.kmp.core

/** On-disk marker. Sibling of the accounts directory, never inside it. */
internal const val STORAGE_MODE_STANDARD = "standard"
internal const val STORAGE_MODE_ENCRYPTED = "velta-encrypted"

/** English sentence the core posts on an encrypted profile. It is not translated. */
internal const val STORAGE_CONVERT_MARK = "Convert to upstream-compatible storage"

internal enum class StorageMode { Standard, VeltaEncrypted }

internal fun parseStorageMode(raw: String?): StorageMode? = when (raw?.trim()) {
    STORAGE_MODE_STANDARD -> StorageMode.Standard
    STORAGE_MODE_ENCRYPTED -> StorageMode.VeltaEncrypted
    else -> null
}

/** No marker: Android keeps today's keyed boot. Desktop has no database key. */
internal fun resolvedStorageMode(file: StorageMode?, platformEncrypts: Boolean): StorageMode =
    file ?: if (platformEncrypts) StorageMode.VeltaEncrypted else StorageMode.Standard

internal fun storageNoticeOffersScreen(text: String): Boolean =
    text.contains(STORAGE_CONVERT_MARK)

/**
 * What to do before the core starts.
 * [converting] is the parked pre-convert tree. [legacy] is the archive kept after a finished convert.
 */
internal enum class StorageBoot {
    Keyless,
    Keyed,
    RestoreConverting,
    ArchiveConverting,
    RestoreLegacy,
}

internal fun storageBoot(
    mode: StorageMode?,
    accountsToml: Boolean,
    converting: Boolean,
    legacy: Boolean,
): StorageBoot = when {
    // Park is the good tree until the marker says the import finished.
    converting && mode != StorageMode.Standard -> StorageBoot.RestoreConverting
    converting && mode == StorageMode.Standard -> StorageBoot.ArchiveConverting
    // Marker without a live tree: the archive is the only copy.
    mode == StorageMode.Standard && !accountsToml && legacy -> StorageBoot.RestoreLegacy
    mode == StorageMode.Standard -> StorageBoot.Keyless
    else -> StorageBoot.Keyed
}

internal fun showStorageConvert(mode: StorageMode, legacyPresent: Boolean, platformCan: Boolean): Boolean =
    platformCan && mode == StorageMode.VeltaEncrypted && !legacyPresent

/**
 * Opt-in stays hidden: in place it cannot work. A keyed boot over the
 * plaintext standard tree fails with "file is not a database" and the
 * encrypted marker then strands every profile. Re-lands with a reverse
 * convert (export → import into a freshly keyed tree) once that path is
 * device-checked.
 */
internal fun showStorageOptIn(mode: StorageMode, platformCan: Boolean): Boolean = false

internal fun showStorageDelete(legacyPresent: Boolean): Boolean = legacyPresent

/** Blank export address skips the check. A different imported address is a failed convert. */
internal fun importedAddrMatches(exported: String, imported: String?): Boolean {
    if (exported.isBlank()) return true
    return exported.trim().equals(imported?.trim(), ignoreCase = true)
}

internal fun formatStorageBytes(n: Long): String {
    if (n < 1024) return "$n B"
    if (n < 1_048_576) return decimals(n / 1024.0, 1) + " KB"
    if (n < 1_073_741_824) return decimals(n / 1_048_576.0, 1) + " MB"
    return decimals(n / 1_073_741_824.0, 2) + " GB"
}

private fun decimals(n: Double, places: Int): String {
    var scale = 1.0
    repeat(places) { scale *= 10.0 }
    val scaled = kotlin.math.round(n * scale).toLong()
    val div = scale.toLong()
    val whole = scaled / div
    val frac = kotlin.math.abs(scaled % div).toString().padStart(places, '0')
    return "$whole.$frac"
}
