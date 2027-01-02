package org.velta.kmp.core

/**
 * JNI bridge to `libvelta_rpc_shim.so` (built from `native/rpc-shim/`).
 * One in-process JSON-lines session (#357). [startCore] returns 1, or
 * -1 / -3. There is no port: other apps cannot open the core.
 *
 * Lines arrive on [onNativeLine]. The session ending calls [onNativeExit].
 * A dropped client does not stop the core — [stopCore] does.
 */
object RpcShim {
    val available: Boolean by lazy {
        try {
            System.loadLibrary("velta_rpc_shim")
            true
        } catch (t: Throwable) {
            println("velta-kmp: libvelta_rpc_shim.so not available: $t")
            false
        }
    }

    /**
     * @param dbKey 64-hex database-encryption DEK (VeltaKeystore), or "" to
     * run keyless (core patch #20 reads VELTA_DB_KEY; empty = upstream).
     */
    external fun startCore(accountsDir: String, dbKey: String): Int

    /** Ends the session and closes the core's databases. Idempotent; returns 0. */
    external fun stopCore(): Int

    /** One request line. 0 = queued, -1 = no session. */
    external fun sendLine(line: String): Int

    /** Start the Loop engine. 1 = up, -1 = failed. No listening port. */
    external fun startLoop(accountsDir: String): Int

    /** Stop the Loop engine. Idempotent; returns 0. */
    external fun stopLoop(): Int

    /** One Loop request line. 0 = queued, -1 = engine is not up. */
    external fun sendLoopLine(line: String): Int

    /** Start the Dash engine. 1 = up, -1 = failed. No listening port. [cacheDir] bounds staged attachment offers. */
    external fun startDash(accountsDir: String, cacheDir: String): Int

    /** Stop the Dash engine. Idempotent; returns 0. */
    external fun stopDash(): Int

    /** One Dash request line. 0 = queued, -1 = engine is not up. */
    external fun sendDashLine(line: String): Int

    /** Start LAN UDP beacon scanner for waiting Velta CLI/TUI receivers. Returns JSON array. */
    external fun transferLanScanStart(): String
    /** Poll discovered LAN receivers as a JSON array. */
    external fun transferLanScanPoll(): String
    /** Stop LAN receiver scanner. */
    external fun transferLanScanStop()
    /** Connect to a discovered LAN receiver over mutual-TLS iroh QUIC. Returns JSON {sas, receiverName} or {error}. */
    external fun transferLanConnect(receiverJson: String, senderName: String): String
    /** Confirm 6-digit SAS and await DCACCEPT1:... handoff. Returns JSON {qr} or {error}. */
    external fun transferLanConfirm(): String
    /** Cancel pending LAN transfer handshake. */
    external fun transferLanCancel()

    /**
     * Plaintext bytes of a blob. Core seals attachments at rest under the
     * session key, so image decoders cannot read the file directly; legacy
     * plaintext passes through. Null when unreadable or over 32 MiB.
     */
    external fun readBlob(path: String): ByteArray?

    /**
     * Stream a blob (VLTA-sealed or plaintext) to file [dst]. Decrypts chunk
     * by chunk in native code — no whole-file byte array and no [readBlob]
     * 32 MiB cap. Native writes via a temp file and renames only after a
     * verified full read, so [dst] never holds a partial decrypt. False when
     * unreadable or sealed under an absent/wrong session key.
     */
    external fun unsealBlobToFile(src: String, dst: String): Boolean

    /** Safe [unsealBlobToFile] entry: also false when shim unavailable or symbol missing. */
    fun unsealFile(src: String, dst: String): Boolean = try {
        if (available) unsealBlobToFile(src, dst) else false
    } catch (_: UnsatisfiedLinkError) {
        false
    }

    /**
     * Stream unseal [src] directly into an OutputStream via native chunk loop
     * (no intermediate disk file). False on failure, lock or missing symbol —
     * caller deletes target document on false (pipe cannot be rolled back).
     */
    external fun unsealBlobToStream(src: String, out: java.io.OutputStream): Boolean

    fun unsealStream(src: String, out: java.io.OutputStream): Boolean = try {
        if (available) unsealBlobToStream(src, out) else false
    } catch (_: UnsatisfiedLinkError) {
        false
    } catch (_: Throwable) {
        false
    }

    /** Immediate host `velta-xfer` app-lock flag (blocks offers/unseal publish). */
    external fun setAppLocked(locked: Boolean)

    fun setAppLockedSafe(locked: Boolean) {
        try {
            if (available) setAppLocked(locked)
        } catch (_: UnsatisfiedLinkError) {
        }
    }

    @Volatile
    private var running = false

    /** Bumped when the session ends, so a start that raced the exit does not
     * mark a dead session as running. */
    @Volatile
    private var generation = 0

    private var onLine: ((String) -> Unit)? = null
    private var onExit: (() -> Unit)? = null

    fun setListeners(line: ((String) -> Unit)?, exit: (() -> Unit)?) = synchronized(this) {
        onLine = line
        onExit = exit
    }

