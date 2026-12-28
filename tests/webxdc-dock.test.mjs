import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { rememberDock, forgetDock, dockFor, clearDocks } from "../app/js/webxdc-dock.js";

const src = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");

test("one pin per chat, replaced by the next, kept across chats", () => {
  clearDocks();
  rememberDock(1, 10, 5, "Poll");
  rememberDock(1, 10, 6, "List");
  assert.deepEqual(dockFor(1, 10), { msgId: 6, name: "List" });
  rememberDock(1, 11, 7, "Other");
  assert.equal(dockFor(1, 11).msgId, 7);
  assert.equal(dockFor(2, 10), null);
  forgetDock(1, 10);
  assert.equal(dockFor(1, 10), null);
  assert.equal(dockFor(1, 11).name, "Other");
  rememberDock(1, 11, 0, "nope");
  assert.equal(dockFor(1, 11).msgId, 7);
  clearDocks();
  assert.equal(dockFor(1, 11), null);
});

test("pin mounts once under the chat header and does not move the frame", () => {
  const mgr = src("app/js/webxdc-manager.js");
  assert.match(mgr, /const chatHead = document\.querySelector\("#chat-view > \.chat-head"\)/);
  assert.match(mgr, /if \(chatHead\) chatHead\.after\(wrap\);/);
  assert.match(mgr, /class="webxdc-pin icon-btn"/);
  assert.match(mgr, /class="webxdc-collapse icon-btn"/);
  assert.match(mgr, /rememberDock\(account, opts\.chatId, msgId, name\)/);
  assert.match(mgr, /export function suspendWebxdc\(\)/);
  assert.match(mgr, /export function restoreDock\(accountId, chatId\)/);
  const pin = mgr.slice(mgr.indexOf("export function pinOpenWebxdc"), mgr.indexOf("function toggleWebxdcCollapsed"));
  assert.ok(!/appendChild|\.src\s*=/.test(pin), "pinning must not reload the iframe");
  const cv = src("app/js/chat-view.js");
  assert.match(cv, /data-act="pin-webxdc"/);
  assert.match(cv, /dock: true, chatId/);
  assert.match(cv, /suspendWebxdc\(\)/);
  assert.match(cv, /restoreDock\(this\.core\.accountId, this\.chat\?\.id\)/);
  const css = src("app/css/main.css");
  assert.match(css, /#webxdc-overlay\.webxdc-panel\.webxdc-collapsed \.webxdc-frame \{ display: none; \}/);
});
