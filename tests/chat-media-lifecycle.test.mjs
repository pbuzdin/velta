import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { installChatViewGlobals, installFakeDocument, FakeElement } from "./helpers/fake-dom.mjs";
import { MEDIA_SECTIONS, MEDIA_BATCH, MEDIA_LOAD_CONCURRENCY, APP_INFO_CONCURRENCY, mountChatMedia, mapLimit } from "../app/js/chat-media.js";

function fakeRoot() {
  const secs = new Map();
  for (const s of MEDIA_SECTIONS) {
    const el = new FakeElement("details");
    el.hidden = true;
    el.open = false;
    const count = new FakeElement("span"), body = new FakeElement("div"), summary = new FakeElement("summary");
    el.querySelector = sel => sel === "[data-media-count]" ? count : sel === "[data-media-body]" ? body : sel === "summary" ? summary : null;
    Object.assign(el, { count, body, summary });
    secs.set(s.key, el);
  }
  return { secs, querySelector: sel => secs.get(/data-media="(\w+)"/.exec(sel)?.[1]) || null };
}

test("mapLimit bounds concurrency and stops pulling work on cancellation", async () => {
  let active = 0, maxActive = 0;
  await mapLimit(Array.from({ length: 40 }, (_, i) => i), 4, async () => {
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise(r => setTimeout(r, 3));
    active--;
  });
  assert.equal(maxActive, 4);

  let started = 0, finished = 0, stop = false;
  await mapLimit(Array.from({ length: 40 }, (_, i) => i), 4, async () => {
    started++;
    await new Promise(r => setTimeout(r, 2));
    finished++;
    if (finished === 3) stop = true;
  }, () => !stop);
  assert.ok(started < 20, `stopped early after cancel (started ${started})`);
  assert.equal(finished, started, "all started work settled before mapLimit resolved");
});

test("apps gallery starts bounded parallel fetches, enables search before full hydration, and cancels on dispose", async () => {
  installChatViewGlobals();
  installFakeDocument();
  const idsAsc = Array.from({ length: 200 }, (_, i) => i + 1);
  const pendingBatches = [];
  const pendingInfo = [];
  let batchCalls = 0, infoCalls = 0;
  const core = {
    async getChatMedia(_chatId, types) {
      return types.includes("Webxdc") ? idsAsc.slice() : [];
    },
    getMessagesByIds(ids) {
      batchCalls++;
      return new Promise(resolve => pendingBatches.push({ ids, resolve }));
    },
  };
  const appInfo = (id) => {
    infoCalls++;
    return new Promise(resolve => pendingInfo.push({ id, resolve }));
  };
  const root = fakeRoot();
  const mediaView = mountChatMedia(root, { core, chatId: 42, appInfo, appIconUrl: () => "" });
  await mediaView.ready;
  const openPromise = mediaView.sections.get("apps").open();
  const m = mediaView.sections.get("apps").mounted;
  assert.ok(m, "section mounted synchronously");

  assert.equal(pendingBatches.length, MEDIA_LOAD_CONCURRENCY, "first wave of message batches requested in parallel");
  assert.equal(pendingInfo.length, APP_INFO_CONCURRENCY, "webxdc manifest fetches bounded to pool width, not 1 serial");
  assert.equal(batchCalls, MEDIA_LOAD_CONCURRENCY);
  assert.equal(infoCalls, APP_INFO_CONCURRENCY);

  // Resolve only first message chunk (contains id 195 out of newest-first ids 200..151).
  const first = pendingBatches[0];
  first.resolve(first.ids.map(id => ({
    id, viewtype: "webxdc", fileName: id === 195 ? "alpha-needle.xdc" : `plain-${id}.xdc`, ts: 1,
  })));
  await new Promise(r => setTimeout(r, 5));

  // Remaining message chunks and manifest calls are still unresolved; search works NOW.
  m.input.value = "alpha-needle";
  await m.input.fire("input");
  assert.deepEqual(m.state.shown.map(x => x.id), [195], "search filtered loaded names before full hydration");

  // Dispose (modal closed) while rest is in flight: observers/state released, pools stop pulling new RPCs.
  mediaView.dispose();
  assert.equal(m.disposed, true);
  assert.equal(m.state.rendered.size, 0);
  assert.equal(m.state.shown.length, 0);
  assert.equal(mediaView.cache.size, 0, "shared message LRU cleared on modal close");

  for (const b of pendingBatches.splice(0)) b.resolve(b.ids.map(id => ({ id, viewtype: "webxdc", fileName: `late-${id}.xdc` })));
  for (const p of pendingInfo.splice(0)) p.resolve({ name: "Late App" });
  await m.ready;
  await openPromise;
  await new Promise(r => setTimeout(r, 5));

  assert.equal(batchCalls, MEDIA_LOAD_CONCURRENCY, "no further message batches pulled after close");
  assert.equal(infoCalls, APP_INFO_CONCURRENCY, "no further get_webxdc_info calls pulled after close");
  assert.equal(m.state.shown.length, 0, "late resolutions do not re-render disposed section");
});

