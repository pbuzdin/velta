package org.velta.kmp.core

/**
 * Platform seam: where the accounts directory lives and how to start the
 * deltachat JSON-RPC core on this platform.
 *
 * Desktop spawns the sidecar binary; Android loads the in-process Rust shim
 * (`native/rpc-shim`) — both speak JSON Lines, so the client never cares.
 */
interface CorePlatform {
    /** Default accounts directory for this platform (created on demand). */
    fun accountsDir(): String

    /**
     * Start the core rooted at [accountsDir]. Returns null when nothing
     * could be started — the UI surfaces [connectHint] then.
     */
    fun spawnRpcServer(accountsDir: String): RpcTransport?

    /**
     * Start the core with an explicit database key (the app-lock unlock
     * path: the DEK comes from the bio wrap after a successful prompt).
     * Default: ignore the key and spawn normally.
     */
    fun spawnRpcServerWithKey(accountsDir: String, dbKey: String): RpcTransport? =
        spawnRpcServer(accountsDir)

    /** Human hint shown when [spawnRpcServer] returns null. */
    fun connectHint(): String = "core not available on this platform"

    /**
     * Optional OS link-up hint for relay-pool online gating on platforms
     * without a network callback (desktop JVM checks non-loopback interfaces).
     * Null = platform uses its own callback (Android) or supplies no hint.
     * Link-up only, not internet reachability — matches Android's
     * `cm.activeNetwork != null` heuristic.
     */
    fun poolNetworkAvailableHint(): Boolean? = null

    /**
     * Tear the core down (shim: stop accept loop, close databases; sidecar
     * platforms: nothing — the process ends with its transport). The next
     * [spawnRpcServer] must start fresh.
     */
    fun stopRpcServer() {}

    /**
     * Core deleted message blobs (user delete, sync delete or disappearing
     * timer): drop decrypted attachment scratch copies (`unsealed-blobs`,
     * `open-docs`). Default: nothing (desktop stores blobs unsealed).
     */
    fun wipeUnsealedMediaCache() {}

    /** Immediate native host app-lock flag (`velta_xfer` offers and unseal publication gate). Default: nothing. */
    fun setNativeAppLocked(locked: Boolean) {}

    /** App lock (phase 4 port): is the core blocked pending user unlock? */
    fun isAppLocked(): Boolean = false

    /** Is the app-lock setting enabled (regardless of the current state)? */
    fun isAppLockOn(): Boolean = false

    /**
     * Enable the app lock: wrap the current DEK into the auth-window wrap
     * and flip the flag. MUST be called inside the auth window a successful
     * prompt just opened. Returns false when the platform cannot (desktop).
     */
    fun enableAppLock(): Boolean = false

    /** Disable: DEK back into the plain wrap, bio wrap dropped. */
    fun disableAppLock(): Boolean = false

    /** Android can wrap the database key under a PIN. Desktop has no key to wrap. */
    fun appPinSupported(): Boolean = false

    /** A `dbkey.pin.wrap` is the key root right now. */
    fun pinLockOn(): Boolean = false

    /**
     * Verify [pin] and return the DEK. Argon2id is slow; call off the main thread.
     */
    fun unlockWithPin(pin: String): PinUnlock = PinUnlock.Unsupported

    /**
     * Wrap the running DEK under [newPin]. [oldPin] is required when a PIN
     * wrap already exists. "ok", or pin too short / retry:N / corrupt /
     * no-key / current-pin-required / wrap verify failed / unsupported.
     */
    fun setAppPin(oldPin: String?, newPin: String): String = "unsupported"

    /** "ok", or retry:N / corrupt / keychain-unavailable / unsupported. */
    fun clearAppPin(pin: String): String = "unsupported"

    /**
     * This platform seals app-private data (the Send later queue) under the
     * database key. Desktop has no such key and keeps it as plain prefs.
     */
    fun storeSealing(): Boolean = false

    /**
     * Seal [plain] under a subkey of the database key. Null when there is no
     * key right now (app locked, keyless) or the platform does not seal.
     */
    fun sealStore(plain: String): String? = null

    /** Open what [sealStore] made. Null: no key right now, or not ours / tampered. */
    fun openStore(sealed: String): String? = null

    /** A sealed document in the older format (HMAC subkey, #809), to be re-sealed. */
    fun legacySealedStore(sealed: String): Boolean = false

