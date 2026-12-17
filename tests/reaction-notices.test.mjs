import test from "node:test";
import assert from "node:assert/strict";
import { installChatViewGlobals, installFakeDocument, installFakeFrames } from "./helpers/fake-dom.mjs";
import { ReactionNotices, noticesEnabled, snippetFor } from "../app/js/reaction-notices.js";

installChatViewGlobals();
globalThis.localStorage = { _s: {}, getItem(k) { return this._s[k] ?? null; }, setItem(k, v) { this._s[k] = String(v); }, removeItem(k) { delete this._s[k]; } };

const store = (ls, acct = "A") => {
  try { return JSON.parse(ls.getItem(`velta-reaction-notices:${acct}`) || "{}"); } catch { return {}; }
};

test("syncFrom upserts one notice per actor+message, including self (#873)", () => {
  const n = new ReactionNotices("A");
  n.syncFrom(7, 11, { reactionsByContact: { 1: ["👍"], 5: ["😉"] } });
  const list = n.noticesForChat(7);
  assert.equal(list.length, 2, "self (contact 1) produces a notice too");
  assert.deepEqual(list.find(r => r.contactId === 1), { msgId: 11, chatId: 7, contactId: 1, emoji: "👍", ts: list[0].ts });
  assert.deepEqual(list.find(r => r.contactId === 5), { msgId: 11, chatId: 7, contactId: 5, emoji: "😉", ts: list[1].ts });
  const raw = globalThis.localStorage.getItem("velta-reaction-notices:A");
  assert.ok(!raw.includes("name") && !raw.includes("snippet"));
});

test("emoji change bumps ts; the same emoji leaves the other reactor put", () => {
  const n = new ReactionNotices("A");
  n.syncFrom(7, 11, { reactionsByContact: { 5: ["😉"], 6: ["😂"] } });
  const now = Date.now();
  const rows = n.noticesForChat(7);
  rows.find(r => r.contactId === 5).ts = now - 2000;
  rows.find(r => r.contactId === 6).ts = now - 1000;
  const changed = n.syncFrom(7, 11, { reactionsByContact: { 5: ["😂"], 6: ["😂"] } });
  assert.ok(changed, "emoji change counts as a change");
  const after = n.noticesForChat(7);
  assert.equal(after.find(r => r.contactId === 6).ts, now - 1000, "unchanged emoji keeps its ts");
  assert.equal(after.find(r => r.contactId === 5).emoji, "😂");
  assert.ok(after.find(r => r.contactId === 5).ts > now - 1000);
  assert.ok(n.syncFrom(7, 11, { reactionsByContact: {} }), "drop counts as a change");
  assert.deepEqual(n.noticesForChat(7), []);
  assert.equal(n.syncFrom(7, 11, { reactionsByContact: {} }), false, "no-op is not a change");
});

test("persisted per account and reloaded on construction", () => {
  const n = new ReactionNotices("A");
  n.syncFrom(7, 11, { reactionsByContact: { 5: ["😉"] } });
  assert.ok(store(globalThis.localStorage)["7"], "written under the account namespaced key");
  assert.equal(new ReactionNotices("B").noticesForChat(7).length, 0, "other accounts see nothing");
  assert.equal(new ReactionNotices("A").noticesForChat(7)[0].emoji, "😉", "same account reloads");
});

test("expired rows and plaintext fields are dropped on load", () => {
  const old = Date.now() - 25 * 60 * 60 * 1000;
  localStorage.setItem("velta-reaction-notices:D", JSON.stringify({
    7: [
      { msgId: 1, chatId: 7, contactId: 5, name: "Mara", emoji: "😉", ts: old, snippet: "secret text" },
      { msgId: 2, chatId: 7, contactId: 5, emoji: "😂", ts: Date.now() },
    ],
  }));
  const n = new ReactionNotices("D");
  const list = n.noticesForChat(7);
  assert.equal(list.length, 1);
  assert.equal(list[0].msgId, 2);
  const raw = localStorage.getItem("velta-reaction-notices:D");
  assert.ok(!raw.includes("secret"));
  assert.ok(!raw.includes("Mara"));
  assert.ok(!raw.includes("snippet"));
});

test("cap prunes the oldest across chats", () => {
  const n = new ReactionNotices("C"); // own account: no cross-test pollution
  const base = Date.now();
  for (let i = 0; i < 110; i++) {
    n.syncFrom(1, i, { reactionsByContact: { 5: ["👍"] } });
    // Inside the day, so the cap (not the TTL) is what prunes. Higher id = newer.
    n.noticesForChat(1).at(-1).ts = base - (110 - i) * 1000;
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
  const notice = { msgId: 11, chatId: 7, contactId: 5, emoji: "😉", ts: Date.now() };
  const core = Object.assign(new EventTarget(), {
    accountId: "A", accountEpoch: 0,
    getChat: async () => ({ id: 7, kind: "single", unread: 0, encrypted: true }),
    getMessages: async () => ({ messages: [{ id: 11, chatId: 7, ts: 1, viewtype: "text", state: "sent", fromContact: { name: "Me" }, text: "haha nice" }], hasMore: false }),
    getContact: async () => ({ name: "Mara" }),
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
  await view._fillNoticeText();
  const item = view.items.find(i => i.type === "notice");
  assert.ok(item, "notice item rides at the tail");
  assert.equal(item.key, "n11:5");
  const row = view._renderItem(item);
  assert.equal(row.dataset.noticeKey, "n11:5");
  assert.ok(!row.dataset.msgid, "no msgid on notice rows — jump targets stay unique");
  const name = row.querySelector(".svc-chip");
  const jump = row.querySelector(".notice-jump");
  assert.equal(name.textContent, "Mara");
  assert.equal(jump.textContent, "a message");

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
