import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Script, createContext } from "node:vm";
import { setImmediate as nextTurn } from "node:timers/promises";
import * as icons from "../app/js/icons.js";
import { loadErrorBanner } from "../app/js/load-retry.js";
import { callAllowedForChat } from "../app/js/call-policy.js";
import { afterTouchHold } from "../app/js/format.js";

const source = readFileSync(new URL("../app/js/app.js", import.meta.url), "utf8");

// Run the production declarations, renderers and listeners, not copies of their
// logic. Keep original line offsets for failures; fail loudly if markers move.
const scripts = [
  ["let listCollapse = null;", "globalThis.__veltaAppEvaluating = true"],
  ["let diagnosticsOpen = false;", "function appLog("],
  ["function scheduleChatListRefresh(", "// Group message sender avatars"],
  ["async function openChat(", "// Android BACK / gesture"],
  ["function accountIsCurrent(", "// Tell the frontend where blobs live"],
  ['diagnostics.addEventListener("changed"', "/* ---------------- DOM budget watchdog"],
  // The presence refresher + the head swap it gates (#678): the slice
  // declaration overwrites the context's no-op stub below.
  ['function renderChatHead(', '/* ---------------- chat open/close'],
].map(([start, end]) => {
  const from = source.indexOf(start);
  assert.notEqual(from, -1, `Missing app.js marker: ${start}`);
  const to = source.indexOf(end, from);
  assert.ok(to > from, `Missing app.js end marker: ${end}`);
  return new Script(source.slice(from, to), {
    filename: "app/js/app.js",
    lineOffset: source.slice(0, from).split("\n").length - 1,
  });
});

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function deferCalls(core, method) {
  const calls = [];
  core[method] = (...args) => {
    const call = { ...deferred(), accountId: core.accountId, epoch: core.accountEpoch, args };
    calls.push(call);
    return call.promise;
  };
  return calls;
}

// Only the DOM/custom-element surface touched by the extracted app functions.
// DOM-write budget counters (#678 regression guard): render paths that
// commit lists must touch only the rows that changed. A test that expects
// an incremental commit resets elWrites, runs, and asserts the budget — a
// regression to a wholesale teardown shows up as a blown budget instead of
// a silent flicker.
const elWrites = { appendChild: 0, prepend: 0, replaceChildren: 0, replaceWith: 0, insertBefore: 0, remove: 0 };
function resetWriteBudget() {
  for (const k of Object.keys(elWrites)) elWrites[k] = 0;
}

class Element {
  constructor(tag = "div") {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.parent = null;
    this.attributes = new Map();
    this.style = {};
    this.dataset = {};
    this.hidden = false;
    this.value = "";
    const classes = new Set();
    this.classList = {
      add: name => classes.add(name),
      remove: name => classes.delete(name),
      contains: name => classes.has(name),
    };
  }
  get firstChild() { return this.children[0] || null; }
  appendChild(child) { if (this.__budgetRoot) elWrites.appendChild++; child.remove(); child.parent = this; this.children.push(child); return child; }
  prepend(child) { child.remove(); child.parent = this; this.children.unshift(child); return child; }
  remove() {
    if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1);
    this.parent = null;
  }
  replaceChildren(...children) {
    if (this.__budgetRoot) elWrites.replaceChildren++;
    for (const child of [...this.children]) child.remove();
    for (const child of children) this.appendChild(child);
  }
  replaceWith(child) {
    const parent = this.parent;
    const index = parent.children.indexOf(this);
    child.remove();
    this.remove();
    parent.children.splice(index, 0, child);
    child.parent = parent;
  }
  insertBefore(child, before) {
    elWrites.insertBefore++;
    child.remove();
    const index = before ? this.children.indexOf(before) : -1;
    this.children.splice(index < 0 ? this.children.length : index, 0, child);
    child.parent = this;
    return child;
  }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  setData(chat) { this.chat = chat; this.setAttribute("chat-id", chat.id); }
  addEventListener() {}
  querySelectorAll(sel) {
    const cls = sel.startsWith(".") ? sel.slice(1) : null;
    return cls ? this.children.filter(c => c.classList?.contains(cls)) : [];
  }
}

const chat = name => ({ id: 7, kind: "single", name });

