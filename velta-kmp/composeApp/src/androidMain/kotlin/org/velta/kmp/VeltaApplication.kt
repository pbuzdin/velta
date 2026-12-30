package org.velta.kmp

import android.app.Application
import android.net.ConnectivityManager
import android.net.Network
import org.velta.kmp.core.RpcShim

/**
 * Runs first in every process start, whatever woke it — activity, sync
 * service, push, the periodic job, boot (stable VeltaApp). It loads the core
 * shim library and builds the shared model, which applies the stored
 * language, so a headless start posts localized notifications. The core
 * itself starts on demand (AppModel.connect / catchUpFetch), never here.
 */
class VeltaApplication : Application() {
    override fun onCreate() {
        super.onCreate()
        org.velta.kmp.ui.EditScratch.dir = java.io.File(cacheDir, "edits")
        org.velta.kmp.ui.UnsealScratch.dir = java.io.File(cacheDir, "unsealed-blobs")
        org.velta.kmp.ui.UnsealScratch.openDir = java.io.File(cacheDir, "open-docs")
        org.velta.kmp.ui.LinkPreviewScratch.dir = java.io.File(cacheDir, "link-preview")
        // Process start drops plaintext left by a crash/OS kill where
        // stopCoreOnce never ran (mirrors desktop purge_open_docs on start).
        // Runs before AppHolder can start core or unseal anything.
        org.velta.kmp.ui.BlobUnseal.wipeScratch()
        if (!RpcShim.available) println("velta-kmp: core shim not loaded at process start")
        AppHolder.obtain(this)
        registerNetworkCallback()
    }

    /** Network came back → `maybe_network` (stable CoreService's callback,
     *  Delta Chat's network-state listener), so the core reconnects at once
     *  instead of waiting for its own backoff. Process-wide: covers the UI,
     *  the sync service and headless wake-ups alike. */
    private fun registerNetworkCallback() {
        val cm = getSystemService(ConnectivityManager::class.java) ?: return
        try {
            AppHolder.obtain(this).onNetworkAvailable(cm.activeNetwork != null)
            cm.registerDefaultNetworkCallback(object : ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: Network) {
                    AppHolder.obtain(this@VeltaApplication).onNetworkAvailable(true)
                }

                override fun onLost(network: Network) {
                    // Default-network callbacks can deliver onLost(old) after onAvailable(new)
                    // during a Wi-Fi -> LTE handoff; check current activeNetwork rather than
                    // assuming the device went offline.
                    AppHolder.obtain(this@VeltaApplication).onNetworkAvailable(cm.activeNetwork != null)
                }
            })
        } catch (t: RuntimeException) {
            println("velta-kmp: network callback not registered: $t")
        }
    }
}
