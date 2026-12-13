package org.velta.kmp

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.velta.kmp.core.RpcClient
import java.util.concurrent.CopyOnWriteArrayList
import kotlin.test.Test
import kotlin.test.assertTrue

/**
 * close() fails every pending call while those calls' finally blocks remove
 * their own entries. With one entry left, pending.values.toList() reads the
 * size, then calls iterator().next(): if the entry goes away in between,
 * next() throws NoSuchElementException out of close() (the flaky
 * EventBatchTest failure on master, run 49087159329).
 */
class RpcFailAllRaceTest {

    @Test
    fun closeSurvivesCallsCompletingConcurrently() = runBlocking {
        val threads = 4
        val rounds = 3000
        val escaped = CopyOnWriteArrayList<Throwable>()
        val workers = (1..threads).map {
            Thread {
                try {
                    for (r in 0 until rounds) {
                        val transport = FakeRpcTransport()
                        val client = RpcClient(transport)
                        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
                        val call = scope.async { runCatching { client.call("get_next_event_batch", timeoutMs = null) } }
                        runBlocking { withTimeout(5000) { while (transport.sent.isEmpty()) kotlinx.coroutines.yield() } }
                        val id = transport.sent[0].substringAfter("\"id\":").substringBefore(",")
                        // Answer the call and close at the same moment.
                        val responder = Thread { transport.emit("""{"jsonrpc":"2.0","id":$id,"result":[]}""") }
                        responder.start()
                        try {
                            client.close()
                        } catch (t: Throwable) {
                            escaped += t
                        }
                        responder.join()
                        runBlocking { call.await() }
                        scope.coroutineContext[kotlinx.coroutines.Job]?.cancel()
                    }
                } catch (t: Throwable) {
                    escaped += t
                }
            }.also { it.start() }
        }
        workers.forEach { it.join() }
        assertTrue(escaped.isEmpty(), "close() threw: " + escaped.map { it.toString() }.distinct())
    }
}