function setup(t) {
  const nodes = new Map();
  const node = id => {
    if (!nodes.has(id)) nodes.set(id, new Element());
    return nodes.get(id);
  };
  const listeners = new Map();
  const core = {
    accountId: "A", accountEpoch: 0,
    addEventListener(name, callback) {
      if (!listeners.has(name)) listeners.set(name, []);
      listeners.get(name).push(callback);
    },
    getChatList: async () => [],
    getChat: async () => chat("current"),
    getContactEncryptionInfo: async id => `fingerprint-${id}`,
  };
  const effects = { opens: [], closes: 0, popupsClosed: 0, accounts: [], fingerprints: [], toasts: [], warnings: [], ioCallbacks: [], ioObserved: [] };
  const timers = new Map();
  let timerId = 0;
  const context = createContext({
    ...icons,
    callAllowedForChat,
    loadErrorBanner,
    // format.js import: the chat-list context menu waits for the long-press
    // gesture to end (wireChatListDelegation); itself covered in
    // chatlist-delegation.test.mjs.
    afterTouchHold,
    // #470 Velta Dash header badge (iroh-xfer.js / tauri.js imports): no
    // shell here, so the badge stays hidden.
    dashState: () => null, dashExplainer: () => "", irohXferEnabled: () => true,
    peerCapabilityKey: (id) => `ui.velta.xfer.peer.${id}`, tauriInvoke: () => null,
    core,
    localStorage: { getItem: () => null },
    t: (s, vars) => vars ? s.replace(/\{(\w+)\}/g, (_, k) => vars[k]) : s,
    escapeHtml: s => String(s),
    $: node,
    document: { createElement: tag => new Element(tag), querySelector: node, getElementById: id => nodes.get(id) ?? null, querySelectorAll: () => [], body: new Element("body"), addEventListener() {}, removeEventListener() {} },
    window: {},
    // #44: captures the chat-list ghost observer; instances land in
    // effects.ioCallbacks, observed targets in effects.ioObserved.
    IntersectionObserver: class {
      constructor(callback) {
        this.targets = new Set();
        effects.ioCallbacks.push(callback);
        effects.intersect = entries => callback(entries.filter(entry => this.targets.has(entry.target)));
      }
      observe(target) { this.targets.add(target); effects.ioObserved.push(target); }
      unobserve(target) { this.targets.delete(target); }
      disconnect() { this.targets.clear(); }
    },
    history: {
      state: null,
      pushes: [],
      pushState(value) { this.state = value; this.pushes.push(value); },
      replaceState(value) { this.state = value; },
    },
    DIAGNOSTICS_CHAT_ID: -1,
    // renderSyncBar (#233) rides the relay-status module var; the strip's own
    // behavior is covered in first-sync-and-search-bar.test.mjs.
    relayConnectivity: null,
    diagnostics: {
      preview: "Diagnostics",
      getChat() { return { id: -1, name: this.preview }; },
      addEventListener(name, callback) { listeners.set(`diagnostics:${name}`, [callback]); },
    },
    diagnosticsPaused: false,
    renderDiagnosticsMessages: () => {},
    p2pEnabled: () => false,
    console: { warn: (...args) => effects.warnings.push(args) },
    setTimeout: callback => { timers.set(++timerId, callback); return timerId; },
    clearTimeout: id => timers.delete(id),
    // #682: boot defers non-critical RPCs to idle; run them at once here —
    // these tests assert the eventual effects, not the scheduling.
    deferIdle: (fn) => fn(),
    idlePromise: () => Promise.resolve(),
    testChatView: {
      close: () => { effects.closes++; },
      open: async (id, chat) => { effects.opens.push([core.accountId, id]); effects.openedWith = chat; return true; },
    },
    closeAllPopups: () => { effects.popupsClosed++; node("popups").replaceChildren(); },
    refreshChatHeadPresence: () => {},
    // chat-view.js import (#682): no composer/thread DOM in this harness; the
    // class sync itself is covered in chat-view-state-classes.test.mjs.
    syncChatViewState: () => {},
    refreshAccounts: async () => { effects.accounts.push(core.accountId); },
    setFingerprintSource: callback => effects.fingerprints.push(callback),
    toast: (...args) => effects.toasts.push(args),
    errToast: (...args) => effects.toasts.push(args),
    openDiagnosticsChat: () => assert.fail("Unexpected diagnostics navigation"),
    // Local chat (local-chat.js imports): off in these tests — no hub card,
    // no offline queue.
    hubModel: async () => null,
    lcQueueItems: () => [],
    // view-transitions.js: no API here, so updates run at once.
    canViewTransition: () => false,
    runViewTransition: async (_kind, update) => update(),
  });
  for (const script of scripts) script.runInContext(context);
  const app = new Script(`
    chatView = testChatView;
    ({ state, refreshChatList, scheduleChatListRefresh, scheduleChatListUpdate, renderChatList, openChat, closeChatUI, refreshChatHeadPresence, setListView, ensureFullChatList, applyBotNameFromSender,
       get archivedCount() { return archivedCount; },
       get inFlight() { return chatListInFlight; },
       get navigation() { return chatNavigation; },
       get accountRefresh() { return accountRefreshPromise; },
       get drawer() { return drawer; },
       set drawer(value) { drawer = value; },
       get listView() { return listView; },
       set listView(value) { listView = value; },
       get diagnosticsOpen() { return diagnosticsOpen; },
       set diagnosticsOpen(value) { diagnosticsOpen = value; } })
  `).runInContext(context);
  const emit = (name, ev) => {
    assert.ok(listeners.has(name), `Missing ${name} listener`);
    for (const callback of listeners.get(name)) callback(ev);
  };
  const switchTo = id => {
    core.accountEpoch++;
    emit("account-changing");
    core.accountId = id;
    core.accountEpoch++;
    emit("account-changed");
  };
  const shown = () => node("chat-list").children.filter(el => el.tagName === "VELTA-CHAT-ITEM").map(el => el.chat.name);
  t.after(() => assert.deepEqual(effects.toasts, [], "Unexpected openChat error or stale toast"));
  return { app, core, context, node, effects, timers, emit, switchTo, shown };
}

test("B refresh and its awaited join finish while A is pending; late A cannot overwrite B", async t => {
  const { app, core, shown } = setup(t);
  const calls = deferCalls(core, "getChatList");
  const old = app.refreshChatList();
  core.accountId = "B";
  core.accountEpoch += 2;
  let refreshed = false;
  const current = app.refreshChatList().then(() => { refreshed = true; });
  let joined = false;
  const joining = app.refreshChatList().then(() => { joined = true; });
  assert.deepEqual(calls.map(call => call.accountId), ["A", "B"]);
  await nextTurn();
  assert.equal(refreshed, false, "An awaited new-account refresh must not return early");
  assert.equal(joined, false, "An awaited coalesced refresh must not return early");
  calls[1].resolve([chat("B")]);
  await Promise.all([current, joining]);
  assert.equal(refreshed, true);
  assert.equal(joined, true);
  assert.deepEqual(shown(), ["B"]);
  calls[0].resolve([chat("stale A")]);
  await old;
  assert.deepEqual(Array.from(app.state.chats, item => item.name), ["Diagnostics", "B"]);
  assert.deepEqual(shown(), ["B"]);
});

