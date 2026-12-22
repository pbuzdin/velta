import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { installChatViewGlobals, installFakeDocument, installFakeFrames } from "./helpers/fake-dom.mjs";
import { pageBounds } from "../app/js/format.js";

// Regression tests for the event-storm hardening in ChatView:
//  - duplicate msg updates must not loop re-render work for unmounted rows
//    (the "[virtual-scroller] The item is no longer rendered onscreen
//    (onItemHeightDidChange)" console spam), and
//  - msgs-changed bursts must collapse into one tail refetch per gap.

// Stub DOM: tests/helpers/fake-dom.mjs (only the surface ChatView touches).
installChatViewGlobals();
globalThis.localStorage = { _s: {}, getItem(k) { return this._s[k] ?? null; }, setItem(k, v) { this._s[k] = String(v); }, removeItem(k) { delete this._s[k]; } };
const { ChatView } = await import("../app/js/chat-view.js");
const { closeAllPopups } = await import("../app/js/ui.js");

const message = (id, chatId = 7, overrides = {}) => ({
  id, chatId, from: 1, text: `message ${id}`, ts: 1700000000000,
  viewtype: "text", state: "sent", fromContact: { name: "Me" }, ...overrides,
});
const page = (...messages) => ({ messages, hasMore: true });
const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
const loadedIds = view => view.items.filter(i => i.type === "msg").map(i => i.msg.id);
// Ref'd on purpose: setup() swaps the global setTimeout for an unref'd one,
// and ChatView's own interval timers (settle pin) are unref'd too, so a wait
// built on the global would let the event loop drain mid-test.
const wait = ms => sleep(ms);
// Same reason for app code that sleeps on the global setTimeout (the jump
// seek's jumpSeekDelayMs pause): hold the loop open until it settles.
async function held(promise) {
  const keepAlive = setInterval(() => {}, 1000);
  try { return await promise; } finally { clearInterval(keepAlive); }
}

function setup(t) {
  const node = installFakeDocument();
  installFakeFrames();
  const timer = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (...args) => timer(...args).unref());
  window.__TAURI__ = null;
  const core = Object.assign(new EventTarget(), {
    accountId: "A", accountEpoch: 0,
    getChat: async id => ({ id, kind: "single", unread: 0, encrypted: true }),
    getMessages: async id => page(message(10, id)),
    markRead: async () => {},
  });
  const view = new ChatView(core, { onChatsChanged: () => {}, onForward: () => {} });
  // Rendering/layout is not under test; height notifications and the item
  // caches are, so the stub records exactly what the view asks of the
  // scroller.
  view._createScroller = function () {
    this.vs = {
      stop() {}, setItems() {},
      heightCalls: [],
      onItemHeightDidChange(item) {
        this.heightCalls.push(item.key);
        this.notifiedHtml = node("history").children[0]?.innerHTML || "";
      },
    };
  };
  view.startLive = () => {};
  t.after(() => { view.close(); closeAllPopups(); window.__TAURI__ = null; });
  return { view, core, node };
}

test("duplicate msg updates for an unmounted row take the changed path at most once", async t => {
  const { view } = setup(t);
  await view.open(7);
  const msg = message(10, 7);

  // No rows are mounted in this harness — the "unmounted" branch runs.
  view.onMsgUpdated(7, msg);
  assert.equal(view._rowSigCache.get("m10"), view._rowSignature(msg),
    "the new signature must be remembered for unmounted rows, not deleted");
  assert.equal(view._rowCache.has("m10"), false, "the stale cached row must be dropped");

  view.onMsgUpdated(7, msg); // duplicate of the same data
  assert.equal(view.vs.heightCalls.length, 0,
    "an unmounted row must never fire onItemHeightDidChange");
  assert.equal(view._rowSigCache.get("m10"), view._rowSignature(msg),
    "the duplicate must short-circuit as a data-only change");

  // A remount rebuilds from the updated item and records its signature.
  const el = view._renderItem(view.msgIndex.get(10));
  assert.ok(el);
  assert.equal(view._rowSigCache.get("m10"), view._rowSignature(msg));
});

test("a changed unmounted message is rebuilt on remount, duplicates stay silent", async t => {
  const { view } = setup(t);
  await view.open(7);
  const edited = message(10, 7, { text: "edited" });

  view.onMsgUpdated(7, edited);
  view.onMsgUpdated(7, edited);
  assert.equal(view.vs.heightCalls.length, 0);

  const el = view._renderItem(view.msgIndex.get(10));
  assert.ok(el.innerHTML.includes("edited"), "the rebuilt row carries the new text");
  assert.equal(view._rowSigCache.get("m10"), view._rowSignature(edited));
});

test("a mounted row is rebuilt and height-notified exactly once per change", async t => {
  const { view, node } = setup(t);
  await view.open(7);
  const row = document.createElement("div");
  row.dataset.msgid = "10";
  node("history").appendChild(row);

  view.onMsgUpdated(7, message(10, 7, { text: "changed" }));
  assert.deepEqual(view.vs.heightCalls, ["m10"], "mounted rows are height-notified on rebuild");
  assert.match(view.vs.notifiedHtml, /changed/, "height is read after the new row is in the list");
  assert.notEqual(node("history").children[0], row, "the row was replaced");
  assert.ok(node("history").children[0].innerHTML.includes("changed"));
  assert.equal(view._rowSigCache.get("m10"), view._rowSignature(message(10, 7, { text: "changed" })));

  view.onMsgUpdated(7, message(10, 7, { text: "changed" }));
  assert.equal(view.vs.heightCalls.length, 1, "the identical duplicate must not rebuild");
});

function reactionRow() {
  const row = document.createElement("div");
  row.dataset.msgid = "10";
  row.className = "msg-row";
  const bubble = document.createElement("div");
  bubble.className = "bubble";
  const chips = document.createElement("div");
  chips.className = "msg-reactions";
  chips.innerHTML = "old";
  const track = document.createElement("div");
  track.className = "msg-hover-reply-track";
  bubble.append(chips, track);
  row.append(bubble);
  return row;
}

test("a reaction updates the chips and keeps the same row", async t => {
  const { view, node } = setup(t);
  await view.open(7);
  const row = reactionRow();
  node("history").appendChild(row);
  view._rowCache.set("m10", row);
  view._rowSigCache.set("m10", view._rowSignature(message(10, 7)));
  const bubble = row.querySelector(".bubble");

  view.onMsgUpdated(7, message(10, 7, { reactions: [{ emoji: "👍", count: 2, mine: true }] }));
  assert.equal(node("history").children[0], row, "the bubble element is kept");
  assert.equal(bubble.querySelector(".msg-reactions").innerHTML.includes("👍"), true);
  assert.equal(bubble.children.at(-1).className, "msg-hover-reply-track", "the reply track stays last");
  assert.deepEqual(view.vs.heightCalls, ["m10"]);

  view.onMsgUpdated(7, message(10, 7, { reactions: [{ emoji: "👍", count: 2, mine: true }] }));
  assert.equal(view.vs.heightCalls.length, 1, "the same reaction does not patch again");

  view.onMsgUpdated(7, message(10, 7, { reactions: [] }));
  assert.equal(bubble.querySelector(".msg-reactions"), null);
  assert.equal(view.vs.heightCalls.length, 2);
});

test("a reaction that landed while the chat was closed shows on the next render (#93)", async t => {
  const { view } = setup(t);
  await view.open(7);
  const item = view.msgIndex.get(10);
  const stale = view._renderItem(item);
  assert.equal(stale.innerHTML.includes("msg-reactions"), false);
  item.msg = message(10, 7, { reactions: [{ emoji: "👍", count: 1, mine: false }] });
  const fresh = view._renderItem(item);
  assert.notEqual(fresh, stale);
  assert.equal(fresh.innerHTML.includes("👍"), true);
});

test("a reaction-only tail refetch updates the open chat (#93)", async t => {
  const { view, core, node } = setup(t);
  await view.open(7);
  const row = document.createElement("div");
  row.dataset.msgid = "10";
  row.className = "msg-row";
  const bubble = document.createElement("div");
  bubble.className = "bubble";
  row.append(bubble);
  node("history").appendChild(row);
  view._rowCache.set("m10", row);
  view._rowSigCache.set("m10", view._rowSignature(message(10, 7)));
  view.tailRefetchGapMs = 0;
  const reacted = message(10, 7, { reactions: [{ emoji: "👍", count: 1, mine: false }] });
  core.getMessages = async () => page(reacted);
  await view.onMsgsChanged(7, {});
  assert.equal(bubble.querySelector(".msg-reactions").innerHTML.includes("👍"), true);
});

test("a tail refetch hydrates quote metadata that arrived after the row (#836)", async t => {
  const { view, core, node } = setup(t);
  await view.open(7);
  const row = document.createElement("div");
  row.dataset.msgid = "10";
  node("history").appendChild(row);
  view._rowCache.set("m10", row);
  view._rowSigCache.set("m10", view._rowSignature(message(10, 7)));
  view.tailRefetchGapMs = 0;
  core.getMessages = async () => page(message(10, 7, {
    quote: { id: 9, text: "original", fromContact: { name: "V" } },
  }));

  await view.onMsgsChanged(7, {});

  assert.equal(view.msgIndex.get(10).msg.quote.id, 9);
  assert.match(node("history").children[0].innerHTML, /msg-quote/);
  assert.match(node("history").children[0].innerHTML, /original/);
});

test("a reaction on an unmounted cached row patches the cache and does not notify height", async t => {
  const { view } = setup(t);
  await view.open(7);
  const row = reactionRow();
  view._rowCache.set("m10", row);
  view._rowSigCache.set("m10", view._rowSignature(message(10, 7)));

  view.onMsgUpdated(7, message(10, 7, { reactions: [{ emoji: "🎉", count: 1, mine: false }] }));
  assert.equal(view._rowCache.get("m10"), row);
  assert.equal(row.querySelector(".msg-reactions").innerHTML.includes("🎉"), true);
  assert.equal(view.vs.heightCalls.length, 0);
});

