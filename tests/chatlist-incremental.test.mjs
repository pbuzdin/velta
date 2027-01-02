import test from "node:test";
import assert from "node:assert/strict";
import { JsonRpcCore } from "../app/js/rpc-core.js";

// Issue #25: the chat list refreshes incrementally — rpc-core exposes the
// cheap entry list and per-id items separately, and surfaces the core's
// fine-grained ChatlistChanged / ChatlistItemChanged events.

const listItem = (id, name) => ({ kind: "ChatListItem", id, name, summaryText1: "", summaryText2: "" });

function probe(items) {
  const calls = [];
  class Probe extends JsonRpcCore {
    async _call(method, ...args) {
      calls.push([method, ...args]);
      if (method === "get_chatlist_entries") return args[1] === 1 ? [30, 31] : [3, 1, 2];
      if (method === "get_chatlist_items_by_entries") {
        return Object.fromEntries(args[1].filter(id => items[id]).map(id => [String(id), items[id]]));
      }
      return null;
    }
  }
  const core = new Probe();
  core.accountId = 7;
  return { core, calls };
}

test("getChatListIds returns entry ids only — no item fetch (archived count)", async () => {
  const { core, calls } = probe({});
  assert.deepEqual(await core.getChatListIds({ archived: true }), [30, 31]);
  assert.deepEqual(calls, [["get_chatlist_entries", 7, 1, null, null]]);
});

test("getChatListItems fetches just the requested ids; non-chat entries map to null", async () => {
  const { core, calls } = probe({ 2: listItem(2, "two"), 5: { kind: "ArchiveLink" }, 6: { kind: "Error", error: "x" } });
  const got = await core.getChatListItems([2, 5, 6, 9]);
  assert.deepEqual(calls, [["get_chatlist_items_by_entries", 7, [2, 5, 6, 9]]]);
  assert.equal(got.get(2).name, "two");
  assert.deepEqual([got.get(5), got.get(6), got.get(9)], [null, null, null]);
  assert.equal((await core.getChatListItems([])).size, 0);
  assert.equal(calls.length, 1, "no RPC for an empty id list");
});

test("getChatList keeps the core's entry order on top of ids + items", async () => {
  const { core } = probe({ 1: listItem(1, "one"), 2: listItem(2, "two"), 3: listItem(3, "three") });
  assert.deepEqual((await core.getChatList()).map(c => c.name), ["three", "one", "two"]);
});

test("getChatList uses get_chatlist_all in one call — no page pre-call, no missing batch", async () => {
  const calls = [];
  class Probe extends JsonRpcCore {
    async _call(method, ...args) {
      calls.push([method, ...args]);
      if (method === "get_chatlist_all") {
        return {
          ids: [3, 1, 9],
          items: { 3: listItem(3, "three"), 1: listItem(1, "one"), 9: { kind: "ArchiveLink" } },
        };
      }
      return null;
    }
  }
  const core = new Probe();
  core.accountId = 7;
  assert.deepEqual((await core.getChatList({ archived: true })).map(c => c.name), ["three", "one"]);
  assert.deepEqual(calls, [["get_chatlist_all", 7, 1, null, null]]);
});

test("getChatList batch-loads rows missing from get_chatlist_all items defensively", async () => {
  const calls = [];
  class Probe extends JsonRpcCore {
    async _call(method, ...args) {
      calls.push([method, ...args]);
      if (method === "get_chatlist_all") {
        return {
          ids: [3, 1, 2, 8],
          items: {
            3: listItem(3, "three"),
            8: { kind: "ArchiveLink" },
          },
        };
      }
      if (method === "get_chatlist_items_by_entries") {
        return { 1: listItem(1, "one"), 2: listItem(2, "two") };
      }
      return null;
    }
  }
  const core = new Probe();
  core.accountId = 7;
  const list = await core.getChatList({});
  assert.deepEqual(list.map(c => c.name), ["three", "one", "two"]);
  assert.deepEqual(list.map(c => c.id), [3, 1, 2]);
  assert.deepEqual(calls, [
    ["get_chatlist_all", 7, null, null, null],
    ["get_chatlist_items_by_entries", 7, [1, 2]],
  ], "ArchiveLink already in items is not refetched; only missing ids batched");
});

