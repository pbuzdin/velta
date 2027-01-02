package org.velta.kmp

import android.content.ComponentName
import android.content.Context
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import android.content.pm.PackageManager
import org.velta.kmp.ui.AppIconChoice
import org.velta.kmp.ui.APP_ICON_PREF
import org.velta.kmp.ui.launcherAliasState
import org.velta.kmp.ui.notificationIconName
import org.velta.kmp.core.CorePlatform
import org.velta.kmp.core.JniDashTransport
import org.velta.kmp.core.JniLoopTransport
import org.velta.kmp.core.JniRpcTransport
import org.velta.kmp.core.RpcShim
import org.velta.kmp.core.RpcTransport
import org.velta.kmp.core.StoreSeal
import org.velta.kmp.core.PinUnlock
import org.velta.kmp.core.PinWrap
import org.velta.kmp.core.STORAGE_MODE_ENCRYPTED
import org.velta.kmp.core.STORAGE_MODE_STANDARD
import org.velta.kmp.core.StorageBoot
import org.velta.kmp.core.VeltaKeystore
import org.velta.kmp.core.VeltaLock
import org.velta.kmp.core.parseStorageMode
import org.velta.kmp.core.storageBoot
import org.velta.kmp.core.upgradesStorageMarker
import java.io.File

/**
 * Android platform: accounts under `filesDir/accounts`; the core runs
 * IN-PROCESS via the Rust cdylib shim (native/rpc-shim). JSON-RPC crosses
 * JNI (#357). No exec'd sidecar (issue #192 P1b).
 */
class AndroidCorePlatform(private val context: Context) : CorePlatform {

    /** DEK the running core was started with. Cleared when the core stops. */
    private var liveDek: String? = null

    /** Set for the window where a convert has parked the accounts dir. */
    @Volatile
    private var holdRecovery = false

    override fun appVersion(): String =
        runCatching { context.packageManager.getPackageInfo(context.packageName, 0).versionName }.getOrNull() ?: "?"

    override fun accountsDir(): String =
        File(context.filesDir, "accounts").apply { mkdirs() }.absolutePath

    // App-level settings (#321 step 5): SharedPreferences mirrors the web's
    // localStorage keys (dw-theme, velta-amoled, velta-accent, velta-lang).
    override fun pref(key: String): String? =
        context.getSharedPreferences("velta_prefs", Context.MODE_PRIVATE).getString(key, null)

    override fun setPref(key: String, value: String?) {
        context.getSharedPreferences("velta_prefs", Context.MODE_PRIVATE).edit().apply {
            if (value == null) remove(key) else putString(key, value)
        }.apply()
    }

    override fun setPrefs(updates: Map<String, String?>): Boolean {
        val editor = context.getSharedPreferences("velta_prefs", Context.MODE_PRIVATE).edit()
        for ((key, value) in updates) {
            if (value == null) editor.remove(key) else editor.putString(key, value)
        }
        return editor.commit()
    }

    override fun spawnRpcServer(accountsDir: String): RpcTransport? {
        ensureEncryptedStorageModeForBoot()
        // Database encryption at rest (#178 port): the DEK comes from the
        // Keystore wrap; null → "" runs keyless, which leaves
        // already-encrypted databases locked instead of recreating them.
        val dbKey = VeltaKeystore.getOrCreateDek(context) ?: ""
        return openShim(accountsDir, dbKey)
    }

    override fun connectHint(): String =
        "core shim missing — build native/rpc-shim (README) and copy into jniLibs"

    override fun stopRpcServer() {
        // Lock/core stop also drops the decrypted webxdc archive cache from RAM.
        org.velta.kmp.ui.clearCachedWebxdcArchive()
        if (RpcShim.available) RpcShim.stopCoreOnce()
        else org.velta.kmp.ui.BlobUnseal.wipeScratch()
    }

    override fun wipeUnsealedMediaCache() {
        org.velta.kmp.ui.BlobUnseal.wipeMediaCaches()
    }

    override fun loopAvailable(): Boolean = RpcShim.available && RpcShim.loopLinked()

    override fun openLoop(accountsDir: String): RpcTransport? {
        if (!loopAvailable()) return null
        return try {
            val code = RpcShim.startLoopOnce(accountsDir)
            if (code <= 0) null else JniLoopTransport()
        } catch (t: Throwable) {
            println("velta-kmp: loop start threw: $t")
            null
        }
    }

    override fun closeLoop() {
        if (!RpcShim.available) return
        try {
            RpcShim.stopLoopOnce()
        } catch (t: Throwable) {
            println("velta-kmp: loop stop threw: $t")
        }
    }

