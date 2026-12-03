// 12-02 audit finding 7: the interval checkpoint's digest pass reads and
// hashes EVERY stored file — O(the whole store) every 8 s. A quiet worker
// (no line in either direction, no page-side write) skips the pass
// entirely; a forced full pass runs every FORCED_EVERY ticks as the safety
// net for core-internal writes; explicit checkpoint requests always run.
import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";

// --- in-memory OPFS (same shape as wasm-opfs-snapshot.test.mjs) ------------
class Dir {
  constructor() { this.kind = "directory"; this.children = new Map(); }
  async getDirectoryHandle(n, o = {}) {
    let c = this.children.get(n);
    if (!c) { if (!o.create) throw Object.assign(new Error("nf"), { name: "NotFoundError" }); c = new Dir(); this.children.set(n, c); }
    return c;
  }
  async getFileHandle(n, o = {}) {
    let c = this.children.get(n);
    if (!c) { if (!o.create) throw Object.assign(new Error("nf"), { name: "NotFoundError" }); c = new File_(); this.children.set(n, c); }
    return c;
  }
  async removeEntry(n) { if (!this.children.delete(n)) throw Object.assign(new Error("nf"), { name: "NotFoundError" }); }
  async *entries() { for (const e of [...this.children]) yield e; }
}
class File_ {
  constructor() { this.kind = "file"; this.data = new Uint8Array(); }
  async getFile() { const d = this.data; return { arrayBuffer: async () => d.slice().buffer, text: async () => new TextDecoder().decode(d) }; }
  async createWritable() {
    let buf = null;
    return {
      write: async (b) => { buf = typeof b === "string" ? new TextEncoder().encode(b) : new Uint8Array(b); },
      close: async () => { this.data = buf; },
    };
  }
}
let root = new Dir();
const store = { memfs: new Map(), dbs: new Map() };
globalThis.__glueStore = store;

const dir = mkdtempSync(join(tmpdir(), "velta-gate-"));
const gluePath = join(dir, "glue.mjs");
writeFileSync(gluePath, `
const s = globalThis.__glueStore;
export default async function () {}
export function vfs_mkdirp() {}
export function vfs_write(p, b) { s.memfs.set(p, new Uint8Array(b)); s.reads = (s.reads || 0); }
export function vfs_read(p) {
  s.reads = (s.reads || 0) + 1;
  if (!s.memfs.has(p)) throw new Error("ENOENT " + p);
  return s.memfs.get(p);
}
export function vfs_remove(p) { s.memfs.delete(p); }
export async function vfs_list(p) {
  const pre = p.endsWith("/") ? p : p + "/"; const out = new Set();
  for (const k of s.memfs.keys()) if (k.startsWith(pre)) { const rest = k.slice(pre.length); const i = rest.indexOf("/"); out.add(i === -1 ? pre + rest : pre + rest.slice(0, i) + "/"); }
  return [...out];
}
export function sqlite_list() { return [...s.dbs.keys()]; }
export function sqlite_export(n) { s.reads = (s.reads || 0) + 1; if (!s.dbs.has(n)) throw new Error("no db"); return s.dbs.get(n); }
export function sqlite_import(n, b) { s.dbs.set(n, new Uint8Array(b)); }
export async function init() {
  return { receive(line) { s.lastLine = line; } };
}
`);

globalThis.self = globalThis;
Object.defineProperty(globalThis, "navigator", { value: { storage: { getDirectory: async () => root } }, configurable: true });
const posted = [];
globalThis.postMessage = (m) => posted.push(m);
// Capture the 8 s checkpoint callback so the test can fire ticks directly.
let intervalFn = null;
globalThis.setInterval = (fn) => { intervalFn = fn; return 0; };
await import("../app/js/worker-wasm.js");
const send = (m) => globalThis.onmessage({ data: m });
const waitFor = async (pred) => { for (let i = 0; i < 200; i++) { const hit = posted.find(pred); if (hit) return hit; await new Promise((r) => setTimeout(r, 5)); } throw new Error("timeout"); };

const DB = "/accounts/uuid-1/dc.db";
const bytes = (s) => new TextEncoder().encode(s);
const text = (b) => new TextDecoder().decode(b);
const reads = () => store.reads || 0;

async function boot() {
  posted.length = 0;
  store.memfs.clear(); store.dbs.clear(); store.reads = 0;
  send({ type: "boot", glueUrl: pathToFileURL(gluePath).href });
  const r = await waitFor((m) => m.type === "ready" || m.type === "boot-error");
  assert.equal(r.type, "ready", r.error);
  store.reads = 0;
}

test("a quiet worker skips the digest pass; activity or the forced tick runs it", async () => {
  try {
    await boot();
    assert.ok(intervalFn, "the 8 s checkpoint interval was registered");
    store.memfs.set("/accounts/accounts.toml", bytes("selected_account = 1"));
    store.dbs.set(DB, bytes("configured=1"));

    // The first tick after boot finds activity (boot handled messages) and
    // saves. Count the reads the full pass costs.
    intervalFn();
    await waitFor((m) => m.type === "checkpoint-ok" || m.type === "checkpoint-failed");
    const fullPass = reads();
    assert.ok(fullPass > 0, "an active tick runs the digest pass");

    // Quiet period: no lines, no writes. Every gated tick costs NOTHING —
    // the digest pass never reads a single byte — and even though each one
    // still posts checkpoint-ok (skip ≠ failure), none of them read. The
    // forced tick at FORCED_EVERY runs one full pass, then quiet again.
    store.reads = 0;
    const forced = 10; // FORCED_EVERY in worker-wasm.js
    for (let i = 0; i < forced - 1; i++) {
      intervalFn();
      await new Promise((r) => setTimeout(r, 3));
      assert.equal(reads(), 0, `gated tick ${i + 1} must not read the store`);
    }
    posted.length = 0; // the gated ticks each posted a (skip) checkpoint-ok
    intervalFn(); // the forced pass
    await waitFor((m) => m.type === "checkpoint-ok" || m.type === "checkpoint-failed");
    assert.ok(reads() > 0, "the forced tick runs the full pass");
    store.reads = 0;
    intervalFn();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(reads(), 0, "quiet again after the forced pass");

    // One inbound line (an event, a response — anything the core pushes)
    // makes the next tick run the pass.
    posted.length = 0;
    send({ type: "line", line: "{}" });
    intervalFn();
    await waitFor((m) => m.type === "checkpoint-ok" || m.type === "checkpoint-failed");
    assert.ok(reads() > 0, "a line wakes the pass");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an explicit checkpoint always runs the full pass, gated or not", async () => {
  try {
    await boot();
    store.memfs.set("/accounts/accounts.toml", bytes("selected_account = 1"));
    store.dbs.set(DB, bytes("configured=1"));
    intervalFn();
    await waitFor((m) => m.type === "checkpoint-ok" || m.type === "checkpoint-failed");
    store.reads = 0;
    for (let i = 0; i < 5; i++) {
      intervalFn(); // quiet: gated
      await new Promise((r) => setTimeout(r, 3));
    }
    assert.equal(reads(), 0);
    // The page's checkpoint request (visibility-hidden, _persist after a
    // send, restore) carries an id and must never be skipped.
    const id = 4242;
    send({ type: "checkpoint", id });
    const r = await waitFor((m) => m.id === id);
    assert.equal(r.type, "checkpoint-done");
    assert.ok(reads() > 0, "explicit checkpoint ran the full pass");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
