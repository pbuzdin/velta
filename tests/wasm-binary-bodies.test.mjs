import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { installChatViewGlobals, installFakeDocument } from "./helpers/fake-dom.mjs";

installChatViewGlobals();
installFakeDocument();

const { WorkerWasmTransport } = await import("../app/js/transport-worker-wasm.js");
const { JsonRpcCore } = await import("../app/js/rpc-core.js");
const { initWebxdc, serveIconRequest } = await import("../app/js/webxdc-manager.js");

// #799 step 2: PWA get_http_response and get_webxdc_blob bodies cross the
// worker→page link as transferred Uint8Array buffers, never base64 inside
// JSON lines on the page's main thread.

const workerSrc = readFileSync(new URL("../app/js/worker-wasm.js", import.meta.url), "utf8");
const MAX_BYTES = 32 * 1024 * 1024;
const unpaddedB64 = (buf) => Buffer.from(buf).toString("base64").replace(/=+$/, "");

let harnessSeq = 0;

async function makeWorker({ onCoreLine, directMethods = null } = {}) {
  const key = `__binGlueHarness${++harnessSeq}`;
  const calls = [];
  globalThis[key] = { calls, onCoreLine, directMethods };

  const glueUrl = "data:text/javascript;base64," + Buffer.from(`
const G = globalThis[${JSON.stringify(key)}];
export default async function initGlue() {}
export async function init(onMessage) {
  G.onMessage = onMessage;
  return {
    receive(line) {
      G.calls.push(line);
      if (G.onCoreLine) G.onCoreLine(line, (obj) => onMessage(typeof obj === "string" ? obj : JSON.stringify(obj)));
    },
    ...(G.directMethods || {}),
  };
}
`).toString("base64");

  const posted = [];
  const workerListeners = new Set();
  let atobCount = 0;
  const self = {
    location: { origin: "https://pwa.example" },
    atob(s) { atobCount++; return atob(s); },
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
    postMessage(m, transfer) {
      posted.push({ msg: m, transfer });
      const cloned = structuredClone(m, { transfer: transfer || [] });
      for (const fn of [...workerListeners]) {
        queueMicrotask(() => fn({ data: cloned }));
      }
    },
  };
  const incomingToWorker = [];
  const transportWorker = {
    postMessage(m) {
      incomingToWorker.push(m);
      queueMicrotask(() => { self.onmessage({ data: m }); });
    },
    addEventListener(_type, fn) { workerListeners.add(fn); },
    removeEventListener(_type, fn) { workerListeners.delete(fn); },
  };

  new Function("self", "navigator", "setInterval", workerSrc)(self, {}, () => 0);
  await self.onmessage({ data: { type: "boot", glueUrl, persist: false } });
  assert.ok(posted.some((p) => p.msg.type === "ready"), "worker booted");
  posted.length = 0;
  calls.length = 0;
  incomingToWorker.length = 0;
  assert.ok(globalThis[key].onMessage, "glue init captured on_message");

  return {
    self,
    posted,
    calls,
    incomingToWorker,
    transportWorker,
    receiveFromCore: (objOrLine) => {
      const line = typeof objOrLine === "string" ? objOrLine : JSON.stringify(objOrLine);
      globalThis[key].onMessage(line);
    },
    atobCount: () => atobCount,
    cleanup: () => { delete globalThis[key]; },
  };
}

async function connectTransport(w, onLine = null) {
  const t = new WorkerWasmTransport();
  t._worker = w.transportWorker;
  const pageLines = [];
  w.transportWorker.addEventListener("message", (e) => {
    if (e.data?.type === "line") t._receiver?.(e.data.line);
  });
  await t.setReceiver(onLine || ((line) => pageLines.push(line)));
  return { transport: t, pageLines };
}

function coreWithTransport(transport, accountId = 5) {
  const c = new JsonRpcCore(transport);
  c.accountId = accountId;
  return c;
}

