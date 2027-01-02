// Behavioral test for worker-wasm handleBinaryLine prefilter: while fallback
// binary requests are pending, ordinary core lines must reach the page without
// JSON.parse in handleBinaryLine, and only the matching binary answer is parsed.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const workerSrc = readFileSync(new URL("../app/js/worker-wasm.js", import.meta.url), "utf8");

let harnessSeq = 0;

async function makeFallbackWorker() {
  const key = `__binPrefilterHarness${++harnessSeq}`;
  const calls = [];
  globalThis[key] = { calls, onMessage: null };

  const glueUrl = "data:text/javascript;base64," + Buffer.from(`
const G = globalThis[${JSON.stringify(key)}];
export default async function initGlue() {}
export async function init(onMessage) {
  G.onMessage = onMessage;
  return {
    receive(line) { G.calls.push(line); },
  };
}
`).toString("base64");

  const posted = [];
  const workerListeners = new Set();
  const self = {
    location: { origin: "https://pwa.example" },
    atob(s) { return atob(s); },
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
    postMessage(m, transfer) {
      const cloned = structuredClone(m, { transfer: transfer || [] });
      posted.push({ msg: m, transfer, cloned });
      for (const fn of [...workerListeners]) fn({ data: cloned });
    },
  };

  new Function("self", "navigator", "setInterval", workerSrc)(self, {}, () => 0);
  await self.onmessage({ data: { type: "boot", glueUrl, persist: false } });
  assert.ok(posted.some((p) => p.msg.type === "ready"), "worker booted");
  posted.length = 0;

  return {
    posted,
    calls,
    receiveFromCore: (line) => globalThis[key].onMessage(line),
    send: (msg) => self.onmessage({ data: msg }),
    cleanup: () => { delete globalThis[key]; },
  };
}

function countJsonParse(fn) {
  const orig = JSON.parse;
  let count = 0;
  JSON.parse = (...args) => { count++; return orig.apply(JSON, args); };
  try {
    fn();
  } finally {
    JSON.parse = orig;
  }
  return count;
}

test("handleBinaryLine skips JSON.parse for non-binary lines while binary calls are pending", async () => {
  const w = await makeFallbackWorker();
  try {
    await w.send({
      type: "binary-call",
      id: "page-bin-1",
      kind: "http",
      accountId: 5,
      url: "https://cdn.example.org/archive.xdc",
      timeoutMs: 30000,
    });
    assert.equal(w.calls.length, 1, "fallback JSON-RPC request sent to core");
    const req = JSON.parse(w.calls[0]);
    assert.ok(req.id < -1_000_000_000, "negative internal binary rpc id");

    const ordinary = [];
    for (let i = 0; i < 200; i++) {
      ordinary.push(JSON.stringify({ jsonrpc: "2.0", method: "Event", params: { msgId: i, type: "IncomingMsg" } }));
      ordinary.push(JSON.stringify({ jsonrpc: "2.0", id: i + 1, result: { id: -(i + 5), text: "nested id" } }));
    }
    ordinary.push('not json at all: {"unclosed":');

    w.posted.length = 0;
    const parseCount = countJsonParse(() => {
      for (const line of ordinary) w.receiveFromCore(line);
    });
    assert.equal(parseCount, 0, `no JSON.parse on ordinary core lines (got ${parseCount})`);
    assert.equal(
      w.posted.filter((p) => p.msg.type === "line").length,
      ordinary.length,
      "all ordinary lines still forwarded to page unchanged",
    );

    // A different negative id not in pendingBinary also skips JSON.parse.
    w.posted.length = 0;
    const otherNegCount = countJsonParse(() => {
      w.receiveFromCore(JSON.stringify({ jsonrpc: "2.0", id: req.id - 999, result: "other" }));
    });
    assert.equal(otherNegCount, 0);

    // The matching binary answer is parsed exactly once and delivered as bytes.
    const body = Buffer.from("binary-body-\u00e9-payload");
    const answer = JSON.stringify({
      jsonrpc: "2.0",
      id: req.id,
      result: { blob: body.toString("base64"), mimetype: "application/octet-stream" },
    });
    w.posted.length = 0;
    const answerParseCount = countJsonParse(() => w.receiveFromCore(answer));
    assert.equal(answerParseCount, 1, "matching binary answer parsed once");
    const binOk = w.posted.filter((p) => p.msg.type === "binary-ok");
    assert.equal(binOk.length, 1);
    assert.deepEqual(Buffer.from(binOk[0].cloned.bytes), body);
    assert.equal(w.posted.filter((p) => p.msg.type === "line").length, 0, "binary answer swallowed from page JSON lines");

    // No pending binary calls left: early return before regex/parse.
    const afterCount = countJsonParse(() => w.receiveFromCore(answer));
    assert.equal(afterCount, 0);
  } finally {
    w.cleanup();
  }
});
