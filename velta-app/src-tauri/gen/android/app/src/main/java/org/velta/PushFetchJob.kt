package org.velta

import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.content.ComponentName
import android.content.Context
import android.os.Build
import android.util.Log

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
    // background connection" off like push always did — no fixed grace sleep
    // inside it. waitPollDrain waits once per job for the background event
    // poller to finish a batch (returns immediately if already flushed).
    private external fun pushFetchBlocking(maxSecs: Int): Boolean
    private external fun pollDrainSeq(): Long
    private external fun waitPollDrain(seq: Long, maxMs: Int)
    private external fun stopFetch()

    override fun onStartJob(params: JobParameters): Boolean {
        Log.d(TAG, "push fetch: waking the core")
        val appCtx = applicationContext
        var runRef: PushJobGate.Run? = null
        val thread = Thread({
            val run = runRef ?: return@Thread
            var anyDone = false
            var passes = 0
            var began = false
            var lastPollSeq = 0L
            try {
                // Inside the try: if anything below throws, finally still
                // ends the wake, so wakesInFlight and the wake lock never leak.
                UnifiedPushBridge.beginWake(appCtx)
                began = true
                while (gate.beginPass(run)) {
                    try {
                        VeltaCore.syncPushState(appCtx)
                        // Cold process: start the core first, the wake-up waits for it.
                        CoreService.sync(appCtx)
                        if (!VeltaCore.ensureStarted(appCtx, UnifiedPushBridge.pushWakeEnabled(appCtx))) {
                            Log.w(TAG, "push fetch: the core is not running")
                        }
                        lastPollSeq = runCatching { pollDrainSeq() }.getOrDefault(0L)
                        val done = pushFetchBlocking(PUSH_FETCH_MAX_SECS)
                        anyDone = anyDone || done
                        Log.d(TAG, "push fetch: pass finished (done=$done)")
                    } catch (t: Throwable) {
                        Log.e(TAG, "push fetch failed", t)
                    }
                    passes++
                    if (!gate.shouldRepeat(run, passes, MAX_PASSES)) break
                }
            } catch (t: Throwable) {
                Log.e(TAG, "push wake failed", t)
            } finally {
                // Event-driven notification grace ONCE after the last pass (never
                // per pass, and never after onStopJob stopped this run). Returns
                // immediately once poller drained the fetched batch, bounded by
                // PUSH_NOTIFY_GRACE_MS max while the wake lock is still held.
                if (anyDone && gate.isCurrent(run) && !Thread.currentThread().isInterrupted) {
                    try {
                        waitPollDrain(lastPollSeq, PUSH_NOTIFY_GRACE_MS.toInt())
                    } catch (t: Throwable) {
                        Log.w(TAG, "poll drain grace failed: $t")
                    }
                }
                // Stamps last_push_ms (commit) only if a pass fetched, then
                // releases the wake lock and re-syncs CoreService.
                if (began) {
                    try {
                        UnifiedPushBridge.endWake(appCtx, anyDone)
                    } catch (t: Throwable) {
                        Log.w(TAG, "endWake failed: $t")
                    }
                }
                // Runs jobFinished inside the same gate lock as active reset:
                // onStopJob or schedule cannot interleave a new run before it.
                gate.complete(run) { reschedule ->
                    jobFinished(params, reschedule)
                }
            }
        }, "velta-push-wake")
        val run = gate.begin()
        run.thread = thread
        runRef = run
        thread.start()
        return true
    }

    override fun onStopJob(params: JobParameters): Boolean {
        // Stopped early (quota, constraints lost): detach and mark this run's
        // token stopped under one lock before interrupting, so its worker
        // neither runs another pass nor calls jobFinished.
        val run = gate.stopCurrent()
        try {
            stopFetch()
        } catch (_: UnsatisfiedLinkError) {
        }
        run?.thread?.interrupt()
        Log.d(TAG, "push fetch: stopped by the system, rescheduling")
        return true
    }

    companion object {
        private const val TAG = "PushFetchJob"
        private const val MAX_PASSES = 3
        // 15 s core background_fetch + 20 s cold core RPC wait, bounded overall
        // below the 70 s push wake-lock timeout (grace now once per job).
        private const val PUSH_FETCH_MAX_SECS = 55
        private const val PUSH_NOTIFY_GRACE_MS = 1_500L
        private val gate = PushJobGate()

        /** Next to BackgroundFetchJob.JOB_ID (0x564C) and its health check (0x564D). */
        const val JOB_ID = 0x564E

        /** Schedule the push fetch, or fold this push into the active run. */
        fun schedule(context: Context): Boolean {
            val appCtx = context.applicationContext
            return gate.requestPush {
                val scheduler = appCtx.getSystemService(JobScheduler::class.java) ?: return@requestPush false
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
}
