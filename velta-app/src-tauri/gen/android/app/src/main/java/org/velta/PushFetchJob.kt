package org.velta

import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.content.ComponentName
import android.content.Context
import android.os.Build
import android.util.Log
import java.util.concurrent.atomic.AtomicBoolean

// One-shot fetch for a UnifiedPush message (#999). UnifiedPushService.onMessage
// only schedules it: the connector releases its wake lock when onMessage
// returns and unbinds the service after ~5 s, while a cold fetch can take
// tens of seconds. A bare worker thread plus a partial wake lock keeps the
// CPU awake but not the process unfrozen, so once CoreService is not running
// the Android 12+ Cached App Freezer (and OEM killers such as OriginOS) can
// freeze the process mid-fetch. JobScheduler holds the job's slot — and keeps
// the process out of the cached/frozen state — until jobFinished, and needs
// no background foreground-service start. The partial wake lock from
// UnifiedPushBridge.beginWake is kept on top for OEM killers.
//
// Pushes that arrive while a run is active coalesce into one follow-up pass
// (at most MAX_PASSES passes per job) instead of spawning parallel threads.
class PushFetchJob : JobService() {
    // JNI exports in push.rs (Java_org_velta_PushFetchJob_*).
    // pushFetchBlocking blocks the calling worker thread until
    // background_fetch_once(true) finishes (or maxSecs), ignoring "Use
    // background connection" off like push always did. stopFetch interrupts
    // it (Accounts::stop_background_fetch), like BackgroundFetchJob.
    private external fun pushFetchBlocking(maxSecs: Int): Boolean
    private external fun stopFetch()

    // Set by onStopJob: the system took the slot back, so the worker must
    // not call jobFinished any more.
    private val stopped = AtomicBoolean(false)

    override fun onStartJob(params: JobParameters): Boolean {
        Log.d(TAG, "push fetch: waking the core")
        stopped.set(false)
        val appCtx = applicationContext
        val thread = Thread({
            var anyDone = false
            var passes = 0
            var began = false
            val ownsRun = AtomicBoolean(false)
            try {
                // Inside the try: if anything below throws, finally still
                // ends the wake, so wakesInFlight and the wake lock never leak.
                UnifiedPushBridge.beginWake(appCtx)
                began = true
                do {
                    synchronized(lock) { rerunRequested = false }
                    try {
                        VeltaCore.syncPushState(appCtx)
                        // Cold process: start the core first, the wake-up waits for it.
                        CoreService.sync(appCtx)
                        if (!VeltaCore.ensureStarted(appCtx, UnifiedPushBridge.pushWakeEnabled(appCtx))) {
                            Log.w(TAG, "push fetch: the core is not running")
                        }
                        val done = pushFetchBlocking(PUSH_FETCH_MAX_SECS)
                        anyDone = anyDone || done
                        Log.d(TAG, "push fetch: pass finished (done=$done)")
                    } catch (t: Throwable) {
                        Log.e(TAG, "push fetch failed", t)
                    }
                    passes++
                } while (!stopped.get() && passes < MAX_PASSES && synchronized(lock) { rerunRequested })
            } catch (t: Throwable) {
                Log.e(TAG, "push wake failed", t)
            } finally {
                // Stamps last_push_ms (commit) only if a pass fetched, then
                // releases the wake lock and re-syncs CoreService.
                if (began) {
                    try {
                        UnifiedPushBridge.endWake(appCtx, anyDone)
                    } catch (t: Throwable) {
                        Log.w(TAG, "endWake failed: $t")
                    }
                }
                val self = Thread.currentThread()
                val needsReschedule = synchronized(lock) {
                    ownsRun.set(worker === self)
                    if (worker !== self) {
                        // onStopJob already cleared this run (and the system
                        // reschedules it); a newer run may own the state now.
                        false
                    } else {
                        // A push that landed after the loop's last check but
                        // before this point asked for a rerun: reschedule.
                        val again = rerunRequested && passes < MAX_PASSES && !stopped.get()
                        rerunRequested = false
                        worker = null
                        active = false
                        again
                    }
                }
                if (!stopped.get() && ownsRun.get()) {
                    jobFinished(params, needsReschedule)
                }
            }
        }, "velta-push-wake")
        worker = thread
        synchronized(lock) { active = true }
        thread.start()
        return true
    }

    override fun onStopJob(params: JobParameters): Boolean {
        // Stopped early (quota, constraints lost): interrupt the fetch, let
        // the worker skip its jobFinished, and ask for a reschedule.
        stopped.set(true)
        val thread = worker
        synchronized(lock) {
            if (worker === thread) {
                worker = null
                active = false
                rerunRequested = false
            }
        }
        try {
            stopFetch()
        } catch (_: UnsatisfiedLinkError) {
        }
        thread?.interrupt()
        Log.d(TAG, "push fetch: stopped by the system, rescheduling")
        return true
    }

    companion object {
        private const val TAG = "PushFetchJob"
        private const val MAX_PASSES = 3
        // 15 s core background_fetch + 20 s cold core RPC wait, bounded overall
        // below the 70 s push wake-lock timeout (1.5 s notify grace included).
        private const val PUSH_FETCH_MAX_SECS = 55
        private val lock = Any()

        // True from onStartJob until the worker's finally (or onStopJob).
        private var active = false
        private var rerunRequested = false

        // The running worker; compared by identity so a late finally of a
        // stopped run never clears the state of a newer run.
        @Volatile
        private var worker: Thread? = null

        /** Next to BackgroundFetchJob.JOB_ID (0x564C) and its health check (0x564D). */
        const val JOB_ID = 0x564E

        /** Schedule the push fetch, or fold this push into the active run. */
        fun schedule(context: Context): Boolean {
            val appCtx = context.applicationContext
            synchronized(lock) {
                if (active) {
                    rerunRequested = true
                    return true
                }
                val scheduler = appCtx.getSystemService(JobScheduler::class.java) ?: return false
                val component = ComponentName(appCtx, PushFetchJob::class.java)
                if (Build.VERSION.SDK_INT >= 31) {
                    val expedited = JobInfo.Builder(JOB_ID, component)
                        .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                        .setExpedited(true)
                        .build()
                    val ok = try {
                        scheduler.schedule(expedited) == JobScheduler.RESULT_SUCCESS
                    } catch (t: RuntimeException) {
                        // Quota exhausted or expedited jobs not allowed.
                        Log.w(TAG, "expedited push fetch job rejected: $t")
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
