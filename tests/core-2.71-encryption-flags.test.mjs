// Core 2.71.0 (chatmail/core#9006) removed the unencrypted-message APIs:
// ChatListItem/FullChat/BasicChat.isEncrypted and Message.showPadlock are gone.
// Every chat is encrypted now, so a missing flag must count as encrypted
// (no open-lock "Not encrypted" badge on 1:1 chats, message info "Encrypted").
import test from "node:test";
import assert from "node:assert/strict";

const mem = new Map();
globalThis.localStorage ??= {
  getItem: k => mem.get(k) ?? null,
  setItem: (k, v) => mem.set(k, String(v)),
  removeItem: k => mem.delete(k),
};
const { JsonRpcCore } = await import("../app/js/rpc-core.js");

const core = new JsonRpcCore({});
core.accountId = 3;
const item = extra => ({ kind: "ChatListItem", id: 10, name: "Ann", chatType: "Single", dmChatContact: 12, ...extra });

test("chat list: a missing isEncrypted counts as encrypted (core 2.71)", () => {
  assert.equal(core._mapChatListItem(item({})).encrypted, true);
});

test("chat list: older cores keep their explicit flag", () => {
  assert.equal(core._mapChatListItem(item({ isEncrypted: true })).encrypted, true);
  assert.equal(core._mapChatListItem(item({ isEncrypted: false })).encrypted, false);
});

test("basic chat fallback: a missing isEncrypted counts as encrypted", async () => {
  const c = new JsonRpcCore({});
  c.accountId = 3;
  c._call = async method => {
    if (method === "get_basic_chat_info") return { id: 10, name: "Ann", chatType: "Group" };
    if (method === "get_fresh_msg_cnt") return 0;
    throw new Error("unavailable");
  };
  c.getChatListItems = async () => null;
  const chat = await c._getChatOnce(10);
  assert.equal(chat.encrypted, true);
});