test("PWA getHttpResponse returns transferred Uint8Array via binary channel, no base64 line to page", async () => {
  const body = Buffer.from("webxdc-archive-body-\u00e9".repeat(5000));
  const b64 = unpaddedB64(body);
  const w = await makeWorker({
    onCoreLine(line, reply) {
      const req = JSON.parse(line);
      setTimeout(() => {
        reply(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { blob: b64, mimetype: "application/zip", encoding: null } }));
      }, 2);
    },
  });
  try {
    const { transport, pageLines } = await connectTransport(w);
    const core = coreWithTransport(transport);
    const res = await core.getHttpResponse("https://cdn.example.org/app.xdc", 2000);
    assert.ok(res.bytes instanceof Uint8Array);
    assert.equal(res.mimetype, "application/zip");
    assert.deepEqual(Buffer.from(res.bytes), body);

    const req = w.calls.map((l) => JSON.parse(l)).find((r) => r.method === "get_http_response");
    assert.ok(req, "core still called get_http_response (proxy + cache unchanged)");
    assert.ok(req.id < -1_000_000_000, "worker used negative internal rpc id");
    assert.deepEqual(req.params, [5, "https://cdn.example.org/app.xdc"]);

    const binOk = w.posted.filter((p) => p.msg.type === "binary-ok");
    assert.equal(binOk.length, 1);
    assert.equal(binOk[0].transfer?.length, 1, "worker posted with ArrayBuffer transfer list");
    assert.equal(binOk[0].msg.bytes.buffer, binOk[0].transfer[0]);
    assert.equal(pageLines.length, 0, "no base64 JSON lines crossed worker→page for this call");
  } finally {
    w.cleanup();
  }
});

test("PWA serveIconRequest uses binary webxdcBlobBytes after account/path gates, not getWebxdcBlob base64", async () => {
  const png = Buffer.from("fake-png-icon-bytes");
  const w = await makeWorker({
    onCoreLine(line, reply) {
      const req = JSON.parse(line);
      queueMicrotask(() => reply({ jsonrpc: "2.0", id: req.id, result: unpaddedB64(png) }));
    },
  });
  try {
    const { transport, pageLines } = await connectTransport(w);
    const core = coreWithTransport(transport);
    let base64Calls = 0;
    core.getWebxdcBlob = async () => { base64Calls++; return ""; };
    initWebxdc(core);

    const got = await serveIconRequest({ account: 5, msg: 9, path: "icon.png" });
    assert.ok(got instanceof Uint8Array);
    assert.equal(new TextDecoder().decode(got), "fake-png-icon-bytes");
    assert.equal(base64Calls, 0, "legacy getWebxdcBlob JSON-RPC path not used");
    assert.equal(pageLines.length, 0);

    const before = w.incomingToWorker.filter((m) => m.type === "binary-call").length;
    await assert.rejects(serveIconRequest({ account: 6, msg: 9, path: "icon.png" }), /wrong account/);
    await assert.rejects(serveIconRequest({ account: 5, msg: 9, path: "main.js" }), /not an icon/);
    await assert.rejects(serveIconRequest({ account: 5, msg: 9, path: "../icon.png" }), /not an icon/);
    assert.equal(w.incomingToWorker.filter((m) => m.type === "binary-call").length, before, "rejected by gates before worker call");
    assert.equal(base64Calls, 0);
    assert.equal(pageLines.length, 0);
  } finally {
    w.cleanup();
  }
});

test("transport webxdcBlobBytes length-remainder round trips (0, 1, 2 mod 3 byte lengths)", async () => {
  const payloads = [Buffer.from("abc"), Buffer.from("abcd"), Buffer.from("abcde")];
  const w = await makeWorker({
    onCoreLine(line, reply) {
      const req = JSON.parse(line);
      reply({ jsonrpc: "2.0", id: req.id, result: unpaddedB64(payloads[req.params[1] - 100]) });
    },
  });
  try {
    const { transport } = await connectTransport(w);
    for (let i = 0; i < payloads.length; i++) {
      const got = await transport.webxdcBlobBytes(5, 100 + i, "icon.png", 2000);
      assert.deepEqual(Buffer.from(got), payloads[i], `len ${payloads[i].length} round trip`);
    }
  } finally {
    w.cleanup();
  }
});

