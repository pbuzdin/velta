// transport.js — picks the best available deltachat core backend:
//   1. inside the Android WebView app → direct JS bridge (window.VeltaBridge),
//      no network involved at all
//   2. inside the Tauri shell         → in-process core via Tauri IPC
//   3. PWA (no native shell)          → wasm core in a worker (opt-in)
//   4. anything else (dev/demo)       → mock core
// The retired background-service APK (ws://127.0.0.1:20808) is
// no longer probed: nothing authenticated the listener, so any local app
// on that port could have posed as the core after a startup failure.
import { JsonRpcCore } from "./rpc-core.js";
import { WorkerWasmTransport } from "./transport-worker-wasm.js";
import { wsProxyDevice, wsProxyToken, wsProxyUrl } from "./ws-relays.js";
import { invoke as shellInvoke, rustLog, tauriInvoke } from "./tauri.js";


// Architecture C (PWA): opt-in wasm core hosted in a worker. Enabled by
// ?wasm=1 (or localStorage velta-wasm=1), by window.VELTA_PWA.wasmCore (the
// C4 PWA dist config), and only tried when no native shell exists — the
// Tauri/Android builds never take this path. The glue bundle is
// ./wasm/ next to the app (the PWA dist layout from C4). ?wasm=0
// always wins, so a broken dist can still be inspected without the worker.
function wasmOptIn() {
  try {
    const params = new URLSearchParams(location.search);
    if (params.has("wasm")) return params.get("wasm") !== "0";
    if (window.VELTA_PWA?.wasmCore) return true;
    return localStorage.getItem("velta-wasm") === "1";
  } catch { return false; }
}

function wasmGlueUrl() {
  return new URL("wasm/velta_wasm.js", document.baseURI).href;
}


/* ---------------- Android WebView JS bridge (in-app, no network) ---------------- */

function androidWebViewTransport() {
  const bridge = window.VeltaBridge;
  return {
    name: "android-webview",
    label: "in-app core (Android)",
    setReceiver(fn) { window.__veltaOnLine = fn; },
    send(line) { bridge.send(line); },
    async reconnect() { return true; }, // in-process bridge can't drop
  };
}

function tauriTransport() {
  const tauri = window.__TAURI__;
  const core = tauri.core || tauri;
  const event = tauri.event || tauri;
  const invoke = core.invoke ? core.invoke.bind(core) : tauri.invoke.bind(tauri);
  const listen = event.listen ? event.listen.bind(event) : tauri.listen.bind(tauri);
  // The command's return value is the response path (#49): the desktop rpc
  // command parks the request id and resolves with the response line. It is
  // fed to the same receiver so rpc-core keeps its single-stream design;
  // the velta-rpc broadcast then carries only core-pushed events. Captured
  // synchronously — the listener install below can take seconds (see the
  // comment there), and the handshake must not ride on it anymore.
  let receiver = null;
  return {
    name: "tauri",
    label: "embedded core (Tauri)",
    async setReceiver(fn) {
      receiver = fn;
      // Do NOT race event.listen() against a timeout. On Android the Tauri
      // event bridge subscription can legitimately take a few seconds to
      // install while the WebView finishes coming up, and treating that delay
      // as a transport failure causes the JSON-RPC handshake to be lost —
      // core.init() then sends get_all_account_ids before the receiver is
      // wired, the response is dropped, and the app falls back to demo mode.
      //
      // The createCore() global deadline (20s) still bounds the overall
      // startup so a genuinely broken bridge can't hang the UI forever.
      await listen("velta-rpc", ev => fn(ev.payload));
    },
    send(line) {
      // Return the promise so rpc-core can catch invoke errors; a resolved
      // string is the response line (#49 desktop, #357 Android) and feeds the
      // receiver. An empty string still means "wait for velta-rpc".
      const result = invoke("rpc", { request: line });
      if (result && typeof result.then === "function") {
        result.then((resp) => {
          if (receiver && typeof resp === "string" && resp) receiver(resp);
        }).catch(() => {}); // rpc-core handles invoke errors itself
      }
      return result;
    },
    async reconnect() { return true; },
  };
}

function statusEvent(connected, backend) {
  dispatchEvent(new CustomEvent("velta-core-status", { detail: { connected, backend } }));
}

