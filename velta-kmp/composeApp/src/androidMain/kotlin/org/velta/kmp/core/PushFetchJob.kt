package org.velta.kmp.core

import android.app.job.JobInfo
import android.app.job.JobScheduler
import android.app.job.JobParameters
import android.app.job.JobService
import android.content.ComponentName
import android.content.Context
import android.os.Build
import android.os.PowerManager
import android.util.Log
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import org.velta.kmp.AppHolder
import org.velta.kmp.push.AndroidPushBridge
import org.velta.kmp.ui.BackgroundPolicy
import org.velta.kmp.ui.FETCH_NOTIFY_GRACE_MS
import java.util.concurrent.ConcurrentHashMap

/**
 * One-shot fetch for a UnifiedPush message. VeltaPushService only schedules
 * it: the connector releases its wake lock when onMessage returns and unbinds
 * the service after 5 s, while a cold fetch can run 30 s. JobScheduler holds a
 * wake lock and keeps the process unfrozen for the whole job, and needs no
 * background foreground-service start. Pushes arriving during a run coalesce
 * into one follow-up pass instead of replacing (stopping) the active job.
 *
 * The job also holds its own bounded PARTIAL_WAKE_LOCK: aggressive OEM power
 * savers (OriginOS and similar) can throttle or drop JobScheduler's internal
 * wake lock, and the CPU must stay awake until the fetch and its
 * notifications are done.
 */
class PushFetchJob : JobService() {

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private val running = ConcurrentHashMap<Int, Job>()

    override fun onStartJob(params: JobParameters): Boolean {
        Log.d(TAG, "push fetch: waking the core")
        val key = params.jobId
        val job = scope.launch(start = CoroutineStart.LAZY) {
            val self = currentCoroutineContext().job
            val wakeLock = acquireWakeLock()
            var passes = 0
            var fetched = false
            try {
                val model = AppHolder.obtain(applicationContext)
                var done = false
                do {
                    // Fresh bound for every pass.
                    holdWakeLock(wakeLock)
                    synchronized(lock) { rerunRequested = false }
                    done = try {
                        withTimeoutOrNull(BackgroundPolicy.JOB_MAX_MS) {
                            model.catchUpFetch("push", push = true)
                        } ?: false
                    } catch (t: Throwable) {
                        Log.w(TAG, "push fetch failed: $t")
                        false
                    }
                    if (done) {
                        fetched = true
                        delay(FETCH_NOTIFY_GRACE_MS)
                    }
                    passes++
                } while (passes < MAX_PASSES && synchronized(lock) { rerunRequested })
                Log.d(TAG, "push fetch: finished (done=$done, passes=$passes)")
            } finally {
                // Settings › Push notifications "Last push": stamped only once
                // a fetch really completed, synchronously while still awake.
                if (fetched) {
                    try {
                        AndroidPushBridge.prefs(applicationContext).edit()
                            .putLong(AndroidPushBridge.KEY_LAST_PUSH, System.currentTimeMillis())
                            .commit()
                    } catch (t: Throwable) {
                        Log.w(TAG, "last push stamp failed: $t")
                    }
                }
                // A push that arrived after the loop's last rerun check (or
                // while finishing) asked for another pass: let the system
                // rerun the job instead of dropping it.
                var needsReschedule = false
                synchronized(lock) {
                    if (activeJob === self) {
                        needsReschedule = rerunRequested && passes < MAX_PASSES
                        rerunRequested = false
                        activeJob = null
                    }
                }
                releaseWakeLock(wakeLock)
                if (running.remove(key, self)) jobFinished(params, needsReschedule)
            }
        }
        running[key] = job
        synchronized(lock) { activeJob = job }
        job.start()
        return true
    }

    override fun onStopJob(params: JobParameters): Boolean {
        val job = running.remove(params.jobId)
        synchronized(lock) {
            if (activeJob === job) activeJob = null
            rerunRequested = false
        }
        job?.cancel()
        Log.d(TAG, "push fetch: stopped by the system, rescheduling")
        return true
    }

    private fun acquireWakeLock(): PowerManager.WakeLock? = try {
        applicationContext.getSystemService(PowerManager::class.java)
            ?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, WAKE_LOCK_TAG)
            ?.apply { setReferenceCounted(false) }
    } catch (t: Throwable) {
        Log.w(TAG, "push fetch wake lock unavailable: $t")
        null
    }

    /** (Re)acquires with a timeout covering one pass plus slack, so a leaked lock still expires. */
    private fun holdWakeLock(wakeLock: PowerManager.WakeLock?) {
        try {
            wakeLock?.acquire(WAKE_LOCK_TIMEOUT_MS)
        } catch (t: Throwable) {
            Log.w(TAG, "push fetch wake lock failed: $t")
        }
    }

    private fun releaseWakeLock(wakeLock: PowerManager.WakeLock?) {
        try {
            if (wakeLock?.isHeld == true) wakeLock.release()
        } catch (t: Throwable) {
            Log.w(TAG, "push fetch wake lock release failed: $t")
        }
    }

    companion object {
        private const val TAG = "PushFetchJob"
        private const val MAX_PASSES = 3
        private const val WAKE_LOCK_TAG = "velta:push-fetch"
        private const val WAKE_LOCK_TIMEOUT_MS =
            BackgroundPolicy.JOB_MAX_MS + FETCH_NOTIFY_GRACE_MS + 10_000L
        private val lock = Any()

        @Volatile
        private var activeJob: Job? = null
        private var rerunRequested = false

        /** Next to BackgroundPolicy.JOB_ID (0x564C) and SchedSendJob.JOB_ID (0x564D). */
        const val JOB_ID = 0x564E

        fun schedule(context: Context): Boolean {
            synchronized(lock) {
                if (activeJob?.isActive == true) {
                    rerunRequested = true
                    return true
                }
                val scheduler = context.getSystemService(JobScheduler::class.java) ?: return false
                val component = ComponentName(context, PushFetchJob::class.java)
                if (Build.VERSION.SDK_INT >= 31) {
                    val expedited = JobInfo.Builder(JOB_ID, component)
                        .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                        .setExpedited(true)
                        .build()
                    val ok = try {
                        scheduler.schedule(expedited) == JobScheduler.RESULT_SUCCESS
                    } catch (t: RuntimeException) {
                        Log.w(TAG, "expedited job rejected: $t")
                        false
                    }
                    if (ok) return true
                }
                val plain = JobInfo.Builder(JOB_ID, component)
                    .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                    .setOverrideDeadline(0)
                    .build()
                return try {
                    scheduler.schedule(plain) == JobScheduler.RESULT_SUCCESS
                } catch (t: RuntimeException) {
                    Log.e(TAG, "push fetch job rejected", t)
                    false
                }
            }
        }
    }
}
