import test from "node:test";
import assert from "node:assert/strict";
import { installChatViewGlobals, installFakeDocument, installFakeFrames } from "./helpers/fake-dom.mjs";

// Regression tests for chat history chronology inversion under core #479
// ("Sync latest messages first"): a newer message (e.g. Dec 28 09:01, id 500)
// arrives before an older backfilled message (Dec 27, id 501). Live updates
// must never append the older message below the newer one.

installChatViewGlobals();
globalThis.localStorage = {
  _s: {},
  getItem(k) { return this._s[k] ?? null; },
  setItem(k, v) { this._s[k] = String(v); },
  removeItem(k) { delete this._s[k]; },
};
const { ChatView } = await import("../app/js/chat-view.js");
const { closeAllPopups } = await import("../app/js/ui.js");

const DEC26 = Date.UTC(2026, 11, 26, 12, 0, 0);
const DEC27 = Date.UTC(2026, 11, 27, 14, 0, 0);
const DEC28 = Date.UTC(2026, 11, 28, 9, 1, 0);

const msg = (id, ts, text = `msg ${id}`) => ({
  id, chatId: 7, from: 0, text, ts,
  viewtype: "text", state: "in_seen", fromContact: { name: "Bot" },
});

function setup(t, initial, { hasMore = false } = {}) {
  installFakeDocument();
  installFakeFrames();
  const timer = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (...args) => timer(...args).unref());
  window.__TAURI__ = null;
  let stored = [...initial];
  const core = Object.assign(new EventTarget(), {
    accountId: "A", accountEpoch: 0,
    getChat: async id => ({ id, kind: "group", unread: 0, encrypted: true }),
    getMessages: async () => ({ messages: [...stored], hasMore, hasNewer: false }),
    getFirstUnreadMessageId: async () => null,
    markRead: async () => {},
    markSeen: async () => {},
  });
  const view = new ChatView(core, { onChatsChanged: () => {}, onForward: () => {} });
  view.tailRefetchGapMs = 0;
  view._createScroller = function () {
    this.vs = { stop() {}, setItems() {}, onItemHeightDidChange() {} };
  };
  view.startLive = () => {};
  t.after(() => { view.close(); closeAllPopups(); window.__TAURI__ = null; });
  return { view, core, setStored: list => { stored = list; } };
}

test("onIncoming: backfilled Dec 27 message with higher id sorts before Dec 28 09:01 and updates day chips", async t => {
  const dec28 = msg(500, DEC28, "09:01");
  const dec27 = msg(501, DEC27, "WebPreview Bot TL;DR");
  const { view } = setup(t, [dec28], { hasMore: false });

  assert.equal(await view.open(7), true);
  view.onIncoming(7, dec27);
  view.flushArrivals();

  assert.deepEqual(view.items.map(i => i.msg.id), [501, 500]);
  assert.equal(view.items[0].dayFirst, true, "Dec 27 starts its day");
  assert.equal(view.items[1].dayFirst, true, "Dec 28 starts its own day after Dec 27");
});

test("onIncoming: backfilled message older than a paged window waits for _loadOlder instead of appending to bottom", async t => {
  const dec28a = msg(499, DEC28 - 60_000);
  const dec28b = msg(500, DEC28);
  const dec27 = msg(501, DEC27);
  const { view } = setup(t, [dec28a, dec28b], { hasMore: true });

  assert.equal(await view.open(7), true);
  view.onIncoming(7, dec27);
  view.flushArrivals();

  assert.deepEqual(view.items.map(i => i.msg.id), [499, 500], "older-than-window row is not appended to tail");
});

test("onMsgsChanged: backfilled Dec 27 message inside tail inserts chronologically and does not falsely delete older high-id rows", async t => {
  const dec26 = msg(499, DEC26);
  const dec28 = msg(500, DEC28, "09:01");
  const dec27 = msg(501, DEC27, "WebPreview Bot TL;DR");
  const { view, setStored } = setup(t, [dec26, dec28], { hasMore: false });

  assert.equal(await view.open(7), true);
  setStored([dec26, dec27, dec28]);
  await view.onMsgsChanged(7, { fresh: true });

  assert.deepEqual(view.items.map(i => i.msg.id), [499, 501, 500]);
  assert.deepEqual(view.items.map(i => i.dayFirst), [true, true, true]);
});

test("40 late bursts merge into (ts, id) order and keep every dayFirst flag consistent", async t => {
  const base = Date.UTC(2026, 11, 20, 6, 0, 0);
  const initial = [];
  for (let i = 0; i < 400; i++) initial.push(msg(1000 + i * 3, base + i * 600_000));
  const { view } = setup(t, initial, { hasMore: false });
  assert.equal(await view.open(7), true);

  const expected = [...initial];
  for (let burst = 0; burst < 40; burst++) {
    const batch = [];
    for (let n = 0; n < 3; n++) {
      const m = msg(50000 + burst * 10 + n, base + ((burst * 7 + n * 13) % 380) * 600_000 + n);
      batch.push(m);
      expected.push(m);
    }
    if (burst % 5 === 0) batch.reverse();
    const got = view._mergeChronoMessages(batch);
    assert.equal(got.length, 3);
    expected.sort((a, b) => (a.ts - b.ts) || (a.id - b.id));
    assert.deepEqual(view.items.map(i => i.msg.id), expected.map(m => m.id), `burst ${burst} order`);

    let prevDay = null;
    for (const it of view.items) {
      const dk = new Date(it.msg.ts).toDateString();
      assert.equal(it.dayKey, dk);
      assert.equal(it.dayFirst, dk !== prevDay, `dayFirst on msg ${it.msg.id} at burst ${burst}`);
      prevDay = dk;
    }
  }
});

test("late merge breaks equal timestamps by id and puts same-id existing row first", () => {
  const ts = DEC28;
  const existing = [
    { type: "msg", key: "m1", msg: msg(10, ts), dayKey: new Date(ts).toDateString(), dayFirst: true },
    { type: "msg", key: "m3", msg: msg(30, ts), dayKey: new Date(ts).toDateString(), dayFirst: false },
  ];
  const a = { ...msg(20, ts), tag: "new" };
  const view = Object.create(ChatView.prototype);
  Object.assign(view, {
    items: existing, hasMore: false, msgIndex: new Map(), _rowCache: new Map(), _rowSigCache: new Map(),
    _firstUnreadId: null, readMarkerId: null, _unreadIds: new Set(), _replyCounts: new Map(),
    chat: null, listEl: { querySelector: () => null }, thread: null,
  });
  view._insertItems = () => {};
  view._scheduleCoreReplyRefresh = () => {};
  view._mergeChronoMessages([a, msg(15, ts)]);
  assert.deepEqual(view.items.map(i => i.msg.id), [10, 15, 20, 30]);
  assert.deepEqual(view.items.map(i => i.dayFirst), [true, false, false, false]);
});