for (const rejects of [false, true]) {
  test(`old A ${rejects ? "rejection" : "completion"} cannot clear B's pending refresh`, async t => {
    const { app, core, shown, effects } = setup(t);
    const calls = deferCalls(core, "getChatList");
    const old = app.refreshChatList();
    core.accountId = "B";
    core.accountEpoch += 2;
    const current = app.refreshChatList();
    const request = app.inFlight;
    if (rejects) calls[0].reject(new Error("old account offline"));
    else calls[0].resolve([chat("stale A")]);
    await old;
    assert.equal(app.inFlight, request);
    assert.deepEqual(shown(), []);
    const joining = app.refreshChatList();
    assert.equal(calls.length, 2, "B's request should still be coalesced");
    calls[1].resolve([chat("B")]);
    await Promise.all([current, joining]);
    assert.deepEqual(shown(), ["B"]);
    assert.equal(app.inFlight, null);
    assert.equal(effects.warnings.length, rejects ? 1 : 0);
  });
}

test("A -> B -> A invalidates a list result even without a replacement request", async t => {
  const { app, core, shown } = setup(t);
  const calls = deferCalls(core, "getChatList");
  const old = app.refreshChatList();
  core.accountId = "B";
  core.accountEpoch += 2;
  core.accountId = "A";
  core.accountEpoch += 2;
  calls[0].resolve([chat("old A epoch")]);
  await old;
  assert.equal(app.state.chats.length, 0);
  assert.deepEqual(shown(), []);
  const fresh = app.refreshChatList();
  calls[1].resolve([chat("new A epoch")]);
  await fresh;
  assert.deepEqual(shown(), ["new A epoch"]);
});

test("changed search query invalidates a result before the next search starts", async t => {
  const { app, core, shown } = setup(t);
  const calls = deferCalls(core, "getChatList");
  app.state.query = "old";
  const old = app.refreshChatList();
  app.state.query = "new";
  calls[0].resolve([chat("old search")]);
  await old;
  assert.deepEqual(shown(), []);
  assert.equal(app.state.chats.length, 0);
  const current = app.refreshChatList();
  assert.deepEqual(calls.map(call => call.args[0].query), ["old", "new"]);
  calls[1].resolve([chat("new search")]);
  await current;
  assert.deepEqual(shown(), ["new search"]);
});

test("search old -> new -> old keeps only the latest request for the same query", async t => {
  const { app, core, shown } = setup(t);
  const calls = deferCalls(core, "getChatList");
  app.state.query = "old";
  const first = app.refreshChatList();
  app.state.query = "new";
  const middle = app.refreshChatList();
  app.state.query = "old";
  const last = app.refreshChatList();
  assert.deepEqual(calls.map(call => call.args[0].query), ["old", "new", "old"]);
  calls[0].resolve([chat("obsolete same-query result")]);
  await first;
  assert.equal(app.state.chats.length, 0);
  const joining = app.refreshChatList();
  assert.equal(calls.length, 3);
  calls[2].resolve([chat("latest search")]);
  await Promise.all([last, joining]);
  calls[1].resolve([chat("middle search")]);
  await middle;
  assert.deepEqual(shown(), ["latest search"]);
});

test("accountChanging alone blocks a pending list result", async t => {
  const { app, core, shown } = setup(t);
  const calls = deferCalls(core, "getChatList");
  const pending = app.refreshChatList();
  app.state.accountChanging = true;
  calls[0].resolve([chat("transition result")]);
  await pending;
  assert.equal(app.state.chats.length, 0);
  assert.deepEqual(shown(), []);
});

test("closeChatUI during getChat cannot reopen the chat or push history", async t => {
  const { app, core, effects, node, context } = setup(t);
  const calls = deferCalls(core, "getChat");
  const pending = app.openChat(7);
  assert.equal(calls.length, 1);
  const navigation = app.navigation;
  app.closeChatUI();
  assert.ok(app.navigation > navigation);
  calls[0].resolve(chat("closed A"));
  await pending;
  assert.equal(app.state.activeChatId, null);
  assert.equal(node("chat-head-info").children.length, 0);
  assert.equal(node("chat-view").hidden, true);
  assert.equal(node("no-chat").hidden, false);
  assert.deepEqual(effects.opens, []);
  assert.equal(context.history.pushes.length, 0);
});

test("opening a chat drops the diagnostics bar left up by a list click", async t => {
  const { app, node, context } = setup(t);
  app.diagnosticsOpen = true;
  context.testChatView.externalSurface = true;
  node("diagnostic-actions").hidden = false;
  await app.openChat(7);
  assert.equal(node("diagnostic-actions").hidden, true);
  assert.equal(app.diagnosticsOpen, false);
  assert.equal(context.testChatView.externalSurface, false);
});

test("epoch alone invalidates pending getChat after A -> B -> A", async t => {
  const { app, core, effects, node } = setup(t);
  const calls = deferCalls(core, "getChat");
  const pending = app.openChat(7);
  const navigation = app.navigation;
  core.accountId = "B";
  core.accountEpoch += 2;
  core.accountId = "A";
  core.accountEpoch += 2;
  calls[0].resolve(chat("old A epoch"));
  await pending;
  assert.equal(app.navigation, navigation, "This case must isolate the epoch guard");
  assert.equal(app.state.activeChatId, null);
  assert.equal(node("chat-head-info").children.length, 0);
  assert.deepEqual(effects.opens, []);
});

for (const destination of ["B", "A"]) {
  for (const rejects of [false, true]) {
    test(`late A getChat ${rejects ? "rejection" : "completion"} cannot replace ${destination}'s same numeric chat ID`, async t => {
      const { app, core, effects, node, context, switchTo } = setup(t);
      const calls = deferCalls(core, "getChat");
      const old = app.openChat(7);
      switchTo("B");
      if (destination === "A") switchTo("A");
      const current = app.openChat(7);
      assert.equal(calls.length, 2);
      calls[1].resolve(chat(`current ${destination}`));
      await current;
      const head = app.state.activeChatHead;
      const closes = effects.closes;
      assert.equal(app.state.activeChatId, 7);
      assert.deepEqual(effects.opens, [[destination, 7]]);
      if (rejects) calls[0].reject(new Error("old getChat failed"));
      else calls[0].resolve(chat("obsolete A"));
      await old;
      await app.accountRefresh;
      assert.equal(app.state.activeChatId, 7);
      assert.equal(app.state.activeChatHead, head);
      assert.equal(node("chat-head-info").children[0].chat.name, `current ${destination}`);
      assert.equal(node("chat-view").hidden, false);
      assert.equal(effects.closes, closes);
      assert.deepEqual(effects.opens, [[destination, 7]]);
      assert.equal(context.history.pushes.length, 1);
    });
  }
}

