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

/** A platform with a database key has one live mode (`VeltaEncrypted`); a legacy
 *  `standard` marker on it is upgraded in place on boot. Keyless desktop has no
 *  database key and stays Standard. */
internal fun resolvedStorageMode(file: StorageMode?, platformEncrypts: Boolean): StorageMode =
    if (platformEncrypts) StorageMode.VeltaEncrypted
    else file ?: StorageMode.Standard

internal fun storageNoticeOffersScreen(text: String): Boolean =
    text.contains(STORAGE_CONVERT_MARK)

/**
 * What to do before the core starts.
 * [converting] is the parked pre-convert tree. [legacy] is the archive kept after a finished convert.
 */
internal enum class StorageBoot {
    Keyed,
    RestoreConverting,
    ArchiveConverting,
    RestoreLegacy,
}

/** Boot recovery and action (#916). Only interrupted old cutovers trigger
 *  park/legacy recovery; once the live tree is complete, any `standard`
 *  marker boots `Keyed` so the shim's pre-open `db_key::prepare` pass converts
 *  plaintext DBs to SQLCipher before core opens them. */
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
    else -> StorageBoot.Keyed
}

/** Whether boot may rewrite a `standard` marker, asked after the recovery action.
 *  While the parked tree is still there (its archive rename failed), the marker
 *  is what says the live tree is the good one: without it the next boot would
 *  answer [StorageBoot.RestoreConverting] and delete the live tree. */
internal fun upgradesStorageMarker(mode: StorageMode?, converting: Boolean): Boolean =
    mode == StorageMode.Standard && !converting

/** Conversion into plaintext storage is retired (#916). */
internal fun showStorageConvert(mode: StorageMode, legacyPresent: Boolean, platformCan: Boolean): Boolean = false

/** Manual opt-in for a leftover standard tree (startup also auto-upgrades).
 *  Safe in place: the shim converts plaintext DBs before opening accounts. */
internal fun showStorageOptIn(mode: StorageMode, platformCan: Boolean): Boolean =
    platformCan && mode == StorageMode.Standard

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
