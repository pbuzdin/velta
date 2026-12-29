import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { setTimeout as sleep } from "node:timers/promises";
import { FakeElement, installChatViewGlobals, installFakeDocument, installFakeFrames } from "./helpers/fake-dom.mjs";
import { pageBounds } from "../app/js/format.js";

// Regression tests for the duplicate-key list corruption on an overlapping
// prepend page ("[velta] JS error: Uncaught Error: Element with index 67 was
// not found in the list of Rendered Item Elements … There're only 66", v1.5.15).
//
// getMessages() pages over a cached id list, and the page before the seam
// can hold rows the window already shows: pageBounds() falls back to the
// newest page when beforeId is missing from that list (an own-deleted row
// stays in the window as a tombstone the core no longer lists), and a
// message synced late with an older timestamp sorts before the seam while it
// sits in the window's tail (arrivals append in arrival order).
// _prependHistory() used to prepend the page as given, so the same m<id> key
// landed twice in this.items. The row cache is keyed by item.key: the
// scroller then got one element for both positions, the second insert moved
// it instead of adding one, and the list stayed a child short per duplicate
// — until the chat was reopened, every later setItems threw.

installChatViewGlobals();
globalThis.localStorage = { _s: {}, getItem(k) { return this._s[k] ?? null; }, setItem(k, v) { this._s[k] = String(v); }, removeItem(k) { delete this._s[k]; } };
const { ChatView } = await import("../app/js/chat-view.js");
const { closeAllPopups } = await import("../app/js/ui.js");

const message = (id, chatId = 7, overrides = {}) => ({
  id, chatId, from: 1, text: `message ${id}`, ts: 1700000000000 + id * 1000,
  viewtype: "text", state: "sent", fromContact: { name: "Me" }, ...overrides,
});
const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
const loadedIds = view => view.items.filter(i => i.type === "msg").map(i => i.msg.id);
const itemKeys = view => view.items.map(i => i.key);
// Ref'd on purpose: setup() swaps the global setTimeout for an unref'd one.
const wait = ms => sleep(ms);
const toastCount = () => document.getElementById("toasts")?.children.length ?? 0;

// Two newer rows that arrived at the window's tail, and also appear in an
// overlapping older page from the core (e.g. stale cached id list / fallback).
const LATE = [
  message(201, 7, { ts: 1700000000000 + 201 * 1000 }),
  message(202, 7, { ts: 1700000000000 + 202 * 1000 }),
];
// The page before the seam in (timestamp, id) order: the two late rows last.
const pageBeforeSeam = (chatId) => [...range(122, 160).map(i => message(i, chatId)), ...LATE.map(m => ({ ...m }))];

// Chat 7 holds ids 1..200, so a plain open() loads the newest page: 161..200.
function makeCore() {
  return Object.assign(new EventTarget(), {
    accountId: "A", accountEpoch: 0,
    getChat: async id => ({ id, kind: "single", unread: 0, encrypted: true }),
    getMessages: async (id, opts = {}) => {
      const all = range(1, 200).map(i => message(i, id));
      const { start, end } = pageBounds(all.map(m => m.id), opts);
      return { messages: all.slice(start, end), hasMore: start > 0, hasNewer: end < all.length };
    },
    getFirstUnreadMessageId: async () => null,
    markRead: async () => {},
    markSeen: async () => {},
  });
}

// Stub scroller: rendering is not under test in these, the item list and
// what the view asks of the scroller are.
function setup(t) {
  installFakeDocument();
  installFakeFrames();
  const timer = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (...args) => timer(...args).unref());
  window.__TAURI__ = null;
  const core = makeCore();
  const view = new ChatView(core, { onChatsChanged: () => {}, onForward: () => {} });
  const setItems = [];
  view._createScroller = function () {
    this.vs = { stop() {}, setItems(items, opts) { setItems.push({ items, opts }); }, onItemHeightDidChange() {} };
  };
  view.startLive = () => {};
  t.after(() => { view.close(); closeAllPopups(); window.__TAURI__ = null; });
  return { view, core, setItems };
}

