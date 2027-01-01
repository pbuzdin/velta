package org.velta

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.Uri
import android.os.BatteryManager
import android.os.PowerManager
import android.provider.Settings

// Doze and several OEM battery managers suspend the process (and its IMAP
// connection) while the activity is stopped, even though CoreService is in
// the foreground. The exemption is what lets that connection stay up.
object Battery {
    @JvmStatic
    fun isExempt(context: Context): Boolean {
        val pm = context.getSystemService(Context.POWER_SERVICE) as PowerManager
        return pm.isIgnoringBatteryOptimizations(context.packageName)
    }

    // Build.MANUFACTURER, for the dontkillmyapp.com page of this maker.
    @JvmStatic
    fun maker(): String = android.os.Build.MANUFACTURER ?: ""

    @JvmStatic
    fun request(context: Context) {
        val intent = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
            data = Uri.parse("package:${context.packageName}")
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        context.startActivity(intent)
    }

    // Empty pkg: the maker's auto-start / background-power screen, else
    // Velta's app details. "self": Velta's app details (background
    // restriction lives there). Another pkg (the push distributor): that
    // app's details, where its battery usage is set to Unrestricted.
    @JvmStatic
    fun openSettings(context: Context, pkg: String): Boolean {
        if (pkg.isEmpty()) {
            for ((p, cls) in BackgroundPolicy.oemBackgroundSettings(maker())) {
                if (launch(context, Intent().setClassName(p, cls))) return true
            }
        }
        val target = if (pkg.isEmpty() || pkg == "self") context.packageName else pkg
        return launch(context, Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$target")))
    }

    private fun launch(context: Context, intent: Intent): Boolean = try {
        context.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        true
    } catch (e: ActivityNotFoundException) {
        false
    } catch (e: SecurityException) {
        false
    }

    // #83: battery level + charging state for the low-battery marker
    // (🪫 reaction on the latest outgoing message), as "level|charging".
    // The sticky ACTION_BATTERY_CHANGED broadcast needs no permission and
    // reflects the current state immediately.
    @JvmStatic
    fun status(context: Context): String {
        val bm = context.getSystemService(Context.BATTERY_SERVICE) as BatteryManager
        val level = bm.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY)
        val sticky = context.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
        val plugged = sticky?.getIntExtra(BatteryManager.EXTRA_STATUS, -1) ?: -1
        val charging = plugged == BatteryManager.BATTERY_PLUGGED_USB ||
            plugged == BatteryManager.BATTERY_PLUGGED_AC ||
            plugged == BatteryManager.BATTERY_PLUGGED_WIRELESS
        return "$level|$charging"
    }
}