    override fun dashAvailable(): Boolean = RpcShim.available && RpcShim.dashLinked()

    override fun openDash(accountsDir: String): RpcTransport? {
        if (!dashAvailable()) return null
        return try {
            val code = RpcShim.startDashOnce(accountsDir, context.cacheDir.absolutePath)
            if (code <= 0) null else JniDashTransport()
        } catch (t: Throwable) {
            println("velta-kmp: dash start threw: $t")
            null
        }
    }

    override fun lanTransferAvailable(): Boolean = RpcShim.available

    override fun transferLanScanStart(): String =
        if (!RpcShim.available) "[]" else runCatching { RpcShim.transferLanScanStart() }.getOrDefault("[]")

    override fun transferLanScanPoll(): String =
        if (!RpcShim.available) "[]" else runCatching { RpcShim.transferLanScanPoll() }.getOrDefault("[]")

    override fun transferLanScanStop() {
        if (RpcShim.available) runCatching { RpcShim.transferLanScanStop() }
    }

    override fun transferLanConnect(receiverJson: String, senderName: String): String =
        if (!RpcShim.available) """{"error":"unavailable"}"""
        else runCatching { RpcShim.transferLanConnect(receiverJson, senderName) }
            .getOrElse { lanErrorJson(it.message ?: "connect failed") }

    override fun transferLanConfirm(): String =
        if (!RpcShim.available) """{"error":"unavailable"}"""
        else runCatching { RpcShim.transferLanConfirm() }
            .getOrElse { lanErrorJson(it.message ?: "confirm failed") }

    private fun lanErrorJson(message: String): String =
        JsonObject(mapOf("error" to JsonPrimitive(message))).toString()

    override fun transferLanCancel() {
        if (RpcShim.available) runCatching { RpcShim.transferLanCancel() }
    }

    override fun closeDash() {
        if (!RpcShim.available) return
        try {
            RpcShim.stopDashOnce()
        } catch (t: Throwable) {
            println("velta-kmp: dash stop threw: $t")
        }
    }

    override fun setNativeAppLocked(locked: Boolean) {
        RpcShim.setAppLockedSafe(locked)
    }

    override fun isAppLocked(): Boolean {
        val bio = VeltaLock.on(context) && VeltaLock.bioFile(context).exists()
        return bio || VeltaKeystore.pinFile(context).exists()
    }

    override fun isAppLockOn(): Boolean = VeltaLock.on(context)

    override fun appPinSupported(): Boolean = true

    override fun pinLockOn(): Boolean = VeltaKeystore.pinFile(context).exists()

    override fun unlockWithPin(pin: String): PinUnlock =
        PinWrap.open(VeltaKeystore.pinFile(context), pin)

    override fun setAppPin(oldPin: String?, newPin: String): String {
        val path = VeltaKeystore.pinFile(context)
        val dek = if (path.exists()) {
            if (oldPin == null) return "current-pin-required"
            when (val open = PinWrap.open(path, oldPin)) {
                is PinUnlock.Dek -> open.hex
                is PinUnlock.Wrong -> return "retry:${open.delaySecs}"
                PinUnlock.Corrupt -> return "corrupt"
                PinUnlock.Unsupported -> return "unsupported"
            }
        } else {
            // The running core's key only. getOrCreateDek would mint one over a keyless database.
            liveDek ?: return "no-key"
        }
        // The wrap is the only copy of the key: never delete one that was
        // there before this call. Put the old bytes back if the new one fails.
        val before = if (path.exists()) path.readBytes() else null
        PinWrap.write(path, newPin, dek)?.let { return it }
        if (PinWrap.open(path, newPin) !is PinUnlock.Dek) {
            if (before != null) PinWrap.restore(path, before) else PinWrap.remove(path)
            return "wrap verify failed"
        }
        VeltaKeystore.deletePlainWrap(context)
        liveDek = dek
        return "ok"
    }

    override fun clearAppPin(pin: String): String {
        val path = VeltaKeystore.pinFile(context)
        val dek = when (val open = PinWrap.open(path, pin)) {
            is PinUnlock.Dek -> open.hex
            is PinUnlock.Wrong -> return "retry:${open.delaySecs}"
            PinUnlock.Corrupt -> return "corrupt"
            PinUnlock.Unsupported -> return "unsupported"
        }
        // Biometric stays the root. Otherwise the DEK goes back into the
        // plain wrap before the PIN file is removed.
        if (!VeltaLock.on(context)) {
            if (!VeltaKeystore.storePlainWrapHex(context, dek)) return "keychain-unavailable"
        }
        PinWrap.remove(path)
        return "ok"
    }

