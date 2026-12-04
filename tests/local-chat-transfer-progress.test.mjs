import test from "node:test";
import assert from "node:assert/strict";
// #294: local-chat.js → share-in.js → components.js needs HTMLElement.
import { installChatViewGlobals } from "./helpers/fake-dom.mjs";
installChatViewGlobals();

// Covers the local-chat media transfer UI contract (phase 2):
//  - file-progress events drive the bubble bar and backfill the file size,
//  - a done event clears the bar (the finished file card takes over),
//  - a failed event (session died mid-send) marks the message failed,
//  - lcRetryTransfer re-sends the stored copy and swaps the message; the
//    failed message is restored when the engine rejects the re-send.

globalThis.CustomEvent ??= class { constructor(type, opts = {}) { this.type = type; this.detail = opts.detail; } };
globalThis.localStorage = { getItem: () => "1", setItem() {}, removeItem() {} };
globalThis.window = globalThis; // local-chat.js reads window.__TAURI__

let sendN = 0;
const listener = { current: null };
const baseInvoke = async (cmd, args = {}) => {
  if (cmd === "p2p_status") return { name: "dev", nodeId: "n0", peers: [{ id: "x", name: "Peer" }], nearby: [] };
  if (cmd === "p2p_send_file") return { id: `E${++sendN}`, path: "/stored/copy.bin" };
  if (cmd === "p2p_send") return { id: `E${++sendN}`, queued: !!args.__queued };
  throw new Error("unexpected command " + cmd);
};
globalThis.__TAURI__ = {
  event: { listen: async (name, fn) => { listener.current = fn; } },
  core: { invoke: baseInvoke },
};
const fire = payload => listener.current({ payload });

const { withLocalChat, lcRetryTransfer, loopSendMs } = await import("../app/js/local-chat.js");

const events = [];
const inner = {
  accountEpoch: 1,
  async getChatList() { return []; },
  dispatchEvent(e) { events.push(e); },
};
const core = withLocalChat(inner);
const p2pMsgs = async () => (await core.getMessages("p2p:x")).messages;

test("file-progress: bar pct, size backfill, done clears, failed marks", async () => {
  await core.getChatList({});
  fire({ kind: "presence", peerId: "x", online: true }); // engine peers arrive offline until presence

  const sent = await core.sendMessage("p2p:x", { text: "", file: "/src/a.bin", filename: "a.bin" });
  assert.equal(typeof sent.id, "number"); // numeric view id, engine id kept aside
  assert.equal(sent.engineId, "E1");
  assert.equal(sent.transfer.packing, true); // spinner until the first byte is on the wire
  assert.equal(sent.state, "pending"); // tick stays on Sending until the ack

  fire({ kind: "file-progress", peerId: "x", id: "E1", dir: "send", got: 1000, size: 4000 });
  let [m] = await p2pMsgs();
  assert.equal(m.transfer.pct, 25);
  assert.ok(events.some(e => e.type === "msg-updated" && e.detail.msg.transfer?.pct === 25), "open row hears the step");
  assert.equal(m.transfer.dir, "send");
  assert.equal(m.state, "pending");
  assert.equal(m.fileSize, 4000); // send pushed size 0; progress knows the real one

  fire({ kind: "file-progress", peerId: "x", id: "E1", dir: "send", got: 0, size: 0, done: true });
  [m] = await p2pMsgs();
  assert.equal(m.transfer, undefined); // bar gone, file card renders instead
  assert.equal(events.at(-1).type, "msg-updated");
  assert.equal(events.at(-1).detail.msg.transfer, undefined);
  assert.equal(m.state, "sent"); // bytes are out; the tick waits for the ack
  fire({ kind: "ack", peerId: "x", id: "E1" });
  [m] = await p2pMsgs();
  assert.equal(m.state, "read"); // peer stored the file

  await core.sendMessage("p2p:x", { text: "", file: "/src/b.bin", filename: "b.bin" }); // E2
  fire({ kind: "file-progress", peerId: "x", id: "E2", dir: "send", got: 2000, size: 8000 });
  fire({ kind: "file-progress", peerId: "x", id: "E2", dir: "send", failed: true });
  const msgs = await p2pMsgs();
  assert.equal(msgs.length, 2);
  assert.equal(msgs[1].transfer.failed, true);
  assert.equal(msgs[1].transfer.pct, 25);
});

