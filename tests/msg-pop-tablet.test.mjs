import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { installChatViewGlobals, installFakeDocument } from "./helpers/fake-dom.mjs";

// Tablet (>= 600px) message menu: a compact popover anchored to the bubble,
// clamped inside the chat pane; phones keep the bottom sheet.
installChatViewGlobals();
const { placeMessagePop, wantsMessagePop, showMessageSheet, closeAllPopups, POP_QUICK_REACTIONS } = await import("../app/js/ui.js");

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
  const node = installFakeDocument();
  t.after(() => { delete globalThis.matchMedia; closeAllPopups(); });
  globalThis.matchMedia = () => ({ matches: false });
  const menu = showMessageSheet({ reactions, items, anchor: rect(10, 100), bounds: { left: 0, right: 412, top: 56, bottom: 850 } });
  assert.doesNotMatch(menu.className, /msg-pop/);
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
