package org.velta.kmp.core

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import android.util.Log
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeoutOrNull
import org.velta.kmp.AndroidCorePlatform
import org.velta.kmp.AppHolder
import org.velta.kmp.ui.BACKGROUND_CONNECTION_KEY
import org.velta.kmp.ui.SCHED_ALARM_PAD_MS
import org.velta.kmp.ui.SCHED_KEY
import org.velta.kmp.ui.SEND_LATER_KEY
import org.velta.kmp.ui.backgroundConnectionOn
import org.velta.kmp.ui.decodeDoc
import org.velta.kmp.ui.schedAlarmAfterPass

/** One alarm for the next scheduled send. Exact when the user granted
 *  SCHEDULE_EXACT_ALARM, otherwise inexact (Doze may deliver it late). */
object SchedAlarm {
    private const val TAG = "SchedAlarm"
    const val ACTION_FIRE = "org.velta.SCHEDULED_SEND"

    private fun pending(context: Context): PendingIntent {
        val intent = Intent(context, SchedAlarmReceiver::class.java).setAction(ACTION_FIRE)
        return PendingIntent.getBroadcast(
            context,
            0,
            intent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
    }

    private fun canExact(context: Context): Boolean {
        if (Build.VERSION.SDK_INT < 31) return true
        val am = context.getSystemService(AlarmManager::class.java) ?: return false
        return am.canScheduleExactAlarms()
    }

    fun arm(context: Context, at: Long?) {
        val am = context.getSystemService(AlarmManager::class.java) ?: return
        val pi = pending(context)
        if (at == null) {
            am.cancel(pi)
            return
        }
        val whenAt = maxOf(at, System.currentTimeMillis() + SCHED_ALARM_PAD_MS)
        try {
            if (canExact(context)) am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, whenAt, pi)
            else am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, whenAt, pi)
        } catch (_: SecurityException) {
            am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, whenAt, pi)
        }
        Log.d(TAG, "armed for $whenAt")
    }

    fun rearmFromPrefs(context: Context) {
        val platform = AndroidCorePlatform(context)
        arm(
            context,
            schedAlarmAfterPass(
                decodeDoc(platform.pref(SCHED_KEY)),
                enabled = platform.pref(SEND_LATER_KEY) != "0",
                locked = platform.isAppLocked(),
                now = System.currentTimeMillis(),
                sent = true,
            ),
        )
    }
}

class SchedAlarmReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val app = context.applicationContext
        if (intent.action != SchedAlarm.ACTION_FIRE) {
            SchedAlarm.rearmFromPrefs(app)
            return
        }
        val platform = AndroidCorePlatform(app)
        if (platform.pref(SEND_LATER_KEY) == "0") {
            SchedAlarm.arm(app, null)
            return
        }
        if (platform.isAppLocked()) {
            SchedAlarm.rearmFromPrefs(app)
            return
        }
        if (backgroundConnectionOn(platform.pref(BACKGROUND_CONNECTION_KEY))) {
            VeltaForegroundService.start(app)
        }
        val pendingResult = goAsync()
        Thread({
            var sent = false
            try {
                val model = AppHolder.obtain(app)
                sent = runBlocking {
                    withTimeoutOrNull(45_000) { model.deliverScheduled() } == true
                }
            } catch (t: Throwable) {
                Log.w(SchedAlarm::class.java.simpleName, "scheduled send: $t")
            } finally {
                try {
                    val p = AndroidCorePlatform(app)
                    SchedAlarm.arm(
                        app,
                        schedAlarmAfterPass(
                            decodeDoc(p.pref(SCHED_KEY)),
                            enabled = p.pref(SEND_LATER_KEY) != "0",
                            locked = p.isAppLocked(),
                            now = System.currentTimeMillis(),
                            sent = sent,
                        ),
                    )
                } finally {
                    pendingResult.finish()
                }
            }
        }, "velta-scheduled-send").start()
    }
}
