import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterTouchHold } from "../app/js/format.js";

// Audit finding: chat-list rows registered their own click + contextmenu
// listeners (CHAT_ITEM_FULL_ROWS full rows). One delegated pair now lives on
// the container — the wireRowDelegation shape from chat-view.js — and rows
// carry zero listeners of their own.

const app = readFileSync(new URL("../app/js/app.js", import.meta.url), "utf8");
const fnSrc = app.slice(
  app.indexOf("function wireChatListDelegation"),
  app.indexOf('wireChatListDelegation($("chat-list"))'));

// The container keeps every listener per type, like the real DOM does.
function wire(openChat, state, chatContextMenu) {
  const factory = new Function("openChat", "state", "chatContextMenu", "afterTouchHold", `${fnSrc}; return wireChatListDelegation;`);
  const listeners = new Map();
  const list = {
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener: (type, fn) => listeners.get(type)?.delete(fn),
  };
  factory(openChat, state, chatContextMenu, afterTouchHold)(list);
  const fire = {};
  for (const type of ["click", "contextmenu", "pointerdown", "pointerup", "pointercancel"]) {
    fire[type] = (ev = {}) => { for (const fn of [...(listeners.get(type) || [])]) fn(ev); };
  }
  return fire;
}

const tick = () => new Promise(r => setTimeout(r, 0));
const pointer = (pointerType, pointerId) => ({ pointerType, pointerId });
const rowEvent = (over, extra = {}) => ({ target: { closest: sel => (sel === "velta-chat-item" ? over : null) }, preventDefault() {}, ...extra });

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

// Android (Tauri WebView): a long-press fires contextmenu while the finger
// is still down. Whatever that gesture's release still dispatches (the
// popover light dismiss on the pointerup, a synthetic click) could close a
// menu shown mid-gesture — the menu vanished the instant the finger lifted.
// On touch it now opens once the gesture is over, on the lift.
test("touch long-press: the menu opens when the finger lifts, not while it is down", async () => {
  const menus = [];
  const l = wire(() => {}, { chats: [{ id: 5, name: "five" }] }, (c, x, y) => menus.push([c.id, x, y]));
  const item = { getAttribute: () => "5" };
  l.pointerdown(pointer("touch", 7));
  let prevented = 0;
  // The WebView's contextmenu arrives mid-gesture; the native long-press UI
  // is still suppressed at once.
  l.contextmenu(rowEvent(item, { pointerType: "touch", preventDefault: () => prevented++, clientX: 10, clientY: 20 }));
  assert.equal(prevented, 1);
  assert.deepEqual(menus, [], "nothing is shown while the finger is down");
  // The lift is the release that used to close the menu.
  await l.pointerup(pointer("touch", 7));
  assert.deepEqual(menus, [], "and not synchronously on the lift either");
  await tick();
  assert.deepEqual(menus, [[5, 10, 20]], "it opens once the gesture is over, at the long-press position");
});

// Observed on an Android 15 emulator (Chrome 157): when the long-press also
// starts a native word selection, the browser takes the gesture over with
// pointercancel right after contextmenu, and no pointerup ever follows.
test("when the browser takes the gesture over (pointercancel), the menu opens and stays", async () => {
  const menus = [];
  const l = wire(() => {}, { chats: [{ id: 5 }] }, (c, x, y) => menus.push([c.id, x, y]));
  const item = { getAttribute: () => "5" };
  l.pointerdown(pointer("touch", 7));
  l.contextmenu(rowEvent(item, { clientX: 1, clientY: 2 }));
  l.pointercancel(pointer("touch", 7));
  assert.deepEqual(menus, [], "not synchronously on the cancel");
  await tick();
  assert.deepEqual(menus, [[5, 1, 2]]);
  // Nothing else of that gesture can follow; a stray release adds nothing.
  l.pointerup(pointer("touch", 7));
  await tick();
  assert.deepEqual(menus, [[5, 1, 2]]);
});

test("a release that never arrives cannot open the menu on a later tap", async () => {
  const menus = [];
  const l = wire(() => {}, { chats: [{ id: 5 }] }, c => menus.push(c.id));
  l.pointerdown(pointer("touch", 7));
  l.contextmenu(rowEvent({ getAttribute: () => "5" }, { clientX: 0, clientY: 0 }));
  // No pointerup, no pointercancel (the app lost the gesture). The next tap
  // reuses the pointerId: its release belongs to that tap, not to the hold.
  l.pointerdown(pointer("touch", 7));
  l.pointerup(pointer("touch", 7));
  await tick();
  assert.deepEqual(menus, []);
});

test("a mouse right-click opens the menu at once, button down or not", () => {
  const menus = [];
  const l = wire(() => {}, { chats: [{ id: 5 }] }, (c, x, y) => menus.push([c.id, x, y]));
  const item = { getAttribute: () => "5" };
  // macOS fires contextmenu on mousedown: never delayed.
  l.pointerdown(pointer("mouse", 1));
  l.contextmenu(rowEvent(item, { pointerType: "mouse", clientX: 3, clientY: 4 }));
  assert.deepEqual(menus, [[5, 3, 4]]);
  l.pointerup(pointer("mouse", 1));
  // Windows and Linux fire it on mouseup: same.
  l.contextmenu(rowEvent(item, { clientX: 5, clientY: 6 }));
  assert.deepEqual(menus, [[5, 3, 4], [5, 5, 6]]);
});

