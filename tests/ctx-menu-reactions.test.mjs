import test from "node:test";
import assert from "node:assert/strict";
import { installChatViewGlobals, installFakeDocument, installFakeFrames } from "./helpers/fake-dom.mjs";

// Desktop message menu as the bubble action bar: right-click / ⋮ opens a chip
// row (quick-reaction emoji + smiley for the searchable tray, then icon+label
// action chips). Touch keeps the sheet.

installChatViewGlobals();
globalThis.localStorage = { _s: {}, getItem(k) { return this._s[k] ?? null; }, setItem(k, v) { this._s[k] = String(v); }, removeItem(k) { delete this._s[k]; } };
const { ChatView } = await import("../app/js/chat-view.js");
const { showActionBar, closeAllPopups } = await import("../app/js/ui.js");

const message = (id, text) => ({
  id, chatId: 7, ts: Date.now() + id, viewtype: "text", state: "sent",
  fromContact: { name: "Me" }, text,
});
const page = (messages) => ({ messages, hasMore: false });

function setup(t, core) {
  const node = installFakeDocument();
  installFakeFrames();
  const timer = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (...args) => timer(...args).unref());
  // Desktop menu path: the fake DOM's default matchMedia reads as coarse
  // (touch), which would silently take the sheet instead.
  globalThis.matchMedia = (q) => ({ matches: q === "(hover: hover) and (pointer: fine)" });
  t.after(() => { delete globalThis.matchMedia; });
  window.__TAURI__ = null;
  const view = new ChatView(core, { onChatsChanged: () => {}, onForward: () => {} });
  view._createScroller = function () {
    this.vs = { stop() {}, setItems() {}, onItemHeightDidChange() {} };
  };
  view.startLive = () => {};
  t.after(() => { view.close(); closeAllPopups(); window.__TAURI__ = null; });
  return { view, node };
}

test("right-click opens the chip bar with reactions and labeled action chips", async (t) => {
  const setReaction = t.mock.fn(async () => {});
  const core = Object.assign(new EventTarget(), {
    accountId: "A", accountEpoch: 0,
    getChat: async () => ({ id: 7, kind: "single", unread: 0, encrypted: true }),
    getMessages: async () => page([message(11, "hello")]),
    markRead: async () => {},
    setReaction,
  });
  const { view, node } = setup(t, core);
  await view.open(7);

  view._msgContextMenu(view.msgIndex.get(11), 10, 10);
  const menu = node("popups").querySelector(".ctx-menu");
  assert.ok(menu.className.includes("msg-action-bar"), "chip bar, not the sheet");
  assert.ok(!menu.className.includes("msg-sheet"), "desktop bar, not the mobile sheet");
  // Two rows: quick-reaction emoji on top, action chips below.
  const reacts = [...menu.querySelector(".msg-bar-reacts").querySelectorAll(".msg-bar-react")];
  assert.equal(reacts.length, 12, "11 quick reactions + the smiley");
  const actions = [...menu.querySelector(".msg-bar-chips").querySelectorAll(".msg-bar-chip")].map(b => b.innerHTML);
  assert.ok(actions.some(h => h.includes(">Delete<")), "Delete chip");
  assert.ok(!actions.some(h => h.includes(">React<")), "no React item left");
  assert.ok(!actions.some(h => h.includes(">Reply<")), "Reply lives on the hover pill, not twice");
  assert.ok(actions.some(h => h.includes(">Save<")), "Save uses the short label");

  const like = reacts.find(b => b.getAttribute("aria-label") === "👍");
  await like.fire("click");
  assert.deepEqual(setReaction.mock.calls[0].arguments, [7, 11, ["👍"]]);
  closeAllPopups();
});

test("P2P chats get a chip bar without the reaction section", async (t) => {
  const core = Object.assign(new EventTarget(), {
    accountId: "A", accountEpoch: 0,
    getChat: async () => ({ id: 7, kind: "single", unread: 0, encrypted: true, isP2p: true }),
    getMessages: async () => page([message(11, "hello")]),
    markRead: async () => {},
  });
  const { view, node } = setup(t, core);
  await view.open(7);

  view._msgContextMenu(view.msgIndex.get(11), 10, 10);
  const menu = node("popups").querySelector(".ctx-menu");
  assert.ok(!menu.querySelector(".msg-bar-react"), "local P2P chats carry no reactions");
  closeAllPopups();
});