test("a finished receive keeps the video path and drops the bar", async () => {
  fire({ kind: "presence", peerId: "y", online: true });
  fire({
    kind: "file-progress", peerId: "y", id: "V1", dir: "recv", started: true,
    name: "clip.mp4", mime: "video/mp4", size: 1000, text: "",
  });
  const yMsgs = () => core.getMessages("p2p:y").then(p => p.messages);
  let card = (await yMsgs()).find(m => m.engineId === "V1");
  assert.equal(card.viewtype, "video");
  assert.equal(card.filePath, "");
  assert.equal(card.transfer.dir, "recv");
  fire({
    kind: "message", peerId: "y", id: "V1", ts: Date.now(), text: "",
    file: { name: "clip.mp4", size: 1000, mime: "video/mp4", path: "C:/recv/clip.mp4" },
  });
  card = (await yMsgs()).find(m => m.engineId === "V1");
  assert.equal(card.filePath, "C:/recv/clip.mp4");
  assert.equal(card.viewtype, "video");
  assert.equal(card.downloadState, "Done");
  assert.equal(card.transfer, undefined);
});

test("lcRetryTransfer swaps the failed message; restores it if the engine says offline", async () => {
  const msgsBefore = await p2pMsgs();
  const failed = msgsBefore[1]; // E2, showing the Retry button
  await lcRetryTransfer("p2p:x", failed.id);
  let msgs = await p2pMsgs();
  assert.equal(msgs.length, 2); // swap, not append
  assert.equal(msgs[1].engineId, "E3");
  assert.equal(msgs[1].transfer.packing, true); // spinner again until the new send moves
  assert.equal(msgs[1].state, "pending");
  assert.equal(msgs[1].filePath, "/stored/copy.bin"); // same stored copy, fresh id

  globalThis.__TAURI__.core.invoke = async (cmd) => {
    if (cmd === "p2p_send_file") throw new Error("peer is offline");
    throw new Error("unexpected command " + cmd);
  };
  await assert.rejects(() => lcRetryTransfer("p2p:x", msgs[1].id), /offline/);
  msgs = await p2pMsgs();
  assert.equal(msgs.length, 2); // message came back instead of vanishing
  assert.equal(msgs[1].engineId, "E3");
});

test("media queued while offline auto-flushes when presence goes online", async () => {
  globalThis.__TAURI__.core.invoke = baseInvoke;
  globalThis.__TAURI__.core.invoke = async (cmd) => {
    if (cmd === "p2p_send_file") return { id: `E${++sendN}`, path: "/stored/copy.bin" };
    throw new Error("unexpected command " + cmd);
  };

  fire({ kind: "presence", peerId: "x", online: false });
  await core.sendMessage("p2p:x", { text: "", file: "/src/c.bin", filename: "c.bin" });
  let msgs = await p2pMsgs();
  assert.equal(msgs[msgs.length - 1].queued, true); // parked, not sent

  fire({ kind: "presence", peerId: "x", online: true });
  await new Promise(r => setTimeout(r, 0)); // flush runs async
  msgs = await p2pMsgs();
  assert.equal(msgs[msgs.length - 1].queued, undefined);
  assert.equal(msgs[msgs.length - 1].engineId, `E${sendN}`); // engine re-send replaced it

  // Peer drops again, another file is queued, and the flush stops on the
  // engine rejecting the send — the item stays queued for the next presence.
  fire({ kind: "presence", peerId: "x", online: false });
  await core.sendMessage("p2p:x", { text: "", file: "/src/d.bin", filename: "d.bin" });
  globalThis.__TAURI__.core.invoke = async (cmd) => {
    if (cmd === "p2p_send_file") throw new Error("peer is offline");
    throw new Error("unexpected command " + cmd);
  };
  fire({ kind: "presence", peerId: "x", online: true });
  await new Promise(r => setTimeout(r, 0));
  msgs = await p2pMsgs();
  assert.equal(msgs[msgs.length - 1].queued, true); // still parked

  globalThis.__TAURI__.core.invoke = baseInvoke;
  fire({ kind: "presence", peerId: "x", online: false });
  fire({ kind: "presence", peerId: "x", online: true }); // offline -> online transition
  await new Promise(r => setTimeout(r, 0));
  msgs = await p2pMsgs();
  assert.equal(msgs[msgs.length - 1].queued, undefined); // flushed this time
});

test("offline text surfaces pending -> sent -> read through engine events", async () => {
  globalThis.__TAURI__.core.invoke = baseInvoke;

  // Sent-now: acked immediately (single ack model).
  await core.sendMessage("p2p:x", { text: "online hello" });
  let msgs = await p2pMsgs();
  assert.equal(msgs[msgs.length - 1].state, "read");

  // Queued by the engine: bubble shows the pending clock, not ticks.
  globalThis.__TAURI__.core.invoke = async (cmd, args = {}) => {
    if (cmd === "p2p_send") return { id: `E${++sendN}`, queued: true };
    return baseInvoke(cmd, args);
  };
  await core.sendMessage("p2p:x", { text: "offline hello" });
  await new Promise(r => setTimeout(r, 0)); // let the invoke promise set engineId
  msgs = await p2pMsgs();
  const pending = msgs[msgs.length - 1];
  assert.equal(pending.state, "pending");

  // Reconnect flush puts it on the wire -> ticks; peer ack -> read.
  fire({ kind: "msg-state", peerId: "x", id: pending.engineId, state: "sent" });
  msgs = await p2pMsgs();
  assert.equal(msgs[msgs.length - 1].state, "sent");
  fire({ kind: "ack", peerId: "x", id: pending.engineId });
  msgs = await p2pMsgs();
  assert.equal(msgs[msgs.length - 1].state, "read");
});

