//! UnifiedPush settings commands and Android JNI glue (#140 / #205).

/// #140/#204: UnifiedPush state for Settings → Push notifications, as the
/// JSON string UnifiedPushBridge.status builds (distributors with app labels,
/// saved distributor, explicit Off, last push / endpoint time in ms,
/// registration ok|failed|none + registrationError). The settings UI reads
/// only this object.
#[cfg(target_os = "android")]
#[tauri::command]
pub fn push_status() -> Result<String, String> {
    crate::with_android_class(
        &crate::APP_UNIFIEDPUSH_CLASS,
        "UnifiedPushBridge",
        |env, context, class_ref| {
            let out = env
                .call_static_method(
                    class_ref,
                    "status",
                    "(Landroid/content/Context;)Ljava/lang/String;",
                    &[(&context).into()],
                )
                .map_err(|e| e.to_string())?;
            let jstr = jni::objects::JString::from(out.l().map_err(|e| e.to_string())?);
            let s = env
                .get_string(&jstr)
                .map_err(|e| e.to_string())?
                .to_string_lossy()
                .into_owned();
            Ok(s)
        },
    )
}

/// #140: use this distributor now (saveDistributor + register).
#[cfg(target_os = "android")]
#[tauri::command]
pub fn push_select(package: String) -> Result<(), String> {
    crate::with_android_class(
        &crate::APP_UNIFIEDPUSH_CLASS,
        "UnifiedPushBridge",
        |env, context, class_ref| {
            let jpkg = env.new_string(&package).map_err(|e| e.to_string())?;
            env.call_static_method(
                class_ref,
                "select",
                "(Landroid/content/Context;Ljava/lang/String;)V",
                &[(&context).into(), (&jpkg).into()],
            )
            .map_err(|e| e.to_string())?;
            Ok(())
        },
    )
}

