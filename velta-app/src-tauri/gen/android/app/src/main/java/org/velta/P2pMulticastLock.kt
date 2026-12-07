package org.velta

import android.content.Context
import android.net.wifi.WifiManager

internal class P2pMulticastLockLifecycle {
    private var releaseAction: (() -> Unit)? = null

    @Synchronized
    fun acquire(open: () -> (() -> Unit)?) {
        if (releaseAction == null) {
            releaseAction = open()
        }
    }

    @Synchronized
    fun release() {
        val release = releaseAction ?: return
        releaseAction = null
        release()
    }
}

object P2pMulticastLock {
    private val lifecycle = P2pMulticastLockLifecycle()

    @JvmStatic
    fun acquire(context: Context) {
        try {
            lifecycle.acquire {
                val wifi = context.applicationContext
                    .getSystemService(Context.WIFI_SERVICE) as? WifiManager
                    ?: return@acquire null
                val lock = wifi.createMulticastLock("velta-p2p-mdns")
                lock.setReferenceCounted(false)
                lock.acquire()
                return@acquire { lock.release() }
            }
        } catch (_: Exception) {
        }
    }

    @JvmStatic
    fun release() {
        try {
            lifecycle.release()
        } catch (_: Exception) {
        }
    }
}