    /** Stops the shim, wipes plaintext scratch and forgets it so the next start is a new session. */
    fun stopCoreOnce(): Int {
        val wasRunning = synchronized(this) {
            if (!running) false
            else {
                running = false
                generation++
                onLine = null
                onExit = null
                true
            }
        }
        val code = if (wasRunning) stopCore() else 0
        org.velta.kmp.ui.BlobUnseal.wipeScratch()
        return code
    }

    /**
     * One session per process. A second call while [running] reuses it —
     * another [startCore] would open a second Accounts on the same dir.
     * The DEK never changes within a process, so it is ignored on reuse.
     * Returns 1, or the negative code from the shim.
     */
    fun startCoreOnce(accountsDir: String, dbKey: String): Int {
        val seen = synchronized(this) {
            if (running) return 1
            generation
        }
        val code = startCore(accountsDir, dbKey)
        return synchronized(this) {
            if (code > 0 && generation == seen) {
                running = true
                1
            } else if (generation != seen) {
                -1
            } else {
                code
            }
        }
    }

    @JvmStatic
    fun onNativeLine(line: String) {
        val listener = synchronized(this) { onLine } ?: return
        listener(line)
    }

    @Volatile
    private var loopSymbols: Boolean? = null

    /** Old builds of the shim lack these symbols. Cached after one probe. */
    fun loopLinked(): Boolean {
        loopSymbols?.let { return it }
        if (!available) return false
        val ok = try {
            stopLoop()
            true
        } catch (t: UnsatisfiedLinkError) {
            println("velta-kmp: loop symbols missing: $t")
            false
        }
        loopSymbols = ok
        return ok
    }

    @Volatile
    private var loopRunning = false

    @Volatile
    private var loopGeneration = 0

    private var loopLineListener: ((String) -> Unit)? = null
    private var loopExitListener: (() -> Unit)? = null

    fun setLoopListeners(line: ((String) -> Unit)?, exit: (() -> Unit)?) = synchronized(this) {
        loopLineListener = line
        loopExitListener = exit
    }

    fun stopLoopOnce(): Int {
        synchronized(this) {
            if (!loopRunning) return 0
            loopRunning = false
            loopGeneration++
            loopLineListener = null
            loopExitListener = null
        }
        return stopLoop()
    }

    /** One engine per process. A second call while it is up reuses it. */
    fun startLoopOnce(accountsDir: String): Int {
        val seen = synchronized(this) {
            if (loopRunning) return 1
            loopGeneration
        }
        val code = startLoop(accountsDir)
        return synchronized(this) {
            if (code > 0 && loopGeneration == seen) {
                loopRunning = true
                1
            } else if (loopGeneration != seen) {
                -1
            } else {
                code
            }
        }
    }

    @JvmStatic
    fun onLoopLine(line: String) {
        val listener = synchronized(this) { loopLineListener } ?: return
        listener(line)
    }

    @Volatile
    private var dashSymbols: Boolean? = null

    /** Old builds of the shim lack these symbols. Cached after one probe. */
    fun dashLinked(): Boolean {
        dashSymbols?.let { return it }
        if (!available) return false
        val ok = try {
            stopDash()
            true
        } catch (t: UnsatisfiedLinkError) {
            println("velta-kmp: dash symbols missing: $t")
            false
        }
        dashSymbols = ok
        return ok
    }

    @Volatile
    private var dashRunning = false

    @Volatile
    private var dashGeneration = 0

    private var dashLineListener: ((String) -> Unit)? = null
    private var dashExitListener: (() -> Unit)? = null

    fun setDashListeners(line: ((String) -> Unit)?, exit: (() -> Unit)?) = synchronized(this) {
        dashLineListener = line
        dashExitListener = exit
    }

    fun stopDashOnce(): Int {
        synchronized(this) {
            if (!dashRunning) return 0
            dashRunning = false
            dashGeneration++
            dashLineListener = null
            dashExitListener = null
        }
        return stopDash()
    }

    /** One engine per process. A second call while it is up reuses it. */
    fun startDashOnce(accountsDir: String, cacheDir: String): Int {
        val seen = synchronized(this) {
            if (dashRunning) return 1
            dashGeneration
        }
        val code = startDash(accountsDir, cacheDir)
        return synchronized(this) {
            if (code > 0 && dashGeneration == seen) {
                dashRunning = true
                1
            } else if (dashGeneration != seen) {
                -1
            } else {
                code
            }
        }
    }

    @JvmStatic
    fun onDashLine(line: String) {
        val listener = synchronized(this) { dashLineListener } ?: return
        listener(line)
    }

    @JvmStatic
    fun onDashExit() {
        val listener = synchronized(this) {
            dashGeneration++
            dashRunning = false
            dashLineListener = null
            val exit = dashExitListener
            dashExitListener = null
            exit
        }
        listener?.invoke()
    }

    @JvmStatic
    fun onLoopExit() {
        val listener = synchronized(this) {
            loopGeneration++
            loopRunning = false
            loopLineListener = null
            val exit = loopExitListener
            loopExitListener = null
            exit
        }
        listener?.invoke()
    }

    @JvmStatic
    fun onNativeExit() {
        val listener = synchronized(this) {
            generation++
            running = false
            onLine = null
            val exit = onExit
            onExit = null
            exit
        }
        listener?.invoke()
    }
}
