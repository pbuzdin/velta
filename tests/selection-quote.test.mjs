import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { installChatViewGlobals, installFakeDocument, installFakeFrames } from "./helpers/fake-dom.mjs";

// The floating "Reply" selection chip (#sel-quote-chip) is gone. Desktop
// mouse selections now arm that bubble's hover Reply pill as a fragment
// quote ("Reply with quote" → _setReplyFragment); with no selection the
// pill is a plain Reply (_setReply). Touch keeps the in-bubble "Select
// text" bar. The hover track itself is built lazily on a row's first
// pointerover (_ensureHoverTrack), not at render.

installChatViewGlobals();
const source = readFileSync(new URL("../app/js/chat-view.js", import.meta.url), "utf8");
const css = readFileSync(new URL("../app/css/main.css", import.meta.url), "utf8");
const stripped = source.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, " ");
const { ChatView } = await import("../app/js/chat-view.js");
const { closeAllPopups } = await import("../app/js/ui.js");

const message = (id, chatId = 7, overrides = {}) => ({
  id, chatId, from: 1, text: `message ${id}`, ts: 1700000000000,
  viewtype: "text", state: "sent", fromContact: { name: "Me" }, ...overrides,
});
const page = (...messages) => ({ messages, hasMore: true });

function setup(t) {
  const node = installFakeDocument();
  installFakeFrames();
  const timer = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (...args) => timer(...args).unref());
  window.__TAURI__ = null;
  const core = Object.assign(new EventTarget(), {
    accountId: "A", accountEpoch: 0,
    getChat: async id => ({ id, kind: "single", unread: 0, encrypted: true }),
    getMessages: async id => page(message(10, id)),
    markRead: async () => {},
  });
  const view = new ChatView(core, { onChatsChanged: () => {}, onForward: () => {} });
  view._createScroller = function () {
    this.vs = { stop() {}, setItems() {}, onItemHeightDidChange() {} };
  };
  view.startLive = () => {};
  // The fake DOM has no Node.contains; the selection tracker walks parents.
  view.listEl.contains = el => {
    for (let p = el; p; p = p.parent) if (p === view.listEl) return true;
    return false;
  };
  t.after(() => { view.close(); closeAllPopups(); window.__TAURI__ = null; });
  return { view, core, node };
}

// The fake DOM keeps innerHTML as a string, so a rendered row has no
// queryable .bubble child — mount a real one (the hardening tests build
// their rows the same way).
function mountBubble(row) {
  const bubble = document.createElement("div");
  bubble.className = "bubble";
  const text = document.createElement("div");
  text.className = "msg-text";
  bubble.append(text);
  row.append(bubble);
  return bubble;
}

// A live selection of `text` anchored in the row's .msg-text.
function installSelection(t, textNode, text) {
  const prevSel = window.getSelection;
  window.getSelection = () => ({
    isCollapsed: !text,
    rangeCount: text ? 1 : 0,
    toString: () => text,
    getRangeAt: () => ({ startContainer: textNode }),
    removeAllRanges() {},
  });
  t.after(() => { window.getSelection = prevSel; });
}

test("no floating selection chip remains in the app or its styles", () => {
  for (const gone of ["sel-quote-chip", "_updateSelChip", "_pendingQuoteSel", "_selChip", "_bindSelectionQuote"]) {
    assert.equal(source.includes(gone), false, `chat-view.js still mentions ${gone}`);
    assert.equal(css.includes(gone), false, `main.css still mentions ${gone}`);
  }
});

test("freshly rendered rows carry no hover track; the first hover builds it", async t => {
  const { view, node } = setup(t);
  await view.open(7);
  const row = view._renderItem(view.msgIndex.get(10));
  mountBubble(row);
  node("history").appendChild(row);
  assert.equal(row.querySelector(".msg-hover-reply-track"), null, "render builds no per-bubble buttons");

  const track = view._ensureHoverTrack(row);
  assert.ok(track, "the first hover builds the track");
  assert.equal(track.parent, row.querySelector(".bubble"), "the track rides the bubble");
  const acts = track.children.map(b => b.dataset.hoverAct);
  assert.deepEqual(acts, ["reply", "more"], "Reply pill first, ⋮ chip second");
  assert.equal(view._ensureHoverTrack(row), track, "a mounted track is reused, not rebuilt");

  // The delegated pointerover listener in _createScroller is the only
  // creation path wired to hover.
  const over = stripped.indexOf('addEventListener("pointerover"');
  assert.ok(over !== -1 && stripped.indexOf("this._ensureHoverTrack(row)", over) > over,
    "the list pointerover listener builds the track");
});