test("account listeners synchronously clear private UI and start an awaitable new-account refresh", async t => {
  const { app, core, node, effects, context, timers, emit, shown } = setup(t);
  app.state.chats = [chat("private A")];
  await app.openChat(7);
  // Since 1.3.36 search is an in-list side view (renderSearchView) — the
  // header #search input and its debounce searchTimer are gone; state.query
  // is the only query state the account boundary must clear.
  app.state.query = "private query";
  const oldRow = node("chat-list").children[0];
  const popup = node("popups").appendChild(new Element());
  const drawer = { el: new Element(), overlayEl: new Element() };
  node("drawer-host").appendChild(drawer.el);
  node("drawer-host").appendChild(drawer.overlayEl);
  app.drawer = drawer;
  app.scheduleChatListRefresh();
  assert.equal(timers.size, 1);
  const lists = deferCalls(core, "getChatList");
  const oldRefresh = app.refreshChatList();
  const closes = effects.closes;
  const navigation = app.navigation;
  core.accountEpoch++;
  emit("account-changing");

  // No await before these assertions: privacy teardown belongs to the event stack.
  assert.equal(app.state.accountChanging, true);
  assert.equal(app.state.activeChatId, null);
  assert.equal(app.state.activeChatHead, null);
  assert.equal(app.state.chats.length, 0);
  assert.equal(app.state.query, "");
  assert.equal(node("chat-head-info").children.length, 0);
  assert.equal(node("chat-view").hidden, true);
  assert.equal(node("no-chat").hidden, false);
  assert.equal(node(".app").classList.contains("chat-open"), false);
  assert.deepEqual(shown(), []);
  assert.equal(oldRow.parent, null);
  assert.equal(popup.parent, null);
  assert.equal(node("popups").children.length, 0);
  assert.equal(effects.popupsClosed, 1);
  assert.equal(drawer.el.parent, null);
  assert.equal(drawer.overlayEl.parent, null);
  assert.equal(app.drawer, null);
  assert.equal(effects.closes, closes + 1);
  assert.ok(app.navigation > navigation);
  assert.equal(context.history.state, null);
  assert.equal(timers.size, 0);
  assert.equal(app.inFlight, null);

  const chats = deferCalls(core, "getChat");
  app.scheduleChatListRefresh();
  await Promise.all([app.refreshChatList(), app.openChat(7), app.openChat(-1)]);
  assert.equal(lists.length, 1);
  assert.equal(chats.length, 0);
  assert.equal(timers.size, 0);
  lists[0].resolve([chat("late private A")]);
  await oldRefresh;
  assert.deepEqual(shown(), []);

  const accounts = deferred();
  context.refreshAccounts = () => { effects.accounts.push(core.accountId); return accounts.promise; };
  core.accountId = "B";
  core.accountEpoch++;
  emit("account-changed");
  assert.equal(app.state.accountChanging, false);
  assert.deepEqual(effects.accounts, ["B"]);
  assert.equal(effects.fingerprints.length, 1);
  assert.equal(lists.length, 2, "account-changed must start refresh without a caller or timer");
  assert.equal(lists[1].accountId, "B");
  assert.equal(lists[1].args[0].query, "");
  let finished = false;
  const refreshing = app.accountRefresh.then(() => { finished = true; });
  const joining = app.refreshChatList();
  lists[1].resolve([chat("B")]);
  await joining;
  assert.deepEqual(shown(), ["B"]);
  await nextTurn();
  assert.equal(finished, false, "Account refresh must also await account metadata");
  accounts.resolve();
  await refreshing;
  assert.equal(finished, true);
});

test("account switch leaves a side view: old search results are neither shown nor tappable", async t => {
  const { app, core, node, emit, shown } = setup(t);
  app.state.chats = [chat("private A")];
  // An open search view (renderSearchView) rendered A's hits into the list
  // container; each hit button carries A's chat id.
  app.listView = "search";
  app.state.query = "priv";
  const staleHit = node("chat-list").appendChild(new Element("button"));
  const lists = deferCalls(core, "getChatList");
  core.accountEpoch++;
  emit("account-changing");
  assert.equal(app.listView, "chats", "side view must close on the account boundary");
  assert.equal(staleHit.parent, null, "stale search hit must leave the DOM");
  core.accountId = "B";
  core.accountEpoch++;
  emit("account-changed");
  assert.equal(lists.length, 1);
  lists[0].resolve([chat("B")]);
  await app.accountRefresh;
  assert.deepEqual(shown(), ["B"], "the new profile's list must render");
  assert.equal(staleHit.parent, null);
});

/* ---- incremental chat list (issue #25) ---- */

// Fires every pending timer (debounces), then lets the refresh settle.
async function flushTimers(timers) {
  while (timers.size) {
    const pending = [...timers.values()];
    timers.clear();
    for (const callback of pending) await callback();
  }
  for (let i = 0; i < 5; i++) await nextTurn();
}

const item = (id, name = `chat ${id}`) => ({ id, kind: "group", name });

// A core that emits the fine-grained chat-list events: records every entries
// / items request, serves chats from a mutable backing list.
function incrementalCore(core, ids) {
  const calls = { entries: [], items: [], full: [] };
  const names = new Map(ids.map(id => [id, `chat ${id}`]));
  const listed = { ids: [...ids], archived: [101, 102, 103] };
  core.chatlistEvents = true;
  core.getChatListIds = async ({ archived = false } = {}) => {
    calls.entries.push(archived ? "archived" : "main");
    return archived ? [...listed.archived] : [...listed.ids];
  };
  core.getChatListItems = async want => {
    calls.items.push([...want]);
    return new Map(want.map(id => [id, names.has(id) ? item(id, names.get(id)) : null]));
  };
  core.getChatList = async opts => { calls.full.push(opts); return []; };
  return { calls, names, listed };
}

