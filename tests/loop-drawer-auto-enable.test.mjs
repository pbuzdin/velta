import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Clicking (or Enter/Space on) the Velta Loop drawer row turns Loop on when it
// is off and opens the Loop screen. The row's switch still only toggles.

const read = p => readFileSync(new URL("../" + p, import.meta.url), "utf8");
const strip = s => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, " ");

const app = strip(read("app/js/app.js"));
const ui = strip(read("app/js/ui.js"));
const p2p = strip(read("app/js/p2p.js"));

function onLoopSource() {
  const start = app.indexOf("onLoop: () => {");
  assert.ok(start >= 0, "drawer onLoop handler is defined");
  const end = app.indexOf("onP2pToggle:", start);
  assert.ok(end > start, "onLoop sits before onP2pToggle");
  return app.slice(start, end);
}

// Run the real onLoop body against stubs, so the assertions are about behaviour.
function runOnLoop({ enabled, view }) {
  const calls = [];
  let on = enabled;
  let listView = view;
  const p2pEnabled = () => on;
  const applyP2pEnabled = (enable) => {
    calls.push(["applyP2pEnabled", enable]);
    on = !!enable; // setP2pEnabled writes the pref synchronously
  };
  const setListView = (v) => {
    calls.push(["setListView", v]);
    listView = listView === v ? "chats" : v;
  };
  const renderLoopView = () => { calls.push(["renderLoopView"]); };
  const body = onLoopSource().replace(/^onLoop:\s*/, "").replace(/,\s*$/, "");
  const fn = new Function("p2pEnabled", "applyP2pEnabled", "setListView", "renderLoopView", "listView", `return (${body});`)(
    p2pEnabled, applyP2pEnabled, setListView, renderLoopView, listView,
  );
  fn();
  return { calls, on, listView };
}

test("onLoop enables Velta Loop when it is off and opens the Loop screen", () => {
  const r = runOnLoop({ enabled: false, view: "chats" });
  assert.deepEqual(r.calls, [["applyP2pEnabled", true], ["setListView", "loop"]]);
  assert.equal(r.on, true);
  assert.equal(r.listView, "loop");
});

test("onLoop opens the Loop screen without re-enabling when Loop is already on", () => {
  const r = runOnLoop({ enabled: true, view: "chats" });
  assert.deepEqual(r.calls, [["setListView", "loop"]]);
  assert.equal(r.listView, "loop");
});

test("onLoop keeps the Loop screen when it is already showing (setListView would toggle away)", () => {
  const off = runOnLoop({ enabled: false, view: "loop" });
  assert.deepEqual(off.calls, [["applyP2pEnabled", true], ["renderLoopView"]]);
  assert.equal(off.listView, "loop");
  const on = runOnLoop({ enabled: true, view: "loop" });
  assert.deepEqual(on.calls, [["renderLoopView"]]);
  assert.equal(on.listView, "loop");
});

test("the pref is written before setP2pEnabled's first await, so the Loop screen renders enabled", () => {
  const fn = p2p.slice(p2p.indexOf("export async function setP2pEnabled"));
  const body = fn.slice(0, fn.indexOf("\n}"));
  const write = body.indexOf('localStorage.setItem("velta-p2p"');
  const firstAwait = body.indexOf("await ");
  assert.ok(write >= 0 && firstAwait > write, "velta-p2p is stored synchronously");
});

test("click and keyboard activation of the Loop row both go through onLoop", () => {
  assert.match(ui, /if \(act === "loop"\) onLoop\?\.\(\);/);
  const key = ui.slice(ui.indexOf("drawer.querySelector('[data-act=\"loop\"]')?.addEventListener(\"keydown\""));
  const keyBody = key.slice(0, key.indexOf("});") + 3);
  assert.match(keyBody, /e\.key === "Enter" \|\| e\.key === " "/);
  assert.match(keyBody, /onLoop\?\.\(\);/);
  assert.doesNotMatch(keyBody, /onP2pToggle/);
});

test("the data-toggle=\"p2p\" switch only toggles and never calls onLoop", () => {
  const change = ui.slice(ui.indexOf("drawer.querySelector('[data-toggle=\"p2p\"]')?.addEventListener(\"change\""));
  const changeBody = change.slice(0, change.indexOf("});") + 3);
  assert.match(changeBody, /onP2pToggle\?\.\(e\.target\.checked\)/);
  assert.doesNotMatch(changeBody, /onLoop|setListView|close\(\)/);
  // A click on the switch inside the row is ignored by the row's click handler.
  const click = ui.slice(ui.indexOf('drawer.addEventListener("click"'));
  const guard = click.indexOf('if (e.target.closest("input, select, textarea")) return;');
  const row = click.indexOf('if (act === "loop") onLoop?.();');
  assert.ok(guard >= 0 && row > guard, "switch clicks return before the row action");
  assert.match(app, /onP2pToggle: \(enable\) => applyP2pEnabled\(enable\),/);
});
