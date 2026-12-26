package org.velta.kmp

import androidx.compose.runtime.snapshots.Snapshot
import androidx.compose.ui.InternalComposeUiApi
import androidx.compose.ui.graphics.Canvas
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.platform.PlatformContext
import androidx.compose.ui.scene.CanvasLayersComposeScene
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsNode
import androidx.compose.ui.semantics.SemanticsOwner
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getAllSemanticsNodes
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.unit.IntSize
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import org.velta.kmp.core.CorePlatform
import org.velta.kmp.core.RpcTransport
import org.velta.kmp.ui.App
import org.velta.kmp.ui.AppModel
import kotlin.test.Test
import kotlin.test.assertEquals

/** The app-lock PIN dialog opens from a row of the scrolling profiles list; its fields must be on screen in every mode. */
@OptIn(InternalComposeUiApi::class)
class PinDialogLayoutTest {

    @Test
    fun savePinShowsBothFields() = assertPinFieldsVisible("Save PIN", pinOn = false, fields = 2)

    @Test
    fun changePinShowsAllThreeFields() = assertPinFieldsVisible("Change PIN", pinOn = true, fields = 3)

    @Test
    fun removePinShowsTheCurrentPinField() = assertPinFieldsVisible("Remove PIN", pinOn = true, fields = 1)

    private fun assertPinFieldsVisible(button: String, pinOn: Boolean, fields: Int) {
        // Under 600dp VeltaDialog is a full-screen page, from 600dp a centered card.
        for (window in listOf(IntSize(400, 800), IntSize(900, 500))) {
            val bounds = openPinDialog(button, pinOn, window)
            assertEquals(fields, bounds.size, "$button at $window: PIN fields in the dialog")
            for ((visible, laidOut) in bounds) {
                assertEquals(laidOut, visible, "$button at $window: visible size of a PIN field")
            }
        }
    }

    /** Clicks [button] in the profiles list; returns the visible and the laid-out size of each PIN field. */
    private fun openPinDialog(button: String, pinOn: Boolean, window: IntSize): List<Pair<IntSize, IntSize>> {
        val platform = object : CorePlatform {
            override fun accountsDir(): String = "/tmp/velta-kmp-pin-dialog-test"
            override fun spawnRpcServer(accountsDir: String): RpcTransport = ScriptedRpcTransport(emptyMap())
            override fun appPinSupported(): Boolean = true
            override fun pinLockOn(): Boolean = pinOn
        }
        val owners = mutableListOf<SemanticsOwner>()
        val context = object : PlatformContext by PlatformContext.Empty {
            override val semanticsOwnerListener = object : PlatformContext.SemanticsOwnerListener {
                override fun onSemanticsOwnerAppended(semanticsOwner: SemanticsOwner) { owners += semanticsOwner }
                override fun onSemanticsOwnerRemoved(semanticsOwner: SemanticsOwner) { owners -= semanticsOwner }
                override fun onSemanticsChange(semanticsOwner: SemanticsOwner) {}
                override fun onLayoutChange(semanticsOwner: SemanticsOwner, semanticsNodeId: Int) {}
            }
        }
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val scene = CanvasLayersComposeScene(size = window, platformContext = context)
        val canvas = Canvas(ImageBitmap(window.width, window.height))
        fun nodes(): List<SemanticsNode> {
            Snapshot.sendApplyNotifications()
            scene.render(canvas, 0L)
            return owners.flatMap { it.getAllSemanticsNodes(mergingEnabled = true) }
        }
        try {
            val model = AppModel(platform, scope)
            model.screen = AppModel.Screen.Accounts
            scene.setContent { App(model) }
            nodes().single { node -> node.config.getOrNull(SemanticsProperties.Text)?.any { it.text == button } == true }
                .config[SemanticsActions.OnClick].action!!.invoke()
            return nodes().filter { SemanticsProperties.Password in it.config }.map { node ->
                val visible = node.boundsInRoot
                IntSize(visible.width.toInt(), visible.height.toInt()) to node.size
            }
        } finally {
            scene.close()
            scope.cancel()
        }
    }
}
