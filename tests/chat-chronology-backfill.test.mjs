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
