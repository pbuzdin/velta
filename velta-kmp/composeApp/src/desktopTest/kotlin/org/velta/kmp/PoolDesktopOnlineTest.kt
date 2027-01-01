package org.velta.kmp

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import org.velta.kmp.core.CorePlatform
import org.velta.kmp.core.RpcTransport
import org.velta.kmp.ui.AppModel
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class PoolDesktopOnlineTest {
    private class HintPlatform(private val initial: Boolean?) : CorePlatform {
        var hint: Boolean? = initial
        override fun accountsDir(): String = "/tmp/pool-online-test"
        override fun spawnRpcServer(accountsDir: String): RpcTransport? = null
        override fun poolNetworkAvailableHint(): Boolean? = hint
    }

    private fun newModel(hint: Boolean?): Triple<AppModel, HintPlatform, CoroutineScope> {
        val platform = HintPlatform(hint)
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        return Triple(AppModel(platform, scope), platform, scope)
    }

    @Test
    fun defaultPlatformSuppliesNoHintAndDesktopProvidesLinkHint() {
        val bare = object : CorePlatform {
            override fun accountsDir(): String = "/tmp/pool-online-test"
            override fun spawnRpcServer(accountsDir: String): RpcTransport? = null
        }
        assertNull(bare.poolNetworkAvailableHint())
        assertNotNull(DesktopCorePlatform().poolNetworkAvailableHint())
    }

    @Test
    fun desktopLinkHintUpdatesOnlineStateAndTimestampOnChangeOnly() {
        val (model, platform, scope) = newModel(false)
        model.applyPoolNetworkHint()
        assertEquals(false, model.networkAvailable)
        assertTrue(model.lastNetTransitionAt > 0L, "link-down change sets transition timestamp")

        // Unchanged hint must not reset transition timestamp (would freeze penalties forever).
        model.lastNetTransitionAt = 123_456L
        model.applyPoolNetworkHint()
        assertEquals(123_456L, model.lastNetTransitionAt, "unchanged hint does not re-notify")

        // Link back up updates online flag and transition timestamp again.
        platform.hint = true
        model.applyPoolNetworkHint()
        assertEquals(true, model.networkAvailable)
        assertTrue(model.lastNetTransitionAt > 123_456L, "link-up change updates transition timestamp")
        scope.cancel()
    }

    @Test
    fun nullHintPreservesCallbackManagedState() {
        val (model, platform, scope) = newModel(false)
        model.networkAvailable = false
        model.lastNetTransitionAt = 77_000L
        platform.hint = null
        model.applyPoolNetworkHint()
        assertEquals(false, model.networkAvailable)
        assertEquals(77_000L, model.lastNetTransitionAt)
        scope.cancel()
    }
}
