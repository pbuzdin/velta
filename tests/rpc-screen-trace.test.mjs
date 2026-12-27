// Pins the RPC round-trip counts the #799 screen tracer reports, per scenario
// and mode, against the real JsonRpcCore. "new" = the core implements
// get_chatlist_page / get_chat_history_page; "old" = both answer -32601
// "Method not found" and the client falls back (rpc-core.js:1770 / 1944).
// Counts are exact sequences of outgoing methods through the fake transport,
// so they double as the assertion the task asks for: new mode never sends
// get_message_ids for the chat-open scenario and never sends
// get_chatlist_entries for the full chat-list load.
import test from "node:test";
import assert from "node:assert/strict";
import { runScenario, makeChatWorld, makeMessageWorld } from "../tools/rpc-screen-trace.mjs";

const chats200 = makeChatWorld(200);
const chats5000 = makeChatWorld(5000);
const msgs = makeMessageWorld(50_000);

test("chat-list full load, new mode: exactly one get_chatlist_page", async () => {
  for (const world of [chats200, chats5000]) {
    const m = await runScenario({ mode: "new", world, driver: "chatListFull" });
    assert.equal(m.roundTrips, 1);
    assert.deepEqual(Object.entries(m.perMethod), [["get_chatlist_page", 1]]);
    assert.ok(!Object.hasOwn(m.perMethod, "get_chatlist_entries"), "new mode must not send get_chatlist_entries on a full load");
    assert.ok(!Object.hasOwn(m.perMethod, "get_chatlist_items_by_entries"), "new mode must not send get_chatlist_items_by_entries on a full load");
    assert.equal(m.detail.chats, world.chatCount, "all mapped chats come back");
  }
});

test("chat-list full load, old mode: probe + entries + items = 3 round trips", async () => {
  const m = await runScenario({ mode: "old", world: chats200, driver: "chatListFull" });
  assert.equal(m.roundTrips, 3);
  assert.deepEqual(m.perMethod, {
    get_chatlist_page: 1,
    get_chatlist_entries: 1,
    get_chatlist_items_by_entries: 1,
  });
  assert.equal(m.detail.chats, 200);
});

test("incremental refresh (1 changed chat, order dirty): 2 round trips in both modes", async () => {
  for (const mode of ["new", "old"]) {
    const m = await runScenario({ mode, world: chats5000, driver: "chatListRefresh" });
    assert.equal(m.roundTrips, 2);
    assert.deepEqual(m.perMethod, {
      get_chatlist_entries: 1,
      get_chatlist_items_by_entries: 1,
    });
    assert.ok(!Object.hasOwn(m.perMethod, "get_chatlist_page"), "the incremental path never uses get_chatlist_page");
    assert.equal(m.detail.changed, 1);
  }
});

test("open chat at newest 50, new mode: one get_chat_history_page, no get_message_ids / get_messages", async () => {
  const m = await runScenario({ mode: "new", world: msgs, driver: "chatOpenNewest" });
  assert.equal(m.roundTrips, 1);
  assert.deepEqual(Object.entries(m.perMethod), [["get_chat_history_page", 1]]);
  assert.ok(!Object.hasOwn(m.perMethod, "get_message_ids"), "new mode must not load the full id list");
  assert.ok(!Object.hasOwn(m.perMethod, "get_messages"));
  assert.equal(m.detail.messages, 50);
});

test("open chat at newest 50, old mode: probe + get_message_ids + get_messages = 3 round trips", async () => {
  const m = await runScenario({ mode: "old", world: msgs, driver: "chatOpenNewest" });
  assert.equal(m.roundTrips, 3);
  assert.deepEqual(m.perMethod, {
    get_chat_history_page: 1,
    get_message_ids: 1,
    get_messages: 1,
  });
  assert.equal(m.detail.messages, 50);
});

test("5 older pages, new mode: 5 x get_chat_history_page", async () => {
  const m = await runScenario({ mode: "new", world: msgs, driver: "chatOlderPages" });
  assert.equal(m.roundTrips, 5);
  assert.deepEqual(m.perMethod, { get_chat_history_page: 5 });
  assert.ok(!Object.hasOwn(m.perMethod, "get_message_ids"));
  assert.equal(m.detail.loaded, 250);
});

test("5 older pages, old mode: 5 x get_messages only — id cache from the open", async () => {
  const m = await runScenario({ mode: "old", world: msgs, driver: "chatOlderPages" });
  assert.equal(m.roundTrips, 5);
  assert.deepEqual(m.perMethod, { get_messages: 5 });
  assert.ok(!Object.hasOwn(m.perMethod, "get_message_ids"), "the id list is cached from the warm-up open");
  assert.equal(m.detail.loaded, 250);
});

test("jump to first unread, new mode: first-unread + get_chat_history_page = 2", async () => {
  const m = await runScenario({ mode: "new", world: msgs, driver: "chatJumpUnread" });
  assert.equal(m.roundTrips, 2);
  assert.deepEqual(m.perMethod, {
    get_first_unread_message_of_chat: 1,
    get_chat_history_page: 1,
  });
  assert.ok(!Object.hasOwn(m.perMethod, "get_message_ids"));
  assert.equal(m.detail.anchor, msgs.firstUnread);
  assert.equal(m.detail.messages, 60);
});

test("jump to first unread, old mode: 4 round trips (probe, ids, messages)", async () => {
  const m = await runScenario({ mode: "old", world: msgs, driver: "chatJumpUnread" });
  assert.equal(m.roundTrips, 4);
  assert.deepEqual(m.perMethod, {
    get_first_unread_message_of_chat: 1,
    get_chat_history_page: 1,
    get_message_ids: 1,
    get_messages: 1,
  });
});

test("byte counts are deterministic across repeated runs", async () => {
  const a = await runScenario({ mode: "new", world: chats200, driver: "chatListFull" });
  const b = await runScenario({ mode: "new", world: chats200, driver: "chatListFull" });
  assert.equal(a.requestBytes, b.requestBytes);
  assert.equal(a.responseBytes, b.responseBytes);
  assert.equal(a.largest.bytes, b.largest.bytes);
  const c = await runScenario({ mode: "old", world: msgs, driver: "chatOpenNewest" });
  const d = await runScenario({ mode: "old", world: msgs, driver: "chatOpenNewest" });
  assert.equal(c.responseBytes, d.responseBytes);
  assert.equal(c.largest.method, "get_message_ids");
});

test("the largest response is the aggregate page in new mode and the id list in old mode", async () => {
  const open = await runScenario({ mode: "new", world: msgs, driver: "chatOpenNewest" });
  assert.equal(open.largest.method, "get_chat_history_page");
  const list = await runScenario({ mode: "new", world: chats5000, driver: "chatListFull" });
  assert.equal(list.largest.method, "get_chatlist_page");
  // old mode open: get_message_ids (50000 ids) dwarfs the 50-message page
  const oldOpen = await runScenario({ mode: "old", world: msgs, driver: "chatOpenNewest" });
  assert.equal(oldOpen.largest.method, "get_message_ids");
});