test("no track while multi-select or Select-text mode owns the rows", async t => {
  const { view, node } = setup(t);
  await view.open(7);
  const row = view._renderItem(view.msgIndex.get(10));
  mountBubble(row);
  node("history").appendChild(row);

  view.selection.add(10);
  assert.equal(view._ensureHoverTrack(row), null, "selection mode builds no track");
  view.selection.clear();
  view._textSelect = { row };
  assert.equal(view._ensureHoverTrack(row), null, "Select-text mode builds no track");
  view._textSelect = null;
  assert.ok(view._ensureHoverTrack(row));
});

test("read-only chats get a track with only the ⋮ chip", async t => {
  const { view, node } = setup(t);
  await view.open(7);
  view.readOnly = true;
  const row = view._renderItem(view.msgIndex.get(10));
  mountBubble(row);
  node("history").appendChild(row);
  const track = view._ensureHoverTrack(row);
  assert.deepEqual(track.children.map(b => b.dataset.hoverAct), ["more"]);
});

test("an in-bubble selection turns the hover Reply into a fragment quote", async t => {
  const { view, node } = setup(t);
  await view.open(7);
  const row = view._renderItem(view.msgIndex.get(10));
  mountBubble(row);
  node("history").appendChild(row);
  const track = view._ensureHoverTrack(row);
  const pill = track.children[0];
  assert.equal(pill.title, "Reply");

  const text = row.querySelector(".msg-text");
  installSelection(t, text, "  message   10 ");
  view._updateQuoteSel();
  assert.deepEqual(view._quoteSel, { msgId: 10, fragment: "message 10" },
    "the tracker remembers the bubble and the normalized fragment");
  assert.equal(pill.title, "Reply with quote", "the mounted pill relabels live");

  await row.fire("click", { target: pill, stopPropagation() {} });
  assert.equal(view.replyFragment, "message 10", "the click quotes the selected span");
  assert.equal(view.replyTo.id, 10);

  // Selection collapses: the pill returns to a plain Reply.
  window.getSelection = () => ({ isCollapsed: true, rangeCount: 0, toString: () => "" });
  view._updateQuoteSel();
  assert.equal(view._quoteSel, null);
  assert.equal(pill.title, "Reply");
  await row.fire("click", { target: pill, stopPropagation() {} });
  assert.equal(view.replyFragment, null, "no selection: the plain Reply path");
  assert.equal(view.replyTo.id, 10);
});

test("a selection in another bubble does not quote this one", async t => {
  const { view, node } = setup(t);
  await view.open(7);
  const row = view._renderItem(view.msgIndex.get(10));
  mountBubble(row);
  node("history").appendChild(row);
  const track = view._ensureHoverTrack(row);

  view._quoteSel = { msgId: 999, fragment: "elsewhere" };
  assert.equal(track.children[0].title, "Reply");
  await row.fire("click", { target: track.children[0], stopPropagation() {} });
  assert.equal(view.replyFragment, null, "the pill replies plainly to its own bubble");
  assert.equal(view.replyTo.id, 10);
});

test("the selection tracker stays idle while the Select-text bar is up", async t => {
  const { view, node } = setup(t);
  await view.open(7);
  const row = view._renderItem(view.msgIndex.get(10));
  mountBubble(row);
  node("history").appendChild(row);
  const text = row.querySelector(".msg-text");
  installSelection(t, text, "message");
  view._textSelect = { row, target: text };
  view._updateQuoteSel();
  assert.equal(view._quoteSel, null, "the in-bubble bar owns the fragment quote");
});

test("touch keeps its fragment-quote path (in-bubble Select-text Reply)", () => {
  assert.match(stripped, /_offerSelectText\(\)/);
  const selFlow = stripped.indexOf("_textSelect = { row, target, bar, exit };");
  assert.ok(selFlow !== -1, "select-text flow intact");
});