export async function createCore({ onDiagnostic = () => {}, dbKey = null, unlockSrc = null } = {}) {
  const diagnostic = (level, message) => {
    rustLog(message);
    onDiagnostic(level, message);
  };
  diagnostic("info", "Core connection started");

  // Mock mode (set from the drawer menu): skip every real backend.
  if (localStorage.getItem("velta-mock") === "1") {
    diagnostic("info", "Mock mode enabled; using the demo core");
    const { MockCore } = await import("./mock-core.js");
    const mock = new MockCore();
    mock.backend = { kind: "mock", label: "demo mode (mock core)", connected: true };
    statusEvent(true, "mock");
    return mock;
  }

  const attempts = [];
  if (window.VeltaBridge) attempts.push(() => androidWebViewTransport());
  if (window.__TAURI__) {
    diagnostic("info", "Tauri runtime detected; probing embedded core");
    attempts.push(() => tauriTransport());
  }
  // Opt-in wasm core (Architecture C): first in line when explicitly enabled
  // on a non-native shell, so it wins over the loopback service probes.
  if (wasmOptIn() && !window.VeltaBridge && !window.__TAURI__) {
    diagnostic("info", "wasm opt-in: trying worker-wasm core");
    attempts.push(() => new WorkerWasmTransport({
      glueUrl: wasmGlueUrl(),
      wsProxyUrl: wsProxyUrl(),
      wsProxyToken: wsProxyToken(),
      wsProxyDevice: wsProxyDevice(),
      // #178: page-derived KEK for an encrypted OPFS snapshot (db-lock.js).
      dbKey,
      unlockSrc,
    }));
  }

  // Desktop shell: the sidecar boots in the background (keychain, SQLCipher
  // migration, process spawn) and rpc() queues behind it. Wait for the boot
  // to END before the handshake timers below start: a boot slower than the
  // 10 s call timeout plus the 20 s deadline used to land in the demo core.
  // An older shell without the command rejects at once; ignore that.
  if (window.__TAURI__) {
    diagnostic("info", "Waiting for the shell's boot to finish");
    await shellInvoke("wait_for_boot").catch(() => {});
  }

  // Global timeout: if no backend connects within 20s, bail to mock immediately.
  // This prevents the UI from being stuck on "connecting" for 30+ seconds.
  // This deadline also bounds the tauriTransport().setReceiver() call, which
  // deliberately no longer has its own per-listener timeout (see comment there).
  const GLOBAL_TIMEOUT_MS = 20_000;
  const deadline = Date.now() + GLOBAL_TIMEOUT_MS;

  for (const make of attempts) {
    if (Date.now() >= deadline) {
      diagnostic("error", "Core connection deadline reached; skipping remaining backends");
      break;
    }
    let transport = null;
    try { transport = await make(); } catch (e) { diagnostic("warning", `Backend probe failed: ${e}`); }
    if (!transport) continue;
    diagnostic("info", `Trying ${transport.label || transport.name}`);
    const initAttempts = transport.name === "android-webview" ? 5 : transport.name === "tauri" ? 3 : 1;
    for (let i = 1; i <= initAttempts; i++) {
      if (Date.now() >= deadline) {
        diagnostic("error", `Connection deadline reached during ${transport.name} attempt ${i}`);
        break;
      }
      try {
        const core = new JsonRpcCore(transport);
        diagnostic("info", `Initializing ${transport.name} (attempt ${i}/${initAttempts})`);
        await core.init();
        core.backend = { kind: transport.name, label: transport.label || transport.name, connected: true };
        console.info("[velta] using backend:", transport.name);
        statusEvent(true, transport.name);
        diagnostic("info", `Connected to ${transport.label || transport.name}`);
        return core;
      } catch (e) {
        diagnostic("error", `${transport.name} initialization failed: ${e?.message || e}`);
        console.warn(`[velta] backend init failed (${transport.name}, attempt ${i}/${initAttempts}):`, e);
        if (i === initAttempts) {
          statusEvent(false, transport.name);
          dispatchEvent(new CustomEvent("velta-core-init-failed", { detail: { backend: transport.name } }));
        } else {
          await new Promise(r => setTimeout(r, 1500));
        }
      }
    }
  }
  diagnostic("warning", "No real core responded; entering demo mode");
  console.info("[velta] falling back to mock core");
  const { MockCore } = await import("./mock-core.js");
  const mock = new MockCore();
  mock.backend = { kind: "mock", label: "demo mode (no local core)", connected: false };
  return mock;
}