test("incremental: first refresh is full, archived folder counted from entries only", async t => {
  const { app, core, timers, shown } = setup(t);
  const { calls } = incrementalCore(core, [1, 2, 3]);
  await app.refreshChatList();
  await flushTimers(timers);
  assert.deepEqual(calls.entries, ["main", "archived"]);
  assert.deepEqual(calls.items, [[1, 2, 3]], "archived items must not be loaded");
  assert.deepEqual(calls.full, [], "getChatList is not used on an incremental core");
  assert.equal(app.archivedCount, 3);
  assert.deepEqual(shown(), ["chat 1", "chat 2", "chat 3"]);
});

test("incremental: chatlist-item-changed refetches only that chat's item", async t => {
  const { app, core, timers, shown } = setup(t);
  const { calls, names } = incrementalCore(core, [1, 2, 3]);
  await app.refreshChatList();
  await flushTimers(timers);
  calls.entries.length = 0; calls.items.length = 0;
  names.set(2, "renamed");
  app.scheduleChatListUpdate({ chatId: 2 });
  await flushTimers(timers);
  assert.deepEqual(calls.entries, [], "order unchanged: no entries / archived refetch");
  assert.deepEqual(calls.items, [[2]]);
  assert.deepEqual(shown(), ["chat 1", "renamed", "chat 3"]);
});

test("incremental: chatlist-changed refetches entries and only new chats; drops removed ones", async t => {
  const { app, core, timers, shown } = setup(t);
  const { calls, names, listed } = incrementalCore(core, [1, 2, 3]);
  await app.refreshChatList();
  await flushTimers(timers);
  calls.entries.length = 0; calls.items.length = 0;
  names.set(4, "new chat");
  listed.ids = [4, 3, 1]; // new chat on top, 3 moved up, 2 deleted
  listed.archived = [101];
  app.scheduleChatListUpdate({ order: true });
  await flushTimers(timers);
  assert.deepEqual(calls.entries, ["main", "archived"]);
  assert.deepEqual(calls.items, [[4]]);
  assert.equal(app.archivedCount, 1);
  assert.deepEqual(shown(), ["new chat", "chat 3", "chat 1"]);
});

test("incremental: a burst of chat-list events coalesces into one small refresh", async t => {
  const { app, core, timers } = setup(t);
  const { calls } = incrementalCore(core, [1, 2, 3, 4]);
  await app.refreshChatList();
  await flushTimers(timers);
  calls.entries.length = 0; calls.items.length = 0;
  for (let i = 0; i < 50; i++) {
    app.scheduleChatListUpdate({ order: true });
    app.scheduleChatListUpdate({ chatId: 1 + (i % 2) });
  }
  assert.equal(timers.size, 1, "one trailing refresh for the whole burst");
  await flushTimers(timers);
  assert.deepEqual(calls.entries, ["main", "archived"]);
  assert.deepEqual(calls.items, [[1, 2]]);
});

test("incremental: ChatlistItemChanged without a chat and account switches refetch everything", async t => {
  const { app, core, timers, switchTo } = setup(t);
  const { calls } = incrementalCore(core, [1, 2]);
  await app.refreshChatList();
  await flushTimers(timers);
  calls.items.length = 0;
  app.scheduleChatListUpdate({ chatId: 0 });
  await flushTimers(timers);
  assert.deepEqual(calls.items, [[1, 2]]);
  calls.items.length = 0;
  switchTo("B");
  await flushTimers(timers);
  app.scheduleChatListUpdate({ chatId: 1 });
  await flushTimers(timers);
  // First refresh of the new account is full (no stale cache from A), then
  // the per-chat update touches one item only.
  assert.deepEqual(calls.items, [[1, 2], [1]]);
});

test("incremental: a failed partial refresh makes the next one full", async t => {
  const { app, core, context, timers, effects } = setup(t);
  const { calls } = incrementalCore(core, [1, 2]);
  await app.refreshChatList();
  await flushTimers(timers);
  const items = core.getChatListItems;
  core.getChatListItems = async () => { throw new Error("offline"); };
  app.scheduleChatListUpdate({ chatId: 1 });
  await flushTimers(timers);
  assert.equal(effects.warnings.length, 1);
  // Stall: the last good rows stay, with a Retry banner instead of an empty list.
  const list = context.document.getElementById("chat-list");
  assert.ok(list.children.some(c => c.tagName === "VELTA-CHAT-ITEM"), "last good rows kept");
  assert.equal(list.children[0].className, "load-error");
  core.getChatListItems = items;
  calls.items.length = 0;
  app.scheduleChatListUpdate({ chatId: 1 });
  await flushTimers(timers);
  assert.deepEqual(calls.items, [[1, 2]]);
});

test("local chat on or a core without chat-list events: per-chat updates fall back to a full refresh", async t => {
  for (const variant of ["p2p", "mock"]) {
    const { app, core, context, timers } = setup(t);
    const { calls } = incrementalCore(core, [1, 2]);
    if (variant === "p2p") context.p2pEnabled = () => true;
    else { delete core.chatlistEvents; delete core.getChatListIds; delete core.getChatListItems; }
    app.scheduleChatListUpdate({ chatId: 1 });
    await flushTimers(timers);
    assert.equal(calls.full[0]?.query, "", `${variant}: main list via getChatList (proxy merges local peers)`);
    assert.equal(calls.full.length, variant === "mock" ? 2 : 1, `${variant}: archived via getChatList only without ids`);
    assert.deepEqual(calls.items, [], `${variant}: no incremental item fetch`);
  }
});

