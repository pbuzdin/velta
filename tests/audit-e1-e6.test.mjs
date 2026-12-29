import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Script, createContext } from "node:vm";
import { setTimeout as sleep } from "node:timers/promises";
import { installChatViewGlobals, installFakeDocument, installFakeFrames } from "./helpers/fake-dom.mjs";
import { callAllowedForChat, callAllowedForChatId } from "../app/js/call-policy.js";

installChatViewGlobals();
const lsMap = new Map();
globalThis.localStorage = {
  getItem: k => (lsMap.has(k) ? lsMap.get(k) : null),
  setItem: (k, v) => lsMap.set(k, String(v)),
  removeItem: k => lsMap.delete(k),
  clear: () => lsMap.clear(),
};
const { ChatView } = await import("../app/js/chat-view.js");
const { closeAllPopups } = await import("../app/js/ui.js");

const appSource = readFileSync(new URL("../app/js/app.js", import.meta.url), "utf8");

function sliceBetween(source, start, end) {
  const from = source.indexOf(start);
  assert.notEqual(from, -1, `missing start marker: ${start}`);
  const to = source.indexOf(end, from);
  assert.ok(to > from, `missing end marker: ${end}`);
  return source.slice(from, to);
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const message = (id, chatId = 7) => ({
  id, chatId, from: 2, text: `message ${id}`, ts: 1700000000000 + id * 1000,
  viewtype: "text", state: "received", fromContact: { name: "Bob" },
});

function setupChatView(t, { chatId = 7, chat = null, initialIds = [10] } = {}) {
  const node = installFakeDocument();
  installFakeFrames();
  const timer = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (...args) => timer(...args).unref());
  window.__TAURI__ = null;
  const core = Object.assign(new EventTarget(), {
    accountId: "A", accountEpoch: 0,
    getChat: async id => ({ id, kind: "single", unread: 0, encrypted: true }),
    getMessages: async id => ({ messages: initialIds.map(m => message(m, id)), hasMore: true }),
    markRead: async () => {},
  });
  const view = new ChatView(core, { onChatsChanged: () => {}, onForward: () => {} });
  view._createScroller = function () {
    this.vs = { stop() {}, setItems() {}, onItemHeightDidChange() {} };
  };
  view.startLive = () => {};
  t.after(() => { view.close(); closeAllPopups(); window.__TAURI__ = null; });
  return { view, core, node, open: async () => view.open(chatId, chat ?? undefined) };
}

test("E1: callAllowed treats a ghost stub in state.chats as not loaded and looks the chat up in core", async () => {
  const realContact = { id: 42, kind: "single", contactId: 12, isContactRequest: false, isP2p: false, name: "Remote" };
  const group = { id: 42, kind: "group", contactId: null };
  let lookups = 0;
  let fromCore = realContact;
  const sandbox = {
    state: { chats: [{ id: 42, ghost: true }] },
    core: { getChat: async id => { lookups++; return fromCore; } },
    callAllowedForChatId,
  };
  createContext(sandbox);
  new Script(sliceBetween(appSource, "function callAllowed(chatId) {", "async function boot() {")).runInContext(sandbox);

  assert.equal(await sandbox.callAllowed(42), true, "default Everyone allows real 1:1 contact outside hydrated window");
  assert.equal(lookups, 1, "ghost stub skipped as loaded, core.getChat called");

  fromCore = group;
  assert.equal(await sandbox.callAllowed(42), false, "real policy still blocks groups after core lookup");
  assert.equal(lookups, 2);

  sandbox.state.chats = [realContact];
  assert.equal(await sandbox.callAllowed(42), true);
  assert.equal(lookups, 2, "non-ghost loaded chat still avoids lookup");

  fromCore = null;
  sandbox.core.getChat = async () => { lookups++; return null; };
  assert.equal(await sandbox.callAllowed(42), true, "unresolvable chat still allowed per #754");
});

test("E1: velta-call-policy-changed refreshes call buttons from activeChat() rather than ghost stub", () => {
  const realChat = { id: 55, kind: "single", contactId: 12, isContactRequest: false, isP2p: false, name: "Active" };
  const handlers = {};
  const buttons = { "btn-call": {}, "btn-video-call": {} };
  const sandbox = {
    state: { activeChatId: 55, chats: [{ id: 55, ghost: true }] },
    chatView: { chat: realChat },
    window: { addEventListener: (name, fn) => { handlers[name] = fn; } },
    $: id => buttons[id],
    callAllowedForChat,
    startCallIfMicOk: () => {},
  };
  createContext(sandbox);
  new Script(
    sliceBetween(appSource, "function activeChat() {", "function bindChatHeadMenu() {") +
    sliceBetween(appSource, 'window.addEventListener("velta-call-policy-changed"', "initWebxdc(core);")
  ).runInContext(sandbox);

  handlers["velta-call-policy-changed"]();
  assert.equal(buttons["btn-call"].hidden, false, "call button shown for allowed active chat even if list row is ghost");
  assert.equal(typeof buttons["btn-call"].onclick, "function");
});

test("E3: account switch during getConfig stops _retryOtherRelay before transport RPCs or modal", async t => {
  const { view, core, node, open } = setupChatView(t);
  assert.equal(await open(), true);
  const cfg = deferred();
  let transportCalls = 0;
  core.getConfig = () => cfg.promise;
  core.listTransports = async () => { transportCalls++; return [{ addr: "b@two.test" }]; };

  const p = view._retryOtherRelay({ id: 3, chatId: 7, sentVia: "a@one.test" });
  core.accountId = "B";
  core.accountEpoch++;
  cfg.resolve("0");
  await p;

  assert.equal(transportCalls, 0, "no transport RPCs after account switch");
  assert.equal(node("popups").querySelectorAll(".pop-overlay").length, 0, "no modal after account switch");
});