async function withLateArrivals(view) {
  assert.equal(await view.open(7), true);
  assert.deepEqual(loadedIds(view), range(161, 200), "opens on the newest page");
  for (const m of LATE) await view.onIncoming(7, m);
  assert.deepEqual(loadedIds(view), [...range(161, 200), 201, 202], "late rows sit in the window's tail, in arrival order");
}

test("an older page that overlaps the window prepends only the rows the window lacks", async t => {
  const { view, core, setItems } = setup(t);
  await withLateArrivals(view);
  const updatesBefore = setItems.length; // the arrivals' own updates
  const beforeIds = [];
  core.getMessages = async (id, opts = {}) => {
    beforeIds.push(opts.beforeId);
    return { messages: pageBeforeSeam(id), hasMore: true };
  };

  await view._loadOlder();

  assert.deepEqual(beforeIds, [161], "pages before the window's first message");
  assert.deepEqual(loadedIds(view), [...range(122, 160), ...range(161, 200), 201, 202], "each id exactly once");
  assert.equal(new Set(itemKeys(view)).size, view.items.length, "scroller item keys stay unique");
  assert.equal(view.msgIndex.get(201), view.items[view.items.length - 2], "the index keeps pointing at the row the window shows");
  assert.deepEqual(setItems.slice(updatesBefore).map(c => c.opts), [{ preserveScrollPositionOnPrependItems: true }], "one scroller update, as a prepend");
  assert.equal(view.hasMore, true, "older history is still reachable");
  assert.equal(toastCount(), 0, "no error toast");
});

test("a page the window already holds in full stops paging instead of prepending it again", async t => {
  const { view, core, setItems } = setup(t);
  await withLateArrivals(view);
  const before = view.items;
  const updatesBefore = setItems.length; // the arrivals' own updates
  let calls = 0;
  // pageBounds() fell back to the newest page: only rows the window shows.
  core.getMessages = async (id, opts = {}) => {
    calls++;
    return { messages: [...range(163, 200), 201, 202].map(i => message(i, id)), hasMore: true };
  };

  await view._loadOlder();
  await view._loadOlder();

  assert.equal(view.items, before, "the window is left untouched");
  assert.equal(setItems.length, updatesBefore, "nothing to hand the scroller");
  assert.equal(view.hasMore, false, "paging stops: the same page would come back forever");
  assert.equal(calls, 1, "no second request once paging stopped");
  assert.equal(toastCount(), 0, "no error toast");
});

test("the fetch-then-jump walk stops on a page that adds nothing", async t => {
  const { view, core } = setup(t);
  await withLateArrivals(view);
  view.jumpMaxPages = 5;
  const beforeIds = [];
  core.getMessage = async (id) => ({ id, chatId: 7 });
  core.getMessages = async (id, opts = {}) => {
    beforeIds.push(opts.beforeId);
    return { messages: [...range(163, 200), 201, 202].map(i => message(i, id)), hasMore: true };
  };
  const toastsBefore = toastCount();

  await view._jumpToMessage(7, 7);

  assert.deepEqual(beforeIds, [161], "one page, then the walk gives up instead of looping");
  assert.equal(view.hasMore, false);
  assert.equal(view._hasItem(7), false);
  assert.equal(toastCount(), toastsBefore + 1, "the give-up toast");
  assert.equal(new Set(itemKeys(view)).size, view.items.length, "scroller item keys stay unique");
});

