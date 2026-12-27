package org.velta

import android.content.Context
import android.content.pm.PackageManager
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

    fun pushFreshSince(context: Context): Long {
        val p = prefs(context)
        return maxOf(
            p.getLong(KEY_LAST_ENDPOINT, 0L),
            p.getLong(KEY_LAST_PUSH, 0L),
        )
    }

    fun healthyUntil(context: Context): Long =
        pushFreshSince(context) + BackgroundPolicy.PUSH_FRESH_MS

    // Push wake protection: the fetch runs on a worker thread under a
    // partial wake lock, CoreService.sync defers its stop while a wake is
    // in flight (the FGS must not be dropped under the very fetch that
    // just arrived), and last_push_ms is stamped only by endWake for a
    // fetch that actually ran — the 6 h freshness gate keys off it, so
    // stamping first would self-certify the wake and keep the fallback
    // disarmed after a frozen fetch. Concurrent wakes count themselves so
    // the first endWake does not lift the protection under the second.
    private const val PUSH_WAKE_TIMEOUT_MS = 70_000L

    private val wakesInFlight = java.util.concurrent.atomic.AtomicInteger(0)

    @Volatile
    private var wakeLock: android.os.PowerManager.WakeLock? = null

    fun wakeInFlight(): Boolean = wakesInFlight.get() > 0

    fun beginWake(context: Context) {
        wakesInFlight.incrementAndGet()
        val lock = (context.getSystemService(Context.POWER_SERVICE) as? android.os.PowerManager)
            ?.newWakeLock(android.os.PowerManager.PARTIAL_WAKE_LOCK, "velta:push-wake")
        lock?.setReferenceCounted(false)
        try {
            lock?.acquire(PUSH_WAKE_TIMEOUT_MS)
        } catch (_: Throwable) {
        }
        wakeLock = lock
    }

    fun endWake(context: Context, fetched: Boolean) {
        try {
            if (fetched) {
                // #140: last push time for Settings → Push notifications —
                // stamped after the fetch, not on receipt.
                prefs(context).edit()
                    .putLong(KEY_LAST_PUSH, System.currentTimeMillis())
                    .apply()
                VeltaCore.syncPushState(context)
            }
            // Re-evaluate the service with the wake over: a fetched wake
            // stamps health and stops the FGS, a failed one leaves pushes
            // stale so sync re-arms the fallback.
            CoreService.sync(context)
        } finally {
            if (wakesInFlight.decrementAndGet() <= 0) {
                try {
                    wakeLock?.release()
                } catch (_: Throwable) {
                }
                wakeLock = null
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

    /** JSON: {distributors:[{pkg,label}], saved, savedLabel, optedOut, lastPush, lastEndpoint, registration, registrationError} */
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