test("over-cap base64 rejected on string length BEFORE atob/decode; exact 32 MiB cap passes", async () => {
  const exactFormula = (n) => Math.floor(n / 3) * 4 + (n % 3 === 0 ? 0 : n % 3 + 1);
  const exactBytes = Buffer.alloc(MAX_BYTES, 7);
  const exactB64 = unpaddedB64(exactBytes);
  assert.equal(exactB64.length, exactFormula(MAX_BYTES));

  let allowExact = false;
  const overCapB64 = "A".repeat(exactFormula(MAX_BYTES) + 8);
  const w = await makeWorker({
    onCoreLine(line, reply) {
      const req = JSON.parse(line);
      queueMicrotask(() => reply({
        jsonrpc: "2.0",
        id: req.id,
        result: allowExact
          ? { blob: exactB64, mimetype: "application/octet-stream" }
          : { blob: overCapB64, mimetype: "application/octet-stream" },
      }));
    },
  });
  try {
    const { transport } = await connectTransport(w);
    await assert.rejects(transport.httpResponseBytes(5, "https://cdn.example.org/huge.bin", 2000), /exceeds .* byte limit/);
    assert.equal(w.atobCount(), 0, "over-cap body rejected before atob runs");

    allowExact = true;
    const ok = await transport.httpResponseBytes(5, "https://cdn.example.org/exact.bin", 5000);
    assert.equal(w.atobCount(), 1, "exact cap decoded once");
    assert.equal(ok.bytes.byteLength, MAX_BYTES);
    assert.equal(ok.bytes[0], 7);
    assert.equal(ok.bytes[MAX_BYTES - 1], 7);
  } finally {
    w.cleanup();
  }
});

test("worker timeout rejects once and swallows late base64 answer; normal RPC lines still flow", async () => {
  const b64 = unpaddedB64(Buffer.from("late-body".repeat(100)));
  let savedReply = null;
  let savedReqId = null;
  const w = await makeWorker({
    onCoreLine(line, reply) {
      const req = JSON.parse(line);
      if (req.method === "get_http_response") {
        savedReqId = req.id;
        savedReply = reply;
        return;
      }
      queueMicrotask(() => reply(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: "ok-value" })));
    },
  });
  try {
    const { transport, pageLines } = await connectTransport(w, (line) => { pageLines.push(line); core._onLine(line); });
    const core = coreWithTransport(transport);

    await assert.rejects(
      core.getHttpResponse("https://cdn.example.org/slow", 40),
      /rpc timeout: get_http_response/,
    );

    savedReply(JSON.stringify({ jsonrpc: "2.0", id: savedReqId, result: { blob: b64, mimetype: "text/plain" } }));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(w.posted.filter((p) => p.msg.type === "binary-ok").length, 0, "no binary-ok after timeout");
    assert.equal(w.posted.filter((p) => p.msg.type === "binary-error").length, 1, "exactly one error delivered");
    assert.equal(pageLines.length, 0, "late base64 JSON line not forwarded to page");

    const normal = core._callWithTimeout(2000, "get_config", 5, "addr");
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(w.calls.some((l) => JSON.parse(l).method === "get_config"), "normal line reached core");
    assert.equal(await normal, "ok-value");
    assert.equal(pageLines.length, 1, "normal response forwarded on line channel");
  } finally {
    w.cleanup();
  }
});

test("binary-call allowlist rejects unknown kind, bad account and non-http(s) URL before touching core", async () => {
  const w = await makeWorker({ onCoreLine: () => assert.fail("core must not be called") });
  try {
    await w.self.onmessage({ data: { type: "binary-call", id: 1, kind: "shell", accountId: 5 } });
    await w.self.onmessage({ data: { type: "binary-call", id: 2, kind: "http", accountId: 0, url: "https://a.example" } });
    await w.self.onmessage({ data: { type: "binary-call", id: 3, kind: "http", accountId: 5, url: "file:///etc/passwd" } });
    await w.self.onmessage({ data: { type: "binary-call", id: 4, kind: "http", accountId: 5, url: "ftp://a.example/x" } });
    await w.self.onmessage({ data: { type: "binary-call", id: 5, kind: "webxdc", accountId: 5, msgId: 0, path: "icon.png" } });
    await w.self.onmessage({ data: { type: "binary-call", id: 6, kind: "webxdc", accountId: 5, msgId: 9, path: "" } });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(w.calls.length, 0, "nothing reached dc.receive");
    assert.equal(w.posted.filter((p) => p.msg.type === "binary-error").length, 6);
  } finally {
    w.cleanup();
  }
});

