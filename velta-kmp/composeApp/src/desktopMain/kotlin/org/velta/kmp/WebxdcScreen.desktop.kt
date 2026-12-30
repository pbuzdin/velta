package org.velta.kmp.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment

/** Desktop is the web app — webxdc apps run there natively. */
@Composable
actual fun WebxdcScreen(model: AppModel, screen: AppModel.Screen.Webxdc) {
    PlatformBackHandler { model.closeWebxdc() }
    WebxdcScaffold(model, screen) { contentModifier ->
        Column(
            modifier = contentModifier,
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.Center,
        ) {
            Text("webxdc apps run in the web app")
        }
    }
}