test("paging up asks for the page before the oldest row the core still lists, past a tombstone", async t => {
  const { view, core } = setup(t);
  assert.equal(await view.open(7), true);
  // An own delete: the row stays in the window as a compact tombstone, but
  // the core no longer lists it (it is dropped on reopen).
  view._tombstones.add(161);
  const ids = range(1, 200).filter(id => id !== 161);
  const beforeIds = [];
  core.getMessages = async (id, opts = {}) => {
    beforeIds.push(opts.beforeId);
    const { start, end } = pageBounds(ids, opts);
    return { messages: ids.slice(start, end).map(i => message(i, id)), hasMore: start > 0, hasNewer: false };
  };

  await view._loadOlder();

  assert.deepEqual(beforeIds, [162], "the tombstone is not the cursor — an unknown beforeId makes pageBounds() return the newest page");
  assert.deepEqual(loadedIds(view), [...range(121, 160), 161, ...range(162, 200)], "each id exactly once, the tombstone row still in place");
  assert.equal(view.hasMore, true, "older history is still reachable");
  assert.equal(toastCount(), 0, "no error toast");
});

/* ---------------- with the real vendored scroller ---------------- */

const ROW_H = 50, VIEW_TOP = 100, VIEW_H = 500;

// Fixed geometry for the vendored virtual-scroller: the list lays its
// children out at ROW_H under the padding the scroller writes, the scroll
// container clamps writes to [0, max] and fires "scroll" asynchronously.
class ListEl extends FakeElement {
  get childNodes() { return this.children; }
  get firstChild() { return this.children[0] || null; }
  removeChild(child) { child.remove(); return child; }
  get padTop() { return parseFloat(this.style.paddingTop) || 0; }
  get contentHeight() { return this.padTop + (parseFloat(this.style.paddingBottom) || 0) + this.children.length * ROW_H; }
  getBoundingClientRect() {
    const top = VIEW_TOP - this.scroll.scrollTop;
    return { top, bottom: top + this.contentHeight, left: 0, right: 400, width: 400, height: this.contentHeight };
  }
}
class ScrollEl extends FakeElement {
  constructor(list) { super(); this.list = list; this._scrollTop = 0; this.offsetHeight = VIEW_H; this.offsetWidth = 400; this.clientTop = 0; }
  get scrollHeight() { return Math.max(VIEW_H, this.list?.contentHeight ?? 0); }
  set scrollHeight(_) {}
  get scrollTop() { return this._scrollTop; }
  set scrollTop(v) {
    // FakeElement's constructor writes scrollTop before this.list exists.
    if (!this.list) { this._scrollTop = 0; return; }
    const top = Math.max(0, Math.min(this.scrollHeight - this.clientHeight, Math.round(v)));
    if (top === this._scrollTop) return;
    this._scrollTop = top;
    if (!this._scrollQueued) {
      this._scrollQueued = true;
      setImmediate(() => { this._scrollQueued = false; this.fire("scroll"); });
    }
  }
  scrollTo(x, y) { this.scrollTop = x && typeof x === "object" ? (x.top ?? 0) : y; }
  getBoundingClientRect() { return { top: VIEW_TOP, bottom: VIEW_TOP + VIEW_H, left: 0, right: 400, width: 400, height: VIEW_H }; }
}

