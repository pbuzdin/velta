package org.velta.kmp

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.yield
import kotlinx.serialization.json.JsonPrimitive
import org.velta.kmp.core.CorePlatform
import org.velta.kmp.core.RpcTransport
import org.velta.kmp.ui.AppModel
import org.velta.kmp.ui.decodeDataImage
import org.velta.kmp.ui.webxdcIconDataUrl
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** Bubble/header webxdc metadata loaded through core RPCs: icon + name
 *  cached once per message, default icon path fallback, failed info
 *  fetch retried rather than cached. */
class WebxdcMetaModelTest {

    // 1x1 PNG, unpadded like core's base64 STANDARD_NO_PAD.
    private val pngB64NoPad =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg"

    private fun script(infoJson: String, blobB64: String = pngB64NoPad) = CONNECT_CHAT_SCRIPT + mapOf(
        "get_webxdc_info" to infoJson,
        "get_webxdc_blob" to JsonPrimitive(blobB64).toString(),
    )

    private class Fixture(val transport: ScriptedRpcTransport, val model: AppModel, val scope: CoroutineScope)

    private suspend fun started(script: Map<String, String>): Fixture {
        val transport = ScriptedRpcTransport(script)
        val platform = object : CorePlatform {
            override fun accountsDir(): String = "/tmp/velta-kmp-webxdc-meta-test"
            override fun spawnRpcServer(accountsDir: String): RpcTransport = transport
        }
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val model = AppModel(platform, scope)
        model.connect()
        withTimeout(10_000) { while (model.screen != AppModel.Screen.ChatList || model.accountId != 1L) yield() }
        return Fixture(transport, model, scope)
    }

    private fun count(t: ScriptedRpcTransport, method: String) = t.requests.count { "\"$method\"" in it }

    @Test
    fun iconAndNameLoadOnceAcrossBubbleAndOpen() = runBlocking {
        val info = """{"name":"Sketch","icon":"icon.png","document":"","summary":""}"""
        val f = started(script(info))
        try {
            f.model.loadWebxdcMeta(42L)
            f.model.loadWebxdcMeta(42L)
            f.model.openWebxdc(42L, "Sketch.xdc")
            withTimeout(10_000) { while (f.model.webxdcMeta[42L] == null) yield() }
            delay(300)
            f.model.loadWebxdcMeta(42L)
            delay(200)

            val meta = assertNotNull(f.model.webxdcMeta[42L])
            assertEquals("Sketch", meta.name)
            val dataUrl = assertNotNull(meta.iconDataUrl)
            assertEquals(webxdcIconDataUrl(pngB64NoPad), dataUrl)
            assertNotNull(decodeDataImage(dataUrl), "manifest icon bytes decode to a bitmap")
            assertEquals(1, count(f.transport, "get_webxdc_info"), "bubble + open share one fetch")
            assertEquals(1, count(f.transport, "get_webxdc_blob"), "icon blob fetched once")
            assertTrue(f.transport.requests.any { "get_webxdc_blob" in it && "icon.png" in it })
            f.model.openChat(f.model.chats.first())
            val chatScreen = f.model.screen
            assertTrue(chatScreen is AppModel.Screen.Chat)
            f.model.openWebxdc(42L, "Sketch")
            assertTrue(f.model.screen is AppModel.Screen.Webxdc)
            f.model.closeWebxdc()
            assertEquals(chatScreen, f.model.screen, "close returns to the originating chat screen")
        } finally {
            f.scope.cancel()
        }
    }

    @Test
    fun missingIconFieldUsesCoreDefaultIcon() = runBlocking {
        val f = started(script("""{"name":"NoIconApp"}"""))
        try {
            f.model.loadWebxdcMeta(43L)
            withTimeout(10_000) { while (f.model.webxdcMeta[43L] == null) yield() }
            assertTrue(
                f.transport.requests.any { "get_webxdc_blob" in it && "__webxdc__/default-icon.png" in it },
                "asks core for the built-in default icon",
            )
        } finally {
            f.scope.cancel()
        }
    }

    @Test
    fun failedInfoFetchIsNotCachedForever() = runBlocking {
        val f = started(script("ERROR:archive not downloaded"))
        try {
            f.model.loadWebxdcMeta(44L)
            withTimeout(10_000) { while (count(f.transport, "get_webxdc_info") == 0) yield() }
            delay(200)
            assertNull(f.model.webxdcMeta[44L], "undownloaded archive must not cache an empty entry")

            f.transport.dynamic["get_webxdc_info"] = """{"name":"Late","icon":"icon.png"}"""
            f.model.loadWebxdcMeta(44L)
            withTimeout(10_000) { while (f.model.webxdcMeta[44L] == null) yield() }
            assertEquals("Late", f.model.webxdcMeta[44L]?.name)
        } finally {
            f.scope.cancel()
        }
    }
}