test("getChatList does not refetch error rows from get_chatlist_all", async () => {
  const calls = [];
  class Probe extends JsonRpcCore {
    async _call(method, ...args) {
      calls.push([method, ...args]);
      if (method === "get_chatlist_all") {
        return {
          ids: [3, 6],
          items: { 3: listItem(3, "three"), 6: { kind: "Error", id: 6, error: "boom" } },
        };
      }
      return null;
    }
  }
  const core = new Probe();
  core.accountId = 7;
  assert.deepEqual((await core.getChatList()).map(c => c.id), [3]);
  assert.deepEqual(calls, [["get_chatlist_all", 7, null, null, null]]);
});

test("getChatList falls back to entries + plain batch (no get_chatlist_page) when get_chatlist_all is missing", async () => {
  const { core, calls } = probe({ 1: listItem(1, "one"), 2: listItem(2, "two"), 3: listItem(3, "three") });
  core._call = async (method, ...args) => {
    calls.push([method, ...args]);
    if (method === "get_chatlist_all") throw new Error("Unexpected RPC: get_chatlist_all");
    if (method === "get_chatlist_entries") return [3, 1, 2];
    if (method === "get_chatlist_items_by_entries") {
      return { 1: listItem(1, "one"), 2: listItem(2, "two"), 3: listItem(3, "three") };
    }
    return null;
  };
  assert.deepEqual((await core.getChatList()).map(c => c.name), ["three", "one", "two"]);
  assert.deepEqual((await core.getChatList()).map(c => c.id), [3, 1, 2]);
  assert.equal(calls.filter(c => c[0] === "get_chatlist_all").length, 1, "missing method is remembered");
  assert.equal(calls.filter(c => c[0] === "get_chatlist_page").length, 0, "never probes 50-item page for full list");
  assert.equal(calls.filter(c => c[0] === "get_chatlist_entries").length, 2);
});

test("getChatList does not fall back on real RPC failure from get_chatlist_all", async () => {
  const core = new JsonRpcCore();
  core.accountId = 7;
  core._call = async () => { throw new Error("database locked"); };
  await assert.rejects(() => core.getChatList({}), /database locked/);
  assert.equal(core._noChatListAll, undefined, "transient failure does not stick method-missing flag");
});

test("ChatlistChanged / ChatlistItemChanged surface as chat-list events (and still invalidate)", async () => {
  const { core } = probe({});
  assert.equal(core.chatlistEvents, true);
  const seen = [];
  for (const name of ["chatlist-changed", "chatlist-item-changed", "chat-updated"]) {
    core.addEventListener(name, e => seen.push([name, { ...e.detail }]));
  }
  await core._handleCoreEvent({ kind: "ChatlistChanged" }, 7);
  await core._handleCoreEvent({ kind: "ChatlistItemChanged", chatId: 12 }, 7);
  await core._handleCoreEvent({ kind: "ChatlistItemChanged", chatId: null }, 7);
  await core._handleCoreEvent({ kind: "ChatlistItemChanged", chatId: 13 }, 8); // other account
  assert.deepEqual(seen, [
    ["chatlist-changed", {}],
    ["chat-updated", { chatId: 0 }],
    ["chatlist-item-changed", { chatId: 12 }],
    ["chat-updated", { chatId: 12 }],
    ["chatlist-item-changed", { chatId: 0 }],
    ["chat-updated", { chatId: 0 }],
  ]);
});

test("getChat fetches just that chat's item, never the whole list (#25)", async () => {
  const { core, calls } = probe({ 2: listItem(2, "two") });
  const chat = await core.getChat(2);
  assert.equal(chat.name, "two");
  assert.deepEqual(calls, [["get_chatlist_items_by_entries", 7, [2]]]);
});

test("getChat falls back to get_basic_chat_info when there is no chatlist item", async () => {
  const calls = [];
  class Probe extends JsonRpcCore {
    async _call(method, ...args) {
      calls.push(method);
      if (method === "get_chatlist_items_by_entries") return { 5: { kind: "Error", error: "gone" } };
      if (method === "get_basic_chat_info") return { name: "basic", chatType: "Group" };
      if (method === "get_fresh_msg_cnt") return 3;
      return null;
    }
  }
  const core = new Probe();
  core.accountId = 7;
  const chat = await core.getChat(5);
  assert.equal(chat.name, "basic");
  assert.equal(chat.unread, 3);
  assert.ok(!calls.includes("get_chatlist_entries"), "no full list load");
});
