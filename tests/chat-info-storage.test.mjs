import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JsonRpcCore } from "../app/js/rpc-core.js";
import { MockCore } from "../app/js/mock-core.js";
import { getChatStorageSize, invalidateChatStorageSize } from "../app/js/chat-storage-size.js";

class RpcProbe extends JsonRpcCore {
  constructor(handler) {
    super();
    this.calls = [];
    this.handler = handler;
  }
  async _call(method, ...args) {
    this.calls.push([method, ...args]);
    return this.handler(method, args);
  }
}

test("getChatStorageBytes makes one aggregate RPC with no get_messages paging", async () => {
  const rpc = new RpcProbe((method) => {
    assert.equal(method, "get_chat_storage_bytes");
    return 73_456_789;
  });
  rpc.accountId = 4;
  const n = await rpc.getChatStorageBytes(22);
  assert.equal(n, 73_456_789);
  assert.deepEqual(rpc.calls, [["get_chat_storage_bytes", 4, 22]]);
});

test("getChatStorageBytes falls back to 500-message pages with min-id chaining on -32601", async () => {
  const rpc = new RpcProbe((method) => {
    assert.equal(method, "get_chat_storage_bytes");
    throw new Error("method not found (-32601)");
  });
  rpc.accountId = 1;
  const calls = [];
  const pages = [
    { messages: [{ id: 900, fileSize: 100 }, { id: 901, fileSize: 250 }], hasMore: true },
    { messages: [{ id: 400, fileSize: 50 }, { id: 899, fileSize: 50 }], hasMore: true },
    { messages: [{ id: 1, fileSize: 10 }], hasMore: false },
  ];
  rpc.getMessages = async (chatId, opts) => { calls.push([chatId, opts]); return pages[calls.length - 1]; };
  const progress = [];
  const total = await rpc.getChatStorageBytes(9, { onProgress: (n) => progress.push(n) });
  assert.equal(total, 460);
  assert.deepEqual(calls.map(c => c[1]), [{ beforeId: null, limit: 500 }, { beforeId: 900, limit: 500 }, { beforeId: 400, limit: 500 }]);
  assert.deepEqual(progress, [350, 450, 460]);
});

test("getChatStorageSize caches until event invalidation, single-flights, and isolates accounts", async () => {
  let nCalls = 0;
  const mkCore = (acc) => ({
    accountId: acc,
    getChatStorageBytes: async (chatId) => { nCalls++; return acc * 1000 + chatId; },
  });
  const c = mkCore(2);
  invalidateChatStorageSize(0);
  assert.equal(await getChatStorageSize(c, 5), 2005);
  assert.equal(await getChatStorageSize(c, 5), 2005);
  assert.equal(nCalls, 1, "reopen served from cache");

  const otherAcc = await getChatStorageSize(mkCore(3), 5);
  assert.equal(otherAcc, 3005);
  assert.equal(nCalls, 2, "different account not served from cache");

  // Concurrent calls single-flight.
  let slowResolve;
  let slowCalls = 0;
  const slowCore = {
    accountId: 77,
    getChatStorageBytes: () => { slowCalls++; return new Promise(r => { slowResolve = r; }); },
  };
  const p1 = getChatStorageSize(slowCore, 9);
  const p2 = getChatStorageSize(slowCore, 9);
  slowResolve(777);
  assert.deepEqual(await Promise.all([p1, p2]), [777, 777]);
  assert.equal(slowCalls, 1);

  // Invalidating one chat leaves another cached.
  invalidateChatStorageSize(5, 2);
  await getChatStorageSize(c, 5);
  assert.equal(nCalls, 3, "invalidated chat recomputed");
});

test("invalidation during an in-flight compute prevents caching stale result", async () => {
  let resolveOld;
  let calls = 0;
  const core = {
    accountId: 12,
    getChatStorageBytes: () => {
      calls++;
      return calls === 1 ? new Promise(r => { resolveOld = r; }) : Promise.resolve(200);
    },
  };
  invalidateChatStorageSize(3, 12);
  const p1 = getChatStorageSize(core, 3);
  invalidateChatStorageSize(3, 12);
  resolveOld(100);
  assert.equal(await p1, 100);
  assert.equal(await getChatStorageSize(core, 3), 200);
  assert.equal(calls, 2, "stale in-flight result was not written to cache");
});

test("getChatStorageSize falls back for stubs without getChatStorageBytes and stops when !isCurrent", async () => {
  const calls = [];
  const stub = {
    accountId: 5,
    getMessages: async (_id, opts) => {
      calls.push(opts.beforeId);
      return { messages: [{ id: opts.beforeId ? opts.beforeId - 1 : 500, fileSize: 40 }], hasMore: true };
    },
  };
  let alive = true;
  const total = await getChatStorageSize(stub, 99, {
    isCurrent: () => { const ok = alive; alive = false; return ok; },
  });
  assert.equal(total, 40, "walk stopped after first page when sheet closed");
  assert.equal(calls.length, 1);
});

test("mock-core getChatStorageBytes twin sums demo chat fileSize", async () => {
  const mock = new MockCore();
  mock._simTimer?.unref?.();
  const chat = mock.chats.find(c => c.messages.some(m => m.fileSize));
  if (chat) {
    const expected = chat.messages.reduce((s, m) => s + (m.fileSize || 0), 0);
    assert.equal(await mock.getChatStorageBytes(chat.id), expected);
  }
});

test("app.js Chat Info uses cached getChatStorageSize and invalidates on msgs-changed and delete-old", () => {
  const app = readFileSync(new URL("../app/js/app.js", import.meta.url), "utf8");
  const row = app.slice(app.indexOf("const runStorageSum ="), app.indexOf("if (storageVal) runStorageSum();"));
  assert.ok(row.includes("getChatStorageSize(core, chat.id"));
  assert.ok(!row.includes("core.getMessages("), "Chat Info never walks 500-message pages");
  assert.ok(app.includes("invalidateChatStorageSize(ev?.detail?.chatId || 0, core.accountId)"));
  assert.ok(app.includes("invalidateChatStorageSize(chat.id, core.accountId)"));
});
