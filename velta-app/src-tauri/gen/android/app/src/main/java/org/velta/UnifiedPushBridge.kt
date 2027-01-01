package org.velta

import android.app.ActivityManager
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.os.PowerManager
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import org.unifiedpush.android.connector.INSTANCE_DEFAULT
import org.unifiedpush.android.connector.UnifiedPush

// #140/#204: Settings → Push notifications. Called from lib.rs (push_status /
// push_select / push_off) through the cached-class JNI pattern. State the
// connector does not keep (explicit "Off", last push time, last registration
// failure) lives in the "velta_push" SharedPreferences, shared with
// UnifiedPushService. status() is the only object the settings UI reads.
object UnifiedPushBridge {
    private const val TAG = "UnifiedPushBridge"
    const val PREFS = "velta_push"
    const val KEY_OPTED_OUT = "opted_out"
    const val KEY_LAST_PUSH = "last_push_ms"
    const val KEY_LAST_ENDPOINT = "last_endpoint_ms"
    const val KEY_REG_FAILED = "reg_failed"
    const val KEY_DEVICE_TOKEN = "device_token"

    fun prefs(context: Context) = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    fun optedOut(context: Context) = prefs(context).getBoolean(KEY_OPTED_OUT, false)

    private fun savedDistributor(context: Context): String? =
        try { UnifiedPush.getSavedDistributor(context) } catch (_: Throwable) { null }

    fun pushWakeEnabled(context: Context): Boolean =
        BackgroundPolicy.pushWakeEnabled(savedDistributor(context), optedOut(context))

    fun healthy(context: Context, now: Long = System.currentTimeMillis()): Boolean {
        val p = prefs(context)
        return BackgroundPolicy.pushHealthy(
            selectedDistributor = savedDistributor(context),
            optedOut = optedOut(context),
            lastEndpoint = p.getLong(KEY_LAST_ENDPOINT, 0L),
            lastPush = p.getLong(KEY_LAST_PUSH, 0L),
            registrationFailed = !p.getString(KEY_REG_FAILED, "").isNullOrEmpty(),
            now = now,
        )
    }

    fun fallbackEnabled(context: Context): Boolean {
        val p = prefs(context)
        return BackgroundPolicy.fallbackEnabled(
            backgroundConnection = BgPrefs.backgroundConnectionEnabled(context),
            selectedDistributor = savedDistributor(context),
            optedOut = optedOut(context),
            lastEndpoint = p.getLong(KEY_LAST_ENDPOINT, 0L),
            lastPush = p.getLong(KEY_LAST_PUSH, 0L),
            registrationFailed = !p.getString(KEY_REG_FAILED, "").isNullOrEmpty(),
        )
    }

    fun registered(context: Context): Boolean {
        val p = prefs(context)
        return savedDistributor(context)?.isNotEmpty() == true &&
            !optedOut(context) &&
            p.getLong(KEY_LAST_ENDPOINT, 0L) > 0L &&
            p.getString(KEY_REG_FAILED, "").isNullOrEmpty()
    }

    /** Last completed push fetch (not last endpoint receipt): Rust's
     *  LAST_PUSH_SECS and the health check both key off real delivery. */
    fun pushFreshSince(context: Context): Long =
        prefs(context).getLong(KEY_LAST_PUSH, 0L)

    fun healthyUntil(context: Context): Long =
        pushFreshSince(context) + BackgroundPolicy.PUSH_FRESH_MS

    // One non-refcounted wake lock shared by all in-flight wakes under
    // wakeGuard: a fresh acquire() refreshes the timeout without stacking
    // references, and the last endWake releases it before re-syncing
    // CoreService (so CoreService.sync sees wakeInFlight() == false).
    private const val PUSH_WAKE_TIMEOUT_MS = 70_000L
    private val wakeGuard = Any()
    private var wakesInFlight = 0

    @Volatile
    private var wakeLock: android.os.PowerManager.WakeLock? = null

    fun wakeInFlight(): Boolean = synchronized(wakeGuard) { wakesInFlight > 0 }

    fun beginWake(context: Context) {
        synchronized(wakeGuard) {
            if (wakeLock == null) {
                // Application context: the lock object must never pin a Service.
                val pm = context.applicationContext.getSystemService(Context.POWER_SERVICE) as? android.os.PowerManager
                wakeLock = pm?.newWakeLock(android.os.PowerManager.PARTIAL_WAKE_LOCK, "velta:push-wake")
                    ?.apply { setReferenceCounted(false) }
            }
            try {
                wakeLock?.acquire(PUSH_WAKE_TIMEOUT_MS)
            } catch (_: Throwable) {
            }
            wakesInFlight++
        }
    }

    fun endWake(context: Context, fetched: Boolean) {
        try {
            if (fetched) {
                // Synchronous commit under the wake lock, after the fetch:
                // a failed/frozen fetch never stamps freshness.
                prefs(context).edit()
                    .putLong(KEY_LAST_PUSH, System.currentTimeMillis())
                    .commit()
                VeltaCore.syncPushState(context)
            }
        } catch (t: Throwable) {
            Log.w(TAG, "push stamp failed: $t")
        }
        val lastWake = synchronized(wakeGuard) {
            wakesInFlight = (wakesInFlight - 1).coerceAtLeast(0)
            if (wakesInFlight == 0) {
                try {
                    wakeLock?.release()
                } catch (_: Throwable) {
                }
            }
            wakesInFlight == 0
        }
        if (lastWake) {
            try {
                CoreService.sync(context)
            } catch (t: Throwable) {
                Log.w(TAG, "post-wake service sync failed: $t")
            }
        }
    }

