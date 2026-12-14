import test from "node:test";
import assert from "node:assert/strict";

// Link opening without the iframe overlay: the PWA opens a new window,
// Tauri Android keeps the Custom Tab → WebView chain and falls back to the
// system browser.

const ANDROID_UA = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36";
const DESKTOP_UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120 Safari/537.36";

let domCalls = 0;
globalThis.document = {
  getElementById() { domCalls++; return null; },
  createElement() { domCalls++; return {}; },
  head: { appendChild() { domCalls++; } },
  body: { appendChild() { domCalls++; } },
};
globalThis.window = { addEventListener() {}, removeEventListener() {}, pushState() {} };

let opened = [];
window.open = (...args) => { opened.push(args); return null; };

function setUa(ua) {
  Object.defineProperty(globalThis, "navigator", { value: { userAgent: ua }, configurable: true });
}

const { openInAppBrowser } = await import("../app/js/inapp-browser.js");
const tick = () => new Promise((r) => setTimeout(r, 0));

test("PWA (no __TAURI__), Android Chrome included: new window with noopener, no overlay", async () => {
  for (const ua of [ANDROID_UA, DESKTOP_UA]) {
    setUa(ua);
    delete window.__TAURI__;
    opened = []; domCalls = 0;
    openInAppBrowser("https://example.org/page");
    await tick();
    assert.deepEqual(opened, [["https://example.org/page", "_blank", "noopener"]], ua);
    assert.equal(domCalls, 0, `no overlay DOM on ${ua}`);
  }
});

test("Tauri Android: Custom Tab, then WebView, then the opener plugin", async () => {
  setUa(ANDROID_UA);
  const calls = [];
  window.__TAURI__ = {
    core: {
      invoke(cmd, args) {
        calls.push([cmd, args?.url]);
        if (cmd === "open_in_app_browser" || cmd === "open_webview_browser") return Promise.reject(new Error("no provider"));
        return Promise.resolve();
      },
    },
  };
  opened = []; domCalls = 0;
  openInAppBrowser("http://example.org/a");
  await tick(); await tick(); await tick();
  assert.deepEqual(calls.map((c) => c[0]), ["open_in_app_browser", "js_log", "open_webview_browser", "js_log", "plugin:opener|open_url"]);
  assert.equal(calls.at(-1)[1], "http://example.org/a");
  assert.deepEqual(opened, []);
  assert.equal(domCalls, 0);
  delete window.__TAURI__;
});

test("Tauri Android: Custom Tab success opens nothing else", async () => {
  setUa(ANDROID_UA);
  const calls = [];
  window.__TAURI__ = { core: { invoke(cmd) { calls.push(cmd); return Promise.resolve(); } } };
  opened = [];
  openInAppBrowser("https://example.org/");
  await tick(); await tick();
  assert.deepEqual(calls, ["open_in_app_browser"]);
  assert.deepEqual(opened, []);
  delete window.__TAURI__;
});

test("Tauri desktop: opener plugin, Android chain not used", async () => {
  setUa(DESKTOP_UA);
  const calls = [];
  window.__TAURI__ = { core: { invoke(cmd) { calls.push(cmd); return Promise.resolve(); } } };
  openInAppBrowser("https://example.org/");
  await tick();
  assert.deepEqual(calls, ["plugin:opener|open_url"]);
  delete window.__TAURI__;
});

test("non-http URLs are ignored everywhere", async () => {
  for (const [ua, tauri] of [[ANDROID_UA, false], [DESKTOP_UA, false], [ANDROID_UA, true]]) {
    setUa(ua);
    const calls = [];
    if (tauri) window.__TAURI__ = { core: { invoke(cmd) { calls.push(cmd); return Promise.resolve(); } } };
    else delete window.__TAURI__;
    opened = []; domCalls = 0;
    for (const u of ["javascript:alert(1)", "data:text/html,hi", "file:///etc/passwd", "mailto:a@b.c", "", null]) openInAppBrowser(u);
    await tick();
    assert.deepEqual(opened, []);
    assert.deepEqual(calls, []);
    assert.equal(domCalls, 0);
  }
  delete window.__TAURI__;
});