    override fun storeSealing(): Boolean = true

    // The database key: the running core's, else the Keystore wrap. With the
    // app lock on, getOrCreateDek returns null until the unlock flow has
    // started the core, so a locked app cannot read the sealed store.
    private fun storeKey(): String? = liveDek ?: VeltaKeystore.getOrCreateDek(context)

    override fun sealStore(plain: String): String? = storeKey()?.let { StoreSeal.seal(it, plain) }

    override fun openStore(sealed: String): String? = storeKey()?.let { StoreSeal.open(it, sealed) }

    override fun legacySealedStore(sealed: String): Boolean = StoreSeal.isLegacy(sealed)

    override fun dropDek() {
        liveDek = null
    }

    /** Unlock path: the DEK comes from the auth-window unwrap, not the store. */
    override fun spawnRpcServerWithKey(accountsDir: String, dbKey: String): RpcTransport? {
        // #916: keyed unlock paths always pass their DEK; shim prepare migrates
        // any plaintext DBs before the core opens them.
        ensureEncryptedStorageModeForBoot()
        return openShim(accountsDir, dbKey)
    }

    override fun readStorageMode(): String? =
        modeFile().takeIf { it.isFile }?.readText()?.trim()?.ifBlank { null }

    override fun writeStorageMode(mode: String): Boolean {
        if (mode != STORAGE_MODE_STANDARD && mode != STORAGE_MODE_ENCRYPTED) return false
        return try {
            val tmp = File(context.filesDir, "velta-storage-mode.tmp")
            tmp.writeText(mode)
            val dest = modeFile()
            if (dest.exists() && !dest.delete()) return false
            tmp.renameTo(dest)
        } catch (_: Exception) {
            false
        }
    }

    override fun storageLegacyBytes(): Long {
        val legacy = legacyDir()
        if (!legacy.isDirectory) return -1L
        return dirSize(legacy)
    }

    // Conversion into plaintext storage is retired (#916).
    override fun storageConvertSupported(): Boolean = false

    override fun storageOptInSupported(): Boolean = true

    override fun holdStorageRecovery(hold: Boolean) {
        holdRecovery = hold
    }

    override fun storageStagingDir(): String =
        File(context.cacheDir, "velta-convert").apply { mkdirs() }.absolutePath

    override fun clearStorageStaging() {
        File(context.cacheDir, "velta-convert").deleteRecursively()
    }

    override fun takeNewestBackup(dir: String, index: Int): String? {
        val folder = File(dir)
        val newest = folder.listFiles()
            ?.filter { it.isFile && it.name.startsWith("delta-chat-backup") && it.name.endsWith(".tar") }
            ?.maxByOrNull { it.lastModified() }
            ?: return null
        val dest = File(folder, "kept-$index.tar")
        if (dest.exists()) dest.delete()
        return if (newest.renameTo(dest)) dest.absolutePath else newest.absolutePath
    }

    override fun parkAccountsForConvert(): Boolean {
        val converting = convertingDir()
        if (converting.exists()) return false
        val accounts = accountsFile()
        if (!accounts.isDirectory) return false
        return accounts.renameTo(converting)
    }

    override fun restoreParkedAccounts(): Boolean {
        val converting = convertingDir()
        if (!converting.exists()) return false
        val accounts = accountsFile()
        if (accounts.exists() && !accounts.deleteRecursively()) return false
        return converting.renameTo(accounts)
    }

    override fun archiveParkedAccounts(): Boolean {
        val converting = convertingDir()
        if (!converting.exists()) return true
        val legacy = legacyDir()
        if (legacy.exists()) return false
        return converting.renameTo(legacy)
    }

    override fun deleteLegacyEncrypted(): Boolean {
        val legacy = legacyDir()
        if (!legacy.exists()) return true
        return legacy.deleteRecursively()
    }

    /**
     * Recovery first, then the marker. Held during legacy recovery so this pass
     * cannot put a parked tree back over a tree still being recovered. A
     * `standard` marker is upgraded to `VeltaEncrypted` before key selection so
     * `spawnRpcServer` hands a DEK to the shim and its `prepare` converts any
     * plaintext databases before `Accounts::new` opens them. The marker stays
     * while `accounts.converting` could not be archived; every boot retries.
     */
    private fun ensureEncryptedStorageModeForBoot() {
        if (!holdRecovery) applyStorageBoot()
        if (upgradesStorageMarker(parseStorageMode(readStorageMode()), convertingDir().isDirectory)) {
            writeStorageMode(STORAGE_MODE_ENCRYPTED)
        }
    }

