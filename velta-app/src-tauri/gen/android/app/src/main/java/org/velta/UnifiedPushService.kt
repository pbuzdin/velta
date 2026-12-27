package org.velta

import android.content.Context
import android.util.Log
import org.unifiedpush.android.connector.FailedReason
import org.unifiedpush.android.connector.INSTANCE_DEFAULT
import org.unifiedpush.android.connector.PushService
import org.unifiedpush.android.connector.UnifiedPush
import org.unifiedpush.android.connector.data.PushEndpoint
import org.unifiedpush.android.connector.data.PushMessage
import org.unifiedpush.android.connector.data.ResolvedDistributor

// UnifiedPush connector (Android): receives push events from the
// user-chosen distributor app (ntfy, NextPush, ...) and forwards them into
// the Rust core via JNI — endpoint registrations become push subscriptions
// on the relay, messages wake the core for a background fetch whose results
// surface as notifications through the existing background poller.
// The service is registered in AndroidManifest.xml with the
// org.unifiedpush.android.connector.PUSH_EVENT intent filter.
class UnifiedPushService : PushService() {
    // JNI exports implemented in lib.rs
    // (Java_org_velta_UnifiedPushService_*, in push.rs). The push fetch itself
    // runs in PushFetchJob (Java_org_velta_PushFetchJob_*).
    // VeltaApp loads velta_app.so in every process and VeltaCore.ensureStarted
    // brings the core up on a cold start (process killed, push arrives);
    // callers still catch UnsatisfiedLinkError.
    private external fun pushEndpointReceived(token: String)
    private external fun pushRegistrationFailed()
    private external fun pushUnregistered()

    override fun onNewEndpoint(endpoint: PushEndpoint, instance: String) {
        val key = endpoint.pubKeySet
        if (key == null) {
            Log.e(TAG, "endpoint without key set - ignoring")
            return
        }
        // The "webpush:<endpoint>|<pubkey>|<auth>" serialization is what the
        // chatmail push relay parses (same format as the upstream Delta Chat
        // UnifiedPush client); the core treats the token as opaque and
        // registers it with the relay itself (core push.rs / imap.rs).
        val token = "webpush:${endpoint.url}|${key.pubKey}|${key.auth}"
        UnifiedPushBridge.prefs(this).edit()
            .putLong(UnifiedPushBridge.KEY_LAST_ENDPOINT, System.currentTimeMillis())
            .putString(UnifiedPushBridge.KEY_REG_FAILED, "")
            .putString(UnifiedPushBridge.KEY_DEVICE_TOKEN, token)
            .apply()
        VeltaCore.syncPushState(this)
        CoreService.sync(this)
        VeltaCore.ensureStarted(this, UnifiedPushBridge.pushWakeEnabled(this))
        try {
            pushEndpointReceived(token)
        } catch (e: UnsatisfiedLinkError) {
            Log.e(TAG, "native lib not loaded - core not running", e)
        }
    }

    override fun onMessage(message: PushMessage, instance: String) {
        Log.d(TAG, "push received - waking the core")
        if (!UnifiedPushBridge.pushWakeEnabled(this)) {
            Log.w(TAG, "push received without a configured distributor - ignoring")
            return
        }
        // Hand the fetch to a one-shot JobScheduler job (expedited on API
        // 31+): the connector unbinds this service ~5 s after onMessage
        // returns, and a job keeps the process out of the cached/frozen
        // state until the fetch finishes, unlike a bare worker thread plus
        // wake lock. The job holds the wake lock, coalesces bursts and
        // stamps last_push_ms only after a fetch that actually ran.
        if (!PushFetchJob.schedule(applicationContext)) {
            Log.w(TAG, "push received but the push fetch job could not be scheduled")
        }
    }

    override fun onRegistrationFailed(reason: FailedReason, instance: String) {
        Log.w(TAG, "UnifiedPush registration failed: ${reason.name}")
        UnifiedPushBridge.prefs(this).edit()
            .putString(UnifiedPushBridge.KEY_REG_FAILED, reason.name)
            .apply()
        VeltaCore.syncPushState(this)
        CoreService.sync(this)
        try {
            pushRegistrationFailed()
        } catch (_: UnsatisfiedLinkError) {
        }
    }

    override fun onUnregistered(instance: String) {
        Log.w(TAG, "UnifiedPush unregistered")
        UnifiedPushBridge.clearPersistedEndpoint(this)
        try {
            pushUnregistered()
        } catch (_: UnsatisfiedLinkError) {
        }
        VeltaCore.syncPushState(this)
        CoreService.sync(this)
    }

    companion object {
        private const val TAG = "UnifiedPushService"
        // VAPID public key identifying the application server (the chatmail
        // push relay) to the UnifiedPush push server. 🐴 a self-hosted relay
        // whose notifier uses a different VAPID keypair must pass
        // -PveltaVapidKey or VELTA_VAPID_KEY at APK build (see
        // app/build.gradle.kts), or push providers that verify VAPID will
        // reject its pushes; providers ignoring VAPID work regardless.

        // Auto-register on app start. Only the no-questions case is handled:
        // a single distributor or a system default (resolveDefaultDistributor
        // Found), or one the user picked in Settings → Push notifications
        // (#140). Several distributors without a default are skipped silently
        // (no OS picker out of nowhere) — the Settings picker covers that.
        // An explicit "Off" in Settings (UnifiedPushBridge KEY_OPTED_OUT)
        // always wins over auto-registration.
        fun maybeRegister(context: Context) {
            try {
                if (UnifiedPushBridge.optedOut(context)) {
                    Log.d(TAG, "UnifiedPush off by user choice")
                    return
                }
                if (UnifiedPush.getSavedDistributor(context) == null) {
                    val resolved = UnifiedPush.resolveDefaultDistributor(context)
                    if (resolved is ResolvedDistributor.Found) {
                        UnifiedPush.saveDistributor(context, resolved.packageName)
                    }
                }
                if (UnifiedPush.getSavedDistributor(context) != null) register(context)
            } catch (e: Throwable) {
                Log.e(TAG, "UnifiedPush setup failed", e)
            }
        }

        fun register(context: Context) {
            UnifiedPush.register(context, INSTANCE_DEFAULT, null, BuildConfig.VAPID_KEY)
            Log.d(TAG, "UnifiedPush registration requested")
        }
    }
}
