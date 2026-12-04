import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { installChatViewGlobals, FakeElement } from "./helpers/fake-dom.mjs";

installChatViewGlobals();
const { ChatView } = await import("../app/js/chat-view.js");
const { LruCache } = await import("../app/js/lru.js");

// Audit finding: a vcard/call row scrolled out of the virtual window and
// back re-mounted and re-paid parseVcard/callState on every render. The
// hydrate paths now share one memoized promise per `accountId:msgId`
// (LruCache, in-flight dedupe, rejections evicted so a failure retries).

const memo = () => new LruCache({ maxItems: 10, maxBytes: Infinity, sizeOf: () => 0 });
const msg = { id: 42, chatId: 7, filePath: "/x.vcf" };
// Card slots absent from the fake rows: hydration paints nothing — the RPC
// count is what is under test.
const row = () => new FakeElement();

test("a re-rendered vcard row reuses the first parseVcard (one RPC per accountId:msgId)", async () => {
  let calls = 0;
  const parseVcard = async () => { calls++; return [{ displayName: "Ada", addr: "a@x" }]; };
  const ctx = { _vcardMemo: memo(), core: { accountId: 1, parseVcard }, _isCurrent: () => true, chat: { id: 7 } };
  ChatView.prototype._hydrateVcardCard.call(ctx, row(), msg);
  ChatView.prototype._hydrateVcardCard.call(ctx, row(), msg);
  await sleep(0);
  assert.equal(calls, 1);
  // A different account namespaces the key — the same msg id parses again.
  ctx.core = { accountId: 2, parseVcard };
  ChatView.prototype._hydrateVcardCard.call(ctx, row(), msg);
  await sleep(0);
  assert.equal(calls, 2);
});

test("a failed parse is not cached — the next render retries", async () => {
  let calls = 0;
  const ctx = {
    _vcardMemo: memo(),
    core: { accountId: 1, parseVcard: async () => { calls++; throw new Error("bad vcf"); } },
    _isCurrent: () => true, chat: { id: 7 },
  };
  ChatView.prototype._hydrateVcardCard.call(ctx, row(), msg);
  await sleep(0);
  ChatView.prototype._hydrateVcardCard.call(ctx, row(), msg);
  await sleep(0);
  assert.equal(calls, 2);
});

test("call rows share one callState promise, in flight included", async () => {
  let calls = 0;
  let release;
  const gate = new Promise(r => { release = r; });
  const ctx = {
    _callMemo: memo(),
    core: { accountId: 1, callState: async () => { calls++; await gate; return { kind: "Missed" }; } },
  };
  const a = ChatView.prototype._hydrateCallCard.call(ctx, row(), msg);
  const b = ChatView.prototype._hydrateCallCard.call(ctx, row(), msg);
  release();
  await Promise.all([a, b]);
  assert.equal(calls, 1);
  // Re-mount after settle: still no second RPC.
  await ChatView.prototype._hydrateCallCard.call(ctx, row(), msg);
  assert.equal(calls, 1);
});

test("a failed callState is not cached — the next render retries", async () => {
  let calls = 0;
  const ctx = {
    _callMemo: memo(),
    core: { accountId: 1, callState: async () => { calls++; throw new Error("not a call"); } },
  };
  await ChatView.prototype._hydrateCallCard.call(ctx, row(), msg);
  await ChatView.prototype._hydrateCallCard.call(ctx, row(), msg);
  assert.equal(calls, 2);
});