    /** Forget the in-memory DEK. Lock paths call this so a locked process holds no key. */
    fun dropDek() {}

    /**
     * App-level settings storage (#321 step 5). The web keeps these in
     * localStorage (dw-theme, velta-amoled, velta-accent, velta-lang); KMP
     * maps the same keys onto each platform's key-value store. A null
     * [value] removes the key (the web "unset = default" convention).
     */
    /** App version name for the welcome splash version line. */
    fun appVersion(): String = "dev"

    fun pref(key: String): String? = null
    fun setPref(key: String, value: String?) {}

    /**
     * Write every key in one commit. Two [setPref] calls can leave only the
     * first on disk if the process dies between them (the sealed Send later
     * queue and its plain wake time must land together).
     */
    fun setPrefs(updates: Map<String, String?>): Boolean {
        for ((key, value) in updates) setPref(key, value)
        return true
    }

    /**
     * Apply the user-chosen launcher icon. Android enables exactly one
     * activity-alias (`DONT_KILL_APP`); other platforms no-op. [choice] is
     * [org.velta.kmp.ui.AppIconChoice.prefValue] (`default` / `badge` / `classic`).
     */
    fun applyAppIcon(choice: String) {}

    /** Android shim has the Loop engine. Desktop's stock core does not. */
    fun loopAvailable(): Boolean = false

    /**
     * Start the LAN engine rooted at [accountsDir]. Null when this platform
     * cannot. The caller only invokes this while `velta-p2p` is on.
     */
    fun openLoop(accountsDir: String): RpcTransport? = null

    /** Stop the engine and release its socket. Idempotent. */
    fun closeLoop() {}

    /** Android shim has the Dash engine. Desktop does not start it. */
    fun dashAvailable(): Boolean = false

    /**
     * Start Dash rooted at [accountsDir]. Null when this platform cannot.
     * Received files land in `<accounts>/xfer-in`.
     */
    fun openDash(accountsDir: String): RpcTransport? = null

    /** Stop the engine. Idempotent. */
    fun closeDash() {}

    /**
     * Persisted storage mode (`standard` / `velta-encrypted`), or null when
     * this platform has no marker. Android keeps the file beside the
     * accounts directory. Desktop stays keyless and returns null.
     */
    fun readStorageMode(): String? = null

    /** False when this platform cannot persist the marker. */
    fun writeStorageMode(mode: String): Boolean = false

    /** Bytes in the preserved encrypted archive, or -1 when there is none. */
    fun storageLegacyBytes(): Long = -1L

    /** Android can export, park the accounts dir, and import keyless. */
    fun storageConvertSupported(): Boolean = false

    /** Android can opt into the keyed core. Desktop has no database key. */
    fun storageOptInSupported(): Boolean = false

    /**
     * Skip crash recovery while a convert is between parking the accounts
     * dir and writing the marker. A recovery pass in that window would put
     * the parked tree back and delete the import in progress.
     */
    fun holdStorageRecovery(hold: Boolean) {}

    /** Directory the core can write backup tars into, outside the accounts tree. */
    fun storageStagingDir(): String? = null

    fun clearStorageStaging() {}

    /** Rename the newest backup tar so the next export is a different file. */
    fun takeNewestBackup(dir: String, index: Int): String? = null

    /** Rename the live accounts directory to `accounts.converting`. */
    fun parkAccountsForConvert(): Boolean = false

    /** Delete a fresh accounts dir and put `accounts.converting` back. */
    fun restoreParkedAccounts(): Boolean = false

    /** Rename `accounts.converting` to `velta-encrypted-legacy`. */
    fun archiveParkedAccounts(): Boolean = false

    /** Delete the preserved encrypted archive. Never called by convert itself. */
    fun deleteLegacyEncrypted(): Boolean = false

    /** LAN tap + 6-digit SAS confirmation profile transfer (Android JNI shim). */
    fun lanTransferAvailable(): Boolean = false
    fun transferLanScanStart(): String = "[]"
    fun transferLanScanPoll(): String = "[]"
    fun transferLanScanStop() {}
    fun transferLanConnect(receiverJson: String, senderName: String): String = """{"error":"unsupported"}"""
    fun transferLanConfirm(): String = """{"error":"unsupported"}"""
    fun transferLanCancel() {}
}