test("failed texts retry in place: swap for a fresh send, restore on failure", async () => {
  globalThis.__TAURI__.core.invoke = async (cmd, args = {}) => {
    if (cmd === "p2p_send") throw new Error("connect failed");
    return baseInvoke(cmd, args);
  };
  await core.sendMessage("p2p:x", { text: "will fail" });
  await new Promise(r => setTimeout(r, 0)); // let the rejection mark it failed
  let msgs = await p2pMsgs();
  const failed = msgs[msgs.length - 1];
  assert.equal(failed.state, "failed"); // no ticks — the Retry button replaces them

  // Successful retry: the failed bubble is swapped for a fresh engine send
  // with the same text (queued this time).
  globalThis.__TAURI__.core.invoke = async (cmd, args = {}) => {
    if (cmd === "p2p_send") return { id: `E${++sendN}`, queued: true };
    return baseInvoke(cmd, args);
  };
  await core.resendMessage(failed.id);
  msgs = await p2pMsgs();
  assert.ok(!msgs.some(m => m.state === "failed" && m.text === "will fail"));
  const fresh = msgs[msgs.length - 1];
  assert.equal(fresh.text, "will fail");
  assert.equal(fresh.state, "pending");

  // Failing retry: make a fresh failed text, then the bubble comes back
  // with its Retry button instead of vanishing.
  globalThis.__TAURI__.core.invoke = async (cmd, args = {}) => {
    if (cmd === "p2p_send") throw new Error("connect failed");
    return baseInvoke(cmd, args);
  };
  await core.sendMessage("p2p:x", { text: "will fail twice" });
  await new Promise(r => setTimeout(r, 0));
  const twice = (await p2pMsgs()).at(-1);
  assert.equal(twice.state, "failed");
  const before = (await p2pMsgs()).length;
  globalThis.__TAURI__.core.invoke = async (cmd, args = {}) => {
    if (cmd === "p2p_send") throw new Error("peer is offline");
    return baseInvoke(cmd, args);
  };
  await assert.rejects(() => core.resendMessage(twice.id), /offline/);
  msgs = await p2pMsgs();
  assert.equal(msgs.length, before); // restored, not vanished
  assert.equal(msgs.at(-1).state, "failed");
});

// Regression: the phase-1 fall-through dropped every argument after the
// first, so deleting messages in a NORMAL chat while local chat was enabled
// reached the core as delete_messages(account, null) → serde "invalid type:
// null, expected a sequence" (user report, webp in Saved Messages).
test("non-p2p deleteMessages falls through with all arguments", async () => {
  const calls = [];
  const inner = { deleteMessages: async (...a) => { calls.push(a); } };
  const wrapped = withLocalChat(inner);
  await wrapped.deleteMessages(17, [30, 31], { forAll: true });
  assert.deepEqual(calls, [[17, [30, 31], { forAll: true }]]);
});

test("non-p2p setChatFlags falls through with its options", async () => {
  const calls = [];
  const inner = { setChatFlags: async (...a) => { calls.push(a); } };
  const wrapped = withLocalChat(inner);
  await wrapped.setChatFlags(17, { pinned: true });
  assert.deepEqual(calls, [[17, { pinned: true }]]);
});

test("p2p deleteMessages stays a no-op", async () => {
  const calls = [];
  const inner = { deleteMessages: async (...a) => { calls.push(a); } };
  const wrapped = withLocalChat(inner);
  await wrapped.deleteMessages("p2p:abc", [1]);
  assert.equal(calls.length, 0);
});

test("file sends get NUMERIC view ids (append-only filter), engine id kept in engineId", async () => {
  globalThis.__TAURI__.core.invoke = baseInvoke;
  fire({ kind: "presence", peerId: "x", online: true });
  const before = await p2pMsgs();
  const maxId = Math.max(...before.map(m => m.id));
  const text = await core.sendMessage("p2p:x", { text: "hello" });
  const file = await core.sendMessage("p2p:x", { text: "", file: "/src/n.bin", filename: "n.bin" });
  assert.equal(typeof file.id, "number");
  assert.ok(file.id > text.id, "ids increase in send order across text and file");
  assert.match(file.engineId, /^E\d+$/);
  // chat-view's tail refetch keeps only ids above what it already holds
  const fresh = (await p2pMsgs()).filter(m => m.id > maxId);
  assert.deepEqual(fresh.map(m => m.id), [text.id, file.id]);
  // progress events address the message by engine id and still find it
  fire({ kind: "file-progress", peerId: "x", id: file.engineId, dir: "send", got: 10, size: 100 });
  assert.equal((await p2pMsgs()).find(m => m.id === file.id).transfer.pct, 10);
});