// ChatView on the real vendored scroller, opened on chat 7 at the tail.
async function setupReal(t) {
  // index.html loads the vendored lib as a global script; it measures
  // through getComputedStyle (interface zoom).
  globalThis.getComputedStyle = () => ({ zoom: "" });
  const node = installFakeDocument();
  const list = new ListEl(), scroll = new ScrollEl(list);
  list.scroll = scroll;
  const byId = document.getElementById;
  document.getElementById = id => (id === "history" ? list : id === "history-scroll" ? scroll : byId(id));
  document.querySelector = document.getElementById;
  document.documentElement = new FakeElement("html");
  window.document = document;
  const timer = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (...args) => timer(...args).unref());
  // Timer-backed frames: the scroller's follow-up passes and the view's
  // settle have to run for real here.
  const { requestAnimationFrame, cancelAnimationFrame, VirtualScroller } = globalThis;
  globalThis.requestAnimationFrame = fn => setTimeout(() => fn(Date.now()), 0);
  globalThis.cancelAnimationFrame = id => clearTimeout(id);
  // index.html loads the vendored lib as a global script.
  globalThis.VirtualScroller = createRequire(import.meta.url)("../app/vendor/virtual-scroller.js");
  // How the bug surfaced: setItems throwing inside the paging call stack
  // (caught, then shown as the "Couldn't load older messages" toast) and the
  // scroller's own follow-up passes throwing from their timers.
  const errors = [];
  const record = e => errors.push(String(e?.message || e));
  process.on("uncaughtException", record);
  process.on("unhandledRejection", record);
  window.__TAURI__ = null;
  const core = makeCore();
  const view = new ChatView(core, { onChatsChanged: () => {}, onForward: () => {} });
  // Row markup is not under test; the scroller still needs one element per
  // item, laid out at ROW_H under the list's padding.
  view._buildItem = (item) => {
    const el = new FakeElement();
    el.className = "msg-row";
    el.dataset.msgid = String(item.msg.id);
    el.getBoundingClientRect = () => {
      const top = VIEW_TOP + list.padTop + list.children.indexOf(el) * ROW_H - scroll.scrollTop;
      return { top, bottom: top + ROW_H, left: 0, right: 400, width: 400, height: ROW_H };
    };
    return el;
  };
  view.startLive = () => {};
  t.after(() => {
    try { view.close(); closeAllPopups(); }
    finally {
      window.__TAURI__ = null;
      delete window.document;
      process.off("uncaughtException", record);
      process.off("unhandledRejection", record);
      globalThis.VirtualScroller = VirtualScroller;
      globalThis.requestAnimationFrame = requestAnimationFrame;
      globalThis.cancelAnimationFrame = cancelAnimationFrame;
    }
  });
  // Paging is held off while the open/follow-down settle runs.
  const settled = async () => { for (let i = 0; i < 200 && view._settling; i++) await wait(20); await wait(60); };
  assert.equal(await view.open(7), true);
  await settled();
  const setItems = view.vs.setItems;
  view.vs.setItems = function (...args) {
    try { return setItems.apply(this, args); } catch (err) { record(err); throw err; }
  };
  const h = {
    view, core, list, scroll, errors, settled,
    pages: 0,
    synced: () => {
      const s = view.vs.virtualScroller.getState();
      return { shown: s.lastShownItemIndex - s.firstShownItemIndex + 1, dom: list.children.length, keys: list.children.map(c => c.dataset.msgid) };
    },
    // What the core answers to a page-up request.
    serve: (fn) => { h.pages = 0; core.getMessages = async (id, opts = {}) => { h.pages++; return fn(id, opts); }; },
    // Scroll to the top of the window and page up from there, as a user
    // does. The top is laid out first: a page landing while the scroller
    // still holds the tail range takes the stock "reset layout" path.
    pageUp: async () => {
      const more = view.hasMore;
      view.hasMore = false; // holds auto-paging off while the top lays out
      scroll.scrollTop = 0;
      for (let i = 0; i < 150 && view.vs.virtualScroller.getState().firstShownItemIndex !== 0; i++) await wait(20);
      assert.equal(view.vs.virtualScroller.getState().firstShownItemIndex, 0, "the top of the window is laid out");
      view.hasMore = more;
      await view._loadOlder();
      assert.equal(h.pages, 1, "paging up fetched one page");
      await wait(120);
    },
    // The scroller re-lays out a frame or more after a page lands.
    healthy: async (label) => {
      let s;
      for (let i = 0; i < 100; i++) { s = h.synced(); if (s.dom === s.shown && s.shown >= VIEW_H / ROW_H) break; await wait(20); }
      assert.equal(s.dom, s.shown, `${label}: list in sync`);
      assert.ok(s.shown >= VIEW_H / ROW_H, `${label}: a viewport of rows stays rendered (${s.shown} rows)`);
      assert.equal(new Set(s.keys).size, s.keys.length, `${label}: one row per mounted message`);
    },
  };
  let s = h.synced();
  assert.equal(s.dom, s.shown, "opens in sync");
  return h;
}

