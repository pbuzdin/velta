package org.velta.kmp

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.yield
import org.velta.kmp.core.CorePlatform
import org.velta.kmp.core.RpcTransport
import org.velta.kmp.ui.AppModel
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.Test
import kotlin.test.assertEquals

/** Second-device sheet: the LAN receiver scanner is a bound UDP socket, so it stops whenever the sheet closes. */
class SecondDeviceLanScanTest {

    @Test
    fun qrPathTransferClosingTheSheetStopsTheLanScan() = runBlocking {
        val transport = ScriptedRpcTransport(
            mapOf(
                "get_system_info" to """{"deltachat_core_version":"v2.66.0"}""",
                "get_all_account_ids" to "[1]",
                "get_selected_account_id" to "1",
                "get_account_info" to """{"id":1,"addr":"a@example.org","isConfigured":true}""",
                "get_all_accounts" to
                    """[{"id":1,"addr":"a@example.org","isConfigured":true}]""",
                "select_account" to "null",
                "start_io_for_all_accounts" to "null",
                "get_chatlist_entries" to "[]",
                "provide_backup" to "null",
                "get_backup_qr" to "\"DCDEVICE1:demo\"",
            ),
        )
        val scanStops = AtomicInteger()
        val platform = object : CorePlatform {
            override fun accountsDir(): String = "/tmp/velta-kmp-second-device-test"
            override fun spawnRpcServer(accountsDir: String): RpcTransport = transport
            override fun lanTransferAvailable(): Boolean = true
            override fun transferLanScanStart(): String = "[]"
            override fun transferLanScanPoll(): String = "[]"
            override fun transferLanScanStop() {
                scanStops.incrementAndGet()
            }
            override fun transferLanConnect(receiverJson: String, senderName: String): String =
                """{"error":"not used in this test"}"""
            override fun transferLanConfirm(): String = """{"error":"not used in this test"}"""
        }
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val model = AppModel(platform, scope)
        try {
            model.connect()
            withTimeout(10_000) {
                while (model.screen != AppModel.Screen.ChatList) yield()
            }

            model.startSecondDevice()
            // The QR path finishes and closes the sheet by itself.
            withTimeout(10_000) {
                while (model.secondDeviceOpen) yield()
            }
            // The scanner stops on the IO dispatcher.
            withTimeout(10_000) {
                while (scanStops.get() == 0) yield()
            }
            assertEquals(1, scanStops.get(), "one sheet, one scanner stop")
        } finally {
            scope.cancel()
        }
    }
}