test("loop transfer percent patches the bar in place", async t => {
  const { view, node } = setup(t);
  await view.open(7);
  const row = document.createElement("div");
  row.dataset.msgid = "10";
  row.className = "msg-row";
  const bar = document.createElement("progress");
  bar.className = "mfp-bar";
  const pct = document.createElement("div");
  pct.className = "mfp-pct";
  const status = document.createElement("span");
  status.textContent = "Sending…";
  const num = document.createElement("span");
  num.textContent = "40%";
  pct.append(status, num);
  row.append(bar, pct);
  node("history").appendChild(row);
  const base = message(10, 7, {
    viewtype: "file", fileName: "a.bin", filePath: "/a.bin", state: "pending",
    transfer: { dir: "send", pct: 40, bps: 1000 },
  });
  view.msgIndex.get(10).msg = base;
  view._rowSigCache.set("m10", view._rowSignature(base));
  view._rowCache.set("m10", row);

  view.onMsgUpdated(7, message(10, 7, {
    viewtype: "file", fileName: "a.bin", filePath: "/a.bin", state: "pending",
    transfer: { dir: "send", pct: 60, bps: 2000 },
  }));
  assert.equal(node("history").children[0], row);
  assert.equal(view.vs.heightCalls.length, 0);
  assert.equal(Number(bar.value), 60);
  assert.equal(num.textContent, "60% · 2.0 KB/s");

  view.onMsgUpdated(7, message(10, 7, {
    viewtype: "file", fileName: "a.bin", filePath: "/a.bin", state: "pending",
    transfer: { dir: "send", pct: 60, bps: 2000 },
  }));
  assert.equal(view.vs.heightCalls.length, 0, "identical percent does not rebuild");
});

test("loop transfer progress rebuilds the open row", async t => {
  const { view, node } = setup(t);
  await view.open(7);
  const row = document.createElement("div");
  row.dataset.msgid = "10";
  node("history").appendChild(row);
  const packing = message(10, 7, {
    viewtype: "file", fileName: "a.bin", filePath: "/a.bin", state: "pending",
    transfer: { packing: true, dir: "send", pct: 0 },
  });
  view.onMsgUpdated(7, packing);
  const afterPack = view.vs.heightCalls.length;
  view.onMsgUpdated(7, packing);
  assert.equal(view.vs.heightCalls.length, afterPack, "identical transfer does not rebuild");
  view.onMsgUpdated(7, message(10, 7, {
    viewtype: "file", fileName: "a.bin", filePath: "/a.bin", state: "pending",
    transfer: { dir: "send", pct: 40, bps: 1000 },
  }));
  assert.equal(view.vs.heightCalls.length, afterPack + 1);
  assert.match(node("history").children[0].innerHTML, /Sending/);
  assert.match(node("history").children[0].innerHTML, /40%/);
});

test("an unseen receive card is inserted from msg-updated", async t => {
  const { view } = setup(t);
  await view.open(7);
  view.onMsgUpdated(7, message(11, 7, {
    from: 0, viewtype: "file", fileName: "b.bin", filePath: "",
    transfer: { pct: 0, dir: "recv" },
  }));
  assert.equal(view.msgIndex.get(11).msg.transfer.dir, "recv");
  view.onMsgUpdated(7, message(11, 7, {
    from: 0, viewtype: "file", fileName: "b.bin", filePath: "",
    transfer: { pct: 20, dir: "recv" },
  }));
  assert.equal(view.msgIndex.get(11).msg.transfer.pct, 20);
});

test("a stale tail refetch does not wipe a newer file path or percent", async t => {
  const { view, core, node } = setup(t);
  await view.open(7);
  view.tailRefetchGapMs = 0;
  const row = document.createElement("div");
  row.dataset.msgid = "10";
  node("history").appendChild(row);
  const mid = message(10, 7, {
    from: 0, viewtype: "video", fileName: "clip.mp4", filePath: "",
    downloadState: "Done", transfer: { pct: 40, dir: "recv" },
  });
  view.msgIndex.get(10).msg = mid;
  view._rowSigCache.set("m10", view._rowSignature(mid));
  const done = message(10, 7, {
    from: 0, viewtype: "video", fileName: "clip.mp4", filePath: "/tmp/clip.mp4",
    downloadState: "Done",
  });
  core.getMessages = async () => {
    view.onMsgUpdated(7, done);
    return page(mid);
  };
  await view.onMsgsChanged(7, {});
  const html = node("history").children[0].innerHTML;
  assert.match(html, /velta-video/);
  assert.equal(view.msgIndex.get(10).msg.filePath, "/tmp/clip.mp4");
  assert.equal(view.msgIndex.get(10).msg.transfer, undefined);

  const bar = document.createElement("progress");
  bar.className = "mfp-bar";
  const pct = document.createElement("div");
  pct.className = "mfp-pct";
  const num = document.createElement("span");
  num.textContent = "40%";
  pct.append(document.createElement("span"), num);
  const live = document.createElement("div");
  live.dataset.msgid = "11";
  live.append(bar, pct);
  node("history").appendChild(live);
  const at40 = message(11, 7, {
    viewtype: "file", fileName: "a.bin", filePath: "/a.bin", state: "pending",
    transfer: { dir: "send", pct: 40, bps: 1000 },
  });
  view.msgIndex.set(11, { type: "msg", key: "m11", msg: at40 });
  view._rowSigCache.set("m11", view._rowSignature(at40));
  const at100 = message(11, 7, {
    viewtype: "file", fileName: "a.bin", filePath: "/a.bin", state: "pending",
    transfer: { dir: "send", pct: 100, bps: 1000 },
  });
  const at98 = message(11, 7, {
    viewtype: "file", fileName: "a.bin", filePath: "/a.bin", state: "pending",
    transfer: { dir: "send", pct: 98, bps: 1000 },
  });
  core.getMessages = async () => {
    view.onMsgUpdated(7, at100);
    return page(at98);
  };
  await view.onMsgsChanged(7, {});
  assert.equal(Number(bar.value), 100);
  assert.equal(view.msgIndex.get(11).msg.transfer.pct, 100);
});

test("a tail refetch does not replace a live receive bar with an empty card", async t => {
  const { view, core, node } = setup(t);
  await view.open(7);
  view.tailRefetchGapMs = 0;
  const row = document.createElement("div");
  row.dataset.msgid = "12";
  row.innerHTML = "Receiving… 99%";
  node("history").appendChild(row);
  const live = message(12, 7, {
    from: 0, viewtype: "image", fileName: "shot.webp", filePath: "",
    downloadState: "Done", transfer: { pct: 99, dir: "recv" },
  });
  view.msgIndex.set(12, { type: "msg", key: "m12", msg: live });
  view._rowSigCache.set("m12", view._rowSignature(live));
  core.getMessages = async () => page(message(12, 7, {
    from: 0, viewtype: "image", fileName: "shot.webp", filePath: "",
    downloadState: "Done",
  }));
  await view.onMsgsChanged(7, {});
  assert.equal(view.msgIndex.get(12).msg.transfer.pct, 99);
  assert.equal(row.innerHTML, "Receiving… 99%");

  const opened = message(12, 7, {
    from: 0, viewtype: "image", fileName: "shot.webp", filePath: "/tmp/shot.webp",
    downloadState: "Done",
  });
  core.getMessages = async () => page(opened);
  await view.onMsgsChanged(7, {});
  assert.equal(view.msgIndex.get(12).msg.filePath, "/tmp/shot.webp");
  assert.equal(view.msgIndex.get(12).msg.transfer, undefined);
});

test("a loop download click does not ask core for a synthetic id", async t => {
  const { view, core } = setup(t);
  await view.open(7);
  view.chat.isP2p = true;
  let called = false;
  core.downloadFullMessage = () => { called = true; };
  await view._downloadMedia(10);
  assert.equal(called, false);
  view.msgIndex.get(10).msg.filePath = "/tmp/clip.mp4";
  view.msgIndex.get(10).msg.fileName = "clip.mp4";
  let opened = null;
  view._openFile = (p, n) => { opened = [p, n]; };
  await view._downloadMedia(10);
  assert.equal(called, false);
  assert.deepEqual(opened, ["/tmp/clip.mp4", "clip.mp4"]);
});

test("a transfer-only tail refetch updates the open row", async t => {
  const { view, core, node } = setup(t);
  await view.open(7);
  const row = document.createElement("div");
  row.dataset.msgid = "10";
  node("history").appendChild(row);
  const base = message(10, 7, {
    viewtype: "file", fileName: "a.bin", filePath: "/a.bin",
    transfer: { pct: 0, dir: "recv" },
  });
  view.msgIndex.get(10).msg = base;
  view._rowSigCache.set("m10", view._rowSignature(base));
  view.tailRefetchGapMs = 0;
  core.getMessages = async () => page(message(10, 7, {
    viewtype: "file", fileName: "a.bin", filePath: "/a.bin",
    transfer: { pct: 50, dir: "recv" },
  }));
  await view.onMsgsChanged(7, {});
  assert.match(node("history").children[0].innerHTML, /50%/);
  assert.match(node("history").children[0].innerHTML, /Receiving/);
});

test("msgs-changed bursts collapse into one refetch per gap with fresh carried through", async t => {
  const { view, core } = setup(t);
  await view.open(7);
  const calls = [];
  core.getMessages = async (id, opts) => { calls.push(opts); return page(message(10, id)); };
  view.tailRefetchGapMs = 40;

  await view.onMsgsChanged(7, {});
  assert.equal(calls.length, 1, "the first refetch in a window runs immediately");

  view.onMsgsChanged(7, {});
  view.onMsgsChanged(7, { fresh: true });
  assert.equal(calls.length, 1, "bursts inside the gap are suppressed");

  await wait(120); // trailing refetch
  assert.equal(calls.length, 2, "exactly one trailing refetch runs after the burst");
  assert.equal(calls[1].fresh, true, "the trailing refetch inherits the freshest request");
});

test("a trailing notice still pages down from the last message (#851)", async t => {
  const { view, core } = setup(t);
  await view.open(7);
  view.items.push({ type: "notice", key: "n1:5", notice: { msgId: 1, chatId: 7, contactId: 5, emoji: "😉", ts: Date.now() } });
  view.hasNewer = true;
  const calls = [];
  core.getMessages = async (id, opts) => {
    calls.push(opts);
    return { messages: [message(11, id)], hasNewer: false };
  };
  await view._loadNewer();
  assert.equal(calls[0].afterId, 10);
  assert.deepEqual(loadedIds(view), [10, 11]);
});

test("a trailing notice still gap-fills from the last message (#851)", async t => {
  const { view, core } = setup(t);
  await view.open(7);
  view.items.push({ type: "notice", key: "n1:5", notice: { msgId: 1, chatId: 7, contactId: 5, emoji: "😉", ts: Date.now() } });
  view.hasNewer = false;
  view.tailRefetchGapMs = 0;
  const calls = [];
  core.getMessages = async (id, opts) => {
    calls.push(opts);
    if (opts.afterId != null) return { messages: [message(11, id)], hasNewer: true };
    return { messages: [message(80, id)] };
  };
  await view.onMsgsChanged(7, {});
  assert.equal(calls.find(c => c.afterId != null)?.afterId, 10);
});

