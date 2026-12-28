import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// #456: the + left the bottom bar — a floating chip on the chats view only —
// and Velta Loop took its slot as a bar view (engine-gated). The in-list
// lc-card is retired; the hub renders in the side-view shell.
const read = p => readFileSync(new URL("../" + p, import.meta.url), "utf8");
const strip = s => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, " ");

test("bar markup: Loop in, + out", () => {
  const html = read("app/index.html");
  assert.match(html, /id="bar-loop" class="bar-btn" data-view="loop"[^>]*hidden/);
  assert.match(html, /id="bar-menu"/);
  assert.doesNotMatch(html, /id="btn-new-chat"[^>]*bar-btn/); // no longer a bar button
  assert.match(html, /id="btn-new-chat" class="bar-accent list-new"[^>]*hidden/);
});

test("loop icon in the bar uses the brand LOOP_SVG", () => {
  const icons = read("app/js/icons.js");
  assert.doesNotMatch(icons, /loop: '<path/);
  assert.match(icons, /dataset\.icon === "loop"\) \{ el\.outerHTML = LOOP_SVG; continue; \}/);
});

test("setListView renders the loop view; chip syncs on every view", () => {
  const app = strip(read("app/js/app.js"));
  assert.match(app, /if \(listView === "loop"\) \{ renderLoopView\(\); syncPlusChip\(\); return; \}/);
  assert.match(app, /function syncPlusChip\(\)/);
  const chip = app.slice(app.indexOf("function syncPlusChip"), app.indexOf("function syncHeaderButtons"));
  assert.match(chip, /getElementById\("bar-menu"\)/);
  assert.match(chip, /uiZoom\(\)/);
  // #801: the wide/narrow decision rides the canonical WIDE_QUERY constant
  // (list-collapse.js) — same breakpoint as the two-pane layout.
  assert.match(app, /import \{ initListCollapse, WIDE_QUERY \} from "\.\/list-collapse\.js";/);
  assert.match(chip, /matchMedia\(WIDE_QUERY\)/);
  const css = read("app/css/main.css");
  assert.doesNotMatch(css, /40px \+ 12px/);
  assert.match(css, /\.list-new \{[^}]*bottom: calc\(var\(--list-bar-h\) \+ 24px\)/);
  // Start something keeps the chip so the cross can close it
  assert.match(app, /plus\.hidden = \(listView !== "chats" && listView !== "new"\) \|\| collapsed;/);
  const header = app.slice(app.indexOf("function syncHeaderButtons"), app.indexOf("function sideViewShell"));
  assert.match(header, /plus\.innerHTML = creating \? ICON\.close : ICON\.plus/);
  assert.match(app, /btn-new-chat"\).addEventListener\("click", \(\) => setListView\(listView === "new" \? "chats" : "new"\)\)/);
});

test("applyBarVisibility gates loop on the p2p engine", () => {
  const app = strip(read("app/js/app.js"));
  assert.match(app, /key !== "loop" \|\| \(p2pAvailable\(\) && isTauri\(\)\)/);
  assert.match(app, /\["chats", "contacts", "calls", "qr", "loop"\]/);
});

test("the lc-card container is retired, not fed", () => {
  const app = strip(read("app/js/app.js"));
  assert.match(app, /async function renderLocalChatCard\(\)/);
  assert.match(app, /if \(el\) el\.hidden = true;/);
  assert.match(app, /async function renderLoopView\(\)/);
  // the loop view uses the same hub model and offers the same actions
  for (const fn of ["hubModel()", "showInviteModal(invoke, renderQr)", "addContact(invoke)",
    "newLocalGroupFlow()", "renameDevice(name.trim())", "removePeer(peerId)", "pairNearbyFlow(invoke, btn.dataset.pair)"]) {
    assert.ok(app.includes(fn), `loop view must keep: ${fn}`);
  }
});

test("settings: Bottom bar buttons has the loop key, engine-gated", () => {
  const ui = strip(read("app/js/ui.js"));
  assert.match(ui, /\["loop", "Velta Loop"\]/);
  assert.match(ui, /key === "loop" && !p2pAvailable && !p2pOn \? ' hidden'/);
});

test("#727 a successful pair refreshes the open loop list", () => {
  const app = strip(read("app/js/app.js"));
  const p2p = strip(read("app/js/p2p.js"));
  const between = (src, start, end) => src.slice(src.indexOf(start), src.indexOf(end, src.indexOf(start) + start.length));
  assert.match(app, /addEventListener\?\.\("velta-p2p-paired", \(\) => \{ renderLocalChatCard\(\); \}\)/);
  assert.match(between(app, "async function renderLocalChatCard", "async function renderLoopView"), /if \(listView === "loop"\) await renderLoopView\(\)/);
  assert.match(between(p2p, "function notifyPaired", "function openPairingModal"), /new CustomEvent\("velta-p2p-paired"\)/);
  assert.match(between(p2p, 'ev.kind === "pairing"', 'ev.kind === "error"'), /notifyPaired\(\)/);
  assert.match(between(p2p, "p2p_approve_pair", "pairRequestOpen = false"), /if \(accepted\) notifyPaired\(\)/);
  for (const [fn, next] of [["async function pairNearbyFlow", "function shortId"], ["async function addContact", "function notifyPaired"]]) {
    const body = between(p2p, fn, next);
    assert.equal(body.match(/notifyPaired\(\)/g).length, 1);
    assert.ok(body.indexOf("notifyPaired()") > body.lastIndexOf("return;"));
  }
  assert.doesNotMatch(between(p2p, "fail: err =>", "function showCreateGroupModal"), /notifyPaired\(\)/);
});

test("list-collapse announces collapse so the chip can hide", () => {
  const lc = strip(read("app/js/list-collapse.js"));
  assert.match(lc, /velta-list-collapse/);
});
