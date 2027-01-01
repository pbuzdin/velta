package org.velta

object BackgroundPolicy {
    const val PUSH_FRESH_MS = 6 * 60 * 60 * 1000L

    fun fallbackEnabled(
        backgroundConnection: Boolean,
        selectedDistributor: String?,
        optedOut: Boolean,
        lastEndpoint: Long,
        lastPush: Long,
        registrationFailed: Boolean,
        now: Long = System.currentTimeMillis(),
    ): Boolean = backgroundConnection && !pushHealthy(
        selectedDistributor,
        optedOut,
        lastEndpoint,
        lastPush,
        registrationFailed,
        now,
    )

    fun pushWakeEnabled(
        selectedDistributor: String?,
        optedOut: Boolean,
    ): Boolean = !optedOut && !selectedDistributor.isNullOrEmpty()

    fun pushHealthy(
        selectedDistributor: String?,
        optedOut: Boolean,
        lastEndpoint: Long,
        lastPush: Long,
        registrationFailed: Boolean,
        now: Long,
    ): Boolean {
        if (optedOut || selectedDistributor.isNullOrEmpty() || registrationFailed || lastEndpoint <= 0 || lastPush <= 0) {
            return false
        }
        // Freshness is last completed push fetch: an endpoint receipt alone
        // never disarms the fallback when no push has actually fetched.
        val age = now - lastPush
        return age in 0 until PUSH_FRESH_MS
    }

    // Maker auto-start / background-power screens (package, activity), tried
    // in order. vivo/iQOO block a distributor from waking a killed Velta
    // unless auto-start is allowed, beyond the Android battery exemption.
    // ponytail: community-sourced (dontkillmyapp.com, AutoStarter) and not
    // verified per ROM version; a missing or moved screen falls back to the
    // app details page. Extend the list as device reports come in.
    fun oemBackgroundSettings(maker: String?): List<Pair<String, String>> =
        when (maker?.trim()?.lowercase()) {
            "vivo", "iqoo" -> listOf(
                "com.vivo.permissionmanager" to "com.vivo.permissionmanager.activity.BgStartUpManagerActivity",
                "com.iqoo.secure" to "com.iqoo.secure.ui.phoneoptimize.AddWhiteListActivity",
                "com.iqoo.secure" to "com.iqoo.secure.ui.phoneoptimize.BgStartUpManager",
                "com.vivo.abe" to "com.vivo.applicationbehaviorengine.ui.ExcessivePowerManagerActivity",
            )
            "xiaomi", "redmi", "poco" -> listOf(
                "com.miui.securitycenter" to "com.miui.permcenter.autostart.AutoStartManagementActivity",
            )
            "oppo", "realme", "oneplus" -> listOf(
                "com.coloros.safecenter" to "com.coloros.safecenter.permission.startup.StartupAppListActivity",
                "com.coloros.safecenter" to "com.coloros.safecenter.startupapp.StartupAppListActivity",
                "com.oplus.safecenter" to "com.oplus.safecenter.permission.startup.StartupAppListActivity",
            )
            "huawei", "honor" -> listOf(
                "com.huawei.systemmanager" to "com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity",
                "com.huawei.systemmanager" to "com.huawei.systemmanager.optimize.process.ProtectActivity",
            )
            else -> emptyList()
        }
}
