import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { installChatViewGlobals, installFakeDocument } from "./helpers/fake-dom.mjs";

// Tablet (>= 600px) message menu: a compact popover anchored to the bubble,
// clamped inside the chat pane; phones keep the bottom sheet. Two paths:
// CSS anchor positioning (main.css .msg-pop.anchored, no measuring) and the
// JS fallback (placeMessagePop) for engines without it.
installChatViewGlobals();
const { placeMessagePop, wantsMessagePop, showMessageSheet, showContextMenu, closeAllPopups, POP_QUICK_REACTIONS } = await import("../app/js/ui.js");
const { ChatView } = await import("../app/js/chat-view.js");
const { FakeElement } = await import("./helpers/fake-dom.mjs");

// CSS.supports("anchor-name: --a") on/off for one test.
function anchorSupport(t, on) {
  const prev = globalThis.CSS;
  globalThis.CSS = { supports: (q) => on && /anchor-name/.test(q) };
  t.after(() => { if (prev === undefined) delete globalThis.CSS; else globalThis.CSS = prev; });
}
const wide = (t) => {
  globalThis.matchMedia = (q) => ({ matches: q === "(min-width: 600px)" });
  t.after(() => { delete globalThis.matchMedia; });
};

// Chat pane right of a 338px chat list, header 56px, composer top at 640.
const bounds = { left: 338, right: 1024, top: 56, bottom: 640 };
const size = { width: 280, height: 360 };
const rect = (left, top, w = 200, h = 60) => ({ left, top, right: left + w, bottom: top + h, width: w, height: h });

test("opens below a bubble when it fits", () => {
  const p = placeMessagePop(rect(360, 100), size, bounds, false);
  assert.equal(p.side, "below");
  assert.equal(p.top, 166);
  assert.equal(p.left, 360);
  assert.equal(p.maxHeight, null);
});

test("flips above a bubble near the composer and stays above it", () => {
  const p = placeMessagePop(rect(360, 560), size, bounds, false);
  assert.equal(p.side, "above");
  assert.equal(p.top, 560 - 6 - 360);
  assert.ok(p.top + size.height <= bounds.bottom - 8);
});

test("own bubbles right-align and clamp inside the pane, never over the chat list", () => {
  const own = placeMessagePop(rect(850, 100, 120), size, bounds, true);
  assert.equal(own.left, 970 - 280);
  const edge = placeMessagePop(rect(990, 100, 120), size, bounds, true);
  assert.ok(edge.left + 280 <= bounds.right - 8);
  const left = placeMessagePop(rect(200, 100), size, bounds, false);
  assert.equal(left.left, bounds.left + 8);
});

test("no room on either side: pinned inside the bounds; too tall: scrolls", () => {
  const mid = placeMessagePop(rect(360, 300, 200, 100), size, bounds, false);
  assert.ok(mid.top >= bounds.top + 8 && mid.top + size.height <= bounds.bottom - 8);
  const tall = placeMessagePop(rect(360, 300), { width: 280, height: 900 }, bounds, false);
  assert.equal(tall.top, bounds.top + 8);
  assert.equal(tall.maxHeight, bounds.bottom - bounds.top - 16);
});

test("popover only on wide screens with an anchor", (t) => {
  t.after(() => { delete globalThis.matchMedia; });
  globalThis.matchMedia = (q) => ({ matches: q === "(min-width: 600px)" });
  assert.equal(wantsMessagePop(rect(0, 0), bounds), true);
  assert.equal(wantsMessagePop(null, bounds), false);
  globalThis.matchMedia = () => ({ matches: false });
  assert.equal(wantsMessagePop(rect(0, 0), bounds), false);
});

const items = [
  { label: "Reply", icon: "<svg></svg>", onClick() {} },
  { label: "Forward", icon: "<svg></svg>", onClick() {} },
  { label: "Delete", danger: true, icon: "<svg></svg>", onClick() {} },
];
const reactions = ["👍", "👎", "❤️", "😂", "🎉", "😮", "🔥", "👀", "🙏", "😢", "💯"];

