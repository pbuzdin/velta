import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Audit finding: chat-list rows registered their own click + contextmenu
// listeners (CHAT_ITEM_FULL_ROWS full rows). One delegated pair now lives on
// the container — the wireRowDelegation shape from chat-view.js — and rows
// carry zero listeners of their own.

const app = readFileSync(new URL("../app/js/app.js", import.meta.url), "utf8");
const fnSrc = app.slice(
  app.indexOf("function wireChatListDelegation"),
  app.indexOf('wireChatListDelegation($("chat-list"))'));

function wire(openChat, state, chatContextMenu) {
  const factory = new Function("openChat", "state", "chatContextMenu", `${fnSrc}; return wireChatListDelegation;`);
  const listeners = {};
  factory(openChat, state, chatContextMenu)({ addEventListener: (type, fn) => { listeners[type] = fn; } });
  return listeners;
}

test("createChatItem registers no per-row listeners", () => {
  const fn = app.slice(app.indexOf("function createChatItem(chat"), app.indexOf("function chatItemUpToDate"));
  assert.ok(fn.length > 0);
  assert.ok(!fn.includes("addEventListener"), "rows carry zero own listeners");
});

test("one delegated click + contextmenu pair on the chat-list container", () => {
  assert.ok(fnSrc.length > 0);
  assert.equal((fnSrc.match(/addEventListener\("click"/g) || []).length, 1);
  assert.equal((fnSrc.match(/addEventListener\("contextmenu"/g) || []).length, 1);
  assert.match(fnSrc, /closest\?\.\("velta-chat-item"\)/);
});

test("delegated handlers resolve the row and keep the old guard order", () => {
  const opened = [], menus = [];
  const state = { chats: [{ id: 5, name: "five" }] };
  const listeners = wire(id => opened.push(id), state, (c, x, y) => menus.push([c.id, x, y]));
  const item = { getAttribute: () => "5" };
  const target = { closest: sel => (sel === "velta-chat-item" ? item : null) };

  listeners.click({ target });
  assert.deepEqual(opened, [5]);

  let prevented = 0;
  listeners.contextmenu({ target, preventDefault: () => prevented++, clientX: 1, clientY: 2 });
  assert.deepEqual(menus, [[5, 1, 2]]);
  assert.equal(prevented, 1);

  // Alt+right-click stays the WebView devtools menu: no preventDefault, no menu.
  listeners.contextmenu({ target, altKey: true, preventDefault: () => prevented++ });
  assert.equal(prevented, 1);
  assert.equal(menus.length, 1);
});

test("contextmenu prefers the live state entry, falls back to the row's own data (#682)", () => {
  const menus = [];
  const state = { chats: [{ id: 7, name: "live" }, { id: 8, ghost: true }] };
  const listeners = wire(() => {}, state, c => menus.push(c.name));
  const ev = item => ({ target: { closest: () => item }, preventDefault: () => {}, clientX: 0, clientY: 0 });
  // Live entry: the state chat wins. Ghost stub or chat gone from state:
  // the mounted row's own data is the fresh one.
  listeners.contextmenu(ev({ getAttribute: () => "7", chat: { name: "row7" } }));
  listeners.contextmenu(ev({ getAttribute: () => "8", chat: { name: "row8" } }));
  listeners.contextmenu(ev({ getAttribute: () => "9", chat: { name: "row9" } }));
  assert.deepEqual(menus, ["live", "row8", "row9"]);
});

test("clicks on non-row chrome (archived link, ghosts) reach no handler", () => {
  const opened = [];
  const listeners = wire(id => opened.push(id), { chats: [] }, () => {});
  listeners.click({ target: { closest: () => null } });
  listeners.click({ target: {} }); // no closest at all (headless DOM)
  assert.deepEqual(opened, []);
});
