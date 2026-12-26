package org.velta.kmp

import androidx.compose.ui.ImageComposeScene
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.yield
import org.jetbrains.skia.Bitmap
import org.velta.kmp.core.CorePlatform
import org.velta.kmp.core.RpcTransport
import org.velta.kmp.ui.App
import org.velta.kmp.ui.AppModel
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertFalse

/**
 * The LAN transfer asks the user to compare a 6-digit code, so the code must
 * be on screen. Two codes must give two different pictures; a code that is
 * laid out at 0dp or below the window leaves them identical.
 */
class SecondDeviceConfirmLayoutTest {

    /** Under 600dp VeltaDialog is a full-screen page. */
    @Test
    fun phoneWindowShowsTheCodeToCompare() = assertCodeIsDrawn(width = 400, height = 800)

    /** From 600dp it is a centered card; the window is shorter than the sheet's own content. */
    @Test
    fun wideWindowShowsTheCodeToCompare() = assertCodeIsDrawn(width = 900, height = 500)

    private fun assertCodeIsDrawn(width: Int, height: Int) {
        val shown = renderConfirmation("111 222", width, height)
        assertContentEquals(shown, renderConfirmation("111 222", width, height), "the same code renders the same")
        assertFalse(
            shown.contentEquals(renderConfirmation("888 999", width, height)),
            "the 6-digit code is not visible at ${width}x$height",
        )
    }

    private fun renderConfirmation(sas: String, width: Int, height: Int): ByteArray = runBlocking {
        val transport = ScriptedRpcTransport(
            mapOf(
                "get_system_info" to """{"deltachat_core_version":"v2.66.0"}""",
                "get_all_account_ids" to "[1]",
                "get_selected_account_id" to "1",
                "get_account_info" to """{"id":1,"addr":"a@example.org","isConfigured":true}""",
                "get_all_accounts" to """[{"id":1,"addr":"a@example.org","isConfigured":true}]""",
                "select_account" to "null",
                "start_io_for_all_accounts" to "null",
                "get_chatlist_entries" to "[]",
                // provide_backup omitted on purpose: a live provider never answers until taken.
                "get_backup_qr" to "\"DCDEVICE1:demo\"",
                "stop_ongoing_process" to "null",
            ),
        )
        val platform = object : CorePlatform {
            override fun accountsDir(): String = "/tmp/velta-kmp-second-device-test"
            override fun spawnRpcServer(accountsDir: String): RpcTransport = transport
            override fun lanTransferAvailable(): Boolean = true
            override fun transferLanScanStart(): String = "[]"
            override fun transferLanScanPoll(): String = "[]"
            override fun transferLanScanStop() {}
            override fun transferLanConnect(receiverJson: String, senderName: String): String =
                """{"sas":"$sas","receiverName":"CLI"}"""
        }
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val model = AppModel(platform, scope)
        try {
            model.connect()
            withTimeout(10_000) { while (model.screen != AppModel.Screen.ChatList) yield() }
            model.startSecondDevice()
            withTimeout(10_000) { while (model.secondDeviceQr == null) yield() }
            model.tapLanTransferDevice(AppModel.LanTransferDevice("node1", "CLI", "{}"))
            withTimeout(10_000) { while (model.lanTransferPin == null) yield() }

            val scene = ImageComposeScene(width, height) { App(model) }
            try {
                Bitmap.makeFromImage(scene.render()).readPixels()!!
            } finally {
                scene.close()
            }
        } finally {
            model.cancelSecondDevice()
            scope.cancel()
        }
    }
}