test("non-wasm transports keep JSON-RPC base64 fallback in JsonRpcCore.getHttpResponse", async () => {
  const payload = Buffer.from("fallback-bytes");
  const sent = [];
  const transport = {
    name: "mock",
    _receiver: null,
    send(line) {
      const req = JSON.parse(line);
      sent.push(req);
      queueMicrotask(() => transport._receiver?.(JSON.stringify({
        jsonrpc: "2.0",
        id: req.id,
        result: { blob: Buffer.from(payload).toString("base64"), mimetype: "text/plain" },
      })));
    },
    async setReceiver(fn) { transport._receiver = fn; },
  };
  const core = coreWithTransport(transport, 3);
  await transport.setReceiver(core._onLine);
  const res = await core.getHttpResponse("https://cdn.example.org/fallback", 2000);
  assert.deepEqual(Buffer.from(res.bytes), payload);
  assert.equal(res.mimetype, "text/plain");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].method, "get_http_response");
  assert.ok(sent[0].id > 0, "normal positive page rpc id used on fallback path");
});

// --- Direct wasm-bindgen byte methods (zero JSON / zero base64 path) ---------

test("direct glue bindings bypass dc.receive and atob entirely and transfer Uint8Array", async () => {
  const httpBody = new Uint8Array([1, 2, 3, 250, 251, 252]);
  const iconBody = new Uint8Array([9, 8, 7, 6]);
  const httpArgs = [];
  const iconArgs = [];
  const w = await makeWorker({
    onCoreLine: () => assert.fail("dc.receive must not be called on direct path"),
    directMethods: {
      http_get_bytes(accountId, url) {
        httpArgs.push([accountId, url]);
        return [httpBody.slice(), "application/zip"];
      },
      async webxdc_blob_bytes(accountId, msgId, path) {
        iconArgs.push([accountId, msgId, path]);
        return iconBody.slice();
      },
    },
  });
  try {
    const { transport, pageLines } = await connectTransport(w);
    const core = coreWithTransport(transport);
    let legacyBlobCalls = 0;
    core.getWebxdcBlob = async () => { legacyBlobCalls++; return ""; };
    initWebxdc(core);

    const res = await core.getHttpResponse("https://cdn.example.org/direct.xdc", 2000);
    assert.deepEqual(Buffer.from(res.bytes), Buffer.from(httpBody));
    assert.equal(res.mimetype, "application/zip");
    assert.deepEqual(httpArgs, [[5, "https://cdn.example.org/direct.xdc"]]);

    const icon = await serveIconRequest({ account: 5, msg: 12, path: "icon.png" });
    assert.deepEqual(Buffer.from(icon), Buffer.from(iconBody));
    assert.deepEqual(iconArgs, [[5, 12, "icon.png"]]);

    assert.equal(legacyBlobCalls, 0);
    assert.equal(w.calls.length, 0, "zero JSON-RPC lines sent into core via dc.receive");
    assert.equal(w.atobCount(), 0, "zero base64 decode on direct path");
    assert.equal(pageLines.length, 0, "zero line frames on page");
    const oks = w.posted.filter((p) => p.msg.type === "binary-ok");
    assert.equal(oks.length, 2);
    for (const p of oks) assert.deepEqual(p.transfer, [p.msg.bytes.buffer]);
  } finally {
    w.cleanup();
  }
});

test("direct binding slices subarray byteOffset so adjacent buffer bytes never leak", async () => {
  const backing = new Uint8Array([0xaa, 0xbb, 42, 43, 44, 0xcc, 0xdd]);
  const w = await makeWorker({
    directMethods: {
      webxdc_blob_bytes() { return backing.subarray(2, 5); },
    },
  });
  try {
    const { transport } = await connectTransport(w);
    const got = await transport.webxdcBlobBytes(5, 12, "icon.png", 2000);
    assert.deepEqual([...got], [42, 43, 44]);
    assert.equal(got.buffer.byteLength, 3, "transferred buffer has exact entry length");
  } finally {
    w.cleanup();
  }
});