test("msgs-changed loads the next contiguous page from a partial window (#836)", async t => {
  const { view, core } = setup(t);
  await view.open(7);
  view.hasNewer = true;
  view.tailRefetchGapMs = 0;
  const calls = [];
  core.getMessages = async (id, opts) => {
    calls.push(opts);
    return { messages: [message(11, id), message(12, id)], hasMore: true, hasNewer: false };
  };

  await view.onMsgsChanged(7, {});

  assert.deepEqual(calls, [{ afterId: 10, limit: 40 }]);
  assert.deepEqual([...view.msgIndex.keys()], [10, 11, 12]);
  assert.equal(view.hasNewer, false);
});

test("a known chat's msgs-changed refetches without forcing fresh (#43)", async t => {
  const { view, core } = setup(t);
  await view.open(7);
  const calls = [];
  core.getMessages = async (id, opts) => { calls.push(opts); return page(message(10, id)); };
  view.tailRefetchGapMs = 40;

  core.dispatchEvent(new CustomEvent("msgs-changed", { detail: { chatId: 7 } }));
  await wait(80);
  assert.equal(calls.length, 1, "the known-chat event refetched the tail");
  assert.equal(calls[0].fresh, false, "known chat: no forced id-list rebuild");

  core.dispatchEvent(new CustomEvent("msgs-changed", { detail: { chatId: 0 } }));
  await wait(80);
  assert.equal(calls.length, 2, "the unknown-scope event refetched");
  assert.equal(calls[1].fresh, true, "unknown scope still rebuilds the ids");
});

test("incoming bursts near the bottom collapse to one markRead after the debounce", async t => {
  const { view, core } = setup(t);
  await view.open(7);
  view.markReadDebounceMs = 5;
  let reads = 0;
  core.markRead = async () => { reads++; };

  // Sit "near the bottom" so onIncoming takes the read path.
  view.scrollEl.scrollTop = 520; // 1000 - 520 - 500 < 220

  view.onIncoming(7, message(11, 7)); view.flushArrivals(); // batched per frame
  view.onIncoming(7, message(12, 7)); view.flushArrivals(); // batched per frame
  assert.equal(reads, 0, "no markRead while the debounce window is open");

  await wait(30);
  assert.equal(reads, 1, "the burst collapses to exactly one markRead");
});

test("a pending debounced read is flushed on close", async t => {
  const { view, core } = setup(t);
  await view.open(7);
  view.markReadDebounceMs = 10_000;
  let reads = 0;
  core.markRead = async () => { reads++; };
  view.scrollEl.scrollTop = 520;

  view.onIncoming(7, message(11, 7)); view.flushArrivals(); // batched per frame
  assert.equal(reads, 0, "scheduled, not fired");
  view.close();
  assert.equal(reads, 1, "close must flush the pending markRead");
});

test("isMediaFilePath classifies openable media for the Android lightbox path", async t => {
  const { isMediaFilePath } = await import("../app/js/chat-view.js");
  assert.equal(isMediaFilePath("/data/x/abc.webp"), true, "animated webp opens in the lightbox");
  assert.equal(isMediaFilePath("/data/x/photo.JPG"), true, "case-insensitive");
  assert.equal(isMediaFilePath("/data/x/doc.pdf"), false, "non-media stays out of the lightbox");
  assert.equal(isMediaFilePath(""), false);
});

test("Android open of a non-media file goes through the decrypted open_document copy (#279)", async t => {
  const { view } = setup(t);
  await view.open(7);
  const desc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { value: { userAgent: "Mozilla/5.0 (Android 15; Mobile)" }, configurable: true });
  const calls = [];
  const prevTauri = window.__TAURI__;
  window.__TAURI__ = { core: { invoke: async (cmd, args) => { calls.push([cmd, args]); return ""; } } };
  t.after(() => {
    if (desc) Object.defineProperty(globalThis, "navigator", desc);
    window.__TAURI__ = prevTauri;
  });

  view._openFile("/data/x/dc.db-blobs/doc.pdf", "doc.pdf");
  await new Promise(r => setTimeout(r, 0));
  assert.deepEqual(calls.map(c => c[0]), ["open_document"], "no opener call on the blobdir path");
  assert.equal(calls[0][1].src, "/data/x/dc.db-blobs/doc.pdf");
  assert.equal(calls[0][1].name, "doc.pdf");
});

test("fetch-then-jump walks older pages until the target message loads", async t => {
  const { view, core } = setup(t);
  await view.open(7);
  view.jumpSeekAttempts = 1;
  view.jumpSeekDelayMs = 1;
  const beforeIds = [];
  core.getMessage = async (id) => ({ id, chatId: 7 });
  core.getMessages = async (id, opts) => {
    beforeIds.push(opts.beforeId);
    if (opts.beforeId === 10) return { messages: [message(9, 7)], hasMore: true };
    return { messages: [message(8, 7), message(7, 7)], hasMore: false };
  };

  await held(view._jumpToMessage(7));

  assert.deepEqual(beforeIds, [10, 9], "walks beforeId chain from the oldest loaded id");
  assert.equal(view._hasItem(7), true, "target message is loaded");
  assert.equal(view.hasMore, false);
});

test("jump gives up with a toast when history is exhausted without the target", async t => {
  const { view, core } = setup(t);
  await view.open(7);
  view.jumpMaxPages = 3;
  view.jumpSeekAttempts = 1;
  core.getMessage = async (id) => ({ id, chatId: 7 });
  core.getMessages = async () => ({ messages: [message(50, 7)], hasMore: false });
  const toasts = document.getElementById("toasts");
  const before = toasts ? toasts.children.length : 0;

  await view._jumpToMessage(7);

  const after = toasts ? toasts.children.length : before;
  assert.equal(after, before + 1, "give-up toast shown");
  assert.equal(view._hasItem(7), false);
});

test("a quote whose parent never arrived does not page history", async t => {
  const { view, core } = setup(t);
  await view.open(7);
  const pages = [];
  core.getMessages = async (id, opts) => { pages.push(opts); return page(message(10, id)); };
  core.getMessage = async () => { throw new Error("Message 99 does not exist for account 1"); };
  const toasts = document.getElementById("toasts");
  const before = toasts ? toasts.children.length : 0;

  await view._jumpToMessage(0);
  await view._jumpToMessage(99);
  core.getMessage = async () => ({ id: 99, chatId: 3 });
  await view._jumpToMessage(99);

  assert.equal(pages.length, 0, "no history page when the parent is not in this chat");
  assert.equal(toasts.children.length, before + 3, "each miss toasts and stays");
  assert.equal(view._hasItem(10), true, "the open window stays put");
});

test("composer Enter respects the send-on-enter setting", async t => {
  const { view, core } = setup(t);
  await view.open(7);
  const input = document.getElementById("composer-input");
  let sent = 0;
  core.sendMessage = async () => { sent++; return message(99, 7, { text: "hi" }); };

  // Default (unset = on): Enter sends and clears the input.
  localStorage.setItem("velta-send-enter", "1");
  input.value = "hi";
  await input.fire("keydown", { key: "Enter", preventDefault() {} });
  assert.equal(sent, 1, "Enter sends when the setting is on");
  assert.equal(input.value, "", "input cleared after send");

  // Off: Enter must not send — the textarea inserts the newline natively and
  // the composer grows via its input handler.
  localStorage.setItem("velta-send-enter", "0");
  input.value = "line one";
  await input.fire("keydown", { key: "Enter", preventDefault() {} });
  assert.equal(sent, 1, "no send when the setting is off");
  assert.equal(input.value, "line one", "text untouched when the setting is off");

  // Shift+Enter is always a newline, regardless of the setting.
  localStorage.removeItem("velta-send-enter");
  await input.fire("keydown", { key: "Enter", shiftKey: true, preventDefault() {} });
  assert.equal(sent, 1, "shift+enter never sends");
});

test("a saved copy renders the show-in-chat arrow", async t => {
  const { view } = setup(t);
  await view.open(7);
  const item = view.msgIndex.get(10);
  item.msg = { ...item.msg, originalMsgId: 42 };
  const el = view._renderItem(item);
  assert.match(el.className, /has-original/);
  assert.match(el.innerHTML, /data-act="show-original"/);
  assert.match(el.innerHTML, /Show in chat/);

  item.msg = { ...item.msg, originalMsgId: null };
  const plain = view._buildItem(item);
  assert.equal(plain.innerHTML.includes("show-original"), false);
});