/// #140: explicit Off (unregister + removeDistributor, persisted so the
/// start-up auto-register does not override it).
#[cfg(target_os = "android")]
#[tauri::command]
pub fn push_off() -> Result<(), String> {
    crate::with_android_class(
        &crate::APP_UNIFIEDPUSH_CLASS,
        "UnifiedPushBridge",
        |env, context, class_ref| {
            env.call_static_method(
                class_ref,
                "off",
                "(Landroid/content/Context;)V",
                &[(&context).into()],
            )
            .map_err(|e| e.to_string())?;
            clear_device_token();
            Ok(())
        },
    )
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
pub fn push_status() -> Result<String, String> {
    Err("push settings are only on Android".into())
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
pub fn push_select(package: String) -> Result<(), String> {
    let _ = package;
    Err("push settings are only on Android".into())
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
pub fn push_off() -> Result<(), String> {
    Err("push settings are only on Android".into())
}

#[cfg(target_os = "android")]
use std::sync::Mutex;
#[cfg(target_os = "android")]
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
#[cfg(target_os = "android")]
use tauri::Emitter;

#[cfg(target_os = "android")]
pub(crate) static PENDING_PUSH_TOKEN: Mutex<Option<String>> = Mutex::new(None);
#[cfg(target_os = "android")]
pub(crate) static PERSISTED_PUSH_CLEAR_PENDING: AtomicBool = AtomicBool::new(false);
#[cfg(target_os = "android")]
pub(crate) static PUSH_ENDPOINT_SET: AtomicBool = AtomicBool::new(false);
#[cfg(target_os = "android")]
pub(crate) static LAST_PUSH_SECS: AtomicU64 = AtomicU64::new(0);

/// Restore process-local push health from the Android prefs written by
/// UnifiedPushBridge. The endpoint itself never enters the settings payload.
#[cfg(target_os = "android")]
pub(crate) fn restore_persisted_state() {
    let restored = crate::with_android_class(
        &crate::APP_UNIFIEDPUSH_CLASS,
        "UnifiedPushBridge",
        |env, context, class_ref| {
            let out = env
                .call_static_method(
                    class_ref,
                    "restoreState",
                    "(Landroid/content/Context;)Ljava/lang/String;",
                    &[(&context).into()],
                )
                .map_err(|e| e.to_string())?;
            let jstr = jni::objects::JString::from(out.l().map_err(|e| e.to_string())?);
            let s = env
                .get_string(&jstr)
                .map_err(|e| e.to_string())?
                .to_string_lossy()
                .into_owned();
            serde_json::from_str::<serde_json::Value>(&s).map_err(|e| e.to_string())
        },
    );
    let Ok(state) = restored else {
        crate::log("push state restore failed");
        return;
    };
    let active = state["active"].as_bool().unwrap_or(false);
    let token = state["token"].as_str().unwrap_or("").to_string();
    let last_push_secs = state["lastPushMs"]
        .as_u64()
        .unwrap_or(0)
        .saturating_div(1000);
    PUSH_ENDPOINT_SET.store(active, Ordering::SeqCst);
    PERSISTED_PUSH_CLEAR_PENDING.store(
        state["clearRequested"].as_bool().unwrap_or(false),
        Ordering::SeqCst,
    );
    LAST_PUSH_SECS.store(last_push_secs, Ordering::SeqCst);
    *PENDING_PUSH_TOKEN.lock().unwrap() = (active && !token.is_empty()).then_some(token);
    crate::log(&format!(
        "push state restored (endpoint={active}, last_push={last_push_secs})"
    ));
}

#[cfg(target_os = "android")]
pub(crate) fn clear_device_token() {
    PERSISTED_PUSH_CLEAR_PENDING.store(true, Ordering::SeqCst);
    PUSH_ENDPOINT_SET.store(false, Ordering::SeqCst);
    LAST_PUSH_SECS.store(0, Ordering::SeqCst);
    *PENDING_PUSH_TOKEN.lock().unwrap() = None;
    let Some(accounts) = crate::ANDROID_ACCOUNTS.lock().unwrap().clone() else {
        crate::log(
            "push token cleared from prefs; core is not running, relay deletion is deferred",
        );
        return;
    };
    tauri::async_runtime::spawn(async move {
        match accounts.read().await.clear_push_device_token().await {
            Ok(true) => crate::log("push device token cleared; relay deletion requested"),
            Ok(false) => crate::log("push device token already clear"),
            Err(err) => crate::log(&format!("push device token clear failed: {err:#}")),
        }
    });
}

#[cfg(target_os = "android")]
#[no_mangle]
pub extern "system" fn Java_org_velta_VeltaCore_setPushState(
    _env: jni::JNIEnv,
    _this: jni::objects::JObject,
    registered: jni::sys::jboolean,
    fresh_since_ms: jni::sys::jlong,
) {
    PUSH_ENDPOINT_SET.store(registered != 0, Ordering::SeqCst);
    LAST_PUSH_SECS.store((fresh_since_ms.max(0) as u64) / 1_000, Ordering::SeqCst);
}

// onNewEndpoint: the serialized "webpush:<endpoint>|<pubkey>|<auth>" token.
// Applied to the accounts manager immediately when the core is ready — the
// core then registers it with the relay automatically (IMAP METADATA
// /private/devicetoken, core push.rs + imap.rs register_token) — otherwise
// parked in PENDING_PUSH_TOKEN and applied at the end of init_android_core.
#[cfg(target_os = "android")]
#[no_mangle]
pub extern "system" fn Java_org_velta_UnifiedPushService_pushEndpointReceived(
    mut env: jni::JNIEnv,
    _class: jni::objects::JClass,
    token: jni::objects::JString,
) {
    let Ok(jtoken) = env.get_string(&token) else {
        return;
    };
    let token: String = jtoken.to_string_lossy().into_owned();
    PERSISTED_PUSH_CLEAR_PENDING.store(false, Ordering::SeqCst);
    PUSH_ENDPOINT_SET.store(true, Ordering::SeqCst);
    // Log the scheme only — the endpoint URL is a capability URL.
    crate::log(&format!(
        "push endpoint received ({})",
        token.split(':').next().unwrap_or("?")
    ));
    let accounts = crate::ANDROID_ACCOUNTS.lock().unwrap().clone();
    match accounts {
        Some(accounts) => {
            if let Err(e) = accounts.blocking_read().set_push_device_token(&token) {
                crate::log(&format!("push endpoint apply failed: {e}"));
            } else {
                crate::log("push endpoint applied to the accounts manager");
                crate::log("boot: push registered");
                if let Some(app) = crate::APP_HANDLE.lock().unwrap().clone() {
                    let _ = app.emit("velta-push", serde_json::json!({"stage": "endpoint"}));
                }
            }
        }
        None => {
            *PENDING_PUSH_TOKEN.lock().unwrap() = Some(token);
            crate::log("push endpoint parked until the core is ready");
        }
    }
}

// Push wake-up blocks PushFetchJob's worker thread (the job slot plus a
// partial wake lock cover the whole call). UnifiedPush ignores
// use_bg_connection (background_fetch_once(true)); 1.5 s grace lets the
// poller post before the job releases the lock and re-syncs CoreService.
#[cfg(target_os = "android")]
#[no_mangle]
pub extern "system" fn Java_org_velta_PushFetchJob_pushFetchBlocking(
    _env: jni::JNIEnv,
    _this: jni::objects::JObject,
    max_secs: jni::sys::jint,
) -> jni::sys::jboolean {
    let max = std::time::Duration::from_secs(max_secs.clamp(1, 55) as u64);
    tauri::async_runtime::block_on(async move {
        match tokio::time::timeout(max, crate::background_fetch_once(true)).await {
            Ok(Ok(())) => {
                tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
                true
            }
            _ => false,
        }
    }) as jni::sys::jboolean
}

// PushFetchJob.onStopJob: the system took the slot back early — interrupt
// the fetch so the core does not keep working in a process about to freeze.
#[cfg(target_os = "android")]
#[no_mangle]
pub extern "system" fn Java_org_velta_PushFetchJob_stopFetch(
    _env: jni::JNIEnv,
    _this: jni::objects::JObject,
) {
    let accounts = crate::ANDROID_ACCOUNTS.lock().unwrap().clone();
    if let Some(accounts) = accounts {
        tauri::async_runtime::spawn(async move {
            accounts.read().await.stop_background_fetch();
            crate::log("push fetch: stopped early by the system");
        });
    }
}

#[cfg(target_os = "android")]
#[no_mangle]
pub extern "system" fn Java_org_velta_UnifiedPushService_pushRegistrationFailed(
    _env: jni::JNIEnv,
    _class: jni::objects::JClass,
) {
    PUSH_ENDPOINT_SET.store(false, Ordering::SeqCst);
    *PENDING_PUSH_TOKEN.lock().unwrap() = None;
}

// onUnregistered (distributor removed, user picked Off): the reconnect
// nudge is needed again.
#[cfg(target_os = "android")]
#[no_mangle]
pub extern "system" fn Java_org_velta_UnifiedPushService_pushUnregistered(
    _env: jni::JNIEnv,
    _class: jni::objects::JClass,
) {
    clear_device_token();
}
