import test from "node:test";
import assert from "node:assert/strict";
import { installChatViewGlobals, installFakeDocument, installFakeFrames } from "./helpers/fake-dom.mjs";

// Entering selection mode on already-mounted rows inserts the checkbox in
// place (_applySelectionUI). It must land beside the message — the position
// the fresh-render path builds — never at the row top: a prepend puts it on
// the 100%-wide day chip's line, the chip wraps below it, and the checkmark
// floats over the previous message while the row grows past the scroller's
// height cache (device report 2026-12-30, "checkmark rendered in other row").

installChatViewGlobals();
const { ChatView } = await import("../app/js/chat-view.js");
const { closeAllPopups } = await import("../app/js/ui.js");

function setup(t) {
  installFakeDocument();
  installFakeFrames();
  const core = Object.assign(new EventTarget(), {
    accountId: "A", accountEpoch: 0,
    getChat: async id => ({ id, kind: "group", unread: 0, encrypted: true }),
    getMessages: async () => ({ messages: [], hasMore: false }),
    markRead: async () => {},
  });
  const view = new ChatView(core, { onChatsChanged: () => {}, onForward: () => {} });
  view._createScroller = function () {
    this.vs = { stop() {}, setItems() {}, onItemHeightDidChange() {} };
  };
  view.startLive = () => {};
  t.after(() => { view.close(); closeAllPopups(); window.__TAURI__ = null; });
  return view;
}

const el = (tag, className) => {
  const n = document.createElement(tag);
  if (className) n.className = className;
  return n;
};

test("day-first row: checkbox lands after the day chip, not above it", (t) => {
  const view = setup(t);
  const row = el("div", "msg-row");
  row.dataset.msgid = "10";
  const chip = el("time", "day-chip");
  const bubble = el("div", "bubble");
  row.append(chip, bubble);
  view.listEl.append(row);

  view.selection.add(10);
  view._applySelectionUI();

  assert.equal(row.classList.contains("selectable"), true);
  const cb = row.querySelector(".msg-checkbox");
  assert.ok(cb, "checkbox inserted");
  assert.equal(row.children[0], chip);
  assert.equal(row.children[1], cb);
  assert.equal(row.children[2], bubble);
});

test("group row: checkbox precedes the avatar and bubble", (t) => {
  const view = setup(t);
  const row = el("div", "msg-row");
  row.dataset.msgid = "11";
  const chip = el("time", "day-chip");
  const avatar = el("velta-avatar", "");
  const bubble = el("div", "bubble");
  row.append(chip, avatar, bubble);
  view.listEl.append(row);

  view.selection.add(11);
  view._applySelectionUI();

  const cb = row.querySelector(".msg-checkbox");
  assert.deepEqual(row.children, [chip, cb, avatar, bubble]);
});

test("plain out row: checkbox stays beside the bubble", (t) => {
  const view = setup(t);
  const row = el("div", "msg-row out");
  row.dataset.msgid = "12";
  const bubble = el("div", "bubble");
  row.append(bubble);
  view.listEl.append(row);

  view.selection.add(12);
  view._applySelectionUI();

  const cb = row.querySelector(".msg-checkbox");
  assert.deepEqual(row.children, [cb, bubble]);
});

test("service wrap: checkbox goes into the inner row, not above the day chip", (t) => {
  const view = setup(t);
  const wrap = el("div", "msg-row day-first");
  wrap.dataset.msgid = "13";
  const chip = el("time", "day-chip");
  const inner = el("div", "msg-row");
  const service = el("div", "service-msg");
  inner.append(service);
  wrap.append(chip, inner);
  view.listEl.append(wrap);

  view.selection.add(13);
  view._applySelectionUI();

  const cb = inner.querySelector(".msg-checkbox");
  assert.ok(cb, "checkbox inside the inner row");
  assert.deepEqual(inner.children, [cb, service]);
  assert.equal(wrap.querySelector(".msg-checkbox") === cb, true);
});

test("out row with group-call avatar inside bubble: anchor is a direct child (no NotFoundError)", (t) => {
  const view = setup(t);
  const row = el("div", "msg-row out");
  row.dataset.msgid = "14";
  const bubble = el("div", "bubble");
  const card = el("div", "msg-groupcall");
  const head = el("div", "gc-head");
  const nestedAvatar = el("velta-avatar", "");
  head.append(nestedAvatar);
  card.append(head);
  bubble.append(card);
  row.append(bubble);
  view.listEl.append(row);

  view.selection.add(14);
  assert.doesNotThrow(() => view._applySelectionUI());

  const cb = row.querySelector(".msg-checkbox");
  assert.deepEqual(row.children, [cb, bubble]);
  assert.equal(card.querySelector("velta-avatar"), nestedAvatar);
  assert.equal(nestedAvatar.parent, head);
});

test("fake-dom insertBefore rejects a reference node that is not a direct child", () => {
  installFakeDocument();
  const parent = el("div", "");
  const other = el("div", "");
  const child = el("div", "");
  other.append(child);
  assert.throws(() => parent.insertBefore(el("input", "msg-checkbox"), child), /NotFoundError/);
  parent.insertBefore(child, null); // null reference appends, as in DOM
  assert.deepEqual(parent.children, [child]);
});
