import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { rememberDock, forgetDock, forgetDockMsg, dockFor, clearDocks } from "../app/js/webxdc-dock.js";
import { installChatViewGlobals, installFakeDocument } from "./helpers/fake-dom.mjs";
import { P, svg } from "../app/js/icons.js";

installChatViewGlobals();
installFakeDocument();

const { initWebxdc, closeWebxdc, restoreDock } = await import("../app/js/webxdc-manager.js");

const src = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");

function emit(core, type, detail) {
  const e = new Event(type);
  e.detail = detail;
  core.dispatchEvent(e);
}

test.beforeEach(() => {
  clearDocks();
  closeWebxdc();
});

test("one pin per chat, replaced by the next, kept across chats", () => {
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

test("forgetDockMsg removes only the deleted instance for that account", () => {
  rememberDock(1, 10, 5, "A");
  rememberDock(1, 11, 5, "A in another chat");
  rememberDock(1, 12, 6, "B");
  rememberDock(2, 13, 5, "Other account");
  forgetDockMsg(1, 5);
  assert.equal(dockFor(1, 10), null);
  assert.equal(dockFor(1, 11), null);
  assert.equal(dockFor(1, 12).msgId, 6);
  assert.equal(dockFor(2, 13).msgId, 5);
});

test("deleting an instance in a background chat clears its dock entry", () => {
  const core = new EventTarget();
  core.accountId = 1;
  initWebxdc(core);
  rememberDock(1, 20, 77, "Poll");
  emit(core, "webxdc-instance-deleted", { msgId: 77 });
  assert.equal(dockFor(1, 20), null);
});

test("restoreDock forgets a deleted or non-webxdc message without mounting a frame", async () => {
  globalThis.window.__TAURI__ = {};
  try {
    for (const found of [null, { id: 88, viewtype: "file" }]) {
      clearDocks();
      const core = new EventTarget();
      core.accountId = 1;
      core.getMessage = async () => found;
      initWebxdc(core);
      rememberDock(1, 10, 88, "Gone");
      await restoreDock(1, 10);
      assert.equal(dockFor(1, 10), null);
      assert.equal(document.body.children.length, 0);
    }
  } finally {
    delete globalThis.window.__TAURI__;
  }
});

test("restoreDock aborts when the chat is left while checking the message", async () => {
  globalThis.window.__TAURI__ = {};
  let release;
  const core = new EventTarget();
  core.accountId = 1;
  core.getMessage = () => new Promise(r => { release = r; });
  initWebxdc(core);
  rememberDock(1, 10, 89, "Poll");
  const origCE = document.createElement;
  let created = 0;
  document.createElement = (...args) => { created++; return origCE.apply(document, args); };
  try {
    const pending = restoreDock(1, 10);
    await Promise.resolve();
    closeWebxdc(); // chat left: suspendWebxdc runs even when active is null
    release({ id: 89, viewtype: "webxdc" });
    await pending;
    assert.equal(created, 0, "no frame created after chat was left");
    assert.equal(dockFor(1, 10)?.msgId, 89, "dock kept for next chat open");
  } finally {
    document.createElement = origCE;
    delete globalThis.window.__TAURI__;
  }
});

test("panel header buttons and icons match their current action labels", () => {
  const mgr = src("app/js/webxdc-manager.js");
  const css = src("app/css/main.css");
  assert.doesNotMatch(mgr, /⤢|⤡/, "no tiny text-glyph expand icons (read as external link)");
  assert.doesNotMatch(css, /\.webxdc-expand span/, "no obsolete text-glyph sizing rule");
  assert.match(mgr, /\$\{svg\(P\.maximize\)\}/, "expand button mounts maximize SVG");
  assert.match(mgr, /b\.innerHTML = svg\(on \? P\.minimize : P\.maximize\)/, "expanded button swaps to shrink-to-panel SVG");
  assert.match(mgr, /pin\.hidden = active\.docked \|\| active\.chatId == null/, "pin button only shows while unpinned (Pin app action)");
  assert.match(mgr, /pin\.innerHTML = svg\(P\.pin\)/, "pin button uses plain pin icon, never a fullscreen icon");
  assert.match(mgr, /collapse\.hidden = !active\.docked \|\| isWebxdcExpanded\(\)/, "body-collapse chevron only shows on docked panel");
  assert.match(mgr, /collapse\.innerHTML = svg\(collapsed \? P\.chevronUp : P\.chevronDown\)/, "show app flips chevron up");
  assert.match(mgr, /active\.wrap\.classList\.remove\("webxdc-collapsed"\);\s*applyExpanded\(true\)/, "expanding clears collapsed body so app frame is visible");
  assert.equal(P.unpin, undefined, "no dead unpin glyph left behind");
  for (const k of ["pin", "chevronUp", "chevronDown", "maximize", "minimize"]) {
    assert.ok(P[k] && svg(P[k]).includes("<svg"), `P.${k} is a canonical house icon`);
  }
  assert.notEqual(P.chevronUp, P.chevronDown);
  assert.notEqual(P.minimize, P.maximize);
});

test("pin mounts once under the chat header and does not move the frame", () => {
  const mgr = src("app/js/webxdc-manager.js");
  assert.match(mgr, /const chatHead = document\.querySelector\("#chat-view > \.chat-head"\)/);
  assert.match(mgr, /if \(chatHead\) chatHead\.after\(wrap\);/);
  assert.match(mgr, /class="webxdc-pin icon-btn"/);
  assert.match(mgr, /class="webxdc-collapse icon-btn"/);
  assert.match(mgr, /rememberDock\(account, chatId, msgId, name\)/);
  assert.match(mgr, /export function suspendWebxdc\(\)/);
  assert.match(mgr, /export (?:async )?function restoreDock\(accountId, chatId\)/);
  const pin = mgr.slice(mgr.indexOf("export function pinOpenWebxdc"), mgr.indexOf("function toggleWebxdcCollapsed"));
  assert.ok(!/appendChild|\.src\s*=/.test(pin), "pinning must not reload the iframe");
  assert.match(pin, /applyExpanded\(false\)/);
  assert.doesNotMatch(pin, /classList\.remove\([^)]*webxdc-expanded/);
  const cv = src("app/js/chat-view.js");
  assert.match(cv, /data-act="pin-webxdc"/);
  assert.match(cv, /dock: true, chatId/);
  assert.match(cv, /suspendWebxdc\(\)/);
  assert.match(cv, /restoreDock\(this\.core\.accountId, this\.chat\?\.id\)/);
  assert.match(cv, /openWebxdc\(parentId, name, \{ href: m\.webxdcHref \|\| "", chatId: this\.chat\?\.id \}\)/);
  const app = src("app/js/app.js");
  assert.match(app, /openWebxdc\(m\.id, \(m\.fileName \|\| "Webxdc app"\)\.replace\(\/\\\.xdc\$\/i, ""\), \{ chatId: m\.chatId \?\? state\.activeChatId \}\)/);
  const css = src("app/css/main.css");
  assert.match(css, /#webxdc-overlay\.webxdc-panel\.webxdc-collapsed \.webxdc-frame \{ display: none; \}/);
  assert.match(css, /\.webxdc-bar \.icon-btn \{ color: inherit; \}/);
  assert.match(css, /\.webxdc-bar \.webxdc-pin\[aria-pressed="true"\] \{ color: var\(--accent-2\); \}/);
  assert.match(css, /\.webxdc-pin-card \{\s*padding: 3px 12px; min-height: 44px;/);
});
