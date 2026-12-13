package org.velta.kmp.ui

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch

/** Cached previews, oldest-use-first. */
private const val MAX_CACHE = 100

/**
 * Results per URL, one fetch in flight per URL. The fetch is started by the
 * first caller but does not belong to it: it runs on [scope], so a caller
 * that goes away (link replaced while typing, bubble scrolled out) only
 * stops waiting. It used to swallow its own cancellation and cache the
 * abandoned fetch as "no preview", which hid that link for the rest of the
 * session — and sent it without its picture.
 */
internal class LinkPreviewCache(private val scope: CoroutineScope, private val cap: Int = MAX_CACHE) {
    private val lock = Any()
    private val cache = object : LinkedHashMap<String, LinkPreview?>(64, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, LinkPreview?>?) = size > cap
    }
    private val inflight = HashMap<String, CompletableDeferred<LinkPreview?>>()

    /** Cached success, or null when missing or a cached failure. */
    fun cached(url: String): LinkPreview? = synchronized(lock) { cache[url] }

    /** True once this URL has a cached success or a cached failure. */
    fun has(url: String): Boolean = synchronized(lock) { cache.containsKey(url) }

    /** What [fetch] returns for [url], to every caller. [fetch] runs on
     *  [scope]; a failure is cached like any other answer. */
    suspend fun get(url: String, fetch: () -> LinkPreview?): LinkPreview? {
        val ready = synchronized(lock) {
            if (cache.containsKey(url)) return cache[url]
            inflight[url] ?: CompletableDeferred<LinkPreview?>().also { started ->
                inflight[url] = started
                scope.launch {
                    val value = runCatching(fetch).getOrNull()
                    synchronized(lock) {
                        cache[url] = value
                        inflight.remove(url)
                    }
                    started.complete(value)
                }.invokeOnCompletion { cause ->
                    // The scope was cancelled before the fetch could run: nobody may wait forever.
                    if (cause != null) started.cancel(cause as? CancellationException ?: CancellationException("link preview fetch dropped"))
                }
            }
        }
        return ready.await()
    }
}
