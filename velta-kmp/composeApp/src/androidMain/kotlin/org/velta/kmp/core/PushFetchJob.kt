package org.velta.kmp.core

import android.app.job.JobInfo
import android.app.job.JobScheduler
import android.app.job.JobParameters
import android.app.job.JobService
import android.content.ComponentName
import android.content.Context
import android.os.Build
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
 */
class PushFetchJob : JobService() {

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private val running = ConcurrentHashMap<Int, Job>()

    override fun onStartJob(params: JobParameters): Boolean {
        Log.d(TAG, "push fetch: waking the core")
        val key = params.jobId
        val job = scope.launch(start = CoroutineStart.LAZY) {
            val self = currentCoroutineContext().job
            val model by lazy { AppHolder.obtain(applicationContext) }
            var anyDone = false
            var passes = 0
            gate.runPasses(
                self,
                MAX_PASSES,
                onFinished = { reschedule ->
                    if (running.remove(key, self)) jobFinished(params, reschedule)
                },
                beforeComplete = {
                    if (anyDone && gate.isCurrent(self)) {
                        // Stamp last_push_ms only after a completed fetch and
                        // commit() synchronously BEFORE releasing job slot / wake lock.
                        AndroidPushBridge.prefs(applicationContext)
                            .edit()
                            .putLong(AndroidPushBridge.KEY_LAST_PUSH, System.currentTimeMillis())
                            .commit()
                        // Grace ONCE after last pass (never per pass, never after stop).
                        delay(FETCH_NOTIFY_GRACE_MS)
                    }
                },
            ) {
                val passDone = try {
                    withTimeoutOrNull(BackgroundPolicy.JOB_MAX_MS) {
                        model.catchUpFetch("push", push = true)
                    } ?: false
                } catch (t: Throwable) {
                    Log.w(TAG, "push fetch failed: $t")
                    false
                }
                if (passDone) anyDone = true
                passes++
            }
            Log.d(TAG, "push fetch: finished (done=$anyDone, passes=$passes)")
        }
        running[key] = job
        gate.register(job)
        job.start()
        return true
    }

    override fun onStopJob(params: JobParameters): Boolean {
        val job = running.remove(params.jobId)
        gate.stop(job)
        job?.cancel()
        Log.d(TAG, "push fetch: stopped by the system, rescheduling")
        return true
    }

    companion object {
        private const val TAG = "PushFetchJob"
        private const val MAX_PASSES = 3
        private val gate = PushFetchGate()

        /** Next to BackgroundPolicy.JOB_ID (0x564C) and SchedSendJob.JOB_ID (0x564D). */
        const val JOB_ID = 0x564E

        fun schedule(context: Context): Boolean = gate.requestPush {
            val scheduler = context.getSystemService(JobScheduler::class.java) ?: return@requestPush false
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
                if (ok) return@requestPush true
            }
            val plain = JobInfo.Builder(JOB_ID, component)
                .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                .setOverrideDeadline(0)
                .build()
            try {
                scheduler.schedule(plain) == JobScheduler.RESULT_SUCCESS
            } catch (t: RuntimeException) {
                Log.e(TAG, "push fetch job rejected", t)
                false
            }
        }
    }
}
