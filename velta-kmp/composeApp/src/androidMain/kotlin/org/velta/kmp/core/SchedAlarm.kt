package org.velta.kmp.core

import android.app.AlarmManager
import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.content.ComponentName
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import android.util.Log
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import org.velta.kmp.AndroidCorePlatform
import org.velta.kmp.AppHolder
import org.velta.kmp.ui.BACKGROUND_CONNECTION_KEY
import org.velta.kmp.ui.SCHED_ALARM_PAD_MS
import org.velta.kmp.ui.SCHED_KEY
import org.velta.kmp.ui.SCHED_NEXT_KEY
import org.velta.kmp.ui.SCHED_RETRIES_KEY
import org.velta.kmp.ui.SEND_LATER_KEY
import org.velta.kmp.ui.backgroundConnectionOn
import org.velta.kmp.ui.schedAlarmAfterPassFor
import org.velta.kmp.ui.schedNextFromPrefs
import org.velta.kmp.ui.schedRetries
import org.velta.kmp.ui.schedRetriesAfter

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

    /** The queue is sealed: only the plain next-wake pref is read here. */
    internal fun nextFromPrefs(platform: AndroidCorePlatform): Long? =
        schedNextFromPrefs(platform.pref(SCHED_NEXT_KEY), platform.pref(SCHED_KEY), System.currentTimeMillis())

    /** When to fire after a pass, or after a re-arm that stands in for one. */
    internal fun afterPass(platform: AndroidCorePlatform, sent: Boolean, retries: Int): Long? =
        schedAlarmAfterPassFor(
            nextFromPrefs(platform),
            enabled = platform.pref(SEND_LATER_KEY) != "0",
            locked = platform.isAppLocked(),
            now = System.currentTimeMillis(),
            sent = sent,
            retries = retries,
        )

    private fun streak(platform: AndroidCorePlatform) = schedRetries(platform.pref(SCHED_RETRIES_KEY))

    /** Re-arm from the plain prefs: after boot, an update, a clock change or
     *  the exact-alarm grant. Not a wake, so the streak stands as it was. */
    fun rearmFromPrefs(context: Context) {
        val platform = AndroidCorePlatform(context)
        arm(context, afterPass(platform, sent = true, retries = streak(platform)))
    }

    /** A wake that could not even try: the profile is locked, or no job
     *  slot was free. One more on the streak, so the next wake is further
     *  out than a minute — or than the second a due item re-arms at. */
    fun rearmAfterFailedWake(context: Context) {
        val platform = AndroidCorePlatform(context)
        val retries = schedRetriesAfter(sent = false, streak(platform))
        platform.setPref(SCHED_RETRIES_KEY, retries.toString())
        arm(context, afterPass(platform, sent = false, retries = retries - 1))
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
            SchedAlarm.rearmAfterFailedWake(app)
            return
        }
        if (backgroundConnectionOn(platform.pref(BACKGROUND_CONNECTION_KEY))) {
            VeltaForegroundService.start(app)
        }
        // A receiver must finish within ~10 s even with goAsync(); connecting
        // the core and sending can take up to 45 s. The send runs in a
        // one-shot job instead, which gets minutes.
        if (!SchedSendJob.schedule(app)) SchedAlarm.rearmAfterFailedWake(app)
    }
}

/** One scheduled-send pass off the alarm, then re-arm for the next item. */
class SchedSendJob : JobService() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    @Volatile private var job: Job? = null

    override fun onStartJob(params: JobParameters): Boolean {
        val app = applicationContext
        job = scope.launch {
            var sent = false
            try {
                val model = AppHolder.obtain(app)
                sent = withTimeoutOrNull(45_000) { model.deliverScheduled() } == true
            } catch (t: Throwable) {
                Log.w(TAG, "scheduled send: $t")
            } finally {
                val p = AndroidCorePlatform(app)
                // A pass that ran starts the streak over; one that could not adds to it.
                val retries = schedRetries(p.pref(SCHED_RETRIES_KEY))
                p.setPref(
                    SCHED_RETRIES_KEY,
                    schedRetriesAfter(sent, retries).let { if (it == 0) null else it.toString() },
                )
                SchedAlarm.arm(app, SchedAlarm.afterPass(p, sent, retries))
                jobFinished(params, false)
            }
        }
        return true
    }

    override fun onStopJob(params: JobParameters): Boolean {
        job?.cancel()
        // The finally block above re-arms the alarm; no job retry needed.
        return false
    }

    companion object {
        private const val TAG = "SchedSendJob"
        /** Next to BackgroundPolicy.JOB_ID (0x564C). */
        const val JOB_ID = 0x564D

        fun schedule(context: Context): Boolean {
            val scheduler = context.getSystemService(JobScheduler::class.java) ?: return false
            val component = ComponentName(context, SchedSendJob::class.java)
            if (Build.VERSION.SDK_INT >= 31) {
                val expedited = JobInfo.Builder(JOB_ID, component).setExpedited(true).build()
                val ok = try {
                    scheduler.schedule(expedited) == JobScheduler.RESULT_SUCCESS
                } catch (t: RuntimeException) {
                    Log.w(TAG, "expedited job rejected: $t")
                    false
                }
                if (ok) return true
            }
            val plain = JobInfo.Builder(JOB_ID, component).setOverrideDeadline(0).build()
            return try {
                scheduler.schedule(plain) == JobScheduler.RESULT_SUCCESS
            } catch (t: RuntimeException) {
                Log.e(TAG, "scheduled send job rejected", t)
                false
            }
        }
    }
}
