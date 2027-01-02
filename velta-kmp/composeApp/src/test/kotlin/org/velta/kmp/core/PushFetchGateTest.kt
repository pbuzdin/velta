package org.velta.kmp.core

import kotlinx.coroutines.Job
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Collections
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.coroutines.coroutineContext

class PushFetchGateTest {

    @Test
    fun pushArrivingDuringLastCappedPassStillReschedulesSystemJob() = runBlocking {
        val gate = PushFetchGate()
        val self = coroutineContext[Job] ?: error("no coroutine job")
        gate.register(self)
        val reschedules = mutableListOf<Boolean>()
        var passes = 0
        var coalesced = 0
        gate.runPasses(self, maxPasses = 3, onFinished = { reschedules.add(it) }) {
            passes++
            if (gate.requestPush { false }) coalesced++
        }
        assertEquals(3, passes)
        assertEquals(3, coalesced)
        assertEquals(listOf(true), reschedules)
    }

    @Test
    fun beforeCompleteRunsOnceAfterAllPassesBeforeOnFinished() = runBlocking {
        val gate = PushFetchGate()
        val self = coroutineContext[Job] ?: error("no coroutine job")
        gate.register(self)
        val events = mutableListOf<String>()
        var passes = 0
        gate.runPasses(
            self,
            maxPasses = 3,
            onFinished = { events.add("finish:$it") },
            beforeComplete = { events.add("before") },
        ) {
            passes++
            events.add("pass$passes")
            if (passes == 1) gate.requestPush { false }
        }
        assertEquals(2, passes)
        assertEquals(listOf("pass1", "pass2", "before", "finish:false"), events)
        assertTrue("completed run no longer active", gate.isCurrent(self).not())
    }

    @Test
    fun stoppedGateSkipsGraceGuardAndCancelledPassSkipsBeforeComplete() = runBlocking {
        val gate = PushFetchGate()
        val handle = Job()
        gate.register(handle)
        var beforeCalls = 0
        gate.runPasses(
            handle,
            maxPasses = 3,
            onFinished = { },
            beforeComplete = { if (gate.isCurrent(handle)) beforeCalls++ },
        ) {
            // Simulate onStopJob claiming the job during pass 1 and asking a follow-up push.
            gate.stop(handle)
            gate.requestPush { false }
        }
        assertEquals("stopped job never runs grace/stamp guard", 0, beforeCalls)

        // CancellationException from pass also skips beforeComplete but still runs finally complete.
        val gate2 = PushFetchGate()
        val h2 = Job()
        gate2.register(h2)
        var before2 = 0
        var finished2 = 0
        var cancelled = false
        try {
            gate2.runPasses(
                h2,
                maxPasses = 3,
                onFinished = { finished2++ },
                beforeComplete = { before2++ },
            ) {
                throw kotlinx.coroutines.CancellationException("stopped")
            }
        } catch (e: kotlinx.coroutines.CancellationException) {
            cancelled = true
        }
        assertTrue(cancelled)
        assertEquals(0, before2)
        assertEquals(1, finished2)
    }

    @Test
    fun jobFinishedCompletesBeforeANewJobForSameIdCanBeScheduled() {
        val gate = PushFetchGate()
        val job = Job()
        gate.register(job)
        val events = Collections.synchronizedList(mutableListOf<String>())
        val inFinish = CountDownLatch(1)
        val bDone = CountDownLatch(1)

        val finisher = Thread {
            gate.complete(job) { reschedule ->
                assertFalse(reschedule)
                events.add("jobFinished:start")
                inFinish.countDown()
                // If jobFinished is outside the gate lock, scheduler finishes before bDone.
                bDone.await(2, TimeUnit.SECONDS)
                events.add("jobFinished:end")
            }
        }
        val scheduler = Thread {
            inFinish.await(2, TimeUnit.SECONDS)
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
    fun supersededJobFinishDoesNotClearOrRescheduleNewOwner() {
        val gate = PushFetchGate()
        val oldJob = Job()
        val newJob = Job()
        gate.register(oldJob)
        gate.register(newJob)
        val reschedules = mutableListOf<Boolean>()
        gate.complete(oldJob) { reschedules.add(it) }
        assertEquals(listOf(false), reschedules)

        var scheduledAgain = false
        val coalesced = gate.requestPush {
            scheduledAgain = true
            true
        }
        assertTrue(coalesced)
        assertFalse(scheduledAgain)

        gate.stop(newJob)
        val startedAfterStop = gate.requestPush { true }
        assertTrue(startedAfterStop)
    }
}
