package org.velta.kmp

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.yield
import org.velta.kmp.core.CorePlatform
import org.velta.kmp.core.RpcTransport
import org.velta.kmp.ui.AppModel
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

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

    @Test
    fun successfulBackupClosesSheetAndStopsScannerEvenIfQrFetchFailed() = runBlocking {
        val gate = CountDownLatch(1)
        val transport = object : ScriptedRpcTransport(
            mapOf(
                "get_system_info" to """{"deltachat_core_version":"v2.66.0"}""",
                "get_all_account_ids" to "[1]",
                "get_selected_account_id" to "1",
                "get_account_info" to """{"id":1,"addr":"a@example.org","isConfigured":true}""",
                "get_all_accounts" to """[{"id":1,"addr":"a@example.org","isConfigured":true}]""",
                "select_account" to "null",
                "start_io_for_all_accounts" to "null",
                "get_chatlist_entries" to "[]",
                "provide_backup" to "null",
                "get_backup_qr" to "ERROR:qr unavailable",
            ),
        ) {
            override fun reshape(method: String, request: kotlinx.serialization.json.JsonObject, scripted: String): String {
                if (method == "provide_backup") gate.await(5, TimeUnit.SECONDS)
                return super.reshape(method, request, scripted)
            }
        }
        val scanStops = AtomicInteger()
        val platform = object : CorePlatform {
            override fun accountsDir(): String = "/tmp/velta-kmp-second-device-qr-err"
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
            withTimeout(10_000) { while (model.screen != AppModel.Screen.ChatList) yield() }

            model.startSecondDevice()
            // QR fetch failed and set secondDeviceError while backup still runs.
            withTimeout(10_000) { while (model.secondDeviceError == null) yield() }
            assertTrue(model.secondDeviceOpen)

            gate.countDown()
            // Backup itself succeeded (e.g. LAN delivered): sheet and scanner must close.
            withTimeout(10_000) { while (model.secondDeviceOpen) yield() }
            withTimeout(10_000) { while (scanStops.get() == 0) yield() }
            assertEquals(null, model.secondDeviceError)
            assertEquals(null, model.secondDeviceQr)
            assertEquals(1, scanStops.get())
        } finally {
            gate.countDown()
            scope.cancel()
        }
    }

    private fun lanScript() = mapOf(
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
        "send_backup" to "null",
    )

    private fun provideCount(transport: ScriptedRpcTransport): Int =
        transport.requests.count { it.contains("\"provide_backup\"") }

    private suspend fun readyModel(transport: ScriptedRpcTransport, platform: CorePlatform, scope: CoroutineScope): AppModel {
        val model = AppModel(platform, scope)
        model.connect()
        withTimeout(10_000) {
            while (model.screen != AppModel.Screen.ChatList) yield()
        }
        model.startSecondDevice()
        assertTrue(model.secondDeviceOpen)
        return model
    }

    @Test
    fun lanConfirmFailureRestartsQrProviderAndKeepsSheetOpen() = runBlocking {
        val transport = ScriptedRpcTransport(lanScript())
        val platform = object : CorePlatform {
            override fun accountsDir(): String = "/tmp/velta-kmp-second-device-test"
            override fun spawnRpcServer(accountsDir: String): RpcTransport = transport
            override fun lanTransferAvailable(): Boolean = true
            override fun transferLanScanStart(): String = "[]"
            override fun transferLanScanPoll(): String = "[]"
            override fun transferLanScanStop() {}
            override fun transferLanConnect(receiverJson: String, senderName: String): String =
                """{"sas":"111 222","receiverName":"CLI"}"""
            override fun transferLanConfirm(): String = """{"error":"rejected on receiving device"}"""
        }
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val model = readyModel(transport, platform, scope)
        try {
            model.tapLanTransferDevice(AppModel.LanTransferDevice("node1", "CLI", "{}"))
            withTimeout(10_000) { while (model.lanTransferPin == null) yield() }
            model.confirmLanTransfer()
            withTimeout(10_000) {
                while (
                    model.secondDeviceError != "rejected on receiving device" ||
                    model.lanTransferBusy ||
                    model.secondDeviceQr == null ||
                    provideCount(transport) < 2
                ) yield()
            }
            assertTrue(model.secondDeviceOpen, "rejected LAN transfer keeps the sheet open")
            assertFalse(model.lanTransferConfirming)
        } finally {
            model.cancelSecondDevice()
            scope.cancel()
        }
    }

    @Test
    fun cancelLanTransferConfirmRestartsQrAndIgnoresLateConfirmResult() = runBlocking {
        val transport = ScriptedRpcTransport(lanScript())
        val entered = CountDownLatch(1)
        val release = CountDownLatch(1)
        val cancelCalls = AtomicInteger()
        val platform = object : CorePlatform {
            override fun accountsDir(): String = "/tmp/velta-kmp-second-device-test"
            override fun spawnRpcServer(accountsDir: String): RpcTransport = transport
            override fun lanTransferAvailable(): Boolean = true
            override fun transferLanScanStart(): String = "[]"
            override fun transferLanScanPoll(): String = "[]"
            override fun transferLanScanStop() {}
            override fun transferLanConnect(receiverJson: String, senderName: String): String =
                """{"sas":"111 222","receiverName":"CLI"}"""
            override fun transferLanConfirm(): String {
                entered.countDown()
                release.await(5, TimeUnit.SECONDS)
                return """{"error":"transfer cancelled"}"""
            }
            override fun transferLanCancel() {
                cancelCalls.incrementAndGet()
                release.countDown()
            }
        }
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val model = readyModel(transport, platform, scope)
        try {
            model.tapLanTransferDevice(AppModel.LanTransferDevice("node1", "CLI", "{}"))
            withTimeout(10_000) { while (model.lanTransferPin == null) yield() }
            model.confirmLanTransfer()
            assertTrue(entered.await(5, TimeUnit.SECONDS), "confirm entered native bridge")
            assertTrue(model.lanTransferConfirming)

            model.cancelLanTransferConfirm()
            assertFalse(model.lanTransferConfirming)
            assertFalse(model.lanTransferBusy)
            withTimeout(10_000) {
                while (provideCount(transport) < 2 || model.secondDeviceQr != "DCDEVICE1:demo") yield()
            }
            delay(200)
            yield()
            assertEquals(null, model.secondDeviceError, "late confirm error must not overwrite restarted sheet")
            assertTrue(model.secondDeviceOpen)
            assertTrue(cancelCalls.get() >= 1, "cancel reached the native bridge")
        } finally {
            release.countDown()
            model.cancelSecondDevice()
            scope.cancel()
        }
    }

    /** Issue #963 review follow-up: while the phone sits on "Waiting for
     *  confirmation…", the CLI holds a live 6-digit prompt. Back gesture and
     *  the sheet's Cancel both go through cancelSecondDevice — the close
     *  path must reach the native bridge exactly like cancelLanTransferConfirm,
     *  or the CLI can approve into a session nobody is completing. */
    @Test
    fun closingTheSheetDuringConfirmCancelsTheNativeSession() = runBlocking {
        val transport = ScriptedRpcTransport(lanScript())
        val entered = CountDownLatch(1)
        val release = CountDownLatch(1)
        val cancelCalls = AtomicInteger()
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
                """{"sas":"111 222","receiverName":"CLI"}"""
            override fun transferLanConfirm(): String {
                entered.countDown()
                release.await(5, TimeUnit.SECONDS)
                return """{"error":"transfer cancelled"}"""
            }
            override fun transferLanCancel() {
                cancelCalls.incrementAndGet()
                release.countDown()
            }
        }
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val model = readyModel(transport, platform, scope)
        try {
            model.tapLanTransferDevice(AppModel.LanTransferDevice("node1", "CLI", "{}"))
            withTimeout(10_000) { while (model.lanTransferPin == null) yield() }
            model.confirmLanTransfer()
            assertTrue(entered.await(5, TimeUnit.SECONDS), "confirm entered native bridge")
            assertTrue(model.lanTransferConfirming)

            model.cancelSecondDevice()
            assertFalse(model.secondDeviceOpen, "sheet closed")
            withTimeout(10_000) { while (cancelCalls.get() < 1) yield() }
            assertTrue(cancelCalls.get() >= 1, "sheet close cancelled the native session")
            assertTrue(scanStops.get() >= 1, "sheet close stopped the scanner")
        } finally {
            release.countDown()
            model.cancelSecondDevice()
            scope.cancel()
        }
    }
}