test("smiley swaps the chips for the searchable tray and back", async (t) => {
  const core = Object.assign(new EventTarget(), {
    accountId: "A", accountEpoch: 0,
    getChat: async () => ({ id: 7, kind: "single", unread: 0, encrypted: true }),
    getMessages: async () => page([message(11, "hello")]),
    markRead: async () => {},
    setReaction: async () => {},
  });
  const { view, node } = setup(t, core);
  await view.open(7);

  view._msgContextMenu(view.msgIndex.get(11), 10, 10);
  const menu = node("popups").querySelector(".ctx-menu");
  await menu.querySelector(".msg-bar-more").fire("click");
  const tray = menu.querySelector(".msg-emoji-tray");
  assert.equal(tray.hidden, false, "tray visible after the smiley");
  assert.equal(menu.querySelector(".msg-bar-reacts").hidden, true, "emoji row swapped out");
  assert.equal(menu.querySelector(".msg-bar-chips").hidden, true, "action row swapped out");
  assert.ok(tray.querySelectorAll(".msg-emoji").length > 100, "full emoji grid painted");
  await tray.querySelector(".msg-emoji-back").fire("click");
  assert.equal(tray.hidden, true, "Back returns to the chips");
  assert.equal(menu.querySelector(".msg-bar-reacts").hidden, false, "emoji row visible again");
  assert.equal(menu.querySelector(".msg-bar-chips").hidden, false, "action row visible again");
  closeAllPopups();
});

test("the bar rides the visible top of a message taller than the screen", async (t) => {
  const node = installFakeDocument();
  globalThis.innerHeight = 300;
  t.after(() => { delete globalThis.innerHeight; closeAllPopups(); });
  const scrollEl = {
    getBoundingClientRect: () => ({ top: 0, bottom: 300, left: 0, right: 800, width: 800, height: 300 }),
    addEventListener() {}, removeEventListener() {},
  };
  const items = [{ label: "Info", onClick() {} }];

  // Bubble spanning past both viewport edges: the bar pins to the message's
  // visible top (the list's top margin) — message-anchored, never off-screen.
  showActionBar({ items, reactions: [], anchor: { top: -500, bottom: 1500, left: 20, right: 700, width: 680, height: 2000 }, scrollEl });
  let menu = node("popups").querySelector(".msg-action-bar");
  assert.ok(menu, "bar opened for the tall bubble");
  assert.equal(parseFloat(menu.style.top), 8, "pinned to the message's visible top");
  closeAllPopups();

  // Fully visible bubble: above its top edge, exactly the Velta placement.
  showActionBar({ items, reactions: [], anchor: { top: 100, bottom: 140, left: 20, right: 700, width: 680, height: 40 }, scrollEl });
  menu = node("popups").querySelector(".msg-action-bar");
  assert.ok(menu, "bar opened for a visible bubble");
  const barH = menu.getBoundingClientRect().height;
  assert.equal(parseFloat(menu.style.top), 100 - barH - 6, "above the bubble's top edge");
  closeAllPopups();
});

test("action bar measures without menuIn transform and divides written px by uiZoom", (t) => {
  const node = installFakeDocument();
  const prevW = globalThis.innerWidth, prevH = globalThis.innerHeight;
  const prevDocEl = globalThis.document.documentElement;
  const prevCreate = globalThis.document.createElement;
  globalThis.innerWidth = 1130;
  globalThis.innerHeight = 780;
  globalThis.document.documentElement = { style: { zoom: "1.25" } };
  let unanimatedMeasure = false;
  globalThis.document.createElement = (tag) => {
    const el = prevCreate(tag);
    el.getBoundingClientRect = function () {
      if (this.style.animation === "none") {
        unanimatedMeasure = true;
        return { width: 900, height: 200, top: 0, left: 0, right: 900, bottom: 200 };
      }
      // What a mid-animation read would wrongly return (scale(.94)).
      return { width: 846, height: 188, top: 0, left: 0, right: 846, bottom: 188 };
    };
    return el;
  };
  t.after(() => {
    globalThis.innerWidth = prevW;
    globalThis.innerHeight = prevH;
    globalThis.document.documentElement = prevDocEl;
    globalThis.document.createElement = prevCreate;
    closeAllPopups();
  });
  const scrollEl = {
    getBoundingClientRect: () => ({ top: 120, bottom: 700, left: 0, right: 1130, width: 1130, height: 580 }),
    addEventListener() {}, removeEventListener() {},
  };
  showActionBar({
    items: [{ label: "Info", onClick() {} }], reactions: [],
    anchor: { top: 134, bottom: 690, left: 400, right: 900, width: 500, height: 556 },
    own: false, scrollEl,
  });
  assert.ok(unanimatedMeasure, "measured with menuIn transform disabled");
  const menu = node("popups").querySelector(".msg-action-bar");
  assert.ok(Math.abs(parseFloat(menu.style.left) - 222 / 1.25) < 0.01, `left ${menu.style.left} fits settled 900px width and uiZoom`);
  assert.ok(Math.abs(parseFloat(menu.style.top) - 128 / 1.25) < 0.01, `top ${menu.style.top} uses settled height and uiZoom`);
  closeAllPopups();
});