test("wide: compact list, one reaction row, no grab handle, no scrim", (t) => {
  anchorSupport(t, false);
  const node = installFakeDocument();
  t.after(() => { delete globalThis.matchMedia; closeAllPopups(); });
  globalThis.matchMedia = (q) => ({ matches: q === "(min-width: 600px)" });
  const menu = showMessageSheet({ reactions, items, anchor: rect(360, 100), bounds });
  assert.match(menu.className, /\bmsg-pop\b/);
  assert.equal(menu.getAttribute("role"), "dialog");
  assert.equal(menu.querySelector(".msg-sheet-grab"), null);
  assert.equal(menu.querySelectorAll(".msg-react").length, POP_QUICK_REACTIONS + 1);
  assert.ok(menu.querySelector(".msg-react-more"));
  assert.equal(menu.querySelector(".msg-grid"), null);
  assert.equal(menu.querySelectorAll(".msg-pop-row").length, 2);
  assert.ok(menu.querySelector(".msg-row-full").querySelector(".danger"), "Delete stays last as the danger row");
  assert.ok(node("popups").querySelector(".pop-overlay").className.includes("transparent"));
  assert.ok(menu.style.left && menu.style.top);
});

test("phone: unchanged sheet with grab handle, tiles and scrim", (t) => {
  anchorSupport(t, true);
  const node = installFakeDocument();
  t.after(() => { delete globalThis.matchMedia; closeAllPopups(); });
  globalThis.matchMedia = () => ({ matches: false });
  const bubble = new FakeElement();
  const menu = showMessageSheet({ reactions, items, anchor: rect(10, 100), bounds: { left: 0, right: 412, top: 56, bottom: 850 } });
  assert.doesNotMatch(menu.className, /msg-pop/);
  closeAllPopups();
  const viaAnchor = showMessageSheet({ reactions, items, anchorEl: bubble });
  assert.doesNotMatch(viaAnchor.className, /msg-pop|anchored/, "phones keep the sheet on the anchor path too");
  assert.equal(bubble.classList.contains("msg-pop-anchor"), false);
  assert.ok(menu.querySelector(".msg-sheet-grab"));
  assert.equal(menu.querySelectorAll(".msg-react").length, 12);
  assert.ok(menu.querySelector(".msg-grid"));
  assert.ok(!node("popups").querySelector(".pop-overlay").className.includes("transparent"));
});

test("CSS: popover sizes come from tokens", () => {
  const css = readFileSync(new URL("../app/css/main.css", import.meta.url), "utf8");
  for (const tok of ["msg-pop-w", "msg-pop-react-size", "menu-row-h"]) assert.match(css, new RegExp(`--${tok}: \\d+px`));
  assert.match(css, /\.ctx-menu\.msg-sheet\.msg-pop \{[^}]*width: var\(--msg-pop-w\)/);
  assert.match(css, /\.msg-pop \.msg-actions \.ctx-item \{[^}]*min-height: var\(--menu-row-h\)/);
  const cv = readFileSync(new URL("../app/js/chat-view.js", import.meta.url), "utf8");
  assert.equal((cv.match(/\.\.\.this\._sheetAnchor\(m\.id\)/g) || []).length, 2);
});

test("anchor path: CSS places the popover, no inline position, the bubble is the anchor", (t) => {
  installFakeDocument();
  anchorSupport(t, true);
  wide(t);
  t.after(() => closeAllPopups());
  const prev = new FakeElement(); prev.className = "bubble msg-pop-anchor";
  const bubble = new FakeElement(); bubble.className = "bubble";
  bubble.getBoundingClientRect = () => { throw new Error("anchor path must not measure"); };
  globalThis.document.querySelectorAll = (sel) => [prev, bubble].filter(el => el.classList.contains(sel.slice(1)));
  const menu = showMessageSheet({ reactions, items, anchorEl: bubble, own: true });
  assert.match(menu.className, /\bmsg-pop\b/);
  assert.match(menu.className, /\banchored\b/);
  assert.match(menu.className, /\bown\b/);
  assert.equal(menu.style.left, undefined);
  assert.equal(menu.style.top, undefined);
  assert.equal(menu.style.maxHeight, undefined);
  assert.equal(menu.dataset.side, undefined);
  assert.equal(bubble.classList.contains("msg-pop-anchor"), true);
  assert.equal(prev.classList.contains("msg-pop-anchor"), false, "one named anchor at a time");
  assert.equal(menu.querySelectorAll(".msg-pop-row").length, 2, "same compact list");
});

test("fallback path: no anchor positioning keeps the JS placement exactly", (t) => {
  installFakeDocument();
  anchorSupport(t, false);
  wide(t);
  t.after(() => closeAllPopups());
  const anchor = rect(360, 100);
  const menu = showMessageSheet({ reactions, items, anchor, bounds });
  assert.doesNotMatch(menu.className, /anchored/);
  // Fake layout: offsetWidth/Height unset, rect 180x80 → same numbers as placeMessagePop.
  const p = placeMessagePop(anchor, { width: 180, height: 80 }, bounds, false);
  assert.equal(menu.style.left, p.left + "px");
  assert.equal(menu.style.top, p.top + "px");
  assert.equal(menu.dataset.side, p.side);
});