test("a keyboard contextmenu (no pointer) opens at once", () => {
  const menus = [];
  const l = wire(() => {}, { chats: [{ id: 5 }] }, c => menus.push(c.id));
  l.contextmenu(rowEvent({ getAttribute: () => "5" }, { clientX: 0, clientY: 0 }));
  assert.deepEqual(menus, [5]);
});

test("another finger lifting does not open the menu; the long-pressing finger does", async () => {
  const menus = [];
  const l = wire(() => {}, { chats: [{ id: 5 }] }, (c, x, y) => menus.push([c.id, x, y]));
  l.pointerdown(pointer("touch", 7));
  l.contextmenu(rowEvent({ getAttribute: () => "5" }, { clientX: 1, clientY: 2 }));
  l.pointerup(pointer("touch", 9));
  await tick();
  assert.deepEqual(menus, []);
  l.pointerup(pointer("touch", 7));
  await tick();
  assert.deepEqual(menus, [[5, 1, 2]]);
});

test("a touch whose release was never seen does not delay a later mouse right-click", () => {
  const menus = [];
  const el = { listeners: new Map(),
    addEventListener(t, f) { if (!this.listeners.has(t)) this.listeners.set(t, new Set()); this.listeners.get(t).add(f); },
    removeEventListener(t, f) { this.listeners.get(t)?.delete(f); } };
  const fire = (t, ev) => { for (const fn of [...(el.listeners.get(t) || [])]) fn(ev); };
  const open = afterTouchHold(el);
  fire("pointerdown", pointer("touch", 7)); // never followed by pointerup / pointercancel
  open(rowEvent(null, { clientX: 0, clientY: 0 }), () => menus.push("deferred?"));
  assert.deepEqual(menus, [], "a touch contextmenu still waits for the finger");
  fire("pointerdown", pointer("mouse", 1));
  open({ pointerType: "mouse" }, () => menus.push("mouse"));
  assert.deepEqual(menus, ["mouse"], "a mouse right-click never waits on a stale touch");
});

test("with two fingers down, the contextmenu waits for its own pointerId, not the first held one", async () => {
  const menus = [];
  const l = wire(() => {}, { chats: [{ id: 5 }] }, (c, x, y) => menus.push([c.id, x, y]));
  l.pointerdown(pointer("touch", 7));
  l.pointerdown(pointer("touch", 9));
  l.contextmenu(rowEvent({ getAttribute: () => "5" }, { pointerType: "touch", pointerId: 9, clientX: 4, clientY: 5 }));
  // The first finger lifts while the long-pressing finger is still down:
  // opening here would let finger 9's own release close the menu again.
  l.pointerup(pointer("touch", 7));
  await tick();
  assert.deepEqual(menus, []);
  l.pointerup(pointer("touch", 9));
  await tick();
  assert.deepEqual(menus, [[5, 4, 5]]);
});

test("a second finger touching and lifting during the hold does not cancel the menu", async () => {
  const menus = [];
  const l = wire(() => {}, { chats: [{ id: 5 }] }, (c, x, y) => menus.push([c.id, x, y]));
  l.pointerdown(pointer("touch", 7));
  l.contextmenu(rowEvent({ getAttribute: () => "5" }, { pointerType: "touch", pointerId: 7, clientX: 1, clientY: 2 }));
  l.pointerdown(pointer("touch", 9));
  l.pointerup(pointer("touch", 9));
  l.pointerup(pointer("touch", 7));
  await tick();
  assert.deepEqual(menus, [[5, 1, 2]]);
});

test("two contextmenu events for one held finger open the menu once on lift", async () => {
  const menus = [];
  const l = wire(() => {}, { chats: [{ id: 5 }] }, (c, x, y) => menus.push([c.id, x, y]));
  l.pointerdown(pointer("touch", 7));
  l.contextmenu(rowEvent({ getAttribute: () => "5" }, { pointerType: "touch", pointerId: 7, clientX: 1, clientY: 2 }));
  l.contextmenu(rowEvent({ getAttribute: () => "5" }, { pointerType: "touch", pointerId: 7, clientX: 3, clientY: 4 }));
  l.pointerup(pointer("touch", 7));
  await tick();
  assert.deepEqual(menus, [[5, 3, 4]]);
});

test("a keyboard contextmenu (pointerId -1) still opens at once while a finger rests on the list", () => {
  const menus = [];
  const l = wire(() => {}, { chats: [{ id: 5 }] }, c => menus.push(c.id));
  l.pointerdown(pointer("touch", 7));
  l.contextmenu(rowEvent({ getAttribute: () => "5" }, { pointerType: "", pointerId: -1 }));
  assert.deepEqual(menus, [5]);
});