test("Diagnostics appends neither schedule chat-list work nor list the Diagnostics chat", async t => {
  const { app, core, context, timers, emit, shown } = setup(t);
  const { calls } = incrementalCore(core, [1]);
  await app.refreshChatList();
  await flushTimers(timers);
  calls.entries.length = 0; calls.items.length = 0;
  for (let i = 0; i < 20; i++) {
    context.diagnostics.preview = `line ${i}`;
    emit("diagnostics:changed");
  }
  assert.equal(timers.size, 0, "no coalesced row patch: the Diagnostics chat is not listed");
  await flushTimers(timers);
  assert.deepEqual(calls, { entries: [], items: [], full: [] });
  assert.deepEqual(shown(), ["chat 1"], "the Diagnostics chat is not listed");
});

test("openChat hands its fetched chat to the chat view (one getChat per open, #25)", async t => {
  const { app, core, effects } = setup(t);
  let calls = 0;
  core.getChat = async id => { calls++; return { id, kind: "single", name: "current" }; };
  await app.openChat(7);
  assert.equal(calls, 1);
  assert.deepEqual(effects.opens, [["A", 7]]);
  assert.equal(effects.openedWith?.id, 7);
  assert.equal(effects.openedWith?.name, "current");
});

test("chat list mounts the first rows and ghosts the rest, upgrading on approach (#44)", async t => {
  const { app, node, effects } = setup(t);
  const mk = id => ({ id, kind: "single", name: `chat ${id}`, avatarColor: "#123456", lastMsg: "x", lastTs: 1, unread: 0, pinned: false, muted: false, archived: false, encrypted: true, draft: null, lastFrom: 0, lastState: 0 });
  app.state.chats = Array.from({ length: 60 }, (_, i) => mk(i + 1));
  app.listView = "chats";
  app.renderChatList();

  const list = node("chat-list");
  const rows = list.children.filter(el => el.tagName === "VELTA-CHAT-ITEM");
  const ghosts = list.children.filter(el => el.classList?.contains("chat-item-ghost"));
  assert.equal(rows.length, 40, "the first screen-and-a-half mounts fully");
  assert.deepEqual(rows.map(r => r.chat.id), Array.from({ length: 40 }, (_, i) => i + 1));
  assert.equal(ghosts.length, 20, "off-screen rows are placeholders, not custom elements");
  assert.deepEqual(ghosts.map(g => Number(g.getAttribute("chat-id"))), Array.from({ length: 20 }, (_, i) => i + 41));
  assert.equal(effects.ioCallbacks.length, 1, "one IntersectionObserver watches the rows");
  // #682: full rows are observed too, so they can downgrade off screen.
  assert.equal(effects.ioObserved.length, 60, "40 full rows + 20 ghosts observed");

  // A re-render (no data change) reuses the same elements and ghosts.
  const topBefore = rows[0];
  const ghostBefore = ghosts[0];
  app.renderChatList();
  assert.equal(node("chat-list").children[0], topBefore, "unchanged rows are not rebuilt");
  assert.ok(node("chat-list").children.includes(ghostBefore), "ghosts survive a re-render");

  // Scrolling a ghost near the viewport upgrades it to a full row.
  const [onIntersect] = effects.ioCallbacks;
  app.state.chats.find = () => assert.fail("ghost hydration must use a chat ID index");
  onIntersect([{ target: ghostBefore, isIntersecting: true }]);
  const upgraded = node("chat-list").children.find(el => el.tagName === "VELTA-CHAT-ITEM" && el.chat?.id === 41);
  assert.ok(upgraded, "the ghost became a real row with its chat data");
  assert.equal(node("chat-list").children.filter(el => el.classList?.contains("chat-item-ghost")).length, 19);
});

test("chat list scans visible IDs once while reconciling existing rows (#739)", async t => {
  const { app } = setup(t);
  const mk = id => ({ id, kind: "single", name: `chat ${id}`, avatarColor: "#123456", lastMsg: "x", lastTs: 1, unread: 0, pinned: false, muted: false, archived: false, encrypted: true, draft: null, lastFrom: 0, lastState: 0 });
  app.state.chats = [mk(1), mk(2), mk(3)];
  app.listView = "chats";
  app.renderChatList();

  let scans = 0;
  app.state.chats.some = function (predicate, thisArg) {
    scans++;
    return Array.prototype.some.call(this, predicate, thisArg);
  };
  app.renderChatList();
  assert.equal(scans, 1, "renderSyncBar may scan once; row membership must use an ID set");
});

/* ---- windowed chat list (issue #682) ---- */

const manyIds = n => Array.from({ length: 100 }, (_, i) => i + 1).slice(0, n);

for (const count of [60, 100]) {
  test(`chat list restores rows across repeated scroll-away/return cycles (${count} chats)`, async t => {
    const { app, core, timers, node, effects } = setup(t);
    incrementalCore(core, manyIds(count));
    await app.refreshChatList();
    await flushTimers(timers);
    const list = node("chat-list");
    const rowOf = id => list.children.find(el => Number(el.getAttribute("chat-id")) === id);

    for (const id of [1, 50]) {
      effects.intersect([{ target: rowOf(id), isIntersecting: true }]);
      await flushTimers(timers);
      assert.equal(rowOf(id).tagName, "VELTA-CHAT-ITEM", `chat ${id} mounts on approach`);
      for (let cycle = 0; cycle < 3; cycle++) {
        effects.intersect([{ target: rowOf(id), isIntersecting: false }]);
        assert.ok(rowOf(id).classList.contains("chat-item-ghost"), `chat ${id} releases its off-screen DOM`);
        effects.intersect([{ target: rowOf(id), isIntersecting: true }]);
        await flushTimers(timers);
        assert.equal(rowOf(id).tagName, "VELTA-CHAT-ITEM", `chat ${id} returns on cycle ${cycle}`);
        assert.equal(rowOf(id).chat.name, `chat ${id}`);
      }
    }
  });
}

