// Diagnostics chat "DevTools" switch.
// Desktop: opens/closes the WebView inspector (the `devtools` cargo feature
// is enabled in all builds). Android: flips WebView remote debugging —
// chrome://inspect over USB. The static setWebContentsDebuggingEnabled call
// MUST run on the Android UI thread (off-thread it throws the Java exception
// from issue #12), so Rust posts the flag through org/velta/DevTools.kt,
// which hops to the main looper.
#[tauri::command]
fn set_devtools(_app: tauri::AppHandle, enabled: bool) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        let vm_guard = APP_JAVA_VM.lock().unwrap();
        let vm = vm_guard.as_ref().ok_or("jvm was not handed over yet")?;
        let mut env = vm
            .attach_current_thread()
            .map_err(|e| format!("jvm attach: {e}"))?;
        let class = env
            .find_class("org/velta/DevTools")
            .map_err(|e| format!("DevTools class: {e}"))?;
        env.call_static_method(
            &class,
            "set",
            "(Z)V",
            &[jni::objects::JValue::Bool(enabled as u8)],
        )
        .map_err(|e| format!("DevTools.set: {e}"))?;
        Ok(())
    }
    #[cfg(not(target_os = "android"))]
    {
        let Some(win) = _app.get_webview_window("main") else {
            return Err("main window not found".into());
        };
        if enabled {
            win.open_devtools();
        } else {
            win.close_devtools();
        }
        Ok(())
    }
}
