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