test("direct binding string rejection, timeout late-drop and size guard post clean errors", async () => {
  let releaseLate;
  let overCap = false;
  const w = await makeWorker({
    directMethods: {
      webxdc_blob_bytes() {
        if (overCap) return new Uint8Array(MAX_BYTES + 1);
        return Promise.reject("webxdc entry exceeds byte limit");
      },
      http_get_bytes() {
        return new Promise((resolve) => { releaseLate = () => resolve([new Uint8Array([1, 2]), "text/plain"]); });
      },
    },
  });
  try {
    const { transport, pageLines } = await connectTransport(w);
    await assert.rejects(transport.webxdcBlobBytes(5, 12, "big.zip", 2000), /webxdc entry exceeds byte limit/);

    await assert.rejects(
      transport.httpResponseBytes(5, "https://cdn.example.org/slow", 40),
      /rpc timeout: get_http_response/,
    );
    releaseLate();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(w.posted.filter((p) => p.msg.type === "binary-ok").length, 0, "late direct resolve dropped");
    assert.equal(w.posted.filter((p) => p.msg.type === "binary-error").length, 2, "one error per failed call");
    assert.equal(pageLines.length, 0);
    assert.equal(w.atobCount(), 0);

    overCap = true;
    await assert.rejects(transport.webxdcBlobBytes(5, 12, "over.xdc", 2000), /exceeds .* byte limit/);
    assert.equal(w.posted.filter((p) => p.msg.type === "binary-ok").length, 0, "over-cap direct buffer never posted");
    assert.equal(w.calls.length, 0, "still zero JSON-RPC lines");
  } finally {
    w.cleanup();
  }
});

// Direct byte calls (http_get_bytes / webxdc_blob_bytes) share the fallback
// path's 64-in-flight cap; each can buffer up to 32 MiB.
function deferredBinary() {
  const pending = [];
  const fn = () => new Promise((resolve, reject) => pending.push({ resolve, reject }));
  return { fn, pending };
}
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const tooMany = (w) => w.posted.filter((p) => p.msg.type === "binary-error" && /too many binary requests in flight/.test(p.msg.error));

async function sendBinary(w, id, kind) {
  const d = kind === "http"
    ? { type: "binary-call", id, kind, accountId: 5, url: `https://cdn.example.org/${id}.bin`, timeoutMs: 60000 }
    : { type: "binary-call", id, kind, accountId: 5, msgId: 12, path: `f${id}.bin`, timeoutMs: 60000 };
  await w.self.onmessage({ data: d });
}

for (const kind of ["http", "webxdc"]) {
  test(`direct ${kind} binary calls are capped at 64 in flight and free slots once settled`, async () => {
    const http = deferredBinary();
    const webxdc = deferredBinary();
    const w = await makeWorker({
      onCoreLine: () => assert.fail("dc.receive must not be called on direct path"),
      directMethods: { http_get_bytes: http.fn, webxdc_blob_bytes: webxdc.fn },
    });
    const started = kind === "http" ? http.pending : webxdc.pending;
    try {
      for (let i = 1; i <= 70; i++) await sendBinary(w, i, kind);
      await tick();
      assert.equal(started.length, 64, "only 64 direct calls reach the wasm binding");
      assert.equal(tooMany(w).length, 6, "requests past the cap are rejected");

      // Resolve 3 and reject 2: five slots free up, a sixth new call is refused.
      for (let i = 0; i < 3; i++) started[i].resolve(kind === "http" ? [new Uint8Array([1]), "text/plain"] : new Uint8Array([1]));
      started[3].reject(new Error("boom"));
      started[4].reject(new Error("boom"));
      await tick();
      for (let i = 71; i <= 76; i++) await sendBinary(w, i, kind);
      await tick();
      assert.equal(started.length, 69, "five settled calls freed five slots");
      assert.equal(tooMany(w).length, 7, "the sixth new call is refused again");
    } finally {
      w.cleanup();
    }
  });
}

test("direct and fallback binary calls share one 64-in-flight cap", async () => {
  const http = deferredBinary();
  const w = await makeWorker({
    // No webxdc_blob_bytes export: webxdc calls take the JSON-RPC fallback path.
    directMethods: { http_get_bytes: http.fn },
    onCoreLine: () => {}, // fallback requests stay pending
  });
  try {
    for (let i = 1; i <= 40; i++) await sendBinary(w, i, "http");
    await tick();
    assert.equal(http.pending.length, 40);
    for (let i = 41; i <= 70; i++) await sendBinary(w, i, "webxdc");
    await tick();
    assert.equal(w.calls.length, 24, "fallback calls fill the remaining 24 slots");
    assert.equal(tooMany(w).length, 6, "mixed direct + fallback requests past 64 are rejected");

    await sendBinary(w, 71, "http");
    await tick();
    assert.equal(http.pending.length, 40, "direct call refused while fallback calls hold slots");
    assert.equal(tooMany(w).length, 7);

    http.pending[0].resolve([new Uint8Array([1]), "text/plain"]);
    await tick();
    await sendBinary(w, 72, "webxdc");
    await tick();
    assert.equal(w.calls.length, 25, "settled direct call frees a slot for a fallback call");
    assert.equal(tooMany(w).length, 7);
  } finally {
    w.cleanup();
  }
});

