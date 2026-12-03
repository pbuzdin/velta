import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JsonRpcCore } from "../app/js/rpc-core.js";

const A = 1;
const CHAT = 10;

const wait = ms => new Promise(r => setTimeout(r, ms));

function setup() {
  const transport = {
    sent: [],
    receive: null,
    setReceiver(fn) { this.receive = fn; },
    send(line) { this.sent.push(JSON.parse(line)); },
  };
  const core = new JsonRpcCore(transport);
  core.accountId = A;
  // Answered calls leave a 30 s backstop timer alive which stalls the test
  // runner; shrink the default backstop (the timeout test sets its own).
  core._call = (m, ...p) => core._callWithTimeout(150, m, ...p);
  transport.setReceiver(core._onLine);
  const respond = (request, result) =>
    transport.receive(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }));
  return { core, transport, respond };
}

test("perfSummary starts empty", () => {
  const { core } = setup();
  assert.deepEqual(core.perfSummary(), []);
});

test("a resolved call is recorded with count, total and max", async () => {
  const { core, transport, respond } = setup();
  const p = core._call("get_chatlist", 0);
  respond(transport.sent.at(-1), []);
  await p;
  const [e] = core.perfSummary();
  assert.equal(e.method, "get_chatlist");
  assert.equal(e.count, 1);
  assert.ok(e.total >= 0 && e.max >= e.total && e.avg === e.total);
});

test("calls accumulate per method and sort by total descending", async () => {
  const { core, transport, respond } = setup();
  const fast1 = core._call("get_chat", CHAT);
  respond(transport.sent.at(-1), {});
  await fast1;
  const slow = core._call("get_message_list", CHAT);
  const slowReq = transport.sent.at(-1);
  await wait(20);
  respond(slowReq, []);
  await slow;
  const fast2 = core._call("get_chat", CHAT);
  respond(transport.sent.at(-1), {});
  await fast2;

  const s = core.perfSummary();
  assert.equal(s.length, 2);
  assert.equal(s[0].method, "get_message_list"); // slowest total first
  assert.equal(s[1].method, "get_chat");
  assert.equal(s[1].count, 2);
});

test("a timed-out call is still recorded", async () => {
  const { core } = setup();
  await assert.rejects(core._callWithTimeout(30, "select_account", A), /rpc timeout/);
  const [e] = core.perfSummary();
  assert.equal(e.method, "select_account");
  assert.equal(e.count, 1);
});

test("the long-parked event poll is excluded from the histogram", async () => {
  const { core, transport, respond } = setup();
  const p = core._call("get_next_event_batch");
  respond(transport.sent.at(-1), []);
  await p;
  assert.deepEqual(core.perfSummary(), []);
});

test("boot overlaps media_base_url with getAccount and defers battery exemption past first paint", () => {
  const app = readFileSync(new URL("../app/js/app.js", import.meta.url), "utf8");
  const boot = app.slice(app.indexOf("async function boot()"), app.indexOf("// ---- Scheduled messages"));

  const mediaStart = boot.indexOf('mediaInvoke("media_base_url")');
  const getAcc = boot.indexOf("core.getAccount()");
  const mediaAwait = boot.indexOf("await mediaBasePromise");
  const drawer = boot.indexOf("rebuildDrawer()");
  assert.ok(mediaStart > 0 && getAcc > 0 && mediaAwait > 0 && drawer > 0);
  assert.ok(mediaStart < getAcc, "media_base_url should start before getAccount()");
  assert.ok(mediaAwait < drawer, "mediaBasePromise should be awaited before rebuildDrawer()");

  const uiMark = boot.indexOf('bootMark("velta-boot:ui")');
  const batteryCall = boot.indexOf("askBatteryExemption()");
  assert.ok(uiMark > 0 && batteryCall > 0);
  assert.ok(batteryCall > uiMark, "askBatteryExemption() must run after first paint (velta-boot:ui)");
  assert.doesNotMatch(boot.slice(0, uiMark), /await askBatteryExemption\(/);

  // Desktop background boot emits velta-db-key-issue if it finishes after WebView load.
  assert.match(app, /listen\("velta-db-key-issue"/);
});
