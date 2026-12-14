import test from "node:test";
import assert from "node:assert/strict";

// CodeQL alerts 121-123 (js/call-to-non-callable): a later "const t =
// window.__TAURI__" in openIframeOverlay shadowed the imported i18n t(), so
// building the overlay threw "Cannot access 't' before initialization".
function fakeEl(tag) {
  return {
    tag, children: [], style: {},
    set innerHTML(v) { this.html = v; },
    get innerHTML() { return this.html; },
    appendChild(c) { this.children.push(c); },
    remove() {},
    addEventListener() {},
    querySelector(sel) {
      this.q ??= {};
      return (this.q[sel] ??= fakeEl(sel));
    },
  };
}
const appended = [];
class Element {}
globalThis.HTMLElement = Element;
globalThis.customElements = { get() {}, define() {} };
globalThis.document = {
  getElementById: () => null,
  createElement: fakeEl,
  head: { appendChild() {} },
  body: { appendChild(c) { appended.push(c); } },
};
globalThis.window = { addEventListener() {}, removeEventListener() {} };
globalThis.history = { state: null, pushState() {}, back() {} };

const { openInAppBrowser } = await import("../app/js/inapp-browser.js");

test("the iframe overlay opens in a plain browser", () => {
  openInAppBrowser("https://example.org/page");
  assert.equal(appended.length, 1);
  const wrap = appended[0];
  assert.equal(wrap.id, "inapp-browser");
  assert.match(wrap.html, /data-external title="Open in system browser"/);
  assert.match(wrap.html, /aria-label="Loading page"/);
  assert.equal(wrap.querySelector("iframe").src, "https://example.org/page");
});

test("the iframe overlay ignores non-http links", () => {
  openInAppBrowser("javascript:alert(1)");
  assert.equal(appended.length, 1);
});