test("E3: account switch during transport lookup does not open relay modal or show stale toast", async t => {
  const { view, core, node, open } = setupChatView(t);
  assert.equal(await open(), true);
  const transports = deferred();
  core.getConfig = async () => "0";
  core.listTransports = () => transports.promise;
  core.listTransportStates = async () => [];

  const p = view._retryOtherRelay({ id: 3, chatId: 7, sentVia: "a@one.test" });
  await sleep(0);
  core.accountId = "B";
  core.accountEpoch++;
  transports.resolve([{ addr: "b@two.test" }]);
  await p;

  assert.equal(node("popups").querySelectorAll(".pop-overlay").length, 0);
  assert.equal(node("toasts").querySelectorAll(".toast").length, 0);
});

test("E3: relay button clicked after account switch does not resend on new account", async t => {
  const { view, core, node, open } = setupChatView(t);
  assert.equal(await open(), true);
  core.getConfig = async () => "0";
  core.listTransports = async () => [{ addr: "a@one.test" }, { addr: "b@two.test" }];
  core.listTransportStates = async () => [];
  let resendCalls = 0;
  core.resendMessageVia = async () => { resendCalls++; };

  await view._retryOtherRelay({ id: 3, chatId: 7, sentVia: "a@one.test" });
  const lists = node("popups").querySelectorAll(".relay-retry-list");
  assert.equal(lists.length, 1, "relay modal opened");
  const buttons = lists[0].querySelectorAll("button");
  assert.ok(buttons.length >= 2);

  core.accountId = "B";
  core.accountEpoch++;
  for (const b of buttons) {
    await b.fire("click");
  }
  await sleep(0);
  assert.equal(resendCalls, 0, "stale modal buttons must not resend after account switch");
});

test("E5: quote jump to unmounted message in p2p:/p2pg: Loop chat compares chatId as strings", async t => {
  for (const chatId of ["p2p:peer123", "p2pg:group456"]) {
    const { view, core, node, open } = setupChatView(t, {
      chatId,
      chat: { id: chatId, name: "Loop", kind: chatId.startsWith("p2pg:") ? "group" : "single", isP2p: true, unread: 0 },
      initialIds: [100],
    });
    assert.equal(await open(), true);
    const target = message(50, chatId);
    core.getMessage = async id => (id === 50 ? target : null);
    core.getMessages = async (id, opts) => {
      if (opts?.beforeId != null) return { messages: [message(60, id), target], hasMore: false };
      return { messages: [message(100, id)], hasMore: true };
    };
    const seeked = [];
    view._scrollToItemSeek = async (id, session) => { seeked.push([id, session.chatId]); };

    await view._jumpFetchAndScroll(50);
    assert.deepEqual(seeked, [[50, chatId]], `jump seeks to target in ${chatId}`);
    assert.equal(view._hasItem(50), true, "target page loaded into window");

    const toasts = node("toasts").querySelectorAll(".toast-text").map(el => el.textContent);
    assert.ok(!toasts.includes("Message is no longer in this chat's history"), `no false history toast for ${chatId}`);
  }
});

test("E5: quote jump still rejects target from a different chat (string and numeric)", async t => {
  const { view, core, open } = setupChatView(t, { chatId: "p2p:roomA", chat: { id: "p2p:roomA", kind: "single", isP2p: true, unread: 0 }, initialIds: [100] });
  assert.equal(await open(), true);
  core.getMessage = async () => message(50, "p2p:roomB");
  let seeks = 0;
  view._scrollToItemSeek = async () => { seeks++; };
  await view._jumpFetchAndScroll(50);
  assert.equal(seeks, 0, "target from another Loop chat rejected");
});

test("E6: outrun seam fill that inserted rows and stays unjoined syncs vs items while scrolled up", async t => {
  const initial = Array.from({ length: 10 }, (_, i) => i + 1);
  const { view, core, open } = setupChatView(t, { initialIds: initial });
  assert.equal(await open(), true);

  view._tailRefetchAt = 0;
  view.tailRefetchGapMs = 0;
  view._nearBottom = () => false;
  const beforeItems = view.items;
  let vsSetItemsCalls = 0;
  let lastVsItems = beforeItems;
  view.vs.setItems = items => { vsSetItemsCalls++; lastVsItems = items; };

  const fillPages = new Map([
    [10, Array.from({ length: 40 }, (_, i) => 41 + i)],
    [80, Array.from({ length: 40 }, (_, i) => 121 + i)],
    [160, Array.from({ length: 40 }, (_, i) => 161 + i)],
  ]);
  core.getMessages = async (id, opts) => {
    if (opts?.afterId != null) {
      const ids = fillPages.get(opts.afterId) || [];
      return { messages: ids.map(m => message(m, id)), hasNewer: true };
    }
    return { messages: Array.from({ length: 40 }, (_, i) => message(201 + i, id)), hasMore: true };
  };

  await view.onMsgsChanged(7);

  assert.equal(view.msgIndex.has(41), true, "seam fill inserted messages into model");
  assert.equal(view.hasNewer, true, "unjoined window marks hasNewer for go-down paging");
  assert.ok(view.items.length > initial.length, "model grew from fills");
  assert.ok(vsSetItemsCalls >= 1, "_setVsItems() called after fill inserted rows");
  assert.equal(lastVsItems, view.items, "scroller items reference updated model array");
});
