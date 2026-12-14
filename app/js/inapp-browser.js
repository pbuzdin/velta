// inapp-browser.js — open http(s) message links outside the chat.
//
// PWA (no window.__TAURI__, any OS, Android Chrome included): a new browser
// tab/window. There is no iframe overlay any more: the PWA already gets a
// new window, and many sites refuse to be framed.
// Tauri Android chain: Chrome Custom Tab (InAppBrowser.kt via JNI) → the
// native second-WebView overlay (no Custom Tabs provider on the device) →
// the system browser (opener plugin, then window.open).
// Tauri desktop: the system browser (opener plugin, then window.open).
import { isAndroid, tauriInvoke } from "./tauri.js";

// Tauri desktop swallows window.open, so try the opener plugin first.
function openSystemBrowser(url) {
  const open = () => window.open(url, "_blank", "noopener");
  const invoke = tauriInvoke();
  if (invoke) invoke("plugin:opener|open_url", { url }).catch(open);
  else open();
}

export function openInAppBrowser(url) {
  // Only web pages: never hand javascript:/data:/file: links to a browser.
  if (!/^https?:\/\//i.test(String(url || ""))) return;
  const t = window.__TAURI__;
  if (!t) {
    window.open(url, "_blank", "noopener");
    return;
  }
  if (isAndroid()) {
    const invoke = tauriInvoke();
    invoke?.("open_in_app_browser", { url })
      .catch((e) => {
        invoke("js_log", { msg: `open_in_app_browser fell back to the webview overlay: ${e}` }).catch(() => {});
        invoke("open_webview_browser", { url }).catch((e2) => {
          invoke("js_log", { msg: `open_webview_browser fell back to the system browser: ${e2}` }).catch(() => {});
          openSystemBrowser(url);
        });
      });
    return;
  }
  openSystemBrowser(url);
}