test("image and video boxes are width-first with a px-only width (#27)", async t => {
  const { view } = setup(t);
  await view.open(7);
  const dims = { dimensionsWidth: 1080, dimensionsHeight: 2400, filePath: "x.jpg", downloadState: "Done" };

  // The harness Element stub does not parse innerHTML — assert on the
  // built HTML string directly.
  const imgHtml = view._buildItem({ type: "msg", msg: message(10, 7, { viewtype: "image", ...dims }) }).innerHTML;
  assert.match(imgHtml, /width:min\(1080px, 480px, calc\(min\(45vh, 450px\) \* 0\.4500\)/, "px-only width formula");
  assert.match(imgHtml, /aspect-ratio:1080 \/ 2400/);
  assert.doesNotMatch(imgHtml, /height:min\(/, "no height-first box");

  const vidHtml = view._buildItem({ type: "msg", msg: message(10, 7, { viewtype: "video", ...dims }) }).innerHTML;
  assert.match(vidHtml, /width:min\(1080px, 480px, calc\(min\(var\(--vh\) \* \.45, 260px\) \* 0\.4500\)/);
  assert.doesNotMatch(vidHtml, /height:min\(/);
});

test("show in chat opens the source chat and jumps to the original", async t => {
  const { view, core } = setup(t);
  await view.open(7);
  const opened = [];
  const jumps = [];
  view.onOpenChat = async (id) => {
    opened.push(id);
    view.chat = { id, kind: "single" };
  };
  view._jumpToMessage = (id) => { jumps.push(id); };
  core.getMessage = async (id) => ({ id, chatId: 3 });

  await view._showOriginal({ originalMsgId: 42 });
  assert.deepEqual(opened, [3]);
  assert.deepEqual(jumps, [42]);

  opened.length = 0;
  jumps.length = 0;
  core.getMessage = async (id) => ({ id, chatId: 7 });
  view.chat = { id: 7, kind: "saved" };
  await view._showOriginal({ originalMsgId: 42 });
  assert.deepEqual(opened, [], "same chat does not reopen");
  assert.deepEqual(jumps, [42]);

  jumps.length = 0;
  core.getMessage = async () => null;
  await view._showOriginal({ originalMsgId: 99 });
  assert.deepEqual(jumps, []);
});

function selectableRow(text = "hello there friend") {
  const row = document.createElement("div");
  row.className = "msg-row";
  row.dataset.msgid = "10";
  const bubble = document.createElement("div");
  bubble.className = "bubble";
  const body = document.createElement("div");
  body.className = "msg-text";
  body.textContent = text;
  bubble.append(body);
  row.append(bubble);
  return row;
}

function installSelection(t, node, text) {
  const desc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  let copied = null;
  Object.defineProperty(globalThis, "navigator", {
    value: { clipboard: { writeText: (s) => { copied = s; return Promise.resolve(); } }, userAgent: "test" },
    configurable: true,
  });
  const prevSel = window.getSelection;
  window.getSelection = () => ({
    isCollapsed: !text,
    rangeCount: text ? 1 : 0,
    toString: () => text,
    getRangeAt: () => ({ commonAncestorContainer: node }),
    removeAllRanges() {},
  });
  t.after(() => {
    window.getSelection = prevSel;
    if (desc) Object.defineProperty(globalThis, "navigator", desc);
  });
  return () => copied;
}

test("Select text opens an in-bubble bar and blocks the message menu", async t => {
  const { view, node } = setup(t);
  await view.open(7);
  const row = selectableRow();
  node("history").appendChild(row);
  const text = row.querySelector(".msg-text");

  view._msgContextMenu(view.msgIndex.get(10), 8, 8);
  const menu = node("popups").querySelector(".ctx-menu");
  const select = [...menu.querySelectorAll("button")].find(b => b.innerHTML.includes(">Select text<"));
  assert.ok(select, "the message menu offers Select text");
  assert.ok(select.innerHTML.includes("M18 4.5v15"), "Select text uses the cursor icon");
  assert.equal(select.innerHTML.includes("M5 15V5"), false);
  await select.fire("click");

  assert.ok(text.className.split(/\s+/).includes("text-selecting"));
  const bar = row.querySelector(".msg-select-bar");
  assert.deepEqual(bar.children.map(b => b.textContent), ["Reply", "Copy", "Close"]);
  assert.equal(bar, row.querySelector(".bubble").children[0], "the bar sits at the top of the bubble");
  assert.deepEqual(view.vs.heightCalls, ["m10"]);

  view._updateQuoteSel();
  assert.equal(view._quoteSel, null, "the selection tracker stays idle while the Select-text bar is up");

  node("popups").replaceChildren();
  view._msgContextMenu(view.msgIndex.get(10), 8, 8);
  assert.equal(node("popups").querySelector(".ctx-menu"), null, "the menu cannot open while selecting");

  const outside = document.createElement("div");
  view._textSelect.exit({ target: outside });
  assert.equal(view._textSelect, null);
  assert.equal(text.className.includes("text-selecting"), false);
  assert.equal(row.querySelector(".msg-select-bar"), null);
  assert.deepEqual(view.vs.heightCalls, ["m10", "m10"]);
});

test("Reply quotes the selected span and Copy writes that span", async t => {
  const { view, node } = setup(t);
  await view.open(7);
  const row = selectableRow("hello there friend");
  node("history").appendChild(row);
  const text = row.querySelector(".msg-text");
  const copied = installSelection(t, text, "there");

  view._enterBubbleTextSelection(row);
  view._textSelect.exit({ target: text });
  assert.ok(view._textSelect, "a tap on the selected text stays in the mode");
  view._textSelect.exit({ target: row.querySelector(".msg-select-btn") });
  assert.ok(view._textSelect, "a tap on the bar stays in the mode");

  const click = { preventDefault() {}, stopPropagation() {} };
  await row.querySelector(".msg-select-bar").children.find(b => b.textContent === "Reply").fire("click", click);
  assert.equal(view.replyFragment, "there");
  assert.equal(view.replyTo.id, 10);
  assert.equal(view._textSelect, null);

  view._enterBubbleTextSelection(row);
  await row.querySelector(".msg-select-bar").children.find(b => b.textContent === "Copy").fire("click", click);
  assert.equal(copied(), "there");
  assert.equal(view._textSelect, null);
});

test("a read-only chat's select bar has no Reply", async t => {
  const { view, node } = setup(t);
  await view.open(7);
  const row = selectableRow();
  node("history").appendChild(row);
  view.readOnly = true;
  view._enterBubbleTextSelection(row);
  assert.deepEqual(row.querySelector(".msg-select-bar").children.map(b => b.textContent), ["Copy", "Close"]);
});

test("Select text is offered for a caption, Copy text stays plain-text only", async t => {
  const { view, node } = setup(t);
  await view.open(7);
  const item = view.msgIndex.get(10);
  item.msg = { ...item.msg, viewtype: "image", text: "caption" };
  view._msgContextMenu(item, 4, 4);
  const html = [...node("popups").querySelector(".ctx-menu").querySelectorAll("button")].map(b => b.innerHTML);
  assert.ok(html.some(h => h.includes(">Select text<")));
  assert.equal(html.some(h => h.includes(">Copy text<")), false);
});

test("Download saves an image, a video, or a file from the message menu", async t => {
  const { view, node, core } = setup(t);
  await view.open(7);
  const item = view.msgIndex.get(10);
  const labels = () => [...node("popups").querySelector(".ctx-menu").querySelectorAll("button")].map(b => b.innerHTML);

  view._msgContextMenu(item, 4, 4);
  assert.equal(labels().some(h => h.includes(">Download<")), false, "plain text has no Download");

  node("popups").replaceChildren();
  item.msg = { ...item.msg, viewtype: "sticker", text: "", filePath: "stickers/a.webp", fileName: "a.webp", downloadState: "Done" };
  view._msgContextMenu(item, 4, 4);
  assert.equal(labels().some(h => h.includes(">Download<")), false, "a sticker keeps Save sticker");

  for (const viewtype of ["video", "file"]) {
    node("popups").replaceChildren();
    item.msg = { ...item.msg, viewtype, filePath: "blobs/a.bin", fileName: "clip.bin", downloadState: "Done" };
    view._msgContextMenu(item, 4, 4);
    assert.ok(labels().some(h => h.includes(">Download<")), viewtype);
  }

  node("popups").replaceChildren();
  item.msg = { ...item.msg, viewtype: "image", text: "", fileName: "shot.jpg", filePath: null, downloadState: "Available" };
  node("popups").replaceChildren();
  let read = null;
  core.downloadFullMessage = async (id) => { assert.equal(id, 10); };
  core.getMessage = async () => ({ ...item.msg, downloadState: "Done", filePath: "/accounts/a/shot.jpg" });
  core.transport = { readCoreFile: async (path) => { read = path; return new Uint8Array([1, 2, 3]); } };
  const prevCreate = URL.createObjectURL;
  const prevRevoke = URL.revokeObjectURL;
  URL.createObjectURL = () => "blob:velta-test";
  URL.revokeObjectURL = () => {};
  t.after(() => {
    if (prevCreate) URL.createObjectURL = prevCreate;
    URL.revokeObjectURL = typeof prevRevoke === "function" ? (u) => { try { prevRevoke(u); } catch {} } : () => {};
  });
  let saved = null;
  const orig = document.createElement;
  document.createElement = (tag) => {
    const el = orig(tag);
    if (tag === "a") el.click = () => { saved = el.download; };
    return el;
  };
  view._msgContextMenu(item, 4, 4);
  // #548: images say "Save image" (not Download), and Copy image stays off —
  // the message is not downloaded yet (no filePath) so there is nothing to
  // put on the clipboard. The menu renders as the desktop bar or the touch
  // sheet depending on the (stubbed) pointer — the menuId element property
  // is stable across both (the fake document does not reflect dataset to
  // attributes).
  const byMenuId = (id) => [...node("popups").querySelectorAll("button")]
    .find((b) => b.dataset?.menuId === id);
  const saveBtn = byMenuId("save-image");
  assert.ok(saveBtn, "images save via Save image");
  assert.ok(!byMenuId("copy-image"), "no bytes yet: no Copy image");
  await saveBtn.fire("click");
  await wait(50);
  assert.equal(read, "/accounts/a/shot.jpg");
  assert.equal(saved, "shot.jpg");
});

test("a second finger cancels long-press and does not select text", async t => {
  const { view, node } = setup(t);
  await view.open(7);
  const item = view.msgIndex.get(10);
  const row = view._buildItem(item);
  const bubble = document.createElement("div");
  bubble.className = "bubble";
  const text = document.createElement("div");
  text.className = "msg-text";
  text.textContent = "hello";
  bubble.append(text);
  row.append(bubble);

  let opened = 0;
  const orig = view._msgContextMenu.bind(view);
  view._msgContextMenu = (...args) => { opened++; return orig(...args); };

  await row.fire("touchstart", { touches: [{ clientX: 2, clientY: 2 }] });
  await wait(600);
  assert.equal(opened, 1, "a still long-press still opens the menu");

  opened = 0;
  node("popups").replaceChildren();
  await row.fire("touchstart", { touches: [{ clientX: 2, clientY: 2 }] });
  await row.fire("touchstart", { touches: [{ clientX: 2, clientY: 2 }, { clientX: 8, clientY: 9 }] });
  await row.fire("touchend", { touches: [] });
  await wait(600);
  assert.equal(opened, 0, "a second finger cancels the long-press timer");
  assert.equal(text.className.includes("text-selecting"), false);
  assert.equal(row.querySelector(".msg-select-bar"), null);
});

test("Close clears the selection while the text is still selectable", async t => {
  const { view, node } = setup(t);
  await view.open(7);
  const row = selectableRow("hello there");
  node("history").appendChild(row);
  const text = row.querySelector(".msg-text");
  let clearedWhileSelectable = false;
  window.getSelection = () => ({
    rangeCount: 1,
    isCollapsed: false,
    toString: () => "hello",
    getRangeAt: () => ({ commonAncestorContainer: text }),
    removeAllRanges() {
      if (text.className.split(/\s+/).includes("text-selecting")) clearedWhileSelectable = true;
    },
  });
  t.after(() => { delete window.getSelection; });

  view._enterBubbleTextSelection(row);
  const closeBtn = [...row.querySelector(".msg-select-bar").children].find(b => b.textContent === "Close");
  let prevented = false;
  await closeBtn.fire("pointerdown", { preventDefault() { prevented = true; }, stopPropagation() {} });
  assert.equal(prevented, false, "Close lets the WebView dismiss its handles");
  await closeBtn.fire("click", { preventDefault() {}, stopPropagation() {} });
  assert.equal(clearedWhileSelectable, true, "the range is cleared before user-select flips to none");
  assert.equal(text.className.includes("text-selecting"), false);
  assert.equal(text.style.userSelect, "", "the inline user-select override does not stick");
  assert.equal(view._textSelect, null);
});

test("Select text is hidden on a fine pointer and shown on a coarse one", async t => {
  const { view, node } = setup(t);
  await view.open(7);
  const item = view.msgIndex.get(10);
  t.after(() => { delete globalThis.matchMedia; });

  globalThis.matchMedia = (q) => ({ matches: q === "(hover: hover) and (pointer: fine)" });
  view._msgContextMenu(item, 4, 4);
  let menu = node("popups").querySelector(".ctx-menu");
  let html = [...menu.querySelectorAll("button")].map(b => b.innerHTML);
  assert.equal(menu.className.includes("msg-sheet"), false, "a fine pointer keeps the vertical menu");
  assert.equal(html.some(h => h.includes(">Select text<")), false, "desktop menu has no Select text");
  assert.ok(html.some(h => h.includes(">Copy<")));

  node("popups").replaceChildren();
  globalThis.matchMedia = () => ({ matches: false });
  view._msgContextMenu(item, 4, 4);
  menu = node("popups").querySelector(".ctx-menu");
  html = [...menu.querySelectorAll("button")].map(b => b.innerHTML);
  assert.ok(menu.className.includes("msg-sheet"), "a coarse pointer gets the bottom sheet");
  assert.ok(html.some(h => h.includes(">Select text<")), "a coarse pointer still gets Select text");
  const reply = [...menu.querySelectorAll("button")].find(b => b.innerHTML.includes(">Reply<"));
  const forward = [...menu.querySelectorAll("button")].find(b => b.innerHTML.includes(">Forward<"));
  assert.equal(reply.parent, forward.parent, "Reply and Forward share a row");
  const more = menu.querySelector(".msg-react-more");
  assert.ok(more, "the last reaction cell opens the emoji tray");
  await more.fire("click");
  const tray = menu.querySelector(".msg-emoji-tray");
  const reacts = menu.querySelector(".msg-reacts");
  assert.equal(tray.hidden, false);
  // Sheet: the picker takes over the whole body (CSS .picking), reacts stay in the DOM.
  assert.ok(reacts);
  assert.ok(String(menu.className).includes("picking") || menu.classList?.contains?.("picking"), "sheet switches to picker mode");
  const search = tray.querySelector("input");
  search.value = "heart";
  await search.fire("input");
  assert.ok([...menu.querySelectorAll(".msg-emoji")].some(b => b.textContent === "❤️"));
  await menu.querySelector(".msg-emoji-back").fire("click");
  assert.equal(tray.hidden, true);
  assert.equal(reacts.hidden, false);
  assert.equal(search.value, "");
});

test("the message menu has no Read up to here item", async t => {
  const { view, node } = setup(t);
  await view.open(7);
  const item = view.msgIndex.get(10);
  view._tracked = true;
  view._msgContextMenu(item, 4, 4);
  let labels = [...node("popups").querySelector(".ctx-menu").querySelectorAll("button")].map(b => b.innerHTML);
  assert.equal(labels.some(h => h.includes("Read up to here")), false);
  assert.equal(labels.some(h => h.includes("Remove read marker")), false);

  view.readMarkerId = item.msg.id;
  node("popups").replaceChildren();
  view._msgContextMenu(item, 4, 4);
  labels = [...node("popups").querySelector(".ctx-menu").querySelectorAll("button")].map(b => b.innerHTML);
  assert.equal(labels.some(h => h.includes("Read up to here") || h.includes("Remove read marker")), false);
});

function mobileGestures(t, on) {
  globalThis.matchMedia = (q) => {
    if (q === "(max-width: 720px)") return { matches: on };
    if (q === "(hover: hover) and (pointer: fine)") return { matches: !on };
    return { matches: false };
  };
  t.after(() => { delete globalThis.matchMedia; });
}

function touchOn(target) {
  return {
    target,
    closest(sel) {
      if (sel === ".bubble") return target;
      return null;
    },
  };
}

test("swipe right on a bubble replies, and only on mobile", async t => {
  const { view } = setup(t);
  await view.open(7);
  mobileGestures(t, true);
  const row = view._buildItem(view.msgIndex.get(10));
  const bubble = document.createElement("div");
  const target = touchOn(bubble);
  const move = (x, y) => row.fire("touchmove", {
    touches: [{ clientX: x, clientY: y }], target, cancelable: true, preventDefault() {},
  });

  await row.fire("touchstart", { touches: [{ clientX: 10, clientY: 40 }], target });
  await move(200, 42);
  assert.equal(bubble.style.transform, "translateX(64px)");
  await row.fire("touchend", { touches: [] });
  assert.equal(view.replyTo.id, 10);
  assert.equal(bubble.style.transform, "");

  view.replyTo = null;
  await row.fire("touchstart", { touches: [{ clientX: 10, clientY: 40 }], target });
  await move(30, 40);
  await row.fire("touchend", { touches: [] });
  assert.equal(view.replyTo, null, "a short drag does not reply");

  await row.fire("touchstart", { touches: [{ clientX: 10, clientY: 40 }], target });
  await move(14, 80);
  assert.equal(bubble.style.transform, "");
  await row.fire("touchend", { touches: [] });
  assert.equal(view.replyTo, null, "a vertical drag stays a scroll");

  view.readOnly = true;
  await row.fire("touchstart", { touches: [{ clientX: 10, clientY: 40 }], target });
  await move(80, 40);
  assert.equal(bubble.style.transform, "", "a read-only chat does not slide");
  view.readOnly = false;

  mobileGestures(t, false);
  await row.fire("touchstart", { touches: [{ clientX: 10, clientY: 40 }], target });
  await move(80, 40);
  assert.equal(bubble.style.transform, "", "a fine pointer does not swipe-reply");
});

test("swipe left on the history slides the chat column away and goes back", async t => {
  let backs = 0;
  const { view, node } = setup(t);
  view.onBack = () => { backs++; };
  await view.open(7);
  mobileGestures(t, true);
  const scroller = node("history-scroll");
  const main = node("main");
  const app = document.querySelector(".app");
  const slide = async (x) => {
    await scroller.fire("touchstart", { touches: [{ clientX: 200, clientY: 80 }] });
    await scroller.fire("touchmove", {
      touches: [{ clientX: x, clientY: 84 }], cancelable: true, preventDefault() {},
    });
  };

  await slide(120);
  assert.equal(main.style.transform, "translateX(-80px)");
  assert.ok(app.className.includes("swipe-back"));
  await scroller.fire("touchend", { touches: [] });
  assert.equal(main.style.transform, "translateX(-100%)");
  await main.fire("transitionend");
  assert.equal(backs, 1);
  assert.equal(main.style.transform, "");
  assert.equal(app.className.includes("swipe-back"), false);

  await view.open(7);
  await slide(180);
  await scroller.fire("touchend", { touches: [] });
  await main.fire("transitionend");
  assert.equal(backs, 1, "a short drag snaps back");

  view._replySwipe = true;
  await slide(100);
  assert.equal(main.style.transform, "", "a reply swipe owns the finger");
  view._replySwipe = false;

  await slide(120);
  await scroller.fire("touchend", { touches: [] });
  assert.equal(main.style.transform, "translateX(-100%)");
  view.close();
  assert.equal(main.style.transform, "translateX(100%)", "close parks the column on the closed side");
  assert.equal(app.className.includes("swipe-back"), false);
});

test("#98: back-swipe commits on the diagnostics surface (externalSurface, no session)", async t => {
  let backs = 0;
  const { view, node } = setup(t);
  // Mirror the app wiring: onBack is closeChat, whose teardown clears the flag.
  view.onBack = () => { backs++; view.close(); };
  // Simulate openDiagnosticsChat: the view is fully closed (no session) and
  // the app marks the history surface as externally owned.
  await view.open(7);
  view.close();
  assert.equal(view._isCurrent(), false, "no chat session while diagnostics owns #history");
  view.externalSurface = true;
  mobileGestures(t, true);
  const scroller = node("history-scroll");
  const main = node("main");
  const app = document.querySelector(".app");
  await scroller.fire("touchstart", { touches: [{ clientX: 200, clientY: 80 }] });
  await scroller.fire("touchmove", {
    touches: [{ clientX: 120, clientY: 84 }], cancelable: true, preventDefault() {},
  });
  assert.equal(main.style.transform, "translateX(-80px)");
  await scroller.fire("touchend", { touches: [] });
  await main.fire("transitionend");
  assert.equal(backs, 1, "the swipe closes the diagnostics chat");
  assert.equal(view.externalSurface, false, "close() clears the flag for the next surface");
  assert.equal(app.className.includes("swipe-back"), false);

  // Same state WITHOUT the flag must still spring back (regression guard).
  await view.open(7);
  view.close();
  await scroller.fire("touchstart", { touches: [{ clientX: 200, clientY: 80 }] });
  await scroller.fire("touchmove", {
    touches: [{ clientX: 120, clientY: 84 }], cancelable: true, preventDefault() {},
  });
  await scroller.fire("touchend", { touches: [] });
  await main.fire("transitionend");
  assert.equal(backs, 1, "no session and no flag: the swipe springs back");
});

// ---- Swipes that start on a link preview card (#35) ----

// Tiny DOM chain: just enough of closest() for the selectors the gesture code
// uses ("a:not(.link-preview)", "button", ".bubble", "a[href]").
function node(tag, cls = "", parent = null, attrs = {}) {
  const n = {
    tag, cls: cls.split(/\s+/).filter(Boolean), parent, style: {}, attrs,
    getAttribute: name => (name in attrs ? attrs[name] : name === "href" ? "https://example.com/x" : null),
    closest(sel) {
      for (let cur = n; cur; cur = cur.parent) {
        for (const part of sel.split(",").map(p => p.trim())) {
          if (part.startsWith(".") && cur.cls.includes(part.slice(1))) return cur;
          if (part === "a[href]" && cur.tag === "a") return cur;
          if (part === "a:not(.link-preview)" && cur.tag === "a" && !cur.cls.includes("link-preview")) return cur;
          const attr = part.match(/^\[([a-z0-9-]+)\]$/i);
          if (attr && cur.attrs?.[attr[1]] != null) return cur;
          if (part === cur.tag && part !== "a") return cur;
        }
      }
      return null;
    },
  };
  return n;
}
function cardTree() {
  const bubble = node("div", "bubble");
  const card = node("a", "link-preview", bubble);
  const title = node("span", "lp-title", card);
  const inline = node("a", "", bubble);
  return { bubble, card, title, inline };
}

test("gestureSkipTarget lets links and cards swipe but not buttons, inputs or media", async () => {
  const { gestureSkipTarget, GESTURE_SKIP_SELECTOR } = await import("../app/js/chat-view.js");
  const { bubble, card, title, inline } = cardTree();
  assert.equal(gestureSkipTarget(card), false);
  assert.equal(gestureSkipTarget(title), false, "text inside the card swipes too");
  assert.equal(gestureSkipTarget(bubble), false);
  assert.equal(gestureSkipTarget(inline), false, "inline text links swipe too");
  for (const tag of ["button", "input", "textarea", "audio"]) {
    assert.equal(gestureSkipTarget(node(tag, "", bubble)), true, `${tag} still opts out`);
  }
  const cardSpan = node("span", "invite-card", bubble);
  const join = node("button", "invite-main", cardSpan);
  const line = node("span", "invite-line", join);
  assert.equal(gestureSkipTarget(join), false, "an invite card swipes");
  assert.equal(gestureSkipTarget(line), false, "text inside the invite card swipes too");
  const dash = node("span", "xfer-card", bubble);
  const preview = node("button", "xfer-preview-btn", dash, { "data-xfer-view": "ab" });
  const dashPoster = node("video", "xfer-preview", preview);
  const folder = node("button", "xfer-folder", dash, { "data-xfer-folder": "ab" });
  const name = node("span", "xfer-name", dash);
  const foot = node("span", "xfer-foot", bubble);
  assert.equal(gestureSkipTarget(preview), false, "a Dash poster button swipes");
  assert.equal(gestureSkipTarget(dashPoster), false, "the video inside the Dash poster swipes");
  assert.equal(gestureSkipTarget(folder), false, "Show in folder swipes");
  assert.equal(gestureSkipTarget(name), false, "the Dash filename swipes");
  assert.equal(gestureSkipTarget(foot), false, "the Dash foot swipes");
  const poster = node("video", "", bubble);
  poster.controls = false;
  assert.equal(gestureSkipTarget(poster), false, "a video poster swipes");
  const scrub = node("video", "", bubble);
  scrub.controls = true;
  assert.equal(gestureSkipTarget(scrub), true, "native video controls still opt out");
  assert.equal(gestureSkipTarget(null), false);
  assert.equal(/\ba\b/.test(GESTURE_SKIP_SELECTOR.replace(/[^a-z,]/g, "").split(",").join(" ")), false);
});

test("swipe right starting on a link preview card replies, and does not open the link", async t => {
  const { view } = setup(t);
  await view.open(7);
  mobileGestures(t, true);
  const row = view._buildItem(view.msgIndex.get(10));
  const { bubble, title } = cardTree();
  const touches = (x, y) => [{ clientX: x, clientY: y }];

  await row.fire("touchstart", { touches: touches(10, 40), target: title });
  await row.fire("touchmove", { touches: touches(200, 42), target: title, cancelable: true, preventDefault() {} });
  assert.equal(bubble.style.transform, "translateX(64px)", "the bubble follows the finger from the card");
  await row.fire("touchend", { touches: [] });
  assert.equal(view.replyTo.id, 10);
  assert.equal(bubble.style.transform, "");

  // A click the WebView still synthesises right after the swipe is swallowed.
  const opened = [];
  const prevUA = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { value: { userAgent: "Android" }, configurable: true });
  window.__TAURI__ = { core: { invoke: (cmd, args) => { opened.push([cmd, args.url]); return Promise.resolve(); } } };
  t.after(() => {
    if (prevUA) Object.defineProperty(globalThis, "navigator", prevUA); else delete globalThis.navigator;
    window.__TAURI__ = null;
  });
  const click = { target: title, preventDefault() {}, stopPropagation() {} };
  await row.fire("click", click);
  assert.deepEqual(opened, [], "the swipe's follow-up click does not open the link");
});

test("a plain tap on a link preview card still opens the link", async t => {
  const { view } = setup(t);
  await view.open(7);
  mobileGestures(t, true);
  const row = view._buildItem(view.msgIndex.get(10));
  const { title } = cardTree();
  const opened = [];
  const prevUA = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { value: { userAgent: "Android" }, configurable: true });
  window.__TAURI__ = { core: { invoke: (cmd, args) => { opened.push([cmd, args.url]); return Promise.resolve(); } } };
  t.after(() => {
    if (prevUA) Object.defineProperty(globalThis, "navigator", prevUA); else delete globalThis.navigator;
    window.__TAURI__ = null;
  });

  // tap: touchstart + tiny move + touchend, then click
  await row.fire("touchstart", { touches: [{ clientX: 10, clientY: 40 }], target: title });
  await row.fire("touchmove", { touches: [{ clientX: 13, clientY: 41 }], target: title, cancelable: true, preventDefault() {} });
  await row.fire("touchend", { touches: [] });
  await row.fire("click", { target: title, preventDefault() {}, stopPropagation() {} });
  assert.deepEqual(opened, [["open_in_app_browser", "https://example.com/x"]]);
  assert.equal(view.replyTo, null, "a tap never replies");
});

test("swipe left starting on a link preview card or inline link goes back like elsewhere", async t => {
  let backs = 0;
  const { view, node: byId } = setup(t);
  view.onBack = () => { backs++; };
  await view.open(7);
  mobileGestures(t, true);
  const scroller = byId("history-scroll");
  const main = byId("main");
  const { card, title, inline } = cardTree();

  for (const target of [card, title, inline]) {
    await scroller.fire("touchstart", { touches: [{ clientX: 200, clientY: 80 }], target });
    await scroller.fire("touchmove", { touches: [{ clientX: 120, clientY: 84 }], cancelable: true, preventDefault() {} });
    assert.equal(main.style.transform, "translateX(-80px)", "the column follows from the card");
    await scroller.fire("touchend", { touches: [] });
    assert.equal(main.style.transform, "translateX(-100%)");
    await main.fire("transitionend");
  }
  assert.equal(backs, 3);

  const btn = node("button", "", card.parent);
  await scroller.fire("touchstart", { touches: [{ clientX: 200, clientY: 80 }], target: btn });
  await scroller.fire("touchmove", { touches: [{ clientX: 100, clientY: 82 }], cancelable: true, preventDefault() {} });
  assert.equal(main.style.transform, "", "a button still does not start the drag");
  await scroller.fire("touchend", { touches: [] });
});

test("link preview card markup and CSS do not invite a native drag", async () => {
  const { readFileSync } = await import("node:fs");
  const css = readFileSync(new URL("../app/css/main.css", import.meta.url), "utf8");
  const card = css.slice(css.indexOf(".link-preview {"), css.indexOf(".link-preview .lp-body"));
  assert.match(card, /-webkit-user-drag:\s*none/);
  const js = readFileSync(new URL("../app/js/link-preview.js", import.meta.url), "utf8");
  assert.match(js, /class="link-preview"[^`]*draggable="false"/);
  assert.match(js, /class="lp-img"[^`]*draggable="false"/);
});

test("swipe on a video poster replies and goes back; native controls still do not", async t => {
  const { gestureSwipeRecent } = await import("../app/js/components.js");
  const { view, node: byId } = setup(t);
  let backs = 0;
  view.onBack = () => { backs++; };
  await view.open(7);
  mobileGestures(t, true);
  const row = view._buildItem(view.msgIndex.get(10));
  const bubble = node("div", "bubble");
  const video = node("video", "", bubble);
  video.controls = false;
  const touches = (x, y) => [{ clientX: x, clientY: y }];

  await row.fire("touchstart", { touches: touches(10, 40), target: video });
  await row.fire("touchmove", { touches: touches(200, 42), target: video, cancelable: true, preventDefault() {} });
  assert.equal(bubble.style.transform, "translateX(64px)");
  await row.fire("touchend", { touches: [] });
  assert.equal(view.replyTo.id, 10);
  assert.equal(gestureSwipeRecent(), true, "the follow-up click must not open the lightbox");

  const scrub = node("video", "", bubble);
  scrub.controls = true;
  view.replyTo = null;
  await row.fire("touchstart", { touches: touches(10, 40), target: scrub });
  await row.fire("touchmove", { touches: touches(200, 42), target: scrub, cancelable: true, preventDefault() {} });
  assert.equal(bubble.style.transform, "", "controls keep the finger");
  await row.fire("touchend", { touches: [] });
  assert.equal(view.replyTo, null);

  const scroller = byId("history-scroll");
  const main = byId("main");
  await scroller.fire("touchstart", { touches: touches(200, 80), target: video });
  await scroller.fire("touchmove", { touches: touches(120, 84), target: video, cancelable: true, preventDefault() {} });
  assert.equal(main.style.transform, "translateX(-80px)");
  await scroller.fire("touchend", { touches: [] });
  await main.fire("transitionend");
  assert.equal(backs, 1);
  assert.equal(gestureSwipeRecent(), true);
});

test("swipe on an invite card replies and goes back; the follow-up click does not join", async t => {
  const { view, node: byId } = setup(t);
  let backs = 0;
  view.onBack = () => { backs++; };
  await view.open(7);
  mobileGestures(t, true);
  const row = view._buildItem(view.msgIndex.get(10));
  const bubble = node("div", "bubble");
  const card = node("span", "invite-card", bubble);
  const join = node("button", "invite-main", card);
  const touches = (x, y) => [{ clientX: x, clientY: y }];

  await row.fire("touchstart", { touches: touches(10, 40), target: join });
  await row.fire("touchmove", { touches: touches(200, 42), target: join, cancelable: true, preventDefault() {} });
  assert.equal(bubble.style.transform, "translateX(64px)");
  await row.fire("touchend", { touches: [] });
  assert.equal(view.replyTo.id, 10);

  const scroller = byId("history-scroll");
  const main = byId("main");
  await scroller.fire("touchstart", { touches: touches(200, 80), target: join });
  await scroller.fire("touchmove", { touches: touches(120, 84), target: join, cancelable: true, preventDefault() {} });
  assert.equal(main.style.transform, "translateX(-80px)");
  await scroller.fire("touchend", { touches: [] });
  await main.fire("transitionend");
  assert.equal(backs, 1);

  const prevMO = globalThis.MutationObserver;
  globalThis.MutationObserver = class { observe() {} disconnect() {} };
  const doc = globalThis.document;
  let handler;
  globalThis.document = {
    addEventListener(type, fn) { if (type === "click") handler = fn; },
    removeEventListener() {},
    body: doc.body,
    querySelector() { return null; },
    hidden: false,
  };
  try {
    const { bindInviteInterception } = await import("../app/js/invites.js");
    const joins = [];
    bindInviteInterception(raw => joins.push(raw));
    const ev = {
      target: join,
      preventDefault() { ev.defaultPrevented = true; },
      stopPropagation() { ev.stopped = true; },
    };
    await handler(ev);
    assert.equal(joins.length, 0);
    assert.equal(ev.defaultPrevented, true);
    assert.equal(ev.stopped, true);
  } finally {
    globalThis.MutationObserver = prevMO;
    globalThis.document = doc;
  }
});

test("swipe on a Velta Dash card replies and goes back; the follow-up click does not open", async t => {
  const { gestureSwipeRecent } = await import("../app/js/components.js");
  const { view, node: byId } = setup(t);
  let backs = 0;
  view.onBack = () => { backs++; };
  await view.open(7);
  mobileGestures(t, true);
  const row = view._buildItem(view.msgIndex.get(10));
  const bubble = node("div", "bubble");
  const card = node("span", "xfer-card", bubble);
  const preview = node("button", "xfer-preview-btn", card, { "data-xfer-view": "ab" });
  const poster = node("video", "xfer-preview", preview);
  const folder = node("button", "xfer-folder", card, { "data-xfer-folder": "ab" });
  const foot = node("span", "xfer-foot", bubble);
  const touches = (x, y) => [{ clientX: x, clientY: y }];

  for (const target of [preview, poster, folder, foot]) {
    view.replyTo = null;
    await row.fire("touchstart", { touches: touches(10, 40), target });
    await row.fire("touchmove", { touches: touches(200, 42), target, cancelable: true, preventDefault() {} });
    assert.equal(bubble.style.transform, "translateX(64px)", `reply swipe starts on ${target.cls[0] || target.tag}`);
    await row.fire("touchend", { touches: [] });
    assert.equal(view.replyTo.id, 10);
    assert.equal(gestureSwipeRecent(), true, "the follow-up click must not open the card");
  }

  // A mostly-vertical move stays a scroll: the bubble does not follow.
  view.replyTo = null;
  await row.fire("touchstart", { touches: touches(10, 40), target: preview });
  await row.fire("touchmove", { touches: touches(14, 80), target: preview, cancelable: true, preventDefault() {} });
  assert.equal(bubble.style.transform, "", "a vertical move on the poster is not a reply swipe");
  await row.fire("touchend", { touches: [] });
  assert.equal(view.replyTo, null);

  const scroller = byId("history-scroll");
  const main = byId("main");
  await scroller.fire("touchstart", { touches: touches(200, 80), target: poster });
  await scroller.fire("touchmove", { touches: touches(120, 84), target: poster, cancelable: true, preventDefault() {} });
  assert.equal(main.style.transform, "translateX(-80px)");
  await scroller.fire("touchend", { touches: [] });
  await main.fire("transitionend");
  assert.equal(backs, 1);
  assert.equal(gestureSwipeRecent(), true);

  const click = { target: preview, preventDefault() { click.defaultPrevented = true; }, stopPropagation() { click.stopped = true; } };
  await row.fire("click", click);
  assert.equal(click.stopped, true, "the row swallows the synthesised click so the preview does not open");

  // A plain tap, after the swipe window, still bubbles to the document listener.
  const now = Date.now;
  Date.now = () => now() + 1000;
  try {
    view._swipedAt = now() - 1000;
    const late = { target: preview, preventDefault() { late.defaultPrevented = true; }, stopPropagation() { late.stopped = true; } };
    await row.fire("click", late);
    assert.equal(late.stopped, undefined, "a tap still bubbles to open the preview");
  } finally {
    Date.now = now;
  }
});

test("swipe right starting on an inline link replies and does not open it; a tap still opens it", async t => {
  const { view } = setup(t);
  await view.open(7);
  mobileGestures(t, true);
  const row = view._buildItem(view.msgIndex.get(10));
  const { bubble, inline } = cardTree();
  const opened = [];
  const prevUA = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { value: { userAgent: "Android" }, configurable: true });
  window.__TAURI__ = { core: { invoke: (cmd, args) => { opened.push([cmd, args.url]); return Promise.resolve(); } } };
  t.after(() => {
    if (prevUA) Object.defineProperty(globalThis, "navigator", prevUA); else delete globalThis.navigator;
    window.__TAURI__ = null;
  });
  const click = { target: inline, preventDefault() {}, stopPropagation() {} };

  await row.fire("touchstart", { touches: [{ clientX: 10, clientY: 40 }], target: inline });
  await row.fire("touchmove", { touches: [{ clientX: 200, clientY: 42 }], target: inline, cancelable: true, preventDefault() {} });
  assert.equal(bubble.style.transform, "translateX(64px)", "the bubble follows a finger that started on the link");
  await row.fire("touchend", { touches: [] });
  assert.equal(view.replyTo.id, 10);
  await row.fire("click", click);
  assert.deepEqual(opened, [], "the click right after the swipe is swallowed");

  // after the 400 ms window a tap opens the link as before
  view._swipedAt = Date.now() - 1000;
  view.replyTo = null;
  await row.fire("touchstart", { touches: [{ clientX: 10, clientY: 40 }], target: inline });
  await row.fire("touchmove", { touches: [{ clientX: 12, clientY: 41 }], target: inline, cancelable: true, preventDefault() {} });
  await row.fire("touchend", { touches: [] });
  await row.fire("click", click);
  assert.deepEqual(opened, [["open_in_app_browser", "https://example.com/x"]]);
  assert.equal(view.replyTo, null);
});

test("a click right after a swipe-back drag that began on a link does not open it", async t => {
  const { view, node: byId } = setup(t);
  view.onBack = () => {};
  await view.open(7);
  mobileGestures(t, true);
  const scroller = byId("history-scroll");
  const row = view._buildItem(view.msgIndex.get(10));
  const { inline } = cardTree();
  const opened = [];
  const prevUA = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { value: { userAgent: "Android" }, configurable: true });
  window.__TAURI__ = { core: { invoke: (cmd, args) => { opened.push([cmd, args.url]); return Promise.resolve(); } } };
  t.after(() => {
    if (prevUA) Object.defineProperty(globalThis, "navigator", prevUA); else delete globalThis.navigator;
    window.__TAURI__ = null;
  });
  await scroller.fire("touchstart", { touches: [{ clientX: 200, clientY: 80 }], target: inline });
  await scroller.fire("touchmove", { touches: [{ clientX: 120, clientY: 82 }], cancelable: true, preventDefault() {} });
  await scroller.fire("touchend", { touches: [] });
  await row.fire("click", { target: inline, preventDefault() {}, stopPropagation() {} });
  assert.deepEqual(opened, []);
});

