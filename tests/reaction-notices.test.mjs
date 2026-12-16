import test from "node:test";
import assert from "node:assert/strict";
import { installChatViewGlobals, installFakeDocument, installFakeFrames } from "./helpers/fake-dom.mjs";
import { ReactionNotices, noticesEnabled, snippetFor } from "../app/js/reaction-notices.js";

installChatViewGlobals();
globalThis.localStorage = { _s: {}, getItem(k) { return this._s[k] ?? null; }, setItem(k, v) { this._s[k] = String(v); }, removeItem(k) { delete this._s[k]; } };

const store = (ls, acct = "A") => {
  try { return JSON.parse(ls.getItem(`velta-reaction-notices:${acct}`) || "{}"); } catch { return {}; }
};

test("syncFrom upserts one notice per actor+message, skipping self (#851)", () => {
  const n = new ReactionNotices("A");
  n.syncFrom(7, 11, "haha nice", { reactionsByContact: { 1: ["👍"], 5: ["😉"] }, names: { 5: "Mara" } });
  const list = n.noticesForChat(7);
  assert.equal(list.length, 1, "self (contact 1) never produces a notice");
  assert.deepEqual(list[0], { msgId: 11, chatId: 7, contactId: 5, name: "Mara", emoji: "😉", ts: list[0].ts, snippet: "haha nice" });
});

test("re-tap replaces the emoji and bumps ts; removal drops the notice", () => {
  const n = new ReactionNotices("A");
  n.syncFrom(7, 11, "haha", { reactionsByContact: { 5: ["😉"] }, names: { 5: "Mara" } });
  const before = n.noticesForChat(7)[0].ts;
  const changed = n.syncFrom(7, 11, "haha", { reactionsByContact: { 5: ["😂"] }, names: { 5: "Mara" } });
  assert.ok(changed, "emoji change counts as a change");
  const row = n.noticesForChat(7)[0];
  assert.equal(row.emoji, "😂");
  assert.ok(row.ts >= before);
  assert.ok(n.syncFrom(7, 11, "haha", { reactionsByContact: {}, names: {} }), "drop counts as a change");
  assert.deepEqual(n.noticesForChat(7), []);
  assert.equal(n.syncFrom(7, 11, "haha", { reactionsByContact: {}, names: {} }), false, "no-op is not a change");
});

test("persisted per account and reloaded on construction", () => {
  const n = new ReactionNotices("A");
  n.syncFrom(7, 11, "haha", { reactionsByContact: { 5: ["😉"] }, names: { 5: "Mara" } });
  assert.ok(store(globalThis.localStorage)["7"], "written under the account namespaced key");
  assert.equal(new ReactionNotices("B").noticesForChat(7).length, 0, "other accounts see nothing");
  assert.equal(new ReactionNotices("A").noticesForChat(7)[0].name, "Mara", "same account reloads");
});

test("cap prunes the oldest across chats", () => {
  const n = new ReactionNotices("C"); // own account: no cross-test pollution
  for (let i = 0; i < 110; i++) {
    n.syncFrom(1, i, `m${i}`, { reactionsByContact: { 5: ["👍"] }, names: { 5: "Mara" } });
    n.noticesForChat(1).at(-1).ts = i; // deterministic order: higher id = newer
  }
  const flat = Object.values(store(globalThis.localStorage, "C")).flat();
  assert.ok(flat.length <= 100, `capped at 100, got ${flat.length}`);
  assert.ok(!flat.some(x => x.msgId === 0), "oldest pruned first");
});

test("snippetFor: first line, 48 chars, file fallback", () => {
  assert.equal(snippetFor({ text: "one\ntwo" }), "one");
  assert.equal(snippetFor({ text: "x".repeat(60) }), "x".repeat(48) + "…");
  assert.equal(snippetFor({ text: "", fileName: "cat.jpg" }), "cat.jpg");
});

test("drawer switch gates the store and the rows", async (t) => {
  installFakeDocument();
  installFakeFrames();
  const { ChatView } = await import("../app/js/chat-view.js");
  const notice = { msgId: 11, chatId: 7, contactId: 5, name: "Mara", emoji: "😉", ts: 1, snippet: "haha nice" };
  const core = Object.assign(new EventTarget(), {
    accountId: "A", accountEpoch: 0,
    getChat: async () => ({ id: 7, kind: "single", unread: 0, encrypted: true }),
    getMessages: async () => ({ messages: [{ id: 11, chatId: 7, ts: 1, viewtype: "text", state: "sent", fromContact: { name: "Me" }, text: "haha nice" }], hasMore: false }),
    markRead: async () => {},
    reactionNotices: new ReactionNotices("A"),
  });
  const node = installFakeDocument();
  const timer = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (...args) => timer(...args).unref());
  window.__TAURI__ = null;
  const view = new ChatView(core, { onChatsChanged: () => {}, onForward: () => {} });
  view._createScroller = function () { this.vs = { stop() {}, setItems() {}, onItemHeightDidChange() {} }; };
  view.startLive = () => {};
  t.after(() => { view.close(); window.__TAURI__ = null; });
  core.reactionNotices.byChat.set(7, new Map([["11:5", notice]]));

  await view.open(7);
  const item = view.items.find(i => i.type === "notice");
  assert.ok(item, "notice item rides at the tail");
  assert.equal(item.key, "n11:5");
  const row = view._renderItem(item);
  assert.equal(row.dataset.noticeKey, "n11:5");
  assert.ok(!row.dataset.msgid, "no msgid on notice rows — jump targets stay unique");
  const name = row.querySelector(".svc-chip");
  const jump = row.querySelector(".notice-jump");
  assert.equal(name.textContent, "Mara");
  assert.ok(jump.textContent.includes("haha nice"));

  let jumped = null;
  view._jumpToMessage = (id) => { jumped = id; };
  jump.fire("click", { stopPropagation() {} });
  assert.equal(jumped, 11, "snippet click jumps to the message");

  // Drawer switch off: rows re-derive away.
  localStorage.setItem("velta-reaction-notices", "0");
  window.dispatchEvent(new Event("velta-reaction-notices-changed"));
  assert.ok(!view.items.some(i => i.type === "notice"), "no notice rows when off");
  assert.equal(noticesEnabled(), false);
  localStorage.removeItem("velta-reaction-notices");
});