test("grid ResizeObserver disconnects on dispose, cache cleared, open after dispose is a no-op", async () => {
  installChatViewGlobals();
  installFakeDocument();
  const OrigRO = globalThis.ResizeObserver;
  const rec = { made: 0, disconnects: 0 };
  globalThis.ResizeObserver = class {
    constructor(cb) { this.cb = cb; rec.made++; }
    observe() {}
    unobserve() {}
    disconnect() { rec.disconnects++; }
  };
  try {
    const msgs = Array.from({ length: 40 }, (_, i) => ({ id: i + 1, viewtype: "image", filePath: `p${i}.jpg`, ts: i }));
    const core = {
      async getChatMedia(_id, types) { return types.includes("Image") ? msgs.map(m => m.id) : []; },
      async getMessagesByIds(ids) { return ids.map(id => msgs.find(m => m.id === id)).filter(Boolean); },
    };
    const root = fakeRoot();
    const mediaView = mountChatMedia(root, { core, chatId: 1 });
    await mediaView.ready;
    const m = await mediaView.sections.get("photos").open();
    assert.ok(m);
    assert.equal(rec.made, 1);
    assert.ok(mediaView.cache.size > 0, "visible messages cached before close");

    mediaView.dispose();
    assert.equal(rec.disconnects, 1, "ResizeObserver disconnected");
    assert.equal(mediaView.cache.size, 0, "message cache released");
    assert.equal(mediaView.sections.get("photos").mounted, null);
    mediaView.dispose();
    assert.equal(rec.disconnects, 1, "dispose idempotent");
    assert.equal(await mediaView.sections.get("photos").open(), null, "cannot reopen disposed gallery");
  } finally {
    if (OrigRO === undefined) delete globalThis.ResizeObserver; else globalThis.ResizeObserver = OrigRO;
  }
});

test("webxdc prefetchInfo dedupes concurrent calls, never caches failures, and cleans in-flight map", async () => {
  const wx = await import("../app/js/webxdc-manager.js");
  const core = new EventTarget();
  core.accountId = 1;
  let callsA = 0, callsB = 0;
  const releaseA = [];
  core.getWebxdcInfo = (id) => {
    if (id === 91001) { callsA++; return new Promise(r => releaseA.push(r)); }
    callsB++;
    if (callsB === 1) return Promise.reject(new Error("busy"));
    return Promise.resolve({ name: "SecondApp" });
  };
  wx.initWebxdc(core);
  const p1 = wx.prefetchInfo(91001);
  const p2 = wx.prefetchInfo(91001);
  const p3 = wx.prefetchInfo(91001);
  assert.equal(callsA, 1, "three concurrent prefetches share one get_webxdc_info RPC");
  assert.equal(releaseA.length, 1);
  releaseA[0]({ name: "FirstApp" });
  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.deepEqual([r1?.name, r2?.name, r3?.name], ["FirstApp", "FirstApp", "FirstApp"]);

  assert.equal(await wx.prefetchInfo(91002), null, "failed RPC returns null uncached");
  assert.equal(wx.infoFor(91002), null);
  const b2 = await wx.prefetchInfo(91002);
  assert.equal(b2?.name, "SecondApp");
  assert.equal(callsB, 2, "failed in-flight entry cleaned so retry refetches");
});

test("chat info wires onClose disposal in app.js", () => {
  const app = readFileSync(new URL("../app/js/app.js", import.meta.url), "utf8");
  assert.match(app, /onClose: \(\) => \{\s*chatInfoClosed = true;\s*try \{ disposeChatMediaView\?\.\(\); \}/);
  assert.match(app, /const mediaView = mountChatMedia\(body, \{/);
  assert.match(app, /disposeChatMediaView = \(\) => mediaView\.dispose\?\.\(\)/);
});