test("long-press text selection waits for Select text", async t => {
  const { view } = setup(t);
  await view.open(7);
  mobileGestures(t, true);
  const row = view._buildItem(view.msgIndex.get(10));
  const bubble = document.createElement("div");
  bubble.className = "bubble";
  const text = document.createElement("div");
  text.className = "msg-text";
  text.textContent = "hello";
  bubble.append(text);
  row.append(bubble);
  let prevented = 0;
  const ev = () => ({ preventDefault() { prevented++; } });
  await row.fire("selectstart", ev());
  assert.equal(prevented, 1);
  view._enterBubbleTextSelection(row);
  prevented = 0;
  await row.fire("selectstart", ev());
  assert.equal(prevented, 0);
  view._leaveTextSelection();
  globalThis.matchMedia = (q) => ({ matches: q === "(hover: hover) and (pointer: fine)" });
  prevented = 0;
  await row.fire("selectstart", ev());
  assert.equal(prevented, 0);
});

test("inline message links are not natively draggable but text stays selectable", async () => {
  const { readFileSync } = await import("node:fs");
  const css = readFileSync(new URL("../app/css/main.css", import.meta.url), "utf8");
  const rule = css.slice(css.indexOf(".msg-text a {"));
  const body = rule.slice(0, rule.indexOf("}")).replace(/\/\*[\s\S]*?\*\//g, "");
  assert.match(body, /-webkit-user-drag:\s*none/);
  assert.doesNotMatch(body, /user-select/, "link rule must not touch selection");
});

// ---- Local chats: swipe-back / swipe-to-reply (#86) ----

const localChat = (id, extra = {}) => ({ id, kind: "single", unread: 0, encrypted: true, isP2p: true, ...extra });

for (const [label, id, extra] of [
  ["1:1 local chat", "p2p:peer1", {}],
  ["local group", "p2pg:grp1", { kind: "group", isP2pGroup: true }],
]) {
  test(`swipe-back and swipe-to-reply work in a ${label}`, async t => {
    const { view, core, node: byId } = setup(t);
    core.getChat = async () => localChat(id, extra);
    core.getMessages = async cid => page(message(10, cid));
    let closes = 0;
    view.onBack = () => { closes++; view.close(); };
    assert.ok(await view.open(id));
    mobileGestures(t, true);

    // reply: the same row wiring as every other chat
    const row = view._buildItem(view.msgIndex.get(10));
    const bubble = document.createElement("div");
    const target = touchOn(bubble);
    await row.fire("touchstart", { touches: [{ clientX: 10, clientY: 40 }], target });
    await row.fire("touchmove", { touches: [{ clientX: 200, clientY: 42 }], target, cancelable: true, preventDefault() {} });
    assert.equal(bubble.style.transform, "translateX(64px)");
    await row.fire("touchend", { touches: [] });
    assert.equal(view.replyTo.id, 10, "a local chat replies by swipe");
    assert.equal(bubble.style.transform, "");
    view.replyTo = null;

    // back: same route as the header button (onBack), column ends on the closed side
    const scroller = byId("history-scroll");
    const main = byId("main");
    await scroller.fire("touchstart", { touches: [{ clientX: 200, clientY: 80 }] });
    await scroller.fire("touchmove", { touches: [{ clientX: 100, clientY: 84 }], cancelable: true, preventDefault() {} });
    await scroller.fire("touchend", { touches: [] });
    await main.fire("transitionend");
    assert.equal(closes, 1);
    assert.equal(document.querySelector(".app").className.includes("swipe-back"), false);
  });
}

test("a local group that is read-only does not slide on reply swipe", async t => {
  const { view, core } = setup(t);
  core.getChat = async () => localChat("p2pg:g", { kind: "group", isP2pGroup: true, readOnly: true });
  await view.open("p2pg:g");
  view.readOnly = true; // app.js openChat mirrors chat.readOnly onto the view
  mobileGestures(t, true);
  const row = view._buildItem(view.msgIndex.get(10));
  const bubble = document.createElement("div");
  const target = touchOn(bubble);
  await row.fire("touchstart", { touches: [{ clientX: 10, clientY: 40 }], target });
  await row.fire("touchmove", { touches: [{ clientX: 200, clientY: 42 }], target, cancelable: true, preventDefault() {} });
  await row.fire("touchend", { touches: [] });
  assert.ok(!bubble.style.transform, "no slide");
  assert.equal(view.replyTo, null);
});

test("close() survives a typing sender that throws (local chat teardown, #86)", async t => {
  const { view } = setup(t);
  await view.open(7);
  let stops = 0;
  view._typing = { chatId: 7, sender: { stop() { stops++; throw new TypeError("Illegal invocation"); } } };
  assert.doesNotThrow(() => view.close());
  assert.equal(stops, 1);
  assert.equal(view._typing, null);
  assert.equal(view.chat, null, "the rest of close() ran");
  assert.equal(view._session, null);
});

test("swipe-back whose close path throws does not leave the column parked off-screen", async t => {
  const { view, node: byId } = setup(t);
  view.onBack = () => { throw new Error("close failed"); };
  t.mock.method(console, "error", () => {});
  await view.open(7);
  mobileGestures(t, true);
  const scroller = byId("history-scroll");
  const main = byId("main");
  const app = document.querySelector(".app");
  await scroller.fire("touchstart", { touches: [{ clientX: 200, clientY: 80 }] });
  await scroller.fire("touchmove", { touches: [{ clientX: 100, clientY: 84 }], cancelable: true, preventDefault() {} });
  await scroller.fire("touchend", { touches: [] });
  assert.equal(main.style.transform, "translateX(-100%)");
  await assert.doesNotReject(main.fire("transitionend"));
  assert.equal(main.style.transform, "", "the chat comes back instead of a blank screen");
  assert.equal(main.style.transition, "");
  assert.equal(app.className.includes("swipe-back"), false);
});

test("a confirmed delete stays on screen until the undo bar ends", async t => {
  const { view, core, node } = setup(t);
  await view.open(7);
  const calls = [];
  core.deleteMessages = (chatId, ids, opts) => {
    calls.push([chatId, [...ids], !!opts?.forAll]);
    return Promise.resolve();
  };
  const mount = () => {
    const row = document.createElement("div");
    row.dataset.msgid = "10";
    const bubble = document.createElement("div");
    bubble.className = "bubble";
    row.append(bubble);
    node("history").replaceChildren(row);
  };

  view.deleteUndoMs = 5000;
  mount();
  view._holdDelete(view._session, [10], false);
  let tomb = node("history").children[0];
  assert.match(tomb.innerHTML, /This message was deleted/);
  assert.match(tomb.innerHTML, /min-height:\d+px/); // keeps the original bubble height while Undo shows
  assert.match(tomb.innerHTML, />Undo<span/);
  assert.match(tomb.innerHTML, /animation-delay:-\d+ms/);
  view._rowCache.delete("m10");
  const again = view._renderItem(view.msgIndex.get(10));
  assert.match(again.innerHTML, /animation-delay:-\d+ms/);
  view._undoDelete(10);
  assert.match(node("history").children[0].innerHTML, /message 10/);
  assert.equal(calls.length, 0);
  assert.equal(view._deleteBatches.size, 0);

  view.deleteUndoMs = 20;
  mount();
  view._holdDelete(view._session, [10], true);
  await wait(80);
  assert.deepEqual(calls, [[7, [10], true]]);
  // Undo window over: a compact "Message deleted" row for this session.
  assert.equal(view.msgIndex.has(10), true);
  assert.match(node("history").children[0].innerHTML, /msg-deleted is-compact/);
  assert.doesNotMatch(node("history").children[0].innerHTML, /min-height|Undo/);

  await view.open(7);
  calls.length = 0;
  view.deleteUndoMs = 60000;
  mount();
  view._holdDelete(view._session, [10], false);
  view.close();
  await wait(0);
  assert.deepEqual(calls, [[7, [10], false]]);

  await view.open(7);
  calls.length = 0;
  view.deleteUndoMs = 40;
  mount();
  view._holdDelete(view._session, [10], false);
  view.onMsgsDeleted(7, [10]);
  await wait(80);
  assert.deepEqual(calls, []);
  assert.equal(view._deleteBatches.size, 0);
});

test("closeChatUI keeps tearing the UI down when the view's close() throws", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../app/js/app.js", import.meta.url), "utf8");
  const body = src.slice(src.indexOf("function closeChatUI()"));
  const fn = body.slice(0, body.indexOf("\n}\n"));
  assert.match(fn, /try\s*\{\s*chatView\?\.close\(\);\s*\}\s*catch/);
  assert.ok(fn.indexOf("catch") < fn.indexOf('classList.remove("chat-open")'), "chat-open is dropped after the guarded close");
});

