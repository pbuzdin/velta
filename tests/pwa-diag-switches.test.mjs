import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// The Diagnostics chat action bar keeps only Pause, the Errors / Warnings /
// Info filters and Restart: Core | UI. Copy, Copy link, Logging and DevTools
// were removed from it; file logging stays switchable in About Velta.
const read = p => readFileSync(new URL("../" + p, import.meta.url), "utf8");

test("diagnostics action bar drops Copy, Copy link, Logging and DevTools", () => {
  const html = read("app/index.html");
  const bar = html.slice(html.indexOf('id="diagnostic-actions"'), html.indexOf('id="main-composer"'));
  assert.ok(bar.length > 0);
  for (const id of ["btn-diag-copy", "btn-diag-link", "sw-logging", "sw-devtools"]) {
    assert.doesNotMatch(bar, new RegExp(`id="${id}"`), id);
  }
  assert.match(bar, /id="btn-diag-pause"/);
  for (const level of ["error", "warning", "info"]) assert.match(bar, new RegExp(`data-diag-level="${level}"`));
  assert.match(bar, /id="btn-restart-core"/);
  assert.match(bar, /id="btn-reconnect-ui"/);
});

test("no leftover handlers for the removed diagnostics buttons", () => {
  const app = read("app/js/app.js");
  for (const id of ["btn-diag-copy", "btn-diag-link", "sw-logging", "sw-devtools"]) {
    assert.ok(!app.includes(id), id);
  }
});

test("About Velta keeps the file logging switch", () => {
  assert.match(read("app/js/ui.js"), /data-file-logging-sw/);
});

test("the chat list leaves the Velta Diagnostics chat out of every category", () => {
  const app = read("app/js/app.js");
  const fn = app.slice(app.indexOf("function visibleChats"), app.indexOf("function setChatCategory"));
  assert.match(fn, /const listed = state\.chats\.filter\(c => c\.id !== DIAGNOSTICS_CHAT_ID\);/);
  assert.doesNotMatch(fn, /return state\.chats/);
  // Still reachable: About Velta opens it.
  assert.match(app, /onDiagnostics: async \(\) => \{ await modalHistorySettled\(\); openDiagnosticsChat\(\); \}/);
});
