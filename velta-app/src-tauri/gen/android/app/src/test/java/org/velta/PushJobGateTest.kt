package org.velta

import java.util.Collections
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Pure-JVM concurrency tests for PushJobGate (Sec #9 cross-run races). */
class PushJobGateTest {
    @Test
    fun stoppedRunNeverResetsFlagOrFinishesNewerRun() {
        val gate = PushJobGate()
        val run1 = gate.begin()
        assertFalse(run1.stopped)

        // System stops run1 -> reschedule asked -> run2 starts before old worker finishes.
        val stopped1 = gate.stopCurrent()
        assertEquals(run1, stopped1)
        assertTrue(run1.stopped)

        val run2 = gate.begin()
        assertFalse("new run never inherits reset shared stopped flag", run2.stopped)
        assertTrue("old run's per-run stopped flag stays true", run1.stopped)

        // Old run's late finally completion must not jobFinished or clear run2.
        var oldFinished = 0
        val invokedOld = gate.complete(run1) { oldFinished++ }
        assertFalse(invokedOld)
        assertEquals(0, oldFinished)
        assertTrue(gate.isCurrent(run2))

        assertTrue(gate.beginPass(run2))

        // New push arrives DURING run2 pass 1: coalesces into run2 (not a fresh job).
        var scheduledNew = false
        assertTrue(gate.requestPush { scheduledNew = true; true })
        assertFalse(scheduledNew)
        assertTrue(gate.shouldRepeat(run2, passes = 1, maxPasses = 3))

        // Pass 2 consumes the rerun request; a push during pass 1 is not left for jobFinished.
        assertTrue(gate.beginPass(run2))
        assertFalse(gate.shouldRepeat(run2, passes = 2, maxPasses = 3))

        // Old worker still running a pass must not run another pass after new run began.
        assertFalse(gate.beginPass(run1))

        // run2 finishes normally and invokes jobFinished once without reschedule.
        var run2Reschedules = -1
        val invoked2 = gate.complete(run2) { run2Reschedules = if (it) 1 else 0 }
        assertTrue(invoked2)
        assertEquals(0, run2Reschedules)
    }

    @Test
    fun stopDuringFetchPreventsJobFinishedAndGraceGuard() {
        val gate = PushJobGate()
        val run = gate.begin()
        val workerInFetch = CountDownLatch(1)
        val finishDone = CountDownLatch(1)
        var completedCount = 0

        val worker = Thread {
            assertTrue(gate.beginPass(run))
            workerInFetch.countDown()
            // Simulate blocking native fetch returning Ok AFTER onStopJob.
            finishDone.await(3, TimeUnit.SECONDS)
            if (gate.isCurrent(run)) {
                // Grace would run here only while current.
                error("stopped run must not enter grace")
            }
            gate.complete(run) { completedCount++ }
        }
        worker.start()
        assertTrue(workerInFetch.await(2, TimeUnit.SECONDS))
        assertNotNull(gate.stopCurrent())
        finishDone.countDown()
        worker.join(3_000)
        assertFalse(worker.isAlive)
        assertEquals("stopped run never calls jobFinished", 0, completedCount)
    }

    @Test
    fun jobFinishedRunsInsideLockBeforeNewJobCanSchedule() {
        val gate = PushJobGate()
        val run = gate.begin()
        val events = Collections.synchronizedList(mutableListOf<String>())
        val inFinish = CountDownLatch(1)
        val bDone = CountDownLatch(1)

        val finisher = Thread {
            val ok = gate.complete(run) {
                events.add("jobFinished:start")
                inFinish.countDown()
                bDone.await(2, TimeUnit.SECONDS)
                events.add("jobFinished:end")
            }
            assertTrue(ok)
        }
        val scheduler = Thread {
            inFinish.await(2, TimeUnit.SECONDS)
            // If jobFinished were outside lock, this would append scheduleNew before end.
            gate.requestPush {
                events.add("scheduleNew")
                true
            }
            bDone.countDown()
        }
        finisher.start()
        scheduler.start()
        finisher.join(5_000)
        scheduler.join(5_000)
        assertFalse(finisher.isAlive || scheduler.isAlive)
        assertEquals(listOf("jobFinished:start", "jobFinished:end", "scheduleNew"), events)
    }

    @Test
    fun coalescedPushesDuringRunDriveBoundedPassesAndFinalReschedule() {
        val gate = PushJobGate()
        val run = gate.begin()
        var passes = 0
        while (gate.beginPass(run)) {
            passes++
            // Push arrives during every pass including last capped pass.
            assertTrue(gate.requestPush { false })
            if (!gate.shouldRepeat(run, passes, maxPasses = 3)) break
        }
        assertEquals(3, passes)
        var reschedule: Boolean? = null
        assertTrue(gate.complete(run) { reschedule = it })
        assertEquals("push arriving on last capped pass asks system to reschedule", true, reschedule)
    }
}