test("a file-progress failure that beats the send reply marks that message, and a rejected send does not throw", async () => {
  globalThis.__TAURI__.core.invoke = baseInvoke;
  fire({ kind: "presence", peerId: "x", online: true });
  const orig = globalThis.__TAURI__.core.invoke;
  globalThis.__TAURI__.core.invoke = async (cmd, args) => {
    if (cmd === "p2p_send_file") {
      const id = `E${++sendN}`;
      fire({ kind: "file-progress", peerId: "x", id, dir: "send", failed: true });
      return { id, path: "/stored/copy.bin", name: args.name };
    }
    return orig(cmd, args);
  };
  try {
    const early = await core.sendMessage("p2p:x", { text: "", file: "/src/a.heic", filename: "a.heic" });
    assert.equal(early.transfer.failed, true);
    assert.equal(early.transfer.packing, undefined);
    globalThis.__TAURI__.core.invoke = async (cmd) => {
      if (cmd === "p2p_send_file") throw new Error("cannot open HEIC");
      throw new Error("unexpected command " + cmd);
    };
    const rejected = await core.sendMessage("p2p:x", { text: "", file: "/src/b.heic", filename: "b.heic" });
    assert.equal(rejected.transfer.failed, true);
    assert.equal(rejected.fileName, "b.heic");
  } finally {
    globalThis.__TAURI__.core.invoke = baseInvoke;
  }
  const next = await core.sendMessage("p2p:x", { text: "", file: "/src/c.heic", filename: "c.heic" });
  assert.equal(next.transfer.packing, true);
  assert.notEqual(next.engineId, undefined);
});

test("sendError marks the file failed and does not call p2p_send_file", async () => {
  globalThis.__TAURI__.core.invoke = baseInvoke;
  fire({ kind: "presence", peerId: "x", online: true });
  let calls = 0;
  globalThis.__TAURI__.core.invoke = async (cmd, args) => {
    if (cmd === "p2p_send_file") calls++;
    return baseInvoke(cmd, args);
  };
  try {
    const m = await core.sendMessage("p2p:x", { text: "", file: "/src/a.heic", filename: "a.heic", sendError: "HEIC convert failed" });
    assert.equal(calls, 0);
    assert.equal(m.transfer.failed, true);
    assert.equal(m.fileName, "a.heic");
  } finally {
    globalThis.__TAURI__.core.invoke = baseInvoke;
  }
});

test("a p2p_send_file that never settles fails that message closed", async () => {
  fire({ kind: "presence", peerId: "x", online: true });
  const wait = loopSendMs.wait;
  loopSendMs.wait = 30;
  globalThis.__TAURI__.core.invoke = async (cmd, args) => {
    if (cmd === "p2p_send_file") return new Promise(() => {});
    return baseInvoke(cmd, args);
  };
  try {
    const m = await core.sendMessage("p2p:x", { text: "", file: "/src/hang.heic", filename: "hang.heic" });
    assert.equal(m.transfer.failed, true);
    assert.equal(m.transfer.packing, undefined);
  } finally {
    loopSendMs.wait = wait;
    globalThis.__TAURI__.core.invoke = baseInvoke;
  }
  const next = await core.sendMessage("p2p:x", { text: "", file: "/src/ok.bin", filename: "ok.bin" });
  assert.equal(next.transfer.packing, true);
});

test("a send that stays at packing with no byte fails closed; progress cancels that", async () => {
  fire({ kind: "presence", peerId: "x", online: true });
  const stall = loopSendMs.stall;
  loopSendMs.stall = 40;
  try {
    const stuck = await core.sendMessage("p2p:x", { text: "", file: "/src/stuck.heic", filename: "stuck.heic" });
    assert.equal(stuck.transfer.packing, true);
    await new Promise(r => setTimeout(r, 120));
    const row = (await p2pMsgs()).find(m => m.id === stuck.id);
    assert.equal(row.transfer.failed, true);
    const moving = await core.sendMessage("p2p:x", { text: "", file: "/src/move.bin", filename: "move.bin" });
    fire({ kind: "file-progress", peerId: "x", id: moving.engineId, dir: "send", got: 10, size: 100 });
    await new Promise(r => setTimeout(r, 120));
    const live = (await p2pMsgs()).find(m => m.id === moving.id);
    assert.equal(live.transfer.failed, undefined);
    assert.equal(live.transfer.pct, 10);
  } finally {
    loopSendMs.stall = stall;
  }
});