test("windowed: boot fetches items for the first screen only; the rest are id-only stubs (#682)", async t => {
  const { app, core, timers, node } = setup(t);
  const ids = manyIds(100);
  const { calls } = incrementalCore(core, ids);
  await app.refreshChatList();
  await flushTimers(timers);
  assert.deepEqual(calls.items, [ids.slice(0, 40)], "one screen of items, not all 100");
  assert.equal(app.state.chats.filter(c => c.ghost).length, 60, "far rows are id-only stubs");
  const list = node("chat-list");
  assert.equal(list.children.filter(el => el.tagName === "VELTA-CHAT-ITEM").length, 40);
  assert.equal(list.children.filter(el => el.classList?.contains("chat-item-ghost")).length, 60, "ghosts for the far rows; the Diagnostics chat is not listed");
});

test("windowed: a list at the threshold keeps the pre-#682 full fetch", async t => {
  const { app, core, timers } = setup(t);
  const ids = manyIds(80);
  const { calls } = incrementalCore(core, ids);
  await app.refreshChatList();
  await flushTimers(timers);
  assert.deepEqual(calls.items, [ids], "80 chats: every item fetched, as before");
  assert.equal(app.state.chats.filter(c => c.ghost).length, 0);
});

test("windowed: ghosts approaching the viewport hydrate through one batched item fetch (#682)", async t => {
  const { app, core, timers, node, effects } = setup(t);
  const { calls } = incrementalCore(core, manyIds(100));
  await app.refreshChatList();
  await flushTimers(timers);
  calls.items.length = 0;
  const list = node("chat-list");
  const ghostOf = id => list.children.find(el => el.classList?.contains("chat-item-ghost") && Number(el.getAttribute("chat-id")) === id);
  effects.ioCallbacks.at(-1)([
    { target: ghostOf(50), isIntersecting: true },
    { target: ghostOf(60), isIntersecting: true },
  ]);
  await flushTimers(timers);
  assert.deepEqual(calls.items, [[50, 60]], "the intersecting stubs hydrate in one batched fetch");
  assert.equal(app.state.chats.find(c => c.id === 50).name, "chat 50", "the stub became the full item");
  assert.ok(list.children.some(el => el.tagName === "VELTA-CHAT-ITEM" && el.chat?.id === 50), "the ghost mounted as a real row");
  assert.ok(list.children.some(el => el.tagName === "VELTA-CHAT-ITEM" && el.chat?.id === 60));
});

test("windowed: resume reconciles entries and the hydrated window — never all items (#682)", async t => {
  const { app, core, timers } = setup(t);
  const ids = manyIds(100);
  const { calls } = incrementalCore(core, ids);
  await app.refreshChatList();
  await flushTimers(timers);
  calls.entries.length = 0; calls.items.length = 0;
  app.scheduleChatListUpdate({ order: true, visible: true }); // refreshAfterBackground's call
  await flushTimers(timers);
  assert.deepEqual(calls.entries, ["main", "archived"]);
  assert.deepEqual(calls.items, [ids.slice(0, 40)], "only the hydrated rows are refetched, not all 100");
});

test("windowed: a row leaving the viewport downgrades to a ghost and drops out of the resume refetch (#682)", async t => {
  const { app, core, timers, node, effects } = setup(t);
  const ids = manyIds(100);
  const { calls } = incrementalCore(core, ids);
  await app.refreshChatList();
  await flushTimers(timers);
  const list = node("chat-list");
  const ghostOf = id => list.children.find(el => el.classList?.contains("chat-item-ghost") && Number(el.getAttribute("chat-id")) === id);
  // Hydrate a far row, then scroll it back out of the viewport.
  effects.ioCallbacks.at(-1)([{ target: ghostOf(50), isIntersecting: true }]);
  await flushTimers(timers);
  const row = list.children.find(el => el.tagName === "VELTA-CHAT-ITEM" && el.chat?.id === 50);
  assert.ok(row, "hydrated and mounted");
  effects.ioCallbacks.at(-1)([{ target: row, isIntersecting: false }]);
  assert.ok(!list.children.includes(row), "the row left the DOM");
  assert.ok(ghostOf(50), "a placeholder took its place");
  calls.items.length = 0;
  app.scheduleChatListUpdate({ order: true, visible: true });
  await flushTimers(timers);
  assert.deepEqual(calls.items, [ids.slice(0, 40)], "the downgraded row is not refetched");
});

test("windowed: surfaces that need every chat upgrade the list on demand (#682)", async t => {
  const { app, core, timers } = setup(t);
  const ids = manyIds(100);
  const { calls } = incrementalCore(core, ids);
  await app.refreshChatList();
  await flushTimers(timers);
  calls.items.length = 0;
  await app.ensureFullChatList();
  assert.deepEqual(calls.items, [ids.slice(40)], "the missing items arrive in one call");
  assert.equal(app.state.chats.filter(c => c.ghost).length, 0);
  calls.items.length = 0;
  await app.ensureFullChatList();
  assert.deepEqual(calls.items, [], "already full: no refetch");
});

test("refreshChatHeadPresence diffs the head contact before replacing it (#678)", async t => {
  const { app, node, core } = setup(t);
  const contact = { name: "Alice", online: false, lastSeen: 100, avatar: null, bot: false, color: "#123456" };
  core.getContact = async () => ({ ...contact });
  app.state.chats = [{ id: 5, kind: "single", name: "Alice", contactId: 9, contact: { ...contact } }];
  app.state.activeChatId = 5;
  const head = node("chat-head-info").appendChild(node("chat-head"));
  head.chat = app.state.chats[0];
  app.state.activeChatHead = head;
  if (!app.refreshChatHeadPresence.toString().includes("CHAT_HEAD_CONTACT_FIELDS")) throw new Error("STUB-OR-STALE: " + app.refreshChatHeadPresence.toString().slice(0, 60));

  // Identical data: no swap — the header element (and its hover/focus
  // state) survives the refresh.
  await app.refreshChatHeadPresence(5);
  assert.equal(node("chat-head-info").children[0], head, "unchanged contact keeps the head element");

  // Presence flipped: exactly one swap, and the new contact lands.
  core.getContact = async () => ({ ...contact, online: true });
  await app.refreshChatHeadPresence(5);
  const fresh = node("chat-head-info").children[0];
  assert.notEqual(fresh, head, "changed presence swaps the head");
  assert.equal(fresh.chat.contact.online, true);
});