    private fun applyStorageBoot() {
        val mode = parseStorageMode(readStorageMode())
        val action = storageBoot(
            mode,
            accountsFile().resolve("accounts.toml").isFile,
            convertingDir().isDirectory,
            legacyDir().isDirectory,
        )
        when (action) {
            StorageBoot.RestoreConverting -> restoreParkedAccounts()
            StorageBoot.ArchiveConverting -> archiveParkedAccounts()
            StorageBoot.RestoreLegacy -> {
                val accounts = accountsFile()
                if (accounts.exists()) accounts.deleteRecursively()
                if (legacyDir().renameTo(accounts)) modeFile().delete()
            }
            StorageBoot.Keyed -> Unit
        }
    }

    private fun modeFile() = File(context.filesDir, "velta-storage-mode")

    private fun accountsFile() = File(context.filesDir, "accounts")

    private fun convertingDir() = File(context.filesDir, "accounts.converting")

    private fun legacyDir() = File(context.filesDir, "velta-encrypted-legacy")

    private fun dirSize(dir: File): Long {
        var total = 0L
        val entries = dir.listFiles() ?: return 0L
        for (entry in entries) {
            total += if (entry.isDirectory) dirSize(entry) else entry.length()
        }
        return total
    }

    private fun openShim(accountsDir: String, dbKey: String): RpcTransport? {
        if (!RpcShim.available) {
            println("velta-kmp: rpc shim not packaged — build native/rpc-shim for this ABI (see README)")
            return null
        }
        // An empty key is a real keyless start. Leaving the previous DEK
        // would keep sealing new data under the encrypted-storage key.
        if (dbKey.length == 64) liveDek = dbKey.lowercase() else if (dbKey.isEmpty()) liveDek = null
        return try {
            val code = RpcShim.startCoreOnce(accountsDir, dbKey)
            if (code <= 0) {
                println("velta-kmp: shim failed to start the core (code=$code)")
                null
            } else {
                JniRpcTransport()
            }
        } catch (t: Throwable) {
            println("velta-kmp: shim start threw: $t")
            null
        }
    }

    /** Seals with the cipher the just-finished prompt authenticated (CryptoObject). */
    override fun enableAppLock(): Boolean {
        val cipher = VeltaKeystore.takeCipher() ?: return false
        // A PIN root has no plain wrap. The running core's DEK is the one to seal.
        val dek = liveDek ?: VeltaKeystore.getOrCreateDek(context) ?: return false
        return VeltaKeystore.enableAppLock(context, dek, cipher)
    }

    /** The DEK for the plain wrap: opened by the prompt's cipher, or (older wrap) the auth window. */
    override fun disableAppLock(): Boolean {
        val dek = VeltaKeystore.takeDek() ?: VeltaKeystore.unlockDek(context) ?: return false
        if (VeltaKeystore.pinFile(context).exists()) {
            VeltaLock.bioFile(context).delete()
            VeltaLock.setOn(context, false)
            return true
        }
        return VeltaKeystore.disableAppLock(context, dek)
    }

    /** Enable exactly one launcher alias; MainActivity itself stays enabled
     *  so notifications and shortcuts that target it keep working. */
    override fun applyAppIcon(choice: String) {
        val state = launcherAliasState(AppIconChoice.fromPref(choice))
        val pm = context.packageManager
        val flags = PackageManager.DONT_KILL_APP
        fun set(name: String, enabled: Int) {
            pm.setComponentEnabledSetting(ComponentName(context, name), enabled, flags)
        }
        set(state.enabled, PackageManager.COMPONENT_ENABLED_STATE_ENABLED)
        for (name in state.disabled) {
            set(name, PackageManager.COMPONENT_ENABLED_STATE_DISABLED)
        }
    }
}

/** The picked app icon as stored in prefs (default when absent). */
fun Context.currentAppIcon(): AppIconChoice =
    AppIconChoice.fromPref(
        getSharedPreferences("velta_prefs", Context.MODE_PRIVATE).getString(APP_ICON_PREF, null),
    )

/** The chosen logo's status-bar glyph (ic_notify_default/badge/classic). */
fun Context.appIconSmallIconRes(choice: AppIconChoice): Int =
    resources.getIdentifier(choice.notificationIconName, "drawable", packageName)