test("timed-out direct binary calls keep their slot until the wasm promise settles", async () => {
  const http = deferredBinary();
  const w = await makeWorker({
    directMethods: { http_get_bytes: http.fn },
  });
  try {
    for (let i = 1; i <= 64; i++) {
      await w.self.onmessage({ data: { type: "binary-call", id: i, kind: "http", accountId: 5, url: `https://cdn.example.org/${i}.bin`, timeoutMs: 30 } });
    }
    await tick(80);
    assert.equal(http.pending.length, 64);
    assert.equal(w.posted.filter((p) => p.msg.type === "binary-error" && /rpc timeout/.test(p.msg.error)).length, 64);

    // Still running inside wasm after the timeout: no new slot may open.
    await sendBinary(w, 100, "http");
    await tick();
    assert.equal(http.pending.length, 64, "timed-out but unsettled calls still count");
    assert.equal(tooMany(w).length, 1);

    // Late settlement releases each slot exactly once.
    for (let i = 0; i < 10; i++) http.pending[i].resolve([new Uint8Array([1]), "text/plain"]);
    for (let i = 10; i < 20; i++) http.pending[i].reject(new Error("late failure"));
    await tick();
    for (let i = 101; i <= 121; i++) await sendBinary(w, i, "http");
    await tick();
    assert.equal(http.pending.length, 84, "20 late settlements freed exactly 20 slots");
    assert.equal(tooMany(w).length, 2);
    assert.equal(w.posted.filter((p) => p.msg.type === "binary-ok").length, 0, "late results never posted");
  } finally {
    w.cleanup();
  }
});

test("wasm series 0015 and wrapper expose bounded zero-base64 byte methods without Cargo.toml edits", () => {
  const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
  const series = read("docs/research/wasm-patches/series.txt");
  const name = "0015-wasm-net-bounded-read_url_blob_capped-for-wasm32-fetch.patch";
  assert.ok(series.includes(name));
  const p15 = read(`docs/research/wasm-patches/series/${name}`);
  assert.match(p15, /pub async fn read_url_blob_capped\(/);
  assert.match(p15, /async fn read_body_capped\(/);
  assert.ok(!p15.includes("diff --git a/Cargo.toml"), "no Cargo.toml feature/dep edits in 0015");
  const lib = read("packages/velta-wasm/rust/src/lib.rs");
  assert.match(lib, /pub async fn http_get_bytes\(/);
  assert.match(lib, /pub async fn webxdc_blob_bytes\(/);
  assert.match(lib, /read_url_blob_capped\(&ctx, &url, MAX_HTTP_GET_BYTES\)/);
  const n16 = "0016-wasm-imex-direct-restore-without-tempfile-staging.patch";
  assert.ok(series.includes(n16));
  const p16 = read(`docs/research/wasm-patches/series/${n16}`);
  assert.doesNotMatch(p16, /import_backup_stream_inner\(context, context,/, "wasm restore never stages into live context");
  assert.match(p16, /pub\(crate\) fn wasm_sqlite_drop\(/, "0016 adds staging MemVfs cleanup helper");
  assert.match(p16, /!bytes\.starts_with\(SQLITE_PLAIN_HEADER\)/);
  assert.ok(!p16.includes("diff --git a/src/imex.rs"), "wasm staged restore lives in quilted imex.rs, not series override");
  const imexSrc = read("core/src/imex.rs");
  assert.ok(!imexSrc.includes("import_backup_stream_inner(context, context,"), "no live-into-live staging call");
  assert.match(imexSrc, /import_backup_stream_wasm\(context, backup_file, file_size, passphrase\)/);
  assert.match(imexSrc, /sql::wasm_sqlite_drop\(&staging_db_name\)/);
  assert.match(imexSrc, /wasm_vacuum_snapshot_to_bytes\(&context\.sql, work_dir\)/);
});

test("CI browser smoke exercises direct http_get_bytes and webxdc_blob_bytes methods", () => {
  const smoke = readFileSync(new URL("../scripts/smoke-velta-wasm.mjs", import.meta.url), "utf8");
  assert.match(smoke, /window\.core\.http_get_bytes\(/);
  assert.match(smoke, /window\.core\.webxdc_blob_bytes\(/);
  assert.ok(smoke.includes("/smoke-http-ok") && smoke.includes("/smoke-chunked"));
});
