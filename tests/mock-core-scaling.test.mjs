import test from "node:test";
import assert from "node:assert/strict";
import { MockCore } from "../app/js/mock-core.js";

// #682: MockCore.getReplyCounts was O(n²) (a messages.some() scan per
// message) and dominated a 50k-message mock chat open. These tests count
// message visits through a Proxy instead of wall time, so they fail on the
// quadratic implementation without flakiness.

const N = 20000;

function benchCore() {
  const core = new MockCore();
  core._simTimer?.unref(); // demo traffic loop would keep node alive
  const chat = {
    id: 999, name: "bench", kind: "group", contactId: null, memberCount: 2,
    pinned: false, muted: false, archived: false, verified: false, unread: 0,
    draft: null, encrypted: true, messages: [],
  };
  for (let i = 0; i < N; i++) {
    chat.messages.push({
      id: 500000 + i, chatId: 999, kind: "msg", viewtype: "text", from: 2,
      text: "m" + i, ts: i, state: "read", starred: false, edited: false,
      // every message after the first quotes its predecessor; one quote
      // points outside the chat and must not be counted
      quote: i > 0 ? { id: 500000 + i - 1, from: 2, text: "m" + (i - 1) } : null,
      reactions: null, fwdFrom: null,
    });
  }
  chat.messages.push({
    id: 500000 + N, chatId: 999, kind: "msg", viewtype: "text", from: 2,
    text: "dangling", ts: N, state: "read", starred: false, edited: false,
    quote: { id: 424242, from: 2, text: "not in this chat" },
    reactions: null, fwdFrom: null,
  });
  core.chats.push(chat);
  let visits = 0;
  chat.messages = new Proxy(chat.messages, {
    get(target, prop, recv) {
      if (typeof prop === "string" && /^\d+$/.test(prop)) visits++;
      return Reflect.get(target, prop, recv);
    },
  });
  return { core, chat, visits: () => visits };
}

test("getReplyCounts visits each message a bounded number of times", async () => {
  const { core, visits } = benchCore();
  const counts = await core.getReplyCounts(999);
  // Linear implementation: one id-collection pass + one counting pass.
  // The quadratic one visits ~N²/2 elements and blows far past this bound.
  assert.ok(visits() <= 6 * N, `visited ${visits()} message slots for ${N + 1} messages`);
  assert.equal(Object.keys(counts).length, N - 1, "every quoted predecessor counted once");
  assert.ok(Object.values(counts).every(v => v === 1));
  assert.equal(counts[500000 + N - 1], undefined, "newest message is never quoted");
  assert.equal(counts[424242], undefined, "quote target outside the chat is not counted");
});

test("getReplyCounts edge cases match the real core's shape", async () => {
  const core = new MockCore();
  core._simTimer?.unref();
  assert.deepEqual(await core.getReplyCounts(424242), {}, "unknown chat");
  const saved = core.chats.find(c => c.kind === "saved");
  const none = await core.getReplyCounts(saved.id);
  assert.deepEqual(none, {}, "no quotes -> no keys");
  // Demo fixture: chat 12 carries a real quote chain (trip plan -> edited).
  const ada = core.chats.find(c => c.id === 12);
  const counts = await core.getReplyCounts(12);
  const quoted = ada.messages.filter(m => m.quote);
  assert.ok(quoted.length > 0, "fixture has quotes");
  for (const m of quoted) {
    if (ada.messages.some(x => x.id === m.quote.id)) {
      assert.ok(counts[m.quote.id] >= 1, "in-chat quote counted");
    }
  }
});

test("getMessage id index survives sends and deletes", async () => {
  const core = new MockCore();
  core._simTimer?.unref();
  const devs = core.chats.find(c => c.id === 15);
  const mid = devs.messages[10].id;
  const got = await core.getMessage(mid); // builds the index
  assert.equal(got.id, mid);
  assert.ok(got.fromContact, "decorated like before");
  assert.equal(await core.getMessage(987654321), null, "unknown id");

  const sent = await core.sendMessage(15, { text: "index me" });
  assert.equal((await core.getMessage(sent.id)).text, "index me", "new send found after the index was built");

  await core.deleteMessages(15, [sent.id]);
  assert.equal(await core.getMessage(sent.id), null, "deleted message leaves the index");

  const batch = await core.getMessagesByIds([mid, 987654321]);
  assert.deepEqual(batch.map(m => m.id), [mid], "batch keeps order, skips missing");
});

test("callState still resolves demo call messages", async () => {
  const core = new MockCore();
  core._simTimer?.unref();
  const ada = core.chats.find(c => c.id === 12);
  const call = ada.messages.find(m => m.viewtype === "call");
  assert.ok(call, "fixture has a call message");
  assert.deepEqual(await core.callState(call.id), { kind: "Completed", duration: 134 });
  await assert.rejects(() => core.callState(ada.messages.find(m => m.viewtype === "text").id), /not a call message/);
});