test("a bot's per-message sender name does not rename its 1:1 chat", async t => {
  const { app } = setup(t);
  app.state.chats = [{ id: 5, kind: "single", name: "Bridge", contactId: 9 }];
  const from = (name, authName) => ({ id: 9, bot: true, name, authName });
  // The bubble carries the relayed user's name; the contact's own authname
  // is unchanged, so the chat title must stay.
  app.applyBotNameFromSender(from("Ilya", "Bridge"));
  assert.equal(app.state.chats[0].name, "Bridge");
  // A real rename of the bot still lands.
  app.applyBotNameFromSender(from("Ilya", "Bridge v2"));
  assert.equal(app.state.chats[0].name, "Bridge v2");
});

test("a reopened 1:1 header is rebuilt with the contact even when the chat row already holds one", async t => {
  const { app, node, core } = setup(t);
  const contact = { name: "Alice", online: false, lastSeen: 100, avatar: null, bot: false, color: "#123456" };
  core.getContact = async () => ({ ...contact });
  // The list row kept the contact hydrated by an earlier open; the reopen
  // rendered the header from a fresh getChat result that carries none.
  app.state.chats = [{ id: 5, kind: "single", name: "Alice", contactId: 9, contact: { ...contact } }];
  app.state.activeChatId = 5;
  const head = node("chat-head-info").appendChild(node("chat-head"));
  head.chat = { id: 5, kind: "single", name: "Alice", contactId: 9 };
  app.state.activeChatHead = head;

  await app.refreshChatHeadPresence(5);
  const fresh = node("chat-head-info").children[0];
  assert.notEqual(fresh, head, "the contact-less header is replaced");
  assert.equal(fresh.chat.contact.lastSeen, 100, "the new header carries the contact");

  await app.refreshChatHeadPresence(5);
  assert.equal(node("chat-head-info").children[0], fresh, "now unchanged: no second swap");
});

test("refreshChatList keeps the Loop view live while the chat-list fetch is deferred", async t => {
  const { app, context, core, node } = setup(t);
  const calls = deferCalls(core, "getChatList");
  // The off screen is already up, so a Loop render stops at its first check
  // after asking whether local chat is on: that question is the probe.
  node(".side-view-rows").dataset.loopOff = "1";
  let renders = 0;
  context.p2pEnabled = () => { renders++; return false; };
  app.listView = "loop";
  await app.refreshChatList();
  await nextTurn();
  assert.equal(calls.length, 0, "the list is still not fetched off-view");
  assert.equal(renders, 1, "the Loop view re-rendered");
});

test("refreshChatList defers the fetch while another view owns the list, flushes on return (#678)", async t => {
  const { app, core, timers, node } = setup(t);
  const calls = deferCalls(core, "getChatList");
  node(".side-view-rows").dataset.loopOff = "1";
  app.listView = "loop";

  await app.refreshChatList();
  assert.equal(calls.length, 0, "no fetch for a view that does not render the list");

  app.setListView("chats");
  const draining = flushTimers(timers);
  await nextTurn();
  assert.equal(calls.length, 1, "the deferred fetch runs on return to the chats view");
  calls[0].resolve([chat("B")]);
  await draining;
});

test("a reorder is a pure move: untouched rows keep their exact elements", async t => {
  const { app, node } = setup(t);
  const mk = id => ({ id, kind: "single", name: `chat ${id}`, avatarColor: "#123456", lastMsg: "x", lastTs: 1, unread: 0, pinned: false, muted: false, archived: false, encrypted: true, draft: null, lastFrom: 0, lastState: 0 });
  app.state.chats = [mk(1), mk(2), mk(3)];
  app.listView = "chats";
  app.renderChatList();
  const list = node("chat-list");
  const before = [...list.children];
  assert.deepEqual(before.map(el => el.chat?.id), [1, 2, 3]);

  // A message in chat 3 bumps it to the top: the whole order flips.
  resetWriteBudget();
  app.state.chats = [mk(3), mk(1), mk(2)];
  app.renderChatList();
  const after = [...list.children];
  assert.deepEqual(after.map(el => el.chat?.id), [3, 1, 2]);
  // The rows did not rebuild and were not re-appended wholesale: every
  // element survives in its new position (a replaceChildren commit here
  // detached and re-attached all of them — the list visibly rerendered).
  assert.equal(after[0], before[2], "row 3 moved, same element");
  assert.equal(after[1], before[0], "row 1 untouched, same element");
  assert.equal(after[2], before[1], "row 2 untouched, same element");
  // The reorder is pure motion: two insertBefore moves, zero mounts, zero
  // wholesale teardown.
  assert.ok(elWrites.insertBefore >= 1 && elWrites.insertBefore <= 2, "the reorder moves rows instead of rebuilding (" + elWrites.insertBefore + " moves)");
  assert.equal(elWrites.appendChild, 0, "no rows mounted");
  assert.equal(elWrites.replaceChildren, 0, "no wholesale list teardown");
  assert.equal(elWrites.replaceWith, 0, "no rows rebuilt");
});

// Source pin (#678): the chat-list commit stays per-row — the wholesale
// replaceChildren(...items) commit detached and re-attached every row on
// any reorder (the whole list visibly rerendered).
test("renderChatList commits rows one by one (source pin)", () => {
  const source = readFileSync(new URL("../app/js/app.js", import.meta.url), "utf8");
  assert.ok(!source.includes("replaceChildren(...items)"), "the wholesale list commit is back — re-port the per-row commit");
  assert.ok(source.includes("list.insertBefore(el, ref)"), "per-row commit marker missing");
});
