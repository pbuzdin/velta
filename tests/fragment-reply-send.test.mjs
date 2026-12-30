import test from "node:test";
import assert from "node:assert/strict";
import { installChatViewGlobals, installFakeDocument, installFakeFrames } from "./helpers/fake-dom.mjs";
import { JsonRpcCore } from "../app/js/rpc-core.js";

installChatViewGlobals();
const { ChatView } = await import("../app/js/chat-view.js");
const { closeAllPopups } = await import("../app/js/ui.js");

const message = (id, chatId = 7, overrides = {}) => ({
  id, chatId, from: 1, text: `message ${id}`, ts: 1700000000000,
  viewtype: "text", state: "sent", fromContact: { name: "Bob" }, ...overrides,
});

async function setup(t) {
  installFakeDocument();
  installFakeFrames();
  const timer = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (...args) => timer(...args).unref());
  window.__TAURI__ = null;
  const sent = [];
  const core = Object.assign(new EventTarget(), {
    accountId: "A", accountEpoch: 0,
    getChat: async id => ({ id, kind: "single", unread: 0, encrypted: true }),
    getMessages: async () => ({ messages: [message(10)], hasMore: true }),
    markRead: async () => {},
    sendMessage: async (chatId, data) => {
      sent.push({ chatId, ...data });
      return message(999, chatId, { text: data.text });
    },
    setChatFlags: async () => {},
  });
  const view = new ChatView(core, { onChatsChanged: () => {}, onForward: () => {} });
  view._createScroller = function () {
    this.vs = { stop() {}, setItems() {}, onItemHeightDidChange() {} };
  };
  view.startLive = () => {};
  await view.open(7);
  t.after(() => { view.close(); closeAllPopups(); window.__TAURI__ = null; });
  return { view, core, sent };
}

function installSelection(t, textNode, text) {
  const prevSel = window.getSelection;
  window.getSelection = () => ({
    isCollapsed: !text, rangeCount: text ? 1 : 0, toString: () => text || "",
    getRangeAt: () => ({ startContainer: textNode, commonAncestorContainer: textNode }),
    removeAllRanges() {},
  });
  t.after(() => { window.getSelection = prevSel; });
}

function mountTextRow(view, id, text) {
  const row = document.createElement("div");
  row.className = "msg-row";
  row.dataset.msgid = String(id);
  const bubble = document.createElement("div");
  bubble.className = "bubble";
  const t = document.createElement("div");
  t.className = "msg-text";
  t.textContent = text;
  bubble.append(t);
  row.append(bubble);
  view.listEl.append(row);
  return row;
}

test("select-text bar Reply then _send sends fragment via native quotedText, not > body lines", async (t) => {
  const { view, sent } = await setup(t);
  const row = mountTextRow(view, 10, "hello there friend");
  view._enterBubbleTextSelection(row);
  installSelection(t, row.querySelector(".msg-text"), "there");
  const replyBtn = row.querySelector(".msg-select-bar").children.find(b => b.textContent === "Reply");
  await replyBtn.fire("click", { preventDefault() {}, stopPropagation() {} });
  assert.equal(view.replyFragment, "there");

  const input = document.getElementById("composer-input");
  input.value = "my reply";
  await view._send();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].quotedText, "there", "fragment rides native quotedText");
  assert.equal(sent[0].quoteId, null);
  assert.equal(sent[0].text, "my reply", "body is clean reply text, fragment rides native m.quote");
  assert.equal(view.replyFragment, null, "fragment consumed on send");
});

test("hover pill fragment Reply then _send sends native quotedText; plain Reply sends quoteId", async (t) => {
  const { view, sent } = await setup(t);
  view._setReplyFragment(10, "there");
  const input = document.getElementById("composer-input");
  input.value = "my reply";
  await view._send();
  assert.deepEqual(sent[0], { chatId: 7, text: "my reply", quoteId: null, quoteText: null, quotedText: "there" });

  const item = view.msgIndex.get(10);
  view._setReply(item);
  input.value = "full reply";
  await view._send();
  assert.equal(sent[1].quoteId, 10);
  assert.equal(sent[1].quotedText, null);
  assert.equal(sent[1].text, "full reply");
});

test("rpc-core.sendMessage sends quotedText in send_msg MessageData (both casings, no quoted_message_id)", async () => {
  const core = new JsonRpcCore({});
  const calls = [];
  core._call = async (method, ...args) => {
    calls.push([method, ...args]);
    if (method === "send_msg") return 555;
    if (method === "get_message") return { id: 555, chatId: 7, text: args[1], viewtype: "Text", state: 20, fromId: 1, timestamp: 1700000000 };
    return null;
  };
  core._waitForPreparedMessage = async () => ({ id: 555, chatId: 7, text: "my reply", viewtype: "Text", state: 20, fromId: 1, timestamp: 1700000000 });
  await core.sendMessage(7, { text: "my reply", quotedText: "there" });
  const sendCall = calls.find(c => c[0] === "send_msg");
  assert.ok(sendCall, "send_msg called");
  const data = sendCall[3];
  assert.equal(data.text, "my reply");
  assert.equal(data.quotedText, "there");
  assert.equal(data.quoted_text, "there");
  assert.equal(data.quotedMessageId, null);
});