    /** Native process state restored without exposing the endpoint in the UI status. */
    @JvmStatic
    fun restoreState(context: Context): String {
        val p = prefs(context)
        val active = !optedOut(context) &&
            p.getString(KEY_REG_FAILED, "").isNullOrEmpty() &&
            p.getLong(KEY_LAST_ENDPOINT, 0L) > 0L &&
            p.getString(KEY_DEVICE_TOKEN, "").isNullOrEmpty().not()
        return JSONObject()
            .put("active", active)
            .put("token", if (active) p.getString(KEY_DEVICE_TOKEN, "") else "")
            .put("lastPushMs", p.getLong(KEY_LAST_PUSH, 0L))
            .put("clearRequested", p.getString(KEY_DEVICE_TOKEN, "").isNullOrEmpty())
            .toString()
    }

    @JvmStatic
    fun clearPersistedEndpoint(context: Context) {
        prefs(context).edit()
            .remove(KEY_DEVICE_TOKEN)
            .remove(KEY_LAST_ENDPOINT)
            .remove(KEY_LAST_PUSH)
            .apply()
    }

    private fun label(context: Context, pkg: String): String = try {
        val pm = context.packageManager
        pm.getApplicationLabel(pm.getApplicationInfo(pkg, 0)).toString()
    } catch (e: PackageManager.NameNotFoundException) {
        pkg
    }

    /** JSON: {distributors:[{pkg,label}], saved, savedLabel, optedOut, lastPush, lastEndpoint, registration, registrationError, savedExempt?, backgroundRestricted?} */
    @JvmStatic
    fun status(context: Context): String {
        val out = JSONObject()
        val list = JSONArray()
        try {
            for (pkg in UnifiedPush.getDistributors(context)) {
                if (pkg == context.packageName) continue
                list.put(JSONObject().put("pkg", pkg).put("label", label(context, pkg)))
            }
        } catch (e: Throwable) {
            Log.e(TAG, "getDistributors failed", e)
        }
        out.put("distributors", list)
        val saved = savedDistributor(context)
        out.put("saved", saved ?: "")
        out.put("savedLabel", if (saved != null) label(context, saved) else "")
        out.put("optedOut", optedOut(context))
        val p = prefs(context)
        val lastEndpoint = p.getLong(KEY_LAST_ENDPOINT, 0L)
        val failed = p.getString(KEY_REG_FAILED, "") ?: ""
        out.put("lastPush", p.getLong(KEY_LAST_PUSH, 0L))
        out.put("lastEndpoint", lastEndpoint)
        // failed wins over a previous endpoint so a later registration error
        // is not reported as ok. ok needs a recorded endpoint and no failure.
        val registration = when {
            failed.isNotEmpty() -> "failed"
            lastEndpoint > 0L -> "ok"
            else -> "none"
        }
        out.put("registration", registration)
        out.put("registrationError", failed)
        // The distributor holds the push socket: OEM battery savers (vivo,
        // Xiaomi, ...) kill it unless it is exempt too.
        if (!saved.isNullOrEmpty()) {
            try {
                val pm = context.getSystemService(Context.POWER_SERVICE) as PowerManager
                out.put("savedExempt", pm.isIgnoringBatteryOptimizations(saved))
            } catch (_: RuntimeException) {
            }
        }
        if (Build.VERSION.SDK_INT >= 28) {
            val am = context.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
            out.put("backgroundRestricted", am.isBackgroundRestricted)
        }
        return out.toString()
    }

    /** Use this distributor now: save + register; clears an explicit Off
     * and any previous registration-failure flag (retry in progress). */
    @JvmStatic
    fun select(context: Context, pkg: String) {
        prefs(context).edit()
            .putBoolean(KEY_OPTED_OUT, false)
            .putString(KEY_REG_FAILED, "")
            .putLong(KEY_LAST_ENDPOINT, 0L)
            .putLong(KEY_LAST_PUSH, 0L)
            .apply()
        UnifiedPush.saveDistributor(context, pkg)
        VeltaCore.syncPushState(context)
        CoreService.sync(context)
        UnifiedPushService.register(context)
    }

    /** Explicit Off: unregister, forget the distributor, and remember the
     * choice so maybeRegister on start does not re-enable push. */
    @JvmStatic
    fun off(context: Context) {
        prefs(context).edit()
            .putBoolean(KEY_OPTED_OUT, true)
            .remove(KEY_DEVICE_TOKEN)
            .remove(KEY_LAST_ENDPOINT)
            .remove(KEY_REG_FAILED)
            .putLong(KEY_LAST_PUSH, 0L)
            .apply()
        try { UnifiedPush.unregister(context, INSTANCE_DEFAULT) } catch (e: Throwable) { Log.w(TAG, "unregister failed", e) }
        try { UnifiedPush.removeDistributor(context) } catch (e: Throwable) { Log.w(TAG, "removeDistributor failed", e) }
        VeltaCore.syncPushState(context)
        CoreService.sync(context)
    }
}
