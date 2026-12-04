// #682: history paging at 4x CPU throttle spent ~700 ms per fling in style
// recalc because main.css keyed composer/thread/context states off ancestor
// :has() chains on #chat-view and body — every prepended page re-styled the
// whole view. Those states are explicit classes now, toggled from JS at the
// lifecycle points the selectors used to match. These guards pin both sides:
// the ancestor chains stay gone, and syncChatViewState mirrors the DOM.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { installChatViewGlobals, installFakeDocument } from "./helpers/fake-dom.mjs";

const css = readFileSync(new URL("../app/css/main.css", import.meta.url), "utf8");
const code = css.replace(/\/\*[\s\S]*?\*\//g, "");

test("no ancestor :has() chains on #chat-view or body", () => {
  for (const line of code.split("\n").filter(l => l.includes(":has("))) {
    assert.doesNotMatch(line, /#chat-view[^{]*:has\(/, line);
    assert.doesNotMatch(line, /(^|[\s,}])body[^{]*:has\(/, line);
  }
});

test("the converted state-class selectors are in place", () => {
  assert.match(code, /#chat-view\.thread-open #history-scroll::after/);
  assert.match(code, /html\[data-theme="light"\] #chat-view\.thread-open #history-scroll::after/);
  assert.match(code, /#chat-view\.thread-open #btn-go-down \{ display: none; \}/);
  assert.match(code, /#chat-view\.glass-clear\.glass-on #main-composer \{/);
  assert.match(code, /#chat-view\.glass-clear\.glass-on #history-scroll \{/);
  assert.match(code, /#chat-view\.glass-clear\.glass-on #btn-go-down \{/);
  assert.match(code, /body:not\(\.chat-open\) \.modal:not\(\.modal-compact\)/);
  assert.match(code, /body\.chat-open \.toasts/);
  assert.match(code, /body\.list-collapsed \.toasts/);
});

test("syncChatViewState mirrors thread-panel and composer-strip visibility", async () => {
  installChatViewGlobals();
  const node = installFakeDocument();
  const { syncChatViewState } = await import("../app/js/chat-view.js");
  const view = node("chat-view");
  const strips = ["reply-preview", "media-preview", "link-preview-draft", "voice-rec", "thread-panel"];
  for (const id of strips) node(id).hidden = true;
  node("main-composer").hidden = false;

  syncChatViewState();
  assert.equal(view.classList.contains("glass-clear"), true, "bare composer floats on the history");
  assert.equal(view.classList.contains("thread-open"), false);

  node("thread-panel").hidden = false;
  syncChatViewState();
  assert.equal(view.classList.contains("thread-open"), true);
  assert.equal(view.classList.contains("glass-clear"), false, "thread sheet fills the backdrop");

  node("thread-panel").hidden = true;
  for (const id of strips.slice(0, 4)) {
    node(id).hidden = false;
    syncChatViewState();
    assert.equal(view.classList.contains("glass-clear"), false, `${id} visible`);
    node(id).hidden = true;
  }

  node("main-composer").hidden = true;
  syncChatViewState();
  assert.equal(view.classList.contains("glass-clear"), false, "hidden composer never floats");
});
