import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("empty first chat open has accessible skeleton bubbles", () => {
  const html = read("app/index.html");
  assert.match(html, /id="history-skeleton"[^>]*role="status"[^>]*hidden/);
  const section = html.slice(html.indexOf('id="history-skeleton"'), html.indexOf('id="history-skeleton"') + 1200);
  assert.equal((section.match(/msg-skeleton-row/g) || []).length, 4);
  assert.match(section, /aria-hidden="true"/);
});

test("skeleton uses existing surface tokens and honours reduced motion", () => {
  const css = read("app/css/main.css");
  const skeleton = css.slice(css.indexOf(".history-skeleton"), css.indexOf("/* #233: first-sync strip"));
  assert.match(skeleton, /var\(--bg-hover\)/);
  assert.match(skeleton, /prefers-reduced-motion: reduce/);
  assert.match(skeleton, /\[hidden\].*display: none/s);
});

test("skeleton only overlays an empty first history and clears with the load bar", () => {
  const source = read("app/js/chat-view.js");
  const start = source.indexOf("  _loadBar(on)");
  const end = source.indexOf("\n  // Pinned-message tray", start);
  const method = source.slice(start, end);
  assert.match(method, /history-skeleton/);
  assert.match(method, /!this\.chat/);
  assert.match(method, /aria-busy/);
  assert.match(source, /finally \{\n\s*if \(this\._openGen === openGen\) this\._loadBar\(false\);/);
});
