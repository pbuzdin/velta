import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Android background work (velta-android-bg-audit): pins the Kotlin and Rust
// sources, comment-stripped. There is no Android runtime in these tests;
// on-device checks are listed in the commit messages.
const kt = new URL("../velta-app/src-tauri/gen/android/app/src/main/java/org/velta/", import.meta.url);
const strip = src => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"])\/\/.*$/gm, "$1");
const read = (name) => strip(readFileSync(new URL(name, kt), "utf8"));

test("CoreService holds no wake lock", () => {
  const s = read("CoreService.kt");
  assert.doesNotMatch(s, /WakeLock|PARTIAL_WAKE_LOCK|newWakeLock|\.acquire\(/);
});

const rs = (name) => strip(readFileSync(new URL(`../velta-app/src-tauri/src/${name}`, import.meta.url), "utf8"));

test("background reconnect nudge: ~10 min, skipped while push delivers", () => {
  const lib = rs("lib.rs");
  const ev = rs("bg_events.rs");
  const m = ev.match(/BG_KICK_INTERVAL_SECS: u64 = (\d+)/);
  assert.ok(m && Number(m[1]) >= 300 && Number(m[1]) <= 900, "interval 5-15 min");
  const kicker = lib.slice(lib.indexOf("fn start_bg_fetch_kicker"), lib.indexOf("static BG_RPC_COUNTER"));
  assert.match(kicker, /BG_KICK_INTERVAL_SECS/);
  assert.match(kicker, /bg_kick_due_now\(\)/);
  assert.doesNotMatch(kicker, /from_secs\(90\)/);
  assert.match(rs("push.rs"), /PUSH_ENDPOINT_SET\.store\(true/);
  assert.match(rs("push.rs"), /Java_org_velta_VeltaCore_setPushState/);
  assert.match(read("VeltaCore.kt"), /syncPushState\(context\)/);
  assert.match(rs("push.rs"), /Java_org_velta_UnifiedPushService_pushUnregistered/);
  assert.match(read("UnifiedPushService.kt"), /pushUnregistered\(\)/);
});

test("healthy push suppresses persistent service and periodic fallback", () => {
  const policy = read("BackgroundPolicy.kt");
  assert.match(policy, /backgroundConnection && !pushHealthy\(/);
  assert.match(policy, /registrationFailed/);
  assert.match(policy, /lastEndpoint <= 0/);
  assert.match(policy, /PUSH_FRESH_MS/);

  const bridge = read("UnifiedPushBridge.kt");
  assert.match(bridge, /fun healthy\(context: Context/);
  assert.match(bridge, /fun fallbackEnabled\(context: Context/);
  assert.match(bridge, /KEY_LAST_PUSH/);
  assert.match(bridge, /KEY_REG_FAILED/);

  const service = read("CoreService.kt");
  const sync = service.slice(service.indexOf("fun sync("), service.indexOf("const val TRANSFER_CHANNEL_ID"));
  assert.match(sync, /BackgroundFetchJob\.sync\(context\)/);
  assert.match(sync, /UnifiedPushBridge\.fallbackEnabled\(context\)/);
  assert.match(sync, /stopService/);

  const job = read("BackgroundFetchJob.kt");
  assert.match(job, /UnifiedPushBridge\.fallbackEnabled\(this\)/);
  assert.match(job, /UnifiedPushBridge\.healthy\(context\)/);
  assert.match(job, /setPeriodic\(PERIODIC_MS\)/);
  assert.match(job, /setMinimumLatency\(/);
  assert.match(read("MainActivity.kt"), /CoreService\.sync\(this\)/);
});

test("explicit UnifiedPush wakes do not depend on periodic fallback preference", () => {
  const lib = rs("lib.rs");
  const fetch = lib.slice(lib.indexOf("async fn background_fetch_once"), lib.indexOf("fn Java_org_velta_BackgroundFetchJob_fetchBlocking"));
  assert.match(fetch, /!notify_prefs_snapshot\(\)\.use_bg_connection && !allow_without_background_connection/);
  const headless = lib.slice(lib.indexOf("fn Java_org_velta_VeltaCore_startHeadless"), lib.indexOf("fn Java_org_velta_VeltaCore_isRunning"));
  assert.match(headless, /allow_without_background_connection == 0/);
  assert.match(rs("push.rs"), /pushFetchBlocking[\s\S]*background_fetch_once\(true\)/);
  assert.match(lib, /background_fetch_once\(false\)/);
  assert.match(lib, /fn bg_kick_due_now\(\)[\s\S]*!notify_prefs_snapshot\(\)\.use_bg_connection/);
  assert.match(read("BackgroundFetchJob.kt"), /BgPrefs\.backgroundConnectionEnabled\(context\)/);
  assert.match(read("ScheduledAlarm.kt"), /ACTION_TIME_CHANGED[\s\S]*CoreService\.sync\(context\)/);
  assert.match(read("VeltaCore.kt"), /allowWithoutBackgroundConnection: Boolean = false/);
});

test("push endpoint and health survive process restarts from Android prefs", () => {
  const bridge = read("UnifiedPushBridge.kt");
  const service = read("UnifiedPushService.kt");
  const rust = rs("push.rs");
  assert.match(bridge, /KEY_DEVICE_TOKEN/);
  assert.match(bridge, /restoreState\(/);
  const endpoint = service.slice(service.indexOf("override fun onNewEndpoint"), service.indexOf("override fun onMessage"));
  assert.match(endpoint, /KEY_DEVICE_TOKEN/);
  assert.match(rust, /restore_persisted_state/);
  assert.match(rust, /PUSH_ENDPOINT_SET\.store/);
  assert.match(rust, /LAST_PUSH_SECS\.store/);
  assert.match(rs("lib.rs"), /restore_persisted_state\(\)/);
});

test("push wake stamps after fetch, drops protection before service sync, and keys health off lastPush", () => {
  const policy = read("BackgroundPolicy.kt");
  assert.match(policy, /now - lastPush/);
  assert.doesNotMatch(policy, /maxOf\(lastEndpoint, lastPush\)/);

  const bridge = read("UnifiedPushBridge.kt");
  const fresh = bridge.slice(bridge.indexOf("fun pushFreshSince("), bridge.indexOf("fun healthyUntil("));
  assert.match(fresh, /getLong\(KEY_LAST_PUSH, 0L\)/);
  assert.doesNotMatch(fresh, /KEY_LAST_ENDPOINT/);

  const end = bridge.slice(bridge.indexOf("fun endWake("), bridge.indexOf("fun restoreState("));
  const stamp = end.indexOf("putLong(KEY_LAST_PUSH");
  const commit = end.indexOf(".commit()");
  const decrement = end.indexOf("wakesInFlight - 1");
  const release = end.indexOf("wakeLock?.release()");
  const sync = end.indexOf("CoreService.sync(context)");
  assert.ok(end.indexOf("if (fetched)") > -1 && end.indexOf("if (fetched)") < stamp, "stamp gated on fetched");
  assert.ok(stamp > -1 && commit > stamp, "synchronous commit after stamp");
  assert.ok(decrement > commit && release > decrement && sync > release, "decrement and release before service sync");
  assert.doesNotMatch(bridge, /AtomicInteger/);

  const service = read("UnifiedPushService.kt");
  const onMessage = service.slice(service.indexOf("override fun onMessage"), service.indexOf("override fun onRegistrationFailed"));
  assert.doesNotMatch(onMessage, /KEY_LAST_PUSH/, "no pre-fetch stamp on receipt");
  // onMessage only hands the push to the job: no thread, no wake of its own.
  assert.match(onMessage, /PushFetchJob\.schedule\(applicationContext\)/);
  assert.doesNotMatch(onMessage, /Thread\(|beginWake|pushFetchBlocking/);
  assert.doesNotMatch(service, /external fun pushFetchBlocking/);

  const job = read("PushFetchJob.kt");
  const begin = job.indexOf("UnifiedPushBridge.beginWake(appCtx)");
  const tryIdx = job.indexOf("try {", job.indexOf("var began = false"));
  assert.ok(begin > -1 && tryIdx > -1 && tryIdx < begin, "beginWake inside the worker try");
  assert.ok(begin < job.indexOf("CoreService.sync(appCtx)"), "wake in flight before CoreService.sync");
  const fin = job.indexOf("} finally {");
  const endWake = job.indexOf("UnifiedPushBridge.endWake(appCtx, anyDone)");
  assert.ok(fin > -1 && endWake > fin, "endWake in finally so the wake never leaks");
  assert.match(job, /anyDone = anyDone \|\| done/);
  assert.match(job, /"velta-push-wake"/);
  assert.match(job, /const val JOB_ID = 0x564E/);
  assert.doesNotMatch(read("BackgroundFetchJob.kt"), /0x564E/);
  // Bursts coalesce via PushJobGate; no service-shared stopped flag reset per run.
  assert.match(job, /gate\.requestPush \{/);
  assert.match(job, /MAX_PASSES = 3/);
  assert.doesNotMatch(job, /stopped\.set\(false\)|private val stopped = AtomicBoolean/);
  // Expedited on API 31+, plain fallback.
  assert.match(job, /SDK_INT >= 31[\s\S]*setExpedited\(true\)[\s\S]*catch \(t: RuntimeException\)[\s\S]*setOverrideDeadline\(0\)/);
  // Completion runs jobFinished inside the gate lock shared with stop/schedule;
  // grace runs once in finally via event-driven waitPollDrain, not per-pass sleep.
  const tail = job.slice(fin, job.indexOf("override fun onStopJob"));
  assert.match(tail, /gate\.complete\(run\) \{ reschedule ->/);
  assert.match(tail, /jobFinished\(params, reschedule\)/);
  assert.match(tail, /waitPollDrain\(lastPollSeq, PUSH_NOTIFY_GRACE_MS\.toInt\(\)\)/);
  assert.ok(tail.indexOf("waitPollDrain(") < tail.indexOf("UnifiedPushBridge.endWake(appCtx, anyDone)"), "grace runs before endWake while wake lock held");
  const stop = job.slice(job.indexOf("override fun onStopJob"));
  assert.match(stop, /gate\.stopCurrent\(\)/);
  assert.match(stop, /stopFetch\(\)/);
  assert.match(stop, /interrupt\(\)/);
  assert.match(stop, /return true/);

  const manifest = readFileSync(new URL("../../../AndroidManifest.xml", kt), "utf8");
  assert.match(manifest, /android:name="\.PushFetchJob"\s*android:exported="false"\s*android:permission="android\.permission\.BIND_JOB_SERVICE"/);
  assert.match(bridge, /context\.applicationContext\.getSystemService\(Context\.POWER_SERVICE\)/);

  const rust = rs("push.rs");
  const fetchFn = rust.slice(rust.indexOf("fn Java_org_velta_PushFetchJob_pushFetchBlocking"), rust.indexOf("fn Java_org_velta_PushFetchJob_pollDrainSeq"));
  assert.ok(fetchFn.length > 0, "push fetch JNI lives on PushFetchJob");
  assert.match(fetchFn, /tokio::time::timeout\(max, crate::background_fetch_once\(true\)\)/);
  assert.doesNotMatch(fetchFn, /time::sleep/, "pushFetchBlocking has no fixed sleep per pass");
  assert.match(rust, /fn Java_org_velta_PushFetchJob_waitPollDrain/);
  assert.match(rs("lib.rs"), /PollBatchDrainGuard/);
  assert.match(rust, /fn Java_org_velta_PushFetchJob_stopFetch[\s\S]*stop_background_fetch\(\)/);
  assert.doesNotMatch(rust, /Java_org_velta_UnifiedPushService_pushFetchBlocking/);
  assert.doesNotMatch(rust, /push_wakeup_impl|Java_org_velta_UnifiedPushService_pushWakeup/);
});

test("push off and unregister clear the core token and relay metadata", () => {
  const bridge = read("UnifiedPushBridge.kt");
  const off = bridge.slice(bridge.indexOf("fun off("));
  assert.match(off, /remove\(KEY_DEVICE_TOKEN\)/);
  const service = read("UnifiedPushService.kt");
  const unregistered = service.slice(service.indexOf("override fun onUnregistered"), service.indexOf("companion object"));
  assert.match(unregistered, /clearPersistedEndpoint\(/);
  assert.match(unregistered, /pushUnregistered\(\)/);
  const rust = rs("push.rs");
  assert.match(rust, /clear_push_device_token/);
  assert.match(rs("lib.rs"), /clear_push_device_token/);
  const core = strip(readFileSync(new URL("../core/src/push.rs", import.meta.url), "utf8"));
  assert.match(core, /clear_device_token/);
  const imap = strip(readFileSync(new URL("../core/src/imap.rs", import.meta.url), "utf8"));
  assert.match(imap, /\/private\/devicetoken NIL/);
  assert.doesNotMatch(imap, /encrypt_device_token\(""\)/);
});

test("KMP unregister uses the explicit clear RPC, never an empty token", () => {
  const root = new URL("../velta-kmp/composeApp/src/", import.meta.url);
  const model = strip(readFileSync(new URL("commonMain/kotlin/org/velta/kmp/ui/AppModel.kt", root), "utf8"));
  const core = strip(readFileSync(new URL("commonMain/kotlin/org/velta/kmp/core/VeltaCore.kt", root), "utf8"));
  assert.match(model, /onPushUnregistered[\s\S]{0,400}clearPushDeviceToken/);
  assert.match(core, /clear_push_device_token/);
  assert.doesNotMatch(model, /onPushUnregistered[\s\S]{0,400}setPushDeviceToken\(\s*""/);
});

test("no call to the non-existent maybe_network_lost JSON-RPC method", () => {
  assert.doesNotMatch(rs("lib.rs"), /spawn_core_rpc\("maybe_network_lost"/);
});

test("cold start: VeltaApp loads the library; every entry point starts the core", () => {
  const manifest = readFileSync(new URL("../../../AndroidManifest.xml", kt), "utf8");
  assert.match(manifest, /<application[^>]*android:name="\.VeltaApp"/);
  assert.match(read("VeltaApp.kt"), /VeltaCore\.load\(this\)/);
  const core = read("VeltaCore.kt");
  assert.match(core, /System\.loadLibrary\("velta_app"\)/);
  assert.match(core, /external fun startHeadless\([\s\S]*allowWithoutBackgroundConnection: Boolean/);
  assert.match(read("CoreService.kt"), /VeltaCore\.ensureStarted\(this\)/);
  const push = read("UnifiedPushService.kt");
  const onMessage = push.slice(push.indexOf("override fun onMessage"), push.indexOf("override fun onRegistrationFailed"));
  assert.match(onMessage, /PushFetchJob\.schedule\(applicationContext\)/, "push fetch runs in the job");
  const job = read("PushFetchJob.kt");
  const wakeIdx = job.indexOf("pushFetchBlocking(PUSH_FETCH_MAX_SECS)");
  assert.ok(wakeIdx > 0, "push fetch runs");
  assert.ok(job.indexOf("VeltaCore.ensureStarted") > 0 && job.indexOf("VeltaCore.ensureStarted") < wakeIdx, "core before wake-up");
  assert.match(read("BackgroundFetchJob.kt"), /VeltaCore\.ensureStarted\(this\)/);
  const alarm = read("ScheduledAlarm.kt");
  const recv = alarm.slice(alarm.indexOf("class ScheduledAlarmReceiver"));
  assert.ok(recv.indexOf("VeltaCore.ensureStarted") < recv.lastIndexOf("scheduledRunBlocking("), "core before the send");
  assert.match(recv, /allowWithoutBackgroundConnection = true/);
  assert.match(recv, /ACTION_BOOT_COMPLETED[\s\S]*CoreService\.start/);
});

test("cold start: one core, shared with Tauri setup; no AppHandle needed", () => {
  const lib = rs("lib.rs");
  assert.match(lib, /static ANDROID_CORE: std::sync::OnceLock<RpcState>/);
  assert.match(lib, /fn Java_org_velta_VeltaCore_startHeadless/);
  const setup = lib.slice(lib.indexOf(".setup(|app|"), lib.indexOf('#[cfg(not(target_os = "android"))]', lib.indexOf("let reused = android_core()")));
  assert.match(setup, /ensure_android_core\(accounts\)/);
  assert.match(setup, /app\.manage\(state\.clone\(\)\)/);
  assert.doesNotMatch(setup, /Runtime::new\(\)/, "setup no longer builds its own core runtime");
  const init = lib.slice(lib.indexOf("async fn init_android_core("), lib.indexOf("static LAST_MAYBE_NETWORK_MS"));
  assert.doesNotMatch(init, /AppHandle|app_handle/);
  assert.equal((lib.match(/Accounts::new\(/g) || []).length, 1, "one place creates Accounts");
  // A headless core starts IO itself; with the page in the process the page does.
  assert.match(lib, /if !ACTIVITY_LAUNCHED\.load[\s\S]{0,1000}start_io\(\)/);
  assert.match(rs("scheduled.rs"), /android_core_tx\(/);
});

test("the service notification never claims to sync without a core", () => {
  const s = read("CoreService.kt");
  assert.match(s, /buildNotification\(starting\)/);
  assert.match(s, /R\.string\.bg_not_syncing/);
  assert.match(s, /VeltaCore\.running\(\)/);
  for (const loc of ["values", "values-fr", "values-ru"]) {
    const x = readFileSync(new URL(`../../../res/${loc}/bg_strings.xml`, kt), "utf8");
    for (const k of ["bg_channel_name", "bg_syncing", "bg_not_syncing"]) assert.match(x, new RegExp(`name="${k}"`), `${loc} ${k}`);
  }
});

test("'Use background connection' off stops CoreService; on starts it", () => {
  const lib = rs("lib.rs");
  const fn = lib.slice(lib.indexOf("fn set_notify_prefs"), lib.indexOf("fn android_core_service"));
  assert.match(fn, /was_bg != prefs\.use_bg_connection/);
  assert.match(fn, /android_core_service\(\)/);
  assert.match(lib, /call_static_method\(class_ref, "sync"/);
  assert.match(lib, /\("CoreService", &APP_CORE_SERVICE_CLASS\)/);
  const s = read("CoreService.kt");
  assert.match(s, /@JvmStatic\s+fun sync\(context: Context\)[\s\S]*stopService/);
  const cmd = s.slice(s.indexOf("override fun onStartCommand"), s.indexOf("private fun startForegroundCompat"));
  assert.ok(cmd.indexOf("fallbackEnabled") < cmd.indexOf("ensureStarted"), "checked before starting the core");
  assert.match(cmd, /stopSelf\(\)[\s\S]*START_NOT_STICKY/);
  assert.match(read("MainActivity.kt"), /CoreService\.sync\(this\)/);
});

test("background job finishes when the fetch is done and honours onStopJob", () => {
  const s = read("BackgroundFetchJob.kt");
  assert.doesNotMatch(s, /postDelayed|FETCH_GRACE_MS/, "no fixed 28 s hold");
  assert.match(s, /fetchBlocking\(FETCH_MAX_SECS\)[\s\S]*jobFinished\(params, false\)/);
  const stop = s.slice(s.indexOf("override fun onStopJob"), s.indexOf("companion object"));
  assert.match(stop, /stopFetch\(\)/);
  assert.match(stop, /return true/);
  const lib = rs("lib.rs");
  assert.match(lib, /fn Java_org_velta_BackgroundFetchJob_fetchBlocking/);
  assert.match(lib, /fn Java_org_velta_BackgroundFetchJob_stopFetch[\s\S]{0,600}stop_background_fetch\(\)/);
});

test("SOCKS5 / WS proxies are applied before IO, with WS health checks", () => {
  const lib = rs("lib.rs");
  const init = lib.slice(lib.indexOf("fn ensure_android_core"), lib.indexOf("async fn android_core_tx"));
  const boot = init.indexOf("proxy::boot(");
  const ws = init.indexOf("ws_transport::boot_now(");
  const reapply = init.indexOf("proxy::reapply_proxy().await");
  const publish = init.indexOf("*tx_holder.lock().unwrap() = Some(tx)");
  const io = init.indexOf("start_io().await");
  assert.ok(ws > 0 && boot > ws && reapply > boot && publish > reapply && io > publish, "ws listener, proxy keeper, then tx, then IO");
  const proxy = rs("proxy.rs");
  assert.match(proxy, /fn start_applier[\s\S]*Duration::from_secs\(60\)[\s\S]*apply_proxy\(\)\.await/);
  const wst = rs("ws_transport.rs");
  assert.match(wst, /fn start_keeper[\s\S]*health\(&app\)\.await/);
  assert.match(wst, /async fn health[\s\S]*TcpStream::connect\(addr\)[\s\S]*start_active/);
});

const { dontKillMyAppUrl, makerLabel, shouldAskBattery, rememberBatteryAnswer, BATTERY_DISMISSED_KEY } =
  await import("../app/js/battery-prompt.js");

test("battery prompt: asked once, the answer is remembered", () => {
  const m = new Map();
  const storage = { getItem: k => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)) };
  assert.equal(shouldAskBattery({ exempt: true, storage }), false, "already exempt");
  assert.equal(shouldAskBattery({ exempt: false, storage }), true, "first time");
  rememberBatteryAnswer(storage);
  assert.equal(m.get(BATTERY_DISMISSED_KEY), "1");
  assert.equal(shouldAskBattery({ exempt: false, storage }), false, "never again after an answer");
  const app = readFileSync(new URL("../app/js/app.js", import.meta.url), "utf8");
  const fn = app.slice(app.indexOf("async function askBatteryExemption"), app.indexOf("function batteryPromptModal"));
  assert.match(fn, /shouldAskBattery\(/);
  assert.ok(fn.indexOf("rememberBatteryAnswer") < fn.indexOf("if (!ok) return"), "dismissal remembered too");
});

test("battery prompt: dontkillmyapp.com page for the phone's maker", () => {
  assert.equal(dontKillMyAppUrl("Xiaomi"), "https://dontkillmyapp.com/xiaomi");
  assert.equal(dontKillMyAppUrl("POCO"), "https://dontkillmyapp.com/xiaomi");
  assert.equal(dontKillMyAppUrl("samsung"), "https://dontkillmyapp.com/samsung");
  assert.equal(dontKillMyAppUrl("HUAWEI"), "https://dontkillmyapp.com/huawei");
  assert.equal(dontKillMyAppUrl("HMD Global"), "https://dontkillmyapp.com/nokia");
  assert.equal(dontKillMyAppUrl("Acme"), "https://dontkillmyapp.com/");
  assert.equal(dontKillMyAppUrl(""), "https://dontkillmyapp.com/");
  assert.equal(makerLabel("xiaomi"), "Xiaomi");
  assert.equal(makerLabel(""), "");
  assert.match(read("Battery.kt"), /fun maker\(\): String = android\.os\.Build\.MANUFACTURER/);
  assert.match(rs("lib.rs"), /generate_handler!\[[^\]]*\bdevice_maker\b/);
});

test("battery prompt strings are translated (fr, ru)", async () => {
  const fr = JSON.parse(readFileSync(new URL("../app/locales/fr.json", import.meta.url), "utf8"));
  const ru = JSON.parse(readFileSync(new URL("../app/locales/ru.json", import.meta.url), "utf8"));
  for (const k of ["Keep messages arriving", "Allow", "Not now", "Extra steps for {maker} phones", "Extra steps for your phone",
    "Phone still stops Velta? Extra steps for your phone",
    "Android stops Velta from syncing after you leave the app, so new messages wait until you open it. Allow unrestricted battery use so mail keeps arriving in the background."]) {
    assert.ok(fr[k], `fr: ${k}`);
    assert.ok(ru[k], `ru: ${k}`);
  }
  assert.match(fr["Extra steps for {maker} phones"], /\{maker\}/);
  assert.match(ru["Extra steps for {maker} phones"], /\{maker\}/);
});

// WCAG 2.x contrast of the link color on the modal / drawer surface.
function lum(hex) {
  const n = hex.replace("#", "");
  const c = [0, 2, 4].map(i => parseInt(n.slice(i, i + 2), 16) / 255).map(v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}
const contrast = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

test("battery prompt link meets WCAG AA in dark, light and brutal", () => {
  const css = readFileSync(new URL("../app/css/main.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const block = sel => { const i = css.indexOf(sel + " {"); return css.slice(i, css.indexOf("\n}", i)); };
  const vars = src => Object.fromEntries([...src.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map(m => [m[1], m[2].trim()]));
  const root = vars(block(":root"));
  const themes = { dark: root, light: { ...root, ...vars(block('html[data-theme="light"]')) }, brutal: { ...root, ...vars(block('html[data-theme="brutal"]')) } };
  const resolve = (v, map) => { for (let i = 0; i < 10 && /^var\(/.test(v); i++) v = map[v.match(/var\((--[\w-]+)/)[1]]; return v; };
  assert.match(css, /\.bat-dkma \{[^}]*color: var\(--accent-text\)[^}]*text-decoration: underline/);
  for (const [name, map] of Object.entries(themes)) {
    const fg = resolve("var(--accent-text)", map);
    const bg = resolve("var(--bg-sidebar)", map);
    assert.match(fg, /^#[0-9a-f]{6}$/i, `${name} fg ${fg}`);
    assert.match(bg, /^#[0-9a-f]{6}$/i, `${name} bg ${bg}`);
    assert.ok(contrast(fg, bg) >= 4.5, `${name}: ${fg} on ${bg} = ${contrast(fg, bg).toFixed(2)}`);
  }
});

test("scheduled alarm: the send does not need the foreground service (goAsync)", () => {
  const alarm = read("ScheduledAlarm.kt");
  const recv = alarm.slice(alarm.indexOf("class ScheduledAlarmReceiver"));
  assert.match(recv, /val pending = goAsync\(\)/);
  assert.match(recv, /scheduledRunBlocking\(SEND_MAX_SECS\)[\s\S]*finally \{\s*pending\.finish\(\)/);
  const m = recv.match(/SEND_MAX_SECS = (\d+)/);
  assert.ok(m && Number(m[1]) < 60, "under the background broadcast limit");
  assert.match(rs("scheduled.rs"), /fn Java_org_velta_ScheduledAlarmReceiver_scheduledRunBlocking/);
});
