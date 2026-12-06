// Decoded media dimensions (chat-view.js rememberMediaDims): unchanged dims
// never write, a burst of decodes coalesces into one localStorage write, and
// a hidden page flushes the pending write.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const src = readFileSync(new URL("../app/js/chat-view.js", import.meta.url), "utf8");
const block = src.slice(src.indexOf("const DIMS_KEY"), src.indexOf("// app.js installs the avatar-profile opener"));

function load() {
  const store = new Map(), writes = [], timers = [], listeners = {};
  const doc = { visibilityState: "visible", addEventListener: (ev, fn) => { listeners[ev] = fn; } };
  const ctx = {
    localStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => { writes.push(v); store.set(k, v); } },
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
    clearTimeout: () => {},
    addEventListener: (ev, fn) => { listeners[ev] = fn; },
    document: doc,
  };
  ctx.globalThis = ctx;
  vm.runInNewContext(block + "\nglobalThis.api = { mediaDims, rememberMediaDims };", ctx);
  return { ...ctx.api, writes, timers, listeners, doc, store };
}

test("a burst of decodes writes once; unchanged dims schedule nothing", () => {
  const c = load();
  for (let i = 0; i < 50; i++) c.rememberMediaDims(1, i, 100 + i, 50);
  assert.equal(c.writes.length, 0);
  assert.equal(c.timers.length, 1);
  c.timers[0]();
  assert.equal(c.writes.length, 1);
  assert.equal(Object.keys(JSON.parse(c.writes[0])).length, 50);
  c.rememberMediaDims(1, 3, 103, 50);
  assert.equal(c.timers.length, 1, "same dims: no new write scheduled");
  assert.deepEqual([...c.mediaDims(1, 3)], [103, 50]);
});

test("pending write flushes on hide; 800 cap keeps newest", () => {
  const c = load();
  for (let i = 0; i < 805; i++) c.rememberMediaDims(2, i, 10, 10);
  c.doc.visibilityState = "hidden";
  c.listeners.visibilitychange();
  assert.equal(c.writes.length, 1);
  const saved = JSON.parse(c.writes[0]);
  assert.equal(Object.keys(saved).length, 800);
  assert.ok(!("2:0" in saved) && "2:804" in saved);
  c.listeners.pagehide();
  assert.equal(c.writes.length, 1, "nothing pending: no extra write");
});