test("with the real scroller, a page overlapping by two rows keeps the list and its rows in sync", async t => {
  const h = await setupReal(t);
  for (const m of LATE) await h.view.onIncoming(7, m);
  await h.settled();
  let s = h.synced();
  assert.equal(s.dom, s.shown, "arrivals keep the list in sync");

  // Stale cached id list (core pages a cached get_message_ids list): it places
  // 201 and 202 right before the seam 161, so a beforeId-bounded page overlaps
  // the window by those two already-loaded rows.
  const staleIds = [...range(1, 160), 201, 202, ...range(161, 200)];
  const byId = new Map([...range(1, 200).map(i => [i, message(i, 7)]), ...LATE.map(m => [m.id, m])]);
  h.serve(async (id, opts = {}) => {
    const { start, end } = pageBounds(staleIds, opts);
    return { messages: staleIds.slice(start, end).map(i => ({ ...byId.get(i), chatId: id })), hasMore: start > 0, hasNewer: false };
  });
  await h.pageUp();

  assert.equal(new Set(itemKeys(h.view)).size, h.view.items.length, "scroller item keys stay unique");
  // Scrolling on from the top pages further; every id still appears once.
  assert.ok(loadedIds(h.view)[0] <= 123, `the page before the seam was prepended (first loaded ids: ${loadedIds(h.view).slice(0, 4).join(", ")}, items ${h.view.items.length})`);
  assert.equal(toastCount(), 0, "no error toast");
  await h.healthy("after paging up");
  assert.equal(new Set(itemKeys(h.view)).size, h.view.items.length, "scroller item keys stay unique after paging on");
  assert.deepEqual(h.errors, [], "no scroller error");
});

test("with the real scroller, backfilled rows older than the window hold until beforeId paging brings them in order", async t => {
  const h = await setupReal(t);
  const backfill = [
    message(201, 7, { ts: 1700000000000 + 160 * 1000 + 300 }),
    message(202, 7, { ts: 1700000000000 + 160 * 1000 + 600 }),
  ];
  for (const m of backfill) await h.view.onIncoming(7, m);
  await h.settled();
  assert.deepEqual(loadedIds(h.view), range(161, 200), "older-than-window rows are not glued below newer messages");

  const all = [...range(1, 200).map(i => message(i, 7)), ...backfill].sort((a, b) => a.ts - b.ts || a.id - b.id);
  const allIds = all.map(m => m.id);
  const beforeIds = [];
  h.serve(async (id, opts = {}) => {
    beforeIds.push(opts.beforeId);
    const { start, end } = pageBounds(allIds, opts);
    return { messages: all.slice(start, end).map(m => ({ ...m, chatId: id })), hasMore: start > 0, hasNewer: end < allIds.length };
  });
  await h.pageUp();

  assert.deepEqual(beforeIds, [161], "pages before the window seam via beforeId");
  const got = loadedIds(h.view);
  assert.equal(new Set(got).size, got.length, "each id appears once");
  assert.deepEqual(got.slice(0, 40), [...range(123, 160), 201, 202], "held backfill rows land before the seam in (ts, id) order");
  assert.equal(toastCount(), 0, "no error toast");
  await h.healthy("after backfill page lands");
  assert.deepEqual(h.errors, [], "no scroller error");
});

test("with the real scroller, a page the window already holds never reaches it", async t => {
  const h = await setupReal(t);
  const before = h.view.items;
  const updates = [];
  const setItems = h.view.vs.setItems;
  h.view.vs.setItems = function (...args) { updates.push(args[0].length); return setItems.apply(this, args); };
  // pageBounds() fell back to the newest page: only rows the window shows.
  h.serve(async id => ({ messages: range(161, 200).map(i => message(i, id)), hasMore: true }));

  await h.pageUp();

  assert.equal(h.view.items, before, "the window is left untouched");
  assert.equal(h.view.hasMore, false, "paging stops");
  assert.deepEqual(updates, [], "nothing handed to the scroller");
  assert.equal(toastCount(), 0, "no error toast");
  await h.healthy("after a page that adds nothing");
  assert.deepEqual(h.errors, [], "no scroller error");
});