function fakeChat() {
  const row = new FakeElement(); row.dataset.msgid = "7"; row.className = "msg-row out";
  const bubble = new FakeElement(); bubble.className = "bubble";
  row.append(bubble);
  const listEl = new FakeElement(); listEl.append(row);
  const scrollEl = new FakeElement();
  scrollEl.getBoundingClientRect = () => ({ left: 338, right: 1024, top: 56, bottom: 700 });
  bubble.getBoundingClientRect = () => rect(700, 300);
  return { cv: Object.assign(Object.create(ChatView.prototype), { listEl, scrollEl }), bubble };
}

test("_sheetAnchor: anchor path hands over the bubble only", (t) => {
  installFakeDocument();
  anchorSupport(t, true);
  const { cv, bubble } = fakeChat();
  bubble.getBoundingClientRect = () => { throw new Error("no measuring on the anchor path"); };
  assert.deepEqual(cv._sheetAnchor("7"), { anchorEl: bubble, own: true });
});

test("_sheetAnchor: fallback path measures rects as before", (t) => {
  const node = installFakeDocument();
  anchorSupport(t, false);
  const { cv } = fakeChat();
  node("chat-view").getBoundingClientRect = () => ({ left: 338, right: 1024, top: 0, bottom: 700 });
  node("main-composer").getBoundingClientRect = () => ({ top: 640 });
  const a = cv._sheetAnchor("7");
  assert.equal(a.anchorEl, undefined);
  assert.deepEqual(a.anchor, rect(700, 300));
  assert.deepEqual(a.bounds, { left: 338, right: 1024, top: 56, bottom: 640 });
  assert.equal(a.own, true);
});

test("CSS: anchored popover mirrors placeMessagePop, gated on @supports and .anchored", () => {
  const css = readFileSync(new URL("../app/css/main.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const sup = css.slice(css.indexOf("@supports (anchor-name: --a) {"));
  assert.ok(sup.length < css.length, "@supports block");
  for (const tok of ["pop-gap", "pop-edge"]) assert.match(css, new RegExp(`--${tok}: \\d+px`));
  const rule = /\.ctx-menu\.msg-sheet\.msg-pop\.anchored \{([^}]*)\}/.exec(sup)?.[1] || "";
  assert.match(rule, /position-anchor: --velta-msg-pop/);
  assert.match(rule, /anchor\(--velta-history top\)/, "below the header");
  assert.match(rule, /anchor\(--velta-composer top, 0px\)/, "above the composer (absent composer: list bottom)");
  assert.match(rule, /anchor\(--velta-chat-pane left, 0px\)/, "right of the chat list");
  assert.match(rule, /var\(--pop-gap\)/);
  assert.match(rule, /var\(--pop-edge\)/);
  assert.match(rule, /position-try-fallbacks: --msg-pop-above, --msg-pop-pin-end, --msg-pop-pin-start, --msg-pop-fill/);
  for (const n of ["above", "pin-end", "pin-start", "fill"]) assert.match(css, new RegExp(`@position-try --msg-pop-${n} \\{`));
  assert.match(sup, /\.msg-pop-anchor \{ anchor-name: --velta-msg-pop; \}/);
  assert.match(sup, /#history-scroll \{ anchor-name: --velta-history; \}/);
  assert.match(sup, /#main-composer \{ anchor-name: --velta-composer; \}/);
  assert.match(sup, /#chat-view \{ anchor-name: --velta-chat-pane; \}/);
});

for (const on of [true, false]) {
  test(`header / attach menus: ${on ? "anchored to the button" : "JS x/y placement"}`, (t) => {
    installFakeDocument();
    anchorSupport(t, on);
    t.after(() => closeAllPopups());
    const btn = new FakeElement();
    const menu = showContextMenu([{ label: "Chat info", onClick() {} }], 800, 62, { anchorEl: btn, area: "below-end" });
    assert.equal(/\banchored anchored-below-end\b/.test(menu.className), on);
    assert.equal(btn.classList.contains("menu-anchor"), on);
    assert.equal(menu.style.left === undefined, on, on ? "no inline position" : "placeMenu ran");
    const plain = showContextMenu([{ label: "Pin", onClick() {} }], 10, 10);
    assert.doesNotMatch(plain.className, /anchored/, "no anchorEl: pointer menus keep x/y");
  });
}
