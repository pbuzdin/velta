import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JsonRpcCore } from "../app/js/rpc-core.js";
import { MockCore } from "../app/js/mock-core.js";

const wrapMsg = (id) => ({ kind: "message", id });

class SearchProbe extends JsonRpcCore {
  constructor(handler) {
    super();
    this.calls = [];
    this.handler = handler;
  }
  async _call(method, ...args) {
    this.calls.push({ method, args });
    return this.handler(method, args);
  }
  _mapMessage(m) {
    return { id: m.id };
  }
}

test("bounded search calls search_messages_bounded once and maps only that page", async () => {
  const c = new SearchProbe((method) => {
    if (method === "search_messages_bounded") return [305, 304, 303, 302];
    if (method === "get_messages") return { 305: wrapMsg(305), 304: wrapMsg(304), 303: wrapMsg(303) };
    throw new Error("unexpected RPC " + method);
  });
  c.accountId = 9;
  const got = await c.searchMessages("needle", 7, 3);
  assert.deepEqual(got.map(m => m.id), [305, 304, 303]);
  assert.deepEqual(c.calls.map(x => x.method), ["search_messages_bounded", "get_messages"]);
  assert.deepEqual(c.calls[0].args, [9, "needle", 7, 3]);
  assert.deepEqual(c.calls[1].args, [9, [305, 304, 303]]);
});

test("fallback on method-not-found slices chat newest and global newest correctly", async () => {
  for (const [chatId, ids, wantIds] of [
    [4, [10, 11, 12, 13, 14], [14, 13, 12]],
    [null, [50, 49, 48, 47], [50, 49, 48]],
  ]) {
    const c = new SearchProbe((method) => {
      if (method === "search_messages_bounded") throw new Error("method not found (-32601)");
      if (method === "search_messages") return ids;
      if (method === "get_messages") {
        const out = {};
        for (const id of ids) out[id] = wrapMsg(id);
        return out;
      }
      throw new Error("unexpected " + method);
    });
    const got = await c.searchMessages("ab", chatId, 3);
    assert.deepEqual(got.map(m => m.id), wantIds, "chatId=" + chatId);
    assert.equal(c._noSearchBounded, true);
    const bodies = c.calls.filter(x => x.method === "get_messages");
    assert.deepEqual(bodies[0].args[1], wantIds, "only one page materialized");
    c.calls.length = 0;
    await c.searchMessages("ab", chatId, 3);
    assert.ok(!c.calls.some(x => x.method === "search_messages_bounded"), "bounded miss cached");
  }
});

test("real transport abort drops pending waiter, ignores late reply, skips get_messages", async () => {
  const sent = [];
  let core;
  const transport = {
    send(line) {
      const req = JSON.parse(line);
      sent.push(req);
      if (req.method === "search_messages_bounded") {
        setTimeout(() => core._onLine(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: [91, 90, 89] })), 40);
      } else if (req.method === "get_messages") {
        setTimeout(() => core._onLine(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: {} })), 5);
      }
      return Promise.resolve();
    },
  };
  core = new JsonRpcCore(transport);
  core.accountId = 3;
  const ac = new AbortController();
  const p = core.searchMessages("needle", 2, 30, { signal: ac.signal });
  assert.equal(core.pending.size, 1);
  setTimeout(() => ac.abort(), 10);
  await assert.rejects(p, (e) => e?.name === "AbortError");
  assert.equal(core.pending.size, 0, "aborted id removed from pending");
  assert.equal(core._timedOut.size, 0, "abort is not a timeout");
  await new Promise(r => setTimeout(r, 60));
  assert.ok(!sent.some(x => x.method === "get_messages"), "aborted search never requests bodies");
});

test("abort after ids resolve removes get_messages waiter too", async () => {
  const sent = [];
  let core;
  const transport = {
    send(line) {
      const req = JSON.parse(line);
      sent.push(req);
      if (req.method === "search_messages_bounded") {
        setTimeout(() => core._onLine(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: [8, 7, 6] })), 5);
      }
      // get_messages stays parked until late answer below.
      return Promise.resolve();
    },
  };
  core = new JsonRpcCore(transport);
  core.accountId = 1;
  const ac = new AbortController();
  const p = core.searchMessages("needle", 1, 30, { signal: ac.signal });
  setTimeout(() => ac.abort(), 20);
  await assert.rejects(p, (e) => e?.name === "AbortError");
  assert.equal(sent.filter(x => x.method === "get_messages").length, 1);
  assert.equal(core.pending.size, 0);
  // Late answers for both ids must be silently ignored.
  for (const req of sent) {
    core._onLine(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: {} }));
  }
  assert.equal(core.pending.size, 0);
});

test("plain timeout on _callWithSignal keeps _timedOut bookkeeping", async () => {
  const core = new JsonRpcCore({ send: () => Promise.resolve() });
  const ac = new AbortController();
  await assert.rejects(core._callWithSignal(25, "slow_method", [], ac.signal), /rpc timeout: slow_method/);
  assert.equal(core._timedOut.size, 1);
  assert.equal(core.pending.size, 0);
});

test("mock-core searchMessages accepts signal and returns newest limited hits", async () => {
  const mock = new MockCore();
  mock._simTimer?.unref?.();
  const ac = new AbortController();
  const hit = await mock.searchMessages("the", null, 5, { signal: ac.signal });
  assert.ok(hit.length <= 5);
  ac.abort();
  await assert.rejects(mock.searchMessages("the", null, 5, { signal: ac.signal }), (e) => e?.name === "AbortError");
});

test("quilt, core SQL limit and search modal wiring pins", () => {
  const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
  const ctx = read("../core/src/context.rs");
  const bounded = ctx.slice(ctx.indexOf("pub async fn search_msgs_bounded"), ctx.indexOf("pub async fn search_msgs("));
  assert.ok(bounded.length > 500);
  assert.match(bounded, /LIMIT \?/);
  assert.match(bounded, /msgs_velta_search_fts/);
  assert.match(read("../core/deltachat-jsonrpc/src/api.rs"), /async fn search_messages_bounded\(/);
  const app = read("../app/js/app.js");
  const fn = app.slice(app.indexOf("function openChatSearch("), app.indexOf("/* ---------------- new chat / forward"));
  assert.ok(fn.includes("core.searchMessages(q, chatId, 30, { signal })"));
  assert.match(fn, /ctrl\?\.abort\(\)/);
  assert.match(fn, /onClose:/);
});