/* Refs #836: a sync burst bigger than the 40-message tail diff page must not
   leave a silent hole between the loaded window and the appended tail. */
test("a sync burst bigger than the diff page leaves no silent gap", async t => {
  const { view, core } = setup(t);
  const db = [];
  const add = (from, to) => { for (let i = from; i <= to; i++) db.push(message(i, 7)); };
  add(1, 10);
  const ids = () => db.map(m => m.id);
  core.getMessages = async (chatId, opts = {}) => {
    const { start, end } = pageBounds(ids(), opts);
    return {
      messages: ids().slice(start, end).map(id => db.find(m => m.id === id)),
      hasMore: start > 0,
      hasNewer: end < ids().length,
    };
  };
  await view.open(7);
  view.tailRefetchGapMs = 0;
  view._nearBottom = () => false; // pin the scrolled-up branch
  assert.deepEqual(loadedIds(view), range(1, 10), "sanity: the window starts at the tail");

  // The chat syncs in a 250-message backlog while it is open.
  add(11, 260);
  await view.onMsgsChanged(7, {});
  // Diff page = newest 40 (221..260); the page does not touch the view's
  // tail (10), so the gap fill pages forward from the seam in id-list
  // order: 11..50, 51..90, 91..130. One event caps at three fill pages;
  // the remainder hands off to the go-down machinery instead of being
  // dropped.
  assert.deepEqual(loadedIds(view), range(1, 130), "no hole between the window and the tail");
  assert.equal(view.hasNewer, true, "the overflow declares the window partial");
  assert.equal(view.goDownBtn.hidden, false, "the go-down arrow surfaces the remaining backlog");

  // Paging down closes the seam in order.
  for (let i = 0; i < 4 && view.hasNewer; i++) await view._loadNewer();
  assert.deepEqual(loadedIds(view), range(1, 260), "the seam closes contiguously");
  assert.equal(view.hasNewer, false);
});

