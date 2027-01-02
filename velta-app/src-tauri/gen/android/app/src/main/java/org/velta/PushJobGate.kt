package org.velta

/**
 * Coalescing state shared by JobScheduler callbacks and the push fetch worker.
 *
 * Pure JVM (no android.* imports) so it runs in JUnit via
 * tools/run-tauri-android-unit-tests.sh. Mirrors KMP PushFetchGate:
 * - each run gets its own Run token with its own `stopped` flag that is NEVER
 *   reset by a later run's onStartJob;
 * - `active`, `rerunRequested` and `jobFinished` (`complete`'s callback) are
 *   all touched under the SAME lock shared with onStopJob (`stopCurrent`) and
 *   `requestPush` (`schedule`), so jobFinished can never race a new run onto
 *   the same JOB_ID;
 * - stale workers (`active !== run`) never clear current state or call
 *   jobFinished for a newer run.
 */
internal class PushJobGate {
    class Run internal constructor() {
        @Volatile var stopped: Boolean = false
            private set
        var thread: Thread? = null

        internal fun markStopped() {
            stopped = true
        }
    }

    private val lock = Any()
    private var active: Run? = null
    private var rerunRequested = false

    /** Registers a new run from onStartJob. Never resets an old run's stopped flag. */
    fun begin(): Run {
        val run = Run()
        synchronized(lock) {
            active = run
            rerunRequested = false
        }
        return run
    }

    fun requestPush(startNewJob: () -> Boolean): Boolean = synchronized(lock) {
        val a = active
        if (a != null && !a.stopped) {
            rerunRequested = true
            true
        } else {
            startNewJob()
        }
    }

    /** Starts one in-process pass only if this run still owns the active slot. */
    fun beginPass(run: Run): Boolean = synchronized(lock) {
        if (active !== run || run.stopped) return@synchronized false
        rerunRequested = false
        true
    }

    fun shouldRepeat(run: Run, passes: Int, maxPasses: Int): Boolean = synchronized(lock) {
        active === run && !run.stopped && rerunRequested && passes < maxPasses
    }

    fun isCurrent(run: Run): Boolean = synchronized(lock) { active === run && !run.stopped }

    /** onStopJob: marks current run stopped and detaches it atomically. */
    fun stopCurrent(): Run? = synchronized(lock) {
        val run = active ?: return@synchronized null
        run.markStopped()
        active = null
        rerunRequested = false
        run
    }

    /**
     * Worker finally completion. Invokes [onJobFinished] (jobFinished) INSIDE
     * the lock while holding active identity, only when this run is still the
     * active unstopped run. Returns true when jobFinished was invoked.
     */
    fun complete(run: Run, onJobFinished: (needsReschedule: Boolean) -> Unit): Boolean = synchronized(lock) {
        if (active !== run || run.stopped) return@synchronized false
        val needsReschedule = rerunRequested
        active = null
        rerunRequested = false
        onJobFinished(needsReschedule)
        true
    }
}
