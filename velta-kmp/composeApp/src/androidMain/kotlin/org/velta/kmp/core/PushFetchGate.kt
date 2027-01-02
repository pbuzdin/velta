package org.velta.kmp.core

import kotlinx.coroutines.Job

/** Coalescing state shared by JobScheduler callbacks and the fetch loop. */
internal class PushFetchGate {
    private val lock = Any()
    private var activeJob: Job? = null
    private var rerunRequested = false

    fun register(job: Job) = synchronized(lock) {
        activeJob = job
    }

    fun stop(job: Job?) = synchronized(lock) {
        if (activeJob === job) activeJob = null
        rerunRequested = false
    }

    fun requestPush(startNewJob: () -> Boolean): Boolean = synchronized(lock) {
        if (activeJob?.isActive == true) {
            rerunRequested = true
            true
        } else {
            startNewJob()
        }
    }

    suspend fun runPasses(
        job: Job,
        maxPasses: Int,
        onFinished: (reschedule: Boolean) -> Unit,
        beforeComplete: suspend () -> Unit = {},
        pass: suspend () -> Unit,
    ) {
        var passes = 0
        try {
            do {
                synchronized(lock) { rerunRequested = false }
                pass()
                passes++
            } while (passes < maxPasses && synchronized(lock) { rerunRequested })
            // Once after the last pass, OUTSIDE lock and BEFORE complete() ->
            // jobFinished releases job slot / wake lock. Skipped on cancellation.
            beforeComplete()
        } finally {
            complete(job, onFinished)
        }
    }

    /** True while [job] still owns the gate's active slot (not stopped by onStopJob). */
    fun isCurrent(job: Job): Boolean = synchronized(lock) { activeJob === job }

    // maxPasses caps in-process passes only: a push that still asked for a
    // rerun goes to the system job. onFinished (jobFinished) runs under the
    // same lock as the activeJob reset, so schedule() cannot schedule a
    // replacement job and then have this jobFinished finish it.
    internal fun complete(job: Job, onFinished: (Boolean) -> Unit) = synchronized(lock) {
        val needsReschedule = activeJob === job && rerunRequested
        if (activeJob === job) {
            rerunRequested = false
            activeJob = null
        }
        onFinished(needsReschedule)
    }
}