test("a burst within one diff page stays connected and leaves hasNewer alone", async t => {
  const { view, core } = setup(t);
  const db = [];
  const add = (from, to) => { for (let i = from; i <= to; i++) db.push(message(i, 7)); };
  add(1, 10);
  const ids = () => db.map(m => m.id);
  core.getMessages = async (chatId, opts = {}) => {
    const { start, end } = pageBounds(ids(), opts);
    return {
      messages: ids().slice(start, end).map(id => db.find(m => m.id === id)),
      hasMore: start > 0,
      hasNewer: end < ids().length,
    };
  };
  await view.open(7);
  view.tailRefetchGapMs = 0;
  view._nearBottom = () => false; // pin the scrolled-up branch

  add(11, 45); // 35 new messages: the whole burst fits the diff page
  await view.onMsgsChanged(7, {});
  assert.deepEqual(loadedIds(view), range(1, 45));
  assert.equal(view.hasNewer, false, "a connected page must not flag the window as partial");

  // Steady state: an event with nothing new refetches the tail once and
  // appends nothing (no fill pages — the page already touches the tail).
  const calls = [];
  const orig = core.getMessages;
  core.getMessages = async (chatId, opts = {}) => { calls.push(opts); return orig(chatId, opts); };
  await view.onMsgsChanged(7, {});
  assert.equal(calls.length, 1, "the steady-state refetch is a single page");
  assert.deepEqual(loadedIds(view), range(1, 45));
});

