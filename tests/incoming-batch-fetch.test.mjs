import test from "node:test";
import assert from "node:assert/strict";
import { JsonRpcCore } from "../app/js/rpc-core.js";

// #1011: several IncomingMsg events in one event batch fetch their messages
// with one get_messages call instead of one get_message per event.

function setup() {
  const transport = { setReceiver() {}, send() {} };
  const core = new JsonRpcCore(transport);
  core.accountId = 1;
  const calls = [];
  core._call = async (method, accountId, arg) => {
    calls.push([method, accountId, arg]);
    if (method === "get_messages") {
      const out = {};
      for (const id of arg) out[String(id)] = { kind: "message", id, chatId: 10, text: `m${id}`, timestamp: 1 };
      return out;
    }
    if (method === "get_message") return { kind: "message", id: arg, chatId: 10, text: `m${arg}`, timestamp: 1 };
    return null;
  };
  const incoming = [];
  core.addEventListener("incoming-msg", e => incoming.push(e.detail.msg?.id));
  return { core, calls, incoming };
}

const incomingEv = (msgId, contextId = 1) => ({ contextId, event: { kind: "IncomingMsg", chatId: 10, msgId } });

async function settle(core) {
  for (let i = 0; i < 50; i++) {
    await core._eventChain;
    await new Promise(r => setImmediate(r));
    if (!core._eventsQueued) break;
  }
}

test("a burst of incoming messages in one batch costs one get_messages", async () => {
  const { core, calls, incoming } = setup();
  core._dispatchPollResult([incomingEv(20), incomingEv(21), incomingEv(22)]);
  await settle(core);
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(calls.filter(c => c[0] === "get_message"), []);
  const batch = calls.filter(c => c[0] === "get_messages");
  assert.equal(batch.length, 1);
  assert.deepEqual(batch[0][2], [20, 21, 22]);
  assert.deepEqual(incoming, [20, 21, 22]);
});

test("a single incoming message keeps the one get_message call", async () => {
  const { core, calls, incoming } = setup();
  core._dispatchPollResult([incomingEv(20)]);
  await settle(core);
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(calls.map(c => c[0]).filter(m => m.startsWith("get_message")), ["get_message"]);
  assert.deepEqual(incoming, [20]);
});

test("a failed batch fetch falls back to get_message per event", async () => {
  const { core, calls, incoming } = setup();
  const orig = core._call;
  core._call = async (method, ...rest) => {
    if (method === "get_messages") { calls.push([method]); throw new Error("boom"); }
    return orig(method, ...rest);
  };
  core._dispatchPollResult([incomingEv(20), incomingEv(21)]);
  await settle(core);
  await new Promise(r => setTimeout(r, 20));
  assert.equal(calls.filter(c => c[0] === "get_message").length, 2);
  assert.deepEqual(incoming, [20, 21]);
});
