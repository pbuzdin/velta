package org.velta.kmp

import java.io.ByteArrayInputStream
import java.io.InputStream
import java.net.SocketTimeoutException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.atomic.AtomicInteger
import kotlin.coroutines.CoroutineContext
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.yield
import org.velta.kmp.ui.DeadlineInputStream
import org.velta.kmp.ui.LinkPreview
import org.velta.kmp.ui.LinkPreviewCache
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue

/** One fetch per URL, and a fetch that outlives the caller who started it. */
class LinkPreviewCacheTest {

    private val preview = LinkPreview("title", "description", null)

    private fun scope() = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    @Test
    fun aCallerThatGoesAwayDoesNotTurnItsFetchIntoACachedMiss() = runBlocking {
        val scope = scope()
        try {
            val cache = LinkPreviewCache(scope)
            val gate = CountDownLatch(1)
            val began = AtomicInteger()
            val caller = launch { cache.get("https://a.test") { began.set(1); gate.await(); preview } }
            // Suspending, not a blocking wait: the caller runs on this thread too.
            withTimeout(5_000) { while (began.get() == 0) yield() }

            // The bubble scrolled away, or the link changed: the caller is cancelled mid-fetch.
            withTimeout(5_000) { caller.cancelAndJoin() }
            assertFalse(cache.has("https://a.test"), "an abandoned fetch is not an answer")

            // The fetch finishes on its own, and its real result is what gets cached.
            gate.countDown()
            withTimeout(5_000) { while (!cache.has("https://a.test")) yield() }
            assertSame(preview, cache.cached("https://a.test"))
            assertSame(preview, cache.get("https://a.test") { error("a cached preview must not fetch again") })
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun callersOfOneUrlShareOneFetch() = runBlocking {
        val scope = scope()
        try {
            val cache = LinkPreviewCache(scope)
            val gate = CountDownLatch(1)
            val fetches = AtomicInteger()
            val callers = (1..3).map { async { cache.get("https://a.test") { fetches.incrementAndGet(); gate.await(); preview } } }
            withTimeout(5_000) { while (fetches.get() == 0) yield() }
            gate.countDown()
            for (caller in callers) assertSame(preview, withTimeout(5_000) { caller.await() })
            assertEquals(1, fetches.get())
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun aFailedFetchIsACachedMissLikeBefore() = runBlocking {
        val scope = scope()
        try {
            val cache = LinkPreviewCache(scope)
            assertNull(cache.get("https://a.test") { null })
            assertTrue(cache.has("https://a.test"), "a hard failure is cached, like on the web")
            assertNull(cache.cached("https://a.test"))
            assertNull(cache.get("https://a.test") { error("a cached failure must not fetch again") })
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun theLeastRecentlyUsedEntriesLeaveAtTheCap() = runBlocking {
        val scope = scope()
        try {
            val cache = LinkPreviewCache(scope, cap = 2)
            for (n in 1..2) cache.get("https://$n.test") { preview }
            // Use the first again, so the second is the least recently used.
            cache.get("https://1.test") { preview }
            cache.get("https://3.test") { preview }
            assertTrue(cache.has("https://1.test"))
            assertFalse(cache.has("https://2.test"))
            assertTrue(cache.has("https://3.test"))
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun aScopeCancelledBeforeTheFetchRunsLeavesNobodyWaiting() = runBlocking {
        // A dispatcher that never runs anything: the fetch is launched, and
        // then the scope goes away before it starts.
        val nowhere = object : CoroutineDispatcher() {
            override fun dispatch(context: CoroutineContext, block: Runnable) = Unit
        }
        val scope = CoroutineScope(SupervisorJob() + nowhere)
        val cache = LinkPreviewCache(scope)
        var fetched = false
        val caller = launch { cache.get("https://a.test") { fetched = true; preview } }
        scope.cancel()
        withTimeout(5_000) { caller.cancelAndJoin() }
        assertFalse(fetched)
        assertFalse(cache.has("https://a.test"))
    }
}

/** The stream wrapper that gives one request a time budget. */
class DeadlineInputStreamTest {

    @Test
    fun readsFineBeforeTheDeadlineAndFailOnceItHasPassed() {
        val bytes = "hello".toByteArray()
        val open = DeadlineInputStream(ByteArrayInputStream(bytes), deadlineNanos = 100, now = { 0 })
        val buffer = ByteArray(5)
        assertEquals(5, open.read(buffer, 0, 5))
        assertEquals("hello", buffer.toString(Charsets.UTF_8))

        val over = DeadlineInputStream(ByteArrayInputStream(bytes), deadlineNanos = 100, now = { 101 })
        assertFailsWith<SocketTimeoutException> { over.read() }
        val overToo = DeadlineInputStream(ByteArrayInputStream(bytes), deadlineNanos = 100, now = { 101 })
        assertFailsWith<SocketTimeoutException> { overToo.read(ByteArray(1), 0, 1) }
    }

    @Test
    fun theDeadlineIsCheckedBeforeEveryReadNotOnlyTheFirst() {
        // A clock that moves one nanosecond per read, on a stream that never ends.
        var clock = 0L
        val endless = object : InputStream() {
            override fun read(): Int = 'x'.code
        }
        val stream = DeadlineInputStream(endless, deadlineNanos = 3, now = { clock++ })
        val got = mutableListOf<Int>()
        val error = assertFailsWith<SocketTimeoutException> {
            while (true) got += stream.read()
        }
        // Reads at 0, 1, 2 and 3 pass — the deadline itself is still inside the budget.
        assertEquals(List(4) { 'x'.code }, got)
        assertEquals("link preview: over the time budget", error.message)
    }
}