test("a burst that outruns the fill budget rebuilds the tail when parked at the bottom", async t => {
  const { view, core } = setup(t);
  const db = [];
  const add = (from, to) => { for (let i = from; i <= to; i++) db.push(message(i, 7)); };
  add(1, 10);
  const ids = () => db.map(m => m.id);
  core.getMessages = async (chatId, opts = {}) => {
    const { start, end } = pageBounds(ids(), opts);
    return {
      messages: ids().slice(start, end).map(id => db.find(m => m.id === id)),
      hasMore: start > 0,
      hasNewer: end < ids().length,
    };
  };
  await view.open(7);
  view.tailRefetchGapMs = 0;
  view._nearBottom = () => true; // pin the parked-at-the-bottom branch
  view._scrollBottomSettling = () => {}; // no layout in the harness

  add(11, 260);
  await view.onMsgsChanged(7, {});
  // Three fill pages (11..130) cannot join the diff page (221..260), so
  // the window is rebuilt at the tail instead of gluing the tail on
  // across a hole.
  await wait(0); // let the _reloadTail promise land
  assert.deepEqual(loadedIds(view), range(221, 260), "the rebuilt window is the contiguous tail");
  assert.equal(view.hasNewer, false);

  // The next event finds a connected window and appends normally.
  add(261, 270);
  await view.onMsgsChanged(7, {});
  assert.deepEqual(loadedIds(view), range(221, 270));
  assert.equal(view.hasNewer, false);
});
